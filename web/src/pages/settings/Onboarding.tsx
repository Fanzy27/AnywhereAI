/**
 * First-run onboarding wizard (Desktop & Web — Scheme 1 Airy Quiet-Cat Landing + Focused Overlays + Calm Post-Connect Setup):
 * - Stage 1 (`connect`): Calm, zero-clutter landing matching MobileOnboarding's visual language:
 *   - Top-right utility pills (Appearance, Help, Pause/Close)
 *   - Centered Quiet Cat emblem + title + 1-line subtitle
 *   - Bottom action dock: 1 primary CTA ("Deploy 24/7 personal server" on desktop; "Connect existing server" on web),
 *     2 quiet secondary pills ("Connect existing server" | "Use Local Edition"), and 1 subtle CLI/External Agent link.
 *   - Each choice opens a single-focus Overlay (Deploy options, Guided SSH, CLI/External Agent, Connect existing, Local Edition disclosure).
 * - Stage 2 (`setup`): Clean, single-focus multi-step personalization after connection:
 *   - Desktop: 1. AI & Local Tools (skippable) -> 2. Appearance & Language -> 3. Daily Digest, Desktop Pet & Document Templates -> Enter Today.
 *   - Web: 1. Appearance & Language -> 2. Daily Digest & Document Templates -> Enter Today.
 * - Preserves existing server Daily Digest schedule unless explicitly edited, and preserves existing documents untouched.
 */
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  CalendarClock,
  Cloud,
  FolderOpen,
  HelpCircle,
  Info,
  Link2,
  MessageSquare,
  Palette,
  Power,
  ServerCog,
  SlidersHorizontal,
  Terminal,
  WifiOff,
} from 'lucide-react'
import { AiMark, Check, Copy, FileText, Laptop, Plug, RefreshCw, X } from '../../ui/icons'
import { AutoGrowTextarea, Button, Overlay, Pill, ScanCodeButton, Switch, TimeField, cx } from '../../ui'
import { useBreakpoint, type PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { PACKS, packFolders } from '../../lib/presets'
import { getPrefs, setPrefs, usePrefs } from './prefs'
import { getHub, setHub, HubClient, isApiError, type HubConfig } from '../../lib/api'
import {
  checkServer,
  initializeDocuments,
  setupValue,
  type BootstrapAgentMode,
  type ScanAgent,
} from '../../lib/setup'
import {
  parseConnectionCode,
  exchangeConnectionCode,
  consumePendingConnectCode,
  subscribePendingConnectCode,
} from '../../lib/api/join'
import { errText } from '../../features/live/errors'
import { docSync } from '../../features/live/docSync'
import { copyText } from '../../lib/clipboard'
import { AgentSetupChat, buildExternalAgentPrompt } from './AgentSetupChat'
import { ServerSetupGuide } from './ServerSetupGuide'
import { ModelApiForm } from './ModelConfiguration'
import { QuickApiModal } from './QuickApiModal'
import { SetupAgentModal } from './SetupAgentModal'
import { AccentSwatchPicker, DAILY_TIME_PRESETS, MobileLayoutPreview, MobileLayoutStylePicker, ThemeModePicker } from './lookControls'
import { electronPet } from '../../lib/desktopPet'
import './settings.css'

const AssistantChat = lazy(() => import('../chat'))

const INSTALL_ONE_LINER = 'curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash'

type StorageKey = 'home' | 'vault' | 'workspace' | 'shellData'
type Location = { path: string } | string
interface StorageBridge {
  get(): Promise<{ ok: boolean; value?: { locations: Record<string, Location>; locked: StorageKey[] }; error?: { message: string } }>
  move(key: StorageKey): Promise<{ ok: boolean; error?: { message: string } }>
}
const storageBridge = () => (window as unknown as { aaStorage?: StorageBridge }).aaStorage

export type OnboardingScenario = 'install' | 'connect' | 'local'
type ConnectMethod = 'code' | 'manual'
type ActiveSheet = null | 'look' | 'deploy' | 'deploy-ssh' | 'cli' | 'connect' | 'local' | 'guide'
type SetupStepId = 'ai' | 'look' | 'workspace'

const DOC_TYPES = ['project', 'daily', 'note', 'tasks', 'paper', 'person'] as const
const errorCode = (e: unknown) => isApiError(e) ? e.code : e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_SETUP_FAILED'
const resolveConnectFallbackUrl = (candidateUrl?: string, origin?: string, protocol?: string): string | undefined => {
  const trimmed = candidateUrl?.trim() ?? ''
  if (trimmed && trimmed !== '/') return trimmed
  if (protocol && protocol.startsWith('http') && origin) return origin
  return undefined
}
const localTimeZone = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai' } catch { return 'Asia/Shanghai' }
}
const hostLabel = (rawUrl: string): string => {
  try { return new URL(rawUrl).host || rawUrl } catch { return rawUrl }
}
const defaultDeviceName = (lang: 'zh' | 'en') => {
  if (typeof navigator !== 'undefined') {
    if (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) return ''
    if (/Mac/i.test(navigator.userAgent)) return 'Mac'
  }
  return lang === 'zh' ? '我的电脑' : 'My computer'
}

