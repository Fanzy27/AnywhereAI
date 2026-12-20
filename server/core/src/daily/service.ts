/**
 * SQL Single-SSOT Daily Service (`daily_todos`, `daily_todo_aliases`, `daily_events`, `daily_oauth_tokens`).
 *
 * Implements `design-final.md` §6.2 & ADR-4:
 *  - `anywhere.daily` owns structured SQL tables as its sole source of truth (zero hard dependency on `anywhere.docs`)
 *  - Transparently resolves both canonical `td_*` IDs and legacy `md_<hash36>` aliases via `daily_todo_aliases`
 *  - Enforces server-side `E_AGENT_TODO_DONE` guard so agents can never mark a todo `done` without human confirmation
 *    (or a Kernel-stamped verified `humanDecisionId`)
 *  - Exposes structured JSON widget summary data consumed by Web, Desktop, iOS, and Android native widgets
 */
import { createHash } from 'node:crypto'
import { ProtocolError } from '@anywhereai/protocol'
import type { Db, SqlRunner } from '../db/pool.ts'
import type { SecretVault } from '../kernel/secrets.ts'
import type { DataSensitivity } from '../kernel/plugins/types.ts'
import { newId } from '../util/ids.ts'

export type DailyTodoState = 'todo' | 'doing' | 'waiting' | 'blocked' | 'done' | 'cancelled'
export type DailyTodoPriority = 'p0' | 'p1' | 'p2' | 'p3'
export type DailyEventStatus = 'confirmed' | 'tentative' | 'cancelled'

export interface DailyTodo {
  id: string
  title: string
  notes: string
  state: DailyTodoState
  done: boolean
  priority?: DailyTodoPriority
  dueDate?: string
  projectId?: string
  parentId?: string
  recur?: string
  sensitivity: DataSensitivity
  sourceDocPath?: string
  detailDocPath?: string
  activeSessionId?: string
  taskId?: string
  launch?: Record<string, unknown>
  meta: Record<string, unknown>
  createdBy: string
  completedAt?: number
  createdAt: number
  updatedAt: number
  aliases?: string[]
}

