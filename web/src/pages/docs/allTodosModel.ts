// Pure filtering, project-collection, and sorting helpers for the All Todos panel.
import type { TodoItem } from '../../data/types'

export type TodoStatusFilter = 'open' | 'done' | 'all'
export type TodoDueFilter = 'all' | 'today' | 'week' | 'overdue' | 'undated'

export interface AllTodosFilter {
  status: TodoStatusFilter
  /** `'all'` | `'has_project'` | `'no_project'` | specific project key (`projectPath` or `project`). */
  project: string
  due: TodoDueFilter
  query: string
}

export interface TodoProjectOption {
  /** Stable filter key (`projectPath` when resolved, else `project`). */
  key: string
  /** Display label. */
  label: string
  openCount: number
  totalCount: number
}

export const DEFAULT_ALL_TODOS_FILTER: AllTodosFilter = {
  status: 'open',
  project: 'all',
  due: 'all',
  query: '',
}

const PRIO_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 }

/** True when a todo belongs to a project (via owning project doc, derived `projectPath`, or `@project(…)` tag). */
export function hasTodoProject(todo: TodoItem): boolean {
  return Boolean(todo.projectPath || todo.project?.trim())
}

/** Collect distinct projects present across `todos`, sorted alphabetically by label. */
export function collectTodoProjects(todos: readonly TodoItem[]): TodoProjectOption[] {
  const byKey = new Map<string, TodoProjectOption>()
  for (const todo of todos) {
    const key = todo.projectPath || todo.project?.trim()
    if (!key) continue
    const label = todo.project?.trim() || todo.projectPath?.split('/').pop() || key
    const cur = byKey.get(key)
    if (cur) {
      cur.totalCount += 1
      if (!todo.done) cur.openCount += 1
    } else {
      byKey.set(key, { key, label, openCount: todo.done ? 0 : 1, totalCount: 1 })
    }
  }
  return Array.from(byKey.values()).sort((a, b) => a.label.localeCompare(b.label))
}

function addDaysYmd(ymdStr: string, days: number): string {
  const [y, m, d] = ymdStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + days))
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`
}

function matchesProjectFilter(todo: TodoItem, projectFilter: string): boolean {
  if (projectFilter === 'all') return true
  if (projectFilter === 'has_project') return hasTodoProject(todo)
  if (projectFilter === 'no_project') return !hasTodoProject(todo)
  if (todo.projectPath === projectFilter) return true
  if (todo.projectAncestors?.includes(projectFilter)) return true
  if (todo.project?.trim() === projectFilter) return true
  return false
}

function matchesDueFilter(todo: TodoItem, dueFilter: TodoDueFilter, today: string): boolean {
  if (dueFilter === 'all') return true
  if (dueFilter === 'undated') return !todo.due
  if (!todo.due) return false
  if (dueFilter === 'today') return todo.due === today
  if (dueFilter === 'overdue') return todo.due < today && !todo.done
  if (dueFilter === 'week') {
    const weekEnd = addDaysYmd(today, 7)
    return todo.due >= today && todo.due <= weekEnd
  }
  return true
}

/** Filter and sort todos for the All Todos view (open first, earliest due first, high priority first). */
export function filterAllTodos(todos: readonly TodoItem[], filter: AllTodosFilter, today: string): TodoItem[] {
  const q = filter.query.trim().toLowerCase()
  const out = todos.filter((todo) => {
    if (filter.status === 'open' && todo.done) return false
    if (filter.status === 'done' && !todo.done) return false
    if (!matchesProjectFilter(todo, filter.project)) return false
    if (!matchesDueFilter(todo, filter.due, today)) return false
    if (q) {
      const hay = `${todo.text} ${todo.project ?? ''} ${todo.projectPath ?? ''} ${todo.doc?.path ?? ''}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
  return [...out].sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1
    const ad = a.due ?? '9999-99-99'
    const bd = b.due ?? '9999-99-99'
    if (ad !== bd) return ad < bd ? -1 : 1
    return (PRIO_RANK[a.priority ?? 'low'] ?? 2) - (PRIO_RANK[b.priority ?? 'low'] ?? 2)
  })
}
