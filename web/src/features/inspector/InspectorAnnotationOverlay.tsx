/**
 * Right-Sidebar Selection Pill (`评论 C | 引用 ⌘L`), Block/Line Hover `+` Button,
 * Persistent Selection Highlight Overlay, Staged & Sent Anchor Indicators, and
 * Floating Inline Comment Composer Card (1:1 fidelity with Reference Screenshots 1 & 2).
 *
 * Designed as a non-invasive wrapper around `RichFilePreview` (Markdown, Code, Text, PDF)
 * and `ChangesTab` (Diff): renders selection persistence rects and anchor indicators in an
 * absolute overlay layer inside the container so it NEVER mutates child React/CodeBlock/MarkdownText DOM.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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
import { annotationFileName, resolveMarkdownSourceLines } from '../chat/reviewComments'
import '../chat/review-annotations.css'

interface SelectionDraft {
  path: string
  fileName: string
  deviceId?: string
  lineStart?: number
  lineEnd?: number
  page?: number
  quote: string
}

interface OverlayRect {
  left: number
  top: number
  width: number
  height: number
}

interface StagedAnchorMarker {
  key: string
  top: number
  height: number
  count: number
  tooltip: string
}

interface SentAnchorMarker {
  key: string
  top: number
  bottom: number
  count: number
  tooltip: string
  turnComments: readonly MessageReviewComment[]
}

interface HoveredBlockTarget {
  el: HTMLElement
  top: number
  right: number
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

export function InspectorAnnotationOverlay({
  path,
  rawText,
  viewerKind,
  viewMode,
  deviceId,
  disabled = false,
  className,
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
  children: ReactNode
}) {
  const t = useT()
  const { toast, lang } = useStore()
  const { voiceInput } = usePrefs()
  const ctx = useReviewAnnotationContext()

  const hostRef = useRef<HTMLDivElement>(null)
  const pillRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const imeRef = useRef(createImeGuard())
  const voiceCtrlRef = useRef<VoiceSessionController | null>(null)
  const overlayOpenedAtRef = useRef(0)
  const pendingAnchorRectRef = useRef<DOMRect | null>(null)
  const pointerDownInHostRef = useRef(false)
  const mouseUpTimerRef = useRef<number | undefined>(undefined)
  const focusTimerRef = useRef<number | undefined>(undefined)

  const [pendingSel, setPendingSel] = useState<SelectionDraft | null>(null)
  const [pillPos, setPillPos] = useState<{ left: number; top: number } | null>(null)
  const [cardPos, setCardPos] = useState<{ left: number; top: number } | null>(null)
  const [pendingRects, setPendingRects] = useState<OverlayRect[]>([])
  const [commentText, setCommentText] = useState('')
  const [voiceActive, setVoiceActive] = useState(false)
  const [hoverTarget, setHoverTarget] = useState<HoveredBlockTarget | null>(null)
  const [stagedMarkers, setStagedMarkers] = useState<StagedAnchorMarker[]>([])
  const [sentMarkers, setSentMarkers] = useState<SentAnchorMarker[]>([])

  const isMarkdownPreview = viewerKind === 'markdown' && viewMode !== 'source'
  const isPdf = viewerKind === 'pdf'
  const isDiff = viewerKind === 'diff'
  const isReadOnly = Boolean(ctx?.readOnly)

  const stagedForFile = useMemo(
    () => (ctx ? ctx.stagedComments.filter((c) => c.path === path && matchesDevice(c.deviceId, deviceId)) : []),
    [ctx, path, deviceId],
  )

  const sentForFile = useMemo(() => {
    if (!ctx?.sentBatches?.length) return []
    const out: Array<{ comment: MessageReviewComment; turnComments: readonly MessageReviewComment[] }> = []
    for (const batch of ctx.sentBatches) {
      for (const c of batch.comments) {
        if (c.path === path && matchesDevice(c.deviceId, deviceId)) {
          out.push({ comment: c, turnComments: batch.comments })
        }
      }
    }
    return out
  }, [ctx?.sentBatches, path, deviceId])

  // Compute persistent non-invasive highlight markers for staged & sent comments on the active file
  useEffect(() => {
    if (disabled || isPdf || (stagedForFile.length === 0 && sentForFile.length === 0)) {
      setStagedMarkers([])
      setSentMarkers([])
      return
    }
    let mutationTimer: number | undefined
    const compute = () => {
      const host = hostRef.current
      if (!host) return
      const hostRect = host.getBoundingClientRect()
      const opts = { isMarkdownPreview, isDiff }

      const stagedByEl = new Map<HTMLElement, { count: number; texts: string[] }>()
      for (const cm of stagedForFile) {
        const el = findMatchingBlockElement(host, cm, opts)
        if (!el) continue
        const prev = stagedByEl.get(el)
        if (prev) {
          prev.count += 1
          prev.texts.push(cm.comment)
        } else {
          stagedByEl.set(el, { count: 1, texts: [cm.comment] })
        }
      }

      const nextStaged: StagedAnchorMarker[] = []
      let sIdx = 0
      for (const [el, info] of stagedByEl.entries()) {
        const r = getOwnBlockRect(el)
        if (r.height < 1) continue
        nextStaged.push({
          key: `sm_${sIdx++}`,
          top: r.top - hostRect.top + host.scrollTop,
          height: r.height,
          count: info.count,
          tooltip: info.texts.join(' / '),
        })
      }
      setStagedMarkers(nextStaged)

      const sentByEl = new Map<HTMLElement, { count: number; texts: string[]; turnComments: readonly MessageReviewComment[] }>()
      for (const entry of sentForFile) {
        const el = findMatchingBlockElement(host, entry.comment, opts)
        if (!el || stagedByEl.has(el)) continue
        const prev = sentByEl.get(el)
        if (prev) {
          prev.count += 1
          prev.texts.push(entry.comment.comment)
          prev.turnComments = entry.turnComments
        } else {
          sentByEl.set(el, { count: 1, texts: [entry.comment.comment], turnComments: entry.turnComments })
        }
      }

      const nextSent: SentAnchorMarker[] = []
      let eIdx = 0
      for (const [el, info] of sentByEl.entries()) {
        const r = getOwnBlockRect(el)
        if (r.height < 1) continue
        const top = r.top - hostRect.top + host.scrollTop
        nextSent.push({
          key: `sent_${eIdx++}`,
          top,
          bottom: top + r.height,
          count: info.count,
          tooltip: info.texts.join(' / '),
          turnComments: info.turnComments,
        })
      }
      setSentMarkers(nextSent)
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
  }, [disabled, isPdf, isMarkdownPreview, isDiff, stagedForFile, sentForFile, rawText, viewMode])

  const stopVoice = useCallback(() => {
    if (voiceCtrlRef.current) {
      voiceCtrlRef.current.cancel()
      voiceCtrlRef.current = null
    }
    setVoiceActive(false)
  }, [])

  const clearOverlayTimers = useCallback(() => {
    if (mouseUpTimerRef.current !== undefined) {
      window.clearTimeout(mouseUpTimerRef.current)
      mouseUpTimerRef.current = undefined
    }
    if (focusTimerRef.current !== undefined) {
      window.clearTimeout(focusTimerRef.current)
      focusTimerRef.current = undefined
    }
  }, [])

  const closeAll = useCallback(() => {
    clearOverlayTimers()
    stopVoice()
    pendingAnchorRectRef.current = null
    setPillPos(null)
    setCardPos(null)
    setPendingSel(null)
    setPendingRects([])
    setCommentText('')
  }, [clearOverlayTimers, stopVoice])

  // Clear overlays when switching file, view mode, or session
  useEffect(() => {
    closeAll()
    setHoverTarget(null)
  }, [path, viewMode, ctx?.sessionId, closeAll])

  // Cleanup voice & timers on unmount
  useEffect(() => () => {
    clearOverlayTimers()
    stopVoice()
  }, [clearOverlayTimers, stopVoice])

  // Handle jump-and-flash signal from Composer Popover, Quote Chip, or Sent Comments Modal
  // Uses bounded retry so async file-load / Shiki highlighting never silently drops the jump.
  const lastFlashSeqRef = useRef(0)
  useEffect(() => {
    const jf = ctx?.jumpFlash
    if (!jf || jf.seq <= lastFlashSeqRef.current) return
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
        }, 1550)
        return
      }
      attempts += 1
      if (attempts < MAX_ATTEMPTS) {
        retryTimer = window.setTimeout(tryJump, 100)
      } else {
        lastFlashSeqRef.current = jf.seq
      }
    }

    retryTimer = window.setTimeout(tryJump, 80)
    return () => {
      if (retryTimer !== undefined) window.clearTimeout(retryTimer)
      if (flashClearTimer !== undefined) window.clearTimeout(flashClearTimer)
      flashedEl?.classList.remove('aa-rc-jump-flash')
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

    const startEl = range.startContainer.nodeType === 1
      ? (range.startContainer as HTMLElement)
      : range.startContainer.parentElement
    const endEl = range.endContainer.nodeType === 1
      ? (range.endContainer as HTMLElement)
      : range.endContainer.parentElement

    const loc = resolveLocationForRange(startEl, endEl, quote)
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
      ...(loc.page !== undefined ? { page: loc.page } : {}),
      quote: quote.slice(0, 2_000),
    }

    const relRects = computeRelativeRects(host, clientRects.length > 0 ? clientRects : [boundingRect])
    return { draftSel, anchorRect: boundingRect, pillAnchorRect, relRects }
  }, [resolveLocationForRange, deviceId])

  const openInlineCard = useCallback((sel: SelectionDraft, anchorRect: DOMRect, highlightRects: OverlayRect[]) => {
    setPendingSel(sel)
    setPendingRects(highlightRects)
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
    if (target?.closest('.aa-rc-block-add-btn, .aa-rc-staged-anchor-pill, .aa-rc-sent-anchor-pill, button, input, textarea')) {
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
    if (target?.closest('.aa-rc-block-add-btn, .aa-rc-staged-anchor-pill, .aa-rc-sent-anchor-pill, button, input, textarea')) return
    pointerDownInHostRef.current = false
    if (mouseUpTimerRef.current !== undefined) window.clearTimeout(mouseUpTimerRef.current)
    mouseUpTimerRef.current = window.setTimeout(() => {
      mouseUpTimerRef.current = undefined
      processSelectionCapture()
    }, 10)
  }, [disabled, ctx, isReadOnly, processSelectionCapture])

  // Hover block/line `+` quick-comment button (Ref 2!)
  const handleMouseMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (disabled || !ctx || isReadOnly || isPdf || cardPos) return
    const host = hostRef.current
    if (!host) return
    const target = e.target as HTMLElement | null
    if (!target || target.closest('.aa-rc-block-add-btn, .aa-rc-staged-anchor-pill, .aa-rc-sent-anchor-pill')) return

    let blockEl: HTMLElement | null = null
    if (isMarkdownPreview) {
      const candidate = target.closest<HTMLElement>(HOVERABLE_MD_SELECTOR)
      if (candidate && host.contains(candidate) && getOwnBlockText(candidate).length > 0) {
        blockEl = candidate
      }
    } else if (isDiff) {
      const candidate = target.closest<HTMLElement>(DIFF_LINE_SELECTOR)
      if (candidate && host.contains(candidate) && isRealDiffRow(candidate)) {
        blockEl = candidate
      }
    } else {
      const candidate = target.closest<HTMLElement>(CODE_LINE_SELECTOR)
      if (candidate && host.contains(candidate)) blockEl = candidate
    }

    if (!blockEl) {
      if (hoverTarget) setHoverTarget(null)
      return
    }
    if (hoverTarget?.el === blockEl) return

    const quote = getOwnBlockText(blockEl)
    if (!quote) return

    const hostRect = host.getBoundingClientRect()
    const elRect = getOwnBlockRect(blockEl)
    const top = elRect.top - hostRect.top + host.scrollTop + Math.min(4, Math.max(0, (elRect.height - 22) / 2))
    const right = 8

    const loc = resolveLocationForRange(blockEl, blockEl, quote)
    setHoverTarget({
      el: blockEl,
      top,
      right,
      path: loc.path,
      ...(loc.lineStart !== undefined ? { lineStart: loc.lineStart } : {}),
      ...(loc.lineEnd !== undefined ? { lineEnd: loc.lineEnd } : {}),
      ...(loc.page !== undefined ? { page: loc.page } : {}),
      quote: quote.slice(0, 2_000),
    })
  }, [disabled, ctx, isReadOnly, isPdf, cardPos, isMarkdownPreview, isDiff, hoverTarget, resolveLocationForRange])

  const handleMouseLeave = useCallback(() => {
    setHoverTarget(null)
  }, [])

  // Always-on `⌘L`/`Ctrl+L` quote shortcut for any live selection inside hostRef (even if pill dismissed or keyboard-selected)
  useEffect(() => {
    if (disabled || !ctx || isReadOnly) return
    const onGlobalQuoteKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'l') return
      if (pillPos && pendingSel) {
        e.preventDefault()
        handleQuoteCommit(pendingSel)
        return
      }
      const live = readLiveHostSelection()
      if (live) {
        e.preventDefault()
        handleQuoteCommit(live.draftSel)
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

  // Dismiss fixed pill & card cleanly when scrolling the viewer (including `.orca-pdf-scroller` for PDFs) or resizing window
  useEffect(() => {
    const host = hostRef.current
    if (!host || (!pillPos && !cardPos)) return
    const scrollParent = getScrollContainer(host, isPdf)
    const onScroll = () => {
      if (Date.now() - overlayOpenedAtRef.current < 240) return
      if (pillPos) setPillPos(null)
      if (cardPos) closeAll()
    }
    const onResize = () => {
      if (pillPos) setPillPos(null)
      if (cardPos) closeAll()
    }
    scrollParent.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onResize)
    return () => {
      scrollParent.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onResize)
    }
  }, [pillPos, cardPos, isPdf, closeAll])

  // Real voice input toggle for inline comment card (reuses platform's existing `startVoiceSession`)
  const handleToggleVoice = useCallback(() => {
    if (voiceActive) {
      voiceCtrlRef.current?.stop()
      setVoiceActive(false)
      return
    }
    if (!voiceInput.enabled) {
      toast(t('cx.voice.startDisabled'))
      return
    }
    setVoiceActive(true)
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
          setVoiceActive(false)
          const clean = spoken.trim()
          if (!clean) return
          setCommentText((prev) => (prev.trim() ? `${prev.trim()} ${clean}` : clean))
          textareaRef.current?.focus()
        },
        onFailure: (failure) => {
          settled = true
          voiceCtrlRef.current = null
          setVoiceActive(false)
          toast(t(voiceFailureKey(failure.kind)), { tone: 'danger' })
        },
      },
    })
    if (!settled) {
      voiceCtrlRef.current = ctrl
    }
  }, [voiceActive, voiceInput, lang, toast, t])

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

      {/* Persistent subtle highlight & clickable count pill for staged comments on this file */}
      {stagedMarkers.map((m) => (
        <div key={m.key}>
          <div className="aa-rc-staged-anchor-wash" style={{ top: m.top, height: m.height }} aria-hidden="true" />
          <div className="aa-rc-staged-anchor-stripe" style={{ top: m.top + 2, height: Math.max(12, m.height - 4) }} aria-hidden="true" />
          {(!hoverTarget || Math.abs(hoverTarget.top - m.top) > 18) && (
            <button
              type="button"
              className="aa-rc-staged-anchor-pill"
              data-testid="inspector-staged-anchor-pill"
              style={{ top: m.top + 2 }}
              title={m.tooltip}
              onClick={(e) => {
                e.stopPropagation()
                ctx?.requestOpenStagedPopover()
              }}
            >
              <MessageSquare size={11} strokeWidth={2} aria-hidden />
              <span>{m.count}</span>
            </button>
          )}
        </div>
      ))}

      {/* Subtle dashed anchors for already-sent comments (click to open that turn's Comments modal) */}
      {sentMarkers.map((m) => (
        <div key={m.key}>
          <div className="aa-rc-sent-anchor-line" style={{ top: m.bottom - 1 }} aria-hidden="true" />
          {(!hoverTarget || Math.abs(hoverTarget.top - m.top) > 18) && (
            <button
              type="button"
              className="aa-rc-sent-anchor-pill"
              data-testid="inspector-sent-anchor-pill"
              style={{ top: m.top + 2 }}
              title={m.tooltip}
              onClick={(e) => {
                e.stopPropagation()
                ctx?.openSentCommentsModal(m.turnComments)
              }}
            >
              <MessageSquare size={10.5} strokeWidth={1.9} aria-hidden />
              <span>{m.count}</span>
            </button>
          )}
        </div>
      ))}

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
      {hoverTarget && !cardPos && !disabled && !isReadOnly && ctx && (
        <button
          type="button"
          className="aa-rc-block-add-btn"
          data-testid="inspector-block-add-comment"
          style={{ top: hoverTarget.top, right: hoverTarget.right }}
          title={hoverTarget.lineStart
            ? t('wb.rc.quickCommentLine', { line: hoverTarget.lineStart })
            : t('wb.rc.quickCommentBlock')}
          aria-label={t('wb.rc.quickCommentBlock')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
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
      )}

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
    </div>
  )
}
