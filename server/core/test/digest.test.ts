/**
 * Session digest store (super-agent-tools §3, acceptance §11 "摘要簿"): capture from the timeline, privacy, redaction, push dedupe, retrieval incl. Chinese,
 * freshness. Own work. A scripted device (real WebSocket) feeds events; capture runs after commit, so tests wait on `digest.idle()`.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, ev, waitFor, type Env } from './helpers.ts'
import { SummaryWorker, truncateText, headTail, safeSlice } from '../src/digest/summarize.ts'
import { segmentMixed } from '../src/digest/service.ts'
import { TurnFold } from '../src/digest/capture.ts'

let env: Env, dev: TestDevice, devId: string, other: TestDevice, otherId: string, clientToken: string
let src = 0
const n = () => ++src

before(async () => {
  env = await makeEnv()
  const d = await env.pairDevice('dg-dev'); devId = d.deviceId; dev = new TestDevice(env, d.token, 'dg-dev'); await dev.connect()
  const o = await env.pairDevice('dg-other'); otherId = o.deviceId; other = new TestDevice(env, o.token, 'dg-other'); await other.connect()
  clientToken = (await env.pairDevice('dg-cli', 'client', 'read')).token
})
after(async () => { dev.close(); other.close(); await env.close() })

const q1 = async (e: Env, sql: string, args: unknown[]): Promise<any> => (await e.db.query(sql, args)).rows[0]
const digest = () => env.core.chief.digest
const idle = () => digest().idle()
type Draft = Parameters<typeof dev.append>[1][0]
const e = (sid: string, kind: string, extra: Record<string, unknown> = {}, path: string[] = []): Draft => ({ ...ev(sid, kind, n(), extra), agentPath: path } as unknown as Draft)
const rows = async (sid: string): Promise<any[]> => (await env.db.query(`SELECT * FROM session_digest_entry WHERE session_id=$1 ORDER BY turn`, [sid])).rows

async function newSession(extra: Record<string, unknown> = {}, d = dev): Promise<string> {
  const sid = env.store.newId('ses'); await d.upsertSession(sid, extra); return sid
}
/** One complete turn: query, narration + tools, intermediate texts, a final text. */
function turnEvents(sid: string, o: { query?: string; final?: string; texts?: string[]; end?: Record<string, unknown>; tools?: number; turn?: number } = {}): Draft[] {
  const out: Draft[] = [e(sid, 'user_message', { input: o.query ?? 'please fix the bug', evidence: 'acknowledged', origin: { kind: 'user' } }), e(sid, 'turn_started')]
  let i = 0
  for (const t of o.texts ?? ['Let me look at the code', 'Now editing']) {
    out.push(e(sid, 'text_delta', { text: t, messageId: 'm' + String(++i) }))
    out.push(e(sid, 'tool_call_started', { callId: 'c' + String(i), tool: 'Edit', toolKind: 'edit', locations: [{ path: `/work/proj/file${String(i)}.ts` }] }))
    out.push(e(sid, 'tool_call_ended', { callId: 'c' + String(i) }))
  }
  for (let k = 0; k < (o.tools ?? 0); k++) { out.push(e(sid, 'tool_call_started', { callId: 'x' + String(k), tool: 'Bash', toolKind: 'run' })); out.push(e(sid, 'tool_call_ended', { callId: 'x' + String(k) })) }
  if (o.final !== undefined) { out.push(e(sid, 'text_delta', { text: o.final.slice(0, Math.ceil(o.final.length / 2)), messageId: 'fin' })); out.push(e(sid, 'text_delta', { text: o.final.slice(Math.ceil(o.final.length / 2)), messageId: 'fin' })) }
  out.push(e(sid, 'turn_ended', { outcome: { kind: 'completed' }, ...(o.turn !== undefined ? { turn: o.turn } : {}), ...(o.end ?? {}) }))
  return out
}
async function run(sid: string, evs: Draft[]): Promise<void> { await dev.append(sid, evs); await idle() }

