/** Settings > Server: opt-in live mode. Hub URL + client token (localStorage `aa.hub`), connection test, disconnect. The token is never shown after saving, logged or put in a URL. */
import { useEffect, useRef, useState } from 'react'
import { Button, Card } from '../../ui'
import { useT } from '../../lib/i18n'
import { clearHub, normalizeHubUrl, setHub, useHub } from '../../lib/api'
import { HubClient, isApiError } from '../../lib/api/client'
import { errText } from '../../features/live/errors'
import { docSync } from '../../features/live/docSync'

type Check = { kind: 'idle' } | { kind: 'busy' } | { kind: 'ok'; devices: number } | { kind: 'fail'; code: string; step: 'health' | 'auth' }

export function Server() {
  const t = useT()
  const hub = useHub()
  const [url, setUrl] = useState(hub?.url === '' ? '/' : hub?.url ?? '')
  const [token, setToken] = useState('')
  const [check, setCheck] = useState<Check>({ kind: 'idle' })
  const abort = useRef<AbortController | null>(null)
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
    try { const r = await probe.get<{ devices: unknown[] }>('/api/v1/devices', { signal: ctl.signal, retries: 0 }); setCheck({ kind: 'ok', devices: r.devices.length }) } catch (e) { if (!ctl.signal.aborted) setCheck({ kind: 'fail', code: isApiError(e) ? e.code : 'E_NETWORK', step: 'auth' }) }
  }
  const save = () => {
    if (normalized === null || !effectiveToken) return
    docSync.reset()
    setHub({ url: normalized, token: effectiveToken }); setToken('')
  }
  const disconnect = () => { abort.current?.abort(); docSync.reset(); clearHub(); setToken(''); setUrl(''); setCheck({ kind: 'idle' }) }
  const canAct = normalized !== null && url.trim() !== '' && !!effectiveToken

  return (
    <div className="settings-stack">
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
