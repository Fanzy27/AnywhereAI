/**
 * Desktop-facing manager: lazy-starts the device node + optional DSH host from resolved locations, exposes a tiny typed API
 * the Electron main process maps to `aa.device.*` / `aa.storage.*` IPC. No Electron import here. Own work.
 */
import { join } from 'node:path'
import { hostname } from 'node:os'
import { mkdirSync } from 'node:fs'
import { z } from 'zod'
import { ProtocolError,type DeviceInfo,type ParamsOf } from '@anywhereai/protocol'
import { DeviceNode, type DeviceNodeOptions } from './node.ts'
import { buildDeviceTools } from './tools.ts'
import { createStorageService, type StorageService } from './storage.ts'
import { fileTokenStore } from './link/token-store.ts'
import { createClaudeAdapter } from './adapters/claude.ts'
import type { StoredCredentials, TokenStore } from './link/token-store.ts'
import { createCodexAdapter } from './adapters/codex.ts'
import { VaultReplica } from './vault-replica.ts'
import { DshHost, type DshHostOptions } from './dsh/host.ts'
import { readJsonFile, writeFileAtomic } from './fsutil.ts'
import { readLocationsFile } from './locations/store.ts'
import { DiscoveryBaselineStore } from './discovery/baseline.ts'

export const PairInputSchema = z.object({ code: z.string().min(8).max(512), hubUrl: z.string().url().max(2048).optional() })
const HubFile = z.object({ hubUrl: z.string() })
const isWs = (u: string): boolean => /^wss?:\/\//.test(u)

export interface ManagerOptions {
  userDataDir: string
  programDir?: string
  appVersion: string
  platform: NodeJS.Platform
  homeDir?: string
  env?: Readonly<Record<string, string | undefined>>
  /** Explicit discovery roots (opt-in, never default). Accepts a thunk so runtime preferences stay fresh across restarts. */
  discovery?: DeviceNodeOptions['discovery'] | (() => DeviceNodeOptions['discovery'])
  /** DSH install (optional capability). Absent = capability not advertised. */
  dsh?: Omit<DshHostOptions, 'dataDir' | 'workspaceDir'>
  /** Overrides for tests. */
  agents?: DeviceNodeOptions['agents']
  log?: DeviceNodeOptions['log']
  /** Desktop supplies encrypted credentials and the explicitly selected registered adapters. */
  credentialStore?: TokenStore
  configuredAgents?: () => DeviceNodeOptions['agents']
  /** Bot runtime host (e.g. desktop Local Edition's embedded Chief DSH). Accepts a thunk so mode switches stay accurate across restarts. */
  botHost?: DeviceNodeOptions['botHost'] | (() => DeviceNodeOptions['botHost'])
  /** Extra MCP sync consumer (e.g. desktop Local Edition's embedded Chief DSH channel). */
  onMcpSync?: DeviceNodeOptions['onMcpSync']
  /** Invoked when the Hub revokes this device's token (`node.auth.revoked` or `E_TOKEN_REVOKED` on hello). */
  onRevoked?: DeviceNodeOptions['onRevoked']
  /** Extra capabilities advertised in `node.hello.meta.capabilities` (thunk supported for mode switches). */
  capabilities?: string[] | (() => string[] | undefined)
  /** Extra non-secret metadata merged into `node.hello.meta` (e.g. hashed `machineFingerprint`). */
  nodeMeta?: DeviceNodeOptions['nodeMeta'] | (() => DeviceNodeOptions['nodeMeta'])
  /** Ordinary Markdown library replica. Only token getters cross this seam. */
  /** `enabled` returning false skips the replica: in desktop local mode Core itself mirrors the same vault directory,
   * and a second mirror bootstrapped from another hub's state would delete files that Core never imported. */
  vaultSync?: { enabled?:()=>boolean; clientToken?:()=>string|undefined; canUpload?:(path:string)=>boolean; onState?: (s:{state:string;documents:number;conflicts:number;error?:string})=>void }
}

export interface DeviceStatus { state: string; paired: boolean; deviceId?: string; hubUrl?: string; dsh: { available: boolean; state: string }; node: boolean }

