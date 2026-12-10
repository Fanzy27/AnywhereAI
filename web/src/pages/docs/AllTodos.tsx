// Aggregated All Todos panel rendered in `inbox/tasks` so users see both loose tasks and project todos with interactive filters.
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Columns3, ListChecks, Plus, RotateCcw, Search } from 'lucide-react'
import type { TodoItem } from '../../data/types'
import { ymd } from '../../lib/clock'
import { useT } from '../../lib/i18n'
import { useMedia } from '../../lib/router'
import { useStore } from '../../lib/store'
import { isImeEvent } from '../../ui/ime'
import { TodoRow } from '../../features/todo-launch/TodoRow'
import { buildTodoContextMenu } from '../../features/todo-launch/todoContextMenu'
import { Button, ContextMenu, SelectField, cx, type ContextMenuAnchor } from '../../ui'
import type { MdCtx } from './markdown'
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
  const phone = useMedia('(max-width: 719px)')
  const { addTodo, updateTodo, deleteTodo, toast } = useStore()
  const [filter, setFilter] = useState<AllTodosFilter>(loadAllTodosFilter)
  const [draft, setDraft] = useState('')
  const [draftDue, setDraftDue] = useState('')
  const [todoCtx, setTodoCtx] = useState<{ todo: TodoItem; anchor: ContextMenuAnchor } | null>(null)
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
            const hideProject = filter.project !== 'all' && filter.project !== 'has_project' && filter.project !== 'no_project'
            const projLabel = x.project || (x.projectPath ? ctx.resolve(x.projectPath)?.title ?? x.projectPath : undefined)
            const matchedProj = projects.find((p) => (
              (x.projectPath && p.key === x.projectPath)
              || (x.project && (p.label === x.project || p.key === x.project))
            ))
            return (
              <TodoRow
                key={x.id}
                todo={x}
                today={today}
                phone={phone}
                variant="query"
                hideProject={hideProject}
                projectLabel={projLabel}
                onClickProject={matchedProj ? () => setFilter((f) => ({ ...f, project: matchedProj.key })) : undefined}
                onToggle={() => onToggle(x.id)}
                onOpenDetail={ctx.onOpenTodoDetail ? () => ctx.onOpenTodoDetail!(x) : undefined}
                onStart={!x.done && ctx.onStartTodo ? () => ctx.onStartTodo!(x) : undefined}
                onOpenSession={ctx.onOpenTodoSession}
                onDelete={() => deleteTodo(x.id)}
                onOpenMenu={(anchor) => setTodoCtx({ todo: x, anchor })}
                swipeEnabled={phone}
                chipClassName="docs-todo-chip"
              />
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
