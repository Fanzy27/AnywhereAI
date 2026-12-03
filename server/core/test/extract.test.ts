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
import { buildWindows, claimWindow, completeWindow, windowEvents, type WindowRow } from '../src/extract/windows.ts'
import { insertCandidates, applyCandidate } from '../src/extract/candidates.ts'
import { findSimilarDocs } from '../src/extract/dedupe.ts'
import { loadStructure, vaultOverviewText, buildVaultOverview, zoneOf } from '../src/extract/structure.ts'
import { loadPolicy, savePolicy, resolveLevel, presetRules } from '../src/extract/policy.ts'
import { emitTaskCandidate, maybeEmitPendingPatchHandoff } from '../src/extract/notify.ts'
import { buildScreenMessages } from '../src/extract/prompts.ts'
import { ExtractionWorker, MONITOR_BOT_TOOLS } from '../src/extract/worker.ts'
import { previousWindowBrief, sweepWindowSessions, type WorkerSessionDeps } from '../src/extract/worker-session.ts'
import { sweepAcceptances, proposalHash } from '../src/proposals/service.ts'
import { LlmClient } from '../src/extract/llm.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { ProtocolError } from '@anywhereai/protocol'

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
  const toTodo = await mcp(admin, { method: 'tools/call', params: { name: 'candidate_resolve', arguments: { candidate: secondId, outcome: 'todo', summary: '需要等张三，先记到待办', todo: { apply: false } } } })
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

// Keep the tool expectation derived from the production constant so it cannot drift when the monitor surface changes.
const BOT_TOOLS: readonly string[] = [...MONITOR_BOT_TOOLS]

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
  assert.equal(winBody.subject.kind, 'group')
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
    assert.equal(builtin.body.name, '信息源Bot')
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
    const ovSrcSvc = new SourcesService(ovEnv.db)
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
      const worker = new ExtractionWorker({ db: ovEnv.db, log: createRootLogger({ level: 'silent' }), cfg: ovEnv.cfg, hub: ovEnv.hub, tasks: ovEnv.core.chief.tasks, now: () => T0 + 3600_000 })
      const run = await worker.runOnce({ maxWindows: 1 })
      assert.equal(run.windows, 1)
      assert.equal(run.errors, 0)
      assert.equal(delivered.length, 1)
      const promptText = delivered[0]!.text
      assert.match(promptText, /Apollo 项目群/)
      assert.match(promptText, /Apollo 核心群/)
      assert.match(promptText, /群聊/)
      assert.match(promptText, /群聊相关性闸门/)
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
  // 1) MCP tools/list exposes real candidate item properties (including todo line.notes / acceptance / links) instead of an empty `{}`
  const listed = await mcp(bot, { method: 'tools/list' })
  const cwSchema = listed.body.result.tools.find((t: { name: string }) => t.name === 'candidate_write')?.inputSchema
  const itemProps = cwSchema?.properties?.candidates?.items?.properties
  assert.ok(itemProps && 'kind' in itemProps && 'line' in itemProps && 'patch' in itemProps && 'goal' in itemProps, 'candidate_write must advertise structured candidate fields')
  const lineVariants = (itemProps.line?.anyOf ?? itemProps.line?.oneOf ?? []) as Array<{ properties?: Record<string, unknown> }>
  const lineObjProps = lineVariants.find((v) => v.properties && 'text' in v.properties)?.properties
  assert.ok(lineObjProps && 'notes' in lineObjProps && 'acceptance' in lineObjProps && 'links' in lineObjProps, 'candidate_write line schema must advertise notes, acceptance, and links')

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
  assert.match(wakes[0]!.summary, /outcome="todo"/)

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
      name: 'candidate_resolve',
      arguments: {
        candidate: cTodoId,
        outcome: 'todo',
        summary: '已核对 Vault 文档，需要用户本人确认凭证后接入，先直接记入待办',
        todo: {
          text: '完成 Cursor 接入调研与配置',
          due: '2026-12-01',
          prio: 'high',
          apply: true,
        },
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
  const detailLinkMatch = tasksDoc!.body.match(/完成 Cursor 接入调研与配置[^\n]*\[\[([^\]|]+)\|详情\]\]/)
  assert.ok(detailLinkMatch?.[1], 'candidate_to_todo must link companion detail doc on the todo line')
  const todoDetailDoc = await getDoc(env.db, detailLinkMatch![1]!)
  assert.ok(todoDetailDoc, 'companion detail doc must exist in Vault')
  assert.doesNotMatch(todoDetailDoc!.body, /已核对 Vault 文档/, 'internal candidate_to_todo.reason must NEVER leak into user/agent-facing todo detail doc')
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

// ── worker sessions (per-window isolated monitor sessions) ──────────────────────────────────────────────────

type OpenSessionFile = Parameters<Env['hub']['openSession']>[0] & { worker?: boolean }

interface BotHarness {
  env: Env
  deviceId: string
  svc: SourcesService
  /** inputs handed to hub.openSession */
  opened: OpenSessionFile[]
  delivered: { sessionId: string; text: string; clientMessageId: string | undefined }[]
  archived: string[]
  /** deliver() waits until this many deliveries are in flight (proves the windows were processed in parallel) */
  parallelBarrier: number
  maxInFlight: number
  /** the next delivery fails as if the device went offline (isolated failure handling) */
  deliverOffline: boolean
  /** archiveSession() fails as if the device went offline (sweep must retry later, never throw) */
  archiveOffline: boolean
  close(): Promise<void>
}

