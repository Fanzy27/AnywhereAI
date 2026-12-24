/**
 * Strongly typed frozen contracts for `@anywhereai/plugin-sdk` v1.0.0 (`pluginApiVersion: '1.0'`).
 *
 * Covers the complete Phase 1–4 surface:
 *  - Manifest, runtime (`builtin-inproc` | `out-of-proc-sidecar` | `none`), stateScope, placement
 *  - Closed 16-primitive `sdui/v1`, `ui.workspaceViewers`, `ui.linkSchemes`, `ui.draftSessionOptions`,
 *    `ui.starterPrompts`, `replacesCoreTab`
 *  - Multimodal `PluginContentPart`, `Selection <-> Reveal` bus types
 *  - Symmetric `migration: { export, import, fullResyncMethod }` contract + JSON Schema
 *  - Bot templates, tools, `safe_scoped_sink`, prompts, push/pull context providers, storage API
 */
import {
  MAX_PLUGIN_MIGRATION_BYTES,
  PLUGIN_MIGRATION_FORMAT_VERSION,
  PLUGIN_MIGRATION_JSON_SCHEMA,
  PLUGIN_SDK_FROZEN_API_VERSION,
  SUPPORTED_PLUGIN_API_VERSIONS,
  buildMigrationChecksumCanonicalJson,
  canonicalJsonStringify,
  resolveEffectiveCodeWritePolicy,
  type LinkSchemeContribution,
  type MigrationChecksumEnvelope,
  type NormalizedPluginMigrationContract,
  type PluginApiVersion,
  type PluginContentPart,
  type PluginLocator,
  type PluginMigrationBundle,
  type PluginMigrationContract,
  type PluginMigrationImportMode,
  type PluginRevealRequest,
  type PluginSelectionRef,
  type PluginViewRef,
  type ReplacesCoreTab,
  type SduiAction,
  type SduiDraftSessionOption,
  type SduiFormField,
  type SduiNode,
  type SduiViewSpec,
  type StarterPromptContribution,
  type WorkspaceViewerContribution,
} from '@anywhereai/protocol'

export const PLUGIN_SDK_VERSION = '1.0.0' as const
export const PLUGIN_API_VERSION = PLUGIN_SDK_FROZEN_API_VERSION

export {
  MAX_PLUGIN_MIGRATION_BYTES,
  PLUGIN_MIGRATION_FORMAT_VERSION,
  PLUGIN_MIGRATION_JSON_SCHEMA,
  PLUGIN_SDK_FROZEN_API_VERSION,
  SUPPORTED_PLUGIN_API_VERSIONS,
  buildMigrationChecksumCanonicalJson,
  canonicalJsonStringify,
  resolveEffectiveCodeWritePolicy,
}

export type {
  LinkSchemeContribution,
  MigrationChecksumEnvelope,
  NormalizedPluginMigrationContract,
  PluginApiVersion,
  PluginContentPart,
  PluginLocator,
  PluginMigrationBundle,
  PluginMigrationContract,
  PluginMigrationImportMode,
  PluginRevealRequest,
  PluginSelectionRef,
  PluginViewRef,
  ReplacesCoreTab,
  SduiAction,
  SduiDraftSessionOption,
  SduiFormField,
  SduiNode,
  SduiViewSpec,
  StarterPromptContribution,
  WorkspaceViewerContribution,
}

export type PluginTrustTier = 'official' | 'verified' | 'community_local'
export type BackendRuntimeKind = 'builtin-inproc' | 'out-of-proc-sidecar' | 'none'
export type SidecarStateScope = 'hub_singleton' | 'device_workspace'
export type SidecarPlacement = 'server-unit' | 'device-pinned' | 'device-workspace' | 'remote-http'
export type UiSurfaceTier = 'builtin-chunk' | 'sdui' | 'sandboxed-webview'
export type DataSensitivity = 'public' | 'private' | 'sealed'
export type TaintLevel = 'trusted_metadata' | 'user_local' | 'external_untrusted'
export type PluginPromptSlot = 'work_tracking_rule' | 'delivery_rule' | 'memory_rule'
export type PluginInjectionScope = 'plugin_bots' | 'workspace_sessions' | 'steward_bots' | 'all_user_sessions'
export type LocalizedText = string | { zh: string; en: string }
export type DeviceVerbScope = 'git.worktree' | 'git.inspect' | 'git.push' | 'workspace.read_meta'

