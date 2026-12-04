// Self-check for lib/api/* (client error mapping + retry rules, SSE stream cursor/backoff/snapshot_required, protocol→UI mappers, timeline fold). No network.
// Run: node scripts/live-api.mjs. Bundles the TS in memory with esbuild; nothing is written to disk.
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'

const load = async (rel) => {
  const out = await build({ entryPoints: [new URL(rel, import.meta.url).pathname], bundle: true, format: 'esm', write: false, platform: 'node', logLevel: 'silent', define: { 'import.meta.env': '{}' } })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
}
const C = await load('../src/lib/api/client.ts')
const S = await load('../src/lib/api/stream.ts')
const M = await load('../src/lib/api/mappers.ts')
const T = await load('../src/lib/api/timeline.ts')
const P = await load('../src/lib/api/protocol.ts')
const E = await load('../../packages/protocol/src/errors.ts')
const F = await load('../src/lib/agentEvents.ts')
const DS = await load('../src/features/live/docSync.ts')
const A = await load('../src/lib/api/answers.ts')
const MT = await load('../../packages/protocol/src/methods.ts')
const PN = await load('../src/lib/pendingNotifyPlan.ts')
const LIB = await load('../src/lib/api/inbox.ts')
const AU = await load('../src/features/chat/answerUi.ts')
const H = await load('../src/lib/api/hub.ts')
const CAT = await load('../src/lib/api/catalog.ts')
const INB = await load('../src/lib/api/inbox.ts')
const BU = await load('../src/features/chat/botUi.ts')
const IM = await load('../src/features/inspector/model.ts')
const X = await load('../src/lib/api/extraction.ts')
const ATT = await load('../src/lib/api/attachments.ts')
const JOIN = await load('../src/lib/api/join.ts')
const WP = await load('../src/lib/webPush.ts')
const SP = await load('../src/features/chat/sessionPreview.ts')
const AUT = await load('../src/lib/api/autonomy.ts')
const ZIP = await load('../src/lib/zipReader.ts')
const DB = await load('../src/lib/api/docBackend.ts')
const CALSYNC = await load('../src/lib/api/calendarSync.ts')
const CMD = await load('../src/features/command/commandModel.ts')
const BT = await load('../src/pages/inbox/batchTriage.ts')
const WD = await load('../src/lib/api/weeklyDigest.ts')

let n = 0
const ok = async (name, fn) => { await fn(); n++; console.log('✓', name) }
const res = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => (body === undefined ? '' : JSON.stringify(body)) })
const hub = () => ({ url: 'http://hub.test', token: 'sekret-token-123' })
const mk = (fetch, extra = {}) => new C.HubClient({ hub, fetch, sleep: async () => {}, random: () => 0.5, ...extra })

// ── client ──
await ok('every error code in the protocol registry maps through {error:{code,message,details}}', async () => {
  for (const code of E.ERROR_CODES) {
    const c = mk(async () => res(E.httpStatusOf(code), { error: { code, message: 'm', details: { a: 1 } } }), { retries: 0 })
    await assert.rejects(c.get('/api/v1/x'), (e) => e instanceof C.ApiError && e.code === code && e.message === 'm' && e.details.a === 1 && e.status === E.httpStatusOf(code))
  }
})
await ok('RETRYABLE_CODES mirrors the registry (+E_NETWORK)', () => {
  const reg = new Set(E.ERROR_CODES.filter((c) => E.isRetryable(c)))
  reg.add('E_NETWORK')
  assert.deepEqual([...C.RETRYABLE_CODES].sort(), [...reg].sort())
})
await ok('bearer header is sent; token never appears in URL or error text', async () => {
  let seen
  const c = mk(async (url, init) => { seen = { url, init }; return res(401, { error: { code: 'E_UNAUTHENTICATED', message: 'nope' } }) }, { retries: 0 })
  await assert.rejects(c.get('/api/v1/devices', { query: { limit: 5, skip: undefined } }), (e) => !JSON.stringify(e.toObject()).includes('sekret'))
  assert.equal(seen.init.headers.authorization, 'Bearer sekret-token-123')
  assert.equal(seen.url, 'http://hub.test/api/v1/devices?limit=5'); assert.ok(!seen.url.includes('sekret'))
})
await ok('non-JSON failure bodies map by status', async () => {
  const cases = [[401, 'E_UNAUTHENTICATED'], [403, 'E_FORBIDDEN'], [404, 'E_NOT_FOUND'], [429, 'E_RATE_LIMITED'], [502, 'E_INTERNAL'], [400, 'E_VALIDATION']]
  for (const [st, code] of cases) await assert.rejects(mk(async () => res(st, undefined), { retries: 0 }).get('/x'), (e) => e.code === code)
})
await ok('GET retries transient failures with backoff; gives up after retries', async () => {
  let calls = 0; const waits = []
  const c = mk(async () => { calls++; if (calls < 3) throw new TypeError('fetch failed'); return res(200, { ok: true }) }, { sleep: async (ms) => { waits.push(ms) } })
  assert.deepEqual(await c.get('/x'), { ok: true }); assert.equal(calls, 3); assert.equal(waits.length, 2); assert.ok(waits[1] > waits[0])
  calls = 0
  await assert.rejects(mk(async () => { calls++; return res(503, { error: { code: 'E_DEVICE_OFFLINE', message: 'x' } }) }).get('/x'), (e) => e.code === 'E_DEVICE_OFFLINE'); assert.equal(calls, 3)
})
await ok('GET does not retry non-transient statuses (404/401/409)', async () => {
  for (const st of [401, 404, 409]) { let calls = 0; await assert.rejects(mk(async () => { calls++; return res(st, { error: { code: 'E_NOT_FOUND', message: 'x' } }) }).get('/x')); assert.equal(calls, 1) }
})
await ok('POST is never retried; a lost connection is E_OUTCOME_UNKNOWN', async () => {
  let calls = 0
  await assert.rejects(mk(async () => { calls++; throw new TypeError('socket hang up') }).post('/x', {}), (e) => e.code === 'E_OUTCOME_UNKNOWN'); assert.equal(calls, 1)
  calls = 0
  await assert.rejects(mk(async () => { calls++; return res(503, { error: { code: 'E_DEVICE_OFFLINE', message: 'x' } }) }).post('/x', {}), (e) => e.code === 'E_DEVICE_OFFLINE'); assert.equal(calls, 1)
  for (const method of ['PATCH','DELETE']) {
    calls=0
    await assert.rejects(mk(async (_u,init)=>{calls++;assert.equal(init.method,method);throw new TypeError('socket hang up')}).request(method,'/x',{body:{paused:true}}),e=>e.code==='E_OUTCOME_UNKNOWN')
    assert.equal(calls,1)
  }
})
await ok('abort: an aborted signal maps to E_ABORTED and stops retrying', async () => {
  const ctl = new AbortController(); let calls = 0
  const c = mk(async (_u, init) => { calls++; ctl.abort(); throw Object.assign(new Error('aborted'), { name: 'AbortError' }) })
  await assert.rejects(c.get('/x', { signal: ctl.signal }), (e) => e.code === 'E_ABORTED'); assert.equal(calls, 1)
  await assert.rejects(c.get('/x', { signal: ctl.signal }), (e) => e.code === 'E_ABORTED')
})
await ok('timeout maps to E_TIMEOUT', async () => {
  const c = mk((_u, init) => new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(new Error('x')))), { timeoutMs: 10, retries: 0 })
  await assert.rejects(c.get('/x'), (e) => e.code === 'E_TIMEOUT')
})
await ok('health() uses no auth header', async () => {
  let h; const c = mk(async (_u, init) => { h = init.headers; return res(200, { ok: true }) })
  assert.equal(await c.health(), true); assert.equal(h.authorization, undefined)
})
await ok('backoffMs: exponential, capped, jittered within [d/2, d]', () => {
  assert.equal(C.backoffMs(0, () => 0), 125); assert.equal(C.backoffMs(0, () => 1), 250); assert.equal(C.backoffMs(10, () => 1, 250, 4000), 4000); assert.ok(C.backoffMs(3, () => 0.5) > C.backoffMs(1, () => 0.5))
})
await ok('commit-style failure body ({ok:false,code}) maps to ApiError too', () => {
  const e = C.errorFromResponse(409, { ok: false, code: 'E_CONFLICT', issues: [] }); assert.equal(e.code, 'E_CONFLICT'); assert.equal(e.status, 409)
})

// ── stream ──
const proto = await P.loadProtocol()
const sessionId = 'se_1'
const base = { sessionId, agentPath: [], receivedAt: 1000 }
const evt = (seq, kind = 'text_delta', extra = {}) => ({ type: 'event', event: { ...base, seq, kind, ...(kind === 'text_delta' ? { text: 'x' + seq, messageId: 'm1' } : {}), ...extra } })
class FakeSrc {
  constructor(url) { this.url = url; this.l = {}; this.closed = false; this.onopen = null; this.onerror = null }
  addEventListener(t, cb) { (this.l[t] ??= []).push(cb) }
  close() { this.closed = true }
  emit(m) { for (const cb of this.l[m.type] ?? []) cb({ data: JSON.stringify(m) }) }
  raw(type, data) { for (const cb of this.l[type] ?? []) cb({ data }) }
}
function rig(opts = {}) {
  const sources = [], got = [], states = [], timers = [], tickets = []
  let tk = 0
  const client = { post: async (path, body) => { assert.equal(path, '/api/v1/stream-ticket'); assert.equal(body.sessionId, sessionId); if (opts.ticketFail?.()) throw opts.ticketFail(); tickets.push(++tk); return { ticket: 'stk_' + tk } }, urlOf: (p, q) => `http://hub.test${p}?` + Object.entries(q).map(([k, v]) => `${k}=${v}`).join('&') }
  const s = new S.SessionStream({
    client, sessionId, after: opts.after ?? 0,
    validate: (v) => { const r = proto.StreamMsgSchema.safeParse(v); return r.success ? r.data : null },
    onMessage: (m) => got.push(m), onState: (st) => states.push(st),
    onSnapshotRequired: opts.onSnap ?? (async () => 50),
    makeSource: (u) => { const x = new FakeSrc(u); sources.push(x); return x },
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t }, clearTimer: (t) => { t.dead = true }, random: () => 0.5,
  })
  const tick = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }
  const fire = async () => { const t = timers.filter((x) => !x.dead && !x.fired).pop(); if (!t) throw new Error('no timer'); t.fired = true; t.fn(); await tick() }
  return { s, sources, got, states, timers, tickets, tick, fire }
}
await ok('stream: ticket → URL carries ticket + after cursor, never the token', async () => {
  const r = rig({ after: 7 }); r.s.start(); await r.tick()
  assert.equal(r.sources.length, 1); assert.equal(r.sources[0].url, 'http://hub.test/api/v1/sessions/se_1/stream?ticket=stk_1&after=seq:7'); assert.ok(!r.sources[0].url.includes('sekret'))
  assert.equal(r.s.state, 'connecting')
})
await ok('stream: subscribed → live; events delivered in order, duplicates (seq <= cursor) dropped', async () => {
  const r = rig({ after: 2 }); r.s.start(); await r.tick(); const src = r.sources[0]
  src.emit({ type: 'subscribed', sessionId, asOfSeq: 5 })
  assert.equal(r.s.state, 'live')
  for (const s of [2, 3, 3, 4, 6, 5, 7]) { src.emit(evt(s)); await r.tick() }
  assert.deepEqual(r.got.filter((m) => m.type === 'event').map((m) => m.event.seq), [3, 4, 6, 7])
  assert.equal(r.s.after, 7)
})
await ok('stream: invalid frames are counted and dropped, not delivered', async () => {
  const r = rig(); r.s.start(); await r.tick(); const src = r.sources[0]
  src.raw('event', 'not json'); src.raw('event', JSON.stringify({ type: 'event', event: { seq: 1 } })); src.raw('meta', JSON.stringify({ type: 'nope' }))
  await r.tick(); assert.equal(r.got.length, 0); assert.equal(r.s.invalid, 3)
})
await ok('stream: error → reconnecting, fresh ticket, resumes after last seq with backoff+jitter; counter resets on subscribed', async () => {
  const r = rig(); r.s.start(); await r.tick(); let src = r.sources[0]
  src.emit({ type: 'subscribed', sessionId, asOfSeq: 0 }); src.emit(evt(1)); src.emit(evt(2)); await r.tick()
  src.onerror(); assert.equal(r.s.state, 'reconnecting'); assert.ok(src.closed)
  const t1 = r.timers.at(-1); assert.ok(t1.ms >= 250 && t1.ms <= 500, 'first delay ~500ms band: ' + t1.ms)
  await r.fire(); assert.equal(r.sources.length, 2); assert.equal(r.tickets.length, 2)
  assert.equal(r.sources[1].url, 'http://hub.test/api/v1/sessions/se_1/stream?ticket=stk_2&after=seq:2')
  r.sources[1].onerror(); const t2 = r.timers.at(-1); assert.ok(t2.ms > t1.ms, 'backoff grows: ' + t1.ms + ' → ' + t2.ms)
  await r.fire(); r.sources[2].emit({ type: 'subscribed', sessionId, asOfSeq: 2 }); assert.equal(r.s.state, 'live')
  r.sources[2].onerror(); assert.ok(r.timers.at(-1).ms <= t1.ms, 'attempt counter reset after a successful subscribe')
})
await ok('stream: 3 consecutive failures → offline (still retrying); fatal auth error → auth state, no retry', async () => {
  const r = rig(); r.s.start(); await r.tick()
  r.sources[0].onerror(); assert.equal(r.s.state, 'reconnecting'); await r.fire(); r.sources[1].onerror(); await r.fire(); r.sources[2].onerror()
  assert.equal(r.s.state, 'offline'); assert.ok(r.timers.some((t) => !t.dead && !t.fired))
  const f = rig({ ticketFail: () => new C.ApiError('E_UNAUTHENTICATED', 'x', 401) }); f.s.start(); await f.tick()
  assert.equal(f.s.state, 'auth'); assert.equal(f.timers.filter((t) => !t.fired).length, 0)
})
await ok('stream: snapshot_required → refetch snapshot (callback), resume from the new cursor', async () => {
  let asked
  const r = rig({ after: 3, onSnap: async (reason, as) => { asked = [reason, as]; return 50 } }); r.s.start(); await r.tick()
  r.sources[0].emit({ type: 'snapshot_required', reason: 'before_reset', asOfSeq: 60 }); await r.tick()
  assert.deepEqual(asked, ['before_reset', 60]); assert.ok(r.sources[0].closed)
  assert.equal(r.sources.length, 2); assert.ok(r.sources[1].url.endsWith('after=seq:50'), r.sources[1].url); assert.equal(r.s.after, 50)
})
await ok('stream: closing(slow_consumer) reconnects; stop() cancels timers and closes the source', async () => {
  const r = rig(); r.s.start(); await r.tick(); r.sources[0].emit({ type: 'subscribed', sessionId, asOfSeq: 0 }); r.sources[0].emit(evt(1)); await r.tick()
  r.sources[0].emit({ type: 'closing', reason: 'slow_consumer' }); await r.tick(); assert.equal(r.s.state, 'reconnecting')
  r.s.stop(); assert.ok(r.timers.at(-1).dead); r.sources[0].emit(evt(2)); await r.tick(); assert.equal(r.got.filter((m) => m.type === 'event').length, 1)
})
await ok('stream: hidden/visible pause resumes with a fresh ticket and the last cursor, once', async () => {
  const r = rig(); r.s.start(); await r.tick()
  const first = r.sources[0]; first.emit({ type: 'subscribed', sessionId, asOfSeq: 0 }); first.emit(evt(1)); await r.tick()
  r.s.stop(); assert.ok(first.closed)
  r.s.resume(); await r.tick(); assert.equal(r.sources.length, 2)
  const resumed = r.sources[1]; assert.ok(resumed.url.endsWith('after=seq:1')); assert.ok(resumed.url.includes('ticket=stk_2'))
  resumed.emit({ type: 'subscribed', sessionId, asOfSeq: 1 }); r.s.resume(); await r.tick(); assert.equal(r.sources.length, 2)
  first.emit(evt(2)); resumed.emit(evt(2)); await r.tick()
  assert.deepEqual(r.got.filter((m) => m.type === 'event').map((m) => m.event.seq), [1, 2]); r.s.stop()
})
await ok('live caches isolate credentials at the same URL without putting a token in the key', () => {
  const a = hub(), b = { ...a, token: 'other-token' }
  assert.equal(H.hubKey(a), H.hubKey(a)); assert.notEqual(H.hubKey(a), H.hubKey(b))
  assert.ok(!H.hubKey(a).includes(a.token)); assert.equal(H.hubKey(null), 'demo')
})

// ── mappers ──
await ok('mapDevice / mapAgent / mapSession', () => {
  const d = M.mapDevice({ id: 'dev_1', name: 'Studio', platform: 'macos', createdAt: 1_700_000_000_000, revoked: false, online: true, presence: { state: 'online', active: true, battery: 0.5, focusApp: 'Code', lastActivityAt: 1_700_000_100_000 }, agents: [] })
  assert.deepEqual([d.state, d.active, d.battery, d.platform, d.lastSeen], ['online', true, 0.5, 'macos', new Date(1_700_000_100_000).toISOString()])
  const off = M.mapDevice({ id: 'd2', name: 'x', platform: 'weird', createdAt: 5, revoked: false, online: false, presence: null, agents: [] })
  assert.deepEqual([off.state, off.platform, off.active], ['offline', 'linux', false])
  const a = M.mapAgent({ id: 'ag_1', deviceId: 'dev_1', deviceName: 'Studio', deviceOnline: true, kind: 'cli', state: 'busy', engine: { runtime: 'claude', model: 'opus' } })
  assert.deepEqual([a.kind, a.state, a.name, a.model, a.deviceId], ['cli', 'working', 'claude', 'opus', 'dev_1'])
  assert.equal(M.mapAgent({ id: 'a', deviceId: 'd', deviceName: 'd', deviceOnline: false, kind: 'cli', state: 'ready' }).state, 'offline')
  const s = M.mapSession({ id: 'se_1', agentId: 'ag_1', title: 'T', state: 'waiting_user', startedBy: 'device', writes: true, queued: 2, lastAt: 1_700_000_000_000, cwd: '/w' })
  assert.deepEqual([s.state, s.startedBy, s.writes, s.queued, s.cwd, s.lastAt], ['waiting_user', 'device', true, 2, '/w', new Date(1_700_000_000_000).toISOString()])
  assert.equal(M.visibleSession({ kind: 'ask-fork' }), false)
  const first = M.mapAgent({ id: 'claude', deviceId: 'dev_a', deviceName: 'A', deviceOnline: true, kind: 'cli', state: 'ready' })
  const second = M.mapAgent({ id: 'claude', deviceId: 'dev_b', deviceName: 'B', deviceOnline: true, kind: 'cli', state: 'ready' })
  assert.notEqual(first.id, second.id, 'same native agent on two devices remains distinct')
  assert.equal(M.mapSession({ ...s, agentId: 'claude', deviceId: 'dev_a' }).agentId, first.id)
  assert.equal(M.wireAgentId('dev_b', second.id), 'claude')
})

// ── timeline ──
await ok('timeline: protocol events fold via foldEvents; seq kept; duplicates ignored; history prepend keeps cursor', () => {
  const tl = new T.Timeline(proto)
  const ev = (seq, kind, x = {}) => ({ ...base, seq, kind, ...x })
  const list = [ev(1, 'turn_started', { turn: 1 }), ev(2, 'user_message', { input: 'hello', inputId: 'u1', evidence: 'conversation' }), ev(3, 'text_delta', { text: 'Hi ', messageId: 'm1' }), ev(4, 'text_delta', { text: 'there', messageId: 'm1' }),
    ev(5, 'tool_call_started', { callId: 'c1', tool: 'bash', toolKind: 'run', input: 'ls' }), ev(6, 'tool_call_ended', { callId: 'c1', result: 'ok', content: [{ type: 'text', text: 'a b' }] }), ev(7, 'turn_ended', { turn: 1, outcome: { kind: 'completed' } })]
  assert.equal(tl.pushAll(list), 7); assert.equal(tl.pushAll(list), 0); assert.equal(tl.lastSeq, 7)
  const tr = F.foldEvents(tl.events)
  assert.deepEqual(tr.nodes.map((x) => x.k), ['user', 'assistant', 'tool']); assert.equal(tr.nodes[1].text, 'Hi there'); assert.equal(tr.nodes[2].status, 'done'); assert.equal(tr.nodes[2].output, 'a b'); assert.equal(tr.state, 'idle')
  assert.ok(tl.events.every((e) => typeof e.seq === 'number'))
  const re = T.projectAll(proto, [...list].reverse()); assert.deepEqual(F.foldEvents(re.events).nodes.map((x) => x.k), ['user', 'assistant', 'tool'])
})

