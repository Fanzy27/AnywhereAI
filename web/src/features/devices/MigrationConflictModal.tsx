/**
 * Interactive Local -> Remote Server Data & Chief Migration Choice Modal.
 * Surfaces pre-flight comparison between Local Edition and the target Remote Server,
 * explains why Chief live timelines are archived + memory-handed-off rather than stitched,
 * and lets the user choose strategy, document conflict handling, Chief handoff, and model policy.
 */
import { useEffect, useRef, useState, type JSX } from 'react'
import { AlertTriangle, Bot, CheckCircle2, Cloud, FileText, Laptop, Loader2, ShieldAlert, Sliders } from 'lucide-react'
import { Button, Overlay, Pill, Progress } from '../../ui'
import { useT } from '../../lib/i18n'
import type {
  ChiefMigrationPolicy,
  DocConflictPolicy,
  MigrationCategories,
  MigrationInspectionResult,
  MigrationPlan,
  MigrationProgressEvent,
  MigrationStrategy,
  ModelMigrationPolicy,
} from '../../lib/setup'
import { ALL_MIGRATION_CATEGORIES, defaultMigrationPlanFor, totalStructuredCount } from '../../lib/migration'
import './migration-conflict-modal.css'

export interface MigrationConflictModalProps {
  open: boolean
  inspection: MigrationInspectionResult | null
  busy?: boolean
  progress?: MigrationProgressEvent | null
  error?: string
  onConfirm: (plan: MigrationPlan) => void | Promise<void>
  onCancel: () => void | Promise<void>
}

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || rawUrl
  } catch {
    return rawUrl
  }
}

function formatShortTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '—'
  try {
    const d = new Date(ts)
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return `${m}-${day} ${hh}:${mm}`
  } catch {
    return '—'
  }
}

