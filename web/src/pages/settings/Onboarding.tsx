/**
 * First-run onboarding wizard (Desktop & Web):
 * - Desktop: 4 focused steps (1. Welcome & Look -> 2. Connect -> 3. AI & Agents [optional] -> 4. Daily Digest & Workspace).
 * - Web: 3 focused steps (1. Welcome & Look -> 2. Connect -> 3. Daily Digest & Workspace).
 * Designed for calm simplicity: smart defaults on every screen, at most one primary button per view,
 * real server-backed Daily Digest setup showcasing AnywhereAI's proactive workflow, and zero secret persistence in web storage.
 */
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, CalendarClock, Cloud, FolderOpen, Link2, ServerCog, SlidersHorizontal } from 'lucide-react'
import { AiMark, Check, FileText, Laptop, Plug, RefreshCw, X } from '../../ui/icons'
import { AutoGrowTextarea, Button, Pill, ScanCodeButton, Switch, TimeField, cx } from '../../ui'
import type { PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { PACKS, packById, packFolders } from '../../lib/presets'
import { getPrefs, setPrefs, usePrefs } from './prefs'
import { getHub, setHub, HubClient, isApiError, type HubConfig } from '../../lib/api'
import { checkServer, initializeDocuments, setupValue, type ScanAgent } from '../../lib/setup'
import { parseConnectionCode, exchangeConnectionCode, consumePendingConnectCode, subscribePendingConnectCode } from '../../lib/api/join'
import { errText } from '../../features/live/errors'
import { docSync } from '../../features/live/docSync'
import { AgentSetupChat } from './AgentSetupChat'
import { ServerSetupGuide } from './ServerSetupGuide'
import { ModelApiForm } from './ModelConfiguration'
import { QuickApiModal } from './QuickApiModal'
import { SetupAgentModal } from './SetupAgentModal'
import { AccentSwatchPicker, DAILY_TIME_PRESETS, ThemeModePicker } from './lookControls'
import { electronPet } from '../../lib/desktopPet'
import './settings.css'

const AssistantChat = lazy(() => import('../chat'))

type StorageKey = 'home' | 'vault' | 'workspace' | 'shellData'
type Location = { path: string } | string
interface StorageBridge {
  get(): Promise<{ ok: boolean; value?: { locations: Record<string, Location>; locked: StorageKey[] }; error?: { message: string } }>
  move(key: StorageKey): Promise<{ ok: boolean; error?: { message: string } }>
}
const storageBridge = () => (window as unknown as { aaStorage?: StorageBridge }).aaStorage

export type OnboardingScenario = 'install' | 'connect' | 'local'
type ConnectMethod = 'code' | 'manual'
type StepId = 'welcome' | 'connect' | 'ai' | 'personalize'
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

const defaultDeviceName = (lang: 'zh' | 'en') => {
  if (typeof navigator !== 'undefined') {
    if (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) return ''
    if (/Mac/i.test(navigator.userAgent)) return 'Mac'
  }
  return lang === 'zh' ? '我的电脑' : 'My computer'
}

export default function Onboarding({ go, onPause }: { go: (p: PageId, param?: string) => void; onPause?: () => void }) {
  const t = useT()
  const { lang, setLang, theme, setTheme, accent, setAccent } = useStore()
  const p = usePrefs()
  const bridge = window.aaSetup
  const desktop = Boolean(bridge)

  const steps: StepId[] = useMemo(
    () => (desktop ? ['welcome', 'connect', 'ai', 'personalize'] : ['welcome', 'connect', 'personalize']),
    [desktop],
  )
  const total = steps.length
  const initialIdx = p.onboardingDone || p.setup.version < 4
    ? 0
    : Math.min(Math.max(0, (p.setup.step || 1) - 1), total - 1)
  const [stepIdx, setStepIdx] = useState(initialIdx)
  const stepId: StepId = steps[stepIdx] ?? 'welcome'

  const [mode, setMode] = useState<'local' | 'remote'>(desktop ? (getHub() ? p.setup.mode : 'local') : 'remote')
  const [scenario, setScenario] = useState<OnboardingScenario>(() => {
    if (!desktop) return 'connect'
    if (getHub()) return p.setup.mode === 'remote' ? 'connect' : 'local'
    return 'install'
  })
  const [connectMethod, setConnectMethod] = useState<ConnectMethod>('code')
  const [allowInsecureHttp, setAllowInsecureHttp] = useState(false)
  const [serverUrl, setServerUrl] = useState(p.setup.serverUrl || getHub()?.url || (window.location.protocol.startsWith('http') ? '/' : ''))
  const [token, setToken] = useState('')
  const [code, setCode] = useState('')
  const [joinInput, setJoinInput] = useState('')
  const [deviceName, setDeviceName] = useState(() => defaultDeviceName(lang))
  const [connection, setConnection] = useState<{ hub: HubConfig; devices: number; documents: number; latencyMs?: number } | null>(null)

  const [modelSummary, setModelSummary] = useState('')
  const [modelSaved, setModelSaved] = useState(false)
  const [modelResult, setModelResult] = useState<number | null>(null)
  const [modelExpanded, setModelExpanded] = useState(false)
  const [returnToServerSetup, setReturnToServerSetup] = useState(false)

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
  const [done, setDone] = useState(false)
  const [doneMeta, setDoneMeta] = useState<{ created: number; totalDocs: number } | null>(null)
  const [paused, setPaused] = useState(false)
  const [assistantSession, setAssistantSession] = useState<string | null>(null)
  const [localQuickApiOpen, setLocalQuickApiOpen] = useState(false)
  const [localAgentOpen, setLocalAgentOpen] = useState(false)
  const [localAgentEngine, setLocalAgentEngine] = useState<'api' | 'cli'>('api')
  const [localAgentCliId, setLocalAgentCliId] = useState<'claude' | 'codex'>('claude')

  const root = useRef<HTMLDivElement>(null)
  const head = useRef<HTMLHeadingElement>(null)
  const deepLinkConnectRef = useRef(false)

  const patch = (v: Partial<typeof p.setup>) => setPrefs({ setup: { ...getPrefs().setup, ...v } })
  const act = async (fn: () => Promise<void>) => {
    setBusy(true); setError('')
    try { await fn() } catch (e) { setError(errorCode(e)) } finally { setBusy(false) }
  }
  const move = (nextIdx: number) => {
    const clamped = Math.min(Math.max(0, nextIdx), total - 1)
    if (stepId === 'ai' && clamped !== stepIdx && returnToServerSetup) setReturnToServerSetup(false)
    setStepIdx(clamped)
    patch({ version: 4, step: clamped + 1, mode, serverUrl })
    setError('')
  }

  // Consume deep-link / `?connect=` code when landing on Onboarding during cold start
  useEffect(() => {
    const applyPendingCode = (nextCode: string) => {
      deepLinkConnectRef.current = true
      const connectIdx = steps.indexOf('connect')
      setPaused(false)
      setDone(false)
      setMode('remote')
      setScenario('connect')
      setConnectMethod('code')
      setJoinInput(nextCode)
      setConnection(null)
      setError('')
      setStepIdx(connectIdx)
      patch({ version: 4, step: connectIdx + 1, mode: 'remote', serverUrl })
    }
    const initial = consumePendingConnectCode()
    if (initial) applyPendingCode(initial)
    return subscribePendingConnectCode(applyPendingCode)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { head.current?.focus() }, [stepIdx, done, paused])

  useEffect(() => {
    const el = root.current
    if (!el) return
    const trap = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return
      const f = Array.from(el.querySelectorAll<HTMLElement>('button, input, select, textarea, summary, [tabindex="0"]'))
        .filter((x) => !x.hasAttribute('disabled') && x.offsetParent !== null)
      if (!f.length) return
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f.at(-1)?.focus() }
      else if (!e.shiftKey && document.activeElement === f.at(-1)) { e.preventDefault(); f[0].focus() }
    }
    el.addEventListener('keydown', trap)
    return () => el.removeEventListener('keydown', trap)
  }, [])

  // Load existing connection / model status on mount
  useEffect(() => {
    let live = true
    const load = async () => {
      if (bridge) {
        const status = await setupValue(bridge.status())
        if (!live) return
        if (status.mode && !deepLinkConnectRef.current) {
          setMode(status.mode)
          setScenario(status.mode === 'remote' ? 'connect' : 'local')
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
    void load().catch(() => {
      if (!live) return
      if (stepIdx > 1) { setStepIdx(1); patch({ version: 4, step: 2 }) }
    })
    return () => { live = false }
  }, [])

  // Sync current server daily-digest schedule once connected (unless user already changed it here).
  // On a brand-new server (0 documents) whose untouched seed row is still off, keep the friendly default (ON · 22:30)
  // so first-time users immediately see and can one-tap adjust their daily digest schedule.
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
    if (stepId !== 'personalize' || !desktop) return
    const s = storageBridge()
    if (!s) return
    void s.get().then((r) => {
      if (r.ok) {
        setLocations(r.value?.locations ?? {})
        setLockedLocations(r.value?.locked ?? [])
      }
    }).catch(() => undefined)
  }, [stepId, desktop])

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
    if (stepId === 'ai' && desktop) void scan()
  }, [stepId, desktop])

  const selectScenario = (nextScenario: OnboardingScenario) => {
    const nextMode: 'local' | 'remote' = nextScenario === 'local' ? 'local' : 'remote'
    setScenario(nextScenario)
    setMode(nextMode)
    setError('')
    if (nextMode !== mode) setConnection(null)
    patch({ mode: nextMode })
  }

  const connect = () => act(async () => {
    let hub: HubConfig
    if (scenario === 'local') {
      if (!bridge) throw new Error('E_DESKTOP_REQUIRED')
      hub = (await setupValue(bridge.startLocal())).hub
    } else if (connectMethod === 'code' && joinInput.trim() !== '') {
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
    setConnection(checked)
    setToken(''); setCode(''); setJoinInput('')
    patch({ mode: scenario === 'local' ? 'local' : 'remote', serverUrl: checked.hub.url || '/' })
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

  const finish = () => act(async () => {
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
    if (checked.documents > 0) {
      setConnection(checked)
      setPrefs({ packApplied: true })
      setDoneMeta({ created: 0, totalDocs: checked.documents })
      setDone(true)
      return
    }
    const r = await initializeDocuments(checked.hub, p.pack, lang, p.setup.documentTypes)
    docSync.acceptCommitted(r.documents)
    setConnection({ ...checked, documents: r.documents.length })
    setPrefs({ packApplied: true })
    setDoneMeta({ created: r.created, totalDocs: r.documents.length })
    setDone(true)
  })

  const enter = () => {
    const cur = getPrefs()
    setPrefs({
      onboardingDone: true,
      guideDone: cur.onboardingDone ? cur.guideDone : false,
      desktopPet: { ...cur.desktopPet, enabled: petEnabled },
      setup: { ...cur.setup, version: 4, step: 1, dailyEnabled, dailyTime },
    })
    if (desktop) {
      void electronPet()?.configure({
        enabled: petEnabled,
        scale: cur.desktopPet.scale,
        autoSleep: cur.desktopPet.autoSleep,
        showProactivePill: cur.desktopPet.showProactivePill,
      })
    }
    go('today')
  }

  const proceedFromAi = () => act(async () => {
    if (bridge && selectedInstalledIds.length > 0 && !agentsEnabled) {
      await setupValue(bridge.enableAgents({ ids: selectedInstalledIds }))
      setAgentsEnabled(true)
      patch({ agentsDeferred: false })
    } else if (!selectedInstalledIds.length) {
      patch({ agentsDeferred: true })
    }
    if (!modelSaved && modelResult === null) patch({ modelDeferred: true })
    if (returnToServerSetup) {
      setReturnToServerSetup(false)
      setScenario('install')
      setMode('remote')
      move(steps.indexOf('connect'))
      return
    }
    move(stepIdx + 1)
  })

  const skipAi = () => {
    if (!modelSaved && modelResult === null) patch({ modelDeferred: true })
    if (!agentsEnabled) patch({ agentsDeferred: true })
    if (returnToServerSetup) {
      setReturnToServerSetup(false)
      setScenario('install')
      setMode('remote')
      move(steps.indexOf('connect'))
      return
    }
    move(stepIdx + 1)
  }

  const next = () => {
    if (stepId === 'personalize') { void finish(); return }
    if (stepId === 'ai') { void proceedFromAi(); return }
    move(stepIdx + 1)
  }

  const connected = Boolean(connection && (!desktop || p.setup.mode === mode))
  const canNext = !busy
    && (stepId !== 'connect' || connected)
    && (stepId !== 'personalize' || connection !== null)

  // Honor DESIGN.md Von Restorff rule: strictly one primary CTA visible per screen.
  const connectActionIsPrimary = stepId === 'connect' && !connected && scenario !== 'install'
  const footerNextVariant: 'primary' | 'secondary' = connectActionIsPrimary ? 'secondary' : 'primary'

  const stepMeta: Record<StepId, { label: string; title: string; sub: string }> = {
    welcome: { label: 'first.step.welcome', title: 'first.welcome.title', sub: 'first.welcome.sub' },
    connect: { label: 'first.step.connect', title: desktop ? 'first.connect.titleDesktop' : 'first.connect.titleWeb', sub: 'first.connect.sub' },
    ai: { label: 'first.step.ai', title: 'first.ai.title', sub: 'first.ai.sub' },
    personalize: {
      label: 'first.step.personalize',
      title: hasExistingDocs ? 'first.personalize.readyTitle' : 'first.personalize.title',
      sub: hasExistingDocs ? 'first.personalize.readySub' : 'first.personalize.sub',
    },
  }

  const titleKey = done ? 'first.done' : paused ? 'first.paused' : stepMeta[stepId].title
  const subKey = done ? 'first.done.sub' : paused ? 'first.paused.sub' : stepMeta[stepId].sub

  const humanError = (codeStr: string) => {
    if (codeStr === 'E_SECURE_STORAGE_UNAVAILABLE') return t('first.error.keychain')
    if (codeStr === 'E_CONNECTION_CODE') return t('first.join.invalid')
    return t('first.error', { code: errText(t, codeStr) })
  }

  const showModelForm = modelExpanded || (!modelSaved && (mode === 'local' || returnToServerSetup))
  const canJumpTo = (idx: number) => {
    if (busy || idx === stepIdx) return false
    if (idx < stepIdx) return true
    if (idx <= steps.indexOf('connect')) return true
    return connected
  }

  const handleCloseOrPause = () => {
    setToken(''); setCode('')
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

  const hasAdvancedOptions = !hasExistingDocs || (desktop && Object.keys(locations).length > 0)

  return (
    <div className="onb" ref={root} role="dialog" aria-modal="true" aria-label={t('onboarding.title')}>
      <div className="onb-top-bar">
        <header className="onb-top">
          <div className="row gap-2" style={{ alignItems: 'center' }}>
            <span className="onb-brand-mark" aria-hidden><AiMark size={15} strokeWidth={2} /></span>
            <strong className="onb-brand">AnywhereAI</strong>
          </div>
          {!done && !paused && (
            <nav className="onb-stepper" aria-label={t('onboarding.step', { n: stepIdx + 1, m: total })}>
              {steps.map((s, idx) => {
                const clickable = canJumpTo(idx)
                const isDone = idx < stepIdx || (s === 'connect' && connected && idx !== stepIdx)
                return (
                  <button
                    key={s}
                    type="button"
                    disabled={!clickable}
                    className={cx('onb-step-pill', idx === stepIdx && 'is-active', isDone && 'is-done', clickable && 'is-clickable')}
                    onClick={() => clickable && move(idx)}
                  >
                    <span className="onb-step-num">{isDone ? <Check size={11} strokeWidth={2.6} aria-hidden /> : idx + 1}</span>
                    <span>{t(stepMeta[s].label)}</span>
                  </button>
                )
              })}
            </nav>
          )}
          <div className="row gap-2" style={{ alignItems: 'center' }}>
            {stepId !== 'welcome' && (
              <div className="onb-lang-switch" role="group" aria-label={t('onboarding.s1.lang')}>
                <button type="button" className={cx(lang === 'zh' && 'is-on')} onClick={() => setLang('zh')}>中文</button>
                <button type="button" className={cx(lang === 'en' && 'is-on')} onClick={() => setLang('en')}>EN</button>
              </div>
            )}
            {!done && !paused && (
              <Button variant="ghost" size="sm" icon={p.onboardingDone ? X : undefined} disabled={busy} onClick={handleCloseOrPause}>
                {t(p.onboardingDone ? 'first.close' : 'first.pause')}
              </Button>
            )}
          </div>
        </header>
      </div>

      <main className="onb-main">
        <div className="onb-surface">
          <div className="onb-card">
            <section className="stack gap-5" aria-labelledby="onb-h">
              {/* Step header */}
              <div className={cx('onb-head', (stepId === 'welcome' || done) && 'is-hero')}>
                {done ? (
                  <span className="onb-check" aria-hidden><Check size={28} strokeWidth={2.2} /></span>
                ) : stepId === 'welcome' ? (
                  <span className="onb-hero-mark" aria-hidden><AiMark size={24} strokeWidth={1.85} /></span>
                ) : null}
                <div className="stack gap-1">
                  <h1 id="onb-h" ref={head} tabIndex={-1}>{t(titleKey)}</h1>
                  <p className="muted onb-sub">{t(subKey)}</p>
                </div>
              </div>

              {/* ================= Step 1: Welcome (Language + Appearance + Color Palette) ================= */}
              {!done && !paused && stepId === 'welcome' && (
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
                      <ThemeModePicker
                        label={t('settings.look.theme')}
                        value={theme}
                        onChange={setTheme}
                      />
                    </div>

                    <div className="onb-look-divider" />

                    <div className="stack gap-3">
                      <div className="row between gap-2 wrap" style={{ alignItems: 'baseline' }}>
                        <span className="onb-sec-label">{t('settings.look.accent')}</span>
                        <span className="settings-hint">{t('first.welcome.accentHint')}</span>
                      </div>
                      <AccentSwatchPicker
                        label={t('settings.look.accent')}
                        value={accent}
                        onChange={setAccent}
                      />
                    </div>

                    {/* Subtle live workspace preview reflecting chosen language, theme, and color immediately */}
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

              {/* ================= Step 2: Connect Server (3 explicit scenarios) ================= */}
              {!done && !paused && stepId === 'connect' && (
                <div className="stack gap-4">
                  <div
                    className={cx('onb-mode-grid', desktop && 'is-three')}
                    role="radiogroup"
                    aria-label={t('first.review.connection')}
                  >
                    {(desktop
                      ? (['install', 'connect', 'local'] as const)
                      : (['connect', 'install'] as const)
                    ).map((sc) => {
                      const active = scenario === sc
                      const Icon = sc === 'install' ? ServerCog : sc === 'connect' ? Cloud : Laptop
                      return (
                        <label key={sc} className={cx('onb-pack', active && 'is-on')}>
                          <input
                            type="radio"
                            name="deployment-scenario"
                            checked={active}
                            disabled={busy}
                            onChange={() => selectScenario(sc)}
                          />
                          <div className="row between gap-2" style={{ alignItems: 'center' }}>
                            <div className="row gap-2" style={{ alignItems: 'center' }}>
                              <Icon size={16} aria-hidden />
                              <strong>{t(`first.scenario.${sc}.title`)}</strong>
                            </div>
                            <Pill tone={sc === 'install' ? 'accent' : undefined}>
                              {t(`first.scenario.${sc}.badge`)}
                            </Pill>
                          </div>
                          <span className="muted">{t(`first.scenario.${sc}.sub`)}</span>
                        </label>
                      )
                    })}
                  </div>

                  {/* Scenario 1: Have a server, NOT installed yet -> Conversational AI Agent (zero forms by default) */}
                  {scenario === 'install' && (
                    <div className="stack gap-3 onb-server-card">
                      <AgentSetupChat
                        go={go}
                        onOpenAssistant={(sid) => setAssistantSession(sid)}
                        onConfigureModel={desktop ? () => {
                          setReturnToServerSetup(true)
                          setModelExpanded(true)
                          move(steps.indexOf('ai'))
                        } : undefined}
                        onConnected={async (nextHub, verified) => {
                          try {
                            const checked = verified
                              ? { hub: nextHub, ...verified }
                              : await checkServer(nextHub)
                            setHub(checked.hub)
                            setConnection(checked)
                            patch({ mode: 'remote', serverUrl: checked.hub.url || '/' })
                          } catch (e) {
                            setError(errorCode(e))
                          }
                        }}
                      />
                    </div>
                  )}

                  {/* Scenario 2: Already installed server -> Connect directly (Code/QR OR Manual URL+Token) */}
                  {scenario === 'connect' && (
                    <div className="stack gap-3 onb-server-card">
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
                            <div className="row gap-2" style={{ alignItems: 'center' }}>
                              <Link2 size={16} aria-hidden />
                              <strong>{t('live.server.join.title')}</strong>
                              <Pill tone="accent">{t('live.server.recommended')}</Pill>
                            </div>
                            <ScanCodeButton disabled={busy} onResult={(value) => { setJoinInput(value); setConnection(null) }} />
                          </div>
                          <div>
                            <label className="field-label" htmlFor="setup-join">{t('first.join.label')}</label>
                            <AutoGrowTextarea
                              className="textarea"
                              id="setup-join"
                              minRows={2}
                              value={joinInput}
                              disabled={busy}
                              placeholder={t('first.join.placeholder')}
                              onChange={(e) => { setJoinInput(e.target.value); setConnection(null) }}
                            />
                            <p className="settings-hint">{t('first.join.hint')}</p>
                          </div>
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
                              onChange={(e) => { setServerUrl(e.target.value); setConnection(null) }}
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
                              onChange={(e) => { setToken(e.target.value); setConnection(null) }}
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

                      <div className="row gap-2 wrap between" style={{ alignItems: 'center' }}>
                        <Button variant="ghost" size="sm" icon={AiMark} onClick={() => selectScenario('install')}>
                          {t('first.join.agent')}
                        </Button>
                        <Button
                          variant={connected ? 'ghost' : 'primary'}
                          icon={Plug}
                          disabled={busy}
                          onClick={() => void connect()}
                        >
                          {t(busy ? 'first.busy' : 'first.server.connect')}
                        </Button>
                      </div>

                      <ServerSetupGuide defaultTab="installed" tabs={['installed', 'credentials', 'ssh', 'prereqs']} />
                    </div>
                  )}

                  {/* Scenario 3 (Desktop): Local all-in-one mode (one-click start OR guided by Setup Agent) */}
                  {scenario === 'local' && desktop && (
                    <div className="onb-server-card stack gap-3">
                      <div className="row between gap-3 wrap" style={{ alignItems: 'center' }}>
                        <div className="stack gap-1 grow">
                          <strong>{t('first.local.readyCardTitle')}</strong>
                          <span className="settings-hint">{t('first.local.startHint')}</span>
                        </div>
                        <div className="row gap-2 wrap">
                          <Button
                            variant="secondary"
                            size="sm"
                            icon={AiMark}
                            disabled={busy}
                            onClick={() => {
                              if (modelSaved) {
                                setLocalAgentEngine('api')
                                setLocalAgentOpen(true)
                              } else {
                                setLocalQuickApiOpen(true)
                              }
                            }}
                          >
                            {t('first.local.agentBtn')}
                          </Button>
                          <Button variant={connected ? 'ghost' : 'primary'} disabled={busy} onClick={() => void connect()}>
                            {t(busy ? 'first.busy' : connected ? 'first.local.recheck' : 'first.server.start')}
                          </Button>
                        </div>
                      </div>
                      <QuickApiModal
                        open={localQuickApiOpen}
                        onClose={() => setLocalQuickApiOpen(false)}
                        onReadyApi={(info) => {
                          setModelSaved(true)
                          setModelSummary(info.model)
                          setLocalQuickApiOpen(false)
                          setLocalAgentEngine('api')
                          setLocalAgentOpen(true)
                        }}
                        onUseLocalCli={(cliId) => {
                          setLocalQuickApiOpen(false)
                          setLocalAgentEngine('cli')
                          setLocalAgentCliId(cliId)
                          setLocalAgentOpen(true)
                        }}
                      />
                      <SetupAgentModal
                        open={localAgentOpen}
                        mode="setup-local"
                        engine={localAgentEngine}
                        cliId={localAgentCliId}
                        onClose={() => setLocalAgentOpen(false)}
                        onConnected={async (nextHub) => {
                          try {
                            const checked = await checkServer(nextHub)
                            docSync.reset()
                            setHub(checked.hub)
                            setConnection(checked)
                            patch({ mode: 'local', serverUrl: checked.hub.url || '/' })
                          } catch (e) {
                            setError(errorCode(e))
                          }
                        }}
                      />
                    </div>
                  )}

                  {/* Explicit verified connectivity bar */}
                  {connection && (
                    <div className="onb-connected-bar" role="status">
                      <Check size={16} aria-hidden />
                      <span>
                        {t('first.server.okVerified', {
                          url: connection.hub.url || (typeof window !== 'undefined' ? window.location.origin : 'local'),
                          ms: connection.latencyMs ?? 1,
                          n: connection.devices,
                          m: connection.documents,
                        })}
                      </span>
                    </div>
                  )}

                  {!desktop && <p className="settings-hint">{t('first.browser')}</p>}
                </div>
              )}

              {/* ================= Step 3 (Desktop): Local Agents + Optional Model API ================= */}
              {!done && !paused && stepId === 'ai' && (
                <div className="stack gap-4">
                  {returnToServerSetup && (
                    <div className="onb-tip-bar">
                      <AiMark size={15} aria-hidden />
                      <span className="grow">{t('first.ai.returnHint')}</span>
                      {modelSaved && (
                        <Button size="sm" variant="secondary" onClick={() => {
                          setReturnToServerSetup(false)
                          setScenario('install')
                          setMode('remote')
                          move(steps.indexOf('connect'))
                        }}>
                          {t('first.ai.returnNow')}
                        </Button>
                      )}
                    </div>
                  )}

                  {/* Local CLI Agents */}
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

                  {/* Model API for bundled DSH */}
                  <div className="onb-server-card stack gap-3">
                    <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                      <div className="stack gap-1 grow">
                        <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                          <strong>{t('first.model.title')}</strong>
                          {modelSaved && <Pill tone="ok">{modelSummary || t('settings.prov.status.ok')}</Pill>}
                        </div>
                        <span className="settings-hint">{t('first.ai.modelSub')}</span>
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
                </div>
              )}

              {/* ================= Final Step: Daily Report Showcase + Workspace ================= */}
              {!done && !paused && stepId === 'personalize' && (
                <div className="stack gap-4">
                  {/* Daily Digest Feature Showcase & Quick Schedule */}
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
                      <Switch
                        checked={dailyEnabled}
                        onChange={updateDailyEnabled}
                        label={t('first.daily.title')}
                      />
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

                    {/* Calm 3-point platform capability showcase */}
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

                  {/* Desktop Pet first-run choice (Desktop Electron app only) */}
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
                        <Switch
                          checked={petEnabled}
                          onChange={updatePetEnabled}
                          label={t('first.pet.title')}
                        />
                      </div>
                      <p className="onb-digest-foot">
                        {petEnabled ? t('first.pet.onFoot') : t('first.pet.offFoot')}
                      </p>
                    </div>
                  )}

                  {/* Workspace: preserve existing docs or pick starter layout */}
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

              {/* ================= Done Summary ================= */}
              {done && (
                <div className="stack gap-4">
                  <dl className="onb-summary-grid">
                    <div>
                      <dt>{t('first.done.look')}</dt>
                      <dd>{`${t(`settings.look.theme.${theme}`)} · ${t(`settings.look.accent.${accent}`)} · ${lang === 'zh' ? '中文' : 'English'}`}</dd>
                    </div>
                    <div>
                      <dt>{t('first.done.daily')}</dt>
                      <dd>{dailyEnabled ? t('first.done.dailyAt', { time: dailyTime }) : t('first.done.dailyOff')}</dd>
                    </div>
                    {desktop && (
                      <div>
                        <dt>{t('first.done.pet')}</dt>
                        <dd>{petEnabled ? t('first.done.petOn') : t('first.done.petOff')}</dd>
                      </div>
                    )}
                    <div>
                      <dt>{t('first.done.workspace')}</dt>
                      <dd>
                        {doneMeta && doneMeta.created > 0
                          ? t('first.done.workspaceCreated', { pack: packById(p.pack)?.name[lang] ?? p.pack, n: doneMeta.totalDocs })
                          : t('first.done.workspaceExisting', { n: doneMeta?.totalDocs ?? connection?.documents ?? 0 })}
                      </dd>
                    </div>
                  </dl>
                  <p className="settings-hint">{t('first.done.tip')}</p>
                </div>
              )}

              {error && <p className="onb-result is-bad" role="alert">{humanError(error)}</p>}
            </section>
          </div>

          <footer className="onb-foot">
            {done ? (
              <Button variant="primary" size="lg" block onClick={enter}>{t('first.done.go')}</Button>
            ) : paused ? (
              <Button variant="primary" size="lg" block onClick={() => setPaused(false)}>{t('first.continue')}</Button>
            ) : (
              <>
                <Button key={stepId} variant={footerNextVariant} size="lg" className="onb-main-btn" disabled={!canNext} onClick={next}>
                  {t(
                    busy
                      ? 'first.busy'
                      : stepId === 'welcome'
                        ? 'first.welcome.start'
                        : stepId === 'personalize'
                          ? (hasExistingDocs ? 'first.personalize.saveEnter' : 'first.finish')
                          : 'onboarding.next',
                  )}
                </Button>
                <div className="onb-sec">
                  {stepIdx > 0 ? (
                    <Button variant="ghost" size="lg" icon={ArrowLeft} disabled={busy} onClick={() => { if (stepId === 'ai') setReturnToServerSetup(false); move(stepIdx - 1) }}>
                      {t('onboarding.back')}
                    </Button>
                  ) : (
                    <span className="settings-hint onb-foot-note">{t('first.welcome.footnote')}</span>
                  )}
                  {stepId === 'ai' && (
                    <Button variant="ghost" disabled={busy} onClick={skipAi}>
                      {t('onboarding.later')}
                    </Button>
                  )}
                </div>
              </>
            )}
          </footer>
        </div>
      </main>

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