export type PluginPermission =
  | 'storage:kv'
  | 'storage:sqlite'
  | 'storage:blobs'
  | { kind: 'network:outbound'; domains: string[] }
  | { kind: 'oauth:connector'; providers: string[] }
  | 'session:read'
  | 'session:lifecycle'
  | 'workspace:allocate'
  | { kind: 'device:verbs'; verbs: DeviceVerbScope[] }
  | 'browser:capture_active_session'
  | 'ai:inject:bots'
  | 'ai:inject:user-sessions'
  | 'bot:register'
  | 'scheduler:jobs'
  | 'notifications:send'
  | 'routes:http'
  | { kind: 'capability:consume'; capability: string }

export interface CapabilityDeclaration {
  id: string
  version: string
  overridesCoreSlot?: 'storage.bot_memory' | 'home.layout_source'
  methods: string[]
  extensionHooks?: string[]
}

export interface CapabilityRequirement {
  capability: string
  versionRange: string
  preferredProvider?: string
}

export interface InjectionTargetRecommendation {
  scopes: PluginInjectionScope[]
  botTemplates?: string[]
  workspaceContains?: string[]
  requiresCapabilities?: string[]
  allowedPrivacy?: Array<'normal' | 'private'>
}

export interface SafeScopedSinkPolicy {
  /** Kernel-enforced target boundary when executing an `act` tool under `external_untrusted` taint. */
  boundary: 'bound_worktree' | 'bound_pr' | 'session_scope' | 'project_scope'
  pathArgKeys?: string[]
  branchArgKeys?: string[]
  repoArgKeys?: string[]
  prNumberArgKeys?: string[]
  verdictArgKey?: string
  allowedVerdicts?: string[]
  forbidTrueArgKeys?: string[]
}

export interface ToolContribution {
  name: string
  officialAlias?: string
  description: string
  inputSchema: Record<string, unknown>
  tier: 'none' | 'read' | 'act'
  taintPolicy?: 'strict_confirm' | 'safe_scoped_sink'
  taintScope?: SafeScopedSinkPolicy
  /** When true, AI MCP `tools/call` ALWAYS requires an explicit verified human approval decision (even in untainted sessions). */
  requiresHumanApproval?: boolean
  stewardControlPlane?: boolean
  idempotent?: boolean
  maxResultBytes?: number
  executor?:
    | { kind: 'core_handler'; method: string }
    | { kind: 'sidecar_mcp'; toolName: string }
    | { kind: 'device_verb'; verb: string }
  recommendedTargets: InjectionTargetRecommendation
}

export interface PromptContribution {
  id: string
  channel: 'static_system'
  slot?: PluginPromptSlot
  priority: number
  semanticTags?: string[]
  exclusiveDomain?: string
  tokenBudget: { maxTokens: number; overflow: 'truncate' | 'drop' }
  recommendedTargets: InjectionTargetRecommendation
  template?: LocalizedText
  builderMethod?: string
}

export interface ContextProviderContribution {
  id: string
  mode: 'push_snapshot' | 'pull_on_turn'
  cacheStrategy: 'hash_delta' | 'always'
  minTaint?: TaintLevel
  tokenBudget: { minTokens: number; maxTokens: number; truncationMode: 'tail_lines' | 'drop' }
  recommendedTargets: InjectionTargetRecommendation
  pullMethod?: string
}

export interface BotTemplateContribution {
  key: string
  defaultName: LocalizedText
  defaultRole: LocalizedText
  defaultColor?: string
  cardinality: 'singleton' | 'per_project' | 'multi'
  autoProvision?: boolean
  nativeToolPolicy: 'deny_all' | 'readonly_sandbox' | 'project_scoped'
  headless: boolean
  executionStance: 'delegate_only' | 'hands_on' | 'readonly_mcp' | 'vault_mcp_only' | 'scoped_mcp_only'
  allowExternalMcpRelay: boolean
  sessionMode: 'persistent' | 'ephemeral_worker'
  defaultReportsTo?: 'chief' | 'none'
  baseSystemPrompt: LocalizedText
  defaultToolGrants: {
    coreTools?: string[]
    pluginTools?: string[]
    optionalCapabilityTools?: Array<{ capability: string; tools: string[] }>
  }
  triggers?: Array<
    | { kind: 'manual' }
    | { kind: 'schedule'; defaultCron: string; configurable: boolean }
    | { kind: 'event'; eventName: string }
  >
}

