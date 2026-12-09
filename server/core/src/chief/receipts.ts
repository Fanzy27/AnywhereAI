/** Own durable dispatch completion router. Completion + ledger commit atomically;
 * timeline delivery is replayable by its stable source key after a Core crash. */
import { isSourceCodeFilePath, nativeQuestionReply } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Hub } from '../hub/hub.ts'
import type { SessionRow } from '../store/rows.ts'
import type { EntryEvent } from '../digest/service.ts'
import type { ChiefEvents } from './events.ts'
import type { MessageLedger } from './ledger.ts'
import { KeyedQueue } from '../util/sync.ts'
const deliveries = new WeakMap<Hub, KeyedQueue>()

interface Dispatch {
  actor: string
  request_id: string
  session_id: string
  input_id: string
  from_session: string | null
  reply_to: 'chief' | 'bot' | 'user'
  project_id: string | null
  dispatch_depth: number
  agent_id: string
  device_id: string | null
  task_id: string | null
  intent_id: number
  created_at: number
  completion: EntryEvent | null
  delivered_at: number | null
  suppressed_at: number | string | null
  suppressed_reason: string | null
}

/** Identifies which requester initiated an active stop/archive so only their own pending receipts are suppressed. */
export type SuppressReceiptsOwner =
  | { kind: 'chief'; actor: string }
  | { kind: 'project_bot'; actor: string; projectId: string; botAgentId: string; botSessionId?: string | null | undefined }
  | { kind: 'custom_bot'; actor: string; botAgentId: string }
  | { kind: 'actor'; actor: string }

export interface SuppressedReceiptHandle {
  stamp: number
  rows: Array<{ actor: string; requestId: string; inputId: string; queued: boolean }>
}

/** Resolve receipt-suppression ownership for a stored actor identifier (used by confirmation approval routes). */
export async function resolveSuppressOwnerForActor(db: Db, actor: string): Promise<SuppressReceiptsOwner> {
  if (actor === 'admin') return { kind: 'chief', actor }
  const tok = (await db.query<{ agent_scope: boolean; agent_id: string | null; project_id: string | null; bot_kind: string | null }>(
    `SELECT agent_scope, agent_id, project_id, bot_kind FROM device_tokens WHERE id = $1 LIMIT 1`,
    [actor],
  )).rows[0]
  if (!tok) return { kind: 'actor', actor }
  if (tok.project_id && tok.agent_id) {
    const proj = (await db.query<{ bot_session_id: string | null }>(
      `SELECT bot_session_id FROM projects WHERE id = $1 LIMIT 1`,
      [tok.project_id],
    )).rows[0]
    return {
      kind: 'project_bot',
      actor,
      projectId: tok.project_id,
      botAgentId: tok.agent_id,
      botSessionId: proj?.bot_session_id ?? null,
    }
  }
  if (tok.agent_id) return { kind: 'custom_bot', actor, botAgentId: tok.agent_id }
  if (tok.agent_scope && (!tok.bot_kind || tok.bot_kind === 'chief')) return { kind: 'chief', actor }
  return { kind: 'actor', actor }
}

/**
 * Mark in-flight (and when `dropQueue`/`archive`, queued) dispatch receipts owned by `owner` on `session`
 * as requester-suppressed BEFORE executing `stopSession`/`archiveSession`, closing any race where
 * `turn_ended` arrives synchronously during the stop RPC.
 */
