import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createClaudeAdapter } from '../src/adapters/claude.ts'

const FAKE = fileURLToPath(new URL('./fake/fake-claude.mjs', import.meta.url))
const cwd = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-cc-')))
const waitFor = async (pred: () => boolean, ms = 4000) => { const t = Date.now(); while (!pred()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)) } }
const spec = { command: process.execPath, args: [FAKE] }

test('claude adapter: prompt -> events validate against protocol schema; resume flag; env sanitised', async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-should-not-leak'
  const a = createClaudeAdapter(spec)
  const s = await a.open({ sessionId: 's1', cwd: cwd(), mode: 'write', engineRef: 'old-id' })
  const evs: SessionEventDraft[] = []
  s.onEvent((e) => evs.push(e))
  await s.prompt('11111111-1111-4111-8111-111111111111', 'hello')
  await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
  assert.equal(await s.whenEngineRef(), 'old-id-r', 'resume may mint a new id')
  for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
  assert.deepEqual(evs.map((e) => e.kind), ['user_message', 'turn_started', 'model', 'usage', 'text_delta', 'turn_ended'])
  const srcs = evs.map((e) => e.source!.seq)
  assert.deepEqual(srcs, [0, 1, 2, 3, 4, 5], 'source counter is dense and monotonic')
  assert.equal(s.state(), 'idle')
  await a.dispose()
  delete process.env.ANTHROPIC_API_KEY
})

test('claude adapter: approval round trip (allow) and deny', async () => {
  const a = createClaudeAdapter(spec)
  for (const [decision, expectResult] of [['allow_once', 'ok'], ['deny', 'failed']] as const) {
    const s = await a.open({ sessionId: `s-${decision}`, cwd: cwd() })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('22222222-2222-4222-8222-222222222222', 'NEEDTOOL')
    await waitFor(() => evs.some((e) => e.kind === 'app_request'))
    const req = evs.find((e) => e.kind === 'app_request')!
    assert.ok(SessionEventDraftSchema.safeParse(req).success)
    assert.equal(req.kind === 'app_request' && req.requestId, 'req-1')
    assert.equal(s.pendingRequests(), 1)
    assert.equal(req.kind === 'app_request' && req.options?.length, 2)
    assert.equal(await s.answer('nope', { decision: 'deny' }), false)
    assert.equal(await s.answer('req-1', { decision }), true)
    assert.equal(await s.answer('req-1', { decision }), false, 'second answer is rejected')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const end = evs.find((e) => e.kind === 'tool_call_ended')!
    assert.equal(end.kind === 'tool_call_ended' && end.result, expectResult)
    assert.equal(s.pendingRequests(), 0)
  }
  await a.dispose()
})

test('claude adapter: sub-agent events carry agentPath; steer only while running; cancel interrupts', async () => {
  const a = createClaudeAdapter(spec)
  const s = await a.open({ sessionId: 's3', cwd: cwd() })
  const evs: SessionEventDraft[] = []
  s.onEvent((e) => evs.push(e))
  assert.equal(await s.steer!('33333333-3333-4333-8333-333333333333', 'x'), false, 'idle: no steer')
  await s.prompt('44444444-4444-4444-8444-444444444444', 'SUBAGENT SLOW')
  await waitFor(() => evs.some((e) => e.kind === 'text_delta' && e.agentPath.length === 1))
  assert.deepEqual(evs.find((e) => e.agentPath.length === 1)!.agentPath, ['toolu_task'])
  assert.equal(s.canSteer(), true)
  await s.cancel()
  await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
  await a.dispose()
})

