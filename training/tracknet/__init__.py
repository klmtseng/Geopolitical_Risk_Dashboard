"""TrackNetV2 shuttlecock detection — training, evaluation and export.

See ../README.md for the pipeline and the Colab notebook that drives it.

Torch-dependent names are resolved lazily (PEP 562). Importing this package
must not drag in two gigabytes of CUDA wheels: the data, label and metric code
is pure NumPy and is used by tests that run in CI, where torch is not
installed.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from .data import Clip, Label, TrackNetDataset, index_clips, make_heatmap, read_labels
from .metrics import Counts, locate, score_batch, score_frame

if TYPE_CHECKING:  # import for type checkers only
    from .losses import weighted_bce
    from .model import TrackNetV2

_LAZY = {"TrackNetV2": ".model", "weighted_bce": ".losses"}


def __getattr__(name: str):
    module = _LAZY.get(name)
    if module is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    from importlib import import_module

    return getattr(import_module(module, __name__), name)


def __dir__() -> list[str]:
    return sorted(__all__)


__all__ = [
    "TrackNetV2", "weighted_bce",
    "Counts", "locate", "score_batch", "score_frame",
    "Clip", "Label", "TrackNetDataset", "index_clips", "make_heatmap", "read_labels",
]