// ── sub-agent grouping (task 2) ──
const evs = (list) => list.map((e, i) => ({ ...base, receivedAt: 1000 + i * 10, seq: i + 1, ...e }))
const foldOf = (list) => { const tl = T.projectAll(proto, evs(list)); return { tl, tr: F.foldEvents(tl.events) } }
const agentsOf = (nodes) => nodes.filter((x) => x.k === 'agent')
const claudeStream = (extra = [], ended = true) => [
  { kind: 'turn_started', turn: 1 }, { kind: 'user_message', input: 'go', inputId: 'u1', evidence: 'conversation' },
  { kind: 'tool_call_started', callId: 'toolu_1', tool: 'Task', toolKind: 'other', input: JSON.stringify({ description: 'Explore repo', subagent_type: 'Explore' }) },
  { kind: 'tool_call_started', agentPath: ['toolu_1'], callId: 'r1', tool: 'Read', toolKind: 'read', input: 'a.ts' },
  { kind: 'tool_call_ended', agentPath: ['toolu_1'], callId: 'r1', result: 'ok', content: [{ type: 'text', text: 'file' }] },
  { kind: 'text_delta', agentPath: ['toolu_1'], text: 'found it', messageId: 'sm1' },
  ...extra,
  ...(ended ? [{ kind: 'tool_call_ended', callId: 'toolu_1', result: 'ok', content: [{ type: 'text', text: 'summary' }] }] : []),
]
await ok('sub-agent (claude-style agentPath): group sits right after the spawning tool row; nested tool rows inside; keys are callId-prefixed per agentPath', () => {
  const { tr } = foldOf(claudeStream())
  assert.deepEqual(tr.nodes.map((x) => x.k), ['user', 'tool', 'agent'])
  const g = tr.nodes[2]
  assert.equal(g.id, 'agent:toolu_1'); assert.equal(g.parentCallId, 'toolu_1'); assert.equal(g.name, 'Explore repo'); assert.equal(g.toolCount, 1)
  assert.deepEqual(g.nodes.map((x) => x.k), ['tool', 'assistant']); assert.equal(g.nodes[0].id, 'toolu_1#r1'); assert.equal(g.nodes[0].status, 'done'); assert.equal(g.nodes[1].text, 'found it')
  assert.equal(g.status, 'done'); assert.ok(g.endAt >= g.at); assert.equal(g.nodes[1].streaming, false)
})
await ok('sub-agent running: status running, lastTool shown, nodes still streaming; parent tool still running', () => {
  const { tr } = foldOf(claudeStream([{ kind: 'tool_call_started', agentPath: ['toolu_1'], callId: 'r2', tool: 'Grep', toolKind: 'search', input: 'foo' }], false))
  const g = agentsOf(tr.nodes)[0]
  assert.equal(g.status, 'running'); assert.equal(g.endAt, undefined); assert.equal(g.toolCount, 2); assert.match(g.lastTool, /Grep/); assert.equal(tr.state, 'running')
})
await ok('root turn is NOT ended by a sub-agent turn_ended/usage/exited/state; the root turn end still closes everything', () => {
  const sub = [{ kind: 'turn_ended', agentPath: ['toolu_1'], turn: 1, outcome: { kind: 'completed' } },
    { kind: 'usage', agentPath: ['toolu_1'], usage: { context: { tokens: 99, contextWindow: 100, percent: 99 } } },
    { kind: 'exited', agentPath: ['toolu_1'], code: 0 }, { kind: 'state_changed', agentPath: ['toolu_1'], state: 'idle' }]
  const { tl, tr } = foldOf(claudeStream(sub, false))
  assert.ok(!tl.events.some((e) => (!e.agentPath || !e.agentPath.length) && e.t === 'turn.end'), 'no root turn.end was projected')
  assert.equal(tr.state, 'running'); assert.equal(tr.usage, undefined)
  const done = foldOf([...claudeStream(sub, false), { kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' } }])
  assert.equal(done.tr.state, 'idle'); assert.equal(agentsOf(done.tr.nodes)[0].status, 'failed', 'a sub-agent that never ended follows its parent tool row (closed by the root turn end, same as the root fold does) and is not left spinning'); assert.ok(agentsOf(done.tr.nodes)[0].nodes.every((x) => x.k !== 'tool' || x.status !== 'running'))
})
await ok('sub-agent approval request still reaches the root pending approval (dock stays answerable)', () => {
  const { tr } = foldOf(claudeStream([{ kind: 'app_request', agentPath: ['toolu_1'], requestId: 'rq1', type: 'can_use_tool', requestKind: 'approval', action: 'Bash ls' }], false))
  assert.equal(tr.pendingApproval?.id, 'rq1'); assert.equal(tr.state, 'waiting_user')
  const r = foldOf([...claudeStream([{ kind: 'app_request', agentPath: ['toolu_1'], requestId: 'rq1', type: 'can_use_tool', requestKind: 'approval', action: 'Bash ls' }], false), { kind: 'app_resolved', requestId: 'rq1', by: 'user', decision: 'allow_once' }])
  assert.equal(r.tr.pendingApproval, undefined)
})
await ok('sub-agent (codex-style): session_linked + task_started{toolCallId,childSessionId} name and attach the child lane; task_ended sets status + summary', () => {
  const { tr } = foldOf([
    { kind: 'turn_started', turn: 1 },
    { kind: 'tool_call_started', callId: 'call_9', tool: 'spawn_agent', toolKind: 'other', input: '{}' },
    { kind: 'session_linked', parent: 'se_1', child: 'thr_2', via: 'tool_call' },
    { kind: 'task_started', taskId: 'tk1', taskType: 'agent', description: 'Review diff', toolCallId: 'call_9', childSessionId: 'thr_2' },
    { kind: 'tool_call_started', agentPath: ['thr_2'], callId: 'c1', tool: 'shell', toolKind: 'run', input: 'git diff' },
    { kind: 'task_ended', taskId: 'tk1', status: 'completed', summary: 'LGTM' },
  ])
  const g = agentsOf(tr.nodes)[0]
  assert.deepEqual(tr.nodes.map((x) => x.k), ['tool', 'agent']); assert.equal(g.parentCallId, 'call_9'); assert.equal(g.name, 'Review diff'); assert.equal(g.status, 'done'); assert.equal(g.summary, 'LGTM'); assert.equal(g.nodes[0].id, 'thr_2#c1')
})
await ok('sub-agent with an unknown parent: top-level group (chronological), name falls back to the lane leaf; never dropped', () => {
  const { tr } = foldOf([{ kind: 'turn_started', turn: 1 }, { kind: 'user_message', input: 'x', inputId: 'u', evidence: 'conversation' },
    { kind: 'tool_call_started', agentPath: ['ghost'], callId: 'a', tool: 'Read', toolKind: 'read', input: 'f' }, { kind: 'text_delta', text: 'later', messageId: 'm9' }])
  const g = agentsOf(tr.nodes)[0]
  assert.ok(g); assert.equal(g.parentCallId, undefined); assert.equal(g.name, 'ghost'); assert.equal(g.status, 'running')
  assert.deepEqual(tr.nodes.map((x) => x.k), ['user', 'agent', 'assistant'])
})
await ok('nested sub-agents (path [a,b]): inner group hangs under the tool a#b inside the outer group', () => {
  const { tr } = foldOf(claudeStream([
    { kind: 'tool_call_started', agentPath: ['toolu_1'], callId: 'inner', tool: 'Task', toolKind: 'other', input: JSON.stringify({ description: 'Deeper' }) },
    { kind: 'tool_call_started', agentPath: ['toolu_1', 'inner'], callId: 'x', tool: 'Bash', toolKind: 'run', input: 'ls' },
  ]))
  const outer = agentsOf(tr.nodes)[0], inner = agentsOf(outer.nodes)[0]
  assert.ok(inner); assert.equal(inner.id, 'agent:toolu_1/inner'); assert.equal(inner.parentCallId, 'toolu_1#inner'); assert.equal(inner.name, 'Deeper'); assert.equal(inner.nodes[0].id, 'toolu_1/inner#x')
})
await ok('sub-agent folding is stable: streaming incrementally == projecting the whole list; ids/keys identical', () => {
  const list = evs(claudeStream([{ kind: 'tool_call_started', agentPath: ['toolu_1'], callId: 'r2', tool: 'Grep', toolKind: 'search', input: 'foo' }]))
  const inc = new T.Timeline(proto); const keys = []
  for (const e of list) { inc.push(e); keys.push(F.foldEvents(inc.events).nodes.filter((x) => x.k === 'agent').map((x) => x.id).join()) }
  const whole = F.foldEvents(T.projectAll(proto, list).events)
  assert.deepEqual(F.foldEvents(inc.events), whole); assert.ok(keys.filter(Boolean).every((k) => k === 'agent:toolu_1'))
})

// ── answers (task 1): idempotency keys, error mapping, state machine ──
const aRes = (status, body) => res(status, body)
await ok('answers: key pattern matches the hub (8..128 of [A-Za-z0-9._:-]); newAnswerKey is unique', () => {
  const a = A.newAnswerKey(), b = A.newAnswerKey()
  assert.notEqual(a, b); assert.ok(A.isValidAnswerKey(a)); assert.ok(!A.isValidAnswerKey('short')); assert.ok(!A.isValidAnswerKey('has space in it')); assert.ok(!A.isValidAnswerKey('x'.repeat(129)))
})
await ok('answers: POST body = SessionAnswerParams (+idempotencyKey), by=user, only the chosen fields; question answers keyed by question id', async () => {
  let seen
  const c = mk(async (url, init) => { seen = { url, body: JSON.parse(init.body), method: init.method }; return aRes(202, { accepted: true }) })
  const r = await A.submitAnswer(c, 'se_1', 'rq_1', { decision: 'allow_once', optionId: 'allow' }, 'ans_key_00001')
  assert.deepEqual(r, { accepted: true, key: 'ans_key_00001' }); assert.equal(seen.method, 'POST'); assert.equal(seen.url, 'http://hub.test/api/v1/sessions/se_1/answers')
  assert.deepEqual(seen.body, { requestId: 'rq_1', by: 'user', decision: 'allow_once', optionId: 'allow', idempotencyKey: 'ans_key_00001' })
  await A.submitAnswer(c, 'se_1', 'rq_2', { answers: { q1: 'opt_a', q2: 'free text' } }, 'ans_key_00002')
  assert.deepEqual(seen.body, { requestId: 'rq_2', by: 'user', answers: { q1: 'opt_a', q2: 'free text' }, idempotencyKey: 'ans_key_00002' })
  for (const b of [{ requestId: 'rq_1', by: 'user', decision: 'allow_once', optionId: 'allow' }, seen.body]) assert.ok(MT.SessionAnswerParamsSchema.safeParse({ sessionId: 'se_1', ...b }).success, 'body (plus sessionId) validates against the protocol SessionAnswerParams')
})
await ok('answers: a network retry of the SAME click reuses the key (429 => one retry, same key); other errors are NOT auto-retried', async () => {
  const keys = []; let calls = 0
  const c429 = mk(async (_u, init) => { keys.push(JSON.parse(init.body).idempotencyKey); calls++; return calls === 1 ? aRes(429, { error: { code: 'E_RATE_LIMITED', message: 'slow', details: { retryAfterMs: 5 } } }) : aRes(202, { accepted: true }) })
  assert.equal((await A.submitAnswer(c429, 's', 'r', { decision: 'deny' }, 'ans_same_key1', { sleep: async () => {} })).accepted, true); assert.deepEqual(keys, ['ans_same_key1', 'ans_same_key1'])
  calls = 0
  await assert.rejects(A.submitAnswer(mk(async () => { calls++; throw new TypeError('socket hang up') }), 's', 'r', { decision: 'deny' }, 'ans_same_key2'), (e) => e.code === 'E_OUTCOME_UNKNOWN'); assert.equal(calls, 1)
  calls = 0
  await assert.rejects(A.submitAnswer(mk(async () => { calls++; return aRes(503, { error: { code: 'E_DEVICE_OFFLINE', message: 'off' } }) }), 's', 'r', { decision: 'deny' }, 'ans_same_key3'), (e) => e.code === 'E_DEVICE_OFFLINE'); assert.equal(calls, 1)
})
await ok('answers: error mapping to UI kinds (offline / unknown / conflict / forbidden / auth / too_large / failed)', () => {
  const k = (code, status = 0) => A.classifyAnswerError(new C.ApiError(code, 'm', status)).kind
  assert.equal(k('E_DEVICE_OFFLINE', 503), 'offline'); assert.equal(k('E_OUTCOME_UNKNOWN', 502), 'unknown'); assert.equal(k('E_TIMEOUT'), 'unknown'); assert.equal(k('E_NETWORK'), 'unknown')
  assert.equal(k('E_CONFLICT', 409), 'conflict'); assert.equal(k('E_FORBIDDEN', 403), 'forbidden'); assert.equal(k('X_WHATEVER', 403), 'forbidden'); assert.equal(k('E_UNAUTHENTICATED', 401), 'auth'); assert.equal(k('E_TOKEN_REVOKED', 401), 'auth')
  assert.equal(k('E_PAYLOAD_TOO_LARGE', 413), 'too_large'); assert.equal(k('E_INTERNAL', 500), 'failed'); assert.equal(A.classifyAnswerError(new TypeError('x')).kind, 'unknown')
})
await ok('answers: a real read-scope 403 body maps to forbidden (E_FORBIDDEN from the hub)', async () => {
  const c = mk(async () => aRes(403, { error: { code: 'E_FORBIDDEN', message: 'write scope required' } }))
  await assert.rejects(A.submitAnswer(c, 's', 'r', { decision: 'allow_once' }, 'ans_forbid_01'), (e) => A.classifyAnswerError(e).kind === 'forbidden')
})
await ok('answers: tracker — double click while sending is a duplicate (no 2nd key); same click keeps ONE key; a retry after failure gets a NEW key', () => {
  let n = 0; const tr = new A.AnswerTracker(() => 'ans_k' + String(++n).padStart(4, '0'))
  const b1 = tr.begin('r1', { decision: 'allow_once' }); assert.deepEqual(b1, { duplicate: false, key: 'ans_k0001' })
  assert.equal(tr.begin('r1', { decision: 'allow_once' }).duplicate, true); assert.equal(tr.begin('r1', { decision: 'deny' }).duplicate, true); assert.equal(n, 1)
  tr.fail('r1', new C.ApiError('E_DEVICE_OFFLINE', 'x', 503))
  assert.equal(A.canAnswer(tr.get('r1')), true, 'offline: nothing was sent, buttons come back')
  assert.deepEqual(tr.begin('r1', { decision: 'allow_once' }), { duplicate: false, key: 'ans_k0002' })
})
await ok('answers: E_OUTCOME_UNKNOWN keeps buttons disabled until the event or "Check again"; a retry after a check uses a NEW key', () => {
  let n = 0; const tr = new A.AnswerTracker(() => 'ans_k' + String(++n).padStart(4, '0'))
  tr.begin('r1', { decision: 'allow_once' }); tr.fail('r1', new C.ApiError('E_OUTCOME_UNKNOWN', 'x', 502))
  let s = tr.get('r1'); assert.equal(s.phase, 'error'); assert.equal(s.kind, 'unknown'); assert.equal(A.canAnswer(s), false); assert.equal(A.canRecheck(s), true)
  assert.equal(tr.begin('r1', { decision: 'allow_once' }).duplicate, true, 'a stray click while unknown never sends'); assert.equal(n, 1)
  tr.recheck('r1'); assert.equal(tr.get('r1').phase, 'rechecking'); assert.equal(A.canAnswer(tr.get('r1')), false)
  tr.rechecked('r1', true); s = tr.get('r1'); assert.equal(s.phase, 'still_pending'); assert.equal(A.canAnswer(s), true)
  assert.deepEqual(tr.begin('r1', { decision: 'allow_once' }), { duplicate: false, key: 'ans_k0002' })
  // the other branch: the check finds it resolved
  tr.fail('r1', new C.ApiError('E_OUTCOME_UNKNOWN', 'x', 502)); tr.recheck('r1'); tr.rechecked('r1', false); assert.equal(tr.get('r1').phase, 'idle')
})
await ok('answers: pending → acked → (event) resolved; ack alone never marks it resolved; E_CONFLICT lands in a refetch-able state; read-scope 403 stays disabled', () => {
  const tr = new A.AnswerTracker(() => 'ans_ok_00001')
  assert.equal(tr.get('r').phase, 'idle'); tr.begin('r', { decision: 'deny' }); assert.equal(tr.get('r').phase, 'sending'); assert.equal(A.canAnswer(tr.get('r')), false)
  tr.ack('r'); assert.equal(tr.get('r').phase, 'acked'); assert.equal(A.canAnswer(tr.get('r')), false); assert.equal(A.canRecheck(tr.get('r')), true)
  // resolution = the timeline event: fold shows no pending approval, so the dock is gone regardless of the tracker
  const { tr: t1 } = foldOf([{ kind: 'turn_started', turn: 1 }, { kind: 'app_request', requestId: 'r', type: 'x', requestKind: 'approval', action: 'rm' }])
  assert.equal(t1.pendingApproval?.id, 'r')
  const { tr: t2 } = foldOf([{ kind: 'turn_started', turn: 1 }, { kind: 'app_request', requestId: 'r', type: 'x', requestKind: 'approval', action: 'rm' }, { kind: 'app_resolved', requestId: 'r', by: 'user', decision: 'deny' }])
  assert.equal(t2.pendingApproval, undefined); assert.equal(t2.nodes.find((x) => x.k === 'approval').state, 'deny')
  const c = new A.AnswerTracker(() => 'ans_ok_00002'); c.begin('q', { decision: 'deny' }); c.fail('q', new C.ApiError('E_CONFLICT', 'x', 409)); assert.equal(c.get('q').kind, 'conflict'); assert.equal(A.canRecheck(c.get('q')), true); assert.equal(A.canAnswer(c.get('q')), false)
  const f = new A.AnswerTracker(() => 'ans_ok_00003'); f.begin('q', { decision: 'deny' }); f.fail('q', new C.ApiError('E_FORBIDDEN', 'x', 403)); assert.equal(f.get('q').kind, 'forbidden'); assert.equal(A.canAnswer(f.get('q')), false); assert.equal(A.canRecheck(f.get('q')), false)
})
await ok('answers: dockUi maps every state to text/disabled/recheck (no state without an explanation)', () => {
  const t = (k, v) => k + (v ? JSON.stringify(v) : '')
  const u = (s) => AU.dockUi(t, s, () => {})
  assert.equal(u(A.IDLE).busy, false); assert.equal(u(A.IDLE).note, undefined)
  assert.equal(u({ phase: 'sending' }).busy, true); assert.match(u({ phase: 'sending' }).note, /sending/); assert.match(u({ phase: 'acked' }).note, /acked/)
  const un = u({ phase: 'error', kind: 'unknown', code: 'E_OUTCOME_UNKNOWN' }); assert.equal(un.busy, true); assert.match(un.note, /unknown/); assert.ok(un.recheck)
  const off = u({ phase: 'error', kind: 'offline', code: 'E_DEVICE_OFFLINE' }); assert.equal(off.busy, false); assert.match(off.note, /offline/)
  const fb = u({ phase: 'error', kind: 'forbidden', code: 'E_FORBIDDEN' }); assert.equal(fb.busy, true); assert.equal(fb.tone, 'danger'); assert.match(fb.note, /forbidden/)
  assert.equal(u({ phase: 'still_pending', kind: 'unknown' }).busy, false); assert.match(u({ phase: 'still_pending', kind: 'unknown' }).note, /retry/)
})
await ok('unknown request kind: not a pendingApproval (no fake allow/deny); surfaces as pendingUnknown; the session is not waiting_user because of it', () => {
  const { tr } = foldOf([{ kind: 'turn_started', turn: 1 }, { kind: 'app_request', requestId: 'rqu', type: 'weird', requestKind: 'unknown' }])
  assert.equal(tr.pendingApproval, undefined); assert.equal(tr.pendingUnknown?.id, 'rqu'); assert.equal(tr.pendingUnknown.options.length, 0)
})
await ok('answers: late-joining client — snapshot pendingRequestDetails render real approval/question cards, unknown kinds degrade (no fake options)', () => {
  const cards = A.pendingCards([
    { id: 'a1', kind: 'approval', options: [{ id: 'allow', kind: 'allow_once', name: 'Allow' }, { id: 'deny', kind: 'deny', name: 'Deny' }] },
    { id: 'a2', kind: 'approval' }, { id: 'q1', kind: 'question', questions: [{ id: 'q', text: 'Which?' }] }, { id: 'u1', kind: 'unknown' }, { id: 'u2', kind: 'permission_x', options: [] }, { id: 'seen', kind: 'approval', options: [{ id: 'allow', kind: 'allow_once', name: 'Allow' }] },
  ], new Set(['seen']))
  assert.deepEqual(cards.map((c) => [c.id, c.kind]), [['a1', 'approval'], ['a2', 'unknown'], ['q1', 'question'], ['u1', 'unknown'], ['u2', 'unknown']])
  assert.equal(cards[0].options.length, 2)
})

// ── docSync: conflict classification + plan (pure, task 1) ──
await ok('docSync.reopenConflicts exists and never throws when no hub/backend is configured (banner "review" must not be a no-op or crash)', async () => {
  assert.equal(typeof DS.docSync.reopenConflicts, 'function')
  await DS.docSync.reopenConflicts()           // demo mode: backend is local, hydrate returns 0, nothing is overwritten
  assert.equal(DS.docSync.state.conflicts, null)
})

await ok('classify: identical when both undefined or equal body', () => {
  assert.equal(DS.classify(undefined, undefined), 'identical')
  assert.equal(DS.classify('a', 'a'), 'identical')
})
await ok('classify: localOnly when hub undefined, hubOnly when local undefined, diverged when differ', () => {
  assert.equal(DS.classify('body', undefined), 'localOnly')
  assert.equal(DS.classify(undefined, 'hubBody'), 'hubOnly')
  assert.equal(DS.classify('local', 'hub'), 'diverged')
})
await ok('plan: useServer produces overwriteLocal; upload produces upload; copy produces writeCopy with copy path', () => {
  const entries = [
    { path: 'notes/a', kind: 'diverged', hubBody: 'hub', hubRevision: 2 },
    { path: 'notes/b', kind: 'localOnly', hubBody: undefined, hubRevision: 1 },
    { path: 'notes/c', kind: 'diverged', hubBody: 'hub', hubRevision: 3 },
  ]
  const ops = DS.plan(entries, { 'notes/a': 'useServer', 'notes/b': 'upload', 'notes/c': 'copy' })
  assert.equal(ops[0].action, 'overwriteLocal')
  assert.equal(ops[1].action, 'upload')
  assert.equal(ops[2].action, 'writeCopy')
  assert.ok(ops[2].copyPath.includes('notes/c') && ops[2].copyPath.includes('local-copy'), 'copy path: ' + ops[2].copyPath)
})
await ok('plan: missing choice defaults to useServer (overwriteLocal)', () => {
  const ops = DS.plan([{ path: 'x', kind: 'diverged', hubBody: 'h', hubRevision: 1 }], {})
  assert.equal(ops[0].action, 'overwriteLocal')
})
await ok('safeCopyPath: journal/system/calendar/guide paths go into inbox; normal paths get a sibling -local-copy', () => {
  assert.ok(DS.safeCopyPath('journal/2026/11/2026-11-18').startsWith('inbox/'), 'journal → inbox: ' + DS.safeCopyPath('journal/2026/11/2026-11-18'))
  assert.ok(DS.safeCopyPath('ledger/2026/expenses').startsWith('inbox/'), 'ledger → inbox: ' + DS.safeCopyPath('ledger/2026/expenses'))
  assert.equal(DS.safeCopyPath('system/home'), 'inbox/home-local-copy')
  assert.equal(DS.safeCopyPath('calendar/2026-11'), 'inbox/2026-11-local-copy')
  assert.equal(DS.safeCopyPath('AGENTS.md'), 'inbox/AGENTS-local-copy')
  assert.equal(DS.safeCopyPath('notes/ideas'), 'notes/ideas-local-copy')
  assert.equal(DS.safeCopyPath('flat'), 'flat-local-copy')
})

// ── stream: backoff cap 30 s, retry-now resets counter, auth → 'auth' state (task 2) ──
const proto2 = proto
const SID2 = 'se_1'
const base2 = { sessionId: SID2, agentPath: [], receivedAt: 1000 }
class FakeSrc2 {
  constructor(url) { this.url = url; this.l = {}; this.closed = false; this.onopen = null; this.onerror = null }
  addEventListener(t, cb) { (this.l[t] ??= []).push(cb) }
  close() { this.closed = true }
  emit(m) { for (const cb of this.l[m.type] ?? []) cb({ data: JSON.stringify(m) }) }
}
function rig2(opts = {}) {
  const sources = [], states = [], timers = []
  let tk = 0
  const client = { post: async () => { if (opts.ticketFail) throw opts.ticketFail; return { ticket: 'stk_' + (++tk) } }, urlOf: (p, q) => `http://t${p}?${Object.entries(q).map(([k,v])=>k+'='+v).join('&')}` }
  const s = new S.SessionStream({
    client, sessionId: SID2, after: opts.after ?? 0,
    validate: (v) => { const r = proto2.StreamMsgSchema.safeParse(v); return r.success ? r.data : null },
    onMessage: () => {}, onState: (st, info) => states.push({ st, info }),
    onSnapshotRequired: async () => 50,
    makeSource: (u) => { const x = new FakeSrc2(u); sources.push(x); return x },
    setTimer: (fn, ms) => { const t = { fn, ms, dead: false, fired: false }; timers.push(t); return t },
    clearTimer: (t) => { if (t) t.dead = true },
    random: () => 0.5,
  })
  const tick = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }
  const fire = async () => { const t = timers.filter((x) => !x.dead && !x.fired).pop(); if (!t) throw new Error('no timer'); t.fired = true; t.fn(); await tick() }
  return { s, sources, states, timers, tick, fire }
}

await ok('stream: backoff cap is 30 s (not 15 s)', async () => {
  const r = rig2(); r.s.start(); await r.tick()
  for (let i = 0; i < 15; i++) { r.sources.at(-1).onerror(); await r.tick(); if (r.timers.at(-1) && !r.timers.at(-1).fired) await r.fire() }
  const latestDelay = r.timers.filter((t) => !t.dead).at(-1)?.ms ?? 0
  assert.ok(latestDelay <= 30_000, 'max delay must be ≤ 30 000 ms, got ' + latestDelay)
  assert.ok(latestDelay >= 15_000, 'at high attempt count delay should be near cap (≥ 15 000), got ' + latestDelay)
})
await ok('stream: kick() resets attempt counter and reconnects immediately', async () => {
  const r = rig2(); r.s.start(); await r.tick()
  r.sources[0].emit({ type: 'subscribed', sessionId: SID2, asOfSeq: 0 }); await r.tick()
  r.sources[0].onerror(); await r.tick()
  await r.fire(); r.sources[1].onerror(); await r.tick()
  assert.equal(r.s.state, 'reconnecting')
  r.s.kick(); await r.tick()
  assert.equal(r.s.attempt, 0)
})
await ok('stream: auth error (E_UNAUTHENTICATED) → state auth, no retry timer', async () => {
  const r = rig2({ ticketFail: new C.ApiError('E_UNAUTHENTICATED', 'revoked', 401) }); r.s.start(); await r.tick()
  assert.equal(r.s.state, 'auth')
  assert.ok(!r.timers.some((t) => !t.dead && !t.fired), 'no pending retry after auth failure')
})
await ok('stream: auth error (E_TOKEN_REVOKED) → state auth', async () => {
  const r = rig2({ ticketFail: new C.ApiError('E_TOKEN_REVOKED', 'revoked', 401) }); r.s.start(); await r.tick()
  assert.equal(r.s.state, 'auth')
})
await ok('stream: subscribed resets lastLiveAt and reports it in onState info', async () => {
  const before = Date.now()
  const r = rig2(); r.s.start(); await r.tick()
  r.sources[0].emit({ type: 'subscribed', sessionId: SID2, asOfSeq: 0 }); await r.tick()
  assert.ok(r.s.state === 'live')
  r.sources[0].onerror(); await r.tick()
  const info = r.states.find((x) => x.st === 'reconnecting')?.info
  assert.ok(info?.lastLiveAt >= before, 'lastLiveAt in onState: ' + info?.lastLiveAt)
})
await ok('native persistent question survives turn end, cancellation settles; runtime notices remain visible', () => {
  const q = { t:'question.request', requestId:'native-q', persistent:true, questions:[{id:'q',text:'Choose',multi:true,allowOther:false,options:[{id:'a',label:'A'},{id:'b',label:'B'}]}], at:1 }
  const events=[{t:'turn.start',turn:1,at:0},q,{t:'turn.end',turn:1,reason:'done',at:2}]
  const folded=F.foldEvents(events)
  assert.equal(folded.state,'waiting_user'); assert.deepEqual(folded.pendingQuestion.questions,q.questions)
  const cancelled=F.foldEvents([...events,{t:'request.cancel',requestId:'native-q',at:3},{t:'notice',tone:'warn',text:'runtime paused',at:4},{t:'retry',attempt:2,reason:'rate limited',at:5}])
  assert.equal(cancelled.pendingQuestion,undefined); assert.equal(cancelled.state,'idle')
  assert.deepEqual(cancelled.nodes.filter(x=>x.k==='notice').map(x=>x.text),['runtime paused']); assert.equal(cancelled.nodes.find(x=>x.k==='retry').attempt,2)
  const declined=F.foldEvents([...events,{t:'question.resolve',requestId:'native-q',answers:{},declined:true,at:3}])
  assert.equal(declined.pendingQuestion,undefined); assert.equal(declined.state,'idle')
  const qNode=declined.nodes.find(x=>x.k==='question'&&x.id==='native-q')
  assert.equal(qNode.declined,true); assert.equal(qNode.answers,undefined)
})

await ok('durable document write stays on timeline events without rendering chat receipt rows',()=>{
 const t=new T.Timeline(proto)
 t.push({...base,seq:1,kind:'doc_written',path:'projects/native-result',revision:3,changesetId:'cs_real',change:'update'})
 assert.equal(t.events.length,1);assert.equal(t.events[0].t,'doc.write');assert.equal(t.events[0].path,'projects/native-result');assert.equal(t.events[0].revision,3);assert.equal(t.events[0].changesetId,'cs_real')
 assert.deepEqual(F.foldEvents(t.events).nodes.filter((n)=>n.k==='doc'),[])
})

await ok('background worker is visible before output and after root turn ends',()=>{
 const events=[{t:'turn.start',turn:1,at:1},{t:'task.start',taskId:'task-bg',childSessionId:'child-bg',description:'Worker task',background:true,at:2},{t:'turn.end',turn:1,reason:'done',at:3}]
 const before=F.foldEvents(events).nodes.find(n=>n.k==='agent');assert.ok(before);assert.equal(before.status,'running');assert.equal(before.name,'Worker task')
 const done=F.foldEvents([...events,{t:'task.end',taskId:'task-bg',status:'completed',summary:'Delivery ready',at:4}]).nodes.find(n=>n.k==='agent');assert.equal(done.status,'done');assert.equal(done.summary,'Delivery ready')
})

// ── fix-web-data: hub session extras + device tools (mappers) ──
await ok('mappers: untitled session maps to "" (not "…"); model/effort/titleSource/pendingCount ride along', () => {
  const s = M.mapSession({ id: 'se_2', agentId: 'ag_1', deviceId: 'dev_1', title: '', state: 'idle', startedBy: 'device', writes: false, model: 'opus', effort: 'high', titleSource: 'auto', pendingCount: 2 })
  assert.equal(s.title, '')
  assert.equal(s.model, 'opus'); assert.equal(s.effort, 'high'); assert.equal(s.titleSource, 'auto'); assert.equal(s.pendingCount, 2)
  assert.equal(s.agentId, 'dev_1:ag_1')
  const plain = M.mapSession({ id: 'se_3', agentId: 'ag_1', title: 'Named', state: 'idle', startedBy: 'device', writes: false })
  assert.equal(plain.title, 'Named'); assert.equal(plain.model, undefined); assert.ok(!('pendingCount' in plain))
})
await ok('mappers: device tools come from the hello declaration (valid tiers only); presence is kept', () => {
  const d = M.mapDevice({ id: 'd1', name: 'Studio', platform: 'macos', createdAt: 1, revoked: false, online: true, presence: { state: 'online', active: true, battery: 0.5, focusApp: 'Code' }, tools: [{ name: 'fs.read', tier: 'read' }, { name: 'notify', tier: 'act' }, { name: 'bad', tier: 'admin' }, { tier: 'read' }, 'x'], agents: [] })
  assert.deepEqual(d.tools, [{ name: 'fs.read', tier: 'read' }, { name: 'notify', tier: 'act' }])
  assert.equal(d.battery, 0.5); assert.equal(d.active, true); assert.equal(d.focusApp, 'Code')
  assert.deepEqual(M.mapDevice({ id: 'd2', name: 'x', platform: 'linux', createdAt: 2, revoked: false, online: false, agents: [] }).tools, [])
})

// ── fix-web-data: model catalogue (pure) ──
await ok('catalog: parses {catalog}, drops malformed models, keeps efforts/defaults; empty models = unreadable (never invented)', () => {
  const c = CAT.parseCatalog({ catalog: { agentId: 'ag_1', models: [{ id: 'opus', name: 'Opus', efforts: [{ id: 'low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' }, { id: 'sonnet' }, { name: 'no id' }], model: 'opus', effort: 'high', canSwitch: true, source: 'runtime' } }, 'ag_1')
  assert.equal(c.agentId, 'ag_1'); assert.equal(c.models.length, 2); assert.equal(c.canSwitch, true); assert.equal(c.source, 'runtime'); assert.equal(c.model, 'opus')
  assert.deepEqual(CAT.effortsOf(c).map((e) => e.id), ['low', 'high'])
  assert.equal(CAT.effortOf(c), 'high'); assert.equal(CAT.modelIdOf(c), 'opus')
  assert.equal(CAT.modelOf(c, 'sonnet').id, 'sonnet')
  const empty = CAT.parseCatalog({ agentId: 'ag_2', models: [], canSwitch: false, source: 'static' })
  assert.deepEqual(empty.models, []); assert.equal(empty.canSwitch, false); assert.equal(empty.source, 'static')
  assert.equal(CAT.parseCatalog({ nope: true }), null, 'no models array is not a catalogue')
  assert.equal(CAT.parseCatalog(null), null)
})
await ok('catalog: ui agent ids strip the device prefix; a model without efforts advertises none', () => {
  assert.equal(CAT.wireCatalogAgentId('dv_9f2c:claude'), 'claude')
  assert.equal(CAT.wireCatalogAgentId('claude'), 'claude')
  const c = CAT.parseCatalog({ agentId: 'a', models: [{ id: 'm' }], canSwitch: true, source: 'static' })
  assert.deepEqual(CAT.effortsOf(c, 'm'), []); assert.equal(CAT.effortOf(c), undefined)
  assert.deepEqual(CAT.effortsOf(undefined), [])
})

// ── fix-web-data: global inbox (pure) ──
await ok('inbox: parses {items}, drops malformed/duplicate entries, and degrades answerless requests to unknown', () => {
  const items = INB.parseInbox({ items: [
    { sessionId: 'se_1', requestId: 'rq_1', kind: 'approval', action: 'rm -rf /tmp/x', options: [{ id: 'ok', kind: 'allow_once', name: 'Allow' }, { id: 'bad', kind: 'nope', name: 'X' }], askedAt: 10, title: '' },
    { sessionId: 'se_1', requestId: 'rq_2', kind: 'question', questions: [{ id: 'q1', text: 'Which?', allowOther: true, options: [{ id: 'a', label: 'A' }] }, { id: 'q2', text: 'Strict?', allowOther: false, options: [{ id: 'b', label: 'B' }] }], askedAt: 11, title: 'Plan' },
    { sessionId: 'se_1', requestId: 'rq_3', kind: 'approval', options: [], askedAt: 12 },
    { sessionId: 'se_1', requestId: 'rq_4', kind: 'weird', askedAt: 13 },
    { sessionId: 'se_1', askedAt: 14 },
    { requestId: 'rq_5', askedAt: 15 },
    'x', null,
    { sessionId: 'se_1', requestId: 'rq_1', kind: 'approval', options: [{ id: 'ok', kind: 'allow_once', name: 'Allow' }], askedAt: 10 },
  ] })
  assert.equal(items.length, 4)
  assert.equal(items[0].kind, 'approval'); assert.deepEqual(items[0].options.map((o) => o.id), ['ok']); assert.equal(items[0].title, '')
  assert.equal(items[1].kind, 'question'); assert.equal(items[1].questions[0].text, 'Which?'); assert.equal(items[1].questions[0].allowOther, true); assert.equal(items[1].questions[1].allowOther, false); assert.equal(items[1].title, 'Plan')
  assert.equal(items[2].kind, 'unknown', 'an approval without real options cannot be answered here')
  assert.equal(items[3].kind, 'unknown')
  assert.equal(INB.inboxCount(items), 4)
  assert.deepEqual(INB.parseInbox(null), []); assert.deepEqual(INB.parseInbox({ items: 'nope' }), [])
  assert.deepEqual(INB.parseInbox([{ sessionId: 's', requestId: 'r', askedAt: 1, title: 7 }]).map((i) => i.title), [''])
})
await ok('inbox: item key is session+request; removeInboxItem drops exactly the answered one', () => {
  const items = [{ sessionId: 's1', requestId: 'r1' }, { sessionId: 's2', requestId: 'r1' }, { sessionId: 's1', requestId: 'r2' }]
  assert.equal(INB.inboxItemKey(items[0]), 's1:r1')
  assert.deepEqual(INB.removeInboxItem(items, 'r1', 's1').map((i) => i.sessionId + i.requestId), ['s2r1', 's1r2'])
  assert.deepEqual(INB.removeInboxItem(items, 'r1').map((i) => i.sessionId + i.requestId), ['s1r2'])
})
// ── extraction inbox (source monitoring): card helpers + wire parsing ─────────────────────────────────────────────
await ok('extraction: diff rows cap at 12 and report the omitted line count', () => {
  const d = X.diffRows({ added: Array.from({ length: 8 }, (_, i) => 'added-' + i), removed: Array.from({ length: 6 }, (_, i) => 'removed-' + i) })
  assert.equal(d.rows.length, 12); assert.equal(d.omitted, 2)
  assert.equal(d.rows[0].kind, 'removed'); assert.equal(d.rows[0].text, 'removed-0')
  assert.equal(d.rows[6].kind, 'added'); assert.equal(d.rows[11].text, 'added-5')
  const small = X.diffRows({ added: ['a'], removed: [] })
  assert.deepEqual(small.rows, [{ kind: 'added', text: 'a' }]); assert.equal(small.omitted, 0)
  assert.deepEqual(X.diffRows(undefined), { rows: [], omitted: 0 })
})
await ok('extraction: confidence is three honest levels, never a fake percentage', () => {
  assert.equal(X.confidenceTier(0.9), 'high'); assert.equal(X.confidenceTier(0.75), 'high')
  assert.equal(X.confidenceTier(0.6), 'medium'); assert.equal(X.confidenceTier(0.5), 'medium')
  assert.equal(X.confidenceTier(0.49), 'low'); assert.equal(X.confidenceTier(0), 'low')
})
await ok('extraction: dedupe hits under 0.6 stay hidden; the rest are strongest-first', () => {
  const dedupe = { action: 'append', hits: [{ path: 'a', score: 0.4 }, { path: 'b', score: 0.91 }, { path: 'c', score: 0.6 }, { path: 'd', score: 0.75 }] }
  assert.deepEqual(X.visibleDedupeHits(dedupe).map((h) => h.path), ['b', 'd', 'c'])
  assert.deepEqual(X.visibleDedupeHits(undefined), [])
})
await ok('extraction: proposal target says reuse-session vs new-device/agent/cwd', () => {
  const reuse = X.proposalTargetView({ mode: 'reuse', sessionId: 'se_cc1', context: { turns: 12, summary: 'was editing the outline' } })
  assert.deepEqual([reuse.mode, reuse.sessionShort, reuse.contextTurns, reuse.contextSummary], ['reuse', 'se_cc1', 12, 'was editing the outline'])
  const long = X.proposalTargetView({ mode: 'reuse', sessionId: 'se_0123456789abcdef' })
  assert.ok(long.sessionShort.startsWith('…') && long.sessionShort.endsWith('abcdef'), long.sessionShort)
  const fresh = X.proposalTargetView({ mode: 'new', deviceId: 'dv_9f2c', agentId: 'claude', cwd: '/repo', permission: 'write', title: 'Outline' })
  assert.deepEqual([fresh.mode, fresh.deviceId, fresh.agentId, fresh.cwd, fresh.permission, fresh.title], ['new', 'dv_9f2c', 'claude', '/repo', 'write', 'Outline'])
  assert.equal(X.proposalTargetView({ mode: 'new' }).mode, 'new')
})
await ok('extraction: auto acceptance only for a non-empty set of reversible doc writes', () => {
  assert.equal(X.canAutoAccept([{ kind: 'doc_write', detail: 'x' }]), true)
  assert.equal(X.canAutoAccept([{ kind: 'doc_write', detail: '' }]), true)
  assert.equal(X.canAutoAccept([]), false, 'nothing declared is not a promise')
  for (const kind of ['external_send', 'device_tool', 'spend', 'delete']) {
    assert.equal(X.canAutoAccept([{ kind: 'doc_write', detail: '' }, { kind, detail: '' }]), false, kind)
  }
  assert.equal(X.sideEffectTone('external_send'), 'danger'); assert.equal(X.sideEffectTone('spend'), 'danger'); assert.equal(X.sideEffectTone('delete'), 'danger')
  assert.equal(X.sideEffectTone('device_tool'), 'warn'); assert.equal(X.sideEffectTone('doc_write'), 'agent')
})
await ok('extraction: approval preset is inferred from level+rules; custom rules are not mislabeled', () => {
  const p = (defaultLevel, rules = []) => ({ sourceId: 'src_1', defaultLevel, rules })
  assert.equal(X.policyPresetOf(p('approve', [])), 'conservative')
  assert.equal(X.policyPresetOf(p('approve', [{ zone: 'journal', level: 'auto_append', threshold: 0.85, dailyCap: 20 }])), 'daily')
  assert.equal(X.policyPresetOf(p('auto_all', [])), 'hands_off')
  assert.equal(X.policyPresetOf(p('auto_append', [])), undefined)
  assert.equal(X.policyPresetOf(p('off', [])), undefined)
})
await ok('extraction: backend window rows (snake_case) normalize; unidentifiable rows are dropped', () => {
  const parsed = X.parseWindows({ windows: [
    { id: 'win_1', source_id: 'src_1', event_count: 7, state: 'failed', closed_at: 1_700_000_000_000, attempts: 2, last_error: 'E_TIMEOUT', closed_reason: 'idle' },
    { id: 'win_2', sourceId: 'src_1', eventCount: 3, state: 'done', closedAt: 1, attempts: 0 },
    { id: 'broken' }, 'nope', null,
  ] })
  assert.equal(parsed.length, 2)
  assert.deepEqual([parsed[0].sourceId, parsed[0].eventCount, parsed[0].state, parsed[0].attempts, parsed[0].lastError, parsed[0].closedReason], ['src_1', 7, 'failed', 2, 'E_TIMEOUT', 'idle'])
  assert.deepEqual([parsed[1].sourceId, parsed[1].eventCount, parsed[1].state], ['src_1', 3, 'done'])
  assert.deepEqual(X.parseWindows(null), [])
})
await ok('extraction: inbox payload is read through kind guards; malformed rows never reach a card', () => {
  const inbox = X.parseExtractionInbox({
    candidates: [
      { id: 'cand_1', sourceId: 'src_1', kind: 'doc_patch', title: 'T', confidence: 0.8, status: 'pending', createdAt: 1, evidence: [{ sourceId: 'src_1', externalId: 'e1', quote: 'q' }], payload: { target: { path: 'knowledge/a', base_revision: 2, create: false }, patch: { op: 'append', text: '- x' }, why: 'w' } },
      { id: 'cand_bad', sourceId: 'src_1', kind: 'nope', title: 'T', confidence: 0.8, status: 'pending', createdAt: 1 },
    ],
    proposals: [{ id: 'prop_1', title: 'P', goal: 'G', doneWhen: ['d'], target: { mode: 'new', deviceId: 'dv_1', agentId: 'claude' }, message: 'm', sideEffects: [], risk: 'low', contentHash: 'h', status: 'pending', createdAt: 1, updatedAt: 1 }],
    acceptances: [{ id: 'acc_1', proposalId: 'prop_1', status: 'pending', summary: 'done', createdAt: 1 }, { id: 'acc_bad', status: 'pending' }],
  })
  assert.equal(inbox.candidates.length, 1); assert.equal(inbox.proposals.length, 1); assert.equal(inbox.acceptances.length, 1)
  assert.equal(X.extractionPendingCount(inbox), 3)
  assert.deepEqual(X.candidateCardsOf(inbox).map((c) => c.kind), ['doc_patch'])
  const doc = X.docPatchPayloadOf(inbox.candidates[0].payload)
  assert.deepEqual([doc.target.path, doc.target.base_revision, doc.patch.op, doc.patch.text, doc.why], ['knowledge/a', 2, 'append', '- x', 'w'])
  assert.equal(X.todoPayloadOf(inbox.candidates[0].payload), undefined)
  assert.equal(X.docPatchPayloadOf({ target: {} }), undefined)
  assert.deepEqual(X.parseExtractionInbox(null), { candidates: [], proposals: [], acceptances: [], confirmations: [] })
})
await ok('extraction: standalone Super Agent / Project Bot acceptances parse title, context, criteria, links, owner and replies without proposalId', () => {
  const parsed = X.parseAcceptance({
    id: 'acc_direct_1',
    status: 'pending',
    title: '已完成限流改造',
    context: '按 IP 限制登录频率，防止刷接口',
    criteria: ['单 IP 每分钟上限生效', '测试通过'],
    summary: '已合入本地分支，12 条测试全绿',
    projectId: 'prj_alpha',
    projectName: 'Alpha',
    sessionId: 'ses_exec_1',
    sessionTitle: '限流开发',
    docs: [{ path: 'projects/alpha.md', title: 'Alpha 项目' }, 'knowledge/guide'],
    ownerAgentId: 'bot_alpha',
    ownerSessionId: 'ses_bot_alpha',
    ownerName: 'Alpha 管家',
    replies: [{ id: 'rep_1', by: 'user', action: 'reply', text: '改成 60/min', createdAt: 100 }],
    createdAt: 50,
    updatedAt: 100,
  })
  assert.ok(parsed)
  assert.equal(parsed.proposalId, undefined)
  assert.equal(parsed.title, '已完成限流改造')
  assert.deepEqual(parsed.criteria, ['单 IP 每分钟上限生效', '测试通过'])
  assert.deepEqual(parsed.docs, [{ path: 'projects/alpha', title: 'Alpha 项目' }, { path: 'knowledge/guide' }])
  assert.equal(parsed.ownerAgentId, 'bot_alpha')
  assert.equal(parsed.replies?.length, 1)
  assert.equal(X.parseAcceptance({ id: 'acc_empty', status: 'pending' }), undefined)

  // Unified blocker / user-input card + linked todo acceptance parsing
  const blocker = X.parseAcceptance({
    id: 'acc_blk_1',
    cardKind: 'blocker',
    blockerKind: 'credential',
    status: 'pending',
    title: '缺少平台配置',
    context: '阶段一拉取数据时返回 401',
    actionNeeded: '请选择方案或填入环境配置',
    usageHint: '用于完成阶段一脚本拉取',
    options: [
      { id: 'opt_1', label: '使用测试环境', hint: '切换到 staging 端点' },
      { id: 'opt_2', label: '跳过该步骤' },
    ],
    allowCustomInput: true,
    sensitiveInput: true,
    createdAt: 120,
  })
  assert.ok(blocker)
  assert.equal(blocker.cardKind, 'blocker')
  assert.equal(blocker.blockerKind, 'credential')
  assert.equal(blocker.actionNeeded, '请选择方案或填入环境配置')
  assert.equal(blocker.usageHint, '用于完成阶段一脚本拉取')
  assert.equal(blocker.options?.length, 2)
  assert.equal(blocker.options?.[0]?.hint, '切换到 staging 端点')
  assert.equal(blocker.sensitiveInput, true)

  const withTodos = X.parseAcceptance({
    id: 'acc_td_1',
    status: 'accepted',
    title: '完成登录改造',
    summary: '测试通过',
    todos: [{ todoId: 'td_1', docPath: 'projects/alpha', text: '补齐限流改造' }],
    completedTodos: [{ todoId: 'td_1', docPath: 'projects/alpha', changesetId: 'cs_1', completedAt: 140 }],
    createdAt: 130,
  })
  assert.ok(withTodos)
  assert.equal(withTodos.cardKind, 'acceptance')
  assert.deepEqual(withTodos.todos, [{ todoId: 'td_1', docPath: 'projects/alpha', text: '补齐限流改造' }])
  assert.deepEqual(withTodos.completedTodos, [{ todoId: 'td_1', docPath: 'projects/alpha', changesetId: 'cs_1', completedAt: 140 }])
})
await ok('extraction: E_ANALYSIS_UNAVAILABLE messages map to a concrete cause for the source page', () => {
  assert.equal(X.analysisUnavailableReason('source is paused'), 'paused')
  assert.equal(X.analysisUnavailableReason('cloud analysis is off for this source'), 'cloud_off')
  assert.equal(X.analysisUnavailableReason('no model configured (AA_LLM_BASE_URL / AA_LLM_API_KEY)'), 'model')
  assert.equal(X.analysisUnavailableReason('monitor worker is not running'), 'unknown')
  assert.equal(X.analysisUnavailableReason(undefined), 'unknown')
})

// ── chat UI (fix-web-chat): tool args, non-conversation events, titles ──
const STITLE = await load('../src/features/chat/sessionTitle.ts')
const WS = await load('../src/features/chat/workspaces.ts')

await ok('tool args: parsed object, literal `{}` = no args, JSON string and streaming partial are all handled', () => {
  assert.deepEqual(F.toolArgsView({ command: 'ls' }).args, { command: 'ls' })
  assert.equal(F.toolArgsView({}).args, undefined, 'empty object is not an empty tree')
  assert.equal(F.toolArgsView('{}').args, undefined, 'literal "{}" from old logs means no arguments')
  assert.deepEqual(F.toolArgsView('{"path":"a.md"}').args, { path: 'a.md' })
  assert.equal(F.toolArgsView('{"path":"a.m').raw, '{"path":"a.m')
  assert.equal(F.toolArgsView('{"path":"a.m').partial, true)
})
await ok('tool row fields: run uses command/cmd, read uses path/file_path; a partial argument string never becomes the command', () => {
  const run = { k: 'tool', id: 'c1', name: 'Bash', kind: 'run', input: { cmd: 'npm test' }, status: 'done', at: 1, turn: 1 }
  assert.equal(F.toolField(run, 'command', 'cmd'), 'npm test')
  const read = { k: 'tool', id: 'c2', name: 'Read', kind: 'read', input: { file_path: '/x/a.md' }, status: 'done', at: 2, turn: 1 }
  assert.equal(F.toolField(read, 'path', 'file_path'), '/x/a.md')
  const partial = { k: 'tool', id: 'c3', name: 'Bash', kind: 'run', input: '{"command":"ls -l', inputPartial: true, status: 'running', at: 3, turn: 1 }
  assert.equal(F.toolField(partial, 'command', 'cmd'), undefined)
  assert.equal(F.toolHasArgs(partial), false, 'streaming args are shown as text, not as a JSON tree')
})
await ok('fold: tool.update keeps inputPartial so the row can stream arguments', () => {
  const mid = F.foldEvents([{ t: 'tool.start', callId: 'c', name: 'Bash', kind: 'run', at: 1 }, { t: 'tool.update', callId: 'c', input: '{"command":"ls', inputPartial: true, at: 2 }]).nodes.find((x) => x.k === 'tool')
  assert.equal(mid.inputPartial, true)
  const done = F.foldEvents([{ t: 'tool.start', callId: 'c', name: 'Bash', kind: 'run', at: 1 }, { t: 'tool.update', callId: 'c', input: { command: 'ls -l' }, inputPartial: false, at: 3 }]).nodes.find((x) => x.k === 'tool')
  assert.equal(done.inputPartial, false); assert.deepEqual(done.input, { command: 'ls -l' })
})
await ok('non-conversation events render: session.state / input.state(queued,handled) / info.goal; task+link bookkeeping stays quiet', () => {
  const tr = F.foldEvents([
    { t: 'turn.start', turn: 1, at: 1 },
    { t: 'session.state', state: 'queued', at: 2 },
    { t: 'input.state', inputId: 'i1', state: 'queued', at: 3 },
    { t: 'input.state', inputId: 'i1', state: 'handled', at: 4 },
    { t: 'info', goal: { title: 'Ship the fix' }, at: 5 },
    { t: 'task.start', taskId: 'tk', at: 6 }, { t: 'task.end', taskId: 'tk', status: 'completed', at: 7 },
    { t: 'agent.link', parent: 'p', child: 'c', via: 'tool_call', at: 8 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 9 },
  ])
  assert.deepEqual(tr.nodes.filter((x) => x.k === 'unknown'), [], 'all of these kinds are understood')
  assert.equal(tr.nodes.find((x) => x.k === 'session').state, 'queued')
  assert.deepEqual(tr.nodes.filter((x) => x.k === 'input').map((x) => x.state), ['queued', 'handled'])
  assert.equal(tr.nodes.find((x) => x.k === 'info').goal.title, 'Ship the fix')
})
await ok('an unknown event kind gets one grey row instead of being dropped', () => {
  const tr = F.foldEvents([{ t: 'future.kind', name: 'future.kind', at: 1 }, { t: 'turn.start', turn: 1, at: 2 }])
  assert.equal(tr.nodes.filter((x) => x.k === 'unknown').length, 1)
  assert.equal(tr.nodes.find((x) => x.k === 'unknown').name, 'future.kind')
})
await ok('sub-agent lanes keep their own notice/retry instead of dropping them (a child error is visible)', () => {
  const tr = F.foldEvents([
    { t: 'turn.start', turn: 1, at: 1 },
    { t: 'tool.start', callId: 't1', name: 'Task', kind: 'other', input: { description: 'Child work' }, at: 2 },
    { t: 'notice', tone: 'warn', text: 'child warned', at: 3, agentPath: ['t1'] },
    { t: 'retry', attempt: 2, reason: 'rate limited', at: 4, agentPath: ['t1'] },
    { t: 'usage', used: 10, window: 100, at: 5, agentPath: ['t1'] },
    { t: 'turn.end', turn: 1, reason: 'done', at: 6 },
  ])
  const g = tr.nodes.find((x) => x.k === 'agent')
  assert.deepEqual(g.nodes.map((x) => x.k), ['notice', 'retry'])
  assert.equal(g.nodes[0].text, 'child warned')
})
await ok('catalog request path carries the owning device (agent ids are device-local: codex exists on several devices)', () => {
  assert.equal(CAT.catalogPath('codex', 'dev_1'), '/api/v1/agents/codex/catalog?deviceId=dev_1')
  assert.equal(CAT.catalogPath('codex'), '/api/v1/agents/codex/catalog')
  assert.equal(CAT.catalogPath('a/b', 'dev 1'), '/api/v1/agents/a%2Fb/catalog?deviceId=dev%201')
  assert.equal(CAT.wireCatalogAgentId('dev_1:codex'), 'codex')
})
await ok('session titles: "", "…" and the old "New session" share one placeholder; real titles win', () => {
  const t = (k) => (k === 'chat.new.untitled' ? '未命名会话' : k)
  for (const raw of ['', '...', '…', 'New session']) { assert.equal(STITLE.isUntitled(raw), true); assert.equal(STITLE.sessionTitle(raw, t), '未命名会话') }
  assert.equal(STITLE.isUntitled('Fix the flaky test'), false)
  assert.equal(STITLE.sessionTitle('Fix the flaky test', t), 'Fix the flaky test')
})

await ok('turn footer belongs to the FINAL answer: an interim sentence followed by tools is commentary', () => {
  // finished turn: commentary -> tool -> final answer. Only the last text may own tokens/time/actions.
  const done = F.foldEvents([
    { t: 'turn.start', turn: 1, at: 1 },
    { t: 'text.delta', id: 'm1', text: '我会先建一个临时文件，然后读取并修改。', at: 2 },
    { t: 'text.end', id: 'm1', at: 3 },
    { t: 'tool.start', callId: 'c1', name: 'Bash', kind: 'run', input: { command: 'touch /tmp/x' }, at: 4 },
    { t: 'tool.update', callId: 'c1', status: 'done', at: 5 },
    { t: 'text.delta', id: 'm2', text: '文件工具正常，已清理。', at: 6 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 7 },
  ])
  const finals = F.finalAnswerIds(done.nodes, done.turns)
  assert.equal(finals.get(1), 'm2', 'the interim sentence must not own the footer')
  // running turn (no turn.end yet): nothing owns a footer, tokens/time are not facts yet
  const running = F.foldEvents([
    { t: 'turn.start', turn: 1, at: 1 },
    { t: 'text.delta', id: 'm1', text: '我先看看工作区。', at: 2 },
    { t: 'text.end', id: 'm1', at: 3 },
    { t: 'tool.start', callId: 'c1', name: 'Bash', kind: 'run', at: 4 },
  ])
  assert.equal(F.finalAnswerIds(running.nodes, running.turns).size, 0)
  // a finished simple turn still gets its footer
  const simple = F.foldEvents([{ t: 'turn.start', turn: 1, at: 1 }, { t: 'text.delta', id: 'only', text: 'done', at: 2 }, { t: 'turn.end', turn: 1, reason: 'done', at: 3 }])
  assert.equal(F.finalAnswerIds(simple.nodes, simple.turns).get(1), 'only')
  // loaded history (ChatMsg rows, no lifecycle metadata) keeps its last assistant line as the footer
  const history = F.foldEvents(F.chatToEvents([
    { id: 'h1', role: 'agent', text: 'old answer', at: '2026-11-20T00:00:00Z' },
    { id: 'h2', role: 'user', text: 'next', at: '2026-11-20T00:01:00Z' },
    { id: 'h3', role: 'agent', text: 'new answer', at: '2026-11-20T00:02:00Z' },
  ]))
  assert.equal(F.finalAnswerIds(history.nodes, history.turns).get(0), 'h3')
})
// ── live perf (fix-live): one mux + client session cache ──
const CS = await load('../src/lib/api/clientStream.ts')
const SS = await load('../src/features/live/sessionStore.ts')
const mkEvt = (sid, seq, kind = 'notice', body = {}) => ({ sessionId: sid, seq, kind, agentPath: [], receivedAt: seq, ...body })

await ok('mux frames carry their session id (event/meta/queue) so ONE connection can serve every session', () => {
  assert.equal(CS.sessionIdOf({ type: 'event', event: mkEvt('se-a', 1) }), 'se-a')
  assert.equal(CS.sessionIdOf({ type: 'meta', session: { id: 'se-b' } }), 'se-b')
  assert.equal(CS.sessionIdOf({ type: 'queue', queue: { sessionId: 'se-c', revision: 1, items: [] } }), 'se-c')
  assert.equal(CS.sessionIdOf({ type: 'closing', reason: 'slow_consumer' }), undefined)
})
await ok('session cache merge: dedupe by seq, ascending order, stable identity when nothing changed, other sessions ignored', () => {
  const cached = [mkEvt('s1', 1), mkEvt('s1', 3)]
  const merged = SS.mergeSessionEvents(cached, [mkEvt('s1', 2), mkEvt('s1', 3)])
  assert.deepEqual(merged.map((e) => e.seq), [1, 2, 3])
  assert.equal(SS.mergeSessionEvents(cached, []), cached, 'empty batch must keep the cached array identity')
  assert.equal(SS.mergeSessionEvents(cached, [mkEvt('s1', 1)]), cached, 'duplicate seq must be a no-op')
  assert.equal(SS.mergeSessionEvents(cached, [mkEvt('other', 9)]), cached, 'a frame for another session must never leak in')
  assert.deepEqual(SS.mergeSessionEvents([], [mkEvt('s1', 5), mkEvt('s1', 4)]).map((e) => e.seq), [4, 5], 'out-of-order batch sorts')
  assert.deepEqual(SS.mergeSessionEvents([mkEvt('s1', 5)], [mkEvt('s1', 4), mkEvt('s1', 1)]).map((e) => e.seq), [1, 4, 5], 'history prepend merges back')
})
await ok('session cache: pending requests settle on resolved/answered/cancelled events', () => {
  const pending = [{ id: 'r1', kind: 'approval' }, { id: 'r2', kind: 'question' }]
  assert.deepEqual(SS.settledPending(pending, [{ ...mkEvt('s1', 1, 'app_resolved'), requestId: 'r1' }]).map((p) => p.id), ['r2'])
  assert.deepEqual(SS.settledPending(pending, [{ ...mkEvt('s1', 2, 'app_answered'), requestId: 'r2' }]).map((p) => p.id), ['r1'])
  assert.equal(SS.settledPending(pending, []), pending, 'no settled event keeps the array identity')
})
await ok('session cache: LRU caps at STORE_LRU, mounted sessions are pinned, clear(hub) drops only that hub', () => {
  SS.__resetStore()
  const hub = 'h-lru-test'
  for (let i = 0; i < SS.STORE_LRU + 10; i++) SS.storeEnsure(hub, 's' + i)
  assert.ok(SS.storeSize(hub) <= SS.STORE_LRU, 'size ' + SS.storeSize(hub) + ' <= ' + SS.STORE_LRU)
  SS.__resetStore()
  SS.storeEnsure(hub, 's0')
  const off = SS.subscribeSession(hub, 's0', () => {})
  for (let i = 0; i < SS.STORE_LRU + 10; i++) SS.storeEnsure(hub, 'n' + i)
  assert.equal(SS.storeSize(hub), SS.STORE_LRU, 'the cache stays at its cap')
  assert.ok(SS.storeGet(hub, 's0'), 'a session with a mounted view is not evicted')
  off()
  SS.storeEnsure(hub, 'newest')
  assert.ok(SS.storeGet(hub, 'newest'), 'the most recently touched session is kept')
  SS.__resetStore()
  SS.storeEnsure('h-a', 'x'); SS.storeEnsure('h-b', 'y')
  SS.storeClear('h-a')
  assert.equal(SS.storeSize('h-a'), 0); assert.equal(SS.storeSize('h-b'), 1)
  SS.storeClear()
  assert.equal(SS.storeSize(), 0)
})
await ok('session cache: a warm view is ready without a fetch; an unseen session is not', () => {
  SS.__resetStore()
  const hub = 'h-view-test'
  assert.equal(SS.storeView(hub, 'cold'), undefined)
  const entry = SS.storeEnsure(hub, 'cold')
  assert.equal(SS.storeView(hub, 'cold').ready, false, 'never fetched: the view may show a skeleton')
  entry.fetchedAt = Date.now()
  assert.equal(SS.storeView(hub, 'cold').ready, true, 'fetched once: switching back paints from the cache')
  SS.__resetStore()
})

await ok('perf: a warm switch is a local read + one cached fold — no request, well under a frame', async () => {
  const TL = await load('../src/lib/api/timeline.ts')
  const proto = await P.loadProtocol()
  const raw = Array.from({ length: 400 }, (_, i) => mkEvt('perf', i + 1, i % 3 === 0 ? 'user_message' : i % 3 === 1 ? 'text_delta' : 'notice',
    i % 3 === 0 ? { input: 'message ' + i, inputId: 'u' + i, evidence: 'conversation' } : i % 3 === 1 ? { id: 't' + (i >> 1), text: 'chunk ' + i } : { tone: 'info', text: 'note ' + i }))
  const projected = TL.projectAll(proto, raw).events
  SS.__resetStore()
  const entry = SS.storeEnsure('h-perf', 'perf')
  entry.events = raw; entry.web = projected; entry.fetchedAt = Date.now(); entry.lastSeq = 400
  const N = 30
  const t0 = performance.now()
  for (let i = 0; i < N; i++) F.foldEvents(SS.storeView('h-perf', 'perf').events)
  const warm = (performance.now() - t0) / N
  const c0 = performance.now()
  TL.projectAll(proto, raw)
  const coldProjection = performance.now() - c0
  console.log(`   warm switch: ${warm.toFixed(2)} ms (cache read + fold of 400 events, 0 requests)`)
  console.log(`   cold path:   ${coldProjection.toFixed(2)} ms projection after the single snapshot RTT (once per session)`)
  assert.ok(warm < 16, 'a warm switch must fit in one frame (' + warm.toFixed(2) + ' ms)')
  SS.__resetStore()
})

// ── "an agent is waiting on you" notifications (2026-11-22 follow-up) ────────────────────────────────────────────────
await ok('pending notifications: only unseen requests notify once, and the seen map stays bounded', () => {
  const item = (sessionId, requestId, title, action) => ({ sessionId, requestId, kind: 'question', askedAt: 1, agentId: 'dsh', ...(title ? { title } : {}), ...(action ? { action } : {}) })
  const a = item('s1', 'r1', 'Deploy prep', 'Run deploy.sh'), b = item('s2', 'r2', '', 'Choose a folder')
  const now = 10_000_000
  assert.deepEqual(PN.newPendingItems({}, [a, b]).map((i) => i.requestId), ['r1', 'r2'])
  assert.deepEqual(PN.newPendingItems({ 's1:r1': now }, [a, b]).map((i) => i.requestId), ['r2'], 'an announced request is never announced twice')
  assert.deepEqual(PN.newPendingItems({ 's1:r1': now, 's2:r2': now }, [a, b]), [])
  const pruned = PN.pruneSeen({ old: now - 8 * 24 * 3600_000, fresh: now - 5 }, now)
  assert.deepEqual(Object.keys(pruned), ['fresh'], 'entries older than a week are dropped')
  const many = Object.fromEntries(Array.from({ length: 620 }, (_, i) => ['s:' + String(i), now - i]))
  assert.equal(Object.keys(PN.pruneSeen(many, now)).length, 500, 'the seen map is capped')
  const t = (key, params) => key + (params ? JSON.stringify(params) : '')
  const one = PN.notificationFor(t, [a])
  assert.equal(one.title, 'inbox.notify.title')
  assert.ok(one.body.includes('Deploy prep') && one.body.includes('Run deploy.sh'), one.body)
  const two = PN.notificationFor(t, [a, b])
  assert.ok(two.body.includes('"n":2'), two.body)
})

await ok('inbox live item keeps real question options and drops answers for unknown kinds', () => {
  const raw = { items: [
    { sessionId: 's', requestId: 'q1', kind: 'question', askedAt: 5, agentId: 'dsh', title: 'T', questions: [{ id: 'q', text: 'Pick', options: [{ id: 'A', label: 'A' }, { id: 'B', label: 'B' }] }] },
    { sessionId: 's', requestId: 'q2', kind: 'question', askedAt: 6, agentId: 'dsh' },
  ] }
  const parsed = LIB.parseInbox(raw)
  assert.equal(parsed[0].kind, 'question')
  assert.equal(parsed[0].questions[0].options.length, 2)
  assert.equal(parsed[1].kind, 'unknown', 'a question without texts must not become an answerable card')
  assert.equal(LIB.inboxCount(parsed), 2)
})


// ── workspace picker (2026-11-22 workspace round): menu rows + blank-session reuse ─────────────────────────────────
await ok('workspace rows: device default first, recents deduped, folder name + grey parent suffix, one current check', () => {
  const rows = WS.workspaceRows('/Users/alice/dsh', ['/Users/alice/code/api', '/Users/alice/dsh', '/Users/alice/code/api', '/srv/web'], '/Users/alice/code/api')
  assert.deepEqual(rows.map((r) => r.path), ['/Users/alice/dsh', '/Users/alice/code/api', '/srv/web'])
  assert.deepEqual(rows.map((r) => r.name), ['dsh', 'api', 'web'])
  assert.deepEqual(rows.map((r) => r.suffix), ['/Users/alice', '/Users/alice/code', '/srv'])
  assert.deepEqual(rows.map((r) => r.isDefault), [true, false, false])
  assert.deepEqual(rows.map((r) => r.current), [false, true, false], 'exactly the session cwd is checked')
  // no cwd = no explicit workspace, so the device default is the effective (checked) one
  assert.deepEqual(WS.workspaceRows('/Users/alice/dsh', ['/Users/alice/code/api'], undefined).map((r) => r.current), [true, false])
  assert.equal(WS.basenameOf('/Users/alice/code/api/'), 'api')
  assert.equal(WS.basenameOf('C:\\Users\\alice\\code'), 'code', 'Windows separators behave like POSIX ones')
  assert.equal(WS.parentPath('/Users/alice/code'), '/Users/alice')
  assert.equal(WS.parentPath('/x'), '', 'a root has no grey suffix')
})
await ok('draft route helpers: `new~<agent>` round-trips, real routes stay real', () => {
  assert.equal(WS.draftParamOf('dev_x:local-claude'), 'new~dev_x:local-claude')
  assert.equal(WS.draftAgentOf('new~dev_x:local-claude'), 'dev_x:local-claude')
  assert.equal(WS.draftAgentOf('ses_abc123'), undefined, 'a session id is not a draft')
  assert.equal(WS.draftAgentOf('new~'), undefined, 'an empty marker is not a draft')
  assert.equal(WS.draftAgentOf(undefined), undefined)
})

await ok('blank session reuse: only an untouched idle session is entered by + (no duplicate empty sessions)', () => {
  const s = (state, titleSource) => ({ state, titleSource })
  assert.equal(WS.isBlankSession(s('idle', 'default')), true, 'placeholder title = no event ever arrived')
  assert.equal(WS.isBlankSession(s('queued', 'default')), true, 'waiting for an offline device is still blank')
  assert.equal(WS.isBlankSession(s('idle', 'auto')), false, 'the first message already named it')
  assert.equal(WS.isBlankSession(s('idle', 'user')), false)
  assert.equal(WS.isBlankSession({ state: 'idle', titleSource: 'default', queued: 2 }), false, 'queued messages mean work exists')
  assert.equal(WS.isBlankSession({ state: 'idle', titleSource: 'default', pendingCount: 1 }), false, 'a pending approval means work exists')
  for (const state of ['running', 'waiting_user', 'archived']) assert.equal(WS.isBlankSession(s(state, 'default')), false, state)
  const list = [{ id: 'a', agentId: 'dsh', state: 'idle', titleSource: 'default' }, { id: 'b', agentId: 'other', state: 'idle', titleSource: 'default' }]
  assert.equal(WS.findBlankSession(list, 'dsh').id, 'a', 'only the same agent\'s session is reused')
  assert.equal(WS.findBlankSession(list, 'nobody'), undefined)
  // "+" must never "reuse" the session the user is already looking at: that made the button a visible no-op.
  assert.equal(WS.resolveNewSessionTarget(list, 'dsh', 'a'), undefined, 'the blank on screen is not a target; a new session is created')
  assert.equal(WS.resolveNewSessionTarget(list, 'dsh', 'b').id, 'a', 'another session on screen still reuses the blank')
  assert.equal(WS.resolveNewSessionTarget([{ id: 'only', agentId: 'dsh', state: 'idle', titleSource: 'default' }], 'dsh', 'only'), undefined)
  assert.equal(WS.resolveNewSessionTarget(list, 'dsh', undefined).id, 'a')
})

await ok('runtime bookkeeping notices are hidden (old histories no longer show "runtime event: …" rows)', () => {
  const noise = F.foldEvents([
    { t: 'turn.start', turn: 1, at: 1 },
    { t: 'notice', tone: 'info', code: 'E_DSH_UNKNOWN_EVENT', text: 'approval/policy', at: 2 },
    { t: 'notice', tone: 'info', code: 'E_DSH_UNKNOWN_EVENT', text: 'sandbox/mode', at: 3 },
    { t: 'notice', tone: 'info', code: 'E_ACP_UNKNOWN_UPDATE', text: 'config_option_update', at: 4 },
    { t: 'notice', tone: 'warn', code: 'E_ACME', text: 'real warning', at: 5 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 6 },
  ])
  assert.deepEqual(noise.nodes.filter((x) => x.k === 'notice').map((x) => x.text), ['real warning'], 'only real notices render')
  assert.deepEqual([...F.QUIET_RUNTIME_NOTICE_CODES], ['E_DSH_UNKNOWN_EVENT', 'E_ACP_UNKNOWN_UPDATE'])
})
await ok('reused native message ids across turns stay in their own turn (a later answer must not append to an old message)', () => {
  const tr = F.foldEvents([
    { t: 'turn.start', turn: 1, at: 1 },
    { t: 'text.delta', id: 'session-x:3', text: 'first turn answer', at: 2 },
    { t: 'text.end', id: 'session-x:3', at: 3 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 4 },
    { t: 'turn.start', turn: 2, at: 5 },
    { t: 'text.delta', id: 'session-x:3', text: 'second turn answer', at: 6 },
    { t: 'text.end', id: 'session-x:3', at: 7 },
    { t: 'turn.end', turn: 2, reason: 'done', at: 8 },
  ])
  const assistants = tr.nodes.filter((x) => x.k === 'assistant')
  assert.equal(assistants.length, 2, 'reused id must start a new node')
  assert.deepEqual(assistants.map((x) => x.turn), [1, 2])
  assert.equal(assistants[0].text, 'first turn answer')
  assert.equal(assistants[1].text, 'second turn answer')
  assert.notEqual(assistants[0].id, assistants[1].id)
  assert.equal(F.finalAnswerIds(tr.nodes, tr.turns).get(2), assistants[1].id)
})
// ── Bots (contract bot-feature §6): one permanent conversation per Bot, mark only super|server-bot ─────────────────────
await ok('bot kinds: super and server-bot are Bots (single conversation), CLIs and unknown kinds never are', () => {
  assert.equal(BU.isBotKind('super'), true)
  assert.equal(BU.isBotKind('server-bot'), true)
  for (const kind of ['cli', 'device-bot', 'external', '', undefined, null, 'local']) assert.equal(BU.isBotKind(kind), false, String(kind))
  assert.equal(BU.isBot({ kind: 'server-bot' }), true, 'a mapped Bot agent is a Bot')
  assert.equal(BU.isBot({ kind: 'super' }), true)
  assert.equal(BU.isBot({ kind: 'cli' }), false)
  assert.equal(BU.isBot(undefined), false, 'a session whose agent is gone is not a Bot')
  assert.equal(BU.isBot(null), false)
})
await ok('chat session list hides Bot conversations (a Bot has one; it is opened from its agent row)', () => {
  const agents = [{ id: 'd1:chief', kind: 'super' }, { id: 'd1:bot1', kind: 'server-bot' }, { id: 'd1:codex', kind: 'cli' }]
  const sessions = [
    { id: 's-chief', agentId: 'd1:chief' }, { id: 's-bot', agentId: 'd1:bot1' },
    { id: 's-cli-1', agentId: 'd1:codex' }, { id: 's-cli-2', agentId: 'd1:codex' },
    { id: 's-orphan', agentId: 'd9:gone' },
  ]
  const ids = BU.chatListSessions(sessions, agents).map((s) => s.id)
  assert.deepEqual(ids, ['s-cli-1', 's-cli-2', 's-orphan'], 'both Bot conversations drop; the unknown agent is kept, never hidden by guess')
  assert.deepEqual([...BU.botAgentIds(agents)].sort(), ['d1:bot1', 'd1:chief'])
  // No Bot in the list: every session stays (and the result is a copy the caller may sort).
  const copy = BU.chatListSessions(sessions, [{ id: 'd1:codex', kind: 'cli' }])
  assert.deepEqual(copy.map((s) => s.id), sessions.map((s) => s.id))
  assert.notEqual(copy, sessions)
})

const HUB = await load('../src/features/chat/hubEvent.ts')
const INSP = await load('../src/features/inspector/model.ts')
await ok('file preview: read-tool envelope + source line numbers are stripped, path comes from file_path', () => {
  const raw = '<path>/vault/calendar/AGENTS.md</path>\n<type>file</type>\n<content>\n1: ---\n2: type: guide\n3: # 日程规则\n</content>'
  assert.equal(INSP.cleanReadOutput(raw), '---\ntype: guide\n# 日程规则')
  assert.equal(INSP.cleanReadOutput('plain text\nno envelope'), 'plain text\nno envelope')
  // A read call is NOT a presentation: the Files tab only lists explicit `present` deliveries (plus owner opens).
  const read = { t: 'tool.start', callId: 'c1', name: 'read', kind: 'read', input: { file_path: '/vault/calendar/AGENTS.md' }, at: 1 }
  const end = { t: 'tool.update', callId: 'c1', status: 'done', output: raw, at: 2 }
  assert.deepEqual(INSP.presentedFiles([read, end]), [], 'reading while working must not fill the owner\'s Files tab')
  const present = {
    t: 'tool.start', callId: 'p1', name: 'present', kind: 'other',
    input: { files: [{ path: '/vault/calendar/AGENTS.md', description: '日程规则' }, '/vault/AGENTS.md'] }, at: 3,
  }
  const presented = INSP.presentedFiles([present])
  assert.deepEqual(presented.map((x) => x.path), ['/vault/calendar/AGENTS.md', '/vault/AGENTS.md'])
  assert.equal(presented[0].description, '日程规则')
  assert.equal(presented[0].toolId, 'p1')
})
await ok('chat receipts: all doc_written events are suppressed from chat transcript nodes', () => {
  const tr = F.foldEvents([
    { t: 'turn.start', turn: 1, at: 1 },
    { t: 'doc.write', path: 'notes/observer', revision: 2, changesetId: 'cs_o', change: 'update', session: 'agent:dev_1', at: 2 },
    { t: 'doc.write', path: 'notes/vault-scan', revision: 3, changesetId: 'cs_s', change: 'update', session: 'vault-files', at: 3 },
    { t: 'doc.write', path: 'notes/explicit', revision: 4, changesetId: 'cs_e', change: 'update', session: 'tool:doc_write', at: 4 },
  ])
  assert.deepEqual(tr.nodes.filter((n) => n.k === 'doc'), [])
})
await ok('hub-event injections parse into activity items (session, type, payload, model hint)', () => {
  const text = '[Anywhere hub event]\n- turn_done: sessionId=ses_SlCzns3ap2fxcNt2 deviceId=dev_xxxxxxxxxxxxxxxx · Delivery chief-asktest completed (done) · 连通性测试完成\nCheck with agent_digest / agent_list if you need more, then decide what to do. If nothing needs action, say so briefly.'
  const parsed = HUB.parseHubEvent(text)
  assert.equal(parsed.count, 1)
  assert.equal(parsed.items.length, 1)
  assert.equal(parsed.items[0].type, 'turn_done')
  assert.equal(parsed.items[0].sessionId, 'ses_SlCzns3ap2fxcNt2')
  assert.equal(parsed.items[0].deviceId, 'dev_xxxxxxxxxxxxxxxx')
  assert.ok(parsed.items[0].text.includes('连通性测试完成'))
  assert.ok(parsed.hint.includes('agent_digest'), 'the model-facing instruction is kept as a hint, not the title')
  assert.equal(HUB.hubSessionId(parsed), 'ses_SlCzns3ap2fxcNt2')
  // Multiple events in one batch, and ordinary human text is not a hub event.
  const batch = HUB.parseHubEvent('[Anywhere hub events x2]\n- task_done: session=ses_A · first\n- task_failed: session=ses_B · second\nCheck with agent_digest.')
  assert.equal(batch.count, 2); assert.equal(batch.items.length, 2)
  assert.equal(HUB.hubSessionId(batch), 'ses_A')
  assert.equal(HUB.parseHubEvent('hello there'), undefined)
  assert.equal(HUB.parseHubEvent('[Anywhere hub event]\n'), undefined)
})
await ok('a Chief-sent message is a "Chief →" bubble, not a hub activity row; legacy chief kickoff is labelled too', () => {
  const tr = F.foldEvents([
    { t: 'turn.start', turn: 1, at: 1 },
    // The hub delivers a Chief message with origin automation/source chief: it is conversation, not activity.
    { t: 'user', id: 'c1', text: '请测试一下你的问答工具', from: 'chief', origin: { kind: 'automation', source: 'chief' }, at: 2 },
    { t: 'assistant', id: 'a1', text: '好的', streaming: false, at: 3 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 4 },
    // A hub wake batch is still an activity row.
    { t: 'turn.start', turn: 2, at: 5 },
    { t: 'user', id: 'h1', text: '[Anywhere hub event]\n- turn_done: sessionId=ses_A · done', from: 'you', origin: { kind: 'automation', source: 'chief-events' }, at: 6 },
  ])
  assert.deepEqual(tr.nodes.filter((n) => n.k === 'hub').map((n) => n.id), ['h1'])
  const user = tr.nodes.filter((n) => n.k === 'user')
  assert.equal(user.length, 1)
  assert.equal(user[0].from, 'chief', 'a Chief-sent message is labelled as the Chief')
  // Legacy: a chief-started session had no per-message origin, its first user message is the Chief kickoff.
  const legacy = F.foldEvents([
    { t: 'turn.start', turn: 1, at: 1 },
    { t: 'user', id: 'k1', text: 'kickoff', from: 'you', at: 2 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 3 },
    { t: 'turn.start', turn: 2, at: 4 },
    { t: 'user', id: 'k2', text: 'my reply', from: 'you', at: 5 },
  ])
  const marked = F.markChiefKickoff(legacy.nodes, 'chief')
  const markedUsers = marked.filter((n) => n.k === 'user')
  assert.deepEqual(markedUsers.map((n) => n.from), ['chief', 'you'], 'only the kickoff is the Chief, the owner reply is not')
  assert.deepEqual(F.markChiefKickoff(legacy.nodes, 'you').filter((n) => n.k === 'user').map((n) => n.from), ['you', 'you'], 'a user-started session is untouched')
})
await ok('fold: an automation user_message becomes a hub activity row, a human message stays a user bubble', () => {
  const tr = F.foldEvents([
    { t: 'turn.start', turn: 1, at: 1 },
    { t: 'user', id: 'u1', text: '[Anywhere hub event]\n- turn_done: sessionId=ses_A · done\nCheck with agent_digest.', from: 'you', origin: { kind: 'automation', source: 'chief-events' }, at: 2 },
    { t: 'assistant', id: 'a1', text: 'no action needed', streaming: false, at: 3 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 4 },
    { t: 'turn.start', turn: 2, at: 5 },
    { t: 'user', id: 'u2', text: '你好', from: 'you', origin: { kind: 'user' }, at: 6 },
  ])
  const hub = tr.nodes.filter((n) => n.k === 'hub')
  assert.equal(hub.length, 1, 'automation input is not a user bubble')
  assert.equal(hub[0].turn, 1)
  assert.deepEqual(tr.nodes.filter((n) => n.k === 'user').map((n) => n.id), ['u2'], 'only the human message is a user node')
})

// ── inspector (contract inspector-panel §2): file-open targets, lane filtering, subagent list merge ────────────────
await ok('inspector: read-like tool rows become auto-open file targets (input.path / file_path / locations / cat cmd)', () => {
  const at = (i) => 1000 + i
  const events = [
    { t: 'tool.start', callId: 'r1', name: 'Read', kind: 'read', input: JSON.stringify({ file_path: '/repo/src/app.ts' }), at: at(1) },
    { t: 'tool.update', callId: 'r1', status: 'done', output: 'export const app = 1', at: at(2) },
    { t: 'tool.start', callId: 'grep', name: 'Grep', kind: 'search', input: { pattern: 'needle' }, at: at(3) },
    { t: 'tool.start', callId: 'web', name: 'fetch', kind: 'web', input: { url: 'https://example.com/a.ts' }, at: at(4) },
    { t: 'tool.start', callId: 'view', name: 'view_file', kind: 'other', input: { path: 'docs/readme.md' }, at: at(5) },
    { t: 'tool.start', callId: 'edit', name: 'Edit', kind: 'edit', input: { path: 'src/app.ts' }, at: at(6) },
    { t: 'tool.start', callId: 'exec', name: 'shell', kind: 'run', input: { command: 'cat src/cli.ts' }, at: at(7) },
    { t: 'tool.start', callId: 'loc', name: 'Search', kind: 'search', input: {}, locations: [{ path: '/repo/pkg/index.ts', line: 3 }], at: at(8) },
    { t: 'tool.start', callId: 'nofile', name: 'Read', kind: 'read', input: { path: 'no such thing' }, at: at(9) },
  ]
  // Reading/editing during work is not a presentation; only an explicit `present` tool call reaches the panel.
  assert.deepEqual(IM.presentedFiles(events), [], 'no read/edit/grep/shell call is a present')
  const presented = IM.presentedFiles([
    { t: 'tool.start', callId: 'pres', name: 'present', kind: 'other', input: { files: [{ path: '/repo/out/report.pdf', description: '周报' }] }, at: at(10) },
  ])
  assert.deepEqual(presented.map((x) => x.path + '|' + (x.description ?? '')), ['/repo/out/report.pdf|周报'])
  // The owner can still open any path shown inside a tool row (click → user-initiated open).
  const clickable = IM.fileTargets(events)
  assert.deepEqual(clickable.map((x) => x.toolId), ['r1', 'view', 'edit', 'loc'])
  assert.equal(clickable.find((x) => x.toolId === 'loc').path, '/repo/pkg/index.ts')
  assert.equal(clickable.filter((x) => x.toolId === 'r1').length, 1, 'one target per tool/path pair')
  for (const notPath of ['src', 'git status', 'https://example.com/x.ts', '*.ts', '', 'no such thing']) assert.equal(IM.isFileLikePath(notPath), false, notPath)
  for (const path of ['/tmp/a.txt', 'README.md', 'README', 'src/features/x.ts', '.env']) assert.equal(IM.isFileLikePath(path), true, path)
  // Files tab renderer choice: markdown / known grammar / plain text; binary-looking output keeps a note.
  assert.equal(IM.previewKind('docs/readme.md'), 'markdown')
  assert.equal(IM.previewKind('src/app.ts'), 'code')
  assert.equal(IM.previewKind('notes.txt'), 'text')
  assert.equal(IM.previewKind('README'), 'text')
  assert.equal(IM.isBinaryText('plain text'), false)
  assert.equal(IM.isBinaryText('a\u0000b'), true)
})

await ok('inspector: a child lane is exactly agentPath [childId]; its transcript folds that lane alone', () => {
  const events = [
    { t: 'user', id: 'root-u', text: 'root question', at: 1 },
    { t: 'turn.start', turn: 1, at: 2 },
    { t: 'turn.start', turn: 1, at: 3, agentPath: ['child-a'] },
    { t: 'text.delta', id: 'child-text', text: 'child answer', at: 4, agentPath: ['child-a'] },
    { t: 'tool.start', callId: 'child-tool', name: 'Read', kind: 'read', input: 'a.ts', at: 5, agentPath: ['child-a'] },
    { t: 'text.delta', id: 'nested-text', text: 'nested answer', at: 6, agentPath: ['child-a', 'inner'] },
    { t: 'text.delta', id: 'root-text', text: 'root answer', at: 7 },
  ]
  const lane = IM.laneEvents(events, 'child-a')
  assert.deepEqual(lane.map((e) => e.t === 'text.delta' ? e.id : e.t), ['turn.start', 'child-text', 'tool.start'])
  assert.equal(IM.laneEvents(events, 'inner').length, 0, 'nested lanes are not the child detail they pop from')
  assert.equal(IM.laneEvents(events, undefined).length, 0)
  const transcript = IM.laneTranscript(events, 'child-a')
  assert.deepEqual(transcript.nodes.filter((n) => n.k === 'assistant').map((n) => n.text), ['child answer'])
  assert.equal(transcript.nodes.some((n) => n.k === 'agent'), false, 'agentPath is stripped before the quiet fold')
})

await ok('inspector: API subagent list merges with the event fallback (dedupe by id, API name/status win)', () => {
  const derived = [
    { id: 'a', name: 'From events', mode: 'unknown', status: 'failed', depth: 1 },
    { id: 'b', mode: 'one-shot', status: 'inactive', depth: 1 },
    { id: 'c', name: 'Derived only', mode: 'unknown', status: 'running', depth: 2, parentId: 'a' },
  ]
  const api = [
    { id: 'a', name: 'Reviewer', mode: 'continuable', activity: 'running', depth: 1 },
    { id: 'b', label: 'Batch job', mode: 'one-shot', activity: 'inactive', depth: 2 },
  ]
  const merged = IM.mergeSubagents(api, derived)
  assert.deepEqual(merged.map((x) => x.id), ['a', 'b', 'c'], 'API order first, derived-only rows after it')
  assert.equal(new Set(merged.map((x) => x.id)).size, merged.length, 'deduped by id')
  assert.equal(merged[0].name, 'Reviewer', 'API name wins over the event guess')
  assert.equal(merged[0].mode, 'continuable')
  assert.equal(merged[0].status, 'running', 'API activity wins over the derived failed status')
  assert.equal(merged[1].name, 'Batch job', 'label is the name fallback')
  assert.equal(merged[1].status, 'inactive')
  assert.equal(merged[2].name, 'Derived only')
  assert.equal(merged[2].status, 'running')
  assert.equal(merged[2].parentId, 'a')
  assert.deepEqual(IM.mergeSubagents(null, derived).map((x) => x.id), ['a', 'b', 'c'], 'unsupported/failed API keeps the derived list')
  assert.deepEqual(IM.mergeSubagents([], []), [])
})

await ok('inspector: event fallback derives name/status/depth from lanes + task_started/ended (codex/claude read-only)', () => {
  const { tl } = foldOf([
    { kind: 'turn_started', turn: 1 },
    { kind: 'tool_call_started', callId: 'spawn', tool: 'Task', toolKind: 'other', input: JSON.stringify({ description: 'Review diff' }) },
    { kind: 'task_started', taskId: 'tk1', taskType: 'agent', description: 'Review diff', toolCallId: 'spawn', childSessionId: 'thr_2' },
    { kind: 'text_delta', agentPath: ['thr_2'], text: 'reviewing', messageId: 'm1' },
    { kind: 'tool_call_started', agentPath: ['thr_2'], callId: 'sub-inner', tool: 'Task', toolKind: 'other', input: JSON.stringify({ description: 'Deeper' }) },
    { kind: 'text_delta', agentPath: ['thr_2', 'inner'], text: 'inner work', messageId: 'm2' },
  ])
  const entries = IM.deriveSubagents(tl.events)
  assert.equal(entries[0].id, 'thr_2')
  assert.equal(entries[0].name, 'Review diff')
  assert.equal(entries[0].status, 'running')
  assert.equal(entries[0].mode, 'unknown', 'no API: one-shot/continuable cannot be claimed')
  assert.equal(entries[0].hasChildren, true, 'nested lane shows a child')
  assert.equal(entries[0].depth, 1)
  assert.equal(entries[1].id, 'inner')
  assert.equal(entries[1].depth, 2)
  assert.equal(entries[1].parentId, 'thr_2')
  // session_linked without any lane activity still lists the child.
  const linked = IM.deriveSubagents([{ t: 'agent.link', parent: 'p', child: 'only-linked', via: 'tool_call', at: 1 }])
  assert.deepEqual(linked.map((x) => x.id), ['only-linked'])
  assert.equal(linked[0].parentId, 'p')
  // A failed task end turns the row red (the fallback has no activity field from the hub).
  const failed = IM.deriveSubagents([
    { t: 'task.start', taskId: 'tf', childSessionId: 'thr_fail', description: 'Broken child', at: 1 },
    { t: 'task.end', taskId: 'tf', status: 'failed', at: 2 },
  ])
  assert.equal(failed[0].id, 'thr_fail')
  assert.equal(failed[0].status, 'failed')
  // Non-agent tasks (shell / workflow / tool) must NEVER become AgentGroupNodes or inspector subagent rows.
  const shellEvents = [
    { t: 'turn.start', turn: 1, at: 1 },
    { t: 'task.start', taskId: 'sh_1', taskType: 'shell', description: 'npm test', background: true, at: 2 },
    { t: 'task.start', taskId: 'wf_1', taskType: 'workflow', childSessionId: 'wf_child', description: 'CI pipeline', background: true, at: 3 },
    { t: 'task.start', taskId: 'ag_done', taskType: 'agent', description: 'Background agent', background: true, at: 4 },
    { t: 'task.end', taskId: 'ag_done', status: 'completed', at: 5 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 6 },
  ]
  const foldedShell = F.foldEvents(shellEvents)
  assert.equal(foldedShell.nodes.some((x) => x.k === 'agent'), false, 'non-agent tasks must not synthesize AgentGroupNode')
  const derivedShell = IM.deriveSubagents(shellEvents)
  assert.deepEqual(derivedShell.map((x) => [x.id, x.status]), [['ag_done', 'inactive']], 'only genuine agent tasks appear, and completed background tasks settle to inactive')
})

const MON = await load('../src/lib/api/monitor.ts')
const BUI = await load('../src/features/chat/botUi.ts')
await ok('monitor: monitorTone reflects configured/bot.online and isMonitorAgent matches UI-prefixed ids', () => {
  const unconf = MON.parseMonitor({ mode: 'worker', agentId: null, name: '监控员', enabled: true, configured: false, model: 'deepseek-flash', bot: null })
  assert.equal(MON.monitorTone(unconf), 'offline', 'unconfigured worker must show offline, not running')
  const onlineBot = MON.parseMonitor({ mode: 'bot', agentId: 'bot_1', name: '监控员', enabled: true, configured: true, model: 'deepseek-flash', bot: { deviceId: 'dev_1', deviceName: 'Server', online: true, state: 'ready', model: 'deepseek-flash' } })
  assert.equal(MON.monitorTone(onlineBot), 'online')
  const offlineBot = MON.parseMonitor({ mode: 'bot', agentId: 'bot_1', name: '监控员', enabled: true, configured: true, model: 'deepseek-flash', bot: { deviceId: 'dev_1', deviceName: 'Server', online: false, state: 'idle' } })
  assert.equal(MON.monitorTone(offlineBot), 'offline')
  assert.equal(BUI.isMonitorAgent({ id: 'dev_1:bot_1', deviceId: 'dev_1', kind: 'server-bot', name: '信息源Bot' }, 'bot_1'), true)
  assert.equal(BUI.isMonitorAgent({ id: 'dev_1:bot_1', deviceId: 'dev_1', kind: 'server-bot', name: '信息源Bot' }, null), true)
  assert.equal(BUI.isMonitorAgent({ id: 'dev_1:bot_1', deviceId: 'dev_1', kind: 'server-bot', name: '监控员' }, null), true)
  assert.equal(BUI.isMonitorAgent({ id: 'dev_1:bot_2', deviceId: 'dev_1', kind: 'server-bot', name: '研究员' }, 'bot_1'), false)
  assert.equal(BUI.isReporterAgent({ id: 'dev_1:ag_reporter', deviceId: 'dev_1', kind: 'server-bot', name: '简报Bot' }), true)
  assert.equal(BUI.isReporterAgent({ id: 'dev_1:bot_r', deviceId: 'dev_1', kind: 'server-bot', name: '简报Bot' }), true)
  assert.equal(BUI.isReporterAgent({ id: 'dev_1:bot_r', deviceId: 'dev_1', kind: 'server-bot', name: '报告员' }), true)
  assert.equal(BUI.isBuiltinWorkerBot({ id: 'dev_1:bot_r', deviceId: 'dev_1', kind: 'server-bot', name: '简报Bot' }, 'bot_1'), true)
  assert.equal(BUI.isBuiltinWorkerBot({ id: 'dev_1:bot_r', deviceId: 'dev_1', kind: 'server-bot', name: '报告员' }, 'bot_1'), true)
  assert.equal(BUI.isBuiltinWorkerBot({ id: 'dev_1:bot_2', deviceId: 'dev_1', kind: 'server-bot', name: '研究员' }, 'bot_1'), false)
})

// ── approval inbox: extraction items notify once, proposals carry notes / model / effort ──
await ok('extraction notifications: proposals, acceptances and todo candidates are announced once; doc_patch (L3) and task candidates (L4) stay silent', async () => {
  const data = {
    candidates: [
      { id: 'c1', kind: 'todo', status: 'pending', title: '补一条待办', payload: { line: { text: '补一条待办', prio: 'high' } } },
      { id: 'c_doc', kind: 'doc_patch', status: 'pending', title: '静默文档修改' },
      { id: 'c2', kind: 'task', status: 'pending', title: '给 Anywhere 的任务' },
    ],
    proposals: [{ id: 'p1', title: '整理周报' }],
    acceptances: [{ id: 'a1', status: 'pending', summary: '周报已写好' }],
  }
  const fresh = PN.newExtractionItems({}, data)
  assert.deepEqual(fresh.map((x) => x.key), ['ext:prop:p1', 'ext:acc:a1', 'ext:cand:c1'])
  assert.equal(fresh.find((x) => x.key === 'ext:cand:c1')?.urgent, true, 'high-priority todo candidate is flagged urgent')
  assert.deepEqual(PN.newExtractionItems({ 'ext:prop:p1': 1, 'ext:acc:a1': 1, 'ext:cand:c1': 1 }, data), [], 'announced items never repeat')
  const t = (k, p = {}) => `${k}|${JSON.stringify(p)}`
  assert.match(PN.extNotification(t, [fresh[0]]).body, /inbox\.notify\.ext\.body/)
  assert.match(PN.extNotification(t, fresh).body, /inbox\.notify\.ext\.more.*"n":3/)

  // Blocker card gets kind='blocker', and a subsequent agent reply on a seen card emits a fresh 'reply' notice
  const withBlockerAndReply = {
    candidates: [],
    proposals: [],
    acceptances: [
      {
        id: 'a1',
        status: 'pending',
        title: '完成改造',
        ownerName: 'Alpha 管家',
        replies: [
          { id: 'rep_u1', by: 'user', action: 'reply', text: '压测数据呢？', createdAt: 10 },
          { id: 'rep_a1', by: 'agent', action: 'reply', text: '已补充 P99 延迟 18ms', createdAt: 20 },
        ],
      },
      { id: 'b1', status: 'pending', cardKind: 'blocker', title: '需要确认部署环境' },
    ],
  }
  const nextFresh = PN.newExtractionItems({ 'ext:acc:a1': 1 }, withBlockerAndReply)
  assert.deepEqual(nextFresh.map((x) => [x.key, x.kind]), [
    ['ext:acc:a1:rep:rep_a1', 'reply'],
    ['ext:acc:b1', 'blocker'],
  ])
  assert.deepEqual(PN.newExtractionItems({ 'ext:acc:a1': 1, 'ext:acc:a1:rep:rep_a1': 1, 'ext:acc:b1': 1 }, withBlockerAndReply), [])
})

await ok('parseProposal keeps the decision note and the model / effort chosen for the new session', async () => {
  const p = X.parseProposal({ id: 'p1', title: 't', status: 'pending', target: { mode: 'new', agentId: 'claude', deviceId: 'd1', model: 'fast', effort: 'high' }, decisionNote: '先别做', message: 'm', doneWhen: [], sideEffects: [], risk: 'low', createdAt: 1, updatedAt: 1 })
  assert.equal(p.decisionNote, '先别做')
  assert.equal(p.target.model, 'fast'); assert.equal(p.target.effort, 'high')
  const v = X.proposalTargetView(p.target)
  assert.equal(v.model, 'fast'); assert.equal(v.effort, 'high')
  const bare = X.parseProposal({ id: 'p2', title: 't', status: 'pending', target: { mode: 'new' }, message: 'm', doneWhen: [], sideEffects: [], risk: 'low' })
  assert.equal(bare.target.model, undefined, 'no model is invented')
})

await ok('sessionStore.applySnapshot never truncates newer live SSE events or downgrades live meta (reset still clamps authoritatively)', () => {
  SS.__resetStore()
  const hubKey = 'h-snap-race'
  const sid = 's-race'
  const entry = SS.storeEnsure(hubKey, sid)
  const metaIdle = { id: sid, agentId: 'dsh', title: 'Race', state: 'idle', startedBy: 'you', writes: true, queued: 0, lastAt: 100 }
  const metaRunning = { ...metaIdle, state: 'running', lastAt: 200 }
  const e1 = mkEvt(sid, 1, 'user_message', { input: 'first', inputId: 'u1', evidence: 'acknowledged' })
  const e2 = mkEvt(sid, 2, 'turn_started', { turn: 1 })
  const e3 = mkEvt(sid, 3, 'text_delta', { text: 'hello', messageId: 'm1' })

  // Initial snapshot sets baseline at seq 1
  SS.applySnapshot(entry, { session: metaIdle, events: [e1], asOfSeq: 1, hasMoreBefore: false, oldestOrderSeq: 1, pendingRequests: [] })
  assert.equal(entry.events.length, 1)
  assert.equal(entry.fetchedAt > 0, true)

  // Live SSE frames advance the entry to seq 3 + running state while an older snapshot (asOfSeq: 1, state: idle) is in flight
  assert.equal(SS.storeApplyFrame(hubKey, sid, { type: 'meta', session: metaRunning }), true)
  assert.equal(SS.storeApplyFrame(hubKey, sid, { type: 'event', event: e2 }), true)
  assert.equal(SS.storeApplyFrame(hubKey, sid, { type: 'event', event: e3 }), true)
  assert.ok(entry.lastFrameAt > 0, 'storeApplyFrame stamps lastFrameAt for the stall watchdog')
  const eventsRefBefore = entry.events

  // Stale routine snapshot returns behind SSE: must NOT delete seq 2..3 or downgrade running → idle
  SS.applySnapshot(entry, { session: metaIdle, events: [e1], asOfSeq: 1, hasMoreBefore: false, oldestOrderSeq: 1, pendingRequests: [] })
  assert.deepEqual(entry.events.map((e) => e.seq), [1, 2, 3], 'live SSE tail must survive a lagging snapshot')
  assert.equal(entry.events, eventsRefBefore, 'no-op lagging snapshot must preserve array/TNode identity')
  assert.equal(entry.meta?.state, 'running', 'live running meta must not be overwritten by a stale idle snapshot')

  // Authoritative reset snapshot still clamps to asOfSeq
  SS.applySnapshot(entry, { session: metaIdle, events: [e1], asOfSeq: 1, hasMoreBefore: false, oldestOrderSeq: 1, pendingRequests: [] }, { authoritative: true })
  assert.deepEqual(entry.events.map((e) => e.seq), [1], 'authoritative reset snapshot clamps asOfSeq')
  assert.equal(entry.meta?.state, 'idle')

  // Cold entry that received 1 live SSE frame before its first snapshot still includes snapshot history in the window
  const cold = SS.storeEnsure(hubKey, 's-cold-sse')
  SS.storeApplyFrame(hubKey, 's-cold-sse', { type: 'event', event: mkEvt('s-cold-sse', 10, 'text_delta', { text: 'tail', messageId: 'm9' }) })
  SS.applySnapshot(cold, {
    session: { ...metaRunning, id: 's-cold-sse' },
    events: [mkEvt('s-cold-sse', 8, 'user_message', { input: 'hi', inputId: 'u8', evidence: 'acknowledged' }), mkEvt('s-cold-sse', 9, 'turn_started', { turn: 1 })],
    asOfSeq: 9,
    hasMoreBefore: false,
    oldestOrderSeq: 8,
    pendingRequests: [],
  })
  assert.deepEqual(cold.events.map((e) => e.seq), [8, 9, 10], 'cold snapshot merges earlier events into window without discarding live tail')
  assert.equal(cold.carry.length, 0)
  SS.__resetStore()
})

// ── Iteration 1 contracts: task/agent/inbox parity, queue revision guard, failed task candidate retry ──
await ok('mappers: parseTasks + mergeLiveTasks + deriveLiveAgents + mapLiveInbox + capabilities', () => {
  const ag = M.mapAgent({
    id: 'claude', deviceId: 'd1', deviceName: 'Mac', deviceOnline: true, kind: 'cli',
    state: 'ready', engine: { runtime: 'claude', model: 'sonnet' },
    capabilities: { fork: 'native', compact: true, steer: true },
  })
  assert.equal(ag.compact, true)
  assert.equal(ag.steer, true)
  assert.equal(ag.state, 'idle')

  const tasks = M.parseTasks({
    tasks: [
      { id: 'tk_1', title: 'Core task', goal: 'g', state: 'running', agentId: 'claude', deviceId: 'd1', startedAt: '2026-11-28T00:00:00.000Z', doneWhen: ['ok'], sessionIds: ['s_1'] },
      { id: 'bad', title: '', state: 'running' },
      { id: 'bad_state', title: 'x', state: 'bogus' },
    ],
  })
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].agentId, 'd1:claude')

  const sessions = [
    { id: 's_1', agentId: 'd1:claude', title: 'Covered session', state: 'running', startedBy: 'you', writes: true, lastAt: '2026-11-28T00:01:00.000Z' },
    { id: 's_2', agentId: 'd1:claude', title: 'Ad-hoc chat', state: 'waiting_user', startedBy: 'you', writes: false, lastAt: '2026-11-28T00:02:00.000Z', pendingCount: 1 },
  ]
  const merged = M.mergeLiveTasks(tasks, sessions, [ag])
  assert.equal(merged.length, 2, 'covered session s_1 is not duplicated; active ad-hoc session s_2 is merged')
  assert.equal(merged[1].id, 's_2')
  assert.equal(merged[1].state, 'waiting_user')

  const derived = M.deriveLiveAgents([ag], sessions, merged)
  assert.equal(derived[0].state, 'waiting_user')
  assert.equal(derived[0].doing, 'Ad-hoc chat')

  const extData = {
    candidates: [
      { id: 'c1', sourceId: 'src1', kind: 'doc_patch', title: 'Doc update', confidence: 0.9, evidence: [], payload: {}, status: 'pending', createdAt: 1000 },
      { id: 'c2', sourceId: 'src1', kind: 'task', title: 'Failed task', confidence: 0.8, evidence: [], payload: {}, status: 'needs_review', decisionReason: 'timeout', createdAt: 2000 },
      { id: 'c3', sourceId: 'src1', kind: 'task', title: 'Pending task', confidence: 0.8, evidence: [], payload: {}, status: 'pending', createdAt: 3000 },
    ],
    proposals: [
      { id: 'p1', title: 'High risk prop', goal: 'g', doneWhen: [], target: { mode: 'new', deviceId: 'd1', agentId: 'claude' }, message: 'm', sideEffects: [], risk: 'high', contentHash: 'h', status: 'pending', createdAt: 4000, updatedAt: 4000 },
    ],
    acceptances: [
      { id: 'a1', proposalId: 'p0', status: 'pending', summary: 'Check result', createdAt: 5000 },
    ],
  }
  assert.deepEqual(X.failedTaskCandidatesOf(extData).map((c) => c.id), ['c2'])
  assert.equal(X.extractionPendingCount(extData), 5)

  const liveInboxItems = M.mapLiveInbox(
    [{ sessionId: 's_2', agentId: 'claude', deviceId: 'd1', requestId: 'r1', kind: 'approval', action: 'Run bash', askedAt: 6000, title: 'Ad-hoc chat' }],
    extData,
  )
  assert.equal(liveInboxItems.length, 5)
  assert.equal(liveInboxItems[0].id, 'dec:s_2:r1')
  assert.equal(liveInboxItems[0].urgency, 'blocking')
  assert.equal(liveInboxItems.find((i) => i.id === 'prop:p1')?.urgency, 'blocking')
  assert.equal(liveInboxItems.find((i) => i.id === 'cand:c2')?.urgency, 'blocking')
  assert.equal(liveInboxItems.find((i) => i.id === 'cand:c1')?.urgency, 'pending')
  assert.equal(liveInboxItems.find((i) => i.id === 'acc:a1')?.urgency, 'pending')
})

await ok('sessionStore.storeSetQueue drops stale revisions and retryCandidate hits /retry', async () => {
  SS.__resetStore()
  const hk = 'h-queue-rev'
  const sid = 's-queue-rev'
  SS.storeEnsure(hk, sid)
  SS.storeSetQueue(hk, sid, { revision: 3, items: [{ inputId: 'u3', preview: 'third', when: 'now', enqueuedAt: 3 }] })
  assert.equal(SS.storeView(hk, sid)?.queue?.revision, 3)
  SS.storeSetQueue(hk, sid, { revision: 2, items: [{ inputId: 'u2', preview: 'stale', when: 'now', enqueuedAt: 2 }] })
  assert.equal(SS.storeView(hk, sid)?.queue?.revision, 3, 'older revision must be ignored')
  assert.deepEqual(SS.storeView(hk, sid)?.queue?.items.map((x) => x.inputId), ['u3'])
  SS.storeSetQueue(hk, sid, { revision: 4, items: [] })
  assert.equal(SS.storeView(hk, sid)?.queue?.revision, 4)
  SS.__resetStore()
})

// ── Iteration 2 contracts: lastPreview, attachments, web push helpers, deep-link parse ──
await ok('Iteration 2: mapSession preserves lastPreview and web-bridge preserves attachment mediaType/ref', () => {
  const s1 = M.mapSession({
    id: 'se_prev_1', agentId: 'ag_1', title: 'Preview', state: 'idle', startedBy: 'you', writes: true, lastAt: 1_700_000_000_000,
    privacy: 'normal', lastPreview: 'Latest reply from agent',
  })
  assert.equal(s1.privacy, 'normal')
  assert.equal(s1.lastPreview, 'Latest reply from agent')
  const s2 = M.mapSession({ id: 'se_prev_2', agentId: 'ag_1', title: 'None', state: 'idle', startedBy: 'you', writes: false, lastAt: 1_700_000_000_000 })
  assert.equal(s2.lastPreview, undefined)
  const sPriv = M.mapSession({
    id: 'se_prev_priv', agentId: 'ag_1', title: 'Secret', state: 'idle', startedBy: 'you', writes: false, lastAt: 1_700_000_000_000,
    privacy: 'private', lastPreview: 'Should be stripped',
  })
  assert.equal(sPriv.privacy, 'private')
  assert.equal(sPriv.lastPreview, undefined)
  const sSens = M.mapSession({
    id: 'se_prev_sens', agentId: 'ag_1', title: 'Sensitive', state: 'idle', startedBy: 'you', writes: false, lastAt: 1_700_000_000_000,
    privacy: 'sensitive',
  })
  assert.equal(sSens.privacy, 'sensitive')

  // PhoneChatList preview helper must NEVER leak cached sessionStore transcript text when privacy !== 'normal'
  const cachedById = {
    se_prev_1: { meta: { privacy: 'normal' }, transcript: { nodes: [{ k: 'assistant', text: 'Cached normal reply' }] } },
    se_prev_2: { meta: { privacy: 'normal' }, transcript: { nodes: [{ k: 'user', text: '**Cached** `markdown` reply' }] } },
    se_prev_priv: { meta: { privacy: 'private' }, transcript: { nodes: [{ k: 'user', text: 'TOPSECRETSALARY99999' }] } },
    se_prev_sens: { meta: { privacy: 'sensitive' }, transcript: { nodes: [{ k: 'assistant', text: 'CONFIDENTIAL_TOKEN_XYZ' }] } },
    se_prev_cache_priv: { meta: { privacy: 'private' }, transcript: { nodes: [{ k: 'user', text: 'STALE_CACHE_SECRET' }] } },
  }
  const sCachePriv = M.mapSession({ id: 'se_prev_cache_priv', agentId: 'ag_1', title: 'CachePriv', state: 'idle', startedBy: 'you', writes: false, lastAt: 1_700_000_000_000 })
  const pv = SP.computeLivePreviews([s1, s2, sPriv, sSens, sCachePriv], (id) => cachedById[id])
  assert.equal(pv.se_prev_1, 'Latest reply from agent')
  assert.equal(pv.se_prev_2, 'Cached markdown reply')
  assert.equal(pv.se_prev_priv, undefined, 'privacy: private must never fall back to sessionStore')
  assert.equal(pv.se_prev_sens, undefined, 'privacy: sensitive must never fall back to sessionStore')
  assert.equal(pv.se_prev_cache_priv, undefined, 'cached meta.privacy: private must also block fallback')

  const { tr } = foldOf([
    {
      kind: 'user_message',
      input: '',
      inputId: 'u_att',
      evidence: 'conversation',
      attachments: [{ id: 'att_123', name: 'shot.webp', kind: 'image', mediaType: 'image/webp', size: 4200, ref: '/api/v1/attachments/att_123' }],
    },
  ])
  const u = tr.nodes.find((x) => x.k === 'user')
  assert.ok(u && u.attachments?.length === 1)
  assert.equal(u.attachments[0].ref, '/api/v1/attachments/att_123')
  assert.equal(u.attachments[0].mediaType, 'image/webp')
})

await ok('Iteration 2: toWireAttachments strips client fields and uploadAttachment/fetchAttachmentBlobUrl send Bearer auth', async () => {
  const wire = ATT.toWireAttachments([
    { id: 'att_ok', name: 'img.webp', kind: 'image', mediaType: 'image/webp', size: 123, ref: '/api/v1/attachments/att_ok', preview: 'blob:local', status: 'ready', progress: 100 },
    { id: 'at_up', name: 'up.png', kind: 'image', status: 'uploading', progress: 50, preview: 'blob:up' },
    { id: 'at_err', name: 'bad.png', kind: 'image', status: 'error', error: 'fail' },
    { id: 'at_noref', name: 'local.txt', kind: 'file', content: 'abc' },
  ])
  assert.deepEqual(wire, [{ id: 'att_ok', name: 'img.webp', kind: 'image', mediaType: 'image/webp', size: 123, ref: '/api/v1/attachments/att_ok' }])

  const calls = []
  const origFetch = globalThis.fetch
  const origCreateObjUrl = URL.createObjectURL
  const origRevokeObjUrl = URL.revokeObjectURL
  const revoked = []
  let objSeq = 0
  try {
    URL.createObjectURL = () => `blob:mem/${++objSeq}`
    URL.revokeObjectURL = (u) => { revoked.push(u) }
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), headers: init?.headers })
      if (String(url).endsWith('/api/v1/attachments')) {
        return { ok: true, status: 201, text: async () => JSON.stringify({ attachment: { id: 'att_up1', name: 'hello 世界.txt', kind: 'file', mediaType: 'text/plain', size: 5, ref: '/api/v1/attachments/att_up1' } }) }
      }
      return { ok: true, status: 200, blob: async () => new Blob(['hello'], { type: 'text/plain' }) }
    }
    const client = { connection: () => ({ url: 'http://hub.test', token: 'sekret-att' }), urlOf: (p) => 'http://hub.test' + p }
    const up = await ATT.uploadAttachment(new Blob(['hello'], { type: 'text/plain' }), { name: 'hello 世界.txt', kind: 'file', sessionId: 'ses_1', client })
    assert.equal(up.id, 'att_up1')
    assert.equal(calls[0].headers.authorization, 'Bearer sekret-att')
    assert.equal(calls[0].headers['x-attachment-name'], encodeURIComponent('hello 世界.txt'))
    assert.equal(calls[0].headers['x-attachment-kind'], 'file')
    assert.equal(calls[0].headers['x-session-id'], 'ses_1')

    const u1 = await ATT.fetchAttachmentBlobUrl('att_up1', up.ref, client)
    const u2 = await ATT.fetchAttachmentBlobUrl('att_up1', up.ref, client)
    assert.equal(u1, u2, 'cached in LRU')
    assert.ok(!u1.includes('sekret-att'))
    assert.equal(calls.length, 2, 'second fetch hits LRU cache')

    for (let i = 0; i < 105; i++) {
      await ATT.fetchAttachmentBlobUrl(`att_evict_${i}`, `/api/v1/attachments/att_evict_${i}`, client)
    }
    assert.ok(revoked.length >= 5, 'LRU evicts and revokes object URLs beyond 100 entries')
  } finally {
    ATT.clearAttachmentBlobCache()
    globalThis.fetch = origFetch
    URL.createObjectURL = origCreateObjUrl
    URL.revokeObjectURL = origRevokeObjUrl
  }
})

