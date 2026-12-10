/** Platform task (core is the single source of truth, dev-standards §2). Vocabulary = web `Task`/`TaskState`. Own work. */
import { z } from 'zod'
import { looseObject, Id, EpochMs, IsoInstant } from './common.ts'

export const TaskStateSchema = z.enum(['queued', 'running', 'paused', 'paused_by_human', 'manual', 'waiting_user', 'waiting_device', 'review', 'done', 'failed', 'cancelled'])
export type TaskState = z.infer<typeof TaskStateSchema>

export const TaskIntentSchema = z.enum(['execute', 'query', 'sync'])
export type TaskIntent = z.infer<typeof TaskIntentSchema>

export const TaskSchema = looseObject({
  id: Id,
  title: z.string().max(500),
  goal: z.string().max(20_000),
  state: TaskStateSchema,
  agentId: Id,
  deviceId: Id.optional(),
  proposalId: Id.optional(),
  progress: z.number().min(0).max(1).optional(),
  startedAt: IsoInstant,
  doneWhen: z.array(z.string().max(2_000)).max(50),
  result: z.string().max(20_000).optional(),
  sessionIds: z.array(Id).max(200).optional(),
  ownerAgentId: Id.optional(),
  parentTaskId: Id.optional(),
  originSessionId: Id.optional(),
  intent: TaskIntentSchema.optional(),
  projectId: Id.optional(),
  humanStoppedAt: EpochMs.optional(),
  updatedAt: EpochMs.optional(),
})
export type Task = z.infer<typeof TaskSchema>

/** `todo.state_changed {from,to,cause}` payload (todo-sessions.md §7.2). */
export const StateChangedSchema = looseObject({
  taskId: Id, from: TaskStateSchema, to: TaskStateSchema, cause: z.enum(['session', 'human', 'agent']),
})
