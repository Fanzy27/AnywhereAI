/**
 * Pure helpers & types for Settings → Notifications → Quiet hours (静默时间).
 * Zero React/DOM imports so it can be unit-tested directly with `node --test`.
 */

export type QuietCategory = 'reports' | 'proactive' | 'approval' | 'urgent'
export type QuietEndAction = 'digest' | 'drop'

export const QUIET_CATEGORIES: readonly QuietCategory[] = ['reports', 'proactive', 'approval', 'urgent']

export interface QuietHoursConfig {
  enabled: boolean
  start: string
  end: string
  timezone: string
  categories: Record<QuietCategory, boolean>
  onEnd: QuietEndAction
}

export const ACCEPTANCE_REPLY_TIMEOUT_DEFAULT_HOURS = 4
export const ACCEPTANCE_REPLY_TIMEOUT_MIN_HOURS = 1
export const ACCEPTANCE_REPLY_TIMEOUT_MAX_HOURS = 24

export function clampAcceptanceReplyTimeoutHours(raw: unknown, fallback = ACCEPTANCE_REPLY_TIMEOUT_DEFAULT_HOURS): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(ACCEPTANCE_REPLY_TIMEOUT_MAX_HOURS, Math.max(ACCEPTANCE_REPLY_TIMEOUT_MIN_HOURS, Math.round(n)))
}

export interface ProactivitySettingsView {
  enabled: boolean
  timezone?: string
  quietEnabled?: boolean
  quietStart: string
  quietEnd: string
  quietMinPriority?: number
  quietHours?: Partial<QuietHoursConfig> & { categories?: Partial<Record<QuietCategory, boolean>> }
  maxWakesPerDay: number
  acceptanceReplyTimeoutHours?: number
  kinds: Record<string, { leadMin?: number; enabled?: boolean }>
  briefs?: Record<string, { enabled?: boolean; time?: string; weekday?: number; dayOfMonth?: 'last' | number }>
}

export const DEFAULT_QUIET_CATEGORIES: Record<QuietCategory, boolean> = {
  reports: true,
  proactive: true,
  approval: false,
  urgent: false,
}

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/

export function isValidTimezone(tz: string): boolean {
  const trimmed = typeof tz === 'string' ? tz.trim() : ''
  if (!trimmed) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed })
    return true
  } catch {
    return false
  }
}

export function detectLocalTimezone(fallback = 'Asia/Shanghai'): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof tz === 'string' && isValidTimezone(tz) ? tz.trim() : fallback
  } catch {
    return fallback
  }
}

export function parseHhmmMinutes(hhmm: string): number {
  const trimmed = typeof hhmm === 'string' ? hhmm.trim() : ''
  if (!HHMM_RE.test(trimmed)) return 0
  return Number(trimmed.slice(0, 2)) * 60 + Number(trimmed.slice(3, 5))
}

function pickValidTimezone(...candidates: (string | undefined)[]): string {
  for (const c of candidates) {
    if (typeof c === 'string' && isValidTimezone(c)) return c.trim()
  }
  return 'Asia/Shanghai'
}

export function normalizeQuietHours(
  pro: Pick<ProactivitySettingsView, 'timezone' | 'quietEnabled' | 'quietStart' | 'quietEnd' | 'quietHours'> | null | undefined,
  fallbackTz = 'Asia/Shanghai',
): QuietHoursConfig {
  const qh = pro?.quietHours
  const enabled = typeof qh?.enabled === 'boolean'
    ? qh.enabled
    : (typeof pro?.quietEnabled === 'boolean' ? pro.quietEnabled : true)
  const rawStart = (qh?.start ?? pro?.quietStart ?? '23:00').trim()
  const rawEnd = (qh?.end ?? pro?.quietEnd ?? '07:30').trim()
  const start = HHMM_RE.test(rawStart) ? rawStart : '23:00'
  const end = HHMM_RE.test(rawEnd) ? rawEnd : '07:30'
  const timezone = pickValidTimezone(qh?.timezone, pro?.timezone, fallbackTz)
  const categories: Record<QuietCategory, boolean> = {
    reports: typeof qh?.categories?.reports === 'boolean' ? qh.categories.reports : DEFAULT_QUIET_CATEGORIES.reports,
    proactive: typeof qh?.categories?.proactive === 'boolean' ? qh.categories.proactive : DEFAULT_QUIET_CATEGORIES.proactive,
    approval: typeof qh?.categories?.approval === 'boolean' ? qh.categories.approval : DEFAULT_QUIET_CATEGORIES.approval,
    urgent: typeof qh?.categories?.urgent === 'boolean' ? qh.categories.urgent : DEFAULT_QUIET_CATEGORIES.urgent,
  }
  const onEnd: QuietEndAction = qh?.onEnd === 'drop' ? 'drop' : 'digest'
  return { enabled, start, end, timezone, categories, onEnd }
}

