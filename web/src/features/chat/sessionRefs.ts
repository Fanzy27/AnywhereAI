/**
 * Pure detection, Markdown normalization, safe label formatting, and display resolution
 * for inline session references (`ses_...`, `` `ses_...` ``, `session://ses_...`) in chat messages.
 *
 * Zero React or DOM dependencies so unit tests exercise the exact runtime helpers directly.
 */
import type { Session } from '../../data/types'
import type { TFn } from '../../lib/i18n'
import { isNonNormalPrivacy } from './sessionPreview.ts'
import { isUntitled } from './sessionTitle.ts'
import { encodeSessionHref, sessionIdFromHref, splitPlainTextTokens, type PlainTextToken } from './wikilinks.ts'

/** Canonical hub session ID shape (`server/core/src/hub/hub.ts`). Excludes short placeholders like `ses_xxx`. */
export const SESSION_ID_RE = /^ses_[A-Za-z0-9_-]{8,120}$/

export function isValidSessionRefId(raw: string | null | undefined): raw is string {
  return typeof raw === 'string' && SESSION_ID_RE.test(raw)
}

/**
 * Compact display ID used only as a calm fallback while loading or when a session is missing/forbidden.
 * Keeps normal 16-char nanoid IDs (`ses_B0pVStujwJDPCh1U`, 20 chars) readable intact while shortening
 * 36-char UUID session IDs so narrow 390px mobile screens never overflow.
 */
export function shortSessionRefId(sessionId: string): string {
  const id = sessionId.trim()
  if (id.length <= 24) return id
  return `${id.slice(0, 12)}…${id.slice(-4)}`
}

/** Short trailing suffix for disambiguating untitled or private session labels (`ses_B0pVStujwJDPCh1U` -> `PCh1U`). */
export function sessionRefSuffix(sessionId: string): string {
  const id = sessionId.trim()
  return id.length <= 6 ? id : id.slice(-5)
}

/**
 * Sanitize untrusted session titles into clean single-line chip labels:
 * strips ASCII control chars and Unicode bidi overrides, collapses whitespace,
 * and truncates cleanly by Unicode code points (never splitting surrogate pairs).
 */
export function formatSessionRefLabel(raw: string, maxChars = 44): string {
  const clean = raw
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  const cps = Array.from(clean)
  if (cps.length <= maxChars) return clean
  return `${cps.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`
}

/**
 * Escape CommonMark / GFM / KaTeX metacharacters inside a Markdown link label `[label](dest)`
 * so untrusted titles can never break out of the link, inject URLs/HTML/math, or split GFM tables.
 *
 * Intentionally does NOT escape `(` or `)`: inside `[...]`, parentheses are literal CommonMark characters,
 * whereas escaping them to `\(` / `\)` triggers `MarkdownText`'s LaTeX `backslashMathText` KaTeX parser!
 */
