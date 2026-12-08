// Aggregated All Todos panel rendered in `inbox/tasks` so users see both loose tasks and project todos with interactive filters.
import { Fragment, useEffect, useMemo, useState, type FormEvent } from 'react'
import { Briefcase, Columns3, FileText, ListChecks, MoreHorizontal, Plus, RotateCcw, Search } from 'lucide-react'
import type { TodoItem } from '../../data/types'
import { ymd } from '../../lib/clock'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isImeEvent } from '../../ui/ime'
import { TodoSessionChip } from '../../features/todo-launch/TodoSessionChip'
import { buildTodoContextMenu } from '../../features/todo-launch/todoContextMenu'
import { Button, Check_, ContextMenu, SelectField, cx, useListLongPress, type ContextMenuAnchor } from '../../ui'
import { AiMark } from '../../ui/icons'
import { Inline, type MdCtx } from './markdown'
import {
  DEFAULT_ALL_TODOS_FILTER,
  collectTodoProjects,
  filterAllTodos,
  type AllTodosFilter,
  type TodoDueFilter,
  type TodoStatusFilter,
} from './allTodosModel'

const ALL_TODOS_FILTER_KEY = 'aa_docs_all_todos_filter_v1'

function loadAllTodosFilter(): AllTodosFilter {
  try {
    const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(ALL_TODOS_FILTER_KEY) : null
    if (!raw) return DEFAULT_ALL_TODOS_FILTER
    const p = JSON.parse(raw) as Partial<AllTodosFilter>
    return {
      query: typeof p.query === 'string' ? p.query : '',
      status: p.status === 'open' || p.status === 'done' || p.status === 'all' ? p.status : 'open',
      project: typeof p.project === 'string' && p.project ? p.project : 'all',
      due: p.due === 'all' || p.due === 'today' || p.due === 'week' || p.due === 'overdue' || p.due === 'undated' ? p.due : 'all',
    }
  } catch {
    return DEFAULT_ALL_TODOS_FILTER
  }
}

