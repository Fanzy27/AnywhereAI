/**
 * Compact expandable Code-Change Evidence Snapshot (v4 §D):
 * Displays `改动 N 个文件 (+X / -Y)` + test pass/fail pill inline, expanding to file stats,
 * diff summary, and test output snapshot so mobile & offline users can verify real code changes.
 */
import { useMemo, useState } from 'react'
import { CheckCircle2, ChevronDown, ChevronRight, FileDiff, Terminal, XCircle } from 'lucide-react'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'
import { normalizeDiffSnapshot } from './acceptanceCollabModel'

export function DiffSnapshotBlock({
  snapshot,
  defaultExpanded = false,
  testIdPrefix = 'acceptance-diff-snapshot',
}: {
  snapshot: unknown
  defaultExpanded?: boolean
  testIdPrefix?: string
}) {
  const t = useT()
  const [expanded, setExpanded] = useState(defaultExpanded)
  const norm = useMemo(() => normalizeDiffSnapshot(snapshot), [snapshot])
  if (!norm) return null

  const hasDetail = norm.files.length > 0 || Boolean(norm.diffStat) || Boolean(norm.testOutput)

  return (
    <div className="ext-diff-snap" data-testid={testIdPrefix}>
      <button
        type="button"
        className={cx('ext-diff-snap-head', expanded && 'is-open')}
        aria-expanded={expanded}
        disabled={!hasDetail}
        onClick={() => hasDetail && setExpanded((v) => !v)}
      >
        <span className="ext-diff-snap-left">
          <FileDiff size={13} aria-hidden />
          <span className="ext-diff-snap-summary">
            {t('inbox.extract.acceptance.diffSnapshotSummary', {
              files: norm.filesChanged,
              added: norm.additions,
              removed: norm.deletions,
            })}
          </span>
          {norm.testPassed === true && (
            <span className="ext-diff-test-pill is-ok">
              <CheckCircle2 size={11} aria-hidden />
              {t('inbox.extract.acceptance.diffTestPassed')}
            </span>
          )}
          {norm.testPassed === false && (
            <span className="ext-diff-test-pill is-fail">
              <XCircle size={11} aria-hidden />
              {t('inbox.extract.acceptance.diffTestFailed')}
            </span>
          )}
          {norm.testPassed === undefined && norm.testOutput && (
            <span className="ext-diff-test-pill">
              <Terminal size={11} aria-hidden />
              {t('inbox.extract.acceptance.diffTestOutput')}
            </span>
          )}
        </span>
        {hasDetail && (
          <span className="ext-diff-snap-toggle">
            <span>{t(expanded ? 'inbox.extract.acceptance.diffSnapshotCollapse' : 'inbox.extract.acceptance.diffSnapshotExpand')}</span>
            {expanded ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
          </span>
        )}
      </button>

      {expanded && hasDetail && (
        <div className="ext-diff-snap-body" data-testid={`${testIdPrefix}-body`}>
          {norm.files.length > 0 && (
            <ul className="ext-diff-file-list">
              {norm.files.map((f) => (
                <li key={f.path} className="ext-diff-file-row">
                  <span className="ext-diff-file-path">{f.path}</span>
                  {(f.additions !== undefined || f.deletions !== undefined) && (
                    <span className="ext-diff-file-stat">
                      {f.additions !== undefined && <span className="is-add">+{f.additions}</span>}
                      {f.deletions !== undefined && <span className="is-del">-{f.deletions}</span>}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}

          {norm.diffStat && (
            <pre className="ext-diff-pre">{norm.diffStat}</pre>
          )}

          {norm.testOutput && (
            <div className="ext-diff-test-sec">
              <div className="ext-acc-sec-h">
                {norm.testCommand ? `${t('inbox.extract.acceptance.diffTestOutput')} · ${norm.testCommand}` : t('inbox.extract.acceptance.diffTestOutput')}
              </div>
              <pre className="ext-diff-pre is-test">{norm.testOutput}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
