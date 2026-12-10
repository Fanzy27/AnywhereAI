import { Play } from 'lucide-react'
import type { TodoItem } from '../../data/types'
import { useStore } from '../../lib/store'
import { useT } from '../../lib/i18n'
import { deriveTodoState, todoDot, todoStateOf, TODO_LAUNCHABLE } from '../../lib/todoSessions'
import { Dot, cx } from '../../ui'
import './todo-launch.css'

/**
 * Live chip for a todo row. Bound & active/finished session → "● state · agent" (click opens the session).
 * Not bound and launchable → a "▶ Start" button (only when `onStart` is given; the page opens <TodoLaunchPopover>).
 * Renders nothing for done/cancelled todos without a session.
 */
export function TodoSessionChip({
  todo,
  onOpenSession,
  onStart,
  className,
  hideStart,
  compact,
}: {
  todo: TodoItem
  onOpenSession?: (sessionId: string) => void
  onStart?: () => void
  className?: string
  /** Hide the idle "▶ Start" button (e.g. mobile compact lists where Start lives inside TodoDetailSheet / swipe). */
  hideStart?: boolean
  /** Tighter pill styling for narrow mobile sub-rows. */
  compact?: boolean
}) {
  const { sessions, agents } = useStore()
  const t = useT()
  const activeSession = todo.activeSessionId ? sessions.find((s) => s.id === todo.activeSessionId && s.state !== 'archived') : undefined
  // When dispatched to a Project Keeper (`activeSessionId` intentionally left unset so Keeper can spawn an execution session),
  // surface the latest bound non-archived keeper/bound session chip when the todo is in `ready` / `launching` state.
  const base = todoStateOf(todo)
  const fallbackSession = !activeSession && !todo.done && todo.sessionIds?.length && (base === 'ready' || base === 'launching')
    ? [...todo.sessionIds].reverse().map((id) => sessions.find((s) => s.id === id && s.state !== 'archived')).find(Boolean)
    : undefined
  const session = activeSession ?? fallbackSession
  // live sessions move on without a doc write per turn: show the state the bound session implies
  // a freshly opened live session is idle before its first turn: that is still "launching", not "review"
  const state = !session
    ? base
    : !activeSession
      ? (session.state === 'running' || session.state === 'waiting_user' ? deriveTodoState(session.state, base) : 'ready')
      : session.state === 'idle' && base === 'launching' && !session.lastTurnReason
        ? base
        : deriveTodoState(session.state, base)
  if (!session) {
    if (hideStart || !onStart || !TODO_LAUNCHABLE.includes(state) || state === 'cancelled') return null
    const label = todo.sessionIds?.length ? t('todoLaunch.reopen') : t('todoLaunch.start')
    return <button type="button" className={cx('tl-start', compact && 'is-compact', className)} onClick={(e) => { e.stopPropagation(); onStart() }} aria-label={t('todoLaunch.startAria')}><Play size={11} aria-hidden fill="currentColor" />{label}</button>
  }
  const agent = agents.find((a) => a.id === session.agentId)
  const attn = state === 'waiting_user' || state === 'review' || state === 'blocked' || state === 'failed'
  const queued = session.state === 'queued' && (session.queued ?? 0) > 0
  const labelText = `${t(`todoLaunch.state.${state}`)}${agent ? ` · ${agent.name}` : ''}`
  const body = <><Dot state={todoDot(state)} /><span className="tl-chip-label">{labelText}</span></>
  const cls = cx('tl-chip', attn && 'tl-chip-attn', !onOpenSession && 'tl-chip-static', queued && 'tl-chip-queued', compact && 'is-compact', className)
  return onOpenSession
    ? <button type="button" className={cls} onClick={(e) => { e.stopPropagation(); onOpenSession(session.id) }} aria-label={`${t('todoLaunch.openSession')}: ${session.title}`} title={labelText}>{body}</button>
    : <span className={cls} title={labelText}>{body}</span>
}
