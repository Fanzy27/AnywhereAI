/**
 * Out-of-Process Plugin Sidecar Host Manager (`0.2.0` Phase 2A, `design-final.md` §5.1).
 *
 * Guarantees:
 *  1. Supports both `stdio` (NDJSON JSON-RPC 2.0 over stdin/stdout) and `streamable-http`
 *     (local spawned HTTP sidecar or SSRF-checked `remote-http` endpoint).
 *  2. Enforces `stateScope: 'hub_singleton' | 'device_workspace'` single-writer placement
 *     via `plugin_placements`: if the sole host device is offline, fails honestly with
 *     `E_PLUGIN_HOST_OFFLINE` (NEVER splits brain or silently falls back to another writer).
 *  3. Strict environment sanitization (`buildSanitizedSidecarEnv`): strips ALL Hub secrets,
 *     DB credentials, LLM keys, and OAuth tokens; passes ONLY a minimal safe allowlist +
 *     isolated plugin `HOME` / `AA_PLUGIN_*` metadata.
 *  4. 3-Strike crash circuit breaker: 3 crashes within a 5-minute sliding window automatically
 *     suspends the plugin (`status = 'suspended'`, persisted in `plugin_placements`) with
 *     explicit `resume()` recovery — NEVER crashes Core and NEVER trips host Bot circuit breakers.
 *  5. Graceful shutdown (`SIGTERM` -> grace timeout -> `SIGKILL`) + `process.once('exit')`
 *     anti-orphan child-process cleanup.
 *  6. Trust-tier placement checks: `community_local` on local host (`device-pinned` /
 *     `device-workspace` or local process when confirmation is required) requires explicit
 *     confirmation metadata (`local_exec_confirmed_at`); non-builtin plugins can NEVER claim `official`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { MAX_PLUGIN_MIGRATION_BYTES, ProtocolError } from '@anywhereai/protocol'
import type { Db } from '../../db/pool.ts'
import type { Log } from '../../util/logger.ts'
import {
  assertSecureMcpEndpoint,
  createSsrfGuardedFetch,
  isLoopbackHost,
  isPrivateOrMetadataIp,
} from '../../util/ssrf.ts'
import type { PluginStorageService } from './storage.ts'
import type {
  InstalledPluginRecord,
  PluginTrustTier,
  VerifiedCapabilityCallContext,
} from './types.ts'

export type SidecarStateScope = 'hub_singleton' | 'device_workspace'
export type SidecarPlacementMode = 'server-unit' | 'device-pinned' | 'device-workspace' | 'remote-http'
export type SidecarStatus = 'stopped' | 'starting' | 'ready' | 'offline' | 'suspended' | 'error'

export const SIDECAR_CRASH_WINDOW_MS = 5 * 60_000
export const SIDECAR_MAX_CRASHES_IN_WINDOW = 3
export const SIDECAR_DEFAULT_RPC_TIMEOUT_MS = 15_000
export const SIDECAR_GRACEFUL_SHUTDOWN_MS = 1_500
export const SIDECAR_MAX_STDIO_LINE_BYTES = 4 * 1024 * 1024
export const SIDECAR_MAX_MIGRATION_RESPONSE_BYTES = MAX_PLUGIN_MIGRATION_BYTES + 256 * 1024
export const SIDECAR_MAX_READY_URL_BUF_BYTES = 64 * 1024
export const SIDECAR_MAX_HTTP_RESPONSE_BYTES = 4 * 1024 * 1024
const SIDECAR_MAX_STDERR_LINE_CHARS = 1_024

const SAFE_BASE_ENV_KEYS = new Set([
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NODE_ENV',
  'USER',
  'LOGNAME',
  'SYSTEMROOT',
  'COMSPEC',
])

const FORBIDDEN_ENV_KEY_RE = /^(?:AA_|ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_|DEEPSEEK_|DATABASE_|PG[A-Z_]|POSTGRES_|AWS_|AZURE_|GCP_|GITHUB_|GITLAB_|SLACK_|FEISHU_|DISCORD_|TELEGRAM_|OAUTH_|STRIPE_|LD_|DYLD_|XDG_|NPM_CONFIG_|GIT_|SSH_|GPG_)|(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|CREDENTIAL|COOKIE|SESSION_KEY|PROXY|AUTH_SOCK)/i

const FORBIDDEN_EXTRA_ENV_KEYS = new Set([
  'HOME',
  'PATH',
  'TMPDIR',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'BASH_ENV',
  'ENV',
  'IFS',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'RUBYOPT',
  'PERL5OPT',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
])

export interface PluginPlacementRecord {
  pluginId: string
  stateScope: SidecarStateScope
  placementMode: SidecarPlacementMode
  hostDeviceId: string | null
  endpoint: string | null
  status: SidecarStatus
  lastSeenAt: number | null
  suspendedUntil: number | null
  suspendReason: string | null
  crashTimestamps: number[]
  localExecConfirmedAt: number | null
  localExecConfirmedBy: string | null
  meta: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

interface PlacementRow {
  plugin_id: string
  state_scope: SidecarStateScope
  placement_mode: SidecarPlacementMode
  host_device_id: string | null
  endpoint: string | null
  status: SidecarStatus
  last_seen_at: number | null
  suspended_until: number | null
  suspend_reason: string | null
  crash_timestamps_json: number[]
  local_exec_confirmed_at: number | null
  local_exec_confirmed_by: string | null
  meta_json: Record<string, unknown>
  created_at: number
  updated_at: number
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  maxResponseBytes: number
}

interface RunningSidecar {
  pluginId: string
  transport: 'stdio' | 'streamable-http'
  child: ChildProcessWithoutNullStreams | null
  endpoint?: string
  localSpawnedHttp: boolean
  stopping: boolean
  spawnErrored: boolean
  ready: boolean
  stdoutBuf: string
  stderrTail: string[]
  nextRpcId: number
  pending: Map<number, PendingRpc>
}

export interface SidecarHostDeps {
  db: Db
  storage: PluginStorageService
  getPlugin: (pluginId: string) => InstalledPluginRecord | undefined
  isDeviceOnline?: (deviceId: string) => boolean
  log?: Log | undefined
  now?: () => number
  fetchFn?: typeof fetch
  allowLoopbackHttpForTest?: boolean
  gracefulShutdownMs?: number
  rpcTimeoutMs?: number
  crashWindowMs?: number
  maxCrashesInWindow?: number
  onSuspended?: (pluginId: string, reason: string) => Promise<void> | void
}

function rowToPlacement(r: PlacementRow): PluginPlacementRecord {
  return {
    pluginId: r.plugin_id,
    stateScope: r.state_scope,
    placementMode: r.placement_mode,
    hostDeviceId: r.host_device_id,
    endpoint: r.endpoint,
    status: r.status,
    lastSeenAt: r.last_seen_at !== null ? Number(r.last_seen_at) : null,
    suspendedUntil: r.suspended_until !== null ? Number(r.suspended_until) : null,
    suspendReason: r.suspend_reason,
    crashTimestamps: Array.isArray(r.crash_timestamps_json) ? r.crash_timestamps_json.map(Number) : [],
    localExecConfirmedAt: r.local_exec_confirmed_at !== null ? Number(r.local_exec_confirmed_at) : null,
    localExecConfirmedBy: r.local_exec_confirmed_by,
    meta: r.meta_json && typeof r.meta_json === 'object' ? r.meta_json : {},
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  }
}

function assertNoTraversalSegment(rawPath: string, label: string): string {
  if (rawPath.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawPath)) {
    throw new ProtocolError('E_FORBIDDEN', `unsafe ${label} path`)
  }
  return resolve(rawPath)
}

/**
 * Build a strictly sanitized child-process environment for a plugin sidecar.
 * Strips ALL Hub secrets, database URLs/passwords, LLM API keys, OAuth tokens,
 * proxy credentials, and dynamic linker/runtime injection hooks.
 */
