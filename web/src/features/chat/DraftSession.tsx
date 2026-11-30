/**
 * Unsaved "new session" composer page (`#/chat/new~<agent>`).
 *
 * Clicking `+` opens this page instead of creating a row: nothing exists on the hub yet, the device is not asked to open an
 * engine session, and the left list stays untouched. The page can still choose the workspace (device-local), permission,
 * model/effort. The session is created only when the first message is sent — then we create it with those choices, deliver
 * the message, and the page hands the new session back to the chat page. While this page is shown, `+` does nothing
 * (the shared window bar focuses this draft instead of creating another; switching agents opens that agent's own draft).
 */
import { useMemo, useState } from 'react'
import { Folder, Send } from 'lucide-react'
import type { Agent, ProjectView } from '../../data/types'
import type { Effort } from '../../lib/agentAdapter'
import type { UserAttachment } from '../../lib/agentEvents'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { errText } from '../live/errors'
import { useAgentCatalog, wireCatalogAgentId } from '../../lib/api/catalog'
import { useAgentCommands } from '../../lib/api/commands'
import { Composer } from './Composer'
import { WorkspaceControl } from './WorkspaceControl'
import { derivePermissionTierFromModeId } from './modeControl'
import { defaultPrefs, type Draft } from './useChatRuns'
import { Dot, cx, platformIcon } from '../../ui'
import { isBot } from './botUi'
import './chat-draft.css'

/** What the user chose on the draft page; the chat page turns it into a real session in the background. */
export interface DraftStart { cwd?: string; projectId?: string; permissionMode: 'read' | 'write' | 'full'; model?: string; effort?: string; planMode?: boolean; modeId?: string }

