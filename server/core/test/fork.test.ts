/** User-facing native session fork route (owner feedback 2026-11-22). TestDevice + derived session rows. Own work. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, ev, type Env } from './helpers.ts'

let env: Env, dev: TestDevice
let forkCalls: any[] = []
let opens: any[] = []
let forkReply: unknown = { forkRef: 'native-fork-1' }
let forkError: { code: string } | undefined

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('fk')
  dev = new TestDevice(env, p.token, 'fk')
  dev.agents = [
    { id: 'codex', kind: 'cli', name: 'Codex', state: 'ready', engine: { runtime: 'codex', model: 'x' }, capabilities: { fork: 'native', ask: ['fork', 'snapshot'], steer: true, queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true } },
    { id: 'plain', kind: 'cli', name: 'No-fork CLI', state: 'ready', engine: { runtime: 'plain', model: 'x' }, capabilities: { fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true } },
  ]
  dev.handlers.set('node.session.fork', (params: any) => { forkCalls.push(params); if (forkError) throw Object.assign(new Error('cannot fork'), forkError); return forkReply })
  dev.handlers.set('node.session.open', (p: any) => {
    opens.push(p)
    return { session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: p.startedBy ?? 'you', writes: p.writes, ...(p.cwd ? { cwd: p.cwd } : {}), ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}) } }
  })
  await dev.connect()
})
after(async () => { dev.close(); await env.close() })

const reset = (): void => { forkCalls = []; opens = []; forkReply = { forkRef: 'native-fork-1' }; forkError = undefined }

test('POST /sessions/:id/fork forks on the device and opens a NEW read-only session bound to the fork', async () => {
  reset()
  await dev.upsertSession('src1', { agentId: 'codex', title: 'Auth work' })
  const r = await env.http('POST', '/api/v1/sessions/src1/fork', { body: {} })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const session = r.body.session
  assert.notEqual(session.id, 'src1')
  assert.equal(session.agentId, 'codex')
  assert.equal(session.title, 'Auth work (fork)')
  assert.equal(session.engineRef, 'native-fork-1')
  assert.equal(session.writes, false, 'a fork never steals the source cwd write lease')
  assert.equal(session.permissionMode, 'read')
  assert.deepEqual(forkCalls, [{ sessionId: 'src1', boundary: 'last_turn_end', writes: false }])
  assert.equal(opens.length, 1)
  assert.equal(opens[0].engineRef, 'native-fork-1')
  assert.equal(opens[0].sessionId, session.id)
})

test('fork: an agent whose capability is `none` is 422 E_FORK_UNSUPPORTED with a hint (no device call)', async () => {
  reset()
  await dev.upsertSession('src2', { agentId: 'plain', title: 'Plain' })
  const r = await env.http('POST', '/api/v1/sessions/src2/fork', { body: {} })
  assert.equal(r.status, 422, JSON.stringify(r.body))
  assert.equal(r.body.error.code, 'E_FORK_UNSUPPORTED')
  assert.equal(forkCalls.length, 0)
})

test('fork: device-host errors and unknown sessions surface as real errors', async () => {
  reset()
  await dev.upsertSession('src3', { agentId: 'codex', title: 'Err' })
  forkError = { code: 'E_CONFLICT' }
  const conflict = await env.http('POST', '/api/v1/sessions/src3/fork', { body: {} })
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body))
  assert.equal(conflict.body.error.code, 'E_CONFLICT')
  const missing = await env.http('POST', '/api/v1/sessions/nope/fork', { body: {} })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'E_SESSION_NOT_FOUND')
})

test('fork clones the visible source timeline into the new session', async () => {
  reset()
  await dev.upsertSession('src4', { agentId: 'codex', title: 'History fork' })
  await dev.append('src4', [ev('src4', 'user_message', 1, { input: 'hello fork', evidence: 'conversation' })])
  const r = await env.http('POST', '/api/v1/sessions/src4/fork', { body: {} })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const snap = await env.http('GET', `/api/v1/sessions/${r.body.session.id}/snapshot`, {})
  assert.equal(snap.status, 200)
  assert.ok(snap.body.events.some((e: { kind: string }) => e.kind === 'user_message'), 'fork must render the source messages')
  assert.equal(r.body.session.lastSeq, 1)
})

test('message-level fork includes the enclosing turn end (not a permanent working state)', async () => {
  reset()
  await dev.upsertSession('src5', { agentId: 'codex', title: 'Mid-turn fork' })
  await dev.append('src5', [
    { ...ev('src5', 'user_message', 1, { input: 'hello', evidence: 'conversation' }), receivedAt: 1000 },
    { ...ev('src5', 'turn_started', 2), receivedAt: 2000 },
    { ...ev('src5', 'text_delta', 3, { text: 'answer' }), receivedAt: 3000 },
    { ...ev('src5', 'turn_ended', 4), receivedAt: 4000 },
  ])
  const r = await env.http('POST', '/api/v1/sessions/src5/fork', { body: { upToAt: 3000 } })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const snap = await env.http('GET', `/api/v1/sessions/${r.body.session.id}/snapshot`)
  assert.equal(snap.body.session.state, 'idle')
  assert.ok(snap.body.events.some((e: { kind: string }) => e.kind === 'turn_ended'), 'fork must close the copied turn')
  assert.equal(r.body.session.turnCount, 1)
  assert.equal(forkCalls[0].upToAt, 3000, 'hub must forward upToAt to node.session.fork')
})

test('fork survives early resume events on target session without seq collision and inherits model/effort/parentSessionId', async () => {
  reset()
  await dev.upsertSession('src6', { agentId: 'codex', title: 'Race fork', model: 'claude-opus-4-6', effort: 'high', engineRef: 'eng-src6' })
  await dev.append('src6', [
    { ...ev('src6', 'user_message', 1, { input: 'turn 1', evidence: 'conversation' }), receivedAt: 1000 },
    { ...ev('src6', 'turn_started', 2), receivedAt: 1100 },
    { ...ev('src6', 'text_delta', 3, { text: 'reply 1' }), receivedAt: 1200 },
    { ...ev('src6', 'turn_ended', 4), receivedAt: 1300 },
  ])
  // Simulate device forgetting src6 once (triggers ensureDeviceSession recovery) AND emitting commands_updated/mode_changed
  // right after the new forked session is persisted, before copyForkTimeline runs.
  let missedOnce = true
  const origForkHandler = dev.handlers.get('node.session.fork')!
  const origOpenHandler = dev.handlers.get('node.session.open')!
  dev.handlers.set('node.session.fork', (params: any) => {
    forkCalls.push(params)
    if (missedOnce) {
      missedOnce = false
      throw Object.assign(new Error('unknown session'), { code: 'E_SESSION_NOT_FOUND' })
    }
    return forkReply
  })
  const origUpsert = env.hub.store.upsertSession.bind(env.hub.store)
  let injectedEarly = false
  env.hub.store.upsertSession = (async (...args: Parameters<typeof origUpsert>) => {
    const saved = await origUpsert(...args)
    if (!injectedEarly && saved.engineRef === 'native-fork-1') {
      injectedEarly = true
      await env.hub.store.append(saved.deviceId ?? null, saved.id, [
        { ...ev(saved.id, 'commands_updated', 1, { commands: [{ name: 'plan' }] }) },
        { ...ev(saved.id, 'mode_changed', 2, { planMode: true, modeId: 'plan' }) },
      ])
    }
    return saved
  }) as typeof origUpsert
  try {
    const r = await env.http('POST', '/api/v1/sessions/src6/fork', { body: {} })
    assert.equal(r.status, 201, JSON.stringify(r.body))
    assert.equal(injectedEarly, true, 'early resume events must have been injected before copyForkTimeline')
    assert.equal(r.body.session.model, 'claude-opus-4-6')
    assert.equal(r.body.session.effort, 'high')
    assert.equal(r.body.session.parentSessionId, 'src6')
    assert.equal(r.body.session.lastSeq, 6, '4 copied history events + 2 shifted resume events')
    const snap = await env.http('GET', `/api/v1/sessions/${r.body.session.id}/snapshot`)
    const kinds = snap.body.events.map((e: { kind: string; seq: number }) => `${e.seq}:${e.kind}`)
    assert.deepEqual(kinds, [
      '1:user_message',
      '2:turn_started',
      '3:text_delta',
      '4:turn_ended',
      '5:commands_updated',
      '6:mode_changed',
    ])
  } finally {
    env.hub.store.upsertSession = origUpsert
    dev.handlers.set('node.session.fork', origForkHandler)
    dev.handlers.set('node.session.open', origOpenHandler)
  }
})
