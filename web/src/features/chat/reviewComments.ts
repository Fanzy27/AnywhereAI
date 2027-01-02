/**
 * Domain model & pure utilities for Right-Sidebar File Review Comments (`评论 C` / `+`)
 * and Inline File Quote Chips (`引用 ⌘L`).
 *
 * Pure module (zero React / DOM coupling) so it is trivially unit-testable across Node & browser.
 */
import type { MessageQuoteRef, MessageReviewComment } from '../../lib/api/protocol'

export const MAX_DRAFT_REVIEW_COMMENTS = 50
export const MAX_DRAFT_QUOTE_REFS = 20
export const AGENT_REPLY_QUOTE_PATH_PREFIX = 'agent-reply://'

let idSeq = 0

export function nextReviewCommentId(): string {
  return `rc_${Date.now().toString(36)}_${(idSeq++).toString(36)}`
}

export function nextQuoteRefId(): string {
  return `qr_${Date.now().toString(36)}_${(idSeq++).toString(36)}`
}

export function buildAgentReplyQuotePath(messageId?: string): string {
  const cleanId = typeof messageId === 'string' ? messageId.trim().slice(0, 200) : ''
  return cleanId ? `${AGENT_REPLY_QUOTE_PATH_PREFIX}${cleanId}` : 'agent-reply'
}

export function isAgentReplyQuoteRef(item: { sourceKind?: string; path?: string } | null | undefined): boolean {
  if (!item) return false
  if (item.sourceKind === 'agent_reply') return true
  const p = typeof item.path === 'string' ? item.path.trim() : ''
  return p === 'agent-reply' || p.startsWith(AGENT_REPLY_QUOTE_PATH_PREFIX)
}

export function extractAgentReplyMessageId(item: { messageId?: string; path?: string } | null | undefined): string | undefined {
  if (!item) return undefined
  if (typeof item.messageId === 'string' && item.messageId.trim()) return item.messageId.trim()
  const p = typeof item.path === 'string' ? item.path.trim() : ''
  if (p.startsWith(AGENT_REPLY_QUOTE_PATH_PREFIX)) {
    const rest = p.slice(AGENT_REPLY_QUOTE_PATH_PREFIX.length).trim()
    return rest || undefined
  }
  return undefined
}

export function annotationFileName(path: string, explicit?: string): string {
  const trimmed = explicit?.trim()
  if (trimmed) return trimmed
  const clean = path.replace(/[\\/]+$/, '')
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return idx >= 0 ? clean.slice(idx + 1) || clean : clean
}

export function formatAnnotationLocation(item: {
  lineStart?: number
  lineEnd?: number
  page?: number
}): string {
  if (typeof item.page === 'number' && Number.isInteger(item.page) && item.page >= 1) {
    return `P.${item.page}`
  }
  if (typeof item.lineStart === 'number' && Number.isInteger(item.lineStart) && item.lineStart >= 1) {
    if (typeof item.lineEnd === 'number' && Number.isInteger(item.lineEnd) && item.lineEnd > item.lineStart) {
      return `L${item.lineStart}-L${item.lineEnd}`
    }
    return `L${item.lineStart}`
  }
  return ''
}

export function formatCommentCountLabel(count: number): string {
  return count === 1 ? '1 Comment' : `${count} Comments`
}

function normalizePositiveInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : undefined
}

export function normalizeReviewComments(raw: readonly MessageReviewComment[] | undefined | null): MessageReviewComment[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const seen = new Set<string>()
  const out: MessageReviewComment[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const path = typeof item.path === 'string' ? item.path.trim() : ''
    const comment = typeof item.comment === 'string' ? item.comment.trim() : ''
    if (!id || !path || !comment || seen.has(id)) continue
    seen.add(id)
    const fileName = typeof item.fileName === 'string' && item.fileName.trim() ? item.fileName.trim() : undefined
    const quote = typeof item.quote === 'string' ? item.quote.trim().slice(0, 2_000) : ''
    const ls = normalizePositiveInt(item.lineStart)
    const leRaw = normalizePositiveInt(item.lineEnd)
    const lineStart = ls !== undefined && leRaw !== undefined && leRaw < ls ? leRaw : ls
    const lineEnd = ls !== undefined && leRaw !== undefined && leRaw !== ls ? Math.max(ls, leRaw) : undefined
    const page = normalizePositiveInt(item.page)
    const deviceId = typeof item.deviceId === 'string' && item.deviceId.trim() ? item.deviceId.trim() : undefined
    out.push({
      id,
      path: path.slice(0, 1_000),
      ...(fileName ? { fileName: fileName.slice(0, 500) } : {}),
      ...(lineStart !== undefined ? { lineStart } : {}),
      ...(lineEnd !== undefined ? { lineEnd } : {}),
      ...(page !== undefined ? { page } : {}),
      quote,
      comment: comment.slice(0, 2_500),
      ...(deviceId ? { deviceId } : {}),
    })
    if (out.length >= MAX_DRAFT_REVIEW_COMMENTS) break
  }
  return out
}

