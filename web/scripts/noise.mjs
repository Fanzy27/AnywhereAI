// Visual-noise metric: counts "boxes" (elements that draw a visible border or a non-page background) in the viewport.
// Usage: node scripts/noise.mjs [route ...] [--w 1440 --h 900]   → per route: boxes, tinted boxes, accent-tinted, bordered, avatars
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
const require = createRequire('/tmp/pwtest/')
const { chromium } = require('playwright')
process.env.LD_LIBRARY_PATH = ['/tmp/libs/root/usr/lib/aarch64-linux-gnu', '/tmp/libs/root/lib/aarch64-linux-gnu', process.env.LD_LIBRARY_PATH].filter(Boolean).join(':')
const a = process.argv.slice(2)
const arg = (n, d) => { const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d }
const routes = a.filter((x, i) => !x.startsWith('--') && !a[i - 1]?.startsWith('--'))
const w = +arg('w', 1440), h = +arg('h', 900)
const port = 5300 + Math.floor(Math.random() * 600)
const srv = spawn('npx', ['vite', '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { cwd: new URL('..', import.meta.url).pathname, stdio: 'ignore' })
for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break } catch {} await new Promise((r) => setTimeout(r, 300)) }
try {
  const browser = await chromium.launch()
  const page = await (await browser.newContext({ viewport: { width: w, height: h }, reducedMotion: 'reduce', isMobile: w < 720, hasTouch: w < 720 })).newPage()
  console.log(`route`.padEnd(22), 'boxes  tinted  accentish  bordered  smallBordered  details')
  for (const r of routes.length ? routes : ['today', 'inbox', 'chat', 'calendar', 'docs', 'console', 'settings']) {
    await page.goto(`http://127.0.0.1:${port}/?lang=zh&theme=light#/${r}`); await page.waitForSelector('#main'); await page.waitForTimeout(800)
    const m = await page.evaluate(() => {
      const parse = (s) => { const x = s.match(/rgba?\(([^)]+)\)/); if (!x) return null; const p = x[1].split(/[ ,\/]+/).filter(Boolean).map(Number); return { c: p.slice(0, 3), a: p[3] ?? 1 } }
      const pageBg = parse(getComputedStyle(document.body).backgroundColor).c
      const same = (c) => c && Math.abs(c[0] - pageBg[0]) + Math.abs(c[1] - pageBg[1]) + Math.abs(c[2] - pageBg[2]) < 6
      const out = { boxes: 0, tinted: 0, accent: 0, bordered: 0, small: 0, kinds: {} }
      for (const el of document.querySelectorAll('body *')) {
        const b = el.getBoundingClientRect(); if (b.width < 8 || b.height < 8 || b.bottom < 0 || b.top > innerHeight || b.right < 0 || b.left > innerWidth) continue
        const s = getComputedStyle(el); if (s.visibility === 'hidden' || s.display === 'none') continue
        const bg = parse(s.backgroundColor)
        const tinted = bg && bg.a > 0.05 && !same(bg.c) && !(bg.c[0] > 250 && bg.c[1] > 250 && bg.c[2] > 250 && false)
        const bw = ['Top', 'Right', 'Bottom', 'Left'].filter((k) => parseFloat(s[`border${k}Width`]) > 0 && s[`border${k}Style`] !== 'none').length
        const bordered = bw >= 3
        if (!tinted && !bordered) continue
        // a white card on the page background counts as a box too (tinted relative to page)
        out.boxes++
        if (tinted) out.tinted++
        if (bordered) out.bordered++
        if (bordered && b.height < 30) out.small++
        if (tinted && bg.c[2] > bg.c[1] + 12) out.accent++   // bluish/purple tints
        const k = (el.className && typeof el.className === 'string' ? el.className.split(' ')[0] : el.tagName.toLowerCase()) || el.tagName
        out.kinds[k] = (out.kinds[k] || 0) + 1
      }
      out.top = Object.entries(out.kinds).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, v]) => `${k}×${v}`).join(' ')
      return out
    })
    console.log(r.padEnd(22), String(m.boxes).padEnd(6), String(m.tinted).padEnd(7), String(m.accent).padEnd(10), String(m.bordered).padEnd(9), String(m.small).padEnd(14), m.top)
  }
  await browser.close()
} finally { srv.kill() }
