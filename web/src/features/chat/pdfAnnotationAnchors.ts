/**
 * Pure domain helpers & session-scoped store for Right-Sidebar PDF preview
 * review-comment and quote highlight anchors with strict file-update invalidation.
 *
 * Design invariant ("文件更新即失效"):
 *  - Every PDF mark stores normalized page-fraction rects (`[0..1]`) so marks stay
 *    pixel-aligned across zoom levels, window resizes, and PDF.js re-renders.
 *  - Every PDF mark is bound to the exact PDF content fingerprint (`fileFingerprint`).
 *  - The moment a PDF file is updated on disk / reloaded with different bytes, size,
 *    mtime/etag, or PDF.js document fingerprint, any anchor with a mismatched
 *    `fileFingerprint` is immediately invalidated and suppressed from rendering.
 */
import type { MessageQuoteRef, MessageReviewComment } from '../../lib/api/protocol'

export const MAX_PDF_ANCHOR_RECTS = 48
export const MAX_SESSION_PDF_ANCHORS = 200

export interface PdfNormalizedRect {
  /** 1-based PDF page number. */
  page: number
  /** Left offset as fraction of page width in [0, 1]. */
  x: number
  /** Top offset as fraction of page height in [0, 1]. */
  y: number
  /** Width as fraction of page width in (0, 1]. */
  width: number
  /** Height as fraction of page height in (0, 1]. */
  height: number
}

export interface PdfPageMark {
  id: string
  kind: 'comment' | 'quote'
  status: 'staged'
  page: number
  rects: readonly PdfNormalizedRect[]
  count?: number
  tooltip?: string
}

export interface PdfAnnotationAnchor {
  /** Review comment ID (`rc_*`) or quote ref ID (`qr_*`). */
  id: string
  kind: 'comment' | 'quote'
  path: string
  deviceId?: string
  /** Exact content fingerprint of the PDF when anchored. Mismatch => invalidated. */
  fileFingerprint: string
  page: number
  rects: PdfNormalizedRect[]
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(1, n))
}

export function matchesAnnotationDevice(a?: string, b?: string): boolean {
  return !a || !b || a === b
}

/**
 * Compute a deterministic content fingerprint for a loaded PDF document.
 * Combines PDF.js trailer fingerprints, page count, byte length, full-buffer
 * dual-seed FNV-1a hash (when bytes are present), and optional server `mtimeMs`/`etag`
 * hint (for >2 MiB HTTP Range-streamed PDFs) so ANY file edit changes the fingerprint.
 */
export function computePdfContentFingerprint(input: {
  pdfjsFingerprints?: readonly (string | null | undefined)[]
  numPages: number
  bytes?: Uint8Array
  byteSize?: number
  fileVersionHint?: string
}): string {
  const parts: string[] = []
  const fpList = (input.pdfjsFingerprints ?? []).filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
  if (fpList.length > 0) parts.push(`fp:${fpList.join(',')}`)
  const pages = Number.isInteger(input.numPages) && input.numPages > 0 ? input.numPages : 0
  parts.push(`p:${pages}`)
  const size = input.bytes ? input.bytes.byteLength : (typeof input.byteSize === 'number' && Number.isFinite(input.byteSize) ? input.byteSize : 0)
  parts.push(`s:${size}`)

  if (input.bytes && input.bytes.byteLength > 0) {
    // Dual-seed 32-bit FNV-1a across all bytes (< 1.5 ms for 2 MiB) catches even same-length/same-/ID edits.
    let h1 = 0x811c9dc5
    let h2 = 0x01000193
    const buf = input.bytes
    for (let i = 0; i < buf.length; i++) {
      const b = buf[i]!
      h1 ^= b
      h1 = Math.imul(h1, 0x01000193)
      h2 ^= b ^ (i & 0xff)
      h2 = Math.imul(h2, 0x85ebca6b)
    }
    parts.push(`h:${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`)
  }

  const hint = input.fileVersionHint?.trim()
  if (hint) parts.push(`v:${hint.slice(0, 128)}`)
  return parts.join('|')
}

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isSafeRecordKey(key: string): boolean {
  return key.length > 0 && key.length <= 128 && !FORBIDDEN_RECORD_KEYS.has(key)
}

function sharesPdfLineBand(
  aTop: number,
  aHeight: number,
  bTop: number,
  bHeight: number,
): boolean {
  if (Math.abs(aTop - bTop) <= 0.008) return true
  const minH = Math.min(aHeight, bHeight)
  if (minH <= 0) return false
  const overlap = Math.min(aTop + aHeight, bTop + bHeight) - Math.max(aTop, bTop)
  return overlap >= minH * 0.45
}

/**
 * Sanitize, sort, and merge adjacent fragmented `.textLayer` rects on the same PDF line
 * into clean line-level highlight bars capped at `MAX_PDF_ANCHOR_RECTS`.
 *
 * Uses a strictly transitive sort (`page`, `y`, `x`) followed by vertical-overlap line-band bucketing so
 * sub/superscripts never trigger non-transitive comparator cycles in TimSort.
 */
