/**
 * Unsaved "new session" composer page (`#/chat/new~<agent>`).
 *
 * Clicking `+` opens this page instead of creating a row: nothing exists on the hub yet, the device is not asked to open an
 * engine session, and the left list stays untouched. The page can still choose the workspace (device-local), permission,
 * model/effort. The session is created only when the first message is sent — then we create it with those choices, deliver
 * the message, and the page hands the new session back to the chat page. While this page is shown, `+` does nothing
 * (the shared window bar focuses this draft instead of creating another; switching agents opens that agent's own draft).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Copy, Folder, KeyRound, RefreshCw, Send, Terminal } from 'lucide-react'
import type { Agent, ProjectView } from '../../data/types'
import type { Effort } from '../../lib/agentAdapter'
import type { UserAttachment } from '../../lib/agentEvents'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { errText } from '../live/errors'
import { patchAgentPreferences, recheckAgentAuth, type AgentPreferencePatch } from '../live/useLive'
import { useAgentCatalog, wireCatalogAgentId } from '../../lib/api/catalog'
import { useAgentCommands } from '../../lib/api/commands'
import type { AgentModeDecl } from '../../lib/api/protocol'
import { permissionCatalogFor } from '../../../../packages/protocol/src/permission-modes.ts'
import { AgentLoginModal } from './AgentLoginModal'
import { Composer } from './Composer'
import { findMatchingSlashCommand } from './slashCommands'
import { WorkspaceControl } from './WorkspaceControl'
import { deriveDraftPermissionTier, resolveInitialDraftConfig } from './agentConfig'
import { permissionEngineOf, permissionLabel, permissionView } from './permissionLabel'
import { buildLoginTerminalCommand } from './terminalHandoff'
import { defaultPrefs, type Draft } from './useChatRuns'
import { Button, Dot, cx, platformIcon } from '../../ui'
import { isBot } from './botUi'
import './chat-draft.css'
import './chat-ext.css'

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
  onAgentsChanged,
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
  /** Optional callback invoked when an agent's login state recovers after recheck / terminal sign-in. */
  onAgentsChanged?: () => void
}) {
  const t = useT()
  const liveOn = useLiveMode()
  const { devices, toast, online } = useStore()
  const device = devices.find((d) => d.id === agent.deviceId)
  const deviceOnline = online && device?.state !== 'offline' && agent.state !== 'offline'
  const catalog = useAgentCatalog(deviceOnline && agent.deviceId ? agent.id : undefined, agent.deviceId ?? undefined)
  const engine = useMemo(() => permissionEngineOf(agent), [agent])
  const matchesProjectDefaultAgent = Boolean(
    lockedProject && (!lockedProject.defaultAgentId || wireCatalogAgentId(agent.id) === lockedProject.defaultAgentId),
  )
  const initialResolved = useMemo(
    () =>
      resolveInitialDraftConfig({
        agent,
        lockedProject,
        retry: {
          permissionMode: initialPermissionMode,
          modeId: initialModeId,
          planMode: initialPlanMode,
          model: initialModel,
          effort: initialEffort,
        },
      }),
    [agent, lockedProject, initialPermissionMode, initialModeId, initialPlanMode, initialModel, initialEffort],
  )
  const [draft, setDraft] = useState<Draft>({ text: initialText ?? '', attachments: initialAttachments ?? [] })
  const [cwd, setCwd] = useState<string | undefined>(initialCwd ?? lockedProject?.rootPath)
  const [mode, setMode] = useState<'read' | 'write' | 'full'>(initialResolved.permissionMode)
  const [model, setModel] = useState<string | undefined>(initialResolved.model)
  const [effort, setEffort] = useState<string | undefined>(initialResolved.effort)
  const [planMode, setPlanMode] = useState(initialResolved.planMode)
  const [modeId, setModeId] = useState<string | undefined>(initialResolved.modeId)
  const dirtyRef = useRef<{ permission: boolean; model: boolean; effort: boolean }>({
    permission: initialPermissionMode !== undefined || initialModeId !== undefined || initialPlanMode !== undefined,
    model: initialModel !== undefined,
    effort: initialEffort !== undefined,
  })
  // If agent preferences arrive asynchronously (e.g. cold deep-link reload to `#/chat/new~...`),
  // sync untouched fields cleanly without overriding anything the user already picked in this draft.
  useEffect(() => {
    if (!dirtyRef.current.permission) {
      setMode(initialResolved.permissionMode)
      setModeId(initialResolved.modeId)
      setPlanMode(initialResolved.planMode)
    }
    if (!dirtyRef.current.model) setModel(initialResolved.model)
    if (!dirtyRef.current.effort) setEffort(initialResolved.effort)
  }, [
    initialResolved.permissionMode,
    initialResolved.modeId,
    initialResolved.planMode,
    initialResolved.model,
    initialResolved.effort,
  ])
  const persistPref = (patch: AgentPreferencePatch) => {
    if (!liveOn || !agent.deviceId) return
    const filtered: AgentPreferencePatch = {}
    if (patch.permissionMode !== undefined && !lockedProject) filtered.permissionMode = patch.permissionMode
    if (patch.modeId !== undefined && !lockedProject) filtered.modeId = patch.modeId
    if (patch.model !== undefined && !(matchesProjectDefaultAgent && lockedProject?.defaultModel)) filtered.model = patch.model
    if (patch.effort !== undefined && !(matchesProjectDefaultAgent && lockedProject?.defaultEffort)) filtered.effort = patch.effort
    if (Object.keys(filtered).length === 0) return
    void patchAgentPreferences(agent.id, agent.deviceId, filtered).catch(() => { /* best-effort: POST /sessions also persists on send */ })
  }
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
  const modes = useMemo<AgentModeDecl[]>(() => {
    const live = cmdState.data?.modes
    if (live && live.length > 0) return live
    if (!cli) return []
    const staticCat = permissionCatalogFor(engine)
    return staticCat
      ? staticCat.modes.map((m) => ({
          id: m.id,
          label: m.label,
          ...(m.description ? { description: m.description } : {}),
        }))
      : []
  }, [cmdState.data?.modes, cli, engine])
  const supportsPlan = Boolean(
    planMode
    || agent.planMode === true
    || commands.some((c) => c.name === 'plan' || c.modeAction === 'plan')
    || modes.some((m) => m.id === 'plan'),
  )
  const includeDocsSkills = agent.kind === 'super' || agent.kind === 'server-bot'
  const prefs = useMemo(() => ({ ...defaultPrefs(mode !== 'read'), permission: mode, plan: planMode, ...(model ? { model } : {}), ...(effort ? { effort: effort as Effort } : {}) }), [mode, planMode, model, effort])

  const applyDraftMode = (nextModeId: string | undefined, nextPlan: boolean) => {
    dirtyRef.current.permission = true
    const nextTier = nextModeId ? deriveDraftPermissionTier(engine, nextModeId, mode) : mode
    setMode(nextTier)
    setModeId(nextModeId)
    setPlanMode(nextPlan)
    persistPref({ permissionMode: nextTier, modeId: nextModeId ?? null })
  }

  const togglePlan = (next: boolean) => {
    const nextModeId = next
      ? (modes.some((m) => m.id === 'plan') ? 'plan' : modeId)
      : (modeId === 'plan' ? undefined : modeId)
    applyDraftMode(nextModeId, next)
  }

  const executeDraftCommand = (command: string, args: string) => {
    const lower = command.replace(/^\/+/, '').trim().toLowerCase()
    const matched = findMatchingSlashCommand(commands, lower)
    const matchedLower = matched?.name.replace(/^\/+/, '').trim().toLowerCase()
    if (lower === 'plan' || matchedLower === 'plan' || matched?.modeAction === 'plan') {
      if (!deviceOnline) {
        toast(!online ? t('chat.netOffline', { name: agent.name }) : t('live.err.E_DEVICE_OFFLINE'), { tone: 'danger' })
        return
      }
      const argMode = args ? modes.find((m) => m.id.toLowerCase() === args.toLowerCase()) : undefined
      if (argMode) {
        applyDraftMode(argMode.id, argMode.id === 'plan')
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
    if (liveOn && !agent.deviceId) { toast(t('live.chat.noDevice'), { tone: 'danger' }); return }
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
  const loginNeeded = deviceOnline && (agent.needsLogin === true || agent.state === 'blocked')
  const [loginModalOpen, setLoginModalOpen] = useState(false)
  const [rechecking, setRechecking] = useState(false)
  const prevLoginNeededRef = useRef(loginNeeded)
  const loginSpec = useMemo(
    () => buildLoginTerminalCommand(agent.id, agent.runtime, agent.loginHint),
    [agent.id, agent.runtime, agent.loginHint],
  )
  const deviceLabel = device?.name ?? agent.deviceName ?? agent.deviceId ?? ''

  // As soon as background polling / SSE or manual recheck clears `needs_login`, reload models & commands automatically.
  useEffect(() => {
    const wasNeeded = prevLoginNeededRef.current
    prevLoginNeededRef.current = loginNeeded
    if (wasNeeded && !loginNeeded && deviceOnline) {
      void catalog.refresh()
      void cmdState.refresh()
    }
  }, [loginNeeded, deviceOnline, catalog, cmdState])

  const handleRecheck = useCallback(async () => {
    if (!liveOn || !agent.deviceId || rechecking) return
    setRechecking(true)
    try {
      const res = await recheckAgentAuth(agent.id, agent.deviceId)
      if (res.agent?.state === 'ready') {
        onAgentsChanged?.()
        await Promise.all([catalog.refresh(), cmdState.refresh()]).catch(() => undefined)
        toast(t('cx.login.ready', { name: agent.name }), { tone: 'ok' })
      } else {
        toast(t('cx.login.stillNeeded', { name: agent.name }))
      }
    } catch (err) {
      toast(isApiError(err) ? errText(t, err.code, undefined, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setRechecking(false)
    }
  }, [agent.deviceId, agent.id, agent.name, catalog, cmdState, liveOn, onAgentsChanged, rechecking, t, toast])

  const copyLoginCommand = useCallback(() => {
    const text = loginSpec.command ?? agent.loginHint
    if (!text) return
    void navigator.clipboard?.writeText(text).then(() => {
      toast(t('cx.login.copied'), { tone: 'ok' })
    }).catch(() => undefined)
  }, [agent.loginHint, loginSpec.command, t, toast])

  const notes = [
    ...(offlineReason ? [offlineReason] : []),
  ]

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
        {loginNeeded && (
          <div className="agent-login-banner" role="status" data-testid="draft-login-banner">
            <div className="agent-login-banner-head">
              <KeyRound size={15} aria-hidden />
              <strong>{t('cx.login.title', { name: agent.name })}</strong>
            </div>
            <p className="agent-login-banner-desc">
              {deviceLabel ? t('cx.login.where', { device: deviceLabel }) : t('cx.login.whereGeneric')}
            </p>
            {(loginSpec.command || agent.loginHint) && (
              <div className="agent-login-cmd-inline">
                <span className="agent-login-cmd-label">{t('cx.login.cmdLabel')}</span>
                <code className="agent-login-cmd">{loginSpec.command ?? agent.loginHint}</code>
                {loginSpec.mode === 'slash_login' && loginSpec.followUp && (
                  <span className="agent-login-cmd-followup">→ <code>{loginSpec.followUp}</code></span>
                )}
              </div>
            )}
            <div className="row gap-2 wrap">
              {agent.deviceId && (
                <Button type="button" size="sm" variant="primary" icon={Terminal} onClick={() => setLoginModalOpen(true)}>
                  {t('cx.login.openTerminal')}
                </Button>
              )}
              {agent.deviceId && (
                <Button type="button" size="sm" variant="secondary" icon={RefreshCw} disabled={rechecking} onClick={() => void handleRecheck()}>
                  {rechecking ? t('cx.login.rechecking') : t('cx.login.recheck')}
                </Button>
              )}
              {(loginSpec.command || agent.loginHint) && (
                <Button type="button" size="sm" variant="ghost" icon={Copy} onClick={copyLoginCommand}>
                  {t('cx.login.copyCommand')}
                </Button>
              )}
            </div>
          </div>
        )}
        <Composer
          name={agent.name}
          agentLabel={agent.name}
          cli={cli}
          liveUpload={liveOn}
          draft={draft}
          onDraft={setDraft}
          prefs={prefs}
          onPrefs={() => undefined}
          busy={false}
          canSteer={false}
          disabled={!deviceOnline}
          disabledReason={offlineReason}
          notes={notes}
          onSend={submit}
          onStop={() => undefined}
          onCommand={() => undefined}
          catalog={catalog.data ? { ...catalog.data, model: liveModel ?? catalog.data.model, effort: effort ?? catalog.data.effort, loading: catalog.loading } : undefined}
          catalogNote={!deviceOnline ? t('pick.offline') : loginNeeded && !catalog.data?.models.length ? t('cx.model.needsLogin') : catalog.loading ? t('cx.model.loading') : catalog.error ? errText(t, catalog.error.code) : undefined}
          onConfigure={(patch) => {
            const toPersist: AgentPreferencePatch = {}
            if (patch.model !== undefined) {
              dirtyRef.current.model = true
              setModel(patch.model)
              toPersist.model = patch.model
              const target = catalog.data?.models.find((m) => m.id === patch.model)
              if (effort && (!target?.efforts?.length || !target.efforts.some((e) => e.id === effort))) {
                dirtyRef.current.effort = true
                setEffort(undefined)
                toPersist.effort = null
              }
            }
            if (patch.effort !== undefined) {
              dirtyRef.current.effort = true
              setEffort(patch.effort)
              toPersist.effort = patch.effort
            }
            if (patch.modeId !== undefined) {
              dirtyRef.current.permission = true
              const nextTier = deriveDraftPermissionTier(engine, patch.modeId, mode)
              setModeId(patch.modeId)
              setPlanMode(patch.modeId === 'plan')
              setMode(nextTier)
              toPersist.permissionMode = nextTier
              toPersist.modeId = patch.modeId
            }
            persistPref(toPersist)
          }}
          commands={commands}
          modes={modes}
          planMode={planMode}
          modeId={modeId}
          permissionTier={mode}
          permissionEngine={engine}
          supportsPlan={supportsPlan}
          includeDocsSkills={includeDocsSkills}
          onTogglePlan={togglePlan}
          onExecuteCommand={executeDraftCommand}
          runtime={{
            model: liveModel ?? '',
            permission: cli ? permissionLabel(permissionView({ engine, tier: mode, modeId, planMode }), t) : '',
            hint: t('cx.model.current'),
          }}
          footerControls={liveOn && agent.deviceId ? <WorkspaceControl deviceId={agent.deviceId} cwd={cwd} disabled={false} lockedProject={lockedProject ? { name: lockedProject.name, rootPath: lockedProject.rootPath, deviceId: lockedProject.deviceId } : undefined} onChange={setCwd} /> : undefined}
          attachDisabled={offlineReason}
          allowNew={false}
        />
        <p className="chat-draft-note" role="note">{t('chat.draft.notCreated')}</p>
      </div>
      <AgentLoginModal
        open={loginModalOpen}
        agent={agent}
        deviceOnline={deviceOnline}
        onClose={() => setLoginModalOpen(false)}
        onAuthenticated={async () => {
          onAgentsChanged?.()
          await Promise.all([catalog.refresh(), cmdState.refresh()]).catch(() => undefined)
        }}
      />
    </section>
  )
}
