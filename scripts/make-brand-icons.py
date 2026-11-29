#!/usr/bin/env python3
"""Derive every app icon from the one master artwork (docs/frontend/brand/anywhereai-icon-master.png, full-bleed square).

Writes: desktop/build/icon.png (macOS-style rounded tile on a transparent 1024 canvas; electron-builder makes .icns/.ico),
desktop/build/tray.png + trayTemplate(@2x).png, iOS AppIcon-512@2x.png (1024, no alpha), Android launcher / round /
adaptive transparent foreground / monochrome vector / notification icons, and the Android adaptive background colour.
Run from the repository root:  python3 scripts/make-brand-icons.py     (needs Pillow; rsvg-convert optional for line PNGs)
Tray and notification icons are drawn from the vector line mark (docs/frontend/brand/anywhereai-mark.svg), which stays
sharp at 16 px where the shaded ribbon would blur.
The web favicon (web/public/icon.svg) and the in-app line mark (web/src/ui/icon-paths.ts `mark`) are vector redraws, kept by hand.
"""
import io
import math
import os
import re
import shutil
import subprocess
from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MASTER = Image.open(os.path.join(ROOT, 'docs/frontend/brand/anywhereai-icon-master.png')).convert('RGB')
PAPER = (243, 239, 225)  # Quiet Cat warm ivory paper #F3EFE1
ADAPTIVE_FG_SCALE = 0.70  # keeps all non-transparent pixels within 66/108 safe-zone (maxRadiusRatio <= 0.58)
MONOCHROME_SCALE = 2.6    # 24x24 mark -> 62.4dp centered in 108dp viewport (maxRadiusRatio <= 0.58 < 0.611)

def out(rel, im):
    p = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    im.save(p, optimize=True)

def write_text(rel, content):
    p = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'w', encoding='utf-8') as f:
        f.write(content)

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

def extract_foreground():
    """Extract the ribbon A+i from MASTER onto a transparent RGBA canvas with edge decontamination."""
    w, h = MASTER.size
    px = MASTER.load()
    rs, gs, bs = [], [], []
    for y in range(h):
        for x in range(w):
            if x < 40 or x >= w - 40 or y < 40 or y >= h - 40:
                r, g, b = px[x, y]
                rs.append(r)
                gs.append(g)
                bs.append(b)
    pr = sum(rs) / len(rs)
    pg = sum(gs) / len(gs)
    pb = sum(bs) / len(bs)
    plum = (pr + pg + pb) / 3.0

    fg = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    fpx = fg.load()
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y]
            lum = (r + g + b) / 3.0
            dist = math.sqrt((r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2)
            if lum < plum - 6.0 and dist > 10.0:
                t = min(1.0, max(0.0, (dist - 10.0) / 28.0))
                a = int(round(t * 255))
                if a > 0:
                    cr = int(round(min(255, max(0, (r - (1.0 - t) * pr) / t))))
                    cg = int(round(min(255, max(0, (g - (1.0 - t) * pg) / t))))
                    cb = int(round(min(255, max(0, (b - (1.0 - t) * pb) / t))))
                    fpx[x, y] = (cr, cg, cb, a)
    return fg

FOREGROUND_MASTER = extract_foreground()

def foreground(size, scale=ADAPTIVE_FG_SCALE):
    """Transparent adaptive foreground scaled into the 66/108 safe-zone circle."""
    inner = int(round(size * scale))
    ribbon = FOREGROUND_MASTER.resize((inner, inner), Image.LANCZOS)
    canvas = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    off = (size - inner) // 2
    canvas.paste(ribbon, (off, off))
    return canvas

MARK_SVG = open(os.path.join(ROOT, 'docs/frontend/brand/anywhereai-mark.svg'), encoding='utf-8').read()
RSVG_CONVERT = shutil.which('rsvg-convert')

def write_line(rel, size, rgb):
    """The vector silhouette mark in one colour on transparent (tray templates, Android notification icon)."""
    if not RSVG_CONVERT:
        p = os.path.join(ROOT, rel)
        if os.path.exists(p):
            print(f'warning: rsvg-convert not found; keeping existing {rel}')
            return
        raise RuntimeError(f'rsvg-convert is required to render {rel}')
    svg = MARK_SVG.replace('currentColor', '#%02x%02x%02x' % rgb)
    png = subprocess.run([RSVG_CONVERT, '-w', str(size), '-h', str(size)], input=svg.encode(), capture_output=True, check=True).stdout
    out(rel, Image.open(io.BytesIO(png)).convert('RGBA'))

def build_monochrome_vector_xml():
    """Convert docs/frontend/brand/anywhereai-mark.svg into an Android VectorDrawable inside the 66/108 safe zone."""
    path_match = re.search(r'<path[^>]*\bd="([^"]+)"', MARK_SVG)
    if not path_match:
        raise RuntimeError('Missing <path d="..."> in anywhereai-mark.svg')
    main_d = path_match.group(1)

    extra_paths = []
    for cm in re.finditer(r'<circle\b([^>]*)>', MARK_SVG):
        attrs = cm.group(1)
        cx = float(re.search(r'cx="([^"]+)"', attrs).group(1))
        cy = float(re.search(r'cy="([^"]+)"', attrs).group(1))
        r = float(re.search(r'r="([^"]+)"', attrs).group(1))
        x0 = f'{cx - r:g}'
        x1 = f'{cx + r:g}'
        ys = f'{cy:g}'
        rs = f'{r:g}'
        extra_paths.append(
            f'        <path\n'
            f'            android:fillColor="#FF000000"\n'
            f'            android:pathData="M{x0},{ys} A{rs},{rs} 0 1,0 {x1},{ys} A{rs},{rs} 0 1,0 {x0},{ys} Z" />'
        )

    offset = 54.0 - 12.0 * MONOCHROME_SCALE
    extra_xml = ('\n' + '\n'.join(extra_paths)) if extra_paths else ''
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<vector xmlns:android="http://schemas.android.com/apk/res/android"\n'
        '    android:width="108dp"\n'
        '    android:height="108dp"\n'
        '    android:viewportWidth="108"\n'
        '    android:viewportHeight="108">\n'
        '    <group\n'
        f'        android:translateX="{offset:g}"\n'
        f'        android:translateY="{offset:g}"\n'
        f'        android:scaleX="{MONOCHROME_SCALE:g}"\n'
        f'        android:scaleY="{MONOCHROME_SCALE:g}">\n'
        '        <path\n'
        '            android:fillColor="#FF000000"\n'
        '            android:fillType="evenOdd"\n'
        f'            android:pathData="{main_d}" />{extra_xml}\n'
        '    </group>\n'
        '</vector>\n'
    )

