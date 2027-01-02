/**
 * Right-Sidebar Selection Pill (`评论 C | 引用 ⌘L`), Block/Line Hover `+` Button,
 * Persistent Selection Highlight Overlay, Draft Staged Anchor Indicators, and
 * Floating Inline Comment Composer Card (1:1 fidelity with Reference Screenshots 1 & 2).
 *
 * Designed as a non-invasive wrapper around `RichFilePreview` (Markdown, Code, Text, PDF)
 * and `ChangesTab` (Diff): renders selection persistence rects and current composer-draft
 * anchor indicators in an absolute overlay layer inside the container so it NEVER mutates
 * child React/CodeBlock/MarkdownText DOM. Sent annotations live exclusively in chat bubbles
 * and are cleared from the file preview canvas upon send so the next round stays clean.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { MessageSquare } from 'lucide-react'
import { Mic, Plus } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { adaptShortcutText } from '../../lib/platform'
import { usePrefs } from '../../kernel/prefs'
import { createImeGuard, isImeEvent } from '../../ui/ime'
import { cx } from '../../ui'
import type { MessageReviewComment } from '../../lib/api/protocol'
import { startVoiceSession, voiceFailureKey, type VoiceSessionController } from '../chat/voiceInput'
import { useReviewAnnotationContext } from '../chat/reviewAnnotationContext'
import { annotationFileName, findQuoteSpanInTextSegments, resolveMarkdownSourceLines } from '../chat/reviewComments'
import { mergePdfLineRects, type PdfNormalizedRect } from '../chat/pdfAnnotationAnchors'
import '../chat/review-annotations.css'

interface SelectionDraft {
  path: string
  fileName: string
  deviceId?: string
  lineStart?: number
  lineEnd?: number
  page?: number
  quote: string
  pdfRects?: PdfNormalizedRect[]
  pdfFingerprint?: string
}

interface OverlayRect {
  left: number
  top: number
  width: number
  height: number
}

interface StagedOverlayRect extends OverlayRect {
  commentId: string
}

interface StagedAnchorMarker {
  key: string
  top: number
  rects: StagedOverlayRect[]
  comments: MessageReviewComment[]
  tooltip: string
}

interface ActiveCommentCardState {
  anchorCommentId: string
  mode: 'view' | 'edit'
  editingCommentId: string | null
  pos: { left: number; top: number; width: number }
}

interface HoveredBlockTarget {
  el: HTMLElement
  top: number
  right: number
  /** Explicit horizontal offset used when `host` overflows its scroll viewport horizontally (wide code/diff). */
  left?: number
  path: string
  lineStart?: number
  lineEnd?: number
  page?: number
  quote: string
}

const HOVERABLE_MD_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, tr'
const CODE_LINE_SELECTOR = '.line, [data-line], pre code > span'
const DIFF_LINE_SELECTOR = '.dsh-diff-line, .cx-dl, [data-diff-line], tr[data-line-number], [data-diff] > div:last-child > div'

function matchesDevice(a?: string, b?: string): boolean {
  return !a || !b || a === b
}

function clampToViewport(left: number, top: number, width: number, height: number): { left: number; top: number } {
  const pad = 12
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  return {
    left: Math.max(pad, Math.min(left, vw - width - pad)),
    top: Math.max(48, Math.min(top, vh - height - pad)),
  }
}

function isRealDiffRow(el: HTMLElement): boolean {
  if (el.querySelector('button')) return false
  return (el.textContent ?? '').trim().length > 0
}

function getLineNumberFromDiffElement(el: HTMLElement | null): number | undefined {
  if (!el) return undefined
  const attr = el.getAttribute('data-line') || el.getAttribute('data-line-number')
  if (attr) {
    const n = Number(attr)
    if (Number.isInteger(n) && n >= 1) return n
  }
  // DiffBlock renders gutter spans (old line, new line) before the code cell; prefer the last numeric gutter cell.
  let found: number | undefined
  const children = el.children
  const limit = Math.min(children.length, 3)
  for (let i = 0; i < limit; i++) {
    const txt = (children[i]?.textContent ?? '').trim()
    if (/^\d{1,7}$/.test(txt)) {
      const n = Number(txt)
      if (Number.isInteger(n) && n >= 1) found = n
    }
  }
  return found
}

function getLineNumberFromCodeElement(container: HTMLElement, node: HTMLElement | null, isDiff: boolean): number | undefined {
  if (!node) return undefined
  if (isDiff) {
    const diffRow = node.closest<HTMLElement>(DIFF_LINE_SELECTOR)
    if (diffRow && container.contains(diffRow) && isRealDiffRow(diffRow)) {
      return getLineNumberFromDiffElement(diffRow)
    }
  }
  const lineEl = node.closest<HTMLElement>(CODE_LINE_SELECTOR)
  if (!lineEl || !container.contains(lineEl)) return undefined
  const attr = lineEl.getAttribute('data-line') || lineEl.getAttribute('data-line-number')
  if (attr) {
    const n = Number(attr)
    if (Number.isInteger(n) && n >= 1) return n
  }
  const codeRoot = lineEl.closest('code, pre') ?? container
  const siblings = codeRoot.querySelectorAll<HTMLElement>(CODE_LINE_SELECTOR)
  for (let i = 0; i < siblings.length; i++) {
    if (siblings[i] === lineEl) return i + 1
  }
  return undefined
}

function getPdfPageFromElement(container: HTMLElement, node: HTMLElement | null): number | undefined {
  if (!node) return undefined
  const pageEl = node.closest<HTMLElement>('[data-page-number], [data-pdf-page]')
  if (!pageEl || !container.contains(pageEl)) return undefined
  const raw = pageEl.getAttribute('data-page-number') || pageEl.getAttribute('data-pdf-page')
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 ? n : undefined
}

function getDiffPathFromElement(container: HTMLElement, node: HTMLElement | null, fallbackPath: string): string {
  if (!node) return fallbackPath
  const row = node.closest<HTMLElement>('[data-diff-path], [data-path]')
  if (row && (container.contains(row) || row.contains(container))) {
    const p = row.getAttribute('data-diff-path') || row.getAttribute('data-path')
    if (p && p.trim()) return p.trim()
  }
  return fallbackPath
}

/**
 * For a tight Markdown `<li>` wrapping a nested `<ul>`/`<ol>`, return only its direct
 * own text (excluding nested sub-lists) so quotes and source-line lookups stay exact.
 */
function getOwnBlockText(el: HTMLElement): string {
  if (el.tagName !== 'LI') return (el.textContent ?? '').trim()
  const parts: string[] = []
  for (let i = 0; i < el.childNodes.length; i++) {
    const child = el.childNodes[i]!
    if (child.nodeType === 1) {
      const tag = (child as HTMLElement).tagName
      if (tag === 'UL' || tag === 'OL') break
    }
    const text = child.textContent ?? ''
    if (text) parts.push(text)
  }
  return parts.join('').trim()
}

/**
 * For a tight Markdown `<li>` wrapping a nested `<ul>`/`<ol>`, clamp the bounding rect
 * to stop above the nested sub-list so staged highlights and `+` quick-comments hug
 * only the exact bullet line instead of highlighting its entire subtree.
 */
function getOwnBlockRect(el: HTMLElement): DOMRect {
  const full = el.getBoundingClientRect()
  if (el.tagName !== 'LI') return full
  const nestedList = el.querySelector<HTMLElement>(':scope > ul, :scope > ol')
  if (!nestedList) return full
  const nestedRect = nestedList.getBoundingClientRect()
  if (nestedRect.top > full.top + 8) {
    const height = Math.max(18, nestedRect.top - full.top - 4)
    return new DOMRect(full.left, full.top, full.width, height)
  }
  return full
}

function computeRelativeRects(container: HTMLElement, clientRects: ArrayLike<DOMRect>): OverlayRect[] {
  const hostRect = container.getBoundingClientRect()
  const scrollLeft = container.scrollLeft
  const scrollTop = container.scrollTop
  const out: OverlayRect[] = []
  for (let i = 0; i < clientRects.length; i++) {
    const r = clientRects[i]!
    if (r.width < 1 || r.height < 1) continue
    out.push({
      left: r.left - hostRect.left + scrollLeft,
      top: r.top - hostRect.top + scrollTop,
      width: r.width,
      height: r.height,
    })
  }
  return out
}

/**
 * Locate exact inline character rects for `quote` inside `blockEl` without mutating React DOM.
 * Supports quotes spanning inline `<strong>`, `<code>`, `<em>`, and `<a>` nodes while skipping
 * nested `<ul>`/`<ol>` sub-lists inside tight `<li>` blocks.
 */
