// Shared plumbing for the Markdown-native todo / calendar modules (mdTodos.ts, mdEvents.ts). Pure: no React, no store, node-runnable.
// Spec: platform/docs/todo-sessions.md §"Markdown 表示".
//
// A machine-comment is an HTML comment placed after the human-visible part of a line:
//     <!-- todo:t1 state=running sessions=se_a,se_b launch={"agentId":"ag_cc"} -->
//     <!-- event:e1 status=confirmed by=agent -->
// `key=value` where value is a bare token (no whitespace) or a JSON literal ("string" / [array] / {object}). `>` is escaped as \u003e inside JSON
// so a value can never close the comment early.

export type MdIssueCode =
  | 'E_TODO_META' | 'E_TODO_PRIO' | 'E_TODO_STATE' | 'E_TODO_ID_DUP'
  | 'E_EVENT_FORMAT' | 'E_EVENT_TIME' | 'E_EVENT_STATUS' | 'E_EVENT_META' | 'E_EVENT_ID_DUP'
  | 'E_DATE_FORMAT'
/** Structured validation error. `expected` / `fix` are English prose for agents; the docs page localizes by `code` (docs.err.<code>.*). */
export interface MdIssue { code: MdIssueCode; line: number; params: Record<string, string | number>; expected: string; fix: string }

export const MARKER_RE = /\s*<!--\s*agent:\s*([^@>]+?)\s*@(\d+)\s*([mhd])\s*-->\s*$/
export const PROJECT_BOT_MARKER_RE = /\s*<!--\s*from:project-bot:[^\s>]+\s*-->\s*$/
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
export const isRealDate = (s: string) => {
  if (!DATE_RE.test(s)) return false
  const [y, m, d] = s.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

/** FNV-1a 32-bit → base36. Used for ids derived from content when a line has no machine comment. */
export function hash36(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }
  return h.toString(36)
}

/* ---------------- lines ---------------- */
/** CommonMark-style fences: a fence of N backticks or tildes (N ≥ 3) closes only on a bare line of ≥ N matching chars, so ```` / ~~~~ can wrap ``` / ~~~ examples. */
export const fenceOpen = (raw: string): { len: number; info: string; char: '`' | '~' } | null => {
  const s = raw.endsWith('\r') ? raw.slice(0, -1) : raw
  const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(s)
  if (!m) return null
  const char = m[1][0] as '`' | '~'
  if (char === '`' && m[2].includes('`')) return null
  return { len: m[1].length, info: m[2].trim(), char }
}
export const fenceClose = (raw: string, len: number, char?: '`' | '~'): boolean => {
  const s = raw.endsWith('\r') ? raw.slice(0, -1) : raw
  const m = char === '~' ? /^\s*(~{3,})\s*$/.exec(s)
    : char === '`' ? /^\s*(`{3,})\s*$/.exec(s)
    : /^\s*(`{3,}|~{3,})\s*$/.exec(s)
  return !!m && m[1].length >= len
}
/** Strip inline backtick code spans while preserving HTML comments (`<!-- ... -->`) intact. */
export function stripInlineCode(raw: string): string {
  if (!raw.includes('`')) return raw
  let out = ''
  for (let i = 0; i < raw.length; ) {
    if (raw.startsWith('<!--', i)) {
      const end = raw.indexOf('-->', i + 4)
      if (end < 0) { out += raw.slice(i); break }
      out += raw.slice(i, end + 3)
      i = end + 3
      continue
    }
    if (raw[i] === '`') {
      let ticks = 1
      while (i + ticks < raw.length && raw[i + ticks] === '`') ticks++
      const close = raw.indexOf('`'.repeat(ticks), i + ticks)
      if (close >= 0) { i = close + ticks; continue }
    }
    out += raw[i++]
  }
  return out
}
export interface ScanLine { i: number; raw: string; eol: string; inFence: boolean; inFront: boolean }
/** Walk a document line by line, flagging frontmatter and fenced code (which never hold todos/events). \r is split off into `eol`. */
export function scanLines(md: string): ScanLine[] {
  const out: ScanLine[] = []
  const parts = md.split('\n')
  let fence: { len: number; char: '`' | '~' } | null = null
  let front = (parts[0] ?? '').replace(/\r$/, '').replace(/^\uFEFF/, '').trim() === '---'
  for (let i = 0; i < parts.length; i++) {
    const eol = parts[i].endsWith('\r') ? '\r' : ''
    const raw = eol ? parts[i].slice(0, -1) : parts[i]
    let inFront = false, inFence = false
    if (front) { inFront = true; if (i > 0 && raw.trim() === '---') front = false }
    else if (fence) { inFence = true; if (fenceClose(raw, fence.len, fence.char)) fence = null }
    else { const f = fenceOpen(raw); if (f) { fence = { len: f.len, char: f.char }; inFence = true } }
    out.push({ i, raw, eol, inFence, inFront })
  }
  return out
}
/** Replace one line (0-based) of `md`, keeping every other byte. */
export function replaceLine(md: string, index: number, line: string): string {
  const parts = md.split('\n')
  const eol = parts[index].endsWith('\r') ? '\r' : ''
  parts[index] = line + eol
  return parts.join('\n')
}
export function removeLine(md: string, index: number): string { const parts = md.split('\n'); parts.splice(index, 1); return parts.join('\n') }
export function insertLine(md: string, index: number, line: string): string {
  if (md === '') return line + '\n'
  const parts = md.split('\n')
  const crlf = parts.length > 1 && parts[0].endsWith('\r')
  parts.splice(index, 0, line + (crlf ? '\r' : ''))
  return parts.join('\n')
}
/** Index at which a new line goes to be the last line of the document (before the final empty string of a trailing newline). */
export function endIndex(md: string): number { const parts = md.split('\n'); return parts[parts.length - 1] === '' ? parts.length - 1 : parts.length }
/** Append at the end; adds the missing newline first so the previous last line stays byte-identical apart from the new EOL. */
export function appendLineAtEnd(md: string, line: string): string {
  if (md === '') return line + '\n'
  if (!md.endsWith('\n')) return md + '\n' + line + '\n'
  return insertLine(md, endIndex(md), line)
}

