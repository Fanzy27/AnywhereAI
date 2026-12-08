import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

const cx = (...xs: Array<string | false | null | undefined>) => xs.filter(Boolean).join(' ')

export type ContextMenuAnchor =
  | { kind: 'point'; x: number; y: number }
  | { kind: 'rect'; rect: { top: number; bottom: number; left: number; right: number; width: number; height: number } }

export type ContextMenuEntry =
  | { kind: 'separator'; id?: string }
  | {
      kind?: 'item'
      id: string
      label: string
      icon?: ReactNode
      shortcut?: string
      danger?: boolean
      disabled?: boolean
      title?: string
      onSelect: () => void
    }

export interface ContextMenuProps {
  open: boolean
  anchor: ContextMenuAnchor | null
  items: readonly ContextMenuEntry[]
  onClose: () => void
  ariaLabel?: string
  testId?: string
  minWidth?: number
  /** Optional header displayed when rendered as a mobile Bottom ActionSheet. */
  title?: string
  subtitle?: string
  /** Optional Cancel button label for Bottom ActionSheet mode (defaults to '取消' / 'Cancel'). */
  cancelLabel?: string
  /** 'auto' renders a floating popover on desktop/tablet and a bottom action sheet on phone (<768px). */
  mode?: 'auto' | 'popover' | 'sheet'
}

const VIEWPORT_MARGIN = 8
const RECT_GAP = 4
const SHEET_BREAKPOINT_PX = 768

/** Pure presentation mode helper — unit-testable without DOM. */
export function shouldRenderContextSheet(
  mode: 'auto' | 'popover' | 'sheet' = 'auto',
  viewportWidth = 1280,
): boolean {
  if (mode === 'sheet') return true
  if (mode === 'popover') return false
  return viewportWidth < SHEET_BREAKPOINT_PX
}

export function computeContextMenuPosition(input: {
  anchor: ContextMenuAnchor
  menuWidth: number
  menuHeight: number
  viewportWidth: number
  viewportHeight: number
  margin?: number
}): { top: number; left: number } {
  const m = input.margin ?? VIEWPORT_MARGIN
  const vw = Math.max(input.viewportWidth, m * 2 + 1)
  const vh = Math.max(input.viewportHeight, m * 2 + 1)
  const w = Math.max(0, input.menuWidth)
  const h = Math.max(0, input.menuHeight)

  let left: number
  let top: number

  if (input.anchor.kind === 'point') {
    const { x, y } = input.anchor
    left = x + w + m <= vw ? x : Math.max(m, x - w)
    top = y + h + m <= vh ? y : Math.max(m, y - h)
  } else {
    const { rect } = input.anchor
    // Prefer opening below and right-aligned to the anchor button, flipping up or left if needed.
    const fitsBelow = rect.bottom + RECT_GAP + h + m <= vh
    const fitsAbove = rect.top - RECT_GAP - h >= m
    top = fitsBelow
      ? rect.bottom + RECT_GAP
      : fitsAbove
        ? rect.top - RECT_GAP - h
        : Math.max(m, vh - h - m)

    const rightAligned = rect.right - w
    const leftAligned = rect.left
    if (rightAligned >= m && rightAligned + w + m <= vw) {
      left = rightAligned
    } else if (leftAligned + w + m <= vw) {
      left = leftAligned
    } else {
      left = Math.max(m, vw - w - m)
    }
  }

  left = Math.min(Math.max(m, left), Math.max(m, vw - w - m))
  top = Math.min(Math.max(m, top), Math.max(m, vh - h - m))
  return { top: Math.round(top), left: Math.round(left) }
}

/** Drop leading, trailing, and consecutive separators so dynamic item lists stay visually tidy. */
export function normalizeContextMenuItems(items: readonly ContextMenuEntry[]): ContextMenuEntry[] {
  const out: ContextMenuEntry[] = []
  for (const item of items) {
    if (item.kind === 'separator') {
      if (out.length === 0 || out[out.length - 1]?.kind === 'separator') continue
      out.push(item)
    } else {
      out.push(item)
    }
  }
  while (out.length > 0 && out[out.length - 1]?.kind === 'separator') out.pop()
  return out
}

