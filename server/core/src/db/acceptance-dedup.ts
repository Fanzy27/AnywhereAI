/**
 * Safe dry-run inspection & merge utility for duplicate pending acceptance cards (v4 A2).
 *
 * Before creating or repairing unique constraints on pending acceptance cards per ticket/todo/session,
 * operators and migration scripts can run `inspectDuplicatePendingAcceptances(db)` for a read-only
 * report and `mergeDuplicatePendingAcceptances(db, { dryRun })` to safely consolidate duplicates
 * without losing deliverables, linked todos, or reply history.
 */
import type { Db } from './pool.ts'

export interface DuplicateCardSummary {
  id: string
  title: string | null
  taskId: string | null
  sessionId: string | null
  ownerAgentId: string | null
  turnState: string | null
  createdAt: number
  updatedAt: number
}

export interface DuplicatePendingGroup {
  scope: 'task' | 'todo' | 'session'
  key: string
  winnerId: string
  duplicateIds: string[]
  cards: DuplicateCardSummary[]
}

export interface DuplicatePendingReport {
  totalGroups: number
  totalDuplicateCards: number
  groups: DuplicatePendingGroup[]
}

export interface MergeDuplicateResult {
  dryRun: boolean
  report: DuplicatePendingReport
  mergedGroups: number
  closedCardIds: string[]
}

interface PendingCardRow {
  id: string
  title: string | null
  task_id: string | null
  session_id: string | null
  owner_agent_id: string | null
  turn_state: string | null
  docs: unknown
  files: unknown
  links: unknown
  images: unknown
  linked_todos: unknown
  replies: unknown
  created_at: number
  updated_at: number | null
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

function mergeJsonList(base: unknown, extra: unknown, keyFn: (item: unknown) => string | null): unknown[] {
  const out: unknown[] = []
  const seen = new Set<string>()
  for (const item of [...asArray(base), ...asArray(extra)]) {
    const k = keyFn(item)
    if (!k || seen.has(k)) continue
    seen.add(k)
    out.push(item)
  }
  return out
}

function toSummary(r: PendingCardRow): DuplicateCardSummary {
  return {
    id: r.id,
    title: r.title,
    taskId: r.task_id,
    sessionId: r.session_id,
    ownerAgentId: r.owner_agent_id,
    turnState: r.turn_state,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at ?? r.created_at),
  }
}

/** Read-only report of any pending acceptance cards sharing the same task_id, linked todoId, or session_id. */
export async function inspectDuplicatePendingAcceptances(db: Db): Promise<DuplicatePendingReport> {
  const rows = (await db.query<PendingCardRow>(
    `SELECT id, title, task_id, session_id, owner_agent_id, turn_state,
            docs, files, links, images, linked_todos, replies, created_at, updated_at
       FROM acceptances
      WHERE status = 'pending' AND COALESCE(card_kind, 'acceptance') = 'acceptance'
      ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC, id DESC`,
  )).rows

  const groups: DuplicatePendingGroup[] = []
  const claimed = new Set<string>()

  const collectBy = (scope: 'task' | 'todo' | 'session', map: Map<string, PendingCardRow[]>) => {
    for (const [key, list] of map) {
      const active = list.filter((c) => !claimed.has(c.id))
      if (active.length < 2) continue
      const winner = active[0]!
      const dups = active.slice(1)
      for (const d of dups) claimed.add(d.id)
      groups.push({
        scope,
        key,
        winnerId: winner.id,
        duplicateIds: dups.map((d) => d.id),
        cards: active.map(toSummary),
      })
    }
  }

  const byTask = new Map<string, PendingCardRow[]>()
  const byTodo = new Map<string, PendingCardRow[]>()
  const bySession = new Map<string, PendingCardRow[]>()

  for (const r of rows) {
    if (r.task_id) {
      const arr = byTask.get(r.task_id) ?? []
      arr.push(r)
      byTask.set(r.task_id, arr)
    }
    const todos = asArray(r.linked_todos)
    for (const t of todos) {
      if (t && typeof t === 'object' && typeof (t as { todoId?: unknown }).todoId === 'string') {
        const tid = ((t as { todoId: string }).todoId).trim()
        if (!tid) continue
        const arr = byTodo.get(tid) ?? []
        arr.push(r)
        byTodo.set(tid, arr)
      }
    }
    if (r.session_id && todos.length === 0) {
      const arr = bySession.get(r.session_id) ?? []
      arr.push(r)
      bySession.set(r.session_id, arr)
    }
  }

  collectBy('task', byTask)
  collectBy('todo', byTodo)
  collectBy('session', bySession)

  return {
    totalGroups: groups.length,
    totalDuplicateCards: groups.reduce((acc, g) => acc + g.duplicateIds.length, 0),
    groups,
  }
}

/**
 * Safely merge duplicate pending acceptance cards into the newest winner card per group.
 * Defaults to `dryRun: true` so callers explicitly opt in to mutating rows.
 */