export default function Onboarding({ go, onPause }: { go: (p: PageId, param?: string) => void; onPause?: () => void }) {
  const t = useT()
  const { toast, lang, setLang, theme, setTheme, accent, setAccent } = useStore()
  const p = usePrefs()
  const bp = useBreakpoint()
  const bridge = window.aaSetup
  const desktop = Boolean(bridge)
  const showMobileLayoutInSetup = !desktop || bp === 'phone'

  const setupSteps: SetupStepId[] = useMemo(
    () => (desktop ? ['ai', 'look', 'workspace'] : ['look', 'workspace']),
    [desktop],
  )
  const [stage, setStage] = useState<'connect' | 'setup'>('connect')
  const [setupIdx, setSetupIdx] = useState(0)
  const setupStepId: SetupStepId = setupSteps[setupIdx] ?? setupSteps[0]
  const [sheet, setSheet] = useState<ActiveSheet>(null)

  const [mode, setMode] = useState<'local' | 'remote'>(desktop ? (getHub() ? p.setup.mode : 'remote') : 'remote')
  const [connectMethod, setConnectMethod] = useState<ConnectMethod>('code')
  const [allowInsecureHttp, setAllowInsecureHttp] = useState(false)
  const [serverUrl, setServerUrl] = useState(
    p.setup.serverUrl || getHub()?.url || (typeof window !== 'undefined' && window.location.protocol.startsWith('http') ? '/' : ''),
  )
  const [token, setToken] = useState('')
  const [code, setCode] = useState('')
  const [joinInput, setJoinInput] = useState('')
  const [deviceName, setDeviceName] = useState(() => defaultDeviceName(lang))
  const [connection, setConnection] = useState<{ hub: HubConfig; devices: number; documents: number; latencyMs?: number } | null>(null)

  const [modelSummary, setModelSummary] = useState('')
  const [modelSaved, setModelSaved] = useState(false)
  const [modelResult, setModelResult] = useState<number | null>(null)
  const [modelExpanded, setModelExpanded] = useState(false)

  const [agents, setAgents] = useState<ScanAgent[]>([])
  const [scanningAgents, setScanningAgents] = useState(false)
  const [agentsEnabled, setAgentsEnabled] = useState(false)

  const [dailyEnabled, setDailyEnabled] = useState(p.setup.dailyEnabled)
  const [dailyTime, setDailyTime] = useState(p.setup.dailyTime || '22:30')
  const [dailyTz, setDailyTz] = useState(localTimeZone)
  const dailyTouchedRef = useRef(false)
  const [petEnabled, setPetEnabled] = useState(p.desktopPet.enabled)

  const [locations, setLocations] = useState<Record<string, Location>>({})
  const [lockedLocations, setLockedLocations] = useState<StorageKey[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [paused, setPaused] = useState(false)
  const [assistantSession, setAssistantSession] = useState<string | null>(null)

  // Shared Quick API & Bootstrap Setup Agent modal state (launched from Deploy or Local overlay)
  const [quickApiOpen, setQuickApiOpen] = useState(false)
  const [setupAgentOpen, setSetupAgentOpen] = useState(false)
  const [setupAgentMode, setSetupAgentMode] = useState<BootstrapAgentMode>('install-remote')
  const [setupAgentEngine, setSetupAgentEngine] = useState<'api' | 'cli'>('api')
  const [setupAgentCliId, setSetupAgentCliId] = useState<'claude' | 'codex'>('claude')
  const pendingSetupTargetRef = useRef<{ mode: 'local' | 'remote'; checked: { hub: HubConfig; devices: number; documents: number; latencyMs?: number } } | null>(null)

  const root = useRef<HTMLDivElement>(null)
  const head = useRef<HTMLHeadingElement>(null)
  const deepLinkConnectRef = useRef(false)

  const patch = (v: Partial<typeof p.setup>) => setPrefs({ setup: { ...getPrefs().setup, ...v } })
  const act = async (fn: () => Promise<void>) => {
    setBusy(true); setError('')
    try { await fn() } catch (e) { setError(errorCode(e)) } finally { setBusy(false) }
  }

  const enterSetupStage = (nextMode: 'local' | 'remote', checked: { hub: HubConfig; devices: number; documents: number; latencyMs?: number }) => {
    setMode(nextMode)
    setConnection(checked)
    setSheet(null)
    setPaused(false)
    setError('')
    setStage('setup')
    setSetupIdx(0)
    patch({ version: 4, step: 3, mode: nextMode, serverUrl: checked.hub.url || '/' })
  }

  // Consume deep-link / `?connect=` code on cold start -> open Connect overlay prefilled
  useEffect(() => {
    const applyPendingCode = (nextCode: string) => {
      deepLinkConnectRef.current = true
      setPaused(false)
      setStage('connect')
      setMode('remote')
      setConnectMethod('code')
      setJoinInput(nextCode)
      setError('')
      setSheet('connect')
    }
    const initial = consumePendingConnectCode()
    if (initial) applyPendingCode(initial)
    return subscribePendingConnectCode(applyPendingCode)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { head.current?.focus() }, [stage, setupIdx, paused])

  // Load existing connection & model status on mount
  useEffect(() => {
    let live = true
    const load = async () => {
      if (bridge) {
        const status = await setupValue(bridge.status())
        if (!live) return
        if (status.mode && !deepLinkConnectRef.current) {
          setMode(status.mode)
          patch({ mode: status.mode })
        }
        if (status.hub) {
          const checked = await checkServer(status.hub)
          if (live) {
            setHub(checked.hub)
            setConnection(checked)
          }
        }
        if (status.model?.configured) {
          const list = status.model.models?.length ? status.model.models : [status.model.model]
          setModelSummary(list.length > 1 ? `${status.model.model} (+${list.length - 1})` : status.model.model)
          setModelSaved(true)
        }
      } else if (getHub()) {
        const checked = await checkServer(getHub()!)
        if (live) setConnection(checked)
      }
    }
    void load().catch(() => undefined)
    return () => { live = false }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Sync server daily-digest schedule once connected (unless user edited it here)
  useEffect(() => {
    if (!connection) return
    let live = true
    void new HubClient({ hub: () => connection.hub, retries: 0 })
      .request<{ enabled: boolean; localTime: string; timezone: string }>('GET', '/api/v1/daily-digest')
      .then((res) => {
        if (!live || dailyTouchedRef.current) return
        if (typeof res.timezone === 'string' && res.timezone) setDailyTz(res.timezone)
        if (connection.documents > 0 || res.enabled) {
          setDailyEnabled(Boolean(res.enabled))
          if (typeof res.localTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(res.localTime)) {
            setDailyTime(res.localTime)
          }
        }
      })
      .catch(() => undefined)
    return () => { live = false }
  }, [connection?.hub.url, connection?.hub.token, connection?.documents])

  useEffect(() => {
    if (stage !== 'setup' || setupStepId !== 'workspace' || !desktop) return
    const s = storageBridge()
    if (!s) return
    void s.get().then((r) => {
      if (r.ok) {
        setLocations(r.value?.locations ?? {})
        setLockedLocations(r.value?.locked ?? [])
      }
    }).catch(() => undefined)
  }, [stage, setupStepId, desktop])

  const scan = async () => {
    if (!bridge) return
    setScanningAgents(true)
    setError('')
    try {
      const list = await setupValue(bridge.scanAgents())
      setAgents(list)
      if (!getPrefs().setup.selectedAgents.length) {
        patch({ selectedAgents: list.filter((a) => a.installed).map((a) => a.id) })
      }
    } catch (e) {
      setError(errorCode(e))
    } finally {
      setScanningAgents(false)
    }
  }
  useEffect(() => {
    if (stage === 'setup' && setupStepId === 'ai' && desktop) void scan()
  }, [stage, setupStepId, desktop]) // eslint-disable-line react-hooks/exhaustive-deps

  const launchAiAssistant = (nextAgentMode: BootstrapAgentMode) => {
    setSetupAgentMode(nextAgentMode)
    pendingSetupTargetRef.current = null
    setSheet(null)
    if (modelSaved) {
      setSetupAgentEngine('api')
      setSetupAgentOpen(true)
    } else {
      setQuickApiOpen(true)
    }
  }

  const connectExisting = () => act(async () => {
    let hub: HubConfig
    if (connectMethod === 'code' && joinInput.trim() !== '') {
      const fallbackUrl = resolveConnectFallbackUrl(
        serverUrl,
        typeof window !== 'undefined' ? window.location.origin : undefined,
        typeof window !== 'undefined' ? window.location.protocol : undefined,
      )
      const parsed = parseConnectionCode(joinInput, fallbackUrl)
      if (parsed === null) throw new Error('E_CONNECTION_CODE')
      if (bridge) {
        if (!bridge.joinRemote) throw new Error('E_DESKTOP_REQUIRED')
        hub = (await setupValue(bridge.joinRemote({
          url: parsed.url,
          code: parsed.code,
          deviceName: deviceName.trim() || undefined,
          ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
        }))).hub
      } else {
        const joined = await exchangeConnectionCode(parsed, { deviceName: deviceName.trim() || undefined, appVersion: '0.1.0' })
        hub = { url: parsed.url, token: joined.clientToken ?? joined.deviceToken }
      }
    } else {
      const candidate = { url: serverUrl, token: token || getHub()?.token || '' }
      if (!candidate.url.trim() || !candidate.token.trim()) throw new Error('E_VALIDATION')
      if (bridge) {
        hub = (await setupValue(bridge.connectRemote({
          url: candidate.url,
          clientToken: candidate.token,
          ...(code.trim() ? { pairingCode: code.trim() } : {}),
          ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
        }))).hub
      } else {
        hub = candidate
      }
    }
    const checked = await checkServer(hub)
    docSync.reset()
    setHub(checked.hub)
    setToken(''); setCode(''); setJoinInput('')
    enterSetupStage('remote', checked)
  })

  const startLocalEdition = () => act(async () => {
    if (!bridge) throw new Error('E_DESKTOP_REQUIRED')
    const started = await setupValue(bridge.startLocal())
    const checked = await checkServer(started.hub)
    docSync.reset()
    setHub(checked.hub)
    enterSetupStage('local', checked)
  })

  const handleModelConfigured = async (info: { latencyMs: number; model: string; models: string[] }) => {
    setModelResult(info.latencyMs)
    setModelSaved(true)
    setModelSummary(info.models.length > 1 ? `${info.model} (+${info.models.length - 1})` : info.model)
    patch({ modelDeferred: false })
    if (!bridge) return
    try {
      const status = await setupValue(bridge.status())
      if (status.mode) { setMode(status.mode); patch({ mode: status.mode }) }
      if (status.hub) {
        const checked = await checkServer(status.hub)
        setHub(checked.hub)
        setConnection(checked)
      }
    } catch { /* non-fatal */ }
  }

  const installedAgents = useMemo(() => agents.filter((a) => a.installed), [agents])
  const missingAgents = useMemo(() => agents.filter((a) => !a.installed), [agents])
  const selectedInstalledIds = useMemo(
    () => installedAgents.filter((a) => p.setup.selectedAgents.includes(a.id)).map((a) => a.id),
    [installedAgents, p.setup.selectedAgents],
  )
  const hasExistingDocs = Boolean(connection && connection.documents > 0)

  const saveDailySchedule = async (hub: HubConfig) => {
    try {
      const tz = localTimeZone()
      await new HubClient({ hub: () => hub, retries: 0 }).request('PATCH', '/api/v1/daily-digest', {
        body: { enabled: dailyEnabled, localTime: dailyTime, timezone: tz },
      })
      setDailyTz(tz)
    } catch { /* Older hubs or offline digest service should never block onboarding completion. */ }
  }

  const finishAndEnter = () => act(async () => {
    if (!connection) throw new Error('E_CONNECTION_REQUIRED')
    const checked = await checkServer(connection.hub)
    patch({ dailyEnabled, dailyTime })
    if (desktop) {
      const curPet = getPrefs().desktopPet
      setPrefs({ desktopPet: { ...curPet, enabled: petEnabled } })
      void electronPet()?.configure({
        enabled: petEnabled,
        scale: curPet.scale,
        autoSleep: curPet.autoSleep,
        showProactivePill: curPet.showProactivePill,
      })
    }
    if (checked.documents === 0 || dailyTouchedRef.current) await saveDailySchedule(checked.hub)
    if (checked.documents === 0) {
      const r = await initializeDocuments(checked.hub, p.pack, lang, p.setup.documentTypes)
      docSync.acceptCommitted(r.documents)
    }
    const cur = getPrefs()
    setPrefs({
      packApplied: true,
      onboardingDone: true,
      guideDone: cur.onboardingDone ? cur.guideDone : false,
      desktopPet: { ...cur.desktopPet, enabled: petEnabled },
      setup: { ...cur.setup, version: 4, step: 1, mode, dailyEnabled, dailyTime },
    })
    toast(t('first.done'), { tone: 'ok' })
    go(bp === 'phone' && cur.mobileLayoutStyle === 'direct' ? 'chat' : 'today')
  })

  const proceedFromAi = () => act(async () => {
    if (bridge && selectedInstalledIds.length > 0 && !agentsEnabled) {
      await setupValue(bridge.enableAgents({ ids: selectedInstalledIds }))
      setAgentsEnabled(true)
      patch({ agentsDeferred: false })
    } else if (!selectedInstalledIds.length) {
      patch({ agentsDeferred: true })
    }
    if (!modelSaved && modelResult === null) patch({ modelDeferred: true })
    setSetupIdx((i) => Math.min(i + 1, setupSteps.length - 1))
    setError('')
  })

  const skipAi = () => {
    if (!modelSaved && modelResult === null) patch({ modelDeferred: true })
    if (!agentsEnabled) patch({ agentsDeferred: true })
    setSetupIdx((i) => Math.min(i + 1, setupSteps.length - 1))
    setError('')
  }

  const humanError = (codeStr: string) => {
    if (codeStr === 'E_SECURE_STORAGE_UNAVAILABLE') return t('first.error.keychain')
    if (codeStr === 'E_CONNECTION_CODE') return t('first.join.invalid')
    return t('first.error', { code: errText(t, codeStr) })
  }

  const handleCloseOrPause = () => {
    setToken(''); setCode(''); setSheet(null)
    if (onPause) onPause()
    else setPaused(true)
  }

  const updateDailyEnabled = (v: boolean) => {
    dailyTouchedRef.current = true
    setDailyEnabled(v)
    patch({ dailyEnabled: v })
  }
  const updateDailyTime = (v: string) => {
    if (!v) return
    dailyTouchedRef.current = true
    setDailyTime(v)
    if (!dailyEnabled) setDailyEnabled(true)
    patch({ dailyTime: v, dailyEnabled: true })
  }
  const updatePetEnabled = (v: boolean) => {
    setPetEnabled(v)
    const cur = getPrefs().desktopPet
    setPrefs({ desktopPet: { ...cur, enabled: v } })
    void electronPet()?.configure({
      enabled: v,
      scale: cur.scale,
      autoSleep: cur.autoSleep,
      showProactivePill: cur.showProactivePill,
    })
  }

  const copyInstallCmd = async () => {
    const ok = await copyText(INSTALL_ONE_LINER)
    toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' })
  }
  const copyExternalPrompt = async () => {
    const prompt = buildExternalAgentPrompt(lang, { host: '', user: 'root', port: '22', keyPath: '', domain: '' })
    const ok = await copyText(prompt)
    toast(t(ok ? 'serverSetup.agentHero.copiedPrompt' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' })
  }

  const connectionBadgeLabel = connection
    ? (mode === 'local'
      ? t('first.landing.localConnected')
      : hostLabel(connection.hub.url || (typeof window !== 'undefined' ? window.location.origin : 'server')))
    : ''

  const showModelForm = modelExpanded || !modelSaved
  const hasAdvancedOptions = !hasExistingDocs || (desktop && Object.keys(locations).length > 0)

  const setupStepMeta: Record<SetupStepId, { label: string; title: string; sub: string }> = {
    ai: {
      label: 'first.step.ai',
      title: 'first.ai.title',
      sub: mode === 'remote' ? 'first.ai.subRemote' : 'first.ai.sub',
    },
    look: {
      label: 'first.step.look',
      title: 'first.look.title',
      sub: 'first.look.sub',
    },
    workspace: {
      label: 'first.step.personalize',
      title: hasExistingDocs ? 'first.personalize.readyTitle' : 'first.personalize.title',
      sub: hasExistingDocs ? 'first.personalize.readySub' : 'first.personalize.sub',
    },
  }

  return (
    <div className={cx('onb', stage === 'connect' && !paused && 'is-landing')} ref={root} role="dialog" aria-modal="true" aria-label={t('onboarding.title')}>
      {/* ================= PAUSED STATE ================= */}
      {paused && (
        <main className="onb-main">
          <div className="onb-surface">
            <div className="onb-card">
              <section className="stack gap-4" aria-labelledby="onb-h">
                <div className="onb-head is-hero">
                  <span className="onb-hero-mark" aria-hidden><AiMark size={24} strokeWidth={1.85} /></span>
                  <div className="stack gap-1">
                    <h1 id="onb-h" ref={head} tabIndex={-1}>{t('first.paused')}</h1>
                    <p className="muted onb-sub">{t('first.paused.sub')}</p>
                  </div>
                </div>
              </section>
            </div>
            <footer className="onb-foot">
              <Button variant="primary" size="lg" block onClick={() => setPaused(false)}>{t('first.continue')}</Button>
            </footer>
          </div>
        </main>
      )}

      {/* ================= STAGE 1: SCHEME 1 AIRY QUIET-CAT LANDING ================= */}
      {!paused && stage === 'connect' && (
        <div className="desktop-onb-shell">
          <header className="desktop-onb-top">
            <div className="mobile-top-actions">
              <button
                type="button"
                className="mobile-util-pill"
                onClick={() => setSheet('look')}
                aria-label={t('mobileSetup.lookTitle')}
              >
                <Palette size={15} strokeWidth={1.9} aria-hidden />
                <span>{t('mobileSetup.look')}</span>
              </button>
              <button
                type="button"
                className="mobile-util-icon"
                onClick={() => setSheet('guide')}
                aria-label={t('first.landing.helpAria')}
              >
                <HelpCircle size={17} strokeWidth={1.85} aria-hidden />
              </button>
              <button
                type="button"
                className="mobile-util-pill"
                disabled={busy}
                onClick={handleCloseOrPause}
              >
                {p.onboardingDone && <X size={14} strokeWidth={2} aria-hidden />}
                <span>{t(p.onboardingDone ? 'first.close' : 'first.pause')}</span>
              </button>
            </div>
          </header>

          <div className="desktop-onb-center">
            <section className="desktop-onb-hero" aria-labelledby="onb-h">
              <div className="mobile-hero-mark-wrap" aria-hidden>
                <span className="mobile-hero-halo" />
                <span className="mobile-hero-emblem">
                  <AiMark size={38} strokeWidth={1.85} />
                </span>
              </div>
              <span className="mobile-hero-brand">ANYWHEREAI</span>
              <h1 id="onb-h" ref={head} tabIndex={-1} className="desktop-onb-title">
                {t('first.landing.title')}
              </h1>
              <p className="desktop-onb-sub">{t('first.landing.sub')}</p>

              {connection && (
                <div className="desktop-onb-resume">
                  <div className="mobile-existing-copy">
                    <span className="mobile-existing-dot" aria-hidden />
                    <span className="mobile-existing-url">
                      {t('first.landing.connectedSummary', { target: connectionBadgeLabel })}
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={ArrowRight}
                    onClick={() => { setStage('setup'); setSetupIdx(0); setError('') }}
                  >
                    {t('first.landing.continueSetup')}
                  </Button>
                </div>
              )}

              {error && !sheet && (
                <p className="mobile-err-banner" style={{ maxWidth: 420 }} role="alert">{humanError(error)}</p>
              )}
            </section>

            <footer className="desktop-onb-dock">
              {desktop ? (
                <>
                  <Button
                    variant="primary"
                    size="lg"
                    block
                    icon={ServerCog}
                    disabled={busy}
                    className="mobile-primary-cta"
                    onClick={() => { setError(''); setSheet('deploy') }}
                  >
                    {t('first.landing.deployPrimary')}
                  </Button>
                  <div className="mobile-dock-sub">
                    <button
                      type="button"
                      className="mobile-soft-cta"
                      disabled={busy}
                      onClick={() => { setError(''); setSheet('connect') }}
                    >
                      <Link2 size={16} strokeWidth={1.9} aria-hidden />
                      <span>{t('first.landing.connectExisting')}</span>
                    </button>
                    <button
                      type="button"
                      className="mobile-soft-cta"
                      disabled={busy}
                      onClick={() => { setError(''); setSheet('local') }}
                    >
                      <Laptop size={16} strokeWidth={1.9} aria-hidden />
                      <span>{t('first.landing.localEdition')}</span>
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <Button
                    variant="primary"
                    size="lg"
                    block
                    icon={Link2}
                    disabled={busy}
                    className="mobile-primary-cta"
                    onClick={() => { setError(''); setSheet('connect') }}
                  >
                    {t('first.landing.connectExisting')}
                  </Button>
                  <div className="mobile-dock-sub is-single">
                    <button
                      type="button"
                      className="mobile-soft-cta"
                      disabled={busy}
                      onClick={() => { setError(''); setSheet('deploy') }}
                    >
                      <ServerCog size={16} strokeWidth={1.9} aria-hidden />
                      <span>{t('first.landing.deployPrimary')}</span>
                    </button>
                  </div>
                </>
              )}

              <button
                type="button"
                className="mobile-guide-link"
                onClick={() => { setError(''); setSheet('cli') }}
              >
                {t('first.landing.cliLink')}
              </button>
            </footer>
          </div>
        </div>
      )}

      {/* ================= STAGE 2: CALM MULTI-STEP POST-CONNECT SETUP ================= */}
      {!paused && stage === 'setup' && (
        <>
          <div className="onb-top-bar">
            <header className="onb-top">
              <div className="row gap-2" style={{ alignItems: 'center' }}>
                <span className="onb-brand-mark" aria-hidden><AiMark size={15} strokeWidth={2} /></span>
                <strong className="onb-brand">AnywhereAI</strong>
                {connection && (
                  <Pill tone="ok">{connectionBadgeLabel}</Pill>
                )}
              </div>

              <nav className="onb-stepper" aria-label={t('onboarding.step', { n: setupIdx + 1, m: setupSteps.length })}>
                {setupSteps.map((s, idx) => {
                  const clickable = !busy && idx !== setupIdx
                  const isDone = idx < setupIdx
                  return (
                    <button
                      key={s}
                      type="button"
                      disabled={!clickable}
                      className={cx('onb-step-pill', idx === setupIdx && 'is-active', isDone && 'is-done', clickable && 'is-clickable')}
                      onClick={() => { if (clickable) { setSetupIdx(idx); setError('') } }}
                    >
                      <span className="onb-step-num">{isDone ? <Check size={11} strokeWidth={2.6} aria-hidden /> : idx + 1}</span>
                      <span>{t(setupStepMeta[s].label)}</span>
                    </button>
                  )
                })}
              </nav>

              <div className="row gap-2" style={{ alignItems: 'center' }}>
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setStage('connect'); setError('') }}>
                  {t('first.setup.switchServer')}
                </Button>
                <Button variant="ghost" size="sm" icon={p.onboardingDone ? X : undefined} disabled={busy} onClick={handleCloseOrPause}>
                  {t(p.onboardingDone ? 'first.close' : 'first.pause')}
                </Button>
              </div>
            </header>
          </div>

          <main className="onb-main">
            <div className="onb-surface">
              <div className="onb-card">
                <section className="stack gap-5" aria-labelledby="onb-h">
                  <div className="onb-head">
                    <div className="stack gap-1">
                      <h1 id="onb-h" ref={head} tabIndex={-1}>{t(setupStepMeta[setupStepId].title)}</h1>
                      <p className="muted onb-sub">{t(setupStepMeta[setupStepId].sub)}</p>
                    </div>
                  </div>

                  {/* ---------- Setup Step 1 (Desktop): Model API + Local CLI Tools ---------- */}
                  {setupStepId === 'ai' && desktop && (
                    <div className="stack gap-4">
                      {/* Model API card */}
                      <div className="onb-server-card stack gap-3">
                        <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                          <div className="stack gap-1 grow">
                            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                              <strong>{t('first.model.title')}</strong>
                              {modelSaved && <Pill tone="ok">{modelSummary || t('settings.prov.status.ok')}</Pill>}
                            </div>
                            <span className="settings-hint">
                              {t(mode === 'remote' ? 'first.ai.modelSubRemote' : 'first.ai.modelSub')}
                            </span>
                          </div>
                          {modelSaved ? (
                            <Button size="sm" variant="ghost" onClick={() => setModelExpanded((v) => !v)}>
                              {t(modelExpanded ? 'first.ai.collapse' : 'first.ai.editModel')}
                            </Button>
                          ) : !showModelForm ? (
                            <Button size="sm" variant="secondary" onClick={() => setModelExpanded(true)}>
                              {t('first.ai.expandModel')}
                            </Button>
                          ) : null}
                        </div>

                        {showModelForm && (
                          <ModelApiForm
                            idPrefix="setup-api"
                            submitVariant="secondary"
                            onStatusLoaded={(s) => {
                              if (s.configured) {
                                setModelSaved(true)
                                setModelSummary(s.models.length > 1 ? `${s.model} (+${s.models.length - 1})` : s.model)
                              }
                            }}
                            onConfigured={handleModelConfigured}
                          />
                        )}
                      </div>

                      {/* Scanned local CLI tools */}
                      <div className="onb-server-card stack gap-3">
                        <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                          <div className="stack gap-1">
                            <strong>{t('first.agents.title')}</strong>
                            <span className="settings-hint">{t('first.ai.agentsSub')}</span>
                          </div>
                          <Button size="sm" variant="ghost" icon={RefreshCw} disabled={busy || scanningAgents} onClick={() => void scan()}>
                            {t('first.agents.scan')}
                          </Button>
                        </div>

                        {scanningAgents && agents.length === 0 ? (
                          <p className="settings-hint">{t('common.loading')}</p>
                        ) : installedAgents.length > 0 ? (
                          <div className="onb-packs">
                            {installedAgents.map((a) => (
                              <label key={a.id} className={cx('onb-agent', p.setup.selectedAgents.includes(a.id) && 'is-on')}>
                                <input
                                  type="checkbox"
                                  disabled={busy}
                                  checked={p.setup.selectedAgents.includes(a.id)}
                                  onChange={(e) => {
                                    setAgentsEnabled(false)
                                    patch({ selectedAgents: e.target.checked ? [...p.setup.selectedAgents, a.id] : p.setup.selectedAgents.filter((id) => id !== a.id) })
                                  }}
                                />
                                <span className="grow stack">
                                  <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                                    <strong>{a.name}</strong>
                                    <Pill tone="ok">{a.version || t('first.agents.detected')}</Pill>
                                  </span>
                                  {a.path && <code>{a.path}</code>}
                                </span>
                              </label>
                            ))}
                          </div>
                        ) : (
                          <p className="settings-hint">{t('first.ai.noCliFound')}</p>
                        )}

                        {selectedInstalledIds.length > 0 && (
                          <p className="settings-hint">
                            {agentsEnabled
                              ? t('first.agents.connected', { n: selectedInstalledIds.length })
                              : t('first.ai.autoEnableHint', { n: selectedInstalledIds.length })}
                          </p>
                        )}

                        {missingAgents.length > 0 && (
                          <details className="agent-setup-help">
                            <summary className="settings-hint">{t('first.ai.otherClis', { n: missingAgents.length })}</summary>
                            <div className="onb-missing-list">
                              {missingAgents.map((a) => (
                                <span key={a.id} className="onb-missing-chip">{a.name} · {t('first.agents.install')}</span>
                              ))}
                            </div>
                          </details>
                        )}
                      </div>
                    </div>
                  )}

                  {/* ---------- Setup Step 2: Appearance & Language ---------- */}
                  {setupStepId === 'look' && (
                    <div className="stack gap-4">
                      <div className="stack gap-2">
                        <span className="onb-sec-label">{t('first.welcome.langLabel')}</span>
                        <div className="onb-lang-grid" role="radiogroup" aria-label={t('onboarding.s1.lang')}>
                          {([
                            { id: 'zh', name: '简体中文', sub: '中文界面、文档模板与汇报' },
                            { id: 'en', name: 'English', sub: 'English UI, templates & reports' },
                          ] as const).map((opt) => {
                            const active = lang === opt.id
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                className={cx('onb-choice-card', active && 'is-on')}
                                onClick={() => setLang(opt.id)}
                              >
                                <div className="row between gap-2" style={{ width: '100%' }}>
                                  <strong>{opt.name}</strong>
                                  <span className={cx('onb-radio-dot', active && 'is-on')} aria-hidden>
                                    {active && <Check size={11} strokeWidth={2.8} />}
                                  </span>
                                </div>
                                <span className="settings-hint">{opt.sub}</span>
                              </button>
                            )
                          })}
                        </div>
                      </div>

                      <div className="onb-look-panel">
                        <div className="onb-look-row">
                          <div className="stack gap-1">
                            <span className="onb-sec-label">{t('settings.look.theme')}</span>
                            <span className="settings-hint">{t('first.welcome.themeHint')}</span>
                          </div>
                          <ThemeModePicker label={t('settings.look.theme')} value={theme} onChange={setTheme} />
                        </div>

                        <div className="onb-look-divider" />

                        <div className="stack gap-3">
                          <div className="row between gap-2 wrap" style={{ alignItems: 'baseline' }}>
                            <span className="onb-sec-label">{t('settings.look.accent')}</span>
                            <span className="settings-hint">{t('first.welcome.accentHint')}</span>
                          </div>
                          <AccentSwatchPicker label={t('settings.look.accent')} value={accent} onChange={setAccent} />
                        </div>

                        {showMobileLayoutInSetup && (
                          <>
                            <div className="onb-look-divider" />
                            <div className="stack gap-2">
                              <div className="row between gap-2 wrap" style={{ alignItems: 'baseline' }}>
                                <span className="onb-sec-label">{t('settings.look.mobileLayoutStyle')}</span>
                                <span className="settings-hint">{t('mobileSetup.layoutSectionHint')}</span>
                              </div>
                              <MobileLayoutPreview value={p.mobileLayoutStyle} compact />
                              <MobileLayoutStylePicker
                                variant="segmented"
                                label={t('settings.look.mobileLayoutStyle')}
                                value={p.mobileLayoutStyle}
                                onChange={(v) => setPrefs({ mobileLayoutStyle: v })}
                              />
                            </div>
                          </>
                        )}

                        <div className="onb-look-preview" aria-hidden>
                          <div className="onb-pv-bar">
                            <span className="onb-pv-dot" />
                            <span className="onb-pv-title">{t('first.welcome.previewTitle')}</span>
                            <span className="onb-pv-pill">{t('first.welcome.previewBadge', { time: dailyTime })}</span>
                          </div>
                          <div className="onb-pv-row">
                            <span className="onb-pv-check"><Check size={10} strokeWidth={3} /></span>
                            <span className="onb-pv-task">{t('first.welcome.previewTask')}</span>
                            <span className="onb-pv-cta">{t('first.welcome.previewCta')}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* ---------- Setup Step 3: Daily Digest, Desktop Pet & Document Templates ---------- */}
                  {setupStepId === 'workspace' && (
                    <div className="stack gap-4">
                      {/* Daily Digest */}
                      <div className="onb-digest-card">
                        <div className="onb-digest-head">
                          <span className="onb-digest-icon" aria-hidden>
                            <CalendarClock size={18} strokeWidth={1.85} />
                          </span>
                          <div className="grow stack gap-1">
                            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                              <strong>{t('first.daily.title')}</strong>
                              <Pill tone="accent">{t('first.daily.badge')}</Pill>
                            </div>
                            <p className="settings-hint">{t('first.daily.lead')}</p>
                          </div>
                          <Switch checked={dailyEnabled} onChange={updateDailyEnabled} label={t('first.daily.title')} />
                        </div>

                        <div className={cx('onb-digest-picker', !dailyEnabled && 'is-muted')}>
                          <span className="onb-sec-label">{t('first.daily.pickTime')}</span>
                          <div className="onb-time-row">
                            <div className="onb-time-presets" role="radiogroup" aria-label={t('first.daily.pickTime')}>
                              {DAILY_TIME_PRESETS.map((pr) => {
                                const active = dailyEnabled && dailyTime === pr.time
                                return (
                                  <button
                                    key={pr.time}
                                    type="button"
                                    role="radio"
                                    aria-checked={active}
                                    className={cx('onb-time-chip', active && 'is-on')}
                                    onClick={() => updateDailyTime(pr.time)}
                                  >
                                    <strong className="num">{pr.time}</strong>
                                    <span>{t(pr.labelKey)}</span>
                                  </button>
                                )
                              })}
                            </div>
                            <div className="onb-time-custom">
                              <TimeField
                                id="setup-daily-time"
                                value={dailyTime}
                                ariaLabel={t('settings.daily.time')}
                                sheetTitle={t('settings.daily.time')}
                                onChange={updateDailyTime}
                              />
                              <span className="settings-hint">{dailyTz}</span>
                            </div>
                          </div>
                        </div>

                        <div className="onb-showcase-grid">
                          <div className="onb-showcase-item">
                            <AiMark size={14} strokeWidth={1.8} aria-hidden />
                            <div className="stack">
                              <strong>{t('first.daily.feat1.title')}</strong>
                              <span>{t('first.daily.feat1.sub')}</span>
                            </div>
                          </div>
                          <div className="onb-showcase-item">
                            <FileText size={14} strokeWidth={1.8} aria-hidden />
                            <div className="stack">
                              <strong>{t('first.daily.feat2.title')}</strong>
                              <span>{t('first.daily.feat2.sub')}</span>
                            </div>
                          </div>
                          <div className="onb-showcase-item">
                            <SlidersHorizontal size={14} strokeWidth={1.8} aria-hidden />
                            <div className="stack">
                              <strong>{t('first.daily.feat3.title')}</strong>
                              <span>{t('first.daily.feat3.sub')}</span>
                            </div>
                          </div>
                        </div>

                        <p className="onb-digest-foot">
                          {dailyEnabled
                            ? t('first.daily.scheduleOn', { time: dailyTime, tz: dailyTz })
                            : t('first.daily.scheduleOff')}
                        </p>
                      </div>

                      {/* Desktop Pet (Electron desktop only) */}
                      {desktop && (
                        <div className="onb-digest-card is-compact">
                          <div className="onb-digest-head">
                            <span className="onb-digest-icon" aria-hidden>
                              <svg width="22" height="22" viewBox="0 0 28 24" fill="none">
                                <path d="M5.5 19.5 C5.5 12 7 7.2 13 7.2 C19 7.2 20.5 12 20.5 19.5 Z" fill="currentColor" />
                                <path d="M7 10 L6.2 4.2 L10.8 7.8 Z M19 10 L19.8 4.2 L15.2 7.8 Z" fill="currentColor" />
                                <path d="M9.3 13.1 Q10.8 14.5 12.1 13.1 M13.9 13.1 Q15.2 14.5 16.7 13.1" stroke="var(--surface-2)" strokeWidth="1.45" strokeLinecap="round" />
                                <ellipse cx="9" cy="19.5" rx="2.3" ry="1.3" fill="currentColor" />
                                <ellipse cx="17" cy="19.5" rx="2.3" ry="1.3" fill="currentColor" />
                                <circle cx="23.2" cy="14.2" r="2.3" fill="#d97757" />
                              </svg>
                            </span>
                            <div className="grow stack gap-1">
                              <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                                <strong>{t('first.pet.title')}</strong>
                                <Pill tone="accent">{t('first.pet.badge')}</Pill>
                              </div>
                              <p className="settings-hint">{t('first.pet.lead')}</p>
                            </div>
                            <Switch checked={petEnabled} onChange={updatePetEnabled} label={t('first.pet.title')} />
                          </div>
                          <p className="onb-digest-foot">
                            {petEnabled ? t('first.pet.onFoot') : t('first.pet.offFoot')}
                          </p>
                        </div>
                      )}

                      {/* Document Templates OR existing docs notice */}
                      {hasExistingDocs ? (
                        <div className="onb-connected-bar" role="status">
                          <Check size={16} aria-hidden />
                          <span>{t('first.docs.existing', { n: connection!.documents })}</span>
                        </div>
                      ) : (
                        <div className="stack gap-2">
                          <div className="stack gap-1">
                            <span className="onb-sec-label">{t('first.workspace.packTitle')}</span>
                            <span className="settings-hint">{t('first.workspace.packSub')}</span>
                          </div>
                          <div className="onb-pack-grid" role="radiogroup" aria-label={t('onboarding.s1.pack')}>
                            {PACKS.map((pack) => (
                              <label key={pack.id} className={cx('onb-pack', p.pack === pack.id && 'is-on')}>
                                <input type="radio" name="setup-pack" checked={p.pack === pack.id} onChange={() => setPrefs({ pack: pack.id })} />
                                <div className="row between gap-2" style={{ alignItems: 'center' }}>
                                  <strong>{pack.name[lang]}</strong>
                                  {pack.id === 'general' && <Pill tone="accent">{t('onboarding.recommended')}</Pill>}
                                </div>
                                <span className="settings-hint">{pack.description[lang]}</span>
                                <span className="onb-tree">{packFolders(pack).slice(0, 4).map((d) => <code key={d}>{d}/</code>)}</span>
                              </label>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Collapsible Advanced: Document Types + Local Storage Folders */}
                      {hasAdvancedOptions && (
                        <details className="agent-setup-help">
                          <summary className="settings-hint">
                            <FolderOpen size={13} style={{ verticalAlign: '-2px', marginRight: 5 }} aria-hidden />
                            {t('first.personalize.advanced')}
                          </summary>
                          <div className="stack gap-3" style={{ marginTop: 10 }}>
                            {!hasExistingDocs && (
                              <div className="stack gap-2">
                                <span className="field-label" style={{ margin: 0 }}>{t('first.docs.types')}</span>
                                <fieldset className="onb-types">
                                  {DOC_TYPES.map((type) => (
                                    <label key={type}>
                                      <input
                                        type="checkbox"
                                        checked={p.setup.documentTypes.includes(type)}
                                        onChange={(e) => patch({ documentTypes: e.target.checked ? [...p.setup.documentTypes, type] : p.setup.documentTypes.filter((k) => k !== type) })}
                                      />
                                      {t('first.docs.' + type)}
                                    </label>
                                  ))}
                                </fieldset>
                              </div>
                            )}
                            {desktop && Object.keys(locations).length > 0 && (
                              <div className="stack gap-2">
                                <span className="field-label" style={{ margin: 0 }}>{t('first.storage.title')}</span>
                                {(['home', 'vault', 'workspace', 'shellData'] as const).map((k) => (
                                  <div className="onb-location" key={k}>
                                    <div className="grow">
                                      <strong>{k === 'home' ? (lang === 'zh' ? '应用数据' : 'Application data') : k === 'vault' ? (lang === 'zh' ? '文档副本' : 'Document copies') : k === 'workspace' ? (lang === 'zh' ? '工作区' : 'Workspace') : (lang === 'zh' ? '界面数据' : 'UI data')}</strong>
                                      <code>{typeof locations[k] === 'string' ? locations[k] as string : (locations[k] as { path?: string })?.path ?? '—'}</code>
                                    </div>
                                    <Button
                                      disabled={busy || k === 'shellData' || lockedLocations.includes(k)}
                                      size="sm"
                                      onClick={() => void act(async () => {
                                        const s = storageBridge()
                                        if (!s) throw new Error('E_STORAGE')
                                        const r = await s.move(k)
                                        if (!r.ok) throw new Error('E_STORAGE')
                                        const v = await s.get()
                                        setLocations(v.value?.locations ?? {})
                                        setLockedLocations(v.value?.locked ?? [])
                                      })}
                                    >
                                      {t('first.storage.change')}
                                    </Button>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        </details>
                      )}
                    </div>
                  )}

                  {error && <p className="onb-result is-bad" role="alert">{humanError(error)}</p>}
                </section>
              </div>

              <footer className="onb-foot">
                <Button
                  key={setupStepId}
                  variant="primary"
                  size="lg"
                  className="onb-main-btn"
                  disabled={busy || (setupStepId === 'workspace' && !connection)}
                  onClick={() => {
                    if (setupStepId === 'ai') { void proceedFromAi(); return }
                    if (setupStepId === 'workspace') { void finishAndEnter(); return }
                    setSetupIdx((i) => Math.min(i + 1, setupSteps.length - 1))
                    setError('')
                  }}
                >
                  {t(
                    busy
                      ? 'first.busy'
                      : setupStepId === 'workspace'
                        ? 'first.personalize.saveEnter'
                        : 'onboarding.next',
                  )}
                </Button>
                <div className="onb-sec">
                  {setupIdx > 0 ? (
                    <Button variant="ghost" size="lg" icon={ArrowLeft} disabled={busy} onClick={() => { setSetupIdx((i) => Math.max(0, i - 1)); setError('') }}>
                      {t('onboarding.back')}
                    </Button>
                  ) : (
                    <Button variant="ghost" size="lg" icon={ArrowLeft} disabled={busy} onClick={() => { setStage('connect'); setError('') }}>
                      {t('first.setup.backConnect')}
                    </Button>
                  )}
                  {setupStepId === 'ai' && (
                    <Button variant="ghost" disabled={busy} onClick={skipAi}>
                      {t('onboarding.later')}
                    </Button>
                  )}
                </div>
              </footer>
            </div>
          </main>
        </>
      )}

      {/* ================= OVERLAY: QUICK APPEARANCE & LANGUAGE ================= */}
      <Overlay open={sheet === 'look'} onClose={() => setSheet(null)} title={t('mobileSetup.lookTitle')} compact>
        <div className="mobile-sheet-stack">
          <div className="mobile-sheet-sec">
            <span className="mobile-sheet-label">{t('first.welcome.langLabel')}</span>
            <div className="mobile-lang-seg" role="radiogroup" aria-label={t('onboarding.s1.lang')}>
              <button type="button" role="radio" aria-checked={lang === 'zh'} className={cx(lang === 'zh' && 'is-on')} onClick={() => setLang('zh')}>
                简体中文
              </button>
              <button type="button" role="radio" aria-checked={lang === 'en'} className={cx(lang === 'en' && 'is-on')} onClick={() => setLang('en')}>
                English
              </button>
            </div>
          </div>
          <div className="mobile-sheet-sec">
            <span className="mobile-sheet-label">{t('settings.look.theme')}</span>
            <ThemeModePicker label={t('settings.look.theme')} value={theme} onChange={setTheme} />
          </div>
          <div className="mobile-sheet-sec">
            <span className="mobile-sheet-label">{t('settings.look.accent')}</span>
            <AccentSwatchPicker label={t('settings.look.accent')} value={accent} onChange={setAccent} />
          </div>
          {showMobileLayoutInSetup && (
            <div className="mobile-sheet-sec">
              <span className="mobile-sheet-label">{t('settings.look.mobileLayoutStyle')}</span>
              <MobileLayoutStylePicker
                label={t('settings.look.mobileLayoutStyle')}
                value={p.mobileLayoutStyle}
                onChange={(v) => setPrefs({ mobileLayoutStyle: v })}
              />
            </div>
          )}
          <Button variant="primary" size="lg" block onClick={() => setSheet(null)}>
            {t('common.done')}
          </Button>
        </div>
      </Overlay>

      {/* ================= OVERLAY: DEPLOY 24/7 PERSONAL SERVER (3 METHODS) ================= */}
      <Overlay open={sheet === 'deploy'} onClose={() => setSheet(null)} title={t('first.deploy.title')}>
        <div className="stack gap-3">
          <p className="settings-hint" style={{ margin: 0 }}>{t('first.deploy.lead')}</p>

          {desktop && (
            <button
              type="button"
              className="onb-option-card is-featured"
              onClick={() => launchAiAssistant('install-remote')}
            >
              <span className="onb-option-icon is-accent" aria-hidden><MessageSquare size={18} /></span>
              <div className="stack gap-1 grow">
                <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                  <strong>{t('first.deploy.agent.title')}</strong>
                  <Pill tone="accent">{t('live.server.recommended')}</Pill>
                </div>
                <span className="settings-hint">{t('first.deploy.agent.sub')}</span>
              </div>
              <ArrowRight size={16} className="faint" aria-hidden />
            </button>
          )}

          {desktop && (
            <button
              type="button"
              className="onb-option-card"
              onClick={() => { setError(''); setSheet('deploy-ssh') }}
            >
              <span className="onb-option-icon" aria-hidden><ServerCog size={18} /></span>
              <div className="stack gap-1 grow">
                <strong>{t('first.deploy.ssh.title')}</strong>
                <span className="settings-hint">{t('first.deploy.ssh.sub')}</span>
              </div>
              <ArrowRight size={16} className="faint" aria-hidden />
            </button>
          )}

          <button
            type="button"
            className="onb-option-card"
            onClick={() => { setError(''); setSheet('cli') }}
          >
            <span className="onb-option-icon" aria-hidden><Terminal size={18} /></span>
            <div className="stack gap-1 grow">
              <strong>{t('first.deploy.cli.title')}</strong>
              <span className="settings-hint">{t('first.deploy.cli.sub')}</span>
            </div>
            <ArrowRight size={16} className="faint" aria-hidden />
          </button>

          <p className="settings-hint" style={{ margin: '4px 0 0' }}>{t('first.deploy.compatNote')}</p>
        </div>
      </Overlay>

      {/* ================= OVERLAY: GUIDED STEP-BY-STEP SSH INSTALLER ================= */}
      <Overlay
        open={sheet === 'deploy-ssh'}
        onClose={() => setSheet(null)}
        title={t('first.deploy.ssh.title')}
        wide
        headerActions={(
          <Button size="sm" variant="ghost" icon={ArrowLeft} onClick={() => setSheet('deploy')}>
            {t('onboarding.back')}
          </Button>
        )}
      >
        <AgentSetupChat
          view="ssh"
          go={go}
          onOpenAssistant={(sid) => { setSheet(null); setAssistantSession(sid) }}
          onConnected={async (nextHub, verified) => {
            try {
              const checked = verified ? { hub: nextHub, ...verified } : await checkServer(nextHub)
              docSync.reset()
              setHub(checked.hub)
              enterSetupStage('remote', checked)
            } catch (e) {
              setError(errorCode(e))
            }
          }}
        />
      </Overlay>

      {/* ================= OVERLAY: CLI ONE-LINER & EXTERNAL AGENT ================= */}
      <Overlay
        open={sheet === 'cli'}
        onClose={() => setSheet(null)}
        title={t('first.cliSheet.title')}
      >
        <div className="stack gap-4">
          <div className="stack gap-2">
            <span className="onb-sec-label">{t('first.cliSheet.oneLinerLabel')}</span>
            <p className="settings-hint" style={{ margin: 0 }}>{t('first.cliSheet.oneLinerSub')}</p>
            <div className="onb-cmd-box">
              <code>{INSTALL_ONE_LINER}</code>
              <Button size="sm" variant="secondary" icon={Copy} onClick={() => void copyInstallCmd()}>
                {t('common.copy')}
              </Button>
            </div>
          </div>

          <div className="stack gap-2">
            <span className="onb-sec-label">{t('first.cliSheet.externalAgentLabel')}</span>
            <p className="settings-hint" style={{ margin: 0 }}>{t('first.cliSheet.externalAgentSub')}</p>
            <div>
              <Button size="sm" variant="secondary" icon={Copy} onClick={() => void copyExternalPrompt()}>
                {t('serverSetup.agentHero.copyPrompt')}
              </Button>
            </div>
          </div>

          <div className="onb-info-callout">
            <Info size={15} aria-hidden />
            <div className="stack gap-1">
              <strong>{t('first.cliSheet.codeTipTitle')}</strong>
              <span className="settings-hint">{t('first.cliSheet.codeTipBody')}</span>
            </div>
          </div>

          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <Button variant="ghost" icon={ArrowLeft} onClick={() => setSheet('deploy')}>
              {t('first.cliSheet.otherMethods')}
            </Button>
            <Button variant="primary" icon={Link2} onClick={() => { setError(''); setSheet('connect') }}>
              {t('first.cliSheet.goConnect')}
            </Button>
          </div>
        </div>
      </Overlay>

      {/* ================= OVERLAY: CONNECT EXISTING SERVER ================= */}
      <Overlay open={sheet === 'connect'} onClose={() => setSheet(null)} title={t('first.landing.connectExisting')}>
        <div className="stack gap-3">
          <div className="ssh-auth-tabs" role="tablist" aria-label={t('first.connect.methodLabel')}>
            <button
              type="button"
              role="tab"
              aria-selected={connectMethod === 'code'}
              className={cx('ssh-auth-tab', connectMethod === 'code' && 'is-on')}
              onClick={() => { setConnectMethod('code'); setError('') }}
            >
              <Link2 size={13} aria-hidden />
              <span>{t('first.connect.methodCode')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={connectMethod === 'manual'}
              className={cx('ssh-auth-tab', connectMethod === 'manual' && 'is-on')}
              onClick={() => { setConnectMethod('manual'); setError('') }}
            >
              <SlidersHorizontal size={13} aria-hidden />
              <span>{t('first.connect.methodManual')}</span>
            </button>
          </div>

          {connectMethod === 'code' ? (
            <>
              <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                <label className="field-label" htmlFor="setup-join" style={{ margin: 0 }}>{t('first.join.label')}</label>
                <ScanCodeButton disabled={busy} onResult={(value) => { setJoinInput(value); setError('') }} />
              </div>
              <AutoGrowTextarea
                className="textarea"
                id="setup-join"
                minRows={2}
                value={joinInput}
                disabled={busy}
                placeholder={t('first.join.placeholder')}
                onChange={(e) => { setJoinInput(e.target.value); setError('') }}
              />
              <div>
                <label className="field-label" htmlFor="setup-device-name">{t('first.join.deviceName')}</label>
                <input
                  className="input"
                  id="setup-device-name"
                  value={deviceName}
                  disabled={busy}
                  placeholder={t('first.join.deviceNamePh')}
                  onChange={(e) => setDeviceName(e.target.value)}
                />
              </div>
            </>
          ) : (
            <div className="stack gap-2">
              <div>
                <label className="field-label" htmlFor="setup-url">{t('first.server.url')}</label>
                <input
                  className="input"
                  id="setup-url"
                  value={serverUrl}
                  onChange={(e) => { setServerUrl(e.target.value); setError('') }}
                  inputMode="url"
                  placeholder="https://hub.example.com"
                />
                <p className="settings-hint">{t('first.server.urlHint')}</p>
              </div>
              <div>
                <label className="field-label" htmlFor="setup-token">{t('first.server.token')}</label>
                <input
                  className="input"
                  id="setup-token"
                  type="password"
                  autoComplete="off"
                  value={token}
                  onChange={(e) => { setToken(e.target.value); setError('') }}
                />
                <p className="settings-hint">{t('first.server.token.hint')}</p>
              </div>
              {desktop && (
                <div>
                  <label className="field-label" htmlFor="setup-code">{t('first.server.code')}</label>
                  <input
                    className="input"
                    id="setup-code"
                    type="password"
                    autoComplete="off"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                  <p className="settings-hint">{t('first.server.codeHint')}</p>
                </div>
              )}
            </div>
          )}

          <div className="onb-info-callout">
            <Terminal size={14} aria-hidden />
            <span className="settings-hint">{t('first.connect.codeCmdTip')}</span>
          </div>

          {desktop && (error === 'E_HTTPS_REQUIRED' || allowInsecureHttp) && (
            <label className="server-confirm-check">
              <input
                type="checkbox"
                checked={allowInsecureHttp}
                onChange={(e) => setAllowInsecureHttp(e.target.checked)}
              />
              <span>{t('first.server.allowHttpConfirm')}</span>
            </label>
          )}

          {error && <p className="onb-result is-bad" role="alert">{humanError(error)}</p>}

          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <Button variant="ghost" size="sm" onClick={() => { setError(''); setSheet('deploy') }}>
              {t('first.connect.needDeploy')}
            </Button>
            <Button variant="primary" icon={Plug} disabled={busy} onClick={() => void connectExisting()}>
              {t(busy ? 'first.busy' : 'first.server.connect')}
            </Button>
          </div>
        </div>
      </Overlay>

      {/* ================= OVERLAY: LOCAL EDITION (HONEST DISCLOSURE — NOT A "TRIAL") ================= */}
      <Overlay open={sheet === 'local'} onClose={() => setSheet(null)} title={t('first.localSheet.title')}>
        <div className="stack gap-4">
          <p className="settings-hint" style={{ margin: 0 }}>{t('first.localSheet.lead')}</p>

          <ul className="onb-disclosure-list">
            <li>
              <span className="onb-disclosure-icon is-ok" aria-hidden><Laptop size={15} /></span>
              <div className="stack">
                <strong>{t('first.localSheet.point1Title')}</strong>
                <span className="settings-hint">{t('first.localSheet.point1Body')}</span>
              </div>
            </li>
            <li>
              <span className="onb-disclosure-icon is-warn" aria-hidden><WifiOff size={15} /></span>
              <div className="stack">
                <strong>{t('first.localSheet.point2Title')}</strong>
                <span className="settings-hint">{t('first.localSheet.point2Body')}</span>
              </div>
            </li>
            <li>
              <span className="onb-disclosure-icon is-warn" aria-hidden><Power size={15} /></span>
              <div className="stack">
                <strong>{t('first.localSheet.point3Title')}</strong>
                <span className="settings-hint">{t('first.localSheet.point3Body')}</span>
              </div>
            </li>
          </ul>

          {error && <p className="onb-result is-bad" role="alert">{humanError(error)}</p>}

          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <Button
              variant="secondary"
              icon={AiMark}
              disabled={busy}
              onClick={() => launchAiAssistant('setup-local')}
            >
              {t('first.local.agentBtn')}
            </Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => void startLocalEdition()}
            >
              {t(busy ? 'first.busy' : 'first.localSheet.startBtn')}
            </Button>
          </div>
        </div>
      </Overlay>

      {/* ================= OVERLAY: HELP & MODE COMPARISON ================= */}
      <Overlay open={sheet === 'guide'} onClose={() => setSheet(null)} title={t('first.guideSheet.title')} wide>
        <div className="stack gap-4">
          <div className="mobile-guide-cards">
            <div className="mobile-guide-step">
              <span className="mobile-guide-icon" aria-hidden><ServerCog size={16} /></span>
              <div className="stack gap-1">
                <strong>{t('first.landing.deployPrimary')}</strong>
                <p>{t('first.guideSheet.deployDesc')}</p>
              </div>
            </div>
            <div className="mobile-guide-step">
              <span className="mobile-guide-icon" aria-hidden><Cloud size={16} /></span>
              <div className="stack gap-1">
                <strong>{t('first.landing.connectExisting')}</strong>
                <p>{t('first.guideSheet.connectDesc')}</p>
              </div>
            </div>
            <div className="mobile-guide-step">
              <span className="mobile-guide-icon" aria-hidden><Laptop size={16} /></span>
              <div className="stack gap-1">
                <strong>{t('first.landing.localEdition')}</strong>
                <p>{t('first.guideSheet.localDesc')}</p>
              </div>
            </div>
          </div>
          <ServerSetupGuide defaultOpen defaultTab="installed" />
        </div>
      </Overlay>

      {/* ================= ROOT-LEVEL QUICK API & BOOTSTRAP AI AGENT MODALS ================= */}
      <QuickApiModal
        open={quickApiOpen}
        onClose={() => setQuickApiOpen(false)}
        onReadyApi={(info) => {
          setModelSaved(true)
          setModelSummary(info.model)
          setQuickApiOpen(false)
          setSetupAgentEngine('api')
          setSetupAgentOpen(true)
        }}
        onUseLocalCli={(cliId) => {
          setQuickApiOpen(false)
          setSetupAgentEngine('cli')
          setSetupAgentCliId(cliId)
          setSetupAgentOpen(true)
        }}
      />
      <SetupAgentModal
        open={setupAgentOpen}
        mode={setupAgentMode}
        engine={setupAgentEngine}
        cliId={setupAgentCliId}
        onClose={() => {
          setSetupAgentOpen(false)
          const pending = pendingSetupTargetRef.current
          if (pending) {
            pendingSetupTargetRef.current = null
            enterSetupStage(pending.mode, pending.checked)
          }
        }}
        onConnected={async (nextHub, nextMode) => {
          try {
            const checked = await checkServer(nextHub)
            docSync.reset()
            setHub(checked.hub)
            setMode(nextMode)
            setConnection(checked)
            patch({ version: 4, step: 3, mode: nextMode, serverUrl: checked.hub.url || '/' })
            pendingSetupTargetRef.current = { mode: nextMode, checked }
          } catch (e) {
            setError(errorCode(e))
          }
        }}
      />

      {assistantSession && (
        <section className="onb-assistant" role="dialog" aria-modal="true" aria-label={t('first.assistant.title')}>
          <header>
            <h2>{t('first.assistant.title')}</h2>
            <Button size="sm" onClick={() => setAssistantSession(null)}>{t('first.assistant.back')}</Button>
          </header>
          <Suspense fallback={<p className="settings-hint" style={{ padding: 20 }}>{t('first.busy')}</p>}>
            <AssistantChat param={assistantSession} go={(_p, id) => { if (id) setAssistantSession(id) }} />
          </Suspense>
        </section>
      )}
    </div>
  )
}