export async function suppressDispatchesForStop(
  hub: Hub,
  session: SessionRow,
  owner: SuppressReceiptsOwner,
  opts: { dropQueue: boolean; archive?: boolean | undefined; reason?: string | undefined; now?: number | undefined },
): Promise<SuppressedReceiptHandle> {
  const stamp = opts.now ?? Date.now()
  const dropAll = opts.archive === true || opts.dropQueue === true
  const cleanReason = (opts.reason?.trim() || (opts.archive ? 'archived_by_requester' : 'stopped_by_requester')).slice(0, 500)

  let ownerSql: string
  let ownerParams: unknown[]
  switch (owner.kind) {
    case 'chief':
      ownerSql = `(actor = $2 OR reply_to = 'chief')`
      ownerParams = [session.id, owner.actor]
      break
    case 'project_bot':
      ownerSql = `(actor = $2 OR (reply_to = 'bot' AND (actor = $3 OR ($4::text IS NOT NULL AND from_session = $4) OR (from_session IS NULL AND project_id = $5))))`
      ownerParams = [session.id, owner.actor, owner.botAgentId, owner.botSessionId ?? null, owner.projectId]
      break
    case 'custom_bot':
      ownerSql = `(actor = $2 OR (reply_to = 'bot' AND (actor = $3 OR from_session IN (SELECT id FROM sessions WHERE agent_id = $3))))`
      ownerParams = [session.id, owner.actor, owner.botAgentId]
      break
    default:
      ownerSql = `actor = $2`
      ownerParams = [session.id, owner.actor]
      break
  }

  const pending = (await hub.db.query<{ actor: string; request_id: string; input_id: string; created_at: number | string }>(
    `SELECT actor, request_id, input_id, created_at
       FROM agent_dispatch_receipts
      WHERE session_id = $1
        AND completed_at IS NULL
        AND suppressed_at IS NULL
        AND ${ownerSql}
      ORDER BY created_at ASC, request_id ASC`,
    ownerParams,
  )).rows
  if (pending.length === 0) return { stamp, rows: [] }

  const pendingInputIds = pending.map((r) => r.input_id)
  const pendingInputIdSet = new Set(pendingInputIds)
  const queuedIds = new Set(hub.store.queueOf(session).items.map((item) => item.inputId))

  const lastEndRow = (await hub.db.query<{ max_seq: string | number | null }>(
    `SELECT MAX(seq) AS max_seq
       FROM session_events
      WHERE session_id = $1 AND agent_path = '[]'::jsonb AND kind = 'turn_ended'`,
    [session.id],
  )).rows[0]
  const lastEndSeq = lastEndRow?.max_seq != null ? Number(lastEndRow.max_seq) : null

  const [openMsgRes, seenMsgRes, delivRes] = await Promise.all([
    hub.db.query<{ input_id: string | null; input_text: string | null }>(
      `SELECT payload->>'inputId' AS input_id, payload->>'input' AS input_text
         FROM session_events
        WHERE session_id = $1
          AND agent_path = '[]'::jsonb
          AND kind = 'user_message'
          AND ($2::bigint IS NULL OR seq > $2)
        ORDER BY seq ASC`,
      [session.id, lastEndSeq],
    ),
    hub.db.query<{ input_id: string; max_seq: string | number }>(
      `SELECT payload->>'inputId' AS input_id, MAX(seq) AS max_seq
         FROM session_events
        WHERE session_id = $1
          AND agent_path = '[]'::jsonb
          AND kind = 'user_message'
          AND payload->>'inputId' = ANY($2::text[])
        GROUP BY payload->>'inputId'`,
      [session.id, pendingInputIds],
    ),
    hub.db.query<{ input_id: string; landed: string | null }>(
      `SELECT input_id, result->>'landed' AS landed
         FROM deliveries
        WHERE session_id = $1 AND input_id = ANY($2::text[])
        ORDER BY updated_at DESC`,
      [session.id, pendingInputIds],
    ),
  ])

  const activeInputIds = new Set<string>()
  let hasForeignActiveUserTurn = false
  for (const m of openMsgRes.rows) {
    if (typeof m.input_text === 'string' && nativeQuestionReply(m.input_text)) continue
    const id = typeof m.input_id === 'string' && m.input_id.length > 0 ? m.input_id : null
    if (id) activeInputIds.add(id)
    if (!id || !pendingInputIdSet.has(id)) hasForeignActiveUserTurn = true
  }

  const seenSeq = new Map<string, number>()
  for (const m of seenMsgRes.rows) {
    seenSeq.set(m.input_id, Number(m.max_seq))
  }

  const landedByInputId = new Map<string, string>()
  for (const d of delivRes.rows) {
    if (d.landed && !landedByInputId.has(d.input_id)) landedByInputId.set(d.input_id, d.landed)
  }

  // Never suppress a dispatch whose turn ALREADY ended before this stop call was issued.
  const candidates = pending.filter((r) => {
    const seq = seenSeq.get(r.input_id)
    return !(seq !== undefined && lastEndSeq !== null && seq < lastEndSeq)
  })
  if (candidates.length === 0) return { stamp, rows: [] }

  const isQueuedRow = (r: (typeof candidates)[number]): boolean =>
    queuedIds.has(r.input_id) || (landedByInputId.get(r.input_id) === 'queue' && !seenSeq.has(r.input_id))

  let selected: Array<{ actor: string; requestId: string; inputId: string; queued: boolean }> = []
  if (dropAll) {
    selected = candidates.map((r) => ({ actor: r.actor, requestId: r.request_id, inputId: r.input_id, queued: isQueuedRow(r) }))
  } else if (activeInputIds.size > 0) {
    selected = candidates
      .filter((r) => activeInputIds.has(r.input_id))
      .map((r) => ({ actor: r.actor, requestId: r.request_id, inputId: r.input_id, queued: false }))
  } else if (!hasForeignActiveUserTurn) {
    const nonQueued = candidates.filter((r) => !queuedIds.has(r.input_id) && landedByInputId.get(r.input_id) !== 'queue')
    if (nonQueued.length > 0) {
      const first = nonQueued[0]!
      selected = [{ actor: first.actor, requestId: first.request_id, inputId: first.input_id, queued: false }]
    } else if (!queuedIds.has(candidates[0]!.input_id) && session.queued_count === 0) {
      const first = candidates[0]!
      selected = [{ actor: first.actor, requestId: first.request_id, inputId: first.input_id, queued: false }]
    }
  }
  if (selected.length === 0) return { stamp, rows: [] }

  const stamped: SuppressedReceiptHandle['rows'] = []
  for (const item of selected) {
    const r = await hub.db.query(
      `UPDATE agent_dispatch_receipts
          SET suppressed_at = $3,
              suppressed_reason = $4
        WHERE actor = $1 AND request_id = $2
          AND completed_at IS NULL AND suppressed_at IS NULL
        RETURNING request_id`,
      [item.actor, item.requestId, stamp, cleanReason],
    )
    if (r.rowCount) stamped.push(item)
  }
  return { stamp, rows: stamped }
}

