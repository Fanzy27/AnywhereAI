// Small hub client: board fetch with timeout + ETag, project-bot discovery/board, MCP descriptor, SSE URL. No dsh imports.
import { formatProjectBoard } from './board.ts'
import type { BridgeConfig } from './config.ts'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type BoardResult =
  | { kind: 'ok'; text: string; etag?: string }
  | { kind: 'not-modified' }
  | { kind: 'unreachable'; reason: string }

export type VaultOverviewResult =
  | { kind: 'ok'; text: string; etag?: string }
  | { kind: 'not-modified' }
  | { kind: 'unavailable'; reason: string }

export type BotMemoryResult =
  | { kind: 'ok'; text: string; etag?: string }
  | { kind: 'not-modified' }
  | { kind: 'unavailable'; reason: string }

export interface WakeItem {
  id: number
  kind: string
  text: string
  hidden?: boolean
  payload?: Record<string, unknown>
  targetAgentId?: string | null
}

export interface ProjectBotDescriptor {
  projectId: string
  name: string
  slug: string
  status?: string
  deviceId: string
  deviceName?: string
  rootPath: string
  docPath: string | null
  botAgentId: string
  botName?: string
  botSessionId?: string | null
  routingHint?: string
  autonomyMode?: string
  defaultAgentId?: string | null
}

export interface ProvisionProjectBotResult {
  agentId: string
  projectId: string
  token: string
  tools: string[]
}

export interface ProjectBoardData {
  project: {
    id: string
    name: string
    slug: string
    description?: string
    status: string
    deviceId: string
    deviceName?: string
    deviceOnline?: boolean
    rootPath: string
    docPath: string | null
    defaultAgentId?: string | null
    routingHint?: string
    autonomyMode?: string
    codeWritePolicy?: 'vault_only' | 'repo_markdown' | 'project_code'
    statusSummary?: string
    statusMeta?: { focus?: string; blockers?: string[]; nextSteps?: string[] }
  }
  deviceOnline: boolean
  effectiveTier: string
  agents: Array<{ id: string; name?: string; kind: string; state?: string }>
  sessions: Array<{ id: string; agentId: string; title: string; cwd: string | null; state: string; writes?: boolean; lastAt?: number; pendingCount: number; projectPin?: string }>
  waitingApprovals: Array<{ sessionId: string; requestId: string; kind: string; title?: string; action?: string; detail?: string; askedAt?: number }>
  pendingAcceptances?: Array<{ id: string; cardKind: 'acceptance' | 'blocker'; turnState: 'drafting' | 'needs_user' | 'waiting_agent' | 'reworking' | 'stale_no_reply'; title: string; sessionId?: string | null; taskId?: string | null; todoIds?: string[] }>
  docOverview: { path: string | null; exists: boolean; revision?: number; summary?: string; openTodos?: number; redacted?: boolean }
}

export interface HostBotRegistryItem {
  id: string
  kind: 'chief' | 'monitor' | 'reporter' | 'project' | 'custom' | 'external'
  name: string
  role: string | null
  memoryPath: string
  profilePath: string | null
  reportsTo: string | null
  supervisorName: string | null
  projectId: string | null
  executionMode: 'server' | 'local'
  executorKind: string
  hostDeviceId: string | null
  hostAgentId: string | null
  primarySessionId: string | null
  permissionProfile?: { allowedTools?: string[] }
  version: number
}

export interface HostBotRegistrySnapshot {
  defaultExecutionMode: 'server' | 'local'
  generatedAt: number
  bots: HostBotRegistryItem[]
}

export interface UnifiedInjectionBundle {
  receiptId: string
  botId: string
  botKind: string
  bundleHash: string
  contract: { version: string; hash: string; text: string; changed: boolean }
  contextDeltas: Array<{ kind: string; sourceKind: string; text: string; hash: string; changed: boolean; promptCompensated?: boolean }>
  skippedSections: string[]
  toolSurface: { hash: string; allowedTools: string[] }
}

