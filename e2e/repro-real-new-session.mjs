// One-shot reproduction against a REAL hub (set AA_BASE, e.g. https://<your-server>) in isolated headless Chrome.
// Credentials come from AA_HUB_TOKEN (issued client token); nothing is printed, no user profile is touched.
import { createRequire } from 'node:module'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { readFileSync } from 'node:fs'
import { join, extname } from 'node:path'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST)('playwright-core')
const remote = process.env.AA_BASE
assert.ok(remote, 'AA_BASE missing (https://<your-server>)')
const webDist = join(import.meta.dirname, '..', 'desktop', 'dist', 'mac-arm64', 'AnywhereAI.app', 'Contents', 'Resources', 'web')
const token = process.env.AA_HUB_TOKEN
assert.ok(token && token.length > 20, 'AA_HUB_TOKEN missing')
// Serve the locally packaged production UI and proxy /api to the real hub: the deployed bundle is byte-identical, but a
// 442KB remote bundle over a slow link would dominate this reproduction.
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.webmanifest': 'application/manifest+json' }
const proxy = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname.startsWith('/api/') || url.pathname === '/healthz') {
    const r = httpsRequest({ hostname: new URL(remote).hostname, port: 443, path: req.url, method: req.method, headers: { ...req.headers, host: new URL(remote).host }, rejectUnauthorized: false }, (up) => { res.writeHead(up.statusCode, up.headers); up.pipe(res) })
    r.on('error', () => { res.writeHead(502); res.end() }); res.on('close', () => r.destroy()); req.pipe(r); return
  }
  try { const path = join(webDist, url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '')); res.setHeader('content-type', mime[extname(path)] ?? 'application/octet-stream'); res.end(readFileSync(path)) }
  catch { res.writeHead(404); res.end() }
})
await new Promise((r) => proxy.listen(0, '127.0.0.1', r))
const base = 'http://127.0.0.1:' + proxy.address().port
const browser = await chromium.launch({ executablePath: process.env.AA_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-proxy-server', '--ignore-certificate-errors'] })
const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: 'en-US', ignoreHTTPSErrors: true })
await ctx.addInitScript(({ token, url }) => {
  localStorage.setItem('aa.hub', JSON.stringify({ url, token }))
  localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'en' }))
}, { token, url: base })
const page = await ctx.newPage()
const errors = [], posts = [], toasts = []
page.on('pageerror', (e) => errors.push(e.message))
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()) })
page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/api/v1/sessions')) posts.push({ url: r.url(), body: r.postData() }) })
page.on('response', async (r) => { if (r.request().method() === 'POST' && r.url().includes('/api/v1/sessions')) posts.push({ status: r.status(), body: await r.text().catch(() => '') }) })
const state = async (label) => {
  const hash = await page.evaluate(() => location.hash)
  const conv = await page.locator('.chat-conv').first().getAttribute('aria-label').catch(() => null)
  const rows = await page.locator('.chat-session-row').count()
  const toast = await page.locator('.toast').allInnerTexts().catch(() => [])
  console.log('[' + label + '] hash=' + hash + ' conv=' + JSON.stringify(conv) + ' rows=' + rows + ' toasts=' + JSON.stringify(toast.slice(-2)))
  return { hash, conv }
}
try {
  await page.goto(base + '/#/chat', { waitUntil: 'domcontentloaded' })
  await page.locator('.chat-list').waitFor({ timeout: 30000 })
  await page.waitForTimeout(1500)
  await state('loaded')
  // open a session that already has history, then press +
  const history = page.locator('.chat-session-row', { hasText: '给我提' }).first()
  if (await history.count()) { await history.click(); await page.waitForTimeout(1200); await state('history-open') }
  const rowsBefore = await page.locator('.chat-session-row').count()
  const before = await state('before-plus')
  await page.getByLabel('New session').first().click()
  await page.waitForTimeout(1500)
  const after = await state('after-plus')
  console.log('POSTS:', JSON.stringify(posts))
  console.log('DRAFT ROUTE:', after.hash.includes('/chat/new~'), '| LIST UNCHANGED:', (await page.locator('.chat-session-row').count()) === rowsBefore, '| CREATED SESSION:', posts.length > 0)
  console.log('DRAFT UI:', await page.locator('.chat-draft').count(), 'composer:', await page.locator('.chat-draft .chat-input').count())
  // A second "new session" request on the draft page must be ignored.
  const draftHash = await page.evaluate(() => location.hash)
  await page.evaluate(() => window.dispatchEvent(new Event('anywhereai:new-chat')))
  await page.waitForTimeout(600)
  console.log('SECOND PRESS IGNORED:', (await page.evaluate(() => location.hash)) === draftHash)
  // Leave the draft without creating anything.
  await page.locator('.chat-session-row', { hasText: '给我提' }).first().click()
  await page.waitForTimeout(800)
  console.log('LEFT DRAFT:', !(await page.evaluate(() => location.hash)).includes('new~'), '| SESSIONS STILL:', (await page.locator('.chat-session-row').count()) === rowsBefore)
} finally {
  await browser.close()
  proxy.close()
}
