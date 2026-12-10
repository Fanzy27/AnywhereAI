/**
 * Feature flags (all enabled by default, individually toggleable via env or runtime override)
 * and 6 baseline collaboration metrics recording for the v4 Work-Order Collaboration upgrade.
 */
import type { CollabMetricName } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'

export type MetricQueryable = Pick<Db, 'query'> | { query(sql: string, values?: unknown[]): Promise<unknown> }

export interface CollabFlags {
  /** Record the 6 baseline collaboration metrics in `collab_metrics`. */
  metricsBaseline: boolean
  /** Cross-resolve todo <-> task <-> session keys and upsert existing pending cards. */
  dedupKeyNormalization: boolean
  /** Fix extraDocPaths short-circuit, tighten progress-only reply check, lock card in reworking while in-flight. */
  progressReplyGuardFix: boolean
  /** Exclude started_by='you' from automatic session reuse (byCwd / byTask / router). */
  protectUserSessions: boolean
  /** Human-Stop Hard Halt: stamp stopped_by='human', task paused_by_human, block auto re-dispatch with E_HUMAN_STOPPED. */
  humanStopHardHalt: boolean
  /** sweepAcceptances creates drafting cards with 90s explicit-deliverable-only fallback and user-edit lock. */
  draftingAcceptanceSweep: boolean
  /** todo_launch defaults to attach when bound session is idle (and inherits task_id when opening rework session). */
  todoLaunchIdleAttach: boolean
  /** Coalesce Project Bot user_turn_report wakes with 3-min debounce (15-min max cap) and instant handback flush. */
  userTurnReportDebounce: boolean
  /** Enforce single-owner card rule (owner_agent_id) on review_request. */
  singleOwnerAcceptance: boolean
  /** Two-level rework liveness (2-3m dispatch error + 5m execution silence check). */
  twoLevelReworkLiveness: boolean
  /** Human soft-lease (observer no-lock, 5m sliding lease on typing/takeover, implicit handback, wait queue). */
  humanLease: boolean
  /** project_dispatch intent ('execute'|'query'|'sync') two-hop fulfillment guard (at most 1 nudge). */
  projectDispatchIntentGuard: boolean
  /** B4 duplicate execute-ticket check with incremental note append before creating a new execute ticket. */
  duplicateExecuteTicketCheck: boolean
  /** 3,000-char receipt cap, two-column deliverable candidates, no blind HTML auto-attach, Hub offline snapshots. */
  botCuratedDeliverables: boolean
  /** Route execution sessions via deterministic observable-signal session-router + context-handoff. */
  smartSessionRouter: boolean
}

export type CollabFlagKey = keyof CollabFlags

const ENV_MAP: Record<CollabFlagKey, string> = {
  metricsBaseline: 'AA_COLLAB_METRICS_BASELINE',
  dedupKeyNormalization: 'AA_COLLAB_DEDUP_KEY_NORMALIZATION',
  progressReplyGuardFix: 'AA_COLLAB_PROGRESS_REPLY_GUARD_FIX',
  protectUserSessions: 'AA_COLLAB_PROTECT_USER_SESSIONS',
  humanStopHardHalt: 'AA_COLLAB_HUMAN_STOP_HARD_HALT',
  draftingAcceptanceSweep: 'AA_COLLAB_DRAFTING_ACCEPTANCE_SWEEP',
  todoLaunchIdleAttach: 'AA_COLLAB_TODO_LAUNCH_IDLE_ATTACH',
  userTurnReportDebounce: 'AA_COLLAB_USER_TURN_REPORT_DEBOUNCE',
  singleOwnerAcceptance: 'AA_COLLAB_SINGLE_OWNER_ACCEPTANCE',
  twoLevelReworkLiveness: 'AA_COLLAB_TWO_LEVEL_REWORK_LIVENESS',
  humanLease: 'AA_COLLAB_HUMAN_LEASE',
  projectDispatchIntentGuard: 'AA_COLLAB_PROJECT_DISPATCH_INTENT_GUARD',
  duplicateExecuteTicketCheck: 'AA_COLLAB_DUPLICATE_EXECUTE_TICKET_CHECK',
  botCuratedDeliverables: 'AA_COLLAB_BOT_CURATED_DELIVERABLES',
  smartSessionRouter: 'AA_COLLAB_SMART_SESSION_ROUTER',
}

const runtimeOverrides: Partial<CollabFlags> = {}

function parseEnvBool(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined) return fallback
  const low = val.trim().toLowerCase()
  if (low === '0' || low === 'false' || low === 'off' || low === 'no') return false
  if (low === '1' || low === 'true' || low === 'on' || low === 'yes') return true
  return fallback
}

export function isCollabFlagEnabled(key: CollabFlagKey): boolean {
  if (runtimeOverrides[key] !== undefined) return runtimeOverrides[key]!
  return parseEnvBool(process.env[ENV_MAP[key]], true)
}