export function AllTodosPanel({
  todos,
  ctx,
  onToggle,
  onOpenBoard,
}: {
  todos: readonly TodoItem[]
  ctx: MdCtx
  onToggle: (id: string) => void
  onOpenBoard?: () => void
}) {
  const t = useT()
  const { addTodo, updateTodo, deleteTodo, toast } = useStore()
  const [filter, setFilter] = useState<AllTodosFilter>(loadAllTodosFilter)
  const [draft, setDraft] = useState('')
  const [draftDue, setDraftDue] = useState('')
  const [todoCtx, setTodoCtx] = useState<{ todo: TodoItem; anchor: ContextMenuAnchor } | null>(null)
  const todoLP = useListLongPress<TodoItem>((todo, info) => {
    setTodoCtx({ todo, anchor: { kind: 'point', x: info.x, y: info.y } })
  })
  const today = ymd(0)

  useEffect(() => {
    try {
      sessionStorage.setItem(ALL_TODOS_FILTER_KEY, JSON.stringify(filter))
    } catch { /* ignore */ }
  }, [filter])

  const handleQuickAdd = (e: FormEvent) => {
    e.preventDefault()
    const text = draft.trim()
    if (!text) return
    const projOpt = filter.project !== 'all' && filter.project !== 'has_project' && filter.project !== 'no_project'
      ? projects.find((p) => p.key === filter.project)
      : undefined
    addTodo({
      text,
      ...(draftDue ? { due: draftDue } : {}),
      ...(projOpt ? { project: projOpt.label } : {}),
    })
    setDraft('')
    setDraftDue('')
    toast(t('home.todos.added'), { tone: 'ok' })
  }

  const projects = useMemo(() => collectTodoProjects(todos), [todos])
  const list = useMemo(() => filterAllTodos(todos, filter, today), [todos, filter, today])
  const totalOpen = useMemo(() => todos.filter((x) => !x.done).length, [todos])

  const isFiltered =
    filter.status !== DEFAULT_ALL_TODOS_FILTER.status ||
    filter.project !== DEFAULT_ALL_TODOS_FILTER.project ||
    filter.due !== DEFAULT_ALL_TODOS_FILTER.due ||
    filter.query.trim() !== ''

  const statusOptions: { id: TodoStatusFilter; label: string }[] = [
    { id: 'open', label: t('docs.allTodos.status.open') },
    { id: 'done', label: t('docs.allTodos.status.done') },
    { id: 'all', label: t('docs.allTodos.status.all') },
  ]

  const dueOptions: { id: TodoDueFilter; label: string }[] = [
    { id: 'all', label: t('docs.allTodos.due.all') },
    { id: 'today', label: t('docs.allTodos.due.today') },
    { id: 'week', label: t('docs.allTodos.due.week') },
    { id: 'overdue', label: t('docs.allTodos.due.overdue') },
    { id: 'undated', label: t('docs.allTodos.due.undated') },
  ]

  return (
    <section className="docs-query docs-all-todos" aria-label={t('docs.allTodos.title')}>
      <div className="docs-query-h">
        <span className="eyebrow row gap-1">
          <ListChecks size={13} aria-hidden />
          {t('docs.allTodos.title')}
        </span>
        <div className="row gap-2">
          <span className="faint">
            {t('docs.allTodos.count', { shown: list.length, open: totalOpen })}
          </span>
          {onOpenBoard && (
            <Button size="sm" variant="ghost" icon={Columns3} onClick={onOpenBoard}>
              {t('docs.allTodos.openBoard')}
            </Button>
          )}
        </div>
      </div>

      <form className="docs-all-todos-add" onSubmit={handleQuickAdd}>
        <Plus size={14} className="faint" aria-hidden />
        <input
          type="text"
          className="docs-all-todos-add-in"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && isImeEvent(e)) e.preventDefault()
          }}
          placeholder={t('todo.board.addPh')}
          aria-label={t('todo.board.addPh')}
        />
        <input
          type="date"
          className="docs-all-todos-add-date"
          value={draftDue}
          onChange={(e) => setDraftDue(e.target.value)}
          aria-label={t('todoDetail.due')}
        />
        <Button type="submit" size="sm" variant="primary" disabled={!draft.trim()}>
          {t('home.todos.addBtn')}
        </Button>
      </form>

      <div className="docs-all-todos-filters">
        <div className="docs-all-todos-search">
          <Search size={13} aria-hidden />
          <input
            type="search"
            value={filter.query}
            onChange={(e) => setFilter((f) => ({ ...f, query: e.target.value }))}
            placeholder={t('docs.allTodos.searchPh')}
            aria-label={t('docs.allTodos.searchPh')}
          />
        </div>

        <div className="docs-all-todos-pills" role="group" aria-label={t('docs.allTodos.statusLabel')}>
          {statusOptions.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={cx('docs-filter-pill', filter.status === opt.id && 'is-active')}
              aria-pressed={filter.status === opt.id}
              onClick={() => setFilter((f) => ({ ...f, status: opt.id }))}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <SelectField
          variant="compact"
          className="docs-filter-select"
          value={filter.project}
          ariaLabel={t('docs.allTodos.projectLabel')}
          sheetTitle={t('docs.allTodos.projectLabel')}
          options={[
            { value: 'all', label: t('docs.allTodos.project.all') },
            { value: 'has_project', label: t('docs.allTodos.project.onlyProjects') },
            { value: 'no_project', label: t('docs.allTodos.project.noProject') },
            ...projects.map((p) => ({
              value: p.key,
              label: p.label,
              meta: String(p.openCount),
            })),
          ]}
          onChange={(v) => setFilter((f) => ({ ...f, project: v }))}
        />

        <SelectField
          variant="compact"
          className="docs-filter-select"
          value={filter.due}
          ariaLabel={t('docs.allTodos.dueLabel')}
          sheetTitle={t('docs.allTodos.dueLabel')}
          options={dueOptions.map((opt) => ({ value: opt.id, label: opt.label }))}
          onChange={(v) => setFilter((f) => ({ ...f, due: v as TodoDueFilter }))}
        />

        {isFiltered && (
          <Button
            size="sm"
            variant="ghost"
            icon={RotateCcw}
            onClick={() => setFilter(DEFAULT_ALL_TODOS_FILTER)}
          >
            {t('docs.allTodos.reset')}
          </Button>
        )}
      </div>

      {list.length === 0 ? (
        <p className="muted docs-query-empty">{t('docs.query.empty')}</p>
      ) : (
        <ul className="docs-query-list">
          {list.map((x) => {
            const hasDetail = !!(x.notes || x.acceptance?.length || x.links?.length || x.detailDoc)
            const projTarget = x.projectPath ?? (x.project ? ctx.resolve(x.project)?.path : undefined)
            const sourcePath = x.doc?.path && x.doc.path !== 'inbox/tasks' ? x.doc.path : undefined
            const projLabel = x.project || (x.projectPath ? ctx.resolve(x.projectPath)?.title ?? x.projectPath : undefined)
            const hasActs = Boolean(ctx.onOpenTodoDetail || ctx.onStartTodo || ctx.onOpenTodoSession)
            const hasMeta = Boolean(projLabel || sourcePath || x.due || x.by === 'agent' || hasActs)
            const dueText = x.due ? (x.due.slice(0, 4) !== today.slice(0, 4) ? x.due : x.due.slice(5)) : undefined
            const lp = todoLP.bind(x)
            return (
              <li
                key={x.id}
                className="docs-todo-row"
                data-todo-id={x.id}
                onContextMenu={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  setTodoCtx({ todo: x, anchor: { kind: 'point', x: e.clientX, y: e.clientY } })
                }}
                {...lp}
              >
                <Check_ checked={x.done} onChange={() => onToggle(x.id)} label={x.text} />
                <div className="docs-todo-body">
                  <div className={cx('docs-todo-title', 'grow', x.done && 'docs-struck')}>
                    {ctx.onOpenTodoDetail ? (
                      <button
                        type="button"
                        className="docs-todo-title-btn"
                        onClick={() => ctx.onOpenTodoDetail!(x)}
                      >
                        <Inline text={x.text} ctx={ctx} />
                      </button>
                    ) : (
                      <Inline text={x.text} ctx={ctx} />
                    )}
                    {x.detailDoc && (
                      <> <button type="button" className="docs-wl docs-todo-link" onClick={() => ctx.open(x.detailDoc!)}>{t('todoDetail.detailLinkLabel')}</button></>
                    )}
                    {(x.links ?? []).filter((p) => !/^https?:/.test(p)).map((p) => {
                      const hit = ctx.resolve(p)
                      return (
                        <Fragment key={p}>
                          {' '}
                          <button type="button" className="docs-wl docs-todo-link" onClick={() => ctx.open(hit?.path ?? p)}>
                            {hit?.title ?? p}
                          </button>
                        </Fragment>
                      )
                    })}
                  </div>
                  {hasMeta && (
                    <div className="docs-todo-meta">
                      {projLabel ? (
                        <button
                          type="button"
                          className="docs-todo-proj"
                          onClick={() => { if (projTarget ?? sourcePath) ctx.open((projTarget ?? sourcePath)!) }}
                          title={projTarget ?? projLabel}
                        >
                          <Briefcase size={11} aria-hidden />
                          <span>{projLabel}</span>
                        </button>
                      ) : sourcePath ? (
                        <button
                          type="button"
                          className="docs-todo-proj is-doc"
                          onClick={() => ctx.open(sourcePath)}
                          title={sourcePath}
                        >
                          <span>{ctx.resolve(sourcePath)?.title ?? sourcePath}</span>
                        </button>
                      ) : null}
                      {dueText && (
                        <span className={cx('docs-due', x.due! < today && !x.done && 'is-late')} title={x.due}>
                          {dueText}
                        </span>
                      )}
                      {x.by === 'agent' && <AiMark size={12} className="docs-agent-ic" aria-label={t('common.agent')} />}
                      {hasActs && (
                        <span className="docs-todo-acts">
                          {ctx.onOpenTodoDetail && (
                            <button
                              type="button"
                              className={cx('docs-todo-detail-btn', hasDetail && 'has-detail')}
                              onClick={() => ctx.onOpenTodoDetail!(x)}
                              aria-label={t('todoDetail.open', { text: x.text })}
                              title={t('todoDetail.title')}
                            >
                              <FileText size={13} aria-hidden />
                            </button>
                          )}
                          {(ctx.onStartTodo || ctx.onOpenTodoSession) && (
                            <TodoSessionChip
                              todo={x}
                              onStart={!x.done && ctx.onStartTodo ? () => ctx.onStartTodo!(x) : undefined}
                              onOpenSession={ctx.onOpenTodoSession}
                              className="docs-todo-chip"
                            />
                          )}
                          <button
                            type="button"
                            className="docs-todo-detail-btn"
                            data-testid={`docs-todo-more-${x.id}`}
                            aria-label={`${x.text} · ${t('common.more')}`}
                            title={t('common.more')}
                            onClick={(e) => {
                              e.stopPropagation()
                              const r = e.currentTarget.getBoundingClientRect()
                              setTodoCtx({ todo: x, anchor: { kind: 'rect', rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } } })
                            }}
                          >
                            <MoreHorizontal size={13} aria-hidden />
                          </button>
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
      <ContextMenu
        open={Boolean(todoCtx)}
        anchor={todoCtx?.anchor ?? null}
        title={todoCtx?.todo.text}
        testId="ctx-menu-todo"
        ariaLabel={todoCtx?.todo.text}
        items={todoCtx ? buildTodoContextMenu(todoCtx.todo, {
          t,
          onToggle: (item) => onToggle(item.id),
          onEditDetail: ctx.onOpenTodoDetail,
          onLaunch: ctx.onStartTodo,
          onOpenSession: ctx.onOpenTodoSession,
          onSetDue: (item, due) => {
            updateTodo(item.id, { due })
            toast(t(due ? 'todo.toast.dueUpdated' : 'todo.toast.dueCleared'), { tone: 'ok' })
          },
          onOpenDoc: ctx.open,
          onDelete: (item) => deleteTodo(item.id),
          onToast: toast,
        }) : []}
        onClose={() => setTodoCtx(null)}
      />
    </section>
  )
}
