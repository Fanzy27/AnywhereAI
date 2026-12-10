/**
 * E4 Existing Messy Docs Cleanup Modal:
 * - Scans current loaded Vault docs into 3 checkable groups with group-level & per-item toggles.
 * - Applies all selected changes in ONE atomic changeset via `/api/v1/docs/commit` (or `docBackend().commit`),
 *   records the changeset ID persistently for 7 days, and exposes a persistent 「撤回本次批量整理」 control.
 */
import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Archive, CheckCircle2, ChevronDown, ChevronRight, Copy, ExternalLink, FolderKanban, Loader2, RotateCcw, Sparkles } from 'lucide-react'
import { Button, Overlay, Pill, cx } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { useStore } from '../../lib/store'
import { docBackend, hubClient, useLiveMode } from '../../lib/api'
import { UI_SESSION } from '../../lib/api/docBackend'
import { docSync } from '../live/docSync'
import {
  CLEANUP_MAX_BATCH,
  activeCleanupBatches,
  buildCleanupCommitWrites,
  chunkCleanupWrites,
  formatCleanupCommitError,
  scanVaultForCleanup,
  type CleanupBatchRecord,
  type CleanupDocInput,
  type CleanupGroupId,
  type CleanupSuggestion,
} from './docsCleanupModel'

const GROUP_META: Record<CleanupGroupId, { titleKey: string; descKey: string; Icon: typeof FolderKanban }> = {
  fold_agent_system: {
    titleKey: 'docs.cleanup.group.fold',
    descKey: 'docs.cleanup.group.foldDesc',
    Icon: FolderKanban,
  },
  archive_stale_logs: {
    titleKey: 'docs.cleanup.group.archive',
    descKey: 'docs.cleanup.group.archiveDesc',
    Icon: Archive,
  },
  merge_duplicates: {
    titleKey: 'docs.cleanup.group.duplicates',
    descKey: 'docs.cleanup.group.duplicatesDesc',
    Icon: Copy,
  },
}

export interface DocsCleanupModalProps {
  open: boolean
  docs: readonly CleanupDocInput[]
  history: readonly CleanupBatchRecord[]
  onApplied: (record: Omit<CleanupBatchRecord, 'expiresAt'>) => void
  onUndoBatch: (record: CleanupBatchRecord) => Promise<void>
  onOpenDoc: (path: string) => void
  onClose: () => void
}

