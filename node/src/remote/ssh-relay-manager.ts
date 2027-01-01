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
import { resolveStructuredProfile, type AgentProfileConfig } from '../adapters/agent-profiles.ts'
import { readJsonFile, writeFileAtomic } from '../fsutil.ts'
import { DiscoveryBaselineStore } from '../discovery/baseline.ts'
import { SshTransport, buildRemoteTerminalCommand, buildSshBaseArgs, sshDestination, validateSshTarget, type RemoteHostProbeResult, type SshTargetConfig } from './ssh-transport.ts'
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

export interface SshRelayTerminalTarget {
  profileId: string
  deviceId: string
  host: string
  displayName: string
  sshBinary: string
  sshArgs: string[]
  cwd: string
  shell: string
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
  /** Optional callback returning deviceIds currently marked revoked on the Hub (prevents auto-resurrection after offline revoke). */
  getRevokedDeviceIds?: () => Promise<ReadonlySet<string>>
  /** Optional custom ACP agent definitions available on the desktop. */
  getCustomAcpSpecs?: () => readonly CustomAcpAgentConfig[]
  /** Optional declarative versioned agent profiles loaded from `agent-profiles.json`. */
  getAgentProfiles?: () => readonly AgentProfileConfig[]
  /** Whether auto-sync of discovered external sessions is enabled for relayed remote hosts. */
  getAutoSync?: () => boolean
  /** Optional encrypted TokenStore factory (Electron `safeStorage` in desktop; file store by default). */
  createTokenStore?: (relayId: string, stateDir: string) => TokenStore
  /** Override `ssh` executable for automated tests. */
  sshBinary?: string
  /** Disable OpenSSH ControlMaster (e.g. in tests). */
  disableControlMaster?: boolean
  /** Initial backoff (ms) before retrying a failed `connectAuto()` attempt. Defaults to 3000 ms (<= 0 disables auto-retry). */
  autoConnectRetryBaseMs?: number
  /** Maximum backoff cap (ms) between automatic retry attempts. Defaults to 60000 ms. */
  autoConnectRetryMaxMs?: number
  /** Optional cap on consecutive auto-retry attempts per failure episode (undefined = keep retrying at max backoff). */
  autoConnectMaxRetries?: number
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void
}

const DEFAULT_AUTO_RETRY_BASE_MS = 3_000
const DEFAULT_AUTO_RETRY_MAX_MS = 60_000
const NON_RETRYABLE_AUTO_ERRORS = new Set([
  'E_TOKEN_REVOKED',
  'E_NOT_FOUND',
  'E_PAIRING_REQUIRED',
  'E_VALIDATION',
])

interface ActiveRelay {
  profileId: string
  hubUrl: string
  configKey: string
  transport: SshTransport
  node: DeviceNode
  state: 'connecting' | 'online' | 'error'
  error?: string | undefined
}

function defaultAgentName(
  id: string,
  customSpecs?: readonly CustomAcpAgentConfig[],
  profiles?: readonly AgentProfileConfig[],
): string {
  const structured = resolveStructuredProfile(id, profiles)
  if (structured?.name) return structured.name
  if (id === 'claude') return 'Claude Code'
  if (id === 'codex') return 'Codex'
  return getAcpAgentSpec(id, customSpecs, profiles)?.name ?? id
}

function sameSshRelayTarget(
  a: Pick<SshRelayProfile, 'host' | 'user' | 'port' | 'lastProbe'>,
  b: Pick<SshRelayProfile, 'host' | 'user' | 'port' | 'lastProbe'>,
): boolean {
  const au = a.user?.trim()
  const bu = b.user?.trim()
  if (au && bu && au !== bu) return false
  const aHost = a.lastProbe?.hostname?.trim().toLowerCase()
  const bHost = b.lastProbe?.hostname?.trim().toLowerCase()
  const aHome = a.lastProbe?.home?.trim()
  const bHome = b.lastProbe?.home?.trim()
  if (aHost && bHost && aHost === bHost && (!aHome || !bHome || aHome === bHome)) {
    return true
  }
  if (a.host.trim().toLowerCase() !== b.host.trim().toLowerCase()) return false
  if ((a.port ?? 22) !== (b.port ?? 22)) return false
  return true
}

export class SshRelayManager {
  private readonly o: SshRelayManagerOptions
  private readonly configFile: string
  private readonly controlDir: string
  private profiles: SshRelayProfile[] = []
  private readonly active = new Map<string, ActiveRelay>()
  private readonly connecting = new Map<string, { task: Promise<SshRelayStatus>; gen: number }>()
  private readonly connectGen = new Map<string, number>()
  private readonly revoking = new Map<string, Promise<void>>()
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly retryAttempts = new Map<string, number>()
  private readonly lastErrors = new Map<string, string>()
  private readonly manuallyDisconnected = new Set<string>()
  private stopEpoch = 0
  private connectAutoInFlight: Promise<void> | undefined
  private connectAutoQueued = false

