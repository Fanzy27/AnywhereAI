// Generates the app/tray icons with no dependencies (pure-Node PNG encoder). Run: npm run icons
// build/icon.png (1024, used by electron-builder for .icns/.ico), build/tray.png, build/trayTemplate(.@2x).png (macOS template: black on transparent)
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'

const crcTable = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]) }
function png(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4) }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))])
}

// star(x,y) in [-1,1]: 4-point star (astroid-like). tile(x,y): rounded square.
const star = (x, y, r) => Math.abs(x) ** 0.62 + Math.abs(y) ** 0.62 <= r ** 0.62
const tile = (x, y, rad) => { const q = [Math.abs(x) - (1 - rad), Math.abs(y) - (1 - rad)]; const d = Math.hypot(Math.max(q[0], 0), Math.max(q[1], 0)) + Math.min(Math.max(q[0], q[1]), 0) - rad; return d <= 0 }

function render(size, mode) {
  const buf = Buffer.alloc(size * size * 4); const SS = 3
  for (let py = 0; py < size; py++) for (let px = 0; px < size; px++) {
    let a = 0, onStar = 0
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const x = ((px + (sx + .5) / SS) / size) * 2 - 1, y = ((py + (sy + .5) / SS) / size) * 2 - 1
      if (mode === 'app') { if (tile(x, y, .44)) { a++; if (star(x, y, .6)) onStar++ } }
      else if (star(x, y, .92)) { a++; onStar++ }
    }
    const i = (py * size + px) * 4, n = SS * SS
    if (mode === 'app') { const t = onStar / n, k = a / n; buf[i] = Math.round(74 * (1 - t) + 255 * t); buf[i + 1] = Math.round(86 * (1 - t) + 255 * t); buf[i + 2] = Math.round(226 * (1 - t) + 255 * t); buf[i + 3] = Math.round(255 * k) }
    else { const c = mode === 'template' ? 0 : 74; buf[i] = c; buf[i + 1] = mode === 'template' ? 0 : 86; buf[i + 2] = mode === 'template' ? 0 : 226; buf[i + 3] = Math.round((255 * a) / n) }
  }
  return png(size, size, buf)
}
const out = new URL('../build/', import.meta.url).pathname
mkdirSync(out, { recursive: true })
writeFileSync(out + 'icon.png', render(1024, 'app'))
writeFileSync(out + 'tray.png', render(32, 'color'))
writeFileSync(out + 'trayTemplate.png', render(16, 'template'))
writeFileSync(out + 'trayTemplate@2x.png', render(32, 'template'))
console.log('icons written to', out)
