import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AnywhereBridge, type AgentLike, type BridgeHost } from '../src/bridge.ts'
import { resolveConfig } from '../src/config.ts'
import { StaticChiefLocator } from '../src/locator.ts'
import { startFakeHub, HUB_TOOLS } from './support/fake-hub.ts'

/** Fake DSH host: records mounts, messages and followups; no dsh involved. */
function fakeHost() {
  const agents = new Map<string, AgentLike & { followups: unknown[] }>()
  const mounts: Array<{ agent: string; url: string; auth: string | undefined; name: string }> = []
  const host: BridgeHost = {
    makeMessage: (text, kind) => ({ text, kind }),
    async mountMcp(agent, server) { mounts.push({ agent: agent.id, url: server.url, auth: server.headers.authorization, name: server.serverName }) },
    async agentOf(id) { return agents.get(id) },
  }
  const add = (id: string) => { const a = { id, followups: [] as unknown[], followup(m: unknown) { this.followups.push(m) } }; agents.set(id, a); return a }
  return { host, mounts, add }
}

const cfg = (hubUrl: string, token: string) => resolveConfig({ hubUrl, token, injectTime: false, ownSessionIds:['platform-chief'], wakeBatchMs: 15, wakeTransport: 'sse', sseBackoffInitialMs: 20, sseBackoffMaxMs: 80, boardTimeoutMs: 400 }, {})!

test('Chief agent gets the hub MCP mounted with the token; other agents are left alone', async () => {
  const hub = await startFakeHub()
  try {
    const { host, mounts, add } = fakeHost()
    const bridge = new AnywhereBridge({ config: cfg(hub.url, hub.token), host, locator: new StaticChiefLocator(['chief']) })
    await bridge.onAgentCreated(add('chief'))
    await bridge.onAgentCreated(add('worker'))
    assert.deepEqual(mounts, [{ agent: 'chief', url: `${hub.url}/api/v1/mcp`, auth: `Bearer ${hub.token}`, name: 'anywhere' }])
  } finally { await hub.close() }
})

test('mount failure never throws out of the bridge', async () => {
  const hub = await startFakeHub()
  try {
    const { host, add } = fakeHost()
    host.mountMcp = async () => { throw new Error('boom') }
    const warns: string[] = []
    const bridge = new AnywhereBridge({ config: cfg(hub.url, hub.token), host, locator: new StaticChiefLocator(['chief']), log: { info() {}, warn: (m) => warns.push(m) } })
    await bridge.onAgentCreated(add('chief'))
    assert.match(warns[0] ?? '', /not mounted/)
    assert.ok(!warns.join().includes(hub.token))
  } finally { await hub.close() }
})

test('pre-step: board only on step 1 of a Chief turn, only when changed; hub down gives one notice; never blocks', async () => {
  const hub = await startFakeHub()
  try {
    const { host, add } = fakeHost()
    const chief = add('chief'); const worker = add('worker')
    const bridge = new AnywhereBridge({ config: cfg(hub.url, hub.token), host, locator: new StaticChiefLocator(['chief']) })
    const step = (agent: AgentLike, n: number) => bridge.onPreStep({ agent, turn: 1, step: n, signal: new AbortController().signal })
    hub.setBoard('B1')
    assert.deepEqual(await step(worker, 1), [])
    assert.deepEqual(await step(chief, 1), [{ text: 'B1', kind: 'anywhere-digest' }])
    assert.deepEqual(await step(chief, 2), [], 'later steps of the same turn never inject')
    assert.deepEqual(await step(chief, 1), [], 'unchanged')
    hub.setBoard('B2')
    assert.equal(((await step(chief, 1))[0] as { text: string }).text, 'B2')
    hub.failBoard(true)
    const down = await step(chief, 1)
    assert.match((down[0] as { text: string }).text, /hub unreachable/)
    assert.deepEqual(await step(chief, 1), [])
    assert.equal(bridge.stats.unreachableNotices, 1)
    assert.ok(hub.seen.auth.every((a) => a.ok))
  } finally { await hub.close() }
})

