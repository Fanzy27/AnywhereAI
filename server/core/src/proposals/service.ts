/**
 * Proposals: Anywhere's assessment result, the two approval gates and dispatch. Own work.
 *  gate 1 (approve)  → create a platform task + deliver the message to the chosen session (existing or new)
 *  gate 2 (delivery) → the user accepts the result; only then the task becomes done and the proposal is closed.
 * Core remains the single source of truth; dispatch is idempotent (a task/session already bound is not created twice).
 */
import { createHash } from 'node:crypto'
import {
  type AssessmentDraft as Assessment, type EvidenceRef, type Proposal, type ProposalTarget, type SideEffect,
} from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { Hub } from '../hub/hub.ts'
import type { ChiefEvents } from '../chief/events.ts'
import { TaskService } from '../chief/tasks.ts'
import { newId } from '../util/ids.ts'
import type { CandidateRow } from '../extract/candidates.ts'
import { inboxBus } from '../extract/inbox-bus.ts'
import { resolveModelEffort } from './model-select.ts'
import type { PushService } from '../push/service.ts'

export interface ProposalRow {
  id: string; candidate_id: string | null; title: string; goal: string; done_when: string[]; target: ProposalTarget
  message: string; side_effects: SideEffect[]; budget: { tokens?: number; minutes?: number } | null; risk: 'low' | 'medium' | 'high'
  content_hash: string; status: string; task_id: string | null; result_summary: string | null; rejection_reason: string | null
  evidence: EvidenceRef[] | null; acceptance_mode: 'user' | 'auto'; created_at: number; updated_at: number
  decision_note?: string | null
}

export function proposalView(r: ProposalRow): Proposal {
  return {
    id: r.id, ...(r.candidate_id !== null ? { candidateId: r.candidate_id } : {}), title: r.title, goal: r.goal, doneWhen: r.done_when,
    target: r.target, message: r.message, sideEffects: r.side_effects, ...(r.budget !== null ? { budget: r.budget } : {}), risk: r.risk,
    contentHash: r.content_hash, status: r.status as Proposal['status'], ...(r.task_id !== null ? { taskId: r.task_id } : {}),
    ...(r.result_summary !== null ? { resultSummary: r.result_summary } : {}),
    ...(r.rejection_reason !== null ? { rejectionReason: r.rejection_reason } : {}),
    ...(r.decision_note ? { decisionNote: r.decision_note } : {}),
    ...(r.evidence !== null ? { evidence: r.evidence } : {}), createdAt: r.created_at, updatedAt: r.updated_at,
  }
}

export function proposalHash(p: { title: string; goal: string; doneWhen: string[]; target: ProposalTarget; message: string; sideEffects: SideEffect[] }): string {
  return createHash('sha256').update(JSON.stringify({ title: p.title, goal: p.goal, doneWhen: p.doneWhen, target: p.target, message: p.message, sideEffects: p.sideEffects })).digest('hex')
}

export interface AgentInfo { agentId: string; deviceId: string; deviceName: string; kind: string; online: boolean; state?: string | undefined; cwd?: string | undefined; model?: string | undefined }
export interface SessionInfo { sessionId: string; agentId: string; deviceId: string; title?: string | undefined; cwd?: string | undefined; state: string; taskId?: string | undefined; turns?: number | undefined; summary?: string | undefined }