  constructor(opts: SshRelayManagerOptions) {
    this.o = opts
    mkdirSync(opts.stateDir, { recursive: true })
    this.configFile = join(opts.stateDir, 'ssh-relays.json')
    this.controlDir = join(opts.stateDir, 'ssh-ctl')
    this.loadProfiles()
  }

  private bumpGen(id: string): number {
    const next = (this.connectGen.get(id) ?? 0) + 1
    this.connectGen.set(id, next)
    return next
  }

  private isConnectingCurrent(id: string): boolean {
    const cur = this.connecting.get(id)
    return Boolean(cur && this.connectGen.get(id) === cur.gen)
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
      ...(this.o.log ? { log: this.o.log } : {}),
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
      const lastError = act?.error ?? this.lastErrors.get(p.id)
      const state: SshRelayStatus['state'] = act
        ? linkState === 'online'
          ? 'online'
          : linkState === 'stopped' || linkState === 'revoked'
            ? 'disconnected'
            : act.state === 'error'
              ? 'error'
              : 'connecting'
        : this.isConnectingCurrent(p.id)
          ? 'connecting'
          : lastError
            ? 'error'
            : 'disconnected'
      const savedCreds = this.tokenStoreFor(p.id).load()
      return {
        ...p,
        ...(savedCreds?.deviceId ? { deviceId: savedCreds.deviceId } : {}),
        state,
        ...(lastError ? { error: lastError } : {}),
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
    return transport.probeHost(this.o.getCustomAcpSpecs?.() ?? [], this.o.getAgentProfiles?.() ?? [])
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
    const explicitAgents = Array.isArray(input.agents)
      ? [...new Set(input.agents.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean))]
      : undefined
    const requestedAgents = explicitAgents !== undefined && (explicitAgents.length > 0 || input.replaceAgents === true)
      ? explicitAgents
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
      if (input.autoConnect !== undefined) {
        existing.autoConnect = input.autoConnect
        if (input.autoConnect) this.manuallyDisconnected.delete(existing.id)
        else this.clearRetry(existing.id)
      }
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

  update(
    id: string,
    patch: Partial<Pick<SshRelayProfile, 'displayName' | 'user' | 'identityFile' | 'sshConfigPath' | 'agents' | 'autoConnect' | 'lastProbe'>> & {
      port?: number | null | undefined
    },
  ): SshRelayStatus {
    const idx = this.profiles.findIndex((p) => p.id === id)
    if (idx < 0) throw Object.assign(new Error(`Unknown SSH relay: ${id}`), { code: 'E_NOT_FOUND' })
    const cur = this.profiles[idx]!
    const nextPort = patch.port === null ? undefined : patch.port !== undefined ? patch.port : cur.port
    const nextUser = patch.user !== undefined ? (patch.user.trim() || undefined) : cur.user
    const nextIdentity = patch.identityFile !== undefined ? (patch.identityFile.trim() || undefined) : cur.identityFile
    const nextSshConfig = patch.sshConfigPath !== undefined ? (patch.sshConfigPath.trim() || undefined) : cur.sshConfigPath
    const next: SshRelayProfile = {
      ...cur,
      ...(patch.displayName !== undefined ? { displayName: patch.displayName.trim() || cur.host } : {}),
      ...(patch.agents !== undefined ? { agents: [...new Set(patch.agents.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean))] } : {}),
      ...(patch.autoConnect !== undefined ? { autoConnect: patch.autoConnect } : {}),
      ...(patch.lastProbe !== undefined ? { lastProbe: patch.lastProbe } : {}),
    }
    if (nextUser !== undefined) next.user = nextUser
    else delete next.user
    if (nextPort !== undefined) next.port = nextPort
    else delete next.port
    if (nextIdentity !== undefined) next.identityFile = nextIdentity
    else delete next.identityFile
    if (nextSshConfig !== undefined) next.sshConfigPath = nextSshConfig
    else delete next.sshConfigPath
    validateSshTarget(this.toTarget(next))
    const removedAgents = cur.agents.filter((aid) => !next.agents.includes(aid))
    this.profiles[idx] = next
    this.saveProfiles()
    if (patch.autoConnect === false) this.clearRetry(id)
    else if (patch.autoConnect === true) this.manuallyDisconnected.delete(id)
    if (removedAgents.length > 0) this.resetRelayDiscoveryAgents(id, removedAgents)
    return this.list().find((x) => x.id === id)!
  }

  private clearRetryTimer(id: string): void {
    const t = this.retryTimers.get(id)
    if (t) {
      clearTimeout(t)
      this.retryTimers.delete(id)
    }
  }

  private clearRetry(id: string): void {
    this.clearRetryTimer(id)
    this.retryAttempts.delete(id)
  }

  private clearAllRetries(): void {
    for (const t of this.retryTimers.values()) clearTimeout(t)
    this.retryTimers.clear()
    this.retryAttempts.clear()
  }

