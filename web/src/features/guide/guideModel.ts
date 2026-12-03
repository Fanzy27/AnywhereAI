import { useSyncExternalStore } from 'react'
import type { PageId } from '../../lib/router'

export type GuideFlowId = 'daily' | 'external' | 'project'
export type GuidePhase = 'closed' | 'picker' | 'tour'
export type PopoverSide = 'top' | 'bottom' | 'left' | 'right'

export const GUIDE_FLOWS: readonly GuideFlowId[] = ['daily', 'external', 'project']

export interface GuideState {
  phase: GuidePhase
  flow: GuideFlowId
  step: 0 | 1
  seenFlows: readonly GuideFlowId[]
  sampleDispatched: boolean
  sampleApproved: boolean
}

export interface GuideStepSpec {
  flow: GuideFlowId
  step: 0 | 1
  page: PageId
  /** Ordered CSS selectors tried against the live DOM; first visible match wins. */
  selectors: readonly string[]
  /** Fallback selectors on compact phone layout. */
  phoneSelectors?: readonly string[]
  /** When true on desktop Electron, anchor spotlight cleanly near the bottom-right Desktop Pet corner. */
  cornerPetAnchor?: boolean
  prefer: PopoverSide
  phonePrefer?: PopoverSide
}

export const GUIDE_STEPS: Record<GuideFlowId, readonly [GuideStepSpec, GuideStepSpec]> = {
  daily: [
    {
      flow: 'daily',
      step: 0,
      page: 'chat',
      selectors: [
        '.page-slot[data-page="chat"][data-active="on"] .chat-conv',
        '.page-slot[data-page="chat"][data-active="on"] .chat-draft',
        '.page-slot[data-page="chat"][data-active="on"] .chat-no-selection',
        '.page-slot[data-page="chat"][data-active="on"] .chat',
        '[data-tour-nav="chat"]',
      ],
      phoneSelectors: [
        '.page-slot[data-page="chat"][data-active="on"] .chat-phone',
        '.page-slot[data-page="chat"][data-active="on"] .chat',
        '[data-tour-nav="chat"]',
      ],
      prefer: 'left',
      phonePrefer: 'bottom',
    },
    {
      flow: 'daily',
      step: 1,
      page: 'chat',
      selectors: [
        '.page-slot[data-page="chat"][data-active="on"] .chat-box',
        '.page-slot[data-page="chat"][data-active="on"] .chat-conv',
        '.topstrip .strip-search',
      ],
      phoneSelectors: [
        '.page-slot[data-page="chat"][data-active="on"] .chat-box',
        '.page-slot[data-page="chat"][data-active="on"] .chat-phone',
      ],
      cornerPetAnchor: true,
      prefer: 'top',
      phonePrefer: 'top',
    },
  ],
  external: [
    {
      flow: 'external',
      step: 0,
      page: 'today',
      selectors: [
        '.page-slot[data-page="today"][data-active="on"] [data-widget="todos"]',
        '.page-slot[data-page="today"][data-active="on"] .wb-main-col',
        '[data-tour-nav="sources"]',
      ],
      phoneSelectors: [
        '.page-slot[data-page="today"][data-active="on"] [data-widget="todos"]',
        '.page-slot[data-page="today"][data-active="on"] .wb-grid',
      ],
      prefer: 'right',
      phonePrefer: 'bottom',
    },
    {
      flow: 'external',
      step: 1,
      page: 'today',
      selectors: [
        '.page-slot[data-page="today"][data-active="on"] [data-widget="inbox"]',
        '[data-tour-nav="inbox"]',
        '.page-slot[data-page="today"][data-active="on"] .wb-head-right',
      ],
      phoneSelectors: [
        '.page-slot[data-page="today"][data-active="on"] [data-widget="inbox"]',
        '[data-tour-nav="inbox"]',
        '.page-slot[data-page="today"][data-active="on"] .wb-head-right',
      ],
      prefer: 'left',
      phonePrefer: 'top',
    },
  ],
  project: [
    {
      flow: 'project',
      step: 0,
      page: 'chat',
      selectors: [
        '.page-slot[data-page="chat"][data-active="on"] .chat-list',
        '.page-slot[data-page="chat"][data-active="on"] .chat',
        '[data-tour-nav="chat"]',
      ],
      phoneSelectors: [
        '.page-slot[data-page="chat"][data-active="on"] .chat-phone',
        '.page-slot[data-page="chat"][data-active="on"] .chat',
      ],
      prefer: 'right',
      phonePrefer: 'bottom',
    },
    {
      flow: 'project',
      step: 1,
      page: 'docs',
      selectors: [
        '.page-slot[data-page="docs"][data-active="on"] .docs-side',
        '.page-slot[data-page="docs"][data-active="on"] .docs-home',
        '.page-slot[data-page="docs"][data-active="on"] .page.docs',
        '[data-tour-nav="docs"]',
      ],
      phoneSelectors: [
        '.page-slot[data-page="docs"][data-active="on"] .docs-home',
        '.page-slot[data-page="docs"][data-active="on"] .page.docs',
        '[data-tour-nav="docs"]',
      ],
      prefer: 'right',
      phonePrefer: 'bottom',
    },
  ],
}