/** Bot-mode env with an online `server-bot` monitor and a scripted hub: no real runtime/device is involved. */
const botHarness = async (over: Record<string, string> = {}): Promise<BotHarness> => {
  const local = await mkdtemp(join(tmpdir(), 'aa-extract-ws-'))
  const e = await makeEnv({ AA_DATA_DIR: join(local, 'data'), AA_MONITOR_MODE: 'bot', AA_MONITOR_AGENT_ID: 'ag_monitor', ...over })
  const paired = await e.pairDevice('monitor-host')
  await e.hub.saveNodeHello(paired.deviceId, nodeHello('monitor-host', 1, [
    { id: 'ag_monitor', name: '监控员', kind: 'server-bot', state: 'idle', model: 'deepseek-v4.1-flash' },
  ]) as never)
  const h: BotHarness = {
    env: e, deviceId: paired.deviceId, svc: new SourcesService(e.db),
    opened: [], delivered: [], archived: [], parallelBarrier: 0, maxInFlight: 0, deliverOffline: false, archiveOffline: false,
    close: async () => undefined,
  }
  const hub = e.hub as unknown as Record<string, unknown>
  const origIsOnline = e.hub.isOnline.bind(e.hub)
  const origOpen = e.hub.openSession.bind(e.hub)
  const origDeliver = e.hub.deliver.bind(e.hub)
  const origArchive = e.hub.archiveSession.bind(e.hub)
  let gateRelease!: () => void
  const gate = new Promise<void>((r) => { gateRelease = r })
  let arrived = 0, inFlight = 0
  hub['isOnline'] = (id: string) => id === paired.deviceId || origIsOnline(id)
  hub['openSession'] = async (input: OpenSessionFile) => {
    h.opened.push(input)
    return { session: { id: `ses_win_${String(h.opened.length)}` } }
  }
  hub['deliver'] = async (sessionId: string, body: { text: string; clientMessageId?: string | undefined }) => {
    if (h.deliverOffline) { h.deliverOffline = false; throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected') }
    h.delivered.push({ sessionId, text: body.text, clientMessageId: body.clientMessageId })
    inFlight++; h.maxInFlight = Math.max(h.maxInFlight, inFlight)
    if (h.parallelBarrier > 0) {
      arrived++
      if (arrived >= h.parallelBarrier) gateRelease()
      await Promise.race([gate, new Promise((r) => setTimeout(r, 500))])
    }
    inFlight--
    return {}
  }
  hub['archiveSession'] = async (id: string) => {
    if (h.archiveOffline) throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected')
    h.archived.push(id)
    return { archived: true }
  }
  h.close = async () => {
    hub['isOnline'] = origIsOnline; hub['openSession'] = origOpen; hub['deliver'] = origDeliver; hub['archiveSession'] = origArchive
    await e.close()
    await rm(local, { recursive: true, force: true })
  }
  return h
}

const workerOfEnv = (e: Env, now: number): ExtractionWorker =>
  new ExtractionWorker({ db: e.db, log: createRootLogger({ level: 'silent' }), cfg: e.cfg, hub: e.hub, tasks: e.core.chief.tasks, now: () => now })
const sessionDepsOf = (e: Env): WorkerSessionDeps => ({ db: e.db, hub: e.hub, log: createRootLogger({ level: 'silent' }), cfg: e.cfg })

/** One monitored source on a fresh env: ingest the given events under the single monitored subject `g1`. */
const botSource = async (svc: SourcesService, name: string, events: { externalId: string; occurredAt: string; text: string }[]): Promise<string> => {
  const created = await svc.create({ kind: 'wechat', name, cloudAnalysis: true, monitoring: { mode: 'selected', targets: [{ id: 'g1', kind: 'group', label: '项目群', enabled: true, note: '关注交付' }] } })
  await svc.ingest(created.source.id, { events: events.map((ev) => ({
    externalId: ev.externalId, occurredAt: ev.occurredAt, kind: 'message', actor: '张三', conversation: '项目群', text: ev.text,
    subject: { id: 'g1', kind: 'group', label: '项目群' },
  })) })
  return created.source.id
}

test('previousWindowBrief: watermark + candidate titles of the previous done window; 无 for a first window or another subject', async () => {
  const src = await makeSource('上窗简报来源')
  await ingest(src.token, [
    { externalId: 'brief1', occurredAt: new Date(T0).toISOString(), text: '先记录一下背景' },
    { externalId: 'brief2', occurredAt: new Date(T0 + 45 * 60_000).toISOString(), text: '第二个窗口的进展' },
  ])
  const builtAt = T0 + 24 * 3600_000
  await buildWindows(env.db, { idleMinutes: 10 }, builtAt)
  const wins = (await env.db.query<WindowRow>(`SELECT * FROM source_windows WHERE source_id=$1 ORDER BY from_event_id`, [src.id])).rows
  assert.equal(wins.length, 2)
  const first = wins[0]!
  const second = wins[1]!
  // nothing processed yet → no previous window
  assert.deepEqual(await previousWindowBrief(env.db, second), { watermark: '无', summary: '无' })
  await completeWindow(env.db, first.id, 'done', {}, builtAt)
  const events = await windowEvents(env.db, first)
  const structure = await loadStructure(env.db, {})
  const draftFor = (title: string) => ({
    kind: 'doc_patch' as const, title, confidence: 0.9,
    evidence: [{ sourceId: src.id, externalId: events[0]!.external_id, quote: '先记录一下背景' }],
    target: { path: 'knowledge/monitor', section: '## 记录', base_revision: 0 },
    patch: { op: 'append' as const, text: `- ${title}（来源：项目群）` }, why: '',
  })
  const inserted = await insertCandidates({ db: env.db, sourceId: src.id, windowId: first.id, sourceKind: 'wechat', events, structure }, [draftFor('上窗候选一'), draftFor('上窗候选二')])
  assert.equal(inserted.inserted.length, 2, JSON.stringify(inserted.reasons))
  const brief = await previousWindowBrief(env.db, second)
  assert.match(brief.watermark, new RegExp(`event #${String(first.to_event_id)}`))
  assert.match(brief.summary, /1\. 上窗候选一/)
  assert.match(brief.summary, /2\. 上窗候选二/)
  // a different subject of the same source has no previous window
  const otherSubject = { ...second, id: 'win_other_subject', subject_id: 'another-subject' }
  assert.deepEqual(await previousWindowBrief(env.db, otherSubject), { watermark: '无', summary: '无' })
})

test('worker sessions: two windows claim in parallel, each gets an isolated read-only session + brief delivery, API exposes the link, sweep archives idempotently', async () => {
  const h = await botHarness({ AA_MONITOR_WORKER_CONCURRENCY: '2' })
  try {
    const srcId = await botSource(h.svc, '并行窗口来源', [
      { externalId: 'par1', occurredAt: new Date(T0).toISOString(), text: '第一个窗口：接口评审改到周四' },
      { externalId: 'par2', occurredAt: new Date(T0 + 45 * 60_000).toISOString(), text: '第二个窗口：发布清单已更新' },
    ])
    const now = T0 + 24 * 3600_000
    await buildWindows(h.env.db, { idleMinutes: 10 }, now)
    const worker = workerOfEnv(h.env, now)
    h.parallelBarrier = 2
    const run = await worker.runOnce()
    assert.equal(run.windows, 2, JSON.stringify(run))
    assert.equal(run.errors, 0, JSON.stringify(run))
    assert.equal(h.maxInFlight, 2, 'both window deliveries must be in flight at the same time (parallel processing)')

    // one isolated session per window: worker=true, read-only, chief-started, titled after the window
    assert.equal(h.opened.length, 2)
    for (const o of h.opened) {
      assert.equal(o.worker, true)
      assert.equal(o.mode, 'new')
      assert.equal(o.agentId, 'ag_monitor')
      assert.equal(o.deviceId, h.deviceId)
      assert.equal(o.engineRef, 'ag_monitor')
      assert.equal(o.permissionMode, 'read')
      assert.equal(o.writes, false)
      assert.equal(o.startedBy, 'chief')
      assert.match(String(o.title), /^监控窗口 .{8}$/)
    }
    const openedSessionIds = [1, 2].map((n) => `ses_win_${String(n)}`)
    assert.deepEqual(h.delivered.map((d) => d.sessionId).sort(), [...openedSessionIds].sort())
    for (const d of h.delivered) {
      assert.match(d.text, /【独立窗口会话】/)
      assert.match(d.text, /上一个窗口/)
      assert.match(d.text, /已处理水位：无/)
      assert.match(d.text, /source_query \/ source_windows_list/)
      assert.match(d.text, /监控对象「项目群」/)
      assert.equal(d.clientMessageId?.startsWith('window:'), true)
    }

    // windows are linked to their own sessions and stay processing until the monitor bot completes them
    const rows = (await h.env.db.query<WindowRow>(`SELECT * FROM source_windows WHERE source_id=$1 ORDER BY from_event_id`, [srcId])).rows
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((r) => r.state), ['processing', 'processing'])
    assert.deepEqual(rows.map((r) => r.session_archived), [false, false])
    assert.deepEqual(rows.map((r) => r.session_id).sort(), [...openedSessionIds].sort())

    // HTTP: /windows (and the /sources/:id/windows alias) carry the link; /monitor reports the active worker sessions
    const list = await h.env.http('GET', `/api/v1/windows?source=${srcId}`)
    assert.equal(list.status, 200, JSON.stringify(list.body))
    const apiRows = (list.body as { windows: { id: string; sessionId?: string; sessionArchived?: boolean }[] }).windows
    assert.equal(apiRows.length, 2)
    assert.deepEqual(apiRows.map((r) => r.sessionId).sort(), [...openedSessionIds].sort())
    assert.deepEqual(apiRows.map((r) => r.sessionArchived), [false, false])
    const alias = await h.env.http('GET', `/api/v1/sources/${srcId}/windows`)
    assert.equal(alias.status, 200, JSON.stringify(alias.body))
    assert.equal((alias.body as { windows: unknown[] }).windows.length, 2)
    const mon1 = await h.env.http('GET', '/api/v1/monitor')
    assert.equal(mon1.status, 200, JSON.stringify(mon1.body))
    assert.equal((mon1.body as { workerSessions: { active: number } }).workerSessions.active, 2)
    assert.equal(typeof (mon1.body as { today: { windows: unknown } }).today.windows, 'number')

    // done → sweep archives both sessions exactly once (idempotent), then the monitor shows no active worker session
    const doneAt = now + 60_000
    for (const r of rows) await completeWindow(h.env.db, r.id, 'done', {}, doneAt)
    const deps = sessionDepsOf(h.env)
    assert.equal(await sweepWindowSessions(deps, doneAt), 2)
    assert.deepEqual([...h.archived].sort(), [...openedSessionIds].sort())
    assert.deepEqual((await h.env.db.query<{ session_archived: boolean }>(`SELECT session_archived FROM source_windows WHERE source_id=$1`, [srcId])).rows.map((r) => r.session_archived), [true, true])
    assert.equal(await sweepWindowSessions(deps, doneAt), 0, 'the sweep is idempotent')
    const mon2 = await h.env.http('GET', '/api/v1/monitor')
    assert.equal((mon2.body as { workerSessions: { active: number } }).workerSessions.active, 0)

    // offline archive failure: the sweep reports 0, keeps the flag false, never throws, and retries next tick
    const winA = rows[0]!
    const winB = rows[1]!
    await h.env.db.query(`UPDATE source_windows SET session_archived=false, state='failed' WHERE id=$1`, [winA.id])
    h.archiveOffline = true
    assert.equal(await sweepWindowSessions(deps, doneAt), 0)
    assert.equal((await h.env.db.query<{ session_archived: boolean }>(`SELECT session_archived FROM source_windows WHERE id=$1`, [winA.id])).rows[0]?.session_archived, false)
    h.archiveOffline = false
    assert.equal(await sweepWindowSessions(deps, doneAt), 1)
    assert.equal((await h.env.db.query<{ session_archived: boolean }>(`SELECT session_archived FROM source_windows WHERE id=$1`, [winA.id])).rows[0]?.session_archived, true)
    // stale retry leftovers (closed older than AA_MONITOR_WORKER_ARCHIVE_MIN) are archived as well
    await h.env.db.query(`UPDATE source_windows SET state='closed', session_archived=false, session_id='ses_stale_retry', closed_at=$2 WHERE id=$1`, [winB.id, doneAt - 11 * 60_000])
    assert.equal(await sweepWindowSessions(deps, doneAt), 1)
    assert.equal((await h.env.db.query<{ session_archived: boolean }>(`SELECT session_archived FROM source_windows WHERE id=$1`, [winB.id])).rows[0]?.session_archived, true)
    await h.env.db.query(`UPDATE source_windows SET state='done' WHERE id=$1`, [winB.id])

    // one isolated failure: the window goes back to the queue with a retry deadline and that attempt's session is archived
    await h.svc.ingest(srcId, { events: [{ externalId: 'par3', occurredAt: new Date(T0 + 90 * 60_000).toISOString(), kind: 'message', actor: '张三', conversation: '项目群', text: '第三个窗口：投递会失败', subject: { id: 'g1', kind: 'group', label: '项目群' } }] })
    await buildWindows(h.env.db, { idleMinutes: 10 }, now + 2 * 3600_000)
    h.deliverOffline = true
    const failRun = await worker.runOnce()
    assert.equal(failRun.windows, 1, JSON.stringify(failRun))
    assert.equal(failRun.errors, 1, JSON.stringify(failRun))
    const third = (await h.env.db.query<WindowRow>(`SELECT * FROM source_windows WHERE source_id=$1 ORDER BY from_event_id DESC LIMIT 1`, [srcId])).rows[0]!
    assert.equal(third.state, 'closed')
    assert.ok(third.next_attempt_at !== null && third.next_attempt_at > now && third.next_attempt_at <= now + 11 * 60_000)
    assert.match(third.last_error ?? '', /投递给信息源Bot失败/)
    assert.equal(third.session_archived, true, 'the failed attempt session is archived')
    assert.equal(h.opened.length, 3)
    assert.equal(h.archived.includes('ses_win_3'), true)
  } finally {
    await h.close()
  }
})

