/**
 * Unified true-fullscreen controller combining:
 * 1. Native Browser / Electron HTML5 Fullscreen API (`document.documentElement.requestFullscreen()`),
 *    preserving portals (`Overlay`, `Toasts`, `FileContextMenu`) above the fullscreen surface.
 * 2. Instant CSS viewport fullscreen (`100vw × 100dvh`) as immediate render state and graceful fallback
 *    when native fullscreen is unavailable, blocked by policy (e.g. iOS Safari / headless), or unnecessary
 *    because the host Electron window is already in OS fullscreen.
 * 3. Safe `Escape` unwinding (capture-phase + sandboxed-iframe `aa:fullscreen-escape` bridge + native
 *    `fullscreenchange` exit grace window) so pressing `Escape` exits fullscreen WITHOUT closing an outer
 *    `<Overlay>` dialog, while still letting nested dialogs stacked on top dismiss first.
 */
import { useCallback, useEffect, useRef } from 'react'

export const FULLSCREEN_ESCAPE_EVENT = 'aa:fullscreen-escape'

const NATIVE_EXIT_ESCAPE_GRACE_MS = 200
const WEBKIT_PENDING_ENTER_TIMEOUT_MS = 1200

function isElectronFullscreen(): boolean {
  try {
    return typeof window !== 'undefined'
      && (window as { aaNative?: { isFullscreen?: () => boolean } }).aaNative?.isFullscreen?.() === true
  } catch {
    return false
  }
}

type FullscreenDoc = Document & {
  webkitFullscreenElement?: Element | null
  webkitExitFullscreen?: () => Promise<void> | void
  webkitFullscreenEnabled?: boolean
}

type FullscreenEl = Element & {
  webkitRequestFullscreen?: () => Promise<void> | void
}

export function getNativeFullscreenElement(doc?: Document | null): Element | null {
  const d = (doc ?? (typeof document !== 'undefined' ? document : null)) as FullscreenDoc | null
  if (!d) return null
  return d.fullscreenElement ?? d.webkitFullscreenElement ?? null
}

export function isNativeFullscreenSupported(el?: Element | null, doc?: Document | null): boolean {
  const d = (doc ?? (typeof document !== 'undefined' ? document : null)) as FullscreenDoc | null
  const target = (el ?? d?.documentElement ?? null) as FullscreenEl | null
  if (!d || !target) return false
  if (d.fullscreenEnabled === false || d.webkitFullscreenEnabled === false) return false
  return typeof target.requestFullscreen === 'function' || typeof target.webkitRequestFullscreen === 'function'
}

export async function requestNativeFullscreen(el?: Element | null, doc?: Document | null): Promise<boolean> {
  const d = (doc ?? (typeof document !== 'undefined' ? document : null)) as FullscreenDoc | null
  const target = (el ?? d?.documentElement ?? null) as FullscreenEl | null
  if (!target || !isNativeFullscreenSupported(target, d)) return false
  try {
    if (typeof target.requestFullscreen === 'function') {
      await target.requestFullscreen()
      return Boolean(getNativeFullscreenElement(d))
    }
    if (typeof target.webkitRequestFullscreen === 'function') {
      await target.webkitRequestFullscreen()
      return Boolean(getNativeFullscreenElement(d))
    }
    return false
  } catch {
    return false
  }
}

export async function exitNativeFullscreen(doc?: Document | null): Promise<boolean> {
  const d = (doc ?? (typeof document !== 'undefined' ? document : null)) as FullscreenDoc | null
  if (!d || !getNativeFullscreenElement(d)) return false
  try {
    if (typeof d.exitFullscreen === 'function') {
      await d.exitFullscreen()
      return true
    }
    if (typeof d.webkitExitFullscreen === 'function') {
      await d.webkitExitFullscreen()
      return true
    }
    return false
  } catch {
    return false
  }
}

export interface FullscreenEscapeDetail {
  sourceFrame?: Element | null
}

