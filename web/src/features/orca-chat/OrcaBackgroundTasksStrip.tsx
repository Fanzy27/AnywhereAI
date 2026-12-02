/**
 * Universal docked background tasks / monitoring strip mounted above the Composer.
 * Works across ALL agents (Claude Monitor/Bash/Agent, Codex subagents, ACP dialects, Antigravity async commands, OAR).
 */
import { memo, useState } from 'react'
import { Bot, Loader2, Radio, Square, Terminal, Workflow } from 'lucide-react'
import { ChevronDown } from '../../ui/icons'
import type { BackgroundTaskSummary } from '../../lib/api/protocol'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'
import { useElapsedSeconds } from '../chat/OptimisticSend'

function TaskTypeIcon({ task }: { task: BackgroundTaskSummary }) {
  const native = task.nativeType?.toLowerCase()
  if (native === 'monitor') return <Radio size={13} aria-hidden />
  if (task.taskType === 'workflow' || native === 'workflow' || native === 'local_workflow') return <Workflow size={13} aria-hidden />
  if (task.taskType === 'shell') return <Terminal size={13} aria-hidden />
  if (task.taskType === 'agent') return <Bot size={13} aria-hidden />
  return <Radio size={13} aria-hidden />
}

function taskTypeLabelKey(task: BackgroundTaskSummary): string {
  const native = task.nativeType?.toLowerCase()
  if (native === 'monitor') return 'cx.bg.type.monitor'
  if (task.taskType === 'workflow' || native === 'workflow' || native === 'local_workflow') return 'cx.bg.type.workflow'
  if (task.taskType === 'shell') return 'cx.bg.type.shell'
  if (task.taskType === 'agent') return 'cx.bg.type.agent'
  return 'cx.bg.type.tool'
}

const TaskElapsed = memo(function TaskElapsed({ startedAt }: { startedAt?: number }) {
  const t = useT()
  const secs = useElapsedSeconds(startedAt ?? Date.now(), startedAt !== undefined)
  if (startedAt === undefined) return null
  const text = secs >= 60
    ? t('cx.turn.duration.minutes', { m: Math.floor(secs / 60), s: secs % 60 })
    : t('cx.turn.duration.seconds', { s: secs })
  return <span className="orca-bg-task-elapsed">{text}</span>
})

