/**
 * Global SSE connection status bar rendered in Shell across ALL 8 pages (Batch 4 · G2.1 / SHELL-04).
 *
 * - Invisible when connected (`live`), `idle`, `connecting`, or during brief (<8s) silent reconnect blips.
 * - Shows a calm non-blocking strip on `reconnecting` / `offline` with a 1-click "Reconnect now" action.
 * - Shows an explicit warning strip on `auth` (revoked/expired token) with a 1-click link to `#/settings/server`.
 */
import { useEffect, useState } from 'react'
import { RefreshCw, Settings } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { useLiveMode } from '../../lib/api'
import { clientStream, deriveDisplayConnState, SILENT_RECONNECT_MS, type ClientStreamState } from '../../lib/api/clientStream'
import type { PageId } from '../../lib/router'
import { Dot, cx } from '../../ui'

export type GlobalBarVisibleState = 'reconnecting' | 'offline' | 'auth' | null

export function resolveGlobalConnectionBarState(
  live: boolean,
  displayState: ClientStreamState,
): GlobalBarVisibleState {
  if (!live) return null
  if (displayState === 'reconnecting' || displayState === 'offline' || displayState === 'auth') {
    return displayState
  }
  return null
}

export function GlobalConnectionBar({ go }: { go: (page: PageId, param?: string) => void }) {
  const live = useLiveMode()
  const t = useT()
  const [displayState, setDisplayState] = useState<ClientStreamState>(() =>
    live ? clientStream().displayState : 'idle',
  )

  useEffect(() => {
    if (!live) {
      setDisplayState('idle')
      return
    }
    const cs = clientStream()
    let revealTimer: number | null = null
    const sync = () => {
      if (revealTimer !== null) {
        window.clearTimeout(revealTimer)
        revealTimer = null
      }
      const next = cs.displayState
      setDisplayState(next)
      // If currently hidden inside the <8s silent reconnect grace window, schedule a re-check right after it expires.
      if (cs.state === 'reconnecting' && next === 'live') {
        revealTimer = window.setTimeout(() => {
          revealTimer = null
          setDisplayState(deriveDisplayConnState(cs.state, cs.disconnectedSince))
        }, SILENT_RECONNECT_MS + 120)
      }
    }
    sync()
    const unsub = cs.onState(() => sync())
    return () => {
      unsub()
      if (revealTimer !== null) window.clearTimeout(revealTimer)
    }
  }, [live])

  const shown = resolveGlobalConnectionBarState(live, displayState)
  if (!shown) return null

  const isAuth = shown === 'auth'
  const isOffline = shown === 'offline'
  const textKey = isAuth ? 'conn.bar.auth' : isOffline ? 'conn.bar.offline' : 'conn.bar.reconnecting'

  return (
    <div
      className={cx('global-conn-bar', isAuth ? 'is-auth' : isOffline ? 'is-offline' : 'is-reconnecting')}
      role={isAuth ? 'alert' : 'status'}
      aria-live="polite"
      data-testid="global-conn-bar"
      data-conn-state={shown}
    >
      <Dot state={isAuth || isOffline ? 'danger' : 'warn'} />
      <span className="global-conn-text clamp-1">{t(textKey)}</span>
      {isAuth ? (
        <button
          type="button"
          className="global-conn-btn"
          data-testid="global-conn-reauth"
          onClick={() => go('settings', 'server')}
        >
          <Settings size={12} aria-hidden />
          <span>{t('conn.bar.reauth')}</span>
        </button>
      ) : (
        <button
          type="button"
          className="global-conn-btn"
          data-testid="global-conn-retry"
          onClick={() => clientStream().kick()}
        >
          <RefreshCw size={12} aria-hidden />
          <span>{t('conn.bar.retry')}</span>
        </button>
      )}
    </div>
  )
}