/** Finalize suppressed rows after `stopSession` / `archiveSession` returns. */
export async function finalizeSuppressedDispatchesAfterStop(
  hub: Hub,
  feed: ChiefEvents,
  handle: SuppressedReceiptHandle,
  opts: { archive?: boolean | undefined; dropQueue: boolean; stopped?: boolean | undefined; droppedInputs?: number | undefined; now?: number | undefined },
): Promise<void> {
  if (handle.rows.length === 0) return
  if (opts.archive !== true && opts.stopped === false && (opts.droppedInputs ?? 0) === 0) {
    await restoreSuppressedDispatches(hub, feed, handle)
    return
  }
  const closeNow = opts.now ?? Date.now()
  const toClose = opts.archive === true
    ? handle.rows
    : (opts.dropQueue === true && (opts.droppedInputs ?? 0) > 0)
      ? handle.rows.filter((r) => r.queued)
      : []
  for (const item of toClose) {
    await hub.db.query(
      `UPDATE agent_dispatch_receipts
          SET completed_at = $4,
              delivered_at = $4
        WHERE actor = $1 AND request_id = $2
          AND suppressed_at = $3
          AND completed_at IS NULL`,
      [item.actor, item.requestId, handle.stamp, closeNow],
    )
  }
}

/** Roll back tentative suppression if `stopSession` / `archiveSession` failed (or stopped nothing). */
export async function restoreSuppressedDispatches(
  hub: Hub,
  feed: ChiefEvents,
  handle: SuppressedReceiptHandle,
): Promise<void> {
  if (handle.rows.length === 0) return
  let needsDelivery = false
  for (const item of handle.rows) {
    const r = await hub.db.query<{ completed_at: number | string | null }>(
      `UPDATE agent_dispatch_receipts
          SET suppressed_at = NULL,
              suppressed_reason = NULL,
              delivered_at = CASE WHEN completed_at IS NOT NULL THEN NULL ELSE delivered_at END
        WHERE actor = $1 AND request_id = $2 AND suppressed_at = $3
        RETURNING completed_at`,
      [item.actor, item.requestId, handle.stamp],
    )
    if (r.rows[0]?.completed_at != null) needsDelivery = true
  }
  if (needsDelivery) await deliverReceipts(hub, feed)
}

