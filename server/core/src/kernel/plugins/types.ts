/**
 * Core Microkernel Plugin Types, Manifest Schemas & Security Floor Derivations (0.2.0 Phase 1).
 *
 * Strictly domain-agnostic: never imports any plugin business module.
 * Enforces Spike S1 wire-name length limit: `('mcp__aa__' + slug + '_' + name).length <= 64`.
 */
import { ProtocolError } from '@anywhereai/protocol'
import type { SqlRunner, Tx } from '../../db/pool.ts'

export type PluginTrustTier = 'official' | 'verified' | 'community_local'
export type BackendRuntimeKind = 'builtin-inproc' | 'out-of-proc-sidecar' | 'none'
export type PluginDataState = 'active' | 'kept' | 'purged'
export type DataSensitivity = 'public' | 'private' | 'sealed'
export type TaintLevel = 'trusted_metadata' | 'user_local' | 'external_untrusted'
export type BotNativeToolPolicy = 'deny_all' | 'readonly_sandbox' | 'project_scoped' | 'full'
export type PluginPromptSlot = 'work_tracking_rule' | 'delivery_rule' | 'memory_rule'
export type PluginInjectionScope = 'plugin_bots' | 'workspace_sessions' | 'steward_bots' | 'all_user_sessions'

export type LocalizedText = string | { zh: string; en: string }

/** Prefix added by Claude Code / CLI clients on the `aa` third-party MCP gateway. */
export const AA_GATEWAY_SERVER_NAME = 'aa'
export const AA_GATEWAY_WIRE_PREFIX = `mcp__${AA_GATEWAY_SERVER_NAME}__`
/** Hard LLM API function-name length limit verified in Spike S1 (`docs/plugins/cli-spikes-0.2.0.md`). */
export const MAX_PLUGIN_WIRE_TOOL_NAME_LEN = 64
/** Per-session third-party direct tool budget (design-final.md §3.4.A). */
export const MAX_PLUGIN_TOOLS = 12
export const MAX_PLUGIN_SCHEMA_TOKENS = 3_500
/** Default per-tool text result byte cap. */
export const DEFAULT_PLUGIN_TOOL_MAX_RESULT_BYTES = 8_192

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{2,80}$/
export const PLUGIN_SLUG_RE = /^[a-z0-9]{2,16}$/
export const PLUGIN_TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,50}$/

export type PluginPermission =
  | 'storage:kv'
  | 'storage:sqlite'
  | 'storage:blobs'
  | { kind: 'network:outbound'; domains: string[] }
  | { kind: 'oauth:connector'; providers: string[] }
  | 'session:read'
  | 'session:lifecycle'
  | 'workspace:allocate'
  | { kind: 'device:verbs'; verbs: string[] }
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

export interface PluginToolContribution {
  name: string
  /** Official Tier 0 plugins retain original tool names on the existing `anywhere` MCP endpoint. */
  officialAlias?: string
  description: string
  inputSchema: Record<string, unknown>
  tier: 'none' | 'read' | 'act'
  taintPolicy?: 'strict_confirm' | 'safe_scoped_sink'
  stewardControlPlane?: boolean
  idempotent?: boolean
  maxResultBytes?: number
  executor?:
    | { kind: 'core_handler'; method: string }
    | { kind: 'sidecar_mcp'; toolName: string }
    | { kind: 'device_verb'; verb: string }
  recommendedTargets: InjectionTargetRecommendation
}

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

export interface PluginContextProviderContribution {
  id: string
  mode: 'push_snapshot' | 'pull_on_turn'
  cacheStrategy: 'hash_delta' | 'always'
  minTaint?: TaintLevel
  tokenBudget: { minTokens: number; maxTokens: number; truncationMode: 'tail_lines' | 'drop' }
  recommendedTargets: InjectionTargetRecommendation
  pullMethod?: string
}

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

