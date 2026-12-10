// Pure helpers for the live (in-place) document editor (LiveDoc.tsx). No React, no DOM: checked by scripts/live-edit.mjs.
// Own code. Conventions follow packages/docs/src/mdTodos.ts: the trailing `<!-- todo:… -->` / `<!-- event:… -->` comment and the
// agent provenance marker `<!-- agent:name@35m -->` are machine data, so the editor hides them and puts them back on save.
import { diffHunks, merge3, type LineHunk, type Merge3Options } from '../../../../packages/docs/src/merge3.ts'

export { diffHunks, merge3, type LineHunk, type Merge3Options }

/** Trailing machine comments of one line (todo / event / agent / project-bot marker), with the whitespace before them. */
const HIDDEN_TAIL_RE = /(?:\s*<!--\s*(?:(?:todo|event|agent)\s*:|from\s*:\s*project-bot\s*:)(?:(?!-->)[\s\S])*-->)+\s*$/

export interface Hidden { text: string; tail: string }
/** Split a line into what the person edits and the machine tail. `text + tail === line` always holds. */
export function splitHidden(line: string): Hidden {
  const m = HIDDEN_TAIL_RE.exec(line)
  if (!m || m.index === 0) return { text: line, tail: '' }
  return { text: line.slice(0, m.index), tail: line.slice(m.index) }
}
/** Put a machine tail back on an edited line. An emptied line drops its tail (the item was deleted). */
export function joinHidden(text: string, tail: string): string {
  if (!tail) return text
  if (!text.trim()) return text
  const t = text.replace(/\s+$/, '')
  return /^\s/.test(tail) ? t + tail : t + ' ' + tail
}

/** Carry machine tails across an edit of the visible lines: every unchanged line (aligned via Myers diff) keeps its own tail;
 *  within each changed hunk, positional slots keep their own tail without shifting across empty slots, and tails of deleted lines are dropped. */
export function remapTails(prev: string[], tails: string[], next: string[]): string[] {
  const hunks = diffHunks(prev, next)
  const out: string[] = new Array(next.length).fill('')
  let prevPos = 0
  let nextPos = 0
  for (const h of hunks) {
    const unchanged = h.start - prevPos
    for (let k = 0; k < unchanged; k++) {
      out[nextPos + k] = tails[prevPos + k] ?? ''
    }
    nextPos += unchanged
    const oldLen = h.end - h.start
    const newLen = h.repl.length
    const mapped = Math.min(oldLen, newLen)
    for (let k = 0; k < mapped; k++) {
      out[nextPos + k] = tails[h.start + k] ?? ''
    }
    prevPos = h.end
    nextPos += newLen
  }
  const trailing = prev.length - prevPos
  for (let k = 0; k < trailing && nextPos + k < next.length; k++) {
    out[nextPos + k] = tails[prevPos + k] ?? ''
  }
  return out
}

/** CommonMark fenced code block opener supporting both backtick (```) and tilde (~~~) fences of length >= 3. */
export function parseFenceOpen(raw: string): { ch: '`' | '~'; len: number; info: string } | null {
  const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(raw)
  if (!m) return null
  const ch = m[1]![0] as '`' | '~'
  // Per CommonMark, backtick fence info strings cannot contain backticks.
  if (ch === '`' && m[2]!.includes('`')) return null
  return { ch, len: m[1]!.length, info: m[2]!.trim() }
}