await ok('Iteration 2: extractConnectCodeFromUrl + isWebPushSupported + VAPID key conversion', () => {
  assert.equal(
    JOIN.extractConnectCodeFromUrl('anywhereai://connect?url=https%3A%2F%2Fhub.example.com&code=ABCD-1234'),
    'anywhereai://connect?url=https%3A%2F%2Fhub.example.com&code=ABCD-1234',
  )
  assert.equal(
    JOIN.extractConnectCodeFromUrl('https://app.example.com/?connect=https%3A%2F%2Fhub.example.com%7CABCD-1234#/today'),
    'https://hub.example.com|ABCD-1234',
  )
  assert.equal(
    JOIN.extractConnectCodeFromUrl('https://app.example.com/#/settings/server?connect=ABCD-9999'),
    'ABCD-9999',
  )

  const origWin = globalThis.window
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  try {
    globalThis.window = { aaNative: { platform: 'darwin' }, PushManager: function () {}, Notification: {} }
    Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker: {} }, configurable: true })
    assert.equal(WP.isWebPushSupported(), false, 'disabled in Electron')
    globalThis.window = { Capacitor: { isNativePlatform: () => true }, PushManager: function () {}, Notification: {} }
    assert.equal(WP.isWebPushSupported(), false, 'disabled in Capacitor native')
    globalThis.window = { PushManager: function () {}, Notification: {} }
    assert.equal(WP.isWebPushSupported(), true, 'enabled in browser with SW + PushManager + Notification')
  } finally {
    globalThis.window = origWin
    if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc)
  }

  const raw = new Uint8Array([4, 1, 2, 3, 250, 251, 252, 255])
  const b64 = WP.arrayBufferToBase64Url(raw.buffer)
  const back = WP.urlBase64ToUint8Array(b64)
  assert.deepEqual([...back], [...raw])
})