/* ---------------- machine comment ---------------- */
export interface MetaComment {
  kind: string; id: string
  fields: Record<string, string | unknown>      // bare tokens stay strings; JSON values are parsed
  order: string[]                               // key order as written
  errors: string[]
  start: number; end: number                    // [start, end) inside the line
}

const KEY_RE = /[A-Za-z_][\w-]*/y
function scanValue(s: string, i: number): number {
  const c = s[i]
  if (c === '"') { let j = i + 1; while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1; return Math.min(s.length, j + 1) }
  if (c === '[' || c === '{') {
    let depth = 0, j = i
    for (; j < s.length; j++) {
      if (s[j] === '"') { j++; while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1; continue }
      if (s[j] === '[' || s[j] === '{') depth++
      else if (s[j] === ']' || s[j] === '}') { depth--; if (depth === 0) return j + 1 }
    }
    return s.length
  }
  let j = i; while (j < s.length && !/\s/.test(s[j])) j++
  return j
}

const TODO_COMMENT_RE = /<!--\s*todo:([^\s>]*)([\s\S]*?)-->/
const EVENT_COMMENT_RE = /<!--\s*event:([^\s>]*)([\s\S]*?)-->/

/** Find the first `<!-- kind:id key=value … -->` in a line. */
export function findComment(line: string, kind: 'todo' | 'event'): MetaComment | null {
  if (!line.includes('<!--')) return null
  const m = (kind === 'todo' ? TODO_COMMENT_RE : EVENT_COMMENT_RE).exec(line)
  if (!m) return null
  const body = m[2]
  const fields: Record<string, unknown> = {}, order: string[] = [], errors: string[] = []
  let i = 0
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i])) i++
    if (i >= body.length) break
    KEY_RE.lastIndex = i
    const k = KEY_RE.exec(body)
    if (!k || body[i + k[0].length] !== '=') { const j = scanValue(body, i); errors.push(`unreadable token "${body.slice(i, j)}"`); i = Math.max(j, i + 1); continue }
    const key = k[0]; i += key.length + 1
    const j = scanValue(body, i); const tok = body.slice(i, j); i = j
    if (tok === '') { errors.push(`empty value for ${key}`); continue }
    if (/^["[{]/.test(tok)) { try { fields[key] = JSON.parse(tok) } catch { errors.push(`invalid JSON for ${key}`); continue } } else fields[key] = tok
    order.push(key)
  }
  return { kind, id: m[1], fields, order, errors, start: m.index, end: m.index + m[0].length }
}

