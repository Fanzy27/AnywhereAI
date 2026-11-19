import { useT } from '../../lib/i18n'
import { Dot } from '../../ui'
import type { ConnState } from '../../lib/api/stream'

/** Quiet connection state for the chat header: a dot + one word (DESIGN.md: state as a single dot with an accessible label). */
export function ConnBadge({ state }: { state: ConnState }) {
  const t = useT()
  const tone = state === 'live' ? 'ok' : state === 'offline' ? 'danger' : 'warn'
  return <span className="row gap-2 faint" role="status" aria-live="polite" title={t(`live.conn.${state}.hint`)} style={{ fontSize: 'var(--fs-xs, 12px)' }}><Dot state={tone} />{t(`live.conn.${state}`)}</span>
}
