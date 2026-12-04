"""TrackNetV2 — heatmap regression for a tiny, fast, motion-blurred object.

The shape of the problem, and why the architecture looks like this:

* A shuttlecock is a dozen pixels across and can cross a third of the frame
  between two 30 fps frames. A box detector trained on object classes has
  nothing to latch onto; a per-pixel heatmap does.
* A single frame is often hopeless — the shuttle is a smear, or hidden against
  a bright ceiling. Three consecutive frames are stacked on the channel axis so
  the network sees the motion itself, not just an appearance.
* The decoder predicts one heatmap per input frame ("3 in, 3 out"), so a
  forward pass labels three frames instead of one. That is what makes the
  thing affordable to run over a whole match.

Skip connections are concatenative, U-Net style: localising a 3-pixel object
needs the encoder's high-resolution detail back, and addition throws away too
much of it.
"""

from __future__ import annotations

import torch
import torch.nn as nn


def _block(c_in: int, c_out: int, n: int) -> nn.Sequential:
    """n x (3x3 conv -> ReLU -> BatchNorm), VGG-style."""
    layers: list[nn.Module] = []
    for i in range(n):
        layers += [
            nn.Conv2d(c_in if i == 0 else c_out, c_out, kernel_size=3, padding=1),
            nn.ReLU(inplace=True),
            nn.BatchNorm2d(c_out),
        ]
    return nn.Sequential(*layers)


class TrackNetV2(nn.Module):
    """
    Args:
        in_frames:  consecutive frames fed per sample (3 is the standard).
        out_frames: heatmaps produced per sample; equal to ``in_frames`` for
            the "3 in 3 out" configuration, or 1 to predict only the last
            frame.
        channels:   3 for RGB input, 1 for grayscale. Grayscale costs a little
            accuracy and buys a third of the input bandwidth; worth trying if
            you are bandwidth-bound on a phone.
        width:      base channel count. 64 is the published model; 32 halves
            the parameters and is a reasonable starting point if you intend to
            run this in a browser.
    """

    def __init__(
        self,
        in_frames: int = 3,
        out_frames: int = 3,
        channels: int = 3,
        width: int = 64,
    ) -> None:
        super().__init__()
        self.in_frames = in_frames
        self.out_frames = out_frames
        self.channels = channels
        c_in = in_frames * channels
        w = width

        self.enc1 = _block(c_in, w, 2)
        self.enc2 = _block(w, w * 2, 2)
        self.enc3 = _block(w * 2, w * 4, 3)
        self.enc4 = _block(w * 4, w * 8, 3)

        self.pool = nn.MaxPool2d(2, 2)
        self.up = nn.Upsample(scale_factor=2, mode="nearest")

        self.dec3 = _block(w * 8 + w * 4, w * 4, 3)
        self.dec2 = _block(w * 4 + w * 2, w * 2, 2)
        self.dec1 = _block(w * 2 + w, w, 2)

        self.head = nn.Conv2d(w, out_frames, kernel_size=1)

        for m in self.modules():
            if isinstance(m, nn.Conv2d):
                nn.init.kaiming_normal_(m.weight, nonlinearity="relu")
                if m.bias is not None:
                    nn.init.zeros_(m.bias)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        """
        Args:
            x: ``(B, in_frames * channels, H, W)``, float in [0, 1].
               H and W must each be divisible by 8.
        Returns:
            ``(B, out_frames, H, W)`` of per-pixel probabilities.
        """
        if x.shape[-1] % 8 or x.shape[-2] % 8:
            raise ValueError(
                f"input {tuple(x.shape[-2:])} must be divisible by 8 on both axes"
            )

        e1 = self.enc1(x)                 # H
        e2 = self.enc2(self.pool(e1))     # H/2
        e3 = self.enc3(self.pool(e2))     # H/4
        e4 = self.enc4(self.pool(e3))     # H/8

        d3 = self.dec3(torch.cat([self.up(e4), e3], dim=1))   # H/4
        d2 = self.dec2(torch.cat([self.up(d3), e2], dim=1))   # H/2
        d1 = self.dec1(torch.cat([self.up(d2), e1], dim=1))   # H

        return torch.sigmoid(self.head(d1))

    @torch.no_grad()
    def parameter_count(self) -> int:
        return sum(p.numel() for p in self.parameters())
