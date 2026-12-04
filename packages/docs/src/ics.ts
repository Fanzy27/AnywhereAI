/**
 * Pure original TypeScript RFC 5545 ICS parser, RRULE expander, serializer, and canonical sync hash helpers.
 * Zero external dependencies; browser- and Node-safe. Own work.
 */
import type { CalEvent } from './types.ts'
import { hash36, isRealDate } from './mdCore.ts'

export interface IcsEvent {
  uid: string
  /** Canonical external key: `uid` for standalone events, `uid#YYYY-MM-DDTHH:MM` for RRULE / RECURRENCE-ID instances. */
  occurrenceKey: string
  summary: string
  description?: string
  location?: string
  start: string        // local ISO YYYY-MM-DDTHH:MM:00 (or YYYY-MM-DDT00:00:00 if allDay)
  end: string          // local ISO YYYY-MM-DDTHH:MM:00 (inclusive YYYY-MM-DDT23:59:00 if allDay)
  allDay: boolean
  status: 'confirmed' | 'pending' | 'cancelled'
  tzid?: string
  rrule?: string
  recurrenceId?: string
  exdates?: string[]
  sequence?: number
  lastModified?: string
  attendees?: string[]
}

export interface IcsCalendar {
  prodId?: string
  calName?: string
  tz?: string
  /** All UIDs present in the feed before expansion-window filtering (for safe remote deletion detection). */
  rawUids: string[]
  events: IcsEvent[]
}

export interface ParseIcsOpts {
  defaultTz?: string
  expandFrom?: string  // YYYY-MM-DD or ISO
  expandTo?: string    // YYYY-MM-DD or ISO
  maxInstancesPerRule?: number
  now?: number
}

const WINDOWS_TZ_MAP: Record<string, string> = {
  'UTC': 'UTC',
  'GMT': 'UTC',
  'Z': 'UTC',
  'Coordinated Universal Time': 'UTC',
  'China Standard Time': 'Asia/Shanghai',
  'Beijing': 'Asia/Shanghai',
  'Beijing Standard Time': 'Asia/Shanghai',
  'Taipei Standard Time': 'Asia/Taipei',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'Korea Standard Time': 'Asia/Seoul',
  'Singapore Standard Time': 'Asia/Singapore',
  'GMT Standard Time': 'Europe/London',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Romance Standard Time': 'Europe/Paris',
  'Central European Standard Time': 'Europe/Warsaw',
  'Eastern Standard Time': 'America/New_York',
  'Central Standard Time': 'America/Chicago',
  'Mountain Standard Time': 'America/Denver',
  'Pacific Standard Time': 'America/Los_Angeles',
  'US Eastern Standard Time': 'America/Indiana/Indianapolis',
  'AUS Eastern Standard Time': 'Australia/Sydney',
}

const pad2 = (n: number) => String(n).padStart(2, '0')

function addDays(day: string, delta: number): string {
  const [y, m, d] = day.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + delta))
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`
}

function addMinutesLocal(iso: string, minutes: number): string {
  const [dp, tp] = iso.split('T')
  const [y, m, d] = dp.split('-').map(Number)
  const [hh, mm] = tp.split(':').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d, hh, mm + minutes, 0))
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}T${pad2(dt.getUTCHours())}:${pad2(dt.getUTCMinutes())}:00`
}

function diffMinutesLocal(a: string, b: string): number {
  const toUtc = (iso: string) => {
    const [dp, tp] = iso.split('T')
    const [y, m, d] = dp.split('-').map(Number)
    const [hh, mm] = tp.split(':').map(Number)
    return Date.UTC(y, m - 1, d, hh, mm, 0)
  }
  return Math.round((toUtc(b) - toUtc(a)) / 60_000)
}

function diffDays(a: string, b: string): number {
  const toUtc = (day: string) => {
    const [y, m, d] = day.split('-').map(Number)
    return Date.UTC(y, m - 1, d)
  }
  return Math.round((toUtc(b) - toUtc(a)) / 86_400_000)
}

function unescapeText(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\' && i + 1 < s.length) {
      const next = s[i + 1]
      if (next === 'n' || next === 'N') { out += '\n'; i++; continue }
      if (next === ',' || next === ';' || next === '\\') { out += next; i++; continue }
    }
    out += c
  }
  return out
}

function escapeIcsText(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/\r\n?/g, '\n')
    .replace(/\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
}

