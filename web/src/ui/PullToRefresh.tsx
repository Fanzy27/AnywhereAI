import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowDown, RefreshCw } from 'lucide-react'
import { triggerHaptic } from '../lib/native'
import { cx } from './index'

export const PTR_THRESHOLD_PX = 56
export const PTR_MAX_PULL_PX = 88

export function computePullDistance(rawDy: number, maxPull: number = PTR_MAX_PULL_PX): number {
  if (rawDy <= 0) return 0
  // Diminishing rubber-band resistance
  return Math.min(maxPull, Math.round(rawDy * 0.48))
}

export function shouldTriggerRefresh(pullDistance: number, threshold: number = PTR_THRESHOLD_PX): boolean {
  return pullDistance >= threshold
}

function findScrollTop(el: HTMLElement | null): number {
  let node: HTMLElement | null = el
  while (node && node !== document.body) {
    if (node.scrollTop > 0) return node.scrollTop
    const oy = window.getComputedStyle(node).overflowY
    if ((oy === 'auto' || oy === 'scroll') && node.scrollHeight > node.clientHeight + 2) {
      return node.scrollTop
    }
    node = node.parentElement
  }
  return window.scrollY || document.documentElement.scrollTop || 0
}

/**
 * Lightweight touch Pull-to-Refresh wrapper for mobile roots (Docs, Inbox, etc.).
 * Engages strictly when scrollTop <= 1 and user pulls downward vertically.
 */
export function PullToRefresh({
  enabled = true,
  onRefresh,
  pullLabel,
  releaseLabel,
  refreshingLabel,
  className,
  children,
}: {
  enabled?: boolean
  onRefresh: () => Promise<void> | void
  pullLabel: string
  releaseLabel: string
  refreshingLabel: string
  className?: string
  children: ReactNode
}) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const onRefreshRef = useRef(onRefresh)
  onRefreshRef.current = onRefresh
  const [pull, setPull] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const stateRef = useRef<{
    tracking: boolean
    startX: number
    startY: number
    decided: boolean
    armed: boolean
    pull: number
  }>({ tracking: false, startX: 0, startY: 0, decided: false, armed: false, pull: 0 })

  useEffect(() => {
    if (!enabled) return
    const el = wrapRef.current
    if (!el) return

    const onStart = (e: TouchEvent) => {
      if (refreshing) return
      const p = e.touches[0]
      if (!p || e.touches.length > 1) return
      if (findScrollTop(e.target instanceof HTMLElement ? e.target : el) > 1) return
      stateRef.current = {
        tracking: true,
        startX: p.clientX,
        startY: p.clientY,
        decided: false,
        armed: false,
        pull: 0,
      }
    }

    const onMove = (e: TouchEvent) => {
      const st = stateRef.current
      if (!st.tracking || refreshing) return
      const p = e.touches[0]
      if (!p) return
      const dx = p.clientX - st.startX
      const dy = p.clientY - st.startY
      if (!st.decided) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return
        st.decided = true
        if (dy <= 0 || Math.abs(dx) > dy * 0.85) {
          st.tracking = false
          return
        }
      }
      if (dy <= 0) {
        st.pull = 0
        setPull(0)
        return
      }
      const dist = computePullDistance(dy)
      const nowArmed = shouldTriggerRefresh(dist)
      if (nowArmed && !st.armed) {
        st.armed = true
        triggerHaptic('light')
      } else if (!nowArmed && st.armed) {
        st.armed = false
      }
      st.pull = dist
      setPull(dist)
    }

    const finish = (cancelled = false) => {
      const st = stateRef.current
      if (!st.tracking) return
      st.tracking = false
      const dist = st.pull
      st.pull = 0
      st.armed = false
      if (!cancelled && shouldTriggerRefresh(dist)) {
        setRefreshing(true)
        setPull(44)
        let done = false
        const settle = () => {
          if (done) return
          done = true
          setRefreshing(false)
          setPull(0)
        }
        const safety = window.setTimeout(settle, 4000)
        Promise.resolve()
          .then(() => onRefreshRef.current())
          .catch(() => undefined)
          .finally(() => {
            window.clearTimeout(safety)
            window.setTimeout(settle, 240)
          })
      } else {
        setPull(0)
      }
    }

    const onEnd = () => finish(false)
    const onCancel = () => finish(true)

    el.addEventListener('touchstart', onStart, { passive: true })
    el.addEventListener('touchmove', onMove, { passive: true })
    el.addEventListener('touchend', onEnd)
    el.addEventListener('touchcancel', onCancel)
    return () => {
      el.removeEventListener('touchstart', onStart)
      el.removeEventListener('touchmove', onMove)
      el.removeEventListener('touchend', onEnd)
      el.removeEventListener('touchcancel', onCancel)
    }
  }, [enabled, refreshing])

  if (!enabled) return <>{children}</>

  const ready = shouldTriggerRefresh(pull)
  const visible = pull > 4 || refreshing
  return (
    <div ref={wrapRef} className={cx('ptr-wrap', className)} data-ptr="on">
      <div
        className={cx('ptr-indicator', visible && 'is-visible', ready && 'is-ready', refreshing && 'is-refreshing')}
        style={{ height: visible ? Math.max(refreshing ? 40 : 0, pull) : 0 }}
        aria-live="polite"
      >
        <span className="ptr-pill">
          {refreshing ? (
            <RefreshCw size={14} className="ptr-spin" aria-hidden />
          ) : (
            <ArrowDown size={14} className={cx('ptr-arrow', ready && 'is-flipped')} aria-hidden />
          )}
          <span>{refreshing ? refreshingLabel : ready ? releaseLabel : pullLabel}</span>
        </span>
      </div>
      {children}
    </div>
  )
}
