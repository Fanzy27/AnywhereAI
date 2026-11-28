/** Settings > Devices in live mode: connected devices, clean presence/tools disclosure, one-time pairing codes (with QR & copy feedback) and revoke. */
import { useEffect, useState } from 'react'
import { ShieldOff } from 'lucide-react'
import { Copy, Laptop, Plus, Smartphone } from '../../ui/icons'
import { copyText } from '../../lib/clipboard'
import { Button, Card, ConfirmDialog, DeviceTile, EmptyState, Overlay, QrCode, StatusLabel } from '../../ui'
import { useT, useLang } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { relTime } from '../../lib/format'
import { hubClient, useHub } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import type { HubDevice } from '../../lib/api/mappers'
import { useLiveDevices } from '../../features/live/useLive'
import { errText } from '../../features/live/errors'
import type { Device } from '../../data/types'

type Role = 'device' | 'client'
const TIERS = new Set(['read', 'act', 'control', 'never'])

export function DevicesLive() {
  const t = useT(), lang = useLang()
  const { toast } = useStore()
  const devs = useLiveDevices()
  const [pairOpen, setPairOpen] = useState(false)
  const [pairRole, setPairRole] = useState<Role>('device')
  const [revoke, setRevoke] = useState<Device | null>(null)
  const agentsOf = (id: string) => (devs.raw.find((d) => d.id === id)?.agents ?? []) as { id?: string; name?: string; engine?: { runtime?: string } }[]
  const doRevoke = async (d: Device) => {
    try { await hubClient.post(`/api/v1/devices/${encodeURIComponent(d.id)}/revoke`, {}); toast(t('settings.dev.revoked', { name: d.name })); await devs.refresh() }
    catch (e) { toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }) }
  }
  return (
    <div className="settings-stack">
      <div className="row between gap-3 wrap">
        <p className="muted settings-lead">{t('settings.dev.leadLive', { n: devs.data.length })}</p>
        <div className="row gap-2 wrap">
          <Button variant="primary" icon={Plus} onClick={() => { setPairRole('device'); setPairOpen(true) }}>{t('settings.dev.pair')}</Button>
          <Button icon={Smartphone} onClick={() => { setPairRole('client'); setPairOpen(true) }}>{t('settings.dev.pair.phone')}</Button>
        </div>
      </div>
      {devs.error && <p className="settings-err" role="alert">{errText(t, devs.error.code)}</p>}
      {devs.loading ? <Card><p className="muted">{t('common.loading')}</p></Card>
        : devs.data.length === 0 ? <Card><EmptyState icon={Smartphone} title={t('settings.dev.empty.title')} body={t('settings.dev.empty.body')} action={<Button variant="primary" onClick={() => { setPairRole('device'); setPairOpen(true) }}>{t('settings.dev.pair')}</Button>} /></Card>
        : devs.data.map((d) => (
          <Card key={d.id} className="settings-dev" pad={false}>
            <div className="settings-dev-head">
              <DeviceTile platform={d.platform} size="lg" />
              <span className="grow stack gap-1">
                <span className="settings-dev-name clamp-1">{d.name}</span>
                <span className="row gap-3 wrap settings-hint">
                  <StatusLabel state={d.state} kind="device" />
                  <span>{d.state === 'offline' ? t('settings.dev.lastSeen', { when: relTime(d.lastSeen, lang) }) : t('settings.dev.activeNow')}</span>
                  <span>{t('live.dev.platform', { p: d.platform })}</span>
                </span>
                <span className="settings-hint">{t('settings.dev.agents')}：{agentsOf(d.id).length ? agentsOf(d.id).map((a) => a.name ?? a.engine?.runtime ?? a.id).join(' · ') : t('live.dev.noAgents')}</span>
                <DeviceLiveDetail raw={devs.raw.find((r) => r.id === d.id)} />
              </span>
              <Button variant="danger" size="sm" icon={ShieldOff} onClick={() => setRevoke(d)}>{t('settings.dev.revoke')}</Button>
            </div>
          </Card>
        ))}
      <PairLive open={pairOpen} onClose={() => setPairOpen(false)} initialRole={pairRole} />
      <ConfirmDialog open={!!revoke} danger title={t('settings.dev.revoke.title', { name: revoke?.name ?? '' })} body={t('settings.dev.revoke.body', { name: revoke?.name ?? '' })} confirmLabel={t('settings.dev.revoke.confirm')}
        onConfirm={() => { if (revoke) void doRevoke(revoke) }} onClose={() => setRevoke(null)} />
    </div>
  )
}

