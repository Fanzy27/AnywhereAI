/** Own source contracts. Every input is bounded and validated; secrets are write-only and never returned. */
import { z } from 'zod'

export const SourceKind = z.enum([
  'wechat',
  'feishu',
  'email',
  'outlook',
  'telegram',
  'slack',
  'discord',
  'meeting',
  'webhook',
  'dingtalk',
  'wecom',
  'qq',
  'whatsapp',
  'imessage',
])
export type SourceKindType = z.infer<typeof SourceKind>

export const SourcePlacement = z.enum(['cloud', 'local_device', 'bridge', 'manual'])
export type SourcePlacementType = z.infer<typeof SourcePlacement>

export const SourceConnectionMode = z.enum(['file', 'bridge', 'cloud', 'local_device'])
export type SourceConnectionModeType = z.infer<typeof SourceConnectionMode>

export const SourceProvider = z.enum([
  'wechat_clawbot',
  'wechat_weflow',
  'feishu_oauth',
  'feishu_app',
  'gmail_oauth',
  'outlook_oauth',
  'imap',
  'telegram_bot',
  'slack_oauth',
  'slack_socket',
  'discord_oauth',
  'discord_bot',
  'local_file',
  'external_bridge',
  'file_import',
])
export type SourceProviderType = z.infer<typeof SourceProvider>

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
    if (new Set(x.targets.map((t) => t.id)).size !== x.targets.length) {
      c.addIssue({
        code: 'custom',
        path: ['targets'],
        message: 'duplicate target id',
      })
    }
    if (x.mode === 'selected' && !x.targets.length) {
      c.addIssue({
        code: 'custom',
        path: ['targets'],
        message: 'choose at least one target',
      })
    }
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

export const ConnectorConfigSchema = z.record(z.string().max(100), z.unknown()).default({})
export const ConnectorSecretSchema = z.record(z.string().max(100), z.unknown())

export interface ConnectorState {
  status?: 'idle' | 'connecting' | 'connected' | 'auth_required' | 'device_offline' | 'error' | 'paused'
  message?: string | null
  accountLabel?: string | null
  lastSyncAt?: number | null
  cursor?: string | null
  getUpdatesBuf?: string | null
  cursors?: Record<string, string>
  baseUrl?: string | null
  [k: string]: unknown
}

const DYNAMIC_DISCOVERY_PROVIDERS = new Set<string>([
  'wechat_clawbot',
  'telegram_bot',
  'imap',
  'gmail_oauth',
  'outlook_oauth',
  'external_bridge',
])

export const CreateSource = z
  .object({
    kind: SourceKind,
    name: z.string().trim().min(1).max(200),
    retentionDays: z.number().int().min(1).max(365).default(30),
    staleAfterMinutes: z.number().int().min(1).max(10080).default(60),
    cloudAnalysis: z.boolean().default(false),
    connectionMode: SourceConnectionMode.default('file'),
    placement: SourcePlacement.optional(),
    provider: SourceProvider.optional(),
    deviceId: z.string().min(1).max(120).nullable().optional(),
    connectorConfig: ConnectorConfigSchema.optional(),
    connectorSecret: ConnectorSecretSchema.optional(),
    monitoring: Monitoring,
  })
  .strict()
  .superRefine((x, ctx) => {
    const prov = inferProvider(x.kind, x.connectionMode, x.provider)
    const allowsAll = DYNAMIC_DISCOVERY_PROVIDERS.has(prov)
    if (!allowsAll && !(x.monitoring.mode === 'selected' && x.monitoring.targets.some((t) => t.enabled))) {
      ctx.addIssue({
        code: 'custom',
        path: ['monitoring'],
        message: 'new source requires explicit enabled targets',
      })
    }
    const placement = x.placement ?? inferPlacement(x.connectionMode, prov)
    if (placement === 'local_device' && !x.deviceId) {
      ctx.addIssue({
        code: 'custom',
        path: ['deviceId'],
        message: 'local_device source requires a bound deviceId',
      })
    }
  })

export const PatchSource = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    paused: z.boolean().optional(),
    retentionDays: z.number().int().min(1).max(365).optional(),
    staleAfterMinutes: z.number().int().min(1).max(10080).optional(),
    cloudAnalysis: z.boolean().optional(),
    connectionMode: SourceConnectionMode.optional(),
    placement: SourcePlacement.optional(),
    provider: SourceProvider.optional(),
    deviceId: z.string().min(1).max(120).nullable().optional(),
    connectorConfig: ConnectorConfigSchema.optional(),
    connectorSecret: ConnectorSecretSchema.optional(),
    monitoring: Monitoring.optional(),
  })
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