export interface PluginQuickSettingContribution {
  id: string
  title: LocalizedText
  subtitle?: LocalizedText
  icon: string
  accentColor?: string
  kind: 'tile' | 'row' | 'toggle'
  order?: number
  targetSection?: string
  configToggleKey?: string
}

export interface PluginSettingsSubPage {
  /** Stable sub-page identifier used in deep routes (`#/settings/plugin:<id>/<subPageId>`). */
  id: string
  group?: string
  groupLabel?: LocalizedText
  title: LocalizedText
  subtitle?: LocalizedText
  icon?: string
  order?: number
  /** `builtin-view` is restricted exclusively to `official` plugins. */
  mode: 'schema-subset' | 'sdui' | 'builtin-view'
  schemaKeys?: string[]
  sdui?: SduiViewSpec
  builtinViewKey?: string
}

export interface PluginSettingsDynamicListSource {
  id: string
  sectionLabel: LocalizedText
  /** Relative plugin API sub-path (auto-prefixed with `/api/v1/plugins/:id/api/`). */
  listEndpoint: string
  detailSduiEndpoint: string
  createAction?: {
    label: LocalizedText
    icon?: string
    sduiEndpoint: string
  }
}

export interface PluginSettingsWorkbenchSpec {
  defaultPageId?: string
  sidebarHeaderCard?: SduiViewSpec
  pages: PluginSettingsSubPage[]
  dynamicLists?: PluginSettingsDynamicListSource[]
}

export interface PluginStoreHighlight {
  title: LocalizedText
  description: LocalizedText
}

export interface PluginStorePreview {
  title: LocalizedText
  lines: LocalizedText[]
}

export interface PluginStorePresentation {
  tagline?: LocalizedText
  overview?: LocalizedText
  accentColor?: string
  highlights?: PluginStoreHighlight[]
  preview?: PluginStorePreview
}

export interface PluginDependencies {
  required?: string[]
  recommended?: string[]
}

export interface PluginUiContributions {
  navItems?: Array<{
    id: string
    label: LocalizedText
    icon: string
    route: string
    officialRouteAlias?: string
    placement: 'primary' | 'secondary' | 'mobile-more'
    order: number
    sdui?: SduiViewSpec
    view?: PluginViewRef
  }>
  workspaceViewers?: WorkspaceViewerContribution[]
  inspectorTabs?: Array<{
    id: string
    title: LocalizedText
    icon: string
    order: number
    replacesCoreTab?: ReplacesCoreTab
    when?: {
      surfaces?: Array<'chat' | 'inbox'>
      hasProject?: boolean
      workspaceContains?: string[]
      botTemplates?: string[]
    }
    keepMounted?: boolean
    sdui?: SduiViewSpec
    view?: PluginViewRef
  }>
  draftSessionOptions?: SduiDraftSessionOption[]
  linkSchemes?: LinkSchemeContribution[]
  starterPrompts?: StarterPromptContribution[]
  settingsSections?: Array<{
    id: string
    group: 'connect' | 'control' | 'plugins' | 'app'
    title: LocalizedText
    icon: string
    mode: 'auto-schema' | 'custom-view'
    sdui?: SduiViewSpec
  }>
  /** Optional Level-2 drill-down settings workbench with dedicated sub-navigation. */
  settingsWorkbench?: PluginSettingsWorkbenchSpec
  quickSettings?: PluginQuickSettingContribution[]
  homeWidgets?: Array<{
    id: string
    title: LocalizedText
    defaultEnabled?: boolean
    platforms?: Array<'desktop' | 'phone'>
    defaultSize: 'compact' | 'wide' | 'tall'
    sdui?: SduiViewSpec
  }>
  mobileWidgets?: Array<{
    widgetId: string
    title: LocalizedText
    refreshIntervalMin: number
    summaryMethod: string
  }>
}

