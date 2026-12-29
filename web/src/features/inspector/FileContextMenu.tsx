/**
 * Lightweight, keyboard-accessible floating context menu for File Explorer rows,
 * File Hub items, Changes diff rows, and Git Worktree items.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { cx } from '../../ui'

export interface FileContextMenuItem {
  id: string
  label: string
  hint?: string
  icon?: ReactNode
  disabled?: boolean
  separatorBefore?: boolean
  onSelect: () => void
}

export interface FileContextMenuState {
  x: number
  y: number
  items: FileContextMenuItem[]
  /** Horizontal alignment relative to `x` (`left` = standard context menu, `right` = anchored dropdown under a right-aligned button). */
  align?: 'left' | 'right'
  /** Optional trigger element that owns toggle-click handling (clicks on it won't bounce-close/reopen via pointerdown). */
  anchorEl?: HTMLElement | null
  /** Visual variant (`popover` uses slightly roomier rounded dropdown styling for toolbar `⋮` menus). */
  variant?: 'context' | 'popover'
  /** Optional extra testid attribute (`data-menu-id`) alongside `data-testid="file-context-menu"`. */
  menuId?: string
}

export function FileContextMenu({
  menu,
  onClose,
}: {
  menu: FileContextMenuState | null
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>(() => ({
    left: menu?.x ?? 0,
    top: menu?.y ?? 0,
  }))

  useLayoutEffect(() => {
    if (!menu) return
    const pad = 8
    const el = ref.current
    const w = el?.offsetWidth || 210
    const h = el?.offsetHeight || 140
    const maxLeft = Math.max(pad, window.innerWidth - w - pad)
    const maxTop = Math.max(pad, window.innerHeight - h - pad)
    const desiredLeft = menu.align === 'right' ? menu.x - w : menu.x
    setPos({
      left: Math.min(Math.max(pad, desiredLeft), maxLeft),
      top: Math.min(Math.max(pad, menu.y), maxTop),
    })
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null
      if (target && ref.current?.contains(target)) return
      if (target && menu.anchorEl?.contains(target)) return
      onClose()
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        ev.stopImmediatePropagation()
        onClose()
        if (menu.anchorEl && typeof menu.anchorEl.focus === 'function' && menu.anchorEl.isConnected) {
          menu.anchorEl.focus()
        }
      } else if (ev.key === 'Tab') {
        onClose()
      } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Home' || ev.key === 'End') {
        ev.preventDefault()
        const btns = [...(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])]
        if (btns.length === 0) return
        if (ev.key === 'Home') { btns[0]?.focus(); return }
        if (ev.key === 'End') { btns[btns.length - 1]?.focus(); return }
        const idx = btns.indexOf(document.activeElement as HTMLButtonElement)
        const next = idx < 0
          ? (ev.key === 'ArrowDown' ? 0 : btns.length - 1)
          : (idx + (ev.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length
        btns[next]?.focus()
      }
    }
    const onDismiss = () => onClose()
    const onScroll = (ev: Event) => {
      const target = ev.target as Node | null
      if (target && ref.current?.contains(target)) return
      onClose()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onDismiss)
    window.addEventListener('blur', onDismiss)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onDismiss)
      window.removeEventListener('blur', onDismiss)
    }
  }, [menu, onClose])

  if (!menu || menu.items.length === 0 || typeof document === 'undefined') return null

  return createPortal(
    <div
      ref={ref}
      role="menu"
      className={cx('aa-file-ctx-menu', menu.variant === 'popover' && 'is-popover')}
      data-testid="file-context-menu"
      data-menu-id={menu.menuId}
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.items.map((item) => (
        <div key={item.id}>
          {item.separatorBefore && <div className="aa-file-ctx-sep" role="separator" />}
          <button
            type="button"
            role="menuitem"
            data-testid={`file-ctx-${item.id}`}
            className={cx('aa-file-ctx-item', item.disabled && 'is-disabled')}
            disabled={item.disabled}
            title={item.hint || item.label}
            onClick={() => {
              onClose()
              item.onSelect()
            }}
          >
            {item.icon && <span className="aa-file-ctx-ic" aria-hidden>{item.icon}</span>}
            <span className="aa-file-ctx-label">{item.label}</span>
          </button>
        </div>
      ))}
    </div>,
    document.body,
  )
}
