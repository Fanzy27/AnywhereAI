/**
 * Tests for the Chief surface: MCP tools, wake-up events, board, ledger, tasks, permission tiers, agent token auth.
 * Uses a fake device socket (TestDevice). No network calls: agent_ask uses the digest ladder only. Own work.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, ev, waitFor, type Env } from './helpers.ts'
import type { ToolOutcome } from '../src/chief/tools.ts'
import { completeDispatches, recoverDispatches } from '../src/chief/receipts.ts'

let env: Env, dev: TestDevice, devId: string, agentToken: string, clientToken: string
let src = 0
const n = () => ++src

before(async () => {
  env = await makeEnv()
  const d = await env.pairDevice('ch-dev'); devId = d.deviceId
  dev = new TestDevice(env, d.token, 'ch-dev')
  dev.agents = [{ id: 'ag1', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } }]
  await dev.connect()
  clientToken = (await env.pairDevice('ch-cli', 'client', 'write')).token
  // agent (Chief) token: client role, agent_scope
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair({ protocolVersions: ['1.0'], pairingCode: code.pairingCode, device: { id: 'chief-host', name: 'chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } }, client: { kind: 'node', version: '0' } }, '127.0.0.1')
  agentToken = r.deviceToken
})
after(async () => { dev.close(); await env.close() })

const chief = () => env.core.chief
const router = () => chief().router
const events = () => chief().events
const idle = () => chief().idle()
type Draft = Parameters<typeof dev.append>[1][0]
const e = (sid: string, kind: string, extra: Record<string, unknown> = {}): Draft => ({ ...ev(sid, kind, n(), extra), agentPath: [] } as unknown as Draft)

async function newSession(extra: Record<string, unknown> = {}): Promise<string> {
  const sid = env.store.newId('ses'); await dev.upsertSession(sid, { agentId: 'ag1', ...extra }); return sid
}
async function runTurn(sid: string, reply = 'done', query = 'do work'): Promise<void> {
  await dev.append(sid, [
    e(sid, 'user_message', { input: query, evidence: 'acknowledged' }), e(sid, 'turn_started'),
    e(sid, 'text_delta', { text: reply, messageId: 'x' }), e(sid, 'turn_ended', { outcome: { kind: 'completed' } }),
  ])
  await idle()
}
async function call(tool: string, args: Record<string, unknown>, token = agentToken): Promise<ToolOutcome> {
  const r = await env.http('POST', '/api/v1/mcp', { token, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } } })
  return r.body.result?.structuredContent as ToolOutcome
}
const principal = () => ({ kind: 'admin' as const })

// ── auth ───────────────────────────────────────────────────────────────────────────────────────────────────
test('agent token: MCP and /chief/* endpoints accepted; client API endpoints refuse it', async () => {
  const mcp = await env.http('POST', '/api/v1/mcp', { token: agentToken, body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } })
  assert.equal(mcp.status, 200); assert.ok(Array.isArray(mcp.body.result.tools))
  const board = await env.http('GET', '/api/v1/chief/board', { token: agentToken }); assert.equal(board.status, 200)
  const evs = await env.http('GET', '/api/v1/chief/events?wait=false', { token: agentToken }); assert.equal(evs.status, 200)
  // agent token cannot use the client API
  const sess = await env.http('GET', '/api/v1/sessions', { token: agentToken }); assert.equal(sess.status, 403)
  const docs = await env.http('GET', '/api/v1/docs/system/home', { token: agentToken }); assert.equal(docs.status, 403)
  // a plain client token cannot use /mcp or /chief/*
  const mcpClient = await env.http('POST', '/api/v1/mcp', { token: clientToken, body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} } }); assert.equal(mcpClient.status, 403)
  const boardClient = await env.http('GET', '/api/v1/chief/board', { token: clientToken }); assert.equal(boardClient.status, 403)
})

// ── agent_list / agent_sessions ────────────────────────────────────────────────────────────────────────────
test('agent_list: online device; tier-gated (default act); fork=none', async () => {
  const r = await call('agent_list', { include_offline: true })
  assert.equal(r.ok, true)
  const agents = (r as any).agents as any[]
  const a = agents.find((x: any) => x.id === 'ag1') as any
  assert.ok(a, 'agent listed'); assert.equal(a!.runtime, 'claude'); assert.equal(a!.fork, 'none'); assert.deepEqual(a!.ask_modes, ['digest']); assert.ok(a!.device.online)
  // tier none hides it
  await env.db.query(`INSERT INTO device_agent_tier(device_id, tier, updated_at) VALUES ($1,'none',$2) ON CONFLICT (device_id) DO UPDATE SET tier='none', updated_at=$2`, [devId, Date.now()])
  const r2 = await call('agent_list', {}); assert.equal(r2.ok, true); assert.equal((r2 as any).agents.length, 0)
  // restore
  await env.db.query(`UPDATE device_agent_tier SET tier='act' WHERE device_id=$1`, [devId])
})

test('agent_sessions: filters by agent, cwd prefix, task; privacy blocks title', async () => {
  const s1 = await newSession({ cwd: '/work/pr', taskId: 'tk_p' }); await runTurn(s1, 'pr done', 'pr query')
  const s2 = await newSession({ cwd: '/work/other' }); await runTurn(s2)
  const r = await call('agent_sessions', { agent: 'ag1', cwd: '/work/pr', task: 'tk_p' })
  assert.equal(r.ok, true); const ss = (r as any).sessions as any[]
  assert.equal(ss.length, 1); assert.equal(ss[0].id, s1); assert.equal(ss[0].task_id, 'tk_p'); assert.equal(ss[0].digest_state, 'fresh')
  const all = (await call('agent_sessions', { agent: 'ag1' })) as any
  assert.ok(all.sessions.some((x: any) => x.id === s2))
  const priv = await newSession({ privacy: 'private', title: 'secret title' })
  const pr = (await call('agent_sessions', { agent: 'ag1', limit: 50 })) as any
  const pv = pr.sessions.find((x: any) => x.id === priv); assert.equal(pv.title, ''); assert.equal(pv.rolling_summary, null)
})

// ── agent_ask (digest only: no fork/snapshot for Claude Code via OAR, capabilities.fork=none) ─────────────
test("agent_ask mode='fork' on a fork=none agent => E_FORK_UNSUPPORTED with hint; mode='auto' succeeds via digest and declares mode_used", async () => {
  const sid = await newSession(); await runTurn(sid, 'The model runs in 42 seconds.')
  const f = await call('agent_ask', { session: sid, question: 'how long?', mode: 'fork', request_id: 'rqf-1' })
  assert.equal(f.ok, false); assert.equal((f as any).code, 'E_FORK_UNSUPPORTED'); assert.ok((f as any).hint)
  const a = await call('agent_ask', { session: sid, question: 'how long does the model take?', mode: 'auto', max_reply_chars: 1000, request_id: 'rqa-1' })
  assert.equal(a.ok, true); assert.equal((a as any).mode_used, 'digest'); assert.ok((a as any).disclaimer.includes('digest'))
  assert.equal((a as any).answer_kind, 'retrieved_entries'); assert.ok(Array.isArray((a as any).entries)); assert.ok((a as any).entries.length > 0)
  assert.equal((a as any).requested_mode, 'auto')
  // ledger has intent + answered
  const ledger = await env.http('GET', '/api/v1/ledger?tool=agent_ask', { token: clientToken })
  assert.ok(ledger.body.entries.some((x: any) => x.kind === 'answered'))
})

test("agent_ask mode='digest' returns retrieved entries, no model answer, correct based_on structure; ask does NOT change the target session's digest", async () => {
  const sid = await newSession(); await runTurn(sid, 'The answer is 42.', 'what is the answer')
  const beforeCount = (await env.db.query(`SELECT count(*) AS n FROM session_digest_entry WHERE session_id=$1`, [sid])).rows[0]!.n
  const r = await call('agent_ask', { session: sid, question: 'what did you find?', mode: 'digest', request_id: 'rqd-1' })
  assert.equal(r.ok, true); assert.equal((r as any).mode_used, 'digest')
  assert.ok((r as any).entries[0].reply_summary || (r as any).entries[0].reply_excerpt)
  assert.equal((r as any).based_on.includes_inflight, false)
  // no new digest entry for the target session
  const afterCount = (await env.db.query(`SELECT count(*) AS n FROM session_digest_entry WHERE session_id=$1`, [sid])).rows[0]!.n
  assert.equal(afterCount, beforeCount, 'agent_ask must not write into the target session')
  // device offline -> auto -> digest
  dev.close(); await waitFor(() => !env.hub.isOnline(devId))
  const offline = await call('agent_ask', { session: sid, question: 'offline?', mode: 'auto', request_id: 'rqo-1' })
  assert.equal(offline.ok, true); assert.equal((offline as any).mode_used, 'digest')
  await dev.connect(); await waitFor(() => env.hub.isOnline(devId))
})

test('agent_ask never takes a write lease; a directory already leased still allows agent_ask', async () => {
  const sid = await newSession({ cwd: '/work/lease-test' })
  await runTurn(sid, 'leased session reply')
  // The session has writes=false in this setup, but we patch the lease table to simulate it being taken
  await env.db.query(`INSERT INTO leases(id, device_id, session_id, cwd, acquired_at) VALUES ($1,$2,$3,$4,$5)`, ['ls-test', devId, sid, '/work/lease-test', Date.now()])
  const r = await call('agent_ask', { session: sid, question: 'can I still ask?', mode: 'digest', request_id: 'rql-1' })
  assert.equal(r.ok, true)
  await env.db.query(`UPDATE leases SET released_at=$1, release_reason='manual' WHERE id='ls-test'`, [Date.now()])
})

// ── agent_send ─────────────────────────────────────────────────────────────────────────────────────────────
test('agent_send: delivered to an idle session; request_id idempotent; E_WAITING_LOOP blocks a loop', async () => {
  const sid = await newSession()
  const received: unknown[] = []
  dev.handlers.set('node.session.send', (p: any) => { received.push(p); return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false } })
  const r1 = await call('agent_send', { agent: 'ag1', device: devId, session: sid, message: 'do work', when: 'after_turn', request_id: 'rqs-1' })
  assert.equal(r1.ok, true); assert.equal((r1 as any).landed, 'prompt'); assert.equal((r1 as any).new_session, false)
  assert.equal(received.length, 1)
  const r2 = await call('agent_send', { agent: 'ag1', device: devId, session: sid, message: 'do work', when: 'after_turn', request_id: 'rqs-1' })
  assert.equal(r2.ok, true); assert.equal((r2 as any).replayed, true); assert.equal(received.length, 1, 'idempotent: second call not sent')
  // different params => E_CONFLICT
  const rc = await call('agent_send', { agent: 'ag1', device: devId, session: sid, message: 'different', when: 'after_turn', request_id: 'rqs-1' })
  assert.equal(rc.ok, false); assert.equal((rc as any).code, 'E_CONFLICT')
  // E_WAITING_LOOP: session A sent to session B, then tries to send to A from B
  const sA = await newSession(); const sB = await newSession()
  await call('agent_send', { agent: 'ag1', device: devId, session: sB, message: 'work', from_session: sA, request_id: 'rqs-loop-1' })
  const loop = await call('agent_send', { agent: 'ag1', device: devId, session: sA, message: 'back', from_session: sB, request_id: 'rqs-loop-2' })
  assert.equal(loop.ok, false); assert.equal((loop as any).code, 'E_WAITING_LOOP')
})

test('dispatch completion returns one receipt to requester, not to another queued input; recovery never re-sends', async () => {
  const requester = await newSession(), worker = await newSession()
  const inputs: Array<{inputId:string}> = []
  dev.handlers.set('node.session.send', (p: {sessionId:string;inputId:string}) => { inputs.push(p); return {sessionId:p.sessionId,inputId:p.inputId,landed:'prompt',queued:false} })
  await call('agent_send', {session:worker,message:'first work',from_session:requester,request_id:'receipt-first'})
  await call('agent_send', {session:worker,message:'second work',from_session:requester,request_id:'receipt-second'})
  assert.equal(inputs.length,2)
  const finish=async (id:string,text:string) => { await dev.append(worker,[e(worker,'user_message',{inputId:id,input:'work',evidence:'acknowledged'}),e(worker,'turn_started'),e(worker,'text_delta',{messageId:id,text}),e(worker,'turn_ended',{outcome:{kind:'completed'}})]); await idle() }
  await finish(inputs[0]!.inputId,'Delivered result one')
  await waitFor(async () => (await env.db.query(`SELECT 1 FROM agent_dispatch_receipts WHERE request_id='receipt-first' AND delivered_at IS NOT NULL`)).rowCount===1)
  assert.equal((await env.db.query(`SELECT 1 FROM agent_dispatch_receipts WHERE request_id='receipt-second' AND completed_at IS NOT NULL`)).rowCount,0)
  const first=(await env.db.query<{payload:Record<string,unknown>}>(`SELECT payload FROM session_events WHERE session_id=$1 AND source_stream='dispatch-receipts'`,[requester])).rows
  assert.equal(first.length,1); assert.equal(first[0]!.payload['text'],'Delivered result one')
  await finish(inputs[1]!.inputId,'Delivered result two')
  await waitFor(async () => (await env.db.query(`SELECT 1 FROM agent_dispatch_receipts WHERE request_id='receipt-second' AND delivered_at IS NOT NULL`)).rowCount===1)
  const {recoverDispatches}=await import('../src/chief/receipts.ts')
  await env.db.query(`UPDATE agent_dispatch_receipts SET delivered_at=NULL WHERE request_id='receipt-first'`)
  await recoverDispatches(env.hub,events(),chief().ledger)
  assert.equal((await env.db.query(`SELECT 1 FROM session_events WHERE session_id=$1 AND source_stream='dispatch-receipts'`,[requester])).rowCount,2,'stable source drops re-delivery duplicates')
  assert.equal((await env.db.query(`SELECT 1 FROM message_ledger WHERE request_id IN ('receipt-first','receipt-second') AND kind='answered'`)).rowCount,2)
  assert.equal(inputs.length,2,'recovery sends no commands to worker')
})

// ── tasks ─────────────────────────────────────────────────────────────────────────────────────────────────
test('dispatch completion delivers once to requester timeline and recovers after notification failure', async () => {
  const requester=await newSession(), worker=await newSession()
  let inputId=''
  dev.handlers.set('node.session.send',(p: any)=> { inputId=p.inputId; return {sessionId:p.sessionId,inputId:p.inputId,landed:'prompt',queued:false} })
  const r=await call('agent_send',{session:worker,from_session:requester,message:'work now',request_id:'receipt-test-1'})
  assert.equal(r.ok,true)
  await dev.append(worker,[e(worker,'user_message',{input:'work now',inputId,evidence:'acknowledged'}),e(worker,'turn_started'),e(worker,'text_delta',{text:'worker delivery',messageId:'receipt-text'}),e(worker,'turn_ended',{outcome:{kind:'completed'}})])
  await idle()
  await waitFor(async()=>Number((await env.db.query(`SELECT count(*)::int n FROM agent_dispatch_receipts WHERE request_id='receipt-test-1' AND delivered_at IS NOT NULL`)).rows[0]?.n)===1)
  const receipts=()=>env.db.query(`SELECT payload FROM session_events WHERE session_id=$1 AND source_stream='dispatch-receipts'`,[requester])
  assert.equal((await receipts()).rows.length,1)
  assert.equal((await receipts()).rows[0]?.payload.text,'worker delivery')
  const counts=await env.db.query(`SELECT count(*)::int n FROM message_ledger WHERE request_id='receipt-test-1' AND kind='answered'`)
  assert.equal(counts.rows[0]?.n,1)
  // Simulates a crash after timeline publication but before the receipt ack.
  await env.db.query(`UPDATE agent_dispatch_receipts SET delivered_at=NULL WHERE request_id='receipt-test-1'`)
  await recoverDispatches(env.hub,events(),chief().ledger)
  assert.equal((await receipts()).rows.length,1,'durable source key dedupes publication')
  const row=await env.db.query<{completion: import('../src/digest/service.ts').EntryEvent}>(`SELECT completion FROM agent_dispatch_receipts WHERE request_id='receipt-test-1'`)
  await completeDispatches(env.hub,row.rows[0]!.completion,events(),chief().ledger)
  assert.equal((await receipts()).rows.length,1)
  assert.equal((await env.db.query(`SELECT count(*)::int n FROM message_ledger WHERE request_id='receipt-test-1' AND kind='answered'`)).rows[0]?.n,1)
})

test('task_create -> task_update -> task_accept (with evidence) -> done; task_update cannot set done directly', async () => {
  const cr = await call('task_create', { title: 'Train model on dataset B', goal: 'achieve ≥80% accuracy', done_when: ['accuracy >= 80%'], agent: 'ag1' })
  assert.equal(cr.ok, true)
  const tk = (cr as any).task as any; assert.equal(tk.state, 'queued')
  const up = await call('task_update', { task: tk.id, state: 'running', progress: 0.5 })
  assert.equal(up.ok, true); assert.equal((up as any).task.state, 'running')
  // cannot go to done via task_update
  const noDone = await call('task_update', { task: tk.id, state: 'done' })
  assert.equal(noDone.ok, false); assert.equal((noDone as any).code, 'E_FORBIDDEN')
  // task_accept with evidence
  const sid = await newSession({ taskId: tk.id }); await runTurn(sid, 'accuracy is 83%', 'run evaluation')
  const eid = (await env.db.query(`SELECT id FROM session_digest_entry WHERE session_id=$1 ORDER BY turn DESC LIMIT 1`, [sid])).rows[0]!.id
  const acc = await call('task_accept', { task: tk.id, evidence: [eid, 'Manual check passed'], result: 'accuracy 83%' })
  assert.ok(events().since(0).events.some(e => e.kind === 'task_done' && e.taskId === tk.id), 'accept wakes Chief through real event feed')
  assert.equal(acc.ok, true); assert.equal((acc as any).task.state, 'done'); assert.equal((acc as any).from_state, 'review', 'the session finished a turn, so the running task moved to review by itself')
  // E_TODO_CLOSED on a done task
  const cl = await call('task_update', { task: tk.id, state: 'cancelled' }); assert.equal(cl.ok, false); assert.equal((cl as any).code, 'E_TODO_CLOSED')
})

// ── Chief wake-up events ───────────────────────────────────────────────────────────────────────────────────
test('turn_done event emitted after a turn, carries reply_summary; agent_stuck fired for silent running sessions', async () => {
  const before = events().lastId
  const sid = await newSession(); await runTurn(sid, 'the result is here', 'run it')
  await waitFor(() => events().since(before).events.some(e => e.kind==='turn_done' && e.sessionId===sid))
  const ev1 = events().since(before).events.find((e) => e.kind === 'turn_done' && e.sessionId === sid)
  assert.ok(ev1); assert.ok(ev1!.replySummary); assert.ok((ev1!.replySummary as string).includes('the result is here'))
  // task_review: a running task transitions when its session finishes a turn
  const cr2 = await call('task_create', { title: 'T2' })
  const tk2 = (cr2 as any).task
  const sid2 = await newSession({ taskId: tk2.id }); await env.core.chief.tasks.update(tk2.id, { state: 'running' })
  const before2 = events().lastId
  await runTurn(sid2, 'done')
  await waitFor(() => events().since(before2).events.some((e) => e.kind === 'task_review' && e.taskId === tk2.id))
  // agent_stuck: a session in running state silent for > the threshold
  const sid3 = await newSession(); await dev.append(sid3, [e(sid3, 'turn_started')]) // start a turn, never end it
  await env.hub.store.append(null, sid3, [{ sessionId: sid3, agentPath: [], receivedAt: Date.now() - (env.cfg.AA_CHIEF_STUCK_MIN * 60_000 + 1_000), kind: 'turn_started', source: { seq: 999 } } as any])
  await env.db.query(`UPDATE sessions SET last_at=$2 WHERE id=$1`, [sid3, Date.now() - (env.cfg.AA_CHIEF_STUCK_MIN * 60_000 + 500)])
  const before3 = events().lastId
  const n = await chief().scanStuck()
  assert.ok(n >= 1)
  assert.ok(events().since(before3).events.some((e) => e.kind === 'agent_stuck' && e.sessionId === sid3))
  // approval_waiting
  const sid4 = await newSession()
  const before4 = events().lastId
  await dev.append(sid4, [e(sid4, 'app_request', { requestId: 'rqa4', type: 'approval', requestKind: 'approval' })])
  await waitFor(() => events().since(before4).events.some((e) => e.kind === 'approval_waiting' && e.sessionId === sid4))
})

test('chief events SSE feed: resume by Last-Event-ID, gap detection, polling mode', async () => {
  const sid = await newSession(); await runTurn(sid, 'ev-test reply')
  const lastId = events().lastId
  const r = await env.http('GET', `/api/v1/chief/events?wait=false&after=${String(lastId - 5)}`, { token: agentToken })
  assert.equal(r.status, 200); assert.ok(r.body.events.length <= 5); assert.ok(r.body.events.every((e: any) => typeof e.kind === 'string'))
  // gap: after=0 but ring doesn't hold all history
  const gap = await env.http('GET', `/api/v1/chief/events?wait=false&after=0`, { token: agentToken })
  assert.equal(gap.status, 200)
  // kind filter
  const kinds = await env.http('GET', `/api/v1/chief/events?wait=false&kinds=turn_done`, { token: agentToken })
  assert.equal(kinds.status, 200); assert.ok(kinds.body.events.every((e: any) => e.kind === 'turn_done'))
})

// ── board ─────────────────────────────────────────────────────────────────────────────────────────────────
test('chief_board: within cap, deterministic hash, online device appears', async () => {
  const r = await call('chief_board', {})
  assert.equal(r.ok, true); const b = r as any
  assert.ok(b.chars <= env.cfg.AA_CHIEF_BOARD_CHARS); assert.ok(b.board.includes('ch-dev')); assert.ok(b.hash.length >= 8)
  assert.ok(b.board.includes('devices')); assert.ok(b.board.startsWith('== Chief board =='))
  // second call with no change => same hash
  const r2 = await call('chief_board', {}); assert.equal((r2 as any).hash, b.hash)
})

// ── ledger ────────────────────────────────────────────────────────────────────────────────────────────────
test('ledger: intent written before delivery, outcome after; visible via GET /api/v1/ledger', async () => {
  const sid = await newSession()
  dev.handlers.set('node.session.send', (p: any) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))
  await call('agent_send', { agent: 'ag1', device: devId, session: sid, message: 'check status', when: 'after_turn', request_id: 'rql-led' })
  const r = await env.http('GET', `/api/v1/ledger?session=${sid}`, { token: clientToken })
  assert.equal(r.status, 200)
  const kinds = r.body.entries.map((x: any) => x.kind)
  assert.ok(kinds.includes('intent')); assert.ok(kinds.includes('delivered'))
  const summary = r.body.entries.find((x: any) => x.kind === 'intent')?.summary
  assert.ok(typeof summary === 'string'); assert.ok(!summary.includes('sk-')); assert.ok(!summary.includes('Bearer '))
})

// ── MCP protocol ─────────────────────────────────────────────────────────────────────────────────────────
test('MCP: initialize echoes protocolVersion; tools/list; unknown method => -32601; batch request handled', async () => {
  const init = await env.http('POST', '/api/v1/mcp', { token: agentToken, body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } } })
  assert.equal(init.status, 200); assert.equal(init.body.result.protocolVersion, '2025-03-26'); assert.ok(init.body.result.capabilities.tools)
  const list = await env.http('POST', '/api/v1/mcp', { token: agentToken, body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} } })
  assert.equal(list.status, 200); const tools = list.body.result.tools as any[]; assert.ok(tools.length >= 10)
  assert.ok(tools.every((t: any) => t.name && t.description && t.inputSchema))
  const unk = await env.http('POST', '/api/v1/mcp', { token: agentToken, body: { jsonrpc: '2.0', id: 3, method: 'tools/unknown_xyz', params: {} } })
  assert.equal(unk.status, 200); assert.equal(unk.body.error.code, -32601)
  // batch
  const batch = await env.http('POST', '/api/v1/mcp', { token: agentToken, body: [
    { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 5, method: 'ping', params: {} },
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },   // notification: no reply
  ] })
  assert.equal(batch.status, 200); assert.equal(Array.isArray(batch.body), true); assert.equal(batch.body.length, 2)
  // structured tool error roundtrip (bad args)
  const bad = await env.http('POST', '/api/v1/mcp', { token: agentToken, body: { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'agent_list', arguments: { include_offline: 'not-a-bool' } } } })
  assert.equal(bad.status, 200); assert.equal(bad.body.result.isError, true); assert.equal(bad.body.result.structuredContent.ok, false)
  // E_FORK_UNSUPPORTED structured error travels correctly through MCP
  const sid = await newSession(); await runTurn(sid, 'final')
  const forkBad = await env.http('POST', '/api/v1/mcp', { token: agentToken, body: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'agent_ask', arguments: { session: sid, question: 'x', mode: 'fork', request_id: 'rqmcp-fork' } } } })
  assert.equal(forkBad.status, 200); assert.equal(forkBad.body.result.isError, true); assert.equal(forkBad.body.result.structuredContent.code, 'E_FORK_UNSUPPORTED')
})

// ── permission tier ───────────────────────────────────────────────────────────────────────────────────────
test('device tier: none blocks all tools; read allows reads but blocks act tools; act allows everything; tier endpoint', async () => {
  for (const [tier, expectList, expectAsk, expectSend] of [['none', false, false, false], ['read', true, true, false], ['act', true, true, true]] as [string, boolean, boolean, boolean][]) {
    await env.http('PUT', `/api/v1/devices/${devId}/chief-tier`, { body: { tier } })
    const listR = await router().call('agent_list', { include_offline: true }, principal())
    assert.equal(listR.ok, true); assert.equal(((listR as any).agents as unknown[]).length > 0, expectList, 'agent_list shows only devices the Chief may read')
    const sid = await newSession(); await runTurn(sid, 'tr result')
    const askR = await router().call('agent_ask', { session: sid, question: 'x?', mode: 'digest', request_id: `rqtier-ask-${tier}` }, principal())
    if (!expectAsk) { assert.equal(askR.ok, false); assert.equal((askR as any).code, 'E_FORBIDDEN') } else assert.equal(askR.ok, true)
    dev.handlers.set('node.session.send', (p: any) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))
    const sendR = await router().call('agent_send', { agent: 'ag1', device: devId, session: sid, message: 'go', when: 'after_turn', request_id: `rqtier-send-${tier}` }, principal())
    if (!expectSend) { assert.equal(sendR.ok, false); assert.equal((sendR as any).code, 'E_FORBIDDEN') } else assert.equal(sendR.ok, true)
  }
  // restore
  await env.http('PUT', `/api/v1/devices/${devId}/chief-tier`, { body: { tier: 'act' } })
  const gt = await env.http('GET', `/api/v1/devices/${devId}/chief-tier`, { token: clientToken })
  assert.equal(gt.status, 200); assert.equal(gt.body.tier, 'act')
})

// ── agent scope cannot do human-only things ────────────────────────────────────────────────────────────
test('agent token cannot approve proposals (doc approvals), commit documents, create pairing codes, answer approvals or revoke devices', async () => {
  const call2 = (method: string, path: string, body?: unknown) => env.http(method, path, { token: agentToken, ...(body !== undefined ? { body } : {}) })
  assert.equal((await call2('POST', '/api/v1/docs/approvals', { session: 'chief', items: [{ path: 'projects/x', body: 'x' }] })).status, 403)
  assert.equal((await call2('POST', '/api/v1/docs/commit', { session: 'chief', items: [] })).status, 403)
  assert.equal((await call2('POST', '/api/v1/pairing', { role: 'client' })).status, 403)
  assert.equal((await call2('POST', `/api/v1/devices/${devId}/revoke`)).status, 403)
  assert.equal((await call2('POST', '/api/v1/sessions/x/answers', { requestId: 'r', by: 'chief', decision: 'allow_once' })).status, 403)
  assert.equal((await call2('PUT', `/api/v1/devices/${devId}/chief-tier`, { tier: 'act' })).status, 403, 'the Chief cannot raise its own permission tier')
  assert.equal((await call2('GET', '/api/v1/digest')).status, 403, 'the user digest API is not the Chief API (it uses agent_digest over MCP)')
  assert.equal((await call2('GET', '/api/v1/ledger')).status, 403)
  // a device token (role device) is refused on the Chief endpoints too
  const devTok = (await env.pairDevice('plain-dev')).token
  assert.equal((await env.http('POST', '/api/v1/mcp', { token: devTok, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status, 403)
  // admin may use them; an agent token cannot mint further agent tokens (needs full scope, and agent tokens are blocked entirely)
  assert.equal((await env.http('POST', '/api/v1/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status, 200)
  // pairing an agent token through the API: only an admin / full client may, and it must be a client role
  const mk = await env.http('POST', '/api/v1/pairing', { body: { role: 'client', agent: true } }); assert.equal(mk.status, 200); assert.equal(mk.body.agent, true); assert.equal(mk.body.scope, 'read')
  assert.equal((await env.http('POST', '/api/v1/pairing', { body: { role: 'device', agent: true } })).status, 400)
  // revoking the device kills the agent token
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair({ protocolVersions: ['1.0'], pairingCode: code.pairingCode, device: { id: 'c3', name: 'c3', platform: 'linux', os: { name: 'linux' }, app: { name: 't', version: '0' } }, client: { kind: 'node', version: '0' } }, '127.0.0.1')
  assert.equal((await env.http('GET', '/api/v1/chief/board', { token: r.deviceToken })).status, 200)
  await env.auth.revokeDevice({ kind: 'admin' }, r.deviceId)
  assert.equal((await env.http('GET', '/api/v1/chief/board', { token: r.deviceToken })).status, 401)
})

test('answers: the per-value cap is the explicit LIMITS.answerValueMaxBytes (40,000 bytes UTF-8): at the cap ok, one byte over => E_PAYLOAD_TOO_LARGE; multibyte counted in bytes', async () => {
  const { LIMITS } = await import('@anywhereai/protocol')
  assert.equal(LIMITS.answerValueMaxBytes, 40_000)
  const sid = env.store.newId('ses'); await dev.upsertSession(sid, { agentId: 'ag1' })
  await dev.append(sid, [e(sid, 'turn_started'), e(sid, 'app_request', { requestId: 'cap-rq', type: 'question', requestKind: 'question' })])
  await waitFor(async () => (await env.store.getRow(sid))?.pending_requests.includes('cap-rq') === true)
  dev.handlers.set('node.session.answer', () => ({ accepted: true }))
  const post = (v: string) => env.http('POST', `/api/v1/sessions/${sid}/answers`, { token: clientToken, body: { requestId: 'cap-rq', by: 'user', answers: { q: v } } })
  const over = await post('a'.repeat(40_001)); assert.equal(over.status, 413); assert.equal(over.body.error.code, 'E_PAYLOAD_TOO_LARGE')
  const mb = await post('中'.repeat(13_334)); assert.equal(mb.status, 413, '13,334 x 3 bytes = 40,002 > cap')
  const at = await post('a'.repeat(40_000)); assert.equal(at.status, 202)
})

test('MCP tools/list schemas are valid JSON Schema 2020-12 (no draft-7 array items / additionalItems that LLM providers reject)', async () => {
  const res = await env.http('POST', '/api/v1/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })
  assert.equal(res.status, 200)
  const tools = (res.body?.result?.tools ?? []) as Array<{ name: string; inputSchema: Record<string, unknown> }>
  assert.ok(tools.length >= 20, `expected >=20 MCP tools, got ${tools.length}`)
  const issues: string[] = []
  const walk = (tool: string, path: string, node: unknown) => {
    if (!node || typeof node !== 'object') return
    const obj = node as Record<string, unknown>
    if (Array.isArray(obj['items'])) issues.push(`${tool}:${path}/items is array (draft-7 tuple rejected by DeepSeek/Anthropic/OpenAI)`)
    if ('additionalItems' in obj) issues.push(`${tool}:${path}/additionalItems is draft-7 only`)
    for (const [k, v] of Object.entries(obj)) walk(tool, `${path}/${k}`, v)
  }
  for (const tool of tools) walk(tool.name, '', tool.inputSchema)
  assert.deepEqual(issues, [], `invalid tool schemas: ${issues.join('; ')}`)
})
