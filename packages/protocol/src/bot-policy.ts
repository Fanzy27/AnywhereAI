/**
 * Canonical Bot Tiering, Orthogonal Transport Ceiling & Unified Effective Bot Policy Contracts.
 *
 * Additive & backward-compatible with `BotKind` (`chief|monitor|reporter|project|custom|external`)
 * and cryptographic `device_tokens.bot_kind` (Migration 0076).
 *
 * Security invariants:
 *  1. `templateId != null` ALWAYS resolves to `botTier = 'plugin_worker'` (even when `headless === false`).
 *  2. `external-mcp` transport is modeled orthogonally (`isExternalTransport`) so Chief, Project Keepers,
 *     and Custom Specialists can run over `external-mcp` while still receiving a monotonic external trust ceiling.
 *  3. Every constraint in `EffectiveBotPolicy` can ONLY narrow capability — never widen past kernel floors.
 */
import { z } from 'zod'
import { looseObject } from './common.ts'
import type {
  BotExecutionStance,
  BotExecutorKind,
  BotKind,
  BotMemoryToolName,
  BotPermissionMode,
} from './bot-registry.ts'

/** Immutable 4-tier authority classification for all Bots. */
export const BotTierSchema = z.enum(['chief', 'project_keeper', 'plugin_worker', 'custom_specialist'])
export type BotTier = z.infer<typeof BotTierSchema>

/** Orthogonal UI surface placement (separate from authority tier). */
export const BotUiVisibilitySchema = z.enum(['sidebar', 'project_drawer', 'worker_drawer'])
export type BotUiVisibility = z.infer<typeof BotUiVisibilitySchema>

/** Session lifecycle mode for a Bot. */
export const BotSessionModeSchema = z.enum(['persistent', 'ephemeral_worker'])
export type BotSessionMode = z.infer<typeof BotSessionModeSchema>

/** Kernel-enforced native tool policy ladder (from most restrictive to least restrictive). */
export const BotNativeToolPolicySchema = z.enum(['deny_all', 'readonly_sandbox', 'project_scoped', 'full'])
export type BotNativeToolPolicy = z.infer<typeof BotNativeToolPolicySchema>

/** Session inspection visibility scope enforced by ToolRouter. */
export const BotSessionScopeSchema = z.enum([
  'all_non_private',
  'project_only',
  'self_and_supervised',
  'self_only',
])
export type BotSessionScope = z.infer<typeof BotSessionScopeSchema>

/** Optional per-Bot wake & rate-limiting overrides stored in `bots.wake_policy_json`. */
export const BotWakePolicySchema = looseObject({
  maxWakesPerDay: z.number().int().min(1).max(500).optional(),
  maxModelTurnsPerDay: z.number().int().min(1).max(500).optional(),
  quietHoursMode: z.enum(['respect', 'digest', 'drop', 'bypass_urgent']).optional(),
  maxCascadeDepth: z.number().int().min(0).max(5).optional(),
  autoCreateSession: z.boolean().optional(),
})
export type BotWakePolicy = z.infer<typeof BotWakePolicySchema>

/** Canonical built-in plugin template IDs for official system workers. */
export const OFFICIAL_MONITOR_TEMPLATE_ID = 'anywhere.sources:monitor' as const
export const OFFICIAL_REPORTER_TEMPLATE_ID = 'anywhere.reports:reporter' as const

/** Strict ordering of native tool policy restrictiveness (lower = stricter). */
const NATIVE_POLICY_RANK: Readonly<Record<BotNativeToolPolicy, number>> = {
  deny_all: 0,
  readonly_sandbox: 1,
  project_scoped: 2,
  full: 3,
}

/** Monotonically narrow two native tool policies (returns the stricter policy). */
export function clampNativeToolPolicy(a: BotNativeToolPolicy, b: BotNativeToolPolicy): BotNativeToolPolicy {
  return NATIVE_POLICY_RANK[a] <= NATIVE_POLICY_RANK[b] ? a : b
}

const PERMISSION_MODE_RANK: Readonly<Record<BotPermissionMode, number>> = {
  read: 0,
  write: 1,
  full: 2,
}

/** Monotonically narrow two coarse permission modes (returns the stricter mode). */
export function clampPermissionMode(a: BotPermissionMode, b: BotPermissionMode): BotPermissionMode {
  return PERMISSION_MODE_RANK[a] <= PERMISSION_MODE_RANK[b] ? a : b
}

const SESSION_SCOPE_RANK: Readonly<Record<BotSessionScope, number>> = {
  self_only: 0,
  project_only: 1,
  self_and_supervised: 2,
  all_non_private: 3,
}

/** Monotonically narrow two session visibility scopes (returns the stricter scope). */
export function clampSessionScope(a: BotSessionScope, b: BotSessionScope): BotSessionScope {
  return SESSION_SCOPE_RANK[a] <= SESSION_SCOPE_RANK[b] ? a : b
}

