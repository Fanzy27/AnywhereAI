// Date helpers, overlap layout, calendar sync validation, and a forgiving natural-language time parser for the calendar page.
import type { CalEvent } from '../../data/types'
import type {
  CalSyncDirection,
  CalendarConflictSide,
  CreateCalendarConnectionInput,
} from '../../lib/api/calendarSync'

export interface Item {
  id: string
  title: string
  start: Date
  end: Date
  allDay: boolean
  status: 'confirmed' | 'pending' | 'cancelled'
  project?: string
  people?: string[]
  location?: string
  syncedTo?: string
  by: 'human' | 'agent' | 'sync'
  reminder?: string
  local?: boolean
  conflictWith?: string
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MAX_EPOCH_MS = 8.64e15

/**
 * Store timestamps are local `YYYY-MM-DDTHH:mm:ss` strings (or date-only `YYYY-MM-DD`).
 * Date-only ISO strings are parsed explicitly as local midnight so UTC-offset timezones never shift the day.
 */
export const parseStoreISO = (s: string): Date => {
  const trimmed = s.trim()
  const m = DATE_ONLY_RE.exec(trimmed)
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), day = Number(m[3])
    const dt = new Date(y, mo - 1, day, 0, 0, 0, 0)
    if (dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === day) return dt
    return new Date(Number.NaN)
  }
  return new Date(trimmed)
}

/** Convert an epoch ms value to ISO string safely, returning `null` for non-positive, NaN, or out-of-range values. */
export const safeIsoFromMs = (ms: number | null | undefined): string | null => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0 || Math.abs(ms) > MAX_EPOCH_MS) return null
  const dt = new Date(ms)
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString()
}

export const toItem = (e: CalEvent): Item => ({
  id: e.id, title: e.title, start: parseStoreISO(e.start), end: parseStoreISO(e.end), allDay: !!e.allDay, status: e.status,
  project: e.project, people: e.people, location: e.location, syncedTo: e.syncedTo, by: e.by, reminder: e.reminder, local: e.local,
  ...(e.conflictWith ? { conflictWith: e.conflictWith } : {}),
})

/** Parse comma / Chinese-comma separated attendees into a deduplicated trimmed array (or undefined if empty). */
export function parsePeopleInput(raw: string): string[] | undefined {
  const parts = raw
    .split(/[,，、;；\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (!parts.length) return undefined
  return Array.from(new Set(parts))
}

/** Clamp & snap a bottom-edge resize duration to 15-min increments within [15, 1440 - startMin]. */
export function computeResizedDuration(startMin: number, origDurMin: number, deltaPx: number, gridHeightPx: number): number {
  const safeHeight = Math.max(1, gridHeightPx)
  const rawDur = origDurMin + (deltaPx / safeHeight) * 1440
  const maxDur = Math.max(15, 1440 - startMin)
  return Math.max(15, Math.min(maxDur, snap15(rawDur)))
}

export const DAY_MS = 86400000
export const startOfDay = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x }
export const addDays = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x }
export const nextDayStart = (d: Date) => startOfDay(addDays(d, 1))
export const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
/** Monday-based week start. */
export const mondayOf = (d: Date) => { const x = startOfDay(d); const dow = (x.getDay() + 6) % 7; return addDays(x, -dow) }
export const minutesOfDay = (d: Date) => d.getHours() * 60 + d.getMinutes()
export const at = (day: Date, minutes: number) => { const x = startOfDay(day); x.setMinutes(minutes, 0, 0); return x }
export const pad = (n: number) => String(n).padStart(2, '0')
export const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
export const ymdStr = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
export const snap15 = (min: number) => Math.round(min / 15) * 15

/**
 * Does the event touch this calendar day?
 * Handles DST-length days via `nextDayStart`, zero-duration point events (including 00:00),
 * inclusive all-day ends (`23:59`), and exclusive midnight ends (`nextDay 00:00`) without bleeding.
 */
export const onDay = (it: Item, day: Date) => {
  const s = it.start.getTime(), e = it.end.getTime()
  if (Number.isNaN(s) || Number.isNaN(e)) return false
  const a = startOfDay(day).getTime(), b = nextDayStart(day).getTime()
  if (e <= s) return s >= a && s < b
  return s < b && e > a
}

/**
 * Strict symmetric time-overlap check for non-all-day events.
 * Back-to-back touching events (`10:00–11:00` & `11:00–12:00`, or `10:00–11:00` & `11:00–11:00`) NEVER conflict.
 * Point/zero-duration events conflict when they fall at/within `[start, end)` of another event or share an exact instant.
 */
