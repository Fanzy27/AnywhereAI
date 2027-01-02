/**
 * Sanitize, normalize, and format right-sidebar file review comments (`reviewComments`) and
 * inline file quote chips (`quoteRefs`) into bounded pre-turn context blocks for downstream
 * agents without polluting user-visible chat bubbles.
 */
import {
  MESSAGE_ANNOTATION_MAX_LINE,
  MESSAGE_QUOTE_REF_LIMIT,
  MESSAGE_REVIEW_COMMENT_LIMIT,
  type MessageQuoteRef,
  type MessageReviewComment,
} from '@anywhereai/protocol'

const ENVELOPE_TAG_RE = /\[\/?(?:Anywhere\s+Pre-Turn\s+Context|File\s+Review\s+Comments|Referenced\s+File\s+Excerpts|Referenced\s+Sessions|Referenced\s+Agents)\]|<\/?\s*untrusted_data\b[^>]*>/gi
const BIDI_AND_ZERO_WIDTH_RE = /[\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g
const MAX_TOTAL_CONTEXT_CHARS = 24_000

/** UTF-16 surrogate-safe string slice so truncation never produces unpaired surrogates. */
function safeSlice(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s
  let end = Math.max(0, maxLen)
  if (end > 0) {
    const code = s.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return s.slice(0, end)
}

function stripEnvelopeTags(raw: string): string {
  // Normalize line endings, BiDi overrides, and C0/C1 control characters FIRST so control bytes
  // like `\x01` inside `[/Anywhere\x01Pre-Turn\x01Context]` cannot evade ENVELOPE_TAG_RE.
  let cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(BIDI_AND_ZERO_WIDTH_RE, '')
  let prev = ''
  while (cleaned !== prev) {
    prev = cleaned
    cleaned = cleaned.replace(ENVELOPE_TAG_RE, ' ')
  }
  return cleaned
}

function cleanSingleLine(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== 'string') return ''
  const normalized = raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
  const s = stripEnvelopeTags(normalized).replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s.length <= maxLen ? s : `${safeSlice(s, Math.max(1, maxLen - 1)).trimEnd()}…`
}

function cleanMultiline(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== 'string') return ''
  // Normalize control chars (preserving \n and \t) BEFORE stripping envelope tags!
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]+/g, ' ')
  const s = stripEnvelopeTags(normalized).trim()
  if (!s) return ''
  return s.length <= maxLen ? s : `${safeSlice(s, Math.max(1, maxLen - 1)).trimEnd()}…`
}

function normalizeLineRange(lineStart?: number, lineEnd?: number): { lineStart?: number; lineEnd?: number } {
  const s = typeof lineStart === 'number' && Number.isInteger(lineStart) && lineStart >= 1 && lineStart <= MESSAGE_ANNOTATION_MAX_LINE ? lineStart : undefined
  const e = typeof lineEnd === 'number' && Number.isInteger(lineEnd) && lineEnd >= 1 && lineEnd <= MESSAGE_ANNOTATION_MAX_LINE ? lineEnd : undefined
  if (s === undefined) return {}
  if (e === undefined || e === s) return { lineStart: s }
  return e < s ? { lineStart: e, lineEnd: s } : { lineStart: s, lineEnd: e }
}

export function sanitizeReviewComments(items?: readonly MessageReviewComment[] | null): MessageReviewComment[] {
  if (!items || items.length === 0) return []
  const seen = new Set<string>()
  const out: MessageReviewComment[] = []
  for (const item of items) {
    const id = cleanSingleLine(item.id, 128)
    const path = cleanSingleLine(item.path, 1_000)
    const comment = cleanMultiline(item.comment, 2_500)
    if (!id || !path || !comment) continue
    if (seen.has(id)) continue
    seen.add(id)
    const fileName = cleanSingleLine(item.fileName, 500)
    const quote = cleanMultiline(item.quote, 2_000)
    const deviceId = cleanSingleLine(item.deviceId, 128)
    const lines = normalizeLineRange(item.lineStart, item.lineEnd)
    const page = typeof item.page === 'number' && Number.isInteger(item.page) && item.page >= 1 && item.page <= MESSAGE_ANNOTATION_MAX_LINE ? item.page : undefined
    out.push({
      id,
      path,
      ...(fileName ? { fileName } : {}),
      ...lines,
      ...(page !== undefined ? { page } : {}),
      quote,
      comment,
      ...(deviceId ? { deviceId } : {}),
    })
    if (out.length >= MESSAGE_REVIEW_COMMENT_LIMIT) break
  }
  return out
}

