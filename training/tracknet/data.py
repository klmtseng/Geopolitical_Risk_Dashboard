"""Dataset and ground-truth heatmaps.

Label format (one CSV per clip, the TrackNetV2 convention):

    Frame,Visibility,X,Y
    0,0,0,0
    1,1,812,344

``X``/``Y`` are pixel coordinates in the ORIGINAL video resolution; they are
rescaled here, so changing the training resolution needs no relabelling.
``Visibility`` 0 means the shuttle is not identifiable in that frame — those
frames get an all-zero heatmap, which is a real training signal ("nothing
here"), not a gap to skip.
"""

from __future__ import annotations

import csv
import math
from dataclasses import dataclass
from pathlib import Path

import numpy as np


def make_heatmap(
    h: int,
    w: int,
    cx: float | None,
    cy: float | None,
    sigma: float = 2.5,
    binarize: bool = True,
) -> np.ndarray:
    """A Gaussian blob at (cx, cy), or all zeros when the shuttle is absent.

    ``binarize`` reproduces the published setup: the Gaussian is thresholded
    into a small disc, which makes the target unambiguous and the detection
    threshold at inference meaningful. Soft targets train slightly smoother
    heatmaps; both work, so it is a flag rather than a decision.
    """
    out = np.zeros((h, w), dtype=np.float32)
    if cx is None or cy is None:
        return out
    if not (0 <= cx < w and 0 <= cy < h):
        return out
    r = int(math.ceil(sigma * 3))
    x0, x1 = max(0, int(cx) - r), min(w, int(cx) + r + 1)
    y0, y1 = max(0, int(cy) - r), min(h, int(cy) + r + 1)
    if x0 >= x1 or y0 >= y1:
        return out
    ys = np.arange(y0, y1, dtype=np.float32)[:, None]
    xs = np.arange(x0, x1, dtype=np.float32)[None, :]
    patch = np.exp(-(((xs - cx) ** 2) + ((ys - cy) ** 2)) / (2.0 * sigma * sigma))
    if binarize:
        patch = (patch >= 0.5).astype(np.float32)
    out[y0:y1, x0:x1] = patch
    return out


@dataclass(frozen=True)
class Label:
    visible: bool
    x: float
    y: float


def read_labels(csv_path: str | Path) -> list[Label]:
    """Read a clip's CSV, indexed by frame number.

    Gaps in ``Frame`` are filled with invisible entries rather than silently
    shifting every later label by one — a mislabelled offset is invisible in
    the loss curve and ruins the model.
    """
    rows: dict[int, Label] = {}
    with open(csv_path, newline="", encoding="utf-8-sig") as fh:
        for rec in csv.DictReader(fh):
            keys = {k.lower().strip(): k for k in rec}
            frame = int(float(rec[keys["frame"]]))
            vis = int(float(rec[keys["visibility"]])) > 0
            x = float(rec[keys["x"]] or 0.0)
            y = float(rec[keys["y"]] or 0.0)
            rows[frame] = Label(vis, x, y)
    if not rows:
        return []
    return [rows.get(i, Label(False, 0.0, 0.0)) for i in range(max(rows) + 1)]


@dataclass(frozen=True)
class Clip:
    """A directory of extracted frames plus its labels."""

    frames_dir: Path
    labels: list[Label]
    source_size: tuple[int, int]          # (width, height) of the original video
    frame_paths: list[Path]

    @property
    def usable(self) -> int:
        return min(len(self.labels), len(self.frame_paths))


def index_clips(root: str | Path, pattern: str = "*.csv") -> list[Clip]:
    """Discover clips under ``root``.

    Expects, for each clip, ``<name>/`` holding frames as zero-padded images
    and ``<name>.csv`` beside it. ``prepare.py`` produces exactly this layout.
    """
    root = Path(root)
    clips: list[Clip] = []
    for csv_path in sorted(root.rglob(pattern)):
        frames_dir = csv_path.with_suffix("")
        if not frames_dir.is_dir():
            continue
        frame_paths = sorted(
            p for p in frames_dir.iterdir() if p.suffix.lower() in {".jpg", ".jpeg", ".png"}
        )
        if not frame_paths:
            continue
        size_file = frames_dir / "size.txt"
        if size_file.exists():
            w, h = (int(v) for v in size_file.read_text().split())
        else:
            from PIL import Image  # imported lazily: only needed without size.txt

            with Image.open(frame_paths[0]) as im:
                w, h = im.size
        clips.append(Clip(frames_dir, read_labels(csv_path), (w, h), frame_paths))
    return clips


class TrackNetDataset:
    """Sliding windows of ``in_frames`` consecutive frames.

    Implemented against the ``torch.utils.data.Dataset`` protocol without
    importing torch, so the indexing and heatmap logic can be tested without a
    GPU stack installed.
    """

    def __init__(
        self,
        clips: list[Clip],
        in_frames: int = 3,
        out_frames: int = 3,
        size: tuple[int, int] = (512, 288),
        sigma: float = 2.5,
        grayscale: bool = False,
        binarize: bool = True,
    ) -> None:
        if out_frames not in (1, in_frames):
            raise ValueError("out_frames must be 1 or equal to in_frames")
        self.clips = clips
        self.in_frames = in_frames
        self.out_frames = out_frames
        self.width, self.height = size
        self.sigma = sigma
        self.grayscale = grayscale
        self.binarize = binarize
        # (clip index, first frame of the window)
        self.index: list[tuple[int, int]] = [
            (ci, start)
            for ci, clip in enumerate(clips)
            for start in range(max(0, clip.usable - in_frames + 1))
        ]

    def __len__(self) -> int:
        return len(self.index)

    def scaled(self, clip: Clip, label: Label) -> tuple[float | None, float | None]:
        if not label.visible:
            return None, None
        sw, sh = clip.source_size
        return label.x * self.width / sw, label.y * self.height / sh

    def targets(self, clip: Clip, start: int) -> np.ndarray:
        """Heatmap stack for one window — the part worth testing on its own."""
        frames = (
            range(start, start + self.in_frames)
            if self.out_frames > 1
            else [start + self.in_frames - 1]
        )
        return np.stack(
            [
                make_heatmap(
                    self.height,
                    self.width,
                    *self.scaled(clip, clip.labels[i]),
                    sigma=self.sigma,
                    binarize=self.binarize,
                )
                for i in frames
            ]
        )

    def __getitem__(self, i: int):
        import torch
        from PIL import Image

        ci, start = self.index[i]
        clip = self.clips[ci]
        mode = "L" if self.grayscale else "RGB"
        planes = []
        for f in range(start, start + self.in_frames):
            with Image.open(clip.frame_paths[f]) as im:
                im = im.convert(mode).resize((self.width, self.height), Image.BILINEAR)
                arr = np.asarray(im, dtype=np.float32) / 255.0
            planes.append(arr[..., None] if self.grayscale else arr)
        x = np.concatenate(planes, axis=2).transpose(2, 0, 1)
        return torch.from_numpy(np.ascontiguousarray(x)), torch.from_numpy(self.targets(clip, start))