/** Device/agent inventory for Anywhere's assessment: only what the hub really advertises. */
export async function buildInventory(hub: Hub, db: Db): Promise<{ agents: AgentInfo[]; sessions: SessionInfo[] }> {
  const rows = (await db.query<{ id: string; name: string; node_hello: { agents?: { id: string; name: string; kind: string; state?: string; model?: string }[] } | null }>(
    `SELECT id, name, node_hello FROM devices WHERE revoked_at IS NULL ORDER BY id`)).rows
  const agents: AgentInfo[] = []
  for (const d of rows) for (const a of d.node_hello?.agents ?? []) {
    agents.push({ agentId: a.id, deviceId: d.id, deviceName: d.name, kind: a.kind, online: hub.isOnline(d.id), ...(a.state !== undefined ? { state: a.state } : {}), ...(a.model !== undefined ? { model: a.model } : {}) })
  }
  const srows = (await db.query<{ id: string; agent_id: string; device_id: string | null; title: string | null; cwd: string | null; state: string; task_id: string | null; last_seq: string | null }>(
    `SELECT s.id, s.agent_id, s.device_id, s.title, s.cwd, s.state, s.task_id, s.last_seq::text AS last_seq
       FROM sessions s WHERE s.state <> 'archived' AND s.worker = false ORDER BY s.last_at DESC LIMIT 100`)).rows
  const sessions: SessionInfo[] = srows.map((s) => ({
    sessionId: s.id, agentId: s.agent_id, deviceId: s.device_id ?? '', ...(s.title !== null ? { title: s.title } : {}),
    ...(s.cwd !== null ? { cwd: s.cwd } : {}), state: s.state, ...(s.task_id !== null ? { taskId: s.task_id } : {}),
  }))
  return { agents, sessions }
}

export interface CreateProposalInput { candidate: CandidateRow; assessment: Assessment; evidence: EvidenceRef[] }
export async function createProposal(db: Db, input: CreateProposalInput, now = Date.now(), opts?: { push?: PushService | undefined }): Promise<ProposalRow | undefined> {
  const a = input.assessment
  if (!a.feasible) return undefined
  const target: ProposalTarget = a.target ?? { mode: 'new' }
  const title = input.candidate.title
  const goal = a.goal ?? input.candidate.title
  const doneWhen = a.doneWhen ?? []
  const message = a.message ?? ''
  const sideEffects = a.sideEffects ?? []
  if (doneWhen.length === 0 || message === '') return undefined
  const hash = proposalHash({ title, goal, doneWhen, target, message, sideEffects })
  const r = await db.query<ProposalRow>(
    `INSERT INTO proposals(id, candidate_id, title, goal, done_when, target, message, side_effects, budget, risk, content_hash, status, evidence, acceptance_mode, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8::jsonb,$9::jsonb,$10,$11,'pending',$12::jsonb,'user',$13,$13) RETURNING *`,
    [newId('prop'), input.candidate.id, title.slice(0, 500), goal.slice(0, 20_000), JSON.stringify(doneWhen), JSON.stringify(target), message.slice(0, 8000),
      JSON.stringify(sideEffects), a.budget === undefined ? null : JSON.stringify(a.budget), a.risk ?? 'medium', hash, JSON.stringify(input.evidence), now])
  const row = r.rows[0]
  if (row !== undefined) {
    inboxBus.emit()
    const priority = row.risk === 'high' ? 90 : 75
    opts?.push?.dispatchAsync({
      payload: {
        title: `新任务提案：${row.title}`.slice(0, 120),
        body: row.goal.slice(0, 180),
        kind: 'proposal',
        tag: `prop:${row.id}`,
        url: `#/inbox/${row.id}`,
        priority,
        ts: now,
      },
      dedupeKey: `push:prop:${row.id}`,
      urgency: row.risk === 'high' ? 'high' : 'normal',
    })
  }
  return row
}

export async function listProposals(db: Db, f: { status?: string | undefined; limit: number }): Promise<Proposal[]> {
  const args: unknown[] = []
  let where = ''
  if (f.status !== undefined) { args.push(f.status); where = `WHERE status = $${String(args.length)}` }
  args.push(Math.min(Math.max(f.limit, 1), 100))
  return (await db.query<ProposalRow>(`SELECT * FROM proposals ${where} ORDER BY created_at DESC LIMIT $${String(args.length)}`, args)).rows.map(proposalView)
}