export function DraftSession({
  agent,
  lockedProject,
  initialText,
  initialAttachments,
  initialCwd,
  initialPermissionMode,
  initialModel,
  initialEffort,
  initialPlanMode,
  initialModeId,
  onStart,
}: {
  agent: Agent
  /** When launched from a Project (`+` or Project Context Bar), lock device & root path to this project. */
  lockedProject?: ProjectView
  /** A first message whose session failed to open: handed back so it is not lost. */
  initialText?: string
  initialAttachments?: UserAttachment[]
  initialCwd?: string
  initialPermissionMode?: 'read' | 'write' | 'full'
  initialModel?: string
  initialEffort?: string
  initialPlanMode?: boolean
  initialModeId?: string
  /** Send pressed: the chat page enters the conversation at once, then creates the session and delivers the message. */
  onStart: (start: DraftStart, firstMessage: string, attachments?: UserAttachment[]) => void
}) {
  const t = useT()
  const { devices, toast, online } = useStore()
  const device = devices.find((d) => d.id === agent.deviceId)
  const deviceOnline = online && device?.state !== 'offline' && agent.state !== 'offline'
  const catalog = useAgentCatalog(deviceOnline && agent.deviceId ? agent.id : undefined, agent.deviceId ?? undefined)
  const [draft, setDraft] = useState<Draft>({ text: initialText ?? '', attachments: initialAttachments ?? [] })
  const [cwd, setCwd] = useState<string | undefined>(initialCwd ?? lockedProject?.rootPath)
  const [mode, setMode] = useState<'read' | 'write' | 'full'>(initialPermissionMode ?? lockedProject?.defaultPermission ?? agent.defaultPermission ?? 'full')
  const matchesProjectDefaultAgent = Boolean(
    lockedProject && (!lockedProject.defaultAgentId || wireCatalogAgentId(agent.id) === lockedProject.defaultAgentId),
  )
  const [model, setModel] = useState<string | undefined>(initialModel ?? (matchesProjectDefaultAgent ? lockedProject?.defaultModel ?? undefined : undefined))
  const [effort, setEffort] = useState<string | undefined>(initialEffort ?? (matchesProjectDefaultAgent ? lockedProject?.defaultEffort ?? undefined : undefined))
  const initialResolvedModeId = initialModeId ?? (matchesProjectDefaultAgent ? lockedProject?.defaultModeId ?? undefined : undefined)
  const [planMode, setPlanMode] = useState(initialPlanMode !== undefined ? initialPlanMode : initialResolvedModeId === 'plan')
  const [modeId, setModeId] = useState<string | undefined>(initialResolvedModeId)
  const cmdState = useAgentCommands(
    deviceOnline && agent.deviceId ? agent.id : undefined,
    agent.deviceId ?? undefined,
    cwd && !cwd.startsWith('~') ? cwd : undefined,
  )

  const cli = agent.kind === 'cli' || agent.kind === 'device-bot'
  const DevIcon = device ? platformIcon[device.platform] : undefined
  const presence = device?.state === 'offline' || agent.state === 'offline'
    ? 'offline'
    : device?.state === 'intermittent'
      ? 'intermittent'
      : 'online'
  const presenceLabel = t(`status.device.${presence}`)
  const draftDeviceTitle = [
    device?.name ?? agent.deviceName ?? '',
    presenceLabel,
    ...(isBot(agent) || agent.state === 'blocked' ? [t(`status.agent.${agent.state}`)] : []),
  ].filter(Boolean).join(' · ')
  const rawAgentModel = agent.model && !/^acp(?::|$)/i.test(agent.model) ? agent.model : undefined
  const liveModel = model ?? catalog.data?.model ?? catalog.data?.models[0]?.id ?? rawAgentModel
  const commands = cmdState.data?.commands ?? []
  const modes = cmdState.data?.modes ?? []
  const supportsPlan = Boolean(
    planMode
    || agent.planMode === true
    || commands.some((c) => c.name === 'plan' || c.modeAction === 'plan')
    || modes.some((m) => m.id === 'plan'),
  )
  const includeDocsSkills = agent.kind === 'super' || agent.kind === 'server-bot'
  const prefs = useMemo(() => ({ ...defaultPrefs(mode !== 'read'), permission: mode, plan: planMode, ...(model ? { model } : {}), ...(effort ? { effort: effort as Effort } : {}) }), [mode, planMode, model, effort])

  const togglePlan = (next: boolean) => {
    setPlanMode(next)
    if (next && modes.some((m) => m.id === 'plan')) setModeId('plan')
    else if (!next && modeId === 'plan') setModeId(undefined)
  }

  const executeDraftCommand = (command: string, args: string) => {
    const lower = command.toLowerCase()
    const matched = commands.find((c) => c.name.toLowerCase() === lower || c.aliases?.some((a) => a.toLowerCase() === lower))
    if (lower === 'plan' || matched?.modeAction === 'plan') {
      if (!deviceOnline) {
        toast(!online ? t('chat.netOffline', { name: agent.name }) : t('live.err.E_DEVICE_OFFLINE'), { tone: 'danger' })
        return
      }
      const argMode = args ? modes.find((m) => m.id.toLowerCase() === args.toLowerCase()) : undefined
      if (argMode) {
        setModeId(argMode.id)
        setPlanMode(argMode.id === 'plan')
      } else {
        togglePlan(!planMode)
      }
      return
    }
    toast(t('cx.cmd.needsSession', { command: '/' + command }), { tone: 'danger' })
  }

  const submit = (text: string, attachments: UserAttachment[]) => {
    const body = text.trim()
    if (!body && attachments.length === 0) return
    if (!agent.deviceId) { toast(t('live.chat.noDevice'), { tone: 'danger' }); return }
    // No waiting here: the chat page opens the conversation immediately, so there is no intermediate "opening" screen.
    onStart(
      {
        ...(cwd && !cwd.startsWith('~') ? { cwd } : {}),
        ...(lockedProject ? { projectId: lockedProject.id } : {}),
        permissionMode: mode,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(planMode ? { planMode: true } : {}),
        ...(modeId ? { modeId } : {}),
      },
      body,
      attachments.length ? attachments : undefined,
    )
  }

  const offlineReason = !online ? t('chat.netOffline', { name: agent.name }) : !deviceOnline ? t('live.chat.offline', { name: agent.name }) : undefined
  const notes = offlineReason ? [offlineReason] : []

  return (
    <section className="chat-draft" aria-label={t('chat.draft.label', { name: agent.name })}>
      <div className="chat-draft-body">
        <div className="chat-draft-hero">
          <span className={cx('chat-draft-icon')} aria-hidden><Send size={18} /></span>
          <h1>{t('chat.draft.title')}</h1>
          <p>{t('chat.draft.body', { name: agent.name })}</p>
          {lockedProject && (
            <span className="chat-draft-device" title={lockedProject.rootPath}>
              <Folder size={12} aria-hidden />
              <span className="chat-draft-device-name">{lockedProject.name}</span>
            </span>
          )}
          {(device || agent.deviceName) && <span className={cx('chat-draft-device', presence === 'offline' && 'is-offline')} title={draftDeviceTitle}>
            <Dot state={presence} />{DevIcon && <DevIcon size={12} aria-hidden />}<span className="chat-draft-device-name">{device?.name ?? agent.deviceName}</span><span className="chat-draft-device-state">· {presenceLabel}</span>
          </span>}
        </div>
        <Composer
          name={agent.name}
          agentLabel={agent.name}
          cli={cli}
          liveUpload
          draft={draft}
          onDraft={setDraft}
          prefs={prefs}
          onPrefs={() => undefined}
          busy={false}
          canSteer={false}
          disabled={!deviceOnline}
          notes={notes}
          onSend={submit}
          onStop={() => undefined}
          onCommand={() => undefined}
          catalog={catalog.data ? { ...catalog.data, model: liveModel ?? catalog.data.model, effort: effort ?? catalog.data.effort, loading: catalog.loading } : undefined}
          catalogNote={!deviceOnline ? t('pick.offline') : catalog.loading ? t('cx.model.loading') : catalog.error ? errText(t, catalog.error.code) : undefined}
          onConfigure={(patch) => {
            if (patch.model !== undefined) {
              setModel(patch.model)
              const target = catalog.data?.models.find((m) => m.id === patch.model)
              if (effort && (!target?.efforts?.length || !target.efforts.some((e) => e.id === effort))) {
                setEffort(undefined)
              }
            }
            if (patch.effort !== undefined) setEffort(patch.effort)
            if (patch.modeId !== undefined) {
              setModeId(patch.modeId)
              setPlanMode(patch.modeId === 'plan')
              setMode((prev) => derivePermissionTierFromModeId(patch.modeId, prev))
            }
          }}
          commands={commands}
          modes={modes}
          planMode={planMode}
          modeId={modeId}
          supportsPlan={supportsPlan}
          includeDocsSkills={includeDocsSkills}
          onTogglePlan={togglePlan}
          onExecuteCommand={executeDraftCommand}
          runtime={{
            model: liveModel ?? '',
            permission: '',
            hint: t('cx.model.current'),
          }}
          footerControls={agent.deviceId ? <WorkspaceControl deviceId={agent.deviceId} cwd={cwd} disabled={false} lockedProject={lockedProject ? { name: lockedProject.name, rootPath: lockedProject.rootPath, deviceId: lockedProject.deviceId } : undefined} onChange={setCwd} /> : undefined}
          attachDisabled={offlineReason}
          allowNew={false}
        />
        <p className="chat-draft-note" role="note">{t('chat.draft.notCreated')}</p>
      </div>
    </section>
  )
}
