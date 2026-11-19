// Small hub client: board fetch with timeout + ETag, MCP descriptor, SSE URL. No dsh imports.
import type { BridgeConfig } from './config.ts'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type BoardResult =
  | { kind: 'ok'; text: string; etag?: string }
  | { kind: 'not-modified' }
  | { kind: 'unreachable'; reason: string }

export interface HubClient {
  fetchBoard(signal?: AbortSignal, etag?: string): Promise<BoardResult>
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