export function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/([\\[\]*_~`$<>|&!])/g, '\\$1')
}

export interface FencedSegment {
  readonly fenced: boolean
  readonly text: string
}

const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const CLOSE_FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

/**
 * CommonMark-aware fenced code block splitter (` ``` ` and `~~~`, >=3 chars).
 * Also treats unclosed trailing fences (e.g. during live streaming) as `fenced: true`
 * so session IDs inside a streaming code block are never rewritten.
 */
export function splitFencedCodeSegments(text: string): FencedSegment[] {
  if (!text) return []
  if (!text.includes('```') && !text.includes('~~~')) {
    return [{ fenced: false, text }]
  }
  const segments: FencedSegment[] = []
  let inFence: { ch: string; len: number } | null = null
  let bufStart = 0
  let bufFenced = false
  let pos = 0
  const len = text.length

  const flush = (end: number, nextFenced: boolean) => {
    if (end > bufStart) {
      segments.push({ fenced: bufFenced, text: text.slice(bufStart, end) })
    }
    bufStart = end
    bufFenced = nextFenced
  }

  while (pos < len) {
    const nl = text.indexOf('\n', pos)
    const lineEnd = nl === -1 ? len : nl + 1
    const rawLine = nl === -1 ? text.slice(pos) : text.slice(pos, nl)
    const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine

    if (!inFence) {
      const m = OPEN_FENCE_RE.exec(lineNoCr)
      if (m) {
        const marker = m[1]!
        const ch = marker[0]!
        const info = m[2] ?? ''
        // CommonMark §4.5: backtick code fence info strings cannot contain backticks (distinguishes ```inline```).
        if (ch === '~' || !info.includes('`')) {
          flush(pos, true)
          inFence = { ch, len: marker.length }
        }
      }
    } else {
      const m = CLOSE_FENCE_RE.exec(lineNoCr)
      if (m) {
        const marker = m[1]!
        if (marker[0] === inFence.ch && marker.length >= inFence.len) {
          inFence = null
          flush(lineEnd, false)
        }
      }
    }
    pos = lineEnd
  }

  if (len > bufStart) {
    segments.push({ fenced: bufFenced, text: text.slice(bufStart, len) })
  }
  return segments
}

const INVALID_LEFT_CHAR_RE = /[A-Za-z0-9_./:@=#?~\\-]/
const INVALID_RIGHT_CHAR_RE = /[A-Za-z0-9_/@\\-]/

function hasValidBareBoundaries(src: string, start: number, end: number): boolean {
  if (start > 0 && INVALID_LEFT_CHAR_RE.test(src[start - 1]!)) return false
  if (end < src.length) {
    const next = src[end]!
    if (INVALID_RIGHT_CHAR_RE.test(next)) return false
    // Reject file extensions (`ses_xxx.json`, `ses_xxx.log`) while allowing prose sentences (`See ses_xxx.`).
    if (next === '.' && end + 1 < src.length && /[A-Za-z0-9]/.test(src[end + 1]!)) return false
    // Reject line/scheme suffixes (`ses_xxx:42`, `ses_xxx://foo`) while allowing prose (`ses_xxx: done`).
    if (next === ':' && end + 1 < src.length && /[A-Za-z0-9/]/.test(src[end + 1]!)) return false
  }
  return true
}

function parseExactCodeSpanSessionId(inner: string): string | undefined {
  if (inner.includes('\n') || inner.includes('\r')) return undefined
  const trimmed = inner.trim()
  if (SESSION_ID_RE.test(trimmed)) return trimmed
  if (trimmed.startsWith('session://')) {
    const id = trimmed.slice('session://'.length)
    return SESSION_ID_RE.test(id) ? id : undefined
  }
  return undefined
}

function rawLabelMatchesSessionId(rawLabel: string, sessionId: string): boolean {
  let inner = rawLabel.trim()
  if (!inner) return false
  // Unwrap symmetrical single/multi-backtick inline code label like `` `ses_...` ``.
  const tickMatch = /^(`+)([^`\n]+)\1$/.exec(inner)
  if (tickMatch) inner = tickMatch[2]!.trim()
  if (inner === sessionId) return true
  if (inner === `session://${sessionId}` || inner === `session:${sessionId}`) return true
  return false
}

/**
 * Find the closing index (exclusive) of a CommonMark inline code span starting at `start`
 * (where `src[start] === '`'`), requiring an exact-length closing backtick run without crossing a blank line.
 */
function findInlineCodeSpanEnd(src: string, start: number): { openEnd: number; closeStart: number; closeEnd: number } | null {
  let openEnd = start
  while (openEnd < src.length && src[openEnd] === '`') openEnd++
  const runLen = openEnd - start
  let pos = openEnd
  while (pos < src.length) {
    const ch = src[pos]!
    if (ch === '\n' && pos + 1 < src.length && (src[pos + 1] === '\n' || (src[pos + 1] === '\r' && src[pos + 2] === '\n'))) {
      return null
    }
    if (ch === '`') {
      let runEnd = pos
      while (runEnd < src.length && src[runEnd] === '`') runEnd++
      if (runEnd - pos === runLen) {
        return { openEnd, closeStart: pos, closeEnd: runEnd }
      }
      pos = runEnd
      continue
    }
    pos++
  }
  return null
}

/**
 * Match a CommonMark inline link/image `[label](dest "title")` or reference link `[label][ref]` starting at `start`
 * (where `src[start]` is `[` or `![`). Properly skips backtick code spans and escaped brackets inside `label`.
 */
function matchMarkdownLinkAt(src: string, start: number): {
  end: number
  isImage: boolean
  isReference: boolean
  label: string
  dest?: string
} | null {
  const isImage = src[start] === '!'
  const openBracket = isImage ? start + 1 : start
  if (src[openBracket] !== '[') return null

  let pos = openBracket + 1
  let depth = 1
  while (pos < src.length && depth > 0) {
    const ch = src[pos]!
    if (ch === '\\' && pos + 1 < src.length) {
      pos += 2
      continue
    }
    if (ch === '`') {
      const span = findInlineCodeSpanEnd(src, pos)
      if (span) {
        pos = span.closeEnd
        continue
      }
      while (pos < src.length && src[pos] === '`') pos++
      continue
    }
    if (ch === '\n' && pos + 1 < src.length && src[pos + 1] === '\n') return null
    if (ch === '[') depth++
    else if (ch === ']') depth--
    pos++
  }
  if (depth !== 0) return null
  const closeBracket = pos - 1
  const label = src.slice(openBracket + 1, closeBracket)
  const after = src[pos]

  // Inline link/image: `[label](dest ...)`
  if (after === '(') {
    let p = pos + 1
    while (p < src.length && (src[p] === ' ' || src[p] === '\t')) p++
    if (p >= src.length || src[p] === '\n') return null

    let dest = ''
    if (src[p] === '<') {
      const gt = src.indexOf('>', p + 1)
      if (gt === -1 || src.slice(p + 1, gt).includes('\n')) return null
      dest = src.slice(p + 1, gt)
      p = gt + 1
    } else {
      const destStart = p
      let parenDepth = 0
      while (p < src.length) {
        const c = src[p]!
        if (c === '\\' && p + 1 < src.length) {
          p += 2
          continue
        }
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r') break
        if (c === '(') parenDepth++
        else if (c === ')') {
          if (parenDepth === 0) break
          parenDepth--
        }
        p++
      }
      dest = src.slice(destStart, p)
      if (!dest) return null
    }

    while (p < src.length && (src[p] === ' ' || src[p] === '\t')) p++
    // Optional link title `"..."` or `'...'`
    if (src[p] === '"' || src[p] === "'") {
      const q = src[p]!
      p++
      while (p < src.length && src[p] !== q && src[p] !== '\n') {
        if (src[p] === '\\' && p + 1 < src.length) p += 2
        else p++
      }
      if (src[p] !== q) return null
      p++
      while (p < src.length && (src[p] === ' ' || src[p] === '\t')) p++
    }
    if (src[p] !== ')') return null
    return { end: p + 1, isImage, isReference: false, label, dest }
  }

  // Reference-style link: `[label][ref]` or `[label][]`
  if (after === '[') {
    let p = pos + 1
    while (p < src.length && src[p] !== ']' && src[p] !== '\n') {
      if (src[p] === '\\' && p + 1 < src.length) p += 2
      else p++
    }
    if (src[p] === ']') {
      return { end: p + 1, isImage, isReference: true, label }
    }
  }

  return null
}

const LINE_REF_DEF_AT_RE = /^[ \t]{0,3}\[[^\]]+\]:[ \t]*\S+/y
const WIKILINK_AT_RE = /\[\[[^\]\n]+\]\]/y
const ANGLE_URI_AT_RE = /<([A-Za-z][A-Za-z0-9+.-]*:[^>\s]+)>/y
const SESSION_URI_AT_RE = /session:\/\/(ses_[A-Za-z0-9_-]{8,120})/y
const OTHER_URL_AT_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"'`\u2014-\u2027\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]+/y
const BARE_SESSION_AT_RE = /ses_[A-Za-z0-9_-]{8,120}/y