export function MigrationConflictModal({
  open,
  inspection,
  busy = false,
  progress = null,
  error = '',
  onConfirm,
  onCancel,
}: MigrationConflictModalProps): JSX.Element | null {
  const t = useT()
  const [strategy, setStrategy] = useState<MigrationStrategy>('server_only')
  const [docConflictPolicy, setDocConflictPolicy] = useState<DocConflictPolicy>('keep_both')
  const [chiefPolicy, setChiefPolicy] = useState<ChiefMigrationPolicy>('keep_server_handoff')
  const [modelPolicy, setModelPolicy] = useState<ModelMigrationPolicy>('if_unconfigured')
  const [categories, setCategories] = useState<MigrationCategories>({ ...ALL_MIGRATION_CATEGORIES })
  const [overrideConfirmed, setOverrideConfirmed] = useState(false)
  const progressBoxRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!inspection) return
    const def = defaultMigrationPlanFor(inspection)
    setStrategy(def.strategy)
    setDocConflictPolicy(def.docConflictPolicy)
    setChiefPolicy(def.chiefPolicy)
    setModelPolicy(def.modelPolicy)
    setCategories(def.categories ? { ...def.categories } : { ...ALL_MIGRATION_CATEGORIES })
    setOverrideConfirmed(false)
  }, [inspection?.pendingJoinId])

  useEffect(() => {
    if (busy) {
      progressBoxRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
    }
  }, [busy])

  if (!open || !inspection) return null

  const { localSummary, remoteSummary, preview, scenario } = inspection
  const isConflictScenario = scenario === 'both_have_data'
  const docConflicts = preview?.docs.conflicts ?? []
  const localHasChief = localSummary.chief.hasSession || localSummary.chief.memoryChars > 0
  const remoteHasChief = remoteSummary.chief.hasSession || remoteSummary.chief.memoryChars > 0
  const showModelChoice = Boolean(
    localSummary.chief.modelConfigured && remoteSummary.chief.modelConfigured,
  )
  const canConfirm = !busy && (strategy !== 'local_override' || overrideConfirmed)

  const handleSelectStrategy = (next: MigrationStrategy) => {
    if (busy) return
    setStrategy(next)
    setOverrideConfirmed(false)
    if (next === 'local_override') {
      setChiefPolicy('replace_with_local_handoff')
      if (localSummary.chief.modelConfigured) setModelPolicy('use_local')
    } else if (next === 'merge') {
      if (chiefPolicy === 'discard_local') setChiefPolicy('keep_server_handoff')
      if (remoteSummary.chief.modelConfigured) setModelPolicy('keep_server')
    } else {
      setChiefPolicy('discard_local')
      setModelPolicy(remoteSummary.chief.modelConfigured ? 'keep_server' : 'if_unconfigured')
    }
  }

  const toggleCat = (key: keyof MigrationCategories) => {
    if (busy) return
    setCategories((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const handleSubmit = () => {
    if (!canConfirm) return
    const effectiveChiefPolicy: ChiefMigrationPolicy =
      strategy === 'server_only' ? 'discard_local' : chiefPolicy
    void onConfirm({
      strategy,
      docConflictPolicy,
      chiefPolicy: effectiveChiefPolicy,
      modelPolicy,
      categories,
      archiveRemoteOnlyDocsOnOverride: true,
      createBackup: true,
    })
  }

  return (
    <Overlay
      open={open}
      onClose={() => { if (!busy) void onCancel() }}
      title={t(isConflictScenario ? 'migration.modal.titleConflict' : 'migration.modal.titleLocalOnly')}
      wide
      className="mig-overlay-dialog"
      scrimClassName="mig-overlay-scrim"
    >
      <div className="mig-root" data-testid="migration-conflict-modal" data-scenario={scenario}>
        <p className="mig-lead">
          {t(isConflictScenario ? 'migration.modal.leadConflict' : 'migration.modal.leadLocalOnly', {
            host: hostOf(inspection.url),
          })}
        </p>

        {/* Side-by-side summary comparison */}
        <div className="mig-compare-grid">
          <div className="mig-side-card" data-testid="migration-side-local">
            <div className="mig-side-head">
              <span className="mig-side-title">
                <Laptop size={15} aria-hidden />
                <span>{t('migration.side.local')}</span>
              </span>
              <span className="mig-side-host">{formatShortTime(localSummary.recentActivityAt)}</span>
            </div>
            <div className="mig-stat-grid">
              <div className="mig-stat">
                <span className="mig-stat-label">{t('migration.stat.docs')}</span>
                <span className="mig-stat-val">
                  {t('migration.stat.docsVal', {
                    docs: localSummary.docs.userDocs,
                    mem: localSummary.docs.memoryDocs,
                  })}
                </span>
              </div>
              <div className="mig-stat">
                <span className="mig-stat-label">{t('migration.stat.chief')}</span>
                <span className="mig-stat-val">
                  {localSummary.chief.turnCount > 0
                    ? t('migration.stat.chiefTurns', { turns: localSummary.chief.turnCount })
                    : t('migration.stat.none')}
                </span>
              </div>
              <div className="mig-stat">
                <span className="mig-stat-label">{t('migration.stat.structured')}</span>
                <span className="mig-stat-val">
                  {t('migration.stat.structuredVal', {
                    projects: localSummary.structured.projects,
                    total: totalStructuredCount(localSummary),
                  })}
                </span>
              </div>
              <div className="mig-stat">
                <span className="mig-stat-label">{t('migration.stat.model')}</span>
                <span className="mig-stat-val">
                  {localSummary.chief.modelName || t('migration.stat.unconfigured')}
                </span>
              </div>
            </div>
          </div>

          <div className="mig-side-card" data-testid="migration-side-remote">
            <div className="mig-side-head">
              <span className="mig-side-title">
                <Cloud size={15} aria-hidden />
                <span>{t('migration.side.remote')}</span>
              </span>
              <span className="mig-side-host" title={inspection.url}>
                {remoteSummary.hasUserData ? formatShortTime(remoteSummary.recentActivityAt) : t('migration.side.emptyTag')}
              </span>
            </div>
            <div className="mig-stat-grid">
              <div className="mig-stat">
                <span className="mig-stat-label">{t('migration.stat.docs')}</span>
                <span className="mig-stat-val">
                  {t('migration.stat.docsVal', {
                    docs: remoteSummary.docs.userDocs,
                    mem: remoteSummary.docs.memoryDocs,
                  })}
                </span>
              </div>
              <div className="mig-stat">
                <span className="mig-stat-label">{t('migration.stat.chief')}</span>
                <span className="mig-stat-val">
                  {remoteSummary.chief.turnCount > 0
                    ? t('migration.stat.chiefTurns', { turns: remoteSummary.chief.turnCount })
                    : t('migration.stat.none')}
                </span>
              </div>
              <div className="mig-stat">
                <span className="mig-stat-label">{t('migration.stat.structured')}</span>
                <span className="mig-stat-val">
                  {t('migration.stat.structuredVal', {
                    projects: remoteSummary.structured.projects,
                    total: totalStructuredCount(remoteSummary),
                  })}
                </span>
              </div>
              <div className="mig-stat">
                <span className="mig-stat-label">{t('migration.stat.model')}</span>
                <span className="mig-stat-val">
                  {remoteSummary.chief.modelName || t('migration.stat.unconfigured')}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Detected conflict highlights */}
        {isConflictScenario && (docConflicts.length > 0 || (localHasChief && remoteHasChief) || preview?.model.differs) && (
          <div className="mig-conflict-banner" data-testid="migration-conflict-banner">
            <div className="mig-conflict-banner-head">
              <AlertTriangle size={15} aria-hidden />
              <span>
                {t('migration.conflict.summary', {
                  docConflicts: docConflicts.length,
                  chiefNote: localHasChief && remoteHasChief ? t('migration.conflict.chiefBoth') : '',
                })}
              </span>
            </div>
            {docConflicts.length > 0 && (
              <div className="mig-conflict-paths">
                {docConflicts.slice(0, 6).map((c) => (
                  <span key={c.path} className="mig-conflict-path-chip">
                    {c.path}
                  </span>
                ))}
                {docConflicts.length > 6 && (
                  <span className="mig-conflict-path-chip">
                    +{docConflicts.length - 6}
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {!inspection.supportsMigrationApi && (
          <p className="mig-subblock-hint">{t('migration.legacyServerHint')}</p>
        )}

        {/* Strategy selection cards */}
        <div className="mig-strategy-list" role="radiogroup" aria-label={t('migration.strategy.groupLabel')}>
          {/* Option 1: Keep server (or start fresh on new empty server) */}
          <div
            role="radio"
            aria-checked={strategy === 'server_only'}
            tabIndex={0}
            className={`mig-strategy-card${strategy === 'server_only' ? ' is-selected' : ''}`}
            data-testid="migration-strategy-server_only"
            onClick={() => handleSelectStrategy('server_only')}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSelectStrategy('server_only') } }}
          >
            <div className="mig-strategy-top">
              <span className="mig-radio" aria-hidden>
                {strategy === 'server_only' && <span className="mig-radio-dot" />}
              </span>
              <div className="mig-strategy-copy">
                <div className="mig-strategy-title-row">
                  <span className="mig-strategy-title">
                    {t(isConflictScenario ? 'migration.strategy.serverOnly.title' : 'migration.strategy.freshServer.title')}
                  </span>
                  {isConflictScenario && <Pill tone="ok">{t('migration.badge.safest')}</Pill>}
                </div>
                <span className="mig-strategy-desc">
                  {t(isConflictScenario ? 'migration.strategy.serverOnly.desc' : 'migration.strategy.freshServer.desc')}
                </span>
              </div>
            </div>
          </div>

          {/* Option 2: Merge business data + Chief archive & memory handoff */}
          <div
            role="radio"
            aria-checked={strategy === 'merge'}
            tabIndex={0}
            className={`mig-strategy-card${strategy === 'merge' ? ' is-selected' : ''}`}
            data-testid="migration-strategy-merge"
            onClick={() => handleSelectStrategy('merge')}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSelectStrategy('merge') } }}
          >
            <div className="mig-strategy-top">
              <span className="mig-radio" aria-hidden>
                {strategy === 'merge' && <span className="mig-radio-dot" />}
              </span>
              <div className="mig-strategy-copy">
                <div className="mig-strategy-title-row">
                  <span className="mig-strategy-title">
                    {t(isConflictScenario ? 'migration.strategy.merge.title' : 'migration.strategy.migrateLocal.title')}
                  </span>
                  <Pill tone="accent">{t('live.server.recommended')}</Pill>
                </div>
                <span className="mig-strategy-desc">
                  {t(isConflictScenario ? 'migration.strategy.merge.desc' : 'migration.strategy.migrateLocal.desc')}
                </span>
              </div>
            </div>

            {strategy === 'merge' && (
              <div className="mig-subpanel" onClick={(e) => e.stopPropagation()}>
                {/* Document conflict policy (only shown when remote has data or conflicts exist) */}
                {isConflictScenario && (
                  <div className="mig-subblock">
                    <span className="mig-subblock-title">
                      <FileText size={13} aria-hidden />
                      <span>{t('migration.docPolicy.title')}</span>
                    </span>
                    <div className="mig-choice-group">
                      {(['keep_both', 'merge3', 'prefer_server', 'prefer_local'] as DocConflictPolicy[]).map((pol) => (
                        <label
                          key={pol}
                          className={`mig-choice-row${docConflictPolicy === pol ? ' is-active' : ''}`}
                          data-testid={`migration-doc-policy-${pol}`}
                        >
                          <input
                            type="radio"
                            name="mig-doc-policy"
                            checked={docConflictPolicy === pol}
                            disabled={busy}
                            onChange={() => setDocConflictPolicy(pol)}
                          />
                          <span className="mig-choice-text">
                            <span>{t(`migration.docPolicy.${pol}.label`)}</span>
                            <span className="mig-choice-sub">{t(`migration.docPolicy.${pol}.sub`)}</span>
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                {/* Chief (总管) handling */}
                <div className="mig-subblock">
                  <span className="mig-subblock-title">
                    <Bot size={13} aria-hidden />
                    <span>{t('migration.chiefPolicy.title')}</span>
                  </span>
                  <p className="mig-subblock-hint">{t('migration.chiefPolicy.why')}</p>
                  <div className="mig-choice-group">
                    {(
                      isConflictScenario
                        ? (['keep_server_handoff', 'keep_server_archive_only', 'replace_with_local_handoff'] as ChiefMigrationPolicy[])
                        : (['keep_server_handoff', 'keep_server_archive_only'] as ChiefMigrationPolicy[])
                    ).map((pol) => (
                      <label
                        key={pol}
                        className={`mig-choice-row${chiefPolicy === pol ? ' is-active' : ''}`}
                        data-testid={`migration-chief-policy-${pol}`}
                      >
                        <input
                          type="radio"
                          name="mig-chief-policy"
                          checked={chiefPolicy === pol}
                          disabled={busy}
                          onChange={() => setChiefPolicy(pol)}
                        />
                        <span className="mig-choice-text">
                          <span>{t(`migration.chiefPolicy.${pol}.label`)}</span>
                          <span className="mig-choice-sub">{t(`migration.chiefPolicy.${pol}.sub`)}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </div>

                {/* Data categories */}
                <div className="mig-subblock">
                  <span className="mig-subblock-title">
                    <Sliders size={13} aria-hidden />
                    <span>{t('migration.categories.title')}</span>
                  </span>
                  <div className="mig-cat-grid">
                    <label className="mig-cat-check">
                      <input type="checkbox" checked={categories.docs} disabled={busy} onChange={() => toggleCat('docs')} />
                      <span>{t('migration.categories.docs')}</span>
                    </label>
                    <label className="mig-cat-check">
                      <input
                        type="checkbox"
                        checked={categories.projects && categories.tasks}
                        disabled={busy}
                        onChange={() => {
                          const next = !(categories.projects && categories.tasks)
                          setCategories((prev) => ({ ...prev, projects: next, tasks: next }))
                        }}
                      />
                      <span>{t('migration.categories.projectsTasks')}</span>
                    </label>
                    <label className="mig-cat-check">
                      <input
                        type="checkbox"
                        checked={categories.sources && categories.rules && categories.watchers && categories.reminders}
                        disabled={busy}
                        onChange={() => {
                          const next = !(categories.sources && categories.rules && categories.watchers && categories.reminders)
                          setCategories((prev) => ({ ...prev, sources: next, rules: next, watchers: next, reminders: next }))
                        }}
                      />
                      <span>{t('migration.categories.automation')}</span>
                    </label>
                    <label className="mig-cat-check">
                      <input
                        type="checkbox"
                        checked={categories.mcp && categories.settings}
                        disabled={busy}
                        onChange={() => {
                          const next = !(categories.mcp && categories.settings)
                          setCategories((prev) => ({ ...prev, mcp: next, settings: next }))
                        }}
                      />
                      <span>{t('migration.categories.mcpSettings')}</span>
                    </label>
                  </div>
                </div>

                {/* Model API conflict choice */}
                {showModelChoice && (
                  <div className="mig-subblock">
                    <span className="mig-subblock-title">{t('migration.modelPolicy.title')}</span>
                    <div className="mig-choice-group">
                      <label className={`mig-choice-row${modelPolicy === 'keep_server' ? ' is-active' : ''}`}>
                        <input
                          type="radio"
                          name="mig-model-policy"
                          checked={modelPolicy === 'keep_server'}
                          disabled={busy}
                          onChange={() => setModelPolicy('keep_server')}
                        />
                        <span className="mig-choice-text">
                          <span>{t('migration.modelPolicy.keepServer', { model: remoteSummary.chief.modelName || '' })}</span>
                        </span>
                      </label>
                      <label className={`mig-choice-row${modelPolicy === 'use_local' ? ' is-active' : ''}`}>
                        <input
                          type="radio"
                          name="mig-model-policy"
                          checked={modelPolicy === 'use_local'}
                          disabled={busy}
                          onChange={() => setModelPolicy('use_local')}
                        />
                        <span className="mig-choice-text">
                          <span>{t('migration.modelPolicy.useLocal', { model: localSummary.chief.modelName || '' })}</span>
                        </span>
                      </label>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Option 3: Override remote server with local data (only shown when remote already has data) */}
          {isConflictScenario && (
            <div
              role="radio"
              aria-checked={strategy === 'local_override'}
              tabIndex={0}
              className={`mig-strategy-card is-danger${strategy === 'local_override' ? ' is-selected' : ''}`}
              data-testid="migration-strategy-local_override"
              onClick={() => handleSelectStrategy('local_override')}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSelectStrategy('local_override') } }}
            >
              <div className="mig-strategy-top">
                <span className="mig-radio" aria-hidden>
                  {strategy === 'local_override' && <span className="mig-radio-dot" />}
                </span>
                <div className="mig-strategy-copy">
                  <div className="mig-strategy-title-row">
                    <span className="mig-strategy-title">{t('migration.strategy.localOverride.title')}</span>
                    <Pill tone="danger">{t('migration.badge.backupFirst')}</Pill>
                  </div>
                  <span className="mig-strategy-desc">{t('migration.strategy.localOverride.desc')}</span>
                </div>
              </div>

              {strategy === 'local_override' && (
                <div className="mig-subpanel" onClick={(e) => e.stopPropagation()}>
                  <label className="mig-danger-confirm" data-testid="migration-override-confirm">
                    <input
                      type="checkbox"
                      checked={overrideConfirmed}
                      disabled={busy}
                      onChange={(e) => setOverrideConfirmed(e.target.checked)}
                    />
                    <span>
                      <ShieldAlert size={13} style={{ verticalAlign: '-2px', marginRight: 5 }} aria-hidden />
                      {t('migration.strategy.localOverride.confirm')}
                    </span>
                  </label>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Live progress during migration & client sync */}
        {busy && (() => {
          const pct = Math.max(0, Math.min(100, Math.round(progress?.percent ?? 15)))
          const done = pct >= 100
          return (
            <div
              ref={progressBoxRef}
              className={`mig-progress-box${done ? ' is-done' : ''}`}
              role="status"
              aria-live="polite"
              data-testid="migration-progress"
              data-step={progress?.step ?? 'export'}
            >
              <div className="mig-progress-head">
                <span className="mig-progress-label">
                  {done ? (
                    <CheckCircle2 size={14} className="mig-progress-icon-ok" aria-hidden />
                  ) : (
                    <Loader2 size={14} className="mig-progress-spin" aria-hidden />
                  )}
                  <span>{t(progress?.messageKey || 'migration.progress.export', progress?.messageParams)}</span>
                </span>
                <span className="mig-progress-pct">{pct}%</span>
              </div>
              <Progress value={pct / 100} tone={done ? 'ok' : undefined} />
            </div>
          )
        })()}

        {error && (
          <p className="settings-err" role="alert" style={{ margin: 0 }}>
            {error}
          </p>
        )}

        <div className="mig-footer">
          <span className="mig-footer-note">{t('migration.footer.localSafeNote')}</span>
          <div className="mig-footer-actions">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void onCancel()}>
              {inspection.alreadyConnected ? t('migration.action.decideLater') : t('common.cancel')}
            </Button>
            <Button
              variant={strategy === 'local_override' ? 'danger' : 'primary'}
              size="sm"
              disabled={!canConfirm}
              data-testid="migration-confirm-btn"
              onClick={handleSubmit}
            >
              {busy
                ? t('first.busy')
                : t(
                    strategy === 'server_only'
                      ? 'migration.action.confirmServerOnly'
                      : strategy === 'local_override'
                        ? 'migration.action.confirmOverride'
                        : 'migration.action.confirmMerge',
                  )}
            </Button>
          </div>
        </div>
      </div>
    </Overlay>
  )
}
