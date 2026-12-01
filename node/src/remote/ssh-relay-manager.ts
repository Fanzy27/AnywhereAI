/**
 * SshRelayManager: hosts one or more relayed virtual `DeviceNode`s inside a connected local desktop device,
 * connecting remote SSH hosts (e.g. my-server, cloud VMs) to the Hub over WSS while running all remote agent CLIs
 * over pure `ssh -T` stdio pipes (ZERO SSH port forwarding, ZERO remote daemon/Node installation).
 *
 * Lifecycle:
 *  - When this desktop device disconnects or exits, `stopAll()` closes all relayed virtual devices so they
 *    honestly go offline on the Hub.
 *  - Each remote host gets its own dedicated `deviceId`/`deviceToken` paired via Hub `POST /api/v1/pairing`
 *    and stored in encrypted storage (`TokenStore` factory supplied by Electron `safeStorage` or file store in tests).
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DeviceNode, type AgentEntry } from '../node.ts'
import { fileTokenStore, type TokenStore } from '../link/token-store.ts'
import { createRegisteredAdapter } from '../adapters/registry.ts'
import { getAcpAgentSpec, type CustomAcpAgentConfig } from '../adapters/acp-dialects.ts'
import { readJsonFile, writeFileAtomic } from '../fsutil.ts'
import { DiscoveryBaselineStore } from '../discovery/baseline.ts'
import { SshTransport, validateSshTarget, type RemoteHostProbeResult, type SshTargetConfig } from './ssh-transport.ts'
import { buildRemoteDeviceTools, createRemoteAttachmentStager, createRemoteDiscoveryBridge, createRemoteFsBridge, RemoteTerminalRegistry } from './ssh-remote-fs.ts'

export interface SshRelayProfile {
  id: string
  displayName: string
  host: string
  user?: string | undefined
  port?: number | undefined
  identityFile?: string | undefined
  sshConfigPath?: string | undefined
  /** Enabled agent ids to expose on this remote host (e.g. `['claude', 'codex', 'opencode']`). */
  agents: string[]
  /** Automatically connect this relay when the desktop host starts. */
  autoConnect: boolean
  /** Cached last-probed remote OS / home / agent list for instant UI display. */
  lastProbe?: {
    at: number
    hostname?: string
    platform: 'linux' | 'macos' | 'windows'
    osName?: string
    arch?: string
    home?: string
    agents: RemoteHostProbeResult['agents']
  } | undefined
  deviceId?: string | undefined
}

export interface SshRelayStatus extends SshRelayProfile {
  state: 'disconnected' | 'connecting' | 'online' | 'error'
  error?: string | undefined
  relayedBy?: string | undefined
}

export interface SshRelayManagerOptions {
  /** Base state directory for `ssh-relays.json`, per-host node state, and SSH ControlMaster sockets. */
  stateDir: string
  appVersion: string
  /** Current Hub WebSocket URL (`ws://` or `wss://`). */
  getHubUrl: () => string | undefined
  /** Current local desktop deviceId (recorded in relayed device `NodeHello.meta.relayedBy`). */
  getLocalDeviceId: () => string | undefined
  /** Obtain a one-time pairing code from the Hub for pairing a new relayed virtual device. */
  requestPairingCode: (deviceName: string) => Promise<string>
  /** Optional callback to revoke an orphaned/removed relayed device on the Hub (`POST /api/v1/devices/:id/revoke`). */
  revokeDevice?: (deviceId: string) => Promise<void>
  /** Optional custom ACP agent definitions available on the desktop. */
  getCustomAcpSpecs?: () => readonly CustomAcpAgentConfig[]
  /** Whether auto-sync of discovered external sessions is enabled for relayed remote hosts. */
  getAutoSync?: () => boolean
  /** Optional encrypted TokenStore factory (Electron `safeStorage` in desktop; file store by default). */
  createTokenStore?: (relayId: string, stateDir: string) => TokenStore
  /** Override `ssh` executable for automated tests. */
  sshBinary?: string
  /** Disable OpenSSH ControlMaster (e.g. in tests). */
  disableControlMaster?: boolean
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void
}