export function getCollabFlags(): CollabFlags {
  return {
    metricsBaseline: isCollabFlagEnabled('metricsBaseline'),
    dedupKeyNormalization: isCollabFlagEnabled('dedupKeyNormalization'),
    progressReplyGuardFix: isCollabFlagEnabled('progressReplyGuardFix'),
    protectUserSessions: isCollabFlagEnabled('protectUserSessions'),
    humanStopHardHalt: isCollabFlagEnabled('humanStopHardHalt'),
    draftingAcceptanceSweep: isCollabFlagEnabled('draftingAcceptanceSweep'),
    todoLaunchIdleAttach: isCollabFlagEnabled('todoLaunchIdleAttach'),
    userTurnReportDebounce: isCollabFlagEnabled('userTurnReportDebounce'),
    singleOwnerAcceptance: isCollabFlagEnabled('singleOwnerAcceptance'),
    twoLevelReworkLiveness: isCollabFlagEnabled('twoLevelReworkLiveness'),
    humanLease: isCollabFlagEnabled('humanLease'),
    projectDispatchIntentGuard: isCollabFlagEnabled('projectDispatchIntentGuard'),
    duplicateExecuteTicketCheck: isCollabFlagEnabled('duplicateExecuteTicketCheck'),
    botCuratedDeliverables: isCollabFlagEnabled('botCuratedDeliverables'),
    smartSessionRouter: isCollabFlagEnabled('smartSessionRouter'),
  }
}

/** Override one or more collab flags at runtime (used by tests and operator rollback controls). */
export function setCollabFlagOverrides(overrides: Partial<CollabFlags>): void {
  Object.assign(runtimeOverrides, overrides)
}

/** Clear all runtime flag overrides (restoring env/default values). */
export function resetCollabFlagOverrides(): void {
  for (const k of Object.keys(runtimeOverrides) as CollabFlagKey[]) {
    delete runtimeOverrides[k]
  }
}

export interface CollabMetricInput {
  metric: CollabMetricName
  projectId?: string | null | undefined
  taskId?: string | null | undefined
  sessionId?: string | null | undefined
  cardId?: string | null | undefined
  actor?: string | null | undefined
  value?: number | undefined
  meta?: Record<string, unknown> | undefined
  at?: number | undefined
}

/** Record one collaboration baseline metric event (best-effort; never breaks primary workflow). */
export async function recordCollabMetric(q: MetricQueryable, input: CollabMetricInput): Promise<void> {
  if (!isCollabFlagEnabled('metricsBaseline')) return
  try {
    await q.query(
      `INSERT INTO collab_metrics (metric, project_id, task_id, session_id, card_id, actor, value, meta, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
      [
        input.metric,
        input.projectId ?? null,
        input.taskId ?? null,
        input.sessionId ?? null,
        input.cardId ?? null,
        input.actor ?? null,
        typeof input.value === 'number' && Number.isFinite(input.value) ? input.value : 1,
        JSON.stringify(input.meta ?? {}),
        input.at ?? Date.now(),
      ],
    )
  } catch {
    // Best-effort telemetry: never fail the underlying operation if metrics table isn't migrated yet.
  }
}

export interface CollabMetricsSummary {
  windowHours: number
  since: number
  counts: Record<CollabMetricName, number>
  deliverableAttachmentRate: {
    totalCards: number
    cardsWithDeliverables: number
    rate: number
  }
}

/** Summarize the 6 baseline collaboration metrics over a trailing window (default 24h). */
export async function getCollabMetricsSummary(
  db: Db,
  opts: { windowHours?: number | undefined; projectId?: string | undefined; now?: number | undefined } = {},
): Promise<CollabMetricsSummary> {
  const windowHours = Math.max(1, Math.min(24 * 90, Math.round(opts.windowHours ?? 24)))
  const now = opts.now ?? Date.now()
  const since = now - windowHours * 3_600_000
  const params: unknown[] = [since]
  const projClause = opts.projectId ? ` AND project_id = $${String(params.push(opts.projectId))}` : ''

  const rows = (await db.query<{ metric: string; n: string; pos: string }>(
    `SELECT metric,
            count(*)::text AS n,
            count(*) FILTER (WHERE value > 0)::text AS pos
       FROM collab_metrics
      WHERE created_at >= $1${projClause}
      GROUP BY metric`,
    params,
  )).rows

  const counts: Record<CollabMetricName, number> = {
    duplicate_card_attempt: 0,
    unfulfilled_execute_ticket: 0,
    progress_placeholder_reply: 0,
    post_human_stop_redispatch_blocked: 0,
    human_session_intrusion_blocked: 0,
    deliverable_attachment_outcome: 0,
  }
  let delivTotal = 0
  let delivWithFiles = 0
  for (const r of rows) {
    if (r.metric in counts) {
      counts[r.metric as CollabMetricName] = Number(r.n)
    }
    if (r.metric === 'deliverable_attachment_outcome') {
      delivTotal = Number(r.n)
      delivWithFiles = Number(r.pos)
    }
  }
  return {
    windowHours,
    since,
    counts,
    deliverableAttachmentRate: {
      totalCards: delivTotal,
      cardsWithDeliverables: delivWithFiles,
      rate: delivTotal > 0 ? delivWithFiles / delivTotal : 0,
    },
  }
}
