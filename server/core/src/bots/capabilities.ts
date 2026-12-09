/**
 * Server-side Bot Capability Parity Evaluator (Outcome 4). Own work.
 *
 * Evaluates whether a target `(executionMode, executorKind, declaredCapabilities)` can truthfully deliver
 * all required capabilities for a Bot's role across:
 *   1) session_inspect (看会话)
 *   2) memory_read_write (记忆读写 — works diskless via server Bot Memory/Docs API or via local Vault mirror)
 *   3) task_dispatch (派活)
 *   4) inbox_cards (发卡)
 *   5) wake_delivery (唤醒)
 *   6) pre_turn_injection (每轮上下文增量注入)
 *   7) tool_surface_enforcement (按角色工具面下发与强校验)
 *   8) no_reply_suppression ([NO_REPLY] 静默约定)
 *
 * Rules:
 * - Never pretends a broken executor works: missing mandatory capabilities produce `status: 'rejected'`
 *   (`E_CAPABILITY_UNSUPPORTED`), with explicit `rejectedReasons`.
 * - Non-fatal gaps produce `status: 'degraded'` with explicit `degradedReasons`.
 * - Prompt-compensated conventions (e.g. `prompt_envelope` pre-turn context or `[NO_REPLY]` prompt rule)
 *   are explicitly listed in `promptCompensatedBehaviors` so injection receipts & drift detection audit them.
 */
import {
  BATCH3_ENABLED_CLI_EXECUTORS,
  BOT_MEMORY_ALL_TOOLS,
  BOT_MEMORY_READ_TOOLS,
  ENABLED_ACP_BOT_EXECUTORS,
  isEnabledAcpBotExecutor,
  isExternalBotRoleAllowed,
  type AgentDecl,
  type BotExecutionMode,
  type BotExecutorEngine,
  type BotExecutorKind,
  type BotKind,
  type BotVaultWriteScope,
  type CapabilityParityItem,
  type CapabilityParityReport,
  type ExecutorCapabilityDeclaration,
} from '@anywhereai/protocol'

const ENABLED_CLI_ENGINE_SET = new Set<string>(BATCH3_ENABLED_CLI_EXECUTORS)

/** Extract canonical lowercase ACP dialect id (e.g. `antigravity`, `cursor`, `gemini`, `codex-acp`) from an AgentDecl / agentId. */
export function resolveAcpDialectId(agentDecl?: AgentDecl | undefined, targetAgentId?: string | null | undefined): string {
  const caps = (agentDecl?.capabilities ?? {}) as Record<string, unknown>
  if (typeof caps['dialect'] === 'string' && caps['dialect'].trim()) {
    return caps['dialect'].trim().toLowerCase()
  }
  const runtime = typeof agentDecl?.engine?.runtime === 'string' ? agentDecl.engine.runtime.trim().toLowerCase() : ''
  if (runtime.startsWith('acp:')) {
    return runtime.slice('acp:'.length).trim()
  }
  const rawId = (agentDecl?.id ?? targetAgentId ?? '').trim().toLowerCase()
  return rawId.replace(/^acp[-_:]/, '')
}

/**
 * Determine the canonical executor engine (`dsh` | `claude` | `codex` | `antigravity` | `external` | `other`)
 * from `executorKind`, `AgentDecl`, and `targetAgentId`. Never confuses ACP dialects (`claude-acp`,
 * `codex-acp`, `cursor`, etc.) with native `claude` / `codex` CLI executors.
 */