await ok('Iteration 3: autonomy summary parser & API helpers + confirmation cards + privacy masking', async () => {
  const empty = AUT.parseAutonomySummary(null)
  assert.equal(empty.windowDays, 7)
  assert.equal(empty.calibration.reviewedTotal, 0)
  assert.equal(empty.calibration.approvalRate, null)
  assert.deepEqual(empty.sources, [])
  assert.deepEqual(empty.devices, [])

  const parsed = AUT.parseAutonomySummary({
    windowDays: 7,
    calibration: { reviewedTotal: 4, approvedCount: 3, approvalRate: 75, autoAppliedCount: 2, autoUndoneCount: 1, acceptancesAccepted: 1, acceptancesRejected: 0 },
    sources: [{ sourceId: 'src_1', name: 'Email', kind: 'imap', paused: false, cloudAnalysis: true, policy: { sourceId: 'src_1', defaultLevel: 'approve', rules: [{ zone: 'journal', level: 'auto_append', threshold: 0.85, dailyCap: 15 }], dailyCap: 15 } }],
    devices: [{ deviceId: 'dev_1', name: 'MacBook', platform: 'macos', online: true, chiefTier: 'read', agents: [{ agentId: 'claude', name: 'Claude', kind: 'cli', tier: 'act', inherited: false }] }],
  })
  assert.equal(parsed.calibration.approvalRate, 75)
  assert.equal(parsed.sources[0].policy.dailyCap, 15)
  assert.equal(parsed.devices[0].agents[0].tier, 'act')
  assert.equal(parsed.devices[0].agents[0].inherited, false)

  const reqs = []
  const fakeClient = {
    get: async (path, o) => { reqs.push(['GET', path, o]); return { windowDays: 7, calibration: { reviewedTotal: 0, approvedCount: 0, approvalRate: null, autoAppliedCount: 0, autoUndoneCount: 0, acceptancesAccepted: 0, acceptancesRejected: 0 }, sources: [], devices: [] } },
    request: async (m, path, o) => { reqs.push([m, path, o]); return { policy: { sourceId: 'src_1', defaultLevel: 'auto_all', rules: [] } } },
    put: async (path, body) => { reqs.push(['PUT', path, body]); return { deviceId: 'dev_1', agentId: 'claude', tier: body.tier ?? 'read', inherited: body.tier === null } },
  }
  const sum = await AUT.fetchAutonomySummary(7, fakeClient)
  assert.equal(sum.calibration.approvalRate, null)
  const pol = await AUT.updateSourcePolicy('src_1', { preset: 'hands_off', dailyCap: 30 }, fakeClient)
  assert.equal(pol.dailyCap, 30)
  await AUT.updateDeviceChiefTier('dev_1', 'act', fakeClient)
  const agRes = await AUT.updateAgentDeviceTier('dev_1', 'claude', null, fakeClient)
  assert.equal(agRes.inherited, true)
  assert.equal(reqs[0][0], 'GET')
  assert.equal(reqs[1][1], '/api/v1/sources/src_1/policy')
  assert.equal(reqs[2][1], '/api/v1/devices/dev_1/chief-tier')
  assert.equal(reqs[3][1], '/api/v1/devices/dev_1/agents/claude/chief-tier')

  const inboxWithConf = X.parseExtractionInbox({
    candidates: [],
    proposals: [],
    acceptances: [],
    confirmations: [
      { id: 'sac_1', sessionId: 'se_1', action: 'agent_stop', reason: 'stuck', dropQueue: true, requestedBy: 'chief', status: 'pending', createdAt: 1000, sessionTitle: 'My Session', sessionState: 'running', privacy: 'normal', agentId: 'claude', deviceId: 'dev_1', deviceName: 'Mac' },
      { id: 'sac_2', sessionId: 'se_2', action: 'session_archive', reason: 'done', dropQueue: false, requestedBy: 'chief', status: 'pending', createdAt: 1001, sessionTitle: 'SECRET TITLE', sessionState: 'idle', privacy: 'private', agentId: 'codex', deviceId: 'dev_1' },
      { id: 'sac_bad', sessionId: 'se_3', action: 'invalid' },
    ],
  })
  assert.equal(inboxWithConf.confirmations.length, 2)
  assert.equal(inboxWithConf.confirmations[0].sessionTitle, 'My Session')
  assert.equal(inboxWithConf.confirmations[1].sessionTitle, '', 'non-normal privacy masks sessionTitle')
  assert.equal(X.extractionPendingCount(inboxWithConf), 2)
})

