/** Server-owned proactivity & quiet-hours policy (P0-2/P0-3): configurable quiet window, category scope, post-quiet action, daily caps, per-kind toggles/lead times. */
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { localParts, localDayStart, nextDate } from '../digest/daily.ts'

export interface KindRule { enabled?: boolean; cooldownSec?: number; leadMin?: number }
export interface BriefRule { enabled?: boolean; time?: string; weekday?: number; dayOfMonth?: 'last' | number }
export interface ProactivityBriefs { morning?: BriefRule; evening?: BriefRule; weekly?: BriefRule; monthly?: BriefRule }

export const QUIET_CATEGORIES = ['reports', 'proactive', 'approval', 'urgent'] as const
export type QuietCategory = (typeof QUIET_CATEGORIES)[number]
export type QuietEndAction = 'digest' | 'drop'

export interface QuietHoursConfig {
  /** Independent quiet-hours toggle (default true). Equal `start` and `end` also disables quiet hours. */
  enabled: boolean
  /** Start time in `HH:mm` (24-hour local wall clock, default `'23:00'`). */
  start: string
  /** End time in `HH:mm` (24-hour local wall clock, default `'07:30'`). `start > end` wraps across midnight. */
  end: string
  /** IANA timezone for evaluating the quiet window (defaults to proactivity timezone / user local). */
  timezone: string
  /** Category quiet rules: `true` = silenced/queued during quiet hours; `false` = penetrates immediately. */
  categories: Record<QuietCategory, boolean>
  /** Delivery mode when quiet hours ends for queued messages: `'digest'` (汇总补发, default) or `'drop'` (丢弃). */
  onEnd: QuietEndAction
}

export interface QuietHoursPatch {
  enabled?: boolean | undefined
  start?: string | undefined
  end?: string | undefined
  timezone?: string | undefined
  categories?: Partial<Record<QuietCategory, boolean>> | undefined
  onEnd?: QuietEndAction | undefined
}

export interface QuietEvalContext {
  kind?: string | undefined
  priority?: number | undefined
  urgency?: string | undefined
  bypassQuiet?: boolean | undefined
}

export interface QuietDecision {
  silenced: boolean
  category: QuietCategory
  releaseAt: number
  onEnd: QuietEndAction
  windowActive: boolean
}

export const ACCEPTANCE_REPLY_TIMEOUT_DEFAULT_HOURS = 4
export const ACCEPTANCE_REPLY_TIMEOUT_MIN_HOURS = 1
export const ACCEPTANCE_REPLY_TIMEOUT_MAX_HOURS = 24

export function clampAcceptanceReplyTimeoutHours(raw: unknown, fallback = ACCEPTANCE_REPLY_TIMEOUT_DEFAULT_HOURS): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(ACCEPTANCE_REPLY_TIMEOUT_MAX_HOURS, Math.max(ACCEPTANCE_REPLY_TIMEOUT_MIN_HOURS, Math.round(n)))
}

export interface ProactivityData {
  enabled: boolean
  timezone: string
  quietEnabled: boolean
  quietStart: string
  quietEnd: string
  quietMinPriority: number
  quietHours: QuietHoursConfig
  maxWakesPerDay: number
  maxModelTurnsPerDay: number
  acceptanceReplyTimeoutHours: number
  kinds: Record<string, KindRule>
  briefs: ProactivityBriefs
  updatedAt: number
}

export interface ProactivityPatch extends Omit<Partial<ProactivityData>, 'quietHours'> {
  quietHours?: QuietHoursPatch | undefined
}

export const DEFAULT_QUIET_CATEGORIES: Record<QuietCategory, boolean> = {
  reports: true,    // 日报 / 复盘转告默认受静默
  proactive: true,  // 常规主动提醒与监控跟进默认受静默
  approval: false,  // 审批卡 / 待确认 / 待验收默认穿透
  urgent: false,    // 紧急通知与高优提醒默认穿透
}

export const DEFAULT_QUIET_HOURS: QuietHoursConfig = {
  enabled: true,
  start: '23:00',
  end: '07:30',
  timezone: 'Asia/Shanghai',
  categories: { ...DEFAULT_QUIET_CATEGORIES },
  onEnd: 'digest',
}

