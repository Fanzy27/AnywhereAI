/**
 * Widget components for the home workbench.
 * Each widget answers one question and links out — none embeds raw markdown or auto-navigates.
 */
import { useBreakpoint } from '../lib/router'
import { useCallback, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { Bookmark, CalendarX2, Check, Circle, ExternalLink, Loader2, MoreHorizontal, Plus, RotateCcw, Square, StopCircle, Trash2 } from 'lucide-react'
import { ChevronLeft, ChevronRight as ChevronRightIc, AiMark, FileText, CalendarDays } from '../ui/icons'
import type { PageProps } from '../App'
import { numSetting, type WidgetId } from '../lib/workbench'
import { WORKBENCH_PATH } from '../lib/workbenchDoc'
import { useStore } from '../lib/store'
import { docBackend, useDemoMode, useLiveMode } from '../lib/api'
import { syncProviderName } from '../lib/api/calendarSync'
import { docSync } from '../features/live/docSync'
import { errText } from '../features/live/errors'
import { openLiveSession, useLiveProjects } from '../features/live/useLive'
import { normalizeProjectDocPath } from '../lib/api/projects'
import { isTemplatePlaceholderText } from '../lib/templates'
import { CHIEF_SESSION, prefillDraft } from '../features/chat/prefill'
import { computeSilentSources, exportWeeklyDigest, useWeeklyDigest, type WeeklySilentSource } from '../lib/api/weeklyDigest'
import { openDailyDoc } from '../lib/dailyDoc'
import { useLang, useT } from '../lib/i18n'
import { TodoSessionChip, TodoLaunchPopover, TodoDetailSheet } from '../features/todo-launch'
import { buildTodoContextMenu } from '../features/todo-launch/todoContextMenu'
import { BODIES } from '../pages/docs/data'
import { parseFrontmatter } from '../pages/docs/validate'
import { documentFiles } from '../features/DocumentHub'
import { buildProjectTree, countSubtreeProjects, isClosedProjectStatus, isPausedProjectStatus, latestSubtreeUpdatedAt, orderFromBody, projectStatusRank } from '../lib/docTree'
import { relTime, clock, dayLabel } from '../lib/format'
import { ymd, NOW, currentTime } from '../lib/clock'
import type { CalEvent, Task, TodoItem } from '../data/types'
import { AutoGrowTextarea, Button, Check_, ConfirmDialog, ContextMenu, IconButton, Pill, Progress, SectionHeader, Skeleton, StatusLabel, cx, useListLongPress, useLongPress, type ContextMenuAnchor, type ContextMenuEntry } from '../ui'
import { SwipeActionRow } from '../ui/SwipeActionRow'
import { createImeGuard, isImeEvent } from '../ui/ime'
import { clampHomeLimit, computeLocalWeekBounds, formatCompactTodoDue, splitTodoDisplay } from '../pages/today/todayModel'

// ---- shared helpers --------------------------------------------------------

export interface WidgetProps {
  go: PageProps['go']
  settings?: Record<string, unknown>
  /** Hard display cap enforced by Home (desktop/phone). */
  maxItems?: number
  /** Selected date (`YYYY-MM-DD`) when driven by the Home 7-day strip. */
  selectedDate?: string
  /** Omit the widget's outer SectionHeader (used inside Home tabbed/segmented containers). */
  hideHeader?: boolean
  /** Enable built-in All / Due-this-week filter inside WidgetTodos. */
  showWeekFilter?: boolean
  /** Callback to jump selectedDate back to today. */
  onResetToday?: () => void
  /** Optional controlled filter for WidgetTodos (e.g. linked to right-rail summary). */
  weekFilter?: 'all' | 'week'
  onWeekFilterChange?: (next: 'all' | 'week') => void
  /** Compact card style for the Scheme B desktop right-rail schedule. */
  railVariant?: boolean
}

const pad2 = (n: number) => String(n).padStart(2, '0')

function WidgetShell({
  id, title, sub, action, children, className, hideHeader,
}: {
  id?: WidgetId
  title: string
  sub?: React.ReactNode
  action?: React.ReactNode
  children: React.ReactNode
  className?: string
  hideHeader?: boolean
}) {
  if (hideHeader) {
    return (
      <div className={cx('wb-widget-bare', className)} data-widget={id}>
        {children}
      </div>
    )
  }
  return (
    <section className={cx('wb-widget', className)} aria-labelledby={id ? `wh-${id}` : undefined} data-widget={id}>
      <SectionHeader title={title} sub={sub} action={action} />
      {children}
    </section>
  )
}

// ---- WidgetSchedule --------------------------------------------------------

export function WidgetSchedule({ go, settings, maxItems, selectedDate, hideHeader, onResetToday, railVariant }: WidgetProps) {
  const { events, putEvent, toast } = useStore()
  const t = useT(); const lang = useLang()
  const [contextMenu, setContextMenu] = useState<{ event: CalEvent; anchor: ContextMenuAnchor } | null>(null)
  const [cancelTargetId, setCancelTargetId] = useState<string | null>(null)
  const scheduleLP = useListLongPress<CalEvent>((ev, info) => {
    setCancelTargetId(null)
    setContextMenu({ event: ev, anchor: { kind: 'point', x: info.x, y: info.y } })
  })
  const today = ymd(0)
  const activeDay = selectedDate ?? today
  const days = numSetting('schedule', settings, 'days')
  const lastDay = selectedDate ?? ymd(days - 1)
  const nowIso = `${today}T${pad2(NOW.getHours())}:${pad2(NOW.getMinutes())}:00`

  const matchingEvs = useMemo(
    () =>
      events
        .filter((e) => {
          if (e.status === 'cancelled') return false
          const sDay = e.start.slice(0, 10)
          const eDay = (e.end || e.start).slice(0, 10)
          return sDay <= lastDay && eDay >= activeDay
        })
        .sort((a, b) => (selectedDate || days === 1)
          ? (a.allDay ? -1 : b.allDay ? 1 : a.start.localeCompare(b.start))
          : a.start.slice(0, 10).localeCompare(b.start.slice(0, 10)) || (a.allDay ? -1 : b.allDay ? 1 : a.start.localeCompare(b.start))),
    [events, activeDay, lastDay, days, selectedDate],
  )
  const cancelTarget = cancelTargetId ? events.find((event) => event.id === cancelTargetId && event.status !== 'cancelled') : undefined
  const openContextMenu = useCallback((event: MouseEvent, ev: CalEvent) => {
    event.preventDefault()
    event.stopPropagation()
    setCancelTargetId(null)
    setContextMenu({ event: ev, anchor: { kind: 'point', x: event.clientX, y: event.clientY } })
  }, [])

  const scheduleMenuItems = useMemo<ContextMenuEntry[]>(() => {
    if (!contextMenu) return []
    const ev = contextMenu.event
    const out: ContextMenuEntry[] = [
      {
        id: 'open',
        label: t('calendar.act.open'),
        icon: <ExternalLink size={14} aria-hidden />,
        onSelect: () => go('calendar', ev.id),
      },
    ]
    if (ev.status === 'pending') {
      out.push({
        id: 'confirm',
        label: t('calendar.act.confirm'),
        icon: <Check size={14} aria-hidden />,
        onSelect: () => {
          const prev = ev
          const undo = putEvent({ ...ev, status: 'confirmed' })
          toast(t('calendar.toast.confirmed', { title: ev.title }), { tone: 'ok', undo: () => { if (undo) undo(); else putEvent(prev) } })
        },
      })
    }
    out.push({ kind: 'separator' })
    out.push({
      id: 'cancel',
      label: t('calendar.act.cancel'),
      icon: <CalendarX2 size={14} aria-hidden />,
      danger: true,
      onSelect: () => setCancelTargetId(ev.id),
    })
    return out
  }, [contextMenu, go, putEvent, t, toast])

  const allDay = matchingEvs.filter((e) => e.allDay)
  const allTimed = matchingEvs.filter((e) => !e.allDay)
  const timedCap = maxItems !== undefined ? maxItems : (days === 1 ? 5 : 5 * days)
  const timed = allTimed.slice(0, timedCap)
  const remainingTimed = Math.max(0, allTimed.length - timed.length)
  const showingOtherDay = Boolean(selectedDate && selectedDate !== today)

  const headerAction = (
    <div className="wb-head-actions">
      {showingOtherDay && onResetToday && (
        <button type="button" className="wb-link" onClick={onResetToday}>
          {t('home.focus.backToday')}
        </button>
      )}
      <button className="wb-link" onClick={() => go('calendar')} aria-label={t('home.widget.schedule')}>
        {t('home.schedule.openCal')} <ChevronRightIc size={14} aria-hidden />
      </button>
    </div>
  )

  if (!matchingEvs.length) return (
    <WidgetShell id="schedule" title={t('home.widget.schedule')} action={headerAction} hideHeader={hideHeader}>
      {railVariant ? (
        <div className="wb-rail-empty">
          <p className="wb-rail-empty-title">{t('home.schedule.emptyDay')}</p>
          <p className="wb-rail-empty-hint">{t('home.schedule.emptyHint')}</p>
        </div>
      ) : (
        <p className="faint wb-empty">{t('home.schedule.emptyDay')}</p>
      )}
    </WidgetShell>
  )

  return (
    <>
    <WidgetShell
      id="schedule"
      title={t('home.widget.schedule')}
      action={headerAction}
      hideHeader={hideHeader}
    >
      {allDay.length > 0 && (
        <div className="wb-sch-allday">
          {allDay.slice(0, 3).map((e) => (
            <button
              key={e.id}
              type="button"
              className="wb-sch-allday-ev"
              onClick={() => go('calendar', e.id)}
              onContextMenu={(event) => openContextMenu(event, e)}
              {...scheduleLP.bind(e)}
            >
              {!selectedDate && e.start.slice(0, 10) !== today && `${dayLabel(e.start, lang)} · `}{e.title}
            </button>
          ))}
        </div>
      )}
      {timed.length > 0 && (
        <ol className={cx('wb-sch-list', railVariant && 'is-rail')} aria-label={t('today.tl.label')}>
          {timed.map((e) => {
            const ongoing = e.start <= nowIso && e.end > nowIso
            if (railVariant) {
              return (
                <li key={e.id}>
                  <button
                    type="button"
                    className={cx('wb-sch-card', ongoing && 'is-ongoing', e.by === 'agent' && 'is-agent', e.status === 'pending' && 'is-pending')}
                    onClick={() => go('calendar', e.id)}
                    onContextMenu={(event) => openContextMenu(event, e)}
                    {...scheduleLP.bind(e)}
                  >
                    <span className="wb-sch-rail-track" aria-hidden>
                      <span className="wb-sch-rail-dot" />
                    </span>
                    <span className="wb-sch-rail-body">
                      <span className="wb-sch-card-meta">
                        <span className="wb-sch-card-time">{clock(e.start)} – {clock(e.end)}</span>
                        {ongoing ? (
                          <span className="wb-sch-card-flag is-on">{t('today.tl.ongoing')}</span>
                        ) : e.status === 'pending' ? (
                          <span className="wb-sch-card-flag is-warn">{t('today.tl.pending')}</span>
                        ) : e.location ? (
                          <span className="wb-sch-card-loc clamp-1">{e.location}</span>
                        ) : null}
                      </span>
                      <span className="wb-sch-card-title">
                        <span className="wb-sch-name">{e.title}</span>
                        {e.by === 'agent' && <AiMark size={12} className="wb-agent-ic" aria-label={t('today.tl.byAgent')} />}
                      </span>
                    </span>
                  </button>
                </li>
              )
            }
            return (
              <li key={e.id}>
                <button className="wb-sch-row" onClick={() => go('calendar', e.id)} onContextMenu={(event) => openContextMenu(event, e)} {...scheduleLP.bind(e)}>
                  <span className="wb-sch-time">{clock(e.start)}</span>
                  <span className={cx('wb-sch-dot', ongoing && 'wb-sch-dot-on')} aria-hidden />
                  <span className="wb-sch-title">
                    {!selectedDate && e.start.slice(0, 10) !== today && <span className="wb-sch-day">{dayLabel(e.start, lang)}</span>}
                    <span className="wb-sch-name">{e.title}</span>
                    {ongoing && <span className="wb-badge-on">{t('today.tl.ongoing')}</span>}
                    {e.status === 'pending' && <span className="wb-badge-warn">{t('today.tl.pending')}</span>}
                    {e.by === 'agent' && <AiMark size={12} className="wb-agent-ic" aria-label={t('today.tl.byAgent')} />}
                  </span>
                </button>
              </li>
            )
          })}
        </ol>
      )}
      {remainingTimed > 0 && (
        <button type="button" className="wb-todo-more" onClick={() => go('calendar')}>
          {t('home.schedule.more', { n: remainingTimed })} <ChevronRightIc size={14} aria-hidden />
        </button>
      )}
    </WidgetShell>
    <ContextMenu
      open={Boolean(contextMenu)}
      anchor={contextMenu?.anchor ?? null}
      title={contextMenu?.event.title}
      items={scheduleMenuItems}
      onClose={() => setContextMenu(null)}
    />
    <ConfirmDialog
      open={Boolean(cancelTarget)}
      danger
      title={t('calendar.cancel.title', { title: cancelTarget?.title ?? '' })}
      body={cancelTarget?.syncedTo
        ? t('calendar.cancel.bodySynced', { name: syncProviderName(cancelTarget.syncedTo, t) })
        : t('calendar.cancel.body')}
      confirmLabel={t('calendar.cancel.confirm')}
      onClose={() => setCancelTargetId(null)}
      onConfirm={() => {
        const target = cancelTarget
        if (!target) return
        putEvent({ ...target, status: 'cancelled' })
        toast(t('calendar.toast.cancelled', { title: target.title }), { undo: () => putEvent(target) })
        setCancelTargetId(null)
      }}
    />
    </>
  )
}

// ---- WidgetTodos -----------------------------------------------------------

export function WidgetTodos({ go, settings, maxItems, showWeekFilter, hideHeader, weekFilter, onWeekFilterChange }: WidgetProps) {
  const { todos, toggleTodo, addTodo, updateTodo, deleteTodo, toast } = useStore()
  const t = useT()
  const phone = useBreakpoint() === 'phone'
  const today = ymd(0)
  const weekEnd = ymd(7)
  const configuredLimit = numSetting('todos', settings, 'limit')
  const limit = maxItems !== undefined ? clampHomeLimit(configuredLimit, maxItems) : configuredLimit
  // single call site for the ▶ Start affordance: chip -> controlled launch dialog
  // keep ids, not objects: after the detail sheet saves, the launch dialog must see the re-parsed todo (new notes/agent)
  const [launchingId, setLaunching] = useState<string | null>(null)
  const [detailId, setDetail] = useState<string | null>(null)
  const [todoCtx, setTodoCtx] = useState<{ todo: TodoItem; anchor: ContextMenuAnchor } | null>(null)
  const [innerFilter, setInnerFilter] = useState<'all' | 'week'>('all')
  const filter = weekFilter ?? innerFilter
  const setFilter = (next: 'all' | 'week') => {
    if (onWeekFilterChange) onWeekFilterChange(next)
    else setInnerFilter(next)
  }
  const launching = launchingId ? todos.find((x) => x.id === launchingId) ?? null : null
  const detail = detailId ? todos.find((x) => x.id === detailId) ?? null : null
  const [draft, setDraft] = useState('')
  const draftImeRef = useRef(createImeGuard())

  const allOpen = useMemo(() => {
    const prio = { high: 0, medium: 1, low: 2 } as const
    return todos
      .filter((x) => !x.done)
      .sort((a, b) => {
        // Dated/open work first (overdue earliest), unscheduled work after it; priority breaks ties.
        const ad = a.due ?? '9999-99-99', bd = b.due ?? '9999-99-99'
        if (ad !== bd) return ad < bd ? -1 : 1
        return prio[a.priority ?? 'low'] - prio[b.priority ?? 'low']
      })
  }, [todos, today])

  const filteredOpen = useMemo(
    () => (showWeekFilter && filter === 'week' ? allOpen.filter((x) => Boolean(x.due && x.due <= weekEnd)) : allOpen),
    [allOpen, filter, showWeekFilter, weekEnd],
  )

  const visible = useMemo(() => filteredOpen.slice(0, limit), [filteredOpen, limit])
  const remaining = Math.max(0, filteredOpen.length - visible.length)

  const submitQuickTodo = () => {
    const text = draft.trim()
    if (!text) return
    addTodo({ text, due: today, by: 'human' })
    setDraft('')
    toast(t('home.todos.added'), { tone: 'ok' })
  }

  const filterPill = showWeekFilter ? (
    <div className="wb-filter-pills" role="tablist" aria-label={t('home.widget.todos')}>
      <button
        type="button"
        role="tab"
        aria-selected={filter === 'all'}
        className={cx('wb-filter-pill', filter === 'all' && 'active')}
        onClick={() => setFilter('all')}
      >
        {t('home.todos.filter.all')}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={filter === 'week'}
        className={cx('wb-filter-pill', filter === 'week' && 'active')}
        onClick={() => setFilter('week')}
      >
        {t(phone ? 'home.todos.filter.weekShort' : 'home.todos.filter.week')}
      </button>
    </div>
  ) : null

  return (
    <WidgetShell
      id="todos"
      title={t('home.widget.todos')}
      sub={!phone ? <span className="wb-sec-count">{allOpen.length}</span> : undefined}
      hideHeader={hideHeader}
      action={
        <div className="wb-head-actions">
          {filterPill}
          <button className="wb-link" onClick={() => go('docs', 'inbox/tasks')} aria-label={t('home.todos.openDoc')}>
            {!phone && <span>{t('home.todos.openDocShort')}</span>}
            <ChevronRightIc size={14} aria-hidden />
          </button>
        </div>
      }
    >
      <form className="wb-todo-add" onSubmit={(e) => { e.preventDefault(); submitQuickTodo() }}>
        {!phone && <Plus size={14} className="wb-todo-add-ic" aria-hidden />}
        <input
          className="wb-todo-add-in"
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onCompositionStart={(e) => draftImeRef.current.onCompositionStart(e.target)}
          onCompositionEnd={() => draftImeRef.current.onCompositionEnd()}
          onBlur={() => draftImeRef.current.reset()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (draftImeRef.current.shouldIgnore(e) || isImeEvent(e))) {
              e.preventDefault()
            }
          }}
          placeholder={t('home.todos.addPh')}
          aria-label={t('home.todos.addPh')}
        />
        {draft.trim() ? (
          <Button variant="primary" size="sm" type="submit">{t('home.todos.addBtn')}</Button>
        ) : (!phone && (
          <kbd className="wb-todo-add-kbd" aria-hidden>Enter</kbd>
        ))}
      </form>
      {visible.length === 0 ? (
        <p className="faint wb-empty">{t(showWeekFilter && filter === 'week' ? 'home.todos.emptyWeek' : 'home.todos.empty')}</p>
      ) : (
        <ul className="wb-todo-list">
          {visible.map((todo) => (
            <TodoRow
              key={todo.id}
              todo={todo}
              phone={phone}
              toggle={() => toggleTodo(todo.id)}
              onDelete={() => deleteTodo(todo.id)}
              onStart={() => setLaunching(todo.id)}
              onOpen={() => setDetail(todo.id)}
              onOpenSession={(id) => go('chat', id)}
              onOpenMenu={(anchor) => setTodoCtx({ todo, anchor })}
              t={t}
              today={today}
            />
          ))}
        </ul>
      )}
      {remaining > 0 && (
        <button type="button" className="wb-todo-more" onClick={() => go('docs', 'inbox/tasks')}>
          {t('home.todos.more', { n: remaining })} <ChevronRightIc size={14} aria-hidden />
        </button>
      )}
      <ContextMenu
        open={Boolean(todoCtx)}
        anchor={todoCtx?.anchor ?? null}
        title={todoCtx?.todo.text}
        testId="ctx-menu-todo"
        ariaLabel={todoCtx?.todo.text}
        items={todoCtx ? buildTodoContextMenu(todoCtx.todo, {
          t,
          onToggle: (item) => toggleTodo(item.id),
          onEditDetail: (item) => setDetail(item.id),
          onLaunch: (item) => setLaunching(item.id),
          onOpenSession: (sid) => go('chat', sid),
          onSetDue: (item, due) => {
            updateTodo(item.id, { due })
            toast(t(due ? 'todo.toast.dueUpdated' : 'todo.toast.dueCleared'), { tone: 'ok' })
          },
          onOpenDoc: (path) => go('docs', path),
          onDelete: (item) => deleteTodo(item.id),
          onToast: toast,
        }) : []}
        onClose={() => setTodoCtx(null)}
      />
      {launching && (
        <TodoLaunchPopover todo={launching} open onClose={() => setLaunching(null)} onLaunched={(r) => go('chat', r.sessionId)} />
      )}
      {detail && (
        <TodoDetailSheet todo={detail} open onClose={() => setDetail(null)} onStart={() => setLaunching(detail.id)} onOpenDoc={(path) => { setDetail(null); go('docs', path) }} />
      )}
    </WidgetShell>
  )
}

