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

export interface PluginQuickSettingView {
  pluginId: string
  slug: string
  trustTier: PluginTrustTier
  id: string
  title: LocalizedText
  subtitle?: LocalizedText
  icon: string
  accentColor?: string
  kind: 'tile' | 'row' | 'toggle'
  order: number
  targetSection?: string
  configToggleKey?: string
  toggleValue?: boolean
}

export interface PluginSettingsSubPageView {
  id: string
  group?: string
  groupLabel?: LocalizedText
  title: LocalizedText
  subtitle?: LocalizedText
  icon?: string
  order?: number
  mode: 'schema-subset' | 'sdui' | 'builtin-view'
  schemaKeys?: string[]
  sdui?: SduiViewSpec
  builtinViewKey?: string
}

export interface PluginSettingsDynamicListView {
  id: string
  sectionLabel: LocalizedText
  listEndpoint: string
  detailSduiEndpoint: string
  createAction?: {
    label: LocalizedText
    icon?: string
    sduiEndpoint: string
  }
}

export interface PluginSettingsWorkbenchView {
  defaultPageId?: string
  sidebarHeaderCard?: SduiViewSpec
  pages: PluginSettingsSubPageView[]
  dynamicLists?: PluginSettingsDynamicListView[]
}

export interface PluginStoreHighlightView {
  title: LocalizedText
  description: LocalizedText
}

export interface PluginStorePreviewView {
  title: LocalizedText
  lines: LocalizedText[]
}

export interface PluginStorePresentationView {
  tagline?: LocalizedText
  overview?: LocalizedText
  accentColor?: string
  highlights?: PluginStoreHighlightView[]
  preview?: PluginStorePreviewView
}

export interface PluginDependenciesView {
  required: string[]
  recommended: string[]
  missingRequired: string[]
  activeDependents: string[]
}