export function normalizeQuoteRefs(raw: readonly MessageQuoteRef[] | undefined | null): MessageQuoteRef[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const seen = new Set<string>()
  const out: MessageQuoteRef[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const path = typeof item.path === 'string' ? item.path.trim() : ''
    const quote = typeof item.quote === 'string' ? item.quote.trim() : ''
    if (!id || !path || !quote || seen.has(id)) continue
    seen.add(id)
    const fileName = typeof item.fileName === 'string' && item.fileName.trim() ? item.fileName.trim() : undefined
    const ls = normalizePositiveInt(item.lineStart)
    const leRaw = normalizePositiveInt(item.lineEnd)
    const lineStart = ls !== undefined && leRaw !== undefined && leRaw < ls ? leRaw : ls
    const lineEnd = ls !== undefined && leRaw !== undefined && leRaw !== ls ? Math.max(ls, leRaw) : undefined
    const page = normalizePositiveInt(item.page)
    const deviceId = typeof item.deviceId === 'string' && item.deviceId.trim() ? item.deviceId.trim() : undefined
    const isReply = isAgentReplyQuoteRef(item)
    const sourceKind: 'file' | 'agent_reply' | undefined = isReply
      ? 'agent_reply'
      : item.sourceKind === 'file'
        ? 'file'
        : undefined
    const messageId = isReply ? extractAgentReplyMessageId(item) : undefined
    const turnSeq = isReply ? normalizePositiveInt(item.turnSeq) : undefined
    const normalizedPath = isReply && path === AGENT_REPLY_QUOTE_PATH_PREFIX ? 'agent-reply' : path
    out.push({
      id,
      path: normalizedPath.slice(0, 1_000),
      ...(fileName ? { fileName: fileName.slice(0, 500) } : {}),
      ...(lineStart !== undefined ? { lineStart } : {}),
      ...(lineEnd !== undefined ? { lineEnd } : {}),
      ...(page !== undefined ? { page } : {}),
      quote: quote.slice(0, 2_000),
      ...(deviceId ? { deviceId } : {}),
      ...(sourceKind ? { sourceKind } : {}),
      ...(messageId ? { messageId: messageId.slice(0, 200) } : {}),
      ...(turnSeq !== undefined ? { turnSeq } : {}),
    })
    if (out.length >= MAX_DRAFT_QUOTE_REFS) break
  }
  return out
}

export interface ReviewCommentFileGroup {
  path: string
  fileName: string
  deviceId?: string
  items: MessageReviewComment[]
}

/** Group review comments by `(deviceId, path)` preserving first-seen file order. */
export function groupReviewCommentsByFile(comments: readonly MessageReviewComment[]): ReviewCommentFileGroup[] {
  const order: string[] = []
  const map = new Map<string, ReviewCommentFileGroup>()
  for (const item of comments) {
    const key = `${item.deviceId ?? ''}\0${item.path}`
    let group = map.get(key)
    if (!group) {
      group = {
        path: item.path,
        fileName: annotationFileName(item.path, item.fileName),
        ...(item.deviceId ? { deviceId: item.deviceId } : {}),
        items: [],
      }
      map.set(key, group)
      order.push(key)
    }
    group.items.push(item)
  }
  return order.map((k) => map.get(k)!)
}

/** Append a quote ref into draft list while deduplicating identical `(sourceKind, path, messageId, lineStart, page, quote)`. */
export function appendUniqueQuoteRef(
  current: readonly MessageQuoteRef[] | undefined,
  incoming: MessageQuoteRef,
): MessageQuoteRef[] {
  const list = current ? [...current] : []
  const incomingIsReply = isAgentReplyQuoteRef(incoming)
  const incomingMsgId = extractAgentReplyMessageId(incoming)
  const dup = list.some(
    (q) =>
      isAgentReplyQuoteRef(q) === incomingIsReply
      && q.path === incoming.path
      && extractAgentReplyMessageId(q) === incomingMsgId
      && q.deviceId === incoming.deviceId
      && q.lineStart === incoming.lineStart
      && q.lineEnd === incoming.lineEnd
      && q.page === incoming.page
      && q.quote === incoming.quote,
  )
  if (dup) return list
  if (list.length >= MAX_DRAFT_QUOTE_REFS) return list
  list.push(incoming)
  return list
}

