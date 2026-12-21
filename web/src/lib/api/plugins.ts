/**
 * Microkernel Plugin Registry, Session Injection Pill, & Unified Widget Summary API client (0.2.0 Phase 1).
 * React-free and tree-shakeable; accepts injectable HubClient for unit tests.
 */
import { hubClient } from './index'
import type { HubClient } from './client'
import { getHub } from './hub'

import type { SduiFormField, SduiViewSpec } from '../../features/plugins/sdui/types'

export type LocalizedText = string | { zh: string; en: string }
export type PluginTrustTier = 'official' | 'verified' | 'community_local'
export type PluginDataState = 'active' | 'kept' | 'purged'

export interface InstalledPluginView {
  pluginId: string
  slug: string
  version: string
  trustTier: PluginTrustTier
  runtimeKind: 'builtin-inproc' | 'out-of-proc-sidecar' | 'none'
  enabled: boolean
  installed: boolean
  builtin: boolean
  installedAt: number
  updatedAt: number
  config: Record<string, unknown>
  dataState: PluginDataState
  manifest: {
    id: string
    slug: string
    version: string
    displayName: LocalizedText
    description: LocalizedText
    contributes?: Record<string, unknown>
  }
}

export interface PluginDraftSessionOptionView {
  pluginId: string
  id: string
  label: LocalizedText
  icon?: string
  when?: {
    workspaceContains?: string[]
    hasProject?: boolean
  }
  fields: Record<string, SduiFormField>
}

export interface PluginViewRefView {
  tier: 'builtin-chunk' | 'sdui' | 'sandboxed-webview'
  entry?: string
  hostNativeViewer?: 'pdf' | 'markdown' | 'code'
  sdui?: SduiViewSpec
  mobileFallback?: SduiViewSpec
}

export interface PluginWorkspaceViewerView {
  pluginId: string
  slug: string
  trustTier: PluginTrustTier
  id: string
  title: LocalizedText
  icon: string
  resourceSchemes: string[]
  defaultSplitRatio?: number
  keepMounted?: boolean
  view: PluginViewRefView
}

export interface PluginLinkSchemeView {
  pluginId: string
  slug: string
  trustTier: PluginTrustTier
  scheme: string
  icon: string
  hoverCardEndpoint?: string
  onClick:
    | { kind: 'open_viewer'; viewerId: string }
    | { kind: 'navigate'; routeTemplate: string }
}

export interface PluginUiManifestSnapshot {
  enabledPluginIds: string[]
  disabledPluginIds: string[]
  navItems?: Array<{
    pluginId: string
    id: string
    label: LocalizedText
    icon: string
    route: string
    officialRouteAlias?: string
    placement: string
    order: number
    sdui?: SduiViewSpec
    view?: PluginViewRefView
  }>
  workspaceViewers?: PluginWorkspaceViewerView[]
  linkSchemes?: PluginLinkSchemeView[]
  settingsSections: Array<{
    pluginId: string
    id: string
    group: string
    title: LocalizedText
    icon: string
    mode: string
    sdui?: SduiViewSpec
  }>
  inspectorTabs: Array<{
    pluginId: string
    slug?: string
    trustTier?: PluginTrustTier
    id: string
    title: LocalizedText
    icon: string
    order: number
    replacesCoreTab?: 'changes'
    when?: Record<string, unknown>
    keepMounted?: boolean
    sdui?: SduiViewSpec
    view?: PluginViewRefView
  }>
  draftSessionOptions?: PluginDraftSessionOptionView[]
  homeWidgets: Array<{
    pluginId: string
    id: string
    title: LocalizedText
    defaultSize: string
    sdui?: SduiViewSpec
  }>
  starterPrompts?: Array<{
    pluginId: string
    id: string
    title: LocalizedText
    subtitle: LocalizedText
    promptText: LocalizedText
    icon?: string
    order?: number
    actionKind?: 'prefill_prompt' | 'navigate'
    route?: string
  }>
  pluginRuntimeWeb?: Record<string, { slug: string; trustTier: PluginTrustTier; tier: string; hasWebAssets: boolean }>
}

export interface PluginMigrationBundleView {
  formatVersion: 'aa-plugin-migration/1'
  pluginId: string
  pluginVersion: string
  schemaVersion: number
  exportedAt: number
  includeSensitive: boolean
  checksumSha256: string
  counts?: Record<string, number>
  payload: Record<string, unknown>
}