type ScannedMarkdownMatch =
  | { kind: 'session'; sessionId: string; start: number; end: number; bareTail: boolean }
  | { kind: 'mdSessionLink'; sessionId: string; start: number; end: number; rawLabel: string }
  | { kind: 'wikiSession'; sessionId: string; start: number; end: number }

/**
 * Single-pass, O(N), zero-backtracking scanner over non-fenced Markdown text.
 * Priority order strictly preserves reference definitions, existing inline/reference links, images,
 * wikilinks, angle autolinks, CommonMark multi-backtick code spans, math spans (`$...$` / `$$...$$`),
 * and non-session URLs before matching inline-code or bare session IDs.
 */
function scanNonFencedMarkdown(
  src: string,
  onMatch: (m: ScannedMarkdownMatch) => void,
): void {
  const len = src.length
  let i = 0

  while (i < len) {
    const ch = src[i]!

    // 1. Line-start Markdown link reference definition (`^[ ]{0,3}[id]: url`)
    if ((i === 0 || src[i - 1] === '\n') && (ch === '[' || ch === ' ' || ch === '\t')) {
      LINE_REF_DEF_AT_RE.lastIndex = i
      const m = LINE_REF_DEF_AT_RE.exec(src)
      if (m) {
        i = LINE_REF_DEF_AT_RE.lastIndex
        continue
      }
    }

    // 2. Wikilink `[[...]]`
    if (ch === '[' && src[i + 1] === '[') {
      WIKILINK_AT_RE.lastIndex = i
      const m = WIKILINK_AT_RE.exec(src)
      if (m) {
        const raw = m[0]
        const inner = raw.slice(2, -2)
        const target = inner.split(/[|\uFF5C]/)[0]?.trim() ?? ''
        const wm = /^session(?::\/\/|[:：])(.*)$/.exec(target)
        if (wm) {
          const sid = wm[1]!.trim()
          if (SESSION_ID_RE.test(sid)) {
            onMatch({ kind: 'wikiSession', sessionId: sid, start: i, end: WIKILINK_AT_RE.lastIndex })
          }
        }
        i = WIKILINK_AT_RE.lastIndex
        continue
      }
    }

    // 3. Existing Markdown inline link/image `[label](dest)` or reference link `[label][ref]`
    if (ch === '[' || (ch === '!' && src[i + 1] === '[')) {
      const link = matchMarkdownLinkAt(src, i)
      if (link) {
        if (!link.isImage && !link.isReference && link.dest) {
          const sid = sessionIdFromHref(link.dest)
          if (sid && SESSION_ID_RE.test(sid)) {
            onMatch({ kind: 'mdSessionLink', sessionId: sid, start: i, end: link.end, rawLabel: link.label })
          }
        }
        i = link.end
        continue
      }
    }

    // 4. Angle autolink `<scheme:...>`
    if (ch === '<') {
      ANGLE_URI_AT_RE.lastIndex = i
      const m = ANGLE_URI_AT_RE.exec(src)
      if (m) {
        const inner = m[1]!.trim()
        if (inner.startsWith('session://')) {
          const sid = inner.slice('session://'.length)
          if (SESSION_ID_RE.test(sid)) {
            onMatch({ kind: 'session', sessionId: sid, start: i, end: ANGLE_URI_AT_RE.lastIndex, bareTail: false })
          }
        }
        i = ANGLE_URI_AT_RE.lastIndex
        continue
      }
    }

    // 5. CommonMark inline code span (exact opening/closing backtick run length)
    if (ch === '`') {
      const span = findInlineCodeSpanEnd(src, i)
      if (span) {
        const inner = src.slice(span.openEnd, span.closeStart)
        const sid = parseExactCodeSpanSessionId(inner)
        if (sid) {
          onMatch({ kind: 'session', sessionId: sid, start: i, end: span.closeEnd, bareTail: false })
        }
        i = span.closeEnd
        continue
      }
      while (i < len && src[i] === '`') i++
      continue
    }

    // 6. Display math `$$...$$`, inline math `$...$` (matching `micromark-extension-math`), and TeX `\(...\)`
    if (ch === '$' && (i === 0 || src[i - 1] !== '\\')) {
      if (src[i + 1] === '$') {
        const close = src.indexOf('$$', i + 2)
        if (close !== -1) {
          i = close + 2
          continue
        }
      } else {
        let p = i + 1
        while (p < len && src[p] !== '\n') {
          if (src[p] === '\\' && p + 1 < len) {
            p += 2
            continue
          }
          if (src[p] === '$') {
            i = p + 1
            p = -1
            break
          }
          p++
        }
        if (p === -1) continue
      }
    }
    if (ch === '\\' && src[i + 1] === '(' && (i === 0 || src[i - 1] !== '\\')) {
      let p = i + 2
      while (p + 1 < len && src[p] !== '\n') {
        if (src[p] === '\\' && src[p + 1] === ')') {
          i = p + 2
          p = -1
          break
        }
        p++
      }
      if (p === -1) continue
    }

    // 7. `session://ses_...` URI or any other `scheme://...` URL
    if (ch === 's' && src.startsWith('session://ses_', i)) {
      SESSION_URI_AT_RE.lastIndex = i
      const m = SESSION_URI_AT_RE.exec(src)
      if (m) {
        const end = SESSION_URI_AT_RE.lastIndex
        if (hasValidBareBoundaries(src, i, end)) {
          onMatch({ kind: 'session', sessionId: m[1]!, start: i, end, bareTail: true })
        }
        i = end
        continue
      }
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) {
      // Fast check for `scheme://` starting at `i`
      const colonSlash = src.indexOf('://', i)
      if (colonSlash > i && colonSlash - i <= 24) {
        OTHER_URL_AT_RE.lastIndex = i
        const m = OTHER_URL_AT_RE.exec(src)
        if (m) {
          i = OTHER_URL_AT_RE.lastIndex
          continue
        }
      }
    }

    // 8. Bare `ses_[A-Za-z0-9_-]{8,120}` token
    if (ch === 's' && src.startsWith('ses_', i)) {
      BARE_SESSION_AT_RE.lastIndex = i
      const m = BARE_SESSION_AT_RE.exec(src)
      if (m) {
        const end = BARE_SESSION_AT_RE.lastIndex
        if (hasValidBareBoundaries(src, i, end)) {
          onMatch({ kind: 'session', sessionId: m[0], start: i, end, bareTail: true })
        }
        i = end
        continue
      }
    }

    i++
  }
}

