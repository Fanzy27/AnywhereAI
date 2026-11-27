import { useCallback } from 'react'
import { RefreshCw } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { Dot } from '../../ui'
import type { ConnState } from '../../lib/api/stream'

/** Quiet connection state badge: dot + label, "last connected hh:mm" when offline, and a Retry now button.
 *  DESIGN.md: ≤1 accent fill; 44px touch target on phone for the retry button. */
export function ConnBadge({ state, lastLiveAt, onRetry }: { state: ConnState; lastLiveAt?: number; onRetry?: () => void }) {
  const t = useT()
  const tone = state === 'live' ? 'ok' : state === 'auth' || state === 'offline' ? 'danger' : 'warn'
  const offline = state === 'offline' || state === 'reconnecting' || state === 'auth'
  const lastStr = lastLiveAt ? new Date(lastLiveAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null
  const hint = state === 'auth' ? t('live.conn.auth.hint') : t(`live.conn.${state}.hint`)
  const label = state === 'auth' ? t('live.conn.auth') : t(`live.conn.${state}`)

  const handleRetry = useCallback(() => onRetry?.(), [onRetry])

  return (
    <span className="row gap-2 faint conn-badge" role="status" aria-live="polite" title={hint} style={{ fontSize: 'var(--fs-xs, 12px)', alignItems: 'center' }}>
      <Dot state={tone} />
      <span>{label}</span>
      {offline && lastStr && <span className="conn-badge-last">{t('live.conn.lastAt', { time: lastStr })}</span>}
      {offline && onRetry && state !== 'auth' && (
        <button
          type="button"
          className="conn-badge-retry"
          aria-label={t('live.conn.retry')}
          title={t('live.conn.retry')}
          onClick={handleRetry}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 2, minHeight: 44, minWidth: 44, background: 'none', border: 'none', cursor: 'pointer', padding: '0 4px', color: 'inherit' }}
        >
          <RefreshCw size={12} aria-hidden />
          <span style={{ fontSize: 'var(--fs-xs, 12px)' }}>{t('live.conn.retry')}</span>
        </button>
      )}
      {state === 'auth' && <span className="conn-badge-auth faint" style={{ color: 'var(--color-danger, #e53e3e)' }}>{t('live.conn.auth.action')}</span>}
    </span>
  )
}