test('pre-step: Vault overview injects on step 1 for Chief and updates independently of board (cache-safe)', async () => {
  const hub = await startFakeHub()
  try {
    const { host, add } = fakeHost()
    const chief = add('chief')
    const bridge = new AnywhereBridge({ config: cfg(hub.url, hub.token), host, locator: new StaticChiefLocator(['chief']) })
    const step = (n: number) => bridge.onPreStep({ agent: chief, turn: 1, step: n, signal: new AbortController().signal })
    hub.setBoard('B1')
    hub.setVaultOverview('== Vault overview ==\n- projects/apollo')
    assert.deepEqual(await step(1), [
      { text: 'B1', kind: 'anywhere-digest' },
      { text: '== Vault overview ==\n- projects/apollo', kind: 'anywhere-vault' },
    ])
    assert.deepEqual(await step(2), [], 'step 2 never injects board or vault overview')
    assert.deepEqual(await step(1), [], 'unchanged board + vault => zero injections')
    // Only board changes => vault overview is NOT re-injected
    hub.setBoard('B2')
    assert.deepEqual(await step(1), [{ text: 'B2', kind: 'anywhere-digest' }])
    // Only vault changes => board is NOT re-injected
    hub.setVaultOverview('== Vault overview ==\n- projects/apollo\n- people/zhangsan')
    assert.deepEqual(await step(1), [{ text: '== Vault overview ==\n- projects/apollo\n- people/zhangsan', kind: 'anywhere-vault' }])
    assert.equal(bridge.stats.vaultInjected, 2)
    assert.equal(bridge.stats.vaultSkipped, 2)
  } finally { await hub.close() }
})

test('board request that hangs is cut by the timeout (turn is not blocked)', async () => {
  const { host, add } = fakeHost()
  const chief = add('chief')
  const config = resolveConfig({ hubUrl: 'http://127.0.0.1:9', token: 't', boardTimeoutMs: 50, userTimezone: 'America/Los_Angeles' }, {})!
  const hang = (_u: string, init?: RequestInit): Promise<Response> => new Promise((_res, rej) => { init?.signal?.addEventListener('abort', () => rej(new DOMException('x', 'TimeoutError'))) })
  const bridge = new AnywhereBridge({ config, host, locator: new StaticChiefLocator(['chief']), fetch: hang })
  const t0 = Date.now()
  const out = await bridge.onPreStep({ agent: chief, turn: 1, step: 1, signal: new AbortController().signal })
  assert.ok(Date.now() - t0 < 1000, 'neither the time-zone lookup nor the board may hold up the turn')
  const msgs = out as Array<{ text: string; kind: string }>
  // The time line still arrives, from the operator fallback zone, ahead of the board notice.
  assert.equal(msgs[0]?.kind, 'anywhere-time')
  assert.match(msgs[0]!.text, /^\[当前时间\] .*时区 America\/Los_Angeles/)
  assert.match(msgs[1]!.text, /unreachable/)
})

