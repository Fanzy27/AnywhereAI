/**
 * Device declaration sent right after connecting (`core.hello`, payload `NodeHello`; design name "node.hello").
 * Own work; vocabulary (platform, tier, agent state, device state) follows web/src/data/types.ts so the UI maps 1:1;
 * capability fields follow super-agent-tools.md §6.3 and fluidity-a-oar-aa.md §3/§9.
 * Contains NO secrets: tokens travel only in the handshake params, never in the declaration.
 */
import { z } from 'zod'
import { looseObject, Id, EpochMs, Json, JsonObject, Seq } from './common.ts'
import { WorkingModeSchema } from './background-tasks.ts'
import { AgentModeDeclSchema } from './commands.ts'

export const PlatformSchema = z.enum(['macos', 'windows', 'linux', 'android', 'ios', 'web'])
export const DeviceStateSchema = z.enum(['online', 'intermittent', 'offline'])
/** Permission tier of a device tool (web `Tier`). `never` tools are declared so the hub can show them but never calls them. */
export const TierSchema = z.enum(['read', 'act', 'control', 'never'])
export const ToolScopeSchema = z.enum(['device', 'workspace', 'session'])

export const DeviceInfoSchema = looseObject({
  id: Id,
  name: z.string().min(1).max(200),
  platform: PlatformSchema,
  os: looseObject({ name: z.string().max(100).optional(), version: z.string().max(100).optional(), arch: z.string().max(40).optional() }),
  app: looseObject({ name: z.string().max(100), version: z.string().max(100), build: z.string().max(100).optional() }),
})
export type DeviceInfo = z.infer<typeof DeviceInfoSchema>

export const PresenceSchema = looseObject({
  state: DeviceStateSchema,
  /** Epoch ms of the last user activity on the device, when known. */
  lastActivityAt: EpochMs.optional(),
  /** Frontmost app / focus hint; optional and user-controllable. */
  focusApp: z.string().max(200).optional(),
  battery: z.number().min(0).max(1).optional(),
  /** Is this the device the owner is using right now. */
  active: z.boolean().optional(),
})
export type Presence = z.infer<typeof PresenceSchema>

export const ToolDeclSchema = looseObject({
  name: z.string().min(1).max(100).regex(/^[A-Za-z0-9_.\-/]+$/),
  tier: TierSchema,
  /** JSON Schema of the arguments. */
  schema: JsonObject,
  scope: ToolScopeSchema,
  description: z.string().max(2_000).optional(),
})
export type ToolDecl = z.infer<typeof ToolDeclSchema>

/** How a runtime can answer "ask without disturbing" (super-agent-tools §5). `none` = fork unsupported => E_FORK_UNSUPPORTED. */
export const ForkSupportSchema = z.enum(['native', 'snapshot', 'none'])
export const AskModeSchema = z.enum(['fork', 'snapshot', 'digest', 'readonly_resume'])
export type AskMode = z.infer<typeof AskModeSchema>