export interface RectBox {
  left: number
  top: number
  width: number
  height: number
}

export interface ViewportSize {
  width: number
  height: number
}

export interface SpotlightBox extends RectBox {
  radius: number
}

export function computeSpotlightBox(
  target: RectBox,
  viewport: ViewportSize,
  pad = 6,
): SpotlightBox {
  const x = Math.max(4, target.left - pad)
  const y = Math.max(4, target.top - pad)
  const right = Math.min(viewport.width - 4, target.left + target.width + pad)
  const bottom = Math.min(viewport.height - 4, target.top + target.height + pad)
  const width = Math.max(24, right - x)
  const height = Math.max(24, bottom - y)
  const radius = Math.min(14, width / 2, height / 2)
  return { left: Math.round(x), top: Math.round(y), width: Math.round(width), height: Math.round(height), radius: Math.round(radius) }
}

export function computePopoverPosition(
  target: RectBox,
  pop: { width: number; height: number },
  viewport: ViewportSize,
  prefer: PopoverSide,
  insets: { top?: number; bottom?: number; margin?: number; gap?: number } = {},
): { left: number; top: number } {
  const m = insets.margin ?? 12
  const gap = insets.gap ?? 14
  const topBound = Math.max(m, insets.top ?? 56)
  const bottomBound = viewport.height - Math.max(m, insets.bottom ?? 16)
  const rightBound = viewport.width - m
  const targetRight = target.left + target.width
  const targetBottom = target.top + target.height

  const order: PopoverSide[] =
    prefer === 'right' ? ['right', 'left', 'bottom', 'top']
    : prefer === 'left' ? ['left', 'right', 'bottom', 'top']
    : prefer === 'top' ? ['top', 'bottom', 'left', 'right']
    : ['bottom', 'top', 'right', 'left']

  let left = (viewport.width - pop.width) / 2
  let top = Math.max(topBound, bottomBound - pop.height - 12)

  for (const side of order) {
    if (side === 'right' && targetRight + gap + pop.width <= rightBound) {
      left = targetRight + gap
      top = target.top + target.height / 2 - pop.height / 2
      break
    }
    if (side === 'left' && target.left - gap - pop.width >= m) {
      left = target.left - gap - pop.width
      top = target.top + target.height / 2 - pop.height / 2
      break
    }
    if (side === 'bottom' && targetBottom + gap + pop.height <= bottomBound) {
      left = target.left + target.width / 2 - pop.width / 2
      top = targetBottom + gap
      break
    }
    if (side === 'top' && target.top - gap - pop.height >= topBound) {
      left = target.left + target.width / 2 - pop.width / 2
      top = target.top - gap - pop.height
      break
    }
  }

  return {
    left: Math.round(Math.max(m, Math.min(rightBound - pop.width, left))),
    top: Math.round(Math.max(topBound, Math.min(bottomBound - pop.height, top))),
  }
}