export function dispatchFullscreenEscape(sourceFrame?: Element | null): void {
  if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return
  window.dispatchEvent(new CustomEvent<FullscreenEscapeDetail>(FULLSCREEN_ESCAPE_EVENT, {
    detail: { sourceFrame: sourceFrame ?? null },
  }))
}

function isEditableEscapeTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  // Yield to integrated xterm (Vim/TUI apps) and terminal search bar so Escape is never stolen from them.
  return Boolean(target.closest('.cx-terminal-search, .xterm'))
}

function isElementVisible(el: Element): boolean {
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false
  if (typeof el.closest === 'function' && el.closest('[hidden], [inert], [aria-hidden="true"]')) return false
  if (typeof el.getClientRects === 'function') {
    const rects = el.getClientRects()
    if (rects.length === 0) return false
  }
  return true
}

/** True when an in-file preview find bar is currently visible and should consume Escape before fullscreen exits. */
export function hasOpenPreviewFindBar(doc?: Document | null): boolean {
  const d = doc ?? (typeof document !== 'undefined' ? document : null)
  if (!d) return false
  const bars = d.querySelectorAll('.aa-preview-findbar, .orca-pdf-find')
  for (let i = 0; i < bars.length; i += 1) {
    if (isElementVisible(bars[i]!)) return true
  }
  return false
}

/** True when a floating menu / select popover is currently open and should consume Escape before fullscreen exits. */
export function hasOpenFloatingMenu(doc?: Document | null): boolean {
  const d = doc ?? (typeof document !== 'undefined' ? document : null)
  if (!d) return false
  // Strictly match floating menus/popovers (never static page lists like `.inbox-rail-list[role="listbox"]` behind fullscreen).
  const menus = d.querySelectorAll('[role="menu"], .aa-file-ctx-menu, .ctx-menu, .ui-sel-pop')
  for (let i = 0; i < menus.length; i += 1) {
    if (isElementVisible(menus[i]!)) return true
  }
  return false
}

/**
 * Determine whether another `[role="dialog"]` is stacked ABOVE `ownDialog` in DOM order.
 * - When `ownDialog` is null (e.g. docked/fullscreen Inspector, not itself a dialog), ANY open dialog takes Escape priority.
 * - When `ownDialog` is a dialog element (e.g. a fullscreen `<Overlay>`), only a LATER dialog in DOM order takes priority.
 */
export function hasHigherDialogAbove(ownDialog: Element | null, doc?: Document | null): boolean {
  const d = doc ?? (typeof document !== 'undefined' ? document : null)
  if (!d) return false
  const dialogs = Array.from(d.querySelectorAll('[role="dialog"]'))
  if (dialogs.length === 0) return false
  if (!ownDialog) return true
  const ownIdx = dialogs.lastIndexOf(ownDialog)
  if (ownIdx < 0) return true
  return ownIdx < dialogs.length - 1
}

export interface UseTrueFullscreenOptions {
  /** Controlled fullscreen state. */
  active: boolean
  /** State setter / updater invoked on enter, exit, native exit, or Escape. */
  onChange: (next: boolean) => void
  /** When false (e.g. inactive keep-alive page), listeners stay dormant and any owned native fullscreen exits cleanly. */
  enabled?: boolean
  /**
   * Optional selector or resolver for this viewer's own `[role="dialog"]` element (for fullscreen `<Overlay>` dialogs),
   * so Escape exits fullscreen instead of closing the overlay while still yielding to nested dialogs stacked on top.
   */
  ownDialogSelector?: string | (() => Element | null)
  /** Intercept Escape in capture phase + sandboxed iframe escape bridge (default `true`). */
  handleEscape?: boolean
  /** Attempt native HTML5 Fullscreen API on enter (default `true`). Set false when viewport widening would swap mobile-only layouts. */
  allowNative?: boolean
}

export interface TrueFullscreenControls {
  enter: () => void
  exit: () => void
  toggle: () => void
}