export function DocsCleanupModal({
  open,
  docs,
  history,
  onApplied,
  onUndoBatch,
  onOpenDoc,
  onClose,
}: DocsCleanupModalProps) {
  const t = useT()
  const lang = useLang()
  const live = useLiveMode()
  const { putDocumentBody, toast } = useStore()

  const scan = useMemo(() => (open ? scanVaultForCleanup(docs) : { groups: [], totalCount: 0 }), [open, docs])
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [expandedGroups, setExpandedGroups] = useState<Set<CleanupGroupId>>(
    () => new Set(['fold_agent_system', 'archive_stale_logs', 'merge_duplicates']),
  )
  const [applying, setApplying] = useState(false)
  const [batchProgress, setBatchProgress] = useState<{ cur: number; total: number } | null>(null)
  const [undoingId, setUndoingId] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    const defaults = new Set<string>()
    for (const g of scan.groups) {
      for (const item of g.items) {
        if (item.defaultSelected && !item.hasPreexistingIssues) defaults.add(item.id)
      }
    }
    setSelectedIds(defaults)
    setErrorMsg(null)
    setBatchProgress(null)
  }, [open, scan])

  const allItems = useMemo(() => scan.groups.flatMap((g) => g.items), [scan])
  const selectedItems = useMemo(
    () => allItems.filter((it) => !it.hasPreexistingIssues && selectedIds.has(it.id)),
    [allItems, selectedIds],
  )
  const activeHistory = useMemo(() => activeCleanupBatches(history), [history])

  const toggleItem = (item: CleanupSuggestion) => {
    if (item.hasPreexistingIssues) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(item.id)) next.delete(item.id)
      else next.add(item.id)
      return next
    })
  }

  const toggleGroup = (items: readonly CleanupSuggestion[]) => {
    const selectable = items.filter((it) => !it.hasPreexistingIssues)
    if (selectable.length === 0) return
    const allChecked = selectable.every((it) => selectedIds.has(it.id))
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const it of selectable) {
        if (allChecked) next.delete(it.id)
        else next.add(it.id)
      }
      return next
    })
  }

  const toggleExpandGroup = (gid: CleanupGroupId) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(gid)) next.delete(gid)
      else next.add(gid)
      return next
    })
  }

  const handleApply = async () => {
    if (selectedItems.length === 0 || applying) return
    setApplying(true)
    setErrorMsg(null)
    const writes = buildCleanupCommitWrites(selectedItems)
    if (writes.length === 0) {
      setApplying(false)
      toast(t('docs.cleanup.noChanges'))
      return
    }
    const itemGroupByPath = new Map(selectedItems.map((it) => [it.path, it.group]))
    const docBodyMap = new Map(docs.map((d) => [d.path, d.body]))
    const chunks = chunkCleanupWrites(writes, CLEANUP_MAX_BATCH)

    try {
      let appliedCount = 0

      if (live) {
        for (let ci = 0; ci < chunks.length; ci++) {
          const chunk = chunks[ci]!
          if (chunks.length > 1) setBatchProgress({ cur: ci + 1, total: chunks.length })
          const counts: Record<CleanupGroupId, number> = {
            fold_agent_system: 0,
            archive_stale_logs: 0,
            merge_duplicates: 0,
          }
          for (const w of chunk) {
            const g = itemGroupByPath.get(w.path)
            if (g) counts[g] += 1
          }
          const description = `docs-cleanup: fold=${counts.fold_agent_system}, archive=${counts.archive_stale_logs}, duplicates=${counts.merge_duplicates}`
          let changesetId = ''

          if (chunk.length === 1) {
            const single = chunk[0]!
            const baseRevision = docSync.revisionOf(single.path)
            const res = await docBackend().commit({
              path: single.path,
              body: single.body,
              ...(baseRevision !== undefined ? { baseRevision } : {}),
              lang,
              description,
            })
            if (!res.ok) {
              throw new Error(formatCleanupCommitError(res, 422, t))
            }
            changesetId = res.changesetId?.trim() ?? ''
          } else {
            // Single atomic multi-document changeset on `/api/v1/docs/commit` (chunked <= MAX_BATCH=200)
            const r = await hubClient.raw('POST', '/api/v1/docs/commit', {
              body: {
                session: UI_SESSION,
                lang,
                description,
                writes: chunk.map((w) => {
                  const baseRev = docSync.revisionOf(w.path)
                  return {
                    path: w.path,
                    body: w.body,
                    ...(baseRev !== undefined ? { base_revision: baseRev } : {}),
                  }
                }),
                deletes: [],
              },
            })
            const json = r.json as Record<string, unknown> | null
            if (!json || json.ok !== true) {
              throw new Error(formatCleanupCommitError(json, r.status, t))
            }
            changesetId = typeof json.changeset_id === 'string' ? json.changeset_id.trim() : ''
          }

          // Only record an undo entry when the server actually persisted a real changeset_id.
          if (changesetId) {
            const appliedAt = Date.now()
            appliedCount += chunk.length
            onApplied({
              id: changesetId,
              changesetId,
              appliedAt,
              itemCount: chunk.length,
              counts,
              paths: chunk.map((w) => w.path),
            })
          }
        }
        await docSync.hydrate()
      } else {
        const counts: Record<CleanupGroupId, number> = {
          fold_agent_system: 0,
          archive_stale_logs: 0,
          merge_duplicates: 0,
        }
        const localSnapshots: Record<string, string> = {}
        const nowIso = new Date().toISOString().slice(0, 19)
        for (const w of writes) {
          const g = itemGroupByPath.get(w.path)
          if (g) counts[g] += 1
          const prev = docBodyMap.get(w.path)
          if (prev !== undefined) localSnapshots[w.path] = prev
          putDocumentBody(w.path, w.body, { updatedAt: nowIso, by: 'human' })
        }
        const appliedAt = Date.now()
        const changesetId = `local-cleanup-${appliedAt.toString(36)}`
        appliedCount = writes.length
        onApplied({
          id: changesetId,
          changesetId,
          appliedAt,
          itemCount: writes.length,
          counts,
          paths: writes.map((w) => w.path),
          localSnapshots,
        })
      }

      if (appliedCount > 0) {
        toast(t('docs.cleanup.applied', { n: appliedCount }), { tone: 'ok' })
      } else {
        toast(t('docs.cleanup.noChanges'))
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setApplying(false)
      setBatchProgress(null)
    }
  }

  return (
    <Overlay open={open} title={t('docs.cleanup.title')} onClose={onClose}>
      <div className="docs-cleanup" data-testid="docs-cleanup-modal">
        <p className="muted docs-cleanup-lead">{t('docs.cleanup.desc')}</p>

        {activeHistory.length > 0 && (
          <section className="docs-cleanup-hist" aria-label={t('docs.cleanup.recentTitle')} data-testid="docs-cleanup-undo-list">
            <div className="eyebrow">{t('docs.cleanup.recentTitle')}</div>
            <ul className="docs-cleanup-hist-list">
              {activeHistory.slice(0, 3).map((rec) => {
                const daysLeft = Math.max(1, Math.ceil((rec.expiresAt - Date.now()) / (24 * 60 * 60 * 1000)))
                const busy = undoingId === rec.id
                return (
                  <li key={rec.id} className="docs-cleanup-hist-row">
                    <div className="docs-cleanup-hist-info">
                      <strong>{t('docs.cleanup.histSummary', { n: rec.itemCount })}</strong>
                      <span className="faint">
                        {relTime(new Date(rec.appliedAt).toISOString(), lang)} · {t('docs.cleanup.undoWindow', { days: daysLeft })}
                      </span>
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={busy ? Loader2 : RotateCcw}
                      disabled={busy}
                      data-testid={`docs-cleanup-undo-${rec.id}`}
                      onClick={() => {
                        setUndoingId(rec.id)
                        void onUndoBatch(rec).finally(() => setUndoingId(null))
                      }}
                    >
                      {t('docs.cleanup.undoAction')}
                    </Button>
                  </li>
                )
              })}
            </ul>
          </section>
        )}

        {scan.totalCount === 0 ? (
          <div className="docs-cleanup-empty" data-testid="docs-cleanup-empty">
            <CheckCircle2 size={24} aria-hidden />
            <strong>{t('docs.cleanup.cleanTitle')}</strong>
            <p className="muted">{t('docs.cleanup.cleanDesc')}</p>
          </div>
        ) : (
          <div className="docs-cleanup-groups">
            {scan.groups.map((group) => {
              const meta = GROUP_META[group.id]
              const Icon = meta.Icon
              const expanded = expandedGroups.has(group.id)
              const selectableItems = group.items.filter((it) => !it.hasPreexistingIssues)
              const checkedCount = selectableItems.filter((it) => selectedIds.has(it.id)).length
              const allChecked = selectableItems.length > 0 && checkedCount === selectableItems.length
              return (
                <section key={group.id} className="docs-cleanup-group" data-testid={`docs-cleanup-group-${group.id}`}>
                  <div className="docs-cleanup-group-head">
                    <label className="docs-cleanup-check">
                      <input
                        type="checkbox"
                        checked={allChecked}
                        disabled={selectableItems.length === 0}
                        ref={(el) => {
                          if (el) el.indeterminate = checkedCount > 0 && checkedCount < selectableItems.length
                        }}
                        onChange={() => toggleGroup(group.items)}
                        aria-label={t(meta.titleKey)}
                      />
                    </label>
                    <button
                      type="button"
                      className="docs-cleanup-group-btn"
                      aria-expanded={expanded}
                      onClick={() => toggleExpandGroup(group.id)}
                    >
                      {expanded ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                      <Icon size={14} aria-hidden />
                      <span className="docs-cleanup-group-copy">
                        <span className="docs-cleanup-group-title">{t(meta.titleKey)}</span>
                        <span className="faint docs-cleanup-group-desc">{t(meta.descKey)}</span>
                      </span>
                      <Pill tone={checkedCount > 0 ? 'accent' : undefined}>
                        {checkedCount}/{group.items.length}
                      </Pill>
                    </button>
                  </div>

                  {expanded && (
                    group.items.length === 0 ? (
                      <p className="faint docs-cleanup-group-empty">{t('docs.cleanup.groupEmpty')}</p>
                    ) : (
                      <ul className="docs-cleanup-items">
                        {group.items.map((item) => {
                          const invalid = Boolean(item.hasPreexistingIssues)
                          const checked = !invalid && selectedIds.has(item.id)
                          const issueMsg = item.firstIssue
                            ? (() => {
                                const k = `docs.err.${item.firstIssue.code}.msg`
                                const tr = t(k, item.firstIssue.params)
                                return tr !== k ? tr : item.firstIssue.code
                              })()
                            : ''
                          return (
                            <li key={item.id} className={cx('docs-cleanup-item', checked && 'is-checked', invalid && 'is-invalid')}>
                              <label className="docs-cleanup-item-lbl">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  disabled={invalid}
                                  onChange={() => toggleItem(item)}
                                />
                                <span className="docs-cleanup-item-main">
                                  <span className="docs-cleanup-item-top">
                                    <strong className="clamp-1">{item.title}</strong>
                                    <code className="docs-cleanup-path">{item.path}</code>
                                  </span>
                                  <span className="faint docs-cleanup-reason">
                                    {t(item.reasonKey, item.reasonParams)}
                                  </span>
                                  {invalid && item.firstIssue && (
                                    <span className="docs-cleanup-preissue" data-testid="docs-cleanup-preissue">
                                      <AlertTriangle size={12} aria-hidden />
                                      <span>{t('docs.cleanup.preexistingIssue', { line: item.firstIssue.line, issue: issueMsg })}</span>
                                      <button
                                        type="button"
                                        className="docs-cleanup-fix-link"
                                        onClick={(e) => { e.preventDefault(); e.stopPropagation(); onClose(); onOpenDoc(item.path) }}
                                      >
                                        {t('docs.cleanup.fixDoc')}
                                      </button>
                                    </span>
                                  )}
                                </span>
                              </label>
                              <button
                                type="button"
                                className="docs-cleanup-open"
                                title={t('docs.cleanup.previewDoc')}
                                aria-label={t('docs.cleanup.previewDoc')}
                                onClick={() => { onClose(); onOpenDoc(item.path) }}
                              >
                                <ExternalLink size={13} aria-hidden />
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    )
                  )}
                </section>
              )
            })}
          </div>
        )}

        {errorMsg && (
          <div className="docs-cleanup-err" role="alert">
            {t('docs.cleanup.failed', { reason: errorMsg })}
          </div>
        )}

        <div className="docs-cleanup-foot">
          <span className="faint">
            {t('docs.cleanup.selectedCount', { n: selectedItems.length, total: scan.totalCount })}
          </span>
          <div className="row gap-2">
            <Button variant="ghost" onClick={onClose}>{t('common.close')}</Button>
            {scan.totalCount > 0 && (
              <Button
                variant="primary"
                icon={applying ? Loader2 : Sparkles}
                disabled={selectedItems.length === 0 || applying}
                data-testid="docs-cleanup-apply-btn"
                onClick={() => { void handleApply() }}
              >
                {applying
                  ? (batchProgress ? t('docs.cleanup.batchProgress', batchProgress) : t('docs.cleanup.applying'))
                  : t('docs.cleanup.applyAction', { n: selectedItems.length })}
              </Button>
            )}
          </div>
        </div>
      </div>
    </Overlay>
  )
}