export interface MarketplaceBundleView {
  id: string
  name: LocalizedText
  tag: LocalizedText
  tagline: LocalizedText
  gradient: string
  pluginIds: string[]
  mode?: 'install' | 'minimal'
}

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
    icon?: string
    author?: { name: string; url?: string }
    displayName: LocalizedText
    description: LocalizedText
    presentation?: PluginStorePresentationView
    dependencies?: { required?: string[]; recommended?: string[] }
    settingsSchema?: {
      type: 'object'
      properties: Record<string, SduiFormField>
    }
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
  installedPluginIds?: string[]
  enabledPluginIds: string[]
  disabledPluginIds: string[]
  navItems?: Array<{
    pluginId: string
    slug?: string
    trustTier?: PluginTrustTier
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
  quickSettings?: PluginQuickSettingView[]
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

type ClientLike = Pick<HubClient, 'get' | 'post' | 'patch'> & Partial<Pick<HubClient, 'delete'>>

export function resolvePluginText(text: LocalizedText | unknown, lang: 'zh' | 'en'): string {
  if (!text) return ''
  if (typeof text === 'string') return text
  if (typeof text !== 'object' || Array.isArray(text)) return ''
  const rec = text as { zh?: unknown; en?: unknown }
  const primary = lang === 'en' ? rec.en : rec.zh
  if (typeof primary === 'string' && primary.length > 0) return primary
  const fallback = lang === 'en' ? rec.zh : rec.en
  if (typeof fallback === 'string') return fallback
  return ''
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

export async function enablePlugin(
  pluginId: string,
  clientOrOpts: ClientLike | { enableDependencies?: boolean } = hubClient,
  maybeClient?: ClientLike,
): Promise<{ ok: true; plugin: InstalledPluginView }> {
  const isClient = typeof (clientOrOpts as ClientLike)?.post === 'function'
  const client: ClientLike = isClient ? (clientOrOpts as ClientLike) : (maybeClient ?? hubClient)
  const enableDependencies = !isClient ? Boolean((clientOrOpts as { enableDependencies?: boolean })?.enableDependencies) : false
  const res = await client.post<{ ok: true; plugin: InstalledPluginView }>(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/enable`,
    enableDependencies ? { enableDependencies: true } : undefined,
  )
  if (res.plugin?.slug) cachedPluginSlugs.set(pluginId, res.plugin.slug)
  if (client === hubClient) notifyPluginMutated()
  return res
}

export async function disablePlugin(
  pluginId: string,
  clientOrOpts: ClientLike | { cascade?: boolean } = hubClient,
  maybeClient?: ClientLike,
): Promise<{ ok: true; plugin: InstalledPluginView }> {
  const isClient = typeof (clientOrOpts as ClientLike)?.post === 'function'
  const client: ClientLike = isClient ? (clientOrOpts as ClientLike) : (maybeClient ?? hubClient)
  const cascade = !isClient ? Boolean((clientOrOpts as { cascade?: boolean })?.cascade) : false
  const res = await client.post<{ ok: true; plugin: InstalledPluginView }>(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/disable`,
    cascade ? { cascade: true } : undefined,
  )
  if (res.plugin?.slug) cachedPluginSlugs.set(pluginId, res.plugin.slug)
  await clearDesktopPluginWebviewStorage(pluginId, res.plugin?.slug)
  if (client === hubClient) notifyPluginMutated()
  return res
}

export async function uninstallPlugin(
  pluginId: string,
  mode: 'keep_data' | 'purge' = 'keep_data',
  client: ClientLike = hubClient,
  opts?: { slug?: string; cascade?: boolean },
): Promise<{ ok: true; pluginId: string; mode: 'keep_data' | 'purge'; dataState: 'kept' | 'purged' }> {
  const res = await client.post<{ ok: true; pluginId: string; mode: 'keep_data' | 'purge'; dataState: 'kept' | 'purged' }>(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/uninstall`,
    { mode, ...(opts?.cascade ? { cascade: true } : {}) },
  )
  await clearDesktopPluginWebviewStorage(pluginId, opts?.slug)
  if (mode === 'purge') cachedPluginSlugs.delete(pluginId)
  if (client === hubClient) notifyPluginMutated()
  return res
}

export async function updatePluginConfig(
  pluginId: string,
  config: Record<string, unknown>,
  client: ClientLike = hubClient,
): Promise<{ ok: true; plugin: InstalledPluginView }> {
  const res = await client.patch<{ ok: true; plugin: InstalledPluginView }>(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/config`,
    config,
  )
  if (client === hubClient) notifyPluginMutated()
  return res
}

export interface PluginSidecarPlacementView {
  pluginId: string
  placementMode: 'server-unit' | 'device-pinned' | 'device-workspace' | 'remote-http'
  targetDeviceId: string | null
  remoteUrl: string | null
  localExecConfirmedAt: number | null
  restartStrikes: number
  lastError: string | null
  meta: Record<string, unknown>
}

export async function fetchPluginPlacement(
  pluginId: string,
  client: ClientLike = hubClient,
): Promise<{ placement: PluginSidecarPlacementView | null }> {
  return client.get<{ placement: PluginSidecarPlacementView | null }>(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/placement`,
  )
}

export async function confirmPluginLocalExec(
  pluginId: string,
  client: ClientLike = hubClient,
): Promise<{ ok: true; placement: PluginSidecarPlacementView }> {
  const res = await client.post<{ ok: true; placement: PluginSidecarPlacementView }>(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/confirm-local-exec`,
    {},
  )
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

// ── Phase 5 Plugin Marketplace, Impact Preview, Revocations, Archived Data & Profile API ─────────

export type PluginCapabilityTier = 'high_risk_human_gate' | 'low_risk_auto_index'
export type RevocationSeverity = 'advisory' | 'disable' | 'critical_malware'

export interface RegistrySourceView {
  sourceId: string
  name: string
  baseUrl: string
  publicKeys: Record<string, string>
  mirrorUrls: string[]
  enabled: boolean
  isDefault: boolean
  lastIndexSerial: number
  lastRevokedSerial: number
  lastRevokedEtag: string | null
  lastSyncedAt: number | null
  lastError: string | null
  createdAt: number
  updatedAt: number
}

export interface PluginRevocationAlertView {
  pluginId: string
  sourceId: string
  severity: RevocationSeverity
  affectedVersions: string
  assetSha256: string | null
  reason: LocalizedText
  fixedIn: string | null
  issuedAt: string
  revokedSerial: number
  detectedAt: number
  autoDisabledAt: number | null
  acknowledgedAt: number | null
}

export interface PluginProvenanceView {
  pluginId: string
  sourceType: 'builtin' | 'registry' | 'sideload_repo' | 'sideload_archive' | 'dev_dir'
  sourceId: string | null
  repo: string | null
  githubRepoId: number | null
  githubOwnerId: number | null
  maintainerUserIds: number[]
  installedVersion: string
  assetSha256: string | null
  detailSha256: string | null
  manifestSha256: string | null
  capabilityTier: PluginCapabilityTier
  reviewedVersion: string | null
  sideloaded: boolean
  installedDir: string | null
  installedAt: number
  updatedAt: number
}

export interface MarketplaceDiscoverItemView {
  id: string
  slug: string
  displayName: LocalizedText
  description: LocalizedText
  version: string
  latestVersion: string
  trustTier: PluginTrustTier
  capabilityTier: PluginCapabilityTier
  category: string
  tags: string[]
  origin: 'builtin' | 'featured' | 'registry' | 'sideloaded'
  sourceId: string | null
  repo: string | null
  homepage: string | null
  installed: boolean
  enabled: boolean
  dataState: 'active' | 'kept' | 'purged' | 'not_installed'
  installedVersion: string | null
  updateAvailable: boolean
  sideloaded: boolean
  reviewed: boolean
  compatibleWithHost: boolean
  revocation: PluginRevocationAlertView | null
  provenance: PluginProvenanceView | null
  dependencies?: PluginDependenciesView
  manifest?: Record<string, unknown>
}

export interface MarketplaceDiscoverResponse {
  hostVersion: string
  isPrereleaseHost: boolean
  clockSkewWarning: boolean
  sources: RegistrySourceView[]
  items: MarketplaceDiscoverItemView[]
  bundles?: MarketplaceBundleView[]
  revocations: PluginRevocationAlertView[]
}

export interface InstallImpactDependencyView {
  pluginId: string
  version: string
  displayName: LocalizedText
  trustTier: PluginTrustTier
  capabilityTier: PluginCapabilityTier
  status: 'active' | 'will_enable' | 'will_install' | 'unavailable'
  requiresRiskConfirmation: boolean
  riskWarnings: string[]
  permissions: {
    outboundDomains: string[]
    oauthProviders: string[]
    deviceVerbs: string[]
    storage: string[]
    aiInjectionScopes: string[]
  }
}

export interface InstallImpactRiskWarningItemView {
  code:
    | 'sideload_unverified'
    | 'high_capability'
    | 'outbound_domains'
    | 'user_session_injection'
    | 'local_sidecar_exec'
    | 'dependency_missing'
    | 'dependency_risk'
  severity: 'warn' | 'info'
  title: LocalizedText
  detail: LocalizedText
  meta?: Record<string, string | string[]>
}

export interface InstallImpactPreviewView {
  pluginId: string
  slug: string
  version: string
  displayName: LocalizedText
  description: LocalizedText
  icon?: string
  presentation?: {
    tagline?: LocalizedText
    highlights?: Array<{ title: LocalizedText; description: LocalizedText }>
  }
  uiSummary?: {
    navItems: number
    inspectorTabs: number
    replacesCoreTabs: string[]
    draftOptions: number
    quickSettings: number
    widgets: number
  }
  trustTier: PluginTrustTier
  capabilityTier: PluginCapabilityTier
  origin: 'builtin' | 'featured' | 'registry' | 'sideload_repo' | 'sideload_archive'
  requiresRiskConfirmation: boolean
  riskWarnings: string[]
  riskWarningItems?: InstallImpactRiskWarningItemView[]
  requiredDependencies?: InstallImpactDependencyView[]
  tools: Array<{
    name: string
    wireName: string
    description?: string
    tier: 'none' | 'read' | 'act'
    taintPolicy: 'strict_confirm' | 'safe_scoped_sink'
    schemaTokens: number
    scopes: string[]
    officialAlias?: string
  }>
  toolBudget: {
    directToolCount: number
    foldedToolCount: number
    actToolCount: number
    readToolCount: number
    estimatedSchemaTokens: number
    budgetLimitTools: number
    budgetLimitSchemaTokens: number
    tokenBudgetPercent: number
    userSessionToolCount?: number
    userSessionSchemaTokens?: number
    userSessionTokenBudgetPercent?: number
    botOnlyToolCount?: number
  }
  prompts: Array<{
    id: string
    slot: string | null
    priority: number
    maxTokens: number
    scopes: string[]
    template?: LocalizedText
    semanticTags?: string[]
  }>
  estimatedPromptTokens: number
  contextProviders: Array<{
    id: string
    mode: string
    minTaint: string
    maxTokens: number
  }>
  estimatedContextTokens: number
  botTemplates: Array<{
    templateId: string
    name: LocalizedText
    role?: LocalizedText
    cardinality: string
    autoProvision?: boolean
    headless: boolean
    executionStance?: string
    declaredNativeToolPolicy: string
    enforcedNativeToolPolicy: string
    enforcedAllowExternalMcpRelay: boolean
    triggers?: Array<{ kind: string; eventName?: string; defaultCron?: string }>
    grantedPluginTools?: string[]
    grantedCoreTools?: string[]
    promptPreview?: LocalizedText
  }>
  permissions: {
    raw: unknown[]
    outboundDomains: string[]
    oauthProviders: string[]
    deviceVerbs: string[]
    storage: string[]
    aiInjectionScopes: string[]
  }
  sidecar: {
    runtimeKind: string
    stateScope: string | null
    defaultPlacement: string | null
    memoryLimitMb: number | null
    requiresLocalExecConfirmation: boolean
  }
  privacyStatement: {
    sensitiveSessionBlocked: boolean
    summary: LocalizedText
  }
  upgradeDiff: {
    fromVersion: string
    toVersion: string
    addedTools: string[]
    removedTools: string[]
    addedPermissions: string[]
    addedOutboundDomains: string[]
  } | null
}

export interface ArchivedPluginDataItemView {
  pluginId: string
  slug: string
  version: string
  displayName: LocalizedText
  trustTier: PluginTrustTier
  builtin: boolean
  updatedAt: number
  storage: {
    pluginId: string
    kvEntries: number
    collectionDocs: number
    blobCount: number
    blobBytes: number
    sqliteBytes: number
    totalDiskBytes: number
  }
  tableRowCounts: Record<string, number>
  totalTableRows: number
}

export interface ArchivedPluginDataResponse {
  items: ArchivedPluginDataItemView[]
  totalDiskBytes: number
  totalTableRows: number
}

export interface AnywhereProfileDocumentView {
  schemaVersion: 'anywhere-profile/1'
  exportedAt: string
  hostVersion: string
  plugins: Array<{
    pluginId: string
    slug: string
    version: string
    enabled: boolean
    installed: boolean
    trustTier: PluginTrustTier
    builtin: boolean
    sourceType: string
    sourceId: string | null
    repo: string | null
    config: Record<string, unknown>
  }>
  registrySources: Array<{
    sourceId: string
    name: string
    baseUrl: string
    mirrorUrls: string[]
    publicKeys: Record<string, string>
    enabled: boolean
    isDefault: boolean
  }>
}

export interface ProfileImportResultView {
  ok: true
  dryRun: boolean
  actions: Array<{
    kind: 'enable' | 'disable' | 'update_config' | 'upsert_source' | 'skip_not_installed' | 'skip_invalid'
    targetId: string
    detail: string
  }>
  appliedCount: number
  skippedCount: number
  scrubbedKeysCount: number
}

export function formatStorageBytes(bytes: number): string {
  const n = Math.max(0, Number.isFinite(bytes) ? bytes : 0)
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export async function fetchMarketplaceDiscover(
  opts: { search?: string; category?: string; tier?: string; refresh?: boolean; signal?: AbortSignal } = {},
  client: ClientLike = hubClient,
): Promise<MarketplaceDiscoverResponse> {
  return client.get<MarketplaceDiscoverResponse>('/api/v1/plugins/marketplace/discover', {
    query: {
      ...(opts.search ? { search: opts.search } : {}),
      ...(opts.category && opts.category !== 'all' ? { category: opts.category } : {}),
      ...(opts.tier && opts.tier !== 'all' ? { tier: opts.tier } : {}),
      ...(opts.refresh ? { refresh: 'true' } : {}),
    },
    ...(opts.refresh ? { timeoutMs: 60_000 } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
}

export async function previewMarketplaceInstall(
  input: {
    pluginId?: string
    sourceId?: string
    version?: string
    repoSpec?: string
    manifest?: Record<string, unknown>
    archiveBase64?: string
    origin?: InstallImpactPreviewView['origin']
  },
  client: ClientLike = hubClient,
): Promise<{ ok: true; preview: InstallImpactPreviewView; archiveSha256?: string; fileCount?: number; repo?: string }> {
  return client.post('/api/v1/plugins/marketplace/preview', input, {
    timeoutMs: input.archiveBase64 || input.repoSpec ? 120_000 : 60_000,
  })
}

export async function installMarketplacePlugin(
  input: { pluginId: string; sourceId?: string; version?: string; confirmRisk?: boolean; installDependencies?: boolean },
  client: ClientLike = hubClient,
): Promise<{ ok: true; plugin: InstalledPluginView; preview: InstallImpactPreviewView; installedDependencies?: string[] }> {
  const res = await client.post<{ ok: true; plugin: InstalledPluginView; preview: InstallImpactPreviewView; installedDependencies?: string[] }>(
    '/api/v1/plugins/marketplace/install',
    input,
    { timeoutMs: 120_000 },
  )
  if (res.plugin?.slug) cachedPluginSlugs.set(res.plugin.pluginId, res.plugin.slug)
  if (client === hubClient) notifyPluginMutated()
  return res
}

export async function applyMarketplaceBundle(
  bundleId: string,
  input: { pluginIds?: string[]; confirmRisk?: boolean } = {},
  client: ClientLike = hubClient,
): Promise<{
  ok: true
  bundleId: string
  installed: string[]
  enabled: string[]
  disabled: string[]
}> {
  const res = await client.post<{
    ok: true
    bundleId: string
    installed: string[]
    enabled: string[]
    disabled: string[]
  }>(
    `/api/v1/plugins/marketplace/bundles/${encodeURIComponent(bundleId)}/apply`,
    input,
    { timeoutMs: 120_000 },
  )
  if (client === hubClient) notifyPluginMutated()
  return res
}

export async function sideloadPluginFromRepo(
  input: { repoSpec: string; confirmUntrusted: boolean },
  client: ClientLike = hubClient,
): Promise<{ ok: true; plugin: InstalledPluginView; provenance: PluginProvenanceView; preview: InstallImpactPreviewView }> {
  const res = await client.post<{ ok: true; plugin: InstalledPluginView; provenance: PluginProvenanceView; preview: InstallImpactPreviewView }>(
    '/api/v1/plugins/marketplace/sideload/repo',
    input,
    { timeoutMs: 120_000 },
  )
  if (res.plugin?.slug) cachedPluginSlugs.set(res.plugin.pluginId, res.plugin.slug)
  if (client === hubClient) notifyPluginMutated()
  return res
}

export async function sideloadPluginFromArchive(
  input: { archiveBase64: string; confirmUntrusted: boolean },
  client: ClientLike = hubClient,
): Promise<{ ok: true; plugin: InstalledPluginView; provenance: PluginProvenanceView; preview: InstallImpactPreviewView }> {
  const res = await client.post<{ ok: true; plugin: InstalledPluginView; provenance: PluginProvenanceView; preview: InstallImpactPreviewView }>(
    '/api/v1/plugins/marketplace/sideload/archive',
    input,
    { timeoutMs: 120_000 },
  )
  if (res.plugin?.slug) cachedPluginSlugs.set(res.plugin.pluginId, res.plugin.slug)
  if (client === hubClient) notifyPluginMutated()
  return res
}

export async function fetchRegistrySources(client: ClientLike = hubClient): Promise<{ sources: RegistrySourceView[] }> {
  return client.get('/api/v1/plugins/marketplace/sources')
}

export async function upsertRegistrySource(
  input: {
    sourceId: string
    name: string
    baseUrl: string
    publicKeys: Record<string, string>
    mirrorUrls?: string[]
    enabled?: boolean
  },
  client: ClientLike = hubClient,
): Promise<{ ok: true; source: RegistrySourceView }> {
  return client.post('/api/v1/plugins/marketplace/sources', input)
}

export async function deleteRegistrySource(
  sourceId: string,
  client: ClientLike = hubClient,
): Promise<{ ok: true; sourceId: string }> {
  if (!client.delete) throw new Error('HTTP DELETE not supported by client')
  return client.delete(`/api/v1/plugins/marketplace/sources/${encodeURIComponent(sourceId)}`)
}

export async function syncRegistrySource(
  sourceId: string,
  client: ClientLike = hubClient,
): Promise<{ ok: true; source: RegistrySourceView; expired: boolean; clockSkewWarning: boolean }> {
  return client.post(`/api/v1/plugins/marketplace/sources/${encodeURIComponent(sourceId)}/sync`, {}, { timeoutMs: 60_000 })
}

export async function checkPluginRevocations(
  opts: { sourceId?: string; force?: boolean } = {},
  client: ClientLike = hubClient,
): Promise<{
  ok: true
  checkedSources?: number
  notModifiedCount?: number
  matchedRevocations?: PluginRevocationAlertView[]
  autoDisabledPlugins?: string[]
}> {
  const res = await client.post<{
    ok: true
    checkedSources?: number
    notModifiedCount?: number
    matchedRevocations?: PluginRevocationAlertView[]
    autoDisabledPlugins?: string[]
  }>('/api/v1/plugins/marketplace/revocations/check', opts, { timeoutMs: 60_000 })
  if (client === hubClient) notifyPluginMutated()
  return res
}

export async function fetchArchivedPluginData(
  clientOrOpts?: ClientLike | { signal?: AbortSignal },
  maybeClient?: ClientLike,
): Promise<ArchivedPluginDataResponse> {
  let client: ClientLike = hubClient
  let signal: AbortSignal | undefined
  if (clientOrOpts && 'get' in clientOrOpts) {
    client = clientOrOpts
  } else if (clientOrOpts) {
    signal = clientOrOpts.signal
    if (maybeClient) client = maybeClient
  }
  return client.get('/api/v1/plugins/archived-data', signal ? { signal } : undefined)
}

export async function reloadDevPlugins(
  opts: { dirs?: string } = {},
  client: ClientLike = hubClient,
): Promise<{
  ok: true
  scannedDirs: string[]
  loaded: Array<{ dir: string; pluginId: string; version: string; status: string }>
  errors: Array<{ dir: string; error?: string }>
}> {
  const res = await client.post<{
    ok: true
    scannedDirs: string[]
    loaded: Array<{ dir: string; pluginId: string; version: string; status: string }>
    errors: Array<{ dir: string; error?: string }>
  }>('/api/v1/plugins/dev/reload', opts)
  if (client === hubClient) notifyPluginMutated()
  return res
}

export async function exportAnywhereProfile(
  client: ClientLike = hubClient,
): Promise<{ ok: true; profile: AnywhereProfileDocumentView; scrubbedKeysCount: number }> {
  return client.get('/api/v1/plugins/profile/export')
}

export async function importAnywhereProfile(
  input: { profile: Record<string, unknown>; dryRun?: boolean },
  client: ClientLike = hubClient,
): Promise<ProfileImportResultView> {
  const res = await client.post<ProfileImportResultView>('/api/v1/plugins/profile/import', input)
  if (!input.dryRun && client === hubClient) notifyPluginMutated()
  return res
}

export async function callPluginApi<T = unknown>(
  pluginId: string,
  subPath: string,
  opts: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
    body?: unknown
    query?: Record<string, string | number | undefined>
    signal?: AbortSignal
    timeoutMs?: number
  } = {},
  client: ClientLike = hubClient,
): Promise<T> {
  const cleanSub = subPath.replace(/^\/+/, '')
  const path = `/api/v1/plugins/${encodeURIComponent(pluginId)}/api/${cleanSub}`
  const method = opts.method ?? 'GET'
  if (method === 'GET') {
    return client.get<T>(path, {
      ...(opts.query ? { query: opts.query } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    })
  }
  if (method === 'POST') {
    return client.post<T>(path, opts.body ?? {}, {
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    })
  }
  if (method === 'PATCH') {
    return client.patch<T>(path, opts.body ?? {}, {
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    })
  }
  if (method === 'DELETE' && client.delete) {
    return client.delete<T>(path, {
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    })
  }
  throw new Error(`HTTP ${method} not supported by client`)
}

export interface PluginAiAssistResponse {
  ok: true
  configured: boolean
  text: string | null
  model?: string
}

export async function callPluginAiAssist(
  pluginId: string,
  input: {
    systemPrompt: string
    userPrompt: string
    maxTokens?: number
    sessionId?: string
    signal?: AbortSignal
  },
  client: ClientLike = hubClient,
): Promise<PluginAiAssistResponse> {
  return client.post<PluginAiAssistResponse>(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/ai/assist`,
    {
      systemPrompt: input.systemPrompt,
      userPrompt: input.userPrompt,
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    },
    {
      timeoutMs: 60_000,
      ...(input.signal ? { signal: input.signal } : {}),
    },
  )
}