export interface WorkspaceAllocationView {
  id: string
  projectId: string | null
  deviceId: string
  pluginId: string
  repoRoot: string
  gitCommonDir: string | null
  worktreePath: string
  branchName: string
  baseRef: string
  forkPolicy: 'clone' | 'share' | 'deny'
  dirtyForkStashSha: string | null
  refcount: number
  status: 'preparing' | 'ready' | 'failed' | 'releasing' | 'released'
  errorCode: string | null
  errorMessage: string | null
  meta: Record<string, unknown>
  createdAt: number
  updatedAt: number
  releasedAt: number | null
}

export interface PendingBotTemplateApproval {
  id: string
  kind: 'act_tool' | 'outbound_domain'
  target: string
  pluginId: string
  templateId: string
  fromVersion?: string | null
  toVersion: string
  status: 'pending_user_approval' | 'approved' | 'rejected'
  reason?: string
  createdAt: number
  decidedAt?: number
}

export interface BotTemplatePromptState {
  botId: string
  templateId: string | null
  templateBasePrompt: string | null
  templateBaseSnapshot: string | null
  userPromptMode: 'append_rules' | 'fork_override'
  userRulesText: string | null
  userForkedPrompt: string | null
  userToolOverrides: Record<string, 'allow' | 'deny'>
  approvedTemplateVersion: string | null
  pendingToolApprovals: PendingBotTemplateApproval[]
  hasPromptConflict: boolean
  effectivePrompt: string
}

export interface PluginsListResponse {
  plugins: InstalledPluginView[]
  ui: PluginUiManifestSnapshot
  capabilities: Array<{ capabilityId: string; version: string; pluginId: string; methods: string[] }>
}

export interface SessionPluginInjectionItem {
  pluginId: string
  slug: string
  displayName: LocalizedText
  trustTier: PluginTrustTier
  globalEnabled: boolean
  sessionOverride: boolean | null
  effectiveEnabled: boolean
  status: 'active' | 'folded' | 'skipped_privacy' | 'disabled_session' | 'disabled_global' | 'pending_reload'
  directToolCount: number
  foldedToolCount: number
  officialToolCount: number
  schemaTokens: number
  promptTokens: number
  contextTokens: number
  totalTokens: number
}

export interface SessionInjectionSummary {
  sessionId: string
  privacy: 'normal' | 'private' | 'sensitive'
  epochId: string | null
  surfaceHash: string | null
  needsReload: boolean
  activePluginCount: number
  directToolCount: number
  foldedToolCount: number
  schemaTokens: number
  promptTokens: number
  contextTokens: number
  totalTokens: number
  plugins: SessionPluginInjectionItem[]
  updatedAt: number
}

export interface WidgetSummaryCard {
  id: string
  title: string
  subtitle?: string
  badge?: { text: string; tone: 'neutral' | 'info' | 'warn' | 'alert' }
  timestamp?: number
  sensitivity: 'public' | 'private' | 'sealed'
  deepLink: string
}

export interface WidgetsSummaryResponse {
  schemaVersion: 'widgets-summary/1'
  generatedAt: number
  widgets: Record<string, {
    widgetId: string
    pluginId: string
    title: LocalizedText
    status: 'ok' | 'disabled' | 'error'
    cards: WidgetSummaryCard[]
    error?: string
  }>
  cards: Array<WidgetSummaryCard & { widgetId: string; pluginId: string }>
}

type ClientLike = Pick<HubClient, 'get' | 'post' | 'patch'>

export function resolvePluginText(text: LocalizedText | undefined, lang: 'zh' | 'en'): string {
  if (!text) return ''
  if (typeof text === 'string') return text
  return lang === 'en' ? (text.en || text.zh) : (text.zh || text.en)
}

export function formatCompactTokens(tokens: number): string {
  const n = Math.max(0, Math.round(Number.isFinite(tokens) ? tokens : 0))
  if (n < 1000) return String(n)
  const k = n / 1000
  return k >= 10 ? `${Math.round(k)}k` : `${k.toFixed(1).replace(/\.0$/, '')}k`
}

const cachedPluginSlugs = new Map<string, string>()
const pluginMutationListeners = new Set<() => void>()