/** presence + declared tools from `node.hello` (read-only). Tools stay folded so cards remain clean. */
function DeviceLiveDetail({ raw }: { raw: HubDevice | undefined }) {
  const t = useT(), lang = useLang()
  if (!raw) return null
  const p = raw.presence ?? {}
  const state = !raw.online ? 'offline' : p.state === 'intermittent' ? 'intermittent' : p.active === true ? 'active' : 'idle'
  const tools = (Array.isArray(raw.tools) ? raw.tools : []).filter((x): x is { name: string; tier: string; description?: string } => typeof x?.name === 'string' && !!x.name && typeof x?.tier === 'string' && TIERS.has(x.tier))
  return (
    <>
      <span className="row gap-3 wrap settings-hint">
        <span>{t('settings.dev.presence')}：{t(`settings.dev.presence.${state}`)}</span>
        {typeof p.battery === 'number' && <span>{t('settings.dev.battery', { n: Math.round(p.battery * 100) })}</span>}
        {p.focusApp && <span>{t('settings.dev.focus', { app: p.focusApp })}</span>}
        {raw.online && typeof p.lastActivityAt === 'number' && <span>{t('settings.dev.lastSeen', { when: relTime(new Date(p.lastActivityAt).toISOString(), lang) })}</span>}
      </span>
      {tools.length > 0 && (
        <details className="settings-dev-tools-fold">
          <summary className="settings-hint">{t('settings.dev.tools.count', { n: tools.length })}</summary>
          <div className="row gap-2 wrap" style={{ marginTop: 6 }}>
            {tools.map((x) => <span key={x.name} title={x.description ?? ''} className="settings-dev-tool">{x.name} · {t(`settings.dev.tier.${x.tier}`)}</span>)}
          </div>
        </details>
      )}
    </>
  )
}

function PairLive({ open, onClose, initialRole }: { open: boolean; onClose: () => void; initialRole: Role }) {
  const t = useT()
  const { toast } = useStore()
  const hub = useHub()
  const [publicUrl, setPublicUrl] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (!open) return
    let alive = true
    if (window.aaSetup) void window.aaSetup.status().then((r) => { if (alive && r.ok) setPublicUrl(r.value.serverUrl) }).catch(() => undefined)
    return () => { alive = false }
  }, [open])
  const role: Role = initialRole
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [code, setCode] = useState<{ pairingCode: string; expiresAt: number } | null>(null)
  const [now, setNow] = useState(Date.now())
  useEffect(() => { if (!code) return; const id = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(id) }, [code])
  useEffect(() => { if (!open) { setCode(null); setErr(null) } }, [open])
  const create = async () => {
    setBusy(true); setErr(null)
    try { setCode(await hubClient.post<{ pairingCode: string; expiresAt: number }>('/api/v1/pairing', { role, scope: 'full', ttlSeconds: 600 })); setNow(Date.now()) }
    catch (e) { setErr(errText(t, isApiError(e) ? e.code : 'E_NETWORK')) } finally { setBusy(false) }
  }
  const copy = (value: string) => {
    void copyText(value).then((ok) => toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' }))
  }
  const left = code ? Math.max(0, Math.round((code.expiresAt - now) / 1000)) : 0
  return (
    <Overlay open={open} onClose={onClose} title={t(`live.pair.title.${role}`)}>
      <div className="stack gap-3">
        {!code ? <>
          <div className="pair-intro">
            <span className="pair-intro-icon" aria-hidden>{role === 'device' ? <Laptop size={20} /> : <Smartphone size={20} />}</span>
            <p className="settings-hint">{t(role === 'device' ? 'live.pair.scope.device.hint' : 'live.pair.scope.client.hint')}</p>
          </div>
          {err && <p className="settings-err" role="alert">{err}</p>}
          <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
            <Button variant="primary" disabled={busy} onClick={() => void create()}>{t('live.pair.create')}</Button>
          </div>
        </> : <>
          <div className="pair-success-head">
            <span className="pair-success-dot" aria-hidden />
            <b>{t('live.pair.successTitle')}</b>
            <span className="settings-hint pair-timer">{left > 0 ? t('live.pair.expires', { m: Math.floor(left / 60), s: String(left % 60).padStart(2, '0') }) : t('live.pair.expired')}</span>
          </div>
          <p className="settings-hint">{t('live.pair.once')}</p>
          <output className="pair-code">{code.pairingCode}</output>
          {(hub || publicUrl) && <div className="pair-qr-block">
            {(() => {
              const url = publicUrl || hub?.url || ''
              const payload = `${url}|${code.pairingCode}`
              return <>
                <QrCode value={payload} size={200} label={t('live.pair.qr')} />
                <p className="settings-hint">{t(role === 'device' ? 'live.pair.instruction.device' : 'live.pair.instruction.client')}</p>
                <code className="pair-link">{payload}</code>
                <Button variant="ghost" size="sm" icon={Copy} onClick={() => copy(payload)}>{t('live.pair.copy.link')}</Button>
              </>
            })()}
          </div>}
          <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" icon={Copy} onClick={() => copy(code.pairingCode)}>{t('live.pair.copy')}</Button>
            <Button variant="primary" onClick={onClose}>{t('common.close')}</Button>
          </div>
        </>}
      </div>
    </Overlay>
  )
}
