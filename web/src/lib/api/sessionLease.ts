/**
 * Frontend Hub API client for v4 Session Human Lease, Implicit Handback, Human-Stop & Safe Task Cancel.
 * Contract source: server/core/src/http/server.ts (posted in board #7).
 */
import { hubClient } from './index'
import type { DeliverResult, HumanPresenceMode } from './protocol'
import type { InputAttachment } from '../../../../packages/protocol/src/deliver.ts'

export interface WaitingLeaseTaskDto {
  id: string
  sessionId?: string
  projectId?: string
  taskId?: string
  actor?: string
  title: string
  message?: string
  status?: string
  createdAt?: number
}

export interface SessionHumanLeaseResponse {
  sessionId: string
  mode: HumanPresenceMode | 'none'
  active: boolean
  humanLeaseUntil: number | null
  lastHumanTurnAt: number | null
  lastHumanStoppedAt: number | null
  waitingTasks: WaitingLeaseTaskDto[]
}

export type HumanLeaseAction = 'observe' | 'acquire' | 'heartbeat' | 'degrade' | 'release' | 'handback'

export interface PostHumanLeaseBody {
  action: HumanLeaseAction
  ttlMs?: number
  dispatchQueued?: boolean
  handoffToBot?: boolean
}

export interface PostHumanLeaseResponse {
  ok: boolean
  session?: {
    id?: string
    humanLeaseUntil?: number | null
    humanPresenceMode?: HumanPresenceMode | null
    lastHumanTurnAt?: number | null
    lastHumanStoppedAt?: number | null
  }
  waitingTasks?: WaitingLeaseTaskDto[]
  flushedReports?: number
  dispatchedQueued?: number
}

export interface PendingHandbackSessionDto {
  sessionId: string
  title: string
  turnCount: number
  hasActiveLease: boolean
  lastHumanTurnAt: number | null
}

export interface SessionHandbackStatusResponse {
  pendingSessions: PendingHandbackSessionDto[]
}

export interface TaskCancelPreviewTodo {
  todoId: string
  docPath?: string
  text?: string
}

export interface TaskCancelPreviewResponse {
  taskId: string
  linkedTodos: TaskCancelPreviewTodo[]
  dirtyFiles: {
    count: number
    files: string[]
  }
}

export interface TaskCancelResponse {
  ok: boolean
  task?: { id: string; state?: string }
  stoppedSessions?: string[]
  closedAcceptances?: string[]
  updatedTodos?: Array<{ todoId: string; docPath?: string; action?: 'reopened' | 'cancelled'; status?: string }>
  dirtyFiles?: {
    count: number
    files: string[]
  }
}

export interface StopSessionHumanResponse {
  ok?: boolean
  humanStopped?: boolean
  pausedTaskIds?: string[]
}

const seg = (id: string): string => encodeURIComponent(id)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function parseWaitingTasks(raw: unknown): WaitingLeaseTaskDto[] {
  if (!Array.isArray(raw)) return []
  const out: WaitingLeaseTaskDto[] = []
  for (const item of raw) {
    if (!isObj(item)) continue
    const id = str(item.id)
    const title = str(item.title) ?? str(item.message) ?? id
    if (!id || !title) continue
    out.push({
      id,
      title,
      ...(str(item.sessionId ?? item.session_id) ? { sessionId: str(item.sessionId ?? item.session_id)! } : {}),
      ...(str(item.projectId ?? item.project_id) ? { projectId: str(item.projectId ?? item.project_id)! } : {}),
      ...(str(item.taskId ?? item.task_id) ? { taskId: str(item.taskId ?? item.task_id)! } : {}),
      ...(str(item.actor) ? { actor: str(item.actor)! } : {}),
      ...(str(item.message) ? { message: str(item.message)! } : {}),
      ...(str(item.status) ? { status: str(item.status)! } : {}),
      ...(num(item.createdAt ?? item.created_at) !== undefined ? { createdAt: num(item.createdAt ?? item.created_at)! } : {}),
    })
  }
  return out
}

