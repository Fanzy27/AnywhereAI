#!/usr/bin/env python3
"""Encodes recorded live-studio frames into crisp animated WebP micro-demos and 1080p H.264 promo MP4s.
Run via: uv run --with imageio-ffmpeg --with pillow python scripts/readme-demos/encode-media.py --lang zh|en
"""
import argparse
import os
import subprocess
import sys
import tempfile
from pathlib import Path
import imageio_ffmpeg

REPO = Path(__file__).resolve().parents[2]
DEMOS_OUT = REPO / "docs" / "assets" / "readme" / "demos"
VIDEOS_OUT = REPO / "docs" / "assets" / "readme" / "videos"
FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()

CLIPS = [
    ("routing-and-acceptance", 1440, 12, 74),
    ("source-monitoring", 1440, 12, 74),
    ("multi-agent-devices", 1440, 12, 74),
    ("markdown-vault", 1440, 12, 74),
]


def run(cmd: list[str]) -> None:
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if res.returncode != 0:
        print("FFMPEG FAILED:", " ".join(cmd), file=sys.stderr)
        print(res.stderr[-1500:], file=sys.stderr)
        raise SystemExit(res.returncode)


def encode_webp(list_txt: Path, out_webp: Path, width: int, fps: int, quality: int) -> None:
    run([
        FFMPEG, "-y",
        "-f", "concat", "-safe", "0", "-i", str(list_txt),
        "-vf", f"fps={fps},scale={width}:-2:flags=lanczos",
        "-loop", "0",
        "-c:v", "libwebp_anim",
        "-q:v", str(quality),
        "-compression_level", "4",
        str(out_webp),
    ])
    kb = out_webp.stat().st_size / 1024
    print(f"  wrote {out_webp.name} ({kb:.0f} KB)")


def make_still_mp4(img: Path, out_mp4: Path, dur: float) -> None:
    run([
        FFMPEG, "-y",
        "-loop", "1", "-t", f"{dur:.2f}", "-i", str(img),
        "-vf", "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=#f6f2ea,fps=30,format=yuv420p",
        "-c:v", "libx264", "-crf", "18", "-preset", "fast",
        "-an", str(out_mp4),
    ])


def make_clip_mp4(list_txt: Path, out_mp4: Path, max_dur: float, bg_hex: str) -> float:
    run([
        FFMPEG, "-y",
        "-f", "concat", "-safe", "0", "-i", str(list_txt),
        "-t", f"{max_dur:.2f}",
        "-vf", f"fps=30,scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color={bg_hex},format=yuv420p",
        "-c:v", "libx264", "-crf", "18", "-preset", "fast",
        "-an", str(out_mp4),
    ])
    # Measure actual duration using ffmpeg stderr probe
    probe = subprocess.run([FFMPEG, "-i", str(out_mp4)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    for line in probe.stderr.splitlines():
        if "Duration:" in line:
            part = line.split("Duration:")[1].split(",")[0].strip()
            h, m, s = part.split(":")
            return int(h) * 3600 + int(m) * 60 + float(s)
    return max_dur


def stitch_promo(lang: str, frame_root: Path) -> None:
    DEMOS_OUT.mkdir(parents=True, exist_ok=True)
    VIDEOS_OUT.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix=f"aa-promo-{lang}-"))

    segments: list[tuple[Path, float]] = []
    # 1. Intro slate (2.8s)
    intro_mp4 = work / "00-intro.mp4"
    make_still_mp4(frame_root / "slate-intro.png", intro_mp4, 2.8)
    segments.append((intro_mp4, 2.8))

    # 2. Four live-UI highlights in narrative order
    order = [
        ("source-monitoring", 8.0, "#faf8f5"),
        ("routing-and-acceptance", 10.5, "#faf8f5"),
        ("multi-agent-devices", 7.2, "#141414"),
        ("markdown-vault", 7.5, "#faf8f5"),
    ]
    for idx, (clip, max_dur, bg) in enumerate(order, start=1):
        lst = frame_root / clip / "list.txt"
        if not lst.exists():
            continue
        seg = work / f"0{idx}-{clip}.mp4"
        actual = make_clip_mp4(lst, seg, max_dur, bg)
        segments.append((seg, actual))

    # 3. Outro slate (3.6s)
    outro_mp4 = work / "99-outro.mp4"
    make_still_mp4(frame_root / "slate-outro.png", outro_mp4, 3.6)
    segments.append((outro_mp4, 3.6))

    # Build smooth xfade filtergraph across all segments
    fade = 0.42
    inputs: list[str] = []
    for seg, _ in segments:
        inputs.extend(["-i", str(seg)])

    filters: list[str] = []
    prev_label = "[0:v]"
    offset = segments[0][1] - fade
    for i in range(1, len(segments)):
        out_label = f"[v{i}]" if i < len(segments) - 1 else "[vout]"
        filters.append(
            f"{prev_label}[{i}:v]xfade=transition=fade:duration={fade:.2f}:offset={max(0.1, offset):.2f}{out_label}"
        )
        prev_label = out_label
        offset += segments[i][1] - fade

    out_mp4 = VIDEOS_OUT / f"hero-loop-{lang}.mp4"
    run([
        FFMPEG, "-y",
        *inputs,
        "-filter_complex", ";".join(filters),
        "-map", "[vout]",
        "-c:v", "libx264", "-crf", "22", "-preset", "medium",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        str(out_mp4),
    ])
    mb = out_mp4.stat().st_size / (1024 * 1024)
    print(f"  wrote {out_mp4.name} ({mb:.2f} MB)")

    # Also build a compact looping WebP version for inline README display
    out_webp = DEMOS_OUT / f"hero-loop-{lang}.webp"
    run([
        FFMPEG, "-y",
        "-i", str(out_mp4),
        "-vf", "fps=9,scale=1120:-2:flags=lanczos",
        "-loop", "0",
        "-c:v", "libwebp_anim",
        "-q:v", "70",
        "-compression_level", "4",
        str(out_webp),
    ])
    kb = out_webp.stat().st_size / 1024
    print(f"  wrote {out_webp.name} ({kb:.0f} KB)")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--lang", choices=["zh", "en"], required=True)
    args = ap.parse_args()
    frame_root = Path(tempfile.gettempdir()) / "aa-studio-frames" / args.lang
    if not frame_root.exists():
        raise SystemExit(f"Missing frame dir: {frame_root}")

    print(f"[encode:{args.lang}] encoding 4 focused WebP micro-demos...")
    for clip, w, fps, q in CLIPS:
        lst = frame_root / clip / "list.txt"
        if lst.exists():
            encode_webp(lst, DEMOS_OUT / f"{clip}-{args.lang}.webp", w, fps, q)

    print(f"[encode:{args.lang}] stitching 35s H.264 promo MP4 + hero WebP loop...")
    stitch_promo(args.lang, frame_root)


if __name__ == "__main__":
    main()
