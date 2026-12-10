/**
 * Multi-Bot round, hub side (bot-feature contract §4): `POST /api/v1/bots` finds the unique online Bot host, calls
 * `node.bot.create`, opens the Bot's single read-only conversation; `GET /api/v1/bots` lists chief + Bots with their
 * unarchived conversation; single-session rules generalize from `super` to `{super, server-bot}`. Real REST + WS.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, nodeHello, waitFor, type Env } from './helpers.ts'

const decl = (id: string, kind: string, name?: string) => ({ ...(nodeHello().agents[0] as any), id, kind, ...(name ? { name } : {}) })
const botDecl = (id: string, name: string) => ({
  ...decl(id, 'server-bot', name), engine: { runtime: 'dsh', model: 'claude-opus-4' },
})

interface Scripted {
  device: TestDevice
  deviceId: string
  opens: any[]
  creates: any[]
  leases: any[]
  catalogs: any[]
  configures: any[]
  sessions: Map<string, Record<string, unknown>>
  /** the bot id the next node.bot.create mints */
  nextBotId: string
  deletes: string[]
}

async function botHostDevice(env: Env, name: string, superId = 'chief'): Promise<Scripted> {
  const pair = await env.pairDevice(name)
  const device = new TestDevice(env, pair.token, name)
  device.agents = [decl(superId, 'super', 'Anywhere')]
  const scripted: Scripted = { device, deviceId: pair.deviceId, opens: [], creates: [], leases: [], catalogs: [], configures: [], sessions: new Map(), nextBotId: 'bot-1', deletes: [] }
  device.handlers.set('node.bot.create', (p: any) => {
    scripted.creates.push(p)
    const id = scripted.nextBotId
    return { agent: botDecl(id, p.name) }
  })
  device.handlers.set('node.bot.delete', (p: any) => {
    scripted.deletes.push(p.agentId)
    return { deleted: true }
  })
  device.handlers.set('node.session.archive', () => ({ archived: true }))
  device.handlers.set('node.session.open', (p: any) => {
    scripted.opens.push(p)
    const meta = { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: p.startedBy ?? 'you', writes: p.writes, ...(p.cwd ? { cwd: p.cwd } : {}), ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}) }
    scripted.sessions.set(p.sessionId, meta)
    return { session: meta }
  })
  device.handlers.set('node.session.list', (p: any) => ({ sessions: [...scripted.sessions.values()].filter((s) => s['agentId'] === p.agentId) }))
  device.handlers.set('node.lease.acquire', (p: any) => {
    scripted.leases.push(p)
    return { lease: { leaseId: 'l1', deviceId: pair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: 1 } }
  })
  device.handlers.set('node.agent.catalog', (p: any) => {
    scripted.catalogs.push(p)
    return { agentId: p.agentId, models: [{ id: 'm1' }, { id: 'm2' }], model: 'm1', canSwitch: true, source: 'runtime' }
  })
  device.handlers.set('node.session.configure', (p: any) => {
    scripted.configures.push(p)
    const cur = scripted.sessions.get(p.sessionId)!
    const next = { ...cur, ...(typeof p.model === 'string' ? { model: p.model } : {}), ...(typeof p.effort === 'string' ? { effort: p.effort } : {}) }
    scripted.sessions.set(p.sessionId, next)
    return { session: next }
  })
  await device.connect()
  return scripted
}

let env: Env
let host: Scripted
let plain: Scripted

before(async () => {
  env = await makeEnv()
  host = await botHostDevice(env, 'chief-dev', 'chief')
  // a device with only a CLI agent never counts as a Bot host
  const pair = await env.pairDevice('plain-dev')
  const device = new TestDevice(env, pair.token, 'plain-dev')
  device.agents = [decl('agent-x', 'cli', 'CLI')]
  plain = { device, deviceId: pair.deviceId, opens: [], creates: [], leases: [], catalogs: [], configures: [], sessions: new Map(), nextBotId: 'bot-x', deletes: [] }
  await device.connect()
})
after(async () => { host.device.close(); plain.device.close(); await env.close() })