export function buildSanitizedSidecarEnv(opts: {
  pluginId: string
  slug: string
  runtimeDir: string
  dataDir: string
  sqlitePath?: string
  pluginConfig?: Record<string, unknown>
  baseEnv?: NodeJS.ProcessEnv
  extraEnv?: Record<string, string>
}): Record<string, string> {
  const safeRuntimeDir = assertNoTraversalSegment(opts.runtimeDir, 'runtimeDir')
  const safeDataDir = assertNoTraversalSegment(opts.dataDir, 'dataDir')
  const safeSqlitePath = opts.sqlitePath ? assertNoTraversalSegment(opts.sqlitePath, 'sqlitePath') : undefined
  const source = opts.baseEnv ?? process.env
  const env: Record<string, string> = {}

  for (const key of SAFE_BASE_ENV_KEYS) {
    const val = source[key]
    if (typeof val === 'string' && !FORBIDDEN_ENV_KEY_RE.test(key)) {
      env[key] = val
    }
  }

  // Always pin HOME and XDG_* inside the plugin's isolated runtime directory so child processes
  // never read ~/.ssh / ~/.claude / ~/.codex / ~/.config / ~/.anywhereai.
  env['HOME'] = safeRuntimeDir
  env['XDG_CONFIG_HOME'] = join(safeRuntimeDir, '.config')
  env['XDG_DATA_HOME'] = join(safeRuntimeDir, '.local', 'share')
  env['XDG_CACHE_HOME'] = join(safeRuntimeDir, '.cache')
  env['AA_PLUGIN_ID'] = opts.pluginId
  env['AA_PLUGIN_SLUG'] = opts.slug
  env['AA_PLUGIN_DATA_DIR'] = safeDataDir
  if (safeSqlitePath) {
    env['AA_PLUGIN_SQLITE_PATH'] = safeSqlitePath
  }
  if (opts.pluginConfig && Object.keys(opts.pluginConfig).length > 0) {
    env['AA_PLUGIN_CONFIG_JSON'] = JSON.stringify(opts.pluginConfig)
  }

  if (opts.extraEnv) {
    for (const [k, v] of Object.entries(opts.extraEnv)) {
      if (typeof v !== 'string') continue
      const upper = k.toUpperCase()
      if (FORBIDDEN_EXTRA_ENV_KEYS.has(upper)) continue
      if (FORBIDDEN_ENV_KEY_RE.test(k)) continue
      env[k] = v
    }
  }

  return env
}

/**
 * Validate trust-tier placement rules (`design-final.md` §5.1).
 * `community_local` plugins running on a local host (`device-pinned` / `device-workspace`)
 * require explicit confirmation metadata before execution.
 */
export function assertTrustTierPlacementAllowed(opts: {
  pluginId: string
  trustTier: PluginTrustTier
  builtin: boolean
  placementMode: SidecarPlacementMode
  localExecConfirmedAt: number | null
}): void {
  if (opts.trustTier === 'official' && !opts.builtin) {
    throw new ProtocolError('E_FORBIDDEN', `non-builtin plugin "${opts.pluginId}" cannot claim trustTier "official"`, {
      pluginId: opts.pluginId,
    })
  }
  if (
    opts.trustTier === 'community_local'
    && (opts.placementMode === 'device-pinned' || opts.placementMode === 'device-workspace')
    && opts.localExecConfirmedAt === null
  ) {
    throw new ProtocolError(
      'E_APPROVAL_REQUIRED',
      `community_local plugin "${opts.pluginId}" requires explicit local host execution confirmation before running in "${opts.placementMode}" mode`,
      {
        pluginId: opts.pluginId,
        trustTier: opts.trustTier,
        placementMode: opts.placementMode,
        requiresLocalConfirmation: true,
      },
    )
  }
}

/**
 * Reconcile desired Sidecar placement during install / reinstall / `AA_PLUGIN_DEV_DIRS` reload.
 *
 * Security & lifecycle invariants:
 * - Never auto-confirm `community_local` local-host execution (`device-pinned` / `device-workspace`);
 *   unconfirmed installs stage in `server-unit` with `awaitingLocalExecConfirmation: true`.
 * - If the user already explicitly confirmed execution in a still-compatible placement mode
 *   (including `server-unit` fallback or `device-workspace` / `device-pinned`), preserve that
 *   confirmed mode instead of forcing a mode transition that invalidates `localExecConfirmedAt`
 *   and fails reload/reinstall with `E_APPROVAL_REQUIRED`.
 * - If an upgrade changes `stateScope` so the previous mode is no longer compatible, fall back to
 *   staged `server-unit` and require fresh confirmation.
 */
export function resolveReinstallSidecarPlacement(
  rec: Pick<InstalledPluginRecord, 'trustTier' | 'manifest'>,
  existing: PluginPlacementRecord | null,
): {
  stateScope: SidecarStateScope
  placementMode: SidecarPlacementMode
  awaitingLocalExecConfirmation: boolean
  requestedPlacementMode?: SidecarPlacementMode
} {
  const coreRt = rec.manifest.runtime?.core
  const stateScope: SidecarStateScope = coreRt?.stateScope ?? 'hub_singleton'
  const requestedMode: SidecarPlacementMode = coreRt?.defaultPlacement ?? 'server-unit'
  const needsLocalConfirm =
    rec.trustTier === 'community_local'
    && (requestedMode === 'device-pinned' || requestedMode === 'device-workspace')

  const isModeCompatible = (mode: SidecarPlacementMode): boolean => {
    if (stateScope === 'hub_singleton' && mode === 'device-workspace') return false
    if (stateScope === 'device_workspace' && mode === 'device-pinned') return false
    if (stateScope === 'hub_singleton' && mode === 'device-pinned' && !existing?.hostDeviceId) return false
    if (mode === 'remote-http' && !(existing?.endpoint ?? coreRt?.endpoint)) return false
    return true
  }

  if (existing && existing.localExecConfirmedAt !== null && isModeCompatible(existing.placementMode)) {
    return {
      stateScope,
      placementMode: existing.placementMode,
      awaitingLocalExecConfirmation: false,
      ...(needsLocalConfirm && existing.placementMode !== requestedMode
        ? { requestedPlacementMode: requestedMode }
        : {}),
    }
  }

  if (needsLocalConfirm) {
    return {
      stateScope,
      placementMode: 'server-unit',
      awaitingLocalExecConfirmation: true,
      requestedPlacementMode: requestedMode,
    }
  }

  const fallbackMode: SidecarPlacementMode = isModeCompatible(requestedMode) ? requestedMode : 'server-unit'
  return {
    stateScope,
    placementMode: fallbackMode,
    awaitingLocalExecConfirmation: false,
  }
}