function TodoRow({ todo, phone, toggle, onDelete, onStart, onOpen, onOpenSession, onOpenMenu, t, today }: {
  todo: TodoItem
  phone: boolean
  toggle: () => void
  onDelete: () => void
  onStart: () => void
  onOpen: () => void
  onOpenSession: (id: string) => void
  onOpenMenu: (anchor: ContextMenuAnchor) => void
  t: ReturnType<typeof useT>
  today: string
}) {
  const lang = useLang()
  const lp = useLongPress((info) => onOpenMenu({ kind: 'point', x: info.x, y: info.y }))
  const handleCtx = (e: MouseEvent<HTMLLIElement>) => {
    e.preventDefault()
    e.stopPropagation()
    onOpenMenu({ kind: 'point', x: e.clientX, y: e.clientY })
  }
  const openFromButton = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation()
    const r = e.currentTarget.getBoundingClientRect()
    onOpenMenu({ kind: 'rect', rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } })
  }
  const overdue = !!todo.due && todo.due < today
  const due = todo.due ? new Date(todo.due + 'T00:00:00') : undefined
  const dateText = due ? due.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', {
    ...(due.getFullYear() !== Number(today.slice(0, 4)) ? { year: 'numeric' as const } : {}),
    month: lang === 'zh' ? 'long' : 'short', day: 'numeric',
  }) : undefined
  const daysLate = todo.due && overdue ? Math.round((Date.parse(today) - Date.parse(todo.due)) / 86_400_000) : 0
  const dueLabel = !todo.due
    ? t('today.tl.noDue')
    : overdue
      ? t('today.tl.dueOverdue', { date: dateText ?? todo.due, n: daysLate })
      : todo.due === today
        ? t('today.tl.dueToday')
        : t('today.tl.due', { date: dateText ?? todo.due })
  const hasDetail = Boolean(todo.notes || todo.acceptance?.length || todo.links?.length || todo.detailDoc)

  if (phone) {
    return (
      <li
        className="wb-todo-row-wrap"
        data-todo-id={todo.id}
        onContextMenu={handleCtx}
        {...lp}
      >
        <SwipeActionRow
          enabled
          actions={[
            {
              id: 'toggle',
              label: t(todo.done ? 'swipe.reopen' : 'swipe.done'),
              icon: <Check size={15} aria-hidden />,
              tone: 'ok',
              onSelect: toggle,
            },
            {
              id: 'delete',
              label: t('swipe.delete'),
              icon: <Trash2 size={15} aria-hidden />,
              tone: 'danger',
              onSelect: onDelete,
            },
          ]}
        >
          <div className="wb-todo-row">
            <Check_ checked={todo.done} onChange={toggle} label={t('today.tl.check', { text: todo.text })} />
            <span className="wb-todo-text">
              <button type="button" className="wb-todo-open" onClick={onOpen} aria-label={t('todoDetail.open', { text: todo.text })}>{todo.text}</button>
              {hasDetail && <FileText size={12} className="wb-todo-detail-ic" aria-hidden />}
              {todo.by === 'agent' && <AiMark size={12} className="wb-agent-ic" aria-label={t('today.tl.byAgent')} />}
            </span>
            <span className={cx('wb-todo-due', overdue && 'is-overdue')} title={todo.due ?? undefined}>
              <CalendarDays size={12} aria-hidden />
              {dueLabel}
            </span>
            <TodoSessionChip todo={todo} onStart={onStart} onOpenSession={onOpenSession} />
          </div>
        </SwipeActionRow>
      </li>
    )
  }

  const { title, subtitle } = splitTodoDisplay(todo.text)
  const compactDue = todo.due
    ? formatCompactTodoDue(todo.due, today, lang, {
        todayText: t('today.tl.dueShortToday'),
        overdueText: (n) => t('today.tl.dueShortOverdue', { n }),
      })
    : null

  return (
    <li
      className="wb-todo-row is-desk"
      data-todo-id={todo.id}
      onContextMenu={handleCtx}
    >
      <Check_ checked={todo.done} onChange={toggle} label={t('today.tl.check', { text: todo.text })} />
      <div className="wb-todo-main">
        <button
          type="button"
          className={cx('wb-todo-open', subtitle ? 'clamp-1' : 'clamp-2')}
          onClick={onOpen}
          aria-label={t('todoDetail.open', { text: todo.text })}
        >
          {title}
        </button>
        {subtitle && (
          <button
            type="button"
            className="wb-todo-sub clamp-1"
            onClick={onOpen}
            tabIndex={-1}
            aria-hidden="true"
          >
            {subtitle}
          </button>
        )}
      </div>
      <div className="wb-todo-right">
        <TodoSessionChip todo={todo} onStart={onStart} onOpenSession={onOpenSession} />
        {(hasDetail || todo.by === 'agent') && (
          <span className="wb-todo-icons">
            {hasDetail && <FileText size={13} className="wb-todo-detail-ic" aria-hidden />}
            {todo.by === 'agent' && <AiMark size={13} className="wb-agent-ic" aria-label={t('today.tl.byAgent')} />}
          </span>
        )}
        {compactDue && (
          <span
            className={cx('wb-todo-due', `is-${compactDue.tone}`, overdue && 'is-overdue')}
            title={dueLabel}
          >
            {compactDue.label}
          </span>
        )}
        <button
          type="button"
          className="wb-todo-more-btn"
          data-testid={`todo-more-${todo.id}`}
          aria-label={`${todo.text} · ${t('common.more')}`}
          title={t('common.more')}
          onClick={openFromButton}
        >
          <MoreHorizontal size={14} aria-hidden />
        </button>
      </div>
    </li>
  )
}