test('one entry per turn: query + LAST assistant text only, intermediate narration never stored, tools/files/timestamps captured', async () => {
  const sid = await newSession()
  await run(sid, turnEvents(sid, { query: 'fix the login bug', final: 'Fixed: the token check now runs before redirect.', tools: 3 }))
  const r = await rows(sid)
  assert.equal(r.length, 1)
  assert.equal(r[0].turn, 0)
  assert.equal(r[0].reply_text, 'Fixed: the token check now runs before redirect.')
  assert.ok(!JSON.stringify(r[0]).includes('Let me look'), 'intermediate text not stored')
  assert.ok(!JSON.stringify(r[0]).includes('Now editing'))
  assert.equal(r[0].query_text, 'fix the login bug'); assert.equal(r[0].query_origin, 'you')
  assert.equal(r[0].outcome, 'done'); assert.equal(r[0].source, 'live')
  assert.deepEqual(r[0].tools_used, { Edit: 2, Bash: 3 })
  assert.deepEqual(r[0].files_touched, { paths: ['/work/proj/file1.ts', '/work/proj/file2.ts'], total: 2 })
  assert.ok(r[0].ended_at > 0)
  assert.equal(r[0].reply_len, 'Fixed: the token check now runs before redirect.'.length)
  // second turn -> turn 1; head follows
  await run(sid, turnEvents(sid, { query: 'now add tests', final: 'Added 4 tests.' }))
  const r2 = await rows(sid)
  assert.deepEqual(r2.map((x) => x.turn), [0, 1])
  const h = (await q1(env, `SELECT * FROM session_digest_head WHERE session_id=$1`, [sid]))
  assert.equal(h.turn_count, 2); assert.equal(h.digest_state, 'fresh'); assert.equal(h.agent_id, 'agent-1'); assert.ok(h.last_turn_at > 0); assert.ok(h.last_event_seq > 0)
})

test('text before the last tool call is narration: a turn that ends on a tool call has an empty reply', async () => {
  const sid = await newSession()
  await run(sid, turnEvents(sid, { query: 'do things', texts: ['only narration'], end: { outcome: { kind: 'aborted' } } }))
  const r = (await rows(sid))[0]
  assert.equal(r.reply_text, ''); assert.equal(r.outcome, 'stopped'); assert.match(r.reply_summary, /no text reply; touched 1 file/)
})

test('replayed turn_ended never creates a second row (same source replay, and a differently-sourced replay of the same explicit turn)', async () => {
  const sid = await newSession()
  const evs = turnEvents(sid, { final: 'done once', turn: 0 })
  await run(sid, evs)
  await run(sid, evs)                                                               // identical batch (same sources): store dedups
  assert.equal((await rows(sid)).length, 1)
  await run(sid, [e(sid, 'turn_started'), e(sid, 'text_delta', { text: 'done twice', messageId: 'z' }), e(sid, 'turn_ended', { outcome: { kind: 'completed' }, turn: 0 })])   // new sources, same turn number
  const r = await rows(sid)
  assert.equal(r.length, 1); assert.equal(r[0].reply_text, 'done once', 'the first capture wins')
  assert.ok(digest().stats.duplicates >= 1)
  // a bare turn_ended with nothing in front of it is not a turn
  await run(sid, [e(sid, 'turn_ended', { outcome: { kind: 'completed' } })])
  assert.equal((await rows(sid)).length, 1)
})

test('turn_ended with no content and failed outcome; long reply is capped (head+tail) with reply_len kept and rolling_summary updated', async () => {
  const sid = await newSession()
  const long = 'A'.repeat(3_000) + 'M'.repeat(14_000) + 'Z'.repeat(3_000)
  await run(sid, turnEvents(sid, { final: long }))
  const r = (await rows(sid))[0]
  assert.equal(r.reply_len, 20_000); assert.equal(r.reply_truncated, true)
  assert.ok(r.reply_text.length <= 16_000 && r.reply_text.length > 4_000, 'cap ' + String(r.reply_text.length))
  assert.ok(r.reply_text.startsWith('AAAA')); assert.ok(r.reply_text.endsWith('ZZZZ')); assert.ok(r.reply_text.includes('…'))
  assert.ok(r.reply_summary.length <= 1_000)
  const head = (await env.db.query<{ rolling_summary: string | null }>(`SELECT rolling_summary FROM session_digest_head WHERE session_id=$1`, [sid])).rows[0]
  assert.ok(head?.rolling_summary && head.rolling_summary.length > 0 && head.rolling_summary.length <= 1_500, 'rolling_summary must be computed')
  const sid2 = await newSession()
  await run(sid2, [e(sid2, 'turn_started'), e(sid2, 'turn_ended', { outcome: { kind: 'failed', failure: 'unknown', reason: 'boom' } })])
  assert.equal((await rows(sid2))[0].outcome, 'failed')
})

