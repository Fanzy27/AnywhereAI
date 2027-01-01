/**
 * 日历 / Calendar
 * 这一屏回答的单一问题：「这段时间我有什么安排，哪里有冲突？」
 * The one question this screen answers: "What's on my plate in this period, and where does it clash?"
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BookOpen, CalendarClock, CalendarPlus, CalendarX2, Copy, Pencil } from 'lucide-react'
import { AlertTriangle, CalendarDays, Check, ChevronLeft, ChevronRight, RefreshCw, X } from '../../ui/icons'
import type { PageProps } from '../../App'
import { NOW } from '../../lib/clock'
import { localIso } from '../../data/mock'
import { useDemoMode, useLiveMode } from '../../lib/api'
import { ServerRequiredState } from '../../features/live/ServerRequiredState'
import { syncProviderName, useCalendarSync } from '../../lib/api/calendarSync'
import { useBreakpoint } from '../../lib/router'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { usePluginEnabled } from '../../kernel/uiRegistry'
import { relTime, dayLabel } from '../../lib/format'
import { Button, ConfirmDialog, ContextMenu, Dot, EmptyState, IconButton, Overlay, Segmented, cx, useListLongPress, type ContextMenuAnchor, type ContextMenuEntry } from '../../ui'
import { SwipeBackLayer } from '../../ui/SwipeBackLayer'
import { addDays, at, conflictMap, hm, mondayOf, onDay, parseStoreISO, sameDay, startOfDay, suggestSlot, toItem, type Item } from './cal-utils'
import { openDailyDoc } from '../../lib/dailyDoc'
import { openDocQuickPreview } from '../../features/docs/docQuickPreview'
import { DEFAULT_AGENT, PROVENANCE } from './data'
import { MonthGrid, monthDays } from './MonthGrid'
import { EvTags, TimeGrid } from './TimeGrid'
import { useActivePage } from '../../lib/active'
import { useDocActiveViewing, useReportViewedTarget } from '../../features/notifications/reminderReadStore'
import { getPrefs, setPrefs, usePrefs, type CalendarDeskView } from '../settings/prefs'
import { EventDetail, EventForm, defaultSlot, findDocPath, type FormValues, type Provenance } from './parts'
import { CalendarSyncDrawer } from './CalendarSyncDrawer'
import './calendar.css'

type DeskView = CalendarDeskView
type PhoneView = 'three' | 'agenda'
type Side = null | { kind: 'event'; id: string; edit?: 'full' | 'reschedule' } | { kind: 'create'; start: Date; end: Date } | { kind: 'sync' }

const range = (from: Date, n: number) => Array.from({ length: n }, (_, i) => addDays(from, i))

export default function Page(props: PageProps) {
  const dailyEnabled = usePluginEnabled('anywhere.daily')
  const t = useT()
  const live = useLiveMode()
  const demo = useDemoMode()
  if (!dailyEnabled) {
    return (
      <div className="page-pad" data-testid="plugin-disabled-calendar">
        <EmptyState
          icon={CalendarDays}
          title={t('plugins.disabled.dailyTitle')}
          body={t('plugins.disabled.dailyBody')}
          action={<Button onClick={() => props.go('settings', 'mcp')}>{t('plugins.disabled.manageAction')}</Button>}
        />
      </div>
    )
  }
  if (!live && !demo) {
    return <ServerRequiredState icon={CalendarDays} titleKey="offline.calendar.title" bodyKey="offline.calendar.body" go={props.go} />
  }
  return <CalendarPageInner {...props} />
}

function CalendarPageInner({ param, go }: PageProps) {
  const onActive = useActivePage()          // keep-alive: hidden pages must not react to global keys
  const { events, inbox, agents, docs, toast, putEvent, putDocumentBody } = useStore()
  const t = useT(); const lang = useLang(); const bp = useBreakpoint()
  const phone = bp === 'phone', desktop = bp === 'desktop'
  const activelyViewingCal = useDocActiveViewing(onActive, phone)
  useReportViewedTarget('calendar', activelyViewingCal ? { kind: 'calendar' } : null)
  const loc = lang === 'zh' ? 'zh-CN' : 'en-US'
  const liveMode = useLiveMode()
  const calSync = useCalendarSync()
  const syncHasIssue = calSync.conflicts.length > 0 || calSync.accounts.some((a) => a.status === 'error' || a.status === 'auth_required')
  const prefs = usePrefs()

  const [deskView, setDeskViewState] = useState<DeskView>(() => prefs.calendarDeskView)
  const setDeskView = (next: DeskView) => {
    setDeskViewState(next)
    if (getPrefs().calendarDeskView !== next) setPrefs({ calendarDeskView: next })
  }
  const [phoneView, setPhoneView] = useState<PhoneView>('three')
  const [anchor, setAnchor] = useState(() => startOfDay(NOW))
  const [side, setSide] = useState<Side>(null)
  const [onlyPending, setOnlyPending] = useState(false)
  const [cancelId, setCancelId] = useState<string | null>(null)
  const [evCtx, setEvCtx] = useState<{ item: Item; anchor: ContextMenuAnchor } | null>(null)
  const view: DeskView | PhoneView = phone ? phoneView : deskView

  const projectOptions = useMemo(() => {
    const names = new Set<string>()
    const walk = (nodes: typeof docs) => {
      for (const n of nodes) {
        if (n.type === 'project' && n.title) names.add(n.title)
        if (n.children) walk(n.children)
      }
    }
    walk(docs)
    for (const e of events) if (e.project) names.add(e.project)
    return Array.from(names).sort()
  }, [docs, events])

  /* ---------- data: shared store events ---------- */
  const items = useMemo(() => events.map(toItem), [events])
  const live = useMemo(() => items.filter((i) => i.status !== 'cancelled'), [items])
  const conflicts = useMemo(() => conflictMap(live), [live])
  const pendingCount = live.filter((i) => i.status === 'pending').length
  useEffect(() => { if (onlyPending && !pendingCount) setOnlyPending(false) }, [onlyPending, pendingCount])

  /* ---------- range for the current view ---------- */
  const { days, month } = useMemo(() => {
    switch (view) {
      case 'month': return monthDays(anchor)
      case 'week': return { days: range(mondayOf(anchor), 7), month: anchor.getMonth() }
      case 'day': return { days: [anchor], month: anchor.getMonth() }
      case 'three': return { days: range(anchor, 3), month: anchor.getMonth() }
      default: return { days: range(anchor, 14), month: anchor.getMonth() }
    }
  }, [view, anchor])
  const hasEvents = live.some((i) => days.some((d) => onDay(i, d)))

  const title = useMemo(() => {
    const f = (d: Date, o: Intl.DateTimeFormatOptions) => d.toLocaleDateString(loc, o)
    if (view === 'month') return f(anchor, { year: 'numeric', month: 'long' })
    if (view === 'day') return f(anchor, { month: 'long', day: 'numeric', weekday: 'short' })
    const a = days[0], b = days[days.length - 1]
    const sameM = a.getMonth() === b.getMonth()
    return lang === 'zh'
      ? `${f(a, { month: 'long', day: 'numeric' })} – ${sameM ? b.getDate() + '日' : f(b, { month: 'long', day: 'numeric' })}`
      : `${f(a, { month: 'short', day: 'numeric' })} – ${sameM ? b.getDate() : f(b, { month: 'short', day: 'numeric' })}`
  }, [view, anchor, days, loc, lang])

  const step = (dir: 1 | -1) => setAnchor((a) => (view === 'month' ? new Date(a.getFullYear(), a.getMonth() + dir, 1) : addDays(a, dir * ({ week: 7, day: 1, three: 3, agenda: 7 } as Record<string, number>)[view])))
  const goToday = () => setAnchor(startOfDay(NOW))

  /** A calendar date opens its journal entry (`journal/YYYY/MM/YYYY-MM-DD`), creating the daily note on first visit. */
  const openDaily = (d: Date) => openDailyDoc(d, { docs, putDocumentBody, go, lang })

  /* ---------- mutations: shared events + a Toast with undo ---------- */
  const saveItem = (item: Item) => putEvent({ ...item, start: localIso(item.start), end: localIso(item.end) })
  const restorePatch = (_id: string, prev: Item | undefined) => { if (prev) saveItem(prev) }
  const shortWhen = (d: Date) => d.toLocaleDateString(loc, { month: 'numeric', day: 'numeric', weekday: 'short' }) + ' ' + hm(d)
  const kbdSeries = useRef<{ id: string; prev: Item | undefined; timer: number; msg: string } | null>(null)

  const patch = (id: string, p: Partial<Item>, msg: string, tone?: 'ok') => {
    const prev = items.find((item) => item.id === id)
    if (!prev) return
    saveItem({ ...prev, ...p })
    toast(msg, { tone, undo: () => restorePatch(id, prev) })
  }
  const moveTo = (id: string, start: Date, end: Date, via: 'drag' | 'kbd' | 'form', allDay?: boolean) => {
    const next = items.map((i) => (i.id === id ? { ...i, start, end, ...(allDay !== undefined ? { allDay } : {}) } : i)).filter((i) => i.status !== 'cancelled')
    const hits = conflictMap(next).get(id) ?? []
    const msg = hits.length ? t('calendar.toast.movedConflict', { when: shortWhen(start), other: hits[0].title }) : t('calendar.toast.moved', { when: shortWhen(start) })
    if (via === 'kbd') {
      // arrow-key nudges: apply instantly, announce once when the user pauses
      const s = kbdSeries.current && kbdSeries.current.id === id ? kbdSeries.current : { id, prev: items.find((item) => item.id === id), timer: 0, msg }
      window.clearTimeout(s.timer); s.msg = msg
      s.timer = window.setTimeout(() => { toast(s.msg, { undo: () => restorePatch(id, s.prev) }); kbdSeries.current = null }, 900)
      kbdSeries.current = s
      const item = items.find((item) => item.id === id); if (item) saveItem({ ...item, start, end, ...(allDay !== undefined ? { allDay } : {}) })
      return
    }
    patch(id, { start, end, ...(allDay !== undefined ? { allDay } : {}) }, msg)
  }
  const confirmItem = (it: Item) => patch(it.id, { status: 'confirmed' }, t('calendar.toast.confirmed', { title: it.title }), 'ok')
  const cancelItem = (it: Item) => { patch(it.id, { status: 'cancelled' }, t('calendar.toast.cancelled', { title: it.title })); setSide(null) }
  const editItem = (id: string, v: FormValues) => {
    const prev = items.find((item) => item.id === id)
    if (!prev) return
    const updated: Item = {
      ...prev,
      title: v.title,
      start: v.start,
      end: v.end,
      allDay: v.allDay,
      reminder: v.reminder && v.reminder !== 'none' ? v.reminder : undefined,
      location: v.location,
      people: v.people,
      project: v.project,
    }
    const undo = saveItem(updated)
    toast(t('calendar.toast.updated', { title: updated.title }), { tone: 'ok', undo: () => { if (undo) undo(); else restorePatch(id, prev) } })
    if (!days.some((d) => sameDay(d, v.start))) setAnchor(startOfDay(v.start))
    setSide({ kind: 'event', id })
  }
  const duplicateItem = (it: Item) => {
    const copy: Item = {
      ...it,
      id: 'ev_new_' + Date.now(),
      status: 'confirmed',
      by: 'human',
      local: true,
      syncedTo: undefined,
    }
    const undo = saveItem(copy)
    toast(t('calendar.toast.duplicated', { title: copy.title }), { tone: 'ok', undo: () => { if (undo) undo(); else saveItem({ ...copy, status: 'cancelled' }); setSide(null) } })
    setSide({ kind: 'event', id: copy.id })
  }
  const createItem = (v: FormValues) => {
    const item: Item = {
      id: 'ev_new_' + Date.now(),
      title: v.title,
      start: v.start,
      end: v.end,
      allDay: v.allDay,
      status: 'confirmed',
      by: 'human',
      reminder: v.reminder && v.reminder !== 'none' ? v.reminder : undefined,
      location: v.location,
      people: v.people,
      project: v.project,
      local: true,
    }
    const undo = saveItem(item)
    toast(t('calendar.toast.created', { title: v.title, when: shortWhen(v.start) }), {
      tone: 'ok',
      undo: () => { if (undo) undo(); else saveItem({ ...item, status: 'cancelled' }); setSide(null) },
    })
    if (!days.some((d) => sameDay(d, v.start))) setAnchor(startOfDay(v.start))
    setSide({ kind: 'event', id: item.id })
  }

  /* ---------- selection ---------- */
  const appliedParamRef = useRef<string | null>(null)
  useEffect(() => {
    if (!param) { appliedParamRef.current = null; return }
    if (appliedParamRef.current === param) return
    if (param === 'sync') { appliedParamRef.current = param; setSide({ kind: 'sync' }); return }
    const it = items.find((i) => i.id === param)
    if (it) { appliedParamRef.current = param; setAnchor(startOfDay(it.start)); setSide({ kind: 'event', id: it.id }) }
  }, [param, items])
  const selected = side?.kind === 'event' ? items.find((i) => i.id === side.id && i.status !== 'cancelled') : undefined
  const select = (id: string) => setSide({ kind: 'event', id })
  const newSlot = () => {
    const mins = sameDay(anchor, NOW) ? Math.min(22, NOW.getHours() + 1) * 60 : 9 * 60
    setSide({ kind: 'create', ...defaultSlot(anchor, mins) })
  }
  useEffect(() => {
    if (!desktop || !side || cancelId || !onActive) return
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setSide(null) }
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k)
  }, [desktop, side, cancelId, onActive])

  const provFor = (it: Item): Provenance => {
    if (it.by !== 'agent') return {}
    const inb = inbox.find((i) => i.attachedEvents?.includes(it.id))
    const pv = PROVENANCE[it.id]
    const agentId = inb?.agentId ?? pv?.agentId ?? DEFAULT_AGENT
    const agent = agents.find((a) => a.id === agentId)?.name ?? t('common.agent')
    const atIso = inb ? parseStoreISO(inb.createdAt).toISOString() : new Date(NOW.getTime() - (pv?.agoMin ?? 120) * 60000).toISOString()
    return { agent, when: relTime(atIso, lang), viaSource: inb?.source.source, note: inb ? undefined : pv?.note?.[lang] }
  }

  /* ---------- side content (desktop panel / phone+tablet overlay) ---------- */
  let sideTitle = '', sideBody: ReactNode = null, sideKey = ''
  if (side?.kind === 'sync') {
    sideTitle = t('calendar.sync.title'); sideKey = 'sync'
    sideBody = (
      <CalendarSyncDrawer
        live={liveMode}
        accounts={calSync.accounts}
        conflicts={calSync.conflicts}
        loading={calSync.loading}
        error={calSync.error}
        onRefresh={calSync.refresh}
        onGoServer={() => { setSide(null); go('settings', 'server') }}
      />
    )
  } else if (side?.kind === 'create') {
    sideTitle = t('calendar.form.createTitle'); sideKey = `c${+side.start}-${+side.end}`
    sideBody = <EventForm key={sideKey} mode="create" initial={{ start: side.start, end: side.end, allDay: false }} projectOptions={projectOptions} onSubmit={createItem} onBack={() => setSide(null)} />
  } else if (side?.kind === 'event' && selected) {
    const cs = conflicts.get(selected.id) ?? []
    const target = selected.status === 'pending' ? selected : cs.find((c) => c.status === 'pending') ?? selected
    if (side.edit === 'full') {
      sideTitle = t('calendar.form.editTitle', { title: selected.title }); sideKey = `ed${selected.id}`
      sideBody = <EventForm key={sideKey} mode="edit" initial={{
        title: selected.title,
        start: selected.start,
        end: selected.end,
        allDay: selected.allDay,
        reminder: selected.reminder ?? 'none',
        location: selected.location,
        people: selected.people,
        project: selected.project,
      }} projectOptions={projectOptions} onSubmit={(v) => editItem(selected.id, v)} onBack={() => setSide({ kind: 'event', id: selected.id })} />
    } else if (side.edit === 'reschedule') {
      sideTitle = t('calendar.form.rescheduleTitle', { title: selected.title }); sideKey = `r${selected.id}`
      sideBody = <EventForm key={sideKey} mode="reschedule" initial={{ start: selected.start, end: selected.end, allDay: selected.allDay }}
        onSubmit={(v) => { moveTo(selected.id, v.start, v.end, 'form', v.allDay); if (!days.some((d) => sameDay(d, v.start))) setAnchor(startOfDay(v.start)); setSide({ kind: 'event', id: selected.id }) }} onBack={() => setSide({ kind: 'event', id: selected.id })} />
    } else {
      sideTitle = selected.title; sideKey = `e${selected.id}`
      sideBody = <EventDetail key={sideKey} item={selected} conflicts={cs} suggestFor={target} suggestion={cs.length ? suggestSlot(target, live) : null} prov={provFor(selected)}
        docPath={findDocPath(docs, selected.project)} canKeys={desktop}
        onConfirm={() => confirmItem(selected)}
        onEdit={() => setSide({ kind: 'event', id: selected.id, edit: 'full' })}
        onReschedule={() => setSide({ kind: 'event', id: selected.id, edit: 'reschedule' })}
        onDuplicate={() => duplicateItem(selected)}
        onCancel={() => setCancelId(selected.id)}
        onSuggest={(d) => moveTo(target.id, d, new Date(+d + (+target.end - +target.start)), 'form')} onDoc={(p) => openDocQuickPreview({ path: p })} />
    }
  }
  const cancelTarget = items.find((i) => i.id === cancelId)

  const openEvCtx = (item: Item, anchorPoint: ContextMenuAnchor) => setEvCtx({ item, anchor: anchorPoint })
  const evCtxItems: ContextMenuEntry[] = evCtx ? [
    {
      id: 'edit',
      label: t('calendar.act.edit'),
      icon: <Pencil size={14} aria-hidden />,
      onSelect: () => setSide({ kind: 'event', id: evCtx.item.id, edit: 'full' }),
    },
    {
      id: 'reschedule',
      label: t('calendar.act.reschedule'),
      icon: <CalendarClock size={14} aria-hidden />,
      onSelect: () => setSide({ kind: 'event', id: evCtx.item.id, edit: 'reschedule' }),
    },
    {
      id: 'duplicate',
      label: t('calendar.act.duplicate'),
      icon: <Copy size={14} aria-hidden />,
      onSelect: () => duplicateItem(evCtx.item),
    },
    ...(evCtx.item.status === 'pending' ? [{
      id: 'confirm',
      label: t('calendar.act.confirm'),
      icon: <Check size={14} aria-hidden />,
      onSelect: () => confirmItem(evCtx.item),
    }] : []),
    { kind: 'separator' as const },
    {
      id: 'cancel',
      label: t('calendar.act.cancel'),
      icon: <CalendarX2 size={14} aria-hidden />,
      danger: true,
      onSelect: () => setCancelId(evCtx.item.id),
    },
  ] : []

  /* ---------- body ---------- */
  const gridProps = { days, items: live, conflicts, selectedId: side?.kind === 'event' ? side.id : null, onlyPending }
  let body: ReactNode
  // The grid stays visible even with no events: clicking a date is the entry point to that day's journal note.
  if (view === 'month') {
    body = <MonthGrid days={days} month={month} items={live} conflicts={conflicts} selectedId={gridProps.selectedId} onlyPending={onlyPending} onSelect={select} onDay={openDaily} onMore={(d) => { setAnchor(startOfDay(d)); setDeskView('day') }} onContextEvent={openEvCtx} />
  } else if (view === 'agenda') {
    body = <Agenda days={days} items={onlyPending ? live.filter((i) => i.status === 'pending') : live} conflicts={conflicts} selectedId={gridProps.selectedId} onlyPending={onlyPending} onSelect={select} onContextEvent={openEvCtx} />
  } else {
    body = <TimeGrid {...gridProps} phone={phone} canDrag={!phone && bp === 'desktop'} onSelect={select}
      onBlank={(d, m) => setSide({ kind: 'create', ...defaultSlot(d, m) })}
      onBlankRange={(d, sMin, eMin) => setSide({ kind: 'create', start: at(d, sMin), end: at(d, eMin) })}
      onMove={moveTo}
      onDayClick={view === 'week' && !phone ? (d) => { setAnchor(startOfDay(d)); setDeskView('day') } : undefined}
      onContextEvent={openEvCtx} />
  }

  return (
    <SwipeBackLayer mode="inline" active={phone && !side} onBack={() => go('today')} className="calendar-swipe-wrap">
    <div className="page-full calendar-page">
      <header className="calendar-head">
        <div className="calendar-nav">
          <IconButton icon={ChevronLeft} label={t('calendar.prev')} onClick={() => step(-1)} />
          <Button variant="ghost" onClick={goToday}>{t('calendar.today')}</Button>
          <IconButton icon={ChevronRight} label={t('calendar.next')} onClick={() => step(1)} />
        </div>
        <h2 className="calendar-title clamp-1" aria-live="polite">{title}</h2>
        <div className="calendar-tools">
          <div className="calendar-quick">
            {view === 'day' && !phone && (
              <button
                type="button"
                className="calendar-sync-btn"
                onClick={() => openDaily(anchor)}
                title={t('calendar.openTodayJournal')}
              >
                <BookOpen size={13} aria-hidden />
                <span>{t('calendar.openTodayJournal')}</span>
              </button>
            )}
            {pendingCount > 0 && (
              <button className={cx('calendar-pend', onlyPending && 'is-on')} aria-pressed={onlyPending} onClick={() => setOnlyPending((v) => !v)} title={t('calendar.pend.hint')}>
                <Dot state="warn" />{t('calendar.pend', { n: pendingCount })}
              </button>
            )}
            <button
              type="button"
              className={cx('calendar-sync-btn', side?.kind === 'sync' && 'is-on')}
              aria-pressed={side?.kind === 'sync'}
              onClick={() => setSide((s) => (s?.kind === 'sync' ? null : { kind: 'sync' }))}
            >
              <RefreshCw size={14} aria-hidden />
              <span>{t('calendar.sync.btn')}</span>
              {syncHasIssue && <Dot state={calSync.conflicts.length > 0 ? 'warn' : 'danger'} />}
            </button>
          </div>
          {phone
            ? <Segmented<PhoneView> label={t('calendar.view')} value={phoneView} onChange={setPhoneView} options={[{ value: 'three', label: t('calendar.v.three') }, { value: 'agenda', label: t('calendar.v.agenda') }]} />
            : <Segmented<DeskView> label={t('calendar.view')} value={deskView} onChange={setDeskView} options={[{ value: 'month', label: t('calendar.v.month') }, { value: 'week', label: t('calendar.v.week') }, { value: 'day', label: t('calendar.v.day') }]} />}
          {!phone && <Button variant={hasEvents ? 'primary' : 'secondary'} icon={CalendarPlus} onClick={newSlot}>{t('calendar.new')}</Button>}
        </div>
      </header>

      {calSync.conflicts.length > 0 && (
        <div className="calendar-sync-banner" role="status">
          <div className="row gap-2 min-w-0">
            <AlertTriangle size={14} className="calendar-ic-warn" aria-hidden />
            <span className="clamp-1">{t('calendar.sync.conflictBanner', { n: calSync.conflicts.length })}</span>
          </div>
          <Button size="sm" variant="secondary" onClick={() => setSide({ kind: 'sync' })}>
            {t('calendar.sync.conflictReview')}
          </Button>
        </div>
      )}

      {!hasEvents && view !== 'agenda' && (
        <div className="calendar-empty-bar" role="status" data-testid="cal-empty-bar">
          <span className="muted">{onlyPending ? t('calendar.empty.pendingNone') : t('calendar.empty.title')}</span>
          <Button size="sm" variant="ghost" icon={CalendarPlus} onClick={newSlot}>{t('calendar.new')}</Button>
        </div>
      )}

      <div className="calendar-main">
        <section className="calendar-view" aria-label={title}>{body}</section>
        {desktop && side && sideBody && (
          <aside className="panel calendar-side" aria-label={sideTitle}>
            <div className="panel-head"><h3 className="clamp-1 grow">{sideTitle}</h3><IconButton icon={X} label={t('common.close')} onClick={() => setSide(null)} /></div>
            <div className="panel-body">{sideBody}</div>
          </aside>
        )}
      </div>

      {phone && !side && <Button className="calendar-fab" variant="primary" size="lg" icon={CalendarPlus} onClick={newSlot}>{t('calendar.new')}</Button>}

      {!desktop && side && sideBody && <Overlay key={sideKey} open title={sideTitle} onClose={() => setSide(null)}>{sideBody}</Overlay>}
      <ContextMenu
        open={Boolean(evCtx)}
        anchor={evCtx?.anchor ?? null}
        title={evCtx?.item.title}
        items={evCtxItems}
        onClose={() => setEvCtx(null)}
      />
      <ConfirmDialog open={!!cancelTarget} danger title={t('calendar.cancel.title', { title: cancelTarget?.title ?? '' })}
        body={cancelTarget?.syncedTo ? t('calendar.cancel.bodySynced', { name: syncProviderName(cancelTarget.syncedTo, t) }) : t('calendar.cancel.body')}
        confirmLabel={t('calendar.cancel.confirm')} onClose={() => setCancelId(null)} onConfirm={() => cancelTarget && cancelItem(cancelTarget)} />
    </div>
    </SwipeBackLayer>
  )
}

