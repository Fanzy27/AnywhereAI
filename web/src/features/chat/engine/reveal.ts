/**
 * Input-priority streaming text reveal pacing & shared window rAF scheduler.
 * Adapted from Orca's `native-chat-text-reveal.ts` and `native-chat-reveal-scheduler.ts`
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 *
 * Key properties:
 *  - Advances on word boundaries for Latin scripts and character boundaries for CJK/spaceless scripts.
 *  - Shared per-window rAF scheduler steps at most ONE active reply per frame so multiple panes/subagents
 *    never pile up into frame drops.
 *  - Yields to pending keyboard/mouse input via `navigator.scheduling.isInputPending()` so typing stays 60/120fps.
 *  - Falls back to deadline timers when the tab is hidden so text catches up without stalling.
 */

export const SPACELESS_SCRIPT_RANGES = String.raw`\u2e80-\ud7ff\uf900-\uffef`
const SPACELESS_SCRIPT_CHAR = new RegExp(`[${SPACELESS_SCRIPT_RANGES}]`, 'u')

export function isSpacelessScriptChar(char: string): boolean {
  return SPACELESS_SCRIPT_CHAR.test(char)
}

export const CHAT_TEXT_REVEAL_DELAY_MS = 180

type TextArrival = { from: number; to: number; at: number }

export type TextRevealState = {
  source: string
  shown: number
  arrivals: TextArrival[]
}

export type RevealFrameClock = {
  now: () => number
  request: (step: () => void) => number
  cancel: (id: number) => void
}

function endsWord(char: string): boolean {
  return /\s/.test(char) || isSpacelessScriptChar(char)
}

export function pacedTextEnd(text: string, position: number, holdPartialWord: boolean): number {
  const from = Math.floor(position)
  if (from >= text.length) return text.length
  let end = from
  while (end < text.length && !endsWord(text[end]!)) end += 1
  if (end < text.length || !holdPartialWord) return end
  let start = from
  while (start > 0 && !endsWord(text[start - 1]!)) start -= 1
  return start
}

export function arriveText(prev: TextRevealState, source: string, at: number): TextRevealState {
  if (source === prev.source) return prev
  const prevLen = prev.source.length
  if (source.length < prevLen || !source.startsWith(prev.source)) {
    return { source, shown: source.length, arrivals: [] }
  }
  const last = prev.arrivals[prev.arrivals.length - 1]
  if (last && last.at === at) {
    const arrivals = prev.arrivals.slice()
    arrivals[arrivals.length - 1] = { from: last.from, to: source.length, at }
    return { ...prev, source, arrivals }
  }
  return {
    ...prev,
    source,
    arrivals: [...prev.arrivals, { from: prevLen, to: source.length, at }],
  }
}

export function advanceText(
  prev: TextRevealState,
  now: number,
  revealMs = CHAT_TEXT_REVEAL_DELAY_MS,
): TextRevealState {
  if (prev.shown >= prev.source.length) return prev
  let position = prev.arrivals[0]?.from ?? prev.shown
  let due = prev.shown
  for (const arrival of prev.arrivals) {
    const fraction = Math.min(1, Math.max(0, (now - arrival.at) / revealMs))
    position += (arrival.to - arrival.from) * fraction
    if (fraction >= 1) due = Math.max(due, arrival.to)
  }
  const shown = Math.max(due, pacedTextEnd(prev.source, position, due < prev.source.length))
  return {
    ...prev,
    shown: Math.max(prev.shown, shown),
    arrivals: prev.arrivals.filter((a) => a.at + revealMs > now),
  }
}

export function documentInputPending(): boolean {
  if (typeof navigator === 'undefined' || !('scheduling' in navigator)) return false
  const scheduling = (navigator as { scheduling?: { isInputPending?: () => boolean } }).scheduling
  return typeof scheduling?.isInputPending === 'function' && scheduling.isInputPending() === true
}

type WaitingRow = {
  steppedAt: number
  waiting?: { id: number; step: () => void }
}

/** Shared window-level rAF reveal scheduler: steps at most one reply per display frame and yields to user input. */
export function createRevealScheduler(
  stepMs = 16,
  inputPending: () => boolean = documentInputPending,
): () => RevealFrameClock {
  const waiting = new Set<WaitingRow>()
  let nextId = 0
  let frame: number | undefined
  let hiddenTimer: ReturnType<typeof setTimeout> | undefined

  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())

  const nextRow = (): WaitingRow | undefined => {
    let best: WaitingRow | undefined
    for (const row of waiting) {
      if (!best || row.steppedAt < best.steppedAt) best = row
    }
    return best
  }

  const fire = (row: WaitingRow, at: number) => {
    const step = row.waiting?.step
    row.waiting = undefined
    waiting.delete(row)
    if (!step) return
    // Record the VSync-aligned frame timestamp (`at`) rather than `now()`, otherwise a 1-2ms main-thread offset
    // pushes `steppedAt + 16ms` past the next 16.67ms 60Hz VSync and drops every second frame to 30fps.
    row.steppedAt = at
    step()
  }

  const schedule = (from: number) => {
    if (hiddenTimer !== undefined) { clearTimeout(hiddenTimer); hiddenTimer = undefined }
    const row = nextRow()
    if (!row) {
      if (frame !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame)
        frame = undefined
      }
      return
    }
    const due = row.steppedAt + stepMs
    hiddenTimer = setTimeout(() => {
      hiddenTimer = undefined
      const r = nextRow()
      if (r) fire(r, now())
      schedule(now())
    }, Math.max(0, due - from) + 100)
    if (frame !== undefined) return
    if (typeof requestAnimationFrame === 'function') {
      frame = requestAnimationFrame(onFrame)
    }
  }

  // Allow 0.5ms VSync jitter so 59.94Hz/60Hz displays (~16.0-16.7ms) never skip alternate frames while 120Hz (8.3ms) stays paced.
  const minStepGap = Math.max(0, stepMs - 0.5)
  const onFrame = (frameStart: number) => {
    frame = undefined
    const row = nextRow()
    if (row && frameStart >= row.steppedAt + minStepGap && !inputPending()) {
      fire(row, frameStart)
    }
    schedule(now())
  }

  return () => {
    const row: WaitingRow = { steppedAt: -Infinity }
    return {
      now,
      request(step) {
        const id = ++nextId
        row.waiting = { id, step }
        waiting.add(row)
        schedule(now())
        return id
      },
      cancel(id) {
        if (row.waiting?.id === id) {
          row.waiting = undefined
          waiting.delete(row)
          schedule(now())
        }
      },
    }
  }
}

let sharedScheduler: (() => RevealFrameClock) | null = null
export function sharedRevealClock(): RevealFrameClock {
  sharedScheduler ??= createRevealScheduler(16, documentInputPending)
  return sharedScheduler()
}
