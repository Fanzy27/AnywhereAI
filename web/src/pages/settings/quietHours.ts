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

export function detectLocalTimezone(fallback = 'Asia/Shanghai'): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof tz === 'string' && tz.trim() !== '' ? tz : fallback
  } catch {
    return fallback
  }
}

export function parseHhmmMinutes(hhmm: string): number {
  if (!HHMM_RE.test(hhmm)) return 0
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))
}

export function normalizeQuietHours(
  pro: Pick<ProactivitySettingsView, 'timezone' | 'quietEnabled' | 'quietStart' | 'quietEnd' | 'quietHours'> | null | undefined,
  fallbackTz = 'Asia/Shanghai',
): QuietHoursConfig {
  const qh = pro?.quietHours
  const enabled = typeof qh?.enabled === 'boolean'
    ? qh.enabled
    : (typeof pro?.quietEnabled === 'boolean' ? pro.quietEnabled : true)
  const rawStart = qh?.start ?? pro?.quietStart ?? '23:00'
  const rawEnd = qh?.end ?? pro?.quietEnd ?? '07:30'
  const start = HHMM_RE.test(rawStart) ? rawStart : '23:00'
  const end = HHMM_RE.test(rawEnd) ? rawEnd : '07:30'
  const timezone = qh?.timezone || pro?.timezone || fallbackTz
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
  const startMin = parseHhmmMinutes(cfg.start)
  const endMin = parseHhmmMinutes(cfg.end)
  if (startMin === endMin) return { kind: 'equal', active: false, durationMinutes: 0 }
  if (startMin < endMin) return { kind: 'same_day', active: true, durationMinutes: endMin - startMin }
  return { kind: 'cross_midnight', active: true, durationMinutes: 24 * 60 - startMin + endMin }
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
