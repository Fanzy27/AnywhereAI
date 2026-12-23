/**
 * Session titles in the UI. The hub keeps the real title (`titleSource`: default/auto/user/engine) and maps an untitled
 * session to `''`; older rows still carry the device's old `'New session'` literal or `'…'` from `mapSession`'s old fallback.
 * A session showing one of those is "untitled" — the list shows the i18n placeholder and renaming starts from empty.
 * Existing historical and user-renamed titles are always displayed verbatim without retroactive rewriting.
 */
import type { TFn } from '../../lib/i18n'
import {
  deriveSessionTitle,
  isUntitledPlaceholder,
  type DeriveSessionTitleOptions,
  type SessionTitleAttachment,
} from '../../../../packages/protocol/src/session-title.ts'

export const isUntitled = (title: string | undefined): boolean => isUntitledPlaceholder(title)

export function sessionTitle(title: string | undefined, t: TFn): string {
  return isUntitled(title) ? t('chat.new.untitled') : (title ?? '').trim()
}

export function deriveDraftSessionTitle(
  text: string,
  opts?: {
    readonly attachments?: readonly SessionTitleAttachment[]
    readonly locale?: 'zh' | 'en'
    readonly fallback?: string
    readonly maxWidth?: number
  },
): string {
  const deriveOpts: DeriveSessionTitleOptions = {
    ...(opts?.attachments ? { attachments: opts.attachments } : {}),
    ...(opts?.locale ? { locale: opts.locale } : {}),
    ...(opts?.fallback !== undefined ? { fallback: opts.fallback } : {}),
    ...(opts?.maxWidth !== undefined ? { maxWidth: opts.maxWidth } : {}),
  }
  return deriveSessionTitle(text, deriveOpts)
}