export function useTrueFullscreen({
  active,
  onChange,
  enabled = true,
  ownDialogSelector,
  handleEscape = true,
  allowNative = true,
}: UseTrueFullscreenOptions): TrueFullscreenControls {
  const activeRef = useRef(active)
  activeRef.current = active
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const allowNativeRef = useRef(allowNative)
  allowNativeRef.current = allowNative
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const ownDialogSelectorRef = useRef(ownDialogSelector)
  ownDialogSelectorRef.current = ownDialogSelector

  /** True only when THIS hook instance currently owns an active native fullscreen session. */
  const ownedNativeRef = useRef(false)
  /** True while THIS hook instance has an in-flight native fullscreen request (handles async WebKit `webkitRequestFullscreen`). */
  const pendingNativeEnterRef = useRef(false)
  const pendingTimerRef = useRef<number | null>(null)
  const enterSeqRef = useRef(0)
  /** Timestamp of a browser-initiated native fullscreen exit (e.g. Escape) to guard against double-handling on the same keypress. */
  const lastNativeExitAtRef = useRef(0)

  const clearPendingTimer = useCallback(() => {
    if (pendingTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = null
    }
  }, [])

  const resolveOwnDialog = useCallback((): Element | null => {
    const sel = ownDialogSelectorRef.current
    if (!sel) return null
    if (typeof sel === 'function') return sel()
    if (typeof document === 'undefined') return null
    return document.querySelector(sel)
  }, [])

  const releaseOwnedNative = useCallback(() => {
    enterSeqRef.current += 1
    pendingNativeEnterRef.current = false
    clearPendingTimer()
    if (!ownedNativeRef.current) return
    ownedNativeRef.current = false
    void exitNativeFullscreen()
  }, [clearPendingTimer])

  const enter = useCallback(() => {
    const alreadyNative = Boolean(getNativeFullscreenElement()) || isElectronFullscreen()
    activeRef.current = true
    onChangeRef.current(true)
    if (!allowNativeRef.current || alreadyNative || !isNativeFullscreenSupported()) return
    const seq = ++enterSeqRef.current
    pendingNativeEnterRef.current = true
    clearPendingTimer()
    if (typeof window !== 'undefined') {
      pendingTimerRef.current = window.setTimeout(() => {
        pendingTimerRef.current = null
        if (enterSeqRef.current === seq && pendingNativeEnterRef.current && !getNativeFullscreenElement()) {
          pendingNativeEnterRef.current = false
        }
      }, WEBKIT_PENDING_ENTER_TIMEOUT_MS)
    }
    void requestNativeFullscreen().then((entered) => {
      if (enterSeqRef.current !== seq) {
        if (entered && (!activeRef.current || !enabledRef.current)) {
          void exitNativeFullscreen()
        }
        return
      }
      if (entered) {
        pendingNativeEnterRef.current = false
        clearPendingTimer()
        if (!activeRef.current || !enabledRef.current) {
          ownedNativeRef.current = false
          void exitNativeFullscreen()
          return
        }
        ownedNativeRef.current = true
      } else if (typeof document !== 'undefined' && typeof document.documentElement?.requestFullscreen === 'function') {
        // Standard Promise-based requestFullscreen failed or did not enter; clear pending immediately (CSS fallback stays active).
        pendingNativeEnterRef.current = false
        ownedNativeRef.current = false
        clearPendingTimer()
      }
      // Legacy void webkitRequestFullscreen settles via `webkitfullscreenchange` / `webkitfullscreenerror` / safety timer.
    })
  }, [clearPendingTimer])

  const exit = useCallback(() => {
    activeRef.current = false
    onChangeRef.current(false)
    releaseOwnedNative()
  }, [releaseOwnedNative])

  const toggle = useCallback(() => {
    if (activeRef.current) exit()
    else enter()
  }, [enter, exit])

  // If fullscreen turns off externally (modal closed, panel hidden, page switched), release any native fullscreen we entered.
  useEffect(() => {
    if (!active || !enabled) {
      releaseOwnedNative()
    }
  }, [active, enabled, releaseOwnedNative])

  // Release owned native fullscreen cleanly on unmount.
  useEffect(() => () => {
    enterSeqRef.current += 1
    pendingNativeEnterRef.current = false
    clearPendingTimer()
    if (ownedNativeRef.current) {
      ownedNativeRef.current = false
      void exitNativeFullscreen()
    }
  }, [clearPendingTimer])

  // Sync React state with browser/Electron native fullscreen transitions and errors.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onFsChange = () => {
      const nativeEl = getNativeFullscreenElement()
      if (nativeEl) {
        if (pendingNativeEnterRef.current) {
          pendingNativeEnterRef.current = false
          clearPendingTimer()
          if (!activeRef.current || !enabledRef.current) {
            ownedNativeRef.current = false
            void exitNativeFullscreen()
          } else {
            ownedNativeRef.current = true
          }
        }
        return
      }
      if (!ownedNativeRef.current && !pendingNativeEnterRef.current) return
      const wasOwned = ownedNativeRef.current
      ownedNativeRef.current = false
      pendingNativeEnterRef.current = false
      clearPendingTimer()
      if (!wasOwned) return
      lastNativeExitAtRef.current = Date.now()
      if (activeRef.current) {
        activeRef.current = false
        onChangeRef.current(false)
      }
    }
    const onFsError = () => {
      pendingNativeEnterRef.current = false
      ownedNativeRef.current = false
      clearPendingTimer()
    }
    document.addEventListener('fullscreenchange', onFsChange)
    document.addEventListener('webkitfullscreenchange', onFsChange)
    document.addEventListener('fullscreenerror', onFsError)
    document.addEventListener('webkitfullscreenerror', onFsError)
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange)
      document.removeEventListener('webkitfullscreenchange', onFsChange)
      document.removeEventListener('fullscreenerror', onFsError)
      document.removeEventListener('webkitfullscreenerror', onFsError)
    }
  }, [clearPendingTimer])

  // Capture-phase Escape handling + sandboxed HTML iframe Escape bridge.
  useEffect(() => {
    if (!handleEscape || !enabled || typeof window === 'undefined') return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      // Absorb a trailing Escape keydown arriving within the same keypress right after native fullscreenchange exit,
      // preventing an outer <Overlay> modal from accidentally closing on the same Escape press.
      if (!activeRef.current) {
        if (lastNativeExitAtRef.current > 0 && Date.now() - lastNativeExitAtRef.current < NATIVE_EXIT_ESCAPE_GRACE_MS) {
          lastNativeExitAtRef.current = 0
          e.preventDefault()
          e.stopPropagation()
          e.stopImmediatePropagation()
        }
        return
      }
      if (isEditableEscapeTarget(e.target)) return
      if (hasOpenFloatingMenu()) return
      if (hasOpenPreviewFindBar()) return
      if (hasHigherDialogAbove(resolveOwnDialog())) return
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      exit()
    }
    const onIframeEscape = (ev: Event) => {
      if (!activeRef.current) return
      if (hasOpenFloatingMenu()) return
      if (hasOpenPreviewFindBar()) return
      const ownDialog = resolveOwnDialog()
      if (hasHigherDialogAbove(ownDialog)) return
      const sourceFrame = (ev as CustomEvent<FullscreenEscapeDetail | undefined>).detail?.sourceFrame ?? null
      if (sourceFrame) {
        if (ownDialog && !ownDialog.contains(sourceFrame)) return
        if (!ownDialog && typeof sourceFrame.closest === 'function' && sourceFrame.closest('[role="dialog"]')) return
      }
      exit()
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener(FULLSCREEN_ESCAPE_EVENT, onIframeEscape)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener(FULLSCREEN_ESCAPE_EVENT, onIframeEscape)
    }
  }, [handleEscape, enabled, exit, resolveOwnDialog])

  return { enter, exit, toggle }
}
