/**
 * Strongly typed frozen contracts for `@anywhereai/plugin-sdk` v1.0.0 (`pluginApiVersion: '1.0'`).
 *
 * All shared manifest, permission, Bot template, SDUI, migration, and Host-RPC schemas are
 * re-exported directly from `@anywhereai/protocol` (Single Source of Truth) so author-time
 * SDK validation and Core install-time validation can never drift.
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
  type BackendRuntimeKind,
  type BotNativeToolPolicy,
  type BotTemplateContribution,
  type CapabilityDeclaration,
  type CapabilityRequirement,
  type ContextProviderContribution,
  type DataSensitivity,
  type DeviceVerbScope,
  type InjectionTargetRecommendation,
  type LinkSchemeContribution,
  type LocalizedText,
  type MigrationChecksumEnvelope,
  type NormalizedPluginMigrationContract,
  type PluginApiVersion,
  type PluginBotTemplateContribution,
  type PluginBotWakeInput,
  type PluginContentPart,
  type PluginContextProviderContribution,
  type PluginContributions,
  type PluginDataState,
  type PluginDependencies,
  type PluginEventEmitInput,
  type PluginInjectionScope,
  type PluginLocator,
  type PluginManifest,
  type PluginMigrationBundle,
  type PluginMigrationContract,
  type PluginMigrationImportMode,
  type PluginPermission,
  type PluginPromptContribution,
  type PluginPromptSlot,
  type PluginQuickSettingContribution,
  type PluginRevealRequest,
  type PluginSelectionRef,
  type PluginSettingsDynamicListSource,
  type PluginSettingsSubPage,
  type PluginSettingsWorkbenchSpec,
  type PluginStoreHighlight,
  type PluginStorePresentation,
  type PluginStorePreview,
  type PluginToolContribution,
  type PluginTrustTier,
  type PluginUiContributions,
  type PluginUiInspectorTabContribution,
  type PluginUiSettingsSectionContribution,
  type PluginViewRef,
  type PromptContribution,
  type ReplacesCoreTab,
  type SafeScopedSinkPolicy,
  type SduiAction,
  type SduiDraftSessionOption,
  type SduiFormField,
  type SduiNode,
  type SduiViewSpec,
  type SessionBeforeOpenResult,
  type SidecarPlacement,
  type SidecarStateScope,
  type StarterPromptContribution,
  type TaintLevel,
  type ToolContribution,
  type UiSurfaceTier,
  type VerifiedCallContext,
  type VerifiedCapabilityCallContext,
  type VerifiedSessionBoundScope,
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
  BackendRuntimeKind,
  BotNativeToolPolicy,
  BotTemplateContribution,
  CapabilityDeclaration,
  CapabilityRequirement,
  ContextProviderContribution,
  DataSensitivity,
  DeviceVerbScope,
  InjectionTargetRecommendation,
  LinkSchemeContribution,
  LocalizedText,
  MigrationChecksumEnvelope,
  NormalizedPluginMigrationContract,
  PluginApiVersion,
  PluginBotTemplateContribution,
  PluginBotWakeInput,
  PluginContentPart,
  PluginContextProviderContribution,
  PluginContributions,
  PluginDataState,
  PluginDependencies,
  PluginEventEmitInput,
  PluginInjectionScope,
  PluginLocator,
  PluginManifest,
  PluginMigrationBundle,
  PluginMigrationContract,
  PluginMigrationImportMode,
  PluginPermission,
  PluginPromptContribution,
  PluginPromptSlot,
  PluginQuickSettingContribution,
  PluginRevealRequest,
  PluginSelectionRef,
  PluginSettingsDynamicListSource,
  PluginSettingsSubPage,
  PluginSettingsWorkbenchSpec,
  PluginStoreHighlight,
  PluginStorePresentation,
  PluginStorePreview,
  PluginToolContribution,
  PluginTrustTier,
  PluginUiContributions,
  PluginUiInspectorTabContribution,
  PluginUiSettingsSectionContribution,
  PluginViewRef,
  PromptContribution,
  ReplacesCoreTab,
  SafeScopedSinkPolicy,
  SduiAction,
  SduiDraftSessionOption,
  SduiFormField,
  SduiNode,
  SduiViewSpec,
  SessionBeforeOpenResult,
  SidecarPlacement,
  SidecarStateScope,
  StarterPromptContribution,
  TaintLevel,
  ToolContribution,
  UiSurfaceTier,
  VerifiedCallContext,
  VerifiedCapabilityCallContext,
  VerifiedSessionBoundScope,
  WorkspaceViewerContribution,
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
    force?: boolean
    humanDecisionId?: string
  }): Promise<Record<string, unknown>>
  callDeviceVerb(
    deviceId: string,
    params: Record<string, unknown>,
    opts?: { projectId?: string | null; allocationId?: string; humanDecisionId?: string; sessionId?: string },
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

export interface PluginEventsHostApi {
  /** Emit a plugin-namespaced durable event (`plugin:<pluginId>:<eventName>`) into the Kernel Outbox. */
  emit(input: PluginEventEmitInput): Promise<{ ok: true; eventId: number; eventType: string }>
}

export interface PluginBotsHostApi {
  /** Enqueue a rate-limited, taint-stamped wake for a Bot instantiated from one of this plugin's templates. */
  wake(input: PluginBotWakeInput): Promise<{ ok: boolean; wakeId?: number; skippedReason?: string }>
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
  readonly events?: PluginEventsHostApi
  readonly bots?: PluginBotsHostApi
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
  ) => Promise<SessionBeforeOpenResult | void> | SessionBeforeOpenResult | void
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

export type PluginEventHandler = (
  event: {
    eventType: string
    payload: Record<string, unknown>
    createdAt?: number
  },
  ctx: PluginRuntimeContext,
) => Promise<void> | void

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
  onEvent?: PluginEventHandler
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
  readonly onEvent?: PluginEventHandler
  readonly onEnable?: (ctx: PluginRuntimeContext) => Promise<void> | void
  readonly onDisable?: (ctx: PluginRuntimeContext) => Promise<void> | void
  readonly onConfigUpdated?: (config: Record<string, unknown>, patch: Record<string, unknown>, ctx: PluginRuntimeContext) => Promise<void> | void
  toManifestJson(indent?: number): string
}
