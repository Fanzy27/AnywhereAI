/**
 * Composer Enter-key policy for desktop vs mobile.
 *
 * - Desktop: plain Enter submits (or runs slash / picks mention); Shift+Enter inserts a newline.
 * - Mobile (phone breakpoint, Capacitor iOS/Android shell, or coarse touch-only pointer):
 *   plain Enter and Shift+Enter NEVER send — the textarea inserts a newline natively.
 *   Sending is an explicit action (tap Send button, or Cmd/Ctrl+Enter on an attached hardware keyboard).
 * - IME composition (`isComposing`, `keyCode === 229`, `key === 'Process'`, and Safari's 60ms
 *   post-`compositionend` grace window via `ui/ime.ts`) always passes through untouched.
 */
import { isDirectImeEvent, type ImeGuard } from '../../ui/ime'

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
  readonly nativeEvent?: { isComposing?: boolean; keyCode?: number } | null
  readonly imeActive?: boolean
}

export function shouldEnterInsertNewline(ctx: EnterPolicyContext): boolean {
  return ctx.phoneBreakpoint || ctx.nativeMobile || ctx.coarseTouchOnly
}

export function shouldSubmitOnEnterKey(
  event: ComposerEnterEventLike,
  newlineOnEnter: boolean,
  imeGuard?: Pick<ImeGuard, 'shouldIgnore'>,
): boolean {
  if (event.key !== 'Enter') return false
  if (isDirectImeEvent(event) || event.imeActive || imeGuard?.shouldIgnore(event)) return false
  if (event.altKey) return false
  if (newlineOnEnter) {
    return (event.metaKey || event.ctrlKey) && !event.shiftKey
  }
  return !event.shiftKey
}