export function nextGuideTransition(
  flow: GuideFlowId,
  step: 0 | 1,
): { kind: 'step'; flow: GuideFlowId; step: 1 } | { kind: 'flow'; flow: GuideFlowId; step: 0 } | { kind: 'finish' } {
  if (step === 0) return { kind: 'step', flow, step: 1 }
  if (flow === 'daily') return { kind: 'flow', flow: 'external', step: 0 }
  if (flow === 'external') return { kind: 'flow', flow: 'project', step: 0 }
  return { kind: 'finish' }
}

/**
 * Explicit opt-in trigger for the full-screen spotlight guide (`?aa-guide=1` / `#...?guide=1`).
 * First-run entry no longer forces a blocking modal overlay — it uses the calm Today starter checklist instead.
 */
export function shouldAutoOpenGuide(
  prefs: { onboardingDone: boolean; guideDone?: boolean },
  search = '',
  hash = '',
): boolean {
  if (!prefs.onboardingDone) return false
  const sp = new URLSearchParams(search)
  if (sp.get('aa-guide') === '1' || sp.has('aa-guide')) return true
  if (/[?&]guide=1(?:&|$)/.test(hash)) return true
  return false
}

/** Whether Today should show the non-blocking 3-item starter checklist right after first-run setup. */
export function shouldShowStarterChecklist(
  prefs: { onboardingDone: boolean; guideDone?: boolean },
): boolean {
  return Boolean(prefs.onboardingDone && prefs.guideDone === false)
}

/* ---------------- Tiny external store so Shell / Settings / CommandPalette can open the guide ---------------- */

const initialState: GuideState = {
  phase: 'closed',
  flow: 'external',
  step: 0,
  seenFlows: [],
  sampleDispatched: false,
  sampleApproved: false,
}

let state: GuideState = initialState
const subs = new Set<() => void>()
const emit = () => subs.forEach((fn) => fn())
const subscribe = (fn: () => void) => { subs.add(fn); return () => { subs.delete(fn) } }

export function useGuideState(): GuideState {
  return useSyncExternalStore(subscribe, () => state, () => state)
}

export function getGuideState(): GuideState {
  return state
}

export function openFeatureGuide(flow?: GuideFlowId) {
  if (flow) {
    state = { ...state, phase: 'tour', flow, step: 0 }
  } else {
    state = { ...state, phase: 'picker', step: 0 }
  }
  emit()
}

export function selectGuideFlow(flow: GuideFlowId, step: 0 | 1 = 0) {
  state = { ...state, phase: 'tour', flow, step }
  emit()
}

export function advanceGuideStep(): 'continued' | 'finished' {
  const next = nextGuideTransition(state.flow, state.step)
  if (next.kind === 'step') {
    state = { ...state, flow: next.flow, step: next.step }
    emit()
    return 'continued'
  }
  const seen = state.seenFlows.includes(state.flow) ? state.seenFlows : [...state.seenFlows, state.flow]
  if (next.kind === 'flow') {
    state = { ...state, phase: 'tour', flow: next.flow, step: next.step, seenFlows: seen }
    emit()
    return 'continued'
  }
  state = { ...state, phase: 'closed', seenFlows: seen }
  emit()
  return 'finished'
}

export function markGuideSampleDispatched() {
  state = { ...state, sampleDispatched: true, flow: 'external', step: 1, phase: 'tour' }
  emit()
}

export function markGuideSampleApproved() {
  const seen: readonly GuideFlowId[] = state.seenFlows.includes('external')
    ? state.seenFlows
    : [...state.seenFlows, 'external']
  state = { ...state, sampleDispatched: true, sampleApproved: true, seenFlows: seen }
  emit()
}

export function closeFeatureGuide() {
  state = { ...state, phase: 'closed' }
  emit()
}

export function resetGuideStateForTest() {
  state = initialState
  emit()
}
