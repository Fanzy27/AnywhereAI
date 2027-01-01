/**
 * Single Authoritative Bot Policy Compiler (`resolveEffectiveBotPolicy`) & Canonical Identity Helpers.
 *
 * Unifies Bot tiering, orthogonal external-MCP transport clamping, template security floor derivation,
 * three-way template prompt composition (`composeBotTemplatePrompt`), tool surface allowlists,
 * cross-Bot Vault read ACLs, and wake quotas into ONE deterministic kernel evaluator consumed across:
 *   - `bots/registry.ts`, `bots/routes.ts`, `bots/switch.ts`, `bots/contract.ts`, `bots/injection.ts`
 *   - `hub/hub.ts`, `chief/tools.ts`, `mcp/store.ts`, `kernel/plugins/mcp-gateway.ts`
 *   - `bots/memory-mcp.ts`, `docs/vault.ts`, `extract/worker.ts`, `reports/runner.ts`
 */
import { createHash } from 'node:crypto'
import {
  BOT_DOCS_TOOLS,
  BOT_MEMORY_KV_ALL_TOOLS,
  BOT_MEMORY_KV_READ_TOOLS,
  BOT_MEMORY_READ_TOOLS,
  CHIEF_BOT_ID,
  CHIEF_TOOL_NAMES,
  CUSTOM_BOT_DEFAULT_TOOL_NAMES,
  OFFICIAL_MONITOR_TEMPLATE_ID,
  OFFICIAL_REPORTER_TEMPLATE_ID,
  PROJECT_BOT_TOOLS,
  allowedExecutionStancesForBot,
  botDirSegment,
  clampNativeToolPolicy,
  clampPermissionMode,
  clampSessionScope,
  defaultExecutionStanceForKind,
  deriveBotTemplateSecurityFloor,
  hasUntrustedContextProvider,
  isBuiltinMonitorBotName,
  isBuiltinReporterBotName,
  isExternalBotTransport,
  resolveBotSessionMode,
  resolveBotTier,
  resolveBotUiVisibility,
  resolveEffectiveCodeWritePolicy,
  type BotExecutionStance,
  type BotKind,
  type BotMemoryToolName,
  type BotNativeToolPolicy,
  type BotPermissionMode,
  type BotRegistryRecord,
  type BotSessionMode,
  type BotSessionScope,
  type BotTier,
  type BotUiVisibility,
  type BotWakePolicy,
  type EffectiveBotPolicy,
} from '@anywhereai/protocol'
import { MONITOR_BOT_TOOLS } from '../extract/worker.ts'
import { REPORTER_BOT_TOOLS } from '../reports/runner.ts'
import type { Db } from '../db/pool.ts'
import type { CapabilityRegistry } from '../kernel/plugins/capability-registry.ts'
import type { PluginManager } from '../kernel/plugins/manager.ts'
import type { InstalledPluginRecord, PluginBotTemplateContribution } from '../kernel/plugins/types.ts'
import { evaluateCoreToolUnderTaint, maxTaintLevel, type SessionTaintService } from '../kernel/taint.ts'
import { composeBotTemplatePrompt, hasConflictMarkers } from './template-upgrades.ts'

/** High-impact core tools ALWAYS kernel-denied to third-party/template `plugin_worker` Bots unless official & explicitly granted. */
export const PLUGIN_WORKER_KERNEL_DENIED_CORE_TOOLS: readonly string[] = [
  'agent_send',
  'agent_stop',
  'device_call',
  'project_dispatch',
  'task_cancel',
  'session_archive',
  'watcher',
  'schedule',
  'reminder',
  'custom_source',
  'pack',
  'chief_board',
]

/**
 * High-impact core tools kernel-denied when running over untrusted `external-mcp` transport.
 * Preserves Chief / Project / Custom `agent_send` & `agent_stop` compatibility over Remote MCP
 * while blocking direct host/plugin-escalation sinks (`device_call`, `custom_source`, `pack`),
 * external MCP relay (`allowExternalMcpRelay = false`), and any `plugin_worker` / tainted `agent_send`.
 */
export const EXTERNAL_TRANSPORT_KERNEL_DENIED_CORE_TOOLS: readonly string[] = [
  'device_call',
  'custom_source',
  'pack',
]

