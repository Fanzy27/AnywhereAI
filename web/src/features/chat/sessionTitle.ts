/**
 * Session titles in the UI. The hub keeps the real title (`titleSource`: default/auto/user/engine) and maps an untitled
 * session to `''`; older rows still carry the device's old `'New session'` literal or `'…'` from `mapSession`'s old fallback.
 * A session showing one of those is "untitled" — the list shows the i18n placeholder and renaming starts from empty.
 */
import type { TFn } from '../../lib/i18n'

const PLACEHOLDERS = new Set(['', '…', '...', 'New session', 'new session'])

export const isUntitled = (title: string | undefined): boolean => { const v = (title ?? '').trim(); return !v || PLACEHOLDERS.has(v) }

export function sessionTitle(title: string | undefined, t: TFn): string {
  return isUntitled(title) ? t('chat.new.untitled') : (title ?? '').trim()
}
