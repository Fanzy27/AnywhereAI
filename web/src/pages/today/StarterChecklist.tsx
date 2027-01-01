/**
 * Non-blocking first-run starter checklist rendered at the top of Today right after initial onboarding.
 * Replaces the intrusive blocking spotlight modal with 3 direct, real actions that disappear once completed or dismissed.
 */
import { useRef, useState } from 'react'
import { Check, FolderPlus, MessageCircle, Radio } from 'lucide-react'
import type { PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { openLiveSession, useLiveAgents, useLiveProjects, useLiveSessions } from '../../features/live/useLive'
import { CHIEF_SESSION, prefillDraft } from '../../features/chat/prefill'
import { findLatestAgentSession } from '../../features/chat/botUi'
import { ProjectModal } from '../../features/chat/ProjectModal'
import { projectParamOf } from '../../features/chat/workspaces'
import { shouldShowStarterChecklist } from '../../features/guide/guideModel'
import { getPrefs, setPrefs, usePrefs } from '../settings/prefs'
import { usePluginEnabled } from '../../kernel/uiRegistry'
import { BrandIcon, cx } from '../../ui'

type StarterKey = 'chat' | 'project' | 'source'

export function StarterChecklist({ go }: { go: (p: PageId, param?: string) => void }) {
  const prefs = usePrefs()
  if (!shouldShowStarterChecklist(prefs)) return null
  return <StarterChecklistBody go={go} />
}

function StarterChecklistBody({ go }: { go: (p: PageId, param?: string) => void }) {
  const t = useT()
  const prefs = usePrefs()
  const { toast } = useStore()
  const live = useLiveMode()
  const sourcesEnabled = usePluginEnabled('anywhere.sources')
  const liveAgents = useLiveAgents()
  const liveSessions = useLiveSessions()
  const liveProjects = useLiveProjects({ status: 'active', includeStats: false })
  const [projectModalOpen, setProjectModalOpen] = useState(false)
  const openingChatRef = useRef(false)

  const done = {
    chat: Boolean(prefs.starterSteps.chat),
    project: Boolean(prefs.starterSteps.project || (live && liveProjects.data.length > 0)),
    source: Boolean(prefs.starterSteps.source),
  }
  const totalCount = sourcesEnabled ? 3 : 2
  const doneCount = Number(done.chat) + Number(done.project) + (sourcesEnabled ? Number(done.source) : 0)

  const markStep = (key: StarterKey) => {
    const cur = getPrefs()
    const nextSteps = { ...cur.starterSteps, [key]: true }
    const allDone = Boolean(
      nextSteps.chat
      && (nextSteps.project || (live && liveProjects.data.length > 0))
      && (!sourcesEnabled || nextSteps.source),
    )
    setPrefs({
      starterSteps: nextSteps,
      ...(allDone ? { guideDone: true } : {}),
    })
    if (allDone) {
      toast(t('today.starter.allDone'), { tone: 'ok' })
    }
  }

  const dismiss = () => {
    setPrefs({ guideDone: true })
  }

  const startChat = async () => {
    markStep('chat')
    const prompt = t('today.starter.chatPrompt')
    if (!live) {
      prefillDraft(CHIEF_SESSION, prompt)
      go('chat', CHIEF_SESSION)
      return
    }
    const superAgent = liveAgents.data.find((a) => a.kind === 'super')
    const chiefSession = superAgent
      ? findLatestAgentSession(superAgent, liveSessions.data)
      : undefined
    if (chiefSession) {
      prefillDraft(chiefSession.id, prompt)
      go('chat', chiefSession.id)
      return
    }
    if (superAgent?.deviceId && !openingChatRef.current) {
      openingChatRef.current = true
      try {
        const opened = await openLiveSession({ deviceId: superAgent.deviceId, agentId: superAgent.hostAgentId ?? superAgent.id })
        prefillDraft(opened.id, prompt)
        go('chat', opened.id)
        return
      } catch {
        // Fall through to agent/CHIEF_SESSION route
      } finally {
        openingChatRef.current = false
      }
    }
    prefillDraft(CHIEF_SESSION, prompt)
    go('chat', superAgent?.id ?? CHIEF_SESSION)
  }

  const startProject = () => {
    if (live) {
      setProjectModalOpen(true)
      return
    }
    markStep('project')
    go('chat')
  }

  const startSource = () => {
    markStep('source')
    go('sources')
  }

  const items: { key: StarterKey; icon: typeof MessageCircle; title: string; sub: string; onClick: () => void }[] = [
    {
      key: 'chat',
      icon: MessageCircle,
      title: t('today.starter.chat.title'),
      sub: t('today.starter.chat.sub'),
      onClick: () => void startChat(),
    },
    {
      key: 'project',
      icon: FolderPlus,
      title: t('today.starter.project.title'),
      sub: t('today.starter.project.sub'),
      onClick: startProject,
    },
    ...(sourcesEnabled
      ? [{
          key: 'source' as StarterKey,
          icon: Radio,
          title: t('today.starter.source.title'),
          sub: t('today.starter.source.sub'),
          onClick: startSource,
        }]
      : []),
  ]

  return (
    <>
      <section className="wb-starter" aria-label={t('today.starter.title')}>
        <div className="wb-starter-head">
          <div className="wb-starter-lead">
            <span className="wb-starter-mark" aria-hidden>
              <BrandIcon brand="anywhere" variant="mono" size={15} />
            </span>
            <div className="wb-starter-copy">
              <div className="wb-starter-title-row">
                <strong className="wb-starter-title">{t('today.starter.title')}</strong>
                <span className="wb-starter-count">{doneCount}/{totalCount}</span>
              </div>
              <span className="wb-starter-sub">{t('today.starter.sub')}</span>
            </div>
          </div>
          <button type="button" className="wb-starter-dismiss" onClick={dismiss}>
            {t('today.starter.dismiss')}
          </button>
        </div>

        <div className="wb-starter-grid">
          {items.map((item) => {
            const Icon = item.icon
            const isDone = done[item.key]
            return (
              <button
                key={item.key}
                type="button"
                className={cx('wb-starter-item', isDone && 'is-done')}
                data-starter-step={item.key}
                onClick={item.onClick}
              >
                <span className={cx('wb-starter-check', isDone && 'is-done')} aria-hidden>
                  {isDone ? <Check size={11} strokeWidth={2.6} /> : <Icon size={13} strokeWidth={1.8} />}
                </span>
                <span className="wb-starter-item-copy">
                  <span className="wb-starter-item-title">{item.title}</span>
                  <span className="wb-starter-item-sub">{item.sub}</span>
                </span>
              </button>
            )
          })}
        </div>
      </section>

      {projectModalOpen && (
        <ProjectModal
          open={projectModalOpen}
          mode="create"
          onClose={() => setProjectModalOpen(false)}
          onCreated={(created) => {
            markStep('project')
            if (created.botSessionId) go('chat', created.botSessionId)
            else go('chat', projectParamOf(created.id))
          }}
        />
      )}
    </>
  )
}