export const overlaps = (a: Item, b: Item) => {
  if (a.allDay || b.allDay || a.id === b.id) return false
  const as = a.start.getTime(), ae = a.end.getTime()
  const bs = b.start.getTime(), be = b.end.getTime()
  if (Number.isNaN(as) || Number.isNaN(ae) || Number.isNaN(bs) || Number.isNaN(be)) return false
  const aPoint = ae <= as, bPoint = be <= bs
  if (aPoint && bPoint) return as === bs
  if (aPoint) return as >= bs && as < be
  if (bPoint) return bs >= as && bs < ae
  return as < be && bs < ae
}

/** id → events it overlaps with. Cancelled and all-day events never conflict. */
export function conflictMap(items: Item[]): Map<string, Item[]> {
  const live = items.filter((i) => i.status !== 'cancelled' && !i.allDay)
  const m = new Map<string, Item[]>()
  for (const a of live) { const hits = live.filter((b) => overlaps(a, b)); if (hits.length) m.set(a.id, hits) }
  return m
}

/** Side-by-side columns for overlapping events (classic cluster layout, safe for zero-duration, inverted & pre-1970 events). */
export function layoutDay(list: Item[]) {
  const valid = list.filter((it) => !Number.isNaN(it.start.getTime()) && !Number.isNaN(it.end.getTime()))
  const effectiveEnd = (it: Item) => Math.max(+it.start + 1, +it.end)
  const s = [...valid].sort((a, b) => +a.start - +b.start || effectiveEnd(b) - effectiveEnd(a))
  const out: { item: Item; col: number; cols: number }[] = []
  let cluster: { item: Item; col: number }[] = []
  let clusterEnd = -Infinity
  let colEnds: number[] = []
  const flush = () => {
    const cols = colEnds.length
    cluster.forEach((c) => out.push({ ...c, cols }))
    cluster = []
    colEnds = []
    clusterEnd = -Infinity
  }
  for (const it of s) {
    const startMs = +it.start
    const endMs = effectiveEnd(it)
    if (cluster.length && startMs >= clusterEnd) flush()
    let col = colEnds.findIndex((e) => e <= startMs)
    if (col < 0) { col = colEnds.length; colEnds.push(-Infinity) }
    colEnds[col] = endMs
    cluster.push({ item: it, col })
    clusterEnd = Math.max(clusterEnd, endMs)
  }
  flush()
  return out
}

/** Earliest later slot (15-min grid) in which `it` would not overlap anything else. */
export function suggestSlot(it: Item, all: Item[]): Date | null {
  if (it.allDay || Number.isNaN(it.start.getTime()) || Number.isNaN(it.end.getTime())) return null
  const others = all.filter((o) => o.id !== it.id && o.status !== 'cancelled' && !o.allDay)
  const dur = Math.max(0, it.end.getTime() - it.start.getTime())
  const hits = others.filter((o) => overlaps(it, o))
  let t = hits.length ? Math.max(...hits.map((h) => h.end.getTime())) : it.start.getTime()
  const limit = at(it.start, 21 * 60).getTime()
  for (; t <= limit; t += 15 * 60000) {
    const cand = { ...it, start: new Date(t), end: new Date(t + dur) }
    if (!others.some((o) => overlaps(cand, o))) return cand.start
  }
  return null
}

/* ---------------- external calendar sync validation & conflict diff helpers ---------------- */

export function normalizeSyncUrl(raw: string): string {
  const s = raw.trim()
  if (/^webcals?:\/\//i.test(s)) return s.replace(/^webcals?:\/\//i, 'https://')
  return s
}

/** Matches Core `http-guard.ts`: https:// or loopback http:// only, and NEVER allows embedded credentials (`user:pass@`). */
export function isValidCalUrl(raw: string): boolean {
  const norm = normalizeSyncUrl(raw)
  if (!norm) return false
  try {
    const u = new URL(norm)
    if (u.username || u.password) return false
    if (u.protocol === 'https:') return Boolean(u.hostname)
    if (u.protocol === 'http:') return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]'
    return false
  } catch {
    return false
  }
}

export interface CalendarSyncFormInput {
  tab: 'ics' | 'caldav' | 'feishu'
  name: string
  url: string
  direction: CalSyncDirection
  pollIntervalSec: number
  bearerToken: string
  username: string
  password: string
  region: 'feishu' | 'lark'
  calendarId: string
  appId: string
  appSecret: string
  reuseSourceId: string
}