export const DEFAULT_KINDS: Record<string, KindRule> = {
  turn_done: { enabled: true, cooldownSec: 0 },
  user_turn_report: { enabled: true, cooldownSec: 0 },
  task_candidate: { enabled: true },
  task_review: { enabled: true },
  task_failed: { enabled: true },
  approval_waiting: { enabled: true, cooldownSec: 300 },
  agent_stuck: { enabled: true, cooldownSec: 1800 },
  task_stall: { enabled: true, cooldownSec: 14_400 },
  morning_brief: { enabled: true },
  evening_brief: { enabled: false },
  weekly_review: { enabled: true },
  monthly_review: { enabled: true },
  report_handoff: { enabled: true },
  quiet_digest: { enabled: true },
  project_escalation: { enabled: true, cooldownSec: 60 },
  reminder_due: { enabled: true, leadMin: 0 },
  todo_due: { enabled: true, leadMin: 1440 },
  calendar_soon: { enabled: true, leadMin: 15 },
  daily_digest: { enabled: true },
  custom_rule: { enabled: true },
  watcher_triggered: { enabled: true },
  watcher_failed: { enabled: true },
}

const DEFAULTS: ProactivityData = {
  enabled: true,
  timezone: 'Asia/Shanghai',
  quietEnabled: DEFAULT_QUIET_HOURS.enabled,
  quietStart: DEFAULT_QUIET_HOURS.start,
  quietEnd: DEFAULT_QUIET_HOURS.end,
  quietMinPriority: 80,
  quietHours: { ...DEFAULT_QUIET_HOURS, categories: { ...DEFAULT_QUIET_CATEGORIES } },
  maxWakesPerDay: 60,
  maxModelTurnsPerDay: 30,
  acceptanceReplyTimeoutHours: ACCEPTANCE_REPLY_TIMEOUT_DEFAULT_HOURS,
  kinds: DEFAULT_KINDS,
  briefs: {
    morning: { enabled: true, time: '08:30' },
    weekly: { enabled: true, weekday: 0, time: '20:00' },
    monthly: { enabled: true, dayOfMonth: 'last', time: '20:30' },
  },
  updatedAt: 0,
}

export const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/

const REPORT_QUIET_KINDS = new Set([
  'report_handoff',
  'daily_digest',
  'morning_brief',
  'evening_brief',
  'weekly_review',
  'monthly_review',
])

const APPROVAL_QUIET_KINDS = new Set([
  'waiting_user',
  'app_request',
  'approval_waiting',
  'task_review',
  'acceptance_decided',
  'acceptance_stale',
])

const URGENT_QUIET_KINDS = new Set([
  'reminder_due',
  'calendar_soon',
  'todo_candidate_urgent',
])

export function parseTimeMinutes(hhmm: string): number {
  const m = HHMM_RE.exec(hhmm.trim())
  if (!m) return 0
  return Number(m[1]) * 60 + Number(hhmm.trim().slice(3, 5))
}

