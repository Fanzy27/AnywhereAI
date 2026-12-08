/** Own authenticated source client. Connector secrets are write-only and never returned by the API. */
import { hubClient } from './index'

export type SourceKind =
  | 'wechat'
  | 'feishu'
  | 'email'
  | 'outlook'
  | 'telegram'
  | 'slack'
  | 'discord'
  | 'meeting'
  | 'webhook'
  | 'dingtalk'
  | 'wecom'
  | 'qq'
  | 'whatsapp'
  | 'imessage'

export type SourcePlacement = 'cloud' | 'local_device' | 'bridge' | 'manual'
export type SourceConnectionMode = 'file' | 'bridge' | 'cloud' | 'local_device'
export type SourceProvider =
  | 'wechat_clawbot'
  | 'wechat_weflow'
  | 'feishu_oauth'
  | 'feishu_app'
  | 'gmail_oauth'
  | 'outlook_oauth'
  | 'imap'
  | 'telegram_bot'
  | 'slack_oauth'
  | 'slack_socket'
  | 'discord_oauth'
  | 'discord_bot'
  | 'local_file'
  | 'external_bridge'
  | 'file_import'

export type OAuthProviderId = 'google' | 'microsoft' | 'slack' | 'feishu' | 'lark' | 'discord'

export type SubjectKind =
  | 'person'
  | 'group'
  | 'channel'
  | 'meeting'
  | 'mailbox'
  | 'feed'

export interface SourceSubject {
  id: string
  kind: SubjectKind
  label: string
}

export interface MonitorTarget extends SourceSubject {
  enabled: boolean
  note: string
}

