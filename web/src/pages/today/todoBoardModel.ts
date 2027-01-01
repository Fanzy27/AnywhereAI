// Pure model for the Todo Board (Kanban + List, drag-drop column mapping, persisted filters, sorting).
import type { Session, TodoItem, TodoState } from '../../data/types'
import { deriveTodoState, todoStateOf } from '../../lib/todoLaunchCore'

export type TodoPriority = NonNullable<TodoItem['priority']>

export type TodoBoardColumnId = 'open' | 'in_progress' | 'review' | 'done'
export type TodoBoardMode = 'kanban' | 'list'
export type TodoBoardDueFilter = 'all' | 'overdue' | 'today' | 'week' | 'undated'
export type TodoBoardPrioFilter = 'all' | TodoPriority
export type TodoBoardStatusFilter = 'all' | TodoBoardColumnId

export const TODO_BOARD_COLUMNS: readonly TodoBoardColumnId[] = ['open', 'in_progress', 'review', 'done']

export interface TodoBoardFilter {
  query: string
  project: string // 'all' | 'no_project' | <projectKey>
  priority: TodoBoardPrioFilter
  due: TodoBoardDueFilter
  status: TodoBoardStatusFilter
  mode: TodoBoardMode
}

export const DEFAULT_TODO_BOARD_FILTER: TodoBoardFilter = {
  query: '',
  project: 'all',
  priority: 'all',
  due: 'all',
  status: 'all',
  mode: 'list',
}

const STORAGE_KEY = 'aa_todo_board_filter_v1'

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null
  } catch {
    return null
  }
}

export function loadTodoBoardFilter(storage: StorageLike | null = defaultStorage()): TodoBoardFilter {
  if (!storage) return DEFAULT_TODO_BOARD_FILTER
  try {
    const raw = storage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_TODO_BOARD_FILTER
    const p = JSON.parse(raw) as Partial<TodoBoardFilter>
    return {
      query: typeof p.query === 'string' ? p.query : '',
      project: typeof p.project === 'string' && p.project ? p.project : 'all',
      priority: p.priority === 'high' || p.priority === 'medium' || p.priority === 'low' ? p.priority : 'all',
      due: p.due === 'overdue' || p.due === 'today' || p.due === 'week' || p.due === 'undated' ? p.due : 'all',
      status: p.status === 'open' || p.status === 'in_progress' || p.status === 'review' || p.status === 'done' ? p.status : 'all',
      mode: p.mode === 'kanban' ? 'kanban' : 'list',
    }
  } catch {
    return DEFAULT_TODO_BOARD_FILTER
  }
}

export function saveTodoBoardFilter(filter: TodoBoardFilter, storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(filter))
  } catch {
    // ignore storage quota / private mode
  }
}

/** Resolve live lifecycle state for a todo (taking an active non-archived session into account). */
export function effectiveTodoState(todo: TodoItem, sessions: readonly Session[]): TodoState {
  const base = todoStateOf(todo)
  if (todo.done || base === 'done' || base === 'cancelled') return base
  const active = todo.activeSessionId
    ? sessions.find((s) => s.id === todo.activeSessionId && s.state !== 'archived')
    : undefined
  if (!active) return base
  if (active.state === 'idle' && base === 'launching' && !active.lastTurnReason) return base
  return deriveTodoState(active.state, base)
}

/** Map a TodoItem (+ live sessions) into one of the 4 Kanban board columns. */
export function todoColumnOf(todo: TodoItem, sessions: readonly Session[] = []): TodoBoardColumnId {
  const st = effectiveTodoState(todo, sessions)
  if (todo.done || st === 'done') return 'done'
  if (st === 'review') return 'review'
  if (st === 'ready' || st === 'launching' || st === 'running' || st === 'waiting_user' || st === 'blocked' || st === 'failed') {
    return 'in_progress'
  }
  return 'open'
}

/** Target `TodoState` written to Markdown when moving/dropping a card into a Kanban column. */
export function columnTargetState(col: TodoBoardColumnId): TodoState {
  switch (col) {
    case 'open': return 'open'
    case 'in_progress': return 'running'
    case 'review': return 'review'
    case 'done': return 'done'
  }
}

export function todoProjectKeyOf(todo: TodoItem): string | null {
  return todo.projectPath ?? (todo.project?.trim() ? todo.project.trim() : null)
}

export interface BoardProjectOption {
  key: string
  label: string
  openCount: number
}

