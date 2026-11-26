// Small hub client: board fetch with timeout + ETag, MCP descriptor, SSE URL. No dsh imports.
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

export interface HubClient {
  fetchBoard(signal?: AbortSignal, etag?: string): Promise<BoardResult>
  /** Bounded overview of the local Vault (directories, purposes, docs, open todos); optional for minimal stubs. */
  fetchVaultOverview?(signal?: AbortSignal, etag?: string): Promise<VaultOverviewResult>
  /** Claim the next durable Chief wake; `wake` is null when none is due. */
  nextWake(signal?: AbortSignal): Promise<{ wake?: { id: number; kind: string; text: string; hidden?: boolean; payload?: Record<string, unknown> } }>
  /** Acknowledge a delivered wake (retry on failure, ack on success). */
  ackWake(id: number, ok: boolean, error?: string, signal?: AbortSignal): Promise<void>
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
    async nextWake(signal) {
      try {
        const response = await fetchImpl(base + '/api/v1/chief/wakes/next', { headers: authHeaders(config.token), signal: signal === undefined ? AbortSignal.timeout(15_000) : AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
        if (!response.ok) return {}
        const out = await response.json() as { wake?: { id?: unknown; kind?: unknown; text?: unknown; hidden?: unknown; payload?: unknown } | null }
        const w = out.wake
        if (!w || typeof w.id !== 'number' || typeof w.kind !== 'string' || typeof w.text !== 'string') return {}
        return { wake: { id: w.id, kind: w.kind, text: w.text, hidden: w.hidden === true, payload: w.payload !== null && typeof w.payload === 'object' ? w.payload as Record<string, unknown> : {} } }
      } catch { return {} }
    },
    async ackWake(id, ok, error, signal) {
      try {
        await fetchImpl(base + '/api/v1/chief/wakes/' + encodeURIComponent(String(id)) + '/ack', {
          method: 'POST', headers: { ...authHeaders(config.token), 'content-type': 'application/json' },
          body: JSON.stringify({ ok, ...(error === undefined ? {} : { error }) }),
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
