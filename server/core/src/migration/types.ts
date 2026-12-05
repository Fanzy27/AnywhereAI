/**
 * Schemas and types for Local ↔ Remote Hub data inspection, portable export, conflict preview,
 * and user-controlled merge / Chief handoff. Own work.
 */
import { z } from 'zod'

export const MigrationStrategySchema = z.enum(['server_only', 'merge', 'local_override'])
export type MigrationStrategy = z.infer<typeof MigrationStrategySchema>

export const DocConflictPolicySchema = z.enum(['keep_both', 'merge3', 'prefer_server', 'prefer_local'])
export type DocConflictPolicy = z.infer<typeof DocConflictPolicySchema>

export const ChiefMigrationPolicySchema = z.enum([
  'keep_server_handoff',
  'keep_server_archive_only',
  'replace_with_local_handoff',
  'discard_local',
])
export type ChiefMigrationPolicy = z.infer<typeof ChiefMigrationPolicySchema>

export const ModelMigrationPolicySchema = z.enum(['keep_server', 'use_local', 'if_unconfigured'])
export type ModelMigrationPolicy = z.infer<typeof ModelMigrationPolicySchema>

export const MigrationCategoriesSchema = z.object({
  docs: z.boolean().default(true),
  projects: z.boolean().default(true),
  tasks: z.boolean().default(true),
  sources: z.boolean().default(true),
  rules: z.boolean().default(true),
  watchers: z.boolean().default(true),
  reminders: z.boolean().default(true),
  mcp: z.boolean().default(true),
  settings: z.boolean().default(true),
})
export type MigrationCategories = z.infer<typeof MigrationCategoriesSchema>

export const MigrationApplyOptionsSchema = z.object({
  strategy: MigrationStrategySchema,
  docConflictPolicy: DocConflictPolicySchema.default('keep_both'),
  chiefPolicy: ChiefMigrationPolicySchema.default('keep_server_handoff'),
  modelPolicy: ModelMigrationPolicySchema.default('if_unconfigured'),
  categories: MigrationCategoriesSchema.default({
    docs: true,
    projects: true,
    tasks: true,
    sources: true,
    rules: true,
    watchers: true,
    reminders: true,
    mcp: true,
    settings: true,
  }),
  /** Joining desktop's deviceId on the target Hub so migrated local projects & local-device sources bind cleanly. */
  targetDeviceId: z.string().min(1).max(200).optional(),
  /** Archive remote-only user docs under `archive/server-before-migration-<date>/` during `local_override`. */
  archiveRemoteOnlyDocsOnOverride: z.boolean().default(true),
  /** Save a pre-migration backup snapshot on the target server before mutating data. */
  createBackup: z.boolean().default(true),
  /** Source machine / environment label used in archive titles and Chief handoff note. */
  sourceLabel: z.string().max(120).optional(),
})
export type MigrationApplyOptions = z.infer<typeof MigrationApplyOptionsSchema>

export interface HubDataSummary {
  version: 1
  hubId: string
  generatedAt: number
  hasUserData: boolean
  docs: {
    total: number
    userDocs: number
    memoryDocs: number
    folders: number
    assets: number
    lastUpdatedAt: number | null
    samplePaths: string[]
  }
  chief: {
    hasSession: boolean
    sessionCount: number
    turnCount: number
    messageCount: number
    lastAt: number | null
    memoryChars: number
    modelConfigured: boolean
    modelName: string | null
    protocol: string | null
    subordinateBotsCount: number
    subordinateBotNames: string[]
  }
  sessions: {
    total: number
    chiefSessions: number
    botSessions: number
    cliSessions: number
    archivedSessions: number
    lastAt: number | null
  }
  structured: {
    projects: number
    tasks: number
    sources: number
    rules: number
    watchers: number
    reminders: number
    mcpServers: number
    builtinBotRules: number
    calendarAccounts: number
  }
  recentActivityAt: number | null
}

