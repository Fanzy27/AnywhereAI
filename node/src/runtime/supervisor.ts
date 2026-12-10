/**
 * POSIX process-group supervisor for agent CLIs.
 * Adapted from Orca's `src/main/provider-process/provider-process-supervisor.ts` (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 *
 * Guarantees:
 *  - Every spawned agent CLI runs in its own detached process group (`detached: true`).
 *  - Clears `ELECTRON_RUN_AS_NODE` in the child environment while bootstrapping the inline supervisor via `process.execPath`.
 *  - Polls parent `ppid` every 100ms; if the Node/Electron host crashes (`SIGKILL`), the supervisor drains/reaps the entire
 *    provider process group (`SIGTERM` -> grace -> `SIGKILL -pgid`) so no orphaned CLIs or tool subprocesses survive.
 *  - Drains stdout/stderr pipes before exiting so final one-shot responses or error lines are never truncated.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'

export const PROVIDER_STDIN_END_GRACE_MS = 1_000
export const PROVIDER_SIGTERM_GRACE_MS = 3_000
export const PROVIDER_BRIEF_SIGTERM_GRACE_MS = 1_000
export const PROVIDER_GROUP_REAP_TIMEOUT_MS = 1_500
export const PROVIDER_OUTPUT_DRAIN_TIMEOUT_MS = 1_000
export const PROVIDER_SUPERVISOR_REAP_NOW_SIGNAL = 'SIGUSR2'
export const PROVIDER_SPAWN_FAILURE_MARKER = '__AA_PROVIDER_SPAWN_FAILURE__:'

export const PROVIDER_SUPERVISOR_MAX_STOP_MS =
  PROVIDER_STDIN_END_GRACE_MS +
  PROVIDER_SIGTERM_GRACE_MS +
  PROVIDER_GROUP_REAP_TIMEOUT_MS +
  PROVIDER_OUTPUT_DRAIN_TIMEOUT_MS

export type ProviderSupervisorLifetime = 'session' | 'one-shot'
export type ProviderCloseRequest = 'stdin-end' | 'stdin-end-and-sigterm'

export interface SupervisedLaunchOptions {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  lifetime?: ProviderSupervisorLifetime
  closeRequest?: ProviderCloseRequest
  stdinEndGraceMs?: number
  sigtermGraceMs?: number
  /** Report the spawned child's process group id (pgid) over IPC so the ownership journal can record it. */
  reportPgid?: boolean
  /** Disable POSIX supervisor wrapper (mostly for unit tests on synthetic environments). */
  direct?: boolean
  /** Forward `windowsVerbatimArguments` to `child_process.spawn` (needed for `cmd.exe /d /s /c` fallback on Windows). */
  windowsVerbatimArguments?: boolean
  /**
   * Explicit environment overrides applied AFTER supervisor sanitization (e.g. preserving
   * `ELECTRON_RUN_AS_NODE=1` when a caller intentionally launches an Electron-backed CLI without
   * leaking the parent host's inherited `ELECTRON_RUN_AS_NODE`).
   */
  preserveEnv?: Record<string, string>
}

export interface SupervisedProcess {
  readonly child: ChildProcess
  /** Resolves to the provider's PGID (POSIX) or PID (Windows/direct), or null if spawn failed. */
  readonly pgid: Promise<number | null>
  /** Gracefully stop the process group (end stdin -> SIGTERM -> SIGKILL after grace). */
  stop(opts?: { immediate?: boolean }): Promise<void>
  /** Ask the supervisor to immediately escalate to SIGKILL if already stopping, or SIGTERM/SIGKILL now. */
  reapNow(): void
}

const PROVIDER_ONLY_NODE_ENV_KEYS = ['NODE_OPTIONS', 'NODE_REPL_EXTERNAL_MODULE'] as const

function assertGraceWithin(name: string, graceMs: number, maxMs: number): void {
  if (!Number.isInteger(graceMs) || graceMs < 0 || graceMs > maxMs) {
    throw new RangeError(`Provider supervisor ${name} grace ${String(graceMs)} ms is outside 0-${String(maxMs)} ms`)
  }
}