test('sub-agent events never enter the root digest (text, tools and their turn_ended)', async () => {
  const sid = await newSession()
  const evs = [
    e(sid, 'user_message', { input: 'root query', evidence: 'acknowledged' }), e(sid, 'turn_started'),
    e(sid, 'turn_started', {}, ['sub1']), e(sid, 'text_delta', { text: 'SUB AGENT SECRET TEXT', messageId: 's1' }, ['sub1']),
    e(sid, 'tool_call_started', { callId: 'sc', tool: 'Edit', toolKind: 'edit', locations: [{ path: '/sub/file.ts' }] }, ['sub1']), e(sid, 'turn_ended', { outcome: { kind: 'completed' } }, ['sub1']),
    e(sid, 'text_delta', { text: 'root final answer', messageId: 'r1' }), e(sid, 'turn_ended', { outcome: { kind: 'completed' } }),
  ]
  await run(sid, evs)
  const r = await rows(sid)
  assert.equal(r.length, 1); assert.equal(r[0].reply_text, 'root final answer')
  assert.ok(!JSON.stringify(r[0]).includes('SUB AGENT')); assert.equal(r[0].files_touched, null); assert.equal(r[0].tools_used, null)
  // a sub-agent turn_ended alone does not produce an entry either
  const sid2 = await newSession()
  await run(sid2, [e(sid2, 'turn_started', {}, ['s']), e(sid2, 'text_delta', { text: 'x', messageId: 'q' }, ['s']), e(sid2, 'turn_ended', { outcome: { kind: 'completed' } }, ['s'])])
  assert.equal((await rows(sid2)).length, 0)
})

test('secrets are redacted in query and reply; entry flagged redacted; fts and summaries carry no secret', async () => {
  const sid = await newSession()
  await run(sid, turnEvents(sid, { query: 'use key sk-abcdefghijklmnop1234 to call the api', final: 'Set api_key=hunter2hunter2 and header Authorization: Bearer abcdef1234567890xyz in config. Also ghp_abcdefghijklmnopqrstuvwxyz0123.' }))
  const r = (await rows(sid))[0]
  const all = JSON.stringify(r)
  for (const s of ['sk-abcdefghijklmnop1234', 'hunter2hunter2', 'abcdef1234567890xyz', 'ghp_abcdefghijklmnopqrstuvwxyz0123']) assert.ok(!all.includes(s), 'leaked ' + s)
  assert.equal(r.redacted, true); assert.ok(r.reply_text.includes('[redacted]'))
})

test('privacy: private and sensitive sessions keep metadata only (no query/reply text, no summaries, no paths, nothing searchable)', async () => {
  for (const privacy of ['private', 'sensitive']) {
    const sid = await newSession({ privacy })
    await run(sid, turnEvents(sid, { query: 'confidential-' + privacy + ' project plan', final: 'the secret plan ' + privacy + ' is X' }))
    const r = (await rows(sid))[0]
    assert.equal(r.outcome, 'done'); assert.ok(r.tools_used); assert.ok(r.ended_at)
    assert.equal(r.query_text, null); assert.equal(r.query_summary, null); assert.equal(r.reply_text, ''); assert.equal(r.reply_summary, null); assert.equal(r.files_touched, null); assert.equal(r.fts_tokens, '')
    const api = await env.http('GET', `/api/v1/sessions/${sid}/digest`)
    assert.equal(api.status, 200); assert.equal(api.body.private, privacy === 'private')
    if (privacy === 'private') assert.deepEqual(api.body.entries, [])
    const s = await env.http('GET', `/api/v1/digest?q=${encodeURIComponent('confidential-' + privacy)}`)
    assert.equal(s.body.items.length, 0)
    const hd = await env.http('GET', `/api/v1/digest?session=${sid}&detail=full`)
    assert.equal(hd.body.items[0].head.rollingSummary, null); assert.equal(hd.body.items[0].head.freshness.live, null)
  }
})

test('a session turned private afterwards loses the text it had', async () => {
  const sid = await newSession()
  await run(sid, turnEvents(sid, { query: 'later-private topic', final: 'will be wiped' }))
  assert.equal((await rows(sid))[0].reply_text, 'will be wiped')
  await dev.upsertSession(sid, { privacy: 'private' }); await idle()
  const r = (await rows(sid))[0]
  assert.equal(r.reply_text, ''); assert.equal(r.query_text, null)
})

