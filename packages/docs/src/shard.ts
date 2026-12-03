// Time-series sharding (spec platform/docs/custom-modules.md §6). Pure, node-runnable; no React.
//   journal/YYYY/MM/YYYY-MM-DD   daily            journal/YYYY/YYYY-Www   weekly (ISO week, owned by the year of its Thursday)
//   journal/YYYY/YYYY-MM         monthly review   ledger/YYYY/<name>      ledgers by year
// Everything that needs a journal path goes through here — never build `journal/${date}` by hand (§6.5 item 8).
import type { Lang } from './types.ts'

const p2 = (n: number) => String(n).padStart(2, '0')
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const utc = (date: string) => { const m = DATE_RE.exec(date); if (!m) throw new Error('bad date ' + date); return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) }

export const JOURNAL_DIR = 'journal'
export const isRealDate = (s: string) => { const m = DATE_RE.exec(s); if (!m) return false; const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] }

/** ISO 8601 week of a `YYYY-MM-DD` date; `year` is the year of the week's Thursday (so 2026-12-31 may be 2026-W53, 2027-01-01 may be 2026-W53). */
export function isoWeek(date: string): { year: number; week: number } {
  const d = utc(date)
  const day = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - day)                    // the Thursday of this week
  const year = d.getUTCFullYear()
  const week = Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7)
  return { year, week }
}
/** Number of ISO weeks in a year (52 or 53). */
export const weeksInYear = (year: number) => isoWeek(`${year}-12-28`).week

export const journalPathOf = (date: string) => `${JOURNAL_DIR}/${date.slice(0, 4)}/${date.slice(5, 7)}/${date}`
export const weekPathOf = (date: string) => { const { year, week } = isoWeek(date); return `${JOURNAL_DIR}/${year}/${year}-W${p2(week)}` }
export const monthPathOf = (date: string) => `${JOURNAL_DIR}/${date.slice(0, 4)}/${date.slice(0, 7)}`
/** Path of a document dated `date` in a user time-series dir. `shard` is the `_module.md` value: `YYYY` or `YYYY/MM` (default). `name` = file name without `.md`. */
export function shardOf(dir: string, date: string, shard: 'YYYY' | 'YYYY/MM' = 'YYYY/MM', name?: string): string {
  const base = shard === 'YYYY' ? `${dir}/${date.slice(0, 4)}` : `${dir}/${date.slice(0, 4)}/${date.slice(5, 7)}`
  return `${base}/${name ?? date}`
}

export type ShardKind = 'daily' | 'week' | 'month'
export interface ShardInfo {
  kind: ShardKind
  year: number; month?: number; week?: number; date?: string
  /** the path is in the sharded layout and its folders agree with the file name */
  ok: boolean
  /** the path where this document belongs (equals `path` when ok) */
  expected: string
  /** an old flat path (`journal/2026-11-18`) */
  legacy?: boolean
}
/** Parse a `journal/…` path. null = not a journal date document (AGENTS.md, odd names…). */
export function parseShardPath(path: string): ShardInfo | null {
  if (!path.startsWith(JOURNAL_DIR + '/')) return null
  const segs = path.split('/').slice(1)
  const name = segs[segs.length - 1]
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(name)
  if (m && isRealDate(name)) {
    const expected = journalPathOf(name)
    return { kind: 'daily', year: +m[1], month: +m[2], date: name, ok: path === expected, expected, legacy: segs.length === 1 }
  }
  m = /^(\d{4})-W(\d{2})$/.exec(name)
  if (m) {
    const year = +m[1], week = +m[2], maxW = weeksInYear(year)
    const validWeek = week >= 1 && week <= maxW
    const expected = validWeek ? `${JOURNAL_DIR}/${year}/${name}` : `${JOURNAL_DIR}/${year}/${year}-W01..W${p2(maxW)}`
    return { kind: 'week', year, week, ok: path === expected && validWeek, expected, legacy: segs.length === 1 }
  }
  m = /^(\d{4})-(\d{2})$/.exec(name)
  if (m && +m[2] >= 1 && +m[2] <= 12) {
    const expected = `${JOURNAL_DIR}/${m[1]}/${name}`
    return { kind: 'month', year: +m[1], month: +m[2], ok: path === expected, expected, legacy: segs.length === 1 }
  }
  return null
}

/**
 * Old flat journal path → sharded path (the built-in redirect of §6.5 item 6: `[[journal/2026-11-17]]` keeps working).
 * undefined when `path` is not a legacy flat journal path.
 */
export function legacyJournalRedirect(path: string): string | undefined {
  const info = parseShardPath(path)
  if (!info?.legacy || info.expected === path) return undefined
  if (info.kind === 'week' && (info.week === undefined || info.week < 1 || info.week > weeksInYear(info.year))) return undefined
  return info.expected
}
/** Resolve a link target through the legacy redirect and an optional `redirect` table (old path → new path, written by doc_move). One hop each, no cycles. */
export function redirectPath(path: string, table?: Readonly<Record<string, string>>): string {
  const t = table?.[path]
  if (t) return t
  return legacyJournalRedirect(path) ?? path
}

/* ------------------------------------------------------------------ journal document template */
const WEEKDAYS: Record<Lang, string[]> = {
  zh: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'],
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
}
export const weekdayOf = (date: string, lang: Lang) => WEEKDAYS[lang][utc(date).getUTCDay()]

/** The body `doc_create(type:'daily')` writes: frontmatter + fixed sections (Focus / Notes) + optional evening wrap-up. */
export function newJournalDoc(date: string, lang: Lang): string {
  const zh = lang === 'zh'
  return [
    '---',
    'type: daily',
    `created: ${date}`,
    '---',
    `# ${date} ${weekdayOf(date, lang)}`,
    '',
    `## ${zh ? '今日重点' : 'Focus'}`,
    '',
    `## ${zh ? '记录' : 'Notes'}`,
    '',
    `## ${zh ? '收尾与明日' : 'Wrap-up & tomorrow'}`,
    '',
  ].join('\n')
}