const BARE_RE = /^[A-Za-z0-9_.\/:~+,@-]+$/
export function encodeValue(v: unknown): string {
  if (typeof v === 'string' && BARE_RE.test(v)) return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v).replace(/>/g, '\\u003e').replace(/</g, '\\u003c')
}
export function formatComment(kind: 'todo' | 'event', id: string, entries: [string, unknown][]): string {
  return `<!-- ${kind}:${id}${entries.map(([k, v]) => ` ${k}=${encodeValue(v)}`).join('')} -->`
}

/* ---------------- @tags ---------------- */
export const tagEnc = (v: string) => v.replace(/%/g, '%25').replace(/\)/g, '%29').replace(/\s*\n\s*/g, ' ')
export const tagDec = (v: string) => v.replace(/%29/g, ')').replace(/%25/g, '%')
const TAG_RE_CACHE = new Map<string, RegExp>()
const tagRe = (names: string[]): RegExp => {
  const key = names.join('|')
  let re = TAG_RE_CACHE.get(key)
  if (!re) {
    re = new RegExp(`(\\s*)@(${key})\\(([^)]*)\\)`, 'g')
    if (TAG_RE_CACHE.size < 64) TAG_RE_CACHE.set(key, re)
  }
  re.lastIndex = 0
  return re
}
export interface FoundTag { name: string; value: string; raw: string; index: number }
export function findTags(content: string, names: string[]): FoundTag[] {
  if (!content.includes('@')) return []
  return [...content.matchAll(tagRe(names))].map((m) => ({ name: m[2], value: tagDec(m[3]), raw: m[0], index: m.index ?? 0 }))
}
/**
 * Edit tags in place. `want[name]` = string → set (replace the first occurrence, else append); null → remove (all occurrences). Names not in `want` are untouched.
 * Everything else in `content` is preserved byte-for-byte.
 */
export function editTags(content: string, want: Record<string, string | null>): string {
  let out = content
  for (const [name, value] of Object.entries(want)) {
    const re = tagRe([name])
    if (value === null) { out = out.replace(re, ''); continue }
    const enc = `@${name}(${tagEnc(value)})`
    let seen = false
    const replaced = out.replace(re, (all, ws: string) => { if (seen) return all; seen = true; return `${ws}${enc}` })
    out = seen ? replaced : `${out.replace(/\s+$/, '')} ${enc}`
  }
  return out
}
export const stripTags = (content: string, names: string[]) => content.replace(tagRe(names), '').replace(/\s{2,}/g, ' ').trim()

/** Split `<content> [<comment>] [<agent marker>]` into its parts (comment may sit anywhere; trailing markers are anchored at the end). */
export function splitTail(rest: string, kind: 'todo' | 'event'): { content: string; comment: MetaComment | null; marker: string } {
  let marker = ''
  for (;;) {
    const mm = MARKER_RE.exec(rest) ?? PROJECT_BOT_MARKER_RE.exec(rest)
    if (!mm) break
    marker = rest.slice(mm.index) + marker
    rest = rest.slice(0, mm.index)
  }
  const comment = findComment(rest, kind)
  let content = rest
  if (comment) content = (rest.slice(0, comment.start).replace(/\s+$/, '') + ' ' + rest.slice(comment.end).replace(/^\s+/, '')).replace(/\s+$/, '')
  return { content: comment ? content.replace(/^\s+/, (s) => s) : content.replace(/\s+$/, ''), comment, marker }
}

export const clean = (s: string) => s.replace(/\s*\n\s*/g, ' ').replace(/-->/g, '--&gt;').trim()
export const listOf = (v: unknown): string[] | undefined => Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? v.split(',').filter(Boolean) : undefined
export const strOf = (v: unknown): string | undefined => typeof v === 'string' ? v : v === undefined ? undefined : String(v)
export const flag = (v: unknown) => v === true || v === '1' || v === 'true'
/** Drop undefined keys so JSON / deep-equal comparisons are stable. */
export function compact<T extends object>(o: T): T { for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k]; return o }
