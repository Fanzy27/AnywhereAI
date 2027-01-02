/**
 * AgentAdapter: the device-side contract between the session manager and one agent engine.
 * Reconciles platform/docs/chat-agent-adapter.md (web-facing AgentAdapter: detect/listModels/listSessions/open/prompt/steer/
 * cancel/answer*) with the wire protocol: adapters emit protocol `SessionEventDraft`s (no durable seq; `source` carries the
 * stream id + per-stream counter used for replay de-duplication) and answer approvals with the protocol's
 * allow_once / allow_always / deny + optionId. Own work.
 *
 * Differences to chat-agent-adapter.md (all deliberate):
 *  - events are protocol drafts, not web `AgentEvent`s (the web projector `toAgentEvents` makes those on the client);
 *  - `events` is a callback (`onEvent`) per session instead of one AsyncIterable per adapter, so each event carries its
 *    platform sessionId and back-pressure is handled by the outbox;
 *  - queue / steer-or-queue / when-semantics live ABOVE the adapter (sessions/queue.ts); the adapter only exposes
 *    `prompt` (start a turn), optional `steer` and `cancel`;
 *  - `answer` takes the protocol decision (and optionId / question answers) instead of a bare string.
 */
import type { SessionEventDraft, ApprovalDecision, AgentCapabilities, CliCompatStatus, CliProbeStatus, CliDiagnostic, InputOrigin, SubagentEntry, SlashCommandDecl, AgentModeDecl, WorkingMode, AttachmentMediaError } from '@anywhereai/protocol'
import type { SupervisedProcess } from '../runtime/supervisor.ts'
import type { ResolvedBotRuntime } from '../bot-executor-isolation.ts'

/** Live runtime capability & MCP tool verification snapshot returned by an isolated Bot `AdapterSession`. */
export interface LiveCapabilitySnapshot {
  readonly liveVerified: boolean
  /** True when `inspectCapabilities()` already performed stateless live `tools/list` HTTP probes for this turn. */
  readonly liveMcpProbed?: boolean | undefined
  /** True when the underlying local adapter session/process was already closed or disconnected (caller should reopen once before tripping circuit breaker). */
  readonly sessionDead?: boolean | undefined
  readonly isolated: boolean
  readonly mountedTools: readonly string[]
  readonly mountedMemoryTools: readonly string[]
  /** Dynamically probed non-MCP native executor tools observed in the live session (when available). */
  readonly probedNativeTools?: readonly string[] | undefined
  readonly mcpServerStatuses: readonly {
    readonly name: string
    readonly status: string
    readonly error?: string | undefined
    readonly toolCount?: number | undefined
    /** True when the probe failure was a transient network/timeout/5xx error (not deterministic auth/capability loss). */
    readonly transient?: boolean | undefined
  }[]
}

export interface LocalAttachment {
  id: string
  name: string
  kind: 'image' | 'file' | 'paste'
  mediaType?: string | undefined
  size?: number | undefined
  ref?: string | undefined
  localPath: string
  /** Normalized PNG/JPEG sibling path on disk when an image was transcoded/re-encoded for executor compatibility. */
  normalizedLocalPath?: string | undefined
  /** Original declared/sniffed image MIME before automatic normalization (e.g. `image/webp` -> `image/png`). */
  originalMediaType?: string | undefined
  /** Structured preflight error when an image attachment is corrupted, mismatched, oversized, or unconvertible. */
  imageError?: AttachmentMediaError | undefined
  base64Image?: string | undefined
}

export type PermissionTier = 'read' | 'write' | 'full'

export interface RemoteExecResult {
  code: number | null
  stdout: string
  stderr: string
}