export async function getProposalRow(db: Db, id: string): Promise<ProposalRow | undefined> {
  return (await db.query<ProposalRow>(`SELECT * FROM proposals WHERE id=$1`, [id])).rows[0]
}

export interface DispatchDeps { db: Db; hub: Hub; tasks: TaskService; log?: Log | undefined; events?: ChiefEvents | undefined }
export interface DispatchResult { ok: boolean; code?: string; message?: string; sessionId?: string; taskId?: string }

/**
 * Dispatch an approved proposal: create the platform task, open/reuse the session and deliver the message.
 * Idempotent: the bound task/session is reused on retry; a delivered message is not sent twice (clientMessageId).
 */
export async function dispatchProposal(deps: DispatchDeps, row: ProposalRow, now = Date.now()): Promise<DispatchResult> {
  const t = row.target
  let taskId = row.task_id ?? undefined
  try {
    // 1. task
    if (taskId === undefined) {
      const agentId = t.mode === 'reuse' ? undefined : t.agentId
      const task = await deps.tasks.create('chief', {
        title: row.title, goal: row.goal, doneWhen: row.done_when,
        ...(agentId !== undefined ? { agentId } : {}), ...(t.deviceId !== undefined ? { deviceId: t.deviceId } : {}),
      })
      taskId = task.id
      await deps.db.query(`UPDATE tasks SET proposal_id=$2, state='queued', updated_at=$3 WHERE id=$1`, [taskId, row.id, now])
      await deps.db.query(`UPDATE proposals SET task_id=$2, updated_at=$3 WHERE id=$1`, [row.id, taskId, now])
    }
    // 2. session
    let sessionId: string
    if (t.mode === 'reuse') {
      if (t.sessionId === undefined) return { ok: false, code: 'E_VALIDATION', message: '提案要求复用会话但没有 sessionId' }
      sessionId = t.sessionId
      await deps.hub.store.require(sessionId)
    } else {
      if (t.deviceId === undefined || t.agentId === undefined) return { ok: false, code: 'E_VALIDATION', message: '提案要求新建会话但缺少 agent/device' }
      const opened = await deps.hub.openSession({
        deviceId: t.deviceId, agentId: t.agentId, mode: 'new', startedBy: 'chief', taskId,
        ...(t.cwd !== undefined ? { cwd: t.cwd } : {}), ...(t.title !== undefined ? { title: t.title } : {}),
        permissionMode: t.permission === 'read' ? 'read' : t.permission === 'full' ? 'full' : 'write',
        ...(t.model !== undefined ? { model: t.model } : {}), ...(t.effort !== undefined ? { effort: t.effort } : {}),
      })
      sessionId = opened.session.id
    }
    await deps.tasks.bindSession(taskId, sessionId)
    // 3. message (idempotent per proposal: one clientMessageId)
    // the user's reply travels with the work so the executing agent sees it
    const text = row.decision_note?.trim() ? `${row.message}\n\n——\n用户批注：${row.decision_note.trim()}` : row.message
    await deps.hub.deliver(sessionId, { text, when: 'now', clientMessageId: `proposal:${row.id}` })
    await deps.db.query(`UPDATE proposals SET status='dispatched', updated_at=$2 WHERE id=$1`, [row.id, now])
    await deps.db.query(`UPDATE tasks SET state='running', updated_at=$2 WHERE id=$1 AND state IN ('queued','paused')`, [taskId, now])
    return { ok: true, sessionId, taskId }
  } catch (e) {
    const code = typeof e === 'object' && e !== null && 'code' in e ? String((e as { code: unknown }).code) : 'E_INTERNAL'
    const message = e instanceof Error ? e.message : String(e)
    deps.log?.warn({ proposalId: row.id, code, message }, 'proposal dispatch failed')
    if (taskId !== undefined) await deps.db.query(`UPDATE proposals SET task_id=$2, updated_at=$3 WHERE id=$1`, [row.id, taskId, now])
    return { ok: false, code, message }
  }
}

