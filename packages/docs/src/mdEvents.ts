// Calendar events as Markdown lines — same idea as mdTodos.ts. Pure module (no React).
//
//   calendar/2026-11   (frontmatter `type: calendar`, one doc per month; events may also be embedded in any doc as long as the line carries an event comment)
//   - 2026-11-20 09:30-10:30 组会 @loc(会议室) @with(张三,李四) @project(论文项目A) <!-- event:e1 status=confirmed by=agent -->
//   - 2026-11-20 all-day 讨论期截止 <!-- event:e6 status=confirmed by=human -->
//   - 2026-11-20..2026-11-22 all-day 会议周 <!-- event:e9 status=pending by=agent -->
//   - 2026-11-20 23:00-2026-11-21 01:00 夜班 <!-- event:e10 status=confirmed by=human -->
//
// status: pending | confirmed | cancelled · by: human | agent | sync · extra machine keys: synced, local, conflict.
// Times are local wall-clock with minute precision (seconds are dropped on write).
import type { CalEvent } from './types.ts'
import { appendLineAtEnd, clean, compact, editTags, findTags, flag, formatComment, hash36, insertLine, isRealDate, removeLine, replaceLine, scanLines, splitTail, stripInlineCode, stripTags, strOf, type MdIssue } from './mdCore.ts'

export const EVENT_STATUSES = ['pending', 'confirmed', 'cancelled']
const BYS = ['human', 'agent', 'sync']
const TAGS = ['loc', 'with', 'project', 'remind']
/** Fields of an event line, for the vault guide calendar/AGENTS.md (scripts/check-guides.mjs). */
export const EVENT_BYS = BYS, EVENT_TAGS = TAGS, EVENT_META_KEYS = ['status', 'by', 'synced', 'local', 'conflict']
const D = '\\d{4}-\\d{2}-\\d{2}', T = '\\d{2}:\\d{2}'
const LINE_RE = new RegExp(`^(\\s*[-*+]\\s+)(${D})(?:\\.\\.(${D}))?(\\s+)(all-day|全天|${T}(?:-(?:${D}\\s+)?${T})?)(\\s+)(\\S.*)$`)
const LOOSE_RE = new RegExp(`^\\s*[-*+]\\s+${D}\\b`)
const TIME_RANGE_RE = new RegExp(`^(${T})(?:-(?:(${D})\\s+)?(${T}))?$`)

export const eventDocPath = (e: Pick<CalEvent, 'start'>) => `calendar/${e.start.slice(0, 7)}`
export const isCalendarPath = (p: string) => p === 'calendar' || p.startsWith('calendar/')

const hm = (iso: string) => iso.slice(11, 16)
const day = (iso: string) => iso.slice(0, 10)
const validTime = (s: string) => { const [h, m] = s.split(':').map(Number); return h < 24 && m < 60 }

function timePart(e: Pick<CalEvent, 'start' | 'end' | 'allDay'>): string {
  const d0 = day(e.start), d1 = day(e.end)
  if (e.allDay) return `${d0}${d1 > d0 ? `..${d1}` : ''} all-day`
  return `${d0} ${hm(e.start)}-${d1 !== d0 ? d1 + ' ' : ''}${hm(e.end)}`
}

function metaEntries(e: CalEvent): [string, unknown][] {
  const x: [string, unknown][] = [['status', e.status], ['by', e.by]]
  if (e.syncedTo) x.push(['synced', e.syncedTo])
  if (e.local) x.push(['local', 1])
  if (e.conflictWith) x.push(['conflict', e.conflictWith])
  return x
}
const tagsOf = (e: CalEvent, o: EventOpts): Record<string, string | null> => ({
  loc: e.location ?? null, with: e.people?.length ? e.people.map((p) => p.replace(/%/g, '%25').replace(/,/g, '%2C')).join(',') : null,
  project: e.project && e.project !== o.defaultProject ? e.project : null, remind: e.reminder ?? null,
})
const peopleDec = (v: string) => v.split(',').map((s) => s.trim().replace(/%2C/g, ',').replace(/%25/g, '%')).filter(Boolean)
export interface EventOpts { defaultProject?: string }

