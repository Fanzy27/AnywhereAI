// Local demo validator for document edits. Mirrors what the platform's server-side validator does to agent writes:
// reject non-compliant edits and say exactly what is wrong, where, what was expected and how to fix it (DESIGN.md §3 #9).
// Pure function, no React. Issues carry a code + line + params; the page turns them into localized text (docs.err.<CODE>.*).

import { validateWorkbench, type WbIssueCode } from './workbenchDoc.ts'
import { validateNav, type NavIssueCode } from './navDoc.ts'
import { validateProjectConfigDoc, type ProjectConfigIssueCode } from './projectConfig.ts'
import { validateBotOrgDoc, type BotOrgIssueCode } from './botOrg.ts'
export { needsApproval } from './approval.ts'
import { validateTodos } from './mdTodos.ts'
import { validateEvents } from './mdEvents.ts'
import type { MdIssueCode } from './mdCore.ts'
import { fenceClose, fenceOpen } from './mdCore.ts'
import { guideIssue, type GuideReceipt, type WriteSource } from './guides.ts'
import { journalPathOf, monthPathOf, parseShardPath, shardOf, weekPathOf } from './shard.ts'
import { isHtmlDocPath } from './htmlDoc.ts'

export type IssueCode = WbIssueCode | NavIssueCode | ProjectConfigIssueCode | BotOrgIssueCode | MdIssueCode | 'E_GUIDE_UNREAD'
  | 'E_FM_MISSING' | 'E_FM_UNCLOSED' | 'E_FM_REQUIRED' | 'E_FM_TYPE'
  | 'E_DATE_FORMAT' | 'E_TASK_FORMAT' | 'E_SECTION_MISSING' | 'E_MARK_FORMAT' | 'E_QUERY_VERB' | 'E_FENCE_UNCLOSED'

export type WarningCode = 'W_SHARD_PATH' | 'W_MISSING_SUMMARY' | 'W_DOC_TOO_LONG' | 'W_RAW_INTERNAL_REF'

/** HTML tags explicitly whitelisted in Obsidian-compatible human Markdown docs (collapsible blocks). */
export const ALLOWED_MARKDOWN_HTML_TAGS: ReadonlySet<string> = new Set(['details', 'summary'])

/** Mechanical prose length threshold for `W_DOC_TOO_LONG` on human-facing documents (visible prose outside code fences & `<details>`). */
export const HUMAN_DOC_MAX_VISIBLE_PROSE_CHARS = 3_000

/** `expected` / `fix` (English prose for agents) are present on structured errors; the page localizes by code (docs.err.<CODE>.*). */
export interface Issue { code: IssueCode; line: number; params: Record<string, string | number>; expected?: string; fix?: string }

/** Non-blocking validation warning (returned alongside `errors` by `validateDocument()` and on successful `commit()`). */
export interface ValidationWarning { code: WarningCode; line: number; params: Record<string, string | number>; expected: string; fix: string }

/** Who writes and what that session has read: enables the E_GUIDE_UNREAD rule (agent writes only). */
export interface WriteCtx { path: string; source: WriteSource; receipts: readonly GuideReceipt[]; getBody: (path: string) => string | undefined
  /** vault lookup for `system/nav` (E_NAV_DIR_MISSING); omitted = that check is skipped */ hasDir?: (dir: string) => boolean }

export const KNOWN_TYPES = ['project', 'project-log', 'project-decisions', 'project-config', 'daily', 'review-week', 'review-month', 'person', 'paper', 'note', 'html', 'tasks', 'area', 'system', 'workbench', 'calendar', 'guide', 'nav', 'memory', 'bot-org', 'bot-profile', 'bot-memory']
export const REQUIRED_KEYS = ['type', 'created']
const DATE_KEYS = ['created', 'updated', 'date', 'due', 'deadline']

/**
 * Fixed sections per document type.
 * Index 0 is the canonical zh heading, index 1 is the canonical en heading; any further entries are accepted natural synonyms.
 */
