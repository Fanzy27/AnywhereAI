/**
 * Unified full-stack reconnect orchestrator for Desktop (Electron), Web/PWA, and Mobile (Capacitor).
 *
 * Why a single entry point:
 *  - Clicking "Reconnect now" or recovering from an outage must coordinate ALL transport layers in order:
 *    1) Desktop Electron main process (`aaSetup.reconnect`): purge dead keep-alive sockets in the local
 *       gateway (`restHttpAgent`/`restHttpsAgent`), tear down stale upstream SSE proxies, and wake
 *       `DeviceNode` WebSocket, `SshRelayManager`, `VaultReplica`, and `PersonalServer`.
 *    2) Renderer SSE mux (`clientStream().reconnectNow()`): abort any hung/half-open SSE fetch, clear
 *       `paused`/`stopped`, reset backoff, force post-reconnect REST & open-session reconciliation, and
 *       return the real connection outcome.
 *    3) Document library SSE (`docSync.reconnect()`): abort stale doc stream / bypass backoff.
 *    4) Optional active session snapshot catch-up (`ensureSnapshot`).
 */
import { clientStream, type ReconnectResult } from '../../lib/api/clientStream'
import { getHub, hubKey } from '../../lib/api/hub'
import { hubClient } from '../../lib/api'
import { triggerTransportReset } from '../../lib/api/transportReset'
import { docSync } from './docSync'
import { ensureSnapshot } from './sessionStore'

export interface ReconnectAllOptions {
  reason?: 'manual' | 'online' | 'wake'
  sessionId?: string
  timeoutMs?: number
}

interface DesktopSetupReconnectBridge {
  reconnect?: (input?: { force?: boolean; reason?: string }) => Promise<unknown>
}

const DESKTOP_WAKE_BOUND_MS = 1_500

let inFlightManual: Promise<ReconnectResult> | null = null
const pendingManualSessionIds = new Set<string>()

async function wakeDesktopMain(reason: string, force: boolean): Promise<void> {
  if (typeof window === 'undefined') return
  const bridge = (window as unknown as { aaSetup?: DesktopSetupReconnectBridge }).aaSetup
  if (typeof bridge?.reconnect !== 'function') return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      bridge.reconnect({ force, reason }).catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, DESKTOP_WAKE_BOUND_MS)
        ;(timer as unknown as { unref?: () => void }).unref?.()
      }),
    ])
  } catch {
    /* best effort */
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function reconnectAll(opts: ReconnectAllOptions = {}): Promise<ReconnectResult> {
  const hub = getHub()
  if (!hub) return { ok: false, state: 'idle' }
  const reason = opts.reason ?? 'manual'

  const run = async (sessionIds: ReadonlySet<string>): Promise<ReconnectResult> => {
    // 0) Immediately abort hung background polling GETs and hung file/PDF/plugin raw fetches so Chromium's
    //    6-socket HTTP/1.1 per-origin pool is 100% cleared before dialing fresh connections.
    hubClient.abortBackgroundRequests()
    triggerTransportReset(reason)
    // 1) Purge stale keep-alive/loopback SSE sockets, rotate wedged gateway agents, and wake DeviceNode/relays on Desktop first.
    await wakeDesktopMain(reason, reason === 'manual' || reason === 'online')
    // 2) Reconnect document library SSE in parallel with the global SSE mux.
    docSync.reconnect()
    // 3) Abort any dead/hung SSE mux and force a real fresh handshake + REST verification + post-reconnect reconciliation.
    const res = await clientStream().reconnectNow(
      opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : undefined,
    )
    // 4) Catch up any focused session snapshots only when reconnect succeeded (avoid extra retry storm while offline).
    if (res.ok && sessionIds.size > 0) {
      const currentHub = getHub()
      if (currentHub) {
        const hk = hubKey(currentHub)
        for (const sid of sessionIds) {
          void ensureSnapshot(hk, sid, { history: false }).catch(() => undefined)
        }
      }
    }
    return res
  }

  if (reason === 'manual') {
    if (opts.sessionId) pendingManualSessionIds.add(opts.sessionId)
    if (inFlightManual) return inFlightManual
    const p = run(pendingManualSessionIds).finally(() => {
      if (inFlightManual === p) {
        inFlightManual = null
        pendingManualSessionIds.clear()
      }
    })
    inFlightManual = p
    return p
  }
  const oneOff = new Set<string>(opts.sessionId ? [opts.sessionId] : [])
  return run(oneOff)
}