const DEFAULT_WAKE_POLICY: Readonly<Record<BotTier, Required<BotWakePolicy>>> = {
  chief: {
    maxWakesPerDay: 60,
    maxModelTurnsPerDay: 30,
    quietHoursMode: 'digest',
    maxCascadeDepth: 2,
    autoCreateSession: true,
  },
  project_keeper: {
    maxWakesPerDay: 60,
    maxModelTurnsPerDay: 40,
    quietHoursMode: 'digest',
    maxCascadeDepth: 2,
    autoCreateSession: true,
  },
  plugin_worker: {
    maxWakesPerDay: 40,
    maxModelTurnsPerDay: 30,
    quietHoursMode: 'respect',
    maxCascadeDepth: 2,
    autoCreateSession: true,
  },
  custom_specialist: {
    maxWakesPerDay: 60,
    maxModelTurnsPerDay: 40,
    quietHoursMode: 'digest',
    maxCascadeDepth: 2,
    autoCreateSession: true,
  },
}

/**
 * Canonical built-in system worker recognizer.
 * Always prefers authoritative `(kind, templateId, id)`. Display-name fallback (`allowLegacyNameFallback`)
 * is restricted exclusively to legacy pre-0.2.0 `node_hello` ingestion boundaries.
 */
export function resolveBuiltinWorkerKind(
  input: {
    id?: string | null | undefined
    kind?: string | null | undefined
    templateId?: string | null | undefined
    name?: string | null | undefined
    monitorAgentId?: string | undefined
    reporterAgentId?: string | undefined
  },
  opts: { allowLegacyNameFallback?: boolean | undefined; monitorAgentId?: string | undefined; reporterAgentId?: string | undefined } = {},
): 'monitor' | 'reporter' | null {
  if (
    input.kind === 'monitor'
    || input.templateId === OFFICIAL_MONITOR_TEMPLATE_ID
    || input.id === 'ag_monitor'
    || (opts.monitorAgentId && input.id === opts.monitorAgentId)
    || (input.monitorAgentId && input.id === input.monitorAgentId)
  ) {
    return 'monitor'
  }
  if (
    input.kind === 'reporter'
    || input.templateId === OFFICIAL_REPORTER_TEMPLATE_ID
    || input.id === 'ag_reporter'
    || (opts.reporterAgentId && input.id === opts.reporterAgentId)
    || (input.reporterAgentId && input.id === input.reporterAgentId)
  ) {
    return 'reporter'
  }
  if (opts.allowLegacyNameFallback) {
    if (isBuiltinMonitorBotName(input.name)) return 'monitor'
    if (isBuiltinReporterBotName(input.name)) return 'reporter'
  }
  return null
}

/** Parse `<pluginId>:<templateKey>` safely. */
export function parseTemplateId(templateId: string | null | undefined): { pluginId: string; key: string } | null {
  if (!templateId || typeof templateId !== 'string') return null
  const idx = templateId.indexOf(':')
  if (idx <= 0 || idx === templateId.length - 1) return null
  return { pluginId: templateId.slice(0, idx), key: templateId.slice(idx + 1) }
}

export interface ResolveEffectiveBotPolicyInput {
  bot: Pick<
    BotRegistryRecord,
    | 'id'
    | 'kind'
    | 'name'
    | 'instructions'
    | 'projectId'
    | 'executorKind'
    | 'permissionMode'
    | 'executionStance'
    | 'templateId'
    | 'nativeToolPolicy'
    | 'headless'
    | 'templateBasePrompt'
    | 'userPromptMode'
    | 'userRulesText'
    | 'userForkedPrompt'
    | 'userToolOverrides'
    | 'pendingToolApprovals'
    | 'botTier'
    | 'uiVisibility'
    | 'sessionMode'
    | 'wakePolicy'
  >
  plugins?: PluginManager | undefined
  capabilities?: CapabilityRegistry | undefined
  project?: {
    id: string
    codeWritePolicy?: string | null | undefined
    rootPath?: string | null | undefined
  } | null | undefined
  session?: {
    privacy?: 'normal' | 'private' | 'sensitive' | undefined
    planMode?: boolean | undefined
    permissionMode?: BotPermissionMode | null | undefined
  } | null | undefined
  docsEnabled?: boolean | undefined
  inboxEnabled?: boolean | undefined
}