export function ContextMenu({
  open,
  anchor,
  items,
  onClose,
  ariaLabel,
  testId = 'context-menu',
  minWidth = 188,
  title,
  subtitle,
  cancelLabel,
  mode = 'auto',
}: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const [activeIdx, setActiveIdx] = useState(-1)
  const normalized = normalizeContextMenuItems(items)
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280
  const isSheet = shouldRenderContextSheet(mode, viewportWidth)

  const enabledIndices = normalized.reduce<number[]>((acc, item, i) => {
    if (item.kind !== 'separator' && !item.disabled) acc.push(i)
    return acc
  }, [])

  const updatePosition = useCallback(() => {
    if (!anchor) return
    const el = menuRef.current
    const w = el?.offsetWidth || minWidth
    const h = el?.offsetHeight || Math.min(360, normalized.length * 34 + 16)
    const next = computeContextMenuPosition({
      anchor,
      menuWidth: w,
      menuHeight: h,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    })
    setPos((prev) => (prev && prev.top === next.top && prev.left === next.left ? prev : next))
  }, [anchor, minWidth, normalized.length])

  useLayoutEffect(() => {
    if (!open || !anchor || isSheet) {
      setPos(null)
      setActiveIdx(-1)
      return
    }
    updatePosition()
    const raf = requestAnimationFrame(updatePosition)
    return () => cancelAnimationFrame(raf)
  }, [open, anchor, isSheet, updatePosition])

  useEffect(() => {
    if (!open) return
    // Focus menu container for immediate keyboard navigation without stealing click selection.
    const el = menuRef.current
    if (el && document.activeElement !== el && !el.contains(document.activeElement)) {
      el.focus({ preventScroll: true })
    }
    if (isSheet) {
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          onClose()
        }
      }
      const onHashChange = () => onClose()
      window.addEventListener('keydown', onKey)
      window.addEventListener('hashchange', onHashChange)
      return () => {
        window.removeEventListener('keydown', onKey)
        window.removeEventListener('hashchange', onHashChange)
      }
    }
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (target && menuRef.current?.contains(target)) return
      onClose()
    }
    const onScroll = (e: Event) => {
      const target = e.target as Node | null
      if (target && menuRef.current?.contains(target)) return
      onClose()
    }
    const onResize = () => onClose()
    const onHashChange = () => onClose()
    const onBlur = () => onClose()

    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    window.addEventListener('hashchange', onHashChange)
    window.addEventListener('blur', onBlur)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('hashchange', onHashChange)
      window.removeEventListener('blur', onBlur)
    }
  }, [open, isSheet, onClose])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
      return
    }
    if (enabledIndices.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      e.stopPropagation()
      const curPos = enabledIndices.indexOf(activeIdx)
      const next = enabledIndices[(curPos + 1) % enabledIndices.length]!
      setActiveIdx(next)
      const btn = menuRef.current?.querySelector<HTMLButtonElement>(`[data-ctx-idx="${next}"]`)
      btn?.focus({ preventScroll: true })
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      e.stopPropagation()
      const curPos = enabledIndices.indexOf(activeIdx)
      const next = enabledIndices[curPos <= 0 ? enabledIndices.length - 1 : curPos - 1]!
      setActiveIdx(next)
      const btn = menuRef.current?.querySelector<HTMLButtonElement>(`[data-ctx-idx="${next}"]`)
      btn?.focus({ preventScroll: true })
      return
    }
    if (e.key === 'Home') {
      e.preventDefault()
      const next = enabledIndices[0]!
      setActiveIdx(next)
      menuRef.current?.querySelector<HTMLButtonElement>(`[data-ctx-idx="${next}"]`)?.focus({ preventScroll: true })
      return
    }
    if (e.key === 'End') {
      e.preventDefault()
      const next = enabledIndices[enabledIndices.length - 1]!
      setActiveIdx(next)
      menuRef.current?.querySelector<HTMLButtonElement>(`[data-ctx-idx="${next}"]`)?.focus({ preventScroll: true })
      return
    }
    if (e.key === 'Tab') {
      e.preventDefault()
      onClose()
    }
  }

  if (!open || (!isSheet && !anchor) || normalized.length === 0) return null

  if (isSheet) {
    const resolvedCancel = cancelLabel ?? (typeof document !== 'undefined' && document.documentElement.lang?.startsWith('en') ? 'Cancel' : '取消')
    const sheet = (
      <div
        className="ctx-sheet-backdrop"
        data-testid={`${testId}-backdrop`}
        onClick={onClose}
        onContextMenu={(e) => { e.preventDefault(); e.stopPropagation() }}
      >
        <div
          ref={menuRef}
          className="ctx-sheet"
          role="menu"
          tabIndex={-1}
          aria-label={ariaLabel ?? title}
          data-testid={testId}
          data-context-menu="open"
          data-context-sheet="true"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={handleKeyDown}
        >
          <div className="ctx-sheet-grab" aria-hidden />
          {(title || subtitle) && (
            <div className="ctx-sheet-head">
              {title && <div className="ctx-sheet-title clamp-1">{title}</div>}
              {subtitle && <div className="ctx-sheet-sub clamp-1">{subtitle}</div>}
            </div>
          )}
          <div className="ctx-sheet-list">
            {normalized.map((entry, idx) => {
              if (entry.kind === 'separator') {
                return <div key={entry.id ?? `sep-${idx}`} className="ctx-sheet-sep" role="separator" />
              }
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="menuitem"
                  data-ctx-idx={idx}
                  data-ctx-id={entry.id}
                  className={cx('ctx-sheet-item', entry.danger && 'is-danger')}
                  disabled={entry.disabled}
                  title={entry.title}
                  onClick={(e) => {
                    e.stopPropagation()
                    if (entry.disabled) return
                    onClose()
                    entry.onSelect()
                  }}
                >
                  {entry.icon && <span className="ctx-sheet-ic" aria-hidden>{entry.icon}</span>}
                  <span className="ctx-sheet-label">{entry.label}</span>
                </button>
              )
            })}
          </div>
          <button type="button" className="ctx-sheet-cancel" onClick={onClose}>
            {resolvedCancel}
          </button>
        </div>
      </div>
    )
    return typeof document !== 'undefined' ? createPortal(sheet, document.body) : sheet
  }

  const menu = (
    <div
      ref={menuRef}
      className="ctx-menu"
      role="menu"
      tabIndex={-1}
      aria-label={ariaLabel}
      data-testid={testId}
      data-context-menu="open"
      style={{
        minWidth,
        ...(pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' }),
      }}
      onKeyDown={handleKeyDown}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation() }}
    >
      {normalized.map((entry, idx) => {
        if (entry.kind === 'separator') {
          return <div key={entry.id ?? `sep-${idx}`} className="ctx-menu-sep" role="separator" />
        }
        return (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            data-ctx-idx={idx}
            data-ctx-id={entry.id}
            className={cx('ctx-menu-item', entry.danger && 'is-danger', activeIdx === idx && 'is-active')}
            disabled={entry.disabled}
            title={entry.title}
            onMouseEnter={() => { if (!entry.disabled) setActiveIdx(idx) }}
            onClick={(e) => {
              e.stopPropagation()
              if (entry.disabled) return
              onClose()
              entry.onSelect()
            }}
          >
            {entry.icon && <span className="ctx-menu-ic" aria-hidden>{entry.icon}</span>}
            <span className="ctx-menu-label">{entry.label}</span>
            {entry.shortcut && <kbd className="kbd kbd-always ctx-menu-shortcut">{entry.shortcut}</kbd>}
          </button>
        )
      })}
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(menu, document.body) : menu
}