export const FIXED_SECTIONS: Record<string, string[][]> = {
  project: [
    ['目标', 'Goal', '背景与目标'],
    ['下一步', 'Next steps', '当前下一步'],
    ['待办', 'Open tasks', 'Tasks'],
    ['近期日志', 'Recent log', '进展日志', '日志'],
  ],
  daily: [
    ['今日重点', 'Focus', '今日焦点'],
    ['记录', 'Notes', '今日记录', '流水记录'],
  ],
  person: [
    ['基本信息', 'Basics', '档案'],
    ['最近互动', 'Recent contact', '互动记录'],
  ],
  paper: [
    ['一句话摘要', 'One-line summary', '核心摘要'],
    ['笔记', 'Notes', '阅读笔记'],
  ],
  tasks: [['待办', 'Tasks', '待办事项']],
  'project-log': [['日志', 'Log', '进展日志']],
  'project-decisions': [['决策', 'Decisions', '决策记录']],
  memory: [
    ['关于我', 'About me'],
    ['文档库全景', 'Vault atlas'],
  ],
  'bot-org': [
    ['总管（根）', 'Chief (root)', '总管'],
    ['成员与汇报关系', 'Members & reporting', '汇报关系', '成员'],
  ],
  'bot-profile': [
    ['职责与定位', 'Role & scope', '职责'],
    ['擅长与可承接的任务', 'Capabilities & tasks', '可承接的任务', '能力与范围'],
  ],
  'bot-memory': [
    ['专属长期要求', 'Standing instructions', '长期要求'],
    ['常用工作偏好与经验', 'Preferences & lessons', '工作偏好与经验', '经验与偏好'],
  ],
  system: [['规则', 'Rules']],
}

export const MARK_RE = /\s*<!--\s*agent:\s*([^@>]+?)\s*@(\d+)\s*([mhd])\s*-->\s*$/
const isRealDate = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const [y, m, d] = s.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

export interface FrontmatterDuplicate { key: string; line: number; first: number; value: string }
export interface FrontmatterSyntaxError { line: number; detail: string }
export interface Frontmatter {
  fields: Record<string, string>
  lineOf: Record<string, number>
  end: number
  byteLength?: number
  duplicates?: FrontmatterDuplicate[]
  syntaxErrors?: FrontmatterSyntaxError[]
}

const stripCr = (line: string) => (line.endsWith('\r') ? line.slice(0, -1) : line)

function utf8Len(s: string): number {
  let bytes = 0
  for (let i = 0; i < s.length; i++) {
    const cp = s.charCodeAt(i)
    if (cp < 0x80) bytes += 1
    else if (cp < 0x800) bytes += 2
    else if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) { bytes += 4; i++ }
    else bytes += 3
  }
  return bytes
}

function checkQuotedScalar(val: string): string | null {
  if (!val) return null
  const q = val[0]
  if (q !== '"' && q !== "'") return null
  let i = 1
  if (q === '"') {
    while (i < val.length) {
      if (val[i] === '\\') { i += 2; continue }
      if (val[i] === '"') {
        const rest = val.slice(i + 1).trim()
        if (rest && !rest.startsWith('#')) return 'unexpected trailing characters after double-quoted scalar'
        return null
      }
      i++
    }
    return 'unclosed double-quoted string'
  }
  while (i < val.length) {
    if (val[i] === "'" && val[i + 1] === "'") { i += 2; continue }
    if (val[i] === "'") {
      const rest = val.slice(i + 1).trim()
      if (rest && !rest.startsWith('#')) return 'unexpected trailing characters after single-quoted scalar'
      return null
    }
    i++
  }
  return 'unclosed single-quoted string'
}

function stripUnquotedComment(raw: string): string {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (inDouble) {
      if (ch === '\\') { i++; continue }
      if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (ch === "'" && raw[i + 1] === "'") { i++; continue }
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '"') { inDouble = true; continue }
    if (ch === "'") { inSingle = true; continue }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]!))) return raw.slice(0, i).trim()
  }
  return raw.trim()
}

