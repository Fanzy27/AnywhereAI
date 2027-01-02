/**
 * Floating selection pill toolbar for Agent reply bodies in the chat transcript:
 *   `[ 引用 ⌘L | 侧边提问 ⌘E ]` (or `Ctrl+L / Ctrl+E` on Windows/Linux).
 *
 * Strictly scoped to selections inside `[data-agent-reply-body="true"]` within the
 * transcript scroll container so it never interferes with user bubbles, tool groups,
 * buttons, inputs, native `⌘C` copy, or the Right Inspector's `⌘L` handler.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useT } from '../../lib/i18n'
import { adaptShortcutText } from '../../lib/platform'
import { createImeGuard, isImeEvent } from '../../ui/ime'
import '../chat/review-annotations.css'

export interface AgentReplySelectionDraft {
  quote: string
  messageId?: string
  turnSeq?: number
}

interface CapturedSelection {
  draft: AgentReplySelectionDraft
  anchorRect: DOMRect
}

const EXCLUDED_SELECTION_ANCESTOR = 'input, textarea, select, button, [contenteditable="true"], [contenteditable=""], [role="textbox"], .cm-editor, .monaco-editor, .aa-rc-sel-pill, .aa-sa-card, .cx-actions, .cx-process-seat, .cx-bot-drawer'
const MAX_SELECTION_QUOTE_CHARS = 2_000

function elementOf(node: Node | null): HTMLElement | null {
  if (!node) return null
  return node.nodeType === 1 ? (node as HTMLElement) : node.parentElement
}

function parsePositiveInt(raw: string | null): number | undefined {
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined
}

function clampPillPosition(left: number, top: number, width: number, height: number): { left: number; top: number } {
  const pad = 10
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const maxLeft = Math.max(pad, vw - width - pad)
  const maxTop = Math.max(48, vh - height - pad)
  return {
    left: Math.max(pad, Math.min(left, maxLeft)),
    top: Math.max(48, Math.min(top, maxTop)),
  }
}

function computeAnchorPillPos(anchorRect: DOMRect, width: number, height: number): { left: number; top: number } {
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  let top = anchorRect.bottom + 8
  if (top + height > vh - 14) {
    const above = anchorRect.top - height - 8
    if (above >= 48) top = above
  }
  const rawLeft = anchorRect.right - width * 0.44
  return clampPillPosition(rawLeft, top, width, height)
}

function isEditableOrModalTarget(node: EventTarget | Node | null): boolean {
  const el = node instanceof HTMLElement
    ? node
    : node instanceof Node
      ? node.parentElement
      : null
  if (!el) return false
  const tag = el.tagName.toLowerCase()
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable) return true
  if (el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"], .cm-editor, .monaco-editor, [aria-modal="true"]')) {
    return true
  }
  return false
}

export function AgentReplySelectionToolbar({
  scrollerRef,
  activePage = true,
  canQuote = true,
  canSideAsk = true,
  onQuote,
  onSideAsk,
}: {
  scrollerRef: RefObject<HTMLDivElement | null>
  activePage?: boolean
  canQuote?: boolean
  canSideAsk?: boolean
  onQuote?: (selection: AgentReplySelectionDraft) => void
  onSideAsk?: (selection: AgentReplySelectionDraft) => void
}) {
  const t = useT()
  const enabled = activePage && (canQuote || canSideAsk)
  const [pillPos, setPillPos] = useState<{ left: number; top: number } | null>(null)
  const [draft, setDraft] = useState<AgentReplySelectionDraft | null>(null)

  const pillRef = useRef<HTMLDivElement>(null)
  const anchorRectRef = useRef<DOMRect | null>(null)
  const pointerDownInReplyRef = useRef(false)
  const openedAtRef = useRef(0)
  const captureTimerRef = useRef<number | undefined>(undefined)
  const imeRef = useRef(createImeGuard())

  const clearTimer = useCallback(() => {
    if (captureTimerRef.current !== undefined) {
      window.clearTimeout(captureTimerRef.current)
      captureTimerRef.current = undefined
    }
  }, [])

  const dismiss = useCallback(() => {
    clearTimer()
    setPillPos(null)
    setDraft(null)
    anchorRectRef.current = null
  }, [clearTimer])

  useEffect(() => () => clearTimer(), [clearTimer])

  // Dismiss cleanly when leaving page or when actions become unavailable
  useEffect(() => {
    if (!enabled) dismiss()
  }, [enabled, dismiss])

  const readLiveReplySelection = useCallback((): CapturedSelection | null => {
    const scroller = scrollerRef.current
    if (!scroller || !scroller.isConnected) return null
    const sel = typeof window !== 'undefined' ? window.getSelection() : null
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
    const quote = sel.toString().trim()
    if (!quote) return null

    const range = sel.getRangeAt(0)
    const startEl = elementOf(range.startContainer)
    const endEl = elementOf(range.endContainer)
    if (!startEl || !endEl) return null
    if (!scroller.contains(startEl) || !scroller.contains(endEl)) return null
    if (startEl.closest(EXCLUDED_SELECTION_ANCESTOR) || endEl.closest(EXCLUDED_SELECTION_ANCESTOR)) return null

    const startBody = startEl.closest<HTMLElement>('[data-agent-reply-body="true"]')
    const endBody = endEl.closest<HTMLElement>('[data-agent-reply-body="true"]')
    if (!startBody || !endBody || startBody !== endBody) return null
    if (!scroller.contains(startBody)) return null

    const rawRects = Array.from(range.getClientRects()).filter((r) => r.width >= 1 && r.height >= 1)
    const bounding = range.getBoundingClientRect()
    const anchorRect = rawRects.length > 0 ? rawRects[rawRects.length - 1]! : bounding
    if (anchorRect.width < 1 && anchorRect.height < 1) return null

    // Ensure the selection actually intersects the visible scroll viewport
    const scRect = scroller.getBoundingClientRect()
    if (anchorRect.bottom < scRect.top - 8 || anchorRect.top > scRect.bottom + 8) return null

    const messageId = startBody.getAttribute('data-agent-msg-id')?.trim() || undefined
    const turnSeq = parsePositiveInt(startBody.getAttribute('data-agent-msg-seq'))

    return {
      draft: {
        quote: quote.slice(0, MAX_SELECTION_QUOTE_CHARS),
        ...(messageId ? { messageId } : {}),
        ...(turnSeq !== undefined ? { turnSeq } : {}),
      },
      anchorRect,
    }
  }, [scrollerRef])

  const captureAndShow = useCallback(() => {
    if (!enabled) return
    const captured = readLiveReplySelection()
    if (!captured) {
      setPillPos(null)
      setDraft(null)
      anchorRectRef.current = null
      return
    }
    anchorRectRef.current = captured.anchorRect
    openedAtRef.current = Date.now()
    setDraft(captured.draft)
    const estWidth = canQuote && canSideAsk ? 204 : 114
    setPillPos(computeAnchorPillPos(captured.anchorRect, estWidth, 38))
  }, [enabled, readLiveReplySelection, canQuote, canSideAsk])

  const scheduleCapture = useCallback((delayMs: number) => {
    clearTimer()
    captureTimerRef.current = window.setTimeout(() => {
      captureTimerRef.current = undefined
      captureAndShow()
    }, delayMs)
  }, [clearTimer, captureAndShow])

  // Refine fixed coordinates using untransformed layout dimensions (ignores enter-animation scale(0.96))
  useLayoutEffect(() => {
    const el = pillRef.current
    const anchor = anchorRectRef.current
    if (!pillPos || !el || !anchor) return
    const width = el.offsetWidth || el.getBoundingClientRect().width
    const height = el.offsetHeight || el.getBoundingClientRect().height
    if (width < 1 || height < 1) return
    const next = computeAnchorPillPos(anchor, width, height)
    if (Math.abs(next.left - pillPos.left) > 0.5 || Math.abs(next.top - pillPos.top) > 0.5) {
      setPillPos(next)
    }
  }, [pillPos, canQuote, canSideAsk])

  const commitQuote = useCallback((sel: AgentReplySelectionDraft) => {
    if (!canQuote || !onQuote) return
    onQuote(sel)
    dismiss()
    try { window.getSelection()?.removeAllRanges() } catch { /* ignore */ }
  }, [canQuote, onQuote, dismiss])

  const commitSideAsk = useCallback((sel: AgentReplySelectionDraft) => {
    if (!canSideAsk || !onSideAsk) return
    onSideAsk(sel)
    dismiss()
    try { window.getSelection()?.removeAllRanges() } catch { /* ignore */ }
  }, [canSideAsk, onSideAsk, dismiss])

  // Pointer & touch selection capture inside the transcript scroller
  useEffect(() => {
    if (!enabled) return
    const scroller = scrollerRef.current
    if (!scroller) return

    const onScrollerMouseDown = (e: MouseEvent) => {
      const target = elementOf(e.target as Node | null)
      if (!target || target.closest(EXCLUDED_SELECTION_ANCESTOR)) {
        pointerDownInReplyRef.current = false
        return
      }
      pointerDownInReplyRef.current = Boolean(target.closest('[data-agent-reply-body="true"]'))
    }

    const onWindowMouseUp = () => {
      if (!pointerDownInReplyRef.current) return
      pointerDownInReplyRef.current = false
      scheduleCapture(12)
    }

    const onScrollerMouseUp = (e: MouseEvent) => {
      const target = elementOf(e.target as Node | null)
      if (!target || target.closest(EXCLUDED_SELECTION_ANCESTOR)) return
      if (!target.closest('[data-agent-reply-body="true"]')) return
      pointerDownInReplyRef.current = false
      scheduleCapture(12)
    }

    const onScrollerTouchEnd = (e: TouchEvent) => {
      const target = elementOf(e.target as Node | null)
      if (!target || target.closest(EXCLUDED_SELECTION_ANCESTOR)) return
      if (!target.closest('[data-agent-reply-body="true"]')) return
      scheduleCapture(90)
    }

    const onSelectionChange = () => {
      const sel = typeof window !== 'undefined' ? window.getSelection() : null
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        if (pillRef.current || anchorRectRef.current) dismiss()
        return
      }
      // Support mobile handle adjustment and keyboard Shift+Arrow selection once not actively dragging with mouse
      if (!pointerDownInReplyRef.current) {
        scheduleCapture(130)
      }
    }

    scroller.addEventListener('mousedown', onScrollerMouseDown)
    scroller.addEventListener('mouseup', onScrollerMouseUp)
    scroller.addEventListener('touchend', onScrollerTouchEnd, { passive: true })
    window.addEventListener('mouseup', onWindowMouseUp)
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      scroller.removeEventListener('mousedown', onScrollerMouseDown)
      scroller.removeEventListener('mouseup', onScrollerMouseUp)
      scroller.removeEventListener('touchend', onScrollerTouchEnd)
      window.removeEventListener('mouseup', onWindowMouseUp)
      document.removeEventListener('selectionchange', onSelectionChange)
    }
  }, [enabled, scrollerRef, scheduleCapture, dismiss])

  // Track IME composition globally so WebKit/Safari post-composition Escape / shortcut keydowns are safely ignored
  useEffect(() => {
    if (!enabled) return
    const onCompStart = (e: CompositionEvent) => {
      imeRef.current.onCompositionStart(e.target instanceof HTMLElement ? e.target : null)
    }
    const onCompEnd = () => {
      imeRef.current.onCompositionEnd()
    }
    document.addEventListener('compositionstart', onCompStart, true)
    document.addEventListener('compositionend', onCompEnd, true)
    return () => {
      document.removeEventListener('compositionstart', onCompStart, true)
      document.removeEventListener('compositionend', onCompEnd, true)
    }
  }, [enabled])

  // Dismiss on transcript scroll (after 200ms grace), resize, outside click, and Escape (IME-guarded)
  useEffect(() => {
    if (!pillPos) return
    const scroller = scrollerRef.current

    const onScroll = () => {
      if (Date.now() - openedAtRef.current < 200) return
      dismiss()
    }
    const onResize = () => dismiss()
    const onMouseDown = (e: MouseEvent) => {
      const node = e.target as Node | null
      if (node && pillRef.current?.contains(node)) return
      const el = elementOf(node)
      if (el?.closest('[data-agent-reply-body="true"]') && scroller?.contains(el)) {
        // Starting a fresh click/selection inside a reply; selectionchange/mouseup will update or clear
        return
      }
      dismiss()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== 'Escape') return
      if (isImeEvent(e) || imeRef.current.shouldIgnore(e)) return
      e.preventDefault()
      e.stopPropagation()
      dismiss()
    }

    scroller?.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onResize)
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      scroller?.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onResize)
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [pillPos, scrollerRef, dismiss])

  // Keyboard shortcuts `⌘L`/`Ctrl+L` (Quote) & `⌘E`/`Ctrl+E` (Side Ask) — ONLY when a live selection
  // exists inside an Agent reply body and user is not typing in an input, textarea, code editor, or modal.
  useEffect(() => {
    if (!enabled) return
    const onShortcutKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
      if (isImeEvent(e) || imeRef.current.shouldIgnore(e)) return
      if (isEditableOrModalTarget(e.target) || isEditableOrModalTarget(document.activeElement)) return
      const k = e.key.toLowerCase()
      if (k !== 'l' && k !== 'e') return

      // Require an actual live DOM selection inside an Agent reply body — never fall back to a stale
      // pill draft when selection has moved to the browser address bar, right-sidebar preview, or editor.
      const live = readLiveReplySelection()?.draft
      if (!live) return

      if (k === 'l' && canQuote && onQuote) {
        e.preventDefault()
        e.stopPropagation()
        commitQuote(live)
      } else if (k === 'e' && canSideAsk && onSideAsk) {
        e.preventDefault()
        e.stopPropagation()
        commitSideAsk(live)
      }
    }
    document.addEventListener('keydown', onShortcutKey)
    return () => document.removeEventListener('keydown', onShortcutKey)
  }, [enabled, canQuote, canSideAsk, onQuote, onSideAsk, readLiveReplySelection, commitQuote, commitSideAsk])

  if (!enabled || !pillPos || !draft || typeof document === 'undefined') return null

  return createPortal(
    <div
      ref={pillRef}
      className="aa-rc-sel-pill aa-rc-reply-pill"
      style={{ left: pillPos.left, top: pillPos.top }}
      role="toolbar"
      aria-label={t('wb.rc.agentReplySource')}
      data-testid="agent-reply-selection-pill"
      onMouseDown={(e) => e.preventDefault()}
    >
      {canQuote && onQuote && (
        <button
          type="button"
          className="aa-rc-sel-pill-btn"
          data-testid="agent-reply-quote-btn"
          onClick={() => commitQuote(draft)}
        >
          <span>{t('wb.rc.quoteAction')}</span>
          <span className="aa-rc-sel-pill-kbd">{adaptShortcutText('⌘L')}</span>
        </button>
      )}
      {canQuote && onQuote && canSideAsk && onSideAsk && (
        <span className="aa-rc-sel-pill-divider" aria-hidden />
      )}
      {canSideAsk && onSideAsk && (
        <button
          type="button"
          className="aa-rc-sel-pill-btn"
          data-testid="agent-reply-side-ask-btn"
          onClick={() => commitSideAsk(draft)}
        >
          <span>{t('wb.rc.sideAskAction')}</span>
          <span className="aa-rc-sel-pill-kbd">{adaptShortcutText('⌘E')}</span>
        </button>
      )}
    </div>,
    document.body,
  )
}