export function isValidTimezone(tz: string): boolean {
  if (typeof tz !== 'string' || tz.trim() === '') return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/** Exact epoch ms for a local wall-clock `(YYYY-MM-DD, hour, minute)` in an IANA timezone (DST-aware). */
export function localTimeMs(date: string, hour: number, minute: number, timeZone: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  const target = Date.UTC(y, m - 1, d, hour, minute, 0)
  let guess = target
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
  for (let i = 0; i < 4; i++) {
    const parts = fmt.formatToParts(new Date(guess))
    const get = (type: string): number => Number(parts.find((x) => x.type === type)?.value ?? 0)
    const reconstructed = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'))
    const delta = target - reconstructed
    if (delta === 0) break
    guess += delta
  }
  return guess
}

/**
 * True when `at` falls inside the configured quiet window.
 * - `enabled === false` -> false
 * - `start === end` -> false (treated as disabled)
 * - `start < end` -> same-day `[start, end)`
 * - `start > end` -> cross-midnight `[start, 24:00) ∪ [00:00, end)`
 */
export function isQuietWindowActive(
  cfg: Pick<QuietHoursConfig, 'enabled' | 'start' | 'end' | 'timezone'>,
  at: number,
): boolean {
  if (!cfg.enabled) return false
  if (!HHMM_RE.test(cfg.start) || !HHMM_RE.test(cfg.end)) return false
  const from = parseTimeMinutes(cfg.start)
  const to = parseTimeMinutes(cfg.end)
  if (from === to) return false
  const tz = isValidTimezone(cfg.timezone) ? cfg.timezone : DEFAULTS.timezone
  const p = localParts(at, tz)
  const mins = p.hour * 60 + p.minute
  return from < to ? (mins >= from && mins < to) : (mins >= from || mins < to)
}

/**
 * If `at` is inside the active quiet window, return the epoch ms when that quiet window ends; otherwise return `at`.
 */
export function quietWindowEndAt(
  cfg: Pick<QuietHoursConfig, 'enabled' | 'start' | 'end' | 'timezone'>,
  at: number,
): number {
  if (!isQuietWindowActive(cfg, at)) return at
  const from = parseTimeMinutes(cfg.start)
  const to = parseTimeMinutes(cfg.end)
  const tz = isValidTimezone(cfg.timezone) ? cfg.timezone : DEFAULTS.timezone
  const p = localParts(at, tz)
  const mins = p.hour * 60 + p.minute
  const endDate = from > to && mins >= from ? nextDate(p.date) : p.date
  const endHour = Math.floor(to / 60)
  const endMin = to % 60
  const release = localTimeMs(endDate, endHour, endMin, tz)
  // Defensive guard for DST spring-forward nonexistent wall-clock minutes
  return release > at ? release : at + 60_000
}

/**
 * Classify a wake / push / notification into a configurable quiet-hours category.
 * Order matters: explicit report kinds -> explicit approval kinds -> urgent / high-priority -> proactive default.
 */
export function classifyQuietCategory(ctx: {
  kind?: string | undefined
  priority?: number | undefined
  urgency?: string | undefined
  quietMinPriority?: number | undefined
}): QuietCategory {
  const kind = ctx.kind ?? ''
  if (REPORT_QUIET_KINDS.has(kind)) return 'reports'
  if (APPROVAL_QUIET_KINDS.has(kind)) return 'approval'
  const urg = ctx.urgency?.toLowerCase()
  const minPriority = ctx.quietMinPriority ?? DEFAULTS.quietMinPriority
  if (
    urg === 'urgent'
    || urg === 'critical'
    || URGENT_QUIET_KINDS.has(kind)
    || (typeof ctx.priority === 'number' && ctx.priority >= minPriority)
  ) {
    return 'urgent'
  }
  return 'proactive'
}

/** Single source of truth for quiet-hours evaluation across wakes, reports, and push notifications. */
export function evaluateQuietHours(
  s: Pick<ProactivityData, 'quietHours' | 'quietMinPriority'>,
  at: number,
  ctx: QuietEvalContext = {},
): QuietDecision {
  const category = classifyQuietCategory({
    kind: ctx.kind,
    priority: ctx.priority,
    urgency: ctx.urgency,
    quietMinPriority: s.quietMinPriority,
  })
  const windowActive = isQuietWindowActive(s.quietHours, at)
  if (ctx.bypassQuiet === true || !windowActive) {
    return { silenced: false, category, releaseAt: at, onEnd: s.quietHours.onEnd, windowActive }
  }
  const categoryAffected = s.quietHours.categories[category] ?? DEFAULT_QUIET_CATEGORIES[category]
  if (!categoryAffected) {
    return { silenced: false, category, releaseAt: at, onEnd: s.quietHours.onEnd, windowActive }
  }
  const releaseAt = quietWindowEndAt(s.quietHours, at)
  return {
    silenced: releaseAt > at,
    category,
    releaseAt,
    onEnd: s.quietHours.onEnd,
    windowActive,
  }
}

interface StoredQuietPolicy {
  timezone?: unknown
  categories?: unknown
  onEnd?: unknown
}

function normalizeQuietPolicy(
  rawPolicy: unknown,
  fallback: { enabled: boolean; start: string; end: string; timezone: string },
): QuietHoursConfig {
  const obj = (rawPolicy && typeof rawPolicy === 'object' && !Array.isArray(rawPolicy) ? rawPolicy : {}) as StoredQuietPolicy
  const rawCats = (obj.categories && typeof obj.categories === 'object' && !Array.isArray(obj.categories)
    ? obj.categories
    : {}) as Record<string, unknown>
  const categories: Record<QuietCategory, boolean> = {
    reports: typeof rawCats['reports'] === 'boolean' ? rawCats['reports'] : DEFAULT_QUIET_CATEGORIES.reports,
    proactive: typeof rawCats['proactive'] === 'boolean' ? rawCats['proactive'] : DEFAULT_QUIET_CATEGORIES.proactive,
    approval: typeof rawCats['approval'] === 'boolean' ? rawCats['approval'] : DEFAULT_QUIET_CATEGORIES.approval,
    urgent: typeof rawCats['urgent'] === 'boolean' ? rawCats['urgent'] : DEFAULT_QUIET_CATEGORIES.urgent,
  }
  const onEnd: QuietEndAction = obj.onEnd === 'drop' ? 'drop' : 'digest'
  const rawTz = typeof obj.timezone === 'string' && isValidTimezone(obj.timezone) ? obj.timezone : fallback.timezone
  const start = HHMM_RE.test(fallback.start) ? fallback.start : DEFAULT_QUIET_HOURS.start
  const end = HHMM_RE.test(fallback.end) ? fallback.end : DEFAULT_QUIET_HOURS.end
  return {
    enabled: fallback.enabled,
    start,
    end,
    timezone: isValidTimezone(rawTz) ? rawTz : DEFAULTS.timezone,
    categories,
    onEnd,
  }
}

function sanitizeBriefs(raw: unknown, base: ProactivityBriefs = DEFAULTS.briefs): ProactivityBriefs {
  const merged: ProactivityBriefs = {
    ...base,
    ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as ProactivityBriefs) : {}),
  }
  // Retired redundant evening_brief schedule: daily_digest is the sole evening summary.
  delete merged.evening
  return merged
}

