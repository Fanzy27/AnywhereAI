/**
 * Unified MCP Runtime & Bridge (`@anywhereai/agents`):
 * Connects DSH / DS-Bot Super Agents to Hub Streamable HTTP Relay endpoints, direct SSE servers,
 * and local detached Stdio MCP servers directly atop `@modelcontextprotocol/sdk` and `@anywhereai/protocol`
 * without patching upstream `node_modules`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  CallToolResultSchema,
  McpError,
  ToolListChangedNotificationSchema,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js'
import {
  BUILTIN_MONITOR_AGENT_ID,
  BUILTIN_MONITOR_BOT_NAME,
  BUILTIN_REPORTER_AGENT_ID,
  BUILTIN_REPORTER_BOT_NAME,
  isBuiltinWorkerBotName,
  isSuperAgentEligibleForMcp,
  publicMcpToolName,
  type EffectiveMcpMount,
} from '@anywhereai/protocol'

export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
export const STDIO_STOP_GRACE_MS = 1_500
export const STDIO_STDERR_BUDGET_BYTES = 16 * 1024
export const STDIO_MAX_READ_BUFFER_BYTES = 16 * 1024 * 1024
export const MAX_TOOLS_PAGES = 50
export const MAX_TOOLS_COUNT = 500
export const DEFAULT_RECONNECT_INITIAL_MS = 1_000
export const DEFAULT_RECONNECT_MAX_MS = 60_000
export const DEFAULT_MAX_INSTRUCTION_BYTES = 64 * 1024

const SAFE_LOCALE_TEMP_VARS = ['LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TMP', 'TEMP', 'TZ'] as const

const BLOCKED_PARENT_ENV_PATTERNS: readonly RegExp[] = [
  /^AA_/i,
  /^ANYWHERE/i,
  /^DATABASE_URL$/i,
  /^PG/i,
  /^JWT/i,
  /^OPENAI/i,
  /^ANTHROPIC/i,
  /^DEEPSEEK/i,
  /^CANARY/i,
  /SECRET/i,
  /TOKEN/i,
  /KEY/i,
  /PASSWORD/i,
  /^NODE_OPTIONS$/i,
  /^LD_/i,
  /^DYLD_/i,
  /^DSH_/i,
  /^DS_BOT_/i,
]

function isBlockedParentEnvName(name: string): boolean {
  return BLOCKED_PARENT_ENV_PATTERNS.some((re) => re.test(name))
}

/**
 * Build a scrubbed environment for stdio MCP child processes:
 * starts from SDK `getDefaultEnvironment()`, filters out all secret/platform patterns,
 * preserves safe baseline locale/temp vars, and merges explicit `userEnv`.
 */
export function buildScrubbedStdioEnv(userEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  const base = getDefaultEnvironment()
  for (const [k, v] of Object.entries(base)) {
    if (typeof v === 'string' && !isBlockedParentEnvName(k) && !v.includes('\0')) {
      env[k] = v
    }
  }
  for (const key of SAFE_LOCALE_TEMP_VARS) {
    if (isBlockedParentEnvName(key)) continue
    const val = process.env[key]
    if (typeof val === 'string' && val.length > 0 && !val.startsWith('()') && !val.includes('\0')) {
      env[key] = val
    }
  }
  if (userEnv) {
    for (const [k, v] of Object.entries(userEnv)) {
      if (!k || k.includes('=') || k.includes('\0') || typeof v !== 'string' || v.includes('\0')) continue
      env[k] = v
    }
  }
  return env
}

function sleepRef(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms))
  })
}

async function raceWithTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, timeoutMs))
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    return code !== 'ESRCH'
  }
}

export async function terminateChildTree(
  child: ChildProcessWithoutNullStreams,
  graceMs = STDIO_STOP_GRACE_MS,
): Promise<void> {
  const pid = child.pid
  const childAlreadyExited = child.exitCode !== null || child.signalCode !== null
  if (childAlreadyExited) {
    if (process.platform === 'win32' || typeof pid !== 'number' || pid <= 1 || !isProcessGroupAlive(pid)) {
      return
    }
  }

  const exited = childAlreadyExited
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        const done = () => {
          child.off('exit', done)
          child.off('close', done)
          resolve()
        }
        child.once('exit', done)
        child.once('close', done)
      })

  if (typeof pid !== 'number' || pid <= 1) {
    try { child.kill('SIGKILL') } catch { /* gone */ }
    await raceWithTimeout(exited, 300)
    return
  }

  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      try { child.kill('SIGTERM') } catch { /* gone */ }
    }
    const deadline = Date.now() + Math.max(0, graceMs)
    if (!childAlreadyExited) {
      await raceWithTimeout(exited, Math.max(0, graceMs))
    }
    // Even if the direct child exited on SIGTERM, a grandchild in `-pid` may trap/ignore SIGTERM.
    while (isProcessGroupAlive(pid) && Date.now() < deadline) {
      await sleepRef(Math.min(25, Math.max(1, deadline - Date.now())))
    }
    if ((child.exitCode === null && child.signalCode === null) || isProcessGroupAlive(pid)) {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        try { child.kill('SIGKILL') } catch { /* gone */ }
      }
      const killDeadline = Date.now() + 500
      if (child.exitCode === null && child.signalCode === null) {
        await raceWithTimeout(exited, 500)
      }
      while (isProcessGroupAlive(pid) && Date.now() < killDeadline) {
        await sleepRef(Math.min(20, Math.max(1, killDeadline - Date.now())))
      }
    }
    return
  }

  try { child.kill('SIGTERM') } catch { /* gone */ }
  await raceWithTimeout(exited, Math.max(0, graceMs))
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      try {
        const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        })
        killer.once('exit', () => resolve())
        killer.once('error', () => resolve())
      } catch {
        resolve()
      }
    })
    try { child.kill('SIGKILL') } catch { /* gone */ }
    await raceWithTimeout(exited, 500)
  }
}

