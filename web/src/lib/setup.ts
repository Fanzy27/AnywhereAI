/** First-run orchestration. Reuses the real hub client, document pipeline and starter packs. Own work. */
import { HubClient, ApiError } from './api/client'
import { createHttpBackend } from './api/docBackend'
import { normalizeHubUrl, type HubConfig } from './api/hub'
import { type PackId } from './presets'
import { setupDocuments, initializeSetupDocs, isSystemBootstrapDoc } from './setupDocs'
export { isSystemBootstrapDoc }
import type { Lang } from '../data/types'

export interface AcpInteropInfo {
  exportToDesktop: 'native' | 'mirror' | 'cli_only'
  importFromDesktop: boolean
  storeLabel?: string
}
export interface CustomAcpAgentConfig {
  id: string
  name: string
  command: string
  args: string[]
  env?: Record<string, string>
  loginHint?: string
}
export interface InteropPrefs {
  autoSync: boolean
  mirrorCodexToDesktop: boolean
  paths: {
    claudeRoot: string
    codexCliHome: string
    codexDesktopHome: string
    dualCodexHome: boolean
    antigravityDesktopHome?: string
    antigravityDesktopExists?: boolean
  }
}
export interface RemoteProbedAgent {
  id: string
  name: string
  command: string
  transport: 'sdk' | 'app-server' | 'acp' | 'cli'
  installed: boolean
  path?: string
  version?: string
  custom?: boolean
}
export interface RemoteHostProbeResult {
  ok: boolean
  host: string
  hostname?: string
  platform: 'linux' | 'macos' | 'windows'
  osName?: string
  arch?: string
  home?: string
  defaultCwd?: string
  agents: RemoteProbedAgent[]
  latencyMs: number
  error?: string
}
export interface SshRelayStatus {
  id: string
  displayName: string
  host: string
  user?: string
  port?: number
  identityFile?: string
  sshConfigPath?: string
  agents: string[]
  autoConnect: boolean
  deviceId?: string
  state: 'disconnected' | 'connecting' | 'online' | 'error'
  error?: string
  relayedBy?: string
  lastProbe?: {
    at: number
    hostname?: string
    platform: 'linux' | 'macos' | 'windows'
    osName?: string
    arch?: string
    home?: string
    agents: RemoteProbedAgent[]
  }
}
export interface ScanAgent {
  id: string
  name: string
  installed: boolean
  path?: string
  version?: string
  error?: string
  selected?: boolean
  configured?: boolean
  readiness?: 'ready' | 'needs_login' | 'unavailable'
  transport?: 'acp' | 'cli' | 'sdk' | 'app-server'
  command?: string
  args?: string[]
  custom?: boolean
  loginHint?: string
  installHint?: string
  interop?: AcpInteropInfo
}
export interface ModelInput { protocol: 'anthropic' | 'openai'; url: string; key?: string; model: string; models?: string[]; skipAutoLocal?: boolean }
export interface ManagedServerInfo {
  authMode?: 'alias' | 'keyFile' | 'keyPaste' | 'password'
  sshAlias?: string
  host?: string
  user?: string
  port?: number
  keyPath?: string
  domain?: string
  tlsMode?: string
  serviceManager?: 'systemd' | 'supervisor'
  containerType?: 'none' | 'docker' | 'podman' | 'wsl' | 'container'
  isIntranet?: boolean
  listenPort?: number
  url?: string
  updatedAt?: number
}
export type BootstrapAgentMode = 'install-remote' | 'manage-server' | 'setup-local'
export type BootstrapProgressStatus = 'running' | 'done' | 'error' | 'paused'
export type BootstrapAgentEvent =
  | { sessionId: string; type: 'thinking'; active: boolean }
  | { sessionId: string; type: 'assistant_message'; text: string }
  | { sessionId: string; type: 'tool_start'; tool: string; detail?: string }
  | { sessionId: string; type: 'tool_done'; tool: string; ok: boolean; aborted?: boolean; summary?: string; error?: string }
  | {
      sessionId: string
      type: 'progress'
      phase?: ServerProvisionProgress['phase'] | 'done'
      step?: number
      totalSteps?: number
      percent?: number
      status?: BootstrapProgressStatus
      messageKey?: string
      label?: string
      logLine?: string
      resetLogs?: boolean
      clear?: boolean
    }
  | { sessionId: string; type: 'aborted' }
  | { sessionId: string; type: 'secret_card'; requestId: string; hostLabel: string; user: string; fields: ('password' | 'sudoPassword' | 'passphrase' | 'keyPaste')[]; reason?: string }
  | { sessionId: string; type: 'confirm_card'; requestId: string; target: string; tlsSummary: string; actions: string[]; warnings?: string[] }
  | {
      sessionId: string
      type: 'connected_card'
      mode: 'remote' | 'local'
      url: string
      hub?: HubConfig
      deviceId?: string
      clientCode?: string
      deepLink?: string
      tlsMode?: string
      chiefSynced?: boolean
      chiefOnline?: boolean
      chiefStatus?: 'online' | 'activating' | 'awaiting_model' | 'sync_failed'
      serviceManager?: 'systemd' | 'supervisor'
      containerType?: 'none' | 'docker' | 'podman' | 'wsl' | 'container'
      isIntranet?: boolean
      listenHost?: string
      listenPort?: number
      manageCommand?: string
      logPath?: string
      codeCommand?: string
      notices?: string[]
    }
  | { sessionId: string; type: 'error'; message: string }
