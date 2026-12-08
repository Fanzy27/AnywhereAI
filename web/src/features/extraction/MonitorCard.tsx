/**
 * The monitor's compact status card, shown in the Sources sidebar only (never in Chat).
 * Stays light and collapsible by default so the sidebar breathes, while keeping full metrics,
 * warnings, and custom bot rules one click away.
 */
import { useState, type ReactElement } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { Button, Card } from '../../ui'
import { monitorTone, monitorTodayCandidates, useMonitor, type MonitorData } from '../../lib/api/monitor'
import { BuiltinBotRulesModal, BuiltinBotRuleTriggerButton } from '../bots/BuiltinBotRules'

export function MonitorCard(): ReactElement {
  const t = useT(), lang = useLang()
  const monitor = useMonitor()
  const [rulesOpen, setRulesOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const m = monitor.data
  const tone = monitorTone(m)
  const today = monitorTodayCandidates(m)
  const todayWindows = m?.today.windows
  const activeSessions = m?.workerSessions?.active ?? 0
  const lastIso = safeIsoOf(m?.lastProcessedAt)
  const runnerLabel =
    m === null
      ? t('common.loading')
      : m.mode === 'bot'
        ? (m.bot?.deviceName || '—')
        : t('sources.monitor.mode.worker')

  return (
    <Card as="section" className={cxMonitor('sources-monitor', tone)} aria-label={t('sources.monitor.title')}>
      <div className="sources-monitor-head">
        <button
          type="button"
          className="sources-monitor-title-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className={cxMonitor('sources-monitor-dot', tone)} aria-hidden />
          <span className="sources-monitor-name">{t('sources.monitor.title')}</span>
          <span className={cxMonitor('sources-monitor-status', tone)}>
            {t(`sources.monitor.tone.${tone}`)}
          </span>
        </button>
        <BuiltinBotRuleTriggerButton botKey="monitor" onClick={() => setRulesOpen(true)} />
      </div>

      {m !== null && (!m.enabled || !m.configured) ? (
        <div className="sources-monitor-warn stack gap-2">
          <p style={{ margin: 0 }}>{t(m.enabled ? 'sources.monitor.notConfigured' : 'sources.monitor.disabled')}</p>
          {!m.configured && (
            <div>
              <Button size="sm" variant="secondary" onClick={() => { window.location.hash = '#/settings/agents?tab=model' }}>
                {t('live.monitor.configureAgent')}
              </Button>
            </div>
          )}
        </div>
      ) : null}

      <div className="sources-monitor-summary">
        <span className="sources-monitor-metric">
          <span>{t('sources.monitor.today')}</span>
          <strong className="tabular">{m ? today : '—'}</strong>
        </span>
        <span className="sources-monitor-metric">
          <span>{t('sources.monitor.queue')}</span>
          <strong className="tabular">
            {m ? m.queue.pendingWindows : '—'}
            {m && m.queue.processingWindows > 0 ? ` +${m.queue.processingWindows}` : ''}
          </strong>
        </span>
        <button
          type="button"
          className="sources-monitor-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span>{t(expanded ? 'sources.monitor.collapse' : 'sources.monitor.details')}</span>
          {expanded ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
        </button>
      </div>

      {activeSessions > 0 ? (
        <p className="sources-monitor-last">{t('sources.monitor.workerSessions', { n: activeSessions })}</p>
      ) : null}
      {m?.lastError !== undefined ? <p className="sources-monitor-warn">{t('sources.monitor.lastError', { code: m.lastError })}</p> : null}

      {expanded && (
        <div className="sources-monitor-details">
          <dl className="sources-monitor-kv">
            <div>
              <dt>{t('sources.monitor.executorLabel')}</dt>
              <dd>{runnerLabel}</dd>
            </div>
            <div>
              <dt>{t('sources.monitor.modelLabel')}</dt>
              <dd>{m ? (m.model || '—') : '—'}</dd>
            </div>
            <div>
              <dt>{t('sources.monitor.tokens')}</dt>
              <dd className="tabular">{m ? m.today.tokens : '—'}</dd>
            </div>
            <div>
              <dt>{t('sources.monitor.windows')}</dt>
              <dd className="tabular">{m ? (todayWindows ?? '—') : '—'}</dd>
            </div>
          </dl>
          {lastIso && (
            <p className="sources-monitor-last">
              {t('sources.monitor.lastRun', { time: relTime(lastIso, lang) })}
            </p>
          )}
          <p className="sources-monitor-note">{t('sources.monitor.note')}</p>
        </div>
      )}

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