export function serializeEvent(e: CalEvent, opts: EventOpts = {}): string {
  const tags = editTags(clean(e.title) || '…', Object.fromEntries(Object.entries(tagsOf(e, opts)).filter(([, v]) => v !== null)) as Record<string, string>)
  return `- ${timePart(e)} ${tags} ${formatComment('event', e.id, metaEntries(e))}`
}

interface Parsed { ev: CalEvent; prefix: string; time: string; sep1: string; sep2: string; content: string; marker: string; hasComment: boolean; extra: [string, unknown][] }

function parseLine(raw: string, docPath: string, line: number, seen: Map<string, number>, opts: EventOpts): Parsed | null {
  const m = LINE_RE.exec(raw)
  if (!m) return null
  const [, prefix, d0, d1, sep1, time, sep2, rest] = m
  const { content, comment, marker } = splitTail(rest, 'event')
  if (!comment && !isCalendarPath(docPath)) return null          // plain lines only count inside calendar docs
  if (!isRealDate(d0) || (d1 && !isRealDate(d1))) return null
  let start: string, end: string, allDay: boolean | undefined
  if (time === 'all-day' || time === '全天') { allDay = true; start = `${d0}T00:00:00`; end = `${d1 || d0}T23:59:00` }
  else {
    if (d1) return null
    const tm = TIME_RANGE_RE.exec(time)!
    if (!validTime(tm[1]) || (tm[3] && !validTime(tm[3]))) return null
    if (tm[2] && !isRealDate(tm[2])) return null
    start = `${d0}T${tm[1]}:00`
    if (tm[3]) end = `${tm[2] || d0}T${tm[3]}:00`
    else { const dt = new Date(`${start}`); dt.setMinutes(dt.getMinutes() + 60); const p = (n: number) => String(n).padStart(2, '0'); end = `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}T${p(dt.getHours())}:${p(dt.getMinutes())}:00` }
  }
  const title = stripTags(content, TAGS)
  if (!title) return null
  const f = comment?.fields ?? {}
  const tag = (n: string) => findTags(content, [n])[0]?.value
  let id = comment?.id
  if (!id) { const base = 'md_ev_' + hash36(docPath + '|' + start + '|' + title); const n = seen.get(base) ?? 0; seen.set(base, n + 1); id = n ? `${base}_${n}` : base }
  const ev: CalEvent = compact({
    id, title, start, end, allDay,
    status: EVENT_STATUSES.includes(f.status as string) ? (f.status as CalEvent['status']) : 'confirmed',
    project: tag('project') ?? opts.defaultProject, people: tag('with') ? peopleDec(tag('with')!) : undefined,
    location: tag('loc'), reminder: tag('remind'),
    syncedTo: strOf(f.synced), local: flag(f.local) || undefined, conflictWith: strOf(f.conflict),
    by: BYS.includes(f.by as string) ? (f.by as CalEvent['by']) : marker ? 'agent' : 'human',
    doc: { path: docPath, line: line + 1 },
  })
  const known = new Set(['status', 'by', 'synced', 'local', 'conflict'])
  const extra = comment ? comment.order.filter((k) => !known.has(k)).map((k) => [k, f[k]] as [string, unknown]) : []
  return { ev, prefix, time: `${d0}${d1 ? '..' + d1 : ''}${sep1}${time}`, sep1, sep2, content, marker, hasComment: !!comment, extra }
}

export function parseEvents(docPath: string, md: string, opts: EventOpts = {}): CalEvent[] {
  const seen = new Map<string, number>(), out: CalEvent[] = []
  for (const l of scanLines(md)) {
    if (l.inFence || l.inFront) continue
    const p = parseLine(l.raw, docPath, l.i, seen, opts)
    if (p) out.push(p.ev)
  }
  return out
}

