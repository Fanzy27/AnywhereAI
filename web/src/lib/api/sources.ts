/** Own authenticated source client. Connector secrets are never persisted by the UI. */
import { hubClient } from './index'
export type SourceKind = 'wechat' | 'feishu' | 'meeting' | 'email' | 'webhook'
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
export interface InfoSource {
  id: string
  kind: SourceKind
  name: string
  state: 'inactive' | 'fresh' | 'stale' | 'error' | 'paused'
  paused: boolean
  retentionDays: number
  staleAfterMinutes: number
  cloudAnalysis: boolean
  analysisState: 'not_implemented' | 'off'
  eventCount: number
  events24h: number
  lastReceivedAt: number | null
  lastEventAt: number | null
  lastHeartbeatAt: number | null
  errorCode: string | null
  tokenIssuedAt: number | null
  connectionMode?: 'file' | 'bridge'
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
export interface CreateSourceInput {
  kind: SourceKind
  name: string
  retentionDays: number
  staleAfterMinutes: number
  cloudAnalysis: boolean
  connectionMode: 'file' | 'bridge'
  monitoring: Monitoring
}
export const sourcesApi = {
  list: () => hubClient.get<{ sources: InfoSource[] }>('/api/v1/sources'),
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
  patch: (
    id: string,
    input: Partial<
      Pick<
        InfoSource,
        | 'paused'
        | 'name'
        | 'retentionDays'
        | 'staleAfterMinutes'
        | 'cloudAnalysis'
        | 'connectionMode'
        | 'monitoring'
      >
    >,
  ) =>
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
  events: (id: string, before?: string) =>
    hubClient.get<{ events: SourceEvent[]; nextCursor: string | null }>(
      '/api/v1/sources/' + encodeURIComponent(id) + '/events',
      { query: before ? { before } : {} },
    ),
}