export interface Monitoring {
  mode: 'selected' | 'all'
  targets: MonitorTarget[]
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

export interface InfoSource {
  id: string
  kind: SourceKind
  name: string
  state: SourceHealthState
  paused: boolean
  retentionDays: number
  staleAfterMinutes: number
  cloudAnalysis: boolean
  analysisState: 'active' | 'off'
  eventCount: number
  events24h: number
  lastReceivedAt: number | null
  lastEventAt: number | null
  lastHeartbeatAt: number | null
  errorCode: string | null
  tokenIssuedAt: number | null
  connectionMode?: SourceConnectionMode
  placement?: SourcePlacement
  provider?: string
  deviceId?: string | null
  deviceOnline?: boolean | null
  connectorConfig?: Record<string, unknown>
  hasSecret?: boolean
  connectorStatus?: string
  connectorMessage?: string | null
  accountLabel?: string | null
  lastSyncAt?: number | null
  monitoring?: Monitoring
}

export interface SourceEvent {
  id: string
  externalId: string
  occurredAt: string
  receivedAt: number
  kind: string
  actor: string
  conversation: string
  title: string
  text: string
  subjectId?: string
  monitorNote?: string
}

export interface ImportResult {
  accepted: number
  duplicates: number
  filtered?: number
}

export interface TestPushResult {
  ok: true
  dryRun?: true
  accepted?: number
  duplicates?: number
  filtered?: number
  wouldAccept?: number
  wouldFilter?: number
  sourceId: string
  receivedAt: number
  eventIds: string[]
  discoveredSubjects: number
  hint?: string
}

export interface CreateSourceInput {
  kind: SourceKind
  name: string
  retentionDays: number
  staleAfterMinutes: number
  cloudAnalysis: boolean
  connectionMode: SourceConnectionMode
  placement?: SourcePlacement
  provider?: SourceProvider
  deviceId?: string | null
  connectorConfig?: Record<string, unknown>
  connectorSecret?: Record<string, unknown>
  monitoring: Monitoring
}

export interface PatchSourceInput {
  paused?: boolean
  name?: string
  retentionDays?: number
  staleAfterMinutes?: number
  cloudAnalysis?: boolean
  connectionMode?: SourceConnectionMode
  placement?: SourcePlacement
  provider?: SourceProvider
  deviceId?: string | null
  connectorConfig?: Record<string, unknown>
  connectorSecret?: Record<string, unknown>
  monitoring?: Monitoring
}

export interface ImapPreset {
  id: 'gmail' | 'qq' | 'netease163' | 'icloud' | 'fastmail' | 'custom'
  labelZh: string
  labelEn: string
  host: string
  port: number
  tls: boolean
  defaultFolders: string[]
  hintZh: string
  hintEn: string
  authNoteZh: string
  authNoteEn: string
}

export interface ProviderOption {
  id: string
  placement: SourcePlacement
  connectionMode: SourceConnectionMode
  recommended?: boolean
  oauthProvider?: OAuthProviderId
  labelZh: string
  labelEn: string
  summaryZh: string
  summaryEn: string
  scopeNoteZh: string
  scopeNoteEn: string
  licenseNoticeZh?: string
  licenseNoticeEn?: string
  docsUrl?: string
}

export interface OAuthAppStatus {
  provider: OAuthProviderId
  labelZh: string
  labelEn: string
  configured: boolean
  source: 'db' | 'env' | 'none'
  clientId: string | null
  hasClientSecret: boolean
  hasBotToken: boolean
  needsBotToken: boolean
  redirectUri: string
  consoleUrl: string
  setupHintZh: string
  setupHintEn: string
}

export interface OAuthStartResult {
  sessionId: string
  authorizeUrl: string
  expiresAt: number
}

export interface OAuthSessionPoll {
  sessionId: string
  provider?: OAuthProviderId
  status: 'pending' | 'completed' | 'error' | 'expired'
  claimToken?: string
  reconnected?: boolean
  accountLabel?: string
  subjects?: SourceSubject[]
  suggestedConfig?: Record<string, unknown>
  errorCode?: string
  errorMessage?: string
}

export interface PlatformCapability {
  kind: SourceKind
  category: 'domestic_im' | 'global_im' | 'email' | 'general'
  support: 'direct_cloud' | 'hybrid_dual' | 'local_third_party' | 'limited_guidance'
  labelZh: string
  labelEn: string
  shortNoteZh: string
  shortNoteEn: string
  providers: ProviderOption[]
}

export interface ConnectorTestResult {
  ok: boolean
  accountLabel?: string
  subjects: SourceSubject[]
  errorCode?: string
  detail?: string
}

export interface ClawbotQrStart {
  loginId: string
  qrcodeImgContent: string
  expiresAt: number
}

export interface ClawbotQrPoll {
  loginId: string
  status: 'wait' | 'scaned' | 'confirmed' | 'expired'
  claimToken?: string
  reconnected?: boolean
  accountLabel?: string
  suggestedTarget?: SourceSubject
}

export interface SyncNowResult {
  discovered: number
  accepted: number
  duplicates: number
  filtered: number
  subjects: SourceSubject[]
}

export interface DeviceSummary {
  id: string
  name: string
  online: boolean
  platform?: string
}

export const sourcesApi = {
  providers: () =>
    hubClient.get<{
      platforms: PlatformCapability[]
      imapPresets: ImapPreset[]
      oauthApps?: OAuthAppStatus[]
    }>('/api/v1/sources/providers', {
      query: typeof window !== 'undefined' ? { origin: window.location.origin } : {},
    }),
  oauthApps: () =>
    hubClient.get<{ apps: OAuthAppStatus[] }>('/api/v1/sources/oauth/apps', {
      query: typeof window !== 'undefined' ? { origin: window.location.origin } : {},
    }),
  saveOAuthApp: (
    provider: OAuthProviderId,
    input: { clientId: string; clientSecret?: string; botToken?: string },
  ) =>
    hubClient.put<{ app: OAuthAppStatus }>(
      '/api/v1/sources/oauth/apps/' + encodeURIComponent(provider),
      {
        ...input,
        // Keep the displayed callback URL in sync with the UI origin (the PUT response echoes it).
        ...(typeof window !== 'undefined' ? { origin: window.location.origin } : {}),
      },
    ),
  deleteOAuthApp: (provider: OAuthProviderId) =>
    hubClient.delete<{ ok: true }>(
      '/api/v1/sources/oauth/apps/' + encodeURIComponent(provider),
    ),
  startOAuth: (
    provider: OAuthProviderId,
    sourceIdOrOpts?: string | { sourceId?: string; scopes?: 'im' | 'calendar' | 'all' },
  ) => {
    const opts = typeof sourceIdOrOpts === 'string' ? { sourceId: sourceIdOrOpts } : (sourceIdOrOpts ?? {})
    return hubClient.post<OAuthStartResult>(
      '/api/v1/sources/oauth/' + encodeURIComponent(provider) + '/start',
      {
        ...(opts.sourceId ? { sourceId: opts.sourceId } : {}),
        ...(opts.scopes ? { scopes: opts.scopes } : {}),
        ...(typeof window !== 'undefined' && window.location?.origin ? { origin: window.location.origin } : {}),
      },
    )
  },
  pollOAuthSession: (sessionId: string) =>
    hubClient.get<OAuthSessionPoll>(
      '/api/v1/sources/oauth/sessions/' + encodeURIComponent(sessionId),
    ),
  devices: () =>
    hubClient.get<{ devices: DeviceSummary[] }>('/api/v1/devices'),
  list: () => hubClient.get<{ sources: InfoSource[] }>('/api/v1/sources'),
  testConnector: (input: {
    provider: SourceProvider
    deviceId?: string
    config: Record<string, unknown>
    secret?: Record<string, unknown>
  }) =>
    hubClient.post<ConnectorTestResult>('/api/v1/sources/connectors/test', input),
  testSavedSource: (
    id: string,
    overrides?: { deviceId?: string; config?: Record<string, unknown>; secret?: Record<string, unknown> },
  ) =>
    hubClient.post<ConnectorTestResult>(
      '/api/v1/sources/' + encodeURIComponent(id) + '/test',
      overrides ?? {},
    ),
  startClawbotQr: (baseUrl?: string) =>
    hubClient.post<ClawbotQrStart>(
      '/api/v1/sources/connectors/wechat-clawbot/qr',
      baseUrl ? { baseUrl } : {},
    ),
  pollClawbotQr: (loginId: string, sourceId?: string) =>
    hubClient.get<ClawbotQrPoll>(
      '/api/v1/sources/connectors/wechat-clawbot/qr/' + encodeURIComponent(loginId),
      { query: sourceId ? { sourceId } : {} },
    ),
  sync: (id: string) =>
    hubClient.post<SyncNowResult>(
      '/api/v1/sources/' + encodeURIComponent(id) + '/sync',
      {},
    ),
  preview: (data: unknown) =>
    hubClient.post<{ subjects: SourceSubject[] }>('/api/v1/sources/preview', {
      format: 'chatlab',
      data,
    }),
  catalog: (id: string) =>
    hubClient.get<{ subjects: SourceSubject[] }>(
      '/api/v1/sources/' + encodeURIComponent(id) + '/catalog',
    ),
  create: (input: CreateSourceInput) =>
    hubClient.post<{ source: InfoSource; token: string }>(
      '/api/v1/sources',
      input,
    ),
  patch: (id: string, input: PatchSourceInput) =>
    hubClient.patch<{ source: InfoSource }>(
      '/api/v1/sources/' + encodeURIComponent(id),
      input,
    ),
  rotate: (id: string) =>
    hubClient.post<{ token: string }>(
      '/api/v1/sources/' + encodeURIComponent(id) + '/token',
      {},
    ),
  remove: (id: string) =>
    hubClient.delete<{ ok: true }>('/api/v1/sources/' + encodeURIComponent(id)),
  import: (id: string, input: unknown) =>
    hubClient.post<ImportResult>(
      '/api/v1/sources/' + encodeURIComponent(id) + '/import',
      input,
    ),
  testPush: (
    id: string,
    input?: {
      text?: string
      actor?: string
      conversation?: string
      title?: string
      kind?: 'message' | 'email' | 'meeting' | 'note'
      subjectId?: string
      dryRun?: boolean
    },
  ) =>
    hubClient.post<TestPushResult>(
      '/api/v1/sources/' + encodeURIComponent(id) + '/test-push',
      input ?? {},
    ),
  events: (id: string, before?: string) =>
    hubClient.get<{ events: SourceEvent[]; nextCursor: string | null }>(
      '/api/v1/sources/' + encodeURIComponent(id) + '/events',
      { query: before ? { before } : {} },
    ),
}