function resolvePluginTemplate(
  templateId: string | null | undefined,
  plugins?: PluginManager | undefined,
): {
  pluginId: string | null
  plugin: InstalledPluginRecord | undefined
  template: PluginBotTemplateContribution | undefined
  pluginActive: boolean
} {
  const parsed = parseTemplateId(templateId)
  if (!parsed) return { pluginId: null, plugin: undefined, template: undefined, pluginActive: true }
  if (!plugins) {
    return { pluginId: parsed.pluginId, plugin: undefined, template: undefined, pluginActive: true }
  }
  const plugin = plugins.getPlugin(parsed.pluginId)
  const pluginActive = plugins.isActiveOrUnbootstrapped(parsed.pluginId)
  const template = plugin?.manifest.contributes.botTemplates?.find((t) => t.key === parsed.key)
  return { pluginId: parsed.pluginId, plugin, template, pluginActive }
}

/**
 * Compile the single authoritative `EffectiveBotPolicy` for a Bot.
 * Monotonic narrowing lattice: every floor / clamp can ONLY reduce capability, NEVER widen it.
 */
export function resolveEffectiveBotPolicy(input: ResolveEffectiveBotPolicyInput): EffectiveBotPolicy {
  const { bot } = input
  const lockedReasons: string[] = []
  const docsOn = input.docsEnabled ?? (input.plugins ? input.plugins.isActiveOrUnbootstrapped('anywhere.docs') : true)
  const inboxOn = input.inboxEnabled ?? (input.plugins ? input.plugins.isActiveOrUnbootstrapped('anywhere.inbox') : true)

  const builtinWorker = resolveBuiltinWorkerKind(bot)
  const effectiveTemplateId =
    bot.templateId
    ?? (builtinWorker === 'monitor'
      ? OFFICIAL_MONITOR_TEMPLATE_ID
      : builtinWorker === 'reporter'
        ? OFFICIAL_REPORTER_TEMPLATE_ID
        : null)

  const botTier: BotTier = resolveBotTier({
    id: bot.id,
    kind: bot.kind,
    templateId: effectiveTemplateId,
  })
  const isExternalTransport = isExternalBotTransport({
    kind: bot.kind,
    executorKind: bot.executorKind,
  })

  const tplLookup = resolvePluginTemplate(effectiveTemplateId, input.plugins)
  const pluginTrustTier: EffectiveBotPolicy['pluginTrustTier'] = tplLookup.plugin
    ? tplLookup.plugin.trustTier
    : (tplLookup.pluginId?.startsWith('anywhere.') ? 'official' : tplLookup.pluginId ? 'community_local' : 'kernel')
  const pluginActive = tplLookup.pluginId ? tplLookup.pluginActive : true

  const headless = Boolean(
    bot.headless
    || builtinWorker !== null
    || tplLookup.template?.headless === true,
  )
  const sessionMode: BotSessionMode = resolveBotSessionMode({
    botTier,
    sessionMode: bot.sessionMode ?? tplLookup.template?.sessionMode,
    headless,
    kind: bot.kind,
  })
  const uiVisibility: BotUiVisibility = resolveBotUiVisibility({
    botTier,
    headless,
    kind: bot.kind,
  })

  // 1. Stance & Allowed Stances
  const allowedStances = allowedExecutionStancesForBot({
    botTier,
    kind: bot.kind,
    templateId: effectiveTemplateId,
    headless,
  })
  let executionStance: BotExecutionStance =
    builtinWorker === 'monitor'
      ? 'readonly_mcp'
      : builtinWorker === 'reporter'
        ? 'vault_mcp_only'
        : (bot.executionStance ?? tplLookup.template?.executionStance ?? defaultExecutionStanceForKind(bot.kind))
  if (!allowedStances.includes(executionStance)) {
    executionStance = allowedStances[0] ?? 'readonly_mcp'
    lockedReasons.push('stance_clamped_to_tier')
  }

  // 2. Native Tool Policy Floor (monotonic narrowing)
  let nativeToolPolicy: BotNativeToolPolicy = bot.nativeToolPolicy ?? (
    builtinWorker !== null ? 'readonly_sandbox' : 'full'
  )
  let allowExternalMcpRelay = true

  if (botTier === 'plugin_worker') {
    allowExternalMcpRelay = false
    if (!pluginActive) {
      nativeToolPolicy = 'deny_all'
      lockedReasons.push('plugin_disabled_fail_closed')
    } else if (tplLookup.template && tplLookup.plugin) {
      const floor = deriveBotTemplateSecurityFloor(
        tplLookup.template,
        tplLookup.plugin.manifest.permissions ?? [],
        {
          hasProjectWorkspace: Boolean(bot.projectId),
          hasUntrustedInput: hasUntrustedContextProvider(tplLookup.plugin.manifest),
        },
      )
      nativeToolPolicy = clampNativeToolPolicy(nativeToolPolicy, floor.nativeToolPolicy)
      allowExternalMcpRelay = floor.allowExternalMcpRelay
      if (floor.reason) lockedReasons.push(floor.reason)
    } else {
      // Missing template metadata or built-in worker without loaded plugin record -> fail closed to readonly_sandbox.
      nativeToolPolicy = clampNativeToolPolicy(nativeToolPolicy, 'readonly_sandbox')
      lockedReasons.push('plugin_worker_floor:readonly_sandbox')
    }
  }

  if (executionStance === 'scoped_mcp_only') {
    nativeToolPolicy = clampNativeToolPolicy(nativeToolPolicy, 'deny_all')
    allowExternalMcpRelay = false
    lockedReasons.push('stance_floor:scoped_mcp_only')
  } else if (executionStance === 'readonly_mcp' || executionStance === 'vault_mcp_only') {
    nativeToolPolicy = clampNativeToolPolicy(nativeToolPolicy, 'readonly_sandbox')
    allowExternalMcpRelay = false
  }

  // ADR-1: vault_only projects clamp to read_only when `anywhere.docs` is disabled.
  let vaultOnlyClamped = false
  if (input.project?.codeWritePolicy === 'vault_only') {
    const resolvedWrite = resolveEffectiveCodeWritePolicy(input.project.codeWritePolicy, docsOn)
    if (resolvedWrite === 'read_only') {
      vaultOnlyClamped = true
      nativeToolPolicy = clampNativeToolPolicy(nativeToolPolicy, 'readonly_sandbox')
      lockedReasons.push('adr1_vault_only_clamped_read_only')
    }
  }

  if (isExternalTransport) {
    allowExternalMcpRelay = false
    lockedReasons.push('transport_ceiling:external_mcp')
  }

  // 3. Coarse Permission Mode (monotonic clamp — fixes `hub.ts:7341` where readonly_sandbox/deny_all kept 'full'!)
  const isVaultMcpOnly = builtinWorker === 'reporter' || executionStance === 'vault_mcp_only'
  let permissionMode: BotPermissionMode = bot.permissionMode ?? 'full'
  if (input.session?.permissionMode) {
    permissionMode = clampPermissionMode(permissionMode, input.session.permissionMode)
  }
  if (isVaultMcpOnly && pluginActive && input.session?.planMode !== true && !vaultOnlyClamped) {
    // Active reporter and `vault_mcp_only` plugin workers write Vault Markdown documents, so their coarse mode
    // clamps to `'write'` (never `'full'`), while `allowNativeExec` and `allowNativeWeb` remain strictly false.
    // Disabled `vault_mcp_only` plugins fall through to `'read'` fail-closed!
    permissionMode = clampPermissionMode(permissionMode, 'write')
  } else if (
    !pluginActive
    || nativeToolPolicy === 'deny_all'
    || nativeToolPolicy === 'readonly_sandbox'
    || executionStance === 'readonly_mcp'
    || executionStance === 'vault_mcp_only'
    || executionStance === 'scoped_mcp_only'
    || vaultOnlyClamped
    || input.session?.planMode === true
  ) {
    permissionMode = 'read'
  }

  const allowNativeExec =
    nativeToolPolicy !== 'deny_all'
    && nativeToolPolicy !== 'readonly_sandbox'
    && executionStance !== 'delegate_only'
    && executionStance !== 'readonly_mcp'
    && executionStance !== 'vault_mcp_only'
    && executionStance !== 'scoped_mcp_only'
    && (!headless || nativeToolPolicy === 'project_scoped')
    && !vaultOnlyClamped
    && permissionMode !== 'read'

  const allowNativeWeb =
    nativeToolPolicy !== 'deny_all'
    && nativeToolPolicy !== 'readonly_sandbox'
    && executionStance !== 'delegate_only'
    && executionStance !== 'readonly_mcp'
    && executionStance !== 'vault_mcp_only'
    && executionStance !== 'scoped_mcp_only'
    && !headless
    && !vaultOnlyClamped

  const allowBrowser = allowNativeWeb && botTier === 'chief'
  const allowInteractiveAsk = !headless
  const effectiveReadOnly =
    permissionMode === 'read'
    || input.session?.planMode === true
    || nativeToolPolicy === 'deny_all'
    || nativeToolPolicy === 'readonly_sandbox'
    || vaultOnlyClamped

  const requiresBotTemplatesFeature =
    effectiveTemplateId !== null
    || executionStance === 'scoped_mcp_only'
    || nativeToolPolicy === 'deny_all'
    || nativeToolPolicy === 'readonly_sandbox'
    || nativeToolPolicy === 'project_scoped'
    || headless

  // 4. Tool Surface & Denied Core Tools
  const deniedSet = new Set<string>()
  let coreTools: string[] = []
  let pluginTools: string[] = []

  if (botTier === 'chief') {
    coreTools = [...CHIEF_TOOL_NAMES]
  } else if (botTier === 'project_keeper') {
    coreTools = [...PROJECT_BOT_TOOLS]
  } else if (botTier === 'plugin_worker') {
    if (!pluginActive) {
      coreTools = []
      pluginTools = []
    } else if (builtinWorker === 'monitor') {
      coreTools = [...MONITOR_BOT_TOOLS]
    } else if (builtinWorker === 'reporter') {
      coreTools = [...REPORTER_BOT_TOOLS]
    } else {
      // Third-party or new official template Bot: STRICTLY `template.defaultToolGrants`, NEVER `CUSTOM_BOT_DEFAULT_TOOL_NAMES`!
      for (const denied of PLUGIN_WORKER_KERNEL_DENIED_CORE_TOOLS) {
        if (pluginTrustTier !== 'official') deniedSet.add(denied)
      }
      const grants = tplLookup.template?.defaultToolGrants
      const collectedCore = new Set<string>()
      for (const t of grants?.coreTools ?? []) {
        if (!deniedSet.has(t)) collectedCore.add(t)
      }
      for (const opt of grants?.optionalCapabilityTools ?? []) {
        const capAvailable = input.capabilities
          ? input.capabilities.has(opt.capability)
          : (input.plugins ? input.plugins.capabilities.has(opt.capability) : false)
        if (capAvailable) {
          for (const t of opt.tools ?? []) {
            if (!deniedSet.has(t)) collectedCore.add(t)
          }
        }
      }
      coreTools = [...collectedCore]

      const pendingSet = new Set(
        (bot.pendingToolApprovals ?? [])
          .filter((a) => a.status === 'pending_user_approval' && a.kind === 'act_tool')
          .map((a) => a.target),
      )
      const overrides = bot.userToolOverrides ?? {}
      const collectedPlugin = new Set<string>()
      for (const pt of grants?.pluginTools ?? []) {
        if (overrides[pt] === 'deny') continue
        if (pendingSet.has(pt)) continue
        collectedPlugin.add(pt)
      }
      for (const [toolName, decision] of Object.entries(overrides)) {
        if (decision === 'allow' && !pendingSet.has(toolName)) {
          collectedPlugin.add(toolName)
        }
      }
      pluginTools = [...collectedPlugin]
    }
  } else {
    // Human-created `custom_specialist` (templateId === null)
    coreTools = [...CUSTOM_BOT_DEFAULT_TOOL_NAMES]
  }

  // Orthogonal external-mcp transport ceiling (applies regardless of BotTier!).
  if (isExternalTransport) {
    for (const t of EXTERNAL_TRANSPORT_KERNEL_DENIED_CORE_TOOLS) deniedSet.add(t)
    coreTools = coreTools.filter((t) => !deniedSet.has(t))
  }

  if (!inboxOn) {
    coreTools = coreTools.filter((t) => t !== 'review_request' && t !== 'inbox_request' && t !== 'proposal_create')
    if (botTier === 'chief' || botTier === 'project_keeper' || botTier === 'custom_specialist') {
      if (!coreTools.includes('ask_user')) coreTools.push('ask_user')
    }
  }

  // Memory & Vault MCP tools (single monotonic authoritative source of truth for memory_write / doc_write gates).
  // External-MCP transport sets `permissionMode='read'` for local host tools (Policy #1), which MUST NOT disable
  // role-scoped memory/doc writes for Chief / Project / Custom External Bots; non-external read-only Bots,
  // vault_only-clamped Project Bots, `monitor`, and read-only `plugin_worker`s stay strictly read-only.
  let allowedMemoryTools: BotMemoryToolName[]
  const activeVaultMcpOnly = isVaultMcpOnly && pluginActive && !vaultOnlyClamped
  const memoryReadOnlyLocked =
    !pluginActive
    || builtinWorker === 'monitor'
    || executionStance === 'readonly_mcp'
    || input.session?.planMode === true
    || vaultOnlyClamped
    || (!isExternalTransport && permissionMode === 'read')
    || (botTier === 'plugin_worker' && !activeVaultMcpOnly && effectiveReadOnly)
    || (!isExternalTransport && !activeVaultMcpOnly && effectiveReadOnly)
  if (!docsOn) {
    allowedMemoryTools = memoryReadOnlyLocked
      ? [...BOT_MEMORY_KV_READ_TOOLS]
      : [...BOT_MEMORY_KV_ALL_TOOLS]
  } else if (memoryReadOnlyLocked) {
    allowedMemoryTools = [...BOT_MEMORY_READ_TOOLS]
  } else if (botTier === 'plugin_worker' && !activeVaultMcpOnly) {
    // Monotonic superset of read-only plugin_worker: keeps `doc_list`/`doc_read` and adds `memory_write` (no `doc_write`).
    allowedMemoryTools = ['memory_read', 'memory_write', 'doc_list', 'doc_read']
  } else {
    allowedMemoryTools = [...BOT_MEMORY_KV_ALL_TOOLS, ...BOT_DOCS_TOOLS]
  }

  // 5. Session & Vault Read Isolation Scopes
  let sessionScope: BotSessionScope =
    botTier === 'chief'
      ? 'all_non_private'
      : botTier === 'project_keeper'
        ? 'project_only'
        : botTier === 'custom_specialist'
          ? 'self_and_supervised'
          : (bot.projectId ? 'project_only' : 'self_only')
  if (isExternalTransport) {
    sessionScope = clampSessionScope(sessionScope, bot.projectId ? 'project_only' : 'self_only')
  }
  const vaultReadAllowOtherBots = botTier === 'chief'
  const canEditOrg = bot.id === CHIEF_BOT_ID || botTier === 'chief'

  // 6. Authoritative Composed Prompt Instructions (wires `composeBotTemplatePrompt()`!)
  let effectiveInstructions = (bot.instructions ?? '').trim()
  let hasPromptConflict = false
  if (effectiveTemplateId && (bot.templateBasePrompt || bot.userRulesText || bot.userForkedPrompt)) {
    const composed = composeBotTemplatePrompt({
      templateBasePrompt: bot.templateBasePrompt ?? null,
      userPromptMode: bot.userPromptMode ?? 'append_rules',
      userRulesText: bot.userRulesText ?? null,
      userForkedPrompt: bot.userForkedPrompt ?? null,
    })
    if (composed) {
      effectiveInstructions = composed
      hasPromptConflict = hasConflictMarkers(composed)
    }
  }

  // 7. Wake Policy Defaults + Per-Bot Overrides
  const baseWake = DEFAULT_WAKE_POLICY[botTier]
  const rawWake = bot.wakePolicy ?? {}
  const wakePolicy: Required<BotWakePolicy> = {
    maxWakesPerDay: typeof rawWake.maxWakesPerDay === 'number' ? rawWake.maxWakesPerDay : baseWake.maxWakesPerDay,
    maxModelTurnsPerDay: typeof rawWake.maxModelTurnsPerDay === 'number' ? rawWake.maxModelTurnsPerDay : baseWake.maxModelTurnsPerDay,
    quietHoursMode: rawWake.quietHoursMode ?? baseWake.quietHoursMode,
    maxCascadeDepth: typeof rawWake.maxCascadeDepth === 'number' ? rawWake.maxCascadeDepth : baseWake.maxCascadeDepth,
    autoCreateSession: typeof rawWake.autoCreateSession === 'boolean' ? rawWake.autoCreateSession : baseWake.autoCreateSession,
  }

  const hashPayload = JSON.stringify({
    botId: bot.id,
    botTier,
    templateId: effectiveTemplateId,
    pluginActive,
    isExternalTransport,
    executionStance,
    nativeToolPolicy,
    permissionMode,
    headless,
    allowExternalMcpRelay,
    allowNativeExec,
    allowNativeWeb,
    effectiveReadOnly,
    sessionScope,
    coreTools: [...coreTools].sort(),
    pluginTools: [...pluginTools].sort(),
  })
  const policyHash = createHash('sha256').update(hashPayload).digest('hex').slice(0, 24)

  return {
    botId: bot.id,
    botTier,
    legacyKind: bot.kind,
    templateId: effectiveTemplateId,
    pluginId: tplLookup.pluginId,
    pluginTrustTier,
    pluginActive,
    isExternalTransport,
    executionStance,
    allowedStances,
    nativeToolPolicy,
    permissionMode,
    headless,
    sessionMode,
    uiVisibility,
    allowExternalMcpRelay,
    allowNativeExec,
    allowNativeWeb,
    allowBrowser,
    allowInteractiveAsk,
    effectiveReadOnly,
    vaultOnlyClamped,
    requiresBotTemplatesFeature,
    sessionScope,
    vaultReadAllowOtherBots,
    canEditOrg,
    allowedCoreTools: coreTools,
    allowedPluginTools: pluginTools,
    allowedMemoryTools,
    deniedCoreTools: [...deniedSet],
    effectiveInstructions,
    hasPromptConflict,
    wakePolicy,
    lockedReasons,
    policyHash,
  }
}