export interface PluginContributions {
  ui?: PluginUiContributions
  botTemplates?: BotTemplateContribution[]
  tools?: ToolContribution[]
  prompts?: PromptContribution[]
  contextProviders?: ContextProviderContribution[]
  scheduledJobs?: Array<{
    id: string
    cron?: string
    intervalMs?: number
    respectQuietHours?: boolean
    method: string
  }>
}

export interface PluginManifest {
  id: string
  slug: string
  version: string
  pluginApiVersion: PluginApiVersion
  displayName: LocalizedText
  description: LocalizedText
  author: { name: string; url?: string }
  license: string
  icon?: string
  distribution?: {
    builtin?: boolean
    recommended?: boolean
    category: 'productivity' | 'knowledge' | 'integration' | 'devtools' | 'research' | 'agent' | 'ui'
  }
  engines?: {
    anywhereai: string
    protocolFeatures?: string[]
    minWebVersion?: string
  }
  runtime: {
    core?: {
      kind: BackendRuntimeKind
      stateScope?: SidecarStateScope
      defaultPlacement?: SidecarPlacement
      transport?: 'stdio' | 'streamable-http'
      command?: string
      args?: string[]
      endpoint?: string
      idleSuspendSec?: number
      memoryLimitMb?: number
    }
    deviceNode?: {
      kind: BackendRuntimeKind
      command?: string
      args?: string[]
      platforms?: Array<'macos' | 'windows' | 'linux'>
    }
    web?: {
      tier: UiSurfaceTier
      assetsDir?: string
      sduiFile?: string
    }
  }
  permissions: PluginPermission[]
  capabilities?: {
    provides?: CapabilityDeclaration[]
    requires?: CapabilityRequirement[]
    optional?: CapabilityRequirement[]
    conflicts?: string[]
  }
  /** Consumer-facing presentation copy & preview metadata for the Plugin Store & Detail Page. */
  presentation?: PluginStorePresentation
  /** Explicit plugin-level required & recommended dependencies. */
  dependencies?: PluginDependencies
  /** Symmetric portable plugin data migration contract (`export` / `import` / `fullResyncMethod`). */
  migration?: PluginMigrationContract
  contributes: PluginContributions
  settingsSchema?: {
    type: 'object'
    properties: Record<string, SduiFormField>
  }
}

export interface VerifiedSessionBoundScope {
  readonly sessionId?: string | undefined
  readonly projectId?: string | null | undefined
  readonly deviceId?: string | null | undefined
  readonly worktreePath?: string | undefined
  readonly repoRoot?: string | undefined
  readonly branchName?: string | undefined
  readonly repo?: string | undefined
  readonly prNumber?: number | undefined
}

export interface VerifiedCallContext {
  readonly callerActor: `plugin:${string}` | `bot:${string}` | 'kernel'
  readonly humanDecisionId?: string
  readonly sessionId?: string
  readonly sessionPrivacy?: 'normal' | 'private' | 'sensitive'
  readonly taintLevel?: TaintLevel
  readonly boundScope?: VerifiedSessionBoundScope
}

export interface PluginStorageApi {
  kv: {
    get<T = unknown>(key: string): Promise<T | null>
    set(key: string, value: unknown, opts?: { sensitivity?: DataSensitivity }): Promise<void>
    delete(key: string): Promise<boolean>
    list(prefix?: string): Promise<Array<{ key: string; value: unknown; sensitivity: DataSensitivity }>>
  }
  collections: {
    get<T extends Record<string, unknown> = Record<string, unknown>>(collection: string, docId: string): Promise<T | null>
    put(collection: string, docId: string, doc: Record<string, unknown>, opts?: { sensitivity?: DataSensitivity }): Promise<void>
    delete(collection: string, docId: string): Promise<boolean>
    query<T extends Record<string, unknown> = Record<string, unknown>>(collection: string, filter?: Record<string, unknown>): Promise<Array<{ docId: string; doc: T }>>
  }
  blobs: {
    put(data: Buffer | Uint8Array, mimeType: string, opts?: { blobId?: string; sensitivity?: DataSensitivity }): Promise<{ blobId: string; sizeBytes: number; sha256: string }>
    get(blobId: string): Promise<{ data: Buffer; mimeType: string; sizeBytes: number } | null>
    delete(blobId: string): Promise<boolean>
  }
}

