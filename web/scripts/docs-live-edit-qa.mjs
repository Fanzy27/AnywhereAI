// Live (in-place) document editing — real-browser QA. Launches isolated Vite dev server with VITE_AA_DEMO=1
// (or serves a demo-enabled dist when AA_QA_STATIC_DEMO=1) and runs isolated headless Chrome.
//   Part 1 (demo mode `?aa-demo`, 1440×900): click a block → its Markdown source in place, debounced autosave without losing the caret,
//          headings / lists / todos / code, checkbox toggles, machine comments kept, reload shows the same text, source view,
//          system documents stay read-only.
//   Part 2 (demo mode `?aa-demo`, 390×844 touch): tap to edit, 16px fields (no iOS zoom), no horizontal overflow, a simulated keyboard keeps the caret line visible.
//   Part 3 (live mode, no `?aa-demo`): a real Core with embedded Postgres; one commit per pause in typing, another client's edit is pushed in without
//          moving the caret, edits on different lines merge, edits on the same line raise the docSync conflict dialog.
// Run (from web/):
//   AA_BROWSER_TOOLS_MANIFEST=/path/to/playwright-core/package.json node scripts/docs-live-edit-qa.mjs
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, extname, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeEnv, stopShared } from '../../server/core/test/helpers.ts'

const pwManifest = process.env.AA_BROWSER_TOOLS_MANIFEST
  || [fileURLToPath(new URL('../../node_modules/playwright-core/package.json', import.meta.url)), '/tmp/aa-browser-tools/package.json'].find((p) => existsSync(p))
  || '/nonexistent/package.json'
const { chromium } = createRequire(pwManifest)('playwright-core')