export interface DecideProposalInput { action: 'approve' | 'reject' | 'defer'; reason?: string | undefined; acceptance?: 'user' | 'auto' | undefined; message?: string | undefined; note?: string | undefined; model?: string | undefined; effort?: string | undefined }
export interface DecideProposalDeps extends DispatchDeps { tasks: TaskService }
export async function decideProposal(deps: DecideProposalDeps, id: string, input: DecideProposalInput, now = Date.now()): Promise<{ ok: boolean; code?: string; proposal?: Proposal }> {
  const row = await getProposalRow(deps.db, id)
  if (row === undefined) return { ok: false, code: 'E_NOT_FOUND' }
  if (!['pending', 'approved', 'deferred'].includes(row.status)) return { ok: false, code: 'E_PROPOSAL_STATE' }
  const note = (input.note ?? '').trim().slice(0, 2000)
  if (input.action === 'reject' || input.action === 'defer') {
    const why = note !== '' ? note : (input.reason ?? '').slice(0, 2000)
    await deps.db.query(`UPDATE proposals SET status=$2, rejection_reason=$3, decision_note=$5, updated_at=$4 WHERE id=$1`,
      [id, input.action === 'reject' ? 'rejected' : 'deferred', why, now, note === '' ? null : note])
    inboxBus.emit()
    deps.hub.analytics?.recordProposalDecision({
      proposalId: id,
      candidateId: row.candidate_id,
      action: input.action,
      note: note === '' ? null : note,
      reason: why === '' ? null : why,
      at: now,
    })
    return { ok: true, proposal: proposalView((await getProposalRow(deps.db, id)) as ProposalRow) }
  }
  // approve: the user may have edited the message; the approval binds the payload currently displayed
  const editedFields: string[] = []
  if (input.message !== undefined && input.message !== row.message) editedFields.push('message')
  if (input.model !== undefined && input.model !== row.target.model) editedFields.push('model')
  if (input.effort !== undefined && input.effort !== row.target.effort) editedFields.push('effort')
  const message = input.message ?? row.message
  let target = row.target
  if (input.model !== undefined || input.effort !== undefined) {
    // model / effort only make sense for a session this approval opens; they must exist in the device's real catalogue
    if (target.mode !== 'new' || target.agentId === undefined || target.deviceId === undefined) return { ok: false, code: 'E_VALIDATION' }
    const picked = await resolveModelEffort(deps.hub, target.deviceId, target.agentId, input.model, input.effort)
    target = { ...target, ...picked }
  }
  const hash = proposalHash({ title: row.title, goal: row.goal, doneWhen: row.done_when, target, message, sideEffects: row.side_effects })
  const mode = input.acceptance ?? 'user'
  if (mode !== row.acceptance_mode) editedFields.push('acceptance')
  await deps.db.query(`UPDATE proposals SET status='approved', message=$2, content_hash=$3, acceptance_mode=$4, target=$6::jsonb, decision_note=$7, updated_at=$5 WHERE id=$1`,
    [id, message, hash, mode, now, JSON.stringify(target), note === '' ? null : note])
  inboxBus.emit()
  const fresh = (await getProposalRow(deps.db, id)) as ProposalRow
  const dispatched = await dispatchProposal(deps, fresh, now)
  const latest = (await getProposalRow(deps.db, id)) as ProposalRow
  inboxBus.emit()
  deps.hub.analytics?.recordProposalDecision({
    proposalId: id,
    candidateId: row.candidate_id,
    action: 'approve',
    note: note === '' ? null : note,
    editedByUser: editedFields.length > 0,
    editedFields,
    acceptanceMode: mode,
    model: target.model ?? null,
    effort: target.effort ?? null,
    taskId: latest.task_id,
    executionSessionId: dispatched.sessionId ?? (target.mode === 'reuse' ? target.sessionId ?? null : null),
    dispatchOk: dispatched.ok,
    dispatchCode: dispatched.code ?? null,
    at: now,
  })
  return dispatched.ok ? { ok: true, proposal: proposalView(latest) } : { ok: true, proposal: proposalView(latest), code: dispatched.code }
}

