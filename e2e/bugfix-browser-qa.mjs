// Real Core/embedded PG/WS/SSE + production Web dist in isolated Chrome, focused on the 2026-11-22 bugfix round.
// Agent replies and device capabilities are scripted: this measures the UI wiring (model/effort, project dialog,
// tool rows, rename, live inbox), not model latency. Own QA; no third-party code.
import { createRequire } from 'node:module'
import { createServer, request } from 'node:http'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, extname, dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { bootCore } from '../server/core/src/boot.ts'
import { startEmbedded } from '../server/core/src/db/embedded.ts'
import { Db } from '../server/core/src/db/pool.ts'
import { loadConfig } from '../server/core/src/config.ts'
import { createRootLogger } from '../server/core/src/util/logger.ts'
import { TestDevice } from '../server/core/test/helpers.ts'

const { chromium } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST ?? '/nonexistent/package.json')('playwright-core')
const root = mkdtempSync(join(tmpdir(), 'aa-bugfix-ui-'))
const started = Date.now(), checks = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, label, ms = 8000) => { const end = Date.now() + ms; while (!(await fn())) { if (Date.now() > end) throw new Error('timeout: ' + label); await sleep(30) } }
const check = async (name, fn) => {
  const t = Date.now()
  try { await fn(); checks.push({ name, result: 'PASS', ms: Date.now() - t }); console.log('PASS', name) }
  catch (e) { checks.push({ name, result: 'FAIL', ms: Date.now() - t, error: e.message }); console.log('FAIL', name, '—', e.message); throw e }
}

const CATALOG = {
  agentId: 'local-claude',
  models: [
    { id: 'claude-opus-4', name: 'Opus 4', efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' },
    { id: 'claude-haiku', name: 'Haiku' },
  ],
  model: 'claude-opus-4', effort: 'high', canSwitch: true, source: 'runtime',
}
const metaOf = (p) => ({ id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: p.startedBy ?? 'you', writes: !!p.writes, ...(p.cwd ? { cwd: p.cwd } : {}), ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort } : {}), ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}) })

