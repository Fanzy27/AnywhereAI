/** Settings > Devices in live mode: the hub's devices (online / last seen / platform / agents), pairing codes (shown once, with countdown) and revoke. */
import { useEffect, useState } from 'react'
import { Plus, ShieldOff, Smartphone } from 'lucide-react'
import { Button, Card, ConfirmDialog, DeviceTile, EmptyState, Overlay, Segmented, StatusLabel } from '../../ui'
import { useT, useLang } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { relTime } from '../../lib/format'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { useLiveDevices } from '../../features/live/useLive'
import { errText } from '../../features/live/errors'
import type { Device } from '../../data/types'

type Role = 'device' | 'client'

export function DevicesLive() {
  const t = useT(), lang = useLang()
  const { toast } = useStore()
  const devs = useLiveDevices()
  const [pairOpen, setPairOpen] = useState(false)
  const [revoke, setRevoke] = useState<Device | null>(null)
  const agentsOf = (id: string) => (devs.raw.find((d) => d.id === id)?.agents ?? []) as { id?: string; name?: string; engine?: { runtime?: string } }[]
  const doRevoke = async (d: Device) => {
    try { await hubClient.post(`/api/v1/devices/${encodeURIComponent(d.id)}/revoke`, {}); toast(t('settings.dev.revoked', { name: d.name })); await devs.refresh() }
    catch (e) { toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }) }
  }
  return (
    <div className="settings-stack">
      <div className="row between gap-3 wrap">
        <p className="muted settings-lead">{t('settings.dev.lead', { n: devs.data.length })}</p>
        <Button icon={Plus} onClick={() => setPairOpen(true)}>{t('settings.dev.pair')}</Button>
      </div>
      {devs.error && <p className="settings-hint" role="alert">{errText(t, devs.error.code)}</p>}
      {devs.loading ? <Card><p className="muted">{t('common.loading')}</p></Card>
        : devs.data.length === 0 ? <Card><EmptyState icon={Smartphone} title={t('settings.dev.empty.title')} body={t('settings.dev.empty.body')} action={<Button onClick={() => setPairOpen(true)}>{t('settings.dev.pair')}</Button>} /></Card>
        : devs.data.map((d) => (
          <Card key={d.id} className="settings-dev" pad={false}>
            <div className="settings-dev-head">
              <DeviceTile platform={d.platform} size="lg" />
              <span className="grow stack">
                <span className="settings-dev-name clamp-1">{d.name}</span>
                <span className="row gap-3 wrap settings-hint"><StatusLabel state={d.state} kind="device" /><span>{d.state === 'offline' ? t('settings.dev.lastSeen', { when: relTime(d.lastSeen, lang) }) : t('settings.dev.activeNow')}</span><span>{t('live.dev.platform', { p: d.platform })}</span></span>
                <span className="settings-hint">{agentsOf(d.id).length ? agentsOf(d.id).map((a) => a.name ?? a.engine?.runtime ?? a.id).join(' · ') : t('live.dev.noAgents')}</span>
              </span>
              <Button variant="danger" size="sm" icon={ShieldOff} onClick={() => setRevoke(d)}>{t('settings.dev.revoke')}</Button>
            </div>
          </Card>
        ))}
      <PairLive open={pairOpen} onClose={() => setPairOpen(false)} />
      <ConfirmDialog open={!!revoke} danger title={t('settings.dev.revoke.title', { name: revoke?.name ?? '' })} body={t('settings.dev.revoke.body', { name: revoke?.name ?? '' })} confirmLabel={t('settings.dev.revoke.confirm')}
        onConfirm={() => { if (revoke) void doRevoke(revoke) }} onClose={() => setRevoke(null)} />
    </div>
  )
}

function PairLive({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT()
  const [role, setRole] = useState<Role>('device')
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [code, setCode] = useState<{ pairingCode: string; expiresAt: number } | null>(null)
  const [now, setNow] = useState(Date.now())
  useEffect(() => { if (!code) return; const id = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(id) }, [code])
  useEffect(() => { if (!open) { setCode(null); setErr(null); setLabel('') } }, [open])   // the code is shown once: closing forgets it
  const create = async () => {
    setBusy(true); setErr(null)
    try { setCode(await hubClient.post<{ pairingCode: string; expiresAt: number }>('/api/v1/pairing', { role, ttlSeconds: 600, ...(label.trim() ? { label: label.trim() } : {}) })); setNow(Date.now()) }
    catch (e) { setErr(errText(t, isApiError(e) ? e.code : 'E_NETWORK')) } finally { setBusy(false) }
  }
  const left = code ? Math.max(0, Math.round((code.expiresAt - now) / 1000)) : 0
  return (
    <Overlay open={open} onClose={onClose} title={t('settings.dev.pair.title')}>
      <div className="stack gap-3">
        {!code ? <>
          <Segmented<Role> label={t('live.pair.scope')} value={role} onChange={setRole} options={[{ value: 'device', label: t('live.pair.scope.device') }, { value: 'client', label: t('live.pair.scope.client') }]} />
          <p className="settings-hint">{t(role === 'device' ? 'live.pair.scope.device.hint' : 'live.pair.scope.client.hint')}</p>
          <div><label className="field-label" htmlFor="pair-label">{t('live.pair.label')}</label><input id="pair-label" className="input" maxLength={200} value={label} onChange={(e) => setLabel(e.target.value)} /></div>
          {err && <p className="settings-hint" role="alert">{err}</p>}
          <div className="row gap-2" style={{ justifyContent: 'flex-end' }}><Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button><Button variant="primary" disabled={busy} onClick={() => { void create() }}>{t('live.pair.create')}</Button></div>
        </> : <>
          <p className="settings-hint">{t('live.pair.once')}</p>
          <output className="input" style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 'var(--fs-lg, 20px)', letterSpacing: '0.08em', userSelect: 'all', textAlign: 'center' }}>{code.pairingCode}</output>
          <p className="settings-hint" role="timer">{left > 0 ? t('live.pair.expires', { m: Math.floor(left / 60), s: String(left % 60).padStart(2, '0') }) : t('live.pair.expired')}</p>
          <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => { void navigator.clipboard?.writeText(code.pairingCode) }}>{t('live.pair.copy')}</Button>
            <Button variant="primary" onClick={onClose}>{t('common.close')}</Button>
          </div>
        </>}
      </div>
    </Overlay>
  )
}