/**
 * Collect every unique session ID referenced in Markdown or plain text outside fenced code blocks and URLs.
 * Includes inline-code `` `ses_...` ``, bare `ses_...`, `session://ses_...`, `[[session:ses_...]]`,
 * `[[session://ses_...]]`, and existing `aa-session:` / `#/session/` / `session:` links so tooltips and status resolution cover all session chips.
 *
 * When `opts.streaming` is true, bare tokens touching the very end of the string are deferred so
 * half-streamed session IDs (e.g. `ses_B0pVStuj` mid-token) never trigger premature 404 lookups.
 */
export function extractSessionRefIds(text: string, opts?: { streaming?: boolean }): string[] {
  if (!text || !text.includes('ses_')) return []
  const streaming = opts?.streaming === true
  const out: string[] = []
  const seen = new Set<string>()
  const add = (id: string | undefined) => {
    if (!id || !SESSION_ID_RE.test(id) || seen.has(id)) return
    seen.add(id)
    out.push(id)
  }

  const segments = splitFencedCodeSegments(text)
  const lastSegIdx = segments.length - 1

  for (let si = 0; si < segments.length; si++) {
    const seg = segments[si]!
    if (seg.fenced || !seg.text.includes('ses_')) continue
    const src = seg.text
    const isTailSeg = streaming && si === lastSegIdx
    scanNonFencedMarkdown(src, (m) => {
      if (m.kind === 'session' && m.bareTail && isTailSeg && m.end === src.length) return
      add(m.sessionId)
    })
  }
  return out
}