export interface PluginWidgetSummaryCard {
  id: string
  title: string
  subtitle?: string
  badge?: { text: string; tone: 'neutral' | 'info' | 'warn' | 'alert' }
  timestamp?: number
  sensitivity: DataSensitivity
  deepLink: string
}

export interface PluginWorkspaceHostApi {
  listAllocations(filter?: {
    deviceId?: string
    projectId?: string
    sessionId?: string
    status?: string
    limit?: number
  }): Promise<Array<Record<string, unknown>>>
  getSessionBinding(sessionId: string): Promise<{
    deviceId?: string | null
    projectId?: string | null
    cwd?: string | null
    allocation?: Record<string, unknown> | null
    binding?: Record<string, unknown> | null
  } | null>
  allocate(input: {
    deviceId: string
    projectId?: string | null
    repoRoot?: string
    branchName?: string
    baseRef?: string
    forkDirty?: boolean
    sessionId?: string
    meta?: Record<string, unknown>
  }): Promise<Record<string, unknown>>
  release(input: {
    allocationId: string
    deleteBranch?: boolean
    confirmDestructive?: boolean
    force?: boolean
  }): Promise<Record<string, unknown>>
  callDeviceVerb(
    deviceId: string,
    params: Record<string, unknown>,
    opts?: { projectId?: string | null },
  ): Promise<Record<string, unknown>>
}

export interface PluginAiHostApi {
  assist(input: {
    systemPrompt: string
    userPrompt: string
    maxTokens?: number
    sessionId?: string
  }): Promise<{ configured: boolean; text?: string; model?: string }>
}

export interface PluginNotificationHostApi {
  send(input: {
    title: string
    body?: string
    severity?: 'info' | 'warn' | 'alert'
    deepLink?: string
    category?: string
  }): Promise<{ ok: true; id?: number }>
}

export interface PluginRuntimeContext {
  readonly pluginId: string
  readonly slug: string
  readonly config: Record<string, unknown>
  readonly call: VerifiedCallContext
  readonly storage: PluginStorageApi
  readonly capabilities: {
    has(capabilityId: string): boolean
    invoke<TReq = unknown, TRes = unknown>(capabilityId: string, method: string, payload: TReq): Promise<TRes>
  }
  readonly snapshots: {
    push(providerId: string, scopeKey: string, contentText: string, opts?: { taintLevel?: TaintLevel }): Promise<void>
  }
  readonly workspaces?: PluginWorkspaceHostApi
  readonly ai?: PluginAiHostApi
  readonly notifications?: PluginNotificationHostApi
}

export type PluginToolHandler = (
  args: Record<string, unknown>,
  ctx: PluginRuntimeContext,
) =>
  | Promise<Record<string, unknown> | { ok?: boolean; contentParts?: PluginContentPart[]; [k: string]: unknown }>
  | Record<string, unknown>
  | { ok?: boolean; contentParts?: PluginContentPart[]; [k: string]: unknown }

export type PluginRouteHandler = (
  req: { method: string; path: string; query: Record<string, unknown>; body: Record<string, unknown> },
  ctx: PluginRuntimeContext,
) => Promise<unknown> | unknown

export type PluginCapabilityHandler = (
  payload: unknown,
  ctx: PluginRuntimeContext,
) => Promise<unknown> | unknown

export type PluginScheduledJobHandler = (
  info: { jobId: string; method: string },
  ctx: PluginRuntimeContext,
) => Promise<unknown> | unknown

export type PluginPromptBuilderHandler = (
  params: { promptId: string; method: string; lang: 'zh' | 'en'; sessionId?: string; botTemplateId?: string | null },
  ctx: PluginRuntimeContext,
) => Promise<string | { text: string }> | string | { text: string }

export type PluginContextPullHandler = (
  params: { providerId: string; method: string; sessionId?: string; projectId?: string | null },
  ctx: PluginRuntimeContext,
) => Promise<string | { contentText: string; taintLevel?: TaintLevel } | null> | string | { contentText: string; taintLevel?: TaintLevel } | null