export const OrcaBackgroundTasksStrip = memo(function OrcaBackgroundTasksStrip({
  tasks,
  monitoring = false,
  waiting = false,
  defaultOpen = false,
  onStopTask,
  onStopAll,
  onEndWait,
}: {
  tasks: readonly BackgroundTaskSummary[]
  monitoring?: boolean
  /** True while the logical turn is held open waiting on authoritative finite background task(s). */
  waiting?: boolean
  defaultOpen?: boolean
  onStopTask?: (taskId: string) => Promise<void>
  onStopAll?: () => void
  /** Explicit user action to manually settle a held turn wait (even if the runtime never emits `task_ended` or lacks `stopTask`). */
  onEndWait?: () => void
}) {
  const t = useT()
  const [open, setOpen] = useState(defaultOpen)
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set())

  if (tasks.length === 0 && !monitoring && !waiting) return null

  const labelFor = (task: BackgroundTaskSummary): string => {
    const desc = task.description?.trim()
    if (desc) return desc
    return t(taskTypeLabelKey(task))
  }

  const single = tasks.length === 1 ? tasks[0] : undefined
  const summary = waiting
    ? (single
      ? t('cx.bg.waitingSingle', { name: labelFor(single) })
      : tasks.length > 1
        ? t('cx.bg.waitingCount', { n: tasks.length })
        : t('cx.bg.waiting'))
    : (single
      ? t('cx.bg.single', { name: labelFor(single) })
      : tasks.length > 1
        ? t('cx.bg.count', { n: tasks.length })
        : t('cx.bg.monitoring'))

  const handleStopOne = async (taskId: string) => {
    if (!onStopTask || stoppingIds.has(taskId)) return
    setStoppingIds((prev) => new Set(prev).add(taskId))
    try {
      await onStopTask(taskId)
    } finally {
      setStoppingIds((prev) => {
        if (!prev.has(taskId)) return prev
        const next = new Set(prev)
        next.delete(taskId)
        return next
      })
    }
  }

  const canExpand = tasks.length > 0
  const manualEndHandler = onEndWait ?? onStopAll

  return (
    <div className="orca-bg-strip" data-testid="orca-bg-tasks-strip" data-bg-waiting={waiting ? 'true' : undefined} role="status">
      <div className="orca-bg-strip-head">
        <button
          type="button"
          className="orca-bg-strip-toggle"
          aria-expanded={canExpand ? open : undefined}
          disabled={!canExpand}
          onClick={() => { if (canExpand) setOpen((v) => !v) }}
        >
          <span className="orca-monitoring-dot" aria-hidden />
          {tasks.length > 0 && (
            <span className="orca-bg-strip-count">{tasks.length}</span>
          )}
          <span className="orca-bg-strip-summary">{summary}</span>
          {single?.startedAt !== undefined && <TaskElapsed startedAt={single.startedAt} />}
          {canExpand && (
            <ChevronDown size={14} className={cx('orca-docked-tasks-chev', open && 'is-open')} aria-hidden />
          )}
        </button>

        {waiting && manualEndHandler ? (
          <button
            type="button"
            className="orca-bg-stop-btn"
            data-testid="orca-bg-end-wait-btn"
            onClick={manualEndHandler}
            title={t('cx.bg.endWaitTitle')}
          >
            <Square size={10} fill="currentColor" aria-hidden />
            <span>{t('cx.bg.endWait')}</span>
          </button>
        ) : single && single.stoppable === true && onStopTask ? (
          <button
            type="button"
            className="orca-bg-stop-btn"
            disabled={stoppingIds.has(single.taskId)}
            onClick={() => void handleStopOne(single.taskId)}
            title={t('cx.bg.stop')}
            aria-label={`${t('cx.bg.stop')} ${labelFor(single)}`}
          >
            {stoppingIds.has(single.taskId)
              ? <Loader2 size={11} className="cx-spin" aria-hidden />
              : <Square size={10} fill="currentColor" aria-hidden />}
            <span>{stoppingIds.has(single.taskId) ? t('cx.bg.stopping') : t('cx.bg.stop')}</span>
          </button>
        ) : onStopAll ? (
          <button
            type="button"
            className="orca-bg-stop-btn"
            onClick={onStopAll}
            title={tasks.length > 1 ? t('cx.bg.stopAll') : t('cx.bg.stop')}
          >
            <Square size={10} fill="currentColor" aria-hidden />
            <span>{tasks.length > 1 ? t('cx.bg.stopAll') : t('cx.bg.stop')}</span>
          </button>
        ) : null}
      </div>

      {open && tasks.length > 0 && (
        <ul className="orca-bg-task-list">
          {tasks.map((task) => {
            const busy = stoppingIds.has(task.taskId)
            return (
              <li key={task.taskId} className="orca-bg-task-item" data-task-id={task.taskId}>
                <span className="orca-bg-task-icon"><TaskTypeIcon task={task} /></span>
                <span className="orca-bg-task-copy">
                  <span className="orca-bg-task-name">{labelFor(task)}</span>
                  <span className="orca-bg-task-meta">
                    <span>{t(taskTypeLabelKey(task))}</span>
                    {task.persistent && <span className="orca-bg-badge">{t('cx.bg.persistent')}</span>}
                    {task.status && task.status !== 'running' && (
                      <span>· {task.status}</span>
                    )}
                  </span>
                </span>
                <TaskElapsed startedAt={task.startedAt} />
                {onStopTask && task.stoppable === true && (
                  <button
                    type="button"
                    className="orca-bg-stop-btn is-row"
                    disabled={busy}
                    onClick={() => void handleStopOne(task.taskId)}
                    aria-label={`${t('cx.bg.stop')} ${labelFor(task)}`}
                  >
                    {busy
                      ? <Loader2 size={11} className="cx-spin" aria-hidden />
                      : <Square size={9} fill="currentColor" aria-hidden />}
                    <span>{busy ? t('cx.bg.stopping') : t('cx.bg.stop')}</span>
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
})