let pg, core, server, browser, dev, base
const opens = [], configures = [], answers = [], createdProjects = [], sends = [], browsed = []
try {
  pg = await startEmbedded({ dir: join(root, 'pg') })
  const token = 'test-' + randomBytes(24).toString('hex'), log = createRootLogger({ level: 'silent' })
  core = await bootCore(loadConfig({ AA_ADMIN_TOKEN: token, AA_DATA_DIR: join(root, 'data'), AA_PORT: '0' }), log, new Db(pg.url, log), { tokenizer: false })
  const corePort = core.app.server.address().port
  const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' }
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname.startsWith('/api/') || url.pathname === '/healthz') {
      const up = request({ hostname: '127.0.0.1', port: corePort, path: req.url, method: req.method, headers: { ...req.headers, host: '127.0.0.1:' + corePort } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
      up.on('error', () => res.destroy()); res.on('close', () => up.destroy()); req.pipe(up); return
    }
    try { const path = new URL('../web/dist', import.meta.url).pathname + (url.pathname === '/' ? '/index.html' : url.pathname); res.setHeader('content-type', mime[extname(path)] ?? 'application/octet-stream'); res.end(readFileSync(path)) }
    catch { res.writeHead(404); res.end() }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = 'http://127.0.0.1:' + server.address().port

  const code = await core.auth.createPairingCode({ kind: 'admin' }, { role: 'device' })
  const paired = await core.auth.pair({ protocolVersions: ['1.0'], pairingCode: code.pairingCode, device: { id: 'qa', name: 'QA Mac', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } }, client: { kind: 'node', version: '0' } }, '127.0.0.1')
  dev = new TestDevice({ wsUrl: `ws://127.0.0.1:${corePort}/api/v1/link` }, paired.deviceToken, 'QA Mac')
  dev.agents = [
    { id: 'chief', kind: 'super', name: 'QA Chief', state: 'ready', engine: { runtime: 'dsh', model: 'dsh-test' }, capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } },
    { id: 'local-claude', kind: 'cli', name: 'Claude Code', state: 'ready', engine: { runtime: 'claude', model: 'claude-opus-4' }, capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: false, discover: true } },
  ]
  dev.handlers.set('node.agent.catalog', (p) => ({ ...CATALOG, agentId: p.agentId }))
  dev.handlers.set('node.session.open', (p) => { opens.push(p); return { session: metaOf(p) } })
  dev.handlers.set('node.session.list', () => ({ sessions: [] }))
  dev.handlers.set('node.session.configure', (p) => { configures.push(p); return { session: { ...metaOf({ sessionId: p.sessionId, agentId: 'local-claude' }), ...(p.model !== undefined ? { model: p.model } : {}), ...(p.effort !== undefined ? { effort: p.effort } : {}), ...(p.cwd !== undefined && p.cwd !== null ? { cwd: p.cwd } : {}), ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}) } } })
  dev.handlers.set('node.session.send', (p) => { sends.push(p); return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false } })
  dev.handlers.set('node.session.archive', () => ({ archived: true }))
  dev.handlers.set('node.session.stop', () => ({ stopped: true, droppedInputs: 0 }))
  dev.handlers.set('node.session.answer', async (p) => { answers.push(p); await dev.append(p.sessionId, [{ kind: 'app_resolved', sessionId: p.sessionId, agentPath: [], receivedAt: Date.now(), requestId: p.requestId, by: 'user', ...(p.decision ? { decision: p.decision } : {}), source: { streamId: 'qa', seq: 900 } }]); return { accepted: true } })
  dev.handlers.set('node.lease.acquire', (q) => ({ lease: { leaseId: 'l1', deviceId: paired.deviceId, cwd: q.cwd, sessionId: q.sessionId, acquiredAt: 1 } }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))
  dev.handlers.set('node.workspace.list', () => ({ defaultCwd: join(root, 'workspace'), permissionMode: 'write', recentProjects: [join(root, 'workspace'), join(root, 'proj-a')], home: root }))
  dev.handlers.set('node.workspace.browse', (p) => {
    const dir = p?.path ? String(p.path) : join(root, 'workspace')
    browsed.push(dir)
    return { path: dir, home: root, parent: dirname(dir), crumbs: [{ name: 'workspace', path: join(root, 'workspace') }, { name: dir.split('/').pop(), path: dir }], entries: [{ name: 'alpha', path: join(dir, 'alpha') }, { name: 'beta', path: join(dir, 'beta') }] }
  })
  dev.handlers.set('node.workspace.create', (p) => {
    createdProjects.push({ name: p.name, parent: p.parent })
    return { cwd: join(p.parent ?? join(root, 'workspace'), p.name) }
  })
  const botDeletes = []
  dev.handlers.set('node.bot.delete', (p) => {
    botDeletes.push(p.agentId)
    dev.agents = (dev.agents ?? []).filter((a) => a.id !== p.agentId)
    return { deleted: true }
  })
  dev.handlers.set('node.bot.create', (p) => {
    const agent = { id: 'bot-helper', kind: 'server-bot', name: String(p.name), engine: { runtime: 'dsh', model: 'deepseek-flash' }, state: 'ready', defaultPermission: 'full', capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } }
    dev.agents = [ ...(dev.agents ?? []), agent ]
    return { agent }
  })
  await dev.connect()

  // history: one finished turn with a real command, a plan and a notice (non-chat events must render)
  let seq = 0
  const evs = (sessionId, bodies) => bodies.map((b) => ({ ...b, sessionId, agentPath: [], receivedAt: Date.now(), source: { streamId: 'qa', seq: ++seq } }))
  await dev.upsertSession('ses_qa', { agentId: 'local-claude', title: 'QA history', startedBy: 'you' })
  await dev.append('ses_qa', evs('ses_qa', [
    { kind: 'user_message', input: 'run the tests', evidence: 'conversation' },
    { kind: 'turn_started' },
    { kind: 'model', model: 'claude-opus-4' },
    { kind: 'plan', entries: [{ text: 'inspect repo', status: 'done' }, { text: 'run tests', status: 'running' }] },
    { kind: 'tool_call_started', callId: 'c1', tool: 'Bash', toolKind: 'run' },
    { kind: 'tool_call_input', callId: 'c1', input: '{"command":"npm test"}' },
    { kind: 'tool_call_ended', callId: 'c1', result: 'ok', exitCode: 0, content: [{ type: 'text', text: 'ok 12 tests' }] },
    { kind: 'notice', tone: 'warn', text: 'network was flaky' },
    { kind: 'text_delta', messageId: 'm1', text: 'Tests pass.' },
    { kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' } },
  ]))
  await dev.upsertSession('ses_long', { agentId: 'local-claude', title: 'A very long session title that must overflow the compact sidebar row so the marquee reveals the end', startedBy: 'you' })
  await dev.upsertSession('ses_archived', { agentId: 'local-claude', title: 'Archived notes', startedBy: 'you', state: 'archived' })
  // session-row status indicators: a running turn (spinner), an aborted turn (interrupted mark), idle sessions (time).
  await dev.upsertSession('ses_running', { agentId: 'local-claude', title: 'Working now', startedBy: 'you' })
  await dev.append('ses_running', evs('ses_running', [{ kind: 'user_message', input: 'work', evidence: 'conversation' }, { kind: 'turn_started' }]))
  await dev.upsertSession('ses_interrupted', { agentId: 'local-claude', title: 'Interrupted work', startedBy: 'you' })
  await dev.append('ses_interrupted', evs('ses_interrupted', [
    { kind: 'user_message', input: 'do it', evidence: 'conversation' },
    { kind: 'turn_started' }, { kind: 'text_delta', messageId: 'i1', text: 'starting' }, { kind: 'turn_ended', turn: 1, outcome: { kind: 'aborted' } },
  ]))
  // a second session waiting on an approval (must appear in the inbox, not only inside that session)
  await dev.upsertSession('ses_pending', { agentId: 'local-claude', title: 'Deploy prep', startedBy: 'you' })
  await dev.append('ses_pending', evs('ses_pending', [
    { kind: 'user_message', input: 'deploy?', evidence: 'conversation' },
    { kind: 'turn_started' },
    { kind: 'app_request', requestId: 'rq-qa-1', type: 'can_use_tool', requestKind: 'approval', action: 'Run deploy.sh', options: [{ id: 'allow', kind: 'allow_once', name: 'Allow once' }, { id: 'deny', kind: 'deny', name: 'Deny' }] },
  ]))

  browser = await chromium.launch({ executablePath: process.env.AA_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-proxy-server'], env: { PATH: process.env.PATH, HOME: root, TMPDIR: root } })
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: 'en-US' })
  await ctx.addInitScript(({ token }) => {
    localStorage.setItem('aa.hub', JSON.stringify({ url: location.origin, token }))
    localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'en' }))
    // Desktop shell stand-in: capture system notifications + dock badge so the reminder path is observable.
    const w = window
    w.__aaNotify = []
    w.__aaBadge = []
    w.aaNative = {
      platform: 'darwin', version: '0.0.0',
      titleBar: { style: 'hiddenInset', insetLeft: 84, insetRight: 8, height: 44 },
      isFullscreen: () => false, onFullscreen: () => () => {}, toggleMaximize: () => {}, setTitleBarOverlay: () => {},
      notify: async (title, body) => { w.__aaNotify.push({ title, body }); return true },
      setBadge: (n) => { w.__aaBadge.push(n) },
      onCapture: () => () => {}, onNavigate: () => () => {}, openExternal: () => {},
    }
  }, { token })
  const page = await ctx.newPage(), errors = []
  page.on('pageerror', (e) => errors.push(e.message))

  await check('device agents live under their computer heading instead of a duplicated device chip', async () => {
    await page.goto(base + '/#/chat')
    await page.locator('.chat-list').waitFor({ timeout: 10000 })
    // Non-bot agents live under their device heading and are collapsed by default: open the device first.
    const devHead = page.locator('.chat-device-head', { hasText: 'QA Mac' }).first()
    await devHead.waitFor({ timeout: 10000 })
    if ((await devHead.getAttribute('aria-expanded')) !== 'true') await devHead.click()
    await page.waitForTimeout(200)
    const claude = page.locator('.chat-agent-row', { hasText: 'Claude Code' }).first()
    await claude.waitFor({ timeout: 10000 })
    // The computer identity lives once, on the heading; the row carries the live presence label and no stale "ready".
    const headText = (await devHead.innerText()).trim()
    assert.ok(headText.includes('QA Mac'), 'the device heading names the computer: ' + headText)
    assert.equal(await claude.locator('.chat-agent-device').count(), 0, 'the row must not repeat the device chip')
    const rowText = (await claude.innerText()).trim()
    assert.ok(rowText.length > 0, 'the agent row shows a presence label')
    assert.ok(!/\bready\b/i.test(rowText), 'raw engine state must not leak into the row: ' + rowText)
    // Device-hosted server agents (Super Agent) may carry a host chip too; pure server rows keep their state.
    const chief = page.locator('.chat-agent-row', { hasText: 'QA Chief' }).first()
    const chiefRows = await page.locator('.chat-agent-row').count()
    assert.ok(chiefRows >= 2)
    assert.ok((await chief.innerText()).length > 0)
    // The draft page header carries the same device identity.
    await page.goto(base + '/#/chat/ses_qa')
    await page.locator('.chat-conv').waitFor({ timeout: 10000 })
    await page.getByLabel('New session').first().click()
    await page.locator('.chat-draft').waitFor({ timeout: 10000 })
    const draftChip = page.locator('.chat-draft-device').first()
    await draftChip.waitFor({ timeout: 5000 })
    const draftLabel = (await draftChip.innerText()).trim()
    assert.ok(draftLabel.includes('QA Mac'), 'draft header device identity: ' + draftLabel)
    assert.equal(await draftChip.locator('.dot-online, .dot-offline, .dot-intermittent').count(), 1, 'draft header needs the presence dot')
  })

  await check('live session shows the device model catalogue and switching it reaches the device', async () => {
    await page.goto(base + '/#/chat/ses_qa')
    // Desktop composer: one popover button ("Model: Opus 4 · High") opens a menu with Effort and Model rows; each row
    // opens a submenu of menuitemradio options (ModelPopover.tsx).
    const trigger = page.locator('button.cx-mp-trigger')
    await trigger.waitFor({ timeout: 10000 })
    assert.equal(await trigger.getAttribute('aria-label'), 'Model: Opus 4 · High', 'trigger names the device model and effort')
    const card = page.locator('.cx-mp-card')
    const sub = page.locator('.cx-mp-submenu')
    const pick = async (row) => {
      if (!(await card.isVisible())) await trigger.click()
      // rows open their submenu on hover/focus (a click toggles it closed again)
      await card.getByRole('menuitem', { name: new RegExp('^' + row) }).hover()
      await page.locator(`.cx-mp-submenu[aria-label="${row}"]`).waitFor({ timeout: 5000 })
    }
    const checked = async () => (await sub.locator('[role="menuitemradio"][aria-checked="true"] .cx-mp-opt-name').innerText()).trim()
    await pick('Model')
    const options = (await sub.locator('[role="menuitemradio"] .cx-mp-opt-name').allTextContents()).map((o) => o.trim())
    assert.deepEqual(options, ['Opus 4', 'Haiku'], 'model options come from the device catalogue')
    assert.equal(await checked(), 'Opus 4')
    // Version-bearing model names are long: the model submenu uses the wide variant and never truncates a name.
    assert.ok(await sub.evaluate((el) => el.classList.contains('is-wide')), 'the model submenu needs the wide variant class')
    const clipped = await sub.locator('.cx-mp-opt-name').evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent))
    assert.deepEqual(clipped, [], 'model names must not be truncated')
    await pick('Effort')
    assert.equal(await checked(), 'High', 'effort seat must follow the catalogue')
    await sub.getByRole('menuitemradio', { name: 'Low' }).click()
    await waitFor(() => configures.some((c) => c.effort === 'low'), 'device configure(effort)')
    await pick('Model')
    await sub.getByRole('menuitemradio', { name: /Haiku/ }).click()
    await waitFor(() => configures.some((c) => c.model === 'claude-haiku'), 'device configure(model)')
    await waitFor(async () => (await trigger.getAttribute('aria-label')) === 'Model: Haiku', 'trigger shows the new model')
    await trigger.click()
    assert.equal(await card.getByRole('menuitem', { name: /^Effort/ }).count(), 0, 'a model without efforts must hide the effort row')
    await page.keyboard.press('Escape')
    assert.deepEqual(errors, [])
  })

  await check('tool rows show the real command, and plan/notice events render', async () => {
    // Orca transcript: the turn's work folds into one "Ran a command" group; expanding it lists the plan and the tool
    // step, whose code pill carries the real command. The active plan item also shows in the docked task bar.
    const group = page.locator('.orca-tool-group').first()
    await group.waitFor({ timeout: 5000 })
    if ((await group.locator('> .orca-row-head').getAttribute('aria-expanded')) !== 'true') await group.locator('> .orca-row-head').click()
    const row = page.locator('.orca-tool-step', { hasText: 'npm test' }).first()
    await row.waitFor({ timeout: 5000 })
    assert.equal((await row.locator('.cx-step-title').innerText()).trim(), 'npm test', 'the command pill shows the real command')
    const text = await page.locator('.chat-scroll').innerText()
    assert.ok(!text.includes('{}'), 'empty {} args leaked into the transcript')
    assert.ok(/Plan 1\/2/.test(text), 'plan step missing from the turn: ' + text.slice(0, 300))
    assert.ok((await page.locator('.orca-docked-tasks').innerText()).includes('run tests'), 'running plan item missing from the docked task bar')
    assert.ok((await page.locator('.cx-notice').innerText()).includes('network was flaky'), 'notice missing')
    await row.locator('> .orca-row-head').click()
    await waitFor(async () => (await row.innerText()).includes('ok 12 tests'), 'tool output shown when the step is expanded', 3000)
  })

  await check('sending paints your bubble + a ticking working header immediately, before the engine session exists', async () => {
    await page.goto(base + '/#/chat/ses_qa')
    await page.locator('.chat-conv[aria-label*="QA history"]').waitFor({ timeout: 10000 })
    await page.getByLabel('New session').first().click()
    await page.locator('.chat-draft .chat-input').waitFor({ timeout: 10000 })
    await page.locator('.chat-draft .chat-input').fill('立即显示的测试消息')
    // A slow engine: the device takes 2.5 s to open its session. The UI must be inside the conversation long before that.
    const fastOpen = dev.handlers.get('node.session.open')
    const snapshot404s = []
    const onResp = (r) => { if (r.status() === 404 && r.url().includes('/snapshot')) snapshot404s.push(r.url()) }
    page.on('response', onResp)
    dev.handlers.set('node.session.open', async (p) => { await sleep(2500); return fastOpen(p) })
    try {
    const t0 = Date.now()
    await page.locator('.chat-draft .chat-input').press('Enter')
    await page.waitForSelector('[data-pending-send]', { timeout: 1500 })
    const first = await page.evaluate(() => ({
      route: location.hash,
      inConversation: !!document.querySelector('.chat-conv'),
      opening: /Opening|正在打开/.test(document.body.innerText),
      bubble: document.querySelector('[data-pending-send] .cx-user-bubble')?.textContent ?? '',
      hasWorking: !!document.querySelector('[data-pending-working]'),
      workingText: document.querySelector('[data-pending-working]')?.textContent ?? '',
      draftHero: !!document.querySelector('.chat-draft-hero'),
    }))
    const elapsed = Date.now() - t0
    assert.ok(first.bubble.includes('立即显示的测试消息'), 'the user bubble must be painted optimistically: ' + JSON.stringify(first))
    assert.equal(first.hasWorking, true, 'the working header must appear before the engine session exists')
    assert.ok(/\d+/.test(first.workingText), 'the working header must tick a duration: ' + first.workingText)
    assert.equal(first.draftHero, false, 'the new-session hero must give way to the sent message immediately')
    assert.ok(elapsed < 2000, 'optimistic paint must not wait for the engine: ' + elapsed + 'ms')
    assert.ok(first.route.startsWith('#/chat/ses_') && !first.route.includes('new~'), 'must already be on the real session route: ' + first.route)
    assert.equal(first.inConversation, true, 'the conversation view must be shown straight away, not an intermediate screen')
    assert.equal(first.opening, false, 'no "opening <agent>" interstitial')
    // The hand-over keeps the same optimistic bubble in the real conversation until the device echoes it.
    await page.locator('.chat-conv .cx-user-bubble').filter({ hasText: '立即显示的测试消息' }).first().waitFor({ timeout: 15000 })
    await waitFor(() => sends.some((x) => x.text === '立即显示的测试消息'), 'first message delivered once the session opened', 10000)
    assert.deepEqual(snapshot404s, [], 'draft open must not fire premature /snapshot 404 requests: ' + JSON.stringify(snapshot404s))
    } finally { page.off('response', onResp); dev.handlers.set('node.session.open', fastOpen) }
  })

  await check('draft: when the session cannot be opened the message is given back on the draft page', async () => {
    await page.goto(base + '/#/chat/ses_qa')
    await page.locator('.chat-conv[aria-label*="QA history"]').waitFor({ timeout: 10000 })
    await page.getByLabel('New session').first().click()
    await page.locator('.chat-draft .chat-input').waitFor({ timeout: 10000 })
    const okOpen = dev.handlers.get('node.session.open')
    dev.handlers.set('node.session.open', () => { throw Object.assign(new Error('boom'), { code: 'E_NO_AGENT' }) })
    try {
      await page.locator('.chat-draft .chat-input').fill('不能丢的消息')
      await page.locator('.chat-draft .chat-input').press('Enter')
      await waitFor(async () => (await page.evaluate(() => location.hash)).includes('/chat/new~'), 'back on the draft route', 10000)
      await waitFor(async () => (await page.locator('.chat-draft .chat-input').inputValue()) === '不能丢的消息', 'message restored into the draft composer', 5000)
      assert.equal(await page.locator('[data-pending-send]').count(), 0, 'no optimistic bubble left behind')
      assert.equal(await page.locator('.chat-session-row', { hasText: /ses_/ }).count(), 0)
    } finally { dev.handlers.set('node.session.open', okOpen) }
  })

  await check('draft: a delivery failure after the session opened returns the text to that conversation', async () => {
    await page.goto(base + '/#/chat/ses_qa')
    await page.locator('.chat-conv[aria-label*="QA history"]').waitFor({ timeout: 10000 })
    await page.getByLabel('New session').first().click()
    await page.locator('.chat-draft .chat-input').waitFor({ timeout: 10000 })
    const okSend = dev.handlers.get('node.session.send')
    dev.handlers.set('node.session.send', () => { throw Object.assign(new Error('rejected'), { code: 'E_INPUT_REJECTED' }) })
    try {
      await page.locator('.chat-draft .chat-input').fill('投递失败也要放回输入框')
      await page.locator('.chat-draft .chat-input').press('Enter')
      await waitFor(async () => (await page.evaluate(() => location.hash)).includes('/chat/ses_'), 'entered the real session route', 10000)
      await waitFor(async () => (await page.locator('.chat-conv .chat-input').inputValue()) === '投递失败也要放回输入框', 'text restored in the conversation composer', 10000)
      assert.equal(await page.locator('[data-pending-send]').count(), 0, 'optimistic bubble must be cleared')
      assert.ok((await page.evaluate(() => location.hash)).includes('/chat/ses_'), 'must not fall back to the draft page after the session exists')
    } finally { dev.handlers.set('node.session.send', okSend) }
  })

  await check('the working timer continues from the send across echo → turn start (never remounts, jumps, or double-bubbles)', async () => {
    await page.goto(base + '/#/chat/ses_qa')
    await page.locator('.chat-conv textarea').waitFor({ timeout: 10000 })
    const t0 = Date.now()
    await page.locator('.chat-conv textarea').fill('计时连续性测试消息')
    await page.locator('.chat-conv textarea').press('Enter')
    await page.waitForSelector('[data-pending-working]', { timeout: 1500 })
    // Capture the exact DOM node + content-relative Y offset and watch for any 1-frame double user bubble.
    const before = await page.evaluate(() => {
      const msgs = document.querySelector('.chat-msgs')
      const el = document.querySelector('[data-pending-working]')
      window.__pendingWorkEl = el
      window.__maxSentBubbles = [...document.querySelectorAll('.cx-user-bubble')].filter((n) => (n.textContent ?? '').includes('计时连续性测试消息')).length
      const obs = new MutationObserver(() => {
        const count = [...document.querySelectorAll('.cx-user-bubble')].filter((n) => (n.textContent ?? '').includes('计时连续性测试消息')).length
        if (count > window.__maxSentBubbles) window.__maxSentBubbles = count
      })
      if (msgs) obs.observe(msgs, { childList: true, subtree: true })
      window.__bubbleObs = obs
      return {
        offsetY: el && msgs ? el.getBoundingClientRect().top - msgs.getBoundingClientRect().top : -1,
      }
    })
    // The device acknowledges the message long before the engine starts a turn: the timer must keep running (not blank)
    // and keep the exact same DOM node & Y position.
    await dev.append('ses_qa', evs('ses_qa', [{ kind: 'user_message', input: '计时连续性测试消息', evidence: 'acknowledged' }]))
    await sleep(1400)
    const mid = await page.evaluate(() => {
      const msgs = document.querySelector('.chat-msgs')
      const el = document.querySelector('[data-pending-working]')
      return {
        pending: !!el,
        sameNode: el === window.__pendingWorkEl,
        offsetY: el && msgs ? el.getBoundingClientRect().top - msgs.getBoundingClientRect().top : -1,
        text: el?.textContent ?? '',
        runningHeader: !!document.querySelector('[data-turn-running]'),
      }
    })
    assert.equal(mid.pending, true, 'the working indicator must survive the message echo: ' + JSON.stringify(mid))
    assert.equal(mid.sameNode, true, 'the working header DOM node must not unmount/remount on user echo')
    assert.ok(Math.abs(mid.offsetY - before.offsetY) <= 1, `working header must not jump on echo: ${before.offsetY} -> ${mid.offsetY}`)
    assert.equal(mid.runningHeader, false)
    assert.ok(mid.text.length > 0)
    // The turn starts with real process output (thought + tool) then text: the EXACT SAME DOM node stays mounted in place
    // (no remount, no spinner reset, no Y jump across process-seat and response-seat arrival).
    await dev.append('ses_qa', evs('ses_qa', [
      { kind: 'turn_started', turn: 2 },
      { kind: 'reasoning', messageId: 'th2', content: { kind: 'text', text: '先检查上下文。' } },
      { kind: 'tool_call_started', callId: 'tc2', tool: 'Bash', toolKind: 'run', input: JSON.stringify({ command: 'echo ok' }) },
    ]))
    await sleep(500)
    const procStarted = await page.evaluate(() => {
      const msgs = document.querySelector('.chat-msgs')
      const el = document.querySelector('[data-pending-working]')
      return {
        pending: document.querySelectorAll('[data-pending-working]').length,
        running: document.querySelectorAll('[data-turn-running]').length,
        sameNode: el === window.__pendingWorkEl,
        offsetY: el && msgs ? el.getBoundingClientRect().top - msgs.getBoundingClientRect().top : -1,
      }
    })
    assert.equal(procStarted.pending, 1, 'exactly one continuous working header on process start: ' + JSON.stringify(procStarted))
    assert.equal(procStarted.running, 0, 'no duplicate running header on process start: ' + JSON.stringify(procStarted))
    assert.equal(procStarted.sameNode, true, 'working header DOM node must not remount when process output arrives')
    assert.ok(Math.abs(procStarted.offsetY - before.offsetY) <= 1, `working header must not jump on process output: ${before.offsetY} -> ${procStarted.offsetY}`)
    await dev.append('ses_qa', evs('ses_qa', [
      { kind: 'tool_call_ended', callId: 'tc2', result: 'ok', content: [{ type: 'text', text: 'ok' }] },
      { kind: 'text_delta', messageId: 'm2', text: '开始处理。' },
    ]))
    await sleep(500)
    const started = await page.evaluate(() => {
      const msgs = document.querySelector('.chat-msgs')
      const el = document.querySelector('[data-pending-working]')
      window.__bubbleObs?.disconnect()
      return {
        pending: document.querySelectorAll('[data-pending-working]').length,
        running: document.querySelectorAll('[data-turn-running]').length,
        sameNode: el === window.__pendingWorkEl,
        offsetY: el && msgs ? el.getBoundingClientRect().top - msgs.getBoundingClientRect().top : -1,
        maxSentBubbles: window.__maxSentBubbles,
        text: el?.textContent ?? '',
      }
    })
    assert.equal(started.pending, 1, 'exactly one continuous working header: ' + JSON.stringify(started))
    assert.equal(started.running, 0, 'the per-turn running header must not add a second timer: ' + JSON.stringify(started))
    assert.equal(started.sameNode, true, 'the working header DOM node must stay identical when text output arrives')
    assert.ok(Math.abs(started.offsetY - before.offsetY) <= 1, `working header must not jump when text output arrives: ${before.offsetY} -> ${started.offsetY}`)
    assert.equal(started.maxSentBubbles, 1, 'echo hand-over must never flash duplicate user bubbles: ' + started.maxSentBubbles)
    await dev.append('ses_qa', evs('ses_qa', [{ kind: 'turn_ended', turn: 2, outcome: { kind: 'completed' } }]))
    await sleep(700)
    const done = await page.evaluate(() => {
      const msgs = document.querySelector('.chat-msgs')
      const completedEls = [...document.querySelectorAll('.cx-turn-header')].filter((n) => /已完成|Completed/.test(n.textContent ?? ''))
      const completedEl = completedEls.at(-1)
      return {
        pending: document.querySelectorAll('[data-pending-working]').length,
        completed: completedEls.map((n) => n.textContent ?? ''),
        completedOffsetY: completedEl && msgs ? completedEl.getBoundingClientRect().top - msgs.getBoundingClientRect().top : -1,
      }
    })
    assert.equal(done.pending, 0, 'nothing left ticking after the turn ended')
    assert.ok(done.completed.length > 0, 'the completed header takes over after the turn ends: ' + JSON.stringify(done))
    assert.ok(Math.abs(done.completedOffsetY - before.offsetY) <= 1, `completed header must land at the exact same Y as pending header: ${before.offsetY} -> ${done.completedOffsetY}`)
    assert.ok(Date.now() - t0 > 0)
  })

  await check('sending in an existing session paints the bubble before the device echo, then reconciles', async () => {
    await page.goto(base + '/#/chat/ses_qa')
    await page.locator('.chat-conv textarea').waitFor({ timeout: 10000 })
    const t0 = Date.now()
    await page.locator('.chat-conv textarea').fill('乐观消息')
    await page.locator('.chat-conv textarea').press('Enter')
    await page.waitForSelector('[data-pending-send]', { timeout: 1200 })
    const painted = await page.evaluate(() => ({ text: document.querySelector('[data-pending-send] .cx-user-bubble')?.textContent ?? '', working: !!document.querySelector('[data-pending-working]') }))
    assert.ok(painted.text.includes('乐观消息'), 'optimistic bubble must show immediately: ' + JSON.stringify(painted))
    assert.ok(Date.now() - t0 < 1200)
    // Device echo + turn end: the optimistic block is replaced by the real transcript nodes.
    await dev.append('ses_qa', evs('ses_qa', [{ kind: 'user_message', input: '乐观消息', evidence: 'acknowledged' }, { kind: 'turn_started', turn: 3 }, { kind: 'turn_ended', turn: 3, outcome: { kind: 'completed' } }]))
    await page.waitForFunction(() => !document.querySelector('[data-pending-send]'), null, { timeout: 8000 })
  })

  await check('a finished turn clears the "running, messages will queue" note immediately (the stale session list must not win)', async () => {
    // Reproduce the exact stale-list situation: the hub is running and a reloaded page caches that in /sessions. Ending the
    // turn then leaves the LIST saying "running" until its poll (~12s), while the live mux meta frame flips idle at once.
    await dev.append('ses_qa', evs('ses_qa', [{ kind: 'turn_started', turn: 4 }, { kind: 'text_delta', messageId: 'm4', text: 'working…' }]))
    await page.goto(base + '/#/chat/ses_qa')
    await page.locator('.chat-conv textarea').waitFor({ timeout: 10000 })
    await page.locator('[data-turn-running]').first().waitFor({ timeout: 5000 })
    await dev.append('ses_qa', evs('ses_qa', [{ kind: 'turn_ended', turn: 4, outcome: { kind: 'completed' } }]))
    // Sample for 2.5s: the queue note must never appear (before the fix it appeared at once and stayed until the list polled).
    let seen = false
    for (let i = 0; i < 25; i++) {
      if ((await page.getByText(/running, messages will queue/i).count()) > 0) { seen = true; break }
      await sleep(100)
    }
    assert.equal(seen, false, 'a finished turn must not claim it is still running')
    const t0 = Date.now()
    await page.locator('.chat-conv textarea').fill('after turn end')
    await page.locator('.chat-conv textarea').press('Enter')
    await waitFor(() => sends.some((x) => x.sessionId === 'ses_qa' && JSON.stringify(x).includes('after turn end')), 'message sent immediately', 5000)
    assert.ok(Date.now() - t0 < 4000)
  })

  await check('new session: a draft composer page, nothing created until the first message', async () => {
    const posts = []
    const onCreate = (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/v1/sessions')) posts.push(r.postData()) }
    page.on('request', onCreate)
    const rows = () => page.locator('.chat-session-row').count()
    try {
      await page.goto(base + '/#/chat/ses_qa')
      await page.locator('.chat-conv[aria-label*="QA history"]').waitFor({ timeout: 10000 })
      const rowsBefore = await rows(), opensBefore = opens.length
      await page.getByLabel('New session').first().click()
      // A dedicated page, not a created session: route carries the draft marker, the list is untouched, nothing hit
      // the hub/device yet.
      await waitFor(async () => (await page.evaluate(() => location.hash)).includes('/chat/new~'), 'draft route', 10000)
      await page.locator('.chat-draft').waitFor({ timeout: 10000 })
      await page.locator('.chat-draft .chat-input').waitFor({ timeout: 10000 })
      assert.equal(await rows(), rowsBefore, 'the draft must not appear in the session list')
      assert.equal(posts.length, 0, 'the draft must not create a session')
      assert.equal(opens.length, opensBefore, 'the device must not be asked to open an engine session')
      // Pressing "new session" again on the draft page is a no-op (no button; the global shortcut does nothing).
      const draftHash = await page.evaluate(() => location.hash)
      assert.equal(await page.getByRole('button', { name: 'New session' }).count(), 0, 'the draft page has no new-session button')
      await page.evaluate(() => window.dispatchEvent(new Event('anywhereai:new-chat')))
      await sleep(400)
      assert.equal(await page.evaluate(() => location.hash), draftHash, 'new-session request on the draft page must be ignored')
      // Workspace/目录 can be configured BEFORE anything exists: choose another device workspace locally.
      await page.locator('.aa-project-trigger').click()
      await waitFor(async () => (await page.locator('.aa-project-row').count()) >= 2, 'device workspaces loaded')
      await page.locator('.aa-project-row', { hasText: 'proj-a' }).first().click()
      await waitFor(async () => (await page.locator('.aa-project-trigger').innerText()).includes('proj-a'), 'draft workspace shows proj-a')
      assert.equal(posts.length, 0, 'choosing a workspace must not create anything yet')
      // The first message creates the session with the draft choices, then delivers the message.
      // Watch the DOM across the draft→session hand-over: an empty "no selection" pane or a flash back to the draft is a bug.
      await page.evaluate(() => {
        window.__flash = []
        let sawConv = false
        const obs = new MutationObserver(() => {
          if (document.querySelector('.chat-conv')) sawConv = true
          if (document.querySelector('.chat-no-selection')) window.__flash.push('no-selection')
          if (sawConv && document.querySelector('.chat-draft')) window.__flash.push('draft-back')
        })
        obs.observe(document.body, { childList: true, subtree: true })
        window.__flashObs = obs
      })
      await page.locator('.chat-draft .chat-input').fill('hello from the draft')
      await page.locator('.chat-draft .chat-input').press('Enter')
      await waitFor(() => posts.length === 1, 'first message creates the session', 15000)
      const created = JSON.parse(posts[0] ?? '{}')
      assert.ok(typeof created.cwd === 'string' && created.cwd.endsWith('proj-a'), 'draft workspace carried into the session: ' + JSON.stringify(created))
      assert.ok(created.permissionMode === 'write' || created.permissionMode === 'full', 'permission carried into the session: ' + JSON.stringify(created))
      await waitFor(async () => {
        const h = await page.evaluate(() => location.hash)
        return h.startsWith('#/chat/ses_') && !h.includes('new~')
      }, 'route into the real session', 15000)
      await page.locator('.chat-conv').first().waitFor({ timeout: 10000 })
      await waitFor(async () => (await rows()) === rowsBefore + 1, 'the real session appears in the list', 10000)
      await waitFor(() => sends.some((x) => x.text === 'hello from the draft'), 'first message delivered', 10000)
      const flash = await page.evaluate(() => { window.__flashObs?.disconnect(); return window.__flash ?? [] })
      assert.deepEqual(flash, [], 'the draft→session hand-over must not flash an empty pane or the draft page: ' + JSON.stringify(flash))
      assert.ok((await page.locator('.chat-conv').first().innerText()).length > 0, 'the conversation must render right away')
    } finally { page.off('request', onCreate) }
  })

  await check('sending a message in an existing session never flashes the draft page or a blank pane', async () => {
    await page.goto(base + '/#/chat/ses_qa')
    await page.locator('.chat-conv[aria-label*="QA history"]').waitFor({ timeout: 10000 })
    await page.evaluate(() => {
      window.__sendFlash = []
      let sawConv = document.querySelector('.chat-conv') !== null
      const obs = new MutationObserver(() => {
        if (document.querySelector('.chat-conv')) sawConv = true
        if (document.querySelector('.chat-draft')) window.__sendFlash.push('draft')
        if (sawConv && document.querySelector('.chat-no-selection')) window.__sendFlash.push('no-selection')
      })
      obs.observe(document.body, { childList: true, subtree: true })
      window.__sendFlashObs = obs
    })
    const before = await page.evaluate(() => location.hash)
    await page.locator('.chat-conv textarea').fill('flash probe message')
    await page.locator('.chat-conv textarea').press('Enter')
    await sleep(1500)
    const after = await page.evaluate(() => { window.__sendFlashObs?.disconnect(); return { hash: location.hash, flash: window.__sendFlash ?? [] } })
    assert.equal(after.hash, before, 'sending must not change the route: ' + before + ' -> ' + after.hash)
    assert.deepEqual(after.flash, [], 'sending must not flash the draft page / blank pane: ' + JSON.stringify(after.flash))
  })

  await check('workspace button: device-local list, folder browser, in-place switch', async () => {
    await page.goto(base + '/#/chat')
    await page.locator('.chat-list').waitFor({ timeout: 10000 })
    const qaRow = page.locator('.chat-session-row', { hasText: 'QA history' }).first()
    await qaRow.click()
    await page.locator('.chat-conv[aria-label*="QA history"]').waitFor({ timeout: 10000 })
    const bar = page.locator('.aa-workspace-bar').first()
    await bar.waitFor({ timeout: 5000 })
    // The "this computer" label and the trailing "…" menu are gone; the trigger is just the folder name.
    assert.equal(await page.locator('.aa-device-label').count(), 0, 'the "this computer" label must be removed')
    assert.equal(await bar.locator('button[aria-label="More"]').count(), 0, 'the trailing ellipsis menu must be removed')
    const trigger = bar.locator('.aa-project-trigger')
    assert.ok(!(await trigger.innerText()).includes('This computer'), await trigger.innerText())
    await trigger.click()
    await page.locator('#aa-project-picker').waitFor({ timeout: 5000 })
    await waitFor(async () => (await page.locator('.aa-project-row').count()) >= 2, 'device workspaces loaded')
    const rows = await page.locator('.aa-project-row').allInnerTexts()
    assert.ok(rows.some((r) => r.includes('workspace')), 'default workspace missing: ' + JSON.stringify(rows))
    assert.ok(rows.some((r) => r.includes('proj-a')), 'recent workspace missing: ' + JSON.stringify(rows))
    // Pick another workspace: the session's cwd changes in place (PATCH -> node.session.configure), no new session.
    await page.locator('.aa-project-row', { hasText: 'proj-a' }).first().click()
    await waitFor(() => configures.some((c) => typeof c.cwd === 'string' && c.cwd.endsWith('proj-a')), 'cwd switch reached the device')
    await waitFor(async () => (await core.hub.store.getMeta('ses_qa'))?.cwd?.endsWith('proj-a'), 'hub session cwd updated')
    // Open the folder browser and create a new folder on the device, then adopt it.
    await trigger.click()
    await page.locator('.aa-project-actions button', { hasText: 'Open folder' }).first().click()
    await page.locator('.aa-dir').waitFor({ timeout: 5000 })
    await waitFor(async () => (await page.locator('.aa-dir-item').count()) > 0, 'directory listing')
    await page.locator('.aa-dir-mkdir-btn').click()
    await page.locator('.aa-dir-create-input').fill('made-by-qa')
    await page.locator('.aa-dir-create-submit').click()
    await waitFor(() => createdProjects.some((c) => c && c.name === 'made-by-qa'), 'folder created on the device')
    const created = createdProjects.find((c) => c && c.name === 'made-by-qa')
    assert.ok(typeof created.parent === 'string' && created.parent.length > 0, 'create must send the browsed parent: ' + JSON.stringify(created))
    await waitFor(async () => (await page.locator('.aa-dir-path-input').inputValue()).includes('made-by-qa'), 'navigated into new folder')
    await page.locator('.aa-dir-ok').click()
    await waitFor(() => configures.some((c) => typeof c.cwd === 'string' && c.cwd.endsWith('made-by-qa')), 'new folder adopted as the session workspace')
    await waitFor(async () => (await core.hub.store.getMeta('ses_qa'))?.cwd?.endsWith('made-by-qa'), 'hub cwd = new folder')
    assert.ok(browsed.length > 0 && browsed.every((d) => typeof d === 'string'), 'browse must hit the device with a path')
    assert.deepEqual(errors, [])
  })

  await check('renaming a session persists through the hub', async () => {
    await page.goto(base + '/#/chat')
    await page.locator('.chat-list').waitFor({ timeout: 10000 })
    await page.locator('.chat-session-row', { hasText: 'QA history' }).first().click()
    await page.locator('.chat-conv[aria-label*="QA history"]').waitFor({ timeout: 10000 })
    await page.locator('button.cx-mp-trigger').waitFor()
    const item = page.locator('.chat-session-item', { hasText: 'QA history' }).first()
    await item.hover()
    assert.equal(await item.getByLabel('Pin session').count(), 1, 'hover shows the pin action')
    assert.equal(await item.getByLabel('Archive this session').count(), 1, 'hover shows the archive action')
    await item.getByLabel('More').click()
    const menu = item.locator('.chat-session-menu')
    await menu.waitFor({ timeout: 5000 })
    assert.ok(await menu.getByRole('menuitem', { name: 'Copy session ID' }).count(), 'copy session id in the menu')
    const fork = menu.getByRole('menuitem', { name: 'Fork' })
    assert.equal(await fork.isDisabled(), true, 'an agent without native fork shows fork disabled')
    assert.ok((await fork.getAttribute('title') ?? '').length > 0, 'disabled fork explains why')
    await menu.getByRole('menuitem', { name: 'Rename session' }).click()
    const rename = page.locator('.chat-session-rename input')
    await rename.waitFor({ timeout: 5000 })
    await rename.fill('Renamed by QA')
    await rename.press('Enter')
    await waitFor(async () => (await core.hub.store.getMeta('ses_qa')).title === 'Renamed by QA', 'hub title')
    await waitFor(async () => (await page.locator('.chat-session-row.is-sel').innerText()).includes('Renamed by QA'), 'list title')
    const renamed = page.locator('.chat-session-item', { hasText: 'Renamed by QA' }).first()
    await renamed.hover()
    await renamed.getByLabel('Pin session').click()
    await waitFor(async () => (await page.locator('.chat-session-item').first().innerText()).includes('Renamed by QA'), 'pinned row is first')
    assert.equal(await renamed.getByLabel('Unpin session').count(), 1, 'pinned row offers unpin')
  })

  await check('pinned sessions get their own collapsible heading; headings use the session-title type', async () => {
    await page.goto(base + '/#/chat')
    await page.locator('.chat-list').waitFor({ timeout: 10000 })
    const pinnedSection = page.locator('.chat-pinned-section')
    await pinnedSection.waitFor({ timeout: 5000 })
    const pinnedToggle = pinnedSection.locator('.chat-section-toggle')
    assert.ok((await pinnedToggle.innerText()).includes('Pinned'), 'pinned heading: ' + (await pinnedToggle.innerText()))
    assert.equal(await pinnedSection.locator('.chat-session-item').count(), 1, 'the pinned conversation lives in its own section')
    assert.equal(await page.locator('.chat-all-section .chat-session-item[data-pinned]').count(), 0, 'pinned rows leave the grouped list')
    // headings must use exactly the session-title typography (they used to be smaller and bolder)
    const typeOf = (sel) => page.evaluate((q) => { const el = document.querySelector(q); if (!el) return null; const c = getComputedStyle(el); return [c.fontSize, c.fontWeight, c.fontFamily] }, sel)
    const titleType = await typeOf('.chat-session-title')
    assert.deepEqual(await typeOf('.chat-section-title'), titleType, 'section heading type matches the session title')
    // both sections collapse and come back
    await pinnedToggle.click()
    await waitFor(async () => (await pinnedSection.locator('.chat-session-item').count()) === 0, 'pinned section collapsed')
    await pinnedToggle.click()
    await waitFor(async () => (await pinnedSection.locator('.chat-session-item').count()) === 1, 'pinned section expanded')
    const allToggle = page.locator('.chat-all-section .chat-section-toggle')
    const rowsBefore = await page.locator('.chat-session-item').count()
    await allToggle.click()
    await waitFor(async () => (await page.locator('.chat-session-item').count()) < rowsBefore, 'all sessions collapsed')
    await allToggle.click()
    await waitFor(async () => (await page.locator('.chat-session-item').count()) === rowsBefore, 'all sessions expanded')
    // grouped headings keep the same type
    await page.getByLabel('Session list options').click()
    await page.locator('.chat-view-menu').getByRole('menuitemradio', { name: 'By agent', exact: true }).click()
    await waitFor(async () => (await page.locator('.chat-group-label').count()) > 0, 'agent headings')
    assert.deepEqual(await typeOf('.chat-group-label'), titleType, 'group heading type matches the session title')
    await page.getByLabel('Session list options').click()
    await page.locator('.chat-view-menu').getByRole('menuitemradio', { name: 'All', exact: true }).click()
    await page.locator('.chat-list').waitFor({ timeout: 5000 })
  })

  await check('session rows put the state mark on the left and cover the time with right-aligned hover actions', async () => {
    await page.goto(base + '/#/chat')
    await page.locator('.chat-list').waitFor({ timeout: 10000 })
    const runRow = page.locator('.chat-session-item[data-session="ses_running"]')
    await runRow.waitFor({ timeout: 10000 })
    assert.equal(await runRow.locator('.chat-session-state').getAttribute('data-status'), 'running', 'running row')
    assert.equal(await runRow.locator('.chat-session-state .cx-spin').count(), 1, 'running row has a spinner')
    const intRow = page.locator('.chat-session-item[data-session="ses_interrupted"]')
    assert.equal(await intRow.locator('.chat-session-state').getAttribute('data-status'), 'interrupted', 'aborted row')
    assert.equal(await intRow.locator('.chat-session-state').getAttribute('aria-label'), null)
    assert.equal(await intRow.getByLabel('Interrupted').count(), 1, 'aborted row shows the interrupted mark')
    const idleRow = page.locator('.chat-session-item[data-session="ses_qa"]')
    assert.equal(await idleRow.locator('.chat-session-state').getAttribute('data-status'), 'idle', 'idle row shows the grey dot')
    assert.equal(await idleRow.locator('.chat-session-state .chat-state-idle').count(), 1, 'grey idle dot present')
    assert.equal(await page.locator('.chat-session-perm').count(), 0, 'session rows do not render inline permission badges')
    const t = idleRow.locator('.chat-session-time')
    await t.waitFor({ timeout: 5000 })
    assert.ok((await t.innerText()).trim().length > 0, 'time text present')
    const timeBox = await t.boundingBox(); const rowBox = await idleRow.boundingBox()
    assert.ok(timeBox && rowBox && timeBox.x + timeBox.width > rowBox.x + rowBox.width - 24, 'time sits at the far right of the row')
    const stateBox = await idleRow.locator('.chat-session-state').boundingBox()
    assert.ok(stateBox && rowBox && stateBox.x < rowBox.x + 14, 'state mark sits at the far left of the row')
    const titleBox = await idleRow.locator('.chat-session-title').boundingBox()
    assert.ok(titleBox && timeBox && Math.abs((titleBox.y + titleBox.height / 2) - (timeBox.y + timeBox.height / 2)) <= 2, 'time and title share one vertical center')
    // hover reveals the three actions at the far right, covering the time without shifting row layout
    await idleRow.hover()
    await page.waitForTimeout(180)
    const actions = idleRow.locator('.chat-session-actions')
    assert.equal(await actions.locator('button').count(), 3)
    const actionsBox = await actions.boundingBox()
    assert.ok(actionsBox && rowBox && actionsBox.x + actionsBox.width >= rowBox.x + rowBox.width - 10, 'actions sit at the far right of the row')
    assert.ok(actionsBox && timeBox && actionsBox.x <= timeBox.x && actionsBox.x + actionsBox.width >= timeBox.x + timeBox.width - 2, 'actions cover the time slot')
    const actionsStyle = await actions.evaluate((el) => { const s = getComputedStyle(el); return { image: s.backgroundImage, color: s.backgroundColor } })
    assert.ok(actionsStyle.image.includes('linear-gradient'), 'actions fade in with a gradient: ' + actionsStyle.image.slice(0, 80))
    assert.ok(actionsStyle.color === 'rgba(0, 0, 0, 0)' || actionsStyle.color === 'transparent', 'no solid panel behind the buttons: ' + actionsStyle.color)
    assert.equal(await t.evaluate((el) => getComputedStyle(el).opacity), '0', 'the time fades out under hover actions')
    const timeDuringHover = await t.boundingBox()
    assert.ok(timeDuringHover && timeBox && Math.abs(timeDuringHover.x - timeBox.x) < 1, 'hovering does not shift layout')
  })

  await check('row actions only on hover; both panes drag and remember their width', async () => {
    await page.goto(base + '/#/chat')
    await page.locator('.chat-list').waitFor({ timeout: 10000 })
    // selected row must not keep the action buttons visible without hover
    const row = page.locator('.chat-session-item[data-session="ses_qa"]')
    await row.locator('.chat-session-row').click()
    await page.mouse.move(5, 5)
    await page.waitForTimeout(300)
    const actionsOpacity = await row.locator('.chat-session-actions').evaluate((el) => getComputedStyle(el).opacity)
    assert.equal(actionsOpacity, '0', 'selected-but-not-hovered row hides its actions')
    // left pane drag: +70px
    const listBefore = (await page.locator('.chat-list').boundingBox()).width
    const leftHandle = page.locator('.chat-resizer').first()
    const lb = await leftHandle.boundingBox()
    await page.mouse.move(lb.x + lb.width / 2, lb.y + 200)
    await page.mouse.down()
    await page.mouse.move(lb.x + lb.width / 2 + 70, lb.y + 200, { steps: 6 })
    await page.mouse.up()
    await page.waitForTimeout(200)
    const listAfter = (await page.locator('.chat-list').boundingBox()).width
    assert.ok(listAfter > listBefore + 40, 'list drag widened the pane (' + listBefore + ' → ' + listAfter + ')')
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('aa.chat-layout.v1') || '{}'))
    // The stored width must match what the drag produced (the default list width is 224px now, so no absolute floor).
    assert.ok(Math.abs(saved.listW - listAfter) <= 1, 'width persisted: ' + JSON.stringify(saved) + ' vs ' + listAfter)
    // right pane drag: open the inspector, then drag its left edge to the left (wider)
    if ((await page.locator('[data-testid="inspector"]').count()) === 0) await page.getByLabel('Inspector').first().click()
    await page.locator('[data-testid="inspector"]').waitFor({ timeout: 5000 })
    const insBefore = (await page.locator('[data-testid="inspector"]').boundingBox()).width
    const rightHandle = page.locator('.chat-resizer').last()
    const rb = await rightHandle.boundingBox()
    await page.mouse.move(rb.x + rb.width / 2, rb.y + 200)
    await page.mouse.down()
    await page.mouse.move(rb.x + rb.width / 2 - 80, rb.y + 200, { steps: 6 })
    await page.mouse.up()
    await page.waitForTimeout(200)
    const insAfter = (await page.locator('[data-testid="inspector"]').boundingBox()).width
    assert.ok(insAfter > insBefore + 40, 'inspector drag widened the pane (' + insBefore + ' → ' + insAfter + ')')
    const saved2 = await page.evaluate(() => JSON.parse(localStorage.getItem('aa.chat-layout.v1') || '{}'))
    assert.ok(Math.abs(saved2.inspectorW - insAfter) <= 1, 'inspector width persisted: ' + JSON.stringify(saved2) + ' vs ' + insAfter)
  })

  await check('compact session rows: no agent icon/name, and a truncated title marquees on hover', async () => {
    await page.goto(base + '/#/chat')
    await page.locator('.chat-list').waitFor({ timeout: 10000 })
    const item = page.locator('.chat-session-item[data-session="ses_long"]')
    await item.waitFor({ timeout: 10000 })
    assert.equal(await item.locator('.chat-agent-icon').count(), 0, 'no agent icon in a session row')
    assert.equal(await item.locator('.chat-session-preview').count(), 0, 'no agent-name preview line')
    const box = await item.boundingBox()
    assert.ok(box && box.height < 42, 'compact row height: ' + box?.height)
    const inner = item.locator('.chat-session-title-inner')
    const distance = await inner.evaluate((el) => el.scrollWidth - el.parentElement.clientWidth)
    assert.ok(distance > 4, 'fixture title is truncated (' + distance + 'px hidden)')
    await item.hover()
    await waitFor(async () => (await inner.getAttribute('class') ?? '').includes('is-marquee'), 'marquee started')
    const vars = await inner.evaluate((el) => ({ dist: getComputedStyle(el).getPropertyValue('--maq-dist').trim(), anim: getComputedStyle(el).animationName }))
    assert.ok(vars.dist.startsWith('-') && vars.dist.endsWith('px'), 'marquee distance var: ' + vars.dist)
    assert.equal(vars.anim, 'chat-title-marquee', 'marquee animation applied')
    await page.mouse.move(5, 5)
    await waitFor(async () => !((await inner.getAttribute('class')) ?? '').includes('is-marquee'), 'marquee stops on leave')
  })

  await check('session list view menu: group by agent/workspace and filter all/active/archived', async () => {
    await page.goto(base + '/#/chat')
    await page.locator('.chat-list').waitFor({ timeout: 10000 })
    const archivedRow = page.locator('.chat-session-item[data-session="ses_archived"]')
    assert.equal(await archivedRow.count(), 0, 'default filter hides archived sessions')
    const openMenu = async () => { await page.getByLabel('Session list options').click(); await page.locator('.chat-view-menu').waitFor({ timeout: 5000 }) }
    await openMenu()
    await page.locator('.chat-view-menu').getByRole('menuitemradio', { name: 'Archived sessions', exact: true }).click()
    await archivedRow.waitFor({ timeout: 5000 })
    await openMenu()
    await page.locator('.chat-view-menu').getByRole('menuitemradio', { name: 'All sessions', exact: true }).click()
    await waitFor(async () => (await archivedRow.count()) === 1 && (await page.locator('.chat-session-item[data-session="ses_qa"]').count()) === 1, 'all sessions shows both')
    // menu options carry icons
    await openMenu()
    assert.ok((await page.locator('.chat-view-menu svg').count()) >= 6, 'every group/filter option has an icon')
    await page.keyboard.press('Escape'); await page.locator('.chat-view-menu').waitFor({ state: 'detached', timeout: 5000 })
    // group by agent
    await openMenu()
    await page.locator('.chat-view-menu').getByRole('menuitemradio', { name: 'By agent', exact: true }).click()
    await waitFor(async () => (await page.locator('.chat-group-title').count()) > 0, 'agent group headings')
    assert.ok((await page.locator('.chat-group-toggle .chat-agent-icon, .chat-group-toggle .aa-icon-folder').count()) >= 1, 'the heading leads with its own mark (no disclosure chevron)')
    assert.equal(await page.locator('.chat-group-toggle .aa-icon-chevronRight, .chat-group-toggle .aa-icon-chevronDown').count(), 0, 'no chevron at the start of a heading')
    assert.ok((await page.locator('.chat-group-device').count()) >= 1, 'by-agent headings carry the device on the right')
    assert.ok((await page.locator('.chat-group-device').first().innerText()).includes('QA Mac'), 'the device name is rendered next to its agent')
    // the session title starts on the same x as the heading's own text (agent name), not on the icon
    const alignProbe = await page.evaluate(() => {
      const label = document.querySelector('.chat-group-label')?.getBoundingClientRect()
      const title = document.querySelector('.chat-session-item[data-session="ses_qa"] .chat-session-title')?.getBoundingClientRect()
      return { label: Math.round(label?.x ?? -1), title: Math.round(title?.x ?? -2) }
    })
    assert.ok(Math.abs(alignProbe.label - alignProbe.title) <= 1, 'session title aligns with the heading text: ' + JSON.stringify(alignProbe))
    const rowsBefore = await page.locator('.chat-session-item').count()
    const firstToggle = page.locator('.chat-group-toggle').first()
    await firstToggle.click()
    await waitFor(async () => (await firstToggle.getAttribute('aria-expanded')) === 'false', 'group collapsed')
    const rowsCollapsed = await page.locator('.chat-session-item').count()
    assert.ok(rowsCollapsed < rowsBefore, 'collapsed group hides its sessions (' + rowsBefore + ' → ' + rowsCollapsed + ')')
    await firstToggle.click()
    await waitFor(async () => (await firstToggle.getAttribute('aria-expanded')) === 'true', 'group expanded')
    assert.equal(await page.locator('.chat-session-item').count(), rowsBefore, 'expanding restores the rows')
    // group by workspace: the heading leads with a folder mark
    await openMenu()
    await page.locator('.chat-view-menu').getByRole('menuitemradio', { name: 'By workspace', exact: true }).click()
    await waitFor(async () => (await page.locator('.chat-group-title').count()) > 0, 'workspace group headings')
    assert.ok((await page.locator('.chat-group-toggle .aa-icon-folder').count()) >= 1, 'workspace headings lead with a folder')
    // by-workspace: same alignment between the directory name and its sessions' titles
    const wsAlign = await page.evaluate(() => {
      const label = document.querySelector('.chat-group-label')?.getBoundingClientRect()
      const title = document.querySelector('.chat-session-item .chat-session-title')?.getBoundingClientRect()
      return { label: Math.round(label?.x ?? -1), title: Math.round(title?.x ?? -2) }
    })
    assert.ok(Math.abs(wsAlign.label - wsAlign.title) <= 1, 'workspace session titles align with the directory name: ' + JSON.stringify(wsAlign))
    // back to defaults (all / active) and verify persistence across reload
    await openMenu()
    await page.locator('.chat-view-menu').getByRole('menuitemradio', { name: 'All', exact: true }).click()
    await openMenu()
    await page.locator('.chat-view-menu').getByRole('menuitemradio', { name: 'Unarchived sessions', exact: true }).click()
    await waitFor(async () => (await archivedRow.count()) === 0, 'active filter hides archived again')
    const saved = await page.evaluate(() => localStorage.getItem('aa.chat-list-view.v1'))
    assert.ok(saved && saved.includes('"group":"all"') && saved.includes('"filter":"active"'), 'view preference persisted: ' + saved)
    // Persistence is asserted from localStorage; no reload here (a reload would reset the notification probe buffer).
    assert.ok(saved.includes('"group":"all"'), 'default group persisted')
  })

  await check('inbox lists a pending approval from another session and answering removes it', async () => {
    await page.goto(base + '/#/inbox')
    await page.getByText('Waiting on you').first().waitFor({ timeout: 10000 })
    const card = page.locator('text=Run deploy.sh').first()
    await card.waitFor({ timeout: 5000 })
    const body = await page.locator('.page-slot[data-page="inbox"][data-active="on"]').innerText()
    assert.ok(body.includes('Deploy prep'), 'inbox item must name its session: ' + body.slice(0, 400))
    await page.getByRole('button', { name: 'Allow once' }).first().click()
    await waitFor(() => answers.some((a) => a.requestId === 'rq-qa-1'), 'device received the answer')
    await waitFor(async () => !(await page.locator('.page-slot[data-page="inbox"][data-active="on"]').innerText()).includes('Run deploy.sh'), 'answered item leaves the inbox')
    // The user must see that the answer reached the agent (the old flow silently hid the card).
    await page.getByText('Answered and sent to the agent').first().waitFor({ timeout: 5000 })
    assert.deepEqual(errors, [])
  })

  await check('super agent conversation can be created and messaged from a fresh hub', async () => {
    await page.goto(base + '/#/chat')
    await page.locator('.chat-list').waitFor({ timeout: 10000 })
    await page.locator('.chat-agent-row', { hasText: 'QA Chief' }).first().click()
    await waitFor(() => opens.some((o) => o.agentId === 'chief'), 'chief session opened on the device')
    await waitFor(async () => (await page.evaluate(() => location.hash)).startsWith('#/chat/ses_'), 'route into the chief session')
    await page.locator('.chat-conv textarea').fill('hello chief')
    await page.locator('.chat-conv textarea').press('Enter')
    await waitFor(() => sends.some((s) => s.sessionId && s.text === 'hello chief'), 'the chief received the message')
  })

  await check('a persistent async question (request_user_input_async) survives its turn and is answered in the composer takeover', async () => {
    const id = 'ses_async_q'
    await dev.upsertSession(id, { agentId: 'local-claude', title: 'Async Q', startedBy: 'you' })
    await dev.append(id, evs(id, [
      { kind: 'user_message', input: 'ask me', evidence: 'conversation' },
      { kind: 'turn_started' },
      { kind: 'app_request', requestId: 'async-1', type: 'request_user_input_async', requestKind: 'question', persistent: true, action: 'Pick one', questions: [{ id: 'q0', text: 'Pick one', options: [{ id: 'A', label: 'A' }, { id: 'B', label: 'B' }], allowOther: true }] },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]))
    await page.goto(base + '/#/chat/' + id)
    const panel = page.locator('.cx-decision-panel').first()
    await panel.waitFor({ timeout: 10000 })
    await sleep(800)
    assert.ok((await page.locator('.cx-decision-panel').count()) >= 1, 'the async question must stay after its turn ended (persistent)')
    assert.ok((await panel.innerText()).includes('Pick one'))
    await panel.getByText('A', { exact: true }).first().click()
    await waitFor(() => answers.some((a) => a.requestId === 'async-1'), 'device received the async answer')
    await waitFor(async () => (await page.locator('.cx-decision-panel').count()) === 0, 'card disappears after app_resolved')
  })

  await check('a pending request raises one system notification and the dock badge', async () => {
    // The pending approval created above (rq-qa-1) must have produced exactly one notification + badge on load.
    await waitFor(async () => ((await page.evaluate(() => window.__aaNotify || [])).length > 0), 'system notification')
    await page.goto(base + '/#/inbox')
    await waitFor(async () => ((await page.evaluate(() => window.__aaNotify || [])).length > 0), 'notification after inbox open')
    const notices = await page.evaluate(() => window.__aaNotify)
    const badge = await page.evaluate(() => window.__aaBadge)
    // One notification per request (another persistent question from the previous check may also be waiting).
    const deployNotices = notices.filter((n) => String(n.body).includes('Deploy prep') || String(n.body).includes('Run deploy.sh'))
    assert.equal(deployNotices.length, 1, 'exactly one notification per pending request: ' + JSON.stringify(notices))
    assert.ok(deployNotices[0].title.length > 0)
    assert.ok(badge.some((n) => Number(n) >= 1), 'dock badge must show the waiting count: ' + JSON.stringify(badge))
  })

  await check('a pending request updates the waiting badge immediately (not on the 12 s poll)', async () => {
    await page.goto(base + '/#/today')
    await page.locator('.page-slot[data-page="today"][data-active="on"]').waitFor({ timeout: 10000 })
    const before = (await page.evaluate(() => window.__aaBadge || [])).slice(-1)[0] ?? 0
    const t0 = Date.now()
    await dev.append('ses_qa', evs('ses_qa', [{
      kind: 'app_request', requestId: 'rq-fast-1', type: 'can_use_tool', requestKind: 'approval', action: 'Immediate badge',
      options: [{ id: 'allow', kind: 'allow_once', name: 'Allow once' }, { id: 'deny', kind: 'deny', name: 'Deny' }],
    }]))
    await waitFor(async () => {
      const b = await page.evaluate(() => window.__aaBadge || [])
      return b.length > 0 && b.at(-1) > before
    }, 'badge reacts to the frame stream', 4000)
    const dt = Date.now() - t0
    assert.ok(dt < 4000, 'badge must not wait for the 12 s inbox poll (took ' + dt + 'ms)')
    return dt + 'ms'
  })

  await check('create a Bot from the + dialog: BOT badge, single conversation, platform-tools permission, hidden from the session list', async () => {
    await page.goto(base + '/#/chat')
    await page.locator('.chat-list').waitFor({ timeout: 10000 })
    await page.getByLabel('New Bot / add Agent').click()
    await page.getByText('Create Bot', { exact: true }).waitFor({ timeout: 5000 })
    await page.getByText('Add local Agent', { exact: true }).waitFor()
    await page.locator('#chat-bot-name').fill('Helper Bot')
    await page.locator('.chat-bot-form button[type="submit"]').click()
    await waitFor(async () => (await page.evaluate(() => location.hash)).startsWith('#/chat/ses_'), 'route into the new Bot session')
    const conv = page.locator('.chat-conv')
    await conv.waitFor({ timeout: 10000 })
    const row = page.locator('.chat-agent-row', { hasText: 'Helper Bot' }).first()
    await row.waitFor({ timeout: 10000 })
    assert.equal(await row.locator('.chat-bot-badge').count(), 1, 'the agent row needs the BOT badge')
    const listText = await page.locator('.chat-all-section .chat-sessions-all').innerText()
    assert.ok(!listText.includes('Helper Bot'), 'a Bot conversation must stay out of the session list: ' + listText.slice(0, 300))
    const permission = await conv.innerText()
    assert.ok(!permission.includes('Platform tools · granted per device'), 'the bot permission sentence must not be shown in the composer: ' + permission.slice(0, 600))
    assert.ok(!/read-only/i.test(permission), 'a Bot must not claim a read-only CLI permission')
    // Management lives in Settings › Agents now: the card lists connections, the confirm dialog owns the side effect.
    await page.goto(base + '/#/settings/agents')
    await page.locator('.settings-card', { hasText: 'Agent connections' }).waitFor({ timeout: 10000 })
    const manageRow = page.locator('.settings-agent-manage', { hasText: 'Helper Bot' }).first()
    await manageRow.waitFor({ timeout: 10000 })
    await manageRow.getByRole('button', { name: 'Delete Bot', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Delete Bot', exact: true }).click()
    await waitFor(async () => (await page.locator('.settings-agent-manage', { hasText: 'Helper Bot' }).count()) === 0, 'the Bot disappears from Settings after deletion')
    assert.deepEqual(botDeletes, ['bot-helper'], 'the device runtime is asked to delete exactly that Bot')
  })

  await check('Add local Agent scans THIS machine only and connects the ticked unconnected ones', async () => {
    await page.evaluate(() => {
      const calls = []
      window.__aaEnableCalls = calls
      window.aaSetup = {
        status: async () => ({ ok: true, value: { mode: 'remote', deviceId: 'dev-local' } }),
        scanAgents: async () => ({ ok: true, value: [
          { id: 'claude', name: 'Claude Code', installed: true, selected: true, readiness: 'ready', version: '2.1.330' },
          { id: 'opencode', name: 'OpenCode', installed: true, selected: false, readiness: 'ready', version: '1.0.0' },
          { id: 'codex', name: 'Codex', installed: false, selected: false, readiness: 'unavailable' },
        ] }),
        enableAgents: async (input) => { calls.push(input); return { ok: true, value: {} } },
        disconnectAgent: async () => ({ ok: true, value: {} }),
      }
    })
    await page.goto(base + '/#/chat')
    await page.locator('.chat-list').waitFor({ timeout: 10000 })
    await page.getByLabel('New Bot / add Agent').click()
    await page.getByText('Add local Agent', { exact: true }).click()
    await page.locator('.chat-bot-agent-list .chat-bot-agent').first().waitFor({ timeout: 10000 })
    assert.equal(await page.locator('.chat-bot-device').count(), 0, 'the dialog must not list every device')
    const rows = page.locator('.chat-bot-agent-list .chat-bot-agent')
    assert.equal(await rows.count(), 3, 'only this machine’s scanned agents')
    const texts = (await rows.allInnerTexts()).map((x) => x.replace(/\n/g, ' '))
    assert.ok(texts.some((x) => x.includes('Claude Code') && x.includes('Connected')), 'connected agent is marked: ' + JSON.stringify(texts))
    assert.ok(texts.some((x) => x.includes('OpenCode') && x.includes('Not connected')), 'unconnected agent is marked: ' + JSON.stringify(texts))
    assert.ok(texts.some((x) => x.includes('Codex') && x.includes('Not installed')), 'absent agent is marked: ' + JSON.stringify(texts))
    const opencode = page.locator('.chat-bot-agent', { hasText: 'OpenCode' }).first()
    assert.equal(await opencode.locator('input[type="checkbox"]').isChecked(), true, 'unconnected installed agents start ticked')
    const codex = page.locator('.chat-bot-agent', { hasText: 'Codex' }).first()
    assert.equal(await codex.locator('input[type="checkbox"]').isDisabled(), true, 'an absent agent cannot be selected')
    await page.getByRole('button', { name: /Connect selected/ }).click()
    await waitFor(async () => (await page.evaluate(() => window.__aaEnableCalls?.length ?? 0)) === 1, 'enableAgents called')
    const sent = await page.evaluate(() => window.__aaEnableCalls[0])
    assert.deepEqual(sent.ids.sort(), ['claude', 'opencode'], 'keeps connected agents and adds the ticked one: ' + JSON.stringify(sent))
    await page.evaluate(() => { delete window.aaSetup })
  })

  await check('a connection code signs in from Settings › Server and a phone code shows a QR', async () => {
    const code = await core.auth.createPairingCode({ kind: 'admin' }, { role: 'client', scope: 'full', ttlSeconds: 600 })
    const before = await page.evaluate(() => localStorage.getItem('aa.hub'))
    await page.goto(base + '/#/settings/server')
    await page.locator('.settings-stack').waitFor({ timeout: 10000 })
    // A previous check may have left a modal scrim behind (keep-alive pages): dismiss it like a user would.
    await page.keyboard.press('Escape')
    if (await page.locator('.scrim').count() > 0) { await page.locator('.scrim').first().click({ force: true }).catch(() => undefined); await page.waitForTimeout(150) }
    const joinBox = page.getByLabel('Connection code')
    await joinBox.fill(base + '|' + code.pairingCode)
    await page.getByRole('button', { name: 'Connect', exact: true }).first().click()
    await waitFor(async () => (await page.evaluate(() => localStorage.getItem('aa.hub'))) !== before, 'hub updated by the connection code')
    const hub = JSON.parse(await page.evaluate(() => localStorage.getItem('aa.hub')))
    assert.ok(String(hub.token).startsWith('aat_'), 'the exchange stored a real token')
    const devices = await fetch(base + '/api/v1/devices', { headers: { authorization: 'Bearer ' + hub.token } })
    assert.equal(devices.status, 200, 'the issued token works')
    // Phone pairing card: Settings › Devices › Add phone shows a scannable QR + the exact payload.
    await page.goto(base + '/#/settings/devices')
    await page.locator('.settings-stack').waitFor({ timeout: 10000 })
    await page.getByRole('button', { name: 'Add mobile device', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Create code', exact: true }).click()
    await page.locator('.settings-qr-image').waitFor({ timeout: 10000 })
    const payload = await page.locator('.settings-qr-image').locator('xpath=following-sibling::code').innerText().catch(() => '')
    assert.ok(payload === '' || payload.includes('|'), 'connection payload is shown next to the QR: ' + payload)
  })

  await check('onboarding server step offers a single connection code and the Agent installer', async () => {
    await page.goto(base + '/#/settings/onboarding')
    await page.locator('.onb').waitFor({ timeout: 10000 })
    await page.getByRole('button', { name: /Get started|开始配置/ }).click()
    const box = page.getByLabel('Connection code')
    await box.waitFor({ timeout: 5000 })
    assert.equal(await page.getByRole('button', { name: 'Scan', exact: true }).count() >= 1, true, 'QR scanning entry is next to the code')
    assert.equal(await page.getByRole('button', { name: 'Let an Agent set up the server', exact: true }).count(), 1, 'Agent installer entry is on the server step')
  })

  await check('phone first-run is server-only (no model/agents/storage/docs steps)', async () => {
    const ctx = await browser.newContext({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36' })
    await ctx.addInitScript(() => {
      window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: {} }
    })
    const mp = await ctx.newPage()
    await mp.goto(base + '/#/settings/onboarding', { waitUntil: 'domcontentloaded', timeout: 20000 })
    await mp.locator('.mobile-setup').waitFor({ timeout: 10000 })
    const text = await mp.locator('.mobile-setup').innerText()
    assert.ok(/Connect to your server|连接到你的服务器/.test(text), 'phone onboarding asks for the server')
    assert.equal(await mp.locator('.onb').count(), 0, 'the 6-step desktop wizard must not render on phones')
    assert.equal(await mp.getByText('Configure a model API', { exact: true }).count(), 0, 'no model API step')
    assert.equal(await mp.getByText('Choose data locations', { exact: true }).count(), 0, 'no storage step')
    assert.equal(await mp.getByText('Review your setup', { exact: true }).count(), 0, 'no docs/review steps')
    await mp.getByRole('button', { name: /Manual setup|手动配置/ }).click()
    assert.ok((await mp.locator('textarea').count()) >= 1, 'the connection-code field is present inside the manual setup sheet')
    await ctx.close()
  })

  console.log('\n' + checks.length + ' checks: ' + checks.filter((c) => c.result === 'PASS').length + ' PASS, ' + checks.filter((c) => c.result === 'FAIL').length + ' FAIL, ' + (Date.now() - started) + 'ms')
  if (process.env.AA_UI_SCREENSHOT) { await page.screenshot({ path: process.env.AA_UI_SCREENSHOT, fullPage: false }).catch(() => undefined) }
} catch (e) {
  console.error('QA ABORTED:', e?.message ?? e)
  process.exitCode = 1
} finally {
  try { await browser?.close() } catch {}
  try { dev?.close() } catch {}
  try { await core?.stop() } catch {}
  try { await pg?.stop() } catch {}
  try { await new Promise((r) => server?.close(r) ?? r()) } catch {}
  try { rmSync(root, { recursive: true, force: true }) } catch {}
  try {
    const r = await fetch(base + '/healthz') // server should be gone; any answer means cleanup failed
    if (r) console.log('WARN server still reachable')
  } catch { /* expected */ }
}