function findExactTextRangeRectsInBlock(
  host: HTMLElement,
  blockEl: HTMLElement,
  quote: string,
): OverlayRect[] {
  if (!quote.trim()) return []
  const textNodes: Text[] = []
  const walk = (node: Node) => {
    for (let i = 0; i < node.childNodes.length; i++) {
      const child = node.childNodes[i]!
      if (child.nodeType === 3) {
        if ((child.nodeValue ?? '').length > 0) textNodes.push(child as Text)
      } else if (child.nodeType === 1) {
        const tag = (child as HTMLElement).tagName
        if (blockEl.tagName === 'LI' && (tag === 'UL' || tag === 'OL')) continue
        walk(child)
      }
    }
  }
  walk(blockEl)
  if (textNodes.length === 0) return []

  const span = findQuoteSpanInTextSegments(
    textNodes.map((n) => n.nodeValue ?? ''),
    quote,
  )
  if (!span) return []
  const startNode = textNodes[span.startSegment]
  const endNode = textNodes[span.endSegment]
  if (!startNode || !endNode) return []

  try {
    const range = document.createRange()
    range.setStart(startNode, span.startOffset)
    range.setEnd(endNode, span.endOffset)
    const clientRects = range.getClientRects()
    if (clientRects.length > 0) {
      return computeRelativeRects(host, clientRects)
    }
  } catch {
    /* ignore Range errors */
  }
  return []
}

function findBlockByVerticalBand(
  host: HTMLElement,
  clientY: number,
  opts: { isMarkdownPreview: boolean; isDiff: boolean },
  padY: number,
): HTMLElement | null {
  const selector = opts.isMarkdownPreview
    ? HOVERABLE_MD_SELECTOR
    : opts.isDiff
      ? DIFF_LINE_SELECTOR
      : CODE_LINE_SELECTOR
  const candidates = host.querySelectorAll<HTMLElement>(selector)
  let bestEl: HTMLElement | null = null
  let bestDist = Infinity
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i]!
    if (opts.isDiff && !isRealDiffRow(cand)) continue
    if (opts.isMarkdownPreview && getOwnBlockText(cand).length === 0) continue
    const r = getOwnBlockRect(cand)
    if (r.height < 1) continue
    if (clientY >= r.top - padY && clientY <= r.bottom + padY) {
      const dist = Math.abs(clientY - (r.top + r.height / 2))
      const isMoreSpecific = bestEl !== null && bestEl.contains(cand)
      if (isMoreSpecific || (!bestEl || (!cand.contains(bestEl) && dist < bestDist))) {
        bestEl = cand
        bestDist = dist
      }
    }
  }
  return bestEl
}

/**
 * When gliding right out of a `<p>` inside a `<blockquote>` or loose `<li>`, the pointer crosses
 * the parent container's padding before reaching `.orca-fe-md`'s right gutter. Resolve the child block
 * owning `clientY` so `+` stays anchored to that paragraph instead of jumping to the outer wrapper.
 */
function resolveMarkdownHoverBlock(
  host: HTMLElement,
  target: HTMLElement,
  clientY: number,
): HTMLElement | null {
  const candidate = target.closest<HTMLElement>(HOVERABLE_MD_SELECTOR)
  if (!candidate || !host.contains(candidate)) return null
  if (candidate.tagName === 'BLOCKQUOTE' || candidate.tagName === 'LI') {
    const children = candidate.querySelectorAll<HTMLElement>(HOVERABLE_MD_SELECTOR)
    let bestChild: HTMLElement | null = null
    let bestDist = Infinity
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!
      if (getOwnBlockText(child).length === 0) continue
      const r = getOwnBlockRect(child)
      if (r.height < 1) continue
      if (clientY >= r.top - 4 && clientY <= r.bottom + 4) {
        const dist = Math.abs(clientY - (r.top + r.height / 2))
        const isMoreSpecific = bestChild !== null && bestChild.contains(child)
        if (isMoreSpecific || (!bestChild || (!child.contains(bestChild) && dist < bestDist))) {
          bestChild = child
          bestDist = dist
        }
      }
    }
    if (bestChild) return bestChild
  }
  return getOwnBlockText(candidate).length > 0 ? candidate : null
}

function getScrollContainer(host: HTMLElement, isPdf: boolean): HTMLElement {
  if (isPdf) {
    const pdfScroller = host.querySelector<HTMLElement>('.orca-pdf-scroller')
    if (pdfScroller) return pdfScroller
  }
  return host.closest<HTMLElement>('.orca-fe-preview-body, .orca-sc-scroll') ?? host
}

function findMatchingBlockElement(
  host: HTMLElement,
  item: { lineStart?: number; quote?: string; page?: number },
  opts: { isMarkdownPreview: boolean; isDiff: boolean },
): HTMLElement | null {
  if (item.page !== undefined) {
    const pg = host.querySelector<HTMLElement>(`[data-page-number="${item.page}"], [data-pdf-page="${item.page}"]`)
    if (pg) return pg
  }
  if (!opts.isMarkdownPreview && item.lineStart !== undefined) {
    if (opts.isDiff) {
      const diffRows = host.querySelectorAll<HTMLElement>(DIFF_LINE_SELECTOR)
      for (let i = 0; i < diffRows.length; i++) {
        const row = diffRows[i]!
        if (!isRealDiffRow(row)) continue
        if (getLineNumberFromDiffElement(row) === item.lineStart) return row
      }
    } else {
      const rows = host.querySelectorAll<HTMLElement>(CODE_LINE_SELECTOR)
      const byIndex = rows[item.lineStart - 1]
      if (byIndex) return byIndex
      const byAttr = host.querySelector<HTMLElement>(`[data-line="${item.lineStart}"]`)
      if (byAttr) return byAttr
    }
  }
  if (item.quote) {
    const probe = item.quote.replace(/\s+/g, ' ').trim().slice(0, 36)
    if (probe.length >= 2) {
      const selector = opts.isMarkdownPreview
        ? HOVERABLE_MD_SELECTOR
        : opts.isDiff
          ? DIFF_LINE_SELECTOR
          : `${CODE_LINE_SELECTOR}, ${HOVERABLE_MD_SELECTOR}`
      const cands = host.querySelectorAll<HTMLElement>(selector)
      const matched: HTMLElement[] = []
      for (let i = 0; i < cands.length; i++) {
        const cand = cands[i]!
        if (opts.isDiff && !isRealDiffRow(cand)) continue
        const txt = getOwnBlockText(cand).replace(/\s+/g, ' ')
        if (txt.includes(probe)) matched.push(cand)
      }
      const innermost = matched.find((cand) => !matched.some((other) => other !== cand && cand.contains(other)))
      if (innermost) return innermost
      if (matched[0]) return matched[0]
    }
  }
  return null
}

function extractPdfNormalizedRects(host: HTMLElement, range: Range): PdfNormalizedRect[] {
  const pageEls = host.querySelectorAll<HTMLElement>('.page[data-page-number]')
  if (pageEls.length === 0) return []
  const pages: Array<{ page: number; rect: DOMRect }> = []
  for (let i = 0; i < pageEls.length; i++) {
    const el = pageEls[i]!
    const page = Number(el.getAttribute('data-page-number'))
    if (!Number.isInteger(page) || page < 1) continue
    const rect = el.getBoundingClientRect()
    if (rect.width < 10 || rect.height < 10) continue
    pages.push({ page, rect })
  }
  if (pages.length === 0) return []

  const clientRects = range.getClientRects()
  const raw: PdfNormalizedRect[] = []
  for (let i = 0; i < clientRects.length; i++) {
    const r = clientRects[i]!
    if (r.width < 1 || r.height < 1) continue
    const cx = r.left + r.width / 2
    const cy = r.top + r.height / 2
    const owner = pages.find(
      (p) => cy >= p.rect.top - 2 && cy <= p.rect.bottom + 2 && cx >= p.rect.left - 8 && cx <= p.rect.right + 8,
    )
    if (!owner) continue
    const normX = (r.left - owner.rect.left) / owner.rect.width
    const normY = (r.top - owner.rect.top) / owner.rect.height
    const normW = r.width / owner.rect.width
    const normH = r.height / owner.rect.height
    // Ignore PDF.js full-page sentinel/wrapper rects (e.g. `.textLayer.selecting .endOfContent`)
    if (normH > 0.35 && normW > 0.5) continue
    raw.push({
      page: owner.page,
      x: normX,
      y: normY,
      width: normW,
      height: normH,
    })
  }
  return mergePdfLineRects(raw)
}

