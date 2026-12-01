/** First-run orchestration. Reuses the real hub client, document pipeline and starter packs. Own work. */
import { HubClient, ApiError } from './api/client'
import { createHttpBackend } from './api/docBackend'
import { normalizeHubUrl, type HubConfig } from './api/hub'
import { type PackId } from './presets'
import { setupDocuments, initializeSetupDocs } from './setupDocs'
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
export interface ModelInput { protocol: 'anthropic' | 'openai'; url: string; key?: string; model: string; models?: string[] }
export interface GatewayModelEntry { id: string; name?: string }
export interface SshHostEntry { alias: string; hostName: string; user?: string; port?: number; identityFile?: string; hasProxy?: boolean; source: string }
export interface SetupStatus { mode?: 'local' | 'remote'; hub?: HubConfig; deviceId?: string; /** Public hub URL (remote mode target); absent in browser/local mode. */
  serverUrl?: string; agents?: ScanAgent[]; sshKeys?: string[]; sshHosts?: SshHostEntry[]; model?: { protocol: string; url: string; model: string; models?: string[]; configured: boolean } }
export type SetupResult<T> = { ok: true; value: T } | { ok: false; error: { message: string; code?: string } }
export interface SetupBridge {
  status(): Promise<SetupResult<SetupStatus>>
  startLocal(): Promise<SetupResult<{ hub: HubConfig; deviceId?: string }>>
  connectRemote(input: { url: string; clientToken: string; pairingCode?: string }): Promise<SetupResult<{ hub: HubConfig; deviceId?: string }>>
  scanAgents(): Promise<SetupResult<ScanAgent[]>>
  scanSshHosts?(): Promise<SetupResult<SshHostEntry[]>>
  configureModel(input: ModelInput): Promise<SetupResult<{ latencyMs: number; models?: string[] }>>
  listModels?(input: { protocol: 'anthropic' | 'openai'; url: string; key?: string }): Promise<SetupResult<{ models: GatewayModelEntry[]; source: string }>>
  openAssistant(input?: { purpose?: 'server-setup' }): Promise<SetupResult<{ hub: HubConfig; sessionId: string; skill?: string }>>
  enableAgents(input: { ids: string[] }): Promise<SetupResult<unknown>>
  /** 取消接入本机 CLI / ACP Agent：设备重启并刷新声明后，平台侧不再出现。 */
  disconnectAgent(input: { id: string }): Promise<SetupResult<unknown>>
  listCustomAcp?(): Promise<SetupResult<CustomAcpAgentConfig[]>>
  saveCustomAcp?(input: CustomAcpAgentConfig): Promise<SetupResult<{ customAcpAgents: CustomAcpAgentConfig[]; agents: ScanAgent[] }>>
  deleteCustomAcp?(input: { id: string }): Promise<SetupResult<{ customAcpAgents: CustomAcpAgentConfig[]; agents: ScanAgent[] }>>
  getInteropPrefs?(): Promise<SetupResult<InteropPrefs>>
  setInteropPrefs?(input: { autoSync?: boolean; mirrorCodexToDesktop?: boolean }): Promise<SetupResult<InteropPrefs>>
  /** 连接码加入服务器：换 device/client token 并启动设备节点（桌面）。 */
  joinRemote(input: { url: string; code: string; deviceName?: string }): Promise<SetupResult<{ hub: HubConfig; deviceId: string }>>
  /** 让 Agent 经 SSH 安装服务器并返回安装卡（URL + 两个连接码）。 */
  provisionServer(input: { host?: string; sshAlias?: string; user?: string; port?: number; keyPath?: string; domain?: string; installerUrl?: string; bundleUrl?: string }): Promise<SetupResult<{ ok: true; url: string; deviceCode: string; clientCode: string }>>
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
export async function setupValue<T>(p: Promise<SetupResult<T>>): Promise<T> { const r = await p; if (!r.ok) throw new Error(r.error.code ?? 'E_SETUP_FAILED'); return r.value }

/** Health alone does not validate credentials. This also checks client role and write permission. */
export async function checkServer(input: HubConfig): Promise<{ hub: HubConfig; devices: number; documents: number }> {
  const url = normalizeHubUrl(input.url || '/')
  if (url === null || !input.token.trim()) throw new ApiError('E_VALIDATION', 'invalid connection')
  const hub = { url, token: input.token.trim() }
  const client = new HubClient({ hub: () => hub, retries: 0 })
  if (!(await client.health())) throw new ApiError('E_NETWORK', 'server unavailable')
  const [devices, docs] = await Promise.all([client.get<{ devices: unknown[] }>('/api/v1/devices'), createHttpBackend(client).list()])
  // Minting an approval checks write scope without editing a document. Its unused token expires.
  await createHttpBackend(client).approve([{ path: 'system/home', body: null }])
  return { hub, devices: devices.devices.length, documents: docs.length }
}

export function starterDocuments(pack: PackId, lang: Lang, selectedTypes: readonly string[]) {
  return setupDocuments(pack, lang, new Date(), selectedTypes)
}
export async function initializeDocuments(hub: HubConfig, pack: PackId, lang: Lang, types: readonly string[]) {
  const result = await initializeSetupDocs(pack, lang, new HubClient({ hub: () => hub, retries: 0 }), new Date(), types)
  return { existing: result.preserved > 0, ...result }
}
