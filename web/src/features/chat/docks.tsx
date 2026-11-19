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

/** Live-mode answer state shown by the docks: `busy` disables every button; `note` explains the current state; `recheck` offers "Check again". */
export interface DockUi { busy: boolean; note?: string; tone?: 'info' | 'danger'; recheck?: { label: string; busy: boolean; onClick: () => void } }

function DockNote({ ui }: { ui?: DockUi }) {
  if (!ui?.note && !ui?.recheck) return null
  return <p className={cx('cx-dock-note', ui.tone === 'danger' && 'is-error')} role="status">{ui.note}{ui.recheck && <> <button type="button" className="cx-queue-btn" disabled={ui.recheck.busy} onClick={ui.recheck.onClick}>{ui.recheck.label}</button></>}</p>
}

/** Takes over the composer slot while the agent waits for a decision. Fail-closed: closing it never allows.
 *  `ui` (live mode) carries the pending/ack/error state of the hub call; `disabledReason` is a static "not available" reason. */
export function ApprovalDock({ node, onDecide, disabledReason, ui }: { node: ApprovalNode; onDecide: (d: ApprovalDecision, optionId?: string) => void; disabledReason?: string; ui?: DockUi }) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { ref.current?.querySelector<HTMLButtonElement>('button')?.focus() }, [node.id])
  const by = (k: ApprovalDecision) => node.options.find((o) => o.kind === k)
  const off = !!disabledReason || !!ui?.busy
  const pick = (k: ApprovalDecision) => () => { if (!off) onDecide(k, by(k)?.id) }
  return (
    <div className="cx-dock cx-approval" role="alertdialog" aria-labelledby={`ap-${node.id}`} aria-describedby={`apd-${node.id}`} aria-busy={ui?.busy || undefined} ref={ref}>
      <div className="cx-dock-head"><ShieldQuestion size={16} aria-hidden /><b id={`ap-${node.id}`}>{t('cx.approval.title')}</b></div>
      <pre className="cx-cmd" id={`apd-${node.id}`} tabIndex={0}>{node.action || t('live.pending.noAction')}</pre>
      {node.detail && <p className="cx-dock-note">{node.detail}</p>}
      {disabledReason && <p className="cx-dock-note">{disabledReason}</p>}
      <DockNote ui={ui} />
      <div className="cx-dock-actions">
        <Button variant="primary" disabled={off} title={disabledReason} onClick={pick('allow_once')}>{by('allow_once')?.name ?? t('cx.approval.once')}</Button>
        {by('allow_always') && <Button disabled={off} title={disabledReason} onClick={pick('allow_always')}>{by('allow_always')!.name}</Button>}
        <Button variant="ghost" disabled={off} title={disabledReason} onClick={pick('deny')}>{by('deny')?.name ?? t('cx.approval.deny')}</Button>
      </div>
    </div>
  )
}

/** `onAnswer(labels, ids)`: `labels` maps question id -> chosen option label (or free text); `ids` -> chosen option id (or free text). Demo uses labels, live mode ids. */
export function QuestionDock({ node, onAnswer, disabledReason, ui }: { node: QuestionNode; onAnswer: (labels: Record<string, string>, ids: Record<string, string>) => void; disabledReason?: string; ui?: DockUi }) {
  const t = useT()
  const [picked, setPicked] = useState<Record<string, string>>({})
  const [other, setOther] = useState<Record<string, string>>({})
  const value = (id: string) => (picked[id] === '__other' ? other[id]?.trim() : picked[id])
  const ready = node.questions.every((q) => !!value(q.id))
  const off = !!disabledReason || !!ui?.busy
  return (
    <form className="cx-dock cx-question" aria-label={t('cx.question.title')} aria-busy={ui?.busy || undefined} onSubmit={(e) => { e.preventDefault(); if (!ready || off) return
      onAnswer(Object.fromEntries(node.questions.map((q) => { const v = value(q.id)!; return [q.id, q.options.find((o) => o.id === v)?.label ?? v] })), Object.fromEntries(node.questions.map((q) => [q.id, value(q.id)!]))) }}>
      {node.questions.map((q) => (
        <fieldset key={q.id} className="cx-q" disabled={off}>
          <legend>{q.text}</legend>
          {q.options.map((o) => (
            <label key={o.id} className={cx('cx-opt', picked[q.id] === o.id && 'is-on')}><input type="radio" name={q.id} checked={picked[q.id] === o.id} onChange={() => setPicked({ ...picked, [q.id]: o.id })} /><span><b>{o.label}</b>{o.hint && <small>{o.hint}</small>}</span></label>
          ))}
          <label className={cx('cx-opt', picked[q.id] === '__other' && 'is-on')}><input type="radio" name={q.id} checked={picked[q.id] === '__other'} onChange={() => setPicked({ ...picked, [q.id]: '__other' })} />
            <span className="grow"><b>{t('cx.question.other')}</b>{picked[q.id] === '__other' && <input className="input cx-other" autoFocus value={other[q.id] ?? ''} onChange={(e) => setOther({ ...other, [q.id]: e.target.value })} aria-label={t('cx.question.other')} />}</span></label>
        </fieldset>
      ))}
      {disabledReason && <p className="cx-dock-note">{disabledReason}</p>}
      <DockNote ui={ui} />
      <div className="cx-dock-actions"><Button variant="primary" type="submit" disabled={!ready || off} title={disabledReason}>{t('cx.question.submit')}</Button></div>
    </form>
  )
}

/** Live mode, request kind the web cannot render (or details missing): no invented options, just a pointer to the device. */
export function GenericPendingDock({ id, ui }: { id: string; ui?: DockUi }) {
  const t = useT()
  return (
    <div className="cx-dock cx-approval" role="status" aria-labelledby={`gp-${id}`}>
      <div className="cx-dock-head"><ShieldQuestion size={16} aria-hidden /><b id={`gp-${id}`}>{t('live.pending.generic')}</b></div>
      <p className="cx-dock-note">{t('live.pending.generic.hint')}</p>
      <DockNote ui={ui} />
    </div>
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
