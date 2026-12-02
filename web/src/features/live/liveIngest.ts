/**
 * Wires the single mux (`lib/api/clientStream.ts`) into the session cache (`sessionStore.ts`).
 *
 * Started once by a live-mode page: from then on every cached session is kept current by one connection, and the
 * chat page's "new chat" / streaming / approvals all arrive without per-session subscriptions. A credentials change
 * drops the old cache (it belongs to another hub/account); a reconnect realigns the sessions that are currently open
 * because the mux has no replay and forwards no `reset` frames.
 */
import { clientStream, type ClientFrame, type ClientStreamState } from '../../lib/api/clientStream'
import { getHub, hubKey, onHubChange } from '../../lib/api/hub'
import { refreshOpenSessions, storeApplyFrame, storeClear, storeMarkAllStale } from './sessionStore'
import { patchCachedSessionLifecycle, patchCachedSessionMeta } from './useLive'
import { docSync } from './docSync'

let installed = false
let lastState: ClientStreamState = 'idle'
let unsubs: (() => void)[] = []

function onFrame(frame: ClientFrame): void {
  const hub = getHub()
  if (!hub) return
  const hk = hubKey(hub)
  const { sessionId, msg } = frame
  if (msg.type === 'event' && msg.event.kind === 'doc_written') {
    // Document receipts are useful for every session, not just the one on screen (kept from the per-session stream).
    const e = msg.event
    void docSync.receiveWrite(e.path, e.revision, e.changesetId)
  }
  storeApplyFrame(hk, sessionId, msg)
  // Keep the global sessions list cache live on EVERY tab (Home / Inbox / Docs / Chat) and during background-resume
  // SSE delta replay, even before the user navigates back into the Chat page.
  if (msg.type === 'meta') {
    patchCachedSessionMeta(hk, msg.session)
  } else if (msg.type === 'event') {
    patchCachedSessionLifecycle(hk, msg.event)
  }
}

/** Idempotent: installs the frame/state subscription and starts the mux. No-op without a hub. */
export function installLiveIngest(): void {
  if (installed) return
  installed = true
  const stream = clientStream()
  unsubs = [
    stream.subscribe(onFrame),
    stream.onState((state) => {
      const hub = getHub()
      if (hub && state === 'live' && lastState !== 'live') {
        const hk = hubKey(hub)
        // When SSE reconnected with a valid replay cursor (`?after=`), Postgres replay streams all missed frames
        // directly to `onFrame`; only mark stale & refetch snapshots on cursor-less connects or explicit `reset`.
        if (!stream.lastConnectUsedCursor) {
          storeMarkAllStale(hk)
          refreshOpenSessions(hk)
        }
      }
      lastState = state
    }),
    stream.subscribeReset(() => {
      const hub = getHub()
      if (!hub) return
      const hk = hubKey(hub)
      storeMarkAllStale(hk)
      refreshOpenSessions(hk)
    }),
    onHubChange(() => {
      storeClear()                 // never paint another account's sessions
      lastState = 'idle'
    }),
  ]
  if (getHub()) stream.start()
}

/** Test/teardown seam: detach the wiring and forget the cache (the mux itself is a separate singleton). */
export function uninstallLiveIngest(): void {
  for (const off of unsubs) off()
  unsubs = []
  installed = false
  lastState = 'idle'
  storeClear()
}