/**
 * Single authoritative cross-Bot Vault read ACL predicate (`memory-mcp.ts`, `bots/routes.ts`, `docs/query.ts`).
 *
 * Non-Chief Bots MUST NOT read Chief's memory (`bots/chief/**`) or any sibling Bot's memory/handoffs
 * (`bots/<otherSeg>/**`), while retaining read access to `bots/org` and their own `bots/<ownSeg>/**`.
 */
export function isBotVaultPathReadable(
  input: {
    botId: string
    botTier: BotTier
    ownMemoryPath?: string | null | undefined
  },
  rawPath: string,
): boolean {
  const cleaned = rawPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\.md$/i, '')
  if (!cleaned) return true
  const segs = cleaned.split('/')
  const resolved: string[] = []
  for (const seg of segs) {
    if (!seg || seg === '.') continue
    // Fail closed on lexical path traversal (`..`) or control characters.
    if (seg === '..' || /[\u0000-\u001f\u007f]/.test(seg)) return false
    resolved.push(seg)
  }
  const norm = resolved.join('/')
  if (!norm) return true
  const lower = norm.toLowerCase()
  if (lower === 'sealed' || lower.startsWith('sealed/')) return false
  if (input.botTier === 'chief' || input.botId === CHIEF_BOT_ID) return true

  // Block cross-bot private memory, profiles, and switch handoffs under `bots/<seg>/**`.
  // Shared org chart (`bots/org`) and shared Bot guide (`bots/AGENTS`) remain readable by all Bots.
  if (lower.startsWith('bots/')) {
    if (lower === 'bots/org' || lower === 'bots/agents') return true
    const ownSeg = botDirSegment(input.botId).toLowerCase()
    if (lower === `bots/${ownSeg}` || lower.startsWith(`bots/${ownSeg}/`)) return true
    if (input.ownMemoryPath) {
      const ownMem = input.ownMemoryPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\.md$/i, '').toLowerCase()
      if (lower === ownMem || lower.startsWith(`${ownMem}/`)) return true
    }
    return false
  }
  return true
}

