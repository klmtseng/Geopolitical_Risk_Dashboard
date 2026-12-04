"""Tests for the TrackNet training code.

Torch is NOT in requirements.txt on purpose — the daily ETL workflow should
not install two gigabytes of CUDA wheels to publish a dashboard. Everything
that can be tested without torch is, and the rest skips cleanly.
"""

import csv

import pytest

from tracknet.data import Label, TrackNetDataset, Clip, make_heatmap, read_labels
from tracknet.metrics import Counts, locate, score_batch, score_frame
from tracknet.train import split_clips

import numpy as np


# --- heatmaps ---------------------------------------------------------------

def test_heatmap_is_centred_and_compact():
    hm = make_heatmap(144, 256, 100.0, 50.0, sigma=2.5)
    assert hm.shape == (144, 256)
    assert hm.max() == pytest.approx(1.0)
    assert locate(hm) == pytest.approx((100.0, 50.0), abs=0.2)
    # a shuttle target must stay tiny; a fat blob trains a fat, imprecise model
    assert 0 < hm.sum() < 80


def test_heatmap_is_empty_when_the_shuttle_is_absent():
    assert make_heatmap(144, 256, None, None).sum() == 0
    # out of frame counts as absent rather than clamping to the edge, which
    # would teach the model that the border is where shuttles live
    assert make_heatmap(144, 256, -5.0, 50.0).sum() == 0
    assert make_heatmap(144, 256, 300.0, 50.0).sum() == 0


def test_heatmap_near_the_border_is_clipped_not_wrapped():
    hm = make_heatmap(144, 256, 1.0, 1.0, sigma=2.5)
    assert hm.sum() > 0
    assert hm[-1, -1] == 0


# --- labels -----------------------------------------------------------------

def _write_csv(path, rows):
    with open(path, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["Frame", "Visibility", "X", "Y"])
        w.writerows(rows)


def test_read_labels_fills_gaps_instead_of_shifting(tmp_path):
    p = tmp_path / "c.csv"
    _write_csv(p, [[0, 1, 10, 20], [2, 1, 30, 40]])   # frame 1 missing
    labels = read_labels(p)
    assert len(labels) == 3
    assert labels[0] == Label(True, 10.0, 20.0)
    assert labels[1].visible is False          # the gap, not frame 2 moved down
    assert labels[2] == Label(True, 30.0, 40.0)


def test_read_labels_accepts_a_bom_and_mixed_case_headers(tmp_path):
    p = tmp_path / "c.csv"
    p.write_text("﻿frame,VISIBILITY,x,Y\n0,1,5,6\n", encoding="utf-8")
    assert read_labels(p) == [Label(True, 5.0, 6.0)]


# --- dataset windows --------------------------------------------------------

def _clip(n_frames, labels=None, size=(1280, 720)):
    return Clip(
        frames_dir=None,
        labels=labels or [Label(True, 640.0, 360.0)] * n_frames,
        source_size=size,
        frame_paths=[f"{i:06d}.jpg" for i in range(n_frames)],
    )


def test_windows_cover_every_consecutive_triplet():
    ds = TrackNetDataset([_clip(10)], in_frames=3)
    assert len(ds) == 8                      # 10 frames -> 8 windows of 3
    assert ds.index[0] == (0, 0)
    assert ds.index[-1] == (0, 7)


def test_short_clips_yield_no_windows():
    ds = TrackNetDataset([_clip(2)], in_frames=3)
    assert len(ds) == 0


def test_labels_are_rescaled_from_the_source_resolution():
    clip = _clip(3, size=(1280, 720))
    ds = TrackNetDataset([clip], size=(512, 288))
    x, y = ds.scaled(clip, Label(True, 1280.0 / 2, 720.0 / 2))
    assert (x, y) == pytest.approx((256.0, 144.0))


def test_targets_mark_invisible_frames_as_empty():
    labels = [Label(True, 640.0, 360.0), Label(False, 0.0, 0.0), Label(True, 640.0, 360.0)]
    ds = TrackNetDataset([_clip(3, labels)], size=(256, 144))
    t = ds.targets(ds.clips[0], 0)
    assert t.shape == (3, 144, 256)
    assert t[0].sum() > 0 and t[2].sum() > 0
    assert t[1].sum() == 0


