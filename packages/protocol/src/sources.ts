/**
 * Local-device information source wire schemas (`node.source.*` and `core.source.push`). Own work.
 * Used when a source cannot be polled from the cloud (e.g. WeFlow on local 127.0.0.1:5031, or local export files)
 * and runs inside the user's DeviceNode over the existing authenticated WebSocket link.
 */
import { z } from 'zod'
import { looseObject, Id, JsonObject } from './common.ts'

export const LocalSourceProviderSchema = z.enum(['wechat_weflow', 'local_file'])
export type LocalSourceProvider = z.infer<typeof LocalSourceProviderSchema>

export const SourceSubjectKindWireSchema = z.enum(['person', 'group', 'channel', 'meeting', 'mailbox', 'feed'])
export type SourceSubjectKindWire = z.infer<typeof SourceSubjectKindWireSchema>

export const SourceSubjectWireSchema = looseObject({
  id: z.string().min(1).max(300),
  kind: SourceSubjectKindWireSchema,
  label: z.string().trim().min(1).max(200),
})
export type SourceSubjectWire = z.infer<typeof SourceSubjectWireSchema>

export const SourceMonitorTargetWireSchema = SourceSubjectWireSchema.extend({
  enabled: z.boolean().default(true),
  note: z.string().max(2_000).default(''),
})
export type SourceMonitorTargetWire = z.infer<typeof SourceMonitorTargetWireSchema>

export const SourceMonitoringWireSchema = looseObject({
  mode: z.enum(['selected', 'all']),
  targets: z.array(SourceMonitorTargetWireSchema).max(2_000),
})
export type SourceMonitoringWire = z.infer<typeof SourceMonitoringWireSchema>

export const SourceEventWireSchema = looseObject({
  externalId: z.string().min(1).max(300),
  occurredAt: z.iso.datetime({ offset: true }),
  kind: z.enum(['message', 'email', 'meeting', 'note']),
  actor: z.string().max(300).default(''),
  conversation: z.string().max(300).default(''),
  title: z.string().max(500).default(''),
  text: z.string().min(1).max(100_000),
  subject: SourceSubjectWireSchema.optional(),
})
export type SourceEventWire = z.infer<typeof SourceEventWireSchema>

export const SourceCursorMapSchema = z.record(z.string().max(300), z.string().max(500))

export const NodeSourceProbeParamsSchema = looseObject({
  provider: LocalSourceProviderSchema,
  config: JsonObject.default({}),
  secret: JsonObject.optional(),
})
export type NodeSourceProbeParams = z.infer<typeof NodeSourceProbeParamsSchema>

export const NodeSourceProbeResultSchema = looseObject({
  reachable: z.boolean(),
  version: z.string().max(120).optional(),
  accountLabel: z.string().max(200).optional(),
  subjects: z.array(SourceSubjectWireSchema).max(2_000).default([]),
  errorCode: z.string().max(100).optional(),
  detail: z.string().max(500).optional(),
})
export type NodeSourceProbeResult = z.infer<typeof NodeSourceProbeResultSchema>

export const NodeSourceSyncParamsSchema = looseObject({
  sourceId: Id,
  provider: LocalSourceProviderSchema,
  config: JsonObject.default({}),
  secret: JsonObject.optional(),
  monitoring: SourceMonitoringWireSchema,
  cursors: SourceCursorMapSchema.optional(),
  maxPerTarget: z.number().int().min(1).max(500).default(100),
})
export type NodeSourceSyncParams = z.infer<typeof NodeSourceSyncParamsSchema>

export const NodeSourceSyncResultSchema = looseObject({
  subjects: z.array(SourceSubjectWireSchema).max(2_000).default([]),
  events: z.array(SourceEventWireSchema).max(500).default([]),
  cursors: SourceCursorMapSchema.default({}),
  truncated: z.boolean().optional(),
  errorCode: z.string().max(100).optional(),
})
export type NodeSourceSyncResult = z.infer<typeof NodeSourceSyncResultSchema>

export const LocalSourceWatchSpecSchema = looseObject({
  sourceId: Id,
  provider: LocalSourceProviderSchema,
  config: JsonObject.default({}),
  secret: JsonObject.optional(),
  monitoring: SourceMonitoringWireSchema,
  cursors: SourceCursorMapSchema.optional(),
  paused: z.boolean().default(false),
})
export type LocalSourceWatchSpec = z.infer<typeof LocalSourceWatchSpecSchema>

export const NodeSourceWatchParamsSchema = looseObject({
  sources: z.array(LocalSourceWatchSpecSchema).max(100),
})
export type NodeSourceWatchParams = z.infer<typeof NodeSourceWatchParamsSchema>

export const NodeSourceWatchResultSchema = looseObject({
  watching: z.number().int().min(0),
})
export type NodeSourceWatchResult = z.infer<typeof NodeSourceWatchResultSchema>

export const CoreSourcePushParamsSchema = looseObject({
  sourceId: Id,
  subjects: z.array(SourceSubjectWireSchema).max(2_000).optional(),
  events: z.array(SourceEventWireSchema).max(500).optional(),
  cursors: SourceCursorMapSchema.optional(),
  heartbeat: looseObject({
    status: z.enum(['ok', 'error']),
    errorCode: z.string().regex(/^E_[A-Z0-9_]{1,100}$/).optional(),
  }).optional(),
})
export type CoreSourcePushParams = z.infer<typeof CoreSourcePushParamsSchema>

export const CoreSourcePushResultSchema = looseObject({
  accepted: z.number().int().min(0),
  duplicates: z.number().int().min(0),
  filtered: z.number().int().min(0),
  discovered: z.number().int().min(0),
})
export type CoreSourcePushResult = z.infer<typeof CoreSourcePushResultSchema>
