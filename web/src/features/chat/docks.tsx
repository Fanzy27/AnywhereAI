/** Things that sit between the transcript and the composer: approval, question, queue, read-only notice, todo strip. */
import { useEffect, useRef, useState } from 'react'
import { Check, CornerDownRight, Lock, Pencil, ShieldQuestion, Trash2, X } from 'lucide-react'
import type { TodoItem } from '../../data/types'
import { useT } from '../../lib/i18n'
import type { ApprovalDecision, ApprovalNode, QuestionNode } from '../../lib/agentEvents'
import { useTodoLaunch } from '../../lib/todoSessions'
import { TodoSessionChip } from '../todo-launch'
import { Button, cx } from '../../ui'
import type { QueuedMsg } from './useChatRuns'
import './chat-ext.css'

/** Takes over the composer slot while the agent waits for a decision. Fail-closed: closing it never allows. */
/** `disabledReason` (live mode): the hub has no endpoint to answer an app_request yet, so the buttons are shown disabled with this tooltip. */
export function ApprovalDock({ node, onDecide, disabledReason }: { node: ApprovalNode; onDecide: (d: ApprovalDecision) => void; disabledReason?: string }) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { ref.current?.querySelector<HTMLButtonElement>('button')?.focus() }, [node.id])
  const by = (k: ApprovalDecision) => node.options.find((o) => o.kind === k)
  return (
    <div className="cx-dock cx-approval" role="alertdialog" aria-labelledby={`ap-${node.id}`} aria-describedby={`apd-${node.id}`} ref={ref}>
      <div className="cx-dock-head"><ShieldQuestion size={16} aria-hidden /><b id={`ap-${node.id}`}>{t('cx.approval.title')}</b></div>
      <pre className="cx-cmd" id={`apd-${node.id}`} tabIndex={0}>{node.action}</pre>
      {node.detail && <p className="cx-dock-note">{node.detail}</p>}
      {disabledReason && <p className="cx-dock-note">{disabledReason}</p>}
      <div className="cx-dock-actions">
        <Button variant="primary" disabled={!!disabledReason} title={disabledReason} onClick={() => onDecide('allow_once')}>{by('allow_once')?.name ?? t('cx.approval.once')}</Button>
        {by('allow_always') && <Button disabled={!!disabledReason} title={disabledReason} onClick={() => onDecide('allow_always')}>{by('allow_always')!.name}</Button>}
        <Button variant="ghost" disabled={!!disabledReason} title={disabledReason} onClick={() => onDecide('deny')}>{by('deny')?.name ?? t('cx.approval.deny')}</Button>
      </div>
    </div>
  )
}

export function QuestionDock({ node, onAnswer, disabledReason }: { node: QuestionNode; onAnswer: (a: Record<string, string>) => void; disabledReason?: string }) {
  const t = useT()
  const [picked, setPicked] = useState<Record<string, string>>({})
  const [other, setOther] = useState<Record<string, string>>({})
  const value = (id: string) => (picked[id] === '__other' ? other[id]?.trim() : picked[id])
  const ready = node.questions.every((q) => !!value(q.id))
  return (
    <form className="cx-dock cx-question" aria-label={t('cx.question.title')} onSubmit={(e) => { e.preventDefault(); if (!ready) return
      onAnswer(Object.fromEntries(node.questions.map((q) => { const v = value(q.id)!; return [q.id, q.options.find((o) => o.id === v)?.label ?? v] }))) }}>
      {node.questions.map((q) => (
        <fieldset key={q.id} className="cx-q">
          <legend>{q.text}</legend>
          {q.options.map((o) => (
            <label key={o.id} className={cx('cx-opt', picked[q.id] === o.id && 'is-on')}><input type="radio" name={q.id} checked={picked[q.id] === o.id} onChange={() => setPicked({ ...picked, [q.id]: o.id })} /><span><b>{o.label}</b>{o.hint && <small>{o.hint}</small>}</span></label>
          ))}
          <label className={cx('cx-opt', picked[q.id] === '__other' && 'is-on')}><input type="radio" name={q.id} checked={picked[q.id] === '__other'} onChange={() => setPicked({ ...picked, [q.id]: '__other' })} />
            <span className="grow"><b>{t('cx.question.other')}</b>{picked[q.id] === '__other' && <input className="input cx-other" autoFocus value={other[q.id] ?? ''} onChange={(e) => setOther({ ...other, [q.id]: e.target.value })} aria-label={t('cx.question.other')} />}</span></label>
        </fieldset>
      ))}
      <div className="cx-dock-actions"><Button variant="primary" type="submit" disabled={!ready || !!disabledReason} title={disabledReason}>{t('cx.question.submit')}</Button></div>
    </form>
  )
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
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { onEdit(q.id, val.trim() || q.text); setEditing(null) } if (e.key === 'Escape') setEditing(null) }} onBlur={() => { onEdit(q.id, val.trim() || q.text); setEditing(null) }} />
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
export { X as _unusedX }
