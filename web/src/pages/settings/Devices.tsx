import { useState } from 'react'
import { ShieldOff } from 'lucide-react'
import { ChevronDown, Lock, Plus, Smartphone } from '../../ui/icons'
import { Button, Card, ConfirmDialog, DeviceTile, EmptyState, Overlay, StatusLabel, cx } from '../../ui'
import { useT, useLang } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { relTime } from '../../lib/format'
import type { Device, Tier } from '../../data/types'
import { setPrefs, usePrefs, type TierPick } from './prefs'
import { PairPanel, Saved } from './shared'

const ORDER: Tier[] = ['read', 'act', 'control']
const rank = (x: Tier) => ORDER.indexOf(x)

export function Devices() {
  const t = useT()
  const { devices } = useStore()
  const p = usePrefs()
  const [pairOpen, setPairOpen] = useState(false)
  const visible = devices.filter((d) => !p.revokedDevices.includes(d.id))
  return (
    <div className="settings-stack">
      <div className="row between gap-3 wrap">
        <p className="muted settings-lead">{t('settings.dev.lead', { n: visible.length })}</p>
        <Button icon={Plus} onClick={() => setPairOpen(true)}>{t('settings.dev.pair')}</Button>
      </div>
      {visible.length === 0
        ? <Card><EmptyState icon={Smartphone} title={t('settings.dev.empty.title')} body={t('settings.dev.empty.body')} action={<Button onClick={() => setPairOpen(true)}>{t('settings.dev.pair')}</Button>} /></Card>
        : visible.map((d) => <DeviceCard key={d.id} d={d} />)}
      <Overlay open={pairOpen} onClose={() => setPairOpen(false)} title={t('settings.dev.pair.title')}>
        <PairPanel prefix="settings.pair" />
        <div className="row" style={{ justifyContent: 'flex-end', marginTop: 'var(--s4)' }}><Button variant="ghost" onClick={() => setPairOpen(false)}>{t('common.close')}</Button></div>
      </Overlay>
    </div>
  )
}

function DeviceCard({ d }: { d: Device }) {
  const t = useT(), lang = useLang()
  const { agents, toast } = useStore()
  const p = usePrefs()
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const maxTier = d.tools.reduce<Tier>((m, x) => (x.tier !== 'never' && rank(x.tier) > rank(m) ? x.tier : m), 'read')
  // agents that live on this device + the orchestrator, which reaches every device through the hub
  const rows = agents.filter((a) => a.deviceId === d.id || a.kind === 'super')
  const defaultTier = (a: (typeof agents)[number]): TierPick => (a.deviceId === d.id ? (maxTier as TierPick) : 'read')
  const get = (a: (typeof agents)[number]) => p.tiers[`${d.id}:${a.id}`] ?? defaultTier(a)
  const labelId = `dev-${d.id}`
  const bodyId = `${labelId}-body`
  const options: { value: TierPick; label: string }[] = [
    { value: 'read', label: t('settings.dev.tier.read') }, { value: 'act', label: t('settings.dev.tier.act') }, { value: 'control', label: t('settings.dev.tier.control') },
  ]
  const revoke = () => {
    setPrefs({ revokedDevices: [...p.revokedDevices, d.id] })
    toast(t('settings.dev.revoked', { name: d.name }), { undo: () => setPrefs({ revokedDevices: p.revokedDevices.filter((x) => x !== d.id) }) })
  }
  return (
    <Card className="settings-dev" pad={false}>
      <button className="settings-dev-head" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
        <DeviceTile platform={d.platform} size="lg" />
        <span className="grow stack">
          <span className="settings-dev-name clamp-1">{d.name}</span>
          <span className="row gap-3 wrap settings-hint"><StatusLabel state={d.state} kind="device" /><span>{d.active ? t('settings.dev.activeNow') : t('settings.dev.lastSeen', { when: relTime(d.lastSeen, lang) })}</span></span>
        </span>
        <ChevronDown size={18} strokeWidth={1.8} aria-hidden className={cx('settings-chev', open && 'is-open')} />
      </button>
      {open && (
        <div id={bodyId} className="settings-dev-body">
          <div className="settings-hint">{t('settings.dev.matrix.hint')}</div>
          <div className="settings-matrix" role="group" aria-label={t('settings.dev.matrix.label', { name: d.name })}>
            <div className="settings-matrix-head" aria-hidden>
              <span />{options.map((o) => <span key={o.value}>{o.label}</span>)}
            </div>
            {rows.map((a) => (
              <div key={a.id} className="settings-matrix-row">
                <div className="settings-matrix-agent"><span className="clamp-1">{a.name}</span><Saved id={`tier-${d.id}-${a.id}`} /></div>
                <div className="settings-matrix-cells" role="radiogroup" aria-label={t('settings.dev.matrix.agentLabel', { agent: a.name, name: d.name })}>
                  {options.map((o) => {
                    const off = rank(o.value) > rank(maxTier)
                    return (
                      <label key={o.value} className={cx('settings-cell', off && 'is-off')}>
                        <input type="radio" name={`tier-${d.id}-${a.id}`} checked={get(a) === o.value} disabled={off} aria-label={off ? t('settings.dev.tier.never.aria', { tier: o.label }) : o.label}
                          onChange={() => setPrefs({ tiers: { ...p.tiers, [`${d.id}:${a.id}`]: o.value } }, `tier-${d.id}-${a.id}`)} />
                        {off ? <Lock size={14} strokeWidth={1.9} aria-hidden /> : <i aria-hidden />}
                        {off && <span className="settings-cell-never">{t('settings.dev.tier.never')}</span>}
                      </label>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
          <p className="settings-hint">{t('settings.dev.control.note')}</p>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button variant="danger" icon={ShieldOff} onClick={() => setConfirm(true)}>{t('settings.dev.revoke')}</Button>
          </div>
        </div>
      )}
      <ConfirmDialog open={confirm} danger title={t('settings.dev.revoke.title', { name: d.name })} body={t('settings.dev.revoke.body', { name: d.name })} confirmLabel={t('settings.dev.revoke.confirm')} onConfirm={revoke} onClose={() => setConfirm(false)} />
    </Card>
  )
}
