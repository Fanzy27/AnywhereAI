/**
 * Top 38px context header inside desktop Conversation (Feature 20):
 *  - Project Bot view: Quiet Cat avatar + BotName · Device: …/Root · [Shield] scope · [Doc] · [+ New Session]
 *  - Project Child Session view: 📁 ProjectName › Title · Agent @ Device · [Back to Project Bot | Plain-dir badge]
 */
import { FileText, Folder, Layers, PackageCheck, Plus, Settings, Shield } from 'lucide-react'
import type { Agent, Device, DeviceState, ProjectView, Session } from '../../data/types'
import type { PageProps } from '../../App'
import { BotAvatar, Dot } from '../../ui'
import { useT } from '../../lib/i18n'
import { basenameOfPath } from '../../lib/api/projects'
import { sessionTitle } from './sessionTitle'

export function ProjectContextBar({
  botProject,
  ownerProject,
  session,
  agent,
  devices,
  go,
  onNewProjectSession,
  onOpenProjectSettings,
  pendingAcceptancesCount,
  onOpenAcceptance,
  projectSessionsCount,
  onOpenProjectSessions,
  onBackToProjectBot,
}: {
  botProject?: ProjectView
  ownerProject?: ProjectView
  session: Session
  agent: Agent
  devices: readonly Device[]
  go: PageProps['go']
  onNewProjectSession: (project: ProjectView) => void
  onOpenProjectSettings: (project: ProjectView) => void
  pendingAcceptancesCount?: number
  onOpenAcceptance?: () => void
  projectSessionsCount?: number
  onOpenProjectSessions?: (project: ProjectView) => void
  onBackToProjectBot?: (project: ProjectView) => void
}) {
  const t = useT()
  const showAcceptancePill = Boolean(pendingAcceptancesCount && pendingAcceptancesCount > 0 && onOpenAcceptance)

  if (botProject) {
    const dev = devices.find((d) => d.id === botProject.deviceId)
    const devName = botProject.deviceName ?? dev?.name ?? botProject.deviceId
    const devState: DeviceState | undefined = dev
      ? dev.state
      : botProject.deviceOnline === false
        ? 'offline'
        : botProject.deviceOnline === true
          ? 'online'
          : undefined
    const rootTail = basenameOfPath(botProject.rootPath)
    const docScope = botProject.docPath
      ? t('projects.ctx.scopeDocWrite')
      : t('projects.ctx.scopeTodoOnly')

    return (
      <header className="chat-ctx-bar" aria-label={botProject.name}>
        <div className="chat-ctx-left">
          <BotAvatar agent={agent} size={17} />
          <span className="chat-ctx-title">{agent.name}</span>
          <span className="chat-ctx-sep" aria-hidden>·</span>
          <span
            className="chat-ctx-path"
            title={`${devName}${devState ? ` (${t(`status.device.${devState}`)})` : ''}: ${botProject.rootPath}`}
          >
            {devState && <Dot state={devState} />}
            <span className="chat-ctx-path-text">{devName}: …/{rootTail}</span>
          </span>
          <span className="chat-ctx-shield">
            <Shield size={12} strokeWidth={1.75} aria-hidden />
            <span>{t('projects.ctx.shieldLine', { docScope })}</span>
          </span>
        </div>
        <div className="chat-ctx-right">
          {showAcceptancePill && (
            <button
              type="button"
              className="chat-ctx-btn is-acceptance"
              data-testid="ctx-open-acceptance"
              onClick={onOpenAcceptance}
            >
              <PackageCheck size={13} strokeWidth={1.8} aria-hidden />
              <span>{t('wb.ctx.pendingAcceptance', { n: pendingAcceptancesCount! })}</span>
            </button>
          )}
          {onOpenProjectSessions && (
            <button
              type="button"
              className="chat-ctx-btn"
              data-testid="ctx-open-project-sessions"
              onClick={() => onOpenProjectSessions(botProject)}
            >
              <Layers size={13} strokeWidth={1.75} aria-hidden />
              <span>
                {projectSessionsCount !== undefined
                  ? t('wb.ctx.workSessionsCount', { n: projectSessionsCount })
                  : t('wb.ctx.workSessions')}
              </span>
            </button>
          )}
          {botProject.docPath && (
            <button
              type="button"
              className="chat-ctx-btn"
              onClick={() => go('docs', botProject.docPath!)}
              title={botProject.docPath}
            >
              <FileText size={13} strokeWidth={1.75} aria-hidden />
              <span className="chat-ctx-btn-doc">{botProject.docPath}</span>
            </button>
          )}
          <button
            type="button"
            className="chat-ctx-btn"
            onClick={() => onNewProjectSession(botProject)}
          >
            <Plus size={13} strokeWidth={1.9} aria-hidden />
            <span>{t('chat.new.button')}</span>
          </button>
          <button
            type="button"
            className="chat-ctx-btn"
            onClick={() => onOpenProjectSettings(botProject)}
            title={t('projects.menu.settings')}
            aria-label={t('projects.menu.settings')}
          >
            <Settings size={13} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
      </header>
    )
  }

  if (ownerProject) {
    const dev = devices.find((d) => d.id === ownerProject.deviceId)
    const devName = ownerProject.deviceName ?? dev?.name ?? agent.deviceName ?? ownerProject.deviceId
    const devState: DeviceState | undefined = dev
      ? dev.state
      : ownerProject.deviceOnline === false
        ? 'offline'
        : ownerProject.deviceOnline === true
          ? 'online'
          : undefined
    const title = sessionTitle(session.title, t)
    const openKeeper = () => {
      if (onBackToProjectBot) onBackToProjectBot(ownerProject)
      else if (ownerProject.botSessionId) go('chat', ownerProject.botSessionId)
    }
    const onProjectClick = () => {
      if (ownerProject.hasBot && ownerProject.botSessionId) {
        openKeeper()
      } else {
        onOpenProjectSettings(ownerProject)
      }
    }

    return (
      <header className="chat-ctx-bar" aria-label={ownerProject.name}>
        <div className="chat-ctx-left">
          <button
            type="button"
            className="chat-ctx-proj-crumb"
            onClick={onProjectClick}
            title={ownerProject.rootPath}
          >
            <Folder size={13} strokeWidth={1.75} aria-hidden />
            <span>{ownerProject.name}</span>
          </button>
          <span className="chat-ctx-sep" aria-hidden>›</span>
          <span className="chat-ctx-title">{title}</span>
          <span className="chat-ctx-meta" title={devName && devState ? `${devName} · ${t(`status.device.${devState}`)}` : undefined}>
            <span>· {agent.name}{devName ? ` @ ${devName}` : ''}</span>
            {devName && devState && <Dot state={devState} />}
          </span>
        </div>
        <div className="chat-ctx-right">
          {showAcceptancePill && (
            <button
              type="button"
              className="chat-ctx-btn is-acceptance"
              data-testid="ctx-open-acceptance"
              onClick={onOpenAcceptance}
            >
              <PackageCheck size={13} strokeWidth={1.8} aria-hidden />
              <span>{t('wb.ctx.pendingAcceptance', { n: pendingAcceptancesCount! })}</span>
            </button>
          )}
          {ownerProject.hasBot && ownerProject.botSessionId ? (
            <button
              type="button"
              className="chat-ctx-btn"
              data-testid="ctx-back-to-keeper"
              onClick={openKeeper}
            >
              {t('projects.ctx.backToKeeper')}
            </button>
          ) : (
            <span className="chat-ctx-plain-note">{t('projects.ctx.plainBadge')}</span>
          )}
        </div>
      </header>
    )
  }

  return null
}