export class SidecarHostManager {
  private readonly db: Db
  private readonly storage: PluginStorageService
  private readonly getPlugin: SidecarHostDeps['getPlugin']
  private readonly isDeviceOnline: (deviceId: string) => boolean
  private readonly log: Log | undefined
  private readonly now: () => number
  /** Only populated when a test explicitly injects a custom fetch; production leaves undefined so `pinnedNodeFetch` enforces DNS-rebinding pinning! */
  private readonly customFetchFn: typeof fetch | undefined
  private readonly allowLoopbackHttpForTest: boolean
  private readonly gracefulShutdownMs: number
  private readonly rpcTimeoutMs: number
  private readonly crashWindowMs: number
  private readonly maxCrashesInWindow: number
  private readonly onSuspended: SidecarHostDeps['onSuspended']
  beforeReadyCheck: ((pluginId: string, targetDeviceId: string | null) => Promise<void> | void) | undefined

  private readonly running = new Map<string, RunningSidecar>()
  private readonly startingLocks = new Map<string, Promise<void>>()
  private readonly stopGenerations = new Map<string, number>()
  private readonly exitHandler: () => void
  private closed = false

  constructor(deps: SidecarHostDeps) {
    this.db = deps.db
    this.storage = deps.storage
    this.getPlugin = deps.getPlugin
    this.isDeviceOnline = deps.isDeviceOnline ?? (() => false)
    this.log = deps.log
    this.now = deps.now ?? Date.now
    this.customFetchFn = deps.fetchFn
    this.allowLoopbackHttpForTest = deps.allowLoopbackHttpForTest === true
    this.gracefulShutdownMs = deps.gracefulShutdownMs ?? SIDECAR_GRACEFUL_SHUTDOWN_MS
    this.rpcTimeoutMs = deps.rpcTimeoutMs ?? SIDECAR_DEFAULT_RPC_TIMEOUT_MS
    this.crashWindowMs = deps.crashWindowMs ?? SIDECAR_CRASH_WINDOW_MS
    this.maxCrashesInWindow = deps.maxCrashesInWindow ?? SIDECAR_MAX_CRASHES_IN_WINDOW
    this.onSuspended = deps.onSuspended

    this.exitHandler = () => {
      for (const proc of this.running.values()) {
        if (proc.child && proc.child.exitCode === null && !proc.child.killed) {
          try { proc.child.kill('SIGKILL') } catch { /* ignore */ }
        }
      }
    }
    process.once('exit', this.exitHandler)
  }

  async getPlacement(pluginId: string): Promise<PluginPlacementRecord | null> {
    const row = (await this.db.query<PlacementRow>(
      `SELECT * FROM plugin_placements WHERE plugin_id = $1 LIMIT 1`,
      [pluginId],
    )).rows[0]
    return row ? rowToPlacement(row) : null
  }

  async listPlacements(): Promise<PluginPlacementRecord[]> {
    const rows = (await this.db.query<PlacementRow>(
      `SELECT * FROM plugin_placements ORDER BY plugin_id ASC`,
    )).rows
    return rows.map(rowToPlacement)
  }

  /**
   * Ensure or update a single-writer placement row in `plugin_placements`.
   * Enforces `stateScope: 'hub_singleton' | 'device_workspace'` and trust-tier rules.
   */
  async configurePlacement(
    pluginId: string,
    input: {
      stateScope?: SidecarStateScope
      placementMode?: SidecarPlacementMode
      hostDeviceId?: string | null
      endpoint?: string | null
      confirmLocalExec?: boolean
      confirmedBy?: string
      meta?: Record<string, unknown>
    } = {},
  ): Promise<PluginPlacementRecord> {
    const plugin = this.getPlugin(pluginId)
    if (!plugin) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
    }
    const existing = await this.getPlacement(pluginId)
    const coreRt = plugin.manifest.runtime?.core
    const stateScope: SidecarStateScope = input.stateScope ?? existing?.stateScope ?? coreRt?.stateScope ?? 'hub_singleton'
    const defaultMode: SidecarPlacementMode = stateScope === 'device_workspace' ? 'device-workspace' : 'server-unit'
    const placementMode: SidecarPlacementMode = input.placementMode ?? existing?.placementMode ?? coreRt?.defaultPlacement ?? defaultMode
    const hostDeviceId = input.hostDeviceId !== undefined ? input.hostDeviceId : (existing?.hostDeviceId ?? null)
    const endpoint = input.endpoint !== undefined ? input.endpoint : (existing?.endpoint ?? coreRt?.endpoint ?? null)

    if (stateScope === 'hub_singleton' && placementMode === 'device-pinned' && !hostDeviceId) {
      throw new ProtocolError('E_VALIDATION', `hub_singleton plugin "${pluginId}" in device-pinned mode requires a single hostDeviceId`, {
        pluginId,
        stateScope,
        placementMode,
      })
    }
    if (stateScope === 'device_workspace' && placementMode === 'device-pinned') {
      throw new ProtocolError('E_VALIDATION', `device_workspace plugin "${pluginId}" cannot use device-pinned placement`, {
        pluginId,
        stateScope,
        placementMode,
      })
    }
    if (placementMode === 'remote-http') {
      if (!endpoint) {
        throw new ProtocolError('E_VALIDATION', `remote-http placement for "${pluginId}" requires an endpoint URL`)
      }
      await this.validateHttpEndpoint(endpoint, { localSpawnedOnly: false })
    }

    const now = this.now()
    const targetHostChanged = existing !== null && (
      existing.placementMode !== placementMode
      || (existing.hostDeviceId ?? null) !== (hostDeviceId ?? null)
    )
    const confirmedAt = input.confirmLocalExec === true
      ? now
      : input.confirmLocalExec === false || targetHostChanged
        ? null
        : (existing?.localExecConfirmedAt ?? null)
    const confirmedBy = input.confirmLocalExec === true
      ? (input.confirmedBy ?? 'user')
      : input.confirmLocalExec === false || targetHostChanged
        ? null
        : (existing?.localExecConfirmedBy ?? null)

    assertTrustTierPlacementAllowed({
      pluginId,
      trustTier: plugin.trustTier,
      builtin: plugin.builtin,
      placementMode,
      localExecConfirmedAt: confirmedAt,
    })