/** Read current human-lease state and queued write tasks waiting on this session. */
export async function getSessionHumanLease(sessionId: string): Promise<SessionHumanLeaseResponse> {
  const raw = await hubClient.get<unknown>(`/api/v1/sessions/${seg(sessionId)}/human-lease`)
  const o = isObj(raw) ? raw : {}
  const modeRaw = str(o.mode)
  const mode: SessionHumanLeaseResponse['mode'] = modeRaw === 'active' || modeRaw === 'observer' ? modeRaw : 'none'
  return {
    sessionId: str(o.sessionId) ?? sessionId,
    mode,
    active: o.active === true,
    humanLeaseUntil: num(o.humanLeaseUntil) ?? null,
    lastHumanTurnAt: num(o.lastHumanTurnAt) ?? null,
    lastHumanStoppedAt: num(o.lastHumanStoppedAt) ?? null,
    waitingTasks: parseWaitingTasks(o.waitingTasks),
  }
}

/** Acquire, renew, degrade (mobile background >90s), release, or hand back a session's human lease. */
export async function postSessionHumanLease(sessionId: string, body: PostHumanLeaseBody): Promise<PostHumanLeaseResponse> {
  const raw = await hubClient.post<unknown>(`/api/v1/sessions/${seg(sessionId)}/human-lease`, body)
  const o = isObj(raw) ? raw : {}
  return {
    ok: o.ok === true,
    ...(isObj(o.session) ? { session: o.session as PostHumanLeaseResponse['session'] } : {}),
    waitingTasks: parseWaitingTasks(o.waitingTasks),
    ...(num(o.flushedReports) !== undefined ? { flushedReports: num(o.flushedReports)! } : {}),
    ...(num(o.dispatchedQueued) !== undefined ? { dispatchedQueued: num(o.dispatchedQueued)! } : {}),
  }
}

/** Fetch pending sub-sessions eligible for implicit handback when viewing Project Bot / Chief. */
export async function getSessionHandbackStatus(sessionId: string): Promise<SessionHandbackStatusResponse> {
  const raw = await hubClient.get<unknown>(`/api/v1/sessions/${seg(sessionId)}/handback-status`)
  const o = isObj(raw) ? raw : {}
  const list = Array.isArray(o.pendingSessions) ? o.pendingSessions : []
  const pendingSessions: PendingHandbackSessionDto[] = []
  for (const item of list) {
    if (!isObj(item)) continue
    const sid = str(item.sessionId)
    if (!sid) continue
    pendingSessions.push({
      sessionId: sid,
      title: str(item.title) ?? sid,
      turnCount: Math.max(0, Math.trunc(num(item.turnCount) ?? 0)),
      hasActiveLease: item.hasActiveLease === true,
      lastHumanTurnAt: num(item.lastHumanTurnAt) ?? null,
    })
  }
  return { pendingSessions }
}

/** Send a chat message directly with `keepHumanLease: true` when user opted into [保持我独占] on Keeper/Chief. */
export async function sendSessionMessageWithKeepLease(
  sessionId: string,
  params: {
    text: string
    when?: 'now' | 'after_turn' | 'when_idle' | 'interrupt'
    mode?: string
    stopAndSend?: boolean
    attachments?: InputAttachment[]
    inputId?: string
    keepHumanLease: boolean
  },
): Promise<DeliverResult> {
  const inputId = params.inputId ?? crypto.randomUUID()
  return hubClient.post<DeliverResult>(
    `/api/v1/sessions/${seg(sessionId)}/messages`,
    {
      text: params.text,
      when: params.when ?? 'now',
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.stopAndSend === true ? { stopAndSend: true } : {}),
      inputId,
      clientMessageId: `cm_${inputId}`,
      origin: { kind: 'user' },
      keepHumanLease: params.keepHumanLease,
      ...(params.attachments?.length ? { attachments: params.attachments } : {}),
    },
    { idempotentRetry: true, retries: 2 },
  )
}

