// Self-check for lib/api/* (client error mapping + retry rules, SSE stream cursor/backoff/snapshot_required, protocol→UI mappers, timeline fold). No network.
// Run: node scripts/live-api.mjs. Bundles the TS in memory with esbuild; nothing is written to disk.
import { build } from 'esbuild'
import assert from 'node:assert/strict'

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
await ok('timeline: sub-agent events are projected by the protocol but kept out of the root timeline', () => {
  const tl = new T.Timeline(proto)
  tl.push({ ...base, seq: 1, kind: 'turn_started', turn: 1 }); tl.push({ ...base, agentPath: ['sub'], seq: 2, kind: 'text_delta', text: 'inner', messageId: 'z' })
  assert.ok(F.foldEvents(tl.events).nodes.every((x) => x.k !== 'assistant')); assert.equal(tl.lastSeq, 2)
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
await ok('safeCopyPath: journal paths go into inbox; normal paths get a sibling -local-copy', () => {
  assert.ok(DS.safeCopyPath('journal/2026/11/2026-11-18').startsWith('inbox/'), 'journal → inbox: ' + DS.safeCopyPath('journal/2026/11/2026-11-18'))
  assert.ok(DS.safeCopyPath('ledger/2026/expenses').startsWith('inbox/'), 'ledger → inbox: ' + DS.safeCopyPath('ledger/2026/expenses'))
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
console.log(`\n${n} checks passed`)
