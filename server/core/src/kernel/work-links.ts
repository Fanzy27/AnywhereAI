/**
 * Kernel Work Links service (`work_links` table).
 *
 * Provides a domain-agnostic association layer linking kernel work units (`session`, `task`,
 * `dispatch_receipt`) to plugin/domain entities (e.g. `daily.todo`, `inbox.acceptance`) and
 * recording `unlocked_by_human_at` timestamps so `Hub.assertNotHumanStopped()` never queries
 * plugin tables such as `acceptances`.
 */
import type { Db, SqlRunner } from '../db/pool.ts'
import { newId } from '../util/ids.ts'

export interface WorkLinkRow {
  id: string
  session_id: string | null
  task_id: string | null
  dispatch_receipt_id: string | null
  entity_kind: string
  entity_id: string
  entity_meta: Record<string, unknown>
  unlocked_by_human_at: number | null
  created_at: number
  updated_at: number
}

export interface WorkLink {
  id: string
  sessionId: string | null
  taskId: string | null
  dispatchReceiptId: string | null
  entityKind: string
  entityId: string
  entityMeta: Record<string, unknown>
  unlockedByHumanAt: number | null
  createdAt: number
  updatedAt: number
}

export interface UpsertWorkLinkInput {
  sessionId?: string | null | undefined
  taskId?: string | null | undefined
  dispatchReceiptId?: string | null | undefined
  entityKind: string
  entityId: string
  entityMeta?: Record<string, unknown> | undefined
  unlockedByHumanAt?: number | null | undefined
  now?: number | undefined
}

function rowToLink(r: WorkLinkRow): WorkLink {
  return {
    id: r.id,
    sessionId: r.session_id,
    taskId: r.task_id,
    dispatchReceiptId: r.dispatch_receipt_id,
    entityKind: r.entity_kind,
    entityId: r.entity_id,
    entityMeta: r.entity_meta && typeof r.entity_meta === 'object' ? r.entity_meta : {},
    unlockedByHumanAt: r.unlocked_by_human_at !== null && r.unlocked_by_human_at !== undefined ? Number(r.unlocked_by_human_at) : null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  }
}

export async function upsertWorkLink(q: SqlRunner, input: UpsertWorkLinkInput): Promise<WorkLink> {
  const now = input.now ?? Date.now()
  const id = newId('wl')
  const sessionId = input.sessionId?.trim() || null
  const taskId = input.taskId?.trim() || null
  const dispatchReceiptId = input.dispatchReceiptId?.trim() || null
  const entityKind = input.entityKind.trim()
  const entityId = input.entityId.trim()
  const metaJson = JSON.stringify(input.entityMeta ?? {})
  const unlockAt = input.unlockedByHumanAt ?? null

  const res = await q.query<WorkLinkRow>(
    `INSERT INTO work_links (
       id, session_id, task_id, dispatch_receipt_id,
       entity_kind, entity_id, entity_meta, unlocked_by_human_at,
       created_at, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $9)
     ON CONFLICT (entity_kind, entity_id, COALESCE(session_id, ''), COALESCE(task_id, ''), COALESCE(dispatch_receipt_id, ''))
     DO UPDATE SET
       entity_meta = work_links.entity_meta || EXCLUDED.entity_meta,
       unlocked_by_human_at = CASE
         WHEN EXCLUDED.unlocked_by_human_at IS NULL THEN work_links.unlocked_by_human_at
         WHEN work_links.unlocked_by_human_at IS NULL THEN EXCLUDED.unlocked_by_human_at
         ELSE GREATEST(work_links.unlocked_by_human_at, EXCLUDED.unlocked_by_human_at)
       END,
       updated_at = EXCLUDED.updated_at
     RETURNING *`,
    [id, sessionId, taskId, dispatchReceiptId, entityKind, entityId, metaJson, unlockAt, now],
  )
  return rowToLink(res.rows[0]!)
}

/**
 * Record an explicit human unlock timestamp for one or more domain entities (e.g. a user replying to
 * or retrying an acceptance card linked to `daily.todo` IDs). Updates all existing `work_links` rows
 * for those entities AND ensures at least one anchor row carries `unlocked_by_human_at`.
 */
