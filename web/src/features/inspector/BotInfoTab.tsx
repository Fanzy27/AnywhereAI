/**
 * Concise Bot & Project Info / Memory panel for the Right Sidebar (Inspector).
 * Opened by clicking the floating Bot/Keeper capsule pill at top-center of the chat canvas.
 * Kept strictly minimal: real metadata, quick actions, and live Vault memory/profile viewer with zero filler copy.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ExternalLink, FileText, Folder, Layers, PackageCheck, Plus, RefreshCw, Settings2 } from 'lucide-react'
import { botMemoryPath, botProfilePath } from '../../../../packages/docs/src/botOrg'
import type { Agent, ProjectView } from '../../data/types'
import type { PageProps } from '../../App'
import { hubClient, useLiveMode } from '../../lib/api'
import { wireAgentId } from '../../lib/api/mappers'
import { useStore } from '../../lib/store'
import { useT } from '../../lib/i18n'
import { BotAvatar, BrandIcon, Dot, cx } from '../../ui'
import { Markdown } from '../../pages/docs/markdown'

export interface BotInfoContext {
  agent: Agent
  isChief: boolean
  project?: ProjectView
  projectSessionsCount?: number
  pendingAcceptancesCount?: number
  onOpenAcceptance?: () => void
  onOpenProjectSessions?: (project: ProjectView) => void
  onNewProjectSession?: (project: ProjectView) => void
  onOpenProjectSettings?: (project: ProjectView) => void
}

type DocTab = 'memory' | 'global' | 'profile'

function stripFrontmatter(raw: string): string {
  const s = raw.replace(/^\uFEFF/, '')
  if (!s.startsWith('---')) return s.trim()
  const m = s.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/)
  return (m ? s.slice(m[0].length) : s).trim()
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
    onOpenAcceptance,
    onOpenProjectSessions,
    onNewProjectSession,
    onOpenProjectSettings,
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

  const loadDoc = useCallback(async (path: string, cancelled: () => boolean) => {
    if (!liveOn) {
      const local = documentBodies[path] ?? documentBodies[`${path}.md`]
      if (!cancelled()) {
        setDocBody(local ? stripFrontmatter(local) : '')
        setDocMissing(!local)
        setDocLoading(false)
      }
      return
    }
    setDocLoading(true)
    setDocMissing(false)
    try {
      const res = await hubClient.get<{ doc?: { body?: string } }>(`/api/v1/docs/${encodeDocPath(path)}`)
      if (cancelled()) return
      const body = stripFrontmatter(res?.doc?.body ?? '')
      setDocBody(body)
      setDocMissing(!body)
    } catch {
      if (cancelled()) return
      setDocBody('')
      setDocMissing(true)
    } finally {
      if (!cancelled()) setDocLoading(false)
    }
  }, [liveOn, documentBodies])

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

  const cleanRole = useMemo(() => {
    const r = (agent.role ?? '').trim()
    const low = r.toLowerCase()
    if (!r || low === 'bot' || low === 'server-bot' || low === 'super agent' || low === 'chief' || r === '项目管家' || r === '自定义 Bot') return ''
    return r
  }, [agent.role])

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

      {/* Bot Metadata (only non-empty real fields) */}
      {(cleanModel || cleanRole) && (
        <section className="aa-botinfo-card" aria-label={t('wb.info.bot')}>
          <div className="aa-botinfo-sec-label">{t('wb.info.bot')}</div>
          <dl className="aa-botinfo-kv">
            {cleanModel && (
              <div className="aa-botinfo-row">
                <dt>{t('wb.info.model')}</dt>
                <dd className="aa-botinfo-mono clamp-1" title={cleanModel}>{cleanModel}</dd>
              </div>
            )}
            {cleanRole && (
              <div className="aa-botinfo-row">
                <dt>{t('wb.info.role')}</dt>
                <dd>{cleanRole}</dd>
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