export function mergePdfLineRects(raw: readonly PdfNormalizedRect[]): PdfNormalizedRect[] {
  const clean: PdfNormalizedRect[] = []
  const maxRaw = Math.min(raw.length, 512)
  for (let i = 0; i < maxRaw; i++) {
    const r = raw[i]
    if (!r || !Number.isInteger(r.page) || r.page < 1) continue
    const x = clamp01(r.x)
    const y = clamp01(r.y)
    const right = clamp01(r.x + r.width)
    const bottom = clamp01(r.y + r.height)
    const width = right - x
    const height = bottom - y
    if (width < 0.002 || height < 0.002) continue
    clean.push({
      page: r.page,
      x: round4(x),
      y: round4(y),
      width: round4(width),
      height: round4(height),
    })
  }
  if (clean.length <= 1) return clean

  // Strictly transitive ordering: page -> top y -> left x
  clean.sort((a, b) => (a.page - b.page) || (a.y - b.y) || (a.x - b.x))

  // Bucket into per-page horizontal line bands, sort each band strictly by x, then merge overlapping/adjacent spans
  const bands: Array<{ page: number; refY: number; refH: number; items: PdfNormalizedRect[] }> = []
  for (const r of clean) {
    const last = bands[bands.length - 1]
    if (last && last.page === r.page && sharesPdfLineBand(last.refY, last.refH, r.y, r.height)) {
      last.items.push(r)
    } else {
      bands.push({ page: r.page, refY: r.y, refH: r.height, items: [r] })
    }
  }

  const merged: PdfNormalizedRect[] = []
  for (const band of bands) {
    band.items.sort((a, b) => (a.x - b.x) || (a.y - b.y))
    for (const cur of band.items) {
      const prev = merged[merged.length - 1]
      if (
        prev
        && prev.page === cur.page
        && sharesPdfLineBand(prev.y, prev.height, cur.y, cur.height)
        && cur.x <= prev.x + prev.width + 0.018
      ) {
        const nextX = Math.min(prev.x, cur.x)
        const nextY = Math.min(prev.y, cur.y)
        const nextRight = Math.max(prev.x + prev.width, cur.x + cur.width)
        const nextBottom = Math.max(prev.y + prev.height, cur.y + cur.height)
        prev.x = round4(nextX)
        prev.y = round4(nextY)
        prev.width = round4(nextRight - nextX)
        prev.height = round4(nextBottom - nextY)
      } else {
        merged.push({ ...cur })
      }
      if (merged.length >= MAX_PDF_ANCHOR_RECTS) return merged
    }
  }
  return merged
}

/** True iff `anchor` belongs to `(path, deviceId)` and matches the loaded PDF's current content fingerprint. */
export function isPdfAnchorValidForFile(
  anchor: PdfAnnotationAnchor | undefined | null,
  path: string,
  deviceId: string | undefined,
  currentFingerprint: string | undefined | null,
): anchor is PdfAnnotationAnchor {
  if (!anchor || !currentFingerprint) return false
  if (anchor.path !== path) return false
  if (!matchesAnnotationDevice(anchor.deviceId, deviceId)) return false
  if (anchor.fileFingerprint !== currentFingerprint) return false
  return anchor.rects.length > 0
}

/**
 * True iff `id` is still referenced by `msg`'s review comments or quote refs
 * (e.g. a sent message currently being edited in rewind mode, so deleting the draft
 * item and then cancelling rewind preserves its PDF anchor for jump-flash & re-edit).
 */
export function isAnnotationIdReferencedByMessage(
  id: string,
  msg: { reviewComments?: readonly MessageReviewComment[]; quoteRefs?: readonly MessageQuoteRef[] } | null | undefined,
): boolean {
  if (!id || !msg) return false
  return Boolean(
    msg.reviewComments?.some((c) => c.id === id)
    || msg.quoteRefs?.some((q) => q.id === id),
  )
}

/**
 * Project ONLY current composer-staged (draft) review comments and quote refs onto a PDF page.
 * Already-sent annotations live solely on the sent chat message bubbles (and never persist on
 * the PDF canvas, so subsequent annotation rounds stay completely clean).
 */
export function buildStagedPdfMarks(input: {
  stagedComments: readonly MessageReviewComment[]
  stagedQuoteRefs: readonly MessageQuoteRef[]
  pdfAnchors: Readonly<Record<string, PdfAnnotationAnchor>>
  path: string
  deviceId: string | undefined
  currentFingerprint: string | undefined | null
}): PdfPageMark[] {
  const { stagedComments, stagedQuoteRefs, pdfAnchors, path, deviceId, currentFingerprint } = input
  if (!path || !currentFingerprint) return []
  const out: PdfPageMark[] = []

  for (const cm of stagedComments) {
    const anchor = pdfAnchors[cm.id]
    if (!isPdfAnchorValidForFile(anchor, path, deviceId, currentFingerprint)) continue
    out.push({
      id: cm.id,
      kind: 'comment',
      status: 'staged',
      page: anchor.page,
      rects: anchor.rects,
      count: 1,
      tooltip: cm.comment,
    })
  }

  for (const qt of stagedQuoteRefs) {
    const anchor = pdfAnchors[qt.id]
    if (!isPdfAnchorValidForFile(anchor, path, deviceId, currentFingerprint)) continue
    out.push({
      id: qt.id,
      kind: 'quote',
      status: 'staged',
      page: anchor.page,
      rects: anchor.rects,
      tooltip: qt.quote,
    })
  }

  return out
}

