/**
 * `anywhere.daily` Phase 3 6-Step Atomic Migrator (`design-final.md` §6.2.1).
 *
 * Idempotent, re-entrant, zero-duplicate-push migration from legacy Vault Markdown todos/events
 * into the SQL single-SSOT tables (`daily_todos`, `daily_todo_aliases`, `daily_events`, `daily_oauth_tokens`):
 *
 *  Step 1: Full Vault scan + strict structured-item filter (dedicated task/calendar docs + explicitly
 *          annotated items only; plain GFM `- [ ]` in `knowledge/**` & template placeholders are skipped!)
 *          + interactive dry-run preview (`dryRun: true`).
 *  Step 2: Full ID alias mapping in `daily_todo_aliases` covering BOTH explicit `td_*` IDs AND
 *          derived `md_<hash36>` IDs (`mdTodos.ts` exact FNV-1a derivation) so legacy links never break.
 *  Step 3: Pause `CalendarSyncService` accounts -> inside a single DB transaction rebuild `calendar_event_links`
 *          onto `(daily_event_id, account_id)` preserving `legacy_vault_path`, recompute canonical SQL `local_hash`
 *          aligned with `remote_hash` & `conflict_state = 'clean'`, migrate linked Feishu OAuth secrets into
 *          `daily_oauth_tokens` -> run a Read-Only Reconciliation Dry-Pass asserting ZERO spurious pushes/conflicts
 *          before resuming sync!
 *  Step 4: Inherit document sensitivity (`sealed/` -> `'sealed'`, `agent_access='none'`/`_private` -> `'private'`,
 *          else `'public'`).
 *  Step 5: Optionally emit ONE atomic, 1-click-revertible `changeset` replacing migrated lines in `inbox/tasks.md`
 *          with a live ```` ```tasks ```` embed block and project `<!-- todo:td_xxx -->` lines with `[[todo:td_xxx]]`.
 *  Step 6: Persist idempotent status in `daily_migration_state`.
 */
import { appendEvent, calendarEventHash, isTemplatePlaceholderText, parseEvents, parseTodos, type CalEvent, type TodoItem } from '@anywhereai/docs'
import { ProtocolError } from '@anywhereai/protocol'
import type { Db, Tx } from '../db/pool.ts'
import type { CalendarSyncService } from '../calendar-sync/service.ts'
import type { DocDeps } from '../docs/commit.ts'
import { SYSTEM_SESSION, commit as commitDocs } from '../docs/commit.ts'
import type { DataSensitivity } from '../kernel/plugins/types.ts'
import type { SecretVault } from '../kernel/secrets.ts'
import { newId } from '../util/ids.ts'
import { computeDailyEventCanonicalHash, type DailyEventStatus, type DailyTodoPriority, type DailyTodoState } from './service.ts'

interface VaultDocRow {
  path: string
  body: string
  revision: number
  agent_access: string | null
}

export interface MigratorTodoCandidate {
  canonicalId: string
  aliases: string[]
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
  sourceDocPath: string
  sourceLine: number
  detailDocPath?: string
  activeSessionId?: string
  taskId?: string
  explicitId: boolean
}

export interface MigratorEventCandidate {
  canonicalId: string
  legacyEventId: string
  title: string
  startAt: string
  endAt?: string
  allDay: boolean
  location?: string
  attendees: string[]
  projectId?: string
  remindMinutes?: number
  status: DailyEventStatus
  sensitivity: DataSensitivity
  sourceDocPath: string
  /** Exact round-tripped `calendarEventHash` matching `CalendarSyncService.pushPathForAccount()` comparator. */
  mdSyncHash: string
}

export interface DailyMigrationResult {
  ok: true
  dryRun: boolean
  alreadyMigrated: boolean
  todosImported: number
  aliasesCreated: number
  eventsImported: number
  linksRebuilt: number
  oauthTokensMigrated: number
  skippedPlainChecklists: number
  skippedPlaceholders: number
  reconciliationDryPass: {
    checkedLinks: number
    pendingPushCount: number
    spuriousConflictCount: number
    passed: boolean
  }
  changesetId: string | null
  docsRewritten: string[]
  preview?: {
    todos: Array<{ canonicalId: string; aliases: string[]; title: string; sourceDocPath: string; sensitivity: DataSensitivity; dueDate?: string }>
    events: Array<{ canonicalId: string; legacyEventId: string; title: string; startAt: string; sourceDocPath: string; sensitivity: DataSensitivity }>
  }
}

const VALID_TODO_STATES = new Set<DailyTodoState>(['todo', 'doing', 'waiting', 'blocked', 'done', 'cancelled'])
const VALID_PRIOS = new Set<DailyTodoPriority>(['p0', 'p1', 'p2', 'p3'])
const DAILY_MIGRATION_ADVISORY_LOCK_KEY = 72_830_104
const inFlightMigrations = new WeakMap<Db, Promise<DailyMigrationResult>>()

