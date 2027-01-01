/**
 * Desktop Chief Anywhere dynamic starter prompts seated above Chief's composer until completed or dismissed.
 * Splits pure microkernel prompts (`dispatch`, `project`) from plugin-contributed prompts (`anywhere.daily:todo`,
 * `anywhere.sources:source`, plus dynamic `ui.starterPrompts` from any active plugin) so disabling all official
 * plugins leaves ZERO domain leakage.
 */
import { CalendarCheck2, Check, FolderPlus, Radio, Sparkles, Terminal } from 'lucide-react'
import type { Agent, Device } from '../../data/types'
import { resolvePluginIconComponent } from '../plugins/PluginIcon'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { getPrefs, setPrefs, usePrefs } from '../../kernel/prefs'
import { usePluginEnabled, useUiContributions } from '../../kernel/uiRegistry'
import { resolvePluginText } from '../../lib/api/plugins'
import { cx } from '../../ui'
import { isBot, isBuiltinWorkerBot, isProjectBotAgent } from './botUi'

export type ChiefStarterStepKey = 'todo' | 'dispatch' | 'source' | 'project'
export const DEFAULT_CHIEF_STARTER_KEYS: readonly ChiefStarterStepKey[] = ['todo', 'dispatch', 'source', 'project']

export interface StarterStepsLike {
  chat?: boolean
  todo?: boolean
  dispatch?: boolean
  project?: boolean
  source?: boolean
}

export interface ChiefStarterProgress {
  done: Record<ChiefStarterStepKey, boolean>
  doneCount: number
  total: number
  allDone: boolean
}

const PREFERRED_AGENT_ORDER = ['claude', 'codex', 'cursor', 'antigravity', 'dsh']

function agentPriority(agent: Pick<Agent, 'id' | 'name' | 'runtime'>): number {
  const hay = `${agent.id} ${agent.runtime ?? ''} ${agent.name}`.toLowerCase()
  for (let i = 0; i < PREFERRED_AGENT_ORDER.length; i++) {
    if (hay.includes(PREFERRED_AGENT_ORDER[i]!)) return i
  }
  return PREFERRED_AGENT_ORDER.length
}

/** Find a ready local/connected Work Agent (excluding Bots, Project Keepers, offline, or needs_login). */
export function findReadyLocalWorkAgent(
  agents: readonly Agent[],
  devices: readonly Device[],
  projectBotIds?: ReadonlySet<string>,
): Agent | undefined {
  const ready = agents.filter((a) => {
    if (isBot(a) || isBuiltinWorkerBot(a) || isProjectBotAgent(a, projectBotIds)) return false
    if (a.state === 'offline' || a.state === 'blocked' || a.needsLogin) return false
    const dev = a.deviceId ? devices.find((d) => d.id === a.deviceId) : undefined
    if (dev && dev.state === 'offline') return false
    return true
  })
  if (ready.length === 0) return undefined
  return ready.slice().sort((a, b) => agentPriority(a) - agentPriority(b))[0]
}

export function computeChiefStarterProgress(
  steps: StarterStepsLike | undefined,
  opts: { hasProjects?: boolean; activeKeys?: readonly ChiefStarterStepKey[] } = {},
): ChiefStarterProgress {
  const done: Record<ChiefStarterStepKey, boolean> = {
    todo: Boolean(steps?.todo),
    dispatch: Boolean(steps?.dispatch),
    source: Boolean(steps?.source),
    project: Boolean(steps?.project || opts.hasProjects),
  }
  const activeKeys = opts.activeKeys && opts.activeKeys.length > 0 ? opts.activeKeys : DEFAULT_CHIEF_STARTER_KEYS
  const doneCount = activeKeys.reduce((acc, k) => acc + Number(done[k]), 0)
  const total = activeKeys.length
  return {
    done,
    doneCount,
    total,
    allDone: total > 0 && doneCount === total,
  }
}

export interface ChiefStarterPromptsProps {
  agents: readonly Agent[]
  devices: readonly Device[]
  projectBotIds?: ReadonlySet<string>
  hasProjects?: boolean
  onPrefillPrompt: (text: string) => void
  onCreateProject: () => void
  onOpenDevicesModal: (tab: 'list' | 'add') => void
  onNavigate?: (route: string) => void
}

const SAFE_STARTER_HASH_ROUTE_RE = /^#\/(?!\/)[^\s\x00-\x1f\x7f\\]{0,480}$/

/** Normalize & validate a plugin starter-prompt navigation target (internal hash route only). */
export function normalizeStarterPromptRoute(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const candidate = trimmed.startsWith('#/') ? trimmed : trimmed.startsWith('/') ? `#${trimmed}` : ''
  return SAFE_STARTER_HASH_ROUTE_RE.test(candidate) ? candidate : null
}