  private retryDelayMs(attempt: number): number {
    const base = this.o.autoConnectRetryBaseMs ?? DEFAULT_AUTO_RETRY_BASE_MS
    const max = Math.max(base, this.o.autoConnectRetryMaxMs ?? DEFAULT_AUTO_RETRY_MAX_MS)
    const exp = Math.min(max, base * 2 ** Math.max(0, attempt - 1))
    // Modest ±15% jitter in production; keep sub-500ms delays exact for fast deterministic tests.
    if (base < 500) return exp
    const factor = 0.85 + Math.random() * 0.3
    return Math.min(max, Math.max(base, Math.round(exp * factor)))
  }

  private scheduleAutoRetry(id: string, expectedGen: number, expectedStopEpoch: number, err: unknown): void {
    const base = this.o.autoConnectRetryBaseMs ?? DEFAULT_AUTO_RETRY_BASE_MS
    if (base <= 0) return
    if (this.stopEpoch !== expectedStopEpoch) return
    if (this.connectGen.get(id) !== expectedGen) return
    if (this.manuallyDisconnected.has(id) || this.active.has(id) || this.isConnectingCurrent(id)) return
    const code = typeof (err as { code?: unknown } | null)?.code === 'string' ? (err as { code: string }).code : undefined
    if (code && NON_RETRYABLE_AUTO_ERRORS.has(code)) return
    const profile = this.profiles.find((p) => p.id === id)
    if (!profile || !profile.autoConnect) return
    if (profile.deviceId && !this.tokenStoreFor(id).load()) return

    const attempt = (this.retryAttempts.get(id) ?? 0) + 1
    if (this.o.autoConnectMaxRetries !== undefined && attempt > this.o.autoConnectMaxRetries) {
      this.retryAttempts.delete(id)
      return
    }
    this.clearRetryTimer(id)
    this.retryAttempts.set(id, attempt)

    const delayMs = this.retryDelayMs(attempt)
    this.o.log?.('info', 'scheduling SSH relay auto-connect retry', {
      id,
      host: profile.host,
      attempt,
      delayMs,
      error: err instanceof Error ? err.message : String(err),
    })

    const timer = setTimeout(() => {
      if (this.retryTimers.get(id) !== timer) return
      this.retryTimers.delete(id)
      if (this.stopEpoch !== expectedStopEpoch) return
      if (this.connectGen.get(id) !== expectedGen) return
      if (this.manuallyDisconnected.has(id) || this.active.has(id) || this.isConnectingCurrent(id)) return
      const cur = this.profiles.find((p) => p.id === id)
      if (!cur || !cur.autoConnect) return
      void this.connectOneAuto(id, expectedStopEpoch, false)
    }, delayMs)
    timer.unref?.()
    this.retryTimers.set(id, timer)
  }

  private async stopActive(id: string): Promise<void> {
    const act = this.active.get(id)
    if (act) {
      this.active.delete(id)
      await act.node.stop().catch(() => undefined)
      await act.transport.closeControlMaster().catch(() => undefined)
    }
  }

  private async purgeProfileLocal(profileId: string, reason: string, expectedEntry?: ActiveRelay): Promise<void> {
    const existing = this.revoking.get(profileId)
    if (existing) return existing
    const curAct = this.active.get(profileId)
    if (expectedEntry && curAct && curAct !== expectedEntry) return
    const task = (async () => {
      this.bumpGen(profileId)
      this.clearRetry(profileId)
      this.lastErrors.delete(profileId)
      this.manuallyDisconnected.delete(profileId)
      if (curAct) {
        this.active.delete(profileId)
        await curAct.node.stop().catch(() => undefined)
        await curAct.transport.closeControlMaster().catch(() => undefined)
      } else if (expectedEntry) {
        await expectedEntry.node.stop().catch(() => undefined)
        await expectedEntry.transport.closeControlMaster().catch(() => undefined)
      }
      const idx = this.profiles.findIndex((p) => p.id === profileId)
      const removed = idx >= 0 ? this.profiles.splice(idx, 1)[0] : undefined
      if (removed) {
        this.saveProfiles()
      }
      try { this.tokenStoreFor(profileId).clear() } catch { /* ignore */ }
      try { rmSync(join(this.o.stateDir, 'hosts', profileId), { recursive: true, force: true }) } catch { /* ignore */ }
      this.o.log?.('info', 'removed SSH relay profile after Hub device revocation', {
        id: profileId,
        reason,
        host: removed?.host,
        deviceId: removed?.deviceId,
      })
    })().finally(() => {
      if (this.revoking.get(profileId) === task) this.revoking.delete(profileId)
    })
    this.revoking.set(profileId, task)
    return task
  }