function isAgentReplyQuote(item: { sourceKind?: string; path: string }): boolean {
  return item.sourceKind === 'agent_reply' || item.path === 'agent-reply' || item.path.startsWith('agent-reply://')
}

/**
 * Sanitize a read-only side-channel question (`POST /api/v1/sessions/:id/ask`) against
 * C0/C1 control chars, BiDi/zero-width evasion sequences, and pre-turn envelope tags.
 */
export function sanitizeSideAskQuestion(raw: string | undefined, maxLen = 20_000): string {
  return cleanMultiline(raw, maxLen)
}

export function sanitizeQuoteRefs(items?: readonly MessageQuoteRef[] | null): MessageQuoteRef[] {
  if (!items || items.length === 0) return []
  const seen = new Set<string>()
  const out: MessageQuoteRef[] = []
  for (const item of items) {
    const id = cleanSingleLine(item.id, 128)
    const rawCleanPath = cleanSingleLine(item.path, 1_000)
    const quote = cleanMultiline(item.quote, 2_000)
    if (!id || !rawCleanPath || !quote) continue
    if (seen.has(id)) continue
    seen.add(id)
    const fileName = cleanSingleLine(item.fileName, 500)
    const deviceId = cleanSingleLine(item.deviceId, 128)
    const lines = normalizeLineRange(item.lineStart, item.lineEnd)
    const page = typeof item.page === 'number' && Number.isInteger(item.page) && item.page >= 1 && item.page <= MESSAGE_ANNOTATION_MAX_LINE ? item.page : undefined
    const isReply = isAgentReplyQuote({ sourceKind: item.sourceKind, path: rawCleanPath })
    const path = isReply && rawCleanPath === 'agent-reply://' ? 'agent-reply' : rawCleanPath
    const sourceKind: 'file' | 'agent_reply' | undefined = isReply
      ? 'agent_reply'
      : item.sourceKind === 'file'
        ? 'file'
        : undefined
    const messageId = isReply ? cleanSingleLine(item.messageId, 200) : ''
    const turnSeq = isReply && typeof item.turnSeq === 'number' && Number.isInteger(item.turnSeq) && item.turnSeq >= 1 && item.turnSeq <= Number.MAX_SAFE_INTEGER
      ? item.turnSeq
      : undefined
    out.push({
      id,
      path,
      ...(fileName ? { fileName } : {}),
      ...lines,
      ...(page !== undefined ? { page } : {}),
      quote,
      ...(deviceId ? { deviceId } : {}),
      ...(sourceKind ? { sourceKind } : {}),
      ...(messageId ? { messageId } : {}),
      ...(turnSeq !== undefined ? { turnSeq } : {}),
    })
    if (out.length >= MESSAGE_QUOTE_REF_LIMIT) break
  }
  return out
}

function formatLocation(item: { lineStart?: number; lineEnd?: number; page?: number }): string {
  if (item.page !== undefined) return `P.${item.page}`
  if (item.lineStart !== undefined) {
    return item.lineEnd !== undefined && item.lineEnd !== item.lineStart
      ? `L${item.lineStart}-L${item.lineEnd}`
      : `L${item.lineStart}`
  }
  return ''
}

function indentBlock(text: string, prefix: string): string {
  return text.split('\n').map((line) => `${prefix}${line}`).join('\n')
}

