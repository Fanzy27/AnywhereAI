/**
 * Shared ContextMenu builder for Todo items (Desktop right-click / `⋯` + Mobile long-press Bottom ActionSheet).
 * Every item executes a real mutation or navigation with zero placeholders.
 */
import { Calendar, CalendarOff, CheckCircle2, Circle, Copy, ExternalLink, FileText, MessageCircle, Play, Trash2 } from 'lucide-react'
import type { TodoItem } from '../../data/types'
import { ymd } from '../../lib/clock'
import { copyText } from '../../lib/clipboard'
import type { ContextMenuEntry } from '../../ui'

export interface TodoMenuHandlers {
  t: (key: string, params?: Record<string, string | number>) => string
  onToggle: (todo: TodoItem) => void
  onEditDetail?: (todo: TodoItem) => void
  onLaunch?: (todo: TodoItem) => void
  onOpenSession?: (sessionId: string) => void
  onSetDue: (todo: TodoItem, due: string | undefined) => void
  onOpenDoc?: (path: string) => void
  onDelete: (todo: TodoItem) => void
  onToast?: (text: string, opts?: { tone?: 'default' | 'ok' | 'danger' }) => void
}

export function buildTodoContextMenu(todo: TodoItem, h: TodoMenuHandlers): ContextMenuEntry[] {
  const { t } = h
  const today = ymd(0)
  const tomorrow = ymd(1)
  const docTarget = todo.detailDoc ?? todo.doc?.path

  const items: ContextMenuEntry[] = [
    {
      id: 'toggle',
      label: t(todo.done ? 'todo.ctx.markUndone' : 'todo.ctx.markDone'),
      icon: todo.done ? <Circle size={14} aria-hidden /> : <CheckCircle2 size={14} aria-hidden />,
      onSelect: () => h.onToggle(todo),
    },
  ]

  if (h.onEditDetail) {
    items.push({
      id: 'edit-detail',
      label: t('todo.ctx.editDetail'),
      icon: <FileText size={14} aria-hidden />,
      onSelect: () => h.onEditDetail!(todo),
    })
  }

  if (todo.activeSessionId && h.onOpenSession) {
    items.push({
      id: 'open-session',
      label: t('todo.ctx.openSession'),
      icon: <MessageCircle size={14} aria-hidden />,
      onSelect: () => h.onOpenSession!(todo.activeSessionId!),
    })
  } else if (!todo.done && h.onLaunch) {
    items.push({
      id: 'launch',
      label: t('todo.ctx.launch'),
      icon: <Play size={14} aria-hidden />,
      onSelect: () => h.onLaunch!(todo),
    })
  }

  items.push({ kind: 'separator' })

  if (todo.due !== today) {
    items.push({
      id: 'due-today',
      label: t('todo.ctx.dueToday'),
      icon: <Calendar size={14} aria-hidden />,
      onSelect: () => h.onSetDue(todo, today),
    })
  }
  if (todo.due !== tomorrow) {
    items.push({
      id: 'due-tomorrow',
      label: t('todo.ctx.dueTomorrow'),
      icon: <Calendar size={14} aria-hidden />,
      onSelect: () => h.onSetDue(todo, tomorrow),
    })
  }
  if (todo.due) {
    items.push({
      id: 'due-clear',
      label: t('todo.ctx.dueClear'),
      icon: <CalendarOff size={14} aria-hidden />,
      onSelect: () => h.onSetDue(todo, undefined),
    })
  }

  items.push({ kind: 'separator' })

  if (docTarget && h.onOpenDoc) {
    items.push({
      id: 'open-doc',
      label: t('todo.ctx.openDoc'),
      icon: <ExternalLink size={14} aria-hidden />,
      onSelect: () => h.onOpenDoc!(docTarget),
    })
  }

  items.push({
    id: 'copy-text',
    label: t('todo.ctx.copy'),
    icon: <Copy size={14} aria-hidden />,
    onSelect: () => {
      void copyText(todo.text).then((ok) => {
        h.onToast?.(ok ? t('todo.ctx.copied') : todo.text)
      })
    },
  })

  items.push(
    { kind: 'separator' },
    {
      id: 'delete',
      label: t('todo.ctx.delete'),
      icon: <Trash2 size={14} aria-hidden />,
      danger: true,
      onSelect: () => h.onDelete(todo),
    },
  )

  return items
}
