import { useEffect, useRef, useState, type CSSProperties, type TouchEvent as ReactTouchEvent } from 'react'
import { triggerHaptic } from '../lib/native'

/** SHELL-06: Reusable swipe-down-to-close gesture for phone bottom sheets (distance OR velocity threshold + touchCancel reset). */
export function useSheetDragToClose(active: boolean, onClose: () => void) {
  const [dragY, setDragY] = useState(0)
  const startRef = useRef<{ y: number; at: number } | null>(null)
  const dragYRef = useRef(0)
  dragYRef.current = dragY

  useEffect(() => {
    if (!active) {
      setDragY(0)
      startRef.current = null
    }
  }, [active])

  const onTouchStart = (e: ReactTouchEvent) => {
    const y = e.touches[0]?.clientY
    if (y === undefined) return
    startRef.current = { y, at: Date.now() }
  }

  const onTouchMove = (e: ReactTouchEvent) => {
    const s = startRef.current
    const y = e.touches[0]?.clientY
    if (!s || y === undefined) return
    const dy = y - s.y
    setDragY(dy > 0 ? dy : 0)
  }

  const reset = () => {
    setDragY(0)
    startRef.current = null
  }

  const onTouchEnd = () => {
    const s = startRef.current
    const dy = dragYRef.current
    const dt = s ? Math.max(1, Date.now() - s.at) : 999
    const velocity = dy / dt
    reset()
    if (dy > 72 || (dy > 28 && velocity > 0.5)) {
      triggerHaptic('light')
      onClose()
    }
  }

  return {
    dragY,
    sheetStyle: dragY > 0 ? ({ transform: `translate3d(0, ${dragY}px, 0)`, transition: 'none' } as CSSProperties) : undefined,
    handleProps: { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel: reset },
  }
}
