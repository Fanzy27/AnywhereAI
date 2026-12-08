/**
 * Proposals: Anywhere's assessment result, the two approval gates and dispatch. Own work.
 *  gate 1 (approve)  → create a platform task + deliver the message to the chosen session (existing or new)
 *  gate 2 (delivery) → the user accepts the result; only then the task becomes done and the proposal is closed.
 * Core remains the single source of truth; dispatch is idempotent (a task/session already bound is not created twice).
 */
import { createHash } from 'node:crypto'
import { applyTodoPatch, parseTodos } from '@anywhereai/docs'
import {
  ProtocolError,
  ProposalTarget,
  type Acceptance,
  type AcceptanceCompletedTodo,
  type AcceptanceDocLink,
  type AcceptanceFileLink,
  type AcceptanceImage,
  type AcceptanceReply,
  type AcceptanceTodoLink,
  type AcceptanceTurnState,
  type AcceptanceUrlLink,
  type AssessmentDraft as Assessment,
  type BlockerKind,
  type EvidenceRef,
  type InboxCardKind,
  type InboxInputOption,
  type NodeHello,
  type Proposal,
  type SideEffect,
} from '@anywhereai/protocol'
import type { Db, Tx } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { deviceIdentityKeys, type Hub } from '../hub/hub.ts'
import type { ChiefEvents } from '../chief/events.ts'
import {
  ACCEPTANCE_REPLY_TIMEOUT_DEFAULT_HOURS,
  clampAcceptanceReplyTimeoutHours,
  type ProactivitySettings,
} from '../chief/proactivity.ts'
import { TaskService } from '../chief/tasks.ts'
import { newId } from '../util/ids.ts'
import { KeyedQueue } from '../util/sync.ts'
import type { CandidateRow } from '../extract/candidates.ts'
import { inboxBus } from '../extract/inbox-bus.ts'
import { resolveModelEffort } from './model-select.ts'
import type { PushService } from '../push/service.ts'
import type { Notifications } from '../notifications/service.ts'
import { isPathWithinRoot, normalizeProjectPath, pickDeepestProject } from '../projects/paths.ts'
import { commit } from '../docs/commit.ts'
import { getDoc } from '../docs/query.ts'
import type { Tokenizer } from '../docs/tokenize.ts'
import type { DocEventSink } from '../docs/types.ts'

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
export interface SessionInfo { sessionId: string; agentId: string; deviceId: string; title?: string | undefined; cwd?: string | undefined; state: string; taskId?: string | undefined; projectId?: string | undefined; turns?: number | undefined; summary?: string | undefined }
export interface ProjectInventoryInfo {
  projectId: string
  name: string
  slug: string
  description: string
  deviceId: string
  rootPath: string
  docPath: string | null
  botAgentId: string | null
  botSessionId: string | null
  defaultAgentId: string | null
  autonomyMode: string
  statusSummary: string
}

/** Device/agent/project inventory for Anywhere's assessment: only what the hub really advertises. */
export async function buildInventory(hub: Hub, db: Db): Promise<{ agents: AgentInfo[]; sessions: SessionInfo[]; projects: ProjectInventoryInfo[] }> {
  const rows = (await db.query<{ id: string; name: string; node_hello: { agents?: { id: string; name: string; kind: string; state?: string; model?: string }[] } | null }>(
    `SELECT id, name, node_hello FROM devices WHERE revoked_at IS NULL ORDER BY id`)).rows
  const agents: AgentInfo[] = []
  for (const d of rows) for (const a of d.node_hello?.agents ?? []) {
    agents.push({ agentId: a.id, deviceId: d.id, deviceName: d.name, kind: a.kind, online: hub.isOnline(d.id), ...(a.state !== undefined ? { state: a.state } : {}), ...(a.model !== undefined ? { model: a.model } : {}) })
  }
  const srows = (await db.query<{ id: string; agent_id: string; device_id: string | null; title: string | null; cwd: string | null; state: string; task_id: string | null; project_id: string | null; last_seq: string | null }>(
    `SELECT s.id, s.agent_id, s.device_id, s.title, s.cwd, s.state, s.task_id, s.project_id, s.last_seq::text AS last_seq
       FROM sessions s WHERE s.state <> 'archived' AND s.worker = false ORDER BY s.last_at DESC LIMIT 100`)).rows
  const sessions: SessionInfo[] = srows.map((s) => ({
    sessionId: s.id, agentId: s.agent_id, deviceId: s.device_id ?? '', ...(s.title !== null ? { title: s.title } : {}),
    ...(s.cwd !== null ? { cwd: s.cwd } : {}), state: s.state, ...(s.task_id !== null ? { taskId: s.task_id } : {}),
    ...(s.project_id !== null ? { projectId: s.project_id } : {}),
  }))
  const prows = (await db.query<{
    id: string; name: string; slug: string; description: string; device_id: string; root_path: string; doc_path: string | null
    bot_agent_id: string | null; bot_session_id: string | null; default_agent_id: string | null; autonomy_mode: string; status_summary: string
  }>(
    `SELECT id, name, slug, description, device_id, root_path, doc_path, bot_agent_id, bot_session_id, default_agent_id, autonomy_mode, status_summary
       FROM projects WHERE status <> 'archived' ORDER BY updated_at DESC, id ASC LIMIT 100`)).rows
  const projects: ProjectInventoryInfo[] = prows.map((p) => ({
    projectId: p.id, name: p.name, slug: p.slug, description: p.description, deviceId: p.device_id, rootPath: p.root_path,
    docPath: p.doc_path, botAgentId: p.bot_agent_id, botSessionId: p.bot_session_id, defaultAgentId: p.default_agent_id,
    autonomyMode: p.autonomy_mode, statusSummary: p.status_summary,
  }))
  return { agents, sessions, projects }
}

