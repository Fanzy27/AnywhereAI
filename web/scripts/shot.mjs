// Usage: node scripts/shot.mjs <route> <out.png> [--w 1280] [--h 800] [--theme light|dark] [--lang zh|en] [--full] [--click "css"] [--wait ms]
// Starts its own vite dev server on a random port, screenshots, and exits. Route e.g. "today" or "inbox/in_2".
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
const require = createRequire('/tmp/pwtest/')
const { chromium } = require('playwright')
const a = process.argv.slice(2)
const arg = (n, d) => { const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d }
const route = a[0], out = a[1]
const w = +arg('w', 1280), h = +arg('h', 800), theme = arg('theme', 'light'), lang = arg('lang', 'zh'), full = a.includes('--full')
const clicks = a.flatMap((x, i) => (x === '--click' ? [a[i + 1]] : []))
const port = 5300 + Math.floor(Math.random() * 600)
const env = { ...process.env, LD_LIBRARY_PATH: ['/tmp/libs/root/usr/lib/aarch64-linux-gnu', '/tmp/libs/root/lib/aarch64-linux-gnu', process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') }
Object.assign(process.env, { LD_LIBRARY_PATH: env.LD_LIBRARY_PATH })
const srv = spawn('npx', ['vite', '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { cwd: new URL('..', import.meta.url).pathname, stdio: 'ignore' })
const ready = (async () => { for (let i = 0; i < 100; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/`); if (r.ok) return } catch {} await new Promise((r) => setTimeout(r, 300)) } throw new Error('vite timeout') })()
try {
  await ready
  const browser = await chromium.launch()
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, hasTouch: w < 720, isMobile: w < 720, reducedMotion: 'reduce' })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => m.type() === 'error' && errors.push('console: ' + m.text()))
  await page.goto(`http://127.0.0.1:${port}/?lang=${lang}&theme=${theme}#/${route}`)
  await page.waitForSelector('#main', { timeout: 15000 })
  await page.waitForTimeout(+arg('wait', 600))
  for (const c of clicks) { await page.click(c); await page.waitForTimeout(400) }
  await page.screenshot({ path: out, fullPage: full })
  if (errors.length) console.log(errors.join('\n'))
  console.log('saved', out)
  await browser.close()
} catch (e) { console.error(e.message); process.exitCode = 1 } finally { srv.kill() }