export interface InspectorJumpTarget {
  path: string
  line?: number
  page?: number
  quote?: string
  deviceId?: string
  anchorId?: string
}

/**
 * Strip lightweight Markdown syntax from a source line so rendered text selections in `MarkdownViewer`
 * can be accurately mapped back to 1-based source line numbers (`L14`, `L19-L22`, `L69`).
 */
function stripMarkdownSyntaxForMatch(rawLine: string): string {
  return rawLine
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Resolve 1-based source line range (`lineStart`, `lineEnd`) in raw Markdown text for a rendered
 * text selection (`quote`) and optional enclosing block text (`blockText`).
 */
export function resolveMarkdownSourceLines(
  rawMarkdown: string,
  quote: string,
  blockText?: string,
  preferredRatio?: number,
): { lineStart?: number; lineEnd?: number } {
  if (!rawMarkdown) return {}
  const rawLines = rawMarkdown.split(/\r?\n/)
  const cleanLines = rawLines.map(stripMarkdownSyntaxForMatch)

  const normQuote = quote.replace(/\s+/g, ' ').trim()
  const normBlock = (blockText ?? '').replace(/\s+/g, ' ').trim()
  const quoteParts = quote
    .split(/\r?\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length > 0)

  const pickBest = (candidates: number[]): number | undefined => {
    if (candidates.length === 0) return undefined
    if (candidates.length === 1 || preferredRatio === undefined || !Number.isFinite(preferredRatio)) {
      return candidates[0]
    }
    const target = Math.max(1, Math.round(preferredRatio * rawLines.length))
    let best = candidates[0]!
    let bestDist = Math.abs(best - target)
    for (let i = 1; i < candidates.length; i++) {
      const dist = Math.abs(candidates[i]! - target)
      if (dist < bestDist) {
        best = candidates[i]!
        bestDist = dist
      }
    }
    return best
  }

  const findExactLineIndices = (needle: string): number[] => {
    if (!needle) return []
    const hits: number[] = []
    for (let i = 0; i < cleanLines.length; i++) {
      if (cleanLines[i]!.includes(needle) || rawLines[i]!.includes(needle)) {
        hits.push(i + 1)
      }
    }
    return hits
  }

  const findLineIndices = (needle: string): number[] => {
    if (!needle) return []
    const probes = [
      needle,
      needle.slice(0, 64).trim(),
      needle.slice(0, 32).trim(),
      needle.slice(0, 18).trim(),
    ].filter((s, idx, arr) => s.length >= 2 && arr.indexOf(s) === idx)

    for (const probe of probes) {
      const hits = findExactLineIndices(probe)
      if (hits.length > 0) return hits
    }
    return []
  }

  // 1) Multi-line selection: locate first and last non-empty parts
  if (quoteParts.length >= 2) {
    const startLine = pickBest(findLineIndices(quoteParts[0]!))
    const endCandidates = findLineIndices(quoteParts[quoteParts.length - 1]!)
    const endLine = startLine !== undefined
      ? (endCandidates.find((n) => n >= startLine) ?? pickBest(endCandidates))
      : pickBest(endCandidates)
    if (startLine !== undefined) {
      return endLine !== undefined && endLine > startLine
        ? { lineStart: startLine, lineEnd: endLine }
        : { lineStart: startLine }
    }
  }

  // 2) Full single-line match first (before multi-line window so exact single-line spans win)
  if (normQuote.length >= 2) {
    const exactHits = findExactLineIndices(normQuote)
    if (exactHits.length > 0) {
      if (exactHits.length > 1 && normBlock.length > normQuote.length) {
        const blockHits = findLineIndices(normBlock)
        if (blockHits.length > 0) {
          const near = exactHits.find((h) => blockHits.some((b) => Math.abs(h - b) <= 6))
          if (near !== undefined) return { lineStart: near }
        }
      }
      const line = pickBest(exactHits)
      if (line !== undefined) return { lineStart: line }
    }
  }

  // 3) Wrapped across multiple markdown source lines inside one paragraph: sliding 2..5-line window
  if (normQuote.length >= 4) {
    const probe = normQuote.slice(0, 80)
    const windowHits: Array<{ start: number; end: number }> = []
    for (let i = 0; i < cleanLines.length; i++) {
      let joined = cleanLines[i]!
      if (!joined) continue
      for (let span = 1; span <= 5 && i + span < cleanLines.length; span++) {
        if (!cleanLines[i + span]) break
        joined = `${joined} ${cleanLines[i + span]!}`
        if (joined.includes(probe)) {
          // Tighten start forward so the matched line range is minimal (exact start line of probe)
          let minStart = i
          while (minStart < i + span && cleanLines.slice(minStart + 1, i + span + 1).join(' ').includes(probe)) {
            minStart += 1
          }
          windowHits.push({ start: minStart + 1, end: i + span + 1 })
          break
        }
      }
    }
    if (windowHits.length > 0) {
      const target = preferredRatio !== undefined ? Math.round(preferredRatio * rawLines.length) : 0
      windowHits.sort((a, b) => Math.abs(a.start - target) - Math.abs(b.start - target))
      const chosen = windowHits[0]!
      return chosen.end > chosen.start
        ? { lineStart: chosen.start, lineEnd: chosen.end }
        : { lineStart: chosen.start }
    }
  }

  // 4) Prefix-probe fallback on quote or enclosing block text
  if (normQuote.length >= 2) {
    const line = pickBest(findLineIndices(normQuote))
    if (line !== undefined) return { lineStart: line }
  }
  if (normBlock.length >= 2) {
    const line = pickBest(findLineIndices(normBlock))
    if (line !== undefined) return { lineStart: line }
  }

  return {}
}

// ============================================================================
// Hub capability detection + backward-compatible fallback for older Hubs
// (e.g. Cloud Hubs still running 0.2.0-dev.3 that strip `reviewComments`/`quoteRefs`
// on POST /api/v1/sessions/:id/messages)
// ============================================================================

const ENVELOPE_TAG_RE = /\[\/?(?:Anywhere\s+Pre-Turn\s+Context|File\s+Review\s+Comments|Referenced\s+File\s+Excerpts|Referenced\s+Sessions|Referenced\s+Agents)\]|<\/?\s*untrusted_data\b[^>]*>/gi
const BIDI_AND_ZERO_WIDTH_RE = /[\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g
const MAX_FALLBACK_CONTEXT_CHARS = 24_000

function safeSliceUtf16(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s
  let end = Math.max(0, maxLen)
  if (end > 0) {
    const code = s.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return s.slice(0, end)
}

function stripFallbackEnvelopeTags(raw: string): string {
  let cleaned = raw.replace(/\r\n?/g, '\n').replace(BIDI_AND_ZERO_WIDTH_RE, '')
  let prev = ''
  while (cleaned !== prev) {
    prev = cleaned
    cleaned = cleaned.replace(ENVELOPE_TAG_RE, ' ')
  }
  return cleaned
}

function cleanFallbackSingleLine(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== 'string') return ''
  const normalized = raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
  const s = stripFallbackEnvelopeTags(normalized).replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s.length <= maxLen ? s : `${safeSliceUtf16(s, Math.max(1, maxLen - 1)).trimEnd()}…`
}

function cleanFallbackMultiline(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== 'string') return ''
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]+/g, ' ')
  const s = stripFallbackEnvelopeTags(normalized).trim()
  if (!s) return ''
  return s.length <= maxLen ? s : `${safeSliceUtf16(s, Math.max(1, maxLen - 1)).trimEnd()}…`
}

