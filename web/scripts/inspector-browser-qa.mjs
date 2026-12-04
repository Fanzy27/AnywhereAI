// Inspector panel QA (contract inspector-panel-2026-11-22 §2): production Web dist in isolated Chrome + real embedded
// Core/TestDevice for chat events, with page.route stubs for the /subagents endpoints (the backend may land later).
//
// Covers: panel open/close + localStorage persistence, subagent list/status/mode/depth, click → lane transcript,
// continuable POST body + toast, unsupported engine read-only message, file auto-open/content/chip switching,
// auto-open tab rules (once per tool id, manual close suppresses), narrow viewport hides the panel, no page errors.
//
// Run (after `npm run build`):
//   AA_BROWSER_TOOLS_MANIFEST=/path/to/playwright-core/package.json \
//   AA_CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
//   node scripts/inspector-browser-qa.mjs
// Exits non-zero on failure and prints "N/N PASS".
import { createRequire } from 'node:module'
import { createServer, request } from 'node:http'
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { bootCore } from '../../server/core/src/boot.ts'
import { startEmbedded } from '../../server/core/src/db/embedded.ts'
import { Db } from '../../server/core/src/db/pool.ts'
import { loadConfig } from '../../server/core/src/config.ts'
import { createRootLogger } from '../../server/core/src/util/logger.ts'
import { TestDevice } from '../../server/core/test/helpers.ts'

const { chromium } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST
  ?? [new URL('../../node_modules/playwright-core/package.json', import.meta.url).pathname, '/tmp/aa-browser-tools/package.json'].find((p) => existsSync(p))
  ?? '/nonexistent/package.json')('playwright-core')
const distIndex = new URL('../dist/index.html', import.meta.url).pathname
if (!existsSync(distIndex)) { console.error('web/dist is missing — run `npm run build` in web/ first'); process.exit(1) }
const root = mkdtempSync(join(tmpdir(), 'aa-inspector-qa-')), started = Date.now(), checks = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, label, ms = 15000) => {
  const end = Date.now() + ms
  while (!(await fn())) { if (Date.now() > end) throw new Error('timeout: ' + label); await sleep(100) }
}
const check = async (name, fn) => {
  const at = Date.now()
  try { await fn(); checks.push({ name, status: 'PASS', ms: Date.now() - at }); console.log('PASS', name) }
  catch (e) { checks.push({ name, status: 'FAIL', ms: Date.now() - at, error: e.message }); console.log('FAIL', name, '—', e.message); throw e }
}

// The /subagents API is stubbed: two entries on the supported session, none on the "other engine" session.
const SUBAGENT_STUBS = {
  ses_insp: {
    supported: true,
    subagents: [
      { id: 'thr_a', name: 'Reviewer', mode: 'continuable', activity: 'running', depth: 1 },
      { id: 'thr_a_inner', name: 'Review helper', mode: 'one-shot', activity: 'inactive', parentId: 'thr_a', depth: 2 },
      { id: 'thr_b', label: 'Batch worker', mode: 'one-shot', activity: 'inactive', depth: 1 },
      { id: 'thr_anon_3f2a', mode: 'unknown', activity: 'inactive', depth: 1 },
      { id: 'thr_err', name: 'Retry child', mode: 'continuable', activity: 'running', depth: 1 },
    ],
  },
  ses_unsup: { supported: false, subagents: [] },
}
const subagentCalls = { list: [], post: [] }
// Build a minimal valid 1-page PDF (exact xref offsets) so pdfjs-dist parses and renders a real canvas in Chromium.
function makeMinimalPdf(text) {
  const safe = text.replace(/[()\\]/g, '')
  const stream = `BT /F1 18 Tf 40 160 Td (${safe}) Tj ET`
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 220] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ]
  const parts = ['%PDF-1.4\n']
  const offsets = [0]
  let pos = Buffer.byteLength(parts[0], 'ascii')
  for (const obj of objs) {
    offsets.push(pos)
    parts.push(obj)
    pos += Buffer.byteLength(obj, 'ascii')
  }
  const xrefPos = pos
  parts.push(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`)
  for (let i = 1; i <= objs.length; i++) {
    parts.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`)
  }
  parts.push(`trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`)
  return Buffer.from(parts.join(''), 'ascii')
}

const SAMPLE_PDF = makeMinimalPdf('Orca PDF Preview Works')
const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const SAMPLE_CSV = 'model,score,status\nQwen-7B,81.7,done\nOrca-RL,92.4,verified\n'
const SAMPLE_IPYNB = JSON.stringify({
  nbformat: 4,
  nbformat_minor: 5,
  metadata: { language_info: { name: 'python' } },
  cells: [
    { cell_type: 'markdown', id: 'c1', metadata: {}, source: ['# Evaluation Notebook\n', 'Summary metrics.'] },
    {
      cell_type: 'code',
      id: 'c2',
      execution_count: 1,
      metadata: {},
      source: ['print("nb-output-42")'],
      outputs: [{ output_type: 'stream', name: 'stdout', text: ['nb-output-42\n'] }],
    },
  ],
})

// Device file bodies for the owner-open / agent-present / rich-preview paths.
const FILE_BODIES = {
  'src/demo.ts': '// device read: src/demo.ts\nconst demo = 1\nconsole.log(demo)',
  'out/report.md': '# Weekly report\n\nfrom the device',
  'src/closed.ts': '// device read: closed\nclosed content',
  '/repo/src/app.ts': 'export const app = 1',
  '/repo/experiments/memory/README.md': '# Memory Module\n\nOpened via file:// citation!',
  '/repo/project_handoff.md': '# Project Handoff\n\nOpened via relative citation!',
  '/repo/src/textworld_env_cache.py': 'def step():\n    raise NotImplementedError("todo")\n',
  '/repo/icml2026/metrics.csv': SAMPLE_CSV,
  '/repo/icml2026/eval.ipynb': SAMPLE_IPYNB,
}
const BINARY_FILES = {
  '/repo/icml2026/main.pdf': { buf: SAMPLE_PDF, mimeType: 'application/pdf' },
  '/repo/icml2026/figure1.png': { buf: SAMPLE_PNG, mimeType: 'image/png' },
}
const DIR_ENTRIES = {
  '/repo': [
    { name: 'src', kind: 'dir' },
    { name: 'icml2026', kind: 'dir' },
    { name: 'notes.md', kind: 'file' },
  ],
  '/repo/src': [{ name: 'app.ts', kind: 'file' }, { name: 'textworld_env_cache.py', kind: 'file' }],
  '/repo/icml2026': [
    { name: 'main.pdf', kind: 'file' },
    { name: 'figure1.png', kind: 'file' },
    { name: 'metrics.csv', kind: 'file' },
    { name: 'eval.ipynb', kind: 'file' },
  ],
}

