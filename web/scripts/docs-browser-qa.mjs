// Docs UI browser QA: launches isolated Vite dev server with VITE_AA_DEMO=1 (or serves a demo-enabled dist when
// AA_QA_STATIC_DEMO=1) and opens pages with `?aa-demo` in isolated headless Chrome.
// Run: AA_BROWSER_TOOLS_MANIFEST=/path/to/playwright-core/package.json AA_CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node scripts/docs-browser-qa.mjs
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

const pwManifest = process.env.AA_BROWSER_TOOLS_MANIFEST
  || (existsSync('/tmp/aa-browser-tools/package.json') ? '/tmp/aa-browser-tools/package.json' : '/nonexistent/package.json')
const { chromium } = createRequire(pwManifest)('playwright-core')

async function startWebServer() {
  if (process.env.AA_QA_STATIC_DEMO === '1') {
    const dist = fileURLToPath(new URL('../dist', import.meta.url))
    const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' }
    const server = createServer((req, res) => { const url = new URL(req.url, 'http://x'); const p = url.pathname === '/' ? '/index.html' : url.pathname; const file = join(dist, p); try { res.setHeader('content-type', mime[extname(file)] ?? 'application/octet-stream'); res.end(readFileSync(file)) } catch { res.writeHead(404); res.end() } })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    return { base: 'http://127.0.0.1:' + server.address().port, stop: () => new Promise((r) => server.close(r)) }
  }
  const port = await new Promise((res) => { const s = createNetServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) }) })
  const webRoot = fileURLToPath(new URL('..', import.meta.url))
  const viteBin = createRequire(import.meta.url).resolve('vite/bin/vite.js')
  const vite = spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: webRoot,
    env: { ...process.env, VITE_AA_DEMO: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let errOut = ''
  vite.stderr.on('data', (d) => { errOut += d })
  const base = `http://127.0.0.1:${port}`
  const stop = async () => {
    if (vite.exitCode === null) {
      vite.kill('SIGTERM')
      await new Promise((r) => { vite.once('exit', r); setTimeout(r, 5000) })
    }
  }
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    if (vite.exitCode !== null) throw new Error('vite exited early: ' + errOut.slice(-400))
    try {
      const r = await fetch(base + '/')
      if (r.ok) return { base, stop }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150))
  }
  await stop()
  throw new Error('vite dev server timed out: ' + errOut.slice(-400))
}