interface ActiveRelay {
  profileId: string
  transport: SshTransport
  node: DeviceNode
  state: 'connecting' | 'online' | 'error'
  error?: string | undefined
}

function defaultAgentName(id: string, customSpecs?: readonly CustomAcpAgentConfig[]): string {
  if (id === 'claude') return 'Claude Code'
  if (id === 'codex') return 'Codex'
  return getAcpAgentSpec(id, customSpecs)?.name ?? id
}

function sameSshRelayTarget(
  a: Pick<SshRelayProfile, 'host' | 'user' | 'port' | 'lastProbe'>,
  b: Pick<SshRelayProfile, 'host' | 'user' | 'port' | 'lastProbe'>,
): boolean {
  const aHost = a.lastProbe?.hostname?.trim().toLowerCase()
  const bHost = b.lastProbe?.hostname?.trim().toLowerCase()
  const aHome = a.lastProbe?.home?.trim()
  const bHome = b.lastProbe?.home?.trim()
  if (aHost && bHost && aHost === bHost && (!aHome || !bHome || aHome === bHome)) {
    return true
  }
  if (a.host.trim().toLowerCase() !== b.host.trim().toLowerCase()) return false
  if ((a.port ?? 22) !== (b.port ?? 22)) return false
  const au = a.user?.trim()
  const bu = b.user?.trim()
  if (au && bu && au !== bu) return false
  return true
}

export class SshRelayManager {
  private readonly o: SshRelayManagerOptions
  private readonly configFile: string
  private readonly controlDir: string
  private profiles: SshRelayProfile[] = []
  private readonly active = new Map<string, ActiveRelay>()

  constructor(opts: SshRelayManagerOptions) {
    this.o = opts
    mkdirSync(opts.stateDir, { recursive: true })
    this.configFile = join(opts.stateDir, 'ssh-relays.json')
    this.controlDir = join(opts.stateDir, 'ssh-ctl')
    this.loadProfiles()
  }

  private loadProfiles(): void {
    const raw = readJsonFile(this.configFile) as { relays?: SshRelayProfile[] } | undefined
    this.profiles = Array.isArray(raw?.relays) ? raw.relays.filter((r) => r && typeof r.id === 'string' && typeof r.host === 'string') : []
  }

  private saveProfiles(): void {
    writeFileAtomic(this.configFile, JSON.stringify({ version: 1, relays: this.profiles }, null, 2))
  }

  private toTarget(p: Pick<SshRelayProfile, 'id' | 'displayName' | 'host' | 'user' | 'port' | 'identityFile' | 'sshConfigPath'>): SshTargetConfig {
    return validateSshTarget({
      id: p.id,
      displayName: p.displayName,
      host: p.host,
      ...(p.user ? { user: p.user } : {}),
      ...(p.port !== undefined ? { port: p.port } : {}),
      ...(p.identityFile ? { identityFile: p.identityFile } : {}),
      ...(p.sshConfigPath ? { sshConfigPath: p.sshConfigPath } : {}),
      ...(this.o.sshBinary ? { sshBinary: this.o.sshBinary } : {}),
      controlDir: this.controlDir,
      disableControlMaster: this.o.disableControlMaster ?? false,
    })
  }

  private resetRelayDiscoveryAgents(relayId: string, removedAgentIds: readonly string[]): void {
    if (removedAgentIds.length === 0) return
    const act = this.active.get(relayId)
    const baseline = act?.node.discoveryBaseline
      ?? new DiscoveryBaselineStore(join(this.o.stateDir, 'hosts', relayId, 'discovery-baseline.json'))
    for (const aid of removedAgentIds) {
      baseline.resetAgent(aid)
    }
  }

  private tokenStoreFor(relayId: string): TokenStore {
    const dir = join(this.o.stateDir, 'hosts', relayId)
    mkdirSync(dir, { recursive: true })
    return this.o.createTokenStore
      ? this.o.createTokenStore(relayId, dir)
      : fileTokenStore(join(dir, 'device-token.json'))
  }