export async function mergeDuplicatePendingAcceptances(
  db: Db,
  opts: { dryRun?: boolean | undefined; now?: number | undefined } = {},
): Promise<MergeDuplicateResult> {
  const dryRun = opts.dryRun !== false
  const report = await inspectDuplicatePendingAcceptances(db)
  if (dryRun || report.totalDuplicateCards === 0) {
    return { dryRun, report, mergedGroups: 0, closedCardIds: [] }
  }

  const now = opts.now ?? Date.now()
  const closedCardIds: string[] = []
  let mergedGroups = 0

  await db.tx(async (tx) => {
    for (const group of report.groups) {
      const winner = (await tx.query<PendingCardRow>(`SELECT * FROM acceptances WHERE id = $1 FOR UPDATE`, [group.winnerId])).rows[0]
      if (!winner || winner.id !== group.winnerId) continue
      let docs = winner.docs
      let files = winner.files
      let links = winner.links
      let images = winner.images
      let todos = winner.linked_todos
      let replies = winner.replies
      let taskId = winner.task_id
      let sessionId = winner.session_id

      for (const dupId of group.duplicateIds) {
        const dup = (await tx.query<PendingCardRow>(`SELECT * FROM acceptances WHERE id = $1 AND status = 'pending' FOR UPDATE`, [dupId])).rows[0]
        if (!dup) continue
        docs = mergeJsonList(docs, dup.docs, (x) => (x && typeof x === 'object' && typeof (x as { path?: unknown }).path === 'string' ? (x as { path: string }).path : null))
        files = mergeJsonList(files, dup.files, (x) => {
          if (!x || typeof x !== 'object') return null
          const o = x as { deviceId?: unknown; path?: unknown; attachmentId?: unknown }
          if (typeof o.deviceId === 'string' && typeof o.path === 'string') return `dev:${o.deviceId}:${o.path}`
          if (typeof o.attachmentId === 'string') return `att:${o.attachmentId}`
          if (typeof o.path === 'string') return `path:${o.path}`
          return null
        })
        links = mergeJsonList(links, dup.links, (x) => (x && typeof x === 'object' && typeof (x as { url?: unknown }).url === 'string' ? (x as { url: string }).url : null))
        images = mergeJsonList(images, dup.images, (x) => {
          if (!x || typeof x !== 'object') return null
          const o = x as { deviceId?: unknown; path?: unknown; attachmentId?: unknown; url?: unknown }
          if (typeof o.deviceId === 'string' && typeof o.path === 'string') return `dev:${o.deviceId}:${o.path}`
          if (typeof o.attachmentId === 'string') return `att:${o.attachmentId}`
          if (typeof o.url === 'string') return `url:${o.url}`
          return null
        })
        todos = mergeJsonList(todos, dup.linked_todos, (x) => {
          if (!x || typeof x !== 'object') return null
          const o = x as { docPath?: unknown; todoId?: unknown }
          return typeof o.docPath === 'string' && typeof o.todoId === 'string' ? `${o.docPath}#${o.todoId}` : null
        })
        replies = mergeJsonList(replies, dup.replies, (x) => (x && typeof x === 'object' && typeof (x as { id?: unknown }).id === 'string' ? (x as { id: string }).id : null))
        taskId = taskId ?? dup.task_id
        sessionId = sessionId ?? dup.session_id

        await tx.query(
          `UPDATE acceptances
              SET status = 'rejected',
                  reason = COALESCE(NULLIF(reason, ''), $2),
                  decided_by = COALESCE(decided_by, 'system'),
                  decided_at = COALESCE(decided_at, $3),
                  updated_at = $3
            WHERE id = $1 AND status = 'pending'`,
          [dup.id, `merged_into:${winner.id}`, now],
        )
        closedCardIds.push(dup.id)
      }

      await tx.query(
        `UPDATE acceptances
            SET task_id = COALESCE(task_id, $2),
                session_id = COALESCE(session_id, $3),
                docs = $4::jsonb,
                files = $5::jsonb,
                links = $6::jsonb,
                images = $7::jsonb,
                linked_todos = $8::jsonb,
                replies = $9::jsonb,
                updated_at = $10
          WHERE id = $1`,
        [
          winner.id,
          taskId,
          sessionId,
          JSON.stringify(docs),
          JSON.stringify(files),
          JSON.stringify(links),
          JSON.stringify(images),
          JSON.stringify(todos),
          JSON.stringify(replies),
          now,
        ],
      )

      if (taskId) {
        await tx.query(
          `INSERT INTO acceptance_tickets (acceptance_id, ticket_id, is_pending, created_at)
           SELECT $1, id, true, $3 FROM tasks WHERE id = $2
           ON CONFLICT (acceptance_id, ticket_id) DO UPDATE SET is_pending = true`,
          [winner.id, taskId, now],
        )
      }
      mergedGroups++
    }
  })

  return { dryRun: false, report, mergedGroups, closedCardIds }
}