/**
 * Rewrite inline-code `` `ses_...` ``, bare `ses_...`, `session://ses_...`, and raw-ID session Markdown links
 * outside fenced code blocks, other Markdown links, math spans, and URLs into `[escapedLabel](aa-session:<id>)` links.
 */
export function normalizeMarkdownSessionRefs(
  text: string,
  resolveLabel: (sessionId: string) => string,
  opts?: { streaming?: boolean },
): string {
  if (!text || !text.includes('ses_')) return text
  const streaming = opts?.streaming === true
  const segments = splitFencedCodeSegments(text)
  const lastSegIdx = segments.length - 1
  let changed = false

  const rebuilt = segments.map((seg, si) => {
    if (seg.fenced || !seg.text.includes('ses_')) return seg.text
    const src = seg.text
    const isTailSeg = streaming && si === lastSegIdx
    let out = ''
    let last = 0
    let segChanged = false

    scanNonFencedMarkdown(src, (m) => {
      if (m.kind === 'wikiSession') return
      if (m.kind === 'session') {
        if (m.bareTail && isTailSeg && m.end === src.length) return
      } else if (m.kind === 'mdSessionLink') {
        // Preserve custom explicit link labels; only upgrade links whose visible text is literally the raw session ID.
        if (!rawLabelMatchesSessionId(m.rawLabel, m.sessionId)) return
      }
      const displayLabel = formatSessionRefLabel(resolveLabel(m.sessionId)) || shortSessionRefId(m.sessionId)
      out += src.slice(last, m.start)
      out += `[${escapeMarkdownLinkLabel(displayLabel)}](${encodeSessionHref(m.sessionId)})`
      last = m.end
      segChanged = true
    })

    if (!segChanged) return src
    changed = true
    return out + src.slice(last)
  })

  return changed ? rebuilt.join('') : text
}

