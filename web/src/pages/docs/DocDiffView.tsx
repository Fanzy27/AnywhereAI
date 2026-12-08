/**
 * Compact, responsive line-level diff viewer shared by ConflictDialog and Revision History preview.
 * Renders safely on both desktop (1440px) and mobile (390px) with collapsible unchanged stretches.
 */
import './docDiff.css'
import { useMemo, useState } from 'react'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'
import { computeUnifiedDiff } from './docDiffModel'

export function DocDiffView({
  leftText,
  rightText,
  leftLabel,
  rightLabel,
  compact = false,
  maxHeight = 280,
}: {
  leftText: string
  rightText: string
  leftLabel: string
  rightLabel: string
  compact?: boolean
  maxHeight?: number
}) {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const diff = useMemo(() => computeUnifiedDiff(leftText, rightText, compact ? 2 : 3), [leftText, rightText, compact])

  if (!diff.hasDiff) {
    return (
      <div className="docs-diff-empty" data-testid="doc-diff-empty">
        {t('docs.diff.empty')}
      </div>
    )
  }

  const rows = expanded ? diff.allRows : diff.rows

  return (
    <div className={cx('docs-diff', compact && 'is-compact')} data-testid="doc-diff-view">
      <div className="docs-diff-head">
        <span className="docs-diff-legend">
          <span className="docs-diff-tag is-del">− {leftLabel}</span>
          <span className="docs-diff-tag is-add">+ {rightLabel}</span>
        </span>
        <span className="docs-diff-stats">
          <span className="is-add">+{diff.added}</span>
          <span>/</span>
          <span className="is-del">-{diff.removed}</span>
        </span>
      </div>
      <div className="docs-diff-body scroll-x" style={{ maxHeight }}>
        {rows.map((row, idx) => {
          if (row.kind === 'gap') {
            return (
              <div key={`g-${idx}`} className="docs-diff-row is-gap">
                <span className="docs-diff-ln" aria-hidden>⋯</span>
                <span className="docs-diff-sign" aria-hidden />
                <span className="docs-diff-code">{t('docs.diff.omitted', { n: row.omitted ?? 0 })}</span>
              </div>
            )
          }
          const ln = row.kind === 'del' ? row.leftLine : (row.rightLine ?? row.leftLine)
          const sign = row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ' '
          return (
            <div key={idx} className={cx('docs-diff-row', `is-${row.kind}`)}>
              <span className="docs-diff-ln">{ln ?? ''}</span>
              <span className="docs-diff-sign" aria-hidden>{sign}</span>
              <span className="docs-diff-code">{row.text || ' '}</span>
            </div>
          )
        })}
      </div>
      {diff.hasCollapsed && (
        <button
          type="button"
          className="docs-diff-toggle"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? t('docs.diff.showCompact') : t('docs.diff.showFull', { n: diff.totalLines })}
        </button>
      )}
    </div>
  )
}