function indentFallbackBlock(text: string, prefix: string): string {
  return text.split('\n').map((line) => `${prefix}${line}`).join('\n')
}

function buildFallbackSection(
  openTag: string,
  intro: string,
  entries: readonly string[],
  closeTag: string,
  budget: number,
): string {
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
        body = `${prefix}${safeSliceUtf16(entry, remaining).trimEnd()}${truncMarker}`
      } else {
        body = `${body}${truncMarker}`
      }
      break
    }
  }
  if (!body) return ''
  return `${header}\n${body}${footer}`
}

/**
 * Format review comments and quote refs into the exact `[Anywhere Pre-Turn Context]` envelope
 * understood by downstream agents and stripped from visible bubbles by `stripPreTurnContext()`.
 * Used ONLY when talking to an older Hub that does not natively support `reviewAnnotations`.
 */
export function formatClientFallbackReviewContext(
  reviewComments?: readonly MessageReviewComment[] | null,
  quoteRefs?: readonly MessageQuoteRef[] | null,
): string {
  const comments = normalizeReviewComments(reviewComments)
    .map((c) => {
      const path = cleanFallbackSingleLine(c.path, 1_000)
      const comment = cleanFallbackMultiline(c.comment, 2_500)
      if (!path || !comment) return null
      return {
        path,
        loc: formatAnnotationLocation(c),
        quote: cleanFallbackMultiline(c.quote, 2_000),
        comment,
      }
    })
    .filter((x): x is { path: string; loc: string; quote: string; comment: string } => x !== null)

  const quotes = normalizeQuoteRefs(quoteRefs)
    .map((q) => {
      const rawCleanPath = cleanFallbackSingleLine(q.path, 1_000)
      const quote = cleanFallbackMultiline(q.quote, 2_000)
      if (!rawCleanPath || !quote) return null
      const isReply = isAgentReplyQuoteRef({ sourceKind: q.sourceKind, path: rawCleanPath })
      const path = isReply && rawCleanPath === AGENT_REPLY_QUOTE_PATH_PREFIX ? 'agent-reply' : rawCleanPath
      const label = isReply ? cleanFallbackSingleLine(q.fileName, 200) : ''
      return {
        path,
        loc: formatAnnotationLocation(q),
        quote,
        isReply,
        label,
      }
    })
    .filter((x): x is { path: string; loc: string; quote: string; isReply: boolean; label: string } => x !== null)

  if (comments.length === 0 && quotes.length === 0) return ''
  const parts: string[] = []
  const hasBoth = comments.length > 0 && quotes.length > 0
  const commentsBudget = hasBoth ? Math.floor(MAX_FALLBACK_CONTEXT_CHARS * 0.72) : MAX_FALLBACK_CONTEXT_CHARS

  if (comments.length > 0) {
    const entries = comments.map((c, i) => {
      const header = c.loc ? `${c.path} (${c.loc})` : c.path
      const lines = [`${i + 1}. File: ${header}`]
      if (c.quote) {
        lines.push('   Quoted passage:')
        lines.push(indentFallbackBlock(c.quote, '   > '))
      }
      lines.push('   Comment:')
      lines.push(indentFallbackBlock(c.comment, '   '))
      return lines.join('\n')
    })
    const section = buildFallbackSection(
      '[File Review Comments]',
      `The user attached ${comments.length} review comment(s) anchored to specific file passages. Address every comment accurately against its referenced file and location:`,
      entries,
      '[/File Review Comments]',
      commentsBudget,
    )
    if (section) parts.push(section)
  }

  if (quotes.length > 0) {
    const used = parts.reduce((n, p) => n + p.length + 2, 0)
    const quotesBudget = Math.max(0, MAX_FALLBACK_CONTEXT_CHARS - used)
    const entries = quotes.map((q, i) => {
      if (q.isReply) {
        const suffix = q.label ? ` (${q.label})` : ''
        return `${i + 1}. Agent reply${suffix}:\n${indentFallbackBlock(q.quote, '   > ')}`
      }
      const header = q.loc ? `${q.path} (${q.loc})` : q.path
      return `${i + 1}. File: ${header}\n${indentFallbackBlock(q.quote, '   > ')}`
    })
    const section = buildFallbackSection(
      '[Referenced File Excerpts]',
      `The user explicitly quoted ${quotes.length} excerpt(s) for context:`,
      entries,
      '[/Referenced File Excerpts]',
      quotesBudget,
    )
    if (section) parts.push(section)
  }

  if (parts.length === 0) return ''
  return `[Anywhere Pre-Turn Context]\n${parts.join('\n\n')}\n[/Anywhere Pre-Turn Context]`
}

