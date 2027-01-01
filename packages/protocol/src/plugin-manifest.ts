/**
 * Canonical Single Source of Truth for AnywhereAI Plugin Manifests, Permissions, Security Floors &
 * Host-RPC Schemas (`@anywhereai/protocol`).
 *
 * Re-exported by both `@anywhereai/plugin-sdk` and `@anywhereai/core` so author-time validation and
 * install-time kernel validation can NEVER drift.
 */
import { z } from 'zod'
import { ProtocolError } from './errors.ts'
import type { BotNativeToolPolicy } from './bot-policy.ts'
import type { DeviceVerbScope } from './device-verbs.ts'
import {
  ReplacesCoreTabSchema,
  validateLinkSchemeContribution,
  validatePluginViewRef,
  validateWorkspaceViewerContribution,
  type LinkSchemeContribution,
  type PluginContentPart,
  type PluginViewRef,
  type ReplacesCoreTab,
  type WorkspaceViewerContribution,
} from './plugin-phase3.ts'
import {
  MAX_STARTER_PROMPTS_PER_PLUGIN,
  SUPPORTED_PLUGIN_API_VERSIONS,
  hasForbiddenKeysDeep,
  isValidSemverRangeSyntax,
  validatePluginCapabilities,
  validatePluginMigrationContract,
  validatePluginNavItems,
  validatePluginPermissions,
  validateStarterPromptContribution,
  type PluginApiVersion,
  type PluginMigrationContract,
  type StarterPromptContribution,
} from './plugin-phase4.ts'
import {
  isSafeSduiApiPath,
  validateDraftSessionOption,
  validateSduiViewSpec,
  type SduiDraftSessionOption,
  type SduiFormField,
  type SduiViewSpec,
} from './sdui.ts'

export type PluginTrustTier = 'official' | 'verified' | 'community_local'
export type BackendRuntimeKind = 'builtin-inproc' | 'out-of-proc-sidecar' | 'none'
export type SidecarStateScope = 'hub_singleton' | 'device_workspace'
export type SidecarPlacement = 'server-unit' | 'device-pinned' | 'device-workspace' | 'remote-http'
export type UiSurfaceTier = 'builtin-chunk' | 'sdui' | 'sandboxed-webview'
export type PluginDataState = 'active' | 'kept' | 'purged'
export type DataSensitivity = 'public' | 'private' | 'sealed'
export type TaintLevel = 'trusted_metadata' | 'user_local' | 'external_untrusted'
export type PluginPromptSlot = 'work_tracking_rule' | 'delivery_rule' | 'memory_rule'
export type PluginInjectionScope = 'plugin_bots' | 'workspace_sessions' | 'steward_bots' | 'all_user_sessions'
export type LocalizedText = string | { zh: string; en: string }

/** Prefix added by Claude Code / CLI clients on the `aa` third-party MCP gateway. */
export const AA_GATEWAY_SERVER_NAME = 'aa'
export const AA_GATEWAY_WIRE_PREFIX = `mcp__${AA_GATEWAY_SERVER_NAME}__`
/** Hard LLM API function-name length limit verified in Spike S1 (`docs/plugins/cli-spikes-0.2.0.md`). */
export const MAX_PLUGIN_WIRE_TOOL_NAME_LEN = 64
export const MAX_WIRE_TOOL_NAME_LEN = MAX_PLUGIN_WIRE_TOOL_NAME_LEN
/** Per-session third-party direct tool budget (design-final.md §3.4.A). */
export const MAX_PLUGIN_TOOLS = 12
export const MAX_PLUGIN_SCHEMA_TOKENS = 3_500
/** Default per-tool text result byte cap. */
export const DEFAULT_PLUGIN_TOOL_MAX_RESULT_BYTES = 8_192

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{2,80}$/
export const PLUGIN_SLUG_RE = /^[a-z0-9]{2,16}$/
export const PLUGIN_TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,50}$/
export const PLUGIN_VERSION_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
export const ALLOWED_PLUGIN_API_VERSIONS: ReadonlySet<string> = new Set(SUPPORTED_PLUGIN_API_VERSIONS)
export const RESERVED_SETTINGS_WORKBENCH_PAGE_IDS: ReadonlySet<string> = new Set(['manage', 'more-preferences'])

/**
 * Curated metadata-only kernel event topics that plugins & bot template event triggers may subscribe to.
 * ZERO prompt text, reply text, tool args/outputs, file contents, or credentials are ever included on these topics.
 */
export const CURATED_PUBLIC_EVENT_TOPICS = [
  'session.opened',
  'session.turnEnded',
  'session.archived',
  'docs.committed',
  'project.created',
  'project.updated',
  'workspace.released',
  'dispatch.created',
] as const
export type CuratedPublicEventTopic = (typeof CURATED_PUBLIC_EVENT_TOPICS)[number]
export const CURATED_PUBLIC_EVENT_TOPIC_SET: ReadonlySet<string> = new Set(CURATED_PUBLIC_EVENT_TOPICS)
export const PLUGIN_NAMESPACED_EVENT_RE = /^plugin:[a-z0-9][a-z0-9._-]{2,80}:[a-z][a-z0-9._-]{0,63}$/
export const OWN_SLUG_EVENT_SUFFIX_RE = /^[a-z][a-z0-9._-]{0,63}$/

export function isAllowedPluginEventTopic(topic: string, ownSlug?: string): boolean {
  if (CURATED_PUBLIC_EVENT_TOPIC_SET.has(topic) || PLUGIN_NAMESPACED_EVENT_RE.test(topic)) {
    return true
  }
  if (ownSlug && PLUGIN_SLUG_RE.test(ownSlug) && topic.startsWith(`${ownSlug}:`)) {
    const suffix = topic.slice(ownSlug.length + 1)
    return OWN_SLUG_EVENT_SUFFIX_RE.test(suffix)
  }
  return false
}