test('GET /api/v1/bots lists the chief (single-session kind) with no conversation until one exists', async () => {
  const r = await env.http('GET', '/api/v1/bots')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const ids = r.body.bots.map((b: any) => `${b.agent.id}:${b.agent.kind}`)
  assert.ok(ids.includes('chief:super'), JSON.stringify(r.body.bots))
  assert.ok(!ids.some((x: string) => x.startsWith('agent-x:')), 'only chief/Bot agents are listed, never a CLI agent')
  const chief = r.body.bots.find((b: any) => b.agent.id === 'chief')
  assert.equal('sessionId' in chief, false, 'no conversation yet => no sessionId field')
  assert.equal(chief.agent.deviceId, host.deviceId); assert.equal(chief.agent.deviceOnline, true)
})

test('POST /api/v1/bots creates the Bot on the unique online host and opens its one read-only conversation', async () => {
  const r = await env.http('POST', '/api/v1/bots', { body: { name: 'Release Bot', role: 'ship releases', instructions: 'Always write a changelog.', model: 'claude-opus-4', effort: 'high', color: '#3b82f6' } })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  assert.deepEqual(host.creates, [{ name: 'Release Bot', role: 'ship releases', instructions: 'Always write a changelog.', model: 'claude-opus-4', effort: 'high', color: '#3b82f6' }], 'params forwarded verbatim')
  assert.equal(r.body.agent.id, 'bot-1'); assert.equal(r.body.agent.kind, 'server-bot'); assert.equal(r.body.agent.name, 'Release Bot')
  assert.equal(r.body.session.agentId, 'bot-1'); assert.equal(r.body.session.title, 'Release Bot')
  assert.equal(r.body.session.writes, false); assert.equal(r.body.session.permissionMode, 'read'); assert.equal(r.body.session.startedBy, 'you')
  // the open is read-only and never touches the CLI write lease (a Bot has no cwd to lock)
  assert.equal(host.opens.length, 1)
  assert.equal(host.opens[0].agentId, 'bot-1'); assert.equal(host.opens[0].writes, false); assert.equal(host.opens[0].permissionMode, 'read'); assert.equal(host.opens[0].title, 'Release Bot')
  assert.deepEqual(host.leases, [], 'writes:false never triggers node.lease.acquire')
  // the created agent is registered in the hub declaration (the device pushed a hello, and the hub can fall back to this)
  const dev = await env.auth.getDevice(host.deviceId)
  assert.ok(((dev?.node_hello as any)?.agents ?? []).some((a: any) => a.id === 'bot-1' && a.kind === 'server-bot'))
  // a bot creation is audited
  const audit = await env.db.query<{ action: string; target_id: string }>(`SELECT action, target_id FROM audit_log WHERE action='bot.create' ORDER BY at DESC LIMIT 1`)
  assert.equal(audit.rows[0]?.target_id, 'bot-1')
  // the conversation is now discoverable through the bot list
  const list = await env.http('GET', '/api/v1/bots')
  const bot = list.body.bots.find((b: any) => b.agent.id === 'bot-1')
  assert.equal(bot.sessionId, r.body.session.id)
})

test('the new Bot agent is routable by id: catalogue and configure are forwarded to its device entry', async () => {
  const bot = (await env.http('GET', '/api/v1/bots')).body.bots.find((b: any) => b.agent.id === 'bot-1')
  const cat = await env.http('GET', `/api/v1/agents/bot-1/catalog?deviceId=${host.deviceId}`)
  assert.equal(cat.status, 200, JSON.stringify(cat.body))
  assert.deepEqual(cat.body.catalog.models.map((m: any) => m.id), ['m1', 'm2'])
  assert.deepEqual(host.catalogs, [{ agentId: 'bot-1' }], 'the catalogue probe names the BOT agent id')
  const patch = await env.http('PATCH', `/api/v1/sessions/${bot.sessionId}`, { body: { model: 'm2', effort: 'low' } })
  assert.equal(patch.status, 200, JSON.stringify(patch.body))
  assert.equal(patch.body.session.model, 'm2'); assert.equal(patch.body.session.effort, 'low')
  assert.equal(host.configures[0].sessionId, bot.sessionId, 'the configure call targets the Bot conversation')
  assert.equal(host.configures[0].model, 'm2'); assert.equal(host.configures[0].effort, 'low')
})

