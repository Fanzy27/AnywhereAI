/**
 * Chinese/CJK IME composition guard shared by Shell shortcuts, Overlays, and Pickers.
 * Covers:
 *  - Standard `KeyboardEvent.isComposing` & React `nativeEvent.isComposing`
 *  - Legacy Chromium/WebKit `keyCode === 229` & `key === 'Process'`
 *  - macOS Safari/WebKit race where `compositionend` fires immediately before the confirming `Enter`/`Escape` keydown
 *    (tracked via a short grace window).
 */

export const DEFAULT_IME_GRACE_MS = 60

export interface ImeKeyboardEventLike {
  key?: string
  keyCode?: number
  isComposing?: boolean
  nativeEvent?: { isComposing?: boolean; keyCode?: number } | null
}

export interface ImeTargetLike {
  isConnected?: boolean
}

export interface ImeGuard {
  onCompositionStart: (target?: EventTarget | ImeTargetLike | null) => void
  onCompositionEnd: () => void
  reset: () => void
  isActive: () => boolean
  shouldIgnore: (e: ImeKeyboardEventLike) => boolean
}

function asConnectableTarget(target: EventTarget | ImeTargetLike | null | undefined): ImeTargetLike | null {
  if (!target || typeof target !== 'object') return null
  return 'isConnected' in target && typeof (target as ImeTargetLike).isConnected === 'boolean'
    ? (target as ImeTargetLike)
    : null
}

export function isDirectImeEvent(e: ImeKeyboardEventLike): boolean {
  return Boolean(
    e.isComposing
      || e.nativeEvent?.isComposing
      || e.keyCode === 229
      || e.nativeEvent?.keyCode === 229
      || e.key === 'Process',
  )
}

export function createImeGuard(opts: { now?: () => number; graceMs?: number } = {}): ImeGuard {
  const now = opts.now ?? (() => Date.now())
  const graceMs = opts.graceMs ?? DEFAULT_IME_GRACE_MS
  let composing = false
  let composingTarget: ImeTargetLike | null = null
  let lastEndedAt = -Infinity

  const isActive = () => {
    if (composing && composingTarget && composingTarget.isConnected === false) {
      composing = false
      composingTarget = null
    }
    return composing || (now() - lastEndedAt <= graceMs)
  }

  return {
    onCompositionStart: (target?: EventTarget | ImeTargetLike | null) => {
      composing = true
      composingTarget = asConnectableTarget(target)
    },
    onCompositionEnd: () => {
      composing = false
      composingTarget = null
      lastEndedAt = now()
    },
    reset: () => {
      composing = false
      composingTarget = null
      lastEndedAt = -Infinity
    },
    isActive,
    shouldIgnore: (e: ImeKeyboardEventLike) => isDirectImeEvent(e) || isActive(),
  }
}

let globalInstalled = false
const globalGuard = createImeGuard()

/** Idempotently installs capture-phase composition listeners on `document` for global Escape/shortcut guards. */
export function installGlobalImeTracker(): void {
  if (globalInstalled || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
  globalInstalled = true
  document.addEventListener('compositionstart', (ev) => { globalGuard.onCompositionStart(ev.target) }, true)
  document.addEventListener('compositionend', () => { globalGuard.onCompositionEnd() }, true)
  document.addEventListener('blur', () => {
    // Safety reset if an element loses focus mid-composition without firing compositionend.
    if (globalGuard.isActive()) globalGuard.reset()
  }, true)
}

/** True if the keyboard event is part of an active or just-ended CJK/IME composition. */
export function isImeEvent(e: ImeKeyboardEventLike): boolean {
  installGlobalImeTracker()
  return globalGuard.shouldIgnore(e)
}

installGlobalImeTracker()