export const ExportDocSchema = z.object({
  path: z.string().min(1).max(512),
  body: z.string().max(1_000_000),
  lang: z.enum(['zh', 'en']).default('zh'),
  session: z.string().max(200).default('ui'),
  revision: z.number().int().min(1).default(1),
  updatedAt: z.number().int().min(0).default(0),
  agentAccess: z.enum(['open', 'read', 'none']).optional(),
})
export type ExportDoc = z.infer<typeof ExportDocSchema>

export const ExportAssetMetaSchema = z.object({
  path: z.string().min(1).max(512),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  mediaType: z.string().min(1).max(120),
  sizeBytes: z.number().int().min(0),
  updatedAt: z.number().int().min(0).default(0),
  /** Optional inline base64 payload (used for small assets or self-contained bundles). */
  dataBase64: z.string().optional(),
})
export type ExportAssetMeta = z.infer<typeof ExportAssetMetaSchema>

export const ExportSessionEventSchema = z.object({
  seq: z.number().int().min(1),
  agentPath: z.array(z.string()).default([]),
  kind: z.string().min(1).max(100),
  payload: z.record(z.string(), z.unknown()),
  receivedAt: z.number().int().min(0),
})
export type ExportSessionEvent = z.infer<typeof ExportSessionEventSchema>

export const ExportChiefSessionSchema = z.object({
  id: z.string().min(1).max(200),
  agentId: z.string().min(1).max(200),
  title: z.string().max(500).default(''),
  role: z.enum(['chief', 'bot']).default('chief'),
  state: z.string().max(40).default('idle'),
  turnCount: z.number().int().min(0).default(0),
  createdAt: z.number().int().min(0).default(0),
  lastAt: z.number().int().min(0).default(0),
  events: z.array(ExportSessionEventSchema).max(4_000).default([]),
  turnDigest: z.array(z.object({
    turn: z.number().int().min(1),
    at: z.number().int().min(0),
    user: z.string().max(4_000),
    assistant: z.string().max(6_000),
  })).max(200).default([]),
})
export type ExportChiefSession = z.infer<typeof ExportChiefSessionSchema>

export const ExportProjectSchema = z.object({
  slug: z.string().min(1).max(160),
  name: z.string().min(1).max(200),
  description: z.string().max(4_000).default(''),
  status: z.enum(['active', 'paused', 'archived']).default('active'),
  rootPath: z.string().min(1).max(4_096),
  docPath: z.string().max(512).nullable().optional(),
  defaultAgentId: z.string().max(200).nullable().optional(),
  defaultPermission: z.enum(['read', 'write', 'full']).default('full'),
  defaultModeId: z.string().max(120).nullable().optional(),
  defaultModel: z.string().max(200).nullable().optional(),
  defaultEffort: z.string().max(100).nullable().optional(),
  routingHint: z.string().max(4_000).default(''),
  autonomyMode: z.enum(['ask_all', 'auto_low_risk', 'auto_all']).default('auto_low_risk'),
  statusSummary: z.string().max(4_000).default(''),
  createdAt: z.number().int().min(0).default(0),
  updatedAt: z.number().int().min(0).default(0),
})
export type ExportProject = z.infer<typeof ExportProjectSchema>

export const ExportTaskSchema = z.object({
  title: z.string().min(1).max(500),
  goal: z.string().max(20_000).default(''),
  state: z.enum(['queued', 'running', 'waiting_user', 'review', 'done', 'failed', 'cancelled']).default('queued'),
  agentId: z.string().max(200).nullable().optional(),
  doneWhen: z.array(z.string().max(1_000)).max(50).default([]),
  result: z.string().max(20_000).nullable().optional(),
  origin: z.enum(['chief', 'user', 'bot']).default('user'),
  createdBy: z.string().max(200).default('user'),
  startedAt: z.number().int().min(0).default(0),
  updatedAt: z.number().int().min(0).default(0),
})
export type ExportTask = z.infer<typeof ExportTaskSchema>

