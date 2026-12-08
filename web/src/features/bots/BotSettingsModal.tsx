/**
 * Unified Bot Management Modal (UX Batch 1).
 *
 * Replaces fragmented/missing Bot controls with one cohesive editor accessible from Desktop/Web right-click,
 * Mobile long-press/profile sheets, BotInfoTab, and Settings > Agents:
 *   1. 基本信息 (General): rename, Quiet Cat avatar/color, role/duty, custom instructions, reportsTo, active/disabled.
 *   2. 模型与思考强度 (Model): live catalog model & reasoning effort persisted via `PATCH /api/v1/bots/:id`.
 *   3. 运行方式与执行器 (Executor): Server vs Local + DSH / Claude Code / Codex + device rebind + parity gate.
 *   4. MCP 工具 (MCP): per-Bot MCP server/tool bindings (`BotMcpBindingPicker`).
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { Cloud, Cpu, ExternalLink, Laptop, Plug, RefreshCw, Sliders, UserCog } from 'lucide-react'
import type { Agent } from '../../data/types'
import {
  AutoGrowTextarea,
  BotAvatarPicker,
  BotCatIcon,
  BrandIcon,
  Button,
  Overlay,
  Pill,
  Segmented,
  SelectField,
  Switch,
  isImeEvent,
  resolveBotAvatar,
  saveBotAvatar,
  toneHex,
  type BotAvatarSpec,
} from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { effortsOf, invalidateAgentCatalog, useAgentCatalog } from '../../lib/api/catalog'
import { errText } from '../live/errors'
import { cleanBotDutyText, formatEffortLabel, isBot, isBuiltinWorkerBot, isProjectBotAgent } from '../chat/botUi'
import { BotMcpBindingPicker } from '../../components/mcp/BotMcpBindingPicker'
import {
  botRegistryIdOf,
  executorEngineDisplayName,
  getBotRegistryDetail,
  updateBotRegistry,
  type BotRegistryRecordView,
} from '../../lib/api/botExecutors'
import { BotExecutorPanel } from './BotExecutorModal'
import './bot-executors.css'

export type BotSettingsTab = 'general' | 'model' | 'executor' | 'mcp'

const DEMO_MODELS = [
  { id: 'deepseek-chat', name: 'DeepSeek Chat', efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] },
  { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', efforts: [{ id: 'medium' }, { id: 'high' }, { id: 'max' }] },
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] },
  { id: 'gpt-5.4', name: 'GPT-5.4', efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] },
]

export function BotSettingsModal({
  open,
  agent,
  initialTab = 'general',
  live,
  allAgents = [],
  project,
  onOpenProjectSettings,
  onOpenMcpSettings,
  onUpdated,
  onClose,
}: {
  open: boolean
  agent: Agent | null
  initialTab?: BotSettingsTab
  live: boolean
  allAgents?: readonly Agent[]
  project?: { id: string; name: string } | null
  onOpenProjectSettings?: (projectId: string) => void
  onOpenMcpSettings?: () => void
  onUpdated?: (bot?: BotRegistryRecordView) => void | Promise<void>
  onClose: () => void
}) {
  const t = useT()
  const { toast, updateDemoAgent } = useStore()

  const botId = useMemo(() => (agent ? botRegistryIdOf(agent) : null), [agent])
  const isChief = agent?.kind === 'super' || botId === 'chief'
  const isWorker = agent ? isBuiltinWorkerBot(agent) : false
  const isProjectKeeper = Boolean(project?.id || agent?.projectId || (agent && isProjectBotAgent(agent)))
  const mcpEligible = live && Boolean(botId) && !isWorker

  const [tab, setTab] = useState<BotSettingsTab>(initialTab)
  const [record, setRecord] = useState<BotRegistryRecordView | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')

  // General form state
  const [name, setName] = useState('')
  const [role, setRole] = useState('')
  const [instructions, setInstructions] = useState('')
  const [reportsTo, setReportsTo] = useState('chief')
  const [status, setStatus] = useState<'active' | 'disabled'>('active')
  const [avatar, setAvatar] = useState<BotAvatarSpec>({ pose: 'scholar', tone: 'slate' })
  const [savingGeneral, setSavingGeneral] = useState(false)

  // Model & effort form state
  const [modelDraft, setModelDraft] = useState('')
  const [effortDraft, setEffortDraft] = useState('')
  const [savingModel, setSavingModel] = useState(false)

  const syncFromAgent = useCallback((a: Agent, rec?: BotRegistryRecordView | null) => {
    setName(rec?.name ?? a.name ?? '')
    setRole(rec?.role ?? cleanBotDutyText(a.role, a) ?? '')
    setInstructions(rec?.instructions ?? a.instructions ?? '')
    setReportsTo(rec?.reportsTo ?? 'chief')
    setStatus(rec?.status === 'disabled' || a.botStatus === 'disabled' ? 'disabled' : 'active')
    setAvatar(resolveBotAvatar({ ...a, color: rec?.color ?? a.color }))
    setModelDraft(rec?.model ?? a.preferences?.model ?? '')
    setEffortDraft(rec?.effort ?? a.preferences?.effort ?? '')
  }, [])

  const loadDetail = useCallback(async () => {
    if (!agent || !botId) return
    syncFromAgent(agent, null)
    if (!live) return
    setLoading(true)
    setLoadError('')
    try {
      const res = await getBotRegistryDetail(botId)
      setRecord(res.bot)
      syncFromAgent(agent, res.bot)
    } catch (err) {
      setLoadError(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'))
    } finally {
      setLoading(false)
    }
  }, [agent, botId, live, syncFromAgent, t])

  useEffect(() => {
    if (!open || !agent) return
    const allowed: BotSettingsTab[] = live
      ? ['general', 'model', 'executor', ...(mcpEligible ? (['mcp'] as const) : [])]
      : ['general', 'model']
    setTab(allowed.includes(initialTab) ? initialTab : 'general')
    setRecord(null)
    setLoadError('')
    void loadDetail()
  }, [open, agent?.id, initialTab, live, mcpEligible]) // eslint-disable-line react-hooks/exhaustive-deps

  // Target agent/device for model catalog lookup (tracks rebound executor & host device!)
  const catalogDeviceId = record?.hostDeviceId ?? agent?.hostDeviceId ?? agent?.deviceId ?? null
  const catalogAgentId = record?.hostAgentId ?? agent?.hostAgentId ?? botId ?? undefined
  const catalog = useAgentCatalog(
    open && live && tab === 'model' ? catalogAgentId : undefined,
    open && live && tab === 'model' ? catalogDeviceId : null,
  )

  const models = useMemo(() => {
    if (!live) return DEMO_MODELS
    return catalog.data?.models ?? []
  }, [live, catalog.data])

  const effectiveModelForEfforts = modelDraft || catalog.data?.model || agent?.model || ''
  const efforts = useMemo(() => {
    if (!live) {
      const m = DEMO_MODELS.find((x) => x.id === effectiveModelForEfforts) ?? DEMO_MODELS[0]
      return m?.efforts ?? []
    }
    return effortsOf(catalog.data, effectiveModelForEfforts || undefined)
  }, [live, catalog.data, effectiveModelForEfforts])

  const supervisorCandidates = useMemo(() => {
    if (isChief) return []
    const seen = new Set<string>(['chief'])
    const list: Array<{ id: string; label: string }> = [
      { id: 'chief', label: allAgents.find((a) => a.kind === 'super')?.name || 'Anywhere' },
    ]
    for (const a of allAgents) {
      if (!isBot(a) || a.kind === 'super' || isBuiltinWorkerBot(a)) continue
      const id = botRegistryIdOf(a)
      if (!id || id === botId || seen.has(id)) continue
      seen.add(id)
      list.push({ id, label: a.name })
    }
    return list
  }, [allAgents, botId, isChief])

  const tabOptions = useMemo(() => {
    const opts: Array<{ value: BotSettingsTab; label: string }> = [
      { value: 'general', label: t('botSettings.tab.general') },
      { value: 'model', label: t('botSettings.tab.model') },
    ]
    if (live) {
      opts.push({ value: 'executor', label: t('botSettings.tab.executor') })
      if (mcpEligible) opts.push({ value: 'mcp', label: t('botSettings.tab.mcp') })
    }
    return opts
  }, [live, mcpEligible, t])

  const handleSaveGeneral = async (e?: FormEvent) => {
    e?.preventDefault()
    if (!agent || !botId || savingGeneral) return
    const cleanName = name.trim()
    if (!cleanName) return
    setSavingGeneral(true)
    try {
      const nextColor = !isChief ? toneHex(avatar.tone) : undefined
      if (live) {
        const patch = {
          name: cleanName,
          role: role.trim() || null,
          instructions: instructions.trim() || null,
          ...(!isChief && nextColor ? { color: nextColor } : {}),
          ...(!isChief && reportsTo ? { reportsTo } : {}),
          ...(!isChief && !isProjectKeeper ? { status } : {}),
        }
        const res = await updateBotRegistry(botId, patch)
        setRecord(res.bot)
        if (!isChief) {
          saveBotAvatar({ id: agent.id, botId, name: cleanName }, avatar)
        }
        await onUpdated?.(res.bot)
      } else {
        updateDemoAgent(agent.id, {
          name: cleanName,
          role: role.trim(),
          instructions: instructions.trim(),
          ...(!isChief && nextColor ? { color: nextColor } : {}),
          ...(!isChief && !isProjectKeeper ? { botStatus: status, state: status === 'disabled' ? 'offline' : 'idle' } : {}),
        })
        if (!isChief) {
          saveBotAvatar({ id: agent.id, botId, name: cleanName }, avatar)
        }
        await onUpdated?.()
      }
      toast(t('botSettings.saved'), { tone: 'ok' })
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setSavingGeneral(false)
    }
  }

  const handleSaveModel = async (e?: FormEvent) => {
    e?.preventDefault()
    if (!agent || !botId || savingModel) return
    setSavingModel(true)
    try {
      const cleanModel = modelDraft.trim() || null
      const cleanEffort = effortDraft.trim() || null
      if (live) {
        const res = await updateBotRegistry(botId, {
          model: cleanModel,
          effort: cleanEffort,
        })
        setRecord(res.bot)
        if (catalogAgentId) invalidateAgentCatalog(catalogAgentId, catalogDeviceId)
        invalidateAgentCatalog(botId, catalogDeviceId)
        await onUpdated?.(res.bot)
      } else {
        updateDemoAgent(agent.id, {
          model: cleanModel ?? DEMO_MODELS[0].id,
        })
        await onUpdated?.()
      }
      toast(t('botSettings.modelSaved'), { tone: 'ok' })
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setSavingModel(false)
    }
  }

  if (!agent) return null

  const currentExecMode = record?.executionMode ?? agent.executionMode ?? 'server'
  const currentExecEngine = record?.executorEngine ?? agent.executorEngine
  const currentExecKind = record?.executorKind ?? agent.executorKind ?? 'dsh-builtin'
  const currentStatus = record?.status ?? agent.botStatus ?? 'active'
  const projectId = project?.id ?? record?.projectId ?? agent.projectId ?? null

  return (
    <Overlay
      open={open}
      onClose={onClose}
      title={t('botSettings.title', { name: name || agent.name })}
      wide
    >
      <div className="bot-settings-modal" data-testid="bot-settings-modal">
        {/* Live status summary header */}
        <div className="bot-settings-head">
          <span className="bot-settings-avatar">
            {isChief
              ? <BrandIcon brand="anywhere" variant="mono" size={24} />
              : <BotCatIcon pose={avatar.pose} tone={avatar.tone} size={24} />}
          </span>
          <div className="bot-settings-head-meta">
            <div className="row gap-2 wrap">
              <strong className="bot-settings-name">{name || agent.name}</strong>
              {isChief && <Pill tone="accent">{t('botSettings.badge.chief')}</Pill>}
              {isProjectKeeper && <Pill tone="info">{t('botSettings.badge.keeper')}</Pill>}
              {currentStatus === 'disabled' && <Pill tone="warn">{t('botSettings.badge.disabled')}</Pill>}
            </div>
            <div className="bot-settings-sub row gap-2 wrap">
              <span className="row gap-1">
                {currentExecMode === 'server' ? <Cloud size={12} aria-hidden /> : <Laptop size={12} aria-hidden />}
                {currentExecMode === 'server' ? t('settings.botExec.mode.serverShort') : t('settings.botExec.mode.localShort')}
              </span>
              <span>·</span>
              <span>{executorEngineDisplayName(currentExecEngine, currentExecKind)}</span>
              {agent.deviceName && (
                <>
                  <span>·</span>
                  <span>{agent.deviceName}</span>
                </>
              )}
            </div>
          </div>
          {projectId && onOpenProjectSettings && (
            <Button
              size="sm"
              variant="ghost"
              icon={ExternalLink}
              onClick={() => {
                onClose()
                onOpenProjectSettings(projectId)
              }}
            >
              {t('settings.agents.openProjectSettings')}
            </Button>
          )}
        </div>

        <Segmented<BotSettingsTab>
          value={tab}
          onChange={setTab}
          options={tabOptions}
          label={t('botSettings.tabsAria')}
        />

        {loadError && (
          <div className="bot-exec-reject-box" role="alert">
            {loadError}
          </div>
        )}

        {/* TAB 1: General info (name, avatar, role, instructions, reportsTo, status) */}
        {tab === 'general' && (
          <form className="bot-settings-form" onSubmit={handleSaveGeneral} data-testid="bot-settings-general">
            <label className="bot-settings-field">
              <span className="bot-settings-label">{t('botSettings.field.name')}</span>
              <input
                type="text"
                className="input"
                value={name}
                maxLength={120}
                required
                data-testid="bot-settings-name-input"
                placeholder={t('botSettings.field.namePh')}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => { if (isImeEvent(e)) e.stopPropagation() }}
              />
            </label>

            {!isChief && (
              <div className="bot-settings-field">
                <span className="bot-settings-label">{t('botSettings.field.avatar')}</span>
                <BotAvatarPicker value={avatar} onChange={setAvatar} />
              </div>
            )}

            <label className="bot-settings-field">
              <span className="bot-settings-label">{t('botSettings.field.role')}</span>
              <input
                type="text"
                className="input"
                value={role}
                maxLength={300}
                data-testid="bot-settings-role-input"
                placeholder={t('botSettings.field.rolePh')}
                onChange={(e) => setRole(e.target.value)}
                onKeyDown={(e) => { if (isImeEvent(e)) e.stopPropagation() }}
              />
            </label>

            <label className="bot-settings-field">
              <span className="bot-settings-label">{t('botSettings.field.instructions')}</span>
              <AutoGrowTextarea
                className="input bot-settings-textarea"
                value={instructions}
                minRows={3}
                maxLength={20_000}
                data-testid="bot-settings-instructions-input"
                placeholder={t('botSettings.field.instructionsPh')}
                onChange={(e) => setInstructions(e.target.value)}
                onKeyDown={(e) => { if (isImeEvent(e)) e.stopPropagation() }}
              />
              <span className="settings-hint">{t('botSettings.field.instructionsHint')}</span>
            </label>

            {!isChief && live && supervisorCandidates.length > 1 && (
              <label className="bot-settings-field">
                <span className="bot-settings-label">{t('botSettings.field.reportsTo')}</span>
                <SelectField
                  value={reportsTo}
                  onChange={setReportsTo}
                  options={supervisorCandidates.map((s) => ({ value: s.id, label: s.label }))}
                  ariaLabel={t('botSettings.field.reportsTo')}
                />
              </label>
            )}

            <div className="bot-settings-status-row">
              <div>
                <div className="bot-settings-label">{t('botSettings.field.status')}</div>
                <div className="settings-hint">
                  {isChief
                    ? t('botSettings.status.chiefNote')
                    : isProjectKeeper
                      ? t('botSettings.status.keeperNote')
                      : status === 'disabled'
                        ? t('botSettings.status.disabledHint')
                        : t('botSettings.status.activeHint')}
                </div>
              </div>
              {!isChief && !isProjectKeeper && (
                <Switch
                  checked={status === 'active'}
                  onChange={(on) => setStatus(on ? 'active' : 'disabled')}
                  label={t('botSettings.field.status')}
                />
              )}
            </div>

            <div className="bot-exec-footer">
              <span className="settings-hint">{loading ? t('common.loading') : t('botSettings.generalNote')}</span>
              <div className="row gap-2">
                <Button type="button" variant="ghost" onClick={onClose}>{t('common.close')}</Button>
                <Button
                  type="submit"
                  variant="primary"
                  icon={UserCog}
                  disabled={savingGeneral || !name.trim()}
                  data-testid="bot-settings-save-general"
                >
                  {savingGeneral ? t('common.saving') : t('common.save')}
                </Button>
              </div>
            </div>
          </form>
        )}

        {/* TAB 2: Model & Reasoning Effort */}
        {tab === 'model' && (
          <form className="bot-settings-form" onSubmit={handleSaveModel} data-testid="bot-settings-model">
            <div className="bot-exec-summary">
              <span className="row gap-2">
                <Cpu size={14} aria-hidden />
                <span>
                  {t('botSettings.model.currentExecutor', {
                    engine: executorEngineDisplayName(currentExecEngine, currentExecKind),
                    device: agent.deviceName || t('settings.botExec.mode.serverShort'),
                  })}
                </span>
              </span>
              {live && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  icon={RefreshCw}
                  disabled={catalog.loading}
                  onClick={() => catalog.refresh()}
                >
                  {t('common.refresh')}
                </Button>
              )}
            </div>

            {live && catalog.error && (
              <div className="bot-exec-reject-box" role="alert">
                {errText(t, catalog.error.code, catalog.error.details, catalog.error.message)}
              </div>
            )}

            <label className="bot-settings-field">
              <span className="bot-settings-label">{t('botSettings.model.label')}</span>
              {models.length > 0 ? (
                <SelectField
                  value={modelDraft}
                  onChange={(nextModel) => {
                    setModelDraft(nextModel)
                    const nextEfforts = live
                      ? effortsOf(catalog.data, nextModel || undefined)
                      : (DEMO_MODELS.find((m) => m.id === nextModel)?.efforts ?? [])
                    if (effortDraft && !nextEfforts.some((e) => e.id === effortDraft)) {
                      setEffortDraft('')
                    }
                  }}
                  options={[
                    { value: '', label: t('botSettings.model.followDefault', { model: catalog.data?.model || agent.model || t('common.default') }) },
                    ...models.map((m) => ({ value: m.id, label: m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id })),
                    ...(modelDraft && !models.some((m) => m.id === modelDraft)
                      ? [{ value: modelDraft, label: modelDraft }]
                      : []),
                  ]}
                  ariaLabel={t('botSettings.model.label')}
                />
              ) : (
                <input
                  type="text"
                  className="input"
                  value={modelDraft}
                  data-testid="bot-settings-model-input"
                  placeholder={t('botSettings.model.manualPh', { model: agent.model || 'default' })}
                  onChange={(e) => setModelDraft(e.target.value)}
                  onKeyDown={(e) => { if (isImeEvent(e)) e.stopPropagation() }}
                />
              )}
              <span className="settings-hint">
                {models.length > 0
                  ? t('botSettings.model.catalogHint')
                  : t('botSettings.model.offlineHint')}
              </span>
            </label>

            <label className="bot-settings-field">
              <span className="bot-settings-label">{t('botSettings.effort.label')}</span>
              {efforts.length > 0 ? (
                <SelectField
                  value={effortDraft}
                  onChange={setEffortDraft}
                  options={[
                    { value: '', label: t('botSettings.effort.followDefault') },
                    ...efforts.map((ef) => ({ value: ef.id, label: formatEffortLabel(ef, t) })),
                    ...(effortDraft && !efforts.some((ef) => ef.id === effortDraft)
                      ? [{ value: effortDraft, label: formatEffortLabel({ id: effortDraft }, t) }]
                      : []),
                  ]}
                  ariaLabel={t('botSettings.effort.label')}
                />
              ) : (
                <SelectField
                  value={effortDraft}
                  onChange={setEffortDraft}
                  options={[
                    { value: '', label: t('botSettings.effort.followDefault') },
                    { value: 'low', label: formatEffortLabel({ id: 'low' }, t) },
                    { value: 'medium', label: formatEffortLabel({ id: 'medium' }, t) },
                    { value: 'high', label: formatEffortLabel({ id: 'high' }, t) },
                    { value: 'max', label: formatEffortLabel({ id: 'max' }, t) },
                  ]}
                  ariaLabel={t('botSettings.effort.label')}
                />
              )}
              <span className="settings-hint">{t('botSettings.effort.hint')}</span>
            </label>

            <div className="bot-exec-footer">
              <span className="settings-hint">{t('botSettings.model.persistHint')}</span>
              <div className="row gap-2">
                <Button type="button" variant="ghost" onClick={onClose}>{t('common.close')}</Button>
                <Button
                  type="submit"
                  variant="primary"
                  icon={Sliders}
                  disabled={savingModel}
                  data-testid="bot-settings-save-model"
                >
                  {savingModel ? t('common.saving') : t('common.save')}
                </Button>
              </div>
            </div>
          </form>
        )}

        {/* TAB 3: Execution Mode, Executor & Host Device */}
        {tab === 'executor' && live && botId && (
          <BotExecutorPanel
            botId={botId}
            botName={name || agent.name}
            active={open && tab === 'executor'}
            onClose={onClose}
            onUpdated={(updated) => {
              setRecord(updated)
              void onUpdated?.(updated)
            }}
            showCloseButton
          />
        )}

        {/* TAB 4: MCP Tools */}
        {tab === 'mcp' && mcpEligible && botId && (
          <div className="bot-settings-form" data-testid="bot-settings-mcp">
            <div className="bot-exec-summary">
              <span className="row gap-2">
                <Plug size={14} aria-hidden />
                <span>{t('botSettings.mcp.hint')}</span>
              </span>
              {onOpenMcpSettings && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={ExternalLink}
                  onClick={() => {
                    onClose()
                    onOpenMcpSettings()
                  }}
                >
                  {t('botSettings.mcp.manageServers')}
                </Button>
              )}
            </div>
            <BotMcpBindingPicker mode="live" agentId={botId} />
            <div className="bot-exec-footer">
              <span className="settings-hint">{t('botSettings.mcp.autoSavedHint')}</span>
              <Button variant="ghost" onClick={onClose}>{t('common.close')}</Button>
            </div>
          </div>
        )}
      </div>
    </Overlay>
  )
}