test('a Bot has ONE conversation: a second ensure returns the same session and archiving is refused', async () => {
  const created = await env.http('GET', '/api/v1/bots').then((r) => r.body.bots.find((b: any) => b.agent.id === 'bot-1'))
  const first = created.sessionId as string
  const again = await env.http('POST', '/api/v1/sessions', { body: { deviceId: host.deviceId, agentId: 'bot-1', mode: 'new' } })
  assert.equal(again.status, 201, JSON.stringify(again.body))
  assert.equal(again.body.session.id, first, 'the single-session ensure returns the existing conversation')
  assert.equal(host.opens.length, 1, 'a live device session is not re-opened')
  const blocked = await env.http('POST', `/api/v1/sessions/${first}/archive`, { body: {} })
  assert.equal(blocked.status, 403); assert.equal(blocked.body.error.code, 'E_FORBIDDEN')
  assert.equal(blocked.body.error.message, 'Bot has one permanent conversation')
  // A Bot whose conversation is gone (archived/failed create) is not a platform Bot: it is omitted from the list.
  await env.db.query(`UPDATE sessions SET state='archived' WHERE id=$1`, [first])
  const list = await env.http('GET', '/api/v1/bots')
  assert.equal(list.body.bots.some((b: any) => b.agent.id === 'bot-1'), false, 'a Bot without a conversation is not reported')
  await env.db.query(`UPDATE sessions SET state='idle' WHERE id=$1`, [first])
})

test('Bot creation refuses ambiguity (409 E_DEVICE_AMBIGUOUS) and absence (404 E_NO_AGENT)', async () => {
  const second = await botHostDevice(env, 'second-chief', 'chief-2')
  try {
    const ambiguous = await env.http('POST', '/api/v1/bots', { body: { name: 'Two Hosts' } })
    assert.equal(ambiguous.status, 409, JSON.stringify(ambiguous.body))
    assert.equal(ambiguous.body.error.code, 'E_DEVICE_AMBIGUOUS')
    assert.equal(host.creates.length, 1, 'nothing was created on either host')
    assert.equal(second.creates.length, 0)
  } finally { second.device.close(); await waitFor(() => !env.hub.isOnline(second.deviceId)) }
  // the only remaining super device goes offline => no Bot host at all
  host.device.close()
  await waitFor(() => !env.hub.isOnline(host.deviceId))
  const none = await env.http('POST', '/api/v1/bots', { body: { name: 'No Host' } })
  assert.equal(none.status, 404, JSON.stringify(none.body)); assert.equal(none.body.error.code, 'E_NO_AGENT')
  await host.device.connect()
  await waitFor(() => env.hub.isOnline(host.deviceId))
})

test('POST /api/v1/bots validates the body and needs the write scope', async () => {
  const bad = await env.http('POST', '/api/v1/bots', { body: { name: '' } })
  assert.equal(bad.status, 400, JSON.stringify(bad.body)); assert.equal(bad.body.error.code, 'E_VALIDATION')
  const read = await env.pairDevice('reader', 'client', 'read')
  const forbidden = await env.http('POST', '/api/v1/bots', { body: { name: 'Nope' }, token: read.token })
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.body)); assert.equal(forbidden.body.error.code, 'E_FORBIDDEN')
})



test('DELETE /api/v1/bots/:agentId archives the conversation, deletes the runtime object and drops the declaration', async () => {
  host.nextBotId = 'bot-del'
  const created = await env.http('POST', '/api/v1/bots', { body: { name: 'Delete Me' } })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const sessionId = created.body.session.id as string
  const removed = await env.http('DELETE', `/api/v1/bots/bot-del?deviceId=${host.deviceId}`)
  assert.equal(removed.status, 200, JSON.stringify(removed.body))
  assert.equal(removed.body.deleted, true)
  assert.deepEqual(host.deletes, ['bot-del'], 'the runtime is asked to delete exactly that Bot')
  const row = (await env.db.query<{ state: string }>(`SELECT state FROM sessions WHERE id=$1`, [sessionId])).rows[0]
  assert.equal(row?.state, 'archived', "the Bot's conversation is archived, not erased")
  const list = await env.http('GET', '/api/v1/bots')
  assert.equal(list.body.bots.some((b: any) => b.agent.id === 'bot-del'), false)
  const dev = await env.auth.getDevice(host.deviceId)
  assert.ok(!((dev?.node_hello as any)?.agents ?? []).some((a: any) => a.id === 'bot-del'), 'the declaration no longer carries the deleted Bot')
  const audit = await env.db.query<{ action: string; target_id: string }>(`SELECT action, target_id FROM audit_log WHERE action='bot.delete' ORDER BY at DESC LIMIT 1`)
  assert.equal(audit.rows[0]?.target_id, 'bot-del')
  const again = await env.http('DELETE', `/api/v1/bots/bot-del?deviceId=${host.deviceId}`)
  assert.equal(again.status, 404, JSON.stringify(again.body)); assert.equal(again.body.error.code, 'E_NOT_FOUND')
})

