"""Decode clips into the frame-directory layout the dataset expects.

    python -m tracknet.prepare --src raw/ --dst data/ [--limit 0] [--jpeg-quality 92]

``--src`` is searched for ``<name>.mp4`` with a sibling ``<name>.csv`` (or
``<name>_ball.csv``). Each becomes::

    data/<name>.csv
    data/<name>/000000.jpg ...
    data/<name>/size.txt      # original "<width> <height>"

Decoding once up front rather than per epoch is the difference between a GPU
that is busy and one that spends the run waiting on a video decoder.
``size.txt`` records the ORIGINAL resolution so labels stay valid whatever
resolution you later train at.
"""

from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path


def find_pairs(src: Path) -> list[tuple[Path, Path]]:
    pairs = []
    for video in sorted(src.rglob("*.mp4")):
        for cand in (video.with_suffix(".csv"), video.with_name(video.stem + "_ball.csv")):
            if cand.exists():
                pairs.append((video, cand))
                break
        else:
            print(f"  ! no CSV beside {video.name}, skipping", file=sys.stderr)
    return pairs


def extract(video: Path, out_dir: Path, quality: int, limit: int) -> tuple[int, int, int]:
    import cv2

    cap = cv2.VideoCapture(str(video))
    if not cap.isOpened():
        raise RuntimeError(f"cannot open {video}")
    w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    out_dir.mkdir(parents=True, exist_ok=True)
    n = 0
    while limit <= 0 or n < limit:
        ok, frame = cap.read()
        if not ok:
            break
        cv2.imwrite(str(out_dir / f"{n:06d}.jpg"), frame, [cv2.IMWRITE_JPEG_QUALITY, quality])
        n += 1
    cap.release()
    (out_dir / "size.txt").write_text(f"{w} {h}\n")
    return n, w, h


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--src", required=True, type=Path)
    ap.add_argument("--dst", required=True, type=Path)
    ap.add_argument("--limit", type=int, default=0, help="frames per clip (0 = all)")
    ap.add_argument("--jpeg-quality", type=int, default=92)
    ap.add_argument("--force", action="store_true", help="re-extract clips already present")
    args = ap.parse_args(argv)

    pairs = find_pairs(args.src)
    if not pairs:
        print(f"no <name>.mp4 + <name>.csv pairs under {args.src}", file=sys.stderr)
        return 1

    args.dst.mkdir(parents=True, exist_ok=True)
    total = 0
    for video, csv_path in pairs:
        name = video.stem
        frames_dir = args.dst / name
        if frames_dir.exists() and not args.force:
            print(f"  = {name} already extracted")
            continue
        if frames_dir.exists():
            shutil.rmtree(frames_dir)
        n, w, h = extract(video, frames_dir, args.jpeg_quality, args.limit)
        shutil.copyfile(csv_path, args.dst / f"{name}.csv")
        print(f"  + {name}: {n} frames at {w}x{h}")
        total += n
    print(f"\n{len(pairs)} clips, {total} frames -> {args.dst}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