test('core.digest.push: accepted, deduped by (session, turn), sanitised, own sessions only, head merged', async () => {
  const sid = await newSession()
  const entry = (turn: number, extra: Record<string, unknown> = {}) => ({ sessionId: sid, turn, queryText: 'q' + String(turn) + ' token=abcdef123456789', replyText: 'reply ' + String(turn), replyLen: 8, replyTruncated: false, outcome: 'done', endedAt: 1_700_000_000_000 + turn, toolsUsed: { Bash: 1 }, ...extra })
  const r1 = await dev.rpc('core.digest.push', { head: { sessionId: sid, agentId: 'agent-1', privacy: 'normal', turnCount: 2, lastEventSeq: 40, digestState: 'fresh', rollingSummary: 'worked on login', topics: ['login', 'auth'] }, entries: [entry(0), entry(1)] })
  assert.equal(r1.accepted, 2)
  const hd = (await q1(env, `SELECT * FROM session_digest_head WHERE session_id=$1`, [sid]))
  assert.equal(hd.digest_state, 'fresh'); assert.equal(hd.rolling_summary, 'worked on login'); assert.deepEqual(hd.topics, ['login', 'auth']); assert.ok(hd.last_event_seq >= 40)
  const r2 = await dev.rpc('core.digest.push', { entries: [entry(1, { replyText: 'CHANGED' }), entry(2)] })
  assert.equal(r2.accepted, 1, 'turn 1 is a duplicate')
  const r = await rows(sid)
  assert.deepEqual(r.map((x) => x.turn), [0, 1, 2]); assert.equal(r[1].reply_text, 'reply 1', 'first write wins'); assert.ok(r.every((x) => x.source === 'push'))
  assert.ok(!r[0].query_text.includes('abcdef123456789')); assert.equal(r[0].redacted, true)
  assert.equal((await q1(env, `SELECT digest_state FROM session_digest_head WHERE session_id=$1`, [sid])).digest_state, 'degraded', 'a head-less push is a back-fill')
  // not your session => not found, nothing written
  await assert.rejects(other.rpc('core.digest.push', { entries: [entry(9)] }), (x: { code?: string }) => x.code === 'E_SESSION_NOT_FOUND')
  assert.equal((await rows(sid)).length, 3)
  // pushed entries without a head flip the head to degraded (back-fill), a later pull/fresh head fixes it
  const sid2 = await newSession()
  await dev.rpc('core.digest.push', { entries: [{ ...entry(0), sessionId: sid2 }] })
  assert.equal((await q1(env, `SELECT digest_state FROM session_digest_head WHERE session_id=$1`, [sid2])).digest_state, 'degraded')
  // privacy on push is decided by the hub's session row, not the device's claim
  const sp = await newSession({ privacy: 'private' })
  await dev.rpc('core.digest.push', { head: { sessionId: sp, agentId: 'agent-1', privacy: 'normal', turnCount: 1, lastEventSeq: 1, digestState: 'fresh' }, entries: [{ ...entry(0), sessionId: sp }] })
  assert.equal((await rows(sp))[0].reply_text, '')
})

test('digest_pull back-fill: degraded while pulling, entries ordered and complete, fresh at the end', async () => {
  const sid = await newSession()
  const pages = [
    { entries: [0, 1].map((t) => ({ sessionId: sid, turn: t, replyText: 'pulled ' + String(t), replyLen: 8, replyTruncated: false, outcome: 'done', endedAt: 1000 + t })), throughSeq: 10, hasMore: true },
    { entries: [2].map((t) => ({ sessionId: sid, turn: t, replyText: 'pulled ' + String(t), replyLen: 8, replyTruncated: false, outcome: 'done', endedAt: 1000 + t })), throughSeq: 20, hasMore: false },
  ]
  const seen: number[] = []; let states: string[] = []
  dev.handlers.set('node.session.digest_pull', async (p: { sinceSeq: number }) => {
    seen.push(p.sinceSeq)
    states.push((await q1(env, `SELECT digest_state FROM session_digest_head WHERE session_id=$1`, [sid])).digest_state)
    return pages[seen.length - 1]
  })
  const got = await digest().pullFromDevice(sid)
  assert.equal(got, 3); assert.deepEqual(seen, [0, 10]); assert.deepEqual(states, ['degraded', 'degraded'])
  assert.deepEqual((await rows(sid)).map((x) => x.turn), [0, 1, 2])
  assert.equal((await q1(env, `SELECT digest_state FROM session_digest_head WHERE session_id=$1`, [sid])).digest_state, 'fresh')
  dev.handlers.delete('node.session.digest_pull')
})