export type SessionRefTextToken =
  | { kind: 'text'; value: string }
  | { kind: 'session'; sessionId: string; href: string; raw: string }

/**
 * Split a non-fenced plain-text fragment (after URLs and wikilinks have been separated) into literal text
 * and auto-detected session references (`ses_...`, `` `ses_...` ``, `session://ses_...`),
 * while preserving multi-backtick inline code spans and non-session URLs verbatim.
 */
export function splitTextWithSessionRefs(text: string): SessionRefTextToken[] {
  if (!text || !text.includes('ses_')) return [{ kind: 'text', value: text }]
  const out: SessionRefTextToken[] = []
  let last = 0
  let i = 0
  const len = text.length

  const pushText = (v: string) => {
    if (!v) return
    const prev = out[out.length - 1]
    if (prev && prev.kind === 'text') prev.value += v
    else out.push({ kind: 'text', value: v })
  }

  while (i < len) {
    const ch = text[i]!

    if (ch === '`') {
      const span = findInlineCodeSpanEnd(text, i)
      if (span) {
        const inner = text.slice(span.openEnd, span.closeStart)
        const sid = parseExactCodeSpanSessionId(inner)
        if (sid) {
          if (i > last) pushText(text.slice(last, i))
          out.push({ kind: 'session', sessionId: sid, href: encodeSessionHref(sid), raw: text.slice(i, span.closeEnd) })
          last = span.closeEnd
        }
        i = span.closeEnd
        continue
      }
      while (i < len && text[i] === '`') i++
      continue
    }

    if (ch === 's' && text.startsWith('session://ses_', i)) {
      SESSION_URI_AT_RE.lastIndex = i
      const m = SESSION_URI_AT_RE.exec(text)
      if (m) {
        const end = SESSION_URI_AT_RE.lastIndex
        if (hasValidBareBoundaries(text, i, end)) {
          if (i > last) pushText(text.slice(last, i))
          out.push({ kind: 'session', sessionId: m[1]!, href: encodeSessionHref(m[1]!), raw: m[0] })
          last = end
        }
        i = end
        continue
      }
    }

    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) {
      const colonSlash = text.indexOf('://', i)
      if (colonSlash > i && colonSlash - i <= 24) {
        OTHER_URL_AT_RE.lastIndex = i
        const m = OTHER_URL_AT_RE.exec(text)
        if (m) {
          i = OTHER_URL_AT_RE.lastIndex
          continue
        }
      }
    }

    if (ch === 's' && text.startsWith('ses_', i)) {
      BARE_SESSION_AT_RE.lastIndex = i
      const m = BARE_SESSION_AT_RE.exec(text)
      if (m) {
        const end = BARE_SESSION_AT_RE.lastIndex
        if (hasValidBareBoundaries(text, i, end)) {
          if (i > last) pushText(text.slice(last, i))
          out.push({ kind: 'session', sessionId: m[0], href: encodeSessionHref(m[0]), raw: m[0] })
          last = end
        }
        i = end
        continue
      }
    }

    i++
  }

  if (last === 0) return [{ kind: 'text', value: text }]
  if (last < text.length) pushText(text.slice(last))
  return out
}

