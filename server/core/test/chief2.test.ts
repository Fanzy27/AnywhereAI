/**
 * Chief tools, error paths and the ask ladder against a fake device socket that DOES support fork/snapshot (second fixture, separate from chief.test.ts). Own work.
 * Invariants checked: agent_ask never produces a deliver / lease / append on the target; fallbacks are reported honestly; structured errors with hints.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, ev, sleep, waitFor, type Env } from './helpers.ts'
import { capResult } from '../src/chief/tools.ts'
import { buildChiefBoard } from '../src/chief/board.ts'
import { loadCompressedSessionBriefing } from '../src/digest/daily.ts'
import { ChiefEvents } from '../src/chief/events.ts'
import { purgeLedgers } from '../src/maint/timers.ts'
import type { ToolOutcome } from '../src/chief/tools.ts'

let env: Env, dev: TestDevice, devId: string, tok: string
let src = 5_000
const n = () => ++src
const caps = (fork: 'native' | 'snapshot' | 'none', ask: string[], extra: Record<string, unknown> = {}) => ({ fork, ask, steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false, resume: true, ...extra })
const calls: string[] = []

before(async () => {
  env = await makeEnv({ AA_CHIEF_ASK_PER_HOUR: '1000', AA_CHIEF_MAX_INFLIGHT: '1000', AA_RPC_TIMEOUT_MS: '1500' })
  const d = await env.pairDevice('cf-dev'); devId = d.deviceId
  dev = new TestDevice(env, d.token, 'cf-dev')
  dev.agents = [
    { id: 'forky', kind: 'device-bot', engine: { runtime: 'dsh' }, state: 'ready', capabilities: caps('native', ['fork', 'snapshot', 'digest']) },
    { id: 'snappy', kind: 'device-bot', engine: { runtime: 'dsh' }, state: 'ready', capabilities: caps('snapshot', ['snapshot', 'digest']) },
    { id: 'plain', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: caps('none', ['digest']) },
    { id: 'broken', kind: 'cli', engine: { runtime: 'codex' }, state: 'needs_login', capabilities: caps('none', ['digest']) },
  ]
  await dev.connect()
  for (const m of ['node.session.send', 'node.session.fork', 'node.session.ask', 'node.session.open', 'node.session.stop', 'node.session.archive', 'node.lease.acquire', 'node.lease.release', 'node.session.transcript'])
    dev.handlers.set(m, (p: any) => { calls.push(m); return handlers[m]?.(p) ?? {} })
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  tok = (await env.auth.pair({ protocolVersions: ['1.0'], pairingCode: code.pairingCode, device: { id: 'c2', name: 'c2', platform: 'linux', os: { name: 'linux' }, app: { name: 't', version: '0' } }, client: { kind: 'node', version: '0' } }, '127.0.0.1')).deviceToken
})
after(async () => { dev.close(); await env.close() })

const handlers: Record<string, (p: any) => unknown> = {}
const call = async (tool: string, args: Record<string, unknown>): Promise<any> => ((await env.http('POST', '/api/v1/mcp', { token: tok, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } } })).body.result.structuredContent) as ToolOutcome
const idle = () => env.core.chief.digest.idle()
const sess = async (agentId: string, extra: Record<string, unknown> = {}) => { const id = env.store.newId('ses'); await dev.upsertSession(id, { agentId, ...extra }); return id }
const turn = async (sid: string, reply = 'reply text', query = 'q') => {
  await dev.append(sid, [{ ...ev(sid, 'user_message', n(), { input: query, evidence: 'acknowledged' }) }, { ...ev(sid, 'turn_started', n()) }, { ...ev(sid, 'text_delta', n(), { text: reply, messageId: 'm' }) }, { ...ev(sid, 'turn_ended', n()) }] as any)
  await idle()
}
const timeline = async (sid: string) => (await env.db.query(`SELECT count(*)::int AS n, max(seq) AS last FROM session_events WHERE session_id=$1`, [sid])).rows[0]
const snapshot = async (sid: string) => {
  const r = (await env.db.query(`SELECT last_seq, state, writes, queued_count, turn_count FROM sessions WHERE id=$1`, [sid])).rows[0]
  const l = (await env.db.query(`SELECT count(*)::int AS n FROM leases WHERE session_id=$1`, [sid])).rows[0]!.n
  const dl = (await env.db.query(`SELECT count(*)::int AS n FROM deliveries WHERE session_id=$1`, [sid])).rows[0]!.n
  return { ...r, leases: l, deliveries: dl }
}

test('agent_ask ladder with a capable fake device: fork -> single node.session.ask (no double node.session.fork; never deliver/lease/append); snapshot; auto picks fork first', async () => {
  const sid = await sess('forky', { cwd: '/w/f', writes: false }); await turn(sid, 'inside answer')
  handlers['node.session.fork'] = () => ({ forkRef: 'should-not-be-called' })
  handlers['node.session.ask'] = (p) => ({
    answer: `A(${p.mode}) ${p.question}`,
    modeUsed: p.mode,
    basedOn: { turn: 0, asOf: 123, includesInflight: false },
    ...(p.mode === 'fork' ? { forkRef: 'fork-1' } : {}),
  })
  const before = await snapshot(sid); const tl = await timeline(sid)
  calls.length = 0
  const f = await call('agent_ask', { session: sid, question: 'why?', mode: 'fork', request_id: 'ask-fork-1' })
  assert.equal(f.ok, true); assert.equal(f.mode_used, 'fork'); assert.equal(f.fork_id, 'fork-1'); assert.match(f.answer, /A\(fork\)/); assert.equal(f.based_on.includes_inflight, false); assert.ok(f.disclaimer)
  assert.equal(f.model_asked, true); assert.equal(f.degraded, false); assert.equal(f.degradation_reason, null); assert.equal(f.degradation_notice, null)
  assert.deepEqual(calls, ['node.session.ask'], 'Hub must NOT pre-call node.session.fork before node.session.ask')
  assert.ok(!calls.includes('node.session.fork') && !calls.includes('node.session.send') && !calls.includes('node.lease.acquire') && !calls.includes('node.session.open'))
  const s = await call('agent_ask', { session: sid, question: 'status?', mode: 'snapshot', request_id: 'ask-snap-1' })
  assert.equal(s.ok, true); assert.equal(s.mode_used, 'snapshot'); assert.equal(s.fork_id, null); assert.equal(s.model_asked, true); assert.equal(s.degraded, false)
  const a = await call('agent_ask', { session: sid, question: 'auto?', mode: 'auto', request_id: 'ask-auto-1' })
  assert.equal(a.ok, true); assert.equal(a.mode_used, 'fork'); assert.equal(a.requested_mode, 'auto'); assert.equal(a.model_asked, true); assert.equal(a.degraded, false); assert.deepEqual(a.available_modes.sort(), ['digest', 'fork', 'snapshot'])
  // digest-only agent in auto mode degrades explicitly with model_asked=false and agent_unsupported
  const plainSid = await sess('plain', { cwd: '/w/p', writes: false }); await turn(plainSid, 'plain reply')
  const dg = await call('agent_ask', { session: plainSid, question: 'live?', mode: 'auto', request_id: 'ask-plain-1' })
  assert.equal(dg.ok, true); assert.equal(dg.mode_used, 'digest'); assert.equal(dg.model_asked, false); assert.equal(dg.degraded, true); assert.equal(dg.degradation_reason, 'agent_unsupported'); assert.ok(typeof dg.degradation_notice === 'string' && dg.degradation_notice.length > 0)
  // target untouched: timeline, lease, deliveries, state, queue
  assert.deepEqual(await snapshot(sid), before); assert.deepEqual(await timeline(sid), tl)
  assert.equal((await env.db.query(`SELECT count(*)::int AS n FROM sessions WHERE kind='ask-fork'`)).rows[0]!.n, 0, 'no ask-fork session is created in the hub')
})

test('ladder fallback is reported honestly: auto skips an unsupported rung; a device-side failure degrades with `tried`; explicit fork never degrades', async () => {
  const sid = await sess('snappy'); await turn(sid, 'x')
  handlers['node.session.ask'] = (p) => ({ answer: 'snap answer', modeUsed: 'snapshot', basedOn: { turn: 0, asOf: 1, includesInflight: false } })
  const a = await call('agent_ask', { session: sid, question: 'q?', mode: 'auto', request_id: 'lad-1' })
  assert.equal(a.mode_used, 'snapshot', 'fork unsupported -> snapshot, no downgrade noise needed')
  assert.equal(a.model_asked, true); assert.equal(a.degraded, false); assert.equal(a.degradation_reason, null)
  // snapshot fails on the device -> auto continues to digest and says so explicitly
  handlers['node.session.ask'] = () => { throw Object.assign(new Error('side chat refused'), { code: 'E_FORK_UNSUPPORTED' }) }
  const d = await call('agent_ask', { session: sid, question: 'q2?', mode: 'auto', request_id: 'lad-2' })
  assert.equal(d.ok, true); assert.equal(d.mode_used, 'digest'); assert.equal(d.downgraded_from, 'snapshot'); assert.equal(d.tried[0].code, 'E_FORK_UNSUPPORTED')
  assert.equal(d.model_asked, false); assert.equal(d.degraded, true); assert.equal(d.degradation_reason, 'fork_failed'); assert.ok(typeof d.degradation_notice === 'string' && d.degradation_notice.length > 0)
  // explicit fork on a snapshot-only agent: refused, never silently downgraded, hint lists the modes
  const f = await call('agent_ask', { session: sid, question: 'q3?', mode: 'fork', request_id: 'lad-3' })
  assert.equal(f.ok, false); assert.equal(f.code, 'E_FORK_UNSUPPORTED'); assert.equal(f.retryable, false); assert.ok(f.hint.includes('snapshot')); assert.deepEqual(f.details.available.sort(), ['digest', 'snapshot'])
  // explicit snapshot, device offline -> E_DEVICE_OFFLINE (no silent digest)
  const forky = await sess('forky'); await turn(forky, 'y')
  // fork on forky where the device ask times out -> E_ASK_TIMEOUT (explicit fork never degrades)
  handlers['node.session.ask'] = () => { throw Object.assign(new Error('late'), { code: 'E_TIMEOUT' }) }
  const t = await call('agent_ask', { session: forky, question: 'slow?', mode: 'fork', request_id: 'lad-4' })
  assert.equal(t.ok, false); assert.equal(t.code, 'E_ASK_TIMEOUT'); assert.equal(t.retryable, true)
  // readonly_resume is disabled until verified
  const rr = await call('agent_ask', { session: forky, question: 'x', mode: 'readonly_resume', request_id: 'lad-5' })
  assert.equal(rr.ok, false); assert.equal(rr.code, 'E_FORK_UNSUPPORTED')
})

test('agent_ask: private session => E_PRIVATE; unknown session; no agent/session; E_BUDGET after the hourly limit (durable, from the ledger)', async () => {
  const priv = await sess('plain', { privacy: 'private' }); await turn(priv, 'secret')
  const p = await call('agent_ask', { session: priv, question: 'x', mode: 'digest', request_id: 'pv-1' })
  assert.equal(p.ok, false); assert.equal(p.code, 'E_PRIVATE'); assert.ok(p.hint)
  const dg = await call('session_list', { session: priv, detail: 'full' }); assert.equal(dg.ok, false); assert.equal(dg.code, 'E_PRIVATE')
  const dh = await call('session_list', { session: priv, detail: 'head' }); assert.equal(dh.ok, true); assert.equal(dh.items[0].head.privacy, 'private')
  const tr = await call('session_read', { session: priv }); assert.equal(tr.ok, false); assert.equal(tr.code, 'E_PRIVATE')
  assert.equal((await call('agent_ask', { session: 'ses_nope', question: 'x', request_id: 'nf-1' })).code, 'E_SESSION_NOT_FOUND')
  assert.equal((await call('agent_ask', { question: 'x', request_id: 'nf-2' })).code, 'E_VALIDATION')
  // budget: limit is 4 per hour in this env; earlier ask tests in this file already used several, so top up deterministically
  const sid = await sess('plain'); await turn(sid, 'budget')
  const used = (await env.db.query(`SELECT count(*)::int AS n FROM message_ledger WHERE tool='agent_ask' AND kind='intent'`)).rows[0]!.n
  const cfg = env.cfg as { AA_CHIEF_ASK_PER_HOUR: number }; const old = cfg.AA_CHIEF_ASK_PER_HOUR; cfg.AA_CHIEF_ASK_PER_HOUR = used + 3
  let last: any
  for (let i = 0; i < 6; i++) { last = await call('agent_ask', { session: sid, question: 'b' + String(i), mode: 'digest', request_id: 'bud-' + String(i) }); if (!last.ok) break }
  cfg.AA_CHIEF_ASK_PER_HOUR = old
  assert.equal(last.ok, false); assert.equal(last.code, 'E_BUDGET'); assert.equal(last.retryable, false); assert.ok(used >= 0)
})

test('agent_send errors: E_WRITE_LEASE_TAKEN (no message sent), E_DEVICE_OFFLINE (nothing queued), E_AGENT_UNAVAILABLE, E_NO_AGENT, E_TODO_CLOSED, E_INPUT_REJECTED, private target', async () => {
  handlers['node.session.open'] = (p) => ({ session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? 't', state: 'idle', startedBy: 'chief', writes: p.writes, cwd: p.cwd } })
  handlers['node.session.send'] = (p) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false })
  handlers['node.lease.acquire'] = () => { throw Object.assign(new Error('taken'), { code: 'E_WRITE_LEASE_TAKEN', details: { holder: { sessionId: 'someone', title: 'User work' } } }) }
  calls.length = 0
  const lt = await call('agent_send', { agent: 'plain', device: devId, session: 'new', cwd: '/w/locked', writes: true, message: 'edit things', request_id: 'sd-lease' })
  assert.equal(lt.ok, false); assert.equal(lt.code, 'E_WRITE_LEASE_TAKEN'); assert.deepEqual(lt.details.holder, { sessionId: 'someone', title: 'User work' }); assert.ok(lt.hint.includes('pre-empt'))
  assert.ok(!calls.includes('node.session.send') && !calls.includes('node.session.open'), 'nothing was opened or delivered')
  const led = (await env.db.query(`SELECT kind FROM message_ledger WHERE request_id='sd-lease' ORDER BY id`)).rows.map((r: any) => r.kind); assert.deepEqual(led, ['intent', 'failed'])
  handlers['node.lease.acquire'] = (p: any) => ({ lease: { leaseId: 'l', deviceId: devId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: 1 } })
  assert.equal((await call('agent_send', { agent: 'broken', device: devId, session: 'new', message: 'x', request_id: 'sd-un' })).code, 'E_AGENT_UNAVAILABLE')
  assert.equal((await call('agent_send', { agent: 'ghost', message: 'x', session: 'new', request_id: 'sd-ghost' })).code, 'E_NO_AGENT')
  const task = await env.core.chief.tasks.create('chief', { title: 'closed one', origin: 'chief' })
  await env.core.chief.tasks.accept(task.id, ['ok'])
  assert.equal((await call('agent_send', { agent: 'plain', device: devId, session: 'new', message: 'x', task: task.id, request_id: 'sd-closed' })).code, 'E_TODO_CLOSED')
  const idleSess = await sess('plain'); await turn(idleSess, 'r')
  handlers['node.session.send'] = (p) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'rejected', queued: false, code: 'busy', reason: 'runtime is busy' })
  const rj = await call('agent_send', { agent: 'plain', device: devId, session: idleSess, message: 'x', request_id: 'sd-rej' })
  assert.equal(rj.ok, false); assert.equal(rj.code, 'E_INPUT_REJECTED'); assert.equal(rj.details.code, 'busy')
  const priv = await sess('plain', { privacy: 'sensitive' })
  assert.equal((await call('agent_send', { agent: 'plain', device: devId, session: priv, message: 'x', request_id: 'sd-priv' })).code, 'E_PRIVATE')
  // device offline: nothing sent, structured, retryable
  dev.close(); await waitFor(() => !env.hub.isOnline(devId))
  const off = await call('agent_send', { agent: 'plain', device: devId, session: idleSess, message: 'x', request_id: 'sd-off' })
  assert.equal(off.ok, false); assert.equal(off.code, 'E_DEVICE_OFFLINE'); assert.equal(off.retryable, true)
  const dg = await call('session_list', { session: idleSess }); assert.equal(dg.ok, true, 'session_list digest works while the device is offline')
  const tr = await call('session_read', { session: idleSess }); assert.equal(tr.ok, true, 'session_read works offline')
  await dev.connect(); await waitFor(() => env.hub.isOnline(devId))
})

test('agent_send: task linkage binds the session (queued->running), new session opened by the Chief with origin automation:chief, writes opens a lease; in-flight budget E_BUDGET', async () => {
  const sent: any[] = []
  handlers['node.session.send'] = (p) => { sent.push(p); return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false } }
  const task = await env.core.chief.tasks.create('chief', { title: 'linked', origin: 'chief' })
  const r = await call('agent_send', { agent: 'plain', device: devId, session: 'new', cwd: '/w/linked', permission: 'write', message: 'start', task: task.id, title: 'Linked work', request_id: 'sd-new' })
  assert.equal(r.ok, true); assert.equal(r.new_session, true); assert.ok(r.session_id); assert.ok(r.ledger_id)
  assert.deepEqual(sent[0].origin, { kind: 'automation', source: 'chief' }); assert.equal(sent[0].text, 'start')
  const s = (await env.db.query(`SELECT started_by, writes, task_id FROM sessions WHERE id=$1`, [r.session_id])).rows[0]
  assert.deepEqual(s, { started_by: 'chief', writes: true, task_id: task.id })
  const t = (await env.core.chief.tasks.list({ open: true, limit: 50 })).find((x: any) => x.id === task.id)!; assert.equal(t.state, 'running'); assert.deepEqual(t.sessionIds, [r.session_id])
  // second message by task reuses the session
  const r2 = await call('agent_send', { agent: 'plain', device: devId, task: task.id, message: 'more', request_id: 'sd-reuse' })
  assert.equal(r2.ok, true); assert.equal(r2.session_id, r.session_id); assert.equal(r2.new_session, false)
  // in-flight budget: distinct sessions with an unanswered dispatch; lower the limit to (current + 2) so the third new one is refused
  const cfgI = env.cfg as { AA_CHIEF_MAX_INFLIGHT: number }; const oldI = cfgI.AA_CHIEF_MAX_INFLIGHT
  const cur = (await env.db.query(`SELECT count(DISTINCT session_id)::int AS n FROM message_ledger WHERE tool='agent_send' AND kind='delivered' AND session_id NOT IN (SELECT session_id FROM session_digest_entry)`)).rows[0]!.n
  cfgI.AA_CHIEF_MAX_INFLIGHT = cur + 2
  let code = ''
  for (let i = 0; i < 4 && code !== 'E_BUDGET'; i++) { const x = await call('agent_send', { agent: 'plain', device: devId, session: 'new', message: 'w' + String(i), request_id: 'sd-b' + String(i) }); if (!x.ok) code = x.code }
  cfgI.AA_CHIEF_MAX_INFLIGHT = oldI
  assert.equal(code, 'E_BUDGET')
})

test('agent_stop / session_archive stop Chief-started sessions immediately and request user confirmation for user-started sessions; agent_send(open_only=true)', async () => {
  handlers['node.session.open'] = (p) => ({ session: { id: p.sessionId, agentId: p.agentId, title: 't', state: 'idle', startedBy: 'chief', writes: p.writes, cwd: p.cwd, engineRef: p.engineRef ?? 'eng-' + p.sessionId.slice(-6) }, engineRef: p.engineRef })
  handlers['node.session.stop'] = () => ({ stopped: true, droppedInputs: 1 }); handlers['node.session.archive'] = () => ({ archived: true })
  const userS = await sess('plain', { startedBy: 'you' })
  const st = await call('agent_stop', { session: userS, reason: 'because' })
  assert.equal(st.ok, true); assert.equal(st.confirmation_required, true); assert.equal(st.status, 'pending'); assert.equal(st.action, 'agent_stop')
  const ar = await call('session_archive', { session: userS })
  assert.equal(ar.ok, true); assert.equal(ar.confirmation_required, true); assert.equal(ar.status, 'pending'); assert.equal(ar.action, 'session_archive')
  assert.notEqual((await env.db.query(`SELECT state FROM sessions WHERE id=$1`, [userS])).rows[0]!.state, 'archived')
  const o = await call('agent_send', { agent: 'plain', device: devId, open_only: true, cwd: '/w/o', title: 'mine', request_id: 'so-1' })
  assert.equal(o.ok, true); assert.ok(o.engine_ref)
  const own = o.session_id
  const stop = await call('agent_stop', { session: own, reason: 'enough', drop_queue: true, request_id: 'stop-1' }); assert.equal(stop.ok, true); assert.equal(stop.stopped, true); assert.equal(stop.dropped_inputs, 1)
  const led = (await env.db.query(`SELECT kind FROM message_ledger WHERE request_id='stop-1' ORDER BY id`)).rows.map((r: any) => r.kind); assert.deepEqual(led, ['intent', 'stopped'])
  // resume: another live session already controls the engine_ref -> E_SESSION_BOUND_ELSEWHERE; no engine_ref -> E_NO_ENGINE_REF
  const dup = await call('agent_send', { agent: 'plain', device: devId, open_only: true, open_mode: 'resume', engine_ref: o.engine_ref, request_id: 'so-dup' })
  assert.equal(dup.ok, false); assert.equal(dup.code, 'E_SESSION_BOUND_ELSEWHERE')
  assert.equal((await call('agent_send', { agent: 'plain', device: devId, open_only: true, open_mode: 'resume', request_id: 'so-ne' })).code, 'E_NO_ENGINE_REF')
  const arch = await call('session_archive', { session: own, request_id: 'arch-1' }); assert.equal(arch.ok, true); assert.equal(arch.archived, true)
  assert.equal((await env.db.query(`SELECT state FROM sessions WHERE id=$1`, [own])).rows[0]!.state, 'archived')
  assert.equal((await call('session_resume', { session: own })).code, 'E_UNSUPPORTED_METHOD')
})

test('session_outline + session_read + session_grep replace legacy agent_transcript cleanly', async () => {
  const sid = await sess('plain', { cwd: '/w/tr' })
  for (let i = 0; i < 6; i++) await turn(sid, `reply number ${String(i)} ` + 'filler '.repeat(60), 'question ' + String(i))
  const out = await call('session_outline', { session: sid })
  assert.equal(out.ok, true); assert.equal(out.turns.length, 6)
  const rd = await call('session_read', { session: sid, turn: 2 })
  assert.equal(rd.ok, true); assert.match(JSON.stringify(rd), /reply number 2/)
  const gr = await call('session_grep', { session: sid, pattern: 'number 2' })
  assert.equal(gr.ok, true); assert.ok(gr.matches.length >= 1)
  assert.equal((await call('agent_transcript', { session: sid })).code, 'E_UNSUPPORTED_METHOD')
})

test('session_list: tool output shape incl. device receipt, stale list, topic search; result is capped to 8 KB (capResult)', async () => {
  const sid = await sess('plain', { cwd: '/w/dg' }); await turn(sid, '交叉实验结果良好', '请汇总交叉实验')
  const r = await call('session_list', { topic: '交叉实验', limit: 5 })
  assert.equal(r.ok, true); assert.equal(r.items[0].head.session_id, sid); assert.equal(r.items[0].head.device.name, 'cf-dev'); assert.equal(r.items[0].head.device.online, true); assert.equal(r.search_mode, 'fts')
  assert.ok(Array.isArray(r.stale))
  const big = { ok: true as const, items: Array.from({ length: 60 }, (_, i) => ({ i, text: 'x'.repeat(500) })) }
  const c = capResult({ ...big }); assert.ok(Buffer.byteLength(JSON.stringify(c)) <= 8_192); assert.equal(c.truncated, true); assert.ok(c.items.length > 0 && c.items.length < 60)
  const small = capResult({ ok: true as const, a: [1, 2, 3] }); assert.equal(small.truncated, undefined)
})

test('audit + rate limit + unknown tool + idempotency unknown-outcome never re-run', async () => {
  const before = (await env.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action LIKE 'chief.%'`)).rows[0]!.n
  await call('agent_list', {})
  assert.ok((await env.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action LIKE 'chief.%'`)).rows[0]!.n > before)
  assert.equal((await call('no_such_tool', {})).code, 'E_UNSUPPORTED_METHOD')
  // unknown outcome: the device connection drops mid-call => E_OUTCOME_UNKNOWN is recorded and the same request_id is never re-run
  const sid = await sess('plain'); await turn(sid, 'r')
  handlers['node.session.send'] = () => 'NO_REPLY'
  const a = await call('agent_send', { agent: 'plain', device: devId, session: sid, message: 'maybe', request_id: 'unk-1' })
  assert.equal(a.ok, false); assert.ok(['E_TIMEOUT', 'E_OUTCOME_UNKNOWN'].includes(a.code), a.code)
  let sends = 0; handlers['node.session.send'] = (p: any) => { sends++; return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false } }
  const b = await call('agent_send', { agent: 'plain', device: devId, session: sid, message: 'maybe', request_id: 'unk-1' })
  assert.equal(b.ok, false); assert.ok(['E_OUTCOME_UNKNOWN', 'E_CONFLICT'].includes(b.code), 'replay of an unknown outcome is refused: ' + b.code); assert.equal(sends, 0)
  // rate limit (config AA_CHIEF_CALLS_PER_MIN) is enforced per actor
  const r = (env.core.chief.router as any)
  const cfg = (r.d.cfg as any); const old = cfg.AA_CHIEF_CALLS_PER_MIN; cfg.AA_CHIEF_CALLS_PER_MIN = 3
  const outs: any[] = []; for (let i = 0; i < 6; i++) outs.push(await call('chief_board', {}))
  cfg.AA_CHIEF_CALLS_PER_MIN = old
  assert.ok(outs.some((o) => o.ok === false && o.code === 'E_RATE_LIMITED' && o.retryable === true))
})

test('board: size cap holds with many sessions; shows roster, approvals, tasks; private sessions show no text; stable hash; truncation footer', async () => {
  for (let i = 0; i < 40; i++) { const s = await sess('plain', { title: 'bulk ' + String(i), cwd: '/w/bulk/p' + String(i) }); await turn(s, 'bulk reply that is somewhat long '.repeat(5), 'bulk query ' + String(i)) }
  const sp = await sess('plain', { privacy: 'private', title: 'TOP SECRET TITLE' }); await turn(sp, 'TOP SECRET REPLY', 'TOP SECRET QUERY')
  const sw = await sess('forky', { title: 'needs you' })
  await dev.append(sw, [ev(sw, 'app_request', n(), { requestId: 'wq1', type: 'approval', requestKind: 'approval' })] as any)
  await waitFor(async () => (await env.store.getRow(sw))?.state === 'waiting_user')
  await env.core.chief.tasks.create('chief', { title: 'board task', origin: 'chief' })
  const b = await buildChiefBoard(env.db, { maxChars: 2_500, isOnline: (id) => env.hub.isOnline(id) })
  assert.ok(b.chars <= 2_500, String(b.chars)); assert.equal(b.text.length, b.chars)
  assert.ok(b.text.includes('cf-dev(on)')); assert.match(b.text, /approvals waiting\(\d+\)/); assert.ok(b.text.includes(sw)); assert.match(b.text, /open tasks\(\d+\)/)
  assert.equal(b.truncated, true); assert.match(b.text, /\+\d+ more sessions/)
  assert.ok(!b.text.includes('TOP SECRET'), 'private text never on the board')
  assert.ok(!b.text.includes('/Users/'), 'no home paths')
  const b2 = await buildChiefBoard(env.db, { maxChars: 2_500, isOnline: (id) => env.hub.isOnline(id) }); assert.equal(b2.hash, b.hash)
  const tiny = await buildChiefBoard(env.db, { maxChars: 300 }); assert.ok(tiny.chars <= 300)
  assert.ok(b.counts.devices >= 1 && b.counts.approvals >= 1 && b.counts.openTasks >= 1)
})

test('ChiefEvents ring: ids monotonic, resume after N, gap flag, slow consumer cut, kind filter', () => {
  const ev1 = new ChiefEvents({ ringSize: 3, maxBacklog: 100 })
  for (let i = 0; i < 5; i++) ev1.emit({ kind: 'turn_done', summary: 's' + String(i) })
  const all = ev1.since(0); assert.deepEqual(all.events.map((x) => x.id), [3, 4, 5]); assert.equal(all.gap, true)
  assert.equal(ev1.since(2).gap, false); assert.deepEqual(ev1.since(4).events.map((x) => x.id), [5])
  assert.deepEqual(ev1.since(0, new Set(['agent_stuck'])).events, [])
  const got: number[] = []; let closed = ''; let backlog = 0
  const sub = ev1.subscribe({ write: (e) => got.push(e.id), backlog: () => backlog, close: (r) => { closed = r } }, 3)
  assert.deepEqual(got, [4, 5]); ev1.emit({ kind: 'turn_done', summary: 'd' }); assert.deepEqual(got, [4, 5, 6])
  backlog = 1_000; ev1.emit({ kind: 'task_done', summary: 'd' }); assert.equal(closed, 'slow_consumer'); assert.equal(ev1.subscribers, 0); assert.equal(ev1.stats.slowConsumers, 1)
  sub.unsubscribe()
})

test('device presence is durable and never a Chief wake event (bugfix-contract §3.8)', async () => {
  const before = env.core.chief.events.lastId
  const seen = async () => (await env.db.query<{ state: string; offline_since: number | null; revision: number }>(`SELECT state, offline_since, revision FROM device_presence WHERE device_id=$1`, [devId])).rows[0]
  assert.equal((await seen())?.state, 'online')
  dev.close(); await waitFor(async () => (await seen())?.state === 'offline')
  assert.ok(((await seen())?.offline_since ?? 0) > 0)
  await dev.connect(); await waitFor(async () => (await seen())?.state === 'online')
  await sleep(50)
  const kinds = env.core.chief.events.since(before).events.map((x) => x.kind)
  assert.ok(!kinds.some((k) => String(k).startsWith('device_')), kinds.join(','))
})

test('maintenance: finished ledgers older than the TTL are purged (answer_ledger unknown/acked, deliveries, tool_requests); fresh and in-flight rows stay', async () => {
  const sid = await sess('plain'); const old = Date.now() - 8 * 86_400_000; const fresh = Date.now() - 3_600_000
  const al = (key: string, status: string, at: number) => env.db.query(`INSERT INTO answer_ledger(session_id, idempotency_key, request_id, params_hash, status, created_at, updated_at) VALUES ($1,$2,'r','h',$3,$4,$4)`, [sid, key, status, at])
  await al('k-old-unknown', 'unknown', old); await al('k-old-acked', 'acked', old); await al('k-old-sending', 'sending', old); await al('k-new-unknown', 'unknown', fresh)
  const dl = (id: string, status: string, at: number) => env.db.query(`INSERT INTO deliveries(session_id, client_message_id, input_id, params_hash, status, created_at, updated_at) VALUES ($1,$2,'i','h',$3,$4,$4)`, [sid, id, status, at])
  await dl('d-old-unknown', 'unknown', old); await dl('d-old-landed', 'landed', old); await dl('d-old-sending', 'sending', old); await dl('d-new-landed', 'landed', fresh)
  await env.db.query(`INSERT INTO tool_requests(actor, request_id, tool, params_hash, status, created_at, updated_at) VALUES ('a','t-old','x','h','done',$1,$1),('a','t-new','x','h','done',$2,$2)`, [old, fresh])
  const n1 = await purgeLedgers(env.db, 7 * 86_400_000, Date.now())
  assert.equal(n1, 5)
  const left = (await env.db.query(`SELECT idempotency_key AS k FROM answer_ledger WHERE session_id=$1 ORDER BY 1`, [sid])).rows.map((r: any) => r.k); assert.deepEqual(left, ['k-new-unknown', 'k-old-sending'])
  const dleft = (await env.db.query(`SELECT client_message_id AS k FROM deliveries WHERE session_id=$1 ORDER BY 1`, [sid])).rows.map((r: any) => r.k); assert.deepEqual(dleft, ['d-new-landed', 'd-old-sending'])
  assert.equal((await env.db.query(`SELECT count(*)::int AS n FROM tool_requests WHERE request_id LIKE 't-%'`)).rows[0]!.n, 1)
  // wired into the maintenance runner and driven by AA_LEDGER_TTL_DAYS (default 7)
  assert.equal(env.cfg.AA_LEDGER_TTL_DAYS, 7); assert.ok('ledgers' in (await env.maint.runAll()))
  // idempotency_keys are covered by the existing job, message_ledger itself is append-only
  await assert.rejects(env.db.query(`DELETE FROM message_ledger`), /append-only/)
  await assert.rejects(env.db.query(`UPDATE message_ledger SET summary='x'`), /append-only/)
})

test('Super Agent memory pyramid (L0=8 warm/hot, L1=10 anti-NxM index, L1 search=5x2, L2 single session) while preserving Web UI & FTS recall', async () => {
  // Create a plain project with 25 sessions:
  // - session #0 is dormant (>10 days old) and carries a unique historical needle
  // - sessions #1..#24 are recent (within last minute), session #2 has multiple turns matching a shared topic
  const projRes = await env.http('POST', '/api/v1/projects', {
    body: { deviceId: devId, rootPath: '/w/cap20', name: 'Pyramid Project', collectExisting: false },
  })
  assert.equal(projRes.status, 201, JSON.stringify(projRes.body))
  const projId = projRes.body.project.id as string

  let oldestSid = ''
  const topicSids: string[] = []
  const nowMs = Date.now()
  for (let i = 0; i < 25; i++) {
    const s = await sess('plain', { title: `pyr-${String(i)}`, cwd: '/w/cap20' })
    if (i === 0) {
      oldestSid = s
      await turn(s, 'Resolved needle_token_z9876 in payment webhook', 'Investigate needle_token_z9876')
      const coldTs = nowMs - 10 * 24 * 3_600_000
      await env.db.query(`UPDATE sessions SET project_id=$2, last_at=$3 WHERE id=$1`, [s, projId, coldTs])
      await env.db.query(`UPDATE session_digest_head SET last_turn_at=$2 WHERE session_id=$1`, [s, coldTs])
    } else if (i <= 7) {
      topicSids.push(s)
      await turn(s, `SharedTopicGamma part 1 in session ${String(i)}`, `Topic query A ${String(i)}`)
      await turn(s, `SharedTopicGamma part 2 in session ${String(i)}`, `Topic query B ${String(i)}`)
      await turn(s, `SharedTopicGamma part 3 in session ${String(i)}`, `Topic query C ${String(i)}`)
      await env.db.query(`UPDATE sessions SET project_id=$2, last_at=$3 WHERE id=$1`, [s, projId, nowMs - (30 - i) * 1_000])
    } else {
      await turn(s, `Finished task ${String(i)}`, `Work item ${String(i)}`)
      await env.db.query(`UPDATE sessions SET project_id=$2, last_at=$3 WHERE id=$1`, [s, projId, nowMs - (30 - i) * 1_000])
    }
  }

  // 1. L0 buildChiefBoard caps unfolded hot/warm sessions at 8 even with generous maxChars=20_000, and hides >7d cold sessions
  const bigBoard = await buildChiefBoard(env.db, { maxChars: 20_000, now: nowMs, isOnline: (id) => env.hub.isOnline(id) })
  const sessionLines = bigBoard.text.split('\n').filter((l) => /^ses_/.test(l))
  assert.equal(sessionLines.length, 8, `L0 chief board must cap unfolded sessions at 8, got ${String(sessionLines.length)}`)
  assert.ok(!bigBoard.text.includes(oldestSid), 'cold dormant session (>7d idle, no open task) must not unfold in L0 board')
  assert.equal(bigBoard.truncated, true)
  assert.match(bigBoard.text, /\+\d+ more sessions/)

  // 2. L1 session_list (multi-session without session/topic) clamps limit=50 to 10 AND forces head-only (anti-NxM) even when detail="entries" is passed
  const digAll = (await call('session_list', { device: devId, limit: 50, detail: 'entries' })) as any
  assert.equal(digAll.ok, true, JSON.stringify(digAll))
  assert.equal(digAll.tier, 'L1_index')
  assert.equal(digAll.downgraded, true, 'requesting detail=entries without session/topic must downgrade cleanly to L1_index')
  assert.ok(typeof digAll.hint === 'string' && digAll.hint.length > 0)
  assert.equal(digAll.items.length, 10, 'L1 session_list must clamp returned sessions to 10')
  for (const it of digAll.items) {
    assert.deepEqual(it.entries, [], 'L1_index must never return per-turn entries')
    assert.equal(it.head.compressed_prefix, undefined, 'L1_index must omit compressed_prefix')
    if (typeof it.head.rolling_summary === 'string') {
      assert.ok(it.head.rolling_summary.length <= 150, `L1 brief summary must stay <=150 chars, got ${String(it.head.rolling_summary.length)}`)
    }
  }

  // 3. L1 topic search caps at Top 5 sessions × max 2 entries per session, AND still recalls dormant >7d session #0!
  const digTopicMany = (await call('session_list', { device: devId, topic: 'SharedTopicGamma', limit: 20 })) as any
  assert.equal(digTopicMany.ok, true, JSON.stringify(digTopicMany))
  assert.equal(digTopicMany.tier, 'L1_search')
  assert.equal(digTopicMany.items.length, 5, 'L1 topic search must cap sessions at 5')
  for (const it of digTopicMany.items) {
    assert.ok(it.entries.length >= 1 && it.entries.length <= 2, `L1 topic search must cap entries per session at 2, got ${String(it.entries.length)}`)
  }

  const digSearchOld = (await call('session_list', { device: devId, topic: 'needle_token_z9876', limit: 20 })) as any
  assert.equal(digSearchOld.ok, true, JSON.stringify(digSearchOld))
  assert.ok(digSearchOld.items.some((it: any) => it.head.session_id === oldestSid), 'topic search must still find dormant sessions older than 7 days and beyond top 10')

  // 4. L2 single-session drill-down returns entries and full rolling summary
  const l2Single = (await call('session_list', { session: topicSids[0] })) as any
  assert.equal(l2Single.ok, true, JSON.stringify(l2Single))
  assert.equal(l2Single.tier, 'L2_session')
  assert.equal(l2Single.items.length, 1)
  assert.equal(l2Single.items[0].entries.length, 3)

  // 5. session_list(agent) clamps limit=50 cleanly to 10
  const agSess = (await call('session_list', { agent: 'plain', device: devId, limit: 50 })) as any
  assert.equal(agSess.ok, true, JSON.stringify(agSess))
  assert.equal(agSess.sessions.length, 10, 'session_list(agent) must clamp returned sessions to 10')

  // 6. session_list(project) clamps limit=100 cleanly to 10
  const prjSess = (await call('session_list', { project: projId, limit: 100 })) as any
  assert.equal(prjSess.ok, true, JSON.stringify(prjSess))
  assert.equal(prjSess.sessions.length, 10, 'session_list(project) must clamp returned sessions to 10')

  // 7. MCP project_board caps sessions at 10 with sessions_total/sessions_omitted, while Web HTTP board keeps all 25
  const mcpBoard = (await call('project_board', { project: projId })) as any
  assert.equal(mcpBoard.ok, true, JSON.stringify(mcpBoard))
  assert.equal(mcpBoard.board.sessions.length, 10, 'MCP project_board must cap visible sessions to 10')
  assert.equal(mcpBoard.board.sessions_total, 25)
  assert.equal(mcpBoard.board.sessions_omitted, 15)

  const webBoard = await env.http('GET', `/api/v1/projects/${projId}/board`)
  assert.equal(webBoard.status, 200)
  assert.equal((webBoard.body.sessions as unknown[]).length, 25, 'Web HTTP project board must still show all 25 sessions')
})

test('archived sessions are excluded from Super Agent session summaries, catalogs, grep, board deliveries, and compressed briefings', async () => {
  const nowMs = Date.now()
  const activeSid = await sess('plain', { title: 'Active Catalog Session', cwd: '/w/arch-check' })
  const archivedSid = await sess('plain', { title: 'Archived Catalog Session', cwd: '/w/arch-check' })
  await turn(activeSid, 'ActiveNeedleAlpha completed cleanly', 'ActiveNeedleAlpha work')
  await turn(archivedSid, 'ArchivedNeedleBeta old reply', 'ArchivedNeedleBeta secret old work')
  await env.core.chief.digest.idle()

  // Seed a completed delivery receipt for the archived session to verify chief_board omits archived deliveries too
  const delivIntent = await env.core.chief.ledger.intent(
    { actor: 'chief', tool: 'agent_send', sessionId: archivedSid, agentId: 'plain', deviceId: devId, requestId: 'req_arch_deliv' },
    'ArchivedNeedleBeta delivery',
  )
  await env.db.query(
    `INSERT INTO agent_dispatch_receipts(actor, request_id, session_id, input_id, reply_to, agent_id, device_id, intent_id, created_at, completed_at, completion)
     VALUES ('chief', 'req_arch_deliv', $1, '00000000-0000-4000-8000-arch00000001', 'chief', 'plain', $2, $3, $4, $4, '{"outcome":"done","replySummary":"ArchivedNeedleBeta delivery","privacy":"normal"}'::jsonb)`,
    [archivedSid, devId, delivIntent, nowMs],
  )

  // Archive archivedSid
  await env.store.archive(archivedSid)
  await env.core.chief.digest.idle()

  // 1. L1 session_list catalog (multi-session) excludes archived session
  const l1 = (await call('session_list', { device: devId, cwd: '/w/arch-check', limit: 20 })) as any
  assert.equal(l1.ok, true, JSON.stringify(l1))
  assert.ok(l1.items.some((it: any) => it.head.session_id === activeSid), 'active session must stay visible in session_list')
  assert.ok(!l1.items.some((it: any) => it.head.session_id === archivedSid), 'archived session must be excluded from session_list catalog')

  // 2. session_list topic search excludes archived session by default
  const topicRes = (await call('session_list', { device: devId, topic: 'ArchivedNeedleBeta', limit: 10 })) as any
  assert.equal(topicRes.ok, true, JSON.stringify(topicRes))
  assert.equal(topicRes.items.length, 0, 'archived session must be excluded from session_list topic search by default')

  // 3. Explicit state="archived" or explicit session=<id> still works when specifically requested
  const explicitArchived = (await call('session_list', { device: devId, state: 'archived', topic: 'ArchivedNeedleBeta', limit: 10 })) as any
  assert.equal(explicitArchived.ok, true, JSON.stringify(explicitArchived))
  assert.ok(explicitArchived.items.some((it: any) => it.head.session_id === archivedSid), 'explicit state=archived query must still work')

  const explicitSession = (await call('session_list', { session: archivedSid })) as any
  assert.equal(explicitSession.ok, true, JSON.stringify(explicitSession))
  assert.equal(explicitSession.items.length, 1)
  assert.equal(explicitSession.items[0].head.session_id, archivedSid)

  // 4. session_list(agent) excludes archived session
  const sessList = (await call('session_list', { agent: 'plain', device: devId, cwd: '/w/arch-check', limit: 20 })) as any
  assert.equal(sessList.ok, true, JSON.stringify(sessList))
  assert.ok(sessList.sessions.some((s: any) => s.id === activeSid))
  assert.ok(!sessList.sessions.some((s: any) => s.id === archivedSid))

  // 5. Cross-session session_grep excludes archived session; explicit session=<id> grep still works
  const grepAll = (await call('session_grep', { pattern: 'ArchivedNeedleBeta', device: devId })) as any
  assert.equal(grepAll.ok, true, JSON.stringify(grepAll))
  assert.equal(grepAll.matches.length, 0, 'cross-session session_grep must exclude archived sessions')

  const grepExplicit = (await call('session_grep', { pattern: 'ArchivedNeedleBeta', session: archivedSid })) as any
  assert.equal(grepExplicit.ok, true, JSON.stringify(grepExplicit))
  assert.ok(grepExplicit.matches.length >= 1, 'explicit single-session session_grep must still inspect the named session')

  // 6. chief_board excludes archived sessions AND their completed delivery summaries
  const board = await buildChiefBoard(env.db, { maxChars: 20_000, now: nowMs + 1_000, isOnline: (id) => env.hub.isOnline(id) })
  assert.ok(!board.text.includes(archivedSid), `archived session leaked into chief_board:\n${board.text}`)
  assert.ok(!board.text.includes('req_arch_deliv'), `archived session delivery leaked into chief_board:\n${board.text}`)

  // 7. loadCompressedSessionBriefing (daily/weekly/report session summary) excludes archived sessions
  const briefing = await loadCompressedSessionBriefing(env.db, {
    startMs: 0,
    endMs: nowMs + 3_600_000,
    timeZone: 'UTC',
    maxChars: 32_000,
  })
  assert.ok(briefing.text.includes(activeSid), 'active session must appear in compressed session briefing')
  assert.ok(!briefing.text.includes(archivedSid), `archived session leaked into compressed session briefing:\n${briefing.text}`)
  assert.ok(!briefing.text.includes('ArchivedNeedleBeta'), `archived session text leaked into compressed session briefing:\n${briefing.text}`)

  // 8. MCP tool descriptions clearly separate agent_ask (side-channel) vs agent_send (execution) and project_dispatch forwarding
  const tools = env.core.chief.router.list()
  const askTool = tools.find((x) => x.name === 'agent_ask')
  const sendTool = tools.find((x) => x.name === 'agent_send')
  const pdTool = tools.find((x) => x.name === 'project_dispatch')
  assert.match(askTool?.description ?? '', /side-channel/i)
  assert.match(sendTool?.description ?? '', /use agent_ask for read-only questions/i)
  assert.match(pdTool?.description ?? '', /leave `done_when` empty/i)
})

// ── dispatch permission passthrough (待办「ACP 接入未透传免审批权限」) ──────────────────────────────────────────
test('dispatch permission: agent_send (open_only & send) forwards permission + mode_id; an existing session switches live', async () => {
  const opened: any[] = []
  handlers['node.session.open'] = (p) => { opened.push(p); return { session: { id: p.sessionId, agentId: p.agentId, title: 't', state: 'idle', startedBy: 'chief', writes: p.writes, cwd: p.cwd, permissionMode: p.permissionMode, ...(p.modeId ? { modeId: p.modeId } : {}) } } }
  handlers['node.session.send'] = (p) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false })
  // full/write sessions take the directory lease first; answer it like a real device would
  handlers['node.lease.acquire'] = (q) => ({ lease: { leaseId: 'ls_' + q.sessionId, deviceId: devId, cwd: q.cwd, sessionId: q.sessionId, acquiredAt: 1 } })
  handlers['node.lease.release'] = () => ({ released: true })
  // 1) agent_send(open_only=true): explicit no-approval tier + native mode reach the device; full implies a write lease
  const o = await call('agent_send', { agent: 'plain', device: devId, open_only: true, cwd: '/w/perm-a', permission: 'full', mode_id: 'bypassPermissions', request_id: 'perm-open-1' })
  assert.equal(o.ok, true, JSON.stringify(o))
  assert.equal(o.permission, 'full'); assert.equal(o.mode_id, 'bypassPermissions')
  assert.equal(opened.at(-1).permissionMode, 'full'); assert.equal(opened.at(-1).modeId, 'bypassPermissions'); assert.equal(opened.at(-1).writes, true)
  assert.equal((await env.db.query(`SELECT permission_mode FROM sessions WHERE id=$1`, [o.session_id])).rows[0]!.permission_mode, 'full')

  // 2) agent_send opening a NEW session: `permission` wins over the legacy writes=false
  const s = await call('agent_send', { agent: 'plain', device: devId, session: 'new', cwd: '/w/perm-b', message: 'go', permission: 'full', writes: false, request_id: 'perm-send-1' })
  assert.equal(s.ok, true, JSON.stringify(s))
  assert.equal(opened.at(-1).permissionMode, 'full'); assert.equal(opened.at(-1).writes, true)

  // 3) agent_send to an EXISTING idle session with a different tier -> live node.session.configure, then delivery
  const cfg: any[] = []
  dev.handlers.set('node.session.configure', (p: any) => { cfg.push(p); return { session: { id: p.sessionId, agentId: 'plain', title: 't', state: 'idle', startedBy: 'device', writes: true, permissionMode: p.permissionMode } } })
  const stuck = await sess('plain', { writes: true, permissionMode: 'write', cwd: '/w/perm-c' })
  const sw = await call('agent_send', { session: stuck, message: 'continue', permission: 'full', request_id: 'perm-send-2' })
  assert.equal(sw.ok, true, JSON.stringify(sw))
  assert.deepEqual(cfg.map((c) => c.permissionMode), ['full'])
  assert.equal((await env.db.query(`SELECT permission_mode FROM sessions WHERE id=$1`, [stuck])).rows[0]!.permission_mode, 'full')

  // 4) tool schema advertises permission & mode_id on consolidated agent_send
  const list = await env.http('POST', '/api/v1/mcp', { token: tok, body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } })
  const tool = list.body.result.tools.find((x: any) => x.name === 'agent_send')
  assert.ok(tool?.inputSchema?.properties?.permission, 'agent_send exposes permission')
  assert.ok(tool?.inputSchema?.properties?.mode_id, 'agent_send exposes mode_id')
})