export function resolveExecutorEngine(input: {
  executorKind: BotExecutorKind
  agentDecl?: AgentDecl | undefined
  targetAgentId?: string | null | undefined
}): BotExecutorEngine {
  const { executorKind, agentDecl, targetAgentId } = input
  if (executorKind === 'dsh-builtin') return 'dsh'
  if (executorKind === 'external-mcp') return 'external'
  const transport = (agentDecl?.capabilities as Record<string, unknown> | undefined)?.['transport']
  const runtime = typeof agentDecl?.engine?.runtime === 'string' ? agentDecl.engine.runtime.trim().toLowerCase() : ''
  const isAcp = executorKind === 'acp' || transport === 'acp' || runtime.startsWith('acp:')
  const idLower = (agentDecl?.id ?? targetAgentId ?? '').trim().toLowerCase()
  if (isAcp) {
    const dialect = resolveAcpDialectId(agentDecl, targetAgentId)
    if (isEnabledAcpBotExecutor(dialect)) return dialect
    return 'other'
  }
  if (runtime === 'claude' || runtime.startsWith('claude-') || runtime === 'claude-code') return 'claude'
  if (runtime === 'codex' || runtime.startsWith('codex-')) return 'codex'
  if (idLower === 'claude' || idLower === 'claude-code' || (idLower.startsWith('claude-') && !idLower.includes('acp'))) return 'claude'
  if (idLower === 'codex' || (idLower.startsWith('codex-') && !idLower.includes('acp'))) return 'codex'
  return 'other'
}

export interface InferCapabilitiesInput {
  executionMode: BotExecutionMode
  executorKind: BotExecutorKind
  agentDecl?: AgentDecl | undefined
  targetAgentId?: string | null | undefined
  deviceCapabilities?: readonly string[] | undefined
  deviceTransport?: string | null | undefined
  hasLocalVaultMirror?: boolean | undefined
  overrides?: Partial<ExecutorCapabilityDeclaration> | undefined
}

/**
 * Derive truthful executor capabilities from runtime declarations (`AgentDecl` + `NodeHello.meta.capabilities`),
 * overlaid with any explicit executor-declared capabilities. Never optimistically assumes `mcpClient: true`
 * for a bare local CLI/ACP agent that did not declare MCP support.
 */
