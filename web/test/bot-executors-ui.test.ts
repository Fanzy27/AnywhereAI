import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  canSubmitExecutorCandidate,
  capabilityItemNote,
  collectBreakerIssues,
  collectCandidateBlockingReasons,
  executorEngineDisplayName,
  externalWakeStateTone,
  isBotCircuitOpen,
  isExternalBotRoleAllowedInUi,
  normalizeCapabilityItemStatus,
  type BotExecutorCandidateView,
} from '../src/lib/api/botExecutorHelpers.ts'

const here = dirname(fileURLToPath(import.meta.url))

function makeCandidate(overrides: Partial<BotExecutorCandidateView> = {}): BotExecutorCandidateView {
  return {
    key: 'local:claude:dev_mac:claude',
    executionMode: 'local',
    executorKind: 'local-cli',
    executorEngine: 'claude',
    enabledInPhase: true,
    selectable: true,
    installed: true,
    online: true,
    authReady: true,
    offlineCapable: false,
    isolatedRuntime: true,
    deviceId: 'dev_mac',
    deviceName: 'My Mac',
    agentId: 'claude',
    label: 'Claude Code (本机 · My Mac)',
    capabilityParity: {
      botKind: 'custom',
      executionMode: 'local',
      executorKind: 'local-cli',
      executorEngine: 'claude',
      status: 'full',
      items: [],
      degradedReasons: [],
      rejectedReasons: [],
      promptCompensatedBehaviors: [],
      evaluatedAt: Date.now(),
    },
    isCurrent: false,
    ...overrides,
  }
}