function buildTestZip(entries, opts = {}) {
  const localChunks = []
  const cdChunks = []
  let offset = 0
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const rawBuf = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? '', 'utf8')
    const method = e.method ?? 0
    const flags = e.flags ?? 0x0800
    const compBuf = method === 8 ? deflateRawSync(rawBuf) : rawBuf

    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(flags, 6)
    lh.writeUInt16LE(method, 8)
    lh.writeUInt32LE(compBuf.length, 18)
    lh.writeUInt32LE(rawBuf.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    lh.writeUInt16LE(0, 28)
    localChunks.push(lh, nameBuf, compBuf)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(flags, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(e.compOverride ?? compBuf.length, 20)
    cd.writeUInt32LE(rawBuf.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt32LE(offset, 42)
    cdChunks.push(cd, nameBuf)

    offset += 30 + nameBuf.length + compBuf.length
  }
  const cdBuf = Buffer.concat(cdChunks)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(opts.entryCountOverride ?? entries.length, 8)
  eocd.writeUInt16LE(opts.entryCountOverride ?? entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localChunks, cdBuf, eocd])
}

await ok('Iteration 4: zipReader parses store+deflate zips, filters ignored dirs, finds referenced attachments, and rejects encrypted/zip64/unsupported', async () => {
  const zipBuf = buildTestZip([
    { name: 'MyVault/.obsidian/app.json', data: '{}', method: 0 },
    { name: 'MyVault/.git/HEAD', data: 'ref: refs/heads/main', method: 0 },
    { name: 'MyVault/.trash/old.md', data: '# old', method: 0 },
    { name: 'MyVault/node_modules/x/readme.md', data: '# pkg', method: 0 },
    { name: 'MyVault/.DS_Store', data: 'junk', method: 0 },
    { name: 'MyVault/Projects/Alpha.md', data: '# Alpha 项目\n\n![[diagram.png]]\n', method: 8 },
    { name: 'MyVault/Tasks.base', data: 'filters:\n  and: []\n', method: 0 },
    { name: 'MyVault/assets/diagram.png', data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), method: 8 },
    { name: 'MyVault/assets/unused.pdf', data: '%PDF-1.4', method: 0 },
  ])
  const parsed = await ZIP.readZipVault(new Uint8Array(zipBuf))
  assert.equal(parsed.ignoredCount, 5)
  assert.deepEqual(parsed.textFiles.map((f) => f.path), ['Projects/Alpha.md', 'Tasks.base'])
  assert.ok(parsed.textFiles[0].content.includes('Alpha 项目'))
  assert.deepEqual(parsed.binaryFiles.map((f) => f.path), ['assets/diagram.png', 'assets/unused.pdf'])
  const refs = ZIP.findReferencedAttachments(parsed.textFiles, parsed.binaryFiles)
  assert.deepEqual(refs.map((r) => r.path), ['assets/diagram.png'])

  const encZip = buildTestZip([{ name: 'secret.md', data: 'hi', flags: 0x0801 }])
  await assert.rejects(ZIP.parseZip(new Uint8Array(encZip)), (e) => e instanceof ZIP.ZipError && e.code === 'E_ZIP_ENCRYPTED')

  const zip64 = buildTestZip([{ name: 'big.md', data: 'hi' }], { entryCountOverride: 0xffff })
  await assert.rejects(ZIP.parseZip(new Uint8Array(zip64)), (e) => e instanceof ZIP.ZipError && e.code === 'E_ZIP_ZIP64')

  const badMethod = buildTestZip([{ name: 'bad.md', data: 'hi', method: 9 }])
  await assert.rejects(ZIP.parseZip(new Uint8Array(badMethod)), (e) => e instanceof ZIP.ZipError && e.code === 'E_ZIP_UNSUPPORTED_METHOD')

  await assert.rejects(ZIP.parseZip(new Uint8Array([1, 2, 3])), (e) => e instanceof ZIP.ZipError && e.code === 'E_ZIP_INVALID')
})

