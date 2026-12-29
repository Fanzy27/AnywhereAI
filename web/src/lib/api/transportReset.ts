/**
 * Dependency-free transport reset bus shared across `HubClient`, `ClientEventStream`, `reconnectAll()`,
 * and raw `fetch()` file/PDF/plugin loaders.
 *
 * When the user clicks "Reconnect now" or automatic REST-outage self-heal fires, all registered raw fetch
 * owners abort any in-flight/hung transfers immediately so Chromium's 6-connection HTTP/1.1 per-origin pool
 * can never remain permanently pinned behind stalled `/files/raw` or background requests.
 */

export type TransportResetListener = (reason: string) => void

const listeners = new Set<TransportResetListener>()
let resetting = false

export function onTransportReset(fn: TransportResetListener): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function triggerTransportReset(reason: string): void {
  if (resetting) return
  resetting = true
  try {
    for (const fn of [...listeners]) {
      try { fn(reason) } catch { /* isolate listener */ }
    }
  } finally {
    resetting = false
  }
}