test('retrieval: filters (session/agent/cwd prefix/task/since), session endpoint paging, forget', async () => {
  const a = await newSession({ cwd: '/work/alpha/api', taskId: 'tk_a' }); await run(a, turnEvents(a, { final: 'alpha api done' }))
  const b = await newSession({ cwd: '/work/beta', taskId: 'tk_b' }); await run(b, turnEvents(b, { final: 'beta done' }))
  const byCwd = await env.http('GET', `/api/v1/digest?cwd=${encodeURIComponent('/work/alpha')}`)
  assert.deepEqual(byCwd.body.items.map((i: any) => i.head.sessionId), [a])
  assert.equal(byCwd.body.items[0].entries[0].replySummary, 'alpha api done')
  assert.deepEqual((await env.http('GET', '/api/v1/digest?task=tk_b')).body.items.map((i: any) => i.head.sessionId), [b])
  assert.ok((await env.http('GET', '/api/v1/digest?agent=agent-1&limit=50')).body.items.length >= 2)
  assert.equal((await env.http('GET', '/api/v1/digest?agent=nope')).body.items.length, 0)
  assert.equal((await env.http('GET', `/api/v1/digest?session=${a}&since=${String(Date.now() + 100_000)}`)).body.items.length, 0)
  const head = await env.http('GET', `/api/v1/digest?session=${a}&detail=head`)
  assert.deepEqual(head.body.items[0].entries, []); assert.equal(head.body.items[0].head.turnCount, 1)
  const full = await env.http('GET', `/api/v1/digest?session=${a}&detail=full`)
  assert.equal(full.body.items[0].entries[0].replyText, 'alpha api done')
  assert.equal((await env.http('GET', '/api/v1/digest?limit=0')).status, 400)
  // paging in the per-session view
  const c = await newSession()
  for (let i = 0; i < 4; i++) await run(c, turnEvents(c, { final: 'r' + String(i) }))
  const p1 = await env.http('GET', `/api/v1/sessions/${c}/digest?limit=2`)
  assert.deepEqual(p1.body.entries.map((x: any) => x.turn), [3, 2]); assert.equal(p1.body.nextBeforeTurn, 2)
  const p2 = await env.http('GET', `/api/v1/sessions/${c}/digest?limit=2&beforeTurn=2`)
  assert.deepEqual(p2.body.entries.map((x: any) => x.turn), [1, 0]); assert.equal(p2.body.nextBeforeTurn, null)
  assert.equal((await env.http('GET', '/api/v1/sessions/nope/digest')).status, 404)
  assert.equal((await env.http('GET', `/api/v1/sessions/${c}/digest`, { token: null })).status, 401)
  assert.equal((await env.http('GET', `/api/v1/sessions/${c}/digest`, { token: clientToken })).status, 200)
  // forget needs write scope and removes entries + head
  assert.equal((await env.http('DELETE', `/api/v1/sessions/${c}/digest`, { token: clientToken })).status, 403)
  const del = await env.http('DELETE', `/api/v1/sessions/${c}/digest`)
  assert.equal(del.body.entries, 4); assert.equal((await rows(c)).length, 0)
})

test('full-text search: English, Chinese words (>=3 chars and 2-char), substring fallback, snippets, ranking', async () => {
  const zh = await newSession({ cwd: '/work/zh' })
  await run(zh, turnEvents(zh, { query: '请继续做交叉实验的数据分析', final: '已完成交叉实验，B 组结果比对照组提高了 2.1 个百分点，需要进一步复核显著性检验。' }))
  const en = await newSession({ cwd: '/work/en' })
  await run(en, turnEvents(en, { query: 'refactor the payment module', final: 'Refactored the payment module and removed the legacy gateway adapter.' }))
  const find = async (q: string) => (await env.http('GET', `/api/v1/digest?q=${encodeURIComponent(q)}`)).body
  const e1 = await find('gateway adapter'); assert.deepEqual(e1.items.map((i: any) => i.head.sessionId), [en]); assert.match(e1.items[0].entries[0].snippet, /gateway/i)
  for (const q of ['交叉实验', '显著性检验', '实验', '百分点', '对照组']) {
    const r = await find(q)
    assert.deepEqual(r.items.map((i: any) => i.head.sessionId), [zh], 'query ' + q + ' mode=' + String(r.mode))
    assert.equal(r.items[0].entries[0].turn, 0)
  }
  const fb = await find('验的数据')                                 // a fragment no segmenter produces -> substring fallback, still found
  assert.deepEqual(fb.items.map((i: any) => i.head.sessionId), [zh]); assert.equal(fb.mode, 'substring')
  assert.equal((await find('no-such-needle-xyz')).items.length, 0)
  assert.deepEqual((await env.http('GET', `/api/v1/digest?q=${encodeURIComponent('实验')}&cwd=${encodeURIComponent('/work/en')}`)).body.items, [], 'filters apply to search')
})