test('AA_MONITOR_WORKER_SESSIONS=false falls back to the monitor bot main conversation (no worker session, no window link)', async () => {
  const h = await botHarness({ AA_MONITOR_WORKER_SESSIONS: 'false' })
  try {
    const srcId = await botSource(h.svc, '回退来源', [
      { externalId: 'fb1', occurredAt: new Date(T0).toISOString(), text: '回退模式下的窗口' },
    ])
    const now = T0 + 24 * 3600_000
    await buildWindows(h.env.db, { idleMinutes: 10 }, now)
    const run = await workerOfEnv(h.env, now).runOnce()
    assert.equal(run.windows, 1, JSON.stringify(run))
    assert.equal(run.errors, 0, JSON.stringify(run))
    assert.equal(h.opened.length, 1)
    assert.equal(h.opened[0]!.worker, undefined, 'the legacy path must not request a worker session')
    assert.equal(h.opened[0]!.title, '信息源Bot')
    assert.equal(h.delivered.length, 1)
    assert.equal(h.delivered[0]!.sessionId, 'ses_win_1')
    assert.doesNotMatch(h.delivered[0]!.text, /【独立窗口会话】/)
    assert.doesNotMatch(h.delivered[0]!.text, /上一个窗口/)
    const win = (await h.env.db.query<WindowRow>(`SELECT * FROM source_windows WHERE source_id=$1`, [srcId])).rows[0]!
    assert.equal(win.session_id ?? null, null, 'legacy delivery does not link a window session')
    assert.deepEqual(h.archived, [], 'no window-session sweep runs when the feature is off')
  } finally {
    await h.close()
  }
})

