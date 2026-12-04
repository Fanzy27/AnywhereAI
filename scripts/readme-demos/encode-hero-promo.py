#!/usr/bin/env python3
"""Encodes the deterministic 1080p promo frames from /tmp/aa-promo-frames/<lang>/ into:
  1. docs/assets/readme/videos/hero-loop-<lang>.mp4  (1080p 30fps H.264, <= 10 MB, faststart)
  2. docs/assets/readme/demos/hero-loop-<lang>.webp  (960x540 clean zero-ghosting animated WebP via Pillow minimize_size=False)
Run via: uv run --with imageio-ffmpeg --with pillow python scripts/readme-demos/encode-hero-promo.py --lang zh|en
"""
import argparse
import subprocess
import sys
from pathlib import Path
from PIL import Image, ImageChops
import imageio_ffmpeg

REPO = Path(__file__).resolve().parents[2]
VIDEOS_OUT = REPO / "docs" / "assets" / "readme" / "videos"
DEMOS_OUT = REPO / "docs" / "assets" / "readme" / "demos"
FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()


def run_ffmpeg(cmd: list[str]) -> None:
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if res.returncode != 0:
        print("FFMPEG FAILED:", " ".join(cmd), file=sys.stderr)
        print(res.stderr[-2000:], file=sys.stderr)
        raise SystemExit(res.returncode)


def mean_abs_diff(a: Image.Image, b: Image.Image) -> float:
    diff = ImageChops.difference(a.resize((240, 135)), b.resize((240, 135)))
    hist = diff.histogram()
    total = 0
    count = 0
    for idx, cnt in enumerate(hist):
        total += (idx % 256) * cnt
        count += cnt
    return total / max(1, count)


def encode_clean_webp(frames_dir: Path, src_fps: int, out_webp: Path, width: int = 960, step: int = 3, quality: int = 80, diff_thresh: float = 0.28) -> None:
    """Builds a crisp, 100% zero-ghosting animated WebP using independent keyframes (minimize_size=False)
    and adaptive static-hold merging so smooth motion stays 10fps while holds cost 0 extra bytes."""
    files = sorted(frames_dir.glob("*.jpg"))
    if not files:
        raise SystemExit(f"No frames in {frames_dir}")

    step_ms = round((step / src_fps) * 1000)
    imgs: list[Image.Image] = []
    durs: list[int] = []
    last_img: Image.Image | None = None

    for idx in range(0, len(files), step):
        im = Image.open(files[idx]).convert("RGB")
        nh = round(im.height * (width / im.width)) & ~1
        im = im.resize((width, nh), Image.Resampling.LANCZOS)
        if last_img is not None and mean_abs_diff(last_img, im) < diff_thresh:
            durs[-1] += step_ms
            continue
        imgs.append(im)
        durs.append(step_ms)
        last_img = im

    imgs[0].save(
        out_webp,
        format="WEBP",
        save_all=True,
        append_images=imgs[1:],
        duration=durs,
        loop=0,
        quality=quality,
        method=4,
        minimize_size=False,  # Crucial: full clean keyframes -> zero inter-frame ghosting across light/dark cuts!
    )
    mb = out_webp.stat().st_size / (1024 * 1024)
    total_s = sum(durs) / 1000.0
    print(f"  wrote {out_webp.name} ({len(imgs)} clean keyframes, {total_s:.1f}s, {mb:.2f} MB)")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--lang", choices=["zh", "en"], required=True)
    ap.add_argument("--fps", type=int, default=30)
    ap.add_argument("--webp-only", action="store_true")
    args = ap.parse_args()

    frames_dir = Path("/tmp/aa-promo-frames") / args.lang
    if not frames_dir.exists():
        raise SystemExit(f"Missing frames dir: {frames_dir}")

    VIDEOS_OUT.mkdir(parents=True, exist_ok=True)
    DEMOS_OUT.mkdir(parents=True, exist_ok=True)

    if not args.webp_only:
        pattern = str(frames_dir / "%05d.jpg")
        out_mp4 = VIDEOS_OUT / f"hero-loop-{args.lang}.mp4"
        run_ffmpeg([
            FFMPEG, "-y",
            "-framerate", str(args.fps),
            "-i", pattern,
            "-c:v", "libx264",
            "-crf", "20",
            "-preset", "slow",
            "-pix_fmt", "yuv420p",
            "-movflags", "+faststart",
            "-an",
            str(out_mp4),
        ])
        mp4_mb = out_mp4.stat().st_size / (1024 * 1024)
        print(f"[encode:{args.lang}] wrote {out_mp4.name} ({mp4_mb:.2f} MB)")

    out_webp = DEMOS_OUT / f"hero-loop-{args.lang}.webp"
    print(f"[encode:{args.lang}] encoding zero-ghosting animated WebP...")
    encode_clean_webp(frames_dir, args.fps, out_webp, width=960, step=3, quality=78, diff_thresh=0.28)
    if out_webp.stat().st_size > 4.5 * 1024 * 1024:
        encode_clean_webp(frames_dir, args.fps, out_webp, width=960, step=4, quality=74, diff_thresh=0.35)


if __name__ == "__main__":
    main()
