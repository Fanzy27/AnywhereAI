/**
 * DeviceNode: ties the hub link, agent adapters, discovery, leases and queues together. Own work.
 * It executes ONLY the hub_to_device methods registered below and the tools declared in its own node.hello; nothing the hub
 * sends is ever interpreted as a command line.
 */
import { randomUUID } from 'node:crypto'
import { join, isAbsolute, basename, dirname, resolve, sep } from 'node:path'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, watch, type Dirent, type FSWatcher } from 'node:fs'
import { z } from 'zod'
import {
  ProtocolError, classifyFailure, cleanSessionTitle, deriveSessionTitle, isUntitledPlaceholder, nativeQuestionReply, resolveTierForNativeMode, tierForNativeMode, utf8ByteLength, deliveryCapabilitiesOf, isUserQueueOrigin, type NodeHello, type SessionEventDraft, type SessionMeta, type SessionTitleAttachment, type ToolDecl, type AgentDecl, type DeviceInfo,
  type ParamsOf, type ResultOf, type AgentCatalog, type Presence, type SessionQueueState, QUEUE_LIMIT, LIMITS, isKnownErrorCode,
  type SlashCommandDecl, type AgentModeDecl,
  type LiveSessionReport, type SessionStatusReport,
  NodeMcpSyncParamsSchema, NodeMcpSyncResultSchema, isSuperAgentEligibleForMcp, isBuiltinWorkerBotName,
  BUILTIN_MONITOR_AGENT_ID, BUILTIN_REPORTER_AGENT_ID, BUILTIN_MONITOR_BOT_NAME, BUILTIN_REPORTER_BOT_NAME,
  type NodeMcpSyncParams, type NodeMcpSyncResult, type EffectiveMcpMount, type ScannedDeviceAgent,
  type CliDiagnostic, type CliProbeStatus,
} from '@anywhereai/protocol'
import { HubLink, type LinkState } from './link/client.ts'
import { Outbox } from './link/outbox.ts'
import type { TokenStore } from './link/token-store.ts'
import type { AgentAdapter, AdapterSession, CatalogInfo, ConfigureSessionOptions, ConfigureSessionResult, CommandListResult, DetectResult, ForkOptions, LocalAttachment, PluginMcpMountConfig, RemoteSpawnTransport } from './adapters/types.ts'
import { getAcpAgentSpec } from './adapters/acp-dialects.ts'
import { clearAgentProfilesCache } from './adapters/agent-profiles.ts'
import { CliDiagnosticsCollector, UNKNOWN_CLI_FLAG_RE, redactDiagnosticText, sanitizeCliDiagnostics } from './adapters/cli-specs.ts'
import { clearCliVersionCaches, sanitizeEngineVersion } from './adapters/cli-version.ts'
import { refreshSearchDirs } from './adapters/env.ts'
import { DraftEmitter } from './adapters/emitter.ts'
import { LeaseStore } from './leases.ts'
import { SessionQueue, effectiveQueueText, type QueueEntry } from './queue.ts'
import { buildNodeInjectionAck, formatContextEnvelope, splitContextEnvelopePrefix, stripContextEnvelopePrefix } from './bot-runtime-client.ts'
import { deriveHubHttpBase, extractNonMcpNativeTools, isBotRuntimeReadOnlyClamped, isBotRuntimeReadOnlyLocked, materializeBotExecutorSandbox, probeLiveMcpServerTools, resolveBotWorkingDir, type ResolvedBotRuntime } from './bot-executor-isolation.ts'
import {
  buildDynamicCliAgent,
  buildHostCliSearchDirs,
  clampScannedDeviceAgent,
  isReservedBuiltinAgentId,
  readPersistedCliAgents,
  scanHostCliAgents,
  writePersistedCliAgents,
  type BuildDynamicCliAgentOptions,
  type HostCliScanOptions,
} from './agent-host-scanner.ts'
import { BackgroundTurnGate } from './background-turn-gate.ts'
import { GitVerbExecutor, type GitVerbExecutorOptions } from './git-verbs.ts'
import { AttachmentCache, type RemoteAttachmentStager } from './attachments.ts'
import { LineageTable } from './discovery/lineage.ts'
import { DiscoveryBaselineStore } from './discovery/baseline.ts'
import { DigestLedger } from './digest.ts'
import { scanClaudeSessions } from './discovery/claude.ts'
import { scanCodexSessions } from './discovery/codex.ts'
import {
  classifyBackgroundPluginSession,
  matchesExternalSessionQuery,
  parseExternalSessionQuery,
} from './discovery/external-filter.ts'
import type { SkippedBackgroundPluginSession } from './discovery/types.ts'
import {
  findClaudeTranscriptFile,
  findCodexRolloutFile,
  findNativeAcpTranscriptFile,
  importAntigravityTranscript,
  importClaudeTranscript,
  importCodexRollout,
  importGeminiTranscript,
  importOpenCodeStoreTranscript,
  importSimpleRoleJsonlTranscript,
  isRootLikeCwd,
  lookupAntigravitySessionMeta,
  normalizeImportedCwd,
  sanitizeImportedBatch,
  scanNativeAcpStores,
} from './discovery/transcript-import.ts'
import {
  listCodexStoreSessions,
  mirrorCodexThread,
  updateCodexStoreTitle,
} from './discovery/codex-desktop-sync.ts'
import type { DiscoveredSession } from './discovery/types.ts'
import type { ImportedHistoryBatch } from './adapters/types.ts'
import { deniedDirs } from './locations/validate.ts'
import { expandTilde, tildify, real, within } from './locations/paths.ts'
import type { ResolvedLocations } from './locations/resolve.ts'
import { readJsonFile, writeFileAtomic } from './fsutil.ts'
import { TerminalRegistry } from './terminal.ts'
import { ProviderOwnershipJournal } from './runtime/ownership-journal.ts'
import { LocalSourceManager } from './sources/manager.ts'
import { ensureSharedSkillsDir, resolveSharedSkillsDir } from './skills.ts'
import { probeStdioMcpServer } from './mcp.ts'
import { isGraphicalDesktopAvailable, readLocalFileChunk, resolveDeviceFilePath, revealLocalFile, statLocalFile } from './file-access.ts'
import {
  WORKSPACE_DRIVES_ROOT,
  canonicalWorkspacePathKey,
  dedupeWorkspaceDirEntries,
  listWindowsDrives,
  normalizeWinDriveInput,
  normalizeWinDriveLetter,
  workspaceCrumbsFor,
  workspaceParentFor,
  type RawWorkspaceDirEntry,
} from './workspace-browse.ts'

/**
 * Fast, zero-subprocess detection of the main repository root when `cwd` sits inside a linked git worktree.
 * Walks up parent directories for `.git`: if `.git` is a regular file containing `gitdir: ...`, resolves its
 * `commondir` (if present) and returns the parent directory of the shared `.git` directory when it differs
 * from the worktree root. Returns `undefined` for ordinary non-worktree directories or on any I/O error.
 */
export function resolveGitCommonRoot(cwd: string | undefined): string | undefined {
  if (!cwd || cwd.trim() === '') return undefined
  let dir = resolve(cwd)
  for (let depth = 0; depth < 24; depth++) {
    const dotGit = join(dir, '.git')
    try {
      const st = statSync(dotGit)
      if (st.isDirectory()) return undefined // already in the main repo checkout
      if (st.isFile()) {
        const raw = readFileSync(dotGit, 'utf8')
        const m = /^\s*gitdir:\s*(.+?)\s*$/m.exec(raw)
        if (!m?.[1]) return undefined
        const gitDir = isAbsolute(m[1]) ? resolve(m[1]) : resolve(dir, m[1])
        let commonGitDir = gitDir
        const commonFile = join(gitDir, 'commondir')
        if (existsSync(commonFile)) {
          const rel = readFileSync(commonFile, 'utf8').trim()
          if (rel) commonGitDir = isAbsolute(rel) ? resolve(rel) : resolve(gitDir, rel)
        }
        if (basename(commonGitDir) === '.git') {
          const commonRoot = dirname(commonGitDir)
          if (commonRoot && commonRoot !== dir) return commonRoot
        }
        return undefined
      }
    } catch { /* not found at this level */ }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

export interface DiscoveryRoots {
  claude?: string
  codex?: string
  /** Separate Codex Desktop home (e.g. `~/.codex`) when CLI uses a wrapper `CODEX_HOME` (e.g. `~/.codex-gw`). */
  codexDesktop?: string
  /** User home directory for scanning native ACP agent stores (OpenCode, CodeBuddy, Qwen Code, etc.). */
  homeDir?: string
  /**
   * Opt-in background sync of newer external turns ONLY for sessions the user has ALREADY manually
   * imported (`POST /api/v1/sessions/import`). Defaults to `false`. NEVER auto-imports unimported
   * external sessions (neither pre-existing nor newly created).
   */
  autoSync?: boolean
  /**
   * @deprecated Strict manual-import-only policy is always enforced; this flag is ignored and never
   * auto-imports unimported external sessions.
   */
  includePreexisting?: boolean
  /** Mirror AnywhereAI Codex sessions into `codexDesktop` (`~/.codex`) safely (rollouts + SQLite index only; never touches config.toml/auth.json). */
  mirrorCodexToDesktop?: boolean
}

export interface RemoteFsBridge {
  validateCwd(candidate: string): Promise<string>
  browse(path: string | undefined, showHidden: boolean): Promise<ResultOf<'node.workspace.browse'>>
  create(name: string, parent: string | undefined): Promise<{ cwd: string }>
  statFile?(path: string): Promise<ResultOf<'node.file.stat'>>
  readFileChunk?(path: string, offset: number, length: number): Promise<ResultOf<'node.file.read_chunk'>>
  executeDeviceVerb?(params: ParamsOf<'node.device.verb'>): Promise<ResultOf<'node.device.verb'>>
}

export interface RemoteDiscoveryBridge {
  discover(params: ParamsOf<'node.session.discover'>): Promise<ResultOf<'node.session.discover'>['sessions']>
  importHistory(params: ParamsOf<'node.session.import_history'>): Promise<ImportedHistoryBatch>
}

export interface TerminalController {
  open(p: ParamsOf<'node.terminal.open'> & { cwd: string }): ResultOf<'node.terminal.open'> | Promise<ResultOf<'node.terminal.open'>>
  read(p: ParamsOf<'node.terminal.read'>): ResultOf<'node.terminal.read'>
  input(p: ParamsOf<'node.terminal.input'>): ResultOf<'node.terminal.input'>
  resize(p: ParamsOf<'node.terminal.resize'>): ResultOf<'node.terminal.resize'>
  close(p: ParamsOf<'node.terminal.close'>): ResultOf<'node.terminal.close'> | Promise<ResultOf<'node.terminal.close'>>
  closeSession(sessionId: string): Promise<void>
  closeAll(): Promise<void>
}

export interface AgentEntry { id: string; adapter: AgentAdapter; name?: string; role?: string; kind?: string; model?: string; loginHint?: string; defaultPermission?: 'read' | 'write' | 'full'; /** Server runtimes can emit independently of user sends. Restore their observer on startup. */ eagerResume?: boolean }

export interface DeviceTool { decl: ToolDecl; run: (args: Record<string, unknown>) => Promise<unknown> }

/**
 * The device runtime behind `node.bot.create` (the DSH/DS-Bot host in production, a fake in tests). It creates the
 * runtime object and reports the declaration pieces; the NODE owns the agent registry entry, so a caller can never
 * advertise a Bot the node does not route requests to.
 */
export interface DeviceBotHost {
  create(input: {
    name: string
    role?: string
    instructions?: string
    model?: string
    effort?: string
    color?: string
    projectMeta?: ParamsOf<'node.bot.create'>['projectMeta']
  }): Promise<{
    agent: { id: string; name: string; role?: string; kind: string; model?: string; eagerResume?: boolean; adapter: AgentAdapter }
  }>
  /** Remove one Bot from the runtime (its conversations are the hub's timeline, archived by the hub). */
  delete?(input: { agentId: string }): Promise<{ deleted: boolean }>
}

export interface CliAgentHostOptions {
  /** Enable remote CLI/ACP agent scanning (`node.agent.scan`) and live hot-attach/detach (`node.agent.set_enabled`). */
  enabled: boolean
  /** Home directory used for CLI discovery, auth probes, terminal login, and spawned CLI processes (defaults to `homeDir`). */
  cliHomeDir?: string | undefined
  /** Additional executable search dirs (e.g. `AA_CLI_PATH`, `/usr/local/bin`, `<cliHomeDir>/.gemini/bin`). */
  extraSearchDirs?: readonly string[] | undefined
  /** Extra environment variables passed to scanned/spawned CLI adapters. */
  cliEnv?: Readonly<Record<string, string>> | undefined
  /** File path to persist enabled CLI/ACP agent IDs (defaults to `<stateDir>/cli-agents.json`). */
  persistPath?: string | undefined
  /** Optional override for host CLI/ACP scan (tests). */
  scanImpl?: ((opts: HostCliScanOptions) => Promise<ScannedDeviceAgent[]>) | undefined
  /** Optional override for building dynamic CLI/ACP adapters (tests). */
  buildAgentImpl?: ((id: string, opts: BuildDynamicCliAgentOptions) => { id: string; name: string; kind: 'cli'; adapter: AgentAdapter }) | undefined
}

export interface DeviceNodeOptions {
  hubUrl: string
  /** Where node state lives (outbox, leases, lineage, sessions.json, device.json): `<home>/node`. */
  stateDir: string
  locations: ResolvedLocations
  homeDir: string
  store: TokenStore
  device: Omit<DeviceInfo, 'id'> & { id?: string }
  agents: AgentEntry[]
  /** Bot runtime; absent = this device cannot create Bots (`node.bot.create` answers E_UNSUPPORTED_METHOD). */
  botHost?: DeviceBotHost
  /** Opt-in remote CLI/ACP agent host (used on Linux servers / headless nodes so clients can scan & connect installed CLIs). */
  cliAgentHost?: CliAgentHostOptions
  /** Explicit transcript roots for CLI-session discovery. Absent = no discovery (the real ~/.claude is never guessed). */
  discovery?: DiscoveryRoots
  discoveryIntervalMs?: number
  /** Background recheck interval (ms) while any agent is in `needs_login`. Default 12 000 ms; 0 disables. */
  authRecheckIntervalMs?: number
  tools?: DeviceTool[]
  /** Optional capabilities advertised in node.hello `meta.capabilities`. */
  capabilities?: string[]
  /** Extra non-secret metadata merged into `node.hello.meta` (e.g. `{ transport: 'ssh-relay', relayedBy, sshHost }`). */
  nodeMeta?: Record<string, unknown>
  /** Optional remote spawn transport for relayed virtual devices (used to invalidate cached `which` lookups on forced recheck). */
  remoteTransport?: RemoteSpawnTransport
  /** Optional remote filesystem bridge for relayed virtual devices (e.g. SSH stdio relay). */
  remoteFs?: RemoteFsBridge
  /** Callback invoked when Core pushes plugin enable/disable state (`node.plugin.sync`), e.g. toggling `VaultReplica` for `anywhere.docs`. */
  onPluginSync?: (plugins: ParamsOf<'node.plugin.sync'>['plugins']) => Promise<{ vaultReplicaState?: string } | void> | { vaultReplicaState?: string } | void
  /** Optional remote terminal controller for relayed virtual devices. */
  remoteTerminals?: TerminalController
  /** Optional remote external-session discovery/import bridge for relayed virtual devices. */
  remoteDiscovery?: RemoteDiscoveryBridge
  /** Optional remote attachment stager for relayed virtual devices (e.g. SSH stdio relay). */
  remoteAttachments?: RemoteAttachmentStager
  leaseDisconnectMs?: number
  /** Grace period (ms) before closing open interactive terminals after a transient WS disconnect (default 60_000). */
  terminalDisconnectGraceMs?: number
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void
  backoff?: { baseMs?: number; capMs?: number }
  random?: () => number
  defaultPermission?: 'read' | 'write' | 'full'
  /** Invoked via a serialized async queue whenever `node.mcp.sync` accepts a newer effective MCP config. */
  onMcpSync?: (payload: NodeMcpSyncParams) => void | Promise<void>
  /** Optional built-in monitor/reporter agent IDs for defense-in-depth MCP sync filtering. */
  monitorAgentId?: string | undefined
  reporterAgentId?: string | undefined
  /** Optional custom hardened Git Verb executor / options (for tests or custom worktrees root). */
  gitVerbs?: GitVerbExecutor | undefined
  gitVerbOptions?: Partial<GitVerbExecutorOptions> | undefined
  /** How long a stalled online outbox may suppress `node.sessions.status` terminal fallback (default 120_000 ms). */
  outboxFlushStallMs?: number
  /** Grace window (ms) before an open foreground turn whose adapter reports idle without `turn_ended` is reconciled as aborted (default 15_000 ms). */
  idleTurnGraceMs?: number
  /** Base backoff (ms) before retrying an unconfirmed external session sync (default 30_000 ms). */
  externalSyncRetryBaseMs?: number
  /** Maximum backoff cap (ms) for retrying an unconfirmed external session sync (default 900_000 ms / 15 min). */
  externalSyncRetryMaxMs?: number
  /** Optional clock override (ms since epoch) used by external sync retry scheduling in tests. */
  now?: () => number
  /** Invoked when the Hub revokes this device's token (`node.auth.revoked` or `E_TOKEN_REVOKED` on hello). */
  onRevoked?: () => void
  /** Invoked on explicit `wake()` and whenever the Hub link transitions to `'online'` (e.g. to wake persistent SSH bridges). */
  onWake?: () => void
}

const PREFIXED_REVISION_RE = /^(.*)-(\d+)$/
const NUMERIC_REVISION_RE = /^\d+$/

export function isMcpRevisionNewer(nextRevision: string, prevRevision: string | null, seenRevisions?: ReadonlySet<string>): boolean {
  if (prevRevision === null) return true
  if (nextRevision === prevRevision || seenRevisions?.has(nextRevision)) return false
  if (NUMERIC_REVISION_RE.test(nextRevision) && NUMERIC_REVISION_RE.test(prevRevision)) {
    return BigInt(nextRevision) > BigInt(prevRevision)
  }
  const nextPref = PREFIXED_REVISION_RE.exec(nextRevision)
  const prevPref = PREFIXED_REVISION_RE.exec(prevRevision)
  if (nextPref && prevPref) {
    if (nextPref[1] === prevPref[1]) {
      return BigInt(nextPref[2]!) > BigInt(prevPref[2]!)
    }
    return true
  }
  if (nextRevision === '0') return false
  return true
}

/** Return true when `candidatePath` has newer or larger content than `baselinePath` (guards dual-CODEX_HOME sync). */
function isCodexRolloutFresher(candidatePath: string, baselinePath: string): boolean {
  try {
    const cand = statSync(candidatePath)
    const base = statSync(baselinePath)
    return cand.size > base.size || cand.mtimeMs > base.mtimeMs + 1_000
  } catch {
    return false
  }
}

interface Rec {
  meta: SessionMeta
  agent: AgentEntry
  session: AdapterSession | undefined
  queue: SessionQueue
  gate: BackgroundTurnGate
  node: DraftEmitter
  capture: TurnCapture | undefined
  off: (() => void) | undefined
  title?: string
  /** How many engine-model title requests this session already spent (max 2; never loops). */
  titleAsked?: number
  /** True when the current `auto` title is a provisional first-prompt distillation that `suggestTitle` may upgrade once. */
  titleProvisional?: boolean
  /** Non-zero exit recorded on the last adapter crash; cleared on the next explicit open/turn. */
  lastCrashExit?: { code: number | null; reason?: string; at: number }
  /** Epoch ms of the most recent root adapter/gated event emitted for this session. */
  lastEventAt?: number
  /** In-memory isolated per-Bot executor runtime (never persisted to sessions.json). */
  botRuntime?: ResolvedBotRuntime
  /** In-memory incremental third-party plugin HTTP MCP gateway (`aa`) binding (never persisted to sessions.json). */
  pluginMcp?: PluginMcpMountConfig
  /** Persisted marker indicating this session belongs to an isolated Bot executor and MUST NOT run without `botRuntime`. */
  botIsolationRequired?: boolean
  /** Persisted Bot ID for an isolated Bot session (metadata only; never persists secrets/tokens). */
  botId?: string
  /** Last queue revision pushed to Hub for this session (avoids redundant empty queue pushes on every idle prompt). */
  lastPushedQueueRev?: number
  /** Clean user-visible input text, hidden flag, & attached review/quote annotations keyed by inputId so pre-turn context envelopes never leak into user_message events. */
  displayInputs?: Map<string, {
    text: string
    hidden: boolean
    reviewComments?: ParamsOf<'node.session.send'>['reviewComments']
    quoteRefs?: ParamsOf<'node.session.send'>['quoteRefs']
  }>
  /** True once an imported external (`startedBy === 'device'`) session has run a live turn in AnywhereAI (stops auto-sync retry loops because Hub skips auto-import after live turns). */
  liveTakenOver?: boolean
  /** True when a write lease was pre-acquired for a deferred in-place permission upgrade whose mode_changed flush has not committed yet. */
  pendingDeferredWriteLease?: boolean
  /** True while the currently open live runtime is running in a fail-closed read-only fallback due to a write-lease conflict; prevents transient wire defaults from permanently overwriting durable `permissionMode`/`modeId`. */
  leaseConflictReadOnlyFallback?: boolean
  /** Monotonic counter bumped whenever open/configure/command/mode_changed mutates modeId, planMode, or permissionMode; guards passive `node.session.commands` from overwriting newer mode state. */
  modeEpoch?: number
}

/** Accumulates one turn for the digest ledger: the query, the FINAL reply (text after the last top-level tool call), timings. */
interface TurnCapture {
  query: string
  origin: string | undefined
  startedAt: number
  reply: string
  afterTool: boolean
  attachments?: readonly SessionTitleAttachment[] | undefined
}

function cleanModeId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, 120)
}

function isPlanModeId(id: string | undefined): boolean {
  return typeof id === 'string' && /(^|[_:-])plan($|[_:-])/i.test(id.trim())
}

function sanitizeCommands(raw: readonly SlashCommandDecl[] | undefined): SlashCommandDecl[] {
  if (!Array.isArray(raw)) return []
  const out: SlashCommandDecl[] = []
  const seen = new Set<string>()
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue
    const name = typeof c.name === 'string' ? c.name.trim().replace(/^\/+/, '').slice(0, 120) : ''
    if (!name || seen.has(name)) continue
    seen.add(name)
    const source = c.source === 'native' || c.source === 'skill' || c.source === 'custom' || c.source === 'platform' ? c.source : 'native'
    const scope = c.scope === 'builtin' || c.scope === 'user' || c.scope === 'project' || c.scope === 'plugin' ? c.scope : undefined
    const description = typeof c.description === 'string' ? c.description.slice(0, 2_000) : ''
    const argumentHint = typeof c.argumentHint === 'string' && c.argumentHint.trim() !== '' ? c.argumentHint.trim().slice(0, 500) : undefined
    const aliases = Array.isArray(c.aliases)
      ? c.aliases
          .map((a: unknown) => (typeof a === 'string' ? a.trim().replace(/^\/+/, '').slice(0, 120) : ''))
          .filter((a: string) => a !== '' && a !== name)
          .slice(0, 20)
      : undefined
    const modeAction = typeof c.modeAction === 'string' && c.modeAction.trim() !== '' ? c.modeAction.trim().slice(0, 60) : undefined
    out.push({
      name,
      description,
      source,
      ...(scope !== undefined ? { scope } : {}),
      ...(argumentHint !== undefined ? { argumentHint } : {}),
      ...(aliases !== undefined && aliases.length > 0 ? { aliases } : {}),
      ...(typeof c.acceptsAttachments === 'boolean' ? { acceptsAttachments: c.acceptsAttachments } : {}),
      ...(modeAction !== undefined ? { modeAction } : {}),
    })
    if (out.length >= 500) break
  }
  return out
}

function sanitizeModes(raw: readonly AgentModeDecl[] | undefined): AgentModeDecl[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: AgentModeDecl[] = []
  const seen = new Set<string>()
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue
    const id = cleanModeId(m.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const label = typeof m.label === 'string' && m.label.trim() !== '' ? m.label.trim().slice(0, 200) : id.slice(0, 200)
    const description = typeof m.description === 'string' && m.description.trim() !== '' ? m.description.trim().slice(0, 2_000) : undefined
    out.push({
      id,
      label,
      ...(description !== undefined ? { description } : {}),
    })
    if (out.length >= 64) break
  }
  return out.length > 0 ? out : undefined
}

const COMMANDS_PAYLOAD_MAX_BYTES = 768 * 1024
const SESSION_LIST_MAX_BYTES = 768 * 1024

function fitCommandsAndModesBudget(
  rawCommands: readonly SlashCommandDecl[] | undefined,
  rawModes: readonly AgentModeDecl[] | undefined,
  maxBytes = COMMANDS_PAYLOAD_MAX_BYTES,
): { commands: SlashCommandDecl[]; modes?: AgentModeDecl[] } {
  let commands = sanitizeCommands(rawCommands)
  let modes = sanitizeModes(rawModes)
  const measure = (cmds: readonly SlashCommandDecl[], mds: readonly AgentModeDecl[] | undefined): number =>
    utf8ByteLength(JSON.stringify({ commands: cmds, ...(mds !== undefined ? { modes: mds } : {}) }))

  if (measure(commands, modes) <= maxBytes) {
    return { commands, ...(modes !== undefined ? { modes } : {}) }
  }

  // Phase 1: compact verbose descriptions, hints, and alias lists while preserving command names
  if (modes !== undefined) {
    modes = modes.map((m) => ({
      id: m.id,
      label: m.label,
      ...(m.description !== undefined ? { description: m.description.slice(0, 200) } : {}),
    }))
  }
  commands = commands.map((c) => ({
    name: c.name,
    description: c.description.slice(0, 200),
    source: c.source,
    ...(c.scope !== undefined ? { scope: c.scope } : {}),
    ...(c.argumentHint !== undefined ? { argumentHint: c.argumentHint.slice(0, 120) } : {}),
    ...(c.aliases !== undefined && c.aliases.length > 0 ? { aliases: c.aliases.slice(0, 5) } : {}),
    ...(c.acceptsAttachments !== undefined ? { acceptsAttachments: c.acceptsAttachments } : {}),
    ...(c.modeAction !== undefined ? { modeAction: c.modeAction } : {}),
  }))

  if (measure(commands, modes) <= maxBytes) {
    return { commands, ...(modes !== undefined ? { modes } : {}) }
  }

  // Phase 2: strip optional fields and trim tail entries to stay strictly within frame budget
  const modesBytes = modes !== undefined ? utf8ByteLength(JSON.stringify(modes)) + 16 : 0
  const budgetForCmds = Math.max(256, maxBytes - modesBytes - 64)
  const trimmed: SlashCommandDecl[] = []
  let used = 2 // []
  for (const c of commands) {
    const compact: SlashCommandDecl = {
      name: c.name,
      description: '',
      source: c.source,
      ...(c.scope !== undefined ? { scope: c.scope } : {}),
      ...(c.modeAction !== undefined ? { modeAction: c.modeAction } : {}),
    }
    const sz = utf8ByteLength(JSON.stringify(compact)) + 1
    if (trimmed.length > 0 && used + sz > budgetForCmds) break
    trimmed.push(compact)
    used += sz
  }
  while (trimmed.length > 0 && measure(trimmed, modes) > maxBytes) {
    trimmed.pop()
  }
  if (modes !== undefined && measure(trimmed, modes) > maxBytes) {
    while (modes.length > 0 && measure(trimmed, modes) > maxBytes) {
      modes.pop()
    }
    if (modes.length === 0) modes = undefined
  }
  return { commands: trimmed, ...(modes !== undefined ? { modes } : {}) }
}

function resolveAgentNativeModeTier(
  agent: Pick<AgentEntry, 'kind' | 'adapter'>,
  modeId: string | undefined,
  opts?: { isBuiltinDshBot?: boolean },
): 'read' | 'write' | 'full' | undefined {
  if (!modeId) return undefined
  const primary = opts?.isBuiltinDshBot ? 'dsh' : agent.kind
  return tierForNativeMode(primary, modeId)
    ?? tierForNativeMode(agent.adapter.kind, modeId)
    ?? resolveTierForNativeMode(primary ?? agent.adapter.kind, modeId)
}

const persistedShape = (r: Rec) => ({ id: r.meta.id, agentId: r.meta.agentId, cwd: r.meta.cwd, noProject:r.meta.noProject, engineRef: r.meta.engineRef, title: r.meta.title, titleSource: r.meta.titleSource, model: r.meta.model, effort: r.meta.effort, writes: r.meta.writes, permissionMode: r.meta.permissionMode, planMode: r.meta.planMode, modeId: r.meta.modeId, state: r.meta.state, startedBy: r.meta.startedBy, lastAt: r.meta.lastAt, worker: r.meta.worker, ...(r.liveTakenOver ? { liveTakenOver: true } : {}), ...(r.botIsolationRequired ? { botIsolationRequired: true } : {}), ...(r.botId ? { botId: r.botId } : {}) })
const WorkspaceState = z.object({ permissionMode: z.enum(['read', 'write', 'full']), recentProjects: z.array(z.string().min(1).max(4096)).max(20) })
const AppliedPrefsState = z.object({
  version: z.literal(1),
  applied: z.record(z.string(), z.object({
    model: z.string().min(1).max(200).optional(),
    effort: z.string().min(1).max(100).optional(),
  })),
})
/** One browse level never materializes more directories than the protocol's `WorkspaceBrowseResultSchema` allows. */
const WORKSPACE_BROWSE_LIMIT = 2_000
/** Breadcrumb chain bound of the same schema. */
const WORKSPACE_CRUMBS_LIMIT = 100

/** After this long failing to flush while online, `node.sessions.status` stops reporting `flushing` and falls back to authoritative digest/transcript state. */
const OUTBOX_FLUSH_STALL_FALLBACK_MS = 120_000
/** Grace window before reporting an open foreground turn as `runtime_idle_without_turn_end` when events just arrived. */
const IDLE_TURN_GRACE_MS = 15_000
/** Synthetic sessionId used by Hub device-level terminals (`/api/v1/devices/:id/terminals`, e.g. in-platform CLI login). */
const DEVICE_TERMINAL_SESSION_ID = '__device__'
const DEFAULT_AUTH_RECHECK_INTERVAL_MS = 12_000
/** Default bounded exponential backoff for unconfirmed external sync pushes (`core.sessions.sync` awaiting EOF `import_history`). */
const DEFAULT_EXTERNAL_SYNC_RETRY_BASE_MS = 30_000
const DEFAULT_EXTERNAL_SYNC_RETRY_MAX_MS = 15 * 60_000

const RUNTIME_AUTH_ERROR_RE = /authentication\s+required|please\s+sign\s+in|not\s+logged\s+in|unauthenticated|login\s+required|needs_login|launch\s+the\s+cli\s+without\s+arguments\s+to\s+sign\s+in|api[_\s-]?key[_\s-]?(?:not[_\s-]?valid|invalid)|invalid[_\s-]?api[_\s-]?key|token[_\s-]?(?:expired|revoked)/i

function isRuntimeAuthFailure(err: unknown): boolean {
  if (!err) return false
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  if (!msg) return false
  if (RUNTIME_AUTH_ERROR_RE.test(msg)) return true
  const code = (err as { code?: unknown } | undefined)?.code
  if (code === 'E_AUTH' || code === 'E_UNAUTHORIZED') return true
  return classifyFailure(msg) === 'auth'
}

function defaultLoginHintForAgent(a: AgentEntry): string | undefined {
  // Prefer dynamic adapter metadata (updated by versionRules after detect/initialize) over static AgentEntry.loginHint.
  const fromMeta = a.adapter.metadata?.()?.loginHint?.trim()
  if (fromMeta) return fromMeta.slice(0, 300)
  if (a.loginHint?.trim()) return a.loginHint.trim().slice(0, 300)
  const runtime = a.adapter.kind.startsWith('acp:') ? a.adapter.kind.slice(4) : a.adapter.kind
  if (a.id === 'claude' || runtime === 'claude') return 'Run `claude login` in terminal'
  if (a.id === 'codex' || runtime === 'codex') return 'Run `codex login` in terminal'
  const spec = getAcpAgentSpec(a.id) ?? getAcpAgentSpec(runtime)
  return spec?.loginHint?.slice(0, 300)
}

function agentDeclMetadataFields(a: AgentEntry): Pick<AgentDecl, 'loginHint' | 'loginCommand' | 'resumeCommand' | 'defaultModes'> {
  const meta = a.adapter.metadata?.()
  const loginHint = defaultLoginHintForAgent(a)
  const loginCommand = meta?.loginCommand?.trim() ? meta.loginCommand.trim().slice(0, 500) : undefined
  const resumeCommand = meta?.resumeCommand?.trim() ? meta.resumeCommand.trim().slice(0, 500) : undefined
  const defaultModes = meta?.defaultModes && meta.defaultModes.length > 0
    ? meta.defaultModes.slice(0, 32).map((m) => ({ id: m.id, label: m.label, ...(m.description ? { description: m.description } : {}) }))
    : undefined
  return {
    ...(loginHint ? { loginHint } : {}),
    ...(loginCommand ? { loginCommand } : {}),
    ...(resumeCommand ? { resumeCommand } : {}),
    ...(defaultModes ? { defaultModes } : {}),
  }
}

/** Filter local store fs.watch filenames: ignore SQLite WAL `-shm` index & `.lock` files touched by read-only scans. */
export function isRelevantLocalStoreWatchFile(filename: string | null | undefined): boolean {
  const name = typeof filename === 'string' ? filename : ''
  if (!name) return true
  if (name.endsWith('-shm') || name.endsWith('.lock')) return false
  return name.includes('conversation_summaries.db') || name.includes('state_') || name.endsWith('.jsonl')
}

const DEFAULT_EVENT_COALESCE_MS = (() => {
  const raw = process.env.AA_EVENT_COALESCE_MS
  if (raw !== undefined && raw !== '') {
    const n = Number.parseInt(raw, 10)
    return Number.isFinite(n) && n >= 0 ? Math.min(n, 500) : 50
  }
  return 50
})()
const MAX_COALESCED_DELTA_CHARS = 8_192

function isMergeableStreamDelta(d: SessionEventDraft): boolean {
  if (d.kind === 'text_delta' || d.kind === 'tool_call_input_delta') return true
  if (d.kind === 'reasoning') {
    const c = (d as { content?: { kind?: string; text?: unknown } }).content
    return c?.kind === 'text' && typeof c.text === 'string'
  }
  if (d.kind === 'tool_call_progress') {
    const x = d as { outputDelta?: unknown; output?: unknown }
    return typeof x.outputDelta === 'string' && x.output === undefined
  }
  return false
}

function tryMergeStreamDelta(prev: SessionEventDraft, next: SessionEventDraft): SessionEventDraft | null {
  if (prev.sessionId !== next.sessionId || prev.kind !== next.kind) return null
  if (prev.agentPath.length !== next.agentPath.length) return null
  for (let i = 0; i < prev.agentPath.length; i += 1) {
    if (prev.agentPath[i] !== next.agentPath[i]) return null
  }
  if (prev.kind === 'text_delta' && next.kind === 'text_delta') {
    if (prev.messageId !== next.messageId || prev.phase !== next.phase) return null
    if (prev.text.length + next.text.length > MAX_COALESCED_DELTA_CHARS) return null
    return { ...prev, text: prev.text + next.text, receivedAt: next.receivedAt }
  }
  if (prev.kind === 'reasoning' && next.kind === 'reasoning') {
    if (prev.messageId !== next.messageId) return null
    if (prev.content.kind !== 'text' || next.content.kind !== 'text') return null
    if (prev.content.text.length + next.content.text.length > MAX_COALESCED_DELTA_CHARS) return null
    return { ...prev, content: { ...prev.content, text: prev.content.text + next.content.text }, receivedAt: next.receivedAt }
  }
  if (prev.kind === 'tool_call_input_delta' && next.kind === 'tool_call_input_delta') {
    if (prev.callId !== next.callId) return null
    if (prev.delta.length + next.delta.length > MAX_COALESCED_DELTA_CHARS) return null
    return { ...prev, delta: prev.delta + next.delta, receivedAt: next.receivedAt }
  }
  if (prev.kind === 'tool_call_progress' && next.kind === 'tool_call_progress') {
    if (prev.callId !== next.callId || prev.output !== undefined || next.output !== undefined) return null
    if (typeof prev.outputDelta !== 'string' || typeof next.outputDelta !== 'string') return null
    if (prev.outputDelta.length + next.outputDelta.length > MAX_COALESCED_DELTA_CHARS) return null
    return { ...prev, outputDelta: prev.outputDelta + next.outputDelta, receivedAt: next.receivedAt }
  }
  return null
}

function deltaPayloadChars(d: SessionEventDraft): number {
  if (d.kind === 'text_delta') return d.text.length
  if (d.kind === 'reasoning' && d.content.kind === 'text') return d.content.text.length
  if (d.kind === 'tool_call_input_delta') return d.delta.length
  if (d.kind === 'tool_call_progress' && typeof d.outputDelta === 'string') return d.outputDelta.length
  return 0
}

export class DeviceNode {
  readonly link: HubLink
  readonly leases: LeaseStore
  readonly lineage: LineageTable
  readonly discoveryBaseline: DiscoveryBaselineStore
  readonly digest: DigestLedger
  readonly gitVerbs: GitVerbExecutor
  private readonly o: DeviceNodeOptions
  private readonly recs = new Map<string, Rec>()
  private readonly deltaCoalescer = new Map<string, { draft?: SessionEventDraft; timer?: NodeJS.Timeout }>()
  /** Last discovered metadata keyed by `dev:<agentId>:<engineRef>` so first-touch auto-adoption keeps cwd/title/model. */
  private readonly discoveredMetaCache = new Map<string, SessionMeta>()
  private revision = 1
  private leaseTimer: NodeJS.Timeout | undefined
  private scanTimer: NodeJS.Timeout | undefined
  private activeScanTimer: NodeJS.Timeout | undefined
  private authRecheckTimer: NodeJS.Timeout | undefined
  private readonly recheckInFlight = new Map<string, Promise<{ agents: AgentDecl[]; changed: boolean }>>()
  private readonly recheckedExitedTerminals = new Set<string>()
  private fsWatchDebounceTimer: NodeJS.Timeout | undefined
  private readonly storeWatchers = new Map<string, FSWatcher>()
  private readonly activeFileWatchers = new Map<string, FSWatcher>()
  private syncDiscoveredRunning = false
  private syncDiscoveredPending = false
  /** External sessions currently observed as running/waiting in their native app, for fast incremental tailing & clean idle transition. */
  private readonly activeExternalSessions = new Map<string, {
    meta: SessionMeta
    state: 'running' | 'waiting_user'
    lastAt: number
    file?: string | undefined
    fileSize?: number | undefined
    fileMtimeMs?: number | undefined
  }>()
  /**
   * Unconfirmed `core.sessions.sync` pushes awaiting a matching EOF `node.session.import_history` confirmation.
   * Tracked separately from the confirmed `discoveryBaseline.synced` watermark so failed/truncated imports
   * retry with bounded exponential backoff instead of permanently stalling.
   */
  private readonly pendingExternalSyncs = new Map<string, {
    pushedLastAt: number
    pushedAt: number
    attempts: number
    nextRetryAt: number
  }>()
  private offlineSince: number | undefined
  private readonly localId: string
  /** Random per PROCESS: the hub uses it to tell a restarted device runtime from a network blip. */
  readonly bootId: string = randomUUID()
  private readonly tools: Map<string, DeviceTool>
  readonly terminals: TerminalController
  readonly ownership: ProviderOwnershipJournal
  readonly localSources: LocalSourceManager
  private docsPluginEnabled = true
  readonly sharedSkillsDir: string
  readonly attachments: AttachmentCache
  private readonly sessionsFile: string
  private readonly workspaceFile: string
  private workspace: z.infer<typeof WorkspaceState>
  /** `node.agent.catalog` results, cached 60 s (a CLI catalogue probe can start a process). */
  private readonly catalogCache = new Map<string, { at: number; catalog: AgentCatalog }>()
  /** Last non-empty catalogue per agent (cleared on sign-out / cache clear) so a transient refresh timeout never wipes models to `[]`. */
  private readonly lastGoodCatalog = new Map<string, AgentCatalog>()
  /** In-flight `agentCatalog` probes keyed by agentId so background enrichment and on-demand RPCs share one probe. */
  private readonly catalogInFlight = new Map<string, Promise<AgentCatalog>>()
  /** Per-agent monotonic generation counter so a slow catalog probe never overwrites a newer `bypassCache` result. */
  private readonly catalogGen = new Map<string, number>()
  /** Dirty flag set when `agentDecls` changes while `link.state() !== 'online'`, flushed on `online`. */
  private nodeUpdatePending = false
  /** Monotonic lifecycle epoch incremented in `start()` and `stop()` to cancel stale background coroutines. */
  private startEpoch = 0
  /** `node.agent.commands` results, cached 60 s and bounded to 500 entries. */
  private readonly commandsCache = new Map<string, { at: number; value: ResultOf<'node.agent.commands'> }>()
  /** Tracks whether an adapter emitted `mode_changed` during an in-flight `configure` or `executeCommand`. */
  private readonly activeModeWatchers = new Map<string, { sawModeChanged: boolean; planMode?: boolean; modeId?: string; permissionMode?: 'read' | 'write' | 'full' }>()
  /** Tracks early `commands_updated` / `mode_changed` events delivered synchronously on `s.onEvent(...)` attach. */
  private readonly openEventTrackers = new Map<string, { sawCommandsUpdated: boolean; sawCommandsUpdatedWithModes: boolean; sawModeChanged: boolean; preserveDurableModeOnLeaseConflict?: boolean }>()
  /** Coalesces concurrent `ensureOpen` calls per session so eager resume never races another open. */
  private readonly openingSessions = new Map<string, Promise<AdapterSession>>()
  /** Serializes concurrent `node.session.open` RPCs for the same session id to prevent duplicate Rec/AdapterSession leaks. */
  private readonly sessionOpenQueues = new Map<string, Promise<unknown>>()
  /** Session ids currently archiving or archived (prevents an in-flight `doEnsureOpen` from resurrecting a session). */
  private readonly archivingSessions = new Set<string>()
  private stopped = false
  private staleLeasesExpired = false
  /** Last model/effort an adapter actually applied per agent (persisted in agent-prefs.json so catalog survives restarts). */
  private readonly applied = new Map<string, { model?: string; effort?: string }>()
  private readonly appliedPrefsFile: string
  private lastPresenceActive: boolean | undefined
  private lastHelloPresenceActive: boolean | undefined
  private hadInitialOnline = false
  private lastActivityAt: number | undefined
  private _latestMcpSync: NodeMcpSyncParams | null = null
  private _lastMcpRevision: string | null = null
  private readonly _seenMcpRevisions = new Set<string>()
  private _mcpSyncQueue: Promise<void> = Promise.resolve()
  private terminalCloseTimer: NodeJS.Timeout | undefined
  /** Per-session root `turn_ended` watermark observed across `importSessionHistory` pages so resumed imports never reset turn ordinals to 0. */
  private readonly importedTurnWatermarks = new Map<string, { lastSeq: number; count: number }>()
  /** Sessions whose metadata (title, engineRef, mode/commands) changed while offline and must be resynced on reconnect. */
  private readonly dirtyMetaSessions = new Set<string>()
  /** Unsubscribe callbacks for adapter capability/version change notifications, keyed by agent id. */
  private readonly agentCapUnsubs = new Map<string, { adapter: AgentAdapter; off: () => void }>()
  /** Dynamic CLI/ACP agent ids managed via `cliAgentHost` (`node.agent.set_enabled` + `cli-agents.json`). */
  private readonly dynamicCliIds = new Set<string>()
  private cliScanCache: { at: number; agents: ScannedDeviceAgent[] } | undefined
  private cliHostQueue: Promise<unknown> = Promise.resolve()

  constructor(o: DeviceNodeOptions) {
    this.o = o
    const effectiveTermHome = o.cliAgentHost?.enabled ? (o.cliAgentHost.cliHomeDir?.trim() || o.homeDir) : o.homeDir
    const termEnv = o.cliAgentHost?.enabled
      ? this.buildCliTerminalEnv(effectiveTermHome)
      : undefined
    this.terminals = o.remoteTerminals ?? new TerminalRegistry({ homeDir: effectiveTermHome, ...(termEnv ? { env: termEnv } : {}) })
    this.ownership = new ProviderOwnershipJournal(o.stateDir, this.bootId)
    this.sessionsFile = join(o.stateDir, 'sessions.json')
    this.workspaceFile = join(o.stateDir, 'workspaces.json')
    this.appliedPrefsFile = join(o.stateDir, 'agent-prefs.json')
    const workspaces = WorkspaceState.safeParse(readJsonFile(this.workspaceFile))
    this.workspace = workspaces.success ? workspaces.data : { permissionMode: o.defaultPermission ?? 'full', recentProjects: [] }
    const savedApplied = AppliedPrefsState.safeParse(readJsonFile(this.appliedPrefsFile))
    if (savedApplied.success) {
      for (const [aid, entry] of Object.entries(savedApplied.data.applied)) {
        if (entry.model || entry.effort) {
          this.applied.set(aid, { ...(entry.model ? { model: entry.model } : {}), ...(entry.effort ? { effort: entry.effort } : {}) })
        }
      }
    }
    const devFile = join(o.stateDir, 'device.json')
    const saved = readJsonFile(devFile) as { id?: string } | undefined
    this.localId = o.device.id ?? saved?.id ?? `dev_${randomUUID()}`
    if (saved?.id !== this.localId) writeFileAtomic(devFile, JSON.stringify({ id: this.localId }))
    this.tools = new Map((o.tools ?? []).map((t) => [t.decl.name, t]))
    this.gitVerbs = o.gitVerbs ?? new GitVerbExecutor({
      homeDir: o.homeDir,
      locations: o.locations,
      ...o.gitVerbOptions,
    })
    this.leases = new LeaseStore(this.localId, join(o.stateDir, 'leases.json'))
    this.lineage = new LineageTable(join(o.stateDir, 'lineage.json'))
    this.discoveryBaseline = new DiscoveryBaselineStore(join(o.stateDir, 'discovery-baseline.json'))
    this.digest = new DigestLedger({ file: join(o.stateDir, 'digest.jsonl') })
    this.attachments = new AttachmentCache({
      rootDir: (o.remoteAttachments || o.remoteFs) ? join(o.stateDir, 'attachments') : join(o.locations.home.path, 'attachments'),
      hubUrl: o.hubUrl,
      getToken: () => o.store.load()?.deviceToken,
      ...(o.remoteAttachments ? { remoteStager: o.remoteAttachments } : {}),
    })
    this.link = new HubLink({
      url: o.hubUrl, store: o.store, device: this.deviceInfo(), hello: () => { this.nodeUpdatePending = false; return this.buildHello() },
      outbox: new Outbox({ file: join(o.stateDir, 'outbox.jsonl') }), log: o.log, backoff: o.backoff, random: o.random,
      onState: (s) => { this.onLinkState(s) },
      onRevoked: () => { this.o.onRevoked?.() },
      // A node's own revision restarts at 1 per process; adopt the hub's watermark so a later hello update (a new Bot,
      // a capability change) is not silently dropped as stale by the hub's monotonic `node_rev` gate.
      onHello: (res) => { if (typeof res.nodeRevision === 'number' && res.nodeRevision >= this.revision) this.revision = res.nodeRevision + 1 },
      onCursors: (cursors) => {
        for (const c of cursors) {
          if (typeof c.turnCount === 'number' && c.turnCount > 0) {
            this.digest.seedTurnCount(c.sessionId, c.turnCount)
          }
        }
      },
      onOutboxDrained: (sessionIds) => {
        this.link.notify('core.outbox.drained', { sessionIds: sessionIds.slice(0, 500), at: Date.now() })
      },
    })
    this.sharedSkillsDir = resolveSharedSkillsDir(o.locations, process.env)
    if (!o.remoteFs) {
      this.ensureDefaultWorkspaceDir()
      ensureSharedSkillsDir({ skillsDir: this.sharedSkillsDir })
    }
    this.localSources = new LocalSourceManager({
      push: (params) => this.link.request('core.source.push', params),
      isOnline: () => this.link.state() === 'online',
      log: o.log,
    })
    this.registerHandlers()
    this.restoreDynamicCliAgents()
    this.syncAgentCapabilityListeners()
    this.restoreSessions()
  }

  private cliHomeDir(): string {
    return this.o.cliAgentHost?.cliHomeDir?.trim() || this.o.homeDir
  }

  private cliAgentsPersistPath(): string {
    return this.o.cliAgentHost?.persistPath?.trim() || join(this.o.stateDir, 'cli-agents.json')
  }

  private buildCliTerminalEnv(cliHome: string): NodeJS.ProcessEnv {
    const extraDirs = buildHostCliSearchDirs({
      homeDir: cliHome,
      extraSearchDirs: this.o.cliAgentHost?.extraSearchDirs,
    })
    const basePath = this.o.cliAgentHost?.cliEnv?.['PATH'] ?? process.env['PATH'] ?? ''
    const mergedPath = [...new Set([...extraDirs, ...basePath.split(process.platform === 'win32' ? ';' : ':').filter(Boolean)])]
      .join(process.platform === 'win32' ? ';' : ':')
    return {
      ...process.env,
      ...(this.o.cliAgentHost?.cliEnv ?? {}),
      HOME: cliHome,
      ...(mergedPath ? { PATH: mergedPath } : {}),
    }
  }

  private buildCliAgentOpts(): BuildDynamicCliAgentOptions {
    const persisted = readPersistedCliAgents(this.cliAgentsPersistPath())
    return {
      homeDir: this.cliHomeDir(),
      aaHomeDir: this.o.locations.home.path,
      defaultCwd: this.o.locations.workspace.path,
      extraSearchDirs: this.o.cliAgentHost?.extraSearchDirs,
      cliEnv: this.o.cliAgentHost?.cliEnv,
      ownership: this.ownership,
      customSpecs: persisted.customAcpAgents,
    }
  }

  /** Restore persisted CLI/ACP agents on boot BEFORE `restoreSessions()` so existing sessions resume seamlessly. */
  private restoreDynamicCliAgents(): void {
    const cfg = this.o.cliAgentHost
    if (!cfg?.enabled) return
    const persisted = readPersistedCliAgents(this.cliAgentsPersistPath())
    if (persisted.enabledIds.length === 0) return
    const buildOpts = this.buildCliAgentOpts()
    const builder = cfg.buildAgentImpl ?? buildDynamicCliAgent
    for (const id of persisted.enabledIds) {
      if (isReservedBuiltinAgentId(id)) continue
      if (this.o.agents.some((a) => a.id === id)) continue
      try {
        const entry = builder(id, buildOpts)
        this.o.agents.push(entry)
        this.dynamicCliIds.add(id)
      } catch (err) {
        this.o.log?.('warn', 'could not restore persisted CLI agent on startup', {
          agentId: id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  private currentEnabledCliIds(): string[] {
    const ids: string[] = []
    for (const a of this.o.agents) {
      if (a.kind === 'super' || a.kind === 'server-bot' || isReservedBuiltinAgentId(a.id)) continue
      ids.push(a.id)
    }
    return ids
  }

  /** Scan installed CLI/ACP agents on this host (`node.agent.scan`). */
  async scanCliAgents(p: ParamsOf<'node.agent.scan'> = {}): Promise<ResultOf<'node.agent.scan'>> {
    const cfg = this.o.cliAgentHost
    if (!cfg?.enabled) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', 'this device does not support remote CLI agent scanning')
    }
    const now = Date.now()
    const force = p.force === true
    const includeMissing = p.includeMissing !== false
    const enabledIds = this.currentEnabledCliIds()
    const enabledSet = new Set(enabledIds)

    let rawAgents: ScannedDeviceAgent[]
    if (!force && this.cliScanCache && now - this.cliScanCache.at < 30_000) {
      rawAgents = this.cliScanCache.agents
    } else {
      if (force) {
        clearCliVersionCaches()
        clearAgentProfilesCache()
        this.o.remoteTransport?.invalidateWhichCache?.()
      }
      const persisted = readPersistedCliAgents(this.cliAgentsPersistPath())
      const scanOpts: HostCliScanOptions = {
        homeDir: this.cliHomeDir(),
        aaHomeDir: this.o.locations.home.path,
        extraSearchDirs: cfg.extraSearchDirs,
        env: cfg.cliEnv,
        selectedIds: enabledIds,
        customSpecs: persisted.customAcpAgents,
        includeMissing: true,
        force,
      }
      rawAgents = await (cfg.scanImpl ?? scanHostCliAgents)(scanOpts)
      this.cliScanCache = { at: Date.now(), agents: rawAgents }
    }

    const view = rawAgents
      .map((a) => clampScannedDeviceAgent({ ...a, selected: enabledSet.has(a.id) }))
      .filter((a) => includeMissing || a.installed)
      .slice(0, 120)

    return {
      agents: view,
      enabledIds: enabledIds.slice(0, 100),
      cliHomeDir: this.cliHomeDir(),
      scannedAt: this.cliScanCache?.at ?? now,
    }
  }

  /**
   * Hot-enable or disable installed CLI/ACP agents on this host (`node.agent.set_enabled`)
   * without stopping the DeviceNode or interrupting Chief / server-bot sessions.
   */
  setEnabledCliAgents(p: ParamsOf<'node.agent.set_enabled'>): Promise<ResultOf<'node.agent.set_enabled'>> {
    const run = this.cliHostQueue.then(() => this.runSetEnabledCliAgents(p), () => this.runSetEnabledCliAgents(p))
    this.cliHostQueue = run.then(() => undefined, () => undefined)
    return run
  }

  private async runSetEnabledCliAgents(p: ParamsOf<'node.agent.set_enabled'>): Promise<ResultOf<'node.agent.set_enabled'>> {
    const cfg = this.o.cliAgentHost
    if (!cfg?.enabled) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', 'this device does not support remote CLI agent management')
    }

    const currentDynamic = new Set(this.dynamicCliIds)
    const staticProtectedIds = new Set(
      this.o.agents
        .filter((a) => !currentDynamic.has(a.id))
        .map((a) => a.id),
    )

    let targetDynamic: Set<string>
    if (Array.isArray(p.ids)) {
      const cleaned = p.ids.map((id) => id.trim()).filter(Boolean)
      for (const id of cleaned) {
        if (isReservedBuiltinAgentId(id)) {
          throw new ProtocolError('E_VALIDATION', `built-in agent "${id}" cannot be modified via CLI agent scan`)
        }
      }
      targetDynamic = new Set(cleaned.filter((id) => !staticProtectedIds.has(id)))
    } else {
      targetDynamic = new Set(currentDynamic)
      for (const rawId of p.add ?? []) {
        const id = rawId.trim()
        if (!id || isReservedBuiltinAgentId(id)) {
          throw new ProtocolError('E_VALIDATION', `built-in or empty agent id "${rawId}" cannot be added`)
        }
        if (!staticProtectedIds.has(id)) targetDynamic.add(id)
      }
      for (const rawId of p.remove ?? []) {
        const id = rawId.trim()
        if (!id || isReservedBuiltinAgentId(id)) {
          throw new ProtocolError('E_VALIDATION', `built-in agent "${rawId}" cannot be removed`)
        }
        if (staticProtectedIds.has(id)) {
          throw new ProtocolError('E_VALIDATION', `agent "${id}" is statically hosted and cannot be removed remotely`)
        }
        targetDynamic.delete(id)
      }
    }

    const addedIds = [...targetDynamic].filter((id) => !currentDynamic.has(id))
    const removedIds = [...currentDynamic].filter((id) => !targetDynamic.has(id))

    const persisted = readPersistedCliAgents(this.cliAgentsPersistPath())
    const buildOpts = this.buildCliAgentOpts()
    const builder = cfg.buildAgentImpl ?? buildDynamicCliAgent

    if (addedIds.length > 0) {
      // Force-scan before attaching so we never register an uninstalled or unknown ghost agent.
      const scanned = await this.scanCliAgents({ force: true, includeMissing: true })
      const byId = new Map(scanned.agents.map((a) => [a.id, a]))
      for (const id of addedIds) {
        const entry = byId.get(id)
        if (!entry) {
          throw new ProtocolError('E_VALIDATION', `Unknown CLI/ACP agent id "${id}"`, { agentId: id } as never)
        }
        if (!entry.installed) {
          throw new ProtocolError(
            'E_AGENT_UNAVAILABLE',
            `Agent "${entry.name}" (${id}) is not installed on this device${entry.installHint ? ` — ${entry.installHint}` : ''}`,
            { agentId: id, installed: false } as never,
          )
        }
      }
    }

    // 1. Hot-detach removed dynamic CLI agents without disturbing Chief / server-bots / other CLIs.
    //    First close/abort any open sessions for the removed agent and release their write-leases so no
    //    detached session or orphaned write-lease remains in `this.recs` / `this.leases`.
    let detachedSessions = false
    for (const id of removedIds) {
      for (const r of [...this.recs.values()]) {
        if (r.agent.id !== id) continue
        detachedSessions = true
        // Close the live session BEFORE detaching `r.off` so `app_request_cancelled` and
        // `turn_ended{aborted}` reach the Hub cleanly without leaving dangling turns/cards.
        if (r.session) {
          const s = r.session
          r.session = undefined
          await s.close().catch(() => undefined)
        }
        try { r.off?.() } catch { /* ignore */ }
        r.off = undefined
        r.gate.settleAborted(true)
        this.leases.releaseBySession(r.meta.id)
        r.meta.writes = false
        r.pendingDeferredWriteLease = false
        if (r.meta.state !== 'archived') {
          this.setState(r, 'idle', undefined)
        }
      }
      const idx = this.o.agents.findIndex((a) => a.id === id)
      if (idx >= 0) {
        const [removed] = this.o.agents.splice(idx, 1)
        this.dynamicCliIds.delete(id)
        this.clearAgentCaches(id)
        this.agentProbeDiags.delete(id)
        this.agentDetectDiags.delete(id)
        if (removed) {
          await removed.adapter.dispose().catch(() => undefined)
        }
      } else {
        this.dynamicCliIds.delete(id)
      }
    }
    if (detachedSessions) this.persist()

    // 2. Hot-attach newly enabled CLI agents.
    const newlyCreated: AgentEntry[] = []
    try {
      for (const id of addedIds) {
        const entry = builder(id, buildOpts)
        this.o.agents.push(entry)
        this.dynamicCliIds.add(id)
        newlyCreated.push(entry)
      }
    } catch (err) {
      // Roll back partially added adapters on error.
      for (const entry of newlyCreated) {
        const idx = this.o.agents.findIndex((a) => a.id === entry.id)
        if (idx >= 0) this.o.agents.splice(idx, 1)
        this.dynamicCliIds.delete(entry.id)
        await entry.adapter.dispose().catch(() => undefined)
      }
      throw new ProtocolError('E_AGENT_UNAVAILABLE', err instanceof Error ? err.message : 'failed to initialize CLI adapter')
    }

    // 3. Persist atomically BEFORE broadcasting so restarts always reflect the exact enabled set.
    writePersistedCliAgents(this.cliAgentsPersistPath(), {
      enabledIds: [...this.dynamicCliIds],
      customAcpAgents: persisted.customAcpAgents,
    })
    this.cliScanCache = undefined
    this.syncAgentCapabilityListeners()

    if (addedIds.length > 0 || removedIds.length > 0) {
      await this.refreshAgents({
        incremental: true,
        ...(addedIds.length > 0 ? { onlyIds: new Set(addedIds) } : {}),
        fast: false,
      })
      this.syncAuthRecheckTimer()
      this.revision++
      await this.pushNodeUpdate()
    }

    const freshScan = await this.scanCliAgents({ force: false, includeMissing: true })
    return {
      enabledIds: freshScan.enabledIds,
      addedIds,
      removedIds,
      agents: freshScan.agents,
      declaredAgents: this.agentDecls,
    }
  }

  private syncAgentCapabilityListeners(): void {
    const activeIds = new Set(this.o.agents.map((a) => a.id))
    for (const [id, entry] of [...this.agentCapUnsubs]) {
      if (!activeIds.has(id)) {
        try { entry.off() } catch { /* ignore */ }
        this.agentCapUnsubs.delete(id)
      }
    }
    for (const a of this.o.agents) {
      const existing = this.agentCapUnsubs.get(a.id)
      if (existing?.adapter === a.adapter) continue
      if (existing) {
        try { existing.off() } catch { /* ignore */ }
        this.agentCapUnsubs.delete(a.id)
      }
      if (typeof a.adapter.onCapabilitiesChanged === 'function') {
        const off = a.adapter.onCapabilitiesChanged(() => {
          this.syncAgentCapabilities(a.id)
        })
        this.agentCapUnsubs.set(a.id, { adapter: a.adapter, off })
      }
    }
  }

  private clearAgentCapabilityListeners(): void {
    for (const entry of this.agentCapUnsubs.values()) {
      try { entry.off() } catch { /* ignore */ }
    }
    this.agentCapUnsubs.clear()
  }

  private deviceInfo(): DeviceInfo { return { ...this.o.device, id: this.o.store.load()?.deviceId ?? this.localId } as DeviceInfo }

  private readonly agentProbeDiags = new Map<string, CliDiagnosticsCollector>()
  private readonly agentDetectDiags = new Map<string, readonly CliDiagnostic[]>()

  private setAgentDetectDiagnostics(agentId: string, diags?: readonly CliDiagnostic[]): void {
    if (diags && diags.length > 0) this.agentDetectDiags.set(agentId, [...diags])
    else this.agentDetectDiags.delete(agentId)
  }

  private recordAgentProbeError(agentId: string, code: string, stage: string, err: unknown): void {
    const rawMsg = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? 'unknown error')
    const clean = redactDiagnosticText(rawMsg, 300)
    let collector = this.agentProbeDiags.get(agentId)
    if (!collector) {
      collector = new CliDiagnosticsCollector()
      this.agentProbeDiags.set(agentId, collector)
    }
    collector.record(code, 'warn', `${stage} failed: ${clean || 'unknown error'}`.slice(0, 300), { stage })
    this.o.log?.('warn', `agent ${stage} failed`, { agentId, code, error: clean.slice(0, 200) })
  }

  private clearAgentProbeError(agentId: string, code: string): void {
    this.agentProbeDiags.get(agentId)?.delete(code)
  }

  private collectAgentDiagnostics(
    a: AgentEntry,
    detectDiags?: readonly CliDiagnostic[],
  ): CliDiagnostic[] | undefined {
    const combined: CliDiagnostic[] = [
      ...(detectDiags ?? this.agentDetectDiags.get(a.id) ?? []),
      ...(a.adapter.diagnostics?.() ?? []),
      ...(this.agentProbeDiags.get(a.id)?.snapshot() ?? []),
    ]
    return sanitizeCliDiagnostics(combined, 16)
  }

  // ── hello ───────────────────────────────────────────────────────────────────────────────────────────────────────
  private capabilitiesForAgent(a: AgentEntry): AgentDecl['capabilities'] {
    const raw = a.adapter.capabilities()
    return { ...raw, discover: raw.discover || this.o.discovery !== undefined || this.o.remoteDiscovery !== undefined }
  }

  private async declareAgent(a: AgentEntry, opts: { fast?: boolean } = {}): Promise<AgentDecl> {
    let d: DetectResult
    try {
      d = await a.adapter.detect()
      this.clearAgentProbeError(a.id, 'probe_detect_failed')
      this.setAgentDetectDiagnostics(a.id, d.diagnostics)
    } catch (err) {
      this.recordAgentProbeError(a.id, 'probe_detect_failed', 'detect', err)
      d = { found: false, signedIn: 'unknown', probeStatus: 'unprobed' }
    }
    let engineModel = a.model
    if (!opts.fast && d.found && d.signedIn !== 'no') {
      if (a.adapter.probeCapabilities) {
        try {
          await a.adapter.probeCapabilities()
          this.clearAgentProbeError(a.id, 'probe_capabilities_failed')
        } catch (err) {
          this.recordAgentProbeError(a.id, 'probe_capabilities_failed', 'probeCapabilities', err)
        }
      }
      // The agent's default model is a real device fact (the catalogue's default), not a configured placeholder.
      let cat: AgentCatalog | undefined
      try {
        cat = await this.agentCatalog(a.id)
      } catch (err) {
        this.recordAgentProbeError(a.id, 'probe_catalog_failed', 'catalog', err)
      }
      engineModel = cat?.model ?? cat?.models[0]?.id ?? a.model
    }
    const metaFields = agentDeclMetadataFields(a)
    const rawVer = d.found ? ((typeof d.version === 'string' ? d.version : undefined) ?? a.adapter.version?.()) : undefined
    const cleanVer = sanitizeEngineVersion(rawVer, 100)
    const compat = a.adapter.compatibility?.()
    const compatStatus = d.found ? (d.compatStatus ?? compat?.status) : undefined
    const minimumVersion = d.found ? (d.minimumVersion ?? compat?.minimumVersion) : undefined
    const compatWarning = d.found ? (d.compatWarning ?? compat?.warning) : undefined
    const upgradeHint = (d.upgradeHint ?? compat?.upgradeHint)?.trim().slice(0, 300) || undefined
    const probeStatus: CliProbeStatus | undefined = d.probeStatus ?? compat?.probeStatus ?? (d.found ? 'ok' : undefined)
    const diagnostics = this.collectAgentDiagnostics(a, d.diagnostics)
    return {
      id: a.id, kind: a.kind ?? 'cli', name: a.name ?? a.id,
      ...(a.role ? { role: a.role } : {}),
      engine: {
        runtime: a.adapter.kind,
        ...(engineModel ? { model: engineModel } : {}),
        ...(cleanVer ? { version: cleanVer } : {}),
        ...(compatStatus ? { compatStatus } : {}),
        ...(minimumVersion ? { minimumVersion: minimumVersion.slice(0, 100) } : {}),
        ...(compatWarning ? { compatWarning: compatWarning.slice(0, 500) } : {}),
        ...(upgradeHint ? { upgradeHint } : {}),
        ...(probeStatus ? { probeStatus } : {}),
        ...(diagnostics ? { diagnostics } : {}),
      },
      state: d.found ? (d.signedIn === 'no' ? 'needs_login' : 'ready') : 'unavailable',
      ...metaFields,
      capabilities: this.capabilitiesForAgent(a),
      defaultPermission: a.defaultPermission ?? this.workspace.permissionMode,
    }
  }

  async declareAgents(opts: { fast?: boolean } = {}): Promise<AgentDecl[]> {
    return Promise.all(this.o.agents.map((a) => this.declareAgent(a, opts)))
  }

  /**
   * Run slow per-agent capability + catalogue probes (`probeCapabilities`, `agentCatalog`) in the background
   * after `link.start()` so local and SSH-relayed devices come online immediately instead of blocking
   * `core.hello` on 10–25s CLI cold-starts. Discovered models/capabilities push via `core.node.update`.
   */
  private enrichAgentsInBackground(epoch: number): void {
    const readyIds = new Set(this.agentDecls.filter((d) => d.state === 'ready').map((d) => d.id))
    for (const a of this.o.agents) {
      if (!readyIds.has(a.id)) continue
      void (async () => {
        if (this.stopped || this.startEpoch !== epoch) return
        if (a.adapter.probeCapabilities) {
          try {
            await a.adapter.probeCapabilities()
            this.clearAgentProbeError(a.id, 'probe_capabilities_failed')
          } catch (err) {
            this.recordAgentProbeError(a.id, 'probe_capabilities_failed', 'probeCapabilities', err)
          }
        }
        if (this.stopped || this.startEpoch !== epoch) return
        this.syncAgentCapabilities(a.id)
        try {
          await this.agentCatalog(a.id, { background: true })
        } catch (err) {
          this.recordAgentProbeError(a.id, 'probe_catalog_failed', 'catalog', err)
          this.syncAgentCapabilities(a.id)
        }
      })()
    }
  }

  /**
   * The per-agent catalogue behind `node.agent.catalog`, cached 60 s. Adapters without `catalog()` fall back to
   * `listModels()` marked `source:'static'`; a failure yields an EMPTY catalogue (the UI degrades, it never invents
   * options). The current model/effort is the last value an adapter actually applied (a runtime fact), else the
   * catalogue's own default.
   */
  async agentCatalog(agentId: string, opts: { bypassCache?: boolean; timeoutMs?: number; background?: boolean } = {}): Promise<AgentCatalog> {
    const cached = this.catalogCache.get(agentId)
    const ttlMs = cached !== undefined && cached.catalog.models.length === 0 ? 5_000 : 60_000
    if (!opts.bypassCache && cached !== undefined && Date.now() - cached.at < ttlMs) return cached.catalog
    if (!opts.bypassCache) {
      const inflight = this.catalogInFlight.get(agentId)
      if (inflight !== undefined) return inflight
    }
    const a = this.agent(agentId)
    const gen = (this.catalogGen.get(agentId) ?? 0) + 1
    this.catalogGen.set(agentId, gen)
    const epoch = this.startEpoch
    const staleGood = !opts.bypassCache
      ? (cached !== undefined && cached.catalog.models.length > 0 ? cached.catalog : this.lastGoodCatalog.get(agentId))
      : undefined
    const timeoutMs = opts.timeoutMs ?? 25_000
    const run = (async (): Promise<AgentCatalog> => {
      // A catalogue probe may start a CLI; never let it delay hello or a request indefinitely (the UI degrades instead).
      let timer: NodeJS.Timeout | undefined
      let timedOut = false
      let failed = false
      const degraded: CatalogInfo = { models: [], canSwitch: false, source: 'static' }
      // Cold start may spawn the engine (codex app-server, agy acp disposable probe, or a gateway wrapper), so 25 s.
      const timeout = new Promise<CatalogInfo>((resolve) => {
        timer = setTimeout(() => { timedOut = true; resolve(degraded) }, timeoutMs)
        timer.unref()
      })
      let info: CatalogInfo
      try {
        const catalogOpts = opts.background || opts.bypassCache
          ? {
              ...(opts.background ? { background: true } : {}),
              ...(opts.bypassCache ? { bypassCache: true } : {}),
            }
          : undefined
        const probe = a.adapter.catalog !== undefined
          ? a.adapter.catalog(catalogOpts)
          : a.adapter.listModels().then((models): CatalogInfo => ({ models, canSwitch: true, source: 'static' }))
        info = await Promise.race([probe, timeout])
        if (timedOut) {
          this.recordAgentProbeError(agentId, 'probe_catalog_timeout', 'catalog', `timed out after ${timeoutMs}ms`)
        } else {
          this.clearAgentProbeError(agentId, 'probe_catalog_failed')
          this.clearAgentProbeError(agentId, 'probe_catalog_timeout')
        }
      } catch (err) {
        failed = true
        this.recordAgentProbeError(agentId, 'probe_catalog_failed', 'catalog', err)
        info = degraded
      } finally {
        clearTimeout(timer)
      }
      // Preserve the last known non-empty catalogue if a refresh probe transiently times out or throws.
      if (info.models.length === 0 && staleGood !== undefined && (timedOut || failed)) {
        const applied = this.applied.get(agentId)
        const preserved: AgentCatalog = {
          ...staleGood,
          ...(applied?.model ? { model: applied.model } : {}),
          ...(applied?.effort ? { effort: applied.effort } : {}),
        }
        if (this.catalogGen.get(agentId) === gen && !this.stopped && this.startEpoch === epoch) {
          // Hold a brief 10 s grace window before allowing the next background refresh attempt.
          this.catalogCache.set(agentId, { at: Date.now() - 50_000, catalog: preserved })
          this.syncAgentCapabilities(agentId)
        }
        return preserved
      }
      const applied = this.applied.get(agentId)
      const model = applied?.model ?? info.model
      const effort = applied?.effort ?? info.effort
      const catalog: AgentCatalog = {
        agentId,
        models: info.models.slice(0, 64).map((m) => {
          // Adapters may report effort levels as plain ids (CLI probes) or as `{id,name}` declarations (DSH/provider
          // catalogues): the protocol accepts both; normalise to the declaration shape here, keeping display names.
          const decls = (Array.isArray(m.efforts) ? m.efforts : []).slice(0, 24).map((e) => {
            const row = e as unknown as string | { id?: unknown; name?: unknown }
            if (typeof row === 'string') return { id: row }
            return { id: String(row.id ?? ''), ...(typeof row.name === 'string' && row.name ? { name: row.name } : {}) }
          }).filter((e) => e.id !== '')
          return {
            id: m.id, ...(m.name ? { name: m.name } : {}),
            ...(typeof m.contextWindow === 'number' && Number.isFinite(m.contextWindow) && m.contextWindow > 0 ? { contextWindow: Math.round(m.contextWindow) } : {}),
            ...(decls.length > 0 ? { efforts: decls } : {}),
            ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
          }
        }),
        ...(model ? { model } : {}), ...(effort ? { effort } : {}),
        canSwitch: info.canSwitch, source: info.source,
      }
      if (this.catalogGen.get(agentId) === gen && !this.stopped && this.startEpoch === epoch) {
        this.catalogCache.set(agentId, { at: Date.now(), catalog })
        // Self-heal agents that booted as `needs_login` once the user authenticates their CLI and a live catalog succeeds.
        if (catalog.models.length > 0) {
          this.lastGoodCatalog.set(agentId, catalog)
          if (!this.markAgentReady(agentId, catalog.model ?? catalog.models[0]?.id)) {
            this.syncAgentCapabilities(agentId, { model: catalog.model ?? catalog.models[0]?.id })
          }
        } else {
          this.syncAgentCapabilities(agentId)
        }
      }
      return catalog
    })().finally(() => {
      if (this.catalogInFlight.get(agentId) === run) this.catalogInFlight.delete(agentId)
    })
    this.catalogInFlight.set(agentId, run)
    return run
  }

  /**
   * Push the current `NodeHello` declaration to the Hub via `core.node.update`.
   * If the Hub's monotonic `node_rev` gate rejects our revision as stale (e.g. an older Hub that omitted
   * `nodeRevision` from `core.hello`, or a server-side revision bump), adopts the returned watermark and
   * retries once so late capability updates (such as ACP `fork: 'native'`) are never silently lost.
   */
  async pushNodeUpdate(opts: { bumpRevision?: boolean } = {}): Promise<boolean> {
    if (opts.bumpRevision) this.revision++
    if (this.link.state() !== 'online') {
      this.nodeUpdatePending = true
      return false
    }
    this.nodeUpdatePending = false
    const sendOnce = async (): Promise<{ sentRev: number; returnedRev: number | undefined }> => {
      const hello = this.buildHello()
      const res = (await this.link.request('core.node.update', { node: hello })) as { revision?: unknown } | undefined
      const returnedRev = typeof res?.revision === 'number' && Number.isFinite(res.revision) ? res.revision : undefined
      return { sentRev: hello.revision, returnedRev }
    }
    try {
      const first = await sendOnce()
      if (first.returnedRev !== undefined && first.returnedRev > first.sentRev) {
        if (first.returnedRev > this.revision || this.revision === first.sentRev) {
          this.revision = Math.max(this.revision, first.returnedRev) + 1
          const retry = await sendOnce()
          if (retry.returnedRev !== undefined && retry.returnedRev > retry.sentRev && retry.returnedRev > this.revision) {
            this.revision = retry.returnedRev + 1
            this.nodeUpdatePending = true
            return false
          }
        }
      }
      return true
    } catch {
      this.nodeUpdatePending = true
      return false
    }
  }

  /**
   * Push updated runtime capabilities/metadata (e.g. after a late ACP `initialize` discovers `fork: 'native'`
   * or a version rule updates modes/commands) to the Hub via `core.node.update`.
   */
  private syncAgentCapabilities(agentId: string, opts: { model?: string; version?: string } = {}): boolean {
    const a = this.o.agents.find((x) => x.id === agentId)
    const prev = this.agentDecls.find((d) => d.id === agentId)
    if (!a || !prev) return false
    const nextCaps = this.capabilitiesForAgent(a)
    const metaFields = agentDeclMetadataFields(a)
    const nextModel = opts.model ?? prev.engine.model
    const isUnavailable = prev.state === 'unavailable' && opts.version === undefined
    const compat = isUnavailable ? undefined : a.adapter.compatibility?.()
    const observedVersion = isUnavailable ? undefined : sanitizeEngineVersion(opts.version ?? a.adapter.version?.(), 100)
    const nextVersion = isUnavailable
      ? undefined
      : observedVersion !== undefined
        ? observedVersion
        : compat?.status === 'unknown'
          ? undefined
          : sanitizeEngineVersion(prev.engine.version, 100)
    const nextCompatStatus = isUnavailable ? undefined : (compat?.status ?? prev.engine.compatStatus)
    const nextMinVersion = isUnavailable
      ? undefined
      : compat !== undefined
        ? (compat.minimumVersion ? compat.minimumVersion.slice(0, 100) : undefined)
        : prev.engine.minimumVersion
    const nextCompatWarning = isUnavailable
      ? undefined
      : compat !== undefined
        ? (compat.warning ? compat.warning.slice(0, 500) : undefined)
        : prev.engine.compatWarning
    const nextUpgradeHint = isUnavailable
      ? prev.engine.upgradeHint
      : compat !== undefined
        ? (compat.upgradeHint ? compat.upgradeHint.slice(0, 300) : undefined)
        : prev.engine.upgradeHint
    const nextProbeStatus = compat?.probeStatus ?? prev.engine.probeStatus
    const nextDiagnostics = this.collectAgentDiagnostics(a)
    const changed =
      JSON.stringify(nextCaps) !== JSON.stringify(prev.capabilities)
      || nextModel !== prev.engine.model
      || nextVersion !== prev.engine.version
      || nextCompatStatus !== prev.engine.compatStatus
      || nextMinVersion !== prev.engine.minimumVersion
      || nextCompatWarning !== prev.engine.compatWarning
      || nextUpgradeHint !== prev.engine.upgradeHint
      || nextProbeStatus !== prev.engine.probeStatus
      || JSON.stringify(nextDiagnostics ?? null) !== JSON.stringify(prev.engine.diagnostics ?? null)
      || metaFields.loginHint !== prev.loginHint
      || metaFields.loginCommand !== prev.loginCommand
      || metaFields.resumeCommand !== prev.resumeCommand
      || JSON.stringify(metaFields.defaultModes ?? null) !== JSON.stringify(prev.defaultModes ?? null)
    if (!changed) return false
    this.agentDecls = this.agentDecls.map((d) => {
      if (d.id !== agentId) return d
      const nextEngine: AgentDecl['engine'] = {
        runtime: d.engine.runtime,
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextVersion ? { version: nextVersion } : {}),
        ...(nextCompatStatus ? { compatStatus: nextCompatStatus } : {}),
        ...(nextMinVersion ? { minimumVersion: nextMinVersion } : {}),
        ...(nextCompatWarning ? { compatWarning: nextCompatWarning } : {}),
        ...(nextUpgradeHint ? { upgradeHint: nextUpgradeHint } : {}),
        ...(nextProbeStatus ? { probeStatus: nextProbeStatus } : {}),
        ...(nextDiagnostics ? { diagnostics: nextDiagnostics } : {}),
      }
      const updated: AgentDecl = {
        ...d,
        engine: nextEngine,
        capabilities: nextCaps,
      }
      if (metaFields.loginHint) updated.loginHint = metaFields.loginHint
      else delete updated.loginHint
      if (metaFields.loginCommand) updated.loginCommand = metaFields.loginCommand
      else delete updated.loginCommand
      if (metaFields.resumeCommand) updated.resumeCommand = metaFields.resumeCommand
      else delete updated.resumeCommand
      if (metaFields.defaultModes) updated.defaultModes = metaFields.defaultModes
      else delete updated.defaultModes
      return updated
    })
    this.revision++
    void this.pushNodeUpdate()
    return true
  }

  /**
   * Promote an agent currently marked `needs_login` to `ready` once authentication is proven
   * (e.g. a live catalog probe or session open succeeds), and push `core.node.update` immediately.
   */
  private markAgentReady(agentId: string, model?: string): boolean {
    const prev = this.agentDecls.find((d) => d.id === agentId)
    if (!prev || prev.state !== 'needs_login') return false
    const a = this.o.agents.find((x) => x.id === agentId)
    const nextCaps = a ? this.capabilitiesForAgent(a) : prev.capabilities
    const metaFields = a ? agentDeclMetadataFields(a) : undefined
    const nextModel = model ?? prev.engine.model
    const compat = a?.adapter.compatibility?.()
    const observedVersion = a ? sanitizeEngineVersion(a.adapter.version?.(), 100) : undefined
    const nextVersion = a
      ? (observedVersion !== undefined
          ? observedVersion
          : compat?.status === 'unknown'
            ? undefined
            : sanitizeEngineVersion(prev.engine.version, 100))
      : prev.engine.version
    const nextCompatStatus = compat?.status ?? prev.engine.compatStatus
    const nextMinVersion = compat !== undefined
      ? (compat.minimumVersion ? compat.minimumVersion.slice(0, 100) : undefined)
      : prev.engine.minimumVersion
    const nextCompatWarning = compat !== undefined
      ? (compat.warning ? compat.warning.slice(0, 500) : undefined)
      : prev.engine.compatWarning
    const nextUpgradeHint = compat !== undefined
      ? (compat.upgradeHint ? compat.upgradeHint.slice(0, 300) : undefined)
      : prev.engine.upgradeHint
    const nextProbeStatus = compat?.probeStatus ?? prev.engine.probeStatus ?? 'ok'
    const nextDiagnostics = a ? this.collectAgentDiagnostics(a) : prev.engine.diagnostics
    this.agentDecls = this.agentDecls.map((d) => {
      if (d.id !== agentId) return d
      const nextEngine: AgentDecl['engine'] = {
        runtime: d.engine.runtime,
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextVersion ? { version: nextVersion } : {}),
        ...(nextCompatStatus ? { compatStatus: nextCompatStatus } : {}),
        ...(nextMinVersion ? { minimumVersion: nextMinVersion } : {}),
        ...(nextCompatWarning ? { compatWarning: nextCompatWarning } : {}),
        ...(nextUpgradeHint ? { upgradeHint: nextUpgradeHint } : {}),
        ...(nextProbeStatus ? { probeStatus: nextProbeStatus } : {}),
        ...(nextDiagnostics ? { diagnostics: nextDiagnostics } : {}),
      }
      const updated: AgentDecl = {
        ...d,
        state: 'ready',
        engine: nextEngine,
        capabilities: nextCaps,
      }
      if (metaFields) {
        if (metaFields.loginHint) updated.loginHint = metaFields.loginHint
        else delete updated.loginHint
        if (metaFields.loginCommand) updated.loginCommand = metaFields.loginCommand
        else delete updated.loginCommand
        if (metaFields.resumeCommand) updated.resumeCommand = metaFields.resumeCommand
        else delete updated.resumeCommand
        if (metaFields.defaultModes) updated.defaultModes = metaFields.defaultModes
        else delete updated.defaultModes
      }
      return updated
    })
    this.revision++
    this.syncAgentCapabilityListeners()
    this.syncAuthRecheckTimer()
    void this.pushNodeUpdate()
    return true
  }

  /**
   * Demote a `ready` agent to `needs_login` when a live open/turn fails with an explicit authentication error,
   * then start the lightweight background auth-recheck timer so it self-heals once the user signs back in.
   */
  private markAgentNeedsLogin(agentId: string): boolean {
    const prev = this.agentDecls.find((d) => d.id === agentId)
    if (!prev || prev.state === 'needs_login' || prev.state === 'unavailable') return false
    const a = this.o.agents.find((x) => x.id === agentId)
    const metaFields = a ? agentDeclMetadataFields(a) : undefined
    this.clearAgentCaches(agentId)
    this.agentDecls = this.agentDecls.map((d) => {
      if (d.id !== agentId) return d
      const updated: AgentDecl = {
        ...d,
        state: 'needs_login',
      }
      if (metaFields) {
        if (metaFields.loginHint) updated.loginHint = metaFields.loginHint
        else delete updated.loginHint
        if (metaFields.loginCommand) updated.loginCommand = metaFields.loginCommand
        else delete updated.loginCommand
        if (metaFields.resumeCommand) updated.resumeCommand = metaFields.resumeCommand
        else delete updated.resumeCommand
        if (metaFields.defaultModes) updated.defaultModes = metaFields.defaultModes
        else delete updated.defaultModes
      }
      return updated
    })
    this.revision++
    this.syncAgentCapabilityListeners()
    this.syncAuthRecheckTimer()
    void this.pushNodeUpdate()
    return true
  }

  private clearAgentCaches(agentId: string): void {
    this.catalogCache.delete(agentId)
    this.lastGoodCatalog.delete(agentId)
    for (const k of this.commandsCache.keys()) {
      if (k.startsWith(`${agentId}\u0000`)) this.commandsCache.delete(k)
    }
  }

  /**
   * Start or stop the lightweight background auth-recheck timer.
   * Runs ONLY while the link is online AND at least one agent is `needs_login` so logged-in setups
   * incur zero background polling overhead and zero status flicker.
   */
  private syncAuthRecheckTimer(): void {
    const interval = this.o.authRecheckIntervalMs ?? DEFAULT_AUTH_RECHECK_INTERVAL_MS
    const needPoll = interval > 0 && this.link.state() === 'online' && this.agentDecls.some((d) => d.state === 'needs_login')
    if (!needPoll) {
      if (this.authRecheckTimer !== undefined) {
        clearInterval(this.authRecheckTimer)
        this.authRecheckTimer = undefined
      }
      return
    }
    if (this.authRecheckTimer === undefined) {
      this.authRecheckTimer = setInterval(() => {
        void this.recheckAgents({ passive: true }).catch(() => undefined)
      }, interval)
      this.authRecheckTimer.unref()
    }
  }

  /**
   * Re-probe CLI sign-in / readiness for one agent (or all currently `needs_login` agents).
   * Anti-flicker invariant:
   *  - Transient probe errors or `signedIn === 'unknown'` NEVER flip `ready` -> `needs_login` or `needs_login` -> `ready`.
   *  - Passive background polling ONLY inspects `needs_login` agents and never downgrades an already-`ready` agent.
   *  - When a state transition happens, publishes `core.node.update` before returning so the Hub & SSE clients see it immediately.
   */
  async recheckAgents(opts: {
    agentId?: string
    passive?: boolean
    force?: boolean
    forceCatalogOnUnknown?: boolean
  } = {}): Promise<{ agents: AgentDecl[]; changed: boolean }> {
    const key = opts.agentId ? `one:${opts.agentId}:${opts.force ? 'f' : ''}` : opts.force ? 'force' : opts.passive ? 'passive' : 'all'
    const inflight = this.recheckInFlight.get(key)
    if (inflight) return inflight
    const run = this.doRecheckAgents(opts).finally(() => {
      if (this.recheckInFlight.get(key) === run) this.recheckInFlight.delete(key)
    })
    this.recheckInFlight.set(key, run)
    return run
  }

  private async doRecheckAgents(opts: {
    agentId?: string
    passive?: boolean
    force?: boolean
    forceCatalogOnUnknown?: boolean
  }): Promise<{ agents: AgentDecl[]; changed: boolean }> {
    if (opts.force) {
      this.cliScanCache = undefined
      clearCliVersionCaches()
      clearAgentProfilesCache()
      if (!this.o.remoteTransport) {
        await refreshSearchDirs({ force: true }).catch(() => undefined)
      }
      this.o.remoteTransport?.invalidateWhichCache?.()
    }
    const targets = opts.agentId !== undefined
      ? [this.agent(opts.agentId)]
      : this.o.agents.filter((a) => {
          const decl = this.agentDecls.find((d) => d.id === a.id)
          if (!decl) return false
          if (opts.force) return true
          return opts.passive ? decl.state === 'needs_login' : (decl.state === 'needs_login' || decl.state === 'unavailable')
        })
    if (targets.length === 0) {
      this.syncAuthRecheckTimer()
      return { agents: this.agentDecls, changed: false }
    }

    let changed = false
    for (const a of targets) {
      const prev = this.agentDecls.find((d) => d.id === a.id)
      if (!prev) continue
      if (!opts.passive && (opts.force || opts.agentId !== undefined) && a.adapter.refreshVersion) {
        try {
          await a.adapter.refreshVersion()
          this.clearAgentProbeError(a.id, 'probe_refresh_version_failed')
        } catch (err) {
          this.recordAgentProbeError(a.id, 'probe_refresh_version_failed', 'refreshVersion', err)
        }
      }
      let d: DetectResult | undefined
      try {
        d = await a.adapter.detect()
        this.clearAgentProbeError(a.id, 'probe_detect_failed')
        this.setAgentDetectDiagnostics(a.id, d.diagnostics)
      } catch (err) {
        // Transient probe failure (e.g. SSH blip): preserve previous readiness to prevent flicker.
        // Passive background polling must never emit spurious `core.node.update` frames on transient errors;
        // explicit manual rechecks surface non-secret failure diagnostics so Hub/UI knows why recheck failed.
        if (opts.passive) continue
        this.recordAgentProbeError(a.id, 'probe_detect_failed', 'detect', err)
        const nextDiags = this.collectAgentDiagnostics(a)
        if (JSON.stringify(nextDiags ?? null) !== JSON.stringify(prev.engine.diagnostics ?? null)) {
          this.agentDecls = this.agentDecls.map((item) => {
            if (item.id !== a.id) return item
            const nextEngine: AgentDecl['engine'] = { ...item.engine }
            if (nextDiags) nextEngine.diagnostics = nextDiags
            else delete nextEngine.diagnostics
            return { ...item, engine: nextEngine }
          })
          changed = true
        }
        continue
      }

      let nextState = prev.state
      let nextModel = prev.engine.model

      if (!d.found) {
        if (!opts.passive) nextState = 'unavailable'
      } else if (d.signedIn === 'yes') {
        nextState = 'ready'
      } else if (d.signedIn === 'no') {
        // Passive polling only probes `needs_login` agents; explicit manual recheck honors confirmed `signedIn === 'no'`.
        nextState = 'needs_login'
      } else {
        // `signedIn === 'unknown'`: never flicker a `ready` agent; for `needs_login`, only promote if an explicit live catalog succeeds.
        if (prev.state === 'unavailable') {
          nextState = 'ready'
        } else if (prev.state === 'needs_login' && opts.forceCatalogOnUnknown) {
          this.clearAgentCaches(a.id)
          let cat: AgentCatalog | undefined
          try {
            cat = await this.agentCatalog(a.id, { bypassCache: true })
          } catch (err) {
            this.recordAgentProbeError(a.id, 'probe_catalog_failed', 'catalog', err)
          }
          if (cat && cat.models.length > 0) {
            nextState = 'ready'
            nextModel = cat.model ?? cat.models[0]?.id ?? nextModel
          }
        }
      }

      let nextVersion: string | undefined
      let nextCompatStatus: AgentDecl['engine']['compatStatus']
      let nextMinVersion: string | undefined
      let nextCompatWarning: string | undefined
      let nextUpgradeHint: string | undefined
      let nextProbeStatus: CliProbeStatus | undefined
      const compat = a.adapter.compatibility?.()
      if (!d.found && nextState === 'unavailable') {
        // Binary is no longer present/runnable: clear stale version & compatibility metadata cleanly,
        // while preserving actionable upgradeHint and probeStatus (`missing` / `timeout` / `refused`).
        nextVersion = undefined
        nextCompatStatus = undefined
        nextMinVersion = undefined
        nextCompatWarning = undefined
        nextUpgradeHint = (d.upgradeHint ?? compat?.upgradeHint)?.trim().slice(0, 300) || undefined
        nextProbeStatus = d.probeStatus ?? compat?.probeStatus
      } else {
        const hasCompatSource = d.compatStatus !== undefined || compat !== undefined
        const freshCompatStatus = d.compatStatus ?? compat?.status
        nextCompatStatus = freshCompatStatus ?? prev.engine.compatStatus
        const observedVersion = sanitizeEngineVersion(d.version ?? a.adapter.version?.(), 100)
        nextVersion = observedVersion !== undefined
          ? observedVersion
          : freshCompatStatus === 'unknown'
            ? undefined
            : sanitizeEngineVersion(prev.engine.version, 100)
        nextMinVersion = hasCompatSource
          ? ((d.minimumVersion ?? compat?.minimumVersion)?.slice(0, 100) || undefined)
          : (d.minimumVersion !== undefined ? (d.minimumVersion.slice(0, 100) || undefined) : prev.engine.minimumVersion)
        nextCompatWarning = hasCompatSource
          ? ((d.compatWarning ?? compat?.warning)?.slice(0, 500) || undefined)
          : (d.compatWarning !== undefined ? (d.compatWarning.slice(0, 500) || undefined) : prev.engine.compatWarning)
        nextUpgradeHint = hasCompatSource || d.upgradeHint !== undefined
          ? ((d.upgradeHint ?? compat?.upgradeHint)?.trim().slice(0, 300) || undefined)
          : prev.engine.upgradeHint
        nextProbeStatus = d.probeStatus ?? compat?.probeStatus ?? (d.found ? 'ok' : prev.engine.probeStatus)
      }
      const versionChanged = nextVersion !== prev.engine.version

      const shouldProbeCaps = (prev.state !== 'ready' && nextState === 'ready')
        || (!opts.passive && (opts.agentId !== undefined || opts.force || versionChanged) && d.found && nextState === 'ready')
      if (shouldProbeCaps) {
        if (prev.state !== 'ready' || versionChanged || opts.force) this.clearAgentCaches(a.id)
        if (a.adapter.probeCapabilities) {
          try {
            await a.adapter.probeCapabilities()
            this.clearAgentProbeError(a.id, 'probe_capabilities_failed')
          } catch (err) {
            this.recordAgentProbeError(a.id, 'probe_capabilities_failed', 'probeCapabilities', err)
          }
        }
        if (prev.state !== 'ready' || versionChanged || opts.force) {
          let cat: AgentCatalog | undefined
          try {
            cat = await this.agentCatalog(a.id, { bypassCache: true })
          } catch (err) {
            this.recordAgentProbeError(a.id, 'probe_catalog_failed', 'catalog', err)
          }
          nextModel = cat?.model ?? cat?.models[0]?.id ?? nextModel
        }
      }

      const nextDiagnostics = this.collectAgentDiagnostics(a, d.diagnostics)
      const metaFields = agentDeclMetadataFields(a)
      const nextCaps = this.capabilitiesForAgent(a)
      const declChanged =
        nextState !== prev.state
        || nextModel !== prev.engine.model
        || nextVersion !== prev.engine.version
        || nextCompatStatus !== prev.engine.compatStatus
        || nextMinVersion !== prev.engine.minimumVersion
        || nextCompatWarning !== prev.engine.compatWarning
        || nextUpgradeHint !== prev.engine.upgradeHint
        || nextProbeStatus !== prev.engine.probeStatus
        || JSON.stringify(nextDiagnostics ?? null) !== JSON.stringify(prev.engine.diagnostics ?? null)
        || metaFields.loginHint !== prev.loginHint
        || metaFields.loginCommand !== prev.loginCommand
        || metaFields.resumeCommand !== prev.resumeCommand
        || JSON.stringify(metaFields.defaultModes ?? null) !== JSON.stringify(prev.defaultModes ?? null)
        || JSON.stringify(nextCaps) !== JSON.stringify(prev.capabilities)
      if (declChanged) {
        this.agentDecls = this.agentDecls.map((item) => {
          if (item.id !== a.id) return item
          const nextEngine: AgentDecl['engine'] = {
            runtime: item.engine.runtime,
            ...(nextModel ? { model: nextModel } : {}),
            ...(nextVersion ? { version: nextVersion } : {}),
            ...(nextCompatStatus ? { compatStatus: nextCompatStatus } : {}),
            ...(nextMinVersion ? { minimumVersion: nextMinVersion } : {}),
            ...(nextCompatWarning ? { compatWarning: nextCompatWarning } : {}),
            ...(nextUpgradeHint ? { upgradeHint: nextUpgradeHint } : {}),
            ...(nextProbeStatus ? { probeStatus: nextProbeStatus } : {}),
            ...(nextDiagnostics ? { diagnostics: nextDiagnostics } : {}),
          }
          const updated: AgentDecl = {
            ...item,
            state: nextState,
            engine: nextEngine,
            capabilities: nextCaps,
          }
          if (metaFields.loginHint) updated.loginHint = metaFields.loginHint
          else delete updated.loginHint
          if (metaFields.loginCommand) updated.loginCommand = metaFields.loginCommand
          else delete updated.loginCommand
          if (metaFields.resumeCommand) updated.resumeCommand = metaFields.resumeCommand
          else delete updated.resumeCommand
          if (metaFields.defaultModes) updated.defaultModes = metaFields.defaultModes
          else delete updated.defaultModes
          return updated
        })
        changed = true
      }
    }

    this.syncAuthRecheckTimer()
    if (changed) {
      this.revision++
      await this.pushNodeUpdate()
    } else if (this.nodeUpdatePending) {
      await this.pushNodeUpdate({ bumpRevision: true })
    }
    return { agents: this.agentDecls, changed }
  }
  private agentDecls: AgentDecl[] = []
  async refreshAgents(opts: { eagerOpen?: boolean; incremental?: boolean; onlyIds?: ReadonlySet<string>; fast?: boolean } = {}): Promise<void> {
    if (opts.incremental && this.agentDecls.length > 0) {
      const existingIds = new Set(this.agentDecls.map((d) => d.id))
      const toProbe = this.o.agents.filter((a) => !existingIds.has(a.id) || opts.onlyIds?.has(a.id))
      const probedList = await Promise.all(toProbe.map((a) => this.declareAgent(a, { fast: opts.fast })))
      const probedById = new Map(probedList.map((d) => [d.id, d]))
      // Merge synchronously against the *current* `this.agentDecls` so concurrent background enrichment is never overwritten.
      const currentById = new Map(this.agentDecls.map((d) => [d.id, d]))
      this.agentDecls = this.o.agents.map((a) => {
        const freshlyProbed = probedById.get(a.id)
        if (freshlyProbed) return freshlyProbed
        const prev = currentById.get(a.id)!
        const nextName = a.name ?? a.id
        const nextRole = a.role
        const nextModel = a.model !== undefined ? a.model : prev.engine.model
        const nameChanged = prev.name !== nextName
        const roleChanged = prev.role !== nextRole
        const modelChanged = a.model !== undefined && prev.engine.model !== nextModel
        if (!nameChanged && !roleChanged && !modelChanged) return prev
        const updated: AgentDecl = {
          ...prev,
          name: nextName,
          ...(modelChanged ? { engine: { ...prev.engine, model: nextModel } } : {}),
        }
        if (nextRole) updated.role = nextRole
        else delete updated.role
        return updated
      })
    } else {
      this.agentDecls = await this.declareAgents({ fast: opts.fast })
    }
    this.revision++
    this.syncAgentCapabilityListeners()
    this.syncAuthRecheckTimer()
    // Restore any persisted sessions belonging to newly registered agents (e.g. Project Bots discovered from DS-Bot
    // runtime-state after DeviceNode construction) and eagerly observe non-worker `eagerResume` sessions.
    const added = this.restoreSessions()
    if (opts.eagerOpen !== false) {
      for (const r of added) {
        if (r.agent.eagerResume && !r.meta.worker) {
          void this.ensureOpen(r).catch(() => undefined)
        }
      }
    }
  }

  private agentActiveUntil = 0
  hasActiveAgentWork(): boolean {
    return Date.now() < this.agentActiveUntil
      || this.activeExternalSessions.size > 0
      || [...this.recs.values()].some(r => r.meta.state === 'running' || r.meta.state === 'waiting_user' || r.session?.state() === 'running')
  }

  /**
   * Honest presence: `active` = this device currently has agent work running (not the owner's foreground app, which the
   * node cannot observe without a platform API). `lastActivityAt` is the last user-originated input the node saw.
   */
  private presence(): Presence {
    const active = this.agentWorkActive()
    // A hello is only sent over a live socket: `connecting` is online for presence purposes (the handshake is in flight).
    const state = this.link.state() === 'online' || this.link.state() === 'connecting' ? 'online' as const : 'intermittent' as const
    return { state, active, ...(this.lastActivityAt !== undefined ? { lastActivityAt: this.lastActivityAt } : {}) }
  }

  /** Presence `active` = agent work is happening right now (the vault-sync grace tail is not a presence fact). */
  private agentWorkActive(): boolean {
    return [...this.recs.values()].some((r) => r.meta.state === 'running' || r.meta.state === 'waiting_user' || r.session?.state() === 'running')
  }

  /** Send `core.presence.update` only when the active state actually changes (never per event). */
  private maybePresence(): void {
    const active = this.agentWorkActive()
    if (this.lastPresenceActive === active) return
    this.lastPresenceActive = active
    if (this.link.state() === 'online') this.link.notify('core.presence.update', { presence: this.presence() })
  }

  private activeSessionReports(): LiveSessionReport[] {
    const out: LiveSessionReport[] = []
    const seen = new Set<string>()
    for (const r of this.recs.values()) {
      const st = r.session?.state()
      const pend = r.session?.pendingRequests() ?? 0
      const held = r.gate.isHeld()
      const bgCount = r.gate.activeBackgroundCount()
      if (st === 'running' || pend > 0 || held) {
        seen.add(r.meta.id)
        const gateMode = r.gate.workingMode()
        out.push({
          sessionId: r.meta.id,
          state: pend > 0 ? 'waiting_user' : 'running',
          ...(r.meta.engineRef ? { engineRef: r.meta.engineRef } : {}),
          startedBy: r.meta.startedBy,
          ...(pend > 0 ? { pendingRequests: pend } : {}),
          ...(gateMode ? { workingMode: gateMode } : {}),
          ...(bgCount > 0 ? { activeTasks: bgCount } : {}),
        })
      }
    }
    for (const entry of this.activeExternalSessions.values()) {
      if (seen.has(entry.meta.id)) continue
      seen.add(entry.meta.id)
      out.push({
        sessionId: entry.meta.id,
        state: entry.state,
        ...(entry.meta.engineRef ? { engineRef: entry.meta.engineRef } : {}),
        startedBy: entry.meta.startedBy,
      })
    }
    return out.slice(0, 500)
  }

  buildHello(): NodeHello {
    const l = this.o.locations
    const presence = this.presence()
    this.lastHelloPresenceActive = presence.active
    return {
      device: this.deviceInfo(),
      presence,
      tools: [...this.tools.values()].map((t) => t.decl),
      agents: this.agentDecls,
      paths: {
        home: { ...l.home }, vault: { ...l.vault }, workspace: { ...l.workspace }, shellData: { ...l.shellData },
        denied: deniedDirs(this.o.homeDir).map((d) => tildify(d, this.o.homeDir)),
      },
      revision: this.revision,
      workspaceDefaults: this.workspaceDefaults(),
      activeSessions: this.activeSessionReports(),
      pendingOutboxSessions: this.link.outbox.sessionIds(500),
      meta: {
        ...(this.o.nodeMeta ?? {}),
        capabilities: [
          ...new Set([
            ...(this.o.capabilities ?? []),
            'terminal',
            ...(!this.o.remoteFs && isGraphicalDesktopAvailable(process.platform, process.env) ? ['file.reveal.v1'] : []),
            ...(this.o.cliAgentHost?.enabled ? ['cli-agent-host'] : []),
          ]),
        ],
        node: 'anywhereai-node/0.1.0',
        bootId: this.bootId,
      },
    }
  }

  private workspaceDefaults(): { defaultCwd: string; cwd: string; permissionMode: 'read' | 'write' | 'full'; recentProjects: string[] } {
    const cwd = this.o.locations.workspace.path
    return { defaultCwd: cwd, cwd, permissionMode: this.workspace.permissionMode, recentProjects: this.workspace.recentProjects }
  }

  /** Validate working directory (delegates to remoteFs when running as a relayed virtual device). */
  private async validateCwd(candidate: string): Promise<string> {
    if (this.o.remoteFs) return this.o.remoteFs.validateCwd(candidate)
    return this.sessionCwd(candidate)
  }

  /** Sync title and/or Codex Desktop mirror back to native desktop/CLI stores (best-effort, never fails a turn). */
  private syncNativeSession(r: Rec, opts: { titleChanged?: boolean } = {}): void {
    const ref = r.meta.engineRef
    if (!ref) return
    const title = r.meta.title?.trim()
    if (opts.titleChanged && title && typeof r.agent.adapter.syncTitle === 'function') {
      void r.agent.adapter.syncTitle(ref, title, r.meta.cwd).catch(() => undefined)
    }
    const d = this.o.discovery
    if ((r.agent.adapter.kind === 'codex' || r.agent.id === 'codex-acp') && d?.codex && d.codexDesktop && d.codex !== d.codexDesktop) {
      if (d.mirrorCodexToDesktop) {
        void mirrorCodexThread({
          sourceHome: d.codex,
          targetHome: d.codexDesktop,
          threadId: ref,
          ...(title ? { title } : {}),
          ...(r.meta.cwd ? { cwd: r.meta.cwd } : {}),
        }).catch(() => undefined)
      }
      if (opts.titleChanged && title) {
        void updateCodexStoreTitle(d.codex, ref, title).catch(() => undefined)
        if (d.mirrorCodexToDesktop) void updateCodexStoreTitle(d.codexDesktop, ref, title).catch(() => undefined)
      }
    }
  }

  /** Browse external sessions across all native stores + live adapter `listSessions` (on-demand for UI import modal). */
  async discoverExternalSessions(p: ParamsOf<'node.session.discover'>): Promise<ResultOf<'node.session.discover'>> {
    const d = this.o.discovery
    const includeBackgroundPlugins = p.includeBackgroundPlugins === true
    const byKey = new Map<string, ResultOf<'node.session.discover'>['sessions'][number]>()
    const hiddenBackgroundByKey = new Map<string, ResultOf<'node.session.discover'>['sessions'][number]>()
    const defaultCwd = normalizeImportedCwd(this.o.locations.workspace.path)
    const addItem = (item: ResultOf<'node.session.discover'>['sessions'][number]): void => {
      const normItemCwd = normalizeImportedCwd(item.cwd)
      const normalizedItem = { ...item, ...(normItemCwd ? { cwd: normItemCwd } : {}) }
      if (!normItemCwd) delete (normalizedItem as { cwd?: string }).cwd
      if (p.agentId && normalizedItem.agentId !== p.agentId) return
      if (p.cwd && normalizedItem.cwd !== normalizeImportedCwd(p.cwd)) return
      const key = `${normalizedItem.agentId}\u0000${normalizedItem.engineRef}`
      const bgMatch = normalizedItem.isBackgroundPlugin
        ? { plugin: normalizedItem.backgroundPlugin ?? 'observer' }
        : classifyBackgroundPluginSession({
            engine: normalizedItem.engine,
            cwd: normItemCwd ?? item.cwd,
            title: normalizedItem.title,
          })
      if (bgMatch) {
        normalizedItem.isBackgroundPlugin = true
        normalizedItem.backgroundPlugin = bgMatch.plugin
      }
      if (!isUntitledPlaceholder(normalizedItem.title)) {
        normalizedItem.title = cleanSessionTitle(normalizedItem.title, { fromModel: false }) ?? '(untitled)'
      }
      if (!includeBackgroundPlugins && (normalizedItem.isBackgroundPlugin || hiddenBackgroundByKey.has(key))) {
        byKey.delete(key)
        const prevHidden = hiddenBackgroundByKey.get(key)
        if (!prevHidden || (normalizedItem.lastAt ?? 0) >= (prevHidden.lastAt ?? 0)) {
          hiddenBackgroundByKey.set(key, {
            ...prevHidden,
            ...normalizedItem,
            isBackgroundPlugin: true,
            backgroundPlugin: normalizedItem.backgroundPlugin ?? prevHidden?.backgroundPlugin ?? 'observer',
          })
        }
        return
      }
      const prev = byKey.get(key)
      const lineageSid = this.lineage.sessionFor(normalizedItem.engineRef)
      const lineageActive = lineageSid && this.recs.get(lineageSid)?.meta.state !== 'archived' ? lineageSid : undefined
      const linked = lineageActive ?? [...this.recs.values()].find((r) => r.meta.engineRef === normalizedItem.engineRef && r.meta.state !== 'archived')?.meta.id
      if (!prev) {
        byKey.set(key, { ...normalizedItem, ...(linked ? { importedSessionId: linked } : {}) })
        return
      }
      const prevUntitled = !prev.title || prev.title === '(untitled)' || prev.title === prev.engineRef.slice(0, 60)
      const itemUntitled = !normalizedItem.title || normalizedItem.title === '(untitled)' || normalizedItem.title === normalizedItem.engineRef.slice(0, 60)
      const pickNewer = (normalizedItem.lastAt ?? 0) > (prev.lastAt ?? 0)
      const mergedTitle = !itemUntitled && (prevUntitled || pickNewer) ? normalizedItem.title : prev.title
      // Preserve specific on-disk store labels & authoritative cwds (e.g. "Antigravity Desktop" workspace_uris)
      // over generic "acp-rpc" listings that often return default/root cwds.
      const keepPrevSource = Boolean(prev.sourceStore && prev.sourceStore !== 'acp-rpc' && normalizedItem.sourceStore === 'acp-rpc')
      const prevCwd = normalizeImportedCwd(prev.cwd)
      const itemCwd = normalizeImportedCwd(normalizedItem.cwd)
      let mergedCwd: string | undefined
      if (keepPrevSource && prevCwd && !isRootLikeCwd(prevCwd)) {
        mergedCwd = prevCwd
      } else if (itemCwd && !isRootLikeCwd(itemCwd) && !(itemCwd === defaultCwd && prevCwd && !isRootLikeCwd(prevCwd) && prevCwd !== defaultCwd)) {
        mergedCwd = itemCwd
      } else {
        mergedCwd = prevCwd ?? itemCwd
      }
      const mergedModel = normalizedItem.model ?? prev.model
      const mergedLastAt = Math.max(prev.lastAt ?? 0, normalizedItem.lastAt ?? 0) || undefined
      const mergedCreatedAt = prev.createdAt !== undefined && normalizedItem.createdAt !== undefined
        ? Math.min(prev.createdAt, normalizedItem.createdAt)
        : (prev.createdAt ?? normalizedItem.createdAt)
      const rankState = (st: 'idle' | 'running' | 'waiting_user' | undefined): number =>
        st === 'waiting_user' ? 3 : st === 'running' ? 2 : st === 'idle' ? 1 : 0
      const mergedExternalState = rankState(normalizedItem.externalState) >= rankState(prev.externalState)
        ? (normalizedItem.externalState ?? prev.externalState)
        : prev.externalState
      const mergedBgPlugin = normalizedItem.backgroundPlugin ?? prev.backgroundPlugin
      const mergedIsBg = Boolean(normalizedItem.isBackgroundPlugin || prev.isBackgroundPlugin)
      byKey.set(key, {
        ...prev,
        ...normalizedItem,
        title: mergedTitle,
        ...(mergedCwd ? { cwd: mergedCwd } : {}),
        ...(mergedModel ? { model: mergedModel } : {}),
        ...(mergedCreatedAt !== undefined ? { createdAt: mergedCreatedAt } : {}),
        ...(mergedLastAt !== undefined ? { lastAt: mergedLastAt } : {}),
        ...(mergedExternalState !== undefined ? { externalState: mergedExternalState } : {}),
        ...(normalizedItem.workingMode !== undefined ? { workingMode: normalizedItem.workingMode } : prev.workingMode !== undefined ? { workingMode: prev.workingMode } : {}),
        ...(mergedIsBg ? { isBackgroundPlugin: true, ...(mergedBgPlugin ? { backgroundPlugin: mergedBgPlugin } : {}) } : {}),
        ...(keepPrevSource ? { sourceStore: prev.sourceStore, ...(prev.sourceLabel ? { sourceLabel: prev.sourceLabel } : {}) } : {}),
        canImportHistory: Boolean(prev.canImportHistory || normalizedItem.canImportHistory),
        ...(linked ? { importedSessionId: linked } : {}),
      })
    }

    const listAdapterSessionsWithTimeout = async (entry: AgentEntry): Promise<void> => {
      if (p.agentId && entry.id !== p.agentId) return
      if (typeof entry.adapter.listSessions !== 'function') return
      if (!this.o.remoteDiscovery && entry.adapter.kind === 'codex' && (d?.codex || d?.codexDesktop)) return
      let timer: NodeJS.Timeout | undefined
      const live = await Promise.race([
        entry.adapter.listSessions(p.cwd).catch(() => []),
        new Promise<never[]>((resolve) => {
          timer = setTimeout(() => resolve([]), 12_000)
          timer.unref()
        }),
      ]).finally(() => { if (timer) clearTimeout(timer) })
      for (const s of live) {
        if (s.isSubagent) continue
        addItem({
          agentId: entry.id,
          engine: s.engine,
          engineRef: s.engineRef,
          title: s.title || '(untitled)',
          ...(s.cwd ? { cwd: s.cwd } : {}),
          ...(s.model ? { model: s.model } : {}),
          ...(s.createdAt !== undefined ? { createdAt: s.createdAt } : {}),
          ...(s.lastAt !== undefined ? { lastAt: s.lastAt } : {}),
          ...(s.sourceStore ? { sourceStore: s.sourceStore } : {}),
          ...(s.sourceLabel ? { sourceLabel: s.sourceLabel } : {}),
          canImportHistory: s.canImportHistory ?? typeof entry.adapter.loadHistory === 'function',
        })
      }
    }

    if (this.o.remoteDiscovery) {
      const [remoteItems] = await Promise.all([
        this.o.remoteDiscovery.discover({
          ...(p.agentId ? { agentId: p.agentId } : {}),
          ...(p.cwd ? { cwd: p.cwd } : {}),
          limit: Math.max(p.limit, 300),
        }).catch(() => []),
        Promise.all(this.o.agents.map((entry) => listAdapterSessionsWithTimeout(entry))),
      ])
      for (const item of remoteItems) addItem(item)
    } else {
      const agentsForEngine = (engine: string): string[] => {
        const ids: string[] = []
        for (const a of this.o.agents) {
          if (a.id === engine || a.adapter.kind === engine || a.adapter.kind === `acp:${engine}`) {
            ids.push(a.id)
          }
        }
        // Map claude-acp -> claude store, codex-acp -> codex store when registered
        if (engine === 'claude' && this.o.agents.some((a) => a.id === 'claude-acp') && !ids.includes('claude-acp')) {
          ids.push('claude-acp')
        }
        if (engine === 'codex' && this.o.agents.some((a) => a.id === 'codex-acp') && !ids.includes('codex-acp')) {
          ids.push('codex-acp')
        }
        return ids
      }

      // 1. Claude Code on-disk transcripts (`claude` + `claude-acp`)
      if (d?.claude) {
        const claudeAgentIds = agentsForEngine('claude').filter((aid) => !p.agentId || p.agentId === aid)
        if (claudeAgentIds.length > 0) {
          const skippedBg: SkippedBackgroundPluginSession[] = []
          const scanned = scanClaudeSessions({
            root: d.claude,
            maxFiles: 1_000,
            includeSubagents: false,
            includeBackgroundPlugins,
            ...(!includeBackgroundPlugins ? { onSkippedBackgroundPlugin: (s) => { skippedBg.push(s) } } : {}),
          })
          for (const claudeAgentId of claudeAgentIds) {
            for (const s of scanned) {
              if (s.isSubagent || s.parentEngineRef) continue
              addItem({
                agentId: claudeAgentId,
                engine: 'claude',
                engineRef: s.engineRef,
                title: s.title,
                ...(s.cwd ? { cwd: s.cwd } : {}),
                ...(s.createdAt !== undefined ? { createdAt: s.createdAt } : {}),
                ...(s.lastAt !== undefined ? { lastAt: s.lastAt } : {}),
                ...(s.externalState !== undefined ? { externalState: s.externalState } : {}),
                ...(s.workingMode !== undefined ? { workingMode: s.workingMode } : {}),
                ...(s.isBackgroundPlugin ? { isBackgroundPlugin: true } : {}),
                ...(s.backgroundPlugin ? { backgroundPlugin: s.backgroundPlugin } : {}),
                sourceStore: 'claude-code',
                sourceLabel: 'Claude Code',
                canImportHistory: true,
              })
            }
            for (const s of skippedBg) {
              addItem({
                agentId: claudeAgentId,
                engine: 'claude',
                engineRef: s.engineRef,
                title: s.title,
                ...(s.cwd ? { cwd: s.cwd } : {}),
                ...(s.createdAt !== undefined ? { createdAt: s.createdAt } : {}),
                ...(s.lastAt !== undefined ? { lastAt: s.lastAt } : {}),
                isBackgroundPlugin: true,
                backgroundPlugin: s.backgroundPlugin,
                sourceStore: 'claude-code',
                sourceLabel: 'Claude Code',
                canImportHistory: true,
              })
            }
          }
        }
      }

      // 2. Codex CLI + Codex Desktop stores (`codex` + `codex-acp`; supports dual CODEX_HOME like ~/.codex-gw + ~/.codex!)
      const codexAgentIds = agentsForEngine('codex').filter((aid) => !p.agentId || p.agentId === aid)
      if (codexAgentIds.length > 0) {
        const codexStores: Array<{ root: string; id: string; label: string }> = []
        if (d?.codexDesktop) {
          codexStores.push({ root: d.codexDesktop, id: 'codex-desktop', label: 'Codex Desktop (~/.codex)' })
        }
        if (d?.codex && d.codex !== d.codexDesktop) {
          codexStores.push({
            root: d.codex,
            id: 'codex-cli',
            label: d.codexDesktop ? `Codex CLI (${basename(d.codex)})` : 'Codex',
          })
        }
        for (const store of codexStores) {
          const list = await listCodexStoreSessions({ root: store.root, sourceStore: store.id, sourceLabel: store.label, limit: 500 }).catch(() => [])
          for (const codexAgentId of codexAgentIds) {
            for (const s of list) {
              // Only skip internal subagent rollouts; preserve user-forked Codex threads!
              if (s.isSubagent) continue
              addItem({
                agentId: codexAgentId,
                engine: 'codex',
                engineRef: s.engineRef,
                title: s.title,
                ...(s.cwd ? { cwd: s.cwd } : {}),
                ...(s.model ? { model: s.model } : {}),
                ...(s.createdAt !== undefined ? { createdAt: s.createdAt } : {}),
                ...(s.lastAt !== undefined ? { lastAt: s.lastAt } : {}),
                ...(s.externalState !== undefined ? { externalState: s.externalState } : {}),
                sourceStore: s.sourceStore ?? store.id,
                sourceLabel: s.sourceLabel ?? store.label,
                canImportHistory: s.canImportHistory ?? true,
              })
            }
          }
        }
      }

      // 3. On-disk ACP native stores (Antigravity Desktop & CLI, OpenCode/2, Kilo, MiMo, CodeBuddy, Qwen, Qoder, Gemini, Kimi, Cursor, Droid, Copilot, Cline, Kiro, Devin, Grok, Hermes, Goose, OMP)
      const scanHome = d?.homeDir ?? this.o.homeDir
      if (d && scanHome) {
        for (const s of scanNativeAcpStores(scanHome, { maxPerAgent: 500 })) {
          for (const aid of agentsForEngine(s.engine)) {
            if (p.agentId && p.agentId !== aid) continue
            addItem({
              agentId: aid,
              engine: s.engine,
              engineRef: s.engineRef,
              title: s.title,
              ...(s.cwd ? { cwd: s.cwd } : {}),
              ...(s.createdAt !== undefined ? { createdAt: s.createdAt } : {}),
              ...(s.lastAt !== undefined ? { lastAt: s.lastAt } : {}),
              ...(s.externalState !== undefined ? { externalState: s.externalState } : {}),
              ...(s.workingMode !== undefined ? { workingMode: s.workingMode } : {}),
              ...(s.sourceStore ? { sourceStore: s.sourceStore } : {}),
              ...(s.sourceLabel ? { sourceLabel: s.sourceLabel } : {}),
              canImportHistory: s.canImportHistory ?? true,
            })
          }
        }
      }

      // 4. Live RPC `adapter.listSessions()` concurrently with bounded per-agent timeout
      await Promise.all(this.o.agents.map((entry) => listAdapterSessionsWithTimeout(entry)))
    }

    let items = [...byKey.values()]
    let hiddenItems = [...hiddenBackgroundByKey.values()]
    for (const item of items) {
      const devId = `dev:${item.agentId}:${item.engineRef}`
      if (!this.discoveredMetaCache.has(devId) || item.cwd || item.model) {
        if (this.discoveredMetaCache.size >= 1_000) {
          const oldest = this.discoveredMetaCache.keys().next().value
          if (oldest !== undefined) this.discoveredMetaCache.delete(oldest)
        }
        this.discoveredMetaCache.set(devId, {
          id: devId,
          agentId: item.agentId,
          deviceId: this.localId,
          title: item.title,
          titleSource: 'engine',
          ...(item.cwd ? { cwd: item.cwd } : {}),
          ...(item.model ? { model: item.model } : {}),
          engineRef: item.engineRef,
          state: 'idle',
          startedBy: 'device',
          writes: false,
          ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
          ...(item.lastAt !== undefined ? { lastAt: item.lastAt } : {}),
        })
      }
    }
    const parsedQuery = parseExternalSessionQuery(p.query)
    if (parsedQuery.include.length > 0 || parsedQuery.exclude.length > 0) {
      items = items.filter((s) => matchesExternalSessionQuery(s, parsedQuery))
      hiddenItems = hiddenItems.filter((s) => matchesExternalSessionQuery(s, parsedQuery))
    }
    items.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
    return {
      sessions: items.slice(0, p.limit),
      total: items.length,
      hiddenBackgroundCount: includeBackgroundPlugins ? 0 : hiddenItems.length,
    }
  }

  /** Load full conversation history for an external session into deterministic, idempotent `SessionEventDraft`s. */
  async importSessionHistory(p: ParamsOf<'node.session.import_history'>): Promise<ResultOf<'node.session.import_history'>> {
    const agent = this.agent(p.agentId)
    const importStartedAt = this.nowMs()
    const finish = (batch: ImportedHistoryBatch): ResultOf<'node.session.import_history'> => {
      const home = this.o.discovery?.homeDir ?? this.o.homeDir
      const cached = this.discoveredMetaCache.get(`dev:${agent.id}:${p.engineRef}`)
      const agyMeta = agent.id === 'antigravity' && home && !this.o.remoteDiscovery
        ? lookupAntigravitySessionMeta(home, p.engineRef, p.sourceStore)
        : undefined
      const defaultCwd = normalizeImportedCwd(this.o.locations.workspace.path)
      const rawBatchCwd = normalizeImportedCwd(batch.cwd)
      const authCwd = [agyMeta?.cwd, cached?.cwd]
        .map(normalizeImportedCwd)
        .find((c) => c !== undefined && !isRootLikeCwd(c))
      const bestCwd = (!rawBatchCwd || isRootLikeCwd(rawBatchCwd) || (rawBatchCwd === defaultCwd && authCwd && authCwd !== defaultCwd))
        ? (authCwd ?? rawBatchCwd)
        : rawBatchCwd
      const rawTitle = cleanSessionTitle(batch.title, { fromModel: false })
      const bestTitle = rawTitle
        ?? cleanSessionTitle(agyMeta?.title, { fromModel: false })
        ?? cleanSessionTitle(cached?.title, { fromModel: false })
      // Record the session's real `lastAt` ONLY once this session is ALREADY owned in `this.recs` (never on a
      // speculative page-1 read before `node.session.open` succeeds) and ONLY after reaching EOF while idle.
      const ownedRec = this.recs.get(p.sessionId)
      let importTracker = this.importedTurnWatermarks.get(p.sessionId)
      if (!importTracker) {
        importTracker = { lastSeq: -1, count: 0 }
        this.importedTurnWatermarks.set(p.sessionId, importTracker)
      }
      for (const ev of batch.events) {
        if (ev.kind !== 'turn_ended') continue
        const pathLen = Array.isArray(ev.agentPath) ? ev.agentPath.length : 0
        if (pathLen > 0) continue
        const explicitTurn = (ev as { turn?: unknown }).turn
        if (typeof explicitTurn === 'number' && Number.isFinite(explicitTurn) && explicitTurn >= 0) {
          this.digest.seedTurnCount(p.sessionId, Math.trunc(explicitTurn) + 1)
        }
        const srcSeq = ev.source?.seq
        if (typeof srcSeq === 'number' && srcSeq > importTracker.lastSeq) {
          importTracker.lastSeq = srcSeq
          importTracker.count += 1
        } else if (srcSeq === undefined) {
          importTracker.count += 1
        }
      }
      if (importTracker.count > 0) {
        this.digest.seedTurnCount(p.sessionId, importTracker.count)
      }
      if (ownedRec && ownedRec.meta.startedBy === 'device' && ownedRec.meta.state !== 'archived') {
        const extKey = `${agent.id}\u0000${p.engineRef}`
        if (!batch.hasMore && batch.inProgress !== true && batch.workingMode !== 'monitoring') {
          const pending = this.pendingExternalSyncs.get(extKey)
          // Only fold `pending.pushedLastAt` into the confirmed watermark when this EOF import began AFTER
          // `core.sessions.sync` was dispatched (guards against an older in-flight import masking newer disk writes,
          // while absorbing minor SQLite/mtime vs JSONL timestamp skew and missing `batch.lastAt`).
          const pendingCoveredAt = pending && importStartedAt >= pending.pushedAt ? pending.pushedLastAt : undefined
          let confirmedLastAt = batch.lastAt !== undefined && pendingCoveredAt !== undefined
            ? Math.max(batch.lastAt, pendingCoveredAt)
            : (batch.lastAt ?? pendingCoveredAt)
          if (confirmedLastAt === undefined && this.discoveryBaseline.syncedLastAt(agent.id, p.engineRef) === undefined) {
            confirmedLastAt = cached?.lastAt ?? agyMeta?.lastAt
          }
          if (confirmedLastAt !== undefined) {
            this.discoveryBaseline.markImported(agent.id, p.engineRef, confirmedLastAt)
            if (confirmedLastAt > (ownedRec.meta.lastAt ?? 0)) {
              ownedRec.meta.lastAt = confirmedLastAt
              this.persist()
            }
          } else if (this.discoveryBaseline.syncedLastAt(agent.id, p.engineRef) === undefined) {
            this.discoveryBaseline.markImported(agent.id, p.engineRef, undefined)
          }
          const latestSynced = this.discoveryBaseline.syncedLastAt(agent.id, p.engineRef)
          if (pending && latestSynced !== undefined && pending.pushedLastAt <= latestSynced + 1_000) {
            this.pendingExternalSyncs.delete(extKey)
          }
        }
        // Track an already-imported external session while still `inProgress: true` or actively monitoring so
        // DeviceNode watches for its `running -> idle` transition when opt-in `autoSync` is enabled.
        if (batch.inProgress === true || batch.workingMode === 'monitoring') {
          const extState: 'running' | 'waiting_user' = batch.externalState === 'waiting_user' ? 'waiting_user' : 'running'
          const prevEntry = this.activeExternalSessions.get(extKey)
          this.activeExternalSessions.set(extKey, {
            ...prevEntry,
            meta: { ...ownedRec.meta, state: extState, ...(bestTitle && ownedRec.meta.titleSource !== 'user' ? { title: bestTitle } : {}), ...(bestCwd ? { cwd: bestCwd } : {}) },
            state: extState,
            lastAt: Math.max(prevEntry?.lastAt ?? 0, batch.lastAt ?? 0) || Date.now(),
          })
          this.reconcileActiveExternalWatchers()
        } else if (batch.inProgress === false && this.activeExternalSessions.has(extKey)) {
          this.activeExternalSessions.delete(extKey)
          this.reconcileActiveExternalWatchers()
        }
      }
      return sanitizeImportedBatch({
        ...batch,
        ...(bestCwd ? { cwd: bestCwd } : {}),
        ...(bestTitle ? { title: bestTitle } : {}),
      }) as unknown as ResultOf<'node.session.import_history'>
    }
    if (this.recs.has(p.sessionId)) {
      this.lineage.record(p.sessionId, p.engineRef)
    }

    if (this.o.remoteDiscovery) {
      const batch = await this.o.remoteDiscovery.importHistory(p).catch(() => undefined)
      if (batch && batch.events.length > 0) {
        return finish(batch)
      }
      // Fall back to remote ACP `session/load` when no on-disk file matched (e.g. OpenCode SQLite, Kimi, Antigravity DB)
      if (typeof agent.adapter.loadHistory === 'function') {
        const rpcBatch = await agent.adapter.loadHistory(p.engineRef, {
          sessionId: p.sessionId,
          ...(p.cwd ? { cwd: p.cwd } : {}),
          ...(p.afterSourceSeq !== undefined ? { afterSourceSeq: p.afterSourceSeq } : {}),
          maxEvents: p.maxEvents,
          maxBytes: p.maxBytes,
        }).catch(() => undefined)
        if (rpcBatch) return finish(rpcBatch)
      }
      return finish(batch ?? {
        events: [],
        nextSourceSeq: Math.max(0, p.afterSourceSeq ?? 0),
        hasMore: false,
        truncated: false,
      })
    }

    const d = this.o.discovery
    const importOpts = {
      sessionId: p.sessionId,
      engineRef: p.engineRef,
      ...(p.afterSourceSeq !== undefined ? { afterSourceSeq: p.afterSourceSeq } : {}),
      maxEvents: p.maxEvents,
      maxBytes: p.maxBytes,
    }

    // 1. Claude Code / Claude ACP transcript JSONL
    if ((agent.adapter.kind === 'claude' || agent.id === 'claude-acp') && d?.claude) {
      const file = findClaudeTranscriptFile(d.claude, p.engineRef)
      if (file) {
        return finish(importClaudeTranscript(file, importOpts))
      }
    }

    // 2. Codex / Codex ACP rollout JSONL (checks both CLI CODEX_HOME and Codex Desktop ~/.codex; supports `.jsonl.zst`; mirrors into CLI home for resume!)
    if (agent.adapter.kind === 'codex' || agent.id === 'codex-acp') {
      const preferredRoots: Array<{ root: string; isDesktop: boolean }> = []
      if (p.sourceStore === 'codex-desktop') {
        if (d?.codexDesktop) preferredRoots.push({ root: d.codexDesktop, isDesktop: true })
        if (d?.codex && d.codex !== d.codexDesktop) preferredRoots.push({ root: d.codex, isDesktop: false })
      } else if (d?.codex && d.codexDesktop && d.codex !== d.codexDesktop && !p.sourceStore) {
        const cliFile = findCodexRolloutFile(d.codex, p.engineRef)
        const desktopFile = findCodexRolloutFile(d.codexDesktop, p.engineRef)
        const preferDesktop = Boolean(desktopFile && (!cliFile || isCodexRolloutFresher(desktopFile, cliFile)))
        if (preferDesktop) {
          preferredRoots.push({ root: d.codexDesktop, isDesktop: true }, { root: d.codex, isDesktop: false })
        } else {
          preferredRoots.push({ root: d.codex, isDesktop: false }, { root: d.codexDesktop, isDesktop: true })
        }
      } else {
        if (d?.codex) preferredRoots.push({ root: d.codex, isDesktop: false })
        if (d?.codexDesktop && d.codexDesktop !== d.codex) preferredRoots.push({ root: d.codexDesktop, isDesktop: true })
      }
      for (const candidate of preferredRoots) {
        const file = findCodexRolloutFile(candidate.root, p.engineRef)
        if (!file) continue
        let mirroredForResume = false
        if (candidate.isDesktop && d?.codex && d.codex !== candidate.root) {
          const res = await mirrorCodexThread({
            sourceHome: candidate.root,
            targetHome: d.codex,
            threadId: p.engineRef,
            ...(p.cwd ? { cwd: p.cwd } : {}),
            originator: 'anywhereai-node',
          }).catch(() => ({ mirrored: false, indexedInSqlite: false }))
          mirroredForResume = res.mirrored
        }
        const batch = importCodexRollout(file, importOpts)
        return finish({ ...batch, ...(mirroredForResume ? { mirroredForResume: true } : {}) })
      }
    }

    const importNativeFallback = (): ImportedHistoryBatch | undefined => {
      const home = d?.homeDir ?? this.o.homeDir
      if (!home) return undefined
      const hit = findNativeAcpTranscriptFile(home, agent.id, p.engineRef, p.sourceStore)
      if (!hit) return undefined
      if (hit.kind === 'claude') return importClaudeTranscript(hit.file, importOpts)
      if (hit.kind === 'antigravity') return importAntigravityTranscript(hit.file, importOpts)
      if (hit.kind === 'gemini') return importGeminiTranscript(hit.file, importOpts)
      if (hit.kind === 'opencode-dir') return importOpenCodeStoreTranscript(hit.file, p.engineRef, importOpts)
      return importSimpleRoleJsonlTranscript(hit.file, importOpts)
    }

    // For agents with reliable on-disk transcript stores (Antigravity, CodeBuddy, Qwen, Qoder, Gemini,
    // OpenCode/2, Kilo, MiMo, Kimi, and Cursor JSONL), prefer fast lossless on-disk import first:
    // it preserves exact historical timestamps/metadata, avoids slow/flaky ACP `session/load` subprocesses,
    // and falls back cleanly to ACP `session/load` when no local transcript exists (e.g. Cursor ACP SQLite or DB-only).
    const PREFER_LOCAL_FIRST = new Set([
      'antigravity', 'codebuddy', 'qwen-code', 'qoder', 'gemini',
      'opencode', 'opencode2', 'kilo', 'mimo', 'kimi',
    ])
    const preferLocalFirst = PREFER_LOCAL_FIRST.has(agent.id) || (agent.id === 'cursor' && p.sourceStore !== 'cursor-acp')
    const hasUsableBatch = (batch: ImportedHistoryBatch | undefined): batch is ImportedHistoryBatch => Boolean(
      batch && (batch.events.length > 0 || ((p.afterSourceSeq ?? -1) >= 0 && (batch.totalMessages ?? 0) > 0)),
    )
    let triedLocalFallback = false
    if (preferLocalFirst) {
      triedLocalFallback = true
      const localBatch = importNativeFallback()
      if (hasUsableBatch(localBatch)) {
        return finish(localBatch)
      }
    }

    // 3. ACP adapter native `loadHistory` (via ACP `session/load`)
    if (typeof agent.adapter.loadHistory === 'function') {
      const batch = await agent.adapter.loadHistory(p.engineRef, {
        sessionId: p.sessionId,
        ...(p.cwd ? { cwd: p.cwd } : {}),
        ...(p.afterSourceSeq !== undefined ? { afterSourceSeq: p.afterSourceSeq } : {}),
        maxEvents: p.maxEvents,
        maxBytes: p.maxBytes,
      }).catch(() => undefined)
      if (hasUsableBatch(batch)) {
        return finish(batch)
      }
    }

    // 4. Universal on-disk transcript fallback across all native ACP stores
    if (!triedLocalFallback) {
      const fallback = importNativeFallback()
      if (fallback) return finish(fallback)
    }

    return finish({
      events: [],
      nextSourceSeq: Math.max(0, p.afterSourceSeq ?? 0),
      hasMore: false,
      truncated: false,
    })
  }

  /**
   * Read-only local disk probe of a native transcript/store (Claude JSONL, Codex rollout, Antigravity JSONL + SQLite,
   * Gemini, OpenCode) without spawning any CLI process. Used by `node.sessions.status` to distinguish a genuinely
   * running external turn from a finished (completed) or abnormally interrupted turn and recover any missed final reply.
   */
  private probeLocalTranscriptStatus(
    agent: AgentEntry | undefined,
    agentId: string | undefined,
    engineRef: string,
    sessionId: string,
  ): {
    inProgress: boolean
    externalState?: 'idle' | 'running' | 'waiting_user' | undefined
    workingMode?: 'monitoring' | undefined
    outcome?: 'completed' | 'aborted' | 'failed' | undefined
    endedAt?: number | undefined
    replyText?: string | undefined
    turnCount: number
    file?: string | undefined
  } | undefined {
    if (this.o.remoteDiscovery) return undefined
    const d = this.o.discovery
    const kind = agent?.adapter.kind ?? agentId ?? ''
    const id = agent?.id ?? agentId ?? ''
    const opts = { sessionId, engineRef, includeAll: true }
    let batch: ImportedHistoryBatch | undefined
    let file: string | undefined
    try {
      if ((kind === 'claude' || id === 'claude' || id === 'claude-acp') && d?.claude) {
        file = findClaudeTranscriptFile(d.claude, engineRef)
        if (file) batch = importClaudeTranscript(file, opts)
      }
      if (!batch && (kind === 'codex' || id === 'codex' || id === 'codex-acp')) {
        for (const root of [d?.codex, d?.codexDesktop].filter((r): r is string => Boolean(r))) {
          const hit = findCodexRolloutFile(root, engineRef)
          if (hit) {
            file = hit
            batch = importCodexRollout(hit, opts)
            break
          }
        }
      }
      if (!batch) {
        const home = d?.homeDir ?? this.o.homeDir
        if (home && id) {
          const hit = findNativeAcpTranscriptFile(home, id, engineRef)
          if (hit) {
            file = hit.file
            if (hit.kind === 'claude') batch = importClaudeTranscript(hit.file, opts)
            else if (hit.kind === 'antigravity') batch = importAntigravityTranscript(hit.file, opts)
            else if (hit.kind === 'gemini') batch = importGeminiTranscript(hit.file, opts)
            else if (hit.kind === 'opencode-dir') batch = importOpenCodeStoreTranscript(hit.file, engineRef, opts)
            else batch = importSimpleRoleJsonlTranscript(hit.file, opts)
          }
        }
      }
    } catch {
      return undefined
    }
    if (!batch) return undefined

    let turnCount = 0
    let lastOutcome: 'completed' | 'aborted' | 'failed' | undefined
    let lastEndedAt: number | undefined
    let tailText = ''
    for (const ev of batch.events) {
      if (Array.isArray(ev.agentPath) && ev.agentPath.length > 0) continue
      if (ev.kind === 'turn_started' || ev.kind === 'user_message' || ev.kind === 'tool_call_started') {
        tailText = ''
      } else if (ev.kind === 'text_delta' && typeof (ev as { text?: unknown }).text === 'string') {
        tailText += (ev as { text: string }).text
      } else if (ev.kind === 'message' && (ev as { role?: unknown }).role === 'agent' && typeof (ev as { text?: unknown }).text === 'string') {
        tailText = (ev as { text: string }).text
      } else if (ev.kind === 'turn_ended') {
        turnCount++
        const o = (ev as { outcome?: { kind?: unknown } }).outcome
        lastOutcome = o?.kind === 'aborted' ? 'aborted' : o?.kind === 'failed' ? 'failed' : 'completed'
        if (typeof ev.receivedAt === 'number' && Number.isFinite(ev.receivedAt) && ev.receivedAt > 0) {
          lastEndedAt = ev.receivedAt
        }
      }
    }
    const trimmedReply = tailText.trim()
    return {
      inProgress: batch.inProgress === true || batch.workingMode === 'monitoring',
      externalState: batch.externalState,
      ...(batch.workingMode ? { workingMode: batch.workingMode } : {}),
      ...(lastOutcome ? { outcome: lastOutcome } : {}),
      ...(lastEndedAt !== undefined ? { endedAt: lastEndedAt } : batch.lastAt !== undefined ? { endedAt: batch.lastAt } : {}),
      ...(trimmedReply ? { replyText: trimmedReply.slice(0, 32_000) } : {}),
      turnCount,
      ...(file ? { file } : {}),
    }
  }

  /**
   * Read-only authoritative status report for Hub reconnect/periodic reconciliation (`node.sessions.status`).
   * Checks outbox, live in-memory adapters, durable device digest ledger, and native on-disk transcripts.
   */
  async handleSessionsStatus(p: ParamsOf<'node.sessions.status'>): Promise<ResultOf<'node.sessions.status'>> {
    const statuses: SessionStatusReport[] = []
    for (const q of p.sessions) {
      const sid = q.sessionId
      const outboxPending = this.link.outbox.countForSession(sid)

      const r = this.recs.get(sid)
      let parsedAgentId = q.agentId ?? r?.meta.agentId
      let parsedEngineRef = q.engineRef ?? r?.meta.engineRef
      if ((!parsedAgentId || !parsedEngineRef) && sid.startsWith('dev:')) {
        const secondColon = sid.indexOf(':', 4)
        if (secondColon > 4 && secondColon < sid.length - 1) {
          parsedAgentId ??= sid.slice(4, secondColon)
          parsedEngineRef ??= sid.slice(secondColon + 1)
        }
      }
      const agent = parsedAgentId ? this.o.agents.find((a) => a.id === parsedAgentId) : r?.agent

      // Helper to read the latest durable turn captured on disk by DeviceNode's DigestLedger.
      const digestMatch = (): {
        outcome: 'completed' | 'aborted' | 'failed'
        endedAt: number
        replyText?: string
        turnCount: number
      } | undefined => {
        const entries = this.digest.forSession(sid)
        const last = entries[entries.length - 1]
        if (!last) return undefined
        const devTurnCount = this.digest.turnCount(sid)
        const newerByTurn = q.turnCount !== undefined && devTurnCount > q.turnCount
        const newerByTime = q.lastAt !== undefined && (last.endedAt ?? 0) >= q.lastAt - 5_000
        if (q.turnCount !== undefined && q.lastAt !== undefined && !newerByTurn && !newerByTime) return undefined
        const outcome: 'completed' | 'aborted' | 'failed' =
          last.outcome === 'done' ? 'completed' : last.outcome === 'failed' ? 'failed' : 'aborted'
        return {
          outcome,
          endedAt: last.endedAt ?? Date.now(),
          ...(last.replyText && last.replyText.trim() ? { replyText: last.replyText.trim().slice(0, 32_000) } : {}),
          turnCount: devTurnCount,
        }
      }

      // 1. Live in-memory adapter runtime is the primary authority when actively running or awaiting user input.
      if (r?.session !== undefined && r.session.state() !== 'closed') {
        const pend = r.session.pendingRequests()
        const st = r.session.state()
        const ref = r.session.engineRef() ?? parsedEngineRef
        if (pend > 0) {
          if (outboxPending > 0) void this.link.flush()
          statuses.push({
            sessionId: sid,
            state: 'waiting_user',
            source: 'runtime',
            pendingRequests: pend,
            ...(outboxPending > 0 ? { outboxPending } : {}),
            ...(ref ? { engineRef: ref } : {}),
          })
          continue
        }
        const activeTaskCount = r.gate.activeBackgroundCount()
        const gateMode = r.gate.workingMode()
        if (st === 'running' || r.gate.isHeld()) {
          if (outboxPending > 0) void this.link.flush()
          statuses.push({
            sessionId: sid,
            state: 'running',
            source: 'runtime',
            ...(gateMode ? { workingMode: gateMode } : {}),
            ...(activeTaskCount > 0 ? { activeTasks: activeTaskCount } : {}),
            ...(outboxPending > 0 ? { outboxPending } : {}),
            ...(ref ? { engineRef: ref } : {}),
          })
          continue
        }
        if (activeTaskCount > 0 || gateMode === 'monitoring') {
          if (outboxPending > 0) void this.link.flush()
          statuses.push({
            sessionId: sid,
            state: 'idle',
            source: 'runtime',
            ...(gateMode ? { workingMode: gateMode } : {}),
            ...(activeTaskCount > 0 ? { activeTasks: activeTaskCount } : {}),
            ...(outboxPending > 0 ? { outboxPending } : {}),
            ...(ref ? { engineRef: ref } : {}),
          })
          continue
        }
        // If runtime is idle while terminal events are still queued in outbox, wait for flush before reconciling —
        // unless the outbox flush for this session has been stalled while online beyond the grace window.
        if (outboxPending > 0) {
          void this.link.flush()
          const stallLimit = this.o.outboxFlushStallMs ?? OUTBOX_FLUSH_STALL_FALLBACK_MS
          if (this.link.outboxStalledMs(sid) < stallLimit) {
            statuses.push({
              sessionId: sid,
              state: 'flushing',
              source: 'outbox',
              outboxPending,
              ...(ref ? { engineRef: ref } : {}),
            })
            continue
          }
        }
        // Adapter is explicitly idle on device while Hub still thinks it is running/waiting!
        // Check both durable device digest and native on-disk transcript (picking whichever reflects the latest turn).
        const dm = digestMatch()
        const tx = ref ? this.probeLocalTranscriptStatus(agent, parsedAgentId, ref, sid) : undefined
        if (tx?.inProgress) {
          const extState: 'running' | 'waiting_user' = tx.externalState === 'waiting_user' ? 'waiting_user' : 'running'
          statuses.push({
            sessionId: sid,
            state: extState,
            source: 'external',
            ...(tx.workingMode ? { workingMode: tx.workingMode } : {}),
            ...(ref ? { engineRef: ref } : {}),
            hasExternalTranscript: true,
          })
          continue
        }
        const txNewer = Boolean(tx && !tx.inProgress && tx.outcome && (!dm || (tx.endedAt ?? 0) > dm.endedAt || (!dm.replyText && Boolean(tx.replyText))))
        if (txNewer && tx && tx.outcome) {
          statuses.push({
            sessionId: sid,
            state: 'idle',
            source: 'transcript',
            outcome: tx.outcome,
            ...(tx.endedAt !== undefined ? { endedAt: tx.endedAt } : {}),
            ...(tx.replyText ? { replyText: tx.replyText } : {}),
            digestTurnCount: tx.turnCount,
            ...(ref ? { engineRef: ref } : {}),
            hasExternalTranscript: true,
          })
          continue
        }
        if (dm) {
          statuses.push({
            sessionId: sid,
            state: 'idle',
            source: 'digest',
            outcome: dm.outcome,
            endedAt: dm.endedAt,
            ...(dm.replyText ? { replyText: dm.replyText } : {}),
            digestTurnCount: dm.turnCount,
            ...(ref ? { engineRef: ref } : {}),
          })
          continue
        }
        if (tx && !tx.inProgress && tx.outcome) {
          statuses.push({
            sessionId: sid,
            state: 'idle',
            source: 'transcript',
            outcome: tx.outcome,
            ...(tx.endedAt !== undefined ? { endedAt: tx.endedAt } : {}),
            ...(tx.replyText ? { replyText: tx.replyText } : {}),
            digestTurnCount: tx.turnCount,
            ...(ref ? { engineRef: ref } : {}),
            hasExternalTranscript: true,
          })
          continue
        }
        if (r.lastCrashExit) {
          statuses.push({
            sessionId: sid,
            state: 'idle',
            source: 'runtime',
            outcome: 'failed',
            reason: r.lastCrashExit.reason ?? `exit ${String(r.lastCrashExit.code ?? 'unknown')}`,
            endedAt: r.lastCrashExit.at,
            ...(ref ? { engineRef: ref } : {}),
          })
          continue
        }
        const idleTurnGraceMs = this.o.idleTurnGraceMs ?? IDLE_TURN_GRACE_MS
        if (
          r.gate.isTurnOpen()
          && r.lastEventAt !== undefined
          && idleTurnGraceMs > 0
          && Date.now() - r.lastEventAt < idleTurnGraceMs
        ) {
          statuses.push({
            sessionId: sid,
            state: 'running',
            source: 'runtime',
            ...(ref ? { engineRef: ref } : {}),
          })
          continue
        }
        statuses.push({
          sessionId: sid,
          state: 'idle',
          source: 'runtime',
          outcome: 'aborted',
          reason: 'runtime_idle_without_turn_end',
          ...(ref ? { engineRef: ref } : {}),
        })
        continue
      }

      // 2. Runtime is absent/closed, but outbox still has unflushed events (e.g. offline turn_ended): let it drain first,
      //    unless the outbox flush for this session has been stalled while online beyond the grace window.
      if (outboxPending > 0) {
        void this.link.flush()
        const stallLimit = this.o.outboxFlushStallMs ?? OUTBOX_FLUSH_STALL_FALLBACK_MS
        if (this.link.outboxStalledMs(sid) < stallLimit) {
          statuses.push({ sessionId: sid, state: 'flushing', source: 'outbox', outboxPending })
          continue
        }
      }

      // 2. No live adapter in memory: check native on-disk transcript (external apps, resumed sessions, post-restart).
      if (parsedEngineRef) {
        const tx = this.probeLocalTranscriptStatus(agent, parsedAgentId, parsedEngineRef, sid)
        if (tx) {
          if (tx.inProgress) {
            const extState: 'running' | 'waiting_user' = tx.externalState === 'waiting_user' ? 'waiting_user' : 'running'
            if (parsedAgentId) {
              const key = `${parsedAgentId}\u0000${parsedEngineRef}`
              const prev = this.activeExternalSessions.get(key)
              this.activeExternalSessions.set(key, {
                ...prev,
                meta: prev?.meta ?? r?.meta ?? {
                  id: sid,
                  agentId: parsedAgentId,
                  deviceId: this.localId,
                  title: '',
                  titleSource: 'default',
                  ...(q.cwd ? { cwd: q.cwd } : {}),
                  engineRef: parsedEngineRef,
                  state: extState,
                  startedBy: q.startedBy ?? 'device',
                  writes: false,
                  lastAt: tx.endedAt ?? Date.now(),
                },
                state: extState,
                lastAt: Math.max(prev?.lastAt ?? 0, tx.endedAt ?? 0) || Date.now(),
                ...(tx.file ? { file: tx.file } : {}),
              })
              this.reconcileActiveExternalWatchers()
            }
            statuses.push({
              sessionId: sid,
              state: extState,
              source: 'external',
              ...(tx.workingMode ? { workingMode: tx.workingMode } : {}),
              engineRef: parsedEngineRef,
              hasExternalTranscript: true,
            })
            continue
          }
          // Transcript is idle on disk: check digest too in case a newer live turn was captured there.
          const dm = digestMatch()
          if (dm && (tx.endedAt === undefined || dm.endedAt > tx.endedAt)) {
            statuses.push({
              sessionId: sid,
              state: 'idle',
              source: 'digest',
              outcome: dm.outcome,
              endedAt: dm.endedAt,
              ...(dm.replyText ? { replyText: dm.replyText } : {}),
              digestTurnCount: dm.turnCount,
              engineRef: parsedEngineRef,
              hasExternalTranscript: true,
            })
            continue
          }
          statuses.push({
            sessionId: sid,
            state: 'idle',
            source: 'transcript',
            outcome: tx.outcome ?? 'aborted',
            ...(tx.endedAt !== undefined ? { endedAt: tx.endedAt } : {}),
            ...(tx.replyText ? { replyText: tx.replyText } : {}),
            digestTurnCount: tx.turnCount,
            engineRef: parsedEngineRef,
            hasExternalTranscript: true,
          })
          continue
        }
        if (this.o.remoteDiscovery && q.startedBy === 'device') {
          const activeKey = parsedAgentId ? `${parsedAgentId}\u0000${parsedEngineRef}` : ''
          const activeEntry = activeKey ? this.activeExternalSessions.get(activeKey) : undefined
          statuses.push({
            sessionId: sid,
            state: activeEntry ? activeEntry.state : 'idle',
            source: 'external',
            ...(activeEntry ? {} : { outcome: 'unknown' as const }),
            engineRef: parsedEngineRef,
            hasExternalTranscript: true,
          })
          continue
        }
      }

      // 3. Check durable device digest ledger (e.g. DSH / live sessions whose turn finished before crash/disconnect).
      const dm = digestMatch()
      if (dm) {
        statuses.push({
          sessionId: sid,
          state: 'idle',
          source: 'digest',
          outcome: dm.outcome,
          endedAt: dm.endedAt,
          ...(dm.replyText ? { replyText: dm.replyText } : {}),
          digestTurnCount: dm.turnCount,
          ...(parsedEngineRef ? { engineRef: parsedEngineRef } : {}),
        })
        continue
      }

      // 4. Crash recorded on record or no active runtime exists on this device.
      if (r?.lastCrashExit) {
        statuses.push({
          sessionId: sid,
          state: 'idle',
          source: 'runtime',
          outcome: 'failed',
          reason: r.lastCrashExit.reason ?? `exit ${String(r.lastCrashExit.code ?? 'unknown')}`,
          endedAt: r.lastCrashExit.at,
          ...(parsedEngineRef ? { engineRef: parsedEngineRef } : {}),
        })
        continue
      }

      statuses.push({
        sessionId: sid,
        state: r ? 'idle' : 'missing',
        source: 'none',
        outcome: 'aborted',
        reason: 'no_active_runtime',
        ...(parsedEngineRef ? { engineRef: parsedEngineRef } : {}),
      })
    }
    return { statuses }
  }

  /** Ensure the device's configured default workspace directory exists on local disks (non-fatal if unwritable). */
  private ensureDefaultWorkspaceDir(): void {
    if (this.o.remoteFs) return
    const raw = this.o.locations.workspace.path
    if (!raw || raw.includes('\0')) return
    const expanded = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\') ? expandTilde(raw, this.o.homeDir) : raw
    if (!isAbsolute(expanded)) return
    if (existsSync(expanded)) return
    try {
      mkdirSync(expanded, { recursive: true })
    } catch (err) {
      this.o.log?.('warn', 'could not create default workspace directory', {
        path: expanded,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  /** True when `candidate` resolves to the device's own configured default workspace path. */
  private isDefaultWorkspaceCandidate(candidate: string): boolean {
    if (this.o.remoteFs) return false
    const rawDefault = this.o.locations.workspace.path
    if (!rawDefault || rawDefault.includes('\0')) return false
    const expCand = candidate === '~' || candidate.startsWith('~/') || candidate.startsWith('~\\')
      ? expandTilde(candidate, this.o.homeDir)
      : candidate
    const expDefault = rawDefault === '~' || rawDefault.startsWith('~/') || rawDefault.startsWith('~\\')
      ? expandTilde(rawDefault, this.o.homeDir)
      : rawDefault
    if (!isAbsolute(expCand) || !isAbsolute(expDefault)) return false
    const normCand = real(expCand)
    const normDefault = real(expDefault)
    return process.platform === 'win32'
      ? normCand.toLowerCase() === normDefault.toLowerCase()
      : normCand === normDefault
  }

  /** Workspace paths are local policy; the server supplies a path, never an executable. */
  private sessionCwd(candidate: string): string {
    if (candidate === '' || candidate.includes('\0')) {
      throw new ProtocolError('E_VALIDATION', 'an absolute working directory is required', { reason: 'invalid_working_dir', path: candidate } as never)
    }
    const isWin = process.platform === 'win32'
    const normalizedInput = normalizeWinDriveInput(candidate, isWin)
    const expanded = normalizedInput === '~' || normalizedInput.startsWith('~/') || normalizedInput.startsWith('~\\')
      ? expandTilde(normalizedInput, this.o.homeDir)
      : normalizedInput
    if (!isAbsolute(expanded)) {
      throw new ProtocolError('E_VALIDATION', 'an absolute working directory is required', { reason: 'invalid_working_dir', path: candidate } as never)
    }
    let cwd = normalizeWinDriveLetter(real(expanded), isWin)
    // Self-heal if the device's own default workspace (`~/AnywhereAI Workspace`) was never created or was removed.
    if (!existsSync(cwd) && this.isDefaultWorkspaceCandidate(candidate)) {
      try {
        mkdirSync(cwd, { recursive: true })
        cwd = normalizeWinDriveLetter(real(expanded), isWin)
      } catch (err) {
        this.o.log?.('warn', 'could not recreate default workspace directory', {
          path: cwd,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    let st
    try { st = statSync(cwd) }
    catch { throw new ProtocolError('E_VALIDATION', 'working directory does not exist', { reason: 'working_dir_not_found', path: candidate } as never) }
    if (!st.isDirectory()) {
      throw new ProtocolError('E_VALIDATION', 'working directory is not a directory', { reason: 'working_dir_not_directory', path: candidate } as never)
    }
    return cwd
  }

  /**
   * The device account's home directory, canonical.
   */
  private deviceHome(): string { return normalizeWinDriveLetter(real(this.o.homeDir), process.platform === 'win32') }

  /**
   * Validate one browsable device directory: absolute (or `~`/`~/...`), no `..` segment, and an existing directory.
   * Returns the canonical realpath so symlinks cannot hide nesting. Allows browsing from the filesystem root `/`
   * (or Windows drive root) down to any readable directory on the device.
   */
  private browseDir(candidate: string): string {
    if (candidate === '' || candidate.includes('\0')) {
      throw new ProtocolError('E_VALIDATION', 'an absolute directory path is required', { reason: 'invalid_working_dir', path: candidate } as never)
    }
    const isWin = process.platform === 'win32'
    const normalizedInput = normalizeWinDriveInput(candidate, isWin)
    const expanded = normalizedInput === '~' || normalizedInput.startsWith('~/') || normalizedInput.startsWith('~\\')
      ? expandTilde(normalizedInput, this.o.homeDir)
      : normalizedInput
    if (!isAbsolute(expanded)) {
      throw new ProtocolError('E_VALIDATION', 'an absolute directory path is required', { reason: 'invalid_working_dir', path: candidate } as never)
    }
    // POSIX allows a backslash in a name, so `..` is only a segment where the platform actually separates.
    const segments = isWin ? expanded.split(/[\\/]+/) : expanded.split('/')
    if (segments.includes('..')) {
      throw new ProtocolError('E_VALIDATION', "a directory path must not contain '..'", { reason: 'invalid_working_dir', path: candidate } as never)
    }
    let target = normalizeWinDriveLetter(real(expanded), isWin)
    if (!existsSync(target) && this.isDefaultWorkspaceCandidate(candidate)) {
      try {
        mkdirSync(target, { recursive: true })
        target = normalizeWinDriveLetter(real(expanded), isWin)
      } catch { /* fall through to statSync error below */ }
    }
    let st
    try { st = statSync(target) } catch { throw new ProtocolError('E_VALIDATION', 'directory does not exist', { reason: 'working_dir_not_found', path: candidate } as never) }
    if (!st.isDirectory()) throw new ProtocolError('E_VALIDATION', 'not a directory', { reason: 'working_dir_not_directory', path: candidate } as never)
    return target
  }

  /**
   * The directories one level below `target`: a workspace is a directory, so files never participate. Dot
   * directories are hidden unless asked for, symlinks are listed by the directory they actually open, duplicate
   * canonical targets (such as Windows legacy NTFS junctions pointing to sibling real folders) are deduplicated
   * preferring the real directory, and the level is name-sorted case-insensitively and bounded.
   */
  private listWorkspaceDirs(target: string, showHidden: boolean): Array<{ name: string; path: string; hidden?: true }> {
    let entries: Dirent[]
    try { entries = readdirSync(target, { withFileTypes: true }) } catch { throw new ProtocolError('E_FORBIDDEN', 'this directory is not readable') }
    const isWin = process.platform === 'win32'
    const rawDirs: RawWorkspaceDirEntry[] = []
    for (const e of entries) {
      const hidden = e.name.startsWith('.')
      if (hidden && !showHidden) continue
      const path = join(target, e.name)
      // Never emit a row the protocol's field bounds would refuse.
      if (e.name.length > 500 || path.length > 4_096) continue
      const isSymlink = e.isSymbolicLink()
      let isDir = e.isDirectory()
      if (!isDir && isSymlink) { try { isDir = statSync(path).isDirectory() } catch { continue } } // broken/cyclic/unreadable link: not enterable
      if (!isDir) continue
      let resolved = path
      if (isSymlink) {
        try { resolved = real(path) } catch { continue }
      }
      resolved = normalizeWinDriveLetter(resolved, isWin)
      if (resolved.length > 4_096) continue
      rawDirs.push({ name: e.name, path: resolved, ...(hidden ? { hidden: true as const } : {}), isSymlink })
    }
    return dedupeWorkspaceDirEntries(rawDirs, isWin, WORKSPACE_BROWSE_LIMIT)
  }

  /** Breadcrumb chain from the filesystem root down to `target`. */
  private workspaceCrumbs(target: string): Array<{ name: string; path: string }> {
    return workspaceCrumbsFor(target, process.platform === 'win32', WORKSPACE_CRUMBS_LIMIT)
  }

  /**
   * The directory one level up: on Windows a drive/UNC root steps up to `WORKSPACE_DRIVES_ROOT`;
   * on POSIX `/` has no parent (`undefined`).
   */
  private workspaceParent(target: string): string | undefined {
    return workspaceParentFor(target, process.platform === 'win32')
  }

  private rememberWorkspace(cwd: string, permissionMode: 'read' | 'write' | 'full'): void {
    const isWin = process.platform === 'win32'
    const canonicalCwd = normalizeWinDriveLetter(cwd, isWin)
    const cwdKey = canonicalWorkspacePathKey(canonicalCwd, isWin)
    this.workspace = {
      permissionMode,
      recentProjects: [
        canonicalCwd,
        ...this.workspace.recentProjects.filter((p) => canonicalWorkspacePathKey(p, isWin) !== cwdKey),
      ].slice(0, 20),
    }
    writeFileAtomic(this.workspaceFile, JSON.stringify(this.workspace))
    this.agentDecls = this.agentDecls.map(a => ({ ...a, defaultPermission: this.o.agents.find(x => x.id === a.id)?.defaultPermission ?? permissionMode }))
    this.revision++
    void this.pushNodeUpdate()
  }

  private recordApplied(agentId: string, patch: { model?: string | null | undefined; effort?: string | null | undefined }): void {
    if (patch.model === undefined && patch.effort === undefined) return
    const prev = this.applied.get(agentId) ?? {}
    const nextModel = patch.model === undefined ? prev.model : (patch.model ?? undefined)
    const nextEffort = patch.effort === undefined
      ? (patch.model !== undefined && patch.model !== prev.model ? undefined : prev.effort)
      : (patch.effort ?? undefined)
    if (nextModel === undefined && nextEffort === undefined) {
      this.applied.delete(agentId)
    } else {
      this.applied.set(agentId, { ...(nextModel !== undefined ? { model: nextModel } : {}), ...(nextEffort !== undefined ? { effort: nextEffort } : {}) })
    }
    this.catalogCache.delete(agentId)
    writeFileAtomic(this.appliedPrefsFile, JSON.stringify({ version: 1, applied: Object.fromEntries(this.applied) }))
    if (nextModel !== undefined) {
      let declChanged = false
      this.agentDecls = this.agentDecls.map((d) => {
        if (d.id !== agentId || d.engine.model === nextModel) return d
        declChanged = true
        return { ...d, engine: { ...d.engine, model: nextModel } }
      })
      if (declChanged) {
        this.revision++
        void this.pushNodeUpdate()
      }
    }
  }

  // ── lifecycle ───────────────────────────────────────────────────────────────────────────────────────────────────
  private discoveryIntervalMs(): number {
    if (this.o.discoveryIntervalMs !== undefined) return this.o.discoveryIntervalMs
    return this.o.remoteDiscovery ? 30_000 : 10_000
  }

  private scheduleDebouncedExternalSync(delayMs = 800): void {
    if (this.o.discovery === undefined || this.o.discovery.autoSync !== true || this.discoveryIntervalMs() <= 0) return
    if (this.link.state() !== 'online') return
    if (this.fsWatchDebounceTimer !== undefined) return
    this.fsWatchDebounceTimer = setTimeout(() => {
      this.fsWatchDebounceTimer = undefined
      void this.syncDiscovered()
    }, delayMs)
    this.fsWatchDebounceTimer.unref()
  }

  private startLocalStoreWatchers(): void {
    if (this.o.remoteDiscovery || this.o.discovery === undefined || this.o.discovery.autoSync !== true || this.discoveryIntervalMs() <= 0) return
    const d = this.o.discovery
    const home = d.homeDir ?? this.o.homeDir
    const dirs = new Set<string>()
    if (home) {
      dirs.add(join(home, '.gemini', 'antigravity'))
      dirs.add(join(home, '.gemini', 'antigravity-cli'))
    }
    if (d.codex) dirs.add(d.codex)
    if (d.codexDesktop) dirs.add(d.codexDesktop)
    for (const dir of dirs) {
      if (this.storeWatchers.has(dir) || !existsSync(dir)) continue
      try {
        const w = watch(dir, { persistent: false }, (_event, filename) => {
          if (isRelevantLocalStoreWatchFile(typeof filename === 'string' ? filename : undefined)) {
            this.scheduleDebouncedExternalSync(800)
          }
        })
        w.on('error', () => {
          try { w.close() } catch { /* ignore */ }
          this.storeWatchers.delete(dir)
        })
        this.storeWatchers.set(dir, w)
      } catch { /* best-effort; interval reconciliation remains active */ }
    }
  }

  private reconcileActiveExternalWatchers(): void {
    const timersEnabled = this.o.discovery !== undefined && this.o.discovery.autoSync === true && this.discoveryIntervalMs() > 0
    if (!timersEnabled || this.activeExternalSessions.size === 0) {
      if (this.activeScanTimer !== undefined) {
        clearInterval(this.activeScanTimer)
        this.activeScanTimer = undefined
      }
      for (const w of this.activeFileWatchers.values()) {
        try { w.close() } catch { /* ignore */ }
      }
      this.activeFileWatchers.clear()
      return
    }
    if (this.activeScanTimer === undefined) {
      const fastMs = this.o.remoteDiscovery ? 8_000 : 2_500
      this.activeScanTimer = setInterval(() => { void this.syncDiscovered() }, fastMs)
      this.activeScanTimer.unref()
    }
    if (this.o.remoteDiscovery) return
    const wantedFiles = new Set<string>()
    for (const entry of this.activeExternalSessions.values()) {
      if (entry.file && existsSync(entry.file)) wantedFiles.add(entry.file)
    }
    for (const [f, w] of this.activeFileWatchers) {
      if (!wantedFiles.has(f)) {
        try { w.close() } catch { /* ignore */ }
        this.activeFileWatchers.delete(f)
      }
    }
    for (const f of wantedFiles) {
      if (this.activeFileWatchers.has(f)) continue
      try {
        const w = watch(f, { persistent: false }, () => { this.scheduleDebouncedExternalSync(800) })
        w.on('error', () => {
          try { w.close() } catch { /* ignore */ }
          this.activeFileWatchers.delete(f)
        })
        this.activeFileWatchers.set(f, w)
      } catch { /* fallback to fast reconciliation timer */ }
    }
  }

  private stopExternalWatchers(): void {
    clearInterval(this.scanTimer); this.scanTimer = undefined
    clearInterval(this.activeScanTimer); this.activeScanTimer = undefined
    clearTimeout(this.fsWatchDebounceTimer); this.fsWatchDebounceTimer = undefined
    for (const w of this.storeWatchers.values()) { try { w.close() } catch { /* ignore */ } }
    this.storeWatchers.clear()
    for (const w of this.activeFileWatchers.values()) { try { w.close() } catch { /* ignore */ } }
    this.activeFileWatchers.clear()
    this.activeExternalSessions.clear()
    this.pendingExternalSyncs.clear()
  }

  private nowMs(): number {
    return this.o.now ? this.o.now() : Date.now()
  }

  private externalSyncRetryDelayMs(attempts: number): number {
    const base = Math.max(1, this.o.externalSyncRetryBaseMs ?? DEFAULT_EXTERNAL_SYNC_RETRY_BASE_MS)
    const cap = Math.max(base, this.o.externalSyncRetryMaxMs ?? DEFAULT_EXTERNAL_SYNC_RETRY_MAX_MS)
    const exp = Math.min(20, Math.max(0, attempts - 1))
    return Math.min(cap, base * (2 ** exp))
  }

  /**
   * Mark an imported external (`startedBy === 'device'`) session as taken over by a live platform turn.
   * Once taken over, Hub skips automatic `import:<engineRef>` syncing to avoid duplicating live turns;
   * advancing the baseline watermark on root `turn_ended` and persisting `liveTakenOver` stops infinite
   * `core.sessions.sync` retry loops while preserving explicit manual `POST /sessions/:id/sync-external`.
   */
  private markExternalSessionLiveTakenOver(r: Rec, advanceWatermark: boolean): void {
    const newlyTakenOver = r.liveTakenOver !== true
    if (newlyTakenOver) {
      r.liveTakenOver = true
      this.persist()
    }
    if (r.meta.engineRef) {
      const extKey = `${r.meta.agentId}\u0000${r.meta.engineRef}`
      this.pendingExternalSyncs.delete(extKey)
      if (this.activeExternalSessions.delete(extKey)) {
        this.reconcileActiveExternalWatchers()
      }
      if (advanceWatermark) {
        this.discoveryBaseline.markImported(
          r.meta.agentId,
          r.meta.engineRef,
          Math.max(r.meta.lastAt ?? 0, this.nowMs()),
        )
      }
    }
  }

  async start(): Promise<void> {
    this.stopped = false
    const epoch = ++this.startEpoch
    // Reap any orphaned provider process groups left behind by a previous crashed boot (Orca ownership journal).
    await this.ownership.recoverOrphans().then(({ swept }) => {
      if (swept > 0) this.o.log?.('warn', 'reaped orphaned provider process groups from previous boot', { swept })
    }).catch(() => undefined)
    // Fast initial declaration (`detect()` only) so `link.start()` connects immediately instead of blocking
    // `core.hello` behind 10–25s CLI cold-start capability/catalog probes. Slow probes run in the background
    // right after `link.start()` and push updates via `core.node.update`.
    await this.refreshAgents({ eagerOpen: false, fast: true })
    for (const r of this.recs.values()) {
      if (r.agent.eagerResume && !r.meta.worker) {
        await this.ensureOpen(r).catch((err) => {
          this.o.log?.('warn', 'eagerResume failed on startup', { sessionId: r.meta.id, agentId: r.meta.agentId, error: err instanceof Error ? err.message : String(err) })
        })
      }
    }
    this.link.start()
    this.enrichAgentsInBackground(epoch)
    const interval = this.discoveryIntervalMs()
    if (this.o.discovery && this.o.discovery.autoSync === true && interval > 0) {
      this.scanTimer = setInterval(() => { void this.syncDiscovered() }, interval)
      this.scanTimer.unref()
      this.startLocalStoreWatchers()
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.startEpoch++
    this.catalogInFlight.clear()
    this.clearAgentCapabilityListeners()
    this.stopExternalWatchers()
    this.clearAllQueueFlushTimers()
    clearInterval(this.authRecheckTimer)
    this.authRecheckTimer = undefined
    clearTimeout(this.leaseTimer)
    this.leaseTimer = undefined
    clearTimeout(this.terminalCloseTimer)
    this.terminalCloseTimer = undefined
    this.localSources.stop()
    this.gitVerbs.dispose()
    await this.terminals.closeAll()
    // Close active running sessions concurrently BEFORE detaching `r.off` and stopping the link so terminal `turn_ended(aborted)`
    // events are durably persisted into `outbox.jsonl` (and flushed best-effort before socket close).
    let hadActive = false
    const activeCloseTasks: Promise<void>[] = []
    for (const r of this.recs.values()) {
      if (r.session !== undefined && (r.session.state() === 'running' || r.gate.isHeld())) {
        hadActive = true
        activeCloseTasks.push(
          r.session.close()
            .catch(() => undefined)
            .finally(() => { r.gate.settleAborted(true); r.gate.dispose() }),
        )
      } else {
        r.gate.dispose()
      }
    }
    if (activeCloseTasks.length > 0) await Promise.allSettled(activeCloseTasks)
    this.flushAllCoalescedDeltas()
    if (hadActive && this.link.state() === 'online' && this.link.outbox.size() > 0) {
      await Promise.race([
        this.link.flush().catch(() => undefined),
        new Promise<void>((resolve) => { const t = setTimeout(resolve, 1_500); t.unref?.() }),
      ])
    }
    await this.link.stop()
    await Promise.allSettled(
      [...this.recs.values()].map(async (r) => {
        r.pendingDeferredWriteLease = false
        r.off?.()
        await r.session?.close().catch(() => undefined)
      }),
    )
    await Promise.allSettled(this.o.agents.map((a) => a.adapter.dispose().catch(() => undefined)))
  }

  /** Wake the underlying hub WebSocket after OS sleep/resume or network change. */
  wake(opts?: { force?: boolean }): void {
    this.link.kick(opts)
    try { this.o.onWake?.() } catch { /* ignore */ }
  }

  private onLinkState(s: LinkState): void {
    if (s === 'revoked' || s === 'stopped') {
      clearTimeout(this.terminalCloseTimer)
      this.terminalCloseTimer = undefined
      void this.terminals.closeAll()
    } else if (s === 'backoff') {
      if (this.terminalCloseTimer === undefined) {
        const graceMs = this.o.terminalDisconnectGraceMs ?? 60_000
        if (graceMs <= 0) {
          void this.terminals.closeAll()
        } else {
          this.terminalCloseTimer = setTimeout(() => {
            this.terminalCloseTimer = undefined
            if (this.link.state() !== 'online') void this.terminals.closeAll()
          }, graceMs)
          this.terminalCloseTimer.unref?.()
        }
      }
    } else if (s === 'online') {
      clearTimeout(this.terminalCloseTimer)
      this.terminalCloseTimer = undefined
    }
    this.syncAuthRecheckTimer()
    if (s === 'online') {
      this.offlineSince = undefined
      this.staleLeasesExpired = false
      clearTimeout(this.leaseTimer)
      this.leaseTimer = undefined
      try { this.o.onWake?.() } catch { /* ignore */ }
      for (const r of this.recs.values()) this.pushQueue(r, true)
      if (this.dirtyMetaSessions.size > 0) {
        for (const sid of [...this.dirtyMetaSessions]) {
          const rec = this.recs.get(sid)
          if (rec && rec.meta.state !== 'archived') this.syncSessionMeta(rec)
          else this.dirtyMetaSessions.delete(sid)
        }
      }
      // Flush any agent capability/model enrichment that completed while `core.hello` was in-flight.
      if (this.nodeUpdatePending) {
        void this.pushNodeUpdate({ bumpRevision: true })
      }
      // Force-republish current active/idle presence on reconnect so transitions that happened while offline reach the hub immediately.
      // On initial connect, `node.hello` already carries the authoritative initial presence; seed from what `buildHello()` sent and only
      // notify if `agentWorkActive()` changed while the handshake was in flight.
      if (this.hadInitialOnline) {
        this.lastPresenceActive = undefined
        this.maybePresence()
      } else {
        this.hadInitialOnline = true
        this.lastPresenceActive = this.lastHelloPresenceActive ?? this.agentWorkActive()
        this.maybePresence()
      }
      if (this.o.discovery && this.o.discovery.autoSync === true) void this.syncDiscovered()
    } else if (this.offlineSince === undefined && s !== 'idle') {
      this.offlineSince = Date.now()
      clearTimeout(this.leaseTimer)
      this.leaseTimer = setTimeout(() => { this.releaseStaleLeases() }, this.o.leaseDisconnectMs ?? 30 * 60_000)
      this.leaseTimer.unref()
    }
  }

  /** Disconnect-timeout: leases of sessions that are not running are released (a running or held monitored turn keeps its lease until it ends). */
  releaseStaleLeases(): number {
    this.leaseTimer = undefined
    this.staleLeasesExpired = true
    let n = 0
    for (const r of this.recs.values()) {
      if ((r.meta.writes || r.pendingDeferredWriteLease) && r.session?.state() !== 'running' && !r.gate.isHeld()) {
        n += this.leases.releaseBySession(r.meta.id)
        r.meta.writes = false
        r.pendingDeferredWriteLease = false
      }
    }
    // Also reclaim orphan leases whose session was never created (failed/timed-out open) or is already archived.
    const orphanSessions = new Set<string>()
    for (const lease of this.leases.all()) {
      const rec = this.recs.get(lease.sessionId)
      if (rec === undefined || rec.meta.state === 'archived') orphanSessions.add(lease.sessionId)
    }
    for (const sid of orphanSessions) n += this.leases.releaseBySession(sid)
    if (n > 0) this.o.log?.('warn', 'leases released after disconnect timeout', { n })
    this.persist()
    return n
  }

  // ── discovery ───────────────────────────────────────────────────────────────────────────────────────────────────
  discover(opts: { maxFiles?: number; maxPerAgent?: number; includeBackgroundPlugins?: boolean } = {}): DiscoveredSession[] {
    const d = this.o.discovery
    if (d === undefined) return []
    const out: DiscoveredSession[] = []
    const hasClaude = this.o.agents.some((a) => a.adapter.kind === 'claude' || a.id === 'claude' || a.id === 'claude-acp')
    if (d.claude && hasClaude) {
      out.push(...scanClaudeSessions({
        root: d.claude,
        ...(opts.maxFiles !== undefined ? { maxFiles: opts.maxFiles } : {}),
        ...(opts.includeBackgroundPlugins !== undefined ? { includeBackgroundPlugins: opts.includeBackgroundPlugins } : {}),
      }))
    }
    const hasCodex = this.o.agents.some((a) => a.adapter.kind === 'codex' || a.id === 'codex' || a.id === 'codex-acp')
    if (hasCodex) {
      const codexSeen = new Set<string>()
      for (const root of [d.codex, d.codexDesktop].filter((r): r is string => Boolean(r))) {
        for (const s of scanCodexSessions({ root, ...(opts.maxFiles !== undefined ? { maxFiles: opts.maxFiles } : {}) })) {
          if (codexSeen.has(s.engineRef)) continue
          codexSeen.add(s.engineRef)
          out.push(s)
        }
      }
    }
    const scanHome = d.homeDir ?? this.o.homeDir
    if (scanHome && !this.o.remoteDiscovery) {
      for (const s of scanNativeAcpStores(scanHome, { maxPerAgent: opts.maxPerAgent ?? 50 })) {
        const hasAgent = this.o.agents.some((a) => a.id === s.engine || a.adapter.kind === s.engine || a.adapter.kind === `acp:${s.engine}`)
        if (hasAgent) out.push(s)
      }
    }
    return out
  }

  /**
   * Find one discovered session by engineRef. For Claude/Codex the single transcript is located and parsed directly;
   * a full `discover()` re-reads every store (up to 5k files, more than the parse cache holds) just to find one entry.
   * `engine` is the store implied by the requesting agent; other engines (ACP stores, sub-agent refs) use the full scan.
   */
  private discoverRef(engineRef: string, engine: 'claude' | 'codex' | undefined, match: (s: DiscoveredSession) => boolean = () => true): DiscoveredSession | undefined {
    const d = this.o.discovery
    if (d === undefined) return undefined
    if (engine !== undefined && !engineRef.includes(':')) {
      const roots = engine === 'claude' ? [d.claude] : [d.codex, d.codexDesktop]
      for (const root of roots) {
        if (!root) continue
        const file = engine === 'claude' ? findClaudeTranscriptFile(root, engineRef) : findCodexRolloutFile(root, engineRef)
        if (file === undefined) continue
        const found = (engine === 'claude' ? scanClaudeSessions({ root, files: [file] }) : scanCodexSessions({ root, files: [file] }))
          .find((s) => s.engineRef === engineRef)
        if (found !== undefined) return match(found) ? found : undefined
      }
    }
    return this.discover({ includeBackgroundPlugins: true }).find((s) => s.engineRef === engineRef && match(s))
  }

  /** engineRef → located transcript file for imported external sessions, so each sync pass skips the store walk. */
  private importedFileCache = new Map<string, string>()

  /**
   * Discovery limited to already-imported Claude/Codex sessions: each transcript is located once (then cached) and
   * re-parsed only when its (mtime, size, ino) changes. Returns undefined when some imported session lives in a store
   * this cannot open directly (ACP stores, sub-agent refs), so the caller falls back to the full `discover()`.
   */
  private discoverImported(recs: Rec[]): DiscoveredSession[] | undefined {
    const d = this.o.discovery
    if (d === undefined) return []
    const out: DiscoveredSession[] = []
    const seen = new Set<string>()
    const live = new Set<string>()
    for (const r of recs) {
      const ref = r.meta.engineRef
      if (!ref) continue
      const engine = this.discoveryEngineOf(r.meta.agentId, r.agent)
      if (engine === undefined || ref.includes(':')) return undefined
      if (seen.has(`${engine}\u0000${ref}`)) continue
      seen.add(`${engine}\u0000${ref}`)
      const roots = (engine === 'claude' ? [d.claude] : [d.codex, d.codexDesktop]).filter((x): x is string => Boolean(x))
      for (const root of roots) {
        const cacheKey = `${root}\u0000${ref}`
        live.add(cacheKey)
        let file = this.importedFileCache.get(cacheKey)
        if (file !== undefined && !existsSync(file)) { this.importedFileCache.delete(cacheKey); file = undefined }
        if (file === undefined) {
          file = engine === 'claude' ? findClaudeTranscriptFile(root, ref) : findCodexRolloutFile(root, ref)
          if (file === undefined) continue
          this.importedFileCache.set(cacheKey, file)
        }
        const found = (engine === 'claude' ? scanClaudeSessions({ root, files: [file] }) : scanCodexSessions({ root, files: [file] }))
          .find((x) => x.engineRef === ref)
        if (found !== undefined) { out.push(found); break }
      }
    }
    for (const k of this.importedFileCache.keys()) if (!live.has(k)) this.importedFileCache.delete(k)
    return out
  }

  /** Native transcript store an agent's sessions live in, when it is one `discoverRef` can open directly. */
  private discoveryEngineOf(agentId: string, agent?: AgentEntry): 'claude' | 'codex' | undefined {
    const kind = agent?.adapter.kind
    if (agentId === 'claude' || agentId === 'claude-acp' || kind === 'claude' || kind === 'acp:claude-acp') return 'claude'
    if (agentId === 'codex' || agentId === 'codex-acp' || kind === 'codex' || kind === 'acp:codex-acp') return 'codex'
    return undefined
  }

  private resolveDiscoveredAgentIds(engine: string): string[] {
    const ids: string[] = []
    for (const a of this.o.agents) {
      if (a.id === engine || a.adapter.kind === engine || a.adapter.kind === `acp:${engine}`) {
        ids.push(a.id)
      }
    }
    if (engine === 'claude' && this.o.agents.some((a) => a.id === 'claude-acp' || a.adapter.kind === 'acp:claude-acp') && !ids.includes('claude-acp')) {
      const acp = this.o.agents.find((a) => a.id === 'claude-acp' || a.adapter.kind === 'acp:claude-acp')
      if (acp) ids.push(acp.id)
    }
    if (engine === 'codex' && this.o.agents.some((a) => a.id === 'codex-acp' || a.adapter.kind === 'acp:codex-acp') && !ids.includes('codex-acp')) {
      const acp = this.o.agents.find((a) => a.id === 'codex-acp' || a.adapter.kind === 'acp:codex-acp')
      if (acp) ids.push(acp.id)
    }
    return ids.length > 0 ? ids : [engine]
  }

  private resolveDiscoveredAgentId(engine: string): string {
    return this.resolveDiscoveredAgentIds(engine)[0] ?? engine
  }

  private metaOfDiscovered(s: DiscoveredSession, explicitAgentId?: string): SessionMeta {
    const agentId = explicitAgentId ?? this.resolveDiscoveredAgentId(s.engine)
    const state = s.externalState === 'running' ? 'running' : s.externalState === 'waiting_user' ? 'waiting_user' : 'idle'
    return {
      id: `dev:${agentId}:${s.engineRef}`, agentId, deviceId: this.localId, title: s.title, titleSource: 'engine', ...(s.cwd ? { cwd: s.cwd } : {}), engineRef: s.engineRef,
      state, ...(s.workingMode ? { workingMode: s.workingMode } : {}), startedBy: 'device', writes: false, ...(s.lastAt ? { lastAt: s.lastAt } : {}), ...(s.createdAt ? { createdAt: s.createdAt } : {}),
      ...(s.parentEngineRef ? { parentSessionId: `dev:${agentId}:${s.parentEngineRef}` } : {}),
    }
  }

  /** Discovered CLI/desktop sessions that the platform does not already own (resume lineage prevents re-announcing a resumed copy). */
  discoveredMetas(): SessionMeta[] {
    return this.discover().filter((s) => !this.lineage.isKnown(s.engineRef)).map((s) => this.metaOfDiscovered(s))
  }

  async syncDiscovered(): Promise<number> {
    if (this.o.discovery === undefined || this.o.discovery.autoSync !== true || this.link.state() !== 'online') return 0
    if (this.syncDiscoveredRunning) {
      this.syncDiscoveredPending = true
      return 0
    }
    this.syncDiscoveredRunning = true
    let totalSynced = 0
    try {
      do {
        this.syncDiscoveredPending = false
        totalSynced += await this.runSyncDiscoveredPass()
      } while (this.syncDiscoveredPending && this.link.state() === 'online')
    } finally {
      this.syncDiscoveredRunning = false
    }
    return totalSynced
  }

  /**
   * Opt-in incremental sync for ALREADY MANUALLY IMPORTED external sessions (`this.recs` with `startedBy === 'device'`).
   * Strict manual-import-only guarantee: NEVER discovers, fabricates, or pushes any unimported external session.
   */
  private async runSyncDiscoveredPass(): Promise<number> {
    if (this.o.discovery === undefined || this.o.discovery.autoSync !== true || this.link.state() !== 'online') return 0

    const activeRecByRef = new Map<string, Rec>()
    for (const r of this.recs.values()) {
      if (r.meta.startedBy === 'device' && r.meta.state !== 'archived' && r.meta.engineRef && r.liveTakenOver !== true) {
        activeRecByRef.set(`${r.meta.agentId}\u0000${r.meta.engineRef}`, r)
      }
    }
    // Zero manually imported active external sessions -> do ZERO background disk/SSH scanning and ZERO syncs.
    if (activeRecByRef.size === 0) {
      if (this.activeExternalSessions.size > 0) this.activeExternalSessions.clear()
      if (this.pendingExternalSyncs.size > 0) this.pendingExternalSyncs.clear()
      this.reconcileActiveExternalWatchers()
      return 0
    }
    for (const key of [...this.pendingExternalSyncs.keys()]) {
      if (!activeRecByRef.has(key)) this.pendingExternalSyncs.delete(key)
    }

    const allDiscovered: SessionMeta[] = []
    const discoveredByKey = new Map<string, SessionMeta>()
    const fileByKey = new Map<string, string>()
    const collect = (m: SessionMeta, file?: string): void => {
      if (!m.engineRef) return
      const key = `${m.agentId}\u0000${m.engineRef}`
      if (!activeRecByRef.has(key) || discoveredByKey.has(key)) return
      discoveredByKey.set(key, m)
      if (file) fileByKey.set(key, file)
      this.discoveredMetaCache.set(m.id, m)
      allDiscovered.push(m)
    }

    if (this.o.remoteDiscovery) {
      let remote: ResultOf<'node.session.discover'>['sessions']
      try {
        remote = await this.o.remoteDiscovery.discover({ limit: 300 })
      } catch {
        return 0
      }
      for (const s of remote) {
        const state = s.externalState === 'running' ? 'running' : s.externalState === 'waiting_user' ? 'waiting_user' : 'idle'
        collect({
          id: `dev:${s.agentId}:${s.engineRef}`,
          agentId: s.agentId,
          deviceId: this.localId,
          title: s.title,
          titleSource: 'engine',
          ...(s.cwd ? { cwd: s.cwd } : {}),
          ...(s.model ? { model: s.model } : {}),
          engineRef: s.engineRef,
          state,
          ...(s.workingMode ? { workingMode: s.workingMode } : {}),
          startedBy: 'device',
          writes: false,
          ...(s.lastAt ? { lastAt: s.lastAt } : {}),
          ...(s.createdAt ? { createdAt: s.createdAt } : {}),
        })
      }
    } else {
      const d = this.o.discovery
      const codexAgentIds = [...new Set([...activeRecByRef.values()]
        .filter((r) => r.agent.adapter.kind === 'codex' || r.agent.id === 'codex' || r.agent.id === 'codex-acp')
        .map((r) => r.meta.agentId))]
      if (codexAgentIds.length > 0 && (d?.codexDesktop || d?.codex)) {
        for (const root of [...new Set([d.codexDesktop, d.codex].filter((x): x is string => Boolean(x)))]) {
          const list = await listCodexStoreSessions({ root, sourceStore: 'codex', sourceLabel: 'Codex', limit: 300 }).catch(() => [])
          for (const codexAgentId of codexAgentIds) {
            for (const s of list) {
              if (s.isSubagent) continue
              const state = s.externalState === 'running' ? 'running' : s.externalState === 'waiting_user' ? 'waiting_user' : 'idle'
              collect({
                id: `dev:${codexAgentId}:${s.engineRef}`,
                agentId: codexAgentId,
                deviceId: this.localId,
                title: s.title,
                titleSource: 'engine',
                ...(s.cwd ? { cwd: s.cwd } : {}),
                ...(s.model ? { model: s.model } : {}),
                engineRef: s.engineRef,
                state,
                startedBy: 'device',
                writes: false,
                ...(s.lastAt ? { lastAt: s.lastAt } : {}),
                ...(s.createdAt ? { createdAt: s.createdAt } : {}),
              }, s.file || undefined)
            }
          }
        }
      }
      const scanned = this.discoverImported([...activeRecByRef.values()]) ?? this.discover({ maxFiles: 500, maxPerAgent: 200, includeBackgroundPlugins: true })
      for (const s of scanned) {
        for (const aid of this.resolveDiscoveredAgentIds(s.engine)) {
          if (!activeRecByRef.has(`${aid}\u0000${s.engineRef}`)) continue
          collect(this.metaOfDiscovered(s, aid), s.file || undefined)
        }
      }
    }

    const byAgent = new Map<string, {
      sessions: SessionMeta[]
      baselineItems: Array<{ agentId: string; engineRef: string; lastAt?: number; createdAt?: number }>
      cwdUpdates: Array<{ rec: Rec; cwd: string } | undefined>
      retryHints: Array<{ trackRetry: boolean; resetBackoff: boolean }>
      queuedKeys: Set<string>
    }>()
    const queueForSync = (
      m: SessionMeta,
      baselineItem: { agentId: string; engineRef: string; lastAt?: number; createdAt?: number },
      cwdUpdate?: { rec: Rec; cwd: string },
      retryHint: { trackRetry: boolean; resetBackoff: boolean } = { trackRetry: false, resetBackoff: false },
    ): void => {
      const key = `${m.agentId}\u0000${baselineItem.engineRef}`
      const bucket = byAgent.get(m.agentId) ?? { sessions: [], baselineItems: [], cwdUpdates: [], retryHints: [], queuedKeys: new Set<string>() }
      if (bucket.queuedKeys.has(key)) return
      bucket.queuedKeys.add(key)
      bucket.sessions.push(m)
      bucket.baselineItems.push(baselineItem)
      bucket.cwdUpdates.push(cwdUpdate)
      bucket.retryHints.push(retryHint)
      byAgent.set(m.agentId, bucket)
    }

    // Sync incremental external turns ONLY for already manually-imported active external sessions in `this.recs`.
    // Authoritative watermark is the CONFIRMED `discoveryBaseline.syncedLastAt` (never `Math.max(rec.meta.lastAt, synced)`),
    // with bounded exponential backoff retries for unconfirmed pushes so failed/truncated imports never stall permanently.
    const now = this.nowMs()
    const defaultSyncCwd = normalizeImportedCwd(this.o.locations.workspace.path)
    for (const m of allDiscovered) {
      if (!m.engineRef || m.lastAt === undefined) continue
      const key = `${m.agentId}\u0000${m.engineRef}`
      const rec = activeRecByRef.get(key)
      if (!rec || rec.meta.startedBy !== 'device' || rec.meta.state === 'archived' || rec.session?.state() === 'running') continue
      const behindConfirmed = this.discoveryBaseline.isBehind(m.agentId, m.engineRef, m.lastAt, 1_000)
      if (!behindConfirmed) {
        this.pendingExternalSyncs.delete(key)
      }
      const pending = behindConfirmed ? this.pendingExternalSyncs.get(key) : undefined
      const grewSincePush = pending !== undefined && m.lastAt > pending.pushedLastAt + 1_000
      const retryDue = pending !== undefined && now >= pending.nextRetryAt
      const needsTimestampSync = behindConfirmed && (pending === undefined || grewSincePush || retryDue)
      const normMCwd = normalizeImportedCwd(m.cwd)
      const normRecCwd = normalizeImportedCwd(rec.meta.cwd)
      const betterCwd = normMCwd && !isRootLikeCwd(normMCwd)
        && normMCwd !== normRecCwd
        && (!normRecCwd || isRootLikeCwd(normRecCwd) || (normRecCwd === defaultSyncCwd && normMCwd !== defaultSyncCwd))
        ? normMCwd
        : undefined
      const stateBecameActive = (m.state === 'running' || m.state === 'waiting_user') && !this.activeExternalSessions.has(key)
      if (needsTimestampSync || betterCwd || stateBecameActive) {
        queueForSync(
          {
            ...rec.meta,
            state: m.state,
            ...(betterCwd ? { cwd: betterCwd } : {}),
            lastAt: Math.max(rec.meta.lastAt ?? 0, m.lastAt),
            ...(m.title && rec.meta.titleSource !== 'user' ? { title: m.title } : {}),
          },
          { agentId: m.agentId, engineRef: m.engineRef, lastAt: m.lastAt, createdAt: m.createdAt },
          betterCwd ? { rec, cwd: betterCwd } : undefined,
          { trackRetry: behindConfirmed, resetBackoff: pending === undefined || grewSincePush || stateBecameActive },
        )
      }
    }

    // Track active (running/waiting_user) manually-imported external sessions for fast live tailing & running->idle settlement.
    const nextActiveByAgent = new Map<string, Array<{
      key: string
      entry: { meta: SessionMeta; state: 'running' | 'waiting_user'; lastAt: number; file?: string; fileSize?: number; fileMtimeMs?: number } | null
    }>>()
    const recordActiveMutation = (
      agentId: string,
      key: string,
      entry: { meta: SessionMeta; state: 'running' | 'waiting_user'; lastAt: number; file?: string; fileSize?: number; fileMtimeMs?: number } | null,
    ): void => {
      const list = nextActiveByAgent.get(agentId) ?? []
      list.push({ key, entry })
      nextActiveByAgent.set(agentId, list)
    }

    const statFileMeta = (file: string | undefined): { size?: number; mtimeMs?: number } => {
      if (!file || this.o.remoteDiscovery) return {}
      try {
        const st = statSync(file)
        return { size: st.size, mtimeMs: st.mtimeMs }
      } catch {
        return {}
      }
    }

    for (const m of allDiscovered) {
      if (!m.engineRef) continue
      const key = `${m.agentId}\u0000${m.engineRef}`
      const isRunning = m.state === 'running' || m.state === 'waiting_user'
      if (!isRunning) continue
      const rec = activeRecByRef.get(key)
      if (!rec || rec.meta.startedBy !== 'device' || rec.session?.state() === 'running') continue
      const file = fileByKey.get(key)
      const st = statFileMeta(file)
      const targetMeta: SessionMeta = {
        ...rec.meta,
        state: m.state,
        ...(m.workingMode ? { workingMode: m.workingMode } : {}),
        lastAt: Math.max(rec.meta.lastAt ?? 0, m.lastAt ?? 0) || Date.now(),
        ...(m.title && rec.meta.titleSource !== 'user' ? { title: m.title } : {}),
      }
      if (!m.workingMode) delete targetMeta.workingMode
      const nextEntry = {
        meta: targetMeta,
        state: m.state as 'running' | 'waiting_user',
        lastAt: targetMeta.lastAt ?? Date.now(),
        ...(file ? { file } : {}),
        ...(st.size !== undefined ? { fileSize: st.size } : {}),
        ...(st.mtimeMs !== undefined ? { fileMtimeMs: st.mtimeMs } : {}),
      }
      const prev = this.activeExternalSessions.get(key)
      const changed = !prev
        || prev.state !== nextEntry.state
        || prev.meta.workingMode !== nextEntry.meta.workingMode
        || nextEntry.lastAt > prev.lastAt
        || (nextEntry.fileSize !== undefined && nextEntry.fileSize !== prev.fileSize)
        || (nextEntry.fileMtimeMs !== undefined && nextEntry.fileMtimeMs !== prev.fileMtimeMs)
      if (changed) {
        const activeObservedLastAt = m.lastAt ?? targetMeta.lastAt ?? 0
        queueForSync(
          targetMeta,
          { agentId: m.agentId, engineRef: m.engineRef, lastAt: activeObservedLastAt, createdAt: targetMeta.createdAt },
          undefined,
          { trackRetry: this.discoveryBaseline.isBehind(m.agentId, m.engineRef, activeObservedLastAt, 1_000), resetBackoff: true },
        )
      }
      recordActiveMutation(m.agentId, key, nextEntry)
    }

    // Any previously active manually-imported external session that is now idle (or gone) triggers immediate idle settlement.
    for (const [key, prev] of this.activeExternalSessions) {
      const rec = activeRecByRef.get(key)
      if (!rec) {
        recordActiveMutation(prev.meta.agentId, key, null)
        continue
      }
      const cur = discoveredByKey.get(key)
      if (cur && (cur.state === 'running' || cur.state === 'waiting_user')) continue
      const settledMeta: SessionMeta = {
        ...rec.meta,
        state: 'idle',
        lastAt: Math.max(rec.meta.lastAt ?? 0, cur?.lastAt ?? prev.lastAt),
        ...(cur?.title && rec.meta.titleSource !== 'user' ? { title: cur.title } : {}),
      }
      delete settledMeta.workingMode
      const engineRef = settledMeta.engineRef ?? prev.meta.engineRef
      if (engineRef) {
        const settledObservedLastAt = cur?.lastAt ?? prev.lastAt
        queueForSync(
          settledMeta,
          { agentId: settledMeta.agentId, engineRef, lastAt: settledObservedLastAt, createdAt: settledMeta.createdAt },
          undefined,
          { trackRetry: this.discoveryBaseline.isBehind(settledMeta.agentId, engineRef, settledObservedLastAt, 1_000), resetBackoff: true },
        )
      }
      recordActiveMutation(settledMeta.agentId, key, null)
    }

    let n = 0
    const applyActiveMutations = (agentId: string): void => {
      const mutations = nextActiveByAgent.get(agentId)
      if (!mutations) return
      for (const mut of mutations) {
        if (mut.entry === null) this.activeExternalSessions.delete(mut.key)
        else this.activeExternalSessions.set(mut.key, mut.entry)
      }
      nextActiveByAgent.delete(agentId)
    }

    for (const [agentId, bucket] of byAgent) {
      const paired = bucket.sessions
        .map((s, idx) => ({ s, b: bucket.baselineItems[idx]!, cwdUpdate: bucket.cwdUpdates[idx], retry: bucket.retryHints[idx]! }))
        .sort((a, b) => (b.s.lastAt ?? 0) - (a.s.lastAt ?? 0))
        .slice(0, 60)
      const sorted = paired.map((x) => x.s)
      try {
        const sentAt = this.nowMs()
        await this.link.request('core.sessions.sync', {
          agentId,
          sessions: sorted,
          complete: false,
        })
        // Do NOT advance `discoveryBaseline.synced` or `rec.meta.lastAt` here: `core.sessions.sync` only
        // enqueues async import on the Hub. Confirmed watermarks advance exclusively when `importSessionHistory`
        // completes EOF while idle. Track unconfirmed pushes separately with bounded exponential backoff.
        const pushNow = this.nowMs()
        let cwdPersisted = false
        for (const item of paired) {
          if (item.cwdUpdate && item.cwdUpdate.rec.meta.cwd !== item.cwdUpdate.cwd) {
            item.cwdUpdate.rec.meta.cwd = item.cwdUpdate.cwd
            cwdPersisted = true
          }
          const key = `${item.b.agentId}\u0000${item.b.engineRef}`
          const targetTs = item.b.lastAt ?? item.s.lastAt ?? 0
          const stillBehind = this.discoveryBaseline.isBehind(item.b.agentId, item.b.engineRef, targetTs, 1_000)
          if (item.retry.trackRetry && stillBehind) {
            const prev = this.pendingExternalSyncs.get(key)
            const attempts = !prev || item.retry.resetBackoff ? 1 : prev.attempts + 1
            const delayMs = this.externalSyncRetryDelayMs(attempts)
            this.pendingExternalSyncs.set(key, {
              pushedLastAt: Math.max(prev?.pushedLastAt ?? 0, targetTs),
              pushedAt: sentAt,
              attempts,
              nextRetryAt: pushNow + delayMs,
            })
          } else if (!stillBehind) {
            this.pendingExternalSyncs.delete(key)
          }
        }
        if (cwdPersisted) this.persist()
        applyActiveMutations(agentId)
        n += sorted.length
      } catch { /* retried at the next tick */ }
    }
    // Apply mutations for agents whose active entries didn't change bytes this tick (no RPC needed).
    for (const agentId of [...nextActiveByAgent.keys()]) {
      if (!byAgent.has(agentId)) applyActiveMutations(agentId)
    }
    this.reconcileActiveExternalWatchers()
    return n
  }

  // ── sessions ────────────────────────────────────────────────────────────────────────────────────────────────────
  private persist(): void { writeFileAtomic(this.sessionsFile, JSON.stringify({ version: 1, sessions: [...this.recs.values()].map(persistedShape) })) }
  private restoreSessions(): Rec[] {
    const raw = readJsonFile(this.sessionsFile) as { sessions?: Array<ReturnType<typeof persistedShape>> } | undefined
    const added: Rec[] = []
    for (const p of raw?.sessions ?? []) {
      if (this.recs.has(p.id)) continue
      const agent = this.o.agents.find((a) => a.id === p.agentId)
      if (agent === undefined || p.state === 'archived') continue
      if (agent.kind === 'super' && [...this.recs.values()].some(r => r.agent.id === agent.id)) continue
      const restoredModeId = cleanModeId(p.modeId)
      const restoredImpliedTier = p.permissionMode === undefined && restoredModeId !== undefined && !isPlanModeId(restoredModeId)
        ? resolveAgentNativeModeTier(agent, restoredModeId)
        : undefined
      // For legacy entries missing `permissionMode` whose `writes` was false, ONLY infer `'full'` from an
      // unambiguous full-access native mode (e.g. `turbo`, `bypassPermissions`, `danger-full-access`, `yolo`);
      // never escalate a read-only session carrying `'default'` into `'write'`.
      const safeImpliedTier = p.writes || restoredImpliedTier === 'full' ? restoredImpliedTier : undefined
      const restoredPermissionMode = p.permissionMode ?? safeImpliedTier ?? (p.writes ? 'write' : 'read')
      const r = this.newRec({ id: p.id, agentId: p.agentId, title: p.title, titleSource: p.titleSource ?? 'default', ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort } : {}), ...(p.cwd ? { cwd: p.cwd } : {}), ...(p.engineRef ? { engineRef: p.engineRef } : {}), state: 'idle', startedBy: p.startedBy, writes: p.writes, noProject:p.noProject??false, permissionMode: restoredPermissionMode, ...(typeof p.planMode === 'boolean' ? { planMode: p.planMode } : {}), ...(restoredModeId ? { modeId: restoredModeId } : {}), ...(p.lastAt ? { lastAt: p.lastAt } : {}), ...(p.worker ? { worker: true } : {}) }, agent)
      if (p.liveTakenOver === true) r.liveTakenOver = true
      if (p.botIsolationRequired === true) r.botIsolationRequired = true
      if (typeof p.botId === 'string' && p.botId.trim()) {
        r.botId = p.botId.trim()
        r.botIsolationRequired = true
      }
      // Legacy upgrade guard: sessions persisted prior to `botIsolationRequired` whose cwd sits inside
      // `<stateDir>/bot-executors/...` MUST still require Hub to re-hydrate `botRuntime` after restart.
      if (!r.botIsolationRequired && typeof p.cwd === 'string') {
        const botExecRoot = join(this.o.stateDir, 'bot-executors')
        if (p.cwd === botExecRoot || p.cwd.startsWith(botExecRoot + sep) || /[\\/]bot-executors[\\/]/.test(p.cwd)) {
          r.botIsolationRequired = true
        }
      }
      this.recs.set(p.id, r)
      added.push(r)
    }
    return added
  }
  private newRec(meta: SessionMeta, agent: AgentEntry): Rec {
    const rec: Rec = {
      meta,
      agent,
      session: undefined,
      queue: new SessionQueue(),
      gate: undefined as unknown as BackgroundTurnGate,
      node: new DraftEmitter(meta.id),
      capture: undefined,
      off: undefined,
    }
    rec.gate = new BackgroundTurnGate({
      sessionId: meta.id,
      onDeferredEvent: (draft) => { this.emitGatedEvent(rec, draft) },
    })
    return rec
  }
  /**
   * Auto-adopt a `dev:<agentId>:<engineRef>` external session into `this.recs` on first interaction
   * (`send`, `configure`, `commands`, `command`, `stop`, `archive`, `terminal`, etc.) so auto-synced
   * external sessions never fail with `E_SESSION_NOT_FOUND` on either local or remote Hubs.
   */
  private adoptDiscoveredRec(id: string): Rec | undefined {
    if (!id.startsWith('dev:')) return undefined
    const secondColon = id.indexOf(':', 4)
    if (secondColon <= 4 || secondColon >= id.length - 1) return undefined
    const agentId = id.slice(4, secondColon)
    const engineRef = id.slice(secondColon + 1)
    const agent = this.o.agents.find((a) => a.id === agentId)
    if (!agent) return undefined
    const cached = this.discoveredMetaCache.get(id)
    const diskHit = !cached && !this.o.remoteDiscovery
      ? this.discoverRef(engineRef, this.discoveryEngineOf(agentId, agent), (s) => (
          s.engine === agentId
          || agent.adapter.kind === s.engine
          || agent.adapter.kind === `acp:${s.engine}`
          || (s.engine === 'claude' && agentId === 'claude-acp')
          || (s.engine === 'codex' && agentId === 'codex-acp')
        ))
      : undefined
    const rawCwd = cached?.cwd ?? diskHit?.cwd
    let safeCwd = this.o.locations.workspace.path
    if (rawCwd) {
      if (this.o.remoteFs) {
        safeCwd = rawCwd
      } else {
        try { safeCwd = this.sessionCwd(rawCwd) } catch { safeCwd = this.o.locations.workspace.path }
      }
    }
    const rawTitle = cleanSessionTitle(cached?.title ?? diskHit?.title, { fromModel: false }) ?? ''
    const meta: SessionMeta = {
      id,
      agentId,
      deviceId: this.localId,
      title: rawTitle,
      titleSource: rawTitle ? 'engine' : 'default',
      cwd: safeCwd,
      engineRef,
      state: 'idle',
      startedBy: 'device',
      writes: true,
      permissionMode: 'full',
      ...(cached?.model ? { model: cached.model } : {}),
      createdAt: cached?.createdAt ?? diskHit?.createdAt ?? Date.now(),
      lastAt: cached?.lastAt ?? diskHit?.lastAt ?? Date.now(),
    }
    const r = this.newRec(meta, agent)
    try { this.leases.acquire(safeCwd, id) } catch { /* best effort */ }
    this.recs.set(id, r)
    this.lineage.record(id, engineRef)
    this.discoveryBaseline.markImported(agentId, engineRef, meta.lastAt)
    this.persist()
    return r
  }
  private rec(id: string): Rec {
    const r = this.recs.get(id) ?? this.adoptDiscoveredRec(id)
    if (r === undefined) throw new ProtocolError('E_SESSION_NOT_FOUND', 'unknown session', { sessionId: id } as never)
    return r
  }
  /**
   * Refuse to open/resume/prompt an isolated Bot session after a DeviceNode restart while `r.botRuntime` is missing.
   * Returning `E_SESSION_NOT_FOUND` triggers Hub's `ensureDeviceSession({ forceOpen: true })`, which re-injects fresh
   * `botRuntime` (`botToken`, `acpAppDataDir: aa-bot-<botId>`, strict MCP config, and sensitive-path guards) so the
   * session resumes inside its isolated store rather than silently falling back to the personal CLI store.
   */
  private assertBotRuntimeHydrated(r: Rec): void {
    if ((r.botIsolationRequired || r.botId) && !r.botRuntime) {
      throw new ProtocolError('E_SESSION_NOT_FOUND', 'isolated bot session requires reopen with botRuntime', {
        sessionId: r.meta.id,
        reason: 'bot_runtime_missing',
      } as never)
    }
  }
  private agent(id: string): AgentEntry { const a = this.o.agents.find((x) => x.id === id); if (a === undefined) throw new ProtocolError('E_NO_AGENT', 'unknown agent', { agentId: id } as never); return a }

  private flushCoalescedDelta(sessionId: string): void {
    const slot = this.deltaCoalescer.get(sessionId)
    if (!slot) return
    if (slot.timer) clearTimeout(slot.timer)
    this.deltaCoalescer.delete(sessionId)
    if (slot.draft) this.link.emit(slot.draft)
  }

  /** Discard any buffered stream delta for a rewound session without emitting it to the outbox. */
  private discardCoalescedDelta(sessionId: string): void {
    const slot = this.deltaCoalescer.get(sessionId)
    if (!slot) return
    if (slot.timer) clearTimeout(slot.timer)
    this.deltaCoalescer.delete(sessionId)
  }

  private flushAllCoalescedDeltas(): void {
    for (const sid of [...this.deltaCoalescer.keys()]) this.flushCoalescedDelta(sid)
  }

  private armDeltaSlot(sessionId: string, slot: { draft?: SessionEventDraft; timer?: NodeJS.Timeout }): void {
    slot.timer = setTimeout(() => {
      slot.timer = undefined
      if (this.deltaCoalescer.get(sessionId) !== slot) return
      if (slot.draft) {
        const ready = slot.draft
        slot.draft = undefined
        this.link.emit(ready)
        this.armDeltaSlot(sessionId, slot)
      } else {
        this.deltaCoalescer.delete(sessionId)
      }
    }, DEFAULT_EVENT_COALESCE_MS)
    slot.timer.unref?.()
  }

  /**
   * Leading-edge adjacent stream-delta coalescing (`reasoning`, `text_delta`, `tool_call_input_delta`,
   * `tool_call_progress` delta). First token goes out immediately (0ms latency); subsequent tokens arriving
   * within `DEFAULT_EVENT_COALESCE_MS` merge into one durable draft, and any barrier event flushes synchronously
   * first so ordering is strictly preserved while cutting outbox I/O and Postgres `session_events` rows by ~10x.
   */
  private emitToLink(d: SessionEventDraft): void {
    if (DEFAULT_EVENT_COALESCE_MS <= 0 || !isMergeableStreamDelta(d)) {
      this.flushCoalescedDelta(d.sessionId)
      this.link.emit(d)
      return
    }
    let slot = this.deltaCoalescer.get(d.sessionId)
    if (!slot) {
      slot = {}
      this.deltaCoalescer.set(d.sessionId, slot)
      this.link.emit(d)
      this.armDeltaSlot(d.sessionId, slot)
      return
    }
    if (!slot.draft) {
      slot.draft = d
      if (deltaPayloadChars(d) >= MAX_COALESCED_DELTA_CHARS) {
        const ready = slot.draft
        slot.draft = undefined
        this.link.emit(ready)
      }
      return
    }
    const merged = tryMergeStreamDelta(slot.draft, d)
    if (merged !== null) {
      slot.draft = merged
      if (deltaPayloadChars(merged) >= MAX_COALESCED_DELTA_CHARS) {
        const ready = slot.draft
        slot.draft = undefined
        this.link.emit(ready)
      }
      return
    }
    const prev = slot.draft
    slot.draft = d
    this.link.emit(prev)
  }

  private nodeEvent(r: Rec, body: { kind: string; [k: string]: unknown }): void { this.emitToLink(r.node.emit(body)) }
  private setState(r: Rec, state: SessionMeta['state'], workingMode?: SessionMeta['workingMode']): void {
    const nextMode = state === 'archived' ? undefined : workingMode
    if (r.meta.state === state && r.meta.workingMode === nextMode) return
    r.meta.state = state
    if (nextMode !== undefined) r.meta.workingMode = nextMode
    else delete r.meta.workingMode
    r.meta.lastAt = Date.now()
    this.nodeEvent(r, { kind: 'state_changed', state, ...(nextMode ? { workingMode: nextMode } : {}) })
    this.maybePresence()
  }

  private ensureOpen(r: Rec, openMode?: 'new' | 'resume' | 'attach'): Promise<AdapterSession> {
    if (r.session !== undefined && r.session.state() !== 'closed') return Promise.resolve(r.session)
    const inflight = this.openingSessions.get(r.meta.id)
    if (inflight) return inflight
    const p = this.doEnsureOpen(r, openMode).finally(() => {
      if (this.openingSessions.get(r.meta.id) === p) this.openingSessions.delete(r.meta.id)
    })
    this.openingSessions.set(r.meta.id, p)
    return p
  }

  private async doEnsureOpen(r: Rec, openMode?: 'new' | 'resume' | 'attach'): Promise<AdapterSession> {
    if (r.session !== undefined && r.session.state() !== 'closed') return r.session
    if (this.stopped || r.meta.state === 'archived' || this.archivingSessions.has(r.meta.id)) {
      throw new ProtocolError('E_FORBIDDEN', 'session is archived or node is stopped')
    }
    this.assertBotRuntimeHydrated(r)
    r.lastCrashExit = undefined
    // If resuming a Codex Desktop thread (~/.codex) while the CLI runs on a separate CODEX_HOME (e.g. ~/.codex-gw),
    // ensure the CLI's home has the rollout + SQLite row (and pull newer Desktop turns if `~/.codex` advanced) before `thread/resume`.
    const d = this.o.discovery
    if (
      !r.botRuntime
      && r.meta.engineRef
      && (r.agent.adapter.kind === 'codex' || r.agent.id === 'codex-acp')
      && d?.codex && d.codexDesktop && d.codex !== d.codexDesktop
    ) {
      const desktopRollout = findCodexRolloutFile(d.codexDesktop, r.meta.engineRef)
      if (desktopRollout) {
        const cliRollout = findCodexRolloutFile(d.codex, r.meta.engineRef)
        if (!cliRollout || isCodexRolloutFresher(desktopRollout, cliRollout)) {
          await mirrorCodexThread({
            sourceHome: d.codexDesktop,
            targetHome: d.codex,
            threadId: r.meta.engineRef,
            ...(r.meta.title ? { title: r.meta.title } : {}),
            ...(r.meta.cwd ? { cwd: r.meta.cwd } : {}),
            originator: 'anywhereai-node',
          }).catch(() => undefined)
        }
      }
    }
    const prevPlanMode = r.meta.planMode
    const prevModeId = r.meta.modeId
    // Resolve against the currently active `this.o.agents` list so a hot-detached agent is
    // never resurrected on a disposed adapter, and a re-enabled agent seamlessly binds its fresh adapter.
    const liveAgent = this.o.agents.find((a) => a.id === r.meta.agentId)
    if (!liveAgent) {
      throw new ProtocolError('E_AGENT_UNAVAILABLE', `agent "${r.meta.agentId}" is no longer enabled on this device`)
    }
    if (liveAgent !== r.agent) {
      r.agent = liveAgent
    }
    // Releasing a transient directory lease (30-min disconnect timeout, `stopSession`, `node.lease.release`, or hot-detach)
    // clears `r.meta.writes` without changing the user's durable `r.meta.permissionMode` (`full` / `write`).
    // Re-acquire the per-session write lease before reopening so restarting or reopening an idle session never silently
    // downgrades `full`/`turbo` (or `bypassPermissions`/`danger-full-access`/`yolo`) to `read`/`default`.
    const isBuiltinDshBot = r.agent.kind === 'super' || r.agent.kind === 'server-bot'
    const effectiveOpenCwd = r.botRuntime ? resolveBotWorkingDir(r.botRuntime, r.meta.cwd) : (r.meta.cwd ?? this.o.locations.workspace.path)
    let leaseRestoredOnOpen = false
    let leaseConflictOnOpen = false
    if (
      !r.botRuntime
      && !r.botIsolationRequired
      && !r.botId
      && !isBuiltinDshBot
      && r.meta.permissionMode !== undefined
      && r.meta.permissionMode !== 'read'
      && !r.meta.writes
    ) {
      try {
        this.leases.acquire(effectiveOpenCwd, r.meta.id)
        r.meta.writes = true
        r.leaseConflictReadOnlyFallback = false
        leaseRestoredOnOpen = true
        this.persist()
      } catch {
        // Genuine lease conflict: stay fail-closed (`r.meta.writes = false`, open runtime in `read` mode)
        // without silently seizing the lock or permanently overwriting durable `full`/`turbo` settings.
        leaseConflictOnOpen = true
        r.leaseConflictReadOnlyFallback = true
      }
    } else if (r.meta.writes || r.meta.permissionMode === 'read') {
      r.leaseConflictReadOnlyFallback = false
    }
    const openModeId = leaseConflictOnOpen
      ? (isPlanModeId(r.meta.modeId) ? r.meta.modeId : undefined)
      : (r.meta.modeId !== undefined && r.meta.modeId !== '' ? r.meta.modeId : undefined)
    let s: AdapterSession
    try {
      s = await r.agent.adapter.open({
        sessionId: r.meta.id,
        cwd: effectiveOpenCwd,
        engineRef: r.meta.engineRef,
        mode: r.meta.writes ? r.meta.permissionMode ?? 'write' : 'read',
        ...(r.meta.model !== undefined ? { model: r.meta.model } : {}),
        ...(r.meta.effort !== undefined ? { effort: r.meta.effort } : {}),
        ...(r.meta.planMode !== undefined ? { planMode: r.meta.planMode } : {}),
        ...(openModeId !== undefined ? { modeId: openModeId } : {}),
        ...(r.meta.title !== undefined && r.meta.title !== '' ? { title: r.meta.title } : {}),
        // A worker conversation MUST be reopened as a worker: the runtime would otherwise bind it to the agent's
        // permanent conversation, mixing the window content into the monitor bot's main chat.
        ...(r.meta.worker === true ? { worker: true } : {}),
        ...(r.botRuntime ? { botRuntime: r.botRuntime } : {}),
        ...(r.pluginMcp ? { pluginMcp: r.pluginMcp } : {}),
        sessionAttachmentDir: this.attachments.sessionDir(r.meta.id),
        system: r.botRuntime
          ? (r.botRuntime.systemContract ?? (
            r.botRuntime.executionStance === 'delegate_only'
              ? 'You are an isolated AnywhereAI Steward Bot (`delegate_only`). Never directly read repository code, run research, edit business code, or execute shell commands — inspect history via `anywhere` MCP `session_list` and dispatch work via `project_dispatch` / `agent_send`, and use `anywhere-memory` MCP for Bot memory.'
              : 'You are an isolated AnywhereAI Bot executor. Use your native tools on normal project/workspace paths and authorized MCP tools (`anywhere`, `anywhere-memory`, and bound external MCPs) for platform collaboration, while never accessing sensitive host credential/config/rc paths or unauthorized personal MCP servers.'
          ))
          : (this.docsPluginEnabled
              ? `Shared Markdown document library: ${JSON.stringify(this.o.locations.vault.path)}. Use native file/search/edit tools to maintain .md files. Read root and target directory AGENTS.md first. Changes are validated and synchronized by AnywhereAI; protected guides/system documents require user approval. Do not bypass validation or approval.`
              : undefined),
      })
    } catch (err) {
      if (leaseRestoredOnOpen) {
        this.leases.releaseBySession(r.meta.id)
        r.meta.writes = false
        this.persist()
      }
      if (leaseConflictOnOpen) r.leaseConflictReadOnlyFallback = false
      if (isRuntimeAuthFailure(err) && !r.botRuntime?.providerAuth) {
        this.markAgentNeedsLogin(r.meta.agentId)
      }
      throw err
    }
    if (this.stopped || (r.meta.state as SessionMeta['state']) === 'archived' || this.archivingSessions.has(r.meta.id)) {
      if (leaseRestoredOnOpen) {
        this.leases.releaseBySession(r.meta.id)
        r.meta.writes = false
        this.persist()
      }
      if (leaseConflictOnOpen) r.leaseConflictReadOnlyFallback = false
      await s.close().catch(() => undefined)
      throw new ProtocolError('E_FORBIDDEN', 'session was archived or node stopped while opening')
    }
    r.session = s
    const liveModel = s.currentModel?.()?.trim()
    const liveEffort = s.currentEffort?.()?.trim()
    if (r.meta.model !== undefined && liveModel && liveModel !== r.meta.model) {
      r.meta.model = liveModel
    }
    if ((r.meta.effort !== undefined || r.meta.model !== undefined) && liveEffort && liveEffort !== r.meta.effort) {
      r.meta.effort = liveEffort
    }
    // Opening a live session with host credentials proves the CLI is authenticated and may also discover late capabilities (e.g. ACP fork).
    // Sessions authenticated solely with an isolated per-Bot API key must not falsely promote a signed-out personal host CLI.
    if (!r.botRuntime?.providerAuth) {
      if (!this.markAgentReady(r.meta.agentId, r.meta.model)) {
        this.syncAgentCapabilities(r.meta.agentId, { ...(r.meta.model ? { model: r.meta.model } : {}) })
      }
    }
    if (leaseRestoredOnOpen) {
      this.syncSessionMeta(r)
    } else if (leaseConflictOnOpen) {
      this.nodeEvent(r, {
        kind: 'notice',
        tone: 'warn',
        code: 'E_LEASE_CONFLICT',
        text: 'Could not acquire write lease while reopening session; opened read-only without changing saved permission settings.',
      })
    }
    const openTracker = {
      sawCommandsUpdated: false,
      sawCommandsUpdatedWithModes: false,
      sawModeChanged: false,
      preserveDurableModeOnLeaseConflict: leaseConflictOnOpen,
    }
    this.openEventTrackers.set(r.meta.id, openTracker)
    try {
      r.off?.()
      r.off = s.onEvent((d) => { this.onAdapterEvent(r, d) })
    } finally {
      this.openEventTrackers.delete(r.meta.id)
    }
    const isAcp = r.agent.adapter.capabilities().transport === 'acp'
    if (typeof s.listCommands === 'function' && (isAcp || openMode === 'resume')) {
      const res = await (isAcp
        ? s.listCommands().catch(() => undefined)
        : Promise.race([
            s.listCommands().catch(() => undefined),
            new Promise<undefined>((resolve) => {
              const t = setTimeout(() => resolve(undefined), 1_500)
              t.unref()
            }),
          ]))
      if (res !== undefined) {
        const { commands, modes } = fitCommandsAndModesBudget(res.commands, res.modes)
        const resPlanMode = typeof res.planMode === 'boolean' ? res.planMode : undefined
        const resModeId = cleanModeId(res.modeId)
        const prevCmdsJson = JSON.stringify(r.meta.commands ?? [])
        const nextCmdsJson = JSON.stringify(commands)
        let metaChanged = false
        if (commands.length > 0 && nextCmdsJson !== prevCmdsJson) {
          r.meta.commands = commands
          metaChanged = true
        }
        if (modes !== undefined && JSON.stringify(r.meta.availableModes ?? []) !== JSON.stringify(modes)) {
          r.meta.availableModes = modes
          metaChanged = true
        }
        if (!leaseConflictOnOpen && resPlanMode !== undefined && r.meta.planMode !== resPlanMode) {
          r.meta.planMode = resPlanMode
          r.modeEpoch = (r.modeEpoch ?? 0) + 1
          metaChanged = true
        }
        if (!leaseConflictOnOpen && resModeId !== undefined && r.meta.modeId !== resModeId) {
          r.meta.modeId = resModeId
          r.modeEpoch = (r.modeEpoch ?? 0) + 1
          metaChanged = true
        }
        if (metaChanged) this.persist()
        const missingModesOnSawCommands = openTracker.sawCommandsUpdated && !openTracker.sawCommandsUpdatedWithModes && modes !== undefined && modes.length > 0
        if ((!openTracker.sawCommandsUpdated || missingModesOnSawCommands) && commands.length > 0 && (openMode === 'resume' || missingModesOnSawCommands || nextCmdsJson !== prevCmdsJson)) {
          this.nodeEvent(r, { kind: 'commands_updated', commands, ...(modes !== undefined ? { modes } : {}) })
        }
        if (
          !leaseConflictOnOpen
          && !openTracker.sawModeChanged
          && (
            (resPlanMode !== undefined && (resPlanMode !== prevPlanMode || openMode === 'resume'))
            || (resModeId !== undefined && (resModeId !== prevModeId || openMode === 'resume'))
          )
        ) {
          this.nodeEvent(r, {
            kind: 'mode_changed',
            ...(resPlanMode !== undefined ? { planMode: resPlanMode } : {}),
            ...(resModeId !== undefined ? { modeId: resModeId } : {}),
          })
        }
      }
    }
    void s.whenEngineRef().then((ref) => {
      if (ref === undefined) return
      // Resume may mint a NEW engine id: remember every id so discovery tracks lineage cleanly.
      this.lineage.record(r.meta.id, ref)
      if (r.meta.startedBy === 'device') {
        this.discoveryBaseline.markImported(r.meta.agentId, ref, r.meta.lastAt)
      }
      if (r.meta.engineRef !== ref) { r.meta.engineRef = ref; this.persist(); this.syncSessionMeta(r) }
      this.adoptEngineTitle(r)
    })
    return s
  }

  /**
   * Push updated session metadata (`title`, `engineRef`, `modeId`, `planMode`, `commands`, etc.) to the Hub.
   * When the link is offline or the RPC fails transiently, mark the session dirty so it resyncs cleanly on reconnect.
   * Hub `upsertSession` never overwrites session `state` (except `archived`), so resyncing is safe before outbox drains.
   */
  private syncSessionMeta(r: Rec): void {
    if (this.stopped) return
    if (this.link.state() !== 'online') {
      this.dirtyMetaSessions.add(r.meta.id)
      return
    }
    this.dirtyMetaSessions.delete(r.meta.id)
    void this.link.request('core.session.upsert', { session: r.meta }).catch(() => {
      if (!this.stopped) this.dirtyMetaSessions.add(r.meta.id)
    })
  }

  /**
   * Normalize a subagent adapter failure to a protocol error. The DEVICE-side adapter is plain ESM and throws its host's
   * code as a plain Error (`E_SUBAGENT_NOT_RESUMABLE` etc.); the link would otherwise collapse that to E_INTERNAL, so the
   * known registry code is preserved here. Unknown failures stay E_INTERNAL (the honest "runtime fault").
   */
  private subagentFailure(e: unknown, fallback: string): ProtocolError {
    if (e instanceof ProtocolError) return e
    const code = (e as { code?: unknown } | null)?.code
    const rawDetails = (e as { details?: unknown } | null)?.details
    const details = rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
      ? (rawDetails as Record<string, unknown>)
      : undefined
    const message = e instanceof Error ? e.message : fallback
    return typeof code === 'string' && isKnownErrorCode(code)
      ? new ProtocolError(code, message, details as never)
      : new ProtocolError('E_INTERNAL', message)
  }

  /**
   * Preserve exact protocol/adapter error codes (`E_MODEL_UNSUPPORTED`, `E_EFFORT_UNSUPPORTED`, `E_VALIDATION`,
   * `E_UNAUTHENTICATED`, JSON-RPC `-32602` invalid params, etc.) across `node.session.open` / `configure` / `send`
   * instead of collapsing model/effort/parameter rejections into `E_AGENT_UNAVAILABLE` or `E_INTERNAL`.
   */
  private sessionFailure(
    e: unknown,
    fallbackCode: 'E_AGENT_UNAVAILABLE' | 'E_INTERNAL',
    fallbackMessage: string,
    opts?: { op?: 'open' | 'configure' | 'send' },
  ): ProtocolError {
    if (e instanceof ProtocolError) return e
    const message = e instanceof Error && e.message ? e.message : fallbackMessage
    if (isRuntimeAuthFailure(e)) {
      return new ProtocolError('E_UNAUTHENTICATED', message)
    }
    const rawCode = (e as { code?: unknown } | null)?.code
    const rawDetails = (e as { details?: unknown } | null)?.details
    const details = rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
      ? { ...(rawDetails as Record<string, unknown>) }
      : undefined
    if (typeof rawCode === 'string' && isKnownErrorCode(rawCode)) {
      const mergedDetails = (rawCode === 'E_MODEL_UNSUPPORTED' || rawCode === 'E_EFFORT_UNSUPPORTED')
        ? { reason: rawCode, ...(details ?? {}) }
        : details
      return new ProtocolError(rawCode, message, mergedDetails as never)
    }
    if (rawCode === -32602) {
      return new ProtocolError('E_VALIDATION', message, { reason: 'invalid_params', ...(details ?? {}) } as never)
    }
    if (opts?.op === 'open' && (UNKNOWN_CLI_FLAG_RE.test(message) || /(?:^|\b)(?:error:\s*)?(?:unrecognized|invalid)\s+subcommand\b/i.test(message))) {
      return new ProtocolError('E_CLI_FLAG_UNSUPPORTED', message, details as never)
    }
    const isUnavailableTransport =
      (e instanceof Error && e.name === 'AcpConnectionClosedError')
      || rawCode === 'ENOENT'
      || rawCode === 'EPIPE'
      || rawCode === 'ECONNRESET'
      || /ACP agent (?:exited|terminated|is not running|could not start)|ACP std(?:out|in) closed|SSH connection .* dropped|ACP request .* timed out|connection closed/i.test(message)
    if (isUnavailableTransport) {
      return new ProtocolError('E_AGENT_UNAVAILABLE', message, details as never)
    }
    return new ProtocolError(fallbackCode, message, details as never)
  }

  /**
   * Immediately distill a crisp provisional title from the first user message (or attachment fallback) while the
   * first turn is still running, so new sessions never sit untitled or inherit raw 200-char prompts from disk.
   * Never overwrites explicit user/engine titles and stays upgradeable by `suggestTitle` / `session_title`.
   */
  private maybeProvisionalTitle(r: Rec, d: SessionEventDraft): void {
    if (d.kind !== 'user_message' || d.agentPath.length !== 0) return
    if (r.meta.titleSource !== 'default' || !isUntitledPlaceholder(r.meta.title)) return
    const input = typeof d.input === 'string' ? d.input : ''
    const attachments = Array.isArray(d.attachments) ? d.attachments : undefined
    const title = deriveSessionTitle(input, { attachments })
    if (title === '') return
    r.meta.title = title
    r.meta.titleSource = 'auto'
    r.titleProvisional = true
    this.persist()
    this.syncSessionMeta(r)
  }

  /**
   * Engines with their own naming (DSH title service, Codex thread names) report through `session_title`. Engines without
   * one (Codex app-server usually, Claude Code) get a concise title from their OWN model after the first completed turn,
   * falling back cleanly to the distilled first-message title when `suggestTitle` is unavailable or fails.
   */
  private maybeGenerateTitle(r: Rec): void {
    const canUpgrade = (): boolean => r.meta.titleSource === 'default' || r.titleProvisional === true
    if (!canUpgrade()) return
    const capture = r.capture
    if (capture === undefined) return
    const cleanQuery = stripContextEnvelopePrefix(capture.query).trim()
    const reply = capture.reply.trim()
    const fallbackTitle = deriveSessionTitle(cleanQuery, { attachments: capture.attachments })
    const commitAutoTitle = (title: string): void => {
      if (!title || !canUpgrade()) return
      r.meta.title = title
      r.meta.titleSource = 'auto'
      r.titleProvisional = false
      this.persist()
      this.syncNativeSession(r, { titleChanged: true })
      this.syncSessionMeta(r)
    }

    const adapter = r.agent.adapter
    if (typeof adapter.suggestTitle !== 'function') {
      if (r.meta.titleSource === 'default' && fallbackTitle !== '') {
        commitAutoTitle(fallbackTitle)
      } else if (r.titleProvisional) {
        r.titleProvisional = false
        this.syncNativeSession(r, { titleChanged: true })
      }
      return
    }
    if ((r.titleAsked ?? 0) >= 2) return
    if (cleanQuery === '' && reply === '') {
      if (r.meta.titleSource === 'default' && fallbackTitle !== '') {
        commitAutoTitle(fallbackTitle)
      } else if (r.titleProvisional) {
        r.titleProvisional = false
        this.syncNativeSession(r, { titleChanged: true })
      }
      return
    }
    r.titleAsked = (r.titleAsked ?? 0) + 1
    const snapshot = [cleanQuery !== '' ? 'User: ' + cleanQuery.slice(0, 2_000) : '', reply !== '' ? 'Assistant: ' + reply.slice(0, 2_000) : ''].filter(Boolean).join('\n\n')
    void adapter.suggestTitle(snapshot).then((raw) => {
      const title = cleanSessionTitle(raw, { fromModel: true })
      if (title !== undefined) {
        commitAutoTitle(title)
      } else if (r.meta.titleSource === 'default' && fallbackTitle !== '') {
        commitAutoTitle(fallbackTitle)
      } else if (r.titleProvisional) {
        r.titleProvisional = false
        this.syncNativeSession(r, { titleChanged: true })
      }
    }).catch(() => {
      if (r.meta.titleSource === 'default' && fallbackTitle !== '') {
        commitAutoTitle(fallbackTitle)
      } else if (r.titleProvisional) {
        r.titleProvisional = false
      }
    })
  }

  /**
   * Adopt the CLI's own name for a session the hub opened without one. Only `default`/`auto` titles are replaced (a user
   * title is never overwritten), and disk-scraped first-user prompts (`titleFromPrompt`) never hijack platform-created
   * sessions or overwrite generated `auto` titles.
   */
  private adoptEngineTitle(r: Rec): void {
    if (r.meta.titleSource !== 'default' && r.meta.titleSource !== 'auto') return
    const ref = r.meta.engineRef
    if (ref === undefined) return
    const found = this.discoverRef(ref, this.discoveryEngineOf(r.agent.id, r.agent), (x) => !isUntitledPlaceholder(x.title))
    if (found === undefined) return
    if (found.titleFromPrompt === true) {
      if (r.meta.titleSource === 'auto' || r.meta.startedBy !== 'device') return
    }
    const clean = cleanSessionTitle(found.title, { fromModel: false })
    if (clean === undefined) return
    r.meta.title = clean
    r.meta.titleSource = found.titleFromPrompt ? 'auto' : 'engine'
    r.titleProvisional = false
    this.persist()
    this.syncSessionMeta(r)
  }

  private onAdapterEvent(r: Rec, rawDraft: SessionEventDraft): void {
    // The ENGINE's own conversation name: adopt it for untitled/auto sessions and keep it OUT of the timeline/digest.
    // Explicit user renames (e.g. Codex `/rename`) carry `source === 'user'` and are preserved verbatim.
    if (rawDraft.kind === 'session_title') {
      const rawTitle = typeof (rawDraft as { title?: unknown }).title === 'string' ? (rawDraft as { title: string }).title.trim() : ''
      const source = typeof (rawDraft as { source?: unknown }).source === 'string' ? (rawDraft as { source: string }).source : ''
      if (rawDraft.agentPath.length === 0 && rawTitle !== '') {
        if (source === 'user') {
          r.meta.title = rawTitle.slice(0, 500)
          r.meta.titleSource = 'user'
          r.titleProvisional = false
          this.persist()
          this.syncSessionMeta(r)
        } else if (r.meta.titleSource !== 'user') {
          const clean = cleanSessionTitle(rawTitle, { fromModel: true })
          if (clean !== undefined) {
            r.meta.title = clean
            r.meta.titleSource = 'engine'
            r.titleProvisional = false
            this.persist()
            this.syncSessionMeta(r)
          }
        }
      }
      return
    }
    const gated = r.gate.process(rawDraft)
    for (let i = 0; i < gated.length; i++) {
      const d = gated[i]!
      const next = gated[i + 1]
      const followedByNewTurn = d.kind === 'turn_ended'
        && next !== undefined
        && (next.kind === 'user_message' || next.kind === 'turn_started')
      this.emitGatedEvent(r, d, { followedByNewTurn })
    }
  }

  private emitGatedEvent(r: Rec, d: SessionEventDraft, opts?: { followedByNewTurn?: boolean }): void {
    // One durable device turn ordinal is shared by the timeline and digest ledger (stamped AFTER BackgroundTurnGate
    // so `turn_yielded` never consumes or splits a turn ordinal!).
    if (d.agentPath.length === 0) r.lastEventAt = Date.now()
    if (d.agentPath.length === 0 && d.kind === 'turn_ended') d = { ...d, turn: this.digest.turnCount(r.meta.id) }
    if (d.kind === 'turn_ended' || d.kind === 'exited') this.agentActiveUntil = Date.now() + 1000
    if (d.kind === 'user_message' && (d.origin === undefined || d.origin.kind === 'user')) this.lastActivityAt = Date.now()
    if (d.agentPath.length === 0) {
      if (d.kind === 'commands_updated') {
        const openTracker = this.openEventTrackers.get(r.meta.id)
        const { commands: cmds, modes } = fitCommandsAndModesBudget(d.commands, d.modes)
        if (openTracker) {
          openTracker.sawCommandsUpdated = true
          if (modes !== undefined && modes.length > 0) openTracker.sawCommandsUpdatedWithModes = true
        }
        r.meta.commands = cmds
        if (modes !== undefined) r.meta.availableModes = modes
        d = { ...d, commands: cmds, ...(modes !== undefined ? { modes } : {}) }
        this.persist()
        if (this.link.state() !== 'online') this.dirtyMetaSessions.add(r.meta.id)
      } else if (d.kind === 'mode_changed') {
        const openTracker = this.openEventTrackers.get(r.meta.id)
        if (openTracker) openTracker.sawModeChanged = true
        // When an open fell back to read-only due to a genuine lease conflict, suppress the open-time
        // downgrade event so durable `permissionMode`/`modeId` in `sessions.json` and Core DB stay intact.
        if (openTracker?.preserveDurableModeOnLeaseConflict) {
          return
        }
        let planMode = typeof d.planMode === 'boolean' ? d.planMode : undefined
        let mid = cleanModeId(d.modeId)
        let perm: 'read' | 'write' | 'full' | undefined =
          (d.permissionMode === 'read' || d.permissionMode === 'write' || d.permissionMode === 'full') ? d.permissionMode : undefined
        const reason = typeof d.reason === 'string' && d.reason !== '' ? d.reason.slice(0, 2_000) : undefined
        const watcher = this.activeModeWatchers.get(r.meta.id)
        const isBuiltinDshBot = r.agent.kind === 'super' || r.agent.kind === 'server-bot'
        if (perm !== undefined && !isBuiltinDshBot) {
          const cwd = r.meta.cwd ?? this.o.locations.workspace.path
          if (perm !== 'read') {
            const oldPerm = r.meta.permissionMode ?? (r.meta.writes ? 'write' : 'read')
            const alreadyHeldDuringWatcher = Boolean(watcher && this.leases.get(cwd, r.meta.id))
            if (!alreadyHeldDuringWatcher && (!r.meta.writes || oldPerm === 'read' || !this.leases.get(cwd, r.meta.id))) {
              try {
                this.leases.acquire(cwd, r.meta.id)
                r.pendingDeferredWriteLease = false
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err)
                this.o.log?.('warn', 'mode_changed write-lease acquire failed; reverting to read-only', {
                  sessionId: r.meta.id,
                  targetPermission: perm,
                  error: msg.slice(0, 200),
                })
                this.leases.releaseBySession(r.meta.id)
                r.meta.writes = false
                r.pendingDeferredWriteLease = false
                const targetSession = r.session
                const closeUnleasedSession = (reasonText: string): void => {
                  if (targetSession && r.session !== targetSession) return
                  if (targetSession) {
                    r.off?.()
                    r.off = undefined
                    r.session = undefined
                  }
                  r.meta.writes = false
                  r.pendingDeferredWriteLease = false
                  this.leases.releaseBySession(r.meta.id)
                  this.persist()
                  if (targetSession) {
                    void targetSession.close().catch(() => undefined)
                  }
                  if (r.session === undefined) {
                    this.setState(r, 'idle', undefined)
                  }
                  this.nodeEvent(r, {
                    kind: 'notice',
                    tone: 'error',
                    code: 'E_LEASE_CONFLICT',
                    text: reasonText,
                  })
                }
                if (typeof r.agent.adapter.configure !== 'function') {
                  closeUnleasedSession(
                    'Could not acquire write lease for permission upgrade and adapter cannot revert to read-only; closed session to prevent unleased writes.',
                  )
                } else {
                  let revertPromise: Promise<unknown> | undefined
                  let syncRevertFailed = false
                  try {
                    revertPromise = r.agent.adapter.configure({ sessionId: r.meta.id, permissionMode: 'read' })
                  } catch {
                    syncRevertFailed = true
                  }
                  if (syncRevertFailed) {
                    closeUnleasedSession(
                      'Failed to revert unleased session to read-only after write-lease conflict; closed session.',
                    )
                  } else {
                    this.nodeEvent(r, {
                      kind: 'notice',
                      tone: 'warn',
                      code: 'E_LEASE_CONFLICT',
                      text: 'Could not acquire write lease for permission upgrade; reverted session to read-only.',
                    })
                    void Promise.resolve(revertPromise).then(
                      (res) => {
                        const cfgRes = res as ConfigureSessionResult | undefined
                        if (cfgRes && (cfgRes.hotSwitched === false || cfgRes.deferred === true)) {
                          closeUnleasedSession(
                            'Could not revert unleased session to read-only after write-lease conflict; closed session.',
                          )
                        }
                      },
                      () => {
                        closeUnleasedSession(
                          'Failed to revert unleased session to read-only after write-lease conflict; closed session.',
                        )
                      },
                    )
                  }
                }
                perm = 'read'
                mid = r.meta.modeId
                planMode = r.meta.planMode
              }
            } else {
              r.pendingDeferredWriteLease = false
            }
          } else if ((r.meta.writes || r.pendingDeferredWriteLease) && !watcher) {
            this.leases.releaseBySession(r.meta.id)
            r.pendingDeferredWriteLease = false
          }
        }
        if (watcher) {
          watcher.sawModeChanged = true
          if (planMode !== undefined) watcher.planMode = planMode
          if (mid !== undefined) watcher.modeId = mid
          if (perm !== undefined) watcher.permissionMode = perm
        }
        let changed = false
        if (planMode !== undefined && r.meta.planMode !== planMode) { r.meta.planMode = planMode; changed = true }
        if (mid !== undefined && r.meta.modeId !== mid) { r.meta.modeId = mid; changed = true }
        if (perm !== undefined) {
          if (r.meta.permissionMode !== perm) {
            r.meta.permissionMode = perm
            changed = true
          }
          if (!isBuiltinDshBot) {
            const nextWrites = perm !== 'read'
            if (r.meta.writes !== nextWrites) {
              r.meta.writes = nextWrites
              changed = true
            }
          }
        }
        if (changed) {
          r.modeEpoch = (r.modeEpoch ?? 0) + 1
          this.persist()
          if (this.link.state() !== 'online') this.dirtyMetaSessions.add(r.meta.id)
        }
        const sanitized: Record<string, unknown> = { ...d }
        delete sanitized['planMode']
        delete sanitized['modeId']
        delete sanitized['permissionMode']
        delete sanitized['reason']
        if (planMode !== undefined) sanitized['planMode'] = planMode
        if (mid !== undefined) sanitized['modeId'] = mid
        if (perm !== undefined) sanitized['permissionMode'] = perm
        if (reason !== undefined) sanitized['reason'] = reason
        d = sanitized as SessionEventDraft
      } else if (d.kind === 'command_result') {
        const cmd = (typeof d.command === 'string' ? d.command.trim().slice(0, 200) : '') || 'command'
        const args = typeof d.args === 'string' ? d.args.slice(0, 100_000) : undefined
        const ok = typeof d.ok === 'boolean' ? d.ok : false
        const output = typeof d.output === 'string' ? d.output.slice(0, 64_000) : undefined
        const error = typeof d.error === 'string' ? d.error.slice(0, 2_000) : undefined
        const planMode = typeof d.planMode === 'boolean' ? d.planMode : undefined
        const mid = cleanModeId(d.modeId)
        let changed = false
        if (planMode !== undefined && r.meta.planMode !== planMode) { r.meta.planMode = planMode; changed = true }
        if (mid !== undefined && r.meta.modeId !== mid) { r.meta.modeId = mid; changed = true }
        if (changed) {
          r.modeEpoch = (r.modeEpoch ?? 0) + 1
          this.persist()
          if (this.link.state() !== 'online') this.dirtyMetaSessions.add(r.meta.id)
        }
        const sanitized: Record<string, unknown> = { ...d, command: cmd, ok }
        delete sanitized['args']
        delete sanitized['output']
        delete sanitized['error']
        delete sanitized['planMode']
        delete sanitized['modeId']
        if (args !== undefined) sanitized['args'] = args
        if (output !== undefined) sanitized['output'] = output
        if (error !== undefined) sanitized['error'] = error
        if (planMode !== undefined) sanitized['planMode'] = planMode
        if (mid !== undefined) sanitized['modeId'] = mid
        d = sanitized as SessionEventDraft
      }
    }
    const bgTasks = r.gate.backgroundTasks()
    if (bgTasks.length > 0) r.meta.backgroundTasks = bgTasks
    else delete r.meta.backgroundTasks
    if (d.kind === 'input_handled' && d.agentPath.length === 0 && typeof d.inputId === 'string' && d.inputId) {
      r.displayInputs?.delete(d.inputId)
    }
    if (d.kind === 'user_message' && d.agentPath.length === 0) {
      let dispKey = d.inputId
      let disp = dispKey ? r.displayInputs?.get(dispKey) : undefined
      if (disp === undefined && !dispKey && r.displayInputs && r.displayInputs.size > 0 && typeof d.input === 'string') {
        const hasEnvelope = d.input.startsWith('[Anywhere Pre-Turn Context]')
        const cleaned = stripContextEnvelopePrefix(d.input)
        // Guard against empty-text messages without a pre-turn envelope stealing a stale empty-text displayInput entry.
        if (cleaned !== '' || hasEnvelope) {
          for (const [k, v] of r.displayInputs) {
            if (v.text === cleaned || v.text === d.input) {
              dispKey = k
              disp = v
              break
            }
          }
        }
      }
      if (disp !== undefined) {
        if (dispKey) r.displayInputs?.delete(dispKey)
        if (disp.hidden) {
          // Belt-and-suspenders Two-Phase Queue Ack signal for hidden wakes on adapters that emit
          // `user_message` (suppressed here so hidden prompts never leak into the visible transcript).
          if (dispKey) {
            this.nodeEvent(r, { kind: 'input_handled', requestId: dispKey, inputId: dispKey })
          }
          this.setState(r, 'running', undefined)
          return
        }
        d = {
          ...d,
          input: disp.text,
          ...(disp.reviewComments?.length ? { reviewComments: disp.reviewComments } : {}),
          ...(disp.quoteRefs?.length ? { quoteRefs: disp.quoteRefs } : {}),
        }
      } else if (typeof d.input === 'string' && d.input.startsWith('[Anywhere Pre-Turn Context]')) {
        d = { ...d, input: stripContextEnvelopePrefix(d.input) }
      }
    }
    this.emitToLink(d)
    if (d.kind === 'user_message' && nativeQuestionReply(d.input)) return
    if (d.kind === 'user_message') this.maybeProvisionalTitle(r, d)
    // Read the just-finished turn BEFORE the digest capture clears it (engine-model title fallback).
    if (d.kind === 'turn_ended') this.maybeGenerateTitle(r)
    this.captureDigest(r, d)
    const queueOpts = {
      isTurnHeld: () => r.gate.isHeld(),
      onDequeued: () => this.pushQueue(r),
      onDequeueEntry: (entry: QueueEntry) => this.rememberQueuedDisplayInput(r, entry),
    }
    switch (d.kind) {
      case 'user_message':
      case 'turn_started':
      case 'turn_active':
        if (d.agentPath.length === 0 && r.meta.startedBy === 'device') {
          this.markExternalSessionLiveTakenOver(r, false)
        }
        this.setState(r, 'running', undefined)
        break
      case 'app_request':
        this.setState(r, 'waiting_user', undefined)
        break
      case 'turn_yielded': {
        this.setState(r, r.session?.pendingRequests() ? 'waiting_user' : 'running', r.gate.workingMode())
        if (r.session && r.queue.size() > 0) {
          void r.queue.flush(r.session, (atts) => this.attachments.prepare(r.meta.id, atts), queueOpts).then(() => {
            r.meta.queued = r.queue.size()
            this.pushQueue(r)
            if (r.queue.size() === 0) this.clearQueueFlushTimer(r.meta.id)
            if (r.session?.state() === 'running') this.setState(r, 'running', undefined)
            else if (r.queue.size() > 0) this.scheduleQueueFlush(r)
          }).catch(() => { if (r.queue.size() > 0) this.scheduleQueueFlush(r) })
        }
        break
      }
      case 'turn_ended': {
        r.lastCrashExit = undefined
        if (d.agentPath.length === 0 && r.meta.startedBy === 'device') {
          this.markExternalSessionLiveTakenOver(r, true)
        }
        if (d.outcome.kind === 'failed' && d.outcome.failure === 'auth' && !r.botRuntime?.providerAuth) {
          this.markAgentNeedsLogin(r.meta.agentId)
        }
        if (opts?.followedByNewTurn) {
          this.syncNativeSession(r)
          break
        }
        this.setState(r, r.session?.pendingRequests() ? 'waiting_user' : 'idle', r.gate.workingMode())
        this.syncNativeSession(r)
        if (this.staleLeasesExpired && this.offlineSince !== undefined && (r.meta.writes || r.pendingDeferredWriteLease) && r.session?.state() !== 'running' && !r.gate.isHeld()) {
          if (this.leases.releaseBySession(r.meta.id) > 0 || r.pendingDeferredWriteLease) {
            r.meta.writes = false
            r.pendingDeferredWriteLease = false
            this.persist()
          }
        }
        if (r.session && r.queue.size() > 0) {
          void r.queue.flush(r.session, (atts) => this.attachments.prepare(r.meta.id, atts), queueOpts).then(() => {
            r.meta.queued = r.queue.size()
            this.pushQueue(r)
            if (r.queue.size() === 0) this.clearQueueFlushTimer(r.meta.id)
            if (r.session?.state() === 'running') this.setState(r, 'running', undefined)
            else if (r.queue.size() > 0) this.scheduleQueueFlush(r)
          }).catch(() => { if (r.queue.size() > 0) this.scheduleQueueFlush(r) })
        }
        break
      }
      case 'compaction_ended': {
        if (r.session?.state() === 'idle') {
          if (r.meta.state === 'running' && !r.gate.isHeld()) {
            this.setState(r, r.session.pendingRequests() ? 'waiting_user' : 'idle', r.gate.workingMode())
          }
          if (r.queue.size() > 0) {
            void r.queue.flush(r.session, (atts) => this.attachments.prepare(r.meta.id, atts), queueOpts).then(() => {
              r.meta.queued = r.queue.size()
              this.pushQueue(r)
              if (r.queue.size() === 0) this.clearQueueFlushTimer(r.meta.id)
              if (r.session?.state() === 'running') this.setState(r, 'running', undefined)
              else if (r.queue.size() > 0) this.scheduleQueueFlush(r)
            }).catch(() => { if (r.queue.size() > 0) this.scheduleQueueFlush(r) })
          }
        }
        break
      }
      case 'task_started':
      case 'task_updated':
      case 'task_ended': {
        const nextMode = r.gate.workingMode()
        if (r.meta.workingMode !== nextMode) {
          this.setState(r, r.meta.state, nextMode)
        }
        break
      }
      case 'exited': {
        if (d.agentPath.length === 0) {
          r.leaseConflictReadOnlyFallback = false
          const code = typeof d.code === 'number' ? d.code : null
          const reason = typeof d.reason === 'string' && d.reason.trim() !== '' ? d.reason.trim() : undefined
          r.lastCrashExit = code === 0 && reason === undefined ? undefined : { code, ...(reason ? { reason } : {}), at: Date.now() }
          if (r.pendingDeferredWriteLease && !r.meta.writes) {
            this.leases.releaseBySession(r.meta.id)
            r.pendingDeferredWriteLease = false
          }
          if (this.staleLeasesExpired && this.offlineSince !== undefined && (r.meta.writes || r.pendingDeferredWriteLease) && !r.gate.isHeld()) {
            if (this.leases.releaseBySession(r.meta.id) > 0 || r.pendingDeferredWriteLease) {
              r.meta.writes = false
              r.pendingDeferredWriteLease = false
              this.persist()
            }
          }
        }
        this.setState(r, 'idle', undefined)
        break
      }
      default: break
    }
    this.maybePresence()
  }

  /** Digest capture runs on the DEVICE for every turn (also while the hub is away); entries land in the on-disk ledger. */
  private captureDigest(r: Rec, d: SessionEventDraft): void {
    const e = d as unknown as { kind: string; input?: unknown; text?: unknown; attachments?: readonly SessionTitleAttachment[]; agentPath?: unknown[]; outcome?: { kind?: string }; origin?: { kind?: string; source?: string } }
    const top = !Array.isArray(e.agentPath) || e.agentPath.length === 0
    if (!top) return
    switch (e.kind) {
      case 'user_message':
        r.capture ??= {
          query: typeof e.input === 'string' ? e.input : '',
          origin: e.origin?.kind === 'user' ? 'you' : e.origin?.source ?? e.origin?.kind,
          startedAt: Date.now(),
          reply: '',
          afterTool: false,
          ...(Array.isArray(e.attachments) && e.attachments.length > 0 ? { attachments: e.attachments } : {}),
        }
        break
      case 'tool_call_started': if (top && r.capture) r.capture.afterTool = true; break
      case 'text_delta':
        if (top && typeof e.text === 'string') {
          r.capture ??= { query: '', origin: undefined, startedAt: Date.now(), reply: '', afterTool: false }
          if (r.capture.afterTool) { r.capture.reply = ''; r.capture.afterTool = false }
          r.capture.reply += e.text
        }
        break
      case 'turn_ended':
      case 'exited': {
        const c = r.capture
        if (e.kind === 'exited' && c === undefined) break
        r.capture = undefined
        const k = e.outcome?.kind
        this.digest.record({
          sessionId: r.meta.id, query: c?.query ?? '', reply: c?.reply ?? '', queryOrigin: c?.origin, startedAt: c?.startedAt,
          outcome: e.kind === 'exited' ? 'interrupted' : k === 'aborted' ? 'stopped' : k === 'failed' ? 'failed' : 'done',
        })
        break
      }
      default: break
    }
  }

  /** Monotonic epoch for queue revisions: a restarted device must be able to publish its (now empty) queue over a
   * revision persisted on the hub. Without this, the hub keeps a stale queued item forever after a device restart. */
  private readonly queueEpoch = Date.now()
  private readonly queueFlushTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly queueFlushAttempts = new Map<string, number>()
  private clearQueueFlushTimer(sessionId: string): void {
    const t = this.queueFlushTimers.get(sessionId)
    if (t !== undefined) {
      clearTimeout(t)
      this.queueFlushTimers.delete(sessionId)
    }
    this.queueFlushAttempts.delete(sessionId)
  }
  private clearAllQueueFlushTimers(): void {
    for (const t of this.queueFlushTimers.values()) clearTimeout(t)
    this.queueFlushTimers.clear()
    this.queueFlushAttempts.clear()
  }
  private withSessionOpenLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionOpenQueues.get(sessionId) ?? Promise.resolve()
    const run = prev.catch(() => undefined).then(fn)
    const settled = run.then(() => undefined, () => undefined)
    this.sessionOpenQueues.set(sessionId, settled)
    void settled.finally(() => {
      if (this.sessionOpenQueues.get(sessionId) === settled) this.sessionOpenQueues.delete(sessionId)
    })
    return run
  }
  /** A queued input can arrive after the turn_ended flush already ran (or while the engine is between turns). Keep a
   * single short retry until the session is idle, instead of leaving it queued forever after a restart/race. */
  private scheduleQueueFlush(r: Rec): void {
    if (this.stopped || r.meta.state === 'archived' || this.archivingSessions.has(r.meta.id)) return
    if (r.queue.size() === 0 || this.queueFlushTimers.has(r.meta.id)) return
    const attempt = (this.queueFlushAttempts.get(r.meta.id) ?? 0) + 1
    this.queueFlushAttempts.set(r.meta.id, attempt)
    // Start with a snappy 25ms retry for rapid cancel/turn-boundary transitions, then settle to 120ms while busy.
    const delayMs = attempt <= 4 ? 25 : 120
    const timer = setTimeout(() => {
      this.queueFlushTimers.delete(r.meta.id)
      const s = r.session
      if (!s || r.queue.size() === 0) {
        this.queueFlushAttempts.delete(r.meta.id)
        return
      }
      if (s.state() !== 'idle') { this.scheduleQueueFlush(r); return }
      const next = r.queue.peek()
      if (next && r.gate.isHeld() && (next.when === 'after_turn' || next.when === 'when_idle')) {
        this.queueFlushAttempts.delete(r.meta.id)
        return
      }
      void r.queue.flush(s, (atts) => this.attachments.prepare(r.meta.id, atts), {
        isTurnHeld: () => r.gate.isHeld(),
        onDequeued: () => this.pushQueue(r),
        onDequeueEntry: (entry: QueueEntry) => this.rememberQueuedDisplayInput(r, entry),
      }).then(() => {
        this.pushQueue(r)
        if (r.queue.size() === 0) {
          this.queueFlushAttempts.delete(r.meta.id)
        } else if (!(r.gate.isHeld() && (r.queue.peek()?.when === 'after_turn' || r.queue.peek()?.when === 'when_idle'))) {
          this.scheduleQueueFlush(r)
        }
      }).catch(() => this.scheduleQueueFlush(r))
    }, delayMs)
    timer.unref?.()
    this.queueFlushTimers.set(r.meta.id, timer)
  }

  /** Rehydrate `r.displayInputs` from a dequeued `QueueEntry` so evicted queue items never lose clean text or review annotations on echo. */
  private rememberQueuedDisplayInput(r: Rec, entry: QueueEntry): void {
    const needsTrack =
      Boolean(entry.contextPrefix)
      || entry.hidden === true
      || (entry.reviewComments?.length ?? 0) > 0
      || (entry.quoteRefs?.length ?? 0) > 0
    if (!needsTrack) return
    r.displayInputs ??= new Map()
    if (!r.displayInputs.has(entry.inputId) && r.displayInputs.size >= 200) {
      const oldest = r.displayInputs.keys().next().value
      if (oldest !== undefined) r.displayInputs.delete(oldest)
    }
    r.displayInputs.set(entry.inputId, {
      text: entry.text,
      hidden: entry.hidden === true,
      ...(entry.reviewComments?.length ? { reviewComments: entry.reviewComments } : {}),
      ...(entry.quoteRefs?.length ? { quoteRefs: entry.quoteRefs } : {}),
    })
  }

  private queueSnapshot(r: Rec): SessionQueueState {
    return {
      sessionId: r.meta.id,
      revision: this.queueEpoch + r.queue.rev(),
      items: r.queue.all().slice(0, QUEUE_LIMIT).map((q, position) => {
        const hasFallbackAnnContext = Boolean(
          q.contextPrefix
          && (q.contextPrefix.includes('[File Review Comments]') || q.contextPrefix.includes('[Referenced File Excerpts]')),
        )
        const hasAnnotations = Boolean(q.reviewComments?.length || q.quoteRefs?.length || hasFallbackAnnContext)
        const fallbackAnnPreview = q.reviewComments?.length
          ? (q.reviewComments.length === 1 ? '1 Comment' : `${q.reviewComments.length} Comments`)
          : (q.quoteRefs?.length
              ? `[${q.quoteRefs[0]!.fileName || q.quoteRefs[0]!.path.split('/').filter(Boolean).pop() || q.quoteRefs[0]!.path}] ${q.quoteRefs[0]!.quote.replace(/\s+/g, ' ').trim()}`
              : (hasFallbackAnnContext && q.contextPrefix
                  ? (() => {
                      const cmMatch = /The user attached (\d+) review comment\(s\)/.exec(q.contextPrefix)
                      if (cmMatch) {
                        const n = Number(cmMatch[1])
                        return n === 1 ? '1 Comment' : `${n} Comments`
                      }
                      return q.contextPrefix.includes('[File Review Comments]') ? '1 Comment' : 'Quoted file excerpt'
                    })()
                  : ''))
        return {
          inputId: q.inputId,
          ...(q.clientMessageId ? { clientMessageId: q.clientMessageId } : {}),
          status: 'queued',
          position,
          when: q.when,
          ...(q.interruptRequested ? { interruptRequested: true } : {}),
          ...(q.origin ? { origin: q.origin } : {}),
          cancellable: true,
          preview: (q.preview && q.preview.trim() !== ''
            ? q.preview.trim()
            : (q.text.trim() !== ''
                ? q.text
                : (fallbackAnnPreview || (q.attachments?.map((a) => `[${a.name}]`).join(' ') ?? '')))).slice(0, 200),
          ...(isUserQueueOrigin(q.origin) && q.text.length >= 200 && q.text.length <= 40_000 ? { text: q.text } : {}),
          ...(isUserQueueOrigin(q.origin) && (q.text.length > 40_000 || (q.text.trim() === '' && hasAnnotations)) ? { textTruncated: true } : {}),
          ...(q.reviewComments?.length ? { reviewComments: q.reviewComments } : {}),
          ...(q.quoteRefs?.length ? { quoteRefs: q.quoteRefs } : {}),
          enqueuedAt: q.enqueuedAt,
        }
      }),
    }
  }

  private pushQueue(r: Rec, force = false): void {
    r.meta.queued = r.queue.size()
    const rev = r.queue.rev()
    if (!force && r.lastPushedQueueRev === rev) return
    if (this.link.notify('core.queue.update', this.queueSnapshot(r))) {
      r.lastPushedQueueRev = rev
    }
  }

  // ── handlers ────────────────────────────────────────────────────────────────────────────────────────────────────
  private registerHandlers(): void {
    const L = this.link
    L.handle('node.ping', () => ({ serverTime: Date.now() }) as never)
    L.handle('node.mcp.test', (async (p: ParamsOf<'node.mcp.test'>) => probeStdioMcpServer(p)) as never)
    L.handle('node.mcp.sync', (async (p: ParamsOf<'node.mcp.sync'>) => this.handleMcpSync(p)) as never)
    L.handle('node.terminal.open', (async (p: ParamsOf<'node.terminal.open'>) => {
      if (p.sessionId === DEVICE_TERMINAL_SESSION_ID) {
        const cwd = await this.validateCwd(this.o.locations.workspace.path)
        return this.terminals.open({ ...p, cwd })
      }
      const r = this.rec(p.sessionId)
      if (r.meta.state === 'archived') throw new ProtocolError('E_FORBIDDEN', 'the session is archived')
      const cwd = await this.validateCwd(r.meta.cwd ?? this.o.locations.workspace.path)
      return this.terminals.open({ ...p, cwd })
    }) as never)
    L.handle('node.terminal.read', ((p: ParamsOf<'node.terminal.read'>) => {
      const res = this.terminals.read(p)
      if (
        p.sessionId === DEVICE_TERMINAL_SESSION_ID
        && res.status === 'exited'
        && !this.recheckedExitedTerminals.has(p.terminalId)
        && this.agentDecls.some((d) => d.state === 'needs_login')
      ) {
        this.recheckedExitedTerminals.add(p.terminalId)
        if (this.recheckedExitedTerminals.size > 64) {
          const oldest = this.recheckedExitedTerminals.values().next().value
          if (oldest !== undefined) this.recheckedExitedTerminals.delete(oldest)
        }
        void this.recheckAgents({ forceCatalogOnUnknown: true }).catch(() => undefined)
      }
      return res
    }) as never)
    L.handle('node.terminal.input', ((p: ParamsOf<'node.terminal.input'>) => this.terminals.input(p)) as never)
    L.handle('node.terminal.resize', ((p: ParamsOf<'node.terminal.resize'>) => this.terminals.resize(p)) as never)
    L.handle('node.terminal.close', (async (p: ParamsOf<'node.terminal.close'>) => {
      const res = await this.terminals.close(p)
      this.recheckedExitedTerminals.delete(p.terminalId)
      if (p.sessionId === DEVICE_TERMINAL_SESSION_ID && this.agentDecls.some((d) => d.state === 'needs_login')) {
        void this.recheckAgents({ forceCatalogOnUnknown: true }).catch(() => undefined)
      }
      return res
    }) as never)
    L.handle('node.workspace.list', (() => this.listWorkspaces()) as never)
    /**
     * Read-only directory browser over the DEVICE's own filesystem (the device is the authority; the hub never reads
     * local paths). Nothing here has a side effect: it lists, it never creates, adopts or remembers anything.
     */
    L.handle('node.workspace.browse', (async (p: ParamsOf<'node.workspace.browse'>) => this.browseWorkspace(p)) as never)
    L.handle('node.agent.catalog', ((p: ParamsOf<'node.agent.catalog'>) => this.agentCatalog(p.agentId)) as never)
    L.handle('node.agent.recheck', ((p: ParamsOf<'node.agent.recheck'>) =>
      this.recheckAgents({
        ...(p.agentId !== undefined ? { agentId: p.agentId } : {}),
        ...(p.force === true ? { force: true } : {}),
        forceCatalogOnUnknown: true,
      })) as never)
    L.handle('node.agent.scan', ((p: ParamsOf<'node.agent.scan'>) => this.scanCliAgents(p)) as never)
    L.handle('node.agent.set_enabled', ((p: ParamsOf<'node.agent.set_enabled'>) => this.setEnabledCliAgents(p)) as never)
    L.handle('node.agent.commands', (async (p: ParamsOf<'node.agent.commands'>) => {
      const a = this.agent(p.agentId)
      const cwd = p.cwd !== undefined ? await this.validateCwd(p.cwd) : this.o.locations.workspace.path
      const cacheKey = `${p.agentId}\u0000${cwd}`
      const cached = this.commandsCache.get(cacheKey)
      if (cached !== undefined && Date.now() - cached.at < 60_000) return cached.value
      let timer: NodeJS.Timeout | undefined
      let failed = false
      const degraded: CommandListResult = { commands: [], source: 'static' }
      const timeout = new Promise<CommandListResult>((resolve) => {
        timer = setTimeout(() => { failed = true; resolve(degraded) }, 15_000)
        timer.unref()
      })
      let info: CommandListResult
      try {
        const probe = typeof a.adapter.listCommands === 'function'
          ? a.adapter.listCommands({ cwd })
          : Promise.resolve(degraded)
        info = await Promise.race([probe, timeout])
      } catch {
        failed = true
        info = degraded
      } finally {
        clearTimeout(timer)
      }
      const { commands, modes } = fitCommandsAndModesBudget(info.commands, info.modes)
      const result: ResultOf<'node.agent.commands'> = {
        agentId: p.agentId,
        commands,
        ...(modes !== undefined ? { modes } : {}),
        source: info.source ?? (typeof a.adapter.listCommands === 'function' ? 'runtime' : 'static'),
      }
      if (!failed && typeof a.adapter.listCommands === 'function') {
        if (this.commandsCache.size >= 500) {
          const oldest = this.commandsCache.keys().next().value
          if (oldest !== undefined) this.commandsCache.delete(oldest)
        }
        this.commandsCache.set(cacheKey, { at: Date.now(), value: result })
        // A disposable ACP session probe may also have populated runtime models; drop any empty cached catalog.
        const cachedCat = this.catalogCache.get(p.agentId)
        if (cachedCat !== undefined && cachedCat.catalog.models.length === 0) {
          this.catalogCache.delete(p.agentId)
        }
      }
      return result
    }) as never)
    /**
     * Create one Bot on the device's runtime (`node.bot.create`). The HOST owns the runtime object (so the Bot survives
     * a restart in the runtime's own state); the NODE owns the declaration: the new agent joins the registry, the hello
     * is refreshed and pushed, and the result is the AgentDecl from that fresh hello. Every other route resolves agents
     * by id, so `node.agent.catalog` and `node.session.open/configure` work for the new Bot with no extra wiring.
     */
    const toBotHostError = (err: unknown, fallbackMessage: string): ProtocolError => {
      if (err instanceof ProtocolError) return err
      const obj = err !== null && typeof err === 'object' ? (err as { code?: unknown; details?: unknown; message?: unknown }) : undefined
      const rawCode = typeof obj?.code === 'string' ? obj.code : ''
      const mappedCode = isKnownErrorCode(rawCode)
        ? rawCode
        : rawCode === 'E_CHIEF_TIMEOUT'
          ? 'E_TIMEOUT'
          : rawCode === 'E_CHIEF_HOST_EXIT' || rawCode === 'E_CHIEF_HOST_START'
            ? 'E_AGENT_UNAVAILABLE'
            : 'E_INTERNAL'
      const msg = err instanceof Error ? err.message : (typeof obj?.message === 'string' && obj.message ? obj.message : fallbackMessage)
      const details = obj?.details !== null && obj?.details !== undefined && typeof obj.details === 'object' && !Array.isArray(obj.details)
        ? (obj.details as never)
        : undefined
      return new ProtocolError(mappedCode, msg, details)
    }
    L.handle('node.bot.create', (async (p: ParamsOf<'node.bot.create'>) => {
      const host = this.o.botHost
      if (host === undefined) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'this device cannot create bots')
      const created = await (async () => {
        try {
          return await host.create({
            name: p.name,
            ...(p.role !== undefined ? { role: p.role } : {}),
            ...(p.instructions !== undefined ? { instructions: p.instructions } : {}),
            ...(p.model !== undefined ? { model: p.model } : {}),
            ...(p.effort !== undefined ? { effort: p.effort } : {}),
            ...(p.color !== undefined ? { color: p.color } : {}),
            ...(p.projectMeta !== undefined ? { projectMeta: p.projectMeta } : {}),
          })
        } catch (err) {
          throw toBotHostError(err, 'bot create failed')
        }
      })()
      // The runtime mints the id: a create that lands on a live id must not shadow the existing agent entry.
      if (this.o.agents.some((a) => a.id === created.agent.id)) throw new ProtocolError('E_CONFLICT', 'an agent with this id already exists', { agentId: created.agent.id } as never)
      this.o.agents.push({
        id: created.agent.id, adapter: created.agent.adapter, name: created.agent.name, kind: created.agent.kind,
        ...(created.agent.role !== undefined ? { role: created.agent.role } : {}),
        ...(created.agent.model !== undefined ? { model: created.agent.model } : {}),
        ...(created.agent.eagerResume !== undefined ? { eagerResume: created.agent.eagerResume } : {}),
      })
      // Incremental refresh: only declare the newly created Bot instead of re-probing every local CLI adapter
      // (`claude`, `codex`, ACP CLIs), which in Local Edition share this DeviceNode and can take 10–30 s to re-probe.
      await this.refreshAgents({ incremental: true, onlyIds: new Set([created.agent.id]) })
      const decl = this.agentDecls.find((a) => a.id === created.agent.id)
      if (decl === undefined) throw new ProtocolError('E_INTERNAL', 'the created bot is missing from the device declaration', { agentId: created.agent.id } as never)
      // The hub only opens sessions for declared agents, so publish the refreshed hello BEFORE answering: a hub that
      // received this result can immediately call `node.session.open` for the new id (revision-ordered node.update).
      await this.pushNodeUpdate()
      return { agent: decl }
    }) as never)
    /**
     * Delete one Bot on the device's runtime (`node.bot.delete`). The device drops the `server-bot` agent from its own
     * registry, republishes the hello, then answers: a successful reply is the hub's proof that the id is gone. The
     * runtime owns the object (and refuses to remove a Main Bot); this handler never invents an id.
     */
    L.handle('node.bot.delete', (async (p: ParamsOf<'node.bot.delete'>) => {
      const host = this.o.botHost
      const del = host?.delete?.bind(host)
      if (del === undefined) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'this device cannot delete bots')
      const agent = this.o.agents.find((a) => a.id === p.agentId && a.kind === 'server-bot')
      if (agent === undefined) throw new ProtocolError('E_NOT_FOUND', 'unknown bot', { agentId: p.agentId } as never)
      const result = await (async () => {
        try {
          return await del({ agentId: p.agentId })
        } catch (err) {
          throw toBotHostError(err, 'bot delete failed')
        }
      })()
      if (result.deleted !== true) throw new ProtocolError('E_INTERNAL', 'the runtime did not delete the bot', { agentId: p.agentId } as never)
      const index = this.o.agents.indexOf(agent)
      if (index >= 0) this.o.agents.splice(index, 1)
      try { (agent.adapter as { detach?: () => void }).detach?.() } catch { /* best effort */ }
      this.clearAgentCaches(p.agentId)
      await this.refreshAgents({ incremental: true })
      // Publish the removal before answering: a hub that receives this reply may immediately re-list agents.
      await this.pushNodeUpdate()
      return { deleted: true }
    }) as never)
    L.handle('node.session.configure', (async (p: ParamsOf<'node.session.configure'>) => {
      const initialRec = this.rec(p.sessionId)
      if (initialRec.meta.state === 'archived') throw new ProtocolError('E_CONFLICT', 'the session is archived', { reason: 'session_archived' } as never)
      const isPureTitleOnly = p.title !== undefined
        && p.permissionMode === undefined
        && p.model === undefined
        && p.effort === undefined
        && p.cwd === undefined
        && p.noProject === undefined
        && p.planMode === undefined
        && p.modeId === undefined
      // Title sync is non-disruptive and allowed even while a turn runs (no open lock needed).
      if (p.title !== undefined && p.title.trim() !== '') {
        initialRec.meta.title = p.title.trim().slice(0, 500)
        initialRec.meta.titleSource = 'user'
        initialRec.titleProvisional = false
        this.persist()
        this.syncNativeSession(initialRec, { titleChanged: true })
      }
      if (isPureTitleOnly) {
        return { session: initialRec.meta, ...(initialRec.meta.engineRef ? { engineRef: initialRec.meta.engineRef } : {}) }
      }
      return this.withSessionOpenLock(p.sessionId, async () => {
      const inflightOpen = this.openingSessions.get(p.sessionId)
      if (inflightOpen) await inflightOpen.catch(() => undefined)
      const r = this.rec(p.sessionId)
      if (r.meta.state === 'archived') throw new ProtocolError('E_CONFLICT', 'the session is archived', { reason: 'session_archived' } as never)
      this.assertBotRuntimeHydrated(r)
      const isSuper = r.agent.kind === 'super'
      const isBuiltinDshBot = isSuper || r.agent.kind === 'server-bot'
      // The Super Agent has one permanent conversation: its model/thinking level ARE user-selectable (same provider
      // catalogue as any other agent), while permissions are applied via native DSH modeId (`danger-full-access` /
      // `workspace-write` / `read-only`) without CLI directory/write-lease changes.
      if (isSuper && (p.permissionMode !== undefined || p.cwd !== undefined || p.noProject !== undefined)) throw new ProtocolError('E_FORBIDDEN', 'Super Agent permissions and directory are configured on its host')
      if (r.botRuntime) {
        const isBotLockedReadOnly = isBotRuntimeReadOnlyClamped(r.botRuntime) || isBotRuntimeReadOnlyLocked(r.botRuntime)
        const reqModeTrimmed = typeof p.modeId === 'string' ? p.modeId.trim() : undefined
        const reqModeTier = reqModeTrimmed
          ? resolveAgentNativeModeTier(r.agent, cleanModeId(reqModeTrimmed))
          : undefined
        if (isBotLockedReadOnly) {
          const invalidReadOnlyModeId =
            p.modeId === null
            || (typeof p.modeId === 'string' && reqModeTrimmed === '')
            || (reqModeTrimmed !== undefined && reqModeTier !== 'read' && !isPlanModeId(reqModeTrimmed))
          if (
            (p.permissionMode !== undefined && p.permissionMode !== 'read')
            || p.planMode === false
            || invalidReadOnlyModeId
          ) {
            throw new ProtocolError('E_FORBIDDEN', 'cannot escalate permissions on a read-only locked Bot session')
          }
        } else {
          const botCeiling = r.botRuntime.permissionMode ?? 'full'
          const rank = (t: 'read' | 'write' | 'full'): number => (t === 'read' ? 0 : t === 'write' ? 1 : 2)
          if (p.permissionMode !== undefined && rank(p.permissionMode) > rank(botCeiling)) {
            throw new ProtocolError('E_FORBIDDEN', `cannot escalate Bot permissionMode to "${p.permissionMode}" past policy ceiling "${botCeiling}"`)
          }
          if (reqModeTrimmed && !isPlanModeId(reqModeTrimmed) && reqModeTier !== undefined && rank(reqModeTier) > rank(botCeiling)) {
            throw new ProtocolError('E_FORBIDDEN', `cannot escalate Bot modeId "${reqModeTrimmed}" past policy ceiling "${botCeiling}"`)
          }
        }
      }
      const oldCwd = r.meta.cwd ?? this.o.locations.workspace.path
      const oldPermission = r.meta.permissionMode ?? (r.meta.writes ? 'write' : 'read')
      const nextCwd = p.cwd === undefined ? oldCwd : p.cwd === null ? await this.validateCwd(this.o.locations.workspace.path) : await this.validateCwd(p.cwd)
      const nextPermission = p.permissionMode ?? oldPermission
      const nextModel = p.model === undefined ? r.meta.model : p.model === null ? undefined : p.model
      const nextEffort = p.effort === undefined ? r.meta.effort : p.effort === null ? undefined : p.effort
      const nextNoProject = p.noProject ?? r.meta.noProject
      let nextPlanMode = p.planMode === undefined ? r.meta.planMode : p.planMode === null ? undefined : p.planMode
      let nextModeId = p.modeId === undefined ? r.meta.modeId : p.modeId === null ? undefined : cleanModeId(p.modeId)
      if ((p.planMode === null || p.planMode === false) && p.modeId === undefined && isPlanModeId(nextModeId)) {
        nextModeId = undefined
      }
      if (p.planMode === true && p.modeId === undefined && nextModeId !== undefined && !isPlanModeId(nextModeId)) {
        nextModeId = undefined
      }
      if (p.modeId === null && p.planMode === undefined && isPlanModeId(r.meta.modeId) && nextPlanMode === true) {
        nextPlanMode = undefined
      }
      if (p.modeId !== undefined && p.modeId !== null && p.planMode === undefined) {
        nextPlanMode = isPlanModeId(nextModeId)
      }
      const cancellingDeferredWrite = r.pendingDeferredWriteLease === true
        && (p.permissionMode !== undefined || p.modeId !== undefined || p.planMode !== undefined)
      const touchesModeOrPerm = p.permissionMode !== undefined || p.modeId !== undefined || p.planMode !== undefined
      const prospectiveImpliedTier = p.permissionMode === undefined && nextPlanMode !== true && nextModeId !== undefined
        ? resolveAgentNativeModeTier(r.agent, nextModeId, { isBuiltinDshBot })
        : undefined
      const prospectivePermission = p.permissionMode ?? prospectiveImpliedTier ?? oldPermission
      const prospectiveWrites = isBuiltinDshBot ? r.meta.writes : prospectivePermission !== 'read'
      const permStateRepairNeeded = touchesModeOrPerm && !isBuiltinDshBot && (
        prospectivePermission !== oldPermission
        || r.meta.writes !== prospectiveWrites
        || (!r.botRuntime && prospectiveWrites && !this.leases.get(nextCwd, r.meta.id))
        || r.leaseConflictReadOnlyFallback === true
      )
      const changed = nextCwd !== oldCwd || nextPermission !== oldPermission || nextModel !== r.meta.model || nextEffort !== r.meta.effort || nextNoProject !== r.meta.noProject || nextPlanMode !== r.meta.planMode || nextModeId !== r.meta.modeId || permStateRepairNeeded
      if (!changed && !cancellingDeferredWrite) return { session: r.meta, ...(r.meta.engineRef ? { engineRef: r.meta.engineRef } : {}) }
      const isTurnActive = r.meta.state !== 'idle' || r.session?.state() === 'running' || (r.session?.pendingRequests() ?? 0) > 0
      const activeConflictField = nextModel !== r.meta.model
        ? 'model'
        : nextEffort !== r.meta.effort
          ? 'effort'
          : (nextCwd !== oldCwd || nextNoProject !== r.meta.noProject)
            ? 'cwd'
            : nextPermission !== oldPermission
              ? 'permissionMode'
              : (p.modeId !== undefined && p.modeId !== null && nextModeId !== r.meta.modeId)
                ? 'modeId'
                : nextPlanMode !== r.meta.planMode
                  ? 'planMode'
                  : 'modeId'
      // Model / effort / cwd switches run at turn boundaries. Mode/permission-only switches while running
      // are allowed ONLY for ACP adapters so Hermes/ACP dialects can accept a deferred mode change (or
      // lease-guarded live switch) without interrupting or reopening the running session, while non-ACP
      // adapters preserve the strict active-turn busy guard.
      const isAcpAdapter = r.agent.adapter.kind === 'acp' || r.agent.adapter.kind.startsWith('acp:')
      const modeOnlyWhileRunning = isTurnActive
        && isAcpAdapter
        && nextModel === r.meta.model
        && nextEffort === r.meta.effort
        && nextCwd === oldCwd
        && nextNoProject === r.meta.noProject
        && (r.session?.pendingRequests() ?? 0) === 0
        && typeof r.agent.adapter.configure === 'function'
      if (isTurnActive && !modeOnlyWhileRunning) {
        throw new ProtocolError('E_CONFLICT', 'finish the active turn before changing model, effort, permissions, mode or directory', { reason: 'turn_active', field: activeConflictField } as never)
      }
      const canInPlace = nextCwd === oldCwd && nextNoProject === r.meta.noProject && typeof r.agent.adapter.configure === 'function'
      const prevPlanMode = r.meta.planMode
      const prevModeId = r.meta.modeId
      const oldWrites = r.meta.writes
      // A host or adapter that supports live configure() switches in place without reopening the session.
      if (canInPlace) {
        const cfgOpts: ConfigureSessionOptions = { sessionId: r.meta.id }
        if (p.model !== undefined || p.effort !== undefined || nextModel !== r.meta.model || nextEffort !== r.meta.effort) {
          cfgOpts.model = nextModel ?? null
          cfgOpts.effort = nextEffort ?? null
        }
        if (p.permissionMode !== undefined) cfgOpts.permissionMode = nextPermission
        if (p.planMode !== undefined) cfgOpts.planMode = p.planMode
        if (p.modeId !== undefined) cfgOpts.modeId = p.modeId
        // Pre-acquire/validate the write lease BEFORE invoking adapter.configure() so a lease conflict
        // never escalates a live CLI mid-turn or leaves permissions out of sync with LeaseStore.
        const hadPendingDeferredWriteLease = r.pendingDeferredWriteLease === true
        let preAcquiredLease = false
        if (prospectivePermission !== 'read' && !isBuiltinDshBot && !r.botRuntime && !oldWrites) {
          if (!hadPendingDeferredWriteLease || !this.leases.get(nextCwd, r.meta.id)) {
            this.leases.acquire(nextCwd, r.meta.id)
            preAcquiredLease = true
          }
        }
        const watcher: { sawModeChanged: boolean; planMode?: boolean; modeId?: string; permissionMode?: 'read' | 'write' | 'full' } = { sawModeChanged: false }
        this.activeModeWatchers.set(r.meta.id, watcher)
        let cfgRes: ConfigureSessionResult | undefined
        try {
          cfgRes = (await r.agent.adapter.configure!(cfgOpts)) as ConfigureSessionResult | undefined
        } catch (err) {
          if (preAcquiredLease) this.leases.releaseBySession(r.meta.id)
          throw this.sessionFailure(err, 'E_INTERNAL', 'session configure failed', { op: 'configure' })
        } finally {
          this.activeModeWatchers.delete(r.meta.id)
        }
        const isDeferred = cfgRes?.deferred === true
        const resolvedPlanMode = isDeferred
          ? prevPlanMode
          : (typeof cfgRes?.planMode === 'boolean'
              ? cfgRes.planMode
              : typeof watcher.planMode === 'boolean'
                ? watcher.planMode
                : (cfgRes?.blocked === true ? prevPlanMode : nextPlanMode))
        const resolvedModeId = isDeferred
          ? prevModeId
          : (cleanModeId(cfgRes?.modeId) ?? watcher.modeId ?? (cfgRes?.blocked === true ? prevModeId : nextModeId))
        const impliedInPlaceTier = !isDeferred && cfgRes?.blocked !== true && p.permissionMode === undefined && watcher.permissionMode === undefined && resolvedPlanMode !== true && resolvedModeId !== undefined
          ? resolveAgentNativeModeTier(r.agent, resolvedModeId, { isBuiltinDshBot })
          : undefined
        // `cfgRes.blocked === true` reports that a requested `modeId` escalation was capped by the active
        // permission tier (`ConfigureSessionResult.blocked`), while any explicit `p.permissionMode` passed
        // in the same `configure()` call was already applied as that new cap.
        const resolvedPermission = isDeferred
          ? oldPermission
          : (cfgRes?.permissionMode
              ?? (cfgRes?.blocked === true
                ? (p.permissionMode !== undefined ? nextPermission : oldPermission)
                : (watcher.permissionMode ?? (p.permissionMode !== undefined ? nextPermission : (impliedInPlaceTier ?? nextPermission)))))
        const permChanged = !isDeferred && resolvedPermission !== oldPermission
        const explicitPermChanged = p.permissionMode !== undefined && nextPermission !== oldPermission
        const acceptedInPlace = isDeferred
          || (isTurnActive
            ? cfgRes?.hotSwitched === true
            : (cfgRes?.hotSwitched !== false && (!explicitPermChanged || cfgRes?.hotSwitched === true)))
        if (!acceptedInPlace) {
          if (preAcquiredLease) this.leases.releaseBySession(r.meta.id)
        } else {
          const writes = isBuiltinDshBot ? oldWrites : (isDeferred ? oldWrites : resolvedPermission !== 'read')
          if (!isBuiltinDshBot && !r.botRuntime) {
            if (isDeferred) {
              // Only release a pending deferred write lease when the caller explicitly targeted `read` tier;
              // orthogonal deferred calls (e.g. `planMode: true` or an unmapped `modeId`) must not drop a
              // still-queued deferred write upgrade held on the adapter.
              const explicitReadTarget = p.permissionMode === 'read'
                || (p.permissionMode === undefined && prospectiveImpliedTier === 'read')
              if (explicitReadTarget) {
                if (!oldWrites) {
                  this.leases.releaseBySession(r.meta.id)
                }
                r.pendingDeferredWriteLease = false
              } else if (preAcquiredLease || hadPendingDeferredWriteLease) {
                r.pendingDeferredWriteLease = true
              }
            } else if (writes) {
              if (!preAcquiredLease && !oldWrites && !this.leases.get(nextCwd, r.meta.id)) {
                try {
                  this.leases.acquire(nextCwd, r.meta.id)
                } catch (err) {
                  r.pendingDeferredWriteLease = false
                  const targetSession = r.session
                  const closeOnRevertFail = (): void => {
                    if (targetSession && r.session !== targetSession) return
                    if (targetSession) {
                      r.off?.()
                      r.off = undefined
                      r.session = undefined
                    }
                    r.meta.writes = false
                    r.pendingDeferredWriteLease = false
                    this.leases.releaseBySession(r.meta.id)
                    this.persist()
                    if (targetSession) void targetSession.close().catch(() => undefined)
                    if (r.session === undefined) this.setState(r, 'idle', undefined)
                    this.nodeEvent(r, {
                      kind: 'notice',
                      tone: 'error',
                      code: 'E_LEASE_CONFLICT',
                      text: 'Could not revert unleased session after write-lease conflict; closed session.',
                    })
                  }
                  if (typeof r.agent.adapter.configure !== 'function') {
                    closeOnRevertFail()
                  } else {
                    try {
                      void Promise.resolve(r.agent.adapter.configure({ sessionId: r.meta.id, permissionMode: oldPermission })).then(
                        (res) => {
                          const revertRes = res as ConfigureSessionResult | undefined
                          if (revertRes && (revertRes.hotSwitched === false || revertRes.deferred === true)) {
                            closeOnRevertFail()
                          }
                        },
                        () => closeOnRevertFail(),
                      )
                    } catch {
                      closeOnRevertFail()
                    }
                  }
                  throw err
                }
              }
              r.pendingDeferredWriteLease = false
            } else {
              if (preAcquiredLease || oldWrites || hadPendingDeferredWriteLease) {
                this.leases.releaseBySession(r.meta.id)
              }
              r.pendingDeferredWriteLease = false
            }
            if (!isDeferred && permChanged && p.permissionMode !== undefined) {
              this.rememberWorkspace(nextCwd, resolvedPermission)
            }
          }
          const resolvedModel = p.model === null
            ? undefined
            : (typeof cfgRes?.model === 'string' && cfgRes.model.trim() ? cfgRes.model.trim() : nextModel)
          const resolvedEffort = p.effort === null
            ? undefined
            : (typeof cfgRes?.effort === 'string' && cfgRes.effort.trim() ? cfgRes.effort.trim() : nextEffort)
          const nextMeta: SessionMeta = { ...r.meta, permissionMode: isDeferred ? oldPermission : resolvedPermission, writes }
          delete nextMeta.model; delete nextMeta.effort; delete nextMeta.planMode; delete nextMeta.modeId
          if (resolvedModel !== undefined) nextMeta.model = resolvedModel
          if (resolvedEffort !== undefined) nextMeta.effort = resolvedEffort
          if (resolvedPlanMode !== undefined) nextMeta.planMode = resolvedPlanMode
          if (resolvedModeId !== undefined) nextMeta.modeId = resolvedModeId
          if (cfgRes?.availableModes !== undefined) {
            const modes = sanitizeModes(cfgRes.availableModes)
            if (modes !== undefined) nextMeta.availableModes = modes
          }
          r.meta = nextMeta
          if (touchesModeOrPerm) {
            r.modeEpoch = (r.modeEpoch ?? 0) + 1
            if (!isDeferred) r.leaseConflictReadOnlyFallback = false
          }
          if (!r.botRuntime) this.recordApplied(r.meta.agentId, { ...(p.model !== undefined ? { model: p.model === null ? null : (resolvedModel ?? p.model) } : {}), ...(p.effort !== undefined ? { effort: p.effort === null ? null : (resolvedEffort ?? p.effort) } : {}) })
          this.persist()
          if (!isDeferred && !watcher.sawModeChanged && (resolvedPlanMode !== prevPlanMode || resolvedModeId !== prevModeId || permChanged)) {
            this.nodeEvent(r, {
              kind: 'mode_changed',
              ...(resolvedPlanMode !== undefined ? { planMode: resolvedPlanMode } : {}),
              ...(resolvedModeId !== undefined ? { modeId: resolvedModeId } : {}),
              ...(permChanged ? { permissionMode: resolvedPermission } : {}),
            })
          }
          return { session: r.meta, ...(r.meta.engineRef ? { engineRef: r.meta.engineRef } : {}) }
        }
      }
      if (isTurnActive) {
        throw new ProtocolError('E_CONFLICT', 'finish the active turn before changing model, effort, permissions, mode or directory', { reason: 'turn_active', field: activeConflictField } as never)
      }
      const old = { ...r.meta }
      const impliedReopenTier = p.permissionMode === undefined && nextPlanMode !== true && nextModeId !== undefined
        ? resolveAgentNativeModeTier(r.agent, nextModeId)
        : undefined
      const reopenPermission = impliedReopenTier ?? nextPermission
      const writes = reopenPermission !== 'read'
      this.leases.releaseBySession(r.meta.id)
      r.pendingDeferredWriteLease = false
      if (writes && !r.botRuntime && !isBuiltinDshBot) {
        try {
          this.leases.acquire(nextCwd, r.meta.id)
        } catch (err) {
          if (old.writes) {
            try { this.leases.acquire(oldCwd, r.meta.id) } catch { /* best-effort restore */ }
          }
          throw err
        }
      }
      const watcher: { sawModeChanged: boolean; planMode?: boolean; modeId?: string; permissionMode?: 'read' | 'write' | 'full' } = { sawModeChanged: false }
      this.activeModeWatchers.set(r.meta.id, watcher)
      try {
        r.off?.(); await r.session?.close(); r.session = undefined
        // Clearing a model/effort/mode REMOVES the key: a frame carries JSON, and an explicit `undefined` is not JSON.
        const nextGitCommonDir = resolveGitCommonRoot(nextCwd)
        const nextMeta: SessionMeta = { ...r.meta, permissionMode: reopenPermission, writes, cwd: nextCwd, noProject: nextNoProject }
        if (nextGitCommonDir) nextMeta.gitCommonDir = nextGitCommonDir
        else delete nextMeta.gitCommonDir
        delete nextMeta.model
        delete nextMeta.effort
        delete nextMeta.planMode
        delete nextMeta.modeId
        if (nextModel !== undefined) nextMeta.model = nextModel
        if (nextEffort !== undefined) nextMeta.effort = nextEffort
        if (nextPlanMode !== undefined) nextMeta.planMode = nextPlanMode
        if (nextModeId !== undefined) nextMeta.modeId = nextModeId
        r.meta = nextMeta
        await this.ensureOpen(r)
      } catch (e) {
        r.meta = old
        this.leases.releaseBySession(r.meta.id)
        r.pendingDeferredWriteLease = false
        if (old.writes) {
          try { this.leases.acquire(oldCwd, r.meta.id) } catch { /* best-effort restore */ }
        }
        throw this.sessionFailure(e, 'E_AGENT_UNAVAILABLE', 'session reopen failed', { op: 'open' })
      } finally {
        this.activeModeWatchers.delete(r.meta.id)
      }
      if (!writes) this.leases.releaseBySession(r.meta.id)
      if (touchesModeOrPerm) {
        r.modeEpoch = (r.modeEpoch ?? 0) + 1
        r.leaseConflictReadOnlyFallback = false
      }
      if (!r.botRuntime) this.recordApplied(r.meta.agentId, { ...(p.model !== undefined ? { model: p.model === null ? null : (r.meta.model ?? p.model) } : {}), ...(p.effort !== undefined ? { effort: p.effort === null ? null : (r.meta.effort ?? p.effort) } : {}) })
      if (p.permissionMode !== undefined || nextCwd !== oldCwd) this.rememberWorkspace(nextCwd, reopenPermission)
      this.persist()
      if (!watcher.sawModeChanged && (r.meta.planMode !== prevPlanMode || r.meta.modeId !== prevModeId || reopenPermission !== oldPermission)) {
        this.nodeEvent(r, {
          kind: 'mode_changed',
          ...(r.meta.planMode !== undefined ? { planMode: r.meta.planMode } : {}),
          ...(r.meta.modeId !== undefined ? { modeId: r.meta.modeId } : {}),
          ...(reopenPermission !== oldPermission ? { permissionMode: reopenPermission } : {}),
        })
      }
      return { session: r.meta, ...(r.meta.engineRef ? { engineRef: r.meta.engineRef } : {}) }
      })
    }) as never)
    L.handle('node.session.commands', (async (p: ParamsOf<'node.session.commands'>) => {
      const r = this.rec(p.sessionId)
      const startModeEpoch = r.modeEpoch ?? 0
      let res: CommandListResult | undefined
      let fromLiveSession = false
      if (r.meta.state !== 'archived') {
        if (r.session !== undefined && r.session.state() !== 'closed' && typeof r.session.listCommands === 'function') {
          fromLiveSession = true
          res = await r.session.listCommands().catch(() => undefined)
        } else if (typeof r.agent.adapter.listCommands === 'function') {
          res = await r.agent.adapter.listCommands({ cwd: r.meta.cwd, sessionId: r.meta.id }).catch(() => undefined)
        }
      }
      const budgeted = res !== undefined
        ? fitCommandsAndModesBudget(res.commands, res.modes)
        : fitCommandsAndModesBudget(r.meta.commands ?? [], r.meta.availableModes)
      const commands = budgeted.commands
      const modes = budgeted.modes
      // Only adopt modeId/planMode from a live, settled session AND only when no concurrent configure/open/mode_changed
      // updated mode state while `listCommands()` was in flight (and not during a lease-conflict read-only fallback).
      // Catalog-only probes (`adapter.listCommands` while closed or mid-open) must never overwrite persisted session mode back to `'default'`.
      const allowModeSync = fromLiveSession && !r.leaseConflictReadOnlyFallback && (r.modeEpoch ?? 0) === startModeEpoch
      const planMode = allowModeSync && res?.planMode !== undefined ? res.planMode : r.meta.planMode
      const modeId = (allowModeSync ? cleanModeId(res?.modeId) : undefined) ?? r.meta.modeId
      r.meta.commands = commands
      if (modes !== undefined) r.meta.availableModes = modes
      if (planMode !== undefined) r.meta.planMode = planMode
      if (modeId !== undefined) r.meta.modeId = modeId
      this.persist()
      return {
        sessionId: r.meta.id,
        commands,
        ...(modes !== undefined ? { modes } : {}),
        ...(planMode !== undefined ? { planMode } : {}),
        ...(modeId !== undefined ? { modeId } : {}),
      }
    }) as never)
    L.handle('node.session.command', (async (p: ParamsOf<'node.session.command'>) => {
      const r = this.rec(p.sessionId)
      if (r.meta.state === 'archived') throw new ProtocolError('E_CONFLICT', 'the session is archived', { reason: 'session_archived' } as never)
      this.assertBotRuntimeHydrated(r)
      const command = p.command.trim().replace(/^\/+/, '').slice(0, 120)
      if (!command) throw new ProtocolError('E_VALIDATION', 'command must not be empty')
      const cmdLower = command.toLowerCase()
      const isCompact = cmdLower === 'compact'
        || (r.meta.commands?.some((c) => c.name.trim().replace(/^\/+/, '').toLowerCase() === cmdLower && c.modeAction === 'compact') ?? false)
      if (
        isCompact
        && (
          r.meta.state === 'running'
          || r.meta.state === 'waiting_user'
          || r.session?.state() === 'running'
          || (r.session?.pendingRequests() ?? 0) > 0
          || r.gate.isHeld()
        )
      ) {
        return {
          ok: false,
          handled: true,
          error: 'Finish the active turn before running /compact',
        }
      }
      const s = await this.ensureOpen(r)
      const prevPlanMode = r.meta.planMode
      const prevModeId = r.meta.modeId
      const watcher = { sawModeChanged: false }
      this.activeModeWatchers.set(r.meta.id, watcher)
      let rawRes: {
        ok: boolean
        handled?: boolean | undefined
        output?: string | undefined
        error?: string | undefined
        planMode?: boolean | undefined
        modeId?: string | undefined
        stateDelta?: Record<string, unknown> | undefined
      }
      try {
        if (typeof s.executeCommand === 'function') {
          const local = p.attachments?.length ? await this.attachments.prepare(p.sessionId, p.attachments) : undefined
          rawRes = await s.executeCommand({
            command,
            ...(p.args !== undefined ? { args: p.args } : {}),
            ...(local !== undefined ? { attachments: local } : {}),
          })
        } else if (r.agent.adapter.capabilities().commands === false) {
          rawRes = { ok: false, handled: false, error: 'Slash commands are not supported by this runtime' }
        } else {
          const text = p.args && p.args.trim() !== '' ? `/${command} ${p.args.trim()}` : `/${command}`
          const d = await r.queue.deliver(
            {
              text,
              when: 'now',
              inputId: randomUUID(),
              ...(p.attachments?.length ? { attachments: p.attachments } : {}),
            },
            s,
            (atts) => this.attachments.prepare(p.sessionId, atts),
            { isTurnHeld: () => r.gate.isHeld() },
          )
          this.pushQueue(r)
          if (d.landed === 'queue') this.scheduleQueueFlush(r)
          rawRes = {
            ok: d.landed !== 'rejected',
            handled: d.landed !== 'rejected',
            ...(d.reason ? { error: d.reason } : {}),
          }
        }
      } catch (e) {
        throw this.subagentFailure(e, 'session command failed')
      } finally {
        this.activeModeWatchers.delete(r.meta.id)
      }
      const modeId = cleanModeId(rawRes.modeId)
      const output = typeof rawRes.output === 'string' ? rawRes.output.slice(0, 64_000) : undefined
      const error = typeof rawRes.error === 'string' ? rawRes.error.slice(0, 2_000) : undefined
      if (typeof rawRes.planMode === 'boolean') r.meta.planMode = rawRes.planMode
      if (modeId !== undefined) r.meta.modeId = modeId
      if (typeof rawRes.planMode === 'boolean' || modeId !== undefined) {
        r.modeEpoch = (r.modeEpoch ?? 0) + 1
      }
      this.persist()
      // When the runtime explicitly reports `handled: false` (e.g. an unrecognized `/foo`
      // that the caller will fall back to sending as a normal prompt), do not pollute the
      // session transcript with a persistent error `command_result` card.
      if (rawRes.handled !== false) {
        this.nodeEvent(r, {
          kind: 'command_result',
          command,
          ...(p.args !== undefined ? { args: p.args } : {}),
          ok: rawRes.ok,
          ...(output !== undefined ? { output } : {}),
          ...(error !== undefined ? { error } : {}),
          ...(typeof rawRes.planMode === 'boolean' ? { planMode: rawRes.planMode } : {}),
          ...(modeId !== undefined ? { modeId } : {}),
        })
      }
      if (!watcher.sawModeChanged && ((typeof rawRes.planMode === 'boolean' && rawRes.planMode !== prevPlanMode) || (modeId !== undefined && modeId !== prevModeId))) {
        this.nodeEvent(r, {
          kind: 'mode_changed',
          ...(typeof rawRes.planMode === 'boolean' ? { planMode: rawRes.planMode } : {}),
          ...(modeId !== undefined ? { modeId } : {}),
        })
      }
      return {
        ok: rawRes.ok,
        ...(rawRes.handled !== undefined ? { handled: rawRes.handled } : {}),
        ...(output !== undefined ? { output } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(typeof rawRes.planMode === 'boolean' ? { planMode: rawRes.planMode } : {}),
        ...(modeId !== undefined ? { modeId } : {}),
        ...(rawRes.stateDelta !== undefined ? { stateDelta: rawRes.stateDelta } : {}),
      }
    }) as never)
    L.handle('node.workspace.create', (async (p: ParamsOf<'node.workspace.create'>) => this.createWorkspace(p)) as never)
    L.handle('node.session.list', ((p: ParamsOf<'node.session.list'>) => {
      const own = [...this.recs.values()].filter((r) => r.meta.agentId === p.agentId && r.meta.state !== 'archived' && (p.cwd === undefined || r.meta.cwd === p.cwd)).map((r) => r.meta)
      const sorted = own.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).slice(0, p.limit)
      const fits = (sessions: readonly SessionMeta[]) => utf8ByteLength(JSON.stringify({ sessions })) <= SESSION_LIST_MAX_BYTES
      if (fits(sorted)) return { sessions: sorted }
      const withoutCommands = sorted.map((s) => {
        if (s.commands === undefined) return s
        const { commands: _commands, ...rest } = s
        return rest
      })
      if (fits(withoutCommands)) return { sessions: withoutCommands }
      const withoutCommandsOrModes = withoutCommands.map((s) => {
        if (s.availableModes === undefined) return s
        const { availableModes: _availableModes, ...rest } = s
        return rest
      })
      if (fits(withoutCommandsOrModes)) return { sessions: withoutCommandsOrModes }
      const trimmed: SessionMeta[] = []
      let used = 15 // `{"sessions":[]}`
      for (const s of withoutCommandsOrModes) {
        const itemBytes = utf8ByteLength(JSON.stringify(s)) + (trimmed.length > 0 ? 1 : 0)
        if (trimmed.length > 0 && used + itemBytes > SESSION_LIST_MAX_BYTES) break
        trimmed.push(s)
        used += itemBytes
      }
      return { sessions: trimmed }
    }) as never)
    L.handle('node.sessions.status', (async (p: ParamsOf<'node.sessions.status'>) => this.handleSessionsStatus(p)) as never)
    L.handle('node.session.discover', (async (p: ParamsOf<'node.session.discover'>) => this.discoverExternalSessions(p)) as never)
    L.handle('node.session.import_history', (async (p: ParamsOf<'node.session.import_history'>) => this.importSessionHistory(p)) as never)
    L.handle('node.session.open', (async (p: ParamsOf<'node.session.open'>) => {
      const id = p.sessionId ?? `s_${randomUUID()}`
      return this.withSessionOpenLock(id, async () => {
      const agent = this.agent(p.agentId)
      // A worker conversation is an EXTRA conversation: permitted for `server-bot` agents OR an isolated
      // built-in worker Bot (`p.botRuntime`) running on a CLI/ACP executor.
      if (p.worker === true && agent.kind !== 'server-bot' && p.botRuntime === undefined) throw new ProtocolError('E_VALIDATION', 'worker sessions are only available to a server-bot agent', { agentId: p.agentId, ...(agent.kind !== undefined ? { kind: agent.kind } : {}) } as never)
      if (p.mode !== 'new' && p.engineRef === undefined && p.sessionId === undefined) throw new ProtocolError('E_NO_ENGINE_REF', 'resume/attach needs engineRef or sessionId')
      const existing = p.sessionId !== undefined ? this.recs.get(p.sessionId) : undefined
      if (agent.kind === 'super' && [...this.recs.values()].some(r => r.agent.id === agent.id && r.meta.id !== id && r.meta.state !== 'archived')) throw new ProtocolError('E_CONFLICT', 'Super Agent has one permanent conversation')
      const prevAgentId = existing?.agent.id
      const agentChanged = existing !== undefined && prevAgentId !== agent.id
      const nextBotRuntime = p.botRuntime !== undefined
        ? materializeBotExecutorSandbox({
            dataDir: this.o.stateDir,
            hubUrl: this.o.hubUrl,
            runtime: {
              ...p.botRuntime,
              docsEnabled: p.botRuntime.docsEnabled ?? this.docsPluginEnabled,
            },
            ...(p.cwd ? { cwd: p.cwd } : {}),
            ...(p.pluginMcp ? { pluginMcpServerName: p.pluginMcp.serverName || 'aa' } : {}),
            parentEnv: this.o.cliAgentHost?.enabled
              ? this.buildCliTerminalEnv(this.cliHomeDir())
              : (this.o.homeDir ? { ...process.env, HOME: this.o.homeDir } : process.env),
          })
        : (agentChanged ? undefined : existing?.botRuntime)
      // An isolated executor's workspace and provider settings belong to that executor only.
      const returningToDsh = agentChanged && existing?.botIsolationRequired && !nextBotRuntime
        && (agent.kind === 'server-bot' || agent.kind === 'super')
      const candidateCwd = nextBotRuntime
        ? resolveBotWorkingDir(nextBotRuntime, p.cwd ?? existing?.meta.cwd)
        : (p.cwd ?? (returningToDsh ? undefined : existing?.meta.cwd) ?? this.o.locations.workspace.path)
      let cwd: string
      if (nextBotRuntime) {
        if (candidateCwd !== nextBotRuntime.workspaceDir) {
          try {
            cwd = await this.validateCwd(candidateCwd)
          } catch {
            cwd = nextBotRuntime.workspaceDir
          }
        } else {
          cwd = nextBotRuntime.workspaceDir
        }
      } else if (p.startedBy === 'device' && p.mode !== 'new') {
        try {
          cwd = await this.validateCwd(candidateCwd)
        } catch {
          cwd = await this.validateCwd(this.o.locations.workspace.path)
        }
      } else {
        cwd = await this.validateCwd(candidateCwd)
      }
      const reqOpenModeId = cleanModeId(p.modeId)
      const impliedOpenTier = p.permissionMode === undefined && p.writes && reqOpenModeId !== undefined
        ? resolveAgentNativeModeTier(agent, reqOpenModeId)
        : undefined
      const permissionMode = p.permissionMode ?? (impliedOpenTier && impliedOpenTier !== 'read' ? impliedOpenTier : (p.writes ? 'write' : 'read'))
      if ((permissionMode !== 'read') !== p.writes) throw new ProtocolError('E_VALIDATION', 'permissionMode and writes must agree')
      if (p.mode === 'resume' || p.mode === 'attach') {
        const owner = p.engineRef !== undefined ? this.lineage.sessionFor(p.engineRef) : undefined
        if (owner !== undefined && owner !== id && [...this.recs.values()].some((r) => r.meta.id === owner && r.session?.state() !== 'closed' && r.session !== undefined)) throw new ProtocolError('E_SESSION_BOUND_ELSEWHERE', 'engine session already controlled by another session', { sessionId: owner } as never)
      }
      const prevCwd = existing?.meta.cwd
      const prevWrites = existing?.meta.writes ?? false
      const prevBotRuntime = existing?.botRuntime
      if (p.writes && !nextBotRuntime) {
        if (existing !== undefined && prevCwd !== undefined && prevCwd !== cwd) {
          this.leases.releaseBySession(id)
          existing.pendingDeferredWriteLease = false
        }
        this.leases.acquire(cwd, id) // per-session access; other agents keep their grants
        if (existing !== undefined) existing.pendingDeferredWriteLease = false
      } else if (existing !== undefined) {
        this.leases.releaseBySession(id)
        existing.pendingDeferredWriteLease = false
      }
      const prevModel = existing?.meta.model
      const prevEffort = existing?.meta.effort
      const prevPlanMode = existing?.meta.planMode
      const prevModeId = existing?.meta.modeId
      const isExternalAttach = p.mode === 'attach' && p.startedBy === 'device' && p.engineRef !== undefined
      const meta: SessionMeta = existing?.meta ?? {
        id, agentId: p.agentId, deviceId: this.localId,
        // The hub owns the visible title. A device never invents "New session"; it says "untitled" with titleSource default
        // and adopts the engine's own title later when the hub has not named it.
        title: p.title ?? '', titleSource: p.title !== undefined && p.title !== '' ? (isExternalAttach ? 'engine' : 'user') : 'default',
        cwd, ...(p.engineRef ? { engineRef: p.engineRef } : {}), state: 'idle', startedBy: p.startedBy ?? 'you', writes: p.writes,
        ...(p.taskId ? { taskId: p.taskId } : {}), ...(p.model !== undefined ? { model: p.model } : {}), ...(p.effort !== undefined ? { effort: p.effort } : {}),
        ...(typeof p.planMode === 'boolean' ? { planMode: p.planMode } : {}), ...(cleanModeId(p.modeId) ? { modeId: cleanModeId(p.modeId) } : {}),
        ...(p.worker === true ? { worker: true } : {}),
        createdAt: Date.now(), lastAt: Date.now(),
      }
      if (p.title !== undefined) { meta.title = p.title; meta.titleSource = p.title === '' ? 'default' : (isExternalAttach ? 'engine' : 'user') }
      if (returningToDsh) {
        delete meta.model
        delete meta.effort
        delete meta.modeId
        delete meta.planMode
      }
      if (p.model !== undefined) meta.model = p.model
      if (p.effort !== undefined) meta.effort = p.effort
      const reqModeId = cleanModeId(p.modeId)
      if (typeof p.planMode === 'boolean') {
        meta.planMode = p.planMode
        if (p.planMode === false && reqModeId === undefined && isPlanModeId(meta.modeId)) {
          delete meta.modeId
        } else if (p.planMode === true && reqModeId === undefined && meta.modeId !== undefined && !isPlanModeId(meta.modeId)) {
          delete meta.modeId
        }
      }
      if (reqModeId) meta.modeId = reqModeId
      if (p.worker === true) meta.worker = true
      meta.cwd = cwd
      const detectedGitCommonDir = nextBotRuntime ? undefined : resolveGitCommonRoot(cwd)
      if (detectedGitCommonDir) meta.gitCommonDir = detectedGitCommonDir
      else delete meta.gitCommonDir
      const botClampedReadOnly = Boolean(nextBotRuntime && isBotRuntimeReadOnlyClamped(nextBotRuntime))
      meta.writes = botClampedReadOnly ? false : p.writes
      meta.permissionMode = botClampedReadOnly ? 'read' : permissionMode
      if (botClampedReadOnly && nextBotRuntime?.permissionModeId) {
        meta.modeId = nextBotRuntime.permissionModeId
        meta.planMode = nextBotRuntime.permissionModeId === 'plan'
      }
      meta.noProject = p.noProject ?? existing?.meta.noProject ?? false
      // Resuming/attaching a CLI session the device discovered: reuse the engine's real name instead of a placeholder.
      if (existing === undefined && p.engineRef !== undefined && (meta.titleSource === 'default' || meta.titleSource === 'auto')) {
        const cachedTitle = this.discoveredMetaCache.get(`dev:${p.agentId}:${p.engineRef}`)?.title?.trim()
        const knownTitle = cleanSessionTitle(cachedTitle ?? this.discoverRef(p.engineRef, this.discoveryEngineOf(p.agentId, agent))?.title, { fromModel: false })
        if (knownTitle) { meta.title = knownTitle; meta.titleSource = 'engine' }
      }
      const r = existing ?? this.newRec(meta, agent)
      r.modeEpoch = (r.modeEpoch ?? 0) + 1
      r.leaseConflictReadOnlyFallback = false
      if (agentChanged) {
        r.agent = agent
        r.meta.agentId = p.agentId
        if (p.engineRef !== undefined) r.meta.engineRef = p.engineRef
        else delete r.meta.engineRef
      }
      if (nextBotRuntime !== undefined) {
        r.botRuntime = nextBotRuntime
        r.botIsolationRequired = true
        r.botId = nextBotRuntime.botId
      } else if (agentChanged) {
        delete r.botRuntime
        delete r.botIsolationRequired
        delete r.botId
      }
      const prevPluginMcp = existing?.pluginMcp
      const resolvePluginMcpUrl = (rawUrl?: string, rawPath?: string): string => {
        if (rawUrl && /^https?:\/\//i.test(rawUrl)) return rawUrl
        const httpBase = deriveHubHttpBase(this.o.hubUrl)
        const path = rawPath || '/api/v1/mcp/gateway'
        return `${httpBase}${path.startsWith('/') ? path : `/${path}`}`
      }
      const nextPluginMcp: PluginMcpMountConfig | undefined = p.pluginMcp !== undefined
        ? {
            serverName: p.pluginMcp.serverName || 'aa',
            url: resolvePluginMcpUrl(p.pluginMcp.url, p.pluginMcp.mcpPath),
            token: p.pluginMcp.token,
            ...(p.pluginMcp.epochId ? { epochId: p.pluginMcp.epochId } : {}),
          }
        : (agentChanged ? undefined : existing?.pluginMcp)
      if (nextPluginMcp !== undefined) r.pluginMcp = nextPluginMcp
      else delete r.pluginMcp
      const pluginMcpChanged = Boolean(
        prevPluginMcp?.url !== nextPluginMcp?.url
        || prevPluginMcp?.token !== nextPluginMcp?.token
        || prevPluginMcp?.serverName !== nextPluginMcp?.serverName,
      )
      this.recs.set(id, r)
      if (typeof p.turnCount === 'number' && p.turnCount > 0) {
        this.digest.seedTurnCount(id, p.turnCount)
      }
      const botRuntimeChanged = Boolean(
        (prevBotRuntime !== undefined && nextBotRuntime === undefined)
        || (nextBotRuntime && (
          prevBotRuntime?.botId !== nextBotRuntime.botId
          || prevBotRuntime?.botToken !== nextBotRuntime.botToken
          || prevBotRuntime?.configDir !== nextBotRuntime.configDir
          || prevBotRuntime?.mcpUrl !== nextBotRuntime.mcpUrl
          || prevBotRuntime?.memoryMcpUrl !== nextBotRuntime.memoryMcpUrl
          || prevBotRuntime?.providerAuth?.apiKey !== nextBotRuntime.providerAuth?.apiKey
          || prevBotRuntime?.providerAuth?.authToken !== nextBotRuntime.providerAuth?.authToken
          || prevBotRuntime?.providerAuth?.baseUrl !== nextBotRuntime.providerAuth?.baseUrl
          || prevBotRuntime?.authMode !== nextBotRuntime.authMode
          || prevBotRuntime?.permissionMode !== nextBotRuntime.permissionMode
          || prevBotRuntime?.permissionModeId !== nextBotRuntime.permissionModeId
          || prevBotRuntime?.executionStance !== nextBotRuntime.executionStance
          || prevBotRuntime?.nativeToolPolicy !== nextBotRuntime.nativeToolPolicy
          || prevBotRuntime?.codeWritePolicy !== nextBotRuntime.codeWritePolicy
          || prevBotRuntime?.docsEnabled !== nextBotRuntime.docsEnabled
        )),
      )
      // An explicit model/effort/mode/agent/botRuntime change on open reopens the engine session cleanly.
      if (existing !== undefined && r.session !== undefined && (
        agentChanged
        || (p.model !== undefined && p.model !== prevModel)
        || (p.effort !== undefined && p.effort !== prevEffort)
        || (typeof p.planMode === 'boolean' && p.planMode !== prevPlanMode)
        || (cleanModeId(p.modeId) !== undefined && cleanModeId(p.modeId) !== prevModeId)
        || (prevCwd !== undefined && cwd !== prevCwd)
        || (p.writes !== prevWrites)
        || botRuntimeChanged
        || pluginMcpChanged
      )) {
        r.off?.(); await r.session.close(); r.session = undefined
      }
      const isLazyResume = p.lazy === true && p.mode === 'resume' && p.engineRef !== undefined && !nextBotRuntime
      if (isExternalAttach || isLazyResume) {
        // Manual external session import and forked session registration attach metadata/lineage lazily without
        // blocking on spawning the native CLI or replaying ACP `session/load`; the runtime opens on first send.
        this.lineage.record(id, p.engineRef!)
      } else {
        try { await this.ensureOpen(r, p.mode); this.adoptEngineTitle(r) } catch (e) {
          r.pendingDeferredWriteLease = false
          if (r.meta.state === 'archived' || this.archivingSessions.has(id)) {
            this.leases.releaseBySession(id)
          } else if (existing === undefined) {
            if (p.writes) this.leases.releaseBySession(id)
            this.recs.delete(id)
          } else {
            if (prevCwd !== undefined) r.meta.cwd = prevCwd
            r.meta.writes = prevWrites
            this.leases.releaseBySession(id)
            if (prevWrites && prevCwd !== undefined && !prevBotRuntime) {
              try {
                this.leases.acquire(prevCwd, id)
              } catch {
                r.meta.writes = false
              }
            }
          }
          throw this.sessionFailure(e, 'E_AGENT_UNAVAILABLE', 'open failed', { op: 'open' })
        }
        if (p.startedBy === 'device' && r.meta.engineRef) {
          this.lineage.record(id, r.meta.engineRef)
          this.discoveryBaseline.markImported(p.agentId, r.meta.engineRef, r.meta.lastAt)
        }
      }
      if (!nextBotRuntime && (p.model !== undefined || p.effort !== undefined)) {
        this.recordApplied(p.agentId, { ...(p.model !== undefined ? { model: r.meta.model ?? p.model } : {}), ...(p.effort !== undefined ? { effort: r.meta.effort ?? p.effort } : {}) })
      }
      this.persist()
      // A programmatic read-only session (or isolated Bot sandbox) must not overwrite the user's saved
      // workspace/permission preferences. Explicit changes use node.session.configure.
      if (!nextBotRuntime) {
        this.rememberWorkspace(cwd, this.workspace.permissionMode)
      }
      return { session: r.meta, ...(r.meta.engineRef ? { engineRef: r.meta.engineRef } : {}) }
      })
    }) as never)
    L.handle('node.session.send', (async (p: ParamsOf<'node.session.send'>) => {
      // Wait for any in-flight `node.session.open` on the same session to finish updating `botRuntime.botToken`
      // before running the pre-turn live MCP probe, without holding the open lock across the turn execution.
      const pendingOpen = this.sessionOpenQueues.get(p.sessionId)
      if (pendingOpen) await pendingOpen.catch(() => undefined)
      const r = this.rec(p.sessionId)
      this.assertBotRuntimeHydrated(r)
      try {
        let s = await this.ensureOpen(r)
        const rawCaps = r.agent.adapter.capabilities()
        const deliveryCaps = deliveryCapabilitiesOf(rawCaps)

        // Batch 3 Rules #1, #3, #5, #6: For isolated Bot CLI/ACP executors (`claude`/`codex`/`antigravity`), run LIVE
        // pre-turn capability introspection + MCP endpoint freshness verification BEFORE prompting the model.
        // If any required Hub or Memory MCP tool/server is missing, disconnected, auth-revoked, or a personal
        // unauthorized MCP server leaked in, REFUSE to prompt and return `E_BOT_CIRCUIT_OPEN` + truthful `injectionAck`!
        // Transient dead-process races reopen cleanly once; transient 5xx/network Hub MCP probe blips surface as
        // retryable `E_AGENT_UNAVAILABLE` rather than falsely tripping permanent `E_BOT_CIRCUIT_OPEN`.
        let liveAck: NonNullable<import('@anywhereai/protocol').DeliverResult['injectionAck']> | undefined
        let probedNativeTools: string[] = extractNonMcpNativeTools(Array.isArray(rawCaps.probedNativeTools) ? rawCaps.probedNativeTools : [])
        if (p.contextEnvelope && r.botRuntime) {
          const rt = r.botRuntime
          const stripPrefix = (name: string, prefix: string): string => (name.startsWith(prefix) ? name.slice(prefix.length) : name)
          const isDeadProcessSnap = (snap: import('./adapters/types.ts').LiveCapabilitySnapshot): boolean =>
            snap.sessionDead === true
            || s.state() === 'closed'
            || (snap.mcpServerStatuses.length > 0 && snap.mcpServerStatuses.every((st) =>
              /ACP executor process is not running|claude(?: sdk)? session closed|codex session closed/i.test(st.error ?? ''),
            ))
          let mountedHub: string[] = []
          let mountedMem: string[] = []
          const statusMap = new Map<string, { name: string; status: string; error?: string; toolCount?: number; transient?: boolean }>()
          let isolated = true
          let liveVerified = false
          let liveMcpProbed = false
          const failureReasons: string[] = []
          const hardFailureReasons: string[] = []
          const transientFailureReasons: string[] = []

          if (typeof s.inspectCapabilities === 'function') {
            try {
              let snap = await s.inspectCapabilities()
              if (isDeadProcessSnap(snap)) {
                if (r.session === s) {
                  r.off?.()
                  r.off = undefined
                  r.session = undefined
                }
                await s.close().catch(() => undefined)
                s = await this.ensureOpen(r)
                if (typeof s.inspectCapabilities === 'function') {
                  snap = await s.inspectCapabilities()
                }
              }
              liveVerified = snap.liveVerified
              liveMcpProbed = snap.liveMcpProbed === true
              isolated = snap.isolated
              mountedHub = snap.mountedTools.map((t) =>
                t.trim().replace(/^(?:mcp__anywhere__|mcp_anywhere_|anywhere:|anywhere\/)/i, ''),
              )
              mountedMem = snap.mountedMemoryTools.map((t) =>
                t.trim().replace(/^(?:mcp__anywhere-memory__|mcp__anywhere_memory__|mcp_anywhere_memory_|anywhere-memory:|anywhere-memory\/|anywhere_memory:|anywhere_memory\/)/i, ''),
              )
              if (Array.isArray(snap.probedNativeTools) && snap.probedNativeTools.length > 0) {
                probedNativeTools = extractNonMcpNativeTools([...probedNativeTools, ...snap.probedNativeTools])
                this.syncAgentCapabilities(r.agent.id)
              }
              for (const st of snap.mcpServerStatuses) {
                statusMap.set(st.name, {
                  name: st.name,
                  status: st.status,
                  ...(st.error ? { error: st.error } : {}),
                  ...(st.toolCount !== undefined ? { toolCount: st.toolCount } : {}),
                  ...(st.transient === true ? { transient: true } : {}),
                })
                if (!rt.allowedMcpServerNames.includes(st.name)) {
                  isolated = false
                  const reason = `unauthorized MCP server mounted: ${st.name}`
                  failureReasons.push(reason)
                  hardFailureReasons.push(reason)
                }
              }
            } catch (err) {
              liveVerified = true
              const msg = err instanceof Error ? err.message : String(err)
              statusMap.set('anywhere', { name: 'anywhere', status: 'failed', error: msg })
              statusMap.set('anywhere-memory', { name: 'anywhere-memory', status: 'failed', error: msg })
              const reason = `live capability introspection failed: ${msg}`
              failureReasons.push(reason)
              hardFailureReasons.push(reason)
            }
          } else {
            liveVerified = true
            const reason = 'executor does not support live capability introspection'
            failureReasons.push(reason)
            hardFailureReasons.push(reason)
          }

          // Live stateless MCP probe with THIS Bot's bearer token catches mid-session token revocation or
          // server-side tool reduction even if the long-lived CLI child process still caches startup tool lists.
          // Skip duplicating the exact same HTTP probe when `s.inspectCapabilities()` already performed it
          // for this turn (e.g. isolated ACP sessions).
          if (liveVerified && !liveMcpProbed && failureReasons.length === 0) {
            const [hubProbe, memProbe] = await Promise.all([
              probeLiveMcpServerTools(rt.mcpUrl, rt.botToken),
              probeLiveMcpServerTools(rt.memoryMcpUrl, rt.botToken),
            ])
            if (!hubProbe.ok) {
              mountedHub = []
              statusMap.set('anywhere', {
                name: 'anywhere',
                status: 'failed',
                error: hubProbe.error ?? 'unreachable',
                toolCount: 0,
                ...(hubProbe.transient === true ? { transient: true } : {}),
              })
            } else {
              const liveSet = new Set(hubProbe.tools)
              const existing = statusMap.get('anywhere')
              const existingSt = existing?.status?.trim().toLowerCase()
              const hubConnectedUnenumerated = Boolean(
                existing
                && !existing.error
                && (existingSt === 'connected' || existingSt === 'ok' || existingSt === 'ready')
                && mountedHub.length === 0,
              )
              mountedHub = hubConnectedUnenumerated
                ? [...hubProbe.tools]
                : mountedHub.filter((t) => liveSet.has(t))
              if (existing && !existing.error) {
                statusMap.set('anywhere', { ...existing, toolCount: mountedHub.length })
              }
            }
            if (!memProbe.ok) {
              mountedMem = []
              statusMap.set('anywhere-memory', {
                name: 'anywhere-memory',
                status: 'failed',
                error: memProbe.error ?? 'unreachable',
                toolCount: 0,
                ...(memProbe.transient === true ? { transient: true } : {}),
              })
            } else {
              const liveMemSet = new Set(memProbe.tools)
              const existing = statusMap.get('anywhere-memory')
              const existingSt = existing?.status?.trim().toLowerCase()
              const memConnectedUnenumerated = Boolean(
                existing
                && !existing.error
                && (existingSt === 'connected' || existingSt === 'ok' || existingSt === 'ready')
                && mountedMem.length === 0,
              )
              mountedMem = memConnectedUnenumerated
                ? [...memProbe.tools]
                : mountedMem.filter((t) => liveMemSet.has(t))
              if (existing && !existing.error) {
                statusMap.set('anywhere-memory', { ...existing, toolCount: mountedMem.length })
              }
            }
          }

          const expectedHub = p.contextEnvelope.expectedTools ?? rt.expectedTools
          // Circuit Breaker Isolation (0.2.0): plugin enable/disable churn must never trip E_BOT_CIRCUIT_OPEN
          // when the CLI's cached tool list hasn't picked up a newly-enabled plugin tool yet; gate the hard
          // breaker check on `expectedKernelTools` when supplied, while still reporting full `mountedHub`.
          const expectedHubForBreaker = p.contextEnvelope.expectedKernelTools ?? expectedHub
          const expectedMem = p.contextEnvelope.expectedMemoryTools ?? rt.expectedMemoryTools
          const hubSet = new Set(mountedHub)
          const memSet = new Set(mountedMem)
          const missingHub = expectedHubForBreaker.filter((t) => !hubSet.has(t))
          const missingMem = expectedMem.filter((t) => !memSet.has(t))

          const hubTransient = statusMap.get('anywhere')?.transient === true
          const memTransient = statusMap.get('anywhere-memory')?.transient === true

          const wireStatuses: Array<{ name: string; status: string; error?: string; toolCount?: number }> = [...statusMap.values()].map((st) => ({
            name: st.name,
            status: st.status,
            ...(st.error ? { error: st.error } : {}),
            ...(st.toolCount !== undefined ? { toolCount: st.toolCount } : {}),
          }))
          for (const requiredServer of ['anywhere', 'anywhere-memory']) {
            const st = statusMap.get(requiredServer)
            const stLower = st?.status?.trim().toLowerCase()
            if (!st) {
              const reason = `required MCP server missing: ${requiredServer}`
              failureReasons.push(reason)
              hardFailureReasons.push(reason)
              wireStatuses.push({ name: requiredServer, status: 'missing', error: 'MCP server not mounted' })
            } else if (st.error || (stLower !== 'connected' && stLower !== 'ok' && stLower !== 'ready')) {
              const reason = `MCP server ${requiredServer} unhealthy (${st.status}${st.error ? `: ${st.error}` : ''})`
              failureReasons.push(reason)
              if (st.transient === true) transientFailureReasons.push(reason)
              else hardFailureReasons.push(reason)
            }
          }
          if (missingHub.length > 0) {
            const reason = `missing Hub MCP tools: ${missingHub.slice(0, 6).join(', ')}${missingHub.length > 6 ? ` (+${missingHub.length - 6})` : ''}`
            failureReasons.push(reason)
            if (!hubTransient) hardFailureReasons.push(reason)
          }
          if (missingMem.length > 0) {
            const reason = `missing Memory MCP tools: ${missingMem.join(', ')}`
            failureReasons.push(reason)
            if (!memTransient) hardFailureReasons.push(reason)
          }
          if (!isolated) {
            const reason = 'bot executor isolation violated'
            failureReasons.push(reason)
            hardFailureReasons.push(reason)
          }

          if (failureReasons.length > 0 && hardFailureReasons.length === 0 && transientFailureReasons.length > 0) {
            throw new ProtocolError('E_AGENT_UNAVAILABLE', `transient Hub MCP probe failure: ${transientFailureReasons.join('; ')}`)
          }

          liveAck = buildNodeInjectionAck(p.contextEnvelope, {
            mcpServersSupported: true,
            mountedTools: mountedHub,
            mountedMemoryTools: mountedMem,
            ...(probedNativeTools.length > 0 ? { probedNativeTools } : {}),
            mcpServerStatuses: wireStatuses,
            isolated,
            liveVerified,
          })

          if (failureReasons.length > 0) {
            return {
              sessionId: p.sessionId,
              inputId: p.inputId,
              landed: 'rejected' as const,
              queued: false,
              supportedModes: deliveryCaps.modes,
              code: 'E_BOT_CIRCUIT_OPEN',
              reason: failureReasons.join('; '),
              injectionAck: liveAck,
            }
          }
        }

        let contextPrefix = p.contextEnvelope ? formatContextEnvelope(p.contextEnvelope) : ''
        let entryText = p.text
        if (contextPrefix === '' && p.text.startsWith('[Anywhere Pre-Turn Context]')) {
          const split = splitContextEnvelopePrefix(p.text)
          if (split.prefix !== '') {
            contextPrefix = split.prefix
            entryText = split.body
          }
        }
        const trackDisplayInput =
          contextPrefix !== ''
          || p.hidden === true
          || (p.reviewComments?.length ?? 0) > 0
          || (p.quoteRefs?.length ?? 0) > 0
        if (trackDisplayInput) {
          r.displayInputs ??= new Map()
          if (r.displayInputs.size >= 200) {
            const oldest = r.displayInputs.keys().next().value
            if (oldest !== undefined) r.displayInputs.delete(oldest)
          }
          r.displayInputs.set(p.inputId, {
            text: entryText,
            hidden: p.hidden === true,
            ...(p.reviewComments?.length ? { reviewComments: p.reviewComments } : {}),
            ...(p.quoteRefs?.length ? { quoteRefs: p.quoteRefs } : {}),
          })
        }
        const prevQueueRev = r.queue.rev()
        let d: Awaited<ReturnType<typeof r.queue.deliver>>
        try {
          d = await r.queue.deliver(
            {
              text: entryText,
              ...(contextPrefix !== '' ? { contextPrefix } : {}),
              when: p.when,
              inputId: p.inputId,
              ...(p.stopAndSend === true ? { stopAndSend: true } : {}),
              ...(p.attachments?.length ? { attachments: p.attachments } : {}),
              ...(p.reviewComments?.length ? { reviewComments: p.reviewComments } : {}),
              ...(p.quoteRefs?.length ? { quoteRefs: p.quoteRefs } : {}),
              ...(p.clientMessageId ? { clientMessageId: p.clientMessageId } : {}),
              ...(p.origin ? { origin: p.origin } : {}),
              ...(typeof p.preview === 'string' && p.preview.trim() !== '' ? { preview: p.preview.trim().slice(0, 400) } : {}),
              ...(p.hidden === true ? { hidden: true } : {}),
            },
            s,
            (atts) => this.attachments.prepare(p.sessionId, atts),
            { isTurnHeld: () => r.gate.isHeld(), onQueueChanged: () => this.pushQueue(r) },
          )
        } catch (err) {
          if (trackDisplayInput) r.displayInputs?.delete(p.inputId)
          throw err
        }
        if (trackDisplayInput && d.landed === 'rejected') {
          r.displayInputs?.delete(p.inputId)
        }
        const queueChanged = r.queue.rev() !== prevQueueRev
        if (queueChanged || d.landed === 'queue' || r.lastPushedQueueRev === undefined) {
          this.pushQueue(r)
        }
        if (d.landed === 'queue') this.scheduleQueueFlush(r)
        const injectionAck = liveAck ?? (p.contextEnvelope && d.landed !== 'rejected'
          ? buildNodeInjectionAck(p.contextEnvelope, {
              mcpServersSupported: rawCaps.mcpServers === true,
              ...(probedNativeTools.length > 0 ? { probedNativeTools } : {}),
            })
          : undefined)
        const inlineQueue = (queueChanged || d.landed === 'queue' || r.queue.size() > 0) ? this.queueSnapshot(r) : undefined
        return {
          sessionId: p.sessionId,
          inputId: p.inputId,
          landed: d.landed,
          queued: d.landed === 'queue',
          ...(d.mode ? { mode: d.mode } : {}),
          ...(d.interrupted ? { interrupted: true } : {}),
          ...(d.stopAndSent ? { stopAndSent: true } : {}),
          supportedModes: deliveryCaps.modes,
          ...(d.landed === 'rejected' && (d.code === 'E_INTERRUPT_UNSUPPORTED' || d.code === 'steer_rejected')
            ? { fallbackActions: ['queue', 'ask', 'stop_and_send'] as const }
            : {}),
          ...(d.code ? { code: d.code } : {}),
          ...(d.reason ? { reason: d.reason } : {}),
          ...(inlineQueue ? { queue: inlineQueue } : {}),
          ...(injectionAck ? { injectionAck } : {}),
        }
      } catch (e) {
        // A runtime-side stable code (e.g. E_SESSION_ARCHIVED, E_MODEL_UNSUPPORTED, E_EFFORT_UNSUPPORTED) must reach
        // the hub instead of collapsing to E_INTERNAL; unknown failures stay E_INTERNAL.
        throw this.sessionFailure(e, 'E_INTERNAL', 'session send failed', { op: 'send' })
      }
    }) as never)
    L.handle('node.session.withdraw', ((p: ParamsOf<'node.session.withdraw'>) => {
      const r = this.rec(p.sessionId)
      const entry = r.queue.get(p.inputId)
      if (entry === undefined) return { withdrawn: false, code: 'not_queued', queue: this.queueSnapshot(r) }
      const ok = r.queue.withdraw(p.inputId)
      if (ok) {
        r.displayInputs?.delete(p.inputId)
        this.pushQueue(r)
      }
      return { withdrawn: ok, ...(ok ? {} : { code: 'not_queued' }), queue: this.queueSnapshot(r) }
    }) as never)
    L.handle('node.session.queue_edit', ((p: ParamsOf<'node.session.queue_edit'>) => {
      const r = this.rec(p.sessionId)
      const entry = r.queue.get(p.inputId)
      if (entry === undefined) return { updated: false, code: 'not_queued', queue: this.queueSnapshot(r) }
      if (!isUserQueueOrigin(entry.origin)) {
        return { updated: false, code: 'not_cancellable', queue: this.queueSnapshot(r) }
      }
      const ok = r.queue.update(p.inputId, p.text)
      if (ok) {
        const existingDisp = r.displayInputs?.get(p.inputId)
        if (existingDisp) r.displayInputs!.set(p.inputId, { ...existingDisp, text: p.text })
        this.pushQueue(r)
      }
      return { updated: ok, ...(ok ? {} : { code: 'not_queued' }), queue: this.queueSnapshot(r) }
    }) as never)
    L.handle('node.session.queue_steer', (async (p: ParamsOf<'node.session.queue_steer'>) => {
      const r = this.rec(p.sessionId)
      const initial = r.queue.get(p.inputId)
      if (initial === undefined) return { steered: false, code: 'not_queued', queue: this.queueSnapshot(r) }
      const pendingEditText = typeof p.text === 'string' && p.text.trim() !== '' ? p.text : undefined
      if (pendingEditText !== undefined && !isUserQueueOrigin(initial.origin)) {
        return { steered: false, code: 'not_cancellable', queue: this.queueSnapshot(r) }
      }
      const promptEntry = async (
        s: AdapterSession,
        item: QueueEntry,
        local: readonly LocalAttachment[] | undefined,
      ): Promise<void> => {
        this.rememberQueuedDisplayInput(r, item)
        if (item.hidden === true) await s.prompt(item.inputId, effectiveQueueText(item), item.origin, local, { hidden: true })
        else await s.prompt(item.inputId, effectiveQueueText(item), item.origin, local)
      }
      const queuePayloadOf = (item: QueueEntry, overrides?: { when?: QueueEntry['when']; interruptRequested?: boolean }) => ({
        inputId: item.inputId,
        text: item.text,
        ...(item.contextPrefix ? { contextPrefix: item.contextPrefix } : {}),
        ...(item.preview ? { preview: item.preview } : {}),
        ...(item.hidden === true ? { hidden: true } : {}),
        when: overrides?.when ?? item.when,
        ...(overrides?.interruptRequested ? { interruptRequested: true } : {}),
        ...(item.attachments?.length ? { attachments: item.attachments } : {}),
        ...(item.reviewComments?.length ? { reviewComments: item.reviewComments } : {}),
        ...(item.quoteRefs?.length ? { quoteRefs: item.quoteRefs } : {}),
        ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
        ...(item.origin ? { origin: item.origin } : {}),
      })
      try {
        const s = await this.ensureOpen(r)
        if (pendingEditText !== undefined) {
          const cur = r.queue.get(p.inputId)
          if (cur === undefined) return { steered: false, code: 'not_queued', queue: this.queueSnapshot(r) }
          if (!isUserQueueOrigin(cur.origin)) {
            return { steered: false, code: 'not_cancellable', queue: this.queueSnapshot(r) }
          }
          r.queue.update(p.inputId, pendingEditText)
          const existingDisp = r.displayInputs?.get(p.inputId)
          if (existingDisp) r.displayInputs!.set(p.inputId, { ...existingDisp, text: pendingEditText })
        }
        const entry = r.queue.get(p.inputId)
        if (entry === undefined) return { steered: false, code: 'not_queued', queue: this.queueSnapshot(r) }
        if (s.state() === 'idle' && !r.queue.isBusy()) {
          const local = entry.attachments?.length ? await this.attachments.prepare(p.sessionId, entry.attachments) : undefined
          const latest = r.queue.get(p.inputId)
          if (latest === undefined) {
            if (r.queue.consumeFlushed(p.inputId)) return { steered: true, landed: 'prompt', queue: this.queueSnapshot(r) }
            return { steered: false, code: 'not_queued', queue: this.queueSnapshot(r) }
          }
          if (s.state() === 'idle' && !r.queue.isBusy()) {
            r.queue.withdraw(latest.inputId)
            this.pushQueue(r)
            try {
              await r.queue.withPrompting(() => promptEntry(s, latest, local))
            } catch (err) {
              r.queue.enqueueFront(queuePayloadOf(latest))
              this.pushQueue(r)
              throw err
            }
            return { steered: true, landed: 'prompt', queue: this.queueSnapshot(r) }
          }
        }
        let failCode: 'steer_rejected' | 'unsupported' = 'unsupported'
        if (s.canSteer() && s.steer !== undefined) {
          const local = entry.attachments?.length ? await this.attachments.prepare(p.sessionId, entry.attachments) : undefined
          const latest = r.queue.get(p.inputId)
          if (latest === undefined) {
            if (r.queue.consumeFlushed(p.inputId)) return { steered: true, landed: 'prompt', queue: this.queueSnapshot(r) }
            return { steered: false, code: 'not_queued', queue: this.queueSnapshot(r) }
          }
          this.rememberQueuedDisplayInput(r, latest)
          const ok = await s.steer(latest.inputId, effectiveQueueText(latest), latest.origin, local)
          if (ok) {
            r.queue.withdraw(latest.inputId)
            this.pushQueue(r)
            return { steered: true, landed: 'steer', interrupted: true, queue: this.queueSnapshot(r) }
          }
          failCode = 'steer_rejected'
        }
        if (p.stopIfUnsupported === true) {
          // Explicit user interrupt click on a steer=false runtime (or after steer rejection):
          // place this exact entry at the queue front BEFORE cancelling so synchronous turn_ended flushes run it first.
          const latestBeforeCancel = r.queue.get(p.inputId)
          if (latestBeforeCancel === undefined) {
            if (r.queue.consumeFlushed(p.inputId)) return { steered: true, landed: 'prompt', queue: this.queueSnapshot(r) }
            return { steered: false, code: 'not_queued', queue: this.queueSnapshot(r) }
          }
          const snapshot = { ...latestBeforeCancel }
          r.queue.withdraw(snapshot.inputId)
          r.queue.enqueueFront(queuePayloadOf(snapshot, { when: 'now', interruptRequested: true }))
          this.pushQueue(r)
          if (s.cancel !== undefined) {
            await s.cancel()
          }
          const stillQueued = r.queue.get(snapshot.inputId)
          if (stillQueued === undefined) {
            this.pushQueue(r)
            if (r.queue.consumeFlushed(snapshot.inputId)) {
              return { steered: true, landed: 'prompt', interrupted: true, stopAndSent: true, queue: this.queueSnapshot(r) }
            }
            return { steered: false, code: 'not_queued', queue: this.queueSnapshot(r) }
          }
          if (s.state() === 'idle' && !r.queue.isBusy()) {
            const local = stillQueued.attachments?.length ? await this.attachments.prepare(p.sessionId, stillQueued.attachments) : undefined
            const latestIdle = r.queue.get(snapshot.inputId)
            if (latestIdle === undefined) {
              this.pushQueue(r)
              if (r.queue.consumeFlushed(snapshot.inputId)) {
                return { steered: true, landed: 'prompt', interrupted: true, stopAndSent: true, queue: this.queueSnapshot(r) }
              }
              return { steered: false, code: 'not_queued', queue: this.queueSnapshot(r) }
            }
            if (s.state() === 'idle' && !r.queue.isBusy()) {
              r.queue.withdraw(latestIdle.inputId)
              this.pushQueue(r)
              try {
                await r.queue.withPrompting(() => promptEntry(s, latestIdle, local))
              } catch (err) {
                r.queue.enqueueFront(queuePayloadOf(latestIdle, { interruptRequested: true }))
                this.pushQueue(r)
                throw err
              }
              return { steered: true, landed: 'prompt', interrupted: true, stopAndSent: true, queue: this.queueSnapshot(r) }
            }
          }
          this.scheduleQueueFlush(r)
          return { steered: true, landed: 'stop_and_send', interrupted: true, stopAndSent: true, queue: this.queueSnapshot(r) }
        }
        if (pendingEditText !== undefined) this.pushQueue(r)
        return { steered: false, code: failCode, queue: this.queueSnapshot(r) }
      } catch (e) {
        throw this.subagentFailure(e, 'queue steer failed')
      }
    }) as never)
    L.handle('node.session.answer', (async (p: ParamsOf<'node.session.answer'>) => {
      const r = this.rec(p.sessionId)
      const denied = p.decision === 'deny' || p.optionId === 'deny'
      const native = !!p.message && denied && (r.session?.takesAnswerMessage?.(p.requestId, denied) ?? false)
      const ok = (await r.session?.answer(p.requestId, { decision: p.decision, optionId: p.optionId, answers: p.answers, ...(native ? { message: p.message } : {}) })) ?? false
      if (ok) {
        this.nodeEvent(r, { kind: 'app_resolved', requestId: p.requestId, by: p.by, ...(p.decision ? { decision: p.decision } : {}), ...(p.optionId ? { optionId: p.optionId } : {}), ...(p.answers ? { answers: p.answers } : {}), ...(native ? { message: p.message } : {}) })
        if (r.session!.pendingRequests() === 0) {
          this.setState(r, (r.session!.state() === 'running' || r.gate.isHeld()) ? 'running' : 'idle', r.gate.workingMode())
        }
      }
      return { accepted: ok, ...(p.message ? { messageDelivered: ok && native } : {}) }
    }) as never)
    L.handle('node.session.stop', (async (p: ParamsOf<'node.session.stop'>) => {
      const r = this.rec(p.sessionId)
      const dropped = p.dropQueue ? r.queue.size() : 0
      if (p.dropQueue) {
        this.clearQueueFlushTimer(p.sessionId)
        for (const q of [...r.queue.all()]) {
          r.queue.withdraw(q.inputId)
          r.displayInputs?.delete(q.inputId)
        }
      }
      const wasHeld = r.gate.isHeld()
      const hadBg = r.gate.activeBackgroundCount() > 0
      const stopFn = r.session?.stopTask?.bind(r.session)
      const taskIdsToStop = p.stopBackgroundTasks === true
        ? r.gate.allTaskIds()
        : (p.stopBackgroundTasks !== false && (wasHeld || r.gate.finiteTaskIds().length > 0))
          ? r.gate.finiteTaskIds()
          : []
      // Cancel foreground turn and stop target background tasks in parallel so multi-task stops never stack timeouts.
      await Promise.all([
        r.session?.cancel(),
        ...(stopFn && taskIdsToStop.length > 0
          ? taskIdsToStop.map((tid) => stopFn(tid).catch(() => false))
          : []),
      ])
      if (p.stopBackgroundTasks === true) {
        if (wasHeld || taskIdsToStop.length > 0) r.gate.settleAborted(true, true)
      } else if (p.stopBackgroundTasks === false) {
        if (wasHeld) r.gate.settleAborted(false, false)
      } else if (wasHeld || taskIdsToStop.length > 0) {
        r.gate.settleAborted(true, false)
      }
      let leaseReleased = false
      if (p.releaseLease === true) {
        const releasedCount = this.leases.releaseBySession(r.meta.id)
        if (releasedCount > 0 || r.meta.writes || r.pendingDeferredWriteLease) {
          r.meta.writes = false
          r.pendingDeferredWriteLease = false
          this.persist()
        }
        leaseReleased = true
      }
      if (dropped > 0) this.pushQueue(r)
      return {
        stopped: r.session !== undefined || wasHeld || hadBg,
        droppedInputs: dropped,
        ...(leaseReleased ? { leaseReleased: true } : {}),
      }
    }) as never)
    L.handle('node.session.stop_task', (async (p: ParamsOf<'node.session.stop_task'>) => {
      const r = this.rec(p.sessionId)
      if (!r.session || typeof r.session.stopTask !== 'function') {
        return { stopped: false, supported: false }
      }
      const stopped = await r.session.stopTask(p.taskId).catch(() => false)
      if (stopped) {
        r.gate.markTaskStopped(p.taskId)
      }
      return { stopped, supported: true }
    }) as never)
    L.handle('node.session.archive', (async (p: ParamsOf<'node.session.archive'>) => {
      const r = this.rec(p.sessionId)
      if (r.agent.kind === 'super') throw new ProtocolError('E_FORBIDDEN', 'Super Agent has one permanent conversation')
      this.archivingSessions.add(p.sessionId)
      try {
        this.clearQueueFlushTimer(p.sessionId)
        for (const q of [...r.queue.all()]) r.queue.withdraw(q.inputId)
        await this.terminals.closeSession(p.sessionId)
        this.flushCoalescedDelta(p.sessionId)
        r.gate.dispose()
        r.off?.(); r.off = undefined; await r.session?.close(); r.session = undefined
        r.displayInputs?.clear()
        r.botRuntime = undefined
        r.capture = undefined
        await this.attachments.cleanupSession(p.sessionId).catch(() => undefined)
        this.leases.releaseBySession(r.meta.id)
        r.meta.writes = false
        r.pendingDeferredWriteLease = false
        if (r.meta.engineRef) {
          this.discoveryBaseline.markArchived(r.meta.agentId, r.meta.engineRef, r.meta.lastAt)
          const extKey = `${r.meta.agentId}\u0000${r.meta.engineRef}`
          this.pendingExternalSyncs.delete(extKey)
          if (this.activeExternalSessions.delete(extKey)) {
            this.reconcileActiveExternalWatchers()
          }
        }
        this.setState(r, 'archived')
        this.persist()
        return { archived: true }
      } finally {
        this.archivingSessions.delete(p.sessionId)
      }
    }) as never)
    L.handle('node.session.ask', ((p: ParamsOf<'node.session.ask'>) => this.ask(p)) as never)
    L.handle('node.session.transcript', ((p: ParamsOf<'node.session.transcript'>) => this.transcript(p)) as never)
    L.handle('node.session.digest_pull', ((p: ParamsOf<'node.session.digest_pull'>) => this.digestPull(p)) as never)
    // ── subagents (right-hand inspector panel, 2026-11-22 contract §1) ─────────────────────────────────────────
    /**
     * Read-only child-session catalog. An engine without the optional `listSubagents` capability answers
     * `supported:false` (the UI degrades to an event-derived list). A session that cannot even be opened is reported as
     * E_SUBAGENT_UNAVAILABLE so the hub can apply the same graceful downgrade instead of a 500.
     */
    /** Native session fork: the runtime copies its own conversation into a new engine session; the hub opens a new row. */
    L.handle('node.session.fork', (async (p: ParamsOf<'node.session.fork'>) => {
      const r = this.rec(p.sessionId)
      if (r.meta.state === 'archived') throw new ProtocolError('E_CONFLICT', 'the session is archived', { reason: 'session_archived' } as never)
      const forkOpts: ForkOptions = {
        ...(typeof p.upToAt === 'number' ? { upToAt: p.upToAt } : {}),
        ...(typeof p.upToTurn === 'number' ? { upToTurn: p.upToTurn } : {}),
        ...(typeof p.totalCompletedTurns === 'number' ? { totalCompletedTurns: p.totalCompletedTurns } : {}),
        ...(typeof p.historicalCut === 'boolean' ? { historicalCut: p.historicalCut } : {}),
      }
      // Fast path: if the source session is currently idle/closed and the adapter supports stateless offline fork
      // from persisted transcript (e.g. Claude JSONL), fork directly without spawning a new CLI process.
      if (
        (r.session === undefined || r.session.state() === 'closed')
        && r.meta.engineRef
        && typeof r.agent.adapter.forkOffline === 'function'
      ) {
        this.assertBotRuntimeHydrated(r)
        try {
          const out = await r.agent.adapter.forkOffline(
            r.meta.engineRef,
            p.boundary,
            { ...forkOpts, ...(r.botRuntime?.configDir ? { claudeRoot: r.botRuntime.configDir } : {}) },
          )
          if (typeof out.forkRef !== 'string' || out.forkRef === '') throw new ProtocolError('E_INTERNAL', 'the runtime returned no fork reference')
          return { forkRef: out.forkRef }
        } catch (e) { throw this.subagentFailure(e, 'fork failed') }
      }
      const s = await this.ensureOpen(r)
      if (typeof s.fork !== 'function') throw new ProtocolError('E_FORK_UNSUPPORTED', 'this runtime cannot fork', { hint: 'use ask/snapshot' } as never)
      try {
        const out = await s.fork(p.boundary, Object.keys(forkOpts).length > 0 ? forkOpts : undefined)
        if (typeof out.forkRef !== 'string' || out.forkRef === '') throw new ProtocolError('E_INTERNAL', 'the runtime returned no fork reference')
        return { forkRef: out.forkRef }
      } catch (e) { throw this.subagentFailure(e, 'fork failed') }
    }) as never)
    /**
     * In-place session rewind back to `keepCompletedTurns` completed root turns:
     *  - `keepCompletedTurns === 0`: close live runtime and clear `engineRef` (`mode: 'fresh_reset'`).
     *  - `keepCompletedTurns >= 1`: use adapter offline fork (Claude JSONL), `s.rewind()`, or historical `s.fork()`
     *    (`mode: 'native_rewind' | 'fork_swap'`); if the engine cannot natively rewind to an earlier turn, close
     *    the old runtime and clear `engineRef` (`mode: 'context_replay'`) so the hub can transparently replay prior
     *    turns on the next send.
     *  - NEVER mutates `permissionMode`, `modeId`, `planMode`, `writes`, `model`, `effort`, `leases`, or `modeEpoch`.
     *  - NEVER claims to revert local filesystem changes (`fileChangesReverted: false`).
     */
    L.handle('node.session.rewind', (async (p: ParamsOf<'node.session.rewind'>) => {
      return this.withSessionOpenLock(p.sessionId, async () => {
      const r = this.rec(p.sessionId)
      if (r.meta.state === 'archived') {
        throw new ProtocolError('E_CONFLICT', 'the session is archived', { reason: 'session_archived' } as never)
      }
      if ((r.agent.kind === 'super' || r.agent.kind === 'server-bot') && !r.botRuntime) {
        throw new ProtocolError('E_CAPABILITY_UNSUPPORTED', 'built-in permanent bot sessions cannot be rewound in place', {
          reason: 'dsh_builtin_permanent_session',
        } as never)
      }
      const inflightOpen = this.openingSessions.get(p.sessionId)
      if (inflightOpen) {
        await inflightOpen.catch(() => undefined)
      }
      const isBusy = r.gate.isHeld()
        || r.meta.state === 'running'
        || r.meta.state === 'waiting_user'
        || r.gate.finiteTaskIds().length > 0
      if (isBusy && p.stopIfRunning !== true) {
        throw new ProtocolError('E_CONFLICT', 'session is currently running; stop it before rewinding', {
          reason: 'session_running',
        } as never)
      }
      let stoppedRunningTurn = false
      if (isBusy && p.stopIfRunning === true) {
        const stopFn = r.session?.stopTask?.bind(r.session)
        const taskIdsToStop = r.gate.finiteTaskIds()
        await Promise.all([
          r.session?.cancel().catch(() => undefined),
          ...(stopFn && taskIdsToStop.length > 0
            ? taskIdsToStop.map((tid) => stopFn(tid).catch(() => false))
            : []),
        ])
        r.gate.settleAborted(true, false)
        stoppedRunningTurn = true
      }
      if (p.dropQueue !== false) {
        this.clearQueueFlushTimer(p.sessionId)
        let droppedAny = false
        for (const q of [...r.queue.all()]) {
          r.queue.withdraw(q.inputId)
          r.displayInputs?.delete(q.inputId)
          droppedAny = true
        }
        r.displayInputs?.clear()
        if (droppedAny) this.pushQueue(r)
      }

      const untrackEngineRef = (ref: string | undefined): void => {
        if (!ref) return
        const extKey = `${r.meta.agentId}\u0000${ref}`
        this.pendingExternalSyncs.delete(extKey)
        if (this.activeExternalSessions.delete(extKey)) {
          this.reconcileActiveExternalWatchers()
        }
      }

      const detachAndClose = async (): Promise<void> => {
        const prevRef = r.meta.engineRef
        r.off?.(); r.off = undefined
        const prevSession = r.session
        r.session = undefined
        r.capture = undefined
        await prevSession?.close().catch(() => undefined)
        untrackEngineRef(prevRef)
      }

      const finalizeRewind = (nextEngineRef: string | null): void => {
        const prevRef = r.meta.engineRef
        if (prevRef && prevRef !== nextEngineRef) untrackEngineRef(prevRef)
        if (nextEngineRef) {
          r.meta.engineRef = nextEngineRef
          this.lineage.record(r.meta.id, nextEngineRef)
        } else {
          delete r.meta.engineRef
        }
        r.meta.state = 'idle'
        delete r.meta.workingMode
        r.meta.lastAt = Date.now()
        this.discardCoalescedDelta(p.sessionId)
        this.link.outbox.clearSession(p.sessionId)
        this.persist()
        this.maybePresence()
      }

      const isDegradableRewindError = (err: unknown): string | undefined => {
        if (err instanceof ProtocolError) {
          if (err.code === 'E_FORK_UNSUPPORTED' || err.code === 'E_CAPABILITY_UNSUPPORTED' || err.code === 'E_UNSUPPORTED_METHOD' || err.code === 'E_NO_ENGINE_REF') {
            const detReason = (err.details as { reason?: unknown } | undefined)?.reason
            return typeof detReason === 'string' && detReason ? detReason : err.message.slice(0, 200)
          }
          return undefined
        }
        const rawCode = (err as { code?: unknown } | undefined)?.code
        if (rawCode === 'E_FORK_UNSUPPORTED' || rawCode === 'E_CAPABILITY_UNSUPPORTED' || rawCode === 'E_UNSUPPORTED_METHOD' || rawCode === 'NO_ENGINE_REF') {
          const detReason = ((err as { details?: { reason?: unknown } } | undefined)?.details)?.reason
          return typeof detReason === 'string' && detReason ? detReason : (err instanceof Error ? err.message : String(err)).slice(0, 200)
        }
        return undefined
      }

      this.discardCoalescedDelta(p.sessionId)
      this.link.outbox.clearSession(p.sessionId)

      // Universal clean reset before turn 1 (or when no engineRef has been created yet).
      if (p.keepCompletedTurns === 0 || !r.meta.engineRef) {
        await detachAndClose()
        finalizeRewind(null)
        return {
          rewound: true,
          mode: 'fresh_reset' as const,
          engineRef: null,
          fileChangesReverted: false as const,
          ...(stoppedRunningTurn ? { stoppedRunningTurn: true } : {}),
        }
      }

      const forkOpts: ForkOptions = {
        upToTurn: p.keepCompletedTurns,
        ...(typeof p.totalCompletedTurns === 'number' ? { totalCompletedTurns: p.totalCompletedTurns } : {}),
        ...(typeof p.upToAt === 'number' ? { upToAt: p.upToAt } : {}),
        historicalCut: true,
      }
      let fallbackReason: string | undefined

      // Fast path: stateless offline transcript fork when session is closed/idle (e.g. Claude JSONL).
      // If we just stopped a running turn on an adapter that supports offline transcript fork, close the live
      // process first so JSONL flushing settles and `forkOffline` runs cleanly without hitting `fork_busy`.
      if (stoppedRunningTurn && typeof r.agent.adapter.forkOffline === 'function') {
        await detachAndClose()
      }
      if (
        (r.session === undefined || r.session.state() === 'closed')
        && typeof r.agent.adapter.forkOffline === 'function'
      ) {
        this.assertBotRuntimeHydrated(r)
        try {
          const out = await r.agent.adapter.forkOffline(
            r.meta.engineRef,
            'last_turn_end',
            { ...forkOpts, ...(r.botRuntime?.configDir ? { claudeRoot: r.botRuntime.configDir } : {}) },
          )
          if (typeof out.forkRef === 'string' && out.forkRef !== '') {
            finalizeRewind(out.forkRef)
            return {
              rewound: true,
              mode: 'fork_swap' as const,
              engineRef: out.forkRef,
              fileChangesReverted: false as const,
              ...(stoppedRunningTurn ? { stoppedRunningTurn: true } : {}),
            }
          }
          fallbackReason = 'offline_fork_empty_ref'
        } catch (err) {
          const reason = isDegradableRewindError(err)
          if (!reason) throw this.subagentFailure(err, 'rewind failed')
          fallbackReason = reason
        }
      }

      // Live adapter path: try `s.rewind()` or historical `s.fork()` when supported by the runtime.
      if (fallbackReason === undefined) {
        const caps = r.agent.adapter.capabilities()
        const canTryLive = (r.session !== undefined && r.session.state() !== 'closed')
          || caps.fork !== 'none'
          || r.agent.adapter.kind === 'acp'
        if (canTryLive) {
          let s: AdapterSession | undefined
          try {
            s = await this.ensureOpen(r)
          } catch (err) {
            const reason = isDegradableRewindError(err)
            if (!reason) throw err
            fallbackReason = reason
          }
          if (s) {
            // Detach live event listener while rewinding so replay/teardown never leaks into the outbox.
            r.off?.(); r.off = undefined
            let reattachNeeded = false
            try {
              if (typeof s.rewind === 'function') {
                const res = await s.rewind({
                  keepCompletedTurns: p.keepCompletedTurns,
                  totalCompletedTurns: p.totalCompletedTurns,
                  upToAt: p.upToAt,
                })
                if (res.mode === 'native_rewind') {
                  reattachNeeded = true
                  finalizeRewind(res.engineRef)
                  return {
                    rewound: true,
                    mode: 'native_rewind' as const,
                    engineRef: res.engineRef,
                    fileChangesReverted: false as const,
                    ...(stoppedRunningTurn ? { stoppedRunningTurn: true } : {}),
                  }
                }
                await detachAndClose()
                finalizeRewind(res.engineRef)
                return {
                  rewound: true,
                  mode: 'fork_swap' as const,
                  engineRef: res.engineRef,
                  fileChangesReverted: false as const,
                  ...(stoppedRunningTurn ? { stoppedRunningTurn: true } : {}),
                }
              }
              if (typeof s.fork === 'function') {
                const out = await s.fork('last_turn_end', forkOpts)
                if (typeof out.forkRef === 'string' && out.forkRef !== '') {
                  await detachAndClose()
                  finalizeRewind(out.forkRef)
                  return {
                    rewound: true,
                    mode: 'fork_swap' as const,
                    engineRef: out.forkRef,
                    fileChangesReverted: false as const,
                    ...(stoppedRunningTurn ? { stoppedRunningTurn: true } : {}),
                  }
                }
                fallbackReason = 'fork_empty_ref'
              } else {
                fallbackReason = 'adapter_rewind_unsupported'
              }
            } catch (err) {
              const reason = isDegradableRewindError(err)
              if (!reason) {
                reattachNeeded = true
                throw this.subagentFailure(err, 'rewind failed')
              }
              fallbackReason = reason
            } finally {
              if (reattachNeeded && r.session === s && r.off === undefined) {
                r.off = s.onEvent((d) => { this.onAdapterEvent(r, d) })
              }
            }
          }
        } else {
          fallbackReason = 'runtime_no_native_rewind'
        }
      }

      // Honest graceful degradation: close old engine session, clear engineRef so the hub starts a clean
      // replacement engine session primed with bounded prior-turn replay on the next turn.
      await detachAndClose()
      finalizeRewind(null)
      return {
        rewound: true,
        mode: 'context_replay' as const,
        engineRef: null,
        fileChangesReverted: false as const,
        ...(fallbackReason ? { reason: fallbackReason } : {}),
        ...(stoppedRunningTurn ? { stoppedRunningTurn: true } : {}),
      }
      })
    }) as never)
    /** Prepare an independent native CLI handoff (e.g. Antigravity `session/fork` + atomic export to `antigravity-cli`). */
    L.handle('node.session.prepare_terminal_handoff', (async (p: ParamsOf<'node.session.prepare_terminal_handoff'>) => {
      const r = this.rec(p.sessionId)
      if (r.meta.state === 'archived') throw new ProtocolError('E_CONFLICT', 'the session is archived', { reason: 'session_archived' } as never)
      if (r.botRuntime !== undefined || r.botIsolationRequired === true) {
        throw new ProtocolError('E_FORBIDDEN', 'isolated Bot sessions cannot be handed off to personal CLI')
      }
      const engineRef = r.meta.engineRef ?? r.session?.engineRef?.()
      if (!engineRef) {
        throw new ProtocolError('E_NO_ENGINE_REF', 'session has no engine conversation yet')
      }
      if (typeof r.agent.adapter.prepareTerminalHandoff !== 'function') {
        throw new ProtocolError('E_UNSUPPORTED_METHOD', 'this runtime does not require device-side terminal handoff preparation')
      }
      try {
        const out = await r.agent.adapter.prepareTerminalHandoff({
          sessionId: r.meta.id,
          engineRef,
          ...(r.meta.cwd ? { cwd: r.meta.cwd } : {}),
        })
        const command = out.command?.trim()
        if (!command || /[\r\n\0]/.test(command)) {
          throw new ProtocolError('E_INTERNAL', 'runtime returned an invalid terminal handoff command')
        }
        return {
          mode: out.mode,
          command,
          ...(out.forkRef ? { forkRef: out.forkRef } : {}),
          ...(out.label ? { label: out.label } : {}),
        }
      } catch (e) {
        throw this.subagentFailure(e, 'terminal handoff preparation failed')
      }
    }) as never)
    // ── read-only file access for the inspector panel (device scopes apply inside the fs tools) ─────────────────
    /** Read one file the panel wants to show (an agent-presented file or a file the owner opened). */
    L.handle('node.file.read', (async (p: ParamsOf<'node.file.read'>) => this.readFile(p)) as never)
    /** Stat one file or directory for multi-format previews (PDF, image, media, large text). */
    L.handle('node.file.stat', (async (p: ParamsOf<'node.file.stat'>) => this.statFile(p)) as never)
    /** Read one binary range `[offset, offset+length)` as base64 (Orca chunked preview protocol). */
    L.handle('node.file.read_chunk', (async (p: ParamsOf<'node.file.read_chunk'>) => this.readFileChunk(p)) as never)
    /** List one directory the owner is browsing in the inspector. */
    L.handle('node.file.list', (async (p: ParamsOf<'node.file.list'>) => this.listFiles(p)) as never)
    /** Reveal one existing file or directory in this device's native OS file manager (Finder / Explorer / File Manager). */
    L.handle('node.file.reveal', (async (p: ParamsOf<'node.file.reveal'>) => {
      if (this.o.remoteFs) {
        throw new ProtocolError('E_UNSUPPORTED_METHOD', 'reveal in file manager is not supported on remote SSH hosts', {
          reason: 'remote_ssh_host',
        } as never)
      }
      try {
        return await revealLocalFile(p.path, this.deviceHome(), this.o.locations)
      } catch (e) { throw this.subagentFailure(e, 'file reveal failed') }
    }) as never)
    L.handle('node.subagent.list', (async (p: ParamsOf<'node.subagent.list'>) => {
      const r = this.rec(p.sessionId)
      // Passive inspector polling must never open an un-hydrated isolated Bot session on the personal CLI store.
      if ((r.botIsolationRequired || r.botId) && !r.botRuntime) {
        throw new ProtocolError('E_SUBAGENT_UNAVAILABLE', 'isolated bot session requires reopen with botRuntime', { sessionId: p.sessionId } as never)
      }
      // Passive inspector subagent polling must never respawn an already-crashed process in a loop.
      if ((r.session === undefined || r.session.state() === 'closed') && r.lastCrashExit !== undefined) {
        throw new ProtocolError(
          'E_SUBAGENT_UNAVAILABLE',
          r.lastCrashExit.reason ? `session exited (${r.lastCrashExit.reason})` : 'session exited abnormally',
          { sessionId: p.sessionId } as never,
        )
      }
      let s: AdapterSession
      try { s = await this.ensureOpen(r) } catch (e) { throw new ProtocolError('E_SUBAGENT_UNAVAILABLE', e instanceof Error ? e.message : 'session open failed', { sessionId: p.sessionId } as never) }
      if (typeof s.listSubagents !== 'function') return { supported: false, subagents: [] }
      try {
        const out = await s.listSubagents()
        return { supported: out.supported !== false, subagents: Array.isArray(out.subagents) ? out.subagents : [] }
      } catch (e) { throw this.subagentFailure(e, 'subagent list failed') }
    }) as never)
    /** Continue one `continuable` child. The host's own code is preserved (E_SUBAGENT_NOT_RESUMABLE / E_SUBAGENT_UNAVAILABLE); anything else is an internal fault. */
    L.handle('node.subagent.prompt', (async (p: ParamsOf<'node.subagent.prompt'>) => {
      const r = this.rec(p.sessionId)
      const s = await this.ensureOpen(r)
      if (typeof s.promptSubagent !== 'function') throw new ProtocolError('E_SUBAGENT_UNAVAILABLE', 'this engine cannot continue subagents')
      try {
        const out = await s.promptSubagent({ childId: p.childId, text: p.text, delivery: p.delivery, ...(p.requestId !== undefined ? { requestId: p.requestId } : {}) })
        return out.messageId !== undefined ? { messageId: out.messageId } : {}
      } catch (e) { throw this.subagentFailure(e, 'subagent prompt failed') }
    }) as never)
    L.handle('node.lease.acquire', (async (p: ParamsOf<'node.lease.acquire'>) => ({ lease: this.leases.acquire(await this.validateCwd(p.cwd), p.sessionId, p.ttlMs) })) as never)
    L.handle('node.lease.release', ((p: ParamsOf<'node.lease.release'>) => {
      const targetSessionId = p.sessionId ?? (p.leaseId ? this.leases.getById(p.leaseId)?.sessionId : undefined)
      const released = this.leases.release({ ...(p.leaseId ? { leaseId: p.leaseId } : {}), ...(p.sessionId ? { sessionId: p.sessionId } : {}), reason: p.reason })
      if (targetSessionId !== undefined && this.leases.all().every((l) => l.sessionId !== targetSessionId)) {
        const rec = this.recs.get(targetSessionId)
        if (rec && rec.meta.writes) {
          rec.meta.writes = false
          this.persist()
        }
      }
      return { released }
    }) as never)
    L.handle('node.tool.call', (async (p: ParamsOf<'node.tool.call'>) => {
      const t = this.tools.get(p.tool)
      // A tool the node did not declare in node.hello is refused with its own registry-backed code (open wire code:
      // protocol's ErrorObject allows E_* codes this older package does not list yet).
      if (t === undefined) throw new ProtocolError('E_TOOL_NOT_DECLARED' as never, 'tool is not declared by this device', { tool: p.tool } as never)
      if (t.decl.tier === 'act' || t.decl.tier === 'control') {
        this.agentActiveUntil = Math.max(this.agentActiveUntil, Date.now() + 30_000)
      }
      return { result: (await t.run(p.args)) ?? null }
    }) as never)
    L.handle('node.device.verb', (async (p: ParamsOf<'node.device.verb'>) => {
      if (this.o.remoteFs?.executeDeviceVerb) {
        return this.o.remoteFs.executeDeviceVerb(p)
      }
      return this.gitVerbs.execute(p)
    }) as never)
    L.handle('node.source.probe', (async (p: ParamsOf<'node.source.probe'>) => this.localSources.probe(p)) as never)
    L.handle('node.source.sync', (async (p: ParamsOf<'node.source.sync'>) => this.localSources.sync(p)) as never)
    L.handle('node.source.watch', (async (p: ParamsOf<'node.source.watch'>) => ({ watching: this.localSources.setWatches(p.sources) })) as never)
    L.handle('node.plugin.sync', (async (p: ParamsOf<'node.plugin.sync'>) => {
      const applied: string[] = []
      for (const [pluginId, state] of Object.entries(p.plugins ?? {})) {
        applied.push(pluginId)
        if (pluginId === 'anywhere.docs') {
          this.docsPluginEnabled = state.enabled === true
          for (const rec of this.recs.values()) {
            if (!rec.botRuntime) continue
            const nextDocs = this.docsPluginEnabled
            const clampedNow = !nextDocs && rec.botRuntime.codeWritePolicy === 'vault_only'
            rec.botRuntime = {
              ...rec.botRuntime,
              docsEnabled: nextDocs,
              ...(clampedNow
                ? {
                    codeWritePolicy: 'read_only',
                    permissionMode: 'read',
                    nativeToolPolicy: rec.botRuntime.nativeToolPolicy === 'deny_all' ? 'deny_all' : 'readonly_sandbox',
                  }
                : {}),
            }
            if (clampedNow) {
              rec.meta.permissionMode = 'read'
              rec.meta.writes = false
              if (rec.session && rec.meta.state === 'idle') {
                rec.off?.()
                await rec.session.close().catch(() => undefined)
                rec.session = undefined
              }
            }
          }
        }
      }
      const res = await this.o.onPluginSync?.(p.plugins ?? {})
      return {
        applied,
        ...(res && typeof res === 'object' && typeof res.vaultReplicaState === 'string'
          ? { vaultReplicaState: res.vaultReplicaState }
          : {}),
      }
    }) as never)
    L.onNotification('node.session.title_sync', (raw) => {
      const p = raw as { sessionId?: unknown; title?: unknown }
      if (typeof p?.sessionId !== 'string' || typeof p?.title !== 'string') return
      const title = p.title.trim()
      if (!title) return
      const r = this.recs.get(p.sessionId)
      if (!r || r.meta.state === 'archived') return
      r.meta.title = title.slice(0, 500)
      r.meta.titleSource = 'user'
      r.titleProvisional = false
      this.persist()
      this.syncNativeSession(r, { titleChanged: true })
    })
  }

  // ── transcript / digest / ask (read-only paths: they never touch a session's queue, lease, adapter session or event stream) ──
  private resolveTarget(id: string): { meta: SessionMeta; agent: AgentEntry; rec: Rec | undefined; recent: Array<{ role: 'user' | 'agent'; text: string; at?: number | undefined }> } {
    const r = this.recs.get(id)
    if (r !== undefined) return { meta: r.meta, agent: r.agent, rec: r, recent: [] }
    let found: DiscoveredSession | undefined
    const second = id.startsWith('dev:') ? id.indexOf(':', 4) : -1
    if (second > 4) {
      const agentId = id.slice(4, second)
      found = this.discoverRef(id.slice(second + 1), this.discoveryEngineOf(agentId, this.o.agents.find((a) => a.id === agentId)), (s) => this.metaOfDiscovered(s).id === id)
    } else {
      found = this.discover({ includeBackgroundPlugins: true }).find((s) => this.metaOfDiscovered(s).id === id)
    }
    if (found !== undefined) {
      const meta = this.metaOfDiscovered(found)
      return { meta, agent: this.agent(meta.agentId), rec: undefined, recent: found.recent }
    }
    const cached = this.discoveredMetaCache.get(id)
    if (cached !== undefined) {
      return { meta: cached, agent: this.agent(cached.agentId), rec: undefined, recent: [] }
    }
    throw new ProtocolError('E_SESSION_NOT_FOUND', 'unknown session', { sessionId: id } as never)
  }

  /** Bounded final-text view: per turn the query and the final reply (tools are never stored, so `includeTools` is accepted and ignored). */
  transcript(p: ParamsOf<'node.session.transcript'>): ResultOf<'node.session.transcript'> {
    const t = this.resolveTarget(p.sessionId)
    let events: Array<{ role: 'user' | 'agent'; text: string; turn?: number; seq?: number; at?: number; outcome?: string }> = []
    for (const e of this.digest.forSession(p.sessionId)) {
      if ((p.fromSeq !== undefined && e.seq < p.fromSeq) || (p.toSeq !== undefined && e.seq > p.toSeq)) continue
      const at = e.endedAt
      if ((e.queryText ?? '') !== '') events.push({ role: 'user', text: e.queryText ?? '', turn: e.turn, seq: e.seq, ...(e.startedAt !== undefined ? { at: e.startedAt } : {}) })
      events.push({ role: 'agent', text: e.replyText, turn: e.turn, seq: e.seq, ...(at !== undefined ? { at } : {}), outcome: e.outcome })
    }
    if (events.length === 0 && p.fromSeq === undefined && p.toSeq === undefined) events = t.recent.map((m) => ({ role: m.role, text: m.text, ...(m.at !== undefined ? { at: m.at } : {}) })) // discovered CLI session: head/tail window of its own transcript file
    let truncated = false
    if (p.tail !== undefined && events.length > p.tail) { events = events.slice(-p.tail); truncated = true }
    const kept: typeof events = []
    let budget = p.maxChars
    for (let i = events.length - 1; i >= 0; i--) { // newest first: the freshest text survives the budget
      const e = events[i]!
      if (budget <= 0) { truncated = true; break }
      const text = e.text.length > budget ? `${e.text.slice(0, Math.max(0, budget - 1))}…` : e.text
      if (text !== e.text) truncated = true
      kept.unshift({ ...e, text })
      budget -= text.length
    }
    return { events: kept.slice(-LIMITS.maxPageEvents) as never, truncated }
  }

  digestPull(p: ParamsOf<'node.session.digest_pull'>): ResultOf<'node.session.digest_pull'> {
    return this.digest.pull(p.sinceSeq, { sessionId: p.sessionId, limit: p.limit }) as never
  }

  private snapshotText(sessionId: string, recent: Array<{ role: 'user' | 'agent'; text: string }>): { text: string; turn: number; asOf: number } {
    const entries = this.digest.forSession(sessionId).slice(-8)
    let text = entries.map((e) => `[turn ${String(e.turn)}] user: ${e.queryText ?? ''}\n[turn ${String(e.turn)}] assistant (${e.outcome}): ${e.replyText.slice(0, 1_500)}`).join('\n')
    if (entries.length === 0) text = recent.map((m) => `${m.role === 'user' ? 'user' : 'assistant'}: ${m.text.slice(0, 1_500)}`).join('\n')
    const last = entries[entries.length - 1]
    return { text: text.slice(-12_000), turn: last?.turn ?? 0, asOf: last?.endedAt ?? Date.now() }
  }

  /**
   * Ask without disturbing (acp-fork-ask.md §5 ladder, device half). `fork` = ephemeral engine fork; `snapshot` = fresh no-tools
   * thread primed with the device-captured final texts. Anything the adapter cannot serve is `E_FORK_UNSUPPORTED` with
   * `details.hint` naming what is left (`digest` is always served by the hub). Never downgrades silently.
   */
  async ask(p: ParamsOf<'node.session.ask'>): Promise<ResultOf<'node.session.ask'>> {
    const t = this.resolveTarget(p.sessionId)
    const adapter = t.agent.adapter
    const caps = adapter.capabilities()
    const can = {
      fork: adapter.askSide !== undefined && caps.fork === 'native' && caps.ask.includes('fork'),
      snapshot: adapter.askSide !== undefined && caps.ask.includes('snapshot'),
      readonly_resume: adapter.askSide !== undefined && caps.resumeReadonlyVerified === true && caps.ask.includes('readonly_resume'),
    }
    const hint = [
      ...(can.snapshot && p.mode !== 'snapshot' ? ['snapshot'] : []),
      ...(can.readonly_resume && p.mode !== 'readonly_resume' ? ['readonly_resume'] : []),
      'digest',
    ]
    if (
      p.mode === 'digest' ||
      (p.mode === 'fork' && !can.fork) ||
      (p.mode === 'snapshot' && !can.snapshot) ||
      (p.mode === 'readonly_resume' && !can.readonly_resume)
    ) {
      throw new ProtocolError('E_FORK_UNSUPPORTED', `${adapter.kind} cannot serve ask mode '${p.mode}' on this device`, { hint, requested: p.mode } as never)
    }
    if (p.allowTools) throw new ProtocolError('E_VALIDATION', 'side questions never get tools', { field: 'allowTools' } as never)
    const cwd = t.meta.cwd ?? this.o.locations.workspace.path
    const snap = this.snapshotText(p.sessionId, t.recent)
    if ((p.mode === 'fork' || p.mode === 'readonly_resume') && t.meta.engineRef === undefined) {
      throw new ProtocolError('E_NO_ENGINE_REF', p.mode === 'fork' ? 'session has no engine session to fork' : 'session has no engine session to resume')
    }
    // fork boundary: the last COMPLETED turn the adapter session knows; a running turn is never part of the fork
    const lastTurnId = t.rec?.session?.lastTurnId?.()
    const asOf = snap.asOf
    try {
      const r = await adapter.askSide!({ mode: p.mode as 'fork' | 'snapshot' | 'readonly_resume', sessionId: p.sessionId, cwd, engineRef: t.meta.engineRef, lastTurnId, question: p.question, snapshot: snap.text, timeoutMs: p.timeoutMs, maxReplyChars: p.maxReplyChars })
      return {
        answer: r.text,
        modeUsed: p.mode,
        basedOn: {
          turn: snap.turn,
          asOf,
          includesInflight: r.includesInflight ?? ((p.mode === 'fork' || p.mode === 'readonly_resume') && lastTurnId === undefined && t.rec?.session?.state() === 'running'),
        },
        ...(r.forkRef ? { forkRef: r.forkRef } : {}),
      } as never
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code === 'TIMEOUT' || code === 'E_ASK_TIMEOUT') throw new ProtocolError('E_ASK_TIMEOUT', 'the side question timed out; its thread was reclaimed')
      if (code === 'E_FORK_UNSUPPORTED') throw new ProtocolError('E_FORK_UNSUPPORTED', e instanceof Error ? e.message : `${adapter.kind} cannot serve ask mode '${p.mode}' on this device`, { hint, requested: p.mode } as never)
      if (code === 'E_NO_ENGINE_REF') throw new ProtocolError('E_NO_ENGINE_REF', e instanceof Error ? e.message : 'session has no engine session to ask')
      throw new ProtocolError('E_AGENT_UNAVAILABLE', e instanceof Error ? e.message : 'side question failed')
    }
  }

  // ── MCP sync ────────────────────────────────────────────────────────────────────────────────────────────────────
  getLatestMcpSync(): NodeMcpSyncParams | null {
    if (this._latestMcpSync === null) return null
    return {
      revision: this._latestMcpSync.revision,
      agents: Object.fromEntries(
        Object.entries(this._latestMcpSync.agents).map(([k, v]) => [k, [...v]]),
      ),
    }
  }

  private isEligibleAgentIdForMcp(agentId: string): boolean {
    const id = agentId.trim()
    if (!id) return false
    const monitorId = this.o.monitorAgentId ?? process.env['ANYWHERE_BOT_AGENT_ID']
    const reporterId = this.o.reporterAgentId ?? process.env['ANYWHERE_REPORTER_AGENT_ID']
    if (
      id === BUILTIN_MONITOR_AGENT_ID ||
      id === BUILTIN_REPORTER_AGENT_ID ||
      id === BUILTIN_MONITOR_BOT_NAME ||
      id === BUILTIN_REPORTER_BOT_NAME ||
      isBuiltinWorkerBotName(id) ||
      (monitorId !== undefined && monitorId !== '' && id === monitorId) ||
      (reporterId !== undefined && reporterId !== '' && id === reporterId)
    ) {
      return false
    }
    const local = this.o.agents.find((a) => a.id === id)
    if (local !== undefined) {
      return isSuperAgentEligibleForMcp(
        { id: local.id, kind: local.kind, name: local.name },
        { monitorId, reporterId },
      )
    }
    return isSuperAgentEligibleForMcp(
      { id, kind: id === 'chief' ? 'super' : 'server-bot' },
      { monitorId, reporterId },
    )
  }

  async handleMcpSync(rawParams: unknown): Promise<NodeMcpSyncResult> {
    const parsed = NodeMcpSyncParamsSchema.safeParse(rawParams)
    if (!parsed.success) {
      throw new ProtocolError('E_VALIDATION', 'invalid node.mcp.sync params', { issues: parsed.error.issues } as never)
    }
    const { agents, revision } = parsed.data
    if (!isMcpRevisionNewer(revision, this._lastMcpRevision, this._seenMcpRevisions)) {
      this.o.log?.('debug', 'ignoring stale node.mcp.sync revision', {
        revision,
        lastAcceptedRevision: this._lastMcpRevision,
      })
      return NodeMcpSyncResultSchema.parse({
        applied: false,
        agentCount: Object.keys(this._latestMcpSync?.agents ?? {}).length,
        ...(this._lastMcpRevision !== null ? { revision: this._lastMcpRevision } : { revision }),
      })
    }

    const filteredAgents: Record<string, EffectiveMcpMount[]> = {}
    for (const [agentId, mounts] of Object.entries(agents)) {
      if (!this.isEligibleAgentIdForMcp(agentId)) {
        this.o.log?.('warn', 'stripped ineligible agent from node.mcp.sync', { agentId })
        continue
      }
      filteredAgents[agentId] = [...mounts]
    }

    const prevLastRevision = this._lastMcpRevision
    const prevLatestSync = this._latestMcpSync
    const wasSeen = this._seenMcpRevisions.has(revision)
    this._lastMcpRevision = revision
    this._seenMcpRevisions.add(revision)
    if (this._seenMcpRevisions.size > 256) {
      const oldest = this._seenMcpRevisions.values().next().value
      if (oldest !== undefined) this._seenMcpRevisions.delete(oldest)
    }
    const sanitized: NodeMcpSyncParams = { agents: filteredAgents, revision }
    this._latestMcpSync = sanitized

    const run = this._mcpSyncQueue.then(async () => {
      await this.o.onMcpSync?.(sanitized)
    })
    this._mcpSyncQueue = run.catch((err) => {
      this.o.log?.('warn', 'onMcpSync failed', { error: err instanceof Error ? err.message : String(err) })
    })
    try {
      await run
    } catch (err) {
      if (this._lastMcpRevision === revision) {
        this._lastMcpRevision = prevLastRevision
        this._latestMcpSync = prevLatestSync
      }
      if (!wasSeen) this._seenMcpRevisions.delete(revision)
      throw err
    }

    return NodeMcpSyncResultSchema.parse({
      applied: true,
      agentCount: Object.keys(filteredAgents).length,
      revision,
    })
  }

  // ── direct workspace & read-only file access (shared by Hub WS RPC and Desktop local loopback direct path) ─────
  listWorkspaces(): ResultOf<'node.workspace.list'> {
    return { ...this.workspaceDefaults(), home: this.o.remoteFs ? this.o.homeDir : this.deviceHome() }
  }

  async browseWorkspace(p: ParamsOf<'node.workspace.browse'>): Promise<ResultOf<'node.workspace.browse'>> {
    if (this.o.remoteFs) return this.o.remoteFs.browse(p.path ?? this.o.locations.workspace.path, p.showHidden === true)
    const isWin = process.platform === 'win32'
    if (p.path === WORKSPACE_DRIVES_ROOT) {
      if (!isWin) {
        throw new ProtocolError('E_VALIDATION', 'an absolute directory path is required', { reason: 'invalid_working_dir', path: p.path } as never)
      }
      return {
        path: WORKSPACE_DRIVES_ROOT,
        kind: 'drives' as const,
        drivesRoot: WORKSPACE_DRIVES_ROOT,
        home: this.deviceHome(),
        crumbs: [],
        entries: (await listWindowsDrives()).map((e) => ({ ...e })),
      }
    }
    let target: string
    if (p.path === undefined) {
      this.ensureDefaultWorkspaceDir()
      try {
        target = this.browseDir(this.o.locations.workspace.path)
      } catch {
        target = this.browseDir(this.deviceHome())
      }
    } else {
      target = this.browseDir(p.path)
    }
    const parent = this.workspaceParent(target)
    return {
      path: target,
      ...(isWin ? { drivesRoot: WORKSPACE_DRIVES_ROOT } : {}),
      home: this.deviceHome(),
      ...(parent !== undefined ? { parent } : {}),
      crumbs: this.workspaceCrumbs(target),
      entries: this.listWorkspaceDirs(target, p.showHidden === true),
    }
  }

  async createWorkspace(p: ParamsOf<'node.workspace.create'>): Promise<ResultOf<'node.workspace.create'>> {
    if (p.name === '.' || p.name === '..' || /[\/\\\0]/.test(p.name)) {
      throw new ProtocolError('E_VALIDATION', 'invalid project name', { reason: 'invalid_project_name' } as never)
    }
    if (this.o.remoteFs) {
      const res = await this.o.remoteFs.create(p.name, p.parent)
      this.rememberWorkspace(res.cwd, this.workspace.permissionMode)
      return res
    }
    // `parent` = the folder the browser is showing: create exactly one level below it, nothing deeper.
    if (p.parent !== undefined) {
      const parent = this.browseDir(p.parent)
      const cwd = real(join(parent, p.name))
      if (!within(cwd, parent)) throw new ProtocolError('E_FORBIDDEN', 'the folder must be inside its parent directory')
      if (existsSync(cwd)) {
        if (!statSync(cwd).isDirectory()) throw new ProtocolError('E_VALIDATION', 'a file with that name already exists', { reason: 'working_dir_not_directory', path: cwd } as never)
      } else {
        try { mkdirSync(cwd, { mode: 0o700 }) }
        catch (err) { throw new ProtocolError('E_FORBIDDEN', err instanceof Error ? err.message : 'cannot create directory') }
      }
      this.rememberWorkspace(cwd, this.workspace.permissionMode)
      return { cwd }
    }
    this.ensureDefaultWorkspaceDir()
    const root = this.sessionCwd(this.o.locations.workspace.path)
    const cwd = real(join(root, 'projects', p.name))
    if (!within(cwd, root)) throw new ProtocolError('E_FORBIDDEN', 'project must be inside the device workspace')
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    this.rememberWorkspace(this.sessionCwd(cwd), this.workspace.permissionMode)
    return { cwd }
  }

  async readFile(p: ParamsOf<'node.file.read'>): Promise<ResultOf<'node.file.read'>> {
    const t = this.tools.get('fs.read')
    if (t === undefined) throw new ProtocolError('E_AGENT_UNAVAILABLE', 'this device has no file reader')
    try {
      const targetPath = this.o.remoteFs ? p.path : resolveDeviceFilePath(p.path, this.deviceHome())
      const out = await t.run({ path: targetPath, ...(p.maxBytes !== undefined ? { maxBytes: p.maxBytes } : {}) }) as { path: string; text: string; bytes: number; truncated: boolean }
      return { path: out.path, text: out.text, bytes: out.bytes, truncated: out.truncated }
    } catch (e) { throw this.subagentFailure(e, 'file read failed') }
  }

  async statFile(p: ParamsOf<'node.file.stat'>): Promise<ResultOf<'node.file.stat'>> {
    try {
      if (this.o.remoteFs?.statFile) return await this.o.remoteFs.statFile(p.path)
      return statLocalFile(p.path, this.deviceHome(), this.o.locations)
    } catch (e) { throw this.subagentFailure(e, 'file stat failed') }
  }

  async readFileChunk(p: ParamsOf<'node.file.read_chunk'>): Promise<ResultOf<'node.file.read_chunk'>> {
    try {
      if (this.o.remoteFs?.readFileChunk) return await this.o.remoteFs.readFileChunk(p.path, p.offset, p.length)
      return readLocalFileChunk(p.path, this.deviceHome(), p.offset, p.length, this.o.locations)
    } catch (e) { throw this.subagentFailure(e, 'file chunk read failed') }
  }

  async listFiles(p: ParamsOf<'node.file.list'>): Promise<ResultOf<'node.file.list'>> {
    const t = this.tools.get('fs.list')
    if (t === undefined) throw new ProtocolError('E_AGENT_UNAVAILABLE', 'this device has no file lister')
    try {
      const targetPath = this.o.remoteFs ? p.path : resolveDeviceFilePath(p.path, this.deviceHome())
      const out = await t.run({ path: targetPath }) as { path: string; entries: { name: string; kind: 'file' | 'dir' | 'symlink' | 'other'; size?: number; mtimeMs?: number }[]; truncated: boolean }
      return { path: out.path, entries: out.entries, truncated: out.truncated }
    } catch (e) { throw this.subagentFailure(e, 'file list failed') }
  }

  // ── introspection for tests / desktop ───────────────────────────────────────────────────────────────────────────
  sessionIds(): string[] { return [...this.recs.keys()] }
  sessionMeta(id: string): SessionMeta | undefined { return this.recs.get(id)?.meta }
}