export interface CreateProposalInput { candidate?: CandidateRow | undefined; title?: string | undefined; assessment: Assessment; evidence?: EvidenceRef[] | undefined }
export async function createProposal(db: Db, input: CreateProposalInput, now = Date.now(), opts?: { push?: PushService | undefined }): Promise<ProposalRow | undefined> {
  const a = input.assessment
  if (!a.feasible) return undefined
  let target: ProposalTarget = a.target ?? { mode: 'new' }
  const title = (input.title ?? input.candidate?.title ?? '').trim()
  const goal = (a.goal ?? title).trim()
  const doneWhen = a.doneWhen ?? []
  const message = a.message ?? ''
  const sideEffects = a.sideEffects ?? []
  if (!title || doneWhen.length === 0 || message === '') return undefined

  if (target.mode === 'project_bot') {
    let projId = target.projectId
    if (!projId && target.deviceId && target.cwd) {
      const onDev = (await db.query<{ id: string; root_path: string }>(
        `SELECT id, root_path FROM projects WHERE device_id = $1 AND status <> 'archived' AND bot_agent_id IS NOT NULL`,
        [target.deviceId],
      )).rows
      projId = pickDeepestProject(onDev, target.cwd)?.id
    }
    if (!projId) return undefined
    const proj = (await db.query<{ id: string; status: string; device_id: string; root_path: string; bot_agent_id: string | null; bot_session_id: string | null }>(
      `SELECT id, status, device_id, root_path, bot_agent_id, bot_session_id FROM projects WHERE id=$1`,
      [projId],
    )).rows[0]
    if (!proj || proj.status === 'archived' || !proj.bot_agent_id || !proj.bot_session_id) return undefined
    target = {
      ...target,
      projectId: proj.id,
      botAgentId: proj.bot_agent_id,
      deviceId: proj.device_id,
      cwd: target.cwd ?? proj.root_path,
    }
  } else if (target.mode === 'new' && target.projectId) {
    const proj = (await db.query<{
      id: string; status: string; device_id: string; root_path: string; default_agent_id: string | null
      default_permission: 'read' | 'write' | 'full'; default_mode_id: string | null; default_model: string | null; default_effort: string | null
    }>(
      `SELECT id, status, device_id, root_path, default_agent_id, default_permission, default_mode_id, default_model, default_effort FROM projects WHERE id=$1`,
      [target.projectId],
    )).rows[0]
    if (proj && proj.status !== 'archived') {
      const resolvedAgentId = target.agentId ?? proj.default_agent_id ?? undefined
      const resolvedPermission = target.permission ?? proj.default_permission
      const matchesDefaultAgent = !proj.default_agent_id || resolvedAgentId === proj.default_agent_id
      target = {
        ...target,
        projectId: proj.id,
        deviceId: target.deviceId ?? proj.device_id,
        cwd: target.cwd ?? proj.root_path,
        ...(resolvedAgentId !== undefined ? { agentId: resolvedAgentId } : {}),
        permission: resolvedPermission,
        ...(target.modeId === undefined && matchesDefaultAgent && proj.default_mode_id && resolvedPermission === proj.default_permission
          ? { modeId: proj.default_mode_id }
          : {}),
        ...(target.model === undefined && matchesDefaultAgent && proj.default_model ? { model: proj.default_model } : {}),
        ...(target.effort === undefined && matchesDefaultAgent && proj.default_effort ? { effort: proj.default_effort } : {}),
      }
    }
  }

  const hash = proposalHash({ title, goal, doneWhen, target, message, sideEffects })
  const r = await db.query<ProposalRow>(
    `INSERT INTO proposals(id, candidate_id, title, goal, done_when, target, message, side_effects, budget, risk, content_hash, status, evidence, acceptance_mode, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8::jsonb,$9::jsonb,$10,$11,'pending',$12::jsonb,'user',$13,$13) RETURNING *`,
    [newId('prop'), input.candidate?.id ?? null, title.slice(0, 500), goal.slice(0, 20_000), JSON.stringify(doneWhen), JSON.stringify(target), message.slice(0, 8000),
      JSON.stringify(sideEffects), a.budget === undefined ? null : JSON.stringify(a.budget), a.risk ?? 'medium', hash, JSON.stringify(input.evidence ?? []), now])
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

/** Decided agent-initiated task proposals for the Inbox Completed archive. */
export async function listCompletedProposals(db: Db, limit = 50): Promise<Proposal[]> {
  const lim = Math.min(Math.max(limit, 1), 100)
  return (await db.query<ProposalRow>(
    `SELECT * FROM proposals
      WHERE status IN ('approved', 'dispatched', 'running', 'awaiting_acceptance', 'done', 'failed', 'rejected')
      ORDER BY updated_at DESC, created_at DESC
      LIMIT $1`,
    [lim],
  )).rows.map(proposalView)
}

export async function getProposalRow(db: Db, id: string): Promise<ProposalRow | undefined> {
  return (await db.query<ProposalRow>(`SELECT * FROM proposals WHERE id=$1`, [id])).rows[0]
}

export interface DispatchDeps { db: Db; hub: Hub; tasks: TaskService; log?: Log | undefined; events?: ChiefEvents | undefined }
export interface DispatchResult { ok: boolean; code?: string; message?: string; sessionId?: string; taskId?: string }

const proposalDecisionQueue = new KeyedQueue()

/** Look up an already-bound non-archived session on `taskId` so dispatch retries never leak duplicate sessions. */
async function findBoundActiveSession(
  db: Db,
  taskId: string,
  target: { deviceId?: string | undefined; agentId?: string | undefined },
): Promise<string | undefined> {
  const taskRow = (await db.query<{ session_ids: unknown }>(`SELECT session_ids FROM tasks WHERE id=$1`, [taskId])).rows[0]
  const sids = Array.isArray(taskRow?.session_ids)
    ? taskRow.session_ids.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    : []
  if (sids.length === 0) return undefined
  const sess = (await db.query<{ id: string; device_id: string | null; agent_id: string }>(
    `SELECT id, device_id, agent_id FROM sessions
      WHERE id = ANY($1::text[]) AND state <> 'archived'
      ORDER BY last_at DESC, created_at DESC`,
    [sids],
  )).rows
  const matched = sess.find(
    (s) =>
      (target.deviceId === undefined || s.device_id === target.deviceId) &&
      (target.agentId === undefined || s.agent_id === target.agentId),
  )
  return matched?.id
}

/**
 * Dispatch an approved proposal: create the platform task, open/reuse the session and deliver the message.
 * Idempotent: the bound task/session is reused on retry; a delivered message is not sent twice (clientMessageId).
 */
export async function dispatchProposal(deps: DispatchDeps, row: ProposalRow, now = Date.now()): Promise<DispatchResult> {
  const t = row.target
  let taskId = row.task_id ?? undefined
  try {
    if (t.mode === 'project_bot') {
      if (!t.projectId) return { ok: false, code: 'E_VALIDATION', message: '提案缺少 projectId' }
      const proj = (await deps.db.query<{
        id: string; name: string; status: string; device_id: string; root_path: string; bot_agent_id: string | null
        bot_device_id: string | null; bot_session_id: string | null; default_agent_id: string | null; default_permission: 'read' | 'write' | 'full'
        default_mode_id: string | null; default_model: string | null; default_effort: string | null
      }>(
        `SELECT id, name, status, device_id, root_path, bot_agent_id, bot_device_id, bot_session_id, default_agent_id, default_permission, default_mode_id, default_model, default_effort FROM projects WHERE id=$1`,
        [t.projectId],
      )).rows[0]
      if (!proj || proj.status === 'archived') {
        return { ok: false, code: 'E_CONFLICT', message: '关联项目不存在或已归档' }
      }
      if (!proj.bot_agent_id || !proj.bot_session_id) {
        if (t.fallbackMode === 'new' && proj.default_agent_id) {
          if (taskId === undefined) {
            const task = await deps.tasks.create('chief', {
              title: row.title, goal: row.goal, doneWhen: row.done_when,
              agentId: proj.default_agent_id, deviceId: proj.device_id,
            })
            taskId = task.id
            await deps.db.query(`UPDATE tasks SET proposal_id=$2, state='queued', updated_at=$3 WHERE id=$1`, [taskId, row.id, now])
            await deps.db.query(`UPDATE proposals SET task_id=$2, updated_at=$3 WHERE id=$1`, [row.id, taskId, now])
          }
          let fallbackSid = await findBoundActiveSession(deps.db, taskId, { deviceId: proj.device_id, agentId: proj.default_agent_id })
          if (fallbackSid === undefined) {
            const opened = await deps.hub.openSession({
              deviceId: proj.device_id, agentId: proj.default_agent_id, mode: 'new', startedBy: 'chief', taskId,
              projectId: proj.id, cwd: proj.root_path, permissionMode: proj.default_permission,
              ...(proj.default_mode_id ? { modeId: proj.default_mode_id } : {}),
              ...(proj.default_model ? { model: proj.default_model } : {}),
              ...(proj.default_effort ? { effort: proj.default_effort } : {}),
            })
            fallbackSid = opened.session.id
            await deps.tasks.bindSession(taskId, fallbackSid)
          }
          const text = row.decision_note?.trim() ? `${row.message}\n\n——\n用户批注：${row.decision_note.trim()}` : row.message
          await deps.hub.deliver(fallbackSid, { text, when: 'after_turn', clientMessageId: `proposal:${row.id}`, origin: { kind: 'automation', source: 'chief' } })
          await deps.db.query(`UPDATE proposals SET status='dispatched', updated_at=$2 WHERE id=$1`, [row.id, now])
          await deps.db.query(`UPDATE tasks SET state='running', updated_at=$2 WHERE id=$1 AND state IN ('queued','paused')`, [taskId, now])
          return { ok: true, sessionId: fallbackSid, taskId }
        }
        return { ok: false, code: 'E_CONFLICT', message: '项目管家未启用' }
      }

      if (taskId === undefined) {
        const task = await deps.tasks.create('chief', {
          title: row.title, goal: row.goal, doneWhen: row.done_when,
          agentId: proj.bot_agent_id, deviceId: proj.bot_device_id ?? proj.device_id,
        })
        taskId = task.id
        await deps.db.query(`UPDATE tasks SET proposal_id=$2, state='queued', updated_at=$3 WHERE id=$1`, [taskId, row.id, now])
        await deps.db.query(`UPDATE proposals SET task_id=$2, updated_at=$3 WHERE id=$1`, [row.id, taskId, now])
      }
      const sessionId = proj.bot_session_id
      await deps.tasks.bindSession(taskId, sessionId)
      const doneLines = row.done_when.length > 0 ? `\n\n验收标准：\n${row.done_when.map((x) => `- ${x}`).join('\n')}` : ''
      const noteBlock = row.decision_note?.trim() ? `\n\n——\n用户批注：${row.decision_note.trim()}` : ''
      const text = [
        `[用户已批准提案并交给项目管家路由 · proposal=${row.id} · task=${taskId}]`,
        `项目：${proj.name} (${proj.id})｜绑定设备：${proj.device_id}｜工作目录：${proj.root_path}`,
        `目标：${row.goal}`,
        `${row.message}${doneLines}${noteBlock}`,
        `路由提示：如需在本设备执行会话中落地，请在调用 agent_send 时传入 task="${taskId}" 并保持 reply_to="bot"。`,
      ].join('\n')
      const cmid = `proposal:${row.id}`
      const inputId = '00000000-0000-4000-8000-' + createHash('sha256').update(cmid).digest('hex').slice(0, 12)
      await deps.db.query(
        `INSERT INTO agent_dispatch_receipts(actor,request_id,session_id,input_id,from_session,reply_to,project_id,dispatch_depth,agent_id,device_id,task_id,intent_id,created_at)
         VALUES('chief',$1,$2,$3,NULL,'user',$4,1,$5,$6,$7,0,$8) ON CONFLICT DO NOTHING`,
        [cmid, sessionId, inputId, proj.id, proj.bot_agent_id, proj.bot_device_id ?? proj.device_id, taskId, now],
      )
      const proposalPreview = `[${proj.name}] ${row.title.replace(/\s+/g, ' ').trim()}`.slice(0, 180)
      await deps.hub.deliver(sessionId, { text, when: 'after_turn', inputId, clientMessageId: cmid, origin: { kind: 'automation', source: 'chief' }, preview: proposalPreview })
      await deps.db.query(`UPDATE proposals SET status='dispatched', updated_at=$2 WHERE id=$1`, [row.id, now])
      await deps.db.query(`UPDATE tasks SET state='running', updated_at=$2 WHERE id=$1 AND state IN ('queued','paused')`, [taskId, now])
      return { ok: true, sessionId, taskId }
    }

    // Detect Project-Bot-authored proposals (`target.projectId` + `target.botAgentId` stamped by ToolRouter.proposalCreate)
    // so approved work runs with `origin='bot'` and delivers a quiet `reply_to='bot'` receipt back to the Project Bot.
    let botProj: { id: string; status: string; device_id: string; bot_agent_id: string; bot_session_id: string } | undefined
    if (t.projectId && t.botAgentId) {
      const pRow = (await deps.db.query<{
        id: string; status: string; device_id: string; bot_agent_id: string | null; bot_session_id: string | null
      }>(
        `SELECT id, status, device_id, bot_agent_id, bot_session_id FROM projects WHERE id=$1`,
        [t.projectId],
      )).rows[0]
      if (pRow && pRow.status !== 'archived' && pRow.bot_agent_id && pRow.bot_session_id) {
        botProj = {
          id: pRow.id,
          status: pRow.status,
          device_id: pRow.device_id,
          bot_agent_id: pRow.bot_agent_id,
          bot_session_id: pRow.bot_session_id,
        }
      }
    }

    // 1. task
    if (taskId === undefined) {
      const agentId = t.mode === 'reuse' ? undefined : t.agentId
      const task = await deps.tasks.create(botProj ? botProj.bot_agent_id : 'chief', {
        title: row.title, goal: row.goal, doneWhen: row.done_when,
        ...(agentId !== undefined ? { agentId } : {}), ...(t.deviceId !== undefined ? { deviceId: t.deviceId } : {}),
        ...(botProj ? { origin: 'bot' as const } : {}),
      })
      taskId = task.id
      await deps.db.query(`UPDATE tasks SET proposal_id=$2, state='queued', updated_at=$3 WHERE id=$1`, [taskId, row.id, now])
      await deps.db.query(`UPDATE proposals SET task_id=$2, updated_at=$3 WHERE id=$1`, [row.id, taskId, now])
    }
    // 2. session
    let sessionId: string
    let resolvedAgentId: string | undefined = t.mode === 'reuse' ? undefined : t.agentId
    let resolvedDeviceId: string | undefined = t.deviceId
    if (t.mode === 'reuse') {
      if (t.sessionId === undefined) return { ok: false, code: 'E_VALIDATION', message: '提案要求复用会话但没有 sessionId' }
      sessionId = t.sessionId
      const sessRow = await deps.hub.store.require(sessionId)
      resolvedAgentId = sessRow.agent_id
      resolvedDeviceId = sessRow.device_id ?? resolvedDeviceId
    } else {
      if (t.deviceId === undefined || t.agentId === undefined) return { ok: false, code: 'E_VALIDATION', message: '提案要求新建会话但缺少 agent/device' }
      const existingSid = await findBoundActiveSession(deps.db, taskId, { deviceId: t.deviceId, agentId: t.agentId })
      if (existingSid !== undefined) {
        sessionId = existingSid
      } else {
        const opened = await deps.hub.openSession({
          deviceId: t.deviceId, agentId: t.agentId, mode: 'new', startedBy: 'chief', taskId,
          ...(t.projectId !== undefined ? { projectId: t.projectId } : {}),
          ...(t.cwd !== undefined ? { cwd: t.cwd } : {}), ...(t.title !== undefined ? { title: t.title } : {}),
          permissionMode: t.permission ?? 'full',
          ...(t.modeId !== undefined ? { modeId: t.modeId } : {}),
          ...(t.model !== undefined ? { model: t.model } : {}), ...(t.effort !== undefined ? { effort: t.effort } : {}),
        })
        sessionId = opened.session.id
      }
    }
    await deps.tasks.bindSession(taskId, sessionId)
    // 3. message (idempotent per proposal: one clientMessageId)
    // the user's reply travels with the work so the executing agent sees it
    const text = row.decision_note?.trim() ? `${row.message}\n\n——\n用户批注：${row.decision_note.trim()}` : row.message
    const cmid = `proposal:${row.id}`
    if (botProj) {
      const inputId = '00000000-0000-4000-8000-' + createHash('sha256').update(cmid).digest('hex').slice(0, 12)
      await deps.db.query(
        `INSERT INTO agent_dispatch_receipts(actor,request_id,session_id,input_id,from_session,reply_to,project_id,dispatch_depth,agent_id,device_id,task_id,intent_id,created_at)
         VALUES($1,$2,$3,$4,$5,'bot',$6,1,$7,$8,$9,0,$10) ON CONFLICT DO NOTHING`,
        [botProj.bot_agent_id, cmid, sessionId, inputId, botProj.bot_session_id, botProj.id, resolvedAgentId ?? 'agent', resolvedDeviceId ?? botProj.device_id, taskId, now],
      )
      await deps.hub.deliver(sessionId, { text, when: 'after_turn', inputId, clientMessageId: cmid, origin: { kind: 'automation', source: 'project_bot' } })
    } else {
      await deps.hub.deliver(sessionId, { text, when: 'after_turn', clientMessageId: cmid, origin: { kind: 'automation', source: 'chief' } })
    }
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

export interface DecideProposalInput { action: 'approve' | 'reject' | 'defer'; reason?: string | undefined; acceptance?: 'user' | 'auto' | undefined; message?: string | undefined; note?: string | undefined; model?: string | undefined; effort?: string | undefined; target?: ProposalTarget | undefined }
export interface DecideProposalDeps extends DispatchDeps {
  tasks: TaskService
  tokenize?: Tokenizer | undefined
  emit?: DocEventSink | undefined
}
export async function decideProposal(deps: DecideProposalDeps, id: string, input: DecideProposalInput, now = Date.now()): Promise<{ ok: boolean; code?: string; proposal?: Proposal }> {
  return proposalDecisionQueue.run(id, () => decideProposalLocked(deps, id, input, now))
}

async function decideProposalLocked(deps: DecideProposalDeps, id: string, input: DecideProposalInput, now = Date.now()): Promise<{ ok: boolean; code?: string; proposal?: Proposal }> {
  const row = await getProposalRow(deps.db, id)
  if (row === undefined) return { ok: false, code: 'E_NOT_FOUND' }
  if (!['pending', 'approved', 'deferred'].includes(row.status)) return { ok: false, code: 'E_PROPOSAL_STATE' }
  const note = (input.note ?? '').trim().slice(0, 2000)
  if (input.action === 'reject' || input.action === 'defer') {
    const why = note !== '' ? note : (input.reason ?? '').slice(0, 2000)
    const upd = await deps.db.query(
      `UPDATE proposals SET status=$2, rejection_reason=$3, decision_note=$5, updated_at=$4 WHERE id=$1 AND status IN ('pending','approved','deferred')`,
      [id, input.action === 'reject' ? 'rejected' : 'deferred', why, now, note === '' ? null : note],
    )
    if ((upd.rowCount ?? 0) === 0) return { ok: false, code: 'E_PROPOSAL_STATE' }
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
  // approve: the user may have edited the message or overridden the target; the approval binds the payload currently displayed
  const editedFields: string[] = []
  if (input.message !== undefined && input.message !== row.message) editedFields.push('message')
  if (input.model !== undefined && input.model !== row.target.model) editedFields.push('model')
  if (input.effort !== undefined && input.effort !== row.target.effort) editedFields.push('effort')
  const message = input.message ?? row.message
  let target = row.target
  if (input.target !== undefined) {
    const parsedOverride = ProposalTarget.safeParse(input.target)
    if (!parsedOverride.success) return { ok: false, code: 'E_VALIDATION' }
    let override = parsedOverride.data
    const governedProjectId = row.target.projectId ?? override.projectId
    if (governedProjectId) {
      const proj = (await deps.db.query<{
        id: string; status: string; device_id: string; root_path: string; bot_agent_id: string | null; default_agent_id: string | null; default_permission: 'read' | 'write' | 'full'
      }>(
        `SELECT id, status, device_id, root_path, bot_agent_id, default_agent_id, default_permission FROM projects WHERE id=$1`,
        [governedProjectId],
      )).rows[0]
      if (!proj || proj.status === 'archived') return { ok: false, code: 'E_CONFLICT' }
      if (override.mode === 'reuse') {
        if (!override.sessionId) return { ok: false, code: 'E_VALIDATION' }
        const sess = (await deps.db.query<{ id: string; project_id: string | null; device_id: string | null; worker: boolean }>(
          `SELECT id, project_id, device_id, worker FROM sessions WHERE id=$1`,
          [override.sessionId],
        )).rows[0]
        if (!sess || sess.worker === true || sess.project_id !== proj.id || sess.device_id !== proj.device_id) {
          return { ok: false, code: 'E_FORBIDDEN' }
        }
        override = { ...override, projectId: proj.id, deviceId: proj.device_id }
      } else if (override.mode === 'new') {
        if (override.deviceId !== undefined && override.deviceId !== proj.device_id) {
          return { ok: false, code: 'E_FORBIDDEN' }
        }
        let nextCwd = proj.root_path
        if (override.cwd !== undefined) {
          nextCwd = normalizeProjectPath(override.cwd)
          if (!isPathWithinRoot(nextCwd, proj.root_path)) {
            return { ok: false, code: 'E_FORBIDDEN' }
          }
        }
        const nextAgentId = override.agentId ?? proj.default_agent_id ?? undefined
        if (nextAgentId) {
          if (
            nextAgentId === 'chief' ||
            nextAgentId === 'ag_monitor' ||
            nextAgentId === 'ag_reporter' ||
            nextAgentId === deps.hub.cfg.AA_MONITOR_AGENT_ID ||
            nextAgentId === deps.hub.cfg.AA_REPORTER_AGENT_ID
          ) {
            return { ok: false, code: 'E_FORBIDDEN' }
          }
          const botProj = (await deps.db.query<{ id: string }>(
            `SELECT id FROM projects WHERE bot_agent_id = $1 AND status <> 'archived' LIMIT 1`,
            [nextAgentId],
          )).rows[0]
          if (botProj) {
            return { ok: false, code: 'E_FORBIDDEN' }
          }
          const devRow = (await deps.db.query<{ node_hello: { agents?: Array<{ id: string; kind?: string }> } | null }>(
            `SELECT node_hello FROM devices WHERE id=$1`,
            [proj.device_id],
          )).rows[0]
          const decl = devRow?.node_hello?.agents?.find((a) => a.id === nextAgentId)
          if (decl && (decl.kind === 'super' || decl.kind === 'server-bot')) {
            return { ok: false, code: 'E_FORBIDDEN' }
          }
          const botDev = (await deps.db.query<{ id: string }>(
            `SELECT id FROM devices
              WHERE revoked_at IS NULL
                AND EXISTS (
                  SELECT 1 FROM jsonb_array_elements(COALESCE(node_hello->'agents', '[]'::jsonb)) ag
                   WHERE ag->>'id' = $1 AND ag->>'kind' IN ('super', 'server-bot')
                )
              LIMIT 1`,
            [nextAgentId],
          )).rows[0]
          if (botDev) {
            return { ok: false, code: 'E_FORBIDDEN' }
          }
        }
        override = {
          ...override,
          projectId: proj.id,
          deviceId: proj.device_id,
          cwd: nextCwd,
          ...(nextAgentId ? { agentId: nextAgentId } : {}),
          permission: override.permission ?? proj.default_permission,
        }
      } else {
        if (!proj.bot_agent_id) return { ok: false, code: 'E_CONFLICT' }
        override = {
          ...override,
          projectId: proj.id,
          botAgentId: proj.bot_agent_id,
          deviceId: proj.device_id,
          cwd: proj.root_path,
        }
      }
    }
    target = override
    editedFields.push('target')
  }
  if (input.model !== undefined || input.effort !== undefined) {
    // model / effort only make sense for a session this approval opens; they must exist in the device's real catalogue
    if (target.mode !== 'new' || target.agentId === undefined || target.deviceId === undefined) return { ok: false, code: 'E_VALIDATION' }
    const picked = await resolveModelEffort(deps.hub, target.deviceId, target.agentId, input.model, input.effort)
    target = { ...target, ...picked }
  }
  const hash = proposalHash({ title: row.title, goal: row.goal, doneWhen: row.done_when, target, message, sideEffects: row.side_effects })
  const mode = input.acceptance ?? 'user'
  if (mode !== row.acceptance_mode) editedFields.push('acceptance')
  const updApprove = await deps.db.query(
    `UPDATE proposals SET status='approved', message=$2, content_hash=$3, acceptance_mode=$4, target=$6::jsonb, decision_note=$7, updated_at=$5 WHERE id=$1 AND status IN ('pending','approved','deferred')`,
    [id, message, hash, mode, now, JSON.stringify(target), note === '' ? null : note],
  )
  if ((updApprove.rowCount ?? 0) === 0) return { ok: false, code: 'E_PROPOSAL_STATE' }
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

// ── delivery & Super Agent acceptance cards ─────────────────────────────────────────────────────────────────

/** Automatic acceptance needs: reversible side effects only, low risk, a non-empty result and a completed turn. */
export function autoAcceptable(p: { side_effects: SideEffect[]; risk: string }, summary: string): boolean {
  if (summary.trim() === '') return false
  if (p.risk !== 'low') return false
  return p.side_effects.every((e) => e.kind === 'doc_write')
}

export interface AcceptanceRow {
  id: string
  card_kind?: string | null
  blocker_kind?: string | null
  proposal_id: string | null
  task_id: string | null
  status: string
  turn_state?: string | null
  user_replied_at?: number | null
  stale_notified_at?: number | null
  last_read_at?: number | null
  title: string | null
  context: string | null
  action_needed?: string | null
  usage_hint?: string | null
  input_options?: unknown
  allow_custom_input?: boolean | null
  sensitive_input?: boolean | null
  criteria: unknown
  summary: string | null
  diff: unknown
  evidence: unknown
  project_id: string | null
  session_id: string | null
  docs: unknown
  files?: unknown
  links?: unknown
  images?: unknown
  linked_todos?: unknown
  completed_todos?: unknown
  owner_agent_id: string | null
  owner_session_id: string | null
  owner_name: string | null
  replies: unknown
  decided_by: string | null
  decided_at: number | null
  reason: string | null
  decision_note?: string | null
  idempotency_key?: string | null
  created_at: number
  updated_at?: number | null
  // Enriched columns from LEFT JOINs
  prop_title?: string | null
  prop_goal?: string | null
  prop_done_when?: unknown
  prop_target?: ProposalTarget | null
  proj_name?: string | null
  proj_slug?: string | null
  proj_doc_path?: string | null
  proj_bot_session_id?: string | null
  sess_title?: string | null
  sess_privacy?: string | null
  task_sessions?: unknown
  owner_sess_id?: string | null
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim().slice(0, 2_000)).slice(0, 50)
}

function sanitizeVaultDocPath(raw: string): string | undefined {
  if (!raw || raw.includes('\0') || /[\r\n]/.test(raw)) return undefined
  const normalized = raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .replace(/\/+$/, '')
    .replace(/\.md$/i, '')
  if (!normalized) return undefined
  const segs = normalized.split('/')
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return undefined
  const lower = normalized.toLowerCase()
  if (lower === 'sealed' || lower.startsWith('sealed/')) return undefined
  return normalized.slice(0, 400)
}

function normalizeDocLinks(raw: unknown): AcceptanceDocLink[] {
  if (!Array.isArray(raw)) return []
  const out: AcceptanceDocLink[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item === 'string') {
      const clean = sanitizeVaultDocPath(item)
      if (!clean || seen.has(clean)) continue
      seen.add(clean)
      out.push({ path: clean })
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>
      const clean = typeof o['path'] === 'string' ? sanitizeVaultDocPath(o['path']) : undefined
      if (!clean || seen.has(clean)) continue
      seen.add(clean)
      const title = typeof o['title'] === 'string' && o['title'].trim() !== '' ? o['title'].trim().slice(0, 200) : undefined
      out.push({ path: clean, ...(title !== undefined ? { title } : {}) })
    }
    if (out.length >= 20) break
  }
  return out
}

function normalizeInputOptions(raw: unknown): InboxInputOption[] {
  if (!Array.isArray(raw)) return []
  const out: InboxInputOption[] = []
  const seen = new Set<string>()
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (typeof item === 'string') {
      const label = item.trim().slice(0, 500)
      if (!label) continue
      const id = `opt_${String(i + 1)}`
      if (seen.has(id)) continue
      seen.add(id)
      out.push({ id, label })
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>
      const label = typeof o['label'] === 'string' ? o['label'].trim().slice(0, 500) : ''
      if (!label) continue
      const id = (typeof o['id'] === 'string' && o['id'].trim() !== '' ? o['id'].trim() : `opt_${String(i + 1)}`).slice(0, 120)
      if (seen.has(id)) continue
      seen.add(id)
      const hint = typeof o['hint'] === 'string' && o['hint'].trim() !== '' ? o['hint'].trim().slice(0, 1_000) : undefined
      out.push({ id, label, ...(hint !== undefined ? { hint } : {}) })
    }
    if (out.length >= 20) break
  }
  return out
}

function normalizeTodoLinks(raw: unknown): AcceptanceTodoLink[] {
  if (!Array.isArray(raw)) return []
  const out: AcceptanceTodoLink[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const todoId = typeof o['todoId'] === 'string' ? o['todoId'].trim().slice(0, 120) : ''
    const docPath = typeof o['docPath'] === 'string' ? (sanitizeVaultDocPath(o['docPath']) ?? '') : ''
    if (!todoId || !docPath) continue
    const key = `${docPath}#${todoId}`
    if (seen.has(key)) continue
    seen.add(key)
    const text = typeof o['text'] === 'string' && o['text'].trim() !== '' ? o['text'].trim().slice(0, 500) : undefined
    out.push({ todoId, docPath, ...(text !== undefined ? { text } : {}) })
    if (out.length >= 20) break
  }
  return out
}

function normalizeCompletedTodos(raw: unknown): AcceptanceCompletedTodo[] {
  if (!Array.isArray(raw)) return []
  const out: AcceptanceCompletedTodo[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const todoId = typeof o['todoId'] === 'string' ? o['todoId'].trim().slice(0, 120) : ''
    const docPath = typeof o['docPath'] === 'string' ? o['docPath'].trim().slice(0, 400) : ''
    const completedAt = typeof o['completedAt'] === 'number' && Number.isFinite(o['completedAt']) ? o['completedAt'] : undefined
    const changesetId = typeof o['changesetId'] === 'string' && o['changesetId'].trim() !== '' ? o['changesetId'].trim().slice(0, 120) : undefined
    if (!todoId || !docPath || completedAt === undefined) continue
    out.push({ todoId, docPath, ...(changesetId !== undefined ? { changesetId } : {}), completedAt })
    if (out.length >= 20) break
  }
  return out
}

function normalizeReplies(raw: unknown): AcceptanceReply[] {
  if (!Array.isArray(raw)) return []
  const out: AcceptanceReply[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const id = typeof o['id'] === 'string' && o['id'] !== '' ? o['id'] : undefined
    const by = o['by'] === 'user' || o['by'] === 'agent' ? o['by'] : undefined
    const text = typeof o['text'] === 'string' && o['text'].trim() !== '' ? o['text'].trim() : undefined
    const createdAt = typeof o['createdAt'] === 'number' && Number.isFinite(o['createdAt']) ? o['createdAt'] : undefined
    const action = o['action'] === 'reply' || o['action'] === 'accept' || o['action'] === 'reject' || o['action'] === 'update' ? o['action'] : undefined
    if (!id || !by || !text || createdAt === undefined) continue
    out.push({ id, by, text, createdAt, ...(action !== undefined ? { action } : {}) })
  }
  return out.slice(-100)
}

function isValidDeviceFilePath(raw: string): boolean {
  if (!raw || raw.length > 4_000 || raw.includes('\0') || /[\r\n]/.test(raw)) return false
  if (raw.split(/[\\/]+/).includes('..')) return false
  return raw.startsWith('/') || raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\') || /^[A-Za-z]:[\\/]/.test(raw)
}

function normalizeSafeHttpUrl(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 4_000) return undefined
  try {
    const parsed = new URL(trimmed)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return undefined
    if (parsed.username || parsed.password) return undefined
    return parsed.href.slice(0, 4_000)
  } catch {
    return undefined
  }
}

function normalizeFileLinks(
  raw: unknown,
  deviceNames?: ReadonlyMap<string, string>,
  deviceRedirects?: ReadonlyMap<string, string>,
): AcceptanceFileLink[] {
  if (!Array.isArray(raw)) return []
  const out: AcceptanceFileLink[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const storedDeviceId = typeof o['deviceId'] === 'string' ? o['deviceId'].trim().slice(0, 120) : ''
    const rawDeviceId = storedDeviceId ? (deviceRedirects?.get(storedDeviceId) ?? storedDeviceId) : ''
    const rawPath = typeof o['path'] === 'string' ? o['path'].trim().slice(0, 4_000) : ''
    const hasDevice = Boolean(rawDeviceId && isValidDeviceFilePath(rawPath))
    const attachmentId = typeof o['attachmentId'] === 'string' && o['attachmentId'].trim() !== '' ? o['attachmentId'].trim().slice(0, 120) : undefined
    if (!hasDevice && !attachmentId) continue
    const key = hasDevice ? `dev:${rawDeviceId}\u0000${rawPath}` : `att:${attachmentId!}`
    if (seen.has(key)) continue
    seen.add(key)
    const liveName = hasDevice ? (deviceNames?.get(rawDeviceId) ?? deviceNames?.get(storedDeviceId)) : undefined
    const storedName = typeof o['deviceName'] === 'string' && o['deviceName'].trim() !== '' ? o['deviceName'].trim().slice(0, 200) : undefined
    const deviceName = hasDevice ? (liveName && liveName.trim() !== '' ? liveName.trim().slice(0, 200) : storedName) : undefined
    const name = typeof o['name'] === 'string' && o['name'].trim() !== '' ? o['name'].trim().slice(0, 500) : undefined
    const size = typeof o['size'] === 'number' && Number.isFinite(o['size']) && o['size'] >= 0 ? Math.floor(o['size']) : undefined
    const sha256 = typeof o['sha256'] === 'string' && /^[0-9a-f]{64}$/i.test(o['sha256'].trim()) ? o['sha256'].trim().toLowerCase() : undefined
    const title = typeof o['title'] === 'string' && o['title'].trim() !== '' ? o['title'].trim().slice(0, 200) : undefined
    const description = typeof o['description'] === 'string' && o['description'].trim() !== '' ? o['description'].trim().slice(0, 500) : undefined
    const mimeType = typeof o['mimeType'] === 'string' && o['mimeType'].trim() !== '' ? o['mimeType'].trim().slice(0, 120) : undefined
    out.push({
      ...(hasDevice ? { deviceId: rawDeviceId, path: rawPath } : {}),
      ...(deviceName !== undefined ? { deviceName } : {}),
      ...(attachmentId !== undefined ? { attachmentId } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(sha256 !== undefined ? { sha256 } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
    })
    if (out.length >= 30) break
  }
  return out
}

function normalizeUrlLinks(raw: unknown): AcceptanceUrlLink[] {
  if (!Array.isArray(raw)) return []
  const out: AcceptanceUrlLink[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item === 'string') {
      const url = normalizeSafeHttpUrl(item)
      if (!url || seen.has(url)) continue
      seen.add(url)
      out.push({ url })
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>
      const url = typeof o['url'] === 'string' ? normalizeSafeHttpUrl(o['url']) : undefined
      if (!url || seen.has(url)) continue
      seen.add(url)
      const title = typeof o['title'] === 'string' && o['title'].trim() !== '' ? o['title'].trim().slice(0, 200) : undefined
      const description = typeof o['description'] === 'string' && o['description'].trim() !== '' ? o['description'].trim().slice(0, 500) : undefined
      out.push({
        url,
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
      })
    }
    if (out.length >= 20) break
  }
  return out
}

function normalizeImages(
  raw: unknown,
  deviceNames?: ReadonlyMap<string, string>,
  deviceRedirects?: ReadonlyMap<string, string>,
): AcceptanceImage[] {
  if (!Array.isArray(raw)) return []
  const out: AcceptanceImage[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const storedDeviceId = typeof o['deviceId'] === 'string' && o['deviceId'].trim() !== '' ? o['deviceId'].trim().slice(0, 120) : undefined
    const deviceId = storedDeviceId ? (deviceRedirects?.get(storedDeviceId) ?? storedDeviceId) : undefined
    const rawPath = typeof o['path'] === 'string' ? o['path'].trim().slice(0, 4_000) : ''
    const path = rawPath && isValidDeviceFilePath(rawPath) ? rawPath : undefined
    const attachmentId = typeof o['attachmentId'] === 'string' && o['attachmentId'].trim() !== '' ? o['attachmentId'].trim().slice(0, 120) : undefined
    const url = typeof o['url'] === 'string' ? normalizeSafeHttpUrl(o['url']) : undefined
    const hasDevice = Boolean(deviceId && path)
    if (!hasDevice && !attachmentId && !url) continue
    const key = hasDevice ? `dev:${deviceId!}\u0000${path!}` : attachmentId ? `att:${attachmentId}` : `url:${url!}`
    if (seen.has(key)) continue
    seen.add(key)
    const liveName = hasDevice && deviceId ? (deviceNames?.get(deviceId) ?? (storedDeviceId ? deviceNames?.get(storedDeviceId) : undefined)) : undefined
    const storedName = typeof o['deviceName'] === 'string' && o['deviceName'].trim() !== '' ? o['deviceName'].trim().slice(0, 200) : undefined
    const deviceName = hasDevice ? (liveName && liveName.trim() !== '' ? liveName.trim().slice(0, 200) : storedName) : undefined
    const title = typeof o['title'] === 'string' && o['title'].trim() !== '' ? o['title'].trim().slice(0, 200) : undefined
    const caption = typeof o['caption'] === 'string' && o['caption'].trim() !== '' ? o['caption'].trim().slice(0, 500) : undefined
    const mimeType = typeof o['mimeType'] === 'string' && o['mimeType'].trim() !== '' ? o['mimeType'].trim().slice(0, 120) : undefined
    out.push({
      ...(hasDevice ? { deviceId: deviceId!, path: path! } : {}),
      ...(deviceName !== undefined ? { deviceName } : {}),
      ...(attachmentId !== undefined ? { attachmentId } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(caption !== undefined ? { caption } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
    })
    if (out.length >= 20) break
  }
  return out
}

async function resolveDevicesForAcceptances(
  db: Db,
  rows: readonly AcceptanceRow[],
): Promise<{ names: Map<string, string>; redirects: Map<string, string> }> {
  const ids = new Set<string>()
  for (const r of rows) {
    for (const arr of [r.files, r.images]) {
      if (!Array.isArray(arr)) continue
      for (const item of arr) {
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>)['deviceId'] === 'string') {
          const id = String((item as Record<string, unknown>)['deviceId']).trim()
          if (id) ids.add(id)
        }
      }
    }
  }
  const names = new Map<string, string>()
  const redirects = new Map<string, string>()
  if (ids.size === 0) return { names, redirects }
  const res = await db.query<{ id: string; name: string; revoked_at: number | string | null; node_hello: NodeHello | null }>(
    `SELECT id, name, revoked_at, node_hello FROM devices WHERE id = ANY($1::text[])`,
    [[...ids]],
  )
  const revokedWithHello: Array<{ id: string; node: NodeHello }> = []
  for (const d of res.rows) {
    if (d.name && d.name.trim() !== '') names.set(d.id, d.name.trim())
    if (d.revoked_at !== null && d.node_hello) revokedWithHello.push({ id: d.id, node: d.node_hello })
  }
  if (revokedWithHello.length > 0) {
    const activeRows = (await db.query<{ id: string; name: string; node_hello: NodeHello | null }>(
      `SELECT id, name, node_hello FROM devices WHERE revoked_at IS NULL AND node_hello IS NOT NULL ORDER BY created_at DESC, id DESC`,
    )).rows
    for (const old of revokedWithHello) {
      const oldKeys = deviceIdentityKeys(old.node)
      if (oldKeys.length === 0) continue
      const oldKeySet = new Set(oldKeys)
      const oldIsSuper = Array.isArray(old.node.agents) && old.node.agents.some((a) => a && a.kind === 'super')
      const successor = activeRows.find((cand) => {
        if (!cand.node_hello) return false
        const candIsSuper = Array.isArray(cand.node_hello.agents) && cand.node_hello.agents.some((a) => a && a.kind === 'super')
        if (candIsSuper !== oldIsSuper) return false
        return deviceIdentityKeys(cand.node_hello).some((k) => oldKeySet.has(k))
      })
      if (successor) {
        redirects.set(old.id, successor.id)
        if (successor.name && successor.name.trim() !== '') {
          names.set(successor.id, successor.name.trim())
        }
      }
    }
  }
  return { names, redirects }
}

export function acceptanceView(
  r: AcceptanceRow,
  deviceNames?: ReadonlyMap<string, string>,
  deviceRedirects?: ReadonlyMap<string, string>,
): Acceptance {
  const cardKind: InboxCardKind = r.card_kind === 'blocker' ? 'blocker' : 'acceptance'
  const blockerKind: BlockerKind | undefined =
    r.blocker_kind === 'credential' || r.blocker_kind === 'permission' || r.blocker_kind === 'decision' || r.blocker_kind === 'input'
      ? r.blocker_kind
      : undefined
  const title = (r.title?.trim() || r.prop_title?.trim() || undefined)?.slice(0, 500)
  const context = (r.context?.trim() || (r.prop_goal && r.prop_goal.trim() !== '' && r.prop_goal.trim() !== title ? r.prop_goal.trim() : '') || undefined)?.slice(0, 8_000)
  const actionNeeded = r.action_needed?.trim() ? r.action_needed.trim().slice(0, 4_000) : undefined
  const usageHint = r.usage_hint?.trim() ? r.usage_hint.trim().slice(0, 4_000) : undefined
  const options = normalizeInputOptions(r.input_options)
  const ownCriteria = normalizeStringList(r.criteria)
  const criteria = ownCriteria.length > 0 ? ownCriteria : normalizeStringList(r.prop_done_when)
  const projectId = r.project_id ?? r.prop_target?.projectId ?? undefined
  const taskSessions = Array.isArray(r.task_sessions) ? r.task_sessions.filter((x): x is string => typeof x === 'string' && x !== '') : []
  const sessionId = r.session_id ?? taskSessions[0] ?? undefined
  const sessionTitle = r.sess_privacy === undefined || r.sess_privacy === null || r.sess_privacy === 'normal'
    ? (r.sess_title && r.sess_title.trim() !== '' ? r.sess_title.trim() : undefined)
    : undefined
  const docs = normalizeDocLinks(r.docs)
  const files = normalizeFileLinks(r.files, deviceNames, deviceRedirects)
  const links = normalizeUrlLinks(r.links)
  const images = normalizeImages(r.images, deviceNames, deviceRedirects)
  const todos = normalizeTodoLinks(r.linked_todos)
  const completedTodos = normalizeCompletedTodos(r.completed_todos)
  const ownerAgentId = r.owner_agent_id ?? r.prop_target?.botAgentId ?? undefined
  const ownerSessionId = r.owner_session_id ?? r.proj_bot_session_id ?? r.owner_sess_id ?? undefined
  const ownerName = r.owner_name?.trim() || (ownerAgentId ? (r.proj_name ? `${r.proj_name} 管家` : ownerAgentId) : 'Anywhere')
  const replies = normalizeReplies(r.replies)
  const turnState: AcceptanceTurnState =
    r.turn_state === 'waiting_agent' || r.turn_state === 'stale_no_reply' || r.turn_state === 'needs_user'
      ? r.turn_state
      : 'needs_user'
  return {
    id: r.id,
    cardKind,
    ...(blockerKind !== undefined ? { blockerKind } : {}),
    ...(r.proposal_id !== null && r.proposal_id !== undefined ? { proposalId: r.proposal_id } : {}),
    ...(r.task_id !== null && r.task_id !== undefined ? { taskId: r.task_id } : {}),
    status: r.status as Acceptance['status'],
    turnState,
    ...(r.user_replied_at !== null && r.user_replied_at !== undefined ? { userRepliedAt: Number(r.user_replied_at) } : {}),
    ...(r.stale_notified_at !== null && r.stale_notified_at !== undefined ? { staleNotifiedAt: Number(r.stale_notified_at) } : {}),
    ...(r.last_read_at !== null && r.last_read_at !== undefined ? { readAt: Number(r.last_read_at) } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(context !== undefined ? { context } : {}),
    ...(actionNeeded !== undefined ? { actionNeeded } : {}),
    ...(usageHint !== undefined ? { usageHint } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(r.allow_custom_input === false ? { allowCustomInput: false } : {}),
    ...(r.sensitive_input === true ? { sensitiveInput: true } : {}),
    ...(criteria.length > 0 ? { criteria } : {}),
    ...(r.summary !== null && r.summary !== undefined ? { summary: r.summary } : {}),
    ...(r.evidence !== null && r.evidence !== undefined ? { evidence: r.evidence as Acceptance['evidence'] } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(r.proj_name ? { projectName: r.proj_name } : {}),
    ...(r.proj_slug ? { projectSlug: r.proj_slug } : {}),
    ...(r.proj_doc_path ? { projectDocPath: r.proj_doc_path } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(sessionTitle !== undefined ? { sessionTitle } : {}),
    ...(docs.length > 0 ? { docs } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(links.length > 0 ? { links } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(todos.length > 0 ? { todos } : {}),
    ...(completedTodos.length > 0 ? { completedTodos } : {}),
    ...(ownerAgentId !== undefined ? { ownerAgentId } : {}),
    ...(ownerSessionId !== undefined ? { ownerSessionId } : {}),
    ...(ownerName ? { ownerName } : {}),
    ...(replies.length > 0 ? { replies } : {}),
    ...(r.decided_by === 'user' || r.decided_by === 'system' ? { decidedBy: r.decided_by } : {}),
    ...(r.decided_at !== null && r.decided_at !== undefined ? { decidedAt: Number(r.decided_at) } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.decision_note ? { decisionNote: r.decision_note } : {}),
    createdAt: Number(r.created_at),
    ...(r.updated_at !== null && r.updated_at !== undefined ? { updatedAt: Number(r.updated_at) } : {}),
  }
}

const ACCEPTANCE_SELECT = `
  SELECT a.*,
         p.title AS prop_title,
         p.goal AS prop_goal,
         p.done_when AS prop_done_when,
         p.target AS prop_target,
         pr.name AS proj_name,
         pr.slug AS proj_slug,
         pr.doc_path AS proj_doc_path,
         pr.bot_session_id AS proj_bot_session_id,
         s.title AS sess_title,
         s.privacy AS sess_privacy,
         t.session_ids AS task_sessions,
         os.id AS owner_sess_id
    FROM acceptances a
    LEFT JOIN proposals p ON p.id = a.proposal_id
    LEFT JOIN tasks t ON t.id = COALESCE(a.task_id, p.task_id)
    LEFT JOIN projects pr ON pr.id = COALESCE(a.project_id, p.target->>'projectId')
    LEFT JOIN sessions s ON s.id = COALESCE(a.session_id, t.session_ids->>0)
    LEFT JOIN LATERAL (
      SELECT id FROM sessions
       WHERE agent_id = COALESCE(a.owner_agent_id, p.target->>'botAgentId', 'chief')
         AND kind = 'normal' AND worker = false AND state <> 'archived'
       ORDER BY last_at DESC LIMIT 1
    ) os ON true
`

export async function getAcceptanceView(db: Db, id: string): Promise<Acceptance | undefined> {
  const row = (await db.query<AcceptanceRow>(`${ACCEPTANCE_SELECT} WHERE a.id = $1`, [id])).rows[0]
  if (!row) return undefined
  const { names, redirects } = await resolveDevicesForAcceptances(db, [row])
  return acceptanceView(row, names, redirects)
}

export interface CreateAcceptanceInput {
  cardKind?: InboxCardKind | undefined
  blockerKind?: BlockerKind | null | undefined
  title: string
  summary: string
  context?: string | undefined
  actionNeeded?: string | undefined
  usageHint?: string | undefined
  options?: InboxInputOption[] | undefined
  allowCustomInput?: boolean | undefined
  sensitiveInput?: boolean | undefined
  criteria?: string[] | undefined
  evidence?: unknown[] | undefined
  taskId?: string | null | undefined
  projectId?: string | null | undefined
  sessionId?: string | null | undefined
  docs?: AcceptanceDocLink[] | undefined
  files?: AcceptanceFileLink[] | undefined
  links?: AcceptanceUrlLink[] | undefined
  images?: AcceptanceImage[] | undefined
  todos?: AcceptanceTodoLink[] | undefined
  ownerAgentId?: string | null | undefined
  ownerSessionId?: string | null | undefined
  ownerName?: string | null | undefined
  idempotencyKey?: string | null | undefined
}

// All Hub attachments referenced by acceptance cards (images & Hub-staged deliverables) follow the
// unified Hub attachment retention policy (`attachment_settings`, default 3 days) without permanent pinning.

export interface PendingTodoAcceptanceConflict {
  todoId: string
  docPath: string
  existingCardId: string
  existingCardTitle: string | null
  existingOwnerAgentId: string | null
  existingOwnerName: string | null
  existingProjectId: string | null
  existingCreatedAt: number
}

function normalizeAcceptanceDocPath(raw: string): string {
  return sanitizeVaultDocPath(raw) ?? ''
}

const PROGRESS_SUBSTANTIVE_RE = /(已完成|已改完|已修改|已补齐|已补全|已修复|已解决|已落地|已更新(文档|报告|代码|指标|结论)|已写入|压测结果|实测结果|实测数据|测得|测试通过|单测通过|回归通过|全部通过|结论如下|结论是|核心结论|原因是|根因是|排查结果|答案是|具体如下|报告见|见文档|P99|RPS|QPS|吞吐[：:\s]*\d|延迟[：:\s]*\d|\b(completed|finished|fixed|resolved|verified|passed|benchmark results?|conclusion|root cause|answer is|latency)\b)/i
const PROGRESS_PURE_ACK_RE = /^(收到|好的|好哒|明白|了解|知道了|好嘞|行|没问题|遵命|ok|okay|got it|noted|ack|acknowledged|roger|sure|will do|on it)[，,。.！!~～\s]*((我|这边)?(马上|立刻|现在|这就|先|稍后)?(去|来)?(安排|去)?(看|查|处理|跟进|安排|执行|核对|确认|排查|处理一下|看看|改一下|跑一下)|(i'?ll\s+)?(will do|on it|working on it|handling it|looking into it|check(ing)? it|take a look))?[，,。.！!~～\s]*$/i
const PROGRESS_DISPATCH_PLACEHOLDER_RE = /(已派发|已派给|已派出|已安排|已下达|已转发|已交给|已交由|已分配给|已让.{1,24}(执行|处理|补跑|修改|排查|重跑|跟进|跑|改)|正在(处理|排查|执行|跑|补跑|修改|核查|分析|跟进|推进)|处理中|执行中|排查中|补跑中|推进中|仍在跑|已在跑|跑完后|完成后|等(结果|执行|回执|压测|跑完|完成)(回来|回传)?后|稍后(再)?(更新|回复|补)|有(新)?结果(后|再)(更新|同步|告知|补)|验收卡保持待验收|仍在原验收卡上跟您确认|\b(dispatched|delegated to|assigned to|sent to|working on it|in progress|currently running|will update (once|when|after))\b)/i
const USER_QUESTION_INTENT_RE = /(请确认|请提供|请选择|请问|需要你|你希望|你想|是否需要|能否提供|选哪|哪一个|哪项|\b(which|could you|please confirm|please provide|please choose|would you like)\b)/i

/**
 * Detect pure acknowledgement or "just dispatched / in-progress, will update later" placeholder replies
 * that add zero new deliverables, conclusions, or blocking user questions — posting these onto a pending
 * inbox card silently flips `waiting_agent` back to `needs_user` ("已回复") and misleads the user.
 */
export function classifyProgressOnlyCardReply(text: string): { isProgressOnly: boolean; matched?: 'empty' | 'pure_ack' | 'dispatch_or_progress_placeholder' } {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return { isProgressOnly: true, matched: 'empty' }
  if (clean.length <= 48 && PROGRESS_PURE_ACK_RE.test(clean)) {
    return { isProgressOnly: true, matched: 'pure_ack' }
  }
  if (PROGRESS_DISPATCH_PLACEHOLDER_RE.test(clean) && !PROGRESS_SUBSTANTIVE_RE.test(clean)) {
    const hasQuestion = (clean.includes('?') || clean.includes('？')) && USER_QUESTION_INTENT_RE.test(clean)
    if (!hasQuestion) {
      return { isProgressOnly: true, matched: 'dispatch_or_progress_placeholder' }
    }
  }
  return { isProgressOnly: false }
}

/** Detect a premature new-card result that only states a task was dispatched / is still running. */
export function isPrematureInFlightResult(text: string): boolean {
  const res = classifyProgressOnlyCardReply(text)
  return res.isProgressOnly
}

function normalizeTitleForOverlap(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^待验收[:：\s-]*/i, '')
    .replace(/[\s\-_—–·.,，。:：;；()（）[\]【】《》'"`!?！？/\\]+/g, '')
}

function titleOverlapScore(a: string, b: string): number {
  const na = normalizeTitleForOverlap(a)
  const nb = normalizeTitleForOverlap(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  const shorter = na.length <= nb.length ? na : nb
  const longer = na.length <= nb.length ? nb : na
  if (shorter.length >= 4 && longer.includes(shorter)) return 1
  if (na.length < 2 || nb.length < 2) return 0
  const gramsA = new Map<string, number>()
  for (let i = 0; i < na.length - 1; i++) {
    const g = na.slice(i, i + 2)
    gramsA.set(g, (gramsA.get(g) ?? 0) + 1)
  }
  let inter = 0
  for (let i = 0; i < nb.length - 1; i++) {
    const g = nb.slice(i, i + 2)
    const cnt = gramsA.get(g) ?? 0
    if (cnt > 0) {
      inter++
      gramsA.set(g, cnt - 1)
    }
  }
  return (2 * inter) / ((na.length - 1) + (nb.length - 1))
}

export interface InFlightDispatchHit {
  actor: string
  requestId: string
  sessionId: string
  agentId: string
  taskId: string | null
  projectId: string | null
  createdAt: number
  matchKind: 'session' | 'task' | 'todo' | 'actor_project'
}

/**
 * Find active in-flight execution dispatches (`agent_dispatch_receipts` not yet completed/suppressed)
 * matching a card's scope (`sessionId`, `taskId`, `todoIds`, or optionally same `actor` + `projectId` since `sinceMs`).
 */
export async function findActiveInFlightDispatchesForCard(
  q: Pick<Db, 'query'>,
  opts: {
    sessionId?: string | null | undefined
    taskId?: string | null | undefined
    todoIds?: readonly string[] | undefined
    actor?: string | null | undefined
    projectId?: string | null | undefined
    sinceMs?: number | null | undefined
    includeActorProjectScope?: boolean | undefined
  },
): Promise<InFlightDispatchHit[]> {
  const todoIds = [...new Set((opts.todoIds ?? []).map((t) => t.trim()).filter(Boolean))]
  const since = typeof opts.sinceMs === 'number' && Number.isFinite(opts.sinceMs) ? opts.sinceMs : null
  const clauses: string[] = []
  const params: unknown[] = []
  const addParam = (v: unknown): string => {
    params.push(v)
    return `$${String(params.length)}`
  }
  const sinceCond = since !== null ? ` AND r.created_at >= ${addParam(since)}` : ''

  const sessionParam = opts.sessionId ? addParam(opts.sessionId) : null
  if (sessionParam) clauses.push(`r.session_id = ${sessionParam}`)

  const taskParam = opts.taskId ? addParam(opts.taskId) : null
  if (taskParam) clauses.push(`r.task_id = ${taskParam}`)

  const todoParam = todoIds.length > 0 ? addParam(todoIds) : null
  if (todoParam) {
    clauses.push(`EXISTS (SELECT 1 FROM message_ledger l WHERE l.id = r.intent_id AND l.details->>'todo_id' = ANY(${todoParam}::text[]))`)
  }

  let actorParam: string | null = null
  let projectParam: string | null = null
  if (opts.includeActorProjectScope === true && opts.actor && since !== null) {
    actorParam = addParam(opts.actor)
    if (opts.projectId) {
      projectParam = addParam(opts.projectId)
      clauses.push(`(r.actor = ${actorParam} AND r.project_id = ${projectParam})`)
    } else {
      clauses.push(`(r.actor = ${actorParam} AND r.project_id IS NULL)`)
    }
  }

  if (clauses.length === 0) return []

  const rows = (await q.query<{
    actor: string
    request_id: string
    session_id: string
    agent_id: string
    task_id: string | null
    project_id: string | null
    created_at: number
    matched_todo: boolean
  }>(
    `SELECT r.actor, r.request_id, r.session_id, r.agent_id, r.task_id, r.project_id, r.created_at,
            ${todoParam ? `EXISTS (SELECT 1 FROM message_ledger l WHERE l.id = r.intent_id AND l.details->>'todo_id' = ANY(${todoParam}::text[]))` : 'false'} AS matched_todo
       FROM agent_dispatch_receipts r
      WHERE r.completed_at IS NULL
        AND r.suppressed_at IS NULL${sinceCond}
        AND (${clauses.join(' OR ')})
      ORDER BY r.created_at DESC
      LIMIT 5`,
    params,
  )).rows

  return rows.map((r) => {
    const matchKind: InFlightDispatchHit['matchKind'] =
      opts.sessionId && r.session_id === opts.sessionId
        ? 'session'
        : opts.taskId && r.task_id === opts.taskId
          ? 'task'
          : r.matched_todo
            ? 'todo'
            : 'actor_project'
    return {
      actor: r.actor,
      requestId: r.request_id,
      sessionId: r.session_id,
      agentId: r.agent_id,
      taskId: r.task_id,
      projectId: r.project_id,
      createdAt: Number(r.created_at),
      matchKind,
    }
  })
}

async function lockAcceptanceCreateKeys(
  tx: Tx,
  opts: {
    todos: AcceptanceTodoLink[]
    taskId?: string | null | undefined
    sessionId?: string | null | undefined
    ownerAgentId?: string | null | undefined
    projectId?: string | null | undefined
  },
): Promise<void> {
  const keys = new Set<string>()
  for (const t of opts.todos) {
    keys.add(`acc_todo:${normalizeAcceptanceDocPath(t.docPath)}#${t.todoId}`)
  }
  if (opts.taskId) keys.add(`acc_task:${opts.taskId}`)
  if (opts.sessionId) keys.add(`acc_session:${opts.sessionId}`)
  keys.add(`acc_owner:${opts.ownerAgentId ?? 'chief'}:${opts.projectId ?? 'global'}`)
  for (const key of [...keys].sort()) {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [key])
  }
}

async function lockAcceptanceTodos(tx: Tx, todos: AcceptanceTodoLink[]): Promise<void> {
  const keys = [...new Set(todos.map((t) => `acc_todo:${normalizeAcceptanceDocPath(t.docPath)}#${t.todoId}`))].sort()
  for (const key of keys) {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [key])
  }
}

function throwPendingScopeAcceptanceConflict(
  reason: 'task_already_has_pending_acceptance' | 'session_already_has_pending_acceptance' | 'waiting_card_requires_inplace_reply',
  existing: {
    id: string
    title: string | null
    owner_agent_id: string | null
    owner_name: string | null
    project_id: string | null
    turn_state?: string | null
  },
  extra: Record<string, unknown>,
  caller?: { ownerAgentId?: string | null | undefined; isProjectBot?: boolean | undefined },
): never {
  const titlePart = existing.title ? `（${existing.title}）` : ''
  const ownerLabel = existing.owner_name?.trim() || existing.owner_agent_id || '其他发起方'
  const blockedByForeignOwner = caller?.isProjectBot === true && existing.owner_agent_id !== (caller.ownerAgentId ?? null)
  const scopeDesc = reason === 'task_already_has_pending_acceptance'
    ? '该任务'
    : reason === 'session_already_has_pending_acceptance'
      ? '该执行会话'
      : '同一事项（已有等待回复的原验收卡）'
  const message = blockedByForeignOwner
    ? `${scopeDesc}已有由 ${ownerLabel} 发起的未结验收卡 "${existing.id}"${titlePart}，不能新开第二张卡。`
    : `${scopeDesc}已有未结验收卡 "${existing.id}"${titlePart}，严禁为同一事项另开第二张验收卡，请在原卡上回复更新。`
  const hint = blockedByForeignOwner
    ? `请勿另开第二张验收卡；该未结卡 "${existing.id}" 由 ${ownerLabel} 发起，请由原发起方调用 review_request(card="${existing.id}", reply="...") 原地更新，或待用户结单后再发新卡。`
    : `请直接调用 review_request(card="${existing.id}", reply="<最新实质回复/更新>", result="<最新交付摘要>") 在原卡上原地更新，严禁另开新卡。`
  throw new ProtocolError('E_CONFLICT', message, {
    reason,
    existing_card_id: existing.id,
    existing_card_title: existing.title,
    existing_owner_agent_id: existing.owner_agent_id,
    existing_owner_name: existing.owner_name,
    existing_project_id: existing.project_id,
    ...(existing.turn_state ? { existing_turn_state: existing.turn_state } : {}),
    can_update_existing: !blockedByForeignOwner,
    ...extra,
    hint,
  })
}

/** Find existing pending acceptance cards that already bind any of `todos` (excluding `excludeAcceptanceId` if given). */
export async function findPendingTodoAcceptanceConflicts(
  q: Pick<Db, 'query'>,
  todos: AcceptanceTodoLink[],
  excludeAcceptanceId?: string | null,
): Promise<PendingTodoAcceptanceConflict[]> {
  if (todos.length === 0) return []
  const wanted = new Map<string, AcceptanceTodoLink>()
  const todoIds: string[] = []
  const seenIds = new Set<string>()
  for (const t of todos) {
    const docPath = normalizeAcceptanceDocPath(t.docPath)
    if (!t.todoId || !docPath) continue
    wanted.set(`${docPath}#${t.todoId}`, { ...t, docPath })
    if (!seenIds.has(t.todoId)) {
      seenIds.add(t.todoId)
      todoIds.push(t.todoId)
    }
  }
  if (todoIds.length === 0) return []

  const rows = (await q.query<{
    id: string
    title: string | null
    owner_agent_id: string | null
    owner_name: string | null
    project_id: string | null
    created_at: number
    todo_id: string | null
    doc_path: string | null
  }>(
    `SELECT a.id, a.title, a.owner_agent_id, a.owner_name, a.project_id, a.created_at,
            elem->>'todoId' AS todo_id,
            elem->>'docPath' AS doc_path
       FROM acceptances a,
            LATERAL jsonb_array_elements(COALESCE(a.linked_todos, '[]'::jsonb)) AS elem
      WHERE a.status = 'pending'
        AND a.card_kind = 'acceptance'
        AND ($1::text IS NULL OR a.id <> $1)
        AND (elem->>'todoId') = ANY($2::text[])
      ORDER BY a.created_at ASC, a.id ASC`,
    [excludeAcceptanceId ?? null, todoIds],
  )).rows

  const conflicts: PendingTodoAcceptanceConflict[] = []
  const seenConflictKey = new Set<string>()
  for (const r of rows) {
    const tid = (r.todo_id ?? '').trim()
    const dp = normalizeAcceptanceDocPath(r.doc_path ?? '')
    const key = `${dp}#${tid}`
    if (!tid || !dp || !wanted.has(key) || seenConflictKey.has(key)) continue
    seenConflictKey.add(key)
    conflicts.push({
      todoId: tid,
      docPath: dp,
      existingCardId: r.id,
      existingCardTitle: r.title,
      existingOwnerAgentId: r.owner_agent_id,
      existingOwnerName: r.owner_name,
      existingProjectId: r.project_id,
      existingCreatedAt: Number(r.created_at),
    })
  }
  return conflicts
}

function throwPendingTodoAcceptanceConflict(
  conflicts: PendingTodoAcceptanceConflict[],
  caller?: { ownerAgentId?: string | null | undefined; isProjectBot?: boolean | undefined },
): never {
  const first = conflicts[0]!
  const titlePart = first.existingCardTitle ? `（${first.existingCardTitle}）` : ''
  const ownerLabel = first.existingOwnerName?.trim() || first.existingOwnerAgentId || '其他发起方'
  const blockedByForeignOwner = caller?.isProjectBot === true && first.existingOwnerAgentId !== (caller.ownerAgentId ?? null)
  const message = blockedByForeignOwner
    ? `待办 "${first.todoId}" 已有由 ${ownerLabel} 发起的未结验收卡 "${first.existingCardId}"${titlePart}，同一待办同时只能绑定一张未结验收卡，不能新开第二张卡。`
    : `待办 "${first.todoId}" 已有未结验收卡 "${first.existingCardId}"${titlePart}，同一待办同时只能绑定一张未结验收卡。请勿新开卡片，请在原卡上回复更新。`
  const hint = blockedByForeignOwner
    ? `请勿为待办 "${first.todoId}" 新开第二张验收卡；该未结卡 "${first.existingCardId}" 由 ${ownerLabel} 发起，请由原发起方在原卡上调用 review_request(card="${first.existingCardId}", reply="...") 回复更新，或待用户通过/驳回结单后再发新卡。`
    : `请直接调用 review_request(card="${first.existingCardId}", reply="<补充更新说明>", result="<最新交付摘要>") 在原卡上回复并更新内容，不要新开第二张验收卡。`
  throw new ProtocolError('E_CONFLICT', message, {
    reason: 'todo_already_has_pending_acceptance',
    existing_card_id: first.existingCardId,
    existing_card_title: first.existingCardTitle,
    existing_owner_agent_id: first.existingOwnerAgentId,
    existing_owner_name: first.existingOwnerName,
    existing_project_id: first.existingProjectId,
    todo_id: first.todoId,
    doc_path: first.docPath,
    can_update_existing: !blockedByForeignOwner,
    conflicts: conflicts.map((c) => ({
      todo_id: c.todoId,
      doc_path: c.docPath,
      existing_card_id: c.existingCardId,
      existing_card_title: c.existingCardTitle,
      existing_owner_agent_id: c.existingOwnerAgentId,
      existing_owner_name: c.existingOwnerName,
    })),
    hint,
  })
}

/** Create a standalone/task-linked acceptance card or blocker/user-input request card directly from Chief / Super Agent / Project Bot. */
export async function createAcceptance(
  db: Db,
  input: CreateAcceptanceInput,
  now = Date.now(),
  opts?: { push?: PushService | undefined; isProjectBot?: boolean | undefined },
): Promise<{ acceptance: Acceptance; created: boolean }> {
  const idemp = input.idempotencyKey?.trim() || null
  if (idemp !== null) {
    const existing = (await db.query<{ id: string }>(`SELECT id FROM acceptances WHERE idempotency_key = $1`, [idemp])).rows[0]
    if (existing) {
      const view = await getAcceptanceView(db, existing.id)
      if (view) return { acceptance: view, created: false }
    }
  }
  const cardKind: InboxCardKind = input.cardKind === 'blocker' ? 'blocker' : 'acceptance'
  const blockerKind: BlockerKind | null = cardKind === 'blocker' ? (input.blockerKind ?? 'input') : null
  const id = newId('acc')
  const title = input.title.trim().slice(0, 500)
  const summary = input.summary.trim().slice(0, 20_000)
  const context = input.context?.trim() ? input.context.trim().slice(0, 8_000) : null
  const actionNeeded = input.actionNeeded?.trim() ? input.actionNeeded.trim().slice(0, 4_000) : null
  const usageHint = input.usageHint?.trim() ? input.usageHint.trim().slice(0, 4_000) : null
  const options = normalizeInputOptions(input.options ?? [])
  const allowCustomInput = input.allowCustomInput !== false
  const sensitiveInput = input.sensitiveInput === true
  const criteria = normalizeStringList(input.criteria ?? [])
  const docs = normalizeDocLinks(input.docs ?? [])
  const files = normalizeFileLinks(input.files ?? [])
  const links = normalizeUrlLinks(input.links ?? [])
  const images = normalizeImages(input.images ?? [])
  const todos = normalizeTodoLinks(input.todos ?? [])
  const evidence = input.evidence !== undefined ? JSON.stringify(input.evidence) : null

  const insertSql = `INSERT INTO acceptances(
       id, card_kind, blocker_kind, proposal_id, task_id, status, title, context,
       action_needed, usage_hint, input_options, allow_custom_input, sensitive_input,
       criteria, summary, evidence, project_id, session_id, docs, files, links, images, linked_todos,
       owner_agent_id, owner_session_id, owner_name, replies, idempotency_key, created_at, updated_at
     ) VALUES ($1,$2,$3,NULL,$4,'pending',$5,$6,$7,$8,$9::jsonb,$10,$11,$12::jsonb,$13,$14::jsonb,$15,$16,$17::jsonb,$18::jsonb,$19::jsonb,$20::jsonb,$21::jsonb,$22,$23,$24,'[]'::jsonb,$25,$26,$26)
     ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
     RETURNING id`
  const insertParams = [
    id,
    cardKind,
    blockerKind,
    input.taskId ?? null,
    title,
    context,
    actionNeeded,
    usageHint,
    JSON.stringify(options),
    allowCustomInput,
    sensitiveInput,
    JSON.stringify(criteria),
    summary,
    evidence,
    input.projectId ?? null,
    input.sessionId ?? null,
    JSON.stringify(docs),
    JSON.stringify(files),
    JSON.stringify(links),
    JSON.stringify(images),
    JSON.stringify(todos),
    input.ownerAgentId ?? null,
    input.ownerSessionId ?? null,
    input.ownerName ?? null,
    idemp,
    now,
  ]

  let insertedId: string | undefined
  let replayedId: string | undefined
  if (cardKind === 'acceptance') {
    const txRes = await db.tx(async (tx) => {
      await lockAcceptanceCreateKeys(tx, {
        todos,
        taskId: input.taskId ?? null,
        sessionId: input.sessionId ?? null,
        ownerAgentId: input.ownerAgentId ?? null,
        projectId: input.projectId ?? null,
      })
      if (idemp !== null) {
        const existing = (await tx.query<{ id: string }>(`SELECT id FROM acceptances WHERE idempotency_key = $1`, [idemp])).rows[0]
        if (existing) return { insertedId: undefined, replayedId: existing.id }
      }
      const caller = {
        ownerAgentId: input.ownerAgentId ?? null,
        isProjectBot: opts?.isProjectBot === true,
      }
      // 1) Todo 1-to-1 invariant (cross-role)
      if (todos.length > 0) {
        const conflicts = await findPendingTodoAcceptanceConflicts(tx, todos)
        if (conflicts.length > 0) {
          throwPendingTodoAcceptanceConflict(conflicts, caller)
        }
      }
      // 2) Task 1-to-1 invariant (same tk_* cannot hold 2 pending acceptance cards)
      if (input.taskId) {
        const taskConflict = (await tx.query<{
          id: string; title: string | null; owner_agent_id: string | null; owner_name: string | null; project_id: string | null; turn_state: string | null
        }>(
          `SELECT id, title, owner_agent_id, owner_name, project_id, turn_state
             FROM acceptances
            WHERE status = 'pending' AND card_kind = 'acceptance' AND task_id = $1
            ORDER BY created_at ASC, id ASC LIMIT 1`,
          [input.taskId],
        )).rows[0]
        if (taskConflict) {
          throwPendingScopeAcceptanceConflict('task_already_has_pending_acceptance', taskConflict, { task_id: input.taskId }, caller)
        }
      }
      // 3) Session pending-card guard (closes bypass where Bot omits `todo` when following up on the same session)
      if (input.sessionId) {
        const sessCards = (await tx.query<{
          id: string; title: string | null; owner_agent_id: string | null; owner_name: string | null; project_id: string | null; turn_state: string | null; linked_todos: unknown
        }>(
          `SELECT id, title, owner_agent_id, owner_name, project_id, turn_state, linked_todos
             FROM acceptances
            WHERE status = 'pending' AND card_kind = 'acceptance' AND session_id = $1
            ORDER BY (turn_state IN ('waiting_agent', 'stale_no_reply')) DESC, created_at ASC, id ASC`,
          [input.sessionId],
        )).rows
        const sessConflict = sessCards.find((r) => {
          const waitingOnAgent = r.turn_state === 'waiting_agent' || r.turn_state === 'stale_no_reply'
          if (waitingOnAgent) return true
          const existingTodos = normalizeTodoLinks(r.linked_todos)
          // Allow two concurrent cards on the same long-lived session ONLY if both explicitly bind disjoint todos.
          return existingTodos.length === 0 || todos.length === 0
        })
        if (sessConflict) {
          throwPendingScopeAcceptanceConflict('session_already_has_pending_acceptance', sessConflict, { session_id: input.sessionId }, caller)
        }
      }
      // 4) Waiting-agent overlap guard (closes bypass where Bot omits card, todo, session, AND task while replying to a waiting card)
      if (todos.length === 0 && !input.sessionId && !input.taskId) {
        const waitingCards = (await tx.query<{
          id: string; title: string | null; owner_agent_id: string | null; owner_name: string | null; project_id: string | null; turn_state: string | null; files: unknown
        }>(
          `SELECT id, title, owner_agent_id, owner_name, project_id, turn_state, files
             FROM acceptances
            WHERE status = 'pending'
              AND card_kind = 'acceptance'
              AND turn_state IN ('waiting_agent', 'stale_no_reply')
              AND owner_agent_id IS NOT DISTINCT FROM $1
              AND project_id IS NOT DISTINCT FROM $2
            ORDER BY updated_at DESC, id ASC
            LIMIT 10`,
          [input.ownerAgentId ?? null, input.projectId ?? null],
        )).rows
        const newFilePaths = new Set(files.map((f) => f.path).filter((p): p is string => typeof p === 'string' && p !== ''))
        const overlapConflict = waitingCards.find((r) => {
          if (r.title && titleOverlapScore(r.title, title) >= 0.35) return true
          if (newFilePaths.size > 0) {
            const existingFiles = normalizeFileLinks(r.files)
            if (existingFiles.some((f) => typeof f.path === 'string' && newFilePaths.has(f.path))) return true
          }
          return false
        })
        if (overlapConflict) {
          throwPendingScopeAcceptanceConflict('waiting_card_requires_inplace_reply', overlapConflict, {}, caller)
        }
      }
      const r = await tx.query<{ id: string }>(insertSql, insertParams)
      return { insertedId: r.rows[0]?.id, replayedId: undefined }
    })
    insertedId = txRes.insertedId
    replayedId = txRes.replayedId
  } else {
    const r = await db.query<{ id: string }>(insertSql, insertParams)
    insertedId = r.rows[0]?.id
  }

  if (replayedId !== undefined) {
    const view = await getAcceptanceView(db, replayedId)
    if (view) return { acceptance: view, created: false }
  }
  if (!insertedId && idemp !== null) {
    const existing = (await db.query<{ id: string }>(`SELECT id FROM acceptances WHERE idempotency_key = $1`, [idemp])).rows[0]
    if (existing) {
      const view = await getAcceptanceView(db, existing.id)
      if (view) return { acceptance: view, created: false }
    }
  }
  const finalId = insertedId ?? id
  inboxBus.emit()
  opts?.push?.dispatchAsync({
    payload: {
      title: (cardKind === 'blocker' ? `需要你处理：${title}` : `待验收：${title}`).slice(0, 120),
      body: (cardKind === 'blocker' ? (actionNeeded ?? context ?? summary) : summary).slice(0, 200),
      kind: cardKind === 'blocker' ? 'waiting_user' : 'task_review',
      tag: `acc:${finalId}`,
      url: `#/inbox/${finalId}`,
      priority: cardKind === 'blocker' ? 90 : 80,
      ts: now,
    },
    dedupeKey: `push:acc:${finalId}`,
    urgency: 'high',
  })
  const view = (await getAcceptanceView(db, finalId)) as Acceptance
  return { acceptance: view, created: true }
}

export interface UpdateAcceptanceInput {
  title?: string | undefined
  context?: string | undefined
  actionNeeded?: string | undefined
  usageHint?: string | undefined
  options?: InboxInputOption[] | undefined
  criteria?: string[] | undefined
  summary?: string | undefined
  docs?: AcceptanceDocLink[] | undefined
  files?: AcceptanceFileLink[] | undefined
  links?: AcceptanceUrlLink[] | undefined
  images?: AcceptanceImage[] | undefined
  todos?: AcceptanceTodoLink[] | undefined
  sessionId?: string | undefined
  agentReply?: string | undefined
}

/** Update an existing pending inbox card (acceptance or blocker), append agent reply, re-activate it, and notify user via SSE + Web Push. */
export async function updateAcceptance(
  db: Db,
  id: string,
  patch: UpdateAcceptanceInput,
  now = Date.now(),
  opts?: { push?: PushService | undefined; notifications?: Notifications | undefined; ownerAgentId?: string | null | undefined; isProjectBot?: boolean | undefined },
): Promise<Acceptance | undefined> {
  const normalizedImages = patch.images !== undefined ? normalizeImages(patch.images) : undefined
  const normalizedFiles = patch.files !== undefined ? normalizeFileLinks(patch.files) : undefined
  const normalizedTodos = patch.todos !== undefined ? normalizeTodoLinks(patch.todos) : undefined

  const applyUpdate = async (q: Pick<Db, 'query'>, cur: AcceptanceRow): Promise<{ replyId?: string; replyText: string }> => {
    const replies = normalizeReplies(cur.replies)
    const explicitReply = patch.agentReply?.trim() ?? ''
    const derivedReply = explicitReply || patch.summary?.trim() || patch.actionNeeded?.trim() || ''
    const replyText = derivedReply || '已更新卡片内容'
    const replyId = newId('rep')
    replies.push({
      id: replyId,
      by: 'agent',
      action: explicitReply ? 'reply' : 'update',
      text: replyText.slice(0, 4_000),
      createdAt: now,
    })
    await q.query(
      `UPDATE acceptances
          SET title = COALESCE($2, title),
              context = COALESCE($3, context),
              action_needed = COALESCE($4, action_needed),
              usage_hint = COALESCE($5, usage_hint),
              input_options = COALESCE($6::jsonb, input_options),
              criteria = COALESCE($7::jsonb, criteria),
              summary = COALESCE($8, summary),
              docs = COALESCE($9::jsonb, docs),
              files = COALESCE($10::jsonb, files),
              links = COALESCE($11::jsonb, links),
              images = COALESCE($12::jsonb, images),
              linked_todos = COALESCE($13::jsonb, linked_todos),
              session_id = COALESCE($14, session_id),
              replies = $15::jsonb,
              turn_state = 'needs_user',
              user_replied_at = NULL,
              stale_notified_at = NULL,
              last_read_at = NULL,
              updated_at = $16
        WHERE id = $1 AND status = 'pending'`,
      [
        id,
        patch.title !== undefined ? patch.title.trim().slice(0, 500) : null,
        patch.context !== undefined ? patch.context.trim().slice(0, 8_000) : null,
        patch.actionNeeded !== undefined ? patch.actionNeeded.trim().slice(0, 4_000) : null,
        patch.usageHint !== undefined ? patch.usageHint.trim().slice(0, 4_000) : null,
        patch.options !== undefined ? JSON.stringify(normalizeInputOptions(patch.options)) : null,
        patch.criteria !== undefined ? JSON.stringify(normalizeStringList(patch.criteria)) : null,
        patch.summary !== undefined ? patch.summary.trim().slice(0, 20_000) : null,
        patch.docs !== undefined ? JSON.stringify(normalizeDocLinks(patch.docs)) : null,
        normalizedFiles !== undefined ? JSON.stringify(normalizedFiles) : null,
        patch.links !== undefined ? JSON.stringify(normalizeUrlLinks(patch.links)) : null,
        normalizedImages !== undefined ? JSON.stringify(normalizedImages) : null,
        normalizedTodos !== undefined ? JSON.stringify(normalizedTodos) : null,
        patch.sessionId ?? null,
        JSON.stringify(replies.slice(-100)),
        now,
      ],
    )
    return { replyId, replyText }
  }

  const outcome = await db.tx(async (tx) => {
    if (normalizedTodos !== undefined && normalizedTodos.length > 0) {
      await lockAcceptanceTodos(tx, normalizedTodos)
    }
    const cur = (await tx.query<AcceptanceRow>(`SELECT * FROM acceptances WHERE id=$1 FOR UPDATE`, [id])).rows[0]
    if (!cur || cur.status !== 'pending') return undefined
    if (normalizedTodos !== undefined && normalizedTodos.length > 0 && (cur.card_kind ?? 'acceptance') === 'acceptance') {
      const conflicts = await findPendingTodoAcceptanceConflicts(tx, normalizedTodos, id)
      if (conflicts.length > 0) {
        throwPendingTodoAcceptanceConflict(conflicts, {
          ownerAgentId: opts?.ownerAgentId ?? null,
          isProjectBot: opts?.isProjectBot === true,
        })
      }
    }
    return applyUpdate(tx, cur)
  })
  if (!outcome) return undefined
  const { replyId, replyText } = outcome
  await opts?.notifications?.markReadByRef(`#/inbox/${id}`)
  inboxBus.emit()
  const view = await getAcceptanceView(db, id)
  if (view && replyId && replyText) {
    const owner = view.ownerName ?? 'Anywhere'
    opts?.push?.dispatchAsync({
      payload: {
        title: `${owner} 回复了：${view.title ?? id}`.slice(0, 120),
        body: replyText.slice(0, 200),
        kind: 'task_review',
        tag: `acc:${id}`,
        url: `#/inbox/${id}`,
        priority: 85,
        ts: now,
      },
      dedupeKey: `push:acc-reply:${id}:${replyId}`,
      urgency: 'high',
    })
  }
  return view
}

/** Create the pending delivery card for every proposal whose task reached review/failed. Idempotent. */
export async function sweepAcceptances(deps: DispatchDeps, now = Date.now()): Promise<number> {
  const rows = (await deps.db.query<ProposalRow & { task_state: string; task_result: string | null; task_evidence: unknown; task_sessions: unknown }>(
    `SELECT p.*, t.state AS task_state, t.result AS task_result, t.evidence AS task_evidence, t.session_ids AS task_sessions
       FROM proposals p JOIN tasks t ON t.id = p.task_id
      WHERE p.status IN ('dispatched','running') AND t.state IN ('review','failed')`)).rows
  let created = 0
  for (const p of rows) {
    const summary = p.task_result === null ? '' : p.task_result.slice(0, 20_000)
    await deps.db.query(`UPDATE proposals SET status='awaiting_acceptance', result_summary=COALESCE(result_summary,$2), updated_at=$3 WHERE id=$1`,
      [p.id, p.task_result === null ? null : summary, now])
    // Auto-accept (user's choice at approval time): only for completed (non-failed) reversible document writes, low risk and a real result.
    if (p.task_state !== 'failed' && p.acceptance_mode === 'auto' && autoAcceptable(p, summary)) {
      await deps.tasks.accept(p.task_id as string, Array.isArray(p.task_evidence) ? (p.task_evidence as unknown[]) : [], summary || undefined)
      await deps.db.query(`UPDATE acceptances SET status='accepted', decided_by='system', decided_at=$2, reason='自动验收（提案声明的条件满足）', updated_at=$2 WHERE proposal_id=$1 AND status='pending'`, [p.id, now])
      await deps.db.query(`UPDATE proposals SET status='done', updated_at=$2 WHERE id=$1`, [p.id, now])
      deps.events?.emit({ kind: 'task_done', ...(p.task_id !== null ? { taskId: p.task_id } : {}), summary: `proposal ${p.id} "${p.title}" accepted automatically`.slice(0, 1_000) })
      deps.hub.analytics?.recordAcceptanceDecision({ proposalId: p.id, taskId: p.task_id, action: 'auto_accept', by: 'system', reason: '自动验收（提案声明的条件满足）', at: now })
      inboxBus.emit()
      continue
    }
    const taskSessions = Array.isArray(p.task_sessions) ? p.task_sessions.filter((x): x is string => typeof x === 'string' && x !== '') : []
    const projectId = p.target.projectId ?? null
    const ownerAgentId = p.target.botAgentId ?? null
    let ownerSessionId: string | null = null
    let ownerName: string | null = ownerAgentId ? null : 'Anywhere'
    if (projectId && ownerAgentId) {
      const proj = (await deps.db.query<{ name: string; bot_session_id: string | null }>(
        `SELECT name, bot_session_id FROM projects WHERE id=$1`,
        [projectId],
      )).rows[0]
      if (proj) {
        ownerSessionId = proj.bot_session_id
        ownerName = `${proj.name} 管家`
      }
    }
    if (p.task_id) {
      const existingForTask = (await deps.db.query<{ id: string }>(
        `SELECT id FROM acceptances WHERE task_id = $1 AND status = 'pending' AND card_kind = 'acceptance' LIMIT 1`,
        [p.task_id],
      )).rows[0]
      if (existingForTask) continue
    }
    const accId = newId('acc')
    const r = await deps.db.query(
      `INSERT INTO acceptances(
         id, proposal_id, task_id, status, title, context, criteria, summary, evidence,
         project_id, session_id, owner_agent_id, owner_session_id, owner_name, created_at, updated_at
       ) VALUES ($1,$2,$3,'pending',$4,$5,$6::jsonb,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$14)
       ON CONFLICT (proposal_id) WHERE status='pending' DO NOTHING`,
      [
        accId, p.id, p.task_id, p.title.slice(0, 500),
        p.goal.trim() !== '' ? p.goal.slice(0, 8_000) : null,
        JSON.stringify(p.done_when ?? []),
        summary, JSON.stringify(p.task_evidence ?? null),
        projectId, taskSessions[0] ?? null, ownerAgentId, ownerSessionId, ownerName, now,
      ])
    if ((r.rowCount ?? 0) > 0) {
      created++
      deps.hub.analytics?.recordAcceptanceCreated({ acceptanceId: accId, proposalId: p.id, taskId: p.task_id, summary, createdAt: now })
      deps.hub.push?.dispatchAsync({
        payload: {
          title: `待验收：${p.title}`.slice(0, 120),
          body: (summary || p.goal).slice(0, 200),
          kind: 'task_review',
          tag: `acc:${accId}`,
          url: `#/inbox/${accId}`,
          priority: 80,
          ts: now,
        },
        dedupeKey: `push:acc:${accId}`,
        urgency: 'high',
      })
    }
  }
  if (created > 0) inboxBus.emit()
  return created
}

/**
 * Automatically mark all open Vault todos linked to an accepted inbox card as done (`- [x]`).
 * Runs with `source: 'human'` because the user explicitly clicked Accept in the Inbox — making
 * `review_request(todo=...)` + user acceptance the ONLY legitimate path for Bots to complete todos.
 */
async function completeLinkedTodos(
  deps: DecideProposalDeps,
  acceptanceId: string,
  title: string,
  todos: readonly AcceptanceTodoLink[],
  resultSummary: string | undefined,
  now: number,
): Promise<AcceptanceCompletedTodo[]> {
  if (todos.length === 0) return []
  const byDoc = new Map<string, AcceptanceTodoLink[]>()
  for (const t of todos) {
    const list = byDoc.get(t.docPath) ?? []
    list.push(t)
    byDoc.set(t.docPath, list)
  }
  const completed: AcceptanceCompletedTodo[] = []
  const docDeps = {
    db: deps.db,
    ...(deps.log ? { log: deps.log } : {}),
    ...(deps.tokenize ? { tokenize: deps.tokenize } : {}),
    ...(deps.emit ? { emit: deps.emit } : {}),
    now: () => now,
  }
  const cleanResult = resultSummary?.trim() ? resultSummary.trim().replace(/\s+/g, ' ').slice(0, 200) : undefined

  for (const [docPath, items] of byDoc) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const doc = await getDoc(deps.db, docPath)
      if (!doc) break
      const parsed = parseTodos(doc.path, doc.body)
      let nextBody = doc.body
      const patchedIds: string[] = []
      for (const item of items) {
        const cur = parsed.find((t) => t.id === item.todoId)
        if (!cur || cur.done) continue
        const patched = applyTodoPatch(
          nextBody,
          item.todoId,
          {
            done: true,
            state: undefined,
            blockedReason: undefined,
            ...(cleanResult ? { resultSummary: cleanResult } : {}),
          },
          { docPath: doc.path, lang: doc.lang },
        )
        if (patched !== nextBody) {
          nextBody = patched
          patchedIds.push(item.todoId)
        }
      }
      if (patchedIds.length === 0) break
      const res = await commit(
        {
          session: `inbox-acceptance:${acceptanceId}`,
          lang: doc.lang,
          source: 'human',
          writes: [{ path: doc.path, body: nextBody, base_revision: doc.revision }],
          description: `验收通过自动完成待办：${title.slice(0, 180)}`,
        },
        docDeps,
      )
      if (res.ok) {
        for (const todoId of patchedIds) {
          completed.push({
            todoId,
            docPath: doc.path,
            ...(res.changeset_id ? { changesetId: res.changeset_id } : {}),
            completedAt: now,
          })
        }
        break
      }
      if (res.code === 'E_CONFLICT' && attempt === 0) continue
      deps.log?.warn({ acceptanceId, docPath, code: res.code }, 'auto-complete linked todos commit failed')
      break
    }
  }
  return completed
}

export async function enqueueAcceptanceActionWake(
  hub: Hub,
  acc: Acceptance,
  action: 'accept' | 'reject' | 'reply',
  opts: {
    note?: string
    reason?: string
    selectedOptionLabel?: string
    replyId?: string
    completedTodos?: readonly AcceptanceCompletedTodo[]
    now?: number
  },
): Promise<{ wakeId?: number | undefined; wakeEnqueued: boolean; targetAgentId: string | null }> {
  const targetAgentId = acc.ownerAgentId ?? null
  if (!hub.wakes) return { wakeEnqueued: false, targetAgentId }
  const now = opts.now ?? Date.now()
  const isBlocker = acc.cardKind === 'blocker'
  const title = acc.title ?? (acc.proposalId ? `提案 ${acc.proposalId}` : acc.id)
  const note = (opts.note ?? '').trim()
  const reason = (opts.reason ?? '').trim()
  const selectedOpt = (opts.selectedOptionLabel ?? '').trim()
  const replyContent = note || reason
  const actionHeader = isBlocker
    ? action === 'accept'
      ? `[用户在收件箱处理了阻塞请求 · card=${acc.id}]`
      : action === 'reject'
        ? `[用户在收件箱取消了阻塞请求 · card=${acc.id}]`
        : `[用户在收件箱回复了阻塞请求 · card=${acc.id}]`
    : action === 'accept'
      ? `[用户在收件箱验收通过 · card=${acc.id}]`
      : action === 'reject'
        ? `[用户在收件箱驳回了验收 · card=${acc.id}]`
        : `[用户在收件箱回复了待验收事项 · card=${acc.id}]`
  const actionLabel = isBlocker
    ? action === 'accept'
      ? '已处理 / 已提交回复（可继续执行）'
      : action === 'reject'
        ? '暂不处理 / 取消阻塞请求'
        : '仅回复追问（该阻塞卡片仍处于待处理状态）'
    : action === 'accept'
      ? '接受通过'
      : action === 'reject'
        ? '驳回退回'
        : '仅回复（该验收卡仍处于待验收状态，用户尚未点通过或驳回）'
  const lines: string[] = [
    actionHeader,
    `标题：${title}`,
  ]
  if (acc.projectId) {
    lines.push(`关联项目：${acc.projectName ?? acc.projectId} (${acc.projectId})`)
  }
  if (acc.sessionId) {
    lines.push(`关联会话：${acc.sessionTitle ? `${acc.sessionTitle} (${acc.sessionId})` : acc.sessionId}`)
  }
  if (acc.docs && acc.docs.length > 0) {
    lines.push(`关联文档：${acc.docs.map((d) => (d.title ? `[[${d.path}|${d.title}]]` : `[[${d.path}]]`)).join('、')}`)
  }
  if (acc.files && acc.files.length > 0) {
    lines.push(`关联设备文件：${acc.files.map((f) => {
      const ref = f.deviceId && f.path ? `${f.deviceName ?? f.deviceId}:${f.path}` : (f.name ?? f.attachmentId ?? 'attachment')
      return f.title ? `${f.title} (${ref})` : ref
    }).join('、')}`)
  }
  if (acc.links && acc.links.length > 0) {
    lines.push(`关联链接：${acc.links.map((l) => (l.title ? `${l.title} (${l.url})` : l.url)).join('、')}`)
  }
  if (acc.images && acc.images.length > 0) {
    lines.push(`附带图片：${String(acc.images.length)} 张`)
  }
  if (acc.todos && acc.todos.length > 0) {
    lines.push(`关联待办：${acc.todos.map((t) => `${t.text ?? t.todoId} (${t.todoId} @ ${t.docPath})`).join('、')}`)
  }
  if (acc.taskId) lines.push(`关联任务：${acc.taskId}`)
  if (acc.proposalId) lines.push(`关联提案：${acc.proposalId}`)
  if (isBlocker) {
    if (acc.actionNeeded) lines.push(`原请求动作：${acc.actionNeeded.slice(0, 500)}`)
    if (acc.usageHint) lines.push(`原用途说明：${acc.usageHint.slice(0, 500)}`)
  } else {
    if (acc.criteria && acc.criteria.length > 0 && action !== 'accept') {
      lines.push(`原验收标准：\n${acc.criteria.map((c) => `- ${c}`).join('\n')}`)
    }
    if (acc.summary && acc.summary.trim() !== '') {
      lines.push(`原验收结果摘要：${acc.summary.trim().slice(0, 500)}`)
    }
  }
  lines.push(`用户动作：${actionLabel}`)
  if (selectedOpt) {
    lines.push(`用户选择：${selectedOpt}`)
  }
  if (isBlocker) {
    if (action === 'accept') {
      lines.push(`用户输入/回复：${replyContent || (selectedOpt ? '（已按所选选项处理）' : '（用户确认已完成操作）')}`)
      lines.push('请立刻根据用户的选择或回复继续推进被阻塞的工作，无需让用户回聊天重复说明；完成后简洁汇报进展。')
    } else if (action === 'reject') {
      lines.push(`用户取消说明：${replyContent || '（未写具体原因）'}`)
      lines.push('用户暂不处理该阻塞请求，请暂停依赖此条件的步骤并向用户简短确认后续安排。')
    } else {
      lines.push(`用户追问/回复：${replyContent}`)
      lines.push(
        `【回复原阻塞卡的严格规则（card="${acc.id}"）】`
        + `① 若你能直接回答用户疑问（无需派单等待执行），请调用 inbox_request(card="${acc.id}", reply="实质答复", ...) 原地更新原卡；`
        + `② 若需派单执行/排查后再答复，请先派单，严禁在刚派单后调用 inbox_request 发「收到/已派发/正在处理」类纯进度回复（会把原卡从「等待处理」误翻成「已回复」并取消超时提醒）；请保持原卡等待态直接结束本轮，待执行完成后再携真实结果传 card="${acc.id}" 原地更新，严禁另开新卡。`,
      )
    }
  } else if (action === 'accept') {
    if (opts.completedTodos && opts.completedTodos.length > 0) {
      lines.push(`系统已自动将关联待办标记为完成：${opts.completedTodos.map((c) => `${c.todoId} (${c.docPath})`).join('、')}（无需再手动改待办勾选状态）。`)
    }
    lines.push(`用户回复：${replyContent || '（未附额外留言）'}`)
    lines.push('请知悉并在对话中自然简短回应用户；若用户留言提出了补充要求或后续事项，请直接跟进处理。')
  } else if (action === 'reject') {
    lines.push(`驳回意见/回复：${replyContent || '（未写具体原因）'}`)
    lines.push('请根据用户驳回意见及时回应并跟进返工、派单修复或向用户澄清；完成后可再次调用 review_request 发起新的验收卡（关联同一待办）。')
  } else {
    lines.push(`用户回复内容：${replyContent}`)
    lines.push(
      `【处理用户回复的严格规则（原验收卡 card="${acc.id}"）】`
      + `① 若能基于已有信息直接回答或澄清（无需派单返工），请调用 review_request(card="${acc.id}", reply="实质答复", ...) 原地更新原卡；`
      + `② 若用户要求补改动、补跑测试、调整阈值或进一步执行，请直接派单推进，**严禁在刚派单后立即调用 review_request 向原卡发「收到/已派发/正在处理/跑完再更新」类纯进度回复**（这类回复会立刻把原卡状态从「等待处理」误翻回「已回复」误导用户，并销毁超时未回复提醒）；请保持原卡等待态直接结束本轮，待执行回执完成后再携真实新结果与交付物调用 review_request(card="${acc.id}", reply="...", result="...", ...) 原地更新原卡，**严禁为同一事项另开第二张验收卡**。`,
    )
  }

  const dedupeKey = action === 'reply'
    ? `acceptance_decided:${acc.id}:reply:${opts.replyId ?? String(now)}`
    : `acceptance_decided:${acc.id}:${action}`

  const safeNoteForPayload = acc.sensitiveInput === true ? undefined : (note || undefined)
  const res = await hub.wakes.enqueueWithResult({
    kind: 'acceptance_decided',
    priority: 90,
    dedupeKey,
    text: lines.join('\n'),
    targetAgentId,
    payload: {
      acceptanceId: acc.id,
      cardKind: acc.cardKind ?? 'acceptance',
      ...(acc.blockerKind ? { blockerKind: acc.blockerKind } : {}),
      action,
      ...(selectedOpt ? { selectedOption: selectedOpt } : {}),
      ...(safeNoteForPayload ? { note: safeNoteForPayload } : {}),
      ...(reason && acc.sensitiveInput !== true ? { reason } : {}),
      ...(opts.replyId ? { replyId: opts.replyId } : {}),
      ...(opts.completedTodos && opts.completedTodos.length > 0 ? { completedTodos: opts.completedTodos } : {}),
      title,
      ...(acc.projectId ? { projectId: acc.projectId } : {}),
      ...(acc.sessionId ? { sessionId: acc.sessionId } : {}),
      ...(acc.docs && acc.docs.length > 0 ? { docs: acc.docs } : {}),
      ...(acc.files && acc.files.length > 0 ? { files: acc.files } : {}),
      ...(acc.links && acc.links.length > 0 ? { links: acc.links } : {}),
      ...(acc.images && acc.images.length > 0 ? { images: acc.images } : {}),
      ...(acc.todos && acc.todos.length > 0 ? { todos: acc.todos } : {}),
      ...(acc.taskId ? { taskId: acc.taskId } : {}),
      ...(acc.proposalId ? { proposalId: acc.proposalId } : {}),
      ownerAgentId: targetAgentId,
      ...(acc.ownerSessionId ? { ownerSessionId: acc.ownerSessionId } : {}),
      bypassQuiet: true,
    },
  })
  return { wakeId: res.id, wakeEnqueued: res.id !== undefined, targetAgentId }
}

export interface DecideAcceptanceInput {
  action: 'accept' | 'reject' | 'reply'
  reason?: string | undefined
  note?: string | undefined
  optionId?: string | undefined
}
export interface DecideAcceptanceResult {
  ok: boolean
  code?: string
  acceptance?: Acceptance
  completedTodos?: AcceptanceCompletedTodo[]
  wakeId?: number | undefined
  wakeEnqueued?: boolean
  targetAgentId?: string | null
}

export async function decideAcceptance(deps: DecideProposalDeps, id: string, input: DecideAcceptanceInput, now = Date.now()): Promise<DecideAcceptanceResult> {
  const accBefore = await getAcceptanceView(deps.db, id)
  if (accBefore === undefined) return { ok: false, code: 'E_NOT_FOUND' }
  if (accBefore.status !== 'pending') return { ok: false, code: 'E_CANDIDATE_DECIDED' }
  const isBlocker = accBefore.cardKind === 'blocker'
  const isSensitive = accBefore.sensitiveInput === true

  const rawNote = (input.note ?? '').trim().slice(0, 2000)
  const rawOptionId = (input.optionId ?? '').trim().slice(0, 120)
  let selectedOptionLabel = ''
  if (rawOptionId !== '' && accBefore.options && accBefore.options.length > 0) {
    const matched = accBefore.options.find((o) => o.id === rawOptionId || o.label === rawOptionId)
    if (!matched) return { ok: false, code: 'E_VALIDATION' }
    selectedOptionLabel = matched.label
  } else if (rawOptionId !== '') {
    selectedOptionLabel = rawOptionId
  }

  const storedText = (raw: string): string => (isSensitive && raw !== '' ? '••••••（已安全提交）' : raw)

  if (input.action === 'reply') {
    if (rawNote === '') return { ok: false, code: 'E_VALIDATION' }
    const replyId = newId('rep')
    const cardReplyText = storedText(rawNote)
    const replyClaim = await deps.db.tx(async (tx): Promise<{ ok: true } | { ok: false; code: string }> => {
      const cur = (await tx.query<AcceptanceRow>(`SELECT * FROM acceptances WHERE id=$1 FOR UPDATE`, [id])).rows[0]
      if (!cur) return { ok: false, code: 'E_NOT_FOUND' }
      if (cur.status !== 'pending') return { ok: false, code: 'E_CANDIDATE_DECIDED' }
      const replies = normalizeReplies(cur.replies)
      replies.push({ id: replyId, by: 'user', action: 'reply', text: cardReplyText, createdAt: now })
      await tx.query(
        `UPDATE acceptances
            SET replies=$2::jsonb,
                decision_note=$3,
                turn_state='waiting_agent',
                user_replied_at=$4,
                stale_notified_at=NULL,
                last_read_at=$4,
                updated_at=$4
          WHERE id=$1 AND status='pending'`,
        [id, JSON.stringify(replies.slice(-100)), cardReplyText, now],
      )
      return { ok: true }
    })
    if (!replyClaim.ok) return replyClaim
    await deps.hub.notifications?.markReadByRef(`#/inbox/${id}`)
    inboxBus.emit()
    const updated = (await getAcceptanceView(deps.db, id)) ?? accBefore
    const wake = await enqueueAcceptanceActionWake(deps.hub, updated, 'reply', { note: rawNote, replyId, now })
    return { ok: true, acceptance: updated, ...wake }
  }

  // Blocker cards with explicit options enforce allowCustomInput and require a selected option (or free-text when allowed).
  if (isBlocker && input.action === 'accept' && (accBefore.options?.length ?? 0) > 0) {
    if (accBefore.allowCustomInput === false && selectedOptionLabel === '') {
      return { ok: false, code: 'E_VALIDATION' }
    }
    if (selectedOptionLabel === '' && rawNote === '') {
      return { ok: false, code: 'E_VALIDATION' }
    }
  }

  const rawWhy = (rawNote !== '' ? rawNote : (input.reason ?? '').trim()).slice(0, 2000)
  const storedWhy = storedText(rawWhy)
  const cardDisplayLine = [selectedOptionLabel, storedWhy].filter(Boolean).join(' · ')
  const replyId = newId('rep')

  const claim = await deps.db.tx(async (tx): Promise<
    | { ok: false; code: string }
    | { ok: true; accRow: AcceptanceRow; prop: ProposalRow | undefined }
  > => {
    const cur = (await tx.query<AcceptanceRow>(`SELECT * FROM acceptances WHERE id=$1 FOR UPDATE`, [id])).rows[0]
    if (!cur) return { ok: false, code: 'E_NOT_FOUND' }
    if (cur.status !== 'pending') return { ok: false, code: 'E_CANDIDATE_DECIDED' }
    const prop = cur.proposal_id !== null
      ? (await tx.query<ProposalRow>(`SELECT * FROM proposals WHERE id=$1 FOR UPDATE`, [cur.proposal_id])).rows[0]
      : undefined
    if (cur.proposal_id !== null && prop === undefined) return { ok: false, code: 'E_NOT_FOUND' }

    const replies = normalizeReplies(cur.replies)
    if (cardDisplayLine !== '') {
      replies.push({ id: replyId, by: 'user', action: input.action, text: cardDisplayLine.slice(0, 4_000), createdAt: now })
    }
    if (input.action === 'accept') {
      await tx.query(
        `UPDATE acceptances SET status='accepted', turn_state='needs_user', user_replied_at=NULL, stale_notified_at=NULL, last_read_at=$2, decided_by='user', decided_at=$2, decision_note=$3, replies=$4::jsonb, completed_todos='[]'::jsonb, updated_at=$2 WHERE id=$1 AND status='pending'`,
        [id, now, cardDisplayLine === '' ? null : cardDisplayLine, JSON.stringify(replies.slice(-100))],
      )
      if (prop !== undefined) {
        await tx.query(`UPDATE proposals SET status='done', updated_at=$2 WHERE id=$1`, [prop.id, now])
      }
    } else {
      await tx.query(
        `UPDATE acceptances SET status='rejected', turn_state='needs_user', user_replied_at=NULL, stale_notified_at=NULL, last_read_at=$2, decided_by='user', decided_at=$2, reason=$3, decision_note=$4, replies=$5::jsonb, updated_at=$2 WHERE id=$1 AND status='pending'`,
        [id, now, storedWhy, storedWhy === '' ? null : storedWhy, JSON.stringify(replies.slice(-100))],
      )
      if (prop !== undefined) {
        if (prop.task_id !== null) await tx.query(`UPDATE tasks SET state='failed', updated_at=$2 WHERE id=$1`, [prop.task_id, now])
        await tx.query(`UPDATE proposals SET status='failed', rejection_reason=$2, updated_at=$3 WHERE id=$1`, [prop.id, storedWhy, now])
      }
    }
    return { ok: true, accRow: cur, prop }
  })
  if (!claim.ok) return claim

  const { accRow, prop } = claim
  let completedTodos: AcceptanceCompletedTodo[] = []
  const lockedTodos = normalizeTodoLinks(accRow.linked_todos)
  if (input.action === 'accept') {
    if (!isBlocker && lockedTodos.length > 0) {
      completedTodos = await completeLinkedTodos(
        deps,
        id,
        accRow.title?.trim() || accBefore.title || id,
        lockedTodos,
        rawNote || accRow.summary || accBefore.summary || undefined,
        now,
      )
      if (completedTodos.length > 0) {
        await deps.db.query(`UPDATE acceptances SET completed_todos=$2::jsonb WHERE id=$1`, [id, JSON.stringify(completedTodos)])
      }
    }
    if (prop !== undefined) {
      if (prop.task_id !== null) await deps.tasks.accept(prop.task_id, Array.isArray(accRow.evidence) ? (accRow.evidence as unknown[]).filter((x) => x !== null) : [], accRow.summary ?? undefined)
      deps.events?.emit({ kind: 'task_done', ...(prop.task_id !== null ? { taskId: prop.task_id } : {}), summary: `proposal ${prop.id} "${prop.title}" accepted by the user; delivery reviewed${storedWhy !== '' ? `. User's reply: ${storedWhy}` : ''}`.slice(0, 1_000) })
      deps.hub.analytics?.recordAcceptanceDecision({ acceptanceId: id, proposalId: prop.id, taskId: prop.task_id, action: 'accept', by: 'user', note: cardDisplayLine === '' ? null : cardDisplayLine, at: now })
    } else {
      if (accRow.task_id !== null && !isBlocker) {
        const evidence = Array.isArray(accRow.evidence) && accRow.evidence.length > 0
          ? (accRow.evidence as unknown[]).filter((x) => x !== null)
          : ['user accepted from inbox']
        await deps.tasks.accept(accRow.task_id, evidence, rawNote || accRow.summary || undefined).catch(() => undefined)
        deps.events?.emit({ kind: 'task_done', taskId: accRow.task_id, summary: `task ${accRow.task_id} "${accBefore.title ?? accRow.task_id}" accepted by user${storedWhy !== '' ? `. User's reply: ${storedWhy}` : ''}`.slice(0, 1_000) })
      }
      deps.hub.analytics?.recordTaskReviewDecision({
        acceptanceId: id,
        taskId: accRow.task_id,
        title: accBefore.title ?? null,
        decision: 'accept',
        note: cardDisplayLine === '' ? null : cardDisplayLine,
        ...(accBefore.sessionId ? { sessionIds: [accBefore.sessionId] } : {}),
        at: now,
      })
    }
  } else {
    if (prop !== undefined) {
      deps.events?.emit({ kind: 'task_failed', ...(prop.task_id !== null ? { taskId: prop.task_id } : {}), summary: `proposal ${prop.id} "${prop.title}" was rejected at delivery: ${storedWhy.slice(0, 300)}`.slice(0, 1_000) })
      deps.hub.analytics?.recordAcceptanceDecision({ acceptanceId: id, proposalId: prop.id, taskId: prop.task_id, action: 'reject', by: 'user', note: storedWhy === '' ? null : storedWhy, reason: storedWhy === '' ? null : storedWhy, at: now })
    } else {
      if (accRow.task_id !== null && !isBlocker) {
        await deps.tasks.update(accRow.task_id, { state: 'running', ...(rawWhy !== '' ? { result: rawWhy } : {}) }).catch(() => undefined)
      }
      deps.hub.analytics?.recordTaskReviewDecision({
        acceptanceId: id,
        taskId: accRow.task_id,
        title: accBefore.title ?? null,
        decision: 'reject',
        note: storedWhy === '' ? null : storedWhy,
        ...(accBefore.sessionId ? { sessionIds: [accBefore.sessionId] } : {}),
        at: now,
      })
    }
  }
  await deps.hub.notifications?.markReadByRef(`#/inbox/${id}`)
  inboxBus.emit()
  const updated = (await getAcceptanceView(deps.db, id)) ?? accBefore
  const wake = await enqueueAcceptanceActionWake(deps.hub, updated, input.action, {
    note: rawNote,
    reason: rawWhy,
    ...(selectedOptionLabel ? { selectedOptionLabel } : {}),
    replyId,
    ...(completedTodos.length > 0 ? { completedTodos } : {}),
    now,
  })
  return {
    ok: true,
    acceptance: updated,
    ...(completedTodos.length > 0 ? { completedTodos } : {}),
    ...wake,
  }
}

export async function markAcceptanceRead(db: Db, id: string, now = Date.now()): Promise<boolean> {
  const r = await db.query<{ id: string }>(
    `UPDATE acceptances
        SET last_read_at = GREATEST(COALESCE(last_read_at, 0), $2)
      WHERE id = $1 AND status = 'pending'
      RETURNING id`,
    [id, now],
  )
  const changed = (r.rowCount ?? 0) > 0
  if (changed) inboxBus.emit()
  return changed
}

export interface SweepStaleAcceptancesDeps {
  db: Db
  notifications?: Notifications | undefined
  proactivity?: ProactivitySettings | undefined
  log?: Log | undefined
}

/**
 * Re-activate pending acceptance/blocker cards that have been waiting for an assistant response
 * longer than the configured threshold (default 4h, configurable 1–24h in proactivity settings).
 * Strictly fires ONCE per wait cycle (`stale_notified_at IS NULL`) and NEVER closes/completes cards.
 */
export async function sweepStaleAcceptances(deps: SweepStaleAcceptancesDeps, now = Date.now()): Promise<number> {
  const rawHours = deps.proactivity
    ? (await deps.proactivity.get()).acceptanceReplyTimeoutHours
    : ACCEPTANCE_REPLY_TIMEOUT_DEFAULT_HOURS
  const timeoutHours = clampAcceptanceReplyTimeoutHours(rawHours, ACCEPTANCE_REPLY_TIMEOUT_DEFAULT_HOURS)
  const cutoff = now - timeoutHours * 3_600_000
  const transitioned = (await deps.db.query<{
    id: string
    card_kind: string | null
    title: string | null
    owner_name: string | null
    owner_agent_id: string | null
    user_replied_at: number
  }>(
    `UPDATE acceptances
        SET turn_state = 'stale_no_reply',
            stale_notified_at = $1,
            last_read_at = NULL,
            updated_at = $1
      WHERE status = 'pending'
        AND turn_state = 'waiting_agent'
        AND user_replied_at IS NOT NULL
        AND stale_notified_at IS NULL
        AND user_replied_at <= $2
      RETURNING id, card_kind, title, owner_name, owner_agent_id, user_replied_at`,
    [now, cutoff],
  )).rows
  if (transitioned.length === 0) return 0
  for (const row of transitioned) {
    const cardTitle = (row.title?.trim() || (row.card_kind === 'blocker' ? '待处理卡点' : '待验收事项')).slice(0, 120)
    const ownerLabel = row.owner_name?.trim() || '助理'
    try {
      await deps.notifications?.create({
        kind: 'acceptance_stale',
        title: `等待回应超时：${cardTitle}`.slice(0, 120),
        body: `你回复过的这条已超过 ${String(timeoutHours)} 小时仍无${ownerLabel}回应，请点开查看或再次追问。`,
        ref: `#/inbox/${row.id}`,
        priority: 85,
        ...(row.owner_agent_id ? { agentId: row.owner_agent_id } : {}),
        dedupeKey: `acc-stale:${row.id}:${String(row.user_replied_at)}`,
      })
    } catch (err) {
      deps.log?.warn({ err: err instanceof Error ? err.message : String(err), acceptanceId: row.id }, 'failed to create stale acceptance notification')
    }
  }
  inboxBus.emit()
  return transitioned.length
}

export async function listAcceptances(db: Db, f: { status?: string | undefined; limit: number }): Promise<Acceptance[]> {
  const args: unknown[] = []
  let where = ''
  if (f.status !== undefined) { args.push(f.status); where = `WHERE a.status = $${String(args.length)}` }
  args.push(Math.min(Math.max(f.limit, 1), 100))
  const rows = (await db.query<AcceptanceRow>(`${ACCEPTANCE_SELECT} ${where} ORDER BY COALESCE(a.updated_at, a.created_at) DESC, a.created_at DESC LIMIT $${String(args.length)}`, args)).rows
  const { names, redirects } = await resolveDevicesForAcceptances(db, rows)
  return rows.map((r) => acceptanceView(r, names, redirects))
}

/** Decided delivery acceptances and agent-initiated blocker cards for the Inbox Completed archive. */
export async function listCompletedAcceptances(db: Db, limit = 50): Promise<Acceptance[]> {
  const lim = Math.min(Math.max(limit, 1), 100)
  const rows = (await db.query<AcceptanceRow>(
    `${ACCEPTANCE_SELECT}
      WHERE a.status IN ('accepted', 'rejected')
      ORDER BY COALESCE(a.decided_at, a.updated_at, a.created_at) DESC, a.created_at DESC
      LIMIT $1`,
    [lim],
  )).rows
  const { names, redirects } = await resolveDevicesForAcceptances(db, rows)
  return rows.map((r) => acceptanceView(r, names, redirects))
}

