"""Turning a heatmap into a coordinate, and scoring it.

The five-way split below is the one the TrackNetV2 paper reports, and it is
more useful than a single accuracy number because the two failure modes have
completely different fixes:

    TP   shuttle present, found, within tolerance
    TN   shuttle absent, nothing predicted
    FP1  shuttle absent, something predicted  -> hallucination; raise threshold
    FP2  shuttle present, found, but too far  -> localisation error; train more
    FN   shuttle present, nothing predicted   -> misses; lower threshold

A model can look fine on accuracy while being entirely FP1, which on a trail
overlay means a line drawn through empty air.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np


def locate(heatmap: np.ndarray, threshold: float = 0.5, min_area: int = 2):
    """Centroid of the largest above-threshold blob, or None.

    Intensity-weighted within the blob, which gives sub-pixel placement and
    matters because the whole object is only a few pixels wide.
    """
    mask = heatmap >= threshold
    if not mask.any():
        return None

    h, w = mask.shape
    labels = np.zeros((h, w), dtype=np.int32)
    best, best_area = 0, 0
    current = 0
    stack: list[tuple[int, int]] = []
    for sy in range(h):
        for sx in range(w):
            if not mask[sy, sx] or labels[sy, sx]:
                continue
            current += 1
            area = 0
            stack.append((sy, sx))
            labels[sy, sx] = current
            while stack:
                y, x = stack.pop()
                area += 1
                for dy in (-1, 0, 1):
                    for dx in (-1, 0, 1):
                        ny, nx = y + dy, x + dx
                        if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not labels[ny, nx]:
                            labels[ny, nx] = current
                            stack.append((ny, nx))
            if area > best_area:
                best, best_area = current, area

    if best_area < min_area:
        return None
    ys, xs = np.nonzero(labels == best)
    weights = heatmap[ys, xs].astype(np.float64)
    total = weights.sum()
    if total <= 0:
        return float(xs.mean()), float(ys.mean())
    return float((xs * weights).sum() / total), float((ys * weights).sum() / total)


@dataclass
class Counts:
    tp: int = 0
    tn: int = 0
    fp1: int = 0
    fp2: int = 0
    fn: int = 0

    def __add__(self, other: "Counts") -> "Counts":
        return Counts(
            self.tp + other.tp, self.tn + other.tn,
            self.fp1 + other.fp1, self.fp2 + other.fp2, self.fn + other.fn,
        )

    @property
    def total(self) -> int:
        return self.tp + self.tn + self.fp1 + self.fp2 + self.fn

    @property
    def accuracy(self) -> float:
        return (self.tp + self.tn) / self.total if self.total else 0.0

    @property
    def precision(self) -> float:
        d = self.tp + self.fp1 + self.fp2
        return self.tp / d if d else 0.0

    @property
    def recall(self) -> float:
        d = self.tp + self.fn + self.fp2
        return self.tp / d if d else 0.0

    @property
    def f1(self) -> float:
        p, r = self.precision, self.recall
        return 2 * p * r / (p + r) if (p + r) else 0.0

    def as_dict(self) -> dict:
        return {
            "tp": self.tp, "tn": self.tn, "fp1": self.fp1, "fp2": self.fp2, "fn": self.fn,
            "accuracy": round(self.accuracy, 4),
            "precision": round(self.precision, 4),
            "recall": round(self.recall, 4),
            "f1": round(self.f1, 4),
        }


def score_frame(pred_xy, true_xy, tolerance: float = 4.0) -> Counts:
    """Classify one frame. ``*_xy`` is ``(x, y)`` or None."""
    if true_xy is None:
        return Counts(tn=1) if pred_xy is None else Counts(fp1=1)
    if pred_xy is None:
        return Counts(fn=1)
    d = float(np.hypot(pred_xy[0] - true_xy[0], pred_xy[1] - true_xy[1]))
    return Counts(tp=1) if d <= tolerance else Counts(fp2=1)


def score_batch(heatmaps, truths, threshold: float = 0.5, tolerance: float = 4.0) -> Counts:
    """``heatmaps``: (N, H, W) array. ``truths``: N entries of (x, y) or None."""
    total = Counts()
    for hm, truth in zip(heatmaps, truths):
        total = total + score_frame(locate(np.asarray(hm), threshold), truth, tolerance)
    return total