def test_out_frames_one_targets_only_the_last_frame():
    ds = TrackNetDataset([_clip(5)], out_frames=1, size=(256, 144))
    assert ds.targets(ds.clips[0], 0).shape == (1, 144, 256)


def test_out_frames_must_be_one_or_match_in_frames():
    with pytest.raises(ValueError):
        TrackNetDataset([_clip(5)], in_frames=3, out_frames=2)


# --- metrics ----------------------------------------------------------------

def test_locate_picks_the_largest_blob():
    hm = np.zeros((64, 64), dtype=np.float32)
    hm[10:12, 10:12] = 0.9          # small
    hm[40:46, 40:46] = 0.8          # large
    x, y = locate(hm)
    assert 40 <= x <= 46 and 40 <= y <= 46


def test_locate_ignores_single_pixel_speckle():
    hm = np.zeros((32, 32), dtype=np.float32)
    hm[5, 5] = 1.0
    assert locate(hm, min_area=2) is None


def test_score_frame_separates_the_two_false_positive_kinds():
    assert score_frame((10, 10), (11, 10)).tp == 1
    assert score_frame((10, 10), (40, 10)).fp2 == 1    # found, but wrong place
    assert score_frame((10, 10), None).fp1 == 1        # hallucinated
    assert score_frame(None, (10, 10)).fn == 1
    assert score_frame(None, None).tn == 1


def test_a_model_that_predicts_nothing_scores_zero_recall():
    truths = [(10.0, 10.0)] * 5
    blank = np.zeros((5, 32, 32), dtype=np.float32)
    c = score_batch(blank, truths)
    assert c.fn == 5 and c.recall == 0.0 and c.f1 == 0.0


def test_counts_metrics():
    c = Counts(tp=8, tn=1, fp1=1, fp2=1, fn=2)
    assert c.total == 13
    assert c.precision == pytest.approx(8 / 10)
    assert c.recall == pytest.approx(8 / 11)
    assert 0 < c.f1 < 1


# --- splitting --------------------------------------------------------------

def test_split_is_by_clip_and_never_overlaps():
    clips = list(range(10))
    train, val = split_clips(clips, 0.2, seed=1)
    assert len(train) + len(val) == 10
    assert not set(train) & set(val)
    assert len(val) == 2


def test_split_refuses_a_single_clip():
    with pytest.raises(SystemExit):
        split_clips([1], 0.2, seed=0)


# --- model (torch only) -----------------------------------------------------

def test_model_shapes_and_backward():
    torch = pytest.importorskip("torch")
    from tracknet.losses import weighted_bce
    from tracknet.model import TrackNetV2

    m = TrackNetV2(width=8)
    x = torch.rand(2, 9, 144, 256)
    y = m(x)
    assert y.shape == (2, 3, 144, 256)
    assert float(y.detach().min()) >= 0.0 and float(y.detach().max()) <= 1.0

    target = torch.zeros_like(y)
    target[0, 0, 50, 60] = 1.0
    loss = weighted_bce(y, target)
    loss.backward()
    assert any(p.grad is not None and p.grad.abs().sum() > 0 for p in m.parameters())


def test_model_rejects_sizes_it_cannot_halve_three_times():
    torch = pytest.importorskip("torch")
    from tracknet.model import TrackNetV2

    with pytest.raises(ValueError):
        TrackNetV2(width=8)(torch.rand(1, 9, 145, 256))


def test_weighted_bce_punishes_an_all_background_prediction():
    torch = pytest.importorskip("torch")
    from tracknet.losses import weighted_bce

    target = torch.zeros(1, 1, 32, 32)
    target[0, 0, 16, 16] = 1.0
    blind = torch.full_like(target, 1e-6)                 # predicts nothing
    good = target.clamp(1e-6, 1 - 1e-6)
    assert float(weighted_bce(blind, target)) > float(weighted_bce(good, target))


def test_grayscale_model_takes_one_channel_per_frame():
    torch = pytest.importorskip("torch")
    from tracknet.model import TrackNetV2

    m = TrackNetV2(channels=1, width=8)
    assert m(torch.rand(1, 3, 144, 256)).shape == (1, 3, 144, 256)