test('freshness: stale while a turn runs (live query + age), degraded when the summariser fails or the device is offline too long', async () => {
  const sid = await newSession()
  await run(sid, turnEvents(sid, { final: 'first done' }))
  await run(sid, [e(sid, 'user_message', { input: 'second long running question', evidence: 'acknowledged' }), e(sid, 'turn_started')])
  const live = (await env.http('GET', `/api/v1/digest?session=${sid}`)).body.items[0].head
  assert.equal(live.freshness.state, 'stale'); assert.equal(live.freshness.reason, 'turn_running'); assert.equal(live.freshness.live.query, 'second long running question'); assert.ok(live.freshness.live.sinceMs >= 0)
  assert.equal(live.digestState, 'fresh')
  await run(sid, [e(sid, 'text_delta', { text: 'second done', messageId: 'q2' }), e(sid, 'turn_ended', { outcome: { kind: 'completed' } })])
  const done = (await env.http('GET', `/api/v1/digest?session=${sid}`)).body.items[0].head
  assert.equal(done.freshness.state, 'fresh'); assert.equal(done.freshness.live, null); assert.ok(done.freshness.asOf > 0)
  // offline longer than the threshold => degraded (device_offline); fresh again when it is back
  dev.close(); await waitFor(() => !env.hub.isOnline(devId))
  const mod = env.hub as unknown as { offlineSince: Map<string, number> }
  mod.offlineSince.set(devId, Date.now() - 11 * 60_000)
  const off = (await env.http('GET', `/api/v1/digest?session=${sid}`)).body
  assert.equal(off.items[0].head.freshness.state, 'degraded'); assert.equal(off.items[0].head.freshness.reason, 'device_offline'); assert.deepEqual(off.stale, [sid])
  mod.offlineSince.set(devId, Date.now() - 60_000)
  assert.equal((await env.http('GET', `/api/v1/digest?session=${sid}`)).body.items[0].head.freshness.state, 'fresh', 'a short outage is not degraded')
  await dev.connect(); await waitFor(() => env.hub.isOnline(devId))
})

test('summariser: long text goes through the pluggable summariser; failure / timeout / empty output => truncation + degraded, entry still written; no network involved', async () => {
  const w = new SummaryWorker({ summarize: (t, m) => 'S:' + t.slice(0, 5) }, 50)
  assert.deepEqual(await w.run('short text', 300), { text: 'short text', degraded: false }, 'short text is never summarised')
  assert.deepEqual(await w.run('x'.repeat(400), 300), { text: 'S:xxxxx', degraded: false })
  for (const bad of [{ summarize: () => { throw new Error('llm down') } }, { summarize: () => new Promise<string>(() => undefined) }, { summarize: () => '  ' }]) {
    const r = await new SummaryWorker(bad, 30).run('y'.repeat(400), 300)
    assert.equal(r.degraded, true); assert.equal(r.text.length, 300); assert.ok(r.text.endsWith('…'))
  }
  const env2 = await makeEnv({}, { summarizer: { summarize: () => { throw new Error('llm down') } } })
  try {
    const d = await env2.pairDevice('sum-dev'); const dv = new TestDevice(env2, d.token, 'sum-dev'); await dv.connect()
    const sid = env2.store.newId('ses'); await dv.upsertSession(sid)
    const t0 = Date.now()
    await dv.append(sid, turnEvents(sid, { query: 'q'.repeat(500), final: 'long reply. '.repeat(100) }))
    await env2.core.chief.digest.idle()
    const r = (await q1(env2, `SELECT * FROM session_digest_entry WHERE session_id=$1`, [sid]))
    assert.ok(r, 'entry written despite the failing summariser'); assert.ok(r.reply_summary.length <= 1_000 && r.reply_summary.endsWith('…')); assert.ok(r.query_summary.length <= 400)
    assert.equal((await q1(env2, `SELECT digest_state FROM session_digest_head WHERE session_id=$1`, [sid])).digest_state, 'degraded')
    assert.ok(Date.now() - t0 < 5_000)
    dv.close()
  } finally { await env2.close() }
})

