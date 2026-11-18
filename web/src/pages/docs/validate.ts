// Local demo validator for document edits. Mirrors what the platform's server-side validator does to agent writes:
// reject non-compliant edits and say exactly what is wrong, where, what was expected and how to fix it (DESIGN.md §3 #9).
// Pure function, no React. Issues carry a code + line + params; the page turns them into localized text (docs.err.<CODE>.*).

import { validateWorkbench, type WbIssueCode } from '../../lib/workbenchDoc'
import { validateNav, type NavIssueCode } from '../../lib/navDoc'
export { needsApproval } from '../../lib/approval'
import { validateTodos } from '../../lib/mdTodos'
import { validateEvents } from '../../lib/mdEvents'
import type { MdIssueCode } from '../../lib/mdCore'
import { fenceClose, fenceOpen } from '../../lib/mdCore'
import { guideIssue, type GuideReceipt, type WriteSource } from '../../lib/guides'

export type IssueCode = WbIssueCode | NavIssueCode | MdIssueCode | 'E_GUIDE_UNREAD'
  | 'E_FM_MISSING' | 'E_FM_UNCLOSED' | 'E_FM_REQUIRED' | 'E_FM_TYPE'
  | 'E_DATE_FORMAT' | 'E_TASK_FORMAT' | 'E_SECTION_MISSING' | 'E_MARK_FORMAT' | 'E_QUERY_VERB' | 'E_FENCE_UNCLOSED'

/** `expected` / `fix` (English prose for agents) are present on structured errors; the page localizes by code (docs.err.<CODE>.*). */
export interface Issue { code: IssueCode; line: number; params: Record<string, string | number>; expected?: string; fix?: string }

/** Who writes and what that session has read: enables the E_GUIDE_UNREAD rule (agent writes only). */
export interface WriteCtx { path: string; source: WriteSource; receipts: readonly GuideReceipt[]; getBody: (path: string) => string | undefined
  /** vault lookup for `system/nav` (E_NAV_DIR_MISSING); omitted = that check is skipped */ hasDir?: (dir: string) => boolean }

export const KNOWN_TYPES = ['project', 'project-log', 'project-decisions', 'daily', 'person', 'paper', 'note', 'tasks', 'area', 'system', 'workbench', 'calendar', 'guide', 'nav']
export const REQUIRED_KEYS = ['type', 'created']
const DATE_KEYS = ['created', 'updated', 'date', 'due', 'deadline']

/** Fixed sections per document type: each entry lists the accepted heading texts (zh / en). */
export const FIXED_SECTIONS: Record<string, string[][]> = {
  project: [['目标', 'Goal'], ['下一步', 'Next steps'], ['待办', 'Open tasks'], ['近期日志', 'Recent log']],
  daily: [['今日重点', 'Focus'], ['记录', 'Notes']],
  person: [['基本信息', 'Basics'], ['最近互动', 'Recent contact']],
  paper: [['一句话摘要', 'One-line summary'], ['笔记', 'Notes']],
  tasks: [['待办', 'Tasks']],
  'project-log': [['日志', 'Log']],
  'project-decisions': [['决策', 'Decisions']],
  system: [['规则', 'Rules']],
}

export const MARK_RE = /\s*<!--\s*agent:\s*([^@>]+?)\s*@(\d+)\s*([mhd])\s*-->\s*$/
const isRealDate = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const [y, m, d] = s.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

export interface Frontmatter { fields: Record<string, string>; lineOf: Record<string, number>; end: number }
/** end = index (0-based) of the closing `---` line, or -1 when there is no frontmatter / it is unclosed. */
export function parseFrontmatter(body: string): Frontmatter | { unclosed: true } | null {
  const lines = body.split('\n')
  if (lines[0]?.trim() !== '---') return null
  const fields: Record<string, string> = {}, lineOf: Record<string, number> = {}
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') return { fields, lineOf, end: i }
    const m = lines[i].match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/)
    if (m) { fields[m[1]] = m[2].trim(); lineOf[m[1]] = i + 1 }
  }
  return { unclosed: true }
}