/** Stop a live session and return v4 human-stop feedback metadata (`humanStopped`, `pausedTaskIds`). */
export async function stopSessionHuman(
  sessionId: string,
  opts: { dropQueue?: boolean; stopBackgroundTasks?: boolean } = {},
): Promise<StopSessionHumanResponse> {
  const raw = await hubClient.post<unknown>(`/api/v1/sessions/${seg(sessionId)}/stop`, {
    dropQueue: opts.dropQueue ?? false,
    ...(opts.stopBackgroundTasks !== undefined ? { stopBackgroundTasks: opts.stopBackgroundTasks } : {}),
  })
  const o = isObj(raw) ? raw : {}
  const pausedTaskIds = Array.isArray(o.pausedTaskIds)
    ? o.pausedTaskIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : []
  return {
    ok: o.ok !== false,
    humanStopped: o.humanStopped === true,
    pausedTaskIds,
  }
}

/** Preview linked todos and dirty repository files before cancelling a ticket (v4 §A4). */
export async function getTaskCancelPreview(taskId: string): Promise<TaskCancelPreviewResponse> {
  const raw = await hubClient.get<unknown>(`/api/v1/tasks/${seg(taskId)}/cancel-preview`)
  const o = isObj(raw) ? raw : {}
  const linkedTodos: TaskCancelPreviewTodo[] = Array.isArray(o.linkedTodos)
    ? o.linkedTodos.flatMap((x) => {
        if (!isObj(x)) return []
        const todoId = str(x.todoId) ?? str(x.id)
        if (!todoId) return []
        return [{
          todoId,
          ...(str(x.docPath) ? { docPath: str(x.docPath)! } : {}),
          ...(str(x.text) ? { text: str(x.text)! } : {}),
        }]
      })
    : []
  const df = isObj(o.dirtyFiles) ? o.dirtyFiles : {}
  const files = Array.isArray(df.files) ? df.files.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
  return {
    taskId: str(o.taskId) ?? taskId,
    linkedTodos,
    dirtyFiles: {
      count: Math.max(files.length, Math.trunc(num(df.count) ?? 0)),
      files,
    },
  }
}

/** Safely cancel a ticket: linked todos return to `open` by default unless `cancelTodos: true`. */
export async function cancelTaskSafe(
  taskId: string,
  body: { reason?: string; cancelTodos?: boolean } = {},
): Promise<TaskCancelResponse> {
  const raw = await hubClient.post<unknown>(`/api/v1/tasks/${seg(taskId)}/cancel`, {
    ...(body.reason ? { reason: body.reason } : {}),
    cancelTodos: body.cancelTodos === true,
  })
  const o = isObj(raw) ? raw : {}
  const df = isObj(o.dirtyFiles) ? o.dirtyFiles : undefined
  const files = df && Array.isArray(df.files) ? df.files.filter((x): x is string => typeof x === 'string') : []
  return {
    ok: o.ok === true,
    ...(isObj(o.task) && str(o.task.id) ? { task: { id: str(o.task.id)!, ...(str(o.task.state) ? { state: str(o.task.state)! } : {}) } } : {}),
    ...(Array.isArray(o.stoppedSessions) ? { stoppedSessions: o.stoppedSessions.filter((x): x is string => typeof x === 'string') } : {}),
    ...(Array.isArray(o.closedAcceptances) ? { closedAcceptances: o.closedAcceptances.filter((x): x is string => typeof x === 'string') } : {}),
    ...(Array.isArray(o.updatedTodos) ? { updatedTodos: o.updatedTodos as TaskCancelResponse['updatedTodos'] } : {}),
    ...(df ? { dirtyFiles: { count: Math.max(files.length, Math.trunc(num(df.count) ?? 0)), files } } : {}),
  }
}
