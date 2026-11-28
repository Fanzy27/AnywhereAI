/**
 * Settings > Devices in live mode:
 *  - Real computers, mobile devices, and SSH-relayed remote hosts (with SSH Relay badge)
 *  - Desktop-hosted Remote SSH Relay management (reads ~/.ssh/config, probes remote OS + installed agents,
 *    connects via pure `ssh -T` stdio with ZERO port forwarding and ZERO remote daemon installation)
 *  - One-time pairing codes (with QR), folded web/API tokens, and device revoke
 */
import { useCallback, useEffect, useState } from 'react'
import { KeyRound, ShieldOff, Server, Plug, Unplug, Trash2, RefreshCw, Search } from 'lucide-react'
import { ChevronDown, Copy, Laptop, Plus, Smartphone } from '../../ui/icons'
import { copyText } from '../../lib/clipboard'
import { Button, Card, ConfirmDialog, DeviceTile, EmptyState, Overlay, Pill, QrCode, StatusLabel, cx } from '../../ui'
import { useT, useLang } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { relTime } from '../../lib/format'
import { hubClient, useHub } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import type { HubDevice } from '../../lib/api/mappers'
import {
  setupValue,
  type RemoteHostProbeResult,
  type SshHostEntry,
  type SshRelayStatus,
} from '../../lib/setup'
import { useLiveDevices } from '../../features/live/useLive'
import { errText } from '../../features/live/errors'
import type { Device } from '../../data/types'

type Role = 'device' | 'client'
const TIERS = new Set(['read', 'act', 'control', 'never'])

function classifyDevice(d: Device, raw: HubDevice | undefined): 'internal' | 'computer' | 'mobile' | 'token' {
  if (d.id === 'dev_monitor_internal' || d.name === 'Monitor Bot Internal') return 'internal'
  const hasAgents = Array.isArray(raw?.agents) && raw.agents.length > 0
  const hasTools = Array.isArray(raw?.tools) && raw.tools.length > 0
  const isNode = raw?.role === 'device' || raw?.online === true || hasAgents || hasTools
  if (isNode) return 'computer'
  if (raw?.clientKind === 'mobile' || d.platform === 'ios' || d.platform === 'android') return 'mobile'
  return 'token'
}

