/**
 * Unified TodoRow — single canonical todo list row across Today Focus, TodoBoard List, Docs AllTodos, and Docs QueryBlock.
 * Enforces the "2+1 information budget":
 *   - Pure title (no inline blue [详情] / linked-doc pills, no redundant [📄] button, no isolated AiMark)
 *   - Quiet plain-text sub-line (project · compact due; omitted when empty or contextually redundant)
 *   - Max 1 compact session chip (idle ▶ Start is desktop hover-only; on phone it moves into detail sheet & swipe)
 */
import type { MouseEvent } from 'react'
import { Check, MoreHorizontal, Play, Trash2 } from 'lucide-react'
import type { TodoItem } from '../../data/types'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { todoStateOf, TODO_LAUNCHABLE } from '../../lib/todoSessions'
import { Check_, cx, useLongPress, type ContextMenuAnchor } from '../../ui'
import { SwipeActionRow, type SwipeAction } from '../../ui/SwipeActionRow'
import { TodoSessionChip } from './TodoSessionChip'
import { buildTodoRowView } from './todoRowModel'
import './todo-row.css'

export interface TodoRowProps {
  todo: TodoItem
  today: string
  phone?: boolean
  variant?: 'workbench' | 'list' | 'query'
  /** Hide project name when already scoped to a specific project (filter or project doc). */
  hideProject?: boolean
  /** Optional resolved project title (when doc tree resolves a cleaner title than projectPath). */
  projectLabel?: string
  /** In-place project filter callback (never navigates to Docs). */
  onClickProject?: () => void
  /** Split verbose colon/multiline titles into title + quiet subtitle on desktop workbench. */
  splitSubtitle?: boolean
  batchMode?: boolean
  selected?: boolean
  onToggleSelect?: () => void
  onToggle: () => void
  onOpenDetail?: () => void
  onStart?: () => void
  onOpenSession?: (sessionId: string) => void
  onDelete?: () => void
  onOpenMenu?: (anchor: ContextMenuAnchor) => void
  /** Wrap in swipe-left actions on phone (Start / Done / Delete). */
  swipeEnabled?: boolean
  /** Render as `<li>` (default) or `<div>`. */
  as?: 'li' | 'div'
  className?: string
  chipClassName?: string
  testId?: string
}

