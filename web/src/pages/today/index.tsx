/**
 * TODAY — the single question this screen answers: "What do I need to care about right now?"
 * Four blocks, most important first: greeting + status pill → needs you (blocking only) → timeline → recently filed.
 * Quiet by default: with nothing blocking, the "needs you" block does not render at all.
 * De-noise (DESIGN.md §5.1): only things that need an action get a box (blocking proposals, pending events);
 * events are frameless rows, agent-written rows carry a purple rail segment + small icon, lists are divided by lines.
 */
import './today.css'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Activity, ChevronRight, CircleAlert, CircleCheck, Sparkles, Sun } from 'lucide-react'
import type { PageProps } from '../../App'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { useBreakpoint } from '../../lib/router'
import { clock, relTime } from '../../lib/format'
import { iso, NOW, ymd } from '../../data/mock'
import type { CalEvent, TodoItem } from '../../data/types'
import { ProposalCard } from '../../features/ProposalCard'
import { AgentTile, Button, Card, Check_, EmptyState, Pill, SectionHeader, Skeleton, StatusLabel, cx } from '../../ui'

const pad = (n: number) => String(n).padStart(2, '0')

function useFakeLoad(ms = 300) {
  const [loading, setLoading] = useState(true)
  useEffect(() => { const id = setTimeout(() => setLoading(false), ms); return () => clearTimeout(id) }, [ms])
  return loading
}

type Row =
  | { type: 'event'; key: string; time: string; ev: CalEvent; ongoing: boolean }
  | { type: 'todo'; key: string; time: string; todo: TodoItem }
  | { type: 'now'; key: string }

