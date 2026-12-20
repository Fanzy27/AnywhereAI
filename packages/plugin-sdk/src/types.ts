/**
 * Strongly typed contracts for `@anywhereai/plugin-sdk` (`0.2.0` Phase 3, `pluginApiVersion: '0.3-rc'`).
 */
import type {
  LinkSchemeContribution,
  PluginContentPart,
  PluginLocator,
  PluginRevealRequest,
  PluginSelectionRef,
  PluginViewRef,
  ReplacesCoreTab,
  SduiAction,
  SduiDraftSessionOption,
  SduiFormField,
  SduiNode,
  SduiViewSpec,
  WorkspaceViewerContribution,
} from '@anywhereai/protocol'

export type {
  LinkSchemeContribution,
  PluginContentPart,
  PluginLocator,
  PluginRevealRequest,
  PluginSelectionRef,
  PluginViewRef,
  ReplacesCoreTab,
  SduiAction,
  SduiDraftSessionOption,
  SduiFormField,
  SduiNode,
  SduiViewSpec,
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
  settingsSections?: Array<{
    id: string
    group: 'connect' | 'control' | 'plugins' | 'app'
    title: LocalizedText
    icon: string
    mode: 'auto-schema' | 'custom-view'
    sdui?: SduiViewSpec
  }>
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
  pluginApiVersion: '0.1-alpha' | '0.2-beta' | '0.3-rc' | '1.0'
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
  contributes: PluginContributions
  settingsSchema?: {
    type: 'object'
    properties: Record<string, SduiFormField>
  }
}

export interface VerifiedCallContext {
  readonly callerActor: `plugin:${string}` | `bot:${string}` | 'kernel'
  readonly humanDecisionId?: string
  readonly sessionId?: string
  readonly sessionPrivacy?: 'normal' | 'private' | 'sensitive'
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

export interface PluginDefinition {
  manifest: PluginManifest
  trustTier?: Exclude<PluginTrustTier, 'official'> | 'official'
  tools?: Record<string, PluginToolHandler>
  routes?: Record<string, PluginRouteHandler>
  capabilities?: Record<string, Record<string, PluginCapabilityHandler>>
  onEnable?: (ctx: PluginRuntimeContext) => Promise<void> | void
  onDisable?: (ctx: PluginRuntimeContext) => Promise<void> | void
}

export interface DefinedPlugin {
  readonly manifest: PluginManifest
  readonly trustTier: PluginTrustTier
  readonly tools: Readonly<Record<string, PluginToolHandler>>
  readonly routes: Readonly<Record<string, PluginRouteHandler>>
  readonly capabilities: Readonly<Record<string, Readonly<Record<string, PluginCapabilityHandler>>>>
  readonly onEnable?: (ctx: PluginRuntimeContext) => Promise<void> | void
  readonly onDisable?: (ctx: PluginRuntimeContext) => Promise<void> | void
  toManifestJson(indent?: number): string
}