  private startConnect(id: string): { gen: number; promise: Promise<SshRelayStatus> } {
    const gen = this.bumpGen(id)
    this.lastErrors.delete(id)
    const prev = this.connecting.get(id)?.task
    const task = (async (): Promise<SshRelayStatus> => {
      if (prev) {
        await prev.catch(() => undefined)
      }
      return this.connectInternal(id, gen)
    })()
    const entry = { task, gen }
    this.connecting.set(id, entry)
    const promise = task.finally(() => {
      if (this.connecting.get(id) === entry) {
        this.connecting.delete(id)
      }
    })
    return { gen, promise }
  }

  async connect(id: string): Promise<SshRelayStatus> {
    this.manuallyDisconnected.delete(id)
    this.clearRetry(id)
    const { gen, promise } = this.startConnect(id)
    try {
      const res = await promise
      if (this.connectGen.get(id) === gen) {
        this.clearRetry(id)
        this.lastErrors.delete(id)
      }
      return res
    } catch (err) {
      const code = typeof (err as { code?: unknown } | null)?.code === 'string' ? (err as { code: string }).code : undefined
      if (code !== 'E_TOKEN_REVOKED' && this.connectGen.get(id) === gen && this.profiles.some((p) => p.id === id)) {
        this.lastErrors.set(id, err instanceof Error ? err.message : String(err))
      }
      throw err
    }
  }

  private async connectOneAuto(id: string, expectedStopEpoch: number, resetBackoff: boolean): Promise<void> {
    if (this.stopEpoch !== expectedStopEpoch) return
    if (this.manuallyDisconnected.has(id) || this.active.has(id) || this.isConnectingCurrent(id)) return
    const profile = this.profiles.find((p) => p.id === id)
    if (!profile || !profile.autoConnect) return
    if (profile.deviceId && !this.tokenStoreFor(id).load()) return

    if (resetBackoff) this.clearRetry(id)
    else this.clearRetryTimer(id)

    const { gen, promise } = this.startConnect(id)
    try {
      await promise
      if (this.connectGen.get(id) === gen) {
        this.clearRetry(id)
        this.lastErrors.delete(id)
      }
    } catch (err) {
      const code = typeof (err as { code?: unknown } | null)?.code === 'string' ? (err as { code: string }).code : undefined
      const msg = err instanceof Error ? err.message : String(err)
      if (code !== 'E_TOKEN_REVOKED' && this.connectGen.get(id) === gen && this.profiles.some((p) => p.id === id)) {
        this.lastErrors.set(id, msg)
      }
      this.o.log?.('warn', 'auto-connect SSH relay failed', { id, host: profile.host, error: msg })
      this.scheduleAutoRetry(id, gen, expectedStopEpoch, err)
    }
  }

  private configKeyFor(
    profile: SshRelayProfile,
    customSpecs: readonly CustomAcpAgentConfig[],
    agentProfiles: readonly AgentProfileConfig[],
  ): string {
    return JSON.stringify({
      displayName: profile.displayName,
      host: profile.host,
      user: profile.user ?? '',
      port: profile.port ?? 22,
      identityFile: profile.identityFile ?? '',
      sshConfigPath: profile.sshConfigPath ?? '',
      agents: [...profile.agents].sort(),
      autoSync: this.o.getAutoSync?.() === true,
      customSpecs: [...customSpecs].sort((a, b) => a.id.localeCompare(b.id)),
      agentProfiles: [...agentProfiles].sort((a, b) => a.id.localeCompare(b.id)),
    })
  }

