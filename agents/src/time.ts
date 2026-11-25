// Per-turn time context for the Chief. Own work (2026-11-25 personal-AI UX round).
//
// Without it the model only knows the server clock (UTC on a VPS) and asks the user "what is today's date and time
// zone?" before writing a diary or a todo. The line below is injected at the first step of every Chief turn as a hidden
// context message (source kind `anywhere-time`; the runtime projector keeps non-user sources out of the transcript).
// The text must keep starting with TIME_CONTEXT_PREFIX: the platform contract (runtime/platform-prompt.mjs) names it.

export const TIME_SOURCE_KIND = 'anywhere-time'
export const TIME_CONTEXT_PREFIX = '[当前时间]'

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** A valid IANA zone, or undefined. */
export function validTimeZone(zone: unknown): string | undefined {
  if (typeof zone !== 'string' || zone.trim() === '') return undefined
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone.trim() })
    return zone.trim()
  } catch {
    return undefined
  }
}

/** The user's local wall clock in `timeZone`. */
export function localParts(now: Date, timeZone: string): { date: string; time: string; weekday: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(now).map((p) => [p.type, p.value]))
  const date = `${parts['year']}-${parts['month']}-${parts['day']}`
  const weekday = WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()] ?? ''
  return { date, time: `${parts['hour']}:${parts['minute']}`, weekday }
}

/** The hidden context line for one turn. */
export function timeContextLine(now: Date, timeZone: string): string {
  const { date, time, weekday } = localParts(now, timeZone)
  return `${TIME_CONTEXT_PREFIX} 用户本地时间 ${date}（${weekday}）${time}，时区 ${timeZone}。"今天""明天""周五""下周二"等相对日期都按这个时间换算；这条是系统上下文，不是用户的话。`
}

/**
 * Resolves the user's time zone: the Core setting the user edits in the app (proactivity settings) wins, then the
 * operator's `AA_USER_TIMEZONE`, then the host zone. The Core answer is cached for `ttlMs`; a failed lookup keeps the
 * previous answer and never blocks the turn.
 */
export class TimeZoneSource {
  private cached: { zone: string; at: number } | undefined
  private readonly lookup: (signal?: AbortSignal) => Promise<string | undefined>
  private readonly fallback: string | undefined
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(lookup: (signal?: AbortSignal) => Promise<string | undefined>, fallback: string | undefined, ttlMs = 10 * 60_000, now: () => number = Date.now) {
    this.lookup = lookup
    this.fallback = fallback
    this.ttlMs = ttlMs
    this.now = now
  }

  async zone(signal?: AbortSignal): Promise<string> {
    const at = this.now()
    if (this.cached !== undefined && at - this.cached.at < this.ttlMs) return this.cached.zone
    const fromCore = validTimeZone(await this.lookup(signal).catch(() => undefined))
    const zone = fromCore ?? this.cached?.zone ?? validTimeZone(this.fallback) ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    if (fromCore !== undefined) this.cached = { zone, at }
    return zone
  }
}
