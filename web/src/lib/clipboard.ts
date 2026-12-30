/**
 * Clipboard helpers & universal copy-shortcut safeguard that work in every shell we ship.
 *
 * Inside the Electron shell the renderer's async clipboard API can be unavailable (Electron asks for the
 * `clipboard-sanitized-write` permission, and older builds denied it), which is why inline copy buttons used to
 * show "复制失败". Order: native bridge (always allowed) → async Clipboard API (browser) → legacy textarea copy.
 */
import { writeClipboard } from './native'

export const XTERM_SELECTION_THEME = {
  selectionBackground: 'rgba(64, 156, 255, 0.34)',
  selectionInactiveBackground: 'rgba(64, 156, 255, 0.18)',
} as const

export type ClipboardReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'empty' | 'denied' }

/** Read plain text from the clipboard (works on Electron main frame, secure browsers, and Capacitor WebViews). */
export async function readClipboardText(): Promise<ClipboardReadResult> {
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
      return { ok: false, reason: 'denied' }
    }
    const text = await navigator.clipboard.readText()
    if (typeof text === 'string' && text.trim()) return { ok: true, text: text.trim() }
    return { ok: false, reason: 'empty' }
  } catch {
    return { ok: false, reason: 'denied' }
  }
}

export async function copyText(text: string): Promise<boolean> {
  if (writeClipboard(text)) return true
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch { /* fall through */ }
  try {
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const sel = window.getSelection?.() ?? null
    const savedRanges: Range[] = []
    if (sel) {
      for (let i = 0; i < sel.rangeCount; i++) savedRanges.push(sel.getRangeAt(i).cloneRange())
    }
    const el = document.createElement('textarea')
    el.value = text
    el.setAttribute('readonly', '')
    el.style.position = 'fixed'
    el.style.top = '-1000px'
    el.style.opacity = '0'
    document.body.appendChild(el)
    el.focus?.({ preventScroll: true })
    el.select()
    try { el.setSelectionRange?.(0, el.value.length) } catch { /* ignore */ }
    const ok = document.execCommand('copy')
    el.remove()
    if (sel && savedRanges.length > 0) {
      sel.removeAllRanges()
      for (const r of savedRanges) sel.addRange(r)
    }
    prevFocus?.focus?.({ preventScroll: true })
    return ok
  } catch {
    return false
  }
}

export function isMacPlatform(nav: { platform?: string; userAgent?: string } | undefined = typeof navigator !== 'undefined' ? navigator : undefined): boolean {
  if (!nav) return false
  return /Mac|iPhone|iPad|iPod/i.test(nav.platform || nav.userAgent || '')
}

function isTextInputLike(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (!el) return false
  const tag = el.tagName
  if (tag === 'TEXTAREA') return true
  if (tag !== 'INPUT') return false
  const type = ((el as HTMLInputElement).type || 'text').toLowerCase()
  return !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(type)
}

function readInputSelection(el: HTMLInputElement | HTMLTextAreaElement): { hasRange: boolean; text: string } {
  try {
    const start = el.selectionStart
    const end = el.selectionEnd
    if (typeof start === 'number' && typeof end === 'number' && start !== end) {
      const lo = Math.min(start, end)
      const hi = Math.max(start, end)
      return { hasRange: true, text: el.value.slice(lo, hi) }
    }
  } catch {
    // Some specialized input types disallow selectionStart/selectionEnd.
  }
  return { hasRange: false, text: '' }
}

export function getDomSelectionText(doc: Document = document): string {
  const win = doc.defaultView
  const sel = win?.getSelection?.() ?? doc.getSelection?.() ?? null
  if (sel && !sel.isCollapsed) {
    const text = sel.toString()
    if (text.length > 0) return text
  }
  const active = doc.activeElement
  const shadow = active?.shadowRoot as (ShadowRoot & { getSelection?: () => Selection | null }) | null | undefined
  if (shadow && typeof shadow.getSelection === 'function') {
    const shadowSel = shadow.getSelection()
    if (shadowSel && !shadowSel.isCollapsed) {
      const text = shadowSel.toString()
      if (text.length > 0) return text
    }
  }
  if (active && active.tagName === 'IFRAME') {
    try {
      const frameDoc = (active as HTMLIFrameElement).contentDocument
      if (frameDoc) return readSelectedText(frameDoc)
    } catch {
      // Cross-origin / opaque sandboxed iframe handles its own selection.
    }
  }
  return ''
}

/**
 * Returns whichever text is actively selected: focused input/textarea selection first,
 * falling back to DOM / Shadow DOM / same-origin iframe selection (even when a text field kept focus with an empty caret).
 */
export function readSelectedText(doc: Document = document): string {
  const active = doc.activeElement
  if (isTextInputLike(active)) {
    const { hasRange, text } = readInputSelection(active)
    if (hasRange && text.length > 0) return text
  }
  return getDomSelectionText(doc)
}

