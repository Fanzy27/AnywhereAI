/** Real first-run setup. Secrets stay in transient inputs or the desktop main process. Own work. */
import { Suspense, lazy, useEffect, useRef, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { Check, RefreshCw } from '../../ui/icons'
import { Button, Pill, Progress, ScanCodeButton, Segmented, cx } from '../../ui'
import type { PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import type { Lang } from '../../data/types'
import { PACKS, packById, packFolders } from '../../lib/presets'
import { getPrefs, setPrefs, usePrefs } from './prefs'
import { getHub, setHub, HubClient, isApiError, type HubConfig } from '../../lib/api'
import { checkServer, initializeDocuments, setupValue, type ScanAgent, type ModelInput } from '../../lib/setup'
import { parseConnectionCode, exchangeConnectionCode } from '../../lib/api/join'
import { docSync } from '../../features/live/docSync'
import './settings.css'

type StorageKey = 'home' | 'vault' | 'workspace' | 'shellData'
type Location = { path: string } | string
interface StorageBridge { get(): Promise<{ ok: boolean; value?: { locations: Record<string, Location>; locked: StorageKey[] }; error?: { message: string } }>; move(key: StorageKey): Promise<{ ok: boolean; error?: { message: string } }> }
const storageBridge = () => (window as unknown as { aaStorage?: StorageBridge }).aaStorage
const AssistantChat = lazy(() => import('../chat'))
const TOTAL = 6
const DOC_TYPES = ['project', 'daily', 'note', 'tasks', 'paper', 'person']
const PRESETS = { quiet: { from: '21:00', to: '09:00', digests: 1 as const }, balanced: { from: '22:00', to: '08:00', digests: 2 as const }, active: { from: '23:00', to: '07:00', digests: 3 as const } }
const errorCode = (e: unknown) => isApiError(e) ? e.code : e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_SETUP_FAILED'

export default function Onboarding({ go, onPause }: { go: (p: PageId, param?: string) => void; onPause?: () => void }) {
  const t = useT()
  const { lang, setLang, setQuietHours, hydrateDocumentBody } = useStore()
  const p = usePrefs()
  const bridge = window.aaSetup
  const desktop = Boolean(bridge)
  const [step, setStep] = useState(p.onboardingDone ? 1 : p.setup.version >= 2 ? p.setup.step : 1)
  const [mode, setMode] = useState<'local' | 'remote'>(desktop && !getHub() ? 'local' : p.setup.mode)
  const [serverUrl, setServerUrl] = useState(p.setup.serverUrl || getHub()?.url || (window.location.protocol.startsWith('http') ? '/' : ''))
  const [token, setToken] = useState('')
  const [code, setCode] = useState('')
  /** 个人版首选入口：服务器安装卡上的“连接码”。 */
  const [joinInput, setJoinInput] = useState('')
  const [joinBusy, setJoinBusy] = useState(false)
  /** 设备名称由接入方在这台设备上填写（不是在已有设备的‘添加设备’里预设）。 */
  const [deviceName, setDeviceName] = useState(() => (typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ? '' : '我的电脑'))
  const [connection, setConnection] = useState<{ hub: HubConfig; devices: number; documents: number } | null>(null)
  const [protocol, setProtocol] = useState<ModelInput['protocol']>('anthropic')
  const [apiUrl, setApiUrl] = useState('https://api.anthropic.com')
  const [model, setModel] = useState('')
  const [key, setKey] = useState('')
  const [modelSaved, setModelSaved] = useState(false)
  const [modelResult, setModelResult] = useState<number | null>(null)
  const [agents, setAgents] = useState<ScanAgent[]>([])
  const [remoteAgents, setRemoteAgents] = useState(0)
  const [enabled, setEnabled] = useState(false)
  const [assistantId, setAssistantId] = useState<string | null>(null)
  const [assistantOpen, setAssistantOpen] = useState(false)
  const [locations, setLocations] = useState<Record<string, Location>>({})
  const [lockedLocations, setLockedLocations] = useState<StorageKey[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [approved, setApproved] = useState(false)
  const [done, setDone] = useState(false)
  const [paused, setPaused] = useState(false)
  const [preset, setPreset] = useState<keyof typeof PRESETS>('balanced')
  const root = useRef<HTMLDivElement>(null)
  const head = useRef<HTMLHeadingElement>(null)
  const patch = (v: Partial<typeof p.setup>) => setPrefs({ setup: { ...getPrefs().setup, ...v } })
  const act = async (fn: () => Promise<void>) => { setBusy(true); setError(''); try { await fn() } catch (e) { setError(errorCode(e)) } finally { setBusy(false) } }
  const move = (n: number) => { setStep(n); patch({ version: 2, step: n, mode, serverUrl }); setError('') }

  useEffect(() => { head.current?.focus() }, [step, done, paused])
  useEffect(() => {
    const el = root.current
    if (!el) return
    const trap = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return
      const f = Array.from(el.querySelectorAll<HTMLElement>('button, input, select, [tabindex="0"]')).filter(x => !x.hasAttribute('disabled') && x.offsetParent !== null)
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
        if (status.hub) { setHub(status.hub); const checked = await checkServer(status.hub); if (live) setConnection(checked) }
        if (status.model?.configured) { setProtocol(status.model.protocol === 'openai' ? 'openai' : 'anthropic'); setApiUrl(status.model.url); setModel(status.model.model); setModelSaved(true) }
      } else if (getHub()) { const checked = await checkServer(getHub()!); if (live) setConnection(checked) }
    }
    void load().catch(e => { if (!live) return; setError(errorCode(e)); if (step > 1) { setStep(1); patch({ step: 1 }) } })
    return () => { live = false }
  }, [])
  useEffect(() => {
    if (step !== 3 || !desktop) return
    void act(async () => { const s = storageBridge(); if (!s) return; const r = await s.get(); if (!r.ok) throw new Error('E_STORAGE'); setLocations(r.value?.locations ?? {}); setLockedLocations(r.value?.locked ?? []) })
  }, [step])
  const scan = () => act(async () => {
    if (bridge) { const list = await setupValue(bridge.scanAgents()); setAgents(list); if (!getPrefs().setup.selectedAgents.length) patch({ selectedAgents: list.filter(a => a.installed).map(a => a.id) }) }
    else if (connection) { const r = await new HubClient({ hub: () => connection.hub }).get<{ agents: unknown[] }>('/api/v1/agents'); setRemoteAgents(r.agents.length) }
  })
  useEffect(() => { if (step === 4) void scan() }, [step])

  const connect = () => act(async () => {
    let hub: HubConfig
    if (mode === 'local') {
      if (!bridge) throw new Error('E_DESKTOP_REQUIRED')
      hub = (await setupValue(bridge.startLocal())).hub
    } else if (joinInput.trim() !== '') {
      // 连接码优先：一个短码换 token（电脑=device，手机/浏览器=client），用户不再接触 client token。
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
      if (bridge) hub = (await setupValue(bridge.connectRemote({ url: candidate.url, clientToken: candidate.token, ...(code.trim() ? { pairingCode: code.trim() } : {}) }))).hub
      else hub = candidate
    }
    const checked = await checkServer(hub)
    setHub(checked.hub); setConnection(checked); setToken(''); setCode(''); setJoinInput(''); patch({ mode, serverUrl: checked.hub.url || '/' })
  })
  const configureModel = () => act(async () => {
    if (!bridge) throw new Error('E_DESKTOP_REQUIRED')
    const r = await setupValue(bridge.configureModel({ protocol, url: apiUrl, model: model.trim(), key: key.trim() }))
    setModelResult(r.latencyMs); setKey(''); setModelSaved(true);
    const status = await setupValue(bridge.status()); if (status.mode) { setMode(status.mode); patch({ mode: status.mode }) }
        if (status.hub) { setHub(status.hub); setConnection(await checkServer(status.hub)) };
    patch({ modelDeferred: false })
    setPrefs({ providers: { ...getPrefs().providers, [protocol]: { url: apiUrl, keySet: true } } })
  })
  const addAgents = () => act(async () => {
    if (!bridge) throw new Error('E_DESKTOP_REQUIRED')
    await setupValue(bridge.enableAgents({ ids: getPrefs().setup.selectedAgents }))
    setEnabled(true); patch({ agentsDeferred: false })
  })
  const openAssistant = () => act(async () => {
    if (!bridge) throw new Error('E_DESKTOP_REQUIRED')
    const result = await setupValue(bridge.openAssistant())
    setHub(result.hub); setAssistantId(result.sessionId); setAssistantOpen(true)
  })
  const finish = () => act(async () => {
    if (!connection || !approved) throw new Error('E_CONNECTION_REQUIRED')
    const checked = await checkServer(connection.hub)
    const r = await initializeDocuments(checked.hub, p.pack, p.docLang === 'ui' ? lang : p.docLang, p.setup.documentTypes)
    docSync.acceptCommitted(r.documents)
    setConnection({ ...checked, documents: r.documents.length })
    setPrefs({ packApplied: true }); setDone(true)
  })
  const enter = () => { setPrefs({ onboardingDone: true, setup: { ...getPrefs().setup, step: 1 } }); go('today') }
  const next = () => {
    if (step === 6) { void finish(); return }
    if (step === 1 && modelResult === null && !modelSaved) patch({ modelDeferred: true })
    if (step === 4 && !enabled) patch({ agentsDeferred: true })
    move(step + 1)
  }
  const connected = Boolean(connection && p.setup.mode === mode)
  const canNext = !busy && (step !== 1 || !desktop || modelResult !== null || modelSaved) && (step !== 2 || connected) && (step !== 6 || (approved && connection !== null))
  const title = done ? 'first.done' : paused ? 'first.paused' : ['first.model.title', 'first.title', 'first.storage.title', 'first.agents.title', 'first.docs.title', 'first.review.title'][step - 1]
  const sub = done ? 'first.done.sub' : paused ? 'first.paused.sub' : ['first.model.sub', 'first.resume', 'first.storage.sub', 'first.agents.sub', 'first.docs.sub', 'first.review.sub'][step - 1]

  return <div className="onb" ref={root} role="dialog" aria-modal="true" aria-label={t('onboarding.title')}>
    <header className="onb-top"><div className="grow stack gap-2"><span className="onb-step">AnywhereAI{!done && !paused && ' · ' + t('onboarding.step', { n: step, m: TOTAL })}</span>{!done && !paused && <Progress value={step / TOTAL} />}</div>{!done && !paused && <Button variant="ghost" disabled={busy} onClick={() => { setKey(''); setToken(''); setCode(''); if (onPause) onPause(); else setPaused(true) }}>{t('first.pause')}</Button>}</header>
    <main className="onb-main"><div className="onb-card"><section className="stack gap-4" aria-labelledby="onb-h">
      {done && <span className="onb-check"><Check size={30} /></span>}
      <div><h1 id="onb-h" ref={head} tabIndex={-1}>{t(title)}</h1><p className="muted">{t(sub)}</p></div>
      {!done && !paused && step === 2 && <>
        <Segmented<Lang> label={t('onboarding.s1.lang')} value={lang} options={[{ value: 'zh', label: '中文' }, { value: 'en', label: 'English' }]} onChange={setLang} />
        <div className="onb-packs" role="radiogroup" aria-label={t('first.review.connection')}>
          {(['local', 'remote'] as const).map(m => <label key={m} className={cx('onb-pack', mode === m && 'is-on', m === 'local' && !desktop && 'is-disabled')}><input type="radio" name="deployment" checked={mode === m} disabled={busy || (m === 'local' && !desktop)} onChange={() => { setMode(m); setConnection(null); patch({ mode: m }) }} /><strong>{t('first.' + m)}</strong><span className="muted">{t('first.' + m + '.sub')}</span>{m === 'local' && <span className="settings-hint">{t('first.local.note')}</span>}</label>)}
        </div>
        <p className="onb-notice">{t('first.network')}</p>{!desktop && <p className="settings-hint">{t('first.browser')}</p>}
        {mode === 'remote' && <div className="stack gap-3 onb-server-card">
          <div><label className="field-label" htmlFor="setup-join">{t('first.join.label')}</label>
            <textarea className="textarea" id="setup-join" rows={2} value={joinInput} disabled={joinBusy}
              placeholder={t('first.join.placeholder')} onChange={e => { setJoinInput(e.target.value); setConnection(null) }} />
            <p className="settings-hint">{t('first.join.hint')}</p>
            <div className="row gap-2 wrap"><ScanCodeButton disabled={joinBusy} onResult={(value) => { setJoinInput(value); setConnection(null) }} /><Button variant="ghost" onClick={() => { onPause?.(); go('settings', 'server') }}>{t('first.join.agent')}</Button></div>
          </div>
          <div><label className="field-label" htmlFor="setup-device-name">{t('first.join.deviceName')}</label>
            <input className="input" id="setup-device-name" value={deviceName} disabled={joinBusy} placeholder={t('first.join.deviceNamePh')} onChange={(e) => setDeviceName(e.target.value)} />
            <p className="settings-hint">{t('first.join.deviceNameHint')}</p>
          </div>
          <details className="stack gap-3"><summary className="settings-hint">{t('first.join.advanced')}</summary>
            <div><label className="field-label" htmlFor="setup-url">{t('first.server.url')}</label><input className="input" id="setup-url" value={serverUrl} onChange={e => { setServerUrl(e.target.value); setConnection(null) }} inputMode="url" placeholder="https://hub.example.com" /></div>
            <div><label className="field-label" htmlFor="setup-token">{t('first.server.token')}</label><input className="input" id="setup-token" type="password" autoComplete="off" value={token} onChange={e => { setToken(e.target.value); setConnection(null) }} /><p className="settings-hint">{t('first.server.token.hint')}</p></div>
            {desktop && <div><label className="field-label" htmlFor="setup-code">{t('first.server.code')}</label><input className="input" id="setup-code" type="password" autoComplete="off" value={code} onChange={e => setCode(e.target.value)} /></div>}
          </details>
        </div>}
        <div><Button disabled={busy} onClick={() => void connect()}>{t(busy ? 'first.busy' : mode === 'local' ? 'first.server.start' : 'first.server.connect')}</Button></div>
        {connection && <p className="onb-result is-ok" role="status"><Check size={16} />{t('first.server.ok', { n: connection.devices, m: connection.documents })}</p>}
      </>}
      {!done && !paused && step === 3 && <>{!desktop ? <p>{t('first.storage.web')}</p> : <div className="stack gap-3">{(['home', 'vault', 'workspace', 'shellData'] as const).map(k => <div className="onb-location" key={k}><div className="grow"><strong>{k === 'home' ? (lang === 'zh' ? '应用数据' : 'Application data') : k === 'vault' ? (lang === 'zh' ? '文档副本' : 'Document copies') : k === 'workspace' ? (lang === 'zh' ? '工作区' : 'Workspace') : (lang === 'zh' ? '界面数据' : 'UI data')}</strong><code>{typeof locations[k] === 'string' ? locations[k] as string : (locations[k] as { path?: string })?.path ?? '—'}</code></div><Button disabled={busy || k === 'shellData' || lockedLocations.includes(k)} size="sm" onClick={() => void act(async () => { const s = storageBridge(); if (!s) throw new Error('E_STORAGE'); const r = await s.move(k); if (!r.ok) throw new Error('E_STORAGE'); const v = await s.get(); setLocations(v.value?.locations ?? {}); setLockedLocations(v.value?.locked ?? []) })}>{t('first.storage.change')}</Button></div>)}</div>}</>}
      {!done && !paused && step === 1 && <>{!desktop ? <p className="onb-notice">{t('first.model.web')}</p> : <>
        <div><label className="field-label" htmlFor="setup-protocol">{t('first.model.protocol')}</label><select className="select" id="setup-protocol" value={protocol} onChange={e => { const v = e.target.value as ModelInput['protocol']; setProtocol(v); setApiUrl(v === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'); setModelResult(null); setModelSaved(false) }}><option value="anthropic">Anthropic Messages / Claude Code</option><option value="openai">OpenAI Responses / Codex</option></select></div>
        <div><label className="field-label" htmlFor="setup-api">{t('settings.prov.url')}</label><input className="input" id="setup-api" value={apiUrl} onChange={e => { setApiUrl(e.target.value); setModelResult(null); setModelSaved(false) }} inputMode="url" /></div>
        <div><label className="field-label" htmlFor="setup-model">{t('first.model.name')}</label><input className="input" id="setup-model" value={model} onChange={e => { setModel(e.target.value); setModelResult(null); setModelSaved(false) }} /></div>
        <div><label className="field-label" htmlFor="setup-key">{t('settings.prov.key')}</label><input className="input" id="setup-key" type="password" autoComplete="new-password" value={key} onChange={e => { setKey(e.target.value); setModelResult(null); setModelSaved(false) }} /></div>
        <div><Button disabled={busy || !key.trim() || !model.trim()} onClick={() => void configureModel()}>{t(busy ? 'first.busy' : 'first.model.test')}</Button></div>
        {modelSaved && modelResult === null && <p className="settings-hint">{t('first.model.saved')}</p>}
        {modelResult !== null && <p className="onb-result is-ok" role="status"><Check size={16} />{t('first.model.ok', { n: modelResult })}</p>}
      </>}{p.setup.modelDeferred && <p className="settings-hint">{t('first.model.deferred')}</p>}</>}
      {!done && !paused && step === 4 && <>{desktop ? <><div className="onb-packs">{agents.map(a => <label key={a.id} className={cx('onb-agent', !a.installed && 'is-disabled')}><input type="checkbox" disabled={!a.installed || busy} checked={p.setup.selectedAgents.includes(a.id)} onChange={e => patch({ selectedAgents: e.target.checked ? [...p.setup.selectedAgents, a.id] : p.setup.selectedAgents.filter(id => id !== a.id) })} /><span className="grow stack"><strong>{a.name}</strong><span className="settings-hint">{a.installed ? a.version || t('first.agents.detected') : t('first.agents.install')}</span>{a.path && <code>{a.path}</code>}</span></label>)}</div><div className="row gap-2 wrap"><Button icon={RefreshCw} disabled={busy} onClick={() => void scan()}>{t('first.agents.scan')}</Button><Button disabled={busy || !p.setup.selectedAgents.length} onClick={() => void addAgents()}>{t('first.agents.add')}</Button></div>{enabled && <p className="onb-result is-ok">{t('first.agents.connected', { n: p.setup.selectedAgents.length })}</p>}</> : <p>{t('first.agents.web', { n: remoteAgents })}</p>}<p className="settings-hint">{t('first.agents.none')}</p></>}
      {!done && !paused && step === 5 && <>{connection && connection.documents > 0 ? <p className="onb-notice">{t('first.docs.existing', { n: connection.documents })}</p> : null}<><div className="onb-packs" role="radiogroup" aria-label={t('onboarding.s1.pack')}>{PACKS.map(pack => <label key={pack.id} className={cx('onb-pack', p.pack === pack.id && 'is-on')}><input type="radio" name="setup-pack" checked={p.pack === pack.id} onChange={() => setPrefs({ pack: pack.id })} /><strong>{pack.name[lang]}</strong><span className="muted">{pack.description[lang]}</span><span className="onb-tree">{packFolders(pack).map(d => <code key={d}>{d}/</code>)}</span></label>)}</div><fieldset className="onb-types"><legend>{t('first.docs.types')}</legend>{DOC_TYPES.map(type => <label key={type}><input type="checkbox" checked={p.setup.documentTypes.includes(type)} onChange={e => patch({ documentTypes: e.target.checked ? [...p.setup.documentTypes, type] : p.setup.documentTypes.filter(k => k !== type) })} />{t('first.docs.' + type)}</label>)}</fieldset></><div><label className="field-label" htmlFor="setup-doclang">{t('onboarding.s1.lang')}</label><select id="setup-doclang" className="select" value={p.docLang} onChange={e => setPrefs({ docLang: e.target.value as 'zh' | 'en' | 'ui' })}><option value="ui">{lang === 'zh' ? '跟随界面语言' : 'Use interface language'}</option><option value="zh">中文</option><option value="en">English</option></select></div></>}
      {!done && !paused && step === 6 && <><dl className="onb-review"><dt>{t('first.review.connection')}</dt><dd>{t('first.' + mode)} <Pill tone="accent">{t('first.review.verified')}</Pill><code>{connection?.hub.url || '/'}</code></dd><dt>{t('first.review.api')}</dt><dd>{modelResult !== null || modelSaved ? model : t('first.review.pending')}</dd><dt>{t('first.review.agents')}</dt><dd>{enabled ? agents.filter(a => p.setup.selectedAgents.includes(a.id)).map(a => a.name).join(', ') : remoteAgents ? String(remoteAgents) : t('first.review.pending')}</dd><dt>{t('first.review.docs')}</dt><dd>{connection?.documents ? t('first.docs.existing', { n: connection.documents }) : packById(p.pack)?.name[lang]}</dd></dl><div><label className="field-label">{t('onboarding.s4.title')}</label><Segmented label={t('onboarding.s4.title')} value={preset} options={(['quiet', 'balanced', 'active'] as const).map(value => ({ value, label: t('onboarding.preset.' + value) }))} onChange={v => { setPreset(v); setQuietHours({ from: PRESETS[v].from, to: PRESETS[v].to }); setPrefs({ digests: PRESETS[v].digests }) }} /></div><label className="onb-consent"><input type="checkbox" checked={approved} onChange={e => setApproved(e.target.checked)} /><span>{t('first.review.approval')}</span></label></>}
      {!done && !paused && desktop && (modelSaved || modelResult !== null) && <div className="onb-assistant-entry"><Button disabled={busy} onClick={() => void openAssistant()}>{t('first.assistant.open')}</Button><p className="settings-hint">{t('first.assistant.hint')}</p></div>}
      {error && <p className="onb-result is-bad" role="alert">{error === 'E_SECURE_STORAGE_UNAVAILABLE' ? t('first.error.keychain') : t('first.error', { code: error })}</p>}
    </section></div></main>
    {assistantOpen && assistantId && <section className="onb-assistant" role="dialog" aria-modal="true" aria-label={t('first.assistant.title')}><header><h2>{t('first.assistant.title')}</h2><Button onClick={() => setAssistantOpen(false)}>{t('first.assistant.back')}</Button></header><Suspense fallback={<p>{t('first.busy')}</p>}><AssistantChat param={assistantId} go={(_p, id) => { if (id) setAssistantId(id) }} /></Suspense></section>}
    <footer className="onb-foot">{done ? <Button variant="primary" size="lg" block onClick={enter}>{t('first.done.go')}</Button> : paused ? <Button variant="primary" size="lg" block onClick={() => setPaused(false)}>{t('first.continue')}</Button> : <><Button variant="primary" size="lg" className="onb-main-btn" disabled={!canNext} onClick={next}>{t(busy ? 'first.busy' : step === 6 ? 'first.finish' : 'onboarding.next')}</Button><div className="onb-sec">{step > 1 ? <Button variant="ghost" size="lg" icon={ArrowLeft} disabled={busy} onClick={() => move(step - 1)}>{t('onboarding.back')}</Button> : <span />}{((step === 1 && !desktop) || step === 4) && <Button variant="ghost" disabled={busy} onClick={next}>{t(step === 1 ? 'first.model.defer' : 'onboarding.later')}</Button>}</div></>}</footer>
  </div>
}