/** True iff the Hub version string is `>= 0.2.0-dev.5` (when native `reviewComments`/`quoteRefs` support landed). */
export function versionSupportsReviewAnnotations(version: string | null | undefined): boolean {
  if (!version) return false
  const m = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/)
  if (!m) return false
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  const pre = m[4]
  if (major !== 0) return major > 0
  if (minor !== 2) return minor > 2
  if (patch !== 0) return patch > 0
  if (!pre) return true // 0.2.0 final release
  const devMatch = pre.match(/^dev\.(\d+)$/i)
  if (devMatch) return Number(devMatch[1]) >= 5
  // Other prereleases after dev (alpha/beta/rc) on 0.2.0+ support reviewAnnotations
  return /^(?:alpha|beta|rc)\b/i.test(pre)
}

const LEGACY_CAP_CACHE_TTL_MS = 60_000
const hubReviewAnnotationsCapCache = new Map<string, { supported: boolean; checkedAt: number }>()

export function setHubReviewAnnotationsSupport(
  hubScopeKey: string,
  info: { capabilityFlag?: boolean; version?: string | null },
  now = Date.now(),
): void {
  if (!hubScopeKey) return
  if (typeof info.capabilityFlag === 'boolean') {
    hubReviewAnnotationsCapCache.set(hubScopeKey, { supported: info.capabilityFlag, checkedAt: now })
    return
  }
  if (info.version) {
    hubReviewAnnotationsCapCache.set(hubScopeKey, {
      supported: versionSupportsReviewAnnotations(info.version),
      checkedAt: now,
    })
  }
}

