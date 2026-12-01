/**
 * Approval inbox push, reply notes on decisions, and model / effort selection for dispatched work.
 *  - candidates / proposals / acceptances are written outside any session timeline: the global mux must still say "inbox_changed";
 *  - a reply note travels to the executing agent on approve, and is kept as the reason on reject;
 *  - model / effort are checked against the device's real catalogue (agent_list exposes it; unknown values are refused with the options).
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import type { AgentCatalog } from '@anywhereai/protocol'
import { makeEnv, TestDevice, openSse, waitFor, type Env } from './helpers.ts'
import { checkModelEffort } from '../src/proposals/model-select.ts'
import { inboxBus } from '../src/extract/inbox-bus.ts'
import { proposalHash } from '../src/proposals/service.ts'
import { SourcesService } from '../src/sources/service.ts'

const CATALOG: AgentCatalog = {
  agentId: 'agent-1', canSwitch: true, source: 'runtime', model: 'fast',
  models: [
    { id: 'fast', name: 'Fast', efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' },
    { id: 'plain' },
  ],
}

let env: Env, dev: TestDevice, deviceId: string, clientToken: string
const opens: any[] = [], sends: any[] = []

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('mdl-dev'); deviceId = p.deviceId
  dev = new TestDevice(env, p.token, 'mdl-dev')
  dev.handlers.set('node.agent.catalog', () => CATALOG)
  dev.handlers.set('node.session.open', (q: any) => {
    opens.push(q)
    return { session: { id: q.sessionId, agentId: q.agentId, title: q.title ?? '', state: 'idle', startedBy: q.startedBy ?? 'you', writes: q.writes ?? false, ...(q.model ? { model: q.model } : {}), ...(q.effort ? { effort: q.effort } : {}) } }
  })
  dev.handlers.set('node.lease.acquire', (q: any) => ({ lease: { leaseId: 'l-' + String(q.sessionId), deviceId, cwd: q.cwd, sessionId: q.sessionId, acquiredAt: 1 } }))
  dev.handlers.set('node.lease.release', () => ({}))
  dev.handlers.set('node.session.send', (q: any) => { sends.push(q); return { sessionId: q.sessionId, inputId: q.inputId, landed: 'prompt', queued: false } })
  await dev.connect()
  clientToken = (await env.pairDevice('inbox-client', 'client', 'read')).token
})
after(async () => { dev.close(); await env.close() })

const mcp = async (name: string, args: unknown) =>
  (await env.http('POST', '/api/v1/mcp', { token: env.cfg.AA_ADMIN_TOKEN as string, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).body.result.structuredContent

const target = { mode: 'new' as const, agentId: 'agent-1', deviceId: '', cwd: '/tmp', permission: 'write' as const }
const seedProposal = async (id: string, message = '整理周报'): Promise<void> => {
  const tgt = { ...target, deviceId }
  await env.db.query(
    `INSERT INTO proposals(id, title, goal, done_when, target, message, side_effects, risk, content_hash, status, acceptance_mode, created_at, updated_at)
     VALUES ($1,'整理周报','汇总本周进展','["写入周报"]'::jsonb,$2::jsonb,$3,'[]'::jsonb,'low',$4,'pending','user',$5,$5)`,
    [id, JSON.stringify(tgt), message, proposalHash({ title: '整理周报', goal: '汇总本周进展', doneWhen: ['写入周报'], target: tgt, message, sideEffects: [] }), Date.now()])
}

test('checkModelEffort: real catalogue only; unknown model / unsupported effort name the real options', () => {
  assert.deepEqual(checkModelEffort(CATALOG, undefined, undefined), {})
  assert.deepEqual(checkModelEffort(CATALOG, 'fast', 'high'), { model: 'fast', effort: 'high' })
  assert.deepEqual(checkModelEffort(CATALOG, undefined, 'low'), { effort: 'low' }, 'effort alone is checked against the current model')
  assert.throws(() => checkModelEffort(CATALOG, 'gpt-x', undefined), (e: any) => e.code === 'E_VALIDATION' && e.details.models.join() === 'fast,plain')
  assert.throws(() => checkModelEffort(CATALOG, 'fast', 'turbo'), (e: any) => e.code === 'E_VALIDATION' && e.details.efforts.join() === 'low,high')
  assert.throws(() => checkModelEffort(CATALOG, 'plain', 'low'), (e: any) => e.code === 'E_VALIDATION' && e.details.efforts.length === 0)
  assert.throws(() => checkModelEffort({ ...CATALOG, models: [] }, 'fast', undefined), (e: any) => e.code === 'E_VALIDATION', 'an agent without a model list cannot be given one')
})

test('inboxBus coalesces a burst into one signal and never throws', async () => {
  let n = 0
  const off = inboxBus.subscribe(() => { n++ })
  const off2 = inboxBus.subscribe(() => { throw new Error('bad listener') })
  inboxBus.emit(); inboxBus.emit(); inboxBus.emit()
  await waitFor(() => n >= 1, 1000)
  await new Promise((r) => setTimeout(r, 120))
  off(); off2()
  assert.equal(n, 1)
})

test('rejecting a proposal pushes inbox_changed on the global mux and keeps the reply note as the reason', async () => {
  await seedProposal('prop_push_1')
  const sse = await openSse(env.base + '/api/v1/client/events', clientToken)
  try {
    assert.equal(sse.status, 200)
    const r = await env.http('POST', '/api/v1/proposals/prop_push_1/decide', { body: { action: 'reject', note: '这周先不做，下周一再提' } })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await waitFor(() => sse.msgs.some((m) => m.type === 'inbox_changed'), 3000)
  } finally { sse.abort() }
  const row = (await env.db.query<{ status: string; rejection_reason: string; decision_note: string }>(`SELECT status, rejection_reason, decision_note FROM proposals WHERE id='prop_push_1'`)).rows[0]
  assert.deepEqual(row, { status: 'rejected', rejection_reason: '这周先不做，下周一再提', decision_note: '这周先不做，下周一再提' })
})

test('approving with a note + model/effort: the note goes to the agent, the target keeps the validated choice, and the session opens with it', async () => {
  await seedProposal('prop_ok_1')
  opens.length = 0; sends.length = 0
  const r = await env.http('POST', '/api/v1/proposals/prop_ok_1/decide', { body: { action: 'approve', note: '优先写结论，别贴原始数据', model: 'fast', effort: 'high' } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.ok, true, JSON.stringify(r.body))
  assert.equal(opens.length, 1)
  assert.equal(opens[0].model, 'fast'); assert.equal(opens[0].effort, 'high')
  assert.equal(sends.length, 1)
  const text = JSON.stringify(sends[0])
  assert.ok(text.includes('整理周报') && text.includes('优先写结论，别贴原始数据'), text)
  const row = (await env.db.query<{ target: any; decision_note: string; status: string }>(`SELECT target, decision_note, status FROM proposals WHERE id='prop_ok_1'`)).rows[0]
  assert.equal(row?.target.model, 'fast'); assert.equal(row?.target.effort, 'high')
  assert.equal(row?.decision_note, '优先写结论，别贴原始数据')
  assert.equal(row?.status, 'dispatched')
})

test('approving with a model the device does not offer is refused and nothing is dispatched', async () => {
  await seedProposal('prop_bad_1')
  opens.length = 0
  const r = await env.http('POST', '/api/v1/proposals/prop_bad_1/decide', { body: { action: 'approve', model: 'does-not-exist' } })
  assert.notEqual(r.status, 200, JSON.stringify(r.body))
  assert.equal(opens.length, 0)
  assert.equal((await env.db.query<{ status: string }>(`SELECT status FROM proposals WHERE id='prop_bad_1'`)).rows[0]?.status, 'pending')
})

test('acceptance notes: accept carries the reply to the Super Agent wake event; reject keeps it as the reason', async () => {
  await seedProposal('prop_acc_1')
  const task = await env.core.chief.tasks.create('chief', { title: '整理周报', goal: 'g', doneWhen: ['d'] })
  await env.db.query(`UPDATE tasks SET state='review', result='done', proposal_id='prop_acc_1' WHERE id=$1`, [task.id])
  await env.db.query(`UPDATE proposals SET status='awaiting_acceptance', task_id=$1 WHERE id='prop_acc_1'`, [task.id])
  await env.db.query(`INSERT INTO acceptances(id, proposal_id, task_id, status, summary, created_at) VALUES ('acc_note_1','prop_acc_1',$1,'pending','ok',$2)`, [task.id, Date.now()])
  const before = env.core.chief.events.lastId
  const r = await env.http('POST', '/api/v1/acceptances/acc_note_1/decide', { body: { action: 'accept', note: '很好，下次也这样' } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const ev = env.core.chief.events.since(before).events.find((e) => e.kind === 'task_done')
  assert.ok(ev?.summary.includes('很好，下次也这样'), JSON.stringify(ev))
  assert.equal((await env.db.query<{ decision_note: string }>(`SELECT decision_note FROM acceptances WHERE id='acc_note_1'`)).rows[0]?.decision_note, '很好，下次也这样')
})

test('agent_list publishes the device catalogue; session_open / agent_send refuse values outside it and pass valid ones through', async () => {
  const list = await mcp('agent_list', {})
  const a = (list.agents as any[]).find((x) => x.id === 'agent-1')
  assert.equal(a.models.available, true)
  assert.deepEqual(a.models.models.map((m: any) => m.id), ['fast', 'plain'])
  assert.deepEqual(a.models.models[0].efforts, ['low', 'high'])
  assert.equal((await mcp('agent_list', { include_models: false })).agents[0].models, undefined)

  const bad = await mcp('agent_send', { agent: 'agent-1', open_only: true, model: 'nope' })
  assert.equal(bad.ok, false); assert.equal(bad.code, 'E_VALIDATION')
  const badEffort = await mcp('agent_send', { agent: 'agent-1', open_only: true, model: 'fast', effort: 'turbo' })
  assert.equal(badEffort.ok, false); assert.equal(badEffort.code, 'E_VALIDATION')

  opens.length = 0
  const ok = await mcp('agent_send', { agent: 'agent-1', open_only: true, model: 'fast', effort: 'high' })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(opens[0].model, 'fast'); assert.equal(opens[0].effort, 'high')

  opens.length = 0; sends.length = 0
  const sent = await mcp('agent_send', { agent: 'agent-1', session: 'new', message: 'hi', model: 'plain', request_id: 'rq-model-1' })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  assert.equal(opens[0].model, 'plain'); assert.equal(opens[0].effort, undefined)
  const existing = await mcp('agent_send', { agent: 'agent-1', session: sent.session_id, message: 'again', model: 'fast', request_id: 'rq-model-2' })
  assert.equal(existing.ok, false); assert.equal(existing.code, 'E_VALIDATION')
})

test('proposal_create validates model / effort against the device catalogue', async () => {
  const created = await new SourcesService(env.db).create({ kind: 'wechat', name: '模型测试来源', cloudAnalysis: true, monitoring: { mode: 'selected', targets: [{ id: 'wechat:group:g1', kind: 'group', label: 'g', enabled: true, note: '' }] } })
  const insert = async (id: string): Promise<void> => {
    await env.db.query(`INSERT INTO candidates(id, source_id, kind, title, payload, confidence, evidence, dedupe, status, idempotency_key, created_at, expires_at)
      VALUES ($1,$2,'task','写周报','{"goal":"g","doneWhen":["d"]}'::jsonb,0.9,'[]'::jsonb,'{"hits":[],"action":"new"}'::jsonb,'pending',$1,$3,$4)`, [id, created.source.id, Date.now(), Date.now() + 1e9])
  }
  await insert('cand_model_bad'); await insert('cand_model_ok')
  const base = { feasible: true, message: '写周报', goal: 'g', done_when: ['d'], risk: 'low' }
  const bad = await mcp('proposal_create', { ...base, candidate: 'cand_model_bad', target: { mode: 'new', agent: 'agent-1', device: deviceId, model: 'nope' } })
  assert.equal(bad.ok, false); assert.equal(bad.code, 'E_VALIDATION')
  const ok = await mcp('proposal_create', { ...base, candidate: 'cand_model_ok', target: { mode: 'new', agent: 'agent-1', device: deviceId, model: 'fast', effort: 'low' } })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(ok.proposal.target.model, 'fast'); assert.equal(ok.proposal.target.effort, 'low')
})
