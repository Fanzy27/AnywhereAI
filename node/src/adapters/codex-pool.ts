/**
 * Refcounted shared `codex app-server` process pool.
 * Adapted from Orca's `src/main/codex/app-server/shared-servers/codex-shared-server-pool.ts`
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 *
 * Guarantees:
 *  - Keyed by `(resolvedBinary, args, sortedEnv)` so isolated test envs or separate profiles never collide.
 *  - Supervised via `spawnSupervisedProcess` (independent POSIX process group + ownership journal).
 *  - Refcounted leases: when active sessions drop to 0, a 60s idle timer gracefully stops the process
 *    so an idle `codex app-server` never sits in RAM forever.
 *  - Optional memory ceiling (default 1.5 GiB RSS): if a long-lived server exceeds the ceiling it is marked
 *    `draining` so new sessions start on a fresh server and the bloated process exits once its active chats end.
 */
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir, totalmem } from 'node:os'
import { basename, dirname, isAbsolute, win32 } from 'node:path'
import { promisify } from 'node:util'
import { ProtocolError, type CliDiagnostic } from '@anywhereai/protocol'
import { CliDiagnosticsCollector, extractRejectedCliFlag, STRUCTURED_CLI_SPECS, UNKNOWN_CLI_FLAG_RE } from './cli-specs.ts'
import { hasReachedCliVersion, parseCodexInitializeVersion, probeCliVersion, statExecutableFingerprintSync } from './cli-version.ts'
import { cleanEnv, findExecutable, getCachedShellSearchDirs, getCommonSearchDirs, resolveSpawnLaunch } from './env.ts'
import { JsonRpcPeer, wireLines } from './jsonrpc.ts'
import { spawnSupervisedProcess, type SupervisedProcess } from '../runtime/supervisor.ts'
import type { OwnershipHandle, ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import type { LaunchSpec, RemoteSpawnTransport } from './types.ts'

const execFileAsync = promisify(execFile)

const MISSING_APP_SERVER_RE = /app-server[\s\S]*(?:unrecognized subcommand|unexpected argument|invalid subcommand|unknown command)|(?:unrecognized subcommand|unexpected argument|invalid subcommand|unknown command)[\s\S]*app-server/i
const FEATURE_FLAG_REJECTED_RE = /(?:unknown|unrecognized|unexpected|invalid)\s+(?:option|argument|flag|config|feature|key)[\s\S]*?(?:-c\b|--config\b|features\.|default_mode_request_user_input|thread_unload_delay_secs)|(?:-c\b|--config\b|features\.|default_mode_request_user_input|thread_unload_delay_secs)[\s\S]*?(?:unknown|unrecognized|unexpected|invalid)/i
const TRANSIENT_STARTUP_CRASH_RE = /\b(?:oom|out of memory|killed|sigkill|sigsegv|sigabrt|sigbus|segmentation fault|enomem|econnrefused|econnreset|etimedout|lock(?:ed| file)?\s+(?:busy|held|failed)|resource temporarily unavailable|permission denied|eacces|eperm)\b/i
const THREAD_UNLOAD_DELAY_KEY = 'thread_unload_delay_secs'
const THREAD_UNLOAD_DELAY_FLOOR = STRUCTURED_CLI_SPECS.codex.featureFloors.threadUnloadDelay ?? '0.154.0'
const MAX_NO_FEATURES_KEYS = 64
const MAX_OBSERVED_VERSIONS = 64

const GENERIC_RUNTIME_BINARIES = new Set([
  'node', 'node.exe', 'nodejs', 'nodejs.exe',
  'bun', 'bun.exe', 'deno', 'deno.exe',
  'python', 'python.exe', 'python3', 'python3.exe',
  'sh', 'bash', 'zsh', 'dash', 'cmd', 'cmd.exe',
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'env',
])

const CODEX_NEW_APPROVALS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'])
const CODEX_LEGACY_APPROVALS = new Set(['execCommandApproval', 'applyPatchApproval', 'patchApproval'])

/** Default typed refusal for known Codex app-server requests when no active host claims the target thread. */
export function codexUnclaimedRequestRefusal(method: string): unknown {
  if (CODEX_NEW_APPROVALS.has(method)) return { decision: 'decline' }
  if (CODEX_LEGACY_APPROVALS.has(method)) return { decision: 'abort' }
  if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' }
  if (method === 'item/tool/requestUserInput') return { answers: {} }
  if (method === 'mcpServer/elicitation/request') return { action: 'decline', content: null, _meta: null }
  if (method === 'item/tool/call') return { contentItems: [], success: false }
  return undefined
}

const INITIALIZE_PARAMS_TIERS: readonly Record<string, unknown>[] = [
  {
    clientInfo: { name: 'anywhereai-node', title: null, version: '1' },
    capabilities: { experimentalApi: true, requestAttestation: false },
  },
  {
    clientInfo: { name: 'anywhereai-node', version: '1' },
    capabilities: { experimentalApi: true },
  },
  {
    clientInfo: { name: 'anywhereai-node', version: '1' },
  },
]

function isGenericRuntimeBinary(binPath: string): boolean {
  return GENERIC_RUNTIME_BINARIES.has(basename(binPath).toLowerCase())
}

export const CODEX_SHARED_IDLE_STOP_MS = 60_000
export const CODEX_SHARED_RSS_CEILING_KB = (() => {
  const explicitMb = Number.parseInt(process.env.AA_CODEX_RSS_CEILING_MB || '', 10)
  if (Number.isFinite(explicitMb) && explicitMb >= 128) return explicitMb * 1024
  let memMb = Math.floor(totalmem() / (1024 * 1024))
  if (process.platform === 'linux') {
    for (const p of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
      try {
        const raw = readFileSync(p, 'utf8').trim()
        if (raw && raw !== 'max') {
          const limMb = Math.floor(Number(raw) / (1024 * 1024))
          if (Number.isFinite(limMb) && limMb >= 256 && limMb < memMb) memMb = limMb
        }
      } catch { /* ignore */ }
    }
  }
  const adaptiveMb = Math.max(384, Math.min(1_536, Math.floor(memMb * 0.35)))
  return adaptiveMb * 1024
})()

export interface CodexPoolHandlers {
  onNotification(method: string, params: Record<string, unknown> | undefined): void
  /** Return a Promise if this host owns the target thread/request, or `undefined` to let another host claim it. */
  onRequest(method: string, params: Record<string, unknown> | undefined): Promise<unknown> | undefined
  onExit(error: Error): void
}

export interface CodexServerSpec extends LaunchSpec {
  /**
   * When true (isolated per-Bot runtime), `env` is already strictly scrubbed and MUST NOT be merged
   * on top of `process.env` via `cleanEnv(process.env, ...)` — preventing host secrets/gateway vars
   * from leaking back into isolated Bot processes.
   */
  isolatedEnv?: boolean | undefined
  /**
   * Optional configuration identity key (e.g. Bot `hostKey` covering rewritten `config.toml` settings)
   * folded into `codexSpecKey` so a recycled Bot never reuses a warm process that loaded stale config.
   */
  configKey?: string | undefined
  /** Optional ordered fallback command aliases resolved in order when `command` is not found (e.g. structured profile `commands[]`). */
  commandCandidates?: readonly string[] | undefined
  /** Optional extra search directories passed to `findExecutable` / `remote.which`. */
  extraSearchDirs?: readonly string[] | undefined
  /** Optional alternative launch args tried once if primary `args` fail startup with an unknown-flag/argument error (wired from `profile.fallbackArgs`). */
  fallbackArgs?: readonly string[] | undefined
}

export interface PooledCodexServer {
  readonly key: string
  /** Canonical `codexSpecKey(spec)` (without binary fingerprint or `:nofeatures` suffix). */
  readonly specKey: string
  readonly rpc: JsonRpcPeer
  readonly pid: number | undefined
  readonly draining: boolean
  readonly exited: boolean
  /** Strict 3-part SemVer reported by `initialize.userAgent`, when available. */
  readonly cliVersion: string | undefined
  /** Raw `initialize` JSON-RPC response object, when available. */
  readonly initializeResult: Record<string, unknown> | undefined
  /** BigInt stat fingerprint of the spawned local executable (and absolute script arg), when available. */
  readonly binaryFingerprint: string | undefined
  /** Mark this server draining so new sessions spawn a fresh server while active leases finish undisturbed. */
  markOutdated(): void
  /** Detach this acquire handle's callbacks when no leases are held (prevents listener leaks on closed hosts). */
  detach(): void
  acquireLease(id: string): () => void
  stop(immediate?: boolean): Promise<void>
}

export function codexSpecKey(spec: CodexServerSpec, binaryFingerprint?: string): string {
  const envEntries = Object.entries(spec.env ?? {}).sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify({
    c: spec.command,
    a: spec.args ?? [],
    e: envEntries,
    ...(spec.isolatedEnv ? { i: 1 } : {}),
    ...(spec.configKey !== undefined ? { k: spec.configKey } : {}),
    ...(spec.commandCandidates && spec.commandCandidates.length > 0 ? { cc: [...spec.commandCandidates] } : {}),
    ...(spec.extraSearchDirs && spec.extraSearchDirs.length > 0 ? { sd: [...spec.extraSearchDirs] } : {}),
    ...(spec.fallbackArgs !== undefined ? { fa: [...spec.fallbackArgs] } : {}),
    ...(binaryFingerprint !== undefined ? { f: binaryFingerprint } : {}),
  })
}

function getSpecEnvPath(env: Readonly<Record<string, string>> | undefined): string | undefined {
  if (!env) return undefined
  if (typeof env['PATH'] === 'string') return env['PATH']
  if (typeof env['Path'] === 'string') return env['Path']
  if (process.platform === 'win32') {
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === 'PATH' && typeof v === 'string') return v
    }
  }
  return undefined
}