// ── delivery acceptance (gate 2) ────────────────────────────────────────────────────────────────────────────

/** Automatic acceptance needs: reversible side effects only, low risk, a non-empty result and a completed turn. */
export function autoAcceptable(p: { side_effects: SideEffect[]; risk: string }, summary: string): boolean {
  if (summary.trim() === '') return false
  if (p.risk !== 'low') return false
  return p.side_effects.every((e) => e.kind === 'doc_write')
}
export interface AcceptanceRow { id: string; proposal_id: string; task_id: string | null; status: string; summary: string | null; diff: unknown; evidence: unknown; decided_by: string | null; decided_at: number | null; reason: string | null; created_at: number }

/** Create the pending delivery card for every proposal whose task reached review/failed. Idempotent. */
export async function sweepAcceptances(deps: DispatchDeps, now = Date.now()): Promise<number> {
  const rows = (await deps.db.query<ProposalRow & { task_state: string; task_result: string | null; task_evidence: unknown }>(
    `SELECT p.*, t.state AS task_state, t.result AS task_result, t.evidence AS task_evidence
       FROM proposals p JOIN tasks t ON t.id = p.task_id
      WHERE p.status IN ('dispatched','running') AND t.state IN ('review','failed')`)).rows
  let created = 0
  for (const p of rows) {
    const summary = p.task_result === null ? '' : p.task_result.slice(0, 20_000)
    await deps.db.query(`UPDATE proposals SET status='awaiting_acceptance', result_summary=COALESCE(result_summary,$2), updated_at=$3 WHERE id=$1`,
      [p.id, p.task_result === null ? null : summary, now])
    // Auto-accept (user's choice at approval time): only for reversible document writes, low risk and a real result.
    if (p.acceptance_mode === 'auto' && autoAcceptable(p, summary)) {
      await deps.tasks.accept(p.task_id as string, Array.isArray(p.task_evidence) ? (p.task_evidence as unknown[]) : [], summary || undefined)
      await deps.db.query(`UPDATE acceptances SET status='accepted', decided_by='system', decided_at=$2, reason='自动验收（提案声明的条件满足）' WHERE proposal_id=$1 AND status='pending'`, [p.id, now])
      await deps.db.query(`UPDATE proposals SET status='done', updated_at=$2 WHERE id=$1`, [p.id, now])
      deps.events?.emit({ kind: 'task_done', ...(p.task_id !== null ? { taskId: p.task_id } : {}), summary: `proposal ${p.id} "${p.title}" accepted automatically`.slice(0, 1_000) })
      deps.hub.analytics?.recordAcceptanceDecision({ proposalId: p.id, taskId: p.task_id, action: 'auto_accept', by: 'system', reason: '自动验收（提案声明的条件满足）', at: now })
      inboxBus.emit()
      continue
    }
    const accId = newId('acc')
    const r = await deps.db.query(
      `INSERT INTO acceptances(id, proposal_id, task_id, status, summary, evidence, created_at) VALUES ($1,$2,$3,'pending',$4,$5::jsonb,$6)
       ON CONFLICT (proposal_id) WHERE status='pending' DO NOTHING`,
      [accId, p.id, p.task_id, summary, JSON.stringify(p.task_evidence ?? null), now])
    if ((r.rowCount ?? 0) > 0) {
      created++
      deps.hub.analytics?.recordAcceptanceCreated({ acceptanceId: accId, proposalId: p.id, taskId: p.task_id, summary, createdAt: now })
    }
  }
  if (created > 0) inboxBus.emit()
  return created
}

