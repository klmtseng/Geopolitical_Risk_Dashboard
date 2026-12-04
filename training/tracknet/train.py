"""Training loop.

    python -m tracknet.train --data data/ --epochs 30 --batch 8

Clips are split by CLIP, never by frame. Consecutive frames are almost
identical, so a random frame-level split puts near-duplicates on both sides
and reports a validation score that has nothing to do with new footage. This
is the single easiest way to fool yourself on this task.
"""

from __future__ import annotations

import argparse
import json
import math
import random
import time
from pathlib import Path

import numpy as np


def split_clips(clips, val_fraction: float, seed: int):
    if len(clips) < 2:
        raise SystemExit(
            f"found {len(clips)} clip(s); at least 2 are needed so validation "
            "can use footage the model never trained on"
        )
    order = list(range(len(clips)))
    random.Random(seed).shuffle(order)
    n_val = max(1, round(len(clips) * val_fraction))
    val_idx = set(order[:n_val])
    train = [c for i, c in enumerate(clips) if i not in val_idx]
    val = [c for i, c in enumerate(clips) if i in val_idx]
    if not train:
        raise SystemExit("validation fraction left no clips for training")
    return train, val


def evaluate(model, loader, device, threshold, tolerance, dataset):
    import torch
    from .metrics import Counts, score_frame, locate

    model.eval()
    totals = Counts()
    loss_sum, batches = 0.0, 0
    from .losses import weighted_bce

    with torch.no_grad():
        for x, y in loader:
            x, y = x.to(device), y.to(device)
            pred = model(x)
            loss_sum += float(weighted_bce(pred, y))
            batches += 1
            p = pred.detach().cpu().numpy()
            t = y.detach().cpu().numpy()
            for bi in range(p.shape[0]):
                for fi in range(p.shape[1]):
                    totals = totals + score_frame(
                        locate(p[bi, fi], threshold),
                        locate(t[bi, fi], 0.5),
                        tolerance,
                    )
    return totals, (loss_sum / batches if batches else math.nan)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", required=True, type=Path, help="output of tracknet.prepare")
    ap.add_argument("--out", type=Path, default=Path("runs/tracknet"))
    ap.add_argument("--epochs", type=int, default=30)
    ap.add_argument("--batch", type=int, default=8)
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--width", type=int, default=64, help="base channels; 32 for a browser-sized model")
    ap.add_argument("--size", type=int, nargs=2, default=(512, 288), metavar=("W", "H"))
    ap.add_argument("--in-frames", type=int, default=3)
    ap.add_argument("--out-frames", type=int, default=3)
    ap.add_argument("--grayscale", action="store_true")
    ap.add_argument("--sigma", type=float, default=2.5)
    ap.add_argument("--val-fraction", type=float, default=0.2)
    ap.add_argument("--threshold", type=float, default=0.5)
    ap.add_argument("--tolerance", type=float, default=4.0)
    ap.add_argument("--workers", type=int, default=2)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--resume", type=Path, default=None)
    args = ap.parse_args(argv)

    import torch
    from torch.utils.data import DataLoader

    from .data import TrackNetDataset, index_clips
    from .losses import weighted_bce
    from .model import TrackNetV2

    torch.manual_seed(args.seed)
    random.seed(args.seed)
    np.random.seed(args.seed)

    clips = index_clips(args.data)
    if not clips:
        raise SystemExit(f"no clips under {args.data} — run tracknet.prepare first")
    train_clips, val_clips = split_clips(clips, args.val_fraction, args.seed)
    print(f"{len(clips)} clips -> {len(train_clips)} train / {len(val_clips)} val (split by clip)")

    kw = dict(
        in_frames=args.in_frames, out_frames=args.out_frames,
        size=tuple(args.size), sigma=args.sigma, grayscale=args.grayscale,
    )
    train_ds = TrackNetDataset(train_clips, **kw)
    val_ds = TrackNetDataset(val_clips, **kw)
    print(f"{len(train_ds)} train windows / {len(val_ds)} val windows")

    device = "cuda" if torch.cuda.is_available() else "cpu"
    if device == "cpu":
        print("! no GPU visible — this will be extremely slow. In Colab: Runtime > Change runtime type > GPU")

    train_dl = DataLoader(train_ds, batch_size=args.batch, shuffle=True,
                          num_workers=args.workers, pin_memory=(device == "cuda"), drop_last=True)
    val_dl = DataLoader(val_ds, batch_size=args.batch, shuffle=False, num_workers=args.workers)

    model = TrackNetV2(
        in_frames=args.in_frames, out_frames=args.out_frames,
        channels=1 if args.grayscale else 3, width=args.width,
    ).to(device)
    print(f"model: {model.parameter_count():,} parameters")

    opt = torch.optim.Adam(model.parameters(), lr=args.lr)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=args.epochs)
    scaler = torch.amp.GradScaler(device, enabled=(device == "cuda"))

    start_epoch, best_f1 = 0, -1.0
    if args.resume and args.resume.exists():
        ck = torch.load(args.resume, map_location=device)
        model.load_state_dict(ck["model"])
        opt.load_state_dict(ck["optimizer"])
        start_epoch = ck["epoch"] + 1
        best_f1 = ck.get("best_f1", -1.0)
        print(f"resumed from {args.resume} at epoch {start_epoch}")

    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "config.json").write_text(json.dumps(vars(args), indent=2, default=str))
    history = []

    for epoch in range(start_epoch, args.epochs):
        model.train()
        t0, run, seen = time.time(), 0.0, 0
        for i, (x, y) in enumerate(train_dl):
            x, y = x.to(device, non_blocking=True), y.to(device, non_blocking=True)
            opt.zero_grad(set_to_none=True)
            with torch.amp.autocast(device, enabled=(device == "cuda")):
                loss = weighted_bce(model(x), y)
            scaler.scale(loss).backward()
            scaler.step(opt)
            scaler.update()
            run += float(loss)
            seen += 1
            if i % 50 == 0:
                print(f"  epoch {epoch} step {i}/{len(train_dl)} loss {run / seen:.5f}", flush=True)
        sched.step()

        counts, val_loss = evaluate(model, val_dl, device, args.threshold, args.tolerance, val_ds)
        m = counts.as_dict()
        print(f"epoch {epoch}: train {run / max(seen,1):.5f} | val {val_loss:.5f} | "
              f"F1 {m['f1']:.4f} P {m['precision']:.4f} R {m['recall']:.4f} "
              f"| TP {m['tp']} FP1 {m['fp1']} FP2 {m['fp2']} FN {m['fn']} "
              f"| {time.time() - t0:.0f}s", flush=True)
        history.append({"epoch": epoch, "train_loss": run / max(seen, 1), "val_loss": val_loss, **m})
        (args.out / "history.json").write_text(json.dumps(history, indent=2))

        ck = {"model": model.state_dict(), "optimizer": opt.state_dict(),
              "epoch": epoch, "best_f1": best_f1, "args": vars(args)}
        torch.save(ck, args.out / "last.pt")
        if m["f1"] > best_f1:
            best_f1 = m["f1"]
            ck["best_f1"] = best_f1
            torch.save(ck, args.out / "best.pt")
            print(f"  new best F1 {best_f1:.4f} -> {args.out / 'best.pt'}")

    print(f"\ndone. best F1 {best_f1:.4f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