export function resolveExecutorCapabilities(input: InferCapabilitiesInput): ExecutorCapabilityDeclaration {
  const { executionMode, executorKind, agentDecl, targetAgentId, deviceCapabilities, deviceTransport, hasLocalVaultMirror, overrides } = input
  const caps = (agentDecl?.capabilities ?? {}) as Record<string, unknown>
  const devCaps = new Set(deviceCapabilities ?? [])
  const isSshRelay = overrides?.sshRelayTransport ?? (deviceTransport === 'ssh-relay')
  const executorEngine = overrides?.executorEngine ?? resolveExecutorEngine({ executorKind, agentDecl, targetAgentId })
  const agentAuthReady = agentDecl === undefined
    ? true
    : (agentDecl.state !== 'needs_login' && agentDecl.state !== 'unavailable')
  const offlineCapable = overrides?.offlineCapable
    ?? (executionMode === 'server' && (devCaps.has('server-bot-host') || executorKind === 'external-mcp' || executorKind === 'dsh-builtin'))

  let base: ExecutorCapabilityDeclaration
  switch (executorKind) {
    case 'dsh-builtin':
      base = {
        mcpClient: true,
        serverDocsApi: true,
        localVaultMirror: hasLocalVaultMirror ?? true,
        preTurnHook: 'native_hook',
        wakeTransport: 'unified_queue',
        noReplySuppression: 'native',
        interactiveAsk: 'native',
        offlineCapable: executionMode === 'server',
        executorEngine: 'dsh',
        memoryMcpClient: false,
        isolatedRuntime: true,
        authReady: agentAuthReady,
      }
      break
    case 'local-cli':
    case 'acp': {
      // Truthful probe: only claim MCP support when the agent actually declares `mcpServers` (or caller explicitly wired it).
      const hasMcp = Boolean(caps['mcpServers'])
      const queueSupported = (caps['queue'] as { supported?: boolean } | undefined)?.supported !== false
      const hasNativeAsk = Array.isArray(caps['ask']) && (caps['ask'] as unknown[]).length > 0
      const isEnabledCli = executorKind === 'local-cli' && ENABLED_CLI_ENGINE_SET.has(executorEngine)
      const isEnabledAcp = executorKind === 'acp' && isEnabledAcpBotExecutor(executorEngine)
      const isEnabledIsolated = isEnabledCli || isEnabledAcp
      base = {
        mcpClient: hasMcp,
        serverDocsApi: hasMcp || Boolean(caps['serverDocsApi']),
        localVaultMirror: hasLocalVaultMirror ?? false,
        preTurnHook: 'prompt_envelope',
        wakeTransport: queueSupported ? 'unified_queue' : 'none',
        noReplySuppression: 'hub_filter',
        interactiveAsk: hasMcp ? 'inbox_card' : (hasNativeAsk ? 'native' : 'none'),
        offlineCapable: executionMode === 'server' && devCaps.has('server-bot-host'),
        executorEngine,
        memoryMcpClient: isEnabledIsolated && hasMcp,
        isolatedRuntime: isEnabledIsolated && !isSshRelay,
        authReady: agentAuthReady,
        ...(isSshRelay ? { sshRelayTransport: true } : {}),
      }
      break
    }
    case 'external-mcp': {
      const wakeTransport = overrides?.wakeTransport
        ?? (overrides?.webhookConfigured !== undefined ? 'routine_webhook' : 'wake_poll')
      const usesWebhook = wakeTransport === 'routine_webhook'
      base = {
        mcpClient: true,
        serverDocsApi: true,
        localVaultMirror: false,
        preTurnHook: 'prompt_envelope',
        wakeTransport,
        webhookConfigured: overrides?.webhookConfigured,
        callbackReachable: overrides?.callbackReachable ?? true,
        callbackVerified: overrides?.callbackVerified,
        noReplySuppression: usesWebhook ? 'hub_filter' : 'prompt_only',
        interactiveAsk: 'inbox_card',
        offlineCapable: executionMode === 'server' && (usesWebhook ? overrides?.webhookConfigured !== false : true),
        executorEngine: 'external',
        memoryMcpClient: true,
        isolatedRuntime: true,
        authReady: true,
      }
      break
    }
    case 'custom':
    default:
      base = {
        mcpClient: Boolean(caps['mcpServers']),
        serverDocsApi: Boolean(caps['serverDocsApi']),
        localVaultMirror: hasLocalVaultMirror ?? false,
        preTurnHook: 'none',
        wakeTransport: 'none',
        noReplySuppression: 'none',
        interactiveAsk: 'none',
        offlineCapable: false,
        executorEngine: 'other',
        memoryMcpClient: false,
        isolatedRuntime: false,
        authReady: agentAuthReady,
      }
      break
  }

  return {
    mcpClient: overrides?.mcpClient ?? base.mcpClient,
    serverDocsApi: overrides?.serverDocsApi ?? base.serverDocsApi,
    localVaultMirror: overrides?.localVaultMirror ?? base.localVaultMirror,
    preTurnHook: overrides?.preTurnHook ?? base.preTurnHook,
    wakeTransport: overrides?.wakeTransport ?? base.wakeTransport,
    ...(overrides?.webhookConfigured !== undefined
      ? { webhookConfigured: overrides.webhookConfigured }
      : base.webhookConfigured !== undefined
        ? { webhookConfigured: base.webhookConfigured }
        : {}),
    ...(overrides?.callbackReachable !== undefined
      ? { callbackReachable: overrides.callbackReachable }
      : base.callbackReachable !== undefined
        ? { callbackReachable: base.callbackReachable }
        : {}),
    ...(overrides?.callbackVerified !== undefined
      ? { callbackVerified: overrides.callbackVerified }
      : base.callbackVerified !== undefined
        ? { callbackVerified: base.callbackVerified }
        : {}),
    noReplySuppression: overrides?.noReplySuppression ?? base.noReplySuppression,
    interactiveAsk: overrides?.interactiveAsk ?? base.interactiveAsk,
    offlineCapable: overrides?.offlineCapable ?? offlineCapable,
    executorEngine,
    memoryMcpClient: overrides?.memoryMcpClient ?? base.memoryMcpClient,
    isolatedRuntime: overrides?.isolatedRuntime ?? base.isolatedRuntime,
    authReady: overrides?.authReady ?? base.authReady,
    ...(isSshRelay ? { sshRelayTransport: true } : {}),
    ...(overrides?.verifiedTools ? { verifiedTools: [...overrides.verifiedTools] } : {}),
    ...(overrides?.verifiedMemoryTools ? { verifiedMemoryTools: [...overrides.verifiedMemoryTools] } : {}),
  }
}

