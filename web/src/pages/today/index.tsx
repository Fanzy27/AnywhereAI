/**
 * HOME / 首页 — 「今天有哪些事需要我推进、注意或拍板？」
 * A calm, READ-ONLY personal workbench.
 * Route id stays 'today'; nav label is "首页 / Home".
 *
 * Layout contract:
 *   - Desktop (Scheme A): centered single-column focus stream (max 720px), header + 7-day week strip,
 *     conditional Needs-You banner (zero footprint when empty), Schedule, Todos (with built-in week filter),
 *     and a single bottom Tabbed Workspace for secondary cards.
 *   - Phone (Scheme C): iOS segmented control (Today + secondary pack tabs) so Today fits ~1 screen with
 *     7-day strip + schedule + todos and zero forced bottom month calendar.
 *   - Retired widgets (`agents`, `weekly_digest`, `calendar`) are omitted from Home rendering, and strict
 *     display caps (`HOME_CAPS`) keep both desktop and phone calm and scannable.
 */
import './today.css'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight as ChevronRightIc, House, Search } from '../../ui/icons'
import type { PageProps } from '../../App'
import { useStore } from '../../lib/store'
import { getHub, useDemoMode, useLiveMode } from '../../lib/api/hub'
import { ServerRequiredState } from '../../features/live/ServerRequiredState'
import { computeSilentSources, useWeeklyDigest } from '../../lib/api/weeklyDigest'
import { useLang, useT } from '../../lib/i18n'
import { useBreakpoint } from '../../lib/router'
import { useActivePage } from '../../lib/active'
import { useDocActiveViewing, useReportViewedTarget } from '../../features/notifications/reminderReadStore'
import { NOW, currentTime, ymd } from '../../lib/clock'
import { takeLegacyLayout } from '../../lib/workbench'
import { WORKBENCH_PATH, WORKBENCH_MOBILE_PATH, defaultMobileWorkbenchText, defaultWorkbenchText, extractSection, parseWorkbench, serializeWorkbench, soleWidget } from '../../lib/workbenchDoc'
import { WidgetSchedule, WidgetTodos } from '../../widgets'
import { IconButton, cx } from '../../ui'
import { HomeCardView, useDocLookup, useHomeCtx } from './Cards'
import { StarterChecklist } from './StarterChecklist'
import { HOME_CAPS, buildWeekStrip, classifyHomeCards, type WeekStripDay } from './todayModel'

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

function NeedsYouBanner({
  go, maxItems, compact,
}: {
  go: PageProps['go']
  maxItems: number
  compact?: boolean
}) {
  const { inbox } = useStore()
  const t = useT()
  if (inbox.length === 0) return null

  const sorted = [...inbox].sort((a, b) => (a.urgency === 'blocking' ? 0 : 1) - (b.urgency === 'blocking' ? 0 : 1))
  const visible = sorted.slice(0, maxItems)
  const extra = Math.max(0, sorted.length - visible.length)

  return (
    <section className={cx('wb-need-banner', compact && 'is-compact')} aria-label={t('home.widget.inbox')}>
      <div className="wb-need-list">
        {visible.map((item) => {
          const isBlocking = item.urgency === 'blocking'
          return (
            <button
              key={item.id}
              type="button"
              className="wb-need-item"
              onClick={() => go('inbox', item.id)}
            >
              <span className={cx('wb-need-dot', isBlocking && 'is-blocking')} aria-hidden />
              <span className="wb-need-copy">
                <span className="wb-need-title clamp-1">{item.title}</span>
                <span className="wb-need-why clamp-1">
                  {item.why}
                  {compact && extra > 0 ? ` · ${t('home.inbox.moreCompact', { n: extra })}` : ''}
                </span>
              </span>
              <span className="wb-need-cta">
                {t('home.inbox.review')} <ChevronRightIc size={13} aria-hidden />
              </span>
            </button>
          )
        })}
      </div>
      {!compact && extra > 0 && (
        <button type="button" className="wb-need-more" onClick={() => go('inbox')}>
          {t('today.need.more', { n: extra })} <ChevronRightIc size={13} aria-hidden />
        </button>
      )}
    </section>
  )
}

// ---- main page --------------------------------------------------------------

export default function Page(props: PageProps) {
  const live = useLiveMode()
  const demo = useDemoMode()
  if (!live && !demo) {
    return <ServerRequiredState icon={House} titleKey="offline.today.title" bodyKey="offline.today.body" go={props.go} />
  }
  return <TodayPageInner {...props} />
}