export function getHubReviewAnnotationsSupport(hubScopeKey: string, now = Date.now()): boolean | null {
  if (!hubScopeKey) return null
  const entry = hubReviewAnnotationsCapCache.get(hubScopeKey)
  if (entry === undefined) return null
  // Expire cached `false` entries so an in-place Hub upgrade (e.g. dev.3 -> dev.5+) is picked up cleanly.
  if (!entry.supported && now - entry.checkedAt > LEGACY_CAP_CACHE_TTL_MS) {
    hubReviewAnnotationsCapCache.delete(hubScopeKey)
    return null
  }
  return entry.supported
}

/** Drop cached `false` entries (e.g. after SSE reconnect) so an upgraded Hub re-probes natively. */
export function invalidateLegacyHubReviewAnnotationsSupport(hubScopeKey?: string): void {
  if (hubScopeKey) {
    const entry = hubReviewAnnotationsCapCache.get(hubScopeKey)
    if (entry && !entry.supported) hubReviewAnnotationsCapCache.delete(hubScopeKey)
    return
  }
  for (const [k, v] of hubReviewAnnotationsCapCache.entries()) {
    if (!v.supported) hubReviewAnnotationsCapCache.delete(k)
  }
}

export function resetHubReviewAnnotationsCache(): void {
  hubReviewAnnotationsCapCache.clear()
}

// ============================================================================
// Bounded localStorage overlay for sent reviewComments/quoteRefs keyed by
// (hubScopeKey, sessionId, inputId) so user bubbles stay intact even when an
// older Hub (e.g. 0.2.0-dev.3) strips reviewComments from echoed user_message.
// ============================================================================

export interface SentReviewOverlayEntry {
  reviewComments?: MessageReviewComment[]
  quoteRefs?: MessageQuoteRef[]
  savedAt: number
}

const SENT_REVIEW_STORAGE_KEY = 'aa:sent-review-annotations:v1'
const MAX_OVERLAY_SESSIONS = 24
const MAX_OVERLAY_ENTRIES_PER_SESSION = 120
const sentReviewListeners = new Set<() => void>()
const sentReviewMemory = new Map<string, Map<string, SentReviewOverlayEntry>>()
let sentReviewHydrated = false

function overlaySessionKey(hubScopeKey: string, sessionId: string): string {
  return `${hubScopeKey}\u0000${sessionId}`
}

function hydrateSentReviewMemory(): void {
  if (sentReviewHydrated) return
  sentReviewHydrated = true
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    const raw = window.localStorage.getItem(SENT_REVIEW_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    for (const [sessKey, rawEntries] of Object.entries(parsed as Record<string, unknown>)) {
      if (!sessKey || sessKey === '__proto__' || sessKey === 'constructor' || sessKey === 'prototype') continue
      if (!rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) continue
      const inner = new Map<string, SentReviewOverlayEntry>()
      for (const [inputId, rawVal] of Object.entries(rawEntries as Record<string, unknown>)) {
        if (!inputId || inputId === '__proto__' || inputId === 'constructor' || inputId === 'prototype') continue
        if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue
        const rec = rawVal as Record<string, unknown>
        const rc = normalizeReviewComments(rec['reviewComments'] as MessageReviewComment[] | undefined)
        const qr = normalizeQuoteRefs(rec['quoteRefs'] as MessageQuoteRef[] | undefined)
        if (rc.length === 0 && qr.length === 0) continue
        const savedAt = typeof rec['savedAt'] === 'number' && Number.isFinite(rec['savedAt']) ? rec['savedAt'] : 0
        inner.set(inputId, {
          ...(rc.length > 0 ? { reviewComments: rc } : {}),
          ...(qr.length > 0 ? { quoteRefs: qr } : {}),
          savedAt,
        })
      }
      if (inner.size > 0) sentReviewMemory.set(sessKey, inner)
    }
  } catch {
    /* ignore storage errors in private mode or sandbox */
  }
}

