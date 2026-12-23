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
    setPos({
      left: Math.min(Math.max(pad, menu.x), maxLeft),
      top: Math.min(Math.max(pad, menu.y), maxTop),
    })
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const onPointerDown = (ev: PointerEvent) => {
      if (!ref.current?.contains(ev.target as Node)) onClose()
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        ev.stopImmediatePropagation()
        onClose()
      } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault()
        const btns = [...(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])]
        if (btns.length === 0) return
        const idx = btns.indexOf(document.activeElement as HTMLButtonElement)
        const next = idx < 0
          ? (ev.key === 'ArrowDown' ? 0 : btns.length - 1)
          : (idx + (ev.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length
        btns[next]?.focus()
      }
    }
    const onScroll = () => onClose()
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onScroll)
    window.addEventListener('blur', onScroll)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onScroll)
      window.removeEventListener('blur', onScroll)
    }
  }, [menu, onClose])

  if (!menu || menu.items.length === 0 || typeof document === 'undefined') return null

  return createPortal(
    <div
      ref={ref}
      role="menu"
      className="aa-file-ctx-menu"
      data-testid="file-context-menu"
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