function isCopyKey(e: Pick<KeyboardEvent, 'key' | 'code'>): boolean {
  const key = String(e.key || '')
  if (key.toLowerCase() === 'c') return true
  return e.code === 'KeyC' && !/^[a-z]$/i.test(key)
}

export function isCopyShortcutEvent(
  e: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'repeat'>,
  mac: boolean = isMacPlatform(),
): boolean {
  if (e.altKey || e.shiftKey || e.repeat) return false
  const mod = mac ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey)
  if (!mod) return false
  return isCopyKey(e)
}

/**
 * Ensures Cmd+C (macOS) / Ctrl+C (Win/Linux) reliably copies any active text selection across the app:
 *  - Fixes the classic focus trap where a text input holds focus with a collapsed caret while DOM text is selected.
 *  - Handles non-Latin / Chinese IME and CapsLock via `code === 'KeyC'`.
 *  - Falls back to `copyText()` if native `copy` does not fire on a keydown (e.g. non-editable focus quirks in Electron).
 *  - Leaves native rich copy untouched when the browser handles `copy` normally, and defers `.xterm` to `bindXtermCopyShortcut`.
 */
export function installGlobalCopyShortcut(targetWindow: Window = window): () => void {
  const doc = targetWindow.document
  let copyEventSeen = false
  let fallbackTimer: number | undefined

  const clearFallback = () => {
    if (fallbackTimer !== undefined) {
      targetWindow.clearTimeout(fallbackTimer)
      fallbackTimer = undefined
    }
  }

  const onCopy = (e: ClipboardEvent) => {
    copyEventSeen = true
    clearFallback()
    if (e.defaultPrevented) return
    const active = doc.activeElement
    if (isTextInputLike(active)) {
      const { hasRange } = readInputSelection(active)
      if (!hasRange) {
        const domText = getDomSelectionText(doc)
        if (domText.length > 0) {
          try { e.clipboardData?.setData('text/plain', domText) } catch { /* ignore */ }
          e.preventDefault()
          void copyText(domText)
        }
      }
    }
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || !isCopyShortcutEvent(e)) return
    const targetEl = e.target instanceof Element ? e.target : null
    if (targetEl?.closest('.xterm')) return

    const active = doc.activeElement
    if (isTextInputLike(active)) {
      const { hasRange } = readInputSelection(active)
      if (!hasRange) {
        const domText = getDomSelectionText(doc)
        if (domText.length > 0) {
          e.preventDefault()
          void copyText(domText)
        }
        return
      }
    }

    const selected = readSelectedText(doc)
    if (!selected) return

    copyEventSeen = false
    clearFallback()
    fallbackTimer = targetWindow.setTimeout(() => {
      fallbackTimer = undefined
      if (!copyEventSeen) {
        void copyText(selected)
      }
    }, 0)
  }

  doc.addEventListener('copy', onCopy)
  targetWindow.addEventListener('keydown', onKeyDown, true)
  return () => {
    clearFallback()
    doc.removeEventListener('copy', onCopy)
    targetWindow.removeEventListener('keydown', onKeyDown, true)
  }
}

export interface XtermCopyable {
  hasSelection(): boolean
  getSelection(): string
  attachCustomKeyEventHandler(fn: (e: KeyboardEvent) => boolean): void
}

/**
 * Enables Cmd+C (macOS), Ctrl+C / Ctrl+Shift+C (Windows/Linux), and Electron Edit→Copy menu
 * to copy selected text inside xterm.js terminals without interrupting Ctrl+C SIGINT when nothing is selected.
 */
export function bindXtermCopyShortcut(screen: XtermCopyable, hostEl: HTMLElement): () => void {
  const mac = isMacPlatform()
  screen.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== 'keydown' || ev.altKey) return true
    if (!isCopyKey(ev)) return true
    const isMacCopy = mac && ((ev.metaKey && !ev.ctrlKey && !ev.shiftKey) || (ev.ctrlKey && ev.shiftKey && !ev.metaKey))
    const isOtherCopy = !mac && ev.ctrlKey && !ev.metaKey
    if ((isMacCopy || isOtherCopy) && screen.hasSelection()) {
      const selected = screen.getSelection()
      if (selected) {
        ev.preventDefault()
        void copyText(selected)
        return false
      }
    }
    return true
  })

  const onCopy = (e: ClipboardEvent) => {
    if (!screen.hasSelection()) return
    const selected = screen.getSelection()
    if (!selected) return
    try { e.clipboardData?.setData('text/plain', selected) } catch { /* ignore */ }
    e.preventDefault()
    void copyText(selected)
  }

  hostEl.addEventListener('copy', onCopy)
  return () => {
    hostEl.removeEventListener('copy', onCopy)
  }
}
