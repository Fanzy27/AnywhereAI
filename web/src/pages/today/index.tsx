/**
 * HOME / 首页 — 「今天有哪些事需要我推进与安排？」
 * A calm, READ-ONLY personal workbench focused strictly on Schedule, Todos, and Projects
 * (Inbox approvals & acceptances live exclusively in the dedicated Inbox tab with its nav badge).
 * Route id stays 'today'; nav label is "首页 / Home".
 *
 * Layout contract:
 *   - Desktop (Scheme B): unified zero-jump topbar (greeting + date + persistent Focus|Calendar switcher),
 *     two-column Focus workbench (left primary action stream: Todos + secondary tabs;
 *     right sticky time rail: compact 7-day week strip + schedule card + week pulse summary).
 *   - Phone (Scheme C): iOS segmented control (Today + secondary pack tabs) so Today fits ~1 screen with
 *     7-day strip + schedule + todos and zero forced bottom month calendar.
 *   - Retired widgets (`agents`, `weekly_digest`, `calendar`) are omitted from Home rendering, and strict
 *     display caps (`HOME_CAPS`) keep both desktop and phone calm and scannable.
 */
import './today.css'
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import { ChevronRight as ChevronRightIc, House, Search } from '../../ui/icons'
import type { PageProps } from '../../App'
import { useStore } from '../../lib/store'
import { getHub, useDemoMode, useLiveMode } from '../../lib/api/hub'
import { ServerRequiredState } from '../../features/live/ServerRequiredState'
import { computeSilentSources, useWeeklyDigest } from '../../lib/api/weeklyDigest'
import { useLang, useT } from '../../lib/i18n'
import { parseRouteQuery, useBreakpoint } from '../../lib/router'
import { useActivePage } from '../../lib/active'
import { useDocActiveViewing, useReportViewedTarget } from '../../features/notifications/reminderReadStore'
import { NOW, currentTime, ymd } from '../../lib/clock'
import { takeLegacyLayout } from '../../lib/workbench'
import { WORKBENCH_PATH, WORKBENCH_MOBILE_PATH, defaultMobileWorkbenchText, defaultWorkbenchText, extractSection, parseWorkbench, serializeWorkbench, soleWidget } from '../../lib/workbenchDoc'
import { getPrefs, setPrefs, usePrefs, type TodayDesktopView } from '../settings/prefs'
import { WidgetSchedule, WidgetTodos, WidgetWeeklyDigest } from '../../widgets'
import { IconButton, Overlay, cx, EmptyState, Button } from '../../ui'
import { isPluginEnabled, useHasActiveTodayWidgets, usePluginEnabled, useUiContributions } from '../../kernel/uiRegistry'
import { SduiPanel } from '../../features/plugins/sdui/SduiPanel'
import { HomeCardView, useDocLookup, useHomeCtx } from './Cards'
import { ShellNotificationBell } from '../../shell/ShellNotificationContext'
import { HomeLayoutEditor } from './HomeLayoutEditor'
import { StarterChecklist } from './StarterChecklist'
import { TodoBoard } from './TodoBoard'
import type { TodoBoardStatusFilter } from './todoBoardModel'
import { HOME_CAPS, buildWeekStrip, classifyHomeCards, resolveInitialDesktopTodayView, type WeekStripDay } from './todayModel'

const EmbeddedCalendar = lazy(() => import('../calendar'))
type DesktopTodayView = TodayDesktopView

function WeekStrip({
  days, selectedIso, onSelect, label, compact,
}: {
  days: WeekStripDay[]
  selectedIso: string
  onSelect: (iso: string) => void
  label: string
  compact?: boolean
}) {
  return (
    <div className={cx('wb-week-strip', compact && 'is-compact')} role="tablist" aria-label={label}>
      {days.map((d) => {
        const selected = d.iso === selectedIso
        return (
          <button
            key={d.iso}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-current={d.isToday ? 'date' : undefined}
            className={cx('wb-wday-btn', selected && 'is-selected', d.isToday && 'is-today')}
            onClick={() => onSelect(d.iso)}
          >
            <span className="wb-wday-label">{d.weekday}</span>
            <span className="wb-wday-num">{d.dayNum}</span>
            <span className={cx('wb-wday-dot', d.hasEvents && 'has-ev')} aria-hidden />
          </button>
        )
      })}
    </div>
  )
}