export interface EvaluateParityInput {
  botKind: BotKind
  executionMode: BotExecutionMode
  executorKind: BotExecutorKind
  declared: ExecutorCapabilityDeclaration
  dialectId?: string | undefined
  allowedTools?: readonly string[] | undefined
  vaultWriteScope?: BotVaultWriteScope | undefined
  now?: number | undefined
}

const isInteractiveBotKind = (k: BotKind): boolean =>
  k === 'chief' || k === 'project' || k === 'custom' || k === 'external'

const requiresTaskDispatch = (k: BotKind): boolean =>
  k === 'chief' || k === 'project' || k === 'custom' || k === 'external'

const requiresInboxCards = (k: BotKind): boolean =>
  k === 'chief' || k === 'project' || k === 'custom' || k === 'external'

/**
 * Evaluate server-vs-local capability parity for one Bot + Executor binding.
 * Guarantees no silent "looks available, actually broken" state.
 */
export function evaluateCapabilityParity(input: EvaluateParityInput): CapabilityParityReport {
  const { botKind, executionMode, executorKind, declared } = input
  const executorEngine: BotExecutorEngine = declared.executorEngine
    ?? (executorKind === 'dsh-builtin' ? 'dsh' : executorKind === 'external-mcp' ? 'external' : 'other')
  const items: CapabilityParityItem[] = []
  const rejectedReasons: string[] = []
  const degradedReasons: string[] = []
  const promptCompensatedBehaviors: string[] = []

  // Strict per-executor allowlist & External Bot role gates (no silent unlocks, no silent degradation):
  // - Built-in `dsh-builtin`, verified CLI (`claude`, `codex`), verified ACP dialects (`antigravity`), and role-gated `external-mcp`.
  // - All unverified or isolation-failing ACP dialects (`cursor`, `gemini`, `opencode`, `*-acp`, etc.) are HARD REJECTED with exact reasons.
  if (executorKind === 'acp') {
    if (!isEnabledAcpBotExecutor(executorEngine)) {
      const rawDialect = (input.dialectId ?? '').trim().toLowerCase()
      if (rawDialect === 'cursor' || rawDialect === 'cursor-agent') {
        rejectedReasons.push(
          'executor_not_enabled: Cursor Agent (ACP) 暂不解锁——实测即使开启 --sandbox enabled 仍会在无权限回调下静默读取工作区外宿主机文件，且缺少独立数据目录与个人配置隔离参数（未通过宿主机与配置隔离门禁）',
        )
      } else {
        const dialectLabel = rawDialect || executorEngine
        rejectedReasons.push(
          `executor_not_enabled: ACP 方言「${dialectLabel}」尚未通过能力对等、宿主机隔离与认证矩阵实测核验，暂不解锁（当前已解锁 ACP 执行器：${ENABLED_ACP_BOT_EXECUTORS.join(', ')}）`,
        )
      }
    }
  } else if (executorKind === 'local-cli' && !ENABLED_CLI_ENGINE_SET.has(executorEngine)) {
    rejectedReasons.push(`executor_not_enabled: only claude and codex CLI executors are enabled (got "${executorEngine}")`)
  } else if (executorKind === 'external-mcp') {
    if (!isExternalBotRoleAllowed(botKind)) {
      const roleLabel = botKind === 'monitor' ? '监控' : '日报'
      rejectedReasons.push(
        `external_role_locked: 外部 Bot 首批仅开放自建 Bot、总管、项目管家三类角色；「${roleLabel}」类暂未开放，须待多并发无状态隔离与终态工具执行率实测达标后解锁`,
      )
    }
    if (executionMode !== 'server') {
      rejectedReasons.push(
        'external_execution_mode_invalid: 外部 Bot 仅作为被唤醒的外部执行者，不承担托管平台，必须运行于平台服务端协调模式（server）',
      )
    }
    if (declared.callbackReachable === false) {
      rejectedReasons.push(
        'callback_unreachable: 外部 Bot 当执行者或主管时必须通过平台服务端或可达中继回连远程 MCP',
      )
    }
  }
  if (declared.authReady === false) {
    rejectedReasons.push(
      executorKind === 'external-mcp'
        ? 'executor_not_authenticated: 外部 Bot 独立回调凭据未签发或已吊销，请先签发/轮换独立凭据'
        : 'executor_not_authenticated: executor reports needs_login or unavailable; configure isolated credentials or sign in first',
    )
  }
  if ((executorKind === 'local-cli' || executorKind === 'acp') && declared.sshRelayTransport === true) {
    rejectedReasons.push(
      'ssh_relay_unsupported: SSH 中继远程机器暂不支持作为隔离 Bot/总管执行器（本地隔离沙箱与远端主机路径不互通），请在该机器安装并配对原生 DeviceNode 后再选用',
    )
  }
  if ((executorKind === 'local-cli' || executorKind === 'acp' || executorKind === 'external-mcp') && declared.isolatedRuntime === false && declared.sshRelayTransport !== true) {
    rejectedReasons.push('isolation_required: Bot executor must run with isolated config, history, and credentials (zero personal config inheritance)')
  }

  const verifiedSet = declared.verifiedTools
    ? new Set(declared.verifiedTools.map((t) => t.replace(/^mcp__anywhere__/, '')))
    : undefined
  const verifiedMemorySet = declared.verifiedMemoryTools
    ? new Set(declared.verifiedMemoryTools.map((t) => t.replace(/^mcp__anywhere-memory__/, '')))
    : undefined

  const hasTool = (name: string): boolean => {
    if (!declared.mcpClient) return false
    if (!verifiedSet) return true
    return verifiedSet.has(name)
  }

  // 1. session_inspect (看会话)
  const canInspectSessions = hasTool('session_list') && hasTool('session_read')
  items.push({
    capability: 'session_inspect',
    level: canInspectSessions ? 'native' : 'unsupported',
    available: canInspectSessions,
    required: true,
    via: canInspectSessions ? 'mcp:/api/v1/mcp (session_list/outline/read/grep)' : 'none',
    ...(canInspectSessions ? {} : { reason: 'executor cannot invoke Hub MCP session inspection tools' }),
  })
  if (!canInspectSessions) {
    rejectedReasons.push('session_inspect: executor lacks Hub MCP client access to session_list/session_read')
  }

  // 2. memory_read_write (记忆读写 — works diskless via per-Bot Memory MCP / server API OR via local Vault mirror)
  const memoryReadOnly = botKind === 'monitor'
  const requiredMemTools = memoryReadOnly ? BOT_MEMORY_READ_TOOLS : BOT_MEMORY_ALL_TOOLS
  const missingMemTools = verifiedMemorySet
    ? requiredMemTools.filter((t) => !verifiedMemorySet.has(t))
    : []
  const hasMemoryTransport = Boolean(declared.memoryMcpClient || declared.serverDocsApi || declared.localVaultMirror)
  const canMemory = hasMemoryTransport && missingMemTools.length === 0
  const memoryVia = declared.memoryMcpClient
    ? 'mcp:/api/v1/bots/:id/mcp (memory_read/memory_write/doc_list/doc_read/doc_write)'
    : declared.serverDocsApi && declared.localVaultMirror
      ? 'server_api:/api/v1/bots/:id/memory + local_vault_mirror'
      : declared.serverDocsApi
        ? 'server_api:/api/v1/bots/:id/memory (diskless)'
        : declared.localVaultMirror
          ? 'local_vault_mirror'
          : 'none'
  items.push({
    capability: 'memory_read_write',
    level: !canMemory ? 'unsupported' : 'native',
    available: canMemory,
    required: true,
    via: memoryReadOnly && canMemory ? `${memoryVia} (read-only)` : memoryVia,
    ...(!hasMemoryTransport
      ? { reason: 'neither per-Bot Memory MCP, server Bot Memory/Docs API, nor local Vault mirror is available' }
      : missingMemTools.length > 0
        ? { reason: `missing required Bot Memory MCP tools: ${missingMemTools.join(', ')}` }
        : {}),
  })
  if (!canMemory) {
    rejectedReasons.push(
      missingMemTools.length > 0
        ? `memory_read_write: missing required memory MCP tools (${missingMemTools.join(', ')})`
        : 'memory_read_write: no Bot Memory MCP, server docs/memory API, or local Vault mirror configured',
    )
  }

  // 3. task_dispatch (派活与停止)
  const needDispatch = requiresTaskDispatch(botKind)
  const needStop = botKind === 'chief' || botKind === 'project'
  const canDispatch = needDispatch
    ? (hasTool('agent_send') && hasTool('proposal_create') && (!needStop || hasTool('agent_stop')))
    : true
  items.push({
    capability: 'task_dispatch',
    level: !needDispatch ? 'native' : canDispatch ? 'native' : 'unsupported',
    available: canDispatch,
    required: needDispatch,
    via: !needDispatch
      ? 'not_applicable_for_worker_role'
      : canDispatch
        ? (needStop ? 'mcp:/api/v1/mcp (agent_send/agent_stop/proposal_create/project_dispatch)' : 'mcp:/api/v1/mcp (agent_send/proposal_create)')
        : 'none',
    ...(needDispatch && !canDispatch
      ? { reason: needStop ? 'executor cannot invoke Hub MCP dispatch/stop tools (agent_send/agent_stop/proposal_create)' : 'executor cannot invoke Hub MCP dispatch tools (agent_send/proposal_create)' }
      : {}),
  })
  if (needDispatch && !canDispatch) {
    rejectedReasons.push(
      needStop
        ? 'task_dispatch: executor lacks Hub MCP access to agent_send/agent_stop/proposal_create'
        : 'task_dispatch: executor lacks Hub MCP access to agent_send/proposal_create',
    )
  }

  // 4. inbox_cards (发卡与提问)
  const needCards = requiresInboxCards(botKind)
  const askBlocked = executorKind === 'external-mcp' && declared.interactiveAsk === 'none'
  const canCards = needCards
    ? (hasTool('review_request') && hasTool('inbox_request') && !askBlocked)
    : true
  items.push({
    capability: 'inbox_cards',
    level: !needCards ? 'native' : canCards ? 'native' : 'unsupported',
    available: canCards,
    required: needCards,
    via: !needCards
      ? 'not_applicable_for_worker_role'
      : canCards
        ? (declared.interactiveAsk === 'native'
            ? 'mcp:/api/v1/mcp (review_request/inbox_request) + native ask_user'
            : 'mcp:/api/v1/mcp (review_request/inbox_request)')
        : 'none',
    ...(needCards && !canCards
      ? {
          reason: askBlocked
            ? 'external executor lacks inbox_request interactive questioning support'
            : 'executor cannot invoke Hub MCP card tools (review_request/inbox_request)',
        }
      : {}),
  })
  if (needCards && !canCards) {
    rejectedReasons.push(
      askBlocked
        ? 'inbox_cards: external executor lacks inbox_request interactive questioning support'
        : 'inbox_cards: executor lacks Hub MCP access to review_request/inbox_request',
    )
  }

  // 5. wake_delivery (被唤醒)
  const webhookMissing = declared.wakeTransport === 'routine_webhook' && declared.webhookConfigured === false
  const wakeOk = !webhookMissing && (
    declared.wakeTransport === 'unified_queue'
    || declared.wakeTransport === 'routine_webhook'
    || declared.wakeTransport === 'wake_poll'
  )
  const wakeLevel = declared.wakeTransport === 'unified_queue'
    ? 'native'
    : declared.wakeTransport === 'routine_webhook'
      ? (webhookMissing ? 'unsupported' : 'native')
      : declared.wakeTransport === 'wake_poll'
        ? 'degraded'
        : 'unsupported'
  items.push({
    capability: 'wake_delivery',
    level: wakeLevel,
    available: wakeOk,
    required: true,
    via: declared.wakeTransport === 'unified_queue'
      ? 'hub_wake_dispatcher -> session_queue'
      : declared.wakeTransport === 'routine_webhook'
        ? (webhookMissing ? 'none' : 'routine_webhook -> remote_mcp_callback')
        : declared.wakeTransport === 'wake_poll'
          ? 'polling:/api/v1/chief/wakes/next'
          : 'none',
    ...(declared.wakeTransport === 'routine_webhook' && !webhookMissing
      ? { reason: 'cold-wakeup via Routine Webhook POST + Remote MCP callback (bounded retries & deadlines)' }
      : {}),
    ...(wakeLevel === 'degraded' ? { reason: 'pull-based wake polling introduces polling latency instead of push SessionQueue delivery (cannot cold-wake sleeping external bots)' } : {}),
    ...(webhookMissing ? { reason: 'Routine Webhook trigger URL is not configured (sleeping external bot cannot be cold-woken)' } : {}),
    ...(!wakeOk && !webhookMissing ? { reason: 'executor cannot receive wakes (neither unified SessionQueue, Routine Webhook, nor wake polling)' } : {}),
  })
  if (!wakeOk) {
    rejectedReasons.push(
      webhookMissing
        ? 'wake_delivery: 未配置 Routine Webhook 唤醒地址，休眠外部 Bot 无法被冷唤醒'
        : 'wake_delivery: executor supports neither unified SessionQueue, Routine Webhook, nor /api/v1/chief/wakes/next',
    )
  } else if (wakeLevel === 'degraded') {
    degradedReasons.push('wake_delivery: pull-only wake polling (higher latency than unified SessionQueue; cannot cold-wake sleeping external bots)')
  }

  // 6. pre_turn_injection (每轮上下文增量注入)
  const needPreTurn = isInteractiveBotKind(botKind)
  const preTurnOk = declared.preTurnHook === 'native_hook' || declared.preTurnHook === 'prompt_envelope'
  const preTurnLevel = declared.preTurnHook === 'native_hook'
    ? 'native'
    : declared.preTurnHook === 'prompt_envelope'
      ? 'prompt_compensated'
      : 'unsupported'
  items.push({
    capability: 'pre_turn_injection',
    level: !needPreTurn && !preTurnOk ? 'degraded' : preTurnLevel,
    available: preTurnOk,
    required: needPreTurn,
    via: declared.preTurnHook === 'native_hook'
      ? 'native_pre_step_hook -> /api/v1/bots/:id/injection/prepare'
      : declared.preTurnHook === 'prompt_envelope'
        ? 'hub_prompt_envelope -> /api/v1/bots/:id/injection/prepare'
        : 'none',
    ...(preTurnLevel === 'prompt_compensated'
      ? {
          promptCompensated: true,
          reason: 'pre-turn context deltas injected via structured prompt envelope with server receipt verification',
        }
      : {}),
    ...(needPreTurn && !preTurnOk ? { reason: 'executor does not support pre-turn context injection hooks or envelopes' } : {}),
  })
  if (needPreTurn && !preTurnOk) {
    rejectedReasons.push('pre_turn_injection: executor supports neither native pre-step hook nor prompt envelope')
  } else if (preTurnLevel === 'prompt_compensated') {
    promptCompensatedBehaviors.push('pre_turn_context_envelope')
  }

  // 7. tool_surface_enforcement (工具面下发与角色白名单强校验)
  let missingVerified: string[] = []
  if (verifiedSet && input.allowedTools && input.allowedTools.length > 0) {
    missingVerified = input.allowedTools.filter((t) => !verifiedSet.has(t))
  }
  const strictCliSurface = (executorKind === 'local-cli' && ENABLED_CLI_ENGINE_SET.has(executorEngine))
    || (executorKind === 'acp' && isEnabledAcpBotExecutor(executorEngine))
    || (executorKind === 'external-mcp' && declared.wakeTransport === 'routine_webhook')
  const toolSurfaceOk = declared.mcpClient && missingVerified.length === 0
  items.push({
    capability: 'tool_surface_enforcement',
    level: !declared.mcpClient ? 'unsupported' : missingVerified.length > 0 ? (strictCliSurface ? 'unsupported' : 'degraded') : 'native',
    available: strictCliSurface ? toolSurfaceOk : declared.mcpClient,
    required: true,
    via: declared.mcpClient ? 'token_bound_mcp:/api/v1/mcp' : 'none',
    ...(!declared.mcpClient
      ? { reason: 'executor cannot connect to token-bound /api/v1/mcp' }
      : missingVerified.length > 0
        ? { reason: `executor omitted expected tools: ${missingVerified.slice(0, 6).join(', ')}` }
        : {}),
  })
  if (!declared.mcpClient) {
    rejectedReasons.push('tool_surface_enforcement: executor lacks token-bound /api/v1/mcp transport')
  } else if (missingVerified.length > 0) {
    if (strictCliSurface) {
      rejectedReasons.push(`tool_surface_enforcement: missing required verified tools (${missingVerified.slice(0, 6).join(', ')})`)
    } else {
      degradedReasons.push(`tool_surface_enforcement: missing verified tools (${missingVerified.slice(0, 6).join(', ')})`)
    }
  }

  // 8. no_reply_suppression ([NO_REPLY] 静默约定)
  const noReplyRequired = isInteractiveBotKind(botKind)
  const noReplyLevel = declared.noReplySuppression === 'native'
    ? 'native'
    : (declared.noReplySuppression === 'hub_filter' || declared.noReplySuppression === 'prompt_only')
      ? 'prompt_compensated'
      : 'degraded'
  items.push({
    capability: 'no_reply_suppression',
    level: noReplyLevel,
    available: declared.noReplySuppression !== 'none',
    required: false,
    via: declared.noReplySuppression === 'native'
      ? 'native_stream_buffer'
      : declared.noReplySuppression === 'hub_filter'
        ? 'prompt_convention + hub_silent_filter'
        : declared.noReplySuppression === 'prompt_only'
          ? 'prompt_convention_only'
          : 'none',
    ...(noReplyLevel === 'prompt_compensated'
      ? {
          promptCompensated: true,
          reason: '[NO_REPLY] convention enforced via injected contract & receipt-checked prompt rules',
        }
      : {}),
    ...(noReplyRequired && declared.noReplySuppression === 'none'
      ? { reason: 'executor lacks [NO_REPLY] silent-turn suppression' }
      : {}),
  })
  if (noReplyLevel === 'prompt_compensated') {
    promptCompensatedBehaviors.push('no_reply_convention_prompt')
  } else if (noReplyRequired && declared.noReplySuppression === 'none') {
    degradedReasons.push('no_reply_suppression: executor does not handle [NO_REPLY] silent completions')
  }

  // Interactive ask fallback visibility (when an interactive bot has no native ask_user and no inbox_card fallback)
  if (isInteractiveBotKind(botKind) && declared.interactiveAsk === 'none') {
    degradedReasons.push('interactive_ask: executor has neither native ask_user nor inbox_request fallback')
  }

  const requiredMet = rejectedReasons.length === 0
  const status: CapabilityParityReport['status'] = !requiredMet
    ? 'rejected'
    : degradedReasons.length > 0
      ? 'degraded'
      : 'full'

  const availabilityNote = executionMode === 'server'
    ? (executorKind === 'external-mcp' && declared.wakeTransport === 'routine_webhook' && declared.webhookConfigured !== false
        ? 'server_external_wakeup: platform stays resident and cold-wakes the external executor via Routine Webhook; executor connects back via Remote MCP with independent revocable credentials'
        : declared.offlineCapable
          ? 'server_always_on: continues receiving wakes, running work, sending receipts, and issuing cards while user computer is offline or closed'
          : 'server_mode_external: availability depends on external executor liveness')
    : 'local_mode: runs on bound user machine; pauses while that machine is offline, sleeping, or closed'

  return {
    status,
    botKind,
    executionMode,
    executorKind,
    executorEngine,
    requiredMet,
    offlineCapable: declared.offlineCapable,
    availabilityNote,
    items,
    rejectedReasons,
    degradedReasons,
    promptCompensatedBehaviors,
    evaluatedAt: input.now ?? Date.now(),
  }
}