  list(): SshRelayStatus[] {
    const relayedBy = this.o.getLocalDeviceId()
    return this.profiles.map((p) => {
      const act = this.active.get(p.id)
      const linkState = act?.node.link.state()
      const state: SshRelayStatus['state'] = !act
        ? 'disconnected'
        : linkState === 'online'
          ? 'online'
          : act.state === 'error'
            ? 'error'
            : 'connecting'
      const savedCreds = this.tokenStoreFor(p.id).load()
      return {
        ...p,
        ...(savedCreds?.deviceId ? { deviceId: savedCreds.deviceId } : {}),
        state,
        ...(act?.error ? { error: act.error } : {}),
        ...(relayedBy ? { relayedBy } : {}),
      }
    })
  }

  async probe(input: {
    host: string
    displayName?: string
    user?: string
    port?: number
    identityFile?: string
    sshConfigPath?: string
  }): Promise<RemoteHostProbeResult> {
    const target = this.toTarget({
      id: 'probe',
      displayName: input.displayName || input.host,
      host: input.host,
      user: input.user,
      port: input.port,
      identityFile: input.identityFile,
      sshConfigPath: input.sshConfigPath,
    })
    const transport = new SshTransport(target)
    return transport.probeHost(this.o.getCustomAcpSpecs?.() ?? [])
  }

  add(input: {
    displayName?: string
    host: string
    user?: string
    port?: number
    identityFile?: string
    sshConfigPath?: string
    agents?: string[]
    replaceAgents?: boolean
    autoConnect?: boolean
    lastProbe?: SshRelayProfile['lastProbe']
  }): SshRelayStatus {
    const validated = validateSshTarget({
      id: 'validate',
      displayName: input.displayName?.trim() || input.host.trim(),
      host: input.host,
      user: input.user,
      port: input.port,
      identityFile: input.identityFile,
      sshConfigPath: input.sshConfigPath,
    })
    const probedDefaults = Array.isArray(input.lastProbe?.agents)
      ? input.lastProbe.agents.filter((a) => a.installed).map((a) => a.id)
      : []
    const requestedAgents = Array.isArray(input.agents) && input.agents.length > 0
      ? [...new Set(input.agents)]
      : probedDefaults.length > 0
        ? [...new Set(probedDefaults)]
        : ['claude', 'codex']

    // Deduplicate by SSH target or probed remote machine identity so adding a new agent to an already-connected
    // remote host updates the SAME virtual device instead of registering a duplicate device on the Hub.
    const existing = this.profiles.find((p) =>
      sameSshRelayTarget(p, {
        host: validated.host,
        user: validated.user,
        port: validated.port,
        lastProbe: input.lastProbe,
      }),
    )
    if (existing) {
      existing.displayName = input.displayName?.trim() || existing.displayName || validated.host
      if (validated.user) existing.user = validated.user
      if (validated.port !== undefined) existing.port = validated.port
      if (validated.identityFile) existing.identityFile = validated.identityFile
      if (validated.sshConfigPath) existing.sshConfigPath = validated.sshConfigPath
      const prevAgents = [...existing.agents]
      existing.agents = input.replaceAgents === true
        ? requestedAgents
        : [...new Set([...existing.agents, ...requestedAgents])]
      const removedAgents = prevAgents.filter((aid) => !existing.agents.includes(aid))
      if (removedAgents.length > 0) this.resetRelayDiscoveryAgents(existing.id, removedAgents)
      if (input.autoConnect !== undefined) existing.autoConnect = input.autoConnect
      if (input.lastProbe) existing.lastProbe = input.lastProbe
      this.saveProfiles()
      return this.list().find((x) => x.id === existing.id)!
    }

    const id = `ssh_${randomUUID().slice(0, 8)}`
    const profile: SshRelayProfile = {
      id,
      displayName: validated.displayName,
      host: validated.host,
      ...(validated.user ? { user: validated.user } : {}),
      ...(validated.port !== undefined ? { port: validated.port } : {}),
      ...(validated.identityFile ? { identityFile: validated.identityFile } : {}),
      ...(validated.sshConfigPath ? { sshConfigPath: validated.sshConfigPath } : {}),
      agents: requestedAgents,
      autoConnect: input.autoConnect !== false,
      ...(input.lastProbe ? { lastProbe: input.lastProbe } : {}),
    }
    this.profiles.push(profile)
    this.saveProfiles()
    return this.list().find((x) => x.id === id)!
  }