test('doc_patch create=true writes patch content into schema-valid new docs and bad section on existing doc fails early', async () => {
  const src = await makeSource('知识沉淀来源')
  await ingest(src.token, [
    { externalId: 'kn1', occurredAt: new Date(T0).toISOString(), text: '新论文 WorldGen 提出了基于物理一致性的视频生成框架，适合视频生成方向参考' },
    { externalId: 'kn2', occurredAt: new Date(T0 + 30_000).toISOString(), text: '李四负责推理加速组，下周可以约技术交流' },
  ])
  await buildWindows(env.db, { idleMinutes: 10 }, T0 + 3600_000)
  await isolateWindows(src.id)
  const win = await claimWindow(env.db, T0 + 3600_000)
  assert.ok(win)
  const events = await windowEvents(env.db, win!)
  const structure = await loadStructure(env.db, {})

  // 1) Existing doc with a nonexistent section is rejected early with actual headings hint
  const badSec = await insertCandidates({ db: env.db, sourceId: src.id, windowId: win!.id, sourceKind: 'wechat', events, structure }, [{
    kind: 'doc_patch', title: '错误章节测试', confidence: 0.9,
    evidence: [{ sourceId: src.id, externalId: 'kn1', quote: 'WorldGen 提出了基于物理一致性' }],
    target: { path: 'knowledge/monitor', section: '## 不存在的章节', base_revision: 1, create: false },
    patch: { op: 'append', text: '- 测试' }, why: '',
  }])
  assert.equal(badSec.inserted.length, 0)
  assert.equal(badSec.reasons[0]?.code, 'target')
  assert.match(badSec.reasons[0]?.message ?? '', /现有章节：## 记录/)

  // 2) create=true with paper & person templates preserves patch.text, renders preview, and commits cleanly through validator
  const created = await insertCandidates({ db: env.db, sourceId: src.id, windowId: win!.id, sourceKind: 'wechat', events, structure }, [
    {
      kind: 'doc_patch', title: 'WorldGen 论文笔记', confidence: 0.88,
      evidence: [{ sourceId: src.id, externalId: 'kn1', quote: 'WorldGen 提出了基于物理一致性的视频生成框架' }],
      target: { path: 'research/papers/worldgen', section: '## 笔记', base_revision: 0, create: true, template: 'paper' },
      patch: { op: 'append', text: '- 核心思路：基于物理一致性的视频生成框架，适合视频生成方向参考。' }, why: '高价值论文线索',
    },
    {
      kind: 'doc_patch', title: '李四', confidence: 0.85,
      evidence: [{ sourceId: src.id, externalId: 'kn2', quote: '李四负责推理加速组，下周可以约技术交流' }],
      target: { path: 'people/lisi', section: '## 最近互动', base_revision: 0, create: true, template: 'person' },
      patch: { op: 'append', text: '- 2026-11-20：负责推理加速组，下周可约技术交流。' }, why: '新增联系人背景',
    },
  ])
  assert.equal(created.inserted.length, 2, JSON.stringify(created.reasons))
  const [paperCand, personCand] = created.inserted

  const previewRes = await env.http('GET', `/api/v1/candidates/${paperCand!.id}`)
  assert.equal(previewRes.status, 200, JSON.stringify(previewRes.body))
  assert.ok(previewRes.body.preview, 'create=true candidate must have a preview')
  assert.match(previewRes.body.preview.body, /type: paper/)
  assert.match(previewRes.body.preview.body, /## 一句话摘要/)
  assert.match(previewRes.body.preview.body, /基于物理一致性的视频生成框架/)

  const approvePaper = await env.http('POST', `/api/v1/candidates/${paperCand!.id}/decide`, { body: { action: 'approve' } })
  assert.equal(approvePaper.status, 200, JSON.stringify(approvePaper.body))
  const paperDoc = await getDoc(env.db, 'research/papers/worldgen')
  assert.ok(paperDoc)
  assert.match(paperDoc!.body, /基于物理一致性的视频生成框架/)

  const approvePerson = await env.http('POST', `/api/v1/candidates/${personCand!.id}/decide`, { body: { action: 'approve' } })
  assert.equal(approvePerson.status, 200, JSON.stringify(approvePerson.body))
  const personDoc = await getDoc(env.db, 'people/lisi')
  assert.ok(personDoc)
  assert.match(personDoc!.body, /## 基本信息/)
  assert.match(personDoc!.body, /负责推理加速组/)
})

test('task_candidate wakes defer while Chief is running (no duplicate turn) and never push raw prompts to user_notifications', async () => {
  const local = await mkdtemp(join(tmpdir(), 'aa-extract-wake-'))
  const now = Date.parse('2026-11-28T14:00:00+08:00')
  const wEnv = await makeEnv({ AA_DATA_DIR: join(local, 'data') }, { chiefNow: () => now })
  try {
    const wSrc = new SourcesService(wEnv.db)
    const created = await wSrc.create({ kind: 'feishu', name: '实习群', cloudAnalysis: true, monitoring: { mode: 'selected', targets: [{ id: 'g_intern', kind: 'group', label: '这个实习能去吗', enabled: true, note: '' }] } })
    await wSrc.ingest(created.source.id, { events: [
      { externalId: 'm1', occurredAt: new Date(now).toISOString(), kind: 'message', actor: 'A', conversation: '这个实习能去吗', text: '消息一', subject: { id: 'g_intern', kind: 'group', label: '这个实习能去吗' } },
      { externalId: 'm2', occurredAt: new Date(now + 1_000).toISOString(), kind: 'message', actor: 'B', conversation: '这个实习能去吗', text: '消息二', subject: { id: 'g_intern', kind: 'group', label: '这个实习能去吗' } },
    ] })
    await buildWindows(wEnv.db, { idleMinutes: 10 }, now + 3600_000)
    const win = await claimWindow(wEnv.db, now + 3600_000)
    assert.ok(win)
    const events = await windowEvents(wEnv.db, win!)
    const structure = await loadStructure(wEnv.db, {})
    const ins = await insertCandidates({ db: wEnv.db, sourceId: created.source.id, windowId: win!.id, sourceKind: 'feishu', events, structure }, [
      { kind: 'task', title: '候选一', confidence: 0.8, evidence: [{ sourceId: created.source.id, externalId: 'm1', quote: '消息一' }], goal: '处理一', doneWhen: ['完成一'], why: '' },
      { kind: 'task', title: '候选二', confidence: 0.8, evidence: [{ sourceId: created.source.id, externalId: 'm2', quote: '消息二' }], goal: '处理二', doneWhen: ['完成二'], why: '' },
    ])
    const [cand1, cand2] = ins.inserted
    assert.ok(cand1 && cand2)

    // Emit both task_candidate events into Chief's wake queue
    wEnv.core.chief.events.emit({ kind: 'task_candidate', summary: '监控员提交任务候选 cand1 请先调用 candidates_pending', details: { candidateId: cand1!.id } })
    wEnv.core.chief.events.emit({ kind: 'task_candidate', summary: '监控员提交任务候选 cand2 请先调用 candidates_pending', details: { candidateId: cand2!.id } })
    await new Promise((r) => setTimeout(r, 30))

    // Chief starts running Turn 1 -> second wake must NOT be claimed while Chief is running!
    await wEnv.db.query(`INSERT INTO sessions(id,agent_id,state,kind,title,privacy,created_at,last_at) VALUES('ses_chief_busy','chief','running','normal','Anywhere','normal',$1,$1)`, [now])
    const midTurnClaim = await wEnv.core.chief.wakes.claim()
    assert.equal(midTurnClaim, undefined, 'task_candidate wake must defer while Chief is actively running a turn')

    // Turn 1 resolves cand2 via candidate_resolve -> cand2's pending wake is dropped immediately
    const admin = wEnv.cfg.AA_ADMIN_TOKEN as string
    const res2 = await wEnv.http('POST', '/api/v1/mcp', { token: admin, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'candidate_resolve', arguments: { candidate: cand2!.id, outcome: 'dismissed', summary: '无关投票' } } } })
    assert.equal(res2.body.result.structuredContent.ok, true)
    const wake2 = (await wEnv.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE dedupe_key=$1`, [`task_candidate:${cand2!.id}`])).rows[0]
    assert.equal(wake2?.status, 'dropped', 'resolving a candidate immediately drops its pending wake')

    // Chief becomes idle and claims cand1's wake -> acking it must NOT leak a raw prompt into user_notifications
    await wEnv.db.query(`UPDATE sessions SET state='idle', last_at=$1 WHERE id='ses_chief_busy'`, [now - 120_000])
    await wEnv.db.query(`UPDATE chief_wakes SET available_at=$1 WHERE dedupe_key=$2`, [now - 1_000, `task_candidate:${cand1!.id}`])
    const claimed1 = await wEnv.core.chief.wakes.claim()
    assert.ok(claimed1)
    assert.equal(claimed1!.payload['candidateId'], cand1!.id)
    assert.ok(claimed1!.priority < 80)
    const ackRes = await wEnv.http('POST', `/api/v1/chief/wakes/${claimed1!.id}/ack`, { body: { ok: true } })
    assert.equal(ackRes.status, 200)
    const notifs = (await wEnv.db.query<{ kind: string }>(`SELECT kind FROM user_notifications WHERE kind='task_candidate'`)).rows
    assert.equal(notifs.length, 0, 'task_candidate wake ack must not emit raw-prompt user notifications before Anywhere vets it')
  } finally {
    await wEnv.close()
    await rm(local, { recursive: true, force: true })
  }
})

test('RC-1: findSimilarDocs and source_window_get never leak sealed/ or agent_access=none documents', async () => {
  const overlapTopic = '生产根密钥轮换方案与核心薪酬审计流程说明'
  const secretCanary = 'SEALED_CANARY_UNIT_TEST_9981'
  const hiddenCanary = 'HIDDEN_ACCESS_NONE_8821'
  const seed = await commit({
    session: 'ui', lang: 'zh', source: 'human', description: 'seed sealed + hidden',
    writes: [
      { path: 'sealed/breakglass', body: `---\ntype: note\ncreated: ${day}\n---\n# Breakglass\n\n${overlapTopic} ${secretCanary}\n`, base_revision: 0 },
      { path: 'knowledge/hidden-comp', body: `---\ntype: note\ncreated: ${day}\n---\n# Hidden\n\n${overlapTopic} ${hiddenCanary}\n`, base_revision: 0 },
    ],
  }, { db: env.db, log: env.core.hub.log })
  assert.equal(seed.ok, true, JSON.stringify(seed))
  await env.db.query(`UPDATE documents SET agent_access = 'none' WHERE path = 'knowledge/hidden-comp'`)

  const hits = await findSimilarDocs(env.db, overlapTopic)
  assert.ok(!hits.some((h) => h.path.startsWith('sealed/')), `sealed/ leaked: ${JSON.stringify(hits)}`)
  assert.ok(!hits.some((h) => h.path === 'knowledge/hidden-comp'), `agent_access=none leaked: ${JSON.stringify(hits)}`)

  const src = await makeSource('rc1-sealed-src')
  await ingest(src.token, [{ externalId: 'rc1_m1', occurredAt: new Date(T0 + 500_000).toISOString(), text: overlapTopic }])
  await buildWindows(env.db, { idleMinutes: 1 }, T0 + 900_000)
  const win = (await env.db.query<{ id: string }>(`SELECT id FROM source_windows WHERE source_id=$1 ORDER BY closed_at DESC LIMIT 1`, [src.id])).rows[0]
  assert.ok(win)
  const admin = env.cfg.AA_ADMIN_TOKEN as string
  const res = await env.http('POST', '/api/v1/mcp', {
    token: admin,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'source_window_get', arguments: { window: win!.id } } },
  })
  assert.equal(res.status, 200)
  const sc = res.body.result.structuredContent as { similar_docs?: Array<{ path: string; excerpt?: string }>; vault_overview?: string }
  const nonEventText = JSON.stringify({ similar_docs: sc.similar_docs, vault_overview: sc.vault_overview })
  assert.ok(!nonEventText.includes(secretCanary) && !nonEventText.includes('sealed/breakglass'), 'source_window_get must never leak sealed/ content')
  assert.ok(!nonEventText.includes(hiddenCanary) && !nonEventText.includes('knowledge/hidden-comp'), 'source_window_get must never leak agent_access=none content')
})

