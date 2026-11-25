/** Own source contracts. No extraction logic; every input is bounded and validated. */
import { z } from 'zod'
export const SourceKind = z.enum([
  'wechat',
  'feishu',
  'meeting',
  'email',
  'webhook',
])
export const SourceId = z.string().regex(/^src_[A-Za-z0-9_-]{4,80}$/)
export const SubjectKind = z.enum([
  'person',
  'group',
  'channel',
  'meeting',
  'mailbox',
  'feed',
])
export const Subject = z
  .object({
    id: z.string().min(1).max(300),
    kind: SubjectKind,
    label: z.string().trim().min(1).max(200),
  })
  .strict()
export const MonitorTarget = Subject.extend({
  enabled: z.boolean().default(true),
  note: z.string().max(2000).default(''),
})
export const Monitoring = z
  .object({
    mode: z.enum(['selected', 'all']),
    targets: z.array(MonitorTarget).max(2000),
  })
  .strict()
  .superRefine((x, c) => {
    if (new Set(x.targets.map((t) => t.id)).size !== x.targets.length)
      c.addIssue({
        code: 'custom',
        path: ['targets'],
        message: 'duplicate target id',
      })
    if (x.mode === 'selected' && !x.targets.length)
      c.addIssue({
        code: 'custom',
        path: ['targets'],
        message: 'choose at least one target',
      })
  })
export const CatalogInput = z
  .object({ subjects: z.array(Subject).max(2000) })
  .strict()
  .refine(
    (x) => new Set(x.subjects.map((t) => t.id)).size === x.subjects.length,
    'duplicate subject id',
  )
export const PreviewInput = z
  .object({ format: z.literal('chatlab'), data: z.unknown() })
  .strict()
export type SourceSubject = z.infer<typeof Subject>
export type SourceMonitoring = z.infer<typeof Monitoring>
export const CreateSource = z
  .object({
    kind: SourceKind,
    name: z.string().trim().min(1).max(200),
    retentionDays: z.number().int().min(1).max(365).default(30),
    staleAfterMinutes: z.number().int().min(1).max(10080).default(60),
    cloudAnalysis: z.boolean().default(false),
    connectionMode: z.enum(['file', 'bridge']).default('file'),
    monitoring: Monitoring.refine(
      (x) => x.mode === 'selected' && x.targets.some((t) => t.enabled),
      'new source requires explicit enabled targets',
    ),
  })
  .strict()
export const PatchSource = CreateSource.omit({ kind: true })
  .partial()
  .extend({ paused: z.boolean().optional(), monitoring: Monitoring.optional() })
  .strict()
  .refine((x) => Object.keys(x).length > 0, 'empty update')
export const EventInput = z
  .object({
    externalId: z.string().min(1).max(300),
    occurredAt: z.iso.datetime({ offset: true }),
    kind: z.enum(['message', 'email', 'meeting', 'note']),
    actor: z.string().max(300).default(''),
    conversation: z.string().max(300).default(''),
    title: z.string().max(500).default(''),
    text: z.string().min(1).max(100000),
    subject: Subject.optional(),
  })
  .strict()
export const EventBatch = z
  .object({ events: z.array(EventInput).min(1).max(500) })
  .strict()
export const ImportInput = z.discriminatedUnion('format', [
  z
    .object({
      format: z.literal('normalized'),
      events: z.array(EventInput).min(1).max(500),
    })
    .strict(),
  z.object({ format: z.literal('chatlab'), data: z.unknown() }).strict(),
])
export const HeartbeatInput = z
  .object({
    status: z.enum(['ok', 'error']),
    errorCode: z
      .string()
      .regex(/^E_[A-Z0-9_]{1,100}$/)
      .optional(),
  })
  .strict()
export interface SourceRow {
  id: string
  kind: z.infer<typeof SourceKind>
  name: string
  paused: boolean
  retention_days: number
  stale_after_minutes: number
  cloud_analysis: boolean
  connection_mode: 'file' | 'bridge'
  monitoring: SourceMonitoring
  created_at: number
  updated_at: number
  last_received_at: number | null
  last_event_at: number | null
  last_heartbeat_at: number | null
  error_code: string | null
  token_issued_at: number | null
  event_count?: number
  events_24h?: number
}
export interface SourceView {
  id: string
  kind: SourceRow['kind']
  name: string
  paused: boolean
  retentionDays: number
  staleAfterMinutes: number
  cloudAnalysis: boolean
  connectionMode: 'file' | 'bridge'
  monitoring: SourceMonitoring
  analysisState: 'not_implemented' | 'off'
  createdAt: number
  updatedAt: number
  lastReceivedAt: number | null
  lastEventAt: number | null
  lastHeartbeatAt: number | null
  errorCode: string | null
  tokenIssuedAt: number | null
  eventCount: number
  events24h: number
  state: 'inactive' | 'fresh' | 'stale' | 'error' | 'paused'
}
export function sourceView(r: SourceRow, now = Date.now()): SourceView {
  const last = Math.max(r.last_received_at ?? 0, r.last_heartbeat_at ?? 0)
  return {
    id: r.id,
    kind: r.kind,
    name: r.name,
    paused: r.paused,
    retentionDays: r.retention_days,
    staleAfterMinutes: r.stale_after_minutes,
    cloudAnalysis: r.cloud_analysis,
    connectionMode: r.connection_mode,
    monitoring: r.monitoring,
    analysisState: r.cloud_analysis ? 'not_implemented' : 'off',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastReceivedAt: r.last_received_at,
    lastEventAt: r.last_event_at,
    lastHeartbeatAt: r.last_heartbeat_at,
    errorCode: r.error_code,
    tokenIssuedAt: r.token_issued_at,
    eventCount: r.event_count ?? 0,
    events24h: r.events_24h ?? 0,
    state: r.paused
      ? 'paused'
      : r.error_code
        ? 'error'
        : !last
          ? 'inactive'
          : now - last > r.stale_after_minutes * 60000
            ? 'stale'
            : 'fresh',
  }
}