    const mergedMeta: Record<string, unknown> = { ...(existing?.meta ?? {}), ...(input.meta ?? {}) }
    if (confirmedAt !== null && mergedMeta['awaitingLocalExecConfirmation'] === true && input.meta?.['awaitingLocalExecConfirmation'] !== true) {
      mergedMeta['awaitingLocalExecConfirmation'] = false
    }
    const row = (await this.db.query<PlacementRow>(
      `INSERT INTO plugin_placements (
         plugin_id, state_scope, placement_mode, host_device_id, endpoint,
         status, last_seen_at, suspended_until, suspend_reason, crash_timestamps_json,
         local_exec_confirmed_at, local_exec_confirmed_by, meta_json, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,'stopped',NULL,NULL,NULL,'[]'::jsonb,$6,$7,$8::jsonb,$9,$9)
       ON CONFLICT (plugin_id) DO UPDATE SET
         state_scope = EXCLUDED.state_scope,
         placement_mode = EXCLUDED.placement_mode,
         host_device_id = EXCLUDED.host_device_id,
         endpoint = EXCLUDED.endpoint,
         local_exec_confirmed_at = EXCLUDED.local_exec_confirmed_at,
         local_exec_confirmed_by = EXCLUDED.local_exec_confirmed_by,
         meta_json = EXCLUDED.meta_json,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        pluginId,
        stateScope,
        placementMode,
        hostDeviceId,
        endpoint,
        confirmedAt,
        confirmedBy,
        JSON.stringify(mergedMeta),
        now,
      ],
    )).rows[0]!

    return rowToPlacement(row)
  }

  /** Record explicit user confirmation for a `community_local` plugin to execute on a local host. */
  async confirmLocalExecution(
    pluginId: string,
    actor = 'user',
    opts: { hostDeviceId?: string | null | undefined; placementMode?: SidecarPlacementMode | undefined } = {},
  ): Promise<PluginPlacementRecord> {
    const existing = await this.getPlacement(pluginId)
    const requestedMode = existing?.meta?.['requestedPlacementMode']
    const nextHostDeviceId = opts.hostDeviceId !== undefined ? opts.hostDeviceId : existing?.hostDeviceId
    const promotedMode: SidecarPlacementMode | undefined = opts.placementMode
      ?? (
        opts.hostDeviceId !== undefined && (requestedMode === 'device-pinned' || requestedMode === 'device-workspace')
          ? requestedMode
          : existing?.placementMode
      )
    return this.configurePlacement(pluginId, {
      ...(existing ? { stateScope: existing.stateScope } : {}),
      ...(promotedMode ? { placementMode: promotedMode } : {}),
      ...(nextHostDeviceId !== undefined ? { hostDeviceId: nextHostDeviceId } : {}),
      confirmLocalExec: true,
      confirmedBy: actor,
      meta: {
        awaitingLocalExecConfirmation: false,
        ...(promotedMode === requestedMode || opts.placementMode !== undefined ? { requestedPlacementMode: null } : {}),
      },
    })
  }

  /**
   * Single-writer host arbitration check:
   * - `hub_singleton` pinned to `hostDeviceId`: fails honestly with `E_PLUGIN_HOST_OFFLINE` when offline (NO silent fallback!).
   * - `device_workspace`: checks target `deviceId` (or bound `hostDeviceId`), fails with `E_PLUGIN_HOST_OFFLINE` when offline.
   * - Suspended by 3-Strike breaker: throws structured `E_PLUGIN_DISABLED` with `suspended: true` so callers degrade cleanly.
   */
  async assertPlacementReady(
    pluginId: string,
    opts: { targetDeviceId?: string | null } = {},
  ): Promise<PluginPlacementRecord> {
    const plugin = this.getPlugin(pluginId)
    if (!plugin) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
    }
    const placement = (await this.getPlacement(pluginId)) ?? (await this.configurePlacement(pluginId))

    if (placement.status === 'suspended') {
      throw new ProtocolError(
        'E_PLUGIN_DISABLED',
        `Plugin "${pluginId}" sidecar is suspended after repeated crashes (${placement.suspendReason ?? '3-strike circuit open'}). Resume manually to restart.`,
        {
          pluginId,
          suspended: true,
          suspendReason: placement.suspendReason ?? '3-strike crash threshold reached',
          crashCount: placement.crashTimestamps.length,
        },
      )
    }

    assertTrustTierPlacementAllowed({
      pluginId,
      trustTier: plugin.trustTier,
      builtin: plugin.builtin,
      placementMode: placement.placementMode,
      localExecConfirmedAt: placement.localExecConfirmedAt,
    })
    if (
      plugin.trustTier === 'community_local'
      && !plugin.builtin
      && placement.meta['awaitingLocalExecConfirmation'] === true
      && placement.localExecConfirmedAt === null
    ) {
      const requestedMode = typeof placement.meta['requestedPlacementMode'] === 'string'
        ? placement.meta['requestedPlacementMode']
        : placement.placementMode
      throw new ProtocolError(
        'E_APPROVAL_REQUIRED',
        `community_local plugin "${pluginId}" requires explicit local host execution confirmation before running in "${requestedMode}" mode`,
        {
          pluginId,
          trustTier: plugin.trustTier,
          placementMode: requestedMode,
          requiresLocalConfirmation: true,
        },
      )
    }

    if (placement.stateScope === 'hub_singleton' && placement.placementMode === 'device-pinned') {
      const hostId = placement.hostDeviceId
      if (!hostId || !this.isDeviceOnline(hostId)) {
        await this.updatePlacementStatus(pluginId, 'offline')
        throw new ProtocolError(
          'E_PLUGIN_HOST_OFFLINE',
          `Single-writer host device "${hostId ?? 'unassigned'}" for hub_singleton plugin "${pluginId}" is offline. Refusing fallback to prevent split-brain.`,
          { pluginId, stateScope: 'hub_singleton', hostDeviceId: hostId, placementMode: 'device-pinned' },
        )
      }
    } else if (placement.stateScope === 'device_workspace' && placement.placementMode === 'device-workspace') {
      const targetDev = opts.targetDeviceId ?? placement.hostDeviceId
      if (!targetDev || !this.isDeviceOnline(targetDev)) {
        await this.updatePlacementStatus(pluginId, 'offline')
        throw new ProtocolError(
          'E_PLUGIN_HOST_OFFLINE',
          `Workspace host device "${targetDev ?? 'unassigned'}" for device_workspace plugin "${pluginId}" is offline.`,
          { pluginId, stateScope: 'device_workspace', hostDeviceId: targetDev, placementMode: 'device-workspace' },
        )
      }
    }

    const targetDevForHook =
      placement.placementMode === 'device-pinned'
        ? placement.hostDeviceId
        : placement.placementMode === 'device-workspace'
          ? (opts.targetDeviceId ?? placement.hostDeviceId)
          : null
    if (this.beforeReadyCheck) {
      await this.beforeReadyCheck(pluginId, targetDevForHook ?? null)
    }
    const refreshedPlugin = this.getPlugin(pluginId)
    if (!refreshedPlugin || !refreshedPlugin.installed || !refreshedPlugin.enabled) {
      throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" is disabled or revoked`, { pluginId })
    }

