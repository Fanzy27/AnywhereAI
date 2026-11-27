/**
 * 「让 Agent 帮我配服务器」——一次说清楚的安装面板（2026-11-23）。
 * 用户反馈：不要问很多次；先把需要什么、是什么、怎么获取、为什么需要讲清楚，然后一次填写、一个按钮。
 * 执行仍通过桌面 bridge（SSH 安装 + 自动 join）；密钥只用于本次连接。
 */
import { useState } from 'react'
import { KeyRound, Loader2, Network, PackageCheck } from 'lucide-react'
import { Bot, Check, Copy, Globe, Server } from '../../ui/icons'
import { Button } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { setupValue } from '../../lib/setup'
import { setHub, useHub } from '../../lib/api'
import { errText } from '../../features/live/errors'

export function AgentSetupChat() {
  const t = useT()
  const { toast } = useStore()
  const hub = useHub()
  const [host, setHost] = useState('')
  const [user, setUser] = useState('root')
  const [keyPath, setKeyPath] = useState('~/.ssh/id_ed25519')
  const [domain, setDomain] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [card, setCard] = useState<{ url: string; deviceCode: string; clientCode: string } | null>(null)
  const [connected, setConnected] = useState(false)

  const start = async () => {
    if (!window.aaSetup?.provisionServer) { setError('E_DESKTOP_REQUIRED'); return }
    if (!/^[A-Za-z0-9.-]{1,253}$/.test(host.trim())) { setError('E_SERVER_ADDRESS'); return }
    if (!/^(root|[a-z_][a-z0-9_-]{0,31})$/.test(user.trim())) { setError('E_SSH_USER'); return }
    setBusy(true); setError(''); setCard(null); setConnected(false)
    try {
      const result = await setupValue(window.aaSetup.provisionServer({
        host: host.trim(), user: user.trim() || 'root', keyPath: keyPath.trim() || '~/.ssh/id_ed25519',
        ...(domain.trim() ? { domain: domain.trim() } : {}),
      }))
      setCard(result)
      try {
        const joined = await setupValue(window.aaSetup.joinRemote({ url: result.url, code: result.deviceCode }))
        setHub(joined.hub); setConnected(true)
      } catch { /* 服务器已装好：保留连接码，用户可手动登录 */ }
    } catch (e) {
      setError(isApiError(e) ? e.code : (e instanceof Error && /^E_/.test(e.message) ? e.message : 'E_SSH_FAILED'))
    } finally { setBusy(false) }
  }

  return (
    <div className="agent-setup">
      <div className="agent-setup-head">
        <span className="agent-setup-badge" aria-hidden><Bot size={18} /></span>
        <div className="stack"><b>{t('live.server.agent.title')}</b><p className="settings-hint">{t('serverSetup.lead')}</p></div>
      </div>

      <div className="agent-setup-req-grid">
        {([
          ['serverSetup.item1', Server],
          ['serverSetup.item2', Network],
          ['serverSetup.item3', KeyRound],
          ['serverSetup.item4', Globe],
          ['serverSetup.item5', PackageCheck],
        ] as const).map(([key, Icon]) => (
          <div className="agent-setup-req" key={key}>
            <span className="agent-setup-req-icon" aria-hidden><Icon size={16} /></span>
            <div className="agent-setup-req-body">
              <b>{t(`${key}.title`)}</b>
              <p>{t(`${key}.what`)}</p>
              <p className="settings-hint"><b>{t('serverSetup.why')}</b> {t(`${key}.why`).replace(/^为什么：/, '')}</p>
              <p className="settings-hint"><b>{t('serverSetup.how')}</b> {t(`${key}.how`).replace(/^怎么获取：/, '')}</p>
            </div>
          </div>
        ))}
      </div>

      <details className="agent-setup-help"><summary className="settings-hint">{t('serverSetup.noServer.title')}</summary><p className="settings-hint">{t('serverSetup.noServer.body')}</p></details>

      <div className="agent-setup-form-card">
        <div className="agent-setup-form-title">{t('serverSetup.formTitle')}</div>
        <div className="agent-setup-form-grid">
        <label className="agent-setup-field is-wide"><span className="field-label">{t('serverSetup.host')}</span>
          <input className="input" value={host} disabled={busy} placeholder="203.0.113.10 / hub.example.com" onChange={(e) => setHost(e.target.value)} />
          <span className="settings-hint">{t('serverSetup.hostHint')}</span>
        </label>
        <div className="row gap-2 wrap">
          <label className="agent-setup-field grow"><span className="field-label">{t('serverSetup.user')}</span>
            <input className="input" value={user} disabled={busy} placeholder="root / ubuntu" onChange={(e) => setUser(e.target.value)} />
            <span className="settings-hint">{t('serverSetup.userHint')}</span>
          </label>
          <label className="agent-setup-field grow"><span className="field-label">{t('serverSetup.key')}</span>
            <input className="input" value={keyPath} disabled={busy} placeholder="~/.ssh/id_ed25519" onChange={(e) => setKeyPath(e.target.value)} />
            <span className="settings-hint">{t('serverSetup.keyHint')}</span>
          </label>
        </div>
        <label className="agent-setup-field"><span className="field-label">{t('serverSetup.domain')}</span>
          <input className="input" value={domain} disabled={busy} placeholder="hub.example.com" onChange={(e) => setDomain(e.target.value)} />
          <span className="settings-hint">{t('serverSetup.domainHint')}</span>
        </label>
        <p className="settings-hint">{t('serverSetup.builtin')}</p>
        </div>
      </div>

      {error !== '' && <p className="settings-hint" role="alert">{errText(t, error)}</p>}
      {busy && <p className="settings-hint agent-setup-progress"><Loader2 size={14} className="spin" aria-hidden />{t('serverSetup.installing')}</p>}
      {card && (
        <div className="agent-chat-card">
          <div className="settings-hint">{t('serverSetup.serverUrl')}: <code>{card.url}</code></div>
          <div className="settings-hint">{t('serverSetup.computerCode')}: <code>{card.deviceCode}</code></div>
          <div className="settings-hint">{t('serverSetup.mobileCode')}: <code>{card.clientCode}</code></div>
          <div className="row gap-2 wrap">
            <Button size="sm" icon={Copy} onClick={() => { void navigator.clipboard?.writeText(`${card.url}|${card.deviceCode}`); toast(t('serverSetup.copied')) }}>{t('serverSetup.copy')}</Button>
            {connected && <Button size="sm" variant="ghost" icon={Check} disabled>{t('serverSetup.connected')}</Button>}
          </div>
          <span className="settings-hint">{t('serverSetup.after')}</span>
        </div>
      )}
      <div className="agent-setup-actions">
        <span className="settings-hint">{t('serverSetup.privacy')}</span>
        <Button variant="primary" disabled={busy} onClick={() => void start()}>{busy ? t('serverSetup.running') : t('serverSetup.start')}</Button>
      </div>
      {hub && <p className="settings-hint">{t('serverSetup.current', { url: hub.url })}</p>}
    </div>
  )
}
