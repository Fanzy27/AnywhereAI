/**
 * The monitor's status card, shown in the Sources screen only (never in Chat).
 * It answers: is the monitor configured, is it running (built-in worker or the 监控员 bot), when did it last
 * digest something. Per-window records deliberately do NOT live here — each source's own Analysis tab already
 * lists its windows, and repeating them here leaked internal ids (e.g. a raw WeChat openid) into the overview.
 */
import { useState, type ReactElement } from 'react'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { Button, Card } from '../../ui'
import { monitorTone, monitorTodayCandidates, useMonitor, type MonitorData } from '../../lib/api/monitor'
import { BuiltinBotRulesModal, BuiltinBotRuleTriggerButton } from '../bots/BuiltinBotRules'

export function MonitorCard(): ReactElement {
  const t = useT(), lang = useLang()
  const monitor = useMonitor()
  const [rulesOpen, setRulesOpen] = useState(false)
  const m = monitor.data
  const tone = monitorTone(m)
  const today = monitorTodayCandidates(m)
  // Hub-owned, optional: absent until per-window worker sessions ship, then rendered honestly ("—" instead of a fake 0).
  const todayWindows = m?.today.windows
  const activeSessions = m?.workerSessions?.active ?? 0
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
        <div className="sources-monitor-warn stack gap-2">
          <p style={{ margin: 0 }}>{t(m.enabled ? 'sources.monitor.notConfigured' : 'sources.monitor.disabled')}</p>
          {!m.configured && (
            <div>
              <Button size="sm" variant="secondary" onClick={() => { window.location.hash = '#/settings/agents' }}>
                {t('live.monitor.configureAgent')}
              </Button>
            </div>
          )}
        </div>
      ) : null}
      <dl className="sources-monitor-stats">
        <div><dt>{t('sources.monitor.queue')}</dt><dd>{m ? m.queue.pendingWindows : '—'}{m && m.queue.processingWindows > 0 ? ` +${m.queue.processingWindows}` : ''}</dd></div>
        <div><dt>{t('sources.monitor.today')}</dt><dd>{m ? today : '—'}</dd></div>
        <div><dt>{t('sources.monitor.tokens')}</dt><dd>{m ? m.today.tokens : '—'}</dd></div>
        <div><dt>{t('sources.monitor.windows')}</dt><dd>{m ? (todayWindows ?? '—') : '—'}</dd></div>
      </dl>
      {activeSessions > 0 ? (
        <p className="sources-monitor-last">{t('sources.monitor.workerSessions', { n: activeSessions })}</p>
      ) : null}
      {m?.lastError !== undefined ? <p className="sources-monitor-warn">{t('sources.monitor.lastError', { code: m.lastError })}</p> : null}
      {(() => {
        const lastIso = safeIsoOf(m?.lastProcessedAt)
        return lastIso ? (
          <p className="sources-monitor-last">
            {t('sources.monitor.lastRun', { time: relTime(lastIso, lang) })}
          </p>
        ) : null
      })()}
      <p className="sources-monitor-note">{t('sources.monitor.note')}</p>
      <div className="sources-monitor-actions">
        <BuiltinBotRuleTriggerButton botKey="monitor" onClick={() => setRulesOpen(true)} />
      </div>
      <BuiltinBotRulesModal botKey={rulesOpen ? 'monitor' : null} onClose={() => setRulesOpen(false)} />
    </Card>
  )
}

const cxMonitor = (base: string, tone: string): string => [base, `is-${tone}`].join(' ')
const safeIsoOf = (ms: number | undefined): string | null => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0 || Math.abs(ms) > 8.64e15) return null
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

export type { MonitorData }