function unquoteFmVal(raw: string | undefined): string {
  if (!raw) return ''
  const v = stripUnquotedComment(raw)
  if (v.length >= 2 && v[0] === '"' && v.endsWith('"')) {
    return v.slice(1, -1).replace(/\\(["\\])/g, '$1').trim()
  }
  if (v.length >= 2 && v[0] === "'" && v.endsWith("'")) {
    return v.slice(1, -1).replace(/''/g, "'").trim()
  }
  return v
}

/** end = index (0-based) of the closing `---` line, or -1 when there is no frontmatter / it is unclosed. */
export function parseFrontmatter(body: string): Frontmatter | { unclosed: true } | null {
  const lines = body.split('\n').map(stripCr)
  const firstLine = (lines[0] ?? '').replace(/^\uFEFF/, '')
  if (firstLine.trim() !== '---') return null
  const fields: Record<string, string> = {}, lineOf: Record<string, number> = {}
  const duplicates: FrontmatterDuplicate[] = []
  const syntaxErrors: FrontmatterSyntaxError[] = []
  let byteLength = 0
  let lastKey: string | null = null
  let lastKeyAllowsSeq = false
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!
    if (line.trim() === '---') {
      return {
        fields,
        lineOf,
        end: i,
        byteLength,
        ...(duplicates.length ? { duplicates } : {}),
        ...(syntaxErrors.length ? { syntaxErrors } : {}),
      }
    }
    byteLength += utf8Len(line) + 1
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    if (/^[ \t]+\S/.test(line)) {
      if (lastKey === null) syntaxErrors.push({ line: i + 1, detail: 'unexpected indentation before any frontmatter key' })
      continue
    }
    if (/^-(?:\s+.*)?$/.test(line)) {
      if (!lastKeyAllowsSeq) syntaxErrors.push({ line: i + 1, detail: 'unexpected list item at top level of frontmatter' })
      continue
    }
    const m = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/)
    if (m) {
      const key = m[1]!, val = m[2]!.trim()
      lastKey = key
      lastKeyAllowsSeq = val === '' || /^[|>][-+]?\d*$/.test(val)
      const qErr = checkQuotedScalar(val)
      if (qErr) syntaxErrors.push({ line: i + 1, detail: qErr })
      if (Object.hasOwn(fields, key)) {
        duplicates.push({ key, line: i + 1, first: lineOf[key]!, value: val })
      } else {
        fields[key] = val
        lineOf[key] = i + 1
      }
    } else {
      syntaxErrors.push({ line: i + 1, detail: `invalid frontmatter line "${line.trim().slice(0, 60)}"` })
    }
  }
  return { unclosed: true }
}

export function validate(body: string, write?: WriteCtx): Issue[] {
  const out: Issue[] = []
  const gi = write && guideIssue(write.path, write.source, write.receipts, write.getBody)
  if (gi) out.push(gi)
  if (write?.path && isHtmlDocPath(write.path)) {
    return out
  }
  const lines = body.split('\n').map(stripCr)
  const fm = parseFrontmatter(body)
  let bodyStart = 0

  if (!fm) {
    out.push({
      code: 'E_FM_MISSING',
      line: 1,
      params: {},
      expected: 'YAML frontmatter at line 1 delimited by `---` containing at least `type` and `created`',
      fix: 'prepend `---\\ntype: <type>\\ncreated: YYYY-MM-DD\\n---` at the top of the document',
    })
  } else if ('unclosed' in fm) {
    out.push({
      code: 'E_FM_UNCLOSED',
      line: 1,
      params: {},
      expected: 'a closing `---` line after the frontmatter fields',
      fix: 'add a closing `---` line on its own line immediately after the frontmatter block',
    })
  } else {
    bodyStart = fm.end + 1
    const fmType = unquoteFmVal(fm.fields.type)
    for (const k of REQUIRED_KEYS) {
      if (!unquoteFmVal(fm.fields[k])) {
        out.push({
          code: 'E_FM_REQUIRED',
          line: fm.lineOf[k] ?? 1,
          params: { key: k },
          expected: `frontmatter field \`${k}\``,
          fix: k === 'type'
            ? `add \`type: <one of: ${KNOWN_TYPES.join(', ')}>\` inside the frontmatter block`
            : `add \`${k}: YYYY-MM-DD\` inside the frontmatter block`,
        })
      }
    }
    if (fmType && !KNOWN_TYPES.includes(fmType)) {
      out.push({
        code: 'E_FM_TYPE',
        line: fm.lineOf.type,
        params: { value: fmType, list: KNOWN_TYPES.join(', ') },
        expected: `one of: ${KNOWN_TYPES.join(', ')}`,
        fix: `change \`type: ${fmType}\` to a valid document type (${KNOWN_TYPES.join(', ')})`,
      })
    }
    if (fmType === 'workbench') out.push(...validateWorkbench(body))
    if (fmType === 'nav') out.push(...validateNav(body, { hasDir: write?.hasDir }))
    if (fmType === 'project-config') out.push(...validateProjectConfigDoc(body))
    if (fmType === 'bot-org') out.push(...validateBotOrgDoc(body))
    for (const k of DATE_KEYS) {
      const v = unquoteFmVal(fm.fields[k])
      if (v && !isRealDate(v)) {
        out.push({
          code: 'E_DATE_FORMAT',
          line: fm.lineOf[k],
          params: { where: k, value: v },
          expected: `${k}: real calendar date in YYYY-MM-DD format (e.g. 2026-11-27)`,
          fix: `replace \`${k}: ${v}\` with a real YYYY-MM-DD date`,
        })
      }
    }
    // Also validate duplicate occurrences of DATE_KEYS and type so a later valid key cannot hide an earlier/later invalid one.
    for (const d of fm.duplicates ?? []) {
      const dv = unquoteFmVal(d.value)
      if (DATE_KEYS.includes(d.key) && dv && !isRealDate(dv)) {
        out.push({
          code: 'E_DATE_FORMAT',
          line: d.line,
          params: { where: d.key, value: dv },
          expected: `${d.key}: real calendar date in YYYY-MM-DD format (e.g. 2026-11-27)`,
          fix: `replace \`${d.key}: ${dv}\` with a real YYYY-MM-DD date`,
        })
      } else if (d.key === 'type' && dv && !KNOWN_TYPES.includes(dv)) {
        out.push({
          code: 'E_FM_TYPE',
          line: d.line,
          params: { value: dv, list: KNOWN_TYPES.join(', ') },
          expected: `one of: ${KNOWN_TYPES.join(', ')}`,
          fix: `change \`type: ${dv}\` to a valid document type (${KNOWN_TYPES.join(', ')})`,
        })
      }
    }
  }

  // body scan
  let fence: { line: number; lang: string; len: number; char: '`' | '~' } | null = null
  const headings: { text: string; line: number }[] = []
  for (let i = bodyStart; i < lines.length; i++) {
    const raw = lines[i], ln = i + 1
    if (fence) { if (fenceClose(raw, fence.len, fence.char)) fence = null; continue }
    const fo = fenceOpen(raw)
    if (fo) {
      fence = { line: ln, lang: fo.info, len: fo.len, char: fo.char }
      if (fence.lang === 'query') {
        const first = (lines[i + 1] ?? '').trim().split(/\s+/)[0]
        if (first && first !== 'tasks' && !fenceClose(lines[i + 1] ?? '', fence.len, fence.char)) {
          out.push({
            code: 'E_QUERY_VERB',
            line: ln + 1,
            params: { verb: first },
            expected: 'query block starting with `tasks` (e.g. `tasks project=Name done=false`)',
            fix: `replace \`${first}\` with \`tasks\``,
          })
        }
      }
      continue
    }
    if (fence) continue

    const h = raw.match(/^(#{1,6})\s+(.+?)\s*$/)
    if (h) headings.push({ text: h[2].replace(MARK_RE, '').trim(), line: ln })

    // task lines: only `- [ ] text` / `- [x] text` are valid
    if (/^\s*[-*+]\s*\[[ xX_*-]{0,2}\]/.test(raw)) {
      const ok = /^\s*- \[( |x)\] \S/.test(raw)
      if (!ok) {
        out.push({
          code: 'E_TASK_FORMAT',
          line: ln,
          params: { found: raw.trim().slice(0, 28) },
          expected: '`- [ ] task text` or `- [x] task text` (hyphen, space, `[ ]` or `[x]`, single space, non-empty text)',
          fix: 'rewrite this task line using `- [ ] <text>` (open) or `- [x] <text>` (done)',
        })
      }
    }
    // provenance markers & inline @due tags (ignore text inside inline code)
    const noCode = raw.replace(/`[^`]*`/g, '')
    for (const m of noCode.matchAll(/@due\(([^)]*)\)/g)) {
      if (!isRealDate(m[1].trim())) {
        out.push({
          code: 'E_DATE_FORMAT',
          line: ln,
          params: { where: '@due', value: m[1] || '∅' },
          expected: '@due(YYYY-MM-DD) with a real calendar date',
          fix: `change \`@due(${m[1]})\` to a real date like \`@due(2026-11-27)\``,
        })
      }
    }
    if (/<!--\s*agent:/.test(noCode) && !MARK_RE.test(noCode)) {
      out.push({
        code: 'E_MARK_FORMAT',
        line: ln,
        params: {},
        expected: 'trailing provenance marker `<!-- agent:<name>@<num><m|h|d> -->` at end of line',
        fix: 'rewrite the provenance comment at the end of the line as `<!-- agent:<name>@0m -->`',
      })
    }
  }
  if (fence) {
    out.push({
      code: 'E_FENCE_UNCLOSED',
      line: fence.line,
      params: {},
      expected: `a closing code fence matching line ${fence.line}`,
      fix: `add \`${fence.char.repeat(fence.len)}\` on its own line to close the code fence opened on line ${fence.line}`,
    })
  }

  // Markdown-native todos / calendar events (lib/mdTodos.ts, lib/mdEvents.ts): machine comments, @prio, ids, event grammar
  const docType = fm && !('unclosed' in fm) ? unquoteFmVal(fm.fields.type) : undefined
  for (const i of [...validateTodos(body), ...validateEvents(body, docType === 'calendar')]) out.push({ code: i.code, line: i.line, params: i.params, expected: i.expected, fix: i.fix })

  // fixed sections
  const type = docType
  const required = type ? FIXED_SECTIONS[type] : undefined
  if (required) {
    const allReqSummary = required.map((v) => `## ${v[0]} / ## ${v[1]}`).join(', ')
    required.forEach((variants, idx) => {
      const has = headings.some((h) => variants.some((v) => v.toLowerCase() === h.text.toLowerCase()))
      if (!has) {
        // point at the next required heading that does exist (that's where the missing one belongs), else the end
        let line = lines.length
        for (let j = idx + 1; j < required.length; j++) { const f = headings.find((h) => required[j].some((v) => v.toLowerCase() === h.text.toLowerCase())); if (f) { line = f.line; break } }
        out.push({
          code: 'E_SECTION_MISSING',
          line,
          params: { zh: variants[0], en: variants[1], type: type! },
          expected: `required section heading \`## ${variants[0]}\` (or \`## ${variants[1]}\`) for \`type: ${type}\` (all required: ${allReqSummary})`,
          fix: `add \`## ${variants[0]}\` (or \`## ${variants[1]}\`) section to this \`${type}\` document`,
        })
      }
    })
  }
  return out.sort((a, b) => a.line - b.line)
}

