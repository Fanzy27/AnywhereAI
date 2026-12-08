import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { triggerHaptic } from '../lib/native'
import { cx } from './index'

export const EDGE_SWIPE_ZONE_PX = 24

export function shouldStartEdgeSwipe({
  clientX,
  touchCount,
  edgePx = EDGE_SWIPE_ZONE_PX,
}: {
  clientX: number
  touchCount: number
  edgePx?: number
}): boolean {
  return touchCount === 1 && clientX >= 0 && clientX <= edgePx
}

export function shouldCommitSwipeBack({
  dx,
  width,
  velocityPxPerMs = 0,
}: {
  dx: number
  width: number
  velocityPxPerMs?: number
}): boolean {
  if (dx <= 0 || width <= 0) return false
  if (dx > width * 0.33) return true
  return dx > 48 && velocityPxPerMs > 0.45
}

export function isInsideHScroll(target: EventTarget | null, boundary: HTMLElement | null): boolean {
  let node = target instanceof HTMLElement ? target : null
  while (node && node !== boundary) {
    if (node.scrollWidth > node.clientWidth + 1) {
      const ox = window.getComputedStyle(node).overflowX
      if (ox === 'auto' || ox === 'scroll') return true
    }
    node = node.parentElement
  }
  return false
}

/**
 * Shared left-edge swipe-right back container for mobile pushed pages.
 * - `mode="push"`: full-screen pushed overlay layer (`.ph-push`, used in Chat).
 * - `mode="inline"`: wraps an existing phone detail page (Docs, Settings subpages, Calendar, Sources, Console, Inbox detail)
 *   without breaking its own scroll or sticky header layout.
 */
export function SwipeBackLayer({
  children,
  onBack,
  pushKey,
  active = true,
  mode = 'inline',
  className,
  shouldYield = isInsideHScroll,
}: {
  children: ReactNode
  onBack: () => void
  pushKey?: string
  active?: boolean
  mode?: 'push' | 'inline'
  className?: string
  shouldYield?: (target: EventTarget | null, boundary: HTMLElement | null) => boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const backRef = useRef(onBack)
  backRef.current = onBack

  // Slide-in entrance animation only for pushed overlay layers
  useLayoutEffect(() => {
    if (mode !== 'push' || !pushKey) return
    const el = ref.current
    if (!el || typeof window === 'undefined' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    el.classList.remove('is-entering')
    void el.offsetWidth
    el.classList.add('is-entering')
    const done = () => el.classList.remove('is-entering')
    el.addEventListener('animationend', done, { once: true })
    return () => el.removeEventListener('animationend', done)
  }, [mode, pushKey])

  useEffect(() => {
    if (!active) return
    const el = ref.current
    if (!el) return
    let startX = 0
    let startY = 0
    let startTs = 0
    let dx = 0
    let tracking = false
    let decided = false
    let commitTimer: number | null = null

    const width = () => el.getBoundingClientRect().width || window.innerWidth || 390
    const clearStyles = () => {
      el.style.transform = ''
      el.style.transition = ''
      el.classList.remove('is-dragging', 'is-edge-swiping')
      el.parentElement?.style.removeProperty('--ph-push-progress')
    }
    const setX = (x: number, anim: boolean) => {
      el.style.transition = anim ? 'transform .28s cubic-bezier(.32,.72,0,1)' : 'none'
      el.style.transform = x > 0 ? `translate3d(${x}px,0,0)` : ''
      el.parentElement?.style.setProperty('--ph-push-progress', String(Math.min(1, x / width())))
    }
    const onStart = (e: TouchEvent) => {
      const p = e.touches[0]
      if (!p || !shouldStartEdgeSwipe({ clientX: p.clientX, touchCount: e.touches.length })) return
      if (shouldYield(e.target, el)) return
      if (commitTimer !== null) {
        window.clearTimeout(commitTimer)
        commitTimer = null
      }
      startX = p.clientX
      startY = p.clientY
      startTs = Date.now()
      dx = 0
      tracking = true
      decided = false
    }

    const onMove = (e: TouchEvent) => {
      if (!tracking) return
      const p = e.touches[0]
      if (!p) return
      const x = p.clientX - startX
      const y = p.clientY - startY
      if (!decided) {
        if (Math.abs(x) < 6 && Math.abs(y) < 6) return
        decided = true
        if (Math.abs(y) > Math.abs(x) || x < 0) {
          tracking = false
          return
        }
        el.classList.add('is-dragging')
        if (mode === 'inline') el.classList.add('is-edge-swiping')
      }
      dx = Math.max(0, x)
      if (e.cancelable) e.preventDefault()
      setX(dx, false)
    }

    const onEnd = (cancelled = false) => {
      if (!tracking) return
      tracking = false
      el.classList.remove('is-dragging')
      if (!decided) return
      const elapsed = Math.max(1, Date.now() - startTs)
      const velocity = dx / elapsed
      if (!cancelled && shouldCommitSwipeBack({ dx, width: width(), velocityPxPerMs: velocity })) {
        triggerHaptic('light')
        setX(width(), true)
        commitTimer = window.setTimeout(() => {
          commitTimer = null
          backRef.current()
          clearStyles()
        }, 240)
      } else {
        setX(0, true)
        commitTimer = window.setTimeout(() => {
          commitTimer = null
          clearStyles()
        }, 280)
      }
    }

    const handleEnd = () => onEnd(false)
    const handleCancel = () => onEnd(true)

    el.addEventListener('touchstart', onStart, { passive: true })
    el.addEventListener('touchmove', onMove, { passive: false })
    el.addEventListener('touchend', handleEnd)
    el.addEventListener('touchcancel', handleCancel)
    return () => {
      if (commitTimer !== null) window.clearTimeout(commitTimer)
      el.removeEventListener('touchstart', onStart)
      el.removeEventListener('touchmove', onMove)
      el.removeEventListener('touchend', handleEnd)
      el.removeEventListener('touchcancel', handleCancel)
      clearStyles()
    }
  }, [active, mode])

  return (
    <div
      ref={ref}
      className={cx(mode === 'push' ? 'ph-push' : 'swipe-back-inline', className)}
      data-swipe-back={active ? 'on' : 'off'}
    >
      {children}
    </div>
  )
}
