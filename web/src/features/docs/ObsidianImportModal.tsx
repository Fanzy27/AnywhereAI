/**
 * Two-step Obsidian Vault Importer modal (Preview -> Apply + One-Click Undo).
 * Supports zero-dep `.zip` archives, `<input webkitdirectory>`, and drag-and-drop folders.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, FileArchive, FolderUp, RotateCcw, ShieldAlert } from 'lucide-react'
import { BrandIcon, Button, Overlay, Pill, cx } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { docBackend, useLiveMode } from '../../lib/api'
import { uploadAttachment } from '../../lib/api/attachments'
import { isApiError } from '../../lib/api/client'
import type {
  ObsidianApplyResponse,
  ObsidianCollisionStrategy,
  ObsidianPreviewResponse,
} from '../../lib/api/docBackend'
import { docSync } from '../live/docSync'
import { errText } from '../live/errors'
import {
  ZipError,
  findReferencedAttachments,
  readDataTransferVault,
  readFileListVault,
  readZipVault,
  type ParsedVault,
  type VaultBinaryFile,
} from '../../lib/zipReader'

type Step = 'pick' | 'preview' | 'done'

export function ObsidianImportModal({ open, onClose, onGoServer, onGoDocs }: {
  open: boolean
  onClose: () => void
  onGoServer?: () => void
  onGoDocs?: () => void
}) {
  const t = useT()
  const lang = useLang()
  const live = useLiveMode()
  const { toast } = useStore()

  const folderInputRef = useRef<HTMLInputElement>(null)
  const zipInputRef = useRef<HTMLInputElement>(null)
  const abortRef = useRef<AbortController | null>(null)

  const [step, setStep] = useState<Step>('pick')
  const [dragging, setDragging] = useState(false)
  const [vault, setVault] = useState<ParsedVault | null>(null)
  const [collision, setCollision] = useState<ObsidianCollisionStrategy>('rename')
  const [preview, setPreview] = useState<ObsidianPreviewResponse | null>(null)
  const [applied, setApplied] = useState<ObsidianApplyResponse | null>(null)
  const [busyMsg, setBusyMsg] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [undone, setUndone] = useState(false)
  const [undoing, setUndoing] = useState(false)

  useEffect(() => {
    const el = folderInputRef.current
    if (!el) return
    el.setAttribute('webkitdirectory', '')
    el.setAttribute('directory', '')
  }, [open, step])

  const resetAll = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    setStep('pick')
    setDragging(false)
    setVault(null)
    setPreview(null)
    setApplied(null)
    setBusyMsg(null)
    setErrorMsg(null)
    setUndone(false)
    setUndoing(false)
  }, [])

  useEffect(() => {
    if (!open) resetAll()
  }, [open, resetAll])

  const referencedAttachments = useMemo<VaultBinaryFile[]>(() => {
    if (!vault) return []
    return findReferencedAttachments(vault.textFiles, vault.binaryFiles)
  }, [vault])

  const formatZipOrApiError = useCallback((e: unknown): string => {
    if (e instanceof ZipError) {
      if (e.code === 'E_ZIP_ENCRYPTED') return t('settings.import.zipEncrypted')
      if (e.code === 'E_ZIP_ZIP64') return t('settings.import.zip64')
      if (e.code === 'E_ZIP_UNSUPPORTED_METHOD' || e.code === 'E_ZIP_UNSUPPORTED_RUNTIME') return t('settings.import.zipUnsupported')
      return t('settings.import.zipInvalid')
    }
    if (isApiError(e)) return t('settings.import.failed', { error: errText(t, e.code) })
    return t('settings.import.failed', { error: e instanceof Error ? e.message : String(e) })
  }, [t])

  const runPreview = useCallback(async (nextVault: ParsedVault, strategy: ObsidianCollisionStrategy) => {
    abortRef.current?.abort()
    const ctl = new AbortController()
    abortRef.current = ctl
    setErrorMsg(null)
    setBusyMsg(t('settings.import.previewing'))
    try {
      const res = await docBackend().previewObsidian({
        files: nextVault.textFiles.map((f) => ({ path: f.path, content: f.content })),
        options: { lang, attachmentMap: {} },
        collisionStrategy: strategy,
        signal: ctl.signal,
      })
      if (ctl.signal.aborted) return
      setPreview(res)
      setStep('preview')
    } catch (e) {
      if (ctl.signal.aborted) return
      setErrorMsg(formatZipOrApiError(e))
    } finally {
      if (abortRef.current === ctl) abortRef.current = null
      setBusyMsg(null)
    }
  }, [formatZipOrApiError, lang, t])

  const handleParsedVault = useCallback(async (loader: () => Promise<ParsedVault>) => {
    setErrorMsg(null)
    setBusyMsg(t('settings.import.previewing'))
    try {
      const parsed = await loader()
      if (parsed.textFiles.length === 0) {
        setBusyMsg(null)
        setErrorMsg(t('settings.import.emptyVault'))
        return
      }
      setVault(parsed)
      await runPreview(parsed, collision)
    } catch (e) {
      setBusyMsg(null)
      setErrorMsg(formatZipOrApiError(e))
    }
  }, [collision, formatZipOrApiError, runPreview, t])

  const handleCollisionChange = (next: ObsidianCollisionStrategy) => {
    if (next === collision || busyMsg) return
    setCollision(next)
    if (vault) void runPreview(vault, next)
  }

  const handleApply = async () => {
    if (!vault || !preview || busyMsg) return
    abortRef.current?.abort()
    const ctl = new AbortController()
    abortRef.current = ctl
    setErrorMsg(null)

    try {
      const attachmentMap: Record<string, string> = {}
      const totalAtt = referencedAttachments.length
      if (totalAtt > 0) {
        const baseCounts = new Map<string, number>()
        for (const bf of referencedAttachments) {
          const base = bf.path.split('/').pop()?.toLowerCase() ?? bf.path.toLowerCase()
          baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1)
        }
        for (let i = 0; i < totalAtt; i++) {
          const bf = referencedAttachments[i]!
          setBusyMsg(t('settings.import.uploadingAttachments', { done: i + 1, total: totalAtt }))
          const copy = new Uint8Array(bf.bytes.byteLength)
          copy.set(bf.bytes)
          const blob = new Blob([copy], { type: bf.mediaType })
          const name = bf.path.split('/').pop() ?? bf.path
          const uploaded = await uploadAttachment(blob, {
            name,
            kind: bf.mediaType.startsWith('image/') ? 'image' : 'file',
            mediaType: bf.mediaType,
            signal: ctl.signal,
          })
          attachmentMap[bf.path] = uploaded.id
          const base = name.toLowerCase()
          if (baseCounts.get(base) === 1 && !(name in attachmentMap)) {
            attachmentMap[name] = uploaded.id
          }
        }
      }

      setBusyMsg(t('settings.import.applying'))
      const res = await docBackend().applyObsidian({
        files: vault.textFiles.map((f) => ({ path: f.path, content: f.content })),
        options: { lang, attachmentMap },
        collisionStrategy: collision,
        onCollision: collision,
        onInvalid: 'skip',
        description: 'obsidian import',
        signal: ctl.signal,
      })
      if (ctl.signal.aborted) return
      await docSync.hydrate()
      setApplied({ ...res, attachmentsUploaded: res.attachmentsUploaded || totalAtt })
      setStep('done')
      toast(t('settings.import.done', { n: res.importedCount }), { tone: 'ok' })
    } catch (e) {
      if (ctl.signal.aborted) return
      setErrorMsg(formatZipOrApiError(e))
    } finally {
      if (abortRef.current === ctl) abortRef.current = null
      setBusyMsg(null)
    }
  }

  const handleUndo = async () => {
    if (!applied?.changesetId || undone || undoing) return
    setUndoing(true)
    setErrorMsg(null)
    try {
      const ok = await docSync.revert(applied.changesetId, '')
      if (ok) {
        setUndone(true)
        toast(t('settings.import.undone'), { tone: 'ok' })
      }
    } catch (e) {
      setErrorMsg(formatZipOrApiError(e))
    } finally {
      setUndoing(false)
    }
  }

  const goServer = () => {
    onClose()
    if (onGoServer) onGoServer()
    else window.location.hash = '#/settings/server'
  }

  const goDocs = () => {
    onClose()
    if (onGoDocs) onGoDocs()
    else window.location.hash = '#/docs'
  }

  const titleNode = (
    <span className="row gap-2">
      <BrandIcon brand="obsidian" variant="mono" size={18} />
      <span>{t('settings.import.title')}</span>
    </span>
  )

  return (
    <Overlay open={open} onClose={() => { if (!busyMsg && !undoing) onClose() }} title={titleNode} wide>
      {!live ? (
        <div className="stack gap-4" data-testid="obsidian-import-offline">
          <p className="muted">{t('settings.import.liveRequired')}</p>
          <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={onClose}>{t('common.close')}</Button>
            <Button variant="primary" onClick={goServer}>{t('settings.import.goServer')}</Button>
          </div>
        </div>
      ) : (
        <div className="stack gap-4" data-testid="obsidian-import-modal">
          {errorMsg && (
            <p className="settings-err" role="alert">{errorMsg}</p>
          )}

          {step === 'pick' && (
            <>
              <div
                className={cx('settings-drop obsidian-drop', dragging && 'is-dragging')}
                onDragOver={(e) => { e.preventDefault(); setDragging(true) }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setDragging(false)
                  void handleParsedVault(() => readDataTransferVault(e.dataTransfer))
                }}
              >
                <FolderUp size={20} strokeWidth={1.75} aria-hidden />
                <div className="stack gap-1 grow">
                  <span>{t('settings.import.dropHint')}</span>
                  <span className="settings-hint">{t('settings.data.import.hint')}</span>
                </div>
              </div>

              <div className="row gap-2 wrap">
                <input
                  ref={folderInputRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => {
                    const files = e.target.files
                    if (files && files.length > 0) void handleParsedVault(() => readFileListVault(files))
                    e.target.value = ''
                  }}
                />
                <input
                  ref={zipInputRef}
                  type="file"
                  accept=".zip,application/zip"
                  hidden
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    if (file) void handleParsedVault(async () => readZipVault(await file.arrayBuffer()))
                    e.target.value = ''
                  }}
                />
                <Button variant="primary" icon={FolderUp} disabled={!!busyMsg} onClick={() => folderInputRef.current?.click()}>
                  {t('settings.import.pickFolder')}
                </Button>
                <Button variant="secondary" icon={FileArchive} disabled={!!busyMsg} onClick={() => zipInputRef.current?.click()}>
                  {t('settings.import.pickZip')}
                </Button>
              </div>

              {busyMsg && <p className="settings-hint" role="status">{busyMsg}</p>}
            </>
          )}

          {step === 'preview' && preview && (
            <>
              <div className="stack gap-2">
                <span className="field-label">{t('settings.import.collision')}</span>
                <div className="settings-rg" role="radiogroup" aria-label={t('settings.import.collision')}>
                  {(['rename', 'skip'] as const).map((opt) => (
                    <label key={opt}>
                      <input
                        type="radio"
                        name="obsidian-collision"
                        value={opt}
                        checked={collision === opt}
                        disabled={!!busyMsg}
                        onChange={() => handleCollisionChange(opt)}
                      />
                      <span>{t(`settings.import.collision.${opt}`)}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="obsidian-summary stack gap-1">
                <p>
                  {t('settings.import.summary.stats', {
                    created: preview.summary.toCreate,
                    renamed: preview.summary.toRename,
                    skipped: preview.summary.toSkip,
                    pending: preview.summary.pendingFixCount,
                    sealed: preview.summary.sealedCount,
                  })}
                </p>
                <p className="settings-hint">
                  {t('settings.import.summary.extras', {
                    base: preview.summary.baseConvertedCount,
                    tasks: preview.summary.tasksConvertedCount,
                    schedule: preview.summary.dayPlannerCount,
                    attachments: Math.max(preview.summary.attachmentCount, referencedAttachments.length),
                  })}
                </p>
              </div>

              {preview.unconvertedBases.length > 0 && (
                <div className="obsidian-warn-box stack gap-1" role="status">
                  <strong className="row gap-1">
                    <AlertTriangle size={14} aria-hidden />
                    {t('settings.import.unconvertedBases', { n: preview.unconvertedBases.length })}
                  </strong>
                  <ul className="obsidian-warn-list">
                    {preview.unconvertedBases.map((b) => (
                      <li key={b.sourcePath}>
                        <code>{b.sourcePath}</code> — {b.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="obsidian-table-wrap">
                <table className="settings-map obsidian-table">
                  <thead>
                    <tr>
                      <th>{t('settings.import.col.source')}</th>
                      <th>{t('settings.import.col.target')}</th>
                      <th>{t('settings.import.col.status')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.items.map((item) => {
                      const hasShardWarn = item.warnings.some((w) => w.code === 'W_SHARD_PATH')
                      const isPendingFix = item.action === 'pending_fix' || item.issues.length > 0
                      return (
                        <tr key={`${item.sourcePath}->${item.targetPath}`}>
                          <td>
                            <code className="obsidian-path">{item.sourcePath}</code>
                          </td>
                          <td>
                            <div className="stack gap-1">
                              <code className="obsidian-path">{item.targetPath}</code>
                              <div className="row gap-1 wrap">
                                <Pill>{typeLabelOf(t, item.mappedType)}</Pill>
                                {item.sealed && <Pill tone="warn">{t('settings.import.sealedBadge')}</Pill>}
                                {item.baseConvertedCount > 0 && <Pill>.base ({item.baseConvertedCount})</Pill>}
                                {item.tasksIdAddedCount > 0 && <Pill>Tasks ({item.tasksIdAddedCount})</Pill>}
                                {item.dayPlannerExtractedCount > 0 && <Pill>Day Planner ({item.dayPlannerExtractedCount})</Pill>}
                              </div>
                            </div>
                          </td>
                          <td>
                            <div className="stack gap-1">
                              <Pill tone={isPendingFix ? 'danger' : item.action === 'skip' ? undefined : 'ok'}>
                                {t(`settings.import.action.${item.action}`)}
                              </Pill>
                              {isPendingFix && (
                                <span className="obsidian-issue-hint">
                                  <ShieldAlert size={12} aria-hidden />
                                  {item.issues[0]?.message || t('settings.import.pendingFixBadge')}
                                </span>
                              )}
                              {hasShardWarn && (
                                <Pill tone="warn">{t('settings.import.shardWarnBadge')}</Pill>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              {busyMsg && <p className="settings-hint" role="status">{busyMsg}</p>}

              <div className="row gap-2 wrap" style={{ justifyContent: 'space-between' }}>
                <Button variant="ghost" disabled={!!busyMsg} onClick={resetAll}>
                  {t('settings.import.pickAnother')}
                </Button>
                <div className="row gap-2">
                  <Button variant="ghost" disabled={!!busyMsg} onClick={onClose}>{t('common.cancel')}</Button>
                  <Button
                    variant="primary"
                    disabled={!!busyMsg || !!errorMsg || (preview.summary.toCreate + preview.summary.toRename === 0)}
                    onClick={() => { void handleApply() }}
                  >
                    {t('settings.import.start')}
                  </Button>
                </div>
              </div>
            </>
          )}

          {step === 'done' && applied && (
            <div className="stack gap-4" data-testid="obsidian-import-done">
              <div className="obsidian-done-card stack gap-2">
                <div className="row gap-2">
                  <Check size={18} aria-hidden />
                  <strong>{t('settings.import.done', { n: applied.importedCount })}</strong>
                </div>
                <p className="settings-hint">
                  {t('settings.import.appliedSummary', {
                    imported: applied.importedCount,
                    skipped: applied.skippedCount,
                    sealed: applied.sealedCount,
                    attachments: applied.attachmentsUploaded,
                  })}
                </p>
                {(applied.baseConvertedCount > 0 || applied.tasksConvertedCount > 0 || applied.dayPlannerCount > 0) && (
                  <p className="settings-hint">
                    {t('settings.import.summary.extras', {
                      base: applied.baseConvertedCount,
                      tasks: applied.tasksConvertedCount,
                      schedule: applied.dayPlannerCount,
                      attachments: applied.attachmentsUploaded,
                    })}
                  </p>
                )}
              </div>

              {applied.warnings.length > 0 && (
                <div className="obsidian-warn-box stack gap-1" role="status">
                  <strong className="row gap-1">
                    <AlertTriangle size={14} aria-hidden />
                    {t('settings.import.shardWarnBadge')} ({applied.warnings.length})
                  </strong>
                  <ul className="obsidian-warn-list">
                    {applied.warnings.slice(0, 8).map((w, idx) => (
                      <li key={`${w.path}:${w.code}:${idx}`}>
                        <code>{w.path}</code> — {w.fix || w.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="row gap-2 wrap" style={{ justifyContent: 'space-between' }}>
                <Button
                  variant={undone ? 'ghost' : 'danger'}
                  icon={RotateCcw}
                  disabled={!applied.changesetId || undone || undoing}
                  onClick={() => { void handleUndo() }}
                >
                  {undone ? t('settings.import.undone') : undoing ? t('settings.import.undoing') : t('settings.import.undoBtn')}
                </Button>
                <div className="row gap-2">
                  {!undone && (
                    <Button variant="secondary" onClick={goDocs}>{t('settings.import.openDocs')}</Button>
                  )}
                  <Button variant="primary" onClick={onClose}>{t('common.done')}</Button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </Overlay>
  )
}

function typeLabelOf(t: ReturnType<typeof useT>, mappedType: string): string {
  const key = `docs.type.${mappedType}`
  const localized = t(key)
  if (localized !== key) return localized
  const dataKey = `settings.data.type.${mappedType}`
  const dataLocalized = t(dataKey)
  return dataLocalized !== dataKey ? dataLocalized : mappedType
}