export function onPluginMutated(fn: () => void): () => void {
  pluginMutationListeners.add(fn)
  return () => { pluginMutationListeners.delete(fn) }
}

function notifyPluginMutated(): void {
  for (const fn of pluginMutationListeners) {
    try { fn() } catch { /* isolate bad listener */ }
  }
}

async function clearDesktopPluginWebviewStorage(pluginId: string, slugOverride?: string): Promise<void> {
  if (typeof window === 'undefined') return
  const api = (window as unknown as {
    aaPlugin?: { clearStorage?: (input: { slug: string; hubUrl?: string }) => Promise<unknown> }
  }).aaPlugin
  if (!api || typeof api.clearStorage !== 'function') return
  const slug = (slugOverride ?? cachedPluginSlugs.get(pluginId) ?? '').trim().toLowerCase()
  if (!slug) return
  const hubUrl = getHub()?.url
  await api.clearStorage({ slug, ...(hubUrl ? { hubUrl } : {}) }).catch(() => undefined)
}

export async function fetchPlugins(client: ClientLike = hubClient): Promise<PluginsListResponse | null> {
  if (client === hubClient && !getHub()) return null
  const r = await client.get<PluginsListResponse>('/api/v1/plugins')
  for (const p of r.plugins ?? []) {
    if (p.pluginId && p.slug) cachedPluginSlugs.set(p.pluginId, p.slug)
  }
  return r
}

export async function enablePlugin(pluginId: string, client: ClientLike = hubClient): Promise<{ ok: true; plugin: InstalledPluginView }> {
  const res = await client.post<{ ok: true; plugin: InstalledPluginView }>(`/api/v1/plugins/${encodeURIComponent(pluginId)}/enable`)
  if (res.plugin?.slug) cachedPluginSlugs.set(pluginId, res.plugin.slug)
  if (client === hubClient) notifyPluginMutated()
  return res
}

export async function disablePlugin(pluginId: string, client: ClientLike = hubClient): Promise<{ ok: true; plugin: InstalledPluginView }> {
  const res = await client.post<{ ok: true; plugin: InstalledPluginView }>(`/api/v1/plugins/${encodeURIComponent(pluginId)}/disable`)
  if (res.plugin?.slug) cachedPluginSlugs.set(pluginId, res.plugin.slug)
  await clearDesktopPluginWebviewStorage(pluginId, res.plugin?.slug)
  if (client === hubClient) notifyPluginMutated()
  return res
}

export async function uninstallPlugin(
  pluginId: string,
  mode: 'keep_data' | 'purge' = 'keep_data',
  client: ClientLike = hubClient,
  opts?: { slug?: string },
): Promise<{ ok: true; pluginId: string; mode: 'keep_data' | 'purge'; dataState: 'kept' | 'purged' }> {
  const res = await client.post<{ ok: true; pluginId: string; mode: 'keep_data' | 'purge'; dataState: 'kept' | 'purged' }>(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/uninstall`,
    { mode },
  )
  await clearDesktopPluginWebviewStorage(pluginId, opts?.slug)
  if (mode === 'purge') cachedPluginSlugs.delete(pluginId)
  if (client === hubClient) notifyPluginMutated()
  return res
}

export async function fetchSessionInjectionSummary(
  sessionId: string,
  client: ClientLike = hubClient,
): Promise<SessionInjectionSummary> {
  return client.get<SessionInjectionSummary>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/injection-summary`)
}

export async function setSessionPluginOverride(
  sessionId: string,
  pluginId: string,
  enabled: boolean,
  client: ClientLike = hubClient,
): Promise<{ ok: true; summary: SessionInjectionSummary }> {
  return client.patch<{ ok: true; summary: SessionInjectionSummary }>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/plugin-overrides`,
    { pluginId, enabled },
  )
}

export async function reloadSessionTools(
  sessionId: string,
  client: ClientLike = hubClient,
): Promise<{ ok: true; changed: boolean; summary: SessionInjectionSummary }> {
  return client.post<{ ok: true; changed: boolean; summary: SessionInjectionSummary }>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/reload-tools`,
  )
}

