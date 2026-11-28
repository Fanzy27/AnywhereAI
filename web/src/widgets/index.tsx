/**
 * Widget components for the home workbench.
 * Each widget answers one question and links out — none embeds raw markdown or auto-navigates.
 */
import { useBreakpoint } from '../lib/router'
import { useCallback, useMemo, useRef, useState, useEffect, type KeyboardEvent } from 'react'
import { ArrowRight, Circle, Play, Square, StopCircle, LayoutGrid, TrendingUp, Bookmark, Loader2, type LucideIcon } from 'lucide-react'
import { ChevronLeft, ChevronRight as ChevronRightIc, AiMark, FileText, CalendarDays, Inbox } from '../ui/icons'
import type { PageProps } from '../App'
import { numSetting, type WidgetId } from '../lib/workbench'
import { WORKBENCH_PATH } from '../lib/workbenchDoc'
import { useStore } from '../lib/store'
import { openDailyDoc } from '../lib/dailyDoc'
import { useLang, useT } from '../lib/i18n'
import { TodoSessionChip, TodoLaunchPopover, TodoDetailSheet } from '../features/todo-launch'
import { BODIES } from '../pages/docs/data'
import { parseFrontmatter } from '../pages/docs/validate'
import { documentArea, documentFiles } from '../features/DocumentHub'
import { buildProjectTree, countSubtreeProjects, isClosedProjectStatus, isPausedProjectStatus, latestSubtreeUpdatedAt, orderFromBody, projectStatusRank } from '../lib/docTree'
import { relTime, clock, dayLabel } from '../lib/format'
import { ymd, NOW } from '../lib/clock'
import type { CalEvent, TodoItem, Task } from '../data/types'
import { Button, Check_, Dot, EmptyState, IconButton, Pill, Progress, SectionHeader, Skeleton, StatusLabel, cx } from '../ui'

// ---- shared helpers --------------------------------------------------------

const pad2 = (n: number) => String(n).padStart(2, '0')

function WidgetShell({
  id, title, action, children, className,
}: {
  id?: WidgetId
  title: string
  action?: React.ReactNode
  children: React.ReactNode
  className?: string
}) {
  return (
    <section className={cx('wb-widget', className)} aria-labelledby={id ? `wh-${id}` : undefined} data-widget={id}>
      <SectionHeader title={title} action={action} />
      {children}
    </section>
  )
}

// ---- WidgetSchedule --------------------------------------------------------

export function WidgetSchedule({ go, settings }: { go: PageProps['go']; settings?: Record<string, unknown> }) {
  const { events } = useStore()
  const t = useT(); const lang = useLang()
  const today = ymd(0)
  const days = numSetting('schedule', settings, 'days')
  const lastDay = ymd(days - 1)
  const nowIso = `${today}T${pad2(NOW.getHours())}:${pad2(NOW.getMinutes())}:00`

  const todayEvs = useMemo(
    () =>
      events
        .filter((e) => e.status !== 'cancelled' && e.start.slice(0, 10) >= today && e.start.slice(0, 10) <= lastDay)
        .sort((a, b) => days === 1
          ? (a.allDay ? -1 : b.allDay ? 1 : a.start.localeCompare(b.start))
          : a.start.slice(0, 10).localeCompare(b.start.slice(0, 10)) || (a.allDay ? -1 : b.allDay ? 1 : a.start.localeCompare(b.start)))
        .slice(0, days === 1 ? 5 : 5 * days),
    [events, today, lastDay, days],
  )

  const allDay = todayEvs.filter((e) => e.allDay)
  const timed  = todayEvs.filter((e) => !e.allDay)

  if (!todayEvs.length) return (
    <WidgetShell id="schedule" title={t('home.widget.schedule')}>
      <p className="faint wb-empty">{t('today.tl.empty.title')}</p>
    </WidgetShell>
  )

  return (
    <WidgetShell
      id="schedule"
      title={t('home.widget.schedule')}
      action={<button className="wb-link" onClick={() => go('calendar')} aria-label={t('home.widget.schedule')}><ChevronRightIc size={16} aria-hidden /></button>}
    >
      {allDay.length > 0 && (
        <div className="wb-sch-allday">
          {allDay.map((e) => <span key={e.id} className="wb-sch-allday-ev">{e.start.slice(0, 10) !== today && `${dayLabel(e.start, lang)} · `}{e.title}</span>)}
        </div>
      )}
      <ol className="wb-sch-list" aria-label={t('today.tl.label')}>
        {timed.map((e) => {
          const ongoing = e.start <= nowIso && e.end > nowIso
          return (
            <li key={e.id}>
              <button className="wb-sch-row" onClick={() => go('calendar', e.id)}>
                <span className="wb-sch-time">{clock(e.start)}</span>
                <span className={cx('wb-sch-dot', ongoing && 'wb-sch-dot-on')} aria-hidden />
                <span className="wb-sch-title">
                  {e.start.slice(0, 10) !== today && <span className="wb-sch-day">{dayLabel(e.start, lang)}</span>}
                  {e.title}
                  {ongoing && <span className="wb-badge-on">{t('today.tl.ongoing')}</span>}
                  {e.status === 'pending' && <span className="wb-badge-warn">{t('today.tl.pending')}</span>}
                  {e.by === 'agent' && <AiMark size={12} className="wb-agent-ic" aria-label={t('today.tl.byAgent')} />}
                </span>
              </button>
            </li>
          )
        })}
      </ol>
    </WidgetShell>
  )
}