export interface RemoteExecutableResolveOptions {
  /** Primary executable command name or path to resolve. */
  command: string
  /** Optional ordered fallback command aliases (checked in order after/with `command`). */
  commands?: readonly string[] | undefined
  /** Optional extra search directories on the remote host. */
  extraDirs?: readonly string[] | undefined
  /** Optional prefix args passed before `--version` / `-V` when probing for namesake disambiguation. */
  versionArgs?: readonly string[] | undefined
  /** When true, a binary that exits non-zero on `--version`/`-V` is treated as an unrelated namesake (e.g. FreeSurfer `dsh`) and skipped. */
  refusedVersionIsAnotherProgram?: boolean | undefined
  /** When true, skip IDE launcher shims (e.g. `Antigravity.app/Contents/MacOS/agy`). */
  excludeAntigravityIde?: boolean | undefined
  /** When true, skip VS Code Copilot extension shims. */
  excludeVsCodeCopilot?: boolean | undefined
  /** Optional env overrides applied when running namesake version probes. */
  env?: Readonly<Record<string, string>> | undefined
  /** Optional env variable names to unset when running namesake version probes. */
  stripEnv?: readonly string[] | undefined
}

/**
 * Pluggable process transport for running agent CLIs on a remote host (e.g. SSH stdio relay via `ssh -T`).
 * Never uses port forwarding (`-L/-R/-D`).
 */
export interface RemoteSpawnTransport {
  readonly id: string
  readonly label: string
  /** Spawn a long-lived or one-shot stdio command on the remote host. */
  spawn(opts: {
    command: string
    args: string[]
    cwd?: string
    env?: Record<string, string>
    /**
     * When true, run inside a detached remote stdio bridge (when supported by the remote host) so
     * transient SSH / Wi-Fi / VPN disconnects never kill the remote process or its background tasks
     * and output is automatically replayed upon reconnect.
     */
    persistent?: boolean
  }): SupervisedProcess
  /** Run a short bounded command on the remote host. */
  exec(opts: {
    command: string
    args?: string[]
    cwd?: string
    env?: Record<string, string>
    timeoutMs?: number
    stdin?: string
  }): Promise<RemoteExecResult>
  /** Resolve an executable on the remote host's PATH + extraDirs. */
  which(command: string, extraDirs?: readonly string[]): Promise<string | undefined>
  /** Resolve an executable walking all remote PATH matches while skipping IDE/VS Code shims and refused namesakes. */
  resolveExecutable?(opts: RemoteExecutableResolveOptions): Promise<string | undefined>
  /** Invalidate any cached remote executable lookups (e.g. after CLI upgrade or explicit recheck). */
  invalidateWhichCache?(): void
}

export type ExternalRunState = 'idle' | 'running' | 'waiting_user'

export interface ImportedHistoryBatch {
  title?: string | undefined
  cwd?: string | undefined
  model?: string | undefined
  createdAt?: number | undefined
  lastAt?: number | undefined
  events: SessionEventDraft[]
  nextSourceSeq: number
  hasMore: boolean
  truncated: boolean
  totalMessages?: number | undefined
  mirroredForResume?: boolean | undefined
  inProgress?: boolean | undefined
  externalState?: ExternalRunState | undefined
  workingMode?: WorkingMode | undefined
}

export interface CliCompatibilityInfo {
  readonly status: CliCompatStatus
  readonly installedVersion?: string | undefined
  readonly minimumVersion?: string | undefined
  readonly warning?: string | undefined
  readonly upgradeHint?: string | undefined
  readonly probeStatus?: CliProbeStatus | undefined
}

export interface DetectResult {
  found: boolean
  path?: string
  version?: string
  signedIn: 'yes' | 'no' | 'unknown'
  compatStatus?: CliCompatStatus | undefined
  minimumVersion?: string | undefined
  compatWarning?: string | undefined
  upgradeHint?: string | undefined
  probeStatus?: CliProbeStatus | undefined
  diagnostics?: readonly CliDiagnostic[] | undefined
}

export interface ModelInfo {
  id: string
  name: string
  /** Provider-advertised context window in tokens, when known. */
  contextWindow?: number
  /** Reasoning levels the engine accepts for this model; absent/empty = no effort knob. */
  efforts?: string[]
  /** Level the engine uses when the caller passes none. */
  defaultEffort?: string
  /** The runtime's own default model (OAR `ModelEntry.default`). */
  default?: boolean
}

/**
 * What one agent currently serves: the device catalogue behind `node.agent.catalog`. `source:'runtime'` = read from the
 * engine; `source:'static'` = the adapter's declared fallback (never presented as a live capability).
 */
