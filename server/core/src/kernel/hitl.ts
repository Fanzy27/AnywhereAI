/**
 * Microkernel HITL Primitives (`0.2.0` Phase 3, `design-final.md` §2.2 & ADR-2).
 *
 * Permanently resides in the non-uninstallable Core Microkernel:
 *  - Durable `app_request` approvals & questions (`SessionStore.inbox`, `POST /api/v1/sessions/:id/answers`)
 *  - `session_action_confirmations` (`GET /api/v1/session-confirmations`, `POST /api/v1/session-confirmations/:id/decide`)
 *  - `human_lease_wait_queue` (waiting human lease handback)
 *  - Human-Stop (`POST /api/v1/sessions/:id/stop`, `/stop-all`, `/agents/:id/stop`)
 *  - Kernel `ask_user` (`raiseKernelAskUser`) — raises a durable `app_request` (`requestKind: 'question'`,
 *    `type: 'kernel.ask_user'`, `persistent: true`) on a session timeline with ZERO dependency on `anywhere.inbox`.
 *
 * Strictly domain-agnostic: NEVER imports `proposals/`, `acceptances`, or any uninstallable plugin domain.
 */
import { ProtocolError, type AppQuestion } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Fanout } from '../hub/fanout.ts'
import type { InboxItem, SessionStore } from '../store/sessions.ts'
import { newId } from '../util/ids.ts'
import { inboxBus } from './event-bus.ts'

export interface KernelWaitingHumanLeaseItem {
  id: string
  sessionId: string
  projectId?: string
  taskId?: string
  title: string
  createdAt: number
}

export interface KernelHitlPendingSummary<TConfirmation = Record<string, unknown>> {
  appRequests: InboxItem[]
  confirmations: TConfirmation[]
  waitingHumanLease: KernelWaitingHumanLeaseItem[]
  totalCount: number
}

export async function buildKernelHitlPending<TConfirmation = Record<string, unknown>>(deps: {
  db: Db
  store: SessionStore
  listConfirmations: (limit: number) => Promise<TConfirmation[]>
  limit?: number
}): Promise<KernelHitlPendingSummary<TConfirmation>> {
  const lim = Math.min(Math.max(1, deps.limit ?? 50), 200)
  const [appRequests, confirmations, waitingHumanLease] = await Promise.all([
    deps.store.inbox(lim),
    deps.listConfirmations(lim),
    deps.db.query<{
      id: string
      session_id: string
      project_id: string | null
      task_id: string | null
      title: string
      created_at: number
      privacy: string | null
    }>(
      `SELECT w.id, w.session_id, w.project_id, w.task_id, w.title, w.created_at, s.privacy
         FROM human_lease_wait_queue w
         JOIN sessions s ON s.id = w.session_id
        WHERE w.status = 'waiting_human_lease'
          AND s.state <> 'archived'
        ORDER BY w.created_at ASC
        LIMIT $1`,
      [Math.min(lim, 50)],
    ).then((r) => r.rows.map((w): KernelWaitingHumanLeaseItem => ({
      id: w.id,
      sessionId: w.session_id,
      ...(w.project_id ? { projectId: w.project_id } : {}),
      ...(w.task_id ? { taskId: w.task_id } : {}),
      title: w.privacy && w.privacy !== 'normal' ? 'Private session waiting' : w.title,
      createdAt: Number(w.created_at),
    }))).catch(() => [] as KernelWaitingHumanLeaseItem[]),
  ])
  return {
    appRequests,
    confirmations,
    waitingHumanLease,
    totalCount: appRequests.length + confirmations.length + waitingHumanLease.length,
  }
}

export interface RaiseKernelAskUserInput {
  sessionId: string
  question: string
  title?: string | undefined
  options?: Array<{ id?: string; label: string; description?: string }> | undefined
  allowFreeText?: boolean | undefined
  actor?: string | undefined
}

export interface RaiseKernelAskUserResult {
  ok: true
  requestId: string
  sessionId: string
  seq: number
  questionId: string
}

/**
 * Raise a durable microkernel `app_request` (`requestKind: 'question'`, `type: 'kernel.ask_user'`)
 * on a session timeline so the human sees it in the permanent "Needs You (N)" drawer & `GET /api/v1/inbox`
 * and answers it via `POST /api/v1/sessions/:id/answers`, even when `anywhere.inbox` is uninstalled.
 */
export async function raiseKernelAskUser(
  deps: { store: SessionStore; fanout: Fanout; now?: () => number },
  input: RaiseKernelAskUserInput,
): Promise<RaiseKernelAskUserResult> {
  const sessionId = input.sessionId.trim()
  const questionText = input.question.trim()
  if (!sessionId) throw new ProtocolError('E_VALIDATION', 'sessionId is required')
  if (!questionText) throw new ProtocolError('E_VALIDATION', 'question is required')
  if (questionText.length > 4_000) throw new ProtocolError('E_VALIDATION', 'question exceeds 4000 chars')

  const row = await deps.store.require(sessionId)
  if (row.state === 'archived') {
    throw new ProtocolError('E_CONFLICT', `session "${sessionId}" is archived and cannot accept ask_user requests`)
  }
  if (row.worker === true || row.kind !== 'normal') {
    throw new ProtocolError('E_CONFLICT', `session "${sessionId}" is a worker/non-normal session and cannot surface interactive ask_user requests`)
  }
  if (Array.isArray(row.pending_requests) && row.pending_requests.length >= 100) {
    throw new ProtocolError('E_CONFLICT', `session "${sessionId}" reached maximum pending HITL requests (100)`)
  }

  const requestId = newId('req')
  const questionId = 'q1'
  const options = (input.options ?? [])
    .slice(0, 10)
    .map((o, idx) => ({
      id: (o.id && o.id.trim()) || `opt_${idx + 1}`,
      label: o.label.trim().slice(0, 200),
      ...(o.description?.trim() ? { hint: o.description.trim().slice(0, 500) } : {}),
    }))
    .filter((o) => o.label.length > 0)

  const q: AppQuestion = {
    id: questionId,
    text: questionText,
    options,
    ...(input.title?.trim() ? { header: input.title.trim().slice(0, 120) } : {}),
    allowFreeText: input.allowFreeText !== false,
  }

  const at = deps.now?.() ?? Date.now()
  void deps.fanout
  const res = await deps.store.append(null, sessionId, [{
    sessionId,
    agentPath: [],
    kind: 'app_request',
    requestId,
    type: 'kernel.ask_user',
    requestKind: 'question',
    persistent: true,
    action: (input.title?.trim() || 'Question from agent').slice(0, 200),
    detail: questionText.slice(0, 2_000),
    questions: [q],
    receivedAt: at,
  }])
  inboxBus.emit()
  return {
    ok: true,
    requestId,
    sessionId,
    seq: res.lastSeq,
    questionId,
  }
}