await ok('Iteration 4: docBackend hybrid search, safe snippet parsing, Obsidian preview/apply, and W_SHARD_PATH warnings', async () => {
  const segs = DB.parseSnippetSegments('See <b>Alpha</b> and <script>alert(1)</script> here', 'alpha')
  assert.deepEqual(segs, [
    { text: 'See ', hit: false },
    { text: 'Alpha', hit: true },
    { text: ' and <script>alert(1)</script> here', hit: false },
  ])
  const plainSegs = DB.parseSnippetSegments('Hello Alpha world', 'alpha')
  assert.deepEqual(plainSegs, [
    { text: 'Hello ', hit: false },
    { text: 'Alpha', hit: true },
    { text: ' world', hit: false },
  ])

  const calls = []
  const backend = DB.createHttpBackend(mk(async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined })
    if (String(url).includes('/api/v1/docs-search')) {
      return res(200, {
        mode: 'hybrid',
        hits: [{ path: 'projects/alpha', revision: 3, lang: 'en', rank: 0.016, score: 0.92, matchedBy: ['vector', 'fts'], snippet: '<b>Alpha</b> spec' }],
      })
    }
    if (String(url).includes('/api/v1/docs/import/obsidian/preview')) {
      return res(200, {
        ok: true,
        summary: { totalFiles: 2, mappedDocs: 2, calendarDocs: 0, unconvertedBases: 1, collisions: 0, invalidDocs: 1, warningCount: 1 },
        items: [
          { sourcePath: '_private/secret.md', targetPath: 'sealed/secret', mappedType: 'note', zone: 'sealed', action: 'create', warnings: [], issues: [] },
          { sourcePath: 'Daily/2026-11-28.md', targetPath: 'journal/2026-11-28', mappedType: 'daily', zone: 'open', action: 'pending_fix', warnings: [{ code: 'W_SHARD_PATH', message: 'bad shard' }], issues: [{ code: 'E_FM_MISSING', message: 'missing fm' }] },
        ],
        unconvertedBases: [{ sourcePath: 'Tasks.base', reason: 'unsupported filter' }],
      })
    }
    if (String(url).includes('/api/v1/docs/import/obsidian/apply')) {
      return res(200, {
        ok: true,
        changeset_id: 'cs_obs_1',
        imported: [{ sourcePath: '_private/secret.md', targetPath: 'sealed/secret', revision: 1, type: 'note', zone: 'sealed' }],
        skipped: [],
        unconvertedBases: [],
        warnings: [],
      })
    }
    if (String(url).includes('/api/v1/docs/commit')) {
      return res(200, {
        ok: true,
        changeset_id: 'cs_warn_1',
        revisions: [{ path: 'journal/2026-11-28', revision: 1 }],
        warnings: [{
          path: 'journal/2026-11-28',
          warnings: [{
            code: 'W_SHARD_PATH',
            line: 1,
            params: { path: 'journal/2026-11-28', expected: 'journal/2026/11/2026-11-28', kind: 'daily', legacy: 1 },
            expected: 'sharded journal path "journal/2026/11/2026-11-28" (flat path is legacy)',
            fix: 'Move to journal/2026/11/2026-11-28',
          }],
        }],
      })
    }
    return res(404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
  }, { retries: 0 }))

  const searchRes = await backend.search('alpha', { limit: 15 })
  assert.equal(searchRes.mode, 'hybrid')
  assert.equal(searchRes.hits.length, 1)
  assert.deepEqual(searchRes.hits[0].matchedBy, ['vector', 'fts'])
  assert.ok(calls[0].url.includes('/api/v1/docs-search?q=alpha&limit=15'))

  const prevRes = await backend.previewObsidian({
    files: [{ path: '_private/secret.md', content: '# Secret' }],
    options: { lang: 'en', attachmentMap: {} },
    collisionStrategy: 'rename',
  })
  assert.equal(prevRes.items[0].sealed, true)
  assert.equal(prevRes.items[1].action, 'pending_fix')
  assert.equal(prevRes.unconvertedBases.length, 1)

  const appRes = await backend.applyObsidian({
    files: [{ path: '_private/secret.md', content: '# Secret' }],
    options: { lang: 'en', attachmentMap: {} },
    collisionStrategy: 'rename',
  })
  assert.equal(appRes.changesetId, 'cs_obs_1')
  assert.equal(appRes.importedCount, 1)
  assert.equal(appRes.sealedCount, 1)

  const comRes = await backend.commit({ path: 'journal/2026-11-28', body: 'hi', lang: 'en' })
  assert.equal(comRes.ok, true)
  assert.equal(comRes.warnings?.[0]?.path, 'journal/2026-11-28')
  const w0 = comRes.warnings?.[0]?.warnings[0]
  assert.equal(w0?.code, 'W_SHARD_PATH')
  // Verify LiveDoc's params.expected extraction logic against Core's real shardWarningOf payload
  assert.equal(DB.isConcreteTargetPath(w0?.expected, 'journal/2026-11-28'), false)
  const rawExpected = typeof w0?.params?.expected === 'string' ? w0.params.expected : w0?.expected
  assert.equal(DB.isConcreteTargetPath(rawExpected, 'journal/2026-11-28'), true)
  assert.equal(rawExpected?.trim().replace(/^\/+|\/+$/g, ''), 'journal/2026/11/2026-11-28')
})

