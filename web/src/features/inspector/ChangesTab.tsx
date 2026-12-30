/**
 * Orca Source Control / Changes panel for the right sidebar.
 *
 * Adapted from Orca (MIT, Lovecast Inc.) right-sidebar/source-control/listing (UncommittedEntryRow, DiffLineCounts):
 * compact 32px header toolbar, crisp single-line file rows with semantic FileTypeIcon, A/M status letters,
 * tabular +N −M counts, inline syntax-colored DiffBlock expansion, and 1-click open full file in Explorer.
 */
import { useCallback, useEffect, useMemo, useState, type MouseEvent } from 'react'
import { Copy, ExternalLink, FolderOpen, GitBranch, ListCollapse } from 'lucide-react'
import { ChevronDown, ChevronRight } from '../../ui/icons'
import { DiffBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import { useT } from '../../lib/i18n'
import { useFileReveal } from '../../lib/fileReveal'
import { cx } from '../../ui'
import { FileTypeIcon } from './fileIcons'
import { FileContextMenu, type FileContextMenuState } from './FileContextMenu'
import { baseName } from './model'
import { patchSessionInspectorUi, readSessionInspectorUi } from './fileSessionStore'
import { classifyFileKind, formatFileBytes, isBinaryViewerKind } from './viewers/fileKind'
import { InspectorAnnotationOverlay } from './InspectorAnnotationOverlay'
import type { InspectorStore } from './useInspector'

export const MAX_INLINE_DIFF_CHARS = 200_000
export const MAX_INLINE_DIFF_LINES = 4_000

function hasBinaryControlText(text: string | null | undefined): boolean {
  if (!text) return false
  const limit = Math.min(text.length, 8192)
  let control = 0
  for (let i = 0; i < limit; i++) {
    const code = text.charCodeAt(i)
    if (code === 0) return true
    if (code < 32 && code !== 9 && code !== 10 && code !== 13 && code !== 12 && code !== 27) control++
  }
  return control / limit > 0.05
}

/** Classify whether a file's inline diff is binary or too large to render eagerly in `DiffBlock`. */
export function classifyDiffEntries(
  path: string,
  diffs: readonly { oldText?: string | null; newText?: string | null }[],
): { isBinary: boolean; isLarge: boolean; totalChars: number; totalLines: number } {
  const isBinary =
    isBinaryViewerKind(classifyFileKind(path).kind)
    || diffs.some((d) => hasBinaryControlText(d.oldText) || hasBinaryControlText(d.newText))
  let totalChars = 0
  let totalLines = 0
  for (const d of diffs) {
    if (d.oldText) {
      totalChars += d.oldText.length
      totalLines += d.oldText.split('\n').length
    }
    if (d.newText) {
      totalChars += d.newText.length
      totalLines += d.newText.split('\n').length
    }
  }
  const isLarge = totalChars > MAX_INLINE_DIFF_CHARS || totalLines > MAX_INLINE_DIFF_LINES
  return { isBinary, isLarge, totalChars, totalLines }
}

function dirLabel(path: string): string {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return slash > 0 ? path.slice(0, slash) : ''
}

export function ChangesTab({
  store,
  embedded = false,
  collapseAllTick = 0,
  deviceId,
  sessionId,
  cwd,
  onOpenFile,
}: {
  store: InspectorStore
  /** When embedded inside FilesTab's unified navigation bar, omit the redundant inner toolbar. */
  embedded?: boolean
  /** External signal from parent toolbar to collapse all expanded diff rows. */
  collapseAllTick?: number
  deviceId?: string
  sessionId?: string
  cwd?: string
  /** Optional override for opening a full file (supports in-tab navigation or Cmd/Ctrl+click new tab). */
  onOpenFile?: (path: string, opts?: { newTab?: boolean }) => void
}) {
  const t = useT()
  const changes = store.changes
  const fileReveal = useFileReveal({ deviceId, sessionId, baseDir: cwd })
  const [ctxMenu, setCtxMenu] = useState<FileContextMenuState | null>(null)
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => ({
    ...(readSessionInspectorUi(store.cacheKey).expandedDiffs ?? {}),
  }))
  const [forceShowLarge, setForceShowLarge] = useState<Record<string, boolean>>({})
  useEffect(() => {
    setForceShowLarge({})
  }, [store.cacheKey])

  const updateExpanded = (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => {
    setExpanded((prev) => {
      const next = updater(prev)
      patchSessionInspectorUi(store.cacheKey, { expandedDiffs: next })
      return next
    })
  }

  useEffect(() => {
    if (collapseAllTick <= 0) return
    const next: Record<string, boolean> = {}
    for (const item of changes) next[item.path] = false
    updateExpanded(() => next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collapseAllTick])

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

  const openFullFile = useCallback((path: string, ev?: { metaKey?: boolean; ctrlKey?: boolean }) => {
    const newTab = Boolean(ev?.metaKey || ev?.ctrlKey)
    if (onOpenFile) onOpenFile(path, { newTab })
    else store.openFile({ path })
  }, [onOpenFile, store])

  const openChangeMenu = useCallback((path: string, ev: MouseEvent) => {
    ev.preventDefault()
    ev.stopPropagation()
    setCtxMenu({
      x: ev.clientX,
      y: ev.clientY,
      items: [
        {
          id: 'copy-path',
          label: t('wb.reveal.copyAbsolutePath'),
          icon: <Copy size={13} />,
          onSelect: () => { void fileReveal.copyPath(path) },
        },
        {
          id: 'open',
          label: t('wb.changes.openFile'),
          icon: <ExternalLink size={13} />,
          onSelect: () => openFullFile(path),
        },
        {
          id: 'open-newtab',
          label: t('wb.fe.openInNewTab'),
          icon: <ExternalLink size={13} />,
          onSelect: () => openFullFile(path, { metaKey: true }),
        },
        {
          id: 'reveal',
          label: fileReveal.label,
          hint: fileReveal.hint,
          disabled: !fileReveal.canRevealNative,
          icon: <FolderOpen size={13} />,
          separatorBefore: true,
          onSelect: () => { void fileReveal.reveal(path) },
        },
      ],
    })
  }, [t, openFullFile, fileReveal])

  return (
    <div className={cx('orca-sc-panel', embedded && 'is-embedded')} data-testid="inspector-changes">
      {!embedded && (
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
      )}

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
                  <div className={cx('orca-sc-row', isOpen && 'is-open')} onContextMenu={(e) => openChangeMenu(item.path, e)}>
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
                      data-testid="changes-reveal-btn"
                      title={fileReveal.hint}
                      aria-label={fileReveal.label}
                      onClick={(e) => {
                        e.stopPropagation()
                        void fileReveal.reveal(item.path)
                      }}
                    >
                      <FolderOpen size={12} aria-hidden />
                    </button>
                    <button
                      type="button"
                      className="orca-sc-open"
                      title={t('wb.changes.openFile')}
                      aria-label={t('wb.changes.openFile')}
                      onClick={(e) => openFullFile(item.path, e)}
                    >
                      <ExternalLink size={12} aria-hidden />
                    </button>
                  </div>
                  {isOpen && (() => {
                    const diffMeta = classifyDiffEntries(item.path, item.diffs)
                    if (diffMeta.isBinary) {
                      return (
                        <div className="orca-sc-diff" data-diff-guard="binary">
                          <div className="orca-pane-empty" style={{ padding: '12px 10px' }}>
                            <p>{t('wb.preview.binaryUnsupported')}</p>
                            <button type="button" className="cx-link-btn" onClick={(e) => openFullFile(item.path, e)}>
                              {t('wb.changes.openFile')}
                            </button>
                          </div>
                        </div>
                      )
                    }
                    if (diffMeta.isLarge && !forceShowLarge[item.path]) {
                      return (
                        <div className="orca-sc-diff" data-diff-guard="large">
                          <div className="orca-pane-empty" style={{ padding: '12px 10px' }}>
                            <p>{t('cx.tool.lines', { shown: 0, total: diffMeta.totalLines })} ({formatFileBytes(diffMeta.totalChars)})</p>
                            <div className="row gap-2">
                              <button
                                type="button"
                                className="cx-link-btn"
                                onClick={() => setForceShowLarge((prev) => ({ ...prev, [item.path]: true }))}
                              >
                                {t('cx.tool.expand')}
                              </button>
                              <button type="button" className="cx-link-btn" onClick={(e) => openFullFile(item.path, e)}>
                                {t('wb.changes.openFile')}
                              </button>
                            </div>
                          </div>
                        </div>
                      )
                    }
                    return (
                      <div className="orca-sc-diff" data-diff-path={item.path}>
                        <InspectorAnnotationOverlay
                          path={item.path}
                          viewerKind="diff"
                          deviceId={deviceId}
                        >
                          <DiffBlock
                            diffs={item.diffs.map((d) => ({ ...d, oldText: d.oldText ?? null }))}
                            labels={labels}
                          />
                        </InspectorAnnotationOverlay>
                      </div>
                    )
                  })()}
                </li>
              )
            })}
          </ul>
        </div>
      )}
      <FileContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} />
    </div>
  )
}
