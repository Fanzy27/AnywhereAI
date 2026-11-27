/** Extraction pipeline: windows → candidates → approval → documents/todos; task candidates → proposal → delivery gate. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, nodeHello, stopShared, type Env } from './helpers.ts'
import { SourcesService } from '../src/sources/service.ts'
import { commit } from '../src/docs/commit.ts'
import { getDoc } from '../src/docs/query.ts'
import { buildWindows, claimWindow, completeWindow, windowEvents } from '../src/extract/windows.ts'
import { insertCandidates, applyCandidate } from '../src/extract/candidates.ts'
import { loadStructure, vaultOverviewText, buildVaultOverview } from '../src/extract/structure.ts'
import { loadPolicy, savePolicy } from '../src/extract/policy.ts'
import { ExtractionWorker } from '../src/extract/worker.ts'
import { sweepAcceptances, proposalHash } from '../src/proposals/service.ts'
import { LlmClient } from '../src/extract/llm.ts'
import { createRootLogger } from '../src/util/logger.ts'

let env: Env
let svc: SourcesService
let temp: string
const day = '2026-11-20'
const T0 = Date.parse('2026-11-20T10:00:00+08:00')

const noteDoc = (title: string): string => `---\ntype: note\ncreated: ${day}\n---\n# ${title}\n\n## 记录\n\n`
const tasksDoc = (): string => `---\ntype: tasks\ncreated: ${day}\n---\n# 待办\n\n## 待办\n`

const seedDocs = async (): Promise<void> => {
  const r = await commit({ session: 'ui', lang: 'zh', source: 'human', description: 'seed', writes: [
    { path: 'knowledge/monitor', body: noteDoc('监控测试'), base_revision: 0 },
    { path: 'inbox/tasks', body: tasksDoc(), base_revision: 0 },
  ] }, { db: env.db, log: env.core.hub.log })
  assert.equal(r.ok, true, JSON.stringify(r))
}

const makeSource = async (name: string): Promise<{ id: string; token: string }> => {
  const created = await svc.create({
    kind: 'wechat', name, cloudAnalysis: true,
    monitoring: { mode: 'selected', targets: [
      { id: 'wechat:group:g1', kind: 'group', label: '项目群', enabled: true, note: '关注交付时间' },
    ] },
  })
  return { id: created.source.id, token: created.token }
}

const ingest = async (sourceToken: string, events: { externalId: string; occurredAt: string; text: string; subject?: boolean }[]): Promise<void> => {
  const batch = { events: events.map((e) => ({
    externalId: e.externalId, occurredAt: e.occurredAt, kind: 'message', actor: '张三', conversation: '项目群',
    text: e.text, ...(e.subject === false ? {} : { subject: { id: 'wechat:group:g1', kind: 'group', label: '项目群' } }),
  })) }
  // ingest takes the source id; resolve it from the token like the real bridge does
  const id = await svc.tokenSource(sourceToken)
  const r = await svc.ingest(id, batch)
  assert.ok(r.accepted >= 0)
}

const fakeLlm = (responses: ((body: { messages: { role: string; content: string }[] }) => unknown)[]): LlmClient => {
  let i = 0
  const f = (async (_url: string, init?: { body?: string }): Promise<Response> => {
    const body = JSON.parse(init?.body ?? '{}') as { messages: { role: string; content: string }[] }
    const pick = responses[Math.min(i, responses.length - 1)]
    i++
    const json = pick?.(body) ?? {}
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(json) } }], usage: { prompt_tokens: 10, completion_tokens: 5 }, model: 'fake' }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return new LlmClient({ baseUrl: 'http://fake.local/v1', apiKey: 'test-key', model: 'fake', fetch: f })
}

const isolateWindows = async (sourceId: string): Promise<void> => {
  await env.db.query(`UPDATE source_windows SET state='done' WHERE source_id <> $1 AND state IN ('closed','processing')`, [sourceId])
}
const workerOf = (llm: LlmClient): ExtractionWorker => new ExtractionWorker({
  db: env.db, log: createRootLogger({ level: 'silent' }), cfg: env.cfg, hub: env.hub, tasks: env.core.chief.tasks, events: env.core.chief.events, llm,
})

before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'aa-extract-'))
  env = await makeEnv({ AA_DATA_DIR: join(temp, 'data'), AA_EXTRACT_SCREEN: 'false' })
  svc = new SourcesService(env.db)
  await seedDocs()
})
after(async () => {
  await env.close()
  await stopShared()
  if (temp) await rm(temp, { recursive: true, force: true })
})

test('windows: idle gap and size split, idempotent rebuild, claim/complete queue', async () => {
  const src = await makeSource('窗口来源')
  await ingest(src.token, [
    { externalId: 'w1', occurredAt: new Date(T0).toISOString(), text: '周四下午两点对一下 rebuttal' },
    { externalId: 'w2', occurredAt: new Date(T0 + 60_000).toISOString(), text: '我整理一下提纲' },
    { externalId: 'w3', occurredAt: new Date(T0 + 45 * 60_000).toISOString(), text: '下周一把材料发给张三' },
  ])
  const built = await buildWindows(env.db, { idleMinutes: 10, maxEvents: 50 }, T0 + 24 * 3600_000)
  assert.equal(built.created, 2)
  const rows = (await env.db.query<{ id: string; event_count: number; closed_reason: string; from_event_id: number; to_event_id: number }>(
    `SELECT id, event_count, closed_reason, from_event_id, to_event_id FROM source_windows WHERE source_id=$1 ORDER BY from_event_id`, [src.id])).rows
  assert.deepEqual(rows.map((r) => [r.event_count, r.closed_reason]), [[2, 'idle'], [1, 'idle']])
  assert.equal(rows[0]?.to_event_id, rows[0]!.from_event_id + 1)
  assert.equal((await buildWindows(env.db, { idleMinutes: 10, maxEvents: 50 }, T0 + 24 * 3600_000)).created, 0)
  const claimed = await claimWindow(env.db, T0 + 24 * 3600_000)
  assert.equal(claimed?.state, 'processing')
  assert.equal(claimed?.attempts, 1)
  const events = claimed ? await windowEvents(env.db, claimed) : []
  assert.equal(events.length, claimed!.event_count)
  await completeWindow(env.db, claimed!.id, 'done')
  assert.equal((await env.db.query<{ state: string }>(`SELECT state FROM source_windows WHERE id=$1`, [claimed!.id])).rows[0]?.state, 'done')
})

test('doc_patch candidate: evidence verified, approval writes through commit, replay is idempotent and similar candidate stays pending', async () => {
  const src = await makeSource('文档来源')
  await ingest(src.token, [{ externalId: 'd1', occurredAt: new Date(T0).toISOString(), text: '张三确认周四 14:00 对齐 rebuttal，需要准备提纲' }])
  await buildWindows(env.db, { idleMinutes: 10 }, T0 + 3600_000)
  // isolate: earlier tests left their own queued windows behind
  await env.db.query(`UPDATE source_windows SET state='done' WHERE source_id <> $1 AND state IN ('closed','processing')`, [src.id])
  const win = await claimWindow(env.db, T0 + 3600_000)
  assert.ok(win)
  assert.equal(win!.source_id, src.id)
  const events = await windowEvents(env.db, win!)
  const structure = await loadStructure(env.db, {})
  const draft = {
    kind: 'doc_patch' as const, title: '张三确认周四对齐', confidence: 0.9,
    evidence: [{ sourceId: src.id, externalId: events[0]!.external_id, quote: '周四 14:00 对齐 rebuttal' }],
    target: { path: 'knowledge/monitor', section: '## 记录', base_revision: 1 },
    patch: { op: 'append' as const, text: '- 2026-11-20 张三确认周四 14:00 对齐 rebuttal（来源：项目群）' },
    why: '明确时间承诺',
  }
  const ins = await insertCandidates({ db: env.db, sourceId: src.id, windowId: win!.id, sourceKind: 'wechat', events, structure }, [draft])
  assert.equal(ins.inserted.length, 1)
  const cand = ins.inserted[0]!
  assert.equal(cand.status, 'pending')
  assert.equal(cand.evidence.length, 1)

  const before = await getDoc(env.db, 'knowledge/monitor')
  const decided = await env.http('POST', `/api/v1/candidates/${cand.id}/decide`, { body: { action: 'approve' } })
  assert.equal(decided.status, 200, JSON.stringify(decided.body))
  assert.ok(decided.body.changesetId)
  const after = await getDoc(env.db, 'knowledge/monitor')
  assert.match(after!.body, /张三确认周四 14:00 对齐 rebuttal/)
  assert.equal(after!.revision, (before?.revision ?? 0) + 1)
  const applied = (await env.db.query<{ status: string; applied_changeset_id: string }>(`SELECT status, applied_changeset_id FROM candidates WHERE id=$1`, [cand.id])).rows[0]!
  assert.equal(applied.status, 'applied')

  // replay the exact same window draft: idempotency key prevents a duplicate DB row
  const again = await insertCandidates({ db: env.db, sourceId: src.id, windowId: win!.id, sourceKind: 'wechat', events, structure }, [draft])
  assert.equal(again.inserted.length, 0)
  assert.equal(again.alreadyStored, 1)

  // a distinct candidate with high character-bigram overlap is NOT auto-suppressed; it stays pending with informational similarity hits
  const similarCand = await insertCandidates({ db: env.db, sourceId: src.id, windowId: win!.id, sourceKind: 'wechat', events, structure }, [{ ...draft, title: '张三确认周四对齐（补充）' }])
  assert.equal(similarCand.inserted.length, 1)
  assert.equal(similarCand.inserted[0]?.status, 'pending')
  assert.ok((similarCand.inserted[0]?.dedupe?.hits.length ?? 0) >= 1)
})

test('todo candidate lands in the existing tasks document and is not suppressed by bigram similarity', async () => {
  const src = await makeSource('待办来源')
  await ingest(src.token, [{ externalId: 't1', occurredAt: new Date(T0).toISOString(), text: '把接口文档补一下发给我' }])
  await buildWindows(env.db, { idleMinutes: 10 }, T0 + 3600_000)
  const win = await claimWindow(env.db, T0 + 3600_000)
  const events = await windowEvents(env.db, win!)
  const structure = await loadStructure(env.db, {})
  const draft = {
    kind: 'todo' as const, title: '补接口文档', confidence: 0.82,
    evidence: [{ sourceId: src.id, externalId: events[0]!.external_id, quote: '把接口文档补一下发给我' }],
    target: { path: 'inbox/tasks', section: '## 待办', base_revision: 1 },
    line: { text: '补接口文档并发给张三', prio: 'high' as const }, why: '明确请求',
  }
  const ins = await insertCandidates({ db: env.db, sourceId: src.id, windowId: win!.id, sourceKind: 'wechat', events, structure }, [draft])
  assert.equal(ins.inserted.length, 1)
  const cand = ins.inserted[0]!
  const decided = await env.http('POST', `/api/v1/candidates/${cand.id}/decide`, { body: { action: 'approve' } })
  assert.equal(decided.status, 200, JSON.stringify(decided.body))
  const doc = await getDoc(env.db, 'inbox/tasks')
  assert.match(doc!.body, /- \[ \] 补接口文档并发给张三/)
  const similarTodo = await insertCandidates({ db: env.db, sourceId: src.id, windowId: win!.id, sourceKind: 'wechat', events, structure }, [{ ...draft, title: '补接口文档（跟进）' }])
  assert.equal(similarTodo.inserted.length, 1)
  assert.equal(similarTodo.inserted[0]?.status, 'pending')
})

test('policy: daily preset auto-applies a knowledge append; system targets are refused', async () => {
  const src = await makeSource('策略来源')
  const put = await env.http('PUT', `/api/v1/sources/${src.id}/policy`, { body: { preset: 'daily' } })
  assert.equal(put.status, 200, JSON.stringify(put.body))
  const policy = await loadPolicy(env.db, src.id)
  assert.equal(policy.defaultLevel, 'approve')
  assert.ok(policy.rules.some((r) => r.zone === 'knowledge' && r.level === 'auto_append'))

  await ingest(src.token, [{ externalId: 'p1', occurredAt: new Date(T0).toISOString(), text: '项目决定改用 SQLite 做本地缓存' }])
  await buildWindows(env.db, { idleMinutes: 10 }, T0 + 3600_000)
  await isolateWindows(src.id)
  const draft = {
    kind: 'doc_patch' as const, title: '技术决策：本地缓存用 SQLite', confidence: 0.92,
    evidence: [{ sourceId: src.id, externalId: 'p1', quote: '项目决定改用 SQLite 做本地缓存' }],
    target: { path: 'knowledge/monitor', section: '## 记录', base_revision: 2 },
    patch: { op: 'append' as const, text: '- 2026-11-20 决定本地缓存改用 SQLite' },
    why: '技术决策',
  }
  const llm = fakeLlm([() => ({ candidates: [draft] })])
  const worker = workerOf(llm)
  const r = await worker.runOnce({ maxWindows: 1 })
  assert.ok(r.windows >= 1, JSON.stringify(r))
  const rows = (await env.db.query<{ status: string; kind: string }>(`SELECT status, kind FROM candidates WHERE source_id=$1 ORDER BY created_at DESC`, [src.id])).rows
  assert.equal(rows[0]?.status, 'applied', JSON.stringify(rows))
  const doc = await getDoc(env.db, 'knowledge/monitor')
  assert.match(doc!.body, /决定本地缓存改用 SQLite/)

  // system/AGENTS.md can never be a target
  const forbidden = await insertCandidates({ db: env.db, sourceId: src.id, windowId: '', sourceKind: 'wechat', events: [], structure: await loadStructure(env.db, {}), verifyEvidence: false }, [{
    kind: 'doc_patch', title: '改系统文档', confidence: 0.99, evidence: [{ sourceId: src.id, externalId: 'p1', quote: 'x' }],
    target: { path: 'system/nav', section: '## core', base_revision: 1 }, patch: { op: 'append', text: '- bad' }, why: '',
  }])
  assert.equal(forbidden.inserted.length, 0)
})

test('task candidate wakes Anywhere; Anywhere writes the proposal; approval runs it; acceptance wakes Anywhere again', async () => {
  const src = await makeSource('任务来源')
  await ingest(src.token, [{ externalId: 'k1', occurredAt: new Date(T0).toISOString(), text: '帮我准备周四 rebuttal 的对齐材料' }])
  await buildWindows(env.db, { idleMinutes: 10 }, T0 + 3600_000)
  await isolateWindows(src.id)
  const draft = {
    kind: 'task' as const, title: '准备 rebuttal 对齐材料', confidence: 0.8,
    evidence: [{ sourceId: src.id, externalId: 'k1', quote: '准备周四 rebuttal 的对齐材料' }],
    goal: '汇总审稿人意见并生成一页提纲', doneWhen: ['提纲写入 rebuttal 文档'], sideEffectsHint: [{ kind: 'doc_write' as const, detail: 'projects/paper-a/rebuttal' }], why: '明确请求',
  }
  const llm = fakeLlm([() => ({ candidates: [draft] })])
  const worker = workerOf(llm)
  const r = await worker.runOnce({ maxWindows: 1 })
  assert.equal(r.proposals, 0, 'core must NOT auto-assess any more: Anywhere decides')
  const cand = (await env.db.query<{ id: string; status: string }>(`SELECT id, status FROM candidates WHERE source_id=$1 AND kind='task'`, [src.id])).rows[0]
  assert.ok(cand)
  assert.equal(cand.status, 'pending')
  // the wake event carries the candidate id
  const woke = env.core.chief.events.since(0).events.filter((e) => e.kind === 'task_candidate')
  assert.equal(woke.length, 1, JSON.stringify(woke))
  assert.equal((woke[0] as { details?: { candidateId?: string } }).details?.candidateId, cand.id)

  // Anywhere's turn: read pending candidates, then write the "assign an agent" proposal through MCP
  const admin = env.cfg.AA_ADMIN_TOKEN as string
  const pending = await mcp(admin, { method: 'tools/call', params: { name: 'candidates_pending', arguments: { kind: 'task' } } })
  assert.equal(pending.body.result.structuredContent.candidates.length, 1)
  const created = await mcp(admin, { method: 'tools/call', params: { name: 'proposal_create', arguments: {
    candidate: cand.id, feasible: true, reason: '同一目录的会话在，派给本机 agent',
    target: { mode: 'new', agent: 'agent-1', device: 'dev-1', cwd: '/tmp', permission: 'write', title: 'rebuttal' },
    message: '来源：项目群。任务：准备 rebuttal 对齐材料', goal: '提纲', done_when: ['提纲写入'],
    side_effects: [{ kind: 'doc_write', detail: 'projects/paper-a/rebuttal' }], budget: { tokens: 1000, minutes: 5 }, risk: 'low',
  } } })
  assert.equal(created.body.result.structuredContent.ok, true, JSON.stringify(created.body.result.structuredContent))
  const propId = created.body.result.structuredContent.proposal.id as string
  assert.equal((await env.db.query<{ status: string }>(`SELECT status FROM candidates WHERE id=$1`, [cand.id])).rows[0]?.status, 'approved')

  // approving the proposal creates the task; dispatch fails here (no such device) and stays approved for retry
  const decided = await env.http('POST', `/api/v1/proposals/${propId}/decide`, { body: { action: 'approve' } })
  assert.equal(decided.status, 200, JSON.stringify(decided.body))
  assert.equal(decided.body.ok, false)
  const task = (await env.db.query<{ id: string; state: string }>(`SELECT id, state FROM tasks WHERE proposal_id=$1`, [propId])).rows[0]
  assert.ok(task)

  // delivery gate: user accepts → task_done wake event for Anywhere
  const before = env.core.chief.events.lastId
  await env.db.query(`UPDATE tasks SET state='review', result=$2 WHERE id=$1`, [task.id, '提纲已生成'])
  await env.db.query(`UPDATE proposals SET status='awaiting_acceptance' WHERE id=$1`, [propId])
  await env.db.query(`INSERT INTO acceptances(id, proposal_id, task_id, status, summary, created_at) VALUES ('acc_test',$1,$2,'pending',$3,$4)`, [propId, task.id, '提纲已生成', Date.now()])
  const acc = await env.http('POST', '/api/v1/acceptances/acc_test/decide', { body: { action: 'accept' } })
  assert.equal(acc.status, 200, JSON.stringify(acc.body))
  assert.equal((await env.db.query<{ status: string }>(`SELECT status FROM proposals WHERE id=$1`, [propId])).rows[0]?.status, 'done')
  assert.equal((await env.db.query<{ state: string }>(`SELECT state FROM tasks WHERE id=$1`, [task.id])).rows[0]?.state, 'done')
  const wakes = env.core.chief.events.since(before).events
  assert.ok(wakes.some((e) => e.kind === 'task_done' && e.taskId === task.id), JSON.stringify(wakes))

  // auto-accept path (declared at approval time) also wakes Anywhere through the sweep
  const autoTask = await env.core.chief.tasks.create('chief', { title: '整理会议纪要', goal: '写进知识库', doneWhen: ['纪要已写入'] })
  await env.db.query(`UPDATE tasks SET state='review', result='纪要已写入 knowledge/monitor' WHERE id=$1`, [autoTask.id])
  await env.db.query(
    `INSERT INTO proposals(id, title, goal, done_when, target, message, side_effects, risk, content_hash, status, task_id, acceptance_mode, created_at, updated_at)
     VALUES ('prop_auto','整理会议纪要','写进知识库','["纪要已写入"]'::jsonb,'{"mode":"new"}'::jsonb,'x','[{"kind":"doc_write","detail":"knowledge/monitor"}]'::jsonb,'low',$1,'running',$2,'auto',$3,$3)`,
    [proposalHash({ title: '整理会议纪要', goal: '写进知识库', doneWhen: ['纪要已写入'], target: { mode: 'new' }, message: 'x', sideEffects: [{ kind: 'doc_write', detail: 'knowledge/monitor' }] }), autoTask.id, Date.now()])
  const beforeAuto = env.core.chief.events.lastId
  await sweepAcceptances({ db: env.db, hub: env.hub, tasks: env.core.chief.tasks, events: env.core.chief.events }, Date.now())
  assert.equal((await env.db.query<{ status: string }>(`SELECT status FROM proposals WHERE id='prop_auto'`)).rows[0]?.status, 'done')
  assert.ok(env.core.chief.events.since(beforeAuto).events.some((e) => e.kind === 'task_done' && e.taskId === autoTask.id))

  // "add to my todo" proposal: Anywhere converts a task candidate instead of assigning an agent
  const structure = await loadStructure(env.db, {})
  const win = (await env.db.query<import('../src/extract/windows.ts').WindowRow>(`SELECT * FROM source_windows WHERE source_id=$1 ORDER BY closed_at DESC LIMIT 1`, [src.id])).rows[0]
  const evs = win ? await windowEvents(env.db, win) : []
  const second = await insertCandidates({ db: env.db, sourceId: src.id, windowId: win?.id ?? '', sourceKind: 'wechat', events: evs, structure }, [{
    kind: 'task', title: '跟进张三的接口文档', confidence: 0.7,
    evidence: [{ sourceId: src.id, externalId: evs[0]?.external_id ?? 'k1', quote: '准备周四 rebuttal 的对齐材料' }],
    goal: '等张三提供接口文档后跟进', doneWhen: ['收到文档'], sideEffectsHint: [], why: '需要等外部输入',
  }])
  const secondId = second.inserted[0]?.id
  assert.ok(secondId)
  const toTodo = await mcp(admin, { method: 'tools/call', params: { name: 'candidate_to_todo', arguments: { candidate: secondId, reason: '需要等张三，先记到待办' } } })
  const todoBody = toTodo.body.result.structuredContent
  assert.equal(todoBody.ok, true, JSON.stringify(todoBody))
  assert.equal((await env.db.query<{ status: string }>(`SELECT status FROM candidates WHERE id=$1`, [secondId])).rows[0]?.status, 'superseded')
  const todoCand = (await env.db.query<{ kind: string; status: string }>(`SELECT kind, status FROM candidates WHERE id=$1`, [todoBody.todoCandidate.id])).rows[0]
  assert.deepEqual(todoCand, { kind: 'todo', status: 'pending' })
})

test('fallback AA_MONITOR_ASSESS=worker: core assesses the task candidate itself (no Chief runtime)', async () => {
  const local = await mkdtemp(join(tmpdir(), 'aa-extract-fb-'))
  const e2 = await makeEnv({ AA_DATA_DIR: join(local, 'data'), AA_EXTRACT_SCREEN: 'false', AA_MONITOR_ASSESS: 'worker' })
  try {
    await commit({ session: 'ui', lang: 'zh', source: 'human', description: 'seed', writes: [{ path: 'knowledge/fb', body: noteDoc('fallback'), base_revision: 0 }] }, { db: e2.db, log: e2.core.hub.log })
    const svc2 = new SourcesService(e2.db)
    const created = await svc2.create({ kind: 'wechat', name: 'fallback', cloudAnalysis: true, monitoring: { mode: 'selected', targets: [{ id: 'wechat:group:g1', kind: 'group', label: 'g', enabled: true, note: '' }] } })
    await svc2.ingest(created.source.id, { events: [{ externalId: 'f1', occurredAt: new Date(T0).toISOString(), kind: 'message', actor: 'a', conversation: 'c', text: '帮我整理一下会议纪要', subject: { id: 'wechat:group:g1', kind: 'group', label: 'g' } }] })
    await buildWindows(e2.db, { idleMinutes: 10 }, T0 + 3600_000)
    const llm = fakeLlm([
      () => ({ candidates: [{ kind: 'task', title: '整理会议纪要', confidence: 0.8, evidence: [{ sourceId: created.source.id, externalId: 'f1', quote: '整理一下会议纪要' }], goal: '纪要', doneWhen: ['纪要写好'], sideEffectsHint: [], why: '' }] }),
      (body) => {
        const m = /候选 id：(cand_[A-Za-z0-9_-]+)/.exec(body.messages.map((x) => x.content).join('\n'))
        return { assessments: [{ candidateId: m?.[1] ?? 'cand_x', feasible: true, target: { mode: 'new', agentId: 'agent-1', deviceId: 'dev-1' }, reason: 'ok', message: '整理会议纪要', goal: '纪要', doneWhen: ['纪要写好'], sideEffects: [], budget: { tokens: 100 }, risk: 'low' }] }
      },
    ])
    const w = new ExtractionWorker({ db: e2.db, log: createRootLogger({ level: 'silent' }), cfg: e2.cfg, hub: e2.hub, tasks: e2.core.chief.tasks, events: e2.core.chief.events, llm })
    const r = await w.runOnce({ maxWindows: 1 })
    assert.equal(r.proposals, 1, JSON.stringify(r))
    const prop = (await e2.db.query<{ status: string }>(`SELECT status FROM proposals`)).rows[0]
    assert.equal(prop?.status, 'pending')
  } finally {
    await e2.close()
    await rm(local, { recursive: true, force: true })
  }
})

test('analysis status endpoint reflects configuration and pending windows', async () => {
  const src = await makeSource('状态来源')
  await ingest(src.token, [{ externalId: 's1', occurredAt: new Date(T0).toISOString(), text: '状态检查' }])
  await buildWindows(env.db, { idleMinutes: 10 }, T0 + 3600_000)
  const st = await env.http('GET', `/api/v1/sources/${src.id}/analysis`)
  assert.equal(st.status, 200, JSON.stringify(st.body))
  assert.equal(st.body.sourceId, src.id)
  assert.equal(typeof st.body.configured, 'boolean')
  assert.ok(st.body.pendingWindows >= 1)
  const policy = await env.http('GET', `/api/v1/sources/${src.id}/policy`)
  assert.equal(policy.status, 200)
  assert.equal(policy.body.policy.defaultLevel, 'approve')
})

const BOT_TOOLS = ['source_window_get', 'source_query', 'candidate_write', 'window_skip', 'notify_anywhere']

const agentToken = async (agentId: string): Promise<string> => {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true, agentId })
  const r = await env.auth.pair({ protocolVersions: ['1.0'], pairingCode: code.pairingCode, device: { id: 'local-bot', name: 'bot', platform: 'linux', os: { name: 'linux' }, app: { name: 't', version: '0' } }, client: { kind: 'node', version: '0' } }, '127.0.0.1')
  return r.deviceToken
}
const mcp = async (token: string, body: unknown): Promise<{ status: number; body: any }> => env.http('POST', '/api/v1/mcp', { token, body: { jsonrpc: '2.0', id: 1, ...(body as object) } })

test('monitor bot: tool policy fail-closed, no vault_* MCP tools, source_window_get carries vault_overview + similar_docs, candidate_write + notify_anywhere', async () => {
  const bot = await agentToken('bot_monitor')
  // no policy rows yet: the bound bot sees nothing and may call nothing
  const emptyList = await mcp(bot, { method: 'tools/list' })
  assert.equal(emptyList.status, 200, JSON.stringify(emptyList.body))
  assert.deepEqual(emptyList.body.result.tools, [])
  const denied = await mcp(bot, { method: 'tools/call', params: { name: 'agent_list', arguments: {} } })
  assert.equal(denied.body.result.structuredContent.ok, false)
  assert.equal(denied.body.result.structuredContent.code, 'E_TOOL_NOT_DECLARED')

  // grant the monitor surface (even a legacy vault_read row must never expose removed vault_* MCP tools)
  for (const toolName of [...BOT_TOOLS, 'vault_map', 'vault_read']) {
    await env.db.query(`INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ('bot_monitor',$1,true,$2)`, [toolName, Date.now()])
  }
  const list = await mcp(bot, { method: 'tools/list' })
  assert.deepEqual(list.body.result.tools.map((t: { name: string }) => t.name).sort(), [...BOT_TOOLS].sort())
  const removedVault = await mcp(bot, { method: 'tools/call', params: { name: 'vault_read', arguments: { path: 'inbox/tasks' } } })
  assert.equal(removedVault.body.result.structuredContent.code, 'E_UNSUPPORTED_METHOD')

  // a real window: ingest → build → claim (processing) → read via tool → write candidates via tool
  const src = await makeSource('MCP 来源')
  await ingest(src.token, [{ externalId: 'm1', occurredAt: new Date(T0).toISOString(), text: '周四下午三点和张三过一下接口设计' }])
  await buildWindows(env.db, { idleMinutes: 10 }, T0 + 3600_000)
  // isolate: earlier tests left their own queued windows behind
  await env.db.query(`UPDATE source_windows SET state='done' WHERE source_id <> $1 AND state IN ('closed','processing')`, [src.id])
  const win = await claimWindow(env.db, T0 + 3600_000)
  assert.ok(win)
  assert.equal(win!.source_id, src.id)
  const got = await mcp(bot, { method: 'tools/call', params: { name: 'source_window_get', arguments: { window: win!.id } } })
  const winBody = got.body.result.structuredContent
  assert.equal(winBody.ok, true, JSON.stringify(winBody))
  assert.equal(winBody.events.length, 1)
  assert.match(winBody.events[0].text, /接口设计/)
  assert.match(String(winBody.vault_overview ?? ''), /== Vault overview ==/)
  assert.match(String(winBody.vault_overview ?? ''), /inbox\/tasks/)
  assert.ok(Array.isArray(winBody.todo_docs) && winBody.todo_docs.some((d: { path: string }) => d.path === 'inbox/tasks'))
  assert.ok(Array.isArray(winBody.similar_docs))

  const wrote = await mcp(bot, { method: 'tools/call', params: { name: 'candidate_write', arguments: { window: win!.id, candidates: [{
    kind: 'todo', title: '和张三过接口设计', confidence: 0.8,
    evidence: [{ sourceId: src.id, externalId: winBody.events[0].id, quote: '和张三过一下接口设计' }],
    target: { path: 'inbox/tasks', section: '## 待办', base_revision: 0 },
    line: { text: '和张三过接口设计' }, why: '约定会议',
  }] } } })
  assert.equal(wrote.body.result.structuredContent.ok, true, JSON.stringify(wrote.body.result.structuredContent))
  assert.equal(wrote.body.result.structuredContent.accepted, 1)
  assert.equal((await env.db.query<{ state: string }>(`SELECT state FROM source_windows WHERE id=$1`, [win!.id])).rows[0]?.state, 'done')

  // notify_anywhere lands on the Chief board (and is marked read by that read)
  const note = await mcp(bot, { method: 'tools/call', params: { name: 'notify_anywhere', arguments: { kind: 'note', subject: '来源异常', text: '这个来源 6 小时没有新事件' } } })
  assert.equal(note.body.result.structuredContent.ok, true, JSON.stringify(note.body.result.structuredContent))
  const chiefBoard1 = await mcp(env.cfg.AA_ADMIN_TOKEN as string, { method: 'tools/call', params: { name: 'chief_board', arguments: {} } })
  const boardText = chiefBoard1.body.result.structuredContent.board as string
  assert.match(boardText, /notices\(1\)/)
  assert.match(boardText, /来源异常/)
  const chiefBoard2 = await mcp(env.cfg.AA_ADMIN_TOKEN as string, { method: 'tools/call', params: { name: 'chief_board', arguments: {} } })
  assert.doesNotMatch(String(chiefBoard2.body.result.structuredContent.board), /notices\(/)

  // a bound bot cannot use the Chief's agent tools even if it asks for them by name
  const denied2 = await mcp(bot, { method: 'tools/call', params: { name: 'agent_send', arguments: { message: 'x', request_id: 'req-1' } } })
  assert.equal(denied2.body.result.structuredContent.code, 'E_TOOL_NOT_DECLARED')
})

test('GET /monitor: built-in worker status; bot mode reports the bot device and model', async () => {
  const local = await mkdtemp(join(tmpdir(), 'aa-extract-mon-'))
  const mon = await makeEnv({ AA_DATA_DIR: join(local, 'data') })
  try {
    const builtin = await mon.http('GET', '/api/v1/monitor')
    assert.equal(builtin.status, 200, JSON.stringify(builtin.body))
    assert.equal(builtin.body.mode, 'worker')
    assert.equal(builtin.body.agentId, null)
    assert.equal(builtin.body.name, '监控员')
    assert.equal(builtin.body.bot, null)
    assert.equal(builtin.body.requestedMode, 'auto')
    assert.equal(builtin.body.effectiveMode, 'idle', 'auto without bot and without a core model is idle, not a fake run')
    assert.equal(builtin.body.configured, false)
    assert.equal(builtin.body.enabled, true)
    assert.ok(Array.isArray(builtin.body.recentWindows))
    assert.ok(Array.isArray(builtin.body.recentCandidates))
    assert.equal(typeof builtin.body.today.candidates.doc_patch, 'number')
  } finally {
    await mon.close()
    await rm(local, { recursive: true, force: true })
  }

  const local2 = await mkdtemp(join(tmpdir(), 'aa-extract-mon2-'))
  const botEnv = await makeEnv({ AA_DATA_DIR: join(local2, 'data'), AA_MONITOR_MODE: 'bot', AA_MONITOR_AGENT_ID: 'ag_monitor' })
  try {
    const paired = await botEnv.pairDevice('monitor-host')
    await botEnv.hub.saveNodeHello(paired.deviceId, nodeHello('monitor-host', 1, [
      { id: 'ag_monitor', name: '监控员', kind: 'server-bot', state: 'idle', model: 'deepseek-v4.1-flash' },
    ]) as never)
    const st = await botEnv.http('GET', '/api/v1/monitor')
    assert.equal(st.status, 200, JSON.stringify(st.body))
    assert.equal(st.body.mode, 'bot')
    assert.equal(st.body.agentId, 'ag_monitor')
    assert.equal(st.body.configured, true, 'the bot brings its own provider config: no AA_LLM_* needed')
    assert.equal(st.body.effectiveMode, 'bot')
    assert.equal(st.body.requestedMode, 'bot')
    assert.equal(st.body.bot.deviceName, 'monitor-host')
    assert.equal(st.body.bot.online, false)
    assert.equal(st.body.bot.model, 'deepseek-v4.1-flash')
  } finally {
    await botEnv.close()
    await rm(local2, { recursive: true, force: true })
  }
})

test('rich Vault overview + GET /api/v1/chief/vault-overview (ETag/304) + handToBot upfront delivery', async () => {
  const local = await mkdtemp(join(tmpdir(), 'aa-extract-overview-'))
  const ovEnv = await makeEnv({ AA_DATA_DIR: join(local, 'data'), AA_MONITOR_MODE: 'bot', AA_MONITOR_AGENT_ID: 'ag_monitor' })
  try {
    // Seed a realistic mini-vault with directory guides, projects, people, knowledge, and open todos
    const seeded = await commit({
      session: 'ui', lang: 'zh', source: 'human', description: 'seed overview',
      writes: [
        { path: 'projects/AGENTS.md', base_revision: 0, body: '---\ntype: guide\ncreated: 2026-11-20\n---\n# 项目规则\n\n> 记录所有进行中项目的目标、里程碑与关键决策。\n' },
        { path: 'projects/apollo', base_revision: 0, body: '---\ntype: project\ncreated: 2026-11-20\nstatus: active\nsummary: 新一代实时信息流同步与监控引擎\n---\n# Apollo 项目\n\n## 目标\n完成移动端和飞书渠道实时同步。\n\n## 下一步\n推进飞书和微信渠道灰度联调。\n\n## 待办\n- [ ] 补齐微信同步失败重试告警\n\n## 近期日志\n- 2026-11-20：第一版 OAuth 流程已打通。\n' },
        { path: 'people/zhangsan', base_revision: 0, body: '---\ntype: person\ncreated: 2026-11-20\nrole: 后端架构师，负责网关与鉴权\n---\n# 张三\n\n## 基本信息\n主要配合 Apollo 项目的接口设计。\n\n## 最近互动\n- 2026-11-20：一起评审了 OAuth 回调安全方案。\n' },
        { path: 'knowledge/oauth-notes', base_revision: 0, body: '---\ntype: note\ncreated: 2026-11-20\n---\n# OAuth 接入备忘\n\n记录各云端信息源回调地址与 Token 刷新策略。\n\n## 回调约束\n使用一次性 state 校验。\n' },
        { path: 'inbox/tasks', base_revision: 0, body: '---\ntype: tasks\ncreated: 2026-11-20\n---\n# 待办\n\n## 待办\n- [ ] 周五前整理 Apollo 发布清单\n- [x] 已完成的旧待办\n' },
      ],
    }, { db: ovEnv.db, log: ovEnv.core.hub.log })
    assert.equal(seeded.ok, true, JSON.stringify(seeded))

    const structure = await loadStructure(ovEnv.db, {})
    const fullText = vaultOverviewText(structure, { maxChars: 3_500, vaultPath: '/srv/vault', includeRevisions: true })
    assert.match(fullText, /== Vault overview ==/)
    assert.match(fullText, /\/srv\/vault/)
    assert.match(fullText, /projects\/.*记录所有进行中项目的目标/)
    assert.match(fullText, /projects\/apollo.*\[active\].*新一代实时信息流同步与监控引擎/)
    assert.match(fullText, /章节: 目标 \/ 下一步 \/ 待办 \/ 近期日志/)
    assert.match(fullText, /people\/zhangsan.*后端架构师，负责网关与鉴权/)
    assert.match(fullText, /knowledge\/oauth-notes.*记录各云端信息源回调地址/)
    assert.match(fullText, /周五前整理 Apollo 发布清单/)
    assert.doesNotMatch(fullText, /已完成的旧待办/, 'checked-off todos should not crowd open todo samples')

    // Deterministic hash + HTTP endpoint with ETag/304
    const ov1 = await buildVaultOverview(ovEnv.db, { maxChars: 2_400, compact: true })
    const ov2 = await buildVaultOverview(ovEnv.db, { maxChars: 2_400, compact: true })
    assert.equal(ov1.hash, ov2.hash)

    const chiefCode = await ovEnv.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
    const chiefPaired = await ovEnv.auth.pair({
      protocolVersions: ['1.0'], pairingCode: chiefCode.pairingCode,
      device: { id: 'chief-ov', name: 'Chief', platform: 'linux', os: { name: 'linux' }, app: { name: 't', version: '0' } },
      client: { kind: 'node', version: '0' },
    }, '127.0.0.1')
    const r1Raw = await fetch(ovEnv.base + '/api/v1/chief/vault-overview', { headers: { authorization: 'Bearer ' + chiefPaired.deviceToken } })
    assert.equal(r1Raw.status, 200)
    const r1Body = await r1Raw.json() as { text: string; hash: string }
    assert.match(r1Body.text, /== Vault overview ==/)
    assert.match(r1Body.text, /projects\/apollo/)
    const etag = r1Raw.headers.get('etag') ?? ''
    assert.ok(etag !== '' && etag.includes(r1Body.hash))

    // Unchanged => 304 Not Modified
    const r304 = await ovEnv.http('GET', '/api/v1/chief/vault-overview', { token: chiefPaired.deviceToken, headers: { 'if-none-match': etag } })
    assert.equal(r304.status, 304)

    // Updating a document changes the hash and returns 200 with fresh summary
    const upd = await commit({
      session: 'ui', lang: 'zh', source: 'human', description: 'add task',
      writes: [{ path: 'inbox/tasks', base_revision: 1, body: '---\ntype: tasks\ncreated: 2026-11-20\n---\n# 待办\n\n## 待办\n- [ ] 周五前整理 Apollo 发布清单\n- [ ] 下周一评审 OAuth 方案\n' }],
    }, { db: ovEnv.db, log: ovEnv.core.hub.log })
    assert.equal(upd.ok, true)
    const r2 = await ovEnv.http('GET', '/api/v1/chief/vault-overview', { token: chiefPaired.deviceToken, headers: { 'if-none-match': etag } })
    assert.equal(r2.status, 200)
    assert.notEqual(r2.body.hash, r1Body.hash)
    assert.match(r2.body.text, /下周一评审 OAuth 方案/)

    // handToBot delivers upfront Vault overview + similar docs + native read-only workflow (no vault_* MCP mentions)
    const paired = await ovEnv.pairDevice('monitor-host')
    await ovEnv.hub.saveNodeHello(paired.deviceId, nodeHello('monitor-host', 1, [
      { id: 'ag_monitor', name: '监控员', kind: 'server-bot', state: 'idle', model: 'deepseek-v4.1-flash' },
    ]) as never)
    const ovSrcSvc = new SourcesService(ovEnv.db, ovEnv.core.hub.log)
    const createdSrc = await ovSrcSvc.create({
      kind: 'wechat', name: 'Apollo 项目群', cloudAnalysis: true,
      monitoring: { mode: 'selected', targets: [{ id: 'g1', kind: 'group', label: 'Apollo 核心群', note: '关注发布进度与阻塞' }] },
    })
    await ovSrcSvc.ingest(createdSrc.source.id, {
      events: [{ externalId: 'w1', kind: 'message', subject: { id: 'g1', kind: 'group', label: 'Apollo 核心群' }, occurredAt: new Date(T0).toISOString(), actor: '张三', text: 'Apollo 发布清单我明天更新，OAuth 回调再核对一次' }],
    })
    const delivered: Array<{ sessionId: string; text: string }> = []
    const origIsOnline = ovEnv.hub.isOnline.bind(ovEnv.hub)
    const origOpen = ovEnv.hub.openSession.bind(ovEnv.hub)
    const origDeliver = ovEnv.hub.deliver.bind(ovEnv.hub)
    ;(ovEnv.hub as unknown as Record<string, unknown>)['isOnline'] = (id: string) => id === paired.deviceId || origIsOnline(id)
    ;(ovEnv.hub as unknown as Record<string, unknown>)['openSession'] = async () => ({ session: { id: 'se_monitor_test' } } as never)
    ;(ovEnv.hub as unknown as Record<string, unknown>)['deliver'] = async (sessionId: string, body: { text: string }) => {
      delivered.push({ sessionId, text: body.text })
      return {} as never
    }
    try {
      const worker = new ExtractionWorker({ db: ovEnv.db, log: createRootLogger('silent'), cfg: ovEnv.cfg, hub: ovEnv.hub, tasks: ovEnv.core.chief.tasks, now: () => T0 + 3600_000 })
      const run = await worker.runOnce({ maxWindows: 1 })
      assert.equal(run.windows, 1)
      assert.equal(run.errors, 0)
      assert.equal(delivered.length, 1)
      const promptText = delivered[0]!.text
      assert.match(promptText, /Apollo 项目群/)
      assert.match(promptText, /Apollo 核心群/)
      assert.match(promptText, /关注发布进度与阻塞/)
      assert.match(promptText, /== Vault overview ==/)
      assert.match(promptText, /projects\/apollo/)
      assert.match(promptText, /原生只读文件工具（read \/ glob \/ grep）/)
      assert.match(promptText, /source_window_get/)
      assert.match(promptText, /candidate_write/)
      assert.doesNotMatch(promptText, /vault_map|vault_search|vault_read/)
    } finally {
      ;(ovEnv.hub as unknown as Record<string, unknown>)['isOnline'] = origIsOnline
      ;(ovEnv.hub as unknown as Record<string, unknown>)['openSession'] = origOpen
      ;(ovEnv.hub as unknown as Record<string, unknown>)['deliver'] = origDeliver
    }
  } finally {
    await ovEnv.close()
    await rm(local, { recursive: true, force: true })
  }
})

test('auto-provisioned monitor bot: POST /chief/monitor-bot mints restricted token, auto mode resolves DS-Bot id, and deletion is refused', async () => {
  const local = await mkdtemp(join(tmpdir(), 'aa-extract-autoprov-'))
  // Default AA_MONITOR_MODE='auto' and default AA_MONITOR_AGENT_ID='ag_monitor', while DS-Bot mints its own `bot_*` id.
  const autoEnv = await makeEnv({ AA_DATA_DIR: join(local, 'data') })
  try {
    const paired = await autoEnv.pairDevice('AnywhereAI Super Agent')
    const chiefCode = await autoEnv.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
    const chiefPaired = await autoEnv.auth.pair({
      protocolVersions: ['1.0'], pairingCode: chiefCode.pairingCode,
      device: { id: 'chief-token-host', name: 'chief-token-host', platform: 'linux', os: { name: 'linux' }, app: { name: 't', version: '0' } },
      client: { kind: 'node', version: '0' },
    }, '127.0.0.1')
    const devCountBefore = Number((await autoEnv.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM devices WHERE revoked_at IS NULL`)).rows[0]?.n ?? 0)

    const prov1 = await autoEnv.http('POST', '/api/v1/chief/monitor-bot', { token: chiefPaired.deviceToken, body: { agentId: 'bot_auto_mon' } })
    assert.equal(prov1.status, 200, JSON.stringify(prov1.body))
    assert.equal(prov1.body.agentId, 'bot_auto_mon')
    assert.match(String(prov1.body.token), /^aat_/)
    assert.deepEqual([...prov1.body.tools].sort(), [...BOT_TOOLS].sort())

    const devCountAfter = Number((await autoEnv.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM devices WHERE revoked_at IS NULL`)).rows[0]?.n ?? 0)
    assert.equal(devCountAfter, devCountBefore, 'provisioning attaches to Chief device without creating synthetic devices')

    // A sub-bot token cannot provision another bot
    const subDenied = await autoEnv.http('POST', '/api/v1/chief/monitor-bot', { token: prov1.body.token, body: { agentId: 'bot_evil' } })
    assert.equal(subDenied.status, 403)

    // Re-provisioning rotates the previous monitor token and keeps only the restricted 5 tools
    const prov2 = await autoEnv.http('POST', '/api/v1/chief/monitor-bot', { token: chiefPaired.deviceToken, body: { agentId: 'bot_auto_mon' } })
    assert.equal(prov2.status, 200)
    const oldTokenTry = await autoEnv.http('POST', '/api/v1/mcp', { token: prov1.body.token, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })
    assert.equal(oldTokenTry.status, 401, 'old monitor token is revoked upon rotation')
    const newTokenList = await autoEnv.http('POST', '/api/v1/mcp', { token: prov2.body.token, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })
    assert.deepEqual(newTokenList.body.result.tools.map((t: { name: string }) => t.name).sort(), [...BOT_TOOLS].sort())

    // Advertise `监控员` with DS-Bot's generated id `bot_auto_mon` on an online device under default `AA_MONITOR_MODE='auto'`
    await autoEnv.hub.saveNodeHello(paired.deviceId, nodeHello('AnywhereAI Super Agent', 1, [
      { id: 'chief', name: 'Anywhere', kind: 'super', state: 'ready', model: 'deepseek-flash' },
      { id: 'bot_auto_mon', name: '监控员', kind: 'server-bot', state: 'ready', model: 'deepseek-flash' },
    ]) as never)
    const origIsOnline = autoEnv.hub.isOnline.bind(autoEnv.hub)
    ;(autoEnv.hub as unknown as Record<string, unknown>)['isOnline'] = (id: string) => id === paired.deviceId || origIsOnline(id)
    try {
      const mon = await autoEnv.http('GET', '/api/v1/monitor')
      assert.equal(mon.status, 200, JSON.stringify(mon.body))
      assert.equal(mon.body.mode, 'bot')
      assert.equal(mon.body.requestedMode, 'auto')
      assert.equal(mon.body.effectiveMode, 'bot')
      assert.equal(mon.body.configured, true)
      assert.equal(mon.body.agentId, 'bot_auto_mon')
      assert.equal(mon.body.bot?.online, true)
      assert.equal(mon.body.bot?.deviceName, 'AnywhereAI Super Agent')
      assert.equal(mon.body.bot?.model, 'deepseek-flash')

      // Deleting the built-in monitor bot via /api/v1/bots/:id is refused
      const del = await autoEnv.http('DELETE', `/api/v1/bots/bot_auto_mon?deviceId=${paired.deviceId}`)
      assert.equal(del.status, 409)
    } finally {
      ;(autoEnv.hub as unknown as Record<string, unknown>)['isOnline'] = origIsOnline
    }
  } finally {
    await autoEnv.close()
    await rm(local, { recursive: true, force: true })
  }
})

test('candidate_write regression: advertises item schema, keeps window open on validation/evidence failure, and accepts compact WeChat todo', async () => {
  const bot = await agentToken('bot_wechat_reg')
  for (const toolName of BOT_TOOLS) {
    await env.db.query(`INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ('bot_wechat_reg',$1,true,$2)`, [toolName, Date.now()])
  }
  // 1) MCP tools/list exposes real candidate item properties instead of an empty `{}`
  const listed = await mcp(bot, { method: 'tools/list' })
  const cwSchema = listed.body.result.tools.find((t: { name: string }) => t.name === 'candidate_write')?.inputSchema
  const itemProps = cwSchema?.properties?.candidates?.items?.properties
  assert.ok(itemProps && 'kind' in itemProps && 'line' in itemProps && 'patch' in itemProps && 'goal' in itemProps, 'candidate_write must advertise structured candidate fields')

  // 2) If all candidates fail validation/evidence, candidate_write returns E_VALIDATION with reasons AND keeps window open for retry
  const src = await makeSource('微信回归来源')
  await ingest(src.token, [{ externalId: 'clawbot:7531751868103128000', occurredAt: new Date(T0).toISOString(), text: '帮我创建一个待办，cursor接入' }])
  await buildWindows(env.db, { idleMinutes: 10 }, T0 + 3600_000)
  await env.db.query(`UPDATE source_windows SET state='done' WHERE source_id <> $1 AND state IN ('closed','processing')`, [src.id])
  const win = await claimWindow(env.db, T0 + 3600_000)
  assert.ok(win)

  const badAttempt = await mcp(bot, {
    method: 'tools/call',
    params: {
      name: 'candidate_write',
      arguments: {
        window: win!.id,
        candidates: [{ kind: 'todo', title: 'Cursor 接入', text: 'Cursor 接入', evidence: [{ externalId: 'clawbot:7531751868103128000', quote: '完全不存在的原文' }] }],
      },
    },
  })
  const badBody = badAttempt.body.result.structuredContent
  assert.equal(badBody.ok, false)
  assert.equal(badBody.code, 'E_VALIDATION')
  assert.equal((await env.db.query<{ state: string }>(`SELECT state FROM source_windows WHERE id=$1`, [win!.id])).rows[0]?.state, 'processing', 'failed candidate_write must NOT prematurely close the window')

  // 3) Immediate retry on the SAME window with compact todo fields + case-varied quote ("Cursor接入" vs "cursor接入") succeeds!
  const retryAttempt = await mcp(bot, {
    method: 'tools/call',
    params: {
      name: 'candidate_write',
      arguments: {
        window: win!.id,
        candidates: [{ kind: 'todo', title: 'Cursor 接入', text: 'Cursor 接入', evidence: [{ externalId: 'clawbot:7531751868103128000', quote: 'Cursor接入' }] }],
      },
    },
  })
  const okBody = retryAttempt.body.result.structuredContent
  assert.equal(okBody.ok, true, JSON.stringify(okBody))
  assert.equal(okBody.accepted, 1)
  assert.equal((await env.db.query<{ state: string }>(`SELECT state FROM source_windows WHERE id=$1`, [win!.id])).rows[0]?.state, 'done')
})

test('task_candidate hands off to Anywhere: context-first wake, candidate_resolve (self-execute/dismiss), candidate_to_todo apply=true, and stale wake drop', async () => {
  const bot = await agentToken('bot_task_handoff')
  for (const toolName of BOT_TOOLS) {
    await env.db.query(`INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ('bot_task_handoff',$1,true,$2)`, [toolName, Date.now()])
  }
  const src = await makeSource('微信任务交接')
  await ingest(src.token, [
    { externalId: 'wx:1', occurredAt: new Date(T0).toISOString(), text: '帮我查一下 Cursor 接入文档并记到待办里' },
    { externalId: 'wx:2', occurredAt: new Date(T0 + 60_000).toISOString(), text: '整理一下本周的项目进展发一份纪要草稿' },
    { externalId: 'wx:3', occurredAt: new Date(T0 + 120_000).toISOString(), text: '顺便看看上周那件事是不是已经办完了' },
  ])
  await buildWindows(env.db, { idleMinutes: 10 }, T0 + 3600_000)
  await env.db.query(`UPDATE source_windows SET state='done' WHERE source_id <> $1 AND state IN ('closed','processing')`, [src.id])
  const win = await claimWindow(env.db, T0 + 3600_000)
  assert.ok(win)

  const beforeEv = env.core.chief.events.lastId
  const submit = await mcp(bot, {
    method: 'tools/call',
    params: {
      name: 'candidate_write',
      arguments: {
        window: win!.id,
        candidates: [
          { kind: 'task', title: 'Cursor 接入调研与待办', goal: '核对 Cursor 接入进展，决定加入待办或直接处理', doneWhen: ['待办已落盘或已执行'], evidence: [{ externalId: 'wx:1', quote: 'Cursor 接入文档并记到待办里' }] },
          { kind: 'task', title: '起草本周项目进展纪要', goal: '整理本周项目进展并产出纪要草稿', doneWhen: ['纪要草稿写入知识库'], evidence: [{ externalId: 'wx:2', quote: '整理一下本周的项目进展发一份纪要草稿' }] },
          { kind: 'task', title: '确认上周事项是否办完', goal: '核对文档确认上周事项状态', doneWhen: ['状态核实完成'], evidence: [{ externalId: 'wx:3', quote: '看看上周那件事是不是已经办完了' }] },
        ],
      },
    },
  })
  const submitBody = submit.body.result.structuredContent
  assert.equal(submitBody.ok, true, JSON.stringify(submitBody))
  assert.equal(submitBody.accepted, 3)

  // 1) Wake events carry context-first Vault lookup + decision guidance
  const wakes = env.core.chief.events.since(beforeEv).events.filter((e) => e.kind === 'task_candidate')
  assert.equal(wakes.length, 3)
  assert.match(wakes[0]!.summary, /决策前必须先查文档库/)
  assert.match(wakes[0]!.summary, /candidate_resolve/)
  assert.match(wakes[0]!.summary, /candidate_to_todo/)

  // 2) Monitor bot cannot call candidate_resolve (Chief/Super Agent only)
  const [cTodoId, cExecId, cDismissId] = (submitBody.candidates as { id: string }[]).map((c) => c.id)
  const forbidden = await mcp(bot, { method: 'tools/call', params: { name: 'candidate_resolve', arguments: { candidate: cExecId, outcome: 'done', summary: 'should fail' } } })
  assert.equal(forbidden.body.result.structuredContent.ok, false)
  assert.equal(forbidden.body.result.structuredContent.code, 'E_TOOL_NOT_DECLARED')

  // 3) Anywhere inspects candidates_pending and gets source_name + window_id for context lookup
  const admin = env.cfg.AA_ADMIN_TOKEN as string
  const pending = await mcp(admin, { method: 'tools/call', params: { name: 'candidates_pending', arguments: { kind: 'task', limit: 20 } } })
  const listed = pending.body.result.structuredContent.candidates as { id: string; source_name?: string; window_id?: string }[]
  const found = listed.find((c) => c.id === cTodoId)
  assert.ok(found)
  assert.equal(found!.source_name, '微信任务交接')
  assert.equal(found!.window_id, win!.id)

  // 4) Decision A: Anywhere decides to add directly to Vault todo (apply=true) with context-enriched text
  const toTodo = await mcp(admin, {
    method: 'tools/call',
    params: {
      name: 'candidate_to_todo',
      arguments: {
        candidate: cTodoId,
        text: '完成 Cursor 接入调研与配置',
        due: '2026-12-01',
        prio: 'high',
        reason: '已核对 Vault 文档，需要用户本人确认凭证后接入，先直接记入待办',
        apply: true,
      },
    },
  })
  const toTodoBody = toTodo.body.result.structuredContent
  assert.equal(toTodoBody.ok, true, JSON.stringify(toTodoBody))
  assert.equal(toTodoBody.applied, true)
  assert.ok(toTodoBody.changesetId)
  assert.equal(toTodoBody.todoCandidate.status, 'applied')
  const tasksDoc = await getDoc(env.db, 'inbox/tasks')
  assert.match(tasksDoc!.body, /完成 Cursor 接入调研与配置/)
  assert.equal((await env.db.query<{ status: string }>(`SELECT status FROM candidates WHERE id=$1`, [cTodoId])).rows[0]?.status, 'superseded')

  // 5) Decision B: Anywhere executes the task itself and closes via candidate_resolve(outcome="done")
  const resolved = await mcp(admin, {
    method: 'tools/call',
    params: {
      name: 'candidate_resolve',
      arguments: {
        candidate: cExecId,
        outcome: 'done',
        summary: '已查阅 projects/ 与 journal/ 文档并完成本周进展纪要草稿',
        doc_path: 'knowledge/monitor',
      },
    },
  })
  assert.equal(resolved.body.result.structuredContent.ok, true, JSON.stringify(resolved.body.result.structuredContent))
  const execRow = (await env.db.query<{ status: string; decision_reason: string }>(`SELECT status, decision_reason FROM candidates WHERE id=$1`, [cExecId])).rows[0]
  assert.equal(execRow?.status, 'applied')
  assert.match(execRow?.decision_reason ?? '', /Anywhere 已自行执行/)

  // 6) Decision C: Anywhere checks docs and dismisses already-completed task, and stale pending wake is dropped cleanly
  await env.core.chief.wakes.enqueue({
    kind: 'task_candidate',
    text: 'stale check',
    priority: 85,
    dedupeKey: `test_stale:${cDismissId}`,
    payload: { candidateId: cDismissId },
  })
  const dismissed = await mcp(admin, {
    method: 'tools/call',
    params: {
      name: 'candidate_resolve',
      arguments: { candidate: cDismissId, outcome: 'dismissed', summary: '查阅文档库确认上周事项已在上周五完成' },
    },
  })
  assert.equal(dismissed.body.result.structuredContent.ok, true)
  assert.equal((await env.db.query<{ status: string }>(`SELECT status FROM candidates WHERE id=$1`, [cDismissId])).rows[0]?.status, 'rejected')
  // Wait for async sink writes then drain wakes; the stale wake for cDismissId must end up dropped (not delivered)
  await new Promise((r) => setTimeout(r, 30))
  while (await env.core.chief.wakes.claim()) { /* drain other queued wakes */ }
  const wakeStatus = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE dedupe_key=$1`, [`test_stale:${cDismissId}`])).rows[0]?.status
  assert.equal(wakeStatus, 'dropped')
})