test('events: SSE wake-up reaches the Chief via followup, batched; reconnects after a drop', async () => {
  const hub = await startFakeHub()
  const { host, add } = fakeHost()
  const chief = add('chief')
  const bridge = new AnywhereBridge({ config: cfg(hub.url, hub.token), host, locator: new StaticChiefLocator(['chief']) })
  try {
    bridge.start()
    for (let i = 0; i < 100 && bridge.streamState !== 'open'; i++) await new Promise((r) => setTimeout(r, 20))
    assert.equal(bridge.streamState, 'open')
    hub.push({ id: '1', data: { type: 'turn_done', session: 'se_1', summary: 'done A',details:{receipt:true,replyTo:'chief',recipientSessionId:'platform-chief',requestId:'request-a'} } })
    hub.push({ id: '2', data: { type: 'turn_done', session: 'se_2', summary: 'done B',details:{receipt:true,replyTo:'chief',recipientSessionId:'platform-chief',requestId:'request-b'} } })
    hub.push({ event: 'ping', data: '{}' })
    for (let i = 0; i < 100 && chief.followups.length === 0; i++) await new Promise((r) => setTimeout(r, 20))
    await bridge.drain()
    assert.equal(chief.followups.length, 1, 'two events in one window -> one wake')
    const wake = chief.followups[0] as { text: string; kind: string }
    assert.equal(wake.kind, 'anywhere-event')
    assert.match(wake.text, /x2/); assert.match(wake.text, /done A/); assert.match(wake.text, /done B/)
    hub.dropEvents()
    for (let i = 0; i < 100 && hub.seen.eventConnects.length < 2; i++) await new Promise((r) => setTimeout(r, 20))
    assert.equal(hub.seen.eventConnects.length, 2)
    assert.equal(hub.seen.eventConnects[1]?.lastEventId, '2', 'resumes from the last id')
    assert.equal(bridge.stats.eventsSeen, 2)
  } finally { await bridge.stop(); await hub.close() }
})

test('events with no live Chief session are counted as dropped, not thrown', async () => {
  const hub = await startFakeHub()
  const { host } = fakeHost()
  const bridge = new AnywhereBridge({ config: cfg(hub.url, hub.token), host, locator: new StaticChiefLocator(['chief']) })
  try {
    bridge.start()
    for (let i = 0; i < 100 && bridge.streamState !== 'open'; i++) await new Promise((r) => setTimeout(r, 20))
    hub.push({ id: '9', data: { type: 'turn_done',sessionId:'worker', summary: 'y',details:{receipt:true,replyTo:'chief',recipientSessionId:'platform-chief',requestId:'request-y'} } })
    for (let i = 0; i < 100 && bridge.stats.eventsSeen < 1; i++) await new Promise((r) => setTimeout(r, 20))
    await bridge.drain()
    assert.equal(bridge.stats.wakesDropped, 1)
  } finally { await bridge.stop(); await hub.close() }
})

test('fake hub exposes the tool names the design lists (contract sanity for the demo)', () => {
  for (const n of ['agent_list', 'agent_sessions', 'agent_digest', 'agent_send', 'agent_ask', 'agent_transcript', 'agent_stop', 'session_open', 'session_resume', 'session_archive', 'task_board']) assert.ok(HUB_TOOLS.includes(n), n)
})