/** Dependency-free inline supervisor script run inside `process.execPath -e ...`. */
export const POSIX_PROVIDER_SUPERVISOR_SCRIPT = `
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const spec = JSON.parse(Buffer.from(process.env.AA_PROVIDER_SUPERVISOR_SPEC, 'base64').toString())
const [providerCommand, ...providerArgs] = process.argv.slice(1)
const ownerGone = () => process.ppid !== spec.ownerPid
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => stopProviderGroup(signal))
process.on(${JSON.stringify(PROVIDER_SUPERVISOR_REAP_NOW_SIGNAL)}, () => {
  sigtermGraceCut = true
  stopProviderGroup('SIGTERM')
})
if (ownerGone()) process.exit(1)
const childEnv = { ...process.env, ...spec.nodeEnv }
delete childEnv.AA_PROVIDER_SUPERVISOR_SPEC
delete childEnv.ELECTRON_RUN_AS_NODE
if (spec.preserveEnv) Object.assign(childEnv, spec.preserveEnv)
const exitWithSpawnFailure = (error, thrown) => {
  const report = { thrown, code: (error && error.code) || 'UNKNOWN', message: String(error && error.message) }
  try { fs.writeSync(2, ${JSON.stringify(PROVIDER_SPAWN_FAILURE_MARKER)} + JSON.stringify(report) + '\\n') } catch {}
  process.exit(127)
}
const reports = typeof process.send === 'function'
const reportShield = reports ? fs.openSync('/dev/null', 'r') : null
let child
try {
  child = spawn(providerCommand, providerArgs, {
    cwd: spec.cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe', ...(reportShield === null ? [] : [reportShield])],
    detached: true,
  })
} catch (error) {
  exitWithSpawnFailure(error, true)
}
if (reports) {
  try { fs.closeSync(reportShield) } catch {}
  const disconnect = () => { try { process.disconnect() } catch {} }
  try {
    if (child.pid) process.send({ pgid: child.pid }, disconnect)
    else disconnect()
  } catch { disconnect() }
}
let timer
let ownerShutdownTimer
let settling = false
let sigtermGraceCut = false
let providerExited = false
const providerGroupExists = () => {
  if (!child.pid) return false
  try {
    process.kill(-child.pid, 0)
    return true
  } catch (error) {
    return Boolean(error && error.code !== 'ESRCH')
  }
}
const waitForProviderGroupExit = async (timeoutMs, stopWaiting = () => false) => {
  const deadline = Date.now() + timeoutMs
  while (providerGroupExists()) {
    if (Date.now() >= deadline || stopWaiting()) return false
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return true
}
const reapOwnedProviderGroup = async () => {
  if (!child.pid) return false
  try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
    if (error && error.code !== 'ESRCH') return false
  }
  return waitForProviderGroupExit(${String(PROVIDER_GROUP_REAP_TIMEOUT_MS)})
}
const finishWithProviderOutcome = (code, signal) => {
  if (!signal) return process.exit(code ?? 1)
  process.removeAllListeners(signal)
  process.kill(process.pid, signal)
}
const stopProviderGroup = (receivedSignal) => {
  if (settling) return
  settling = true
  clearInterval(timer)
  if (ownerShutdownTimer) clearTimeout(ownerShutdownTimer)
  try { process.kill(-child.pid, 'SIGTERM') } catch {}
  const graceOver = () => sigtermGraceCut || (spec.lifetime === 'one-shot' && providerExited)
  void waitForProviderGroupExit(spec.sigtermGraceMs, graceOver)
    .then((exited) => exited || reapOwnedProviderGroup())
    .then((reaped) => {
      if (!reaped) return process.exit(1)
      finishWithProviderOutcome(137, receivedSignal)
    })
}
const scheduleOwnerShutdown = () => {
  if (settling || ownerShutdownTimer) return
  ownerShutdownTimer = setTimeout(() => stopProviderGroup(null), spec.stdinEndGraceMs)
  ownerShutdownTimer.unref()
}
if (spec.lifetime !== 'one-shot') {
  process.stdin.once('end', scheduleOwnerShutdown)
  process.stdin.once('close', scheduleOwnerShutdown)
}
if (child.pid) {
  process.stdin.pipe(child.stdin)
  child.stdout.pipe(process.stdout)
  child.stderr.pipe(process.stderr)
  for (const stream of [process.stdin, process.stdout, process.stderr, child.stdin, child.stdout, child.stderr]) {
    stream.on('error', () => {})
  }
}
const drainProviderOutput = () => {
  const ended = (stream) => stream.readableEnded || stream.destroyed ? null : new Promise((resolve) => {
    stream.once('end', resolve)
    stream.once('close', resolve)
  })
  const flushed = (stream) => new Promise((resolve) => stream.write('', resolve))
  const drained = Promise.all([child.stdout, child.stderr].map(ended))
    .then(() => Promise.all([process.stdout, process.stderr].map(flushed)))
  return Promise.race([drained, new Promise((resolve) => setTimeout(resolve, ${String(PROVIDER_OUTPUT_DRAIN_TIMEOUT_MS)}))])
}
const reapProviderExit = async (code, signal) => {
  if (settling) return
  settling = true
  clearInterval(timer)
  if (ownerShutdownTimer) clearTimeout(ownerShutdownTimer)
  if (!(await reapOwnedProviderGroup())) return process.exit(1)
  await drainProviderOutput()
  finishWithProviderOutcome(code, signal)
}
timer = setInterval(() => {
  if (!ownerGone()) return
  clearInterval(timer)
  process.stdin.unpipe(child.stdin)
  try { child.stdin.end() } catch {}
  if (spec.lifetime === 'one-shot' || spec.closeRequest !== 'stdin-end') return stopProviderGroup(null)
  scheduleOwnerShutdown()
}, 100)
timer.unref()
child.once('error', (error) => {
  clearInterval(timer)
  exitWithSpawnFailure(error, false)
})
child.once('exit', (code, signal) => {
  providerExited = true
  void reapProviderExit(code, signal)
})
`