/** CommonMark fenced code block closer matching the opening fence character and length >= openLen. */
export function isFenceClose(raw: string, ch: '`' | '~', openLen: number): boolean {
  const m = ch === '`' ? /^\s*(`{3,})\s*$/.exec(raw) : /^\s*(~{3,})\s*$/.exec(raw)
  return Boolean(m && m[1]!.length >= openLen)
}

/** Match an H1 Markdown heading (`# Title` or bare `#`), never H2..H6 (`## ...`). */
export function isH1Line(line: string): boolean {
  return /^#(?:\s|$)/.test(line.trim())
}

/** Whether an active block editor is currently empty (blank lines, or a bare list marker with no content). */
export function isEmptyActiveBlock(a: { kind: string; len: number; lines: readonly string[] }): boolean {
  return !a.lines.join('\n').trim() || (a.kind === 'li' && a.len === 1 && syntaxPrefix(a.lines[0] ?? '') >= (a.lines[0] ?? '').length)
}

/** Strip temporary empty `created` placeholder lines (e.g. an empty `- [ ] ` after pressing Enter) before autosave validation/commit. */
export function stripEmptyCreated(
  draft: string,
  active: { from: number; len: number; lines: readonly string[]; kind: string; created?: { at: number; n: number } } | null,
): string {
  if (!active?.created || !isEmptyActiveBlock(active)) return draft
  const ls = draft.split('\n')
  const n = active.created.n + active.len - 1
  if (active.created.at < 0 || active.created.at >= ls.length || n <= 0) return draft
  ls.splice(active.created.at, n)
  return ls.join('\n')
}

/** Translate a rendered `post` line number into current `draftRef` coordinates when an open block changed line count. */
export function adjustLineForActive(
  line: number,
  active: { from: number; origLen: number; len: number } | null,
): number {
  if (!active) return line
  return line >= active.from + active.origLen ? line + (active.len - active.origLen) : line
}

/** Window (ms) after `compositionend` during which WebKit/Safari may still dispatch the confirming `Enter` keydown. */
export const IME_POST_COMPOSITION_GUARD_MS = 80

/** Guard against IME composition keys (including WebKit/Safari's `Enter` keydown immediately after `compositionend`). */
export function isImeEnterGuard(
  e: { key: string; isComposing?: boolean; keyCode?: number },
  lastCompositionEndMs: number,
  nowMs: number = Date.now(),
): boolean {
  if (e.isComposing || e.keyCode === 229) return true
  if (e.key === 'Enter' && lastCompositionEndMs > 0 && nowMs - lastCompositionEndMs >= 0 && nowMs - lastCompositionEndMs <= IME_POST_COMPOSITION_GUARD_MS) {
    return true
  }
  return false
}

/** Where `seg` (consecutive lines) sits in `lines`, choosing the match nearest to `near`; -1 when it is gone. */
export function relocate(lines: string[], seg: string[], near: number): number {
  if (!seg.length) return Math.min(near, lines.length)
  let best = -1
  for (let i = 0; i + seg.length <= lines.length; i++) {
    let ok = true
    for (let k = 0; k < seg.length; k++) if (lines[i + k] !== seg[k]) { ok = false; break }
    if (ok && (best < 0 || Math.abs(i - near) < Math.abs(best - near))) best = i
  }
  return best
}

const LIST_PREFIX_RE = /^(\s*)([-*+]|\d+[.)])(\s+)(\[[ xX]\]\s+)?/
/** Length of the Markdown syntax that starts a line of this block kind (`## `, `- [ ] `, `> `), for caret placement. */
export function syntaxPrefix(line: string): number {
  const h = /^#{1,6}\s+/.exec(line); if (h) return h[0].length
  const l = LIST_PREFIX_RE.exec(line); if (l) return l[0].length
  const q = /^\s*>\s?(\[![a-z]+\]\s*)?/i.exec(line); if (q && q[0].length) return q[0].length
  return 0
}

const INLINE_RE = /(`[^`\n]+`)|(\*\*(?:(?!\*\*).)+\*\*)|(~~(?:(?!~~).)+~~)|(!\[\[[^\]\n]+\]\])|(!\[[^\]\n]*\]\([^)\n]+\))|(\[\[[^\]\n]+\]\])|(\[[^\]\n]+\]\([^)\n]+\))|(@(?:due|prio|project|loc|with|remind)\([^)\n]*\))|(\*[^*\s][^*\n]*\*)/g
/** The text the renderer shows for a block's source (syntax removed, lines joined as by <br>), with the source offset of each character. */
export function plainMap(source: string): { plain: string; at: number[] } {
  let plain = ''
  const at: number[] = []
  const keep = (from: number, to: number) => { for (let k = from; k < to; k++) { plain += source[k]; at.push(k) } }
  let lineStart = 0
  for (const line of source.split('\n')) {
    const pre = syntaxPrefix(line)
    let last = pre
    for (const m of line.slice(pre).matchAll(INLINE_RE)) {
      const idx = pre + (m.index ?? 0), tok = m[0]
      keep(lineStart + last, lineStart + idx)
      let a = 0, b = tok.length
      if (m[1]) { a = 1; b = tok.length - 1 }
      else if (m[2] || m[3]) { a = 2; b = tok.length - 2 }
      else if (m[4]) { const bar = tok.indexOf('|'); a = bar >= 0 ? bar + 1 : 3; b = tok.length - 2 }
      else if (m[5]) { a = 2; b = tok.indexOf('](') }
      else if (m[6]) { const bar = tok.indexOf('|'); a = bar >= 0 ? bar + 1 : 2; b = tok.length - 2 }
      else if (m[7]) { a = 1; b = tok.indexOf('](') }
      else if (m[8]) { a = tok.indexOf('(') + 1; b = tok.length - 1 }
      else { a = 1; b = tok.length - 1 }
      keep(lineStart + idx + a, lineStart + idx + b)
      last = idx + tok.length
    }
    keep(lineStart + last, lineStart + line.length)
    lineStart += line.length + 1
  }
  return { plain, at }
}

/** Map a click in the rendered block to a caret offset in the source. `rendered` is the block's visible text before the click point. */
export function caretFromRendered(source: string, rendered: string): number {
  const { plain, at } = plainMap(source)
  // just after the character before the caret: a click at the end of **bold** stays inside the bold
  const toSource = (i: number) => (!at.length ? syntaxPrefix(source) : i <= 0 ? at[0] : at[Math.min(i, at.length) - 1] + 1)
  if (!rendered) return toSource(0)
  if (plain.startsWith(rendered)) return toSource(rendered.length)
  // rendered text differs (a wikilink shown by its title, a callout title): match its last characters instead
  for (const n of [10, 6, 3, 1]) {
    const tail = rendered.slice(-n)
    if (tail.length < Math.min(n, rendered.length)) continue
    let idx = plain.indexOf(tail, Math.max(0, rendered.length - tail.length - 8))
    if (idx < 0) idx = plain.lastIndexOf(tail)
    if (idx >= 0) return toSource(idx + tail.length)
  }
  return toSource(Math.min(plain.length, rendered.length))
}

/** Enter inside a list item: the text after the caret moves to a new sibling item with the same marker (an open checkbox for tasks,
 *  the next number for ordered lists). Enter on an empty item removes its marker instead (ends the list). */
export function splitListItem(line: string, caret: number): { current: string; next: string; nextCaret: number } | { end: string } | { above: string } {
  const m = LIST_PREFIX_RE.exec(line)
  if (!m) return { current: line.slice(0, caret), next: line.slice(caret), nextCaret: 0 }
  const prefixLen = m[0].length
  if (!line.slice(prefixLen).trim()) return { end: m[1] }
  const [, indent, marker, gap, task] = m
  // Enter before the item's text: a new empty item goes above, the item itself (and its machine comment) stays whole
  if (caret <= prefixLen) return { above: indent + marker + gap + (task ? '[ ] ' : '') }
  const num = /^(\d+)([.)])$/.exec(marker)
  const nextMarker = num ? `${+num[1] + 1}${num[2]}` : marker
  const nextPrefix = indent + nextMarker + gap + (task ? '[ ] ' : '')
  const at = Math.max(caret, prefixLen)
  return { current: line.slice(0, at).replace(/\s+$/, ''), next: nextPrefix + line.slice(at).replace(/^\s+/, ''), nextCaret: nextPrefix.length }
}

/** Flip the checkbox of a task line, leaving everything else (tags, machine comment) byte-for-byte unchanged. */
export function toggleTaskLine(line: string): string {
  return line.replace(/^(\s*[-*+]\s+)\[( |x|X)\]/, (_, pre: string, c: string) => `${pre}[${c === ' ' ? 'x' : ' '}]`)
}

/** Issues that the edit introduced: an existing document with problems must not lock the person out of saving other fixes. */
export function newIssues<T extends { code: string; params: Record<string, string | number> }>(draft: T[], base: T[]): T[] {
  const key = (i: T) => i.code + '|' + JSON.stringify(i.params)
  const left = new Map<string, number>()
  for (const i of base) left.set(key(i), (left.get(key(i)) ?? 0) + 1)
  return draft.filter((i) => { const k = key(i); const n = left.get(k) ?? 0; if (n > 0) { left.set(k, n - 1); return false } return true })
}

/** Indent or outdent list items (`li`/`list`, clamped to depth 0..3 = 0..6 spaces) or code/mermaid/details blocks (2-space indent). */
export function indentBlockLines(
  value: string,
  rawStart: number,
  rawEnd: number,
  outdent: boolean,
  kind: string,
): { nextValue: string; nextStart: number; nextEnd: number } | null {
  if (kind !== 'li' && kind !== 'list' && kind !== 'code' && kind !== 'mermaid' && kind !== 'details') return null
  const start = Math.max(0, Math.min(rawStart, value.length))
  const end = Math.max(start, Math.min(rawEnd, value.length))
  const isList = kind === 'li' || kind === 'list'

  // Single-caret Tab inside code inserts two spaces inline
  if (!isList && !outdent && start === end) {
    const nextValue = value.slice(0, start) + '  ' + value.slice(end)
    return { nextValue, nextStart: start + 2, nextEnd: end + 2 }
  }

  const lines = value.split('\n')
  const lineStarts: number[] = []
  let acc = 0
  for (const l of lines) {
    lineStarts.push(acc)
    acc += l.length + 1
  }
  const firstLine = lineStarts.reduce((best, pos, idx) => (pos <= start ? idx : best), 0)
  const lastLine = lineStarts.reduce((best, pos, idx) => (pos <= end ? idx : best), 0)

  let nextStart = start
  let nextEnd = end
  let changed = false

  for (let i = firstLine; i <= lastLine; i++) {
    const line = lines[i]!
    const lineStart = lineStarts[i]!
    if (outdent) {
      const removed = line.startsWith('  ') ? 2 : (line.startsWith('\t') || line.startsWith(' ') ? 1 : 0)
      if (removed === 0) continue
      lines[i] = line.slice(removed)
      changed = true
      if (i === firstLine) nextStart = Math.max(lineStart, nextStart - removed)
      nextEnd = Math.max(lineStart, nextEnd - removed)
    } else {
      if (isList) {
        const leadSpaces = /^ */.exec(line)?.[0].length ?? 0
        if (leadSpaces >= 6) continue
      }
      lines[i] = '  ' + line
      changed = true
      if (i === firstLine) nextStart += 2
      nextEnd += 2
    }
  }

  if (!changed) return { nextValue: value, nextStart: start, nextEnd: end }
  return { nextValue: lines.join('\n'), nextStart, nextEnd }
}

/** Strip a Markdown structural prefix (`# `, `> `, `- [ ] `, `- `, `1. `) on Backspace at caret 0. */
export function stripBlockPrefix(line: string): { stripped: string; removed: number } | null {
  const pre = syntaxPrefix(line)
  if (pre <= 0) return null
  return { stripped: line.slice(pre), removed: pre }
}

/** Detect an active `/` slash-command trigger immediately before `caret` (line start or after whitespace). */
export function detectSlashTrigger(value: string, caret: number): { start: number; end: number; query: string } | null {
  if (caret <= 0 || caret > value.length) return null
  const lineStart = value.lastIndexOf('\n', caret - 1) + 1
  const before = value.slice(lineStart, caret)
  const m = /(?:^|\s)\/([^\s/]{0,24})$/.exec(before)
  if (!m) return null
  const slashOffset = before.lastIndexOf('/')
  if (slashOffset < 0) return null
  return { start: lineStart + slashOffset, end: caret, query: m[1] ?? '' }
}

/** Detect an active unclosed `[[` wikilink trigger on the current line immediately before `caret`. */
export function detectWikilinkTrigger(value: string, caret: number): { start: number; end: number; query: string } | null {
  if (caret < 2 || caret > value.length) return null
  const lineStart = value.lastIndexOf('\n', caret - 1) + 1
  const before = value.slice(lineStart, caret)
  const openIdx = before.lastIndexOf('[[')
  if (openIdx < 0) return null
  const query = before.slice(openIdx + 2)
  if (query.includes(']]') || query.includes('[')) return null
  return { start: lineStart + openIdx, end: caret, query }
}

export interface DocFindMatch {
  /** 0-based line index in document body. */
  line: number
  /** 0-based column inside the line. */
  col: number
  /** Character offset in full document body. */
  offset: number
  length: number
}

/** Find all occurrences of `query` in `body` after YAML frontmatter (ignoring hidden machine comment tails). */
export function findDocumentMatches(
  body: string,
  query: string,
  opts: { caseSensitive?: boolean } = {},
): DocFindMatch[] {
  if (!body || !query) return []
  const lines = body.split('\n')
  let startLine = 0
  if (lines[0]?.trim() === '---') {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i]?.trim() === '---') {
        startLine = i + 1
        break
      }
    }
  }
  const needle = opts.caseSensitive ? query : query.toLowerCase()
  const out: DocFindMatch[] = []
  let offset = 0
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const hasCr = raw.endsWith('\r')
    const lineNoCr = hasCr ? raw.slice(0, -1) : raw
    if (i >= startLine) {
      const visible = splitHidden(lineNoCr).text
      const hay = opts.caseSensitive ? visible : visible.toLowerCase()
      let from = 0
      while (from <= hay.length - needle.length) {
        const idx = hay.indexOf(needle, from)
        if (idx < 0) break
        out.push({ line: i, col: idx, offset: offset + idx, length: query.length })
        from = idx + Math.max(1, needle.length)
      }
    }
    offset += raw.length + 1
  }
  return out
}

/** Replace one match returned by `findDocumentMatches`. */
export function replaceDocumentMatch(body: string, match: DocFindMatch, replacement: string): string {
  return body.slice(0, match.offset) + replacement + body.slice(match.offset + match.length)
}

/** Replace all matches of `query` outside YAML frontmatter and hidden machine comments. */
export function replaceAllDocumentMatches(
  body: string,
  query: string,
  replacement: string,
  opts: { caseSensitive?: boolean } = {},
): { nextBody: string; count: number } {
  const matches = findDocumentMatches(body, query, opts)
  if (matches.length === 0) return { nextBody: body, count: 0 }
  let out = ''
  let last = 0
  for (const m of matches) {
    out += body.slice(last, m.offset) + replacement
    last = m.offset + m.length
  }
  out += body.slice(last)
  return { nextBody: out, count: matches.length }
}