/**
 * Shared S3/S4/S5 privacy & durable taint gate for persistent Bot memory/Vault writes across BOTH
 * HTTP endpoints (`bots/routes.ts`) and MCP (`bots/memory-mcp.ts`).
 */
export async function evaluateBotWritePrivacyAndTaint(opts: {
  db: Db
  sessionTaint: SessionTaintService
  plugins?: PluginManager | undefined
  bot: Pick<BotRegistryRecord, 'id' | 'primarySessionId'>
  requestedSessionId?: string | null | undefined
  toolName: 'memory_write' | 'doc_write'
  writes: Array<{ path?: string | undefined; scope?: string | undefined }>
}): Promise<{ ok: true } | { ok: false; code: 'E_PRIVATE' | 'E_APPROVAL_REQUIRED'; message: string }> {
  const candidateIds = new Set<string>()
  const addIfSessionRow = (sid: string | null | undefined) => {
    if (sid && !sid.startsWith('bot:')) candidateIds.add(sid)
  }
  addIfSessionRow(opts.requestedSessionId)
  addIfSessionRow(opts.bot.primarySessionId)

  const activeRes = await opts.db.query<{ id: string; privacy: string }>(
    `SELECT id, privacy FROM sessions
      WHERE (bot_id = $1 OR agent_id = $1 OR ($1 = 'chief' AND agent_id IN ('chief', 'dsh')))
        AND (state IN ('running', 'waiting_user')
             OR id IN (SELECT session_id FROM session_taint_state WHERE sticky = TRUE AND taint_level = 'external_untrusted'))
      ORDER BY last_at DESC
      LIMIT 20`,
    [opts.bot.id],
  ).catch(() => null)
  if (!activeRes) {
    return { ok: false, code: 'E_PRIVATE', message: `unable to verify active session privacy/taint for ${opts.toolName} (fail-closed)` }
  }
  const activeRows = activeRes.rows
  for (const r of activeRows) {
    candidateIds.add(r.id)
    if (r.privacy === 'sensitive') {
      return { ok: false, code: 'E_PRIVATE', message: `persistent ${opts.toolName} is blocked in sensitive sessions` }
    }
  }

  if (candidateIds.size > 0) {
    const privRows = (await opts.db.query<{ id: string; privacy: string }>(
      `SELECT id, privacy FROM sessions WHERE id = ANY($1::text[])`,
      [[...candidateIds]],
    ).catch(() => null))
    if (!privRows) {
      return { ok: false, code: 'E_PRIVATE', message: `unable to verify session privacy for ${opts.toolName} (fail-closed)` }
    }
    if (privRows.rows.some((r) => r.privacy === 'sensitive')) {
      return { ok: false, code: 'E_PRIVATE', message: `persistent ${opts.toolName} is blocked in sensitive sessions` }
    }
  }

  let worstTaint: 'trusted_metadata' | 'user_local' | 'external_untrusted' = 'trusted_metadata'
  const sessionsToCheck = candidateIds.size > 0 ? [...candidateIds] : [`bot:${opts.bot.id}`]
  for (const sid of sessionsToCheck) {
    const t = await opts.sessionTaint.getEffectiveTaint(sid, {
      scopes: [`session:${sid}`, `bot:${opts.bot.id}`, 'global'],
      snapshots: opts.plugins?.snapshots,
    }).catch(() => 'external_untrusted' as const)
    worstTaint = maxTaintLevel(worstTaint, t)
    if (worstTaint === 'external_untrusted') break
  }

  for (const w of opts.writes) {
    const check = evaluateCoreToolUnderTaint(opts.toolName, {
      ...(w.path ? { path: w.path } : {}),
      ...(w.scope ? { scope: w.scope } : {}),
    }, worstTaint)
    if (check.blocked) {
      return { ok: false, code: 'E_APPROVAL_REQUIRED', message: check.reason }
    }
  }
  return { ok: true }
}