function locate(md: string, id: string, opts: EventOpts & { docPath?: string }) {
  const seen = new Map<string, number>()
  for (const l of scanLines(md)) {
    if (l.inFence || l.inFront) continue
    const p = parseLine(l.raw, opts.docPath ?? '', l.i, seen, opts)
    if (p && p.ev.id === id) return { ...l, p }
  }
  return null
}

/** Patch one event line (undefined clears a field). Only that line changes. */
export function applyEventPatch(md: string, id: string, patch: Partial<CalEvent>, opts: EventOpts & { docPath?: string } = {}): string {
  const hit = locate(md, id, opts)
  if (!hit) return md
  const { p, i } = hit
  const merged: CalEvent = compact({ ...p.ev, ...patch, id: p.ev.id })
  if (JSON.stringify(compact({ ...merged, doc: undefined })) === JSON.stringify(compact({ ...p.ev, doc: undefined }))) return md
  const timeChanged = timePart(merged) !== timePart(p.ev)
  const time = timeChanged ? timePart(merged) : p.time
  let content = p.content
  if (merged.title !== p.ev.title) content = editTags(clean(merged.title) || '…', Object.fromEntries(Object.entries(tagsOf(merged, opts)).filter(([, v]) => v !== null)) as Record<string, string>)
  else {
    const cur = tagsOf(p.ev, opts), want: Record<string, string | null> = {}, next = tagsOf(merged, opts)
    for (const k of Object.keys(next)) if (next[k] !== cur[k]) want[k] = next[k]
    content = editTags(content, want)
  }
  const sep = timeChanged ? ' ' : p.sep2
  return replaceLine(md, i, `${p.prefix}${time}${sep}${content} ${formatComment('event', merged.id, [...metaEntries(merged), ...p.extra])}${p.marker}`)
}

export function removeEvent(md: string, id: string, opts: EventOpts & { docPath?: string } = {}): string {
  const hit = locate(md, id, opts)
  return hit ? removeLine(md, hit.i) : md
}

/** Insert keeping chronological order among the doc's event lines (after the last event that starts no later), else at the end. */
export function appendEvent(md: string, ev: CalEvent, opts: EventOpts & { docPath?: string } = {}): string {
  const line = serializeEvent(ev, opts)
  const seen = new Map<string, number>()
  let at = -1, lastEvent = -1
  for (const l of scanLines(md)) {
    if (l.inFence || l.inFront) continue
    const p = parseLine(l.raw, opts.docPath ?? 'calendar/_', l.i, seen, opts)
    if (!p) continue
    lastEvent = l.i
    if (p.ev.start <= ev.start) at = l.i + 1
  }
  if (lastEvent < 0) return appendLineAtEnd(md, line)
  if (at < 0) { // earlier than every event: before the first one
    for (const l of scanLines(md)) { if (!l.inFence && !l.inFront && parseLine(l.raw, opts.docPath ?? 'calendar/_', l.i, new Map(), opts)) { at = l.i; break } }
  }
  return insertLine(md, at, line)
}

/** A new, empty month document. */
export function newCalendarDoc(month: string, title: string, created: string): string {
  return `---\ntype: calendar\ncreated: ${created}\nmonth: ${month}\n---\n\n# ${title}\n\n`
}

