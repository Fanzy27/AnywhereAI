/**
 * Minimal task store backed by the `tasks` table (core is the single source of truth, dev-standards §2). Own work.
 * Chief rules (todo-sessions §7.1): only `task_accept` (with evidence) may set `done`; a running task whose bound session ends a turn moves to `review`
 * (or `failed`, or `paused_by_human` on non-suppressed human stop) by itself, which wakes the Chief.
 */
import { ProtocolError, TaskIntentSchema, TaskStateSchema, type Task, type TaskIntent, type TaskState } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import { newId } from '../util/ids.ts'
import { scrubText } from '../digest/scrub.ts'
import { isCollabFlagEnabled } from './collab-flags.ts'

interface TaskRow {
  id: string; title: string; goal: string; state: TaskState; agent_id: string | null; device_id: string | null; proposal_id: string | null; progress: number | null
  done_when: string[]; result: string | null; evidence: unknown; session_ids: string[]; created_by: string; origin: string; started_at: number; updated_at: number
  owner_agent_id?: string | null; parent_task_id?: string | null; origin_session_id?: string | null; intent?: TaskIntent | null; project_id?: string | null; human_stopped_at?: number | null
}
const COLS = 'id, title, goal, state, agent_id, device_id, proposal_id, progress, done_when, result, evidence, session_ids, created_by, origin, started_at, updated_at, owner_agent_id, parent_task_id, origin_session_id, intent, project_id, human_stopped_at'
export const TERMINAL: ReadonlySet<TaskState> = new Set(['done', 'cancelled'])

export function rowToTask(r: TaskRow): Task & { evidence?: unknown; createdBy: string; origin: string } {
  return {
    id: r.id, title: r.title, goal: r.goal, state: r.state, agentId: r.agent_id ?? '', startedAt: new Date(r.started_at).toISOString(), doneWhen: r.done_when, sessionIds: r.session_ids, updatedAt: r.updated_at,
    createdBy: r.created_by, origin: r.origin,
    ...(r.device_id ? { deviceId: r.device_id } : {}), ...(r.proposal_id ? { proposalId: r.proposal_id } : {}), ...(r.progress !== null ? { progress: r.progress } : {}),
    ...(r.result !== null ? { result: r.result } : {}), ...(r.evidence != null ? { evidence: r.evidence } : {}),
    ...(r.owner_agent_id ? { ownerAgentId: r.owner_agent_id } : {}),
    ...(r.parent_task_id ? { parentTaskId: r.parent_task_id } : {}),
    ...(r.origin_session_id ? { originSessionId: r.origin_session_id } : {}),
    ...(r.intent ? { intent: r.intent } : {}),
    ...(r.project_id ? { projectId: r.project_id } : {}),
    ...(r.human_stopped_at !== null && r.human_stopped_at !== undefined ? { humanStoppedAt: Number(r.human_stopped_at) } : {}),
  }
}

function normalizeTicketSimilarityText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\s\-_—–·.,，。:：;；()（）[\]【】《》'"`!?！？/\\]+/g, '')
}

