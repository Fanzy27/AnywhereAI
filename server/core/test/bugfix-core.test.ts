/**
 * Core-side bugfix round (bugfix-contract-2026-11-22 §3). Own work.
 * Covers: agent model catalogue (forward + 60 s cache + offline 503), session PATCH (hub-owned title, forwarded model/effort, null clears),
 * automatic/engine titles, cross-session inbox from durable state, durable device presence (never a wake event), Super Agent ensure,
 * delivery repair after E_SESSION_NOT_FOUND, and the device_* MCP tools with tier enforcement.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, nodeHello, ev, sleep, waitFor, type Env } from './helpers.ts'

const TOOLS = [
  { name: 'fs.read', tier: 'read', scope: 'workspace', schema: {}, description: 'read a file' },
  { name: 'fs.write', tier: 'act', scope: 'workspace', schema: {}, description: 'write a file' },
  { name: 'shell.exec', tier: 'control', scope: 'device', schema: {} },
  { name: 'locked.tool', tier: 'never', scope: 'device', schema: {} },
]
const CATALOG = { agentId: 'agent-1', models: [{ id: 'm1', name: 'One', efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' }, { id: 'm2' }], model: 'm1', effort: 'low', canSwitch: true, source: 'runtime' as const }

let env: Env, dev: TestDevice, deviceId: string, token: string
let src = 0
const next = (): number => ++src
const sessions = new Map<string, Record<string, unknown>>()

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('bf'); deviceId = p.deviceId; token = p.token
  dev = new TestDevice(env, token, 'bf')
  dev.tools = TOOLS
  dev.handlers.set('node.agent.catalog', () => { catalogCalls++; return CATALOG })
  dev.handlers.set('node.session.open', (p: any) => {
    const meta = { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: p.startedBy ?? 'you', writes: p.writes, ...(p.cwd ? { cwd: p.cwd } : {}), ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}) }
    sessions.set(p.sessionId, meta); opens.push(p); return { session: meta }
  })
  dev.handlers.set('node.session.list', (p: any) => ({ sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId) }))
  dev.handlers.set('node.session.configure', (p: any) => {
    configureCalls.push(p)
    const cur = sessions.get(p.sessionId)
    if (!cur) throw Object.assign(new Error('no session'), { code: 'E_SESSION_NOT_FOUND' })
    const next = { ...cur, ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}), ...(typeof p.model === 'string' ? { model: p.model } : {}), ...(typeof p.effort === 'string' ? { effort: p.effort } : {}), ...(typeof p.cwd === 'string' ? { cwd: p.cwd } : {}) }
    sessions.set(p.sessionId, next); return { session: next }
  })
  dev.handlers.set('node.session.answer', async (p: any) => {
    await dev.append(p.sessionId, [ev(p.sessionId, 'app_resolved', next(), { requestId: p.requestId, by: 'user', ...(p.decision ? { decision: p.decision } : {}) })])
    return { accepted: true }
  })
  dev.handlers.set('node.tool.call', (p: any) => { toolCalls.push(p); return { result: { tool: p.tool, ok: true } } })
  await dev.connect()
})
after(async () => { dev.close(); await env.close() })

let catalogCalls = 0, opens: any[] = [], configureCalls: any[] = [], toolCalls: any[] = []

const newSession = async (id: string, extra: Record<string, unknown> = {}): Promise<void> => {
  await dev.upsertSession(id, extra)
}
const meta = async (id: string): Promise<Record<string, any>> => (await env.http('GET', `/api/v1/sessions/${id}`)).body.session
const mcp = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
  const r = await env.http('POST', '/api/v1/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.result.structuredContent
}

test('agent catalogue: forwarded from the device, cached for 60 s, 503 while offline, 404 when unknown', async () => {
  catalogCalls = 0
  const first = await env.http('GET', '/api/v1/agents/agent-1/catalog')
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.deepEqual(first.body.catalog.models.map((m: any) => m.id), ['m1', 'm2'])
  assert.equal(first.body.catalog.source, 'runtime')
  assert.equal(catalogCalls, 1)
  const second = await env.http('GET', '/api/v1/agents/agent-1/catalog')
  assert.equal(second.status, 200); assert.equal(catalogCalls, 1, 'second read served from the 60 s cache')
  // an expired cache entry is refreshed (clock pushed past the TTL)
  await env.hub.agentCatalog('agent-1', undefined, Date.now() + 61_000)
  assert.equal(catalogCalls, 2)
  assert.equal((await env.http('GET', '/api/v1/agents/nope/catalog')).status, 404)
  dev.close()
  await waitFor(() => !env.hub.isOnline(deviceId))
  const offline = await env.http('GET', '/api/v1/agents/agent-1/catalog')
  assert.equal(offline.status, 503); assert.equal(offline.body.error.code, 'E_DEVICE_OFFLINE')
  await dev.connect()
  assert.equal((await env.http('GET', '/api/v1/agents/agent-1/catalog')).status, 200)
})

test('agent catalogue: `?deviceId=` disambiguates device-local agent ids (codex exists on several devices)', async () => {
  // A second device that also declares `agent-1` makes the id ambiguous across the fleet — the exact real-world case for
  // `codex` (several paired devices keep the id), which is why the picker used to fail.
  const p2 = await env.pairDevice('bf-two')
  const dev2 = new TestDevice(env, p2.token, 'bf-two')
  const cat2 = { agentId: 'agent-1', models: [{ id: 'other-model' }], canSwitch: true, source: 'runtime' as const }
  let dev2Calls = 0
  dev2.handlers.set('node.agent.catalog', () => { dev2Calls++; return cat2 })
  await dev2.connect()
  try {
    const ambiguous = await env.http('GET', '/api/v1/agents/agent-1/catalog')
    assert.equal(ambiguous.status, 409, JSON.stringify(ambiguous.body))
    assert.equal(ambiguous.body.error.code, 'E_DEVICE_AMBIGUOUS')
    assert.deepEqual(ambiguous.body.error.details.candidates.map((c: any) => c.deviceId).sort(), [deviceId, p2.deviceId].sort())

    const first = await env.http('GET', `/api/v1/agents/agent-1/catalog?deviceId=${deviceId}`)
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.deepEqual(first.body.catalog.models.map((m: any) => m.id), ['m1', 'm2'])
    assert.equal(dev2Calls, 0, 'the other device must not be touched for a device-scoped catalogue')

    const second = await env.http('GET', `/api/v1/agents/agent-1/catalog?deviceId=${p2.deviceId}`)
    assert.equal(second.status, 200, JSON.stringify(second.body))
    assert.deepEqual(second.body.catalog.models.map((m: any) => m.id), ['other-model'])
    assert.equal(dev2Calls, 1)

    assert.equal((await env.http('GET', '/api/v1/agents/agent-1/catalog?deviceId=dev_unknown')).status, 404)
    assert.equal((await env.http('GET', `/api/v1/agents/nope/catalog?deviceId=${deviceId}`)).status, 404)
  } finally { dev2.close(); await waitFor(() => !env.hub.isOnline(p2.deviceId)) }
})

test('PATCH title is hub-owned (no device call), persists, and blocks later engine titles', async () => {
  await newSession('title-1', { title: '' })
  const before = configureCalls.length
  const r = await env.http('PATCH', '/api/v1/sessions/title-1', { body: { title: 'My  renamed   session' } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.session.title, 'My  renamed   session'); assert.equal(r.body.session.titleSource, 'user')
  assert.equal(configureCalls.length, before, 'a rename never calls the device')
  assert.equal((await meta('title-1')).title, 'My  renamed   session')
  // a device-proposed engine title can no longer win
  await dev.upsertSession('title-1', { title: 'Engine says otherwise' })
  assert.equal((await meta('title-1')).title, 'My  renamed   session')
  assert.equal((await meta('title-1')).titleSource, 'user')
})

test('PATCH model/effort/permission is forwarded to node.session.configure and persisted; null clears', async () => {
  await newSession('cfg-1', { title: 'cfg' })
  sessions.set('cfg-1', { id: 'cfg-1', agentId: 'agent-1', title: 'cfg', state: 'idle', startedBy: 'device', writes: false })
  const r = await env.http('PATCH', '/api/v1/sessions/cfg-1', { body: { model: 'm2', effort: 'high', permissionMode: 'full' } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const sent = configureCalls.at(-1)
  assert.deepEqual({ model: sent.model, effort: sent.effort, permissionMode: sent.permissionMode }, { model: 'm2', effort: 'high', permissionMode: 'full' })
  assert.equal(r.body.session.model, 'm2'); assert.equal(r.body.session.effort, 'high'); assert.equal(r.body.session.permissionMode, 'full')
  assert.equal((await meta('cfg-1')).model, 'm2')
  const cleared = await env.http('PATCH', '/api/v1/sessions/cfg-1', { body: { model: null, effort: null } })
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body))
  assert.equal(cleared.body.session.model, undefined, 'model cleared back to the engine default')
  assert.equal(cleared.body.session.effort, undefined)
  assert.equal((await meta('cfg-1')).titleSource, 'engine', 'a configure never touches the title source')
})

test('titles: the hub never names a session from the first message; the ENGINE name is adopted (device upsert)', async () => {
  await newSession('auto-1', { title: '' })
  await dev.append('auto-1', [ev('auto-1', 'user_message', next(), { input: 'Please summarise the entire quarterly report and send it to the team tomorrow morning', evidence: 'conversation' })])
  const m = await meta('auto-1')
  assert.equal(m.titleSource, 'default', 'no auto title from user text')
  assert.equal(m.title, '', 'the session stays untitled until the engine names it')
  await dev.append('auto-1', [ev('auto-1', 'user_message', next(), { input: 'another question', evidence: 'conversation' })])
  assert.equal((await meta('auto-1')).title, '', 'later messages do not title it either')
  // an engine title reported by the device is adopted while the title is default
  await newSession('eng-1', { title: '' })
  await dev.upsertSession('eng-1', { title: 'CLI named me' })
  assert.equal((await meta('eng-1')).title, 'CLI named me')
  assert.equal((await meta('eng-1')).titleSource, 'engine')
  // The engine may REFINE its name (DSH fallback → LLM title); a user rename is never overwritten afterwards.
  await dev.upsertSession('eng-1', { title: 'A better engine name', titleSource: 'engine' })
  assert.equal((await meta('eng-1')).title, 'A better engine name', 'engine title refinement adopted')
  await env.http('PATCH', '/api/v1/sessions/eng-1', { body: { title: 'Mine' } })
  assert.equal((await meta('eng-1')).titleSource, 'user')
  await dev.upsertSession('eng-1', { title: 'Engine tries again', titleSource: 'engine' })
  assert.equal((await meta('eng-1')).title, 'Mine', 'a user title is final')
})

test('inbox: cross-session approvals/questions come from durable state (survive a disconnect) and disappear once resolved', async () => {
  await newSession('inbox-1', { title: 'Release approval' })
  await newSession('inbox-2', { title: 'Question session' })
  await dev.append('inbox-1', [ev('inbox-1', 'app_request', next(), {
    requestId: 'rq-a', type: 'can_use_tool', requestKind: 'approval', action: 'Run the release script', detail: 'deploy', persistent: true,
    options: [{ id: 'allow_once', kind: 'allow_once', name: 'Allow once' }, { id: 'deny', kind: 'deny', name: 'Deny' }],
  })])
  await dev.append('inbox-2', [ev('inbox-2', 'app_request', next(), {
    requestId: 'rq-q', type: 'elicitation', requestKind: 'question',
    questions: [{ id: 'q1', text: 'Which environment?', options: [{ id: 'staging', label: 'Staging' }], multi: true, secret: false }],
  })])
  await waitFor(async () => (await env.store.getMeta('inbox-1'))?.pendingCount === 1)
  assert.equal((await env.store.getMeta('inbox-1'))?.pendingCount, 1, 'SessionMeta carries the pending count')
  // the device going away must not empty the inbox: it is read from the row + app_request events, not from a hub memory map
  dev.close(); await waitFor(() => !env.hub.isOnline(deviceId))
  const off = await env.http('GET', '/api/v1/inbox')
  assert.equal(off.status, 200, JSON.stringify(off.body))
  assert.equal(off.body.items.length, 2)
  const byId = new Map<string, any>(off.body.items.map((i: any) => [i.requestId, i]))
  const a = byId.get('rq-a')
  assert.deepEqual({ sessionId: a.sessionId, kind: a.kind, title: a.title, persistent: a.persistent, action: a.action }, { sessionId: 'inbox-1', kind: 'approval', title: 'Release approval', persistent: true, action: 'Run the release script' })
  assert.deepEqual(a.options.map((o: any) => o.id), ['allow_once', 'deny'])
  assert.ok(typeof a.askedAt === 'number' && a.askedAt > 0)
  const q = byId.get('rq-q')
  assert.equal(q.kind, 'question'); assert.equal(q.questions[0].id, 'q1'); assert.equal(q.questions[0].multi, true)
  assert.deepEqual(off.body.items.map((i: any) => i.askedAt), [...off.body.items.map((i: any) => i.askedAt)].sort((x, y) => y - x), 'newest question first')
  await dev.connect()
  const answer = await env.http('POST', '/api/v1/sessions/inbox-1/answers', { body: { requestId: 'rq-a', decision: 'allow_once' } })
  assert.equal(answer.status, 202, JSON.stringify(answer.body))
  await waitFor(async () => (await env.http('GET', '/api/v1/inbox')).body.items.length === 1)
  assert.equal((await env.http('GET', '/api/v1/inbox')).body.items[0].requestId, 'rq-q')
})

test('Super Agent ensure: existing conversation is returned and re-opened on the device only when the device lost it', async () => {
  const p = await env.pairDevice('chief-dev')
  const chief = new TestDevice(env, p.token, 'chief-dev')
  chief.agents = [{ ...(nodeHello().agents[0] as any), id: 'chief', kind: 'super', defaultPermission: 'write' }]
  const chiefOpens: any[] = []
  let deviceHas = false
  chief.handlers.set('node.session.list', (q: any) => ({ sessions: deviceHas ? chiefOpens.filter((o) => o.agentId === q.agentId).map((o) => ({ id: o.sessionId, agentId: o.agentId, title: 'Chief', state: 'idle', startedBy: 'you', writes: false })) : [] }))
  chief.handlers.set('node.lease.acquire', (q: any) => ({ lease: { leaseId: 'l', deviceId: p.deviceId, cwd: q.cwd, sessionId: q.sessionId, acquiredAt: 1 } }))
  chief.handlers.set('node.session.open', (q: any) => { chiefOpens.push(q); deviceHas = true; return { session: { id: q.sessionId, agentId: q.agentId, title: q.title ?? '', state: 'idle', startedBy: 'you', writes: q.writes, ...(q.cwd ? { cwd: q.cwd } : {}) } } })
  await chief.connect()
  try {
    const first = await env.http('POST', '/api/v1/sessions', { body: { deviceId: p.deviceId, agentId: 'chief', mode: 'new' } })
    assert.equal(first.status, 201, JSON.stringify(first.body))
    assert.equal(chiefOpens.length, 1)
    // the device still has it => the same row comes back with no second open
    const second = await env.http('POST', '/api/v1/sessions', { body: { deviceId: p.deviceId, agentId: 'chief', mode: 'new' } })
    assert.equal(second.status, 201); assert.equal(second.body.session.id, first.body.session.id)
    assert.equal(chiefOpens.length, 1, 'a live device session is not re-opened')
    // the device state file is lost => ensure re-opens the SAME session id
    deviceHas = false
    const third = await env.http('POST', '/api/v1/sessions', { body: { deviceId: p.deviceId, agentId: 'chief', mode: 'new' } })
    assert.equal(third.status, 201, JSON.stringify(third.body))
    assert.equal(third.body.session.id, first.body.session.id)
    assert.equal(chiefOpens.length, 2, 'the lost device session is re-opened')
    assert.equal(chiefOpens[1].sessionId, first.body.session.id)
  } finally { chief.close() }
})

test('delivery: E_SESSION_NOT_FOUND from the device re-opens the session once and retries with the same inputId', async () => {
  await newSession('lost-1', { title: 'lost', cwd: '/tmp/w' })
  sessions.delete('lost-1')
  let sends = 0; const inputIds: string[] = []
  dev.handlers.set('node.session.send', (p: any) => {
    sends++; inputIds.push(p.inputId)
    if (!sessions.has(p.sessionId)) throw Object.assign(new Error('gone'), { code: 'E_SESSION_NOT_FOUND' })
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  const r = await env.http('POST', '/api/v1/sessions/lost-1/messages', { body: { text: 'hello after reinstall' } })
  assert.equal(r.status, 202, JSON.stringify(r.body))
  assert.equal(sends, 2, 'one failed send, one retry')
  assert.equal(inputIds[0], inputIds[1], 'the retry reuses the same inputId (idempotent)')
  assert.ok(sessions.has('lost-1'), 'the hub re-opened the session on the device before retrying')
  dev.handlers.delete('node.session.send')
})

test('devices: tools come from node.hello; durable presence is listed on the board but never written into a timeline', async () => {
  const r = await env.http('GET', '/api/v1/devices')
  const d = r.body.devices.find((x: any) => x.id === deviceId)
  assert.deepEqual(d.tools.map((t: any) => [t.name, t.tier]), [['fs.read', 'read'], ['fs.write', 'act'], ['shell.exec', 'control'], ['locked.tool', 'never']])
  assert.equal(d.presence.state, 'online')
  const row = (await env.db.query<{ state: string; revision: number; last_seen_at: number }>(`SELECT state, revision, last_seen_at FROM device_presence WHERE device_id=$1`, [deviceId])).rows[0]!
  assert.equal(row.state, 'online'); assert.ok(row.revision >= 1)
  const board = await mcp('chief_board')
  assert.equal(board.ok, true, JSON.stringify(board))
  assert.ok(Array.isArray(board.presence) && board.presence.some((p: any) => p.deviceId === deviceId), 'board carries the presence list')
  // presence never becomes a session event: the event count of every session is unchanged by connect/disconnect
  const evCount = async (): Promise<number> => (await env.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM session_events s JOIN sessions x ON x.id=s.session_id WHERE x.device_id=$1 AND s.kind LIKE '%presence%'`, [deviceId])).rows[0]!.n
  assert.equal(await evCount(), 0)
  assert.equal(env.core.chief.events.since(0).events.some((e) => String(e.kind).startsWith('device_')), false)
})

test('MCP device tools: device_list / device_call enforce the declared tier and refuse undeclared tools', async () => {
  const list = (await env.http('POST', '/api/v1/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).body.result.tools.map((t: any) => t.name)
  for (const name of ['device_list', 'device_call']) assert.ok(list.includes(name), name)
  assert.equal(list.includes('device_tools'), false, 'device_tools was merged into device_list')
  const dl = await mcp('device_list')
  assert.equal(dl.ok, true, JSON.stringify(dl))
  const d = dl.devices.find((x: any) => x.id === deviceId)
  assert.equal(d.online, true)
  assert.deepEqual(d.tools.map((t: any) => t.required_permission), ['read', 'act', 'act', 'never'])
  const single = await mcp('device_list', { device: deviceId })
  assert.equal(single.ok, true, JSON.stringify(single))
  assert.equal(single.devices.length, 1)
  assert.equal(single.devices[0].tools.find((t: any) => t.name === 'fs.write').required_permission, 'act')
  toolCalls = []
  const call = await mcp('device_call', { deviceId, tool: 'fs.read', args: { path: '/tmp/w/a.md' } })
  assert.equal(call.ok, true, JSON.stringify(call))
  assert.deepEqual(call.result, { tool: 'fs.read', ok: true })
  assert.equal(toolCalls[0].tool, 'fs.read'); assert.deepEqual(toolCalls[0].args, { path: '/tmp/w/a.md' })
  // undeclared tool
  const missing = await mcp('device_call', { device: deviceId, tool: 'rm.rf', args: {} })
  assert.equal(missing.ok, false); assert.equal(missing.code, 'E_TOOL_NOT_DECLARED'); assert.equal(toolCalls.length, 1)
  // declared "never" tool
  const locked = await mcp('device_call', { device: deviceId, tool: 'locked.tool', args: {} })
  assert.equal(locked.ok, false); assert.equal(locked.code, 'E_FORBIDDEN')
  // the user's tier for the Chief on this device gates the act tools
  assert.equal((await env.http('PUT', `/api/v1/devices/${deviceId}/chief-tier`, { body: { tier: 'read' } })).status, 200)
  const denied = await mcp('device_call', { device: deviceId, tool: 'fs.write', args: { path: '/tmp/w/a.md', body: 'x' } })
  assert.equal(denied.ok, false); assert.equal(denied.code, 'E_FORBIDDEN'); assert.equal(toolCalls.length, 1, 'a denied call never reaches the device')
  assert.equal((await env.http('PUT', `/api/v1/devices/${deviceId}/chief-tier`, { body: { tier: 'act' } })).status, 200)
  const allowed = await mcp('device_call', { device: deviceId, tool: 'fs.write', args: { path: '/tmp/w/a.md', body: 'x' } })
  assert.equal(allowed.ok, true, JSON.stringify(allowed))
  assert.equal(toolCalls.length, 2)
  await sleep(10)
})

test('session open: client-minted ids are validated, idempotent for the same owner, and reject collisions', async () => {
  const id = 'ses_clientfix_12345678'
  const before = opens.length
  const first = await env.http('POST', '/api/v1/sessions', { body: { deviceId, agentId: 'agent-1', mode: 'new', sessionId: id, permissionMode: 'read' } })
  assert.equal(first.status, 201, JSON.stringify(first.body))
  assert.equal(first.body.session.id, id)
  assert.equal(opens.length, before + 1)
  // A retry after a lost open response returns the same row and does not open a second engine session.
  const again = await env.http('POST', '/api/v1/sessions', { body: { deviceId, agentId: 'agent-1', mode: 'new', sessionId: id, permissionMode: 'read' } })
  assert.equal(again.status, 201, JSON.stringify(again.body))
  assert.equal(again.body.session.id, id)
  assert.equal(opens.length, before + 1, 'idempotent retry must not touch the device')
  // Malformed ids never reach the device.
  const malformed = await env.http('POST', '/api/v1/sessions', { body: { deviceId, agentId: 'agent-1', mode: 'new', sessionId: 'not-a-session', permissionMode: 'read' } })
  assert.equal(malformed.status, 400); assert.equal(malformed.body.error.code, 'E_VALIDATION')
  assert.equal(opens.length, before + 1)
  // An id owned by a different agent/session cannot be adopted.
  const taken = 'ses_clientfix_taken_99'
  await dev.upsertSession(taken, { agentId: 'agent-2', title: 'other' })
  const collision = await env.http('POST', '/api/v1/sessions', { body: { deviceId, agentId: 'agent-1', mode: 'new', sessionId: taken, permissionMode: 'read' } })
  assert.equal(collision.status, 409, JSON.stringify(collision.body)); assert.equal(collision.body.error.code, 'E_CONFLICT')
  assert.equal(opens.length, before + 1)
})

