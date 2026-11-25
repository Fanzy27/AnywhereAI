import { useEffect, useRef, useState } from 'react'

/**
 * Progressive reveal for streaming answers.
 *
 * Provider deltas do not arrive at a steady rate: Codex's gateway emits 5–20 character chunks every 100–250 ms, so painting
 * each event verbatim makes the answer visibly jump (chunk … pause … chunk). Linger sidesteps this by rendering whole
 * messages and a status line; we keep token streaming but decouple *what arrived* from *what is on screen*: the visible
 * text advances toward the latest target on its own frame clock (a commit every ~24 ms, full catch-up in ~120 ms), which
 * reads as a continuous stream even when the network is bursty.
 *
 * The authoritative text is untouched: copy/actions/acknowledgement always use the folded node text.
 */
export function useSmoothText(target: string, active: boolean, enabled = true): string {
  // Large answers and users who ask for reduced motion keep the plain (immediate) render.
  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true
  const smooth = enabled && !reduced && target.length <= 30_000
  const [shown, setShown] = useState(target)
  const shownRef = useRef(target)
  const targetRef = useRef(target)
  targetRef.current = target
  const frame = useRef<number | null>(null)
  const lastCommit = useRef(0)

  useEffect(() => {
    const stop = () => { if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null } }
    // Completed / disabled / hidden page / a rewrite (new message, rewind): show the authoritative text at once.
    if (!active || !smooth || typeof window === 'undefined' || window.document.hidden || !target.startsWith(shownRef.current)) {
      stop(); shownRef.current = target; setShown(target); return stop
    }
    const tick = (now: number) => {
      const goal = targetRef.current
      if (window.document.hidden || !goal.startsWith(shownRef.current)) {
        shownRef.current = goal; setShown(goal); frame.current = null; return
      }
      if (shownRef.current.length >= goal.length) { frame.current = null; return }
      if (now - lastCommit.current >= 24) {
        const backlog = goal.length - shownRef.current.length
        // Catch up quickly after a burst, but never in one jump: 5 frames (~120 ms) at the tail.
        const step = Math.max(1, Math.ceil(backlog / 5))
        shownRef.current = goal.slice(0, shownRef.current.length + step)
        lastCommit.current = now
        setShown(shownRef.current)
      }
      frame.current = requestAnimationFrame(tick)
    }
    if (frame.current === null) { lastCommit.current = 0; frame.current = requestAnimationFrame(tick) }
    return stop
  }, [target, active, smooth])

  return active && smooth ? shown : target
}