// ---- WidgetInbox -----------------------------------------------------------

export function WidgetInbox({ go }: { go: PageProps['go'] }) {
  const { inbox } = useStore()
  const t = useT()
  const blocking = inbox.filter((i) => i.urgency === 'blocking')
  const pending  = inbox.filter((i) => i.urgency === 'pending')

  if (!inbox.length) return (
    <WidgetShell id="inbox" title={t('home.widget.inbox')}>
      <p className="faint wb-empty">{t('home.inbox.empty')}</p>
    </WidgetShell>
  )

  return (
    <WidgetShell
      id="inbox"
      title={t('home.widget.inbox')}
      action={
        <Button variant="ghost" size="sm" onClick={() => go('inbox')}>
          {t('home.inbox.review')} <ChevronRightIc size={14} aria-hidden />
        </Button>
      }
    >
      <div className="wb-inbox-counts">
        {blocking.length > 0 && (
          <Pill tone="warn">{t('home.inbox.blocking', { n: blocking.length })}</Pill>
        )}
        {pending.length > 0 && (
          <Pill>{t('home.inbox.pending', { n: pending.length })}</Pill>
        )}
      </div>
      {[...blocking, ...pending].slice(0, 2).map((item) => (
        <button key={item.id} className="wb-inbox-row" onClick={() => go('inbox', item.id)}>
          <span className="wb-inbox-title">{item.title}</span>
          <span className="wb-inbox-why">{item.why}</span>
        </button>
      ))}
    </WidgetShell>
  )
}

