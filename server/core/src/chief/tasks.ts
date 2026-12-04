/**
 * Minimal task store backed by the `tasks` table (core is the single source of truth, dev-standards §2). Own work.
 * Chief rules (todo-sessions §7.1): only `task_accept` (with evidence) may set `done`; a running task whose bound session ends a turn moves to `review`
 * (or `failed`) by itself, which wakes the Chief.
 */
import { ProtocolError, TaskStateSchema, type Task, type TaskState } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import { newId } from '../util/ids.ts'
import { scrubText } from '../digest/scrub.ts'

interface TaskRow {
  id: string; title: string; goal: string; state: TaskState; agent_id: string | null; device_id: string | null; proposal_id: string | null; progress: number | null
  done_when: string[]; result: string | null; evidence: unknown; session_ids: string[]; created_by: string; origin: string; started_at: number; updated_at: number
}
const COLS = 'id, title, goal, state, agent_id, device_id, proposal_id, progress, done_when, result, evidence, session_ids, created_by, origin, started_at, updated_at'
export const TERMINAL: ReadonlySet<TaskState> = new Set(['done', 'cancelled'])

export function rowToTask(r: TaskRow): Task & { evidence?: unknown; createdBy: string; origin: string } {
  return {
    id: r.id, title: r.title, goal: r.goal, state: r.state, agentId: r.agent_id ?? '', startedAt: new Date(r.started_at).toISOString(), doneWhen: r.done_when, sessionIds: r.session_ids, updatedAt: r.updated_at,
    createdBy: r.created_by, origin: r.origin,
    ...(r.device_id ? { deviceId: r.device_id } : {}), ...(r.proposal_id ? { proposalId: r.proposal_id } : {}), ...(r.progress !== null ? { progress: r.progress } : {}),
    ...(r.result !== null ? { result: r.result } : {}), ...(r.evidence != null ? { evidence: r.evidence } : {}),
  }
}

export class TaskService {
  private readonly db: Db
  private readonly now: () => number
  constructor(db: Db, now: () => number = Date.now) { this.db = db; this.now = now }