export default function Page({ go }: PageProps) {
  const s = useStore()
  const t = useT(); const lang = useLang(); const bp = useBreakpoint()
  const loading = useFakeLoad()
  const today = ymd(0)
  const nowLabel = `${pad(NOW.getHours())}:${pad(NOW.getMinutes())}`
  const nowKey = iso(0, nowLabel)

  const blocking = s.inbox.filter((i) => i.urgency === 'blocking')
  const pending = s.inbox.length

  // Todos that were open when the page loaded stay visible after being ticked (struck through, sunk to the bottom of their group).
  const seenTodos = useRef<Set<string> | null>(null)
  if (seenTodos.current === null) seenTodos.current = new Set(s.todos.filter((x) => !x.done && x.due && x.due <= today).map((x) => x.id))
  const todos = useMemo(() => {
    const prio = { high: 0, medium: 1, low: 2 } as const
    return s.todos
      .filter((x) => seenTodos.current!.has(x.id) || (!x.done && x.due && x.due <= today))
      .sort((a, b) => Number(a.done) - Number(b.done) || prio[a.priority ?? 'low'] - prio[b.priority ?? 'low'])
  }, [s.todos, today])

  const { allDay, rows, eventCount } = useMemo(() => {
    const evs = s.events.filter((e) => e.status !== 'cancelled' && e.start.slice(0, 10) === today)
    const allDay = evs.filter((e) => e.allDay)
    const timed = evs.filter((e) => !e.allDay).sort((a, b) => a.start.localeCompare(b.start))
    const mk = (e: CalEvent): Row => ({ type: 'event', key: e.id, time: clock(e.start), ev: e, ongoing: e.start <= nowKey && e.end > nowKey })
    const rows: Row[] = [
      ...timed.filter((e) => e.start < nowKey).map(mk),
      { type: 'now', key: 'now' },
      ...todos.map((x): Row => ({ type: 'todo', key: x.id, time: t('today.tl.todo'), todo: x })),
      ...timed.filter((e) => e.start >= nowKey).map(mk),
    ]
    return { allDay, rows, eventCount: evs.length }
  }, [s.events, todos, today, nowKey, t])

  const hour = NOW.getHours()
  const greet = hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'
  const dateText = NOW.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', { month: 'long', day: 'numeric', weekday: 'long' })

  const working = s.agents.filter((a) => a.state === 'working')
  const waiting = s.agents.filter((a) => a.state === 'waiting_user')
  const active = [...working, ...waiting]
  const desktop = bp === 'desktop'

  if (loading) return <TodaySkeleton label={t('today.loading')} />

  const empty = todos.length === 0 && eventCount === 0

  const main = (
    <div className="today-main">
      {/* 1 · greeting + status pill */}
      <header className="today-head">
        <div>
          <h1>{t(`today.greet.${greet}`)}</h1>
          <p className="today-date">{dateText}</p>
        </div>
        {blocking.length > 0 ? (
          <button className="today-pill" onClick={() => go('inbox')}><Pill tone="warn" icon={CircleAlert}>{t('today.pill.blocking', { n: blocking.length })}</Pill></button>
        ) : pending > 0 ? (
          <button className="today-pill today-pill-plain" onClick={() => go('inbox')}>{t('today.pill.pending', { n: pending })}</button>
        ) : (
          <span className="today-pill today-pill-plain"><CircleCheck size={14} aria-hidden />{t('today.pill.ok')}</span>
        )}
      </header>

      {/* 2 · needs you — blocking items only, max 2 */}
      {blocking.length > 0 && (
        <section aria-label={t('today.need.title')}>
          <SectionHeader title={t('today.need.title')} sub={blocking.length} />
          <div className="stack gap-3">
            {blocking.slice(0, 2).map((it) => <ProposalCard key={it.id} item={it} compact onOpen={() => go('inbox', it.id)} />)}
            {blocking.length > 2 && (
              <Button variant="ghost" onClick={() => go('inbox')}>{t('today.need.more', { n: blocking.length - 2 })} <ChevronRight size={16} aria-hidden /></Button>
            )}
          </div>
        </section>
      )}

      {/* 3 · timeline */}
      <section aria-label={t('today.tl.title')}>
        <SectionHeader title={t('today.tl.title')} sub={!empty && t('today.tl.sub', { e: eventCount, t: todos.length })} />
        {empty ? (
          <EmptyState icon={Sun} title={t('today.tl.empty.title')} body={t('today.tl.empty.body')}
            action={<Button variant={blocking.length ? 'secondary' : 'primary'} onClick={() => s.setCaptureOpen(true)}>{t('today.tl.empty.cta')}</Button>} />
        ) : (
          <ol className="today-tl" aria-label={t('today.tl.label')}>
            {allDay.length > 0 && (
              <TlRow time={t('today.tl.allDay')} kind="allday">
                <div className="stack gap-2">{allDay.map((e) => <EventRow key={e.id} ev={e} ongoing={false} go={go} />)}</div>
              </TlRow>
            )}
            {rows.map((r, i) => {
              if (r.type === 'now') return (
                <li key={r.key} className="today-now" aria-label={t('today.tl.nowAt', { time: nowLabel })}>
                  <span className="today-tl-time today-now-label">{t('today.tl.now')}</span>
                  <span className="today-tl-rail" aria-hidden />
                  <span className="today-now-line"><span>{nowLabel}</span></span>
                </li>
              )
              const prev = rows[i - 1]
              const dup = prev && prev.type !== 'now' && prev.time === r.time
              if (r.type === 'event') return (
                <TlRow key={r.key} time={r.time} dup={dup} kind={r.ev.by === 'agent' ? 'agent' : 'event'}>
                  <EventRow ev={r.ev} ongoing={r.ongoing} go={go} />
                </TlRow>
              )
              return (
                <TlRow key={r.key} time={r.time} dup={dup} kind={r.todo.by === 'agent' ? 'todo is-agent' : 'todo'}>
                  <TodoRow todo={r.todo} today={today} />
                </TlRow>
              )
            })}
          </ol>
        )}
      </section>

      {/* 4 · recently filed */}
      <section aria-label={t('today.settled.title')}>
        <SectionHeader title={t('today.settled.title')} action={<Button variant="ghost" size="sm" onClick={() => go('docs')}>{t('today.settled.all')}</Button>} />
        <Settled go={go} />
      </section>

      {!desktop && active.length > 0 && (
        <button className="today-agent-sum" onClick={() => go('console')}>
          <Activity size={16} aria-hidden />
          <span className="grow">{t('today.agents.summary', { w: working.length, u: waiting.length })}</span>
          <span className="faint">{t('today.agents.open')}</span>
          <ChevronRight size={16} aria-hidden />
        </button>
      )}
      {!desktop && active.length === 0 && <p className="faint today-agent-idle">{t('today.agents.idle')}</p>}
    </div>
  )

  if (!desktop) return <div className="page page-narrow">{main}</div>
  return (
    <div className="page">
      <div className="today-cols">
        {main}
        <aside className="today-aside" aria-label={t('today.agents.title')}>
          <section>
            <SectionHeader title={t('today.agents.title')} />
            {active.length === 0 ? <p className="faint" style={{ fontSize: 'var(--fs-sm)' }}>{t('today.agents.empty')}</p> : (
              <div className="today-agents">
                {active.map((a) => (
                  <button key={a.id} className="today-agent" onClick={() => go('console')} title={t('today.agents.open')}>
                    <AgentTile agent={a} size="sm" />
                    <span className="grow stack" style={{ gap: 2, textAlign: 'left' }}>
                      <span style={{ fontWeight: 600 }}>{a.name}</span>
                      <span className="muted clamp-2" style={{ fontSize: 'var(--fs-sm)' }}>{a.doing}</span>
                      <StatusLabel state={a.state} />
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>
        </aside>
      </div>
    </div>
  )
}

function TlRow({ time, dup, kind, children }: { time: string; dup?: boolean; kind: 'event' | 'agent' | 'todo' | 'todo is-agent' | 'allday'; children: ReactNode }) {
  return (
    <li className={cx('today-tl-row', `is-${kind}`)}>
      <span className="today-tl-time">{dup ? <span className="sr-only">{time}</span> : time}</span>
      <span className="today-tl-rail" aria-hidden />
      <div className="today-tl-body">{children}</div>
    </li>
  )
}

/** Agent mark = small purple icon with an accessible name (the rail segment next to it is purple too). */
function AgentMark() {
  const t = useT()
  return <span className="today-agent-ic" title={t('today.tl.byAgent')}><Sparkles size={13} strokeWidth={2} aria-hidden /><span className="sr-only">{t('today.tl.byAgent')}</span></span>
}

/** Frameless row: title + one grey meta line. Only a pending (needs-your-confirmation) event gets the dashed box + an action. */
function EventRow({ ev, ongoing, go }: { ev: CalEvent; ongoing: boolean; go: PageProps['go'] }) {
  const t = useT()
  const { inbox } = useStore()
  const pendingEv = ev.status === 'pending'
  const ask = pendingEv ? inbox.find((i) => i.attachedEvents?.includes(ev.id)) : undefined
  return (
    <div className={cx('today-ev', pendingEv && 'today-ev-pending')}>
      <div className="grow" style={{ minWidth: 0 }}>
        <div className="row gap-2 wrap">
          <span className="today-ev-title">{ev.title}</span>
          {ev.by === 'agent' && <AgentMark />}
        </div>
        <div className="today-ev-meta">
          {pendingEv && <span className="today-ev-flag">{t('today.tl.pending')}</span>}
          {ongoing && <span className="today-ev-now">{t('today.tl.ongoing')}</span>}
          {!ev.allDay && <span>{clock(ev.start)}–{clock(ev.end)}</span>}
          {ev.location && <span>{ev.location}</span>}
          {ev.project && <span>{ev.project}</span>}
        </div>
      </div>
      {ask && <Button variant="ghost" size="sm" onClick={() => go('inbox', ask.id)}>{t('today.tl.confirm')}</Button>}
    </div>
  )
}

function TodoRow({ todo, today }: { todo: TodoItem; today: string }) {
  const { toggleTodo } = useStore()
  const t = useT()
  const overdue = !!todo.due && todo.due < today && !todo.done
  return (
    <div className={cx('today-todo', todo.done && 'is-done')}>
      <Check_ checked={todo.done} onChange={() => toggleTodo(todo.id)} label={t('today.tl.check', { text: todo.text })} />
      <span className="grow today-todo-text">{todo.text}</span>
      {overdue && <span className="today-overdue">{t('today.tl.overdue')}</span>}
      {todo.by === 'agent' && <AgentMark />}
    </div>
  )
}

function Settled({ go }: { go: PageProps['go'] }) {
  const { settled, undoSettled } = useStore()
  const t = useT(); const lang = useLang()
  const items = [...settled].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 3)
  if (!items.length) return <p className="faint" style={{ fontSize: 'var(--fs-sm)' }}>{t('today.settled.empty')}</p>
  return (
    <ul className="today-settled">
        {items.map((x) => {
          const parts = t('today.settled.line', { by: '{{by}}', doc: '{{doc}}' }).split(/(\{\{by\}\}|\{\{doc\}\})/)
          return (
            <li key={x.id} className={cx('today-settled-row', x.undone && 'is-undone')}>
              <div className="grow stack gap-1">
                <div className="today-settled-line">
                  {parts.map((p, i) => p === '{{by}}' ? <span key={i} className="agent-mark">{x.by}</span>
                    : p === '{{doc}}' ? <button key={i} className="today-doclink" onClick={() => go('docs', x.docPath)}>{x.docTitle}</button>
                    : <span key={i}>{p}</span>)}
                  <span className="faint">· {relTime(x.at, lang)}</span>
                </div>
                <div className="today-settled-text">{x.text}</div>
              </div>
              {x.undone
                ? <span className="faint today-settled-undone">{t('today.settled.undone')}</span>
                : <Button variant="ghost" size="sm" onClick={() => undoSettled(x.id)} aria-label={t('today.settled.undoLabel', { text: x.text })}>{t('common.undo')}</Button>}
            </li>
          )
        })}
    </ul>
  )
}

function TodaySkeleton({ label }: { label: string }) {
  return (
    <div className="page page-narrow" role="status" aria-label={label}>
      <div className="stack gap-2"><Skeleton w={160} h={30} /><Skeleton w={120} h={16} /></div>
      {[0, 1, 2].map((i) => <Card key={i}><div className="stack gap-3"><Skeleton w="40%" /><Skeleton h={18} /><Skeleton w="70%" /></div></Card>)}
    </div>
  )
}
