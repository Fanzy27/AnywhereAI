/**
 * Human-readable labels for sources, subjects and accounts.
 *
 * Some platforms only hand us opaque identifiers — a WeChat openid looks like `o9cq80yl09H5w8Pp`.
 * Those belong in ids, never in the UI: older rows in the hub may still carry them in a label, so the
 * display layer strips the parenthesised identifier and keeps the readable part.
 */
const OPAQUE_PAREN = /\s*[（(]\s*o[A-Za-z0-9_-]{11,}\s*[)）]/g

export function displayLabel(label: string | null | undefined): string {
  if (!label) return ''
  const cleaned = label.replace(OPAQUE_PAREN, '').trim()
  return cleaned || label
}
