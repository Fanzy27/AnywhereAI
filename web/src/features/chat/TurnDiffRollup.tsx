/**
 * Compact turn-level file edit rollup bar (adapted from Orca's edit-card summary UX).
 * Uses WeakMap-cached diff stats (`engine/toolEngine.ts`) so unchanged ToolNodes incur zero recomputation.
 */
import { memo, useContext, useMemo, useState } from 'react'
import { FileDiff, FilePlus2 } from 'lucide-react'
import { ChevronDown } from '../../ui/icons'
import { toolDiffs, type TNode } from '../../lib/agentEvents'
import { useT } from '../../lib/i18n'
import { buildTurnDiffRollup } from './engine/toolEngine'
import type { FileOpenRequest } from '../inspector/model'
import { TranscriptFileMenuContext } from '../orca-chat/transcriptFileMenu'
import { cx } from '../../ui'

function baseName(p: string): string {
  const parts = p.split(/[\\/]/)
  return parts[parts.length - 1] || p
}

export const TurnDiffRollup = memo(function TurnDiffRollup({
  nodes,
  onOpenFile,
  onOpenDiff,
}: {
  nodes: readonly TNode[]
  onOpenFile?: (target: FileOpenRequest) => void
  onOpenDiff?: (path?: string) => void
}) {
  const t = useT()
  const onFileContextMenu = useContext(TranscriptFileMenuContext)
  const [open, setOpen] = useState(false)
  const rollup = useMemo(() => buildTurnDiffRollup(nodes, toolDiffs), [nodes])
  if (rollup.files.length === 0) return null

  return (
    <div className="cx-diff-rollup">
      <button
        type="button"
        className="cx-diff-rollup-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <FileDiff size={13} aria-hidden className="faint" />
        <span className="cx-diff-rollup-count">
          {t(rollup.files.length === 1 ? 'cx.diff.filesChanged.one' : 'cx.diff.filesChanged', { n: rollup.files.length })}
        </span>
        {onOpenDiff ? (
          <span
            role="button"
            tabIndex={0}
            className="orca-diff-pill is-clickable"
            onClick={(e) => { e.stopPropagation(); onOpenDiff(rollup.files[0]?.path) }}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onOpenDiff(rollup.files[0]?.path) } }}
          >
            <span className="cx-diff-stat-add">+{rollup.totalAdded}</span>
            <span className="cx-diff-stat-del">-{rollup.totalRemoved}</span>
          </span>
        ) : (
          <>
            <span className="cx-diff-stat-add">+{rollup.totalAdded}</span>
            <span className="cx-diff-stat-del">-{rollup.totalRemoved}</span>
          </>
        )}
        <ChevronDown size={13} aria-hidden className={cx('cx-diff-rollup-chev', open && 'is-open')} />
      </button>
      {open && (
        <ul className="cx-diff-rollup-list">
          {rollup.files.map((f) => (
            <li key={f.path} className="cx-diff-rollup-item">
              {f.isNew ? <FilePlus2 size={12} aria-hidden className="faint" /> : <FileDiff size={12} aria-hidden className="faint" />}
              {onOpenFile ? (
                <button
                  type="button"
                  className="cx-path-link cx-diff-rollup-path"
                  title={f.path}
                  onClick={() => onOpenFile({ path: f.path })}
                  onContextMenu={onFileContextMenu ? (e) => onFileContextMenu({ path: f.path }, e) : undefined}
                >
                  {baseName(f.path)}
                  <span className="faint cx-diff-rollup-dir">{f.path !== baseName(f.path) ? ` · ${f.path}` : ''}</span>
                </button>
              ) : (
                <span className="cx-diff-rollup-path" title={f.path}>{f.path}</span>
              )}
              {onOpenDiff ? (
                <button type="button" className="orca-diff-pill is-clickable" onClick={() => onOpenDiff(f.path)}>
                  <span className="cx-diff-stat-add">+{f.added}</span>
                  <span className="cx-diff-stat-del">-{f.removed}</span>
                </button>
              ) : (
                <>
                  <span className="cx-diff-stat-add">+{f.added}</span>
                  <span className="cx-diff-stat-del">-{f.removed}</span>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
})
