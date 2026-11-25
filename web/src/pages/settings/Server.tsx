/** Settings > Server: opt-in live mode. Hub URL + client token (localStorage `aa.hub`), connection test, disconnect. The token is never shown after saving, logged or put in a URL. */
import { useEffect, useRef, useState } from 'react'
import { useStore } from '../../lib/store'
import { Button, Card, ScanCodeButton } from '../../ui'
import { useT } from '../../lib/i18n'
import { clearHub, hubClient, normalizeHubUrl, setHub, useHub } from '../../lib/api'
import { HubClient, isApiError } from '../../lib/api/client'
import { errText } from '../../features/live/errors'
import { docSync } from '../../features/live/docSync'
import { parseConnectionCode, exchangeConnectionCode } from '../../lib/api/join'
import { setupValue } from '../../lib/setup'
import { AgentSetupChat } from './AgentSetupChat'

type Check = { kind: 'idle' } | { kind: 'busy' } | { kind: 'ok'; devices: number } | { kind: 'fail'; code: string; step: 'health' | 'auth' }

export function Server() {
  const t = useT()
  const hub = useHub()
  const { toast } = useStore()
  const [joinCode, setJoinCode] = useState('')
  const [joinName, setJoinName] = useState(() => (typeof navigator !== 'undefined' && /Mac/.test(navigator.userAgent) ? 'Mac' : ''))
  const [browserStatus, setBrowserStatus] = useState<{ profileDir: string; cookies: { domain: string; count: number }[]; tabs: { tab: string; title: string; url: string }[] } | null>(null)
  const [browserBusy, setBrowserBusy] = useState(false)
  const [cookieJson, setCookieJson] = useState('')
  const [joinBusy, setJoinBusy] = useState(false)
  const [url, setUrl] = useState(hub?.url === '' ? '/' : hub?.url ?? '')
  const [token, setToken] = useState('')
  const [check, setCheck] = useState<Check>({ kind: 'idle' })
  const abort = useRef<AbortController | null>(null)
  const loadBrowser = async () => { try { setBrowserStatus(await hubClient.get<{ profileDir: string; cookies: { domain: string; count: number }[]; tabs: { tab: string; title: string; url: string }[] }>('/api/v1/browser/status')) } catch { setBrowserStatus(null) } }
  useEffect(() => { if (hub) void loadBrowser() }, [hub?.url, hub?.token]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => abort.current?.abort(), [])
  const normalized = normalizeHubUrl(url)
  const urlBad = url.trim() !== '' && normalized === null
  // saving without a new token keeps the stored one (it is never echoed back into the field)
  const effectiveToken = token || hub?.token || ''

  const test = async (cfg: { url: string; token: string }) => {
    abort.current?.abort(); const ctl = new AbortController(); abort.current = ctl
    setCheck({ kind: 'busy' })
    const probe = new HubClient({ hub: () => cfg })   // a throwaway client: testing never touches the saved config
    try { if (!(await probe.health(ctl.signal))) throw new Error('health') } catch (e) { if (!ctl.signal.aborted) setCheck({ kind: 'fail', code: isApiError(e) ? e.code : 'E_NETWORK', step: 'health' }); return }
    try { const r = await probe.get<{ devices: unknown[] }>('/api/v1/devices', { signal: ctl.signal, retries: 0 }); if (!ctl.signal.aborted) setCheck({ kind: 'ok', devices: r.devices.length }) } catch (e) { if (!ctl.signal.aborted) setCheck({ kind: 'fail', code: isApiError(e) ? e.code : 'E_NETWORK', step: 'auth' }) }
  }
  const save = () => {
    if (normalized === null || !effectiveToken) return
    docSync.reset()
    setHub({ url: normalized, token: effectiveToken }); setToken('')
  }
  const disconnect = () => { abort.current?.abort(); docSync.reset(); clearHub(); setToken(''); setUrl(''); setCheck({ kind: 'idle' }) }
  const canAct = normalized !== null && url.trim() !== '' && !!effectiveToken

  const join = async () => {
    const parsed = parseConnectionCode(joinCode, window.location.protocol.startsWith('http') ? window.location.origin : undefined)
    if (parsed === null) { toast(t('first.join.invalid'), { tone: 'danger' }); return }
    setJoinBusy(true)
    try {
      if (window.aaSetup?.joinRemote) {
        const r = await setupValue(window.aaSetup.joinRemote({ url: parsed.url, code: parsed.code, deviceName: joinName.trim() || undefined }))
        setHub(r.hub); setUrl(r.hub.url); toast(t('live.server.join.ok'))
      } else {
        const r = await exchangeConnectionCode(parsed, { deviceName: joinName.trim() || undefined, appVersion: '0.1.0' })
        const next = { url: parsed.url, token: r.clientToken ?? r.deviceToken }
        setHub(next); setUrl(next.url); toast(t('live.server.join.ok'))
      }
      setJoinCode('')
    } catch (e) {
      toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })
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
      toast(t('live.server.browser.imported'))
      await loadBrowser()
    } catch (e) {
      toast(errText(t, isApiError(e) ? e.code : 'E_VALIDATION'), { tone: 'danger' })
    } finally { setBrowserBusy(false) }
  }
  return (
    <div className="settings-stack">
      {hub && <Card className="settings-card">
        <div className="stack gap-3">
          <b>{t('live.server.browser.title')}</b>
          <p className="settings-hint">{t('live.server.browser.hint')}</p>
          {browserStatus === null ? <span className="settings-hint">{t('common.loading')}</span> : <>
            <div className="settings-hint">{t('live.server.browser.domains')}: {browserStatus.cookies.length === 0 ? t('live.server.browser.none') : browserStatus.cookies.map((c) => `${c.domain} (${c.count})`).join(' · ')}</div>
            <div className="settings-hint">{t('live.server.browser.tabs')}: {browserStatus.tabs.length}</div>
          </>}
          <details className="stack gap-2"><summary className="settings-hint">{t('live.server.browser.import')}</summary>
            <textarea className="textarea" rows={3} value={cookieJson} placeholder={t('live.server.browser.importPh')} onChange={(e) => setCookieJson(e.target.value)} />
            <div className="row gap-2" style={{ justifyContent: 'flex-end' }}><Button variant="ghost" onClick={() => void loadBrowser()}>{t('live.server.browser.refresh')}</Button><Button variant="primary" disabled={browserBusy || cookieJson.trim() === ''} onClick={() => void importCookies()}>{t('live.server.browser.importBtn')}</Button></div>
          </details>
        </div>
      </Card>}
      {window.aaSetup && <Card className="settings-card"><AgentSetupChat /></Card>}
      <Card className="settings-card">
        <div className="stack gap-3">
          <b>{t('live.server.join.title')}</b>
          <p className="settings-hint">{t('live.server.join.hint')}</p>
          <textarea className="textarea" rows={2} value={joinCode} disabled={joinBusy} placeholder={t('first.join.placeholder')} onChange={(e) => setJoinCode(e.target.value)} aria-label={t('first.join.label')} />
          <input className="input" value={joinName} disabled={joinBusy} placeholder={t('first.join.deviceName')} aria-label={t('first.join.deviceName')} onChange={(e) => setJoinName(e.target.value)} />
          <div className="row gap-2" style={{ justifyContent: 'flex-end' }}><ScanCodeButton disabled={joinBusy} onResult={setJoinCode} /><Button variant="primary" disabled={joinBusy || joinCode.trim() === ''} onClick={() => void join()}>{t('live.server.join.button')}</Button></div>
        </div>
      </Card>
      <p className="muted settings-lead">{t('live.server.lead')}</p>
      <Card className="settings-card">
        <div className="stack gap-3">
          <div className="row gap-2"><b>{t('live.server.state')}</b><span className="muted">{hub ? t('live.server.on') : t('live.server.off')}</span></div>
          <div>
            <label className="field-label" htmlFor="hub-url">{t('live.server.url')}</label>
            <input id="hub-url" className="input" inputMode="url" autoComplete="off" spellCheck={false} placeholder="http://127.0.0.1:8787" value={url} aria-invalid={urlBad} onChange={(e) => setUrl(e.target.value)} />
            <div className="settings-hint">{urlBad ? t('live.server.url.bad') : t('live.server.url.hint')}</div>
          </div>
          <div>
            <label className="field-label" htmlFor="hub-token">{t('live.server.token')}</label>
            <input id="hub-token" className="input" type="password" autoComplete="off" spellCheck={false} value={token} placeholder={hub ? t('live.server.token.saved') : ''} onChange={(e) => setToken(e.target.value)} />
            <div className="settings-hint">{t('live.server.token.hint')}</div>
          </div>
          <div className="row gap-2 wrap" style={{ justifyContent: 'flex-end' }}>
            {hub && <Button variant="ghost" onClick={disconnect}>{t('live.server.disconnect')}</Button>}
            <Button disabled={!canAct || check.kind === 'busy'} onClick={() => { void test({ url: normalized ?? '', token: effectiveToken }) }}>{t('live.server.test')}</Button>
            <Button variant="primary" disabled={!canAct} onClick={save}>{t('live.server.save')}</Button>
          </div>
          <div role="status" aria-live="polite" className="settings-hint">
            {check.kind === 'busy' && t('live.server.testing')}
            {check.kind === 'ok' && t('live.server.test.ok', { n: check.devices })}
            {check.kind === 'fail' && `${t(check.step === 'health' ? 'live.server.test.health' : 'live.server.test.auth')} — ${errText(t, check.code)}`}
          </div>
        </div>
      </Card>
      <p className="settings-hint">{t('live.server.note')}</p>
    </div>
  )
}
