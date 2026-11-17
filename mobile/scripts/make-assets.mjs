// Applies icons, notification glyph, splash colour and manifest hardening to the generated android/ and ios/ projects.
// Idempotent; re-run after `npx cap add android|ios`.  Usage: npm run assets     (no dependencies)
import { deflateSync } from 'node:zlib'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'

const root = new URL('../', import.meta.url).pathname
const crcT = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]) }
/** rgba: Buffer(w*h*4). alpha=false → emit RGB (App Store icons must have no alpha channel). */
function png(w, h, rgba, alpha = true) {
  const bpp = alpha ? 4 : 3, raw = Buffer.alloc((w * bpp + 1) * h)
  for (let y = 0; y < h; y++) { raw[y * (w * bpp + 1)] = 0; for (let x = 0; x < w; x++) for (let k = 0; k < bpp; k++) raw[y * (w * bpp + 1) + 1 + x * bpp + k] = rgba[(y * w + x) * 4 + k] }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = alpha ? 6 : 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))])
}
const star = (x, y, r) => Math.abs(x) ** 0.62 + Math.abs(y) ** 0.62 <= r ** 0.62
const rrect = (x, y, rad) => { const q = [Math.abs(x) - (1 - rad), Math.abs(y) - (1 - rad)]; return Math.hypot(Math.max(q[0], 0), Math.max(q[1], 0)) + Math.min(Math.max(q[0], q[1]), 0) - rad <= 0 }
const BG = [74, 86, 226], WHITE = [255, 255, 255]

/** shape: 'full' (full-bleed indigo + star), 'round' (circle), 'squircle' (rounded square), 'fg' (star only, transparent), 'glyph' (white star, transparent, status-bar), 'solid' */
function render(size, shape, { r = 0.6, color = [246, 245, 243] } = {}) {
  const buf = Buffer.alloc(size * size * 4), SS = 3
  for (let py = 0; py < size; py++) for (let px = 0; px < size; px++) {
    let cov = 0, st = 0
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const x = ((px + (sx + .5) / SS) / size) * 2 - 1, y = ((py + (sy + .5) / SS) / size) * 2 - 1
      const inShape = shape === 'full' || shape === 'solid' ? true : shape === 'round' ? x * x + y * y <= 1 : shape === 'squircle' ? rrect(x, y, .44) : false
      if (inShape) { cov++; if (shape !== 'solid' && star(x, y, r)) st++ }
      else if ((shape === 'fg' || shape === 'glyph') && star(x, y, r)) { cov++; st++ }
    }
    const i = (py * size + px) * 4, n = SS * SS, t = st / n
    if (shape === 'solid') { buf.set([...color, 255], i); continue }
    if (shape === 'fg' || shape === 'glyph') { buf.set([255, 255, 255, Math.round((255 * cov) / n)], i); continue }
    buf[i] = Math.round(BG[0] * (1 - t) + WHITE[0] * t); buf[i + 1] = Math.round(BG[1] * (1 - t) + WHITE[1] * t); buf[i + 2] = Math.round(BG[2] * (1 - t) + WHITE[2] * t); buf[i + 3] = Math.round((255 * cov) / n)
  }
  return buf
}
const put = (file, data) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, data) }
let done = []

// ---------------- Android ----------------
const res = join(root, 'android/app/src/main/res')
if (existsSync(res)) {
  const launcher = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 }
  const fg = { mdpi: 108, hdpi: 162, xhdpi: 216, xxhdpi: 324, xxxhdpi: 432 }
  const stat = { mdpi: 24, hdpi: 36, xhdpi: 48, xxhdpi: 72, xxxhdpi: 96 }
  for (const [d, s] of Object.entries(launcher)) {
    put(join(res, `mipmap-${d}/ic_launcher.png`), png(s, s, render(s, 'squircle')))
    put(join(res, `mipmap-${d}/ic_launcher_round.png`), png(s, s, render(s, 'round')))
  }
  for (const [d, s] of Object.entries(fg)) put(join(res, `mipmap-${d}/ic_launcher_foreground.png`), png(s, s, render(s, 'fg', { r: 0.34 }))) // inside the 66dp safe zone of the 108dp canvas
  for (const [d, s] of Object.entries(stat)) put(join(res, `drawable-${d}/ic_stat_icon.png`), png(s, s, render(s, 'glyph', { r: 0.9 })))
  put(join(res, 'values/ic_launcher_background.xml'), '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#4A56E2</color>\n</resources>\n')
  // splash: a flat colour (no logo flash); the web UI is the first thing you see
  for (const dir of readdirSync(res).filter((d) => /^drawable(-(port|land)-\w+)?$/.test(d))) if (existsSync(join(res, dir, 'splash.png'))) put(join(res, dir, 'splash.png'), png(4, 4, render(4, 'solid')))
  // manifest hardening
  const mf = join(root, 'android/app/src/main/AndroidManifest.xml'); let m = readFileSync(mf, 'utf8')
  m = m.replace('android:allowBackup="true"', 'android:allowBackup="false"')
  if (!m.includes('POST_NOTIFICATIONS')) m = m.replace('<uses-permission android:name="android.permission.INTERNET" />', '<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />\n    <uses-permission android:name="android.permission.RECEIVE_BOOT_COMPLETED" />')
  writeFileSync(mf, m)
  done.push('android: launcher/round/adaptive icons, ic_stat_icon, flat splash, manifest (no backup, notifications, boot)')
}

// ---------------- iOS ----------------
const xc = join(root, 'ios/App/App/Assets.xcassets')
if (existsSync(xc)) {
  put(join(xc, 'AppIcon.appiconset/AppIcon-512@2x.png'), png(1024, 1024, render(1024, 'full'), false)) // no alpha
  const splash = join(xc, 'Splash.imageset')
  if (existsSync(splash)) for (const f of readdirSync(splash).filter((f) => f.endsWith('.png'))) put(join(splash, f), png(8, 8, render(8, 'solid')))
  done.push('ios: 1024 app icon (no alpha), flat splash')
}
console.log(done.length ? done.join('\n') : 'no native projects found — run `npx cap add android` / `npx cap add ios` first')
