/** Settings > Server: status-first hub connection, Agent-driven server setup, quick join via connection code, and folded advanced controls. */
import { useEffect, useRef, useState } from 'react'
import { ClipboardPaste, Link2, Unplug, Wrench } from 'lucide-react'
import { Check, ChevronDown, Globe, Plug, RefreshCw, AiMark } from '../../ui/icons'
import { useStore } from '../../lib/store'
import { AutoGrowTextarea, Button, Card, Pill, ScanCodeButton, cx } from '../../ui'
import type { PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { clearHub, hubClient, normalizeHubUrl, setHub, useHub } from '../../lib/api'
import { invalidateAllCatalogs } from '../../lib/api/catalog'
import { HubClient, isApiError } from '../../lib/api/client'
import { errText } from '../../features/live/errors'
import { docSync } from '../../features/live/docSync'
import { parseConnectionCode, exchangeConnectionCode, consumePendingConnectCode, subscribePendingConnectCode, isLoopbackUrl } from '../../lib/api/join'
import { checkServer, setupValue } from '../../lib/setup'
import { AgentSetupChat } from './AgentSetupChat'
import { ServerSetupGuide } from './ServerSetupGuide'
import { QuickApiModal } from './QuickApiModal'
import { SetupAgentModal } from './SetupAgentModal'

type CheckState = { kind: 'idle' } | { kind: 'busy' } | { kind: 'ok'; devices: number; latencyMs?: number } | { kind: 'fail'; code: string; step: 'health' | 'auth' }

export function Server({ go }: { go?: (p: PageId, param?: string) => void }) {
  const t = useT()
  const hub = useHub()
  const { toast } = useStore()
  const [joinCode, setJoinCode] = useState('')
  const joinCodeRef = useRef<HTMLTextAreaElement | null>(null)
  const [joinName, setJoinName] = useState(() => (typeof navigator !== 'undefined' && /Mac/.test(navigator.userAgent) ? 'Mac' : ''))
  const [joinBusy, setJoinBusy] = useState(false)
  const [joinError, setJoinError] = useState('')
  const [saveBusy, setSaveBusy] = useState(false)
  const [manualError, setManualError] = useState('')

  useEffect(() => {
    const initial = consumePendingConnectCode()
    if (initial) { setJoinCode(initial); setJoinError('') }
    return subscribePendingConnectCode((next) => { setJoinCode(next); setJoinError('') })
  }, [])

  const pasteJoinCode = async () => {
    try {
      const text = await navigator.clipboard?.readText?.()
      if (typeof text === 'string' && text.trim()) {
        setJoinCode(text.trim())
        setJoinError('')
        return
      }
      toast(t('scan.pasteEmpty'))
    } catch {
      toast(t('scan.pasteDenied'))
    }
    joinCodeRef.current?.focus()
  }

  const [url, setUrl] = useState(hub?.url === '' ? '/' : hub?.url ?? '')
  const [publicUrl, setPublicUrl] = useState<string | undefined>(undefined)
  const [token, setToken] = useState('')
  const [check, setCheck] = useState<CheckState>({ kind: 'idle' })
  const [deployOpen, setDeployOpen] = useState(!hub)
  const [manualOpen, setManualOpen] = useState(false)
  const [browserOpen, setBrowserOpen] = useState(false)
  const [browserStatus, setBrowserStatus] = useState<{ profileDir: string; cookies: { domain: string; count: number }[]; tabs: { tab: string; title: string; url: string }[] } | null>(null)
  const [browserBusy, setBrowserBusy] = useState(false)
  const [cookieJson, setCookieJson] = useState('')
  const [chiefModelState, setChiefModelState] = useState<{ configured: boolean; primaryModel: string | null; models?: string[]; chiefOnline: boolean } | null>(null)
  const [syncingChief, setSyncingChief] = useState(false)
  const [desktopModelReady, setDesktopModelReady] = useState(false)
  const [desktopModelCount, setDesktopModelCount] = useState(0)
  const [manageQuickApiOpen, setManageQuickApiOpen] = useState(false)
  const [manageAgentOpen, setManageAgentOpen] = useState(false)
  const [manageEngine, setManageEngine] = useState<'api' | 'cli'>('api')
  const [manageCliId, setManageCliId] = useState<'claude' | 'codex'>('claude')
  const [localBusy, setLocalBusy] = useState(false)
  const abort = useRef<AbortController | null>(null)

  useEffect(() => {
    setUrl(hub?.url === '' ? '/' : hub?.url ?? '')
  }, [hub?.url])

  useEffect(() => {
    if (!window.aaSetup) return
    let alive = true
    void window.aaSetup.status().then((r) => {
      if (!alive || !r.ok) return
      setPublicUrl(r.value.serverUrl)
      setDesktopModelReady(Boolean(r.value.model?.configured))
      setDesktopModelCount(Array.isArray(r.value.model?.models) && r.value.model.models.length ? r.value.model.models.length : (r.value.model?.configured ? 1 : 0))
    }).catch(() => undefined)
    return () => { alive = false }
  }, [hub?.url])

  useEffect(() => {
    if (!hub) { setChiefModelState(null); return }
    let alive = true
    void hubClient.get<{ configured: boolean; primaryModel: string | null; models?: string[]; chiefOnline: boolean }>('/api/v1/server/chief-model')
      .then((res) => { if (alive) setChiefModelState(res) })
      .catch(() => { if (alive) setChiefModelState(null) })
    return () => { alive = false }
  }, [hub?.url, hub?.token])

  const syncChiefModelNow = async () => {
    if (!window.aaSetup?.syncModelToServer || syncingChief) return
    setSyncingChief(true)
    try {
      const res = await setupValue(window.aaSetup.syncModelToServer())
      if (res.synced) {
        invalidateAllCatalogs()
        toast(t('live.server.chiefSyncedOk'), { tone: 'ok' })
        const next = await hubClient.get<{ configured: boolean; primaryModel: string | null; models?: string[]; chiefOnline: boolean }>('/api/v1/server/chief-model').catch(() => null)
        if (next) setChiefModelState(next)
      } else if (res.reason === 'not_ready') {
        toast(t('live.server.chiefSyncNeedModel'), { tone: 'danger' })
      } else {
        const msg = res.error && /^E_[A-Z_]+$/.test(res.error) ? errText(t, res.error) : (res.detail || t('live.err.E_NETWORK'))
        toast(msg, { tone: 'danger' })
      }
    } catch {
      toast(t('live.err.E_NETWORK'), { tone: 'danger' })
    } finally {
      setSyncingChief(false)
    }
  }

  const startLocalMode = async () => {
    if (!window.aaSetup?.startLocal || localBusy) return
    setLocalBusy(true)
    try {
      const started = await setupValue(window.aaSetup.startLocal())
      const checked = await checkServer(started.hub)
      docSync.reset()
      setHub(checked.hub)
      setUrl(checked.hub.url)
      setCheck({ kind: 'ok', devices: checked.devices, latencyMs: checked.latencyMs })
      toast(t('live.server.join.ok'), { tone: 'ok' })
    } catch (e) {
      const code = isApiError(e) ? e.code : (e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_SETUP_FAILED')
      toast(errText(t, code), { tone: 'danger' })
    } finally {
      setLocalBusy(false)
    }
  }

  const openManageAgent = () => {
    if (!window.aaSetup?.bootstrapStart) {
      setDeployOpen(true)
      return
    }
    if (desktopModelReady) {
      setManageEngine('api')
      setManageAgentOpen(true)
    } else {
      setManageQuickApiOpen(true)
    }
  }

  const loadBrowser = async () => {
    try {
      setBrowserStatus(await hubClient.get<{ profileDir: string; cookies: { domain: string; count: number }[]; tabs: { tab: string; title: string; url: string }[] }>('/api/v1/browser/status'))
    } catch { setBrowserStatus(null) }
  }
  useEffect(() => { if (hub && browserOpen) void loadBrowser() }, [hub?.url, hub?.token, browserOpen]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => abort.current?.abort(), [])

  const normalized = normalizeHubUrl(url)
  const urlBad = url.trim() !== '' && normalized === null
  const effectiveToken = token || hub?.token || ''
  const canAct = normalized !== null && url.trim() !== '' && !!effectiveToken

  const test = async (cfg: { url: string; token: string }) => {
    abort.current?.abort()
    const ctl = new AbortController()
    abort.current = ctl
    setCheck({ kind: 'busy' })
    const started = Date.now()
    const probe = new HubClient({ hub: () => cfg })
    try {
      if (!(await probe.health(ctl.signal))) throw new Error('health')
    } catch (e) {
      if (!ctl.signal.aborted) setCheck({ kind: 'fail', code: isApiError(e) ? e.code : 'E_NETWORK', step: 'health' })
      return
    }
    try {
      const r = await probe.get<{ devices: unknown[] }>('/api/v1/devices', { signal: ctl.signal, retries: 0 })
      if (!ctl.signal.aborted) setCheck({ kind: 'ok', devices: r.devices.length, latencyMs: Math.max(1, Date.now() - started) })
    } catch (e) {
      if (!ctl.signal.aborted) setCheck({ kind: 'fail', code: isApiError(e) ? e.code : 'E_NETWORK', step: 'auth' })
    }
  }

  const save = async () => {
    if (normalized === null || !effectiveToken || saveBusy) return
    setManualError('')
    setSaveBusy(true)
    try {
      const checked = await checkServer({ url: normalized, token: effectiveToken })
      docSync.reset()
      setHub(checked.hub)
      setToken('')
      setCheck({ kind: 'ok', devices: checked.devices, latencyMs: checked.latencyMs })
      toast(t('live.server.join.ok'), { tone: 'ok' })
    } catch (e) {
      const code = isApiError(e) ? e.code : (e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_NETWORK')
      const msg = errText(t, code)
      setManualError(msg)
      toast(msg, { tone: 'danger' })
    } finally { setSaveBusy(false) }
  }

  const disconnect = () => {
    abort.current?.abort()
    docSync.reset()
    clearHub()
    setToken('')
    setUrl('')
    setPublicUrl(undefined)
    setDeployOpen(true)
    setCheck({ kind: 'idle' })
    setJoinError('')
    setManualError('')
    setBrowserStatus(null)
  }

  const join = async () => {
    setJoinError('')
    const fallbackUrl = (url.trim() && url.trim() !== '/' ? url.trim() : '')
      || (hub?.url && hub.url !== '/' ? hub.url : '')
      || (typeof window !== 'undefined' && window.location.protocol.startsWith('http') ? window.location.origin : '')
      || undefined
    const parsed = parseConnectionCode(joinCode, fallbackUrl)
    if (parsed === null) {
      const msg = t('first.join.invalid')
      setJoinError(msg)
      toast(msg, { tone: 'danger' })
      return
    }
    setJoinBusy(true)
    try {
      let nextHub: { url: string; token: string }
      if (window.aaSetup?.joinRemote) {
        const r = await setupValue(window.aaSetup.joinRemote({ url: parsed.url, code: parsed.code, deviceName: joinName.trim() || undefined }))
        nextHub = r.hub
      } else {
        const r = await exchangeConnectionCode(parsed, { deviceName: joinName.trim() || undefined, appVersion: '0.1.0' })
        nextHub = { url: parsed.url, token: r.clientToken ?? r.deviceToken }
      }
      const checked = await checkServer(nextHub)
      docSync.reset()
      setHub(checked.hub)
      setUrl(checked.hub.url === '' ? '/' : checked.hub.url)
      setJoinCode('')
      setJoinError('')
      setCheck({ kind: 'ok', devices: checked.devices, latencyMs: checked.latencyMs })
      toast(t('live.server.join.ok'), { tone: 'ok' })
    } catch (e) {
      const code = isApiError(e) ? e.code : (e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_NETWORK')
      const msg = errText(t, code)
      setJoinError(msg)
      toast(msg, { tone: 'danger' })
    } finally { setJoinBusy(false) }
  }

  const importCookies = async () => {
    setBrowserBusy(true)
    try {
      const raw = JSON.parse(cookieJson)
      const cookies = Array.isArray(raw) ? raw : raw?.cookies
      if (!Array.isArray(cookies) || cookies.length === 0) throw new Error('bad cookies')
      await hubClient.post('/api/v1/browser/cookies', { cookies })
      setCookieJson('')
      toast(t('live.server.browser.imported'), { tone: 'ok' })
      await loadBrowser()
    } catch (e) {
      toast(errText(t, isApiError(e) ? e.code : 'E_VALIDATION'), { tone: 'danger' })
    } finally { setBrowserBusy(false) }
  }

  const hubDisplayUrl = hub ? (publicUrl || hub.url || window.location.origin) : ''

  return (
    <div className="settings-stack">
      {/* 1. Connection status hero */}
      <div className={cx('settings-conn-hero', hub && 'is-connected')}>
        <div className="settings-conn-hero-main">
          <span className={cx('settings-conn-dot', hub && 'is-on')} aria-hidden />
          <div className="grow stack gap-1">
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <strong>{hub ? t('live.server.on') : t('live.server.off')}</strong>
              {hub && <Pill tone="ok">{t('live.conn.live')}</Pill>}
            </div>
            {hub
              ? <code className="settings-conn-url">{hubDisplayUrl}</code>
              : <p className="settings-hint">{t('live.server.offHint')}</p>}
          </div>
          {hub ? (
            <div className="row gap-2 wrap">
              {window.aaSetup && (
                <Button size="sm" variant="primary" icon={AiMark} onClick={openManageAgent}>
                  {t('live.server.manageWithAgent')}
                </Button>
              )}
              <Button size="sm" icon={RefreshCw} disabled={check.kind === 'busy'} onClick={() => void test(hub)}>
                {check.kind === 'busy' ? t('live.server.testing') : t('live.server.test')}
              </Button>
              <Button size="sm" variant="ghost" icon={Unplug} onClick={disconnect}>{t('live.server.disconnect')}</Button>
            </div>
          ) : window.aaSetup ? (
            <div className="row gap-2 wrap">
              <Button size="sm" variant="secondary" disabled={localBusy} onClick={() => void startLocalMode()}>
                {localBusy ? t('first.busy') : t('first.server.start')}
              </Button>
            </div>
          ) : null}
        </div>
        {hub && chiefModelState && (
          <div className="row between gap-2 wrap" style={{ alignItems: 'center', paddingTop: 6 }}>
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <Pill tone={chiefModelState.chiefOnline ? 'ok' : undefined}>
                {chiefModelState.chiefOnline ? t('live.server.chiefOnline') : t('live.server.chiefStandby')}
              </Pill>
              <span className="settings-hint">
                {chiefModelState.configured && chiefModelState.primaryModel
                  ? t('live.server.chiefModelInfo', {
                      model: chiefModelState.models && chiefModelState.models.length > 1
                        ? `${chiefModelState.primaryModel} (+${chiefModelState.models.length - 1})`
                        : chiefModelState.primaryModel,
                    })
                  : t('live.server.chiefModelMissing')}
              </span>
            </div>
            {window.aaSetup?.syncModelToServer && desktopModelReady && (
              !chiefModelState.configured
              || !chiefModelState.chiefOnline
              || (desktopModelCount > 0 && (chiefModelState.models?.length ?? 0) !== desktopModelCount)
            ) && (
              <Button size="sm" variant="secondary" disabled={syncingChief} onClick={() => void syncChiefModelNow()}>
                {syncingChief ? t('first.busy') : t('live.server.syncChiefBtn')}
              </Button>
            )}
          </div>
        )}
        <QuickApiModal
          open={manageQuickApiOpen}
          onClose={() => setManageQuickApiOpen(false)}
          onReadyApi={(info) => {
            setDesktopModelReady(true)
            setDesktopModelCount(info.models.length)
            setManageQuickApiOpen(false)
            setManageEngine('api')
            setManageAgentOpen(true)
          }}
          onUseLocalCli={(cliId) => {
            setManageQuickApiOpen(false)
            setManageEngine('cli')
            setManageCliId(cliId)
            setManageAgentOpen(true)
          }}
        />
        <SetupAgentModal
          open={manageAgentOpen}
          mode="manage-server"
          engine={manageEngine}
          cliId={manageCliId}
          onClose={() => setManageAgentOpen(false)}
          onConnected={(nextHub, _nextMode, remoteServerUrl) => {
            setHub(nextHub)
            if (remoteServerUrl && !isLoopbackUrl(remoteServerUrl)) {
              setPublicUrl(remoteServerUrl)
              setUrl(remoteServerUrl)
            } else if (!isLoopbackUrl(nextHub.url)) {
              setUrl(nextHub.url)
            }
            toast(t('live.server.join.ok'), { tone: 'ok' })
          }}
        />
        {check.kind !== 'idle' && (
          <div role="status" aria-live="polite" className={cx('settings-conn-check', check.kind === 'ok' && 'is-ok', check.kind === 'fail' && 'is-bad')}>
            {check.kind === 'busy' && t('live.server.testing')}
            {check.kind === 'ok' && <><Check size={14} aria-hidden /><span>{check.latencyMs ? t('live.server.test.okLatency', { n: check.devices, ms: check.latencyMs }) : t('live.server.test.ok', { n: check.devices })}</span></>}
            {check.kind === 'fail' && <span>{t(check.step === 'health' ? 'live.server.test.health' : 'live.server.test.auth')} — {errText(t, check.code)}</span>}
          </div>
        )}
        {hub && <p className="settings-hint">{t('live.server.note')}</p>}
      </div>

      {/* 2. Agent-first server setup (visible everywhere: desktop chat + SSH auto-install, or live Chief / AI prompt handoff) */}
      <div className="settings-collapse">
        <button
          type="button"
          className="settings-collapse-head"
          aria-expanded={deployOpen}
          onClick={() => setDeployOpen((v) => !v)}
        >
          <span className="settings-panel-icon" aria-hidden><AiMark size={17} /></span>
          <span className="grow stack gap-1">
            <b>{t('live.server.agent.title')}</b>
            <span className="settings-hint">{t('live.server.agent.hint')}</span>
          </span>
          <ChevronDown size={17} aria-hidden className={cx('settings-chev', deployOpen && 'is-open')} />
        </button>
        {deployOpen && (
          <div className="settings-collapse-body">
            <AgentSetupChat
              go={go}
              onConnected={(nextHub, verified) => {
                setUrl(nextHub.url)
                setCheck(verified ? { kind: 'ok', devices: verified.devices, latencyMs: verified.latencyMs } : { kind: 'idle' })
                toast(t('live.server.join.ok'), { tone: 'ok' })
              }}
            />
          </div>
        )}
      </div>

      {/* 3. Connection code (for an already-deployed server or mobile/second computer) */}
      <Card className="settings-card">
        <div className="settings-panel">
          <div className="settings-panel-head">
            <span className="settings-panel-icon" aria-hidden><Link2 size={17} /></span>
            <div className="grow stack gap-1">
              <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                <b>{t('live.server.join.title')}</b>
              </div>
              <p className="settings-hint">{t('live.server.join.hint')}</p>
            </div>
          </div>
          <label className="agent-setup-field">
            <span className="field-label">{t('first.join.label')}</span>
            <AutoGrowTextarea
              ref={joinCodeRef}
              className="textarea"
              minRows={2}
              value={joinCode}
              disabled={joinBusy}
              placeholder={t('first.join.placeholder')}
              onChange={(e) => { setJoinCode(e.target.value); setJoinError('') }}
              aria-label={t('first.join.label')}
              autoCapitalize="off" autoCorrect="off" spellCheck={false}
            />
          </label>
          <label className="agent-setup-field">
            <span className="field-label">{t('first.join.deviceName')}</span>
            <input
              className="input"
              value={joinName}
              disabled={joinBusy}
              placeholder={t('first.join.deviceNamePh')}
              aria-label={t('first.join.deviceName')}
              onChange={(e) => setJoinName(e.target.value)}
            />
            <span className="settings-hint">{t('first.join.deviceNameHint')}</span>
          </label>
          {joinError !== '' && <p className="settings-err" role="alert">{joinError}</p>}
          <div className="row gap-2 wrap" style={{ justifyContent: 'flex-end' }}>
            <ScanCodeButton disabled={joinBusy} onResult={(v) => { setJoinCode(v); setJoinError('') }} onError={(msg) => setJoinError(msg)} />
            <Button type="button" variant="ghost" size="sm" icon={ClipboardPaste} disabled={joinBusy} onClick={() => void pasteJoinCode()}>
              {t('scan.paste')}
            </Button>
            <Button variant="primary" icon={Plug} disabled={joinBusy || joinCode.trim() === ''} onClick={() => void join()}>
              {joinBusy ? t('first.busy') : t('live.server.join.button')}
            </Button>
          </div>
          <ServerSetupGuide defaultTab="installed" tabs={['installed', 'credentials', 'ssh', 'prereqs']} />
        </div>
      </Card>

      {/* 4. Secondary / Advanced: Manual URL + token */}
      <div className="settings-collapse">
        <button
          type="button"
          className="settings-collapse-head"
          aria-expanded={manualOpen}
          onClick={() => setManualOpen((v) => !v)}
        >
          <span className="settings-panel-icon" aria-hidden><Wrench size={17} /></span>
          <span className="grow stack gap-1">
            <b>{t('live.server.manual.title')}</b>
            <span className="settings-hint">{t('live.server.lead')}</span>
          </span>
          <ChevronDown size={17} aria-hidden className={cx('settings-chev', manualOpen && 'is-open')} />
        </button>
        {manualOpen && (
          <div className="settings-collapse-body stack gap-3">
            <div>
              <label className="field-label" htmlFor="hub-url">{t('live.server.url')}</label>
              <input id="hub-url" className="input" inputMode="url" autoComplete="off" spellCheck={false} placeholder="https://hub.example.com" value={url} aria-invalid={urlBad} onChange={(e) => { setUrl(e.target.value); setManualError('') }} />
              <div className="settings-hint">{urlBad ? t('live.server.url.bad') : t('live.server.url.hint')}</div>
            </div>
            <div>
              <label className="field-label" htmlFor="hub-token">{t('live.server.token')}</label>
              <input id="hub-token" className="input" type="password" autoComplete="off" spellCheck={false} value={token} placeholder={hub ? t('live.server.token.saved') : ''} onChange={(e) => { setToken(e.target.value); setManualError('') }} />
              <div className="settings-hint">{t('live.server.token.hint')}</div>
            </div>
            {manualError !== '' && <p className="settings-err" role="alert">{manualError}</p>}
            <div className="row gap-2 wrap" style={{ justifyContent: 'flex-end' }}>
              <Button disabled={!canAct || saveBusy || check.kind === 'busy'} onClick={() => void test({ url: normalized ?? '', token: effectiveToken })}>{t('live.server.test')}</Button>
              <Button variant="primary" disabled={!canAct || saveBusy} onClick={() => void save()}>{saveBusy ? t('first.busy') : t('live.server.save')}</Button>
            </div>
          </div>
        )}
      </div>

      {/* 5. Secondary / Advanced: Server browser login state (only when connected) */}
      {hub && (
        <div className="settings-collapse">
          <button
            type="button"
            className="settings-collapse-head"
            aria-expanded={browserOpen}
            onClick={() => setBrowserOpen((v) => !v)}
          >
            <span className="settings-panel-icon" aria-hidden><Globe size={17} /></span>
            <span className="grow stack gap-1">
              <b>{t('live.server.browser.title')}</b>
              <span className="settings-hint">{t('live.server.browser.hint')}</span>
            </span>
            <ChevronDown size={17} aria-hidden className={cx('settings-chev', browserOpen && 'is-open')} />
          </button>
          {browserOpen && (
            <div className="settings-collapse-body stack gap-3">
              {browserStatus === null ? <span className="settings-hint">{t('common.loading')}</span> : (
                <div className="stack gap-1">
                  <div className="settings-hint"><strong>{t('live.server.browser.domains')}</strong>：{browserStatus.cookies.length === 0 ? t('live.server.browser.none') : browserStatus.cookies.map((c) => `${c.domain} (${c.count})`).join(' · ')}</div>
                  <div className="settings-hint"><strong>{t('live.server.browser.tabs')}</strong>：{browserStatus.tabs.length}</div>
                </div>
              )}
              <label className="agent-setup-field">
                <span className="field-label">{t('live.server.browser.import')}</span>
                <AutoGrowTextarea className="textarea" minRows={3} value={cookieJson} placeholder={t('live.server.browser.importPh')} onChange={(e) => setCookieJson(e.target.value)} />
              </label>
              <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
                <Button variant="ghost" size="sm" onClick={() => void loadBrowser()}>{t('live.server.browser.refresh')}</Button>
                <Button variant="primary" size="sm" disabled={browserBusy || cookieJson.trim() === ''} onClick={() => void importCookies()}>{t('live.server.browser.importBtn')}</Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
