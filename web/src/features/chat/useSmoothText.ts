/**
 * Smooth progressive text reveal powered by Orca's shared per-window reveal scheduler (`engine/reveal.ts`, MIT).
 *
 * Improvements over the old per-component rAF loop:
 *  - Advances on word boundaries (Latin) and character boundaries (CJK/spaceless scripts) instead of slicing mid-word.
 *  - Shares one rAF clock across all streaming messages/subagents in the window so multiple streams never contend.
 *  - Yields to pending user keystrokes/clicks (`navigator.scheduling.isInputPending()`) so typing stays buttery smooth.
 */
import { useEffect, useRef, useState } from 'react'
import {
  advanceText,
  arriveText,
  CHAT_TEXT_REVEAL_DELAY_MS,
  sharedRevealClock,
  type TextRevealState,
} from './engine/reveal'

let cachedReducedMotion: boolean | null = null
function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  if (cachedReducedMotion === null) {
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)')
    cachedReducedMotion = mql?.matches === true
    mql?.addEventListener?.('change', (ev) => { cachedReducedMotion = ev.matches })
  }
  return cachedReducedMotion
}

export function useSmoothText(target: string, active: boolean, enabled = true): string {
  const smooth = enabled && !prefersReducedMotion() && target.length <= 40_000
  const clockRef = useRef<ReturnType<typeof sharedRevealClock> | null>(null)
  const stateRef = useRef<TextRevealState>({ source: target, shown: target.length, arrivals: [] })
  const handleRef = useRef(0)
  const mountedRef = useRef(true)
  const [shownLen, setShownLen] = useState(target.length)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (handleRef.current && clockRef.current) {
        clockRef.current.cancel(handleRef.current)
        handleRef.current = 0
      }
    }
  }, [])

  useEffect(() => {
    const clock = (clockRef.current ??= sharedRevealClock())
    const now = clock.now()

    if (!active || !smooth || typeof window === 'undefined' || window.document.hidden) {
      if (handleRef.current) {
        clock.cancel(handleRef.current)
        handleRef.current = 0
      }
      stateRef.current = { source: target, shown: target.length, arrivals: [] }
      setShownLen((prev) => (prev === target.length ? prev : target.length))
      return
    }

    const nextState = arriveText(stateRef.current, target, now)
    stateRef.current = nextState
    if (nextState.shown >= nextState.source.length) {
      if (handleRef.current) {
        clock.cancel(handleRef.current)
        handleRef.current = 0
      }
      setShownLen((prev) => (prev === nextState.source.length ? prev : nextState.source.length))
      return
    }

    // Keep an existing scheduled rAF handle alive across rapid delta bursts instead of cancelling/re-arming timers per delta.
    if (handleRef.current) return
    const step = () => {
      handleRef.current = 0
      if (!mountedRef.current) return
      const cur = advanceText(stateRef.current, clock.now(), CHAT_TEXT_REVEAL_DELAY_MS)
      stateRef.current = cur
      setShownLen((prev) => (prev === cur.shown ? prev : cur.shown))
      if (cur.shown < cur.source.length) {
        handleRef.current = clock.request(step)
      }
    }
    handleRef.current = clock.request(step)
  }, [target, active, smooth])

  return active && smooth && shownLen < target.length ? target.slice(0, shownLen) : target
}