export interface PluginUiSettingsSectionContribution {
  id: string
  group: 'connect' | 'control' | 'plugins' | 'app'
  title: LocalizedText
  icon: string
  mode: 'auto-schema' | 'custom-view'
}

export interface PluginUiInspectorTabContribution {
  id: string
  title: LocalizedText
  icon: string
  order: number
  when?: {
    surfaces?: Array<'chat' | 'inbox'>
    hasProject?: boolean
    workspaceContains?: string[]
    botTemplates?: string[]
  }
  keepMounted?: boolean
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
  }>
  inspectorTabs?: PluginUiInspectorTabContribution[]
  settingsSections?: PluginUiSettingsSectionContribution[]
  homeWidgets?: Array<{
    id: string
    title: LocalizedText
    defaultEnabled?: boolean
    platforms?: Array<'desktop' | 'phone'>
    defaultSize: 'compact' | 'wide' | 'tall'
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
      stateScope?: 'hub_singleton' | 'device_workspace'
      defaultPlacement?: 'server-unit' | 'device-pinned' | 'device-workspace' | 'remote-http'
      transport?: 'stdio' | 'streamable-http'
      endpoint?: string
    }
    web?: {
      tier: 'builtin-chunk' | 'sdui' | 'sandboxed-webview'
      assetsDir?: string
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

export type PluginContentPart =
  | { type: 'text'; text: string }
  | { type: 'attachment_ref'; attachmentId: string; mimeType: string; caption?: string }
  | { type: 'image'; mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; base64: string }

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

/** Kernel-stamped verified context for capability and plugin tool invocations. */
export interface VerifiedCapabilityCallContext {
  readonly callerActor: `plugin:${string}` | `bot:${string}` | 'kernel'
  readonly humanDecisionId?: string
  readonly sessionId?: string
  readonly sessionPrivacy?: 'normal' | 'private' | 'sensitive'
}

export type PluginToolHandler = (
  args: Record<string, unknown>,
  ctx: VerifiedCapabilityCallContext,
) => Promise<Record<string, unknown> | { ok: true; contentParts?: PluginContentPart[]; [k: string]: unknown }>

export type CapabilityMethodHandler = (
  payload: unknown,
  ctx: VerifiedCapabilityCallContext,
) => Promise<unknown>

export interface BuiltinPluginRegistration {
  trustTier: PluginTrustTier
  manifest: PluginManifest
  /** Optional in-process tool handlers keyed by `tool.name` (or `executor.method`). */
  toolHandlers?: Record<string, PluginToolHandler>
  /** Optional capability method handlers keyed by `<capabilityId>.<method>` or nested map. */
  capabilityHandlers?: Record<string, Record<string, CapabilityMethodHandler>>
  /** Optional widget summary providers contributing to `GET /api/v1/widgets/summary`. */
  widgetProviders?: WidgetSummaryProvider[]
  onEnable?: (q?: SqlRunner) => Promise<void> | void
  onDisable?: (q?: SqlRunner) => Promise<void> | void
  onUninstall?: (opts: { mode: 'keep_data' | 'purge'; tx: Tx }) => Promise<void> | void
  purge?: (tx: Tx) => Promise<void> | void
}

export function resolveLocalizedText(text: LocalizedText, lang: 'zh' | 'en' = 'zh'): string {
  if (typeof text === 'string') return text
  return lang === 'en' ? text.en : text.zh
}

/**
 * Rough token estimator (fast, deterministic, zero-dependency) tuned for mixed CJK + ASCII prose/JSON.
 * CJK chars average ~1.5 chars/token; ASCII averages ~4 chars/token.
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
 * Throws `ProtocolError('E_VALIDATION', ...)` immediately at plugin registration/install time.
 */
export function validatePluginToolWireName(slug: string, toolName: string): { gatewayToolName: string; wireName: string } {
  if (!PLUGIN_SLUG_RE.test(slug)) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin slug "${slug}": must match ${PLUGIN_SLUG_RE.source}`, {
      slug,
    })
  }
  if (!PLUGIN_TOOL_NAME_RE.test(toolName)) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin tool name "${toolName}": must match ${PLUGIN_TOOL_NAME_RE.source}`, {
      slug,
      toolName,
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

export function hasExternalNetworkPermission(permissions: readonly PluginPermission[]): boolean {
  return permissions.some(
    (p) => typeof p === 'object' && p !== null && (p.kind === 'network:outbound' || p.kind === 'oauth:connector'),
  )
}

/**
 * Kernel-derived Bot template security floor (design-final.md §3.3):
 * Never trusts self-declared safety flags. Any unscoped headless Bot or any plugin with outbound network /
 * OAuth connectors is forcibly capped at `readonly_sandbox` with `allowExternalMcpRelay: false`.
 */
export function deriveBotTemplateSecurityFloor(
  template: PluginBotTemplateContribution,
  permissions: readonly PluginPermission[],
): { nativeToolPolicy: BotNativeToolPolicy; allowExternalMcpRelay: boolean; enforcedByKernel: boolean } {
  const unscopedHeadless = template.headless && template.cardinality !== 'per_project'
  const externalAccess = hasExternalNetworkPermission(permissions)
  if (unscopedHeadless || externalAccess) {
    const cappedPolicy: BotNativeToolPolicy = template.nativeToolPolicy === 'deny_all' ? 'deny_all' : 'readonly_sandbox'
    return {
      nativeToolPolicy: cappedPolicy,
      allowExternalMcpRelay: false,
      enforcedByKernel: cappedPolicy !== template.nativeToolPolicy || template.allowExternalMcpRelay !== false,
    }
  }
  const safePolicy: BotNativeToolPolicy = template.nativeToolPolicy === 'deny_all' || template.nativeToolPolicy === 'readonly_sandbox' || template.nativeToolPolicy === 'project_scoped'
    ? template.nativeToolPolicy
    : 'project_scoped'
  return {
    nativeToolPolicy: safePolicy,
    allowExternalMcpRelay: false,
    enforcedByKernel: template.allowExternalMcpRelay !== false,
  }
}

/** Validate a full PluginManifest on register/install, including Spike S1 64-char wire-name gate. */
export function validatePluginManifest(manifest: PluginManifest, trustTier: PluginTrustTier): void {
  if (!PLUGIN_ID_RE.test(manifest.id)) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin id "${manifest.id}"`, { pluginId: manifest.id })
  }
  if (!PLUGIN_SLUG_RE.test(manifest.slug)) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin slug "${manifest.slug}"`, { slug: manifest.slug })
  }
  if (!manifest.version || manifest.version.length > 64) {
    throw new ProtocolError('E_VALIDATION', 'plugin version is required', { pluginId: manifest.id })
  }
  const seenTools = new Set<string>()
  for (const tool of manifest.contributes.tools ?? []) {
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
    // Always enforce 64-char wire-name ceiling for any tool exposed via `aa` (and all third-party tools).
    if (!tool.officialAlias || trustTier !== 'official') {
      validatePluginToolWireName(manifest.slug, tool.name)
    }
    if (trustTier !== 'official' && tool.recommendedTargets.botTemplates?.includes('*')) {
      throw new ProtocolError('E_VALIDATION', `third-party plugin "${manifest.id}" may not specify wildcard "*" in botTemplates`, {
        pluginId: manifest.id,
        toolName: tool.name,
      })
    }
  }
  for (const prompt of manifest.contributes.prompts ?? []) {
    if (trustTier !== 'official' && prompt.recommendedTargets.botTemplates?.includes('*')) {
      throw new ProtocolError('E_VALIDATION', `third-party plugin "${manifest.id}" may not specify wildcard "*" in prompt botTemplates`, {
        pluginId: manifest.id,
        promptId: prompt.id,
      })
    }
  }
}