  private async connectInternal(id: string, gen: number): Promise<SshRelayStatus> {
    const isStale = () => this.connectGen.get(id) !== gen || !this.profiles.some((p) => p.id === id)
    const profile = this.profiles.find((p) => p.id === id)
    if (!profile) throw Object.assign(new Error(`Unknown SSH relay: ${id}`), { code: 'E_NOT_FOUND' })
    const hubUrl = this.o.getHubUrl()
    if (!hubUrl || !/^wss?:\/\//.test(hubUrl)) {
      throw Object.assign(new Error('Desktop device must be connected to a Hub before connecting a remote SSH relay'), { code: 'E_VALIDATION' })
    }

    const customSpecs = this.o.getCustomAcpSpecs?.() ?? []
    const agentProfiles = this.o.getAgentProfiles?.() ?? []
    const configKey = this.configKeyFor(profile, customSpecs, agentProfiles)
    const existing = this.active.get(id)
    if (existing) {
      const linkState = existing.node.link.state()
      const canReuse = existing.hubUrl === hubUrl
        && existing.configKey === configKey
        && existing.state !== 'error'
        && linkState !== 'stopped'
        && linkState !== 'revoked'
      if (canReuse) {
        // Preserve running remote sessions across transient disconnects or repeated connect() calls:
        // wake the existing DeviceNode link instead of tearing it down with `stopActive()`.
        existing.transport.invalidateWhichCache()
        existing.node.wake()
        existing.transport.wakePersistentProcesses()
        const onlineDeadline = Date.now() + 5_000
        while (!isStale() && this.active.get(id) === existing && existing.node.link.state() !== 'online' && existing.node.link.state() !== 'revoked' && Date.now() < onlineDeadline) {
          await new Promise((r) => setTimeout(r, 25))
        }
        if (this.active.get(id) === existing) {
          const curState = existing.node.link.state()
          if (curState === 'revoked') {
            await this.purgeProfileLocal(profile.id, 'revoked_during_reconnect', existing)
            throw Object.assign(new Error(`Remote relay device "${profile.displayName}" was revoked`), { code: 'E_TOKEN_REVOKED' })
          }
          existing.state = curState === 'online' ? 'online' : 'connecting'
        }
        return this.list().find((x) => x.id === id) ?? { ...profile, state: 'disconnected' }
      }
    }

    // Disconnect any previous instance cleanly first
    await this.stopActive(id)
    if (isStale()) {
      return this.list().find((x) => x.id === id) ?? { ...profile, state: 'disconnected' }
    }

    const transport = new SshTransport(this.toTarget(profile))
    const probed = await transport.probeHost(customSpecs, agentProfiles)
    if (isStale()) {
      await transport.closeControlMaster().catch(() => undefined)
      return this.list().find((x) => x.id === id) ?? { ...profile, state: 'disconnected' }
    }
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
    // Strictly honor the user's selected agents: never silently re-enable unselected installed agents.
    const effectiveIds = profile.agents.filter((aid) => installedIds.has(aid))

    const agentEntries: AgentEntry[] = effectiveIds.flatMap((aid): AgentEntry[] => {
      try {
        const acpSpec = getAcpAgentSpec(aid, customSpecs, agentProfiles)
        const isAntigravity = aid === 'antigravity' || acpSpec?.extendsId === 'antigravity'
        const hasExplicitAgyDataDir = Boolean(
          acpSpec?.env?.['AGY_APP_DATA_DIR']
          || acpSpec?.versionRules?.some((r) => Boolean(r.env?.['AGY_APP_DATA_DIR'])),
        )
        const adapter = createRegisteredAdapter(aid, {
          remote: transport,
          customSpecs,
          profiles: agentProfiles,
          ...(this.o.getAgentProfiles ? { reloadProfiles: () => this.o.getAgentProfiles!() } : {}),
          defaultCwd: probed.home!,
          ...(isAntigravity && probed.hasAntigravityDesktop && !hasExplicitAgyDataDir
            ? { env: { AGY_APP_DATA_DIR: 'antigravity' } }
            : {}),
        })
        return [{ id: aid, name: defaultAgentName(aid, customSpecs, agentProfiles), adapter }]
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (this.o.log) {
          this.o.log('warn', 'failed to initialize remote agent adapter', {
            relayId: profile.id,
            host: profile.host,
            agentId: aid,
            error: message,
          })
        } else {
          console.warn(`[ssh-relay-manager] failed to initialize adapter for agent "${aid}" on ${profile.host}: ${message}`)
        }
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
    let revokedDuringConnect = false
    let entry!: ActiveRelay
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
      remoteTransport: transport,
      remoteFs: createRemoteFsBridge(transport, remoteHome),
      remoteTerminals: new RemoteTerminalRegistry(transport),
      remoteDiscovery: createRemoteDiscoveryBridge(transport, remoteHome, effectiveIds),
      ...(this.o.getAutoSync?.() === true ? { discovery: { homeDir: remoteHome, autoSync: true } } : {}),
      remoteAttachments: createRemoteAttachmentStager(transport, remoteHome),
      nodeMeta: {
        transport: 'ssh-relay',
        sshHost: profile.host,
        ...(profile.user ? { sshUser: profile.user } : {}),
        ...(probed.hostname ? { remoteHostname: probed.hostname } : {}),
        remoteHome,
        ...(relayedBy ? { relayedBy } : {}),
      },
      onRevoked: () => {
        revokedDuringConnect = true
        void this.purgeProfileLocal(profile.id, 'node_auth_revoked', entry)
      },
      onWake: () => {
        transport.wakePersistentProcesses()
      },
      ...(this.o.log ? { log: this.o.log } : {}),
    })

    if (isStale()) {
      await node.stop().catch(() => undefined)
      await transport.closeControlMaster().catch(() => undefined)
      return this.list().find((x) => x.id === id) ?? { ...profile, state: 'disconnected' }
    }

    entry = { profileId: profile.id, hubUrl, configKey, transport, node, state: 'connecting' }
    this.active.set(profile.id, entry)

    try {
      // Pair if no credentials yet (or if Hub URL changed)
      const creds = store.load()
      if (!creds || creds.hubUrl !== hubUrl) {
        const code = await this.o.requestPairingCode(profile.displayName)
        if (isStale()) {
          if (this.active.get(profile.id) === entry) this.active.delete(profile.id)
          await node.stop().catch(() => undefined)
          await transport.closeControlMaster().catch(() => undefined)
          return this.list().find((x) => x.id === id) ?? { ...profile, state: 'disconnected' }
        }
        const paired = await node.link.pair(code)
        if (isStale()) {
          if (this.active.get(profile.id) === entry) this.active.delete(profile.id)
          await node.stop().catch(() => undefined)
          await transport.closeControlMaster().catch(() => undefined)
          try { store.clear() } catch { /* ignore */ }
          if (this.o.revokeDevice) await this.o.revokeDevice(paired.deviceId).catch(() => undefined)
          return this.list().find((x) => x.id === id) ?? { ...profile, state: 'disconnected' }
        }
        profile.deviceId = paired.deviceId
        this.saveProfiles()
      } else {
        profile.deviceId = creds.deviceId
        this.saveProfiles()
      }
      await node.start()
      // Wait briefly for the WebSocket handshake + core.hello so callers see honest 'online' immediately.
      const onlineDeadline = Date.now() + 5_000
      while (!revokedDuringConnect && !isStale() && node.link.state() !== 'online' && node.link.state() !== 'revoked' && Date.now() < onlineDeadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      if (revokedDuringConnect || node.link.state() === 'revoked') {
        await this.purgeProfileLocal(profile.id, 'revoked_during_connect', entry)
        throw Object.assign(new Error(`Remote relay device "${profile.displayName}" was revoked`), { code: 'E_TOKEN_REVOKED' })
      }
      if (isStale()) {
        if (this.active.get(profile.id) === entry) this.active.delete(profile.id)
        await node.stop().catch(() => undefined)
        await transport.closeControlMaster().catch(() => undefined)
        return this.list().find((x) => x.id === id) ?? { ...profile, state: 'disconnected' }
      }
      entry.state = node.link.state() === 'online' ? 'online' : 'connecting'
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== 'E_TOKEN_REVOKED') {
        entry.state = 'error'
        entry.error = err instanceof Error ? err.message : String(err)
        await node.stop().catch(() => undefined)
        await transport.closeControlMaster().catch(() => undefined)
        if (this.active.get(profile.id) === entry) this.active.delete(profile.id)
      }
      throw err
    }

    return this.list().find((x) => x.id === id)!
  }

  /**
   * Remove a single agent from a relayed SSH host, reset its discovery watermark,
   * and immediately reconnect if the relay is active so the Hub drops the agent from `node.hello`.
   */
  async disconnectAgent(id: string, agentId: string): Promise<SshRelayStatus> {
    const cleanAgentId = typeof agentId === 'string' ? agentId.trim() : ''
    if (!cleanAgentId) throw Object.assign(new Error('Invalid agentId'), { code: 'E_VALIDATION' })
    const profile = this.profiles.find((p) => p.id === id)
    if (!profile) throw Object.assign(new Error(`Unknown SSH relay: ${id}`), { code: 'E_NOT_FOUND' })
    const wasActive = this.active.has(id) || this.isConnectingCurrent(id)
    const hasAgent = profile.agents.includes(cleanAgentId)
    if (!hasAgent && !wasActive) {
      throw Object.assign(new Error(`Agent "${cleanAgentId}" is not connected on SSH relay "${id}"`), { code: 'E_NOT_CONNECTED' })
    }
    if (hasAgent) {
      this.update(id, { agents: profile.agents.filter((aid) => aid !== cleanAgentId) })
    } else {
      this.resetRelayDiscoveryAgents(id, [cleanAgentId])
    }
    if (wasActive) {
      return this.connect(id)
    }
    return this.list().find((x) => x.id === id)!
  }

  async disconnect(id: string): Promise<SshRelayStatus | undefined> {
    this.manuallyDisconnected.add(id)
    this.clearRetry(id)
    this.lastErrors.delete(id)
    this.bumpGen(id)
    await this.stopActive(id)
    return this.list().find((x) => x.id === id)
  }

  async remove(id: string): Promise<{ removed: boolean }> {
    this.manuallyDisconnected.delete(id)
    this.clearRetry(id)
    this.lastErrors.delete(id)
    this.bumpGen(id)
    await this.stopActive(id)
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

  /** Remove any local SSH relay profile(s) bound to a Hub `deviceId` (e.g. when revoked from Settings > Devices). */
  async removeByDeviceId(deviceId: string): Promise<{ removed: boolean; id?: string }> {
    const cleanId = typeof deviceId === 'string' ? deviceId.trim() : ''
    if (!cleanId) return { removed: false }
    const matches = this.profiles.filter((p) => {
      const storedId = this.tokenStoreFor(p.id).load()?.deviceId
      return p.deviceId === cleanId || storedId === cleanId
    })
    if (matches.length === 0) return { removed: false }
    let removedAny = false
    for (const m of matches) {
      const res = await this.remove(m.id)
      if (res.removed) removedAny = true
    }
    return removedAny ? { removed: true, id: matches[0]!.id } : { removed: false }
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
      this.manuallyDisconnected.delete(dup.id)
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

  /**
   * Connect all profiles marked `autoConnect: true` in the background (errors logged, never fatal).
   * Transient SSH/network failures automatically schedule exponential backoff retries so a brief
   * DNS/VPN hiccup on boot or update never leaves a configured remote host permanently offline.
   */
  async connectAuto(): Promise<void> {
    if (this.connectAutoInFlight) {
      this.connectAutoQueued = true
      return this.connectAutoInFlight
    }
    const expectedStopEpoch = this.stopEpoch
    const task = (async () => {
      do {
        this.connectAutoQueued = false
        await this.consolidateDuplicates().catch(() => undefined)
        if (this.stopEpoch !== expectedStopEpoch) return
        const revokedIds = this.o.getRevokedDeviceIds
          ? await this.o.getRevokedDeviceIds().catch(() => new Set<string>())
          : new Set<string>()
        if (this.stopEpoch !== expectedStopEpoch) return
        if (revokedIds.size > 0) {
          const toPurge = this.profiles.filter((p) => {
            const devId = p.deviceId ?? this.tokenStoreFor(p.id).load()?.deviceId
            return Boolean(devId && revokedIds.has(devId))
          })
          for (const p of toPurge) {
            await this.purgeProfileLocal(p.id, 'revoked_on_hub_before_boot')
          }
        }
        if (this.stopEpoch !== expectedStopEpoch) return
        const currentHubUrl = this.o.getHubUrl()?.trim()
        const toStart: SshRelayProfile[] = []
        const inFlightTasks: Promise<unknown>[] = []
        let disabledAny = false
        for (const p of [...this.profiles]) {
          if (!p.autoConnect || this.manuallyDisconnected.has(p.id)) continue
          const act = this.active.get(p.id)
          if (act) {
            const hubChanged = Boolean(currentHubUrl && act.hubUrl !== currentHubUrl)
            const linkState = act.node.link.state()
            if (hubChanged || act.state === 'error' || linkState === 'stopped') {
              // Hub switched (e.g. Local -> Remote migration) or relay link dropped permanently:
              // cleanly tear down the stale relay so connectInternal can re-pair/reconnect to currentHubUrl.
              this.bumpGen(p.id)
              await this.stopActive(p.id)
              if (this.stopEpoch !== expectedStopEpoch) return
            } else if (linkState === 'online') {
              continue
            } else if (this.isConnectingCurrent(p.id)) {
              const cur = this.connecting.get(p.id)
              if (cur) inFlightTasks.push(cur.task)
              continue
            } else {
              // Active relay link is transiently reconnecting (`backoff` / `connecting` / `idle`):
              // wake it in place without stopping its DeviceNode so running remote sessions continue uninterrupted.
              act.node.wake()
              act.transport.wakePersistentProcesses()
              continue
            }
          } else if (this.isConnectingCurrent(p.id)) {
            const cur = this.connecting.get(p.id)
            if (cur) inFlightTasks.push(cur.task)
            continue
          }
          const creds = this.tokenStoreFor(p.id).load()
          // Never silently re-pair a previously paired relay whose token was wiped (e.g. revoked on an older version).
          if (p.deviceId && !creds) {
            p.autoConnect = false
            disabledAny = true
            this.clearRetry(p.id)
            this.o.log?.('warn', 'skipping auto-connect for SSH relay with missing token (previously paired/revoked)', {
              id: p.id,
              host: p.host,
              deviceId: p.deviceId,
            })
            continue
          }
          toStart.push(p)
        }
        if (disabledAny) this.saveProfiles()
        await Promise.allSettled([
          ...inFlightTasks,
          ...toStart.map((p) => this.connectOneAuto(p.id, expectedStopEpoch, true)),
        ])
      } while (this.connectAutoQueued && this.stopEpoch === expectedStopEpoch)
    })().finally(() => {
      if (this.connectAutoInFlight === task) this.connectAutoInFlight = undefined
    })
    this.connectAutoInFlight = task
    return task
  }

  /**
   * Return the active in-process relayed `DeviceNode` for a Hub `deviceId` hosted by this desktop's `SshRelayManager`.
   * Strictly verifies the relay is active (not disconnected/error/revoked) and bound to the current Hub URL so the
   * desktop loopback gateway can execute read-only file/directory & workspace operations directly over local `ssh -T`
   * without round-tripping through a remote Cloud Hub.
   */
  getDirectNode(deviceId: string): DeviceNode | undefined {
    const cleanId = typeof deviceId === 'string' ? deviceId.trim() : ''
    if (!cleanId) return undefined
    const profile = this.profiles.find((p) => {
      if (p.deviceId === cleanId) return true
      return this.tokenStoreFor(p.id).load()?.deviceId === cleanId
    })
    if (!profile) return undefined
    const act = this.active.get(profile.id)
    if (!act || act.state === 'error') return undefined
    const linkState = act.node.link.state()
    if (linkState === 'idle' || linkState === 'stopped' || linkState === 'revoked') return undefined
    const currentHubUrl = this.o.getHubUrl()?.trim()
    if (currentHubUrl && act.hubUrl !== currentHubUrl) return undefined
    return act.node
  }

  /**
   * Resolve local direct `ssh -tt` spawn parameters for a Hub `deviceId` hosted by this desktop's `SshRelayManager`.
   * Allows the local Electron desktop renderer to open a zero-hop IPC PTY directly to the remote SSH host
   * instead of round-tripping Renderer -> Cloud Hub HTTP polling -> Device WS -> local `ssh -tt`.
   */
  resolveTerminalTarget(deviceId: string, requestedCwd?: string): SshRelayTerminalTarget | undefined {
    const cleanId = typeof deviceId === 'string' ? deviceId.trim() : ''
    if (!cleanId) return undefined
    const profile = this.profiles.find((p) => {
      if (p.deviceId === cleanId) return true
      return this.tokenStoreFor(p.id).load()?.deviceId === cleanId
    })
    if (!profile) return undefined
    const currentHubUrl = this.o.getHubUrl()?.trim()
    const act = this.active.get(profile.id)
    if (act) {
      const linkState = act.node.link.state()
      if (act.state === 'error' || linkState === 'stopped' || linkState === 'revoked') return undefined
      if (currentHubUrl && act.hubUrl !== currentHubUrl) return undefined
    } else {
      if (this.manuallyDisconnected.has(profile.id) || !profile.autoConnect) return undefined
      const creds = this.tokenStoreFor(profile.id).load()
      if (!creds || creds.deviceId !== cleanId) return undefined
      if (currentHubUrl && creds.hubUrl !== currentHubUrl) return undefined
    }
    const target = act ? act.transport.target : this.toTarget(profile)
    const remoteHome = profile.lastProbe?.home?.trim()
    const cleanHome = remoteHome && remoteHome.startsWith('/') && !/[\r\n\0]/.test(remoteHome) ? remoteHome : undefined
    let resolvedCwd = cleanHome
    if (typeof requestedCwd === 'string') {
      const trimmed = requestedCwd.trim()
      if (trimmed && !/[\r\n\0]/.test(trimmed) && !trimmed.split('/').includes('..')) {
        if (trimmed === '~' && cleanHome) {
          resolvedCwd = cleanHome
        } else if (trimmed.startsWith('~/') && cleanHome) {
          resolvedCwd = `${cleanHome.replace(/\/+$/, '')}/${trimmed.slice(2)}`
        } else if (trimmed.startsWith('/')) {
          resolvedCwd = trimmed
        }
      }
    }
    const extraDirs = act?.transport.learnedRemoteDirs() ?? []
    const effectiveCwd = resolvedCwd ?? '.'
    const remoteCmd = buildRemoteTerminalCommand(effectiveCwd, extraDirs)
    const sshArgs = [...buildSshBaseArgs(target, { tty: true }), sshDestination(target), remoteCmd]
    return {
      profileId: profile.id,
      deviceId: cleanId,
      host: target.host,
      displayName: profile.displayName,
      sshBinary: target.sshBinary ?? 'ssh',
      sshArgs,
      cwd: effectiveCwd,
      shell: `ssh:${target.host}`,
    }
  }

  /** Invalidate cached remote `which` binary lookups on one or all active SSH relay transports (e.g. on forced recheck). */
  invalidateWhichCaches(id?: string): void {
    if (id !== undefined) {
      this.active.get(id)?.transport.invalidateWhichCache()
      return
    }
    for (const relay of this.active.values()) {
      relay.transport.invalidateWhichCache()
    }
  }

  /** Wake all active relayed device links after OS sleep/resume and immediately retry any pending auto-connect relays. */
  wakeAll(opts?: { force?: boolean }): void {
    const currentHubUrl = this.o.getHubUrl()?.trim()
    let hasStaleHub = false
    for (const relay of this.active.values()) {
      if (currentHubUrl && relay.hubUrl !== currentHubUrl) {
        hasStaleHub = true
      } else {
        if (opts?.force) relay.transport.invalidateWhichCache()
        relay.node.wake(opts)
        relay.transport.wakePersistentProcesses()
      }
    }
    const hasInactiveAuto = hasStaleHub || this.profiles.some(
      (p) => p.autoConnect && !this.manuallyDisconnected.has(p.id) && !this.active.has(p.id) && !this.isConnectingCurrent(p.id),
    )
    if (hasInactiveAuto) {
      this.clearAllRetries()
      void this.connectAuto().catch(() => undefined)
    }
  }

  async stopAll(): Promise<void> {
    this.stopEpoch++
    this.clearAllRetries()
    this.lastErrors.clear()
    this.manuallyDisconnected.clear()
    const ids = [...new Set([...this.active.keys(), ...this.connecting.keys(), ...this.profiles.map((p) => p.id)])]
    await Promise.all(
      ids.map(async (id) => {
        this.bumpGen(id)
        await this.stopActive(id)
      }),
    )
  }
}