export class ProactivitySettings {
  private readonly db: Db
  private readonly log: Log
  private readonly now: () => number
  private readonly changeListeners = new Set<(next: ProactivityData, prev: ProactivityData) => Promise<void> | void>()
  constructor(db: Db, log: Log, now: () => number = Date.now) { this.db = db; this.log = log; this.now = now }

  onChange(fn: (next: ProactivityData, prev: ProactivityData) => Promise<void> | void): () => void {
    this.changeListeners.add(fn)
    return () => { this.changeListeners.delete(fn) }
  }

  async get(): Promise<ProactivityData> {
    const r = await this.db.query<Record<string, unknown>>(`SELECT * FROM proactivity_settings WHERE id='default'`)
    const row = r.rows[0]
    if (row === undefined) {
      return {
        ...DEFAULTS,
        quietHours: { ...DEFAULTS.quietHours, categories: { ...DEFAULT_QUIET_CATEGORIES } },
        kinds: { ...DEFAULT_KINDS },
        briefs: { ...DEFAULTS.briefs },
      }
    }
    const rawKinds = (row['kinds'] ?? {}) as Record<string, KindRule>
    const timezone = String(row['timezone'] ?? DEFAULTS.timezone)
    const quietStart = String(row['quiet_start'] ?? DEFAULTS.quietStart)
    const quietEnd = String(row['quiet_end'] ?? DEFAULTS.quietEnd)
    const quietEnabled = row['quiet_enabled'] === undefined || row['quiet_enabled'] === null
      ? DEFAULTS.quietEnabled
      : Boolean(row['quiet_enabled'])
    const quietHours = normalizeQuietPolicy(row['quiet_policy'], {
      enabled: quietEnabled,
      start: quietStart,
      end: quietEnd,
      timezone,
    })
    return {
      enabled: Boolean(row['enabled']),
      timezone,
      quietEnabled: quietHours.enabled,
      quietStart: quietHours.start,
      quietEnd: quietHours.end,
      quietMinPriority: Number(row['quiet_min_priority'] ?? DEFAULTS.quietMinPriority),
      quietHours,
      maxWakesPerDay: Number(row['max_wakes_per_day'] ?? DEFAULTS.maxWakesPerDay),
      maxModelTurnsPerDay: Number(row['max_model_turns_per_day'] ?? DEFAULTS.maxModelTurnsPerDay),
      acceptanceReplyTimeoutHours: clampAcceptanceReplyTimeoutHours(
        row['acceptance_reply_timeout_hours'],
        DEFAULTS.acceptanceReplyTimeoutHours,
      ),
      kinds: { ...DEFAULT_KINDS, ...rawKinds },
      briefs: sanitizeBriefs(row['briefs'], DEFAULTS.briefs),
      updatedAt: Number(row['updated_at'] ?? 0),
    }
  }

