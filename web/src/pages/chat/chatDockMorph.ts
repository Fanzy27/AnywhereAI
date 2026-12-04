/**
 * Pure continuous morph & critically-damped spring helpers for the Desktop Chat
 * Single-Rail Merged Icon Dock (Scheme C rail tuck + All-Bots icon column).
 *
 * Kept free of React / DOM / extensionless runtime imports so `node --test`
 * can verify all geometry and physics invariants directly.
 */

export const CHAT_RAIL_W = 50
export const CHAT_DOCK_W = 68
export const CHAT_MORPH_START_W = 208
export const CHAT_EXPANDED_MIN_W = 200
export const CHAT_EXPANDED_DEFAULT_W = 268
export const CHAT_EXPANDED_MAX_W = 420

export function clampNum(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function lerpNum(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

export function smoothstep(t: number): number {
  const c = clampNum(t, 0, 1)
  return c * c * (3 - 2 * c)
}

export function easeOutCubic(t: number): number {
  const c = clampNum(t, 0, 1)
  return 1 - Math.pow(1 - c, 3)
}

export function easeInOutCubic(t: number): number {
  const c = clampNum(t, 0, 1)
  return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2
}

/** Normalized collapse morph progress: 0 when expanded (>= 208px), 1 when docked (68px). */
export function morphProgressForWidth(paneW: number): number {
  return clampNum((CHAT_MORPH_START_W - paneW) / (CHAT_MORPH_START_W - CHAT_DOCK_W), 0, 1)
}

/** Outer 50px Shell rail width synchronized smoothly to the Chat sidebar morph progress. */
export function mergedRailWidthFor(paneW: number): number {
  const p = morphProgressForWidth(paneW)
  return CHAT_RAIL_W * (1 - smoothstep(p))
}

/** Total distance from window left edge to the Chat sidebar resizer handle. */
export function mergedTotalXFor(paneW: number): number {
  return mergedRailWidthFor(paneW) + paneW
}

/**
 * Exact monotonic inverse of `mergedTotalXFor(paneW)`:
 * Keeps the vertical drag handle glued 1:1 under the pointer (< 0.01px error)
 * even while the outer 50px rail smoothly slides away from 50px -> 0px.
 */
export function paneWidthForMergedTotalX(targetTotalX: number): number {
  const minTotal = mergedTotalXFor(CHAT_DOCK_W)
  const maxTotal = mergedTotalXFor(CHAT_EXPANDED_MAX_W)
  const clamped = clampNum(targetTotalX, minTotal, maxTotal)
  if (clamped >= CHAT_RAIL_W + CHAT_MORPH_START_W) {
    return clampNum(clamped - CHAT_RAIL_W, CHAT_MORPH_START_W, CHAT_EXPANDED_MAX_W)
  }
  let lo = CHAT_DOCK_W
  let hi = CHAT_MORPH_START_W
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) * 0.5
    if (mergedTotalXFor(mid) < clamped) lo = mid
    else hi = mid
  }
  return (lo + hi) * 0.5
}

/** Velocity-aware release settle target when letting go inside the morph zone (68px < paneW < 208px). */
export function settleTargetWidth(paneW: number, velocityPxPerSec: number, lastExpandedW: number): { targetW: number; collapsed: boolean } {
  const safeExpanded = clampNum(Math.max(220, lastExpandedW || CHAT_EXPANDED_DEFAULT_W), CHAT_EXPANDED_MIN_W, CHAT_EXPANDED_MAX_W)
  if (paneW <= CHAT_DOCK_W + 0.5) return { targetW: CHAT_DOCK_W, collapsed: true }
  if (paneW >= CHAT_MORPH_START_W - 0.5) return { targetW: clampNum(paneW, CHAT_EXPANDED_MIN_W, CHAT_EXPANDED_MAX_W), collapsed: false }
  const projectedW = paneW + clampNum(velocityPxPerSec, -1400, 1400) * 0.11
  const midW = lerpNum(CHAT_DOCK_W, CHAT_MORPH_START_W, 0.52)
  if (projectedW < midW) return { targetW: CHAT_DOCK_W, collapsed: true }
  return { targetW: safeExpanded, collapsed: false }
}

export interface SpringStep {
  pos: number
  vel: number
  settled: boolean
}

/** Critically-damped spring step (zero overshoot jitter, tactile Apple/Linear settle). */
export function stepSpring(
  pos: number,
  vel: number,
  target: number,
  dtSec: number,
  stiffness = 240,
  damping = 31,
): SpringStep {
  const dt = clampNum(dtSec, 0.001, 0.04)
  const disp = pos - target
  const accel = -stiffness * disp - damping * vel
  const nextVel = vel + accel * dt
  const nextPos = pos + nextVel * dt
  if (Math.abs(nextPos - target) < 0.25 && Math.abs(nextVel) < 1.5) {
    return { pos: target, vel: 0, settled: true }
  }
  return { pos: nextPos, vel: nextVel, settled: false }
}

export interface DockMorphVars {
  listW: string
  railW: string
  railRatio: string
  p: string
  ease: string
  textOpacity: string
  headerHeight: string
  headerOpacity: string
  dotOpacity: string
  expandedFooterOpacity: string
  compactFooterOpacity: string
  dockAddT: string
  dockHubT: string
  dockServerT: string
}

/** Computes all CSS custom property values for a single continuous morph frame. */
export function computeDockMorphVars(paneW: number): DockMorphVars {
  const w = clampNum(paneW, CHAT_DOCK_W, CHAT_EXPANDED_MAX_W)
  const p = morphProgressForWidth(w)
  const ease = smoothstep(p)
  const railW = CHAT_RAIL_W * (1 - ease)
  const railRatio = railW / CHAT_RAIL_W
  const headerEase = easeInOutCubic(clampNum(p / 0.72, 0, 1))
  const headerOpacity = clampNum(1 - p / 0.45, 0, 1)
  const textOpacity = clampNum(1 - p / 0.42, 0, 1)
  const dotOpacity = easeOutCubic(clampNum((p - 0.55) / 0.45, 0, 1))
  const expandedFooterOpacity = clampNum(1 - p / 0.46, 0, 1)
  const compactFooterOpacity = easeOutCubic(clampNum((p - 0.42) / 0.54, 0, 1))
  const dockAddT = easeOutCubic(clampNum((p - 0.44) / 0.40, 0, 1))
  const dockHubT = easeOutCubic(clampNum((p - 0.52) / 0.40, 0, 1))
  const dockServerT = easeOutCubic(clampNum((p - 0.60) / 0.40, 0, 1))

  return {
    listW: `${w.toFixed(2)}px`,
    railW: `${railW.toFixed(2)}px`,
    railRatio: railRatio.toFixed(4),
    p: p.toFixed(4),
    ease: ease.toFixed(4),
    textOpacity: textOpacity.toFixed(4),
    headerHeight: `${(50 * (1 - headerEase)).toFixed(2)}px`,
    headerOpacity: headerOpacity.toFixed(4),
    dotOpacity: dotOpacity.toFixed(4),
    expandedFooterOpacity: expandedFooterOpacity.toFixed(4),
    compactFooterOpacity: compactFooterOpacity.toFixed(4),
    dockAddT: dockAddT.toFixed(4),
    dockHubT: dockHubT.toFixed(4),
    dockServerT: dockServerT.toFixed(4),
  }
}
