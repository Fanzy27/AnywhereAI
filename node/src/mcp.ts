/**
 * Device-side Stdio MCP probe (`node.mcp.test`) using a detached child process group,
 * scrubbed parent environment, non-JSON stdout banner resilience, bounded stderr capture,
 * paginated `tools/list`, and deterministic process-tree cleanup.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { publicMcpToolName, type McpCachedTool, type ParamsOf, type ResultOf } from '@anywhereai/protocol'

export const DEFAULT_STDIO_PROBE_TIMEOUT_MS = 30_000
export const MIN_STDIO_PROBE_TIMEOUT_MS = 500
export const MAX_STDIO_PROBE_TIMEOUT_MS = 120_000
export const STDIO_STOP_GRACE_MS = 1_500
export const STDIO_STDERR_BUDGET_BYTES = 16 * 1024
export const STDIO_MAX_READ_BUFFER_BYTES = 16 * 1024 * 1024
export const MAX_TOOLS_PAGES = 50
export const MAX_TOOLS_COUNT = 500

const SAFE_LOCALE_TEMP_VARS = ['LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TMP', 'TEMP', 'TZ'] as const
const FORBIDDEN_ENV_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_STDIO_TOOL_SCHEMA_BYTES = 32_768

/**
 * Build a scrubbed environment for stdio MCP child processes:
 * starts from SDK `getDefaultEnvironment()`, adds safe non-secret locale/temp vars,
 * never inherits parent secrets/tokens/keys/AA_* variables, then overlays explicit `userEnv`.
 */
export function buildScrubbedStdioEnv(userEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = { ...getDefaultEnvironment() }
  for (const key of SAFE_LOCALE_TEMP_VARS) {
    const val = process.env[key]
    if (typeof val === 'string' && val.length > 0 && !val.startsWith('()') && !val.includes('\0')) {
      env[key] = val
    }
  }
  if (userEnv) {
    for (const [k, v] of Object.entries(userEnv)) {
      if (
        !k ||
        FORBIDDEN_ENV_KEYS.has(k) ||
        k.includes('=') ||
        k.includes('\0') ||
        typeof v !== 'string' ||
        v.includes('\0')
      ) {
        continue
      }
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

  // Windows fallback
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

export interface DetachedStdioTransportOptions {
  command: string
  args: string[]
  env: Record<string, string>
  cwd?: string | undefined
  onFatalError?: ((err: Error) => void) | undefined
}

export class DetachedStdioProbeTransport implements Transport {
  onclose?: (() => void) | undefined
  onerror?: ((error: Error) => void) | undefined
  onmessage?: (<T extends JSONRPCMessage>(message: T) => void) | undefined
  setProtocolVersion?: ((version: string) => void) | undefined

  private readonly opts: DetachedStdioTransportOptions
  private readonly buffer = new ReadBuffer({ maxBufferSize: STDIO_MAX_READ_BUFFER_BYTES })
  private child: ChildProcessWithoutNullStreams | undefined
  private closePromise: Promise<void> | undefined
  private started = false
  private closed = false
  private stderrBytes = 0
  private stderrChunks: string[] = []
  private stderrTruncated = false
  private exitError: Error | undefined

  constructor(opts: DetachedStdioTransportOptions) {
    this.opts = opts
  }

  get stderrText(): string {
    const joined = this.stderrChunks.join('').trim()
    return this.stderrTruncated ? `${joined}\n... (truncated)` : joined
  }

  get earlyExitError(): Error | undefined {
    return this.exitError
  }

  async start(): Promise<void> {
    if (this.started) {
      throw new Error('DetachedStdioProbeTransport already started')
    }
    this.started = true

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
        // Ignore EPIPE when child terminates abruptly during write.
      })

      child.stderr.on('data', (chunk: Buffer) => {
        if (this.stderrTruncated) return
        const remaining = STDIO_STDERR_BUDGET_BYTES - this.stderrBytes
        if (remaining <= 0) {
          this.stderrTruncated = true
          return
        }
        if (chunk.byteLength > remaining) {
          this.stderrChunks.push(chunk.subarray(0, remaining).toString('utf8'))
          this.stderrBytes += remaining
          this.stderrTruncated = true
        } else {
          this.stderrChunks.push(chunk.toString('utf8'))
          this.stderrBytes += chunk.byteLength
        }
      })

      child.stdout.on('data', (chunk: Buffer) => {
        try {
          this.buffer.append(chunk)
        } catch (err) {
          const fatal = err instanceof Error ? err : new Error(String(err))
          this.exitError = fatal
          this.buffer.clear()
          this.onerror?.(fatal)
          this.opts.onFatalError?.(fatal)
          return
        }
        for (;;) {
          let message: JSONRPCMessage | null
          try {
            message = this.buffer.readMessage()
          } catch {
            // Skip non-JSON stdout banner or debug log lines cleanly (Orca pattern).
            continue
          }
          if (!message) break
          this.onmessage?.(message)
        }
      })

      child.stdout.on('error', (err) => {
        this.onerror?.(err)
      })

      let stderrEnded = false
      const onStderrDone = () => { stderrEnded = true }
      child.stderr.once('end', onStderrDone)
      child.stderr.once('close', onStderrDone)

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
        const finalizeExit = () => {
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
        }

        // Wait briefly (up to 50ms) for stderr pipe to flush after SIGCHLD so crash diagnostics are not lost.
        if (stderrEnded || this.closed) {
          finalizeExit()
        } else {
          let done = false
          const fire = () => {
            if (done) return
            done = true
            clearTimeout(drainTimer)
            child.stderr.off('end', fire)
            child.stderr.off('close', fire)
            finalizeExit()
          }
          const drainTimer = setTimeout(fire, 50)
          drainTimer.unref?.()
          child.stderr.once('end', fire)
          child.stderr.once('close', fire)
        }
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
        await terminateChildTree(child)
      }
      this.onclose?.()
    })()
    return this.closePromise
  }
}

