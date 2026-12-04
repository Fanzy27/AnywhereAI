/**
 * Adversarial Hub QA regression tests (real embedded Postgres + Hub + HTTP/SSE + TestDevice):
 * - On-demand `ses_` client-generated ID idempotency, owner checks, length bounds, open/send failures;
 * - Strict manual import enforcement + concurrent double-import deduplication;
 * - True Fork of a CURRENTLY RUNNING session (Turn 1 completed, Turn 2 streaming), boundary validation
 *   (incomplete running turn `upToAt`, archived session, single-session bot self-fork prevention, invalid `upToAt`);
 * - PATCH on archived session rejection (no resurrection), dynamic model/effort/mode propagation;
 * - Busy `/compact` interception at Hub before touching running turn;
 * - `Fanout` Channel `goLive()` closed-channel timer/write safety;
 * - Reconnect `bootId` reconciliation & SSE replay (`after` / `Last-Event-ID`, `pruned` / `cursor_ahead` resets).
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Fanout, type Sink } from '../src/hub/fanout.ts'
import { ADMIN, makeEnv, TestDevice, ev, nodeHello, openSse, sleep, waitFor, type Env } from './helpers.ts'

let dataDir: string
let env: Env
let dev1: TestDevice
let dev2: TestDevice
let dev1Id: string
let dev2Id: string

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'aa-qa-hub-'))
  env = await makeEnv({ AA_DATA_DIR: dataDir, AA_RPC_TIMEOUT_MS: '2000' })
  const p1 = await env.pairDevice('qa-dev-1')
  const p2 = await env.pairDevice('qa-dev-2')
  dev1Id = p1.deviceId
  dev2Id = p2.deviceId
  dev1 = new TestDevice(env, p1.token, 'qa-dev-1')
  dev2 = new TestDevice(env, p2.token, 'qa-dev-2')

  const agents = [
    {
      id: 'codex',
      kind: 'cli' as const,
      name: 'Codex',
      state: 'ready' as const,
      engine: { runtime: 'codex', model: 'gpt-5' },
      capabilities: {
        fork: 'native' as const,
        ask: ['fork', 'snapshot'] as const,
        steer: true,
        queue: { supported: true, durable: false },
        withdraw: true,
        discover: true,
        resume: true,
        commands: true,
        planMode: true,
        compact: true,
      },
    },
    {
      id: 'chief',
      kind: 'super' as const,
      name: 'Chief',
      state: 'ready' as const,
      engine: { runtime: 'dsh', model: 'm1' },
      capabilities: {
        fork: 'native' as const,
        ask: ['snapshot'] as const,
        steer: true,
        queue: { supported: true, durable: false },
        withdraw: true,
        discover: false,
        resume: true,
        commands: true,
        planMode: true,
        compact: true,
      },
    },
  ]
  dev1.agents = agents as never
  dev2.agents = agents as never

  for (const d of [dev1, dev2]) {
    d.handlers.set('node.lease.acquire', (p: any) => ({
      lease: { leaseId: `l_${p.sessionId}`, deviceId: d === dev1 ? dev1Id : dev2Id, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
    }))
    d.handlers.set('node.lease.release', () => ({ released: true }))
    d.handlers.set('node.session.open', (p: any) => ({
      session: {
        id: p.sessionId,
        agentId: p.agentId,
        title: p.title ?? '',
        state: 'idle',
        startedBy: p.startedBy ?? 'you',
        writes: p.writes,
        ...(p.cwd ? { cwd: p.cwd } : {}),
        ...(p.engineRef ? { engineRef: p.engineRef } : {}),
        ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
        ...(p.model ? { model: p.model } : {}),
        ...(p.effort ? { effort: p.effort } : {}),
        ...(typeof p.planMode === 'boolean' ? { planMode: p.planMode } : {}),
        ...(p.modeId ? { modeId: p.modeId } : {}),
      },
    }))
    d.handlers.set('node.session.archive', () => ({ archived: true }))
    d.handlers.set('node.session.list', () => ({ sessions: [] }))
    d.handlers.set('node.session.configure', (p: any) => ({
      session: {
        id: p.sessionId,
        agentId: 'codex',
        title: p.title ?? 'configured',
        state: 'idle',
        startedBy: 'you',
        writes: p.permissionMode !== 'read',
        ...(p.cwd ? { cwd: p.cwd } : {}),
        ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
        ...(p.model ? { model: p.model } : {}),
        ...(p.effort ? { effort: p.effort } : {}),
        ...(typeof p.planMode === 'boolean' ? { planMode: p.planMode } : {}),
        ...(p.modeId ? { modeId: p.modeId } : {}),
      },
    }))
  }

  await dev1.connect()
  await dev2.connect()
})

after(async () => {
  dev1.close()
  dev2.close()
  await env.close()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('openSession with client-generated ses_ ID enforces owner checks on resume/attach and bounds length before touching device', async () => {
  let dev2OpenCalls = 0
  const origDev2Open = dev2.handlers.get('node.session.open')!
  dev2.handlers.set('node.session.open', (p: any) => { dev2OpenCalls++; return origDev2Open(p) })
  try {
    // 1. Oversized ses_ ID rejected with 400 E_VALIDATION
    const tooLong = 'ses_' + 'a'.repeat(160)
    const rLong = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: dev1Id, agentId: 'codex', mode: 'new', sessionId: tooLong, cwd: '/tmp/w', writes: false },
    })
    assert.equal(rLong.status, 400)
    assert.equal(rLong.body.error.code, 'E_VALIDATION')

    // 2. Valid client-generated ses_ ID opens cleanly and same-owner retry is idempotent
    const sid = 'ses_qa_idemp_0001'
    const r1 = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: dev1Id, agentId: 'codex', mode: 'new', sessionId: sid, cwd: '/tmp/w', writes: true },
    })
    assert.equal(r1.status, 201, JSON.stringify(r1.body))
    const r2 = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: dev1Id, agentId: 'codex', mode: 'new', sessionId: sid, cwd: '/tmp/w', writes: true },
    })
    assert.equal(r2.status, 201)
    assert.equal(r2.body.session.id, sid)

    // 3. Cross-device takeover attempt using mode='resume' or mode='attach' MUST fail 409 BEFORE calling dev2!
    dev2OpenCalls = 0
    const rCrossResume = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: dev2Id, agentId: 'codex', mode: 'resume', sessionId: sid, engineRef: 'evil-ref', cwd: '/tmp/w', writes: false },
    })
    assert.equal(rCrossResume.status, 409, JSON.stringify(rCrossResume.body))
    assert.equal(rCrossResume.body.error.code, 'E_CONFLICT')
    assert.equal(dev2OpenCalls, 0, 'must reject cross-device sessionId conflict before calling node.session.open on dev2')

    const rCrossAttach = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: dev2Id, agentId: 'codex', mode: 'attach', sessionId: sid, engineRef: 'evil-ref', cwd: '/tmp/w', writes: false },
    })
    assert.equal(rCrossAttach.status, 409, JSON.stringify(rCrossAttach.body))
    assert.equal(rCrossAttach.body.error.code, 'E_CONFLICT')
    assert.equal(dev2OpenCalls, 0)
  } finally {
    dev2.handlers.set('node.session.open', origDev2Open)
  }
})

test('strict manual import: concurrent double POST /sessions/import produces exactly ONE session with zero duplicates', async () => {
  // First verify core.sessions.sync NEVER creates unimported external sessions
  const syncRes = await dev1.rpc('core.sessions.sync', {
    agentId: 'codex',
    sessions: [{
      id: 'dev:codex:unimported-never-create',
      agentId: 'codex',
      title: 'Unimported Terminal',
      state: 'idle',
      startedBy: 'device',
      writes: false,
      engineRef: 'unimported-never-create',
      lastAt: Date.now(),
    }],
    complete: false,
  }) as { count: number }
  assert.equal(syncRes.count, 0)
  assert.equal(await env.store.getMeta('dev:codex:unimported-never-create'), undefined)

  // Now simulate slow import_history RPC and fire TWO concurrent POST /sessions/import calls for same external ref
  const engineRef = 'ext-concurrent-race-1'
  dev1.handlers.set('node.session.import_history', async (p: any) => {
    await sleep(120)
    return {
      cwd: '/tmp/w',
      title: 'Concurrent External Thread',
      events: [
        { sessionId: p.sessionId, agentPath: [], kind: 'user_message', input: 'hello concurrent', evidence: 'conversation', receivedAt: 1000, source: { streamId: `import:${engineRef}`, seq: 0, index: 0 } },
        { sessionId: p.sessionId, agentPath: [], kind: 'turn_started', receivedAt: 1001, source: { streamId: `import:${engineRef}`, seq: 1, index: 0 } },
        { sessionId: p.sessionId, agentPath: [], kind: 'text_delta', text: 'reply concurrent', receivedAt: 1002, source: { streamId: `import:${engineRef}`, seq: 2, index: 0 } },
        { sessionId: p.sessionId, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: 1003, source: { streamId: `import:${engineRef}`, seq: 3, index: 0 } },
      ],
      nextSourceSeq: 3,
      hasMore: false,
      truncated: false,
      lastAt: 1003,
      inProgress: false,
    }
  })

  const [a, b] = await Promise.all([
    env.http('POST', '/api/v1/sessions/import', { body: { deviceId: dev1Id, agentId: 'codex', engineRef } }),
    env.http('POST', '/api/v1/sessions/import', { body: { deviceId: dev1Id, agentId: 'codex', engineRef } }),
  ])
  assert.ok([200, 201].includes(a.status), JSON.stringify(a.body))
  assert.ok([200, 201].includes(b.status), JSON.stringify(b.body))
  assert.equal(a.body.session.id, b.body.session.id, 'concurrent imports must converge to the exact same session ID')
  assert.notEqual(a.body.alreadyImported, b.body.alreadyImported, 'exactly one call creates and the other sees alreadyImported=true')

  const rows = (await env.db.query(`SELECT id FROM sessions WHERE device_id=$1 AND agent_id='codex' AND engine_ref=$2 AND state <> 'archived'`, [dev1Id, engineRef])).rows
  assert.equal(rows.length, 1, 'must never create duplicate Hub sessions for the same external engineRef')
})

test('true fork of a CURRENTLY RUNNING session isolates completed Turn 1, rejects running Turn 2 upToAt, rejects archived & single-session bot', async () => {
  let forkCallCount = 0
  dev1.handlers.set('node.session.fork', () => { forkCallCount++; return { forkRef: `fork-ref-${String(forkCallCount)}` } })

  // Create source session with Turn 1 completed (t=1000..1300) and Turn 2 CURRENTLY RUNNING (t=2000..2200, open tool call, no turn_ended)
  const opened = await env.http('POST', '/api/v1/sessions', {
    body: { deviceId: dev1Id, agentId: 'codex', mode: 'new', cwd: '/tmp/w', writes: true, title: 'Live Coding' },
  })
  assert.equal(opened.status, 201)
  const srcId = opened.body.session.id as string

  await dev1.append(srcId, [
    { ...ev(srcId, 'user_message', 1, { input: 'Turn 1 question', evidence: 'conversation' }), receivedAt: 1000 },
    { ...ev(srcId, 'turn_started', 2), receivedAt: 1100 },
    { ...ev(srcId, 'text_delta', 3, { text: 'Turn 1 complete answer' }), receivedAt: 1200 },
    { ...ev(srcId, 'turn_ended', 4, { outcome: { kind: 'completed' } }), receivedAt: 1300 },
    // Now Turn 2 is IN-FLIGHT!
    { ...ev(srcId, 'user_message', 5, { input: 'Turn 2 still running', evidence: 'conversation' }), receivedAt: 2000 },
    { ...ev(srcId, 'turn_started', 6), receivedAt: 2100 },
    { ...ev(srcId, 'tool_call_started', 7, { callId: 'tc_inflight', tool: 'Bash' }), receivedAt: 2150 },
    { ...ev(srcId, 'text_delta', 8, { text: 'Partial streaming output...' }), receivedAt: 2200 },
  ])
  const srcMeta = await env.store.getMeta(srcId)
  assert.equal(srcMeta?.state, 'running')

  // 1. Forking the running session WITHOUT upToAt succeeds immediately at last_turn_end -> Turn 1 ONLY (zero leaked Turn 2 events!)
  const forked = await env.http('POST', `/api/v1/sessions/${srcId}/fork`, { body: {} })
  assert.equal(forked.status, 201, JSON.stringify(forked.body))
  const forkId = forked.body.session.id as string
  assert.equal(forked.body.session.writes, false, 'fork must be read-only and never steal source write lease')
  assert.equal(forked.body.session.permissionMode, 'read')
  assert.equal(forked.body.session.state, 'idle')
  assert.equal(forked.body.session.turnCount, 1)

  const snap = await env.http('GET', `/api/v1/sessions/${forkId}/snapshot`)
  const texts = snap.body.events.map((e: any) => e.input ?? e.text ?? e.kind)
  assert.ok(texts.includes('Turn 1 complete answer'), 'fork must include completed Turn 1')
  assert.ok(!texts.includes('Turn 2 still running'), 'fork at last_turn_end must NOT leak running Turn 2 user_message')
  assert.ok(!texts.includes('Partial streaming output...'), 'fork at last_turn_end must NOT leak running Turn 2 partial deltas')
  assert.ok(!snap.body.events.some((e: any) => e.callId === 'tc_inflight'), 'fork must NOT leak open in-flight tool call')

  // Source session remains running with its write lease intact!
  const srcAfter = await env.store.getMeta(srcId)
  assert.equal(srcAfter?.state, 'running')
  assert.equal(srcAfter?.writes, true)

  // 2. Forking a running session with upToAt pointing INSIDE the incomplete running Turn 2 MUST be rejected (409 E_CONFLICT)
  const badRunningCut = await env.http('POST', `/api/v1/sessions/${srcId}/fork`, { body: { upToAt: 2200 } })
  assert.equal(badRunningCut.status, 409, JSON.stringify(badRunningCut.body))
  assert.equal(badRunningCut.body.error.code, 'E_CONFLICT')

  // 3. Forking a running session with upToAt pointing inside completed Turn 1 succeeds cleanly
  const goodTurn1Cut = await env.http('POST', `/api/v1/sessions/${srcId}/fork`, { body: { upToAt: 1200 } })
  assert.equal(goodTurn1Cut.status, 201, JSON.stringify(goodTurn1Cut.body))
  assert.equal(goodTurn1Cut.body.session.turnCount, 1)

  // 4. Direct hub.forkSession rejects invalid negative/NaN upToAt with E_VALIDATION
  await assert.rejects(env.hub.forkSession(srcId, -5), (e: { code?: string }) => e.code === 'E_VALIDATION')
  await assert.rejects(env.hub.forkSession(srcId, Number.NaN), (e: { code?: string }) => e.code === 'E_VALIDATION')

  // 5. Forking a single-session bot (`super` / `server-bot`) MUST be rejected (never self-fork & double its timeline!)
  const chiefOpen = await env.http('POST', '/api/v1/sessions', {
    body: { deviceId: dev1Id, agentId: 'chief', mode: 'new', cwd: '/tmp/w', writes: false },
  })
  assert.equal(chiefOpen.status, 201)
  const chiefId = chiefOpen.body.session.id as string
  await dev1.append(chiefId, [
    { ...ev(chiefId, 'user_message', 1, { input: 'Chief msg', evidence: 'conversation' }), receivedAt: 1000 },
    { ...ev(chiefId, 'turn_ended', 2, { outcome: { kind: 'completed' } }), receivedAt: 1100 },
  ])
  const chiefFork = await env.http('POST', `/api/v1/sessions/${chiefId}/fork`, { body: {} })
  assert.ok(chiefFork.status >= 400, `single-session bot fork must be rejected, got ${String(chiefFork.status)}`)
  const chiefSnap = await env.http('GET', `/api/v1/sessions/${chiefId}/snapshot`)
  assert.equal(chiefSnap.body.events.length, 2, 'single-session bot timeline must remain intact')

  // 6. Forking an ARCHIVED session MUST be rejected (409 E_CONFLICT)
  await env.http('POST', `/api/v1/sessions/${srcId}/archive`, { body: {} })
  const archFork = await env.http('POST', `/api/v1/sessions/${srcId}/fork`, { body: {} })
  assert.equal(archFork.status, 409, JSON.stringify(archFork.body))
  assert.equal(archFork.body.error.code, 'E_CONFLICT')
})

test('PATCH /sessions/:id rejects archived sessions (no device resurrection) and Hub intercepts busy /compact', async () => {
  let configureCalls = 0
  let commandCalls = 0
  const origCfg = dev1.handlers.get('node.session.configure')!
  dev1.handlers.set('node.session.configure', (p: any) => { configureCalls++; return origCfg(p) })
  dev1.handlers.set('node.session.command', (p: any) => { commandCalls++; return { ok: true, handled: true, output: `ran ${p.command}` } })

  try {
    const opened = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: dev1Id, agentId: 'codex', mode: 'new', cwd: '/tmp/w', writes: true },
    })
    assert.equal(opened.status, 201)
    const sid = opened.body.session.id as string

    // Start running turn
    await dev1.append(sid, [{ ...ev(sid, 'turn_started', 1), receivedAt: Date.now() }])
    assert.equal((await env.store.getMeta(sid))?.state, 'running')

    // Busy /compact intercepted at Hub BEFORE hitting device
    commandCalls = 0
    const busyCompact = await env.http('POST', `/api/v1/sessions/${sid}/commands`, { body: { command: '/compact' } })
    assert.equal(busyCompact.status, 200, JSON.stringify(busyCompact.body))
    assert.equal(busyCompact.body.ok, false)
    assert.equal(busyCompact.body.handled, true)
    assert.equal(commandCalls, 0, 'Hub must intercept busy /compact without calling node.session.command')

    // Finish turn -> /compact now reaches device
    await dev1.append(sid, [{ ...ev(sid, 'turn_ended', 2, { outcome: { kind: 'completed' } }), receivedAt: Date.now() }])
    const idleCompact = await env.http('POST', `/api/v1/sessions/${sid}/commands`, { body: { command: 'compact' } })
    assert.equal(idleCompact.status, 200)
    assert.equal(idleCompact.body.ok, true)
    assert.equal(commandCalls, 1)

    // Archive session -> PATCH with device fields OR title MUST fail 409 E_CONFLICT and NEVER call device!
    await env.http('POST', `/api/v1/sessions/${sid}/archive`, { body: {} })
    configureCalls = 0
    const patchArchived = await env.http('PATCH', `/api/v1/sessions/${sid}`, { body: { model: 'gpt-5-turbo', planMode: true } })
    assert.equal(patchArchived.status, 409, JSON.stringify(patchArchived.body))
    assert.equal(patchArchived.body.error.code, 'E_CONFLICT')
    assert.equal(configureCalls, 0, 'archived session PATCH must never touch device or resurrect session')
    assert.equal((await env.store.getMeta(sid))?.state, 'archived')
  } finally {
    dev1.handlers.set('node.session.configure', origCfg)
  }
})

test('Fanout Channel.goLive: slow_consumer / sink_error mid-flush closes cleanly without leaking coalesce timer or writing after close', async () => {
  const fanout = new Fanout({ coalesceMs: 25, maxBacklog: 100, maxBuffered: 50 })
  const written: unknown[] = []
  let closedReason: string | undefined
  let failOnSecond = false
  const sink: Sink = {
    write(m) {
      written.push(m)
      if (failOnSecond && written.length === 1) {
        // Trigger slow_consumer on the very first write during goLive
        backlog = 500
      } else if (written.length > 1) {
        throw new Error('WROTE_AFTER_CLOSE')
      }
    },
    backlog: () => backlog,
    close(r) { closedReason = r },
  }
  let backlog = 0

  const ch = fanout.attach('ses_fanout_qa', sink, { buffering: true })
  // Queue 3 held live events while buffering
  for (let i = 1; i <= 3; i++) {
    ch.push({
      type: 'event',
      event: { sessionId: 'ses_fanout_qa', seq: i, agentPath: [], kind: 'text_delta', text: `c${i}`, receivedAt: 1000 + i } as never,
    })
  }
  failOnSecond = true
  ch.goLive(0)

  assert.equal(ch.closed, true)
  assert.equal(closedReason, 'slow_consumer')
  assert.equal(written.length, 1, 'must stop iterating held messages immediately once channel closes')
  const internal = ch as unknown as { timer?: unknown; pending?: unknown[] }
  assert.equal(internal.timer, undefined, 'closed channel must NOT arm a leaked coalesce timer')
  assert.equal(internal.pending?.length ?? 0, 0, 'closed channel must NOT enqueue held items into pending')
  // Wait past coalesceMs to ensure no leaked timer fires write() on closed channel
  await sleep(60)
  assert.equal(written.length, 1)
  assert.equal(fanout.subscribers, 0)
})

test('SSE replay: cursor_ahead returns explicit reset event and Last-Event-ID replays missed events with zero gaps', async () => {
  const latest = env.hub.sseReplay!.lastKnownSeq('client')
  // 1. cursor_ahead -> emits `reset` with reason='cursor_ahead'
  const aheadStream = await openSse(`${env.base}/api/v1/client/events?after=${String(latest + 9999)}`, ADMIN)
  try {
    await waitFor(() => aheadStream.msgs.some((m) => m.type === 'reset'), 4000)
    const data = aheadStream.msgs.find((m) => m.type === 'reset') as { type: string; reason?: string }
    assert.equal(data.type, 'reset')
    assert.equal(data.reason, 'cursor_ahead')
  } finally {
    aheadStream.abort()
  }

  // 2. Last-Event-ID header replays exactly missed events published while disconnected
  await env.hub.sseReplay!.flush('client')
  const beforeSeq = env.hub.sseReplay!.lastKnownSeq('client')
  env.hub.fanout.publishGlobal({ type: 'inbox_changed', at: 123456789 })
  env.hub.fanout.publishGlobal({ type: 'device_presence', deviceId: dev1Id, online: true, at: 123456790 })
  await env.hub.sseReplay!.flush('client')

  const res = await fetch(`${env.base}/api/v1/client/events`, {
    headers: {
      Authorization: `Bearer ${ADMIN}`,
      'Last-Event-ID': String(beforeSeq),
    },
  })
  assert.equal(res.status, 200)
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let buf = ''
  const deadline = Date.now() + 4000
  while (Date.now() < deadline && (!buf.includes('123456789') || !buf.includes('123456790'))) {
    const chunk = await Promise.race([reader.read(), sleep(200).then(() => null)])
    if (chunk && !chunk.done && chunk.value) buf += dec.decode(chunk.value, { stream: true })
  }
  await reader.cancel().catch(() => undefined)
  assert.ok(buf.includes('123456789'), 'Last-Event-ID must replay inbox_changed')
  assert.ok(buf.includes('123456790'), 'Last-Event-ID must replay device_presence')
})

test('Reconnect bootId reconciliation: modern node with new bootId reconciles orphaned running turn via node.sessions.status while same bootId preserves it', async () => {
  const p = await env.pairDevice('qa-boot-modern')
  const d1 = new TestDevice(env, p.token, 'qa-boot-1')
  const d2 = new TestDevice(env, p.token, 'qa-boot-2')
  try {
    await d1.connect({ hello: false })
    await d1.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: p.token,
      client: { kind: 'node', version: '0.1.0' },
      node: { ...nodeHello('qa-boot', 1), activeSessions: [], meta: { bootId: 'boot-modern-1' } },
    })

    // Create a running session on d1
    const sid = 'ses_boot_modern_1'
    await env.store.upsertSession(p.deviceId, { id: sid, agentId: 'agent-1', title: 'Modern Boot', state: 'idle', startedBy: 'you', writes: false })
    await env.store.append(p.deviceId, sid, [
      { sessionId: sid, agentPath: [], kind: 'turn_started', receivedAt: Date.now() - 5000 } as never,
      { sessionId: sid, agentPath: [], kind: 'tool_call_started', callId: 'tc_orphan', tool: 'Bash', receivedAt: Date.now() - 4000 } as never,
    ])
    assert.equal((await env.store.getMeta(sid))?.state, 'running')

    // Reconnect with SAME bootId where runtime still reports running -> preserved!
    d1.close()
    await sleep(80)
    d2.handlers.set('node.sessions.status', () => ({
      statuses: [{ sessionId: sid, state: 'running', source: 'runtime' }],
    }))
    await d2.connect({ hello: false })
    await d2.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: p.token,
      client: { kind: 'node', version: '0.1.0' },
      node: { ...nodeHello('qa-boot', 2), activeSessions: [{ sessionId: sid, state: 'running', startedBy: 'you' }], meta: { bootId: 'boot-modern-1' } },
    })
    await sleep(150)
    assert.equal((await env.store.getMeta(sid))?.state, 'running', 'same bootId + active runtime must preserve running turn')

    // Now simulate restart with NEW bootId -> runtime has no active process -> node.sessions.status returns missing/aborted -> Hub closes orphan tool call + turn_ended!
    d2.close()
    await sleep(80)
    const d3 = new TestDevice(env, p.token, 'qa-boot-3')
    d3.handlers.set('node.sessions.status', () => ({
      statuses: [{ sessionId: sid, state: 'idle', source: 'none', outcome: 'aborted', reason: 'no_active_runtime' }],
    }))
    try {
      await d3.connect({ hello: false })
      await d3.rpc('core.hello', {
        protocolVersions: ['1.0'],
        deviceToken: p.token,
        client: { kind: 'node', version: '0.1.0' },
        node: { ...nodeHello('qa-boot', 3), activeSessions: [], meta: { bootId: 'boot-modern-2' } },
      })
      await waitFor(async () => (await env.store.getMeta(sid))?.state === 'idle', 4000)
      const snap = await env.http('GET', `/api/v1/sessions/${sid}/snapshot`)
      assert.ok(snap.body.events.some((e: any) => e.kind === 'tool_call_ended' && e.callId === 'tc_orphan'), 'orphaned open tool call must be closed')
      assert.ok(snap.body.events.some((e: any) => e.kind === 'turn_ended' && e.outcome?.kind === 'aborted'), 'orphaned turn must be aborted')
    } finally {
      d3.close()
    }
  } finally {
    d1.close()
    d2.close()
  }
})