test('RC-4: zoneOf mapping, safe additive leaf create in auto_append, and zero-flood pending patch handoff', async () => {
  assert.equal(zoneOf('calendar/2026-12'), 'calendar')
  assert.equal(zoneOf('areas/finance'), 'areas')
  assert.equal(zoneOf('research/paper-1'), 'knowledge')
  assert.equal(zoneOf('notes/scratch'), 'knowledge')
  assert.equal(zoneOf('courses/cs101'), 'other')

  const daily = { sourceId: 'src_daily', ...presetRules('daily') }
  assert.equal(resolveLevel(daily, { kind: 'doc_patch', zone: 'calendar', path: 'calendar/2026-12', confidence: 0.9, op: 'append', hasEvidence: true }, 0).level, 'auto_append')
  assert.equal(resolveLevel(daily, { kind: 'doc_patch', zone: 'areas', path: 'areas/finance', confidence: 0.9, op: 'append', hasEvidence: true }, 0).level, 'auto_append')
  assert.equal(resolveLevel(daily, { kind: 'doc_patch', zone: 'knowledge', path: 'knowledge/papers/rl-2026', confidence: 0.9, op: 'append', create: true, hasEvidence: true }, 0).level, 'auto_append')
  assert.equal(resolveLevel(daily, { kind: 'doc_patch', zone: 'journal', path: 'journal/2026/11/2026-11-30', confidence: 0.9, op: 'append', create: true, hasEvidence: true }, 0).level, 'auto_append')
  // Non-leaf knowledge or projects create still requires approval under auto_append
  assert.equal(resolveLevel(daily, { kind: 'doc_patch', zone: 'knowledge', path: 'knowledge/new-note', confidence: 0.9, op: 'append', create: true, hasEvidence: true }, 0).level, 'approve')
  assert.equal(resolveLevel(daily, { kind: 'doc_patch', zone: 'project', path: 'projects/new-proj', confidence: 0.9, op: 'append', create: true, hasEvidence: true }, 0).level, 'approve')
  // replace_text still falls back to approve with blockedReason
  const rep = resolveLevel(daily, { kind: 'doc_patch', zone: 'inbox', path: 'inbox/tasks', confidence: 0.92, op: 'replace_text', hasEvidence: true }, 0)
  assert.equal(rep.level, 'approve')
  assert.equal(rep.ruleLevel, 'auto_append')
  assert.equal(rep.blockedReason, 'replace_text_requires_task_or_approval')

  // Zero-flood safety net: conservative -> 0 wakes; hasTaskCandidate -> 0 wakes; daily replace_text -> 1 wake
  const emitted: Array<{ kind: string; details?: Record<string, unknown> }> = []
  const fakeEvents = { emit: (ev: { kind: string; details?: Record<string, unknown> }) => { emitted.push(ev) } } as any

  const consSrc = await makeSource('rc4-cons')
  await savePolicy(env.db, consSrc.id, { preset: 'conservative' })
  const consHit = await maybeEmitPendingPatchHandoff(env.db, fakeEvents, {
    windowId: 'win_cons', sourceId: consSrc.id, sourceName: 'cons', hasTaskCandidate: false,
    pendingPatches: [{
      id: 'cand_c1', kind: 'doc_patch', title: '关闭待办', confidence: 0.95, sourceId: consSrc.id, status: 'pending',
      payload: { target: { path: 'inbox/tasks' }, patch: { op: 'replace_text', text: 'x' } }, ruleLevel: 'approve', threshold: 0.85,
    }],
  })
  assert.equal(consHit, false)
  assert.equal(emitted.length, 0)

  const dailySrc = await makeSource('rc4-daily')
  await savePolicy(env.db, dailySrc.id, { preset: 'daily' })
  // When window already emitted a task candidate -> 0 extra wakes
  const dupHit = await maybeEmitPendingPatchHandoff(env.db, fakeEvents, {
    windowId: 'win_dup', sourceId: dailySrc.id, sourceName: 'daily', hasTaskCandidate: true,
    pendingPatches: [{
      id: 'cand_d0', kind: 'doc_patch', title: '关闭待办', confidence: 0.95, sourceId: dailySrc.id, status: 'pending',
      payload: { target: { path: 'inbox/tasks' }, patch: { op: 'replace_text', text: 'x' } }, ruleLevel: 'auto_append', threshold: 0.85,
    }],
  })
  assert.equal(dupHit, false)
  assert.equal(emitted.length, 0)

  // When 0 task candidates & replace_text under daily -> 1 deduped wake
  const okHit = await maybeEmitPendingPatchHandoff(env.db, fakeEvents, {
    windowId: 'win_ok', sourceId: dailySrc.id, sourceName: 'daily', hasTaskCandidate: false,
    pendingPatches: [{
      id: 'cand_d1', kind: 'doc_patch', title: '把待办改为待验收', confidence: 0.92, sourceId: dailySrc.id, status: 'pending',
      payload: { target: { path: 'inbox/tasks' }, patch: { op: 'replace_text', text: 'x' } }, ruleLevel: 'auto_append', threshold: 0.85,
    }],
  })
  assert.equal(okHit, true)
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0]!.details?.['handoffDedupeKey'], 'doc_patch_handoff:win_ok')
})