/* ---------- phone: agenda list, grouped by day (Miller: never a flat long list) ---------- */
function Agenda({ days, items, conflicts, selectedId, onlyPending, onSelect, onContextEvent }: { days: Date[]; items: Item[]; conflicts: Map<string, Item[]>; selectedId: string | null; onlyPending: boolean; onSelect: (id: string) => void; onContextEvent?: (item: Item, anchor: ContextMenuAnchor) => void }) {
  const t = useT(); const lang = useLang()
  const evLP = useListLongPress<Item>((ev, info) => {
    onContextEvent?.(ev, { kind: 'point', x: info.x, y: info.y })
  })
  const groups = days.map((d) => ({ d, list: items.filter((i) => onDay(i, d)).sort((a, b) => Number(b.allDay) - Number(a.allDay) || +a.start - +b.start) })).filter((g) => g.list.length)
  if (!groups.length) return <EmptyState icon={CalendarX2} title={t('calendar.empty.title')} body={onlyPending ? t('calendar.empty.pendingNone') : t('calendar.empty.body')} />
  return (
    <div className="calendar-agenda">
      {groups.map(({ d, list }) => (
        <section key={+d} aria-label={dayLabel(d.toISOString(), lang)}>
          <h3 className="calendar-agenda-h">{dayLabel(d.toISOString(), lang)}</h3>
          <div className="list">
            {list.map((it) => (
              <button key={it.id} className={cx('list-row', 'calendar-arow', it.status === 'pending' && 'is-pending', it.by === 'agent' && 'is-agent', conflicts.has(it.id) && 'is-conflict', selectedId === it.id && 'is-sel')} onClick={() => onSelect(it.id)}
                onContextMenu={(e) => {
                  if (!onContextEvent) return
                  e.preventDefault(); e.stopPropagation()
                  onContextEvent(it, { kind: 'point', x: e.clientX, y: e.clientY })
                }}
                {...(onContextEvent ? evLP.bind(it) : {})}
                aria-label={t('calendar.ev.aria', { title: it.title, when: it.allDay ? t('calendar.allDay') : `${hm(it.start)}–${hm(it.end)}`, status: t(`calendar.status.${it.status}`) + (conflicts.has(it.id) ? ` · ${t('calendar.conflict')}` : '') })}>
                <span className="calendar-atime">{it.allDay ? t('calendar.allDay') : <>{hm(it.start)}<br /><span className="faint">{hm(it.end)}</span></>}</span>
                <span className="grow">
                  <span className="calendar-atitle clamp-1">{it.title}</span>
                  {(it.location || it.status === 'pending') && <span className="sub clamp-1">{it.status === 'pending' && <span className="calendar-pendword">{t('calendar.pendingTag')}{it.location ? ' · ' : ''}</span>}{it.location}</span>}
                </span>
                <EvTags it={it} conflict={conflicts.has(it.id)} />
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}
