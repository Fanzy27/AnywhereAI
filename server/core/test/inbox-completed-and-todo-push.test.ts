/**
 * Verification for:
 *  1. `GET /api/v1/inbox/completed`: retains ONLY decided delivery acceptances / agent blockers,
 *     decided agent-initiated task proposals, and decided session stop/archive confirmations,
 *     sorted newest-decided first, and strictly excludes pending items, transient CLI `app_request`
 *     permissions/questions, and extracted `candidates`.
 *  2. Todo vs doc_patch push tiering (`isUrgentTodoCandidate`, `dispatchTodoCandidatePush`, `classifyQuietCategory`)
 *     and `NotificationsService` push mapping for `calendar_conflict`, `project_escalation`, and `watcher_failed`.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, TestDevice, ev, type Env } from './helpers.ts'
import { createAcceptance, createProposal } from '../src/proposals/service.ts'
import { requestSessionConfirmation } from '../src/chief/confirmations.ts'
import { dispatchTodoCandidatePush, isUrgentTodoCandidate } from '../src/extract/notify.ts'
import { classifyQuietCategory } from '../src/chief/proactivity.ts'
import { mapPushNotification } from '../src/notifications/service.ts'
import { SourcesService } from '../src/sources/service.ts'
import type { DispatchPushOptions, PushService } from '../src/push/service.ts'

let tmpDir: string
let env: Env

before(async () => {
  tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-inbox-done-')))
  env = await makeEnv({ AA_DATA_DIR: tmpDir })
})

after(async () => {
  await env.close()
  rmSync(tmpDir, { recursive: true, force: true })
})

test('todo candidate push tiering: urgent todo = L1 bypassQuiet, normal todo = L2 quiet-respecting, doc_patch = silent L3', async () => {
  // Local noon: `isUrgentTodoCandidate` compares `due` with the host's local date, so a fixed UTC instant
  // fails on machines west of UTC (06:00Z is still Dec 2 in US time zones).
  const now = new Date(2026, 11, 3, 12, 0, 0).getTime()

  assert.equal(classifyQuietCategory({ kind: 'todo_candidate_urgent' }), 'urgent')
  assert.equal(classifyQuietCategory({ kind: 'todo_candidate' }), 'proactive')

  const urgentHigh = {
    id: 'cand_high',
    kind: 'todo' as const,
    title: '今天必须提交报销',
    evidence: [],
    payload: {
      line: { text: '提交报销', prio: 'high' as const },
      target: { path: 'todo.md', section: 'Today', base_revision: 1 },
      why: 'urgent',
    },
  }
  const urgentDueToday = {
    id: 'cand_due',
    kind: 'todo' as const,
    title: '审批合同',
    evidence: [],
    payload: {
      line: { text: '审批合同', due: '2026-12-03', prio: 'medium' as const },
      target: { path: 'todo.md', section: 'Today', base_revision: 1 },
      why: 'due today',
    },
  }
  const normalTodo = {
    id: 'cand_norm',
    kind: 'todo' as const,
    title: '下月整理书单',
    evidence: [],
    payload: {
      line: { text: '整理书单', due: '2027-01-15', prio: 'low' as const },
      target: { path: 'todo.md', section: 'Backlog', base_revision: 1 },
      why: 'normal',
    },
  }
  const docPatch = {
    id: 'cand_doc',
    kind: 'doc_patch' as const,
    title: '补充架构文档',
    evidence: [],
    payload: {
      target: { path: 'docs/arch.md', base_revision: 1, create: false },
      patch: { op: 'append' as const, text: 'x' },
      why: 'doc',
    },
  }

  assert.equal(isUrgentTodoCandidate(urgentHigh, now), true)
  assert.equal(isUrgentTodoCandidate(urgentDueToday, now), true)
  assert.equal(isUrgentTodoCandidate(normalTodo, now), false)
  assert.equal(isUrgentTodoCandidate(docPatch, now), false)

  const sent: DispatchPushOptions[] = []
  const fakePush = {
    dispatchAsync: (input: DispatchPushOptions) => { sent.push(input) },
  } as unknown as PushService

  dispatchTodoCandidatePush(fakePush, urgentHigh, '飞书群', now)
  dispatchTodoCandidatePush(fakePush, normalTodo, '邮件', now)
  dispatchTodoCandidatePush(fakePush, docPatch, '飞书群', now)

  assert.equal(sent.length, 2, 'doc_patch must never trigger Web Push')
  assert.equal(sent[0]!.payload.kind, 'waiting_user')
  assert.equal(sent[0]!.bypassQuiet, true)
  assert.equal(sent[0]!.payload.priority, 90)
  assert.equal(sent[0]!.payload.tag, 'cand:cand_high')
  assert.equal(sent[0]!.sourceKind, 'todo_candidate_urgent')

  assert.equal(sent[1]!.payload.kind, 'reminder_due')
  assert.equal(sent[1]!.bypassQuiet, undefined)
  assert.equal(sent[1]!.payload.priority, 72)
  assert.equal(sent[1]!.payload.tag, 'cand:cand_norm')
  assert.equal(sent[1]!.sourceKind, 'todo_candidate')

  // NotificationsService push mapper covers calendar_conflict, project_escalation, watcher_failed
  const calMapped = mapPushNotification({
    kind: 'calendar_conflict',
    ref: 'doc:calendar/2026-12',
  })
  assert.equal(calMapped.kind, 'notice')
  assert.equal(calMapped.url, '#/inbox')

  const escMapped = mapPushNotification({
    kind: 'project_escalation',
    ref: 'ses_proj_1',
  })
  assert.equal(escMapped.kind, 'notice')
  assert.equal(escMapped.url, '#/chat/ses_proj_1')

  const watchMapped = mapPushNotification({
    kind: 'watcher_failed',
  })
  assert.equal(watchMapped.kind, 'notice')
  assert.equal(watchMapped.url, '#/settings/notifications')
})

test('GET /api/v1/inbox/completed retains only decided acceptances, proposals, and session confirmations sorted newest-first', async () => {
  const db = env.hub.db
  const pair = await env.pairDevice('done-dev')
  const dev = new TestDevice(env, pair.token, 'done-dev')
  await dev.connect()
  try {
    await dev.upsertSession('ses_done_1', { title: '部署任务会话' })
    // Transient CLI permission request (`app_request`) — must NEVER enter completed archive
    await dev.append('ses_done_1', [
      ev('ses_done_1', 'app_request', 1, { requestId: 'req_perm_1', action: 'Run git status' }),
    ])

    // 1. Decided delivery acceptance (accepted) + decided agent blocker (rejected) + pending acceptance (excluded)
    const accAccepted = (await createAcceptance(db, {
      cardKind: 'acceptance',
      title: '前端构建交付验收',
      summary: '所有构建通过',
      ownerName: 'Alpha 管家',
    })).acceptance
    const decAcc1 = await env.http('POST', `/api/v1/acceptances/${accAccepted.id}/decide`, {
      body: { action: 'accept', note: '验证无误' },
    })
    assert.equal(decAcc1.status, 200)

    const accBlockerRejected = (await createAcceptance(db, {
      cardKind: 'blocker',
      blockerKind: 'decision',
      title: '是否切到新 CDN',
      summary: '需要切换确认',
      actionNeeded: '请拍板',
      ownerName: 'Alpha 管家',
    })).acceptance
    const decAcc2 = await env.http('POST', `/api/v1/acceptances/${accBlockerRejected.id}/decide`, {
      body: { action: 'reject', note: '下周再切' },
    })
    assert.equal(decAcc2.status, 200)

    const accPending = (await createAcceptance(db, {
      cardKind: 'acceptance',
      title: '仍在待验收的卡片',
      summary: '待处理',
    })).acceptance

    // 2. Decided proposal (rejected) + pending proposal (excluded)
    const propRejected = await createProposal(db, {
      title: '清理旧缓存提案',
      assessment: {
        feasible: true,
        reason: 'routine cleanup',
        goal: '释放磁盘',
        doneWhen: ['空间 > 10GB'],
        target: { mode: 'new', agentId: 'claude', deviceId: pair.deviceId },
        message: '请清理缓存',
        sideEffects: [],
        risk: 'low',
      },
    })
    assert.ok(propRejected)
    const decProp = await env.http('POST', `/api/v1/proposals/${propRejected.id}/decide`, {
      body: { action: 'reject', reason: '暂时保留' },
    })
    assert.equal(decProp.status, 200)

    const propPending = await createProposal(db, {
      title: '待审批提案',
      assessment: {
        feasible: true,
        reason: 'pending proposal',
        goal: '保持待处理',
        doneWhen: ['done'],
        target: { mode: 'new', agentId: 'claude', deviceId: pair.deviceId },
        message: 'pending',
        sideEffects: [],
        risk: 'low',
      },
    })
    assert.ok(propPending)

    // 3. Decided session confirmation (rejected) + pending confirmation (excluded)
    const confDecided = await requestSessionConfirmation(db, {
      sessionId: 'ses_done_1',
      action: 'agent_stop',
      reason: '检测到空闲超时',
      dropQueue: false,
      requestedBy: 'chief',
    })
    const decConf = await env.http('POST', `/api/v1/session-confirmations/${confDecided.id}/decide`, {
      body: { action: 'reject', reason: '我还在看日志' },
    })
    assert.equal(decConf.status, 200)

    const confPending = await requestSessionConfirmation(db, {
      sessionId: 'ses_done_1',
      action: 'session_archive',
      reason: '待确认归档',
      dropQueue: false,
      requestedBy: 'chief',
    })

    // 4. Decided extracted candidate row — must NEVER enter completed archive
    const sources = new SourcesService(db)
    const createdSrc = await sources.create({
      kind: 'wechat',
      name: '测试群',
      cloudAnalysis: true,
      monitoring: { mode: 'selected', targets: [{ id: 'g1', kind: 'group', label: 'G', enabled: true, note: '' }] },
    })
    await db.query(
      `INSERT INTO candidates(id, source_id, kind, title, payload, confidence, evidence, status, decided_by, decided_at, created_at)
       VALUES ($1,$2,'todo','已批准的待办建议',$3::jsonb,0.9,'[]'::jsonb,'applied','user',$4,$4)`,
      ['cand_done_1', createdSrc.source.id, JSON.stringify({ target: { path: 'todo.md', section: 'Today', base_revision: 1 }, line: { text: '测试' }, why: 'w' }), Date.now()],
    )

    // Query GET /api/v1/inbox/completed
    const res = await env.http('GET', '/api/v1/inbox/completed', { query: { limit: 20 } })
    assert.equal(res.status, 200)
    const items = res.body.items as Array<{
      kind: string
      id: string
      decidedAt: number
      acceptance?: { decidedBy?: string; decidedAt?: number; status: string }
      proposal?: { status: string }
      confirmation?: { status: string }
    }>

    const ids = items.map((x) => `${x.kind}:${x.id}`)
    assert.ok(ids.includes(`acceptance:${accAccepted.id}`), 'accepted delivery acceptance must be retained')
    assert.ok(ids.includes(`acceptance:${accBlockerRejected.id}`), 'rejected agent blocker must be retained')
    assert.ok(ids.includes(`proposal:${propRejected.id}`), 'decided proposal must be retained')
    assert.ok(ids.includes(`confirmation:${confDecided.id}`), 'decided confirmation must be retained')

    // Pending items, CLI app_requests, and candidates must NEVER appear.
    assert.ok(!ids.includes(`acceptance:${accPending.id}`), 'pending acceptance must be excluded')
    assert.ok(!ids.includes(`proposal:${propPending.id}`), 'pending proposal must be excluded')
    assert.ok(!ids.includes(`confirmation:${confPending.id}`), 'pending confirmation must be excluded')
    assert.ok(!items.some((x) => x.id === 'req_perm_1' || x.id === 'cand_done_1'), 'app_request and candidates must be excluded')

    // Reverse chronological order by decidedAt
    for (let i = 1; i < items.length; i++) {
      assert.ok(items[i - 1]!.decidedAt >= items[i]!.decidedAt, 'completed items must be sorted by decidedAt DESC')
    }

    const acceptedRow = items.find((x) => x.id === accAccepted.id)
    assert.equal(acceptedRow?.acceptance?.status, 'accepted')
    assert.equal(acceptedRow?.acceptance?.decidedBy, 'user')
    assert.ok(typeof acceptedRow?.acceptance?.decidedAt === 'number' && acceptedRow.acceptance.decidedAt > 0)
  } finally {
    dev.close()
  }
})