export async function fetchWidgetsSummary(
  opts: { widgets?: string[]; limit?: number; includePrivate?: boolean } = {},
  client: ClientLike = hubClient,
): Promise<WidgetsSummaryResponse> {
  const query: Record<string, string | number | undefined> = {
    ...(opts.widgets && opts.widgets.length > 0 ? { widgets: opts.widgets.join(',') } : {}),
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts.includePrivate !== undefined ? { includePrivate: opts.includePrivate ? 'true' : 'false' } : {}),
  }
  return client.get<WidgetsSummaryResponse>('/api/v1/widgets/summary', { query })
}

export async function listWorkspaceAllocations(
  opts: { projectId?: string; deviceId?: string; sessionId?: string; status?: string } = {},
  client: ClientLike = hubClient,
): Promise<WorkspaceAllocationView[]> {
  const r = await client.get<{ allocations: WorkspaceAllocationView[] }>('/api/v1/workspaces/allocations', { query: opts })
  return r.allocations ?? []
}

export async function createWorkspaceAllocation(
  body: {
    deviceId: string
    projectId?: string
    pluginId: string
    repoRoot?: string
    branchName?: string
    baseRef?: string
    forkDirty?: boolean
    sessionId?: string
  },
  client: ClientLike = hubClient,
): Promise<{ ok: true; allocation: WorkspaceAllocationView }> {
  return client.post('/api/v1/workspaces/allocations', body)
}

export async function releaseWorkspaceAllocation(
  allocationId: string,
  opts: { deleteBranch?: boolean; confirmDestructive?: boolean; force?: boolean } = {},
  client: ClientLike = hubClient,
): Promise<{ ok: true; allocation: WorkspaceAllocationView; removed: boolean; branchDeleted: boolean }> {
  return client.post(`/api/v1/workspaces/allocations/${encodeURIComponent(allocationId)}/release`, opts)
}

export async function fetchBotTemplateState(
  botId: string,
  client: ClientLike = hubClient,
): Promise<{ state: BotTemplatePromptState }> {
  return client.get<{ state: BotTemplatePromptState }>(`/api/v1/bots/${encodeURIComponent(botId)}/template-state`)
}

export async function updateBotTemplatePromptApi(
  botId: string,
  patch: {
    userPromptMode?: 'append_rules' | 'fork_override'
    userRulesText?: string | null
    userForkedPrompt?: string | null
    resolveConflict?: boolean
  },
  client: ClientLike = hubClient,
): Promise<{ ok: true; state: BotTemplatePromptState }> {
  return client.patch<{ ok: true; state: BotTemplatePromptState }>(
    `/api/v1/bots/${encodeURIComponent(botId)}/template-prompt`,
    patch,
  )
}

export async function decideBotTemplateApprovalApi(
  botId: string,
  approvalId: string,
  decision: 'approve' | 'reject',
  client: ClientLike = hubClient,
): Promise<{ ok: true; approval: PendingBotTemplateApproval; state: BotTemplatePromptState }> {
  return client.post<{ ok: true; approval: PendingBotTemplateApproval; state: BotTemplatePromptState }>(
    `/api/v1/bots/${encodeURIComponent(botId)}/template-approvals/${encodeURIComponent(approvalId)}/decide`,
    { decision },
  )
}

export async function exportPluginMigration(
  pluginId: string,
  opts: { includeSensitive?: boolean } = {},
  client: ClientLike = hubClient,
): Promise<{ ok: true; pluginId: string; method: string; bundle: PluginMigrationBundleView; byteLength: number }> {
  return client.post(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/migration/export`,
    { includeSensitive: opts.includeSensitive === true },
  )
}

export async function importPluginMigration(
  pluginId: string,
  input: {
    bundle: PluginMigrationBundleView
    mode?: 'merge' | 'replace'
    allowSensitive?: boolean
    dryRun?: boolean
  },
  client: ClientLike = hubClient,
): Promise<{
  ok: true
  pluginId: string
  method: string
  mode: 'merge' | 'replace'
  dryRun: boolean
  imported: Record<string, number>
  skipped?: Record<string, number>
  missingDependencies?: string[]
}> {
  return client.post(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/migration/import`,
    input,
  )
}

export async function resyncPluginMigration(
  pluginId: string,
  opts: { reason?: string; resetExpiredCursor?: boolean } = {},
  client: ClientLike = hubClient,
): Promise<{ ok: true; pluginId: string; method: string; cursorsReset: number; resynced?: Record<string, number> }> {
  return client.post(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/migration/full-resync`,
    opts,
  )
}