await ok('Iteration 4: docSync applyCommitWarnings propagates W_SHARD_PATH without unsynced and dismissWarning clears it', async () => {
  const warn = {
    code: 'W_SHARD_PATH',
    line: 1,
    params: { path: 'journal/2026-11-28', expected: 'journal/2026/11/2026-11-28', kind: 'daily', legacy: 1 },
    expected: 'sharded journal path "journal/2026/11/2026-11-28" (flat path is legacy)',
    fix: 'Move to journal/2026/11/2026-11-28',
  }
  const w1 = DS.applyCommitWarnings({}, 'journal/2026-11-28', [{ path: 'journal/2026-11-28', warnings: [warn] }])
  assert.equal(w1['journal/2026-11-28']?.[0]?.code, 'W_SHARD_PATH')
  const w2 = DS.applyCommitWarnings(w1, 'journal/2026-11-28', undefined)
  assert.equal(w2['journal/2026-11-28'], undefined)

  // Also test full async push->settle->dismissWarning in a fresh isolated bundle with aaSecrets
  const origWin = globalThis.window
  const origFetch = globalThis.fetch
  const mem = new Map()
  try {
    mem.set('aa.hub', JSON.stringify({ url: 'http://hub.test', token: 'sekret-tok' }))
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      aaSecrets: { get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v), remove: (k) => mem.delete(k) },
    }
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        ok: true,
        changeset_id: 'cs_ds1',
        revisions: [{ path: 'journal/2026-11-28', revision: 1 }],
        warnings: [{ path: 'journal/2026-11-28', warnings: [warn] }],
      }),
    })
    const out = await build({
      entryPoints: [new URL('../src/features/live/docSync.ts', import.meta.url).pathname],
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'node',
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      banner: { js: '/* fresh-docSync-test */' },
    })
    const DS2 = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
    DS2.docSync.reset()
    let localBody = 'hello'
    DS2.docSync.attach({
      putLocal: (_p, b) => { if (b !== undefined) localBody = b },
      bodyOf: () => localBody,
      lang: () => 'en',
      toast: () => {},
      t: (k) => k,
    })
    DS2.docSync.push('journal/2026-11-28', 'hello')
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(DS2.docSync.state.unsynced, [])
    assert.equal(DS2.docSync.state.issues, null)
    assert.equal(DS2.docSync.state.warnings['journal/2026-11-28']?.[0]?.code, 'W_SHARD_PATH')
    DS2.docSync.dismissWarning('journal/2026-11-28')
    assert.equal(DS2.docSync.state.warnings['journal/2026-11-28'], undefined)
    DS2.docSync.reset()
  } finally {
    globalThis.fetch = origFetch
    globalThis.window = origWin
  }
})