test('Batch 3 executor submit gate: allows full-parity claude/codex/dsh, blocks ACP, degraded, offline, unauthenticated, or current', () => {
  assert.equal(canSubmitExecutorCandidate(makeCandidate({ executorEngine: 'claude' })), true)
  assert.equal(canSubmitExecutorCandidate(makeCandidate({ executorEngine: 'codex', agentId: 'codex' })), true)
  assert.equal(
    canSubmitExecutorCandidate(makeCandidate({
      executionMode: 'server',
      executorKind: 'dsh-builtin',
      executorEngine: 'dsh',
      offlineCapable: true,
    })),
    true,
  )

  // Already active executor cannot be re-submitted as a switch
  assert.equal(canSubmitExecutorCandidate(makeCandidate({ isCurrent: true })), false)

  // Unlocked Antigravity (ACP) candidate with full parity & authReady is selectable
  const antigravityFull = makeCandidate({
    key: 'local:acp:antigravity:dev_mac:antigravity',
    executorKind: 'acp',
    executorEngine: 'antigravity',
    agentId: 'antigravity',
    label: 'Antigravity (ACP · 本机 · My Mac)',
    capabilityParity: {
      ...makeCandidate().capabilityParity,
      executorKind: 'acp',
      executorEngine: 'antigravity',
      status: 'full',
    },
  })
  assert.equal(canSubmitExecutorCandidate(antigravityFull), true)

  // Degraded Antigravity (ACP) MUST be blocked (zero silent degradation!)
  assert.equal(
    canSubmitExecutorCandidate({
      ...antigravityFull,
      capabilityParity: {
        ...antigravityFull.capabilityParity,
        status: 'degraded',
        degradedReasons: ['memory_read_write degraded'],
      },
    }),
    false,
  )

  // Unauthenticated Antigravity (ACP) MUST be blocked with loginHint surfaced
  const antigravityNeedsLogin = {
    ...antigravityFull,
    selectable: false,
    authReady: false,
    loginHint: 'Run `agy acp --login` on this device',
    capabilityParity: {
      ...antigravityFull.capabilityParity,
      status: 'rejected' as const,
      rejectedReasons: ['executor_not_authenticated: target executor has not completed login or isolated credentials'],
    },
  }
  assert.equal(canSubmitExecutorCandidate(antigravityNeedsLogin), false)
  assert.ok(collectCandidateBlockingReasons(antigravityNeedsLogin).some((r) => r.includes('agy acp --login')))

  // Non-compliant ACP dialect (Cursor Agent) stays locked with explicit host-isolation reason
  const cursorAcpCandidate = makeCandidate({
    key: 'local:acp:cursor:dev_mac:cursor',
    executorKind: 'acp',
    executorEngine: 'other',
    agentId: 'cursor',
    enabledInPhase: false,
    selectable: false,
    isolatedRuntime: false,
    capabilityParity: {
      ...makeCandidate().capabilityParity,
      executorKind: 'acp',
      executorEngine: 'other',
      status: 'rejected',
      rejectedReasons: ['acp_dialect_isolation_failed: cursor-agent 无法禁用宿主机 Read 工具或隔离个人 ~/.cursor 配置（实测 --sandbox enabled 仍可静默读取工作区外文件且无权限回调），暂不解锁'],
    },
  })
  assert.equal(canSubmitExecutorCandidate(cursorAcpCandidate), false)
  const cursorReasons = collectCandidateBlockingReasons(cursorAcpCandidate)
  assert.ok(cursorReasons.some((r) => r.includes('acp_dialect_isolation_failed')))
  assert.ok(cursorReasons.some((r) => r.includes('cursor-agent')))

  // Unverified ACP dialect stays locked with explicit user-visible reason
  const acpCandidate = makeCandidate({
    key: 'local:acp:gemini:dev_mac:gemini',
    executorKind: 'acp',
    executorEngine: 'other',
    agentId: 'gemini',
    enabledInPhase: false,
    selectable: false,
    capabilityParity: {
      ...makeCandidate().capabilityParity,
      executorKind: 'acp',
      executorEngine: 'other',
      status: 'rejected',
      rejectedReasons: ['acp_dialect_not_verified: "gemini" 尚未在本机完成实测验收（HTTP MCP / 宿主机隔离 / 认证矩阵），暂不解锁'],
    },
  })
  assert.equal(canSubmitExecutorCandidate(acpCandidate), false)
  const acpReasons = collectCandidateBlockingReasons(acpCandidate)
  assert.ok(acpReasons.some((r) => r.includes('acp_dialect_not_verified')))

  // Degraded CLI candidate MUST be blocked (zero silent degradation!)
  const degradedCli = makeCandidate({
    selectable: true,
    capabilityParity: {
      ...makeCandidate().capabilityParity,
      status: 'degraded',
      degradedReasons: ['memory_read_write degraded'],
    },
  })
  assert.equal(canSubmitExecutorCandidate(degradedCli), false)

  // Unauthenticated CLI candidate MUST be blocked with exact auth message
  const unauthCli = makeCandidate({
    selectable: false,
    authReady: false,
    capabilityParity: {
      ...makeCandidate().capabilityParity,
      status: 'rejected',
      rejectedReasons: ['auth_required: claude'],
    },
  })
  assert.equal(canSubmitExecutorCandidate(unauthCli), false)
  const unauthReasons = collectCandidateBlockingReasons(unauthCli)
  assert.ok(unauthReasons.some((r) => r.includes('未完成鉴权')))
  assert.ok(unauthReasons.some((r) => r.includes('auth_required')))

  // Absent CLI candidate MUST be blocked
  const absentCodex = makeCandidate({
    executorEngine: 'codex',
    installed: false,
    online: false,
    selectable: false,
    capabilityParity: {
      ...makeCandidate().capabilityParity,
      status: 'rejected',
      rejectedReasons: ['executor_not_installed: no online server or local device advertises "codex"'],
    },
  })
  assert.equal(canSubmitExecutorCandidate(absentCodex), false)
  assert.ok(collectCandidateBlockingReasons(absentCodex).some((r) => r.includes('检测到该执行器')))
})