  update(id: string, patch: Partial<Pick<SshRelayProfile, 'displayName' | 'user' | 'port' | 'identityFile' | 'sshConfigPath' | 'agents' | 'autoConnect'>>): SshRelayStatus {
    const idx = this.profiles.findIndex((p) => p.id === id)
    if (idx < 0) throw Object.assign(new Error(`Unknown SSH relay: ${id}`), { code: 'E_NOT_FOUND' })
    const cur = this.profiles[idx]!
    const next: SshRelayProfile = {
      ...cur,
      ...(patch.displayName !== undefined ? { displayName: patch.displayName.trim() || cur.host } : {}),
      ...(patch.user !== undefined ? { user: patch.user || undefined } : {}),
      ...(patch.port !== undefined ? { port: patch.port } : {}),
      ...(patch.identityFile !== undefined ? { identityFile: patch.identityFile || undefined } : {}),
      ...(patch.sshConfigPath !== undefined ? { sshConfigPath: patch.sshConfigPath || undefined } : {}),
      ...(patch.agents !== undefined ? { agents: [...new Set(patch.agents)] } : {}),
      ...(patch.autoConnect !== undefined ? { autoConnect: patch.autoConnect } : {}),
    }
    validateSshTarget(this.toTarget(next))
    const removedAgents = cur.agents.filter((aid) => !next.agents.includes(aid))
    this.profiles[idx] = next
    this.saveProfiles()
    if (removedAgents.length > 0) this.resetRelayDiscoveryAgents(id, removedAgents)
    return this.list().find((x) => x.id === id)!
  }