test('RC-2, RC-3 & RC-6: draft coercion, 1-shot worker Zod repair, passed outcome, screen context, and emergency urgency', async () => {
  const src = await makeSource('rc23-worker-src')
  const tBase = T0 + 1_200_000
  await ingest(src.token, [{ externalId: 'sev1_msg', occurredAt: new Date(tBase).toISOString(), text: 'SEV-1 production down on payments API, immediate mitigation required' }])
  await buildWindows(env.db, { idleMinutes: 1 }, tBase + 120_000)

  // Verify coercion directly on insertCandidates: string sideEffectsHint, stray evidence keys, stray target/patch on task
  const structure = await loadStructure(env.db, {})
  const winRow = (await env.db.query<WindowRow>(`SELECT * FROM source_windows WHERE source_id=$1 ORDER BY closed_at DESC LIMIT 1`, [src.id])).rows[0]!
  const evs = await windowEvents(env.db, winRow)
  const coerced = await insertCandidates(
    { db: env.db, sourceId: src.id, windowId: winRow.id, sourceKind: 'wechat', events: evs, structure },
    [{
      kind: 'task',
      title: 'SEV-1 payments outage',
      confidence: 0.95,
      evidence: [{ sourceId: src.id, externalId: 'sev1_msg', quote: 'SEV-1 production down', time: '2026-11-20T10:20:00Z', actor: '张三' }],
      goal: 'Mitigate payments outage immediately',
      done_when: 'Error rate restored below 0.1%',
      sideEffectsHint: ['external_send', 'device_tool'],
      target: { path: 'inbox/tasks' },
      patch: { op: 'append', text: 'stray' },
    }],
  )
  assert.equal(coerced.inserted.length, 1, JSON.stringify(coerced.reasons))
  // Verify RC-6 fallback urgency detection
  const taskEmitted: Array<{ kind: string; details?: Record<string, unknown> }> = []
  emitTaskCandidate({ emit: (ev: any) => taskEmitted.push(ev) } as any, coerced.inserted[0]!, 'Alerts')
  assert.equal(taskEmitted[0]!.details?.['urgency'], 'critical')

  // Verify buildScreenMessages includes curatedMemory, activeProjects, and openTodos
  const screenMsgs = buildScreenMessages({
    windowId: 'w1',
    source: { id: 's1', kind: 'slack', name: 'Ops' },
    subject: { label: 'alerts', kind: 'group' },
    range: { from: '2026-11-20T00:00:00Z', to: '2026-11-20T01:00:00Z' },
    events: [{ id: 1, externalId: 'e1', at: '2026-11-20T00:05:00Z', actor: 'Bot', text: 'alert', kind: 'message' }],
    structure: '',
    similar: [],
    todoDocs: [],
    curatedMemory: '用户是后端负责人',
    activeProjects: ['Payments (payments) [托管]'],
    openTodos: ['修复支付超时'],
  })
  assert.match(screenMsgs[1]!.content, /用户是后端负责人/)
  assert.match(screenMsgs[1]!.content, /Payments \(payments\)/)
  assert.match(screenMsgs[1]!.content, /修复支付超时/)

  // Verify Core Worker 1-shot Zod repair retry + 'passed' outcome in extraction_runs
  await completeWindow(env.db, winRow.id, 'done', {}, tBase + 130_000)
  const src2 = await makeSource('rc23-repair-src')
  const t2 = tBase + 300_000
  await ingest(src2.token, [{ externalId: 'rep_1', occurredAt: new Date(t2).toISOString(), text: '请明天前提交方案评审报告' }])
  await buildWindows(env.db, { idleMinutes: 1 }, t2 + 120_000)
  await env.db.query(`UPDATE source_windows SET state='done' WHERE source_id <> $1 AND state='closed'`, [src2.id])
  let callCount = 0
  const llm = fakeLlm([
    () => { callCount++; return { useful: true, reason: '明确交付请求', hints: ['评审报告'] } },
    () => {
      callCount++
      // Invalid: missing doneWhen -> triggers 1-shot repair retry!
      return { candidates: [{ kind: 'task', title: '提交方案评审报告', confidence: 0.9, evidence: [{ sourceId: src2.id, externalId: 'rep_1', quote: '请明天前提交方案评审报告' }], goal: '完成方案评审报告' }] }
    },
    (req) => {
      callCount++
      assert.ok(req.messages.some((m) => m.content.includes('未通过严格校验')), 'repair prompt must carry validation reasons')
      return { candidates: [{ kind: 'task', title: '提交方案评审报告', confidence: 0.9, evidence: [{ sourceId: src2.id, externalId: 'rep_1', quote: '请明天前提交方案评审报告' }], goal: '完成方案评审报告', doneWhen: ['评审报告已提交'] }] }
    },
  ])
  const worker = new ExtractionWorker({
    db: env.db, log: createRootLogger({ level: 'silent' }),
    cfg: { ...env.cfg, AA_EXTRACT_ENABLED: true, AA_MONITOR_MODE: 'worker', AA_EXTRACT_SCREEN: true, AA_MONITOR_ASSESS: 'anywhere' },
    hub: env.core.hub, tasks: env.core.chief.tasks, llm, events: env.core.chief.events, now: () => t2 + 130_000,
  })
  const run = await worker.runOnce({ maxWindows: 1, forceSource: src2.id })
  assert.equal(callCount, 3, 'expected screen + extract + 1 repair call')
  assert.equal(run.candidates, 1)
  const screenRun = (await env.db.query<{ outcome: string }>(
    `SELECT r.outcome FROM extraction_runs r JOIN source_windows w ON w.id = r.window_id WHERE w.source_id=$1 AND r.stage='screen' ORDER BY r.started_at DESC LIMIT 1`,
    [src2.id],
  )).rows[0]
  assert.equal(screenRun?.outcome, 'passed', 'passing pre-screen must record outcome="passed" (not "skipped")')

  // Verify LlmClient.json flags finish_reason=length cleanly
  const truncLlm = new LlmClient({
    baseUrl: 'http://127.0.0.1:1', apiKey: 'k', model: 'm',
    fetch: async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"useful": tr' }, finish_reason: 'length' }] }), { status: 200 }),
  })
  await assert.rejects(truncLlm.json([{ role: 'user', content: 'hi' }]), /finish_reason=length/)
})