export interface CatalogInfo {
  models: ModelInfo[]
  /** Current model/effort as reported by the runtime (facts, not the user's last click). */
  model?: string
  effort?: string
  /** false = a change only applies to the next session (the running turn keeps its model). */
  canSwitch: boolean
  source: 'runtime' | 'static'
}

/** Meta of an engine-side session (what discovery and `thread/list` return). */
export interface EngineSessionMeta {
  engineRef: string
  cwd?: string | undefined
  title: string
  /** True when `title` was derived from the first user prompt rather than an explicit native title (`custom-title`/`ai-title`/`summary`). */
  titleFromPrompt?: boolean | undefined
  lastAt?: number | undefined
  createdAt?: number | undefined
  startedBy: 'device'
  /** Parent engine session when this one is a sub-agent / fork. */
  parentEngineRef?: string | undefined
  /** True when this transcript belongs to an internal subagent/sidechain rather than a top-level or user-forked session. */
  isSubagent?: boolean | undefined
  /** Earlier engine ids this session was resumed from (resume may mint a new id). */
  resumedFrom?: string[] | undefined
  agentPath?: string[] | undefined
  /** `claude` | `codex` | ACP dialect id. */
  engine: string
  model?: string | undefined
  messageCount?: number | undefined
  sourceStore?: string | undefined
  sourceLabel?: string | undefined
  filePath?: string | undefined
  canImportHistory?: boolean | undefined
  /** Live external run state observed from the native store/transcript. */
  externalState?: ExternalRunState | undefined
  /** Non-agent background monitoring sub-mode observed from the native transcript. */
  workingMode?: WorkingMode | undefined
  /** True when identified as a background plugin observer session (e.g. claude-mem). */
  isBackgroundPlugin?: boolean | undefined
  /** Short identifier of the background plugin that created this session (e.g. 'claude-mem', 'observer'). */
  backgroundPlugin?: string | undefined
}

export interface PluginMcpMountConfig {
  serverName: string
  url: string
  token: string
  epochId?: string | undefined
}

export interface OpenOptions {
  /** Platform session id; every emitted draft carries it. */
  sessionId: string
  cwd: string
  /** Resume this engine session. */
  engineRef?: string | undefined
  model?: string | undefined
  effort?: string | undefined
  /** Permission tier: read -> plan / read-only, write -> acceptEdits / workspace-write, full -> bypass / danger. */
  mode?: PermissionTier | undefined
  /** Extra system prompt (Claude `--append-system-prompt`). */
  system?: string | undefined
  /** Display name for engines that keep one natively (DSH bot name, `--name`). Empty = engine default. */
  title?: string | undefined
  /**
   * Open one EXTRA worker conversation of this agent (monitor worker round): the engine starts a separate native
   * session with its own context instead of binding the agent's permanent conversation. `server-bot` agents only.
   */
  worker?: boolean | undefined
  /** Optional incremental third-party plugin HTTP MCP gateway (`aa`) binding (0.2.0 Phase 1). */
  pluginMcp?: PluginMcpMountConfig | undefined
  /** Initial plan mode / agent mode selection. */
  planMode?: boolean | undefined
  modeId?: string | undefined
  /** Isolated per-Bot runtime configuration (`claude` / `codex` Batch 3 Bot executors). */
  botRuntime?: ResolvedBotRuntime | undefined
  /** Strictly scoped per-session attachment directory (`<attachmentsRoot>/<safeSessionId>`) for read-only attachment inspection. */
  sessionAttachmentDir?: string | undefined
}

export interface CommandListResult {
  commands: SlashCommandDecl[]
  modes?: AgentModeDecl[] | undefined
  planMode?: boolean | undefined
  modeId?: string | undefined
  source?: 'runtime' | 'static' | undefined
}

export interface ExecuteCommandOptions {
  command: string
  args?: string | undefined
  attachments?: readonly LocalAttachment[] | undefined
  signal?: AbortSignal | undefined
}

