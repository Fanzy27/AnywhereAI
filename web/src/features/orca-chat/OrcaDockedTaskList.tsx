/**
 * Collapsible docked Todo / Plan progress strip mounted above the Composer.
 * Adapted from Orca's NativeChatDockedTaskList (stablyai/orca, MIT).
 * Reflects the latest `plan` or `TodoWrite`/`TaskCreate` list across DSH, Claude, Codex, and ACP sessions.
 */
import { memo, useMemo, useState } from 'react'
import { ListChecks } from 'lucide-react'
import { ChevronDown } from '../../ui/icons'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { latestDockedTodos, type TNode } from '../../lib/agentEvents'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'

export const OrcaDockedTaskList = memo(function OrcaDockedTaskList({
  nodes,
  running = false,
}: {
  nodes: readonly TNode[]
  running?: boolean
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const list = useMemo(() => latestDockedTodos(nodes), [nodes])
  if (!list || list.totalCount === 0) return null

  const allDone = list.doneCount >= list.totalCount
  // Keep quiet once every task is finished and the agent is idle (the plan remains visible in the transcript).
  if (allDone && !running) return null

  const summary = list.activeItem?.text ?? t('cx.plan', { done: list.doneCount, total: list.totalCount })

  const pct = Math.min(100, Math.round((list.doneCount / Math.max(1, list.totalCount)) * 100))

  return (
    <div className="orca-docked-tasks" data-testid="orca-docked-tasks">
      <button
        type="button"
        className="orca-docked-tasks-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {running && !allDone ? <StateDot state="ongoing" /> : <ListChecks size={14} aria-hidden />}
        <span className={cx('orca-docked-tasks-count', allDone && 'is-done')}>
          {list.doneCount}/{list.totalCount}
        </span>
        <span className="orca-docked-tasks-active">{summary}</span>
        <ChevronDown size={14} className={cx('orca-docked-tasks-chev', open && 'is-open')} aria-hidden />
      </button>
      <div className="orca-docked-progress" aria-hidden>
        <div className={cx('orca-docked-progress-fill', allDone && 'is-done')} style={{ width: `${pct}%` }} />
      </div>
      {open && (
        <ol className="orca-docked-tasks-list">
          {list.items.map((item, idx) => (
            <li
              key={idx}
              className={cx(
                'orca-docked-task-item',
                item.status === 'done' && 'is-done',
                item.status === 'running' && 'is-running',
              )}
            >
              <StateDot
                state={item.status === 'done' ? 'done' : item.status === 'running' ? 'ongoing' : 'idle'}
                appearance="step"
              />
              <span>{item.text}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
})