/** Build the command/args/env needed to run `command` under the POSIX process-group supervisor. */
export function buildSupervisedPosixLaunch(
  opts: SupervisedLaunchOptions,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const stdinEndGraceMs = opts.stdinEndGraceMs ?? PROVIDER_STDIN_END_GRACE_MS
  const sigtermGraceMs = opts.sigtermGraceMs ?? PROVIDER_SIGTERM_GRACE_MS
  assertGraceWithin('stdin-end', stdinEndGraceMs, PROVIDER_STDIN_END_GRACE_MS)
  assertGraceWithin('SIGTERM', sigtermGraceMs, PROVIDER_SIGTERM_GRACE_MS)

  const supervisorEnv: NodeJS.ProcessEnv = { ...opts.env }
  const nodeEnv: Record<string, string> = {}
  for (const key of PROVIDER_ONLY_NODE_ENV_KEYS) {
    const value = supervisorEnv[key]
    delete supervisorEnv[key]
    if (value !== undefined) nodeEnv[key] = value
  }
  const supervisorSpec = Buffer.from(
    JSON.stringify({
      cwd: opts.cwd,
      ownerPid: process.pid,
      lifetime: opts.lifetime ?? 'session',
      closeRequest: opts.closeRequest ?? 'stdin-end-and-sigterm',
      stdinEndGraceMs,
      sigtermGraceMs,
      nodeEnv,
      ...(opts.preserveEnv && Object.keys(opts.preserveEnv).length > 0 ? { preserveEnv: opts.preserveEnv } : {}),
    }),
  ).toString('base64')

  return {
    command: process.execPath,
    args: ['-e', POSIX_PROVIDER_SUPERVISOR_SCRIPT, '--', opts.command, ...opts.args],
    env: {
      ...supervisorEnv,
      ELECTRON_RUN_AS_NODE: '1',
      AA_PROVIDER_SUPERVISOR_SPEC: supervisorSpec,
    },
  }
}

