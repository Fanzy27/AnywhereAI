/**
 * Settings > Devices in live mode:
 *  - Real computers, mobile devices, and SSH-relayed remote hosts (with SSH Relay badge)
 *  - Desktop-hosted Remote SSH Relay management (reads ~/.ssh/config, probes remote OS + installed agents,
 *    connects via pure `ssh -T` stdio with ZERO port forwarding and ZERO remote daemon installation)
 *  - One-time pairing codes (with QR), folded web/API tokens, and device revoke
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, KeyRound, Loader2, MoreHorizontal, ShieldOff, Server, Plug, Unplug, Trash2, RefreshCw, SlidersHorizontal } from 'lucide-react'
import { Check, ChevronDown, Copy, Laptop, Pencil, Plus, Smartphone, X } from '../../ui/icons'
import type { PageProps } from '../../App'
import { copyText } from '../../lib/clipboard'
import { Button, Card, ConfirmDialog, ContextMenu, DeviceTile, Dot, EmptyState, Overlay, Pill, QrCode, Segmented, cx } from '../../ui'
import type { ContextMenuAnchor, ContextMenuEntry } from '../../ui'
import { createImeGuard, isImeEvent } from '../../ui/ime'
import { useT, useLang } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { relTime } from '../../lib/format'
import { hubClient, useHub } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { isLoopbackUrl, isPlainHttpUrl } from '../../lib/api/join'
import type { HubDevice } from '../../lib/api/mappers'
import {
  setupValue,
  type SshRelayStatus,
} from '../../lib/setup'
import { useLiveDevices } from '../../features/live/useLive'
import { SshRelayModal } from '../../features/chat/SshRelayForm'
import { errText } from '../../features/live/errors'
import { useAppUpdate } from '../../features/update/useAppUpdate'
import { compareSemver, isNewerVersion, parseSemver } from '../../features/update/updateModel'
import type { Device } from '../../data/types'

type Role = 'device' | 'client'
type PairScope = 'full' | 'write' | 'read'
const TIERS = new Set(['read', 'act', 'control', 'never'])

const INTERNAL_DEVICE_IDS = new Set(['dev_monitor_internal', 'dev_project_bot_internal'])
const INTERNAL_DEVICE_NAMES = new Set(['Monitor Bot Internal', 'Project Bot Internal'])

export function classifyDevice(d: Device, raw: HubDevice | undefined): 'internal' | 'computer' | 'mobile' | 'token' {
  if (INTERNAL_DEVICE_IDS.has(d.id) || INTERNAL_DEVICE_NAMES.has(d.name)) return 'internal'
  const hasAgents = Array.isArray(raw?.agents) && raw.agents.length > 0
  const hasTools = Array.isArray(raw?.tools) && raw.tools.length > 0
  const isNode = raw?.role === 'device' || raw?.online === true || hasAgents || hasTools
  if (isNode) return 'computer'
  if (raw?.clientKind === 'mobile' || d.platform === 'ios' || d.platform === 'android') return 'mobile'
  return 'token'
}

/** Partition SSH relays so those already represented as a live/paired device card are never rendered twice (SET-05). */
export function partitionRelaysForDevices(
  relays: readonly SshRelayStatus[],
  realDeviceIds: ReadonlySet<string>,
): {
  matchedByDeviceId: Map<string, SshRelayStatus>
  unmatchedRelays: SshRelayStatus[]
} {
  const matchedByDeviceId = new Map<string, SshRelayStatus>()
  const unmatchedRelays: SshRelayStatus[] = []
  for (const r of relays) {
    if (r.deviceId && realDeviceIds.has(r.deviceId)) {
      matchedByDeviceId.set(r.deviceId, r)
    } else {
      unmatchedRelays.push(r)
    }
  }
  return { matchedByDeviceId, unmatchedRelays }
}

const ZERO_PLACEHOLDER_VERSION_RE = /^0+(?:\.0+)*(?:[-+].*)?$/
const isZeroSemver = (p: { major: number; minor: number; patch: number }) =>
  p.major === 0 && p.minor === 0 && p.patch === 0

/** Normalize a raw client/device version string (strips leading `v`, drops blank & zero placeholder versions). */
export function normalizeDeviceVersion(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^v(?=\d)/i, '')
  if (!trimmed || ZERO_PLACEHOLDER_VERSION_RE.test(trimmed)) return null
  return trimmed
}

/** Resolve the displayed version of a device from Hub payload (`appVersion` -> `meta.appVersion` -> fallback). */
export function resolveDeviceVersion(raw: HubDevice | undefined, fallbackVersion?: string | null): string | null {
  return (
    normalizeDeviceVersion(raw?.appVersion)
    ?? normalizeDeviceVersion(raw?.meta?.appVersion)
    ?? normalizeDeviceVersion(fallbackVersion)
  )
}

/**
 * Resolve the recommended target version for multi-device version checks:
 * `maxSemver(latestReleaseVersion, runningHubServerVersion)`.
 * Ensures air-gapped/intranet self-hosted hubs still flag devices lagging behind the upgraded Hub server.
 */