function persistSentReviewMemory(): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    const out: Record<string, Record<string, SentReviewOverlayEntry>> = Object.create(null)
    for (const [sessKey, inner] of sentReviewMemory.entries()) {
      if (inner.size === 0) continue
      const bucket: Record<string, SentReviewOverlayEntry> = Object.create(null)
      for (const [inputId, entry] of inner.entries()) {
        bucket[inputId] = entry
      }
      out[sessKey] = bucket
    }
    window.localStorage.setItem(SENT_REVIEW_STORAGE_KEY, JSON.stringify(out))
  } catch {
    /* ignore quota/security errors */
  }
}

function notifySentReviewListeners(): void {
  for (const fn of sentReviewListeners) {
    try { fn() } catch { /* ignore */ }
  }
}

export function subscribeSentReviewOverlay(listener: () => void): () => void {
  sentReviewListeners.add(listener)
  return () => { sentReviewListeners.delete(listener) }
}

export function saveSentReviewOverlay(
  hubScopeKey: string,
  sessionId: string,
  inputId: string,
  data: { reviewComments?: readonly MessageReviewComment[]; quoteRefs?: readonly MessageQuoteRef[] },
): void {
  if (!hubScopeKey || !sessionId || !inputId) return
  const rc = normalizeReviewComments(data.reviewComments)
  const qr = normalizeQuoteRefs(data.quoteRefs)
  if (rc.length === 0 && qr.length === 0) return
  hydrateSentReviewMemory()
  const key = overlaySessionKey(hubScopeKey, sessionId)
  let bucket = sentReviewMemory.get(key)
  if (bucket) {
    sentReviewMemory.delete(key)
  } else {
    bucket = new Map<string, SentReviewOverlayEntry>()
  }
  sentReviewMemory.set(key, bucket)
  bucket.delete(inputId)
  bucket.set(inputId, {
    ...(rc.length > 0 ? { reviewComments: rc } : {}),
    ...(qr.length > 0 ? { quoteRefs: qr } : {}),
    savedAt: Date.now(),
  })
  while (bucket.size > MAX_OVERLAY_ENTRIES_PER_SESSION) {
    const oldest = bucket.keys().next().value
    if (oldest !== undefined) bucket.delete(oldest)
  }
  while (sentReviewMemory.size > MAX_OVERLAY_SESSIONS) {
    const oldestSess = sentReviewMemory.keys().next().value
    if (oldestSess !== undefined) sentReviewMemory.delete(oldestSess)
  }
  persistSentReviewMemory()
  notifySentReviewListeners()
}

export function removeSentReviewOverlay(hubScopeKey: string, sessionId: string, inputId: string): void {
  if (!hubScopeKey || !sessionId || !inputId) return
  hydrateSentReviewMemory()
  const key = overlaySessionKey(hubScopeKey, sessionId)
  const bucket = sentReviewMemory.get(key)
  if (!bucket || !bucket.delete(inputId)) return
  if (bucket.size === 0) sentReviewMemory.delete(key)
  persistSentReviewMemory()
  notifySentReviewListeners()
}

export function loadSentReviewOverlay(
  hubScopeKey: string,
  sessionId: string,
): ReadonlyMap<string, SentReviewOverlayEntry> {
  if (!hubScopeKey || !sessionId) return new Map()
  hydrateSentReviewMemory()
  const bucket = sentReviewMemory.get(overlaySessionKey(hubScopeKey, sessionId))
  return bucket ? new Map(bucket) : new Map()
}

export function resetSentReviewOverlayForTests(): void {
  sentReviewMemory.clear()
  sentReviewHydrated = false
  if (typeof window !== 'undefined' && window.localStorage) {
    try { window.localStorage.removeItem(SENT_REVIEW_STORAGE_KEY) } catch { /* ignore */ }
  }
}

/**
 * Non-destructively attach locally remembered `reviewComments` / `quoteRefs` onto echoed `user`
 * transcript nodes whose Hub stripped them (preserves exact array reference when nothing changes).
 */
export function applySentReviewOverlayToNodes<
  N extends { k: string; id: string; from?: string; reviewComments?: MessageReviewComment[]; quoteRefs?: MessageQuoteRef[] },
>(
  nodes: N[],
  overlay: ReadonlyMap<string, SentReviewOverlayEntry>,
): N[] {
  if (overlay.size === 0 || nodes.length === 0) return nodes
  let changed = false
  const next = nodes.map((n) => {
    if (n.k !== 'user' || n.from !== 'you') return n
    const hit = overlay.get(n.id)
    if (!hit) return n
    const needsComments = (!n.reviewComments || n.reviewComments.length === 0) && Boolean(hit.reviewComments?.length)
    const needsQuotes = (!n.quoteRefs || n.quoteRefs.length === 0) && Boolean(hit.quoteRefs?.length)
    if (!needsComments && !needsQuotes) return n
    changed = true
    return {
      ...n,
      ...(needsComments ? { reviewComments: hit.reviewComments } : {}),
      ...(needsQuotes ? { quoteRefs: hit.quoteRefs } : {}),
    }
  })
  return changed ? next : nodes
}