/**
 * Check `journal/`, `calendar/`, or user `_module.md` `shard:` layout. Pure; returns `null` when path matches or is non-sharded.
 */
export function shardWarningOf(
  path: string,
  body?: string,
  opts?: { shard?: 'YYYY' | 'YYYY/MM' | 'none'; moduleDir?: string },
): ValidationWarning | null {
  const base = path.split('/').pop() ?? ''
  if (base === 'AGENTS.md' || base === '_module.md') return null

  const fm = body ? parseFrontmatter(body) : null
  const fields = fm && !('unclosed' in fm) ? fm.fields : {}
  const lineOf = fm && !('unclosed' in fm) ? fm.lineOf : {}
  const created = unquoteFmVal(fields.created)
  const docType = unquoteFmVal(fields.type)

  if (path.startsWith('journal/')) {
    const info = parseShardPath(path)
    if (info !== null) {
      if (info.ok) return null
      return {
        code: 'W_SHARD_PATH',
        line: 1,
        params: { path, expected: info.expected, kind: info.kind, legacy: info.legacy ? 1 : 0 },
        expected: info.legacy
          ? `sharded journal path "${info.expected}" (flat path is legacy)`
          : `journal path following shard layout "${info.expected}"`,
        fix: `move or rename this document to "${info.expected}"`,
      }
    }
    if (/^\d{4}/.test(base)) {
      const expected = 'journal/YYYY/MM/YYYY-MM-DD | journal/YYYY/YYYY-Www | journal/YYYY/YYYY-MM'
      return {
        code: 'W_SHARD_PATH',
        line: 1,
        params: { path, expected, kind: 'invalid', legacy: 0 },
        expected: `journal path matching ${expected}`,
        fix: 'rename or move the document into the standard journal/YYYY/MM/YYYY-MM-DD structure',
      }
    }
    if (docType === 'daily' || docType === 'review-week' || docType === 'review-month') {
      const expected = isRealDate(created)
        ? (docType === 'daily' ? journalPathOf(created) : docType === 'review-week' ? weekPathOf(created) : monthPathOf(created))
        : (docType === 'daily' ? 'journal/YYYY/MM/YYYY-MM-DD' : docType === 'review-week' ? 'journal/YYYY/YYYY-Www' : 'journal/YYYY/YYYY-MM')
      return {
        code: 'W_SHARD_PATH',
        line: lineOf.created ?? lineOf.type ?? 1,
        params: { path, expected, kind: docType === 'daily' ? 'daily' : docType === 'review-week' ? 'week' : 'month', legacy: 0 },
        expected: `sharded ${docType} path "${expected}"`,
        fix: `move this ${docType} note to "${expected}"`,
      }
    }
    return null
  }

  if (path.startsWith('calendar/')) {
    if (base === 'recurring') return null
    if (/^calendar\/\d{4}-(0[1-9]|1[0-2])$/.test(path)) return null
    const fmMonth = unquoteFmVal(fields.month)
    const monthMatch = /^\d{4}-(0[1-9]|1[0-2])$/.test(fmMonth)
      ? fmMonth
      : /^\d{4}-(0[1-9]|1[0-2])/.test(created)
        ? created.slice(0, 7)
        : /^(\d{4}-(0[1-9]|1[0-2]))/.exec(base)?.[1]
    const expected = monthMatch ? `calendar/${monthMatch}` : 'calendar/YYYY-MM'
    return {
      code: 'W_SHARD_PATH',
      line: lineOf.month ?? lineOf.created ?? 1,
      params: { path, expected, kind: 'calendar', legacy: 0 },
      expected: `calendar month path "${expected}"`,
      fix: `move this calendar document to "${expected}"`,
    }
  }

  if ((opts?.shard === 'YYYY' || opts?.shard === 'YYYY/MM') && opts.moduleDir && path.startsWith(opts.moduleDir + '/')) {
    const rel = path.slice(opts.moduleDir.length + 1)
    const datePrefix = /^(\d{4})-(\d{2})-(\d{2})/.exec(base)
    const dateStr = (datePrefix && isRealDate(datePrefix[0])) ? datePrefix[0] : (isRealDate(created) ? created : undefined)

    if (opts.shard === 'YYYY') {
      const m = /^(\d{4})\/(.+)$/.exec(rel)
      const ok = !!m && (!datePrefix || m[1] === datePrefix[1])
      if (ok) return null
      const expected = dateStr ? shardOf(opts.moduleDir, dateStr, 'YYYY', base) : `${opts.moduleDir}/YYYY/${base}`
      return {
        code: 'W_SHARD_PATH',
        line: 1,
        params: { path, expected, kind: 'module', shard: 'YYYY' },
        expected: `document under "${opts.moduleDir}/YYYY/..." matching shard: YYYY`,
        fix: `move this document to "${expected}"`,
      }
    }

    const m = /^(\d{4})\/(0[1-9]|1[0-2])\/(.+)$/.exec(rel)
    const ok = !!m && (!datePrefix || (m[1] === datePrefix[1] && m[2] === datePrefix[2]))
    if (ok) return null
    const expected = dateStr ? shardOf(opts.moduleDir, dateStr, 'YYYY/MM', base) : `${opts.moduleDir}/YYYY/MM/${base}`
    return {
      code: 'W_SHARD_PATH',
      line: 1,
      params: { path, expected, kind: 'module', shard: 'YYYY/MM' },
      expected: `document under "${opts.moduleDir}/YYYY/MM/..." matching shard: YYYY/MM`,
      fix: `move this document to "${expected}"`,
    }
  }

  return null
}