function unfoldLines(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const unfolded = normalized.replace(/\n[ \t]/g, '')
  return unfolded.split('\n')
}

interface PropLine {
  name: string
  params: Record<string, string>
  value: string
}

function parsePropLine(line: string): PropLine | null {
  if (!line) return null
  let inQuotes = false
  let colonIdx = -1
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') inQuotes = !inQuotes
    else if (ch === ':' && !inQuotes) { colonIdx = i; break }
  }
  if (colonIdx <= 0) return null
  const head = line.slice(0, colonIdx)
  const value = line.slice(colonIdx + 1)

  const segments: string[] = []
  let cur = ''
  inQuotes = false
  for (let i = 0; i < head.length; i++) {
    const ch = head[i]
    if (ch === '"') { inQuotes = !inQuotes; cur += ch }
    else if (ch === ';' && !inQuotes) { segments.push(cur); cur = '' }
    else cur += ch
  }
  segments.push(cur)

  const name = segments[0]!.trim().toUpperCase()
  const params: Record<string, string> = {}
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]!
    const eq = seg.indexOf('=')
    if (eq <= 0) continue
    const k = seg.slice(0, eq).trim().toUpperCase()
    let v = seg.slice(eq + 1).trim()
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1)
    params[k] = v
  }
  return { name, params, value }
}

const dtfCache = new Map<string, Intl.DateTimeFormat | null>()
function getFormatter(tz: string): Intl.DateTimeFormat | null {
  const resolved = WINDOWS_TZ_MAP[tz] ?? tz
  if (dtfCache.has(resolved)) return dtfCache.get(resolved) ?? null
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: resolved,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    dtfCache.set(resolved, fmt)
    return fmt
  } catch {
    dtfCache.set(resolved, null)
    return null
  }
}

function formatPartsInTz(epochMs: number, fmt: Intl.DateTimeFormat): { y: number; m: number; d: number; hh: number; mm: number; ss: number } {
  const parts = fmt.formatToParts(new Date(epochMs))
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0')
  const hhRaw = get('hour')
  return {
    y: get('year'),
    m: get('month'),
    d: get('day'),
    hh: hhRaw === 24 ? 0 : hhRaw,
    mm: get('minute'),
    ss: get('second'),
  }
}

function parseTzOffsetMinutes(raw: string | undefined): number | null {
  if (!raw) return null
  const m = /^([+-])(\d{2})(\d{2})$/.exec(raw.trim())
  if (!m) return null
  const sign = m[1] === '-' ? -1 : 1
  return sign * (Number(m[2]) * 60 + Number(m[3]))
}

function wallToEpochMs(
  y: number, m: number, d: number, hh: number, mm: number, ss: number,
  tzid: string | undefined,
  vtimezones: Map<string, number>,
): number | null {
  if (!tzid) return null
  const fmt = getFormatter(tzid)
  if (fmt) {
    const targetWall = Date.UTC(y, m - 1, d, hh, mm, ss)
    let guess = targetWall
    for (let i = 0; i < 2; i++) {
      const p = formatPartsInTz(guess, fmt)
      const actualWall = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss)
      guess -= actualWall - targetWall
    }
    return guess
  }
  const offsetMin = vtimezones.get(tzid)
  if (offsetMin !== undefined) {
    return Date.UTC(y, m - 1, d, hh, mm, ss) - offsetMin * 60_000
  }
  return null
}