# ---------------- desktop ----------------
out('desktop/build/icon.png', rounded(1024, 0.225, inner=824, shadow=True))  # macOS grid: 824 tile in a 1024 canvas
out('desktop/build/tray.png', rounded(32, 0.225, inner=30))
write_line('desktop/build/trayTemplate.png', 16, (0, 0, 0))
write_line('desktop/build/trayTemplate@2x.png', 32, (0, 0, 0))

# ---------------- iOS ----------------
out('mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png', square(1024))  # RGB, no alpha

# ---------------- Android ----------------
res = 'mobile/android/app/src/main/res'
if os.path.isdir(os.path.join(ROOT, res)):
    for d, s in {'mdpi': 48, 'hdpi': 72, 'xhdpi': 96, 'xxhdpi': 144, 'xxxhdpi': 192}.items():
        out(f'{res}/mipmap-{d}/ic_launcher.png', rounded(s, 0.2))
        out(f'{res}/mipmap-{d}/ic_launcher_round.png', circle(s))
    for d, s in {'mdpi': 108, 'hdpi': 162, 'xhdpi': 216, 'xxhdpi': 324, 'xxxhdpi': 432}.items():
        # Adaptive icon: transparent foreground scaled inside the central 66/108 safe zone
        out(f'{res}/mipmap-{d}/ic_launcher_foreground.png', foreground(s, ADAPTIVE_FG_SCALE))
    for d, s in {'mdpi': 24, 'hdpi': 36, 'xhdpi': 48, 'xxhdpi': 72, 'xxxhdpi': 96}.items():
        write_line(f'{res}/drawable-{d}/ic_stat_icon.png', s, (255, 255, 255))

    write_text(
        f'{res}/values/ic_launcher_background.xml',
        '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#F3EFE1</color>\n</resources>\n',
    )
    write_text(
        f'{res}/drawable-anydpi-v26/ic_launcher_monochrome.xml',
        build_monochrome_vector_xml(),
    )
    adaptive_xml = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
        '    <background android:drawable="@color/ic_launcher_background"/>\n'
        '    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>\n'
        '    <monochrome android:drawable="@drawable/ic_launcher_monochrome"/>\n'
        '</adaptive-icon>\n'
    )
    write_text(f'{res}/mipmap-anydpi-v26/ic_launcher.xml', adaptive_xml)
    write_text(f'{res}/mipmap-anydpi-v26/ic_launcher_round.xml', adaptive_xml)

    stale_bugdroid = os.path.join(ROOT, res, 'drawable-v24/ic_launcher_foreground.xml')
    if os.path.exists(stale_bugdroid):
        os.remove(stale_bugdroid)
        stale_dir = os.path.dirname(stale_bugdroid)
        if os.path.isdir(stale_dir) and not os.listdir(stale_dir):
            os.rmdir(stale_dir)

print('brand icons written')