export type PrepareInjectionResult =
  | { kind: 'ok'; bundle: UnifiedInjectionBundle }
  | { kind: 'unsupported' }
  | { kind: 'unreachable'; reason: string }

export interface HubClient {
  fetchBoard(signal?: AbortSignal, etag?: string): Promise<BoardResult>
  /** Bounded overview of the local Vault (directories, purposes, docs, open todos); optional for minimal stubs. */
  fetchVaultOverview?(signal?: AbortSignal, etag?: string): Promise<VaultOverviewResult>
  /** Compact global + per-bot long-term memory snapshot (`GET /api/v1/chief/bot-memory?bot_id=...`); optional for minimal stubs. */
  fetchBotMemory?(botId: string, signal?: AbortSignal, etag?: string): Promise<BotMemoryResult>
  /** Authoritative server-side Bot Registry snapshot (`GET /api/v1/chief/bot-registry`). */
  fetchBotRegistry?(signal?: AbortSignal): Promise<HostBotRegistrySnapshot | undefined>
  /** Unified server-side pre-turn capability injection (`POST /api/v1/bots/:id/injection/prepare`). */
  prepareInjection?(botId: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<PrepareInjectionResult>
  /** Submit executor acknowledgement for injection receipt & drift detection (`POST /api/v1/bots/:id/injection/ack`). */
  ackInjection?(botId: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; driftDetected?: boolean }>
  /** Scoped board for a single Managed Project (`GET /api/v1/projects/:id/board`). */
  fetchProjectBoard?(projectId: string, signal?: AbortSignal): Promise<BoardResult>
  /** List active/paused Managed Project Bot descriptors (`GET /api/v1/chief/project-bots`). */
  fetchProjectBots?(signal?: AbortSignal): Promise<ProjectBotDescriptor[] | undefined>
  /** Provision a scoped Project Bot MCP token (`POST /api/v1/chief/project-bot`). */
  provisionProjectBot?(agentId: string, projectId: string, signal?: AbortSignal): Promise<ProvisionProjectBotResult | undefined>
  /** Claim the next durable wake; `wake` is undefined when none is due. */
  nextWake(signal?: AbortSignal, targetAgentId?: string): Promise<{ wake?: WakeItem }>
  /** Acknowledge a delivered wake (retry on failure, ack on success; pass `defer: true` to re-queue without counting an attempt when the target session is busy). */
  ackWake(id: number, ok: boolean, error?: string, signal?: AbortSignal, opts?: { defer?: boolean }): Promise<void>
  /** Poll the Core-owned daily journal schedule; returns a hidden prompt only for the run that is due. */
  dailyRun(signal?: AbortSignal): Promise<{ prompt?: string; date?: string }>
  /** The user's time zone from the Core proactivity settings; undefined when unreachable. */
  userTimezone(signal?: AbortSignal): Promise<string | undefined>
  /** Open the events stream (caller owns the response body). */
  openEvents(signal: AbortSignal, lastEventId?: string): Promise<Response>
}

export function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` }
}

/** What the dsh MCP client needs to mount the hub server (streamable-http). */
export function mcpServerConfig(config: BridgeConfig): { transport: 'streamable-http'; serverName: string; url: string; headers: Record<string, string>; failOnStartupError: false; toolCallTimeoutMs: number } {
  return {
    transport: 'streamable-http',
    serverName: config.mcpServerName,
    url: config.hubUrl + config.mcpPath,
    headers: authHeaders(config.token),
    // The hub being down at boot must not stop the Chief; the client reconnects by itself.
    failOnStartupError: false,
    toolCallTimeoutMs: 120_000,
  }
}

export function createHubClient(config: BridgeConfig, fetchImpl: FetchLike = (input, init) => fetch(input, init)): HubClient {
  const base = config.hubUrl
  return {
    async nextWake(signal, targetAgentId) {
      try {
        const query = typeof targetAgentId === 'string' && targetAgentId !== '' ? `?targetAgentId=${encodeURIComponent(targetAgentId)}` : ''
        const response = await fetchImpl(base + '/api/v1/chief/wakes/next' + query, { headers: authHeaders(config.token), signal: signal === undefined ? AbortSignal.timeout(15_000) : AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
        if (!response.ok) return {}
        const out = await response.json() as { wake?: { id?: unknown; kind?: unknown; text?: unknown; hidden?: unknown; payload?: unknown; targetAgentId?: unknown } | null }
        const w = out.wake
        if (!w || typeof w.id !== 'number' || typeof w.kind !== 'string' || typeof w.text !== 'string') return {}
        return {
          wake: {
            id: w.id,
            kind: w.kind,
            text: w.text,
            hidden: w.hidden === true,
            payload: w.payload !== null && typeof w.payload === 'object' ? w.payload as Record<string, unknown> : {},
            targetAgentId: typeof w.targetAgentId === 'string' && w.targetAgentId !== '' ? w.targetAgentId : null,
          },
        }
      } catch { return {} }
    },
    async ackWake(id, ok, error, signal, opts) {
      try {
        await fetchImpl(base + '/api/v1/chief/wakes/' + encodeURIComponent(String(id)) + '/ack', {
          method: 'POST', headers: { ...authHeaders(config.token), 'content-type': 'application/json' },
          body: JSON.stringify({ ok, ...(error === undefined ? {} : { error }), ...(opts?.defer === true ? { defer: true } : {}) }),
          signal: signal === undefined ? AbortSignal.timeout(15_000) : AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        })
      } catch { /* Core will redeliver after lease/attempts */ }
    },
    async userTimezone(signal) {
      // Same bound as the board: a slow Core must never hold up the turn.
      const timeout = AbortSignal.timeout(config.boardTimeoutMs)
      try {
        const response = await fetchImpl(base + '/api/v1/proactivity', { headers: authHeaders(config.token), signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]) })
        if (!response.ok) return undefined
        const out = await response.json() as { settings?: { timezone?: unknown } | null }
        return typeof out.settings?.timezone === 'string' ? out.settings.timezone : undefined
      } catch { return undefined }
    },
    async dailyRun(signal) {
      const timeout = AbortSignal.timeout(15_000)
      const merged = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      try {
        const response = await fetchImpl(base + '/api/v1/daily-digest/run', { method: 'POST', headers: { ...authHeaders(config.token), 'content-type': 'application/json' }, body: '{}', signal: merged })
        if (!response.ok) return {}
        const out = await response.json() as { ok?: boolean; prompt?: unknown; date?: unknown }
        return out.ok === true && typeof out.prompt === 'string' ? { prompt: out.prompt, ...(typeof out.date === 'string' ? { date: out.date } : {}) } : {}
      } catch { return {} }
    },
    async fetchBoard(signal, etag) {
      const timeout = AbortSignal.timeout(config.boardTimeoutMs)
      const merged = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      try {
        const response = await fetchImpl(base + config.boardPath, {
          headers: { ...authHeaders(config.token), accept: 'application/json, text/plain', ...(etag === undefined ? {} : { 'if-none-match': etag }) },
          signal: merged,
        })
        if (response.status === 304) return { kind: 'not-modified' }
        if (!response.ok) return { kind: 'unreachable', reason: `HTTP ${response.status}` }
        const text = await readBoardText(response)
        const tag = response.headers.get('etag')
        return tag === null ? { kind: 'ok', text } : { kind: 'ok', text, etag: tag }
      } catch (error) {
        return { kind: 'unreachable', reason: error instanceof Error ? error.name : 'error' }
      }
    },
    async fetchProjectBots(signal) {
      const timeout = AbortSignal.timeout(config.boardTimeoutMs)
      const merged = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      try {
        const response = await fetchImpl(base + config.projectBotsPath, {
          headers: authHeaders(config.token),
          signal: merged,
        })
        if (!response.ok) return undefined
        const out = await response.json().catch(() => null) as { projectBots?: unknown; bots?: unknown } | unknown[] | null
        const list = Array.isArray(out)
          ? out
          : (out !== null && typeof out === 'object' && Array.isArray(out.projectBots)
            ? out.projectBots
            : (out !== null && typeof out === 'object' && Array.isArray(out.bots) ? out.bots : undefined))
        if (!Array.isArray(list)) return undefined
        return list.filter((item): item is ProjectBotDescriptor =>
          item !== null && typeof item === 'object'
          && typeof (item as ProjectBotDescriptor).projectId === 'string' && (item as ProjectBotDescriptor).projectId !== ''
          && typeof (item as ProjectBotDescriptor).botAgentId === 'string' && (item as ProjectBotDescriptor).botAgentId !== '')
      } catch {
        return undefined
      }
    },
    async provisionProjectBot(agentId, projectId, signal) {
      const timeout = AbortSignal.timeout(10_000)
      const merged = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      try {
        const response = await fetchImpl(base + '/api/v1/chief/project-bot', {
          method: 'POST',
          headers: { ...authHeaders(config.token), 'content-type': 'application/json' },
          body: JSON.stringify({ agentId, projectId }),
          signal: merged,
        })
        if (!response.ok) return undefined
        const out = await response.json().catch(() => null) as { agentId?: unknown; projectId?: unknown; token?: unknown; tools?: unknown } | null
        if (!out || typeof out.token !== 'string' || out.token === '') return undefined
        return {
          agentId: typeof out.agentId === 'string' && out.agentId !== '' ? out.agentId : agentId,
          projectId: typeof out.projectId === 'string' && out.projectId !== '' ? out.projectId : projectId,
          token: out.token,
          tools: Array.isArray(out.tools) ? out.tools.filter((t): t is string => typeof t === 'string') : [],
        }
      } catch {
        return undefined
      }
    },
    async fetchProjectBoard(projectId, signal) {
      const timeout = AbortSignal.timeout(config.boardTimeoutMs)
      const merged = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      try {
        const response = await fetchImpl(`${base}/api/v1/projects/${encodeURIComponent(projectId)}/board`, {
          headers: { ...authHeaders(config.token), accept: 'application/json, text/plain' },
          signal: merged,
        })
        if (response.status === 304) return { kind: 'not-modified' }
        if (!response.ok) return { kind: 'unreachable', reason: `HTTP ${response.status}` }
        const type = response.headers.get('content-type') ?? ''
        const raw = await response.text()
        if (!type.includes('json')) return { kind: 'ok', text: raw }
        const parsed = JSON.parse(raw) as unknown
        if (typeof parsed === 'string') return { kind: 'ok', text: parsed }
        if (parsed !== null && typeof parsed === 'object') {
          const record = parsed as Record<string, unknown>
          for (const key of ['text', 'board', 'markdown']) {
            const val = record[key]
            if (typeof val === 'string') return { kind: 'ok', text: val }
          }
          if (record.project !== null && typeof record.project === 'object') {
            return { kind: 'ok', text: formatProjectBoard(parsed as ProjectBoardData, config.boardMaxChars) }
          }
        }
        return { kind: 'unreachable', reason: 'invalid project board payload' }
      } catch (error) {
        return { kind: 'unreachable', reason: error instanceof Error ? error.name : 'error' }
      }
    },
    async fetchVaultOverview(signal, etag) {
      const timeout = AbortSignal.timeout(config.boardTimeoutMs)
      const merged = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      try {
        const response = await fetchImpl(base + config.vaultOverviewPath, {
          headers: { ...authHeaders(config.token), accept: 'application/json, text/plain', ...(etag === undefined ? {} : { 'if-none-match': etag }) },
          signal: merged,
        })
        if (response.status === 304) return { kind: 'not-modified' }
        if (!response.ok) return { kind: 'unavailable', reason: `HTTP ${response.status}` }
        const text = await readBoardText(response)
        const tag = response.headers.get('etag')
        return tag === null ? { kind: 'ok', text } : { kind: 'ok', text, etag: tag }
      } catch (error) {
        return { kind: 'unavailable', reason: error instanceof Error ? error.name : 'error' }
      }
    },
    async fetchBotMemory(botId, signal, etag) {
      const timeout = AbortSignal.timeout(config.boardTimeoutMs)
      const merged = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      const cleanId = botId.trim() || 'chief'
      try {
        const response = await fetchImpl(`${base}${config.botMemoryPath}?bot_id=${encodeURIComponent(cleanId)}`, {
          headers: { ...authHeaders(config.token), accept: 'application/json, text/plain', ...(etag === undefined ? {} : { 'if-none-match': etag }) },
          signal: merged,
        })
        if (response.status === 304) return { kind: 'not-modified' }
        if (!response.ok) return { kind: 'unavailable', reason: `HTTP ${response.status}` }
        const text = await readBoardText(response)
        const tag = response.headers.get('etag')
        return tag === null ? { kind: 'ok', text } : { kind: 'ok', text, etag: tag }
      } catch (error) {
        return { kind: 'unavailable', reason: error instanceof Error ? error.name : 'error' }
      }
    },
    async fetchBotRegistry(signal) {
      const timeout = AbortSignal.timeout(config.boardTimeoutMs)
      const merged = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      try {
        const response = await fetchImpl(`${base}/api/v1/chief/bot-registry`, {
          headers: authHeaders(config.token),
          signal: merged,
        })
        if (!response.ok) return undefined
        const out = await response.json().catch(() => null) as HostBotRegistrySnapshot | null
        if (!out || !Array.isArray(out.bots)) return undefined
        return out
      } catch {
        return undefined
      }
    },
    async prepareInjection(botId, payload, signal) {
      const timeout = AbortSignal.timeout(config.boardTimeoutMs)
      const merged = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      try {
        const response = await fetchImpl(`${base}/api/v1/bots/${encodeURIComponent(botId)}/injection/prepare`, {
          method: 'POST',
          headers: { ...authHeaders(config.token), 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: merged,
        })
        if (response.status === 404 || response.status === 501) return { kind: 'unsupported' }
        if (!response.ok) return { kind: 'unreachable', reason: `HTTP ${response.status}` }
        const out = await response.json().catch(() => null) as UnifiedInjectionBundle | null
        if (!out || typeof out.receiptId !== 'string' || !Array.isArray(out.contextDeltas)) {
          return { kind: 'unreachable', reason: 'invalid injection bundle' }
        }
        return { kind: 'ok', bundle: out }
      } catch (error) {
        return { kind: 'unreachable', reason: error instanceof Error ? error.name : 'error' }
      }
    },
    async ackInjection(botId, payload, signal) {
      const timeout = AbortSignal.timeout(config.boardTimeoutMs)
      const merged = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      try {
        const response = await fetchImpl(`${base}/api/v1/bots/${encodeURIComponent(botId)}/injection/ack`, {
          method: 'POST',
          headers: { ...authHeaders(config.token), 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: merged,
        })
        if (!response.ok) return { ok: false }
        const out = await response.json().catch(() => null) as { ok?: boolean; driftDetected?: boolean } | null
        return { ok: out?.ok === true, ...(typeof out?.driftDetected === 'boolean' ? { driftDetected: out.driftDetected } : {}) }
      } catch {
        return { ok: false }
      }
    },
    openEvents(signal, lastEventId) {
      return fetchImpl(base + config.eventsPath, {
        headers: { ...authHeaders(config.token), accept: 'text/event-stream', ...(lastEventId === undefined ? {} : { 'last-event-id': lastEventId }) },
        signal,
      })
    },
  }
}

/** The board is plain text, or JSON `{text}` / `{board}`; anything else is refused as unreachable-by-contract. */
async function readBoardText(response: Response): Promise<string> {
  const type = response.headers.get('content-type') ?? ''
  const raw = await response.text()
  if (!type.includes('json')) return raw
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed === 'string') return parsed
  if (parsed !== null && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>
    for (const key of ['text', 'board', 'markdown']) {
      const value = record[key]
      if (typeof value === 'string') return value
    }
  }
  throw new Error('board JSON has no text field')
}