export function validate(body: string, write?: WriteCtx): Issue[] {
  const out: Issue[] = []
  const gi = write && guideIssue(write.path, write.source, write.receipts, write.getBody)
  if (gi) out.push(gi)
  const lines = body.split('\n')
  const fm = parseFrontmatter(body)
  let bodyStart = 0

  if (!fm) out.push({ code: 'E_FM_MISSING', line: 1, params: {} })
  else if ('unclosed' in fm) out.push({ code: 'E_FM_UNCLOSED', line: 1, params: {} })
  else {
    bodyStart = fm.end + 1
    for (const k of REQUIRED_KEYS) if (!fm.fields[k]) out.push({ code: 'E_FM_REQUIRED', line: fm.lineOf[k] ?? 1, params: { key: k } })
    if (fm.fields.type && !KNOWN_TYPES.includes(fm.fields.type)) out.push({ code: 'E_FM_TYPE', line: fm.lineOf.type, params: { value: fm.fields.type, list: KNOWN_TYPES.join(', ') } })
    if (fm.fields.type === 'workbench') out.push(...validateWorkbench(body))
    if (fm.fields.type === 'nav') out.push(...validateNav(body, { hasDir: write?.hasDir }))
    for (const k of DATE_KEYS) {
      const v = fm.fields[k]
      if (v && !isRealDate(v)) out.push({ code: 'E_DATE_FORMAT', line: fm.lineOf[k], params: { where: k, value: v } })
    }
  }

  // body scan
  let fence: { line: number; lang: string; len: number } | null = null
  const headings: { text: string; line: number }[] = []
  for (let i = bodyStart; i < lines.length; i++) {
    const raw = lines[i], ln = i + 1
    if (fence) { if (fenceClose(raw, fence.len)) fence = null; continue }
    const fo = fenceOpen(raw)
    if (fo) {
      fence = { line: ln, lang: fo.info, len: fo.len }
      if (fence.lang === 'query') {
        const first = (lines[i + 1] ?? '').trim().split(/\s+/)[0]
        if (first && first !== 'tasks' && !first.startsWith('```')) out.push({ code: 'E_QUERY_VERB', line: ln + 1, params: { verb: first } })
      }
      continue
    }
    if (fence) continue

    const h = raw.match(/^(#{1,6})\s+(.+?)\s*$/)
    if (h) headings.push({ text: h[2].replace(MARK_RE, '').trim(), line: ln })

    // task lines: only `- [ ] text` / `- [x] text` are valid
    if (/^\s*[-*+]\s*\[[ xX_*-]{0,2}\]/.test(raw)) {
      const ok = /^\s*- \[( |x)\] \S/.test(raw)
      if (!ok) out.push({ code: 'E_TASK_FORMAT', line: ln, params: { found: raw.trim().slice(0, 28) } })
    }
    for (const m of raw.matchAll(/@due\(([^)]*)\)/g)) if (!isRealDate(m[1].trim())) out.push({ code: 'E_DATE_FORMAT', line: ln, params: { where: '@due', value: m[1] || '∅' } })

    // provenance markers (ignore text inside inline code)
    const noCode = raw.replace(/`[^`]*`/g, '')
    if (/<!--\s*agent:/.test(noCode) && !MARK_RE.test(noCode)) out.push({ code: 'E_MARK_FORMAT', line: ln, params: {} })
  }
  if (fence) out.push({ code: 'E_FENCE_UNCLOSED', line: fence.line, params: {} })

  // Markdown-native todos / calendar events (lib/mdTodos.ts, lib/mdEvents.ts): machine comments, @prio, ids, event grammar
  const docType = fm && !('unclosed' in fm) ? fm.fields.type : undefined
  for (const i of [...validateTodos(body), ...validateEvents(body, docType === 'calendar')]) out.push({ code: i.code, line: i.line, params: i.params, expected: i.expected, fix: i.fix })

  // fixed sections
  const type = fm && !('unclosed' in fm) ? fm.fields.type : undefined
  const required = type ? FIXED_SECTIONS[type] : undefined
  if (required) {
    required.forEach((variants, idx) => {
      const has = headings.some((h) => variants.some((v) => v.toLowerCase() === h.text.toLowerCase()))
      if (!has) {
        // point at the next required heading that does exist (that's where the missing one belongs), else the end
        let line = lines.length
        for (let j = idx + 1; j < required.length; j++) { const f = headings.find((h) => required[j].some((v) => v.toLowerCase() === h.text.toLowerCase())); if (f) { line = f.line; break } }
        out.push({ code: 'E_SECTION_MISSING', line, params: { zh: variants[0], en: variants[1], type: type! } })
      }
    })
  }
  return out.sort((a, b) => a.line - b.line)
}