export type PluginMobileWidgetHandler = (
  params: { widgetId: string; summaryMethod: string; limit: number; includePrivate: boolean },
  ctx: PluginRuntimeContext,
) => Promise<PluginWidgetSummaryCard[] | { cards: PluginWidgetSummaryCard[] }> | PluginWidgetSummaryCard[] | { cards: PluginWidgetSummaryCard[] }

export interface PluginSessionHooks {
  beforeOpen?: (
    params: {
      sessionId: string
      deviceId?: string
      projectId?: string | null
      cwd?: string
      options: Record<string, unknown>
    },
    ctx: PluginRuntimeContext,
  ) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void
}

export type PluginMigrationExportHandler = (
  opts: { includeSensitive: boolean },
  ctx: PluginRuntimeContext,
) => Promise<{ payload: Record<string, unknown>; counts?: Record<string, number> }> | { payload: Record<string, unknown>; counts?: Record<string, number> }

export type PluginMigrationImportHandler = (
  input: {
    schemaVersion: number
    mode: PluginMigrationImportMode
    allowSensitive: boolean
    dryRun: boolean
    payload: Record<string, unknown>
  },
  ctx: PluginRuntimeContext,
) => Promise<{ imported: Record<string, number>; skipped?: Record<string, number> }> | { imported: Record<string, number>; skipped?: Record<string, number> }

export type PluginMigrationResyncHandler = (
  opts: { reason?: string },
  ctx: PluginRuntimeContext,
) => Promise<{ ok: true; resynced?: Record<string, number> }> | { ok: true; resynced?: Record<string, number> }

export interface PluginMigrationHandlers {
  export: PluginMigrationExportHandler
  import: PluginMigrationImportHandler
  fullResync?: PluginMigrationResyncHandler
}

export interface PluginDefinition {
  manifest: PluginManifest
  trustTier?: Exclude<PluginTrustTier, 'official'> | 'official'
  tools?: Record<string, PluginToolHandler>
  routes?: Record<string, PluginRouteHandler>
  capabilities?: Record<string, Record<string, PluginCapabilityHandler>>
  jobs?: Record<string, PluginScheduledJobHandler>
  promptBuilders?: Record<string, PluginPromptBuilderHandler>
  contextProviders?: Record<string, PluginContextPullHandler>
  mobileWidgets?: Record<string, PluginMobileWidgetHandler>
  sessionHooks?: PluginSessionHooks
  migration?: PluginMigrationHandlers
  onEnable?: (ctx: PluginRuntimeContext) => Promise<void> | void
  onDisable?: (ctx: PluginRuntimeContext) => Promise<void> | void
  onConfigUpdated?: (config: Record<string, unknown>, patch: Record<string, unknown>, ctx: PluginRuntimeContext) => Promise<void> | void
}

export interface DefinedPlugin {
  readonly manifest: PluginManifest
  readonly trustTier: PluginTrustTier
  readonly tools: Readonly<Record<string, PluginToolHandler>>
  readonly routes: Readonly<Record<string, PluginRouteHandler>>
  readonly capabilities: Readonly<Record<string, Readonly<Record<string, PluginCapabilityHandler>>>>
  readonly jobs: Readonly<Record<string, PluginScheduledJobHandler>>
  readonly promptBuilders: Readonly<Record<string, PluginPromptBuilderHandler>>
  readonly contextProviders: Readonly<Record<string, PluginContextPullHandler>>
  readonly mobileWidgets: Readonly<Record<string, PluginMobileWidgetHandler>>
  readonly sessionHooks?: Readonly<PluginSessionHooks>
  readonly migration?: Readonly<PluginMigrationHandlers>
  readonly onEnable?: (ctx: PluginRuntimeContext) => Promise<void> | void
  readonly onDisable?: (ctx: PluginRuntimeContext) => Promise<void> | void
  readonly onConfigUpdated?: (config: Record<string, unknown>, patch: Record<string, unknown>, ctx: PluginRuntimeContext) => Promise<void> | void
  toManifestJson(indent?: number): string
}