export interface DailyEvent {
  id: string
  title: string
  startAt: string
  endAt?: string
  allDay: boolean
  timezone?: string
  location?: string
  attendees: string[]
  projectId?: string
  remindMinutes?: number
  status: DailyEventStatus
  sensitivity: DataSensitivity
  sourceDocPath?: string
  legacyEventId?: string
  meta: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

export interface DailyOAuthTokenRecord {
  id: string
  provider: string
  accountId: string | null
  config: Record<string, unknown>
  secretEnc: string
  expiresAt: number | null
  createdAt: number
  updatedAt: number
}

export interface DailyStructuredSummary {
  schemaVersion: 'daily-summary/1'
  generatedAt: number
  todayYmd: string
  todos: Array<{
    id: string
    title: string
    state: DailyTodoState
    done: boolean
    priority?: DailyTodoPriority
    dueDate?: string
    projectId?: string
    sensitivity: DataSensitivity
    deepLink: string
  }>
  events: Array<{
    id: string
    title: string
    startAt: string
    endAt?: string
    allDay: boolean
    location?: string
    projectId?: string
    status: DailyEventStatus
    sensitivity: DataSensitivity
    deepLink: string
  }>
  counts: {
    openTodos: number
    overdueTodos: number
    dueTodayTodos: number
    todayEvents: number
  }
}

interface DailyTodoRow {
  id: string
  title: string
  notes: string
  state: DailyTodoState
  done: boolean
  priority: DailyTodoPriority | null
  due_date: string | null
  project_id: string | null
  parent_id: string | null
  recur: string | null
  sensitivity: DataSensitivity
  source_doc_path: string | null
  detail_doc_path: string | null
  active_session_id: string | null
  task_id: string | null
  launch_json: Record<string, unknown> | null
  meta_json: Record<string, unknown> | null
  created_by: string
  completed_at: string | number | null
  created_at: string | number
  updated_at: string | number
}

interface DailyEventRow {
  id: string
  title: string
  start_at: string
  end_at: string | null
  all_day: boolean
  timezone: string | null
  location: string | null
  attendees_json: unknown
  project_id: string | null
  remind_minutes: number | null
  status: DailyEventStatus
  sensitivity: DataSensitivity
  source_doc_path: string | null
  legacy_event_id: string | null
  meta_json: Record<string, unknown> | null
  created_at: string | number
  updated_at: string | number
}

function rowToTodo(r: DailyTodoRow): DailyTodo {
  return {
    id: r.id,
    title: r.title,
    notes: r.notes ?? '',
    state: r.state,
    done: r.done === true,
    ...(r.priority ? { priority: r.priority } : {}),
    ...(r.due_date ? { dueDate: r.due_date } : {}),
    ...(r.project_id ? { projectId: r.project_id } : {}),
    ...(r.parent_id ? { parentId: r.parent_id } : {}),
    ...(r.recur ? { recur: r.recur } : {}),
    sensitivity: r.sensitivity,
    ...(r.source_doc_path ? { sourceDocPath: r.source_doc_path } : {}),
    ...(r.detail_doc_path ? { detailDocPath: r.detail_doc_path } : {}),
    ...(r.active_session_id ? { activeSessionId: r.active_session_id } : {}),
    ...(r.task_id ? { taskId: r.task_id } : {}),
    ...(r.launch_json ? { launch: r.launch_json } : {}),
    meta: r.meta_json && typeof r.meta_json === 'object' ? r.meta_json : {},
    createdBy: r.created_by,
    ...(r.completed_at !== null && r.completed_at !== undefined ? { completedAt: Number(r.completed_at) } : {}),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  }
}

function rowToEvent(r: DailyEventRow): DailyEvent {
  const attendees = Array.isArray(r.attendees_json)
    ? r.attendees_json.filter((x): x is string => typeof x === 'string')
    : []
  return {
    id: r.id,
    title: r.title,
    startAt: r.start_at,
    ...(r.end_at ? { endAt: r.end_at } : {}),
    allDay: r.all_day === true,
    ...(r.timezone ? { timezone: r.timezone } : {}),
    ...(r.location ? { location: r.location } : {}),
    attendees,
    ...(r.project_id ? { projectId: r.project_id } : {}),
    ...(r.remind_minutes !== null && r.remind_minutes !== undefined ? { remindMinutes: Number(r.remind_minutes) } : {}),
    status: r.status,
    sensitivity: r.sensitivity,
    ...(r.source_doc_path ? { sourceDocPath: r.source_doc_path } : {}),
    ...(r.legacy_event_id ? { legacyEventId: r.legacy_event_id } : {}),
    meta: r.meta_json && typeof r.meta_json === 'object' ? r.meta_json : {},
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  }
}

/** Deterministic canonical hash for a SQL `DailyEvent`, used by §6.2.1 Step 3 & CalendarSyncService. */
export function computeDailyEventCanonicalHash(ev: {
  title: string
  startAt: string
  endAt?: string | null
  allDay?: boolean
  location?: string | null
  attendees?: readonly string[]
  status?: string
}): string {
  const normalized = {
    title: ev.title.trim(),
    startAt: ev.startAt.trim(),
    endAt: (ev.endAt ?? '').trim(),
    allDay: ev.allDay === true,
    location: (ev.location ?? '').trim(),
    attendees: [...(ev.attendees ?? [])].map((a) => a.trim()).filter(Boolean).sort(),
    status: ev.status ?? 'confirmed',
  }
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
}

export function formatUtcYmd(ts: number): string {
  const d = new Date(ts)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export class DailyService {
  readonly db: Db
  private readonly vault: SecretVault | undefined
  private readonly now: () => number

  constructor(opts: { db: Db; vault?: SecretVault | undefined; now?: (() => number) | undefined }) {
    this.db = opts.db
    this.vault = opts.vault
    this.now = opts.now ?? Date.now
  }

  /** Resolve a canonical `td_*` ID OR a legacy `md_<hash36>` alias via `daily_todo_aliases`. */
  async resolveTodoId(idOrAlias: string, q: SqlRunner = this.db): Promise<string | null> {
    const clean = idOrAlias.trim()
    if (!clean) return null
    const direct = (await q.query<{ id: string }>(`SELECT id FROM daily_todos WHERE id = $1 LIMIT 1`, [clean])).rows[0]
    if (direct) return direct.id
    const alias = (await q.query<{ todo_id: string }>(
      `SELECT todo_id FROM daily_todo_aliases WHERE alias_id = $1 LIMIT 1`,
      [clean],
    )).rows[0]
    return alias?.todo_id ?? null
  }

  async getTodo(idOrAlias: string, q: SqlRunner = this.db): Promise<DailyTodo | null> {
    const id = await this.resolveTodoId(idOrAlias, q)
    if (!id) return null
    const row = (await q.query<DailyTodoRow>(`SELECT * FROM daily_todos WHERE id = $1 LIMIT 1`, [id])).rows[0]
    if (!row) return null
    const aliasRows = (await q.query<{ alias_id: string }>(
      `SELECT alias_id FROM daily_todo_aliases WHERE todo_id = $1 ORDER BY alias_id ASC`,
      [id],
    )).rows
    return {
      ...rowToTodo(row),
      aliases: aliasRows.map((a) => a.alias_id),
    }
  }

  async listTodos(opts: {
    state?: DailyTodoState | undefined
    done?: boolean | undefined
    projectId?: string | undefined
    dueBefore?: string | undefined
    search?: string | undefined
    includePrivate?: boolean | undefined
    includeSealed?: boolean | undefined
    excludeCancelled?: boolean | undefined
    limit?: number | undefined
  } = {}): Promise<DailyTodo[]> {
    const where: string[] = []
    const params: unknown[] = []
    const push = (v: unknown): string => {
      params.push(v)
      return `$${params.length}`
    }
    if (opts.state) where.push(`state = ${push(opts.state)}`)
    if (opts.done !== undefined) where.push(`done = ${push(opts.done)}`)
    if (opts.excludeCancelled) where.push(`state <> 'cancelled'`)
    if (opts.projectId) where.push(`project_id = ${push(opts.projectId)}`)
    if (opts.dueBefore) where.push(`due_date IS NOT NULL AND due_date <= ${push(opts.dueBefore)}`)
    if (!opts.includeSealed) where.push(`sensitivity <> 'sealed'`)
    if (opts.includePrivate === false) where.push(`sensitivity = 'public'`)
    if (opts.search?.trim()) {
      const pat = `%${opts.search.trim().toLowerCase()}%`
      const p = push(pat)
      where.push(`(lower(title) LIKE ${p} OR lower(notes) LIKE ${p} OR lower(COALESCE(project_id, '')) LIKE ${p})`)
    }
    const lim = Math.min(Math.max(1, opts.limit ?? 200), 1_000)
    const sql = `SELECT * FROM daily_todos${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY done ASC, due_date ASC NULLS LAST, updated_at DESC, id ASC
                 LIMIT ${push(lim)}`
    const rows = (await this.db.query<DailyTodoRow>(sql, params)).rows
    return rows.map(rowToTodo)
  }

  async createTodo(input: {
    id?: string | undefined
    title: string
    notes?: string | undefined
    state?: DailyTodoState | undefined
    priority?: DailyTodoPriority | null | undefined
    dueDate?: string | null | undefined
    projectId?: string | null | undefined
    parentId?: string | null | undefined
    recur?: string | null | undefined
    sensitivity?: DataSensitivity | undefined
    sourceDocPath?: string | null | undefined
    detailDocPath?: string | null | undefined
    activeSessionId?: string | null | undefined
    taskId?: string | null | undefined
    launch?: Record<string, unknown> | null | undefined
    meta?: Record<string, unknown> | undefined
    createdBy?: string | undefined
    aliases?: string[] | undefined
    actor?: 'human' | 'agent' | 'plugin' | undefined
  }): Promise<DailyTodo> {
    const title = input.title.trim()
    if (!title) throw new ProtocolError('E_VALIDATION', 'todo title is required')
    const rawState = typeof input.state === 'string' ? input.state.trim().toLowerCase() : 'todo'
    if (rawState === 'done' && input.actor && input.actor !== 'human') {
      throw new ProtocolError('E_AGENT_TODO_DONE', 'Agents cannot create already-done todos without human confirmation')
    }
    const validStates = new Set<DailyTodoState>(['todo', 'doing', 'waiting', 'blocked', 'done', 'cancelled'])
    if (!validStates.has(rawState as DailyTodoState)) {
      throw new ProtocolError('E_VALIDATION', `invalid todo state "${String(input.state)}"`)
    }
    const state = rawState as DailyTodoState
    const done = state === 'done'
    const id = input.id?.trim() || newId('td')
    const now = this.now()
    const row = (await this.db.query<DailyTodoRow>(
      `INSERT INTO daily_todos (
         id, title, notes, state, done, priority, due_date, project_id, parent_id, recur,
         sensitivity, source_doc_path, detail_doc_path, active_session_id, task_id,
         launch_json, meta_json, created_by, completed_at, created_at, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
         $11,$12,$13,$14,$15,
         $16::jsonb,$17::jsonb,$18,$19,$20,$20
       ) RETURNING *`,
      [
        id,
        title.slice(0, 500),
        (input.notes ?? '').slice(0, 8_000),
        state,
        done,
        input.priority ?? null,
        input.dueDate ?? null,
        input.projectId ?? null,
        input.parentId ?? null,
        input.recur ?? null,
        input.sensitivity ?? 'public',
        input.sourceDocPath ?? null,
        input.detailDocPath ?? null,
        input.activeSessionId ?? null,
        input.taskId ?? null,
        input.launch ? JSON.stringify(input.launch) : null,
        JSON.stringify(input.meta ?? {}),
        input.createdBy ?? (input.actor ?? 'human'),
        done ? now : null,
        now,
      ],
    )).rows[0]!

    if (input.aliases && input.aliases.length > 0) {
      for (const alias of input.aliases) {
        const cleanAlias = alias.trim()
        if (!cleanAlias || cleanAlias === id) continue
        await this.db.query(
          `INSERT INTO daily_todo_aliases (alias_id, todo_id, source_doc_path, created_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (alias_id) DO NOTHING`,
          [cleanAlias, id, input.sourceDocPath ?? null, now],
        )
      }
    }
    return rowToTodo(row)
  }

  async patchTodo(
    idOrAlias: string,
    patch: {
      title?: string | undefined
      notes?: string | undefined
      state?: DailyTodoState | undefined
      done?: boolean | undefined
      priority?: DailyTodoPriority | null | undefined
      dueDate?: string | null | undefined
      projectId?: string | null | undefined
      parentId?: string | null | undefined
      recur?: string | null | undefined
      sensitivity?: DataSensitivity | undefined
      detailDocPath?: string | null | undefined
      activeSessionId?: string | null | undefined
      taskId?: string | null | undefined
      meta?: Record<string, unknown> | undefined
    },
    opts: { actor: 'human' | 'agent' | 'plugin'; humanDecisionId?: string | undefined } = { actor: 'human' },
  ): Promise<DailyTodo> {
    const resolvedId = await this.resolveTodoId(idOrAlias)
    if (!resolvedId) {
      throw new ProtocolError('E_NOT_FOUND', `todo "${idOrAlias}" not found`, { todoId: idOrAlias })
    }
    const existing = (await this.db.query<DailyTodoRow>(`SELECT * FROM daily_todos WHERE id = $1 LIMIT 1`, [resolvedId])).rows[0]
    if (!existing) {
      throw new ProtocolError('E_NOT_FOUND', `todo "${idOrAlias}" not found`, { todoId: idOrAlias })
    }
    if (opts.actor !== 'human' && existing.sensitivity !== 'public') {
      throw new ProtocolError('E_NOT_FOUND', `todo "${idOrAlias}" not found`, { todoId: idOrAlias })
    }

    const normalizedPatchState = patch.state !== undefined ? String(patch.state).trim().toLowerCase() : undefined
    if (normalizedPatchState !== undefined) {
      const validStates = new Set<string>(['todo', 'doing', 'waiting', 'blocked', 'done', 'cancelled'])
      if (!validStates.has(normalizedPatchState)) {
        throw new ProtocolError('E_VALIDATION', `invalid todo state "${String(patch.state)}"`)
      }
    }
    const verifiedDecisionId = typeof opts.humanDecisionId === 'string' ? opts.humanDecisionId.trim() : ''
    const wantsDone = patch.done === true || normalizedPatchState === 'done'
    if (wantsDone && opts.actor !== 'human' && !verifiedDecisionId) {
      throw new ProtocolError(
        'E_AGENT_TODO_DONE',
        'Agents cannot mark a daily todo as done directly; human confirmation or verified humanDecisionId is required.',
        { todoId: resolvedId, actor: opts.actor },
      )
    }

    let nextState: DailyTodoState = (normalizedPatchState as DailyTodoState | undefined) ?? existing.state
    let nextDone: boolean = existing.done
    if (patch.done !== undefined && normalizedPatchState === undefined) {
      nextDone = patch.done
      nextState = patch.done ? 'done' : (existing.state === 'done' ? 'todo' : existing.state)
    } else if (normalizedPatchState !== undefined) {
      nextDone = normalizedPatchState === 'done'
    }

    const now = this.now()
    const completedAt = nextDone ? (existing.completed_at !== null ? Number(existing.completed_at) : now) : null
    const nextMeta = patch.meta !== undefined
      ? { ...(existing.meta_json ?? {}), ...patch.meta }
      : (existing.meta_json ?? {})

    const row = (await this.db.query<DailyTodoRow>(
      `UPDATE daily_todos
          SET title = $2,
              notes = $3,
              state = $4,
              done = $5,
              priority = $6,
              due_date = $7,
              project_id = $8,
              parent_id = $9,
              recur = $10,
              sensitivity = $11,
              detail_doc_path = $12,
              active_session_id = $13,
              task_id = $14,
              meta_json = $15::jsonb,
              completed_at = $16,
              updated_at = $17
        WHERE id = $1
        RETURNING *`,
      [
        resolvedId,
        patch.title !== undefined ? patch.title.trim().slice(0, 500) : existing.title,
        patch.notes !== undefined ? patch.notes.slice(0, 8_000) : existing.notes,
        nextState,
        nextDone,
        patch.priority !== undefined ? patch.priority : existing.priority,
        patch.dueDate !== undefined ? patch.dueDate : existing.due_date,
        patch.projectId !== undefined ? patch.projectId : existing.project_id,
        patch.parentId !== undefined ? patch.parentId : existing.parent_id,
        patch.recur !== undefined ? patch.recur : existing.recur,
        patch.sensitivity !== undefined ? patch.sensitivity : existing.sensitivity,
        patch.detailDocPath !== undefined ? patch.detailDocPath : existing.detail_doc_path,
        patch.activeSessionId !== undefined ? patch.activeSessionId : existing.active_session_id,
        patch.taskId !== undefined ? patch.taskId : existing.task_id,
        JSON.stringify(nextMeta),
        completedAt,
        now,
      ],
    )).rows[0]!
    return rowToTodo(row)
  }

  async deleteTodo(idOrAlias: string, opts: { actor?: 'human' | 'agent' | 'plugin' } = {}): Promise<boolean> {
    const resolvedId = await this.resolveTodoId(idOrAlias)
    if (!resolvedId) return false
    if (opts.actor && opts.actor !== 'human') {
      const res = await this.db.query(`DELETE FROM daily_todos WHERE id = $1 AND sensitivity = 'public'`, [resolvedId])
      return (res.rowCount ?? 0) > 0
    }
    const res = await this.db.query(`DELETE FROM daily_todos WHERE id = $1`, [resolvedId])
    return (res.rowCount ?? 0) > 0
  }

  async getEvent(idOrLegacyId: string, q: SqlRunner = this.db): Promise<DailyEvent | null> {
    const clean = idOrLegacyId.trim()
    if (!clean) return null
    const row = (await q.query<DailyEventRow>(
      `SELECT * FROM daily_events WHERE id = $1 OR legacy_event_id = $1 ORDER BY (id = $1) DESC LIMIT 1`,
      [clean],
    )).rows[0]
    return row ? rowToEvent(row) : null
  }

  async listEvents(opts: {
    from?: string | undefined
    to?: string | undefined
    projectId?: string | undefined
    search?: string | undefined
    includePrivate?: boolean | undefined
    includeSealed?: boolean | undefined
    excludeCancelled?: boolean | undefined
    limit?: number | undefined
  } = {}): Promise<DailyEvent[]> {
    const where: string[] = []
    const params: unknown[] = []
    const push = (v: unknown): string => {
      params.push(v)
      return `$${params.length}`
    }
    if (opts.from) where.push(`COALESCE(NULLIF(end_at, ''), start_at) >= ${push(opts.from)}`)
    if (opts.to) where.push(`start_at <= ${push(opts.to)}`)
    if (opts.projectId) where.push(`project_id = ${push(opts.projectId)}`)
    if (opts.excludeCancelled) where.push(`status <> 'cancelled'`)
    if (!opts.includeSealed) where.push(`sensitivity <> 'sealed'`)
    if (opts.includePrivate === false) where.push(`sensitivity = 'public'`)
    if (opts.search?.trim()) {
      const pat = `%${opts.search.trim().toLowerCase()}%`
      const p = push(pat)
      where.push(`(lower(title) LIKE ${p} OR lower(COALESCE(location, '')) LIKE ${p} OR lower(COALESCE(project_id, '')) LIKE ${p})`)
    }
    const lim = Math.min(Math.max(1, opts.limit ?? 200), 1_000)
    const sql = `SELECT * FROM daily_events${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY start_at ASC, id ASC
                 LIMIT ${push(lim)}`
    const rows = (await this.db.query<DailyEventRow>(sql, params)).rows
    return rows.map(rowToEvent)
  }

  async createEvent(input: {
    id?: string | undefined
    title: string
    startAt: string
    endAt?: string | null | undefined
    allDay?: boolean | undefined
    timezone?: string | null | undefined
    location?: string | null | undefined
    attendees?: string[] | undefined
    projectId?: string | null | undefined
    remindMinutes?: number | null | undefined
    status?: DailyEventStatus | undefined
    sensitivity?: DataSensitivity | undefined
    sourceDocPath?: string | null | undefined
    legacyEventId?: string | null | undefined
    meta?: Record<string, unknown> | undefined
  }): Promise<DailyEvent> {
    const title = input.title.trim()
    if (!title) throw new ProtocolError('E_VALIDATION', 'event title is required')
    const startAt = input.startAt.trim()
    if (!startAt) throw new ProtocolError('E_VALIDATION', 'event startAt is required')
    const id = input.id?.trim() || newId('ev')
    const now = this.now()
    const row = (await this.db.query<DailyEventRow>(
      `INSERT INTO daily_events (
         id, title, start_at, end_at, all_day, timezone, location, attendees_json,
         project_id, remind_minutes, status, sensitivity, source_doc_path, legacy_event_id,
         meta_json, created_at, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8::jsonb,
         $9,$10,$11,$12,$13,$14,
         $15::jsonb,$16,$16
       ) RETURNING *`,
      [
        id,
        title.slice(0, 500),
        startAt.slice(0, 64),
        input.endAt ?? null,
        input.allDay === true,
        input.timezone ?? null,
        input.location ?? null,
        JSON.stringify(input.attendees ?? []),
        input.projectId ?? null,
        input.remindMinutes ?? null,
        input.status ?? 'confirmed',
        input.sensitivity ?? 'public',
        input.sourceDocPath ?? null,
        input.legacyEventId ?? null,
        JSON.stringify(input.meta ?? {}),
        now,
      ],
    )).rows[0]!
    return rowToEvent(row)
  }

  async patchEvent(
    id: string,
    patch: {
      title?: string | undefined
      startAt?: string | undefined
      endAt?: string | null | undefined
      allDay?: boolean | undefined
      timezone?: string | null | undefined
      location?: string | null | undefined
      attendees?: string[] | undefined
      projectId?: string | null | undefined
      remindMinutes?: number | null | undefined
      status?: DailyEventStatus | undefined
      sensitivity?: DataSensitivity | undefined
      meta?: Record<string, unknown> | undefined
    },
    opts: { actor?: 'human' | 'agent' | 'plugin' } = {},
  ): Promise<DailyEvent> {
    const existing = (await this.db.query<DailyEventRow>(`SELECT * FROM daily_events WHERE id = $1 LIMIT 1`, [id])).rows[0]
    if (!existing) throw new ProtocolError('E_NOT_FOUND', `event "${id}" not found`, { eventId: id })
    if (opts.actor && opts.actor !== 'human' && existing.sensitivity !== 'public') {
      throw new ProtocolError('E_NOT_FOUND', `event "${id}" not found`, { eventId: id })
    }
    const now = this.now()
    const nextMeta = patch.meta !== undefined
      ? { ...(existing.meta_json ?? {}), ...patch.meta }
      : (existing.meta_json ?? {})
    const row = (await this.db.query<DailyEventRow>(
      `UPDATE daily_events
          SET title = $2,
              start_at = $3,
              end_at = $4,
              all_day = $5,
              timezone = $6,
              location = $7,
              attendees_json = $8::jsonb,
              project_id = $9,
              remind_minutes = $10,
              status = $11,
              sensitivity = $12,
              meta_json = $13::jsonb,
              updated_at = $14
        WHERE id = $1
        RETURNING *`,
      [
        id,
        patch.title !== undefined ? patch.title.trim().slice(0, 500) : existing.title,
        patch.startAt !== undefined ? patch.startAt.trim().slice(0, 64) : existing.start_at,
        patch.endAt !== undefined ? patch.endAt : existing.end_at,
        patch.allDay !== undefined ? patch.allDay : existing.all_day,
        patch.timezone !== undefined ? patch.timezone : existing.timezone,
        patch.location !== undefined ? patch.location : existing.location,
        JSON.stringify(patch.attendees !== undefined ? patch.attendees : (Array.isArray(existing.attendees_json) ? existing.attendees_json : [])),
        patch.projectId !== undefined ? patch.projectId : existing.project_id,
        patch.remindMinutes !== undefined ? patch.remindMinutes : existing.remind_minutes,
        patch.status !== undefined ? patch.status : existing.status,
        patch.sensitivity !== undefined ? patch.sensitivity : existing.sensitivity,
        JSON.stringify(nextMeta),
        now,
      ],
    )).rows[0]!
    return rowToEvent(row)
  }

  async deleteEvent(id: string, opts: { actor?: 'human' | 'agent' | 'plugin' } = {}): Promise<boolean> {
    if (opts.actor && opts.actor !== 'human') {
      const res = await this.db.query(`DELETE FROM daily_events WHERE id = $1 AND sensitivity = 'public'`, [id])
      return (res.rowCount ?? 0) > 0
    }
    const res = await this.db.query(`DELETE FROM daily_events WHERE id = $1`, [id])
    return (res.rowCount ?? 0) > 0
  }

  async upsertOAuthToken(input: {
    provider: string
    accountId: string
    config: Record<string, unknown>
    secret: Record<string, unknown>
    expiresAt?: number | null | undefined
  }, q: SqlRunner = this.db): Promise<DailyOAuthTokenRecord> {
    if (!this.vault) throw new ProtocolError('E_INTERNAL', 'SecretVault is not configured on DailyService')
    const now = this.now()
    const secretEnc = this.vault.encryptJson(input.secret)
    const id = newId('dot')
    const row = (await q.query<{
      id: string; provider: string; account_id: string | null; config_json: Record<string, unknown>; secret_enc: string; expires_at: string | number | null; created_at: string | number; updated_at: string | number
    }>(
      `INSERT INTO daily_oauth_tokens (id, provider, account_id, config_json, secret_enc, expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $7)
       ON CONFLICT (provider, account_id) WHERE account_id IS NOT NULL DO UPDATE SET
         config_json = EXCLUDED.config_json,
         secret_enc = EXCLUDED.secret_enc,
         expires_at = EXCLUDED.expires_at,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [id, input.provider, input.accountId, JSON.stringify(input.config), secretEnc, input.expiresAt ?? null, now],
    )).rows[0]!
    return {
      id: row.id,
      provider: row.provider,
      accountId: row.account_id,
      config: row.config_json ?? {},
      secretEnc: row.secret_enc,
      expiresAt: row.expires_at !== null ? Number(row.expires_at) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  async getOAuthToken(provider: string, accountId: string): Promise<DailyOAuthTokenRecord | null> {
    const row = (await this.db.query<{
      id: string; provider: string; account_id: string | null; config_json: Record<string, unknown>; secret_enc: string; expires_at: string | number | null; created_at: string | number; updated_at: string | number
    }>(
      `SELECT * FROM daily_oauth_tokens WHERE provider = $1 AND account_id = $2 LIMIT 1`,
      [provider, accountId],
    )).rows[0]
    if (!row) return null
    return {
      id: row.id,
      provider: row.provider,
      accountId: row.account_id,
      config: row.config_json ?? {},
      secretEnc: row.secret_enc,
      expiresAt: row.expires_at !== null ? Number(row.expires_at) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  /**
   * Structured JSON summary for Web, Desktop Tray, and iOS/Android native widgets
   * (replaces the retired ~1,208-line mobile Swift/Java Markdown parsers!).
   */
  async getStructuredSummary(opts: {
    includePrivate?: boolean | undefined
    limit?: number | undefined
    todayYmd?: string | undefined
  } = {}): Promise<DailyStructuredSummary> {
    const now = this.now()
    const todayYmd = opts.todayYmd ?? formatUtcYmd(now)
    const lim = Math.min(Math.max(1, opts.limit ?? 40), 200)
    const [todos, events] = await Promise.all([
      this.listTodos({
        done: false,
        excludeCancelled: true,
        includePrivate: opts.includePrivate === true,
        includeSealed: false,
        limit: lim,
      }),
      this.listEvents({
        from: todayYmd,
        excludeCancelled: true,
        includePrivate: opts.includePrivate === true,
        includeSealed: false,
        limit: lim,
      }),
    ])
    const activeTodos = todos.filter((t) => t.state !== 'done' && t.state !== 'cancelled')
    const activeEvents = events.filter((e) => e.status !== 'cancelled')
    const overdueTodos = activeTodos.filter((t) => Boolean(t.dueDate && t.dueDate < todayYmd)).length
    const dueTodayTodos = activeTodos.filter((t) => t.dueDate === todayYmd).length
    const todayEvents = activeEvents.filter((e) => e.startAt.slice(0, 10) === todayYmd).length
    return {
      schemaVersion: 'daily-summary/1',
      generatedAt: now,
      todayYmd,
      todos: activeTodos.map((t) => ({
        id: t.id,
        title: t.title,
        state: t.state,
        done: t.done,
        ...(t.priority ? { priority: t.priority } : {}),
        ...(t.dueDate ? { dueDate: t.dueDate } : {}),
        ...(t.projectId ? { projectId: t.projectId } : {}),
        sensitivity: t.sensitivity,
        deepLink: `#/today?todo=${encodeURIComponent(t.id)}`,
      })),
      events: activeEvents.map((e) => ({
        id: e.id,
        title: e.title,
        startAt: e.startAt,
        ...(e.endAt ? { endAt: e.endAt } : {}),
        allDay: e.allDay,
        ...(e.location ? { location: e.location } : {}),
        ...(e.projectId ? { projectId: e.projectId } : {}),
        status: e.status,
        sensitivity: e.sensitivity,
        deepLink: `#/calendar?event=${encodeURIComponent(e.id)}`,
      })),
      counts: {
        openTodos: activeTodos.length,
        overdueTodos,
        dueTodayTodos,
        todayEvents,
      },
    }
  }
}
