/**
 * Standalone Todo Board (Kanban + List dual view) — E3 / TODO-02.
 * Supports: quick create (per-board & per-column), drag-and-drop + inline status transitions,
 * inline reschedule, persisted filters, multi-select batch operations (status / reschedule / delete with Confirm + Undo),
 * click title → TodoDetailSheet, context menu / mobile long-press, and live TodoSessionChip launch loop.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react'
import {
  Check,
  CheckSquare,
  Columns3,
  FileText,
  Folder,
  List,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import type { PageProps } from '../../App'
import type { TodoItem } from '../../data/types'
import { ymd } from '../../lib/clock'
import { useActivePage } from '../../lib/active'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isImeEvent } from '../../ui/ime'
import { SwipeActionRow } from '../../ui/SwipeActionRow'

const TODO_BOARD_DRAG_MIME = 'application/x-anywhereai-todo-id'
import {
  Button,
  Check_,
  ConfirmDialog,
  ContextMenu,
  SelectField,
  cx,
  useListLongPress,
  type ContextMenuAnchor,
} from '../../ui'
import { TodoDetailSheet, TodoLaunchPopover, TodoRow, TodoSessionChip } from '../../features/todo-launch'
import { buildTodoContextMenu } from '../../features/todo-launch/todoContextMenu'
import { TODO_LAUNCHABLE, todoStateOf } from '../../lib/todoSessions'
import { formatCompactTodoDue } from './todayModel'
import {
  DEFAULT_TODO_BOARD_FILTER,
  TODO_BOARD_COLUMNS,
  collectBoardProjects,
  columnTargetState,
  filterAndSortBoardTodos,
  groupTodosByColumn,
  loadTodoBoardFilter,
  pruneBoardHeldIds,
  saveTodoBoardFilter,
  todoProjectKeyOf,
  type TodoBoardColumnId,
  type TodoBoardDueFilter,
  type TodoBoardFilter,
  type TodoBoardPrioFilter,
  type TodoBoardStatusFilter,
} from './todoBoardModel'

export function TodoBoard({
  go,
  initialStatus,
  initialTodoId,
  compact,
}: {
  go: PageProps['go']
  initialStatus?: TodoBoardStatusFilter
  initialTodoId?: string
  compact?: boolean
}) {
  const t = useT()
  const lang = useLang()
  const {
    todos,
    sessions,
    addTodo,
    toggleTodo,
    updateTodo,
    deleteTodo,
    setTodoState,
    batchUpdateTodos,
    batchDeleteTodos,
    toast,
  } = useStore()

  const today = ymd(0)
  const tomorrow = ymd(1)

  const [filter, setFilter] = useState<TodoBoardFilter>(() => {
    const saved = loadTodoBoardFilter()
    return initialStatus ? { ...saved, status: initialStatus } : saved
  })

  useEffect(() => {
    if (initialStatus) {
      setFilter((prev) => ({ ...prev, status: initialStatus, mode: initialStatus === 'done' ? 'list' : prev.mode }))
    }
  }, [initialStatus])

  useEffect(() => {
    saveTodoBoardFilter(filter)
  }, [filter])

  // Quick add state
  const [newText, setNewText] = useState('')
  const [newDue, setNewDue] = useState('')
  const [newPrio, setNewPrio] = useState<'' | NonNullable<TodoItem['priority']>>('')
  const [newProject, setNewProject] = useState('')
  const [columnAdding, setColumnAdding] = useState<TodoBoardColumnId | null>(null)
  const [columnDraft, setColumnDraft] = useState('')

  // Selection / Batch state
  const [batchMode, setBatchMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [batchDueDate, setBatchDueDate] = useState('')
  const [confirmBatchDel, setConfirmBatchDel] = useState(false)

  // Drag & Drop state
  const [dragTodoId, setDragTodoId] = useState<string | null>(null)
  const [dropCol, setDropCol] = useState<TodoBoardColumnId | null>(null)

  // Detail sheet / Launch popover / Context menu / Inline reschedule
  const [detailTodoId, setDetailTodoId] = useState<string | null>(() => initialTodoId ?? null)
  const appliedInitialTodoRef = useRef<string | undefined>(initialTodoId)
  useEffect(() => {
    if (!initialTodoId || appliedInitialTodoRef.current === initialTodoId) return
    appliedInitialTodoRef.current = initialTodoId
    setDetailTodoId(initialTodoId)
  }, [initialTodoId])
  const [launchTodoId, setLaunchTodoId] = useState<string | null>(null)
  const [editingDueId, setEditingDueId] = useState<string | null>(null)
  const [ctxMenu, setCtxMenu] = useState<{ todo: TodoItem; anchor: ContextMenuAnchor } | null>(null)
  const longPress = useListLongPress<TodoItem>((todo, info) => {
    setCtxMenu({ todo, anchor: { kind: 'point', x: info.x, y: info.y } })
  })
  const quickInputRef = useRef<HTMLInputElement>(null)

  const onActive = useActivePage()
  const [heldListIds, setHeldListIds] = useState<Set<string>>(() => new Set())
  useEffect(() => {
    setHeldListIds((prev) => (prev.size === 0 ? prev : new Set()))
  }, [filter.mode, filter.status, filter.due, filter.project, filter.priority, filter.query])
  const prevActiveRef = useRef(onActive)
  useEffect(() => {
    if (prevActiveRef.current && !onActive) {
      setHeldListIds((prev) => (prev.size === 0 ? prev : new Set()))
    }
    prevActiveRef.current = onActive
  }, [onActive])
  // Prune deleted todos and release held items once they naturally match the active status/overdue filter again.
  useEffect(() => {
    setHeldListIds((prev) => pruneBoardHeldIds(prev, todos, sessions, filter))
  }, [todos, sessions, filter.status, filter.due])

  const projects = useMemo(() => collectBoardProjects(todos), [todos])
  const activeHeldListIds = filter.mode === 'list' && (filter.status !== 'all' || filter.due === 'overdue') ? heldListIds : undefined
  const visibleTodos = useMemo(
    () => filterAndSortBoardTodos(todos, sessions, filter, today, activeHeldListIds),
    [todos, sessions, filter, today, activeHeldListIds],
  )
  const handleListToggle = useCallback((todo: TodoItem) => {
    if (filter.mode === 'list' && (filter.status !== 'all' || filter.due === 'overdue')) {
      setHeldListIds((prev) => {
        if (prev.has(todo.id)) return prev
        const next = new Set(prev)
        next.add(todo.id)
        return next
      })
    }
    toggleTodo(todo.id)
  }, [filter.mode, filter.status, filter.due, toggleTodo])
  const handleDeleteTodo = useCallback((todoId: string) => {
    setHeldListIds((prev) => {
      if (!prev.has(todoId)) return prev
      const next = new Set(prev)
      next.delete(todoId)
      return next
    })
    deleteTodo(todoId)
  }, [deleteTodo])
  const columns = useMemo(() => groupTodosByColumn(visibleTodos, sessions), [visibleTodos, sessions])

  // Prune selection to still-existing visible ids
  useEffect(() => {
    const valid = new Set(todos.map((x) => x.id))
    setSelectedIds((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (valid.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [todos])

  const detailTodo = useMemo(
    () => (detailTodoId ? todos.find((x) => x.id === detailTodoId) ?? null : null),
    [todos, detailTodoId],
  )
  const launchTodo = useMemo(
    () => (launchTodoId ? todos.find((x) => x.id === launchTodoId) ?? null : null),
    [todos, launchTodoId],
  )

  const isFiltered =
    filter.query.trim() !== '' ||
    filter.project !== 'all' ||
    filter.priority !== 'all' ||
    filter.due !== 'all' ||
    filter.status !== 'all'

  const createFromBar = (e: FormEvent) => {
    e.preventDefault()
    const text = newText.trim()
    if (!text) return
    const projOpt = projects.find((p) => p.key === newProject)
    addTodo({
      text,
      ...(newDue ? { due: newDue } : {}),
      ...(newPrio ? { priority: newPrio } : {}),
      ...(projOpt ? { project: projOpt.label } : {}),
    })
    setNewText('')
    setNewDue('')
    setNewPrio('')
    toast(t('home.todos.added'), { tone: 'ok' })
  }

  const createInColumn = (col: TodoBoardColumnId) => {
    const text = columnDraft.trim()
    if (!text) {
      setColumnAdding(null)
      return
    }
    const targetState = columnTargetState(col)
    const projOpt = filter.project !== 'all' && filter.project !== 'no_project'
      ? projects.find((p) => p.key === filter.project)
      : undefined
    const createdId = addTodo({
      text,
      state: targetState,
      ...(projOpt ? { project: projOpt.label } : {}),
    })
    if (targetState === 'done') setTodoState(createdId, 'done')
    setColumnDraft('')
    setColumnAdding(null)
    toast(t('home.todos.added'), { tone: 'ok' })
  }

  const moveToColumn = useCallback(
    (todoId: string, col: TodoBoardColumnId) => {
      const target = columnTargetState(col)
      setTodoState(todoId, target)
    },
    [setTodoState],
  )

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const selectAllVisible = () => {
    if (selectedIds.size === visibleTodos.length && visibleTodos.length > 0) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(visibleTodos.map((x) => x.id)))
    }
  }

  const selectedArray = useMemo(() => [...selectedIds], [selectedIds])

  const handleBatchMove = (col: TodoBoardColumnId) => {
    if (!selectedArray.length) return
    const st = columnTargetState(col)
    batchUpdateTodos(selectedArray, { state: st, done: st === 'done' })
    setSelectedIds(new Set())
  }

  const handleBatchDue = (due: string | undefined) => {
    if (!selectedArray.length) return
    batchUpdateTodos(selectedArray, { due })
    setSelectedIds(new Set())
    setBatchDueDate('')
  }

  const handleBatchDeleteConfirmed = () => {
    if (!selectedArray.length) return
    batchDeleteTodos(selectedArray)
    setSelectedIds(new Set())
    setConfirmBatchDel(false)
  }

  // Drag handlers
  const onCardDragStart = (e: DragEvent, todoId: string) => {
    setDragTodoId(todoId)
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData(TODO_BOARD_DRAG_MIME, todoId)
    e.dataTransfer.setData('text/plain', todoId)
  }
  const onColDragOver = (e: DragEvent, col: TodoBoardColumnId) => {
    if (!dragTodoId && !e.dataTransfer.types.includes(TODO_BOARD_DRAG_MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (dropCol !== col) setDropCol(col)
  }
  const onColDrop = (e: DragEvent, col: TodoBoardColumnId) => {
    if (!dragTodoId && !e.dataTransfer.types.includes(TODO_BOARD_DRAG_MIME)) return
    e.preventDefault()
    const id = e.dataTransfer.getData(TODO_BOARD_DRAG_MIME) || e.dataTransfer.getData('text/plain') || dragTodoId
    setDragTodoId(null)
    setDropCol(null)
    if (id) moveToColumn(id, col)
  }

  const columnOptions = TODO_BOARD_COLUMNS.map((c) => ({
    value: c,
    label: t(`todo.board.col.${c}`),
  }))

  const hideBoardProject = filter.project !== 'all' && filter.project !== 'no_project'

  const renderCardDue = (todo: TodoItem) => {
    if (editingDueId === todo.id) {
      return (
        <span className="tb-due-editor" onClick={(e) => e.stopPropagation()}>
          <input
            type="date"
            className="tb-due-date-input"
            value={todo.due ?? ''}
            autoFocus
            aria-label={t('todoDetail.due')}
            onChange={(e) => {
              const v = e.target.value.trim()
              updateTodo(todo.id, { due: v || undefined })
              setEditingDueId(null)
            }}
            onBlur={() => setEditingDueId(null)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setEditingDueId(null)
            }}
          />
          {todo.due && (
            <button
              type="button"
              className="tb-due-clear"
              aria-label={t('todoDetail.dueClear')}
              onMouseDown={(e) => {
                e.preventDefault()
                updateTodo(todo.id, { due: undefined })
                setEditingDueId(null)
              }}
            >
              <X size={11} aria-hidden />
            </button>
          )}
        </span>
      )
    }
    if (!todo.due) return null
    const compactDue = formatCompactTodoDue(todo.due, today, lang, {
      todayText: t('today.tl.dueShortToday'),
      overdueText: (n) => t('today.tl.dueShortOverdue', { n }),
    })
    const tone = todo.done && compactDue.tone === 'overdue' ? 'normal' : compactDue.tone
    return (
      <button
        type="button"
        className={cx('tb-due-inline', `is-${tone}`)}
        onClick={(e) => {
          e.stopPropagation()
          setEditingDueId(todo.id)
        }}
        title={t('todo.board.reschedule')}
        data-testid={`tb-due-${todo.id}`}
      >
        {compactDue.label}
      </button>
    )
  }

  const renderCard = (todo: TodoItem, col: TodoBoardColumnId) => {
    const checked = selectedIds.has(todo.id)
    const lp = longPress.bind(todo)
    const showProj = !hideBoardProject && Boolean(todo.project)
    const dueEl = renderCardDue(todo)
    const baseState = todoStateOf(todo)
    const activeSession = todo.activeSessionId
      ? sessions.find((s) => s.id === todo.activeSessionId && s.state !== 'archived')
      : undefined
    const hasBoundSession = Boolean(
      activeSession ||
      (!todo.done && todo.sessionIds?.length && (baseState === 'ready' || baseState === 'launching') &&
        todo.sessionIds.some((id) => sessions.some((s) => s.id === id && s.state !== 'archived'))),
    )
    const canLaunchHere = !hasBoundSession && !compact && !todo.done && TODO_LAUNCHABLE.includes(baseState) && baseState !== 'cancelled'
    const isHighPrio = !todo.done && todo.priority === 'high'
    const hasFoot = Boolean(dueEl || isHighPrio)
    const launchInEyebrow = canLaunchHere && !hasFoot
    const card = (
      <article
        key={todo.id}
        className={cx('tb-card', todo.done && 'is-done', checked && 'is-selected', dragTodoId === todo.id && 'is-dragging')}
        data-todo-id={todo.id}
        data-testid={`tb-card-${todo.id}`}
        draggable={!compact}
        onDragStart={(e) => onCardDragStart(e, todo.id)}
        onDragEnd={() => { setDragTodoId(null); setDropCol(null) }}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setCtxMenu({ todo, anchor: { kind: 'point', x: e.clientX, y: e.clientY } })
        }}
        {...lp}
      >
        {/* Zone 1: Quiet monochrome eyebrow (project folder + session chip / soft-square status tag / zero-shift hover start) */}
        <div className="tb-card-eyebrow">
          {!hideBoardProject ? (
            <span className="tb-card-proj" title={todo.project || t('docs.allTodos.project.noProject')}>
              <Folder size={12} strokeWidth={1.8} aria-hidden />
              <span className="clamp-1">{todo.project || t('docs.allTodos.project.noProject')}</span>
            </span>
          ) : (
            <span className="tb-card-proj" />
          )}
          <span className="tb-card-eyebrow-r">
            {hasBoundSession ? (
              <TodoSessionChip
                todo={todo}
                onOpenSession={(sid) => go('chat', sid)}
                hideStart
                compact={compact}
              />
            ) : (
              <>
                <span className={cx('tb-col-tag', launchInEyebrow && 'has-hover-swap')}>{t(`todo.board.col.${col}`)}</span>
                {launchInEyebrow && (
                  <TodoSessionChip
                    todo={todo}
                    onStart={() => setLaunchTodoId(todo.id)}
                    compact={compact}
                  />
                )}
              </>
            )}
          </span>
        </div>

        {/* Zone 2: Circular check + task title + hover menu */}
        <div className="tb-card-top">
          {batchMode ? (
            <input
              type="checkbox"
              className="tb-batch-cb"
              checked={checked}
              onChange={() => toggleSelect(todo.id)}
              aria-label={t('todo.board.selectItem', { text: todo.text })}
              data-testid={`tb-select-${todo.id}`}
            />
          ) : (
            <Check_
              checked={todo.done}
              priority={todo.done ? undefined : todo.priority}
              onChange={() => toggleTodo(todo.id)}
              label={todo.text}
            />
          )}
          <button
            type="button"
            className={cx('tb-card-title', todo.done && 'is-struck')}
            onClick={() => setDetailTodoId(todo.id)}
            data-testid={`tb-open-${todo.id}`}
          >
            {todo.text}
          </button>
          <button
            type="button"
            className="tb-card-more"
            aria-label={t('common.moreActions')}
            data-testid={`tb-more-${todo.id}`}
            onClick={(e) => {
              e.stopPropagation()
              setCtxMenu({ todo, anchor: { kind: 'rect', rect: e.currentTarget.getBoundingClientRect() } })
            }}
          >
            <MoreHorizontal size={14} aria-hidden />
          </button>
        </div>

        {/* Zone 3: Clean hairline footer (only rendered when there is real due/priority metadata — zero layout shift, zero dead bottom line) */}
        {hasFoot && (
          <div className="tb-card-foot">
            <div className="tb-card-foot-l">{dueEl}</div>
            <div className="tb-card-foot-r">
              {isHighPrio && <span className={cx('tb-card-prio', canLaunchHere && 'has-hover-swap')}>{t('todoLaunch.prio.high')}</span>}
              {canLaunchHere && (
                <TodoSessionChip
                  todo={todo}
                  onStart={() => setLaunchTodoId(todo.id)}
                  compact={compact}
                />
              )}
            </div>
          </div>
        )}
      </article>
    )
    if (!compact || batchMode) return card
    return (
      <SwipeActionRow
        key={todo.id}
        enabled
        actions={[
          {
            id: 'toggle',
            label: t(todo.done ? 'swipe.reopen' : 'swipe.done'),
            icon: <Check size={15} aria-hidden />,
            tone: 'ok',
            onSelect: () => toggleTodo(todo.id),
          },
          {
            id: 'delete',
            label: t('swipe.delete'),
            icon: <Trash2 size={15} aria-hidden />,
            tone: 'danger',
            onSelect: () => deleteTodo(todo.id),
          },
        ]}
      >
        {card}
      </SwipeActionRow>
    )
  }

  return (
    <div className={cx('tb-root', compact && 'is-compact')} data-testid="todo-board">
      {/* Quick Add Bar */}
      <form className="tb-quick-add" onSubmit={createFromBar} data-testid="tb-quick-add">
        <div className="tb-quick-input-wrap">
          <Plus size={15} className="tb-quick-ic" aria-hidden />
          <input
            ref={quickInputRef}
            type="text"
            className="tb-quick-input"
            value={newText}
            onChange={(e) => setNewText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && isImeEvent(e)) {
                e.preventDefault()
              }
            }}
            placeholder={t('todo.board.addPh')}
            aria-label={t('todo.board.addPh')}
            data-testid="tb-quick-input"
          />
        </div>
        <div className="tb-quick-extras">
          <input
            type="date"
            className="tb-quick-date"
            value={newDue}
            onChange={(e) => setNewDue(e.target.value)}
            aria-label={t('todoDetail.due')}
            title={t('todoDetail.due')}
          />
          <SelectField
            variant="compact"
            className="tb-quick-sel"
            value={newPrio}
            ariaLabel={t('todoDetail.prio')}
            sheetTitle={t('todoDetail.prio')}
            options={[
              { value: '', label: t('todo.board.prioAny') },
              { value: 'high', label: t('todoLaunch.prio.high') },
              { value: 'medium', label: t('todoLaunch.prio.medium') },
              { value: 'low', label: t('todoLaunch.prio.low') },
            ]}
            onChange={(v) => setNewPrio(v as '' | NonNullable<TodoItem['priority']>)}
          />
          {projects.length > 0 && (
            <SelectField
              variant="compact"
              className="tb-quick-sel"
              value={newProject}
              ariaLabel={t('docs.allTodos.projectLabel')}
              sheetTitle={t('docs.allTodos.projectLabel')}
              options={[
                { value: '', label: t('docs.allTodos.project.noProject') },
                ...projects.map((p) => ({ value: p.key, label: p.label })),
              ]}
              onChange={setNewProject}
            />
          )}
          <Button type="submit" size="sm" variant="primary" disabled={!newText.trim()} data-testid="tb-quick-submit">
            {t('home.todos.addBtn')}
          </Button>
        </div>
      </form>

      {/* Toolbar: Filters + View Mode + Batch Toggle */}
      <div className="tb-toolbar">
        <div className="tb-filters">
          <div className="tb-search-wrap">
            <Search size={13} aria-hidden />
            <input
              type="search"
              className="tb-search-input"
              value={filter.query}
              onChange={(e) => setFilter((f) => ({ ...f, query: e.target.value }))}
              placeholder={t('docs.allTodos.searchPh')}
              aria-label={t('docs.allTodos.searchPh')}
              data-testid="tb-search-input"
            />
          </div>

          <SelectField
            variant="compact"
            className="tb-filter-sel"
            value={filter.project}
            ariaLabel={t('docs.allTodos.projectLabel')}
            sheetTitle={t('docs.allTodos.projectLabel')}
            options={[
              { value: 'all', label: t('docs.allTodos.project.all') },
              { value: 'no_project', label: t('docs.allTodos.project.noProject') },
              ...projects.map((p) => ({ value: p.key, label: p.label, meta: String(p.openCount) })),
            ]}
            onChange={(v) => setFilter((f) => ({ ...f, project: v }))}
          />

          <SelectField
            variant="compact"
            className="tb-filter-sel"
            value={filter.priority}
            ariaLabel={t('todoDetail.prio')}
            sheetTitle={t('todoDetail.prio')}
            options={[
              { value: 'all', label: t('todo.board.prioAll') },
              { value: 'high', label: t('todoLaunch.prio.high') },
              { value: 'medium', label: t('todoLaunch.prio.medium') },
              { value: 'low', label: t('todoLaunch.prio.low') },
            ]}
            onChange={(v) => setFilter((f) => ({ ...f, priority: v as TodoBoardPrioFilter }))}
          />

          <SelectField
            variant="compact"
            className="tb-filter-sel"
            value={filter.due}
            ariaLabel={t('docs.allTodos.dueLabel')}
            sheetTitle={t('docs.allTodos.dueLabel')}
            options={[
              { value: 'all', label: t('docs.allTodos.due.all') },
              { value: 'overdue', label: t('docs.allTodos.due.overdue') },
              { value: 'today', label: t('docs.allTodos.due.today') },
              { value: 'week', label: t('docs.allTodos.due.week') },
              { value: 'undated', label: t('docs.allTodos.due.undated') },
            ]}
            onChange={(v) => setFilter((f) => ({ ...f, due: v as TodoBoardDueFilter }))}
          />

          {filter.mode === 'list' && (
            <SelectField
              variant="compact"
              className="tb-filter-sel"
              value={filter.status}
              ariaLabel={t('docs.allTodos.statusLabel')}
              sheetTitle={t('docs.allTodos.statusLabel')}
              options={[
                { value: 'all', label: t('docs.allTodos.status.all') },
                ...columnOptions,
              ]}
              onChange={(v) => setFilter((f) => ({ ...f, status: v as TodoBoardStatusFilter }))}
            />
          )}

          {isFiltered && (
            <Button
              size="sm"
              variant="ghost"
              icon={RotateCcw}
              onClick={() => setFilter((prev) => ({ ...DEFAULT_TODO_BOARD_FILTER, mode: prev.mode }))}
              data-testid="tb-reset-filters"
            >
              {t('docs.allTodos.reset')}
            </Button>
          )}
        </div>

        <div className="tb-toolbar-right">
          <Button
            size="sm"
            variant={batchMode ? 'primary' : 'ghost'}
            icon={CheckSquare}
            onClick={() => {
              setBatchMode((m) => {
                if (m) setSelectedIds(new Set())
                return !m
              })
            }}
            data-testid="tb-batch-toggle"
          >
            {t('todo.board.batch')}
          </Button>
          <div className="tb-mode-seg" role="group" aria-label={t('todo.board.modeLabel')}>
            <button
              type="button"
              className={cx('tb-mode-btn', filter.mode === 'list' && 'active')}
              aria-pressed={filter.mode === 'list'}
              onClick={() => setFilter((f) => ({ ...f, mode: 'list' }))}
              data-testid="tb-mode-list"
            >
              <List size={13} aria-hidden />
              <span>{t('todo.board.mode.list')}</span>
            </button>
            <button
              type="button"
              className={cx('tb-mode-btn', filter.mode === 'kanban' && 'active')}
              aria-pressed={filter.mode === 'kanban'}
              onClick={() => setFilter((f) => ({ ...f, mode: 'kanban', status: 'all' }))}
              data-testid="tb-mode-kanban"
            >
              <Columns3 size={13} aria-hidden />
              <span>{t('todo.board.mode.kanban')}</span>
            </button>
          </div>
          {!compact && (
            <button
              type="button"
              className="tb-source-doc-btn"
              onClick={() => go('docs', 'inbox/tasks')}
              title={t('todo.board.openSourceDoc')}
              aria-label={t('todo.board.openSourceDoc')}
              data-testid="tb-open-source-doc"
            >
              <FileText size={14} aria-hidden />
            </button>
          )}
        </div>
      </div>

      {/* Batch Action Bar */}
      {(batchMode || selectedArray.length > 0) && (
        <div className="tb-batch-bar" role="region" aria-label={t('todo.board.batch')} data-testid="tb-batch-bar">
          <div className="tb-batch-left">
            <Button size="sm" variant="ghost" onClick={selectAllVisible} data-testid="tb-batch-select-all">
              {selectedArray.length === visibleTodos.length && visibleTodos.length > 0
                ? t('todo.board.deselectAll')
                : t('todo.board.selectAll', { n: visibleTodos.length })}
            </Button>
            <span className="tb-batch-count">
              {t('todo.board.selectedCount', { n: selectedArray.length })}
            </span>
          </div>
          {selectedArray.length > 0 && (
            <div className="tb-batch-actions">
              <Button size="sm" variant="primary" onClick={() => handleBatchMove('done')} data-testid="tb-batch-done">
                {t('todo.board.batchDone')}
              </Button>
              <SelectField
                variant="compact"
                className="tb-batch-sel"
                value=""
                ariaLabel={t('todo.board.batchMove')}
                sheetTitle={t('todo.board.batchMove')}
                options={[
                  { value: '', label: t('todo.board.batchMove') },
                  ...columnOptions,
                ]}
                onChange={(v) => { if (v) handleBatchMove(v as TodoBoardColumnId) }}
              />
              <Button size="sm" variant="ghost" onClick={() => handleBatchDue(today)}>
                {t('todo.ctx.dueToday')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => handleBatchDue(tomorrow)}>
                {t('todo.ctx.dueTomorrow')}
              </Button>
              <input
                type="date"
                className="tb-batch-date"
                value={batchDueDate}
                aria-label={t('todo.board.batchDue')}
                onChange={(e) => {
                  setBatchDueDate(e.target.value)
                  if (e.target.value) handleBatchDue(e.target.value)
                }}
              />
              <Button
                size="sm"
                variant="danger"
                icon={Trash2}
                onClick={() => setConfirmBatchDel(true)}
                data-testid="tb-batch-delete"
              >
                {t('todo.board.batchDelete')}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Main Content: Kanban or List */}
      {filter.mode === 'kanban' ? (
        <div className="tb-kanban" data-testid="tb-kanban">
          {TODO_BOARD_COLUMNS.map((col) => {
            const items = columns[col]
            return (
              <section
                key={col}
                className={cx('tb-col', `is-${col}`, dropCol === col && 'is-drop-target')}
                data-col={col}
                data-testid={`tb-col-${col}`}
                aria-label={t(`todo.board.col.${col}`)}
                onDragOver={(e) => onColDragOver(e, col)}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropCol(null)
                }}
                onDrop={(e) => onColDrop(e, col)}
              >
                <header className="tb-col-head">
                  <span className="tb-col-dot" aria-hidden />
                  <h2 className="tb-col-title">{t(`todo.board.col.${col}`)}</h2>
                  <span className="tb-col-count">{items.length}</span>
                </header>

                <div className="tb-col-list">
                  {items.length === 0 ? (
                    <div className="tb-col-empty">{t('todo.board.colEmpty')}</div>
                  ) : (
                    items.map((todo) => renderCard(todo, col))
                  )}
                </div>

                {columnAdding === col ? (
                  <div className="tb-col-add-form">
                    <input
                      type="text"
                      className="tb-col-add-input"
                      autoFocus
                      value={columnDraft}
                      onChange={(e) => setColumnDraft(e.target.value)}
                      placeholder={t('todo.board.addPh')}
                      onKeyDown={(e) => {
                        if (isImeEvent(e)) return
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          createInColumn(col)
                        } else if (e.key === 'Escape') {
                          setColumnAdding(null)
                          setColumnDraft('')
                        }
                      }}
                      onBlur={() => {
                        if (columnDraft.trim()) createInColumn(col)
                        else setColumnAdding(null)
                      }}
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    className="tb-col-add-btn"
                    onClick={() => {
                      setColumnAdding(col)
                      setColumnDraft('')
                    }}
                  >
                    <Plus size={13} aria-hidden />
                    <span>{t('todo.board.addInCol')}</span>
                  </button>
                )}
              </section>
            )
          })}
        </div>
      ) : (
        <div className="tb-list" data-testid="tb-list">
          {visibleTodos.length === 0 ? (
            <div className="tb-empty">{t('docs.query.empty')}</div>
          ) : (
            visibleTodos.map((todo) => {
              const projKey = todoProjectKeyOf(todo)
              return (
                <TodoRow
                  key={todo.id}
                  as="div"
                  todo={todo}
                  today={today}
                  phone={Boolean(compact)}
                  variant="list"
                  hideProject={hideBoardProject}
                  onClickProject={projKey ? () => setFilter((f) => ({ ...f, project: projKey })) : undefined}
                  batchMode={batchMode}
                  selected={selectedIds.has(todo.id)}
                  onToggleSelect={() => toggleSelect(todo.id)}
                  onToggle={() => handleListToggle(todo)}
                  onOpenDetail={() => setDetailTodoId(todo.id)}
                  onStart={!todo.done ? () => setLaunchTodoId(todo.id) : undefined}
                  onOpenSession={(sid) => go('chat', sid)}
                  onDelete={() => handleDeleteTodo(todo.id)}
                  onOpenMenu={(anchor) => setCtxMenu({ todo, anchor })}
                  swipeEnabled={Boolean(compact)}
                  testId={`tb-list-row-${todo.id}`}
                />
              )
            })
          )}
        </div>
      )}

      {/* Detail Sheet */}
      {detailTodo && (
        <TodoDetailSheet
          open={true}
          todo={detailTodo}
          onClose={() => setDetailTodoId(null)}
          onStart={!detailTodo.done ? () => setLaunchTodoId(detailTodo.id) : undefined}
          onOpenSession={(sid) => { setDetailTodoId(null); go('chat', sid) }}
          onOpenDoc={(path) => { setDetailTodoId(null); go('docs', path) }}
        />
      )}

      {/* Launch Popover */}
      {launchTodo && (
        <TodoLaunchPopover
          open={true}
          todo={launchTodo}
          onClose={() => setLaunchTodoId(null)}
          onLaunched={(res) => {
            setLaunchTodoId(null)
            go('chat', res.sessionId)
          }}
        />
      )}

      {/* Context Menu */}
      <ContextMenu
        open={Boolean(ctxMenu)}
        anchor={ctxMenu?.anchor ?? null}
        title={ctxMenu?.todo.text}
        onClose={() => setCtxMenu(null)}
        items={ctxMenu ? buildTodoContextMenu(ctxMenu.todo, {
          t,
          onToggle: (item) => handleListToggle(item),
          onEditDetail: (item) => setDetailTodoId(item.id),
          onLaunch: (item) => setLaunchTodoId(item.id),
          onOpenSession: (sid) => go('chat', sid),
          onSetDue: (item, due) => {
            updateTodo(item.id, { due })
            toast(t(due ? 'todo.toast.dueUpdated' : 'todo.toast.dueCleared'), { tone: 'ok' })
          },
          onOpenDoc: (path) => go('docs', path),
          onDelete: (item) => handleDeleteTodo(item.id),
          onToast: toast,
        }) : []}
      />

      {/* Batch Delete Confirmation */}
      <ConfirmDialog
        open={confirmBatchDel}
        danger
        title={t('todo.board.batchDelTitle', { n: selectedArray.length })}
        body={t('todo.board.batchDelBody', { n: selectedArray.length })}
        confirmLabel={t('todo.board.batchDelete')}
        onConfirm={handleBatchDeleteConfirmed}
        onClose={() => setConfirmBatchDel(false)}
      />
    </div>
  )
}