export interface DetachedStdioMcpTransportOptions {
  command: string
  args: string[]
  env: Record<string, string>
  cwd?: string | undefined
  stopGraceMs?: number | undefined
}

export class DetachedStdioMcpTransport implements Transport {
  onclose?: (() => void) | undefined
  onerror?: ((error: Error) => void) | undefined
  onmessage?: (<T extends JSONRPCMessage>(message: T) => void) | undefined
  setProtocolVersion?: ((version: string) => void) | undefined

  private readonly opts: DetachedStdioMcpTransportOptions
  private readonly buffer = new ReadBuffer({ maxBufferSize: STDIO_MAX_READ_BUFFER_BYTES })
  private child: ChildProcessWithoutNullStreams | undefined
  private closePromise: Promise<void> | undefined
  private started = false
  private closed = false
  private stderrTail: Buffer = Buffer.alloc(0)
  private stderrTruncated = false
  private exitError: Error | undefined

  constructor(opts: DetachedStdioMcpTransportOptions) {
    this.opts = opts
  }

  get pid(): number | undefined {
    return this.child?.pid
  }

  get stderrText(): string {
    const text = this.stderrTail.toString('utf8').trim()
    if (!text) return ''
    return this.stderrTruncated ? `... (truncated)\n${text}` : text
  }

  async start(): Promise<void> {
    if (this.started) {
      throw new Error('DetachedStdioMcpTransport already started')
    }
    this.started = true

    if (this.opts.cwd !== undefined) {
      if (this.opts.cwd.includes('\0') || !isAbsolute(this.opts.cwd)) {
        throw new Error('stdio cwd must be an absolute path without NUL bytes')
      }
      if (!existsSync(this.opts.cwd) || !statSync(this.opts.cwd).isDirectory()) {
        throw new Error(`stdio cwd does not exist or is not a directory: ${this.opts.cwd}`)
      }
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const child = spawn(this.opts.command, this.opts.args, {
        ...(this.opts.cwd ? { cwd: this.opts.cwd } : {}),
        env: this.opts.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
      })
      this.child = child

      child.stdin.on('error', () => {
        // Ignore EPIPE when child exits abruptly during write.
      })

      child.stderr.on('data', (chunk: Buffer) => {
        if (chunk.byteLength === 0) return
        const combined = this.stderrTail.byteLength === 0 ? chunk : Buffer.concat([this.stderrTail, chunk])
        if (combined.byteLength > STDIO_STDERR_BUDGET_BYTES) {
          this.stderrTruncated = true
          this.stderrTail = combined.subarray(combined.byteLength - STDIO_STDERR_BUDGET_BYTES)
        } else {
          this.stderrTail = combined
        }
      })

      child.stdout.on('data', (chunk: Buffer) => {
        try {
          this.buffer.append(chunk)
        } catch (err) {
          this.onerror?.(err instanceof Error ? err : new Error(String(err)))
          return
        }
        for (;;) {
          let message: JSONRPCMessage | null
          try {
            message = this.buffer.readMessage()
          } catch {
            // Tolerate non-JSON stdout banners / debug log lines cleanly.
            continue
          }
          if (!message) break
          this.onmessage?.(message)
        }
      })

      child.stdout.on('error', (err) => {
        this.onerror?.(err)
      })

      child.once('error', (err) => {
        this.exitError = err
        if (!settled) {
          settled = true
          reject(err)
          return
        }
        this.onerror?.(err)
      })

      child.once('spawn', () => {
        if (!settled) {
          settled = true
          resolve()
        }
      })

      child.once('exit', (code, signal) => {
        const stderr = this.stderrText
        const msg = signal
          ? `MCP stdio process exited with signal ${signal}${stderr ? `: ${stderr}` : ''}`
          : `MCP stdio process exited with code ${String(code ?? 'unknown')}${stderr ? `: ${stderr}` : ''}`
        if (!this.closed) {
          this.exitError = new Error(msg)
        }
        this.buffer.clear()
        if (!settled) {
          settled = true
          reject(this.exitError ?? new Error(msg))
          return
        }
        if (!this.closed) {
          this.onerror?.(this.exitError!)
        }
        this.onclose?.()
      })
    })
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const child = this.child
    if (!child || this.closed || child.exitCode !== null || child.signalCode !== null) {
      throw this.exitError ?? new Error('MCP stdio process is not running')
    }
    const line = serializeMessage(message)
    await new Promise<void>((resolve, reject) => {
      if (child.stdin.destroyed || !child.stdin.writable) {
        reject(this.exitError ?? new Error('MCP stdio stdin is closed'))
        return
      }
      const ok = child.stdin.write(line, 'utf8', (err) => {
        if (err) reject(err)
        else if (!ok) resolve()
      })
      if (ok) resolve()
    })
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closed = true
    this.closePromise = (async () => {
      const child = this.child
      this.buffer.clear()
      if (child) {
        try { child.stdin.end() } catch { /* ignore */ }
        await terminateChildTree(child, this.opts.stopGraceMs ?? STDIO_STOP_GRACE_MS)
      }
      this.onclose?.()
    })()
    return this.closePromise
  }
}

export interface ToolOutputSpec {
  schema: Record<string, unknown>
  render: (args: unknown, value: { content: unknown[]; structuredContent?: unknown }) => Array<{ type: 'text'; text: string }>
}

