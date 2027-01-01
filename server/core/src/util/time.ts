/**
 * Pure IANA timezone and calendar-period helpers shared across analytics, chief, digest, and reports.
 * Zero domain or database dependencies.
 */

const pad = (n: number): string => String(n).padStart(2, '0')
const dateKey = (y: number, m: number, d: number): string => `${y}-${pad(m)}-${pad(d)}`
const dateFromKey = (key: string): { y: number; m: number; d: number } => {
  const [y, m, d] = key.split('-').map(Number)
  return { y: y as number, m: m as number, d: d as number }
}

/**
 * `Intl.DateTimeFormat` construction costs tens of microseconds and dominated hot loops (per usage row, per wake,
 * per digest entry). Formatters are immutable, so they are cached per (shape, timeZone). An invalid zone still throws
 * from the constructor and is never cached.
 */
const FMT_CACHE_MAX = 64
const fmtCache = new Map<string, Intl.DateTimeFormat>()
export function cachedDateTimeFormat(shape: 'minute' | 'second', timeZone: string): Intl.DateTimeFormat {
  const key = `${shape}\u0000${timeZone}`
  let fmt = fmtCache.get(key)
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-CA', shape === 'second'
      ? { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }
      : { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    if (fmtCache.size >= FMT_CACHE_MAX) fmtCache.clear()
    fmtCache.set(key, fmt)
  }
  return fmt
}

/** Local wall-clock parts in an IANA timezone. */
export function localParts(now: number, timeZone: string): { date: string; time: string; hour: number; minute: number } {
  const p = cachedDateTimeFormat('minute', timeZone).formatToParts(new Date(now))
  const get = (type: string): number => Number(p.find((x) => x.type === type)?.value ?? 0)
  const hour = get('hour') % 24
  const minute = get('minute')
  return { date: dateKey(get('year'), get('month'), get('day')), time: `${pad(hour)}:${pad(minute)}`, hour, minute }
}

/** Epoch ms of local midnight for a `YYYY-MM-DD` in an IANA timezone (DST-safe even when 00:00 is skipped). */
export function localDayStart(date: string, timeZone: string): number {
  const { y, m, d } = dateFromKey(date)
  const base = Date.UTC(y, m - 1, d)
  let guess = base
  const fmt = cachedDateTimeFormat('second', timeZone)
  let prevDelta = 0
  for (let i = 0; i < 6; i++) {
    const p = fmt.formatToParts(new Date(guess))
    const get = (type: string): number => Number(p.find((x) => x.type === type)?.value ?? 0)
    const reconstructed = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'))
    const delta = base - reconstructed
    if (delta === 0) return guess
    // Midnight DST spring-forward (e.g. 00:00 jumps directly to 01:00): `guess` oscillates around the gap;
    // return the first instant belonging to `date` (where reconstructed > base).
    if (i > 0 && Math.sign(delta) !== Math.sign(prevDelta) && Math.abs(delta) === Math.abs(prevDelta)) {
      return delta < 0 ? guess : guess + delta
    }
    prevDelta = delta
    guess += delta
  }
  return guess
}

/** Epoch ms of a local wall-clock `YYYY-MM-DD HH:mm` in an IANA timezone (DST-safe). */
export function localDateTimeMs(date: string, hour: number, minute: number, timeZone: string): number {
  const { y, m, d } = dateFromKey(date)
  const base = Date.UTC(y, m - 1, d, hour, minute, 0)
  let guess = base
  const fmt = cachedDateTimeFormat('second', timeZone)
  let prevDelta = 0
  for (let i = 0; i < 6; i++) {
    const p = fmt.formatToParts(new Date(guess))
    const get = (type: string): number => Number(p.find((x) => x.type === type)?.value ?? 0)
    const reconstructed = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'))
    const delta = base - reconstructed
    if (delta === 0) return guess
    if (i > 0 && Math.sign(delta) !== Math.sign(prevDelta) && Math.abs(delta) === Math.abs(prevDelta)) {
      return delta < 0 ? guess : guess + delta
    }
    prevDelta = delta
    guess += delta
  }
  return guess
}

export function nextDate(date: string): string {
  const { y, m, d } = dateFromKey(date)
  const n = new Date(Date.UTC(y, m - 1, d + 1))
  return dateKey(n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate())
}

export function prevDate(date: string): string {
  const { y, m, d } = dateFromKey(date)
  const n = new Date(Date.UTC(y, m - 1, d - 1))
  return dateKey(n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate())
}

/** ISO-8601 week key (`YYYY-Www`) for a `YYYY-MM-DD` date. */
export function isoWeekKey(date: string): string {
  const { y, m, d } = dateFromKey(date)
  const dt = new Date(Date.UTC(y, m - 1, d))
  const dayNum = dt.getUTCDay() || 7
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum)
  const isoYear = dt.getUTCFullYear()
  const yearStart = new Date(Date.UTC(isoYear, 0, 1))
  const weekNo = Math.ceil((((dt.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7)
  return `${String(isoYear)}-W${pad(weekNo)}`
}

/** Monday..Sunday (7 `YYYY-MM-DD` dates) of the ISO week containing `date`. */
export function isoWeekDates(date: string): string[] {
  const { y, m, d } = dateFromKey(date)
  const dt = new Date(Date.UTC(y, m - 1, d))
  const dayNum = dt.getUTCDay() || 7
  const mon = new Date(Date.UTC(y, m - 1, d - (dayNum - 1)))
  const out: string[] = []
  for (let i = 0; i < 7; i++) {
    const cur = new Date(mon.getTime() + i * 86_400_000)
    out.push(dateKey(cur.getUTCFullYear(), cur.getUTCMonth() + 1, cur.getUTCDate()))
  }
  return out
}

export function monthKey(date: string): string { return date.slice(0, 7) }

export function isLastDayOfMonth(date: string): boolean { return nextDate(date).slice(0, 7) !== date.slice(0, 7) }

/** All `YYYY-MM-DD` dates in the month of `date` (1st .. last day). */
export function monthRangeDates(date: string): string[] {
  const ym = monthKey(date)
  const out: string[] = []
  let cur = `${ym}-01`
  while (cur.slice(0, 7) === ym) {
    out.push(cur)
    cur = nextDate(cur)
  }
  return out
}

export const journalDayPath = (date: string): string => `journal/${date.slice(0, 4)}/${date.slice(5, 7)}/${date}`
export const journalWeekPath = (weekKey: string): string => `journal/${weekKey.slice(0, 4)}/${weekKey}`
export const journalMonthPath = (ym: string): string => `journal/${ym.slice(0, 4)}/${ym}`
