// Date helpers, overlap layout and a forgiving natural-language time parser for the calendar page.
import type { CalEvent } from '../../data/types'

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
}

/** Store timestamps are local `YYYY-MM-DDTHH:mm:ss` strings (no zone) → `new Date` reads them as local time. */
export const parseStoreISO = (s: string) => new Date(s)

export const toItem = (e: CalEvent): Item => ({
  id: e.id, title: e.title, start: parseStoreISO(e.start), end: parseStoreISO(e.end), allDay: !!e.allDay, status: e.status,
  project: e.project, people: e.people, location: e.location, syncedTo: e.syncedTo, by: e.by, reminder: e.reminder, local: e.local,
})

export const DAY_MS = 86400000
export const startOfDay = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x }
export const addDays = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x }
export const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
/** Monday-based week start. */
export const mondayOf = (d: Date) => { const x = startOfDay(d); const dow = (x.getDay() + 6) % 7; return addDays(x, -dow) }
export const minutesOfDay = (d: Date) => d.getHours() * 60 + d.getMinutes()
export const at = (day: Date, minutes: number) => { const x = startOfDay(day); x.setMinutes(minutes, 0, 0); return x }
export const pad = (n: number) => String(n).padStart(2, '0')
export const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
export const ymdStr = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
export const snap15 = (min: number) => Math.round(min / 15) * 15

/** Does the event touch this calendar day? (all-day events and timed events alike) */
export const onDay = (it: Item, day: Date) => {
  const a = startOfDay(day).getTime(), b = a + DAY_MS
  return it.allDay ? it.start.getTime() < b && it.end.getTime() >= a : it.start.getTime() < b && it.end.getTime() > a
}

export const overlaps = (a: Item, b: Item) => !a.allDay && !b.allDay && a.id !== b.id && a.start < b.end && b.start < a.end

/** id → events it overlaps with. Cancelled events never conflict. */
export function conflictMap(items: Item[]): Map<string, Item[]> {
  const live = items.filter((i) => i.status !== 'cancelled' && !i.allDay)
  const m = new Map<string, Item[]>()
  for (const a of live) { const hits = live.filter((b) => overlaps(a, b)); if (hits.length) m.set(a.id, hits) }
  return m
}

/** Side-by-side columns for overlapping events (classic cluster layout). */
export function layoutDay(list: Item[]) {
  const s = [...list].sort((a, b) => +a.start - +b.start || +b.end - +a.end)
  const out: { item: Item; col: number; cols: number }[] = []
  let cluster: { item: Item; col: number }[] = []
  let clusterEnd = 0
  let colEnds: number[] = []
  const flush = () => { const cols = colEnds.length; cluster.forEach((c) => out.push({ ...c, cols })); cluster = []; colEnds = [] }
  for (const it of s) {
    if (cluster.length && +it.start >= clusterEnd) flush()
    let col = colEnds.findIndex((e) => e <= +it.start)
    if (col < 0) { col = colEnds.length; colEnds.push(0) }
    colEnds[col] = +it.end
    cluster.push({ item: it, col })
    clusterEnd = Math.max(clusterEnd, +it.end)
  }
  flush()
  return out
}

/** Earliest later slot (30-min steps) in which `it` would not overlap anything else. */
export function suggestSlot(it: Item, all: Item[]): Date | null {
  const others = all.filter((o) => o.id !== it.id && o.status !== 'cancelled' && !o.allDay)
  const dur = it.end.getTime() - it.start.getTime()
  const hits = others.filter((o) => overlaps(it, o))
  let t = hits.length ? Math.max(...hits.map((h) => h.end.getTime())) : it.start.getTime()
  const limit = at(it.start, 21 * 60).getTime()
  for (; t <= limit; t += 30 * 60000) {
    const cand = { ...it, start: new Date(t), end: new Date(t + dur) }
    if (!others.some((o) => overlaps(cand, o))) return cand.start
  }
  return null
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
  const cut = (re: RegExp, fn: (mm: RegExpMatchArray) => void) => { const mm = s.match(re); if (mm) { fn(mm); s = s.replace(re, ' ') } }
  const today = startOfDay(now)

  // dates
  cut(/(\d{4})-(\d{1,2})-(\d{1,2})/, (mm) => { date = new Date(+mm[1], +mm[2] - 1, +mm[3]) })
  if (!date) cut(/(\d{1,2})月(\d{1,2})[日号]?/, (mm) => { date = new Date(today.getFullYear(), +mm[1] - 1, +mm[2]) })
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
  cut(/(上午|早上|早晨|清晨|中午|下午|晚上|傍晚|夜里)/, (mm) => { pm = /中午|下午|晚|傍/.test(mm[1]) ? true : false })
  const hasPeriod = pm !== undefined
  cut(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i, (mm) => { h = +mm[1] % 12 + (mm[3].toLowerCase() === 'pm' ? 12 : 0); m = mm[2] ? +mm[2] : 0 })
  if (h === undefined) cut(/\b([01]?\d|2[0-3])[:：]([0-5]\d)\b/, (mm) => { h = +mm[1]; m = +mm[2]; if (pm && h < 12) h += 12 })
  if (h === undefined) cut(/([零〇一二两三四五六七八九十]{1,3}|\d{1,2})\s*[点時时](半|\d{1,2}分?)?/, (mm) => {
    const hh = zhNum(mm[1]); if (Number.isNaN(hh) || hh > 24) return
    h = hh; m = mm[2] === '半' ? 30 : mm[2] ? parseInt(mm[2], 10) : 0
    if (pm && h < 12) h += 12
  })
  void hasPeriod

  const found = date !== undefined || h !== undefined
  const title = s.replace(/\s+/g, ' ').replace(/^[\s,，、:：-]+|[\s,，、:：-]+$/g, '').trim()
  return { date, h, m, title: found ? title : input.trim(), found }
}