export interface ExecuteCommandResult {
  ok: boolean
  handled?: boolean | undefined
  output?: string | undefined
  error?: string | undefined
  planMode?: boolean | undefined
  modeId?: string | undefined
  stateDelta?: Record<string, unknown> | undefined
}

export interface ConfigureSessionOptions {
  sessionId: string
  permissionMode?: PermissionTier | undefined
  model?: string | null | undefined
  effort?: string | null | undefined
  planMode?: boolean | null | undefined
  modeId?: string | null | undefined
}

export interface ConfigureSessionResult {
  hotSwitched?: boolean | undefined
  /** True when the change was accepted and deferred until the active turn finishes (do NOT close/reopen the session). */
  deferred?: boolean | undefined
  /** True when a requested modeId escalation was blocked by the active permission tier cap. */
  blocked?: boolean | undefined
  model?: string | undefined
  effort?: string | undefined
  planMode?: boolean | undefined
  modeId?: string | undefined
  permissionMode?: PermissionTier | undefined
  availableModes?: AgentModeDecl[] | undefined
}

export interface AnswerInput {
  decision?: ApprovalDecision | undefined
  optionId?: string | undefined
  answers?: Record<string, string> | undefined
  /** The user's written reply to an approval; only used by sessions that declare `answerMessage`. */
  message?: string | undefined
}

export type AdapterSessionState = 'idle' | 'running' | 'closed'

/** What an engine's subagent catalog currently holds (`supported:false` = this engine has no subagent API). */
export interface SubagentListOutcome { supported: boolean; subagents: SubagentEntry[] }

/** One human continuation of a `continuable` child (inspector-panel contract §1: node.subagent.prompt). */
export interface SubagentPromptInput { childId: string; text: string; delivery: 'queue' | 'steer'; requestId?: string | undefined }

