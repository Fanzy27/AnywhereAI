/**
 * Core Microkernel Plugin Types, Manifest Schemas & Security Floor Derivations (0.2.0).
 *
 * Canonical manifest types, permission schemas, wire-name checks, and security floor derivations
 * are sourced directly from `@anywhereai/protocol` (Single Source of Truth with `@anywhereai/plugin-sdk`).
 * Strictly domain-agnostic: never imports any plugin business module.
 */
import {
  AA_GATEWAY_SERVER_NAME,
  AA_GATEWAY_WIRE_PREFIX,
  CURATED_PUBLIC_EVENT_TOPICS,
  CURATED_PUBLIC_EVENT_TOPIC_SET,
  DEFAULT_PLUGIN_TOOL_MAX_RESULT_BYTES,
  MAX_PLUGIN_SCHEMA_TOKENS,
  MAX_PLUGIN_TOOLS,
  MAX_PLUGIN_WIRE_TOOL_NAME_LEN,
  MAX_SESSION_PLUGIN_META_BYTES,
  PLUGIN_ID_RE,
  PLUGIN_NAMESPACED_EVENT_RE,
  PLUGIN_SLUG_RE,
  PLUGIN_TOOL_NAME_RE,
  RESERVED_SETTINGS_WORKBENCH_PAGE_IDS,
  SessionBeforeOpenResultSchema,
  deriveBotTemplateSecurityFloor,
  estimateTokens,
  hasExternalNetworkPermission,
  hasUntrustedContextProvider,
  isAllowedPluginEventTopic,
  resolveLocalizedText,
  validatePluginManifestCanonical,
  validatePluginToolWireName,
  validateSessionBeforeOpenResult,
  type BackendRuntimeKind,
  type BotNativeToolPolicy,
  type BotSecurityFloorContext,
  type CapabilityDeclaration,
  type CapabilityRequirement,
  type DataSensitivity,
  type InjectionTargetRecommendation,
  type LinkSchemeContribution,
  type LocalizedText,
  type PluginBotTemplateContribution,
  type PluginBotWakeInput,
  type PluginContentPart,
  type PluginContextProviderContribution,
  type PluginContributions,
  type PluginDataState,
  type PluginDependencies,
  type PluginEventEmitInput,
  type PluginInjectionScope,
  type PluginManifest,
  type PluginMigrationContract,
  type PluginMigrationImportMode,
  type PluginPermission,
  type PluginPromptContribution,
  type PluginPromptSlot,
  type PluginQuickSettingContribution,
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
  type ReplacesCoreTab,
  type SafeScopedSinkPolicy,
  type SessionBeforeOpenResult,
  type StarterPromptContribution,
  type TaintLevel,
  type VerifiedCapabilityCallContext,
  type VerifiedSessionBoundScope,
  type WorkspaceViewerContribution,
} from '@anywhereai/protocol'
import type { SqlRunner, Tx } from '../../db/pool.ts'
import { isStrictSemverVersion, satisfiesHostEngine } from './semver.ts'

export {
  AA_GATEWAY_SERVER_NAME,
  AA_GATEWAY_WIRE_PREFIX,
  CURATED_PUBLIC_EVENT_TOPICS,
  CURATED_PUBLIC_EVENT_TOPIC_SET,
  DEFAULT_PLUGIN_TOOL_MAX_RESULT_BYTES,
  MAX_PLUGIN_SCHEMA_TOKENS,
  MAX_PLUGIN_TOOLS,
  MAX_PLUGIN_WIRE_TOOL_NAME_LEN,
  MAX_SESSION_PLUGIN_META_BYTES,
  PLUGIN_ID_RE,
  PLUGIN_NAMESPACED_EVENT_RE,
  PLUGIN_SLUG_RE,
  PLUGIN_TOOL_NAME_RE,
  RESERVED_SETTINGS_WORKBENCH_PAGE_IDS,
  SessionBeforeOpenResultSchema,
  deriveBotTemplateSecurityFloor,
  estimateTokens,
  hasExternalNetworkPermission,
  hasUntrustedContextProvider,
  isAllowedPluginEventTopic,
  resolveLocalizedText,
  validatePluginToolWireName,
  validateSessionBeforeOpenResult,
}

export type {
  BackendRuntimeKind,
  BotNativeToolPolicy,
  BotSecurityFloorContext,
  CapabilityDeclaration,
  CapabilityRequirement,
  DataSensitivity,
  InjectionTargetRecommendation,
  LinkSchemeContribution,
  LocalizedText,
  PluginBotTemplateContribution,
  PluginBotWakeInput,
  PluginContentPart,
  PluginContextProviderContribution,
  PluginContributions,
  PluginDataState,
  PluginDependencies,
  PluginEventEmitInput,
  PluginInjectionScope,
  PluginManifest,
  PluginMigrationContract,
  PluginMigrationImportMode,
  PluginPermission,
  PluginPromptContribution,
  PluginPromptSlot,
  PluginQuickSettingContribution,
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
  ReplacesCoreTab,
  SafeScopedSinkPolicy,
  SessionBeforeOpenResult,
  StarterPromptContribution,
  TaintLevel,
  VerifiedCapabilityCallContext,
  VerifiedSessionBoundScope,
  WorkspaceViewerContribution,
}

export interface InstalledPluginRecord {
  pluginId: string
  slug: string
  version: string
  trustTier: PluginTrustTier
  runtimeKind: BackendRuntimeKind
  enabled: boolean
  installed: boolean
  builtin: boolean
  installedAt: number
  updatedAt: number
  config: Record<string, unknown>
  dataState: PluginDataState
  manifest: PluginManifest
}

