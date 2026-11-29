import type { ClientStreamState } from './api/clientStream'

/**
 * Pure connectivity derivation:
 * - If browser reports offline (`navigator.onLine === false`), UI is offline immediately.
 * - In live mode, `idle` / `connecting` / transient `reconnecting` stay usable so boot and short drops don't lock the composer.
 * - Once the mux transitions to `offline` or `auth`, the client is offline.
 */
export function computeOnlineState(browserOnline: boolean, live: boolean, streamState: ClientStreamState): boolean {
  return browserOnline && (!live || (streamState !== 'offline' && streamState !== 'auth'))
}