export function resolveRecommendedDeviceVersion(
  latestVersion: string | null | undefined,
  serverVersion: string | null | undefined,
): string | null {
  const parseNonZero = (v: string | null | undefined) => {
    const p = parseSemver(v)
    if (!p || isZeroSemver(p)) return null
    return p
  }
  const latest = parseNonZero(latestVersion)
  const server = parseNonZero(serverVersion)
  if (latest && server) {
    return compareSemver(latest.raw, server.raw) >= 0 ? latest.raw : server.raw
  }
  return latest?.raw ?? server?.raw ?? null
}

export function isDeviceVersionOutdated(
  deviceVersion: string | null | undefined,
  recommendedVersion: string | null | undefined,
): boolean {
  const dev = parseSemver(deviceVersion)
  const rec = parseSemver(recommendedVersion)
  if (!dev || !rec || isZeroSemver(dev) || isZeroSemver(rec)) return false
  return isNewerVersion(rec.raw, dev.raw)
}

export function DevicesLive({ go }: { go?: PageProps['go'] } = {}) {
  const t = useT(), lang = useLang()
  const { toast } = useStore()
  const hub = useHub()
  const { state: updateState } = useAppUpdate()
  const devs = useLiveDevices()
  const [serverVersion, setServerVersion] = useState<string | null>(null)
  const [pairOpen, setPairOpen] = useState(false)
  const [pairRole, setPairRole] = useState<Role>('device')
  const [relayModalOpen, setRelayModalOpen] = useState(false)
  const [editingRelay, setEditingRelay] = useState<SshRelayStatus | null>(null)
  const [revoke, setRevoke] = useState<Device | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [removeRelayTarget, setRemoveRelayTarget] = useState<SshRelayStatus | null>(null)
  const [localDeviceId, setLocalDeviceId] = useState<string | undefined>(undefined)
  const [tokensOpen, setTokensOpen] = useState(false)
  const [relays, setRelays] = useState<SshRelayStatus[]>([])
  const [relayBusyId, setRelayBusyId] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameBusy, setRenameBusy] = useState(false)
  const renameImeRef = useRef(createImeGuard())
  const [expandedDevId, setExpandedDevId] = useState<string | null>(null)
  const [devMenu, setDevMenu] = useState<{ title: string; anchor: ContextMenuAnchor; items: ContextMenuEntry[] } | null>(null)

  const refreshRelays = useCallback(async () => {
    if (!window.aaRemote) return
    try {
      setRelays(await setupValue(window.aaRemote.list()))
    } catch { /* ignore */ }
  }, [])

  useEffect(() => {
    void refreshRelays()
  }, [refreshRelays])

  const devicesSig = useMemo(
    () => devs.raw.map((d) => `${d.id}:${d.revoked ? 'r' : 'a'}:${d.online ? '1' : '0'}`).join(','),
    [devs.raw],
  )
  useEffect(() => {
    void refreshRelays()
  }, [devicesSig, refreshRelays])

  useEffect(() => {
    if (!window.aaSetup) return
    let alive = true
    void window.aaSetup.status().then((r) => { if (alive && r.ok && r.value.deviceId) setLocalDeviceId(r.value.deviceId) }).catch(() => undefined)
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (!hub) {
      setServerVersion(null)
      return
    }
    let alive = true
    void hubClient.get<{ version?: string }>('/api/v1/server/version', { retries: 0 })
      .then((res) => {
        if (!alive) return
        const ver = normalizeDeviceVersion(res?.version)
        setServerVersion(ver && parseSemver(ver) ? ver : null)
      })
      .catch(() => { if (alive) setServerVersion(null) })
    return () => { alive = false }
  }, [hub?.url, hub?.token])

  const recommendedVersion = useMemo(
    () => resolveRecommendedDeviceVersion(updateState.latestVersion, serverVersion),
    [updateState.latestVersion, serverVersion],
  )

  const rawById = new Map(devs.raw.map((r) => [r.id, r]))
  const agentsOf = (id: string) => (rawById.get(id)?.agents ?? []) as { id?: string; name?: string; engine?: { runtime?: string } }[]

  const classified = devs.data.map((d) => ({ device: d, raw: rawById.get(d.id), kind: classifyDevice(d, rawById.get(d.id)) }))
  const realDevices = classified.filter((x) => x.kind === 'computer' || x.kind === 'mobile')
  const otherTokens = classified.filter((x) => x.kind === 'token')
  const realDeviceIdSet = useMemo(() => new Set(realDevices.map((x) => x.device.id)), [realDevices])
  const { matchedByDeviceId: relayByDeviceId, unmatchedRelays } = useMemo(
    () => partitionRelaysForDevices(relays, realDeviceIdSet),
    [relays, realDeviceIdSet],
  )

  const startRename = (d: Device) => {
    setRenamingId(d.id)
    setRenameDraft(d.name)
  }

  const commitRename = async (d: Device) => {
    const trimmed = renameDraft.trim()
    if (!trimmed || trimmed === d.name) {
      setRenamingId(null)
      return
    }
    if (renameBusy) return
    setRenameBusy(true)
    try {
      await hubClient.patch(`/api/v1/devices/${encodeURIComponent(d.id)}`, { name: trimmed })
      setRenamingId(null)
      toast(t('settings.dev.renamed', { name: trimmed }), { tone: 'ok' })
      await devs.refresh().catch(() => undefined)
    } catch (e) {
      const msg = isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK')
      toast(t('settings.dev.renameFailed', { error: msg }), { tone: 'danger' })
    } finally {
      setRenameBusy(false)
    }
  }

  const doRevoke = async (d: Device) => {
    if (revokingId) return
    setRevokingId(d.id)
    try {
      await hubClient.post(`/api/v1/devices/${encodeURIComponent(d.id)}/revoke`, {})
      if (window.aaRemote) {
        if (window.aaRemote.removeByDeviceId) {
          await window.aaRemote.removeByDeviceId({ deviceId: d.id }).catch(() => undefined)
        } else {
          for (const r of relays.filter((x) => x.deviceId === d.id)) {
            await window.aaRemote.remove({ id: r.id }).catch(() => undefined)
          }
        }
      }
      toast(t('settings.dev.revoked', { name: d.name }))
      // Post-revoke refresh is best-effort: revoking the current device also invalidates its own clientToken.
      await Promise.all([devs.refresh().catch(() => undefined), refreshRelays().catch(() => undefined)])
    } catch (e) {
      toast(
        isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setRevokingId(null)
    }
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

  const connectRemoteRelayHere = async (
    d: Device,
    sshHost: string,
    sshUser: string | undefined,
    agentIds: string[],
  ) => {
    if (!window.aaRemote || relayBusyId) return
    setRelayBusyId(d.id)
    try {
      const added = await setupValue(
        window.aaRemote.add({
          displayName: d.name || sshHost,
          host: sshHost,
          ...(sshUser ? { user: sshUser } : {}),
          agents: agentIds.length > 0 ? agentIds : ['claude', 'codex'],
          autoConnect: true,
        }),
      )
      await setupValue(window.aaRemote.connect({ id: added.id }))
      toast(t('settings.relay.connected', { name: d.name || sshHost }), { tone: 'ok' })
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
            <Button icon={Server} onClick={() => { setEditingRelay(null); setRelayModalOpen(true) }}>{t('settings.relay.add')}</Button>
          )}
          <Button icon={Smartphone} onClick={() => { setPairRole('client'); setPairOpen(true) }}>{t('settings.dev.pair.phone')}</Button>
        </div>
      </div>
      {devs.error && <p className="settings-err" role="alert">{errText(t, devs.error.code, devs.error.details, devs.error.message)}</p>}
      {devs.loading ? <Card><p className="muted">{t('common.loading')}</p></Card>
        : devs.error && realDevices.length === 0 ? null
        : realDevices.length === 0 ? <Card><EmptyState icon={Smartphone} title={t('settings.dev.empty.title')} body={t('settings.dev.empty.body')} action={<Button variant="primary" onClick={() => { setPairRole('device'); setPairOpen(true) }}>{t('settings.dev.pair')}</Button>} /></Card>
        : realDevices.map(({ device: d, raw, kind }) => {
          const isThisDevice = !!localDeviceId && d.id === localDeviceId
          const deviceVersion = resolveDeviceVersion(raw, isThisDevice ? updateState.currentVersion : null)
          const deviceOutdated = isDeviceVersionOutdated(deviceVersion, recommendedVersion)
          const matchedRelay = relayByDeviceId.get(d.id)
          const isSshRelay = Boolean(matchedRelay || raw?.meta?.transport === 'ssh-relay')
          const sshHost = matchedRelay?.host ?? (typeof raw?.meta?.sshHost === 'string' ? raw.meta.sshHost : undefined)
          const sshUser = matchedRelay?.user ?? (typeof raw?.meta?.sshUser === 'string' ? raw.meta.sshUser : undefined)
          const remoteHome = matchedRelay?.lastProbe?.home ?? (typeof raw?.meta?.remoteHome === 'string' ? raw.meta.remoteHome : undefined)
          const sshLabel = sshHost ? (sshUser ? `${sshUser}@${sshHost}` : sshHost) : undefined
          const agentEntries = agentsOf(d.id)
            .map((a) => ({ id: a.id ?? '', label: a.name ?? a.engine?.runtime ?? a.id ?? '' }))
            .filter((x) => Boolean(x.label))
          const lastActivity = raw?.lastUsedAt ?? raw?.createdAt
          const isRenaming = renamingId === d.id
          const isExpanded = expandedDevId === d.id
          const relayOnline = Boolean(matchedRelay && (matchedRelay.state === 'online' || matchedRelay.state === 'connecting'))
          const diagCmd = isSshRelay && sshLabel
            ? `ssh -T ${sshLabel} "which claude codex || true"`
            : 'anywhereai node status'
          const openDeviceMenu = (anchor: ContextMenuAnchor) => {
            const items: ContextMenuEntry[] = [
              {
                id: 'rename',
                label: t('settings.dev.rename'),
                icon: <Pencil size={14} aria-hidden />,
                onSelect: () => startRename(d),
              },
            ]
            if (window.aaRemote && matchedRelay) {
              items.push({
                id: 'manage-agents',
                label: t('settings.relay.manageAgents'),
                icon: <SlidersHorizontal size={14} aria-hidden />,
                onSelect: () => { setEditingRelay(matchedRelay); setRelayModalOpen(true) },
              })
              items.push({
                id: 'toggle-relay',
                label: relayOnline ? t('settings.relay.disconnect') : t('settings.relay.reconnect'),
                icon: relayOnline ? <Unplug size={14} aria-hidden /> : <Plug size={14} aria-hidden />,
                disabled: relayBusyId === matchedRelay.id,
                onSelect: () => void toggleRelay(matchedRelay),
              })
              items.push({
                id: 'remove-relay',
                label: t('common.delete'),
                icon: <Trash2 size={14} aria-hidden />,
                disabled: relayBusyId === matchedRelay.id,
                onSelect: () => setRemoveRelayTarget(matchedRelay),
              })
            }
            items.push({
              id: 'revoke',
              label: t('settings.dev.revoke'),
              icon: <ShieldOff size={14} aria-hidden />,
              danger: true,
              disabled: revokingId === d.id,
              onSelect: () => setRevoke(d),
            })
            setDevMenu({ title: d.name, anchor, items })
          }
          return (
            <Card key={d.id} className="settings-dev" pad={false}>
              <div className="settings-dev-head">
                <DeviceTile platform={d.platform} size="lg" />
                <span className="grow stack gap-1" style={{ minWidth: 0 }}>
                  <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                    {isRenaming ? (
                      <span className="settings-dev-rename-row">
                        <input
                          className="input settings-dev-rename-input"
                          data-testid={`device-rename-input-${d.id}`}
                          aria-label={t('settings.dev.rename')}
                          placeholder={t('settings.dev.renamePh')}
                          value={renameDraft}
                          maxLength={120}
                          autoFocus
                          disabled={renameBusy}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onCompositionStart={(e) => renameImeRef.current.onCompositionStart(e.target)}
                          onCompositionEnd={() => renameImeRef.current.onCompositionEnd()}
                          onBlur={() => renameImeRef.current.reset()}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault()
                              setRenamingId(null)
                            } else if (e.key === 'Enter' && !renameImeRef.current.shouldIgnore(e) && !isImeEvent(e)) {
                              e.preventDefault()
                              void commitRename(d)
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={t('common.save')}
                          disabled={renameBusy || !renameDraft.trim()}
                          onClick={() => void commitRename(d)}
                        >
                          <Check size={14} aria-hidden />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={t('common.cancel')}
                          disabled={renameBusy}
                          onClick={() => setRenamingId(null)}
                        >
                          <X size={14} aria-hidden />
                        </button>
                      </span>
                    ) : (
                      <span className="settings-dev-name clamp-1">{d.name}</span>
                    )}
                    {kind !== 'mobile' && (
                      <span title={t(`status.device.${d.state}`)}>
                        <Dot state={d.state === 'offline' ? 'offline' : 'online'} />
                      </span>
                    )}
                    {isThisDevice && <span className="settings-meta-chip">{t('settings.dev.thisDevice')}</span>}
                    {deviceVersion && (
                      <span className="settings-meta-chip" data-testid={`device-version-${d.id}`}>
                        {t('update.devices.versionBadge', { version: deviceVersion })}
                      </span>
                    )}
                    {deviceOutdated && recommendedVersion && (
                      <span className="settings-meta-chip is-warn" data-testid={`device-outdated-${d.id}`}>
                        {t('update.devices.outdated', { version: recommendedVersion })}
                      </span>
                    )}
                  </span>
                  {kind === 'mobile' ? (
                    <span className="settings-meta-chips">
                      <span className="settings-meta-chip">{t('live.dev.platform', { p: d.platform })}</span>
                      {lastActivity ? (
                        <span className="settings-hint">{t('settings.dev.lastSeen', { when: relTime(new Date(lastActivity).toISOString(), lang) })}</span>
                      ) : null}
                    </span>
                  ) : (
                    <span className="settings-meta-chips">
                      {agentEntries.length === 0 ? (
                        <span className="settings-hint">{t('live.dev.noAgents')}</span>
                      ) : agentEntries.map((ag, idx) => (
                        go ? (
                          <button
                            key={`${ag.id || ag.label}-${idx}`}
                            type="button"
                            className="settings-dev-agent-chip"
                            title={t('settings.dev.manageAgent', { name: ag.label })}
                            onClick={() => go('settings', 'agents')}
                          >
                            {ag.label}
                          </button>
                        ) : (
                          <span key={`${ag.id || ag.label}-${idx}`} className="settings-dev-agent-chip is-static">{ag.label}</span>
                        )
                      ))}
                    </span>
                  )}
                </span>
                <div className="row gap-1" style={{ flexShrink: 0, alignItems: 'center' }}>
                  {window.aaRemote && matchedRelay && !relayOnline && (
                    <Button
                      variant="primary"
                      size="sm"
                      icon={Plug}
                      disabled={relayBusyId === matchedRelay.id}
                      onClick={() => void toggleRelay(matchedRelay)}
                    >
                      {relayBusyId === matchedRelay.id ? t('settings.relay.connecting') : t('settings.relay.reconnect')}
                    </Button>
                  )}
                  {window.aaRemote && isSshRelay && d.state === 'offline' && !matchedRelay && sshHost && (
                    <Button
                      variant="primary"
                      size="sm"
                      icon={Plug}
                      disabled={relayBusyId === d.id}
                      onClick={() => {
                        const rawAgentIds = [
                          ...new Set(
                            agentsOf(d.id)
                              .map((a) => (typeof a.id === 'string' ? a.id.trim() : ''))
                              .filter((id) => Boolean(id) && id !== 'dsh'),
                          ),
                        ]
                        void connectRemoteRelayHere(d, sshHost, sshUser, rawAgentIds)
                      }}
                    >
                      {relayBusyId === d.id ? t('settings.relay.connecting') : t('settings.relay.connectHere')}
                    </Button>
                  )}
                  {kind !== 'mobile' && (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-expanded={isExpanded}
                      aria-label={t('settings.dev.details')}
                      title={t('settings.dev.details')}
                      onClick={() => setExpandedDevId(isExpanded ? null : d.id)}
                    >
                      <ChevronDown size={15} aria-hidden className={cx('settings-chev', isExpanded && 'is-open')} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    data-testid={`device-more-btn-${d.id}`}
                    aria-label={t('common.more')}
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect()
                      openDeviceMenu({ kind: 'point', x: rect.right, y: rect.bottom + 4 })
                    }}
                  >
                    <MoreHorizontal size={16} aria-hidden />
                  </button>
                </div>
              </div>
              {kind !== 'mobile' && (isExpanded || d.state === 'offline') && (
                <div className="settings-dev-details">
                  {isExpanded && (
                    <>
                      <span className="settings-meta-chips">
                        <span className="settings-meta-chip">{t('live.dev.platform', { p: d.platform })}</span>
                        {isSshRelay && <span className="settings-meta-chip">{t('settings.relay.badge')}</span>}
                        {sshLabel && <span className="settings-meta-chip">SSH {sshLabel}{remoteHome ? ` (${remoteHome})` : ''}</span>}
                        <span className="settings-hint">
                          {d.state === 'offline' ? t('settings.dev.lastSeen', { when: relTime(d.lastSeen, lang) }) : t('settings.dev.activeNow')}
                        </span>
                      </span>
                      <DeviceLiveDetail raw={raw} />
                    </>
                  )}
                  {d.state === 'offline' && (
                    <div className="settings-dev-offline-diag" data-testid={`device-offline-diag-${d.id}`}>
                      <div className="row gap-2" style={{ alignItems: 'center' }}>
                        <AlertTriangle size={13} aria-hidden />
                        <strong>{t('settings.dev.offlineDiagTitle')}</strong>
                        {matchedRelay?.error && <span className="settings-err clamp-1">{matchedRelay.error}</span>}
                      </div>
                      <span className="settings-hint">
                        {t(isSshRelay ? 'settings.dev.offlineDiagRelayHint' : 'settings.dev.offlineDiagHint')}
                      </span>
                      <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                        <code className="settings-dev-diag-cmd">{diagCmd}</code>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={Copy}
                          onClick={() => {
                            void copyText(diagCmd).then((ok) =>
                              toast(t(ok ? 'settings.dev.reconnectCopied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' }),
                            )
                          }}
                        >
                          {t('settings.dev.copyReconnect')}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </Card>
          )
        })}

      {window.aaRemote && unmatchedRelays.length > 0 && (
        <Card className="settings-card" data-testid="unmatched-relays-card">
          <div className="row between gap-3">
            <div className="row gap-2" style={{ alignItems: 'center' }}>
              <Server size={16} aria-hidden />
              <h3>{t('settings.relay.sectionTitle')}</h3>
            </div>
            <Button size="sm" variant="ghost" icon={RefreshCw} onClick={() => void refreshRelays()}>{t('common.refresh')}</Button>
          </div>
          <p className="settings-hint">{t('settings.relay.sectionHint')}</p>
          <div className="stack gap-2">
            {unmatchedRelays.map((r) => {
              const busy = relayBusyId === r.id
              const online = r.state === 'online' || r.state === 'connecting'
              return (
                <div key={r.id} className="row between gap-3 wrap" style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid var(--line, rgba(128,128,128,0.2))', alignItems: 'center' }}>
                  <div className="grow stack gap-1" style={{ minWidth: 0 }}>
                    <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                      <span style={{ fontWeight: 500 }}>{r.displayName}</span>
                      <code className="settings-hint" style={{ fontSize: 12 }}>{r.user ? `${r.user}@${r.host}` : r.host}{r.lastProbe?.home ? ` (${r.lastProbe.home})` : ''}</code>
                      <Pill tone={r.state === 'online' ? 'accent' : undefined}>
                        {t(`settings.relay.state.${r.state}`)}
                      </Pill>
                      <Pill>{t(r.autoConnect ? 'settings.relay.autoBadge' : 'settings.relay.manualBadge')}</Pill>
                    </div>
                    <span className="settings-meta-chips">
                      {r.agents.length > 0 ? r.agents.map((ag) => <span key={ag} className="settings-meta-chip">{ag}</span>) : <span className="settings-hint">—</span>}
                      {r.error && <span className="settings-err">{r.error}</span>}
                    </span>
                  </div>
                  <div className="row gap-2 wrap">
                    <Button size="sm" variant="ghost" icon={SlidersHorizontal} disabled={busy} onClick={() => { setEditingRelay(r); setRelayModalOpen(true) }}>
                      {t('settings.relay.manageAgents')}
                    </Button>
                    <Button size="sm" variant={online ? 'ghost' : 'primary'} icon={online ? Unplug : Plug} disabled={busy} onClick={() => void toggleRelay(r)}>
                      {online ? t('settings.relay.disconnect') : t('settings.relay.connect')}
                    </Button>
                    <Button size="sm" variant="ghost" icon={Trash2} disabled={busy} onClick={() => setRemoveRelayTarget(r)}>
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
                const tokenVersion = resolveDeviceVersion(raw)
                return (
                  <div key={d.id} className="settings-token-row">
                    <div className="grow stack gap-1" style={{ minWidth: 0 }}>
                      <span className="clamp-1">{d.name}</span>
                      <span className="row gap-3 wrap settings-hint">
                        <span>{t('live.dev.platform', { p: d.platform })}</span>
                        {tokenVersion ? <span>{t('update.devices.versionBadge', { version: tokenVersion })}</span> : null}
                        {ts ? <span>{t('settings.dev.lastSeen', { when: relTime(new Date(ts).toISOString(), lang) })}</span> : null}
                      </span>
                    </div>
                    <Button variant="danger" size="sm" icon={ShieldOff} disabled={revokingId === d.id} onClick={() => setRevoke(d)}>{t('settings.dev.revoke')}</Button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      <PairLive open={pairOpen} onClose={() => setPairOpen(false)} initialRole={pairRole} liveDevices={devs.raw} go={go} />
      <SshRelayModal
        open={relayModalOpen}
        initialRelay={editingRelay}
        onClose={() => { setRelayModalOpen(false); setEditingRelay(null) }}
        onConnected={async () => { await Promise.all([refreshRelays(), devs.refresh()]) }}
      />
      <ConfirmDialog
        open={!!revoke}
        danger
        title={t('settings.dev.revoke.title', { name: revoke?.name ?? '' })}
        body={t(revoke && relayByDeviceId.has(revoke.id) ? 'settings.dev.revokeRelay.body' : 'settings.dev.revoke.body', { name: revoke?.name ?? '' })}
        confirmLabel={t('settings.dev.revoke.confirm')}
        onConfirm={() => { if (revoke) void doRevoke(revoke) }}
        onClose={() => setRevoke(null)}
      />
      <ContextMenu
        open={Boolean(devMenu)}
        anchor={devMenu?.anchor ?? null}
        title={devMenu?.title}
        items={devMenu?.items ?? []}
        onClose={() => setDevMenu(null)}
      />
      <ConfirmDialog
        open={!!removeRelayTarget}
        danger
        title={t('settings.relay.remove.title', { name: removeRelayTarget?.displayName ?? '' })}
        body={t('settings.relay.remove.body', { name: removeRelayTarget?.displayName ?? '' })}
        confirmLabel={t('common.delete')}
        onConfirm={() => { if (removeRelayTarget) void removeRelay(removeRelayTarget) }}
        onClose={() => setRemoveRelayTarget(null)}
      />
    </div>
  )
}

/** presence + declared tools from `node.hello` (read-only). Tools stay folded so cards remain clean. */
export function DeviceLiveDetail({ raw }: { raw: HubDevice | undefined }) {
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
          {raw.online && typeof p.lastActivityAt === 'number' && Number.isFinite(p.lastActivityAt) && p.lastActivityAt > 0 && <span>{t('settings.dev.lastActivity', { when: relTime(new Date(p.lastActivityAt).toISOString(), lang) })}</span>}
        </span>
      )}
      {tools.length > 0 && (
        <details className="settings-dev-tools-fold">
          <summary className="settings-hint">{t('settings.dev.tools.count', { n: tools.length })}</summary>
          <div className="row gap-2 wrap" style={{ marginTop: 6 }}>
            {tools.map((x) => <span key={x.name} title={x.description ?? ''} className="settings-dev-tool">{x.name} ({t(`settings.dev.tier.${x.tier}`)})</span>)}
          </div>
        </details>
      )}
    </>
  )
}

function PairLive({
  open,
  onClose,
  initialRole,
  liveDevices,
  go,
}: {
  open: boolean
  onClose: () => void
  initialRole: Role
  liveDevices: HubDevice[]
  go?: PageProps['go']
}) {
  const t = useT()
  const { toast } = useStore()
  const hub = useHub()
  const isDesktop = Boolean(window.aaSetup)
  const [publicUrl, setPublicUrl] = useState<string | undefined>(undefined)
  const [statusLoaded, setStatusLoaded] = useState(!isDesktop)
  const [scope, setScope] = useState<PairScope>('full')
  const [pairedDevice, setPairedDevice] = useState<{ name: string; platform: string } | null>(null)
  const baselineIdsRef = useRef<Set<string> | null>(null)

  useEffect(() => {
    if (!open) {
      baselineIdsRef.current = null
      setPairedDevice(null)
      setScope('full')
      return
    }
    if (!baselineIdsRef.current) {
      baselineIdsRef.current = new Set(liveDevices.filter((d) => !d.revoked).map((d) => d.id))
    }
    let alive = true
    if (window.aaSetup) {
      setStatusLoaded(false)
      void window.aaSetup.status()
        .then((r) => { if (alive && r.ok) setPublicUrl(r.value.serverUrl) })
        .catch(() => undefined)
        .finally(() => { if (alive) setStatusLoaded(true) })
    } else {
      setStatusLoaded(true)
    }
    return () => { alive = false }
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  // SSE-driven device list refresh: detect the newly paired device and celebrate automatically.
  useEffect(() => {
    if (!open || pairedDevice || !baselineIdsRef.current) return
    const newlyPaired = liveDevices.find((d) => !d.revoked && !baselineIdsRef.current!.has(d.id))
    if (newlyPaired) {
      setPairedDevice({ name: newlyPaired.name || newlyPaired.id, platform: newlyPaired.platform || 'unknown' })
    }
  }, [open, pairedDevice, liveDevices])

  const role: Role = initialRole
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [code, setCode] = useState<{ pairingCode: string; expiresAt: number; serverUrl?: string } | null>(null)
  const [now, setNow] = useState(Date.now())
  const createSeqRef = useRef(0)
  useEffect(() => { if (!code) return; const id = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(id) }, [code])

  const create = useCallback(async (targetScope: PairScope) => {
    const seq = ++createSeqRef.current
    setBusy(true); setErr(null)
    try {
      const next = await hubClient.post<{ pairingCode: string; expiresAt: number; serverUrl?: string }>('/api/v1/pairing', { role, scope: targetScope, ttlSeconds: 600 })
      if (seq !== createSeqRef.current) return
      setCode(next)
      setNow(Date.now())
    } catch (e) {
      if (seq !== createSeqRef.current) return
      setErr(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK'))
    } finally {
      if (seq === createSeqRef.current) setBusy(false)
    }
  }, [role, t])

  // Auto-generate pairing code immediately when modal opens or role/scope changes (SET-05).
  useEffect(() => {
    createSeqRef.current += 1
    setCode(null)
    setErr(null)
    setBusy(false)
    if (open && !pairedDevice) {
      void create(scope)
    }
  }, [open, role, scope, pairedDevice, create])

  const copy = (value: string) => {
    void copyText(value).then((ok) => toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' }))
  }
  const left = code ? Math.max(0, Math.round((code.expiresAt - now) / 1000)) : 0
  const expired = Boolean(code && left <= 0)
  // Prefer the authoritative non-loopback serverUrl returned by `/api/v1/pairing`, then desktop's `serverUrl`.
  // Never fall back to Electron's local `127.0.0.1:<gateway>` proxy URL while `window.aaSetup.status()` is resolving.
  const webFallbackUrl = !isDesktop
    ? ((hub?.url && !isLoopbackUrl(hub.url) ? hub.url : '')
      || (typeof window !== 'undefined' && window.location.protocol.startsWith('http') && !isLoopbackUrl(window.location.origin) ? window.location.origin : ''))
    : ''
  const resolvedUrl = (code?.serverUrl && !isLoopbackUrl(code.serverUrl) ? code.serverUrl : '')
    || (publicUrl && !isLoopbackUrl(publicUrl) ? publicUrl : '')
    || webFallbackUrl
    || publicUrl
    || (!isDesktop ? (hub?.url || '') : '')
  const resolvingDesktopUrl = isDesktop && !resolvedUrl && !statusLoaded
  const isLoopback = !resolvingDesktopUrl && (!resolvedUrl || isLoopbackUrl(resolvedUrl))
  const isPlainHttp = !resolvingDesktopUrl && !isLoopback && isPlainHttpUrl(resolvedUrl)
  const payload = !expired && !resolvingDesktopUrl && !isLoopback && code ? `${resolvedUrl}|${code.pairingCode}` : ''

  return (
    <Overlay open={open} onClose={onClose} title={t(`live.pair.title.${role}`)}>
      <div className="stack gap-3">
        {pairedDevice ? (
          <div className="pair-celebrate" data-testid="pair-live-success">
            <CheckCircle2 size={36} className="pair-celebrate-icon" aria-hidden />
            <h3>{t('settings.pair.pairedTitle')}</h3>
            <p className="settings-hint">{t('settings.pair.pairedBody', { name: pairedDevice.name, platform: pairedDevice.platform })}</p>
            <Button variant="primary" onClick={onClose}>{t('settings.pair.pairedDone')}</Button>
          </div>
        ) : (
          <>
            <div className="stack gap-1">
              <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                <span className="field-label" style={{ margin: 0 }}>{t('settings.pair.scopeLabel')}</span>
                <Segmented<PairScope>
                  label={t('settings.pair.scopeLabel')}
                  value={scope}
                  onChange={setScope}
                  options={[
                    { value: 'full', label: t('settings.pair.scope.full') },
                    { value: 'write', label: t('settings.pair.scope.write') },
                    { value: 'read', label: t('settings.pair.scope.read') },
                  ]}
                />
              </div>
              <p className="settings-hint">{t(`settings.pair.scopeHint.${scope}`)}</p>
            </div>
            {!code ? (
              <>
                <div className="pair-intro">
                  <span className="pair-intro-icon" aria-hidden>{busy ? <Loader2 size={20} className="spin" /> : role === 'device' ? <Laptop size={20} /> : <Smartphone size={20} />}</span>
                  <p className="settings-hint">{busy ? t('settings.pair.generating') : t(role === 'device' ? 'live.pair.scope.device.hint' : 'live.pair.scope.client.hint')}</p>
                </div>
                {err && <p className="settings-err" role="alert">{err}</p>}
                <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
                  <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
                  {!busy && <Button variant="primary" onClick={() => void create(scope)}>{t('live.pair.create')}</Button>}
                </div>
              </>
            ) : (
              <>
                <div className="pair-success-head">
                  <span className="pair-success-dot" aria-hidden />
                  <b>{t('live.pair.successTitle')}</b>
                  <span className="settings-hint pair-timer">{left > 0 ? t('live.pair.expires', { m: Math.floor(left / 60), s: String(left % 60).padStart(2, '0') }) : t('live.pair.expired')}</span>
                </div>
                <p className="settings-hint">{t('live.pair.once')}</p>
                <output className="pair-code">{code.pairingCode}</output>
                {expired ? (
                  err ? <p className="settings-err" role="alert">{err}</p> : null
                ) : resolvingDesktopUrl ? (
                  <div className="pair-qr-block">
                    <p className="settings-hint">{t('common.loading')}</p>
                  </div>
                ) : isLoopback ? (
                  <div className="server-probe-alert is-warn stack gap-2" role="alert">
                    <div>
                      <strong>{t('live.pair.loopbackTitle')}</strong>
                      <p className="settings-hint" style={{ margin: '4px 0 0' }}>{t('live.pair.loopbackBody', { url: resolvedUrl || '127.0.0.1' })}</p>
                    </div>
                    {isDesktop && go && (
                      <div>
                        <Button
                          size="sm"
                          variant="primary"
                          data-testid="pair-loopback-open-personal-server"
                          onClick={() => { onClose(); go('settings', 'server') }}
                        >
                          {t('personalServer.loopbackCta')}
                        </Button>
                      </div>
                    )}
                  </div>
                ) : payload ? (
                  <div className="pair-qr-block">
                    {role === 'client' && isPlainHttp && (
                      <div className="server-probe-alert is-warn" role="note" style={{ width: '100%' }}>
                        <strong>{t('live.pair.httpMobileTitle')}</strong>
                        <p className="settings-hint" style={{ margin: '4px 0 0' }}>{t('live.pair.httpMobileBody')}</p>
                      </div>
                    )}
                    <QrCode value={payload} size={200} label={t('live.pair.qr')} />
                    <p className="settings-hint">{t(role === 'device' ? 'live.pair.instruction.device' : 'live.pair.instruction.client')}</p>
                    <code className="pair-link">{payload}</code>
                    <Button variant="ghost" size="sm" icon={Copy} onClick={() => copy(payload)}>{t('live.pair.copy.link')}</Button>
                  </div>
                ) : null}
                {!expired && (
                  <div className="pair-waiting-row">
                    <Loader2 size={13} className="spin" aria-hidden />
                    <span className="settings-hint">{t('settings.pair.waiting')}</span>
                  </div>
                )}
                <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
                  {expired ? (
                    <Button variant="secondary" disabled={busy} onClick={() => void create(scope)}>{t('live.pair.create')}</Button>
                  ) : (
                    <Button variant="ghost" icon={Copy} onClick={() => copy(code.pairingCode)}>{t('live.pair.copy')}</Button>
                  )}
                  <Button variant="primary" onClick={onClose}>{t('common.close')}</Button>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Overlay>
  )
}
