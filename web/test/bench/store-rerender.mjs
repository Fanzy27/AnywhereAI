// Measures how many hot consumer rows re-render when unrelated store state changes (toasts, command palette, capture).
// Usage: node test/bench/store-rerender.mjs   (needs Google Chrome; starts a Vite dev server on a random port)
import { createServer } from 'vite'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const { chromium } = createRequire(resolve(webRoot, 'package.json'))('playwright-core')
const server = await createServer({ root: webRoot, configFile: resolve(webRoot, 'vite.config.ts'), server: { port: 0, host: '127.0.0.1' }, logLevel: 'error' })
await server.listen()
const port = server.httpServer.address().port
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-proxy-server'] })
try {
  const page = await browser.newPage()
  page.on('pageerror', (e) => console.error('pageerror', e.message))
  await page.goto(`http://127.0.0.1:${port}/test/bench/store-rerender.html`)
  await page.waitForFunction(() => window.__store && window.__counts.toastRows > 0, null, { timeout: 60000 })
  await page.waitForTimeout(500)
  await page.evaluate(() => window.__reset())
  await page.evaluate(async () => {
    const s = () => window.__store
    const tick = () => new Promise((r) => setTimeout(r, 30))
    for (let i = 0; i < 10; i++) { s().toast(`hello ${i}`); await tick() }
    s().setCommandOpen(true); await tick(); s().setCommandOpen(false); await tick()
    s().setCaptureOpen(true); await tick(); s().setCaptureOpen(false); await tick()
    for (let i = 0; i < 10; i++) { s().dismissToast(s().toasts[0]?.id ?? -1); await tick() }
  })
  await page.waitForTimeout(300)
  const counts = await page.evaluate(() => ({ ...window.__counts }))
  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  // Positive control: rows that read `lang` must still re-render when it changes.
  await page.evaluate(() => window.__reset())
  const before = await page.evaluate(() => window.__store.lang)
  await page.evaluate((l) => window.__store.setLang(l === 'zh' ? 'en' : 'zh'), before)
  await page.waitForTimeout(200)
  const after = await page.evaluate(() => ({ lang: window.__store.lang, counts: { ...window.__counts } }))
  console.log(JSON.stringify({ updates: 24, rows: 200, rowRenders: counts, totalRowRenders: total, langSwitch: { from: before, to: after.lang, rowRenders: after.counts } }))
} finally {
  await browser.close(); await server.close()
}