export const AgentCapabilitiesSchema = looseObject({
  fork: ForkSupportSchema,
  /** Modes `node.session.ask` can serve on this device for this agent. */
  ask: z.array(AskModeSchema).max(8),
  /** Real steering of a running turn (OAR optional capability `steer`). */
  steer: z.boolean(),
  queue: looseObject({
    supported: z.boolean(),
    /** survives a runtime restart (OAR `capabilities.queue.durable`) */
    durable: z.boolean(),
    /** True when the runtime accepts automatic wakes/daily digests via `node.session.send` with `hidden`/`preview`/`origin` in the unified FIFO queue. */
    unifiedWakes: z.boolean().optional(),
  }),
  /** Can take back a queued input by inputId (OAR `withdraw`). */
  withdraw: z.boolean(),
  /** Can list sessions the CLI created itself (discovery). */
  discover: z.boolean(),
  /** Can resume an engine session. */
  resume: z.boolean().optional(),
  /** Read-only concurrent resume was verified (gates `readonly_resume`). */
  resumeReadonlyVerified: z.boolean().optional(),
  /** Extended runtime capability flags (Orca-aligned, add-only). Open string for forward compatibility with future transports. */
  transport: z.union([z.enum(['sdk', 'app-server', 'acp', 'rpc', 'cli']), z.string().min(1).max(64)]).optional(),
  forkProbe: z.string().max(64).optional(),
  compact: z.boolean().optional(),
  rewind: z.boolean().optional(),
  contextUsage: z.boolean().optional(),
  mcpServers: z.boolean().optional(),
  subagents: z.boolean().optional(),
  terminalHandoff: z.boolean().optional(),
  approvalEnforcement: z.boolean().optional(),
  imagePrompts: z.boolean().optional(),
  dialect: z.string().max(60).optional(),
  commands: z.boolean().optional(),
  skills: z.boolean().optional(),
  planMode: z.boolean().optional(),
  /** Native tool capabilities declared or dynamically probed on this agent runtime (drives adaptive Bot tool injection). */
  nativeFs: z.boolean().optional(),
  nativeExec: z.boolean().optional(),
  nativeWeb: z.boolean().optional(),
  nativeBrowser: z.boolean().optional(),
  nativeSchedule: z.boolean().optional(),
  nativeReminder: z.boolean().optional(),
  nativeMonitor: z.boolean().optional(),
  probedNativeTools: z.array(z.string().min(1).max(120)).max(256).optional(),
  /** True when the built-in Super Agent is active in standby mode waiting for a Model API gateway & model to be configured. */
  awaitingModel: z.boolean().optional(),
})
export type AgentCapabilities = z.infer<typeof AgentCapabilitiesSchema>

export const AgentReadinessSchema = z.enum(['ready', 'busy', 'offline', 'needs_login', 'unavailable'])
export const CLI_COMPAT_STATUSES = ['supported', 'outdated', 'too_old', 'unknown'] as const
/** Unknown compatibility status strings from newer 1.x peers degrade to `unknown` (open vocabulary, version.ts rule 4). */
export const CliCompatStatusSchema = z
  .enum(CLI_COMPAT_STATUSES)
  .or(z.string().min(1).max(60).transform((): 'unknown' => 'unknown'))
export type CliCompatStatus = z.infer<typeof CliCompatStatusSchema>

export const CLI_PROBE_STATUSES = ['ok', 'refused', 'missing', 'timeout', 'cwd_access_denied', 'output_limit', 'unprobed'] as const
export const CliProbeStatusSchema = z
  .enum(CLI_PROBE_STATUSES)
  .or(z.string().min(1).max(60).transform((): 'unprobed' => 'unprobed'))
export type CliProbeStatus = z.infer<typeof CliProbeStatusSchema>

/** Structured non-secret diagnostic emitted by CLI capability negotiation / runtime degradation (Orca-aligned observability). */
export const CliDiagnosticSchema = looseObject({
  code: z.string().min(1).max(80),
  level: z.enum(['info', 'warn', 'error']),
  message: z.string().max(300),
  at: EpochMs.optional(),
  detail: z.record(z.string(), Json).optional(),
})
export type CliDiagnostic = z.infer<typeof CliDiagnosticSchema>