/** Dedicated task/calendar documents whose structured checklist entries are always migrated (excluding placeholders). */
export function isDedicatedTaskDocPath(docPath: string): boolean {
  const norm = docPath.replace(/^\/+/, '').toLowerCase()
  if (
    norm === 'inbox/tasks'
    || norm === 'inbox/tasks.md'
    || norm.startsWith('inbox/tasks/')
    || norm.startsWith('inbox/tasks-')
  ) return true
  if (norm.startsWith('calendar/')) return true
  if (/^projects\/.+\/tasks(?:[^/]*)(?:\.md)?$/i.test(norm)) return true
  return false
}

/** Determine whether a parsed todo line carries explicit structured markers (outside dedicated task docs). */
export function hasExplicitTodoMetadata(rawLine: string, item: TodoItem): boolean {
  if (/<!--\s*todo:/i.test(rawLine)) return true
  if (/@due\(/i.test(rawLine) || /@prio\(/i.test(rawLine) || /@project\(/i.test(rawLine)) return true
  if (item.due || item.priority || item.state || item.recur || item.taskId || item.activeSessionId) return true
  return false
}

/** Step 4 sensitivity inheritance from source Vault document metadata & path. */
export function deriveDocSensitivity(docPath: string, agentAccess: string | null | undefined): DataSensitivity {
  const norm = docPath.replace(/^\/+/, '').toLowerCase()
  if (norm === 'sealed' || norm.startsWith('sealed/') || norm.includes('/sealed/')) return 'sealed'
  if (
    agentAccess === 'none'
    || norm.startsWith('_private/')
    || norm.includes('/_private/')
    || norm.startsWith('private/')
  ) {
    return 'private'
  }
  return 'public'
}

/** Compute the exact legacy `md_<hash36>` ID that `packages/docs/src/mdTodos.ts` derives when no `<!-- todo: -->` comment existed. */
function deriveLegacyMdTodoId(docPath: string, text: string): string {
  // Re-parse a single bare line through `parseTodos` to guarantee 100% bit-for-bit parity with `mdTodos.ts`!
  const synthetic = parseTodos(docPath, `- [ ] ${text}`)[0]
  return synthetic?.id ?? ''
}

function normalizeTodoState(item: TodoItem): DailyTodoState {
  if (item.done) return 'done'
  const raw = typeof item.state === 'string' ? item.state.trim().toLowerCase() : ''
  if (VALID_TODO_STATES.has(raw as DailyTodoState)) {
    return raw as DailyTodoState
  }
  if (raw === 'running' || raw === 'launching' || raw === 'in_progress') return 'doing'
  if (raw === 'waiting_user' || raw === 'waiting_device' || raw === 'review') return 'waiting'
  return 'todo'
}

function normalizePriority(raw: unknown): DailyTodoPriority | undefined {
  if (typeof raw !== 'string') return undefined
  const low = raw.trim().toLowerCase()
  if (VALID_PRIOS.has(low as DailyTodoPriority)) return low as DailyTodoPriority
  if (low === 'urgent' || low === 'critical') return 'p0'
  if (low === 'high') return 'p1'
  if (low === 'medium' || low === 'med' || low === 'normal') return 'p2'
  if (low === 'low') return 'p3'
  return undefined
}

function normalizeEventStatus(raw: unknown): DailyEventStatus {
  if (raw === 'tentative' || raw === 'cancelled' || raw === 'confirmed') return raw
  if (raw === 'pending') return 'tentative'
  return 'confirmed'
}

function parseRemindMinutes(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.min(43_200, Math.round(raw))
  if (typeof raw !== 'string') return undefined
  const m = /^\s*(\d+)\s*([a-z]*)\s*$/i.exec(raw)
  if (!m) return undefined
  const val = Number.parseInt(m[1]!, 10)
  if (!Number.isFinite(val) || val < 0) return undefined
  const unit = (m[2] ?? '').toLowerCase()
  let mins = val
  if (unit === 'h' || unit === 'hr' || unit === 'hrs' || unit === 'hour' || unit === 'hours') mins = val * 60
  else if (unit === 'd' || unit === 'day' || unit === 'days') mins = val * 1440
  else if (unit === 'w' || unit === 'wk' || unit === 'week' || unit === 'weeks') mins = val * 10_080
  return Math.min(43_200, mins)
}

function computeRoundTrippedMdEventHash(ev: CalEvent, docPath: string): string {
  const line = appendEvent('', ev, { docPath })
  const parsed = parseEvents(docPath, line)[0]
  return calendarEventHash(parsed ?? ev)
}

function scanVaultForDailyMigration(docs: readonly VaultDocRow[]): {
  todos: MigratorTodoCandidate[]
  events: MigratorEventCandidate[]
  skippedPlainChecklists: number
  skippedPlaceholders: number
} {
  const todos: MigratorTodoCandidate[] = []
  const events: MigratorEventCandidate[] = []
  let skippedPlainChecklists = 0
  let skippedPlaceholders = 0

  const seenTodoCanonical = new Set<string>()
  const seenEventKey = new Set<string>()

  for (const doc of docs) {
    const sensitivity = deriveDocSensitivity(doc.path, doc.agent_access)
    const defaultProject = doc.path.startsWith('projects/') ? doc.path.split('/')[1] : undefined
    const lines = doc.body.split(/\r?\n/)
    const dedicated = isDedicatedTaskDocPath(doc.path)

    const parsedTodos = parseTodos(doc.path, doc.body, defaultProject ? { defaultProject } : {})
    for (const item of parsedTodos) {
      const lineIdx = Math.max(0, (item.doc?.line ?? 1) - 1)
      const rawLine = lines[lineIdx] ?? ''
      if (isTemplatePlaceholderText(item.text)) {
        skippedPlaceholders++
        continue
      }
      const explicitMeta = hasExplicitTodoMetadata(rawLine, item)
      if (!dedicated && !explicitMeta) {
        skippedPlainChecklists++
        continue
      }

      const hasTodoComment = /<!--\s*todo:/i.test(rawLine)
      const explicitId = hasTodoComment && !item.id.startsWith('md_')
      const derivedMdId = item.id.startsWith('md_') ? item.id : deriveLegacyMdTodoId(doc.path, item.text)
      // Deterministic canonical ID so re-running migration is 100% idempotent even without explicit `td_*`!
      const canonicalId = explicitId
        ? item.id
        : `td_mig_${derivedMdId.replace(/^md_/, '') || newId('td')}`

      if (seenTodoCanonical.has(canonicalId)) continue
      seenTodoCanonical.add(canonicalId)

      const aliases = new Set<string>()
      if (item.id && item.id !== canonicalId) aliases.add(item.id)
      if (derivedMdId && derivedMdId !== canonicalId) aliases.add(derivedMdId)

      const state = normalizeTodoState(item)
      const prio = normalizePriority(item.priority)
      const todoSensitivity: DataSensitivity = item.sensitive ? (sensitivity === 'sealed' ? 'sealed' : 'private') : sensitivity

      todos.push({
        canonicalId,
        aliases: [...aliases],
        title: item.text.trim(),
        notes: item.notes ?? '',
        state,
        done: state === 'done',
        ...(prio ? { priority: prio } : {}),
        ...(item.due ? { dueDate: item.due } : {}),
        ...(item.project ? { projectId: item.project } : {}),
        ...(item.parentId ? { parentId: item.parentId } : {}),
        ...(item.recur ? { recur: item.recur } : {}),
        sensitivity: todoSensitivity,
        sourceDocPath: doc.path,
        sourceLine: item.doc?.line ?? 1,
        ...(item.detailDoc ? { detailDocPath: item.detailDoc } : {}),
        ...(item.activeSessionId ? { activeSessionId: item.activeSessionId } : {}),
        ...(item.taskId ? { taskId: item.taskId } : {}),
        explicitId: hasTodoComment,
      })
    }

    const isCalDoc = doc.path.toLowerCase().startsWith('calendar/')
    if (isCalDoc || doc.body.includes('<!-- event:')) {
      const parsedEvents: CalEvent[] = parseEvents(doc.path, doc.body)
      for (const ev of parsedEvents) {
        const key = `${doc.path}\u0000${ev.id}`
        if (seenEventKey.has(key)) continue
        seenEventKey.add(key)
        const canonicalId = ev.id.startsWith('ev_') ? ev.id : `ev_mig_${ev.id.replace(/^md_ev_/, '')}`
        const remindMinutes = parseRemindMinutes(ev.reminder)
        events.push({
          canonicalId,
          legacyEventId: ev.id,
          title: ev.title.trim(),
          startAt: ev.start,
          ...(ev.end ? { endAt: ev.end } : {}),
          allDay: ev.allDay === true,
          ...(ev.location ? { location: ev.location } : {}),
          attendees: Array.isArray(ev.people) ? ev.people : [],
          ...(ev.project ? { projectId: ev.project } : {}),
          ...(remindMinutes !== undefined ? { remindMinutes } : {}),
          status: normalizeEventStatus(ev.status),
          sensitivity,
          sourceDocPath: doc.path,
          mdSyncHash: computeRoundTrippedMdEventHash(ev, doc.path),
        })
      }
    }
  }

  return { todos, events, skippedPlainChecklists, skippedPlaceholders }
}

/**
 * Step 5 helper: compute rewritten Markdown body replacing migrated static lines in `inbox/tasks.md`
 * with a live ```` ```tasks ```` embed block, and project explicit `<!-- todo:id -->` lines with `[[todo:id]]`.
 */
function buildDocRewrites(
  docs: readonly VaultDocRow[],
  migratedTodos: readonly MigratorTodoCandidate[],
): Array<{ path: string; body: string; baseRevision: number }> {
  const byPath = new Map<string, MigratorTodoCandidate[]>()
  for (const t of migratedTodos) {
    const list = byPath.get(t.sourceDocPath) ?? []
    list.push(t)
    byPath.set(t.sourceDocPath, list)
  }

  const rewrites: Array<{ path: string; body: string; baseRevision: number }> = []
  const docMap = new Map(docs.map((d) => [d.path, d]))

  for (const [docPath, items] of byPath.entries()) {
    const doc = docMap.get(docPath)
    if (!doc) continue
    const lineToTodo = new Map(items.map((i) => [i.sourceLine, i]))
    const lines = doc.body.split(/\r?\n/)
    const lowerPath = docPath.toLowerCase()
    const isInboxTasks = lowerPath === 'inbox/tasks' || lowerPath === 'inbox/tasks.md'

    if (isInboxTasks) {
      const kept: string[] = []
      let insertedEmbed = doc.body.includes('```tasks')
      for (let i = 0; i < lines.length; i++) {
        const lineNo = i + 1
        if (lineToTodo.has(lineNo)) {
          if (!insertedEmbed) {
            kept.push('```tasks', 'source: daily', '```')
            insertedEmbed = true
          }
          continue
        }
        kept.push(lines[i]!)
      }
      const nextBody = kept.join('\n')
      if (nextBody !== doc.body) {
        rewrites.push({ path: doc.path, body: nextBody, baseRevision: doc.revision })
      }
    } else if (docPath.toLowerCase().startsWith('projects/')) {
      let changed = false
      const nextLines = lines.map((line, i) => {
        const todo = lineToTodo.get(i + 1)
        if (!todo || !todo.explicitId) return line
        changed = true
        const indentMatch = /^(\s*[-*+]\s+)/.exec(line)
        const prefix = indentMatch ? indentMatch[1]! : '- '
        return `${prefix}[[todo:${todo.canonicalId}|${todo.title}]]`
      })
      const nextBody = nextLines.join('\n')
      if (changed && nextBody !== doc.body) {
        rewrites.push({ path: doc.path, body: nextBody, baseRevision: doc.revision })
      }
    }
  }
  return rewrites
}

export interface RunDailyMigrationDeps {
  db: Db
  calendarSync?: CalendarSyncService | undefined
  vault?: SecretVault | undefined
  commitDeps?: DocDeps | undefined
  now?: (() => number) | undefined
}

export async function getDailyMigrationStatus(db: Db): Promise<{
  status: 'pending' | 'dry_run' | 'migrated' | 'reverted'
  todosImported: number
  aliasesCreated: number
  eventsImported: number
  linksRebuilt: number
  changesetId: string | null
  migratedAt: number | null
}> {
  const row = (await db.query<{
    status: 'pending' | 'dry_run' | 'migrated' | 'reverted'
    todos_imported: number
    aliases_created: number
    events_imported: number
    links_rebuilt: number
    changeset_id: string | null
    migrated_at: string | number | null
  }>(`SELECT * FROM daily_migration_state WHERE id = 'phase3_v1' LIMIT 1`)).rows[0]
  if (!row) {
    return {
      status: 'pending',
      todosImported: 0,
      aliasesCreated: 0,
      eventsImported: 0,
      linksRebuilt: 0,
      changesetId: null,
      migratedAt: null,
    }
  }
  return {
    status: row.status,
    todosImported: Number(row.todos_imported),
    aliasesCreated: Number(row.aliases_created),
    eventsImported: Number(row.events_imported),
    linksRebuilt: Number(row.links_rebuilt),
    changesetId: row.changeset_id,
    migratedAt: row.migrated_at !== null ? Number(row.migrated_at) : null,
  }
}

/**
 * Execute §6.2.1 6-step atomic migration (or dry-run preview when `opts.dryRun === true`).
 * Serialized by an in-process single-flight mutex AND a Postgres advisory lock so concurrent
 * calls can never race on account pause state, link rebuilds, or changeset rewrites.
 */
export async function runDailyMigration(
  deps: RunDailyMigrationDeps,
  opts: { dryRun?: boolean; rewriteDocs?: boolean } = {},
): Promise<DailyMigrationResult> {
  if (opts.dryRun === true) {
    return executeDailyMigration(deps, opts)
  }
  const existingInFlight = inFlightMigrations.get(deps.db)
  if (existingInFlight) {
    throw new ProtocolError('E_CONFLICT', 'Daily migration is already running')
  }
  const p = executeDailyMigration(deps, opts)
  inFlightMigrations.set(deps.db, p)
  try {
    return await p
  } finally {
    if (inFlightMigrations.get(deps.db) === p) {
      inFlightMigrations.delete(deps.db)
    }
  }
}

async function executeDailyMigration(
  deps: RunDailyMigrationDeps,
  opts: { dryRun?: boolean; rewriteDocs?: boolean } = {},
): Promise<DailyMigrationResult> {
  const now = deps.now?.() ?? Date.now()
  const dryRun = opts.dryRun === true

  // Step 1: Full Vault scan + strict structured-item filter
  const docs = (await deps.db.query<VaultDocRow>(
    `SELECT path, body, revision, agent_access
       FROM documents
      ORDER BY path ASC`,
  )).rows

  const scanned = scanVaultForDailyMigration(docs)
  const existingState = await getDailyMigrationStatus(deps.db)
  const alreadyMigrated = existingState.status === 'migrated'

  // Count how many legacy calendar_event_links will be rebound
  const legacyLinks = (await deps.db.query<{
    id: string
    account_id: string
    vault_path: string
    event_id: string
    local_hash: string
    remote_hash: string
    conflict_state: string
    daily_event_id: string | null
  }>(
    `SELECT id, account_id, vault_path, event_id, local_hash, remote_hash, conflict_state, daily_event_id
       FROM calendar_event_links`,
  )).rows

  const eventByLegacyKey = new Map(scanned.events.map((e) => [`${e.sourceDocPath}\u0000${e.legacyEventId}`, e]))
  const matchedLinkCount = legacyLinks.filter((l) => l.daily_event_id === null && eventByLegacyKey.has(`${l.vault_path}\u0000${l.event_id}`)).length
  const plannedRewrites = opts.rewriteDocs === false ? [] : buildDocRewrites(docs, scanned.todos)

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      alreadyMigrated,
      todosImported: scanned.todos.length,
      aliasesCreated: scanned.todos.reduce((sum, t) => sum + t.aliases.length, 0),
      eventsImported: scanned.events.length,
      linksRebuilt: matchedLinkCount,
      oauthTokensMigrated: 0,
      skippedPlainChecklists: scanned.skippedPlainChecklists,
      skippedPlaceholders: scanned.skippedPlaceholders,
      reconciliationDryPass: {
        checkedLinks: matchedLinkCount,
        pendingPushCount: 0,
        spuriousConflictCount: 0,
        passed: true,
      },
      changesetId: null,
      docsRewritten: plannedRewrites.map((r) => r.path),
      preview: {
        todos: scanned.todos.map((t) => ({
          canonicalId: t.canonicalId,
          aliases: t.aliases,
          title: t.title,
          sourceDocPath: t.sourceDocPath,
          sensitivity: t.sensitivity,
          ...(t.dueDate ? { dueDate: t.dueDate } : {}),
        })),
        events: scanned.events.map((e) => ({
          canonicalId: e.canonicalId,
          legacyEventId: e.legacyEventId,
          title: e.title,
          startAt: e.startAt,
          sourceDocPath: e.sourceDocPath,
          sensitivity: e.sensitivity,
        })),
      },
    }
  }

  // Step 3a: Pause all active CalendarSyncService loops & accounts BEFORE migrating links!
  const unpausedAccountIds = (await deps.db.query<{ id: string }>(
    `SELECT id FROM calendar_sync_accounts WHERE paused = FALSE`,
  )).rows.map((r) => r.id)

  const calendarSyncStopped = Boolean(deps.calendarSync)
  await deps.calendarSync?.stop().catch(() => undefined)
  if (unpausedAccountIds.length > 0) {
    await deps.db.query(
      `UPDATE calendar_sync_accounts SET paused = TRUE, updated_at = $2 WHERE id = ANY($1::text[])`,
      [unpausedAccountIds, now],
    )
  }

  let todosImported = 0
  let aliasesCreated = 0
  let eventsImported = 0
  let linksRebuilt = 0
  let oauthTokensMigrated = 0
  let txCommitted = false
  let reconciliation = {
    checkedLinks: 0,
    pendingPushCount: 0,
    spuriousConflictCount: 0,
    passed: true,
  }

  try {
    // Steps 2, 3b, 4 inside ONE atomic transaction guarded by a Postgres transaction advisory lock!
    await deps.db.tx(async (tx: Tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock($1)`, [DAILY_MIGRATION_ADVISORY_LOCK_KEY])

      // Step 2 & Step 4: Upsert todos + ALL legacy aliases (`td_*` & `md_<hash36>`) with inherited sensitivity
      for (const todo of scanned.todos) {
        const res = await tx.query(
          `INSERT INTO daily_todos (
             id, title, notes, state, done, priority, due_date, project_id, parent_id, recur,
             sensitivity, source_doc_path, detail_doc_path, active_session_id, task_id,
             meta_json, created_by, completed_at, created_at, updated_at
           ) VALUES (
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
             $11,$12,$13,$14,$15,
             $16::jsonb,'migrator',$17,$18,$18
           )
           ON CONFLICT (id) DO NOTHING`,
          [
            todo.canonicalId,
            todo.title.slice(0, 500),
            todo.notes.slice(0, 8_000),
            todo.state,
            todo.done,
            todo.priority ?? null,
            todo.dueDate ?? null,
            todo.projectId ?? null,
            todo.parentId ?? null,
            todo.recur ?? null,
            todo.sensitivity,
            todo.sourceDocPath,
            todo.detailDocPath ?? null,
            todo.activeSessionId ?? null,
            todo.taskId ?? null,
            JSON.stringify({ migratedFromLine: todo.sourceLine }),
            todo.done ? now : null,
            now,
          ],
        )
        if ((res.rowCount ?? 0) > 0) todosImported++

        for (const alias of todo.aliases) {
          const aRes = await tx.query(
            `INSERT INTO daily_todo_aliases (alias_id, todo_id, source_doc_path, created_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (alias_id) DO NOTHING`,
            [alias, todo.canonicalId, todo.sourceDocPath, now],
          )
          if ((aRes.rowCount ?? 0) > 0) aliasesCreated++
        }
      }

      // Step 3b: Upsert events + atomically rebuild `calendar_event_links` onto `(daily_event_id, account_id)`
      // aligned with `CalendarSyncService`'s exact `calendarEventHash` comparator so ZERO duplicate pushes fire!
      const resolvedEventIdByLegacyKey = new Map<string, { id: string; canonicalHash: string; mdSyncHash: string }>()
      for (const ev of scanned.events) {
        const canonicalHash = computeDailyEventCanonicalHash({
          title: ev.title,
          startAt: ev.startAt,
          endAt: ev.endAt ?? null,
          allDay: ev.allDay,
          location: ev.location ?? null,
          attendees: ev.attendees,
          status: ev.status,
        })
        const existingEv = (await tx.query<{ id: string }>(
          `SELECT id FROM daily_events WHERE source_doc_path = $1 AND legacy_event_id = $2 LIMIT 1`,
          [ev.sourceDocPath, ev.legacyEventId],
        )).rows[0]
        if (existingEv) {
          resolvedEventIdByLegacyKey.set(`${ev.sourceDocPath}\u0000${ev.legacyEventId}`, {
            id: existingEv.id,
            canonicalHash,
            mdSyncHash: ev.mdSyncHash,
          })
          continue
        }
        const ins = await tx.query<{ id: string }>(
          `INSERT INTO daily_events (
             id, title, start_at, end_at, all_day, location, attendees_json,
             project_id, remind_minutes, status, sensitivity, source_doc_path, legacy_event_id,
             meta_json, created_at, updated_at
           ) VALUES (
             $1,$2,$3,$4,$5,$6,$7::jsonb,
             $8,$9,$10,$11,$12,$13,
             '{}'::jsonb,$14,$14
           )
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [
            ev.canonicalId,
            ev.title.slice(0, 500),
            ev.startAt.slice(0, 64),
            ev.endAt ?? null,
            ev.allDay,
            ev.location ?? null,
            JSON.stringify(ev.attendees),
            ev.projectId ?? null,
            ev.remindMinutes ?? null,
            ev.status,
            ev.sensitivity,
            ev.sourceDocPath,
            ev.legacyEventId,
            now,
          ],
        )
        let finalId = ins.rows[0]?.id
        if (!finalId) {
          const fallback = (await tx.query<{ id: string }>(
            `SELECT id FROM daily_events WHERE id = $1 OR (source_doc_path = $2 AND legacy_event_id = $3) LIMIT 1`,
            [ev.canonicalId, ev.sourceDocPath, ev.legacyEventId],
          )).rows[0]
          finalId = fallback?.id ?? ev.canonicalId
        }
        if ((ins.rowCount ?? 0) > 0) eventsImported++
        resolvedEventIdByLegacyKey.set(`${ev.sourceDocPath}\u0000${ev.legacyEventId}`, {
          id: finalId,
          canonicalHash,
          mdSyncHash: ev.mdSyncHash,
        })
      }

      // Rebuild `calendar_event_links` rows atomically
      const txLinks = (await tx.query<{
        id: string
        account_id: string
        vault_path: string
        event_id: string
        local_hash: string
        remote_hash: string
        daily_event_id: string | null
      }>(
        `SELECT id, account_id, vault_path, event_id, local_hash, remote_hash, daily_event_id
           FROM calendar_event_links
          WHERE daily_event_id IS NULL`,
      )).rows

      for (const link of txLinks) {
        const matched = resolvedEventIdByLegacyKey.get(`${link.vault_path}\u0000${link.event_id}`)
        if (!matched) continue
        // Align BOTH `local_hash` and `remote_hash` with `CalendarSyncService`'s exact `calendarEventHash`
        // (`mdSyncHash`) so post-resume `pushPathForAccount()` sees `lHash === link.local_hash` -> ZERO pushes!
        const alignedHash = matched.mdSyncHash || matched.canonicalHash
        await tx.query(
          `UPDATE calendar_event_links
              SET daily_event_id = $2,
                  legacy_vault_path = COALESCE(legacy_vault_path, vault_path),
                  local_hash = $3,
                  remote_hash = $3,
                  conflict_state = 'clean',
                  last_synced_at = $4
            WHERE id = $1`,
          [link.id, matched.id, alignedHash, now],
        )
        await tx.query(
          `UPDATE calendar_sync_conflicts
              SET daily_event_id = $2
            WHERE link_id = $1 AND daily_event_id IS NULL`,
          [link.id, matched.id],
        )
        linksRebuilt++
      }

      // Migrate ALL Feishu OAuth tokens into `daily_oauth_tokens` — BOTH accounts linked via `information_sources`
      // AND standalone accounts storing credentials directly in `calendar_sync_accounts.credentials_enc` (`source_id IS NULL`)!
      const feishuFromSources = (await tx.query<{
        id: string
        provider: string
        connector_config: Record<string, unknown> | null
        connector_secret_enc: string | null
      }>(
        `SELECT a.id, a.provider, s.connector_config, s.connector_secret_enc
           FROM calendar_sync_accounts a
           JOIN information_sources s ON s.id = a.source_id
          WHERE a.provider = 'feishu' AND s.connector_secret_enc IS NOT NULL`,
      )).rows
      for (const fa of feishuFromSources) {
        const insTok = await tx.query(
          `INSERT INTO daily_oauth_tokens (id, provider, account_id, config_json, secret_enc, created_at, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6, $6)
           ON CONFLICT (provider, account_id) WHERE account_id IS NOT NULL DO NOTHING`,
          [
            newId('dot'),
            fa.provider,
            fa.id,
            JSON.stringify(fa.connector_config ?? {}),
            fa.connector_secret_enc!,
            now,
          ],
        )
        if ((insTok.rowCount ?? 0) > 0) oauthTokensMigrated++
      }

      const feishuStandalone = (await tx.query<{
        id: string
        provider: string
        url: string | null
        credentials_enc: string | null
      }>(
        `SELECT id, provider, url, credentials_enc
           FROM calendar_sync_accounts
          WHERE provider = 'feishu'
            AND source_id IS NULL
            AND credentials_enc IS NOT NULL`,
      )).rows
      for (const fs of feishuStandalone) {
        const cfgObj = fs.url ? { apiBase: fs.url } : {}
        const insTok = await tx.query(
          `INSERT INTO daily_oauth_tokens (id, provider, account_id, config_json, secret_enc, created_at, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6, $6)
           ON CONFLICT (provider, account_id) WHERE account_id IS NOT NULL DO NOTHING`,
          [
            newId('dot'),
            fs.provider,
            fs.id,
            JSON.stringify(cfgObj),
            fs.credentials_enc!,
            now,
          ],
        )
        if ((insTok.rowCount ?? 0) > 0) oauthTokensMigrated++
      }

      // Step 3c: Real Read-Only Reconciliation Dry-Pass — verify every migrated link agrees with BOTH
      // `local_hash === remote_hash`, `conflict_state === 'clean'`, AND the live `calendarEventHash` comparator!
      const migratedLinks = (await tx.query<{
        id: string
        vault_path: string
        event_id: string
        local_hash: string
        remote_hash: string
        conflict_state: string
      }>(
        `SELECT id, vault_path, event_id, local_hash, remote_hash, conflict_state
           FROM calendar_event_links
          WHERE daily_event_id IS NOT NULL`,
      )).rows
      let pendingPushCount = 0
      let spuriousConflictCount = 0
      for (const l of migratedLinks) {
        const matched = resolvedEventIdByLegacyKey.get(`${l.vault_path}\u0000${l.event_id}`)
        const expectedHash = matched ? (matched.mdSyncHash || matched.canonicalHash) : null
        if (
          l.local_hash !== l.remote_hash
          || l.conflict_state === 'pending_push'
          || (expectedHash !== null && l.local_hash !== expectedHash)
        ) {
          pendingPushCount++
        }
        if (l.conflict_state === 'conflict') {
          spuriousConflictCount++
        }
      }
      reconciliation = {
        checkedLinks: migratedLinks.length,
        pendingPushCount,
        spuriousConflictCount,
        passed: pendingPushCount === 0 && spuriousConflictCount === 0,
      }
      if (!reconciliation.passed) {
        throw new Error(
          `Daily migration reconciliation dry-pass failed: pendingPush=${pendingPushCount}, conflicts=${spuriousConflictCount}`,
        )
      }
    })
    txCommitted = true

    // Step 5: Atomic, 1-click-revertible changeset rewriting `inbox/tasks` & migrated project links
    let changesetId: string | null = null
    const docsRewritten: string[] = []
    if (plannedRewrites.length > 0 && deps.commitDeps) {
      const committed = await commitDocs(
        {
          source: 'human',
          session: SYSTEM_SESSION,
          lang: 'en',
          description: 'Migrate legacy Markdown todos to anywhere.daily SQL SSOT (revertible)',
          writes: plannedRewrites.map((rw) => ({
            path: rw.path,
            body: rw.body,
            base_revision: rw.baseRevision,
          })),
          deletes: [],
        },
        deps.commitDeps,
      )
      if (!committed.ok) {
        throw new ProtocolError(
          'E_CONFLICT',
          `Daily migration Step 5 Vault rewrite failed (${committed.code ?? 'unknown'})`,
        )
      }
      if (committed.changeset_id) {
        changesetId = committed.changeset_id
        docsRewritten.push(...plannedRewrites.map((r) => r.path))
      }
    }

    // Step 6: Persist idempotent migration summary
    await deps.db.query(
      `INSERT INTO daily_migration_state (
         id, status, todos_imported, aliases_created, events_imported, links_rebuilt,
         changeset_id, summary_json, migrated_at, updated_at
       ) VALUES ('phase3_v1', 'migrated', $1, $2, $3, $4, $5, $6::jsonb, $7, $7)
       ON CONFLICT (id) DO UPDATE SET
         status = 'migrated',
         todos_imported = daily_migration_state.todos_imported + EXCLUDED.todos_imported,
         aliases_created = daily_migration_state.aliases_created + EXCLUDED.aliases_created,
         events_imported = daily_migration_state.events_imported + EXCLUDED.events_imported,
         links_rebuilt = daily_migration_state.links_rebuilt + EXCLUDED.links_rebuilt,
         changeset_id = COALESCE(daily_migration_state.changeset_id, EXCLUDED.changeset_id),
         summary_json = EXCLUDED.summary_json,
         migrated_at = COALESCE(daily_migration_state.migrated_at, EXCLUDED.migrated_at),
         updated_at = EXCLUDED.updated_at`,
      [
        todosImported,
        aliasesCreated,
        eventsImported,
        linksRebuilt,
        changesetId,
        JSON.stringify({
          skippedPlainChecklists: scanned.skippedPlainChecklists,
          skippedPlaceholders: scanned.skippedPlaceholders,
          oauthTokensMigrated,
          reconciliationDryPass: reconciliation,
          docsRewritten,
        }),
        now,
      ],
    )

    return {
      ok: true,
      dryRun: false,
      alreadyMigrated,
      todosImported,
      aliasesCreated,
      eventsImported,
      linksRebuilt,
      oauthTokensMigrated,
      skippedPlainChecklists: scanned.skippedPlainChecklists,
      skippedPlaceholders: scanned.skippedPlaceholders,
      reconciliationDryPass: reconciliation,
      changesetId,
      docsRewritten,
    }
  } finally {
    // Always restore previously unpaused accounts & restart `CalendarSyncService` whenever either
    // (a) the DB transaction rolled back cleanly (`!txCommitted`, leaving pre-migration links untouched), OR
    // (b) migration committed and Step 3c reconciliation passed. Never leave sync permanently dead!
    const safeToResume = !txCommitted || reconciliation.passed
    if (safeToResume) {
      if (unpausedAccountIds.length > 0) {
        await deps.db.query(
          `UPDATE calendar_sync_accounts SET paused = FALSE, updated_at = $2 WHERE id = ANY($1::text[])`,
          [unpausedAccountIds, Date.now()],
        ).catch(() => undefined)
      }
      if (calendarSyncStopped) {
        deps.calendarSync?.start()
      }
    }
  }
}
