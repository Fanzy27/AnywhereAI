/**
 * Sleep-aware clock helper for long-lived streams (inspired by Orca's socket-deadline-clock).
 *
 * Mobile OSes (iOS/Android) and laptops pause monotonic clocks (`performance.now()`) and JS timers while the CPU sleeps,
 * while wall-clock time (`Date.now()`) jumps forward on wake. Comparing the two deltas detects real device sleep even
 * when a brief background stay did not trigger full stream teardown.
 */
export interface SleepClock {
  markBackground(): void
  /** Marks foreground return and returns detected CPU sleep gap in ms (>= 0). */
  consumeForegroundSleepGapMs(): number
  /** Detects a wall-clock jump since the previous sample (for OS sleep while a desktop tab stayed visible). */
  sampleWallJumpMs(): number
  reset(): void
}

interface Reading {
  wallMs: number
  monoMs: number
}

const defaultMono = (): number => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now())

export function createSleepClock(opts?: { wallNow?: () => number; monoNow?: () => number }): SleepClock {
  const wallNow = opts?.wallNow ?? Date.now
  const monoNow = opts?.monoNow ?? defaultMono
  const read = (): Reading => ({ wallMs: wallNow(), monoMs: monoNow() })
  const gapBetween = (start: Reading, end: Reading): number => Math.max(0, (end.wallMs - start.wallMs) - (end.monoMs - start.monoMs))

  let backgroundSince: Reading | null = null
  let lastSample: Reading = read()

  return {
    markBackground(): void {
      backgroundSince ??= read()
    },
    consumeForegroundSleepGapMs(): number {
      const now = read()
      lastSample = now
      if (!backgroundSince) return 0
      const gap = gapBetween(backgroundSince, now)
      backgroundSince = null
      return gap
    },
    sampleWallJumpMs(): number {
      const now = read()
      const gap = gapBetween(lastSample, now)
      lastSample = now
      return gap
    },
    reset(): void {
      backgroundSince = null
      lastSample = read()
    },
  }
}