// ---- WidgetAgents ----------------------------------------------------------

export function WidgetAgents({ go }: { go: PageProps['go'] }) {
  const store = useStore() as ReturnType<typeof useStore> & {
    stoppingAgentIds?: ReadonlySet<string>
    stoppingAll?: boolean
  }
  const { agents, stopAgent, stoppingAgentIds, stoppingAll } = store
  const t = useT()
  const phone = useBreakpoint() === 'phone'
  const active = agents.filter((a) => a.state === 'working' || a.state === 'waiting_user').slice(0, 3)

  if (!active.length) return (
    <WidgetShell id="agents" title={t('home.widget.agents')}>
      <p className="faint wb-empty">{t('home.agents.empty')}</p>
    </WidgetShell>
  )

  return (
    <WidgetShell
      id="agents"
      title={t('home.widget.agents')}
      action={phone ? undefined : (
        <button className="wb-link" onClick={() => go('console')} aria-label={t('home.agents.console')}>
          {t('home.agents.console')} <ChevronRightIc size={14} aria-hidden />
        </button>
      )}
    >
      <ul className="wb-agent-list">
        {active.map((agent) => {
          const stopping = Boolean(stoppingAll || stoppingAgentIds?.has(agent.id))
          return (
            <li key={agent.id} className="wb-agent-row">
              <StatusLabel state={agent.state} kind="agent" />
              <span className="wb-agent-name">{agent.name}</span>
              {agent.doing && <span className="wb-agent-doing faint">{agent.doing}</span>}
              <IconButton
                type="button"
                icon={StopCircle}
                label={t('home.agents.stop')}
                size={15}
                disabled={stopping}
                aria-busy={stopping || undefined}
                onClick={() => stopAgent(agent.id)}
              />
            </li>
          )
        })}
      </ul>
    </WidgetShell>
  )
}

// ---- WidgetProjects --------------------------------------------------------

