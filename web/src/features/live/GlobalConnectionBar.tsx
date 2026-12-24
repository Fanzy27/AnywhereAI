/**
 * Global SSE connection status bar rendered in Shell across ALL 8 pages (Batch 4 · G2.1 / SHELL-04).
 *
 * - Invisible when connected (`live`), `idle`, `connecting`, or during brief (<8s) silent reconnect blips.
 * - Shows a calm non-blocking strip on `reconnecting` / `offline` with a 1-click "Reconnect now" action.
 * - Shows an explicit warning strip on `auth` (revoked/expired token) with a 1-click link to `#/settings/server`.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw, Settings } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { useLiveMode } from '../../lib/api'
import { clientStream, SILENT_RECONNECT_MS, type ClientStreamState } from '../../lib/api/clientStream'
import { reconnectAll } from './reconnect'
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
  const [retrying, setRetrying] = useState(false)
  const [retryFailed, setRetryFailed] = useState(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (!live) {
      setDisplayState('idle')
      setRetrying(false)
      setRetryFailed(false)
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
      if (cs.state === 'live') {
        setRetrying(false)
        setRetryFailed(false)
      }
      // If currently hidden inside the <8s silent reconnect grace window, schedule a re-check right after it expires.
      if (cs.state === 'reconnecting' && next === 'live') {
        const waitMs = cs.disconnectedSince !== null
          ? Math.max(100, SILENT_RECONNECT_MS - (Date.now() - cs.disconnectedSince) + 120)
          : SILENT_RECONNECT_MS + 120
        revealTimer = window.setTimeout(() => {
          revealTimer = null
          setDisplayState(cs.displayState)
        }, waitMs)
      }
    }
    sync()
    const unsub = cs.onState(() => sync())
    return () => {
      unsub()
      if (revealTimer !== null) window.clearTimeout(revealTimer)
    }
  }, [live])

  const handleReconnect = useCallback(() => {
    if (retrying) return
    setRetrying(true)
    setRetryFailed(false)
    void reconnectAll({ reason: 'manual' }).then((res) => {
      if (!mountedRef.current) return
      setRetrying(false)
      if (res.ok) {
        setRetryFailed(false)
      } else if (res.state !== 'auth') {
        setRetryFailed(true)
        const cs = clientStream()
        setDisplayState(cs.state === 'live' ? 'live' : (cs.displayState === 'live' ? cs.state : cs.displayState))
      }
    }).catch(() => {
      if (!mountedRef.current) return
      setRetrying(false)
      setRetryFailed(true)
    })
  }, [retrying])

  const effectiveDisplayState: ClientStreamState =
    retryFailed && displayState === 'live' && live && clientStream().state !== 'live' && clientStream().state !== 'idle'
      ? clientStream().state
      : displayState
  const shown = resolveGlobalConnectionBarState(live, effectiveDisplayState)
  if (!shown) return null

  const isAuth = shown === 'auth'
  const isOffline = shown === 'offline'
  const textKey = isAuth
    ? 'conn.bar.auth'
    : retryFailed
      ? 'conn.bar.retryFailed'
      : isOffline
        ? 'conn.bar.offline'
        : 'conn.bar.reconnecting'

  return (
    <div
      className={cx('global-conn-bar', isAuth ? 'is-auth' : isOffline || retryFailed ? 'is-offline' : 'is-reconnecting')}
      role={isAuth ? 'alert' : 'status'}
      aria-live="polite"
      data-testid="global-conn-bar"
      data-conn-state={shown}
      data-retrying={retrying ? 'true' : undefined}
    >
      <Dot state={isAuth || isOffline || retryFailed ? 'danger' : 'warn'} />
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
          disabled={retrying}
          aria-busy={retrying || undefined}
          onClick={handleReconnect}
        >
          <RefreshCw size={12} aria-hidden className={retrying ? 'is-spinning' : undefined} />
          <span>{t(retrying ? 'conn.bar.retrying' : 'conn.bar.retry')}</span>
        </button>
      )}
    </div>
  )
}