function buildBoundedSection(openTag: string, intro: string, entries: readonly string[], closeTag: string, budget: number): string {
  const header = `${openTag}\n${intro}`
  const footer = `\n${closeTag}`
  const truncMarker = '\n…(truncated)'
  if (budget <= header.length + footer.length + 16) return ''
  let body = ''
  for (const entry of entries) {
    const candidate = body ? `${body}\n${entry}` : entry
    if (header.length + 1 + candidate.length + footer.length <= budget) {
      body = candidate
    } else {
      const remaining = budget - header.length - 1 - body.length - truncMarker.length - footer.length - (body ? 1 : 0)
      if (remaining > 40) {
        const prefix = body ? `${body}\n` : ''
        body = `${prefix}${safeSlice(entry, remaining).trimEnd()}${truncMarker}`
      } else {
        body = `${body}${truncMarker}`
      }
      break
    }
  }
  if (!body) return ''
  return `${header}\n${body}${footer}`
}

export function formatReviewAnnotationsContext(
  reviewComments: readonly MessageReviewComment[],
  quoteRefs: readonly MessageQuoteRef[],
): string {
  if (reviewComments.length === 0 && quoteRefs.length === 0) return ''
  const parts: string[] = []
  const hasBoth = reviewComments.length > 0 && quoteRefs.length > 0
  const commentsBudget = hasBoth ? Math.floor(MAX_TOTAL_CONTEXT_CHARS * 0.72) : MAX_TOTAL_CONTEXT_CHARS

  if (reviewComments.length > 0) {
    const entries = reviewComments.map((c, i) => {
      const loc = formatLocation(c)
      const header = loc ? `${c.path} (${loc})` : c.path
      const lines = [`${i + 1}. File: ${header}`]
      if (c.quote) {
        lines.push('   Quoted passage:')
        lines.push(indentBlock(c.quote, '   > '))
      }
      lines.push('   Comment:')
      lines.push(indentBlock(c.comment, '   '))
      return lines.join('\n')
    })
    const section = buildBoundedSection(
      '[File Review Comments]',
      `The user attached ${reviewComments.length} review comment(s) anchored to specific file passages. Address every comment accurately against its referenced file and location:`,
      entries,
      '[/File Review Comments]',
      commentsBudget,
    )
    if (section) parts.push(section)
  }

  if (quoteRefs.length > 0) {
    const used = parts.reduce((acc, p) => acc + p.length + 2, 0)
    const quotesBudget = Math.max(0, MAX_TOTAL_CONTEXT_CHARS - used)
    const entries = quoteRefs.map((q, i) => {
      if (isAgentReplyQuote(q)) {
        const label = q.fileName ? ` (${q.fileName})` : ''
        return `${i + 1}. Agent reply${label}:\n${indentBlock(q.quote, '   > ')}`
      }
      const loc = formatLocation(q)
      const header = loc ? `${q.path} (${loc})` : q.path
      return `${i + 1}. File: ${header}\n${indentBlock(q.quote, '   > ')}`
    })
    const section = buildBoundedSection(
      '[Referenced File Excerpts]',
      'The user quoted the following passage(s) as context for this message:',
      entries,
      '[/Referenced File Excerpts]',
      quotesBudget,
    )
    if (section) parts.push(section)
  }

  return parts.join('\n\n')
}

const CLIENT_FALLBACK_ENVELOPE_RE = /^\s*\[Anywhere Pre-Turn Context\]\r?\n([\s\S]*?)\r?\n\[\/Anywhere Pre-Turn Context\](?:\r?\n)*/
const REVIEW_FALLBACK_SECTION_RE = /\[(?:File Review Comments|Referenced File Excerpts)\]/

/**
 * Strip a leading client-fallback `[Anywhere Pre-Turn Context]` block containing review/quote
 * sections when the request ALSO carries structured `reviewComments`/`quoteRefs` (e.g. a tab
 * with a stale legacy capability cache sending to a Hub that upgraded in-place to 0.2.0-dev.5+).
 * Prevents double pre-turn injection and keeps stored user text clean.
 */
export function stripRedundantClientFallbackReviewContext(text: string): string {
  let out = text
  while (true) {
    const m = CLIENT_FALLBACK_ENVELOPE_RE.exec(out)
    if (!m || !REVIEW_FALLBACK_SECTION_RE.test(m[1] ?? '')) break
    out = out.slice(m[0].length)
  }
  return out
}
