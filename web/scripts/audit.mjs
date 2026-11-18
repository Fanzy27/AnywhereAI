// Usage: node scripts/audit.mjs <route> [--w 390] [--h 844] [--theme light|dark] [--lang zh|en] [--click "css"]... [--shot out.png]
// Real-browser audit against DESIGN.md. Exits 1 if any ERROR is found. Prints a layout outline so you can "see" the page without images.
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
const require = createRequire('/tmp/pwtest/')
const { chromium } = require('playwright')
const a = process.argv.slice(2)
const arg = (n, d) => { const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d }
const route = a[0]
const batch = (arg('batch', '') || '').split(';').filter(Boolean).map((x) => { const [r, W, H, T, Lg] = x.split('|'); return { r, w: +W || 390, h: +H || 844, theme: T || 'light', lang: Lg || 'zh' } })
const w = +arg('w', 390), h = +arg('h', 844), theme = arg('theme', 'light'), lang = arg('lang', 'zh'), shot = arg('shot', '')
const clicks = a.flatMap((x, i) => (x === '--click' ? [a[i + 1]] : []))
const phone = w < 720
const port = 5300 + Math.floor(Math.random() * 600)
const LD = ['/tmp/libs/root/usr/lib/aarch64-linux-gnu', '/tmp/libs/root/lib/aarch64-linux-gnu', process.env.LD_LIBRARY_PATH].filter(Boolean).join(':')
process.env.LD_LIBRARY_PATH = LD
const srv = spawn('npx', ['vite', '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { cwd: new URL('..', import.meta.url).pathname, stdio: 'ignore' })
const ready = (async () => { for (let i = 0; i < 100; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/`); if (r.ok) return } catch {} await new Promise((r) => setTimeout(r, 300)) } throw new Error('vite timeout') })()

const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]) }
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }

try {
  await ready
  const browser = await chromium.launch()
  const jobs = batch.length ? batch : [{ r: route, w, h, theme, lang }]
  let bad = 0
  for (const job of jobs) bad += await runOne(browser, job)
  await browser.close()
  if (batch.length) console.log(`\n${jobs.length - bad}/${jobs.length} clean`)
  process.exitCode = bad ? 1 : 0
} catch (e) { console.error(e.message); process.exitCode = 1 } finally { srv.kill() }

async function runOne(browser, { r: route, w, h, theme, lang }) {
  const phone = w < 720
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()) })
  await page.goto(`http://127.0.0.1:${port}/?lang=${lang}&theme=${theme}#/${route}`)
  await page.waitForSelector('#main', { timeout: 15000 })
  await page.waitForTimeout(700)
  for (const c of clicks) { await page.click(c); await page.waitForTimeout(450) }

  const r = await page.evaluate(({ phone }) => {
    const out = { errors: [], warns: [], outline: [] }
    const vis = (el) => { const s = getComputedStyle(el); const b = el.getBoundingClientRect(); return s.visibility !== 'hidden' && s.display !== 'none' && b.width > 0 && b.height > 0 && s.opacity !== '0' }
    const name = (el) => (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40)
    // 1 horizontal overflow
    const doc = document.documentElement
    if (doc.scrollWidth > doc.clientWidth + 1) out.errors.push(`horizontal overflow: page scrollWidth ${doc.scrollWidth} > ${doc.clientWidth}`)
    document.querySelectorAll('#main *').forEach((el) => {
      if (!vis(el)) return
      const b = el.getBoundingClientRect()
      const clipped = (() => { let e = el.parentElement; while (e && e !== document.body) { const cs = getComputedStyle(e); if (/(hidden|clip|auto|scroll)/.test(cs.overflowX) && e.getBoundingClientRect().right <= window.innerWidth + 1) return true; e = e.parentElement } return false })()
      if (b.right > window.innerWidth + 1 && !clipped && !el.closest('.pc-diff, pre, .scroll-x, [data-allow-overflow]')) { out.errors.push(`element overflows viewport: <${el.tagName.toLowerCase()} class="${(el.className || '').toString().slice(0, 40)}"> "${name(el)}" right=${Math.round(b.right)}`); }
    })
    // 2 tap targets
    const min = phone ? 44 : 28
    const seen = new Set()
    document.querySelectorAll('button, a[href], [role="button"], [role="checkbox"], [role="switch"], [role="tab"], input:not([type=hidden]), select, textarea').forEach((el) => {
      if (!vis(el)) return
      const b = el.getBoundingClientRect()
      // allow ::before enlarged hit areas on checkbox/switch (inset negative)
      const pseudo = getComputedStyle(el, '::before')
      const grow = pseudo.content !== 'none' && pseudo.position === 'absolute' ? Math.abs(parseFloat(pseudo.top) || 0) * 2 : 0
      const wEff = b.width + grow, hEff = b.height + grow
      if (Math.min(wEff, hEff) < min - 0.5 && !seen.has(el)) { seen.add(el); (phone ? out.errors : out.warns).push(`small tap target ${Math.round(b.width)}x${Math.round(b.height)} (<${min}): ${el.tagName.toLowerCase()} "${name(el)}"`) }
    })
    // 3 icon-only buttons need accessible names
    document.querySelectorAll('button, a[href]').forEach((el) => {
      if (!vis(el)) return
      if (!(el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent.trim())) out.errors.push(`unnamed control: <${el.tagName.toLowerCase()} class="${(el.className || '').toString().slice(0, 40)}">`)
    })
    // 4 images/svg decorative ok; inputs need labels
    document.querySelectorAll('input:not([type=hidden]), textarea, select').forEach((el) => { if (vis(el) && !(el.getAttribute('aria-label') || el.id && document.querySelector(`label[for="${el.id}"]`) || el.closest('label'))) out.errors.push(`input without label: ${el.tagName.toLowerCase()} placeholder="${el.getAttribute('placeholder') || ''}"`) })
    // 5 contrast (text nodes)
    const parse = (s) => { const m = s.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number); return { c: p.slice(0, 3), a: p[3] === undefined ? 1 : p[3] } }
    const bgOf = (el) => { let e = el; let acc = [255, 255, 255]; const stack = []; while (e) { const p = parse(getComputedStyle(e).backgroundColor); if (p && p.a > 0) { stack.push(p); if (p.a >= 0.99) break } e = e.parentElement } let base = stack.length && stack[stack.length - 1].a >= 0.99 ? stack.pop().c : [255, 255, 255]; while (stack.length) { const p = stack.pop(); base = base.map((v, i) => Math.round(p.c[i] * p.a + v * (1 - p.a))) } return base }
    const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]) }
    const ratio = (x, y) => { const [p, q] = [lum(x), lum(y)].sort((m, n) => n - m); return (p + 0.05) / (q + 0.05) }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    const lows = new Map()
    while (walker.nextNode()) {
      const n = walker.currentNode; if (!n.textContent.trim()) continue
      const el = n.parentElement; if (!el || !vis(el) || el.closest('.sr-only')) continue
      const fg = parse(getComputedStyle(el).color); if (!fg) continue
      const bg = bgOf(el); const fgc = fg.c.map((v, i) => Math.round(v * fg.a + bg[i] * (1 - fg.a)))
      const cr = ratio(fgc, bg); const fs = parseFloat(getComputedStyle(el).fontSize)
      const need = fs >= 18 ? 3 : 4.5
      const disabled = el.closest('button:disabled, [aria-disabled="true"]')
      if (cr < need - 0.05 && !disabled) { const k = `${Math.round(cr * 10) / 10}|${getComputedStyle(el).color}|${name(el)}`; if (!lows.has(k)) lows.set(k, `low contrast ${cr.toFixed(2)} (<${need}) "${n.textContent.trim().slice(0, 30)}" color=${getComputedStyle(el).color}`) }
    }
    lows.forEach((v) => out.warns.push(v))
    // 6 hard-coded colors in inline styles
    document.querySelectorAll('#main [style]').forEach((el) => { const s = el.getAttribute('style') || ''; if (/#[0-9a-f]{3,8}\b|rgb\(/i.test(s)) out.warns.push(`hard-coded color in inline style: ${s.slice(0, 60)}`) })
    // 7 DESIGN.md §2: at most one filled-accent element per card, ≤2 per screen region -> count primary buttons in view
    const prim = [...document.querySelectorAll('#main .btn-primary')].filter(vis)
    const inView = prim.filter((el) => { const b = el.getBoundingClientRect(); return b.top < window.innerHeight && b.bottom > 0 })
    if (inView.length > 3) out.warns.push(`${inView.length} primary buttons visible at once (Von Restorff: keep ≤3 on screen; ≤1 per card)`)
    document.querySelectorAll('#main .card').forEach((c) => { const n = [...c.querySelectorAll(':scope .btn-primary')].filter(vis).length; if (n > 1) out.warns.push(`card has ${n} primary buttons (max 1)`) })
    // 8 outline of headings and regions
    document.querySelectorAll('#main h1, #main h2, #main h3, #main .section-h, #main .card, #main .list-row').forEach((el) => {
      if (!vis(el)) return; const b = el.getBoundingClientRect(); if (out.outline.length > 70) return
      out.outline.push(`${Math.round(b.top).toString().padStart(5)} ${Math.round(b.left).toString().padStart(4)}→${Math.round(b.right).toString().padEnd(4)} ${el.tagName.toLowerCase()}${el.className ? '.' + (el.className.toString().split(' ')[0]) : ''} ${name(el)}`)
    })
    out.docH = document.querySelector('#main').scrollHeight
    return out
  }, { phone })
  if (shot) await page.screenshot({ path: shot })
  const all = [...errors.map((e) => 'ERROR ' + e), ...r.errors.map((e) => 'ERROR ' + e)]
  console.log(`# audit /${route}  ${w}x${h} ${theme} ${lang}   main scrollHeight=${r.docH}`)
  if (!process.argv.includes('--quiet')) { console.log('## outline (top left→right tag name)'); console.log(r.outline.join('\n')) }
  console.log(all.length || r.warns.length ? '## findings' : '## clean ✓')
  all.slice(0, 40).forEach((x) => console.log(x)); r.warns.slice(0, 25).forEach((x) => console.log('warn  ' + x))
  await ctx.close()
  return all.length ? 1 : 0
}
