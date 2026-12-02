/**
 * Layered browser-history back-navigation controller for Mobile Inbox (`phone < 720px`).
 *
 * Why this exists:
 * - Opening a mobile inbox detail sheet/push view and nested preview overlays (file preview,
 *   HTML doc preview, image lightbox, demo edit modal) only changes React state; without synthetic
 *   same-URL history entries, iOS edge-swipe Back, mobile browser Back, and WebView Back gestures
 *   leave `#/inbox` (or exit the PWA) instead of unwinding one layer at a time.
 * - Android Capacitor hardware/gesture Back (`dispatchBackAction`) closes `[role="dialog"]` via
 *   `Escape` on `document` or falls back to `registerBackHandler`; when a layer closes manually or
 *   via Android Back, this controller cleans up only the matching synthetic history entry so no
 *   phantom entries remain.
 *
 * Pure controller factory (`createMobileBackLayerController`) accepts a minimal window-like
 * interface so unit tests can exhaustively verify every async `popstate` / rapid-reopen / route-jump
 * race without a real browser.
 */
import { useEffect, useRef } from 'react'

export const MOBILE_BACK_STATE_KEY = 'aaMobInboxBackLayers'

export interface BackLayerWindowLike {
  location: { hash: string; href: string }
  history: {
    readonly state: unknown
    pushState: (data: unknown, unused: string, url?: string | URL | null) => void
    replaceState: (data: unknown, unused: string, url?: string | URL | null) => void
    back: () => void
  }
  addEventListener: (type: 'popstate' | 'hashchange', listener: () => void) => void
  removeEventListener: (type: 'popstate' | 'hashchange', listener: () => void) => void
}

interface ActiveLayer {
  id: number
  hash: string
  pushed: boolean
  onPop: () => void
}

export interface MobileBackLayerController {
  /** Register an open layer; returns an idempotent release function called when the layer closes. */
  push: (onPop: () => void) => () => void
  /** Current active layer count (for diagnostics/tests). */
  depth: () => number
  /** Detach global listeners (primarily for tests). */
  dispose: () => void
}

function readStateIds(state: unknown): number[] {
  if (!state || typeof state !== 'object') return []
  const raw = (state as Record<string, unknown>)[MOBILE_BACK_STATE_KEY]
  if (!Array.isArray(raw)) return []
  return raw.filter((x): x is number => typeof x === 'number' && Number.isFinite(x))
}

function withLayerIds(baseState: unknown, ids: number[]): Record<string, unknown> {
  const base = baseState && typeof baseState === 'object'
    ? { ...(baseState as Record<string, unknown>) }
    : {}
  if (ids.length === 0) {
    delete base[MOBILE_BACK_STATE_KEY]
  } else {
    base[MOBILE_BACK_STATE_KEY] = ids
  }
  return base
}

export function createMobileBackLayerController(win: BackLayerWindowLike): MobileBackLayerController {
  let nextId = 1
  const active: ActiveLayer[] = []
  const abandoned = new Set<number>()
  let pendingBacks = 0
  let disposed = false

  const safePushState = (ids: number[]) => {
    try {
      win.history.pushState(withLayerIds(win.history.state, ids), '', win.location.href)
      return true
    } catch {
      return false
    }
  }

  const safeReplaceState = (ids: number[]) => {
    try {
      win.history.replaceState(withLayerIds(win.history.state, ids), '', win.location.href)
      return true
    } catch {
      return false
    }
  }

  const safeBack = () => {
    try {
      win.history.back()
      return true
    } catch {
      return false
    }
  }

  const flushQueuedPushes = () => {
    if (disposed || pendingBacks > 0) return
    for (const layer of active) {
      if (layer.pushed) continue
      const pushedIds = active.filter((x) => x.pushed).map((x) => x.id)
      const curIds = readStateIds(win.history.state)
      const hasStaleTop = pushedIds.length === 0
        && curIds.length > 0
        && curIds.every((id) => !active.some((a) => a.id === id))
      const ok = hasStaleTop
        ? safeReplaceState([layer.id])
        : safePushState([...pushedIds, layer.id])
      if (ok) {
        layer.pushed = true
        layer.hash = win.location.hash
      }
    }
  }

  const drainAbandoned = () => {
    if (disposed || pendingBacks > 0) return
    const curIds = readStateIds(win.history.state)
    const topId = curIds[curIds.length - 1]
    if (topId !== undefined && abandoned.has(topId)) {
      abandoned.delete(topId)
      pendingBacks++
      if (!safeBack()) pendingBacks = Math.max(0, pendingBacks - 1)
    }
  }

  const onPopState = () => {
    if (disposed) return
    if (pendingBacks > 0) {
      pendingBacks--
      drainAbandoned()
      if (pendingBacks > 0) return
      flushQueuedPushes()
    }

    const curIds = readStateIds(win.history.state)
    const curSet = new Set(curIds)
    const popped: ActiveLayer[] = []
    for (let i = active.length - 1; i >= 0; i--) {
      const layer = active[i]!
      if (layer.pushed && !curSet.has(layer.id)) {
        active.splice(i, 1)
        layer.pushed = false
        popped.push(layer)
      }
    }
    for (const layer of popped) {
      try {
        layer.onPop()
      } catch { /* isolate layer callback */ }
    }
    flushQueuedPushes()
  }

  const onHashChange = () => {
    if (disposed) return
    if (readStateIds(win.history.state).length === 0) {
      abandoned.clear()
    }
  }

  win.addEventListener('popstate', onPopState)
  win.addEventListener('hashchange', onHashChange)

  return {
    push(onPop: () => void) {
      if (disposed) return () => {}
      const layer: ActiveLayer = {
        id: nextId++,
        hash: win.location.hash,
        pushed: false,
        onPop,
      }
      active.push(layer)
      flushQueuedPushes()

      let released = false
      return () => {
        if (released) return
        released = true
        const idx = active.indexOf(layer)
        if (idx >= 0) active.splice(idx, 1)
        if (!layer.pushed || disposed) return
        layer.pushed = false
        if (win.location.hash !== layer.hash) return
        const curIds = readStateIds(win.history.state)
        if (!curIds.includes(layer.id)) return
        abandoned.add(layer.id)
        drainAbandoned()
      }
    },
    depth() {
      return active.length
    },
    dispose() {
      if (disposed) return
      disposed = true
      active.length = 0
      abandoned.clear()
      pendingBacks = 0
      win.removeEventListener('popstate', onPopState)
      win.removeEventListener('hashchange', onHashChange)
    },
  }
}

let sharedController: MobileBackLayerController | null = null

function getSharedController(): MobileBackLayerController | null {
  if (typeof window === 'undefined' || typeof window.history === 'undefined') return null
  if (!sharedController) {
    sharedController = createMobileBackLayerController(window as unknown as BackLayerWindowLike)
  }
  return sharedController
}

/**
 * Push a synthetic same-URL browser history layer while `active` is true, and invoke `onBack`
 * when the user triggers system/browser Back (iOS edge swipe, Android browser gesture, `history.back()`).
 * Pass `active = false` on desktop/tablet so non-phone viewports are completely untouched.
 */
export function useMobileBackLayer(active: boolean, onBack: () => void): void {
  const onBackRef = useRef(onBack)
  onBackRef.current = onBack

  useEffect(() => {
    if (!active) return
    const ctrl = getSharedController()
    if (!ctrl) return
    return ctrl.push(() => onBackRef.current())
  }, [active])
}