export interface ToolDefinitionLike {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: ToolOutputSpec
  execute: (args: unknown, exec?: { signal?: AbortSignal; agent?: unknown }) => Promise<unknown>
  projectContent?: (exec: unknown, result: { isError?: boolean; value?: unknown; content?: unknown }) => unknown
}

export interface ToolRegistryLike {
  register(definition: ToolDefinitionLike): () => void
}

export interface AgentScopeLike {
  tools?: ToolRegistryLike | undefined
  get?(name: string): unknown
  systemPrompt?: {
    section(spec: { name: string; order: number; interpolate?: boolean; text: string | (() => string) }): () => void
    getSectionOrder?(name: string): number
  } | undefined
}

export interface BridgeLogger {
  info(message: string): void
  warn(message: string): void
}

const quietLogger: BridgeLogger = {
  info() {},
  warn() {},
}

export interface McpMountStatus {
  serverId: string
  slug: string
  name: string
  transport: EffectiveMcpMount['transport']
  status: 'connecting' | 'connected' | 'degraded' | 'auth_required' | 'closed'
  toolCount: number
  lastError?: string | undefined
}

export interface UnifiedMcpBridgeOptions {
  log?: BridgeLogger | undefined
  connectTimeoutMs?: number | undefined
  reconnectInitialMs?: number | undefined
  reconnectMaxMs?: number | undefined
  maxInstructionBytes?: number | undefined
  stdioStopGraceMs?: number | undefined
  monitorAgentId?: string | undefined
  reporterAgentId?: string | undefined
  /** Optional random function in [0, 1) for deterministic jitter in tests. */
  random?: (() => number) | undefined
}

interface RawMcpTool {
  name: string
  description?: string | undefined
  inputSchema?: Record<string, unknown> | undefined
  outputSchema?: Record<string, unknown> | undefined
  execution?: { taskSupport?: string | undefined } | undefined
}