// ---- main page --------------------------------------------------------------

export default function Page(props: PageProps) {
  const dailyEnabled = usePluginEnabled('anywhere.daily')
  const reportsEnabled = usePluginEnabled('anywhere.reports')
  const inboxEnabled = usePluginEnabled('anywhere.inbox')
  const hasToday = useHasActiveTodayWidgets()
  const uiContrib = useUiContributions()
  const t = useT()
  const live = useLiveMode()
  const demo = useDemoMode()
  if (!hasToday) {
    return null
  }
  if (!dailyEnabled) {
    const pluginHomeWidgets = (uiContrib.serverManifest?.homeWidgets ?? []).filter(
      (w) => isPluginEnabled(w.pluginId) && Boolean(w.sdui),
    )
    return (
      <div className="page-pad" data-testid="today-adaptive-widgets">
        {reportsEnabled && <WidgetWeeklyDigest go={props.go} />}
        {inboxEnabled && (
          <EmptyState
            icon={House}
            title={t('nav.inbox')}
            body={t('plugins.adaptive.inboxOnlyBody')}
            action={<Button onClick={() => props.go('inbox')}>{t('nav.inbox')}</Button>}
          />
        )}
        {pluginHomeWidgets.map((w) => (
          w.sdui ? (
            <SduiPanel
              key={`${w.pluginId}:${w.id}`}
              pluginId={w.pluginId}
              spec={w.sdui}
            />
          ) : null
        ))}
        {!reportsEnabled && !inboxEnabled && pluginHomeWidgets.length === 0 && (
          <EmptyState
            icon={House}
            title={t('plugins.disabled.dailyTitle')}
            body={t('plugins.disabled.dailyBody')}
            action={<Button onClick={() => props.go('settings', 'mcp')}>{t('plugins.disabled.manageAction')}</Button>}
          />
        )}
      </div>
    )
  }
  if (!live && !demo) {
    return <ServerRequiredState icon={House} titleKey="offline.today.title" bodyKey="offline.today.body" go={props.go} />
  }
  return <TodayPageInner {...props} />
}