/**
 * Plain-text tokenizer combining `splitPlainTextTokens` (URLs, `[[doc]]`, `[[worker:]]`, `[[session:]]`)
 * with inline session reference detection (`ses_...`, `` `ses_...` ``, `session://ses_...`)
 * while strictly preserving fenced code blocks (` ``` ` / `~~~`, including unclosed fences) and URLs verbatim.
 */
export function splitPlainTextTokensWithSessionRefs(text: string): PlainTextToken[] {
  if (!text) return [{ kind: 'text', value: '' }]
  if (!text.includes('ses_')) return splitPlainTextTokens(text)

  const out: PlainTextToken[] = []
  const pushText = (v: string) => {
    if (!v) return
    const prev = out[out.length - 1]
    if (prev && prev.kind === 'text') prev.value += v
    else out.push({ kind: 'text', value: v })
  }

  for (const fseg of splitFencedCodeSegments(text)) {
    if (fseg.fenced) {
      pushText(fseg.text)
      continue
    }
    const baseTokens = splitPlainTextTokens(fseg.text)
    for (const tok of baseTokens) {
      if (tok.kind !== 'text' || !tok.value.includes('ses_')) {
        if (tok.kind === 'text') pushText(tok.value)
        else out.push(tok)
        continue
      }
      for (const sub of splitTextWithSessionRefs(tok.value)) {
        if (sub.kind === 'text') {
          pushText(sub.value)
        } else {
          out.push({
            kind: 'session',
            sessionId: sub.sessionId,
            href: sub.href,
            label: shortSessionRefId(sub.sessionId),
            explicitLabel: false,
          })
        }
      }
    }
  }
  return out.length > 0 ? out : [{ kind: 'text', value: text }]
}

export type SessionRefLookupStatus =
  | 'found'
  | 'loading'
  | 'missing'
  | 'forbidden'
  | 'unavailable'
  | 'error'

export type SessionRefVisualState =
  | 'resolved'
  | 'archived'
  | 'private'
  | 'worker'
  | 'loading'
  | 'missing'
  | 'forbidden'
  | 'unavailable'
  | 'error'

export interface SessionRefEntry {
  readonly id: string
  readonly status: SessionRefLookupStatus
  readonly title?: string
  readonly state?: Session['state']
  readonly privacy?: Session['privacy']
  readonly projectId?: string | null
  readonly projectName?: string
  readonly agentId?: string
  readonly botId?: string | null
  readonly worker?: boolean
  readonly kind?: string
  /** Optional full mapped Session when fetched on demand, enabling 0ms hydration on click. */
  readonly session?: Session
  readonly updatedAt: number
}

export interface SessionRefPresentation {
  readonly label: string
  readonly state: SessionRefVisualState
  readonly tooltip: string
  readonly navigable: boolean
  readonly isWorker: boolean
}

