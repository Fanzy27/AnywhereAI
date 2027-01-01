/**
 * Reusable SSH Remote Agent / Host form & modal.
 * Relays CLI / ACP agents running on a remote SSH server through THIS desktop machine's SSH stdio link
 * (zero port forwarding, zero remote daemon) and registers the remote server as its own device in AnywhereAI.
 */
import { useEffect, useMemo, useState } from 'react'
import { Check, ChevronDown, Search, Server, Terminal, X } from 'lucide-react'
import { BrandIcon, Button, Overlay, Pill, brandOfAgent, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { CliCompatNoticeText, CliDiagnosticsToggle } from '../live/CliCompatBadges'
import { formatCliCompatTooltip } from '../live/cliCompatUi'
import {
  setupValue,
  type RemoteHostProbeResult,
  type SshHostEntry,
  type SshRelayStatus,
} from '../../lib/setup'

export function sameRelayHost(
  relay: Pick<SshRelayStatus, 'host' | 'user' | 'port' | 'lastProbe'>,
  cand: { host: string; user?: string; port?: number; hostname?: string; home?: string },
): boolean {
  const ru = relay.user?.trim()
  const cu = cand.user?.trim()
  if (ru && cu && ru !== cu) return false
  const rHost = relay.lastProbe?.hostname?.trim().toLowerCase()
  const cHost = cand.hostname?.trim().toLowerCase()
  const rHome = relay.lastProbe?.home?.trim()
  const cHome = cand.home?.trim()
  if (rHost && cHost && rHost === cHost && (!rHome || !cHome || rHome === cHome)) return true
  if (relay.host.trim().toLowerCase() !== cand.host.trim().toLowerCase()) return false
  if ((relay.port ?? 22) !== (cand.port ?? 22)) return false
  return true
}

export function probeResultFromRelay(relay: SshRelayStatus | null | undefined): RemoteHostProbeResult | null {
  const lp = relay?.lastProbe
  if (!relay || !lp || !Array.isArray(lp.agents) || lp.agents.length === 0) return null
  return {
    ok: true,
    host: relay.host,
    ...(lp.hostname ? { hostname: lp.hostname } : {}),
    platform: lp.platform,
    ...(lp.osName ? { osName: lp.osName } : {}),
    ...(lp.arch ? { arch: lp.arch } : {}),
    ...(lp.home ? { home: lp.home, defaultCwd: lp.home } : {}),
    agents: lp.agents,
    latencyMs: 0,
  }
}

/**
 * Determine initial checked remote agents after probing:
 *  - For an existing relay, preserve ONLY currently enabled agents that are installed (never auto-check extra CLIs).
 *  - For a brand-new host, pre-select all installed agents so first-time setup takes one click.
 */
export function resolveProbedAgentSelection(
  installedIds: readonly string[],
  existingRelay?: Pick<SshRelayStatus, 'agents'> | null,
): string[] {
  const installedSet = new Set(installedIds)
  if (existingRelay) {
    return existingRelay.agents.filter((id) => installedSet.has(id))
  }
  return [...installedSet]
}

function sshHostSubtitle(h: SshHostEntry): string {
  const target = h.hostName && h.hostName !== h.alias ? h.hostName : ''
  const userPrefix = h.user ? `${h.user}@` : ''
  const portSuffix = h.port && h.port !== 22 ? `:${String(h.port)}` : ''
  if (target) return `${userPrefix}${target}${portSuffix}`
  if (h.user || portSuffix) return `${userPrefix}${h.alias}${portSuffix}`
  return h.source && h.source !== 'config' ? h.source : ''
}

export interface SshRelayConnectedInfo {
  relayId: string
  deviceId?: string
  newlyAddedAgents: string[]
}

export function SshRelayForm({
  active,
  initialRelay,
  onConnected,
  onCancel,
  onOpenDevices,
  cancelLabel,
}: {
  /** Whether the form is currently visible (triggers ~/.ssh/config scan & state reset). */
  active: boolean
  /** When supplied, opens in edit mode for an existing relay so its agents/settings can be updated directly. */
  initialRelay?: SshRelayStatus | null
  onConnected: (info?: SshRelayConnectedInfo) => void | Promise<void>
  onCancel?: () => void
  onOpenDevices?: () => void
  cancelLabel?: string
}) {
  const t = useT()
  const { toast } = useStore()
  const [sshHosts, setSshHosts] = useState<SshHostEntry[]>([])
  const [existingRelays, setExistingRelays] = useState<SshRelayStatus[]>([])
  const [hostsOpen, setHostsOpen] = useState(false)
  const [hostQuery, setHostQuery] = useState('')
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
    if (!active) return
    setErr('')
    setHostQuery('')
    if (initialRelay) {
      setHost(initialRelay.host)
      setDisplayName(initialRelay.displayName)
      setUser(initialRelay.user ?? '')
      setPort(initialRelay.port ? String(initialRelay.port) : '')
      setIdentityFile(initialRelay.identityFile ?? '')
      setAutoConnect(initialRelay.autoConnect)
      setProbe(probeResultFromRelay(initialRelay))
      setSelectedAgents([...initialRelay.agents])
      setHostsOpen(false)
    } else {
      setHost('')
      setDisplayName('')
      setUser('')
      setPort('')
      setIdentityFile('')
      setAutoConnect(true)
      setProbe(null)
      setSelectedAgents([])
    }
    if (window.aaRemote?.list) {
      void setupValue(window.aaRemote.list())
        .then((list) => setExistingRelays(list))
        .catch(() => setExistingRelays([]))
    }
    if (!initialRelay && window.aaSetup?.scanSshHosts) {
      void setupValue(window.aaSetup.scanSshHosts())
        .then((list) => {
          setSshHosts(list)
          setHostsOpen(list.length > 0 && list.length <= 4)
        })
        .catch(() => {
          setSshHosts([])
          setHostsOpen(false)
        })
    }
  }, [active, initialRelay])

  const parsedPort = port.trim() ? Number(port.trim()) : undefined
  const matchedRelay = useMemo(() => {
    if (initialRelay) {
      return existingRelays.find((r) => r.id === initialRelay.id) ?? initialRelay
    }
    if (!host.trim()) return undefined
    return existingRelays.find((r) =>
      sameRelayHost(r, {
        host: host.trim(),
        ...(user.trim() ? { user: user.trim() } : {}),
        ...(parsedPort && Number.isFinite(parsedPort) ? { port: parsedPort } : {}),
        ...(probe?.ok && probe.hostname ? { hostname: probe.hostname } : {}),
        ...(probe?.ok && probe.home ? { home: probe.home } : {}),
      }),
    )
  }, [initialRelay, existingRelays, host, user, parsedPort, probe])

  const filteredHosts = useMemo(() => {
    const q = hostQuery.trim().toLowerCase()
    if (!q) return sshHosts
    return sshHosts.filter((h) =>
      h.alias.toLowerCase().includes(q)
      || (h.hostName?.toLowerCase().includes(q) ?? false)
      || (h.user?.toLowerCase().includes(q) ?? false)
      || (h.source?.toLowerCase().includes(q) ?? false),
    )
  }, [sshHosts, hostQuery])

  const selectedSshEntry = useMemo(
    () => sshHosts.find((h) => h.alias === host),
    [sshHosts, host],
  )

  const pickHost = (entry: SshHostEntry) => {
    const existing = existingRelays.find((r) =>
      sameRelayHost(r, {
        host: entry.alias,
        ...(entry.user ? { user: entry.user } : {}),
        ...(entry.port ? { port: entry.port } : {}),
      }),
    )
    if (existing) {
      setHost(existing.host)
      setDisplayName(existing.displayName)
      setUser(existing.user ?? entry.user ?? '')
      setPort(existing.port ? String(existing.port) : (entry.port ? String(entry.port) : ''))
      setIdentityFile(existing.identityFile ?? entry.identityFile ?? '')
      setAutoConnect(existing.autoConnect)
      setProbe(probeResultFromRelay(existing))
      setSelectedAgents([...existing.agents])
    } else {
      setHost(entry.alias)
      setDisplayName(entry.alias)
      setUser(entry.user ?? '')
      setPort(entry.port ? String(entry.port) : '')
      setIdentityFile(entry.identityFile ?? '')
      setAutoConnect(true)
      setProbe(null)
      setSelectedAgents([])
    }
    setErr('')
    if (sshHosts.length > 4) setHostsOpen(false)
  }

  const runProbe = async () => {
    if (!window.aaRemote || !host.trim() || probing) return
    setProbing(true)
    setErr('')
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
        const matchedAfter = initialRelay
          ? (existingRelays.find((r) => r.id === initialRelay.id) ?? initialRelay)
          : existingRelays.find((r) =>
              sameRelayHost(r, {
                host: host.trim(),
                ...(user.trim() ? { user: user.trim() } : {}),
                ...(parsedPort && Number.isFinite(parsedPort) ? { port: parsedPort } : {}),
                ...(res.hostname ? { hostname: res.hostname } : {}),
                ...(res.home ? { home: res.home } : {}),
              }),
            )
        const installedIds = res.agents.filter((a) => a.installed).map((a) => a.id)
        setSelectedAgents(resolveProbedAgentSelection(installedIds, matchedAfter))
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
      const lastProbe = probe?.ok && probe.latencyMs > 0
        ? {
            at: Date.now(),
            ...(probe.hostname ? { hostname: probe.hostname } : {}),
            platform: probe.platform,
            ...(probe.osName ? { osName: probe.osName } : {}),
            ...(probe.arch ? { arch: probe.arch } : {}),
            ...(probe.home ? { home: probe.home } : {}),
            agents: probe.agents,
          }
        : undefined
      const hasAgentSelection = Boolean(probe?.ok || initialRelay)
      const prevAgents = new Set(matchedRelay?.agents ?? [])
      const effectiveAgents = hasAgentSelection
        ? [...new Set(selectedAgents)]
        : matchedRelay
          ? [...matchedRelay.agents]
          : ['claude', 'codex']

      let savedRelay: SshRelayStatus
      if (initialRelay) {
        savedRelay = await setupValue(window.aaRemote.update({
          id: initialRelay.id,
          patch: {
            displayName: displayName.trim() || initialRelay.host,
            user: user.trim(),
            port: parsedPort && Number.isFinite(parsedPort) ? parsedPort : null,
            identityFile: identityFile.trim(),
            agents: effectiveAgents,
            autoConnect,
            ...(lastProbe ? { lastProbe } : {}),
          },
        }))
      } else {
        savedRelay = await setupValue(window.aaRemote.add({
          displayName: displayName.trim() || host.trim(),
          host: host.trim(),
          ...(user.trim() ? { user: user.trim() } : {}),
          ...(parsedPort && Number.isFinite(parsedPort) ? { port: parsedPort } : {}),
          ...(identityFile.trim() ? { identityFile: identityFile.trim() } : {}),
          agents: effectiveAgents,
          replaceAgents: hasAgentSelection,
          autoConnect,
          ...(lastProbe ? { lastProbe } : {}),
        }))
      }

      let connectedDeviceId = savedRelay.deviceId
      const shouldConnect = Boolean(probe?.ok || matchedRelay || initialRelay)
      if (shouldConnect) {
        const connRes = await setupValue(window.aaRemote.connect({ id: savedRelay.id }))
        if (connRes && typeof connRes === 'object' && typeof connRes.deviceId === 'string') {
          connectedDeviceId = connRes.deviceId
        }
        toast(t('settings.relay.connected', { name: savedRelay.displayName }), { tone: 'ok' })
      } else {
        toast(t('settings.relay.saved', { name: savedRelay.displayName }), { tone: 'ok' })
      }
      const newlyAddedAgents = shouldConnect && connectedDeviceId
        ? effectiveAgents.filter((id) => !prevAgents.has(id))
        : []
      await onConnected({ relayId: savedRelay.id, ...(connectedDeviceId ? { deviceId: connectedDeviceId } : {}), newlyAddedAgents })
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('settings.relay.connectFailed'))
      if (window.aaRemote?.list) {
        void setupValue(window.aaRemote.list()).then(setExistingRelays).catch(() => undefined)
      }
    } finally {
      setConnecting(false)
    }
  }

  const installedProbed = probe?.agents.filter((a) => a.installed) ?? []

  return (
    <div className="stack gap-4">
      {!initialRelay && (
        <div className="relay-explain-box">
          <span className="relay-explain-icon" aria-hidden>
            <Server size={16} strokeWidth={1.8} />
          </span>
          <div className="stack gap-1 grow">
            <strong className="relay-explain-title">{t('chat.bot.remoteAgent.explainTitle')}</strong>
            <p className="relay-explain-body">{t('chat.bot.remoteAgent.explainBody')}</p>
          </div>
        </div>
      )}

      {!window.aaRemote ? (
        <div className="stack gap-3">
          <p className="settings-hint">{t('chat.bot.remoteAgent.unavailable')}</p>
          <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
            {onOpenDevices && (
              <Button variant="secondary" onClick={onOpenDevices}>
                {t('chat.bot.remoteAgent.manageDevices')}
              </Button>
            )}
            {onCancel && (
              <Button variant="ghost" onClick={onCancel}>
                {cancelLabel ?? t('common.close')}
              </Button>
            )}
          </div>
        </div>
      ) : (
        <>
          {!initialRelay && sshHosts.length > 0 && (
            <div className="relay-ssh-box">
              <button
                type="button"
                className="relay-ssh-head"
                aria-expanded={hostsOpen}
                onClick={() => setHostsOpen((v) => !v)}
              >
                <span className="relay-ssh-head-left">
                  <span className="relay-ssh-head-title">{t('settings.relay.pickSshConfig')}</span>
                  <span className="relay-ssh-count">{sshHosts.length}</span>
                </span>
                <span className="relay-ssh-head-right">
                  {selectedSshEntry ? (
                    <span className="relay-ssh-picked">{selectedSshEntry.alias}</span>
                  ) : (
                    <span className="relay-ssh-hint">
                      {hostsOpen ? t('settings.relay.collapseHosts') : t('settings.relay.expandHosts')}
                    </span>
                  )}
                  <ChevronDown size={15} aria-hidden className={cx('relay-ssh-chev', hostsOpen && 'is-open')} />
                </span>
              </button>

              {hostsOpen && (
                <div className="relay-ssh-panel">
                  {sshHosts.length > 5 && (
                    <div className="relay-ssh-search">
                      <Search size={14} className="relay-ssh-search-ic" aria-hidden />
                      <input
                        type="text"
                        className="relay-ssh-search-input"
                        value={hostQuery}
                        onChange={(e) => setHostQuery(e.target.value)}
                        placeholder={t('settings.relay.searchHosts')}
                        aria-label={t('settings.relay.searchHosts')}
                      />
                      {hostQuery.trim() && (
                        <>
                          <span className="relay-ssh-match-count">
                            {filteredHosts.length}/{sshHosts.length}
                          </span>
                          <button
                            type="button"
                            className="relay-ssh-search-clear"
                            aria-label={t('common.clear')}
                            onClick={() => setHostQuery('')}
                          >
                            <X size={13} aria-hidden />
                          </button>
                        </>
                      )}
                    </div>
                  )}

                  {filteredHosts.length === 0 ? (
                    <p className="relay-ssh-empty">{t('settings.relay.noMatchingHosts')}</p>
                  ) : (
                    <div className="relay-ssh-grid" role="listbox" aria-label={t('settings.relay.pickSshConfig')}>
                      {filteredHosts.map((h) => {
                        const activeItem = host === h.alias
                        const sub = sshHostSubtitle(h)
                        const alreadyAdded = existingRelays.some((r) =>
                          sameRelayHost(r, { host: h.alias, ...(h.user ? { user: h.user } : {}), ...(h.port ? { port: h.port } : {}) }),
                        )
                        return (
                          <button
                            key={h.alias}
                            type="button"
                            role="option"
                            aria-selected={activeItem}
                            className={cx('relay-ssh-item', activeItem && 'is-selected')}
                            onClick={() => pickHost(h)}
                          >
                            <span className="relay-ssh-item-copy">
                              <span className="relay-ssh-item-alias">
                                {h.alias}
                                {alreadyAdded && <span className="muted" style={{ marginLeft: 6, fontSize: 11 }}>({t('settings.relay.hostAlreadyAdded')})</span>}
                              </span>
                              {sub && <span className="relay-ssh-item-sub">{sub}</span>}
                            </span>
                            {activeItem && <Check size={14} strokeWidth={2} className="relay-ssh-item-check" aria-hidden />}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="modal-grid-2">
            <label className="stack">
              <span className="field-label">{t('settings.relay.host')}</span>
              <input className="input" value={host} disabled={Boolean(initialRelay)} onChange={(e) => setHost(e.target.value)} placeholder="my-server / 10.0.0.12" />
            </label>
            <label className="stack">
              <span className="field-label">{t('settings.relay.displayName')}</span>
              <input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="MyServer" />
            </label>
          </div>

          <div className="row gap-3 wrap">
            <label className="stack grow" style={{ minWidth: 120 }}>
              <span className="field-label">{t('live.server.agent.user')}</span>
              <input className="input" value={user} onChange={(e) => setUser(e.target.value)} placeholder={t('settings.relay.optional')} />
            </label>
            <label className="stack" style={{ width: 96 }}>
              <span className="field-label">{t('live.server.agent.port')}</span>
              <input className="input" value={port} onChange={(e) => setPort(e.target.value)} placeholder="22" />
            </label>
            <label className="stack grow" style={{ minWidth: 160 }}>
              <span className="field-label">{t('live.server.agent.key')}</span>
              <input className="input" value={identityFile} onChange={(e) => setIdentityFile(e.target.value)} placeholder="~/.ssh/id_ed25519" />
            </label>
          </div>

          <div className="row between gap-3 wrap">
            <label className="row gap-2" style={{ alignItems: 'center', cursor: 'pointer' }}>
              <input type="checkbox" checked={autoConnect} onChange={(e) => setAutoConnect(e.target.checked)} />
              <span className="settings-hint">{t('settings.relay.autoConnect')}</span>
            </label>
            <Button size="sm" variant="secondary" icon={Search} disabled={probing || !host.trim()} onClick={() => void runProbe()}>
              {probing ? t('settings.relay.probing') : probe?.ok ? t('settings.relay.reprobe') : t('settings.relay.probe')}
            </Button>
          </div>

          {matchedRelay && (
            <p className="settings-hint" role="status">
              {t('settings.relay.existingHostBanner', {
                name: matchedRelay.displayName,
                agents: matchedRelay.agents.join(', ') || '—',
              })}
            </p>
          )}

          {probe?.ok && (
            <div className="relay-probe-box">
              <div className="row between gap-2 wrap settings-hint">
                <span>{probe.hostname ?? probe.host} · {probe.osName ?? probe.platform} {probe.arch ?? ''}</span>
                <span>{probe.home}{probe.latencyMs > 0 ? ` · ${probe.latencyMs}ms` : ''}</span>
              </div>
              {installedProbed.length === 0 ? (
                <p className="settings-hint">{t('settings.relay.noAgents')}</p>
              ) : (
                <div className="stack gap-1">
                  <span className="field-label">
                    {t(matchedRelay ? 'settings.relay.detectedAgentsEdit' : 'settings.relay.detectedAgents', { n: installedProbed.length })}
                  </span>
                  {installedProbed.map((a) => {
                    const alreadyConnected = Boolean(matchedRelay?.agents.includes(a.id))
                    const checked = selectedAgents.includes(a.id)
                    const brand = brandOfAgent({ id: a.id, name: a.name, kind: 'cli' })
                    return (
                      <label key={a.id} className="relay-probe-agent">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={connecting}
                          onChange={(e) => setSelectedAgents((cur) => e.target.checked ? [...new Set([...cur, a.id])] : cur.filter((x) => x !== a.id))}
                        />
                        <span className="row" style={{ width: 16, height: 16, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }} aria-hidden>
                          {brand ? <BrandIcon brand={brand} size={15} /> : <Terminal size={14} />}
                        </span>
                        <span className="stack grow" style={{ minWidth: 0 }}>
                          <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                            <span>
                              {a.name}{a.version ? ` · ${a.version}` : ''}
                              {alreadyConnected && checked ? <span className="muted"> · {t('settings.relay.agentAlreadyConnected')}</span> : null}
                              {alreadyConnected && !checked ? <span className="muted"> · {t('settings.relay.agentWillDisconnect')}</span> : null}
                              {!alreadyConnected && matchedRelay && checked ? <span className="muted"> · {t('settings.relay.agentWillConnect')}</span> : null}
                            </span>
                            {a.compatStatus === 'too_old' && (
                              <span title={formatCliCompatTooltip(a.compatStatus, a.compatWarning, a.upgradeHint)}>
                                <Pill tone="danger">{t('live.cliCompat.tooOld')}</Pill>
                              </span>
                            )}
                            {a.compatStatus === 'outdated' && (
                              <span title={formatCliCompatTooltip(a.compatStatus, a.compatWarning, a.upgradeHint)}>
                                <Pill tone="warn">{t('live.cliCompat.outdated')}</Pill>
                              </span>
                            )}
                            {a.diagnostics && a.diagnostics.length > 0 && (
                              <CliDiagnosticsToggle
                                diagnostics={a.diagnostics}
                                label={t('live.cliCompat.diagnosticsCount', { n: a.diagnostics.length })}
                              />
                            )}
                          </span>
                          <CliCompatNoticeText
                            compatStatus={a.compatStatus}
                            compatWarning={a.compatWarning}
                            upgradeHint={a.upgradeHint}
                            minVersionText={a.minimumVersion ? t('live.cliCompat.minVersion', { version: a.minimumVersion }) : undefined}
                            className="settings-hint"
                            style={{ fontSize: 12 }}
                          />
                        </span>
                      </label>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {err && <p className="settings-err" role="alert">{err}</p>}

          <div className="row gap-2 wrap" style={{ justifyContent: 'flex-end' }}>
            {onOpenDevices && (
              <Button variant="ghost" style={{ marginRight: 'auto' }} disabled={connecting} onClick={onOpenDevices}>
                {t('chat.bot.remoteAgent.manageDevices')}
              </Button>
            )}
            {onCancel && (
              <Button variant="ghost" disabled={connecting} onClick={onCancel}>
                {cancelLabel ?? t('common.cancel')}
              </Button>
            )}
            <Button variant="primary" disabled={connecting || !host.trim()} onClick={() => void saveAndConnect()}>
              {connecting
                ? t('settings.relay.connecting')
                : matchedRelay
                  ? t('settings.relay.updateAndConnect')
                  : probe?.ok
                    ? t('settings.relay.saveAndConnect')
                    : t('settings.relay.saveOnly')}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

export function SshRelayModal({
  open,
  initialRelay,
  onClose,
  onConnected,
}: {
  open: boolean
  initialRelay?: SshRelayStatus | null
  onClose: () => void
  onConnected: (info?: SshRelayConnectedInfo) => void | Promise<void>
}) {
  const t = useT()
  return (
    <Overlay open={open} onClose={onClose} title={t(initialRelay ? 'settings.relay.editModalTitle' : 'settings.relay.modalTitle')} wide>
      <SshRelayForm
        active={open}
        initialRelay={initialRelay}
        onCancel={onClose}
        onConnected={async (info) => {
          await onConnected(info)
          onClose()
        }}
      />
    </Overlay>
  )
}
