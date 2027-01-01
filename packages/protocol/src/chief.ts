/**
 * Super-agent (Chief) surface types shared by core, the anywhere-bridge and the UI (super-agent-tools.md §4, §7, §8). Own work.
 * Additive: nothing here changes an existing wire shape.
 */
import { z } from 'zod'
import { looseObject, Id, EpochMs, Seq, JsonObject, Json } from './common.ts'

/** Per device permission tier granted to the Chief (only the user changes it): none < read < act (super-agent-tools §7.1). */
export const PermissionTierSchema = z.enum(['none', 'read', 'act'])
export type PermissionTier = z.infer<typeof PermissionTierSchema>
const TIER_RANK: Record<PermissionTier, number> = { none: 0, read: 1, act: 2 }
export function tierAtLeast(have: PermissionTier, need: PermissionTier): boolean { return TIER_RANK[have] >= TIER_RANK[need] }

/** Message ledger kinds (super-agent-tools §7.3): append-only, "who told whom what". */
export const LedgerKindSchema = z.enum(['intent', 'delivered', 'answered', 'failed', 'stopped'])
export type LedgerKind = z.infer<typeof LedgerKindSchema>
export const LedgerEntrySchema = looseObject({
  id: Seq,
  at: EpochMs,
  /** Principal that made the call (token id, or `admin`). */
  actor: Id,
  tool: z.string().min(1).max(64),
  kind: LedgerKindSchema,
  /** Row id of the `intent` entry this outcome belongs to. */
  intentId: Seq.optional(),
  sessionId: Id.optional(),
  agentId: Id.optional(),
  deviceId: Id.optional(),
  requestId: z.string().max(200).optional(),
  taskId: Id.optional(),
  /** Session the Chief relayed the message on behalf of (loop detection, E_WAITING_LOOP). */
  fromSession: Id.optional(),
  /** Redacted, capped text of the message / question. */
  summary: z.string().max(2_000),
  details: JsonObject.optional(),
})
export type LedgerEntry = z.infer<typeof LedgerEntrySchema>

/** Events that wake the Chief (v1.3 §6.4). */
// device_online/device_offline are deliberately NOT wake events: presence is a list the Chief reads on demand
// (board/device_list), so a flapping laptop never starts a model turn or lands a user-visible message.
export const ChiefEventKindSchema = z.enum(['task_done', 'task_review', 'task_failed', 'turn_done', 'agent_stuck', 'approval_waiting', 'task_candidate', 'report_handoff', 'confirmation_decided'])
export type ChiefEventKind = z.infer<typeof ChiefEventKindSchema>
export const ChiefEventSchema = looseObject({
  /** Monotonic per hub process; `Last-Event-ID` / `?after=` resume by it. */
  id: Seq,
  at: EpochMs,
  kind: ChiefEventKindSchema,
  sessionId: Id.optional(),
  deviceId: Id.optional(),
  taskId: Id.optional(),
  summary: z.string().max(1_000),
  /** `turn_done`: the digest `reply_summary` of the finished turn (saves a tool call). */
  replySummary: z.string().max(4_000).optional(),
  details: JsonObject.optional(),
})
export type ChiefEvent = z.infer<typeof ChiefEventSchema>

/** 6 baseline collaboration metrics tracked from P0 onward (v4 §3). */
export const CollabMetricNameSchema = z.enum([
  'duplicate_card_attempt',
  'unfulfilled_execute_ticket',
  'progress_placeholder_reply',
  'post_human_stop_redispatch_blocked',
  'human_session_intrusion_blocked',
  'deliverable_attachment_outcome',
])
export type CollabMetricName = z.infer<typeof CollabMetricNameSchema>

/** 3-tier write policy for Project Bot / manager sessions (`project_code` default; opt-in tightening to `repo_markdown` or `vault_only`). */
export const CodeWritePolicySchema = z.enum(['vault_only', 'repo_markdown', 'project_code'])
export type CodeWritePolicy = z.infer<typeof CodeWritePolicySchema>

/** Human presence mode on a session: observing does NOT hold a write lease; active holds a 5-min sliding lease. */
export const HumanPresenceModeSchema = z.enum(['observer', 'active'])
export type HumanPresenceMode = z.infer<typeof HumanPresenceModeSchema>

/** Structured tool error (`{ok:false, code, message, retryable, hint?}`; super-agent-tools §4). */
export const AgentToolErrorSchema = looseObject({
  ok: z.literal(false),
  code: z.string().regex(/^E_[A-Z0-9_]+$/),
  message: z.string().max(4_000),
  retryable: z.boolean(),
  hint: z.string().max(1_000).optional(),
  details: Json.optional(),
})
export type AgentToolError = z.infer<typeof AgentToolErrorSchema>

/** Canonical Hub MCP tool whitelist for the built-in Super Agent (Chief / Anywhere). */
export const CHIEF_TOOL_NAMES = [
  'chief_board',
  'project_board',
  'agent_list',
  'session_list',
  'session_outline',
  'session_read',
  'session_grep',
  'agent_ask',
  'agent_send',
  'agent_stop',
  'task_cancel',
  'session_archive',
  'project_dispatch',
  'review_request',
  'inbox_request',
  'todo_add',
  'proposal_create',
  'device_list',
  'device_call',
  'project_status_update',
  'sources_list',
  'source_query',
  'custom_source',
  'candidates_pending',
  'candidate_resolve',
  'reminder',
  'schedule',
  'watcher',
  'pack',
] as const
export type ChiefToolName = (typeof CHIEF_TOOL_NAMES)[number]

/** Default Hub MCP tool whitelist for user-created custom subordinate Bots (`project_dispatch` granted conditionally via bots/org.md). */
export const CUSTOM_BOT_DEFAULT_TOOL_NAMES = [
  'agent_list',
  'session_list',
  'session_outline',
  'session_read',
  'session_grep',
  'agent_ask',
  'agent_send',
  'review_request',
  'inbox_request',
  'proposal_create',
  'notify_anywhere',
] as const
export type CustomBotDefaultToolName = (typeof CUSTOM_BOT_DEFAULT_TOOL_NAMES)[number]

/** All canonical tool names registered on the core MCP endpoint (`/api/v1/mcp`). */
export const AGENT_TOOL_NAMES = [
  ...CHIEF_TOOL_NAMES,
  'ask_user',
  'project_escalate',
  'notify_anywhere',
  'report_deliver',
  'source_windows_list',
  'source_window_get',
  'candidate_write',
  'window_skip',
] as const
export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number]