export interface DecideAcceptanceInput { action: 'accept' | 'reject'; reason?: string | undefined; note?: string | undefined }
export async function decideAcceptance(deps: DecideProposalDeps, id: string, input: DecideAcceptanceInput, now = Date.now()): Promise<{ ok: boolean; code?: string }> {
  const acc = (await deps.db.query<AcceptanceRow>(`SELECT * FROM acceptances WHERE id=$1`, [id])).rows[0]
  if (acc === undefined) return { ok: false, code: 'E_NOT_FOUND' }
  if (acc.status !== 'pending') return { ok: false, code: 'E_CANDIDATE_DECIDED' }
  const prop = await getProposalRow(deps.db, acc.proposal_id)
  if (prop === undefined) return { ok: false, code: 'E_NOT_FOUND' }
  const note = (input.note ?? '').trim().slice(0, 2000)
  if (input.action === 'accept') {
    if (prop.task_id !== null) await deps.tasks.accept(prop.task_id, Array.isArray(acc.evidence) ? (acc.evidence as unknown[]).filter((x) => x !== null) : [], acc.summary ?? undefined)
    await deps.db.query(`UPDATE acceptances SET status='accepted', decided_by='user', decided_at=$2, decision_note=$3 WHERE id=$1`, [id, now, note === '' ? null : note])
    await deps.db.query(`UPDATE proposals SET status='done', updated_at=$2 WHERE id=$1`, [prop.id, now])
    deps.events?.emit({ kind: 'task_done', ...(prop.task_id !== null ? { taskId: prop.task_id } : {}), summary: `proposal ${prop.id} "${prop.title}" accepted by the user; delivery reviewed${note !== '' ? `. User's reply: ${note}` : ''}`.slice(0, 1_000) })
    deps.hub.analytics?.recordAcceptanceDecision({ acceptanceId: id, proposalId: prop.id, taskId: prop.task_id, action: 'accept', by: 'user', note: note === '' ? null : note, at: now })
  } else {
    if (prop.task_id !== null) await deps.db.query(`UPDATE tasks SET state='failed', updated_at=$2 WHERE id=$1`, [prop.task_id, now])
    const why = (note !== '' ? note : (input.reason ?? '')).slice(0, 2000)
    await deps.db.query(`UPDATE acceptances SET status='rejected', decided_by='user', decided_at=$2, reason=$3, decision_note=$4 WHERE id=$1`, [id, now, why, note === '' ? null : note])
    await deps.db.query(`UPDATE proposals SET status='failed', rejection_reason=$2, updated_at=$3 WHERE id=$1`, [prop.id, why, now])
    deps.events?.emit({ kind: 'task_failed', ...(prop.task_id !== null ? { taskId: prop.task_id } : {}), summary: `proposal ${prop.id} "${prop.title}" was rejected at delivery: ${why.slice(0, 300)}`.slice(0, 1_000) })
    deps.hub.analytics?.recordAcceptanceDecision({ acceptanceId: id, proposalId: prop.id, taskId: prop.task_id, action: 'reject', by: 'user', note: note === '' ? null : note, reason: why === '' ? null : why, at: now })
  }
  inboxBus.emit()
  return { ok: true }
}

export async function listAcceptances(db: Db, f: { status?: string | undefined; limit: number }): Promise<{ id: string; proposalId: string; taskId?: string; status: string; summary?: string; createdAt: number }[]> {
  const args: unknown[] = []
  let where = ''
  if (f.status !== undefined) { args.push(f.status); where = `WHERE status = $${String(args.length)}` }
  args.push(Math.min(Math.max(f.limit, 1), 100))
  return (await db.query<AcceptanceRow>(`SELECT * FROM acceptances ${where} ORDER BY created_at DESC LIMIT $${String(args.length)}`, args)).rows.map((r) => ({
    id: r.id, proposalId: r.proposal_id, ...(r.task_id !== null ? { taskId: r.task_id } : {}), status: r.status,
    ...(r.summary !== null ? { summary: r.summary } : {}), createdAt: r.created_at,
  }))
}