/** Structured validation of event lines. `isCalendar` = the document is a calendar doc (plain event-looking lines must then parse). */
export function validateEvents(md: string, isCalendar: boolean): MdIssue[] {
  const out: MdIssue[] = [], ids = new Map<string, number>()
  for (const l of scanLines(md)) {
    if (l.inFence || l.inFront) continue
    const cleanRaw = stripInlineCode(l.raw)
    const hasComment = /<!--\s*event:/.test(cleanRaw), ln = l.i + 1
    if (!hasComment && !(isCalendar && /^\s*[-*+]\s+\S/.test(l.raw) && !/^\s*[-*+]\s+\[[ xX]\]/.test(l.raw))) continue
    const m = LINE_RE.exec(cleanRaw)
    if (!m) {
      if (hasComment || LOOSE_RE.test(l.raw)) out.push({ code: 'E_EVENT_FORMAT', line: ln, params: { found: l.raw.trim().slice(0, 28) }, expected: '- YYYY-MM-DD HH:MM-HH:MM title  (or "- YYYY-MM-DD all-day title"; multi-day: YYYY-MM-DD..YYYY-MM-DD all-day)', fix: 'Rewrite the line as "- 2026-11-20 09:30-10:30 title"' })
      continue
    }
    const [, , d0, d1, , time, , rest] = m
    for (const [w, d] of [['start', d0], ['end', d1]] as const) if (d && !isRealDate(d)) out.push({ code: 'E_DATE_FORMAT', line: ln, params: { where: w, value: d }, expected: 'YYYY-MM-DD, a real calendar date', fix: 'Write the date as 2026-11-20' })
    if (time !== 'all-day' && time !== '全天') {
      if (d1) out.push({ code: 'E_EVENT_FORMAT', line: ln, params: { found: `${d0}..${d1} ${time}`.slice(0, 28) }, expected: 'multi-day range YYYY-MM-DD..YYYY-MM-DD is only for all-day events; overnight timed events use YYYY-MM-DD HH:MM-YYYY-MM-DD HH:MM', fix: 'Use "all-day" for multi-day ranges or "- 2026-11-20 23:00-2026-11-21 01:00 title" for overnight timed events' })
      const tm = TIME_RANGE_RE.exec(time)!
      const badEndDate = Boolean(tm[2] && !isRealDate(tm[2]))
      if (badEndDate) out.push({ code: 'E_DATE_FORMAT', line: ln, params: { where: 'end', value: tm[2]! }, expected: 'YYYY-MM-DD, a real calendar date', fix: 'Write a real calendar end date such as 2026-11-21' })
      const bad = !validTime(tm[1]) || (tm[3] && !validTime(tm[3]))
      const endDay = tm[2] || d0
      if (bad) out.push({ code: 'E_EVENT_TIME', line: ln, params: { value: time }, expected: 'HH:MM between 00:00 and 23:59', fix: 'Use 24-hour times such as 09:30' })
      else if (!badEndDate && tm[3] && `${endDay}T${tm[3]}` <= `${d0}T${tm[1]}`) out.push({ code: 'E_EVENT_TIME', line: ln, params: { value: time }, expected: 'the end is after the start', fix: 'Fix the end time, or put the end date in front for overnight events: 23:00-2026-11-21 01:00' })
    } else if (d1 && d1 < d0) out.push({ code: 'E_EVENT_TIME', line: ln, params: { value: `${d0}..${d1}` }, expected: 'the end date is not before the start date', fix: 'Swap the two dates' })
    const { comment } = splitTail(rest, 'event')
    if (!comment) { if (hasComment) out.push({ code: 'E_EVENT_META', line: ln, params: { detail: 'comment is not closed' }, expected: '<!-- event:ID status=… by=… -->', fix: 'Close the comment with -->' }); continue }
    for (const e of comment.errors) out.push({ code: 'E_EVENT_META', line: ln, params: { detail: e }, expected: 'key=value pairs; values with spaces are JSON strings', fix: `Fix or delete the machine comment (${e})` })
    if (!comment.id) out.push({ code: 'E_EVENT_META', line: ln, params: { detail: 'missing id' }, expected: '<!-- event:ID … --> with a non-empty id', fix: 'Add an id after "event:", e.g. <!-- event:e9 -->' })
    const st = comment.fields.status
    if (st !== undefined && !EVENT_STATUSES.includes(String(st))) out.push({ code: 'E_EVENT_STATUS', line: ln, params: { value: String(st) }, expected: 'status is pending, confirmed or cancelled', fix: 'Use one of the three statuses' })
    if (comment.id) { const first = ids.get(comment.id); if (first) out.push({ code: 'E_EVENT_ID_DUP', line: ln, params: { id: comment.id, first }, expected: 'every event id is unique within the document', fix: `Rename the id (first used on line ${first})` }); else ids.set(comment.id, ln) }
  }
  return out
}