export const AgentDeclSchema = looseObject({
  id: Id,
  /** Open vocabulary, e.g. `cli`, `device-bot`, `external`. */
  kind: z.string().min(1).max(40),
  engine: looseObject({
    /** OAR runtime id, e.g. `claude`, `codex`, `dsh`; open vocabulary. */
    runtime: z.string().min(1).max(60),
    version: z.string().max(200).optional(),
    model: z.string().max(200).optional(),
    /** CLI version compatibility status evaluated on the device node (additive; absent on older nodes). */
    compatStatus: CliCompatStatusSchema.optional(),
    /** Minimum supported CLI version floor when known (additive). */
    minimumVersion: z.string().max(100).optional(),
    /** Actionable compatibility warning when the installed CLI is outdated or too old (additive). */
    compatWarning: z.string().max(500).optional(),
    /** Actionable upgrade command or instruction (e.g. `npm install -g @anthropic-ai/claude-code`) (additive). */
    upgradeHint: z.string().max(300).optional(),
    /** Outcome of the latest CLI version/binary probe (additive). */
    probeStatus: CliProbeStatusSchema.optional(),
    /** Bounded list of active runtime degradation / negotiation diagnostics for this agent (additive). */
    diagnostics: z.array(CliDiagnosticSchema).max(16).optional(),
  }),
  state: AgentReadinessSchema,
  name: z.string().max(200).optional(),
  /** Optional human-readable duty/role brief (populated for Bots; absent for generic CLI agents). */
  role: z.string().max(300).optional(),
  /** Non-secret sign-in instruction shown when `state === 'needs_login'` (e.g. `Run cursor-agent login in terminal`). */
  loginHint: z.string().max(300).optional(),
  /** Optional terminal command to initiate interactive CLI sign-in (e.g. `agy acp --login`). */
  loginCommand: z.string().max(500).optional(),
  /** Optional terminal command template to resume a session (`{{sessionId}}` placeholder). */
  resumeCommand: z.string().max(500).optional(),
  /** Optional static native modes declared before a session opens. */
  defaultModes: z.array(AgentModeDeclSchema).max(32).optional(),
  capabilities: AgentCapabilitiesSchema,
  defaultPermission: z.enum(['read','write','full']).optional(),
})
export type AgentDecl = z.infer<typeof AgentDeclSchema>

/** One resolved data location (data-locations.md §2). `source` says which rule won; no secrets, no contents. */
export const ResolvedLocationSchema = looseObject({
  path: z.string().min(1).max(4_096).refine((p) => !p.includes('\0'), 'NUL in path'),
  source: z.enum(['arg', 'env', 'locations', 'default']),
})
export const PathsPolicySchema = looseObject({
  home: ResolvedLocationSchema,
  vault: ResolvedLocationSchema,
  workspace: ResolvedLocationSchema,
  shellData: ResolvedLocationSchema.optional(),
  /** Roots a session `cwd` may live under (empty = any directory the user picks). */
  allowedRoots: z.array(z.string().max(4_096)).max(64).optional(),
  /** Locations that are never valid data/work dirs, in tilde notation (e.g. `~/.claude`), per data-locations.md §2. */
  denied: z.array(z.string().max(4_096)).max(64),
})
export type PathsPolicy = z.infer<typeof PathsPolicySchema>

/** Live active session reported by a device during `core.hello` for immediate reconnect reconciliation. */
export const LiveSessionReportSchema = looseObject({
  sessionId: Id,
  state: z.enum(['running', 'waiting_user']),
  workingMode: WorkingModeSchema.optional(),
  activeTasks: z.number().int().min(0).optional(),
  engineRef: z.string().max(500).optional(),
  startedBy: z.enum(['you', 'chief', 'device']).optional(),
  pendingRequests: z.number().int().min(0).optional(),
})
export type LiveSessionReport = z.infer<typeof LiveSessionReportSchema>

export const NodeHelloSchema = looseObject({
  device: DeviceInfoSchema,
  presence: PresenceSchema,
  tools: z.array(ToolDeclSchema).max(500),
  agents: z.array(AgentDeclSchema).max(100),
  paths: PathsPolicySchema,
  /** Increases whenever the declaration changes; the hub keeps the highest. */
  revision: Seq,
  workspaceDefaults: looseObject({ cwd: z.string().max(4096), permissionMode:z.enum(['read','write','full']), recentProjects:z.array(z.string().max(4096)).max(20) }).optional(),
  /** Currently running / waiting sessions on this device at handshake time (additive; absent on older nodes). */
  activeSessions: z.array(LiveSessionReportSchema).max(500).optional(),
  /** Session ids that still have undelivered events queued in this device's persistent outbox. */
  pendingOutboxSessions: z.array(Id).max(500).optional(),
  /** Free-form, non-secret node build info. */
  meta: JsonObject.optional(),
})
export type NodeHello = z.infer<typeof NodeHelloSchema>
