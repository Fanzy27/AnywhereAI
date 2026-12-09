/**
 * Streamlined Bot & Project Info / Memory panel for the Right Sidebar (Inspector).
 *
 * Strictly minimal, zero overlap, zero duplicated dropdowns, zero middle-dot chains:
 *   - Compact identity row with inline pending-acceptance pill and clear "Configure" action.
 *   - Clickable borderless runtime chip strip (Device, Engine, Model, Effort) -> opens Bot Config.
 *   - Flat borderless Memory reader that hides boilerplate template headers/placeholders so real memories sit at the top.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronRight, ExternalLink, FileText, Folder, Layers, Plus, Settings2 } from 'lucide-react'
import { botMemoryPath, botProfilePath } from '../../../../packages/docs/src/botOrg'
import type { Agent, ProjectView } from '../../data/types'
import type { PageProps } from '../../App'
import { hubClient, useLiveMode } from '../../lib/api'
import { effortOf, effortsOf, type AgentCatalog } from '../../lib/api/catalog'
import { wireAgentId } from '../../lib/api/mappers'
import { useStore } from '../../lib/store'
import { useT } from '../../lib/i18n'
import { BotAvatar, BrandIcon, Dot, cx } from '../../ui'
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

const TEMPLATE_PLACEHOLDER_BULLET_RE = /^\s*[-*]\s*[（(](?:记录|填写|此处|如：|待补充|暂无|Record|Write|Add|Note|e\.g\.|TBD|TODO|placeholder)[^）)]*[）)]\s*$/i
const SYSTEM_GUIDE_BLOCKQUOTE_RE = /^(?:本文件是|This file is |全局共性|Shared global|用于记录)/i

/**
 * Strips leading generated title (`# Name · 长期记忆`), system boilerplate guide blockquotes,
 * unfilled template placeholder bullets, and resulting empty headings so genuine memories sit right at the top.
 */