export function DevicesLive() {
  const t = useT(), lang = useLang()
  const { toast } = useStore()
  const devs = useLiveDevices()
  const [pairOpen, setPairOpen] = useState(false)
  const [pairRole, setPairRole] = useState<Role>('device')
  const [relayModalOpen, setRelayModalOpen] = useState(false)
  const [revoke, setRevoke] = useState<Device | null>(null)
  const [localDeviceId, setLocalDeviceId] = useState<string | undefined>(undefined)
  const [tokensOpen, setTokensOpen] = useState(false)
  const [relays, setRelays] = useState<SshRelayStatus[]>([])
  const [relayBusyId, setRelayBusyId] = useState<string | null>(null)

  const refreshRelays = useCallback(async () => {
    if (!window.aaRemote) return
    try {
      setRelays(await setupValue(window.aaRemote.list()))
    } catch { /* ignore */ }
  }, [])

  useEffect(() => {
    void refreshRelays()
  }, [refreshRelays])

  useEffect(() => {
    if (!window.aaSetup) return
    let alive = true
    void window.aaSetup.status().then((r) => { if (alive && r.ok && r.value.deviceId) setLocalDeviceId(r.value.deviceId) }).catch(() => undefined)
    return () => { alive = false }
  }, [])

  const rawById = new Map(devs.raw.map((r) => [r.id, r]))
  const agentsOf = (id: string) => (rawById.get(id)?.agents ?? []) as { id?: string; name?: string; engine?: { runtime?: string } }[]

  const classified = devs.data.map((d) => ({ device: d, raw: rawById.get(d.id), kind: classifyDevice(d, rawById.get(d.id)) }))
  const realDevices = classified.filter((x) => x.kind === 'computer' || x.kind === 'mobile')
  const otherTokens = classified.filter((x) => x.kind === 'token')

  const doRevoke = async (d: Device) => {
    try { await hubClient.post(`/api/v1/devices/${encodeURIComponent(d.id)}/revoke`, {}); toast(t('settings.dev.revoked', { name: d.name })); await devs.refresh() }
    catch (e) { toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }) }
  }

  const toggleRelay = async (relay: SshRelayStatus) => {
    if (!window.aaRemote || relayBusyId) return
    setRelayBusyId(relay.id)
    try {
      if (relay.state === 'online' || relay.state === 'connecting') {
        await setupValue(window.aaRemote.disconnect({ id: relay.id }))
        toast(t('settings.relay.disconnected', { name: relay.displayName }))
      } else {
        await setupValue(window.aaRemote.connect({ id: relay.id }))
        toast(t('settings.relay.connected', { name: relay.displayName }), { tone: 'ok' })
      }
      await refreshRelays()
      await devs.refresh()
    } catch (e) {
      toast(e instanceof Error ? e.message : t('settings.relay.connectFailed'), { tone: 'danger' })
    } finally {
      setRelayBusyId(null)
    }
  }

  const removeRelay = async (relay: SshRelayStatus) => {
    if (!window.aaRemote || relayBusyId) return
    setRelayBusyId(relay.id)
    try {
      await setupValue(window.aaRemote.remove({ id: relay.id }))
      toast(t('settings.relay.removed', { name: relay.displayName }))
      await refreshRelays()
      await devs.refresh()
    } catch (e) {
      toast(e instanceof Error ? e.message : t('settings.relay.connectFailed'), { tone: 'danger' })
    } finally {
      setRelayBusyId(null)
    }
  }

  return (
    <div className="settings-stack">
      <div className="row between gap-3 wrap">
        <p className="muted settings-lead">{t('settings.dev.leadLive', { n: realDevices.length })}</p>
        <div className="row gap-2 wrap">
          <Button variant="primary" icon={Plus} onClick={() => { setPairRole('device'); setPairOpen(true) }}>{t('settings.dev.pair')}</Button>
          {window.aaRemote && (
            <Button icon={Server} onClick={() => setRelayModalOpen(true)}>{t('settings.relay.add')}</Button>
          )}
          <Button icon={Smartphone} onClick={() => { setPairRole('client'); setPairOpen(true) }}>{t('settings.dev.pair.phone')}</Button>
        </div>
      </div>
      {devs.error && <p className="settings-err" role="alert">{errText(t, devs.error.code)}</p>}
      {devs.loading ? <Card><p className="muted">{t('common.loading')}</p></Card>
        : realDevices.length === 0 ? <Card><EmptyState icon={Smartphone} title={t('settings.dev.empty.title')} body={t('settings.dev.empty.body')} action={<Button variant="primary" onClick={() => { setPairRole('device'); setPairOpen(true) }}>{t('settings.dev.pair')}</Button>} /></Card>
        : realDevices.map(({ device: d, raw, kind }) => {
          const isThisDevice = !!localDeviceId && d.id === localDeviceId
          const isSshRelay = raw?.meta?.transport === 'ssh-relay'
          const sshHost = typeof raw?.meta?.sshHost === 'string' ? raw.meta.sshHost : undefined
          const agentNames = agentsOf(d.id).map((a) => a.name ?? a.engine?.runtime ?? a.id).filter(Boolean)
          const lastActivity = raw?.lastUsedAt ?? raw?.createdAt
          return (
            <Card key={d.id} className="settings-dev" pad={false}>
              <div className="settings-dev-head">
                <DeviceTile platform={d.platform} size="lg" />
                <span className="grow stack gap-1" style={{ minWidth: 0 }}>
                  <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                    <span className="settings-dev-name clamp-1">{d.name}</span>
                    {isThisDevice && <Pill tone="accent">{t('settings.dev.thisDevice')}</Pill>}
                    {isSshRelay && <Pill tone="accent">{t('settings.relay.badge')}</Pill>}
                    {kind === 'mobile' && <Pill>{t('settings.dev.mobileBadge')}</Pill>}
                  </span>
                  {kind === 'mobile' ? (
                    <span className="row gap-3 wrap settings-hint">
                      <span>{t('settings.dev.mobileClient')}</span>
                      <span>{t('live.dev.platform', { p: d.platform })}</span>
                      {lastActivity ? <span>{t('settings.dev.lastSeen', { when: relTime(new Date(lastActivity).toISOString(), lang) })}</span> : null}
                    </span>
                  ) : (
                    <>
                      <span className="row gap-3 wrap settings-hint">
                        <StatusLabel state={d.state} kind="device" />
                        <span>{d.state === 'offline' ? t('settings.dev.lastSeen', { when: relTime(d.lastSeen, lang) }) : t('settings.dev.activeNow')}</span>
                        <span>{t('live.dev.platform', { p: d.platform })}</span>
                        {sshHost && <span>SSH: <code>{sshHost}</code></span>}
                      </span>
                      <span className="settings-hint">{t('settings.dev.agents')}：{agentNames.length ? agentNames.join(' · ') : t('live.dev.noAgents')}</span>
                      <DeviceLiveDetail raw={raw} />
                    </>
                  )}
                </span>
                <Button variant="danger" size="sm" icon={ShieldOff} onClick={() => setRevoke(d)}>{t('settings.dev.revoke')}</Button>
              </div>
            </Card>
          )
        })}

      {window.aaRemote && relays.length > 0 && (
        <Card className="settings-card">
          <div className="row between gap-3">
            <div className="row gap-2" style={{ alignItems: 'center' }}>
              <Server size={16} aria-hidden />
              <h3>{t('settings.relay.sectionTitle')}</h3>
            </div>
            <Button size="sm" variant="ghost" icon={RefreshCw} onClick={() => void refreshRelays()}>{t('common.refresh')}</Button>
          </div>
          <p className="settings-hint">{t('settings.relay.sectionHint')}</p>
          <div className="stack gap-2">
            {relays.map((r) => {
              const busy = relayBusyId === r.id
              const online = r.state === 'online' || r.state === 'connecting'
              return (
                <div key={r.id} className="row between gap-3 wrap" style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid var(--line, rgba(128,128,128,0.2))', alignItems: 'center' }}>
                  <div className="grow stack gap-1" style={{ minWidth: 0 }}>
                    <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                      <span style={{ fontWeight: 500 }}>{r.displayName}</span>
                      <code className="settings-hint" style={{ fontSize: 12 }}>{r.user ? `${r.user}@${r.host}` : r.host}</code>
                      <Pill tone={r.state === 'online' ? 'accent' : undefined}>
                        {t(`settings.relay.state.${r.state}`)}
                      </Pill>
                    </div>
                    <span className="settings-hint" style={{ fontSize: 12 }}>
                      {t('settings.relay.agentsList', { list: r.agents.join(', ') || '—' })}
                      {r.error ? ` · ${r.error}` : ''}
                    </span>
                  </div>
                  <div className="row gap-2">
                    <Button size="sm" variant={online ? 'ghost' : 'primary'} icon={online ? Unplug : Plug} disabled={busy} onClick={() => void toggleRelay(r)}>
                      {online ? t('settings.relay.disconnect') : t('settings.relay.connect')}
                    </Button>
                    <Button size="sm" variant="ghost" icon={Trash2} disabled={busy} onClick={() => void removeRelay(r)}>
                      {t('common.delete')}
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        </Card>
      )}

      {otherTokens.length > 0 && (
        <div className="settings-collapse">
          <button
            type="button"
            className="settings-collapse-head"
            aria-expanded={tokensOpen}
            onClick={() => setTokensOpen((v) => !v)}
          >
            <span className="settings-panel-icon" aria-hidden><KeyRound size={16} /></span>
            <span className="grow stack gap-1">
              <b>{t('settings.dev.otherTokens.title', { n: otherTokens.length })}</b>
              <span className="settings-hint">{t('settings.dev.otherTokens.hint')}</span>
            </span>
            <ChevronDown size={17} aria-hidden className={cx('settings-chev', tokensOpen && 'is-open')} />
          </button>
          {tokensOpen && (
            <div className="settings-collapse-body stack gap-2">
              {otherTokens.map(({ device: d, raw }) => {
                const ts = raw?.lastUsedAt ?? raw?.createdAt
                return (
                  <div key={d.id} className="settings-token-row">
                    <div className="grow stack gap-1" style={{ minWidth: 0 }}>
                      <span className="clamp-1">{d.name}</span>
                      <span className="row gap-3 wrap settings-hint">
                        <span>{t('live.dev.platform', { p: d.platform })}</span>
                        {ts ? <span>{t('settings.dev.lastSeen', { when: relTime(new Date(ts).toISOString(), lang) })}</span> : null}
                      </span>
                    </div>
                    <Button variant="danger" size="sm" icon={ShieldOff} onClick={() => setRevoke(d)}>{t('settings.dev.revoke')}</Button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      <PairLive open={pairOpen} onClose={() => setPairOpen(false)} initialRole={pairRole} />
      <SshRelayModal
        open={relayModalOpen}
        onClose={() => setRelayModalOpen(false)}
        onConnected={async () => { await refreshRelays(); await devs.refresh() }}
      />
      <ConfirmDialog open={!!revoke} danger title={t('settings.dev.revoke.title', { name: revoke?.name ?? '' })} body={t('settings.dev.revoke.body', { name: revoke?.name ?? '' })} confirmLabel={t('settings.dev.revoke.confirm')}
        onConfirm={() => { if (revoke) void doRevoke(revoke) }} onClose={() => setRevoke(null)} />
    </div>
  )
}

function SshRelayModal({ open, onClose, onConnected }: { open: boolean; onClose: () => void; onConnected: () => Promise<void> }) {
  const t = useT()
  const { toast } = useStore()
  const [sshHosts, setSshHosts] = useState<SshHostEntry[]>([])
  const [host, setHost] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [user, setUser] = useState('')
  const [port, setPort] = useState('')
  const [identityFile, setIdentityFile] = useState('')
  const [autoConnect, setAutoConnect] = useState(true)
  const [probing, setProbing] = useState(false)
  const [probe, setProbe] = useState<RemoteHostProbeResult | null>(null)
  const [selectedAgents, setSelectedAgents] = useState<string[]>([])
  const [connecting, setConnecting] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    if (!open) return
    setErr('')
    setProbe(null)
    if (window.aaSetup?.scanSshHosts) {
      void setupValue(window.aaSetup.scanSshHosts()).then(setSshHosts).catch(() => setSshHosts([]))
    }
  }, [open])

  const pickHost = (entry: SshHostEntry) => {
    setHost(entry.alias)
    setDisplayName(entry.alias)
    setUser(entry.user ?? '')
    setPort(entry.port ? String(entry.port) : '')
    setIdentityFile(entry.identityFile ?? '')
    setProbe(null)
    setErr('')
  }

  const runProbe = async () => {
    if (!window.aaRemote || !host.trim() || probing) return
    setProbing(true)
    setErr('')
    setProbe(null)
    try {
      const res = await setupValue(window.aaRemote.probe({
        host: host.trim(),
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
        ...(user.trim() ? { user: user.trim() } : {}),
        ...(port.trim() ? { port: Number(port) } : {}),
        ...(identityFile.trim() ? { identityFile: identityFile.trim() } : {}),
      }))
      setProbe(res)
      if (!res.ok) {
        setErr(res.error || t('settings.relay.probeFailed'))
      } else {
        setSelectedAgents(res.agents.filter((a) => a.installed).map((a) => a.id))
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('settings.relay.probeFailed'))
    } finally {
      setProbing(false)
    }
  }

  const saveAndConnect = async () => {
    if (!window.aaRemote || !host.trim() || connecting) return
    setConnecting(true)
    setErr('')
    try {
      const added = await setupValue(window.aaRemote.add({
        displayName: displayName.trim() || host.trim(),
        host: host.trim(),
        ...(user.trim() ? { user: user.trim() } : {}),
        ...(port.trim() ? { port: Number(port) } : {}),
        ...(identityFile.trim() ? { identityFile: identityFile.trim() } : {}),
        agents: selectedAgents.length > 0 ? selectedAgents : ['claude', 'codex'],
        autoConnect,
      }))
      if (probe?.ok) {
        await setupValue(window.aaRemote.connect({ id: added.id }))
        toast(t('settings.relay.connected', { name: added.displayName }), { tone: 'ok' })
      } else {
        toast(t('settings.relay.saved', { name: added.displayName }), { tone: 'ok' })
      }
      await onConnected()
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('settings.relay.connectFailed'))
    } finally {
      setConnecting(false)
    }
  }

  const installedProbed = probe?.agents.filter((a) => a.installed) ?? []

  return (
    <Overlay open={open} onClose={() => !connecting && onClose()} title={t('settings.relay.modalTitle')}>
      <div className="stack gap-3">
        <p className="settings-hint">{t('settings.relay.complianceNote')}</p>

        {sshHosts.length > 0 && (
          <div className="stack gap-1">
            <span className="settings-label">{t('settings.relay.pickSshConfig')}</span>
            <div className="row gap-2 wrap">
              {sshHosts.slice(0, 12).map((h) => (
                <Button key={h.alias} size="sm" variant={host === h.alias ? 'primary' : 'ghost'} onClick={() => pickHost(h)}>
                  {h.alias}
                </Button>
              ))}
            </div>
          </div>
        )}

        <div className="row gap-2 wrap">
          <label className="stack gap-1 grow" style={{ minWidth: 160 }}>
            <span className="settings-label">{t('settings.relay.host')}</span>
            <input className="settings-input" value={host} onChange={(e) => setHost(e.target.value)} placeholder="remote-box / 10.0.0.12" />
          </label>
          <label className="stack gap-1 grow" style={{ minWidth: 160 }}>
            <span className="settings-label">{t('settings.relay.displayName')}</span>
            <input className="settings-input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="RemoteBox" />
          </label>
        </div>

        <div className="row gap-2 wrap">
          <label className="stack gap-1 grow" style={{ minWidth: 120 }}>
            <span className="settings-label">{t('live.server.agent.user')}</span>
            <input className="settings-input" value={user} onChange={(e) => setUser(e.target.value)} placeholder={t('settings.relay.optional')} />
          </label>
          <label className="stack gap-1" style={{ width: 96 }}>
            <span className="settings-label">{t('live.server.agent.port')}</span>
            <input className="settings-input" value={port} onChange={(e) => setPort(e.target.value)} placeholder="22" />
          </label>
          <label className="stack gap-1 grow" style={{ minWidth: 160 }}>
            <span className="settings-label">{t('live.server.agent.key')}</span>
            <input className="settings-input" value={identityFile} onChange={(e) => setIdentityFile(e.target.value)} placeholder="~/.ssh/id_ed25519" />
          </label>
        </div>

        <label className="row gap-2" style={{ alignItems: 'center', cursor: 'pointer' }}>
          <input type="checkbox" checked={autoConnect} onChange={(e) => setAutoConnect(e.target.checked)} />
          <span className="settings-hint">{t('settings.relay.autoConnect')}</span>
        </label>

        <div className="row gap-2">
          <Button size="sm" variant="ghost" icon={Search} disabled={probing || !host.trim()} onClick={() => void runProbe()}>
            {probing ? t('settings.relay.probing') : t('settings.relay.probe')}
          </Button>
        </div>

        {probe?.ok && (
          <div className="stack gap-2" style={{ padding: 10, borderRadius: 8, border: '1px solid var(--line, rgba(128,128,128,0.2))' }}>
            <div className="row between gap-2 wrap settings-hint" style={{ fontSize: 12 }}>
              <span>{probe.hostname ?? probe.host} · {probe.osName ?? probe.platform} {probe.arch ?? ''}</span>
              <span>{probe.home} · {probe.latencyMs}ms</span>
            </div>
            {installedProbed.length === 0 ? (
              <p className="settings-hint">{t('settings.relay.noAgents')}</p>
            ) : (
              <div className="stack gap-1">
                <span className="settings-label">{t('settings.relay.detectedAgents', { n: installedProbed.length })}</span>
                {installedProbed.map((a) => (
                  <label key={a.id} className="row gap-2" style={{ alignItems: 'center', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={selectedAgents.includes(a.id)}
                      onChange={(e) => setSelectedAgents((cur) => e.target.checked ? [...cur, a.id] : cur.filter((x) => x !== a.id))}
                    />
                    <span>{a.name}{a.version ? ` · ${a.version}` : ''}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
        )}

        {err && <p className="settings-err" role="alert">{err}</p>}

        <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" disabled={connecting} onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" disabled={connecting || !host.trim()} onClick={() => void saveAndConnect()}>
            {connecting ? t('settings.relay.connecting') : probe?.ok ? t('settings.relay.saveAndConnect') : t('settings.relay.saveOnly')}
          </Button>
        </div>
      </div>
    </Overlay>
  )
}

/** presence + declared tools from `node.hello` (read-only). Tools stay folded so cards remain clean. */
function DeviceLiveDetail({ raw }: { raw: HubDevice | undefined }) {
  const t = useT(), lang = useLang()
  if (!raw) return null
  const p = raw.presence ?? {}
  const state = !raw.online ? 'offline' : p.state === 'intermittent' ? 'intermittent' : p.active === true ? 'active' : 'idle'
  const tools = (Array.isArray(raw.tools) ? raw.tools : []).filter((x): x is { name: string; tier: string; description?: string } => typeof x?.name === 'string' && !!x.name && typeof x?.tier === 'string' && TIERS.has(x.tier))
  const showPresenceRow = raw.online || typeof p.battery === 'number' || !!p.focusApp
  return (
    <>
      {showPresenceRow && (
        <span className="row gap-3 wrap settings-hint">
          <span>{t('settings.dev.presence')}：{t(`settings.dev.presence.${state}`)}</span>
          {typeof p.battery === 'number' && <span>{t('settings.dev.battery', { n: Math.round(p.battery * 100) })}</span>}
          {p.focusApp && <span>{t('settings.dev.focus', { app: p.focusApp })}</span>}
          {raw.online && typeof p.lastActivityAt === 'number' && <span>{t('settings.dev.lastSeen', { when: relTime(new Date(p.lastActivityAt).toISOString(), lang) })}</span>}
        </span>
      )}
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
