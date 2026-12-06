#!/usr/bin/env python3
"""Composites a dedicated non-overlapping studio caption bar BELOW the app viewport and encodes:
  1. Crisp zero-artifact animated WebP micro-demos (full clean frames via Pillow, minimize_size=False)
  2. Smooth 1080p H.264 promo MP4s + clean hero WebP loop (zero inter-frame ghosting)
Run via: uv run --with imageio-ffmpeg --with pillow python scripts/readme-demos/encode-media.py --lang zh|en
"""
import argparse
import hashlib
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw, ImageFont
import imageio_ffmpeg

REPO = Path(__file__).resolve().parents[2]
DEMOS_OUT = REPO / "docs" / "assets" / "readme" / "demos"
VIDEOS_OUT = REPO / "docs" / "assets" / "readme" / "videos"
FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()

CLIPS = [
    ("routing-and-acceptance", 1280, 82),
    ("source-monitoring", 1280, 82),
    ("multi-agent-devices", 1280, 82),
    ("markdown-vault", 1280, 82),
]

BAR_H = 56  # Dedicated bottom studio caption strip height (at 1440w scale -> total 1440x902)


def load_font(lang: str, size: int) -> ImageFont.FreeTypeFont:
    candidates = (
        [
            ("/System/Library/Fonts/Hiragino Sans GB.ttc", 2),
            ("/System/Library/Fonts/STHeiti Medium.ttc", 0),
            ("/System/Library/Fonts/Hiragino Sans GB.ttc", 0),
        ]
        if lang == "zh"
        else [
            ("/System/Library/Fonts/SFNS.ttf", 0),
            ("/System/Library/Fonts/Hiragino Sans GB.ttc", 0),
        ]
    )
    for path, idx in candidates:
        if Path(path).exists():
            try:
                return ImageFont.truetype(path, size, index=idx)
            except Exception:
                continue
    return ImageFont.load_default()


