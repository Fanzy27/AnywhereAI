#!/usr/bin/env python3
"""Derive every app icon from the one master artwork (docs/frontend/brand/anywhereai-icon-master.png, full-bleed square).

Writes: desktop/build/icon.png (macOS-style rounded tile on a transparent 1024 canvas; electron-builder makes .icns/.ico),
desktop/build/tray.png + trayTemplate(@2x).png, iOS AppIcon-512@2x.png (1024, no alpha), Android launcher / round /
adaptive foreground / notification icons, and the Android adaptive background colour.
Run from the repository root:  python3 scripts/make-brand-icons.py     (needs Pillow, numpy and rsvg-convert)
Tray and notification icons are drawn from the vector line mark (docs/frontend/brand/anywhereai-mark.svg), which stays
sharp at 16 px where the shaded ribbon would blur.
The web favicon (web/public/icon.svg) and the in-app line mark (web/src/ui/icon-paths.ts `mark`) are vector redraws, kept by hand.
"""
import io
import os
import subprocess
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MASTER = Image.open(os.path.join(ROOT, 'docs/frontend/brand/anywhereai-icon-master.png')).convert('RGB')
INK = (40, 54, 84)  # --brand-ink #283654

def out(rel, im):
    p = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    im.save(p, optimize=True)

def square(size):
    return MASTER.resize((size, size), Image.LANCZOS)

def rounded(size, radius_frac, inner=None, shadow=False):
    """Master inside a rounded square (radius as a fraction of the tile), centred on a transparent canvas."""
    inner = inner or size
    tile = square(inner).convert('RGBA')
    ss = 4
    m = Image.new('L', (inner * ss, inner * ss), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, inner * ss - 1, inner * ss - 1], radius=int(inner * ss * radius_frac), fill=255)
    tile.putalpha(m.resize((inner, inner), Image.LANCZOS))
    canvas = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    off = (size - inner) // 2
    if shadow:
        sh = Image.new('RGBA', (size, size), (0, 0, 0, 0))
        sh.paste((0, 0, 0, 90), (off, off + size // 80), tile.getchannel('A'))
        canvas = Image.alpha_composite(canvas, sh.filter(ImageFilter.GaussianBlur(size / 90)))
    canvas.alpha_composite(tile, (off, off))
    return canvas

def circle(size):
    im = square(size).convert('RGBA')
    ss = 4
    m = Image.new('L', (size * ss, size * ss), 0)
    ImageDraw.Draw(m).ellipse([0, 0, size * ss - 1, size * ss - 1], fill=255)
    im.putalpha(m.resize((size, size), Image.LANCZOS))
    return im

def padded(size, scale):
    """Master shrunk to `scale` of the canvas, the rest filled by extending its own edge colours (no seams)."""
    inner = int(round(size * scale))
    arr = np.asarray(square(inner))
    pad = (size - inner) // 2
    arr = np.pad(arr, ((pad, size - inner - pad), (pad, size - inner - pad), (0, 0)), mode='edge')
    return Image.fromarray(arr)

MARK_SVG = open(os.path.join(ROOT, 'docs/frontend/brand/anywhereai-mark.svg')).read()

def line(size, rgb, stroke=1.6):
    """The vector line mark in one colour on transparent (tray templates, Android notification icon)."""
    svg = MARK_SVG.replace('currentColor', '#%02x%02x%02x' % rgb).replace('stroke-width="1.6"', f'stroke-width="{stroke}"')
    png = subprocess.run(['rsvg-convert', '-w', str(size), '-h', str(size)], input=svg.encode(), capture_output=True, check=True).stdout
    return Image.open(io.BytesIO(png)).convert('RGBA')

# ---------------- desktop ----------------
out('desktop/build/icon.png', rounded(1024, 0.225, inner=824, shadow=True))  # macOS grid: 824 tile in a 1024 canvas
out('desktop/build/tray.png', rounded(32, 0.225, inner=30))
out('desktop/build/trayTemplate.png', line(16, (0, 0, 0), stroke=2.1))
out('desktop/build/trayTemplate@2x.png', line(32, (0, 0, 0), stroke=1.9))

# ---------------- iOS ----------------
out('mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png', square(1024))  # RGB, no alpha

# ---------------- Android ----------------
res = 'mobile/android/app/src/main/res'
if os.path.isdir(os.path.join(ROOT, res)):
    for d, s in {'mdpi': 48, 'hdpi': 72, 'xhdpi': 96, 'xxhdpi': 144, 'xxxhdpi': 192}.items():
        out(f'{res}/mipmap-{d}/ic_launcher.png', rounded(s, 0.2))
        out(f'{res}/mipmap-{d}/ic_launcher_round.png', circle(s))
    for d, s in {'mdpi': 108, 'hdpi': 162, 'xhdpi': 216, 'xxhdpi': 324, 'xxxhdpi': 432}.items():
        # the launcher mask shows the central 72dp of the 108dp canvas; 0.78 keeps the loops inside a circle mask
        out(f'{res}/mipmap-{d}/ic_launcher_foreground.png', padded(s, 0.78))
    for d, s in {'mdpi': 24, 'hdpi': 36, 'xhdpi': 48, 'xxhdpi': 72, 'xxxhdpi': 96}.items():
        out(f'{res}/drawable-{d}/ic_stat_icon.png', line(s, (255, 255, 255), stroke=2))
    bg = os.path.join(ROOT, res, 'values/ic_launcher_background.xml')
    with open(bg, 'w') as f:
        f.write('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#283654</color>\n</resources>\n')
print('brand icons written')