function resolveLocalSpecBinary(spec: CodexServerSpec): string | undefined {
  const candidates = spec.commandCandidates && spec.commandCandidates.length > 0
    ? spec.commandCandidates
    : [spec.command]
  const extraDirs = spec.extraSearchDirs ?? []
  const envPath = getSpecEnvPath(spec.env)
  for (const cmd of candidates) {
    const viaEnv = envPath !== undefined ? findExecutable(cmd, envPath, extraDirs) : undefined
    if (viaEnv) return viaEnv
    if (envPath === undefined || spec.isolatedEnv) {
      const viaDefault = findExecutable(cmd, undefined, extraDirs)
      if (viaDefault) return viaDefault
    }
  }
  return undefined
}

/**
 * Build the child spawn env for an isolated Bot Codex process (`spec.isolatedEnv === true`):
 * - NEVER copies arbitrary keys from `process.env` (zero host secrets / API keys / gateway vars).
 * - Safely enriches ONLY `PATH` (case-aware `PATH`/`Path` on Windows) with `[dirname(bin), ...cachedShellDirs, ...commonSearchDirs]`
 *   while preserving `spec.env`'s PATH entries first so `#!/usr/bin/env node` wrappers work on sparse GUI/systemd hosts.
 * - Merges `launch.env` case-insensitively on `win32` so duplicate keys never occur.
 */
export function buildIsolatedCodexSpawnEnv(
  specEnv: Readonly<Record<string, string>> | undefined,
  launchEnv: Readonly<Record<string, string>> | undefined,
  bin: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const isWin = platform === 'win32'
  const pathSep = isWin ? ';' : ':'
  const out: Record<string, string> = {}
  const winKeyByUpper = isWin ? new Map<string, string>() : undefined

  for (const [k, v] of Object.entries(specEnv ?? {})) {
    if (v === undefined) continue
    if (winKeyByUpper) {
      const upper = k.toUpperCase()
      const prev = winKeyByUpper.get(upper)
      if (prev !== undefined && prev !== k) {
        if (upper === 'PATH') {
          const seen = new Set<string>()
          const merged: string[] = []
          for (const seg of [...out[prev]!.split(pathSep), ...v.split(pathSep)]) {
            const trimmed = seg.trim()
            const norm = trimmed.toLowerCase()
            if (!trimmed || seen.has(norm)) continue
            seen.add(norm)
            merged.push(trimmed)
          }
          delete out[prev]
          out[k] = merged.join(pathSep)
          winKeyByUpper.set(upper, k)
          continue
        }
        delete out[prev]
      }
      winKeyByUpper.set(upper, k)
    }
    out[k] = v
  }

  const pathKey = isWin
    ? (winKeyByUpper?.get('PATH') ?? 'PATH')
    : (Object.keys(out).find((k) => k === 'PATH') ?? 'PATH')
  const baseDirs = (out[pathKey] ?? '').split(pathSep).map((s) => s.trim()).filter(Boolean)
  const binDir = isWin ? win32.dirname(bin) : dirname(bin)
  const extraDirs = [
    ...(binDir && binDir !== '.' ? [binDir] : []),
    ...(isWin ? [] : getCachedShellSearchDirs()),
    ...getCommonSearchDirs(homedir(), process.env, platform, { existingOnly: true }),
  ]
  const seenDirs = new Set<string>()
  const enrichedDirs: string[] = []
  for (const dir of [...baseDirs, ...extraDirs]) {
    const norm = isWin ? dir.toLowerCase() : dir
    if (!dir || seenDirs.has(norm)) continue
    seenDirs.add(norm)
    enrichedDirs.push(dir)
  }
  if (enrichedDirs.length > 0) {
    out[pathKey] = enrichedDirs.join(pathSep)
    winKeyByUpper?.set('PATH', pathKey)
  }

  for (const [k, v] of Object.entries(launchEnv ?? {})) {
    if (v === undefined) continue
    if (isWin) {
      const upper = k.toUpperCase()
      for (const existing of Object.keys(out)) {
        if (existing !== k && existing.toUpperCase() === upper) {
          delete out[existing]
        }
      }
    }
    out[k] = v
  }

  return out
}

export interface SpecBinaryFingerprintInfo {
  readonly stamp: string | undefined
  readonly dynamicShim: boolean
}

export function computeSpecBinaryFingerprintInfo(bin: string | undefined, args?: readonly string[]): SpecBinaryFingerprintInfo {
  if (!bin) return { stamp: undefined, dynamicShim: false }
  const binStat = statExecutableFingerprintSync(bin, { bypassCache: true })
  const binFp = binStat?.stamp
  let dynamicShim = binStat?.dynamicShim === true
  const extra: string[] = []
  if (args) {
    for (const a of args) {
      if (a && !a.startsWith('-') && isAbsolute(a)) {
        const argStat = statExecutableFingerprintSync(a, { bypassCache: true })
        if (argStat?.dynamicShim) dynamicShim = true
        if (argStat?.stamp) extra.push(argStat.stamp)
      }
    }
  }
  const stamp = binFp && extra.length > 0
    ? `${binFp}|${extra.join('|')}`
    : (binFp ?? (extra.length > 0 ? extra.join('|') : undefined))
  return { stamp, dynamicShim }
}

export function computeSpecBinaryFingerprint(bin: string | undefined, args?: readonly string[]): string | undefined {
  return computeSpecBinaryFingerprintInfo(bin, args).stamp
}

function argsConfigureKey(args: readonly string[] | undefined, key: string): boolean {
  if (!args || args.length === 0) return false
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!
    if (token === '-c' || token === '--config') {
      const next = (args[i + 1] ?? '').trim()
      if (next === key || next.startsWith(`${key}=`) || next.startsWith(`${key} `)) return true
      i += 1
      continue
    }
    const inline = /^(?:--config=|-c=?)(.+)$/.exec(token)
    if (inline) {
      const val = inline[1]!.trim()
      if (val === key || val.startsWith(`${key}=`) || val.startsWith(`${key} `)) return true
    }
  }
  return false
}

function isInitializeInvalidParamsError(err: unknown): boolean {
  const code = (err as { code?: unknown } | undefined)?.code
  if (code === -32602 || code === -32600) return true
  const msg = err instanceof Error ? err.message : String(err)
  return /invalid params?|unknown field|missing field|deserialize/i.test(msg)
}

