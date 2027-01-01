/**
 * 「Bot / Agent」dialog, opened by the `+` next to 「Agents」 in the chat sidebar (contract bot-feature §6.1).
 *
 * Tab 1 创建 Bot — a Bot runs on the DS-Bot runtime (platform tools, permissions per device) and keeps ONE permanent
 * conversation. Model / reasoning effort are optional seats taken from the built-in Bot's device catalogue and default
 * to “inherit”. Submit = `POST /api/v1/bots`; the caller refreshes the live agents/sessions and we enter the returned
 * session. A failure is shown with its exact hub error code (§6.1).
 *
 * Tab 2 添加本机 Agent — scans local CLIs / ACP agents on THIS desktop machine and connects checked ones.
 *
 * Tab 3 添加远程 Agent — connects CLI / ACP agents on a remote SSH host via THIS computer's SSH stdio relay
 * (registered as its own device in AnywhereAI).
 *
 * Plus a direct quick-action in the top bar to open External Session Import (`ImportSessionModal`).
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Download } from 'lucide-react'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { effortsOf, useAgentCatalog } from '../../lib/api/catalog'
import { AutoGrowTextarea, BrandIcon, Button, Overlay, Pill, Segmented, SelectField, brandOfAgent, cx, isQuietCatAgent, resolveBotAvatar, saveBotAvatar, suggestBotAvatar, toneHex, type BotAvatarSpec } from '../../ui'
import { ChevronDown, Plug } from '../../ui/icons'
import type { PageProps } from '../../App'
import { useLiveAgents, useLiveDevices } from '../live/useLive'
import { errText } from '../live/errors'
import { CliCompatNoticeText, CliDiagnosticsToggle } from '../live/CliCompatBadges'
import { formatCliCompatTooltip, isProbeFailureStatus, probeStatusLabelKey } from '../live/cliCompatUi'
import { getMcpStore, useMcpServers } from '../mcp/mcpStore'
import { BotMcpBindingPicker } from '../../components/mcp/BotMcpBindingPicker'
import { createBotViaRegistry } from '../../lib/api/botExecutors'
import {
  buildEqualExecutorGroups,
  pickDefaultExecutorSelection,
  resolveCustomBotCreateStrategy,
  resolveExecutorSelection,
  type ExecutorSelection,
} from '../bots/botExecutorPickerModel'
import { BotExecutorLinePicker } from '../bots/BotExecutorLinePicker'
import { CompactBotAvatarField } from '../bots/CompactBotAvatarField'
import { setupValue, type ScanAgent, type SetupResult } from '../../lib/setup'
import {
  deviceSupportsCliScan,
  scanRemoteDeviceAgents,
  setRemoteDeviceEnabledAgents,
} from '../../lib/api/deviceAgents'
import { formatEffortLabel } from './botUi'
import { SshRelayForm } from './SshRelayForm'
import type { ImportSessionLaunchOpts } from './ImportSession'
import './chat-ext.css'

type Tab = 'create' | 'add' | 'remote'

export function BotCreate({ open, onClose, go, onCreated, onImportSessions }: {
  open: boolean
  onClose: () => void
  go: PageProps['go']
  /** Refresh the chat page's live agents/sessions after a create (awaited before navigating into the new session). */
  onCreated?: () => void | Promise<void>
  /** Open the external Agent session importer directly from this modal. */
  onImportSessions?: (opts?: ImportSessionLaunchOpts) => void
}) {
  const t = useT()
  const { toast } = useStore()
  const agents = useLiveAgents()
  const devices = useLiveDevices()
  const [tab, setTab] = useState<Tab>('create')
  const [name, setName] = useState('')
  const [role, setRole] = useState('')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const takenAvatars = useMemo(() => agents.data.filter((a) => isQuietCatAgent(a) && a.kind !== 'super').map((a) => resolveBotAvatar(a)), [agents.data])
  const [avatar, setAvatar] = useState<BotAvatarSpec>(() => suggestBotAvatar('', '', takenAvatars))
  const [avatarTouched, setAvatarTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [mcpOpen, setMcpOpen] = useState(false)
  const [selectedMcpIds, setSelectedMcpIds] = useState<string[]>([])
  const [execExpanded, setExecExpanded] = useState(false)
  const [execSelection, setExecSelection] = useState<ExecutorSelection>({ deviceId: '', agentKey: null })
  const [execTouched, setExecTouched] = useState(false)
  const { servers: mcpServers } = useMcpServers(open && tab === 'create')
  /** Tab 2 scans either THIS desktop (`__local__`) or any online `cli-agent-host` device (e.g. Linux server). */
  const [localDeviceId, setLocalDeviceId] = useState<string | undefined>(undefined)
  const [scanTargetKey, setScanTargetKey] = useState<string>(() => (typeof window !== 'undefined' && window.aaSetup ? '__local__' : ''))
  const [scan, setScan] = useState<ScanAgent[]>([])
  const [scanCliHome, setScanCliHome] = useState<string | undefined>(undefined)
  const [scanBusy, setScanBusy] = useState(false)
  const [scanError, setScanError] = useState('')
  const [chosen, setChosen] = useState<string[]>([])
  const [connecting, setConnecting] = useState(false)

  useEffect(() => {
    if (!open || !window.aaSetup) return
    let alive = true
    void window.aaSetup.status().then((r) => {
      if (alive && r.ok && r.value.deviceId) setLocalDeviceId(r.value.deviceId)
    }).catch(() => undefined)
    return () => { alive = false }
  }, [open])

  const scanTargets = useMemo(() => {
    const out: Array<{ key: string; kind: 'local' | 'remote'; deviceId?: string; label: string }> = []
    if (typeof window !== 'undefined' && window.aaSetup) {
      out.push({ key: '__local__', kind: 'local', ...(localDeviceId ? { deviceId: localDeviceId } : {}), label: t('settings.dev.thisDevice') })
    }
    for (const d of devices.raw) {
      if (!d.online || d.revoked) continue
      if (localDeviceId && d.id === localDeviceId) continue
      if (!deviceSupportsCliScan(d)) continue
      out.push({ key: `remote:${d.id}`, kind: 'remote', deviceId: d.id, label: d.name || d.id })
    }
    return out
  }, [devices.raw, localDeviceId, t])

  const activeScanTarget = useMemo(
    () => scanTargets.find((x) => x.key === scanTargetKey) ?? scanTargets[0],
    [scanTargets, scanTargetKey],
  )

  // Equal-footed paired devices & Agents for custom Bot execution.
  const executorModel = useMemo(
    () => buildEqualExecutorGroups({ devices: devices.raw, agents: agents.data }),
    [devices.raw, agents.data],
  )
  const effectiveSelection = useMemo<ExecutorSelection>(() => {
    if (execTouched && execSelection.deviceId && executorModel.devices.some((d) => d.deviceId === execSelection.deviceId)) {
      return execSelection
    }
    return pickDefaultExecutorSelection(executorModel)
  }, [execTouched, execSelection, executorModel])
  const selectedExec = useMemo(
    () => resolveExecutorSelection(executorModel, effectiveSelection),
    [executorModel, effectiveSelection],
  )
  const executorMissing = executorModel.devices.length > 0 && !selectedExec.isValidForCreate

  // Load live model catalog for whichever Device + Agent the user selected.
  const catalogDeviceId = selectedExec.agent && selectedExec.device?.online ? selectedExec.device.deviceId : null
  const catalogAgentId = selectedExec.agent?.uiAgentId ?? selectedExec.agent?.agentId
  const catalog = useAgentCatalog(open && catalogDeviceId && catalogAgentId ? catalogAgentId : undefined, open && catalogDeviceId ? catalogDeviceId : null)
  const models = catalog.data?.models ?? []
  const efforts = useMemo(() => effortsOf(catalog.data, model || undefined), [catalog.data, model])

  // Keep stale validation while the dialog is closed from being shown on the next open.
  useEffect(() => {
    if (open) {
      setError('')
      setAvatarTouched(false)
      setAvatar(suggestBotAvatar('', '', takenAvatars))
      setSelectedMcpIds([])
      setMcpOpen(false)
      setExecTouched(false)
      setExecExpanded(false)
      setModel('')
      setEffort('')
    }
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  // Auto-suggest an intuitive, non-repeating Quiet Cat pose while typing until the user explicitly picks one.
  useEffect(() => {
    if (!open || avatarTouched) return
    setAvatar(suggestBotAvatar(name, role, takenAvatars))
  }, [name, role, open, avatarTouched, takenAvatars])
  const runTargetScan = async (force = false) => {
    const target = activeScanTarget
    if (!target) return
    setScanBusy(true); setScanError(''); setScanCliHome(undefined)
    try {
      let rawList: ScanAgent[]
      if (target.kind === 'local') {
        if (!window.aaSetup) return
        const setupExt = window.aaSetup as typeof window.aaSetup & {
          scanAgents: (input?: { force?: boolean }) => Promise<SetupResult<ScanAgent[]>>
        }
        rawList = await setupValue(force ? setupExt.scanAgents({ force: true }) : window.aaSetup.scanAgents())
      } else {
        const res = await scanRemoteDeviceAgents(target.deviceId!, { force, includeMissing: true })
        rawList = res.agents ?? []
        if (res.cliHomeDir) setScanCliHome(res.cliHomeDir)
      }
      const list = rawList.filter((a) => a.installed || a.id === 'claude' || a.id === 'codex')
      setScan(list)
      setChosen(list.filter((a) => !a.selected && a.installed && a.readiness !== 'needs_login' && a.compatStatus !== 'too_old').map((a) => a.id))
    } catch (e) { setScanError(isApiError(e) ? e.code : 'E_SETUP_FAILED') } finally { setScanBusy(false) }
  }
  useEffect(() => { if (open && tab === 'add' && activeScanTarget) void runTargetScan(false) }, [open, tab, activeScanTarget?.key]) // eslint-disable-line react-hooks/exhaustive-deps
  const connectChosen = async () => {
    const target = activeScanTarget
    if (!target || connecting || chosen.length === 0) return
    setConnecting(true); setScanError('')
    try {
      const newlyAdded = [...chosen]
      let targetDeviceId = target.deviceId
      if (target.kind === 'local') {
        if (!window.aaSetup) return
        const keep = scan.filter((a) => a.selected).map((a) => a.id)
        await setupValue(window.aaSetup.enableAgents({ ids: [...keep, ...newlyAdded] }))
        const st = await window.aaSetup.status().catch(() => null)
        if (st?.ok && st.value.deviceId) targetDeviceId = st.value.deviceId
      } else {
        await setRemoteDeviceEnabledAgents(target.deviceId!, { add: newlyAdded })
      }
      toast(t('chat.bot.addAgent.connectedToast', { n: newlyAdded.length }))
      await runTargetScan(false)
      await Promise.all([devices.refresh().catch(() => undefined), agents.refresh().catch(() => undefined)])
      if (onImportSessions) {
        onClose()
        onImportSessions({
          ...(targetDeviceId ? { deviceId: targetDeviceId } : {}),
          ...(newlyAdded.length === 1 ? { agentId: newlyAdded[0] } : {}),
          afterAgentConnect: true,
        })
      }
    } catch (e) { setScanError(isApiError(e) ? e.code : 'E_SETUP_FAILED') } finally { setConnecting(false) }
  }

  const create = async (event: FormEvent) => {
    event.preventDefault()
    const value = name.trim()
    if (!value || busy || executorMissing) return
    setBusy(true); setError('')
    try {
      const strategy = resolveCustomBotCreateStrategy(selectedExec.agent, executorModel.defaultDshDeviceId)
      let createdBotId: string | null = null
      let createdSessionId: string | undefined

      if (strategy === 'registry' && selectedExec.agent) {
        const res = await createBotViaRegistry({
          name: value,
          ...(role.trim() ? { role: role.trim() } : {}),
          color: toneHex(avatar.tone),
          executionMode: selectedExec.agent.executionMode,
          executorKind: selectedExec.agent.executorKind,
          hostDeviceId: selectedExec.agent.deviceId,
          hostAgentId: selectedExec.agent.agentId,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        })
        createdBotId = res?.bot?.id ?? null
        createdSessionId = res?.sessionId ?? res?.bot?.primarySessionId ?? undefined
      } else {
        const body: Record<string, unknown> = { name: value, color: toneHex(avatar.tone) }
        if (role.trim()) body.role = role.trim()
        if (model) body.model = model
        if (effort) body.effort = effort
        const result = await hubClient.post<{ agent?: { id?: string }; session?: { id?: string } }>('/api/v1/bots', body, { timeoutMs: 60_000 })
        createdBotId = result?.agent?.id ?? null
        createdSessionId = result?.session?.id
      }

      saveBotAvatar({ id: createdBotId, name: value }, avatar)
      if (createdBotId && selectedMcpIds.length > 0) {
        let bindFailed = 0
        for (const sid of selectedMcpIds) {
          try {
            await getMcpStore().getState().upsertBinding(sid, createdBotId, { enabled: true })
          } catch {
            bindFailed++
          }
        }
        if (bindFailed > 0) {
          toast(t('mcp.botPicker.bindPartialFail', { n: bindFailed }), { tone: 'danger' })
        }
      }
      // The Bot exists from here on: a failed list refresh must not be reported as a failed create (the live hooks poll).
      try { await onCreated?.() } catch { /* keep going; the next list refresh catches up */ }
      toast(t('chat.bot.created'))
      setName(''); setRole(''); setModel(''); setEffort(''); setAvatarTouched(false); setSelectedMcpIds([]); setMcpOpen(false); setExecTouched(false); setExecExpanded(false)
      onClose()
      if (createdSessionId) go('chat', createdSessionId)
    } catch (e) {
      // §6.1: a failed create shows the concrete hub error code, next to the human-readable reason when we have one.
      const code = isApiError(e) ? e.code : 'E_NETWORK'
      setError(`${t('chat.bot.failed', { code })} · ${errText(t, code, isApiError(e) ? e.details : undefined, isApiError(e) ? e.message : undefined)}`)
    } finally { setBusy(false) }
  }

  // Online devices first: that is where a newly installed CLI will show up.

  return (
    <Overlay open={open} onClose={onClose} title={t('chat.bot.title')} wide>
      <div className="stack gap-4">
        <div className="chat-bot-bar">
          <Segmented value={tab} onChange={setTab} label={t('chat.bot.title')} options={[
            { value: 'create', label: t('chat.bot.tab.create') },
            { value: 'add', label: t('chat.bot.tab.add') },
            { value: 'remote', label: t('chat.bot.tab.remote') },
          ]} />
          {onImportSessions && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              icon={Download}
              onClick={() => { onClose(); onImportSessions() }}
            >
              {t('chat.import.open')}
            </Button>
          )}
        </div>
        {tab === 'create' ? (
          <form className="chat-bot-form" onSubmit={create}>
            <CompactBotAvatarField
              id="chat-bot-name"
              label={t('chat.bot.name')}
              name={name}
              onNameChange={setName}
              placeholder={t('chat.bot.namePh')}
              avatar={avatar}
              onAvatarChange={(next) => { setAvatar(next); setAvatarTouched(true) }}
              disabled={busy}
              autoFocus
              maxLength={80}
              inputTestId="chat-bot-name-input"
            />
            <div className="chat-bot-field">
              <label className="field-label" htmlFor="chat-bot-role">{t('chat.bot.role')}</label>
              <AutoGrowTextarea id="chat-bot-role" className="textarea" minRows={2} value={role} maxLength={200} disabled={busy}
                placeholder={t('chat.bot.rolePh')} onChange={(e) => setRole(e.target.value)} />
            </div>

            {executorModel.devices.length > 0 && (
              <BotExecutorLinePicker
                model={executorModel}
                selection={effectiveSelection}
                onChange={(next) => {
                  setExecSelection(next)
                  setExecTouched(true)
                  setModel('')
                  setEffort('')
                }}
                expanded={execExpanded || executorMissing}
                onToggleExpanded={() => setExecExpanded((v) => !v)}
                disabled={busy}
                onOpenDevices={() => { onClose(); go('settings', 'devices') }}
                testId="create-bot-executor-picker"
                expandedExtra={models.length > 0 && selectedExec.isValidForCreate ? (
                  <div className="chat-bot-row bot-line-model-row">
                    <div className="chat-bot-field">
                      <label className="field-label" htmlFor="chat-bot-model">{t('chat.bot.model')}</label>
                      <SelectField
                        id="chat-bot-model"
                        value={model}
                        disabled={busy}
                        ariaLabel={t('chat.bot.model')}
                        sheetTitle={t('chat.bot.model')}
                        options={[
                          { value: '', label: t('chat.bot.inherit') },
                          ...models.map((m) => ({ value: m.id, label: m.name ?? m.id })),
                        ]}
                        onChange={(v) => { setModel(v); setEffort('') }}
                      />
                    </div>
                    {efforts.length > 0 && (
                      <div className="chat-bot-field">
                        <label className="field-label" htmlFor="chat-bot-effort">{t('chat.bot.effort')}</label>
                        <SelectField
                          id="chat-bot-effort"
                          value={effort}
                          disabled={busy}
                          ariaLabel={t('chat.bot.effort')}
                          sheetTitle={t('chat.bot.effort')}
                          options={[
                            { value: '', label: t('chat.bot.inherit') },
                            ...efforts.map((x) => ({ value: x.id, label: formatEffortLabel(x, t) })),
                          ]}
                          onChange={setEffort}
                        />
                      </div>
                    )}
                  </div>
                ) : undefined}
              />
            )}
            {mcpServers.some((s) => s.enabled) && (
              <div className="settings-collapse">
                <button
                  type="button"
                  className="settings-collapse-head"
                  aria-expanded={mcpOpen}
                  onClick={() => setMcpOpen((v) => !v)}
                >
                  <Plug size={15} aria-hidden />
                  <span className="grow row gap-2">
                    <strong>{t('mcp.botPicker.title')}</strong>
                    {selectedMcpIds.length > 0 && (
                      <Pill tone="accent">{t('mcp.botPicker.selectedCount', { n: selectedMcpIds.length })}</Pill>
                    )}
                  </span>
                  <ChevronDown size={16} aria-hidden className={cx('settings-chev', mcpOpen && 'is-open')} />
                </button>
                {mcpOpen && (
                  <div className="settings-collapse-body">
                    <BotMcpBindingPicker
                      mode="draft"
                      selectedServerIds={selectedMcpIds}
                      disabled={busy}
                      onChange={setSelectedMcpIds}
                    />
                  </div>
                )}
              </div>
            )}
            {error && <p className="chat-bot-error" role="alert">{error}</p>}
            <div className="chat-bot-actions">
              <Button variant="ghost" type="button" onClick={onClose}>{t('common.cancel')}</Button>
              <Button
                variant="primary"
                type="submit"
                data-testid="create-bot-submit"
                disabled={!name.trim() || busy || executorMissing}
              >
                {busy ? t('chat.bot.creating') : t('chat.bot.create')}
              </Button>
            </div>
          </form>
        ) : tab === 'add' ? (
          <div className="chat-bot-form">
            <p className="chat-bot-hint">{t('chat.bot.addAgent.hint')}</p>
            {!activeScanTarget ? <p className="chat-bot-hint">{t('chat.bot.addAgent.unavailable')}</p> : (
              <>
                {scanTargets.length > 1 && (
                  <div className="chat-bot-field">
                    <label className="field-label" htmlFor="chat-bot-scan-target">{t('chat.bot.addAgent.targetDevice')}</label>
                    <SelectField
                      id="chat-bot-scan-target"
                      value={activeScanTarget.key}
                      disabled={scanBusy || connecting}
                      ariaLabel={t('chat.bot.addAgent.targetDevice')}
                      sheetTitle={t('chat.bot.addAgent.targetDevice')}
                      options={scanTargets.map((item) => ({ value: item.key, label: item.label }))}
                      onChange={(v) => setScanTargetKey(v)}
                    />
                  </div>
                )}
                <div className="chat-bot-actions" style={{ justifyContent: 'flex-start', marginTop: 0 }}>
                  <Button variant="secondary" size="sm" disabled={scanBusy || connecting} onClick={() => void runTargetScan(true)}>{scanBusy ? t('chat.bot.addAgent.scanning') : t('chat.bot.addAgent.rescan')}</Button>
                </div>
                {scanError && <p className="chat-bot-error" role="alert">{errText(t, scanError)}</p>}
                {!scanBusy && scan.length === 0 && (
                  <p className="chat-bot-hint">
                    {activeScanTarget.kind === 'remote' && scanCliHome
                      ? t('devicesModal.remoteEmptyHint', { home: scanCliHome })
                      : t('chat.bot.addAgent.nothing')}
                  </p>
                )}
                <ul className="chat-bot-agent-list">
                  {scan.map((a) => {
                    const connected = a.selected === true
                    const isTooOld = a.compatStatus === 'too_old'
                    const isOutdated = a.compatStatus === 'outdated'
                    const probeFailKey = isProbeFailureStatus(a.probeStatus) ? probeStatusLabelKey(a.probeStatus) : undefined
                    const canConnect = !connected && a.installed && (activeScanTarget.kind === 'remote' || a.readiness !== 'needs_login')
                    const status = !a.installed
                      ? (probeFailKey ? t(probeFailKey) : t('chat.bot.addAgent.absent'))
                      : a.readiness === 'needs_login'
                        ? t('chat.bot.addAgent.login')
                        : a.readiness === 'unavailable'
                          ? t('chat.bot.addAgent.agentUnavailable')
                          : connected
                            ? t('chat.bot.addAgent.connected')
                            : t('chat.bot.addAgent.notConnected')
                    return <li key={a.id} className="chat-bot-agent">
                      <input type="checkbox" checked={connected || chosen.includes(a.id)} disabled={connected || !canConnect || connecting}
                        onChange={(e) => setChosen((current) => e.target.checked ? [...current, a.id] : current.filter((x) => x !== a.id))}
                        aria-label={a.name} />
                      {(() => { const b = brandOfAgent({ id: a.id, name: a.name, kind: 'cli' }); return b ? <BrandIcon brand={b} size={18} /> : null })()}
                      <span className="grow stack" style={{ minWidth: 0 }}>
                        <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                          <span className="clamp-1">{a.name}{a.version ? <span className="muted"> · {a.version}</span> : null}</span>
                          {isTooOld && (
                            <span title={formatCliCompatTooltip(a.compatStatus, a.compatWarning, a.upgradeHint)}>
                              <Pill tone="danger">{t('live.cliCompat.tooOld')}</Pill>
                            </span>
                          )}
                          {isOutdated && (
                            <span title={formatCliCompatTooltip(a.compatStatus, a.compatWarning, a.upgradeHint)}>
                              <Pill tone="warn">{t('live.cliCompat.outdated')}</Pill>
                            </span>
                          )}
                          {a.diagnostics && a.diagnostics.length > 0 && (
                            <CliDiagnosticsToggle
                              diagnostics={a.diagnostics}
                              label={t('live.cliCompat.diagnosticsCount', { n: a.diagnostics.length })}
                            />
                          )}
                        </span>
                        <CliCompatNoticeText
                          compatStatus={a.compatStatus}
                          compatWarning={a.compatWarning}
                          upgradeHint={a.upgradeHint}
                          className="muted"
                          style={{ fontSize: 12 }}
                        />
                      </span>
                      <span className={connected ? 'chat-bot-kind' : 'muted'}>{status}</span>
                    </li>
                  })}
                </ul>
                <div className="chat-bot-actions">
                  <Button variant="ghost" style={{ marginRight: 'auto' }} onClick={() => { onClose(); go('settings', 'agents') }}>{t('chat.bot.addAgent.settings')}</Button>
                  <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
                  <Button variant="primary" disabled={connecting || chosen.length === 0} onClick={() => void connectChosen()}>{connecting ? t('chat.bot.addAgent.connecting') : t('chat.bot.addAgent.connect', { n: chosen.length })}</Button>
                </div>
              </>
            )}
          </div>
        ) : (
          <SshRelayForm
            active={open && tab === 'remote'}
            onCancel={onClose}
            onOpenDevices={() => { onClose(); go('settings', 'devices') }}
            onConnected={async (info) => {
              await Promise.all([devices.refresh(), agents.refresh()]).catch(() => undefined)
              try { await onCreated?.() } catch { /* live hooks catch up */ }
              onClose()
              if (onImportSessions && info && info.newlyAddedAgents.length > 0) {
                onImportSessions({
                  ...(info.deviceId ? { deviceId: info.deviceId } : {}),
                  ...(info.newlyAddedAgents.length === 1 ? { agentId: info.newlyAddedAgents[0] } : {}),
                  afterAgentConnect: true,
                })
              }
            }}
          />
        )}
      </div>
    </Overlay>
  )
}