export const PushSubjectInput = z
  .object({
    id: z.string().trim().min(1).max(300),
    kind: SubjectKind.optional(),
    label: z.string().trim().min(1).max(200).optional(),
  })
  .strict()

export const PushEventItem = z
  .object({
    externalId: z.string().trim().min(1).max(300).optional(),
    occurredAt: z
      .union([z.string().trim().min(1).max(64), z.number().finite().positive()])
      .optional(),
    kind: z.enum(['message', 'email', 'meeting', 'note']).default('message'),
    actor: z.string().max(300).default(''),
    conversation: z.string().max(300).default(''),
    title: z.string().max(500).default(''),
    text: z.string().trim().min(1).max(100000),
    subject: PushSubjectInput.optional(),
    targetId: z.string().trim().min(1).max(300).optional(),
  })
  .strict()

export const TestPushInput = z
  .object({
    text: z.string().trim().min(1).max(4000).optional(),
    actor: z.string().max(200).optional(),
    conversation: z.string().max(200).optional(),
    title: z.string().max(200).optional(),
    kind: z.enum(['message', 'email', 'meeting', 'note']).optional(),
    subjectId: z.string().trim().min(1).max(300).optional(),
    dryRun: z.boolean().optional(),
  })
  .strict()
  .default({})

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

export const ConnectorTestInput = z
  .object({
    provider: SourceProvider,
    deviceId: z.string().min(1).max(120).optional(),
    config: ConnectorConfigSchema.default({}),
    secret: ConnectorSecretSchema.optional(),
  })
  .strict()

export function inferPlacement(
  connectionMode: SourceConnectionModeType,
  provider?: string,
): SourcePlacementType {
  if (provider === 'wechat_weflow' || provider === 'local_file' || connectionMode === 'local_device') {
    return 'local_device'
  }
  if (
    provider === 'wechat_clawbot' ||
    provider === 'feishu_app' ||
    provider === 'feishu_oauth' ||
    provider === 'imap' ||
    provider === 'gmail_oauth' ||
    provider === 'outlook_oauth' ||
    provider === 'telegram_bot' ||
    provider === 'slack_socket' ||
    provider === 'slack_oauth' ||
    provider === 'discord_bot' ||
    provider === 'discord_oauth' ||
    connectionMode === 'cloud'
  ) {
    return 'cloud'
  }
  if (provider === 'external_bridge' || connectionMode === 'bridge') return 'bridge'
  return 'manual'
}

export function inferProvider(
  kind: SourceKindType,
  connectionMode: SourceConnectionModeType,
  provider?: SourceProviderType,
): SourceProviderType {
  if (provider) return provider
  if (connectionMode === 'bridge') return 'external_bridge'
  if (connectionMode === 'local_device') return kind === 'wechat' ? 'wechat_weflow' : 'local_file'
  if (connectionMode === 'cloud') {
    switch (kind) {
      case 'wechat': return 'wechat_clawbot'
      case 'feishu': return 'feishu_app'
      case 'email': return 'imap'
      case 'outlook': return 'outlook_oauth'
      case 'telegram': return 'telegram_bot'
      case 'slack': return 'slack_socket'
      case 'discord': return 'discord_bot'
      default: return 'external_bridge'
    }
  }
  return 'file_import'
}