test('RC-10 & 小毛刺 1: nudgeIdleProcessingWindows recovers unclosed windows and MONITOR_BOT_TOOLS exposes exact 11 read-only tools', async () => {
  // Verify exact 11 MONITOR_BOT_TOOLS and strict exclusion of mutating/side-effect tools
  assert.equal(MONITOR_BOT_TOOLS.length, 11)
  for (const need of ['project_board', 'session_list', 'session_outline', 'session_read', 'session_grep']) {
    assert.ok((MONITOR_BOT_TOOLS as readonly string[]).includes(need), `missing monitor read tool ${need}`)
  }
  for (const forbid of ['chief_board', 'agent_list', 'agent_ask', 'agent_send', 'session_open', 'project_dispatch', 'project_todo_add', 'proposal_create', 'device_call', 'browser_open']) {
    assert.ok(!(MONITOR_BOT_TOOLS as readonly string[]).includes(forbid), `forbidden monitor tool ${forbid}`)
  }

  // Verify nudge at turn 1 (>=5s idle) and fast requeue at turn 2 (>=10s idle)
  const src = await makeSource('rc10-nudge-src')
  const tNow = T0 + 2_000_000
  await ingest(src.token, [{ externalId: 'nudge_1', occurredAt: new Date(tNow - 60_000).toISOString(), text: '需要处理一条消息' }])
  await buildWindows(env.db, { idleMinutes: 1 }, tNow)
  const win = await claimWindow(env.db, tNow)
  assert.ok(win)
  await env.db.query(
    `INSERT INTO sessions(id, agent_id, state, kind, worker, title, privacy, turn_count, created_at, last_at)
     VALUES ('ses_mon_stuck', 'ag_monitor', 'idle', 'normal', true, '监控窗口', 'normal', 1, $1, $2)`,
    [tNow - 30_000, tNow - 8_000],
  )
  await env.db.query(`UPDATE source_windows SET session_id='ses_mon_stuck', session_archived=false WHERE id=$1`, [win!.id])

  const delivered: Array<{ sessionId: string; cmid?: string }> = []
  const fakeHub = {
    ...env.core.hub,
    deliver: async (sessionId: string, opts: { clientMessageId?: string }) => {
      delivered.push({ sessionId, cmid: opts.clientMessageId })
      return { landed: 'prompt', queued: false, inputId: 'in_1' }
    },
    archiveSession: async () => ({ archived: true }),
  } as any
  const worker = new ExtractionWorker({
    db: env.db, log: createRootLogger({ level: 'silent' }),
    cfg: env.cfg, hub: fakeHub, tasks: env.core.chief.tasks, now: () => tNow,
  })

  const pass1 = await worker.nudgeIdleProcessingWindows()
  assert.deepEqual(pass1, { nudged: 1, requeued: 0 })
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0]!.cmid, `window-nudge:${win!.id}`)

  // Still unclosed after nudge (turn_count=2, idle > 10s) -> fast-requeue to closed (30s retry, not 15m)
  await env.db.query(`UPDATE sessions SET turn_count=2, last_at=$1 WHERE id='ses_mon_stuck'`, [tNow - 15_000])
  const pass2 = await worker.nudgeIdleProcessingWindows()
  assert.deepEqual(pass2, { nudged: 0, requeued: 1 })
  const winAfter = (await env.db.query<{ state: string; next_attempt_at: number; session_archived: boolean }>(`SELECT state, next_attempt_at, session_archived FROM source_windows WHERE id=$1`, [win!.id])).rows[0]!
  assert.equal(winAfter.state, 'closed')
  assert.equal(winAfter.session_archived, true)
  assert.ok(Number(winAfter.next_attempt_at) <= tNow + 35_000, 'must requeue within ~30s instead of 15m')
})