/** Parse a `PROVIDER_SPAWN_FAILURE_MARKER` stderr line emitted when the supervised child failed to spawn. */
export function parseSpawnFailureLine(line: string): { code: string; message: string; thrown: boolean } | null {
  const idx = line.indexOf(PROVIDER_SPAWN_FAILURE_MARKER)
  if (idx === -1) return null
  try {
    const parsed = JSON.parse(line.slice(idx + PROVIDER_SPAWN_FAILURE_MARKER.length)) as Record<string, unknown>
    return {
      code: typeof parsed['code'] === 'string' ? parsed['code'] : 'UNKNOWN',
      message: typeof parsed['message'] === 'string' ? parsed['message'] : 'spawn failed',
      thrown: parsed['thrown'] === true,
    }
  } catch {
    return null
  }
}

/** Build `child_process.spawn` options for direct/Windows launches (strips inherited `ELECTRON_RUN_AS_NODE`, applies explicit `preserveEnv`, and forwards `windowsVerbatimArguments`). */
export function buildDirectSpawnOptions(opts: SupervisedLaunchOptions): SpawnOptions {
  const childEnv: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(opts.env)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') continue
    childEnv[key] = value
  }
  if (opts.preserveEnv) {
    Object.assign(childEnv, opts.preserveEnv)
  }
  return {
    cwd: opts.cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    ...(opts.windowsVerbatimArguments !== undefined
      ? { windowsVerbatimArguments: opts.windowsVerbatimArguments }
      : {}),
  }
}

/** Spawn an agent CLI process wrapped in the POSIX process-group supervisor (or direct on Windows). */
export function spawnSupervisedProcess(opts: SupervisedLaunchOptions): SupervisedProcess {
  const useSupervisor = !opts.direct && process.platform !== 'win32'
  let child: ChildProcess
  let resolvePgid!: (v: number | null) => void
  const pgid = new Promise<number | null>((resolve) => { resolvePgid = resolve })
  let pgidSettled = false
  const settlePgid = (v: number | null): void => {
    if (!pgidSettled) { pgidSettled = true; resolvePgid(v) }
  }

  let exited = false
  let exitPromise: Promise<void> | undefined
  let resolveExit: (() => void) | undefined
  const markExited = (): void => {
    if (exited) return
    exited = true
    settlePgid(null)
    resolveExit?.()
  }

  if (useSupervisor) {
    const spec = buildSupervisedPosixLaunch(opts)
    const reportPgid = opts.reportPgid !== false
    child = spawn(spec.command, spec.args, {
      cwd: opts.cwd,
      env: spec.env,
      stdio: reportPgid ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    if (reportPgid) {
      child.on('message', (msg: unknown) => {
        if (msg && typeof msg === 'object' && typeof (msg as { pgid?: unknown }).pgid === 'number') {
          settlePgid((msg as { pgid: number }).pgid)
        }
      })
    } else {
      settlePgid(child.pid ?? null)
    }
    child.once('exit', markExited)
    child.once('error', markExited)
  } else {
    child = spawn(opts.command, opts.args, buildDirectSpawnOptions(opts))
    settlePgid(child.pid ?? null)
    child.once('exit', markExited)
    child.once('error', markExited)
  }

  const waitExit = (): Promise<void> => {
    if (exited || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    if (!exitPromise) {
      exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve
      })
    }
    return exitPromise
  }

  const reapNow = (): void => {
    if (exited || child.exitCode !== null || child.signalCode !== null) return
    try {
      child.kill(useSupervisor ? PROVIDER_SUPERVISOR_REAP_NOW_SIGNAL : 'SIGKILL')
    } catch { /* already gone */ }
  }

  const stop = async (stopOpts: { immediate?: boolean } = {}): Promise<void> => {
    if (exited || child.exitCode !== null || child.signalCode !== null) return
    const wait = waitExit()
    try { child.stdin?.end() } catch { /* ignore */ }
    if (stopOpts.immediate) {
      reapNow()
    } else {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        void pgid.then((id) => {
          if (useSupervisor && id && process.platform !== 'win32') {
            try { process.kill(-id, 'SIGKILL') } catch { /* ignore */ }
          }
        })
        resolve()
      }, stopOpts.immediate ? PROVIDER_GROUP_REAP_TIMEOUT_MS + 500 : PROVIDER_SUPERVISOR_MAX_STOP_MS)
      timer.unref?.()
    })
    await Promise.race([wait, timeout])
    if (timer) clearTimeout(timer)
  }

  return { child, pgid, stop, reapNow }
}
