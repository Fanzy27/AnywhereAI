import type { TFn } from '../../lib/i18n'
/** User-facing text for a hub error code: `live.err.<code>` when we have one, else a generic line carrying the code. */
export function errText(t: TFn, code: string): string {
  const k = `live.err.${code}`
  const s = t(k)
  return s === k ? t('live.err.generic', { code }) : s
}