function clampTimeout(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_STDIO_PROBE_TIMEOUT_MS
  return Math.min(Math.max(Math.trunc(raw), MIN_STDIO_PROBE_TIMEOUT_MS), MAX_STDIO_PROBE_TIMEOUT_MS)
}

function formatProbeError(
  err: unknown,
  transport: DetachedStdioProbeTransport,
  userEnv?: Record<string, string>,
): string {
  const base = err instanceof Error ? err.message : String(err ?? 'unknown stdio probe error')
  const stderr = transport.stderrText
  let combined = stderr && !base.includes(stderr) ? `${base} (${stderr})` : base
  if (userEnv) {
    for (const val of Object.values(userEnv)) {
      if (typeof val === 'string' && val.length >= 4) {
        combined = combined.replaceAll(val, '[redacted]')
      }
    }
  }
  if (combined.length <= 4_000) return combined
  return `${combined.slice(0, 3_980)}... (truncated)`
}

function boundStdioToolInputSchema(raw: unknown): McpCachedTool['inputSchema'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  try {
    if (Buffer.byteLength(JSON.stringify(raw), 'utf8') <= MAX_STDIO_TOOL_SCHEMA_BYTES) {
      return raw as McpCachedTool['inputSchema']
    }
  } catch {
    // Fall through to minimal schema
  }
  return { type: 'object' }
}