test('Project Bot: never mounts Chief MCP, injects [当前时间] + scoped Project Board only on step 1, and deduplicates', async () => {
  const hub = await startFakeHub()
  try {
    const { host, mounts, add } = fakeHost()
    const chief = add('chief')
    const pbot = add('pbot-sess-1')
    const locator = new StaticChiefLocator([chief.id], {
      botSessions: { ag_pbot_1: [pbot.id] },
      projectBotAgentIds: ['ag_pbot_1'],
    })
    hub.setBoard('GLOBAL_CHIEF_BOARD')
    hub.setVaultOverview('GLOBAL_VAULT_OVERVIEW')
    hub.setProjectBots([{
      projectId: 'prj_1',
      name: 'AnywhereAI',
      slug: 'anywhere-ai',
      status: 'active',
      deviceId: 'dev_mbp',
      deviceName: 'MacBook Pro',
      rootPath: '/srv/anywhere',
      docPath: 'projects/anywhere-ai',
      botAgentId: 'ag_pbot_1',
      botName: 'AnywhereAI 管家',
    }])
    hub.setProjectBoard('prj_1', {
      project: {
        id: 'prj_1',
        name: 'AnywhereAI',
        slug: 'anywhere-ai',
        status: 'active',
        deviceId: 'dev_mbp',
        deviceName: 'MacBook Pro',
        rootPath: '/srv/anywhere',
        docPath: 'projects/anywhere-ai',
        autonomyMode: 'auto_low_risk',
        statusSummary: 'M2 in progress',
      },
      deviceOnline: true,
      effectiveTier: 'act',
      agents: [{ id: 'claude', name: 'Claude Code', kind: 'claude-code', state: 'idle' }],
      sessions: [{ id: 'ses_child_1', agentId: 'claude', title: 'Build policy', cwd: '/srv/anywhere', state: 'idle', pendingCount: 0 }],
      waitingApprovals: [],
      docOverview: { path: 'projects/anywhere-ai', exists: true, openTodos: 2 },
    })

    const config = resolveConfig({
      hubUrl: hub.url,
      token: hub.token,
      injectTime: true,
      userTimezone: 'Asia/Shanghai',
      boardTimeoutMs: 400,
    }, {})!
    const bridge = new AnywhereBridge({ config, host, locator })

    await bridge.onAgentCreated(pbot)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(mounts.length, 0, 'Project Bot must NEVER mount Chief MCP token on onAgentCreated or recheck')

    const s1 = await bridge.onPreStep({ agent: pbot, turn: 1, step: 1, signal: new AbortController().signal }) as Array<{ text: string; kind: string }>
    assert.equal(mounts.length, 0, 'Project Bot must NEVER mount Chief MCP token on onPreStep')
    assert.equal(hub.seen.boardFetches, 0, 'Project Bot must never fetch chief_board')
    assert.deepEqual(hub.seen.projectBoardFetches, ['prj_1'])
    assert.equal(s1.length, 2)
    assert.equal(s1[0]!.kind, 'anywhere-time')
    assert.match(s1[0]!.text, /^\[当前时间\]/)
    assert.equal(s1[1]!.kind, 'anywhere-digest')
    assert.match(s1[1]!.text, /\[Project Board\] AnywhereAI/)
    assert.doesNotMatch(s1[1]!.text, /GLOBAL_CHIEF_BOARD/)
    assert.ok(!s1.some((m) => m.kind === 'anywhere-vault'), 'Project Bot must never receive global vault_overview')

    // Step 2 never injects
    assert.deepEqual(await bridge.onPreStep({ agent: pbot, turn: 1, step: 2, signal: new AbortController().signal }), [])
    // Unchanged project board on next turn skips board injection (time line still arrives)
    const sNext = await bridge.onPreStep({ agent: pbot, turn: 2, step: 1, signal: new AbortController().signal }) as Array<{ text: string; kind: string }>
    assert.equal(sNext.length, 1)
    assert.equal(sNext[0]!.kind, 'anywhere-time')
  } finally { await hub.close() }
})

