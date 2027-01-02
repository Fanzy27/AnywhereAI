/** Client stream (SSE/WS to web & desktop) message union, shared by hub and clients. Own work. */
import { z } from 'zod'
import { looseObject, Id, Seq } from './common.ts'
import { SessionEventSchema } from './events.ts'
import { SessionMetaSchema } from './session.ts'
import { SessionQueueStateSchema } from './deliver.ts'
import { BotExecutorEngineSchema } from './bot-registry.ts'

export const StreamMsgSchema = z.discriminatedUnion('type', [
  looseObject({ type: z.literal('event'), event: SessionEventSchema }),
  looseObject({ type: z.literal('meta'), session: SessionMetaSchema }),
  looseObject({ type: z.literal('queue'), queue: SessionQueueStateSchema }),
  looseObject({ type: z.literal('session_deleted'), sessionId: Id, projectId: Id.nullable().optional(), at: z.number().int().optional() }),
  looseObject({ type: z.literal('reset'), resetSeq: Seq, sessionId: Id.optional(), reason: z.string().max(200).optional(), timelineRev: z.number().int().min(0).optional() }),
  looseObject({ type: z.literal('subscribed'), sessionId: Id, asOfSeq: Seq }),
  looseObject({ type: z.literal('snapshot_required'), reason: z.string().max(200), asOfSeq: Seq }),
  looseObject({ type: z.literal('closing'), reason: z.string().max(200) }),
  looseObject({ type: z.literal('device_presence'), deviceId: Id, online: z.boolean(), revision: Seq.optional(), at: z.number().int().optional() }),
  /** Something that waits on the user (candidate / proposal / acceptance) was created or decided: clients refetch their inbox lists. Carries no payload on purpose. */
  looseObject({ type: z.literal('inbox_changed'), at: z.number().int().optional() }),
  /** MCP server registry, auth state, or per-agent binding changed: clients refetch MCP servers/bindings. Carries no secret payload. */
  looseObject({
    type: z.literal('mcp_changed'),
    serverId: Id.optional(),
    agentId: Id.optional(),
    action: z.enum(['created', 'updated', 'deleted', 'tested', 'auth_changed', 'binding_changed']).optional(),
    at: z.number().int().optional(),
  }),
  /** Project created / updated / archived / deleted / status updated: clients refetch projects & board. */
  looseObject({ type: z.literal('project_created'), projectId: Id, at: z.number().int().optional() }),
  looseObject({ type: z.literal('project_updated'), projectId: Id, at: z.number().int().optional() }),
  looseObject({ type: z.literal('project_archived'), projectId: Id, at: z.number().int().optional() }),
  looseObject({ type: z.literal('project_deleted'), projectId: Id, at: z.number().int().optional() }),
  looseObject({ type: z.literal('project_status_updated'), projectId: Id, statusSummary: z.string().max(2_000).optional(), at: z.number().int().optional() }),
  /** Per-agent persisted session defaults (permission / mode / model / effort) changed: clients refetch agents. */
  looseObject({ type: z.literal('agent_preferences_updated'), deviceId: Id, agentId: Id, at: z.number().int().optional() }),
  /** Server-side Bot Registry or execution placement (`server` <-> `local`) changed: clients refetch bots. */
  looseObject({
    type: z.literal('bot_registry_updated'),
    botId: Id,
    executionMode: z.enum(['server', 'local']).optional(),
    executorKind: z.enum(['dsh-builtin', 'local-cli', 'acp', 'external-mcp', 'custom']).optional(),
    executorEngine: BotExecutorEngineSchema.optional(),
    hostDeviceId: Id.nullable().optional(),
    at: z.number().int().optional(),
  }),
  /** Runtime capability loss tripped or cleared a Bot's circuit breaker: clients show/clear breaker banner immediately. */
  looseObject({
    type: z.literal('bot_circuit_breaker'),
    botId: Id,
    open: z.boolean(),
    code: z.string().max(64).optional(),
    reason: z.string().max(1_000).optional(),
    receiptId: Id.optional(),
    at: z.number().int().optional(),
  }),
  /** Worktree Allocation Saga state transition (`preparing` -> `ready` | `failed` -> `releasing` -> `released`). */
  looseObject({
    type: z.literal('workspace_allocation_progress'),
    allocationId: Id,
    sessionId: Id.optional(),
    projectId: Id.nullable().optional(),
    deviceId: Id,
    status: z.enum(['preparing', 'ready', 'failed', 'releasing', 'released']),
    worktreePath: z.string().max(4_096).optional(),
    branchName: z.string().max(256).optional(),
    errorCode: z.string().max(64).optional(),
    at: z.number().int().optional(),
  }),
  /** Installed plugin lifecycle changed (install / enable / disable / uninstall): clients refetch `/api/v1/plugins`. */
  looseObject({
    type: z.literal('plugins_changed'),
    pluginId: Id.optional(),
    action: z.enum(['installed', 'enabled', 'disabled', 'uninstalled']).optional(),
    at: z.number().int().optional(),
  }),
])
export type StreamMsg = z.infer<typeof StreamMsgSchema>