const { base, stop: stopServer } = await startWebServer()
const demoUrl = (hashPath) => `${base}/?aa-demo#${hashPath}`
const browser = await chromium.launch({ executablePath: process.env.AA_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-proxy-server'] })
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
await ctx.addInitScript(() => { localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'zh' })) })
const page = await ctx.newPage(); const errors = []
page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)))
const results = []
const check = async (name, fn) => { try { await fn(); results.push('PASS ' + name); console.log('PASS', name) } catch (e) { results.push('FAIL ' + name + ' — ' + e.message); console.log('FAIL', name, '—', e.message); await browser.close(); await stopServer(); process.exit(1) } }
await page.goto(demoUrl('/docs'), { waitUntil: 'domcontentloaded', timeout: 30000 })
await page.locator('.docs-side-tree').waitFor({ timeout: 20000 })
await page.waitForTimeout(600)
await check('one vault root holds the system folders; owner folders are its siblings (no extra section blocks)', async () => {
  if ((await page.locator('.docs-tlabel', { hasText: '文档库' }).count()) !== 1) throw new Error('one 文档库 root expected')
  if ((await page.locator('.docs-tree-heading').count()) !== 0) throw new Error('old two-section headings must be gone')
  const root = page.locator('.docs-trow', { hasText: '文档库' }).first()
  if ((await root.locator('.docs-tlabel').getAttribute('aria-expanded')) !== 'true') throw new Error('vault root should be open by default')
  const sys = await root.locator('xpath=following-sibling::ul//*[contains(@class,"docs-tlabel")]').allInnerTexts().catch(() => [])
  if (sys.length === 0) throw new Error('system folders are not rendered under 文档库')
  if (sys.some((t) => /AGENTS\.md/.test(t))) throw new Error('guide documents must not appear as document rows: ' + sys.join(' | '))
  const project = page.locator('.docs-trow').filter({ hasText: /项目|projects/ }).first()
  if ((await project.locator('.docs-tlabel').first().getAttribute('aria-expanded')) === 'true') throw new Error('child folders must start collapsed')
  if ((await page.locator('.docs-tlabel', { hasText: '2026' }).count()) > 0) throw new Error('journal year should be collapsed by default')
})
await check('the home page is the Obsidian-like document workbench (entry points, no task widgets)', async () => {
  await page.goto(demoUrl('/docs'))
  await page.locator('[data-testid="docs-workbench"]').waitFor({ timeout: 10000 })
  const text = await page.locator('[data-testid="docs-workbench"]').innerText()
  if (!/个人文档工作台|Personal document workbench/.test(text)) throw new Error('hero missing')
  if ((await page.locator('.dwb-folder-card').count()) < 4) throw new Error('folder entry cards missing')
  if ((await page.locator('.dwb-row').count()) < 3) throw new Error('recent document rows missing')
  if (/待办中心|今日待办|Today's tasks/.test(text)) throw new Error('workbench must not include task widgets')
})
await check('one page only: the view tabs and the top-right create icons are gone', async () => {
  if ((await page.locator('.docs-viewbar').count()) !== 0) throw new Error('view bar must be removed')
  if ((await page.getByRole('tab').count()) !== 0) throw new Error('reading/board/card tabs must be removed')
  const rightIcons = await page.evaluate(() => [...document.querySelectorAll('.docs-main .icon-btn')].filter((b) => b.getBoundingClientRect().x > innerWidth - 120).length)
  if (rightIcons !== 0) throw new Error('top-right docs icons must be removed')
})
await check('clicking a folder name toggles expand/collapse without navigating', async () => {
  const before = page.url()
  const project = page.locator('.docs-trow').filter({ hasText: /项目|projects/ }).first()
  const label = project.locator('.docs-tlabel').first()
  const expanded = async () => await label.getAttribute('aria-expanded')
  const was = await expanded()
  await label.click()
  await page.waitForTimeout(250)
  const now = await expanded()
  if (was === now) throw new Error('aria-expanded did not change: ' + was)
  if (page.url() !== before) throw new Error('folder click navigated: ' + page.url())
  await label.click()
})
await check('+ opens create dialog; a project template document is created and opened', async () => {
  await page.getByRole('button', { name: '新建文档' }).first().click()
  const dlg = page.locator('[role="dialog"]').first()
  await dlg.waitFor({ timeout: 5000 })
  await dlg.getByLabel('名称').fill('QA 项目')
  await dlg.getByRole('radio', { name: /项目/ }).first().click()
  await dlg.getByRole('button', { name: '新建文档' }).last().click()
  await page.waitForTimeout(600)
  await page.locator('.docs-article').waitFor({ timeout: 8000 })
  const article = await page.locator('.docs-article').innerText()
  if (!article.includes('QA 项目')) throw new Error('article title missing')
  if (!article.includes('## 目标') && !article.includes('目标')) throw new Error('project template heading missing')
  if (!article.includes('next steps') && !article.includes('下一步')) throw new Error('next steps missing')
})
await check('right-click creates folders/documents in the user area, and docs inside a user folder', async () => {
  const systemFolder = page.locator('.docs-trow').filter({ has: page.locator('.docs-tlabel[aria-expanded]') }).first()
  await systemFolder.click({ button: 'right' })
  const menu = page.locator('.docs-ctxmenu')
  await menu.waitFor({ timeout: 5000 })
  await menu.getByRole('menuitem', { name: '新建目录' }).click()
  const dlg = page.locator('[role="dialog"]').first()
  await dlg.getByLabel('名称').fill('QA 目录')
  await dlg.getByRole('button', { name: '新建目录' }).last().click()
  await page.waitForTimeout(500)
  // The new folder is a top-level sibling of 文档库, not a child of the system folder.
  const folder = page.locator('.docs-trow').filter({ hasText: 'QA 目录' }).first()
  await folder.waitFor({ timeout: 8000 })
  if ((await page.locator('.docs-trow', { hasText: '文档库' }).first().locator('xpath=following-sibling::ul//*[contains(@class,"docs-tlabel")]').filter({ hasText: 'QA 目录' }).count()) !== 0) throw new Error('owner folder must not be inside 文档库')
  // inside a user folder, right-click keeps the new doc in that folder
  await folder.click({ button: 'right' })
  await page.locator('.docs-ctxmenu').getByRole('menuitem', { name: '新建文档' }).click()
  const dlg2 = page.locator('[role="dialog"]').first()
  await dlg2.getByLabel('名称').fill('目录内文档')
  await dlg2.getByRole('button', { name: '新建文档' }).last().click()
  await page.waitForTimeout(600)
  const article = await page.locator('.docs-article').innerText()
  if (!article.includes('目录内文档')) throw new Error('nested doc not opened')
  const folderLabel = folder.locator('.docs-tlabel').first()
  if ((await folderLabel.getAttribute('aria-expanded')) !== 'true') await folderLabel.click()
  await page.waitForTimeout(300)
  const nested = folder.locator('xpath=following-sibling::ul//*[contains(@class,"docs-tlabel")]')
  if ((await nested.filter({ hasText: '目录内文档' }).count()) === 0) throw new Error('nested doc not under the user folder')
})
await check('guides are Settings, not documents; folder pages are easy to enter', async () => {
  const project = page.locator('.docs-trow').filter({ hasText: /项目|projects/ }).first()
  const label = project.locator('.docs-tlabel').first()
  if ((await label.getAttribute('aria-expanded')) !== 'true') await label.click()
  await page.waitForTimeout(300)
  const settings = project.locator('xpath=following-sibling::ul//*[contains(@class,"docs-tlabel")]').filter({ hasText: '设置' }).first()
  if ((await settings.count()) === 0) throw new Error('guide is not shown as a Settings row')
  await settings.click()
  await page.waitForTimeout(700)
  if (!page.url().includes('/projects/AGENTS.md')) throw new Error('settings row did not open the directory guide: ' + page.url())
  const crumb = await page.locator('.docs-crumb').innerText()
  if ((crumb.match(/projects\/AGENTS\.md/g) ?? []).length > 0) throw new Error('guide path leaks into the breadcrumb as a document title: ' + crumb)
  if (!crumb.includes('设置')) throw new Error('breadcrumb should present the guide as Settings: ' + crumb)
  await page.goto(demoUrl('/docs')); await page.waitForTimeout(800)
  const card = page.locator('.dwb-folder-card').filter({ hasText: /项目|projects/ }).first()
  await card.click()
  await page.locator('.docs-folder-page').waitFor({ timeout: 8000 })
  const docCards = await page.locator('.docs-folder-card:not(.is-dir)').count()
  if (docCards === 0) throw new Error('folder page has no document entry cards')
  await page.locator('.docs-folder-card:not(.is-dir)').first().click()
  await page.locator('.docs-article').waitFor({ timeout: 8000 })
})
await check('user documents persist across reload', async () => {
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('.docs-side-tree').waitFor({ timeout: 20000 })
  await page.waitForTimeout(500)
  if ((await page.locator('.docs-tlabel', { hasText: 'QA 项目' }).count()) === 0) throw new Error('QA 项目 lost after reload')
  if ((await page.locator('.docs-tlabel', { hasText: 'QA 目录' }).count()) === 0) throw new Error('QA 目录 lost after reload')
})
await page.screenshot({ path: process.env.AA_QA_SCREENSHOT ?? join(tmpdir(), 'aa-docs-board.png') })
await check('a calendar date opens its journal entry', async () => {
  await page.goto(demoUrl('/calendar'))
  await page.locator('.calendar-page').waitFor({ state: 'visible', timeout: 15000 })
  const head = page.locator('.calendar-dayhead').first()
  await head.waitFor({ timeout: 10000 })
  const label = await head.getAttribute('aria-label')
  await head.click()
  await page.waitForTimeout(700)
  if (!page.url().includes('#/docs/journal/')) throw new Error('calendar day did not open the journal doc: ' + page.url())
  const article = await page.locator('.docs-article').innerText()
  if (!/今日重点|记录/.test(article)) throw new Error('journal template missing: ' + article.slice(0, 120))
  if (label) console.log('  opened from', label)
})

await check('Home always has the mini calendar and a date opens/creates its journal', async () => {
  await page.goto(demoUrl('/today'))
  await page.locator('.wb-cal-grid').waitFor({ state: 'visible', timeout: 15000 })
  // Right column, last slot: the calendar is anchored at the bottom of the side column.
  const side = page.locator('.wb-side-col').last()
  const lastSlot = side.locator('.wb-slot').last()
  if ((await lastSlot.locator('.wb-cal-grid').count()) !== 1) throw new Error('calendar is not the last card of the right column')
  const mainX = (await page.locator('.wb-main-col').first().boundingBox())?.x ?? 0
  const calX = (await page.locator('.wb-cal-grid').boundingBox())?.x ?? 0
  if (calX <= mainX) throw new Error('calendar must sit in the right column')
  const day = page.locator('.wb-cal-day').first()
  await day.waitFor({ state: 'visible', timeout: 8000 })
  await day.click()
  await page.waitForTimeout(900)
  if (!page.url().includes('#/docs/journal/')) throw new Error('home calendar date did not open the journal: ' + page.url())
  const article = await page.locator('.docs-article').innerText()
  if (!/今日重点|记录|Focus|Notes/.test(article)) throw new Error('journal entry body missing: ' + article.slice(0, 120))
})
await check('no page errors during the docs flow', async () => { if (errors.length) throw new Error(errors.join(' | ')) })
console.log('\n' + results.length + '/' + results.length + ' PASS')
await browser.close(); await stopServer()