function ticketSimilarityScore(a: string, b: string): number {
  const na = normalizeTicketSimilarityText(a)
  const nb = normalizeTicketSimilarityText(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  const shorter = na.length <= nb.length ? na : nb
  const longer = na.length <= nb.length ? nb : na
  if (shorter.length >= 6 && longer.includes(shorter)) return 0.9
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

export class TaskService {
  private readonly db: Db
  private readonly now: () => number
  constructor(db: Db, now: () => number = Date.now) { this.db = db; this.now = now }

  async create(by: string, i: {
    title: string
    goal?: string | undefined
    doneWhen?: string[] | undefined
    agentId?: string | undefined
    deviceId?: string | undefined
    origin?: 'chief' | 'user' | 'bot' | undefined
    ownerAgentId?: string | null | undefined
    parentTaskId?: string | null | undefined
    originSessionId?: string | null | undefined
    intent?: TaskIntent | undefined
    projectId?: string | null | undefined
  }): Promise<ReturnType<typeof rowToTask>> {
    const t = this.now()
    const intent: TaskIntent = i.intent && TaskIntentSchema.safeParse(i.intent).success ? i.intent : 'execute'
    const r = await this.db.query<TaskRow>(
      `INSERT INTO tasks(id, title, goal, state, agent_id, device_id, done_when, created_by, origin, owner_agent_id, parent_task_id, origin_session_id, intent, project_id, started_at, updated_at)
       VALUES ($1,$2,$3,'queued',$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING ${COLS}`,
      [
        newId('tk'),
        scrubText(i.title).text.slice(0, 500),
        scrubText(i.goal ?? '').text.slice(0, 20_000),
        i.agentId ?? null,
        i.deviceId ?? null,
        JSON.stringify(i.doneWhen ?? []),
        by,
        i.origin ?? 'user',
        i.ownerAgentId ?? null,
        i.parentTaskId ?? null,
        i.originSessionId ?? null,
        intent,
        i.projectId ?? null,
        t,
      ],
    )
    return rowToTask(r.rows[0] as TaskRow)
  }

  async get(id: string): Promise<ReturnType<typeof rowToTask> | undefined> {
    const r = await this.db.query<TaskRow>(`SELECT ${COLS} FROM tasks WHERE id=$1`, [id])
    return r.rows[0] ? rowToTask(r.rows[0]) : undefined
  }
  async require(id: string): Promise<ReturnType<typeof rowToTask>> {
    const t = await this.get(id)
    if (!t) throw new ProtocolError('E_NOT_FOUND', 'task not found')
    return t
  }

  async list(f: {
    state?: TaskState | undefined
    open?: boolean | undefined
    parentTaskId?: string | undefined
    projectId?: string | undefined
    originSessionId?: string | undefined
    ownerAgentId?: string | undefined
    limit: number
  }): Promise<ReturnType<typeof rowToTask>[]> {
    const w: string[] = []; const a: unknown[] = []
    if (f.state) { a.push(f.state); w.push(`state = $${String(a.length)}`) }
    if (f.open) w.push(`state NOT IN ('done','cancelled','failed')`)
    if (f.parentTaskId) { a.push(f.parentTaskId); w.push(`parent_task_id = $${String(a.length)}`) }
    if (f.projectId) { a.push(f.projectId); w.push(`project_id = $${String(a.length)}`) }
    if (f.originSessionId) { a.push(f.originSessionId); w.push(`origin_session_id = $${String(a.length)}`) }
    if (f.ownerAgentId) { a.push(f.ownerAgentId); w.push(`owner_agent_id = $${String(a.length)}`) }
    a.push(f.limit)
    return (await this.db.query<TaskRow>(`SELECT ${COLS} FROM tasks ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY updated_at DESC, id LIMIT $${String(a.length)}`, a)).rows.map(rowToTask)
  }

  /** Update by the Chief / Bot / user. `done` is refused here (use `accept`). Returns the task and the previous state. */
  async update(id: string, p: {
    state?: TaskState | undefined
    progress?: number | undefined
    result?: string | undefined
    title?: string | undefined
    goal?: string | undefined
    appendNote?: string | undefined
    addSession?: string | undefined
    ownerAgentId?: string | null | undefined
    parentTaskId?: string | null | undefined
    originSessionId?: string | null | undefined
    intent?: TaskIntent | undefined
    projectId?: string | null | undefined
    clearHumanStop?: boolean | undefined
  }): Promise<{ task: ReturnType<typeof rowToTask>; from: TaskState }> {
    if (p.state !== undefined) {
      if (!TaskStateSchema.safeParse(p.state).success) throw new ProtocolError('E_VALIDATION', 'unknown task state')
      if (p.state === 'done') throw new ProtocolError('E_FORBIDDEN', 'a task becomes done only through task_accept with evidence')
    }
    const cur = await this.require(id)
    if (TERMINAL.has(cur.state)) throw new ProtocolError('E_TODO_CLOSED', `task is ${cur.state}`)
    let nextGoal = p.goal === undefined ? null : scrubText(p.goal).text.slice(0, 20_000)
    if (p.appendNote && p.appendNote.trim() !== '') {
      const cleanNote = scrubText(p.appendNote.trim()).text
      const baseGoal = nextGoal ?? cur.goal ?? ''
      nextGoal = `${baseGoal}${baseGoal ? '\n\n' : ''}补充要求：${cleanNote}`.slice(0, 20_000)
    }
    const nextHumanStoppedAt = p.state === 'paused_by_human'
      ? this.now()
      : p.clearHumanStop === true
        ? null
        : undefined
    const r = await this.db.query<TaskRow>(
      `UPDATE tasks SET state = COALESCE($2, state), progress = COALESCE($3, progress), result = COALESCE($4, result), title = COALESCE($5, title), goal = COALESCE($6, goal),
              session_ids = CASE WHEN $7::text IS NOT NULL AND NOT (session_ids ? $7::text) THEN session_ids || to_jsonb($7::text) ELSE session_ids END,
              owner_agent_id = CASE WHEN $9::boolean THEN $10 ELSE owner_agent_id END,
              parent_task_id = CASE WHEN $11::boolean THEN $12 ELSE parent_task_id END,
              origin_session_id = CASE WHEN $13::boolean THEN $14 ELSE origin_session_id END,
              intent = COALESCE($15, intent),
              project_id = CASE WHEN $16::boolean THEN $17 ELSE project_id END,
              human_stopped_at = CASE WHEN $18::boolean THEN $19 ELSE human_stopped_at END,
              updated_at = $8
        WHERE id = $1 RETURNING ${COLS}`,
      [
        id,
        p.state ?? null,
        p.progress ?? null,
        p.result === undefined ? null : scrubText(p.result).text.slice(0, 20_000),
        p.title === undefined ? null : scrubText(p.title).text.slice(0, 500),
        nextGoal,
        p.addSession ?? null,
        this.now(),
        p.ownerAgentId !== undefined,
        p.ownerAgentId ?? null,
        p.parentTaskId !== undefined,
        p.parentTaskId ?? null,
        p.originSessionId !== undefined,
        p.originSessionId ?? null,
        p.intent ?? null,
        p.projectId !== undefined,
        p.projectId ?? null,
        nextHumanStoppedAt !== undefined,
        nextHumanStoppedAt ?? null,
      ],
    )
    return { task: rowToTask(r.rows[0] as TaskRow), from: cur.state }
  }

  /** Transition one or more active tasks to `paused_by_human` (Human-Stop Hard Halt, v4 B2). */
  async pauseByHuman(taskIds: readonly string[], now = this.now()): Promise<string[]> {
    const clean = [...new Set(taskIds.filter((id) => typeof id === 'string' && id.trim() !== ''))]
    if (clean.length === 0) return []
    const r = await this.db.query<{ id: string }>(
      `UPDATE tasks
          SET state = 'paused_by_human',
              human_stopped_at = $2,
              updated_at = $2
        WHERE id = ANY($1::text[])
          AND state NOT IN ('done', 'cancelled')
        RETURNING id`,
      [clean, now],
    )
    return r.rows.map((row) => row.id)
  }

  /** Unlock a `paused_by_human` task ONLY when a new user_initiated turn authorizes continuing. */
  async unlockHumanStop(id: string, nextState: 'queued' | 'running' = 'running', now = this.now()): Promise<boolean> {
    const r = await this.db.query<{ id: string }>(
      `UPDATE tasks
          SET state = CASE WHEN state = 'paused_by_human' THEN $2 ELSE state END,
              human_stopped_at = NULL,
              updated_at = $3
        WHERE id = $1 AND (state = 'paused_by_human' OR human_stopped_at IS NOT NULL)
        RETURNING id`,
      [id, nextState, now],
    )
    return (r.rowCount ?? 0) > 0
  }

  /**
   * B4 duplicate execute-ticket check: locate an open `execute` ticket in the same project whose
   * title/goal closely overlaps `goalOrTitle`, so callers can append incremental notes instead of
   * spawning a duplicate work order.
   */
  async findSimilarOpenExecuteTicket(
    projectId: string,
    goalOrTitle: string,
    opts?: { threshold?: number | undefined; excludeTaskId?: string | undefined },
  ): Promise<{ task: ReturnType<typeof rowToTask>; score: number } | undefined> {
    const query = goalOrTitle.trim()
    if (!projectId || query.length < 4) return undefined
    const threshold = opts?.threshold ?? 0.42
    const rows = (await this.db.query<TaskRow>(
      `SELECT ${COLS}
         FROM tasks
        WHERE project_id = $1
          AND intent = 'execute'
          AND state NOT IN ('done', 'cancelled', 'failed', 'paused_by_human')
          AND ($2::text IS NULL OR id <> $2)
        ORDER BY updated_at DESC
        LIMIT 25`,
      [projectId, opts?.excludeTaskId ?? null],
    )).rows
    let best: { task: ReturnType<typeof rowToTask>; score: number } | undefined
    for (const r of rows) {
      const score = Math.max(
        ticketSimilarityScore(r.title, query),
        ticketSimilarityScore(r.goal, query),
      )
      if (score >= threshold && (!best || score > best.score)) {
        best = { task: rowToTask(r), score }
      }
    }
    return best
  }

  async accept(id: string, evidence: unknown[], result?: string): Promise<{ task: ReturnType<typeof rowToTask>; from: TaskState }> {
    const cur = await this.require(id)
    if (TERMINAL.has(cur.state)) throw new ProtocolError('E_TODO_CLOSED', `task is ${cur.state}`)
    const r = await this.db.query<TaskRow>(
      `UPDATE tasks SET state='done', progress=1, evidence=$2::jsonb, result = COALESCE($3, result), human_stopped_at=NULL, updated_at=$4 WHERE id=$1 RETURNING ${COLS}`,
      [id, JSON.stringify(evidence), result === undefined ? null : scrubText(result).text.slice(0, 20_000), this.now()])
    return { task: rowToTask(r.rows[0] as TaskRow), from: cur.state }
  }

  /** A session ended a turn: running -> review (done outcome) / failed / paused_by_human (non-suppressed stop). Returns the change, if any. */
  async onSessionTurn(
    sessionId: string,
    outcome: string,
    resultSummary?: string,
    opts?: { turn?: number | undefined; suppressed?: boolean | undefined },
  ): Promise<{ task: ReturnType<typeof rowToTask>; from: TaskState } | undefined> {
    const isProjectBotSession = Boolean((
      await this.db.query<{ id: string }>(
        `SELECT id FROM projects WHERE bot_session_id = $1 AND status <> 'archived' LIMIT 1`,
        [sessionId],
      )
    ).rows[0])

    if (isProjectBotSession && outcome === 'done') {
      // Do not mark a running task as `review` on an intermediate Project Bot routing turn while child dispatches
      // are still in flight. Once all child dispatches complete, the Project Bot's wrap-up turn CAN finalize `review`.
      const openChild = (
        await this.db.query<{ request_id: string }>(
          `SELECT request_id FROM agent_dispatch_receipts WHERE from_session = $1 AND completed_at IS NULL AND suppressed_at IS NULL LIMIT 1`,
          [sessionId],
        )
      ).rows[0]
      if (openChild) return undefined
    }

    let isBotReceiptChildTurn = false
    if (!isProjectBotSession) {
      if (opts?.turn !== undefined) {
        isBotReceiptChildTurn = Boolean((
          await this.db.query<{ request_id: string }>(
            `SELECT request_id FROM agent_dispatch_receipts
              WHERE session_id = $1 AND reply_to = 'bot' AND completed_turn = $2
              LIMIT 1`,
            [sessionId, opts.turn],
          )
        ).rows[0])
      } else {
        isBotReceiptChildTurn = Boolean((
          await this.db.query<{ reply_to: string }>(
            `SELECT reply_to FROM agent_dispatch_receipts
              WHERE session_id = $1 AND completed_at IS NOT NULL
              ORDER BY completed_at DESC LIMIT 1`,
            [sessionId],
          )
        ).rows[0]?.reply_to === 'bot')
      }
    }

    const humanStopOutcome = outcome === 'stopped' && opts?.suppressed !== true && isCollabFlagEnabled('humanStopHardHalt')
    const to: TaskState = outcome === 'failed'
      ? 'failed'
      : outcome === 'done'
        ? 'review'
        : humanStopOutcome
          ? 'paused_by_human'
          : 'waiting_user'
    const fallback = outcome === 'done' && typeof resultSummary === 'string' && resultSummary.trim() !== ''
      ? scrubText(resultSummary).text.slice(0, 20_000)
      : null

    let extraGuard = ''
    if (isProjectBotSession && outcome === 'done') {
      // Also wait if any other non-bot child session bound to the task is still running/queued/waiting_user.
      extraGuard = ` AND NOT EXISTS (
        SELECT 1 FROM sessions cs
         WHERE cs.id <> $1 AND cs.kind = 'normal' AND cs.worker = false
           AND cs.state IN ('running', 'queued', 'waiting_user')
           AND (tasks.session_ids ? cs.id OR cs.task_id = tasks.id)
      )`
    } else if (isBotReceiptChildTurn && !humanStopOutcome) {
      // Keep Chief-dispatched tasks `running` until the owning Project Bot receives the quiet `reply_to='bot'`
      // receipt and finishes its wrap-up turn. Standalone Project-Bot proposal tasks (bot_session_id NOT in
      // `tasks.session_ids`, origin='bot') still transition to `review` so Gate 2 `sweepAcceptances()` fires.
      extraGuard = ` AND NOT EXISTS (
        SELECT 1 FROM projects p
         WHERE p.status <> 'archived' AND p.bot_session_id IS NOT NULL
           AND tasks.session_ids ? p.bot_session_id
      )`
    }

    const now = this.now()
    if (humanStopOutcome) {
      await this.db.query(
        `UPDATE sessions SET last_human_stopped_at = GREATEST(COALESCE(last_human_stopped_at, 0), $2::bigint) WHERE id = $1`,
        [sessionId, now],
      ).catch(() => undefined)
      await this.db.query(
        `UPDATE human_lease_wait_queue
            SET status = 'cancelled', updated_at = $2::bigint
          WHERE status = 'waiting_human_lease'
            AND (session_id = $1 OR task_id IN (SELECT id FROM tasks WHERE session_ids ? $1))`,
        [sessionId, now],
      ).catch(() => undefined)
    }

    const r = await this.db.query<TaskRow>(
      `UPDATE tasks
          SET state = $2,
              result = COALESCE(result, $4),
              human_stopped_at = CASE WHEN $5::boolean THEN COALESCE(human_stopped_at, $3) ELSE human_stopped_at END,
              updated_at = $3
        WHERE state = 'running'
          AND (session_ids ? $1 OR id = (SELECT task_id FROM sessions WHERE id=$1))${extraGuard}
        RETURNING ${COLS}`,
      [sessionId, to, now, fallback, humanStopOutcome],
    )
    return r.rows[0] ? { task: rowToTask(r.rows[0]), from: 'running' } : undefined
  }

  /** Bind a session to a task (queued -> running on the first dispatch). Never unlocks `paused_by_human` unless `userInitiated: true`. */
  async bindSession(id: string, sessionId: string, opts?: { userInitiated?: boolean | undefined }): Promise<void> {
    const unlock = opts?.userInitiated === true
    await this.db.query(
      `UPDATE tasks
          SET session_ids = CASE WHEN session_ids ? $2::text THEN session_ids ELSE session_ids || to_jsonb($2::text) END,
              state = CASE
                WHEN state IN ('queued','paused','review','waiting_user','waiting_device','failed') THEN 'running'
                WHEN $4::boolean AND state = 'paused_by_human' THEN 'running'
                ELSE state
              END,
              human_stopped_at = CASE WHEN $4::boolean THEN NULL ELSE human_stopped_at END,
              updated_at = $3
        WHERE id = $1`,
      [id, sessionId, this.now(), unlock],
    )
  }

  /** Idempotently cancel/void a non-done task (e.g. duplicate, superseded, or orphan queued dispatch). */
  async cancel(id: string, reason?: string): Promise<{ task: ReturnType<typeof rowToTask>; from: TaskState; alreadyTerminal: boolean }> {
    const cur = await this.require(id)
    if (cur.state === 'cancelled') return { task: cur, from: 'cancelled', alreadyTerminal: true }
    if (cur.state === 'done') throw new ProtocolError('E_TODO_CLOSED', 'task is already done and cannot be cancelled', { taskId: id })
    const cleanReason = typeof reason === 'string' && reason.trim() !== ''
      ? scrubText(reason.trim()).text.slice(0, 2_000)
      : null
    const r = await this.db.query<TaskRow>(
      `UPDATE tasks
          SET state = 'cancelled',
              result = COALESCE($2, result),
              updated_at = $3
        WHERE id = $1
        RETURNING ${COLS}`,
      [id, cleanReason, this.now()],
    )
    return { task: rowToTask(r.rows[0] as TaskRow), from: cur.state, alreadyTerminal: false }
  }

  /**
   * Auto-heal orphan `queued` tasks that never bound to any session and are not awaiting a live proposal.
   * Core has no background runner executing `queued` tasks, so unbound queued rows past `minAgeMs` are stale
   * artifacts of interrupted/failed dispatches that would otherwise mislead Chief/Project Bots on the board.
   */
  async cleanupOrphanQueued(opts: { minAgeMs?: number | undefined; now?: number | undefined } = {}): Promise<number> {
    const now = opts.now ?? this.now()
    const minAgeMs = Math.max(0, opts.minAgeMs ?? 5 * 60_000)
    const cutoff = now - minAgeMs
    const r = await this.db.query<{ id: string }>(
      `UPDATE tasks t
          SET state = 'cancelled',
              result = COALESCE(t.result, 'orphan_dispatch_cleanup'),
              updated_at = $1
        WHERE t.state = 'queued'
          AND t.proposal_id IS NULL
          AND (t.session_ids IS NULL OR jsonb_array_length(t.session_ids) = 0)
          AND t.updated_at <= $2
          AND NOT EXISTS (
            SELECT 1 FROM sessions s
             WHERE s.task_id = t.id AND s.state <> 'archived'
          )
          AND NOT EXISTS (
            SELECT 1 FROM proposals p
             WHERE p.task_id = t.id AND p.status IN ('pending', 'approved', 'dispatched', 'running')
          )
        RETURNING t.id`,
      [now, cutoff],
    )
    return r.rowCount ?? r.rows.length
  }
}