export interface QuietRangeSummary {
  kind: 'disabled' | 'equal' | 'same_day' | 'cross_midnight'
  active: boolean
  durationMinutes: number
}

export function describeQuietRange(cfg: Pick<QuietHoursConfig, 'enabled' | 'start' | 'end'>): QuietRangeSummary {
  if (!cfg.enabled) return { kind: 'disabled', active: false, durationMinutes: 0 }
  const s = typeof cfg.start === 'string' ? cfg.start.trim() : ''
  const e = typeof cfg.end === 'string' ? cfg.end.trim() : ''
  if (!HHMM_RE.test(s) || !HHMM_RE.test(e)) {
    return { kind: 'disabled', active: false, durationMinutes: 0 }
  }
  const startMin = parseHhmmMinutes(s)
  const endMin = parseHhmmMinutes(e)
  if (startMin === endMin) return { kind: 'equal', active: false, durationMinutes: 0 }
  if (startMin < endMin) return { kind: 'same_day', active: true, durationMinutes: endMin - startMin }
  return { kind: 'cross_midnight', active: true, durationMinutes: 24 * 60 - startMin + endMin }
}

function localMinutesInTimezone(atMs: number, timezone: string): number {
  const tz = isValidTimezone(timezone) ? timezone.trim() : detectLocalTimezone()
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(atMs))
  const hourRaw = Number(parts.find((p) => p.type === 'hour')?.value ?? '0')
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
  const hour = hourRaw === 24 ? 0 : hourRaw
  return hour * 60 + minute
}

/**
 * Evaluates whether `atMs` falls inside the configured quiet window in `cfg.timezone`.
 * Uses half-open interval `[start, end)` semantics matching the Hub proactivity engine.
 */
export function isQuietWindowActive(
  cfg: Pick<QuietHoursConfig, 'enabled' | 'start' | 'end' | 'timezone'>,
  atMs = Date.now(),
): boolean {
  const range = describeQuietRange(cfg)
  if (!range.active) return false
  const startMin = parseHhmmMinutes(cfg.start)
  const endMin = parseHhmmMinutes(cfg.end)
  const nowMin = localMinutesInTimezone(atMs, cfg.timezone)
  if (range.kind === 'same_day') return nowMin >= startMin && nowMin < endMin
  return nowMin >= startMin || nowMin < endMin
}

/**
 * Returns true if a notification/reminder in `category` should be silenced at `atMs`.
 */
export function shouldSilenceInQuietHours(
  cfg: Pick<QuietHoursConfig, 'enabled' | 'start' | 'end' | 'timezone' | 'categories'>,
  category: QuietCategory | string,
  atMs = Date.now(),
): boolean {
  if (!isQuietWindowActive(cfg, atMs)) return false
  const key = category as QuietCategory
  if (cfg.categories && typeof cfg.categories[key] === 'boolean') return cfg.categories[key]
  return Boolean(DEFAULT_QUIET_CATEGORIES[key])
}

export function buildQuietPatch(patch: {
  enabled?: boolean
  start?: string
  end?: string
  timezone?: string
  categories?: Partial<Record<QuietCategory, boolean>>
  onEnd?: QuietEndAction
}): Record<string, unknown> {
  const quietHours: Record<string, unknown> = {}
  const body: Record<string, unknown> = { quietHours }
  if (patch.enabled !== undefined) {
    quietHours['enabled'] = patch.enabled
    body['quietEnabled'] = patch.enabled
  }
  if (patch.start !== undefined) {
    quietHours['start'] = patch.start
    body['quietStart'] = patch.start
  }
  if (patch.end !== undefined) {
    quietHours['end'] = patch.end
    body['quietEnd'] = patch.end
  }
  if (patch.timezone !== undefined) {
    quietHours['timezone'] = patch.timezone
  }
  if (patch.categories !== undefined) {
    quietHours['categories'] = patch.categories
  }
  if (patch.onEnd !== undefined) {
    quietHours['onEnd'] = patch.onEnd
  }
  return body
}
