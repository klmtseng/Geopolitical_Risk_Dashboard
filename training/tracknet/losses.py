"""Loss for a heatmap that is ~99.99% background.

Plain binary cross-entropy is useless here: predicting zero everywhere scores
almost perfectly, and that is exactly the minimum gradient descent walks into.
The weighting below is the focal-style term from the TrackNetV2 paper — each
pixel's contribution is scaled by how wrong the prediction already is, so the
handful of shuttle pixels keep producing gradient long after the background
has been learned.
"""

from __future__ import annotations

import torch


def weighted_bce(pred: torch.Tensor, target: torch.Tensor, eps: float = 1e-7) -> torch.Tensor:
    """
    Args:
        pred: probabilities in [0, 1], any shape.
        target: same shape, in [0, 1].
    """
    if pred.shape != target.shape:
        raise ValueError(f"shape mismatch: pred {tuple(pred.shape)} vs target {tuple(target.shape)}")
    p = pred.clamp(eps, 1.0 - eps)
    pos = (1.0 - p) ** 2 * target * torch.log(p)
    neg = p ** 2 * (1.0 - target) * torch.log(1.0 - p)
    return -(pos + neg).mean()