export function cleanMemoryMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  let idx = 0

  // Skip leading blank lines
  while (idx < lines.length && !lines[idx]!.trim()) idx++

  // Skip auto-generated H1 heading (e.g., `# Anywhere · 长期记忆`)
  if (idx < lines.length && /^#\s+/.test(lines[idx]!)) {
    idx++
    while (idx < lines.length && !lines[idx]!.trim()) idx++
  }

  // Skip leading system guide blockquote(s)
  while (idx < lines.length && lines[idx]!.trimStart().startsWith('>')) {
    const quoteLines: string[] = []
    let q = idx
    while (q < lines.length && lines[q]!.trimStart().startsWith('>')) {
      quoteLines.push(lines[q]!.replace(/^\s*>\s?/, ''))
      q++
    }
    const joined = quoteLines.join(' ').trim()
    if (SYSTEM_GUIDE_BLOCKQUOTE_RE.test(joined) || /长期记忆|专属长期记忆|long-term memory/i.test(joined)) {
      idx = q
      while (idx < lines.length && !lines[idx]!.trim()) idx++
    } else {
      break
    }
  }

  // Filter out unfilled template placeholder bullet lines
  const filtered = lines.slice(idx).filter((line) => !TEMPLATE_PLACEHOLDER_BULLET_RE.test(line))

  // Remove section headings that have no real content beneath them
  const out: string[] = []
  for (let i = 0; i < filtered.length; i++) {
    const line = filtered[i]!
    if (/^#{1,6}\s+/.test(line)) {
      let j = i + 1
      while (j < filtered.length && !filtered[j]!.trim()) j++
      const next = filtered[j]
      if (next === undefined || /^#{1,6}\s+/.test(next)) {
        continue
      }
    }
    out.push(line)
  }

  return out.join('\n').trim()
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
  }, [activeDocPath, loadDoc])

  const cleanModel = useMemo(() => {
    const m = (agent.model ?? '').trim()
    const low = m.toLowerCase()
    if (!m || low === 'agent' || low === 'default' || low === 'auto' || low === 'm') return ''
    return m
  }, [agent.model])

  const cleanRole = useMemo(() => cleanBotDutyText(agent.role, agent), [agent])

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
    const m = ((modelConfig?.model ?? modelConfig?.catalog?.model ?? agent.preferences?.model ?? cleanModel) || project?.defaultModel || '').trim()
    const low = m.toLowerCase()
    if (!m || low === 'agent' || low === 'default' || low === 'auto' || low === 'm') return ''
    return m
  }, [modelConfig?.model, modelConfig?.catalog?.model, agent.preferences?.model, cleanModel, project?.defaultModel])

  const modelDisplayName = useMemo(() => {
    if (!selectedModel) return ''
    const match = (modelConfig?.catalog?.models ?? []).find((m) => m.id === selectedModel)
    const display = (match?.name ?? '').trim()
    return display || selectedModel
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

  const effortDisplayName = useMemo(() => {
    if (!selectedEffort) return ''
    const match = modelEfforts.find((e) => e.id === selectedEffort)
    return formatEffortLabel(match ?? { id: selectedEffort }, t)
  }, [modelEfforts, selectedEffort, t])

  const hostLabel = useMemo(() => {
    const dev = (agent.deviceName ?? project?.deviceName ?? '').trim()
    if (dev) return dev
    if (!liveOn) return ''
    return (agent.executionMode ?? 'server') === 'server'
      ? t('settings.botExec.mode.serverShort')
      : t('settings.botExec.mode.localShort')
  }, [agent.deviceName, project?.deviceName, agent.executionMode, liveOn, t])

  const engineLabel = useMemo(() => {
    if (!liveOn && !agent.executorEngine && !agent.executorKind) return ''
    const kind = agent.executorKind ?? (agent.runtime === 'dsh' || !agent.executorEngine ? 'dsh-builtin' : undefined)
    if (kind === 'dsh-builtin') return t('botExecPicker.builtinEngine')
    return executorEngineDisplayName(agent.executorEngine, kind)
  }, [agent.executorEngine, agent.executorKind, agent.runtime, liveOn, t])

  const cleanedMemoryBody = useMemo(() => {
    if (!docBody) return ''
    return docTab === 'profile' ? docBody : cleanMemoryMarkdown(docBody)
  }, [docBody, docTab])

  const hasRuntimeTags = Boolean(hostLabel || engineLabel || modelDisplayName || modelConfig?.awaitingModel)

  return (
    <div className="aa-botinfo" data-testid="inspector-botinfo-pane">
      {/* Compact Identity Header */}
      <div className="aa-botinfo-head">
        <span className={cx('aa-botinfo-avatar', isChief && 'is-chief')} aria-hidden>
          {isChief ? <BrandIcon brand="anywhere" variant="mono" size={18} /> : <BotAvatar agent={agent} size={20} />}
        </span>
        <div className="aa-botinfo-ident">
          <div className="aa-botinfo-name clamp-1">{agent.name}</div>
          <div className="aa-botinfo-state-row">
            <span className="aa-botinfo-state">
              <Dot state={agent.state === 'offline' ? 'offline' : agent.state === 'working' ? 'working' : 'online'} />
              <span>{t(`status.agent.${agent.state || 'idle'}`)}</span>
            </span>
            {pendingAcceptancesCount > 0 && onOpenAcceptance && (
              <button
                type="button"
                className="aa-botinfo-pending-pill"
                data-testid="botinfo-open-acceptance"
                onClick={onOpenAcceptance}
              >
                {t('wb.ctx.pendingAcceptanceShort', { n: pendingAcceptancesCount })}
              </button>
            )}
          </div>
        </div>
        {onEditBot && (
          <button
            type="button"
            className="aa-botinfo-cfg-btn"
            data-testid="botinfo-edit-bot"
            onClick={() => onEditBot('runtime')}
          >
            {t('wb.info.configureBtn')}
          </button>
        )}
      </div>

      {/* Clickable Borderless Runtime Tag Strip (replaces cramped duplicated dropdowns) */}
      {hasRuntimeTags && (
        modelConfig?.awaitingModel ? (
          <div className="aa-botinfo-runtime-strip" data-testid="botinfo-model-field">
            <span className="aa-botinfo-tag is-warn">{t('chat.chief.modelNotSet')}</span>
            {modelConfig.onOpenModelSetup && (
              <button type="button" className="aa-botinfo-link" onClick={modelConfig.onOpenModelSetup}>
                {t('chat.chief.needModelCta')}
              </button>
            )}
          </div>
        ) : onEditBot ? (
          <button
            type="button"
            className="aa-botinfo-runtime-strip is-clickable"
            data-testid="botinfo-edit-executor"
            onClick={() => onEditBot('runtime')}
          >
            <span className="aa-botinfo-tags">
              {hostLabel && <span className="aa-botinfo-tag is-strong">{hostLabel}</span>}
              {engineLabel && <span className="aa-botinfo-tag">{engineLabel}</span>}
              {modelDisplayName && (
                <span className="aa-botinfo-tag" data-testid="botinfo-model-field">{modelDisplayName}</span>
              )}
              {effortDisplayName && (
                <span className="aa-botinfo-tag" data-testid="botinfo-effort-field" aria-label={t('wb.info.effort')}>
                  {effortDisplayName}
                </span>
              )}
            </span>
            <ChevronRight size={13} className="aa-botinfo-chev" aria-hidden />
          </button>
        ) : (
          <div className="aa-botinfo-runtime-strip" data-testid="botinfo-edit-executor">
            <span className="aa-botinfo-tags">
              {hostLabel && <span className="aa-botinfo-tag is-strong">{hostLabel}</span>}
              {engineLabel && <span className="aa-botinfo-tag">{engineLabel}</span>}
              {modelDisplayName && (
                <span className="aa-botinfo-tag" data-testid="botinfo-model-field">{modelDisplayName}</span>
              )}
              {effortDisplayName && (
                <span className="aa-botinfo-tag" data-testid="botinfo-effort-field" aria-label={t('wb.info.effort')}>
                  {effortDisplayName}
                </span>
              )}
            </span>
          </div>
        )
      )}

      {/* Concise 1-2 line Role Description */}
      {resolvedRole && (
        <p className="aa-botinfo-role" data-testid="botinfo-role-value">{resolvedRole}</p>
      )}

      {/* Flat Project Quick Links (Project Keepers only) */}
      {project && (
        <div className="aa-botinfo-proj">
          <div className="aa-botinfo-proj-meta">
            {project.rootPath && (
              <span className="aa-botinfo-mono clamp-1" title={project.rootPath}>
                <Folder size={12} strokeWidth={1.8} aria-hidden />
                <span>{shortRoot(project.rootPath)}</span>
              </span>
            )}
            {project.docPath && (
              <button type="button" className="aa-botinfo-link clamp-1" onClick={() => go('docs', project.docPath!)}>
                <FileText size={12} strokeWidth={1.8} aria-hidden />
                <span className="clamp-1">{project.docPath}</span>
              </button>
            )}
          </div>
          <div className="aa-botinfo-actions">
            {onOpenProjectSessions && (
              <button
                type="button"
                className="aa-botinfo-chip"
                data-testid="botinfo-open-sessions"
                onClick={() => onOpenProjectSessions(project)}
              >
                <Layers size={12} strokeWidth={1.85} aria-hidden />
                <span>
                  {projectSessionsCount > 0
                    ? t('wb.ctx.workSessionsCount', { n: projectSessionsCount })
                    : t('wb.ctx.workSessions')}
                </span>
              </button>
            )}
            {onNewProjectSession && (
              <button
                type="button"
                className="aa-botinfo-chip"
                data-testid="botinfo-new-session"
                onClick={() => onNewProjectSession(project)}
              >
                <Plus size={12} strokeWidth={2} aria-hidden />
                <span>{t('projects.menu.newSession')}</span>
              </button>
            )}
            {onOpenProjectSettings && (
              <button
                type="button"
                className="aa-botinfo-chip"
                aria-label={t('projects.menu.settings')}
                onClick={() => onOpenProjectSettings(project)}
              >
                <Settings2 size={12} strokeWidth={1.8} aria-hidden />
                <span>{t('projects.menu.settings')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      <div className="aa-botinfo-divider" aria-hidden />

      {/* Flat Borderless Memory / Profile Viewer */}
      <section className="aa-botinfo-mem" aria-label={t('wb.info.memory')}>
        <div className="aa-botinfo-mem-bar">
          <div className="aa-botinfo-ul-tabs" role="tablist" aria-label={t('wb.info.memory')}>
            <button
              type="button"
              role="tab"
              aria-selected={docTab === 'memory'}
              className={cx('aa-botinfo-ul-tab', docTab === 'memory' && 'is-active')}
              onClick={() => setDocTab('memory')}
            >
              {t('wb.info.botMemory')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={docTab === 'global'}
              className={cx('aa-botinfo-ul-tab', docTab === 'global' && 'is-active')}
              onClick={() => setDocTab('global')}
            >
              {t('wb.info.globalMemory')}
            </button>
            {profilePath && (
              <button
                type="button"
                role="tab"
                aria-selected={docTab === 'profile'}
                className={cx('aa-botinfo-ul-tab', docTab === 'profile' && 'is-active')}
                onClick={() => setDocTab('profile')}
              >
                {t('wb.info.profile')}
              </button>
            )}
          </div>
          <button
            type="button"
            className="aa-botinfo-icon-btn"
            aria-label={t('wb.info.openDoc')}
            title={t('wb.info.openDoc')}
            onClick={() => go('docs', activeDocPath)}
          >
            <ExternalLink size={13} aria-hidden />
          </button>
        </div>

        <div className="aa-botinfo-mem-body" data-testid="botinfo-memory-body">
          {docLoading && docBody === null ? (
            <div className="aa-botinfo-empty">{t('common.loading')}</div>
          ) : docMissing || !cleanedMemoryBody ? (
            <div className="aa-botinfo-empty">
              <span>{t('wb.info.memoryEmptyClean')}</span>
              <button type="button" className="aa-botinfo-link" onClick={() => go('docs', activeDocPath)}>
                {t('wb.info.openDoc')}
              </button>
            </div>
          ) : (
            <div className="aa-botinfo-md">
              <Markdown
                body={cleanedMemoryBody}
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
