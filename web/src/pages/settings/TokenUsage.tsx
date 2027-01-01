/**
 * Settings > Token Usage: Daily token consumption dashboard separating our system
 * (Anywhere Chief, Monitor Bot, Reporter Bot, Project Keepers, Plugin Bots, Custom Bots, External Bots, Digest AI)
 * from underlying Work Agents (Claude Code, Codex, Antigravity, DSH, ACP agents) + combined totals.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BarChart3, Cloud, Download } from 'lucide-react'
import { RefreshCw } from '../../ui/icons'
import type { PageProps } from '../../App'
import { useDemoMode, useLiveMode } from '../../lib/api'
import { hubKey, useHub } from '../../lib/api/hub'
import {
  buildDemoTokenUsage,
  buildTokenUsageCsv,
  cacheHitPercent,
  detectBrowserTimezone,
  executorEngineLabel,
  fetchDailyTokenUsage,
  formatExactTokens,
  formatTokenCount,
  niceAxisMax,
  sharePercent,
  shortDateLabel,
  splitShares,
  valueForScope,
  type AgentTokenBreakdown,
  type DailyTokenUsageReport,
  type DailyTokenUsageRow,
  type RegisteredBotCoverage,
  type TokenRangeDays,
  type TokenViewScope,
} from '../../lib/api/tokenUsage'
import { useT } from '../../lib/i18n'
import { Button, Card, EmptyState, Pill, SectionHeader, Segmented, Skeleton, cx } from '../../ui'
import './token-usage.css'

const RANGE_OPTIONS: TokenRangeDays[] = [7, 14, 30, 90]

function roleLabelKey(role: AgentTokenBreakdown['role']): string {
  switch (role) {
    case 'chief': return 'settings.tokens.role.chief'
    case 'monitor': return 'settings.tokens.role.monitor'
    case 'reporter': return 'settings.tokens.role.reporter'
    case 'project_bot': return 'settings.tokens.role.projectBot'
    case 'plugin_bot': return 'settings.tokens.role.pluginBot'
    case 'external_bot': return 'settings.tokens.role.externalBot'
    case 'custom_bot': return 'settings.tokens.role.customBot'
    case 'digest': return 'settings.tokens.role.digest'
    default: return 'settings.tokens.role.workAgent'
  }
}

export function TokenUsageSettings({ go }: { go?: PageProps['go'] }) {
  const t = useT()
  const live = useLiveMode()
  const demo = useDemoMode()
  const hub = useHub()
  const activeHub = hub ? hubKey(hub) : ''

  const [days, setDays] = useState<TokenRangeDays>(14)
  const [scope, setScope] = useState<TokenViewScope>('all')
  const [report, setReport] = useState<DailyTokenUsageReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [selectedDate, setSelectedDate] = useState<string | null>(null)
  const [hoveredDate, setHoveredDate] = useState<string | null>(null)
  const reqRef = useRef(0)
  const prevHubRef = useRef(activeHub)

  // Clear stale report & selection immediately when switching Hub servers or disconnecting.
  useEffect(() => {
    if (prevHubRef.current !== activeHub) {
      prevHubRef.current = activeHub
      setReport(null)
      setSelectedDate(null)
      setHoveredDate(null)
      setError(false)
    }
  }, [activeHub])

  const load = useCallback(async () => {
    const req = ++reqRef.current
    setHoveredDate(null)
    if (!live) {
      if (demo) {
        setReport(buildDemoTokenUsage(days))
        setError(false)
      } else {
        setReport(null)
        setError(false)
      }
      setLoading(false)
      return
    }
    if (!activeHub) {
      setReport(null)
      setError(false)
      setLoading(false)
      return
    }
    setLoading(true)
    setError(false)
    try {
      const data = await fetchDailyTokenUsage(days, detectBrowserTimezone())
      if (req !== reqRef.current) return
      setReport(data)
      setSelectedDate((prev) => (prev && data.daily.some((d) => d.date === prev) ? prev : null))
    } catch {
      if (req !== reqRef.current) return
      setError(true)
    } finally {
      if (req === reqRef.current) setLoading(false)
    }
  }, [live, demo, activeHub, days])

  useEffect(() => {
    void load()
  }, [load])

  const selectedDay: DailyTokenUsageRow | null = useMemo(() => {
    if (!report || !selectedDate) return null
    return report.daily.find((d) => d.date === selectedDate) ?? null
  }, [report, selectedDate])

  const readoutDay: DailyTokenUsageRow | null = useMemo(() => {
    if (!report) return null
    const key = hoveredDate ?? selectedDate ?? report.today.date
    return report.daily.find((d) => d.date === key) ?? report.today
  }, [report, hoveredDate, selectedDate])

  const breakdownAgents = useMemo(() => {
    if (!report) return []
    return selectedDay ? selectedDay.byAgent : report.byAgent
  }, [report, selectedDay])

  const systemAgents = useMemo(
    () => breakdownAgents.filter((a) => a.category === 'system'),
    [breakdownAgents],
  )
  const workAgents = useMemo(
    () => breakdownAgents.filter((a) => a.category === 'work_agent'),
    [breakdownAgents],
  )

  const uncountedRegisteredBots = useMemo(() => {
    if (!report?.registeredBots?.length) return []
    const seenKeys = new Set(systemAgents.map((a) => a.key))
    return report.registeredBots.filter((b) => !seenKeys.has(b.key))
  }, [report, systemAgents])

  const dailyDesc = useMemo(() => {
    if (!report) return []
    return [...report.daily].reverse()
  }, [report])

  const dotMatrixDays = useMemo(() => {
    if (!report) return []
    const slice = report.daily.slice(-14)
    const peak = Math.max(1, ...slice.map((d) => valueForScope(d, scope).total))
    return slice.map((d) => {
      const val = valueForScope(d, scope).total
      return {
        date: d.date,
        total: val,
        dots: val > 0 ? Math.max(1, Math.min(4, Math.round((val / peak) * 4))) : 1,
      }
    })
  }, [report, scope])

  const handleExportCsv = useCallback(() => {
    if (!report) return
    const csv = buildTokenUsageCsv(report, scope)
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `anywhereai-token-usage-${report.fromDate}-to-${report.toDate}.csv`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }, [report, scope])

  if (!live && !demo) {
    return (
      <div className="settings-stack">
        <div className="settings-banner">
          <div className="grow stack gap-1">
            <strong>{t('settings.tokens.title')}</strong>
            <p className="settings-hint">{t('settings.tokens.liveOnly')}</p>
          </div>
          {go && <Button size="sm" icon={Cloud} onClick={() => go('settings', 'server')}>{t('settings.notif.offline.action')}</Button>}
        </div>
      </div>
    )
  }

  const periodScoped = report ? valueForScope(report.totals, scope) : null
  const todayScoped = report ? valueForScope(report.today, scope) : null
  const avgPerDay = report && periodScoped ? Math.round(periodScoped.total / Math.max(1, report.days)) : 0
  const todayDeltaPct = avgPerDay > 0 && todayScoped
    ? Math.round(((todayScoped.total - avgPerDay) / avgPerDay) * 1000) / 10
    : null
  const activeHighlightDate = selectedDate ?? report?.today.date ?? null
  const [sysShare, workShare] = report
    ? splitShares(report.totals.system.total, report.totals.workAgents.total)
    : [0, 0]

  const toggleDate = (date: string) => {
    setSelectedDate((prev) => (prev === date ? null : date))
  }

  const hasAnyBreakdownContent = breakdownAgents.length > 0
    || (scope !== 'work_agent' && uncountedRegisteredBots.length > 0)

  return (
    <div className="tu-root" data-testid="token-usage-panel">
      <div className="tu-toolbar">
        <div className="tu-toolbar-left">
          <Segmented<`${TokenRangeDays}`>
            label={t('settings.tokens.range.label')}
            value={`${days}`}
            onChange={(v) => setDays(Number(v) as TokenRangeDays)}
            options={RANGE_OPTIONS.map((n) => ({
              value: `${n}` as `${TokenRangeDays}`,
              label: t('settings.tokens.range.days', { n }),
            }))}
          />
          <Segmented<TokenViewScope>
            label={t('settings.tokens.scope.label')}
            value={scope}
            onChange={setScope}
            options={[
              { value: 'all', label: t('settings.tokens.scope.all') },
              { value: 'system', label: t('settings.tokens.scope.system') },
              { value: 'work_agent', label: t('settings.tokens.scope.work') },
            ]}
          />
        </div>
        <div className="tu-toolbar-right">
          {report && <span className="tu-tz">{report.timezone}</span>}
          {report && (
            <Button size="sm" variant="ghost" icon={Download} onClick={handleExportCsv}>
              {t('settings.tokens.exportCsv')}
            </Button>
          )}
          <Button size="sm" variant="ghost" icon={RefreshCw} disabled={loading} onClick={() => void load()}>
            {t('live.server.browser.refresh')}
          </Button>
        </div>
      </div>

      {!live && demo && (
        <p className="tu-demo-note">{t('settings.tokens.demoNote')}</p>
      )}

      {error && (
        <div className="settings-banner">
          <p className="settings-hint grow">{t('settings.tokens.loadFailed')}</p>
          <Button size="sm" icon={RefreshCw} onClick={() => void load()}>{t('live.server.browser.refresh')}</Button>
        </div>
      )}

      {loading && !report ? (
        <Card className="settings-card">
          <div className="stack gap-3">
            <Skeleton h={22} w="40%" />
            <Skeleton h={140} />
            <Skeleton h={18} w="65%" />
          </div>
        </Card>
      ) : report ? (
        <>
          {/* 1) KPI Summary Cards (Scheme A 1.45:1 decluttered hero + interactive monochrome dot-matrix) */}
          <div className="tu-kpi-grid">
            <div className="tu-kpi-card tu-kpi-hero" data-testid="tu-kpi-today">
              <div className="tu-kpi-label">
                <span className="tu-kpi-label-ic">
                  <BarChart3 size={13} strokeWidth={1.9} aria-hidden />
                  <span>{t('settings.tokens.kpi.today')}</span>
                </span>
                {todayDeltaPct !== null ? (
                  <span
                    className={cx('tu-delta-tag', todayDeltaPct < 0 && 'is-ok')}
                    title={t('settings.tokens.kpi.dailyAvg', { n: formatTokenCount(avgPerDay) })}
                  >
                    {todayDeltaPct === 0 ? '0.0%' : todayDeltaPct < 0 ? `↓ ${Math.abs(todayDeltaPct).toFixed(1)}%` : `↑ ${todayDeltaPct.toFixed(1)}%`}
                  </span>
                ) : (
                  <span className="tu-tz">{report.today.date}</span>
                )}
              </div>
              <div className="tu-kpi-val" title={formatExactTokens(todayScoped?.total ?? 0)}>
                {formatTokenCount(todayScoped?.total ?? 0)}
              </div>
              <div className="tu-kpi-sub">
                <span>{t('settings.tokens.io', {
                  in: formatTokenCount(todayScoped?.input ?? 0),
                  out: formatTokenCount(todayScoped?.output ?? 0),
                })}</span>
                {(todayScoped?.cacheRead ?? 0) > 0 && (
                  <span>· {t('settings.tokens.cacheHit', { pct: cacheHitPercent(todayScoped!) })}</span>
                )}
              </div>
              {dotMatrixDays.length > 0 && (
                <div
                  className="tu-dot-viz"
                  style={{ gridTemplateColumns: `repeat(${dotMatrixDays.length}, minmax(0, 1fr))` }}
                  onMouseLeave={() => setHoveredDate(null)}
                >
                  {dotMatrixDays.map((d) => {
                    const isPeak = activeHighlightDate === d.date
                    return (
                      <button
                        key={d.date}
                        type="button"
                        className={cx('tu-pdot-col', isPeak && 'is-sel')}
                        aria-pressed={selectedDate === d.date}
                        aria-label={`${d.date}: ${formatTokenCount(d.total)}`}
                        title={`${d.date} · ${formatTokenCount(d.total)}`}
                        onMouseEnter={() => setHoveredDate(d.date)}
                        onFocus={() => setHoveredDate(d.date)}
                        onBlur={() => setHoveredDate(null)}
                        onClick={() => toggleDate(d.date)}
                      >
                        {[1, 2, 3, 4].map((k) => (
                          k <= d.dots ? (
                            <span
                              key={k}
                              className={cx('tu-pdot', isPeak && d.total > 0 ? 'is-hot' : d.total > 0 && k >= 3 ? 'is-mid' : '')}
                            />
                          ) : null
                        ))}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            <div className="tu-kpi-card tu-kpi-split-card" data-testid="tu-kpi-split">
              <div className="tu-kpi-label" data-testid="tu-kpi-period">
                <span>{t('settings.tokens.kpi.period', { n: report.days })} · {t('settings.tokens.kpi.split')}</span>
                <strong className="tu-kpi-total-inline" title={formatExactTokens(periodScoped?.total ?? 0)}>
                  {formatTokenCount(periodScoped?.total ?? 0)}
                </strong>
              </div>
              <div className="tu-split-bar" aria-hidden>
                <div className="tu-split-seg tu-split-sys" style={{ width: `${sysShare}%` }} />
                <div className="tu-split-seg tu-split-work" style={{ width: `${workShare}%` }} />
              </div>
              <div className="tu-split-legend">
                <div className="tu-split-row">
                  <span className="tu-split-name">
                    <span className="tu-dot tu-dot-sys" />
                    <span>{t('settings.tokens.scope.system')}</span>
                  </span>
                  <span className="tu-split-num" title={formatExactTokens(report.totals.system.total)}>
                    {formatTokenCount(report.totals.system.total)} ({sysShare}%)
                  </span>
                </div>
                <div className="tu-split-row">
                  <span className="tu-split-name">
                    <span className="tu-dot tu-dot-work" />
                    <span>{t('settings.tokens.scope.work')}</span>
                  </span>
                  <span className="tu-split-num" title={formatExactTokens(report.totals.workAgents.total)}>
                    {formatTokenCount(report.totals.workAgents.total)} ({workShare}%)
                  </span>
                </div>
              </div>
              <div className="tu-kpi-foot">
                <span>{t('settings.tokens.kpi.dailyAvg', { n: formatTokenCount(avgPerDay) })}</span>
                <span>· {t('settings.tokens.calls', { n: periodScoped?.calls ?? 0 })}</span>
                <span className="tu-tz tu-kpi-range">{shortDateLabel(report.fromDate)} ~ {shortDateLabel(report.toDate)}</span>
              </div>
            </div>
          </div>

          {/* 2) Daily Stacked Bar Chart */}
          <Card className="settings-card">
            <div className="tu-chart-head">
              <SectionHeader
                title={t('settings.tokens.chart.title')}
                sub={t('settings.tokens.chart.sub')}
              />
              <div className="tu-legend" aria-hidden>
                {(scope === 'all' || scope === 'system') && (
                  <span className="tu-legend-item">
                    <span className="tu-dot tu-dot-sys" />
                    {t('settings.tokens.scope.system')}
                  </span>
                )}
                {(scope === 'all' || scope === 'work_agent') && (
                  <span className="tu-legend-item">
                    <span className="tu-dot tu-dot-work" />
                    {t('settings.tokens.scope.work')}
                  </span>
                )}
              </div>
            </div>

            {readoutDay && (
              <div className="tu-readout" aria-live="polite">
                <span className="tu-readout-date">{readoutDay.date}</span>
                <span className="tu-readout-stat">
                  {t('settings.tokens.scope.all')}: <strong>{formatTokenCount(readoutDay.total.total)}</strong>
                </span>
                <span className="tu-readout-stat">
                  <span className="tu-dot tu-dot-sys" /> {t('settings.tokens.short.system')}: <strong>{formatTokenCount(readoutDay.system.total)}</strong>
                </span>
                <span className="tu-readout-stat">
                  <span className="tu-dot tu-dot-work" /> {t('settings.tokens.short.work')}: <strong>{formatTokenCount(readoutDay.workAgents.total)}</strong>
                </span>
                <span className="tu-readout-stat">
                  {t('settings.tokens.io', {
                    in: formatTokenCount(valueForScope(readoutDay, scope).input),
                    out: formatTokenCount(valueForScope(readoutDay, scope).output),
                  })}
                </span>
                {valueForScope(readoutDay, scope).cacheRead > 0 && (
                  <span className="tu-readout-stat">
                    {t('settings.tokens.cacheRead', { n: formatTokenCount(valueForScope(readoutDay, scope).cacheRead) })}
                  </span>
                )}
                {valueForScope(readoutDay, scope).cacheWrite > 0 && (
                  <span className="tu-readout-stat">
                    {t('settings.tokens.cacheWrite', { n: formatTokenCount(valueForScope(readoutDay, scope).cacheWrite) })}
                  </span>
                )}
                {valueForScope(readoutDay, scope).reasoning > 0 && (
                  <span className="tu-readout-stat">
                    {t('settings.tokens.reasoning', { n: formatTokenCount(valueForScope(readoutDay, scope).reasoning) })}
                  </span>
                )}
              </div>
            )}

            <DailyStackedChart
              daily={report.daily}
              scope={scope}
              selectedDate={selectedDate}
              onHover={setHoveredDate}
              onSelect={toggleDate}
            />
            <p className="tu-chart-hint">{t('settings.tokens.chart.clickHint')}</p>
          </Card>

          {/* 3) Breakdown by System vs Work Agent */}
          <Card className="settings-card">
            <SectionHeader
              title={t('settings.tokens.breakdown.title')}
              sub={selectedDay
                ? t('settings.tokens.breakdown.daySub', { date: selectedDay.date })
                : t('settings.tokens.breakdown.periodSub', { n: report.days })}
              action={selectedDay ? (
                <Button size="sm" variant="ghost" onClick={() => setSelectedDate(null)}>
                  {t('settings.tokens.breakdown.backToPeriod')}
                </Button>
              ) : undefined}
            />

            {!hasAnyBreakdownContent ? (
              <EmptyState
                icon={BarChart3}
                title={t('settings.tokens.empty.title')}
                body={t('settings.tokens.empty.body')}
              />
            ) : (
              <div className={cx('tu-breakdown-groups', scope !== 'all' && 'is-single')}>
                {(scope === 'all' || scope === 'system') && (
                  <AgentBreakdownGroup
                    title={t('settings.tokens.group.system')}
                    dotClass="tu-dot-sys"
                    fillClass="is-sys"
                    total={(selectedDay ?? report.totals).system.total}
                    agents={systemAgents}
                    uncountedBots={uncountedRegisteredBots}
                    isSingleDay={selectedDay !== null}
                    emptyText={t('settings.tokens.group.empty')}
                  />
                )}
                {(scope === 'all' || scope === 'work_agent') && (
                  <AgentBreakdownGroup
                    title={t('settings.tokens.group.work')}
                    dotClass="tu-dot-work"
                    fillClass="is-work"
                    total={(selectedDay ?? report.totals).workAgents.total}
                    agents={workAgents}
                    emptyText={t('settings.tokens.group.empty')}
                  />
                )}
              </div>
            )}
          </Card>

          {/* 4) Daily Breakdown Table */}
          <Card className="settings-card">
            <SectionHeader
              title={t('settings.tokens.table.title')}
              sub={selectedDay ? <Pill tone="accent">{selectedDay.date}</Pill> : undefined}
            />
            <div className="tu-table-wrap">
              <table className="tu-table">
                <thead>
                  <tr>
                    <th>{t('settings.tokens.table.date')}</th>
                    <th className="is-num">{t('settings.tokens.scope.system')}</th>
                    <th className="is-num">{t('settings.tokens.scope.work')}</th>
                    <th className="is-num">{t('settings.tokens.scope.all')}</th>
                    <th className="is-num">{t('settings.tokens.table.io')}</th>
                    <th className="is-num">{t('settings.tokens.table.cache')}</th>
                  </tr>
                </thead>
                <tbody>
                  {dailyDesc.map((d) => {
                    const scoped = valueForScope(d, scope)
                    const hitPct = cacheHitPercent(scoped)
                    const isSel = selectedDate === d.date
                    return (
                      <tr
                        key={d.date}
                        className={cx(isSel && 'is-selected')}
                        onClick={() => toggleDate(d.date)}
                      >
                        <td className="tu-date-cell">{d.date}</td>
                        <td className="is-num tu-num-sys" title={formatExactTokens(d.system.total)}>
                          {formatTokenCount(d.system.total)}
                        </td>
                        <td className="is-num tu-num-work" title={formatExactTokens(d.workAgents.total)}>
                          {formatTokenCount(d.workAgents.total)}
                        </td>
                        <td className="is-num tu-total-cell" title={formatExactTokens(d.total.total)}>
                          {formatTokenCount(d.total.total)}
                        </td>
                        <td className="is-num">
                          {formatTokenCount(scoped.input)} / {formatTokenCount(scoped.output)}
                        </td>
                        <td className="is-num">
                          {scoped.cacheRead > 0 ? `${formatTokenCount(scoped.cacheRead)} (${hitPct}%)` : '—'}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      ) : null}
    </div>
  )
}

function DailyStackedChart({
  daily,
  scope,
  selectedDate,
  onHover,
  onSelect,
}: {
  daily: DailyTokenUsageRow[]
  scope: TokenViewScope
  selectedDate: string | null
  onHover: (date: string | null) => void
  onSelect: (date: string) => void
}) {
  const t = useT()
  const W = 680
  const H = 200
  const padL = 46
  const padR = 10
  const padT = 12
  const padB = 26
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const maxRaw = useMemo(() => {
    let m = 0
    for (const d of daily) {
      const v = valueForScope(d, scope).total
      if (v > m) m = v
    }
    return m
  }, [daily, scope])

  const axisMax = niceAxisMax(maxRaw)
  const ticks = [0, 0.5, 1]
  const n = Math.max(1, daily.length)
  const slotW = plotW / n
  const barW = Math.max(4, Math.min(14, slotW * 0.34))
  const labelEvery = n <= 10 ? 1 : n <= 20 ? 2 : n <= 40 ? 5 : 14
  const highlightDate = selectedDate ?? daily[daily.length - 1]?.date ?? null

  return (
    <div className="tu-chart-wrap" onMouseLeave={() => onHover(null)}>
      <svg
        className="tu-svg"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={t('settings.tokens.chart.title')}
      >
        {ticks.map((frac) => {
          const y = padT + plotH * (1 - frac)
          const val = Math.round(axisMax * frac)
          return (
            <g key={frac}>
              <line x1={padL} x2={W - padR} y1={y} y2={y} className="tu-grid-line" />
              <text x={padL - 8} y={y + 3.5} textAnchor="end" className="tu-axis-label">
                {formatTokenCount(val)}
              </text>
            </g>
          )
        })}

        {daily.map((d, idx) => {
          const xSlot = padL + idx * slotW
          const xBar = xSlot + (slotW - barW) / 2
          const sysVal = scope === 'work_agent' ? 0 : d.system.total
          const workVal = scope === 'system' ? 0 : d.workAgents.total
          const sysH = sysVal > 0 ? Math.max(2, (sysVal / axisMax) * plotH) : 0
          const workH = workVal > 0 ? Math.max(2, (workVal / axisMax) * plotH) : 0
          const segGap = sysH > 0 && workH > 0 ? 2 : 0
          const availH = Math.max(0, plotH - segGap)
          const totalH = Math.min(availH, sysH + workH)
          const clampedSysH = totalH > 0 && sysH + workH > availH ? (sysH / (sysH + workH)) * availH : sysH
          const clampedWorkH = totalH > 0 && sysH + workH > availH ? (workH / (sysH + workH)) * availH : workH
          const ySys = padT + plotH - clampedSysH
          const yWork = ySys - segGap - clampedWorkH
          const showLabel = idx % labelEvery === 0 || idx === n - 1
          const isSelected = selectedDate === d.date
          const isPeak = highlightDate === d.date

          return (
            <g
              key={d.date}
              className={cx('tu-bar-hit', isSelected && 'is-selected', isPeak && 'is-peak')}
              tabIndex={0}
              role="button"
              aria-pressed={isSelected}
              aria-label={`${d.date}: ${formatTokenCount(valueForScope(d, scope).total)}`}
              onMouseEnter={() => onHover(d.date)}
              onFocus={() => onHover(d.date)}
              onClick={() => onSelect(d.date)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onSelect(d.date)
                }
              }}
            >
              <rect x={xSlot} y={padT} width={slotW} height={plotH} rx={6} className="tu-bar-bg" />
              {clampedSysH === 0 && clampedWorkH === 0 ? (
                <rect x={xBar} y={padT + plotH - 2} width={barW} height={2} rx={1} className="tu-bar-zero" />
              ) : (
                <>
                  {clampedSysH > 0 && (
                    <rect
                      x={xBar}
                      y={ySys}
                      width={barW}
                      height={clampedSysH}
                      rx={2.5}
                      className={cx('tu-bar-sys', isPeak && clampedWorkH === 0 && 'is-peak-fill')}
                    />
                  )}
                  {clampedWorkH > 0 && (
                    <rect
                      x={xBar}
                      y={yWork}
                      width={barW}
                      height={clampedWorkH}
                      rx={2.5}
                      className={cx('tu-bar-work', isPeak && 'is-peak-fill')}
                    />
                  )}
                </>
              )}
              {showLabel && (
                <text
                  x={xSlot + slotW / 2}
                  y={H - 7}
                  textAnchor="middle"
                  className={cx('tu-axis-label', isPeak && 'is-peak')}
                >
                  {shortDateLabel(d.date)}
                </text>
              )}
            </g>
          )
        })}
      </svg>
    </div>
  )
}

function AgentBreakdownGroup({
  title,
  dotClass,
  fillClass,
  total,
  agents,
  uncountedBots = [],
  isSingleDay = false,
  emptyText,
}: {
  title: string
  dotClass: string
  fillClass: 'is-sys' | 'is-work'
  total: number
  agents: AgentTokenBreakdown[]
  uncountedBots?: RegisteredBotCoverage[]
  isSingleDay?: boolean
  emptyText: string
}) {
  const t = useT()
  const maxItem = agents.reduce((m, a) => Math.max(m, a.tokens.total), 0)

  const displayNameOf = (a: AgentTokenBreakdown): string => {
    if (a.role === 'digest' && a.agentId === 'sys_digest') {
      return t('settings.tokens.role.digest')
    }
    return a.agentName
  }

  return (
    <div className="tu-group">
      <div className="tu-group-head">
        <span className="tu-group-title">
          <span className={cx('tu-dot', dotClass)} />
          <span>{title}</span>
        </span>
        <span className="tu-group-total" title={formatExactTokens(total)}>
          {formatTokenCount(total)}
        </span>
      </div>

      {agents.length === 0 && uncountedBots.length === 0 ? (
        <p className="settings-hint">{emptyText}</p>
      ) : (
        <ul className="tu-agent-list">
          {agents.map((a) => {
            const pctOfMax = maxItem > 0 ? Math.max(2, Math.round((a.tokens.total / maxItem) * 100)) : 0
            const pctOfGroup = sharePercent(a.tokens.total, total)
            const hitPct = cacheHitPercent(a.tokens)
            const engLabel = a.category === 'system' ? executorEngineLabel(a.executorEngine, a.executorKind) : null
            return (
              <li key={a.key} className="tu-agent-row">
                <div className="tu-agent-top">
                  <span className="tu-agent-name">
                    <span className="clamp-1">{displayNameOf(a)}</span>
                    <span className="tu-agent-badge">
                      {a.category === 'work_agent' && a.deviceName ? a.deviceName : t(roleLabelKey(a.role))}
                    </span>
                    {engLabel && (
                      <span className="tu-agent-badge tu-agent-badge-engine">{engLabel}</span>
                    )}
                  </span>
                  <span className="tu-agent-total" title={formatExactTokens(a.tokens.total)}>
                    {formatTokenCount(a.tokens.total)} · {pctOfGroup}%
                  </span>
                </div>
                <div className="tu-agent-track" aria-hidden>
                  <div className={cx('tu-agent-fill', fillClass)} style={{ width: `${pctOfMax}%` }} />
                </div>
                <div className="tu-agent-meta">
                  <span>{t('settings.tokens.io', {
                    in: formatTokenCount(a.tokens.input),
                    out: formatTokenCount(a.tokens.output),
                  })}</span>
                  {a.tokens.cacheRead > 0 && (
                    <span>{t('settings.tokens.cacheReadPct', {
                      n: formatTokenCount(a.tokens.cacheRead),
                      pct: hitPct,
                    })}</span>
                  )}
                  {a.tokens.cacheWrite > 0 && (
                    <span>{t('settings.tokens.cacheWrite', { n: formatTokenCount(a.tokens.cacheWrite) })}</span>
                  )}
                  {a.tokens.reasoning > 0 && (
                    <span>{t('settings.tokens.reasoning', { n: formatTokenCount(a.tokens.reasoning) })}</span>
                  )}
                  <span>{t('settings.tokens.calls', { n: a.tokens.calls })}</span>
                </div>
              </li>
            )
          })}

          {uncountedBots.map((b) => {
            const engLabel = executorEngineLabel(b.executorEngine, b.executorKind)
            const isUnreported = !isSingleDay && b.usageStatus === 'executor_unreported'
            const statusText = isSingleDay
              ? t('settings.tokens.botStatus.zeroOnDay')
              : isUnreported
                ? (b.turnsInPeriod > 0
                  ? t('settings.tokens.botStatus.unreported', { n: b.turnsInPeriod })
                  : t('settings.tokens.botStatus.unreportedContextOnly'))
                : t('settings.tokens.botStatus.noActivity')
            return (
              <li key={b.key} className="tu-agent-row is-muted" data-testid={`tu-bot-coverage-${b.botId}`}>
                <div className="tu-agent-top">
                  <span className="tu-agent-name">
                    <span className="clamp-1">{b.agentName}</span>
                    <span className="tu-agent-badge">{t(roleLabelKey(b.role))}</span>
                    {engLabel && (
                      <span className="tu-agent-badge tu-agent-badge-engine">{engLabel}</span>
                    )}
                    {b.status === 'disabled' && (
                      <span className="tu-agent-badge">{t('settings.tokens.botStatus.disabled')}</span>
                    )}
                  </span>
                  <span className="tu-agent-total tu-agent-total-zero">0</span>
                </div>
                <div className="tu-agent-track" aria-hidden />
                <div className="tu-agent-meta">
                  <span className={cx(isUnreported && 'tu-agent-status-warn')}>{statusText}</span>
                  {b.deviceName && <span>{b.deviceName}</span>}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