test('wakeTick: ?targetAgentId=* routes Chief wakes to Chief and Project Bot wakes strictly to target bot session (fail-closed)', async () => {
  const hub = await startFakeHub()
  try {
    const { host, add } = fakeHost()
    const chief = add('chief-sess')
    const pbot1 = add('pbot1-sess')
    const locator = new StaticChiefLocator([chief.id], {
      botSessions: {
        ag_pbot_1: [pbot1.id],
        ag_pbot_offline: ['pbot-offline-sess'],
      },
      projectBotAgentIds: ['ag_pbot_1', 'ag_pbot_offline'],
    })

    const config = resolveConfig({
      hubUrl: hub.url,
      token: hub.token,
      wakeTransport: 'queue',
      wakeOnEvents: false,
      injectTime: false,
    }, {})!
    const bridge = new AnywhereBridge({ config, host, locator })

    hub.enqueueWake({ id: 101, kind: 'turn_done', text: 'Chief work done', targetAgentId: null })
    hub.enqueueWake({ id: 102, kind: 'turn_done', text: 'Project 1 child receipt', targetAgentId: 'ag_pbot_1' })
    hub.enqueueWake({ id: 103, kind: 'project_dispatch', text: 'Project 1 goal', targetAgentId: 'ag_pbot_1' })
    hub.enqueueWake({ id: 104, kind: 'turn_done', text: 'Offline bot receipt', targetAgentId: 'ag_pbot_offline' })

    // Run one wakeTick directly (or via short timer; invoking internal wakeTick keeps test deterministic without 2s wait)
    await (bridge as unknown as { wakeTick(): Promise<void> }).wakeTick()

    assert.deepEqual(hub.seen.wakePolls, [{ targetAgentId: '*' }, { targetAgentId: '*' }, { targetAgentId: '*' }, { targetAgentId: '*' }, { targetAgentId: '*' }])
    assert.equal(chief.followups.length, 1)
    assert.match((chief.followups[0] as { text: string }).text, /Chief work done/)
    assert.doesNotMatch((chief.followups[0] as { text: string }).text, /Project 1/, 'Project Bot wakes must never leak to Chief')
    assert.doesNotMatch((chief.followups[0] as { text: string }).text, /Offline bot receipt/, 'Offline Project Bot wake must never fall back to Chief')

    assert.equal(pbot1.followups.length, 1)
    assert.match((pbot1.followups[0] as { text: string }).text, /Project 1 child receipt/)
    assert.match((pbot1.followups[0] as { text: string }).text, /Project 1 goal/)

    assert.deepEqual(hub.seen.wakeAcks, [
      { id: 101, ok: true },
      { id: 102, ok: true },
      { id: 103, ok: true },
      { id: 104, ok: false, error: 'no live session for bot ag_pbot_offline' },
    ])
    assert.equal(bridge.stats.wakesDelivered, 3)
    assert.equal(bridge.stats.wakesDropped, 1)

    // If Project Bot session followup throws, ackWake(..., false) is called and Chief still receives nothing
    pbot1.followup = () => { throw new Error('session busy') }
    hub.enqueueWake({ id: 105, kind: 'turn_done', text: 'Throw wake', targetAgentId: 'ag_pbot_1' })
    await (bridge as unknown as { wakeTick(): Promise<void> }).wakeTick()
    assert.equal(chief.followups.length, 1)
    assert.deepEqual(hub.seen.wakeAcks.at(-1), { id: 105, ok: false, error: 'no live session for bot ag_pbot_1' })
  } finally { await hub.close() }
})