test('Circuit breaker helpers surface missing Hub tools, missing Memory tools, and MCP errors clearly', () => {
  assert.equal(isBotCircuitOpen(null), false)
  assert.equal(isBotCircuitOpen({ runtimeHealth: 'healthy', circuitBreaker: null }), false)
  assert.equal(isBotCircuitOpen({ runtimeHealth: 'circuit_open', circuitBreaker: null }), true)
  assert.equal(
    isBotCircuitOpen({
      runtimeHealth: 'healthy',
      circuitBreaker: {
        open: true,
        code: 'E_BOT_CIRCUIT_OPEN',
        reason: 'lost memory_write',
        triggeredAt: Date.now(),
      },
    }),
    true,
  )

  const issues = collectBreakerIssues({
    open: true,
    code: 'E_BOT_CIRCUIT_OPEN',
    reason: 'runtime capability drift',
    triggeredAt: Date.now(),
    missingTools: ['session_list', 'agent_send'],
    missingMemoryTools: ['memory_write'],
    mcpServerErrors: ['anywhere-memory: HTTP 401 E_TOKEN_REVOKED'],
  })
  assert.equal(issues.length, 3)
  assert.ok(issues[0]!.includes('session_list'))
  assert.ok(issues[1]!.includes('memory_write'))
  assert.ok(issues[2]!.includes('E_TOKEN_REVOKED'))

  assert.equal(executorEngineDisplayName('claude', 'local-cli'), 'Claude Code')
  assert.equal(executorEngineDisplayName('codex', 'local-cli'), 'Codex')
  assert.equal(executorEngineDisplayName('antigravity', 'acp'), 'Antigravity (ACP)')
  assert.equal(executorEngineDisplayName('dsh', 'dsh-builtin'), 'DSH')
})

test('UI wiring checks: BotExecutorModal disables unqualified submit, BotCircuitBreakerBanner exposes one-click fallback, and clientStream subscribes to breaker SSE', () => {
  const modalSrc = readFileSync(resolve(here, '..', 'src/features/bots/BotExecutorModal.tsx'), 'utf8')
  const bannerSrc = readFileSync(resolve(here, '..', 'src/features/bots/BotCircuitBreakerBanner.tsx'), 'utf8')
  const streamSrc = readFileSync(resolve(here, '..', 'src/lib/api/clientStream.ts'), 'utf8')
  const agentsSrc = readFileSync(resolve(here, '..', 'src/pages/settings/Agents.tsx'), 'utf8')
  const chatSrc = readFileSync(resolve(here, '..', 'src/pages/chat/index.tsx'), 'utf8')

  assert.ok(modalSrc.includes('disabled={!submitAllowed || switching}'))
  assert.ok(modalSrc.includes('bot-exec-blocking-reasons'))
  assert.ok(modalSrc.includes('listBotInjectionReceipts'))

  assert.ok(bannerSrc.includes('fallbackBotToDefault'))
  assert.ok(bannerSrc.includes('bot-circuit-fallback-btn'))
  assert.ok(bannerSrc.includes('settings.botExec.fallback.btn'))

  assert.ok(streamSrc.includes("'bot_circuit_breaker'"))
  assert.ok(streamSrc.includes("'bot_registry_updated'"))
  assert.ok(streamSrc.includes('subscribeBots'))

  assert.ok(agentsSrc.includes('BotExecutorModal'))
  assert.ok(agentsSrc.includes('BotCircuitBreakerBanner'))
  assert.ok(chatSrc.includes('BotCircuitBreakerBanner'))
  assert.ok(modalSrc.includes('bot-exec-external-panel'))
  assert.ok(modalSrc.includes('revokeExternalBotToken'))
  assert.ok(modalSrc.includes('triggerExternalBotWake'))
})