/** Check whether a proposed `PATCH` / `switch-mode` update violates a Bot's kernel security floor. */
export function assertBotUpdateWithinPolicyFloor(
  currentPolicy: EffectiveBotPolicy,
  patch: {
    executionStance?: BotExecutionStance | undefined
    permissionMode?: BotPermissionMode | undefined
    nativeToolPolicy?: BotNativeToolPolicy | undefined
  },
): { ok: true } | { ok: false; reason: string } {
  if (patch.executionStance !== undefined && !currentPolicy.allowedStances.includes(patch.executionStance)) {
    return {
      ok: false,
      reason: `executionStance "${patch.executionStance}" is not allowed for ${currentPolicy.botTier} bot "${currentPolicy.botId}" (allowed: ${currentPolicy.allowedStances.join(', ')})`,
    }
  }
  if (patch.permissionMode !== undefined) {
    const clamped = clampPermissionMode(patch.permissionMode, currentPolicy.permissionMode)
    const activeVaultMcpOnly = currentPolicy.executionStance === 'vault_mcp_only'
      && currentPolicy.pluginActive
      && !currentPolicy.vaultOnlyClamped
    if (activeVaultMcpOnly) {
      if (patch.permissionMode === 'full') {
        return {
          ok: false,
          reason: `permissionMode "full" exceeds vault_mcp_only policy floor (max "write")`,
        }
      }
    } else if (
      (currentPolicy.nativeToolPolicy === 'deny_all'
        || currentPolicy.nativeToolPolicy === 'readonly_sandbox'
        || currentPolicy.vaultOnlyClamped)
      && patch.permissionMode !== 'read'
    ) {
      return {
        ok: false,
        reason: `permissionMode "${patch.permissionMode}" exceeds kernel read-only floor (${currentPolicy.lockedReasons.join(', ') || currentPolicy.nativeToolPolicy})`,
      }
    }
    if (currentPolicy.botTier === 'plugin_worker' && clamped !== patch.permissionMode && currentPolicy.headless) {
      return {
        ok: false,
        reason: `permissionMode "${patch.permissionMode}" exceeds headless plugin worker policy floor`,
      }
    }
  }
  if (patch.nativeToolPolicy !== undefined) {
    const clamped = clampNativeToolPolicy(patch.nativeToolPolicy, currentPolicy.nativeToolPolicy)
    if (clamped !== patch.nativeToolPolicy) {
      return {
        ok: false,
        reason: `nativeToolPolicy "${patch.nativeToolPolicy}" cannot widen past kernel floor "${currentPolicy.nativeToolPolicy}"`,
      }
    }
  }
  return { ok: true }
}