export interface GatewayModelEntry { id: string; name?: string }
export interface SshHostEntry { alias: string; hostName: string; user?: string; port?: number; identityFile?: string; hasProxy?: boolean; source: string }
export interface ServerSshAuthInput {
  authMode?: 'alias' | 'keyFile' | 'keyPaste' | 'password'
  host?: string
  sshAlias?: string
  user?: string
  port?: number
  keyPath?: string
  keyContent?: string
  passphrase?: string
  password?: string
  sudoPassword?: string
  domain?: string
  tunnel?: 'none' | 'tailscale' | 'cloudflare'
  publicUrl?: string
  mirror?: string
  noTls?: boolean
  lan?: boolean
  intranet?: boolean
  servicePort?: number
  advertiseHost?: string
  installerUrl?: string
  bundleUrl?: string
  confirmed?: boolean
}
export interface ServerPlannedAction {
  id: 'install_runtime' | 'systemd_service' | 'supervisor_service' | 'data_dir' | 'install_caddy' | 'edit_caddyfile' | 'intranet_http'
  severity: 'install' | 'modify' | 'destructive'
  target: string
  params?: Record<string, unknown>
}
export interface ServerProbeResult {
  ok: true
  target: string
  authMode: 'alias' | 'keyFile' | 'keyPaste' | 'password'
  domain?: string
  hostKey: {
    status: 'known' | 'new' | 'changed' | 'unknown'
    host: string
    port: number
    fingerprint?: string
    knownFingerprint?: string
    keyType?: string
    viaProxy?: boolean
    resetCommand?: string
  }
  system: {
    os: string
    distro: string
    arch: string
    archSupported: boolean
    memMb: number
    diskFreeMb: number
    hasSystemd: boolean
    serviceManager?: 'systemd' | 'supervisor'
    containerType?: 'none' | 'docker' | 'podman' | 'wsl' | 'container'
    isContainer?: boolean
    pid1?: string
    hasCurl: boolean
    hasTar: boolean
    hasXz: boolean
  }
  network?: {
    isIntranet: boolean
    detectedIntranet: boolean
    targetHost: string
    targetIp?: string
    localIps: string[]
    hostname?: string
    viaProxy: boolean
    recommendedAccessMode: 'domain-https' | 'public-ip-https' | 'intranet-http' | 'tunnel'
    listenPort: number
    advertiseHost?: string
  }
  access: {
    user: string
    isRoot: boolean
    sudoMode: 'root' | 'nopasswd' | 'password_verified' | 'password_needed' | 'password_invalid' | 'none'
  }
  existingInstall: {
    installed: boolean
    hasService: boolean
    serviceActive: boolean
    hasDataDir: boolean
    hasCaddy: boolean
    hasCaddyfile: boolean
  }
  firewall: {
    tool: string
    active: boolean
    portsNeeded: number[]
  }
  blockers: string[]
  warnings: string[]
  plannedActions: ServerPlannedAction[]
}
export interface ServerProvisionProgress {
  phase: 'ssh' | 'download' | 'install' | 'tls' | 'verify'
  step: number
  totalSteps: number
  percent: number
  messageKey: string
  logLine?: string
}
export interface ServerProvisionResult {
  ok: true
  url: string
  deviceCode: string
  clientCode: string
  deepLink?: string
  tlsMode?: string
  tlsWarning?: string
  chiefInstalled?: boolean
  serviceManager?: 'systemd' | 'supervisor'
  containerType?: 'none' | 'docker' | 'podman' | 'wsl' | 'container'
  isIntranet?: boolean
  listenHost?: string
  listenPort?: number
  manageCommand?: string
  logPath?: string
  codeCommand?: string
  notices?: string[]
  dataDir?: string
  installRoot?: string
  healthCheck?: {
    reachable: boolean
    remoteHealthy: boolean
    checkedUrl: string
    latencyMs?: number
    status?: number
    reason?: string
    intranetPortBlocked?: boolean
    tunnelCommand?: string
    tunnelUrl?: string
  }
}
export interface SetupStatus {
  mode?: 'local' | 'remote'
  hub?: HubConfig
  deviceId?: string
  /** Public hub URL (remote mode target); absent in browser/local mode. */
  serverUrl?: string
  managedServer?: ManagedServerInfo
  agents?: ScanAgent[]
  sshKeys?: string[]
  sshHosts?: SshHostEntry[]
  model?: { protocol: string; wireApi?: string; url: string; model: string; models?: string[]; configured: boolean }
}
export interface SetupErrorDetail { message: string; code?: string; phase?: string; detail?: string }
export type SetupResult<T> = { ok: true; value: T } | { ok: false; error: SetupErrorDetail }
export interface SetupBridge {
  status(): Promise<SetupResult<SetupStatus>>
  /** Fully disconnect desktop from current local/remote server (stops node/core & clears saved hub credentials while preserving saved Model API). */
  disconnect?(): Promise<SetupResult<{ disconnected: true }>>
  startLocal(): Promise<SetupResult<{ hub: HubConfig; deviceId?: string }>>
  connectRemote(input: { url: string; clientToken: string; pairingCode?: string; allowInsecureHttp?: boolean }): Promise<SetupResult<{ hub: HubConfig; deviceId?: string }>>
  scanAgents(): Promise<SetupResult<ScanAgent[]>>
  scanSshHosts?(): Promise<SetupResult<SshHostEntry[]>>
  configureModel(input: ModelInput): Promise<SetupResult<{ latencyMs: number; models?: string[]; wireApi?: string; url?: string }>>
  syncModelToServer?(): Promise<SetupResult<{ synced: boolean; reason?: string; status?: number; error?: string; detail?: string; chief?: Record<string, unknown> }>>
  listModels?(input: { protocol: 'anthropic' | 'openai'; url: string; key?: string }): Promise<SetupResult<{ models: GatewayModelEntry[]; source: string }>>
  openAssistant(input?: { purpose?: 'server-setup' }): Promise<SetupResult<{ hub: HubConfig; sessionId: string; skill?: string }>>
  bootstrapStart?(input: { mode: BootstrapAgentMode; lang?: 'zh' | 'en'; engine?: 'api' | 'cli'; cliId?: 'claude' | 'codex'; errorContext?: string }): Promise<SetupResult<{ sessionId: string; mode: BootstrapAgentMode; engine: 'api' | 'cli' }>>
  bootstrapSend?(input: { sessionId: string; text: string }): Promise<SetupResult<{ ok: boolean }>>
  bootstrapStop?(input: { sessionId: string }): Promise<SetupResult<{ ok: boolean; stopped?: boolean }>>
  bootstrapSubmitSecret?(input: { sessionId: string; requestId: string; secrets?: { password?: string; sudoPassword?: string; passphrase?: string; keyContent?: string }; canceled?: boolean }): Promise<SetupResult<{ ok: boolean }>>
  bootstrapConfirm?(input: { sessionId: string; requestId: string; approved: boolean }): Promise<SetupResult<{ ok: boolean }>>
  bootstrapClose?(input: { sessionId: string }): Promise<SetupResult<{ ok: boolean }>>
  onBootstrapEvent?(cb: (event: BootstrapAgentEvent) => void): () => void
  enableAgents(input: { ids: string[] }): Promise<SetupResult<unknown>>
  /** 取消接入本机 CLI / ACP Agent：设备重启并刷新声明后，平台侧不再出现。 */
  disconnectAgent(input: { id: string }): Promise<SetupResult<unknown>>
  listCustomAcp?(): Promise<SetupResult<CustomAcpAgentConfig[]>>
  saveCustomAcp?(input: CustomAcpAgentConfig): Promise<SetupResult<{ customAcpAgents: CustomAcpAgentConfig[]; agents: ScanAgent[] }>>
  deleteCustomAcp?(input: { id: string }): Promise<SetupResult<{ customAcpAgents: CustomAcpAgentConfig[]; agents: ScanAgent[] }>>
  getInteropPrefs?(): Promise<SetupResult<InteropPrefs>>
  setInteropPrefs?(input: { autoSync?: boolean; mirrorCodexToDesktop?: boolean }): Promise<SetupResult<InteropPrefs>>
  /** 连接码加入服务器：换 device/client token 并启动设备节点（桌面）。 */
  joinRemote(input: { url: string; code: string; deviceName?: string; allowInsecureHttp?: boolean }): Promise<SetupResult<{ hub: HubConfig; deviceId: string }>>
  /** 只读探测远端服务器环境与将进行的变更（不修改服务器）。 */
  probeServer?(input: ServerSshAuthInput): Promise<SetupResult<ServerProbeResult>>
  /** 让 Agent/引导经 SSH 安装服务器并返回安装卡（URL + 两个连接码 + 验通结果）。需 confirmed: true。 */
  provisionServer(input: ServerSshAuthInput): Promise<SetupResult<ServerProvisionResult>>
  /** 打开系统文件选择器选择 SSH 私钥文件。 */
  pickSshKeyFile?(): Promise<SetupResult<{ canceled: boolean; path?: string }>>
  /** 订阅服务器安装实时进度事件。 */
  onProvisionProgress?(cb: (event: ServerProvisionProgress) => void): () => void
}
export interface RemoteBridge {
  list(): Promise<SetupResult<SshRelayStatus[]>>
  probe(input: { host: string; displayName?: string; user?: string; port?: number; identityFile?: string; sshConfigPath?: string }): Promise<SetupResult<RemoteHostProbeResult>>
  add(input: { displayName?: string; host: string; user?: string; port?: number; identityFile?: string; sshConfigPath?: string; agents?: string[]; replaceAgents?: boolean; autoConnect?: boolean; lastProbe?: SshRelayStatus['lastProbe'] }): Promise<SetupResult<SshRelayStatus>>
  update(input: { id: string; patch: Partial<Pick<SshRelayStatus, 'displayName' | 'user' | 'identityFile' | 'agents' | 'autoConnect' | 'lastProbe'>> & { port?: number | null } }): Promise<SetupResult<SshRelayStatus>>
  connect(input: { id: string }): Promise<SetupResult<SshRelayStatus>>
  disconnect(input: { id: string }): Promise<SetupResult<SshRelayStatus | undefined>>
  disconnectAgent?(input: { id: string; agentId: string }): Promise<SetupResult<SshRelayStatus>>
  remove(input: { id: string }): Promise<SetupResult<{ removed: boolean }>>
  removeByDeviceId?(input: { deviceId: string }): Promise<SetupResult<{ removed: boolean; id?: string }>>
}
declare global { interface Window { aaSetup?: SetupBridge; aaRemote?: RemoteBridge } }
export class SetupActionError extends Error {
  code: string
  phase?: string
  detail?: string
  constructor(err: SetupErrorDetail) {
    super(err.code ?? err.message ?? 'E_SETUP_FAILED')
    this.code = err.code ?? 'E_SETUP_FAILED'
    this.phase = err.phase
    this.detail = err.detail
  }
}
export async function setupValue<T>(p: Promise<SetupResult<T>>): Promise<T> {
  const r = await p
  if (!r.ok) throw new SetupActionError(r.error)
  return r.value
}