interface OptionalFlagItem {
  /** Canonical config string stored in `refusedConfigFlagsByKey`, e.g. `'features.default_mode_request_user_input=true'` or `'thread_unload_delay_secs=0'`. */
  readonly id: string
  /** Key portion before `=`, e.g. `'features.default_mode_request_user_input'` or `'thread_unload_delay_secs'`. */
  readonly key: string
  /** CLI argv tokens emitted when enabled, e.g. `['-c', 'features.default_mode_request_user_input=true']`. */
  readonly args: readonly string[]
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const la = a?.length ?? 0
  const lb = b?.length ?? 0
  if (la !== lb) return false
  for (let i = 0; i < la; i++) {
    if (a![i] !== b![i]) return false
  }
  return true
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parseOptionalFeatureArgs(featureArgs: readonly string[]): OptionalFlagItem[] {
  const items: OptionalFlagItem[] = []
  for (let i = 0; i < featureArgs.length; i++) {
    const token = featureArgs[i]!
    if ((token === '-c' || token === '--config') && i + 1 < featureArgs.length) {
      const val = featureArgs[i + 1]!.trim()
      const key = val.split('=')[0]!.trim()
      items.push({ id: val, key, args: [token, featureArgs[i + 1]!] })
      i += 1
      continue
    }
    const inline = /^(?:--config=|-c=?)(.+)$/.exec(token)
    if (inline) {
      const val = inline[1]!.trim()
      const key = val.split('=')[0]!.trim()
      items.push({ id: val, key, args: [token] })
      continue
    }
    items.push({ id: token, key: token, args: [token] })
  }
  return items
}

function stderrNamesOptionalFlag(stderr: string, flag: OptionalFlagItem): boolean {
  const candidates = [flag.id, flag.key]
  const dot = flag.key.lastIndexOf('.')
  if (dot >= 0) {
    const leaf = flag.key.slice(dot + 1)
    if (leaf.length >= 4) candidates.push(leaf)
  }
  for (const tok of candidates) {
    if (!tok) continue
    const re = new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(tok)}(?![A-Za-z0-9_.-])`, 'i')
    if (re.test(stderr)) return true
  }
  return false
}

function detectRefusedOptionalFlags(stderr: string, injectedFlags: readonly OptionalFlagItem[]): OptionalFlagItem[] {
  if (!stderr || injectedFlags.length === 0) return []
  return injectedFlags.filter((flag) => stderrNamesOptionalFlag(stderr, flag))
}

function addBoundedSet(set: Set<string>, value: string, max: number): void {
  if (set.has(value)) set.delete(value)
  set.add(value)
  if (set.size > max) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

async function readProcessRssKb(pid: number): Promise<number | null> {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid < 2) return null
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 2_000 })
    const kb = Number.parseInt(stdout.trim(), 10)
    return Number.isFinite(kb) ? kb : null
  } catch {
    return null
  }
}

export interface CodexSharedServerPoolOptions {
  idleStopMs?: number
  rssCeilingKb?: number
  rssCheckIntervalMs?: number
  readRssKb?: (pid: number) => Promise<number | null>
  ownership?: ProviderOwnershipJournal
  featureArgs?: readonly string[]
  directSpawn?: boolean
  /** Optional override for JSON-RPC max NDJSON line chars (defaults to 32 MiB in `wireLines`). */
  maxLineChars?: number
  /** Optional remote transport (e.g. SSH stdio relay) — spawns `codex app-server` on the remote host instead of locally. */
  remote?: RemoteSpawnTransport
  /** Optional fallback refusal generator for known Codex server requests unclaimed by any host (defaults to `codexUnclaimedRequestRefusal`). */
  unclaimedRequestRefusal?: (method: string, params: Record<string, unknown> | undefined) => unknown
  /** When true, run a fast bounded cached `--version` probe on local cold spawns when `cliVersion` is unknown. */
  probeVersionOnColdStart?: boolean
  /** Optional sink notified whenever the pool records a structured CLI diagnostic. */
  onDiagnostic?: (diag: CliDiagnostic) => void
}

export interface CodexPoolDiagnosticsSnapshot {
  /** Active or cached `initialize` fallback tier (`0` = full, `1`/`2` = stepped down). */
  readonly initTier: number
  /** Per-key cached `initialize` tiers (`> 0`). */
  readonly initTiers: Readonly<Record<string, number>>
  /** True when `noFeatures` mode (or any refused optional `-c` config flag) is latched for `key` (or any key when `key` omitted). */
  readonly noFeatures: boolean
  /** Keys currently latched with refused optional `-c` config flags (backwards-compatible superset of full and per-flag refusals). */
  readonly noFeaturesKeys: readonly string[]
  /** Per-key refused optional `-c` config flags (e.g. `'features.default_mode_request_user_input=true'`, `'thread_unload_delay_secs=0'`). */
  readonly refusedConfigFlags: Readonly<Record<string, readonly string[]>>
  /** Count of live non-exited servers matching `key` (or all servers). */
  readonly active: number
  /** Count of live servers currently marked `draining`. */
  readonly draining: number
  /** Distinct observed Codex CLI versions from live handshakes and fingerprint cache. */
  readonly observedVersions: readonly string[]
  /** Bounded structured diagnostic events recorded by this pool. */
  readonly events: readonly CliDiagnostic[]
}

interface PoolEntry {
  key: string
  baseKey: string
  specKey: string
  spec: CodexServerSpec
  resolvedBin: string | undefined
  binaryFingerprint: string | undefined
  cliVersion: string | undefined
  initializeResult: Record<string, unknown> | undefined
  proc: SupervisedProcess
  rpc: JsonRpcPeer
  ownership?: OwnershipHandle
  leases: Set<string>
  pendingAcquires: number
  /** Active notification/request handlers (attached ONLY while at least one lease is held, preventing leaks on one-shot acquires). */
  handlers: Set<CodexPoolHandlers>
  /** Refcount of active leases per `CodexPoolHandlers` instance. */
  handlerLeaseCounts: Map<CodexPoolHandlers, number>
  /** Exit lifecycle listeners (kept until explicit `detach()` or server exit so hosts always observe idle/draining stops). */
  exitListeners: Set<CodexPoolHandlers>
  /** Refcount of attached handles per `CodexPoolHandlers` instance. */
  exitListenerCounts: Map<CodexPoolHandlers, number>
  draining: boolean
  exited: boolean
  initialized: boolean
  versionDrifted?: boolean
  injectedOptionalFlags: readonly OptionalFlagItem[]
  usedFallbackArgs: boolean
  settledInitTier: number | undefined
  initRejectedTier: number | undefined
  spawnedAt: number
  exitCode: number | null
  spawnError: boolean
  stderrTail: string
  idleTimer?: ReturnType<typeof setTimeout>
  lastRssCheckAt: number
  ready: Promise<void>
}

export class CodexSharedServerPool {
  private readonly entries = new Map<string, PoolEntry[]>()
  /** Coalesces concurrent cold spawns per key so N simultaneous acquires launch 1 server (zero orphaned processes). */
  private readonly spawning = new Map<string, Promise<PoolEntry>>()
  /** Per-binary-fingerprint refused optional `-c` config flags (`${baseKey}:${binaryFingerprint ?? ''}` -> refused flag IDs). */
  private readonly refusedConfigFlagsByKey = new Map<string, Set<string>>()
  /** Binary fingerprints where generic `-c` rejection or repeated unconfirmed exits latched all optional `-c` flags off. */
  private readonly allFlagsRefusedKeys = new Set<string>()
  /** Binary fingerprints where primary `profile.args` failed with an unknown-flag error and latched `profile.fallbackArgs`. */
  private readonly fallbackArgsKeys = new Set<string>()
  /** Counts unconfirmed fast non-zero startup exits (without stderr flag-rejection evidence) so one-off crashes never poison refused flags. */
  private readonly unconfirmedFeatureRejections = new Map<string, number>()
  /** Remembers the minimal working `initialize` tier per `${baseKey}:${binaryFingerprint ?? ''}` after in-process or exit fallback. */
  private readonly initTierByKey = new Map<string, number>()
  /** Remembers handshake-reported CLI version per binary fingerprint for subsequent spawns. */
  private readonly observedVersionByFp = new Map<string, string>()
  private readonly diagCollector: CliDiagnosticsCollector
  private disposeGen = 0
  private readonly idleStopMs: number
  private readonly rssCeilingKb: number
  private readonly rssCheckIntervalMs: number
  private readonly readRssKb: (pid: number) => Promise<number | null>
  private readonly ownership: ProviderOwnershipJournal | undefined
  private readonly featureArgs: readonly string[]
  private readonly directSpawn: boolean
  private readonly maxLineChars: number | undefined
  private readonly remote: RemoteSpawnTransport | undefined
  private readonly unclaimedRequestRefusal: (method: string, params: Record<string, unknown> | undefined) => unknown
  private readonly probeVersionOnColdStart: boolean

  constructor(opts: CodexSharedServerPoolOptions = {}) {
    this.idleStopMs = opts.idleStopMs ?? CODEX_SHARED_IDLE_STOP_MS
    this.rssCeilingKb = opts.rssCeilingKb ?? CODEX_SHARED_RSS_CEILING_KB
    this.rssCheckIntervalMs = opts.rssCheckIntervalMs ?? 30_000
    this.readRssKb = opts.readRssKb ?? readProcessRssKb
    this.ownership = opts.ownership
    this.featureArgs = opts.featureArgs ?? []
    this.directSpawn = opts.directSpawn ?? false
    this.maxLineChars = opts.maxLineChars
    this.remote = opts.remote
    this.unclaimedRequestRefusal = opts.unclaimedRequestRefusal ?? codexUnclaimedRequestRefusal
    this.probeVersionOnColdStart = opts.probeVersionOnColdStart ?? false
    this.diagCollector = new CliDiagnosticsCollector(opts.onDiagnostic ? { onRecord: opts.onDiagnostic } : undefined)
  }

  private recordDiagnostic(
    code: string,
    level: CliDiagnostic['level'],
    message: string,
    detail?: CliDiagnostic['detail'],
  ): void {
    this.diagCollector.record(code, level, message, detail)
  }

  private attachExitListener(entry: PoolEntry, handlers: CodexPoolHandlers): void {
    const next = (entry.exitListenerCounts.get(handlers) ?? 0) + 1
    entry.exitListenerCounts.set(handlers, next)
    entry.exitListeners.add(handlers)
  }

  private detachExitListener(entry: PoolEntry, handlers: CodexPoolHandlers): void {
    const prev = entry.exitListenerCounts.get(handlers) ?? 0
    if (prev <= 1) {
      entry.exitListenerCounts.delete(handlers)
      entry.exitListeners.delete(handlers)
    } else {
      entry.exitListenerCounts.set(handlers, prev - 1)
    }
  }

  private attachLeaseHandler(entry: PoolEntry, handlers: CodexPoolHandlers): void {
    const next = (entry.handlerLeaseCounts.get(handlers) ?? 0) + 1
    entry.handlerLeaseCounts.set(handlers, next)
    entry.handlers.add(handlers)
  }

  private detachLeaseHandler(entry: PoolEntry, handlers: CodexPoolHandlers): void {
    const prev = entry.handlerLeaseCounts.get(handlers) ?? 0
    if (prev <= 1) {
      entry.handlerLeaseCounts.delete(handlers)
      entry.handlers.delete(handlers)
    } else {
      entry.handlerLeaseCounts.set(handlers, prev - 1)
    }
  }

  /** Snapshot active pool negotiation state (init tiers, noFeatures latches, draining count, observed versions, and events). */
  diagnostics(key?: string): CodexPoolDiagnosticsSnapshot {
    const entryMatches = (e: PoolEntry): boolean =>
      key === undefined || e.key === key || e.baseKey === key || e.specKey === key
    const mapKeyMatches = (k: string): boolean =>
      key === undefined || k === key || k.startsWith(`${key}:`) || k.includes(key)

    let active = 0
    let draining = 0
    let maxInitTier = 0
    const versions = new Set<string>()
    const matchedFps = new Set<string>()

    for (const group of this.entries.values()) {
      for (const e of group) {
        if (e.exited || !entryMatches(e)) continue
        active += 1
        if (e.draining) draining += 1
        if (e.settledInitTier !== undefined && e.settledInitTier > maxInitTier) {
          maxInitTier = e.settledInitTier
        }
        if (e.cliVersion) versions.add(e.cliVersion)
        if (e.binaryFingerprint) matchedFps.add(e.binaryFingerprint)
      }
    }

    const initTiers: Record<string, number> = {}
    for (const [k, tier] of this.initTierByKey) {
      if (!mapKeyMatches(k)) continue
      initTiers[k] = tier
      if (tier > maxInitTier) maxInitTier = tier
    }

    const refusedConfigFlags: Record<string, readonly string[]> = {}
    const noFeaturesKeySet = new Set<string>()
    for (const [k, flagSet] of this.refusedConfigFlagsByKey) {
      if (!mapKeyMatches(k) || flagSet.size === 0) continue
      refusedConfigFlags[k] = [...flagSet]
      noFeaturesKeySet.add(k)
    }
    for (const k of this.allFlagsRefusedKeys) {
      if (mapKeyMatches(k)) noFeaturesKeySet.add(k)
    }
    const noFeaturesKeys = [...noFeaturesKeySet]

    for (const [fp, ver] of this.observedVersionByFp) {
      if (key === undefined || matchedFps.has(fp) || fp.includes(key)) {
        versions.add(ver)
      }
    }

    return {
      initTier: maxInitTier,
      initTiers,
      noFeatures: noFeaturesKeys.length > 0,
      noFeaturesKeys,
      refusedConfigFlags,
      active,
      draining,
      observedVersions: [...versions],
      events: this.diagCollector.snapshot(),
    }
  }

  private latchRefusedConfigFlags(key: string, flagIds: readonly string[], allRefused: boolean): void {
    if (allRefused) addBoundedSet(this.allFlagsRefusedKeys, key, MAX_NO_FEATURES_KEYS)
    if (flagIds.length === 0) return
    const next = new Set<string>(this.refusedConfigFlagsByKey.get(key) ?? [])
    for (const id of flagIds) next.add(id)
    setBoundedMap(this.refusedConfigFlagsByKey, key, next, MAX_NO_FEATURES_KEYS)
  }

  private computeAllOptionalFlags(baseArgs: readonly string[] | undefined, knownCliVersion: string | undefined): OptionalFlagItem[] {
    const items = parseOptionalFeatureArgs(this.featureArgs)
    if (
      hasReachedCliVersion(knownCliVersion, THREAD_UNLOAD_DELAY_FLOOR)
      && !argsConfigureKey(baseArgs, THREAD_UNLOAD_DELAY_KEY)
    ) {
      items.push({
        id: `${THREAD_UNLOAD_DELAY_KEY}=0`,
        key: THREAD_UNLOAD_DELAY_KEY,
        args: ['-c', `${THREAD_UNLOAD_DELAY_KEY}=0`],
      })
    }
    return items
  }

  private async getOrSpawnClaimed(
    targetKey: string,
    baseKey: string,
    specKey: string,
    spec: CodexServerSpec,
    handlers: CodexPoolHandlers,
    effectiveBaseArgs: readonly string[],
    activeOptionalFlags: readonly OptionalFlagItem[],
    usedFallbackArgs: boolean,
    resolvedBin: string | undefined,
    binaryFingerprint: string | undefined,
    initTier: number,
    genAtStart: number,
  ): Promise<{ entry: PoolEntry; reused: boolean }> {
    const existing = this.entries.get(targetKey)?.find((e) => !e.draining && !e.exited)
    if (existing) {
      // Protect `existing` synchronously before returning across any microtask boundary.
      // Attach ONLY `exitListeners` until `acquireLease()` is called so one-shot acquires never leak `entry.handlers`.
      this.cancelIdle(existing)
      existing.pendingAcquires += 1
      this.attachExitListener(existing, handlers)
      return { entry: existing, reused: true }
    }
    let pending = this.spawning.get(targetKey)
    if (!pending) {
      pending = (async () => {
        const created = await this.spawnEntry(
          targetKey,
          baseKey,
          specKey,
          spec,
          effectiveBaseArgs,
          activeOptionalFlags,
          usedFallbackArgs,
          resolvedBin,
          binaryFingerprint,
          initTier,
          genAtStart,
        )
        if (this.disposeGen !== genAtStart) {
          await this.stopEntry(created, true)
          throw new Error('codex shared server pool disposed during spawn')
        }
        if (!created.exited) {
          const liveGroup = this.entries.get(targetKey) ?? []
          if (!liveGroup.includes(created)) {
            liveGroup.push(created)
            this.entries.set(targetKey, liveGroup)
          }
        }
        return created
      })().finally(() => {
        if (this.spawning.get(targetKey) === pending) this.spawning.delete(targetKey)
      })
      this.spawning.set(targetKey, pending)
    }
    const entry = await pending
    if (this.disposeGen !== genAtStart) {
      throw new Error('codex shared server pool disposed during spawn')
    }
    this.cancelIdle(entry)
    entry.pendingAcquires += 1
    this.attachExitListener(entry, handlers)
    return { entry, reused: false }
  }

  private shouldRetryWithFallbackArgs(entry: PoolEntry, err: unknown): boolean {
    if (!entry.exited || entry.initialized || entry.spawnError || entry.initRejectedTier !== undefined) return false
    if (err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED') return false
    if (this.remote && entry.exitCode === 255) return false
    const msg = err instanceof Error ? err.message : String(err)
    if (/timed out/i.test(msg)) return false
    if (MISSING_APP_SERVER_RE.test(entry.stderrTail)) return false
    if (TRANSIENT_STARTUP_CRASH_RE.test(entry.stderrTail)) return false
    const rejectedFlag = extractRejectedCliFlag(entry.stderrTail)
    if (rejectedFlag === '-c' || rejectedFlag === '--config') return false
    if (detectRefusedOptionalFlags(entry.stderrTail, entry.injectedOptionalFlags).length > 0 && !rejectedFlag) return false
    if (!rejectedFlag && FEATURE_FLAG_REJECTED_RE.test(entry.stderrTail)) return false
    return UNKNOWN_CLI_FLAG_RE.test(entry.stderrTail)
      || /\b(?:unknown|unrecognized|unexpected|invalid)\s+(?:option|flag|argument|parameter)\b/i.test(entry.stderrTail)
  }

  private shouldFallbackWithoutFeatures(entry: PoolEntry, err: unknown): boolean {
    if (!entry.exited) return false
    if (entry.initRejectedTier !== undefined) return false
    if (err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED') return false
    if (this.remote && entry.exitCode === 255) return false
    if (entry.spawnError) return false
    const msg = err instanceof Error ? err.message : String(err)
    if (/timed out/i.test(msg)) return false
    if (MISSING_APP_SERVER_RE.test(entry.stderrTail)) return false
    if (FEATURE_FLAG_REJECTED_RE.test(entry.stderrTail)) return true
    if (
      detectRefusedOptionalFlags(entry.stderrTail, entry.injectedOptionalFlags).length > 0
      && /(?:unknown|unrecognized|unexpected|invalid|unsupported|not\s+found)/i.test(entry.stderrTail)
    ) {
      return true
    }
    // Signals / OOM kills (`exitCode === null` or `>= 128`) and explicit transient crash errors must never trigger feature fallback.
    if (entry.exitCode === null || entry.exitCode === 0 || entry.exitCode >= 128) return false
    if (TRANSIENT_STARTUP_CRASH_RE.test(entry.stderrTail)) return false
    // Fast non-zero exit before `initialize` completed (may be a silent/localized rejection of `-c`; latched only on repeated failure).
    return !entry.initialized && (Date.now() - entry.spawnedAt) < 5_000
  }

  private markEntryOutdated(entry: PoolEntry): void {
    if (entry.exited) return
    entry.draining = true
    if (entry.leases.size === 0 && entry.pendingAcquires === 0) {
      void this.stopEntry(entry)
    }
  }

  /**
   * Mark matching pooled servers `draining = true` so active turns continue undisturbed while new
   * `acquire()` calls immediately spawn fresh servers (e.g. after an in-place Codex CLI upgrade).
   */
  markOutdatedByCommand(command?: string): void {
    const matchedFps = new Set<string>()
    const matchedBaseKeys = new Set<string>()
    for (const group of [...this.entries.values()]) {
      for (const entry of [...group]) {
        if (
          command === undefined
          || entry.spec.command === command
          || entry.resolvedBin === command
          || Boolean(entry.spec.commandCandidates?.includes(command))
        ) {
          if (entry.binaryFingerprint) matchedFps.add(entry.binaryFingerprint)
          matchedBaseKeys.add(entry.baseKey)
          this.markEntryOutdated(entry)
        }
      }
    }
    if (command === undefined) {
      this.refusedConfigFlagsByKey.clear()
      this.allFlagsRefusedKeys.clear()
      this.fallbackArgsKeys.clear()
      this.unconfirmedFeatureRejections.clear()
      this.initTierByKey.clear()
      this.observedVersionByFp.clear()
    } else {
      const resolved = this.remote ? undefined : findExecutable(command)
      const resolvedFp = resolved ? statExecutableFingerprintSync(resolved, { bypassCache: true }) : undefined
      const matchesKey = (k: string): boolean =>
        k.includes(JSON.stringify(command))
        || Boolean(resolved && k.includes(resolved))
        || [...matchedBaseKeys].some((bk) => k.startsWith(`${bk}:`))
      for (const k of [...this.refusedConfigFlagsByKey.keys()]) {
        if (matchesKey(k)) this.refusedConfigFlagsByKey.delete(k)
      }
      for (const k of [...this.allFlagsRefusedKeys]) {
        if (matchesKey(k)) this.allFlagsRefusedKeys.delete(k)
      }
      for (const k of [...this.fallbackArgsKeys]) {
        if (matchesKey(k)) this.fallbackArgsKeys.delete(k)
      }
      for (const k of [...this.unconfirmedFeatureRejections.keys()]) {
        if (matchesKey(k)) this.unconfirmedFeatureRejections.delete(k)
      }
      for (const k of [...this.initTierByKey.keys()]) {
        if (matchesKey(k)) this.initTierByKey.delete(k)
      }
      for (const fpKey of [...this.observedVersionByFp.keys()]) {
        if (
          matchedFps.has(fpKey)
          || (resolvedFp !== undefined && (fpKey === resolvedFp.stamp || fpKey.startsWith(`${resolvedFp.realPath}|`)))
          || (resolved !== undefined && fpKey.startsWith(`${resolved}|`))
        ) {
          this.observedVersionByFp.delete(fpKey)
        }
      }
    }
  }

  /** Obtain a ready shared `codex app-server` for `spec`, starting one if no healthy non-draining server exists. */
  async acquire(
    spec: CodexServerSpec,
    handlers: CodexPoolHandlers,
    opts?: {
      cliVersion?: string | undefined
      probeColdVersion?: boolean | undefined
      versionArgs?: readonly string[] | undefined
    },
  ): Promise<PooledCodexServer> {
    const genAtStart = this.disposeGen
    const resolvedBin = this.remote ? undefined : resolveLocalSpecBinary(spec)
    const fpInfo = this.remote ? undefined : computeSpecBinaryFingerprintInfo(resolvedBin, spec.args)
    const isDynamicShim = fpInfo?.dynamicShim === true
    let binaryFingerprint = fpInfo?.stamp
    const prefix = this.remote ? `remote:${this.remote.id}:` : ''
    const specKey = codexSpecKey(spec)
    const baseKey = `${prefix}${specKey}`

    // For dynamic version-manager shims (mise/asdf/volta/fnm), NEVER short-circuit via stale `opts?.cliVersion`
    // or static shim stamp; always probe active CLI version via `probeCliVersion` (5 s dynamic-shim TTL) and
    // let the fresh version override any stale caller version so shim switches immediately drain old servers.
    let knownCliVersion = isDynamicShim
      ? undefined
      : (opts?.cliVersion ?? (binaryFingerprint ? this.observedVersionByFp.get(binaryFingerprint) : undefined))
    if (
      (isDynamicShim || knownCliVersion === undefined)
      && !this.remote
      && resolvedBin !== undefined
      && (isDynamicShim || opts?.probeColdVersion === true || this.probeVersionOnColdStart)
      && !isGenericRuntimeBinary(resolvedBin)
    ) {
      const probed = await probeCliVersion({
        agentId: 'codex',
        executable: resolvedBin,
        ...(opts?.versionArgs ? { versionArgs: opts.versionArgs } : {}),
        ...(spec.env && !spec.isolatedEnv ? { env: spec.env } : {}),
        timeoutMs: 1_500,
      }).catch(() => undefined)
      if (this.disposeGen !== genAtStart) {
        throw new Error('codex shared server pool disposed during spawn')
      }
      if (probed?.ok && probed.parsedVersion) {
        knownCliVersion = probed.parsedVersion
      } else if (isDynamicShim && opts?.cliVersion) {
        knownCliVersion = opts.cliVersion
      }
    }
    if (isDynamicShim && knownCliVersion) {
      binaryFingerprint = `${binaryFingerprint ?? resolvedBin ?? 'shim'}|ver=${knownCliVersion}`
    }

    const fingerprintedBaseKey = `${prefix}${codexSpecKey(spec, binaryFingerprint)}`

    // Detect in-place binary upgrade or dynamic shim version switch: drain any live non-draining entry sharing `baseKey`.
    if (binaryFingerprint !== undefined || knownCliVersion !== undefined) {
      for (const group of [...this.entries.values()]) {
        for (const existing of [...group]) {
          if (existing.baseKey !== baseKey || existing.draining || existing.exited) continue
          const fpChanged = binaryFingerprint !== undefined
            && existing.binaryFingerprint !== undefined
            && existing.binaryFingerprint !== binaryFingerprint
          const verChanged = knownCliVersion !== undefined
            && existing.cliVersion !== undefined
            && existing.cliVersion !== knownCliVersion
          if (fpChanged || verChanged) {
            this.markEntryOutdated(existing)
          }
        }
      }
    }

    const noFeaturesKey = `${baseKey}:${binaryFingerprint ?? ''}`

    const waitClaimedReady = async (target: PoolEntry, reused: boolean): Promise<{ wasInitializing: boolean }> => {
      const wasInitializing = !target.initialized
      if (reused && !this.remote) this.checkRssAsync(target)
      let ok = false
      try {
        await target.ready
        if (this.disposeGen !== genAtStart) throw new Error('codex shared server pool disposed')
        if (target.exited) throw new Error('codex shared app-server exited before becoming ready')
        ok = true
      } catch (err) {
        this.detachExitListener(target, handlers)
        throw err
      } finally {
        target.pendingAcquires = Math.max(0, target.pendingAcquires - 1)
        if (target.leases.size === 0 && target.pendingAcquires === 0) {
          if (!ok && target.draining) void this.stopEntry(target)
          else this.maybeScheduleIdle(target)
        }
      }
      return { wasInitializing }
    }

    const acquireWithInitLadder = async (
      targetKey: string,
      effectiveBaseArgs: readonly string[],
      activeOptionalFlags: readonly OptionalFlagItem[],
      usedFallbackArgs: boolean,
      startTier: number,
    ): Promise<{ entry: PoolEntry; wasInitializing: boolean }> => {
      let tier = startTier
      while (true) {
        const { entry: candidate, reused } = await this.getOrSpawnClaimed(
          targetKey,
          baseKey,
          specKey,
          spec,
          handlers,
          effectiveBaseArgs,
          activeOptionalFlags,
          usedFallbackArgs,
          resolvedBin,
          binaryFingerprint,
          tier,
          genAtStart,
        )
        try {
          const { wasInitializing } = await waitClaimedReady(candidate, reused)
          const settledTier = candidate.settledInitTier ?? tier
          if (settledTier > 0 && !candidate.versionDrifted) {
            const prevTier = this.initTierByKey.get(noFeaturesKey)
            setBoundedMap(this.initTierByKey, noFeaturesKey, settledTier, MAX_NO_FEATURES_KEYS)
            if (prevTier !== settledTier) {
              this.recordDiagnostic(
                'codex_pool_init_tier_fallback',
                'warn',
                `Codex app-server initialize fell back to tier ${settledTier}`,
                {
                  initTier: settledTier,
                  ...(candidate.cliVersion ? { cliVersion: candidate.cliVersion } : {}),
                },
              )
            }
          }
          return { entry: candidate, wasInitializing }
        } catch (err) {
          if (
            this.disposeGen === genAtStart
            && candidate.initRejectedTier !== undefined
            && candidate.initRejectedTier + 1 < INITIALIZE_PARAMS_TIERS.length
            && candidate.initRejectedTier + 1 > tier
          ) {
            tier = candidate.initRejectedTier + 1
            continue
          }
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), { __poolFailedEntry: candidate })
        }
      }
    }

    const buildTargetKey = (
      useFallback: boolean,
      activeFlags: readonly OptionalFlagItem[],
      allFlags: readonly OptionalFlagItem[],
    ): string => {
      const parts = [fingerprintedBaseKey]
      if (useFallback) parts.push('fallback')
      if (allFlags.length > 0 && activeFlags.length < allFlags.length) {
        if (activeFlags.length === 0) {
          parts.push('nofeatures')
        } else {
          const activeSet = new Set(activeFlags.map((f) => f.id))
          const dropped = allFlags.filter((f) => !activeSet.has(f.id)).map((f) => f.id).sort()
          parts.push(`noflag=${dropped.join(',')}`)
        }
      }
      return parts.join(':')
    }

    const hasDistinctFallbackArgs =
      spec.fallbackArgs !== undefined && !sameStringArray(spec.args ?? [], spec.fallbackArgs)
    let useFallbackArgs = hasDistinctFallbackArgs && this.fallbackArgsKeys.has(noFeaturesKey)
    let triedFallbackArgs = useFallbackArgs
    let fallbackTriggerStderr: string | undefined
    const attemptRefusedFlags = new Set<string>(this.refusedConfigFlagsByKey.get(noFeaturesKey) ?? [])
    let attemptAllFlagsRefused = this.allFlagsRefusedKeys.has(noFeaturesKey)
    const confirmedNewRefusedFlags = new Set<string>()
    let confirmedAllRefused = false
    let unconfirmedDrop = false
    let unconfirmedDroppedIds: string[] = []
    let lastFailedExitCode: number | null = null
    let firstErr: unknown
    let drainingRetries = 0
    let versionDriftRetries = 0
    let entry!: PoolEntry

    for (let step = 0; step < 12; step++) {
      const effectiveBaseArgs = useFallbackArgs ? (spec.fallbackArgs ?? []) : (spec.args ?? [])
      const allOptionalFlags = this.computeAllOptionalFlags(effectiveBaseArgs, knownCliVersion)
      const activeOptionalFlags = attemptAllFlagsRefused
        ? []
        : allOptionalFlags.filter((f) => !attemptRefusedFlags.has(f.id))
      const targetKey = buildTargetKey(useFallbackArgs, activeOptionalFlags, allOptionalFlags)
      const cachedInitTier = this.initTierByKey.get(noFeaturesKey) ?? 0

      try {
        const res = await acquireWithInitLadder(
          targetKey,
          effectiveBaseArgs,
          activeOptionalFlags,
          useFallbackArgs,
          cachedInitTier,
        )
        if (
          res.entry.versionDrifted
          && versionDriftRetries === 0
          && this.disposeGen === genAtStart
          && ((res.entry.settledInitTier ?? 0) > 0 || activeOptionalFlags.length < allOptionalFlags.length || useFallbackArgs)
        ) {
          // Binary upgraded/switched underneath the same key (e.g. remote host upgrade or dynamic shim):
          // re-negotiate once from tier 0 with full optional flags instead of keeping a degraded server.
          versionDriftRetries += 1
          if (res.entry.cliVersion) knownCliVersion = res.entry.cliVersion
          attemptRefusedFlags.clear()
          attemptAllFlagsRefused = false
          useFallbackArgs = false
          this.detachExitListener(res.entry, handlers)
          this.markEntryOutdated(res.entry)
          if (res.entry.leases.size === 0 && res.entry.pendingAcquires === 0) {
            void this.stopEntry(res.entry)
          }
          continue
        }
        if (res.wasInitializing && res.entry.draining && drainingRetries === 0 && this.disposeGen === genAtStart) {
          // Entry was invalidated/marked draining while `initialize` was still in flight; detach and retry once.
          drainingRetries += 1
          this.detachExitListener(res.entry, handlers)
          if (res.entry.leases.size === 0 && res.entry.pendingAcquires === 0) {
            void this.stopEntry(res.entry)
          }
          continue
        }
        if (useFallbackArgs && !this.fallbackArgsKeys.has(noFeaturesKey)) {
          addBoundedSet(this.fallbackArgsKeys, noFeaturesKey, MAX_NO_FEATURES_KEYS)
          const rejectedFlag = fallbackTriggerStderr ? extractRejectedCliFlag(fallbackTriggerStderr) : undefined
          this.recordDiagnostic(
            'codex_profile_fallback_args',
            'warn',
            `Codex CLI rejected primary launch args; retried with profile fallbackArgs (${effectiveBaseArgs.join(' ')})`,
            {
              ...(rejectedFlag ? { rejectedFlag } : {}),
              fallbackArgs: [...effectiveBaseArgs],
              ...(res.entry.cliVersion ? { cliVersion: res.entry.cliVersion } : {}),
            },
          )
        }
        if (confirmedNewRefusedFlags.size > 0 || confirmedAllRefused) {
          const newlyRefused = [...confirmedNewRefusedFlags]
          this.latchRefusedConfigFlags(noFeaturesKey, newlyRefused, confirmedAllRefused)
          this.unconfirmedFeatureRejections.delete(noFeaturesKey)
          this.recordDiagnostic(
            'codex_pool_no_features',
            'warn',
            confirmedAllRefused
              ? 'Codex CLI rejected optional -c feature/unload flags; latched no-features mode for this binary'
              : `Codex CLI rejected optional -c flag(s) (${newlyRefused.join(', ')}); dropped only refused flag(s) for this binary`,
            {
              evidence: 'stderr',
              mode: confirmedAllRefused ? 'all' : 'per_flag',
              refusedFlags: newlyRefused,
              ...(res.entry.cliVersion ? { cliVersion: res.entry.cliVersion } : {}),
            },
          )
        } else if (unconfirmedDrop) {
          const nextCount = (this.unconfirmedFeatureRejections.get(noFeaturesKey) ?? 0) + 1
          if (nextCount >= 2) {
            this.latchRefusedConfigFlags(noFeaturesKey, unconfirmedDroppedIds, true)
            this.unconfirmedFeatureRejections.delete(noFeaturesKey)
            this.recordDiagnostic(
              'codex_pool_no_features',
              'warn',
              'Codex CLI repeatedly failed startup with optional -c flags; latched no-features mode',
              {
                evidence: 'repeated',
                failures: nextCount,
                refusedFlags: unconfirmedDroppedIds,
                ...(res.entry.cliVersion ? { cliVersion: res.entry.cliVersion } : {}),
              },
            )
          } else {
            setBoundedMap(this.unconfirmedFeatureRejections, noFeaturesKey, nextCount, MAX_NO_FEATURES_KEYS)
            this.recordDiagnostic(
              'codex_pool_no_features_retry',
              'info',
              'Codex CLI exited early with optional -c flags without flag-rejection stderr; retried once without latching',
              {
                exitCode: lastFailedExitCode,
                ...(res.entry.cliVersion ? { cliVersion: res.entry.cliVersion } : {}),
              },
            )
          }
        } else if (allOptionalFlags.length > 0 && activeOptionalFlags.length === allOptionalFlags.length) {
          this.unconfirmedFeatureRejections.delete(noFeaturesKey)
        }
        entry = res.entry
        break
      } catch (err) {
        const failedEntry = (err as { __poolFailedEntry?: PoolEntry } | undefined)?.__poolFailedEntry
        if (failedEntry !== undefined) {
          delete (err as { __poolFailedEntry?: PoolEntry }).__poolFailedEntry
        }
        if (firstErr === undefined) firstErr = err
        if (this.disposeGen !== genAtStart || failedEntry === undefined) {
          throw firstErr
        }
        // 1. Profile `fallbackArgs`: if initial startup rejected a primary launch flag/argument, retry once with `fallbackArgs`.
        if (!triedFallbackArgs && hasDistinctFallbackArgs && this.shouldRetryWithFallbackArgs(failedEntry, err)) {
          triedFallbackArgs = true
          useFallbackArgs = true
          fallbackTriggerStderr = failedEntry.stderrTail
          continue
        }
        // 2. Per-flag `-c` fallback: drop ONLY the specific flag named in stderr when identifiable;
        //    drop all remaining optional `-c` flags only when stderr does not name a specific key (or on unconfirmed exit).
        if (failedEntry.injectedOptionalFlags.length > 0 && this.shouldFallbackWithoutFeatures(failedEntry, err)) {
          const namedFlags = detectRefusedOptionalFlags(failedEntry.stderrTail, failedEntry.injectedOptionalFlags)
          const hasFlagEvidence = FEATURE_FLAG_REJECTED_RE.test(failedEntry.stderrTail)
            || (namedFlags.length > 0 && /(?:unknown|unrecognized|unexpected|invalid|unsupported|not\s+found)/i.test(failedEntry.stderrTail))
          if (namedFlags.length > 0 && hasFlagEvidence) {
            for (const f of namedFlags) {
              attemptRefusedFlags.add(f.id)
              confirmedNewRefusedFlags.add(f.id)
            }
            continue
          }
          if (hasFlagEvidence) {
            attemptAllFlagsRefused = true
            confirmedAllRefused = true
            for (const f of failedEntry.injectedOptionalFlags) {
              attemptRefusedFlags.add(f.id)
              confirmedNewRefusedFlags.add(f.id)
            }
            continue
          }
          attemptAllFlagsRefused = true
          unconfirmedDrop = true
          lastFailedExitCode = failedEntry.exitCode
          unconfirmedDroppedIds = failedEntry.injectedOptionalFlags.map((f) => f.id)
          continue
        }
        throw firstErr
      }
    }

    const activeEntry = entry
    let handleLeases = 0
    let detached = false
    let detachRequested = false
    // If the caller never acquires a lease (e.g. one-shot catalog probe), still reap after idleStopMs.
    this.maybeScheduleIdle(activeEntry)
    return {
      key: activeEntry.key,
      specKey: activeEntry.specKey,
      rpc: activeEntry.rpc,
      get pid() { return activeEntry.proc.child.pid },
      get draining() { return activeEntry.draining },
      get exited() { return activeEntry.exited },
      get cliVersion() { return activeEntry.cliVersion },
      get initializeResult() { return activeEntry.initializeResult },
      get binaryFingerprint() { return activeEntry.binaryFingerprint },
      markOutdated: () => { this.markEntryOutdated(activeEntry) },
      detach: () => {
        if (detached) return
        if (handleLeases === 0) {
          detached = true
          detachRequested = false
          this.detachExitListener(activeEntry, handlers)
        } else {
          detachRequested = true
        }
      },
      acquireLease: (id: string) => {
        if (!this.remote) this.checkRssAsync(activeEntry)
        this.cancelIdle(activeEntry)
        detachRequested = false
        if (detached) {
          detached = false
          this.attachExitListener(activeEntry, handlers)
        }
        this.attachLeaseHandler(activeEntry, handlers)
        activeEntry.leases.add(id)
        handleLeases += 1
        let released = false
        return () => {
          if (released) return
          released = true
          activeEntry.leases.delete(id)
          handleLeases = Math.max(0, handleLeases - 1)
          this.detachLeaseHandler(activeEntry, handlers)
          if (handleLeases === 0 && detachRequested && !detached) {
            detached = true
            detachRequested = false
            this.detachExitListener(activeEntry, handlers)
          }
          if (activeEntry.leases.size === 0 && activeEntry.pendingAcquires === 0) {
            if (activeEntry.draining) void this.stopEntry(activeEntry)
            else this.maybeScheduleIdle(activeEntry)
          }
        }
      },
      stop: (immediate?: boolean) => this.stopEntry(activeEntry, immediate),
    }
  }

  /** Stop all servers managed by this pool (called on adapter dispose / node shutdown). */
  async disposeAll(): Promise<void> {
    this.disposeGen += 1
    this.spawning.clear()
    const all = [...this.entries.values()].flat()
    this.entries.clear()
    await Promise.all(all.map((e) => this.stopEntry(e, true)))
  }

  get activeServerCount(): number {
    let n = 0
    for (const g of this.entries.values()) n += g.filter((e) => !e.exited).length
    return n
  }

  private async spawnEntry(
    key: string,
    baseKey: string,
    specKey: string,
    spec: CodexServerSpec,
    effectiveBaseArgs: readonly string[],
    activeOptionalFlags: readonly OptionalFlagItem[],
    usedFallbackArgs: boolean,
    preResolvedBin?: string,
    preBinaryFingerprint?: string,
    startInitTier = 0,
    genAtStart = this.disposeGen,
  ): Promise<PoolEntry> {
    const optionalArgTokens = activeOptionalFlags.flatMap((f) => f.args)
    const args = [...effectiveBaseArgs, ...optionalArgTokens, 'app-server']
    let proc: SupervisedProcess
    let resolvedBin: string | undefined = preResolvedBin
    let binaryFingerprint: string | undefined = preBinaryFingerprint
    if (this.remote) {
      const candidates = spec.commandCandidates && spec.commandCandidates.length > 0
        ? spec.commandCandidates
        : [spec.command]
      const extraDirs = spec.extraSearchDirs && spec.extraSearchDirs.length > 0 ? spec.extraSearchDirs : undefined
      let bin: string | undefined
      for (const cmd of candidates) {
        bin = await this.remote.which(cmd, extraDirs)
        if (this.disposeGen !== genAtStart) {
          throw new Error('codex shared server pool disposed during spawn')
        }
        if (bin) break
      }
      if (!bin) throw Object.assign(new Error(`${spec.command}: not found on ${this.remote.label}`), { code: 'NOT_FOUND' })
      resolvedBin = bin
      proc = this.remote.spawn({
        command: bin,
        args,
        env: { ...(spec.env ?? {}) },
        persistent: true,
      })
    } else {
      const bin = resolvedBin ?? resolveLocalSpecBinary(spec)
      if (!bin) throw Object.assign(new Error(`${spec.command}: not found`), { code: 'NOT_FOUND' })
      resolvedBin = bin
      binaryFingerprint ??= computeSpecBinaryFingerprint(bin, spec.args)
      const launch = resolveSpawnLaunch(bin, args)
      const spawnEnv: NodeJS.ProcessEnv = spec.isolatedEnv
        ? buildIsolatedCodexSpawnEnv(spec.env, launch.env, bin)
        : cleanEnv(process.env, { ...(spec.env ?? {}), ...(launch.env ?? {}) })
      const preserveEnv = launch.env && Object.keys(launch.env).length > 0 ? { ...launch.env } : undefined
      proc = spawnSupervisedProcess({
        command: launch.file,
        args: launch.args,
        cwd: process.cwd(),
        env: spawnEnv,
        lifetime: 'session',
        closeRequest: 'stdin-end-and-sigterm',
        direct: this.directSpawn,
        ...(launch.options?.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        ...(preserveEnv ? { preserveEnv } : {}),
      })
    }

    const rpc = new JsonRpcPeer((m) => {
      try { proc.child.stdin?.write(`${JSON.stringify(m)}\n`) } catch { /* stream closed */ }
    })
    rpc.onOversized = (report) => {
      this.recordDiagnostic(
        'codex_oversized_frame',
        'warn',
        `Dropped oversized Codex JSON-RPC ${report.kind}${report.method ? ` (${report.method})` : ''} exceeding ${report.maxLineChars} chars`,
        {
          kind: report.kind,
          maxLineChars: report.maxLineChars,
          ...(report.method ? { method: report.method } : {}),
          ...(report.id !== undefined ? { rpcId: report.id } : {}),
        },
      )
    }
    wireLines(proc.child, (line) => { rpc.handleLine(line) }, {
      onOversized: (info) => rpc.handleOversizedLine(info),
      ...(this.maxLineChars !== undefined ? { maxLineChars: this.maxLineChars } : {}),
    })

    const entry: PoolEntry = {
      key,
      baseKey,
      specKey,
      spec,
      resolvedBin,
      binaryFingerprint,
      cliVersion: undefined,
      initializeResult: undefined,
      proc,
      rpc,
      leases: new Set(),
      pendingAcquires: 0,
      handlers: new Set(),
      handlerLeaseCounts: new Map(),
      exitListeners: new Set(),
      exitListenerCounts: new Map(),
      draining: false,
      exited: false,
      initialized: false,
      injectedOptionalFlags: activeOptionalFlags,
      usedFallbackArgs,
      settledInitTier: undefined,
      initRejectedTier: undefined,
      spawnedAt: Date.now(),
      exitCode: null,
      spawnError: false,
      stderrTail: '',
      lastRssCheckAt: Date.now(),
      ready: Promise.resolve(),
    }

    proc.child.stderr?.setEncoding('utf8')
    proc.child.stderr?.on('data', (chunk: string) => {
      entry.stderrTail = (entry.stderrTail + chunk).slice(-4_096)
    })

    if (this.ownership) {
      void proc.pgid.then((pgid) => {
        if (pgid && !entry.exited) {
          entry.ownership = this.ownership!.register({ pgid, agentId: 'codex' })
        }
      })
    }

    const onGone = (err: Error): void => {
      if (entry.exited) return
      entry.exited = true
      this.cancelIdle(entry)
      rpc.close(err)
      entry.ownership?.remove()
      entry.ownership = undefined
      this.removeEntry(entry)
      const listeners = new Set([...entry.handlers, ...entry.exitListeners])
      entry.handlers.clear()
      entry.handlerLeaseCounts.clear()
      entry.exitListeners.clear()
      entry.exitListenerCounts.clear()
      for (const h of listeners) {
        try { h.onExit(err) } catch { /* ignore */ }
      }
    }

    const finalizeExit = (code: number | null): void => {
      entry.exitCode = code
      if (MISSING_APP_SERVER_RE.test(entry.stderrTail)) {
        const tail = entry.stderrTail.trim().slice(-400)
        onGone(new ProtocolError(
          'E_CLI_VERSION_UNSUPPORTED',
          `codex CLI does not support the app-server subcommand: ${tail}`,
          { agent: 'codex', subcommand: 'app-server' },
        ))
        return
      }
      const detail = entry.stderrTail.trim() ? `: ${entry.stderrTail.trim().slice(-500)}` : ''
      const msg = this.remote && code === 255
        ? `SSH connection to ${this.remote.label} dropped (exit 255)${detail}`
        : `codex exited${code === null ? '' : ` (${String(code)})`}${detail}`
      onGone(new Error(msg))
    }

    proc.child.on('exit', (code) => {
      if (!entry.initialized && !entry.exited) {
        // Wait briefly for stderr pipe flush before classifying startup exit (`app-server` missing vs `-c` flag rejection).
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(flushTimer)
          finalizeExit(code)
        }
        const flushTimer = setTimeout(done, 100)
        flushTimer.unref?.()
        proc.child.once('close', done)
        return
      }
      finalizeExit(code)
    })
    proc.child.on('error', (err) => {
      entry.spawnError = true
      onGone(new Error(`codex could not start: ${err.message}`))
    })

    rpc.notificationHandler = (method, params) => {
      for (const h of [...entry.handlers]) {
        try { h.onNotification(method, params as Record<string, unknown> | undefined) } catch { /* ignore */ }
      }
    }
    rpc.requestHandler = (method, params) => {
      const rec = params as Record<string, unknown> | undefined
      for (const h of [...entry.handlers]) {
        const answer = h.onRequest(method, rec)
        if (answer !== undefined) return answer
      }
      const fallback = this.unclaimedRequestRefusal(method, rec)
      return fallback !== undefined ? Promise.resolve(fallback) : undefined
    }

    entry.ready = (async () => {
      try {
        let initResult: unknown
        const clampedStart = Math.max(0, Math.min(startInitTier, INITIALIZE_PARAMS_TIERS.length - 1))
        for (let tier = clampedStart; tier < INITIALIZE_PARAMS_TIERS.length; tier++) {
          try {
            initResult = await rpc.request('initialize', INITIALIZE_PARAMS_TIERS[tier], { timeout: 30_000 })
            entry.settledInitTier = tier
            break
          } catch (initErr) {
            if (!isInitializeInvalidParamsError(initErr)) throw initErr
            entry.initRejectedTier = tier
            if (tier + 1 >= INITIALIZE_PARAMS_TIERS.length || entry.exited) throw initErr
          }
        }
        entry.initialized = true
        entry.initializeResult = initResult !== null && typeof initResult === 'object' && !Array.isArray(initResult)
          ? (initResult as Record<string, unknown>)
          : undefined
        const parsedInitVer = parseCodexInitializeVersion(initResult)
        entry.cliVersion = parsedInitVer && /^\d+\.\d+\.\d+/.test(parsedInitVer) ? parsedInitVer : undefined
        if (entry.cliVersion) {
          const versionTrackKey = entry.binaryFingerprint ?? entry.baseKey
          const prevObservedVer = this.observedVersionByFp.get(versionTrackKey)
          if (prevObservedVer !== undefined && prevObservedVer !== entry.cliVersion) {
            entry.versionDrifted = true
            const nfKey = `${entry.baseKey}:${entry.binaryFingerprint ?? ''}`
            this.initTierByKey.delete(nfKey)
            this.refusedConfigFlagsByKey.delete(nfKey)
            this.allFlagsRefusedKeys.delete(nfKey)
            this.fallbackArgsKeys.delete(nfKey)
            this.unconfirmedFeatureRejections.delete(nfKey)
          }
          setBoundedMap(this.observedVersionByFp, versionTrackKey, entry.cliVersion, MAX_OBSERVED_VERSIONS)
        }
        rpc.notify('initialized')
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))
        onGone(error)
        await proc.stop({ immediate: true }).catch(() => undefined)
        throw error
      }
    })()

    return entry
  }

  private checkRssAsync(entry: PoolEntry): void {
    if (entry.draining || entry.exited || this.rssCeilingKb <= 0) return
    const now = Date.now()
    if (now - entry.lastRssCheckAt < this.rssCheckIntervalMs) return
    entry.lastRssCheckAt = now
    void (async () => {
      const targetPid = (await entry.proc.pgid) ?? entry.proc.child.pid
      if (!targetPid || entry.exited) return
      const kb = await this.readRssKb(targetPid)
      if (kb !== null && kb > this.rssCeilingKb && !entry.exited) {
        entry.draining = true
        // Do not synchronously stop the server out from under the active acquire() caller;
        // leased callers stop it on release, and unleased callers are reaped by idle stop.
        this.maybeScheduleIdle(entry)
      }
    })().catch(() => undefined)
  }

  private cancelIdle(entry: PoolEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
  }

  private maybeScheduleIdle(entry: PoolEntry): void {
    if (entry.exited || entry.leases.size > 0 || entry.pendingAcquires > 0) return
    if (!entry.draining && this.idleStopMs <= 0) return
    if (entry.idleTimer) return
    const delay = this.idleStopMs > 0 ? this.idleStopMs : CODEX_SHARED_IDLE_STOP_MS
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined
      if (entry.leases.size === 0 && entry.pendingAcquires === 0 && !entry.exited) {
        void this.stopEntry(entry)
      }
    }, delay)
    entry.idleTimer.unref?.()
  }

  private removeEntry(entry: PoolEntry): void {
    const group = this.entries.get(entry.key)
    if (!group) return
    const next = group.filter((e) => e !== entry)
    if (next.length === 0) this.entries.delete(entry.key)
    else this.entries.set(entry.key, next)
  }

  private async stopEntry(entry: PoolEntry, immediate = false): Promise<void> {
    entry.draining = true
    this.cancelIdle(entry)
    this.removeEntry(entry)
    if (!entry.exited) {
      entry.exited = true
      const err = new Error('codex shared server stopped')
      entry.rpc.close(err)
      const listeners = new Set([...entry.handlers, ...entry.exitListeners])
      entry.handlers.clear()
      entry.handlerLeaseCounts.clear()
      entry.exitListeners.clear()
      entry.exitListenerCounts.clear()
      entry.leases.clear()
      for (const h of listeners) {
        try { h.onExit(err) } catch { /* ignore */ }
      }
      await entry.proc.stop({ immediate }).catch(() => undefined)
    } else {
      entry.handlers.clear()
      entry.handlerLeaseCounts.clear()
      entry.exitListeners.clear()
      entry.exitListenerCounts.clear()
      entry.leases.clear()
    }
    entry.ownership?.remove()
    entry.ownership = undefined
  }
}
