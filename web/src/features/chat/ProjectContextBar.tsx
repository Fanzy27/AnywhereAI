/**
 * Single-row 38px context header for desktop Project Child Sessions (Scheme 2A):
 *  - Left:  [← 🐱 ProjectName] (returns to Keeper, or 📁 ProjectName for folder projects) › Full Session Title · Agent ●
 *  - Right: [✓ Done / ● Running] (todo status pill + popover) · [Review N] · [Split ownership pill]
 *
 * Project Bot views intentionally render NO top context bar here — Bot identity lives in the
 * centered topbar capsule (`chat-float-pill`) and project settings / note live in the right `BotInfoTab`.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronLeft, Folder, PackageCheck, Unlink } from 'lucide-react'
import type { Agent, Device, DeviceState, ProjectView, Session, TodoItem } from '../../data/types'
import type { PageProps } from '../../App'
import { BotAvatar, Dot, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { deriveTodoState, todoDot, useTodoLaunch } from '../../lib/todoSessions'
import { openDocQuickPreview } from '../docs/docQuickPreview'
import { TodoDetailSheet } from '../todo-launch'
import { sessionTitle } from './sessionTitle'

function SessionTodoPill({
  todos,
  sessionId,
  onOpenTodo,
  go,
}: {
  todos: TodoItem[]
  sessionId: string
  onOpenTodo?: () => void
  go?: PageProps['go']
}) {
  const t = useT()
  const tl = useTodoLaunch()
  const { sessions } = useStore()
  const [open, setOpen] = useState(false)
  const [detailTodoId, setDetailTodoId] = useState<string | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setOpen(false)
    setDetailTodoId(null)
  }, [sessionId])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  if (!todos.length) return null

  const session = sessions.find((s) => s.id === sessionId)
  const items = todos.map((td) => {
    const base = tl.stateOf(td)
    const bound = session ?? (td.activeSessionId ? sessions.find((s) => s.id === td.activeSessionId) : undefined)
    const st = !bound
      ? base
      : bound.state === 'idle' && base === 'launching' && !bound.lastTurnReason
        ? base
        : deriveTodoState(bound.state, base)
    return { td, st }
  })

  // Prefer an active (non-done/non-cancelled) todo as the primary pill indicator when multiple are bound.
  const primary = items.find((item) => item.st !== 'done' && item.st !== 'cancelled') ?? items[0]!
  const primaryLabel = t(`todoLaunch.state.${primary.st}`)
  const detailTodo = detailTodoId ? todos.find((x) => x.id === detailTodoId) ?? null : null
  const isDone = primary.st === 'done'
  const isAttn = primary.st === 'waiting_user' || primary.st === 'review' || primary.st === 'blocked' || primary.st === 'failed'

  return (
    <div className="chat-ctx-todo-wrap" ref={wrapRef}>
      <button
        type="button"
        className={cx('chat-ctx-todo-pill', isDone && 'is-done', isAttn && 'is-attn', open && 'is-open')}
        data-testid="ctx-todo-pill"
        aria-expanded={open}
        aria-haspopup="dialog"
        title={`${primary.td.text} · ${primaryLabel}`}
        onClick={() => setOpen((v) => !v)}
      >
        {isDone ? <Check size={11.5} strokeWidth={2.2} aria-hidden /> : <Dot state={todoDot(primary.st)} />}
        <span>{primaryLabel}</span>
        {todos.length > 1 && <span className="chat-ctx-todo-count">({todos.length})</span>}
      </button>

      {open && (
        <div
          className="chat-ctx-todo-pop"
          role="dialog"
          aria-label={t('wb.ctx.linkedTodos')}
          data-testid="ctx-todo-popover"
        >
          <div className="chat-ctx-todo-pop-head">
            <span>{t('wb.ctx.linkedTodos')}</span>
            {todos.length > 1 && <span className="chat-ctx-todo-pop-num">{todos.length}</span>}
          </div>
          <div className="chat-ctx-todo-pop-list">
            {items.map(({ td, st }) => {
              const canDone = st === 'launching' || st === 'running' || st === 'waiting_user' || st === 'review' || st === 'blocked' || st === 'ready'
              const canReview = st === 'launching' || st === 'running' || st === 'waiting_user' || st === 'ready'
              const stateLabel = t(`todoLaunch.state.${st}`)
              const openDetail = () => {
                setOpen(false)
                if (go) setDetailTodoId(td.id)
                else onOpenTodo?.()
              }
              return (
                <div key={td.id} className="chat-ctx-todo-item">
                  <div className="chat-ctx-todo-item-top">
                    <button
                      type="button"
                      className="chat-ctx-todo-item-title"
                      onClick={openDetail}
                      title={td.text}
                    >
                      {td.text}
                    </button>
                    <span className={cx('chat-ctx-todo-state', st === 'done' && 'is-done')}>
                      {st === 'done' ? <Check size={10.5} strokeWidth={2.2} aria-hidden /> : <Dot state={todoDot(st)} />}
                      <span>{stateLabel}</span>
                    </span>
                  </div>
                  <div className="chat-ctx-todo-item-acts">
                    <div className="chat-ctx-todo-item-primary">
                      {canDone && (
                        <button
                          type="button"
                          className="chat-ctx-todo-act"
                          onClick={() => { tl.markDone(td.id); setOpen(false) }}
                        >
                          <Check size={12} aria-hidden />
                          <span>{t('cx.todo.done')}</span>
                        </button>
                      )}
                      {canReview && (
                        <button
                          type="button"
                          className="chat-ctx-todo-act"
                          onClick={() => { tl.askReview(td.id); setOpen(false) }}
                        >
                          <span>{t('cx.todo.review')}</span>
                        </button>
                      )}
                      <button type="button" className="chat-ctx-todo-act" onClick={openDetail}>
                        <span>{t('wb.ctx.todoDetail')}</span>
                      </button>
                    </div>
                    <button
                      type="button"
                      className="chat-ctx-todo-unbind"
                      onClick={() => { tl.unbind(td.id, sessionId); if (todos.length <= 1) setOpen(false) }}
                      title={t('todoLaunch.strip.unbind')}
                      aria-label={t('todoLaunch.strip.unbind')}
                    >
                      <Unlink size={11.5} aria-hidden />
                      <span>{t('todoLaunch.strip.unbind')}</span>
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {detailTodo && (
        <TodoDetailSheet
          open={true}
          todo={detailTodo}
          onClose={() => setDetailTodoId(null)}
          onOpenDoc={(path) => { setDetailTodoId(null); openDocQuickPreview({ path }) }}
        />
      )}
    </div>
  )
}

export function ProjectContextBar({
  ownerProject,
  keeperAgent,
  session,
  agent,
  devices,
  go,
  onOpenProjectSettings,
  pendingAcceptancesCount,
  onOpenAcceptance,
  onBackToProjectBot,
  ownershipControl,
  gitControls,
  todos,
  onOpenTodo,
}: {
  ownerProject?: ProjectView
  keeperAgent?: Agent
  session: Session
  agent: Agent
  devices: readonly Device[]
  go: PageProps['go']
  onOpenProjectSettings: (project: ProjectView) => void
  pendingAcceptancesCount?: number
  onOpenAcceptance?: () => void
  onBackToProjectBot?: (project: ProjectView) => void
  ownershipControl?: ReactNode
  gitControls?: ReactNode
  todos?: TodoItem[]
  onOpenTodo?: () => void
}) {
  const t = useT()
  if (!ownerProject) return null

  const showAcceptancePill = Boolean(pendingAcceptancesCount && pendingAcceptancesCount > 0 && onOpenAcceptance)
  const dev = devices.find((d) => d.id === ownerProject.deviceId)
  const devName = ownerProject.deviceName ?? dev?.name ?? agent.deviceName ?? ownerProject.deviceId
  const devState: DeviceState | undefined = dev
    ? dev.state
    : ownerProject.deviceOnline === false
      ? 'offline'
      : ownerProject.deviceOnline === true
        ? 'online'
        : undefined
  const title = sessionTitle(session.title, t)
  const hasKeeper = Boolean(ownerProject.hasBot && ownerProject.botSessionId)
  const openKeeper = () => {
    if (onBackToProjectBot) onBackToProjectBot(ownerProject)
    else if (ownerProject.botSessionId) go('chat', ownerProject.botSessionId)
  }
  const backToKeeperTitle = t('projects.ctx.backToKeeperNamed', { name: ownerProject.name })
  const keeperAvatarAgent = keeperAgent ?? {
    id: ownerProject.botAgentId ?? ownerProject.id,
    kind: 'server-bot' as const,
    name: ownerProject.name,
  }
  const agentMetaTitle = devName
    ? `${agent.name} @ ${devName}${devState ? ` · ${t(`status.device.${devState}`)}` : ''}`
    : agent.name

  return (
    <header className="chat-ctx-bar" data-testid="project-context-bar" data-ctx-kind="session" aria-label={ownerProject.name}>
      <div className="chat-ctx-left">
        {hasKeeper ? (
          <button
            type="button"
            className="chat-ctx-proj-crumb is-keeper"
            data-testid="ctx-back-to-keeper"
            onClick={openKeeper}
            title={backToKeeperTitle}
            aria-label={backToKeeperTitle}
          >
            <ChevronLeft size={12} strokeWidth={2} className="chat-ctx-back-chev" aria-hidden />
            <BotAvatar agent={keeperAvatarAgent} size={14} />
            <span>{ownerProject.name}</span>
          </button>
        ) : (
          <button
            type="button"
            className="chat-ctx-proj-crumb"
            data-testid="ctx-project-crumb"
            onClick={() => onOpenProjectSettings(ownerProject)}
            title={`${ownerProject.rootPath} · ${t('projects.ctx.plainBadge')}`}
          >
            <Folder size={13} strokeWidth={1.75} aria-hidden />
            <span>{ownerProject.name}</span>
          </button>
        )}
        <span className="chat-ctx-sep" aria-hidden>›</span>
        <span className="chat-ctx-title" title={title}>{title}</span>
        <span className="chat-ctx-meta" title={agentMetaTitle}>
          <span>· {agent.name}</span>
          {devName && devState && <Dot state={devState} />}
        </span>
      </div>
      <div className="chat-ctx-right">
        {gitControls}
        {todos && todos.length > 0 && (
          <SessionTodoPill todos={todos} sessionId={session.id} onOpenTodo={onOpenTodo} go={go} />
        )}
        {showAcceptancePill && (
          <button
            type="button"
            className="chat-ctx-btn is-acceptance"
            data-testid="ctx-open-acceptance"
            title={t('wb.ctx.pendingAcceptance', { n: pendingAcceptancesCount! })}
            onClick={onOpenAcceptance}
          >
            <PackageCheck size={12.5} strokeWidth={1.85} aria-hidden />
            <span>{t('wb.ctx.pendingAcceptanceShort', { n: pendingAcceptancesCount! })}</span>
          </button>
        )}
        {ownershipControl}
      </div>
    </header>
  )
}