    return placement
  }

  private async updatePlacementStatus(
    pluginId: string,
    status: SidecarStatus,
    extra: {
      lastSeenAt?: number | null
      suspendReason?: string | null
      suspendedUntil?: number | null
      crashTimestamps?: number[]
      endpoint?: string | null
    } = {},
  ): Promise<void> {
    const now = this.now()
    await this.db.query(
      `UPDATE plugin_placements
          SET status = $2,
              last_seen_at = COALESCE($3, last_seen_at),
              suspend_reason = CASE WHEN $4::boolean THEN $5 ELSE suspend_reason END,
              suspended_until = CASE WHEN $6::boolean THEN $7 ELSE suspended_until END,
              crash_timestamps_json = COALESCE($8::jsonb, crash_timestamps_json),
              endpoint = COALESCE($9, endpoint),
              updated_at = $10
        WHERE plugin_id = $1`,
      [
        pluginId,
        status,
        extra.lastSeenAt !== undefined ? extra.lastSeenAt : null,
        extra.suspendReason !== undefined,
        extra.suspendReason ?? null,
        extra.suspendedUntil !== undefined,
        extra.suspendedUntil ?? null,
        extra.crashTimestamps !== undefined ? JSON.stringify(extra.crashTimestamps) : null,
        extra.endpoint !== undefined ? extra.endpoint : null,
        now,
      ],
    ).catch(() => undefined)
  }

  private async validateHttpEndpoint(rawUrl: string, opts: { localSpawnedOnly?: boolean } = {}): Promise<URL> {
    if (rawUrl.includes('%25') || rawUrl.includes('\0') || /[\r\n]/.test(rawUrl)) {
      throw new ProtocolError('E_FORBIDDEN', `unsafe sidecar HTTP endpoint "${rawUrl}"`)
    }
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      throw new ProtocolError('E_VALIDATION', `invalid sidecar HTTP endpoint "${rawUrl}"`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ProtocolError('E_VALIDATION', `sidecar endpoint must use http or https`)
    }
    if (parsed.username || parsed.password) {
      throw new ProtocolError('E_FORBIDDEN', 'embedded credentials are not allowed in sidecar endpoint')
    }
    // Reject IPv6 zone identifiers (e.g. [fe80::1%25en0] or [::1%eth0])
    if (parsed.hostname.includes('%') || parsed.host.includes('%')) {
      throw new ProtocolError('E_FORBIDDEN', 'IPv6 zone identifiers are not allowed in sidecar endpoint')
    }
    if (opts.localSpawnedOnly === true) {
      if (!isLoopbackHost(parsed.hostname)) {
        throw new ProtocolError('E_FORBIDDEN', 'local spawned streamable-http sidecar must bind strictly to loopback')
      }
      return parsed
    }
    if (this.allowLoopbackHttpForTest && isLoopbackHost(parsed.hostname)) {
      return parsed
    }
    // Production `remote-http` sidecars MUST use public HTTPS endpoints (never loopback, private LAN, or metadata IPs).
    if (parsed.protocol !== 'https:') {
      throw new ProtocolError('E_FORBIDDEN', 'remote-http sidecar endpoint must use https://')
    }
    if (isLoopbackHost(parsed.hostname) || isPrivateOrMetadataIp(parsed.hostname)) {
      throw new ProtocolError('E_FORBIDDEN', 'remote-http sidecar endpoint cannot target loopback, private, or metadata IPs')
    }
    try {
      assertSecureMcpEndpoint(parsed, { allowInsecureHttp: false })
    } catch (err) {
      throw new ProtocolError('E_FORBIDDEN', err instanceof Error ? err.message : 'unsafe sidecar HTTP endpoint')
    }
    return parsed
  }

  /** Record an unexpected sidecar crash atomically (`FOR UPDATE`) and trip the 3-Strike breaker if >=3 crashes occur within 5 minutes. */
  private async handleUnexpectedExit(pluginId: string, code: number | null, signal: NodeJS.Signals | null, stderrTail: string[]): Promise<void> {
    const now = this.now()
    const reasonDetail = `exit code=${code ?? 'null'} signal=${signal ?? 'none'}${stderrTail.length > 0 ? ` (${stderrTail.slice(-2).join(' | ').slice(0, 200)})` : ''}`
    let suspendedReason: string | null = null
    let crashCount = 0

    await this.db.tx(async (tx) => {
      const row = (await tx.query<PlacementRow>(
        `SELECT * FROM plugin_placements WHERE plugin_id = $1 FOR UPDATE`,
        [pluginId],
      )).rows[0]
      if (!row) return
      const prevCrashes = (Array.isArray(row.crash_timestamps_json) ? row.crash_timestamps_json.map(Number) : [])
        .filter((ts) => now - ts <= this.crashWindowMs)
      const nextCrashes = [...prevCrashes, now]
      crashCount = nextCrashes.length
      if (nextCrashes.length >= this.maxCrashesInWindow) {
        suspendedReason = `3-strike crash circuit open (${nextCrashes.length} crashes within ${Math.round(this.crashWindowMs / 1000)}s): ${reasonDetail}`
        await tx.query(
          `UPDATE plugin_placements
              SET status = 'suspended',
                  suspend_reason = $2,
                  crash_timestamps_json = $3::jsonb,
                  updated_at = $4
            WHERE plugin_id = $1`,
          [pluginId, suspendedReason, JSON.stringify(nextCrashes), now],
        )
      } else {
        await tx.query(
          `UPDATE plugin_placements
              SET status = 'error',
                  crash_timestamps_json = $2::jsonb,
                  updated_at = $3
            WHERE plugin_id = $1`,
          [pluginId, JSON.stringify(nextCrashes), now],
        )
      }
    }).catch(() => undefined)

    if (suspendedReason) {
      this.log?.warn({ pluginId, crashes: crashCount, suspendReason: suspendedReason }, 'plugin sidecar suspended by 3-strike breaker')
      await Promise.resolve(this.onSuspended?.(pluginId, suspendedReason)).catch(() => undefined)
    } else if (crashCount > 0) {
      this.log?.warn({ pluginId, crashes: crashCount, reasonDetail }, 'plugin sidecar exited unexpectedly')
    }
  }

  /** Clear 3-Strike suspension and crash history so a suspended sidecar can be started cleanly again. */
  async resume(pluginId: string): Promise<PluginPlacementRecord> {
    const existing = await this.getPlacement(pluginId)
    if (!existing) {
      throw new ProtocolError('E_NOT_FOUND', `no placement record for plugin "${pluginId}"`, { pluginId })
    }
    await this.updatePlacementStatus(pluginId, 'stopped', {
      suspendReason: null,
      suspendedUntil: null,
      crashTimestamps: [],
    })
    return (await this.getPlacement(pluginId))!
  }

  /** Start a sidecar (stdio child process or streamable-http endpoint/child) and run an initialize + ping probe. */
  async start(
    pluginId: string,
    opts: { targetDeviceId?: string | null; extraEnv?: Record<string, string> } = {},
  ): Promise<PluginPlacementRecord> {
    if (this.closed) {
      throw new ProtocolError('E_PLUGIN_HOST_OFFLINE', 'sidecar host manager is shutting down')
    }
    const existingRun = this.running.get(pluginId)
    if (existingRun?.ready) {
      return (await this.getPlacement(pluginId))!
    }
    const inFlight = this.startingLocks.get(pluginId)
    if (inFlight) {
      await inFlight
      return (await this.getPlacement(pluginId))!
    }

    const startGen = this.stopGenerations.get(pluginId) ?? 0
    const isCancelled = (): boolean => this.closed || (this.stopGenerations.get(pluginId) ?? 0) !== startGen

    const startTask = (async () => {
      const plugin = this.getPlugin(pluginId)
      if (!plugin) throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`)
      if (!plugin.installed || !plugin.enabled) {
        throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" is disabled or uninstalled`, { pluginId })
      }
      const placement = await this.assertPlacementReady(pluginId, { targetDeviceId: opts.targetDeviceId })
      if (isCancelled()) {
        throw new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar "${pluginId}" start was cancelled`)
      }
      const coreRt = plugin.manifest.runtime?.core
      if (!coreRt || coreRt.kind !== 'out-of-proc-sidecar') {
        throw new ProtocolError('E_VALIDATION', `plugin "${pluginId}" is not configured as an out-of-proc-sidecar`)
      }

      const transport: 'stdio' | 'streamable-http' = placement.placementMode === 'remote-http'
        ? 'streamable-http'
        : (coreRt.transport ?? 'stdio')

      await this.updatePlacementStatus(pluginId, 'starting')
      if (isCancelled()) {
        await this.updatePlacementStatus(pluginId, 'stopped')
        throw new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar "${pluginId}" start was cancelled`)
      }

      if (transport === 'streamable-http' && !coreRt.command) {
        const endpoint = placement.endpoint ?? coreRt.endpoint
        if (!endpoint) {
          throw new ProtocolError('E_VALIDATION', `streamable-http sidecar "${pluginId}" requires an endpoint`)
        }
        await this.validateHttpEndpoint(endpoint, { localSpawnedOnly: false })
        const entry: RunningSidecar = {
          pluginId,
          transport: 'streamable-http',
          child: null,
          endpoint,
          localSpawnedHttp: false,
          stopping: false,
          spawnErrored: false,
          ready: false,
          stdoutBuf: '',
          stderrTail: [],
          nextRpcId: 1,
          pending: new Map(),
        }
        this.running.set(pluginId, entry)
        try {
          await this.sendHttpJsonRpc(entry, 'initialize', {
            protocolVersion: '2025-11-25',
            clientInfo: { name: 'anywhereai-core', version: '0.2.0' },
          })
          await this.sendHttpJsonRpc(entry, 'ping', {})
          if (isCancelled()) {
            this.running.delete(pluginId)
            await this.updatePlacementStatus(pluginId, 'stopped')
            throw new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar "${pluginId}" start was cancelled`)
          }
          entry.ready = true
          await this.updatePlacementStatus(pluginId, 'ready', { lastSeenAt: this.now(), endpoint })
        } catch (err) {
          if (this.running.get(pluginId) === entry) this.running.delete(pluginId)
          if (!isCancelled()) await this.updatePlacementStatus(pluginId, 'offline')
          if (err instanceof ProtocolError) throw err
          throw new ProtocolError('E_PLUGIN_HOST_OFFLINE', `streamable-http sidecar "${pluginId}" health probe failed: ${err instanceof Error ? err.message : String(err)}`, {
            pluginId,
            endpoint,
          })
        }
        return
      }

      // Spawn local stdio (or local-managed streamable-http) child process with sanitized env!
      if (!coreRt.command) {
        throw new ProtocolError('E_VALIDATION', `sidecar plugin "${pluginId}" is missing runtime.core.command`)
      }

      const runtimeDir = this.storage.getPluginRuntimeDir(pluginId)
      const dataDir = this.storage.getPluginDataDir(pluginId)
      mkdirSync(runtimeDir, { recursive: true })
      mkdirSync(dataDir, { recursive: true })

      const hasSqlite = plugin.manifest.permissions.includes('storage:sqlite')
      const env = buildSanitizedSidecarEnv({
        pluginId,
        slug: plugin.slug,
        runtimeDir,
        dataDir,
        ...(hasSqlite ? { sqlitePath: this.storage.getSqlitePath(pluginId) } : {}),
        pluginConfig: plugin.config,
        ...(opts.extraEnv ? { extraEnv: opts.extraEnv } : {}),
      })

      const devDirRaw = placement.meta['devMode'] !== false && typeof placement.meta['devDir'] === 'string' && placement.meta['devDir'].trim()
        ? placement.meta['devDir'].trim()
        : null
      const installedDirRaw = !devDirRaw && typeof placement.meta['installedDir'] === 'string' && placement.meta['installedDir'].trim()
        ? placement.meta['installedDir'].trim()
        : null
      const cwd = devDirRaw
        ? resolve(devDirRaw)
        : installedDirRaw
          ? resolve(installedDirRaw)
          : runtimeDir
      const args = Array.isArray(coreRt.args) ? coreRt.args.map(String) : []

      if (isCancelled()) {
        await this.updatePlacementStatus(pluginId, 'stopped')
        throw new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar "${pluginId}" start was cancelled`)
      }

      const child = spawn(coreRt.command, args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      const entry: RunningSidecar = {
        pluginId,
        transport,
        child,
        endpoint: placement.endpoint ?? coreRt.endpoint,
        localSpawnedHttp: transport === 'streamable-http',
        stopping: false,
        spawnErrored: false,
        ready: false,
        stdoutBuf: '',
        stderrTail: [],
        nextRpcId: 1,
        pending: new Map(),
      }
      this.running.set(pluginId, entry)

      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        for (const line of chunk.split(/\r?\n/)) {
          const clean = line.trim().slice(0, SIDECAR_MAX_STDERR_LINE_CHARS)
          if (!clean) continue
          entry.stderrTail.push(clean)
          if (entry.stderrTail.length > 20) entry.stderrTail.shift()
        }
      })

      if (transport === 'stdio') {
        child.stdout.setEncoding('utf8')
        child.stdout.on('data', (chunk: string) => {
          entry.stdoutBuf += chunk
          let maxAllowedBytes = SIDECAR_MAX_STDIO_LINE_BYTES
          for (const p of entry.pending.values()) {
            if (p.maxResponseBytes > maxAllowedBytes) maxAllowedBytes = p.maxResponseBytes
          }
          if (Buffer.byteLength(entry.stdoutBuf, 'utf8') > maxAllowedBytes) {
            entry.stdoutBuf = ''
            entry.stderrTail.push(`stdout frame exceeded ${maxAllowedBytes} bytes`)
            for (const p of entry.pending.values()) {
              clearTimeout(p.timer)
              p.reject(new ProtocolError('E_PAYLOAD_TOO_LARGE', `sidecar "${pluginId}" stdout frame exceeded limit`, { pluginId }))
            }
            entry.pending.clear()
            try { child.kill('SIGKILL') } catch { /* ignore */ }
            return
          }
          let idx: number
          while ((idx = entry.stdoutBuf.indexOf('\n')) !== -1) {
            const line = entry.stdoutBuf.slice(0, idx).trim()
            entry.stdoutBuf = entry.stdoutBuf.slice(idx + 1)
            if (!line) continue
            this.handleStdioLine(entry, line)
          }
        })
      }

      let exitHandled = false
      let exitRecorded: Promise<void> = Promise.resolve()
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnErr?: string }>((res) => {
        child.once('exit', (code, signal) => res({ code, signal }))
        child.once('error', (err) => res({ code: null, signal: null, spawnErr: err.message }))
      })

      child.once('error', (err) => {
        entry.spawnErrored = true
        entry.ready = false
        if (this.running.get(pluginId) === entry) {
          this.running.delete(pluginId)
        }
        entry.stderrTail.push(`spawn error: ${err.message.slice(0, 200)}`)
        for (const p of entry.pending.values()) {
          clearTimeout(p.timer)
          p.reject(new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar spawn error: ${err.message}`, { pluginId }))
        }
        entry.pending.clear()
        if (!exitHandled) {
          exitHandled = true
          const wasStopping = entry.stopping || isCancelled()
          exitRecorded = wasStopping
            ? this.updatePlacementStatus(pluginId, 'stopped')
            : this.handleUnexpectedExit(pluginId, null, null, [...entry.stderrTail])
        }
      })

      child.once('exit', (code, signal) => {
        if (this.running.get(pluginId) === entry) {
          this.running.delete(pluginId)
        }
        const wasStopping = entry.stopping || isCancelled()
        entry.ready = false
        for (const p of entry.pending.values()) {
          clearTimeout(p.timer)
          p.reject(new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar "${pluginId}" exited (code=${code}, signal=${signal})`, { pluginId }))
        }
        entry.pending.clear()
        if (!exitHandled) {
          exitHandled = true
          exitRecorded = !wasStopping
            ? this.handleUnexpectedExit(pluginId, code, signal, [...entry.stderrTail])
            : this.updatePlacementStatus(pluginId, 'stopped')
        }
      })

      // Health probe startup (stdio JSON-RPC initialize + ping; or wait for HTTP endpoint ready)
      try {
        if (transport === 'stdio') {
          await Promise.race([
            (async () => {
              await this.sendStdioJsonRpc(entry, 'initialize', {
                protocolVersion: '2025-11-25',
                clientInfo: { name: 'anywhereai-core', version: '0.2.0' },
              })
              await this.sendStdioJsonRpc(entry, 'ping', {})
            })(),
            exitPromise.then(({ code, signal, spawnErr }) => {
              throw new ProtocolError(
                'E_PLUGIN_HOST_OFFLINE',
                spawnErr
                  ? `sidecar "${pluginId}" spawn failed: ${spawnErr}`
                  : `sidecar "${pluginId}" exited during startup (code=${code}, signal=${signal})`,
                { pluginId },
              )
            }),
          ])
        } else {
          // Local child serving streamable-http: wait for stdout READY_URL=<url> or configured loopback endpoint
          const httpEndpoint = entry.endpoint ?? await this.waitForStdoutEndpoint(entry, exitPromise)
          await this.validateHttpEndpoint(httpEndpoint, { localSpawnedOnly: true })
          entry.endpoint = httpEndpoint
          await this.sendHttpJsonRpc(entry, 'initialize', {
            protocolVersion: '2025-11-25',
            clientInfo: { name: 'anywhereai-core', version: '0.2.0' },
          })
          await this.sendHttpJsonRpc(entry, 'ping', {})
        }
        if (isCancelled()) {
          await this.terminateEntry(entry, true)
          await exitRecorded
          throw new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar "${pluginId}" start was cancelled`)
        }
        entry.ready = true
        await this.updatePlacementStatus(pluginId, 'ready', {
          lastSeenAt: this.now(),
          ...(entry.endpoint ? { endpoint: entry.endpoint } : {}),
        })
      } catch (err) {
        // Ensure child does not leak on failed health probe and crash accounting completes deterministically
        await this.terminateEntry(entry, isCancelled())
        await exitRecorded
        throw err
      }
    })()

    this.startingLocks.set(pluginId, startTask)
    try {
      await startTask
    } finally {
      if (this.startingLocks.get(pluginId) === startTask) {
        this.startingLocks.delete(pluginId)
      }
    }
    return (await this.getPlacement(pluginId))!
  }

  private waitForStdoutEndpoint(
    entry: RunningSidecar,
    exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
  ): Promise<string> {
    return new Promise<string>((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => {
        cleanup()
        rejectUrl(new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar "${entry.pluginId}" timed out waiting for HTTP endpoint`))
      }, this.rpcTimeoutMs)
      timer.unref?.()

      let buf = ''
      const onData = (chunk: string) => {
        buf += chunk
        if (Buffer.byteLength(buf, 'utf8') > SIDECAR_MAX_READY_URL_BUF_BYTES) {
          cleanup()
          rejectUrl(new ProtocolError('E_PAYLOAD_TOO_LARGE', `sidecar "${entry.pluginId}" stdout exceeded READY_URL buffer limit`))
          return
        }
        let idx: number
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          const m = /^READY_URL=(https?:\/\/\S+)$/.exec(line)
          if (m) {
            cleanup()
            resolveUrl(m[1]!)
            return
          }
        }
      }
      const cleanup = () => {
        clearTimeout(timer)
        entry.child?.stdout.off('data', onData)
      }
      entry.child?.stdout.setEncoding('utf8')
      entry.child?.stdout.on('data', onData)
      void exitPromise.then(({ code, signal }) => {
        cleanup()
        rejectUrl(new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar "${entry.pluginId}" exited before HTTP ready (code=${code}, signal=${signal})`))
      })
    })
  }

  private handleStdioLine(entry: RunningSidecar, line: string): void {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    const id = typeof msg['id'] === 'number' ? msg['id'] : null
    if (id === null) return
    const pending = entry.pending.get(id)
    if (!pending) return
    entry.pending.delete(id)
    clearTimeout(pending.timer)
    if (msg['error'] && typeof msg['error'] === 'object') {
      const errObj = msg['error'] as { code?: number; message?: string; data?: unknown }
      pending.reject(new ProtocolError('E_INTERNAL', errObj.message ?? 'sidecar RPC error', {
        pluginId: entry.pluginId,
        rpcCode: errObj.code ?? -32603,
      }))
    } else {
      pending.resolve(msg['result'])
    }
  }

  private sendStdioJsonRpc(
    entry: RunningSidecar,
    method: string,
    params: unknown,
    opts: { maxResponseBytes?: number } = {},
  ): Promise<unknown> {
    if (!entry.child || entry.child.exitCode !== null || entry.child.killed || !entry.child.stdin.writable) {
      return Promise.reject(new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar "${entry.pluginId}" stdio pipe is closed`))
    }
    const maxResponseBytes = Math.min(
      Math.max(SIDECAR_MAX_STDIO_LINE_BYTES, opts.maxResponseBytes ?? SIDECAR_MAX_STDIO_LINE_BYTES),
      SIDECAR_MAX_MIGRATION_RESPONSE_BYTES,
    )
    const id = entry.nextRpcId++
    return new Promise((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        entry.pending.delete(id)
        rejectRpc(new ProtocolError('E_TIMEOUT', `sidecar "${entry.pluginId}" RPC "${method}" timed out after ${this.rpcTimeoutMs}ms`, {
          pluginId: entry.pluginId,
          method,
        }))
      }, this.rpcTimeoutMs)
      timer.unref?.()
      entry.pending.set(id, { resolve: resolveRpc, reject: rejectRpc, timer, maxResponseBytes })
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
      entry.child!.stdin.write(payload, (err) => {
        if (err) {
          entry.pending.delete(id)
          clearTimeout(timer)
          rejectRpc(new ProtocolError('E_PLUGIN_HOST_OFFLINE', `failed writing to sidecar "${entry.pluginId}": ${err.message}`))
        }
      })
    })
  }

  private async sendHttpJsonRpc(
    entry: RunningSidecar,
    method: string,
    params: unknown,
    opts: { maxResponseBytes?: number } = {},
  ): Promise<unknown> {
    if (!entry.endpoint) {
      throw new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar "${entry.pluginId}" has no HTTP endpoint`)
    }
    const maxResponseBytes = Math.min(
      Math.max(SIDECAR_MAX_HTTP_RESPONSE_BYTES, opts.maxResponseBytes ?? SIDECAR_MAX_HTTP_RESPONSE_BYTES),
      SIDECAR_MAX_MIGRATION_RESPONSE_BYTES,
    )
    const id = entry.nextRpcId++
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), this.rpcTimeoutMs)
    timer.unref?.()
    try {
      const parsed = await this.validateHttpEndpoint(entry.endpoint, { localSpawnedOnly: entry.localSpawnedHttp })
      const useDirectLoopback =
        (entry.localSpawnedHttp || this.allowLoopbackHttpForTest) && isLoopbackHost(parsed.hostname)
      const httpFetch = useDirectLoopback
        ? (this.customFetchFn ?? fetch)
        : createSsrfGuardedFetch({
            resourceUrl: entry.endpoint,
            allowRedirects: false,
            maxBytes: maxResponseBytes,
            timeoutMs: this.rpcTimeoutMs,
            ...(this.customFetchFn ? { fetchFn: this.customFetchFn } : {}),
          })
      const resp = await httpFetch(entry.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: ac.signal,
        redirect: 'error',
      })
      if (!resp.ok) {
        throw new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar HTTP ${resp.status}`, { pluginId: entry.pluginId, status: resp.status })
      }
      // Enforce bounded response size even on direct loopback HTTP sidecars (prevents OOM from huge JSON-RPC payloads).
      const rawBuf = await this.readBoundedHttpBody(resp, maxResponseBytes, entry.pluginId)
      const json = JSON.parse(rawBuf.toString('utf8')) as { result?: unknown; error?: { code?: number; message?: string } }
      if (json.error) {
        throw new ProtocolError('E_INTERNAL', json.error.message ?? 'sidecar HTTP JSON-RPC error', {
          pluginId: entry.pluginId,
          rpcCode: json.error.code ?? -32603,
        })
      }
      return json.result
    } catch (err) {
      if (err instanceof ProtocolError) throw err
      throw new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar HTTP call failed: ${err instanceof Error ? err.message : String(err)}`, {
        pluginId: entry.pluginId,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  private async readBoundedHttpBody(resp: Response, maxBytes: number, pluginId: string): Promise<Buffer> {
    if (!resp.body) {
      const text = await resp.text()
      const buf = Buffer.from(text, 'utf8')
      if (buf.byteLength > maxBytes) {
        throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `sidecar "${pluginId}" HTTP response exceeded ${maxBytes} bytes`, { pluginId })
      }
      return buf
    }
    const reader = resp.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `sidecar "${pluginId}" HTTP response exceeded ${maxBytes} bytes`, { pluginId })
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks, total)
  }

  async healthCheck(pluginId: string): Promise<{ ok: boolean; status: SidecarStatus; latencyMs: number; error?: string }> {
    const startedAt = this.now()
    const entry = this.running.get(pluginId)
    if (!entry || !entry.ready) {
      const p = await this.getPlacement(pluginId)
      return { ok: false, status: p?.status ?? 'stopped', latencyMs: 0, error: 'sidecar not running' }
    }
    try {
      if (entry.transport === 'stdio') await this.sendStdioJsonRpc(entry, 'ping', {})
      else await this.sendHttpJsonRpc(entry, 'ping', {})
      const now = this.now()
      await this.updatePlacementStatus(pluginId, 'ready', { lastSeenAt: now })
      return { ok: true, status: 'ready', latencyMs: Math.max(0, now - startedAt) }
    } catch (err) {
      return {
        ok: false,
        status: 'error',
        latencyMs: Math.max(0, this.now() - startedAt),
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /** Invoke an MCP tool (`tools/call`) on a plugin's out-of-process sidecar. */
  async callTool(
    pluginId: string,
    toolName: string,
    args: Record<string, unknown>,
    ctx: VerifiedCapabilityCallContext,
    opts: { targetDeviceId?: string | null } = {},
  ): Promise<Record<string, unknown>> {
    const plugin = this.getPlugin(pluginId)
    if (!plugin) throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`)
    if (!plugin.installed || !plugin.enabled) {
      throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" is disabled or uninstalled`, { pluginId })
    }
    await this.assertPlacementReady(pluginId, { targetDeviceId: opts.targetDeviceId })
    let entry = this.running.get(pluginId)
    if (!entry || !entry.ready) {
      await this.start(pluginId, { targetDeviceId: opts.targetDeviceId })
      entry = this.running.get(pluginId)
    }
    if (!entry || !entry.ready) {
      throw new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar "${pluginId}" is unavailable`)
    }
    const params = {
      name: toolName,
      arguments: args,
      _meta: {
        callerActor: ctx.callerActor,
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...(ctx.sessionPrivacy ? { sessionPrivacy: ctx.sessionPrivacy } : {}),
      },
    }
    const res = entry.transport === 'stdio'
      ? await this.sendStdioJsonRpc(entry, 'tools/call', params)
      : await this.sendHttpJsonRpc(entry, 'tools/call', params)
    await this.updatePlacementStatus(pluginId, 'ready', { lastSeenAt: this.now() })
    if (res && typeof res === 'object') {
      return res as Record<string, unknown>
    }
    return { ok: true, result: res }
  }

  /** Invoke an arbitrary JSON-RPC method on a plugin's sidecar (e.g. SDUI data endpoint, migration, or action handler). */
  async callMethod(
    pluginId: string,
    method: string,
    params: unknown,
    opts: { targetDeviceId?: string | null; maxResponseBytes?: number } = {},
  ): Promise<unknown> {
    const plugin = this.getPlugin(pluginId)
    if (!plugin) throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`)
    if (!plugin.installed || !plugin.enabled) {
      throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" is disabled or uninstalled`, { pluginId })
    }
    await this.assertPlacementReady(pluginId, { targetDeviceId: opts.targetDeviceId })
    let entry = this.running.get(pluginId)
    if (!entry || !entry.ready) {
      await this.start(pluginId, { targetDeviceId: opts.targetDeviceId })
      entry = this.running.get(pluginId)
    }
    if (!entry || !entry.ready) {
      throw new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar "${pluginId}" is unavailable`)
    }
    const rpcOpts = opts.maxResponseBytes !== undefined ? { maxResponseBytes: opts.maxResponseBytes } : {}
    const res = entry.transport === 'stdio'
      ? await this.sendStdioJsonRpc(entry, method, params, rpcOpts)
      : await this.sendHttpJsonRpc(entry, method, params, rpcOpts)
    await this.updatePlacementStatus(pluginId, 'ready', { lastSeenAt: this.now() })
    return res
  }

  private async terminateEntry(entry: RunningSidecar, markStopping: boolean): Promise<void> {
    if (markStopping) entry.stopping = true
    entry.ready = false
    if (this.running.get(entry.pluginId) === entry) {
      this.running.delete(entry.pluginId)
    }
    for (const p of entry.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar "${entry.pluginId}" stopped`))
    }
    entry.pending.clear()
    const child = entry.child
    if (!child || entry.spawnErrored || child.exitCode !== null) return
    try { child.stdin.end() } catch { /* ignore */ }
    const exited = new Promise<void>((res) => {
      if (child.exitCode !== null || entry.spawnErrored) { res(); return }
      child.once('exit', () => res())
      child.once('error', () => res())
    })
    try { child.kill('SIGTERM') } catch { /* ignore */ }
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      exited,
      new Promise<void>((res) => {
        timer = setTimeout(() => {
          if (child.exitCode === null) {
            try { child.kill('SIGKILL') } catch { /* ignore */ }
          }
          res()
        }, this.gracefulShutdownMs)
        timer.unref?.()
      }),
    ])
    if (timer !== undefined) clearTimeout(timer)
  }

  async stop(pluginId: string): Promise<void> {
    this.stopGenerations.set(pluginId, (this.stopGenerations.get(pluginId) ?? 0) + 1)
    const entry = this.running.get(pluginId)
    if (entry) {
      await this.terminateEntry(entry, true)
    }
    const inFlight = this.startingLocks.get(pluginId)
    if (inFlight) {
      await inFlight.catch(() => undefined)
      const straggler = this.running.get(pluginId)
      if (straggler) await this.terminateEntry(straggler, true)
    }
    await this.updatePlacementStatus(pluginId, 'stopped')
  }

  async stopAll(): Promise<void> {
    this.closed = true
    process.off('exit', this.exitHandler)
    for (const id of new Set([...this.running.keys(), ...this.startingLocks.keys()])) {
      this.stopGenerations.set(id, (this.stopGenerations.get(id) ?? 0) + 1)
    }
    const entries = [...this.running.values()]
    await Promise.allSettled(entries.map((e) => this.terminateEntry(e, true)))
    const inFlights = [...this.startingLocks.values()]
    if (inFlights.length > 0) {
      await Promise.allSettled(inFlights)
      const stragglers = [...this.running.values()]
      if (stragglers.length > 0) {
        await Promise.allSettled(stragglers.map((e) => this.terminateEntry(e, true)))
      }
    }
  }

  isRunning(pluginId: string): boolean {
    return this.running.get(pluginId)?.ready === true
  }

  /** Exposed for tests & diagnostics: returns PIDs of currently active spawned sidecar processes. */
  activePids(): number[] {
    const out: number[] = []
    for (const entry of this.running.values()) {
      if (entry.child?.pid && entry.child.exitCode === null) out.push(entry.child.pid)
    }
    return out
  }
}