test('todo candidate keeps list line concise and writes notes/acceptance to companion detail doc without leaking internal why', async () => {
  const bot = await agentToken('bot_todo_detail_sep')
  for (const toolName of BOT_TOOLS) {
    await env.db.query(`INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ('bot_todo_detail_sep',$1,true,$2)`, [toolName, Date.now()])
  }
  const src = await makeSource('微信课程通知')
  const tNow = T0 + 2_500_000
  await ingest(src.token, [{
    externalId: 'wx:paper_1',
    occurredAt: new Date(tNow - 60_000).toISOString(),
    text: '期末大作业要求：2000-5000字学术论文，PDF命名【姓名-学号】发至 course@example.edu，GB/T 7714-2015 引用格式，文末披露AI使用情况。',
  }])
  await buildWindows(env.db, { idleMinutes: 1 }, tNow)
  await env.db.query(`UPDATE source_windows SET state='done' WHERE source_id <> $1 AND state IN ('closed','processing')`, [src.id])
  const win = await claimWindow(env.db, tNow)
  assert.ok(win)

  const submit = await mcp(bot, {
    method: 'tools/call',
    params: {
      name: 'candidate_write',
      arguments: {
        window: win!.id,
        candidates: [{
          kind: 'todo',
          title: '提交课程期末论文',
          confidence: 0.92,
          target: { path: 'inbox/tasks', section: '## 待办', base_revision: 0 },
          line: {
            text: '提交课程期末论文',
            notes: '2000-5000字学术规范论文，PDF 命名【姓名-学号】发送至 course@example.edu。',
            acceptance: [
              '字数控制在 2000-5000 字',
              '使用 GB/T 7714-2015 引用格式',
              '文末披露大模型/AI 使用情况',
            ],
            prio: 'high',
          },
          evidence: [{ externalId: 'wx:paper_1', quote: '期末大作业要求：2000-5000字学术论文，PDF命名【姓名-学号】发至 course@example.edu' }],
          why: '已核对 memory.md 与待办文档确认未重复，属于纯静态备忘条目无需唤醒 Anywhere',
        }],
      },
    },
  })
  const submitBody = submit.body.result.structuredContent
  assert.equal(submitBody.ok, true, JSON.stringify(submitBody))
  const candId = (submitBody.candidates as { id: string }[])[0]!.id

  const candRow = (await env.db.query<any>(`SELECT * FROM candidates WHERE id=$1`, [candId])).rows[0]
  assert.ok(candRow)
  if (candRow.status !== 'applied') {
    const approve = await env.http('POST', `/api/v1/candidates/${candId}/decide`, { body: { action: 'approve' } })
    assert.equal(approve.status, 200, JSON.stringify(approve.body))
  }

  const tasksDoc = await getDoc(env.db, 'inbox/tasks')
  assert.ok(tasksDoc)
  const todoLine = tasksDoc!.body.split('\n').find((l) => l.includes('提交课程期末论文'))
  assert.ok(todoLine, 'todo list must contain concise title')
  assert.ok(!todoLine!.includes('course@example.edu'), 'todo list line must stay concise and not cram full requirements')
  assert.ok(!todoLine!.includes('GB/T 7714-2015'), 'todo list line must not contain detailed formatting specs')
  const linkMatch = todoLine!.match(/\[\[([^\]|]+)\|详情\]\]/)
  assert.ok(linkMatch?.[1], 'todo list line must link to companion detail doc')

  const detailDoc = await getDoc(env.db, linkMatch![1]!)
  assert.ok(detailDoc, 'companion detail doc must be created')
  assert.match(detailDoc!.body, /## 背景与说明/)
  assert.match(detailDoc!.body, /course@example\.edu/)
  assert.match(detailDoc!.body, /## 验收条件/)
  assert.match(detailDoc!.body, /GB\/T 7714-2015/)
  assert.match(detailDoc!.body, /文末披露大模型\/AI 使用情况/)
  assert.doesNotMatch(detailDoc!.body, /已核对 memory\.md/, 'internal why rationale must NEVER leak into todo detail doc')
  assert.doesNotMatch(detailDoc!.body, /静态备忘条目/, 'internal triage narration must NEVER leak into todo detail doc')
})