test('text helpers: surrogate-safe slicing, head/tail cap, mixed-language segmentation keeps English words whole', () => {
  assert.equal(safeSlice('a😀b', 0, 2), 'a')
  const tt = truncateText('a😀bcdef', 3); assert.ok(!/[\ud800-\udbff]$/.test(tt.slice(0, -1)), 'no lone high surrogate before the ellipsis'); assert.ok(tt.endsWith('…'))
  const ht = headTail('A'.repeat(100) + 'Z'.repeat(100), 51, 0.2); assert.equal(ht.truncated, true); assert.ok(ht.text.length <= 51); assert.ok(ht.text.startsWith('AAA') && ht.text.endsWith('ZZZ'))
  const seg = segmentMixed((t) => t.split('').join(' '), 'Payment module 交叉实验 gateway')
  assert.deepEqual(seg.split(' ').filter((x) => /^[a-z]/.test(x)), ['payment', 'module', 'gateway'])
  assert.ok(seg.includes('交') && seg.includes('验'))
})

test('TurnFold unit: commentary-phase text loses to a final-phase block; the last non-narration block wins; message events are blocks', () => {
  const f = new TurnFold()
  const E = (seq: number, kind: string, payload: Record<string, unknown> = {}) => f.feed({ seq, kind, payload, agentPath: [], receivedAt: seq * 10 })
  E(1, 'turn_started'); E(2, 'text_delta', { text: 'final answer', messageId: 'a', phase: 'final_answer' }); E(3, 'text_delta', { text: 'late commentary', messageId: 'b', phase: 'commentary' })
  E(4, 'turn_ended', { outcome: { kind: 'completed' } })
  assert.equal(f.result()?.reply?.text, 'final answer')
  const g = new TurnFold()
  g.feed({ seq: 1, kind: 'user_message', payload: { input: 'hello', evidence: 'acknowledged' }, agentPath: [], receivedAt: 1 })
  g.feed({ seq: 2, kind: 'message', payload: { id: 'm1', role: 'agent', text: 'complete message' }, agentPath: [], receivedAt: 2 })
  g.feed({ seq: 3, kind: 'turn_ended', payload: { outcome: { kind: 'completed' } }, agentPath: [], receivedAt: 3 })
  assert.equal(g.result()?.reply?.text, 'complete message'); assert.equal(g.result()?.queryText, 'hello')
  assert.equal(new TurnFold().result(), undefined, 'no turn_ended => no result')
})

test('device digest cursor stays independent of timeline seq and survives service reconstruction', async () => {
  const sid = await newSession()
  await run(sid, turnEvents(sid, { final: 'online final' }))
  const headBefore = await q1(env, 'SELECT last_event_seq FROM session_digest_head WHERE session_id=$1', [sid])
  assert.ok(headBefore.last_event_seq > 3)
  const seen: number[] = []
  dev.handlers.set('node.session.digest_pull', (p: { sessionId: string; sinceSeq: number }) => {
    seen.push(p.sinceSeq)
    return { entries: p.sinceSeq === 0 ? [{ sessionId: sid, turn: 1, queryText: 'offline', replyText: 'offline final', replyLen: 13, replyTruncated: false, outcome: 'done' }] : [], throughSeq: 3, hasMore: false }
  })
  try {
    assert.equal(await digest().pullFromDevice(sid), 1)
    assert.equal(await digest().pullFromDevice(sid), 0)
    assert.deepEqual(seen, [0, 3])
    const h = await q1(env, 'SELECT device_digest_seq,last_event_seq FROM session_digest_head WHERE session_id=$1', [sid])
    assert.equal(h.device_digest_seq, 3); assert.equal(h.last_event_seq, headBefore.last_event_seq)
    assert.deepEqual((await rows(sid)).map(r => r.turn), [0, 1])
    const { DigestService } = await import('../src/digest/service.ts')
    const fresh = new DigestService({ db: env.db, log: env.hub.log, store: env.store, callDevice: (id, p) => env.hub.callDevice(id, 'node.session.digest_pull', p) })
    assert.equal(await fresh.pullFromDevice(sid), 0)
    assert.equal(seen.at(-1), 3)
  } finally { dev.handlers.delete('node.session.digest_pull') }
})

