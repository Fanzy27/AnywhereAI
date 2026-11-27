/**
 * Real first-run onboarding wizard:
 * - Desktop: 4 focused steps (1. Model API [activates bundled DSH, skippable if joining via code] -> 2. Connect / Agent Server Setup -> 3. Local Agents [optional] -> 4. Workspace & Finish).
 * - Web browser: 2 focused steps (1. Connect -> 2. Workspace & Finish) — skips desktop-only dead steps.
 * Secrets stay in transient inputs or the desktop main process.
 */
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Cloud, FolderOpen, Link2 } from 'lucide-react'
import { Check, Laptop, Plug, RefreshCw, AiMark } from '../../ui/icons'
import { Button, Pill, ScanCodeButton, cx } from '../../ui'
import type { PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { PACKS, packById, packFolders } from '../../lib/presets'
import { getPrefs, setPrefs, usePrefs } from './prefs'
import { getHub, setHub, HubClient, isApiError, type HubConfig } from '../../lib/api'
import { checkServer, initializeDocuments, setupValue, type ScanAgent } from '../../lib/setup'
import { parseConnectionCode, exchangeConnectionCode } from '../../lib/api/join'
import { errText } from '../../features/live/errors'
import { docSync } from '../../features/live/docSync'
import { AgentSetupChat } from './AgentSetupChat'
import { ModelApiForm } from './ModelConfiguration'
import './settings.css'

const AssistantChat = lazy(() => import('../chat'))

type StorageKey = 'home' | 'vault' | 'workspace' | 'shellData'
type Location = { path: string } | string
interface StorageBridge {
  get(): Promise<{ ok: boolean; value?: { locations: Record<string, Location>; locked: StorageKey[] }; error?: { message: string } }>
  move(key: StorageKey): Promise<{ ok: boolean; error?: { message: string } }>
}
const storageBridge = () => (window as unknown as { aaStorage?: StorageBridge }).aaStorage

type StepId = 'connect' | 'model' | 'agents' | 'workspace'
const DOC_TYPES = ['project', 'daily', 'note', 'tasks', 'paper', 'person'] as const
const errorCode = (e: unknown) => isApiError(e) ? e.code : e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_SETUP_FAILED'

const defaultDeviceName = (lang: 'zh' | 'en') => {
  if (typeof navigator !== 'undefined') {
    if (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) return ''
    if (/Mac/i.test(navigator.userAgent)) return 'Mac'
  }
  return lang === 'zh' ? '我的电脑' : 'My computer'
}

export default function Onboarding({ go, onPause }: { go: (p: PageId, param?: string) => void; onPause?: () => void }) {
  const t = useT()
  const { lang, setLang } = useStore()
  const p = usePrefs()
  const bridge = window.aaSetup
  const desktop = Boolean(bridge)

  const steps: StepId[] = useMemo(
    () => (desktop ? ['model', 'connect', 'agents', 'workspace'] : ['connect', 'workspace']),
    [desktop],
  )
  const total = steps.length
  const initialIdx = p.onboardingDone ? 0 : Math.min(Math.max(0, (p.setup.step || 1) - 1), total - 1)
  const [stepIdx, setStepIdx] = useState(initialIdx)
  const stepId: StepId = steps[stepIdx] ?? 'connect'

  const [mode, setMode] = useState<'local' | 'remote'>(desktop ? (getHub() ? p.setup.mode : 'local') : 'remote')
  const [serverUrl, setServerUrl] = useState(p.setup.serverUrl || getHub()?.url || (window.location.protocol.startsWith('http') ? '/' : ''))
  const [token, setToken] = useState('')
  const [code, setCode] = useState('')
  const [joinInput, setJoinInput] = useState('')
  const [deviceName, setDeviceName] = useState(() => defaultDeviceName(lang))
  const [connection, setConnection] = useState<{ hub: HubConfig; devices: number; documents: number } | null>(null)

  const [modelSummary, setModelSummary] = useState('')
  const [modelSaved, setModelSaved] = useState(false)
  const [modelResult, setModelResult] = useState<number | null>(null)

  const [agents, setAgents] = useState<ScanAgent[]>([])
  const [enabled, setEnabled] = useState(false)

  const [locations, setLocations] = useState<Record<string, Location>>({})
  const [lockedLocations, setLockedLocations] = useState<StorageKey[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [approved, setApproved] = useState(false)
  const [done, setDone] = useState(false)
  const [paused, setPaused] = useState(false)
  const [agentSetupOpen, setAgentSetupOpen] = useState(false)
  const [assistantSession, setAssistantSession] = useState<string | null>(null)

  const root = useRef<HTMLDivElement>(null)
  const head = useRef<HTMLHeadingElement>(null)

  const patch = (v: Partial<typeof p.setup>) => setPrefs({ setup: { ...getPrefs().setup, ...v } })
  const act = async (fn: () => Promise<void>) => {
    setBusy(true); setError('')
    try { await fn() } catch (e) { setError(errorCode(e)) } finally { setBusy(false) }
  }
  const move = (nextIdx: number) => {
    const clamped = Math.min(Math.max(0, nextIdx), total - 1)
    setStepIdx(clamped)
    patch({ version: 3, step: clamped + 1, mode, serverUrl })
    setError('')
  }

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

  useEffect(() => {
    let live = true
    const load = async () => {
      if (bridge) {
        const status = await setupValue(bridge.status())
        if (!live) return
        if (status.mode) { setMode(status.mode); patch({ mode: status.mode }) }
        if (status.hub) {
          setHub(status.hub)
          const checked = await checkServer(status.hub)
          if (live) setConnection(checked)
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
    void load().catch((e) => {
      if (!live) return
      setError(errorCode(e))
      if (stepIdx > 0) { setStepIdx(0); patch({ step: 1 }) }
    })
    return () => { live = false }
  }, [])

  useEffect(() => {
    if (stepId !== 'workspace' || !desktop) return
    const s = storageBridge()
    if (!s) return
    void s.get().then((r) => {
      if (r.ok) {
        setLocations(r.value?.locations ?? {})
        setLockedLocations(r.value?.locked ?? [])
      }
    }).catch(() => undefined)
  }, [stepId, desktop])

  const scan = () => act(async () => {
    if (bridge) {
      const list = await setupValue(bridge.scanAgents())
      setAgents(list)
      if (!getPrefs().setup.selectedAgents.length) patch({ selectedAgents: list.filter((a) => a.installed).map((a) => a.id) })
    } else if (connection) {
      await new HubClient({ hub: () => connection.hub }).get<{ agents: unknown[] }>('/api/v1/agents')
    }
  })
  useEffect(() => { if (stepId === 'agents') void scan() }, [stepId])

  const connect = () => act(async () => {
    let hub: HubConfig
    if (mode === 'local') {
      if (!bridge) throw new Error('E_DESKTOP_REQUIRED')
      hub = (await setupValue(bridge.startLocal())).hub
    } else if (joinInput.trim() !== '') {
      const parsed = parseConnectionCode(joinInput, serverUrl || (window.location.protocol.startsWith('http') ? window.location.origin : undefined))
      if (parsed === null) throw new Error('E_CONNECTION_CODE')
      if (bridge) {
        if (!bridge.joinRemote) throw new Error('E_DESKTOP_REQUIRED')
        hub = (await setupValue(bridge.joinRemote({ url: parsed.url, code: parsed.code, deviceName: deviceName.trim() || undefined }))).hub
      } else {
        const joined = await exchangeConnectionCode(parsed, { deviceName: deviceName.trim() || undefined, appVersion: '0.1.0' })
        hub = { url: parsed.url, token: joined.clientToken ?? joined.deviceToken }
        setHub(hub)
      }
    } else {
      const candidate = { url: serverUrl, token: token || getHub()?.token || '' }
      if (!candidate.url.trim() || !candidate.token.trim()) throw new Error('E_VALIDATION')
      if (bridge) hub = (await setupValue(bridge.connectRemote({ url: candidate.url, clientToken: candidate.token, ...(code.trim() ? { pairingCode: code.trim() } : {}) }))).hub
      else hub = candidate
    }
    const checked = await checkServer(hub)
    setHub(checked.hub)
    setConnection(checked)
    setToken(''); setCode(''); setJoinInput('')
    patch({ mode, serverUrl: checked.hub.url || '/' })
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
      if (status.hub) { setHub(status.hub); setConnection(await checkServer(status.hub)) }
    } catch { /* non-fatal; user can still connect in step 2 */ }
  }

  const addAgents = () => act(async () => {
    if (!bridge) throw new Error('E_DESKTOP_REQUIRED')
    await setupValue(bridge.enableAgents({ ids: getPrefs().setup.selectedAgents }))
    setEnabled(true); patch({ agentsDeferred: false })
  })

  const hasExistingDocs = Boolean(connection && connection.documents > 0)

  const finish = () => act(async () => {
    if (!connection) throw new Error('E_CONNECTION_REQUIRED')
    const checked = await checkServer(connection.hub)
    if (checked.documents > 0) {
      setConnection(checked)
      setPrefs({ packApplied: true, onboardingDone: true, setup: { ...getPrefs().setup, step: 1 } })
      go('today')
      return
    }
    if (!approved) throw new Error('E_APPROVAL_REQUIRED')
    const r = await initializeDocuments(checked.hub, p.pack, lang, p.setup.documentTypes)
    docSync.acceptCommitted(r.documents)
    setConnection({ ...checked, documents: r.documents.length })
    setPrefs({ packApplied: true })
    setDone(true)
  })

  const enter = () => {
    setPrefs({ onboardingDone: true, setup: { ...getPrefs().setup, step: 1 } })
    go('today')
  }

  const next = () => {
    if (stepId === 'workspace') { void finish(); return }
    if (stepId === 'model' && modelResult === null && !modelSaved) patch({ modelDeferred: true })
    if (stepId === 'agents' && !enabled) patch({ agentsDeferred: true })
    move(stepIdx + 1)
  }

  const connected = Boolean(connection && (!desktop || p.setup.mode === mode))
  const canNext = !busy
    && (stepId !== 'model' || modelSaved || modelResult !== null)
    && (stepId !== 'connect' || connected)
    && (stepId !== 'workspace' || (connection !== null && (hasExistingDocs || approved)))

  const stepMeta: Record<StepId, { label: string; title: string; sub: string }> = {
    connect: { label: 'first.step.connect', title: stepIdx === 0 ? 'first.title' : 'first.step.connect', sub: 'first.connect.sub' },
    model: { label: 'first.step.model', title: 'first.model.title', sub: 'first.model.sub' },
    agents: { label: 'first.step.agents', title: 'first.agents.title', sub: 'first.agents.sub' },
    workspace: { label: 'first.step.workspace', title: hasExistingDocs ? 'first.workspace.readyTitle' : 'first.docs.title', sub: hasExistingDocs ? 'first.workspace.readySub' : 'first.docs.sub' },
  }

  const titleKey = done ? 'first.done' : paused ? 'first.paused' : stepMeta[stepId].title
  const subKey = done ? 'first.done.sub' : paused ? 'first.paused.sub' : stepMeta[stepId].sub

  const humanError = (codeStr: string) => {
    if (codeStr === 'E_SECURE_STORAGE_UNAVAILABLE') return t('first.error.keychain')
    if (codeStr === 'E_CONNECTION_CODE') return t('first.join.invalid')
    return t('first.error', { code: errText(t, codeStr) })
  }

  return (
    <div className="onb" ref={root} role="dialog" aria-modal="true" aria-label={t('onboarding.title')}>
      <header className="onb-top">
        <div className="row gap-2" style={{ alignItems: 'center' }}>
          <span className="onb-brand-mark" aria-hidden><AiMark size={15} strokeWidth={2} /></span>
          <strong className="onb-brand">AnywhereAI</strong>
        </div>
        {!done && !paused && (
          <nav className="onb-stepper" aria-label={t('onboarding.step', { n: stepIdx + 1, m: total })}>
            {steps.map((s, idx) => (
              <span key={s} className={cx('onb-step-pill', idx === stepIdx && 'is-active', idx < stepIdx && 'is-done')}>
                <span className="onb-step-num">{idx < stepIdx ? <Check size={12} strokeWidth={2.5} aria-hidden /> : idx + 1}</span>
                <span>{t(stepMeta[s].label)}</span>
              </span>
            ))}
          </nav>
        )}
        <div className="row gap-2" style={{ alignItems: 'center' }}>
          <div className="onb-lang-switch" role="group" aria-label={t('onboarding.s1.lang')}>
            <button type="button" className={cx(lang === 'zh' && 'is-on')} onClick={() => setLang('zh')}>中文</button>
            <button type="button" className={cx(lang === 'en' && 'is-on')} onClick={() => setLang('en')}>EN</button>
          </div>
          {!done && !paused && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setToken(''); setCode(''); if (onPause) onPause(); else setPaused(true) }}>
              {t('first.pause')}
            </Button>
          )}
        </div>
      </header>

      <main className="onb-main">
        <div className="onb-card">
          <section className="stack gap-4" aria-labelledby="onb-h">
            {done && <span className="onb-check"><Check size={30} /></span>}
            <div className="stack gap-1">
              <h1 id="onb-h" ref={head} tabIndex={-1}>{t(titleKey)}</h1>
              <p className="muted">{t(subKey)}</p>
            </div>

            {/* Step 1: Connect */}
            {!done && !paused && stepId === 'connect' && (
              <>
                {desktop && (
                  <div className="onb-mode-grid" role="radiogroup" aria-label={t('first.review.connection')}>
                    {(['local', 'remote'] as const).map((m) => (
                      <label key={m} className={cx('onb-pack', mode === m && 'is-on')}>
                        <input
                          type="radio"
                          name="deployment"
                          checked={mode === m}
                          disabled={busy}
                          onChange={() => { setMode(m); setConnection(null); patch({ mode: m }) }}
                        />
                        <div className="row gap-2" style={{ alignItems: 'center' }}>
                          {m === 'local' ? <Laptop size={16} aria-hidden /> : <Cloud size={16} aria-hidden />}
                          <strong>{t('first.' + m)}</strong>
                        </div>
                        <span className="muted">{t('first.' + m + '.sub')}</span>
                        {m === 'local' && <span className="settings-hint">{t('first.local.note')}</span>}
                      </label>
                    ))}
                  </div>
                )}

                {mode === 'remote' && (
                  <div className="stack gap-3 onb-server-card">
                    {agentSetupOpen ? (
                      <>
                        <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                          <div className="row gap-2" style={{ alignItems: 'center' }}>
                            <AiMark size={16} aria-hidden />
                            <strong>{t('live.server.agent.title')}</strong>
                          </div>
                          <Button variant="ghost" size="sm" icon={ArrowLeft} onClick={() => setAgentSetupOpen(false)}>
                            {t('serverSetup.backToCode')}
                          </Button>
                        </div>
                        <AgentSetupChat
                          go={go}
                          onOpenAssistant={(sid) => setAssistantSession(sid)}
                          onConfigureModel={desktop ? () => move(steps.indexOf('model')) : undefined}
                          onConnected={async (nextHub) => {
                            try {
                              const checked = await checkServer(nextHub)
                              setHub(checked.hub)
                              setConnection(checked)
                              patch({ mode: 'remote', serverUrl: checked.hub.url || '/' })
                            } catch (e) {
                              setError(errorCode(e))
                            }
                          }}
                        />
                      </>
                    ) : (
                      <>
                        <div className="row gap-2" style={{ alignItems: 'center' }}>
                          <Link2 size={16} aria-hidden />
                          <strong>{t('live.server.join.title')}</strong>
                          <Pill tone="accent">{t('live.server.recommended')}</Pill>
                        </div>
                        <div>
                          <label className="field-label" htmlFor="setup-join">{t('first.join.label')}</label>
                          <textarea
                            className="textarea"
                            id="setup-join"
                            rows={2}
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
                          <p className="settings-hint">{t('first.join.deviceNameHint')}</p>
                        </div>
                        <div className="row gap-2 wrap between" style={{ alignItems: 'center' }}>
                          <div className="row gap-2 wrap">
                            <ScanCodeButton disabled={busy} onResult={(value) => { setJoinInput(value); setConnection(null) }} />
                            <Button variant="ghost" size="sm" icon={AiMark} onClick={() => setAgentSetupOpen(true)}>
                              {t('first.join.agent')}
                            </Button>
                          </div>
                          <Button variant={connected ? 'ghost' : 'primary'} icon={Plug} disabled={busy} onClick={() => void connect()}>
                            {t(busy ? 'first.busy' : 'first.server.connect')}
                          </Button>
                        </div>

                        <details className="agent-setup-help">
                          <summary className="settings-hint">{t('first.join.advanced')}</summary>
                          <div className="stack gap-2" style={{ marginTop: 10 }}>
                            <div>
                              <label className="field-label" htmlFor="setup-url">{t('first.server.url')}</label>
                              <input className="input" id="setup-url" value={serverUrl} onChange={(e) => { setServerUrl(e.target.value); setConnection(null) }} inputMode="url" placeholder="https://hub.example.com" />
                            </div>
                            <div>
                              <label className="field-label" htmlFor="setup-token">{t('first.server.token')}</label>
                              <input className="input" id="setup-token" type="password" autoComplete="off" value={token} onChange={(e) => { setToken(e.target.value); setConnection(null) }} />
                              <p className="settings-hint">{t('first.server.token.hint')}</p>
                            </div>
                            {desktop && (
                              <div>
                                <label className="field-label" htmlFor="setup-code">{t('first.server.code')}</label>
                                <input className="input" id="setup-code" type="password" autoComplete="off" value={code} onChange={(e) => setCode(e.target.value)} />
                              </div>
                            )}
                            <div className="row" style={{ justifyContent: 'flex-end' }}>
                              <Button size="sm" disabled={busy} onClick={() => void connect()}>{t(busy ? 'first.busy' : 'first.server.connect')}</Button>
                            </div>
                          </div>
                        </details>
                      </>
                    )}
                  </div>
                )}

                {mode === 'local' && (
                  <div className="onb-server-card row between gap-3 wrap" style={{ alignItems: 'center' }}>
                    <span className="settings-hint grow">{t('first.local.startHint')}</span>
                    <Button variant={connected ? 'ghost' : 'primary'} disabled={busy} onClick={() => void connect()}>
                      {t(busy ? 'first.busy' : 'first.server.start')}
                    </Button>
                  </div>
                )}

                {connection && (
                  <div className="onb-connected-bar" role="status">
                    <Check size={16} aria-hidden />
                    <span>{t('first.server.ok', { n: connection.devices, m: connection.documents })}</span>
                  </div>
                )}

                {!desktop && <p className="settings-hint">{t('first.browser')}</p>}
              </>
            )}

            {/* Step 1 (Desktop): Model API + multi-model selection */}
            {!done && !paused && stepId === 'model' && (
              <div className="onb-server-card">
                <ModelApiForm
                  idPrefix="setup-api"
                  onStatusLoaded={(s) => {
                    if (s.configured) {
                      setModelSaved(true)
                      setModelSummary(s.models.length > 1 ? `${s.model} (+${s.models.length - 1})` : s.model)
                    }
                  }}
                  onConfigured={handleModelConfigured}
                />
              </div>
            )}

            {/* Step 3 (Desktop): Local Agents */}
            {!done && !paused && stepId === 'agents' && (
              <>
                <div className="onb-packs">
                  {agents.map((a) => (
                    <label key={a.id} className={cx('onb-agent', !a.installed && 'is-disabled')}>
                      <input
                        type="checkbox"
                        disabled={!a.installed || busy}
                        checked={p.setup.selectedAgents.includes(a.id)}
                        onChange={(e) => patch({ selectedAgents: e.target.checked ? [...p.setup.selectedAgents, a.id] : p.setup.selectedAgents.filter((id) => id !== a.id) })}
                      />
                      <span className="grow stack">
                        <strong>{a.name}</strong>
                        <span className="settings-hint">{a.installed ? a.version || t('first.agents.detected') : t('first.agents.install')}</span>
                        {a.path && <code>{a.path}</code>}
                      </span>
                    </label>
                  ))}
                </div>
                <div className="row gap-2 wrap">
                  <Button icon={RefreshCw} disabled={busy} onClick={() => void scan()}>{t('first.agents.scan')}</Button>
                  <Button variant="primary" disabled={busy || !p.setup.selectedAgents.length} onClick={() => void addAgents()}>{t('first.agents.add')}</Button>
                </div>
                {enabled && <p className="onb-result is-ok"><Check size={16} />{t('first.agents.connected', { n: p.setup.selectedAgents.length })}</p>}
                <p className="settings-hint">{t('first.agents.none')}</p>
              </>
            )}

            {/* Final Step: Workspace & Confirmation */}
            {!done && !paused && stepId === 'workspace' && (
              <>
                <dl className="onb-review">
                  <dt>{t('first.review.connection')}</dt>
                  <dd>
                    {t('first.' + mode)} <Pill tone="ok">{t('first.review.verified')}</Pill>
                    <code>{connection?.hub.url || window.location.origin}</code>
                  </dd>
                  {desktop && (
                    <>
                      <dt>{t('first.review.api')}</dt>
                      <dd>{modelResult !== null || modelSaved ? modelSummary : t('first.review.pending')}</dd>
                      <dt>{t('first.review.agents')}</dt>
                      <dd>{enabled ? agents.filter((a) => p.setup.selectedAgents.includes(a.id)).map((a) => a.name).join(', ') : t('first.review.pending')}</dd>
                    </>
                  )}
                  <dt>{t('first.review.docs')}</dt>
                  <dd>{hasExistingDocs ? t('first.docs.existing', { n: connection!.documents }) : packById(p.pack)?.name[lang]}</dd>
                </dl>

                {!hasExistingDocs && (
                  <>
                    <div className="onb-packs" role="radiogroup" aria-label={t('onboarding.s1.pack')}>
                      {PACKS.map((pack) => (
                        <label key={pack.id} className={cx('onb-pack', p.pack === pack.id && 'is-on')}>
                          <input type="radio" name="setup-pack" checked={p.pack === pack.id} onChange={() => setPrefs({ pack: pack.id })} />
                          <strong>{pack.name[lang]}</strong>
                          <span className="muted">{pack.description[lang]}</span>
                          <span className="onb-tree">{packFolders(pack).map((d) => <code key={d}>{d}/</code>)}</span>
                        </label>
                      ))}
                    </div>
                    <details className="agent-setup-help">
                      <summary className="settings-hint">{t('first.docs.types')}</summary>
                      <fieldset className="onb-types" style={{ marginTop: 8 }}>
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
                    </details>
                    <label className="onb-consent">
                      <input type="checkbox" checked={approved} onChange={(e) => setApproved(e.target.checked)} />
                      <span>{t('first.review.approval')}</span>
                    </label>
                  </>
                )}

                {desktop && Object.keys(locations).length > 0 && (
                  <details className="agent-setup-help">
                    <summary className="settings-hint"><FolderOpen size={13} style={{ verticalAlign: '-2px', marginRight: 5 }} aria-hidden />{t('first.storage.advanced')}</summary>
                    <div className="stack gap-2" style={{ marginTop: 10 }}>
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
                  </details>
                )}
              </>
            )}

            {error && <p className="onb-result is-bad" role="alert">{humanError(error)}</p>}
          </section>
        </div>
      </main>

      <footer className="onb-foot">
        {done ? (
          <Button variant="primary" size="lg" block onClick={enter}>{t('first.done.go')}</Button>
        ) : paused ? (
          <Button variant="primary" size="lg" block onClick={() => setPaused(false)}>{t('first.continue')}</Button>
        ) : (
          <>
            <Button variant="primary" size="lg" className="onb-main-btn" disabled={!canNext} onClick={next}>
              {t(busy ? 'first.busy' : stepId === 'workspace' ? (hasExistingDocs ? 'first.done.go' : 'first.finish') : 'onboarding.next')}
            </Button>
            <div className="onb-sec">
              {stepIdx > 0 ? <Button variant="ghost" size="lg" icon={ArrowLeft} disabled={busy} onClick={() => move(stepIdx - 1)}>{t('onboarding.back')}</Button> : <span />}
              {(stepId === 'model' || stepId === 'agents') && (
                <Button variant="ghost" disabled={busy} onClick={next}>
                  {t(stepId === 'model' ? 'first.model.defer' : 'onboarding.later')}
                </Button>
              )}
            </div>
          </>
        )}
      </footer>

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