/** Health alone does not validate credentials. This also checks client role and write permission. */
export async function checkServer(input: HubConfig): Promise<{ hub: HubConfig; devices: number; documents: number; latencyMs: number }> {
  const started = Date.now()
  const url = normalizeHubUrl(input.url || '/')
  if (url === null || !input.token.trim()) throw new ApiError('E_VALIDATION', 'invalid connection')
  const hub = { url, token: input.token.trim() }
  const client = new HubClient({ hub: () => hub, retries: 0 })
  if (!(await client.health())) throw new ApiError('E_NETWORK', 'server unavailable')
  const [devices, docs] = await Promise.all([client.get<{ devices: unknown[] }>('/api/v1/devices'), createHttpBackend(client).list()])
  // Minting an approval checks write scope without editing a document. Its unused token expires.
  await createHttpBackend(client).approve([{ path: 'system/home', body: null }])
  // Exclude untouched system-bootstrapped runtime docs (`memory`, `bots/*` with session='system') so a
  // brand-new AA_VAULT server is still recognized as uninitialized and shows the starter pack picker.
  const existingDocs = docs.filter((d) => !isSystemBootstrapDoc(d))
  return { hub, devices: devices.devices.length, documents: existingDocs.length, latencyMs: Math.max(1, Date.now() - started) }
}

export function starterDocuments(pack: PackId, lang: Lang, selectedTypes: readonly string[]) {
  return setupDocuments(pack, lang, new Date(), selectedTypes)
}
export async function initializeDocuments(hub: HubConfig, pack: PackId, lang: Lang, types: readonly string[]) {
  const result = await initializeSetupDocs(pack, lang, new HubClient({ hub: () => hub, retries: 0 }), new Date(), types)
  return { existing: result.preserved > 0, ...result }
}