test('DELETE refuses the built-in chief and non-Bot agents', async () => {
  const chief = await env.http('DELETE', `/api/v1/bots/chief?deviceId=${host.deviceId}`)
  assert.equal(chief.status, 409, JSON.stringify(chief.body)); assert.equal(chief.body.error.code, 'E_CONFLICT')
  const cli = await env.http('DELETE', `/api/v1/agents/agent-x`)
  // No agent-delete route exists (only Bot deletion); this documents the boundary.
  assert.equal(cli.status, 404)
  const cliBot = await env.http('DELETE', `/api/v1/bots/agent-x?deviceId=${plain.deviceId}`)
  assert.equal(cliBot.status, 400, JSON.stringify(cliBot.body)); assert.equal(cliBot.body.error.code, 'E_VALIDATION')
})

// ── worker sessions (monitor worker round, contract §A) ─────────────────────────────────────────────────────────
test('worker sessions: a server-bot can own an EXTRA read-only conversation; lists and the permanent conversation ignore it', async () => {
  host.nextBotId = 'worker-bot'
  const created = await env.http('POST', '/api/v1/bots', { body: { name: 'Worker Owner' } })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const mainSessionId = created.body.session.id as string
  const opened = await env.hub.openSession({
    deviceId: host.deviceId, agentId: 'worker-bot', mode: 'new', engineRef: 'worker-bot', worker: true,
    permissionMode: 'read', writes: false, startedBy: 'chief', title: '监控窗口 12345678',
  })
  const workerId = opened.session.id
  assert.notEqual(workerId, mainSessionId, 'a worker session is an EXTRA conversation, not the permanent one')
  assert.equal(opened.session.worker, true, 'the returned meta carries worker:true')
  assert.equal(opened.session.writes, false); assert.equal(opened.session.permissionMode, 'read'); assert.equal(opened.session.title, '监控窗口 12345678')
  // the device was asked for a worker session and a read-only one never touches the write lease
  const workerOpen = host.opens.find((o: any) => o.sessionId === workerId)!
  assert.equal(workerOpen.worker, true, 'node.session.open carries worker:true')
  assert.deepEqual(host.leases, [])
  const row = (await env.db.query<{ worker: boolean }>(`SELECT worker FROM sessions WHERE id=$1`, [workerId])).rows[0]!
  assert.equal(row.worker, true, 'the worker flag is persisted on the sessions row')
  // the ordinary session list never exposes the worker session
  const list = await env.http('GET', '/api/v1/sessions', { query: { agentId: 'worker-bot' } })
  assert.equal(list.status, 200, JSON.stringify(list.body))
  assert.deepEqual(list.body.sessions.map((s: any) => s.id), [mainSessionId])
  // Single-session lookups still resolve to the permanent conversation, never to the worker row
  const bots = await env.http('GET', '/api/v1/bots')
  assert.equal(bots.body.bots.find((b: any) => b.agent.id === 'worker-bot').sessionId, mainSessionId)
  const ensure = await env.hub.openSession({ deviceId: host.deviceId, agentId: 'worker-bot', mode: 'new' })
  assert.equal(ensure.session.id, mainSessionId, 'the single-session ensure returns the permanent conversation')
  // The one single-session exception: the WORKER session may be archived (its window ended)...
  const archived = await env.hub.archiveSession(workerId)
  assert.equal(archived.archived, true)
  assert.equal((await env.db.query<{ state: string }>(`SELECT state FROM sessions WHERE id=$1`, [workerId])).rows[0]?.state, 'archived')
  // ...while the Bot's permanent conversation still refuses archival
  await assert.rejects(env.hub.archiveSession(mainSessionId), (e: any) => e.code === 'E_FORBIDDEN')
  // worker sessions are server-bot only: the Chief (super) and CLI agents are rejected before any device call
  const opensBefore = host.opens.length
  await assert.rejects(env.hub.openSession({ deviceId: host.deviceId, agentId: 'chief', mode: 'new', worker: true }), (e: any) => e.code === 'E_VALIDATION')
  assert.equal(host.opens.length, opensBefore, 'a rejected worker open never reaches the device')
})

