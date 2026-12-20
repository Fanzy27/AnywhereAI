/**
 * Remote MCP client & transport adapter wrapping `@modelcontextprotocol/sdk`:
 * - Streamable HTTP (`2025-03-26`..`2025-11-25`) with `Mcp-Session-Id`, graceful `405`, and 1x `404` session re-init
 * - Legacy SSE (`2024-11-05`) with relative/same-origin `event: endpoint` resolution
 * - SSRF-guarded streaming fetch blocking all cross-origin redirects (including http:80 <-> https:443)
 * - Capability-checked paginated `tools/list` (`MAX_TOOLS_PAGES = 50`, `MAX_TOOLS_COUNT = 500`, cycle detection)
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import { SSEClientTransport, SseError } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { Implementation } from '@modelcontextprotocol/sdk/types.js'
import { createSsrfGuardedStreamFetch, type AddressLookup } from '../util/ssrf.ts'

export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
export const MAX_TOOLS_PAGES = 50
export const MAX_TOOLS_COUNT = 500

const CLIENT_INFO: Implementation = { name: 'anywhereai-hub', version: '0.1.0' }

export interface RemoteMcpConnectConfig {
  transport: 'streamable-http' | 'sse'
  url: string
  headers?: Record<string, string> | undefined
  timeoutMs?: number | undefined
  signal?: AbortSignal | undefined
  fetchFn?: typeof fetch | undefined
  lookup?: AddressLookup | undefined
  allowPrivateIp?: boolean | undefined
}

export interface RemoteMcpProbeOutput {
  protocolVersion?: string | undefined
  serverInfo?: {
    name?: string | undefined
    version?: string | undefined
    title?: string | undefined
  } | undefined
  instructions?: string | undefined
  tools: Array<{
    name: string
    description?: string | undefined
    inputSchema?: Record<string, unknown> | undefined
  }>
}

export function isMcpHttpAuthError(err: unknown): boolean {
  if (err instanceof UnauthorizedError) return true
  if (err instanceof StreamableHTTPError && err.code === 401) return true
  if (err instanceof SseError && err.code === 401) return true
  return false
}

export function extractMcpHttpStatusCode(err: unknown): number | undefined {
  if (err instanceof StreamableHTTPError) return err.code
  if (err instanceof SseError) return err.code
  return undefined
}

function createRemoteTransport(
  config: RemoteMcpConnectConfig,
  guardedFetch: typeof fetch,
  onProtocolVersion: (v: string) => void,
): Transport {
  const targetUrl = new URL(config.url)
  const headers = config.headers ?? {}
  const requestInit: RequestInit = Object.keys(headers).length > 0 ? { headers } : {}

  if (config.transport === 'streamable-http') {
    const transport = new StreamableHTTPClientTransport(targetUrl, {
      fetch: guardedFetch,
      redirectPolicy: 'same-origin',
      requestInit,
      reconnectionOptions: {
        initialReconnectionDelay: 500,
        maxReconnectionDelay: 5_000,
        reconnectionDelayGrowFactor: 1.5,
        maxRetries: 0,
      },
    })
    const origSet = transport.setProtocolVersion.bind(transport)
    transport.setProtocolVersion = (version: string) => {
      onProtocolVersion(version)
      origSet(version)
    }
    return transport
  }

  const transport = new SSEClientTransport(targetUrl, {
    fetch: guardedFetch,
    redirectPolicy: 'same-origin',
    requestInit,
  })
  const origSet = transport.setProtocolVersion.bind(transport)
  transport.setProtocolVersion = (version: string) => {
    onProtocolVersion(version)
    origSet(version)
  }
  return transport
}

async function listAllTools(
  client: Client,
  opts: { timeoutMs: number; signal?: AbortSignal | undefined },
): Promise<RemoteMcpProbeOutput['tools']> {
  if (!client.getServerCapabilities()?.tools) {
    return []
  }

  const tools: RemoteMcpProbeOutput['tools'] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined

  for (let page = 0; page < MAX_TOOLS_PAGES; page++) {
    const res = await client.listTools(
      cursor ? { cursor } : undefined,
      {
        timeout: opts.timeoutMs,
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
    )

    for (const t of res.tools ?? []) {
      if (tools.length >= MAX_TOOLS_COUNT) break
      if (typeof t.name !== 'string' || t.name.length === 0 || t.name.length > 200) continue
      tools.push({
        name: t.name,
        ...(typeof t.description === 'string' ? { description: t.description.slice(0, 8_000) } : {}),
        ...(t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema)
          ? { inputSchema: t.inputSchema as Record<string, unknown> }
          : {}),
      })
    }

    if (tools.length >= MAX_TOOLS_COUNT || !res.nextCursor) {
      break
    }
    if (seenCursors.has(res.nextCursor)) {
      throw new Error('pagination cursor cycle detected in tools/list')
    }
    seenCursors.add(res.nextCursor)
    cursor = res.nextCursor
  }

  return tools
}

export class RemoteMcpSession {
  private readonly config: RemoteMcpConnectConfig
  private readonly guardedFetch: typeof fetch
  private client: Client | undefined
  private transport: Transport | undefined
  private protocolVersion: string | undefined

  constructor(config: RemoteMcpConnectConfig) {
    this.config = config
    const timeoutMs = config.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.guardedFetch = createSsrfGuardedStreamFetch({
      resourceUrl: config.url,
      allowRedirects: true,
      blockCrossOriginRedirects: true,
      timeoutMs,
      ...(config.signal ? { signal: config.signal } : {}),
      ...(config.fetchFn ? { fetchFn: config.fetchFn } : {}),
      ...(config.lookup ? { lookup: config.lookup } : {}),
      ...(config.allowPrivateIp !== undefined ? { allowPrivateIp: config.allowPrivateIp } : {}),
    })
  }

  async connect(): Promise<void> {
    await this.close()
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    const client = new Client(CLIENT_INFO)
    const transport = createRemoteTransport(this.config, this.guardedFetch, (v) => {
      this.protocolVersion = v
    })
    this.client = client
    this.transport = transport
    await client.connect(transport, {
      timeout: timeoutMs,
      ...(this.config.signal ? { signal: this.config.signal } : {}),
    })
  }

  async runWithSessionRetry<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    if (!this.client) {
      await this.connect()
    }
    try {
      return await fn(this.client!)
    } catch (err) {
      if (
        this.config.transport === 'streamable-http' &&
        err instanceof StreamableHTTPError &&
        err.code === 404
      ) {
        // 1x session re-initialization on HTTP 404 (session expired / server restarted)
        await this.connect()
        return await fn(this.client!)
      }
      throw err
    }
  }

  getProtocolVersion(): string | undefined {
    return this.protocolVersion
  }

  getServerVersion(): Implementation | undefined {
    return this.client?.getServerVersion()
  }

  getInstructions(): string | undefined {
    return this.client?.getInstructions()
  }

  async close(): Promise<void> {
    const transport = this.transport
    const client = this.client
    this.transport = undefined
    this.client = undefined
    if (transport instanceof StreamableHTTPClientTransport) {
      const capMs = Math.min(500, Math.max(100, this.config.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS))
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        transport.terminateSession().catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, capMs)
          timer.unref?.()
        }),
      ])
      if (timer !== undefined) clearTimeout(timer)
    }
    if (client) {
      await client.close().catch(() => undefined)
    }
  }
}

export async function probeRemoteMcpServer(config: RemoteMcpConnectConfig): Promise<RemoteMcpProbeOutput> {
  const timeoutMs = config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const session = new RemoteMcpSession(config)
  try {
    await session.connect()
    const tools = await session.runWithSessionRetry((client) =>
      listAllTools(client, { timeoutMs, signal: config.signal }),
    )
    const serverVersion = session.getServerVersion()
    const protocolVersion = session.getProtocolVersion()
    const instructions = session.getInstructions()

    return {
      ...(protocolVersion ? { protocolVersion: protocolVersion.slice(0, 100) } : {}),
      ...(serverVersion
        ? {
            serverInfo: {
              ...(typeof serverVersion.name === 'string' ? { name: serverVersion.name.slice(0, 300) } : {}),
              ...(typeof serverVersion.version === 'string' ? { version: serverVersion.version.slice(0, 120) } : {}),
              ...(typeof serverVersion.title === 'string' ? { title: serverVersion.title.slice(0, 300) } : {}),
            },
          }
        : {}),
      ...(typeof instructions === 'string' ? { instructions: instructions.slice(0, 100_000) } : {}),
      tools,
    }
  } finally {
    await session.close()
  }
}