/** Fixed mobile/desktop widget summary card contract (design-final.md §3.2.A). */
export interface WidgetSummaryCard {
  id: string
  title: string
  subtitle?: string
  badge?: { text: string; tone: 'neutral' | 'info' | 'warn' | 'alert' }
  timestamp?: number
  sensitivity: DataSensitivity
  deepLink: string
}

export interface WidgetSummaryProvider {
  widgetId: string
  pluginId: string
  title: LocalizedText
  fetchCards: (opts: { limit: number; includePrivate: boolean }) => Promise<WidgetSummaryCard[]>
}

export type PluginToolHandler = (
  args: Record<string, unknown>,
  ctx: VerifiedCapabilityCallContext,
) => Promise<Record<string, unknown> | { ok: true; contentParts?: PluginContentPart[]; [k: string]: unknown }>

export type CapabilityMethodHandler = (
  payload: unknown,
  ctx: VerifiedCapabilityCallContext,
) => Promise<unknown>

export interface BuiltinPluginSessionBeforeOpenInput {
  sessionId: string
  deviceId: string
  projectId: string | null
  cwd?: string | undefined
  options: Record<string, unknown>
  callerActor: `plugin:${string}` | `bot:${string}` | 'kernel'
}

export type BuiltinPluginSessionBeforeOpenHandler = (
  input: BuiltinPluginSessionBeforeOpenInput,
) => Promise<SessionBeforeOpenResult | void> | SessionBeforeOpenResult | void

export type BuiltinPluginScheduledJobHandler = (
  info: { jobId: string; method: string },
) => Promise<unknown> | unknown

export interface BuiltinPluginMigrationHandlers {
  export: (opts: { includeSensitive: boolean }) => Promise<{ payload: Record<string, unknown>; counts?: Record<string, number> }>
  /** Optional pre-transaction hook (e.g. pause background calendar/source pollers before atomic `import`). */
  onBeforeImport?: (opts: { mode: PluginMigrationImportMode; dryRun: boolean }) => Promise<void> | void
  import: (input: {
    schemaVersion: number
    mode: PluginMigrationImportMode
    allowSensitive: boolean
    dryRun: boolean
    payload: Record<string, unknown>
    tx: Tx
  }) => Promise<{ imported: Record<string, number>; skipped?: Record<string, number>; postCommit?: () => Promise<void> | void }>
  /** Optional finally hook invoked after `import` completes or rolls back (e.g. resume paused background pollers). */
  onAfterImport?: (opts: { mode: PluginMigrationImportMode; dryRun: boolean; succeeded: boolean }) => Promise<void> | void
  fullResync?: (opts: { reason?: string }) => Promise<{ ok: true; resynced?: Record<string, number> }>
}

export interface BuiltinPluginRegistration {
  trustTier: PluginTrustTier
  manifest: PluginManifest
  /** Optional in-process tool handlers keyed by `tool.name` (or `executor.method`). */
  toolHandlers?: Record<string, PluginToolHandler>
  /** Optional capability method handlers keyed by `<capabilityId>.<method>` or nested map. */
  capabilityHandlers?: Record<string, Record<string, CapabilityMethodHandler>>
  /** Optional widget summary providers contributing to `GET /api/v1/widgets/summary`. */
  widgetProviders?: WidgetSummaryProvider[]
  /** Optional in-process `session.beforeOpen` hook obeying the exact same strict contract as sidecars. */
  onSessionBeforeOpen?: BuiltinPluginSessionBeforeOpenHandler
  /** Optional in-process scheduled job handlers keyed by `scheduledJobs[].method`. */
  scheduledJobHandlers?: Record<string, BuiltinPluginScheduledJobHandler>
  /** Symmetric portable migration handlers (`export`, `import`, optional `fullResync`). */
  migrationHandlers?: BuiltinPluginMigrationHandlers
  onEnable?: (q?: SqlRunner) => Promise<void> | void
  onDisable?: (q?: SqlRunner) => Promise<void> | void
  /** Pre-transaction disable hook (safe for stopping background pollers before transactional `purge(tx)`). */
  onBeforeDisable?: () => Promise<void> | void
  /** Post-commit lifecycle hooks (safe for starting/stopping background pollers or sidecars outside PG tx). */
  onAfterEnable?: () => Promise<void> | void
  onAfterDisable?: () => Promise<void> | void
  /** Optional hook invoked after `PluginManager.updateConfig()` persists a config change. */
  onConfigUpdated?: (config: Record<string, unknown>, patch: Record<string, unknown>) => Promise<void> | void
  onUninstall?: (opts: { mode: 'keep_data' | 'purge'; tx: Tx }) => Promise<void> | void
  purge?: (tx: Tx) => Promise<void> | void
  /** Post-commit purge hook for removing external on-disk blobs only after the DB purge tx commits. */
  onAfterPurge?: () => Promise<void> | void
}

/** Validate a full PluginManifest on register/install, delegating to `@anywhereai/protocol`'s canonical validator. */
export function validatePluginManifest(
  manifest: PluginManifest,
  trustTier: PluginTrustTier,
  opts: { hostVersion?: string } = {},
): void {
  validatePluginManifestCanonical(manifest, trustTier, {
    ...(opts.hostVersion ? { hostVersion: opts.hostVersion } : {}),
    satisfiesHostEngine,
    isStrictSemverVersion,
  })
}
