/**
 * Composer Enter-key policy for desktop vs mobile.
 *
 * - Desktop: plain Enter submits (or runs slash / picks mention); Shift+Enter inserts a newline.
 * - Mobile (phone breakpoint, Capacitor iOS/Android shell, or coarse touch-only pointer):
 *   plain Enter and Shift+Enter NEVER send — the textarea inserts a newline natively.
 *   Sending is an explicit action (tap Send button, or Cmd/Ctrl+Enter on an attached hardware keyboard).
 * - IME composition (`isComposing || keyCode === 229`) always passes through untouched.
 */
export interface EnterPolicyContext {
  readonly phoneBreakpoint: boolean
  readonly nativeMobile: boolean
  readonly coarseTouchOnly: boolean
}

export interface ComposerEnterEventLike {
  readonly key: string
  readonly shiftKey: boolean
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly altKey: boolean
  readonly isComposing?: boolean
  readonly keyCode?: number
}

export function shouldEnterInsertNewline(ctx: EnterPolicyContext): boolean {
  return ctx.phoneBreakpoint || ctx.nativeMobile || ctx.coarseTouchOnly
}

export function shouldSubmitOnEnterKey(event: ComposerEnterEventLike, newlineOnEnter: boolean): boolean {
  if (event.key !== 'Enter') return false
  if (event.isComposing || event.keyCode === 229) return false
  if (event.altKey) return false
  if (newlineOnEnter) {
    return (event.metaKey || event.ctrlKey) && !event.shiftKey
  }
  return !event.shiftKey
}