// ---- WidgetTodos -----------------------------------------------------------

export function WidgetTodos({ go, settings }: { go: PageProps['go']; settings?: Record<string, unknown> }) {
  const { todos, toggleTodo, addTodo, toast } = useStore()
  const t = useT()
  const today = ymd(0)
  const limit = numSetting('todos', settings, 'limit')
  // single call site for the ▶ Start affordance: chip -> controlled launch dialog
  // keep ids, not objects: after the detail sheet saves, the launch dialog must see the re-parsed todo (new notes/agent)
  const [launchingId, setLaunching] = useState<string | null>(null)
  const [detailId, setDetail] = useState<string | null>(null)
  const launching = launchingId ? todos.find((x) => x.id === launchingId) ?? null : null
  const detail = detailId ? todos.find((x) => x.id === detailId) ?? null : null
  const [draft, setDraft] = useState('')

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

  const visible = useMemo(() => allOpen.slice(0, limit), [allOpen, limit])
  const remaining = Math.max(0, allOpen.length - visible.length)

  const submitQuickTodo = () => {
    const text = draft.trim()
    if (!text) return
    addTodo({ text, due: today, by: 'human' })
    setDraft('')
    toast(t('home.todos.added'), { tone: 'ok' })
  }

  return (
    <WidgetShell
      id="todos"
      title={t('home.widget.todos')}
      action={<button className="wb-link" onClick={() => go('docs', 'inbox/tasks')} aria-label={t('home.todos.openDoc')}><ChevronRightIc size={16} aria-hidden /></button>}
    >
      <form className="wb-todo-add" onSubmit={(e) => { e.preventDefault(); submitQuickTodo() }}>
        <input
          className="wb-todo-add-in"
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={t('home.todos.addPh')}
          aria-label={t('home.todos.addPh')}
        />
        {draft.trim() && <Button variant="primary" size="sm" type="submit">{t('home.todos.addBtn')}</Button>}
      </form>
      {visible.length === 0 ? (
        <p className="faint wb-empty">{t('today.tl.empty.title')}</p>
      ) : (
        <ul className="wb-todo-list">
          {visible.map((todo) => <TodoRow key={todo.id} todo={todo} toggle={() => toggleTodo(todo.id)} onStart={() => setLaunching(todo.id)} onOpen={() => setDetail(todo.id)} onOpenSession={(id) => go('chat', id)} t={t} today={today} />)}
        </ul>
      )}
      {remaining > 0 && (
        <button type="button" className="wb-todo-more" onClick={() => go('docs', 'inbox/tasks')}>
          {t('home.todos.more', { n: remaining })} <ChevronRightIc size={14} aria-hidden />
        </button>
      )}
      {launching && (
        <TodoLaunchPopover todo={launching} open onClose={() => setLaunching(null)} onLaunched={(r) => go('chat', r.sessionId)} />
      )}
      {detail && (
        <TodoDetailSheet todo={detail} open onClose={() => setDetail(null)} onStart={() => setLaunching(detail.id)} onOpenDoc={(path) => { setDetail(null); go('docs', path) }} />
      )}
    </WidgetShell>
  )
}

