/**
 * Pure presentation model for the unified TodoRow component ("2+1 information budget"):
 *   - Title stays 100% pure text (never polluted with inline `[详情]` or linked-doc pills).
 *   - Up to 2 quiet plain-text metadata items on a sub-line (project + compact due date);
 *     omitted completely when empty or contextually redundant (`hideProject`).
 *   - Priority is communicated through the checkbox ring (never an extra text Pill).
 */
import type { Lang, TodoItem } from '../../data/types.ts'
import { formatCompactTodoDue, splitTodoDisplay, type CompactDueDisplay } from '../../pages/today/todayModel.ts'

export interface TodoRowViewInput {
  todo: Pick<TodoItem, 'text' | 'due' | 'done' | 'priority' | 'project' | 'projectPath'>
  today: string
  lang: Lang
  hideProject?: boolean
  resolvedProjectLabel?: string
  splitSubtitle?: boolean
  labels: {
    todayText: string
    overdueText: (days: number) => string
  }
}

export interface TodoRowView {
  title: string
  subtitle?: string
  projectLabel?: string
  due: CompactDueDisplay | null
  overdue: boolean
  priority?: TodoItem['priority']
}

export function buildTodoRowView(input: TodoRowViewInput): TodoRowView {
  const { todo, today, lang, hideProject = false, resolvedProjectLabel, splitSubtitle = false, labels } = input
  const split = splitSubtitle ? splitTodoDisplay(todo.text) : { title: todo.text.trim() || todo.text }

  const rawProj = resolvedProjectLabel?.trim()
    || todo.project?.trim()
    || (todo.projectPath ? todo.projectPath.split('/').pop() : undefined)
  const projectLabel = hideProject || !rawProj ? undefined : rawProj

  const overdue = Boolean(todo.due && todo.due < today && !todo.done)
  let due: CompactDueDisplay | null = null
  if (todo.due) {
    const formatted = formatCompactTodoDue(todo.due, today, lang, labels)
    // Completed todos should never scream overdue in red
    due = todo.done && formatted.tone === 'overdue'
      ? { ...formatted, tone: 'normal', daysLate: 0 }
      : formatted
  }

  return {
    title: split.title,
    subtitle: split.subtitle,
    projectLabel,
    due,
    overdue,
    priority: todo.done ? undefined : todo.priority,
  }
}