/** True iff this `(sessionId, turn)` matched one or more dispatch receipts and ALL of them were suppressed by their requester. */
export async function isSuppressedDispatchTurn(db: Db, sessionId: string, turn: number): Promise<boolean> {
  const rows = (await db.query<{ suppressed_at: number | string | null }>(
    `SELECT suppressed_at FROM agent_dispatch_receipts WHERE session_id = $1 AND completed_turn = $2`,
    [sessionId, turn],
  )).rows
  return rows.length > 0 && rows.every((r) => r.suppressed_at != null)
}

export async function completeDispatches(hub: Hub, event: EntryEvent, feed: ChiefEvents, ledger: MessageLedger): Promise<number> {
  const rows = (await hub.db.query<Dispatch>(`SELECT * FROM agent_dispatch_receipts WHERE session_id=$1 AND completed_at IS NULL ORDER BY created_at`,[event.sessionId])).rows
  for (const row of rows) {
    const found = await hub.db.query(`SELECT 1 FROM session_events WHERE session_id=$1 AND seq >= $2 AND seq <= $3 AND kind='user_message' AND payload->>'inputId'=$4 LIMIT 1`,[event.sessionId,event.fromSeq??0,event.toSeq??Number.MAX_SAFE_INTEGER,row.input_id])
    if (!found.rowCount) continue
    await hub.db.tx(async (q) => {
      const claim = await q.query<{ request_id: string; suppressed_at: number | string | null }>(
        `UPDATE agent_dispatch_receipts
            SET completed_turn = $3,
                completed_at = $4,
                completion = $5::jsonb,
                delivered_at = CASE WHEN suppressed_at IS NOT NULL THEN COALESCE(delivered_at, $6) ELSE delivered_at END
          WHERE actor = $1 AND request_id = $2 AND completed_at IS NULL
          RETURNING request_id, suppressed_at`,
        [row.actor, row.request_id, event.turn, event.endedAt, JSON.stringify(event), Date.now()],
      )
      if (!claim.rowCount) return
      const wasSuppressed = claim.rows[0]?.suppressed_at != null
      if (row.intent_id > 0) {
        await ledger.outcome(
          {
            actor: row.actor,
            tool: 'agent_send',
            sessionId: row.session_id,
            agentId: row.agent_id,
            requestId: row.request_id,
            ...(row.from_session ? { fromSession: row.from_session } : {}),
            ...(row.task_id ? { taskId: row.task_id } : {}),
          },
          wasSuppressed ? 'stopped' : 'answered',
          row.intent_id,
          wasSuppressed ? `suppressed (${event.outcome})` : receiptTextFor(event),
          { turn: event.turn, outcome: event.outcome, input_id: row.input_id, ...(wasSuppressed ? { suppressed: true } : {}) },
          q,
        )
      }
    })
  }
  return deliverReceipts(hub, feed)
}
export const receiptTextFor = (e: EntryEvent) => {
  if (e.privacy !== 'normal') return '(private result; inspect on the owning device)'
  const base = e.replySummary ?? '(no text reply)'
  const f = describeFailure(e)
  if (!f) return base
  const files = e.filesTouched && e.filesTouched > 0
    ? ` 本轮已改动 ${String(e.filesTouched)} 个文件但未交付总结：成果可能已在工作区，请让执行者「基于工作区现状核对并交卷」，不要整轮重做。`
    : (f.source === 'model' && (f.failureClass === 'provider' || f.failureClass === 'overloaded'))
      ? ' 此为上游模型/网关瞬态异常，可直接在原会话续发继续执行，无需从头重开任务。'
      : ''
  // The engine's error banner is usually the whole "reply"; do not print the same reason twice.
  const extra = f.reason && base.includes(f.reason) ? '' : base === '(no text reply)' ? '' : ` 最后输出：${base}`
  return `⚠ 执行未完成（${f.label}）${f.reason ? `：${f.reason}` : ''}。${files}${extra}`.slice(0, 2_000)
}