export const ExportSourceSchema = z.object({
  kind: z.string().min(1).max(40),
  name: z.string().min(1).max(200),
  paused: z.boolean().default(false),
  retentionDays: z.number().int().min(1).max(365).default(30),
  staleAfterMinutes: z.number().int().min(1).max(10_080).default(60),
  cloudAnalysis: z.boolean().default(false),
  connectionMode: z.enum(['file', 'bridge', 'cloud', 'local_device']).default('file'),
  placement: z.enum(['cloud', 'local_device', 'bridge', 'manual']).default('manual'),
  provider: z.string().min(1).max(80).default('file_import'),
  connectorConfig: z.record(z.string(), z.unknown()).default({}),
  connectorSecret: z.record(z.string(), z.unknown()).optional(),
  extractionPolicy: z.object({
    defaultLevel: z.enum(['off', 'approve', 'auto_append', 'auto_all']).default('approve'),
    rules: z.array(z.unknown()).default([]),
    dailyCap: z.number().int().min(1).max(1_000).default(20),
  }).optional(),
  createdAt: z.number().int().min(0).default(0),
})
export type ExportSource = z.infer<typeof ExportSourceSchema>

export const ExportRuleSchema = z.object({
  name: z.string().min(1).max(200),
  enabled: z.boolean().default(true),
  triggerKind: z.enum(['schedule', 'doc_change', 'event']),
  condition: z.record(z.string(), z.unknown()).default({}),
  action: z.record(z.string(), z.unknown()).default({ kind: 'wake' }),
  quiet: z.boolean().default(false),
  priority: z.number().int().min(0).max(100).default(60),
})
export type ExportRule = z.infer<typeof ExportRuleSchema>

export const ExportWatcherSchema = z.object({
  name: z.string().min(1).max(200),
  enabled: z.boolean().default(true),
  everyMinutes: z.number().int().min(1).max(10_080).default(30),
  cooldownMinutes: z.number().int().min(1).max(10_080).default(60),
  maxWakesPerDay: z.number().int().min(1).max(24).default(5),
  priority: z.number().int().min(0).max(100).default(82),
  quietBypass: z.boolean().default(false),
  evaluatorKind: z.enum(['script', 'json_threshold', 'regex_match', 'trigger_only']),
  config: z.record(z.string(), z.unknown()).default({}),
  createdBy: z.string().max(80).default('user'),
})
export type ExportWatcher = z.infer<typeof ExportWatcherSchema>

export const ExportReminderSchema = z.object({
  title: z.string().min(1).max(500),
  body: z.string().max(4_000).default(''),
  dueAt: z.number().int().min(0),
  status: z.enum(['pending', 'fired', 'cancelled']).default('pending'),
})
export type ExportReminder = z.infer<typeof ExportReminderSchema>

export const ExportMcpServerSchema = z.object({
  slug: z.string().min(1).max(100),
  name: z.string().min(1).max(200),
  enabled: z.boolean().default(true),
  transport: z.enum(['streamable-http', 'sse', 'stdio']),
  url: z.string().max(2_048).nullable().optional(),
  command: z.string().max(1_024).nullable().optional(),
  args: z.array(z.string().max(1_024)).max(64).default([]),
  cwd: z.string().max(4_096).nullable().optional(),
  authType: z.enum(['none', 'api_key', 'bearer', 'headers', 'oauth2']).default('none'),
  authConfig: z.record(z.string(), z.unknown()).default({}),
  instructions: z.string().max(20_000).nullable().optional(),
  toolCallTimeoutMs: z.number().int().min(1_000).max(600_000).nullable().optional(),
  secrets: z.record(z.string(), z.unknown()).optional(),
  bindings: z.array(z.object({
    agentId: z.string().min(1).max(200),
    enabled: z.boolean().default(true),
    allowedTools: z.array(z.string().max(200)).nullable().optional(),
  })).max(100).default([]),
})
export type ExportMcpServer = z.infer<typeof ExportMcpServerSchema>