/**
 * Invalidate & prune all stored PDF anchors for `(path, deviceId)` whose fingerprint does not match
 * `currentFingerprint`. Returns the exact same record reference if nothing changed.
 */
export function pruneStalePdfAnchors(
  anchors: Readonly<Record<string, PdfAnnotationAnchor>>,
  path: string,
  deviceId: string | undefined,
  currentFingerprint: string,
): Readonly<Record<string, PdfAnnotationAnchor>> {
  if (!currentFingerprint) return anchors
  let changed = false
  const next: Record<string, PdfAnnotationAnchor> = {}
  for (const [id, anchor] of Object.entries(anchors)) {
    if (
      anchor.path === path
      && matchesAnnotationDevice(anchor.deviceId, deviceId)
      && anchor.fileFingerprint !== currentFingerprint
    ) {
      changed = true
      continue
    }
    next[id] = anchor
  }
  return changed ? next : anchors
}

/** Insert or replace a PDF anchor in a bounded FIFO map (capped at `MAX_SESSION_PDF_ANCHORS`). */
export function upsertPdfAnchor(
  anchors: Readonly<Record<string, PdfAnnotationAnchor>>,
  anchor: PdfAnnotationAnchor,
): Record<string, PdfAnnotationAnchor> {
  const id = anchor.id.trim()
  const path = anchor.path.trim()
  const fp = anchor.fileFingerprint.trim()
  const rects = mergePdfLineRects(anchor.rects)
  if (rects.length === 0 || !isSafeRecordKey(id) || !fp || !path) {
    return { ...anchors }
  }
  const next: Record<string, PdfAnnotationAnchor> = Object.assign(Object.create(null), anchors)
  delete next[id]
  next[id] = {
    ...anchor,
    id,
    path: path.slice(0, 1_000),
    fileFingerprint: fp.slice(0, 256),
    ...(anchor.deviceId ? { deviceId: anchor.deviceId.slice(0, 128) } : {}),
    page: Math.max(1, Math.floor(anchor.page || rects[0]!.page)),
    rects,
  }
  const keys = Object.keys(next)
  if (keys.length > MAX_SESSION_PDF_ANCHORS) {
    const excess = keys.length - MAX_SESSION_PDF_ANCHORS
    for (let i = 0; i < excess; i++) {
      delete next[keys[i]!]
    }
  }
  return next
}

function storageKey(sessionId: string): string {
  return `aa.rc.pdfAnchors.v1.${sessionId}`
}

export function loadSessionPdfAnchors(sessionId: string): Record<string, PdfAnnotationAnchor> {
  if (!sessionId || typeof sessionStorage === 'undefined') return {}
  try {
    const raw = sessionStorage.getItem(storageKey(sessionId))
    if (!raw || raw.length > 512_000) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, PdfAnnotationAnchor> = Object.create(null)
    let count = 0
    for (const [id, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isSafeRecordKey(id)) continue
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue
      const item = v as Partial<PdfAnnotationAnchor>
      if (
        typeof item.id !== 'string'
        || item.id !== id
        || typeof item.path !== 'string'
        || !item.path.trim()
        || typeof item.fileFingerprint !== 'string'
        || !item.fileFingerprint.trim()
        || (item.kind !== 'comment' && item.kind !== 'quote')
        || !Array.isArray(item.rects)
      ) continue
      const rects = mergePdfLineRects((item.rects as PdfNormalizedRect[]).slice(0, 256))
      if (rects.length === 0) continue
      out[id] = {
        id,
        kind: item.kind,
        path: item.path.slice(0, 1_000),
        ...(typeof item.deviceId === 'string' && item.deviceId.trim() ? { deviceId: item.deviceId.trim().slice(0, 128) } : {}),
        fileFingerprint: item.fileFingerprint.slice(0, 256),
        page: typeof item.page === 'number' && Number.isInteger(item.page) && item.page >= 1 ? item.page : rects[0]!.page,
        rects,
      }
      count += 1
      if (count >= MAX_SESSION_PDF_ANCHORS) break
    }
    return out
  } catch {
    return {}
  }
}

export function saveSessionPdfAnchors(
  sessionId: string,
  anchors: Readonly<Record<string, PdfAnnotationAnchor>>,
): void {
  if (!sessionId || typeof sessionStorage === 'undefined') return
  try {
    const keys = Object.keys(anchors)
    if (keys.length === 0) {
      sessionStorage.removeItem(storageKey(sessionId))
      return
    }
    sessionStorage.setItem(storageKey(sessionId), JSON.stringify(anchors))
  } catch {
    // Ignore quota / privacy-mode storage errors
  }
}