export type PluginPermission =
  | 'storage:kv'
  | 'storage:sqlite'
  | 'storage:blobs'
  | { kind: 'network:outbound'; domains: string[] }
  | { kind: 'oauth:connector'; providers: string[] }
  | 'session:read'
  | 'session:lifecycle'
  | 'workspace:allocate'
  | { kind: 'device:verbs'; verbs: DeviceVerbScope[] | string[] }
  | 'browser:capture_active_session'
  | 'ai:inject:bots'
  | 'ai:inject:user-sessions'
  | 'ai:assist'
  | 'bot:register'
  | 'bots:wake'
  | 'events:emit'
  | { kind: 'events:subscribe'; topics: string[] }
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

export interface PluginToolContribution {
  name: string
  /** Official Tier 0 plugins retain original tool names on the existing `anywhere` MCP endpoint. */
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
export type ToolContribution = PluginToolContribution

export interface PluginPromptContribution {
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
export type PromptContribution = PluginPromptContribution

export interface PluginContextProviderContribution {
  id: string
  mode: 'push_snapshot' | 'pull_on_turn'
  cacheStrategy: 'hash_delta' | 'always'
  minTaint?: TaintLevel
  tokenBudget: { minTokens: number; maxTokens: number; truncationMode: 'tail_lines' | 'drop' }
  recommendedTargets: InjectionTargetRecommendation
  pullMethod?: string
}
export type ContextProviderContribution = PluginContextProviderContribution

export interface PluginBotTemplateContribution {
  key: string
  defaultName: LocalizedText
  defaultRole: LocalizedText
  defaultColor?: string
  cardinality: 'singleton' | 'per_project' | 'multi'
  autoProvision?: boolean
  nativeToolPolicy: Exclude<BotNativeToolPolicy, 'full'>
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
export type BotTemplateContribution = PluginBotTemplateContribution

export interface PluginUiSettingsSectionContribution {
  id: string
  group: 'connect' | 'control' | 'plugins' | 'app'
  title: LocalizedText
  icon: string
  mode: 'auto-schema' | 'custom-view'
  sdui?: SduiViewSpec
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

export interface PluginSettingsDynamicListSource {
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

export interface PluginUiInspectorTabContribution {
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
  inspectorTabs?: PluginUiInspectorTabContribution[]
  draftSessionOptions?: SduiDraftSessionOption[]
  linkSchemes?: LinkSchemeContribution[]
  starterPrompts?: StarterPromptContribution[]
  settingsSections?: PluginUiSettingsSectionContribution[]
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
  botTemplates?: PluginBotTemplateContribution[]
  tools?: PluginToolContribution[]
  prompts?: PluginPromptContribution[]
  contextProviders?: PluginContextProviderContribution[]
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
  presentation?: PluginStorePresentation
  dependencies?: PluginDependencies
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

export interface VerifiedCapabilityCallContext {
  readonly callerActor: `plugin:${string}` | `bot:${string}` | 'kernel'
  readonly humanDecisionId?: string
  readonly sessionId?: string
  readonly sessionPrivacy?: 'normal' | 'private' | 'sensitive'
  readonly taintLevel?: TaintLevel
  readonly boundScope?: VerifiedSessionBoundScope
}
export type VerifiedCallContext = VerifiedCapabilityCallContext

/**
 * Strictly bounded return contract for `session.beforeOpen` (both in-proc and sidecar plugins).
 * Plugins may NEVER directly mutate `cwd`, `permissionMode`, `privacy`, `botId`, `system`, or `mcpServers`.
 */
export const MAX_SESSION_PLUGIN_META_BYTES = 4_096

export const SessionBeforeOpenResultSchema = z.object({
  /** Allocation ID previously created by this plugin via `host.workspaces.allocate` (Core verifies ownership & device/project match). */
  workspaceAllocationId: z.string().min(1).max(128).optional(),
  /** Back-compat alias for `workspaceAllocationId`. */
  allocationId: z.string().min(1).max(128).optional(),
  /** Namespaced metadata stored exclusively under `sessions.plugin_meta[pluginId]` (<= 4 KiB, depth <= 3, zero prototype keys). */
  pluginMeta: z.record(z.string().min(1).max(64), z.unknown()).optional(),
  /** Monotonic upward-only taint elevation. */
  elevateTaint: z.literal('external_untrusted').optional(),
  /** Opted-in session veto (only honored when session explicitly opted into this plugin). */
  reject: z.object({
    code: z.enum(['E_VALIDATION', 'E_CONFLICT', 'E_FORBIDDEN']).optional(),
    reason: z.string().min(1).max(400),
  }).strict().optional(),
}).strict()
export type SessionBeforeOpenResult = z.infer<typeof SessionBeforeOpenResultSchema>

function utf8ByteLength(str: string): number {
  let bytes = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

export function validateSessionBeforeOpenResult(
  raw: unknown,
): { ok: true; value: SessionBeforeOpenResult } | { ok: false; issue: string } {
  if (raw === undefined || raw === null) return { ok: true, value: {} }
  const parsed = SessionBeforeOpenResultSchema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, issue: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ') }
  }
  const val = parsed.data
  if (val.pluginMeta !== undefined) {
    if (hasForbiddenKeysDeep(val.pluginMeta, 0, 2)) {
      return { ok: false, issue: 'pluginMeta exceeds depth 3 or contains forbidden prototype keys' }
    }
    let bytes = 0
    try {
      bytes = utf8ByteLength(JSON.stringify(val.pluginMeta))
    } catch {
      return { ok: false, issue: 'pluginMeta is not JSON-serializable' }
    }
    if (bytes > MAX_SESSION_PLUGIN_META_BYTES) {
      return { ok: false, issue: `pluginMeta exceeds ${MAX_SESSION_PLUGIN_META_BYTES} bytes (${bytes})` }
    }
  }
  return { ok: true, value: val }
}

/** Strict schema for `host.events.emit` reverse Host RPC. */
export const MAX_PLUGIN_EVENT_PAYLOAD_BYTES = 16_384
export const PluginEventEmitInputSchema = z.object({
  eventName: z.string().min(1).max(160),
  payload: z.record(z.string(), z.unknown()).optional(),
  dedupeKey: z.string().min(1).max(200).optional(),
  correlationId: z.string().min(1).max(128).optional(),
}).strict()
export type PluginEventEmitInput = z.infer<typeof PluginEventEmitInputSchema>

/** Strict schema for `host.bots.wake` reverse Host RPC. */
export const PluginBotWakeInputSchema = z.object({
  botId: z.string().min(1).max(120),
  dedupeKey: z.string().min(1).max(200),
  title: z.string().min(1).max(200).optional(),
  text: z.string().min(1).max(6_000),
  priority: z.number().int().min(10).max(90).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  correlationId: z.string().min(1).max(128).optional(),
  cascadeDepth: z.number().int().min(0).max(5).optional(),
}).strict()
export type PluginBotWakeInput = z.infer<typeof PluginBotWakeInputSchema>

export function resolveLocalizedText(text: LocalizedText, lang: 'zh' | 'en' = 'zh'): string {
  if (typeof text === 'string') return text
  return lang === 'en' ? text.en : text.zh
}

/**
 * Rough token estimator (fast, deterministic, zero-dependency) tuned for mixed CJK + ASCII prose/JSON.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let other = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++
    } else {
      other++
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.7 + other / 4))
}

/**
 * Validate a gateway tool wire name against Spike S1 hard 64-character limit:
 * `('mcp__aa__' + slug + '_' + toolName).length <= 64`.
 */
export function validatePluginToolWireName(slug: string, toolName: string): { gatewayToolName: string; wireName: string } {
  if (typeof slug !== 'string' || !PLUGIN_SLUG_RE.test(slug)) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin slug "${String(slug)}": must match ${PLUGIN_SLUG_RE.source}`, {
      slug: String(slug),
    })
  }
  if (typeof toolName !== 'string' || !PLUGIN_TOOL_NAME_RE.test(toolName)) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin tool name "${String(toolName)}": must match ${PLUGIN_TOOL_NAME_RE.source}`, {
      slug,
      toolName: String(toolName),
    })
  }
  const gatewayToolName = `${slug}_${toolName}`
  const wireName = `${AA_GATEWAY_WIRE_PREFIX}${gatewayToolName}`
  if (wireName.length > MAX_PLUGIN_WIRE_TOOL_NAME_LEN) {
    throw new ProtocolError(
      'E_VALIDATION',
      `plugin tool wire name "${wireName}" exceeds ${MAX_PLUGIN_WIRE_TOOL_NAME_LEN} chars (${wireName.length}); shorten slug or tool name`,
      {
        slug,
        toolName,
        gatewayToolName,
        wireName,
        length: wireName.length,
        maxLength: MAX_PLUGIN_WIRE_TOOL_NAME_LEN,
      },
    )
  }
  return { gatewayToolName, wireName }
}
export const validateToolWireName = validatePluginToolWireName

export function hasExternalNetworkPermission(permissions: readonly PluginPermission[]): boolean {
  return permissions.some(
    (p) => typeof p === 'object' && p !== null && (p.kind === 'network:outbound' || p.kind === 'oauth:connector'),
  )
}

export function hasUntrustedContextProvider(manifest: Pick<PluginManifest, 'contributes'>): boolean {
  return (manifest.contributes?.contextProviders ?? []).some((cp) => cp.minTaint === 'external_untrusted')
}

export interface BotSecurityFloorContext {
  /** True when the Bot instance is bound to a dedicated isolated project worktree. */
  hasProjectWorkspace?: boolean
  /** True when any bound context provider or input stream is marked `external_untrusted`. */
  hasUntrustedInput?: boolean
}

/**
 * Kernel-derived Bot template security floor (`design-final.md` §3.3):
 * NEVER trusts manifest self-declared safety text.
 */
export function deriveBotTemplateSecurityFloor(
  template: PluginBotTemplateContribution,
  permissions: readonly PluginPermission[],
  ctx: BotSecurityFloorContext = {},
): { nativeToolPolicy: BotNativeToolPolicy; allowExternalMcpRelay: boolean; enforcedByKernel: boolean; reason?: string } {
  const hasProjectWorkspace = ctx.hasProjectWorkspace ?? (template.cardinality === 'per_project')
  const unscopedHeadless = template.headless && !hasProjectWorkspace
  const externalAccess = hasExternalNetworkPermission(permissions) || ctx.hasUntrustedInput === true

  if (unscopedHeadless || externalAccess) {
    const cappedPolicy: BotNativeToolPolicy = template.nativeToolPolicy === 'deny_all' ? 'deny_all' : 'readonly_sandbox'
    const reason = externalAccess
      ? 'kernel_floor:external_untrusted_source'
      : 'kernel_floor:unscoped_headless_bot'
    return {
      nativeToolPolicy: cappedPolicy,
      allowExternalMcpRelay: false,
      enforcedByKernel: cappedPolicy !== template.nativeToolPolicy || template.allowExternalMcpRelay !== false,
      reason,
    }
  }
  const safePolicy: BotNativeToolPolicy =
    template.nativeToolPolicy === 'deny_all' || template.nativeToolPolicy === 'readonly_sandbox'
      ? template.nativeToolPolicy
      : (hasProjectWorkspace ? 'project_scoped' : 'readonly_sandbox')
  return {
    nativeToolPolicy: safePolicy,
    allowExternalMcpRelay: false,
    enforcedByKernel: safePolicy !== template.nativeToolPolicy || template.allowExternalMcpRelay !== false,
    ...(safePolicy !== template.nativeToolPolicy ? { reason: 'kernel_floor:no_isolated_project_worktree' } : {}),
  }
}

export interface ValidatePluginManifestOptions {
  hostVersion?: string
  satisfiesHostEngine?: (hostVersion: string, range: string) => boolean
  isStrictSemverVersion?: (version: string) => boolean
}

/**
 * Single authoritative manifest validator shared by both `@anywhereai/plugin-sdk` and `@anywhereai/core`.
 */
export function validatePluginManifestCanonical(
  manifest: PluginManifest,
  trustTier: PluginTrustTier,
  opts: ValidatePluginManifestOptions = {},
): { ok: true; wireToolNames: string[] } {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new ProtocolError('E_VALIDATION', 'plugin manifest must be an object')
  }
  if (typeof manifest.id !== 'string' || !PLUGIN_ID_RE.test(manifest.id) || manifest.id.includes('..')) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin id "${String((manifest as { id?: unknown }).id)}"`, {
      pluginId: String((manifest as { id?: unknown }).id ?? ''),
    })
  }
  if (trustTier !== 'official' && manifest.id.startsWith('anywhere.')) {
    throw new ProtocolError('E_FORBIDDEN', `non-official plugin may not use reserved "anywhere.*" namespace ("${manifest.id}")`, {
      pluginId: manifest.id,
    })
  }
  if (typeof manifest.slug !== 'string' || !PLUGIN_SLUG_RE.test(manifest.slug)) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin slug "${String((manifest as { slug?: unknown }).slug)}"`, {
      slug: String((manifest as { slug?: unknown }).slug ?? ''),
    })
  }
  const versionOk = opts.isStrictSemverVersion
    ? opts.isStrictSemverVersion(manifest.version)
    : PLUGIN_VERSION_SEMVER_RE.test(String(manifest.version ?? ''))
  if (typeof manifest.version !== 'string' || !manifest.version.trim() || manifest.version.length > 64 || !versionOk) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin SemVer version "${String((manifest as { version?: unknown }).version ?? '')}"`, {
      pluginId: manifest.id,
    })
  }
  if (!manifest.runtime || typeof manifest.runtime !== 'object' || Array.isArray(manifest.runtime)) {
    throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" manifest is missing runtime object`, { pluginId: manifest.id })
  }
  const permRes = validatePluginPermissions(manifest.permissions, { isOfficial: trustTier === 'official' })
  if (!permRes.ok) {
    throw new ProtocolError('E_VALIDATION', `invalid permissions in plugin "${manifest.id}": ${permRes.issues.join('; ')}`, {
      pluginId: manifest.id,
      issues: permRes.issues,
    })
  }
  const capRes = validatePluginCapabilities(manifest.capabilities, { isOfficial: trustTier === 'official' })
  if (!capRes.ok) {
    throw new ProtocolError('E_VALIDATION', `invalid capabilities in plugin "${manifest.id}": ${capRes.issues.join('; ')}`, {
      pluginId: manifest.id,
      issues: capRes.issues,
    })
  }
  if (!manifest.contributes || typeof manifest.contributes !== 'object' || Array.isArray(manifest.contributes)) {
    throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" manifest is missing contributes object`, { pluginId: manifest.id })
  }
  if (manifest.contributes.tools !== undefined && !Array.isArray(manifest.contributes.tools)) {
    throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" contributes.tools must be an array`, { pluginId: manifest.id })
  }
  if (manifest.contributes.prompts !== undefined && !Array.isArray(manifest.contributes.prompts)) {
    throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" contributes.prompts must be an array`, { pluginId: manifest.id })
  }
  if (manifest.contributes.botTemplates !== undefined && !Array.isArray(manifest.contributes.botTemplates)) {
    throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" contributes.botTemplates must be an array`, { pluginId: manifest.id })
  }
  if (manifest.engines?.anywhereai !== undefined && !isValidSemverRangeSyntax(manifest.engines.anywhereai)) {
    throw new ProtocolError('E_VALIDATION', `invalid engines.anywhereai SemVer range "${String(manifest.engines.anywhereai)}" in plugin "${manifest.id}"`, {
      pluginId: manifest.id,
      requiredEngine: String(manifest.engines.anywhereai),
    })
  }
  if (opts.hostVersion && manifest.engines?.anywhereai && opts.satisfiesHostEngine) {
    if (!opts.satisfiesHostEngine(opts.hostVersion, manifest.engines.anywhereai)) {
      throw new ProtocolError(
        'E_VALIDATION',
        `plugin "${manifest.id}" requires anywhereai "${manifest.engines.anywhereai}", incompatible with host "${opts.hostVersion}"`,
        { pluginId: manifest.id, requiredEngine: manifest.engines.anywhereai, hostVersion: opts.hostVersion },
      )
    }
  }
  if (!ALLOWED_PLUGIN_API_VERSIONS.has(String(manifest.pluginApiVersion ?? ''))) {
    throw new ProtocolError('E_VALIDATION', `unsupported pluginApiVersion "${String(manifest.pluginApiVersion ?? '')}" in plugin "${manifest.id}"`, {
      pluginId: manifest.id,
      pluginApiVersion: String(manifest.pluginApiVersion ?? ''),
    })
  }
  if (trustTier !== 'official' && manifest.distribution?.builtin === true) {
    throw new ProtocolError('E_FORBIDDEN', `non-official plugin "${manifest.id}" may not declare distribution.builtin=true`, {
      pluginId: manifest.id,
    })
  }
  const isValidLocalizedText = (val: unknown, maxLen = 1000): boolean => {
    if (typeof val === 'string') return val.trim().length > 0 && val.length <= maxLen
    if (!val || typeof val !== 'object' || Array.isArray(val)) return false
    const rec = val as Record<string, unknown>
    const zh = rec['zh']
    const en = rec['en']
    if (typeof zh !== 'string' || typeof en !== 'string') return false
    return zh.trim().length > 0 && en.trim().length > 0 && zh.length <= maxLen && en.length <= maxLen
  }
  if (manifest.dependencies !== undefined) {
    const deps = manifest.dependencies
    if (!deps || typeof deps !== 'object' || Array.isArray(deps)) {
      throw new ProtocolError('E_VALIDATION', `invalid dependencies in plugin "${manifest.id}"`, { pluginId: manifest.id })
    }
    for (const key of ['required', 'recommended'] as const) {
      const arr = deps[key]
      if (arr === undefined) continue
      if (!Array.isArray(arr) || arr.length > 16) {
        throw new ProtocolError('E_VALIDATION', `dependencies.${key} in plugin "${manifest.id}" must be an array of <= 16 plugin IDs`, {
          pluginId: manifest.id,
        })
      }
      const seenDeps = new Set<string>()
      for (const depId of arr) {
        if (typeof depId !== 'string' || !PLUGIN_ID_RE.test(depId) || depId === manifest.id || depId.includes('..')) {
          throw new ProtocolError('E_VALIDATION', `invalid dependency "${String(depId)}" in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
        if (seenDeps.has(depId)) {
          throw new ProtocolError('E_VALIDATION', `duplicate dependency "${depId}" in dependencies.${key} of plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
        seenDeps.add(depId)
      }
    }
  }
  if (manifest.presentation !== undefined) {
    const pres = manifest.presentation
    if (!pres || typeof pres !== 'object' || Array.isArray(pres)) {
      throw new ProtocolError('E_VALIDATION', `invalid presentation in plugin "${manifest.id}"`, { pluginId: manifest.id })
    }
    if (pres.tagline !== undefined && !isValidLocalizedText(pres.tagline, 300)) {
      throw new ProtocolError('E_VALIDATION', `invalid presentation.tagline in plugin "${manifest.id}"`, { pluginId: manifest.id })
    }
    if (pres.overview !== undefined && !isValidLocalizedText(pres.overview, 2000)) {
      throw new ProtocolError('E_VALIDATION', `invalid presentation.overview in plugin "${manifest.id}"`, { pluginId: manifest.id })
    }
    if (pres.accentColor !== undefined && (typeof pres.accentColor !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(pres.accentColor))) {
      throw new ProtocolError('E_VALIDATION', `invalid presentation.accentColor in plugin "${manifest.id}"`, {
        pluginId: manifest.id,
      })
    }
    if (pres.highlights !== undefined) {
      if (!Array.isArray(pres.highlights) || pres.highlights.length > 12) {
        throw new ProtocolError('E_VALIDATION', `presentation.highlights in plugin "${manifest.id}" must be an array of <= 12 items`, {
          pluginId: manifest.id,
        })
      }
      for (const hl of pres.highlights) {
        if (!hl || typeof hl !== 'object' || Array.isArray(hl) || !isValidLocalizedText(hl.title, 160) || !isValidLocalizedText(hl.description, 400)) {
          throw new ProtocolError('E_VALIDATION', `invalid presentation.highlights entry in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
      }
    }
    if (pres.preview !== undefined) {
      const pv = pres.preview
      if (!pv || typeof pv !== 'object' || Array.isArray(pv) || !isValidLocalizedText(pv.title, 200) || !Array.isArray(pv.lines) || pv.lines.length > 20) {
        throw new ProtocolError('E_VALIDATION', `invalid presentation.preview in plugin "${manifest.id}"`, {
          pluginId: manifest.id,
        })
      }
      for (const line of pv.lines) {
        if (!isValidLocalizedText(line, 400)) {
          throw new ProtocolError('E_VALIDATION', `invalid presentation.preview.lines entry in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
      }
    }
  }
  if (manifest.migration !== undefined) {
    const migRes = validatePluginMigrationContract(manifest.migration)
    if (!migRes.ok) {
      throw new ProtocolError('E_VALIDATION', `invalid migration contract in plugin "${manifest.id}": ${migRes.issues.join('; ')}`, {
        pluginId: manifest.id,
        issues: migRes.issues,
      })
    }
  }
  // Validate botTemplate triggers cleanly.
  const seenTplKeys = new Set<string>()
  for (const tpl of manifest.contributes.botTemplates ?? []) {
    if (!tpl || typeof tpl !== 'object' || typeof tpl.key !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(tpl.key)) {
      throw new ProtocolError('E_VALIDATION', `invalid botTemplate key "${String((tpl as { key?: unknown })?.key ?? '')}" in plugin "${manifest.id}"`, {
        pluginId: manifest.id,
      })
    }
    if (seenTplKeys.has(tpl.key)) {
      throw new ProtocolError('E_VALIDATION', `duplicate botTemplate key "${tpl.key}" in plugin "${manifest.id}"`, {
        pluginId: manifest.id,
      })
    }
    seenTplKeys.add(tpl.key)
    if (tpl.triggers !== undefined) {
      if (!Array.isArray(tpl.triggers) || tpl.triggers.length > 12) {
        throw new ProtocolError('E_VALIDATION', `botTemplate "${tpl.key}" triggers must be an array of <= 12 entries`, {
          pluginId: manifest.id,
        })
      }
      for (const tr of tpl.triggers) {
        if (!tr || typeof tr !== 'object') {
          throw new ProtocolError('E_VALIDATION', `invalid trigger in botTemplate "${tpl.key}"`, { pluginId: manifest.id })
        }
        if (tr.kind === 'event') {
          if (typeof tr.eventName !== 'string' || !tr.eventName.trim()) {
            throw new ProtocolError('E_VALIDATION', `botTemplate "${tpl.key}" event trigger missing eventName`, { pluginId: manifest.id })
          }
          if (trustTier !== 'official' && !isAllowedPluginEventTopic(tr.eventName, manifest.slug)) {
            throw new ProtocolError(
              'E_VALIDATION',
              `botTemplate "${tpl.key}" event trigger "${tr.eventName}" is not in the curated public event allowlist, "${manifest.slug}:<topic>", or "plugin:<id>:<topic>" namespace`,
              { pluginId: manifest.id, eventName: tr.eventName },
            )
          }
        } else if (tr.kind === 'schedule') {
          if (typeof tr.defaultCron !== 'string' || tr.defaultCron.trim().split(/\s+/).length !== 5) {
            throw new ProtocolError('E_VALIDATION', `botTemplate "${tpl.key}" schedule trigger defaultCron must be a 5-field cron expression`, {
              pluginId: manifest.id,
            })
          }
        } else if (tr.kind !== 'manual') {
          throw new ProtocolError('E_VALIDATION', `unknown trigger kind "${String((tr as { kind?: unknown }).kind)}" in botTemplate "${tpl.key}"`, {
            pluginId: manifest.id,
          })
        }
      }
    }
  }

  const seenTools = new Set<string>()
  const wireToolNames: string[] = []
  for (const tool of manifest.contributes.tools ?? []) {
    if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string') {
      throw new ProtocolError('E_VALIDATION', `invalid tool declaration in plugin "${manifest.id}"`, { pluginId: manifest.id })
    }
    if (seenTools.has(tool.name)) {
      throw new ProtocolError('E_VALIDATION', `duplicate tool name "${tool.name}" in plugin "${manifest.id}"`, {
        pluginId: manifest.id,
        toolName: tool.name,
      })
    }
    seenTools.add(tool.name)
    if (tool.officialAlias !== undefined && trustTier !== 'official') {
      throw new ProtocolError('E_FORBIDDEN', `only official plugins may declare officialAlias ("${tool.officialAlias}")`, {
        pluginId: manifest.id,
        toolName: tool.name,
      })
    }
    if (!tool.officialAlias || trustTier !== 'official') {
      const { wireName } = validatePluginToolWireName(manifest.slug, tool.name)
      wireToolNames.push(wireName)
    }
    if (trustTier !== 'official' && tool.recommendedTargets?.botTemplates?.includes('*')) {
      throw new ProtocolError('E_VALIDATION', `third-party plugin "${manifest.id}" may not specify wildcard "*" in botTemplates`, {
        pluginId: manifest.id,
        toolName: tool.name,
      })
    }
    if (tool.requiresHumanApproval !== undefined && typeof tool.requiresHumanApproval !== 'boolean') {
      throw new ProtocolError('E_VALIDATION', `tool "${tool.name}" requiresHumanApproval must be a boolean in plugin "${manifest.id}"`, {
        pluginId: manifest.id,
        toolName: tool.name,
      })
    }
    if (tool.requiresHumanApproval === true && tool.taintPolicy === 'safe_scoped_sink') {
      throw new ProtocolError(
        'E_VALIDATION',
        `tool "${tool.name}" in plugin "${manifest.id}" with requiresHumanApproval=true must use taintPolicy="strict_confirm" (cannot combine with "safe_scoped_sink")`,
        { pluginId: manifest.id, toolName: tool.name },
      )
    }
    if (tool.taintScope !== undefined) {
      const validBoundaries = new Set(['bound_worktree', 'bound_pr', 'session_scope', 'project_scope'])
      if (!tool.taintScope || typeof tool.taintScope !== 'object' || !validBoundaries.has(tool.taintScope.boundary)) {
        throw new ProtocolError('E_VALIDATION', `invalid taintScope boundary on tool "${tool.name}" in plugin "${manifest.id}"`, {
          pluginId: manifest.id,
          toolName: tool.name,
        })
      }
    }
  }
  for (const prompt of manifest.contributes.prompts ?? []) {
    if (!prompt || typeof prompt !== 'object') {
      throw new ProtocolError('E_VALIDATION', `invalid prompt declaration in plugin "${manifest.id}"`, { pluginId: manifest.id })
    }
    if (trustTier !== 'official' && prompt.recommendedTargets?.botTemplates?.includes('*')) {
      throw new ProtocolError('E_VALIDATION', `third-party plugin "${manifest.id}" may not specify wildcard "*" in prompt botTemplates`, {
        pluginId: manifest.id,
        promptId: prompt.id,
      })
    }
  }

  const ui = manifest.contributes.ui
  if (ui) {
    const navRes = validatePluginNavItems(ui.navItems, { isOfficial: trustTier === 'official', slug: manifest.slug })
    if (!navRes.ok) {
      throw new ProtocolError('E_VALIDATION', `invalid navItems in plugin "${manifest.id}": ${navRes.issues.join('; ')}`, {
        pluginId: manifest.id,
        issues: navRes.issues,
      })
    }
    const checkSdui = (label: string, spec: unknown): void => {
      if (spec === undefined) return
      const res = validateSduiViewSpec(spec)
      if (!res.ok) {
        throw new ProtocolError('E_VALIDATION', `invalid sdui/v1 spec in plugin "${manifest.id}" (${label}): ${res.issues.join('; ')}`, {
          pluginId: manifest.id,
          surface: label,
          issues: res.issues,
        })
      }
    }
    for (const item of ui.navItems ?? []) {
      checkSdui(`navItems:${item.id}`, item.sdui)
      if (item.view !== undefined) {
        const res = validatePluginViewRef(item.view)
        if (!res.ok) {
          throw new ProtocolError('E_VALIDATION', `invalid view in plugin "${manifest.id}" (navItems:${item.id}): ${res.issues.join('; ')}`, {
            pluginId: manifest.id,
            surface: `navItems:${item.id}`,
            issues: res.issues,
          })
        }
      }
    }
    for (const tab of ui.inspectorTabs ?? []) {
      checkSdui(`inspectorTabs:${tab.id}`, tab.sdui)
      if (tab.replacesCoreTab !== undefined && !ReplacesCoreTabSchema.safeParse(tab.replacesCoreTab).success) {
        throw new ProtocolError('E_VALIDATION', `invalid replacesCoreTab "${String(tab.replacesCoreTab)}" in plugin "${manifest.id}" (inspectorTabs:${tab.id})`, {
          pluginId: manifest.id,
          surface: `inspectorTabs:${tab.id}`,
        })
      }
      if (tab.view !== undefined) {
        const res = validatePluginViewRef(tab.view)
        if (!res.ok) {
          throw new ProtocolError('E_VALIDATION', `invalid view in plugin "${manifest.id}" (inspectorTabs:${tab.id}): ${res.issues.join('; ')}`, {
            pluginId: manifest.id,
            surface: `inspectorTabs:${tab.id}`,
            issues: res.issues,
          })
        }
      }
    }
    for (const viewer of ui.workspaceViewers ?? []) {
      const res = validateWorkspaceViewerContribution(viewer)
      if (!res.ok) {
        throw new ProtocolError('E_VALIDATION', `invalid workspaceViewers entry in plugin "${manifest.id}": ${res.issues.join('; ')}`, {
          pluginId: manifest.id,
          issues: res.issues,
        })
      }
    }
    for (const ls of ui.linkSchemes ?? []) {
      const res = validateLinkSchemeContribution(ls)
      if (!res.ok) {
        throw new ProtocolError('E_VALIDATION', `invalid linkSchemes entry in plugin "${manifest.id}": ${res.issues.join('; ')}`, {
          pluginId: manifest.id,
          issues: res.issues,
        })
      }
    }
    for (const sec of ui.settingsSections ?? []) checkSdui(`settingsSections:${sec.id}`, sec.sdui)
    if (ui.settingsWorkbench !== undefined) {
      const wb = ui.settingsWorkbench
      const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype'])
      const isSafeRelEndpoint = (ep: unknown): ep is string =>
        typeof ep === 'string'
        && ep.length > 0
        && ep.length <= 160
        && !/\s/.test(ep)
        && isSafeSduiApiPath(ep)
      if (!wb || typeof wb !== 'object' || Array.isArray(wb) || !Array.isArray(wb.pages) || wb.pages.length === 0 || wb.pages.length > 16) {
        throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" settingsWorkbench.pages must be an array of 1..16 entries`, {
          pluginId: manifest.id,
        })
      }
      if (wb.sidebarHeaderCard !== undefined) checkSdui('settingsWorkbench.sidebarHeaderCard', wb.sidebarHeaderCard)
      const seenPages = new Set<string>()
      for (const page of wb.pages) {
        if (
          !page
          || typeof page !== 'object'
          || Array.isArray(page)
          || typeof page.id !== 'string'
          || !/^[a-z0-9][a-z0-9._-]{0,48}$/i.test(page.id)
          || !isValidLocalizedText(page.title, 120)
          || (page.subtitle !== undefined && !isValidLocalizedText(page.subtitle, 240))
          || (page.groupLabel !== undefined && !isValidLocalizedText(page.groupLabel, 120))
          || (page.icon !== undefined && (typeof page.icon !== 'string' || !page.icon.trim() || page.icon.length > 48))
          || !['schema-subset', 'sdui', 'builtin-view'].includes(page.mode)
        ) {
          throw new ProtocolError('E_VALIDATION', `invalid settingsWorkbench page in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
        const lowerPageId = page.id.toLowerCase()
        if (RESERVED_SETTINGS_WORKBENCH_PAGE_IDS.has(lowerPageId) || lowerPageId.startsWith('dyn:') || lowerPageId.startsWith('dyn-new:')) {
          throw new ProtocolError('E_VALIDATION', `reserved settingsWorkbench page id "${page.id}" in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
        if (seenPages.has(lowerPageId)) {
          throw new ProtocolError('E_VALIDATION', `duplicate settingsWorkbench page id "${page.id}" in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
        seenPages.add(lowerPageId)
        if (page.mode === 'builtin-view' && trustTier !== 'official') {
          throw new ProtocolError('E_FORBIDDEN', `non-official plugin "${manifest.id}" may not use settingsWorkbench mode "builtin-view"`, {
            pluginId: manifest.id,
          })
        }
        if (page.mode === 'builtin-view' && (typeof page.builtinViewKey !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,64}$/i.test(page.builtinViewKey))) {
          throw new ProtocolError('E_VALIDATION', `invalid builtinViewKey on settingsWorkbench page "${page.id}" in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
        if (page.mode === 'sdui') {
          if (!page.sdui) {
            throw new ProtocolError('E_VALIDATION', `settingsWorkbench page "${page.id}" with mode "sdui" must provide sdui spec`, {
              pluginId: manifest.id,
            })
          }
          checkSdui(`settingsWorkbench.pages:${page.id}`, page.sdui)
        }
        if (page.schemaKeys !== undefined) {
          if (!Array.isArray(page.schemaKeys) || page.schemaKeys.length > 32) {
            throw new ProtocolError('E_VALIDATION', `invalid schemaKeys on settingsWorkbench page "${page.id}" in plugin "${manifest.id}"`, {
              pluginId: manifest.id,
            })
          }
          for (const k of page.schemaKeys) {
            if (typeof k !== 'string' || !/^[a-zA-Z0-9_.-]{1,64}$/.test(k) || forbiddenKeys.has(k)) {
              throw new ProtocolError('E_VALIDATION', `invalid schemaKey "${String(k)}" in settingsWorkbench page "${page.id}" in plugin "${manifest.id}"`, {
                pluginId: manifest.id,
              })
            }
          }
        }
      }
      if (wb.defaultPageId !== undefined && (typeof wb.defaultPageId !== 'string' || !seenPages.has(wb.defaultPageId.toLowerCase()))) {
        throw new ProtocolError('E_VALIDATION', `settingsWorkbench.defaultPageId "${String(wb.defaultPageId)}" must reference a declared page in plugin "${manifest.id}"`, {
          pluginId: manifest.id,
        })
      }
      if (wb.dynamicLists !== undefined) {
        if (!Array.isArray(wb.dynamicLists) || wb.dynamicLists.length > 4) {
          throw new ProtocolError('E_VALIDATION', `settingsWorkbench.dynamicLists in plugin "${manifest.id}" must have at most 4 entries`, {
            pluginId: manifest.id,
          })
        }
        const seenLists = new Set<string>()
        for (const dl of wb.dynamicLists) {
          if (
            !dl
            || typeof dl !== 'object'
            || Array.isArray(dl)
            || typeof dl.id !== 'string'
            || !/^[a-z0-9][a-z0-9._-]{0,48}$/i.test(dl.id)
            || !isValidLocalizedText(dl.sectionLabel, 120)
            || !isSafeRelEndpoint(dl.listEndpoint)
            || !isSafeRelEndpoint(dl.detailSduiEndpoint)
          ) {
            throw new ProtocolError('E_VALIDATION', `invalid settingsWorkbench dynamicList entry in plugin "${manifest.id}"`, {
              pluginId: manifest.id,
            })
          }
          if (seenLists.has(dl.id)) {
            throw new ProtocolError('E_VALIDATION', `duplicate settingsWorkbench dynamicList id "${dl.id}" in plugin "${manifest.id}"`, {
              pluginId: manifest.id,
            })
          }
          seenLists.add(dl.id)
          if (dl.createAction !== undefined) {
            if (
              !dl.createAction
              || typeof dl.createAction !== 'object'
              || !isValidLocalizedText(dl.createAction.label, 80)
              || !isSafeRelEndpoint(dl.createAction.sduiEndpoint)
            ) {
              throw new ProtocolError('E_VALIDATION', `invalid createAction on dynamicList "${dl.id}" in plugin "${manifest.id}"`, {
                pluginId: manifest.id,
              })
            }
          }
        }
      }
    }
    if (ui.quickSettings !== undefined) {
      if (!Array.isArray(ui.quickSettings) || ui.quickSettings.length > 4) {
        throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" quickSettings must be an array of at most 4 entries`, {
          pluginId: manifest.id,
        })
      }
      const seenQs = new Set<string>()
      const forbiddenConfigKeys = new Set(['__proto__', 'constructor', 'prototype'])
      for (const qs of ui.quickSettings) {
        if (
          !qs
          || typeof qs !== 'object'
          || Array.isArray(qs)
          || typeof qs.id !== 'string'
          || !/^[a-z0-9][a-z0-9._-]{0,48}$/i.test(qs.id)
          || !['tile', 'row', 'toggle'].includes(qs.kind)
          || !isValidLocalizedText(qs.title, 120)
          || (qs.subtitle !== undefined && !isValidLocalizedText(qs.subtitle, 200))
          || typeof qs.icon !== 'string'
          || !qs.icon.trim()
          || qs.icon.length > 48
        ) {
          throw new ProtocolError('E_VALIDATION', `invalid quickSettings entry in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
        if (seenQs.has(qs.id)) {
          throw new ProtocolError('E_VALIDATION', `duplicate quickSettings id "${qs.id}" in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
        seenQs.add(qs.id)
        if (qs.order !== undefined && (typeof qs.order !== 'number' || !Number.isFinite(qs.order))) {
          throw new ProtocolError('E_VALIDATION', `invalid quickSettings order in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
        if (qs.accentColor !== undefined && (typeof qs.accentColor !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(qs.accentColor))) {
          throw new ProtocolError('E_VALIDATION', `invalid quickSettings accentColor in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
        if (qs.targetSection !== undefined && (typeof qs.targetSection !== 'string' || !/^[a-z0-9][a-z0-9.:_-]{0,96}$/i.test(qs.targetSection))) {
          throw new ProtocolError('E_VALIDATION', `invalid quickSettings targetSection in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
        if (
          qs.configToggleKey !== undefined
          && (
            typeof qs.configToggleKey !== 'string'
            || !/^[a-zA-Z0-9_.-]{1,64}$/.test(qs.configToggleKey)
            || forbiddenConfigKeys.has(qs.configToggleKey)
          )
        ) {
          throw new ProtocolError('E_VALIDATION', `invalid quickSettings configToggleKey in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
      }
    }
    for (const w of ui.homeWidgets ?? []) checkSdui(`homeWidgets:${w.id}`, w.sdui)
    for (const opt of ui.draftSessionOptions ?? []) {
      const res = validateDraftSessionOption(opt)
      if (!res.ok) {
        throw new ProtocolError('E_VALIDATION', `invalid draftSessionOptions entry in plugin "${manifest.id}": ${res.issues.join('; ')}`, {
          pluginId: manifest.id,
          issues: res.issues,
        })
      }
    }
    if (ui.starterPrompts !== undefined) {
      if (ui.starterPrompts.length > MAX_STARTER_PROMPTS_PER_PLUGIN) {
        throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" starterPrompts exceeds maximum of ${MAX_STARTER_PROMPTS_PER_PLUGIN}`, {
          pluginId: manifest.id,
        })
      }
      const seenSp = new Set<string>()
      for (const sp of ui.starterPrompts) {
        const res = validateStarterPromptContribution(sp)
        if (!res.ok) {
          throw new ProtocolError('E_VALIDATION', `invalid starterPrompts entry in plugin "${manifest.id}": ${res.issues.join('; ')}`, {
            pluginId: manifest.id,
            issues: res.issues,
          })
        }
        if (seenSp.has(res.prompt.id)) {
          throw new ProtocolError('E_VALIDATION', `duplicate starterPrompts id "${res.prompt.id}" in plugin "${manifest.id}"`, {
            pluginId: manifest.id,
          })
        }
        seenSp.add(res.prompt.id)
      }
    }
  }
  return { ok: true, wireToolNames }
}
