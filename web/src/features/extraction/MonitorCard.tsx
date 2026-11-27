/**
 * The monitor's status card, shown in the Sources screen only (never in Chat).
 * It answers: is the monitor configured, is it running (built-in worker or the 监控员 bot), what is it doing now.
 */
import type { ReactElement } from 'react'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { Card } from '../../ui'
import { monitorTone, monitorTodayCandidates, useMonitor, type MonitorData } from '../../lib/api/monitor'

export function MonitorCard(): ReactElement {
  const t = useT(), lang = useLang()
  const monitor = useMonitor()
  const m = monitor.data
  const tone = monitorTone(m)
  const today = monitorTodayCandidates(m)
  return (
    <Card as="section" className={cxMonitor('sources-monitor', tone)} aria-label={t('sources.monitor.title')}>
      <div className="sources-monitor-head">
        <span className="sources-monitor-name">{t('sources.monitor.title')}</span>
        <span className={cxMonitor('sources-monitor-status', tone)}>
          <span className="sources-monitor-dot" aria-hidden />
          {t(`sources.monitor.tone.${tone}`)}
        </span>
      </div>
      <p className="sources-monitor-sub">
        {m === null
          ? t('common.loading')
          : m.mode === 'bot'
            ? t('sources.monitor.mode.bot', { device: m.bot?.deviceName ?? '—' })
            : t('sources.monitor.mode.worker')}
        {m !== null && <>{' · '}{t('sources.monitor.model', { model: m.model || '—' })}</>}
      </p>
      {m !== null && (!m.enabled || !m.configured) ? (
        <p className="sources-monitor-warn">{t(m.enabled ? 'sources.monitor.notConfigured' : 'sources.monitor.disabled')}</p>
      ) : null}
      <dl className="sources-monitor-stats">
        <div><dt>{t('sources.monitor.queue')}</dt><dd>{m ? m.queue.pendingWindows : '—'}{m && m.queue.processingWindows > 0 ? ` +${m.queue.processingWindows}` : ''}</dd></div>
        <div><dt>{t('sources.monitor.today')}</dt><dd>{m ? today : '—'}</dd></div>
        <div><dt>{t('sources.monitor.tokens')}</dt><dd>{m ? m.today.tokens : '—'}</dd></div>
      </dl>
      {m?.lastError !== undefined ? <p className="sources-monitor-warn">{t('sources.monitor.lastError', { code: m.lastError })}</p> : null}
      {m !== null && m.recentWindows.length > 0 ? (
        <ul className="sources-monitor-list">
          {m.recentWindows.slice(0, 3).map((w) => (
            <li key={w.id}>
              <span className="sources-monitor-list-main">{w.sourceName ?? w.sourceId}{w.subjectLabel ? ` · ${w.subjectLabel}` : ''}</span>
              <span className="sources-monitor-list-meta">
                {t('sources.monitor.window', { n: w.eventCount, state: t(`sources.monitor.state.${w.state}`) })}
                {w.closedAt > 0 ? ` · ${relTime(new Date(w.closedAt).toISOString(), lang)}` : ''}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="sources-monitor-empty">{t('sources.monitor.empty')}</p>
      )}
      <p className="sources-monitor-note">{t('sources.monitor.note')}</p>
    </Card>
  )
}

const cxMonitor = (base: string, tone: string): string => [base, `is-${tone}`].join(' ')

export type { MonitorData }
