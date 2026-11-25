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
