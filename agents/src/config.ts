// anywhere-bridge configuration. Secrets (hub URL + agent token) come from the environment or the
// plugin config object; they are never logged: `describeConfig` is the only thing allowed in logs.

export interface BridgeConfig {
  /** Hub origin, e.g. https://hub.example (no trailing slash, no path). */
  hubUrl: string
  /** Agent token (Bearer). */
  token: string
  /** Display name of the Main Bot that is the Chief in ds-bot. */
  chiefName: string
  /** Path of ds-bot's state.json (read-only, used to find the Chief's sessions). */
  statePath: string | undefined
  /** MCP path on the hub. */
  mcpPath: string
  /** Name the hub MCP server is mounted under; tools become mcp__<name>__<tool>. */
  mcpServerName: string
  boardPath: string
  vaultOverviewPath: string
  botMemoryPath: string
  eventsPath: string
  projectBotsPath: string
  /** Target filter passed to `/api/v1/chief/wakes/next` (`'*'` claims Chief + Project Bot wakes). */
  wakeTargetAgentId: string | undefined
  /** Max characters of the per-turn board (design: <= 2500). */
  boardMaxChars: number
  /** Max characters of the per-turn Vault overview snapshot. */
  vaultOverviewMaxChars: number
  /** Max characters of the per-turn long-term memory snapshot (global + per-bot). */
  botMemoryMaxChars: number
  /** Hard timeout of one board fetch; the turn never waits longer. */
  boardTimeoutMs: number
  /** Wake-up events arriving within this window are merged into one message (SSE transport only). */
  wakeBatchMs: number
  /** queue = durable Core wake queue (production); sse = legacy event-stream delivery (tests/fallback). */
  wakeTransport: 'queue' | 'sse'
  /** Reconnect backoff for the SSE stream. */
  sseBackoffInitialMs: number
  sseBackoffMaxMs: number
  /** Feature switches (all default on). */
  injectBoard: boolean
  /** Inject the current Vault overview snapshot on step 1 when it changes (default on). */
  injectVault: boolean
  /** Inject global + per-bot long-term memory on step 1 when changed or after compaction (default on). */
  injectMemory: boolean
  /** Inject the user's local time at the first step of every Chief turn (default on). */
  injectTime: boolean
  /** Operator fallback for the user's time zone (`AA_USER_TIMEZONE`); the Core proactivity setting wins. */
  userTimezone: string | undefined
  wakeOnEvents: boolean
  mountMcp: boolean
  /** Use Core's unified server-side pre-turn injection endpoint (`/api/v1/bots/:id/injection/prepare` + `/ack`) with automatic fallback to legacy injectors. */
  unifiedInjection?: boolean | undefined
  /** Execution mode reported to the unified injection layer (`server` default | `local`). */
  executionMode?: 'server' | 'local' | undefined
  /** Core session ids belonging to this Chief. Its own completion must never wake it. */
  ownSessionIds: string[]
}

export type BridgeConfigInput = Partial<Omit<BridgeConfig, 'hubUrl' | 'token'>> & {
  hubUrl?: string | undefined
  token?: string | undefined
}

export const DEFAULTS = {
  chiefName: 'Chief',
  mcpPath: '/api/v1/mcp',
  mcpServerName: 'anywhere',
  boardPath: '/api/v1/chief/board',
  vaultOverviewPath: '/api/v1/chief/vault-overview',
  botMemoryPath: '/api/v1/chief/bot-memory',
  eventsPath: '/api/v1/chief/events',
  projectBotsPath: '/api/v1/chief/project-bots',
  wakeTargetAgentId: '*',
  boardMaxChars: 2500,
  vaultOverviewMaxChars: 2400,
  botMemoryMaxChars: 2400,
  boardTimeoutMs: 1500,
  wakeBatchMs: 400,
  wakeTransport: 'queue' as const,
  sseBackoffInitialMs: 500,
  sseBackoffMaxMs: 30_000,
} as const

export class ConfigError extends Error {
  readonly code = 'E_BRIDGE_CONFIG'
}