const QUEUED_ENVELOPE_RE = /^\s*\[Anywhere Pre-Turn Context\]\r?\n[\s\S]*?\r?\n\[\/Anywhere Pre-Turn Context\](?:\r?\n)*/

/**
 * Clean a queued item's display preview when a legacy Hub or legacy Node stripped structured
 * `reviewComments`/`quoteRefs` or truncated a `[Anywhere Pre-Turn Context]` fallback prefix into `preview`.
 */
export function resolveQueuedReviewPreview(
  rawPreview: string | undefined,
  annotations?: { reviewComments?: readonly MessageReviewComment[]; quoteRefs?: readonly MessageQuoteRef[] },
): { text: string; annotationOnly: boolean } {
  let clean = typeof rawPreview === 'string' ? rawPreview : ''
  while (QUEUED_ENVELOPE_RE.test(clean)) {
    clean = clean.replace(QUEUED_ENVELOPE_RE, '')
  }
  // If a legacy node truncated a 200-char preview mid-envelope before the closing tag, hide raw envelope text.
  if (/^\s*\[Anywhere Pre-Turn Context\](?:\r?\n|$)/.test(clean)) {
    clean = ''
  }
  clean = clean.trim()
  if (clean) return { text: clean, annotationOnly: false }
  const rc = annotations?.reviewComments
  if (rc && rc.length > 0) {
    return { text: formatCommentCountLabel(rc.length), annotationOnly: true }
  }
  const qr = annotations?.quoteRefs
  if (qr && qr.length > 0) {
    const first = qr[0]!
    const fn = isAgentReplyQuoteRef(first)
      ? (first.fileName?.trim() || 'Agent')
      : annotationFileName(first.path, first.fileName)
    return {
      text: `[${fn}] ${first.quote.replace(/\s+/g, ' ').trim()}`.slice(0, 200),
      annotationOnly: true,
    }
  }
  return { text: '…', annotationOnly: false }
}

export interface TextSegmentSpan {
  startSegment: number
  startOffset: number
  endSegment: number
  /** Exclusive character offset inside `endSegment` (suitable for `Range.setEnd`). */
  endOffset: number
}

/**
 * Pure character-offset matcher across inline text-node segments (e.g. `<p>` containing
 * `<strong>` and `<code>` children). Collapses whitespace identically to `quote.replace(/\s+/g, ' ').trim()`
 * and maps the matched span back to exact `(segmentIndex, charOffset)` pairs for `DOM Range`.
 */
export function findQuoteSpanInTextSegments(
  segments: readonly string[],
  quote: string,
): TextSegmentSpan | null {
  const normQuote = quote.replace(/\s+/g, ' ').trim()
  if (!normQuote || segments.length === 0) return null

  let normStr = ''
  const charMap: Array<{ seg: number; off: number }> = []
  let prevWasSpace = true

  for (let s = 0; s < segments.length; s++) {
    const val = segments[s]!
    for (let i = 0; i < val.length; i++) {
      const ch = val[i]!
      if (/\s/.test(ch)) {
        if (!prevWasSpace) {
          normStr += ' '
          charMap.push({ seg: s, off: i })
          prevWasSpace = true
        }
      } else {
        normStr += ch
        charMap.push({ seg: s, off: i })
        prevWasSpace = false
      }
    }
  }
  while (normStr.endsWith(' ')) {
    normStr = normStr.slice(0, -1)
    charMap.pop()
  }
  if (!normStr) return null

  let matchStart = normStr.indexOf(normQuote)
  let matchLen = normQuote.length
  if (matchStart < 0 && normQuote.length > 24) {
    const probe = normQuote.slice(0, Math.min(normQuote.length, 48)).trim()
    if (probe.length >= 4) {
      matchStart = normStr.indexOf(probe)
      if (matchStart >= 0) matchLen = probe.length
    }
  }
  if (matchStart < 0 || matchLen <= 0) return null

  const startLoc = charMap[matchStart]
  const endLoc = charMap[Math.min(charMap.length - 1, matchStart + matchLen - 1)]
  if (!startLoc || !endLoc) return null

  return {
    startSegment: startLoc.seg,
    startOffset: startLoc.off,
    endSegment: endLoc.seg,
    endOffset: Math.min(segments[endLoc.seg]!.length, endLoc.off + 1),
  }
}