/** Who made a failed/interrupted turn fail. Engine/model-side failures arrive as `failed{failure,reason}` from the
 * adapter (Antigravity's in-band `⚠ NOT_FOUND (code 404)` banner -> `provider`); a dead runtime or device restart is
 * `runtime`. A platform delivery failure never reaches here: it surfaces as an undelivered receipt instead. */
export type FailureSource = 'model' | 'runtime' | 'unknown'
export function describeFailure(e: Pick<EntryEvent, 'outcome' | 'outcomeDetail'>): { source: FailureSource; failureClass?: string; reason?: string; label: string } | undefined {
  if (e.outcome !== 'failed' && e.outcome !== 'interrupted') return undefined
  const detail = (e.outcomeDetail ?? '').trim()
  const m = /^([a-z_]+)(?::\s*([\s\S]*))?$/.exec(detail)
  const cls = m?.[1]
  const reason = (m ? m[2] : detail)?.trim() || undefined
  const MODEL = new Set(['auth', 'quota', 'rate_limited', 'billing', 'model_unavailable', 'input_too_large', 'invalid_request', 'overloaded', 'provider', 'output_schema', 'limit_reached'])
  const source: FailureSource = e.outcome === 'interrupted' || cls === 'runtime_exited' || cls === 'exit_code'
    ? 'runtime'
    : cls && MODEL.has(cls) ? 'model' : 'unknown'
  const label = source === 'model' ? '上游模型/CLI 返回错误，非平台投递问题' : source === 'runtime' ? '执行端进程中断或设备重启' : '原因未分类'
  return { source, ...(cls ? { failureClass: cls } : {}), ...(reason ? { reason: reason.slice(0, 300) } : {}), label }
}

const HTML_DELIVERABLE_EXT_RE = /\.html?$/i
const IGNORED_DELIVERABLE_SEGMENT_RE = /(?:^|[\\/])(?:node_modules|\.git|dist|build|__pycache__|\.venv|test|tests|__tests__)(?:[\\/]|$)|(?:^|[\\/])html-sandbox\.html$/i
const INLINE_HTML_PATH_RE = /(?:file:\/\/(\/[^\s)"'`<>]+\.html?))|(?:^|[\s("'`(\[])((?:\/|~\/|[A-Za-z]:[\\/])[^\s)"'`<>|*?]+\.html?)(?=$|[\s)"'`.,;:!?\]])/gi

/** Preserve both opening summary and closing deliverable references (e.g. "点开 index.html") when bounding receipt replies. */
function boundReceiptReplySummary(text: string, maxChars = 1000): string {
  if (text.length <= maxChars) return text
  const sep = '\n…\n'
  const avail = maxChars - sep.length
  const headLen = Math.floor(avail * 0.62)
  const tailLen = avail - headLen
  return `${text.slice(0, headLen)}${sep}${text.slice(text.length - tailLen)}`
}

/** Extract non-source deliverable paths and interactive `.html` deliverables produced or explicitly linked in a turn. */
export function extractTurnDeliverablePaths(
  filesTouchedPaths: readonly string[] | undefined,
  replyText?: string | null,
): { deliverableFiles: string[]; htmlDeliverables: string[] } {
  const deliverables: string[] = []
  const htmlFiles: string[] = []
  const seen = new Set<string>()
  const push = (raw: string, requireHtml = false) => {
    const clean = raw.trim().replace(/^file:\/\//i, '')
    if (!clean || clean.length > 4_096 || seen.has(clean)) return
    if (IGNORED_DELIVERABLE_SEGMENT_RE.test(clean)) return
    const isHtml = HTML_DELIVERABLE_EXT_RE.test(clean)
    if (requireHtml && !isHtml) return
    if (!isHtml && isSourceCodeFilePath(clean)) return
    seen.add(clean)
    deliverables.push(clean)
    if (isHtml) htmlFiles.push(clean)
  }
  for (const p of filesTouchedPaths ?? []) {
    if (typeof p === 'string') push(p)
  }
  if (typeof replyText === 'string' && replyText.includes('.htm')) {
    INLINE_HTML_PATH_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = INLINE_HTML_PATH_RE.exec(replyText)) !== null) {
      const hit = m[1] ?? m[2]
      if (hit) {
        let decoded = hit
        try { decoded = decodeURIComponent(hit) } catch { /* keep raw */ }
        push(decoded, true)
      }
    }
  }
  return {
    deliverableFiles: deliverables.slice(0, 12),
    htmlDeliverables: htmlFiles.slice(0, 8),
  }
}

