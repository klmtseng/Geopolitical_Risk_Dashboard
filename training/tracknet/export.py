"""Export a checkpoint to ONNX, for onnxruntime-web in the browser app.

    python -m tracknet.export --checkpoint runs/tracknet/best.pt --out shuttle.onnx

Opset 17 covers everything here and is what onnxruntime-web supports. The
batch axis is dynamic; height and width are fixed, because the browser side
always feeds the same resolution and fixed shapes let the WebGPU backend plan
its buffers once.

The exporter verifies the ONNX graph against the PyTorch model before writing,
since a silently wrong export looks exactly like a badly trained model.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--checkpoint", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--opset", type=int, default=17)
    ap.add_argument("--skip-check", action="store_true")
    args = ap.parse_args(argv)

    import torch

    from .model import TrackNetV2

    ck = torch.load(args.checkpoint, map_location="cpu", weights_only=False)
    cfg = ck.get("args", {})
    in_frames = cfg.get("in_frames", 3)
    out_frames = cfg.get("out_frames", 3)
    grayscale = cfg.get("grayscale", False)
    width = cfg.get("width", 64)
    size = tuple(cfg.get("size", (512, 288)))

    model = TrackNetV2(
        in_frames=in_frames, out_frames=out_frames,
        channels=1 if grayscale else 3, width=width,
    )
    model.load_state_dict(ck["model"])
    model.eval()

    channels = in_frames * (1 if grayscale else 3)
    dummy = torch.rand(1, channels, size[1], size[0])

    args.out.parent.mkdir(parents=True, exist_ok=True)
    torch.onnx.export(
        model, dummy, str(args.out),
        input_names=["frames"], output_names=["heatmaps"],
        dynamic_axes={"frames": {0: "batch"}, "heatmaps": {0: "batch"}},
        opset_version=args.opset,
        do_constant_folding=True,
    )

    meta = {
        "input": {"name": "frames", "shape": [None, channels, size[1], size[0]],
                  "layout": "NCHW", "range": [0, 1]},
        "output": {"name": "heatmaps", "shape": [None, out_frames, size[1], size[0]]},
        "in_frames": in_frames, "out_frames": out_frames,
        "grayscale": grayscale, "width": width,
        "train_size": list(size),
        "best_f1": ck.get("best_f1"),
    }
    meta_path = args.out.with_suffix(".json")
    meta_path.write_text(json.dumps(meta, indent=2))

    size_mb = args.out.stat().st_size / 1e6
    print(f"wrote {args.out} ({size_mb:.1f} MB) and {meta_path}")

    if args.skip_check:
        return 0
    try:
        import onnxruntime as ort
    except ImportError:
        print("! onnxruntime not installed — skipping the equivalence check "
              "(pip install onnxruntime)")
        return 0

    sess = ort.InferenceSession(str(args.out), providers=["CPUExecutionProvider"])
    onnx_out = sess.run(["heatmaps"], {"frames": dummy.numpy()})[0]
    with torch.no_grad():
        torch_out = model(dummy).numpy()
    diff = float(np.abs(onnx_out - torch_out).max())
    print(f"max |onnx - torch| = {diff:.2e}")
    if diff > 1e-3:
        raise SystemExit(f"ONNX output diverges from PyTorch by {diff:.2e}; not usable")
    print("export verified")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