test('onPreStep: step >= 2 on non-Chief makes 0 fetchProjectBots calls (even when returning undefined), and resolveProjectForSession refreshes after TTL', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  try {
    const { host, add } = fakeHost()
    const worker = add('worker-sess')
    const pbot = add('pbot-sess')
    const locator = new StaticChiefLocator(['chief-sess'], {
      botSessions: { ag_worker: [worker.id], ag_pbot: [pbot.id] },
      projectBotAgentIds: ['ag_pbot'],
    })

    let fetchCount = 0
    let mode: 'undefined' | 'prj1' | 'prj2' = 'undefined'
    const projectBoardsSeen: string[] = []
    const stubHub = {
      async fetchBoard() { return { kind: 'not-modified' as const } },
      async fetchProjectBoard(projectId: string) {
        projectBoardsSeen.push(projectId)
        return { kind: 'ok' as const, text: `[Project Board] ${projectId}` }
      },
      async fetchProjectBots() {
        fetchCount += 1
        if (mode === 'undefined') return undefined
        return [{
          projectId: mode === 'prj1' ? 'prj_1' : 'prj_2_reassigned',
          name: 'App',
          slug: 'app',
          status: 'active' as const,
          deviceId: 'dev_1',
          deviceName: 'Mac',
          rootPath: '/srv/app',
          docPath: 'projects/app',
          botAgentId: 'ag_pbot',
          botName: 'App 管家',
        }]
      },
      async userTimezone() { return undefined },
      async dailyRun() { return {} },
      async nextWake() { return { wake: undefined } },
      async ackWake() {},
      async openEvents() { return new Response('', { status: 200 }) },
    }

    const bridge = new AnywhereBridge({
      config: resolveConfig({ hubUrl: 'http://hub.local', token: 'tok', injectTime: false }, {})!,
      host,
      locator,
      hub: stubHub,
    })

    // 1) step === 2 on non-Chief must make 0 fetchProjectBots calls even when fetchProjectBots returns undefined
    assert.deepEqual(await bridge.onPreStep({ agent: worker, turn: 1, step: 2, signal: new AbortController().signal }), [])
    assert.deepEqual(await bridge.onPreStep({ agent: pbot, turn: 1, step: 2, signal: new AbortController().signal }), [])
    assert.equal(fetchCount, 0)

    // 2) step === 1 when fetchProjectBots returns undefined is throttled within TTL
    assert.deepEqual(await bridge.onPreStep({ agent: pbot, turn: 1, step: 1, signal: new AbortController().signal }), [])
    assert.equal(fetchCount, 1)
    assert.deepEqual(await bridge.onPreStep({ agent: pbot, turn: 2, step: 1, signal: new AbortController().signal }), [])
    assert.equal(fetchCount, 1, 'repeated step === 1 within TTL throttled when fetchProjectBots returned undefined')

    // 3) After TTL expires, step === 1 discovers prj_1; step === 2 makes 0 calls
    t.mock.timers.tick(10_500)
    mode = 'prj1'
    const out1 = await bridge.onPreStep({ agent: pbot, turn: 3, step: 1, signal: new AbortController().signal }) as Array<{ text: string }>
    assert.equal(fetchCount, 2)
    assert.deepEqual(projectBoardsSeen, ['prj_1'])
    assert.match(out1[0]!.text, /prj_1/)
    assert.deepEqual(await bridge.onPreStep({ agent: pbot, turn: 3, step: 2, signal: new AbortController().signal }), [])
    assert.equal(fetchCount, 2)

    // 4) Reassignment to prj_2_reassigned is picked up after TTL
    mode = 'prj2'
    await bridge.onPreStep({ agent: pbot, turn: 4, step: 1, signal: new AbortController().signal })
    assert.equal(fetchCount, 2, 'cached prj_1 within TTL')
    t.mock.timers.tick(10_500)
    const out2 = await bridge.onPreStep({ agent: pbot, turn: 5, step: 1, signal: new AbortController().signal }) as Array<{ text: string }>
    assert.equal(fetchCount, 3)
    assert.deepEqual(projectBoardsSeen, ['prj_1', 'prj_1', 'prj_2_reassigned'])
    assert.match(out2[0]!.text, /prj_2_reassigned/)
  } finally {
    t.mock.timers.reset()
  }
})