export function createDeviceManager(o: ManagerOptions) {
  const storage: StorageService = createStorageService({ userDataDir: o.userDataDir, ...(o.homeDir ? { homeDir: o.homeDir } : {}), ...(o.programDir ? { programDir: o.programDir } : {}), ...(o.env ? { env: o.env } : {}) })
  let node: DeviceNode | undefined
  let dsh: DshHost | undefined
  let replica: VaultReplica | undefined
  let replicaStarting: Promise<void> | undefined
  let revoked = false
  const stateDir = (): string => { const d = join(storage.resolve().home.path, 'node'); mkdirSync(d, { recursive: true }); return d }
  const tokenFile = (): string => join(stateDir(), 'device-token.json')
  const credentials = (): TokenStore => o.credentialStore ?? fileTokenStore(tokenFile())
  const hubFile = (): string => join(stateDir(), 'hub.json')
  const hubUrl = (): string | undefined => o.env?.AA_HUB_URL ?? HubFile.safeParse(readJsonFile(hubFile())).data?.hubUrl

  function build(url: string): DeviceNode {
    revoked = false
    const locations = storage.resolve()
    const device: Omit<DeviceInfo, 'id'> = { name: hostname().slice(0, 100), platform: o.platform === 'darwin' ? 'macos' : o.platform === 'win32' ? 'windows' : 'linux', os: { name: o.platform }, app: { name: 'AnywhereAI', version: o.appVersion } }
    const agents = o.configuredAgents?.() ?? o.agents ?? [
      { id: 'claude', name: 'Claude Code', adapter: createClaudeAdapter({ command: 'claude' }) },
      { id: 'codex', name: 'Codex', adapter: createCodexAdapter({ command: 'codex' }) },
    ]
    const homeDir = o.homeDir ?? locations.home.path
    const resolvedDiscovery = typeof o.discovery === 'function' ? o.discovery() : o.discovery
    const resolvedNodeMeta = typeof o.nodeMeta === 'function' ? o.nodeMeta() : o.nodeMeta
    const resolvedBotHost = typeof o.botHost === 'function' ? o.botHost() : o.botHost
    const extraCapabilities = typeof o.capabilities === 'function' ? o.capabilities() : o.capabilities
    const capabilities = [...new Set([...(o.dsh ? ['dsh-host'] : []), ...(extraCapabilities ?? [])])]
    return new DeviceNode({
      hubUrl: url, stateDir: stateDir(), locations, homeDir, store: credentials(), device, agents,
      // The desktop device node is the only place the Super Agent can touch this computer: it declares the minimum
      // read/act tool set here (the hub still checks the declaration and the node re-validates every path).
      tools: buildDeviceTools({ locations, homeDir, ...(o.env ? { env: o.env } : {}) }),
      ...(resolvedBotHost ? { botHost: resolvedBotHost } : {}),
      ...(resolvedDiscovery ? { discovery: resolvedDiscovery } : {}), ...(resolvedNodeMeta ? { nodeMeta: resolvedNodeMeta } : {}), capabilities, ...(o.log ? { log: o.log } : {}),
      onMcpSync: async (payload) => {
        await dsh?.sendMcpSync(payload)
        await o.onMcpSync?.(payload)
      },
      onRevoked: () => {
        revoked = true
        const pendingStart = replicaStarting
        const activeReplica = replica
        replica = undefined
        const stopActive = () => {
          if (activeReplica) void activeReplica.stop().catch(() => undefined)
        }
        if (pendingStart) {
          void pendingStart.finally(stopActive)
        } else {
          stopActive()
        }
        o.onRevoked?.()
      },
    })
  }

  return {
    storage,
    status(): DeviceStatus {
      const creds: StoredCredentials | undefined = credentials().load()
      return { state: node?.link.state() ?? 'stopped', paired: creds !== undefined, ...(creds ? { deviceId: creds.deviceId } : {}), ...(hubUrl() ? { hubUrl: hubUrl() } : {}), dsh: { available: o.dsh !== undefined, state: dsh?.state() ?? 'stopped' }, node: node !== undefined } as DeviceStatus
    },
    /** Pair with a one-time code. Hub URL must be ws:// or wss://. */
    async pair(input: unknown): Promise<{ deviceId: string; deviceToken: string }> {
      const p = PairInputSchema.parse(input)
      const url = p.hubUrl ?? hubUrl()
      if (url === undefined || !isWs(url)) throw new Error('a ws:// or wss:// hub URL is required')
      const n = node ?? build(url)
      const r = await n.link.pair(p.code)
      writeFileAtomic(hubFile(), JSON.stringify({ hubUrl: url }))
      node = n
      return { deviceId: r.deviceId, deviceToken: r.deviceToken }
    },
    /** Adopt credentials issued by the hub's connection-code exchange (desktop `joinRemote`): token already exists. */
    async adoptDevice(input: { hubUrl: string; deviceId: string; deviceToken: string }): Promise<DeviceStatus> {
      if (!isWs(input.hubUrl)) throw new Error('a ws:// or wss:// hub URL is required')
      await replicaStarting?.catch(() => undefined)
      const prevReplica = replica
      replica = undefined
      await prevReplica?.stop()
      await node?.stop()
      node = undefined
      credentials().save({ deviceId: input.deviceId, deviceToken: input.deviceToken, hubUrl: input.hubUrl })
      writeFileAtomic(hubFile(), JSON.stringify({ hubUrl: input.hubUrl }))
      node = build(input.hubUrl)
      return this.status()
    },
    /** Lazy start: only when asked (and paired). */
    async start(): Promise<DeviceStatus> {
      const url = hubUrl()
      if (url === undefined || !isWs(url)) throw new Error('not configured: pair with a hub first')
      node ??= build(url)
      await node.start()
      if (o.vaultSync && o.vaultSync.enabled?.() !== false && !replica && !revoked && node.link.state() !== 'revoked') {
        const l = storage.resolve()
        const base = new URL(url)
        base.protocol = base.protocol === 'wss:' ? 'https:' : 'http:'
        base.pathname = ''
        base.search = ''
        base.hash = ''
        const created = new VaultReplica({
          root: l.vault.path,
          stateDir: stateDir(),
          hubUrl: base.toString().replace(/\/$/, ''),
          token: () => credentials().load()?.deviceToken,
          clientToken: o.vaultSync.clientToken,
          isAgentActive: () => node?.hasActiveAgentWork() ?? false,
          canUpload: o.vaultSync.canUpload,
          onState: o.vaultSync.onState,
        })
        replica = created
        const starting = created.start()
        replicaStarting = starting
        try {
          await starting
        } finally {
          if (replicaStarting === starting) replicaStarting = undefined
        }
        if (revoked || node?.link.state() === 'revoked' || replica !== created) {
          if (replica === created) replica = undefined
          await created.stop().catch(() => undefined)
        }
      }
      return this.status()
    },
    async stop(): Promise<DeviceStatus> {
      await replicaStarting?.catch(() => undefined)
      const prevReplica = replica
      replica = undefined
      await prevReplica?.stop()
      await node?.stop()
      node = undefined
      await dsh?.stop()
      dsh = undefined
      return this.status()
    },
    /** Wake the active device link after OS sleep/resume. */
    wake(): void { node?.wake() },
    async dshStart(): Promise<DeviceStatus> {
      if (o.dsh === undefined) throw new Error('DSH host is not installed in this build')
      const l = storage.resolve()
      dsh ??= new DshHost({ ...o.dsh, dataDir: l.home.path, workspaceDir: l.workspace.path })
      await dsh.start()
      const cachedSync = node?.getLatestMcpSync()
      if (cachedSync) {
        await dsh.sendMcpSync(cachedSync).catch((err) => {
          o.log?.('warn', 'failed to replay cached MCP sync on DSH start', { error: err instanceof Error ? err.message : String(err) })
        })
      }
      return this.status()
    },
    async dshStop(): Promise<DeviceStatus> { await dsh?.stop(); return this.status() },
    async observeVault(input: ParamsOf<'core.vault.observe'>):Promise<unknown> { if(!node)throw new ProtocolError('E_DEVICE_OFFLINE','device is not started');replica?.claimAgentWrites(input.writes);return node.link.request('core.vault.observe',input) },
    getLatestMcpSync() { return node?.getLatestMcpSync() },
    async refreshAgents(): Promise<void> {
      if (!node) return
      await node.refreshAgents({ incremental: true })
      if (node.link.state() === 'online') {
        await node.link.request('core.node.update', { node: node.buildHello() }).catch(() => undefined)
      }
    },
    async health(): Promise<{ node: string; dsh: boolean | null }> { return { node: node?.link.state() ?? 'stopped', dsh: dsh ? (await dsh.health()).ok : null } },
    /** Pause node + DSH around a data move (data-locations §4), then restart if it was running. */
    async moveStorage(input: unknown): Promise<unknown> {
      const wasRunning = node !== undefined, hadDsh = dsh?.state() === 'ready'
      await this.stop()
      try { return await storage.move(input) } finally { if (wasRunning) await this.start().catch(() => undefined); if (hadDsh) await this.dshStart().catch(() => undefined) }
    },
    /** Forget an agent's discovery baseline watermark on disconnect so reconnecting does not auto-import sessions created while disconnected. */
    resetDiscoveryAgent(agentId: string): boolean {
      if (!agentId) return false
      if (node !== undefined) return node.discoveryBaseline.resetAgent(agentId)
      return new DiscoveryBaselineStore(join(stateDir(), 'discovery-baseline.json')).resetAgent(agentId)
    },
    locationsFile: () => readLocationsFile(o.userDataDir),
  }
}
export type DeviceManager = ReturnType<typeof createDeviceManager>