export const MigrationBundleSchema = z.object({
  version: z.literal(1),
  sourceHubId: z.string().min(1).max(120),
  exportedAt: z.number().int().min(0),
  sourceLabel: z.string().max(120).optional(),
  docs: z.array(ExportDocSchema).max(10_000).default([]),
  folders: z.array(z.string().min(1).max(512)).max(5_000).default([]),
  assets: z.array(ExportAssetMetaSchema).max(5_000).default([]),
  chiefSessions: z.array(ExportChiefSessionSchema).max(200).default([]),
  projects: z.array(ExportProjectSchema).max(500).default([]),
  tasks: z.array(ExportTaskSchema).max(2_000).default([]),
  sources: z.array(ExportSourceSchema).max(200).default([]),
  rules: z.array(ExportRuleSchema).max(500).default([]),
  watchers: z.array(ExportWatcherSchema).max(200).default([]),
  reminders: z.array(ExportReminderSchema).max(1_000).default([]),
  mcpServers: z.array(ExportMcpServerSchema).max(200).default([]),
  builtinBotRules: z.record(z.string(), z.object({
    enabled: z.boolean(),
    prompt: z.string().max(8_000),
  })).default({}),
  proactivity: z.record(z.string(), z.unknown()).nullable().optional(),
  dailyDigest: z.object({
    enabled: z.boolean(),
    localTime: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/),
    timezone: z.string().min(1).max(80),
  }).nullable().optional(),
  modelMeta: z.object({
    configured: z.boolean(),
    protocol: z.string().optional(),
    primaryModel: z.string().optional(),
    models: z.array(z.string()).optional(),
  }).optional(),
})
export type MigrationBundle = z.infer<typeof MigrationBundleSchema>

export interface MigrationDocConflictPreview {
  path: string
  localUpdatedAt: number
  remoteUpdatedAt: number
  localSize: number
  remoteSize: number
  canAutoMerge3: boolean
  isMemoryDoc: boolean
  isSystemDoc: boolean
}

export interface MigrationPreview {
  docs: {
    localOnly: string[]
    remoteOnly: string[]
    identical: string[]
    conflicts: MigrationDocConflictPreview[]
  }
  assets: {
    localOnly: number
    conflicts: number
    identical: number
  }
  projects: { localOnly: string[]; overlapping: string[] }
  tasks: { localOnly: number; overlapping: number }
  sources: { localOnly: string[]; overlapping: string[] }
  rules: { localOnly: number; overlapping: number }
  watchers: { localOnly: number; overlapping: number }
  reminders: { localOnly: number; overlapping: number }
  mcpServers: { localOnly: string[]; overlapping: string[] }
  chief: {
    localTurns: number
    localMessages: number
    localLastAt: number | null
    remoteTurns: number
    remoteMessages: number
    remoteLastAt: number | null
    hasConflict: boolean
  }
  model: {
    localConfigured: boolean
    localModel?: string | undefined
    remoteConfigured: boolean
    remoteModel?: string | undefined
    differs: boolean
  }
}

export interface MigrationReport {
  ok: true
  strategy: MigrationStrategy
  docConflictPolicy: DocConflictPolicy
  chiefPolicy: ChiefMigrationPolicy
  appliedAt: number
  backupFile?: string | undefined
  docs: {
    imported: number
    updated: number
    merged: number
    conflictCopies: Array<{ originalPath: string; copyPath: string }>
    archivedRemoteOnly: number
    skipped: number
    failed: Array<{ path: string; code: string }>
    foldersCreated: number
    assetsImported: number
  }
  chief: {
    archivedSessionIds: string[]
    handoffDocPath?: string | undefined
    serverMemoryBackupPath?: string | undefined
    memoryMerged: boolean
    wakeEnqueued: boolean
    wakeId?: number | undefined
  }
  structured: {
    projectsImported: number
    projectsSkipped: number
    tasksImported: number
    tasksSkipped: number
    sourcesImported: number
    sourcesSkipped: number
    rulesImported: number
    rulesSkipped: number
    watchersImported: number
    watchersSkipped: number
    remindersImported: number
    remindersSkipped: number
    mcpImported: number
    mcpSkipped: number
    settingsUpdated: boolean
  }
  warnings: string[]
}
