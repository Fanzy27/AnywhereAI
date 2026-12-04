// Docs UI browser QA: launches isolated Vite dev server with VITE_AA_DEMO=1 (or serves a demo-enabled dist when
// AA_QA_STATIC_DEMO=1) and opens pages with `?aa-demo` in isolated headless Chrome.
// Run: AA_BROWSER_TOOLS_MANIFEST=/path/to/playwright-core/package.json AA_CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node scripts/docs-browser-qa.mjs
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, extname, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const pwManifest = process.env.AA_BROWSER_TOOLS_MANIFEST
  || [fileURLToPath(new URL('../../node_modules/playwright-core/package.json', import.meta.url)), '/tmp/aa-browser-tools/package.json'].find((p) => existsSync(p))
  || '/nonexistent/package.json'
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
  // `vite/bin/vite.js` is not in vite's `exports`; resolve the package manifest and follow its `bin` field.
  const viteManifest = createRequire(import.meta.url).resolve('vite/package.json')
  const viteBin = join(dirname(viteManifest), JSON.parse(readFileSync(viteManifest, 'utf8')).bin.vite)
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
// The sidebar tree has no "文档库" wrapper any more: the vault's system folders (inbox / journal / projects / …) are
// the tree roots, user folders live beside or inside them, and AGENTS.md guides never appear as rows.
const rowOf = (path) => page.locator(`.docs-trow[data-tree-path="${path}"]`).first()
const labelOf = (path) => rowOf(path).locator('.docs-tlabel').first()
const childLabels = (path) => rowOf(path).locator('xpath=following-sibling::ul//*[contains(@class,"docs-tlabel")]')
const ctxOn = async (path, item) => {
  await rowOf(path).click({ button: 'right' })
  const menu = page.locator('.docs-ctxmenu')
  await menu.waitFor({ timeout: 5000 })
  await menu.getByRole('menuitem', { name: item }).first().click()
}
await check('system folders are the tree roots (no wrapper root, no section headings, no guide rows); children start collapsed', async () => {
  if ((await page.locator('.docs-tlabel', { hasText: '文档库' }).count()) !== 0) throw new Error('the old 文档库 wrapper root must be gone')
  if ((await page.locator('.docs-tree-heading').count()) !== 0) throw new Error('old two-section headings must be gone')
  const roots = await page.locator('.docs-troot > li > .docs-trow').evaluateAll((rows) => rows.map((r) => r.dataset.treePath))
  for (const p of ['inbox', 'journal', 'projects']) if (!roots.includes(p)) throw new Error(`system folder ${p} is not a tree root: ${roots.join(', ')}`)
  const all = await page.locator('.docs-side-tree .docs-trow').evaluateAll((rows) => rows.map((r) => r.dataset.treePath ?? ''))
  if (all.some((p) => /(^|\/)AGENTS\.md$/.test(p))) throw new Error('guide documents must not appear as tree rows: ' + all.join(' | '))
  if ((await labelOf('journal').getAttribute('aria-expanded')) === 'true') throw new Error('journal should start collapsed')
  if ((await page.locator('.docs-tlabel', { hasText: '2026' }).count()) > 0) throw new Error('journal year should be collapsed by default')
  // projects is open by default; its own sub-folders start collapsed.
  if ((await labelOf('projects').getAttribute('aria-expanded')) !== 'true') throw new Error('projects should be open by default')
  const nestedOpen = await childLabels('projects').evaluateAll((els) => els.filter((e) => e.getAttribute('aria-expanded') === 'true').length)
  if (nestedOpen !== 0) throw new Error('project sub-folders must start collapsed')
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
await check('the folder chevron toggles expand/collapse without navigating; the folder name opens its folder page', async () => {
  const before = page.url()
  const chev = rowOf('projects').locator('button.docs-tchev').first()
  const was = await chev.getAttribute('aria-expanded')
  await chev.click()
  await page.waitForTimeout(250)
  const now = await chev.getAttribute('aria-expanded')
  if (was === now) throw new Error('aria-expanded did not change: ' + was)
  if (page.url() !== before) throw new Error('chevron click navigated: ' + page.url())
  await chev.click()
  await page.waitForTimeout(250)
  await labelOf('projects').click()
  await page.locator('.docs-folder-page').waitFor({ timeout: 8000 })
  if (!page.url().includes('#/docs/projects')) throw new Error('folder name did not open the folder page: ' + page.url())
  if ((await labelOf('projects').getAttribute('aria-expanded')) !== 'true') throw new Error('opening a folder must keep it expanded')
})
await check('+ creates an untitled document in place; a project template document is created from the context menu', async () => {
  await page.getByRole('button', { name: '新建文档' }).first().click()
  await page.locator('.docs-article').waitFor({ timeout: 8000 })
  // A new document opens straight into the editor (its H1 is a textarea), so read the article's accessible name.
  if (!((await page.locator('.docs-article').getAttribute('aria-label')) ?? '').includes('未命名')) throw new Error('untitled document was not opened')
  await ctxOn('projects', '从模板新建')
  await page.locator('.docs-ctx-tpls').getByRole('menuitem', { name: '项目', exact: true }).click()
  await page.waitForTimeout(600)
  const path = decodeURIComponent(page.url().split('#/docs/')[1] ?? '')
  if (!path.startsWith('projects/')) throw new Error('template doc not created under projects/: ' + path)
  const article = await page.locator('.docs-article').innerText()
  if (!article.includes('目标')) throw new Error('project template heading missing')
  if (!article.includes('next steps') && !article.includes('下一步')) throw new Error('next steps missing')
  // Name it through the tree's inline rename (atomic move).
  await ctxOn(path, '重命名')
  const input = page.locator('.docs-tinline').first()
  await input.fill('QA 项目')
  await input.press('Enter')
  await page.locator('.docs-tlabel', { hasText: 'QA 项目' }).first().waitFor({ timeout: 8000 })
})
await check('right-click creates folders inline in a user area, and new docs stay inside that folder', async () => {
  await ctxOn('projects', '新建子目录')
  const input = page.locator('.docs-tinline').first()
  await input.waitFor({ timeout: 5000 })
  await input.fill('QA 目录')
  await input.press('Enter')
  // Folder names become path segments, so the space is normalized (e.g. "QA-目录").
  const folder = page.locator('.docs-trow').filter({ hasText: /QA.目录/ }).first()
  await folder.waitFor({ timeout: 8000 })
  const folderPath = await folder.getAttribute('data-tree-path')
  if (!folderPath?.startsWith('projects/')) throw new Error('new folder not created under projects/: ' + folderPath)
  await ctxOn(folderPath, '新建文档')
  await page.locator('.docs-article').waitFor({ timeout: 8000 })
  const docPath = decodeURIComponent(page.url().split('#/docs/')[1] ?? '')
  if (!docPath.startsWith(folderPath + '/')) throw new Error('nested doc not created inside the folder: ' + docPath)
  if ((await labelOf(folderPath).getAttribute('aria-expanded')) !== 'true') await rowOf(folderPath).locator('button.docs-tchev').click()
  await page.waitForTimeout(300)
  if ((await page.locator(`.docs-trow[data-tree-path="${docPath}"]`).count()) === 0) throw new Error('nested doc not under the user folder in the tree')
})
await check('guides are folder Settings, not documents; folder pages are easy to enter', async () => {
  await labelOf('projects').click()
  await page.locator('.docs-folder-page').waitFor({ timeout: 8000 })
  if ((await page.locator('.docs-folder-card').filter({ hasText: /AGENTS\.md/ }).count()) !== 0) throw new Error('guide listed as a folder entry')
  await page.locator('.docs-folder-actions').getByRole('button', { name: /设置|目录规则/ }).click()
  await page.waitForTimeout(700)
  if (!page.url().includes('/projects/AGENTS.md')) throw new Error('settings did not open the directory guide: ' + page.url())
  const crumb = await page.locator('.docs-crumb').innerText()
  if ((crumb.match(/AGENTS\.md/g) ?? []).length > 0) throw new Error('guide path leaks into the breadcrumb as a document title: ' + crumb)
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
  if ((await page.locator('.docs-tlabel', { hasText: /QA.目录/ }).count()) === 0) throw new Error('QA 目录 lost after reload')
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

// The Home month calendar widget was retired (see pages/today/index.tsx header); Home now carries a 7-day strip whose
// days select the schedule shown below it. Opening a date's journal is covered by the calendar-page check above.
await check('Home has the 7-day week strip (no retired month calendar) and picking a day selects it', async () => {
  await page.goto(demoUrl('/today'))
  const strip = page.locator('.wb-week-strip')
  await strip.waitFor({ state: 'visible', timeout: 15000 })
  const days = strip.locator('.wb-wday-btn')
  if ((await days.count()) !== 7) throw new Error('week strip should have 7 days, got ' + (await days.count()))
  if ((await strip.locator('.wb-wday-btn.is-today').count()) !== 1) throw new Error('today is not marked in the week strip')
  if ((await page.locator('.wb-cal-grid').count()) !== 0) throw new Error('retired month calendar is still rendered on Home')
  const idx = await days.evaluateAll((els) => els.findIndex((e) => !e.classList.contains('is-selected')))
  const target = days.nth(idx)
  await target.click()
  await page.waitForTimeout(300)
  if ((await target.getAttribute('aria-selected')) !== 'true') throw new Error('clicked day did not become selected')
  if ((await strip.locator('.wb-wday-btn.is-selected').count()) !== 1) throw new Error('exactly one day should be selected')
})
await check('no page errors during the docs flow', async () => { if (errors.length) throw new Error(errors.join(' | ')) })
console.log('\n' + results.length + '/' + results.length + ' PASS')
await browser.close(); await stopServer()