// ── Iteration 5: external calendar sync parsers & resolution contract ──
await ok('Iteration 5: calendarSync parsers handle camelCase/snake_case accounts, conflicts, URL normalization, and provider labels', () => {
  const accounts = CALSYNC.parseCalendarAccountList({
    accounts: [
      {
        id: 'calacc_1',
        provider: 'caldav',
        name: 'iCloud Work',
        url: 'https://caldav.icloud.com/123/calendars/',
        direction: 'bidirectional',
        status: 'connected',
        paused: false,
        poll_interval_sec: 600,
        last_sync_at: 1_700_000_000_000,
        has_credentials: true,
        conflict_count: 1,
        created_at: 1_700_000_000_000,
      },
      { id: 'bad_missing_name' },
    ],
  })
  assert.equal(accounts.length, 1)
  assert.equal(accounts[0].id, 'calacc_1')
  assert.equal(accounts[0].pollIntervalSec, 600)
  assert.equal(accounts[0].hasCredentials, true)
  assert.equal(accounts[0].conflictCount, 1)

  const conflicts = CALSYNC.parseCalendarConflictList({
    conflicts: [
      {
        id: 'calconf_1',
        account_id: 'calacc_1',
        provider: 'feishu',
        account_name: 'Team Feishu',
        event_id: 'ev_abc',
        vault_path: 'calendar/2026-11',
        local_snapshot: { title: 'Local Standup', start: '2026-11-29T10:00:00', end: '2026-11-29T10:30:00', location: 'Room A' },
        remote_snapshot: { title: 'Remote Standup', start: '2026-11-29T11:00:00', end: '2026-11-29T11:30:00' },
        status: 'pending',
        created_at: 1_700_000_100_000,
      },
    ],
  })
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0].accountId, 'calacc_1')
  assert.equal(conflicts[0].docPath, 'calendar/2026-11')
  assert.equal(conflicts[0].local.title, 'Local Standup')
  assert.equal(conflicts[0].remote.title, 'Remote Standup')

  assert.equal(CALSYNC.normalizeCalendarInputUrl('webcal://cal.example.com/a.ics'), 'https://cal.example.com/a.ics')
  assert.equal(CALSYNC.normalizeCalendarInputUrl('webcals://cal.example.com/b.ics'), 'https://cal.example.com/b.ics')
  const tMock = (k) => ({ 'calendar.feishu': 'Feishu', 'calendar.lark': 'Lark', 'calendar.providerShort.ics': 'ICS', 'calendar.providerShort.caldav': 'CalDAV' }[k] ?? k)
  assert.equal(CALSYNC.syncProviderName('ics:calacc_1', tMock), 'ICS')
  assert.equal(CALSYNC.syncProviderName('caldav:calacc_2', tMock), 'CalDAV')
  assert.equal(CALSYNC.syncProviderName('feishu:calacc_3', tMock), 'Feishu')
  assert.equal(CALSYNC.syncProviderName('lark:calacc_4', tMock), 'Lark')
  assert.equal(CALSYNC.syncProviderName('Feishu', tMock), 'Feishu')
})

await ok('Iteration 5: calendarSyncApi.resolveConflict sends keep_local / keep_remote / keep_both', async () => {
  const origWin = globalThis.window
  const origFetch = globalThis.fetch
  const mem = new Map()
  const bodies = []
  try {
    mem.set('aa.hub', JSON.stringify({ url: 'http://hub.test', token: 'sekret-tok' }))
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      aaSecrets: { get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v), remove: (k) => mem.delete(k) },
    }
    globalThis.fetch = async (url, init) => {
      bodies.push({ url: String(url), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : null })
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) }
    }
    const out = await build({
      entryPoints: [new URL('../src/lib/api/calendarSync.ts', import.meta.url).pathname],
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'node',
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      banner: { js: '/* fresh-calendar-sync-test */' },
    })
    const CALSYNC2 = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
    for (const resolution of ['keep_local', 'keep_remote', 'keep_both']) {
      await CALSYNC2.calendarSyncApi.resolveConflict('calconf_1', resolution)
    }
    assert.deepEqual(
      bodies.map((b) => [b.method, b.url, b.body]),
      [
        ['POST', 'http://hub.test/api/v1/calendar-sync/conflicts/calconf_1/resolve', { resolution: 'keep_local' }],
        ['POST', 'http://hub.test/api/v1/calendar-sync/conflicts/calconf_1/resolve', { resolution: 'keep_remote' }],
        ['POST', 'http://hub.test/api/v1/calendar-sync/conflicts/calconf_1/resolve', { resolution: 'keep_both' }],
      ],
    )
  } finally {
    globalThis.fetch = origFetch
    globalThis.window = origWin
  }
})

await ok('Iteration 5: sourcesApi.startOAuth forwards scopes: "calendar" while preserving string sourceId compatibility', async () => {
  const origWin = globalThis.window
  const origFetch = globalThis.fetch
  const mem = new Map()
  const bodies = []
  try {
    mem.set('aa.hub', JSON.stringify({ url: 'http://hub.test', token: 'sekret-tok' }))
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      aaSecrets: { get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v), remove: (k) => mem.delete(k) },
    }
    globalThis.fetch = async (url, init) => {
      bodies.push({ url: String(url), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : null })
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ sessionId: 'oa_1', authorizeUrl: 'https://accounts.feishu.cn/auth', expiresAt: 1 }),
      }
    }
    const out = await build({
      entryPoints: [new URL('../src/lib/api/sources.ts', import.meta.url).pathname],
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'node',
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      banner: { js: '/* fresh-sources-oauth-test */' },
    })
    const SRC = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
    await SRC.sourcesApi.startOAuth('feishu', { scopes: 'calendar' })
    await SRC.sourcesApi.startOAuth('feishu', 'src_1')
    assert.deepEqual(
      bodies.map((b) => [b.method, b.url, b.body]),
      [
        ['POST', 'http://hub.test/api/v1/sources/oauth/feishu/start', { scopes: 'calendar' }],
        ['POST', 'http://hub.test/api/v1/sources/oauth/feishu/start', { sourceId: 'src_1' }],
      ],
    )
  } finally {
    globalThis.fetch = origFetch
    globalThis.window = origWin
  }
})

await ok('Iteration 6: commandModel globalSearch, privacy masking, and IME guard', async () => {
  assert.equal(CMD.isImeComposing({ isComposing: true, keyCode: 13 }), true)
  assert.equal(CMD.isImeComposing({ keyCode: 229 }), true)
  assert.equal(CMD.isImeComposing({ isComposing: false, keyCode: 13 }), false)
  let seenUrl = ''
  const c = mk(async (u) => {
    seenUrl = String(u)
    return res(200, {
      query: '日历',
      docsMode: 'hybrid',
      docs: [],
      sessions: [{ id: 's_p', agentId: 'a1', deviceId: null, title: 'Secret', state: 'idle', privacy: 'private', lastAt: 1, lastPreview: 'LEAK_PW', snippet: 'LEAK_SNIP', matchField: 'preview' }],
      tasks: [],
      todos: [],
      events: [],
      sources: [{ id: 'src_1', name: 'Feishu', kind: 'feishu', provider: 'feishu', state: 'error' }],
    })
  })
  const got = await CMD.globalSearch('日历', { limitPerType: 5 }, c)
  assert.ok(seenUrl.includes('/api/v1/search/global?'))
  assert.equal(got.docsMode, 'hybrid')
  assert.equal(got.sessions[0].lastPreview, undefined)
  assert.equal(got.sessions[0].snippet, undefined)
  const built = CMD.buildCommandItems({
    query: '日历',
    lang: 'zh',
    t: (k) => ({ 'nav.calendar': '日历', 'cmd.goto': '前往 · {page}', 'inbox.extract.confirm.privateTitle': '隐私会话' }[k] ?? k),
    live: true,
    docs: [],
    documentBodies: {},
    sessions: [],
    agents: [],
    todos: [],
    events: [],
    sources: [],
    resolvedTheme: 'light',
    remote: got,
  })
  assert.equal(built.items[0]?.id, 'nav:calendar')
})

await ok('Iteration 6: batchTriage safety gating & batchDecideCandidates endpoint', async () => {
  assert.equal(BT.isBatchEligibleLive({ key: 'conf:sc_1' }), false)
  assert.equal(BT.isBatchEligibleLive({ key: 'dec:se_1:rq_1' }), false)
  assert.equal(BT.isBatchEligibleLive({ key: 'prop:pr_1' }), false)
  assert.equal(BT.isBatchEligibleLive({
    key: 'cand:c1',
    candidate: {
      id: 'c1', sourceId: 's1', kind: 'todo', title: 'T', confidence: 0.9, evidence: [],
      payload: { target: { path: 'inbox/tasks', section: '待办', base_revision: 1 }, line: { text: 'x' }, why: '' },
      status: 'pending', createdAt: 1,
    },
  }), true)
  const parsed = X.parseCandidateBatchResponse({
    ok: true,
    action: 'approve',
    total: 2,
    succeededCount: 1,
    failedCount: 1,
    results: [
      { id: 'c1', ok: true, status: 'applied', kind: 'todo', changesetId: 'cs_1', targetPath: 'inbox/tasks' },
      { id: 'c2', ok: false, status: 'failed', kind: 'doc_patch', error: { code: 'E_CONFLICT', message: 'stale' } },
    ],
  })
  assert.equal(parsed.succeededCount, 1)
  assert.equal(parsed.failedCount, 1)
  assert.deepEqual(BT.collectBatchChangesets(parsed.results), ['cs_1'])
})

await ok('Iteration 6: weeklyDigest parsing & computeSilentSources', async () => {
  const c = mk(async () => res(200, {
    windowDays: 7,
    periodKey: '2026-W48',
    summary: { docsTouched: 4, candidatesApplied: 6, tasksDone: 2, calendarSyncedAccounts: 1 },
    recentHighlights: [{ changesetId: 'cs_w1', session: 'extract', source: 'extract', description: 'Note', paths: ['inbox/tasks'], createdAt: 10, undoable: true }],
    silentSources: [{ entityKind: 'calendar_sync', id: 'cal_1', name: 'Work Cal', provider: 'caldav', kind: 'caldav', reason: 'auth_required', state: 'auth_required', lastActivityAt: null, daysSilent: null, errorCode: 'E_AUTH', errorMessage: '401' }],
    weeklyReviewDoc: { path: 'journal/2026/2026-W48', exists: true, revision: 1, updatedAt: 10 },
    latestReport: null,
  }))
  const wd = await WD.fetchWeeklyDigest({ days: 7 }, c)
  assert.equal(wd.summary.docsTouched, 4)
  assert.equal(WD.computeSilentSources({ live: true, digest: wd })[0]?.entityKind, 'calendar_sync')
})

await ok('sessionStore: findSeqGaps & startsMidTurn detect middle holes and mid-turn tail cuts', () => {
  const sid = 's-gap-pure'
  const mkE = (seq, kind, extra = {}) => ({ sessionId: sid, seq, kind, agentPath: [], receivedAt: 1000 + seq * 10, ...extra })
  assert.deepEqual(SS.findSeqGaps([mkE(1, 'turn_started'), mkE(2, 'turn_ended'), mkE(10, 'turn_started')]), [{ fromExclusive: 2, toExclusive: 10 }])
  assert.deepEqual(SS.findSeqGaps([mkE(1, 'turn_started'), mkE(2, 'turn_ended')]), [])
  assert.equal(SS.startsMidTurn([mkE(10, 'text_delta', { text: '.md 被拒' }), mkE(11, 'turn_ended', { outcome: { kind: 'completed' } })]), true)
  assert.equal(SS.startsMidTurn([mkE(1, 'user_message', { input: 'hi', evidence: 'conversation' }), mkE(2, 'turn_started')]), false)
})

await ok('usage: token-only usage never fabricates used=0, real context grows across turns, catalog preserves contextWindow, and cache upgrades backfilled usage', () => {
  // 1. Token-only usage without `used` leaves tr.usage undefined (never 0)
  const trLegacy = F.foldEvents([
    { t: 'turn.start', turn: 1, at: 1 },
    { t: 'usage', tokens: { input: 1200, output: 300 }, at: 2 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 3 },
  ])
  assert.equal(trLegacy.usage, undefined)

  // 2. Real context usage grows across turns and is not reset by a later token-only usage
  const trGrow = F.foldEvents([
    { t: 'turn.start', turn: 1, at: 1 },
    { t: 'usage', used: 10_000, window: 1_000_000, tokens: { input: 1200, output: 300 }, at: 2 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 3 },
    { t: 'turn.start', turn: 2, at: 4 },
    { t: 'usage', used: 24_500, window: 1_000_000, tokens: { input: 800, output: 400 }, at: 5 },
    { t: 'usage', tokens: { input: 10, output: 20 }, at: 6 },
    { t: 'turn.end', turn: 2, reason: 'done', at: 7 },
  ])
  assert.deepEqual(trGrow.usage, { used: 24_500, window: 1_000_000 })

  // 3. Catalog parses contextWindow
  const cat = CAT.parseCatalog({ agentId: 'chief', models: [{ id: 'deepseek-flash', name: 'DeepSeek', contextWindow: 1_048_576 }], model: 'deepseek-flash', canSwitch: true, source: 'runtime' })
  assert.equal(CAT.modelOf(cat, 'deepseek-flash')?.contextWindow, 1_048_576)

  // 4. mergeSessionEvents upgrades cached pre-backfill usage row with backfilled context.tokens
  const sid = 'ses_usage_upgrade'
  const cached = [{ sessionId: sid, seq: 5, kind: 'usage', agentPath: [], receivedAt: 1000, usage: { tokens: { input: 1200, output: 300, cacheRead: 18_800 } } }]
  const incoming = [{ sessionId: sid, seq: 5, kind: 'usage', agentPath: [], receivedAt: 1000, usage: { context: { tokens: 20_000, contextWindow: null, percent: null }, tokens: { input: 1200, output: 300, cacheRead: 18_800 } } }]
  const merged = SS.mergeSessionEvents(cached, incoming)
  assert.equal(merged[0]?.usage?.context?.tokens, 20_000)
})

await ok('acceptance artifacts: parseAcceptance preserves valid files/links/images and strips unsafe URLs and traversal paths', () => {
  const parsed = X.parseAcceptance({
    id: 'acc_art_1',
    status: 'pending',
    title: '报告与截图待验收',
    files: [
      { deviceId: 'dev_mac', deviceName: 'Mac', path: '/Users/dev/report.md', title: '报告' },
      { deviceId: 'dev_mac', path: '/Users/dev/../etc/passwd' },
      { deviceId: 'dev_mac', path: 'relative/path.md' },
    ],
    links: [
      { url: 'http://localhost:3000/app', title: '本地网站' },
      { url: 'javascript:alert(1)', title: 'bad' },
      { url: 'http://user:pass@localhost:3000', title: 'creds' },
    ],
    images: [
      { deviceId: 'dev_mac', path: '/Users/dev/shot.png', caption: '截图' },
      { attachmentId: 'att_1' },
      { url: 'https://example.com/ok.png' },
      { url: 'javascript:alert(1)' },
    ],
    createdAt: 1_700_000_000_000,
  })
  assert.ok(parsed)
  assert.equal(parsed.files?.length, 1)
  assert.equal(parsed.files?.[0]?.path, '/Users/dev/report.md')
  assert.equal(parsed.links?.length, 1)
  assert.equal(parsed.links?.[0]?.url, 'http://localhost:3000/app')
  assert.equal(parsed.images?.length, 3)
})

console.log(`\n${n} checks passed`)