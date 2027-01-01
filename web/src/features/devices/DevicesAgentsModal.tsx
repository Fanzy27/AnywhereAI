/**
 * Unified Devices & Work Agents Modal:
 * - Tab 1 (`list` · 已接入设备与 Agent): devices grouped with their Work Agents (ready / needs_login / offline / detected / missing),
 *   live rescan (`window.aaSetup.scanAgents` + hub refresh), enable/disconnect local CLIs, 1-click launch (`onLaunchAgent`),
 *   1-click sign-in (`AgentLoginModal`), and copy install command. Works seamlessly in live mode and demo mode.
 * - Tab 2 (`add` · + 接入新设备): 3 clear flows — (a) SSH remote Linux/GPU server (`SshRelayModal` or inline guide),
 *   (b) pair another computer (`POST /api/v1/pairing` role='device', or demo fallback),
 *   (c) pair mobile client with QR code & deep link (`POST /api/v1/pairing` role='client', or demo fallback).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import {
  KeyRound,
  Laptop,
  MessageSquare,
  PlugZap,
  Plus,
  QrCode as QrIcon,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Smartphone,
  Terminal,
} from 'lucide-react'
import { ChevronDown, Copy } from '../../ui/icons'
import {
  BrandIcon,
  Button,
  DeviceTile,
  Dot,
  EmptyState,
  Overlay,
  Pill,
  QrCode,
  Segmented,
  StatusLabel,
  brandOfAgent,
  cx,
} from '../../ui'
import type { Agent, Device } from '../../data/types'
import { hubClient, useDemoMode, useHub, useLiveMode } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { isLoopbackUrl, isPlainHttpUrl } from '../../lib/api/join'
import { wireAgentId, type HubDevice } from '../../lib/api/mappers'
import {
  deviceSupportsCliScan,
  scanRemoteDeviceAgents,
  setRemoteDeviceEnabledAgents,
} from '../../lib/api/deviceAgents'
import { setupValue, type ScanAgent, type SetupResult, type SshRelayStatus } from '../../lib/setup'
import { copyText } from '../../lib/clipboard'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isBotKind, isProjectBotAgent } from '../chat/botUi'
import { AgentLoginModal } from '../chat/AgentLoginModal'
import { SshRelayModal } from '../chat/SshRelayForm'
import { errText } from '../live/errors'
import { recheckAgentAuth, useLiveAgents, useLiveDevices } from '../live/useLive'
import { CliCompatNoticeText, CliDiagnosticsToggle } from '../live/CliCompatBadges'
import { formatCliCompatTooltip, isProbeFailureStatus, probeStatusLabelKey } from '../live/cliCompatUi'
import './devices-agents-modal.css'

export interface DevicesAgentsModalProps {
  open: boolean
  initialTab?: 'list' | 'add'
  onClose: () => void
  onLaunchAgent?: (deviceId: string, agentId: string) => void
  onAgentsChanged?: () => void
  onOpenPersonalServer?: () => void
}

export interface InstallableWorkAgent {
  id: string
  name: string
  command: string
  installCmd: string
}

export const INSTALLABLE_WORK_AGENTS: readonly InstallableWorkAgent[] = [
  { id: 'claude', name: 'Claude Code', command: 'claude', installCmd: 'npm install -g @anthropic-ai/claude-code' },
  { id: 'codex', name: 'Codex CLI', command: 'codex', installCmd: 'npm install -g @openai/codex' },
  { id: 'cursor', name: 'Cursor Agent', command: 'cursor-agent', installCmd: 'curl https://cursor.com/install -fsS | bash' },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', installCmd: 'npm install -g @google/gemini-cli' },
]

const INTERNAL_DEVICE_IDS = new Set(['dev_monitor_internal', 'dev_project_bot_internal'])
const INTERNAL_DEVICE_NAMES = new Set(['Monitor Bot Internal', 'Project Bot Internal'])

export function extractInstallCommand(hint?: string, fallbackId?: string): string {
  const raw = (hint ?? '').trim()
  if (raw) {
    const codeMatch = /`([^`]+)`/.exec(raw)
    if (codeMatch?.[1]?.trim()) return codeMatch[1].trim()
    const cmdMatch = /\b((?:npm|pnpm|yarn|bun|brew|curl|pip|pipx|uv|cargo|go)\s+[^\n;]+)/i.exec(raw)
    if (cmdMatch?.[1]?.trim()) return cmdMatch[1].trim()
    return raw
  }
  const found = fallbackId ? INSTALLABLE_WORK_AGENTS.find((x) => x.id === fallbackId) : undefined
  return found?.installCmd ?? ''
}

export interface DeviceWorkAgentGroup {
  device: Device
  isLocal: boolean
  isServerHost: boolean
  supportsCliScan: boolean
  isSshRelay: boolean
  sshHost?: string
  sshUser?: string
  sshLabel?: string
  relay?: SshRelayStatus
  agents: Agent[]
}

export function buildDeviceWorkAgentGroups(opts: {
  devices: readonly Device[]
  agents: readonly Agent[]
  rawDevices?: readonly HubDevice[]
  relays?: readonly SshRelayStatus[]
  localDeviceId?: string
}): { computers: DeviceWorkAgentGroup[]; mobiles: Device[]; totalWorkAgents: number } {
  const rawById = new Map((opts.rawDevices ?? []).map((r) => [r.id, r]))
  const relayByDeviceId = new Map(
    (opts.relays ?? []).filter((r) => Boolean(r.deviceId)).map((r) => [r.deviceId!, r]),
  )

  const workAgents = opts.agents.filter((a) => !isBotKind(a.kind) && !isProjectBotAgent(a))
  const agentsByDev = new Map<string, Agent[]>()
  for (const a of workAgents) {
    const devId = a.deviceId ?? ''
    if (!devId) continue
    const list = agentsByDev.get(devId) ?? []
    list.push(a)
    agentsByDev.set(devId, list)
  }

  const computers: DeviceWorkAgentGroup[] = []
  const mobiles: Device[] = []

  for (const d of opts.devices) {
    if (INTERNAL_DEVICE_IDS.has(d.id) || INTERNAL_DEVICE_NAMES.has(d.name)) continue
    const raw = rawById.get(d.id)
    const relay = relayByDeviceId.get(d.id)
    const devAgents = agentsByDev.get(d.id) ?? []
    const isMobile =
      (raw?.clientKind === 'mobile' || d.platform === 'ios' || d.platform === 'android') &&
      devAgents.length === 0 &&
      !relay
    if (isMobile) {
      mobiles.push(d)
      continue
    }
    const isNode =
      !raw ||
      raw.role === 'device' ||
      raw.online === true ||
      (Array.isArray(raw.agents) && raw.agents.length > 0) ||
      (Array.isArray(raw.tools) && raw.tools.length > 0) ||
      devAgents.length > 0 ||
      Boolean(relay)
    if (!isNode) continue

    const isSshRelay = Boolean(relay || raw?.meta?.transport === 'ssh-relay')
    const sshHost = relay?.host ?? (typeof raw?.meta?.sshHost === 'string' ? raw.meta.sshHost : undefined)
    const sshUser = relay?.user ?? (typeof raw?.meta?.sshUser === 'string' ? raw.meta.sshUser : undefined)
    const sshLabel = sshHost ? (sshUser ? `${sshUser}@${sshHost}` : sshHost) : undefined
    const rawCaps = Array.isArray(raw?.meta?.capabilities) ? (raw!.meta!.capabilities as unknown[]) : []
    const isServerHost = rawCaps.includes('server-bot-host')
    const supportsCliScan = deviceSupportsCliScan(raw)

    computers.push({
      device: d,
      isLocal: Boolean(opts.localDeviceId && d.id === opts.localDeviceId),
      isServerHost,
      supportsCliScan,
      isSshRelay,
      sshHost,
      sshUser,
      sshLabel,
      relay,
      agents: devAgents,
    })
  }

  computers.sort((a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1
    const aOnline = a.device.state !== 'offline'
    const bOnline = b.device.state !== 'offline'
    if (aOnline !== bOnline) return aOnline ? -1 : 1
    return a.device.name.localeCompare(b.device.name)
  })

  const totalWorkAgents = computers.reduce((sum, g) => sum + g.agents.length, 0)
  return { computers, mobiles, totalWorkAgents }
}

interface PairingIssued {
  role: 'device' | 'client'
  pairingCode: string
  expiresAt: number
  serverUrl?: string
  demo?: boolean
}

export function DevicesAgentsModal(props: DevicesAgentsModalProps): JSX.Element | null {
  if (!props.open) return null
  return <DevicesAgentsModalBody {...props} />
}

function DevicesAgentsModalBody({
  open,
  initialTab = 'list',
  onClose,
  onLaunchAgent,
  onAgentsChanged,
  onOpenPersonalServer,
}: DevicesAgentsModalProps): JSX.Element {
  const t = useT()
  const store = useStore()
  const liveOn = useLiveMode()
  const demoMode = useDemoMode()
  const hub = useHub()
  const liveDevices = useLiveDevices()
  const liveAgents = useLiveAgents()
  const isDesktop = typeof window !== 'undefined' && Boolean(window.aaSetup)

  const [tab, setTab] = useState<'list' | 'add'>(initialTab)
  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  const [localDeviceId, setLocalDeviceId] = useState<string | undefined>(undefined)
  const [publicUrl, setPublicUrl] = useState<string | undefined>(undefined)
  const [scan, setScan] = useState<ScanAgent[]>([])
  const [scanning, setScanning] = useState(false)
  const [remoteScans, setRemoteScans] = useState<Record<string, { agents: ScanAgent[]; cliHomeDir?: string; scanning: boolean; error?: string }>>({})
  const [relays, setRelays] = useState<SshRelayStatus[]>([])
  const [busyId, setBusyId] = useState<string | null>(null)
  const [reconnectingDevId, setReconnectingDevId] = useState<string | null>(null)
  const [showMissing, setShowMissing] = useState(false)

  // Nested modals
  const [loginTarget, setLoginTarget] = useState<Agent | null>(null)
  const [sshModalOpen, setSshModalOpen] = useState(false)
  const [editingRelay, setEditingRelay] = useState<SshRelayStatus | null>(null)
  const [sshGuideOpen, setSshGuideOpen] = useState(false)

  // Tab 2 pairing states
  const [computerPair, setComputerPair] = useState<PairingIssued | null>(null)
  const [mobilePair, setMobilePair] = useState<PairingIssued | null>(null)
  const [pairBusyRole, setPairBusyRole] = useState<'device' | 'client' | null>(null)
  const [pairErr, setPairErr] = useState<{ role: 'device' | 'client'; msg: string } | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const pairSeqRef = useRef(0)

  useEffect(() => {
    if (!computerPair && !mobilePair) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [computerPair, mobilePair])

  const refreshRelays = useCallback(async () => {
    if (!window.aaRemote) return
    try {
      setRelays(await setupValue(window.aaRemote.list()))
    } catch { /* ignore */ }
  }, [])

  const scanLocal = useCallback(async (force = false) => {
    if (!window.aaSetup) return
    setScanning(true)
    try {
      const setupExt = window.aaSetup as typeof window.aaSetup & {
        scanAgents: (input?: { force?: boolean }) => Promise<SetupResult<ScanAgent[]>>
      }
      const list = await setupValue(force ? setupExt.scanAgents({ force: true }) : window.aaSetup.scanAgents())
      setScan(list)
    } catch { /* non-fatal */ } finally {
      setScanning(false)
    }
  }, [])

  const scanRemoteDevice = useCallback(async (deviceId: string, force = false) => {
    if (!liveOn) return
    setRemoteScans((prev) => ({
      ...prev,
      [deviceId]: { agents: prev[deviceId]?.agents ?? [], cliHomeDir: prev[deviceId]?.cliHomeDir, scanning: true },
    }))
    try {
      const res = await scanRemoteDeviceAgents(deviceId, { force, includeMissing: true })
      setRemoteScans((prev) => ({
        ...prev,
        [deviceId]: {
          agents: res.agents ?? [],
          ...(res.cliHomeDir ? { cliHomeDir: res.cliHomeDir } : {}),
          scanning: false,
        },
      }))
    } catch (e) {
      const reason = isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK')
      setRemoteScans((prev) => ({
        ...prev,
        [deviceId]: {
          agents: prev[deviceId]?.agents ?? [],
          cliHomeDir: prev[deviceId]?.cliHomeDir,
          scanning: false,
          error: reason,
        },
      }))
    }
  }, [liveOn, t])

  const remoteScannableIdsKey = useMemo(
    () =>
      (liveOn ? liveDevices.raw : [])
        .filter((d) => d.online && !d.revoked && d.id !== localDeviceId && deviceSupportsCliScan(d))
        .map((d) => d.id)
        .sort()
        .join(','),
    [liveOn, liveDevices.raw, localDeviceId],
  )

  useEffect(() => {
    if (!open || !liveOn || !remoteScannableIdsKey) return
    for (const devId of remoteScannableIdsKey.split(',').filter(Boolean)) {
      void scanRemoteDevice(devId, false)
    }
  }, [open, liveOn, remoteScannableIdsKey, scanRemoteDevice])

  useEffect(() => {
    if (!open) return
    let alive = true
    if (window.aaSetup) {
      void window.aaSetup.status().then((r) => {
        if (!alive || !r.ok) return
        if (r.value.deviceId) setLocalDeviceId(r.value.deviceId)
        if (r.value.serverUrl) setPublicUrl(r.value.serverUrl)
        if (Array.isArray(r.value.agents) && r.value.agents.length > 0) {
          setScan((prev) => (prev.length > 0 ? prev : r.value.agents!))
        }
      }).catch(() => undefined)
      void scanLocal(false)
    }
    void refreshRelays()
    return () => { alive = false }
  }, [open, scanLocal, refreshRelays])

  const handleReconnectSshGroup = async (group: DeviceWorkAgentGroup) => {
    if (!window.aaRemote || reconnectingDevId) return
    setReconnectingDevId(group.device.id)
    try {
      let targetRelayId = group.relay?.id
      if (!targetRelayId && group.sshHost) {
        const agentIds = [
          ...new Set(
            group.agents
              .map((a) => (a.deviceId ? wireAgentId(a.deviceId, a.id) : a.id))
              .filter((id) => Boolean(id) && id !== 'dsh'),
          ),
        ]
        const added = await setupValue(
          window.aaRemote.add({
            displayName: group.device.name || group.sshHost,
            host: group.sshHost,
            ...(group.sshUser ? { user: group.sshUser } : {}),
            agents: agentIds.length > 0 ? agentIds : ['claude', 'codex'],
            autoConnect: true,
          }),
        )
        targetRelayId = added.id
      }
      if (!targetRelayId) return
      await setupValue(window.aaRemote.connect({ id: targetRelayId }))
      await Promise.all([
        refreshRelays(),
        liveOn ? liveDevices.refresh({ coalesceMs: 0 }).catch(() => undefined) : Promise.resolve(),
        liveOn ? liveAgents.refresh({ coalesceMs: 0 }).catch(() => undefined) : Promise.resolve(),
      ])
      onAgentsChanged?.()
      store.toast(t('settings.relay.connected', { name: group.device.name }), { tone: 'ok' })
    } catch (e) {
      store.toast(e instanceof Error ? e.message : t('settings.relay.connectFailed'), { tone: 'danger' })
    } finally {
      setReconnectingDevId(null)
    }
  }

  const handleRescanAll = async () => {
    setScanning(true)
    try {
      const tasks: Promise<unknown>[] = []
      if (window.aaSetup) tasks.push(scanLocal(true))
      if (liveOn) {
        for (const devId of remoteScannableIdsKey.split(',').filter(Boolean)) {
          tasks.push(scanRemoteDevice(devId, true))
        }
        tasks.push(liveDevices.refresh({ coalesceMs: 0 }).catch(() => undefined))
        tasks.push(liveAgents.refresh({ coalesceMs: 0 }).catch(() => undefined))
      }
      if (window.aaRemote) tasks.push(refreshRelays())
      await Promise.all(tasks)
      onAgentsChanged?.()
      store.toast(t('devicesModal.rescanDone'), { tone: 'ok' })
    } finally {
      setScanning(false)
    }
  }

  // Merge live or demo devices & agents
  const effectiveDevices = liveOn ? liveDevices.data : (demoMode || store.devices.length > 0 ? store.devices : [])
  const effectiveAgents = liveOn ? liveAgents.data : (demoMode || store.agents.length > 0 ? store.agents : [])
  const effectiveLocalId = liveOn ? localDeviceId : (effectiveDevices[0]?.id)

  const { computers, mobiles, totalWorkAgents } = useMemo(
    () =>
      buildDeviceWorkAgentGroups({
        devices: effectiveDevices,
        agents: effectiveAgents,
        rawDevices: liveOn ? liveDevices.raw : undefined,
        relays,
        localDeviceId: effectiveLocalId,
      }),
    [effectiveDevices, effectiveAgents, liveOn, liveDevices.raw, relays, effectiveLocalId],
  )

  const connectedLocalWireIds = useMemo(() => {
    const set = new Set<string>()
    const localGroup = computers.find((g) => g.isLocal)
    for (const a of localGroup?.agents ?? []) {
      set.add(a.deviceId ? wireAgentId(a.deviceId, a.id) : a.id)
    }
    return set
  }, [computers])

  const detectedNotConnected = useMemo(
    () => scan.filter((a) => a.installed && !connectedLocalWireIds.has(a.id)),
    [scan, connectedLocalWireIds],
  )

  const missingInstallList = useMemo(() => {
    if (scan.length > 0) {
      return scan
        .filter((a) => !a.installed && !a.custom)
        .map((a) => ({
          id: a.id,
          name: a.name,
          command: a.command ?? a.id,
          installCmd: extractInstallCommand(a.installHint, a.id),
        }))
        .filter((x) => x.installCmd.length > 0)
    }
    // Web or demo fallback: show common CLI install commands not already connected
    const connectedNames = new Set(effectiveAgents.map((a) => (a.runtime ?? a.id).toLowerCase()))
    return INSTALLABLE_WORK_AGENTS.filter(
      (x) => !connectedNames.has(x.id) && !effectiveAgents.some((a) => a.name.toLowerCase().includes(x.id)),
    )
  }, [scan, effectiveAgents])

  const handleEnableLocalAgent = async (agentId: string) => {
    if (!window.aaSetup || busyId) return
    setBusyId(`enable:${agentId}`)
    try {
      const nextIds = Array.from(
        new Set([...scan.filter((a) => a.installed && (a.selected || connectedLocalWireIds.has(a.id))).map((a) => a.id), agentId]),
      )
      await setupValue(window.aaSetup.enableAgents({ ids: nextIds }))
      await Promise.all([scanLocal(false), liveOn ? liveAgents.refresh({ coalesceMs: 0 }) : Promise.resolve()])
      onAgentsChanged?.()
      store.toast(t('devicesModal.enabledToast'), { tone: 'ok' })
    } catch (e) {
      store.toast(e instanceof Error ? e.message : t('chat.init.failed'), { tone: 'danger' })
    } finally {
      setBusyId(null)
    }
  }

  const handleDisconnectLocalAgent = async (a: Agent) => {
    if (!window.aaSetup || busyId) return
    const wire = a.deviceId ? wireAgentId(a.deviceId, a.id) : a.id
    setBusyId(`disc:${a.id}`)
    try {
      await setupValue(window.aaSetup.disconnectAgent({ id: wire }))
      await Promise.all([scanLocal(false), liveOn ? liveAgents.refresh({ coalesceMs: 0 }) : Promise.resolve()])
      onAgentsChanged?.()
      store.toast(t('chat.agent.disconnected'))
    } catch (e) {
      store.toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_INTERNAL'), { tone: 'danger' })
    } finally {
      setBusyId(null)
    }
  }

  const handleEnableRemoteDeviceAgent = async (deviceId: string, agentId: string) => {
    if (!liveOn || busyId) return
    setBusyId(`enable:${deviceId}:${agentId}`)
    try {
      const res = await setRemoteDeviceEnabledAgents(deviceId, { add: [agentId] })
      setRemoteScans((prev) => ({
        ...prev,
        [deviceId]: {
          agents: res.agents ?? prev[deviceId]?.agents ?? [],
          cliHomeDir: prev[deviceId]?.cliHomeDir,
          scanning: false,
        },
      }))
      await Promise.all([
        liveDevices.refresh({ coalesceMs: 0 }).catch(() => undefined),
        liveAgents.refresh({ coalesceMs: 0 }).catch(() => undefined),
      ])
      onAgentsChanged?.()
      store.toast(t('devicesModal.enabledToast'), { tone: 'ok' })
    } catch (e) {
      store.toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setBusyId(null)
    }
  }

  const handleDisconnectRemoteDeviceAgent = async (deviceId: string, a: Agent) => {
    if (!liveOn || busyId) return
    const wire = a.deviceId ? wireAgentId(a.deviceId, a.id) : a.id
    setBusyId(`disc:${a.id}`)
    try {
      const res = await setRemoteDeviceEnabledAgents(deviceId, { remove: [wire] })
      setRemoteScans((prev) => ({
        ...prev,
        [deviceId]: {
          agents: res.agents ?? prev[deviceId]?.agents ?? [],
          cliHomeDir: prev[deviceId]?.cliHomeDir,
          scanning: false,
        },
      }))
      await Promise.all([
        liveDevices.refresh({ coalesceMs: 0 }).catch(() => undefined),
        liveAgents.refresh({ coalesceMs: 0 }).catch(() => undefined),
      ])
      onAgentsChanged?.()
      store.toast(t('chat.agent.disconnected'))
    } catch (e) {
      store.toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setBusyId(null)
    }
  }

  const handleRecheck = async (a: Agent) => {
    if (!a.deviceId || busyId) return
    setBusyId(`recheck:${a.id}`)
    try {
      const res = await recheckAgentAuth(a.id, a.deviceId, { force: true })
      await liveAgents.refresh({ coalesceMs: 0 }).catch(() => undefined)
      onAgentsChanged?.()
      const nextCompat = res.agent?.engine?.compatStatus
      if (nextCompat === 'too_old') {
        store.toast(t('live.cliCompat.recheckStillTooOld', { name: a.name }), { tone: 'danger' })
      } else if (res.agent?.state === 'ready') {
        store.toast(
          nextCompat === 'outdated'
            ? t('live.cliCompat.recheckStillOutdated', { name: a.name })
            : (a.compatStatus === 'too_old' || a.compatStatus === 'outdated'
              ? t('live.cliCompat.recheckSupported', { name: a.name })
              : t('cx.login.ready', { name: a.name })),
          { tone: nextCompat === 'outdated' ? undefined : 'ok' },
        )
      } else if (res.agent?.state === 'unavailable') {
        store.toast(t('live.cliCompat.recheckUnavailable', { name: a.name }), { tone: 'danger' })
      } else {
        store.toast(t('cx.login.stillNeeded', { name: a.name }))
      }
    } catch (e) {
      store.toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setBusyId(null)
    }
  }

  const handleCopy = async (text: string, okKey = 'serverSetup.copied') => {
    const ok = await copyText(text)
    store.toast(t(ok ? okKey : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' })
  }

  const resolvePairingBaseUrl = (issued?: PairingIssued | null): string => {
    if (issued?.demo) return issued.serverUrl || 'https://hub.demo.anywhereai.app'
    const webFallback = !isDesktop
      ? ((hub?.url && !isLoopbackUrl(hub.url) ? hub.url : '')
        || (typeof window !== 'undefined' && window.location.protocol.startsWith('http') && !isLoopbackUrl(window.location.origin) ? window.location.origin : ''))
      : ''
    return (
      (issued?.serverUrl && !isLoopbackUrl(issued.serverUrl) ? issued.serverUrl : '') ||
      (publicUrl && !isLoopbackUrl(publicUrl) ? publicUrl : '') ||
      webFallback ||
      publicUrl ||
      (!isDesktop ? (hub?.url || '') : '')
    )
  }

  const issuePairingCode = async (role: 'device' | 'client') => {
    if (pairBusyRole) return
    const seq = ++pairSeqRef.current
    setPairBusyRole(role)
    setPairErr(null)
    try {
      if (!liveOn) {
        // Demo mode graceful fallback
        const issued: PairingIssued = {
          role,
          pairingCode: role === 'device' ? 'DEMO-8K4P' : 'MOBL-2026',
          expiresAt: Date.now() + 600_000,
          serverUrl: 'https://hub.demo.anywhereai.app',
          demo: true,
        }
        if (role === 'device') setComputerPair(issued)
        else setMobilePair(issued)
        setNow(Date.now())
        return
      }
      const next = await hubClient.post<{ pairingCode: string; expiresAt: number; serverUrl?: string }>(
        '/api/v1/pairing',
        { role, scope: 'full', ttlSeconds: 600 },
      )
      if (seq !== pairSeqRef.current) return
      const issued: PairingIssued = { role, ...next }
      if (role === 'device') setComputerPair(issued)
      else setMobilePair(issued)
      setNow(Date.now())
    } catch (e) {
      if (seq !== pairSeqRef.current) return
      const msg = isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK')
      setPairErr({ role, msg })
    } finally {
      if (seq === pairSeqRef.current) setPairBusyRole(null)
    }
  }

  const renderPairOutput = (issued: PairingIssued) => {
    const left = Math.max(0, Math.round((issued.expiresAt - now) / 1000))
    const expired = left <= 0
    const baseUrl = resolvePairingBaseUrl(issued)
    const loopback = !issued.demo && (!baseUrl || isLoopbackUrl(baseUrl))
    const plainHttp = !issued.demo && !loopback && isPlainHttpUrl(baseUrl)
    const payload = !loopback && baseUrl ? `${baseUrl}|${issued.pairingCode}` : issued.pairingCode
    const deepLink = !loopback && baseUrl
      ? `anywhereai://connect?url=${encodeURIComponent(baseUrl)}&code=${encodeURIComponent(issued.pairingCode)}`
      : ''

    return (
      <div className="dam-pair-result" data-testid={`pair-result-${issued.role}`}>
        <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
          <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
            <strong style={{ fontSize: 13 }}>{t('live.pair.successTitle')}</strong>
            {issued.demo && <Pill tone="info">{t('devicesModal.demoTag')}</Pill>}
          </div>
          <span className="settings-hint">
            {expired
              ? t('live.pair.expired')
              : t('live.pair.expires', { m: Math.floor(left / 60), s: String(left % 60).padStart(2, '0') })}
          </span>
        </div>

        {loopback && (
          <div className="dam-warn-box stack gap-2" role="alert">
            <div>
              <strong>{t('devicesModal.pair.loopbackTitle')}</strong>
              <div>{t('devicesModal.pair.loopbackBody')}</div>
            </div>
            {isDesktop && (
              <div>
                <Button
                  size="sm"
                  variant="primary"
                  data-testid="dam-loopback-open-personal-server"
                  onClick={() => {
                    onClose()
                    if (onOpenPersonalServer) {
                      onOpenPersonalServer()
                    } else if (typeof window !== 'undefined') {
                      window.location.hash = '#/settings/server'
                    }
                  }}
                >
                  {t('personalServer.loopbackCta')}
                </Button>
              </div>
            )}
          </div>
        )}

        {issued.role === 'client' && plainHttp && (
          <div className="dam-warn-box" role="note">
            <strong>{t('live.pair.httpMobileTitle')}</strong>
            <div>{t('live.pair.httpMobileBody')}</div>
          </div>
        )}

        {issued.role === 'client' && !expired && !loopback && deepLink ? (
          <div className="dam-pair-qr-row">
            <QrCode value={payload} size={156} label={t('live.pair.qr')} />
            <div className="stack gap-2 grow" style={{ minWidth: 180 }}>
              <span className="settings-hint">{t('live.pair.instruction.client')}</span>
              <div className="dam-pair-code-box">
                <code>{payload}</code>
                <Button size="sm" variant="secondary" icon={Copy} onClick={() => void handleCopy(payload)}>
                  {t('live.pair.copy.link')}
                </Button>
              </div>
              <div className="row gap-2 wrap">
                <Button size="sm" variant="ghost" icon={Copy} onClick={() => void handleCopy(deepLink)}>
                  {t('devicesModal.add.copyDeepLink')}
                </Button>
                <Button size="sm" variant="ghost" icon={RefreshCw} disabled={pairBusyRole === 'client'} onClick={() => void issuePairingCode('client')}>
                  {t('devicesModal.add.regen')}
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div className="stack gap-2">
            <div className="dam-pair-code-box">
              <code>{payload}</code>
              <Button size="sm" variant="secondary" icon={Copy} disabled={expired} onClick={() => void handleCopy(payload)}>
                {t('live.pair.copy.link')}
              </Button>
            </div>
            <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
              <span className="settings-hint">{t('live.pair.once')}</span>
              <Button size="sm" variant="ghost" icon={RefreshCw} disabled={pairBusyRole === issued.role} onClick={() => void issuePairingCode(issued.role)}>
                {t('devicesModal.add.regen')}
              </Button>
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <>
      <Overlay
        open={open}
        onClose={onClose}
        title={t('devicesModal.title')}
        wide
      >
        <div className="dam-root" data-testid="devices-agents-modal">
          <div className="dam-head-bar">
            <Segmented<'list' | 'add'>
              label={t('devicesModal.tabsAria')}
              value={tab}
              onChange={setTab}
              options={[
                { value: 'list', label: t('devicesModal.tab.list', { n: totalWorkAgents }) },
                { value: 'add', label: t('devicesModal.tab.add') },
              ]}
            />
            {tab === 'list' && (
              <div className="row gap-2 wrap">
                <Button
                  size="sm"
                  variant="ghost"
                  icon={RefreshCw}
                  disabled={scanning}
                  onClick={() => void handleRescanAll()}
                >
                  {scanning ? t('devicesModal.rescanning') : t('devicesModal.rescan')}
                </Button>
                <Button size="sm" variant="primary" icon={Plus} onClick={() => setTab('add')}>
                  {t('devicesModal.addBtn')}
                </Button>
              </div>
            )}
          </div>

          {/* ================= TAB 1: DEVICES & WORK AGENTS ================= */}
          {tab === 'list' && (
            <div className="stack gap-3" data-testid="devices-modal-tab-list">
              <div className="dam-toolbar">
                <span className="settings-hint">
                  {t('devicesModal.listSummary', { d: computers.length, n: totalWorkAgents })}
                </span>
                {!liveOn && demoMode && <Pill tone="info">{t('devicesModal.demoTag')}</Pill>}
              </div>

              {computers.length === 0 && detectedNotConnected.length === 0 ? (
                <EmptyState
                  icon={Laptop}
                  title={t('devicesModal.emptyTitle')}
                  body={t('devicesModal.emptyBody')}
                  action={
                    <Button variant="primary" icon={Plus} onClick={() => setTab('add')}>
                      {t('devicesModal.addBtn')}
                    </Button>
                  }
                />
              ) : (
                <div className="dam-device-list">
                  {computers.map((group) => {
                    const devOnline = group.device.state !== 'offline'
                    const canRemoteScan = !group.isLocal && group.supportsCliScan && devOnline && liveOn
                    const remoteState = canRemoteScan ? remoteScans[group.device.id] : undefined
                    const connectedRemoteWireIds = new Set(
                      group.agents.map((a) => (a.deviceId ? wireAgentId(a.deviceId, a.id) : a.id)),
                    )
                    const remoteDetectedNotConnected = (remoteState?.agents ?? []).filter(
                      (a) => a.installed && !connectedRemoteWireIds.has(a.id),
                    )
                    return (
                      <section key={group.device.id} className="dam-device-card" data-device-id={group.device.id}>
                        <div className="dam-device-head">
                          <div className="dam-device-meta">
                            <DeviceTile platform={group.device.platform} size="md" />
                            <div className="stack gap-1 grow" style={{ minWidth: 0 }}>
                              <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                                <span className="dam-device-title clamp-1">{group.device.name}</span>
                                {group.isLocal && <Pill tone="accent">{t('settings.dev.thisDevice')}</Pill>}
                                {!group.isLocal && group.isServerHost && <Pill tone="accent">{t('devicesModal.serverBadge')}</Pill>}
                                {group.isSshRelay && <Pill tone="info">{t('settings.relay.badge')}</Pill>}
                              </div>
                              <div className="row gap-2 wrap settings-hint">
                                <StatusLabel state={group.device.state} kind="device" />
                                {group.sshLabel && <span>· <code>{group.sshLabel}</code></span>}
                              </div>
                            </div>
                          </div>
                          <div className="row gap-2 wrap" style={{ flexShrink: 0 }}>
                            {canRemoteScan && (
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={RefreshCw}
                                data-testid={`scan-device-agents-${group.device.id}`}
                                disabled={Boolean(remoteState?.scanning)}
                                onClick={() => void scanRemoteDevice(group.device.id, true)}
                              >
                                {remoteState?.scanning ? t('devicesModal.rescanning') : t('devicesModal.action.scanDevice')}
                              </Button>
                            )}
                            {isDesktop && window.aaRemote && group.isSshRelay && !devOnline && (group.relay || group.sshHost) && (
                              <Button
                                size="sm"
                                variant="primary"
                                icon={PlugZap}
                                disabled={reconnectingDevId === group.device.id}
                                onClick={() => void handleReconnectSshGroup(group)}
                              >
                                {reconnectingDevId === group.device.id
                                  ? t('settings.relay.connecting')
                                  : group.relay
                                    ? t('settings.relay.reconnect')
                                    : t('settings.relay.connectHere')}
                              </Button>
                            )}
                            {group.relay && (
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={SlidersHorizontal}
                                onClick={() => {
                                  setEditingRelay(group.relay!)
                                  setSshModalOpen(true)
                                }}
                              >
                                {t('settings.relay.manageAgents')}
                              </Button>
                            )}
                          </div>
                        </div>

                        <div className="dam-agent-list">
                          {remoteState?.error && (
                            <span className="settings-hint">{t('devicesModal.remoteScanError', { reason: remoteState.error })}</span>
                          )}
                          {group.agents.length === 0
                            && (!group.isLocal || detectedNotConnected.length === 0)
                            && (!canRemoteScan || remoteDetectedNotConnected.length === 0) ? (
                              <span className="settings-hint">
                                {canRemoteScan && !remoteState?.scanning && remoteState?.cliHomeDir
                                  ? t('devicesModal.remoteEmptyHint', { home: remoteState.cliHomeDir })
                                  : t('live.dev.noAgents')}
                              </span>
                            ) : null}

                          {group.agents.map((a) => {
                            const brand = brandOfAgent(a)
                            const needsLogin = Boolean(a.needsLogin)
                            const agentOffline = !devOnline || a.state === 'offline'
                            const isTooOld = a.compatStatus === 'too_old'
                            const isOutdated = a.compatStatus === 'outdated'
                            const probeFailKey = isProbeFailureStatus(a.probeStatus) ? probeStatusLabelKey(a.probeStatus) : undefined
                            const wire = a.deviceId ? wireAgentId(a.deviceId, a.id) : a.id
                            const canDisconnectLocal = group.isLocal && isDesktop && wire !== 'dsh'
                            const canDisconnectRemoteCli = canRemoteScan && wire !== 'dsh' && wire !== 'chief'
                            const showRecheck = Boolean(
                              devOnline
                              && liveOn
                              && a.deviceId
                              && (wire !== 'dsh' || needsLogin || isTooOld || isOutdated || Boolean(probeFailKey) || (a.cliDiagnostics?.length ?? 0) > 0),
                            )
                            return (
                              <div key={a.id} className="dam-agent-row" data-agent-id={a.id}>
                                <div className="dam-agent-main">
                                  <span className="dam-agent-icon" aria-hidden>
                                    {brand ? <BrandIcon brand={brand} size={15} /> : <Terminal size={14} />}
                                  </span>
                                  <div className="stack grow" style={{ minWidth: 0 }}>
                                    <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                                      <span className="dam-agent-name clamp-1">
                                        {a.name}{a.cliVersion ? ` ${a.cliVersion}` : ''}
                                      </span>
                                      {isTooOld && (
                                        <span title={formatCliCompatTooltip(a.compatStatus, a.compatWarning, a.upgradeHint)}>
                                          <Pill tone="danger">{t('live.cliCompat.tooOld')}</Pill>
                                        </span>
                                      )}
                                      {isOutdated && (
                                        <span title={formatCliCompatTooltip(a.compatStatus, a.compatWarning, a.upgradeHint)}>
                                          <Pill tone="warn">{t('live.cliCompat.outdated')}</Pill>
                                        </span>
                                      )}
                                      {probeFailKey && (
                                        <Pill tone="warn">{t(probeFailKey)}</Pill>
                                      )}
                                      {(!isTooOld || agentOffline || needsLogin) && (
                                        <span
                                          className={cx(
                                            'dam-status-tag',
                                            agentOffline ? 'is-offline' : needsLogin ? 'is-needs-login' : 'is-ready',
                                          )}
                                        >
                                          <Dot state={agentOffline ? 'offline' : needsLogin ? 'warn' : 'ok'} />
                                          {t(
                                            agentOffline
                                              ? 'devicesModal.status.offline'
                                              : needsLogin
                                                ? 'devicesModal.status.needsLogin'
                                                : 'devicesModal.status.ready',
                                          )}
                                        </span>
                                      )}
                                      {a.cliDiagnostics && a.cliDiagnostics.length > 0 && (
                                        <CliDiagnosticsToggle
                                          diagnostics={a.cliDiagnostics}
                                          label={t('live.cliCompat.diagnosticsCount', { n: a.cliDiagnostics.length })}
                                          variant="sub"
                                        />
                                      )}
                                    </div>
                                    <CliCompatNoticeText
                                      compatStatus={a.compatStatus}
                                      compatWarning={a.compatWarning}
                                      upgradeHint={a.upgradeHint}
                                      minVersionText={a.minimumVersion ? t('live.cliCompat.minVersion', { version: a.minimumVersion }) : undefined}
                                      className="dam-agent-sub clamp-1"
                                      withTitle
                                    />
                                    {needsLogin && a.loginHint && (
                                      <span className="dam-agent-sub clamp-1">{a.loginHint}</span>
                                    )}
                                  </div>
                                </div>

                                <div className="dam-agent-actions">
                                  {needsLogin && devOnline && liveOn ? (
                                    <Button
                                      size="sm"
                                      variant="primary"
                                      icon={KeyRound}
                                      onClick={() => setLoginTarget(a)}
                                    >
                                      {t('devicesModal.action.signIn')}
                                    </Button>
                                  ) : (
                                    onLaunchAgent && !agentOffline && (
                                      <Button
                                        size="sm"
                                        variant="secondary"
                                        icon={MessageSquare}
                                        onClick={() => {
                                          onLaunchAgent(group.device.id, a.id)
                                          onClose()
                                        }}
                                      >
                                        {t('devicesModal.action.launch')}
                                      </Button>
                                    )
                                  )}
                                  {showRecheck && (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      icon={RefreshCw}
                                      disabled={busyId === `recheck:${a.id}`}
                                      onClick={() => void handleRecheck(a)}
                                    >
                                      {busyId === `recheck:${a.id}`
                                        ? t('live.cliCompat.rechecking')
                                        : t(needsLogin && !isTooOld && !isOutdated ? 'cx.login.recheck' : 'live.cliCompat.forceRecheck')}
                                    </Button>
                                  )}
                                  {(canDisconnectLocal || canDisconnectRemoteCli) && (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      icon={PlugZap}
                                      disabled={busyId === `disc:${a.id}`}
                                      onClick={() => void (canDisconnectLocal ? handleDisconnectLocalAgent(a) : handleDisconnectRemoteDeviceAgent(group.device.id, a))}
                                    >
                                      {t('devicesModal.action.disable')}
                                    </Button>
                                  )}
                                </div>
                              </div>
                            )
                          })}

                          {/* Detected on this remote/server device (`cli-agent-host`) but not enabled yet */}
                          {canRemoteScan &&
                            remoteDetectedNotConnected.map((s) => {
                              const brand = brandOfAgent({ id: s.id, name: s.name, kind: 'cli' })
                              return (
                                <div key={`remote-detected:${group.device.id}:${s.id}`} className="dam-agent-row" data-testid={`remote-detected-${group.device.id}-${s.id}`}>
                                  <div className="dam-agent-main">
                                    <span className="dam-agent-icon" aria-hidden>
                                      {brand ? <BrandIcon brand={brand} size={15} /> : <Terminal size={14} />}
                                    </span>
                                    <div className="stack grow" style={{ minWidth: 0 }}>
                                      <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                                        <span className="dam-agent-name clamp-1">{s.name}</span>
                                        {s.compatStatus === 'too_old' && (
                                          <span title={formatCliCompatTooltip(s.compatStatus, s.compatWarning, s.upgradeHint)}>
                                            <Pill tone="danger">{t('live.cliCompat.tooOld')}</Pill>
                                          </span>
                                        )}
                                        {s.compatStatus === 'outdated' && (
                                          <span title={formatCliCompatTooltip(s.compatStatus, s.compatWarning, s.upgradeHint)}>
                                            <Pill tone="warn">{t('live.cliCompat.outdated')}</Pill>
                                          </span>
                                        )}
                                        {s.readiness === 'needs_login' ? (
                                          <Pill tone="warn">{t('devicesModal.status.needsLogin')}</Pill>
                                        ) : s.compatStatus !== 'too_old' ? (
                                          <Pill>{t('devicesModal.status.detected')}</Pill>
                                        ) : null}
                                        {s.diagnostics && s.diagnostics.length > 0 && (
                                          <CliDiagnosticsToggle
                                            diagnostics={s.diagnostics}
                                            label={t('live.cliCompat.diagnosticsCount', { n: s.diagnostics.length })}
                                            variant="sub"
                                          />
                                        )}
                                      </div>
                                      {s.version && <span className="dam-agent-sub">{s.version}</span>}
                                      <CliCompatNoticeText
                                        compatStatus={s.compatStatus}
                                        compatWarning={s.compatWarning}
                                        upgradeHint={s.upgradeHint}
                                        minVersionText={s.minimumVersion ? t('live.cliCompat.minVersion', { version: s.minimumVersion }) : undefined}
                                        className="dam-agent-sub clamp-1"
                                        withTitle
                                      />
                                    </div>
                                  </div>
                                  <div className="dam-agent-actions">
                                    <Button
                                      size="sm"
                                      variant="primary"
                                      data-testid={`enable-remote-agent-${group.device.id}-${s.id}`}
                                      disabled={busyId === `enable:${group.device.id}:${s.id}`}
                                      onClick={() => void handleEnableRemoteDeviceAgent(group.device.id, s.id)}
                                    >
                                      {t('devicesModal.action.enable')}
                                    </Button>
                                  </div>
                                </div>
                              )
                            })}

                          {/* Detected on this desktop but not enabled yet */}
                          {group.isLocal &&
                            detectedNotConnected.map((s) => {
                              const brand = brandOfAgent({ id: s.id, name: s.name, kind: 'cli' })
                              return (
                                <div key={`detected:${s.id}`} className="dam-agent-row">
                                  <div className="dam-agent-main">
                                    <span className="dam-agent-icon" aria-hidden>
                                      {brand ? <BrandIcon brand={brand} size={15} /> : <Terminal size={14} />}
                                    </span>
                                    <div className="stack grow" style={{ minWidth: 0 }}>
                                      <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                                        <span className="dam-agent-name clamp-1">{s.name}</span>
                                        {s.compatStatus === 'too_old' && (
                                          <span title={formatCliCompatTooltip(s.compatStatus, s.compatWarning, s.upgradeHint)}>
                                            <Pill tone="danger">{t('live.cliCompat.tooOld')}</Pill>
                                          </span>
                                        )}
                                        {s.compatStatus === 'outdated' && (
                                          <span title={formatCliCompatTooltip(s.compatStatus, s.compatWarning, s.upgradeHint)}>
                                            <Pill tone="warn">{t('live.cliCompat.outdated')}</Pill>
                                          </span>
                                        )}
                                        {s.readiness === 'needs_login' ? (
                                          <Pill tone="warn">{t('devicesModal.status.needsLogin')}</Pill>
                                        ) : s.compatStatus !== 'too_old' ? (
                                          <Pill>{t('devicesModal.status.detected')}</Pill>
                                        ) : null}
                                        {s.diagnostics && s.diagnostics.length > 0 && (
                                          <CliDiagnosticsToggle
                                            diagnostics={s.diagnostics}
                                            label={t('live.cliCompat.diagnosticsCount', { n: s.diagnostics.length })}
                                            variant="sub"
                                          />
                                        )}
                                      </div>
                                      {s.version && <span className="dam-agent-sub">{s.version}</span>}
                                      <CliCompatNoticeText
                                        compatStatus={s.compatStatus}
                                        compatWarning={s.compatWarning}
                                        upgradeHint={s.upgradeHint}
                                        minVersionText={s.minimumVersion ? t('live.cliCompat.minVersion', { version: s.minimumVersion }) : undefined}
                                        className="dam-agent-sub clamp-1"
                                        withTitle
                                      />
                                    </div>
                                  </div>
                                  <div className="dam-agent-actions">
                                    <Button
                                      size="sm"
                                      variant="primary"
                                      disabled={busyId === `enable:${s.id}`}
                                      onClick={() => void handleEnableLocalAgent(s.id)}
                                    >
                                      {t('devicesModal.action.enable')}
                                    </Button>
                                  </div>
                                </div>
                              )
                            })}
                        </div>
                      </section>
                    )
                  })}
                </div>
              )}

              {/* Missing / Installable Work Agents fold */}
              {missingInstallList.length > 0 && (
                <div className="dam-missing-fold">
                  <button
                    type="button"
                    className="dam-missing-head"
                    aria-expanded={showMissing}
                    onClick={() => setShowMissing((v) => !v)}
                  >
                    <span className="row gap-2" style={{ alignItems: 'center' }}>
                      <Terminal size={15} aria-hidden />
                      <strong style={{ fontSize: 13 }}>
                        {t('devicesModal.missing.title', { n: missingInstallList.length })}
                      </strong>
                    </span>
                    <ChevronDown size={15} className={cx('settings-chev', showMissing && 'is-open')} aria-hidden />
                  </button>
                  {showMissing && (
                    <div className="dam-missing-body">
                      <span className="settings-hint">{t('devicesModal.missing.hint')}</span>
                      {missingInstallList.map((item) => {
                        const brand = brandOfAgent({ id: item.id, name: item.name, kind: 'cli' })
                        return (
                          <div key={item.id} className="dam-install-row">
                            <div className="stack gap-1 grow" style={{ minWidth: 0 }}>
                              <div className="row gap-2" style={{ alignItems: 'center' }}>
                                {brand ? <BrandIcon brand={brand} size={14} /> : <Terminal size={13} />}
                                <strong style={{ fontSize: 12.5 }}>{item.name}</strong>
                                <span className="settings-hint">{t('devicesModal.status.missing')}</span>
                              </div>
                              <code className="dam-install-cmd">{item.installCmd}</code>
                            </div>
                            <Button
                              size="sm"
                              variant="ghost"
                              icon={Copy}
                              onClick={() => void handleCopy(item.installCmd, 'devicesModal.installCopied')}
                            >
                              {t('devicesModal.action.copyInstall')}
                            </Button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Connected Mobile Devices summary strip */}
              {mobiles.length > 0 && (
                <div className="dam-mobile-strip">
                  <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                    <Smartphone size={15} aria-hidden />
                    <strong style={{ fontSize: 12.5 }}>
                      {t('devicesModal.mobilesTitle', { n: mobiles.length })}
                    </strong>
                    <span className="settings-hint">{mobiles.map((m) => m.name).join(' · ')}</span>
                  </div>
                  <Button size="sm" variant="ghost" onClick={() => setTab('add')}>
                    {t('settings.dev.pair.phone')}
                  </Button>
                </div>
              )}
            </div>
          )}

          {/* ================= TAB 2: ADD NEW DEVICE (3 CLEAR CARDS) ================= */}
          {tab === 'add' && (
            <div className="dam-add-grid" data-testid="devices-modal-tab-add">
              {/* Card A: SSH Remote Linux / GPU Server */}
              <div className="dam-add-card" data-add-card="ssh">
                <div className="dam-add-card-head">
                  <div className="row gap-3" style={{ alignItems: 'flex-start', flex: 1, minWidth: 200 }}>
                    <span className="dam-add-icon" aria-hidden><Server size={18} /></span>
                    <div className="stack gap-1">
                      <strong>{t('devicesModal.add.ssh.title')}</strong>
                      <span className="settings-hint">{t('devicesModal.add.ssh.sub')}</span>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="primary"
                    icon={Server}
                    onClick={() => {
                      if (window.aaRemote) {
                        setEditingRelay(null)
                        setSshModalOpen(true)
                      } else {
                        setSshGuideOpen((v) => !v)
                      }
                    }}
                  >
                    {t(window.aaRemote ? 'devicesModal.add.ssh.action' : 'devicesModal.add.ssh.guideAction')}
                  </Button>
                </div>
                {sshGuideOpen && !window.aaRemote && (
                  <div className="dam-pair-result">
                    <span className="settings-hint">{t('devicesModal.add.ssh.desktopNote')}</span>
                    <div className="dam-pair-code-box">
                      <code>ssh -T user@gpu-server "which claude codex"</code>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={Copy}
                        onClick={() => void handleCopy('ssh -T user@gpu-server "which claude codex"')}
                      >
                        {t('common.copy')}
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              {/* Card B: Pair Another Computer */}
              <div className="dam-add-card" data-add-card="computer">
                <div className="dam-add-card-head">
                  <div className="row gap-3" style={{ alignItems: 'flex-start', flex: 1, minWidth: 200 }}>
                    <span className="dam-add-icon" aria-hidden><Laptop size={18} /></span>
                    <div className="stack gap-1">
                      <strong>{t('devicesModal.add.computer.title')}</strong>
                      <span className="settings-hint">{t('devicesModal.add.computer.sub')}</span>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={Plus}
                    disabled={pairBusyRole === 'device'}
                    onClick={() => void issuePairingCode('device')}
                  >
                    {pairBusyRole === 'device' ? t('common.loading') : t('devicesModal.add.generateCode')}
                  </Button>
                </div>
                {pairErr?.role === 'device' && <p className="settings-err" role="alert">{pairErr.msg}</p>}
                {computerPair && renderPairOutput(computerPair)}
              </div>

              {/* Card C: Pair Mobile Client via QR Code */}
              <div className="dam-add-card" data-add-card="mobile">
                <div className="dam-add-card-head">
                  <div className="row gap-3" style={{ alignItems: 'flex-start', flex: 1, minWidth: 200 }}>
                    <span className="dam-add-icon" aria-hidden><QrIcon size={18} /></span>
                    <div className="stack gap-1">
                      <strong>{t('devicesModal.add.mobile.title')}</strong>
                      <span className="settings-hint">{t('devicesModal.add.mobile.sub')}</span>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={Smartphone}
                    disabled={pairBusyRole === 'client'}
                    onClick={() => void issuePairingCode('client')}
                  >
                    {pairBusyRole === 'client' ? t('common.loading') : t('devicesModal.add.generateMobileQr')}
                  </Button>
                </div>
                {pairErr?.role === 'client' && <p className="settings-err" role="alert">{pairErr.msg}</p>}
                {mobilePair && renderPairOutput(mobilePair)}
              </div>
            </div>
          )}
        </div>
      </Overlay>

      {/* Nested real modals (Overlay uses escStack so Escape closes topmost first) */}
      <AgentLoginModal
        open={Boolean(loginTarget)}
        agent={loginTarget}
        deviceOnline
        onClose={() => setLoginTarget(null)}
        onAuthenticated={async () => {
          await liveAgents.refresh({ coalesceMs: 0 }).catch(() => undefined)
          onAgentsChanged?.()
        }}
      />

      <SshRelayModal
        open={sshModalOpen}
        initialRelay={editingRelay}
        onClose={() => {
          setSshModalOpen(false)
          setEditingRelay(null)
        }}
        onConnected={async () => {
          await Promise.all([
            refreshRelays(),
            liveOn ? liveDevices.refresh({ coalesceMs: 0 }).catch(() => undefined) : Promise.resolve(),
            liveOn ? liveAgents.refresh({ coalesceMs: 0 }).catch(() => undefined) : Promise.resolve(),
          ])
          onAgentsChanged?.()
          setTab('list')
        }}
      />
    </>
  )
}
