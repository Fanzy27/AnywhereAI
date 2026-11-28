/**
 * Clipboard helper that works in every shell we ship.
 *
 * Inside the Electron shell the renderer's async clipboard API can be unavailable (Electron asks for the
 * `clipboard-sanitized-write` permission, and older builds denied it), which is why inline copy buttons used to
 * show "复制失败". Order: native bridge (always allowed) → async Clipboard API (browser) → legacy textarea copy.
 */
import { writeClipboard } from './native'

export async function copyText(text: string): Promise<boolean> {
  if (writeClipboard(text)) return true
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch { /* fall through */ }
  try {
    const el = document.createElement('textarea')
    el.value = text
    el.setAttribute('readonly', '')
    el.style.position = 'fixed'
    el.style.top = '-1000px'
    el.style.opacity = '0'
    document.body.appendChild(el)
    el.select()
    const ok = document.execCommand('copy')
    el.remove()
    return ok
  } catch {
    return false
  }
}