async function startWebServer() {
  if (process.env.AA_QA_STATIC_DEMO === '1') {
    const dist = fileURLToPath(new URL('../dist', import.meta.url))
    const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' }
    const server = createServer((req, res) => { const url = new URL(req.url, 'http://x'); const file = join(dist, url.pathname === '/' ? '/index.html' : url.pathname); try { res.setHeader('content-type', mime[extname(file)] ?? 'application/octet-stream'); res.end(readFileSync(file)) } catch { res.writeHead(404); res.end() } })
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
const browser = await chromium.launch({ executablePath: process.env.AA_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-proxy-server'] })

const DOC = 'notes/live-qa'
const BODY = ['---', 'type: note', 'created: 2026-11-26', '---', '# 实时编辑', '', '第一段，讲 **反驳信** 的计划。', '', '第二段链接到 [[notes/other]]。', '',
  '## 待办', '- [ ] 写回复 @due(2026-12-01) <!-- todo:qa1 state=ready sessions=se_qa -->', '- [ ] 核对数字', '', '| 项 | 值 |', '| --- | --- |', '| a | 1 |', '', '```python', 'print("hi")', '```', ''].join('\n')
const SETTINGS = JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'zh' })

const results = []
let failed = false
const check = async (name, fn) => {
  try { await fn(); results.push('PASS ' + name); console.log('PASS', name) }
  catch (e) { failed = true; results.push('FAIL ' + name + ' — ' + e.message); console.log('FAIL', name, '—', e.message) }
}
const assert = (c, m) => { if (!c) throw new Error(m) }
const stored = (page) => page.evaluate((p) => JSON.parse(localStorage.getItem('aa.documentBodies') || '{}')[p], DOC)
const ta = (page) => page.locator('.docs-live-ta')
const taState = (page) => page.evaluate(() => { const t = document.querySelector('.docs-live-ta'); return t ? { value: t.value, caret: t.selectionStart, focused: document.activeElement === t, kind: t.className } : null })
/** Click the visible end of the first element matching `sel` whose text contains `text`. */
const clickEnd = async (page, sel, text) => {
  const box = await page.locator(sel, { hasText: text }).first().evaluate((el) => {
    const r = document.createRange(); r.selectNodeContents(el); const rects = [...r.getClientRects()]; const last = rects[rects.length - 1]
    return { x: last.right - 2, y: last.top + last.height / 2 }
  })
  await page.mouse.click(box.x, box.y)
}
const errors = []

/* ============================== Part 1: desktop, demo mode ============================== */
try {
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  await ctx.addInitScript(([s, doc, body]) => {
    localStorage.setItem('aa.settings.v1', s)
    if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('aa.documentBodies', JSON.stringify({ [doc]: body })) }
  }, [SETTINGS, DOC, BODY])
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)))
  await page.goto(`${base}/?aa-demo#/docs/${DOC}`, { waitUntil: 'domcontentloaded' })
  await page.locator('.docs-live').waitFor({ timeout: 20000 })

  await check('the document opens ready to edit: no edit-mode button in front of it', async () => {
    assert(await page.locator('.docs-live-b').count() >= 5, 'blocks are not editable targets')
    assert(await page.locator('.docs-toolbar button', { hasText: '编辑' }).count() === 0, 'an Edit button is still shown')
    assert(await page.locator('.docs-live-status').getAttribute('data-status') === 'saved', 'status should read saved')
  })
  await check('clicking a paragraph shows only that block as Markdown, with the caret where clicked', async () => {
    await clickEnd(page, '.docs-p', '第一段')
    const s = await taState(page)
    assert(s && s.focused, 'textarea not focused')
    assert(s.value === '第一段，讲 **反驳信** 的计划。', 'source shown: ' + s?.value)
    assert(s.caret === s.value.length, 'caret not at the clicked end: ' + s.caret)
    assert(await page.locator('.docs-h1', { hasText: '实时编辑' }).count() === 1, 'other blocks must stay rendered')
  })
  await check('typing autosaves once after a pause, keeping focus and caret', async () => {
    await page.keyboard.type('今天先写开头。')
    assert(await page.locator('.docs-live-status').getAttribute('data-status') === 'pending', 'status should be pending while typing')
    assert(!(await stored(page))?.includes('今天先写开头'), 'saved before the pause')
    await page.waitForTimeout(1300)
    assert((await stored(page))?.includes('的计划。今天先写开头。'), 'not saved after the pause')
    const s = await taState(page)
    assert(s.focused && s.caret === s.value.length, 'focus/caret lost on save')
    assert(await page.locator('.docs-live-status').getAttribute('data-status') === 'saved', 'status not saved')
  })
  await check('headings: edit in place, Enter opens a new paragraph, arrows move between blocks', async () => {
    await clickEnd(page, '.docs-h2', '待办')
    let s = await taState(page)
    assert(s.value === '## 待办' && /k-h1|k-h2/.test(s.kind), 'heading source: ' + s.value)
    await page.keyboard.press('End'); await page.keyboard.press('Enter'); await page.keyboard.type('本周要做：')
    await page.keyboard.press('ArrowUp')
    s = await taState(page)
    assert(s.value === '## 待办', 'ArrowUp should reach the heading: ' + s.value)
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown')
    s = await taState(page)
    assert(s.value.startsWith('- [ ] 写回复'), 'ArrowDown should reach the first todo: ' + s.value)
    assert(!s.value.includes('<!--'), 'machine comment visible in the editor')
  })
  await check('todos: Enter continues the list, the machine comment stays on its line', async () => {
    // Enter right before the text puts a new item above and keeps this one (and its comment) whole
    await page.keyboard.press('Enter'); await page.keyboard.press('Escape')
    assert((await stored(page) ?? '').includes('本周要做') && await ta(page).count() === 0, 'editor should close')
    await page.waitForTimeout(300)
    assert(!(await stored(page)).split('\n').includes('- [ ] '), 'empty item left behind')
    await clickEnd(page, '.docs-li-t', '写回复')
    await page.evaluate(() => { const t = document.querySelector('.docs-live-ta'); t.setSelectionRange(t.value.length, t.value.length) })
    await page.keyboard.press('Enter'); await page.keyboard.type('整理表格')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
    const body = await stored(page)
    const lines = body.split('\n')
    const i = lines.indexOf('- [ ] 写回复 @due(2026-12-01) <!-- todo:qa1 state=ready sessions=se_qa -->')
    assert(i >= 0, 'original todo line changed:\n' + body)
    assert(lines[i + 1] === '- [ ] 整理表格', 'new todo not right below: ' + lines[i + 1])
    assert(lines.includes('本周要做：'), 'paragraph after heading missing')
    assert(await ta(page).count() === 0, 'Escape should leave the editor')
  })
  await check('checkbox ticks in the rendered view and saves at once', async () => {
    await page.getByRole('checkbox', { name: /整理表格/ }).click()
    await page.waitForTimeout(250)
    assert((await stored(page)).includes('- [x] 整理表格'), 'tick not saved')
    assert(await page.getByRole('checkbox', { name: /整理表格/ }).getAttribute('aria-checked') === 'true', 'box not checked')
    await page.getByRole('checkbox', { name: /写回复/ }).click()
    await page.waitForTimeout(250)
    assert((await stored(page)).includes('- [x] 写回复 @due(2026-12-01) <!-- todo:qa1 state=ready sessions=se_qa -->'), 'tick broke the machine comment')
  })
  await check('code blocks and tables open as their source', async () => {
    await page.locator('.docs-pre').first().click()
    let s = await taState(page)
    assert(s.value === '```python\nprint("hi")\n```' && s.kind.includes('k-code'), 'code source: ' + s.value)
    await page.locator('.docs-table td', { hasText: 'a' }).first().click()
    s = await taState(page)
    assert(s.value.startsWith('| 项 | 值 |') && s.kind.includes('k-table'), 'table source: ' + s.value)
    await page.keyboard.press('Escape')
  })
  await check('a bad edit is not saved and says why (validator)', async () => {
    await clickEnd(page, '.docs-li-t', '整理表格')
    await page.keyboard.press('Control+A').catch(() => {})
    await page.evaluate(() => { const t = document.querySelector('.docs-live-ta'); t.setSelectionRange(0, t.value.length) })
    await page.keyboard.type('- [] 坏格式')
    await page.waitForTimeout(1300)
    assert(await page.locator('.docs-live-status').getAttribute('data-status') === 'invalid', 'invalid status not shown')
    assert(await page.locator('.docs-live-issues .docs-ecode', { hasText: 'E_TASK_FORMAT' }).count() === 1, 'issue not listed')
    assert(!(await stored(page)).includes('坏格式'), 'invalid text was saved')
    await page.evaluate(() => { const t = document.querySelector('.docs-live-ta'); t.setSelectionRange(0, t.value.length) })
    await page.keyboard.type('- [x] 整理表格')
    await page.waitForTimeout(1300)
    assert(await page.locator('.docs-live-status').getAttribute('data-status') === 'saved', 'not saved after the fix')
    await page.keyboard.press('Escape')
  })
  await check('reload shows exactly what was saved', async () => {
    const before = await stored(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.docs-live').waitFor({ timeout: 20000 })
    assert(await stored(page) === before, 'stored body changed on reload')
    assert(await page.locator('.docs-p', { hasText: '今天先写开头。' }).count() === 1, 'typed text missing after reload')
    assert(await page.getByRole('checkbox', { name: /整理表格/ }).getAttribute('aria-checked') === 'true', 'tick missing after reload')
  })
  await check('source view edits the whole file with the same autosave', async () => {
    await page.getByRole('button', { name: '查看源码' }).click()
    const src = page.locator('.docs-live-src')
    await src.click(); await page.keyboard.press('Meta+ArrowDown').catch(() => {})
    await src.evaluate((t) => { t.focus(); t.setSelectionRange(t.value.length, t.value.length) })
    await page.keyboard.type('源码里加的一行')
    await page.waitForTimeout(1300)
    assert((await stored(page)).trimEnd().endsWith('源码里加的一行'), 'source edit not saved')
    await page.getByRole('button', { name: '回到实时预览' }).click()
    assert(await page.locator('.docs-p', { hasText: '源码里加的一行' }).count() === 1, 'not rendered back')
  })
  await check('system documents stay read-only and keep the explicit edit + approval flow', async () => {
    await page.goto(`${base}/?aa-demo#/docs/system/rules`)
    await page.locator('.docs-live').waitFor({ timeout: 10000 })
    assert(await page.locator('.docs-live.is-readonly').count() === 1, 'system doc is editable in place')
    assert(await page.locator('.docs-live-b').count() === 0, 'system doc blocks are click targets')
    assert(await page.locator('.docs-toolbar button', { hasText: '编辑' }).count() === 1, 'edit button missing for system doc')
  })
  await ctx.close()
}