export function InspectorAnnotationOverlay({
  path,
  rawText,
  viewerKind,
  viewMode,
  deviceId,
  disabled = false,
  className,
  onPendingPdfRectsChange,
  children,
}: {
  /** Active file path (or diff file path when wrapping ChangesTab). */
  path: string
  /** Raw source text of the active file (used for accurate Markdown source-line resolution). */
  rawText?: string
  /** Viewer kind (`markdown`, `code`, `text`, `pdf`, `diff`, etc.). */
  viewerKind?: string
  viewMode?: 'preview' | 'source'
  deviceId?: string
  disabled?: boolean
  className?: string
  /** Callback syncing live pending PDF selection rects into `PdfViewer`'s native per-page overlay. */
  onPendingPdfRectsChange?: (rects: readonly PdfNormalizedRect[]) => void
  children: ReactNode
}) {
  const t = useT()
  const { toast, lang } = useStore()
  const { voiceInput } = usePrefs()
  const ctx = useReviewAnnotationContext()

  const hostRef = useRef<HTMLDivElement>(null)
  const pillRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const commentCardRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const editTextareaRef = useRef<HTMLTextAreaElement>(null)
  const imeRef = useRef(createImeGuard())
  const editImeRef = useRef(createImeGuard())
  const voiceCtrlRef = useRef<VoiceSessionController | null>(null)
  const overlayOpenedAtRef = useRef(0)
  const commentCardOpenedAtRef = useRef(0)
  const pendingAnchorRectRef = useRef<DOMRect | null>(null)
  const pointerDownInHostRef = useRef(false)
  const mouseUpTimerRef = useRef<number | undefined>(undefined)
  const focusTimerRef = useRef<number | undefined>(undefined)
  const editFocusTimerRef = useRef<number | undefined>(undefined)
  const hoverClearTimerRef = useRef<number | undefined>(undefined)
  const hoverTargetRef = useRef<HoveredBlockTarget | null>(null)

  const [pendingSel, setPendingSel] = useState<SelectionDraft | null>(null)
  const [pillPos, setPillPos] = useState<{ left: number; top: number } | null>(null)
  const [cardPos, setCardPos] = useState<{ left: number; top: number } | null>(null)
  const [pendingRects, setPendingRects] = useState<OverlayRect[]>([])
  const [commentText, setCommentText] = useState('')
  const [voiceTarget, setVoiceTarget] = useState<'new' | 'edit' | null>(null)
  const [hoverTarget, setHoverTarget] = useState<HoveredBlockTarget | null>(null)
  const [stagedMarkerState, setStagedMarkerState] = useState<{ scope: string; markers: StagedAnchorMarker[] }>({ scope: '', markers: [] })
  const [activeCommentCard, setActiveCommentCard] = useState<ActiveCommentCardState | null>(null)
  const [editCommentText, setEditCommentText] = useState('')
  hoverTargetRef.current = hoverTarget

  const voiceActive = voiceTarget === 'new'
  const editVoiceActive = voiceTarget === 'edit'

  const isMarkdownPreview = viewerKind === 'markdown' && viewMode !== 'source'
  const isPdf = viewerKind === 'pdf'
  const isDiff = viewerKind === 'diff'
  const isReadOnly = Boolean(ctx?.readOnly)
  const pdfFingerprintKey = `${deviceId ?? ''}\0${path}`
  const activePdfFingerprint = isPdf ? ctx?.pdfFingerprints[pdfFingerprintKey] : undefined
  const onPendingPdfRectsChangeRef = useRef(onPendingPdfRectsChange)
  onPendingPdfRectsChangeRef.current = onPendingPdfRectsChange

  const markerScope = `${ctx?.sessionId ?? ''}\0${deviceId ?? ''}\0${path}\0${viewMode ?? ''}`
  const stagedForFile = useMemo(
    () => (ctx ? ctx.stagedComments.filter((c) => c.path === path && matchesDevice(c.deviceId, deviceId)) : []),
    [ctx, path, deviceId],
  )
  const stagedById = useMemo(
    () => new Map(stagedForFile.map((c) => [c.id, c])),
    [stagedForFile],
  )
  const stagedMarkers = useMemo<StagedAnchorMarker[]>(() => {
    if (stagedForFile.length === 0 || stagedMarkerState.scope !== markerScope) return []
    const out: StagedAnchorMarker[] = []
    for (const m of stagedMarkerState.markers) {
      const liveComments: MessageReviewComment[] = []
      for (const c of m.comments) {
        const live = stagedById.get(c.id)
        if (live) liveComments.push(live)
      }
      if (liveComments.length === 0) continue
      const allSameComments =
        liveComments.length === m.comments.length
        && liveComments.every((c, i) => c === m.comments[i])
      if (allSameComments) {
        out.push(m)
        continue
      }
      const liveRects = m.rects.filter((r) => stagedById.has(r.commentId))
      out.push({
        ...m,
        comments: liveComments,
        rects: liveRects,
        tooltip: liveComments.map((c) => c.comment).join(' / '),
      })
    }
    return out
  }, [stagedForFile.length, stagedMarkerState, markerScope, stagedById])

  // Compute non-invasive highlight markers ONLY for current composer-staged (draft) comments on the active file
  useEffect(() => {
    if (disabled || isPdf || stagedForFile.length === 0) {
      setStagedMarkerState((prev) => (prev.markers.length === 0 && prev.scope === markerScope ? prev : { scope: markerScope, markers: [] }))
      return
    }
    let mutationTimer: number | undefined
    const compute = () => {
      const host = hostRef.current
      if (!host) return
      const hostRect = host.getBoundingClientRect()
      const opts = { isMarkdownPreview, isDiff }

      const stagedByEl = new Map<HTMLElement, { comments: MessageReviewComment[]; rects: StagedOverlayRect[] }>()
      for (const cm of stagedForFile) {
        const el = findMatchingBlockElement(host, cm, opts)
        if (!el) continue
        const exactRects = findExactTextRangeRectsInBlock(host, el, cm.quote)
        const baseRects = exactRects.length > 0 ? exactRects : computeRelativeRects(host, [getOwnBlockRect(el)])
        const cmRects: StagedOverlayRect[] = baseRects.map((r) => ({ ...r, commentId: cm.id }))
        const prev = stagedByEl.get(el)
        if (prev) {
          prev.comments.push(cm)
          prev.rects.push(...cmRects)
        } else {
          stagedByEl.set(el, { comments: [cm], rects: [...cmRects] })
        }
      }

      const nextStaged: StagedAnchorMarker[] = []
      let sIdx = 0
      for (const [el, info] of stagedByEl.entries()) {
        const r = getOwnBlockRect(el)
        if (r.height < 1) continue
        const firstRect = info.rects[0]
        const blockTop = r.top - hostRect.top + host.scrollTop
        const anchorTop = firstRect
          ? Math.max(0, firstRect.top + Math.min(0, (firstRect.height - 28) / 2))
          : Math.max(0, blockTop - 2)
        nextStaged.push({
          key: `sm_${info.comments[0]?.id ?? sIdx++}`,
          top: anchorTop,
          rects: info.rects,
          comments: info.comments,
          tooltip: info.comments.map((c) => c.comment).join(' / '),
        })
      }
      setStagedMarkerState({ scope: markerScope, markers: nextStaged })
    }

    const scheduleCompute = () => {
      if (mutationTimer !== undefined) window.clearTimeout(mutationTimer)
      mutationTimer = window.setTimeout(compute, 70)
    }

    const initTimer = window.setTimeout(compute, 60)
    const ro = typeof ResizeObserver !== 'undefined' && hostRef.current ? new ResizeObserver(scheduleCompute) : null
    if (ro && hostRef.current) ro.observe(hostRef.current)
    // Watch for async Shiki code highlighting replacing <pre> DOM without changing box height
    const mo = typeof MutationObserver !== 'undefined' && hostRef.current
      ? new MutationObserver(scheduleCompute)
      : null
    if (mo && hostRef.current) {
      mo.observe(hostRef.current, { childList: true, subtree: true })
    }
    return () => {
      window.clearTimeout(initTimer)
      if (mutationTimer !== undefined) window.clearTimeout(mutationTimer)
      ro?.disconnect()
      mo?.disconnect()
    }
  }, [disabled, isPdf, isMarkdownPreview, isDiff, stagedForFile, markerScope, rawText, viewMode])

  const stopVoice = useCallback(() => {
    if (voiceCtrlRef.current) {
      voiceCtrlRef.current.cancel()
      voiceCtrlRef.current = null
    }
    setVoiceTarget(null)
  }, [])

  const cancelHoverClear = useCallback(() => {
    if (hoverClearTimerRef.current !== undefined) {
      window.clearTimeout(hoverClearTimerRef.current)
      hoverClearTimerRef.current = undefined
    }
  }, [])

  const scheduleHoverClear = useCallback((delayMs = 150) => {
    if (hoverClearTimerRef.current !== undefined) window.clearTimeout(hoverClearTimerRef.current)
    hoverClearTimerRef.current = window.setTimeout(() => {
      hoverClearTimerRef.current = undefined
      setHoverTarget(null)
    }, delayMs)
  }, [])

  const clearOverlayTimers = useCallback(() => {
    cancelHoverClear()
    if (mouseUpTimerRef.current !== undefined) {
      window.clearTimeout(mouseUpTimerRef.current)
      mouseUpTimerRef.current = undefined
    }
    if (focusTimerRef.current !== undefined) {
      window.clearTimeout(focusTimerRef.current)
      focusTimerRef.current = undefined
    }
    if (editFocusTimerRef.current !== undefined) {
      window.clearTimeout(editFocusTimerRef.current)
      editFocusTimerRef.current = undefined
    }
  }, [cancelHoverClear])

  const closeCommentCard = useCallback(() => {
    if (editFocusTimerRef.current !== undefined) {
      window.clearTimeout(editFocusTimerRef.current)
      editFocusTimerRef.current = undefined
    }
    stopVoice()
    setActiveCommentCard(null)
    setEditCommentText('')
  }, [stopVoice])

  const closeAll = useCallback(() => {
    clearOverlayTimers()
    stopVoice()
    pendingAnchorRectRef.current = null
    setPillPos(null)
    setCardPos(null)
    setPendingSel(null)
    setPendingRects([])
    setCommentText('')
    setActiveCommentCard(null)
    setEditCommentText('')
    setHoverTarget(null)
    onPendingPdfRectsChangeRef.current?.([])
  }, [clearOverlayTimers, stopVoice])

  // Clear overlays when switching file, device, view mode, or session
  useEffect(() => {
    closeAll()
    setHoverTarget(null)
  }, [path, deviceId, viewMode, ctx?.sessionId, closeAll])

  // Dismiss any open overlays / pending PDF selection rects if viewer becomes disabled or session becomes read-only
  useEffect(() => {
    if (disabled || isReadOnly) {
      closeAll()
    }
  }, [disabled, isReadOnly, closeAll])

  // File-update invalidation: if the active PDF's content fingerprint changes, dismiss any stale open selection/card immediately
  const prevPdfFpRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!isPdf) {
      prevPdfFpRef.current = undefined
      return
    }
    if (prevPdfFpRef.current && activePdfFingerprint && prevPdfFpRef.current !== activePdfFingerprint) {
      closeAll()
    }
    prevPdfFpRef.current = activePdfFingerprint
  }, [isPdf, activePdfFingerprint, closeAll])

  // Cleanup voice & timers on unmount
  useEffect(() => () => {
    clearOverlayTimers()
    stopVoice()
    onPendingPdfRectsChangeRef.current?.([])
  }, [clearOverlayTimers, stopVoice])

  // Handle jump-and-flash signal from Composer Popover, Quote Chip, or Sent Comments Modal
  // Uses bounded retry so async file-load / Shiki highlighting never silently drops the jump.
  // For PDFs, `PdfViewer` natively owns page/rect scrolling and visible above-canvas flash via `revealTarget`.
  const lastFlashSeqRef = useRef(0)
  const consumeJumpFlashRef = useRef(ctx?.consumeJumpFlash)
  consumeJumpFlashRef.current = ctx?.consumeJumpFlash
  useEffect(() => {
    const jf = ctx?.jumpFlash
    if (isPdf || !jf || jf.seq <= lastFlashSeqRef.current) return
    if (jf.path !== path || !matchesDevice(jf.deviceId, deviceId)) return

    let retryTimer: number | undefined
    let flashClearTimer: number | undefined
    let flashedEl: HTMLElement | null = null
    let attempts = 0
    const MAX_ATTEMPTS = 8

    const tryJump = () => {
      const host = hostRef.current
      if (!host) return
      const targetEl = findMatchingBlockElement(
        host,
        { lineStart: jf.line, quote: jf.quote, page: jf.page },
        { isMarkdownPreview, isDiff },
      )
      if (targetEl) {
        lastFlashSeqRef.current = jf.seq
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
        targetEl.classList.remove('aa-rc-jump-flash')
        void targetEl.offsetWidth
        targetEl.classList.add('aa-rc-jump-flash')
        flashedEl = targetEl
        flashClearTimer = window.setTimeout(() => {
          flashedEl?.classList.remove('aa-rc-jump-flash')
          flashedEl = null
          consumeJumpFlashRef.current?.(jf.seq)
        }, 1550)
        return
      }
      attempts += 1
      if (attempts < MAX_ATTEMPTS) {
        retryTimer = window.setTimeout(tryJump, 100)
      } else {
        lastFlashSeqRef.current = jf.seq
        consumeJumpFlashRef.current?.(jf.seq)
      }
    }

    retryTimer = window.setTimeout(tryJump, 80)
    return () => {
      if (retryTimer !== undefined) window.clearTimeout(retryTimer)
      if (flashClearTimer !== undefined) window.clearTimeout(flashClearTimer)
      if (flashedEl) {
        flashedEl.classList.remove('aa-rc-jump-flash')
        flashedEl = null
        consumeJumpFlashRef.current?.(jf.seq)
      }
    }
  }, [ctx?.jumpFlash, path, deviceId, rawText, isMarkdownPreview, isDiff])

  const resolveLocationForRange = useCallback((
    startEl: HTMLElement | null,
    endEl: HTMLElement | null,
    quote: string,
  ): { path: string; lineStart?: number; lineEnd?: number; page?: number } => {
    const host = hostRef.current
    const resolvedPath = host && isDiff ? getDiffPathFromElement(host, startEl, path) : path
    if (!host) return { path: resolvedPath }

    if (isPdf) {
      const page = getPdfPageFromElement(host, startEl)
      return { path: resolvedPath, ...(page !== undefined ? { page } : {}) }
    }

    if (!isMarkdownPreview) {
      const ls = getLineNumberFromCodeElement(host, startEl, isDiff)
      const le = getLineNumberFromCodeElement(host, endEl, isDiff)
      if (ls !== undefined) {
        const lineStart = le !== undefined && le < ls ? le : ls
        const lineEnd = le !== undefined && le !== ls ? Math.max(ls, le) : undefined
        return { path: resolvedPath, lineStart, ...(lineEnd !== undefined ? { lineEnd } : {}) }
      }
    }

    // Markdown Preview (or fallback when rawText is available): map rendered text back to 1-based source line!
    if (rawText) {
      const blockEl = startEl?.closest<HTMLElement>(HOVERABLE_MD_SELECTOR) ?? null
      const blockText = blockEl ? getOwnBlockText(blockEl) : undefined
      const hostRect = host.getBoundingClientRect()
      const elRect = blockEl ? getOwnBlockRect(blockEl) : startEl?.getBoundingClientRect()
      const scrollTotal = Math.max(1, host.scrollHeight)
      const preferredRatio = elRect
        ? Math.max(0, Math.min(1, (elRect.top - hostRect.top + host.scrollTop) / scrollTotal))
        : undefined
      const mapped = resolveMarkdownSourceLines(rawText, quote, blockText, preferredRatio)
      return { path: resolvedPath, ...mapped }
    }

    return { path: resolvedPath }
  }, [path, rawText, isMarkdownPreview, isPdf, isDiff])

  const readLiveHostSelection = useCallback((): {
    draftSel: SelectionDraft
    anchorRect: DOMRect
    pillAnchorRect: DOMRect
    relRects: OverlayRect[]
  } | null => {
    const host = hostRef.current
    const sel = typeof window !== 'undefined' ? window.getSelection() : null
    if (!host || !sel || sel.isCollapsed || sel.rangeCount === 0) return null
    const quote = sel.toString().trim()
    if (!quote) return null

    const range = sel.getRangeAt(0)
    const common = range.commonAncestorContainer
    const commonEl = common.nodeType === 1 ? (common as HTMLElement) : common.parentElement
    if (!commonEl || !host.contains(commonEl)) return null
    if (commonEl.closest('.orca-viewer-bar, .orca-pdf-find, .orca-pdf-mark-pill, .aa-rc-block-add-btn')) return null

    const startEl = range.startContainer.nodeType === 1
      ? (range.startContainer as HTMLElement)
      : range.startContainer.parentElement
    const endEl = range.endContainer.nodeType === 1
      ? (range.endContainer as HTMLElement)
      : range.endContainer.parentElement
    if (startEl?.closest('.orca-viewer-bar, .orca-pdf-find, .orca-pdf-mark-pill')) return null

    const loc = resolveLocationForRange(startEl, endEl, quote)
    const pdfRects = isPdf ? extractPdfNormalizedRects(host, range) : undefined
    const pdfFingerprint = isPdf
      ? (host.querySelector<HTMLElement>('[data-pdf-fingerprint]')?.getAttribute('data-pdf-fingerprint') || activePdfFingerprint || undefined)
      : undefined
    const resolvedPage = loc.page ?? pdfRects?.[0]?.page
    const clientRects = range.getClientRects()
    const boundingRect = range.getBoundingClientRect()
    const pillAnchorRect = clientRects.length > 0 ? clientRects[clientRects.length - 1]! : boundingRect
    if (boundingRect.width === 0 && boundingRect.height === 0) return null

    const draftSel: SelectionDraft = {
      path: loc.path,
      fileName: annotationFileName(loc.path),
      ...(deviceId ? { deviceId } : {}),
      ...(loc.lineStart !== undefined ? { lineStart: loc.lineStart } : {}),
      ...(loc.lineEnd !== undefined ? { lineEnd: loc.lineEnd } : {}),
      ...(resolvedPage !== undefined ? { page: resolvedPage } : {}),
      quote: quote.slice(0, 2_000),
      ...(pdfRects?.length ? { pdfRects } : {}),
      ...(pdfFingerprint ? { pdfFingerprint } : {}),
    }

    const relRects = isPdf ? [] : computeRelativeRects(host, clientRects.length > 0 ? clientRects : [boundingRect])
    return { draftSel, anchorRect: boundingRect, pillAnchorRect, relRects }
  }, [resolveLocationForRange, deviceId, isPdf, activePdfFingerprint])

  const openInlineCard = useCallback((sel: SelectionDraft, anchorRect: DOMRect, highlightRects: OverlayRect[]) => {
    setActiveCommentCard(null)
    setEditCommentText('')
    setPendingSel(sel)
    setPendingRects(highlightRects)
    onPendingPdfRectsChangeRef.current?.(sel.pdfRects ?? [])
    pendingAnchorRectRef.current = anchorRect
    setPillPos(null)
    setCommentText('')
    overlayOpenedAtRef.current = Date.now()

    const cardWidth = Math.min(416, window.innerWidth - 28)
    const cardHeight = 118
    const hostRect = hostRef.current?.getBoundingClientRect()
    const baseLeft = hostRect
      ? Math.max(hostRect.left + 12, Math.min(anchorRect.left - 6, hostRect.right - cardWidth - 12))
      : anchorRect.left
    let targetTop = anchorRect.bottom + 10
    if (targetTop + cardHeight > window.innerHeight - 16) {
      targetTop = anchorRect.top - cardHeight - 10
    }
    setCardPos(clampToViewport(baseLeft, targetTop, cardWidth, cardHeight))

    if (focusTimerRef.current !== undefined) window.clearTimeout(focusTimerRef.current)
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = undefined
      const ta = textareaRef.current
      if (ta) {
        ta.style.height = 'auto'
        ta.focus()
      }
    }, 20)
  }, [])

  const handleQuoteCommit = useCallback((sel: SelectionDraft) => {
    if (!ctx || isReadOnly) return
    ctx.addQuoteRef({
      path: sel.path,
      fileName: sel.fileName,
      ...(sel.lineStart !== undefined ? { lineStart: sel.lineStart } : {}),
      ...(sel.lineEnd !== undefined ? { lineEnd: sel.lineEnd } : {}),
      ...(sel.page !== undefined ? { page: sel.page } : {}),
      quote: sel.quote,
      ...(sel.deviceId ? { deviceId: sel.deviceId } : {}),
      ...(sel.pdfFingerprint && sel.pdfRects?.length
        ? { pdfAnchor: { fileFingerprint: sel.pdfFingerprint, rects: sel.pdfRects } }
        : {}),
    })
    closeAll()
    try { window.getSelection()?.removeAllRanges() } catch { /* ignore */ }
  }, [ctx, isReadOnly, closeAll])

  const handleCommentSubmit = useCallback(() => {
    const trimmed = commentText.trim()
    if (!trimmed || !pendingSel || !ctx || isReadOnly) return
    ctx.addReviewComment({
      path: pendingSel.path,
      fileName: pendingSel.fileName,
      ...(pendingSel.lineStart !== undefined ? { lineStart: pendingSel.lineStart } : {}),
      ...(pendingSel.lineEnd !== undefined ? { lineEnd: pendingSel.lineEnd } : {}),
      ...(pendingSel.page !== undefined ? { page: pendingSel.page } : {}),
      quote: pendingSel.quote,
      comment: trimmed,
      ...(pendingSel.deviceId ? { deviceId: pendingSel.deviceId } : {}),
      ...(pendingSel.pdfFingerprint && pendingSel.pdfRects?.length
        ? { pdfAnchor: { fileFingerprint: pendingSel.pdfFingerprint, rects: pendingSel.pdfRects } }
        : {}),
    })
    closeAll()
  }, [commentText, pendingSel, ctx, isReadOnly, closeAll])

  const processSelectionCapture = useCallback(() => {
    if (disabled || !ctx || isReadOnly) return
    const captured = readLiveHostSelection()
    if (!captured) {
      if (!cardPos) {
        setPillPos(null)
        setPendingSel(null)
        setPendingRects([])
        pendingAnchorRectRef.current = null
      }
      return
    }
    setPendingSel(captured.draftSel)
    setPendingRects(captured.relRects)
    pendingAnchorRectRef.current = captured.anchorRect
    setCardPos(null)
    overlayOpenedAtRef.current = Date.now()

    const pillWidth = 172
    const pillHeight = 38
    let top = captured.pillAnchorRect.bottom + 8
    if (top + pillHeight > window.innerHeight - 14) {
      top = captured.pillAnchorRect.top - pillHeight - 8
    }
    setPillPos(clampToViewport(captured.pillAnchorRect.right - pillWidth * 0.42, top, pillWidth, pillHeight))
  }, [disabled, ctx, isReadOnly, readLiveHostSelection, cardPos])

  const handleMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (disabled || !ctx || isReadOnly) return
    const target = e.target as HTMLElement | null
    if (target?.closest('.aa-rc-block-add-btn, .aa-rc-staged-bubble-btn, .orca-viewer-bar, .orca-pdf-find, .orca-pdf-mark-pill, button, input, textarea')) {
      pointerDownInHostRef.current = false
      return
    }
    pointerDownInHostRef.current = true
  }, [disabled, ctx, isReadOnly])

  // Global mouseup captures drag selections even when the pointer releases outside hostRef
  useEffect(() => {
    if (disabled || !ctx || isReadOnly) return
    const onWindowMouseUp = () => {
      if (!pointerDownInHostRef.current) return
      pointerDownInHostRef.current = false
      if (mouseUpTimerRef.current !== undefined) window.clearTimeout(mouseUpTimerRef.current)
      mouseUpTimerRef.current = window.setTimeout(() => {
        mouseUpTimerRef.current = undefined
        processSelectionCapture()
      }, 10)
    }
    window.addEventListener('mouseup', onWindowMouseUp)
    return () => window.removeEventListener('mouseup', onWindowMouseUp)
  }, [disabled, ctx, isReadOnly, processSelectionCapture])

  // Also handle programmatic or in-host mouseup (e.g. double-click word select)
  const handleMouseUp = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (disabled || !ctx || isReadOnly) return
    const target = e.target as HTMLElement | null
    if (target?.closest('.aa-rc-block-add-btn, .aa-rc-staged-bubble-btn, .orca-viewer-bar, .orca-pdf-find, .orca-pdf-mark-pill, button, input, textarea')) return
    pointerDownInHostRef.current = false
    if (mouseUpTimerRef.current !== undefined) window.clearTimeout(mouseUpTimerRef.current)
    mouseUpTimerRef.current = window.setTimeout(() => {
      mouseUpTimerRef.current = undefined
      processSelectionCapture()
    }, 10)
  }, [disabled, ctx, isReadOnly, processSelectionCapture])

  // Hover block/line `+` quick-comment button (Ref 2!) with continuous horizontal corridor
  // across the right gutter so moving from paragraph text to `+` never loses focus.
  const handleMouseMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (disabled || !ctx || isReadOnly || isPdf || cardPos || activeCommentCard) return
    const host = hostRef.current
    if (!host) return
    const target = e.target as HTMLElement | null
    if (target?.closest('.aa-rc-block-add-btn')) {
      cancelHoverClear()
      return
    }
    if (target?.closest('.aa-rc-staged-bubble-btn')) {
      cancelHoverClear()
      if (hoverTargetRef.current) setHoverTarget(null)
      return
    }

    const hostRect = host.getBoundingClientRect()
    let blockEl: HTMLElement | null = null
    if (target) {
      if (isMarkdownPreview) {
        blockEl = resolveMarkdownHoverBlock(host, target, e.clientY)
      } else if (isDiff) {
        const candidate = target.closest<HTMLElement>(DIFF_LINE_SELECTOR)
        if (candidate && host.contains(candidate) && isRealDiffRow(candidate)) {
          blockEl = candidate
        }
      } else {
        const candidate = target.closest<HTMLElement>(CODE_LINE_SELECTOR)
        if (candidate && host.contains(candidate)) blockEl = candidate
      }
    }

    if (!blockEl) {
      const bandOpts = { isMarkdownPreview, isDiff }
      // Check if another block's exact vertical band owns the cursor (switching vertically down the right gutter)
      const exactRowBlock = findBlockByVerticalBand(host, e.clientY, bandOpts, 0)

      // Keep the active hover target alive while cursor travels across right-gutter padding onto `+`
      // without letting it stick onto an adjacent paragraph whose row strictly contains `e.clientY`.
      const cur = hoverTargetRef.current
      if (cur && cur.el.isConnected && host.contains(cur.el)) {
        const curRect = getOwnBlockRect(cur.el)
        const btnClientTop = hostRect.top - host.scrollTop + cur.top
        const inVerticalCorridor =
          (e.clientY >= curRect.top - 6 && e.clientY <= curRect.bottom + 6)
          || (e.clientY >= btnClientTop - 6 && e.clientY <= btnClientTop + 28)
        const inHorizontalCorridor =
          e.clientX >= hostRect.left - 6
          && e.clientX <= Math.max(hostRect.right, curRect.right) + 16
        const switchingToDistinctRow = Boolean(
          exactRowBlock
          && exactRowBlock !== cur.el
          && !cur.el.contains(exactRowBlock)
          && !exactRowBlock.contains(cur.el),
        )
        if (inHorizontalCorridor && inVerticalCorridor && !switchingToDistinctRow) {
          cancelHoverClear()
          return
        }
      }

      blockEl = exactRowBlock ?? findBlockByVerticalBand(host, e.clientY, bandOpts, 6)
    }

    if (!blockEl) {
      if (hoverTargetRef.current) scheduleHoverClear(150)
      return
    }

    cancelHoverClear()
    const elRect = getOwnBlockRect(blockEl)
    const top = elRect.top - hostRect.top + host.scrollTop + Math.min(4, Math.max(0, (elRect.height - 22) / 2))
    const collidesStaged = stagedMarkers.some((m) => Math.abs(m.top - top) <= 34)
    const right = collidesStaged ? 44 : 8
    const scrollParent = getScrollContainer(host, false)
    const scrollRect = scrollParent.getBoundingClientRect()
    const left = hostRect.right > scrollRect.right + 2
      ? Math.max(8, Math.round(scrollRect.right - hostRect.left + host.scrollLeft - right - 22))
      : undefined

    const cur = hoverTargetRef.current
    if (cur?.el === blockEl && cur.left === left && cur.right === right && Math.abs(cur.top - top) < 1) return

    const quote = getOwnBlockText(blockEl)
    if (!quote) return

    const loc = resolveLocationForRange(blockEl, blockEl, quote)
    setHoverTarget({
      el: blockEl,
      top,
      right,
      ...(left !== undefined ? { left } : {}),
      path: loc.path,
      ...(loc.lineStart !== undefined ? { lineStart: loc.lineStart } : {}),
      ...(loc.lineEnd !== undefined ? { lineEnd: loc.lineEnd } : {}),
      ...(loc.page !== undefined ? { page: loc.page } : {}),
      quote: quote.slice(0, 2_000),
    })
  }, [disabled, ctx, isReadOnly, isPdf, cardPos, activeCommentCard, isMarkdownPreview, isDiff, stagedMarkers, cancelHoverClear, scheduleHoverClear, resolveLocationForRange])

  const handleMouseLeave = useCallback(() => {
    scheduleHoverClear(150)
  }, [scheduleHoverClear])

  // Always-on `⌘L`/`Ctrl+L` quote shortcut for any live selection inside hostRef (never hijacks inputs, editors, or selections elsewhere)
  useEffect(() => {
    if (disabled || !ctx || isReadOnly) return
    const isEditableTarget = (node: EventTarget | Node | null): boolean => {
      const el = node instanceof HTMLElement
        ? node
        : node instanceof Node
          ? node.parentElement
          : null
      if (!el) return false
      const tag = el.tagName.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable) return true
      return Boolean(el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"], .cm-editor, .monaco-editor, [aria-modal="true"]'))
    }
    const onGlobalQuoteKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'l') return
      if (isImeEvent(e) || imeRef.current.shouldIgnore(e)) return
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return
      // Prefer live DOM selection inside hostRef FIRST; if a live selection exists elsewhere
      // (e.g. inside an Agent reply body), never hijack it with a stale file pill.
      const live = readLiveHostSelection()
      if (live) {
        e.preventDefault()
        e.stopPropagation()
        handleQuoteCommit(live.draftSel)
        return
      }
      const domSel = typeof window !== 'undefined' ? window.getSelection() : null
      const hasExternalSelection = Boolean(domSel && !domSel.isCollapsed && domSel.toString().trim().length > 0)
      if (!hasExternalSelection && pillPos && pendingSel) {
        e.preventDefault()
        e.stopPropagation()
        handleQuoteCommit(pendingSel)
      }
    }
    document.addEventListener('keydown', onGlobalQuoteKey)
    return () => document.removeEventListener('keydown', onGlobalQuoteKey)
  }, [disabled, ctx, isReadOnly, pillPos, pendingSel, handleQuoteCommit, readLiveHostSelection])

  // Pill & Inline Card keyboard (`C`, `Esc`) and outside-click dismissal
  useEffect(() => {
    if (!pillPos && !cardPos) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (isImeEvent(e) || imeRef.current.shouldIgnore(e)) return
        e.preventDefault()
        closeAll()
        return
      }
      const activeTag = (document.activeElement?.tagName ?? '').toLowerCase()
      const isTyping = activeTag === 'input' || activeTag === 'textarea' || (document.activeElement as HTMLElement | null)?.isContentEditable === true

      if (!isTyping && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'c' && pendingSel && pillPos) {
        e.preventDefault()
        const anchor = pendingAnchorRectRef.current ?? pillRef.current?.getBoundingClientRect() ?? new DOMRect(pillPos.left, pillPos.top, 160, 38)
        try { window.getSelection()?.removeAllRanges() } catch { /* ignore */ }
        openInlineCard(pendingSel, anchor, pendingRects)
      }
    }
    const onMouseDown = (e: MouseEvent) => {
      const node = e.target as Node
      if (pillPos && pillRef.current?.contains(node)) return
      if (cardPos && cardRef.current?.contains(node)) return
      const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement
      if (pillPos && el?.closest('.orca-viewer-bar, .orca-pdf-find, .orca-pdf-mark-pill')) {
        closeAll()
        return
      }
      if (pillPos && hostRef.current?.contains(node)) return
      closeAll()
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onMouseDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onMouseDown)
    }
  }, [pillPos, cardPos, pendingSel, pendingRects, closeAll, openInlineCard])

  const activeCommentMarker = useMemo(() => {
    if (!activeCommentCard) return null
    return stagedMarkers.find((m) => m.comments.some((c) => c.id === activeCommentCard.anchorCommentId)) ?? null
  }, [activeCommentCard, stagedMarkers])

  // Project live staged comment objects (0ms updates on edit/delete without waiting for stagedMarkers' 60ms recompute)
  const liveActiveComments = useMemo(() => {
    if (!activeCommentMarker) return []
    const out: MessageReviewComment[] = []
    for (const c of activeCommentMarker.comments) {
      const live = stagedById.get(c.id)
      if (live) out.push(live)
    }
    return out
  }, [activeCommentMarker, stagedById])

  // Auto-dismiss open comment view/edit card if its underlying staged comment(s) were deleted or sent
  useEffect(() => {
    if (activeCommentCard && (!activeCommentMarker || liveActiveComments.length === 0)) {
      closeCommentCard()
    }
  }, [activeCommentCard, activeCommentMarker, liveActiveComments.length, closeCommentCard])

  // Keep fixed View/Edit card inside viewport bounds using real rendered dimensions (prevents bottom clipping on long text or View -> Edit expansion)
  useLayoutEffect(() => {
    const el = commentCardRef.current
    if (!activeCommentCard || !el || typeof window === 'undefined') return
    const rect = el.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) return
    const pad = 12
    const vw = window.innerWidth
    const vh = window.innerHeight
    const nextLeft = Math.max(pad, Math.min(activeCommentCard.pos.left, vw - rect.width - pad))
    const nextTop = Math.max(48, Math.min(activeCommentCard.pos.top, vh - rect.height - pad))
    if (Math.abs(nextLeft - activeCommentCard.pos.left) > 0.5 || Math.abs(nextTop - activeCommentCard.pos.top) > 0.5) {
      setActiveCommentCard((cur) => (
        cur ? { ...cur, pos: { ...cur.pos, left: nextLeft, top: nextTop } } : null
      ))
    }
  }, [activeCommentCard, liveActiveComments.length, editCommentText])

  // Keep fixed Inline New-Comment card inside viewport bounds as multiline textarea grows
  useLayoutEffect(() => {
    const el = cardRef.current
    if (!cardPos || !el || typeof window === 'undefined') return
    const rect = el.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) return
    const pad = 12
    const vw = window.innerWidth
    const vh = window.innerHeight
    const nextLeft = Math.max(pad, Math.min(cardPos.left, vw - rect.width - pad))
    const nextTop = Math.max(48, Math.min(cardPos.top, vh - rect.height - pad))
    if (Math.abs(nextLeft - cardPos.left) > 0.5 || Math.abs(nextTop - cardPos.top) > 0.5) {
      setCardPos({ left: nextLeft, top: nextTop })
    }
  }, [cardPos, commentText])

  const openCommentViewCard = useCallback((marker: StagedAnchorMarker, bubbleBtn: HTMLElement) => {
    const firstId = marker.comments[0]?.id
    if (!firstId) return
    // Toggle closed when clicking the already-open bubble
    if (activeCommentCard && marker.comments.some((c) => c.id === activeCommentCard.anchorCommentId)) {
      closeCommentCard()
      return
    }
    setPillPos(null)
    setCardPos(null)
    setPendingSel(null)
    setPendingRects([])
    setHoverTarget(null)
    stopVoice()

    const bubbleRect = bubbleBtn.getBoundingClientRect()
    const hostRect = hostRef.current?.getBoundingClientRect()
    const availableLeftWidth = hostRect
      ? bubbleRect.left - hostRect.left - 24
      : bubbleRect.left - 24
    const minCardWidth = Math.min(308, Math.max(248, window.innerWidth - 64))
    const cardWidth = Math.max(minCardWidth, Math.min(436, Math.round(availableLeftWidth)))
    const estHeight = Math.min(340, 108 + Math.max(0, marker.comments.length - 1) * 78)
    const rawLeft = bubbleRect.left - cardWidth - 12
    const rawTop = bubbleRect.top - 8
    const clamped = clampToViewport(rawLeft, rawTop, cardWidth, estHeight)
    commentCardOpenedAtRef.current = Date.now()
    setEditCommentText('')
    setActiveCommentCard({
      anchorCommentId: firstId,
      mode: 'view',
      editingCommentId: null,
      pos: { left: clamped.left, top: clamped.top, width: cardWidth },
    })
  }, [activeCommentCard, closeCommentCard, stopVoice])

  const enterCommentEditMode = useCallback((cm: MessageReviewComment) => {
    stopVoice()
    setEditCommentText(cm.comment)
    setActiveCommentCard((cur) => (
      cur ? { ...cur, mode: 'edit', editingCommentId: cm.id } : cur
    ))
    if (editFocusTimerRef.current !== undefined) window.clearTimeout(editFocusTimerRef.current)
    editFocusTimerRef.current = window.setTimeout(() => {
      editFocusTimerRef.current = undefined
      const ta = editTextareaRef.current
      if (ta) {
        ta.style.height = 'auto'
        ta.style.height = `${Math.min(ta.scrollHeight, 150)}px`
        ta.focus()
        ta.setSelectionRange(ta.value.length, ta.value.length)
      }
    }, 16)
  }, [stopVoice])

  const handleCommentEditSave = useCallback((commentId: string) => {
    const trimmed = editCommentText.trim()
    if (!trimmed || !ctx || isReadOnly) return
    ctx.updateReviewComment(commentId, trimmed)
    closeCommentCard()
  }, [editCommentText, ctx, isReadOnly, closeCommentCard])

  const handleCommentDelete = useCallback((commentId: string) => {
    if (!ctx || isReadOnly) return
    ctx.removeReviewComment(commentId)
    if (!activeCommentMarker) {
      closeCommentCard()
      return
    }
    const remaining = liveActiveComments.filter((c) => c.id !== commentId)
    if (remaining.length === 0) {
      closeCommentCard()
    } else {
      const deletingActiveEdit = activeCommentCard?.editingCommentId === commentId
      if (deletingActiveEdit) {
        stopVoice()
        setEditCommentText('')
      }
      setActiveCommentCard((cur) => {
        if (!cur) return null
        const nextAnchor = cur.anchorCommentId === commentId ? remaining[0]!.id : cur.anchorCommentId
        if (deletingActiveEdit) {
          return { ...cur, anchorCommentId: nextAnchor, mode: 'view', editingCommentId: null }
        }
        return { ...cur, anchorCommentId: nextAnchor }
      })
    }
  }, [ctx, isReadOnly, activeCommentMarker, liveActiveComments, activeCommentCard?.editingCommentId, stopVoice, closeCommentCard])

  // Active Comment View/Edit floating card keyboard & outside-click dismissal
  useEffect(() => {
    if (!activeCommentCard) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (isImeEvent(e) || editImeRef.current.shouldIgnore(e)) return
      e.preventDefault()
      if (activeCommentCard.mode === 'edit') {
        stopVoice()
        setActiveCommentCard((cur) => (cur ? { ...cur, mode: 'view', editingCommentId: null } : null))
        setEditCommentText('')
      } else {
        closeCommentCard()
      }
    }
    const onMouseDown = (e: MouseEvent) => {
      const node = e.target as Node
      if (commentCardRef.current?.contains(node)) return
      const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement
      if (el?.closest('.aa-rc-staged-bubble-btn')) return
      closeCommentCard()
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onMouseDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onMouseDown)
    }
  }, [activeCommentCard, closeCommentCard, stopVoice])

  // Dismiss fixed pill, new-comment card & view/edit comment card cleanly on viewer scroll or resize
  useEffect(() => {
    const host = hostRef.current
    if (!host || (!pillPos && !cardPos && !activeCommentCard)) return
    const scrollParent = getScrollContainer(host, isPdf)
    const onScroll = () => {
      const now = Date.now()
      if (pillPos && now - overlayOpenedAtRef.current >= 240) setPillPos(null)
      if (cardPos && now - overlayOpenedAtRef.current >= 240) closeAll()
      if (activeCommentCard && now - commentCardOpenedAtRef.current >= 240) closeCommentCard()
    }
    const onResize = () => {
      if (pillPos) setPillPos(null)
      if (cardPos) closeAll()
      if (activeCommentCard) closeCommentCard()
    }
    scrollParent.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onResize)
    return () => {
      scrollParent.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onResize)
    }
  }, [pillPos, cardPos, activeCommentCard, isPdf, closeAll, closeCommentCard])

  // Real voice input toggle for new-comment & edit-comment cards (reuses platform's existing `startVoiceSession`)
  const handleToggleVoiceFor = useCallback((target: 'new' | 'edit') => {
    if (voiceTarget === target) {
      voiceCtrlRef.current?.stop()
      setVoiceTarget(null)
      return
    }
    if (voiceTarget !== null) {
      stopVoice()
    }
    if (!voiceInput.enabled) {
      toast(t('cx.voice.startDisabled'))
      return
    }
    setVoiceTarget(target)
    let settled = false
    const ctrl = startVoiceSession({
      lang: lang === 'en' ? 'en' : 'zh',
      mobile: false,
      enabled: voiceInput.enabled,
      service: voiceInput.service,
      speechLanguage: voiceInput.language,
      inputDeviceId: voiceInput.inputDeviceId,
      strictLocalOnly: true,
      callbacks: {
        onPhase: () => undefined,
        onInterim: () => undefined,
        onComplete: (spoken) => {
          settled = true
          voiceCtrlRef.current = null
          setVoiceTarget(null)
          const clean = spoken.trim()
          if (!clean) return
          if (target === 'edit') {
            setEditCommentText((prev) => (prev.trim() ? `${prev.trim()} ${clean}` : clean))
            editTextareaRef.current?.focus()
          } else {
            setCommentText((prev) => (prev.trim() ? `${prev.trim()} ${clean}` : clean))
            textareaRef.current?.focus()
          }
        },
        onFailure: (failure) => {
          settled = true
          voiceCtrlRef.current = null
          setVoiceTarget(null)
          toast(t(voiceFailureKey(failure.kind)), { tone: 'danger' })
        },
      },
    })
    if (!settled) {
      voiceCtrlRef.current = ctrl
    }
  }, [voiceTarget, stopVoice, voiceInput, lang, toast, t])
  const handleToggleVoice = useCallback(() => handleToggleVoiceFor('new'), [handleToggleVoiceFor])

  const quoteShortcut = adaptShortcutText('⌘L')

  if (disabled) {
    return <>{children}</>
  }

  return (
    <div
      ref={hostRef}
      className={cx('aa-rc-annotatable', isPdf && 'is-pdf', isMarkdownPreview && 'is-markdown', className)}
      onMouseDown={handleMouseDown}
      onMouseUp={handleMouseUp}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
    >
      {children}

      {/* Exact-span deep-blue highlight + right-gutter circular 💬 icon button for current draft comments (Ref 1, 2 & 3) */}
      {stagedForFile.length > 0 && stagedMarkers.map((m) => {
        const isCardOpenForMarker = Boolean(
          activeCommentCard && m.comments.some((c) => c.id === activeCommentCard.anchorCommentId),
        )
        const isBubbleActive = isCardOpenForMarker && activeCommentCard?.mode === 'edit'
        return (
          <div key={m.key}>
            <div className="aa-rc-staged-highlight-layer" aria-hidden="true">
              {m.rects.map((r, idx) => (
                <div
                  key={idx}
                  className="aa-rc-staged-highlight-rect"
                  data-testid="inspector-staged-highlight-rect"
                  style={{ left: r.left, top: r.top, width: r.width, height: r.height }}
                />
              ))}
            </div>
            <button
              type="button"
              className={cx('aa-rc-staged-bubble-btn', isBubbleActive && 'is-active')}
              data-testid="inspector-staged-anchor-pill"
              data-comment-bubble="true"
              data-active={isBubbleActive ? 'true' : 'false'}
              aria-expanded={isCardOpenForMarker}
              aria-label={t('wb.rc.viewComment')}
              style={{ top: m.top }}
              title={m.tooltip}
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation()
                openCommentViewCard(m, e.currentTarget)
              }}
            >
              <MessageSquare size={14} strokeWidth={1.85} aria-hidden />
              {m.comments.length > 1 && (
                <span className="aa-rc-staged-bubble-count" aria-hidden="true">{m.comments.length}</span>
              )}
            </button>
          </div>
        )
      })}

      {/* Persistent selection highlight rects while inline comment card is open (Ref 2!) */}
      {cardPos && pendingRects.length > 0 && (
        <div className="aa-rc-pending-layer" aria-hidden="true">
          {pendingRects.map((r, idx) => (
            <div
              key={idx}
              className="aa-rc-pending-rect"
              style={{ left: r.left, top: r.top, width: r.width, height: r.height }}
            />
          ))}
        </div>
      )}

      {/* Block / line hover quick `+` comment button (Ref 2!) */}
      {hoverTarget && !cardPos && !activeCommentCard && !disabled && !isReadOnly && ctx && (() => {
        const collidesNow = stagedMarkers.some((m) => Math.abs(m.top - hoverTarget.top) <= 34)
        const effectiveRight = collidesNow ? Math.max(hoverTarget.right, 44) : hoverTarget.right
        const effectiveLeft = hoverTarget.left !== undefined
          ? (collidesNow && hoverTarget.right < 44 ? Math.max(8, hoverTarget.left - (44 - hoverTarget.right)) : hoverTarget.left)
          : undefined
        return (
        <button
          type="button"
          className="aa-rc-block-add-btn"
          data-testid="inspector-block-add-comment"
          style={effectiveLeft !== undefined
            ? { top: hoverTarget.top, left: effectiveLeft }
            : { top: hoverTarget.top, right: effectiveRight }}
          title={hoverTarget.lineStart
            ? t('wb.rc.quickCommentLine', { line: hoverTarget.lineStart })
            : t('wb.rc.quickCommentBlock')}
          aria-label={t('wb.rc.quickCommentBlock')}
          onMouseEnter={cancelHoverClear}
          onMouseLeave={() => scheduleHoverClear(150)}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
            cancelHoverClear()
            const host = hostRef.current
            const elRect = getOwnBlockRect(hoverTarget.el)
            const relRects = host ? computeRelativeRects(host, [elRect]) : []
            const sel: SelectionDraft = {
              path: hoverTarget.path,
              fileName: annotationFileName(hoverTarget.path),
              ...(deviceId ? { deviceId } : {}),
              ...(hoverTarget.lineStart !== undefined ? { lineStart: hoverTarget.lineStart } : {}),
              ...(hoverTarget.lineEnd !== undefined ? { lineEnd: hoverTarget.lineEnd } : {}),
              ...(hoverTarget.page !== undefined ? { page: hoverTarget.page } : {}),
              quote: hoverTarget.quote,
            }
            setHoverTarget(null)
            openInlineCard(sel, elRect, relRects)
          }}
        >
          <Plus size={13} strokeWidth={2.5} aria-hidden />
        </button>
        )
      })()}

      {/* Floating Selection Pill Toolbar (Ref 1: [ 评论 C | 引用 ⌘L ]) */}
      {pillPos && pendingSel && !isReadOnly && typeof document !== 'undefined' && createPortal(
        <div
          ref={pillRef}
          className="aa-rc-sel-pill"
          role="toolbar"
          aria-label={t('wb.rc.selectionToolbar')}
          data-testid="inspector-selection-pill"
          style={{ left: pillPos.left, top: pillPos.top }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <button
            type="button"
            className="aa-rc-sel-pill-btn"
            data-testid="selection-pill-comment"
            onClick={() => {
              const anchor = pendingAnchorRectRef.current ?? pillRef.current?.getBoundingClientRect() ?? new DOMRect(pillPos.left, pillPos.top, 160, 38)
              try { window.getSelection()?.removeAllRanges() } catch { /* ignore */ }
              openInlineCard(pendingSel, anchor, pendingRects)
            }}
          >
            <span>{t('wb.rc.commentAction')}</span>
            <span className="aa-rc-sel-pill-kbd">C</span>
          </button>
          <span className="aa-rc-sel-pill-divider" aria-hidden="true" />
          <button
            type="button"
            className="aa-rc-sel-pill-btn"
            data-testid="selection-pill-quote"
            onClick={() => handleQuoteCommit(pendingSel)}
          >
            <span>{t('wb.rc.quoteAction')}</span>
            <span className="aa-rc-sel-pill-kbd">{quoteShortcut}</span>
          </button>
        </div>,
        document.body,
      )}

      {/* Floating Inline Comment Composer Card (Ref 2!) */}
      {cardPos && pendingSel && !isReadOnly && typeof document !== 'undefined' && createPortal(
        <div
          ref={cardRef}
          className="aa-rc-inline-card"
          role="dialog"
          aria-label={t('wb.rc.addComment')}
          data-testid="inspector-inline-comment-card"
          style={{ left: cardPos.left, top: cardPos.top }}
        >
          <textarea
            ref={textareaRef}
            className="aa-rc-inline-textarea"
            rows={2}
            value={commentText}
            placeholder={t('wb.rc.inputPlaceholder')}
            data-testid="inline-comment-textarea"
            onChange={(e) => {
              setCommentText(e.target.value)
              const el = e.currentTarget
              el.style.height = 'auto'
              el.style.height = `${Math.min(el.scrollHeight, 150)}px`
            }}
            onCompositionStart={(e) => imeRef.current.onCompositionStart(e.currentTarget)}
            onCompositionEnd={() => imeRef.current.onCompositionEnd()}
            onKeyDown={(e) => {
              if (isImeEvent(e) || imeRef.current.shouldIgnore(e)) return
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                closeAll()
              } else if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                handleCommentSubmit()
              }
            }}
          />
          <div className="aa-rc-inline-footer">
            <button
              type="button"
              className="aa-rc-inline-cancel"
              data-testid="inline-comment-cancel"
              onClick={closeAll}
            >
              {t('common.cancel')}
            </button>
            <div className="aa-rc-inline-right">
              <button
                type="button"
                className={cx('aa-rc-inline-mic', voiceActive && 'is-recording')}
                title={voiceActive ? t('cx.voice.stop') : t('wb.rc.voiceComment')}
                aria-label={voiceActive ? t('cx.voice.stop') : t('wb.rc.voiceComment')}
                onClick={handleToggleVoice}
              >
                <Mic size={16} strokeWidth={1.8} aria-hidden />
              </button>
              <button
                type="button"
                className="aa-rc-inline-submit"
                disabled={!commentText.trim()}
                data-testid="inline-comment-submit"
                onClick={handleCommentSubmit}
              >
                {t('wb.rc.addComment')}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
      {/* Floating View-Mode (Ref 1) & Edit-Mode (Ref 3) Comment Card anchored left of right-gutter 💬 */}
      {activeCommentCard && liveActiveComments.length > 0 && !isReadOnly && typeof document !== 'undefined' && createPortal(
        <div
          ref={commentCardRef}
          className={cx(
            'aa-rc-comment-card',
            activeCommentCard.mode === 'edit' ? 'is-edit' : 'is-view',
          )}
          role="dialog"
          aria-label={activeCommentCard.mode === 'edit' ? t('wb.rc.editComment') : t('wb.rc.viewComment')}
          data-testid={activeCommentCard.mode === 'edit' ? 'inspector-comment-edit-card' : 'inspector-comment-view-card'}
          style={{
            left: activeCommentCard.pos.left,
            top: activeCommentCard.pos.top,
            width: activeCommentCard.pos.width,
          }}
        >
          {liveActiveComments.map((cm, idx) => {
            const isEditingThis = activeCommentCard.mode === 'edit' && activeCommentCard.editingCommentId === cm.id
            if (isEditingThis) {
              return (
                <div key={cm.id} className={cx('aa-rc-comment-entry', idx > 0 && 'has-divider')}>
                  <textarea
                    ref={editTextareaRef}
                    className="aa-rc-inline-textarea aa-rc-comment-edit-ta"
                    rows={1}
                    value={editCommentText}
                    placeholder={t('wb.rc.inputPlaceholder')}
                    data-testid="comment-card-edit-textarea"
                    onChange={(e) => {
                      setEditCommentText(e.target.value)
                      const el = e.currentTarget
                      el.style.height = 'auto'
                      el.style.height = `${Math.min(el.scrollHeight, 150)}px`
                    }}
                    onCompositionStart={(e) => editImeRef.current.onCompositionStart(e.currentTarget)}
                    onCompositionEnd={() => editImeRef.current.onCompositionEnd()}
                    onKeyDown={(e) => {
                      if (isImeEvent(e) || editImeRef.current.shouldIgnore(e)) return
                      if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        stopVoice()
                        setActiveCommentCard((cur) => (cur ? { ...cur, mode: 'view', editingCommentId: null } : null))
                        setEditCommentText('')
                      } else if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        handleCommentEditSave(cm.id)
                      }
                    }}
                  />
                  <div className="aa-rc-inline-footer aa-rc-comment-edit-footer">
                    <button
                      type="button"
                      className="aa-rc-inline-delete"
                      data-testid="comment-card-delete"
                      onClick={() => handleCommentDelete(cm.id)}
                    >
                      {t('wb.rc.deleteShort')}
                    </button>
                    <div className="aa-rc-inline-right">
                      <button
                        type="button"
                        className="aa-rc-inline-cancel"
                        data-testid="comment-card-cancel"
                        onClick={() => {
                          stopVoice()
                          setActiveCommentCard((cur) => (cur ? { ...cur, mode: 'view', editingCommentId: null } : null))
                          setEditCommentText('')
                        }}
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        className={cx('aa-rc-inline-mic', editVoiceActive && 'is-recording')}
                        title={editVoiceActive ? t('cx.voice.stop') : t('wb.rc.voiceComment')}
                        aria-label={editVoiceActive ? t('cx.voice.stop') : t('wb.rc.voiceComment')}
                        onClick={() => handleToggleVoiceFor('edit')}
                      >
                        <Mic size={16} strokeWidth={1.8} aria-hidden />
                      </button>
                      <button
                        type="button"
                        className="aa-rc-inline-submit aa-rc-inline-save"
                        disabled={!editCommentText.trim()}
                        data-testid="comment-card-save"
                        onClick={() => handleCommentEditSave(cm.id)}
                      >
                        {t('wb.rc.saveComment')}
                      </button>
                    </div>
                  </div>
                </div>
              )
            }
            return (
              <div key={cm.id} className={cx('aa-rc-comment-entry', idx > 0 && 'has-divider')}>
                <div className="aa-rc-comment-view-body" data-testid="comment-card-body">
                  {cm.comment}
                </div>
                <div className="aa-rc-comment-view-footer">
                  <button
                    type="button"
                    className="aa-rc-inline-delete"
                    data-testid="comment-card-delete"
                    onClick={() => handleCommentDelete(cm.id)}
                  >
                    {t('wb.rc.deleteShort')}
                  </button>
                  <button
                    type="button"
                    className="aa-rc-inline-edit-pill"
                    data-testid="comment-card-edit"
                    onClick={() => enterCommentEditMode(cm)}
                  >
                    {t('wb.rc.editComment')}
                  </button>
                </div>
              </div>
            )
          })}
        </div>,
        document.body,
      )}
    </div>
  )
}