/**
 * Deterministic fail-closed Bot tier resolver.
 * Precedence:
 *  1. `id === 'chief' || kind === 'chief'` -> `'chief'`
 *  2. `templateId != null || kind === 'monitor' || kind === 'reporter'` -> `'plugin_worker'` (UNCONDITIONAL)
 *  3. `kind === 'project'` -> `'project_keeper'`
 *  4. Everything else (`custom` / `external` with no template) -> `'custom_specialist'`
 */
export function resolveBotTier(input: {
  id?: string | null | undefined
  kind?: BotKind | string | null | undefined
  templateId?: string | null | undefined
}): BotTier {
  if (input.id === 'chief' || input.kind === 'chief') return 'chief'
  if ((typeof input.templateId === 'string' && input.templateId.trim() !== '') || input.kind === 'monitor' || input.kind === 'reporter') {
    return 'plugin_worker'
  }
  if (input.kind === 'project') return 'project_keeper'
  return 'custom_specialist'
}

/** Resolve default UI placement from canonical `botTier` + `headless`. */
export function resolveBotUiVisibility(input: {
  botTier: BotTier
  headless?: boolean | null | undefined
  kind?: BotKind | string | null | undefined
}): BotUiVisibility {
  if (input.botTier === 'project_keeper') return 'project_drawer'
  if (input.botTier === 'plugin_worker') {
    if (input.headless === true || input.kind === 'monitor' || input.kind === 'reporter') {
      return 'worker_drawer'
    }
    return 'sidebar'
  }
  return 'sidebar'
}

/** Resolve default session lifecycle mode for a Bot. */
export function resolveBotSessionMode(input: {
  botTier: BotTier
  sessionMode?: BotSessionMode | null | undefined
  headless?: boolean | null | undefined
  kind?: BotKind | string | null | undefined
}): BotSessionMode {
  if (input.sessionMode === 'ephemeral_worker' || input.sessionMode === 'persistent') {
    return input.sessionMode
  }
  if (input.botTier === 'plugin_worker' && (input.headless === true || input.kind === 'monitor' || input.kind === 'reporter')) {
    return 'ephemeral_worker'
  }
  return 'persistent'
}

/** True iff the Bot runs over untrusted remote `external-mcp` transport. */
export function isExternalBotTransport(input: {
  kind?: BotKind | string | null | undefined
  executorKind?: BotExecutorKind | string | null | undefined
}): boolean {
  return input.executorKind === 'external-mcp' || input.kind === 'external'
}

/** Return the legal behavioral stances for a Bot given its canonical tier, legacy kind, and template binding. */
export function allowedExecutionStancesForBot(input: {
  botTier: BotTier
  kind?: BotKind | string | null | undefined
  templateId?: string | null | undefined
  headless?: boolean | null | undefined
}): readonly BotExecutionStance[] {
  if (input.kind === 'monitor' || input.templateId === OFFICIAL_MONITOR_TEMPLATE_ID) {
    return ['readonly_mcp']
  }
  if (input.kind === 'reporter' || input.templateId === OFFICIAL_REPORTER_TEMPLATE_ID) {
    return ['vault_mcp_only']
  }
  if (input.botTier === 'plugin_worker') {
    return input.headless
      ? ['scoped_mcp_only', 'readonly_mcp', 'vault_mcp_only']
      : ['scoped_mcp_only', 'readonly_mcp', 'hands_on']
  }
  return ['delegate_only', 'hands_on']
}

/** Authoritative compiled security & runtime policy snapshot for a Bot (Single Source of Truth). */
export interface EffectiveBotPolicy {
  readonly botId: string
  readonly botTier: BotTier
  readonly legacyKind: BotKind
  readonly templateId: string | null
  readonly pluginId: string | null
  readonly pluginTrustTier: 'kernel' | 'official' | 'verified' | 'community_local'
  readonly pluginActive: boolean
  readonly isExternalTransport: boolean

  readonly executionStance: BotExecutionStance
  readonly allowedStances: readonly BotExecutionStance[]
  readonly nativeToolPolicy: BotNativeToolPolicy
  readonly permissionMode: BotPermissionMode
  readonly headless: boolean
  readonly sessionMode: BotSessionMode
  readonly uiVisibility: BotUiVisibility

  readonly allowExternalMcpRelay: boolean
  readonly allowNativeExec: boolean
  readonly allowNativeWeb: boolean
  readonly allowBrowser: boolean
  readonly allowInteractiveAsk: boolean
  readonly effectiveReadOnly: boolean
  readonly vaultOnlyClamped: boolean
  readonly requiresBotTemplatesFeature: boolean

  readonly sessionScope: BotSessionScope
  readonly vaultReadAllowOtherBots: boolean
  readonly canEditOrg: boolean
  readonly allowedCoreTools: readonly string[]
  readonly allowedPluginTools: readonly string[]
  readonly allowedMemoryTools: readonly BotMemoryToolName[]
  readonly deniedCoreTools: readonly string[]

  readonly effectiveInstructions: string
  readonly hasPromptConflict: boolean
  readonly wakePolicy: Required<BotWakePolicy>
  readonly lockedReasons: readonly string[]
  readonly policyHash: string
}
