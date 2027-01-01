/**
 * Shared IANA-Timezone-Aware Vixie 5-Field Cron Evaluator (`min hour dom month dow`).
 *
 * Used identically by `Rules` (`chief/rules.ts`) and `PluginSchedulerService` (`kernel/plugins/scheduler.ts`)
 * so scheduled wakes, proactive rules, plugin jobs, and Bot template triggers share one exact
 * timezone semantics (Vixie OR when both dom and dow are restricted, `dow=7` -> Sunday `0`).
 *
 * Zero database or domain dependencies.
 */
import { localParts } from './time.ts'

export interface ParsedCronSpec {
  readonly raw: string
  readonly minutes: ReadonlySet<number>
  readonly hours: ReadonlySet<number>
  readonly daysOfMonth: ReadonlySet<number>
  readonly months: ReadonlySet<number>
  readonly daysOfWeek: ReadonlySet<number>
  readonly domRestricted: boolean
  readonly dowRestricted: boolean
}

function parseCronField(expr: string, min: number, max: number, normalizeDow = false): Set<number> | null {
  const out = new Set<number>()
  const trimmed = expr.trim()
  if (!trimmed) return null
  for (const part of trimmed.split(',')) {
    const p = part.trim()
    if (!p) return null
    let step = 1
    let range = p
    if (p.includes('/')) {
      const segments = p.split('/')
      if (segments.length !== 2) return null
      range = segments[0]!.trim()
      const stepStr = segments[1]!.trim()
      if (!/^\d+$/.test(stepStr)) return null
      const stepNum = Number(stepStr)
      if (!Number.isInteger(stepNum) || stepNum < 1 || stepNum > max) return null
      step = stepNum
    }
    let start: number
    let end: number
    if (range === '*') {
      start = min
      end = max
    } else if (range.includes('-')) {
      const bounds = range.split('-')
      if (bounds.length !== 2) return null
      const startStr = bounds[0]!.trim()
      const endStr = bounds[1]!.trim()
      if (!/^\d+$/.test(startStr) || !/^\d+$/.test(endStr)) return null
      start = Number(startStr)
      end = Number(endStr)
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) return null
    } else {
      if (!/^\d+$/.test(range)) return null
      const val = Number(range)
      if (!Number.isInteger(val) || val < min || val > max) return null
      start = val
      end = p.includes('/') ? max : val
    }
    for (let v = start; v <= end; v += step) {
      out.add(normalizeDow && v === 7 ? 0 : v)
    }
  }
  return out.size > 0 ? out : null
}

/** Parse a standard 5-field cron expression (`min hour dom month dow`). Returns `null` if invalid. */
export function parseCronExpression(expr: string): ParsedCronSpec | null {
  if (typeof expr !== 'string') return null
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) return null
  const [minExpr, hourExpr, domExpr, monthExpr, dowExpr] = fields as [string, string, string, string, string]
  const minutes = parseCronField(minExpr, 0, 59)
  const hours = parseCronField(hourExpr, 0, 23)
  const daysOfMonth = parseCronField(domExpr, 1, 31)
  const months = parseCronField(monthExpr, 1, 12)
  const daysOfWeek = parseCronField(dowExpr, 0, 7, true)
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) return null
  return {
    raw: expr.trim(),
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domRestricted: domExpr.trim() !== '*',
    dowRestricted: dowExpr.trim() !== '*',
  }
}

/** Resolve `(year, month 1..12, day 1..31, hour 0..23, minute 0..59, dow 0..6, minuteKey)` in `timeZone`. */
export function localCronClock(now: number, timeZone: string): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  dow: number
  minuteKey: string
} {
  let tz = timeZone
  try {
    localParts(now, tz)
  } catch {
    tz = 'UTC'
  }
  const lp = localParts(now, tz)
  const [yStr, mStr, dStr] = lp.date.split('-')
  const year = Number(yStr)
  const month = Number(mStr)
  const day = Number(dStr)
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  return {
    year,
    month,
    day,
    hour: lp.hour,
    minute: lp.minute,
    dow,
    minuteKey: `${lp.date}T${lp.time}`,
  }
}

/** True iff `spec` matches `now` in the specified IANA `timeZone` (Vixie dom/dow OR semantics). */
export function matchesCronInTimezone(spec: ParsedCronSpec, now: number, timeZone = 'UTC'): boolean {
  const clk = localCronClock(now, timeZone)
  if (!spec.minutes.has(clk.minute)) return false
  if (!spec.hours.has(clk.hour)) return false
  if (!spec.months.has(clk.month)) return false
  const domOk = spec.daysOfMonth.has(clk.day)
  const dowOk = spec.daysOfWeek.has(clk.dow)
  if (spec.domRestricted && spec.dowRestricted) {
    return domOk || dowOk
  }
  return domOk && dowOk
}

/**
 * Estimate minimum firing interval (in minutes) of a 5-field cron expression across a 24h window.
 * Used to enforce minimum frequency floors (e.g., >= 5 minutes for third-party plugin triggers).
 */
export function minCronIntervalMinutes(spec: ParsedCronSpec): number {
  if (spec.minutes.size >= 60) return 1
  const mins = [...spec.minutes].sort((a, b) => a - b)
  if (mins.length <= 1) {
    const hrs = [...spec.hours].sort((a, b) => a - b)
    if (hrs.length <= 1) return 24 * 60
    let minHrGap = 24
    for (let i = 1; i < hrs.length; i++) minHrGap = Math.min(minHrGap, hrs[i]! - hrs[i - 1]!)
    minHrGap = Math.min(minHrGap, 24 - hrs[hrs.length - 1]! + hrs[0]!)
    return minHrGap * 60
  }
  let minGap = 60
  for (let i = 1; i < mins.length; i++) {
    minGap = Math.min(minGap, mins[i]! - mins[i - 1]!)
  }
  // Wrap-around gap if consecutive hours can both fire.
  const hrs = [...spec.hours].sort((a, b) => a - b)
  let hasAdjacentHours = false
  for (let i = 1; i < hrs.length; i++) {
    if (hrs[i]! - hrs[i - 1]! === 1) {
      hasAdjacentHours = true
      break
    }
  }
  if (!hasAdjacentHours && hrs.length > 0 && hrs[0] === 0 && hrs[hrs.length - 1] === 23) {
    hasAdjacentHours = true
  }
  if (hasAdjacentHours) {
    minGap = Math.min(minGap, 60 - mins[mins.length - 1]! + mins[0]!)
  }
  return Math.max(1, minGap)
}