  async create(by: string, i: { title: string; goal?: string | undefined; doneWhen?: string[] | undefined; agentId?: string | undefined; deviceId?: string | undefined; origin?: 'chief' | 'user' | 'bot' | undefined }): Promise<ReturnType<typeof rowToTask>> {
    const t = this.now()
    const r = await this.db.query<TaskRow>(
      `INSERT INTO tasks(id, title, goal, state, agent_id, device_id, done_when, created_by, origin, started_at, updated_at) VALUES ($1,$2,$3,'queued',$4,$5,$6::jsonb,$7,$8,$9,$9) RETURNING ${COLS}`,
      [newId('tk'), scrubText(i.title).text.slice(0, 500), scrubText(i.goal ?? '').text.slice(0, 20_000), i.agentId ?? null, i.deviceId ?? null, JSON.stringify(i.doneWhen ?? []), by, i.origin ?? 'user', t])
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

  async list(f: { state?: TaskState | undefined; open?: boolean | undefined; limit: number }): Promise<ReturnType<typeof rowToTask>[]> {
    const w: string[] = []; const a: unknown[] = []
    if (f.state) { a.push(f.state); w.push(`state = $${String(a.length)}`) }
    if (f.open) w.push(`state NOT IN ('done','cancelled','failed')`)
    a.push(f.limit)
    return (await this.db.query<TaskRow>(`SELECT ${COLS} FROM tasks ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY updated_at DESC, id LIMIT $${String(a.length)}`, a)).rows.map(rowToTask)
  }

  /** Update by the Chief. `done` is refused here (use `accept`). Returns the task and the previous state. */
  async update(id: string, p: { state?: TaskState | undefined; progress?: number | undefined; result?: string | undefined; title?: string | undefined; goal?: string | undefined; addSession?: string | undefined }): Promise<{ task: ReturnType<typeof rowToTask>; from: TaskState }> {
    if (p.state !== undefined) {
      if (!TaskStateSchema.safeParse(p.state).success) throw new ProtocolError('E_VALIDATION', 'unknown task state')
      if (p.state === 'done') throw new ProtocolError('E_FORBIDDEN', 'a task becomes done only through task_accept with evidence')
    }
    const cur = await this.require(id)
    if (TERMINAL.has(cur.state)) throw new ProtocolError('E_TODO_CLOSED', `task is ${cur.state}`)
    const r = await this.db.query<TaskRow>(
      `UPDATE tasks SET state = COALESCE($2, state), progress = COALESCE($3, progress), result = COALESCE($4, result), title = COALESCE($5, title), goal = COALESCE($6, goal),
              session_ids = CASE WHEN $7::text IS NOT NULL AND NOT (session_ids ? $7::text) THEN session_ids || to_jsonb($7::text) ELSE session_ids END, updated_at = $8
        WHERE id = $1 RETURNING ${COLS}`,
      [id, p.state ?? null, p.progress ?? null, p.result === undefined ? null : scrubText(p.result).text.slice(0, 20_000), p.title === undefined ? null : scrubText(p.title).text.slice(0, 500),
        p.goal === undefined ? null : scrubText(p.goal).text.slice(0, 20_000), p.addSession ?? null, this.now()])
    return { task: rowToTask(r.rows[0] as TaskRow), from: cur.state }
  }

  async accept(id: string, evidence: unknown[], result?: string): Promise<{ task: ReturnType<typeof rowToTask>; from: TaskState }> {
    const cur = await this.require(id)
    if (TERMINAL.has(cur.state)) throw new ProtocolError('E_TODO_CLOSED', `task is ${cur.state}`)
    const r = await this.db.query<TaskRow>(
      `UPDATE tasks SET state='done', progress=1, evidence=$2::jsonb, result = COALESCE($3, result), updated_at=$4 WHERE id=$1 RETURNING ${COLS}`,
      [id, JSON.stringify(evidence), result === undefined ? null : scrubText(result).text.slice(0, 20_000), this.now()])
    return { task: rowToTask(r.rows[0] as TaskRow), from: cur.state }
  }

  /** A session ended a turn: running -> review (done outcome) / failed. Returns the change, if any. */
  async onSessionTurn(
    sessionId: string,
    outcome: string,
    resultSummary?: string,
    opts?: { turn?: number | undefined },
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

    const to: TaskState = outcome === 'failed' ? 'failed' : outcome === 'done' ? 'review' : 'waiting_user'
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
    } else if (isBotReceiptChildTurn) {
      // Keep Chief-dispatched tasks `running` until the owning Project Bot receives the quiet `reply_to='bot'`
      // receipt and finishes its wrap-up turn. Standalone Project-Bot proposal tasks (bot_session_id NOT in
      // `tasks.session_ids`, origin='bot') still transition to `review` so Gate 2 `sweepAcceptances()` fires.
      extraGuard = ` AND NOT EXISTS (
        SELECT 1 FROM projects p
         WHERE p.status <> 'archived' AND p.bot_session_id IS NOT NULL
           AND tasks.session_ids ? p.bot_session_id
      )`
    }

    const r = await this.db.query<TaskRow>(
      `UPDATE tasks SET state=$2, result=COALESCE(result, $4), updated_at=$3 WHERE state='running' AND (session_ids ? $1 OR id = (SELECT task_id FROM sessions WHERE id=$1))${extraGuard} RETURNING ${COLS}`,
      [sessionId, to, this.now(), fallback])
    return r.rows[0] ? { task: rowToTask(r.rows[0]), from: 'running' } : undefined
  }

  /** Bind a session to a task (queued -> running on the first dispatch). */
  async bindSession(id: string, sessionId: string): Promise<void> {
    await this.db.query(
      `UPDATE tasks SET session_ids = CASE WHEN session_ids ? $2::text THEN session_ids ELSE session_ids || to_jsonb($2::text) END,
              state = CASE WHEN state IN ('queued','paused','review','waiting_user','waiting_device') THEN 'running' ELSE state END, updated_at=$3 WHERE id=$1`, [id, sessionId, this.now()])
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