/* ============================== Part 2: phone, 390 px, touch ============================== */
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN' })
  await ctx.addInitScript(([s, doc, body]) => {
    localStorage.setItem('aa.settings.v1', s)
    localStorage.setItem('aa.documentBodies', JSON.stringify({ [doc]: body + '\n' + Array.from({ length: 30 }, (_, i) => `段落 ${i + 1}，用来把文档撑长。\n`).join('\n') }))
    // a controllable visualViewport: the test opens and closes the "keyboard"
    const vv = new EventTarget(); let kb = 0
    Object.defineProperties(vv, { height: { get: () => innerHeight - kb }, width: { get: () => innerWidth }, offsetTop: { get: () => 0 }, offsetLeft: { get: () => 0 }, pageTop: { get: () => scrollY }, pageLeft: { get: () => scrollX }, scale: { get: () => 1 } })
    Object.defineProperty(window, 'visualViewport', { get: () => vv })
    window.__kb = (px) => { kb = px; vv.dispatchEvent(new Event('resize')) }
  }, [SETTINGS, DOC, BODY])
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)))
  await page.goto(`${base}/?aa-demo#/docs/${DOC}`, { waitUntil: 'domcontentloaded' })
  await page.locator('.docs-live').waitFor({ timeout: 20000 })

  await check('phone: tap a paragraph to edit; 16px field; no horizontal overflow', async () => {
    await page.locator('.docs-p', { hasText: '第一段' }).tap()
    const s = await taState(page)
    assert(s && s.focused, 'tap did not open the editor')
    const fs = await ta(page).evaluate((t) => getComputedStyle(t).fontSize)
    assert(fs === '16px', 'iOS zooms into fields under 16px: ' + fs)
    const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    assert(over <= 0, 'horizontal overflow ' + over + 'px')
  })
  await check('phone: with the keyboard up, the caret line of a block near the bottom stays visible', async () => {
    await page.keyboard.press('Escape')
    const target = page.locator('.docs-p', { hasText: '段落 22，' })
    await target.scrollIntoViewIfNeeded()
    await target.tap()
    // move the open block to the lower part of the screen, where a 300px keyboard would cover it, then raise the keyboard
    await page.locator('.docs-center').evaluate((sc) => { const t = sc.querySelector('.docs-live-ta'); sc.scrollTop += t.getBoundingClientRect().top - 700 })
    assert((await ta(page).evaluate((t) => t.getBoundingClientRect().top)) > 600, 'setup: block not low on screen')
    await page.evaluate(() => window.__kb(300))
    await page.waitForTimeout(150)
    await page.keyboard.type('加一句')
    await page.waitForTimeout(100)
    const r = await ta(page).evaluate((t) => { const b = t.getBoundingClientRect(); return { top: b.top, bottom: b.bottom } })
    assert(r.bottom <= 844 - 300 + 2, 'caret line hidden under the keyboard: bottom=' + r.bottom)
    assert(r.top >= 0, 'scrolled past the top: ' + r.top)
    assert(await page.locator('.docs-live > div[aria-hidden]').evaluate((d) => d.offsetHeight) >= 290, 'no room left for the keyboard at the end')
    await page.evaluate(() => window.__kb(0))
  })
  await check('phone: Enter in a todo makes a new todo; save keeps the caret', async () => {
    await page.locator('.docs-li-t', { hasText: '核对数字' }).tap()
    await page.evaluate(() => { const t = document.querySelector('.docs-live-ta'); t.setSelectionRange(t.value.length, t.value.length) })
    await page.keyboard.press('Enter'); await page.keyboard.type('手机上加的')
    await page.waitForTimeout(1300)
    assert((await stored(page)).includes('- [ ] 核对数字\n- [ ] 手机上加的'), 'new todo not saved')
    const s = await taState(page)
    assert(s.focused && s.value === '- [ ] 手机上加的' && s.caret === s.value.length, 'caret lost after save')
  })
  await ctx.close()
}

