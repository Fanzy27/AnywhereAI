// Applies the splash colour and manifest hardening to the generated android/ and ios/ projects.
// App, launcher and notification icons come from scripts/make-brand-icons.py (repository root).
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
/** A flat colour fill (splash screens: no logo flash, the web UI is the first thing you see). */
function render(size, _shape = 'solid', { color = [246, 245, 243] } = {}) {
  const buf = Buffer.alloc(size * size * 4)
  for (let i = 0; i < size * size; i++) buf.set([...color, 255], i * 4)
  return buf
}
const put = (file, data) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, data) }
let done = []

// ---------------- Android ----------------
const res = join(root, 'android/app/src/main/res')
if (existsSync(res)) {
  // launcher, round, adaptive and notification icons come from scripts/make-brand-icons.py (brand master artwork)
  // splash: a flat colour (no logo flash); the web UI is the first thing you see
  for (const dir of readdirSync(res).filter((d) => /^drawable(-(port|land)-\w+)?$/.test(d))) if (existsSync(join(res, dir, 'splash.png'))) put(join(res, dir, 'splash.png'), png(4, 4, render(4, 'solid')))
  // manifest hardening
  const mf = join(root, 'android/app/src/main/AndroidManifest.xml'); let m = readFileSync(mf, 'utf8')
  m = m.replace('android:allowBackup="true"', 'android:allowBackup="false"')
  if (!m.includes('POST_NOTIFICATIONS')) m = m.replace('<uses-permission android:name="android.permission.INTERNET" />', '<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />\n    <uses-permission android:name="android.permission.RECEIVE_BOOT_COMPLETED" />')
  writeFileSync(mf, m)
  done.push('android: flat splash, manifest (no backup, notifications, boot)')
}

// ---------------- iOS ----------------
const xc = join(root, 'ios/App/App/Assets.xcassets')
if (existsSync(xc)) {
  // the 1024 app icon comes from scripts/make-brand-icons.py
  const splash = join(xc, 'Splash.imageset')
  if (existsSync(splash)) for (const f of readdirSync(splash).filter((f) => f.endsWith('.png'))) put(join(splash, f), png(8, 8, render(8, 'solid')))
  done.push('ios: flat splash')
}
console.log(done.length ? done.join('\n') : 'no native projects found — run `npx cap add android` / `npx cap add ios` first')