export async function deliverReceipts(hub: Hub, feed: ChiefEvents): Promise<number> {
  let queue=deliveries.get(hub); if (!queue) { queue=new KeyedQueue(); deliveries.set(hub,queue) }
  return queue.run('receipts', async () => {
  const rows = (await hub.db.query<Dispatch>(`SELECT * FROM agent_dispatch_receipts WHERE completed_at IS NOT NULL AND delivered_at IS NULL ORDER BY created_at`)).rows
  let n=0
  for (const row of rows) {
    if (row.suppressed_at != null) {
      await hub.db.query(`UPDATE agent_dispatch_receipts SET delivered_at=$3 WHERE actor=$1 AND request_id=$2 AND delivered_at IS NULL`, [row.actor, row.request_id, Date.now()])
      continue
    }
    const event=row.completion; if (!event) continue
    const text=receiptTextFor(event)
    const fail=describeFailure(event)
    const outcomeLabel=fail ? `${event.outcome} (${fail.source}${fail.failureClass ? `:${fail.failureClass}` : ''})` : event.outcome
    const isProposalDispatch = row.request_id.startsWith('proposal:')
    let dispatchTool: string | undefined
    let todoId: string | undefined
    if (row.intent_id > 0) {
      const intentRow = (await hub.db.query<{ tool: string; todo_id: string | null }>(
        `SELECT tool, details->>'todo_id' AS todo_id FROM message_ledger WHERE id = $1 LIMIT 1`,
        [row.intent_id],
      )).rows[0]
      if (intentRow) {
        dispatchTool = intentRow.tool
        if (typeof intentRow.todo_id === 'string' && intentRow.todo_id.trim() !== '') {
          todoId = intentRow.todo_id.trim()
        }
      }
    }
    const effectiveTaskId = row.task_id ?? event.taskId ?? null
    if (!todoId && effectiveTaskId) {
      const taskTodoRow = (await hub.db.query<{ todo_id: string | null }>(
        `SELECT details->>'todo_id' AS todo_id
           FROM message_ledger
          WHERE task_id = $1 AND details ? 'todo_id'
          ORDER BY id DESC LIMIT 1`,
        [effectiveTaskId],
      )).rows[0]
      if (typeof taskTodoRow?.todo_id === 'string' && taskTodoRow.todo_id.trim() !== '') {
        todoId = taskTodoRow.todo_id.trim()
      }
    }
    let pendingCardId: string | undefined
    let pendingCardTitle: string | undefined
    let pendingCardKind: string | undefined
    let pendingCardTurnState: string | undefined
    if (!isProposalDispatch && dispatchTool !== 'project_dispatch' && event.outcome === 'done') {
      const cardClauses: string[] = [`session_id = $1`]
      const cardParams: unknown[] = [event.sessionId]
      if (effectiveTaskId) {
        cardParams.push(effectiveTaskId)
        cardClauses.push(`task_id = $${String(cardParams.length)}`)
      }
      if (todoId) {
        cardParams.push(todoId)
        cardClauses.push(`EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(linked_todos, '[]'::jsonb)) elem WHERE elem->>'todoId' = $${String(cardParams.length)})`)
      }
      const pendingCard = (await hub.db.query<{
        id: string
        title: string | null
        card_kind: string | null
        turn_state: string | null
        linked_todos: unknown
      }>(
        `SELECT id, title, card_kind, turn_state, linked_todos
           FROM acceptances
          WHERE status = 'pending'
            AND (${cardClauses.join(' OR ')})
          ORDER BY (turn_state IN ('waiting_agent', 'stale_no_reply')) DESC, updated_at DESC, id ASC
          LIMIT 1`,
        cardParams,
      )).rows[0]
      if (pendingCard) {
        pendingCardId = pendingCard.id
        if (pendingCard.title?.trim()) pendingCardTitle = pendingCard.title.trim().slice(0, 120)
        pendingCardKind = pendingCard.card_kind ?? 'acceptance'
        pendingCardTurnState = pendingCard.turn_state ?? 'needs_user'
        if (!todoId && Array.isArray(pendingCard.linked_todos)) {
          const firstTodo = pendingCard.linked_todos.find(
            (t): t is { todoId: string } => Boolean(t && typeof t === 'object' && typeof (t as { todoId?: unknown }).todoId === 'string' && ((t as { todoId: string }).todoId.trim() !== '')),
          )
          if (firstTodo) todoId = firstTodo.todoId.trim()
        }
      }
    }
    if (!dispatchTool && !isProposalDispatch && row.project_id) {
      const projBot = (await hub.db.query<{ bot_session_id: string | null }>(
        `SELECT bot_session_id FROM projects WHERE id = $1 LIMIT 1`,
        [row.project_id],
      )).rows[0]
      if (projBot?.bot_session_id === row.session_id) {
        dispatchTool = 'project_dispatch'
      }
    }
    if (row.from_session && await hub.store.getRow(row.from_session)) await hub.store.append(null,row.from_session,[{kind:'message',id:'receipt:'+row.request_id,role:'agent',agentId:row.agent_id,text,sessionId:row.from_session,agentPath:[],receivedAt:event.endedAt,source:{streamId:'dispatch-receipts',seq:row.intent_id},...(row.device_id?{executedOn:{deviceId:row.device_id,summary:`${row.agent_id}: ${outcomeLabel}`}}:{})}])
    let targetAgentId: string | undefined
    if (row.reply_to === 'bot') {
      let originAgentId: string | undefined
      if (row.from_session) {
        const originSess = (await hub.db.query<{ agent_id: string; state: string }>(
          `SELECT agent_id, state FROM sessions WHERE id = $1`,
          [row.from_session],
        )).rows[0]
        if (originSess && originSess.state !== 'archived' && originSess.agent_id && originSess.agent_id !== 'chief') {
          originAgentId = originSess.agent_id
        }
      }
      if (row.project_id) {
        const proj = (await hub.db.query<{ bot_agent_id: string | null; status: string }>(
          `SELECT bot_agent_id, status FROM projects WHERE id = $1`,
          [row.project_id],
        )).rows[0]
        if (proj?.bot_agent_id && (!originAgentId || originAgentId === proj.bot_agent_id)) {
          if (proj.status !== 'archived') targetAgentId = proj.bot_agent_id
        } else if (originAgentId) {
          targetAgentId = originAgentId
        }
      } else if (originAgentId) {
        targetAgentId = originAgentId
      }
    }
    let suppressedDuplicateOfEscalation = false
    if (row.reply_to === 'chief' && row.project_id !== null && row.dispatch_depth >= 1) {
      const escHit = (await hub.db.query<{ id: number }>(
        `SELECT id FROM chief_wakes
          WHERE kind = 'project_escalation'
            AND target_agent_id IS NULL
            AND status <> 'dropped'
            AND payload->>'projectId' = $1
            AND (
              payload->>'inFlightDispatchRequestId' = $2
              OR (created_at >= $3 AND created_at <= $4)
            )
          LIMIT 1`,
        [row.project_id, row.request_id, Math.max(0, Number(row.created_at) - 1_000), Number(event.endedAt) + 10_000],
      )).rows[0]
      if (escHit) suppressedDuplicateOfEscalation = true
    }
    let touchedPaths: string[] | undefined = Array.isArray(event.filesTouchedPaths) ? event.filesTouchedPaths : undefined
    let fullReplyText: string | null = null
    if (event.privacy === 'normal') {
      const digestRow = (await hub.db.query<{ files_touched: { paths?: string[] } | null; reply_text: string | null }>(
        `SELECT files_touched, reply_text FROM session_digest_entry WHERE session_id = $1 AND turn = $2 LIMIT 1`,
        [event.sessionId, event.turn],
      )).rows[0]
      if ((!touchedPaths || touchedPaths.length === 0) && Array.isArray(digestRow?.files_touched?.paths)) {
        touchedPaths = digestRow.files_touched.paths
      }
      fullReplyText = digestRow?.reply_text ?? null
    }
    const { deliverableFiles, htmlDeliverables } = event.privacy === 'normal'
      ? extractTurnDeliverablePaths(touchedPaths, fullReplyText ?? text)
      : { deliverableFiles: [], htmlDeliverables: [] }
    feed.emit({
      kind:'turn_done',
      sessionId:event.sessionId,
      ...(row.device_id?{deviceId:row.device_id}:{}),
      ...(row.task_id?{taskId:row.task_id}:{}),
      summary:`Delivery ${row.request_id} completed (${event.outcome})`,
      replySummary:boundReceiptReplySummary(text, 1000),
      details:{
        requestId:row.request_id,
        intentId:row.intent_id,
        replyTo:row.reply_to,
        ...(dispatchTool?{dispatchTool}:{}),
        ...(todoId?{todoId}:{}),
        ...(pendingCardId?{
          pendingCardId,
          ...(pendingCardTitle?{pendingCardTitle}:{}),
          ...(pendingCardKind?{pendingCardKind}:{}),
          ...(pendingCardTurnState?{pendingCardTurnState}:{}),
        }:{}),
        ...(isProposalDispatch?{isProposal:true}:{}),
        ...(row.from_session?{recipientSessionId:row.from_session}:{}),
        ...(row.project_id?{projectId:row.project_id}:{}),
        dispatchDepth:row.dispatch_depth,
        ...(targetAgentId?{targetAgentId}:{}),
        turn:event.turn,
        outcome:event.outcome,
        ...(fail?{failureSource:fail.source,...(fail.failureClass?{failure:fail.failureClass}:{})}:{}),
        ...(event.filesTouched?{filesTouched:event.filesTouched}:{}),
        ...(deliverableFiles.length > 0 ? { deliverableFiles } : {}),
        ...(htmlDeliverables.length > 0 ? { htmlDeliverables } : {}),
        ...(suppressedDuplicateOfEscalation ? { suppressedDuplicateOfEscalation: true } : {}),
        receipt: !suppressedDuplicateOfEscalation,
      },
    })
    await hub.db.query(`UPDATE agent_dispatch_receipts SET delivered_at=$3 WHERE actor=$1 AND request_id=$2 AND delivered_at IS NULL`,[row.actor,row.request_id,Date.now()]); n++
  }
  return n
  })
}