export async function markWorkLinksHumanUnlocked(
  q: SqlRunner,
  opts: {
    entityKind: string
    entityIds: readonly string[]
    sessionId?: string | null | undefined
    taskId?: string | null | undefined
    unlockedAt?: number | undefined
    entityMeta?: Record<string, unknown> | undefined
  },
): Promise<number> {
  const cleanIds = [...new Set(opts.entityIds.map((x) => x.trim()).filter(Boolean))]
  if (cleanIds.length === 0) return 0
  const unlockedAt = opts.unlockedAt ?? Date.now()
  const entityKind = opts.entityKind.trim()

  const updated = await q.query(
    `UPDATE work_links
        SET unlocked_by_human_at = GREATEST(COALESCE(unlocked_by_human_at, 0), $3::bigint),
            updated_at = $3::bigint
      WHERE entity_kind = $1
        AND entity_id = ANY($2::text[])`,
    [entityKind, cleanIds, unlockedAt],
  )

  // Always ensure a canonical anchor row exists for each entity so unlocks work even when no prior link row existed.
  for (const entityId of cleanIds) {
    await upsertWorkLink(q, {
      entityKind,
      entityId,
      sessionId: opts.sessionId ?? null,
      taskId: opts.taskId ?? null,
      unlockedByHumanAt: unlockedAt,
      entityMeta: opts.entityMeta,
      now: unlockedAt,
    })
  }
  return Math.max(updated.rowCount ?? 0, cleanIds.length)
}

export async function latestWorkLinkHumanUnlockAt(
  q: SqlRunner,
  entityKind: string,
  entityId: string,
): Promise<number | null> {
  const row = (await q.query<{ unlocked_at: number | null }>(
    `SELECT MAX(unlocked_by_human_at) AS unlocked_at
       FROM work_links
      WHERE entity_kind = $1 AND entity_id = $2 AND unlocked_by_human_at IS NOT NULL`,
    [entityKind.trim(), entityId.trim()],
  )).rows[0]
  return row?.unlocked_at !== null && row?.unlocked_at !== undefined ? Number(row.unlocked_at) : null
}

export async function findWorkLinksByEntity(
  q: SqlRunner,
  entityKind: string,
  entityIds: readonly string[],
): Promise<WorkLink[]> {
  const clean = [...new Set(entityIds.map((x) => x.trim()).filter(Boolean))]
  if (clean.length === 0) return []
  const res = await q.query<WorkLinkRow>(
    `SELECT * FROM work_links
      WHERE entity_kind = $1 AND entity_id = ANY($2::text[])
      ORDER BY updated_at DESC`,
    [entityKind.trim(), clean],
  )
  return res.rows.map(rowToLink)
}

export async function findWorkLinksByWorkUnit(
  q: SqlRunner,
  opts: { sessionId?: string | null | undefined; taskId?: string | null | undefined },
): Promise<WorkLink[]> {
  const clauses: string[] = []
  const params: unknown[] = []
  if (opts.sessionId) {
    params.push(opts.sessionId)
    clauses.push(`session_id = $${String(params.length)}`)
  }
  if (opts.taskId) {
    params.push(opts.taskId)
    clauses.push(`task_id = $${String(params.length)}`)
  }
  if (clauses.length === 0) return []
  const res = await q.query<WorkLinkRow>(
    `SELECT * FROM work_links WHERE ${clauses.join(' OR ')} ORDER BY updated_at DESC`,
    params,
  )
  return res.rows.map(rowToLink)
}

export class WorkLinkService {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  upsert(input: UpsertWorkLinkInput, q: SqlRunner = this.db): Promise<WorkLink> {
    return upsertWorkLink(q, { ...input, now: input.now ?? this.now() })
  }

  markHumanUnlocked(
    opts: {
      entityKind: string
      entityIds: readonly string[]
      sessionId?: string | null | undefined
      taskId?: string | null | undefined
      unlockedAt?: number | undefined
      entityMeta?: Record<string, unknown> | undefined
    },
    q: SqlRunner = this.db,
  ): Promise<number> {
    return markWorkLinksHumanUnlocked(q, { ...opts, unlockedAt: opts.unlockedAt ?? this.now() })
  }

  latestHumanUnlockAt(entityKind: string, entityId: string, q: SqlRunner = this.db): Promise<number | null> {
    return latestWorkLinkHumanUnlockAt(q, entityKind, entityId)
  }

  findByEntity(entityKind: string, entityIds: readonly string[], q: SqlRunner = this.db): Promise<WorkLink[]> {
    return findWorkLinksByEntity(q, entityKind, entityIds)
  }

  findByWorkUnit(opts: { sessionId?: string | null | undefined; taskId?: string | null | undefined }, q: SqlRunner = this.db): Promise<WorkLink[]> {
    return findWorkLinksByWorkUnit(q, opts)
  }
}