test('External Bot UI gating: allows full-parity custom/chief/project, blocks monitor/reporter role locks, unconfigured webhooks, revoked tokens, and degraded states', () => {
  assert.equal(isExternalBotRoleAllowedInUi('custom'), true)
  assert.equal(isExternalBotRoleAllowedInUi('external'), true)
  assert.equal(isExternalBotRoleAllowedInUi('chief'), true)
  assert.equal(isExternalBotRoleAllowedInUi('project'), true)
  assert.equal(isExternalBotRoleAllowedInUi('monitor'), false)
  assert.equal(isExternalBotRoleAllowedInUi('reporter'), false)

  // Configured + active token + full parity external bot is selectable
  const readyExt = makeCandidate({
    key: 'server:external:bot_1',
    executionMode: 'server',
    executorKind: 'external-mcp',
    executorEngine: 'external',
    offlineCapable: true,
    capabilityParity: {
      ...makeCandidate().capabilityParity,
      executionMode: 'server',
      executorKind: 'external-mcp',
      executorEngine: 'external',
      status: 'full',
      items: [
        { capability: 'session_inspect', required: true, level: 'native', available: true, via: 'mcp:/api/v1/mcp' },
        { capability: 'wake_delivery', required: true, level: 'native', available: true, reason: 'routine_webhook -> remote_mcp_callback' },
      ],
    },
  })
  assert.equal(canSubmitExecutorCandidate(readyExt), true)
  assert.equal(normalizeCapabilityItemStatus(readyExt.capabilityParity.items[0]!), 'supported')
  assert.equal(capabilityItemNote(readyExt.capabilityParity.items[0]!), 'mcp:/api/v1/mcp')
  assert.equal(capabilityItemNote(readyExt.capabilityParity.items[1]!), 'routine_webhook -> remote_mcp_callback')

  // Monitor / reporter locked role MUST be blocked with explicit role-gating reason
  const lockedMonitor = makeCandidate({
    key: 'server:external:ag_monitor',
    executionMode: 'server',
    executorKind: 'external-mcp',
    executorEngine: 'external',
    enabledInPhase: false,
    selectable: false,
    installed: false,
    authReady: false,
    capabilityParity: {
      ...makeCandidate().capabilityParity,
      botKind: 'monitor',
      executionMode: 'server',
      executorKind: 'external-mcp',
      executorEngine: 'external',
      status: 'rejected',
      rejectedReasons: ['external_role_locked: monitor'],
    },
  })
  assert.equal(canSubmitExecutorCandidate(lockedMonitor), false)
  const lockedReasons = collectCandidateBlockingReasons(lockedMonitor)
  assert.ok(lockedReasons.some((r) => r.includes('监控与日报类暂未开放')))

  // Unconfigured or revoked external bot MUST be blocked with exact actionable reasons
  const unconfiguredExt = makeCandidate({
    key: 'server:external:bot_2',
    executionMode: 'server',
    executorKind: 'external-mcp',
    executorEngine: 'external',
    enabledInPhase: true,
    selectable: false,
    installed: false,
    authReady: false,
    capabilityParity: {
      ...makeCandidate().capabilityParity,
      executionMode: 'server',
      executorKind: 'external-mcp',
      executorEngine: 'external',
      status: 'rejected',
      rejectedReasons: ['wake_delivery: Routine Webhook not configured'],
    },
  })
  assert.equal(canSubmitExecutorCandidate(unconfiguredExt), false)
  const missingReasons = collectCandidateBlockingReasons(unconfiguredExt)
  assert.ok(missingReasons.some((r) => r.includes('Routine Webhook')))
  assert.ok(missingReasons.some((r) => r.includes('回调凭据')))

  // Degraded wake_poll external bot MUST be blocked from silent submission
  const degradedExt = makeCandidate({
    executionMode: 'server',
    executorKind: 'external-mcp',
    executorEngine: 'external',
    selectable: true,
    capabilityParity: {
      ...makeCandidate().capabilityParity,
      executionMode: 'server',
      executorKind: 'external-mcp',
      executorEngine: 'external',
      status: 'degraded',
      degradedReasons: ['wake_delivery: pull-only wake polling'],
    },
  })
  assert.equal(canSubmitExecutorCandidate(degradedExt), false)

  // Readable wake states map to truthful visual tones
  assert.equal(externalWakeStateTone('completed'), 'ok')
  assert.equal(externalWakeStateTone('accepted_awaiting_callback'), 'warn')
  assert.equal(externalWakeStateTone('rate_limited'), 'warn')
  assert.equal(externalWakeStateTone('wake_timeout'), 'danger')
  assert.equal(externalWakeStateTone('callback_timeout'), 'danger')
  assert.equal(externalWakeStateTone('execution_interrupted'), 'danger')
  assert.equal(externalWakeStateTone('revoked'), 'danger')
})