test('ensureDeviceSession reopens a lost worker session AS a worker, never as the Bot permanent conversation', async () => {
  host.nextBotId = 'worker-bot-2'
  const created = await env.http('POST', '/api/v1/bots', { body: { name: 'Worker Owner 2' } })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const agentId = created.body.agent.id as string
  const mainSessionId = created.body.session.id as string
  const opened = await env.hub.openSession({
    deviceId: host.deviceId, agentId, mode: 'new', engineRef: agentId, worker: true,
    permissionMode: 'read', writes: false, startedBy: 'chief', title: '监控窗口 abcdef12',
  })
  const workerId = opened.session.id
  // The runtime restarted and lost the session: it is gone from node.session.list and the first send says so.
  host.sessions.delete(workerId)
  let sends = 0
  host.device.handlers.set('node.session.send', (p: any) => {
    sends += 1
    if (sends === 1) throw Object.assign(new Error('unknown session'), { code: 'E_SESSION_NOT_FOUND' })
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  const opensBefore = host.opens.length
  try {
    const delivered = await env.hub.deliver(workerId, { text: '处理窗口', when: 'now', clientMessageId: 'window:abcdef12' })
    assert.equal(delivered.delivery, 'landed', 'the delivery succeeds after the repair open')
    assert.equal(sends, 2, 'the send is retried exactly once')
    const repair = host.opens.slice(opensBefore).find((o: any) => o.sessionId === workerId)
    assert.ok(repair, 'the lost worker session is re-opened')
    assert.equal(repair.worker, true, 'the repair path preserves worker:true')
    assert.notEqual(mainSessionId, workerId)
  } finally { host.device.handlers.delete('node.session.send') }
})

test('per-Bot model/effort config stays independent, invalidates cached catalog, and /agents returns real Bot role', async () => {
  host.nextBotId = 'bot-cfg-a'
  const a = await env.http('POST', '/api/v1/bots', {
    body: { name: 'Model Bot A', role: '文献检索与综述', model: 'm1', effort: 'low' },
  })
  assert.equal(a.status, 201, JSON.stringify(a.body))
  assert.equal(a.body.session.model, 'm1')
  assert.equal(a.body.session.effort, 'low')

  host.nextBotId = 'bot-cfg-b'
  const b = await env.http('POST', '/api/v1/bots', {
    body: { name: 'Model Bot B', role: '代码与架构评审', model: 'm2', effort: 'high' },
  })
  assert.equal(b.status, 201, JSON.stringify(b.body))
  assert.equal(b.body.session.model, 'm2')
  assert.equal(b.body.session.effort, 'high')

  // Warm the Hub catalog cache for bot-cfg-a, then switch its model/effort via PATCH /sessions/:id.
  const catCountBefore = host.catalogs.length
  const cat1 = await env.http('GET', `/api/v1/agents/bot-cfg-a/catalog`, { query: { deviceId: host.deviceId } })
  assert.equal(cat1.status, 200)
  assert.equal(host.catalogs.length, catCountBefore + 1)

  const patchA = await env.http('PATCH', `/api/v1/sessions/${a.body.session.id}`, {
    body: { model: 'm2', effort: 'max' },
  })
  assert.equal(patchA.status, 200, JSON.stringify(patchA.body))
  assert.equal(patchA.body.session.model, 'm2')
  assert.equal(patchA.body.session.effort, 'max')

  // Cache for bot-cfg-a must be invalidated immediately so the next catalog read queries the device fresh.
  const cat2 = await env.http('GET', `/api/v1/agents/bot-cfg-a/catalog`, { query: { deviceId: host.deviceId } })
  assert.equal(cat2.status, 200)
  assert.equal(host.catalogs.length, catCountBefore + 2, 'PATCH session model/effort must invalidate Hub catalog cache')

  // Verify /agents reports each Bot's own persisted preferences AND genuine Bot role (not empty/runtime fallback).
  const agentsRes = await env.http('GET', '/api/v1/agents')
  assert.equal(agentsRes.status, 200)
  const agentA = agentsRes.body.agents.find((x: any) => x.id === 'bot-cfg-a')
  const agentB = agentsRes.body.agents.find((x: any) => x.id === 'bot-cfg-b')
  assert.equal(agentA?.preferences?.model, 'm2')
  assert.equal(agentA?.preferences?.effort, 'max')
  assert.equal(agentB?.preferences?.model, 'm2')
  assert.equal(agentB?.preferences?.effort, 'high', 'changing Bot A must not affect Bot B effort')
  assert.equal(agentA?.role, '文献检索与综述')
  assert.equal(agentB?.role, '代码与架构评审')
})

test('deleted Bot never reappears in /agents, /bots, or /devices even after stale node_hello or pre-existing dirty DB row', async () => {
  host.nextBotId = 'bot-ghost-1'
  const created = await env.http('POST', '/api/v1/bots', { body: { name: 'Ghost Guard' } })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const sessionId = created.body.session.id as string

  const removed = await env.http('DELETE', `/api/v1/bots/bot-ghost-1?deviceId=${host.deviceId}`)
  assert.equal(removed.status, 200, JSON.stringify(removed.body))

  // 1) Replay a stale node_hello containing the deleted Bot via saveNodeHello: it must be stripped at the gate.
  const devRow = await env.auth.getDevice(host.deviceId)
  const curHello = devRow!.node_hello as any
  await env.hub.saveNodeHello(
    host.deviceId,
    {
      ...curHello,
      revision: (curHello.revision ?? 1) + 5,
      agents: [...(curHello.agents ?? []), botDecl('bot-ghost-1', 'Ghost Guard')],
    },
    { force: true },
  )
  const devAfterReplay = await env.auth.getDevice(host.deviceId)
  assert.equal(
    ((devAfterReplay?.node_hello as any)?.agents ?? []).some((a: any) => a.id === 'bot-ghost-1'),
    false,
    'saveNodeHello must strip soft-deleted server-bots from incoming node_hello frames',
  )

  // 2) Even if a legacy/corrupted DB row ALREADY has the deleted Bot inside devices.node_hello, /agents, /bots, and /devices must filter it out.
  await env.db.query(
    `UPDATE devices SET node_hello = jsonb_set(node_hello, '{agents}', COALESCE(node_hello->'agents', '[]'::jsonb) || $2::jsonb) WHERE id = $1`,
    [host.deviceId, JSON.stringify([botDecl('bot-ghost-1', 'Ghost Guard')])],
  )
  const [agentsRes, botsRes, devicesRes] = await Promise.all([
    env.http('GET', '/api/v1/agents'),
    env.http('GET', '/api/v1/bots'),
    env.http('GET', '/api/v1/devices'),
  ])
  assert.equal(agentsRes.body.agents.some((a: any) => a.id === 'bot-ghost-1' || a.botId === 'bot-ghost-1'), false, '/agents must exclude deleted Bot')
  assert.equal(botsRes.body.bots.some((b: any) => b.agent.id === 'bot-ghost-1'), false, '/bots must exclude deleted Bot')
  const hostDevEntry = devicesRes.body.devices.find((d: any) => d.id === host.deviceId)
  assert.equal((hostDevEntry?.agents ?? []).some((a: any) => a.id === 'bot-ghost-1'), false, '/devices must exclude deleted Bot')
  const sessRow = (await env.db.query<{ state: string }>(`SELECT state FROM sessions WHERE id=$1`, [sessionId])).rows[0]
  assert.equal(sessRow?.state, 'archived')
})

test('DELETE /api/v1/bots/:id succeeds for registry-only CLI Bot and switched Bot even when ?deviceId= names the rebound CLI host', async () => {
  // 1) Registry-only Bot hosted on a CLI device (never declared as server-bot in node_hello)
  const regCreate = await env.http('POST', '/api/v1/bots/registry', {
    body: {
      name: 'Codex Registry Bot',
      kind: 'custom',
      executionMode: 'local',
      executorKind: 'local-cli',
      hostDeviceId: plain.deviceId,
      hostAgentId: 'agent-x',
      declaredCapabilities: {
        mcpClient: true,
        memoryMcp: true,
        serverDocsApi: true,
        authReady: true,
      },
    },
  })
  assert.equal(regCreate.status, 201, JSON.stringify(regCreate.body))
  const regBotId = regCreate.body.bot.id as string
  const regSid = regCreate.body.sessionId as string
  assert.ok((await env.http('GET', '/api/v1/agents')).body.agents.some((a: any) => a.id === regBotId))

  // UI passes ?deviceId=<hostDeviceId> (plain.deviceId) even though regBotId is not in plain.node_hello
  const delReg = await env.http('DELETE', `/api/v1/bots/${encodeURIComponent(regBotId)}?deviceId=${encodeURIComponent(plain.deviceId)}`)
  assert.equal(delReg.status, 200, JSON.stringify(delReg.body))
  assert.equal(delReg.body.deleted, true)
  const regSessAfter = (await env.db.query<{ state: string }>(`SELECT state FROM sessions WHERE id=$1`, [regSid])).rows[0]
  assert.equal(regSessAfter?.state, 'archived', 'registry Bot primary session must be archived on delete')
  assert.equal((await env.http('GET', '/api/v1/agents')).body.agents.some((a: any) => a.id === regBotId || a.botId === regBotId), false)

  // 2) DS-Bot created on `host`, then rebound in registry/session to `plain:agent-x`, then deleted with `?deviceId=${plain.deviceId}`
  host.nextBotId = 'bot-rebound-del'
  const dshCreated = await env.http('POST', '/api/v1/bots', { body: { name: 'Rebound Bot' } })
  assert.equal(dshCreated.status, 201, JSON.stringify(dshCreated.body))
  const reboundSid = dshCreated.body.session.id as string
  await env.db.query(
    `UPDATE bots SET execution_mode='local', executor_kind='local-cli', host_device_id=$2, host_agent_id='agent-x' WHERE id=$1`,
    ['bot-rebound-del', plain.deviceId],
  )
  await env.db.query(
    `UPDATE sessions SET device_id=$2, agent_id='agent-x', bot_id=$1 WHERE id=$3`,
    ['bot-rebound-del', plain.deviceId, reboundSid],
  )
  const deletesBefore = host.deletes.length
  const delRebound = await env.http('DELETE', `/api/v1/bots/bot-rebound-del?deviceId=${encodeURIComponent(plain.deviceId)}`)
  assert.equal(delRebound.status, 200, JSON.stringify(delRebound.body))
  assert.equal(host.deletes.slice(deletesBefore).includes('bot-rebound-del'), true, 'original DSH host must also receive node.bot.delete')
  const reboundSessAfter = (await env.db.query<{ state: string }>(`SELECT state FROM sessions WHERE id=$1`, [reboundSid])).rows[0]
  assert.equal(reboundSessAfter?.state, 'archived', 'rebound session (matched by bot_id) must be archived on delete')
  assert.equal((await env.http('GET', '/api/v1/agents')).body.agents.some((a: any) => a.id === 'bot-rebound-del' || a.botId === 'bot-rebound-del'), false)
})

test('deleteBot keeps session unarchived when node.bot.delete fails transiently, and cleans up cleanly when runtime reports E_NOT_FOUND', async () => {
  host.nextBotId = 'bot-fail-safe'
  const created = await env.http('POST', '/api/v1/bots', { body: { name: 'Fail Safe Bot' } })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const sid = created.body.session.id as string

  const origHandler = host.device.handlers.get('node.bot.delete')!
  try {
    // 1) Transient runtime failure: delete fails AND conversation stays intact (not archived into a half-deleted ghost!)
    host.device.handlers.set('node.bot.delete', () => {
      throw Object.assign(new Error('transient boom'), { code: 'E_INTERNAL' })
    })
    const failed = await env.http('DELETE', `/api/v1/bots/bot-fail-safe?deviceId=${host.deviceId}`)
    assert.equal(failed.status, 500, JSON.stringify(failed.body))
    const sessStillIdle = (await env.db.query<{ state: string }>(`SELECT state FROM sessions WHERE id=$1`, [sid])).rows[0]
    assert.equal(sessStillIdle?.state, 'idle', 'conversation must NOT be archived if node.bot.delete fails')

    // 2) Runtime reports E_NOT_FOUND (already removed on runtime): Hub finishes cleanup instead of stranding a zombie Bot
    host.device.handlers.set('node.bot.delete', () => {
      throw Object.assign(new Error('unknown bot'), { code: 'E_NOT_FOUND' })
    })
    const cleaned = await env.http('DELETE', `/api/v1/bots/bot-fail-safe?deviceId=${host.deviceId}`)
    assert.equal(cleaned.status, 200, JSON.stringify(cleaned.body))
    assert.equal(cleaned.body.deleted, true)
    const sessArchived = (await env.db.query<{ state: string }>(`SELECT state FROM sessions WHERE id=$1`, [sid])).rows[0]
    assert.equal(sessArchived?.state, 'archived')
    assert.equal((await env.http('GET', '/api/v1/agents')).body.agents.some((a: any) => a.id === 'bot-fail-safe'), false)
  } finally {
    host.device.handlers.set('node.bot.delete', origHandler)
  }
})