/** Resolve the effective config; returns `undefined` when the bridge is not configured (plugin stays inert). */
export function resolveConfig(input: BridgeConfigInput = {}, env: NodeJS.ProcessEnv = process.env): BridgeConfig | undefined {
  const hubUrl = (input.hubUrl ?? env.ANYWHERE_HUB_URL ?? '').trim()
  const token = (input.token ?? env.ANYWHERE_AGENT_TOKEN ?? '').trim()
  if (hubUrl === '' && token === '') return undefined
  if (hubUrl === '' || token === '') throw new ConfigError('anywhere-bridge needs both ANYWHERE_HUB_URL and ANYWHERE_AGENT_TOKEN')
  let origin: string
  try {
    const url = new URL(hubUrl)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol')
    origin = url.origin + url.pathname.replace(/\/+$/, '')
  } catch {
    throw new ConfigError('ANYWHERE_HUB_URL is not a valid http(s) URL')
  }
  const statePath = input.statePath ?? env.ANYWHERE_DSBOT_STATE ?? defaultStatePath(env)
  const positive = (name: string, value: number | undefined, fallback: number): number => {
    const picked = value ?? fallback
    if (!Number.isFinite(picked) || picked <= 0) throw new ConfigError(`${name} must be a positive number`)
    return picked
  }
  return {
    hubUrl: origin,
    token,
    chiefName: input.chiefName ?? env.ANYWHERE_CHIEF_NAME ?? DEFAULTS.chiefName,
    statePath,
    mcpPath: input.mcpPath ?? DEFAULTS.mcpPath,
    mcpServerName: input.mcpServerName ?? DEFAULTS.mcpServerName,
    boardPath: input.boardPath ?? DEFAULTS.boardPath,
    vaultOverviewPath: input.vaultOverviewPath ?? DEFAULTS.vaultOverviewPath,
    botMemoryPath: input.botMemoryPath ?? DEFAULTS.botMemoryPath,
    eventsPath: input.eventsPath ?? DEFAULTS.eventsPath,
    projectBotsPath: input.projectBotsPath ?? DEFAULTS.projectBotsPath,
    wakeTargetAgentId: input.wakeTargetAgentId !== undefined ? input.wakeTargetAgentId : DEFAULTS.wakeTargetAgentId,
    boardMaxChars: positive('boardMaxChars', input.boardMaxChars, DEFAULTS.boardMaxChars),
    vaultOverviewMaxChars: positive('vaultOverviewMaxChars', input.vaultOverviewMaxChars, DEFAULTS.vaultOverviewMaxChars),
    botMemoryMaxChars: positive('botMemoryMaxChars', input.botMemoryMaxChars, DEFAULTS.botMemoryMaxChars),
    boardTimeoutMs: positive('boardTimeoutMs', input.boardTimeoutMs, DEFAULTS.boardTimeoutMs),
    wakeBatchMs: positive('wakeBatchMs', input.wakeBatchMs, DEFAULTS.wakeBatchMs),
    wakeTransport: input.wakeTransport ?? (env.ANYWHERE_WAKE_TRANSPORT === 'sse' ? 'sse' : DEFAULTS.wakeTransport),
    sseBackoffInitialMs: positive('sseBackoffInitialMs', input.sseBackoffInitialMs, DEFAULTS.sseBackoffInitialMs),
    sseBackoffMaxMs: positive('sseBackoffMaxMs', input.sseBackoffMaxMs, DEFAULTS.sseBackoffMaxMs),
    injectBoard: input.injectBoard ?? true,
    injectVault: input.injectVault ?? true,
    injectMemory: input.injectMemory ?? true,
    injectTime: input.injectTime ?? true,
    userTimezone: input.userTimezone ?? (env.AA_USER_TIMEZONE?.trim() || undefined),
    wakeOnEvents: input.wakeOnEvents ?? true,
    mountMcp: input.mountMcp ?? true,
    ...(input.unifiedInjection !== undefined ? { unifiedInjection: input.unifiedInjection } : (env.AA_UNIFIED_INJECTION === '1' || env.AA_UNIFIED_INJECTION === 'true' ? { unifiedInjection: true } : {})),
    ...(input.executionMode !== undefined ? { executionMode: input.executionMode } : (env.AA_HOST_ROLE === 'local' ? { executionMode: 'local' as const } : {})),
    ownSessionIds: input.ownSessionIds ?? [],
  }
}

/** ds-bot keeps its team in `<DSH_HOME>/bot/state.json` (DSH_HOME defaults to ~/.dsh). */
function defaultStatePath(env: NodeJS.ProcessEnv): string | undefined {
  const home = env.DSH_HOME?.trim()
  return home ? `${home.replace(/\/+$/, '')}/bot/state.json` : undefined
}

/** Safe-to-log summary: origin only, token reduced to a length. */
export function describeConfig(config: BridgeConfig): string {
  return `hub=${config.hubUrl} token=<${config.token.length} chars> chief=${config.chiefName} mcp=${config.mcpServerName}`
}
