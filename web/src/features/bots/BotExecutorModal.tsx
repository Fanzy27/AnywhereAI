/**
 * Bot Executor Configuration & Capability Parity Modal (Batch 3).
 *
 * Enforces all user-approved rules:
 *  - Server-mode default (`server`, always-on even when laptop is closed/offline) vs Local parallel option.
 *  - Opens ONLY `claude` and `codex` (plus built-in `dsh`) in Batch 3; other ACP dialects explicitly shown as locked.
 *  - Hard capability parity gate: unqualified candidates display exact missing items and disable the Submit button.
 *  - Isolated per-Bot credentials configuration (never inherits personal ~/.claude or ~/.codex).
 *  - Injection receipts & drift audit inspection + circuit breaker one-click fallback.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { CheckCircle2, Cloud, Copy, Globe, KeyRound, Laptop, Lock, Play, RefreshCw, RotateCw, ShieldAlert, ShieldCheck, ShieldOff, XCircle } from 'lucide-react'
import { Button, Overlay, Pill, SecretInput, cx, isImeEvent } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { errText } from '../live/errors'
import {
  cancelExternalBotJob,
  canSubmitExecutorCandidate,
  capabilityItemNote,
  clearBotExecutorAuth,
  collectCandidateBlockingReasons,
  configureExternalBotConnector,
  executorEngineDisplayName,
  externalWakeStateTone,
  getExternalBotConnector,
  isExternalBotRoleAllowedInUi,
  listBotExecutors,
  listBotInjectionReceipts,
  normalizeCapabilityItemStatus,
  retryExternalBotJob,
  revokeExternalBotToken,
  rotateExternalBotToken,
  setBotExecutorAuth,
  switchBotExecutor,
  triggerExternalBotWake,
  type BotExecutorCandidateView,
  type BotExecutorsResponse,
  type BotInjectionReceiptView,
  type BotRegistryRecordView,
  type CapabilityItemStatus,
  type ExternalBotConnectorView,
  type ExternalBotJobView,
  type ExternalBotProvider,
} from '../../lib/api/botExecutors'
import { BotCircuitBreakerBanner } from './BotCircuitBreakerBanner'
import './bot-executors.css'

const CAPABILITY_LABEL_KEYS: Record<string, string> = {
  session_inspect: 'settings.botExec.cap.sessionInspect',
  memory_read_write: 'settings.botExec.cap.memoryRw',
  task_dispatch: 'settings.botExec.cap.taskDispatch',
  inbox_cards: 'settings.botExec.cap.reviewCards',
  review_cards: 'settings.botExec.cap.reviewCards',
  wake_delivery: 'settings.botExec.cap.wakeDelivery',
  pre_turn_injection: 'settings.botExec.cap.injectionReceipt',
  injection_receipt: 'settings.botExec.cap.injectionReceipt',
  tool_surface_enforcement: 'settings.botExec.cap.toolSurface',
  no_reply_suppression: 'settings.botExec.cap.noReply',
  server_always_on: 'settings.botExec.cap.alwaysOn',
}

function itemStatusTone(status: CapabilityItemStatus): 'ok' | 'warn' | 'danger' {
  if (status === 'supported' || status === 'prompt_compensated') return 'ok'
  if (status === 'degraded') return 'warn'
  return 'danger'
}

export function BotExecutorPanel({
  botId,
  botName,
  active = true,
  onClose,
  onUpdated,
  showCloseButton = true,
}: {
  botId: string | null
  botName: string
  active?: boolean
  onClose?: () => void
  onUpdated?: (bot: BotRegistryRecordView) => void
  showCloseButton?: boolean
}) {
  const t = useT()
  const { toast } = useStore()
  const [data, setData] = useState<BotExecutorsResponse | null>(null)
  const [receipts, setReceipts] = useState<BotInjectionReceiptView[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selectedKey, setSelectedKey] = useState<string>('')
  const [switching, setSwitching] = useState(false)

  // Isolated per-Bot provider credential form
  const [authEngine, setAuthEngine] = useState<'claude' | 'codex' | 'antigravity'>('claude')
  const [authApiKey, setAuthApiKey] = useState('')
  const [authBaseUrl, setAuthBaseUrl] = useState('')
  const [authModel, setAuthModel] = useState('')
  const [authBusy, setAuthBusy] = useState(false)

  // External Bot (Routine Webhook + Remote MCP) configuration & live wakeup state
  const [extConnector, setExtConnector] = useState<ExternalBotConnectorView | null>(null)
  const [extJobs, setExtJobs] = useState<ExternalBotJobView[]>([])
  const [extProvider, setExtProvider] = useState<ExternalBotProvider>('grok_bot')
  const [extTriggerUrl, setExtTriggerUrl] = useState('')
  const [extAuthScheme, setExtAuthScheme] = useState<'none' | 'bearer' | 'header'>('bearer')
  const [extAuthHeader, setExtAuthHeader] = useState('X-Webhook-Secret')
  const [extAuthSecret, setExtAuthSecret] = useState('')
  const [extCallbackUrl, setExtCallbackUrl] = useState('')
  const [extIssuedToken, setExtIssuedToken] = useState<string | null>(null)
  const [extBusy, setExtBusy] = useState(false)

  const load = useCallback(async () => {
    if (!botId) return
    setLoading(true)
    setError('')
    try {
      const [execRes, recRes, extRes] = await Promise.all([
        listBotExecutors(botId),
        listBotInjectionReceipts(botId, 8).catch(() => ({ receipts: [] as BotInjectionReceiptView[] })),
        getExternalBotConnector(botId).catch(() => null),
      ])
      setData(execRes)
      setReceipts(recRes.receipts ?? [])
      if (extRes) {
        setExtConnector(extRes.connector)
        setExtJobs(extRes.jobs ?? [])
        if (extRes.connector) {
          setExtProvider(extRes.connector.provider)
          setExtTriggerUrl(extRes.connector.triggerUrl)
          setExtAuthScheme(extRes.connector.triggerAuth.scheme)
          if (extRes.connector.triggerAuth.headerName) setExtAuthHeader(extRes.connector.triggerAuth.headerName)
          setExtCallbackUrl(extRes.connector.mcpCallbackUrl ?? '')
        }
      }
      const current = execRes.candidates.find((c) => c.isCurrent) ?? execRes.candidates[0]
      setSelectedKey((prev) => (prev && execRes.candidates.some((c) => c.key === prev) ? prev : (current?.key ?? '')))
      if (execRes.bot.executorAuth?.engine) {
        setAuthEngine(execRes.bot.executorAuth.engine)
      } else if (execRes.bot.executorEngine === 'codex') {
        setAuthEngine('codex')
      } else if (execRes.bot.executorEngine === 'antigravity') {
        setAuthEngine('antigravity')
      }
      setAuthBaseUrl(execRes.bot.executorAuth?.baseUrl ?? '')
      setAuthModel(execRes.bot.executorAuth?.model ?? '')
    } catch (err) {
      setError(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'))
    } finally {
      setLoading(false)
    }
  }, [botId, t])

  useEffect(() => {
    if (active && botId) void load()
  }, [active, botId, load])

  const selected = useMemo<BotExecutorCandidateView | undefined>(
    () => data?.candidates.find((c) => c.key === selectedKey) ?? data?.candidates[0],
    [data, selectedKey],
  )

  const serverCandidates = useMemo(
    () => (data?.candidates ?? []).filter((c) => c.executionMode === 'server'),
    [data],
  )
  const localCandidates = useMemo(
    () => (data?.candidates ?? []).filter((c) => c.executionMode === 'local'),
    [data],
  )

  const blockingReasons = useMemo(
    () => (selected ? collectCandidateBlockingReasons(selected) : []),
    [selected],
  )
  const submitAllowed = canSubmitExecutorCandidate(selected)

  const handleSwitch = async () => {
    if (!botId || !selected || !submitAllowed || switching) return
    setSwitching(true)
    try {
      const res = await switchBotExecutor(botId, {
        executionMode: selected.executionMode,
        executorKind: selected.executorKind,
        targetDeviceId: selected.deviceId,
        targetAgentId: selected.agentId,
        reason: `ui_switch_to_${selected.executionMode}_${selected.executorEngine}`,
      })
      toast(
        t('settings.botExec.switchDone', {
          name: botName,
          engine: executorEngineDisplayName(res.bot.executorEngine, res.bot.executorKind),
        }),
        { tone: 'ok' },
      )
      onUpdated?.(res.bot)
      await load()
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setSwitching(false)
    }
  }

  const handleSaveAuth = async () => {
    if (!botId || authBusy || !authApiKey.trim()) return
    setAuthBusy(true)
    try {
      await setBotExecutorAuth(botId, {
        engine: authEngine,
        apiKey: authApiKey.trim(),
        ...(authBaseUrl.trim() ? { baseUrl: authBaseUrl.trim() } : {}),
        ...(authModel.trim() ? { model: authModel.trim() } : {}),
      })
      setAuthApiKey('')
      toast(t('settings.botExec.auth.saved', { engine: executorEngineDisplayName(authEngine) }), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setAuthBusy(false)
    }
  }

  const handleClearAuth = async () => {
    if (!botId || authBusy) return
    setAuthBusy(true)
    try {
      await clearBotExecutorAuth(botId)
      setAuthApiKey('')
      setAuthBaseUrl('')
      setAuthModel('')
      toast(t('settings.botExec.auth.cleared'), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setAuthBusy(false)
    }
  }

  const externalRoleAllowed = isExternalBotRoleAllowedInUi(data?.bot.kind)

  const copyText = (text: string, label: string) => {
    if (!text) return
    void navigator.clipboard?.writeText(text).then(() => {
      toast(t('settings.botExec.ext.copied', { label }), { tone: 'ok' })
    }).catch(() => undefined)
  }

  const handleSaveExternal = async (activateExecutor = false) => {
    if (!botId || extBusy || !extTriggerUrl.trim()) return
    setExtBusy(true)
    try {
      const res = await configureExternalBotConnector(botId, {
        provider: extProvider,
        triggerUrl: extTriggerUrl.trim(),
        triggerAuth: extAuthScheme === 'none'
          ? { scheme: 'none' }
          : {
              scheme: extAuthScheme,
              ...(extAuthScheme === 'header' ? { headerName: extAuthHeader.trim() || 'X-Webhook-Secret' } : {}),
              ...(extAuthSecret.trim() ? { secret: extAuthSecret.trim() } : {}),
            },
        ...(extCallbackUrl.trim() ? { mcpCallbackUrl: extCallbackUrl.trim() } : { mcpCallbackUrl: null }),
        activateExecutor,
      })
      setExtAuthSecret('')
      if (res.callbackToken) setExtIssuedToken(res.callbackToken)
      toast(t(activateExecutor ? 'settings.botExec.ext.savedAndActivated' : 'settings.botExec.ext.saved'), { tone: 'ok' })
      if (res.switchResult?.bot) onUpdated?.(res.switchResult.bot)
      await load()
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setExtBusy(false)
    }
  }

  const handleRotateExternalToken = async () => {
    if (!botId || extBusy) return
    setExtBusy(true)
    try {
      const res = await rotateExternalBotToken(botId)
      setExtIssuedToken(res.callbackToken)
      toast(t('settings.botExec.ext.tokenRotated'), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setExtBusy(false)
    }
  }

  const handleRevokeExternalToken = async () => {
    if (!botId || extBusy) return
    setExtBusy(true)
    try {
      await revokeExternalBotToken(botId)
      setExtIssuedToken(null)
      toast(t('settings.botExec.ext.tokenRevoked'), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setExtBusy(false)
    }
  }

  const handleTestExternalWake = async () => {
    if (!botId || extBusy) return
    setExtBusy(true)
    try {
      const res = await triggerExternalBotWake(botId, {
        prompt: 'AnywhereAI 连通性冷唤醒自检：请通过远程 MCP 认领此任务并回报状态。',
      })
      toast(t('settings.botExec.ext.wakeDispatched', { state: res.job.status }), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setExtBusy(false)
    }
  }

  const handleRetryExternalJob = async (jobId: string) => {
    if (!botId || extBusy) return
    setExtBusy(true)
    try {
      await retryExternalBotJob(botId, jobId)
      toast(t('settings.botExec.ext.jobRetried'), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setExtBusy(false)
    }
  }

  const handleCancelExternalJob = async (jobId: string) => {
    if (!botId || extBusy) return
    setExtBusy(true)
    try {
      await cancelExternalBotJob(botId, jobId)
      toast(t('settings.botExec.ext.jobCancelled'), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setExtBusy(false)
    }
  }

  const renderCandidate = (c: BotExecutorCandidateView) => {
    const active = selected?.key === c.key
    const parityStatus = c.capabilityParity.status
    const statusPillTone = !c.enabledInPhase
      ? undefined
      : c.selectable
        ? 'ok'
        : parityStatus === 'degraded'
          ? 'warn'
          : 'danger'
    const statusLabel = !c.enabledInPhase
      ? t('settings.botExec.badge.locked')
      : !c.installed
        ? t('settings.botExec.badge.notInstalled')
        : !c.online
          ? t('settings.botExec.badge.offline')
          : parityStatus === 'full'
            ? t('settings.botExec.badge.full')
            : parityStatus === 'degraded'
              ? t('settings.botExec.badge.degraded')
              : t('settings.botExec.badge.rejected')

    return (
      <button
        key={c.key}
        type="button"
        className={cx('bot-exec-item', active && 'is-selected', (!c.selectable && !c.isCurrent) && 'is-locked')}
        data-testid={`bot-exec-candidate-${c.executorEngine}-${c.executionMode}`}
        data-selectable={c.selectable ? 'true' : 'false'}
        onClick={() => {
          setSelectedKey(c.key)
          if (c.executorEngine === 'claude' || c.executorEngine === 'codex' || c.executorEngine === 'antigravity') {
            setAuthEngine(c.executorEngine)
          }
        }}
      >
        <div className="bot-exec-item-top">
          <span className="row gap-2 wrap">
            {!c.enabledInPhase ? <Lock size={14} aria-hidden /> : c.selectable ? <ShieldCheck size={14} aria-hidden /> : <ShieldAlert size={14} aria-hidden />}
            <span>{c.label}</span>
            {c.isCurrent && <Pill tone="accent">{t('settings.botExec.badge.current')}</Pill>}
          </span>
          <Pill tone={statusPillTone}>{statusLabel}</Pill>
        </div>
        <div className="bot-exec-item-meta">
          <span>{c.executionMode === 'server' ? t('settings.botExec.mode.serverShort') : t('settings.botExec.mode.localShort')}</span>
          <span>·</span>
          <span>{c.offlineCapable ? t('settings.botExec.meta.alwaysOn') : t('settings.botExec.meta.requiresOnline')}</span>
          <span>·</span>
          <span>{c.isolatedRuntime ? t('settings.botExec.meta.isolated') : t('settings.botExec.meta.unisolated')}</span>
        </div>
      </button>
    )
  }

  return (
    <div className="bot-exec-modal" data-testid="bot-executor-modal">
        <div className="bot-exec-summary">
          <span>{t('settings.botExec.phaseScope')}</span>
          <Button size="sm" variant="ghost" icon={RefreshCw} disabled={loading} onClick={() => void load()}>
            {t('common.refresh')}
          </Button>
        </div>

        {error && (
          <div className="bot-exec-reject-box" role="alert">
            {error}
          </div>
        )}

        {data?.bot && (
          <BotCircuitBreakerBanner
            bot={data.bot}
            compact
            onFallbackDone={(updated) => {
              onUpdated?.(updated)
              void load()
            }}
          />
        )}

        {loading && !data ? (
          <p className="settings-hint">{t('common.loading')}</p>
        ) : data ? (
          <>
            <div>
              <div className="bot-exec-group-title">
                <Cloud size={13} aria-hidden />
                <span>{t('settings.botExec.group.server')}</span>
              </div>
              <div className="bot-exec-list">
                {serverCandidates.length > 0
                  ? serverCandidates.map(renderCandidate)
                  : <p className="settings-hint">{t('settings.botExec.group.serverEmpty')}</p>}
              </div>
            </div>

            <div>
              <div className="bot-exec-group-title">
                <Laptop size={13} aria-hidden />
                <span>{t('settings.botExec.group.local')}</span>
              </div>
              <div className="bot-exec-list">
                {localCandidates.length > 0
                  ? localCandidates.map(renderCandidate)
                  : <p className="settings-hint">{t('settings.botExec.group.localEmpty')}</p>}
              </div>
            </div>

            {selected && (
              <div className="bot-exec-panel" data-testid="bot-exec-parity-panel">
                <div className="row between gap-2 wrap">
                  <span>{t('settings.botExec.parityTitle', { label: selected.label })}</span>
                  <Pill tone={selected.capabilityParity.status === 'full' ? 'ok' : selected.capabilityParity.status === 'degraded' ? 'warn' : 'danger'}>
                    {selected.capabilityParity.status === 'full'
                      ? t('settings.botExec.parity.full')
                      : selected.capabilityParity.status === 'degraded'
                        ? t('settings.botExec.parity.degraded')
                        : t('settings.botExec.parity.rejected')}
                  </Pill>
                </div>

                {blockingReasons.length > 0 && (
                  <div className="bot-exec-reject-box" data-testid="bot-exec-blocking-reasons">
                    <span>{t('settings.botExec.blockingTitle')}</span>
                    <ul>
                      {blockingReasons.map((r) => (
                        <li key={r}>{r}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="bot-exec-parity-grid">
                  {selected.capabilityParity.items.map((item) => {
                    const labelKey = CAPABILITY_LABEL_KEYS[item.capability]
                    const status = normalizeCapabilityItemStatus(item)
                    const note = capabilityItemNote(item)
                    const tone = itemStatusTone(status)
                    return (
                      <div key={item.capability} className="bot-exec-parity-row">
                        <div>
                          <div className="row gap-2">
                            {tone === 'ok'
                              ? <CheckCircle2 size={13} aria-hidden />
                              : <XCircle size={13} aria-hidden />}
                            <span>{labelKey ? t(labelKey) : item.capability}</span>
                          </div>
                          {note && <div className="bot-exec-parity-note">{note}</div>}
                        </div>
                        <Pill tone={tone}>
                          {t(`settings.botExec.itemStatus.${status}`)}
                        </Pill>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            <details
              className="bot-exec-fold"
              open={selected?.executorKind === 'external-mcp' || Boolean(extConnector)}
              data-testid="bot-exec-external-panel"
            >
              <summary>
                <span className="row gap-2">
                  <Globe size={14} aria-hidden />
                  <span>{t('settings.botExec.ext.title')}</span>
                </span>
                {!externalRoleAllowed ? (
                  <Pill tone="danger">{t('settings.botExec.badge.locked')}</Pill>
                ) : extConnector ? (
                  <Pill tone={externalWakeStateTone(extConnector.lastWakeState)}>
                    {t(`settings.botExec.ext.state.${extConnector.lastWakeState}`)}
                  </Pill>
                ) : null}
              </summary>
              <div className="bot-exec-fold-body">
                {!externalRoleAllowed ? (
                  <div className="bot-exec-reject-box" data-testid="bot-exec-ext-role-locked">
                    <span>{t('settings.botExec.ext.roleLocked')}</span>
                  </div>
                ) : (
                  <>
                    <p className="settings-hint">{t('settings.botExec.ext.hint')}</p>
                    <div className="row gap-2 wrap">
                      {(['grok_bot', 'routine_webhook', 'generic_mcp'] as const).map((prov) => (
                        <Button
                          key={prov}
                          size="sm"
                          variant={extProvider === prov ? 'primary' : 'secondary'}
                          disabled={extBusy}
                          onClick={() => setExtProvider(prov)}
                        >
                          {t(`settings.botExec.ext.provider.${prov}`)}
                        </Button>
                      ))}
                    </div>
                    <input
                      type="url"
                      className="input"
                      value={extTriggerUrl}
                      disabled={extBusy}
                      placeholder={t('settings.botExec.ext.triggerUrlPh')}
                      onChange={(e) => setExtTriggerUrl(e.target.value)}
                    />
                    <div className="row gap-2 wrap">
                      {(['bearer', 'header', 'none'] as const).map((sc) => (
                        <Button
                          key={sc}
                          size="sm"
                          variant={extAuthScheme === sc ? 'primary' : 'secondary'}
                          disabled={extBusy}
                          onClick={() => setExtAuthScheme(sc)}
                        >
                          {t(`settings.botExec.ext.authScheme.${sc}`)}
                        </Button>
                      ))}
                    </div>
                    {extAuthScheme === 'header' && (
                      <input
                        type="text"
                        className="input"
                        value={extAuthHeader}
                        disabled={extBusy}
                        placeholder="X-Webhook-Secret"
                        onChange={(e) => setExtAuthHeader(e.target.value)}
                      />
                    )}
                    {extAuthScheme !== 'none' && (
                      <SecretInput
                        value={extAuthSecret}
                        disabled={extBusy}
                        hasSaved={Boolean(extConnector?.triggerAuth.configured)}
                        savedHint={extConnector?.triggerAuth.keyHint ?? null}
                        placeholder={t('settings.botExec.ext.authSecretPh')}
                        onChange={setExtAuthSecret}
                      />
                    )}
                    <input
                      type="url"
                      className="input"
                      value={extCallbackUrl}
                      disabled={extBusy}
                      placeholder={t('settings.botExec.ext.callbackUrlPh')}
                      onChange={(e) => setExtCallbackUrl(e.target.value)}
                    />
                    <div className="row gap-2 wrap">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={extBusy || !extTriggerUrl.trim()}
                        onClick={() => void handleSaveExternal(false)}
                      >
                        {t('settings.botExec.ext.save')}
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={extBusy || !extTriggerUrl.trim()}
                        onClick={() => void handleSaveExternal(true)}
                      >
                        {t('settings.botExec.ext.saveAndActivate')}
                      </Button>
                    </div>

                    {extConnector && (
                      <div className="bot-exec-ext-box">
                        <div className="row between gap-2 wrap">
                          <span className="settings-hint">{t('settings.botExec.ext.mcpUrlLabel')}</span>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={Copy}
                            onClick={() => copyText(extConnector.mcpEndpoints.externalMcpUrl, 'Remote MCP URL')}
                          >
                            {t('common.copy')}
                          </Button>
                        </div>
                        <code className="bot-exec-code">{extConnector.mcpEndpoints.externalMcpUrl}</code>

                        <div className="row between gap-2 wrap">
                          <span className="row gap-2">
                            <KeyRound size={13} aria-hidden />
                            <span>{t('settings.botExec.ext.tokenLabel')}</span>
                            <Pill tone={extConnector.mcpToken.active ? 'ok' : 'danger'}>
                              {extConnector.mcpToken.active
                                ? `${extConnector.mcpToken.prefix ?? 'aat_'}… · ${t('settings.botExec.ext.tokenActive')}`
                                : t('settings.botExec.ext.tokenRevokedBadge')}
                            </Pill>
                          </span>
                          <span className="row gap-1 wrap">
                            <Button size="sm" variant="ghost" icon={RotateCw} disabled={extBusy} onClick={() => void handleRotateExternalToken()}>
                              {t('settings.botExec.ext.rotateToken')}
                            </Button>
                            {extConnector.mcpToken.active && (
                              <Button size="sm" variant="ghost" icon={ShieldOff} disabled={extBusy} onClick={() => void handleRevokeExternalToken()}>
                                {t('settings.botExec.ext.revokeToken')}
                              </Button>
                            )}
                          </span>
                        </div>

                        {extIssuedToken && (
                          <div className="bot-exec-token-once" data-testid="bot-exec-ext-issued-token">
                            <div className="row between gap-2 wrap">
                              <span>{t('settings.botExec.ext.tokenOnceHint')}</span>
                              <Button size="sm" variant="secondary" icon={Copy} onClick={() => copyText(extIssuedToken, 'Bearer Token')}>
                                {t('common.copy')}
                              </Button>
                            </div>
                            <code className="bot-exec-code">{extIssuedToken}</code>
                          </div>
                        )}

                        {extConnector.lastWakeError && (
                          <div className="bot-exec-reject-box">
                            <span>{extConnector.lastWakeError}</span>
                          </div>
                        )}

                        <div className="row gap-2 wrap">
                          <Button
                            size="sm"
                            variant="secondary"
                            icon={Play}
                            disabled={extBusy || !extConnector.mcpToken.active}
                            onClick={() => void handleTestExternalWake()}
                          >
                            {t('settings.botExec.ext.testWake')}
                          </Button>
                        </div>
                      </div>
                    )}

                    {extJobs.length > 0 && (
                      <div className="stack gap-2">
                        <span className="settings-hint">{t('settings.botExec.ext.jobsTitle', { n: extJobs.length })}</span>
                        {extJobs.slice(0, 6).map((job) => (
                          <div key={job.id} className="bot-exec-receipt-row" data-testid="bot-exec-ext-job-row">
                            <div className="row between gap-2 wrap">
                              <span>{job.id} · {job.attempts}/{job.maxAttempts}</span>
                              <span className="row gap-1">
                                {job.acceptanceCardId && <Pill tone="ok">{job.acceptanceCardId}</Pill>}
                                <Pill tone={externalWakeStateTone(job.status)}>
                                  {t(`settings.botExec.ext.state.${job.status}`)}
                                </Pill>
                              </span>
                            </div>
                            <span className="settings-hint">{job.promptPreview}</span>
                            {job.lastError && <span className="bot-exec-ext-err">{job.lastError}</span>}
                            <div className="row gap-2 wrap">
                              {['wake_timeout', 'rate_limited', 'wake_failed', 'callback_timeout', 'execution_interrupted', 'cancelled'].includes(job.status) && (
                                <Button size="sm" variant="ghost" disabled={extBusy} onClick={() => void handleRetryExternalJob(job.id)}>
                                  {t('settings.botExec.ext.retryJob')}
                                </Button>
                              )}
                              {!job.finishedAt && (
                                <Button size="sm" variant="ghost" disabled={extBusy} onClick={() => void handleCancelExternalJob(job.id)}>
                                  {t('settings.botExec.ext.cancelJob')}
                                </Button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            </details>

            <details className="bot-exec-fold">
              <summary>
                <span className="row gap-2">
                  <KeyRound size={14} aria-hidden />
                  <span>{t('settings.botExec.auth.title')}</span>
                </span>
                {data.bot.executorAuth?.configured && (
                  <Pill tone="ok">
                    {data.bot.executorAuth.engine?.toUpperCase()} · {data.bot.executorAuth.keyHint ?? 'configured'}
                  </Pill>
                )}
              </summary>
              <div className="bot-exec-fold-body">
                <p className="settings-hint">{t('settings.botExec.auth.hint')}</p>
                <div className="row gap-2 wrap">
                  <Button
                    size="sm"
                    variant={authEngine === 'claude' ? 'primary' : 'secondary'}
                    onClick={() => setAuthEngine('claude')}
                  >
                    Claude Code
                  </Button>
                  <Button
                    size="sm"
                    variant={authEngine === 'codex' ? 'primary' : 'secondary'}
                    onClick={() => setAuthEngine('codex')}
                  >
                    Codex
                  </Button>
                  <Button
                    size="sm"
                    variant={authEngine === 'antigravity' ? 'primary' : 'secondary'}
                    onClick={() => setAuthEngine('antigravity')}
                  >
                    Antigravity (ACP)
                  </Button>
                </div>
                {authEngine === 'antigravity' && (
                  <p className="settings-hint">{t('settings.botExec.auth.antigravityHint')}</p>
                )}
                <SecretInput
                  value={authApiKey}
                  disabled={authBusy}
                  hasSaved={Boolean(data.bot.executorAuth?.configured)}
                  savedHint={data.bot.executorAuth?.keyHint ?? null}
                  placeholder={
                    authEngine === 'claude'
                      ? 'ANTHROPIC_API_KEY (sk-ant-…)'
                      : authEngine === 'codex'
                        ? 'OPENAI_API_KEY (sk-…)'
                        : 'GEMINI_API_KEY (AIza…)'
                  }
                  onChange={setAuthApiKey}
                  onKeyDown={(e) => {
                    if (isImeEvent(e)) return
                    if (e.key === 'Enter' && authApiKey.trim()) {
                      e.preventDefault()
                      void handleSaveAuth()
                    }
                  }}
                />
                <input
                  type="text"
                  className="input"
                  value={authBaseUrl}
                  placeholder={t('settings.botExec.auth.baseUrlPh')}
                  onChange={(e) => setAuthBaseUrl(e.target.value)}
                />
                <input
                  type="text"
                  className="input"
                  value={authModel}
                  placeholder={t('settings.botExec.auth.modelPh')}
                  onChange={(e) => setAuthModel(e.target.value)}
                />
                <div className="row gap-2 wrap">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={authBusy || !authApiKey.trim()}
                    onClick={() => void handleSaveAuth()}
                  >
                    {t('settings.botExec.auth.save')}
                  </Button>
                  {data.bot.executorAuth?.configured && (
                    <Button size="sm" variant="ghost" disabled={authBusy} onClick={() => void handleClearAuth()}>
                      {t('settings.botExec.auth.clear')}
                    </Button>
                  )}
                </div>
              </div>
            </details>

            <details className="bot-exec-fold">
              <summary>
                <span>{t('settings.botExec.receipts.title', { n: receipts.length })}</span>
                {receipts.some((r) => r.driftDetected) && (
                  <Pill tone="danger">{t('settings.botExec.receipts.driftFlag')}</Pill>
                )}
              </summary>
              <div className="bot-exec-fold-body">
                {receipts.length === 0 ? (
                  <p className="settings-hint">{t('settings.botExec.receipts.empty')}</p>
                ) : (
                  receipts.map((rec) => (
                    <div key={rec.receiptId} className="bot-exec-receipt-row" data-testid="bot-exec-receipt-row">
                      <div className="row between gap-2 wrap">
                        <span>{rec.receiptId} · Turn #{rec.turn}</span>
                        <span className="row gap-1">
                          {rec.liveVerified && <Pill tone="ok">{t('settings.botExec.receipts.liveVerified')}</Pill>}
                          <Pill tone={rec.driftDetected ? 'danger' : 'ok'}>
                            {rec.driftDetected ? t('settings.botExec.receipts.drift') : t('settings.botExec.receipts.clean')}
                          </Pill>
                        </span>
                      </div>
                      {rec.summary && <span className="settings-hint">{rec.summary}</span>}
                    </div>
                  ))
                )}
              </div>
            </details>

            <div className="bot-exec-footer">
              <span className="settings-hint">
                {t('settings.botExec.losslessNote')}
              </span>
              <div className="row gap-2">
                {showCloseButton && onClose && (
                  <Button variant="ghost" onClick={onClose}>
                    {t('common.close')}
                  </Button>
                )}
                <Button
                  variant="primary"
                  disabled={!submitAllowed || switching}
                  data-testid="bot-exec-submit-btn"
                  onClick={() => void handleSwitch()}
                >
                  {switching
                    ? t('settings.botExec.switching')
                    : selected?.isCurrent
                      ? t('settings.botExec.alreadyCurrent')
                      : t('settings.botExec.switchBtn')}
                </Button>
              </div>
            </div>
          </>
        ) : null}
      </div>
  )
}

export function BotExecutorModal({
  botId,
  botName,
  open,
  onClose,
  onUpdated,
}: {
  botId: string | null
  botName: string
  open: boolean
  onClose: () => void
  onUpdated?: (bot: BotRegistryRecordView) => void
}) {
  const t = useT()
  return (
    <Overlay
      open={open && Boolean(botId)}
      onClose={onClose}
      title={t('settings.botExec.modalTitle', { name: botName })}
      wide
    >
      <BotExecutorPanel
        botId={botId}
        botName={botName}
        active={open}
        onClose={onClose}
        onUpdated={onUpdated}
        showCloseButton
      />
    </Overlay>
  )
}