export function buildCalendarSyncCreatePayload(
  form: CalendarSyncFormInput,
): { ok: true; payload: CreateCalendarConnectionInput } | { ok: false; errorKey: string } {
  const cleanName = form.name.trim()
  if (!cleanName) return { ok: false, errorKey: 'calendar.sync.errName' }

  if (form.tab === 'ics') {
    if (!isValidCalUrl(form.url)) return { ok: false, errorKey: 'calendar.sync.errUrl' }
    return {
      ok: true,
      payload: {
        provider: 'ics',
        name: cleanName,
        url: normalizeSyncUrl(form.url),
        direction: 'pull',
        pollIntervalSec: form.pollIntervalSec,
        ...(form.bearerToken.trim() ? { credentials: { bearerToken: form.bearerToken.trim() } } : {}),
      },
    }
  }

  if (form.tab === 'caldav') {
    if (!isValidCalUrl(form.url)) return { ok: false, errorKey: 'calendar.sync.errUrl' }
    if (!form.username.trim() || !form.password) return { ok: false, errorKey: 'calendar.sync.errCaldavCreds' }
    return {
      ok: true,
      payload: {
        provider: 'caldav',
        name: cleanName,
        url: normalizeSyncUrl(form.url),
        direction: form.direction,
        pollIntervalSec: form.pollIntervalSec,
        credentials: { username: form.username.trim(), password: form.password },
      },
    }
  }

  const reuseId = form.reuseSourceId.trim()
  const hasReuse = reuseId !== ''
  const cleanAppId = form.appId.trim()
  const cleanAppSecret = form.appSecret.trim()
  const hasAppCreds = !hasReuse && cleanAppId !== '' && cleanAppSecret !== ''
  if (!hasReuse && !hasAppCreds) return { ok: false, errorKey: 'calendar.sync.errFeishuAuth' }

  const credentials: NonNullable<CreateCalendarConnectionInput['credentials']> = {
    ...(hasAppCreds ? { appId: cleanAppId, appSecret: cleanAppSecret } : {}),
    ...(form.region === 'lark' ? { apiBase: 'https://open.larksuite.com' } : {}),
  }

  return {
    ok: true,
    payload: {
      provider: 'feishu',
      name: cleanName,
      calendarId: form.calendarId.trim() || 'primary',
      ...(hasReuse ? { sourceId: reuseId } : {}),
      direction: form.direction,
      pollIntervalSec: form.pollIntervalSec,
      ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
    },
  }
}

export function computeConflictDiff(local: CalendarConflictSide, remote: CalendarConflictSide): {
  titleDiff: boolean
  timeDiff: boolean
  locDiff: boolean
  showLoc: boolean
} {
  const bothAlive = !local.deleted && !remote.deleted
  return {
    titleDiff: bothAlive && local.title !== remote.title,
    timeDiff: bothAlive && (local.start !== remote.start || local.end !== remote.end || !!local.allDay !== !!remote.allDay),
    locDiff: bothAlive && (local.location ?? '') !== (remote.location ?? ''),
    showLoc: Boolean(local.location || remote.location),
  }
}

export function formatConflictSideWhen(
  side: CalendarConflictSide,
  lang: 'zh' | 'en',
  t: (key: string) => string,
  dayFormatter?: (d: Date) => string,
): string {
  if (!side.start) return '—'
  const d = parseStoreISO(side.start)
  if (Number.isNaN(d.getTime())) return side.start
  const fmtDay = (dt: Date) => {
    if (dayFormatter) return dayFormatter(dt)
    const zh = lang === 'zh'
    const w = dt.toLocaleDateString(zh ? 'zh-CN' : 'en-US', { weekday: 'short' })
    return `${dt.getMonth() + 1}${zh ? '月' : '/'}${dt.getDate()}${zh ? '日' : ''} ${w}`
  }
  const day = fmtDay(d)
  if (side.allDay) return `${day} · ${t('calendar.allDay')}`
  const startHm = hm(d)
  const e = side.end ? parseStoreISO(side.end) : null
  if (e && !Number.isNaN(e.getTime())) {
    const endHm = hm(e)
    return sameDay(d, e) ? `${day} · ${startHm}–${endHm}` : `${day} ${startHm} – ${fmtDay(e)} ${endHm}`
  }
  return `${day} · ${startHm}`
}

/* ---------------- natural-language time (Postel: be liberal in what you accept) ---------------- */
export interface NL { date?: Date; h?: number; m?: number; title: string; found: boolean }

