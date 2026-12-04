"""Run a trained model over a video and write shuttle positions.

    python -m tracknet.infer --checkpoint runs/tracknet/best.pt --video rally.mp4 \
        --csv rally_ball.csv [--overlay rally_tracked.mp4]

The CSV it writes is in the same format the training labels use, so a model's
output can be corrected by hand and fed straight back in as training data for
the next round. That loop is how you close the gap between footage the model
was trained on and footage from your own gym.
"""

from __future__ import annotations

import argparse
import csv
from collections import deque
from pathlib import Path

import numpy as np


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--checkpoint", required=True, type=Path)
    ap.add_argument("--video", required=True, type=Path)
    ap.add_argument("--csv", required=True, type=Path)
    ap.add_argument("--overlay", type=Path, default=None, help="also write an annotated video")
    ap.add_argument("--threshold", type=float, default=0.5)
    ap.add_argument("--trail", type=int, default=12, help="overlay trail length in frames")
    args = ap.parse_args(argv)

    import cv2
    import torch

    from .metrics import locate
    from .model import TrackNetV2

    ck = torch.load(args.checkpoint, map_location="cpu", weights_only=False)
    cfg = ck.get("args", {})
    in_frames = cfg.get("in_frames", 3)
    out_frames = cfg.get("out_frames", 3)
    grayscale = cfg.get("grayscale", False)
    w_in, h_in = tuple(cfg.get("size", (512, 288)))

    device = "cuda" if torch.cuda.is_available() else "cpu"
    model = TrackNetV2(in_frames=in_frames, out_frames=out_frames,
                       channels=1 if grayscale else 3, width=cfg.get("width", 64)).to(device)
    model.load_state_dict(ck["model"])
    model.eval()

    cap = cv2.VideoCapture(str(args.video))
    if not cap.isOpened():
        raise SystemExit(f"cannot open {args.video}")
    src_w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    src_h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0

    writer = None
    if args.overlay:
        writer = cv2.VideoWriter(str(args.overlay), cv2.VideoWriter_fourcc(*"mp4v"),
                                 fps, (src_w, src_h))

    sx, sy = src_w / w_in, src_h / h_in
    window: deque = deque(maxlen=in_frames)
    originals: deque = deque(maxlen=in_frames)
    results: list[tuple[int, int, float, float]] = []
    trail: deque = deque(maxlen=args.trail)
    index = 0

    def prep(frame):
        small = cv2.resize(frame, (w_in, h_in), interpolation=cv2.INTER_LINEAR)
        if grayscale:
            g = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY).astype(np.float32) / 255.0
            return g[..., None]
        return cv2.cvtColor(small, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0

    with torch.no_grad():
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            window.append(prep(frame))
            originals.append(frame)
            if len(window) < in_frames:
                continue

            x = np.concatenate(list(window), axis=2).transpose(2, 0, 1)[None]
            heat = model(torch.from_numpy(np.ascontiguousarray(x)).to(device))[0].cpu().numpy()

            # "3 in 3 out" labels all three frames, but consecutive windows
            # overlap, so only the newest frame's heatmap is taken — the older
            # two were already written by earlier windows.
            hm = heat[-1]
            pos = locate(hm, args.threshold)
            frame_no = index
            if pos is None:
                results.append((frame_no, 0, 0.0, 0.0))
                trail.append(None)
            else:
                px, py = pos[0] * sx, pos[1] * sy
                results.append((frame_no, 1, round(px, 2), round(py, 2)))
                trail.append((int(px), int(py)))

            if writer is not None:
                out = originals[-1].copy()
                pts = [p for p in trail if p]
                for i in range(1, len(pts)):
                    a = int(255 * i / max(len(pts), 1))
                    cv2.line(out, pts[i - 1], pts[i], (0, a, 255), 2)
                if trail and trail[-1]:
                    cv2.circle(out, trail[-1], 7, (0, 255, 255), 2)
                writer.write(out)
            index += 1

    cap.release()
    if writer is not None:
        writer.release()

    args.csv.parent.mkdir(parents=True, exist_ok=True)
    with open(args.csv, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["Frame", "Visibility", "X", "Y"])
        w.writerows(results)

    found = sum(1 for r in results if r[1])
    total = len(results)
    pct = 100 * found / total if total else 0
    print(f"{total} frames, shuttle found in {found} ({pct:.1f}%) -> {args.csv}")
    if args.overlay:
        print(f"overlay -> {args.overlay}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