export function ChiefStarterPrompts({
  agents,
  devices,
  projectBotIds,
  hasProjects = false,
  onPrefillPrompt,
  onCreateProject,
  onOpenDevicesModal,
  onNavigate,
}: ChiefStarterPromptsProps) {
  const t = useT()
  const lang = useLang()
  const prefs = usePrefs()
  const { toast } = useStore()
  const uiContrib = useUiContributions()
  const dailyEnabled = usePluginEnabled('anywhere.daily')
  const sourcesEnabled = usePluginEnabled('anywhere.sources')

  if (prefs.guideDone) return null

  const activeKeys: ChiefStarterStepKey[] = [
    ...(dailyEnabled ? (['todo'] as const) : []),
    'dispatch',
    ...(sourcesEnabled ? (['source'] as const) : []),
    'project',
  ]
  const progress = computeChiefStarterProgress(prefs.starterSteps, { hasProjects, activeKeys })
  const readyAgent = findReadyLocalWorkAgent(agents, devices, projectBotIds)
  const hasAnyWorkAgent = agents.some(
    (a) => !isBot(a) && !isBuiltinWorkerBot(a) && !isProjectBotAgent(a, projectBotIds),
  )

  const markStep = (key: ChiefStarterStepKey) => {
    const cur = getPrefs()
    const nextSteps = { ...cur.starterSteps, [key]: true }
    const nextProgress = computeChiefStarterProgress(nextSteps, { hasProjects, activeKeys })
    setPrefs({
      starterSteps: nextSteps,
      ...(nextProgress.allDone ? { guideDone: true } : {}),
    })
    if (nextProgress.allDone) {
      toast(t('chat.starter.allDone'), { tone: 'ok' })
    }
  }

  const dismiss = () => {
    setPrefs({ guideDone: true })
  }

  const cards: {
    key: string
    stepKey?: ChiefStarterStepKey
    icon: typeof CalendarCheck2
    title: string
    sub: string
    onClick: () => void
  }[] = [
    ...(dailyEnabled
      ? [{
          key: 'todo',
          stepKey: 'todo' as const,
          icon: CalendarCheck2,
          title: t('chat.starter.todo.title'),
          sub: t('chat.starter.todo.sub'),
          onClick: () => {
            markStep('todo')
            onPrefillPrompt(t('chat.starter.todo.prompt'))
          },
        }]
      : []),
    {
      key: 'dispatch',
      stepKey: 'dispatch',
      icon: Terminal,
      title: t('chat.starter.dispatch.title'),
      sub: readyAgent
        ? t('chat.starter.dispatch.subReady', { agent: readyAgent.name })
        : t('chat.starter.dispatch.subSetup'),
      onClick: () => {
        if (readyAgent) {
          markStep('dispatch')
          onPrefillPrompt(t('chat.starter.dispatch.prompt', { agent: readyAgent.name }))
        } else {
          onOpenDevicesModal(hasAnyWorkAgent ? 'list' : 'add')
        }
      },
    },
    ...(sourcesEnabled
      ? [{
          key: 'source',
          stepKey: 'source' as const,
          icon: Radio,
          title: t('chat.starter.source.title'),
          sub: t('chat.starter.source.sub'),
          onClick: () => {
            markStep('source')
            onPrefillPrompt(t('chat.starter.source.prompt'))
          },
        }]
      : []),
    {
      key: 'project',
      stepKey: 'project',
      icon: FolderPlus,
      title: t('chat.starter.project.title'),
      sub: t('chat.starter.project.sub'),
      onClick: () => {
        markStep('project')
        onCreateProject()
      },
    },
    // Dynamic starter prompts contributed by additional active plugins (`ui.starterPrompts`).
    ...(uiContrib.starterPrompts ?? [])
      .filter((sp) => !(sp.pluginId === 'anywhere.daily' && sp.id === 'todo') && !(sp.pluginId === 'anywhere.sources' && sp.id === 'source'))
      .map((sp) => {
        const title = resolvePluginText(sp.title, lang)
        const subtitle = resolvePluginText(sp.subtitle, lang)
        const promptText = resolvePluginText(sp.promptText, lang)
        const safeNavRoute = sp.actionKind === 'navigate' ? normalizeStarterPromptRoute(sp.route) : null
        return {
          key: `${sp.pluginId}:${sp.id}`,
          icon: resolvePluginIconComponent(sp.icon || 'sparkles'),
          title,
          sub: subtitle || (promptText.length > 56 ? `${promptText.slice(0, 56)}…` : promptText),
          onClick: () => {
            if (safeNavRoute) {
              if (onNavigate) onNavigate(safeNavRoute)
              else if (typeof window !== 'undefined') window.location.hash = safeNavRoute
              return
            }
            onPrefillPrompt(promptText)
          },
        }
      }),
  ]

  return (
    <section
      className="chief-starter"
      data-testid="chief-starter-prompts"
      aria-label={t('chat.starter.title')}
    >
      <div className="chief-starter-head">
        <div className="chief-starter-lead">
          <span className="chief-starter-mark" aria-hidden>
            <Sparkles size={13} strokeWidth={2} />
          </span>
          <span className="chief-starter-title">{t('chat.starter.title')}</span>
          <span className="chief-starter-progress" data-testid="chief-starter-progress">
            {progress.doneCount}/{progress.total}
          </span>
        </div>
        <button
          type="button"
          className="chief-starter-dismiss"
          onClick={dismiss}
        >
          {t('chat.starter.dismiss')}
        </button>
      </div>
      <div className="chief-starter-grid">
        {cards.map((card) => {
          const Icon = card.icon
          const isDone = card.stepKey ? progress.done[card.stepKey] : false
          return (
            <button
              key={card.key}
              type="button"
              className={cx('chief-starter-card', isDone && 'is-done')}
              data-starter-card={card.key}
              onClick={card.onClick}
            >
              <span className={cx('chief-starter-ic', isDone && 'is-done')} aria-hidden>
                {isDone ? <Check size={12} strokeWidth={2.5} /> : <Icon size={14} strokeWidth={1.8} />}
              </span>
              <span className="chief-starter-copy">
                <span className="chief-starter-card-title">{card.title}</span>
                <span className="chief-starter-card-sub">{card.sub}</span>
              </span>
            </button>
          )
        })}
      </div>
    </section>
  )
}