export function collectBoardProjects(todos: readonly TodoItem[]): BoardProjectOption[] {
  const map = new Map<string, BoardProjectOption>()
  for (const t of todos) {
    const key = todoProjectKeyOf(t)
    if (!key) continue
    const existing = map.get(key)
    const label = t.project?.trim() || key.split('/').pop() || key
    if (existing) {
      if (!t.done) existing.openCount += 1
      if (t.project?.trim() && existing.label === key) existing.label = t.project.trim()
    } else {
      map.set(key, { key, label, openCount: t.done ? 0 : 1 })
    }
  }
  return [...map.values()].sort((a, b) => b.openCount - a.openCount || a.label.localeCompare(b.label))
}

function addDaysYmd(ymdStr: string, days: number): string {
  const [y, m, d] = ymdStr.split('-').map(Number)
  const dt = new Date(y || 2026, (m || 1) - 1, (d || 1) + days)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

const PRIO_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 }

export function filterAndSortBoardTodos(
  todos: readonly TodoItem[],
  sessions: readonly Session[],
  filter: TodoBoardFilter,
  todayYmd: string,
  heldIds?: ReadonlySet<string>,
): TodoItem[] {
  const q = filter.query.trim().toLowerCase()
  const weekEnd = addDaysYmd(todayYmd, 7)

  const filtered = todos.filter((todo) => {
    const held = Boolean(heldIds?.has(todo.id))
    const col = todoColumnOf(todo, sessions)
    if (filter.status !== 'all' && !held && col !== filter.status) return false

    if (filter.priority !== 'all' && todo.priority !== filter.priority) return false

    const pKey = todoProjectKeyOf(todo)
    if (filter.project === 'no_project' && pKey !== null) return false
    if (filter.project !== 'all' && filter.project !== 'no_project' && pKey !== filter.project) return false

    if (filter.due === 'overdue' && (!todo.due || todo.due >= todayYmd || (todo.done && !held))) return false
    if (filter.due === 'today' && todo.due !== todayYmd) return false
    if (filter.due === 'week' && (!todo.due || todo.due > weekEnd)) return false
    if (filter.due === 'undated' && Boolean(todo.due)) return false

    if (q) {
      const hay = `${todo.text} ${todo.project ?? ''} ${todo.notes ?? ''} ${todo.doc?.path ?? ''}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })

  return [...filtered].sort((a, b) => {
    const pa = a.priority ? PRIO_RANK[a.priority] ?? 3 : 3
    const pb = b.priority ? PRIO_RANK[b.priority] ?? 3 : 3
    if (pa !== pb) return pa - pb
    if (a.due && b.due && a.due !== b.due) return a.due.localeCompare(b.due)
    if (a.due && !b.due) return -1
    if (!a.due && b.due) return 1
    return a.text.localeCompare(b.text)
  })
}

export function groupTodosByColumn(
  todos: readonly TodoItem[],
  sessions: readonly Session[],
): Record<TodoBoardColumnId, TodoItem[]> {
  const grouped: Record<TodoBoardColumnId, TodoItem[]> = {
    open: [],
    in_progress: [],
    review: [],
    done: [],
  }
  for (const todo of todos) {
    grouped[todoColumnOf(todo, sessions)].push(todo)
  }
  return grouped
}

/**
 * Prune held list-toggle IDs so deleted todos never leak and unchecked/reverted todos that
 * once again satisfy the active status/overdue filter naturally are immediately released.
 * Returns the original Set reference when unchanged to avoid redundant React re-renders.
 */
export function pruneBoardHeldIds(
  heldIds: Set<string>,
  todos: readonly TodoItem[],
  sessions: readonly Session[],
  filter: Pick<TodoBoardFilter, 'status' | 'due'>,
): Set<string> {
  if (heldIds.size === 0) return heldIds
  const byId = new Map<string, TodoItem>()
  for (const t of todos) byId.set(t.id, t)
  let changed = false
  const next = new Set<string>()
  for (const id of heldIds) {
    const todo = byId.get(id)
    if (!todo) {
      changed = true
      continue
    }
    const matchesStatus = filter.status === 'all' || todoColumnOf(todo, sessions) === filter.status
    const matchesOverdue = filter.due !== 'overdue' || !todo.done
    if (matchesStatus && matchesOverdue) {
      changed = true
      continue
    }
    next.add(id)
  }
  return changed ? next : heldIds
}
