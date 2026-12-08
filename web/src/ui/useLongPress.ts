/**
 * Cross-platform long-press helper for touch / pen interactions on Mobile (Web + Capacitor iOS/Android).
 *
 * Guarantees:
 * - Zero interference with desktop mouse clicks or drag/selection (only listens to `touch` / `pen` pointers).
 * - Cancels automatically when pointer moves beyond `moveThresholdPx` (default 10px) so scrolling stays fluid.
 * - Fires haptic feedback (`triggerHaptic('medium')`) and suppresses the trailing click/tap after release
 *   so long-pressing a card or row never accidentally navigates into it.
 */
import { useCallback, useEffect, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { triggerHaptic } from '../lib/native'

export const DEFAULT_LONG_PRESS_DELAY_MS = 480
export const DEFAULT_LONG_PRESS_MOVE_PX = 10
export const LONG_PRESS_CLICK_SUPPRESS_MS = 650

export interface LongPressTriggerInfo {
  x: number
  y: number
  rect: { top: number; bottom: number; left: number; right: number; width: number; height: number }
}

/** Pure distance check — unit-testable without DOM. */
export function shouldCancelLongPress(
  startX: number,
  startY: number,
  curX: number,
  curY: number,
  thresholdPx = DEFAULT_LONG_PRESS_MOVE_PX,
): boolean {
  const dx = curX - startX
  const dy = curY - startY
  return dx * dx + dy * dy > thresholdPx * thresholdPx
}

/** True when a synthetic click arrives immediately after a long-press trigger and must be suppressed. */
export function shouldSuppressPostLongPressClick(
  lastTriggeredAt: number | null,
  now: number,
  windowMs = LONG_PRESS_CLICK_SUPPRESS_MS,
): boolean {
  return lastTriggeredAt !== null && now - lastTriggeredAt >= 0 && now - lastTriggeredAt <= windowMs
}

export function useLongPress(
  onTrigger: (info: LongPressTriggerInfo) => void,
  opts?: {
    delayMs?: number
    moveThresholdPx?: number
    disabled?: boolean
  },
) {
  const delayMs = opts?.delayMs ?? DEFAULT_LONG_PRESS_DELAY_MS
  const moveThresholdPx = opts?.moveThresholdPx ?? DEFAULT_LONG_PRESS_MOVE_PX
  const disabled = opts?.disabled ?? false

  const triggerRef = useRef(onTrigger)
  triggerRef.current = onTrigger

  const timerRef = useRef<number | null>(null)
  const startRef = useRef<{ pointerId: number; x: number; y: number } | null>(null)
  const lastFiredAtRef = useRef<number | null>(null)

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    startRef.current = null
  }, [])

  useEffect(() => clear, [clear])

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (disabled) return
      if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return
      clear()
      const target = e.currentTarget
      const x = e.clientX
      const y = e.clientY
      startRef.current = { pointerId: e.pointerId, x, y }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        startRef.current = null
        lastFiredAtRef.current = Date.now()
        triggerHaptic('medium')
        const r = target.getBoundingClientRect()
        triggerRef.current({
          x,
          y,
          rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height },
        })
      }, delayMs)
    },
    [clear, delayMs, disabled],
  )

  const onPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      const s = startRef.current
      if (!s || s.pointerId !== e.pointerId) return
      if (shouldCancelLongPress(s.x, s.y, e.clientX, e.clientY, moveThresholdPx)) {
        clear()
      }
    },
    [clear, moveThresholdPx],
  )

  const onPointerEnd = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (startRef.current?.pointerId === e.pointerId) clear()
    },
    [clear],
  )

  const onClickCapture = useCallback((e: ReactMouseEvent<HTMLElement>) => {
    if (shouldSuppressPostLongPressClick(lastFiredAtRef.current, Date.now())) {
      lastFiredAtRef.current = null
      e.preventDefault()
      e.stopPropagation()
    }
  }, [])

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: onPointerEnd,
    onPointerCancel: onPointerEnd,
    onClickCapture,
  }
}

/**
 * Factory for attaching touch/pen long-press handlers inside a `.map()` list without needing a wrapper component
 * per row. Maintains one shared active timer per list via a single hook call.
 */
export function useListLongPress<T>(
  onTrigger: (item: T, info: LongPressTriggerInfo) => void,
  opts?: {
    delayMs?: number
    moveThresholdPx?: number
    disabled?: boolean
  },
) {
  const delayMs = opts?.delayMs ?? DEFAULT_LONG_PRESS_DELAY_MS
  const moveThresholdPx = opts?.moveThresholdPx ?? DEFAULT_LONG_PRESS_MOVE_PX
  const disabled = opts?.disabled ?? false

  const triggerRef = useRef(onTrigger)
  triggerRef.current = onTrigger

  const timerRef = useRef<number | null>(null)
  const startRef = useRef<{ pointerId: number; x: number; y: number } | null>(null)
  const lastFiredAtRef = useRef<number | null>(null)

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    startRef.current = null
  }, [])

  useEffect(() => clear, [clear])

  const bind = useCallback(
    (item: T) => ({
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        if (disabled) return
        if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return
        clear()
        const target = e.currentTarget
        const x = e.clientX
        const y = e.clientY
        startRef.current = { pointerId: e.pointerId, x, y }
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null
          startRef.current = null
          lastFiredAtRef.current = Date.now()
          triggerHaptic('medium')
          const r = target.getBoundingClientRect()
          triggerRef.current(item, {
            x,
            y,
            rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height },
          })
        }, delayMs)
      },
      onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
        const s = startRef.current
        if (!s || s.pointerId !== e.pointerId) return
        if (shouldCancelLongPress(s.x, s.y, e.clientX, e.clientY, moveThresholdPx)) clear()
      },
      onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
        if (startRef.current?.pointerId === e.pointerId) clear()
      },
      onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => {
        if (startRef.current?.pointerId === e.pointerId) clear()
      },
      onClickCapture: (e: ReactMouseEvent<HTMLElement>) => {
        if (shouldSuppressPostLongPressClick(lastFiredAtRef.current, Date.now())) {
          lastFiredAtRef.current = null
          e.preventDefault()
          e.stopPropagation()
        }
      },
    }),
    [clear, delayMs, disabled, moveThresholdPx],
  )

  return { bind, cancel: clear }
}