function TodayPageInner({ param, query, go }: PageProps) {
  const onActive = useActivePage()
  const s = useStore()
  const t = useT()
  const lang = useLang()
  const bp = useBreakpoint()
  const live = useLiveMode()
  const prefs = usePrefs()
  const uiContrib = useUiContributions()
  const pluginHomeWidgets = useMemo(
    () => (uiContrib.serverManifest?.homeWidgets ?? []).filter((w) => isPluginEnabled(w.pluginId) && Boolean(w.sdui)),
    [uiContrib],
  )
  const phoneHome = bp === 'phone'
  const routeTodoId = useMemo(() => {
    const raw = parseRouteQuery(query).get('todo')?.trim()
    return raw || undefined
  }, [query])
  const [desktopView, setDesktopViewState] = useState<DesktopTodayView>(() =>
    resolveInitialDesktopTodayView(param, prefs.todayDesktopView),
  )
  const [calendarParam, setCalendarParam] = useState<string | undefined>(() =>
    param?.startsWith('calendar/') ? param.slice('calendar/'.length) : undefined,
  )
  const [boardInitialStatus, setBoardInitialStatus] = useState<TodoBoardStatusFilter | undefined>(() =>
    param === 'board/done' ? 'done' : undefined,
  )
  const [customizeOpen, setCustomizeOpen] = useState(false)
  const [todoFilter, setTodoFilter] = useState<'all' | 'week'>('all')
  const setDesktopView = useCallback((next: DesktopTodayView) => {
    setDesktopViewState(next)
    if (getPrefs().todayDesktopView !== next) {
      setPrefs({ todayDesktopView: next })
    }
  }, [])
  useEffect(() => {
    if (param === 'calendar') {
      setDesktopView('calendar')
      setCalendarParam(undefined)
    } else if (param?.startsWith('calendar/')) {
      setDesktopView('calendar')
      setCalendarParam(param.slice('calendar/'.length))
    } else if (param === 'board') {
      setDesktopView('board')
      setBoardInitialStatus(undefined)
    } else if (param === 'board/done') {
      setDesktopView('board')
      setBoardInitialStatus('done')
    }
  }, [param, setDesktopView])
  const desktopGo = useCallback<PageProps['go']>((targetPage, targetParam, opts) => {
    if (targetPage === 'calendar') {
      setCalendarParam(targetParam)
      setDesktopView('calendar')
      return
    }
    if (targetPage === 'today' && (targetParam === 'board' || targetParam === 'board/done')) {
      setBoardInitialStatus(targetParam === 'board/done' ? 'done' : undefined)
      setDesktopView('board')
      return
    }
    go(targetPage, targetParam, opts)
  }, [go, setDesktopView])
  const effectiveGo = phoneHome ? go : desktopGo
  const ctx = useHomeCtx(effectiveGo)
  const activelyViewingToday = useDocActiveViewing(onActive, phoneHome)
  useReportViewedTarget('today', activelyViewingToday && (phoneHome || desktopView === 'focus') ? { kind: 'today' } : null)

  const { documentBodies, putDocumentBody } = s
  const caps = phoneHome ? HOME_CAPS.phone : HOME_CAPS.desktop

  const source = phoneHome
    ? (documentBodies[WORKBENCH_MOBILE_PATH] ?? documentBodies[WORKBENCH_PATH] ?? defaultMobileWorkbenchText(lang))
    : (documentBodies[WORKBENCH_PATH] ?? defaultWorkbenchText(lang))
  const parsed = useMemo(() => parseWorkbench(source), [source])
  const layout = parsed.layout
  const docError = parsed.errors[0]

  const { find, bodyOf } = useDocLookup()
  const resolveEmbed = useCallback((target: string, section?: string) => {
    const node = find(target)
    if (!node) return null
    const body = bodyOf(node.path)
    if (body === undefined) return null
    const got = extractSection(body, section)
    if (!got) return null
    return { found: true, text: got.text }
  }, [find, bodyOf])

  const classified = useMemo(
    () => classifyHomeCards(layout, lang, t('home.focus.other'), { resolveEmbed }),
    [layout, lang, t, resolveEmbed],
  )

  // one-off: move the old demo localStorage layout into the document (demo mode only; in live mode the hub owns system/home)
  useEffect(() => {
    if (getHub()) return
    const legacy = takeLegacyLayout()
    if (legacy && documentBodies[WORKBENCH_PATH] === undefined) putDocumentBody(WORKBENCH_PATH, serializeWorkbench(legacy, undefined, lang))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // date & 7-day week strip
  const todayIso = ymd(0)
  const prevTodayRef = useRef(todayIso)
  const [selectedDate, setSelectedDate] = useState(todayIso)
  useEffect(() => {
    if (prevTodayRef.current !== todayIso) {
      prevTodayRef.current = todayIso
      setSelectedDate(todayIso)
    }
  }, [todayIso])

  const eventDates = useMemo(
    () => new Set(s.events.filter((e) => e.status !== 'cancelled').map((e) => e.start.slice(0, 10))),
    [s.events],
  )
  const weekDays = useMemo(() => buildWeekStrip(currentTime(), eventDates, lang), [todayIso, eventDates, lang])

  // greeting & contextual counts
  const hour = NOW.getHours()
  const greetKey = hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'
  const selectedDateObj = useMemo(() => new Date(`${selectedDate}T00:00:00`), [selectedDate])
  const dateText = selectedDateObj.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'long', day: 'numeric', weekday: 'long',
  })
  const selectedDayEvents = useMemo(
    () => s.events.filter((e) => e.status !== 'cancelled' && e.start.slice(0, 10) === selectedDate).length,
    [s.events, selectedDate],
  )
  const weekEventsCount = useMemo(() => {
    const startIso = weekDays[0]?.iso
    const endIso = weekDays[weekDays.length - 1]?.iso
    if (!startIso || !endIso) return 0
    return s.events.filter((e) => {
      if (e.status === 'cancelled') return false
      const d = e.start.slice(0, 10)
      return d >= startIso && d <= endIso
    }).length
  }, [s.events, weekDays])
  const weekPulseLevels = useMemo(() => {
    const counts = weekDays.map((d) => {
      const evs = s.events.filter((e) => e.status !== 'cancelled' && e.start.slice(0, 10) === d.iso).length
      const dues = s.todos.filter((item) => item.due === d.iso).length
      return evs + dues
    })
    const peak = Math.max(1, ...counts)
    return weekDays.map((d, i) => ({
      iso: d.iso,
      label: d.weekday,
      count: counts[i] ?? 0,
      dots: counts[i] > 0 ? Math.max(1, Math.min(5, Math.round((counts[i]! / peak) * 5))) : 1,
      isToday: d.isToday,
      isSelected: d.iso === selectedDate,
    }))
  }, [weekDays, s.events, s.todos, selectedDate])
  const openTodosCount = useMemo(() => s.todos.filter((x) => !x.done).length, [s.todos])
  const weekEndIso = ymd(7)
  const weekDueTodosCount = useMemo(
    () => s.todos.filter((x) => !x.done && Boolean(x.due && x.due <= weekEndIso)).length,
    [s.todos, weekEndIso],
  )
  const doneTodosCount = useMemo(() => s.todos.filter((x) => x.done).length, [s.todos])
  const selectedMonthText = useMemo(
    () => selectedDateObj.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', { year: 'numeric', month: 'long' }),
    [selectedDateObj, lang],
  )
  const selectedDayShortText = useMemo(
    () => selectedDateObj.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', { month: 'short', day: 'numeric', weekday: 'short' }),
    [selectedDateObj, lang],
  )

  // silent source fallback (always active since weekly_digest is retired from Home)
  const weeklyDigest = useWeeklyDigest(7, live)
  const silentFallback = useMemo(
    () => computeSilentSources({ live, digest: weeklyDigest.data, demoSources: s.sources, nowMs: live ? undefined : NOW.getTime() }),
    [live, weeklyDigest.data, s.sources],
  )

  // Desktop bottom tabs & Phone top segmented control (Scheme C)
  const [desktopTabKey, setDesktopTabKey] = useState<string | null>(null)
  const activeDesktopTab = classified.secondaryTabs.find((tab) => tab.key === desktopTabKey) ?? classified.secondaryTabs[0] ?? null

  const hasTodayCore = Boolean(classified.scheduleCard || classified.todosCard)
  const [phoneSegKey, setPhoneSegKey] = useState<string>(() => (param === 'board' || param === 'board/done' ? 'board' : 'today'))
  useEffect(() => {
    if (phoneHome && (param === 'board' || param === 'board/done')) {
      setPhoneSegKey('board')
    }
  }, [phoneHome, param])
  const phoneGo = useCallback<PageProps['go']>((targetPage, targetParam, opts) => {
    if (targetPage === 'today' && (targetParam === 'board' || targetParam === 'board/done')) {
      setBoardInitialStatus(targetParam === 'board/done' ? 'done' : undefined)
      setPhoneSegKey('board')
      return
    }
    go(targetPage, targetParam, opts)
  }, [go])
  useEffect(() => {
    if (!routeTodoId) return
    if (phoneHome) setPhoneSegKey('board')
    else setDesktopView('board')
  }, [routeTodoId, phoneHome, setDesktopView])
  const effectivePhoneSeg = phoneSegKey === 'board'
    ? 'board'
    : (phoneSegKey === 'today' && hasTodayCore)
      ? 'today'
      : (classified.secondaryTabs.find((tab) => tab.key === phoneSegKey)?.key
        ?? (hasTodayCore ? 'today' : (classified.secondaryTabs[0]?.key ?? 'today')))
  const activePhoneTab = classified.secondaryTabs.find((tab) => tab.key === effectivePhoneSeg) ?? null

  const scheduleSettings = classified.scheduleCard ? soleWidget(classified.scheduleCard)?.settings : undefined
  const todosSettings = classified.todosCard ? soleWidget(classified.todosCard)?.settings : undefined

  const phoneSegments = useMemo(() => {
    const out: { key: string; label: string }[] = []
    if (hasTodayCore) out.push({ key: 'today', label: t('home.focus.today') })
    out.push({ key: 'board', label: t('today.view.board') })
    for (const tab of classified.secondaryTabs) out.push({ key: tab.key, label: tab.label })
    return out
  }, [hasTodayCore, classified.secondaryTabs, t])

  // ---- Phone layout (Scheme C: iOS Segmented Control) ----
  if (phoneHome) {
    return (
      <div className={cx('page', 'wb-page', 'wb-page-phone', `wb-density-${layout.density}`, `wb-cards-${layout.cards}`, `wb-accent-${layout.accent}`)}>
        <header className="wb-head">
          <div className="wb-head-left">
            <h1 className="wb-title">{layout.showGreeting ? t(`today.greet.${greetKey}`) : t('today.home.title')}</h1>
            <p className="wb-date">{dateText}</p>
          </div>
          <div className="wb-head-right">
            <ShellNotificationBell className="wb-search-btn" />
            <IconButton
              className="wb-search-btn"
              icon={SlidersHorizontal}
              label={t('home.customize.btn')}
              size={18}
              onClick={() => setCustomizeOpen(true)}
            />
            <IconButton
              className="wb-search-btn"
              icon={Search}
              label={t('shell.search')}
              size={19}
              onClick={() => s.setCommandOpen(true)}
            />
          </div>
        </header>

        {phoneSegments.length > 1 && (
          <div
            className={cx('wb-phone-seg', phoneSegments.length > 3 && 'is-scroll')}
            role="tablist"
            aria-label={t('home.focus.segmentsLabel')}
            style={phoneSegments.length <= 3 ? { gridTemplateColumns: `repeat(${phoneSegments.length}, minmax(0, 1fr))` } : undefined}
          >
            {phoneSegments.map((seg) => {
              const active = effectivePhoneSeg === seg.key
              return (
                <button
                  key={seg.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={cx('wb-phone-seg-btn', active && 'active')}
                  onClick={() => setPhoneSegKey(seg.key)}
                >
                  <span className="clamp-1">{seg.label}</span>
                </button>
              )
            })}
          </div>
        )}

        <StarterChecklist go={go} />

        {docError && (
          <div className="wb-banner" role="status">
            <span>{t('home.doc.invalid', { line: docError.line, msg: t(`docs.err.${docError.code}.msg`, docError.params) })}</span>
            <button
              className="wb-banner-btn"
              onClick={() => go('docs', documentBodies[WORKBENCH_MOBILE_PATH] !== undefined ? WORKBENCH_MOBILE_PATH : WORKBENCH_PATH)}
            >
              {t('home.doc.source')}
            </button>
          </div>
        )}

        {silentFallback.length > 0 && (
          <div className="wb-silent-alert" role="status">
            <div className="wb-silent-alert-copy">
              <span className="terra-dot" aria-hidden />
              <span className="clamp-1">{t('home.digest.silentBanner', { n: silentFallback.length, names: silentFallback.slice(0, 2).map((x) => x.name).join(' · ') })}</span>
            </div>
            <button
              type="button"
              className="wb-banner-btn"
              onClick={() => {
                const first = silentFallback[0]
                if (first.entityKind === 'calendar_sync') go('calendar', 'sync')
                else go('sources', first.id)
              }}
            >
              {t('home.digest.silentBannerAction')}
            </button>
          </div>
        )}

        {classified.errorCards.map((card, k) => (
          <HomeCardView key={`err-${card.line}-${k}`} card={card} go={go} ctx={ctx} />
        ))}

        <main className="wb-phone-body" aria-label={t('today.home.title')}>
          {effectivePhoneSeg === 'today' ? (
            <>
              {classified.scheduleCard && (
                <section className="wb-widget wb-phone-daycard" aria-label={t('home.widget.schedule')}>
                  <div className="wb-phone-daycard-head">
                    <WeekStrip
                      days={weekDays}
                      selectedIso={selectedDate}
                      onSelect={setSelectedDate}
                      label={t('home.focus.weekLabel')}
                      compact
                    />
                  </div>
                  <div className="wb-phone-daycard-body">
                    <div className="wb-phone-subhead">
                      <span className="wb-phone-subhead-title">{t('home.widget.schedule')}</span>
                      <div className="wb-head-actions">
                        {selectedDate !== todayIso && (
                          <button type="button" className="wb-link-inline" onClick={() => setSelectedDate(todayIso)}>
                            {t('home.focus.backToday')}
                          </button>
                        )}
                        <button type="button" className="wb-link-inline" onClick={() => go('calendar')}>
                          {t('home.schedule.openCal')} <ChevronRightIc size={13} aria-hidden />
                        </button>
                      </div>
                    </div>
                    <WidgetSchedule
                      go={go}
                      settings={scheduleSettings}
                      selectedDate={selectedDate}
                      maxItems={caps.schedule}
                      hideHeader
                    />
                  </div>
                </section>
              )}

              {classified.todosCard && (
                <WidgetTodos
                  go={phoneGo}
                  settings={todosSettings}
                  maxItems={caps.todos}
                  showWeekFilter
                />
              )}
            </>
          ) : effectivePhoneSeg === 'board' ? (
            <section className="wb-phone-board" aria-label={t('today.view.board')}>
              <TodoBoard go={phoneGo} initialStatus={boardInitialStatus} initialTodoId={routeTodoId} compact />
            </section>
          ) : activePhoneTab ? (
            <section className="wb-widget wb-phone-sec" aria-label={activePhoneTab.label}>
              <HomeCardView
                card={activePhoneTab.card}
                go={phoneGo}
                ctx={ctx}
                maxItems={caps.secondary}
                maxEmbedLines={caps.embedLines}
                hideHeader
              />
            </section>
          ) : null}
          {pluginHomeWidgets.length > 0 && (
            <section className="wb-plugin-home-widgets" data-testid="today-plugin-home-widgets">
              {pluginHomeWidgets.map((w) => (
                w.sdui ? (
                  <div key={`${w.pluginId}:${w.id}`} className="wb-widget" data-plugin-id={w.pluginId}>
                    <SduiPanel pluginId={w.pluginId} spec={w.sdui} />
                  </div>
                ) : null
              ))}
            </section>
          )}
        </main>
        <Overlay open={customizeOpen} onClose={() => setCustomizeOpen(false)} title={t('home.customize.title')}>
          <HomeLayoutEditor compact onOpenSource={() => { setCustomizeOpen(false); go('docs', WORKBENCH_PATH) }} />
        </Overlay>
      </div>
    )
  }

  // ---- Desktop / Tablet layout (Scheme B: Unified Zero-Jump Topbar + Two-Column Focus Workbench / Todo Board / Inline Calendar) ----
  const viewSwitcher = (
    <div className="wb-desk-topbar-right">
      <div
        className="wb-view-seg"
        role="tablist"
        aria-label={t('today.view.switcher')}
        data-testid="today-view-switcher"
      >
        <button
          type="button"
          role="tab"
          aria-selected={desktopView === 'focus'}
          data-testid="today-view-focus"
          className={cx('wb-view-seg-btn', desktopView === 'focus' && 'active')}
          onClick={() => {
            setDesktopView('focus')
            setCalendarParam(undefined)
            setBoardInitialStatus(undefined)
            if (param === 'calendar' || param?.startsWith('calendar/') || param === 'board' || param?.startsWith('board/')) {
              go('today', undefined, { replace: true })
            }
          }}
        >
          {t('today.view.focus')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={desktopView === 'board'}
          data-testid="today-view-board"
          className={cx('wb-view-seg-btn', desktopView === 'board' && 'active')}
          onClick={() => {
            setDesktopView('board')
            setCalendarParam(undefined)
          }}
        >
          {t('today.view.board')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={desktopView === 'calendar'}
          data-testid="today-view-calendar"
          className={cx('wb-view-seg-btn', desktopView === 'calendar' && 'active')}
          onClick={() => {
            setDesktopView('calendar')
            setCalendarParam(undefined)
          }}
        >
          {t('today.view.calendar')}
        </button>
      </div>
      {desktopView === 'focus' && (
        <button
          type="button"
          className="wb-customize-btn"
          onClick={() => setCustomizeOpen(true)}
          title={t('home.customize.title')}
          aria-label={t('home.customize.btn')}
          data-testid="today-customize-btn"
        >
          <SlidersHorizontal size={14} aria-hidden />
          <span>{t('home.customize.btn')}</span>
        </button>
      )}
    </div>
  )

  return (
    <div
      className={cx(
        'page-full',
        'wb-desk-shell',
        desktopView === 'calendar' ? 'wb-page-cal' : desktopView === 'board' ? 'wb-page-board' : 'wb-page-focus',
        `wb-density-${layout.density}`,
        `wb-cards-${layout.cards}`,
        `wb-accent-${layout.accent}`,
      )}
      data-today-view={desktopView}
    >
      <header className="wb-desk-topbar">
        <div className="wb-desk-topbar-left">
          <h1 className="wb-desk-title">{layout.showGreeting ? t(`today.greet.${greetKey}`) : t('today.home.title')}</h1>
          <span className="wb-desk-meta">
            {dateText} · {t('home.focus.summary', { e: selectedDayEvents, t: openTodosCount })}
          </span>
        </div>
        {viewSwitcher}
      </header>

      {desktopView === 'calendar' ? (
        <div className="wb-cal-embed">
          <Suspense fallback={<div className="wb-cal-loading" aria-busy="true">{t('common.loading')}</div>}>
            <EmbeddedCalendar param={calendarParam} go={go} />
          </Suspense>
        </div>
      ) : desktopView === 'board' ? (
        <div className="wb-focus-scroll">
          <div className="wb-board-shell">
            <TodoBoard go={desktopGo} initialStatus={boardInitialStatus} initialTodoId={routeTodoId} />
          </div>
        </div>
      ) : (
        <div className="wb-focus-scroll">
          <div className="wb-focus-shell">
            <StarterChecklist go={desktopGo} />
            {docError && (
              <div className="wb-banner" role="status">
                <span>{t('home.doc.invalid', { line: docError.line, msg: t(`docs.err.${docError.code}.msg`, docError.params) })}</span>
                <button className="wb-banner-btn" onClick={() => go('docs', WORKBENCH_PATH)}>{t('home.doc.source')}</button>
              </div>
            )}

            {silentFallback.length > 0 && (
              <div className="wb-silent-alert" role="status">
                <div className="wb-silent-alert-copy">
                  <span className="terra-dot" aria-hidden />
                  <span className="clamp-1">{t('home.digest.silentBanner', { n: silentFallback.length, names: silentFallback.slice(0, 2).map((x) => x.name).join(' · ') })}</span>
                </div>
                <button
                  type="button"
                  className="wb-banner-btn"
                  onClick={() => {
                    const first = silentFallback[0]
                    if (first.entityKind === 'calendar_sync') desktopGo('calendar', 'sync')
                    else go('sources', first.id)
                  }}
                >
                  {t('home.digest.silentBannerAction')}
                </button>
              </div>
            )}

            {classified.errorCards.map((card, k) => (
              <HomeCardView key={`err-${card.line}-${k}`} card={card} go={desktopGo} ctx={ctx} />
            ))}

            <div className="wb-b-grid">
              <main className="wb-b-main" aria-label={t('today.home.title')}>
                {classified.todosCard && (
                  <div className="wb-slot">
                    <WidgetTodos
                      go={desktopGo}
                      settings={todosSettings}
                      maxItems={caps.todos}
                      showWeekFilter
                      weekFilter={todoFilter}
                      onWeekFilterChange={setTodoFilter}
                    />
                  </div>
                )}

                {classified.secondaryTabs.length === 1 && activeDesktopTab && (
                  <div className="wb-slot wb-sec-slot">
                    <HomeCardView
                      card={activeDesktopTab.card}
                      go={desktopGo}
                      ctx={ctx}
                      maxItems={caps.secondary}
                      maxEmbedLines={caps.embedLines}
                    />
                  </div>
                )}

                {classified.secondaryTabs.length > 1 && activeDesktopTab && (
                  <section className="wb-slot wb-sec-slot wb-tabs-section" aria-label={t('home.focus.tabsLabel')}>
                    <div className="wb-tabs-bar" role="tablist" aria-label={t('home.focus.tabsLabel')}>
                      {classified.secondaryTabs.map((tab) => {
                        const active = tab.key === activeDesktopTab.key
                        return (
                          <button
                            key={tab.key}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            className={cx('wb-tab-btn', active && 'active')}
                            onClick={() => setDesktopTabKey(tab.key)}
                          >
                            {tab.label}
                          </button>
                        )
                      })}
                    </div>
                    <div className="wb-tabs-panel" role="tabpanel">
                      <HomeCardView
                        card={activeDesktopTab.card}
                        go={desktopGo}
                        ctx={ctx}
                        maxItems={caps.secondary}
                        maxEmbedLines={caps.embedLines}
                        hideHeader
                      />
                    </div>
                  </section>
                )}
                {pluginHomeWidgets.length > 0 && (
                  <section className="wb-plugin-home-widgets" data-testid="today-plugin-home-widgets">
                    {pluginHomeWidgets.map((w) => (
                      w.sdui ? (
                        <div key={`${w.pluginId}:${w.id}`} className="wb-widget" data-plugin-id={w.pluginId}>
                          <SduiPanel pluginId={w.pluginId} spec={w.sdui} />
                        </div>
                      ) : null
                    ))}
                  </section>
                )}
              </main>

              <aside className="wb-b-rail" aria-label={t('home.widget.schedule')}>
                <section className="wb-rail-card wb-rail-cal" aria-label={t('home.focus.weekLabel')}>
                  <div className="wb-rail-head">
                    <span className="wb-rail-title">{selectedMonthText}</span>
                    <div className="wb-head-actions">
                      {selectedDate !== todayIso && (
                        <button type="button" className="wb-link" onClick={() => setSelectedDate(todayIso)}>
                          {t('home.focus.backToday')}
                        </button>
                      )}
                      <button type="button" className="wb-link" onClick={() => desktopGo('calendar')}>
                        {t('home.schedule.openCal')} <ChevronRightIc size={13} aria-hidden />
                      </button>
                    </div>
                  </div>

                  <WeekStrip
                    days={weekDays}
                    selectedIso={selectedDate}
                    onSelect={setSelectedDate}
                    label={t('home.focus.weekLabel')}
                    compact
                  />

                  {classified.scheduleCard && (
                    <div className="wb-rail-sched">
                      <div className="wb-rail-subhead">
                        <span className="wb-rail-subtitle">
                          {selectedDate === todayIso ? t('home.widget.schedule') : selectedDayShortText}
                        </span>
                        <span className="wb-rail-count">{t('home.schedule.count', { n: selectedDayEvents })}</span>
                      </div>
                      <WidgetSchedule
                        go={desktopGo}
                        settings={scheduleSettings}
                        selectedDate={selectedDate}
                        maxItems={caps.schedule}
                        hideHeader
                        railVariant
                      />
                    </div>
                  )}
                </section>

                <section className="wb-rail-card wb-rail-pulse" aria-label={t('home.pulse.title')}>
                  <div className="wb-rail-head">
                    <span className="wb-rail-title">{t('home.pulse.title')}</span>
                  </div>
                  <div className="wb-pulse-list">
                    <button
                      type="button"
                      className={cx('wb-pulse-row', todoFilter === 'week' && 'is-active')}
                      onClick={() => setTodoFilter((prev) => (prev === 'week' ? 'all' : 'week'))}
                    >
                      <span className="wb-pulse-label">{t('home.pulse.dueWeek')}</span>
                      <span className={cx('wb-pulse-val', weekDueTodosCount > 0 && 'is-warn')}>
                        {t('home.pulse.count', { n: weekDueTodosCount })}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="wb-pulse-row"
                      onClick={() => desktopGo('calendar')}
                    >
                      <span className="wb-pulse-label">{t('home.pulse.weekEvents')}</span>
                      <span className="wb-pulse-val">
                        {t('home.pulse.count', { n: weekEventsCount })}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="wb-pulse-row"
                      data-testid="wb-pulse-done-btn"
                      onClick={() => {
                        setBoardInitialStatus('done')
                        setDesktopView('board')
                      }}
                    >
                      <span className="wb-pulse-label">{t('home.pulse.done')}</span>
                      <span className={cx('wb-pulse-val', doneTodosCount > 0 && 'is-ok')}>
                        {t('home.pulse.count', { n: doneTodosCount })}
                      </span>
                    </button>
                  </div>
                  <div className="wb-pulse-dot-viz" aria-hidden="true" data-testid="wb-pulse-dot-viz">
                    {weekPulseLevels.map((day) => (
                      <button
                        key={day.iso}
                        type="button"
                        tabIndex={-1}
                        className={cx('wb-pdot-col', day.isSelected && 'is-sel')}
                        onClick={() => setSelectedDate(day.iso)}
                        title={`${day.iso} · ${day.count}`}
                      >
                        {[1, 2, 3, 4, 5].map((k) => (
                          k <= day.dots ? (
                            <span
                              key={k}
                              className={cx(
                                'wb-pdot',
                                (day.isSelected || day.isToday) && day.count > 0
                                  ? 'is-hot'
                                  : day.count > 0 && k >= 3
                                    ? 'is-mid'
                                    : '',
                              )}
                            />
                          ) : null
                        ))}
                      </button>
                    ))}
                  </div>
                </section>
              </aside>
            </div>
          </div>
        </div>
      )}
      <Overlay open={customizeOpen} onClose={() => setCustomizeOpen(false)} title={t('home.customize.title')}>
        <HomeLayoutEditor onOpenSource={() => { setCustomizeOpen(false); go('docs', WORKBENCH_PATH) }} />
      </Overlay>
    </div>
  )
}
