import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { Dot } from '../../ui'
import type { ConnState } from '../../lib/api/stream'

/** Quiet connection state badge: dot + label, "last connected hh:mm" when offline, and a Retry now button.
 *  DESIGN.md: ≤1 accent fill; 44px touch target on phone for the retry button. */
export function ConnBadge({ state, lastLiveAt, onRetry }: { state: ConnState; lastLiveAt?: number; onRetry?: () => void | Promise<unknown> }) {
  const t = useT()
  const [retrying, setRetrying] = useState(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => {
    if (state === 'live') setRetrying(false)
  }, [state])
  const tone = state === 'live' ? 'ok' : state === 'auth' || state === 'offline' ? 'danger' : 'warn'
  const offline = state === 'offline' || state === 'reconnecting' || state === 'auth'
  const lastStr = lastLiveAt ? new Date(lastLiveAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null
  const hint = state === 'auth' ? t('live.conn.auth.hint') : t(`live.conn.${state}.hint`)
  const label = state === 'auth' ? t('live.conn.auth') : t(`live.conn.${state}`)

  const handleRetry = useCallback(() => {
    if (retrying || !onRetry) return
    const res = onRetry()
    if (res && typeof (res as Promise<unknown>).then === 'function') {
      setRetrying(true)
      void (res as Promise<unknown>).catch(() => undefined).finally(() => {
        if (mountedRef.current) setRetrying(false)
      })
    }
  }, [onRetry, retrying])

  return (
    <span className="row gap-2 faint conn-badge" role="status" aria-live="polite" title={hint} style={{ fontSize: 'var(--fs-xs, 12px)', alignItems: 'center' }}>
      <Dot state={tone} />
      <span>{label}</span>
      {offline && lastStr && <span className="conn-badge-last">{t('live.conn.lastAt', { time: lastStr })}</span>}
      {offline && onRetry && state !== 'auth' && (
        <button
          type="button"
          className="conn-badge-retry"
          aria-label={t(retrying ? 'conn.bar.retrying' : 'live.conn.retry')}
          title={t(retrying ? 'conn.bar.retrying' : 'live.conn.retry')}
          disabled={retrying}
          aria-busy={retrying || undefined}
          onClick={handleRetry}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 2, minHeight: 44, minWidth: 44, background: 'none', border: 'none', cursor: retrying ? 'default' : 'pointer', padding: '0 4px', color: 'inherit', opacity: retrying ? 0.65 : 1 }}
        >
          <RefreshCw size={12} aria-hidden className={retrying ? 'is-spinning' : undefined} />
          <span style={{ fontSize: 'var(--fs-xs, 12px)' }}>{t(retrying ? 'conn.bar.retrying' : 'live.conn.retry')}</span>
        </button>
      )}
      {state === 'auth' && <span className="conn-badge-auth faint" style={{ color: 'var(--color-danger, #e53e3e)' }}>{t('live.conn.auth.action')}</span>}
    </span>
  )
}
