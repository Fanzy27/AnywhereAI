import { useEffect, useRef, useState, type ReactNode } from 'react'
import { triggerHaptic } from '../lib/native'
import { EDGE_SWIPE_ZONE_PX } from './SwipeBackLayer'
import { cx } from './index'

export interface SwipeAction {
  id: string
  label: string
  icon?: ReactNode
  tone?: 'accent' | 'ok' | 'danger' | 'neutral'
  onSelect: () => void
}

export function resolveSwipeOffset({
  dx,
  dy,
  startOffset,
  maxReveal,
  lockedAxis,
}: {
  dx: number
  dy: number
  startOffset: number
  maxReveal: number
  lockedAxis: 'none' | 'x' | 'y'
}): { axis: 'none' | 'x' | 'y'; offset: number } {
  let axis = lockedAxis
  if (axis === 'none') {
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return { axis: 'none', offset: startOffset }
    if (Math.abs(dx) > Math.abs(dy) * 1.35) {
      // Only lock horizontal swipe when swiping left from closed, or dragging while already open
      if (startOffset > 0 || dx < 0) axis = 'x'
      else return { axis: 'y', offset: startOffset }
    } else {
      return { axis: 'y', offset: startOffset }
    }
  }
  if (axis !== 'x') return { axis, offset: startOffset }
  // Offset is positive when revealed (content shifted left by `-offset`)
  const raw = startOffset - dx
  if (raw <= 0) return { axis: 'x', offset: 0 }
  if (raw <= maxReveal) return { axis: 'x', offset: raw }
  // Soft resistance beyond maxReveal
  const extra = (raw - maxReveal) * 0.25
  return { axis: 'x', offset: Math.min(maxReveal + 24, maxReveal + extra) }
}

export function shouldSnapOpen({
  offset,
  maxReveal,
  velocityPxPerMs = 0,
}: {
  offset: number
  maxReveal: number
  velocityPxPerMs?: number
}): boolean {
  if (maxReveal <= 0) return false
  if (velocityPxPerMs > 0.45 && offset > 24) return true
  if (velocityPxPerMs < -0.45) return false
  return offset >= maxReveal * 0.45
}

const ACTION_WIDTH_PX = 72
let closeOtherSwipeRow: (() => void) | null = null

/**
 * Touch-friendly swipe-left row revealing quick action buttons (e.g. Pin/Archive, Done/Delete, Approve/Dismiss).
 * Never interferes with left-edge swipe-back (ignores touches starting within `<= 24px` of left edge)
 * or vertical page scrolling.
 */
export function SwipeActionRow({
  enabled = true,
  actions,
  className,
  children,
}: {
  enabled?: boolean
  actions: SwipeAction[]
  className?: string
  children: ReactNode
}) {
  const [offset, setOffset] = useState(0)
  const [dragging, setDragging] = useState(false)
  const offsetRef = useRef(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const stateRef = useRef<{
    tracking: boolean
    startX: number
    startY: number
    startTs: number
    startOffset: number
    axis: 'none' | 'x' | 'y'
    moved: boolean
  }>({ tracking: false, startX: 0, startY: 0, startTs: 0, startOffset: 0, axis: 'none', moved: false })

  const active = enabled && actions.length > 0
  const maxReveal = actions.length * ACTION_WIDTH_PX

  const close = () => {
    offsetRef.current = 0
    setOffset(0)
    setDragging(false)
  }

  // Close when tapping outside while open
  useEffect(() => {
    if (offset <= 0) return
    const onPointerDown = (e: Event) => {
      const target = e.target as Node | null
      if (target && rootRef.current?.contains(target)) return
      close()
    }
    document.addEventListener('touchstart', onPointerDown, { passive: true })
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('touchstart', onPointerDown)
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [offset])

  if (!active) return <>{children}</>

  return (
    <div
      ref={rootRef}
      className={cx('swipe-row', offset > 0 && 'is-open', dragging && 'is-dragging', className)}
      data-swipe-row="on"
    >
      <div className="swipe-row-actions" style={{ width: maxReveal }} aria-hidden={offset <= 0}>
        {actions.map((a) => (
          <button
            key={a.id}
            type="button"
            className={cx('swipe-row-btn', `tone-${a.tone || 'neutral'}`)}
            style={{ width: ACTION_WIDTH_PX }}
            tabIndex={offset > 0 ? 0 : -1}
            onClick={(e) => {
              e.stopPropagation()
              triggerHaptic('light')
              close()
              a.onSelect()
            }}
          >
            {a.icon && <span className="swipe-row-ico" aria-hidden>{a.icon}</span>}
            <span>{a.label}</span>
          </button>
        ))}
      </div>
      <div
        className="swipe-row-content"
        style={{
          transform: offset > 0 ? `translate3d(${-offset}px, 0, 0)` : undefined,
        }}
        onTouchStart={(e) => {
          const p = e.touches[0]
          if (!p || e.touches.length > 1) return
          if (offsetRef.current === 0 && (e.target as HTMLElement | null)?.closest?.('[role="checkbox"], .check, input[type="checkbox"]')) return
          if (p.clientX <= EDGE_SWIPE_ZONE_PX && offsetRef.current === 0) return
          stateRef.current = {
            tracking: true,
            startX: p.clientX,
            startY: p.clientY,
            startTs: Date.now(),
            startOffset: offsetRef.current,
            axis: 'none',
            moved: false,
          }
        }}
        onTouchMove={(e) => {
          const st = stateRef.current
          if (!st.tracking) return
          const p = e.touches[0]
          if (!p) return
          const dx = p.clientX - st.startX
          const dy = p.clientY - st.startY
          const next = resolveSwipeOffset({
            dx,
            dy,
            startOffset: st.startOffset,
            maxReveal,
            lockedAxis: st.axis,
          })
          st.axis = next.axis
          if (next.axis === 'y') {
            st.tracking = false
            return
          }
          if (next.axis === 'x') {
            if (!st.moved) {
              st.moved = true
              setDragging(true)
              if (closeOtherSwipeRow && closeOtherSwipeRow !== close) closeOtherSwipeRow()
              closeOtherSwipeRow = close
            }
            offsetRef.current = next.offset
            setOffset(next.offset)
          }
        }}
        onTouchEnd={() => {
          const st = stateRef.current
          if (!st.tracking) return
          st.tracking = false
          setDragging(false)
          if (!st.moved) return
          const elapsed = Math.max(1, Date.now() - st.startTs)
          const velocity = (offsetRef.current - st.startOffset) / elapsed
          const open = shouldSnapOpen({ offset: offsetRef.current, maxReveal, velocityPxPerMs: velocity })
          if (open && st.startOffset === 0) triggerHaptic('light')
          const snapped = open ? maxReveal : 0
          offsetRef.current = snapped
          setOffset(snapped)
          if (!open && closeOtherSwipeRow === close) closeOtherSwipeRow = null
        }}
        onTouchCancel={() => {
          stateRef.current.tracking = false
          setDragging(false)
          offsetRef.current = 0
          setOffset(0)
        }}
        onClickCapture={(e) => {
          // If row is revealed, tapping its body closes it instead of opening detail
          if (offsetRef.current > 0) {
            e.preventDefault()
            e.stopPropagation()
            close()
          }
        }}
      >
        {children}
      </div>
    </div>
  )
}
