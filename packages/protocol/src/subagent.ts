/**
 * Subagent catalog + continuation (right-hand inspector panel, 2026-11-22 contract §1). Own work.
 *
 * A subagent is a DURABLE child session of a platform session (DSH's `subagents.listDescendants` rows). The catalog is
 * read-only and may be unavailable (`supported:false`) on engines without a subagent API (claude/codex, older nodes);
 * only `mode:'continuable'` children accept a human continuation. Nothing here is ever fabricated by the hub: the device
 * reports, the hub forwards.
 */
import { z } from 'zod'
import { looseObject, Id, LongText, Uuid } from './common.ts'

/** DSH lifecycle mode. `unknown` = the runtime could not classify the child (still listable, never continuable). */
export const SubagentModeSchema = z.enum(['one-shot', 'continuable', 'external', 'unknown'])
export type SubagentMode = z.infer<typeof SubagentModeSchema>

/** Current activity of a child session; absent = the runtime does not know (rendered as inactive). */
export const SubagentActivitySchema = z.enum(['running', 'inactive'])
export type SubagentActivity = z.infer<typeof SubagentActivitySchema>

export const SubagentEntrySchema = looseObject({
  /** The child's durable engine session id (DSH child session id). */
  id: Id,
  /** Unique runtime name when the engine has one (DSH catalog exposes only `label` today). */
  name: z.string().max(200).optional(),
  /** Durable creation label from the parent catalog (DSH `SubagentCatalogEntry.label`). */
  label: z.string().max(200).optional(),
  mode: SubagentModeSchema,
  activity: SubagentActivitySchema.optional(),
  /** Direct parent in the catalog traversal (the platform session's native id for depth-1 children). */
  parentId: Id.optional(),
  /** Edge distance from the platform session; direct children are 1. */
  depth: z.number().int().min(1).optional(),
  hasChildren: z.boolean().optional(),
})
export type SubagentEntry = z.infer<typeof SubagentEntrySchema>

/** `node.subagent.list` (hub → device, read-only). `sessionId` is the PLATFORM session id (the parent). */
export const SubagentListParamsSchema = looseObject({ sessionId: Id })
export const SubagentListResultSchema = looseObject({
  /** false = the engine/node cannot list subagents; clients fall back to an event-derived read-only list. */
  supported: z.boolean(),
  subagents: z.array(SubagentEntrySchema).max(500),
})
export type SubagentListResult = z.infer<typeof SubagentListResultSchema>

/**
 * `node.subagent.prompt` (hub → device, side-effecting): one human message to a continuable child. `requestId` is the
 * client-minted message identity (UUID); when absent the device mints one.
 */
export const SubagentPromptParamsSchema = looseObject({
  sessionId: Id,
  childId: Id,
  text: LongText,
  delivery: z.enum(['queue', 'steer']).default('queue'),
  requestId: Uuid.optional(),
})
export type SubagentPromptParams = z.infer<typeof SubagentPromptParamsSchema>
export const SubagentPromptResultSchema = looseObject({ messageId: z.string().max(200).optional() })
export type SubagentPromptResult = z.infer<typeof SubagentPromptResultSchema>