/* ============================== Part 3: live mode against a real Core ============================== */
const root = await mkdtemp(join(tmpdir(), 'aa-live-edit-'))
const env = await makeEnv({ AA_DATA_DIR: join(root, 'data') })
try {
  const web = await env.pairDevice('live-edit-qa', 'client', 'write')
  const hubDoc = async () => (await env.http('GET', `/api/v1/docs/${DOC}`, { token: web.token })).body.doc
  const commit = async (body, rev) => { const r = await env.http('POST', '/api/v1/docs/commit', { token: web.token, body: { session: 'ui', lang: 'zh', writes: [{ path: DOC, body, base_revision: rev }] } }); if (!r.body.ok) throw new Error(JSON.stringify(r.body)); return r.body }
  const remote = async (from, to) => { const d = await hubDoc(); return commit(d.body.replace(from, to), d.revision) }
  await commit(BODY, 0)
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  await ctx.addInitScript(([s, hub]) => { localStorage.setItem('aa.settings.v1', s); localStorage.setItem('aa.hub', hub) }, [SETTINGS, JSON.stringify({ url: env.base, token: web.token })])
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)))
  await page.goto(`${base}/#/docs/${DOC}`, { waitUntil: 'domcontentloaded' })
  await page.locator('.docs-p', { hasText: '第一段' }).waitFor({ timeout: 20000 })

  await check('live: one commit to the hub per pause in typing', async () => {
    await clickEnd(page, '.docs-p', '第一段')
    await page.keyboard.type('浏览器里写的。')
    await page.waitForTimeout(1500)
    const d = await hubDoc()
    assert(d.revision === 2, 'expected exactly one commit, hub revision ' + d.revision)
    assert(d.body.includes('的计划。浏览器里写的。'), 'hub body missing the edit')
    assert(await page.locator('.docs-live-status').getAttribute('data-status') === 'saved', 'status not saved')
  })
  await check('live: another client\'s edit arrives while editing; caret and focus stay', async () => {
    const before = await taState(page)
    await remote('print("hi")', 'print("另一台设备")')
    await page.locator('.docs-pre', { hasText: '另一台设备' }).waitFor({ timeout: 5000 })
    const s = await taState(page)
    assert(s.focused && s.caret === before.caret && s.value === before.value, 'editor was disturbed')
  })
  await check('live: edits on different lines during the debounce merge without a dialog', async () => {
    await page.keyboard.type('再补一句。')
    await remote('- [ ] 核对数字', '- [ ] 核对数字两遍')
    await page.waitForTimeout(1800)
    const d = await hubDoc()
    assert(d.body.includes('浏览器里写的。再补一句。') && d.body.includes('核对数字两遍'), 'merge lost a side:\n' + d.body)
    assert(await page.locator('[role="dialog"]').count() === 0, 'unexpected dialog')
    assert((await taState(page)).focused, 'focus lost')
  })
  await check('live: the same line changed on both sides raises the conflict dialog; local text is kept', async () => {
    await page.keyboard.type('冲突测试。')
    await remote('第一段', '第一段（远端）')
    await page.locator('[role="dialog"]').waitFor({ timeout: 5000 })
    assert(await page.locator('.docs-live-status').getAttribute('data-status') === 'conflict', 'status not conflict')
    await page.getByRole('button', { name: /上传我的版本|Upload mine/ }).nth(1).click()
    await page.getByRole('button', { name: /应用所选|Apply choices/ }).click()
    await page.waitForTimeout(1200)
    const d = await hubDoc()
    assert(d.body.includes('冲突测试。') && !d.body.includes('（远端）'), 'upload mine did not win:\n' + d.body)
  })
  await check('live: ticking a todo commits with its machine comment intact', async () => {
    await page.getByRole('checkbox', { name: /写回复/ }).click()
    await page.waitForTimeout(1200)
    assert((await hubDoc()).body.includes('- [x] 写回复 @due(2026-12-01) <!-- todo:qa1 state=ready sessions=se_qa -->'), 'hub line wrong')
  })
  await ctx.close()
} finally {
  await env.close(); await stopShared(); await rm(root, { recursive: true, force: true })
}

await check('no page errors', async () => { assert(errors.length === 0, errors.join(' | ')) })
} finally {
  await browser.close()
  await stopServer()
}
console.log(`\n${results.filter((r) => r.startsWith('PASS')).length}/${results.length} PASS`)
process.exit(failed ? 1 : 0)