/**
 * Derive user-facing chip label, visual state, hover tooltip, and navigability for a referenced session ID.
 * Privacy invariant: non-normal privacy sessions (`private` / `sensitive`) NEVER expose their real title.
 */
export function resolveSessionRefPresentation(
  sessionId: string,
  entry: SessionRefEntry | undefined,
  t: TFn,
  opts?: { explicitLabel?: string },
): SessionRefPresentation {
  const shortId = shortSessionRefId(sessionId)
  const suffix = sessionRefSuffix(sessionId)
  const explicit = opts?.explicitLabel ? formatSessionRefLabel(opts.explicitLabel) : ''

  if (!entry || entry.status === 'loading') {
    const label = explicit || shortId
    return {
      label,
      state: 'loading',
      tooltip: `${t('chat.sessionRef.loading')} · ${sessionId}`,
      navigable: true,
      isWorker: false,
    }
  }

  if (entry.status === 'missing') {
    return {
      label: explicit || shortId,
      state: 'missing',
      tooltip: `${t('chat.sessionRef.notFound')} · ${sessionId}`,
      navigable: false,
      isWorker: false,
    }
  }

  if (entry.status === 'forbidden') {
    return {
      label: explicit || shortId,
      state: 'forbidden',
      tooltip: `${t('chat.sessionRef.forbidden')} · ${sessionId}`,
      navigable: false,
      isWorker: false,
    }
  }

  if (entry.status === 'unavailable' || entry.kind === 'ask-fork') {
    return {
      label: explicit || shortId,
      state: 'unavailable',
      tooltip: `${t('chat.sessionRef.unavailable')} · ${sessionId}`,
      navigable: false,
      isWorker: false,
    }
  }

  if (entry.status === 'error') {
    return {
      label: explicit || shortId,
      state: 'error',
      tooltip: `${t('chat.sessionRef.loadError')} · ${sessionId}`,
      navigable: true,
      isWorker: false,
    }
  }

  // `status === 'found'`
  if (isNonNormalPrivacy(entry.privacy)) {
    const privLabel = t('chat.sessionRef.privateWithId', { id: suffix })
    return {
      label: explicit || privLabel,
      state: 'private',
      tooltip: `${t('chat.sessionRef.private')} · ${sessionId}`,
      navigable: true,
      isWorker: Boolean(entry.worker),
    }
  }

  const rawTitle = entry.title ?? ''
  const untitled = isUntitled(rawTitle)
  const resolvedTitle = untitled
    ? t('chat.sessionRef.untitledWithId', { id: suffix })
    : (formatSessionRefLabel(rawTitle) || t('chat.sessionRef.untitledWithId', { id: suffix }))
  const fullTitleForTooltip = untitled
    ? t('chat.new.untitled')
    : formatSessionRefLabel(rawTitle, 120) || t('chat.new.untitled')

  if (entry.worker === true) {
    const parts = [t('chat.sessionRef.workerBadge'), fullTitleForTooltip, sessionId]
    return {
      label: explicit || resolvedTitle,
      state: 'worker',
      tooltip: parts.join(' · '),
      navigable: true,
      isWorker: true,
    }
  }

  const archived = entry.state === 'archived'
  const statusTag = archived
    ? t('chat.sessionRef.archivedBadge')
    : entry.state === 'running'
      ? t('chat.sessionRef.runningBadge')
      : entry.state === 'waiting_user'
        ? t('chat.sessionRef.waitingBadge')
        : undefined
  const tooltipParts = [
    fullTitleForTooltip,
    entry.projectName ? formatSessionRefLabel(entry.projectName, 40) : undefined,
    statusTag,
    sessionId,
  ].filter((p): p is string => Boolean(p))

  return {
    label: explicit || resolvedTitle,
    state: archived ? 'archived' : 'resolved',
    tooltip: tooltipParts.join(' · '),
    navigable: true,
    isWorker: false,
  }
}
