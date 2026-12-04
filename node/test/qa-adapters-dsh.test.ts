/**
 * Deep adversarial QA regression suite for DSH host (`node/src/dsh/host.ts`)
 * and OAR adapter (`node/src/adapters/oar.ts`).
 * Uses a self-contained local fake DSH child process on ephemeral loopback port 0.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scriptedRuntime } from '@botiverse/oar/testing'
import { DshHost, type FeedEvent } from '../src/dsh/host.ts'
import { createOarAdapter, appendOarAttachmentNotes } from '../src/adapters/oar.ts'
import type { SessionEventDraft } from '@anywhereai/protocol'

function makeTmp(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `aa-qa-${prefix}`)))
}

async function waitFor(pred: () => boolean, ms = 5_000, label = 'timeout'): Promise<void> {
  const deadline = Date.now() + ms
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

const FAKE_DSH_HOST_SRC = `
import { createServer } from 'node:http'

const cookieToken = 'dsh_sess_secret_98765'
const launchToken = 'LAUNCH_SECRET_TOKEN_XYZ'
let boundPort = 0
let feedConnections = 0
let mcpSyncPayloads = []

const server = createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1:' + boundPort)
  if (u.pathname === '/launch') {
    if (u.searchParams.get('token') !== launchToken) {
      res.writeHead(403); res.end('bad token'); return
    }
    res.writeHead(303, { 'Set-Cookie': 'dsh_sid=' + cookieToken + '; HttpOnly; Path=/', Location: '/' })
    res.end()
    return
  }
  if ((req.headers.cookie || '').indexOf('dsh_sid=' + cookieToken) === -1) {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
    return
  }
  if (u.pathname === '/api/bot' && req.method === 'POST') {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (body.endpoint === 'hello') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, value: { api: 1, feedConnections, mcpSyncCount: mcpSyncPayloads.length } }))
      return
    }
    if (body.endpoint === 'get-mcp-sync') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, value: mcpSyncPayloads }))
      return
    }
    if (body.endpoint === 'fail-op') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'permission denied' }))
      return
    }
    if (body.endpoint === 'crash-now') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, value: 'crashing' }))
      setTimeout(() => process.exit(42), 20)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, value: { echoed: body.endpoint } }))
    return
  }
  if (u.pathname === '/api/bot/feed') {
    feedConnections++
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    if (feedConnections === 1) {
      // 1) CRLF framed event + multi-line data payload (standard SSE joins data lines with \\n)
      res.write('event: hello\\r\\ndata: {"seq":1,\\r\\ndata: "note":"crlf-multiline"}\\r\\n\\r\\n')
      // 2) No-space colon format per SSE spec
      res.write('event:ping\\ndata:{"ok":true}\\n\\n')
      // Force drop after 30ms to test automatic reconnect + resync!
      setTimeout(() => res.end(), 30)
    } else {
      res.write('event: stream\\ndata: {"reconnected":true}\\n\\n')
    }
    return
  }
  res.writeHead(404); res.end()
})

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'shutdown') {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 200).unref()
  } else if (msg.type === 'request' && msg.method === 'mcp.sync') {
    if (process.env.FAKE_DSH_CRASH_ON_IPC === '1') {
      process.exit(9)
    }
    mcpSyncPayloads.push(msg.params)
    process.send?.({ type: 'response', id: msg.id, value: { applied: true } })
  }
})

server.listen(0, '127.0.0.1', () => {
  const addr = server.address()
  boundPort = typeof addr === 'object' && addr ? addr.port : 0
  console.log('ready url=http://127.0.0.1:' + boundPort + '/launch?token=' + launchToken)
  process.send?.({ type: 'ready', url: 'http://127.0.0.1:' + boundPort + '/launch?token=' + launchToken })
})
`

test('DshHost: coalesced start, token redaction, CRLF & multi-line SSE parsing, reconnect resync, MCP sync replay, and crash cleanup', async () => {
  const dir = makeTmp('dsh-host-qa-')
  const entry = join(dir, 'fake-dsh-host.mjs')
  writeFileSync(entry, FAKE_DSH_HOST_SRC, 'utf8')
  const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = []
  const host = new DshHost({
    hostEntry: entry,
    installDir: dir,
    nodeExecutable: process.execPath,
    dataDir: join(dir, 'data'),
    workspaceDir: join(dir, 'ws'),
    isolateHome: true,
    startTimeoutMs: 5_000,
    stopGraceMs: 2_000,
    log: (level, msg, fields) => logs.push({ level, msg, fields }),
  })

  try {
    // Cache MCP sync before start -> MUST replay automatically once host becomes ready
    await host.sendMcpSync({ version: 1, servers: [], bindings: [] } as any)
    assert.equal(host.state(), 'stopped')

    // Concurrent start() calls coalesce into ONE start
    await Promise.all([host.start(), host.start()])
    assert.equal(host.state(), 'ready')
    assert.match(host.origin() ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)

    // Token must be redacted in stdout logs
    const joinedLogs = JSON.stringify(logs)
    assert.equal(joinedLogs.includes('LAUNCH_SECRET_TOKEN_XYZ'), false, 'launch token must be redacted from logs')
    assert.ok(joinedLogs.includes('<hidden>'))

    // Verify MCP sync was replayed on start
    const synced = (await host.api('get-mcp-sync')) as unknown[]
    assert.equal(synced.length, 1, 'cached mcp.sync must replay on start')

    // Native-dialog endpoints blocked
    await assert.rejects(host.api('phone-call'), /native-dialog only/)
    await assert.rejects(host.api('folder-pick'), /native-dialog only/)

    // Non-ok API reply rejects cleanly with detail
    await assert.rejects(host.api('fail-op'), (e: any) => e.detail === 'permission denied')

    // SSE feed: CRLF, multi-line data:, colon-without-space, and disconnect -> reconnect + resync!
    const events: FeedEvent[] = []
    host.onFeed((e) => events.push(e))
    host.startFeed()

    await waitFor(() => events.some((e) => e.event === 'stream'), 4_000, 'feed reconnect stream event')
    const helloEv = events.find((e) => e.event === 'hello')
    assert.deepEqual(helloEv?.data, { seq: 1, note: 'crlf-multiline' }, 'CRLF + multi-line SSE data must parse cleanly')
    const pingEv = events.find((e) => e.event === 'ping')
    assert.deepEqual(pingEv?.data, { ok: true }, 'colon-no-space SSE lines must parse cleanly')
    assert.ok(events.some((e) => e.event === 'resync'), 'reconnect after SSE drop must emit synthetic resync')

    // Trigger unexpected crash -> state becomes failed, origin cleared, api() fails fast without hitting dead port!
    await host.api('crash-now')
    await waitFor(() => host.state() === 'failed', 3_000, 'host transitions to failed on crash')
    assert.equal(host.origin(), undefined, 'unexpected crash must clear base origin')
    await assert.rejects(host.api('hello', { api: [1] }), /not started/i, 'api() after crash must fail fast instead of calling dead port')

    // Clean stop after crash
    await host.stop()
    assert.equal(host.state(), 'stopped')
  } finally {
    await host.stop().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DshHost: mid-IPC crash rejects pending sendMcpSync cleanly without hanging', async () => {
  const dir = makeTmp('dsh-ipc-crash-')
  const entry = join(dir, 'fake-dsh-host.mjs')
  writeFileSync(entry, FAKE_DSH_HOST_SRC, 'utf8')
  const host = new DshHost({
    hostEntry: entry,
    installDir: dir,
    nodeExecutable: process.execPath,
    dataDir: join(dir, 'data'),
    workspaceDir: join(dir, 'ws'),
    isolateHome: true,
    env: { FAKE_DSH_CRASH_ON_IPC: '1' },
    startTimeoutMs: 5_000,
    stopGraceMs: 1_000,
  })
  try {
    await host.start()
    await assert.rejects(
      host.sendMcpSync({ version: 2, servers: [], bindings: [] } as any),
      /exited/i,
      'pending IPC request must reject immediately when DSH child crashes',
    )
    assert.equal(host.state(), 'failed')
  } finally {
    await host.stop().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OAR adapter: scripted runtime executes turns, preserves attachment notes, and exposes honest capabilities', async () => {
  const dir = makeTmp('oar-qa-')
  const rt = scriptedRuntime({
    turn: async (t) => {
      t.say(`reply:${t.input}`)
    },
  })
  const adapter = createOarAdapter({ runtime: rt })
  try {
    assert.equal(adapter.capabilities().commands, false)
    assert.equal(adapter.capabilities().compact, false)
    assert.equal(appendOarAttachmentNotes('hello', [{ id: 'a1', name: 'spec.md', kind: 'file', localPath: '/tmp/spec.md' }]), 'hello\n[Attached file: spec.md (file) at /tmp/spec.md]')

    const s = await adapter.open({ sessionId: 'ses_oar_qa', cwd: dir })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('11111111-1111-4111-8111-111111111111', 'ping')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 3_000, 'oar turn_ended')
    assert.ok(evs.some((e) => e.kind === 'text_delta' && (e as any).text.includes('reply:ping')))
    await s.close()
    assert.equal(s.state(), 'closed')
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