  async connect(id: string): Promise<SshRelayStatus> {
    const profile = this.profiles.find((p) => p.id === id)
    if (!profile) throw Object.assign(new Error(`Unknown SSH relay: ${id}`), { code: 'E_NOT_FOUND' })
    const hubUrl = this.o.getHubUrl()
    if (!hubUrl || !/^wss?:\/\//.test(hubUrl)) {
      throw Object.assign(new Error('Desktop device must be connected to a Hub before connecting a remote SSH relay'), { code: 'E_VALIDATION' })
    }

    // Disconnect any previous instance cleanly first
    await this.disconnect(id)

    const transport = new SshTransport(this.toTarget(profile))
    const customSpecs = this.o.getCustomAcpSpecs?.() ?? []
    const probed = await transport.probeHost(customSpecs)
    if (!probed.ok || !probed.home) {
      throw Object.assign(new Error(probed.error || `Could not reach SSH host ${profile.host}`), { code: 'E_UNREACHABLE' })
    }

    profile.lastProbe = {
      at: Date.now(),
      ...(probed.hostname ? { hostname: probed.hostname } : {}),
      platform: probed.platform,
      ...(probed.osName ? { osName: probed.osName } : {}),
      ...(probed.arch ? { arch: probed.arch } : {}),
      home: probed.home,
      agents: probed.agents,
    }
    this.saveProfiles()

    // If probing revealed this target matches an earlier relay profile (e.g. alias vs FQDN),
    // merge into the primary profile, revoke any duplicate device, and reconnect the canonical one.
    const dupOf = this.profiles.find((p) => p.id !== profile.id && sameSshRelayTarget(p, profile))
    if (dupOf) {
      const mergedId = await this.consolidateDuplicates(profile.id)
      if (mergedId && mergedId !== profile.id) {
        await transport.closeControlMaster().catch(() => undefined)
        return this.connect(mergedId)
      }
    }

    const installedIds = new Set(probed.agents.filter((a) => a.installed).map((a) => a.id))
    const selectedIds = profile.agents.filter((aid) => installedIds.has(aid))
    const effectiveIds = selectedIds.length > 0 ? selectedIds : [...installedIds]

    const agentEntries: AgentEntry[] = effectiveIds.flatMap((aid): AgentEntry[] => {
      try {
        const adapter = createRegisteredAdapter(aid, {
          remote: transport,
          customSpecs,
          defaultCwd: probed.home!,
          ...(aid === 'antigravity' && probed.hasAntigravityDesktop ? { env: { AGY_APP_DATA_DIR: 'antigravity' } } : {}),
        })
        return [{ id: aid, name: defaultAgentName(aid, customSpecs), adapter }]
      } catch {
        return []
      }
    })

    const hostStateDir = join(this.o.stateDir, 'hosts', profile.id)
    mkdirSync(hostStateDir, { recursive: true })
    const store = this.tokenStoreFor(profile.id)

    const remoteHome = probed.home
    const locations = {
      home: { path: remoteHome, source: 'default' as const },
      vault: { path: `${remoteHome}/AnywhereAI`, source: 'default' as const },
      workspace: { path: remoteHome, source: 'default' as const },
      shellData: { path: `${remoteHome}/.anywhereai`, source: 'default' as const },
    }
    const relayedBy = this.o.getLocalDeviceId()
    const node = new DeviceNode({
      hubUrl,
      stateDir: hostStateDir,
      locations,
      homeDir: remoteHome,
      store,
      device: {
        name: profile.displayName,
        platform: probed.platform,
        os: { ...(probed.osName ? { name: probed.osName } : {}), ...(probed.arch ? { arch: probed.arch } : {}) },
        app: { name: 'AnywhereAI SSH Relay', version: this.o.appVersion },
      },
      agents: agentEntries,
      tools: buildRemoteDeviceTools(transport, remoteHome),
      remoteFs: createRemoteFsBridge(transport, remoteHome),
      remoteTerminals: new RemoteTerminalRegistry(transport),
      remoteDiscovery: createRemoteDiscoveryBridge(transport, remoteHome, effectiveIds),
      ...(this.o.getAutoSync?.() === true ? { discovery: { homeDir: remoteHome, autoSync: true } } : {}),
      remoteAttachments: createRemoteAttachmentStager(transport, remoteHome),
      nodeMeta: {
        transport: 'ssh-relay',
        sshHost: profile.host,
        ...(probed.hostname ? { remoteHostname: probed.hostname } : {}),
        remoteHome,
        ...(relayedBy ? { relayedBy } : {}),
      },
      ...(this.o.log ? { log: this.o.log } : {}),
    })

    const entry: ActiveRelay = { profileId: profile.id, transport, node, state: 'connecting' }
    this.active.set(profile.id, entry)

    try {
      // Pair if no credentials yet (or if Hub URL changed)
      const creds = store.load()
      if (!creds || creds.hubUrl !== hubUrl) {
        const code = await this.o.requestPairingCode(profile.displayName)
        const paired = await node.link.pair(code)
        profile.deviceId = paired.deviceId
        this.saveProfiles()
      } else {
        profile.deviceId = creds.deviceId
        this.saveProfiles()
      }
      await node.start()
      // Wait briefly for the WebSocket handshake + core.hello so callers see honest 'online' immediately.
      const onlineDeadline = Date.now() + 5_000
      while (node.link.state() !== 'online' && node.link.state() !== 'revoked' && Date.now() < onlineDeadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      entry.state = node.link.state() === 'online' ? 'online' : 'connecting'
    } catch (err) {
      entry.state = 'error'
      entry.error = err instanceof Error ? err.message : String(err)
      await node.stop().catch(() => undefined)
      await transport.closeControlMaster().catch(() => undefined)
      this.active.delete(profile.id)
      throw err
    }

    return this.list().find((x) => x.id === id)!
  }

  async disconnect(id: string): Promise<SshRelayStatus | undefined> {
    const act = this.active.get(id)
    if (act) {
      this.active.delete(id)
      await act.node.stop().catch(() => undefined)
      await act.transport.closeControlMaster().catch(() => undefined)
    }
    return this.list().find((x) => x.id === id)
  }

  async remove(id: string): Promise<{ removed: boolean }> {
    await this.disconnect(id)
    const idx = this.profiles.findIndex((p) => p.id === id)
    if (idx < 0) return { removed: false }
    const [removedProfile] = this.profiles.splice(idx, 1)
    const savedCreds = this.tokenStoreFor(id).load()
    const deviceId = removedProfile?.deviceId ?? savedCreds?.deviceId
    this.saveProfiles()
    try { this.tokenStoreFor(id).clear() } catch { /* ignore */ }
    try { rmSync(join(this.o.stateDir, 'hosts', id), { recursive: true, force: true }) } catch { /* ignore */ }
    if (deviceId && this.o.revokeDevice) {
      await this.o.revokeDevice(deviceId).catch(() => undefined)
    }
    return { removed: true }
  }

  /**
   * Merge any duplicate SSH relay profiles targeting the same remote machine into a single canonical profile
   * (preserving the primary paired `deviceId` and unioning all enabled `agents`), disconnect & remove duplicate
   * entries, and revoke orphaned duplicate devices on the Hub.
   */
  async consolidateDuplicates(trackProfileId?: string): Promise<string | undefined> {
    let trackedId = trackProfileId
    const kept: SshRelayProfile[] = []
    const toRemove: Array<{ dup: SshRelayProfile; primaryDeviceId?: string }> = []

    // Prefer keeping profiles that already hold a paired deviceId (in original order) so existing sessions stay attached.
    const ordered = [...this.profiles].sort((a, b) => {
      const aHasDev = Boolean(a.deviceId ?? this.tokenStoreFor(a.id).load()?.deviceId) ? 0 : 1
      const bHasDev = Boolean(b.deviceId ?? this.tokenStoreFor(b.id).load()?.deviceId) ? 0 : 1
      return aHasDev - bHasDev
    })

    for (const p of ordered) {
      const primary = kept.find((k) => sameSshRelayTarget(k, p))
      if (!primary) {
        kept.push(p)
        continue
      }
      primary.agents = [...new Set([...primary.agents, ...p.agents])]
      primary.autoConnect = primary.autoConnect || p.autoConnect
      if (p.lastProbe && (!primary.lastProbe || p.lastProbe.at > primary.lastProbe.at)) {
        primary.lastProbe = p.lastProbe
      }
      if (!primary.user && p.user) primary.user = p.user
      if (!primary.identityFile && p.identityFile) primary.identityFile = p.identityFile
      if (!primary.sshConfigPath && p.sshConfigPath) primary.sshConfigPath = p.sshConfigPath
      const primaryDeviceId = primary.deviceId ?? this.tokenStoreFor(primary.id).load()?.deviceId
      toRemove.push({ dup: p, ...(primaryDeviceId ? { primaryDeviceId } : {}) })
      if (trackedId === p.id) trackedId = primary.id
    }

    if (toRemove.length === 0) return trackedId

    for (const { dup, primaryDeviceId } of toRemove) {
      await this.disconnect(dup.id)
      const dupDeviceId = dup.deviceId ?? this.tokenStoreFor(dup.id).load()?.deviceId
      try { this.tokenStoreFor(dup.id).clear() } catch { /* ignore */ }
      try { rmSync(join(this.o.stateDir, 'hosts', dup.id), { recursive: true, force: true }) } catch { /* ignore */ }
      if (dupDeviceId && dupDeviceId !== primaryDeviceId && this.o.revokeDevice) {
        await this.o.revokeDevice(dupDeviceId).catch(() => undefined)
      }
      this.o.log?.('info', 'consolidated duplicate SSH relay profile', { removedId: dup.id, host: dup.host, dupDeviceId })
    }

    this.profiles = kept
    this.saveProfiles()
    return trackedId
  }

  /** Connect all profiles marked `autoConnect: true` in the background (errors logged, never fatal). */
  async connectAuto(): Promise<void> {
    await this.consolidateDuplicates().catch(() => undefined)
    const toStart = this.profiles.filter((p) => p.autoConnect && !this.active.has(p.id))
    await Promise.allSettled(
      toStart.map((p) =>
        this.connect(p.id).catch((err) => {
          this.o.log?.('warn', 'auto-connect SSH relay failed', { id: p.id, host: p.host, error: err instanceof Error ? err.message : String(err) })
        }),
      ),
    )
  }

  async stopAll(): Promise<void> {
    const ids = [...this.active.keys()]
    await Promise.all(ids.map((id) => this.disconnect(id)))
  }
}