const QUALITY_META_TYPES: ReadonlySet<string> = new Set([
  'system', 'workbench', 'nav', 'guide', 'module', 'bot-org', 'bot-profile', 'bot-memory', 'project-config',
])
const SUMMARY_EXEMPT_TYPES: ReadonlySet<string> = new Set(['daily', 'calendar', 'tasks', 'memory'])
const LONG_DOC_EXEMPT_TYPES: ReadonlySet<string> = new Set(['project-log', 'calendar', 'memory', 'tasks'])
const QUALITY_TODO_BANNER_RE = /^>\s*(?:所属待办清单|Parent list)[：:]/m
const QUALITY_TODO_SLUG_RE = /(?:^todo[-_]|-(?:td|cand)[a-z0-9]{2,}$)/i
const RAW_LOCAL_PATH_RE = /(?:^|[\s(`"'：:（【\[])((?:\/Users\/|\/home\/|\/private\/|\/Volumes\/|[A-Za-z]:\\Users\\)[^\s)`"'<>\]）】]+)/g
const RAW_INTERNAL_ID_RE = /\b(?:ses|tk|acc)_[A-Za-z0-9_-]{3,}\b/g
const DETAILS_OPEN_RE = /<details(?:\s[^>]*)?>/gi
const DETAILS_CLOSE_RE = /<\/details\s*>/gi
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/

function isAgentDocForQuality(path: string | undefined, docType: string, fmAudience: string, bodyAfterFm: string): boolean {
  if (fmAudience === 'agent') return true
  if (docType && QUALITY_META_TYPES.has(docType)) return true
  const norm = (path ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '')
  const lower = norm.toLowerCase()
  const base = lower.split('/').pop() ?? ''
  if (base === 'agents' || base === '_module') return true
  if (lower === 'bots' || lower.startsWith('bots/')) return true
  if (lower === 'handoffs' || lower.startsWith('handoffs/')) return true
  if (lower === 'system' || lower.startsWith('system/')) return true
  if (/^projects\/.+\/config$/.test(lower)) return true
  if (lower.startsWith('inbox/task-details/') || lower.startsWith('inbox/tasks/')) return true
  if (/\/task-details\/.+/.test(lower) || /^projects\/.+\/tasks\/.+/.test(lower)) return true
  if ((!docType || docType === 'note') && QUALITY_TODO_BANNER_RE.test(bodyAfterFm.slice(0, 800))) return true
  if ((!docType || docType === 'note') && lower.startsWith('projects/') && QUALITY_TODO_SLUG_RE.test(base)) return true
  return false
}

/**
 * Mechanical non-blocking style/signal warnings (`W_MISSING_SUMMARY`, `W_DOC_TOO_LONG`, `W_RAW_INTERNAL_REF`)
 * for human-facing Markdown docs (v4 E2). Never emits blocking `E_*` codes.
 * `<details>` and `<summary>` blocks are whitelisted and collapsed content does not count toward `W_DOC_TOO_LONG`.
 */
export function docQualityWarningsOf(
  path: string | undefined,
  body: string,
  opts?: { source?: WriteSource },
): ValidationWarning[] {
  if (path && isHtmlDocPath(path)) return []
  const baseName = (path ?? '').split('/').pop() ?? ''
  if (baseName === 'AGENTS.md' || baseName === '_module.md') return []

  const fm = parseFrontmatter(body)
  if (!fm || 'unclosed' in fm) return []

  const docType = unquoteFmVal(fm.fields.type)
  const fmAudience = unquoteFmVal(fm.fields.audience).toLowerCase()
  const lines = body.split('\n').map(stripCr)
  const bodyLines = lines.slice(fm.end + 1)
  const bodyAfterFm = bodyLines.join('\n')

  if (isAgentDocForQuality(path, docType, fmAudience, bodyAfterFm)) return []

  const warnings: ValidationWarning[] = []

  // 1) W_MISSING_SUMMARY
  if (!SUMMARY_EXEMPT_TYPES.has(docType)) {
    const hasSummaryKey = Object.hasOwn(fm.fields, 'summary')
    const hasSummaryVal = Boolean(unquoteFmVal(fm.fields.summary))
    if (!hasSummaryVal) {
      const isBlankHumanStarter =
        opts?.source === 'human' &&
        hasSummaryKey &&
        !bodyLines.some((l) => {
          const t = l.trim()
          return t !== '' && !t.startsWith('#') && !t.startsWith('>') && !t.startsWith('```') && !/^- \[\[.+\]\]$/.test(t) && !/^tasks\s+/.test(t)
        })
      if (!isBlankHumanStarter) {
        warnings.push({
          code: 'W_MISSING_SUMMARY',
          line: fm.lineOf.summary ?? fm.lineOf.type ?? 1,
          params: { type: docType || 'note' },
          expected: 'a concise one-line `summary:` field in frontmatter for human-facing documents',
          fix: 'add `summary: <one-line takeaway>` inside the YAML frontmatter block',
        })
      }
    }
  }

  // Single pass over body lines for W_DOC_TOO_LONG and W_RAW_INTERNAL_REF
  let fence: { len: number; char: '`' | '~' } | null = null
  let detailsDepth = 0
  let hasDetails = false
  let inHtmlComment = false
  let headingCount = 0
  let totalVisibleProse = 0
  let currentSectionProse = 0
  let maxSectionProse = 0

  let rawRefCount = 0
  let firstRawRefLine = 0
  let firstRawRefSample = ''

  for (let idx = 0; idx < bodyLines.length; idx++) {
    const raw = bodyLines[idx]!
    const ln = fm.end + 2 + idx
    if (fence) {
      if (fenceClose(raw, fence.len, fence.char)) fence = null
      continue
    }
    const fo = fenceOpen(raw)
    if (fo) {
      fence = { len: fo.len, char: fo.char }
      continue
    }

    // Strip HTML comments (single-line or multi-line) before checking prose and internal refs.
    let cleaned = raw
    if (inHtmlComment) {
      const endIdx = cleaned.indexOf('-->')
      if (endIdx < 0) continue
      cleaned = cleaned.slice(endIdx + 3)
      inHtmlComment = false
    }
    while (cleaned.includes('<!--')) {
      const startIdx = cleaned.indexOf('<!--')
      const endIdx = cleaned.indexOf('-->', startIdx + 4)
      if (endIdx < 0) {
        cleaned = cleaned.slice(0, startIdx)
        inHtmlComment = true
        break
      }
      cleaned = cleaned.slice(0, startIdx) + cleaned.slice(endIdx + 3)
    }

    // Check raw internal refs (outside fenced code blocks and HTML comments; allow valid `[[worker:ses_...|...]]` links)
    const refScan = cleaned.replace(/\[\[worker:[^\]]+\]\]/g, '')
    for (const m of refScan.matchAll(RAW_LOCAL_PATH_RE)) {
      const hit = m[1]
      if (hit) {
        rawRefCount++
        if (!firstRawRefLine) { firstRawRefLine = ln; firstRawRefSample = hit.slice(0, 80) }
      }
    }
    for (const m of refScan.matchAll(RAW_INTERNAL_ID_RE)) {
      const hit = m[0]
      if (hit) {
        rawRefCount++
        if (!firstRawRefLine) { firstRawRefLine = ln; firstRawRefSample = hit.slice(0, 80) }
      }
    }

    // Track `<details>` / `</details>` collapsible blocks (Obsidian-compatible, whitelisted)
    const openMatches = cleaned.match(DETAILS_OPEN_RE)?.length ?? 0
    const closeMatches = cleaned.match(DETAILS_CLOSE_RE)?.length ?? 0
    if (openMatches > 0) hasDetails = true
    const wasInsideDetails = detailsDepth > 0
    if (openMatches > 0 || closeMatches > 0) {
      detailsDepth = Math.max(0, detailsDepth + openMatches - closeMatches)
      // Lines containing `<details>` or `</details>` markers are structural wrapper tags, not raw prose.
      continue
    }
    if (wasInsideDetails) continue

    const trimmed = cleaned.trim()
    if (!trimmed) continue
    if (/^#{2,6}\s+\S/.test(trimmed)) {
      headingCount++
      if (currentSectionProse > maxSectionProse) maxSectionProse = currentSectionProse
      currentSectionProse = 0
      continue
    }
    if (/^#\s+\S/.test(trimmed) || TABLE_SEP_RE.test(trimmed)) continue
    totalVisibleProse += trimmed.length
    currentSectionProse += trimmed.length
  }
  if (currentSectionProse > maxSectionProse) maxSectionProse = currentSectionProse

  // 2) W_DOC_TOO_LONG
  if (
    !LONG_DOC_EXEMPT_TYPES.has(docType) &&
    totalVisibleProse > HUMAN_DOC_MAX_VISIBLE_PROSE_CHARS &&
    !hasDetails &&
    (headingCount < 2 || maxSectionProse > HUMAN_DOC_MAX_VISIBLE_PROSE_CHARS)
  ) {
    warnings.push({
      code: 'W_DOC_TOO_LONG',
      line: Math.min(fm.end + 2, lines.length),
      params: { chars: totalVisibleProse, limit: HUMAN_DOC_MAX_VISIBLE_PROSE_CHARS, headings: headingCount },
      expected: `human-facing document kept concise (<=${HUMAN_DOC_MAX_VISIBLE_PROSE_CHARS} chars visible prose) or structured with headings and <details>/<summary> blocks`,
      fix: 'lead with a 3-5 line TL;DR callout, split prose under `##` headings, and collapse raw details inside `<details><summary>...</summary>...</details>`',
    })
  }

  // 3) W_RAW_INTERNAL_REF
  if (rawRefCount > 0) {
    warnings.push({
      code: 'W_RAW_INTERNAL_REF',
      line: firstRawRefLine,
      params: { sample: firstRawRefSample, count: rawRefCount },
      expected: 'human-readable titles or `[[path|title]]` links instead of bare local paths (`/Users/...`) or internal IDs (`ses_*`/`tk_*`/`acc_*`)',
      fix: 'replace bare absolute paths and internal IDs with human-readable descriptions or `[[doc|Title]]` links (or set `audience: agent` if machine-facing)',
    })
  }

  return warnings
}

/** Composite non-breaking validator returning both blocking errors (`E_*`) and non-blocking warnings (`W_*`). */
export function validateDocument(
  body: string,
  write?: WriteCtx & { shard?: 'YYYY' | 'YYYY/MM' | 'none'; moduleDir?: string },
): { errors: Issue[]; warnings: ValidationWarning[] } {
  const errors = validate(body, write)
  const warnings: ValidationWarning[] = []
  if (write?.path) {
    const w = shardWarningOf(write.path, body, {
      ...(write.shard !== undefined ? { shard: write.shard } : {}),
      ...(write.moduleDir !== undefined ? { moduleDir: write.moduleDir } : {}),
    })
    if (w) warnings.push(w)
  }
  warnings.push(...docQualityWarningsOf(write?.path, body, write ? { source: write.source } : undefined))
  return { errors, warnings }
}