export interface SourceRow {
  id: string
  kind: SourceKindType
  name: string
  paused: boolean
  retention_days: number
  stale_after_minutes: number
  cloud_analysis: boolean
  connection_mode: SourceConnectionModeType
  placement?: SourcePlacementType
  provider?: string
  device_id?: string | null
  connector_config?: Record<string, unknown> | null
  connector_secret_enc?: string | null
  connector_state?: ConnectorState | null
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

export type SourceHealthState =
  | 'inactive'
  | 'fresh'
  | 'stale'
  | 'error'
  | 'paused'
  | 'device_offline'
  | 'auth_required'
  | 'connecting'

export interface SourceView {
  id: string
  kind: SourceKindType
  name: string
  paused: boolean
  retentionDays: number
  staleAfterMinutes: number
  cloudAnalysis: boolean
  connectionMode: SourceConnectionModeType
  placement: SourcePlacementType
  provider: string
  deviceId: string | null
  deviceOnline: boolean | null
  connectorConfig: Record<string, unknown>
  hasSecret: boolean
  connectorStatus: NonNullable<ConnectorState['status']>
  connectorMessage: string | null
  accountLabel: string | null
  lastSyncAt: number | null
  monitoring: SourceMonitoring
  analysisState: 'active' | 'off'
  createdAt: number
  updatedAt: number
  lastReceivedAt: number | null
  lastEventAt: number | null
  lastHeartbeatAt: number | null
  errorCode: string | null
  tokenIssuedAt: number | null
  eventCount: number
  events24h: number
  state: SourceHealthState
}

export interface SourceViewContext {
  isDeviceOnline?: (deviceId: string) => boolean
  runtimeStatus?: (sourceId: string) => { status?: ConnectorState['status']; message?: string | null } | undefined
}

export function sourceView(
  r: SourceRow,
  now = Date.now(),
  ctx?: SourceViewContext,
): SourceView {
  const placement: SourcePlacementType = r.placement ?? inferPlacement(r.connection_mode, r.provider)
  const provider = r.provider ?? inferProvider(r.kind, r.connection_mode)
  const deviceId = r.device_id ?? null
  const deviceOnline =
    placement === 'local_device' && deviceId && ctx?.isDeviceOnline
      ? ctx.isDeviceOnline(deviceId)
      : null
  const cState: ConnectorState = (r.connector_state && typeof r.connector_state === 'object') ? r.connector_state : {}
  const live = ctx?.runtimeStatus?.(r.id)
  const last = Math.max(r.last_received_at ?? 0, r.last_heartbeat_at ?? 0, Number(cState.lastSyncAt ?? 0))

  let connectorStatus: NonNullable<ConnectorState['status']> =
    live?.status ?? cState.status ?? (r.paused ? 'paused' : 'idle')
  if (r.paused) connectorStatus = 'paused'
  else if (placement === 'local_device' && deviceOnline === false) connectorStatus = 'device_offline'
  else if (r.error_code === 'E_CONNECTOR_AUTH') connectorStatus = 'auth_required'
  else if (r.error_code) connectorStatus = 'error'

  let state: SourceHealthState
  if (r.paused) {
    state = 'paused'
  } else if (placement === 'local_device' && deviceOnline === false) {
    state = 'device_offline'
  } else if (r.error_code === 'E_CONNECTOR_AUTH' || connectorStatus === 'auth_required') {
    state = 'auth_required'
  } else if (r.error_code) {
    state = 'error'
  } else if (connectorStatus === 'connecting') {
    state = 'connecting'
  } else if (connectorStatus === 'connected' && last > 0) {
    state = now - last > r.stale_after_minutes * 60000 ? 'stale' : 'fresh'
  } else if (connectorStatus === 'connected') {
    state = 'fresh'
  } else if (!last) {
    state = 'inactive'
  } else if (now - last > r.stale_after_minutes * 60000) {
    state = 'stale'
  } else {
    state = 'fresh'
  }

  return {
    id: r.id,
    kind: r.kind,
    name: r.name,
    paused: r.paused,
    retentionDays: r.retention_days,
    staleAfterMinutes: r.stale_after_minutes,
    cloudAnalysis: r.cloud_analysis,
    connectionMode: r.connection_mode,
    placement,
    provider,
    deviceId,
    deviceOnline,
    connectorConfig: (r.connector_config && typeof r.connector_config === 'object') ? r.connector_config : {},
    hasSecret: Boolean(r.connector_secret_enc),
    connectorStatus,
    connectorMessage: live?.message ?? cState.message ?? null,
    accountLabel: typeof cState.accountLabel === 'string' ? cState.accountLabel : null,
    lastSyncAt: typeof cState.lastSyncAt === 'number' ? cState.lastSyncAt : null,
    monitoring: r.monitoring,
    analysisState: r.cloud_analysis ? 'active' : 'off',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastReceivedAt: r.last_received_at,
    lastEventAt: r.last_event_at,
    lastHeartbeatAt: r.last_heartbeat_at,
    errorCode: r.error_code,
    tokenIssuedAt: r.token_issued_at,
    eventCount: r.event_count ?? 0,
    events24h: r.events_24h ?? 0,
    state,
  }
}
