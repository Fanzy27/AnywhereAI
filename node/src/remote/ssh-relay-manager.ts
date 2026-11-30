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
    autoConnect?: boolean
    lastProbe?: SshRelayProfile['lastProbe']
  }): SshRelayStatus {
    const id = `ssh_${randomUUID().slice(0, 8)}`
    const validated = validateSshTarget({
      id,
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
    const profile: SshRelayProfile = {
      id,
      displayName: validated.displayName,
      host: validated.host,
      ...(validated.user ? { user: validated.user } : {}),
      ...(validated.port !== undefined ? { port: validated.port } : {}),
      ...(validated.identityFile ? { identityFile: validated.identityFile } : {}),
      ...(validated.sshConfigPath ? { sshConfigPath: validated.sshConfigPath } : {}),
      agents: Array.isArray(input.agents) && input.agents.length > 0
        ? [...new Set(input.agents)]
        : probedDefaults.length > 0
          ? [...new Set(probedDefaults)]
          : ['claude', 'codex'],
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
    this.profiles[idx] = next
    this.saveProfiles()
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
    this.profiles.splice(idx, 1)
    this.saveProfiles()
    try { this.tokenStoreFor(id).clear() } catch { /* ignore */ }
    try { rmSync(join(this.o.stateDir, 'hosts', id), { recursive: true, force: true }) } catch { /* ignore */ }
    return { removed: true }
  }

  /** Connect all profiles marked `autoConnect: true` in the background (errors logged, never fatal). */
  async connectAuto(): Promise<void> {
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