  async update(patch: ProactivityPatch): Promise<ProactivityData> {
    const cur = await this.get()
    const qPatch = patch.quietHours ?? {}
    const nextTimezone = patch.timezone !== undefined
      ? (isValidTimezone(patch.timezone) ? patch.timezone : cur.timezone)
      : cur.timezone
    const nextQuietEnabled = qPatch.enabled ?? patch.quietEnabled ?? cur.quietHours.enabled
    const rawStart = qPatch.start ?? patch.quietStart ?? cur.quietHours.start
    const rawEnd = qPatch.end ?? patch.quietEnd ?? cur.quietHours.end
    const nextStart = HHMM_RE.test(rawStart) ? rawStart : cur.quietHours.start
    const nextEnd = HHMM_RE.test(rawEnd) ? rawEnd : cur.quietHours.end
    const rawQuietTz = qPatch.timezone !== undefined
      ? qPatch.timezone
      : (patch.timezone !== undefined ? nextTimezone : cur.quietHours.timezone)
    const nextQuietTz = isValidTimezone(rawQuietTz) ? rawQuietTz : nextTimezone
    const nextCategories: Record<QuietCategory, boolean> = {
      ...cur.quietHours.categories,
      ...(qPatch.categories?.reports !== undefined ? { reports: qPatch.categories.reports } : {}),
      ...(qPatch.categories?.proactive !== undefined ? { proactive: qPatch.categories.proactive } : {}),
      ...(qPatch.categories?.approval !== undefined ? { approval: qPatch.categories.approval } : {}),
      ...(qPatch.categories?.urgent !== undefined ? { urgent: qPatch.categories.urgent } : {}),
    }
    const nextOnEnd: QuietEndAction = qPatch.onEnd ?? cur.quietHours.onEnd
    const nextQuietHours: QuietHoursConfig = {
      enabled: nextQuietEnabled,
      start: nextStart,
      end: nextEnd,
      timezone: nextQuietTz,
      categories: nextCategories,
      onEnd: nextOnEnd,
    }
    const quietPolicyJson = {
      timezone: nextQuietHours.timezone,
      categories: nextQuietHours.categories,
      onEnd: nextQuietHours.onEnd,
    }
    const next: ProactivityData = {
      ...cur,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      timezone: nextTimezone,
      quietEnabled: nextQuietHours.enabled,
      quietStart: nextQuietHours.start,
      quietEnd: nextQuietHours.end,
      ...(patch.quietMinPriority !== undefined ? { quietMinPriority: patch.quietMinPriority } : {}),
      quietHours: nextQuietHours,
      ...(patch.maxWakesPerDay !== undefined ? { maxWakesPerDay: patch.maxWakesPerDay } : {}),
      ...(patch.maxModelTurnsPerDay !== undefined ? { maxModelTurnsPerDay: patch.maxModelTurnsPerDay } : {}),
      acceptanceReplyTimeoutHours: patch.acceptanceReplyTimeoutHours !== undefined
        ? clampAcceptanceReplyTimeoutHours(patch.acceptanceReplyTimeoutHours, cur.acceptanceReplyTimeoutHours)
        : cur.acceptanceReplyTimeoutHours,
      kinds: { ...cur.kinds, ...(patch.kinds ?? {}) },
      briefs: sanitizeBriefs(patch.briefs, cur.briefs),
      updatedAt: this.now(),
    }
    await this.db.query(
      `INSERT INTO proactivity_settings(id,enabled,timezone,quiet_enabled,quiet_start,quiet_end,quiet_min_priority,quiet_policy,max_wakes_per_day,max_model_turns_per_day,acceptance_reply_timeout_hours,kinds,briefs,updated_at)
       VALUES('default',$1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11::jsonb,$12::jsonb,$13)
       ON CONFLICT (id) DO UPDATE SET
         enabled=EXCLUDED.enabled,
         timezone=EXCLUDED.timezone,
         quiet_enabled=EXCLUDED.quiet_enabled,
         quiet_start=EXCLUDED.quiet_start,
         quiet_end=EXCLUDED.quiet_end,
         quiet_min_priority=EXCLUDED.quiet_min_priority,
         quiet_policy=EXCLUDED.quiet_policy,
         max_wakes_per_day=EXCLUDED.max_wakes_per_day,
         max_model_turns_per_day=EXCLUDED.max_model_turns_per_day,
         acceptance_reply_timeout_hours=EXCLUDED.acceptance_reply_timeout_hours,
         kinds=EXCLUDED.kinds,
         briefs=EXCLUDED.briefs,
         updated_at=EXCLUDED.updated_at`,
      [
        next.enabled,
        next.timezone,
        next.quietEnabled,
        next.quietStart,
        next.quietEnd,
        next.quietMinPriority,
        JSON.stringify(quietPolicyJson),
        next.maxWakesPerDay,
        next.maxModelTurnsPerDay,
        next.acceptanceReplyTimeoutHours,
        JSON.stringify(next.kinds),
        JSON.stringify(next.briefs),
        next.updatedAt,
      ],
    )
    for (const fn of this.changeListeners) {
      try {
        await fn(next, cur)
      } catch (err) {
        this.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'proactivity onChange listener failed')
      }
    }
    return next
  }

  kindRule(s: ProactivityData, kind: string): KindRule { return { ...(DEFAULT_KINDS[kind] ?? {}), ...(s.kinds[kind] ?? {}) } }

  /** Count Chief-targeted non-dropped wakes created in the current local day (excludes Project Bot internal wakes). */
  async wakesToday(s: ProactivityData): Promise<number> {
    const today = localParts(this.now(), s.timezone).date
    const start = localDayStart(today, s.timezone), end = localDayStart(nextDate(today), s.timezone)
    const r = await this.db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM chief_wakes WHERE target_agent_id IS NULL AND status <> 'dropped' AND created_at >= $1 AND created_at < $2`,
      [start, end],
    )
    return Number(r.rows[0]?.n ?? 0)
  }

  /** P2-3: Chief-targeted model turns actually handed to the Chief today (acked Chief wakes, excluding Project Bot wakes). */
  async modelTurnsToday(s: ProactivityData): Promise<number> {
    const today = localParts(this.now(), s.timezone).date
    const start = localDayStart(today, s.timezone), end = localDayStart(nextDate(today), s.timezone)
    const r = await this.db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM chief_wakes WHERE target_agent_id IS NULL AND status='acked' AND acked_at >= $1 AND acked_at < $2`,
      [start, end],
    )
    return Number(r.rows[0]?.n ?? 0)
  }

  /** Evaluate quiet-hours policy for a message/wake/push at epoch `at`. */
  evaluateQuiet(s: ProactivityData, at: number, ctx: QuietEvalContext = {}): QuietDecision {
    return evaluateQuietHours(s, at, ctx)
  }

  /** If the wake/push should be silenced at `at`, return the quiet-end epoch; else return `at`. */
  deferForQuiet(s: ProactivityData, at: number, priority: number, ctx: Omit<QuietEvalContext, 'priority'> = {}): number {
    return evaluateQuietHours(s, at, { ...ctx, priority }).releaseAt
  }
}