function epochMsToLocalIso(epochMs: number, targetTz: string): string {
  const fmt = getFormatter(targetTz) ?? getFormatter('UTC')!
  const p = formatPartsInTz(epochMs, fmt)
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)}T${pad2(p.hh)}:${pad2(p.mm)}:00`
}

function parseIcsDateTime(
  rawValue: string,
  params: Record<string, string>,
  defaultTz: string,
  vtimezones: Map<string, number>,
): { iso: string; allDay: boolean; tzid?: string } | null {
  const val = rawValue.trim()
  const isDate = params['VALUE']?.toUpperCase() === 'DATE' || /^\d{8}$/.test(val)
  if (isDate) {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(val)
    if (!m) return null
    const day = `${m[1]}-${m[2]}-${m[3]}`
    if (!isRealDate(day)) return null
    return { iso: `${day}T00:00:00`, allDay: true }
  }
  const tm = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(val)
  if (!tm) return null
  const y = Number(tm[1]), mo = Number(tm[2]), d = Number(tm[3])
  const hh = Number(tm[4]), mm = Number(tm[5]), ss = Number(tm[6])
  const day = `${tm[1]}-${tm[2]}-${tm[3]}`
  if (!isRealDate(day) || hh > 23 || mm > 59 || ss > 60) return null

  if (tm[7] === 'Z') {
    const epoch = Date.UTC(y, mo - 1, d, hh, mm, Math.min(ss, 59))
    return { iso: epochMsToLocalIso(epoch, defaultTz), allDay: false, tzid: 'UTC' }
  }

  const tzid = params['TZID']
  if (tzid) {
    const epoch = wallToEpochMs(y, mo, d, hh, mm, Math.min(ss, 59), tzid, vtimezones)
    if (epoch !== null) {
      return { iso: epochMsToLocalIso(epoch, defaultTz), allDay: false, tzid }
    }
  }
  return { iso: `${day}T${pad2(hh)}:${pad2(mm)}:00`, allDay: false, ...(tzid ? { tzid } : {}) }
}

function parseDurationMinutes(raw: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(raw.trim())
  if (!m) return null
  const sign = m[1] === '-' ? -1 : 1
  const weeks = Number(m[2] ?? 0)
  const days = Number(m[3] ?? 0)
  const hours = Number(m[4] ?? 0)
  const mins = Number(m[5] ?? 0)
  const secs = Number(m[6] ?? 0)
  return sign * (weeks * 10_080 + days * 1_440 + hours * 60 + mins + Math.round(secs / 60))
}

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const

function weekdayIndexOf(day: string): number {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

interface ParsedRrule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'
  interval: number
  count?: number
  until?: string // YYYY-MM-DDTHH:MM:00
  byDay?: Array<{ ord?: number; day: number }>
  byMonthDay?: number[]
  byMonth?: number[]
}

function parseRrule(raw: string, defaultTz: string, vtimezones: Map<string, number>): ParsedRrule | null {
  const parts: Record<string, string> = {}
  for (const seg of raw.split(';')) {
    const eq = seg.indexOf('=')
    if (eq <= 0) continue
    parts[seg.slice(0, eq).trim().toUpperCase()] = seg.slice(eq + 1).trim()
  }
  const freq = parts['FREQ']?.toUpperCase()
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') return null
  const interval = Math.max(1, Number(parts['INTERVAL'] ?? '1') || 1)
  const count = parts['COUNT'] ? Math.max(1, Number(parts['COUNT']) || 0) : undefined
  let until: string | undefined
  if (parts['UNTIL']) {
    const u = parseIcsDateTime(parts['UNTIL'], {}, defaultTz, vtimezones)
    if (u) until = u.allDay ? `${u.iso.slice(0, 10)}T23:59:00` : u.iso
  }
  let byDay: ParsedRrule['byDay']
  if (parts['BYDAY']) {
    byDay = []
    for (const tok of parts['BYDAY'].split(',')) {
      const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(tok.trim())
      if (!m) continue
      const idx = WEEKDAYS.indexOf(m[2]!.toUpperCase() as (typeof WEEKDAYS)[number])
      if (idx >= 0) byDay.push({ ...(m[1] ? { ord: Number(m[1]) } : {}), day: idx })
    }
  }
  const byMonthDay = parts['BYMONTHDAY']
    ? parts['BYMONTHDAY'].split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n !== 0)
    : undefined
  const byMonth = parts['BYMONTH']
    ? parts['BYMONTH'].split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1 && n <= 12)
    : undefined
  return { freq, interval, count, until, byDay, byMonthDay, byMonth }
}

function resolveMonthCandidateDays(y: number, mo: number, baseD: number, rule: ParsedRrule): number[] {
  const dim = daysInMonth(y, mo)
  const resolveByDay = (): number[] => {
    const out: number[] = []
    for (const bd of rule.byDay ?? []) {
      const matching: number[] = []
      for (let d = 1; d <= dim; d++) {
        const ds = `${String(y).padStart(4, '0')}-${pad2(mo)}-${pad2(d)}`
        if (weekdayIndexOf(ds) === bd.day) matching.push(d)
      }
      if (bd.ord !== undefined) {
        const idx = bd.ord > 0 ? bd.ord - 1 : matching.length + bd.ord
        if (idx >= 0 && idx < matching.length) out.push(matching[idx]!)
      } else {
        out.push(...matching)
      }
    }
    return out
  }
  const candidateDays: number[] = []
  if (rule.byMonthDay && rule.byMonthDay.length > 0) {
    for (const md of rule.byMonthDay) {
      const resolved = md > 0 ? md : dim + 1 + md
      if (resolved >= 1 && resolved <= dim) candidateDays.push(resolved)
    }
    if (rule.byDay && rule.byDay.length > 0) {
      const allowed = new Set(resolveByDay())
      return [...new Set(candidateDays.filter((d) => allowed.has(d)))].sort((a, b) => a - b)
    }
  } else if (rule.byDay && rule.byDay.length > 0) {
    candidateDays.push(...resolveByDay())
  } else if (baseD <= dim) {
    candidateDays.push(baseD)
  }
  return [...new Set(candidateDays)].sort((a, b) => a - b)
}

function expandRruleStarts(
  baseStart: string,
  rruleRaw: string,
  windowStartDay: string,
  windowEndDay: string,
  maxInstances: number,
  defaultTz: string,
  vtimezones: Map<string, number>,
): string[] {
  const rule = parseRrule(rruleRaw, defaultTz, vtimezones)
  if (!rule) return [baseStart]

  const baseDay = baseStart.slice(0, 10)
  const baseTime = baseStart.slice(11)
  const out: string[] = []
  let totalGenerated = 0
  const maxIterations = 2_000

  const emitIfInWindow = (day: string): 'ok' | 'stop' => {
    if (day < baseDay) return 'ok'
    const iso = `${day}T${baseTime}`
    if (rule.until && iso > rule.until) return 'stop'
    totalGenerated++
    if (day >= windowStartDay && day <= windowEndDay) {
      out.push(iso)
      if (out.length >= maxInstances) return 'stop'
    }
    if (rule.count !== undefined && totalGenerated >= rule.count) return 'stop'
    if (day > windowEndDay) return 'stop'
    return 'ok'
  }

  if (rule.freq === 'DAILY') {
    let day = baseDay
    if (rule.count === undefined && baseDay < windowStartDay) {
      const delta = diffDays(baseDay, windowStartDay)
      const steps = Math.ceil(delta / rule.interval)
      day = addDays(baseDay, steps * rule.interval)
    }
    for (let i = 0; i < maxIterations; i++) {
      if (day > windowEndDay) break
      if (rule.until && `${day}T${baseTime}` > rule.until) break
      const wd = weekdayIndexOf(day)
      const mo = Number(day.slice(5, 7))
      const md = Number(day.slice(8, 10))
      const matchDay = !rule.byDay || rule.byDay.some((b) => b.day === wd)
      const matchMonth = !rule.byMonth || rule.byMonth.includes(mo)
      const matchMd = !rule.byMonthDay || rule.byMonthDay.includes(md)
      if (matchDay && matchMonth && matchMd) {
        if (emitIfInWindow(day) === 'stop') break
      }
      day = addDays(day, rule.interval)
    }
    return out
  }

  if (rule.freq === 'WEEKLY') {
    const days = (rule.byDay && rule.byDay.length > 0 ? rule.byDay.map((b) => b.day) : [weekdayIndexOf(baseDay)])
      .filter((v, i, a) => a.indexOf(v) === i)
      .sort((a, b) => a - b)
    const baseWd = weekdayIndexOf(baseDay)
    const weekSunday = addDays(baseDay, -baseWd)
    const stepDays = 7 * rule.interval
    let startW = 0
    if (rule.count === undefined && weekSunday < windowStartDay) {
      const delta = diffDays(weekSunday, windowStartDay)
      startW = Math.floor(delta / stepDays)
    }
    for (let i = 0; i < maxIterations; i++) {
      const curSun = addDays(weekSunday, (startW + i) * stepDays)
      if (curSun > windowEndDay) break
      let stopped = false
      for (const wd of days) {
        const d = addDays(curSun, wd)
        if (emitIfInWindow(d) === 'stop') { stopped = true; break }
      }
      if (stopped) break
    }
    return out
  }

  if (rule.freq === 'MONTHLY') {
    const baseY = Number(baseDay.slice(0, 4))
    const baseM = Number(baseDay.slice(5, 7))
    const baseD = Number(baseDay.slice(8, 10))
    const baseTotalM = baseY * 12 + (baseM - 1)
    const winTotalM = Number(windowStartDay.slice(0, 4)) * 12 + (Number(windowStartDay.slice(5, 7)) - 1)
    const startMOff = rule.count === undefined && winTotalM > baseTotalM
      ? Math.floor((winTotalM - baseTotalM) / rule.interval)
      : 0
    for (let i = 0; i < maxIterations; i++) {
      const totalM = baseTotalM + (startMOff + i) * rule.interval
      const y = Math.floor(totalM / 12)
      const mo = (totalM % 12) + 1
      if (`${String(y).padStart(4, '0')}-${pad2(mo)}-01` > windowEndDay) break
      if (rule.byMonth && !rule.byMonth.includes(mo)) continue
      const uniqueDays = resolveMonthCandidateDays(y, mo, baseD, rule)
      let stopped = false
      for (const d of uniqueDays) {
        const day = `${String(y).padStart(4, '0')}-${pad2(mo)}-${pad2(d)}`
        if (emitIfInWindow(day) === 'stop') { stopped = true; break }
      }
      if (stopped) break
    }
    return out
  }

  // YEARLY
  const baseY = Number(baseDay.slice(0, 4))
  const baseM = Number(baseDay.slice(5, 7))
  const baseD = Number(baseDay.slice(8, 10))
  const winY = Number(windowStartDay.slice(0, 4))
  const startYOff = rule.count === undefined && winY > baseY
    ? Math.floor((winY - baseY) / rule.interval)
    : 0
  for (let i = 0; i < 200; i++) {
    const y = baseY + (startYOff + i) * rule.interval
    if (`${String(y).padStart(4, '0')}-01-01` > windowEndDay) break
    const months = rule.byMonth && rule.byMonth.length > 0 ? [...new Set(rule.byMonth)].sort((a, b) => a - b) : [baseM]
    let stopped = false
    for (const mo of months) {
      const uniqueDays = resolveMonthCandidateDays(y, mo, baseD, rule)
      for (const d of uniqueDays) {
        const day = `${String(y).padStart(4, '0')}-${pad2(mo)}-${pad2(d)}`
        if (emitIfInWindow(day) === 'stop') { stopped = true; break }
      }
      if (stopped) break
    }
    if (stopped) break
  }
  return out
}

interface RawVevent {
  props: PropLine[]
}

export function parseIcs(raw: string, opts: ParseIcsOpts = {}): IcsCalendar {
  const defaultTz = opts.defaultTz ?? 'Asia/Shanghai'
  const nowMs = opts.now ?? Date.now()
  const nowDay = epochMsToLocalIso(nowMs, defaultTz).slice(0, 10)
  const expandFrom = (opts.expandFrom ?? addDays(nowDay, -30)).slice(0, 10)
  const expandTo = (opts.expandTo ?? addDays(nowDay, 90)).slice(0, 10)
  const maxInstances = opts.maxInstancesPerRule ?? 200

  const lines = unfoldLines(raw)
  let prodId: string | undefined
  let calName: string | undefined
  let calTz: string | undefined

  const vtimezones = new Map<string, number>()
  const rawEvents: RawVevent[] = []

  const stack: string[] = []
  let curVtzId: string | undefined
  let curVtzOffset: number | undefined
  let curEvent: RawVevent | null = null

  for (const line of lines) {
    const p = parsePropLine(line)
    if (!p) continue
    if (p.name === 'BEGIN') {
      const comp = p.value.trim().toUpperCase()
      stack.push(comp)
      if (comp === 'VTIMEZONE') { curVtzId = undefined; curVtzOffset = undefined }
      if (comp === 'VEVENT') { curEvent = { props: [] } }
      continue
    }
    if (p.name === 'END') {
      const comp = p.value.trim().toUpperCase()
      if (comp === 'VTIMEZONE' && curVtzId && curVtzOffset !== undefined) {
        vtimezones.set(curVtzId, curVtzOffset)
      }
      if (comp === 'VEVENT' && curEvent) {
        rawEvents.push(curEvent)
        curEvent = null
      }
      stack.pop()
      continue
    }

    const top = stack[stack.length - 1]
    if (top === 'VCALENDAR') {
      if (p.name === 'PRODID') prodId = unescapeText(p.value)
      else if (p.name === 'X-WR-CALNAME') calName = unescapeText(p.value)
      else if (p.name === 'X-WR-TIMEZONE') calTz = unescapeText(p.value)
    } else if (top === 'VTIMEZONE') {
      if (p.name === 'TZID') curVtzId = unescapeText(p.value)
    } else if (top === 'STANDARD' || top === 'DAYLIGHT') {
      if (p.name === 'TZOFFSETTO' && curVtzOffset === undefined) {
        const off = parseTzOffsetMinutes(p.value)
        if (off !== null) curVtzOffset = off
      }
    } else if (top === 'VEVENT' && curEvent) {
      curEvent.props.push(p)
    }
  }

  const resolvedDefaultTz = opts.defaultTz ?? (calTz && getFormatter(calTz) ? (WINDOWS_TZ_MAP[calTz] ?? calTz) : defaultTz)
  const rawUidSet = new Set<string>()
  const parsedRaw: Array<IcsEvent & { _durMin: number; _rrule?: string }> = []
  const overridesByUid = new Map<string, Set<string>>()

  for (const re of rawEvents) {
    const first = (name: string) => re.props.find((p) => p.name === name)
    const uid = unescapeText(first('UID')?.value ?? '').trim()
    if (!uid) continue
    rawUidSet.add(uid)

    const dtStartProp = first('DTSTART')
    if (!dtStartProp) continue
    const dtStart = parseIcsDateTime(dtStartProp.value, dtStartProp.params, resolvedDefaultTz, vtimezones)
    if (!dtStart) continue

    const dtEndProp = first('DTEND')
    const durationProp = first('DURATION')
    const allDay = dtStart.allDay

    let endIso: string
    let durMin: number
    if (allDay) {
      const startDay = dtStart.iso.slice(0, 10)
      let endDay = startDay
      if (dtEndProp) {
        const dtEnd = parseIcsDateTime(dtEndProp.value, dtEndProp.params, resolvedDefaultTz, vtimezones)
        if (dtEnd) {
          const rawEndDay = dtEnd.iso.slice(0, 10)
          // RFC 5545 §3.6.1: DTEND for VALUE=DATE is exclusive.
          endDay = rawEndDay > startDay ? addDays(rawEndDay, -1) : startDay
        }
      } else if (durationProp) {
        const dm = parseDurationMinutes(durationProp.value)
        if (dm !== null && dm >= 1_440) {
          const days = Math.max(1, Math.floor(dm / 1_440))
          endDay = addDays(startDay, days - 1)
        }
      }
      endIso = `${endDay}T23:59:00`
      durMin = diffDays(startDay, endDay) * 1_440
    } else {
      if (dtEndProp) {
        const dtEnd = parseIcsDateTime(dtEndProp.value, dtEndProp.params, resolvedDefaultTz, vtimezones)
        endIso = dtEnd ? dtEnd.iso : addMinutesLocal(dtStart.iso, 60)
      } else if (durationProp) {
        const dm = parseDurationMinutes(durationProp.value)
        endIso = dm !== null && dm > 0 ? addMinutesLocal(dtStart.iso, dm) : addMinutesLocal(dtStart.iso, 30)
      } else {
        endIso = addMinutesLocal(dtStart.iso, 60)
      }
      // Clamp zero/negative durations so mdEvents.validateEvents() never fails with E_EVENT_TIME.
      if (endIso <= dtStart.iso) endIso = addMinutesLocal(dtStart.iso, 30)
      durMin = Math.max(1, diffMinutesLocal(dtStart.iso, endIso))
    }

    const summary = unescapeText(first('SUMMARY')?.value ?? '').trim() || '(No title)'
    const descVal = first('DESCRIPTION')?.value
    const description = descVal !== undefined ? unescapeText(descVal).trim() : undefined
    const locVal = first('LOCATION')?.value
    const location = locVal !== undefined ? unescapeText(locVal).trim() || undefined : undefined

    const rawStatus = (first('STATUS')?.value ?? '').trim().toUpperCase()
    const status: IcsEvent['status'] =
      rawStatus === 'CANCELLED' ? 'cancelled' : rawStatus === 'TENTATIVE' ? 'pending' : 'confirmed'

    const recProp = first('RECURRENCE-ID')
    const recParsed = recProp ? parseIcsDateTime(recProp.value, recProp.params, resolvedDefaultTz, vtimezones) : null
    const recurrenceId = recParsed?.iso

    const exdates: string[] = []
    for (const p of re.props) {
      if (p.name !== 'EXDATE') continue
      for (const part of p.value.split(',')) {
        const parsed = parseIcsDateTime(part, p.params, resolvedDefaultTz, vtimezones)
        if (parsed) exdates.push(parsed.iso)
      }
    }

    const attendees: string[] = []
    for (const p of re.props) {
      if (p.name !== 'ATTENDEE') continue
      const cn = p.params['CN']?.trim()
      const addr = p.value.trim().replace(/^mailto:/i, '')
      const label = cn || addr
      if (label) attendees.push(unescapeText(label))
    }

    const seqRaw = first('SEQUENCE')?.value
    const sequence = seqRaw !== undefined && /^\d+$/.test(seqRaw.trim()) ? Number(seqRaw.trim()) : undefined
    const lastModProp = first('LAST-MODIFIED')
    const lastModified = lastModProp ? parseIcsDateTime(lastModProp.value, lastModProp.params, resolvedDefaultTz, vtimezones)?.iso : undefined
    const rrule = first('RRULE')?.value.trim()

    if (recurrenceId) {
      let set = overridesByUid.get(uid)
      if (!set) { set = new Set(); overridesByUid.set(uid, set) }
      set.add(recurrenceId.slice(0, 16))
      set.add(recurrenceId.slice(0, 10))
    }

    const occurrenceKey = recurrenceId ? `${uid}#${recurrenceId.slice(0, 16)}` : uid
    parsedRaw.push({
      uid,
      occurrenceKey,
      summary,
      ...(description ? { description } : {}),
      ...(location ? { location } : {}),
      start: dtStart.iso,
      end: endIso,
      allDay,
      status,
      ...(dtStart.tzid ? { tzid: dtStart.tzid } : {}),
      ...(rrule ? { rrule } : {}),
      ...(recurrenceId ? { recurrenceId } : {}),
      ...(exdates.length > 0 ? { exdates } : {}),
      ...(sequence !== undefined ? { sequence } : {}),
      ...(lastModified ? { lastModified } : {}),
      ...(attendees.length > 0 ? { attendees } : {}),
      _durMin: durMin,
      ...(rrule ? { _rrule: rrule } : {}),
    })
  }

  const events: IcsEvent[] = []
  for (const item of parsedRaw) {
    const { _durMin, _rrule, ...base } = item
    if (_rrule && !base.recurrenceId) {
      const exSet = new Set<string>()
      for (const ex of base.exdates ?? []) {
        exSet.add(ex.slice(0, 16))
        exSet.add(ex.slice(0, 10))
      }
      const ovSet = overridesByUid.get(base.uid)
      const starts = expandRruleStarts(base.start, _rrule, expandFrom, expandTo, maxInstances, resolvedDefaultTz, vtimezones)
      for (const occStart of starts) {
        const key16 = occStart.slice(0, 16)
        const key10 = occStart.slice(0, 10)
        if (exSet.has(key16) || exSet.has(key10)) continue
        if (ovSet && (ovSet.has(key16) || ovSet.has(key10))) continue
        const occEnd = base.allDay
          ? `${addDays(key10, Math.max(0, Math.round(_durMin / 1_440)))}T23:59:00`
          : addMinutesLocal(occStart, _durMin)
        events.push({
          ...base,
          occurrenceKey: `${base.uid}#${key16}`,
          start: occStart,
          end: occEnd,
        })
      }
    } else {
      events.push(base)
    }
  }

  return {
    ...(prodId ? { prodId } : {}),
    ...(calName ? { calName } : {}),
    ...(calTz ? { tz: calTz } : {}),
    rawUids: [...rawUidSet],
    events,
  }
}