export function TodoRow({
  todo,
  today,
  phone = false,
  variant = 'list',
  hideProject = false,
  projectLabel,
  onClickProject,
  splitSubtitle = false,
  batchMode = false,
  selected = false,
  onToggleSelect,
  onToggle,
  onOpenDetail,
  onStart,
  onOpenSession,
  onDelete,
  onOpenMenu,
  swipeEnabled = false,
  as = 'li',
  className,
  chipClassName,
  testId,
}: TodoRowProps) {
  const t = useT()
  const lang = useLang()
  const { sessions } = useStore()

  const lp = useLongPress(
    (info) => onOpenMenu?.({ kind: 'point', x: info.x, y: info.y }),
    { disabled: !onOpenMenu },
  )

  const handleCtx = (e: MouseEvent) => {
    if (!onOpenMenu) return
    e.preventDefault()
    e.stopPropagation()
    onOpenMenu({ kind: 'point', x: e.clientX, y: e.clientY })
  }

  const openFromButton = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation()
    if (!onOpenMenu) return
    const r = e.currentTarget.getBoundingClientRect()
    onOpenMenu({ kind: 'rect', rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } })
  }

  const view = buildTodoRowView({
    todo,
    today,
    lang,
    hideProject,
    resolvedProjectLabel: projectLabel,
    splitSubtitle: splitSubtitle && !phone,
    labels: {
      todayText: t('today.tl.dueShortToday'),
      overdueText: (n) => t('today.tl.dueShortOverdue', { n }),
    },
  })

  // Check whether this todo currently displays an active/bound session chip (used on phone to omit empty footers)
  const baseState = todoStateOf(todo)
  const hasBoundSession = Boolean(
    (todo.activeSessionId && sessions.some((s) => s.id === todo.activeSessionId && s.state !== 'archived'))
    || (!todo.done && todo.sessionIds?.length && (baseState === 'ready' || baseState === 'launching')
      && todo.sessionIds.some((id) => sessions.some((s) => s.id === id && s.state !== 'archived'))),
  )
  const canLaunchIdle = !todo.done && !hasBoundSession && Boolean(onStart) && TODO_LAUNCHABLE.includes(baseState) && baseState !== 'cancelled'

  const checkbox = batchMode && onToggleSelect ? (
    <input
      type="checkbox"
      className="tr-batch-cb"
      checked={selected}
      onChange={onToggleSelect}
      aria-label={t('todo.board.selectItem', { text: todo.text })}
      data-testid={`tb-select-${todo.id}`}
    />
  ) : (
    <Check_
      checked={todo.done}
      onChange={onToggle}
      priority={view.priority}
      label={t('today.tl.check', { text: todo.text })}
    />
  )

  const hasMeta = Boolean(view.projectLabel || view.due)

  const metaLine = hasMeta ? (
    <div className="tr-meta-line">
      {view.projectLabel && (
        onClickProject ? (
          <button
            type="button"
            className="tr-meta-proj"
            title={view.projectLabel}
            onClick={(e) => { e.stopPropagation(); onClickProject() }}
          >
            {view.projectLabel}
          </button>
        ) : (
          <span className="tr-meta-proj" title={view.projectLabel}>{view.projectLabel}</span>
        )
      )}
      {view.projectLabel && view.due && <span className="tr-meta-sep" aria-hidden>·</span>}
      {view.due && (
        <span
          className={cx('tr-meta-due', `is-${view.due.tone}`, view.overdue && 'is-overdue')}
          title={todo.due}
        >
          {view.due.label}
        </span>
      )}
    </div>
  ) : null

  const rowInner = phone ? (
    <div
      className={cx('tr-row', 'is-phone', `is-${variant}`, todo.done && 'is-done', selected && 'is-selected', className)}
      data-todo-id={todo.id}
      data-testid={testId}
    >
      <div className="tr-check-col">{checkbox}</div>
      <div className="tr-main">
        {onOpenDetail ? (
          <button
            type="button"
            className={cx('tr-title', todo.done && 'is-done')}
            onClick={onOpenDetail}
            aria-label={t('todoDetail.open', { text: todo.text })}
            data-testid={`tb-open-${todo.id}`}
          >
            {view.title}
          </button>
        ) : (
          <span className={cx('tr-title', todo.done && 'is-done')}>{view.title}</span>
        )}
        {(hasMeta || hasBoundSession) && (
          <div className="tr-phone-foot">
            {metaLine}
            {hasBoundSession && (
              <span className="tr-phone-chip">
                <TodoSessionChip
                  todo={todo}
                  onOpenSession={onOpenSession}
                  hideStart
                  compact
                  className={chipClassName}
                />
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  ) : (
    <div
      className={cx('tr-row', `is-${variant}`, todo.done && 'is-done', selected && 'is-selected', className)}
      data-todo-id={todo.id}
      data-testid={testId}
    >
      <div className="tr-check-col">{checkbox}</div>
      <div className="tr-main">
        {onOpenDetail ? (
          <button
            type="button"
            className={cx('tr-title', view.subtitle && 'is-single', todo.done && 'is-done')}
            onClick={onOpenDetail}
            aria-label={t('todoDetail.open', { text: todo.text })}
            data-testid={`tb-open-${todo.id}`}
          >
            {view.title}
          </button>
        ) : (
          <span className={cx('tr-title', view.subtitle && 'is-single', todo.done && 'is-done')}>{view.title}</span>
        )}
        {view.subtitle && onOpenDetail && (
          <button
            type="button"
            className="tr-sub"
            onClick={onOpenDetail}
            tabIndex={-1}
            aria-hidden="true"
          >
            {view.subtitle}
          </button>
        )}
        {metaLine}
      </div>
      <div className="tr-right">
        {(onStart || onOpenSession) && (
          <TodoSessionChip
            todo={todo}
            onStart={!todo.done ? onStart : undefined}
            onOpenSession={onOpenSession}
            className={chipClassName}
          />
        )}
        {onOpenMenu && (
          <button
            type="button"
            className="tr-more-btn"
            data-testid={`todo-more-${todo.id}`}
            aria-label={`${todo.text} · ${t('common.more')}`}
            title={t('common.more')}
            onClick={openFromButton}
          >
            <MoreHorizontal size={14} aria-hidden />
          </button>
        )}
      </div>
    </div>
  )

  const swipeActions: SwipeAction[] = []
  if (phone && swipeEnabled && !batchMode) {
    if (canLaunchIdle && onStart) {
      swipeActions.push({
        id: 'start',
        label: t('todoLaunch.start'),
        icon: <Play size={14} aria-hidden fill="currentColor" />,
        tone: 'accent',
        onSelect: onStart,
      })
    }
    swipeActions.push({
      id: 'toggle',
      label: t(todo.done ? 'swipe.reopen' : 'swipe.done'),
      icon: <Check size={15} aria-hidden />,
      tone: 'ok',
      onSelect: onToggle,
    })
    if (onDelete) {
      swipeActions.push({
        id: 'delete',
        label: t('swipe.delete'),
        icon: <Trash2 size={15} aria-hidden />,
        tone: 'danger',
        onSelect: onDelete,
      })
    }
  }

  const content = swipeActions.length > 0 ? (
    <SwipeActionRow enabled actions={swipeActions}>
      {rowInner}
    </SwipeActionRow>
  ) : rowInner

  if (as === 'div') {
    return (
      <div
        className="tr-row-wrap"
        data-todo-id={todo.id}
        onContextMenu={handleCtx}
        {...lp}
      >
        {content}
      </div>
    )
  }

  return (
    <li
      className="tr-row-wrap"
      data-todo-id={todo.id}
      onContextMenu={handleCtx}
      {...lp}
    >
      {content}
    </li>
  )
}