test('claude adapter: idle reclaim ends the process; blocked while a request is pending; close is SIGTERM-clean', async () => {
  const a = createClaudeAdapter(spec, { idleReclaimMs: 150 })
  const s = await a.open({ sessionId: 's4', cwd: cwd() })
  const evs: SessionEventDraft[] = []
  s.onEvent((e) => evs.push(e))
  await s.prompt('55555555-5555-4555-8555-555555555555', 'hi')
  await waitFor(() => s.state() === 'closed', 3000)
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(evs.some((e) => e.kind === 'exited'), false, 'intentional idle reclaim closes cleanly without emitting a spurious exited(signal SIGTERM) event')
  // pending approval blocks reclaim
  const s2 = await a.open({ sessionId: 's5', cwd: cwd() })
  s2.onEvent((e) => evs.push(e))
  await s2.prompt('66666666-6666-4666-8666-666666666666', 'NEEDTOOL')
  await waitFor(() => s2.pendingRequests() === 1)
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(s2.state(), 'running', 'not reclaimed while a request is pending')
  await a.dispose()
})

test('claude adapter: detect on a missing binary is found:false', async () => {
  const a = createClaudeAdapter({ command: '/nonexistent/claude' })
  assert.deepEqual(await a.detect(), { found: false, signedIn: 'unknown', probeStatus: 'missing' })
})

test('claude adapter: static catalogue fallback (aliases + effort levels) and real tool arguments (never an empty {})', async () => {
  const missing = createClaudeAdapter({ command: '/nonexistent/claude' })
  const fallback = await missing.catalog!()
  assert.equal(fallback.source, 'static')
  assert.deepEqual(fallback.models.map((m) => m.id), ['default', 'opus', 'sonnet', 'haiku'])
  assert.deepEqual(fallback.models.find((m) => m.id === 'sonnet')!.efforts, ['low', 'medium', 'high', 'max'])
  assert.equal(fallback.canSwitch, true)
  const a = createClaudeAdapter(spec)
  assert.equal(a.defaultModel!(), 'default')
  const s = await a.open({ sessionId: 's-cat', cwd: cwd(), model: 'sonnet', effort: 'high' })
  const evs: SessionEventDraft[] = []
  s.onEvent((e) => evs.push(e))
  await s.prompt('77777777-7777-4777-8777-777777777777', 'NEEDTOOL')
  await waitFor(() => evs.some((e) => e.kind === 'tool_call_started'))
  const started = evs.find((e) => e.kind === 'tool_call_started')!
  assert.ok(started.kind === 'tool_call_started' && started.input !== undefined)
  assert.deepEqual(JSON.parse((started as any).input), { command: 'rm -rf /tmp/x' })
  assert.notEqual((started as any).input, '{}')
  await waitFor(() => evs.some((e) => e.kind === 'app_request'))
  await s.answer((evs.find((e) => e.kind === 'app_request') as any).requestId, { decision: 'deny' })
  await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
  await a.dispose()
})

test('claude adapter: catalogue comes from the CLI list_models and shows concrete model versions', async () => {
  const a = createClaudeAdapter(spec)
  try {
    const cat = await a.catalog!()
    assert.equal(cat.source, 'runtime', 'the CLI answered list_models; this is a live capability, not the static fallback')
    const opus = cat.models.find((m) => m.id === 'opus')
    assert.ok(opus, 'opus alias present: ' + JSON.stringify(cat.models))
    assert.match(opus!.name, /Opus 5\.5/, 'display name keeps the human label: ' + opus!.name)
    assert.match(opus!.name, /claude-opus-5\.5/, 'display name carries the concrete version: ' + opus!.name)
    assert.deepEqual(opus!.efforts, ['low', 'medium', 'high', 'xhigh', 'max'])
    const def = cat.models.find((m) => m.id === 'default')
    assert.equal(def?.default, true)
    // A second alias for the same concrete model stays selectable (existing sessions may store it) but is labelled with
    // the alias and the concrete version, never an ambiguous duplicate.
    const haiku = cat.models.find((m) => m.id === 'haiku')
    assert.ok(haiku, 'haiku alias kept: ' + JSON.stringify(cat.models))
    assert.match(haiku!.name, /\(haiku\)/, haiku!.name)
    assert.match(haiku!.name, /claude-sonnet-5\.5/, haiku!.name)
    // listModels and catalog agree (same probe/cache)
    const list = await a.listModels()
    assert.equal(list.length, cat.models.length)
  } finally { await a.dispose() }
})