function foldIcsLine(line: string): string {
  if (line.length <= 75) return line
  const parts: string[] = [line.slice(0, 75)]
  let i = 75
  while (i < line.length) {
    parts.push(' ' + line.slice(i, i + 74))
    i += 74
  }
  return parts.join('\r\n')
}

function formatUtcStamp(ms: number): string {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
}

function formatLocalIcsTime(iso: string): string {
  const d = iso.slice(0, 10).replace(/-/g, '')
  const t = iso.slice(11, 16).replace(':', '') + '00'
  return `${d}T${t}`
}

export function serializeIcsEvent(
  ev: CalEvent,
  opts: { uid: string; tz?: string; sourceTz?: string; sequence?: number; description?: string; now?: number },
): string {
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//AnywhereAI//CalendarSync//EN',
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${opts.uid}`,
    `DTSTAMP:${formatUtcStamp(opts.now ?? Date.now())}`,
  ]

  if (ev.allDay) {
    const startDay = ev.start.slice(0, 10).replace(/-/g, '')
    // Convert inclusive CalEvent end date back to RFC 5545 exclusive DTEND.
    const exclEndDay = addDays(ev.end.slice(0, 10), 1).replace(/-/g, '')
    lines.push(`DTSTART;VALUE=DATE:${startDay}`)
    lines.push(`DTEND;VALUE=DATE:${exclEndDay}`)
  } else {
    const tz = opts.tz ?? 'Asia/Shanghai'
    const isUtcTarget = tz === 'UTC' || WINDOWS_TZ_MAP[tz] === 'UTC' || tz === 'Etc/UTC'
    const sourceTz = opts.sourceTz
    const sourceResolved = sourceTz ? (WINDOWS_TZ_MAP[sourceTz] ?? sourceTz) : undefined
    const targetResolved = WINDOWS_TZ_MAP[tz] ?? tz
    const needsConvert = Boolean(sourceResolved && sourceResolved !== targetResolved)
    const toEpoch = (iso: string): number | null => wallToEpochMs(
      Number(iso.slice(0, 4)), Number(iso.slice(5, 7)), Number(iso.slice(8, 10)),
      Number(iso.slice(11, 13)), Number(iso.slice(14, 16)), 0, sourceTz, new Map(),
    )
    if (isUtcTarget) {
      if (needsConvert) {
        const sUtc = toEpoch(ev.start)
        const eUtc = toEpoch(ev.end)
        lines.push(`DTSTART:${sUtc !== null ? formatUtcStamp(sUtc) : formatLocalIcsTime(ev.start) + 'Z'}`)
        lines.push(`DTEND:${eUtc !== null ? formatUtcStamp(eUtc) : formatLocalIcsTime(ev.end) + 'Z'}`)
      } else {
        lines.push(`DTSTART:${formatLocalIcsTime(ev.start)}Z`)
        lines.push(`DTEND:${formatLocalIcsTime(ev.end)}Z`)
      }
    } else if (needsConvert) {
      const sUtc = toEpoch(ev.start)
      const eUtc = toEpoch(ev.end)
      const sIso = sUtc !== null ? epochMsToLocalIso(sUtc, tz) : ev.start
      const eIso = eUtc !== null ? epochMsToLocalIso(eUtc, tz) : ev.end
      lines.push(`DTSTART;TZID=${tz}:${formatLocalIcsTime(sIso)}`)
      lines.push(`DTEND;TZID=${tz}:${formatLocalIcsTime(eIso)}`)
    } else {
      lines.push(`DTSTART;TZID=${tz}:${formatLocalIcsTime(ev.start)}`)
      lines.push(`DTEND;TZID=${tz}:${formatLocalIcsTime(ev.end)}`)
    }
  }

  lines.push(`SUMMARY:${escapeIcsText(ev.title)}`)
  if (opts.description) lines.push(`DESCRIPTION:${escapeIcsText(opts.description)}`)
  if (ev.location) lines.push(`LOCATION:${escapeIcsText(ev.location)}`)
  const status = ev.status === 'cancelled' ? 'CANCELLED' : ev.status === 'pending' ? 'TENTATIVE' : 'CONFIRMED'
  lines.push(`STATUS:${status}`)
  if (opts.sequence !== undefined) lines.push(`SEQUENCE:${String(opts.sequence)}`)
  lines.push('END:VEVENT', 'END:VCALENDAR')

  return lines.map(foldIcsLine).join('\r\n') + '\r\n'
}

/** Deterministic Markdown event ID for a synced external occurrence. */
export function deterministicSyncEventId(accountId: string, externalKey: string): string {
  return 'ev_' + hash36(`${accountId}|${externalKey}`)
}

/** Canonical event hash used by inbound & outbound sync to prevent echo loops. */
export function calendarEventHash(
  ev: Pick<CalEvent, 'title' | 'start' | 'end' | 'allDay' | 'status' | 'location' | 'people'>,
): string {
  const canonical = JSON.stringify([
    ev.title.trim(),
    ev.start.slice(0, 16),
    ev.end.slice(0, 16),
    Boolean(ev.allDay),
    ev.status,
    ev.location?.trim() ?? '',
    ev.people ? [...ev.people].map((p) => p.trim()).filter(Boolean).sort() : [],
  ])
  const h1 = hash36(canonical)
  const h2 = hash36(canonical.split('').reverse().join(''))
  return `${h1}_${h2}`
}