test('reconnect automatically pulls offline ledger entries without timeline changes', async () => {
  const sid = await newSession()
  const before = (await env.store.require(sid)).last_seq
  let calls = 0
  dev.handlers.set('node.session.digest_pull', (p: { sessionId: string; sinceSeq: number }) => {
    if (p.sessionId !== sid) return { entries: [], throughSeq: p.sinceSeq, hasMore: false }
    calls++
    return { entries: p.sinceSeq === 0 ? [{ sessionId: sid, turn: 0, replyText: 'offline-only', replyLen: 12, replyTruncated: false, outcome: 'done' }] : [], throughSeq: 42, hasMore: false }
  })
  try {
    dev.close(); await waitFor(() => !env.hub.isOnline(devId)); await dev.connect()
    await waitFor(async () => (await rows(sid)).length === 1)
    assert.ok(calls > 0)
    assert.equal((await env.store.require(sid)).last_seq, before)
    assert.equal((await rows(sid))[0].reply_text, 'offline-only')
  } finally { dev.handlers.delete('node.session.digest_pull') }
})

test('worker sessions are excluded from DigestService and DailyDigest, while DailyDigest injects active projects and dedupe instructions', async () => {
  const { DailyDigest } = await import('../src/digest/daily.ts')
  const { commit } = await import('../src/docs/commit.ts')

  const normalSid = await newSession({ title: '正常开发会话' })
  // Create a monitor worker session (worker=true) with a completed turn
  const workerSid = 'ses_worker_digest_test'
  const now = Date.now()
  await env.db.query(
    `INSERT INTO sessions(id,agent_id,device_id,title,state,started_by,privacy,kind,worker,created_at,last_at)
     VALUES($1,'ag_monitor',$2,'监控窗口 abcd1234','idle','chief','normal','normal',true,$3,$3)`,
    [workerSid, devId, now],
  )
  await dev.append(workerSid, turnEvents(workerSid, { query: '信息源窗口噪声', texts: [], final: '已调用 window_skip' }).map((x) => ({ ...x, receivedAt: now })))
  await dev.append(normalSid, turnEvents(normalSid, { query: '推进 Apollo 项目的飞书同步', texts: [], final: '完成了飞书群消息拉取与增量游标' }).map((x) => ({ ...x, receivedAt: now })))
  await env.core.chief.idle()

  // DigestService must not capture worker sessions or include them in general query()
  assert.equal((await rows(workerSid)).length, 0, 'worker session turns must not be captured into session_digest_entry')
  const general = await env.core.chief.digest.query({ limit: 50, detail: 'entries' })
  assert.ok(general.items.some((i) => i.head.sessionId === normalSid))
  assert.ok(!general.items.some((i) => i.head.sessionId === workerSid))

  // Seed an active project doc so DailyDigest includes it for project-progress syncing
  const seeded = await commit({
    session: 'ui', lang: 'zh', source: 'human', description: 'seed project',
    writes: [{
      path: 'projects/apollo', base_revision: 0,
      body: '---\ntype: project\ncreated: 2026-11-20\nstatus: active\nsummary: 实时信息流同步引擎\n---\n# Apollo\n\n## 目标\n完成多端同步。\n\n## 下一步\n打通飞书群拉取。\n\n## 待办\n- [ ] 补齐飞书增量游标\n\n## 近期日志\n- 2026-11-20：启动项目。\n',
    }],
  }, { db: env.db, log: env.hub.log })
  assert.equal(seeded.ok, true, JSON.stringify(seeded))

  const dd = new DailyDigest(env.db, env.hub.log, () => now)
  await dd.update({ enabled: true, localTime: '00:00', timezone: 'Asia/Shanghai' })
  const run = await dd.prepareRun()
  assert.ok(run && run.prompt)
  assert.match(run.prompt, /正常开发会话/)
  assert.match(run.prompt, /飞书群消息拉取与增量游标/)
  assert.doesNotMatch(run.prompt, /监控窗口 abcd1234/, 'worker sessions must never appear in daily digest prompt')
  assert.match(run.prompt, /同步更新项目文档/)
  assert.match(run.prompt, /严格防重复/)
  assert.match(run.prompt, /projects\/apollo/)
})
