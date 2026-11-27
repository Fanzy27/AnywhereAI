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