function TodoRow({ todo, toggle, onStart, onOpen, onOpenSession, t, today }: {
  todo: TodoItem
  toggle: () => void
  onStart: () => void
  onOpen: () => void
  onOpenSession: (id: string) => void
  t: ReturnType<typeof useT>
  today: string
}) {
  const lang = useLang()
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
  return (
    <li className="wb-todo-row">
      <Check_ checked={todo.done} onChange={toggle} label={t('today.tl.check', { text: todo.text })} />
      <span className="wb-todo-text">
        <button type="button" className="wb-todo-open" onClick={onOpen} aria-label={t('todoDetail.open', { text: todo.text })}>{todo.text}</button>
        {(todo.notes || todo.acceptance?.length || todo.links?.length || todo.detailDoc) && <FileText size={12} className="wb-todo-detail-ic" aria-hidden />}
        {todo.by === 'agent' && <AiMark size={12} className="wb-agent-ic" aria-label={t('today.tl.byAgent')} />}
      </span>
      <span className={cx('wb-todo-due', overdue && 'is-overdue')} title={todo.due ?? undefined}>
        <CalendarDays size={12} aria-hidden />
        {dueLabel}
      </span>
      <TodoSessionChip todo={todo} onStart={onStart} onOpenSession={onOpenSession} />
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
      {blocking.slice(0, 2).map((item) => (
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
  const { agents, stopAgent } = useStore()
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
        {active.map((agent) => (
          <li key={agent.id} className="wb-agent-row">
            <StatusLabel state={agent.state} kind="agent" />
            <span className="wb-agent-name">{agent.name}</span>
            {agent.doing && <span className="wb-agent-doing faint">{agent.doing}</span>}
            <IconButton
              icon={StopCircle}
              label={t('home.agents.stop')}
              size={15}
              onClick={() => stopAgent(agent.id)}
            />
          </li>
        ))}
      </ul>
    </WidgetShell>
  )
}

// ---- WidgetProjects --------------------------------------------------------

export function WidgetProjects({ go, settings }: { go: PageProps['go']; settings?: Record<string, unknown> }) {
  const { docs, todos, documentBodies, lang } = useStore()
  const t = useT()

  const limit = numSetting('projects', settings, 'limit')
  const files = useMemo(() => documentFiles(docs), [docs])
  const projects = useMemo(() => {
    const enriched = files.map((n) => {
      const body = documentBodies[n.path] ?? BODIES[lang]?.[n.path] ?? ''
      const fm = parseFrontmatter(body)
      const status = fm && 'fields' in fm ? fm.fields.status : undefined
      return { ...n, status, order: n.order ?? orderFromBody(body) }
    })
    const roots = buildProjectTree(enriched)
      .filter((entry) => !isClosedProjectStatus(entry.doc.status))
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
    return roots.slice(0, limit).map((entry) => {
      const rootPath = entry.doc.path
      const subCount = countSubtreeProjects(entry, { activeOnly: true })
      const openTodos = todos.filter((x) => !x.done && (
        x.projectPath === rootPath
        || x.projectAncestors?.includes(rootPath)
        || (!x.projectPath && x.project === entry.doc.title)
      )).length
      return { node: entry.doc, status: entry.doc.status, subCount, openTodos }
    })
  }, [files, todos, documentBodies, lang, limit])

  const nextAction = useCallback(
    (path: string): string => {
      const body = documentBodies[path] ?? BODIES[lang]?.[path] ?? ''
      const m = body.match(/(?:next_action:\s*["']?([^\n"']+)|## (?:下一步|Next action|Next steps)\s*\n+([^\n]+))/i)
      return ((m?.[1] ?? m?.[2]) || '').replace(/<!--.*?-->/g, '').replace(/^[-*]\s*/, '').replace(/^\d+[.)、]\s*/, '').replace(/[*_`]|\[\[|\]\]/g, '').trim()
    },
    [documentBodies, lang],
  )

  if (!projects.length) return (
    <WidgetShell id="projects" title={t('home.widget.projects')}>
      <p className="faint wb-empty">{t('home.projects.empty')}</p>
    </WidgetShell>
  )

  return (
    <WidgetShell
      id="projects"
      title={t('home.widget.projects')}
      action={
        <button className="wb-link" onClick={() => go('docs', '@projects')} aria-label={t('docs.hub.projects')}>
          <ChevronRightIc size={16} aria-hidden />
        </button>
      }
    >
      <ul className="wb-proj-list">
        {projects.map(({ node, status, subCount, openTodos }) => {
          const next = nextAction(node.path)
          const metaParts: string[] = []
          if (isPausedProjectStatus(status)) metaParts.push(t('home.projects.paused'))
          if (subCount > 0) metaParts.push(t('home.projects.subCount', { n: subCount }))
          if (openTodos > 0) metaParts.push(t('home.projects.todoCount', { n: openTodos }))
          return (
            <li key={node.path}>
              <button className="wb-proj-row" onClick={() => go('docs', node.path)}>
                <span className="wb-proj-head">
                  <span className="wb-proj-title">{node.title}</span>
                  {metaParts.length > 0 && <span className="wb-proj-meta faint">{metaParts.join(' · ')}</span>}
                </span>
                {next && <span className="wb-proj-next"><span className="faint">{t('home.projects.next')}:</span> {next}</span>}
              </button>
            </li>
          )
        })}
      </ul>
    </WidgetShell>
  )
}

// ---- WidgetRecentDocs ------------------------------------------------------

export function WidgetRecentDocs({ go, settings }: { go: PageProps['go']; settings?: Record<string, unknown> }) {
  const { docs } = useStore()
  const t = useT(); const lang = useLang()

  const limit = numSetting('recent_docs', settings, 'limit')
  const files = useMemo(() => documentFiles(docs), [docs])
  const titleByPath = useMemo(() => new Map(files.map((n) => [n.path, n.title])), [files])
  const recent = useMemo(
    () =>
      [...files]
        // keep home layout, memory atlas, system config docs and AGENTS.md rule guides out of "recent"
        .filter((n) => n.updatedAt && n.path !== WORKBENCH_PATH && n.path !== 'memory' && n.zone !== 'system' && !n.path.startsWith('system/') && n.path !== 'AGENTS.md' && !n.path.endsWith('/AGENTS.md'))
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
        .slice(0, limit),
    [files, limit],
  )

  const parentHint = (path: string): string | undefined => {
    const slash = path.lastIndexOf('/')
    if (slash <= 0) return undefined
    const parent = path.slice(0, slash)
    return titleByPath.get(parent) ?? parent.split('/').pop()
  }

  if (!recent.length) return (
    <WidgetShell id="recent_docs" title={t('home.widget.recent_docs')}>
      <p className="faint wb-empty">{t('home.docs.empty')}</p>
    </WidgetShell>
  )

  return (
    <WidgetShell
      id="recent_docs"
      title={t('home.widget.recent_docs')}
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
    </WidgetShell>
  )
}

// ---- WidgetCapture ---------------------------------------------------------

export function WidgetCapture({ go }: { go: PageProps['go'] }) {
  const { addCapture, settled } = useStore()
  const t = useT()
  const [text, setText] = useState('')
  const ref = useRef<HTMLTextAreaElement>(null)

  const submit = () => {
    const v = text.trim()
    if (!v) return
    addCapture(v)
    setText('')
    ref.current?.focus()
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit() }
  }

  const recent = useMemo(
    () =>
      settled
        .filter((s) => s.kind === 'capture')
        .slice(0, 2),
    [settled],
  )

  return (
    <WidgetShell id="capture" title={t('home.widget.capture')}>
      <div className="wb-capture-box">
        <textarea
          ref={ref}
          className="wb-capture-input"
          rows={1}
          placeholder={t('home.capture.ph')}
          value={text}
          onChange={(e) => setText(e.target.value)}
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

export function WidgetWeekStats({ go }: { go: PageProps['go'] }) {
  const { events, todos } = useStore()
  const t = useT()

  const { weekStart, weekEnd } = useMemo(() => {
    const d = new Date(NOW)
    const dow = d.getDay()
    const ws = new Date(d); ws.setDate(d.getDate() - dow); ws.setHours(0, 0, 0, 0)
    const we = new Date(ws); we.setDate(ws.getDate() + 6); we.setHours(23, 59, 59, 999)
    return { weekStart: ws.toISOString().slice(0, 10), weekEnd: we.toISOString().slice(0, 10) }
  }, [])

  const weekEvs = events.filter(
    (e) => e.status !== 'cancelled' && e.start.slice(0, 10) >= weekStart && e.start.slice(0, 10) <= weekEnd,
  )
  const weekTodos = todos.filter((x) => x.due && x.due >= weekStart && x.due <= weekEnd)
  const done = weekTodos.filter((x) => x.done).length
  const total = weekTodos.length

  // progress: days elapsed / 7
  const dayOfWeek = NOW.getDay()
  const weekProgress = (dayOfWeek + 1) / 7

  return (
    <WidgetShell
      id="week_stats"
      title={t('home.widget.week_stats')}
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

// ---- WidgetPinned ----------------------------------------------------------

export function WidgetPinned({ go }: { go: PageProps['go'] }) {
  const { docs, documentBodies, lang } = useStore()
  const t = useT()

  const files = useMemo(() => documentFiles(docs), [docs])
  const pinned = useMemo(
    () =>
      files
        .filter((n) => {
          const body = documentBodies[n.path] ?? BODIES[lang]?.[n.path] ?? ''
          const fm = parseFrontmatter(body)
          return fm !== null && 'fields' in fm && fm.fields.pinned === 'true'
        })
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
        .slice(0, 6),
    [files, documentBodies, lang],
  )

  if (!pinned.length) return (
    <WidgetShell id="pinned" title={t('home.widget.pinned')}>
      <p className="faint wb-empty">{t('home.pinned.empty')}</p>
    </WidgetShell>
  )

  return (
    <WidgetShell id="pinned" title={t('home.widget.pinned')}>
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
    </WidgetShell>
  )
}

// ---- WidgetRunning ---------------------------------------------------------

export function WidgetRunning({ go }: { go: PageProps['go'] }) {
  const { tasks } = useStore()
  const t = useT()
  const phone = useBreakpoint() === 'phone'

  const running = tasks.filter((tk) => tk.state === 'running' || tk.state === 'waiting_user').slice(0, 4)

  if (!running.length) return (
    <WidgetShell id="running" title={t('home.widget.running')}>
      <p className="faint wb-empty">{t('home.running.empty')}</p>
    </WidgetShell>
  )

  return (
    <WidgetShell
      id="running"
      title={t('home.widget.running')}
      action={phone ? undefined : (
        <button className="wb-link" onClick={() => go('console')} aria-label={t('home.agents.console')}>
          <ChevronRightIc size={16} aria-hidden />
        </button>
      )}
    >
      <ul className="wb-run-list">
        {running.map((tk) => (
          <li key={tk.id} className="wb-run-row">
            <span className="wb-run-title">{tk.title}</span>
            {tk.state === 'running'
              ? <Loader2 size={13} className="wb-spin" aria-hidden />
              : <span className="wb-badge-warn" style={{ fontSize: 'var(--fs-xs)' }}>{t('today.tl.pending')}</span>}
            {tk.progress !== undefined && (
              <div className="wb-run-bar"><Progress value={tk.progress} /></div>
            )}
          </li>
        ))}
      </ul>
    </WidgetShell>
  )
}

// ---- Widget renderer map (used by home page) --------------------------------

export type WidgetComponent = (props: { go: PageProps['go']; settings?: Record<string, unknown> }) => React.JSX.Element | null

export const WIDGET_COMPONENTS: Record<WidgetId, WidgetComponent> = {
  schedule:    WidgetSchedule,
  todos:       WidgetTodos,
  inbox:       WidgetInbox,
  agents:      WidgetAgents,
  projects:    WidgetProjects,
  recent_docs: WidgetRecentDocs,
  capture:     WidgetCapture,
  calendar:    WidgetCalendar,
  week_stats:  WidgetWeekStats,
  pinned:      WidgetPinned,
  running:     WidgetRunning,
}