export async function probeStdioMcpServer(
  params: ParamsOf<'node.mcp.test'>,
): Promise<ResultOf<'node.mcp.test'>> {
  const startedAt = Date.now()

  if (params.cwd !== undefined) {
    if (params.cwd.includes('\0') || !isAbsolute(params.cwd)) {
      return { ok: false, latencyMs: Date.now() - startedAt, error: 'cwd must be an absolute path without NUL bytes' }
    }
    try {
      if (!existsSync(params.cwd) || !statSync(params.cwd).isDirectory()) {
        return { ok: false, latencyMs: Date.now() - startedAt, error: `cwd does not exist or is not a directory: ${params.cwd}` }
      }
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: `cwd is not accessible: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  const timeoutMs = clampTimeout(params.timeoutMs)
  const env = buildScrubbedStdioEnv(params.env)
  const ac = new AbortController()
  const transport = new DetachedStdioProbeTransport({
    command: params.command,
    args: params.args ?? [],
    env,
    cwd: params.cwd,
    onFatalError: (err) => {
      if (!ac.signal.aborted) ac.abort(err)
    },
  })
  const client = new Client({ name: 'anywhereai-node', version: '0.1.0' })

  const timer = setTimeout(() => {
    ac.abort(new Error(`stdio MCP probe timed out after ${timeoutMs}ms`))
  }, timeoutMs)
  timer.unref?.()

  let negotiatedProtocolVersion: string | undefined
  let resolvedProtocolVersion: string | undefined

  try {
    const origSetProtocolVersion = transport.setProtocolVersion?.bind(transport)
    transport.setProtocolVersion = (version: string) => {
      negotiatedProtocolVersion = version
      origSetProtocolVersion?.(version)
    }

    const raceWithTimeout = async <T>(work: Promise<T>): Promise<T> => {
      if (ac.signal.aborted) {
        throw ac.signal.reason instanceof Error ? ac.signal.reason : new Error('stdio MCP probe timed out')
      }
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
          reject(ac.signal.reason instanceof Error ? ac.signal.reason : new Error(`stdio MCP probe timed out after ${timeoutMs}ms`))
        }
        ac.signal.addEventListener('abort', onAbort, { once: true })
        work.then(
          (v) => {
            ac.signal.removeEventListener('abort', onAbort)
            resolve(v)
          },
          (err) => {
            ac.signal.removeEventListener('abort', onAbort)
            reject(err)
          },
        )
      })
    }

    await raceWithTimeout(client.connect(transport, { signal: ac.signal, timeout: timeoutMs }))
    resolvedProtocolVersion = negotiatedProtocolVersion

    const tools: McpCachedTool[] = []
    if (client.getServerCapabilities()?.tools) {
      let cursor: string | undefined
      const seenCursors = new Set<string>()
      for (let page = 0; page < MAX_TOOLS_PAGES; page++) {
        const res = await raceWithTimeout(
          client.listTools(cursor ? { cursor } : undefined, { signal: ac.signal, timeout: timeoutMs }),
        )
        for (const t of res.tools ?? []) {
          if (tools.length >= MAX_TOOLS_COUNT) break
          if (typeof t.name !== 'string' || t.name.length === 0 || t.name.length > 200) continue
          const boundedSchema = boundStdioToolInputSchema(t.inputSchema)
          tools.push({
            name: t.name,
            publicName: publicMcpToolName('probe', t.name),
            ...(typeof t.description === 'string' ? { description: t.description.slice(0, 8_000) } : {}),
            ...(boundedSchema !== undefined ? { inputSchema: boundedSchema } : {}),
          })
        }
        if (tools.length >= MAX_TOOLS_COUNT || !res.nextCursor) break
        if (seenCursors.has(res.nextCursor)) {
          throw new Error('pagination cursor cycle detected in tools/list')
        }
        seenCursors.add(res.nextCursor)
        cursor = res.nextCursor
      }
    }

    const version = client.getServerVersion()
    const instructions = client.getInstructions()

    return {
      ok: true,
      latencyMs: Math.max(0, Date.now() - startedAt),
      ...(version
        ? {
            serverInfo: {
              ...(typeof version.name === 'string' ? { name: version.name.slice(0, 300) } : {}),
              ...(typeof version.version === 'string' ? { version: version.version.slice(0, 120) } : {}),
              ...(typeof version.title === 'string' ? { title: version.title.slice(0, 300) } : {}),
            },
          }
        : {}),
      ...(resolvedProtocolVersion ? { protocolVersion: resolvedProtocolVersion.slice(0, 100) } : {}),
      ...(typeof instructions === 'string' ? { instructions: instructions.slice(0, 100_000) } : {}),
      tools,
    }
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: formatProbeError(err, transport, params.env),
    }
  } finally {
    clearTimeout(timer)
    await client.close().catch(() => undefined)
    await transport.close().catch(() => undefined)
  }
}
