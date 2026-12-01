/**
 * Orca Source Control / Changes panel for the right sidebar.
 *
 * Adapted from Orca (MIT, Lovecast Inc.) right-sidebar/source-control/listing (UncommittedEntryRow, DiffLineCounts):
 * compact 32px header toolbar, crisp single-line file rows with semantic FileTypeIcon, A/M status letters,
 * tabular +N −M counts, inline syntax-colored DiffBlock expansion, and 1-click open full file in Explorer.
 */
import { useEffect, useMemo, useState } from 'react'
import { ExternalLink, GitBranch, ListCollapse } from 'lucide-react'
import { ChevronDown, ChevronRight } from '../../ui/icons'
import { DiffBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'
import { FileTypeIcon } from './fileIcons'
import { baseName } from './model'
import { patchSessionInspectorUi, readSessionInspectorUi } from './fileSessionStore'
import type { InspectorStore } from './useInspector'

function dirLabel(path: string): string {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return slash > 0 ? path.slice(0, slash) : ''
}

export function ChangesTab({ store }: { store: InspectorStore }) {
  const t = useT()
  const changes = store.changes
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => ({
    ...(readSessionInspectorUi(store.cacheKey).expandedDiffs ?? {}),
  }))

  const updateExpanded = (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => {
    setExpanded((prev) => {
      const next = updater(prev)
      patchSessionInspectorUi(store.cacheKey, { expandedDiffs: next })
      return next
    })
  }

  // When chat deep-links to a specific file diff, auto-expand and scroll to it.
  useEffect(() => {
    const target = store.activeDiffPath
    if (!target) return
    setExpanded((prev) => {
      if (prev[target] === true) return prev
      const next = { ...prev, [target]: true }
      patchSessionInspectorUi(store.cacheKey, { expandedDiffs: next })
      return next
    })
    const id = `orca-chg-${encodeURIComponent(target)}`
    window.requestAnimationFrame(() => {
      document.getElementById(id)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
  }, [store.activeDiffPath, store.cacheKey])

  const totals = useMemo(() => {
    let added = 0
    let removed = 0
    for (const c of changes) {
      added += c.added
      removed += c.removed
    }
    return { added, removed }
  }, [changes])

  const isRowOpen = (path: string, idx: number): boolean => {
    if (expanded[path] !== undefined) return expanded[path]!
    return store.activeDiffPath === path || (store.activeDiffPath === null && idx === 0 && changes.length <= 4)
  }

  const anyOpen = changes.some((item, idx) => isRowOpen(item.path, idx))
  const collapseAll = () => {
    const next: Record<string, boolean> = {}
    for (const item of changes) next[item.path] = false
    updateExpanded(() => next)
  }

  const labels = useMemo(() => ({
    copy: t('cx.copy'),
    copied: t('cx.copied'),
    codeLabel: t('cx.tool.code'),
    wrapLabel: t('cx.tool.wrap'),
    unwrapLabel: t('cx.tool.unwrap'),
    collapse: t('cx.fold.less'),
    collapseAria: t('cx.fold.less'),
    expand: (n: number) => t('cx.tool.moreLines', { n }),
    expandAria: (n: number) => t('cx.tool.moreLines', { n }),
    commandLine: (n: number) => t('cx.tool.commandLine', { n }),
    signal: (s: string) => s,
    exitCode: (n: number) => t('cx.tool.exitCode', { n }),
    noExitCode: t('cx.tool.stopped'),
    running: t('cx.agent.running'),
    failed: t('cx.agent.failed'),
    done: t('cx.agent.done'),
    noOutput: t('cx.tool.noOutput'),
    window: (shown: number, total: number) => t('cx.tool.lines', { shown, total }),
  }), [t])

  return (
    <div className="orca-sc-panel" data-testid="inspector-changes">
      <div className="orca-pane-toolbar">
        <span className="orca-pane-title">
          <GitBranch size={13} strokeWidth={1.8} aria-hidden />
          <span>{t('wb.tabs.changes')}</span>
          {changes.length > 0 && <span className="orca-pane-count">{changes.length}</span>}
        </span>
        {changes.length > 0 && (
          <div className="orca-pane-actions">
            <span className="orca-sc-totals" aria-label={`+${totals.added} -${totals.removed}`}>
              {totals.added > 0 && <span className="orca-sc-add">+{totals.added}</span>}
              {totals.removed > 0 && <span className="orca-sc-del">−{totals.removed}</span>}
            </span>
            <button
              type="button"
              className="orca-icon-btn"
              disabled={!anyOpen}
              title={t('wb.fe.collapseAll')}
              aria-label={t('wb.fe.collapseAll')}
              onClick={collapseAll}
            >
              <ListCollapse size={13} aria-hidden />
            </button>
          </div>
        )}
      </div>

      {changes.length === 0 ? (
        <div className="orca-pane-empty">
          <GitBranch size={20} strokeWidth={1.5} aria-hidden />
          <p>{t('wb.changes.empty')}</p>
        </div>
      ) : (
        <div className="orca-sc-scroll">
          <ul className="orca-sc-list" role="list">
            {changes.map((item, idx) => {
              const isSelected = store.activeDiffPath === item.path
              const isOpen = isRowOpen(item.path, idx)
              const dir = dirLabel(item.path)
              const name = baseName(item.path)
              return (
                <li
                  key={item.path}
                  id={`orca-chg-${encodeURIComponent(item.path)}`}
                  className={cx('orca-sc-item', isSelected && 'is-current')}
                >
                  <div className={cx('orca-sc-row', isOpen && 'is-open')}>
                    <button
                      type="button"
                      className="orca-sc-row-main"
                      aria-expanded={isOpen}
                      title={item.path}
                      onClick={() => updateExpanded((prev) => ({ ...prev, [item.path]: !isOpen }))}
                    >
                      {isOpen
                        ? <ChevronDown size={12} className="orca-sc-chev" aria-hidden />
                        : <ChevronRight size={12} className="orca-sc-chev" aria-hidden />}
                      <FileTypeIcon name={name} size={14} />
                      <span className="orca-sc-name">{name}</span>
                      {dir && <span className="orca-sc-dir">{dir}</span>}
                      <span className="orca-sc-counts">
                        {item.added > 0 && <span className="orca-sc-add">+{item.added}</span>}
                        {item.removed > 0 && <span className="orca-sc-del">−{item.removed}</span>}
                      </span>
                      <span className={cx('orca-sc-status', item.isNew ? 'is-added' : 'is-modified')} aria-hidden>
                        {item.isNew ? 'A' : 'M'}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="orca-sc-open"
                      title={t('wb.changes.openFile')}
                      aria-label={t('wb.changes.openFile')}
                      onClick={() => store.openFile({ path: item.path })}
                    >
                      <ExternalLink size={12} aria-hidden />
                    </button>
                  </div>
                  {isOpen && (
                    <div className="orca-sc-diff">
                      <DiffBlock
                        diffs={item.diffs.map((d) => ({ ...d, oldText: d.oldText ?? null }))}
                        labels={labels}
                      />
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