/** Recovery never re-sends work. It matches each accepted input to its durable
 * digest turn window, then resumes only the completion notification. */
export async function recoverDispatches(hub: Hub, feed: ChiefEvents, ledger: MessageLedger): Promise<void> {
  const entries=(await hub.db.query<{event:EntryEvent}>(`SELECT DISTINCT jsonb_build_object('sessionId',e.session_id,'turn',e.turn,'outcome',e.outcome,'querySummary',e.query_summary,'replySummary',e.reply_summary,'endedAt',e.ended_at,'fromSeq',e.turn_ref->'fromSeq','toSeq',e.turn_ref->'toSeq','agentId',s.agent_id,'deviceId',s.device_id,'startedBy',s.started_by,'taskId',s.task_id,'privacy',s.privacy,'filesTouched',(e.files_touched->>'total')::int,'filesTouchedPaths',CASE WHEN s.privacy='normal' THEN e.files_touched->'paths' ELSE NULL END) AS event FROM agent_dispatch_receipts r JOIN session_digest_entry e ON e.session_id=r.session_id JOIN sessions s ON s.id=e.session_id WHERE r.completed_at IS NULL AND e.turn_ref->>'fromSeq' IS NOT NULL ORDER BY event`)).rows
  for(const {event} of entries) await completeDispatches(hub,event,feed,ledger)
  await deliverReceipts(hub,feed)
}