function TodayPageInner({ go }: PageProps) {
  const onActive = useActivePage()
  const s = useStore()
  const t = useT()
  const lang = useLang()
  const bp = useBreakpoint()
  const live = useLiveMode()
  const ctx = useHomeCtx(go)
  const activelyViewingToday = useDocActiveViewing(onActive, bp === 'phone')
  useReportViewedTarget('today', activelyViewingToday ? { kind: 'today' } : null)

  const { documentBodies, putDocumentBody } = s
  const phoneHome = bp === 'phone'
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
  const openTodosCount = useMemo(() => s.todos.filter((x) => !x.done).length, [s.todos])

  // inbox status
  const blocking = s.inbox.filter((i) => i.urgency === 'blocking')

  // silent source fallback (always active since weekly_digest is retired from Home)
  const weeklyDigest = useWeeklyDigest(7, live)
  const silentFallback = useMemo(
    () => computeSilentSources({ live, digest: weeklyDigest.data, demoSources: s.sources, nowMs: live ? undefined : NOW.getTime() }),
    [live, weeklyDigest.data, s.sources],
  )

  // Desktop bottom tabs (Scheme A) & Phone top segmented control (Scheme C)
  const [desktopTabKey, setDesktopTabKey] = useState<string | null>(null)
  const activeDesktopTab = classified.secondaryTabs.find((tab) => tab.key === desktopTabKey) ?? classified.secondaryTabs[0] ?? null

  const hasTodayCore = Boolean(classified.scheduleCard || classified.todosCard || s.inbox.length > 0)
  const [phoneSegKey, setPhoneSegKey] = useState<string>('today')
  const effectivePhoneSeg = (phoneSegKey === 'today' && hasTodayCore)
    ? 'today'
    : (classified.secondaryTabs.find((tab) => tab.key === phoneSegKey)?.key
      ?? (hasTodayCore ? 'today' : (classified.secondaryTabs[0]?.key ?? 'today')))
  const activePhoneTab = classified.secondaryTabs.find((tab) => tab.key === effectivePhoneSeg) ?? null

  const scheduleSettings = classified.scheduleCard ? soleWidget(classified.scheduleCard)?.settings : undefined
  const todosSettings = classified.todosCard ? soleWidget(classified.todosCard)?.settings : undefined

  const phoneSegments = useMemo(() => {
    const out: { key: string; label: string }[] = []
    if (hasTodayCore) out.push({ key: 'today', label: t('home.focus.today') })
    for (const tab of classified.secondaryTabs) out.push({ key: tab.key, label: tab.label })
    return out
  }, [hasTodayCore, classified.secondaryTabs, t])

  // ---- Phone layout (Scheme C: iOS Segmented Control) ----
  if (phoneHome) {
    return (
      <div className={cx('page', 'wb-page', 'wb-page-phone', `wb-density-${layout.density}`)}>
        <header className="wb-head">
          <div className="wb-head-left">
            <h1 className="wb-title">{layout.showGreeting ? t(`today.greet.${greetKey}`) : t('today.home.title')}</h1>
            <p className="wb-date">{dateText}</p>
          </div>
          <div className="wb-head-right">
            <IconButton
              className="wb-search-btn"
              icon={Search}
              label={t('shell.search')}
              size={19}
              onClick={() => s.setCommandOpen(true)}
            />
            {blocking.length > 0 && (
              <button className="wb-pill-btn wb-pill-blocking" onClick={() => go('inbox')}>
                <span className="terra-dot" aria-hidden />
                <span>{t('today.pill.blocking', { n: blocking.length })}</span>
              </button>
            )}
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
              <NeedsYouBanner go={go} maxItems={caps.inbox} compact />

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
                  go={go}
                  settings={todosSettings}
                  maxItems={caps.todos}
                  showWeekFilter
                />
              )}
            </>
          ) : activePhoneTab ? (
            <section className="wb-widget wb-phone-sec" aria-label={activePhoneTab.label}>
              <HomeCardView
                card={activePhoneTab.card}
                go={go}
                ctx={ctx}
                maxItems={caps.secondary}
                maxEmbedLines={caps.embedLines}
                hideHeader
              />
            </section>
          ) : null}
        </main>
      </div>
    )
  }

  // ---- Desktop / Tablet layout (Scheme A: Centered Single-Column Focus Stream) ----
  return (
    <div className={cx('page', 'wb-page', 'wb-page-focus', `wb-density-${layout.density}`)}>
      <div className="wb-focus-shell">
        <header className="wb-focus-head">
          <div className="wb-head-left">
            <h1 className="wb-title">{layout.showGreeting ? t(`today.greet.${greetKey}`) : t('today.home.title')}</h1>
            <p className="wb-date">
              {dateText} · {t('home.focus.summary', { e: selectedDayEvents, t: openTodosCount })}
            </p>
          </div>
          <WeekStrip
            days={weekDays}
            selectedIso={selectedDate}
            onSelect={setSelectedDate}
            label={t('home.focus.weekLabel')}
          />
        </header>

        <StarterChecklist go={go} />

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

        <NeedsYouBanner go={go} maxItems={caps.inbox} />

        <main className="wb-focus-stream" aria-label={t('today.home.title')}>
          {classified.scheduleCard && (
            <div className="wb-slot">
              <WidgetSchedule
                go={go}
                settings={scheduleSettings}
                selectedDate={selectedDate}
                maxItems={caps.schedule}
                onResetToday={() => setSelectedDate(todayIso)}
              />
            </div>
          )}

          {classified.todosCard && (
            <div className="wb-slot">
              <WidgetTodos
                go={go}
                settings={todosSettings}
                maxItems={caps.todos}
                showWeekFilter
              />
            </div>
          )}

          {classified.secondaryTabs.length === 1 && activeDesktopTab && (
            <div className="wb-slot">
              <HomeCardView
                card={activeDesktopTab.card}
                go={go}
                ctx={ctx}
                maxItems={caps.secondary}
                maxEmbedLines={caps.embedLines}
              />
            </div>
          )}

          {classified.secondaryTabs.length > 1 && activeDesktopTab && (
            <section className="wb-slot wb-tabs-section" aria-label={t('home.focus.tabsLabel')}>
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
                  go={go}
                  ctx={ctx}
                  maxItems={caps.secondary}
                  maxEmbedLines={caps.embedLines}
                  hideHeader
                />
              </div>
            </section>
          )}
        </main>
      </div>
    </div>
  )
}
