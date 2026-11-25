/**
 * 手机端首次启动（2026-11-23）：只配置“连哪个服务器”。
 * 手机是纯客户端：模型 API、本机 Agent、数据位置、文档初始化都在电脑/服务器侧完成，这里不再出现。
 */
import { useState } from 'react'
import { ScanCodeButton } from '../../ui'
import { Button } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { getHub, setHub } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { parseConnectionCode, exchangeConnectionCode } from '../../lib/api/join'
import { checkServer } from '../../lib/setup'
import { getPrefs, setPrefs } from './prefs'
import { useHub } from '../../lib/api'
import './settings.css'

export function MobileOnboarding({ go }: { go: (page: 'today') => void }) {
  const t = useT()
  const { toast } = useStore()
  const hub = useHub()
  const [code, setCode] = useState('')
  const [name, setName] = useState(() => (typeof navigator !== 'undefined' && /iPhone|iPad|iPod/i.test(navigator.userAgent) ? '' : ''))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [advanced, setAdvanced] = useState(false)
  const [url, setUrl] = useState(getHub()?.url ?? '')
  const [token, setToken] = useState('')
  const [connected, setConnected] = useState<{ devices: number; documents: number } | null>(null)

  const done = () => { setPrefs({ onboardingDone: true, setup: { ...getPrefs().setup, mode: 'remote' } }); go('today') }

  const connect = async () => {
    if (busy) return
    setError(''); setBusy(true)
    try {
      let hubConfig
      if (code.trim() !== '') {
        const parsed = parseConnectionCode(code, getHub()?.url || undefined)
        if (parsed === null) throw new Error('E_CONNECTION_CODE')
        const joined = await exchangeConnectionCode(parsed, { deviceName: name.trim() || undefined, appVersion: '1.1' })
        hubConfig = { url: parsed.url, token: joined.clientToken ?? joined.deviceToken }
        setHub(hubConfig)
      } else {
        const candidate = { url, token: token.trim() }
        if (!candidate.url || !candidate.token) throw new Error('E_VALIDATION')
        hubConfig = candidate
        setHub(hubConfig)
      }
      const checked = await checkServer(hubConfig)
      setConnected({ devices: checked.devices, documents: checked.documents })
      toast(t('mobileSetup.connected'))
      done()
    } catch (e) {
      setError(isApiError(e) ? e.code : (e instanceof Error && /^E_/.test(e.message) ? e.message : 'E_NETWORK'))
    } finally { setBusy(false) }
  }

  return (
    <div className="mobile-setup">
      <div className="mobile-setup-card">
        <div className="mobile-setup-badge">AnywhereAI</div>
        <h1>{t('mobileSetup.title')}</h1>
        <p className="settings-hint">{t('mobileSetup.lead')}</p>

        {hub && !connected && <div className="mobile-setup-current">
          <span className="settings-hint">{t('mobileSetup.current', { url: hub.url })}</span>
          <Button variant="primary" onClick={done}>{t('mobileSetup.continue')}</Button>
        </div>}

        {!connected && <>
          <label className="agent-setup-field">
            <span className="field-label">{t('mobileSetup.code')}</span>
            <textarea className="textarea" rows={2} value={code} disabled={busy} placeholder={t('first.join.placeholder')} onChange={(e) => setCode(e.target.value)} aria-label={t('mobileSetup.code')} />
            <div className="row gap-2"><ScanCodeButton disabled={busy} onResult={(value) => setCode(value)} /><span className="settings-hint grow">{t('mobileSetup.codeHint')}</span></div>
          </label>
          <label className="agent-setup-field">
            <span className="field-label">{t('mobileSetup.name')}</span>
            <input className="input" value={name} disabled={busy} placeholder={t('mobileSetup.namePh')} onChange={(e) => setName(e.target.value)} aria-label={t('mobileSetup.name')} />
            <span className="settings-hint">{t('mobileSetup.nameHint')}</span>
          </label>
          <details className="agent-setup-help" open={advanced} onToggle={(e) => setAdvanced((e.target as HTMLDetailsElement).open)}>
            <summary className="settings-hint">{t('mobileSetup.advanced')}</summary>
            <label className="agent-setup-field"><span className="field-label">{t('first.server.url')}</span><input className="input" value={url} disabled={busy} placeholder="https://hub.example.com" onChange={(e) => setUrl(e.target.value)} /></label>
            <label className="agent-setup-field"><span className="field-label">{t('first.server.token')}</span><input className="input" type="password" autoComplete="off" value={token} disabled={busy} placeholder={t('first.server.token')} onChange={(e) => setToken(e.target.value)} /></label>
          </details>
          {error !== '' && <p className="settings-hint" role="alert">{t('mobileSetup.error', { code: error })}</p>}
          <Button variant="primary" size="lg" block disabled={busy || (code.trim() === '' && (!url.trim() || !token.trim()))} onClick={() => void connect()}>
            {busy ? t('mobileSetup.connecting') : t('mobileSetup.connect')}
          </Button>
          <p className="settings-hint">{t('mobileSetup.note')}</p>
        </>}
      </div>
    </div>
  )
}
