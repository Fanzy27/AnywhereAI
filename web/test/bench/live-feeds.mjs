// Counts SSE listeners held by N mounted copies of the live hooks, and consumer re-renders on a structurally identical refetch.
// Usage: node test/bench/live-feeds.mjs   (needs Google Chrome; starts a Vite dev server on a random port)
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
  await page.goto(`http://127.0.0.1:${port}/test/bench/live-feeds.html`)
  await page.waitForFunction(() => window.__counts && window.__counts.renders >= 20, null, { timeout: 60000 })
  await page.waitForTimeout(1500)
  const listeners = await page.evaluate(() => window.__listeners())
  await page.evaluate(() => window.__putSessions(true))
  await page.waitForTimeout(200)
  await page.evaluate(() => window.__reset())
  await page.evaluate(async () => { for (let i = 0; i < 10; i++) { window.__putSessions(true); await new Promise((r) => setTimeout(r, 30)) } })
  await page.waitForTimeout(200)
  const identical = await page.evaluate(() => window.__counts.renders)
  await page.evaluate(() => window.__reset())
  await page.evaluate(() => window.__putSessions(false))
  await page.waitForTimeout(200)
  const changed = await page.evaluate(() => window.__counts.renders)
  console.log(JSON.stringify({ consumers: 20, hooksPerConsumer: 4, streamListeners: listeners, rendersOn10IdenticalRefetches: identical, rendersOnOneRealChange: changed }))
} finally {
  await browser.close(); await server.close()
}
