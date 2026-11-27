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

export function useSmoothText(target: string, active: boolean, enabled = true): string {
  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true
  const smooth = enabled && !reduced && target.length <= 40_000
  const clockRef = useRef<ReturnType<typeof sharedRevealClock> | null>(null)
  const stateRef = useRef<TextRevealState>({ source: target, shown: target.length, arrivals: [] })
  const [shownLen, setShownLen] = useState(target.length)

  useEffect(() => {
    const clock = (clockRef.current ??= sharedRevealClock())
    const now = clock.now()

    if (!active || !smooth || typeof window === 'undefined' || window.document.hidden) {
      stateRef.current = { source: target, shown: target.length, arrivals: [] }
      setShownLen(target.length)
      return
    }

    const nextState = arriveText(stateRef.current, target, now)
    stateRef.current = nextState
    if (nextState.shown >= nextState.source.length) {
      setShownLen(nextState.source.length)
      return
    }

    let handle = 0
    let stopped = false
    const step = () => {
      if (stopped) return
      const cur = advanceText(stateRef.current, clock.now(), CHAT_TEXT_REVEAL_DELAY_MS)
      stateRef.current = cur
      setShownLen(cur.shown)
      if (cur.shown < cur.source.length) {
        handle = clock.request(step)
      }
    }
    handle = clock.request(step)
    return () => {
      stopped = true
      if (handle) clock.cancel(handle)
    }
  }, [target, active, smooth])

  return active && smooth && shownLen < target.length ? target.slice(0, shownLen) : target
}