let pg, core, server, browser, dev
try {
  /* ---------------- real core + device (chat events) ---------------- */
  pg = await startEmbedded({ dir: join(root, 'pg') })
  const token = 'test-' + randomBytes(24).toString('hex')
  const log = createRootLogger({ level: 'silent' })
  core = await bootCore(loadConfig({ AA_ADMIN_TOKEN: token, AA_DATA_DIR: join(root, 'data'), AA_PORT: '0' }), log, new Db(pg.url, log), { tokenizer: false })
  const corePort = core.app.server.address().port
  const mime = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.html': 'text/html', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.map': 'application/json' }
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname.startsWith('/api/') || url.pathname === '/healthz') {
      const up = request({ hostname: '127.0.0.1', port: corePort, path: req.url, method: req.method, headers: { ...req.headers, host: '127.0.0.1:' + corePort } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
      up.on('error', () => res.destroy()); res.on('close', () => up.destroy()); req.pipe(up); return
    }
    try { const path = new URL('../dist', import.meta.url).pathname + (url.pathname === '/' ? '/index.html' : url.pathname); res.setHeader('content-type', mime[extname(path)] ?? 'application/octet-stream'); res.end(readFileSync(path)) }
    catch { res.writeHead(404); res.end() }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = 'http://127.0.0.1:' + server.address().port
  const code = await core.auth.createPairingCode({ kind: 'admin' }, { role: 'device' })
  const paired = await core.auth.pair({ protocolVersions: ['1.0'], pairingCode: code.pairingCode, device: { id: 'qa-insp', name: 'Inspector QA', platform: 'linux', os: { name: 'linux' }, app: { name: 'qa', version: '0' } }, client: { kind: 'node', version: '0' } }, '127.0.0.1')
  dev = new TestDevice({ wsUrl: `ws://127.0.0.1:${corePort}/api/v1/link` }, paired.deviceToken, 'qa-insp')
  dev.agents = [
    { id: 'chief', kind: 'super', name: 'QA Chief', state: 'ready', engine: { runtime: 'dsh', model: 'test-model' }, capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } },
    { id: 'claude', kind: 'cli', name: 'QA Claude', state: 'ready', engine: { runtime: 'claude', model: 'test-model' }, capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } },
  ]
  // Register real device-side file RPC handlers so /files/stat, /files/raw, /files/chunk, /files/list run end-to-end via Hub!
  const fileBufferFor = (p) => {
    if (BINARY_FILES[p]) return BINARY_FILES[p]
    if (FILE_BODIES[p] !== undefined) return { buf: Buffer.from(FILE_BODIES[p], 'utf8'), mimeType: p.endsWith('.md') ? 'text/markdown; charset=utf-8' : p.endsWith('.csv') ? 'text/csv; charset=utf-8' : p.endsWith('.ipynb') ? 'application/x-ipynb+json; charset=utf-8' : 'text/plain; charset=utf-8' }
    return undefined
  }
  dev.handlers.set('node.file.list', ({ path: dir }) => ({ path: dir, entries: DIR_ENTRIES[dir] ?? [], truncated: false }))
  dev.handlers.set('node.file.read', ({ path: file }) => {
    const text = FILE_BODIES[file]
    if (text === undefined) throw Object.assign(new Error('missing'), { code: 'E_NOT_FOUND' })
    return { path: file, text, bytes: Buffer.byteLength(text, 'utf8'), truncated: false }
  })
  dev.handlers.set('node.file.stat', ({ path: file }) => {
    if (DIR_ENTRIES[file]) return { path: file, kind: 'dir', size: 0, mtimeMs: 1_700_000_000_000 }
    const entry = fileBufferFor(file)
    if (!entry) throw Object.assign(new Error('missing'), { code: 'E_NOT_FOUND' })
    return { path: file, kind: 'file', size: entry.buf.length, mtimeMs: 1_700_000_000_000, mimeType: entry.mimeType }
  })
  dev.handlers.set('node.file.read_chunk', ({ path: file, offset, length }) => {
    const entry = fileBufferFor(file)
    if (!entry) throw Object.assign(new Error('missing'), { code: 'E_NOT_FOUND' })
    const slice = entry.buf.subarray(offset, Math.min(entry.buf.length, offset + length))
    return {
      path: file,
      offset,
      bytesRead: slice.length,
      size: entry.buf.length,
      mtimeMs: 1_700_000_000_000,
      eof: offset + slice.length >= entry.buf.length,
      contentBase64: slice.toString('base64'),
    }
  })
  await dev.connect()
  await dev.upsertSession('ses_chief', { agentId: 'chief', title: 'QA Chief', startedBy: 'you' })
  await dev.upsertSession('ses_insp', { agentId: 'claude', title: 'Inspector QA', startedBy: 'you' })
  await dev.upsertSession('ses_unsup', { agentId: 'claude', title: 'Other engine', startedBy: 'you', cwd: '/repo' })
  let seq = 0
  const append = (sessionId, bodies) => dev.append(sessionId, bodies.map((b) => ({
    sessionId, agentPath: [], receivedAt: Date.now(), source: { streamId: 'insp-qa', seq: ++seq }, ...b,
  })))
  // Parent conversation + one already-finished child lane (child-A transcript is opened from the list).
  await append('ses_insp', [
    { kind: 'user_message', input: 'Root question', evidence: 'conversation' },
    { kind: 'turn_started', turn: 1 },
    { kind: 'text_delta', text: 'Root answer', messageId: 'root-1' },
    { kind: 'text_end', id: 'root-1' },
    { kind: 'tool_call_started', callId: 'read_fixture', tool: 'Read', toolKind: 'read', input: JSON.stringify({ file_path: 'src/demo.ts' }) },
    { kind: 'tool_call_ended', callId: 'read_fixture', result: 'ok', content: [{ type: 'text', text: 'tool-output: const demo = 1' }] },
    { kind: 'tool_call_started', callId: 'spawnA', tool: 'Task', toolKind: 'other', input: JSON.stringify({ description: 'Reviewer' }) },
    { kind: 'task_started', taskId: 'tA', taskType: 'agent', description: 'Reviewer', toolCallId: 'spawnA', childSessionId: 'thr_a' },
    { kind: 'turn_started', agentPath: ['thr_a'], turn: 1 },
    { kind: 'text_delta', agentPath: ['thr_a'], text: 'child-A answer', messageId: 'child-a-1' },
    { kind: 'text_end', agentPath: ['thr_a'], id: 'child-a-1' },
    { kind: 'turn_ended', agentPath: ['thr_a'], turn: 1, outcome: { kind: 'completed' } },
    { kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' } },
  ])
  // A codex/claude-style child that only exists in the event stream: the unsupported session's read-only fallback.
  await append('ses_unsup', [
    { kind: 'user_message', input: 'Second root', evidence: 'conversation' },
    { kind: 'turn_started', turn: 1 },
    { kind: 'text_delta', text: 'Unsupported root answer', messageId: 'root-2' },
    { kind: 'text_end', id: 'root-2' },
    { kind: 'tool_call_started', callId: 'spawnU', tool: 'Task', toolKind: 'other', input: '{}' },
    { kind: 'session_linked', parent: 'ses_unsup', child: 'thr_codex', via: 'tool_call' },
    { kind: 'task_started', taskId: 'tU', taskType: 'agent', description: 'Codex helper', toolCallId: 'spawnU', childSessionId: 'thr_codex' },
    { kind: 'text_delta', agentPath: ['thr_codex'], text: 'codex child output', messageId: 'codex-1' },
    { kind: 'text_end', agentPath: ['thr_codex'], id: 'codex-1' },
    { kind: 'task_ended', taskId: 'tU', status: 'completed' },
    { kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' } },
  ])

  /* ---------------- browser ---------------- */
  browser = await chromium.launch({
    executablePath: process.env.AA_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, args: ['--no-proxy-server'], env: { PATH: process.env.PATH, HOME: root, TMPDIR: root },
  })
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' })
  await ctx.addInitScript(({ token }) => {
    localStorage.setItem('aa.hub', JSON.stringify({ url: location.origin, token }))
    localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'en' }))
  }, { token })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => { errors.push(e.message); console.log('PAGEERROR', e.message) })
  page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE', m.text().slice(0, 200)) })
  // The backend contract is stubbed independently of the live backend.
  await page.route((url) => url.pathname.includes('/subagents'), async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const match = url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/subagents(?:\/([^/]+)\/messages)?$/)
    if (!match) return route.continue()
    const sessionId = decodeURIComponent(match[1])
    const childId = match[2] ? decodeURIComponent(match[2]) : undefined
    if (req.method() === 'GET' && childId === undefined) {
      subagentCalls.list.push(sessionId)
      const body = SUBAGENT_STUBS[sessionId] ?? { supported: false, subagents: [] }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    }
    if (req.method() === 'POST' && childId !== undefined) {
      subagentCalls.post.push({ sessionId, childId, body: req.postDataJSON() })
      // A one-shot lane that races the catalogue: the hub maps it to E_SUBAGENT_NOT_RESUMABLE (contract §1).
      if (childId === 'thr_err') return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'E_SUBAGENT_NOT_RESUMABLE', message: 'not resumable' } }) })
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ messageId: 'msg_stub' }) })
    }
    return route.continue()
  })

  // File routes now go straight through the REAL Hub + TestDevice WS (stat, raw streaming, chunk, read, list).

  const panel = page.locator('[data-testid="inspector"]')
  const toggle = page.getByRole('button', { name: 'Inspector', exact: true })
  const expandBtn = page.locator('[data-testid="inspector-expand"]')
  const panelText = () => panel.innerText()
  const storedFor = (sid) => page.evaluate((id) => {
    const raw = JSON.parse(localStorage.getItem('aa.inspector.v1') || '{}')
    const sessions = raw && raw.version === 3 && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {}
    const key = Object.keys(sessions).find((k) => k.endsWith('\u0000' + id))
    if (!key) return null
    const { hidden, tab, manual, expanded } = sessions[key]
    return { hidden, tab, manual, expanded }
  }, sid)
  // The Orca activity bar was replaced by a browser-like workspace tab strip (rendered into the window bar) plus a
  // "New tab" launcher. `actTab(name)` focuses the existing workspace tab of that kind, or opens one via the launcher.
  const ACT_KIND = { Explorer: 'files', Files: 'files', Subagents: 'subagents', Terminal: 'terminal', Browser: 'browser' }
  const wsTabbar = page.locator('[data-testid="workspace-tabbar"]').first()
  const wsTab = (kind) => wsTabbar.locator(`.aa-ws-tab[data-tab-kind="${kind}"]`).first()
  const actTab = async (name) => {
    const kind = ACT_KIND[name]
    if (await wsTab(kind).count()) { await wsTab(kind).getByRole('tab').click(); return }
    await wsTabbar.getByTestId('workspace-new-tab').click()
    await page.getByTestId(`launcher-open-${kind}`).click()
  }
  // A Files workspace tab keeps a per-tab history (hub → file → file …); "Back to Explorer" is now history Back until
  // the hub (Explorer) view is showing again.
  const toExplorer = async () => {
    for (let i = 0; i < 8; i++) {
      if (await panel.locator('[data-testid="inspector-explorer"]:visible').count()) return
      const back = panel.locator('[data-testid="files-nav-back"]:visible').first()
      if (!(await back.count()) || await back.isDisabled()) break
      await back.click()
      await sleep(150)
    }
    if (!(await panel.locator('[data-testid="inspector-explorer"]:visible').count())) throw new Error('could not return to the Explorer hub')
  }
  // In a narrow panel the file tree is an overlay behind the "Toggle file tree" button and closes when a file opens.
  const toTree = async () => {
    await toExplorer()
    if (await panel.locator('[data-testid="inspector-file-tree"]:visible').count()) return
    await panel.locator('[data-testid="files-toggle-tree"]:visible').first().click()
    await panel.locator('[data-testid="inspector-file-tree"]:visible').waitFor({ timeout: 8000 })
  }

  await check('panel starts hidden; header toggle opens Orca sidebar at 360–400px with one workspace tab strip', async () => {
    await page.goto(base + '/#/chat/ses_insp')
    await page.locator('.chat-scroll').waitFor({ timeout: 15000 })
    await page.getByText('Root answer', { exact: true }).waitFor({ timeout: 15000 })
    assert.equal(await panel.count(), 0, 'the inspector is hidden until an event or the user opens it')
    await toggle.waitFor()
    await toggle.click()
    await panel.waitFor()
    const box = await panel.boundingBox()
    assert.ok(box && box.width >= 360 && box.width <= 400, 'panel width ' + box?.width)
    assert.ok(box && box.x > 800, 'panel sits on the right side (' + box?.x + ')')
    assert.equal(await panel.getAttribute('data-tab'), 'files')
    assert.deepEqual(await storedFor('ses_insp'), { hidden: false, tab: 'files', manual: false, expanded: false })
    // Fullscreen/expanded mode hides the conversation area so sidebar gets the full workspace width.
    await expandBtn.click()
    await waitFor(async () => (await panel.getAttribute('data-expanded')) === 'true', 'expand button enters fullscreen mode')
    assert.equal(await page.locator('.chat-conv').isVisible(), false, 'conversation pane is hidden in fullscreen sidebar mode')
    const expandedBox = await panel.boundingBox()
    assert.ok(expandedBox && expandedBox.width > 800, 'expanded sidebar fills workspace (' + expandedBox?.width + ')')
    await expandBtn.click()
    await waitFor(async () => (await panel.getAttribute('data-expanded')) === 'false', 'restore button exits fullscreen mode')
    assert.equal(await page.locator('.chat-conv').isVisible(), true, 'conversation pane returns after restore')
    // Pure Orca right sidebar: single top activity bar (no legacy DSH wb-tabbar or duplicate rail).
    assert.equal(await page.locator('.wb-tabbar').count(), 0, 'legacy DSH wb-tabbar is removed')
    assert.equal(await page.locator('.orca-wb-rail').count(), 0, 'no duplicate second rail')
    assert.equal(await page.locator('[data-testid="workspace-tabbar"]').count(), 1, 'one workspace tab strip')
    assert.equal(await wsTabbar.getByRole('tab').count(), 1, 'a fresh panel has one workspace tab')
    assert.equal(await wsTab('files').getByRole('tab').getAttribute('aria-selected'), 'true', 'the Files tab is active by default')
    assert.equal(await panel.locator('[data-testid="inspector-explorer"]').count(), 1, 'Explorer mounts by default')
    // "New tab" offers the four workspace destinations that the old activity bar held (Changes now lives in Files).
    await wsTabbar.getByTestId('workspace-new-tab').click()
    await panel.locator('[data-testid="workspace-launcher"]').waitFor()
    for (const kind of ['files', 'terminal', 'browser', 'subagents']) {
      assert.equal(await page.getByTestId(`launcher-open-${kind}`).count(), 1, `launcher card for ${kind}`)
    }
    await page.getByTestId('launcher-open-subagents').click()
    await waitFor(async () => (await panel.getAttribute('data-tab')) === 'subagents', 'Activity bar opens Subagents')
  })

  await check('reading a file does NOT open the Files tab; clicking its path is the owner opening it (device body)', async () => {
    await append('ses_insp', [
      { kind: 'tool_call_started', callId: 'read_after', tool: 'Read', toolKind: 'read', input: JSON.stringify({ file_path: 'src/demo.ts' }) },
      { kind: 'tool_call_ended', callId: 'read_after', result: 'ok', content: [{ type: 'text', text: 'tool-output: const demo = 1' }] },
    ])
    await sleep(1200)
    assert.equal(await panel.getAttribute('data-tab'), 'subagents', 'a read is work, not a delivery')
    assert.equal(await panel.locator('.cx-file-view').count(), 0, 'no file was opened by the read')
    const pathLink = page.locator('.chat-scroll .cx-path-link', { hasText: 'src/demo.ts' }).first()
    await pathLink.waitFor({ timeout: 10000 })
    await pathLink.click()
    await waitFor(async () => (await panel.getAttribute('data-tab')) === 'files', 'owner click opens the Files tab')
    await waitFor(async () => (await panelText()).includes('device read: src/demo.ts'), 'body comes from the device, not the tool output')
    const text = await panelText()
    assert.ok(text.includes('src/demo.ts'), 'path header: ' + text.slice(0, 300))
    assert.equal(await panel.locator('.orca-fe-source-pill').count(), 0, 'preview header must not render source pill')
    assert.ok(!text.includes('Opened by you') && !text.includes('由你打开'), 'no "Opened by you" / "由你打开" label in preview')
    assert.equal(await panel.locator('.cx-file-view:visible').getAttribute('data-source'), 'user')
    assert.equal(await panel.locator('[data-line-numbers]').count(), 1, 'code renders with line numbers')
    const codeBlock = panel.locator('[data-line-numbers]').first()
    assert.equal(await codeBlock.getAttribute('data-code-wrap'), 'true', 'code wraps by default')
    assert.ok((await panel.getByRole('button', { name: 'Copy', exact: true }).count()) >= 1, 'copy is available')
    await panel.getByRole('button', { name: 'Wrap lines', exact: true }).click()
    await waitFor(async () => (await codeBlock.getAttribute('data-code-wrap')) === 'false', 'wrap toggle')
  })

  await check('an agent `present` opens the file as a delivery (description + device body), never as a read', async () => {
    await append('ses_insp', [
      { kind: 'tool_call_started', callId: 'present_1', tool: 'present', toolKind: 'other', input: JSON.stringify({ files: [{ path: 'out/report.md', description: 'Weekly report' }, { path: 'src/demo.ts', description: 'Implementation' }] }) },
      { kind: 'tool_call_ended', callId: 'present_1', result: 'ok', content: [{ type: 'text', text: 'presented 2 files' }] },
    ])
    await waitFor(async () => (await panel.getAttribute('data-tab')) === 'files', 'presentation opens the Files tab')
    // Return from file preview to Orca Explorer to see the Delivered section.
    await toExplorer()
    const presented = panel.locator('[data-testid="inspector-presented"]')
    await waitFor(async () => (await presented.locator('.aa-hub-file-row').count()) === 2, 'one row per presented path')
    await presented.locator('.aa-hub-file-row', { hasText: 'report.md' }).click()
    await waitFor(async () => (await panelText()).includes('from the device'), 'presented body from the device')
    const presentedText = await panelText()
    assert.equal(await panel.locator('.orca-fe-source-pill').count(), 0, 'presented preview must not render source pill')
    assert.ok(!presentedText.includes('Presented by the agent') && !presentedText.includes('Agent 展示给你'), 'no provenance label in presented preview')
    assert.equal(await panel.locator('.cx-file-view:visible').getAttribute('data-source'), 'agent')
  })

  await check('the owner can browse the Orca expandable file tree and open any file (files/list + files read)', async () => {
    await toExplorer()
    const explorer = panel.locator('[data-testid="inspector-explorer"]:visible')
    await explorer.waitFor({ timeout: 8000 })
    const filterInput = explorer.locator('[data-explorer-query-input="files"]')
    await filterInput.fill('/repo')
    await filterInput.press('Enter')
    const tree = panel.locator('[data-testid="inspector-file-tree"]:visible')
    await waitFor(async () => (await tree.innerText()).includes('src'), 'root directory listing')
    assert.ok((await tree.innerText()).includes('notes.md'), 'sibling file rendered in tree')
    // Click folder row to expand IN PLACE inside the tree (Orca multi-level tree behavior).
    await tree.getByRole('treeitem', { name: 'src', exact: true }).click()
    await waitFor(async () => (await tree.innerText()).includes('app.ts'), 'nested directory expands inline')
    assert.ok((await tree.innerText()).includes('notes.md'), 'parent sibling stays visible while folder is expanded')
    await tree.getByRole('treeitem', { name: 'app.ts', exact: true }).click()
    await waitFor(async () => (await panelText()).includes('export const app = 1'), 'browsed file body')
    const browsedText = await panelText()
    // The preview header shows the path relative to the browsed root, so read the full path off the file view.
    assert.equal(await panel.locator('.cx-file-view:visible').getAttribute('data-path'), '/repo/src/app.ts', 'browsed path is the active file')
    assert.equal(await panel.locator('.orca-fe-source-pill').count(), 0, 'browsed file preview has no source pill')
    assert.ok(!browsedText.includes('Opened by you') && !browsedText.includes('由你打开'), 'no provenance label on browsed file')
    assert.equal(await panel.locator('[data-testid="inspector-explorer"]:visible').count(), 0, 'explorer hides cleanly when file preview opens')
  })

  await check('a subagent appearing later switches the panel to the Subagents tab and lists it (merged with the API)', async () => {
    await append('ses_insp', [
      { kind: 'task_started', taskId: 'tLate', taskType: 'agent', description: 'Late helper', toolCallId: 'spawnLate', childSessionId: 'thr_late' },
      { kind: 'text_delta', agentPath: ['thr_late'], text: 'late child output', messageId: 'late-1' },
      { kind: 'text_end', agentPath: ['thr_late'], id: 'late-1' },
    ])
    await waitFor(async () => (await panel.getAttribute('data-tab')) === 'subagents', 'auto switch to subagents')
    await waitFor(async () => (await panelText()).includes('Late helper'), 'event-derived late subagent row')
    const rows = panel.locator('.cx-sub-row')
    await waitFor(async () => (await rows.count()) >= 3, 'API rows + event-derived row')
    assert.ok((await panelText()).includes('Reviewer'), 'API list is shown')
    assert.ok((await panelText()).includes('Batch worker'))
    assert.ok(subagentCalls.list.includes('ses_insp'), 'the list was fetched from GET /subagents')
    // status dots + mode badges (running pulse / inactive / one-shot / continuable)
    const reviewer = panel.locator('.cx-sub-row', { hasText: 'Reviewer' })
    assert.equal(await reviewer.locator('.cx-sub-dot').getAttribute('aria-label'), 'Running')
    assert.ok((await reviewer.innerText()).includes('Continuable'))
    const batch = panel.locator('.cx-sub-row', { hasText: 'Batch worker' })
    assert.equal(await batch.locator('.cx-sub-dot').getAttribute('aria-label'), 'Inactive')
    assert.ok((await batch.innerText()).includes('One-shot'))
    const late = panel.locator('.cx-sub-row', { hasText: 'Late helper' })
    assert.equal(await late.locator('.cx-sub-dot').count(), 1, 'event-derived row has a status dot')
    assert.ok((await late.locator('.cx-sub-mode').innerText()).includes('Unknown'), 'event-derived rows never claim a mode')
    // depth indent (depth 2 sits further right) and the name fallback for an entry without a name/label.
    const inner = panel.locator('.cx-sub-row', { hasText: 'Review helper' })
    const indent = async (loc) => Number((await loc.evaluate((el) => getComputedStyle(el).paddingLeft)).replace('px', ''))
    assert.ok(await indent(inner) > await indent(reviewer), 'depth 2 row is indented deeper')
    assert.ok((await panelText()).includes('Subagent 3f2a'), 'a nameless entry falls back to the short durable id')
    if (process.env.AA_INSPECTOR_SCREENSHOT) await page.screenshot({ path: process.env.AA_INSPECTOR_SCREENSHOT })
  })

  await check('clicking a row opens its lane transcript (Orca sheet header + switcher) with name + mode', async () => {
    await panel.locator('.cx-sub-row', { hasText: 'Reviewer' }).click()
    await waitFor(async () => (await panelText()).includes('child-A answer'), 'child lane transcript')
    const head = await panel.locator('.cx-sub-detail-head').innerText()
    assert.ok(head.includes('Reviewer'), 'header name: ' + head)
    assert.ok(head.includes('Continuable'), 'header mode: ' + head)
    assert.equal(await panel.locator('.cx-sub-input').count(), 1, 'continuable subagent gets a composer')
    assert.equal(await panel.getByRole('button', { name: 'Back to subagent list' }).count(), 1)
    // Orca NativeChatSubagentSheetHeader switcher lets users jump directly between subagents
    await panel.locator('.orca-sub-switcher-trigger').click()
    await panel.locator('.orca-sub-switcher-menu').waitFor({ timeout: 5000 })
    assert.ok((await panel.locator('.orca-sub-switcher-menu [role="menuitemradio"]').count()) >= 3, 'switcher lists all subagents')
    await panel.locator('.orca-sub-switcher-trigger').click()
  })

  await check('sending to a continuable subagent POSTs {text} and clears the composer with a toast', async () => {
    const input = panel.locator('.cx-sub-input')
    await input.fill('ping child')
    await panel.getByRole('button', { name: 'Send', exact: true }).click()
    await page.getByText('Sent to the subagent', { exact: true }).waitFor({ timeout: 10000 })
    await waitFor(async () => subagentCalls.post.length === 1, 'POST reached the hub stub')
    assert.deepEqual(subagentCalls.post[0], { sessionId: 'ses_insp', childId: 'thr_a', body: { text: 'ping child' } })
    assert.equal(await input.inputValue(), '', 'composer clears after a successful send')
  })

  await check('a rejected send shows the friendly contract error inline and keeps the draft', async () => {
    await panel.getByRole('button', { name: 'Back to subagent list' }).click()
    await panel.locator('.cx-sub-row', { hasText: 'Retry child' }).click()
    const input = panel.locator('.cx-sub-input')
    await input.fill('please continue')
    await panel.getByRole('button', { name: 'Send', exact: true }).click()
    await waitFor(async () => (await panelText()).includes('This subagent ran one-shot and cannot be continued'), 'inline E_SUBAGENT_NOT_RESUMABLE message')
    assert.equal(await input.inputValue(), 'please continue', 'the failed draft is not lost')
  })

  await check('one-shot rows explain why they cannot be continued (no composer)', async () => {
    await panel.getByRole('button', { name: 'Back to subagent list' }).click()
    await panel.locator('.cx-sub-row', { hasText: 'Batch worker' }).click()
    await waitFor(async () => (await panelText()).includes('This subagent ran one-shot and cannot be continued'), 'read-only reason')
    assert.equal(await panel.locator('.cx-sub-input').count(), 0)
    assert.equal(await panel.locator('.cx-inspector-readonly').count(), 1)
  })

  await check('switching to another session keeps sidebar isolated (starts closed), and unsupported subagent engine shows read-only list when opened', async () => {
    await page.goto(base + '/#/chat/ses_unsup')
    await page.getByText('Unsupported root answer', { exact: true }).waitFor({ timeout: 15000 })
    assert.equal(await panel.count(), 0, 'opening sidebar in ses_insp does NOT auto-open sidebar in ses_unsup')
    await toggle.click()
    await panel.waitFor()
    await actTab('Subagents')
    await waitFor(async () => (await panelText()).includes('Codex helper'), 'event-derived child row')
    assert.ok((await panelText()).includes('This engine does not support talking to subagents'), 'list-level unsupported note')
    await panel.locator('.cx-sub-row', { hasText: 'Codex helper' }).click()
    await waitFor(async () => (await panelText()).includes('This engine does not support talking to subagents'), 'detail read-only note')
    assert.equal(await panel.locator('.cx-sub-input').count(), 0, 'unsupported engines never get a composer')
  })

  await check('manual close stays closed for reads; reload keeps per-session state; a new presentation reopens it', async () => {
    const tabBefore = (await storedFor('ses_unsup')).tab
    await toggle.click()
    assert.equal(await panel.count(), 0)
    assert.deepEqual(await storedFor('ses_unsup'), { hidden: true, tab: tabBefore, manual: true, expanded: false })
    await append('ses_unsup', [
      { kind: 'tool_call_started', callId: 'read_closed', tool: 'Read', toolKind: 'read', input: JSON.stringify({ file_path: 'src/closed.ts' }) },
      { kind: 'tool_call_ended', callId: 'read_closed', result: 'ok', content: [{ type: 'text', text: 'tool-output: closed content' }] },
    ])
    await sleep(800)
    assert.equal(await panel.count(), 0, 'a read never forces the panel open')
    // An explicit click on a file path inside a tool row is a user action: it opens the Files tab even after a close.
    const pathLink = page.locator('.chat-scroll .cx-path-link', { hasText: 'src/closed.ts' }).first()
    await pathLink.waitFor({ timeout: 10000 })
    await pathLink.click()
    await panel.waitFor()
    await waitFor(async () => (await panel.getAttribute('data-tab')) === 'files', 'click-path opens the Files tab')
    await waitFor(async () => (await panelText()).includes('device read: closed'), 'clicked file body from the device')
    assert.deepEqual(await storedFor('ses_unsup'), { hidden: false, tab: 'files', manual: false, expanded: false }, 'an explicit open clears the manual-close latch')
    // A manual close stays closed across a reload (no automatic file/tab steal on open).
    await toggle.click()
    await waitFor(async () => (await storedFor('ses_unsup'))?.hidden === true, 'hidden state persisted before reload')
    await page.reload()
    await page.locator('.chat-scroll').waitFor({ timeout: 15000 })
    await sleep(700)
    assert.equal(await panel.count(), 0, 'hidden state persisted in localStorage')
    await toggle.click()
    await panel.waitFor()
    assert.equal((await storedFor('ses_unsup'))?.hidden, false, 'visible state persisted too')
    // A NEW agent delivery (the agent explicitly handing a file over) may reopen the panel.
    await toggle.click()
    await append('ses_unsup', [
      { kind: 'tool_call_started', callId: 'present_closed', tool: 'present', toolKind: 'other', input: JSON.stringify({ files: [{ path: 'out/report.md', description: 'Reopened delivery' }] }) },
    ])
    await waitFor(async () => (await panel.count()) === 1, 'a new presentation reopens the panel')
    await waitFor(async () => (await panelText()).includes('Reopened delivery'), 'the new delivery is visible')
  })

  await check('Orca multi-format previews render real PDF (pdf.js canvas), PNG image, CSV table, and Jupyter Notebook', async () => {
    await panel.waitFor()
    await actTab('Explorer')
    await toExplorer()
    const explorer = panel.locator('[data-testid="inspector-explorer"]:visible')
    await explorer.waitFor({ timeout: 8000 })
    const filterInput = explorer.locator('[data-explorer-query-input="files"]')
    await filterInput.fill('/repo/icml2026')
    await filterInput.press('Enter')
    const tree = panel.locator('[data-testid="inspector-file-tree"]:visible')
    await waitFor(async () => (await tree.innerText()).includes('main.pdf'), 'icml2026 directory loaded')

    // 1. Real PDF preview via pdf.js
    await tree.getByRole('treeitem', { name: 'main.pdf', exact: true }).click()
    const pdfView = panel.locator('[data-preview="pdf"]')
    await pdfView.waitFor({ timeout: 15000 })
    await waitFor(async () => (await pdfView.locator('canvas').count()) >= 1, 'pdf.js rendered a canvas page')
    await waitFor(async () => (await pdfView.innerText()).includes('1 / 1'), 'pdf page counter 1 / 1')
    assert.equal(await panel.locator('[data-preview="binary"]').count(), 0, 'PDF must NOT fall back to binary notice')

    // 2. Real PNG image preview via blob URL
    await toTree()
    await tree.getByRole('treeitem', { name: 'figure1.png', exact: true }).click()
    const imgView = panel.locator('[data-preview="image"]')
    await imgView.waitFor({ timeout: 10000 })
    await waitFor(async () => (await imgView.innerText()).includes('1 × 1'), 'PNG loaded with natural dimensions 1 × 1')
    const imgSrc = await imgView.locator('img').getAttribute('src')
    assert.ok(imgSrc?.startsWith('blob:'), 'PNG uses authenticated blob: URL')

    // 3. CSV table preview + Source toggle
    await toTree()
    await tree.getByRole('treeitem', { name: 'metrics.csv', exact: true }).click()
    const csvView = panel.locator('[data-preview="csv"]')
    await csvView.waitFor({ timeout: 10000 })
    await waitFor(async () => (await csvView.innerText()).includes('Orca-RL'), 'CSV table displays cells')
    await panel.getByRole('button', { name: 'View source', exact: true }).click()
    await panel.locator('[data-preview="code"]').waitFor({ timeout: 5000 })

    // 4. Jupyter Notebook (.ipynb) preview
    await toTree()
    await tree.getByRole('treeitem', { name: 'eval.ipynb', exact: true }).click()
    const nbView = panel.locator('[data-preview="ipynb"]')
    await nbView.waitFor({ timeout: 10000 })
    await waitFor(async () => (await nbView.innerText()).includes('nb-output-42'), 'Jupyter notebook displays cell outputs')
  })

  await check('clicking file://, relative, and inline-code file citations in chat auto-opens the closed right sidebar', async () => {
    // Close the sidebar first to prove clicking a chat citation auto-opens it!
    await toggle.click()
    await waitFor(async () => (await panel.count()) === 0, 'sidebar closed before citation click')
    await append('ses_unsup', [
      { kind: 'tool_call_started', callId: 'read_tw', tool: 'Read', toolKind: 'read', input: JSON.stringify({ file_path: '/repo/src/textworld_env_cache.py' }) },
      { kind: 'tool_call_ended', callId: 'read_tw', result: 'ok', content: [{ type: 'text', text: 'read ok' }] },
      { kind: 'turn_started', turn: 2 },
      {
        kind: 'text_delta',
        text: 'Gap 3: see [experiments/memory/README.md](file:///repo/experiments/memory/README.md), [project_handoff.md](project_handoff.md), and `textworld_env_cache.py`.',
        messageId: 'cite-1',
      },
      { kind: 'text_end', id: 'cite-1' },
      { kind: 'turn_ended', turn: 2, outcome: { kind: 'completed' } },
    ])
    const fileUriBtn = page.locator('.chat-scroll button', { hasText: 'experiments/memory/README.md' }).first()
    await fileUriBtn.waitFor({ timeout: 10000 })
    // Must be rendered as a semantic file button, NOT a raw `<a href="file://...">` URL link!
    assert.equal(await page.locator('.chat-scroll a[href^="file:"]').count(), 0, 'file:// links are normalized to semantic file buttons')
    await fileUriBtn.click()
    await panel.waitFor({ timeout: 10000 })
    await waitFor(async () => (await panel.getAttribute('data-tab')) === 'files', 'citation click opens Files tab')
    await waitFor(async () => (await panelText()).includes('Opened via file:// citation!'), 'file:// citation loaded in sidebar')

    // Relative link resolves against session cwd (`/repo`)
    await page.locator('.chat-scroll button', { hasText: 'project_handoff.md' }).first().click()
    await waitFor(async () => (await panelText()).includes('Opened via relative citation!'), 'relative citation resolved via cwd')

    // Inline-code bare filename resolves against session tool paths (`/repo/src/textworld_env_cache.py`)
    await page.locator('.chat-scroll code button', { hasText: 'textworld_env_cache.py' }).first().click()
    await waitFor(async () => (await panelText()).includes('NotImplementedError'), 'inline-code file mention resolved via tool path')
  })

  await check('switching to Docs / Settings / Today and returning via sidebar Chat nav restores active session, tab, and open files without resetting', async () => {
    // ses_unsup currently has sidebar open on Files tab with multiple open files and textworld_env_cache.py active.
    // Switch to project_handoff.md and toggle Source view so we verify active pill + viewMode survive too.
    // Open files are now workspace tabs (one Files tab per opened file) instead of pills inside the Files pane.
    await wsTabbar.locator('.aa-ws-tab[data-tab-kind="files"]', { hasText: 'project_handoff.md' }).getByRole('tab').click()
    await waitFor(async () => (await panelText()).includes('Opened via relative citation!'), 'switched pill to project_handoff.md')
    await panel.getByRole('button', { name: 'View source', exact: true }).click()
    await panel.locator('[data-preview="code"]').waitFor({ timeout: 5000 })

    // Navigate away via left sidebar: Docs -> Settings -> Home -> Chat.
    await page.locator('.side-item', { hasText: 'Docs' }).click()
    await waitFor(async () => page.url().includes('#/docs'), 'navigated to Docs')
    await page.locator('.side-item', { hasText: 'Settings' }).click()
    await waitFor(async () => page.url().includes('#/settings'), 'navigated to Settings')
    await page.locator('.side-item', { hasText: 'Home' }).click()
    await waitFor(async () => page.url().includes('#/today'), 'navigated to Home')
    await page.locator('.side-item', { hasText: 'Chat' }).click()
    await waitFor(async () => page.url().includes('#/chat/ses_unsup'), 'Chat nav restored ses_unsup route instead of resetting to default session')

    await panel.waitFor({ timeout: 10000 })
    assert.equal(await panel.getAttribute('data-tab'), 'files', 'sidebar stayed on Files tab')
    assert.equal(await panel.locator('.cx-file-view:visible').getAttribute('data-path'), '/repo/project_handoff.md', 'active open file restored')
    assert.equal(await panel.locator('[data-preview="code"]').count(), 1, 'Source view mode restored')
    assert.ok((await wsTabbar.locator('.aa-ws-tab[data-tab-kind="files"]').count()) >= 3, 'all open file tabs preserved')
    assert.equal(await panel.locator('.orca-fe-source-pill').count(), 0, 'no source pill after returning')
  })

  await check('switching back and forth between ses_insp and ses_unsup restores each session independently (zero cross-overwrite or subagent hijack) and survives reload', async () => {
    // Switch from ses_unsup to ses_insp via session list click (real user click).
    await page.locator('.chat-session-item[data-session="ses_insp"] .chat-session-row').click()
    await waitFor(async () => page.url().includes('#/chat/ses_insp'), 'switched to ses_insp')
    await page.getByText('Root answer', { exact: true }).waitFor({ timeout: 10000 })
    await panel.waitFor({ timeout: 10000 })
    // Earlier in ses_insp we left off inside Subagents detail ("Batch worker").
    await waitFor(async () => (await panel.getAttribute('data-tab')) === 'subagents', 'ses_insp restored Subagents tab independently of ses_unsup')
    await waitFor(async () => (await panelText()).includes('Batch worker'), 'ses_insp restored selected subagent detail')
    // Switch ses_insp to Files tab (which previously opened /repo/src/app.ts, out/report.md, src/demo.ts).
    // Each opened file is its own workspace tab now; select the one that shows app.ts.
    await wsTabbar.locator('.aa-ws-tab[data-tab-kind="files"]', { hasText: 'app.ts' }).getByRole('tab').click()
    await waitFor(async () => (await panel.getAttribute('data-tab')) === 'files', 'ses_insp switched to Files')
    const insTabs = await wsTabbar.locator('.aa-ws-tab').allInnerTexts()
    assert.ok(!insTabs.some((x) => x.includes('project_handoff.md')), 'ses_unsup file tabs never bleed into ses_insp: ' + insTabs.join(' | '))
    await waitFor(async () => (await panel.locator('.cx-file-view:visible').getAttribute('data-path')) === '/repo/src/app.ts', 'ses_insp restored its own active file /repo/src/app.ts')
    assert.ok(!(await panelText()).includes('project_handoff.md'), 'ses_unsup files never bleed into ses_insp')

    // Switch back to ses_unsup: must restore ses_unsup's project_handoff.md in Source mode!
    await page.locator('.chat-session-item[data-session="ses_unsup"] .chat-session-row').click()
    await waitFor(async () => page.url().includes('#/chat/ses_unsup'), 'switched back to ses_unsup')
    await page.getByText('Unsupported root answer', { exact: true }).waitFor({ timeout: 10000 })
    await panel.waitFor({ timeout: 10000 })
    assert.equal(await panel.getAttribute('data-tab'), 'files')
    await waitFor(async () => (await panel.locator('.cx-file-view:visible').getAttribute('data-path')) === '/repo/project_handoff.md', 'ses_unsup restored project_handoff.md')
    assert.equal(await panel.locator('[data-preview="code"]').count(), 1, 'ses_unsup restored Source view mode')

    // Switch back to ses_insp again and wait >1s to prove initial /subagents refresh does NOT hijack Files tab!
    await page.locator('.chat-session-item[data-session="ses_insp"] .chat-session-row').click()
    await waitFor(async () => page.url().includes('#/chat/ses_insp'), 'switched to ses_insp again')
    await page.getByText('Root answer', { exact: true }).waitFor({ timeout: 10000 })
    await sleep(1000)
    assert.equal(await panel.getAttribute('data-tab'), 'files', 'returning to ses_insp keeps Files tab (not hijacked by historical /subagents)')
    assert.equal(await panel.locator('.cx-file-view:visible').getAttribute('data-path'), '/repo/src/app.ts', 'ses_insp still shows /repo/src/app.ts')

    // Full page reload while sidebar is OPEN on ses_unsup restores visible panel + open file!
    await page.locator('.chat-session-item[data-session="ses_unsup"] .chat-session-row').click()
    await page.getByText('Unsupported root answer', { exact: true }).waitFor({ timeout: 10000 })
    await waitFor(async () => (await panel.locator('.cx-file-view:visible').getAttribute('data-path')) === '/repo/project_handoff.md', 'on ses_unsup before reload')
    await page.reload()
    await page.locator('.chat-scroll').waitFor({ timeout: 15000 })
    await panel.waitFor({ timeout: 10000 })
    assert.equal(await panel.getAttribute('data-tab'), 'files', 'open sidebar state survived reload via stableHubKey')
    await waitFor(async () => (await panel.locator('.cx-file-view:visible').getAttribute('data-path')) === '/repo/project_handoff.md', 'active open file survived reload')
    await waitFor(async () => (await panelText()).includes('Project Handoff'), 'open file body re-fetched after reload')
  })

  await check('mobile viewport (390x844, zh locale): clean file preview without "由你打开", page return & multi-session isolation match desktop', async () => {
    const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' })
    try {
      await mCtx.addInitScript(({ token }) => {
        localStorage.setItem('aa.hub', JSON.stringify({ url: location.origin, token }))
        localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'zh' }))
      }, { token })
      const mPage = await mCtx.newPage()
      // The phone roster lists keepers; plain device sessions sit in its collapsible "backstage" drawer.
      const pickPhoneSession = async (sid) => {
        const direct = mPage.locator(`.ph-session[data-session="${sid}"]`)
        if (await direct.count()) { await direct.first().click(); return }
        const row = mPage.locator(`[data-worker-session="${sid}"]`)
        if (!(await row.count())) await mPage.locator('.ph-roster-backstage-toggle').click()
        await row.first().click()
      }
      mPage.on('pageerror', (e) => { errors.push('mobile: ' + e.message); console.log('PAGEERROR(mobile)', e.message) })

      // 1. Open ses_insp on phone and click a file path -> modal opens with OrcaFilePreviewPane and ZERO "由你打开".
      await mPage.goto(base + '/#/chat/ses_insp')
      const pathLink = mPage.locator('.chat-scroll .cx-path-link', { hasText: 'src/demo.ts' }).first()
      await pathLink.waitFor({ timeout: 15000 })
      await pathLink.click()
      const modal = mPage.locator('[data-testid="chat-mobile-file-preview"]')
      await modal.waitFor({ timeout: 10000 })
      await waitFor(async () => (await modal.innerText()).includes('device read: src/demo.ts'), 'mobile preview loaded file body')
      const modalText = await modal.innerText()
      assert.equal(await modal.locator('.orca-fe-source-pill').count(), 0, 'mobile preview has no source pill')
      assert.ok(!modalText.includes('由你打开') && !modalText.includes('Agent 展示给你') && !modalText.includes('Opened by you'), 'mobile preview omits "由你打开"')

      // 2. Leave ses_insp to Docs, then tap bottom Chat ("管家") tab -> returns straight to #/chat/ses_insp with preview still open!
      await mPage.evaluate(() => { location.hash = '#/docs' })
      await waitFor(async () => mPage.url().includes('#/docs'), 'mobile navigated to Docs')
      // The phone Chat tab is labelled "管家" (keepers) in the current mobile vocabulary.
      // In the default phone "roster" layout that tab always lands on the roster root (App.tsx goNav); re-entering
      // ses_insp from there must bring back its still-open preview.
      await mPage.locator('.tabbar .tab', { hasText: '管家' }).click()
      await waitFor(async () => /#\/chat$/.test(mPage.url()), 'mobile Chat tab opened the roster root')
      await pickPhoneSession('ses_insp')
      await waitFor(async () => mPage.url().includes('#/chat/ses_insp'), 'mobile re-entered ses_insp')
      await modal.waitFor({ timeout: 10000 })
      assert.ok((await modal.innerText()).includes('device read: src/demo.ts'), 'mobile preview stayed open after Docs -> Chat')

      // 3. Close preview modal -> header open-files button shows count 1.
      await mPage.locator('.sheet-head button[aria-label="关闭"]').click()
      await waitFor(async () => (await modal.count()) === 0, 'mobile modal closed')
      const filesBtn = mPage.locator('[data-testid="phone-open-files"]')
      await filesBtn.waitFor({ timeout: 5000 })
      assert.equal((await filesBtn.innerText()).trim(), '1', 'PhoneConvBar shows 1 open file')

      // 4. Back to list -> enter ses_unsup -> open project_handoff.md (kept open) -> back to list -> switch back to ses_insp & ses_unsup.
      await mPage.locator('.ph-conv-bar .phone-back').click()
      await waitFor(async () => /#\/chat$/.test(mPage.url()), 'mobile backed to chat list')
      await pickPhoneSession('ses_unsup')
      await waitFor(async () => mPage.url().includes('#/chat/ses_unsup'), 'mobile entered ses_unsup')
      assert.equal(await modal.count(), 0, 'ses_unsup starts without ses_insp modal')
      assert.equal(await filesBtn.count(), 0, 'ses_unsup has 0 open files initially')
      await mPage.locator('.chat-scroll button', { hasText: 'project_handoff.md' }).first().click()
      await modal.waitFor({ timeout: 10000 })
      await waitFor(async () => (await modal.innerText()).includes('Opened via relative citation!'), 'ses_unsup opened project_handoff.md')
      assert.ok(!(await modal.innerText()).includes('由你打开'), 'ses_unsup mobile preview has no "由你打开"')

      // 5. Switch to ses_insp -> modal stays closed (as user left it), header badge still shows 1, tap reopens src/demo.ts!
      await mPage.evaluate(() => { location.hash = '#/chat/ses_insp' })
      await waitFor(async () => mPage.url().includes('#/chat/ses_insp'), 'mobile switched to ses_insp')
      await filesBtn.waitFor({ timeout: 10000 })
      assert.equal(await modal.count(), 0, 'ses_insp respects closed modal state')
      assert.equal((await filesBtn.innerText()).trim(), '1', 'ses_insp kept its open file')
      await filesBtn.click()
      await modal.waitFor({ timeout: 10000 })
      await waitFor(async () => (await modal.innerText()).includes('device read: src/demo.ts'), 'reopened ses_insp file via PhoneConvBar button')

      // 6. Switch back to ses_unsup -> restores its open modal on project_handoff.md!
      await mPage.evaluate(() => { location.hash = '#/chat/ses_unsup' })
      await waitFor(async () => mPage.url().includes('#/chat/ses_unsup'), 'mobile switched back to ses_unsup')
      await modal.waitFor({ timeout: 10000 })
      await waitFor(async () => (await modal.innerText()).includes('Opened via relative citation!'), 'ses_unsup restored open preview modal')
    } finally {
      await mCtx.close()
    }
  })

  await check('below 1100px the panel and its toggle are not rendered', async () => {
    await page.setViewportSize({ width: 900, height: 800 })
    await waitFor(async () => (await panel.count()) === 0, 'panel hidden on a narrow viewport')
    assert.equal(await toggle.count(), 0, 'no toggle below the breakpoint')
    assert.equal(await page.evaluate(() => localStorage.getItem('aa.inspector.v1') !== null), true, 'state is kept, not erased')
    await page.setViewportSize({ width: 1280, height: 900 })
    await panel.waitFor({ timeout: 10000 })
  })

  await check('desktop multi-tab browser opens chat URLs (Markdown, CJK bare, inline-code, user msg), supports tab add/switch/close, target=_blank, and session switch', async () => {
    // Append messages with URLs to both ses_unsup and ses_insp before launching the desktop-bridge context.
    await append('ses_unsup', [
      { kind: 'user_message', input: '请帮我看看 https://docs.example.org/guide，谢谢', evidence: 'conversation' },
      { kind: 'turn_started', turn: 3 },
      {
        kind: 'text_delta',
        text: 'Check [Orca Repo](https://github.com/stablyai/orca), 文档地址：https://example.com/spec。以及 `https://api.example.com/v1` 。',
        messageId: 'url-msg-1',
      },
      { kind: 'text_end', id: 'url-msg-1' },
      { kind: 'turn_ended', turn: 3, outcome: { kind: 'completed' } },
    ])
    await append('ses_insp', [
      { kind: 'turn_started', turn: 2 },
      {
        kind: 'text_delta',
        text: 'Session two link: [Example Two](https://second.example.com/home)',
        messageId: 'url-msg-2',
      },
      { kind: 'text_end', id: 'url-msg-2' },
      { kind: 'turn_ended', turn: 2, outcome: { kind: 'completed' } },
    ])

    // First verify pure Web mode (without window.aaBrowser): chat HTTP links stay native target=_blank and do NOT steal sidebar.
    await waitFor(async () => (await page.locator('.chat-scroll a[href="https://example.com/spec"]').count()) === 1, 'CJK bare URL stripped trailing 。 into clean href')
    const webAnchor = page.locator('.chat-scroll a[href="https://github.com/stablyai/orca"]').first()
    assert.equal(await webAnchor.getAttribute('target'), '_blank', 'pure web mode preserves target=_blank')

    // Now test Desktop Electron mode with a realistic window.aaBrowser bridge stub.
    const dCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' })
    try {
      await dCtx.addInitScript(({ token }) => {
        localStorage.setItem('aa.hub', JSON.stringify({ url: location.origin, token }))
        localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'en' }))
        const tabs = new Map()
        const listeners = new Set()
        const calls = { open: [], navigate: [], layout: [], close: [] }
        const emit = (ev) => { for (const fn of [...listeners]) fn(ev) }
        const makeState = (t) => ({ id: t.id, url: t.url, title: t.title, loading: false, canBack: false, canForward: false, error: null })
        window.__browserLog = calls
        window.__browserEmit = emit
        window.aaBrowser = {
          async open({ id, url = '' }) {
            const norm = url ? new URL(url.includes('://') ? url : `https://${url}`).href : ''
            const title = norm ? `Title ${new URL(norm).hostname}` : ''
            const tab = { id, url: norm, title }
            tabs.set(id, tab)
            calls.open.push({ id, url: norm })
            return { ok: true, value: makeState(tab) }
          },
          async navigate({ id, url }) {
            const norm = new URL(url.includes('://') ? url : `https://${url}`).href
            const tab = tabs.get(id) ?? { id, url: norm, title: '' }
            tab.url = norm
            tab.title = `Title ${new URL(norm).hostname}`
            tabs.set(id, tab)
            calls.navigate.push({ id, url: norm })
            return { ok: true, value: makeState(tab) }
          },
          async action({ id }) {
            const tab = tabs.get(id)
            return tab ? { ok: true, value: makeState(tab) } : { ok: false, error: { code: 'E_BROWSER_CLOSED' } }
          },
          async layout({ id, visible, bounds }) {
            calls.layout.push({ id, visible, bounds })
            return { ok: true, value: undefined }
          },
          async state({ id }) {
            const tab = tabs.get(id)
            return tab ? { ok: true, value: makeState(tab) } : { ok: false, error: { code: 'E_BROWSER_CLOSED' } }
          },
          async close({ id }) {
            tabs.delete(id)
            calls.close.push({ id })
            return { ok: true, value: undefined }
          },
          onEvent(cb) {
            listeners.add(cb)
            return () => { listeners.delete(cb) }
          },
        }
      }, { token })

      const dPage = await dCtx.newPage()
      dPage.on('pageerror', (e) => { errors.push('desktop: ' + e.message); console.log('PAGEERROR(desktop)', e.message) })
      await dPage.goto(base + '/#/chat/ses_unsup')
      const dPanel = dPage.locator('[data-testid="inspector"]')
      // Browser pages are workspace tabs (kind "browser") in the shared tab strip, not a strip inside a Browser pane.
      const dTabItems = dPage.locator('[data-testid="workspace-tabbar"] .aa-ws-tab[data-tab-kind="browser"]')
      const dSelected = (i) => dTabItems.nth(i).getByRole('tab').getAttribute('aria-selected')
      const bridgeIdFor = (host) => dPage.evaluate((h) => window.__browserLog.open.concat(window.__browserLog.navigate).find((o) => o.url.includes(h))?.id, host)
      await dPage.locator('.chat-scroll a[href="https://github.com/stablyai/orca"]').first().waitFor({ timeout: 15000 })
      assert.equal(await dPanel.count(), 0, 'desktop sidebar starts closed before clicking URL')

      // 1. Clicking Markdown link auto-opens sidebar on Browser and creates Tab 1.
      await dPage.locator('.chat-scroll a[href="https://github.com/stablyai/orca"]').first().click()
      await dPanel.waitFor({ timeout: 10000 })
      await waitFor(async () => (await dPanel.getAttribute('data-tab')) === 'browser', 'URL click opens Browser tab')
      await waitFor(async () => (await dTabItems.count()) === 1, 'first URL creates 1 tab (reusing blank slot)')
      await waitFor(async () => (await dTabItems.nth(0).innerText()).includes('Title github.com'), 'Tab 1 receives page title')

      // 2. Clicking CJK-adjacent bare URL opens Tab 2 cleanly WITHOUT closing Tab 1.
      await dPage.locator('.chat-scroll a[href="https://example.com/spec"]').first().click()
      await waitFor(async () => (await dTabItems.count()) === 2, 'second URL opens Tab 2')
      await waitFor(async () => (await dSelected(1)) === 'true', 'Tab 2 is active')
      assert.equal(await dPage.evaluate(() => window.__browserLog.close.length), 0, 'opening Tab 2 does NOT close Tab 1')

      // 3. Clicking inline-code URL opens Tab 3.
      await dPage.locator('.chat-scroll code a[href="https://api.example.com/v1"]').first().click()
      await waitFor(async () => (await dTabItems.count()) === 3, 'inline-code URL opens Tab 3')

      // 4. Clicking URL inside User message bubble opens Tab 4.
      await dPage.locator('.chat-scroll .cx-user-link[href="https://docs.example.org/guide"]').first().click()
      await waitFor(async () => (await dTabItems.count()) === 4, 'user message URL opens Tab 4')

      // 5. Re-clicking Tab 1's URL focuses existing Tab 1 without duplicating.
      await dPage.locator('.chat-scroll a[href="https://github.com/stablyai/orca"]').first().click()
      await waitFor(async () => (await dSelected(0)) === 'true', 'duplicate URL focuses existing Tab 1')
      assert.equal(await dTabItems.count(), 4, 'still 4 tabs after re-clicking existing URL')

      // 6. Guest target=_blank event (`kind: 'open'`) spawns Tab 5 instead of overwriting Tab 1.
      const tab1Id = await bridgeIdFor('github.com')
      assert.ok(tab1Id, 'Tab 1 was opened through the host bridge')
      await dPage.evaluate((id) => window.__browserEmit({ id, kind: 'open', url: 'https://popup.example.com/page' }), tab1Id)
      await waitFor(async () => (await dTabItems.count()) === 5, 'guest window-open creates Tab 5')
      await waitFor(async () => (await dTabItems.nth(4).innerText()).includes('Title popup.example.com'), 'Tab 5 loads popup URL')

      // 7. `+` opens a "New tab" launcher; its Browser card turns it into blank browser Tab 6.
      await dPage.locator('[data-testid="workspace-tabbar"] [data-testid="workspace-new-tab"]').click()
      const launcherTab = dPage.locator('[data-testid="workspace-tabbar"] .aa-ws-tab[data-tab-kind="launcher"]')
      await waitFor(async () => (await launcherTab.count()) === 1 && (await launcherTab.innerText()).includes('New tab'), '+ button opens a New tab launcher')
      await dPage.getByTestId('launcher-open-browser').click()
      await waitFor(async () => (await dTabItems.count()) === 6, 'launcher Browser card creates Tab 6')
      await waitFor(async () => (await dSelected(5)) === 'true', 'Tab 6 is active')

      // 8. Switching to Tab 2 then closing Tab 2 closes ONLY Tab 2 in host bridge.
      const tab2Id = await bridgeIdFor('example.com/spec')
      assert.ok(tab2Id, 'Tab 2 was opened through the host bridge')
      await dTabItems.nth(1).getByRole('tab').click()
      await waitFor(async () => (await dSelected(1)) === 'true', 'clicked Tab 2 becomes active')
      await dTabItems.nth(1).getByTestId('workspace-tab-close').click()
      await waitFor(async () => (await dTabItems.count()) === 5, 'closing Tab 2 leaves 5 tabs')
      await waitFor(async () => (await dPage.evaluate((id) => window.__browserLog.close.some((c) => c.id === id), tab2Id)), 'bridge.close called for Tab 2')

      // 9. Switching session cleanly closes old session views and allows clicking a URL in the new session,
      //    and returning to ses_unsup restores its 5 browser tabs independently of ses_insp.
      await dPage.goto(base + '/#/chat/ses_insp')
      const ses2Link = dPage.locator('.chat-scroll a[href="https://second.example.com/home"]').first()
      await ses2Link.waitFor({ timeout: 15000 })
      await ses2Link.click()
      await waitFor(async () => (await dPanel.getAttribute('data-tab')) === 'browser', 'session 2 URL opens Browser tab')
      await waitFor(async () => (await dTabItems.count()) === 1 && (await dTabItems.nth(0).innerText()).includes('Title second.example.com'), 'session 2 opens fresh Tab 1 for second.example.com')

      await dPage.locator('.chat-session-item[data-session="ses_unsup"] .chat-session-row').click()
      await waitFor(async () => (await dPanel.getAttribute('data-tab')) === 'browser', 'returning to ses_unsup restores Browser tab')
      await waitFor(async () => (await dTabItems.count()) === 5, 'ses_unsup restored all 5 browser tabs')
      await waitFor(async () => (await dTabItems.nth(0).innerText()).includes('Title github.com'), 'ses_unsup Tab 1 URL preserved')
    } finally {
      await dCtx.close()
    }
  })

  await check('no page errors during the whole inspector flow', async () => {
    assert.deepEqual(errors, [])
  })
} catch (e) {
  console.error(e.stack)
  process.exitCode = 1
} finally {
  dev?.close()
  await browser?.close()
  server?.closeAllConnections?.()
  if (server) await new Promise((r) => server.close(r))
  await core?.stop()
  await pg?.stop()
  rmSync(root, { recursive: true, force: true })
  const passed = checks.filter((c) => c.status === 'PASS').length
  for (const c of checks) console.log(`${c.status} ${c.name} (${c.ms}ms)${c.error ? ' — ' + c.error : ''}`)
  console.log(`\n${passed}/${checks.length} PASS · runtime ${((Date.now() - started) / 1000).toFixed(1)}s`)
}
