/**
 * Adaptive slash commands, skills, and agent modes schemas. Own work.
 * Leaf module importing only `zod` and `./common.ts` to keep the protocol import DAG acyclic.
 */
import { z } from 'zod'
import { looseObject, Id, ShortText, LongText, JsonObject } from './common.ts'

export const CommandSourceSchema = z.enum(['native', 'skill', 'custom', 'platform'])
export type CommandSource = z.infer<typeof CommandSourceSchema>

export const CommandScopeSchema = z.enum(['builtin', 'user', 'project', 'plugin'])
export type CommandScope = z.infer<typeof CommandScopeSchema>

/**
 * Declaration of one `/` command or skill exposed by an agent or active session.
 * Convention: `name` is stored canonically without a leading `/` (e.g. `'plan'`, `'compact'`, `'plugin:cmd'`).
 */
export const SlashCommandDeclSchema = looseObject({
  name: z.string().min(1).max(120),
  description: z.string().max(2_000),
  argumentHint: z.string().max(500).optional(),
  source: CommandSourceSchema,
  scope: CommandScopeSchema.optional(),
  aliases: z.array(z.string().min(1).max(120)).max(20).optional(),
  acceptsAttachments: z.boolean().optional(),
  /** Known mode actions include 'plan', 'compact', 'review'; open string for engine extensions. */
  modeAction: z.string().min(1).max(60).optional(),
})
export type SlashCommandDecl = z.infer<typeof SlashCommandDeclSchema>

export const AgentModeDeclSchema = looseObject({
  id: z.string().min(1).max(120),
  label: z.string().min(1).max(200),
  description: z.string().max(2_000).optional(),
})
export type AgentModeDecl = z.infer<typeof AgentModeDeclSchema>

export const AgentCommandsParamsSchema = looseObject({
  agentId: Id,
  cwd: z.string().max(4_096).optional(),
})
export type AgentCommandsParams = z.infer<typeof AgentCommandsParamsSchema>

export const AgentCommandsResultSchema = looseObject({
  agentId: Id.optional(),
  commands: z.array(SlashCommandDeclSchema).max(500),
  modes: z.array(AgentModeDeclSchema).max(64).optional(),
  source: z.enum(['runtime', 'static']).optional(),
})
export type AgentCommandsResult = z.infer<typeof AgentCommandsResultSchema>

export const SessionCommandsParamsSchema = looseObject({ sessionId: Id })
export type SessionCommandsParams = z.infer<typeof SessionCommandsParamsSchema>

export const SessionCommandsResultSchema = looseObject({
  sessionId: Id.optional(),
  commands: z.array(SlashCommandDeclSchema).max(500),
  modes: z.array(AgentModeDeclSchema).max(64).optional(),
  planMode: z.boolean().optional(),
  modeId: z.string().min(1).max(120).optional(),
})
export type SessionCommandsResult = z.infer<typeof SessionCommandsResultSchema>

export const SessionCommandResultSchema = looseObject({
  ok: z.boolean(),
  handled: z.boolean().optional(),
  output: LongText.optional(),
  error: ShortText.optional(),
  planMode: z.boolean().optional(),
  modeId: z.string().min(1).max(120).optional(),
  stateDelta: JsonObject.optional(),
})
export type SessionCommandResult = z.infer<typeof SessionCommandResultSchema>
