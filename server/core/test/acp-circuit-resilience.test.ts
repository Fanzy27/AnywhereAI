/**
 * Regression suite for tiered Bot executor circuit breaker resilience and offline auto-recovery:
 *  1. Pre-turn `E_DEVICE_OFFLINE` does NOT trip circuit_open (WakeDispatcher defers cleanly).
 *  2. Transient cold-start `E_AGENT_UNAVAILABLE` tolerates 2 failures (reset on success) and trips on 3rd consecutive failure.
 *  3. Hard `E_UNAUTHENTICATED` trips circuit_open IMMEDIATELY on failure #1 and does NOT auto-clear on reconnect.
 *  4. Mid-run disconnect trips `circuit_open` with `causeCode: 'E_DEVICE_OFFLINE'`, and host reconnect with
 *     executor `state: 'ready'` automatically clears the breaker and replays held wakes!
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { Hub, isAutoRecoverableCircuitBreaker } from '../src/hub/hub.ts'
import { makeEnv, stopShared, TestDevice, ev, waitFor } from './helpers.ts'

after(async () => {
  await stopShared()
})

const ACP_AGENT_DECL = {
  id: 'antigravity',
  kind: 'cli',
  name: 'Antigravity',
  engine: { runtime: 'antigravity' },
  state: 'ready',
  capabilities: {
    fork: 'native',
    ask: ['fork'],
    steer: false,
    queue: { supported: true, durable: false },
    withdraw: false,
    discover: false,
    mcpServers: true,
    transport: 'acp',
  },
}

async function setupAcpProjectBot(env: Awaited<ReturnType<typeof makeEnv>>, dev: TestDevice, deviceId: string, botId: string, sessId: string) {
  const projId = `proj_${botId}`
  const rootPath = `/tmp/w/${botId}`
  const now = Date.now()
  await dev.upsertSession(sessId, { agentId: 'antigravity', title: 'ACP 韧性测试管家', cwd: rootPath })
  await env.db.query(
    `INSERT INTO projects(id, name, slug, status, device_id, root_path, bot_agent_id, bot_device_id, bot_session_id, created_at, updated_at)
     VALUES ($1, 'ResilienceProj', $2, 'active', $3, $7, $4, $3, $5, $6, $6)`,
    [projId, `res-${botId}`, deviceId, botId, sessId, now, rootPath],
  )
  await env.hub.botRegistry!.upsertBot({
    id: botId,
    kind: 'project',
    name: 'ACP 韧性测试管家',
    projectId: projId,
    executionMode: 'server',
    executorKind: 'acp',
    executorEngine: 'antigravity',
    hostDeviceId: deviceId,
    hostAgentId: 'antigravity',
    primarySessionId: sessId,
  })
  await env.db.query(
    `UPDATE sessions
        SET bot_id = $2, execution_mode = 'server', executor_kind = 'acp', started_by = 'chief', writes = true, permission_mode = 'full'
      WHERE id = $1`,
    [sessId, botId],
  )
}

test('Tiered circuit breaker: pre-turn offline stays healthy, transient E_AGENT_UNAVAILABLE trips on 3rd failure, auth trips immediately', async () => {
  const env = await makeEnv({ AA_DEVICE_OFFLINE_GRACE_MS: '0' })
  const pair = await env.pairDevice('srv-resilience-1')
  const dev = new TestDevice(env, pair.token, 'srv-resilience-1')
  dev.agents = [ACP_AGENT_DECL]
  dev.meta = { role: 'server', executionMode: 'server' }

  let sendBehavior: 'ok' | 'offline' | 'unavailable' | 'unauth' = 'ok'
  dev.handlers.set('node.session.open', (p) => ({
    session: {
      id: p.sessionId, agentId: p.agentId, title: 'ACP 韧性测试管家', cwd: '/tmp/w',
      state: 'idle', startedBy: 'chief', writes: true, queued: 0, privacy: 'normal', kind: 'normal',
      createdAt: Date.now(), lastAt: Date.now(), lastSeq: 0, turnCount: 0,
    },
    engineRef: 'ref_res_1',
  }))
  dev.handlers.set('node.session.list', () => ({ sessions: [] }))
  dev.handlers.set('node.session.send', (p) => {
    if (sendBehavior === 'offline') throw Object.assign(new Error('link dropped pre-send'), { code: 'E_DEVICE_OFFLINE' })
    if (sendBehavior === 'unavailable') throw Object.assign(new Error('cold start timeout'), { code: 'E_AGENT_UNAVAILABLE' })
    if (sendBehavior === 'unauth') throw Object.assign(new Error('token expired'), { code: 'E_UNAUTHENTICATED' })
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })

  try {
    await dev.connect()
    const botId = 'session-res-1'
    const sessId = 'ses_res_1'
    await setupAcpProjectBot(env, dev, pair.deviceId, botId, sessId)

    // 1. Pre-turn `E_DEVICE_OFFLINE` must NOT open circuit breaker
    sendBehavior = 'offline'
    await assert.rejects(
      () => env.hub.deliver(sessId, { text: 'pre-turn-offline', when: 'now', origin: { kind: 'automation', source: 'wake:turn_done' } }),
      (e: any) => e?.code === 'E_DEVICE_OFFLINE',
    )
    let bot = await env.hub.botRegistry!.getBot(botId)
    assert.equal(bot?.runtimeHealth, 'healthy', 'pre-turn E_DEVICE_OFFLINE must not trip circuit breaker')

    // 2. Transient `E_AGENT_UNAVAILABLE`: failures #1 and #2 keep breaker closed; success resets counter!
    sendBehavior = 'unavailable'
    for (let i = 1; i <= 2; i++) {
      await assert.rejects(
        () => env.hub.deliver(sessId, { text: `transient-${i}`, when: 'now', origin: { kind: 'automation', source: 'wake:turn_done' } }),
        (e: any) => e?.code === 'E_AGENT_UNAVAILABLE',
      )
      bot = await env.hub.botRegistry!.getBot(botId)
      assert.equal(bot?.runtimeHealth, 'healthy', `transient E_AGENT_UNAVAILABLE #${i} must keep breaker closed`)
    }

    // One successful delivery resets the transient failure streak
    sendBehavior = 'ok'
    const okRes = await env.hub.deliver(sessId, { text: 'recovered-turn', when: 'now', origin: { kind: 'automation', source: 'wake:turn_done' } })
    assert.equal(okRes.landed, 'prompt')

    // Now 2 more failures still stay healthy, and the 3rd consecutive failure trips `circuit_open`!
    sendBehavior = 'unavailable'
    for (let i = 1; i <= 2; i++) {
      await assert.rejects(
        () => env.hub.deliver(sessId, { text: `streak-${i}`, when: 'now', origin: { kind: 'automation', source: 'wake:turn_done' } }),
        (e: any) => e?.code === 'E_AGENT_UNAVAILABLE',
      )
      bot = await env.hub.botRegistry!.getBot(botId)
      assert.equal(bot?.runtimeHealth, 'healthy', `after reset, failure #${i} must still stay healthy`)
    }
    await assert.rejects(
      () => env.hub.deliver(sessId, { text: 'streak-3', when: 'now', origin: { kind: 'automation', source: 'wake:turn_done' } }),
      (e: any) => e?.code === 'E_AGENT_UNAVAILABLE',
    )
    bot = await env.hub.botRegistry!.getBot(botId)
    assert.equal(bot?.runtimeHealth, 'circuit_open', '3rd consecutive transient failure must trip circuit_open')
    assert.equal(bot?.circuitBreaker?.causeCode, 'E_AGENT_UNAVAILABLE')

    // Clear and verify hard `E_UNAUTHENTICATED` still trips IMMEDIATELY on failure #1
    await env.hub.botRegistry!.clearCircuitBreaker(botId)
    sendBehavior = 'unauth'
    await assert.rejects(
      () => env.hub.deliver(sessId, { text: 'auth-fail', when: 'now', origin: { kind: 'user' } }),
      (e: any) => e?.code === 'E_UNAUTHENTICATED',
    )
    bot = await env.hub.botRegistry!.getBot(botId)
    assert.equal(bot?.runtimeHealth, 'circuit_open', 'E_UNAUTHENTICATED must trip immediately on failure #1')
    assert.equal(bot?.circuitBreaker?.causeCode, 'E_UNAUTHENTICATED')

    // Reconnecting the host device MUST NOT auto-clear an `E_UNAUTHENTICATED` circuit breaker!
    const autoCleared = await env.hub.recoverOfflineCircuitBreakersForDevice(pair.deviceId)
    assert.equal(autoCleared, 0)
    bot = await env.hub.botRegistry!.getBot(botId)
    assert.equal(bot?.runtimeHealth, 'circuit_open', 'auth circuit breaker must remain open after reconnect')
  } finally {
    dev.close()
    await env.close()
  }
})

test('Mid-run disconnect E_DEVICE_OFFLINE circuit breaker auto-recovers on host reconnect and replays held wakes', async () => {
  const env = await makeEnv({ AA_DEVICE_OFFLINE_GRACE_MS: '50' })
  const pair = await env.pairDevice('srv-resilience-2')
  const sends: Array<{ sessionId: string; text: string }> = []

  const makeDevice = () => {
    const d = new TestDevice(env, pair.token, 'srv-resilience-2')
    d.agents = [ACP_AGENT_DECL]
    d.meta = { role: 'server', executionMode: 'server' }
    d.handlers.set('node.session.open', (p) => ({
      session: {
        id: p.sessionId, agentId: p.agentId, title: 'ACP 韧性测试管家', cwd: '/tmp/w',
        state: 'idle', startedBy: 'chief', writes: true, queued: 0, privacy: 'normal', kind: 'normal',
        createdAt: Date.now(), lastAt: Date.now(), lastSeq: 0, turnCount: 0,
      },
      engineRef: 'ref_res_2',
    }))
    d.handlers.set('node.session.list', () => ({ sessions: [] }))
    d.handlers.set('node.session.send', (p) => {
      sends.push({ sessionId: p.sessionId, text: p.text })
      return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
    })
    return d
  }

  let dev1: TestDevice | undefined = makeDevice()
  let dev2: TestDevice | undefined

  try {
    await dev1.connect()
    const botId = 'session-res-offline-2'
    const sessId = 'ses_res_offline_2'
    await setupAcpProjectBot(env, dev1, pair.deviceId, botId, sessId)

    // Put session into `running` state, then drop host link mid-turn
    await dev1.append(sessId, [ev(sessId, 'turn_started', 1)])
    await waitFor(async () => (await env.store.getRow(sessId))?.state === 'running', 3_000)

    dev1.terminate()
    dev1 = undefined

    // Wait for offline grace -> Hub trips breaker with `causeCode: 'E_DEVICE_OFFLINE'`
    await waitFor(async () => {
      const b = await env.hub.botRegistry!.getBot(botId)
      return b?.runtimeHealth === 'circuit_open' && b.circuitBreaker?.causeCode === 'E_DEVICE_OFFLINE'
    }, 5_000)

    // Enqueue a wake while offline & circuit_open -> stays pending
    await env.core.chief.wakes.enqueue({
      kind: 'turn_done',
      text: 'HELD_WAKE_REPLAYED_ON_RECONNECT',
      priority: 80,
      targetAgentId: botId,
      dedupeKey: 'res_offline_held_wake',
    })
    await new Promise((r) => setTimeout(r, 150))
    const held = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE dedupe_key = 'res_offline_held_wake'`)).rows[0]
    assert.equal(held?.status, 'pending')

    // Reconnect the SAME host device with `antigravity` ready -> breaker auto-clears & held wake flushes!
    dev2 = makeDevice()
    await dev2.connect()

    await waitFor(async () => {
      const b = await env.hub.botRegistry!.getBot(botId)
      return b?.runtimeHealth === 'healthy' && !b.circuitBreaker
    }, 5_000)

    await waitFor(
      () => sends.some((s) => s.sessionId === sessId && s.text.includes('HELD_WAKE_REPLAYED_ON_RECONNECT')),
      6_000,
    )

    const snap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sessId)}/snapshot`)
    const evs = (snap.body?.events ?? []) as Array<{ kind?: string; code?: string }>
    const recoveredNotices = evs.filter((e) => e.kind === 'notice' && e.code === 'E_BOT_EXECUTOR_RECOVERED')
    assert.equal(recoveredNotices.length, 1, 'Expected exactly ONE recovery notice in timeline (no duplicate race notices)')
  } finally {
    dev1?.close()
    dev2?.close()
    await env.close()
  }
})

test('Idle ACP subprocess exit NEVER trips circuit_open while sibling keepers stay online', async () => {
  const env = await makeEnv({ AA_DEVICE_OFFLINE_GRACE_MS: '0' })
  const pair = await env.pairDevice('srv-resilience-idle-exit')
  const dev = new TestDevice(env, pair.token, 'srv-resilience-idle-exit')
  dev.agents = [ACP_AGENT_DECL]
  dev.meta = { role: 'server', executionMode: 'server' }

  const delivered: string[] = []
  dev.handlers.set('node.session.open', (p) => ({
    session: {
      id: p.sessionId, agentId: p.agentId, title: 'ACP 韧性测试管家', cwd: '/tmp/w',
      state: 'idle', startedBy: 'chief', writes: true, queued: 0, privacy: 'normal', kind: 'normal',
      createdAt: Date.now(), lastAt: Date.now(), lastSeq: 0, turnCount: 0,
    },
    engineRef: `ref_${p.sessionId}`,
  }))
  dev.handlers.set('node.session.list', () => ({ sessions: [] }))
  dev.handlers.set('node.session.send', (p) => {
    delivered.push(`${p.sessionId}:${p.text}`)
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })

  try {
    await dev.connect()
    const opsdBotId = 'session-opsd-idle-exit'
    const opsdSessId = 'ses_opsd_idle_exit'
    const siblingBotId = 'session-sibling-idle-exit'
    const siblingSessId = 'ses_sibling_idle_exit'
    await setupAcpProjectBot(env, dev, pair.deviceId, opsdBotId, opsdSessId)
    await setupAcpProjectBot(env, dev, pair.deviceId, siblingBotId, siblingSessId)

    // Complete a normal turn on opsd-shift so the session is back to `idle`
    await dev.append(opsdSessId, [
      ev(opsdSessId, 'turn_started', 1),
      ev(opsdSessId, 'turn_ended', 2, { outcome: { kind: 'completed' } }),
    ])
    await waitFor(async () => (await env.store.getRow(opsdSessId))?.state === 'idle', 3_000)

    // Simulate the idle isolated `agy acp` subprocess dying overnight (SIGTERM / non-zero / benign stderr on exit 0)
    await dev.append(opsdSessId, [
      ev(opsdSessId, 'exited', 3, { code: null, reason: 'ACP agent terminated by SIGTERM' }),
    ])
    await dev.append(opsdSessId, [
      ev(opsdSessId, 'exited', 4, { code: 0, reason: 'ACP agent exited (0): Node deprecation warning' }),
    ])
    await new Promise((r) => setTimeout(r, 150))

    // opsd-shift MUST stay healthy (ready) — NOT circuit_open / unavailable / offline!
    const [opsdBot, siblingBot, agentsRes] = await Promise.all([
      env.hub.botRegistry!.getBot(opsdBotId),
      env.hub.botRegistry!.getBot(siblingBotId),
      env.http('GET', '/api/v1/agents'),
    ])
    assert.equal(opsdBot?.runtimeHealth, 'healthy', 'idle subprocess exit must never trip circuit_open')
    assert.equal(opsdBot?.circuitBreaker, null)
    assert.equal(siblingBot?.runtimeHealth, 'healthy')

    const agents = (agentsRes.body?.agents ?? []) as Array<{ botId?: string; state?: string }>
    const opsdAgent = agents.find((a) => a.botId === opsdBotId)
    const siblingAgent = agents.find((a) => a.botId === siblingBotId)
    assert.equal(opsdAgent?.state, 'ready', 'opsd-shift must still show ready in /api/v1/agents')
    assert.equal(siblingAgent?.state, 'ready')

    // Subsequent delivery succeeds transparently (reopening on device)
    const nextRes = await env.hub.deliver(opsdSessId, { text: 'after-idle-exit', when: 'now', origin: { kind: 'user' } })
    assert.equal(nextRes.landed, 'prompt')
    assert.ok(delivered.includes(`${opsdSessId}:after-idle-exit`))
  } finally {
    dev.close()
    await env.close()
  }
})

test('Tiered mid-turn runtime_exited resilience: 1-2 crashes stay healthy & reset on completed turn, 3rd consecutive crash trips and auto-recovers on reconnect', async () => {
  const env = await makeEnv({ AA_DEVICE_OFFLINE_GRACE_MS: '0' })
  const pair = await env.pairDevice('srv-resilience-midturn-exit')
  const dev = new TestDevice(env, pair.token, 'srv-resilience-midturn-exit')
  dev.agents = [ACP_AGENT_DECL]
  dev.meta = { role: 'server', executionMode: 'server' }

  try {
    await dev.connect()
    const opsdBotId = 'session-opsd-crash-tier'
    const opsdSessId = 'ses_opsd_crash_tier'
    const siblingBotId = 'session-sibling-crash-tier'
    const siblingSessId = 'ses_sibling_crash_tier'
    await setupAcpProjectBot(env, dev, pair.deviceId, opsdBotId, opsdSessId)
    await setupAcpProjectBot(env, dev, pair.deviceId, siblingBotId, siblingSessId)

    let seq = 1
    // Crash #1: `turn_ended(runtime_exited)` followed by `exited` in a SEPARATE batch must count as 1 strike (not 2!)
    await dev.append(opsdSessId, [
      ev(opsdSessId, 'turn_started', seq++),
      ev(opsdSessId, 'turn_ended', seq++, { outcome: { kind: 'failed', failure: 'runtime_exited', reason: 'ACP exited (1)' } }),
    ])
    await dev.append(opsdSessId, [
      ev(opsdSessId, 'exited', seq++, { code: 1, reason: 'ACP exited (1)' }),
    ])
    // Crash #2: same-batch `turn_ended` + `exited`
    await dev.append(opsdSessId, [
      ev(opsdSessId, 'turn_started', seq++),
      ev(opsdSessId, 'turn_ended', seq++, { outcome: { kind: 'failed', failure: 'runtime_exited', reason: 'ACP exited (1)' } }),
      ev(opsdSessId, 'exited', seq++, { code: 1, reason: 'ACP exited (1)' }),
    ])
    await new Promise((r) => setTimeout(r, 150))
    let bot = await env.hub.botRegistry!.getBot(opsdBotId)
    assert.equal(bot?.runtimeHealth, 'healthy', '1-2 transient mid-turn runtime_exited crashes must stay healthy')

    // A completed turn MUST reset the mid-turn crash streak!
    await dev.append(opsdSessId, [
      ev(opsdSessId, 'turn_started', seq++),
      ev(opsdSessId, 'turn_ended', seq++, { outcome: { kind: 'completed' } }),
    ])
    await new Promise((r) => setTimeout(r, 100))

    // Hub-synthesized reconciliation (`deviceId = null`) with `runtime_exited` MUST NOT count toward or trip circuit_open
    await env.store.append(null, opsdSessId, [
      { sessionId: opsdSessId, agentPath: [], kind: 'turn_started', receivedAt: Date.now() },
      { sessionId: opsdSessId, agentPath: [], kind: 'turn_ended', outcome: { kind: 'failed', failure: 'runtime_exited', reason: 'reconciled' }, receivedAt: Date.now() },
    ])

    // Now 2 fresh crashes stay healthy, and the 3rd consecutive crash trips circuit_open (`E_RUNTIME_EXITED`)
    for (let i = 1; i <= 2; i++) {
      await dev.append(opsdSessId, [
        ev(opsdSessId, 'turn_started', seq++),
        ev(opsdSessId, 'turn_ended', seq++, { outcome: { kind: 'failed', failure: 'runtime_exited', reason: `crash loop ${i}` } }),
      ])
    }
    await new Promise((r) => setTimeout(r, 120))
    bot = await env.hub.botRegistry!.getBot(opsdBotId)
    assert.equal(bot?.runtimeHealth, 'healthy', 'after completed-turn reset, crashes #1-#2 must still stay healthy')

    await dev.append(opsdSessId, [
      ev(opsdSessId, 'turn_started', seq++),
      ev(opsdSessId, 'turn_ended', seq++, { outcome: { kind: 'failed', failure: 'runtime_exited', reason: 'crash loop 3' } }),
    ])
    await waitFor(async () => (await env.hub.botRegistry!.getBot(opsdBotId))?.runtimeHealth === 'circuit_open', 3_000)
    bot = await env.hub.botRegistry!.getBot(opsdBotId)
    assert.equal(bot?.circuitBreaker?.causeCode, 'E_RUNTIME_EXITED')
    // Sibling keeper on the SAME device + executor remains completely unaffected!
    const sibling = await env.hub.botRegistry!.getBot(siblingBotId)
    assert.equal(sibling?.runtimeHealth, 'healthy')

    // P1-1: Routine `saveNodeHello` (`core.node.update`) on the ALREADY-online, ALREADY-ready host MUST NOT clear
    // the 3-strike `E_RUNTIME_EXITED` crash-loop breaker!
    await env.hub.saveNodeHello(pair.deviceId, {
      device: { id: pair.deviceId, name: 'srv-resilience-midturn-exit', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [ACP_AGENT_DECL as never],
      tools: [],
      presence: { state: 'online' },
      paths: {
        home: { path: '/tmp', source: 'default' },
        vault: { path: '/tmp/v', source: 'default' },
        workspace: { path: '/tmp/w', source: 'default' },
        denied: [],
      },
      revision: 42,
      meta: { role: 'server', executionMode: 'server' },
    }, { force: true })
    await new Promise((r) => setTimeout(r, 80))
    bot = await env.hub.botRegistry!.getBot(opsdBotId)
    assert.equal(bot?.runtimeHealth, 'circuit_open', 'routine node_update on already-ready host must NOT reset 3-strike crash breaker')

    // Host reconnect (`recoverOfflineCircuitBreakersForDevice`) auto-recovers `E_RUNTIME_EXITED`, and 3 concurrent
    // calls coalesce cleanly to 1 recovery!
    const [r1, r2, r3] = await Promise.all([
      env.hub.recoverOfflineCircuitBreakersForDevice(pair.deviceId),
      env.hub.recoverOfflineCircuitBreakersForDevice(pair.deviceId),
      env.hub.recoverOfflineCircuitBreakersForDevice(pair.deviceId),
    ])
    assert.equal(r1 + r2 + r3, 1, 'concurrent recovery calls must clear the breaker exactly once')
    bot = await env.hub.botRegistry!.getBot(opsdBotId)
    assert.equal(bot?.runtimeHealth, 'healthy')
    assert.equal(bot?.circuitBreaker, null)
  } finally {
    dev.close()
    await env.close()
  }
})

test('Host runtime restart (finalizeInterruptedSessions runtime_restarted) keeps keeper healthy when executor is ready and trips E_UNAUTHENTICATED when needs_login', async () => {
  const env = await makeEnv({ AA_DEVICE_OFFLINE_GRACE_MS: '0' })
  const pair = await env.pairDevice('srv-resilience-restart')
  const dev = new TestDevice(env, pair.token, 'srv-resilience-restart')
  dev.agents = [ACP_AGENT_DECL]
  dev.meta = { role: 'server', executionMode: 'server' }

  try {
    await dev.connect()
    const opsdBotId = 'session-opsd-restart'
    const opsdSessId = 'ses_opsd_restart'
    const siblingBotId = 'session-sibling-restart'
    const siblingSessId = 'ses_sibling_restart'
    await setupAcpProjectBot(env, dev, pair.deviceId, opsdBotId, opsdSessId)
    await setupAcpProjectBot(env, dev, pair.deviceId, siblingBotId, siblingSessId)

    // Put ONLY opsd-shift into `running` state while sibling is idle
    await dev.append(opsdSessId, [ev(opsdSessId, 'turn_started', 1)])
    await waitFor(async () => (await env.store.getRow(opsdSessId))?.state === 'running', 3_000)

    // Simulate device reconnecting with a new bootId while executor is `ready`
    const finalized = await env.hub.finalizeInterruptedSessions(pair.deviceId, 'runtime_restarted')
    assert.equal(finalized, 1)
    assert.equal((await env.store.getRow(opsdSessId))?.state, 'idle')

    const opsdAfterReady = await env.hub.botRegistry!.getBot(opsdBotId)
    const siblingAfterReady = await env.hub.botRegistry!.getBot(siblingBotId)
    assert.equal(opsdAfterReady?.runtimeHealth, 'healthy', 'runtime_restarted on an online ready host must NOT permanently brick the Bot')
    assert.equal(siblingAfterReady?.runtimeHealth, 'healthy')

    // Now simulate restart where executor came back as `needs_login` -> MUST trip E_UNAUTHENTICATED
    await env.hub.saveNodeHello(pair.deviceId, {
      device: { id: pair.deviceId, name: 'srv-resilience-restart', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [{ ...ACP_AGENT_DECL, state: 'needs_login' } as never],
      tools: [],
      presence: { state: 'online' },
      paths: {
        home: { path: '/tmp', source: 'default' },
        vault: { path: '/tmp/v', source: 'default' },
        workspace: { path: '/tmp/w', source: 'default' },
        denied: [],
      },
      revision: 99,
      meta: { role: 'server', executionMode: 'server' },
    }, { force: true })
    await dev.append(opsdSessId, [ev(opsdSessId, 'turn_started', 2)])
    await waitFor(async () => (await env.store.getRow(opsdSessId))?.state === 'running', 3_000)

    await env.hub.finalizeInterruptedSessions(pair.deviceId, 'runtime_restarted')
    const opsdNeedsLogin = await env.hub.botRegistry!.getBot(opsdBotId)
    assert.equal(opsdNeedsLogin?.runtimeHealth, 'circuit_open')
    assert.equal(opsdNeedsLogin?.circuitBreaker?.causeCode, 'E_UNAUTHENTICATED')

    // P1-3: Manual `POST /api/v1/bots/:id/circuit-breaker/reset` MUST reject with 401 E_UNAUTHENTICATED while
    // executor is still `needs_login` (keeping circuit_open intact), and reject with 503 E_DEVICE_OFFLINE when offline!
    const resetUnauth = await env.http('POST', `/api/v1/bots/${encodeURIComponent(opsdBotId)}/circuit-breaker/reset`, { body: {} })
    assert.equal(resetUnauth.status, 401)
    assert.equal(resetUnauth.body?.error?.code, 'E_UNAUTHENTICATED')
    assert.equal((await env.hub.botRegistry!.getBot(opsdBotId))?.runtimeHealth, 'circuit_open')

    dev.close()
    await waitFor(() => !env.hub.isOnline(pair.deviceId), 3_000)
    const resetOffline = await env.http('POST', `/api/v1/bots/${encodeURIComponent(opsdBotId)}/circuit-breaker/reset`, { body: {} })
    assert.equal(resetOffline.status, 503)
    assert.equal(resetOffline.body?.error?.code, 'E_DEVICE_OFFLINE')
    assert.equal((await env.hub.botRegistry!.getBot(opsdBotId))?.runtimeHealth, 'circuit_open')
  } finally {
    dev.close()
    await env.close()
  }
})

test('isAutoRecoverableCircuitBreaker: recovers transient/runtime/offline/dead-process breakers, strictly preserves auth/token/tool-drift breakers', () => {
  const now = Date.now()
  const base = { open: true as const, code: 'E_BOT_CIRCUIT_OPEN', triggeredAt: now, fallbackAvailable: true }
  // Recoverable
  assert.equal(isAutoRecoverableCircuitBreaker({ ...base, causeCode: 'E_DEVICE_OFFLINE', reason: 'E_DEVICE_OFFLINE: lost link' }), true)
  assert.equal(isAutoRecoverableCircuitBreaker({ ...base, causeCode: 'E_RUNTIME_RESTARTED', reason: 'E_RUNTIME_RESTARTED: boot changed' }), true)
  assert.equal(isAutoRecoverableCircuitBreaker({ ...base, causeCode: 'E_RUNTIME_EXITED', reason: 'E_RUNTIME_EXITED: exited (1)' }), true)
  assert.equal(isAutoRecoverableCircuitBreaker({ ...base, causeCode: 'E_AGENT_UNAVAILABLE', reason: 'E_AGENT_UNAVAILABLE: HTTP 502' }), true)
  // Legacy dead-process probe breaker (no causeCode, missingTools populated solely because child wasn't running)
  assert.equal(isAutoRecoverableCircuitBreaker({
    ...base,
    reason: 'drift detected: missing_tools:session_list; mcp_server_errors:anywhere: disconnected (ACP executor process is not running)',
    missingTools: ['session_list'],
    mcpServerErrors: [
      'anywhere: disconnected (ACP executor process is not running)',
      'anywhere-memory: disconnected (ACP executor process is not running)',
    ],
  }), true)

  // Hard security / auth / capability loss — NEVER auto-recoverable
  assert.equal(isAutoRecoverableCircuitBreaker({ ...base, causeCode: 'E_UNAUTHENTICATED', reason: 'E_UNAUTHENTICATED: API_KEY_INVALID' }), false)
  assert.equal(isAutoRecoverableCircuitBreaker({ ...base, causeCode: 'E_CAPABILITY_UNSUPPORTED', reason: 'missing capability' }), false)
  assert.equal(isAutoRecoverableCircuitBreaker({ ...base, causeCode: 'E_MODEL_UNSUPPORTED', reason: 'model not permitted' }), false)
  assert.equal(isAutoRecoverableCircuitBreaker({ ...base, causeCode: 'E_RUNTIME_EXITED', reason: 'E_RUNTIME_EXITED: Error (code 403): PERMISSION_DENIED' }), false)
  assert.equal(isAutoRecoverableCircuitBreaker({
    ...base,
    reason: 'drift detected: missing_tools:session_list; mcp_server_errors:anywhere: failed (HTTP 401 E_TOKEN_REVOKED)',
    missingTools: ['session_list'],
    mcpServerErrors: ['anywhere: failed (HTTP 401 E_TOKEN_REVOKED)'],
  }), false)
  assert.equal(isAutoRecoverableCircuitBreaker({
    ...base,
    reason: 'drift detected: missing_tools:session_list',
    missingTools: ['session_list'],
  }), false)
  assert.equal(isAutoRecoverableCircuitBreaker({
    ...base,
    reason: 'unauthorized MCP server mounted: personal',
    unauthorizedExtraTools: ['secret_tool'],
  }), false)
})

test('Hub P1 resilience unit: node_update preserves 3-strike crash breakers, concurrent reconnects emit 1 notice, and reset preflight blocks offline/unauth hosts', async () => {
  let online = true
  let agentState: 'ready' | 'needs_login' | 'unavailable' = 'ready'
  let breakerOpen = true
  let breakerCause = 'E_RUNTIME_EXITED'
  const appendedNotices: unknown[] = []
  let recoveredCallbacks = 0

  const fakeHub = Object.assign(Object.create(Hub.prototype), {
    shuttingDown: false,
    breakerRecoveryChains: new Map(),
    transientBotFailureCounts: new Map([['bot_opsd', { count: 3, firstAt: 1, lastAt: 2 }]]),
    transientBotRuntimeExitCounts: new Map([['bot_opsd', { count: 3, firstAt: 1, lastAt: 2 }]]),
    hydratedBotSessionLinks: new Map(),
    isOnline: () => online,
    ensureDeviceOnline: async (deviceId: string) => {
      if (!online) {
        const { ProtocolError } = await import('@anywhereai/protocol')
        throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected', { deviceId })
      }
    },
    nowMs: () => 1_700_000_000_000,
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    auth: {
      getDevice: async () => ({
        id: 'dev_1',
        revoked_at: null,
        node_hello: { agents: [{ ...ACP_AGENT_DECL, state: agentState }] },
      }),
    },
    botRegistry: {
      listBots: async () => [{
        id: 'bot_opsd',
        kind: 'project',
        name: 'OPSD Keeper',
        status: 'active',
        hostDeviceId: 'dev_1',
        hostAgentId: 'antigravity',
        executorKind: 'acp',
        executorEngine: 'antigravity',
        primarySessionId: 'ses_opsd',
        runtimeHealth: breakerOpen ? 'circuit_open' : 'healthy',
        circuitBreaker: breakerOpen
          ? { open: true, code: 'E_BOT_CIRCUIT_OPEN', causeCode: breakerCause, reason: `${breakerCause}: test`, triggeredAt: 100 }
          : null,
      }],
      clearCircuitBreaker: async () => {
        await new Promise((r) => setTimeout(r, 15))
        if (!breakerOpen) return false
        breakerOpen = false
        return true
      },
    },
    store: {
      append: async (_dev: null, _sid: string, drafts: unknown[]) => {
        appendedNotices.push(...drafts)
      },
    },
    onBotExecutorRecovered: () => { recoveredCallbacks++ },
  }) as unknown as Hub

  // 1) P1-1: Routine `node_update` while executor was ALREADY ready must NOT reset 3-strike E_RUNTIME_EXITED breaker!
  const rSameReady = await fakeHub.recoverOfflineCircuitBreakersForDevice('dev_1', {
    trigger: 'node_update',
    prevAgents: [{ ...ACP_AGENT_DECL, state: 'ready' } as never],
  })
  assert.equal(rSameReady, 0)
  assert.equal(breakerOpen, true)
  assert.equal(appendedNotices.length, 0)

  // 2) P1-1: `node_update` transitioning from `unavailable` -> `ready` DOES recover!
  const rTransition = await fakeHub.recoverOfflineCircuitBreakersForDevice('dev_1', {
    trigger: 'node_update',
    prevAgents: [{ ...ACP_AGENT_DECL, state: 'unavailable' } as never],
  })
  assert.equal(rTransition, 1)
  assert.equal(breakerOpen, false)
  assert.equal(appendedNotices.length, 1)

  // 3) P1-2: Three concurrent reconnect calls clear the breaker ONCE and append exactly ONE recovery notice!
  breakerOpen = true
  breakerCause = 'E_DEVICE_OFFLINE'
  appendedNotices.length = 0
  recoveredCallbacks = 0
  const [c1, c2, c3] = await Promise.all([
    fakeHub.recoverOfflineCircuitBreakersForDevice('dev_1'),
    fakeHub.recoverOfflineCircuitBreakersForDevice('dev_1'),
    fakeHub.recoverOfflineCircuitBreakersForDevice('dev_1'),
  ])
  assert.equal(c1 + c2 + c3, 1)
  assert.equal(appendedNotices.length, 1)
  assert.equal(recoveredCallbacks, 1)

  // 4) P1-3: `assertBotCurrentExecutorReadyForReset` blocks offline, needs_login, and unavailable, and allows online+ready!
  const sampleBot = {
    id: 'bot_opsd',
    kind: 'project',
    executorKind: 'acp',
    hostDeviceId: 'dev_1',
    hostAgentId: 'antigravity',
  } as never
  await fakeHub.assertBotCurrentExecutorReadyForReset(sampleBot)

  agentState = 'needs_login'
  await assert.rejects(
    () => fakeHub.assertBotCurrentExecutorReadyForReset(sampleBot),
    (e: { code?: string }) => e?.code === 'E_UNAUTHENTICATED',
  )

  agentState = 'unavailable'
  await assert.rejects(
    () => fakeHub.assertBotCurrentExecutorReadyForReset(sampleBot),
    (e: { code?: string }) => e?.code === 'E_AGENT_UNAVAILABLE',
  )

  online = false
  await assert.rejects(
    () => fakeHub.assertBotCurrentExecutorReadyForReset(sampleBot),
    (e: { code?: string }) => e?.code === 'E_DEVICE_OFFLINE',
  )
})
