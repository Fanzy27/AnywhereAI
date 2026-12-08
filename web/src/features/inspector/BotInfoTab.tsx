/**
 * Concise Bot & Project Info / Memory panel for the Right Sidebar (Inspector).
 * Opened by clicking the floating Bot/Keeper capsule pill at top-center of the chat canvas.
 * Kept strictly minimal: real metadata, quick actions, and live Vault memory/profile viewer with zero filler copy.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Cpu, ExternalLink, FileText, Folder, Layers, PackageCheck, Pencil, Plus, RefreshCw, Settings2 } from 'lucide-react'
import { botMemoryPath, botProfilePath } from '../../../../packages/docs/src/botOrg'
import type { Agent, ProjectView } from '../../data/types'
import type { PageProps } from '../../App'
import { hubClient, useLiveMode } from '../../lib/api'
import { effortOf, effortsOf, type AgentCatalog } from '../../lib/api/catalog'
import { wireAgentId } from '../../lib/api/mappers'
import { useStore } from '../../lib/store'
import { useT } from '../../lib/i18n'
import { BotAvatar, BrandIcon, Dot, SelectField, cx } from '../../ui'
import { cleanBotDutyText, formatEffortLabel } from '../chat/botUi'
import { executorEngineDisplayName } from '../../lib/api/botExecutors'
import type { BotSettingsTab } from '../bots/BotSettingsModal'
import { Markdown } from '../../pages/docs/markdown'

export interface BotModelConfigContext {
  model?: string
  effort?: string
  catalog?: AgentCatalog
  loading?: boolean
  saving?: boolean
  error?: string
  canSwitch?: boolean
  disabled?: boolean
  disabledReason?: string
  awaitingModel?: boolean
  onOpenModelSetup?: () => void
  onConfigure?: (patch: { model?: string; effort?: string }) => void | Promise<void>
}

export interface BotInfoContext {
  agent: Agent
  isChief: boolean
  project?: ProjectView
  projectSessionsCount?: number
  pendingAcceptancesCount?: number
  modelConfig?: BotModelConfigContext
  onOpenAcceptance?: () => void
  onOpenProjectSessions?: (project: ProjectView) => void
  onNewProjectSession?: (project: ProjectView) => void
  onOpenProjectSettings?: (project: ProjectView) => void
  onEditBot?: (tab?: BotSettingsTab) => void
}

type DocTab = 'memory' | 'global' | 'profile'

function stripFrontmatter(raw: string): string {
  const s = raw.replace(/^\uFEFF/, '')
  if (!s.startsWith('---')) return s.trim()
  const m = s.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/)
  return (m ? s.slice(m[0].length) : s).trim()
}

function extractFrontmatterSummary(raw: string): string {
  const s = raw.replace(/^\uFEFF/, '')
  if (!s.startsWith('---')) return ''
  const m = s.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!m) return ''
  const line = m[1]!.match(/^summary\s*:\s*(.+)$/m)
  if (!line) return ''
  return line[1]!.trim().replace(/^["']|["']$/g, '').trim()
}

function shortRoot(raw?: string | null): string {
  const s = (raw ?? '').trim()
  if (!s) return ''
  return s.replace(/^\/(?:Users|home)\/[^/]+/, '~').replace(/^[A-Za-z]:\\Users\\[^\\]+/, '~')
}

function encodeDocPath(path: string): string {
  return path.split('/').filter(Boolean).map(encodeURIComponent).join('/')
}

export function BotInfoTab({
  ctx,
  go,
}: {
  ctx: BotInfoContext
  go: PageProps['go']
}) {
  const t = useT()
  const liveOn = useLiveMode()
  const { documentBodies } = useStore()
  const {
    agent,
    isChief,
    project,
    projectSessionsCount = 0,
    pendingAcceptancesCount = 0,
    modelConfig,
    onOpenAcceptance,
    onOpenProjectSessions,
    onNewProjectSession,
    onOpenProjectSettings,
    onEditBot,
  } = ctx

  const wireId = useMemo(() => {
    if (isChief || agent.kind === 'super') return 'chief'
    if (project?.botAgentId) return project.botAgentId
    if (agent.deviceId) return wireAgentId(agent.deviceId, agent.id)
    return agent.id.includes(':') ? agent.id.slice(agent.id.indexOf(':') + 1) : agent.id
  }, [isChief, agent.kind, agent.deviceId, agent.id, project?.botAgentId])

  const memoryPath = useMemo(() => botMemoryPath(wireId), [wireId])
  const profilePath = useMemo(() => (isChief ? null : botProfilePath(wireId)), [isChief, wireId])
  const globalMemoryPath = 'memory'

  const [docTab, setDocTab] = useState<DocTab>('memory')
  const activeDocPath = docTab === 'memory'
    ? memoryPath
    : docTab === 'global'
      ? globalMemoryPath
      : (profilePath ?? memoryPath)

  useEffect(() => {
    if (docTab === 'profile' && !profilePath) setDocTab('memory')
  }, [docTab, profilePath])

  const [docBody, setDocBody] = useState<string | null>(null)
  const [docLoading, setDocLoading] = useState(false)
  const [docMissing, setDocMissing] = useState(false)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [profileSummary, setProfileSummary] = useState('')

  const loadDoc = useCallback(async (path: string, cancelled: () => boolean) => {
    if (!liveOn) {
      const local = documentBodies[path] ?? documentBodies[`${path}.md`]
      if (!cancelled()) {
        setDocBody(local ? stripFrontmatter(local) : '')
        setDocMissing(!local)
        setDocLoading(false)
        if (profilePath && path === profilePath && local) {
          setProfileSummary(extractFrontmatterSummary(local))
        }
      }
      return
    }
    setDocLoading(true)
    setDocMissing(false)
    try {
      const res = await hubClient.get<{ doc?: { body?: string } }>(`/api/v1/docs/${encodeDocPath(path)}`)
      if (cancelled()) return
      const raw = res?.doc?.body ?? ''
      const body = stripFrontmatter(raw)
      setDocBody(body)
      setDocMissing(!body)
      if (profilePath && path === profilePath) {
        setProfileSummary(extractFrontmatterSummary(raw))
      }
    } catch {
      if (cancelled()) return
      setDocBody('')
      setDocMissing(true)
    } finally {
      if (!cancelled()) setDocLoading(false)
    }
  }, [liveOn, documentBodies, profilePath])

  useEffect(() => {
    let dead = false
    void loadDoc(activeDocPath, () => dead)
    return () => { dead = true }
  }, [activeDocPath, reloadSeq, loadDoc])

  const cleanModel = useMemo(() => {
    const m = (agent.model ?? '').trim()
    const low = m.toLowerCase()
    if (!m || low === 'agent' || low === 'default' || low === 'auto' || low === 'm') return ''
    return m
  }, [agent.model])

  const cleanRole = useMemo(() => cleanBotDutyText(agent.role, agent), [agent])

  // If the server did not supply a custom Bot's role string yet (e.g. older Hub), read `summary` from its profile doc.
  useEffect(() => {
    setProfileSummary('')
    if (isChief || !profilePath || cleanRole || project?.description?.trim()) return
    if (!liveOn) {
      const local = documentBodies[profilePath] ?? documentBodies[`${profilePath}.md`]
      if (local) setProfileSummary(extractFrontmatterSummary(local))
      return
    }
    let dead = false
    void hubClient.get<{ doc?: { body?: string } }>(`/api/v1/docs/${encodeDocPath(profilePath)}`)
      .then((res) => {
        if (!dead && res?.doc?.body) setProfileSummary(extractFrontmatterSummary(res.doc.body))
      })
      .catch(() => undefined)
    return () => { dead = true }
  }, [isChief, profilePath, cleanRole, project?.description, liveOn, documentBodies])

  const resolvedRole = useMemo(() => {
    if (isChief) return t('wb.info.chiefRole')
    if (project) {
      const desc = (project.description ?? '').trim()
      if (desc) return desc
      if (cleanRole) return cleanRole
      if (profileSummary) return profileSummary
      return t('wb.info.projectKeeperRole', { name: project.name })
    }
    return cleanRole || profileSummary
  }, [isChief, project, cleanRole, profileSummary, t])

  const selectedModel = useMemo(() => {
    const m = (modelConfig?.model ?? modelConfig?.catalog?.model ?? agent.preferences?.model ?? cleanModel).trim()
    const low = m.toLowerCase()
    if (!m || low === 'agent' || low === 'default' || low === 'auto' || low === 'm') return ''
    return m
  }, [modelConfig?.model, modelConfig?.catalog?.model, agent.preferences?.model, cleanModel])

  const modelOptions = useMemo(() => {
    const list = modelConfig?.catalog?.models ?? []
    if (list.length === 0) return []
    const out = list.map((m) => {
      const display = (m.name ?? '').trim()
      const hasDistinctName = Boolean(display && display !== m.id)
      return {
        value: m.id,
        label: hasDistinctName ? display : m.id,
        ...(hasDistinctName ? { hint: m.id } : {}),
      }
    })
    if (selectedModel && !list.some((m) => m.id === selectedModel)) {
      out.unshift({ value: selectedModel, label: selectedModel })
    }
    return out
  }, [modelConfig?.catalog?.models, selectedModel])

  const modelEfforts = useMemo(
    () => effortsOf(modelConfig?.catalog, selectedModel || undefined).filter((e) => Boolean(e.id)),
    [modelConfig?.catalog, selectedModel],
  )

  const selectedEffort = useMemo(() => {
    const raw = (modelConfig?.effort ?? '').trim()
    if (raw && (modelEfforts.length === 0 || modelEfforts.some((e) => e.id === raw))) return raw
    return effortOf(modelConfig?.catalog, selectedModel || undefined) ?? ''
  }, [modelConfig?.effort, modelConfig?.catalog, selectedModel, modelEfforts])

  const effortOptions = useMemo(() => {
    if (modelEfforts.length === 0) return []
    const out = modelEfforts.map((e) => ({
      value: e.id,
      label: formatEffortLabel(e, t),
    }))
    if (selectedEffort && !modelEfforts.some((e) => e.id === selectedEffort)) {
      out.unshift({ value: selectedEffort, label: formatEffortLabel({ id: selectedEffort }, t) })
    }
    return out
  }, [modelEfforts, selectedEffort, t])

  const canSwitchModel = Boolean(modelConfig?.onConfigure && modelOptions.length > 0 && modelConfig.canSwitch !== false && !modelConfig.awaitingModel)
  const controlsDisabled = Boolean(modelConfig?.disabled || modelConfig?.saving || !canSwitchModel)
  const statusHint = modelConfig?.saving
    ? t('wb.info.savingModel')
    : modelConfig?.error
      ? modelConfig.error
      : (modelConfig?.disabled && modelConfig.disabledReason)
        ? modelConfig.disabledReason
        : (modelConfig?.canSwitch === false && modelConfig.disabledReason)
          ? modelConfig.disabledReason
          : ''

  const showBotCard = Boolean(modelConfig || selectedModel || resolvedRole)

  const hasActions = pendingAcceptancesCount > 0 || Boolean(project)
  const deviceOnline = project ? project.deviceOnline !== false : true

  return (
    <div className="aa-botinfo" data-testid="inspector-botinfo-pane">
      {/* Compact Identity Header */}
      <div className="aa-botinfo-head">
        <span className={cx('aa-botinfo-avatar', isChief && 'is-chief')} aria-hidden>
          {isChief ? <BrandIcon brand="anywhere" variant="mono" size={18} /> : <BotAvatar agent={agent} size={20} />}
        </span>
        <div className="aa-botinfo-ident">
          <div className="aa-botinfo-name clamp-1">{agent.name}</div>
          <div className="aa-botinfo-state">
            <Dot state={agent.state === 'offline' ? 'offline' : agent.state === 'working' ? 'working' : 'online'} />
            <span>{t(`status.agent.${agent.state || 'idle'}`)}</span>
          </div>
        </div>
        {onEditBot && (
          <button
            type="button"
            className="aa-botinfo-icon-btn"
            data-testid="botinfo-edit-bot"
            aria-label={t('botSettings.editBtn')}
            title={t('botSettings.editBtn')}
            onClick={() => onEditBot('general')}
          >
            <Pencil size={13.5} strokeWidth={1.8} aria-hidden />
          </button>
        )}
        {project && onOpenProjectSettings && (
          <button
            type="button"
            className="aa-botinfo-icon-btn"
            aria-label={t('projects.menu.settings')}
            title={t('projects.menu.settings')}
            onClick={() => onOpenProjectSettings(project)}
          >
            <Settings2 size={14} strokeWidth={1.8} aria-hidden />
          </button>
        )}
      </div>

      {/* Quick Actions (only when applicable) */}
      {hasActions && (
        <div className="aa-botinfo-actions">
          {pendingAcceptancesCount > 0 && onOpenAcceptance && (
            <button
              type="button"
              className="aa-botinfo-chip is-warn"
              data-testid="botinfo-open-acceptance"
              onClick={onOpenAcceptance}
            >
              <PackageCheck size={12.5} strokeWidth={1.9} aria-hidden />
              <span>{t('wb.ctx.pendingAcceptance', { n: pendingAcceptancesCount })}</span>
            </button>
          )}
          {project && onOpenProjectSessions && (
            <button
              type="button"
              className="aa-botinfo-chip"
              data-testid="botinfo-open-sessions"
              onClick={() => onOpenProjectSessions(project)}
            >
              <Layers size={12.5} strokeWidth={1.85} aria-hidden />
              <span>
                {projectSessionsCount > 0
                  ? t('wb.ctx.workSessionsCount', { n: projectSessionsCount })
                  : t('wb.ctx.workSessions')}
              </span>
            </button>
          )}
          {project && onNewProjectSession && (
            <button
              type="button"
              className="aa-botinfo-chip"
              data-testid="botinfo-new-session"
              onClick={() => onNewProjectSession(project)}
            >
              <Plus size={12.5} strokeWidth={2} aria-hidden />
              <span>{t('projects.menu.newSession')}</span>
            </button>
          )}
        </div>
      )}

      {/* Project Metadata (Project Keepers only) */}
      {project && (
        <section className="aa-botinfo-card" aria-label={t('wb.info.project')}>
          <div className="aa-botinfo-sec-label">{t('wb.info.project')}</div>
          <dl className="aa-botinfo-kv">
            <div className="aa-botinfo-row">
              <dt>{t('wb.info.name')}</dt>
              <dd className="clamp-1">{project.name}</dd>
            </div>
            {project.deviceName && (
              <div className="aa-botinfo-row">
                <dt>{t('wb.info.device')}</dt>
                <dd className="aa-botinfo-inline">
                  <Dot state={deviceOnline ? 'online' : 'offline'} />
                  <span className="clamp-1">{project.deviceName}</span>
                </dd>
              </div>
            )}
            {project.rootPath && (
              <div className="aa-botinfo-row">
                <dt>{t('wb.info.root')}</dt>
                <dd className="aa-botinfo-mono clamp-1" title={project.rootPath}>
                  <Folder size={11.5} strokeWidth={1.8} aria-hidden />
                  <span>{shortRoot(project.rootPath)}</span>
                </dd>
              </div>
            )}
            {project.docPath && (
              <div className="aa-botinfo-row">
                <dt>{t('wb.info.doc')}</dt>
                <dd>
                  <button
                    type="button"
                    className="aa-botinfo-link"
                    onClick={() => go('docs', project.docPath!)}
                  >
                    <FileText size={11.5} strokeWidth={1.8} aria-hidden />
                    <span className="clamp-1">{project.docPath}</span>
                  </button>
                </dd>
              </div>
            )}
            {project.defaultAgentId && (
              <div className="aa-botinfo-row">
                <dt>{t('wb.info.defaultAgent')}</dt>
                <dd className="clamp-1">{project.defaultAgentId}</dd>
              </div>
            )}
          </dl>
        </section>
      )}

      {/* Bot Metadata & Independent Model / Effort Config */}
      {showBotCard && (
        <section className="aa-botinfo-card" aria-label={t('wb.info.bot')}>
          <div className="aa-botinfo-sec-label">{t('wb.info.bot')}</div>
          <dl className="aa-botinfo-kv">
            {liveOn && (
              <div className="aa-botinfo-row">
                <dt>{t('botSettings.tab.executor')}</dt>
                <dd>
                  {onEditBot ? (
                    <button
                      type="button"
                      className="aa-botinfo-link"
                      data-testid="botinfo-edit-executor"
                      onClick={() => onEditBot('executor')}
                    >
                      <Cpu size={11.5} strokeWidth={1.8} aria-hidden />
                      <span className="clamp-1">
                        {(agent.executionMode ?? 'server') === 'server'
                          ? t('settings.botExec.mode.serverShort')
                          : t('settings.botExec.mode.localShort')}
                        {' · '}
                        {executorEngineDisplayName(agent.executorEngine, agent.executorKind)}
                        {agent.deviceName ? ` · ${agent.deviceName}` : ''}
                      </span>
                    </button>
                  ) : (
                    <span className="clamp-1">
                      {(agent.executionMode ?? 'server') === 'server'
                        ? t('settings.botExec.mode.serverShort')
                        : t('settings.botExec.mode.localShort')}
                      {' · '}
                      {executorEngineDisplayName(agent.executorEngine, agent.executorKind)}
                    </span>
                  )}
                </dd>
              </div>
            )}
            {(modelConfig || selectedModel) && (
              <div className="aa-botinfo-row">
                <dt>{t('wb.info.model')}</dt>
                <dd data-testid="botinfo-model-field">
                  {modelConfig?.awaitingModel ? (
                    <span className="aa-botinfo-model-unset">
                      <span>{t('chat.chief.modelNotSet')}</span>
                      {modelConfig.onOpenModelSetup && (
                        <button type="button" className="aa-botinfo-link" onClick={modelConfig.onOpenModelSetup}>
                          {t('chat.chief.needModelCta')}
                        </button>
                      )}
                    </span>
                  ) : modelOptions.length > 0 && modelConfig?.onConfigure ? (
                    <SelectField
                      variant="compact"
                      className="aa-botinfo-select"
                      ariaLabel={t('wb.info.model')}
                      sheetTitle={t('wb.info.model')}
                      title={modelConfig.disabledReason || t('wb.info.model')}
                      value={selectedModel}
                      disabled={controlsDisabled}
                      options={modelOptions}
                      onChange={(nextModel) => {
                        if (nextModel && nextModel !== selectedModel) {
                          void modelConfig.onConfigure?.({ model: nextModel })
                        }
                      }}
                    />
                  ) : modelConfig?.loading ? (
                    <span className="aa-botinfo-muted">
                      {selectedModel ? `${selectedModel} · ` : ''}{t('cx.model.loading')}
                    </span>
                  ) : (
                    <span className="aa-botinfo-mono clamp-1" title={selectedModel}>{selectedModel || '—'}</span>
                  )}
                </dd>
              </div>
            )}
            {effortOptions.length > 0 && modelConfig?.onConfigure && !modelConfig.awaitingModel && (
              <div className="aa-botinfo-row">
                <dt>{t('wb.info.effort')}</dt>
                <dd data-testid="botinfo-effort-field">
                  <SelectField
                    variant="compact"
                    className="aa-botinfo-select"
                    ariaLabel={t('wb.info.effort')}
                    sheetTitle={t('wb.info.effort')}
                    title={modelConfig.disabledReason || t('wb.info.effort')}
                    value={selectedEffort}
                    disabled={controlsDisabled}
                    options={effortOptions}
                    onChange={(nextEffort) => {
                      if (nextEffort && nextEffort !== selectedEffort) {
                        void modelConfig.onConfigure?.({ effort: nextEffort })
                      }
                    }}
                  />
                </dd>
              </div>
            )}
            {statusHint && (
              <div className="aa-botinfo-hint" role="status" aria-live="polite">{statusHint}</div>
            )}
            {resolvedRole && (
              <div className="aa-botinfo-row is-top">
                <dt>{t('wb.info.role')}</dt>
                <dd data-testid="botinfo-role-value">{resolvedRole}</dd>
              </div>
            )}
          </dl>
        </section>
      )}

      {/* Memory / Profile Viewer */}
      <section className="aa-botinfo-mem" aria-label={t('wb.info.memory')}>
        <div className="aa-botinfo-mem-bar">
          <div className="aa-botinfo-seg" role="tablist" aria-label={t('wb.info.memory')}>
            <button
              type="button"
              role="tab"
              aria-selected={docTab === 'memory'}
              className={cx('aa-botinfo-seg-btn', docTab === 'memory' && 'is-active')}
              onClick={() => setDocTab('memory')}
            >
              {t('wb.info.botMemory')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={docTab === 'global'}
              className={cx('aa-botinfo-seg-btn', docTab === 'global' && 'is-active')}
              onClick={() => setDocTab('global')}
            >
              {t('wb.info.globalMemory')}
            </button>
            {profilePath && (
              <button
                type="button"
                role="tab"
                aria-selected={docTab === 'profile'}
                className={cx('aa-botinfo-seg-btn', docTab === 'profile' && 'is-active')}
                onClick={() => setDocTab('profile')}
              >
                {t('wb.info.profile')}
              </button>
            )}
          </div>
          <div className="aa-botinfo-mem-acts">
            <button
              type="button"
              className="aa-botinfo-icon-btn"
              aria-label={t('common.refresh')}
              title={t('common.refresh')}
              onClick={() => setReloadSeq((n) => n + 1)}
            >
              <RefreshCw size={12.5} className={cx(docLoading && 'cx-spin')} aria-hidden />
            </button>
            <button
              type="button"
              className="aa-botinfo-icon-btn"
              aria-label={t('wb.info.openDoc')}
              title={t('wb.info.openDoc')}
              onClick={() => go('docs', activeDocPath)}
            >
              <ExternalLink size={12.5} aria-hidden />
            </button>
          </div>
        </div>

        <div className="aa-botinfo-mem-body" data-testid="botinfo-memory-body">
          {docLoading && docBody === null ? (
            <div className="aa-botinfo-empty">{t('common.loading')}</div>
          ) : docMissing || !docBody ? (
            <div className="aa-botinfo-empty">
              <span>{t('wb.info.memoryEmpty')}</span>
              <button type="button" className="aa-botinfo-link" onClick={() => go('docs', activeDocPath)}>
                {t('wb.info.openDoc')}
              </button>
            </div>
          ) : (
            <div className="aa-botinfo-md">
              <Markdown
                body={docBody}
                ctx={{
                  resolve: (target) => ({ path: target.replace(/\.md$/i, ''), title: target }),
                  open: (path) => go('docs', path),
                  docPath: activeDocPath,
                }}
              />
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
