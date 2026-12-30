/**
 * Domain model & pure utilities for Right-Sidebar File Review Comments (`评论 C` / `+`)
 * and Inline File Quote Chips (`引用 ⌘L`).
 *
 * Pure module (zero React / DOM coupling) so it is trivially unit-testable across Node & browser.
 */
import type { MessageQuoteRef, MessageReviewComment } from '../../lib/api/protocol'

export const MAX_DRAFT_REVIEW_COMMENTS = 50
export const MAX_DRAFT_QUOTE_REFS = 20

let idSeq = 0

export function nextReviewCommentId(): string {
  return `rc_${Date.now().toString(36)}_${(idSeq++).toString(36)}`
}

export function nextQuoteRefId(): string {
  return `qr_${Date.now().toString(36)}_${(idSeq++).toString(36)}`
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
    out.push({
      id,
      path: path.slice(0, 1_000),
      ...(fileName ? { fileName: fileName.slice(0, 500) } : {}),
      ...(lineStart !== undefined ? { lineStart } : {}),
      ...(lineEnd !== undefined ? { lineEnd } : {}),
      ...(page !== undefined ? { page } : {}),
      quote: quote.slice(0, 2_000),
      ...(deviceId ? { deviceId } : {}),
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

/** Append a quote ref into draft list while deduplicating identical `(path, lineStart, page, quote)`. */
export function appendUniqueQuoteRef(
  current: readonly MessageQuoteRef[] | undefined,
  incoming: MessageQuoteRef,
): MessageQuoteRef[] {
  const list = current ? [...current] : []
  const dup = list.some(
    (q) =>
      q.path === incoming.path
      && q.deviceId === incoming.deviceId
      && q.lineStart === incoming.lineStart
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