export interface AdapterSession {
  readonly sessionId: string
  /** True when this pending request can carry the user's written reply to the engine together with the decision
   *  (Claude's deny reason, Codex's legacy `denied{rejection}`). Otherwise the hub sends the reply as the next user message. */
  takesAnswerMessage?(requestId: string, denied: boolean): boolean
  /** Engine session id, once known (Claude: after `system/init`; Codex: after `thread/start`). */
  engineRef(): string | undefined
  /** Resolves when the engine ref is known (or `undefined` if the engine died first). */
  whenEngineRef(): Promise<string | undefined>
  /** Effective canonical model currently active on this live session (e.g. after ACP composite-ID normalization). */
  currentModel?(): string | undefined
  /** Effective reasoning effort currently active on this live session. */
  currentEffort?(): string | undefined
  state(): AdapterSessionState
  /** True while a turn runs (steer possible). */
  canSteer(): boolean
  /** Count of background tasks that keep the session alive (blocks idle reclaim). */
  activeTasks(): number
  /** Number of unanswered permission/question requests. */
  pendingRequests(): number
  onEvent(cb: (draft: SessionEventDraft) => void): () => void
  /** Start a turn. `inputId` identifies the logical input (events echo it as `user_message.inputId`).
   *  `origin` is the delivery provenance (a Chief-sent message is `{kind:'automation', source:'chief'}`), so the emitted
   *  `user_message` can be rendered as who actually sent it instead of the local owner. */
  prompt(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[], opts?: { hidden?: boolean }): Promise<void>
  /** Insert text into the running turn; resolves false when the engine cannot take it now. */
  steer?(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<boolean>
  /** Interrupt the running turn (the only call that ever stops a turn; the node's queue never calls it implicitly). */
  cancel(): Promise<void>
  /** Stop one live background task (monitor, shell, subagent, workflow) when supported by the runtime. */
  stopTask?(taskId: string): Promise<boolean>
  /** Answer a pending app_request. false = unknown / already answered. */
  answer(requestId: string, input: AnswerInput): Promise<boolean>
  /** Last COMPLETED turn id of the engine thread (fork boundary `last_turn_end`), when the engine names turns. */
  lastTurnId?(): string | undefined
  /** Durable child-session catalog (`node.subagent.list`). Absent = unsupported: the node answers `supported:false`. */
  listSubagents?(): Promise<SubagentListOutcome>
  /** Continue one continuable child (`node.subagent.prompt`). Absent = the node answers E_SUBAGENT_UNAVAILABLE. */
  promptSubagent?(input: SubagentPromptInput): Promise<{ messageId?: string }>
  /** Release the process / thread. A later `open` with the engine ref resumes. */
  close(): Promise<void>
  /** Native fork of this session's engine conversation (a NEW engine session id); absent = the runtime cannot fork. */
  fork?(boundary: 'last_turn_end' | 'now', opts?: ForkOptions): Promise<{ forkRef: string }>
  /** Optional native in-place rewind or historical fork-swap back to `keepCompletedTurns` completed turns. */
  rewind?(opts: RewindOptions): Promise<AdapterRewindResult>
  /** List slash commands, skills, and modes available in this live session. */
  listCommands?(): Promise<CommandListResult>
  /** Execute a slash command or skill inside this live session. */
  executeCommand?(opts: ExecuteCommandOptions): Promise<ExecuteCommandResult>
  /** Live runtime introspection of mounted MCP servers & tool names for isolated Bot injection ack & drift detection. */
  inspectCapabilities?(): Promise<LiveCapabilitySnapshot>
}

/** Optional parameters for native session fork. */
export interface ForkOptions {
  /** Optional epoch ms cutoff for message-level fork (slice transcript after the enclosing completed turn). */
  upToAt?: number | undefined
  /** Optional 1-based ordinal of the selected completed root turn when forking from a specific node. */
  upToTurn?: number | undefined
  /** Optional total number of completed root turns in the source session at fork time. */
  totalCompletedTurns?: number | undefined
  /** True when the requested fork point precedes subsequent completed turns or an in-flight turn. */
  historicalCut?: boolean | undefined
}

/** Parameters for rewinding an adapter session back to `keepCompletedTurns` completed root turns. */
export interface RewindOptions {
  keepCompletedTurns: number
  totalCompletedTurns?: number | undefined
  upToAt?: number | undefined
}

export interface AdapterRewindResult {
  mode: 'native_rewind' | 'fork_swap'
  engineRef: string
}

/** One no-tools side question that must not disturb the target session (super-agent-tools §5). */
export interface SideAskOptions {
  /** `fork`: ask on an ephemeral fork of `engineRef`. `snapshot`: ask on a fresh ephemeral thread primed with `snapshot`, or an engine-native read-only side question. `readonly_resume`: read-only concurrent resume of `engineRef` when verified. */
  mode: 'fork' | 'snapshot' | 'readonly_resume'
  /** Platform session id when available (lets adapters locate an active in-memory live session directly). */
  sessionId?: string | undefined
  cwd: string
  engineRef?: string | undefined
  /** Fork boundary: last completed turn of the target (never an in-flight one). */
  lastTurnId?: string | undefined
  question: string
  snapshot?: string | undefined
  timeoutMs: number
  maxReplyChars: number
}
export interface SideAskResult { text: string; forkRef?: string; includesInflight?: boolean }

export interface AgentAdapterMetadata {
  loginHint?: string | undefined
  loginCommand?: string | undefined
  resumeCommand?: string | undefined
  defaultModes?: readonly AgentModeDecl[] | undefined
}

export interface TerminalHandoffPreparation {
  mode: 'fork' | 'resume'
  command: string
  forkRef?: string | undefined
  label?: string | undefined
}

export interface AgentAdapter {
  /** `claude` | `codex` | `acp` | `oar:<runtime>`. */
  readonly kind: string
  detect(): Promise<DetectResult>
  listModels(): Promise<ModelInfo[]>
  /**
   * The real per-agent catalogue for `node.agent.catalog`. Optional: when absent the node falls back to
   * `listModels()` with `source:'static'`. Results are cached by the node for 60 s.
   */
  catalog?(opts?: { background?: boolean; bypassCache?: boolean }): Promise<CatalogInfo>
  /** Model the engine runs when a session passes none (reported in `node.hello` `AgentDecl.engine.model`). */
  defaultModel?(): string | undefined
  /** Capabilities declared in node.hello. */
  capabilities(): AgentCapabilities
  /** Latest detected or handshake-observed CLI version string (sanitized <= 200 chars), when known. */
  version?(): string | undefined
  /** Latest evaluated CLI compatibility status (supported / outdated / too_old / unknown), when known. */
  compatibility?(): CliCompatibilityInfo | undefined
  /** Active non-secret CLI negotiation / runtime degradation diagnostics surfaced in `node.hello`. */
  diagnostics?(): readonly CliDiagnostic[]
  /** Re-check binary fingerprint/version and invalidate stale caches or drain outdated warm hosts on upgrade. */
  refreshVersion?(): Promise<void>
  /** Subscribe to runtime capability/version updates (e.g. after ACP `initialize` advertises `fork`). */
  onCapabilitiesChanged?(cb: () => void): () => void
  /** Declarative adapter metadata propagated into `node.hello` / `core.node.update`. */
  metadata?(): AgentAdapterMetadata
  /** Engine-side sessions the CLI created itself, when the adapter can ask the engine (Codex `thread/list`). */
  listSessions?(cwd?: string): Promise<EngineSessionMeta[]>
  /** Side question (fork / snapshot). Absent => the node answers `E_FORK_UNSUPPORTED` with a hint so the hub falls back to digest. */
  askSide?(opts: SideAskOptions): Promise<SideAskResult>
  /** Optional stateless native fork from a persisted `engineRef` without spawning a live session process (e.g. idle Claude JSONL fork). */
  forkOffline?(engineRef: string, boundary: 'last_turn_end' | 'now', opts?: ForkOptions & { claudeRoot?: string | undefined }): Promise<{ forkRef: string }>
  /** Refresh capabilities that need the engine (e.g. an ACP agent's advertised fork). Failures are ignored. */
  probeCapabilities?(): Promise<void>
  /** Discover slash commands, skills, and modes available for this agent (optionally scoped to `cwd` or `sessionId`). */
  listCommands?(opts?: { cwd?: string | undefined; sessionId?: string | undefined }): Promise<CommandListResult>
  open(opts: OpenOptions): Promise<AdapterSession>
  /**
   * Change model / reasoning effort / permission / mode of an OPEN session without reopening it when supported.
   * Absent or `{ hotSwitched: false }` => the node reopens the engine session at the turn boundary instead.
   */
  configure?(opts: ConfigureSessionOptions): Promise<ConfigureSessionResult | unknown>
  /**
   * Ask the engine's OWN model for a short conversation title (no session/transcript is disturbed). Used only when the
   * engine did not name the session itself and the platform must not fall back to the first user message. Optional.
   */
  suggestTitle?(snapshot: string): Promise<string | undefined>
  /**
   * Push a platform-side title rename back to the native engine or desktop store (best-effort).
   * Returns true if the native title was updated.
   */
  syncTitle?(engineRef: string, title: string, cwd?: string): Promise<boolean>
  /**
   * Load full conversation history for an engine session into idempotent `SessionEventDraft`s (e.g. via ACP `session/load`).
   */
  loadHistory?(
    engineRef: string,
    opts: { sessionId: string; cwd?: string; afterSourceSeq?: number; maxEvents?: number; maxBytes?: number },
  ): Promise<ImportedHistoryBatch | undefined>
  /**
   * Prepare a device-side terminal handoff command (e.g. Antigravity `session/fork` + atomic export into
   * `~/.gemini/antigravity-cli` so `agy --conversation <forkRef>` opens cleanly even while a turn runs).
   */
  prepareTerminalHandoff?(opts: {
    sessionId: string
    engineRef: string
    cwd?: string | undefined
  }): Promise<TerminalHandoffPreparation>
  /** Release everything (processes, timers). */
  dispose(): Promise<void>
}

/** Spec of the program an adapter starts. Tests point this at a fake CLI script; production resolves the real binary. */
export interface LaunchSpec {
  /** Absolute executable, or a bare command name looked up on the search path. */
  command: string
  /** Arguments placed BEFORE the engine's own flags (a fake CLI script path rides here). */
  args?: string[]
  /** Extra environment (applied after env sanitising). */
  env?: Record<string, string>
}
