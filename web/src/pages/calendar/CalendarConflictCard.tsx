/**
 * Side-by-side external calendar sync conflict card shared between Calendar drawer and Live Inbox.
 * Resolution values match Core: `'keep_local' | 'keep_remote' | 'keep_both'`.
 */
import { useState } from 'react'
import { CalendarClock, MapPin } from 'lucide-react'
import { AlertTriangle, Globe } from '../../ui/icons'
import { useLang, useT, type TFn } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { dayLabel, relTime } from '../../lib/format'
import { BrandIcon, Button, Card, cx } from '../../ui'
import { docSync } from '../../features/live/docSync'
import { errText } from '../../features/live/errors'
import {
  calendarSyncApi,
  syncProviderName,
  type CalendarConflictResolution,
  type CalendarConflictSide,
  type CalendarSyncConflict,
} from '../../lib/api/calendarSync'
import './calendar.css'

function formatSideWhen(side: CalendarConflictSide, lang: 'zh' | 'en', t: TFn): string {
  if (!side.start) return '—'
  const d = new Date(side.start)
  if (Number.isNaN(+d)) return side.start
  const day = dayLabel(side.start, lang)
  if (side.allDay) return `${day} · ${t('calendar.allDay')}`
  const pad = (n: number) => String(n).padStart(2, '0')
  const startHm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const e = side.end ? new Date(side.end) : null
  const endHm = e && !Number.isNaN(+e) ? `${pad(e.getHours())}:${pad(e.getMinutes())}` : ''
  return endHm ? `${day} · ${startHm}–${endHm}` : `${day} · ${startHm}`
}

export function CalendarConflictCard({
  conflict,
  onResolved,
  emphasized,
}: {
  conflict: CalendarSyncConflict
  onResolved?: () => Promise<void> | void
  emphasized?: boolean
}) {
  const t = useT()
  const lang = useLang()
  const { toast } = useStore()
  const [busy, setBusy] = useState<CalendarConflictResolution | null>(null)
  const [error, setError] = useState<string | null>(null)

  const providerLabel = syncProviderName(conflict.provider, t)
  const remoteLabel = conflict.connectionName || providerLabel
  const local = conflict.local
  const remote = conflict.remote

  const titleDiff = !local.deleted && !remote.deleted && local.title !== remote.title
  const timeDiff = !local.deleted && !remote.deleted && (
    local.start !== remote.start || local.end !== remote.end || !!local.allDay !== !!remote.allDay
  )
  const locDiff = !local.deleted && !remote.deleted && (local.location ?? '') !== (remote.location ?? '')
  const showLoc = Boolean(local.location || remote.location)

  const resolve = async (resolution: CalendarConflictResolution): Promise<void> => {
    if (busy) return
    setBusy(resolution)
    setError(null)
    try {
      await calendarSyncApi.resolveConflict(conflict.id, resolution)
      await docSync.hydrate().catch(() => undefined)
      await onResolved?.()
      toast(t('inbox.sync.resolved'), { tone: 'ok' })
    } catch (e) {
      const code = isApiError(e) ? e.code : 'E_NETWORK'
      setError(t('inbox.sync.resolveError', { error: errText(t, code) }))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Card as="article" className={cx('cal-conflict-card', emphasized && 'is-emphasized')} aria-label={remote.title || local.title || t('inbox.sync.kind')}>
      <div className="cal-conflict-head">
        <span className="cal-conflict-kind">
          {conflict.provider === 'feishu' || conflict.provider === 'lark'
            ? <BrandIcon brand="feishu" variant="mono" size={14} />
            : <Globe size={14} aria-hidden />}
          <span>{t('inbox.sync.kind')}</span>
        </span>
        {conflict.createdAt > 0 && (
          <span className="faint" style={{ fontSize: 'var(--fs-xs)' }}>
            {relTime(new Date(conflict.createdAt).toISOString(), lang)}
          </span>
        )}
      </div>

      <div className="cal-conflict-diff">
        <div className="cal-conflict-col">
          <div className="cal-conflict-colhead">
            <span>{t('inbox.sync.local')}</span>
            <span className="faint clamp-1">{conflict.docPath}</span>
          </div>
          {local.deleted ? (
            <p className="muted cal-conflict-deleted">{t('inbox.sync.deleted')}</p>
          ) : (
            <div className="stack gap-2">
              <div className={cx('cal-conflict-title', titleDiff && 'is-diff')}>{local.title || '—'}</div>
              <div className={cx('cal-conflict-meta', timeDiff && 'is-diff')}>
                <CalendarClock size={13} aria-hidden />
                <span>{formatSideWhen(local, lang, t)}</span>
              </div>
              {showLoc && (
                <div className={cx('cal-conflict-meta', locDiff && 'is-diff')}>
                  <MapPin size={13} aria-hidden />
                  <span>{local.location || t('inbox.sync.noLocation')}</span>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="cal-conflict-col">
          <div className="cal-conflict-colhead">
            <span>{t('inbox.sync.remote', { name: remoteLabel })}</span>
            <span className="faint">{providerLabel}</span>
          </div>
          {remote.deleted ? (
            <p className="muted cal-conflict-deleted">{t('inbox.sync.deleted')}</p>
          ) : (
            <div className="stack gap-2">
              <div className={cx('cal-conflict-title', titleDiff && 'is-diff')}>{remote.title || '—'}</div>
              <div className={cx('cal-conflict-meta', timeDiff && 'is-diff')}>
                <CalendarClock size={13} aria-hidden />
                <span>{formatSideWhen(remote, lang, t)}</span>
              </div>
              {showLoc && (
                <div className={cx('cal-conflict-meta', locDiff && 'is-diff')}>
                  <MapPin size={13} aria-hidden />
                  <span>{remote.location || t('inbox.sync.noLocation')}</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {error && (
        <div className="calendar-err" role="alert">
          <AlertTriangle size={14} aria-hidden />
          <span>{error}</span>
        </div>
      )}

      <div className="cal-conflict-actions" role="group" aria-label={t('inbox.sync.kind')}>
        <Button size="sm" variant="primary" disabled={busy !== null} onClick={() => void resolve('keep_local')}>
          {t('inbox.sync.keepMine')}
        </Button>
        <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void resolve('keep_remote')}>
          {t('inbox.sync.useExternal')}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void resolve('keep_both')}>
          {t('inbox.sync.keepBoth')}
        </Button>
      </div>
    </Card>
  )
}