test('busy-session safety net: queue-mode wakes defer with defer=true, SSE wakes & daily digest queue until turn/end', async () => {
  const hub = await startFakeHub()
  try {
    const { host, add } = fakeHost()
    const chief = add('chief-live')
    const pbot = add('pbot-idle')
    const locator = new StaticChiefLocator([chief.id], {
      botSessions: { ag_pbot_1: [pbot.id] },
      projectBotAgentIds: ['ag_pbot_1'],
    })

    // 1) Queue transport: Chief is mid-turn; Chief wakes defer with defer=true while idle Project Bot wakes still deliver
    const qConfig = resolveConfig({
      hubUrl: hub.url,
      token: hub.token,
      wakeTransport: 'queue',
      wakeOnEvents: false,
      injectTime: false,
    }, {})!
    const qBridge = new AnywhereBridge({ config: qConfig, host, locator })
    qBridge.onSessionEvent(chief.id, { type: 'turn/start' })

    hub.enqueueWake({ id: 201, kind: 'acceptance_decided', text: 'User approved card', targetAgentId: null })
    hub.enqueueWake({ id: 202, kind: 'turn_done', text: 'Child finished', targetAgentId: 'ag_pbot_1' })

    await (qBridge as unknown as { wakeTick(): Promise<void> }).wakeTick()
    assert.equal(chief.followups.length, 0, 'busy Chief must not receive followup mid-turn')
    assert.equal(pbot.followups.length, 1, 'idle Project Bot still receives its wake')
    assert.deepEqual(hub.seen.wakeAcks, [
      { id: 201, ok: false, error: 'session_busy', defer: true },
      { id: 202, ok: true },
    ])
    assert.equal(qBridge.stats.wakesDeferredBusy, 1)

    // Once Chief turn ends, subsequent wake delivers cleanly
    qBridge.onSessionEvent(chief.id, { type: 'turn/end' })
    hub.enqueueWake({ id: 203, kind: 'acceptance_decided', text: 'User approved card (retry)', targetAgentId: null })
    await (qBridge as unknown as { wakeTick(): Promise<void> }).wakeTick()
    assert.equal(chief.followups.length, 1)
    assert.match((chief.followups[0] as { text: string }).text, /User approved card/)

    // 2) SSE wakes + dailyTick while Chief is busy: queue locally and flush in FIFO order on turn/end
    const sseBridge = new AnywhereBridge({ config: cfg(hub.url, hub.token), host, locator: new StaticChiefLocator([chief.id]) })
    let dailyCalls = 0
    const dailyStub = (sseBridge as unknown as { hub: { dailyRun: () => Promise<{ prompt?: string }> } }).hub
    dailyStub.dailyRun = async () => { dailyCalls += 1; return { prompt: 'Daily journal prompt' } }

    sseBridge.onSessionEvent(chief.id, { type: 'turn/start' })
    await (sseBridge as unknown as { dailyTick(): Promise<void> }).dailyTick()
    assert.equal(dailyCalls, 0, 'dailyTick skips while Chief is mid-turn')

    ;(sseBridge as unknown as { deliverWake(text: string, events: unknown[]): void }).deliverWake('Queued SSE event', [{ kind: 'dispatch_receipt' }])
    await sseBridge.drain()
    assert.equal(chief.followups.length, 1, 'SSE wake stayed queued during active turn')

    sseBridge.onSessionEvent(chief.id, { type: 'turn/end' })
    await sseBridge.drain()
    assert.equal(chief.followups.length, 2, 'queued SSE wake flushed immediately after turn/end')
    assert.match((chief.followups[1] as { text: string }).text, /Queued SSE event/)

    await (sseBridge as unknown as { dailyTick(): Promise<void> }).dailyTick()
    assert.equal(dailyCalls, 1)
    assert.equal(chief.followups.length, 3)
    assert.match((chief.followups[2] as { text: string }).text, /Daily journal prompt/)
  } finally {
    await hub.close()
  }
})

test('custom subordinate Bot: never gets Chief board/vault overview, receives [当前时间] on step 1, and built-in worker stays silent', async () => {
  const hub = await startFakeHub()
  try {
    const { host, add } = fakeHost()
    const chief = add('chief-sess')
    const customBot = add('custom-bot-sess')
    const monitorBot = add('monitor-bot-sess')
    const locator = new StaticChiefLocator([chief.id], {
      botSessions: {
        ag_custom: [customBot.id],
        ag_monitor: [monitorBot.id],
      },
      workerBotAgentIds: ['ag_monitor'],
    })
    const bridge = new AnywhereBridge({
      config: resolveConfig({ hubUrl: hub.url, token: hub.token, wakeOnEvents: false, injectTime: true, userTimezone: 'Asia/Shanghai' }, {})!,
      host,
      locator,
    })

    const subStep1 = await bridge.onPreStep({ agent: customBot, turn: 1, step: 1, signal: new AbortController().signal }) as Array<{ kind?: string; text: string }>
    assert.equal(subStep1.length, 1)
    assert.equal(subStep1[0]!.kind, 'anywhere-time')
    assert.match(subStep1[0]!.text, /^\[当前时间\]/)
    assert.equal(hub.seen.boardFetches, 0, 'custom subordinate Bot must never fetch Chief board')

    const subStep2 = await bridge.onPreStep({ agent: customBot, turn: 1, step: 2, signal: new AbortController().signal })
    assert.deepEqual(subStep2, [])

    const monStep1 = await bridge.onPreStep({ agent: monitorBot, turn: 1, step: 1, signal: new AbortController().signal })
    assert.deepEqual(monStep1, [], 'built-in worker session does not inject [当前时间]')
  } finally {
    await hub.close()
  }
})


