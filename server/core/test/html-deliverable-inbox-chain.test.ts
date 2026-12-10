/**
 * End-to-end & unit regression tests for the interactive HTML deliverable -> Inbox delivery chain:
 *  1. `TurnFold` captures created/edited `.html` files from ACP `tool_call_ended.diff[]`, `tool_call_input`, and `doc_written`.
 *  2. `extractTurnDeliverablePaths` & `wakeForEvent` surface `.html` deliverables and instruct Bots to attach them via `files` (not screenshots).
 *  3. `review_request` supports `stage_to_hub: true` on `.html` files without failing with `blocked_mime` (storing safely as `application/octet-stream` while preserving `text/html` metadata on the card).
 *  4. `review_request` auto-attaches a session's verified `.html` deliverable when a Bot forgets to include it (e.g. only attached screenshots in `images`), and never duplicates when already attached.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { makeEnv, TestDevice, waitFor, stopShared, type Env } from './helpers.ts'
import { TurnFold } from '../src/digest/capture.ts'
import { extractTurnDeliverablePaths } from '../src/chief/receipts.ts'
import { wakeForEvent } from '../src/chief/wakes.ts'

const qaDataDir = (tag: string): string =>
  join(tmpdir(), `aa-html-inbox-${tag}-${randomBytes(4).toString('hex')}`)

async function pairChiefToken(env: Env): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: {
        id: 'chief-html-' + Math.random().toString(36).slice(2, 6),
        name: 'chief',
        platform: 'linux',
        os: { name: 'linux' },
        app: { name: 'test', version: '0' },
      },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  return r.deviceToken
}

async function mcpCall(env: Env, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: Math.floor(Math.random() * 100_000), method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const text = res.body?.result?.content?.[0]?.text
  assert.equal(typeof text, 'string', JSON.stringify(res.body))
  return JSON.parse(text) as Record<string, any>
}

let env: Env
let dev: TestDevice
let devId: string
let chiefToken: string
let clientReadToken: string
const nowMs = 1_765_500_000_000

const MOCK_HTML_PATH = '/tmp/bot-ui-redesign/index.html'
const MOCK_HTML_CONTENT = '<!doctype html><html><head><title>Bot UI Redesign</title></head><body><div id="app"></div><script>document.getElementById("app").textContent="Ready";</script></body></html>'
const MOCK_PNG_PATH = '/tmp/bot-ui-redesign/preview.png'

before(async () => {
  env = await makeEnv(
    {
      AA_DATA_DIR: qaDataDir('core'),
      AA_CONNECTORS_AUTOSTART: 'false',
      AA_EXTRACT_ENABLED: 'false',
      AA_RPC_TIMEOUT_MS: '2000',
    },
    { chiefNow: () => nowMs, docNow: () => nowMs },
  )
  env.hub.proactive?.stop()

  const dp = await env.pairDevice('html-dev', 'device')
  devId = dp.deviceId
  dev = new TestDevice(env, dp.token, 'html-dev')
  dev.handlers.set('node.file.stat', (p: Record<string, unknown>) => {
    const reqPath = String(p['path'] ?? '')
    if (reqPath === MOCK_HTML_PATH) {
      return { path: reqPath, kind: 'file', size: Buffer.byteLength(MOCK_HTML_CONTENT, 'utf8'), mtimeMs: nowMs, mimeType: 'text/html; charset=utf-8' }
    }
    if (reqPath === MOCK_PNG_PATH) {
      return { path: reqPath, kind: 'file', size: 128, mtimeMs: nowMs, mimeType: 'image/png' }
    }
    throw new Error('ENOENT')
  })
  dev.handlers.set('node.file.read_chunk', (p: Record<string, unknown>) => {
    const reqPath = String(p['path'] ?? '')
    const buf = Buffer.from(reqPath === MOCK_HTML_PATH ? MOCK_HTML_CONTENT : 'PNG', 'utf8')
    const offset = Number(p['offset'] ?? 0)
    const length = Number(p['length'] ?? buf.length)
    const slice = buf.subarray(offset, offset + length)
    return {
      path: reqPath,
      offset,
      bytesRead: slice.length,
      size: buf.length,
      mtimeMs: nowMs,
      eof: offset + slice.length >= buf.length,
      contentBase64: slice.toString('base64'),
    }
  })
  await dev.connect()
  await waitFor(() => env.hub.isOnline(devId))
  await env.db.query(
    `INSERT INTO device_agent_tier (device_id, tier, updated_at, updated_by)
     VALUES ($1, 'act', $2, 'test')
     ON CONFLICT (device_id) DO UPDATE SET tier = EXCLUDED.tier, updated_at = EXCLUDED.updated_at`,
    [devId, nowMs],
  )

  chiefToken = await pairChiefToken(env)
  clientReadToken = (await env.pairDevice('html-client', 'client', 'read')).token
})

after(async () => {
  await dev?.close()
  await env?.close()
  await stopShared()
})

test('TurnFold captures edited/created .html paths from ACP diff, tool_call_input, and doc_written', () => {
  const fold = new TurnFold()
  fold.feed({ seq: 1, kind: 'user_message', payload: { input: '做一版可交互原型' }, agentPath: [], receivedAt: 1000 })
  // ACP write_file started without locations; path arrives later via tool_call_input and tool_call_ended.diff
  fold.feed({ seq: 2, kind: 'tool_call_started', payload: { callId: 'c1', tool: 'write_file', toolKind: 'edit' }, agentPath: [], receivedAt: 1001 })
  fold.feed({ seq: 3, kind: 'tool_call_input', payload: { callId: 'c1', input: JSON.stringify({ Path: '/work/demo/index.html' }) }, agentPath: [], receivedAt: 1002 })
  fold.feed({ seq: 4, kind: 'tool_call_ended', payload: { callId: 'c1', result: 'ok', diff: [{ path: '/work/demo/styles.css' }] }, agentPath: [], receivedAt: 1003 })
  fold.feed({ seq: 5, kind: 'doc_written', payload: { path: 'reports/ui-review.html' }, agentPath: [], receivedAt: 1004 })
  fold.feed({ seq: 6, kind: 'text_delta', payload: { messageId: 'm1', text: '可以点开 index.html 体验交互原型。' }, agentPath: [], receivedAt: 1005 })
  fold.feed({ seq: 7, kind: 'turn_ended', payload: { outcome: { kind: 'done' } }, agentPath: [], receivedAt: 1006 })

  const facts = fold.result()
  assert.ok(facts)
  assert.ok(facts.files.paths.includes('/work/demo/index.html'))
  assert.ok(facts.files.paths.includes('/work/demo/styles.css'))
  assert.ok(facts.files.paths.includes('reports/ui-review.html'))
})

test('extractTurnDeliverablePaths & wakeForEvent surface interactive HTML deliverables and warn against screenshot substitution', () => {
  const extracted = extractTurnDeliverablePaths(
    ['/repo/src/app.ts', '/repo/node_modules/x/index.html', '/tmp/proto/index.html', '/repo/web/public/html-sandbox.html'],
    '你可以先点开 [index.html](file:///tmp/proto/index.html) 体验全部方案。',
  )
  assert.deepEqual(extracted.htmlDeliverables, ['/tmp/proto/index.html'])
  assert.deepEqual(extracted.deliverableFiles, ['/tmp/proto/index.html'])

  const wake = wakeForEvent({
    id: 42,
    at: nowMs,
    kind: 'turn_done',
    sessionId: 'ses_1',
    summary: 'Delivery req_1 completed (done)',
    replySummary: '原型已完成',
    details: {
      receipt: true,
      replyTo: 'chief',
      outcome: 'done',
      htmlDeliverables: ['/tmp/proto/index.html'],
      deliverableFiles: ['/tmp/proto/index.html'],
    },
  })
  assert.ok(wake)
  assert.match(wake.text, /\[可交互 HTML 交付物\].*\/tmp\/proto\/index\.html/)
  assert.match(wake.text, /严禁用静态截图（images）代替可交互 HTML/)
})

test('review_request supports stage_to_hub=true on .html files safely as application/octet-stream while keeping text/html card metadata', async () => {
  const data = await mcpCall(env, chiefToken, 'review_request', {
    title: '交互式原型验收（Hub 托管）',
    result: '已完成可交互 HTML 原型，已托管到中枢供离线预览。',
    device: devId,
    files: [{ path: MOCK_HTML_PATH, title: '多方案交互原型', stage_to_hub: true }],
  })
  assert.equal(data.ok, true, `unexpected error payload: ${JSON.stringify(data)}`)
  const f = data.acceptance?.files?.[0] as { attachmentId?: string; mimeType?: string; path?: string } | undefined
  assert.ok(f?.attachmentId, `expected staged attachmentId, got ${JSON.stringify(data)}`)
  assert.equal(f.path, MOCK_HTML_PATH)
  assert.equal(f.mimeType, 'text/html; charset=utf-8')

  // Verify Hub serves the staged HTML attachment safely (never inline text/html XSS on direct URL)
  const dl = await fetch(`${env.base}/api/v1/attachments/${f.attachmentId}`, {
    headers: { authorization: `Bearer ${clientReadToken}` },
  })
  assert.equal(dl.status, 200)
  assert.equal(dl.headers.get('content-type'), 'application/octet-stream')
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(dl.headers.get('content-security-policy'), "default-src 'none'")
  assert.match(dl.headers.get('content-disposition') ?? '', /^attachment;/)
  assert.equal(await dl.text(), MOCK_HTML_CONTENT)
})

test('review_request NEVER blindly auto-attaches .html deliverables (v4 D); explicit relative path normalizes against cwd cleanly', async () => {
  const sid = 'ses_html_auto_' + randomBytes(4).toString('hex')
  await env.store.upsertSession(devId, {
    id: sid,
    agentId: 'claude-code',
    title: 'Bot 创建与右键菜单的 UI 重设计（多方案）',
    cwd: '/tmp/bot-ui-redesign',
    state: 'idle',
    startedBy: 'you',
    writes: true,
    createdAt: nowMs,
    lastAt: nowMs,
  })
  // Seed a completed digest turn where execution agent created and mentioned index.html
  await env.db.query(
    `INSERT INTO session_digest_entry (
       session_id, turn, query_origin, query_text, query_summary, reply_text, reply_summary,
       reply_len, reply_truncated, outcome, files_touched, tools_used, started_at, ended_at, redacted, source
     ) VALUES ($1, 0, 'chief', '设计多方案交互原型', '设计多方案交互原型', $2, $2, $3, false, 'done', $4::jsonb, '{}'::jsonb, $5, $5, false, 'live')`,
    [
      sid,
      '你可以先点开 index.html 挨个点几下，告诉我你选哪一版。',
      30,
      JSON.stringify({ paths: [MOCK_HTML_PATH, MOCK_PNG_PATH], total: 2 }),
      nowMs,
    ],
  )

  // Bot sends only a screenshot in `images` and omits `files`: v4 D forbids blind auto-attach!
  const data = await mcpCall(env, chiefToken, 'review_request', {
    title: 'Bot UI 重设计方案待验收',
    result: '已完成三套设计方案，请验收确认。',
    session: sid,
    images: [{ device: devId, path: MOCK_PNG_PATH, caption: '预览截图' }],
  })
  assert.equal(data.auto_attached_html_files, undefined, 'v4 D forbids blind HTML auto-attach')
  assert.equal(data.acceptance.files?.length ?? 0, 0)

  // Bot explicitly attaches relative `index.html` -> server normalizes against session cwd (`/tmp/bot-ui-redesign/index.html`)!
  const updWithHtml = await mcpCall(env, chiefToken, 'review_request', {
    card: data.acceptance_id,
    reply: '已显式附带交互式 HTML 原型文件。',
    files: [{ path: 'index.html', title: '多方案交互原型' }],
  })
  assert.equal(updWithHtml.ok, true, JSON.stringify(updWithHtml))
  assert.equal(updWithHtml.acceptance.files.length, 1)
  assert.equal(updWithHtml.acceptance.files[0]?.path, MOCK_HTML_PATH)
  assert.equal(updWithHtml.acceptance.files[0]?.deviceId, devId)
  assert.equal(updWithHtml.acceptance.files[0]?.mimeType, 'text/html; charset=utf-8')

  // Updating the same card again should NOT duplicate index.html
  const updData = await mcpCall(env, chiefToken, 'review_request', {
    card: data.acceptance_id,
    reply: '已补充配色说明。',
  })
  assert.equal(updData.auto_attached_html_files, undefined)
  assert.equal(updData.acceptance.files.length, 1)
})