def make_caption_bar(width: int, bar_h: int, theme: str, lang: str, text: str) -> Image.Image:
    dark = theme == "dark"
    bg = (18, 18, 20) if dark else (246, 242, 234)
    line = (44, 44, 48) if dark else (226, 221, 212)
    bar = Image.new("RGB", (width, bar_h), bg)
    draw = ImageDraw.Draw(bar)
    draw.line([(0, 0), (width, 0)], fill=line, width=1)
    if text:
        font = load_font(lang, max(16, int(bar_h * 0.34)))
        bbox = draw.textbbox((0, 0), text, font=font)
        tw = bbox[2] - bbox[0]
        th = bbox[3] - bbox[1]
        pad_x = max(18, int(bar_h * 0.38))
        pad_y = max(7, int(bar_h * 0.14))
        pw = tw + pad_x * 2
        ph = th + pad_y * 2
        px = (width - pw) // 2
        py = (bar_h - ph) // 2
        pill_bg = (36, 36, 40) if dark else (28, 28, 30)
        pill_border = (64, 64, 70) if dark else (28, 28, 30)
        fg = (244, 242, 238)
        draw.rounded_rectangle([px, py, px + pw, py + ph], radius=ph // 2, fill=pill_bg, outline=pill_border, width=1)
        # Center text vertically compensating for bbox top offset
        tx = px + pad_x - bbox[0]
        ty = py + (ph - th) // 2 - bbox[1]
        draw.text((tx, ty), text, font=font, fill=fg)
    return bar


def composite_clip_frames(clip_dir: Path, out_dir: Path, target_w: int) -> tuple[list[tuple[Path, float, str]], str, int, int]:
    """Renders every captured frame with the non-overlapping studio caption bar below it."""
    manifest = json.loads((clip_dir / "manifest.json").read_text("utf-8"))
    theme = manifest.get("theme", "light")
    lang = manifest.get("lang", "zh")
    entries = manifest.get("frames", [])
    if not entries:
        return [], theme, target_w, 800

    out_dir.mkdir(parents=True, exist_ok=True)
    sample = Image.open(entries[0]["file"])
    sw, sh = sample.size
    app_h = round(sh * (target_w / sw))
    bar_h = max(46, round(BAR_H * (target_w / 1440)))
    total_h = (app_h + bar_h) & ~1  # even height for H.264/WebP
    bar_h = total_h - app_h

    bar_cache: dict[str, Image.Image] = {}
    out_frames: list[tuple[Path, float, str]] = []
    for i, item in enumerate(entries):
        cap = item.get("caption", "")
        if cap not in bar_cache:
            bar_cache[cap] = make_caption_bar(target_w, bar_h, theme, lang, cap)
        im = Image.open(item["file"]).convert("RGB")
        if im.size != (target_w, app_h):
            im = im.resize((target_w, app_h), Image.Resampling.LANCZOS)
        canvas = Image.new("RGB", (target_w, total_h))
        canvas.paste(im, (0, 0))
        canvas.paste(bar_cache[cap], (0, app_h))
        dst = out_dir / f"{i:05d}.jpg"
        canvas.save(dst, "JPEG", quality=93, subsampling=0)
        out_frames.append((dst, float(item["duration"]), cap))

    return out_frames, theme, target_w, total_h


def frames_are_similar(a: Image.Image, b: Image.Image, thresh: float = 0.22) -> bool:
    diff = ImageChops.difference(a.resize((240, 150)), b.resize((240, 150)))
    hist = diff.histogram()
    # Mean per-channel abs diff across 160*100*3 values
    total = 0
    count = 0
    for idx, cnt in enumerate(hist):
        total += (idx % 256) * cnt
        count += cnt
    return (total / max(1, count)) < thresh


def save_clean_webp(frame_specs: list[tuple[Path, float]], out_webp: Path, width: int, quality: int, min_step_ms: int = 85) -> None:
    """Encodes a crisp animated WebP with minimize_size=False (zero dirty inter-frame ghosting!)
    while deduplicating static holds so file sizes stay small and GitHub-friendly."""
    imgs: list[Image.Image] = []
    durs: list[int] = []
    acc_ms = 0.0
    last_img: Image.Image | None = None

    for fpath, dur_s in frame_specs:
        dur_ms = dur_s * 1000.0
        im = Image.open(fpath).convert("RGB")
        if im.width != width:
            nh = round(im.height * (width / im.width)) & ~1
            im = im.resize((width, nh), Image.Resampling.LANCZOS)
        if last_img is not None and frames_are_similar(last_img, im):
            durs[-1] += max(10, round(dur_ms))
            continue
        if last_img is not None and acc_ms + dur_ms < min_step_ms:
            durs[-1] += max(10, round(dur_ms))
            acc_ms += dur_ms
            continue
        imgs.append(im)
        durs.append(max(40, round(dur_ms)))
        last_img = im
        acc_ms = 0.0

    if not imgs:
        return
    imgs[0].save(
        out_webp,
        format="WEBP",
        save_all=True,
        append_images=imgs[1:],
        duration=durs,
        loop=0,
        quality=quality,
        method=4,
        minimize_size=False,  # Crucial: prevents lossy delta ghosting on light-paper transitions!
    )
    kb = out_webp.stat().st_size / 1024
    print(f"  wrote {out_webp.name} ({len(imgs)} keyframes, {kb:.0f} KB)")


def run_ffmpeg(cmd: list[str]) -> None:
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if res.returncode != 0:
        print("FFMPEG FAILED:", " ".join(cmd), file=sys.stderr)
        print(res.stderr[-1500:], file=sys.stderr)
        raise SystemExit(res.returncode)


def make_still_mp4(img: Path, out_mp4: Path, dur: float, bg_hex: str) -> None:
    run_ffmpeg([
        FFMPEG, "-y",
        "-loop", "1", "-t", f"{dur:.2f}", "-i", str(img),
        "-vf", f"scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color={bg_hex},fps=30,format=yuv420p",
        "-c:v", "libx264", "-crf", "18", "-preset", "fast",
        "-an", str(out_mp4),
    ])


def make_clip_mp4(frames: list[tuple[Path, float, str]], list_path: Path, out_mp4: Path, max_dur: float, bg_hex: str) -> float:
    lines: list[str] = []
    for fpath, dur, _ in frames:
        lines.append(f"file '{fpath}'")
        lines.append(f"duration {dur:.4f}")
    lines.append(f"file '{frames[-1][0]}'")
    list_path.write_text("\n".join(lines), "utf-8")
    run_ffmpeg([
        FFMPEG, "-y",
        "-f", "concat", "-safe", "0", "-i", str(list_path),
        "-t", f"{max_dur:.2f}",
        "-vf", f"fps=30,scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color={bg_hex},format=yuv420p",
        "-c:v", "libx264", "-crf", "18", "-preset", "fast",
        "-an", str(out_mp4),
    ])
    probe = subprocess.run([FFMPEG, "-i", str(out_mp4)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    for line in probe.stderr.splitlines():
        if "Duration:" in line:
            part = line.split("Duration:")[1].split(",")[0].strip()
            h, m, s = part.split(":")
            return int(h) * 3600 + int(m) * 60 + float(s)
    return max_dur


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--lang", choices=["zh", "en"], required=True)
    ap.add_argument(
        "--demos-only",
        action="store_true",
        help="Only encode the 4 section micro-demo WebPs and posters (preserve hero-loop-{lang}.mp4/.webp).",
    )
    args = ap.parse_args()
    lang = args.lang
    frame_root = Path(tempfile.gettempdir()) / "aa-studio-frames" / lang
    if not frame_root.exists():
        raise SystemExit(f"Missing frame dir: {frame_root}")

    DEMOS_OUT.mkdir(parents=True, exist_ok=True)
    VIDEOS_OUT.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix=f"aa-comp-{lang}-"))

    comp_by_clip: dict[str, list[tuple[Path, float, str]]] = {}

    print(f"[encode:{lang}] compositing bottom caption bars & encoding 4 clean WebP micro-demos...")
    for clip, w, q in CLIPS:
        cdir = frame_root / clip
        if not (cdir / "manifest.json").exists():
            continue
        comp_frames, theme, cw, ch = composite_clip_frames(cdir, work / clip, 1440)
        comp_by_clip[clip] = comp_frames
        if comp_frames:
            # Save crisp poster WITH the non-overlapping caption bar
            poster_idx = min(len(comp_frames) - 1, int(len(comp_frames) * 0.48))
            Image.open(comp_frames[poster_idx][0]).save(DEMOS_OUT / f"{clip}-{lang}.poster.jpg", "JPEG", quality=91)
            save_clean_webp([(p, d) for p, d, _ in comp_frames], DEMOS_OUT / f"{clip}-{lang}.webp", width=w, quality=q, min_step_ms=90)

    if args.demos_only:
        print(f"[encode:{lang}] --demos-only: skipped hero-loop-{lang}.mp4/.webp.")
        return

    print(f"[encode:{lang}] stitching 35s H.264 promo MP4 + clean zero-artifact hero WebP loop...")
    segments: list[tuple[Path, float]] = []
    hero_webp_specs: list[tuple[Path, float]] = []

    # 1. Intro slate (2.5s) — normalized to same 16:10 frame aspect for hero WebP
    intro_src = frame_root / "slate-intro.png"
    intro_mp4 = work / "00-intro.mp4"
    make_still_mp4(intro_src, intro_mp4, 2.6, "#faf8f5")
    segments.append((intro_mp4, 2.6))

    # Build clean 1280x800 intro & outro stills matching 16:10 app frames for hero WebP (zero aspect jump!)
    def fit_canvas(src: Path, dst: Path, bg: tuple[int, int, int], w: int = 1280, h: int = 802) -> Path:
        im = Image.open(src).convert("RGB")
        scale = min(w / im.width, h / im.height)
        nw, nh = round(im.width * scale), round(im.height * scale)
        resized = im.resize((nw, nh), Image.Resampling.LANCZOS)
        out = Image.new("RGB", (w, h), bg)
        out.paste(resized, ((w - nw) // 2, (h - nh) // 2))
        out.save(dst, "JPEG", quality=93)
        return dst

    hero_intro_jpg = fit_canvas(intro_src, work / "hero-intro.jpg", (250, 248, 245))
    hero_webp_specs.append((hero_intro_jpg, 2.2))

    # 2. Four live-UI chapters in narrative order
    order = [
        ("source-monitoring", 8.2, "#f6f2ea"),
        ("routing-and-acceptance", 10.6, "#f6f2ea"),
        ("multi-agent-devices", 7.2, "#121214"),
        ("markdown-vault", 7.6, "#f6f2ea"),
    ]
    for idx, (clip, max_dur, bg) in enumerate(order, start=1):
        cframes = comp_by_clip.get(clip)
        if not cframes:
            continue
        seg = work / f"0{idx}-{clip}.mp4"
        actual = make_clip_mp4(cframes, work / f"0{idx}-{clip}.txt", seg, max_dur, bg)
        segments.append((seg, actual))
        # Append clean non-xfade frames (capped to max_dur) directly into hero WebP list!
        elapsed = 0.0
        for fp, d, _ in cframes:
            if elapsed >= max_dur:
                break
            hero_webp_specs.append((fp, d))
            elapsed += d

    # 3. Outro slate (3.4s)
    outro_src = frame_root / "slate-outro.png"
    outro_mp4 = work / "99-outro.mp4"
    make_still_mp4(outro_src, outro_mp4, 3.4, "#141414")
    segments.append((outro_mp4, 3.4))
    hero_outro_jpg = fit_canvas(outro_src, work / "hero-outro.jpg", (20, 20, 20))
    hero_webp_specs.append((hero_outro_jpg, 3.0))

    # Stitch smooth xfade H.264 MP4
    fade = 0.40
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
    run_ffmpeg([
        FFMPEG, "-y",
        *inputs,
        "-filter_complex", ";".join(filters),
        "-map", "[vout]",
        "-c:v", "libx264", "-crf", "21", "-preset", "medium",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        str(out_mp4),
    ])
    mb = out_mp4.stat().st_size / (1024 * 1024)
    print(f"  wrote {out_mp4.name} ({mb:.2f} MB)")

    # Encode clean, zero-artifact hero WebP directly from crisp non-xfade frames!
    save_clean_webp(hero_webp_specs, DEMOS_OUT / f"hero-loop-{lang}.webp", width=1120, quality=80, min_step_ms=135)


if __name__ == "__main__":
    main()
