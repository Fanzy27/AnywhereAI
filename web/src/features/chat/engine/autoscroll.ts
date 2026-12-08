/**
 * Reader-intent-aware autoscroll state machine for chat transcripts.
 * Adapted from Orca's `src/renderer/src/components/native-chat/viewport/scroll/native-chat-autoscroll.ts`
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 *
 * Guarantees:
 *  - Programmatic scroll writes (append growth, virtualizer re-anchoring) never detach a following reader.
 *  - User upward gestures (wheel up, PageUp/ArrowUp, scrollbar drag) detach immediately with zero fight-back.
 *  - Detached readers re-arm follow mode ONLY when actively moving closer to the tail and landing within 4px.
 */

export type ScrollGeometry = {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

export function geometryOf(element: HTMLElement): ScrollGeometry {
  return {
    scrollTop: element.scrollTop,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
  }
}

export function hasMeasurableViewport(element: HTMLElement | null): element is HTMLElement {
  return element !== null && element.clientHeight > 0
}

/** Hide the jump-to-latest pill while the tail is still nearby. */
export const CHAT_BOTTOM_THRESHOLD_PX = 48

/** Allow sub-pixel rounding noise without re-engaging follow when the reader scrolled up one line. */
export const CHAT_FOLLOW_REARM_PX = 4

export function distanceFromBottom(geometry: ScrollGeometry): number {
  return Math.max(0, geometry.scrollHeight - geometry.clientHeight - geometry.scrollTop)
}

export function isNearBottom(geometry: ScrollGeometry, threshold: number = CHAT_BOTTOM_THRESHOLD_PX): boolean {
  return distanceFromBottom(geometry) <= threshold
}

export function shouldShowJumpToLatest(
  following: boolean,
  geometry: ScrollGeometry,
  threshold: number = CHAT_BOTTOM_THRESHOLD_PX,
): boolean {
  if (following) return false
  return distanceFromBottom(geometry) > threshold
}

export type FollowIntent = {
  following: boolean
  /** True when the scroll event echoes a programmatic scroll write. */
  programmatic: boolean
  geometry: ScrollGeometry
  previousDistanceFromEnd: number
  /** True while an explicit jump / history prepend is settling layout. */
  settling: boolean
}

export function nextFollowingEnd(intent: FollowIntent): boolean {
  if (intent.following || intent.programmatic || intent.settling) {
    return intent.following
  }
  if (distanceFromBottom(intent.geometry) > intent.previousDistanceFromEnd) {
    return false
  }
  return isNearBottom(intent.geometry, CHAT_FOLLOW_REARM_PX)
}

export type ReaderGesture =
  | { kind: 'wheel'; deltaY: number; zoom: boolean }
  | { kind: 'touch-drag'; /** Positive when the finger pulls downward (scrolling viewport UP toward older history). */ deltaY?: number }
  | { kind: 'scrollbar-press' }
  | { kind: 'content-press' }
  | { kind: 'key'; key: string; shift?: boolean }

const KEYS_AWAY_FROM_END = new Set(['PageUp', 'Home', 'ArrowUp'])
const KEYS_TOWARD_END = new Set(['PageDown', 'End', 'ArrowDown'])

export function readerGestureDirection(gesture: ReaderGesture): -1 | 0 | 1 {
  if (gesture.kind === 'wheel') {
    return gesture.zoom || gesture.deltaY === 0 ? 0 : gesture.deltaY < 0 ? -1 : 1
  }
  if (gesture.kind === 'key') {
    if (gesture.key === ' ') return gesture.shift ? -1 : 1
    return KEYS_AWAY_FROM_END.has(gesture.key) ? -1 : KEYS_TOWARD_END.has(gesture.key) ? 1 : 0
  }
  return 0
}

export function readerGestureLeavesEnd(gesture: ReaderGesture, geometry: ScrollGeometry): boolean {
  const contentAbove = geometry.scrollTop > 0
  const awayFromEnd = !isNearBottom(geometry, CHAT_FOLLOW_REARM_PX)
  switch (gesture.kind) {
    case 'wheel':
      return readerGestureDirection(gesture) < 0 && contentAbove
    case 'scrollbar-press':
      return contentAbove
    case 'touch-drag':
      // CHAT-02: Pulling finger downward by >4px (scrolling up to read older content) detaches immediately.
      if (typeof gesture.deltaY === 'number' && gesture.deltaY > 4) return contentAbove
      return awayFromEnd
    case 'content-press':
      return awayFromEnd
    case 'key': {
      const dir = readerGestureDirection(gesture)
      return dir < 0 ? contentAbove : dir > 0 && awayFromEnd
    }
  }
}

/** Tracks recent programmatic scrollTop targets so async `scroll` events are never mistaken for reader gestures. */
export function createProgrammaticScrollMarks() {
  const marks: Array<{ offset: number; at: number }> = []
  return {
    mark(offset: number): void {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
      marks.push({ offset, at: now })
      if (marks.length > 8) marks.shift()
    },
    consume(currentScrollTop: number): boolean {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
      // Drop stale marks older than 250ms
      while (marks.length > 0 && now - marks[0]!.at > 250) marks.shift()
      const idx = marks.findIndex((m) => Math.abs(m.offset - currentScrollTop) <= 4)
      if (idx === -1) return false
      marks.splice(0, idx + 1)
      return true
    },
    clear(): void {
      marks.length = 0
    },
  }
}