export function WidgetProjects({ go, settings, maxItems, hideHeader }: WidgetProps) {
  const { docs, todos, documentBodies, lang, sessions } = useStore()
  const live = useLiveMode()
  const demo = useDemoMode()
  const liveProjects = useLiveProjects({ status: 'active', includeStats: true })
  const t = useT()

  const configuredLimit = numSetting('projects', settings, 'limit')
  const limit = maxItems !== undefined ? clampHomeLimit(configuredLimit, maxItems) : configuredLimit
  const files = useMemo(() => documentFiles(docs), [docs])

  const allLiveSorted = useMemo(() => {
    if (!live) return []
    return liveProjects.data
      .filter((p) => p.status !== 'archived')
      .slice()
      .sort((a, b) => {
        const wa = a.stats?.pendingApprovals ?? 0
        const wb = b.stats?.pendingApprovals ?? 0
        if ((wa > 0) !== (wb > 0)) return wa > 0 ? -1 : 1
        if (a.hasBot !== b.hasBot) return a.hasBot ? -1 : 1
        return b.updatedAt - a.updatedAt || a.name.localeCompare(b.name)
      })
  }, [live, liveProjects.data])

  const liveRows = useMemo(() => {
    return allLiveSorted
      .slice(0, limit)
      .map((p) => {
        const childSessions = sessions
          .filter((s) => s.projectId === p.id && s.state !== 'archived' && s.id !== p.botSessionId)
          .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
        return {
          project: p,
          pending: p.stats?.pendingApprovals ?? 0,
          latestSession: childSessions[0],
        }
      })
  }, [allLiveSorted, limit, sessions])

  const boundDocPaths = useMemo(
    () => new Set(allLiveSorted.map((p) => (p.docPath ? normalizeProjectDocPath(p.docPath) : '')).filter(Boolean)),
    [allLiveSorted],
  )

  const allDocRoots = useMemo(() => {
    const enriched = files.map((n) => {
      const body = documentBodies[n.path] ?? (demo ? BODIES[lang]?.[n.path] : undefined) ?? ''
      const fm = parseFrontmatter(body)
      const status = fm && 'fields' in fm ? fm.fields.status : undefined
      return { ...n, status, order: n.order ?? orderFromBody(body) }
    })
    const roots = buildProjectTree(enriched)
      .filter((entry) => !isClosedProjectStatus(entry.doc.status) && !boundDocPaths.has(normalizeProjectDocPath(entry.doc.path)))
    // Sort: active > paused > other, then explicit order, then latest activity across the whole project subtree.
    roots.sort((a, b) => {
      const sr = projectStatusRank(a.doc.status) - projectStatusRank(b.doc.status)
      if (sr !== 0) return sr
      const ao = a.doc.order, bo = b.doc.order
      if ((ao === undefined) !== (bo === undefined)) return ao === undefined ? 1 : -1
      if (ao !== undefined && bo !== undefined && ao !== bo) return ao - bo
      const au = latestSubtreeUpdatedAt(a, (d) => d.updatedAt)
      const bu = latestSubtreeUpdatedAt(b, (d) => d.updatedAt)
      return bu.localeCompare(au) || a.doc.path.localeCompare(b.doc.path)
    })
    return roots
  }, [files, documentBodies, lang, demo, boundDocPaths])

  const docRows = useMemo(() => {
    const remainingLimit = Math.max(0, limit - liveRows.length)
    if (remainingLimit === 0) return []
    return allDocRoots.slice(0, remainingLimit).map((entry) => {
      const rootPath = entry.doc.path
      const subCount = countSubtreeProjects(entry, { activeOnly: true })
      const openTodos = todos.filter((x) => !x.done && (
        x.projectPath === rootPath
        || x.projectAncestors?.includes(rootPath)
        || (!x.projectPath && x.project === entry.doc.title)
      )).length
      return { node: entry.doc, status: entry.doc.status, subCount, openTodos }
    })
  }, [allDocRoots, todos, limit, liveRows.length])

  const remainingProjects = Math.max(0, allLiveSorted.length + allDocRoots.length - (liveRows.length + docRows.length))

  const nextAction = useCallback(
    (path: string): string => {
      const body = documentBodies[path] ?? (demo ? BODIES[lang]?.[path] : undefined) ?? ''
      const m = body.match(/(?:next_action:\s*["']?([^\n"']+)|## (?:下一步|Next action|Next steps)\s*\n+([^\n]+))/i)
      const text = ((m?.[1] ?? m?.[2]) || '').replace(/<!--.*?-->/g, '').replace(/^(?:>\s*|[-*]\s*|\d+[.)、]\s*)+/, '').replace(/[*_`]|\[\[|\]\]/g, '').trim()
      return isTemplatePlaceholderText(text) ? '' : text
    },
    [documentBodies, lang, demo],
  )

  if (!liveRows.length && !docRows.length) return (
    <WidgetShell id="projects" title={t('home.widget.projects')} hideHeader={hideHeader}>
      <p className="faint wb-empty">{t('home.projects.empty')}</p>
    </WidgetShell>
  )

  return (
    <WidgetShell
      id="projects"
      title={t('home.widget.projects')}
      hideHeader={hideHeader}
      action={
        <button className="wb-link" onClick={() => go(liveRows.length > 0 ? 'chat' : 'docs', liveRows.length > 0 ? undefined : '@projects')} aria-label={t('docs.hub.projects')}>
          <ChevronRightIc size={16} aria-hidden />
        </button>
      }
    >
      <ul className="wb-proj-list">
        {liveRows.map(({ project: p, pending, latestSession }) => {
          const offline = p.deviceOnline === false
          const summaryTip = p.statusSummary.trim() || undefined
          const targetChatParam = p.hasBot
            ? (p.botSessionId || `project:${p.id}`)
            : (latestSession?.id ?? `project:${p.id}`)
          return (
            <li key={p.id} className="wb-proj-item">
              <button
                type="button"
                className="wb-proj-row wb-proj-row-main"
                title={summaryTip}
                onClick={() => (p.docPath ? go('docs', p.docPath) : go('chat', targetChatParam))}
              >
                <span className="wb-proj-head">
                  <span className="wb-proj-title-wrap">
                    <span className="wb-proj-title">{p.name}</span>
                    {offline && (
                      <span className="wb-proj-off">
                        <span className="wb-proj-off-dot" aria-hidden />
                        {t('projects.today.offline')}
                      </span>
                    )}
                    {pending > 0 && (
                      <span className="wb-proj-wait">{t('projects.today.pendingBadge', { n: pending })}</span>
                    )}
                  </span>
                </span>
              </button>
              <Button
                size="sm"
                variant="ghost"
                className="wb-proj-act"
                onClick={() => go('chat', targetChatParam)}
              >
                {t(p.hasBot ? 'projects.today.askKeeper' : 'projects.today.viewSession')}
              </Button>
            </li>
          )
        })}
        {docRows.map(({ node, status, subCount, openTodos }) => {
          const next = nextAction(node.path)
          const metaParts: string[] = []
          if (isPausedProjectStatus(status)) metaParts.push(t('home.projects.paused'))
          if (subCount > 0) metaParts.push(t('home.projects.subCount', { n: subCount }))
          if (openTodos > 0) metaParts.push(t('home.projects.todoCount', { n: openTodos }))
          return (
            <li key={node.path}>
              <button
                className="wb-proj-row"
                title={next || undefined}
                onClick={() => go('docs', node.path)}
              >
                <span className="wb-proj-head">
                  <span className="wb-proj-title">{node.title}</span>
                  {metaParts.length > 0 && <span className="wb-proj-meta faint">{metaParts.join(' · ')}</span>}
                </span>
              </button>
            </li>
          )
        })}
      </ul>
      {remainingProjects > 0 && (
        <button type="button" className="wb-todo-more" onClick={() => go(liveRows.length > 0 ? 'chat' : 'docs', liveRows.length > 0 ? undefined : '@projects')}>
          {t('home.projects.more', { n: remainingProjects })} <ChevronRightIc size={14} aria-hidden />
        </button>
      )}
    </WidgetShell>
  )
}

// ---- WidgetRecentDocs ------------------------------------------------------

export function WidgetRecentDocs({ go, settings, maxItems, hideHeader }: WidgetProps) {
  const { docs } = useStore()
  const t = useT(); const lang = useLang()

  const configuredLimit = numSetting('recent_docs', settings, 'limit')
  const limit = maxItems !== undefined ? clampHomeLimit(configuredLimit, maxItems) : configuredLimit
  const files = useMemo(() => documentFiles(docs), [docs])
  const titleByPath = useMemo(() => new Map(files.map((n) => [n.path, n.title])), [files])
  const allRecent = useMemo(
    () =>
      [...files]
        // keep home layout, memory atlas, system config docs and AGENTS.md rule guides out of "recent"
        .filter((n) => n.updatedAt && n.path !== WORKBENCH_PATH && n.path !== 'memory' && n.zone !== 'system' && !n.path.startsWith('system/') && n.path !== 'AGENTS.md' && !n.path.endsWith('/AGENTS.md'))
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')),
    [files],
  )
  const recent = useMemo(() => allRecent.slice(0, limit), [allRecent, limit])
  const remainingDocs = Math.max(0, allRecent.length - recent.length)

  const parentHint = (path: string): string | undefined => {
    const slash = path.lastIndexOf('/')
    if (slash <= 0) return undefined
    const parent = path.slice(0, slash)
    return titleByPath.get(parent) ?? parent.split('/').pop()
  }

  if (!recent.length) return (
    <WidgetShell id="recent_docs" title={t('home.widget.recent_docs')} hideHeader={hideHeader}>
      <p className="faint wb-empty">{t('home.docs.empty')}</p>
    </WidgetShell>
  )

  return (
    <WidgetShell
      id="recent_docs"
      title={t('home.widget.recent_docs')}
      hideHeader={hideHeader}
      action={
        <button className="wb-link" onClick={() => go('docs')} aria-label={t('docs.hub.browse')}>
          <ChevronRightIc size={16} aria-hidden />
        </button>
      }
    >
      <ul className="wb-doc-list">
        {recent.map((node) => {
          const parent = parentHint(node.path)
          return (
            <li key={node.path}>
              <button className="wb-doc-row" onClick={() => go('docs', node.path)}>
                <FileText size={15} className="wb-doc-ic" aria-hidden />
                <span className="wb-doc-title">
                  {node.title}
                  {parent && !node.title.includes(parent) && <span className="wb-doc-ctx faint"> · {parent}</span>}
                </span>
                {node.by === 'agent' && <AiMark size={11} className="wb-agent-ic" aria-label={t('today.tl.byAgent')} />}
                {node.updatedAt && (
                  <span className="wb-doc-ago faint">{relTime(node.updatedAt, lang)}</span>
                )}
              </button>
            </li>
          )
        })}
      </ul>
      {remainingDocs > 0 && (
        <button type="button" className="wb-todo-more" onClick={() => go('docs')}>
          {t('home.docs.more', { n: remainingDocs })} <ChevronRightIc size={14} aria-hidden />
        </button>
      )}
    </WidgetShell>
  )
}

// ---- WidgetCapture ---------------------------------------------------------

export function WidgetCapture({ go, hideHeader }: WidgetProps) {
  const { addCapture, settled } = useStore()
  const t = useT()
  const [text, setText] = useState('')
  const ref = useRef<HTMLTextAreaElement>(null)
  const imeRef = useRef(createImeGuard())

  const submit = () => {
    const v = text.trim()
    if (!v) return
    addCapture(v)
    setText('')
    ref.current?.focus()
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !imeRef.current.shouldIgnore(e) && !isImeEvent(e)) {
      e.preventDefault()
      submit()
    }
  }

  const recent = useMemo(
    () =>
      settled
        .filter((s) => s.kind === 'capture')
        .slice(0, 2),
    [settled],
  )

  return (
    <WidgetShell id="capture" title={t('home.widget.capture')} hideHeader={hideHeader}>
      <div className="wb-capture-box">
        <AutoGrowTextarea
          ref={ref}
          className="wb-capture-input"
          minRows={1}
          placeholder={t('home.capture.ph')}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onCompositionStart={(e) => imeRef.current.onCompositionStart(e.target)}
          onCompositionEnd={() => imeRef.current.onCompositionEnd()}
          onBlur={() => imeRef.current.reset()}
          onKeyDown={onKey}
          aria-label={t('home.widget.capture')}
        />
        <Button variant="primary" size="sm" onClick={submit} disabled={!text.trim()}>
          {t('home.capture.send')}
        </Button>
      </div>
      {recent.length > 0 && (
        <ul className="wb-capture-recent">
          {recent.map((s) => (
            <li key={s.id} className="wb-capture-recent-row">
              <button type="button" className="wb-capture-recent-btn faint" onClick={() => go('docs', s.docPath)}>
                <span className="clamp-1">{s.text}</span>
                <span className="wb-capture-dest">{s.docTitle}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </WidgetShell>
  )
}

// ---- WidgetCalendar (mini month grid) -------------------------------------

export function WidgetCalendar({ go }: { go: PageProps['go'] }) {
  const { events, docs, putDocumentBody } = useStore()
  const t = useT(); const lang = useLang()
  const [offset, setOffset] = useState(0) // months from now

  const { year, month, days, eventDays, monthLabel } = useMemo(() => {
    const d = new Date(NOW)
    d.setDate(1)
    d.setMonth(d.getMonth() + offset)
    const year = d.getFullYear()
    const month = d.getMonth()
    const firstDay = new Date(year, month, 1).getDay() // 0=Sun
    const daysInMonth = new Date(year, month + 1, 0).getDate()

    const monthLabel = d.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', { year: 'numeric', month: 'long' })

    // days array: nulls for leading empty cells
    const days: (number | null)[] = [
      ...Array(firstDay).fill(null),
      ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
    ]

    // which days have events
    const eventDays = new Set(
      events
        .filter((e) => e.status !== 'cancelled')
        .filter((e) => {
          const s = e.start.slice(0, 7)
          return s === `${year}-${String(month + 1).padStart(2, '0')}`
        })
        .map((e) => parseInt(e.start.slice(8, 10), 10)),
    )

    return { year, month, days, eventDays, monthLabel }
  }, [offset, events, lang])

  const todayD = NOW.getFullYear() === year && NOW.getMonth() === month ? NOW.getDate() : -1

  const weekDays = lang === 'zh'
    ? ['日', '一', '二', '三', '四', '五', '六']
    : ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']

  return (
    <WidgetShell
      id="calendar"
      title={t('home.widget.calendar')}
      action={
        <div className="row gap-1">
          <IconButton icon={ChevronLeft} label="Previous month" size={15} onClick={() => setOffset((o) => o - 1)} />
          <IconButton icon={ChevronRightIc} label="Next month" size={15} onClick={() => setOffset((o) => o + 1)} />
        </div>
      }
    >
      <p className="wb-cal-label">{monthLabel}</p>
      <div className="wb-cal-grid" role="grid" aria-label={monthLabel}>
        {weekDays.map((d) => (
          <span key={d} className="wb-cal-wday" role="columnheader" aria-label={d}>{d}</span>
        ))}
        {days.map((d, i) => d === null
          ? <span key={`e${i}`} role="gridcell" aria-hidden />
          : (
            <button
              key={d}
              role="gridcell"
              className={cx('wb-cal-day', d === todayD && 'wb-cal-today', eventDays.has(d) && 'wb-cal-has-ev')}
              onClick={() => openDailyDoc(new Date(year, month, d), { docs, putDocumentBody, go, lang })}
              aria-label={`${d}${eventDays.has(d) ? ', has events' : ''}`}
              aria-current={d === todayD ? 'date' : undefined}
            >
              {d}
              {eventDays.has(d) && <span className="wb-cal-dot" aria-hidden />}
            </button>
          ),
        )}
      </div>
    </WidgetShell>
  )
}

// ---- WidgetWeekStats -------------------------------------------------------

export function WidgetWeekStats({ go, hideHeader }: WidgetProps) {
  const { events, todos } = useStore()
  const t = useT()
  const today = ymd(0)

  const { weekStart, weekEnd, progress: weekProgress } = useMemo(
    () => computeLocalWeekBounds(currentTime()),
    [today],
  )

  const weekEvs = events.filter(
    (e) => e.status !== 'cancelled' && e.start.slice(0, 10) <= weekEnd && (e.end || e.start).slice(0, 10) >= weekStart,
  )
  const weekTodos = todos.filter((x) => x.due && x.due >= weekStart && x.due <= weekEnd)
  const done = weekTodos.filter((x) => x.done).length
  const total = weekTodos.length

  return (
    <WidgetShell
      id="week_stats"
      title={t('home.widget.week_stats')}
      hideHeader={hideHeader}
      action={
        <button className="wb-link" onClick={() => go('calendar')} aria-label={t('home.widget.week_stats')}>
          <ChevronRightIc size={16} aria-hidden />
        </button>
      }
    >
      <div className="wb-week-bar" aria-label={t('home.week.label')}>
        <Progress value={weekProgress} />
      </div>
      <div className="wb-week-stats">
        <span className="wb-week-stat"><CalendarDays size={13} aria-hidden /> {t('home.week.events', { n: weekEvs.length })}</span>
        <span className="wb-week-stat"><Square size={13} aria-hidden /> {t('home.week.todos', { n: total })}</span>
        {total > 0 && <span className="wb-week-stat wb-week-done"><Circle size={13} aria-hidden /> {t('home.week.done', { n: done })}</span>}
      </div>
    </WidgetShell>
  )
}

// ---- WidgetWeeklyDigest ----------------------------------------------------

function silentReasonText(t: ReturnType<typeof useT>, s: WeeklySilentSource): string {
  if (s.reason === 'extraction_failed') return t('home.digest.silent.extraction_failed', { n: s.failedWindows ?? 1 })
  if (s.reason === 'stale') return t('home.digest.silent.stale', { n: s.daysSilent ?? 3 })
  return t(`home.digest.silent.${s.reason}`)
}

export function WidgetWeeklyDigest({ go }: { go: PageProps['go'] }) {
  const { settled, undoSettled, sources, lang, toast, agents, sessions } = useStore()
  const t = useT()
  const live = useLiveMode()
  const digest = useWeeklyDigest(7, live)
  const [exporting, setExporting] = useState(false)
  const [revertingId, setRevertingId] = useState<string | null>(null)
  const askingRef = useRef(false)

  const silentSources = useMemo(
    () => computeSilentSources({ live, digest: digest.data, demoSources: sources, nowMs: live ? undefined : NOW.getTime() }),
    [live, digest.data, sources],
  )

  const askChief = async () => {
    const prompt = t('home.digest.askPrompt')
    if (!live) {
      prefillDraft(CHIEF_SESSION, prompt)
      go('chat', CHIEF_SESSION)
      return
    }
    const superAgent = agents.find((a) => a.kind === 'super')
    const chiefSession = superAgent
      ? sessions
          .filter((s) => s.agentId === superAgent.id && s.state !== 'archived')
          .sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
      : undefined
    if (chiefSession) {
      prefillDraft(chiefSession.id, prompt)
      go('chat', chiefSession.id)
      return
    }
    if (superAgent?.deviceId && !askingRef.current) {
      askingRef.current = true
      try {
        const opened = await openLiveSession({ deviceId: superAgent.deviceId, agentId: superAgent.id })
        prefillDraft(opened.id, prompt)
        go('chat', opened.id)
        return
      } catch {
        // Fall through to agent/CHIEF_SESSION routing if opening fails
      } finally {
        askingRef.current = false
      }
    }
    prefillDraft(CHIEF_SESSION, prompt)
    go('chat', superAgent?.id ?? CHIEF_SESSION)
  }

  const handleExport = async () => {
    if (!live || exporting) return
    setExporting(true)
    try {
      let timezone: string | undefined
      try { timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined } catch { timezone = undefined }
      const res = await exportWeeklyDigest({ days: 7, lang, ...(timezone ? { timezone } : {}) })
      await Promise.all([docSync.hydrate(), digest.refresh()])
      toast(t('home.digest.exported', { path: res.path }), {
        tone: 'ok',
        ...(res.changesetId
          ? {
              undo: () => {
                void docBackend().revert(res.changesetId!).then(async (rv) => {
                  await Promise.all([docSync.hydrate(), digest.refresh()])
                  if (rv.ok) toast(t('home.digest.undone'))
                  else toast(t('home.digest.undoFailed', { code: errText(t, rv.code) }), { tone: 'danger' })
                })
              },
            }
          : {}),
      })
    } catch (e) {
      const code = e instanceof Error && 'code' in e ? String((e as { code: unknown }).code) : 'E_NETWORK'
      toast(t('home.digest.exportFailed', { code: errText(t, code) }), { tone: 'danger' })
    } finally {
      setExporting(false)
    }
  }

  const handleLiveRevert = async (changesetId: string) => {
    if (revertingId) return
    setRevertingId(changesetId)
    try {
      const rv = await docBackend().revert(changesetId)
      await Promise.all([docSync.hydrate(), digest.refresh()])
      if (rv.ok) toast(t('home.digest.undone'), { tone: 'ok' })
      else toast(t('home.digest.undoFailed', { code: errText(t, rv.code) }), { tone: 'danger' })
    } catch (e) {
      const code = e instanceof Error && 'code' in e ? String((e as { code: unknown }).code) : 'E_NETWORK'
      toast(t('home.digest.undoFailed', { code: errText(t, code) }), { tone: 'danger' })
    } finally {
      setRevertingId(null)
    }
  }

  const openSilentSource = (s: WeeklySilentSource) => {
    if (s.entityKind === 'calendar_sync') go('calendar', 'sync')
    else go('sources', s.id)
  }

  if (live) {
    if (digest.loading && !digest.data) {
      return (
        <WidgetShell id="weekly_digest" title={t('home.widget.weekly_digest')}>
          <div className="stack gap-2">
            <Skeleton w="70%" h={12} />
            <Skeleton w="90%" h={12} />
          </div>
        </WidgetShell>
      )
    }
    const d = digest.data
    const sum = d?.summary
    const highlights = (d?.recentHighlights ?? []).slice(0, 4)
    const hasMetrics = Boolean(
      sum && (sum.docsTouched > 0 || sum.candidatesApplied > 0 || sum.tasksDone > 0 || sum.calendarSyncedAccounts > 0),
    )
    const isEmpty = !hasMetrics && highlights.length === 0 && silentSources.length === 0
    const reviewPath = d?.weeklyReviewDoc.exists ? d.weeklyReviewDoc.path : d?.latestReport?.targetDocPath ?? null

    return (
      <WidgetShell
        id="weekly_digest"
        title={t('home.widget.weekly_digest')}
        action={reviewPath ? (
          <button type="button" className="wb-link" onClick={() => go('docs', reviewPath)}>
            {t(d?.weeklyReviewDoc.exists ? 'home.digest.openReview' : 'home.digest.openReport')} <ChevronRightIc size={14} aria-hidden />
          </button>
        ) : undefined}
      >
        {isEmpty ? (
          <p className="faint wb-empty">{t('home.digest.empty')}</p>
        ) : (
          <div className="wb-digest-body">
            {hasMetrics && sum && (
              <div className="wb-digest-metrics">
                {sum.docsTouched > 0 && <span>{t('home.digest.docsTouched', { n: sum.docsTouched })}</span>}
                {sum.candidatesApplied > 0 && <span>{t('home.digest.candidatesApplied', { n: sum.candidatesApplied })}</span>}
                {sum.tasksDone > 0 && <span>{t('home.digest.tasksDone', { n: sum.tasksDone })}</span>}
                {sum.calendarSyncedAccounts > 0 && <span>{t('home.digest.calendarsSynced', { n: sum.calendarSyncedAccounts })}</span>}
              </div>
            )}

            {silentSources.length > 0 && (
              <div className="wb-digest-silent">
                <div className="wb-digest-subh">{t('home.digest.silentTitle')}</div>
                <ul className="wb-digest-list">
                  {silentSources.slice(0, 3).map((src) => (
                    <li key={`${src.entityKind}:${src.id}`}>
                      <button type="button" className="wb-digest-silent-row" onClick={() => openSilentSource(src)}>
                        <span className="terra-dot" aria-hidden />
                        <span className="wb-digest-silent-name clamp-1">{src.name}</span>
                        <span className="wb-digest-silent-why">{silentReasonText(t, src)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {highlights.length > 0 && (
              <div className="wb-digest-highlights">
                <div className="wb-digest-subh">{t('home.digest.highlights')}</div>
                <ul className="wb-digest-list">
                  {highlights.map((h) => {
                    const primaryPath = h.paths[0]
                    return (
                      <li key={h.changesetId} className="wb-digest-hl-row">
                        <button
                          type="button"
                          className="wb-digest-hl-main"
                          onClick={() => primaryPath && go('docs', primaryPath)}
                          disabled={!primaryPath}
                        >
                          <span className="wb-digest-hl-desc clamp-1">{h.description || primaryPath || h.changesetId}</span>
                          <span className="wb-digest-hl-meta">
                            {t(`home.digest.source.${h.source}`)}
                            {primaryPath ? ` · ${primaryPath}` : ''}
                            {h.createdAt ? ` · ${relTime(new Date(h.createdAt).toISOString(), lang)}` : ''}
                          </span>
                        </button>
                        {h.undoable && (
                          <button
                            type="button"
                            className="wb-digest-undo"
                            disabled={revertingId === h.changesetId}
                            onClick={() => void handleLiveRevert(h.changesetId)}
                            aria-label={`${t('home.digest.undo')}: ${h.description}`}
                          >
                            <RotateCcw size={12} aria-hidden />
                            <span>{t('home.digest.undo')}</span>
                          </button>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}
          </div>
        )}

        <div className="wb-digest-actions">
          <Button size="sm" variant="secondary" disabled={exporting} onClick={() => void handleExport()}>
            {exporting ? t('home.digest.exporting') : t('home.digest.export')}
          </Button>
          <Button size="sm" variant="ghost" icon={AiMark} onClick={() => void askChief()}>
            {t('home.digest.askChief')}
          </Button>
        </div>
      </WidgetShell>
    )
  }

  // Demo mode: real store settled items + demo silent sources
  const activeSettled = settled.filter((s) => !s.undone).slice(0, 4)
  const demoEmpty = activeSettled.length === 0 && silentSources.length === 0
  return (
    <WidgetShell id="weekly_digest" title={t('home.widget.weekly_digest')}>
      {demoEmpty ? (
        <p className="faint wb-empty">{t('home.digest.empty')}</p>
      ) : (
        <div className="wb-digest-body">
          {silentSources.length > 0 && (
            <div className="wb-digest-silent">
              <div className="wb-digest-subh">{t('home.digest.silentTitle')}</div>
              <ul className="wb-digest-list">
                {silentSources.slice(0, 3).map((src) => (
                  <li key={src.id}>
                    <button type="button" className="wb-digest-silent-row" onClick={() => openSilentSource(src)}>
                      <span className="terra-dot" aria-hidden />
                      <span className="wb-digest-silent-name clamp-1">{src.name}</span>
                      <span className="wb-digest-silent-why">{silentReasonText(t, src)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {activeSettled.length > 0 && (
            <div className="wb-digest-highlights">
              <div className="wb-digest-subh">{t('home.digest.highlights')}</div>
              <ul className="wb-digest-list">
                {activeSettled.map((item) => (
                  <li key={item.id} className="wb-digest-hl-row">
                    <button type="button" className="wb-digest-hl-main" onClick={() => go('docs', item.docPath)}>
                      <span className="wb-digest-hl-desc clamp-1">{item.text}</span>
                      <span className="wb-digest-hl-meta">{item.by} · {item.docTitle} · {relTime(item.at, lang)}</span>
                    </button>
                    <button
                      type="button"
                      className="wb-digest-undo"
                      onClick={() => undoSettled(item.id)}
                      aria-label={t('today.settled.undoLabel', { text: item.text })}
                    >
                      <RotateCcw size={12} aria-hidden />
                      <span>{t('home.digest.undo')}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      <div className="wb-digest-actions">
        <Button size="sm" variant="ghost" icon={AiMark} onClick={() => void askChief()}>
          {t('home.digest.askChief')}
        </Button>
      </div>
    </WidgetShell>
  )
}

// ---- WidgetPinned ----------------------------------------------------------

/** path → (body, pinned flag). Any doc save replaces `documentBodies`; unchanged bodies skip the frontmatter re-parse.
 * Keyed by path so only the latest body per document is retained. */
const pinnedByPath = new Map<string, { body: string; pinned: boolean }>()
function isPinnedBody(path: string, body: string): boolean {
  const hit = pinnedByPath.get(path)
  if (hit && hit.body === body) return hit.pinned
  const fm = parseFrontmatter(body)
  const pinned = fm !== null && 'fields' in fm && fm.fields.pinned === 'true'
  pinnedByPath.set(path, { body, pinned })
  return pinned
}

export function WidgetPinned({ go, maxItems, hideHeader }: WidgetProps) {
  const { docs, documentBodies, lang } = useStore()
  const demo = useDemoMode()
  const t = useT()

  const files = useMemo(() => documentFiles(docs), [docs])
  const allPinned = useMemo(
    () =>
      files
        .filter((n) => {
          const body = documentBodies[n.path] ?? (demo ? BODIES[lang]?.[n.path] : undefined) ?? ''
          return isPinnedBody(n.path, body)
        })
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')),
    [files, documentBodies, lang, demo],
  )
  const cap = maxItems ?? 6
  const pinned = useMemo(() => allPinned.slice(0, cap), [allPinned, cap])
  const remaining = Math.max(0, allPinned.length - pinned.length)

  if (!pinned.length) return (
    <WidgetShell id="pinned" title={t('home.widget.pinned')} hideHeader={hideHeader}>
      <p className="faint wb-empty">{t('home.pinned.empty')}</p>
    </WidgetShell>
  )

  return (
    <WidgetShell id="pinned" title={t('home.widget.pinned')} hideHeader={hideHeader}>
      <ul className="wb-doc-list">
        {pinned.map((node) => (
          <li key={node.path}>
            <button className="wb-doc-row" onClick={() => go('docs', node.path)}>
              <Bookmark size={14} className="wb-doc-ic" aria-hidden />
              <span className="wb-doc-title">{node.title}</span>
              {node.updatedAt && <span className="wb-doc-ago faint">{relTime(node.updatedAt, lang)}</span>}
            </button>
          </li>
        ))}
      </ul>
      {remaining > 0 && (
        <button type="button" className="wb-todo-more" onClick={() => go('docs')}>
          {t('home.docs.more', { n: remaining })} <ChevronRightIc size={14} aria-hidden />
        </button>
      )}
    </WidgetShell>
  )
}

// ---- WidgetRunning ---------------------------------------------------------

export type RunningTaskLike = Pick<Task, 'id' | 'title' | 'state' | 'agentId' | 'progress'> & {
  sessionIds?: readonly string[]
}

export type RunningTaskStopTarget =
  | { kind: 'session'; id: string }
  | { kind: 'agent'; id: string }

export function resolveRunningTaskStopTarget(
  tk: Pick<RunningTaskLike, 'agentId' | 'sessionIds'>,
): RunningTaskStopTarget | null {
  const sid = tk.sessionIds?.find((s) => typeof s === 'string' && s.trim().length > 0)
  if (sid) return { kind: 'session', id: sid }
  if (typeof tk.agentId === 'string' && tk.agentId.trim().length > 0) return { kind: 'agent', id: tk.agentId }
  return null
}

export function isRunningTaskStopping(
  tk: Pick<RunningTaskLike, 'agentId' | 'sessionIds'>,
  state: {
    stoppingSessionIds?: ReadonlySet<string>
    stoppingAgentIds?: ReadonlySet<string>
    stoppingAll?: boolean
  },
): boolean {
  if (state.stoppingAll) return true
  const target = resolveRunningTaskStopTarget(tk)
  if (!target) return false
  if (target.kind === 'session') {
    return Boolean(
      state.stoppingSessionIds?.has(target.id)
      || (tk.agentId && state.stoppingAgentIds?.has(tk.agentId)),
    )
  }
  return Boolean(state.stoppingAgentIds?.has(target.id))
}

export function WidgetRunning({ go, maxItems, hideHeader }: WidgetProps) {
  const store = useStore() as ReturnType<typeof useStore> & {
    stoppingSessionIds?: ReadonlySet<string>
    stoppingAgentIds?: ReadonlySet<string>
    stoppingAll?: boolean
  }
  const { tasks, stopSession, stopAgent, stoppingSessionIds, stoppingAgentIds, stoppingAll } = store
  const t = useT()
  const phone = useBreakpoint() === 'phone'

  const allRunning = tasks.filter((tk) => tk.state === 'running' || tk.state === 'waiting_user')
  const cap = maxItems ?? 4
  const running = allRunning.slice(0, cap)
  const remaining = Math.max(0, allRunning.length - running.length)

  if (!running.length) return (
    <WidgetShell id="running" title={t('home.widget.running')} hideHeader={hideHeader}>
      <p className="faint wb-empty">{t('home.running.empty')}</p>
    </WidgetShell>
  )

  return (
    <WidgetShell
      id="running"
      title={t('home.widget.running')}
      hideHeader={hideHeader}
      action={phone ? undefined : (
        <button className="wb-link" onClick={() => go('console')} aria-label={t('home.agents.console')}>
          <ChevronRightIc size={16} aria-hidden />
        </button>
      )}
    >
      <ul className="wb-run-list">
        {running.map((tk) => {
          const runningTask = tk as RunningTaskLike
          const stopTarget = resolveRunningTaskStopTarget(runningTask)
          const stopping = isRunningTaskStopping(runningTask, {
            stoppingSessionIds,
            stoppingAgentIds,
            stoppingAll,
          })
          return (
            <li key={tk.id} className="wb-run-row">
              <span className="wb-run-title">{tk.title}</span>
              {tk.state === 'running'
                ? <Loader2 size={13} className="wb-spin" aria-hidden />
                : <span className="wb-badge-warn" style={{ fontSize: 'var(--fs-xs)' }}>{t('today.tl.pending')}</span>}
              {stopTarget && (
                <IconButton
                  type="button"
                  icon={StopCircle}
                  label={t('home.agents.stop')}
                  size={15}
                  disabled={stopping}
                  aria-busy={stopping || undefined}
                  data-testid={`wb-run-stop-${tk.id}`}
                  style={phone ? { minWidth: 44, minHeight: 44, width: 44, height: 44, flexShrink: 0 } : { flexShrink: 0 }}
                  onClick={() => {
                    if (stopping) return
                    if (stopTarget.kind === 'session') stopSession(stopTarget.id)
                    else stopAgent(stopTarget.id)
                  }}
                />
              )}
              {tk.progress !== undefined && (
                <div className="wb-run-bar"><Progress value={tk.progress} /></div>
              )}
            </li>
          )
        })}
      </ul>
      {remaining > 0 && !phone && (
        <button type="button" className="wb-todo-more" onClick={() => go('console')}>
          {t('home.list.more', { n: remaining })} <ChevronRightIc size={14} aria-hidden />
        </button>
      )}
    </WidgetShell>
  )
}

// ---- Widget renderer map (used by home page) --------------------------------

export type WidgetComponent = (props: WidgetProps) => React.JSX.Element | null

export const WIDGET_COMPONENTS: Record<WidgetId, WidgetComponent> = {
  schedule:      WidgetSchedule,
  todos:         WidgetTodos,
  inbox:         WidgetInbox,
  agents:        WidgetAgents,
  projects:      WidgetProjects,
  recent_docs:   WidgetRecentDocs,
  capture:       WidgetCapture,
  calendar:      WidgetCalendar,
  week_stats:    WidgetWeekStats,
  weekly_digest: WidgetWeeklyDigest,
  pinned:        WidgetPinned,
  running:       WidgetRunning,
}
