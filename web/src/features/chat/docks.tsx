/**
 * Composer-slot furniture around chat: queued messages, the read-only notice, the todo strip — plus the
 * legacy dock names. `QuestionDock` / `ApprovalDock` / `GenericPendingDock` are thin aliases over the ONE
 * decision implementation in `decisionCards.tsx` (kept for the presentation script and older callers);
 * there is no second visual/interaction path here anymore.
 */
import { useState } from 'react'
import { CornerDownRight } from 'lucide-react'
import { Check, Lock, Pencil, Trash2 } from '../../ui/icons'
import type { TodoItem } from '../../data/types'
import { useT } from '../../lib/i18n'
import type { ApprovalDecision, ApprovalNode, QuestionNode } from '../../lib/agentEvents'
import { useTodoLaunch } from '../../lib/todoSessions'
import { TodoSessionChip } from '../todo-launch'
import { Button } from '../../ui'
import type { QueuedMsg } from './useChatRuns'
import { DecisionPanel, type DecisionHandlers, type DockUi } from './decisionCards'
import './chat-ext.css'

export type { DockUi } from './decisionCards'

/** Takes over the composer slot while the agent waits for a decision. Alias → `DecisionPanel` (surface `dock`). */
export function ApprovalDock({ node, onDecide, disabledReason, ui }: {
  node: ApprovalNode
  onDecide: (decision: ApprovalDecision, optionId?: string, message?: string) => void
  disabledReason?: string
  ui?: DockUi
}) {
  const handlers: DecisionHandlers = { decide: (_node, decision, optionId, message) => onDecide(decision, optionId, message), ui: () => ui }
  return <DecisionPanel item={{ kind: 'approval', id: node.id, at: node.at, node }} surface="dock" handlers={handlers} disabledReason={disabledReason} />
}

/** `onAnswer(labels, ids)`: `labels` maps question id -> chosen option label (or free text); `ids` -> chosen option id (or free text). Demo uses labels, live mode ids. */
export function QuestionDock({ node, onAnswer, disabledReason, ui }: {
  node: QuestionNode
  onAnswer: (labels: Record<string, string>, ids: Record<string, string>) => void
  disabledReason?: string
  ui?: DockUi
}) {
  const handlers: DecisionHandlers = { answer: (_node, labels, ids) => onAnswer(labels, ids), ui: () => ui }
  return <DecisionPanel item={{ kind: 'question', id: node.id, at: node.at, node }} surface="dock" handlers={handlers} disabledReason={disabledReason} />
}

/** A pending request this client cannot answer: the same panel, pointing at the device. */
export function GenericPendingDock({ id, ui }: { id: string; ui?: DockUi }) {
  return <DecisionPanel item={{ kind: 'unknown', id }} surface="dock" handlers={{ ui: () => ui }} />
}

/** Queued messages: edit, remove, or send into the running turn as guidance. */
export function QueueDock({ items, canSteer, onEdit, onRemove, onSteer }: { items: QueuedMsg[]; canSteer: boolean; onEdit: (id: string, text: string) => void; onRemove: (id: string) => void; onSteer: (id: string) => void }) {
  const t = useT()
  const [editing, setEditing] = useState<string | null>(null)
  const [val, setVal] = useState('')
  if (!items.length) return null
  return (
    <ul className="cx-queue" aria-label={t('cx.queue.label', { n: items.length })}>
      {items.map((q) => (
        <li key={q.id} className="cx-queue-row">
          <CornerDownRight size={14} aria-hidden className="faint" />
          {editing === q.id
            ? <input className="input cx-queue-edit" autoFocus value={val} aria-label={t('cx.queue.edit')} onChange={(e) => setVal(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    const next = val.trim()
                    if (next && next !== q.text) onEdit(q.id, next)
                    setEditing(null)
                  }
                  if (e.key === 'Escape') setEditing(null)
                }}
                onBlur={() => {
                  const next = val.trim()
                  if (next && next !== q.text) onEdit(q.id, next)
                  setEditing(null)
                }} />
            : <span className="clamp-1 grow" title={q.text}>{q.text}</span>}
          <span className="cx-queue-tag">{t('chat.queued.short')}</span>
          {canSteer && <button type="button" className="cx-queue-btn" onClick={() => onSteer(q.id)}>{t('cx.queue.steer')}</button>}
          <button type="button" className="cx-icon" aria-label={t('cx.queue.edit')} onClick={() => { setEditing(q.id); setVal(q.text) }}><Pencil size={14} aria-hidden /></button>
          <button type="button" className="cx-icon" aria-label={t('cx.queue.remove')} onClick={() => onRemove(q.id)}><Trash2 size={14} aria-hidden /></button>
        </li>
      ))}
    </ul>
  )
}

/** Replaces the composer for sessions that cannot take a normal message right now. */
export function ReadOnlyDock({ reason, actionLabel, onAction }: { reason: string; actionLabel: string; onAction: () => void }) {
  return <div className="cx-readonly" role="status"><Lock size={14} aria-hidden /><span className="grow">{reason}</span><Button size="sm" onClick={onAction}>{actionLabel}</Button></div>
}

/** The todo(s) this session works on, with the two actions that close the loop. */
export function TodoStrip({ todos, onOpenTodo }: { todos: TodoItem[]; onOpenTodo: () => void }) {
  const t = useT()
  const tl = useTodoLaunch()
  const [open, setOpen] = useState(false)
  if (!todos.length) return null
  const shown = open ? todos : todos.slice(0, 1)
  return (
    <div className="cx-todos" aria-label={t('cx.todo.label')}>
      {shown.map((td) => {
        const st = tl.stateOf(td)
        return <div key={td.id} className="cx-todo">
          <button type="button" className="cx-todo-text clamp-1" onClick={onOpenTodo} title={td.text}>{td.text}</button>
          <TodoSessionChip todo={td} />
          {(st === 'running' || st === 'waiting_user' || st === 'review' || st === 'blocked') && <button type="button" className="cx-queue-btn" onClick={() => tl.markDone(td.id)}><Check size={13} aria-hidden />{t('cx.todo.done')}</button>}
          {(st === 'running' || st === 'waiting_user') && <button type="button" className="cx-queue-btn" onClick={() => tl.askReview(td.id)}>{t('cx.todo.review')}</button>}
        </div>
      })}
      {todos.length > 1 && <button type="button" className="cx-queue-btn" onClick={() => setOpen(!open)}>{open ? t('cx.fold.less') : t('cx.todo.more', { n: todos.length - 1 })}</button>}
    </div>
  )
}