const zhDigit: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
const zhNum = (s: string): number => {
  if (/^\d+$/.test(s)) return Number(s)
  if (s.includes('十')) { const [l, r] = s.split('十'); return (l ? zhDigit[l] ?? 0 : 1) * 10 + (r ? zhDigit[r] ?? 0 : 0) }
  return zhDigit[s] ?? NaN
}
const zhDow: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }
const enDow: Record<string, number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 }

function validLocalDate(y: number, mo: number, day: number): Date | undefined {
  if (!Number.isInteger(y) || !Number.isInteger(mo) || !Number.isInteger(day)) return undefined
  if (mo < 1 || mo > 12 || day < 1 || day > 31) return undefined
  const dt = new Date(y, mo - 1, day)
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== day) return undefined
  return dt
}

function resolveDow(now: Date, dow: number, next: boolean): Date {
  const today = startOfDay(now)
  const cur = ((today.getDay() + 6) % 7) + 1
  if (next) return addDays(mondayOf(today), 7 + dow - 1)
  return addDays(today, (dow - cur + 7) % 7)
}

export function parseNL(input: string, now: Date): NL {
  let s = input
  let date: Date | undefined
  let h: number | undefined, m: number | undefined
  const cut = (re: RegExp, fn: (mm: RegExpMatchArray) => boolean | void) => {
    const mm = s.match(re)
    if (mm && fn(mm) !== false) s = s.replace(re, ' ')
  }
  const today = startOfDay(now)

  // dates (reject impossible calendar dates such as 2026-02-29 or 2026-02-30)
  cut(/(\d{4})-(\d{1,2})-(\d{1,2})/, (mm) => {
    const dt = validLocalDate(+mm[1], +mm[2], +mm[3])
    if (!dt) return false
    date = dt
  })
  if (!date) cut(/(\d{1,2})月(\d{1,2})[日号]?/, (mm) => {
    const dt = validLocalDate(today.getFullYear(), +mm[1], +mm[2])
    if (!dt) return false
    date = dt
  })
  if (!date) cut(/大后天/, () => { date = addDays(today, 3) })
  if (!date) cut(/后天/, () => { date = addDays(today, 2) })
  if (!date) cut(/明天|明日/, () => { date = addDays(today, 1) })
  if (!date) cut(/今天|今日/, () => { date = today })
  if (!date) cut(/(下|本|这)?(?:周|星期|礼拜)([一二三四五六日天])/, (mm) => { date = resolveDow(now, zhDow[mm[2]], mm[1] === '下') })
  if (!date) cut(/\btomorrow\b/i, () => { date = addDays(today, 1) })
  if (!date) cut(/\btoday\b/i, () => { date = today })
  if (!date) cut(/\b(next\s+)?(mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/i, (mm) => { date = resolveDow(now, enDow[mm[2].toLowerCase().slice(0, 3)], !!mm[1]) })

  // times
  let pm: boolean | undefined
  cut(/(上午|早上|早晨|清晨|中午|下午|晚上|傍晚|夜里)/, (mm) => { pm = /中午|下午|晚|傍|夜/.test(mm[1]) ? true : false })
  cut(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i, (mm) => {
    const hh = +mm[1], mins = mm[2] ? +mm[2] : 0
    if (hh < 1 || hh > 12 || mins < 0 || mins > 59) return false
    h = (hh % 12) + (mm[3].toLowerCase() === 'pm' ? 12 : 0)
    m = mins
  })
  if (h === undefined) cut(/\b([01]?\d|2[0-3])[:：]([0-5]\d)\b/, (mm) => {
    h = +mm[1]; m = +mm[2]
    if (pm && h >= 1 && h < 12) h += 12
  })
  if (h === undefined) cut(/([零〇一二两三四五六七八九十]{1,3}|\d{1,2})\s*[点時时](半|\d{1,2}分?)?/, (mm) => {
    const hh = zhNum(mm[1])
    if (Number.isNaN(hh) || hh < 0 || hh > 23) return false
    const mins = mm[2] === '半' ? 30 : mm[2] ? parseInt(mm[2], 10) : 0
    if (Number.isNaN(mins) || mins < 0 || mins > 59) return false
    h = pm && hh >= 1 && hh < 12 ? hh + 12 : hh
    m = mins
  })

  const found = date !== undefined || h !== undefined
  const title = s.replace(/\s+/g, ' ').replace(/^[\s,，、:：-]+|[\s,，、:：-]+$/g, '').trim()
  return { date, h, m, title: found ? title : input.trim(), found }
}