interface MountEntry {
  agentId: string
  scope: AgentScopeLike
  mount: EffectiveMcpMount
  fingerprint: string
  status: McpMountStatus['status']
  lastError?: string | undefined
  client: Client | undefined
  transport: Transport | undefined
  disposers: Map<string, () => void>
  extraDisposers: Array<() => void>
  reconnectTimer: ReturnType<typeof setTimeout> | undefined
  connectAbort: AbortController | undefined
  failedAttempts: number
  syncChain: Promise<void>
  reconnecting: Promise<void> | undefined
  instructionsText: string
  closed: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sortedRecord(rec: Record<string, string> | undefined): Array<[string, string]> {
  if (!rec) return []
  return Object.entries(rec).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

export function mountFingerprint(mount: EffectiveMcpMount): string {
  const canonical = {
    serverId: mount.serverId,
    slug: mount.slug,
    transport: mount.transport,
    url: mount.url ?? null,
    headers: sortedRecord(mount.headers),
    command: mount.command ?? null,
    args: mount.args ?? [],
    cwd: mount.cwd ?? null,
    env: sortedRecord(mount.env),
    allowedTools: Array.isArray(mount.allowedTools) ? [...mount.allowedTools] : null,
    toolCallTimeoutMs: mount.toolCallTimeoutMs ?? null,
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

export function isMcpSessionNotFoundError(err: unknown): boolean {
  if (!err) return false
  if (err instanceof StreamableHTTPError && err.code === 404) return true
  const rec = err as { code?: unknown; status?: unknown; message?: unknown }
  if (rec.code === 404 || rec.status === 404) return true
  const msg = err instanceof Error ? err.message : String(rec.message ?? err)
  return /\b404\b/.test(msg) || /session ended/i.test(msg) || /session not found/i.test(msg)
}

export function isMcpAuthRequiredError(err: unknown): boolean {
  if (!err) return false
  const rec = err as { code?: unknown; data?: unknown; message?: unknown }
  if (rec.code === -32001) return true
  if (isRecord(rec.data) && rec.data.code === 'auth_required') return true
  const msg = err instanceof Error ? err.message : String(rec.message ?? err)
  return /-32001|auth_required|sign in needed/i.test(msg)
}

export function extractMcpErrorText(err: unknown, mount?: EffectiveMcpMount): string {
  let raw = err instanceof Error ? err.message : String(err ?? 'unknown MCP error')
  if (mount?.headers) {
    for (const secretVal of Object.values(mount.headers)) {
      if (secretVal && secretVal.length >= 6) {
        raw = raw.split(secretVal).join('<redacted>')
      }
    }
  }
  if (mount?.env) {
    for (const secretVal of Object.values(mount.env)) {
      if (secretVal && secretVal.length >= 6) {
        raw = raw.split(secretVal).join('<redacted>')
      }
    }
  }
  return raw.slice(0, 1_500)
}

export function extractMcpContentText(content: unknown[], toolName: string): string {
  const parts: string[] = []
  for (const item of content) {
    if (!isRecord(item)) {
      parts.push('[unsupported MCP content block]')
      continue
    }
    switch (item.type) {
      case 'text':
        if (typeof item.text === 'string') parts.push(item.text)
        break
      case 'image':
        parts.push(`[image: ${typeof item.mimeType === 'string' ? item.mimeType : 'unknown'}]`)
        break
      case 'resource_link':
        if (typeof item.name === 'string' && typeof item.uri === 'string') {
          parts.push(`Resource link: ${item.name} (${item.uri})`)
        } else {
          parts.push('[resource link unavailable]')
        }
        break
      case 'audio':
        parts.push(`[audio result: ${typeof item.mimeType === 'string' ? item.mimeType : 'unknown'}]`)
        break
      case 'resource':
        parts.push('[embedded resource]')
        break
      default:
        parts.push(`[unsupported MCP content type: ${String(item.type)}]`)
    }
  }
  const joined = parts.join('\n').trim()
  return joined !== '' ? joined : `(${toolName} returned no model-visible content)`
}

function isToolAllowed(rawName: string, allowedTools: string[] | null | undefined): boolean {
  if (allowedTools === null || allowedTools === undefined) return true
  return allowedTools.includes(rawName)
}

function normalizeInputSchema(raw: unknown): Record<string, unknown> {
  if (isRecord(raw) && raw.type === 'object') return raw
  if (isRecord(raw)) return { type: 'object', properties: {}, ...raw }
  return { type: 'object', properties: {} }
}

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

async function tryProjectImages(
  scope: AgentScopeLike,
  exec: { signal?: AbortSignal; agent?: unknown } | undefined,
  content: unknown[],
  rawName: string,
): Promise<unknown[] | undefined> {
  const attachments = scope.get?.('attachments') as
    | { saveImages?: (imgs: Array<{ data: Buffer; mediaType: string }>) => Promise<unknown[]> }
    | undefined
  const llm = scope.get?.('llm') as
    | { resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<{ inputModalities?: string[] }> }
    | undefined
  if (!attachments?.saveImages || !llm?.resolveModelInfo) return undefined

  const agent = exec?.agent as
    | { session?: { requestHeader?: () => { config?: { provider?: string; model?: string } } }; options?: { provider?: string; model?: string } }
    | undefined
  const routed = agent?.session?.requestHeader?.()?.config
  const provider = routed?.provider ?? agent?.options?.provider
  const model = routed?.model ?? agent?.options?.model
  if (!provider || !model) return undefined

  try {
    const info = await llm.resolveModelInfo(provider, model, exec?.signal)
    if (!info?.inputModalities?.includes('image')) return undefined
  } catch {
    return undefined
  }
  if (exec?.signal?.aborted) return undefined

  const decoded: Array<{ data: Buffer; mediaType: string }> = []
  const imageIndexes: number[] = []
  for (const [idx, item] of content.entries()) {
    if (!isRecord(item) || item.type !== 'image') continue
    if (typeof item.mimeType !== 'string' || !IMAGE_MEDIA_TYPES.has(item.mimeType)) return undefined
    if (typeof item.data !== 'string' || !CANONICAL_BASE64.test(item.data)) return undefined
    const buf = Buffer.from(item.data, 'base64')
    if (buf.toString('base64') !== item.data) return undefined
    imageIndexes.push(idx)
    decoded.push({ data: buf, mediaType: item.mimeType })
  }
  if (decoded.length === 0) return undefined

  try {
    const refs = await attachments.saveImages(decoded)
    const byIndex = new Map(imageIndexes.map((idx, offset) => [idx, refs[offset]]))
    const projected: unknown[] = []
    const textBuf: string[] = []
    const flush = () => {
      if (textBuf.length > 0) projected.push({ type: 'text', text: textBuf.splice(0).join('\n') })
    }
    for (const [idx, item] of content.entries()) {
      if (!isRecord(item)) continue
      if (item.type === 'text' && typeof item.text === 'string') textBuf.push(item.text)
      else if (item.type === 'image') {
        flush()
        projected.push({ type: 'image', attachment: byIndex.get(idx) })
      } else {
        textBuf.push(extractMcpContentText([item], rawName))
      }
    }
    flush()
    return projected.length > 0 ? projected : undefined
  } catch {
    return undefined
  }
}

function resolveToolRegistry(scope: AgentScopeLike): ToolRegistryLike {
  const fromGet = typeof scope.get === 'function' ? scope.get('tools') : undefined
  const reg = (fromGet ?? scope.tools) as ToolRegistryLike | undefined
  if (!reg || typeof reg.register !== 'function') {
    throw new Error('UnifiedMcpBridge requires target scope with tools.register()')
  }
  return reg
}

function isBuiltInWorkerAgent(
  agentId: string,
  opts: { monitorAgentId?: string | undefined; reporterAgentId?: string | undefined },
): boolean {
  const id = agentId.trim()
  if (!id) return true
  if (
    id === BUILTIN_MONITOR_AGENT_ID ||
    id === BUILTIN_REPORTER_AGENT_ID ||
    id === BUILTIN_MONITOR_BOT_NAME ||
    id === BUILTIN_REPORTER_BOT_NAME ||
    isBuiltinWorkerBotName(id)
  ) {
    return true
  }
  if (opts.monitorAgentId && id === opts.monitorAgentId) return true
  if (opts.reporterAgentId && id === opts.reporterAgentId) return true
  return !isSuperAgentEligibleForMcp(
    { id, kind: id === 'chief' ? 'super' : 'server-bot' },
    { monitorId: opts.monitorAgentId, reporterId: opts.reporterAgentId },
  )
}

export class UnifiedMcpBridge {
  private readonly log: BridgeLogger
  private readonly connectTimeoutMs: number
  private readonly reconnectInitialMs: number
  private readonly reconnectMaxMs: number
  private readonly maxInstructionBytes: number
  private readonly stdioStopGraceMs: number
  private readonly monitorAgentId: string | undefined
  private readonly reporterAgentId: string | undefined
  private readonly random: () => number
  private readonly agents = new Map<string, Map<string, MountEntry>>()
  private readonly agentQueues = new Map<string, Promise<void>>()
  private closed = false

  constructor(opts: UnifiedMcpBridgeOptions = {}) {
    this.log = opts.log ?? quietLogger
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.reconnectInitialMs = opts.reconnectInitialMs ?? DEFAULT_RECONNECT_INITIAL_MS
    this.reconnectMaxMs = opts.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS
    this.maxInstructionBytes = opts.maxInstructionBytes ?? DEFAULT_MAX_INSTRUCTION_BYTES
    this.stdioStopGraceMs = opts.stdioStopGraceMs ?? STDIO_STOP_GRACE_MS
    this.monitorAgentId = opts.monitorAgentId ?? process.env.ANYWHERE_BOT_AGENT_ID
    this.reporterAgentId = opts.reporterAgentId ?? process.env.ANYWHERE_REPORTER_AGENT_ID
    this.random = opts.random ?? Math.random
  }

  mountedAgentIds(): string[] {
    return [...this.agents.keys()]
  }

  getAgentStatuses(agentId: string): McpMountStatus[] {
    const map = this.agents.get(agentId)
    if (!map) return []
    return [...map.values()].map((e) => ({
      serverId: e.mount.serverId,
      slug: e.mount.slug,
      name: e.mount.name,
      transport: e.mount.transport,
      status: e.status,
      toolCount: e.disposers.size,
      ...(e.lastError !== undefined ? { lastError: e.lastError } : {}),
    }))
  }

  /**
   * Returns `true` iff `toolName` is currently mounted on `agentId` through this bridge (non-`anywhere`,
   * already filtered by `allowedTools`). Used by Project Bot runtime policy to authorize explicitly bound
   * third-party MCP tools while failing closed for any unregistered `mcp__*` tool name.
   */
  hasMountedTool(agentId: string, toolName: string): boolean {
    if (!agentId || !toolName) return false
    const map = this.agents.get(agentId)
    if (!map) return false
    for (const entry of map.values()) {
      if (!entry.closed && entry.disposers.has(toolName)) return true
    }
    return false
  }

  getClientForTest(agentId: string, serverId: string): Client | undefined {
    return this.agents.get(agentId)?.get(serverId)?.client
  }

  private enqueueAgentOp(agentId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.agentQueues.get(agentId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const guarded = next.catch(() => undefined)
    this.agentQueues.set(agentId, guarded)
    return next.finally(() => {
      if (this.agentQueues.get(agentId) === guarded) {
        this.agentQueues.delete(agentId)
      }
    })
  }

  /**
   * Reconcile all desired MCP mounts for one Super Agent.
   * Unchanged mounts remain untouched; removed/modified mounts tear down cleanly;
   * built-in workers (`ag_monitor`, `ag_reporter`, `监控员`, `报告员`) are strictly refused.
   * Individual mount failures never throw or disrupt healthy sibling servers (`failOnStartupError: false`).
   */
  async syncAgent(agentId: string, scope: AgentScopeLike, mounts: readonly EffectiveMcpMount[]): Promise<void> {
    if (this.closed) return
    await this.enqueueAgentOp(agentId, async () => {
      if (this.closed) return
      if (isBuiltInWorkerAgent(agentId, { monitorAgentId: this.monitorAgentId, reporterAgentId: this.reporterAgentId })) {
        await this.unmountAgentLocked(agentId)
        return
      }

      let current = this.agents.get(agentId)
      if (!current) {
        current = new Map()
        this.agents.set(agentId, current)
      }

      const desiredById = new Map<string, { mount: EffectiveMcpMount; fp: string }>()
      for (const m of mounts) {
        if (m.slug.toLowerCase() === 'anywhere') {
          this.log.warn(`mcp-bridge: ignoring reserved slug "anywhere" for agent ${agentId}`)
          continue
        }
        desiredById.set(m.serverId, { mount: m, fp: mountFingerprint(m) })
      }

      const toClose: MountEntry[] = []
      for (const [serverId, entry] of current) {
        const wanted = desiredById.get(serverId)
        if (!wanted || wanted.fp !== entry.fingerprint || entry.scope !== scope) {
          current.delete(serverId)
          toClose.push(entry)
        }
      }
      await Promise.all(toClose.map((entry) => this.closeEntry(entry)))

      const toStart: MountEntry[] = []
      for (const [serverId, { mount, fp }] of desiredById) {
        if (current.has(serverId)) continue
        const entry: MountEntry = {
          agentId,
          scope,
          mount,
          fingerprint: fp,
          status: 'connecting',
          client: undefined,
          transport: undefined,
          disposers: new Map(),
          extraDisposers: [],
          reconnectTimer: undefined,
          connectAbort: undefined,
          failedAttempts: 0,
          syncChain: Promise.resolve(),
          reconnecting: undefined,
          instructionsText: '',
          closed: false,
        }
        current.set(serverId, entry)
        toStart.push(entry)
      }

      if (current.size === 0) {
        this.agents.delete(agentId)
      }

      await Promise.all(toStart.map((entry) => this.connectInitial(entry)))
    })
  }

  async unmountAgent(agentId: string): Promise<void> {
    await this.enqueueAgentOp(agentId, async () => {
      await this.unmountAgentLocked(agentId)
    })
  }

  private async unmountAgentLocked(agentId: string): Promise<void> {
    const map = this.agents.get(agentId)
    if (!map) return
    this.agents.delete(agentId)
    const entries = [...map.values()]
    map.clear()
    await Promise.all(entries.map((e) => this.closeEntry(e)))
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const agentIds = [...this.agents.keys()]
    await Promise.all(agentIds.map((id) => this.enqueueAgentOp(id, () => this.unmountAgentLocked(id))))
  }

  private createTransport(mount: EffectiveMcpMount): Transport {
    switch (mount.transport) {
      case 'stdio': {
        if (!mount.command) throw new Error(`stdio mount ${mount.slug} missing command`)
        return new DetachedStdioMcpTransport({
          command: mount.command,
          args: mount.args ?? [],
          env: buildScrubbedStdioEnv(mount.env),
          cwd: mount.cwd,
          stopGraceMs: this.stdioStopGraceMs,
        })
      }
      case 'sse': {
        if (!mount.url) throw new Error(`sse mount ${mount.slug} missing url`)
        return new SSEClientTransport(new URL(mount.url), {
          ...(mount.headers && Object.keys(mount.headers).length > 0
            ? { requestInit: { headers: mount.headers } }
            : {}),
        })
      }
      case 'streamable-http': {
        if (!mount.url) throw new Error(`streamable-http mount ${mount.slug} missing url`)
        return new StreamableHTTPClientTransport(new URL(mount.url), {
          ...(mount.headers && Object.keys(mount.headers).length > 0
            ? { requestInit: { headers: mount.headers } }
            : {}),
        })
      }
    }
  }

  private createClient(entry: MountEntry): Client {
    const client = new Client(
      { name: 'anywhereai-agents', version: '0.1.0' },
      { capabilities: {} },
    )
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      if (entry.closed || entry.client !== client) return
      void this.handleToolsListChanged(entry, client)
    })
    return client
  }

  private async handleToolsListChanged(entry: MountEntry, client: Client): Promise<void> {
    try {
      await this.enqueueSyncTools(entry, client)
    } catch (err) {
      if (entry.closed || entry.client !== client) return
      if (entry.mount.transport === 'streamable-http' && isMcpSessionNotFoundError(err)) {
        try {
          await this.reconnectEntry(entry)
          return
        } catch (reconnectErr) {
          if (entry.closed) return
          entry.status = isMcpAuthRequiredError(reconnectErr) ? 'auth_required' : 'degraded'
          entry.lastError = extractMcpErrorText(reconnectErr, entry.mount)
          this.log.warn(`mcp-bridge(${entry.mount.slug}): tools/list_changed reconnect failed (preserving prior tools): ${entry.lastError}`)
          return
        }
      }
      entry.status = isMcpAuthRequiredError(err) ? 'auth_required' : 'degraded'
      entry.lastError = extractMcpErrorText(err, entry.mount)
      this.log.warn(`mcp-bridge(${entry.mount.slug}): tools/list_changed refresh failed (preserving prior tools): ${entry.lastError}`)
    }
  }

  private attachSystemPromptSection(entry: MountEntry): void {
    const sp = entry.scope.systemPrompt
    if (!sp || typeof sp.section !== 'function') return
    try {
      const order = typeof sp.getSectionOrder === 'function' ? sp.getSectionOrder('MCP_SERVERS') : 700
      const dispose = sp.section({
        name: `mcp:${entry.mount.slug}`,
        order,
        interpolate: false,
        text: () => entry.instructionsText,
      })
      if (typeof dispose === 'function') entry.extraDisposers.push(dispose)
    } catch {
      // Optional on headless/mock scopes.
    }
  }

  private async connectInitial(entry: MountEntry): Promise<void> {
    if (entry.closed || this.closed) return
    this.attachSystemPromptSection(entry)
    try {
      await this.connectAndDiscover(entry)
    } catch (err) {
      if (entry.closed || this.closed) return
      entry.status = isMcpAuthRequiredError(err) ? 'auth_required' : 'degraded'
      entry.lastError = extractMcpErrorText(err, entry.mount)
      this.log.warn(`mcp-bridge(${entry.mount.slug}): initial connection failed: ${entry.lastError}`)
      this.scheduleReconnect(entry)
    }
  }

  private async connectAndDiscover(entry: MountEntry): Promise<void> {
    if (entry.closed || this.closed) return
    this.clearReconnectTimer(entry)
    entry.connectAbort?.abort(new Error('MCP reconnecting'))
    await this.closeTransportOnly(entry)

    const transport = this.createTransport(entry.mount)
    const client = this.createClient(entry)
    entry.client = client
    entry.transport = transport

    client.onclose = () => {
      if (entry.closed || entry.client !== client) return
      entry.client = undefined
      entry.transport = undefined
      if (entry.status === 'connected') {
        entry.status = 'degraded'
        this.scheduleReconnect(entry)
      }
    }
    client.onerror = (err) => {
      if (entry.closed || entry.client !== client) return
      const msg = extractMcpErrorText(err, entry.mount)
      entry.lastError = msg
      if (isMcpAuthRequiredError(err)) entry.status = 'auth_required'
    }

    const ac = new AbortController()
    entry.connectAbort = ac
    const timer = setTimeout(() => {
      ac.abort(new Error(`MCP connect timed out after ${this.connectTimeoutMs}ms`))
    }, this.connectTimeoutMs)
    timer.unref?.()

    try {
      await client.connect(transport, { signal: ac.signal, timeout: this.connectTimeoutMs })
      if (entry.closed || entry.client !== client) {
        await client.close().catch(() => undefined)
        await transport.close().catch(() => undefined)
        return
      }
      const rawInstructions = client.getInstructions()?.trimEnd() ?? ''
      if (rawInstructions) {
        const formatted = `### MCP server: ${entry.mount.slug}\n\n${rawInstructions}`
        entry.instructionsText = Buffer.byteLength(formatted) <= this.maxInstructionBytes
          ? formatted
          : formatted.slice(0, this.maxInstructionBytes)
      } else {
        entry.instructionsText = ''
      }
      await this.enqueueSyncTools(entry, client, ac.signal)
      if (entry.closed || entry.client !== client) return
      entry.status = 'connected'
      entry.lastError = undefined
      entry.failedAttempts = 0
    } catch (err) {
      if (entry.client === client) {
        entry.client = undefined
        entry.transport = undefined
      }
      await client.close().catch(() => undefined)
      await transport.close().catch(() => undefined)
      throw err
    } finally {
      clearTimeout(timer)
      if (entry.connectAbort === ac) {
        entry.connectAbort = undefined
      }
    }
  }

  private enqueueSyncTools(entry: MountEntry, client: Client, signal?: AbortSignal): Promise<void> {
    const run = entry.syncChain.then(() => this.syncToolsTwoPhase(entry, client, signal))
    entry.syncChain = run.catch(() => undefined)
    return run
  }

  private async fetchAllTools(
    entry: MountEntry,
    client: Client,
    signal?: AbortSignal,
  ): Promise<RawMcpTool[]> {
    if (client.getServerCapabilities()?.tools === undefined) return []
    const out: RawMcpTool[] = []
    let cursor: string | undefined
    const seenCursors = new Set<string>()
    for (let page = 0; page < MAX_TOOLS_PAGES; page++) {
      if (entry.closed || entry.client !== client) return []
      const res = await client.listTools(
        cursor !== undefined ? { cursor } : undefined,
        { ...(signal ? { signal } : {}), timeout: this.connectTimeoutMs },
      )
      for (const tool of res.tools ?? []) {
        if (out.length >= MAX_TOOLS_COUNT) break
        out.push({
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema as Record<string, unknown> } : {}),
          ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema as Record<string, unknown> } : {}),
          ...(tool.execution !== undefined ? { execution: tool.execution } : {}),
        })
      }
      if (out.length >= MAX_TOOLS_COUNT || !res.nextCursor) break
      if (seenCursors.has(res.nextCursor)) {
        throw new Error(`mcp-bridge(${entry.mount.slug}): pagination cursor cycle in tools/list`)
      }
      seenCursors.add(res.nextCursor)
      cursor = res.nextCursor
    }
    return out
  }

  private async syncToolsTwoPhase(
    entry: MountEntry,
    client: Client,
    signal?: AbortSignal,
  ): Promise<void> {
    if (entry.closed || entry.client !== client) return

    // Phase 1: Fetch & build complete staged tool definitions before touching existing registrations.
    // Never call reconnectEntry() inside syncChain/connectAndDiscover (would self-deadlock on 404);
    // callers outside connectAndDiscover (handleToolsListChanged) handle 404 reconnects after syncChain settles.
    const rawTools = await this.fetchAllTools(entry, client, signal)

    if (entry.closed || entry.client !== client) return

    const staged = new Map<string, ToolDefinitionLike>()
    const seenRaw = new Set<string>()
    for (const tool of rawTools) {
      if (seenRaw.has(tool.name)) {
        throw new Error(`mcp-bridge(${entry.mount.slug}): duplicate tool "${tool.name}" in tools/list`)
      }
      seenRaw.add(tool.name)
      if (!isToolAllowed(tool.name, entry.mount.allowedTools)) continue
      const publicName = publicMcpToolName(entry.mount.slug, tool.name)
      if (staged.has(publicName)) {
        throw new Error(`mcp-bridge(${entry.mount.slug}): public tool name collision "${publicName}"`)
      }
      staged.set(publicName, this.buildToolDefinition(entry, tool, publicName))
    }

    if (entry.closed) return

    // Phase 2: Atomic swap — dispose previous registrations only after staged fetch/build succeeded.
    const registry = resolveToolRegistry(entry.scope)
    for (const dispose of entry.disposers.values()) {
      try { dispose() } catch { /* ignore */ }
    }
    entry.disposers.clear()

    const nextDisposers = new Map<string, () => void>()
    entry.disposers = nextDisposers
    try {
      for (const [publicName, def] of staged) {
        // Pre-mark key so synchronous `tools/change` listeners triggered during `register(def)`
        // immediately observe `hasMountedTool(agentId, publicName) === true`.
        nextDisposers.set(publicName, () => {})
        try {
          nextDisposers.set(publicName, registry.register(def))
        } catch (err) {
          nextDisposers.delete(publicName)
          throw err
        }
      }
    } catch (err) {
      for (const dispose of nextDisposers.values()) {
        try { dispose() } catch { /* ignore */ }
      }
      entry.disposers = new Map()
      throw err
    }
  }

  private buildToolDefinition(
    entry: MountEntry,
    rawTool: RawMcpTool,
    publicName: string,
  ): ToolDefinitionLike {
    const projections = new WeakMap<object, { value: unknown; content: unknown[] }>()
    const timeoutMs = entry.mount.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS
    return {
      name: publicName,
      description: rawTool.description ?? '',
      parameters: normalizeInputSchema(rawTool.inputSchema),
      output: {
        schema: {
          type: 'object',
          properties: {
            content: { type: 'array', items: {} },
            structuredContent: {},
          },
          required: ['content'],
          additionalProperties: false,
        },
        render(_args, value) {
          return [{
            type: 'text',
            text: extractMcpContentText(Array.isArray(value?.content) ? value.content : [], rawTool.name),
          }]
        },
      },
      execute: async (args, exec) => {
        if (entry.closed) {
          throw new Error(`MCP server "${entry.mount.name}" is closed`)
        }
        if (!isToolAllowed(rawTool.name, entry.mount.allowedTools)) {
          throw new Error(`Tool "${rawTool.name}" is not in allowedTools for MCP server "${entry.mount.slug}"`)
        }
        if (rawTool.execution?.taskSupport === 'required') {
          throw new Error(`Tool "${rawTool.name}" requires task-based execution, which is unsupported`)
        }
        const argsObj = isRecord(args) ? args : {}
        const result = await this.invokeToolWithRecovery(entry, rawTool.name, argsObj, timeoutMs, exec?.signal)
        const content = Array.isArray(result.content) ? result.content : []
        if (result.isError === true) {
          throw new Error(extractMcpContentText(content, rawTool.name))
        }
        const value: { content: unknown[]; structuredContent?: unknown } = {
          content,
          ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
        }
        if (exec && content.some((b) => isRecord(b) && b.type === 'image')) {
          const projected = await tryProjectImages(entry.scope, exec, content, rawTool.name)
          if (projected) projections.set(exec, { value, content: projected })
        }
        return value
      },
      projectContent(exec, result) {
        if (!isRecord(exec)) return undefined
        const projected = projections.get(exec)
        if (!projected) return undefined
        projections.delete(exec)
        if (result?.isError) return undefined
        return projected.content
      },
    }
  }

  private async invokeToolWithRecovery(
    entry: MountEntry,
    rawToolName: string,
    argsObj: Record<string, unknown>,
    timeoutMs: number,
    parentSignal?: AbortSignal,
  ): Promise<{ content?: unknown[]; structuredContent?: unknown; isError?: boolean }> {
    if (!entry.client) {
      await this.reconnectEntry(entry)
    }
    const callOnce = async () => {
      const client = entry.client
      if (!client || entry.closed) {
        throw new Error(`MCP server "${entry.mount.slug}" is disconnected`)
      }
      const timeoutAc = new AbortController()
      const timer = setTimeout(() => {
        timeoutAc.abort(new Error(`MCP tool "${rawToolName}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      const combinedSignal = parentSignal
        ? AbortSignal.any([parentSignal, timeoutAc.signal])
        : timeoutAc.signal
      try {
        return await client.callTool(
          { name: rawToolName, arguments: argsObj },
          CallToolResultSchema,
          { signal: combinedSignal, timeout: timeoutMs },
        )
      } finally {
        clearTimeout(timer)
      }
    }

    try {
      const res = await callOnce()
      entry.status = 'connected'
      entry.lastError = undefined
      return res as { content?: unknown[]; structuredContent?: unknown; isError?: boolean }
    } catch (err) {
      if (
        entry.mount.transport === 'streamable-http' &&
        isMcpSessionNotFoundError(err) &&
        !entry.closed &&
        !parentSignal?.aborted
      ) {
        await this.reconnectEntry(entry)
        try {
          const retryRes = await callOnce()
          entry.status = 'connected'
          entry.lastError = undefined
          return retryRes as { content?: unknown[]; structuredContent?: unknown; isError?: boolean }
        } catch (retryErr) {
          throw this.normalizeCallError(entry, retryErr)
        }
      }
      throw this.normalizeCallError(entry, err)
    }
  }

  private normalizeCallError(entry: MountEntry, err: unknown): Error {
    const safeMsg = extractMcpErrorText(err, entry.mount)
    entry.lastError = safeMsg
    if (isMcpAuthRequiredError(err)) {
      entry.status = 'auth_required'
      return new Error(`MCP server "${entry.mount.name}" requires sign-in (auth_required: ${safeMsg})`)
    }
    if (err instanceof McpError) {
      return new Error(safeMsg)
    }
    return err instanceof Error ? new Error(safeMsg) : new Error(safeMsg)
  }

  private async reconnectEntry(entry: MountEntry): Promise<void> {
    if (entry.closed || this.closed) return
    if (entry.reconnecting) return entry.reconnecting
    entry.reconnecting = (async () => {
      try {
        await this.connectAndDiscover(entry)
      } finally {
        entry.reconnecting = undefined
      }
    })()
    return entry.reconnecting
  }

  private scheduleReconnect(entry: MountEntry): void {
    if (entry.closed || this.closed || entry.reconnectTimer !== undefined) return
    const attempt = entry.failedAttempts
    entry.failedAttempts += 1
    const baseDelay = Math.min(this.reconnectMaxMs, this.reconnectInitialMs * 2 ** Math.min(attempt, 10))
    const jitterFactor = 0.8 + this.random() * 0.4
    const delayMs = Math.max(10, Math.round(baseDelay * jitterFactor))
    const timer = setTimeout(() => {
      entry.reconnectTimer = undefined
      if (entry.closed || this.closed) return
      void this.reconnectEntry(entry).catch((err) => {
        if (entry.closed || this.closed) return
        entry.status = isMcpAuthRequiredError(err) ? 'auth_required' : 'degraded'
        entry.lastError = extractMcpErrorText(err, entry.mount)
        this.scheduleReconnect(entry)
      })
    }, delayMs)
    timer.unref?.()
    entry.reconnectTimer = timer
  }

  private clearReconnectTimer(entry: MountEntry): void {
    if (entry.reconnectTimer !== undefined) {
      clearTimeout(entry.reconnectTimer)
      entry.reconnectTimer = undefined
    }
  }

  private async closeTransportOnly(entry: MountEntry): Promise<void> {
    const client = entry.client
    const transport = entry.transport
    entry.client = undefined
    entry.transport = undefined
    if (client) {
      await client.close().catch(() => undefined)
    }
    if (transport) {
      await transport.close().catch(() => undefined)
    }
  }

  private async closeEntry(entry: MountEntry): Promise<void> {
    entry.closed = true
    entry.status = 'closed'
    this.clearReconnectTimer(entry)
    entry.connectAbort?.abort(new Error('MCP bridge closed'))
    for (const dispose of entry.disposers.values()) {
      try { dispose() } catch { /* ignore */ }
    }
    entry.disposers.clear()
    for (const dispose of entry.extraDisposers) {
      try { dispose() } catch { /* ignore */ }
    }
    entry.extraDisposers = []
    await this.closeTransportOnly(entry)
    await raceWithTimeout(
      entry.syncChain.catch(() => undefined),
      Math.min(this.connectTimeoutMs, 1_000),
    )
  }
}

export { UnifiedMcpBridge as AgentMcpMountManager }
