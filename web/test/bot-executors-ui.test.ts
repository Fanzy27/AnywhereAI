import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import {
  buildCircuitBreakerDiagnosticsText,
  canSubmitExecutorCandidate,
  capabilityItemNote,
  collectBreakerIssues,
  collectCandidateBlockingReasons,
  executorEngineDisplayName,
  externalWakeStateTone,
  isBotCircuitOpen,
  isExternalBotRoleAllowedInUi,
  normalizeCapabilityItemStatus,
  parseCircuitBreakerDiagnostics,
  sanitizeCircuitBreakerText,
  type BotExecutorCandidateView,
} from '../src/lib/api/botExecutorHelpers.ts'
import type { Agent, Device, Session } from '../src/data/types.ts'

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

  assert.ok(modalSrc.includes('const canSubmitUnified = modelSection') && modalSrc.includes('executorChanged ? submitAllowed'))
  assert.ok(modalSrc.includes('disabled={!canSubmitUnified || busySubmit}'))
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

test('Switched Chief preserves session binding in phoneKeepers & deriveLiveAgents without leaking into CLI workers, and strips pre-turn envelopes', async () => {
  const webDir = resolve(here, '..')
  const cacheRoot = join(webDir, 'node_modules', '.cache', 'bot-executors-ui-test')
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: {
        contents: `
          export { deriveLiveAgents } from './src/lib/api/mappers'
          export { stripPreTurnContext } from './src/lib/agentEvents'
          export { buildPhoneKeepersModel } from './src/features/chat/phoneKeepers'
        `,
        resolveDir: webDir,
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
    })
    const mod = await import(pathToFileURL(outfile).href) as {
      deriveLiveAgents: (agents: readonly Agent[], sessions: readonly Session[], tasks: readonly unknown[]) => Agent[]
      stripPreTurnContext: (text: string) => string
      buildPhoneKeepersModel: (opts: Record<string, unknown>) => {
        chief?: { sessionId?: string; running?: boolean }
        allWorkers: Array<{ session: Session }>
      }
    }

    const chief: Agent = {
      id: 'dev_mac:chief',
      botId: 'chief',
      primarySessionId: 'ses_chief_1',
      hostDeviceId: 'dev_mac',
      hostAgentId: 'claude',
      executionMode: 'local',
      executorKind: 'local-cli',
      executorEngine: 'claude',
      deviceId: 'dev_mac',
      kind: 'super',
      name: 'Anywhere',
      role: '总管',
      state: 'idle',
      model: 'claude-sonnet-4-6',
      tokensToday: 0,
      docScope: { read: '*', write: '*' },
    }
    const macClaude: Agent = {
      id: 'dev_mac:claude',
      deviceId: 'dev_mac',
      kind: 'cli',
      name: 'Claude Code',
      role: '',
      state: 'idle',
      model: 'claude-sonnet-4-6',
      tokensToday: 0,
      docScope: { read: '*', write: '' },
    }
    const reboundChiefSession: Session = {
      id: 'ses_chief_1',
      agentId: 'dev_mac:claude',
      botId: 'chief',
      deviceId: 'dev_mac',
      title: 'Anywhere 总管',
      state: 'running',
      lastAt: '2026-12-09T12:00:00Z',
      writes: true,
      turnCount: 8,
    }
    const normalWorkerSession: Session = {
      id: 'ses_worker_1',
      agentId: 'dev_mac:claude',
      deviceId: 'dev_mac',
      title: '普通 CLI 任务',
      state: 'idle',
      lastAt: '2026-12-09T11:00:00Z',
      writes: true,
      turnCount: 2,
    }
    const devices: Device[] = [{ id: 'dev_mac', name: 'My Mac', os: 'macos', online: true }]

    // 1. Mobile phoneKeepers finds Chief's rebound session and keeps it OUT of background workers!
    const model = mod.buildPhoneKeepersModel({
      agents: [chief, macClaude],
      projects: [],
      sessions: [reboundChiefSession, normalWorkerSession],
      devices,
      unread: {},
      previews: { ses_chief_1: '正在推进发布' },
      translateTitle: (s: string) => s,
      keeperSuffix: '管家',
    })
    assert.equal(model.chief?.sessionId, 'ses_chief_1')
    assert.equal(model.chief?.running, true)
    assert.deepEqual(model.allWorkers.map((w) => w.session.id), ['ses_worker_1'])

    // 2. deriveLiveAgents attributes rebound Chief session state to Chief, NOT standalone Claude CLI!
    const derived = mod.deriveLiveAgents([chief, macClaude], [reboundChiefSession, normalWorkerSession], [])
    assert.equal(derived.find((a) => a.kind === 'super')?.state, 'working')
    assert.equal(derived.find((a) => a.id === 'dev_mac:claude')?.state, 'idle')

    // 3. stripPreTurnContext cleans any legacy persisted [Anywhere Pre-Turn Context] prefix cleanly
    assert.equal(
      mod.stripPreTurnContext('[Anywhere Pre-Turn Context]\n合同与记忆\n[/Anywhere Pre-Turn Context]\n\n帮我检查一下进度'),
      '帮我检查一下进度',
    )
    assert.equal(mod.stripPreTurnContext('普通消息'), '普通消息')

    // 4. BotExecutorModal wires handoff options, handoff result card, inline auth, and switch history
    const modalSrc = readFileSync(resolve(here, '..', 'src/features/bots/BotExecutorModal.tsx'), 'utf8')
    assert.ok(modalSrc.includes('gracefulHandoff'))
    assert.ok(modalSrc.includes('notifyNewExecutor'))
    assert.ok(modalSrc.includes('bot-exec-handoff-options'))
    assert.ok(modalSrc.includes('bot-exec-handoff-result'))
    assert.ok(modalSrc.includes('settings.botExec.handoff.inProgress'))
    assert.ok(modalSrc.includes('bot-exec-switches-panel'))
    assert.ok(modalSrc.includes('bot-exec-inline-auth'))
    const transcriptSrc = readFileSync(resolve(here, '..', 'src/features/orca-chat/OrcaTranscript.tsx'), 'utf8')
    assert.ok(transcriptSrc.includes('transcript-open-handoff-doc'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Bug 1 & Bug 3: parseCircuitBreakerDiagnostics parses long unbroken drift/401 string, System Bots UI & overflow CSS guards are wired', () => {
  const longUserError =
    '执行器能力缺失已触发熔断：drift detected: missing_tools:agent_list,session_list,session_outline,session_read,session_grep,agent_send,agent_ask,agent_stop,task_cancel,review_request,inbox_request,todo_add,device_list,device_call,proposal_create,reminder,project_board,project_status_update,project_escalate; missing_memory_tools:memory_read,memory_write,doc_list,doc_read,doc_write; mcp_server_errors:anywhere: failed (HTTP 401 E_TOKEN_REVOKED: token was revoked); anywhere-memory: failed (HTTP 401 E_TOKEN_REVOKED: token was revoked)。已停止本次执行以防降级为普通聊天，请点击「一键切回服务端默认执行器」无损恢复。'

  const diag = parseCircuitBreakerDiagnostics({ reason: longUserError })
  assert.equal(diag.cause, 'token_revoked')
  assert.equal(diag.missingTools.length, 19)
  assert.ok(diag.missingTools.includes('agent_list'))
  assert.ok(diag.missingTools.includes('project_escalate'))
  assert.deepEqual(diag.missingMemoryTools, ['memory_read', 'memory_write', 'doc_list', 'doc_read', 'doc_write'])
  assert.equal(diag.mcpServerErrors.length, 2)
  assert.ok(diag.mcpServerErrors[0]!.includes('E_TOKEN_REVOKED'))
  assert.equal(diag.hasDetails, true)

  // Structured BotCircuitBreakerState without raw prefix also parses cleanly
  const diagStruct = parseCircuitBreakerDiagnostics({
    breaker: {
      open: true,
      code: 'E_BOT_CIRCUIT_OPEN',
      reason: 'drift detected: missing_tools:agent_list,session_list',
      missingTools: ['agent_list', 'session_list'],
      missingMemoryTools: ['memory_read'],
      mcpServerErrors: [],
    },
  })
  assert.equal(diagStruct.cause, 'missing_tools')
  assert.deepEqual(diagStruct.missingTools, ['agent_list', 'session_list'])
  assert.deepEqual(diagStruct.missingMemoryTools, ['memory_read'])

  // Bug 1 UI wiring: Follow Chief toggle + visible systemBots + MonitorCard & DailyDigest configure triggers
  const modalSrc = readFileSync(resolve(here, '..', 'src/features/bots/BotExecutorModal.tsx'), 'utf8')
  const agentsSrc = readFileSync(resolve(here, '..', 'src/pages/settings/Agents.tsx'), 'utf8')
  const monitorCardSrc = readFileSync(resolve(here, '..', 'src/features/extraction/MonitorCard.tsx'), 'utf8')
  const dailyDigestSrc = readFileSync(resolve(here, '..', 'src/pages/settings/DailyDigest.tsx'), 'utf8')
  assert.ok(modalSrc.includes('bot-exec-follow-chief-card'))
  assert.ok(modalSrc.includes('bot-exec-follow-chief-summary'))
  assert.ok(modalSrc.includes('resetBotToFollowChief'))
  assert.ok(agentsSrc.includes('settings.agents.section.systemBots'))
  assert.ok(agentsSrc.includes('settings-bot-executor-btn-'))
  assert.ok(monitorCardSrc.includes('BotSettingsModal'))
  assert.ok(dailyDigestSrc.includes('BotSettingsModal'))

  // Bug 3 UI & CSS anti-overflow wiring
  const bannerSrc = readFileSync(resolve(here, '..', 'src/features/bots/BotCircuitBreakerBanner.tsx'), 'utf8')
  const transcriptSrc = readFileSync(resolve(here, '..', 'src/features/orca-chat/OrcaTranscript.tsx'), 'utf8')
  assert.ok(bannerSrc.includes('parseCircuitBreakerDiagnostics'))
  assert.ok(bannerSrc.includes('resetBotCircuitBreaker'))
  assert.ok(bannerSrc.includes('data-testid="bot-circuit-reset-btn"'))
  assert.ok(bannerSrc.includes('data-testid="bot-circuit-breaker-details"'))
  assert.ok(bannerSrc.includes('data-testid="bot-circuit-fallback-btn"'))
  assert.ok(transcriptSrc.includes('parseCircuitBreakerDiagnostics'))
  assert.ok(transcriptSrc.includes('cx-notice-details'))

  // Specific circuit-breaker cause classification for runtime exit, offline disconnect, and expired auth
  assert.equal(
    parseCircuitBreakerDiagnostics({
      breaker: { open: true, code: 'E_BOT_CIRCUIT_OPEN', causeCode: 'E_RUNTIME_EXITED', reason: 'E_RUNTIME_EXITED: ACP exited (1)', triggeredAt: Date.now() },
    }).cause,
    'runtime_exited',
  )
  assert.equal(
    parseCircuitBreakerDiagnostics({
      breaker: { open: true, code: 'E_BOT_CIRCUIT_OPEN', causeCode: 'E_DEVICE_OFFLINE', reason: 'E_DEVICE_OFFLINE: host disconnected mid-turn', triggeredAt: Date.now() },
    }).cause,
    'device_offline',
  )
  assert.equal(
    parseCircuitBreakerDiagnostics({
      breaker: { open: true, code: 'E_BOT_CIRCUIT_OPEN', causeCode: 'E_UNAUTHENTICATED', reason: 'E_UNAUTHENTICATED: API_KEY_INVALID', triggeredAt: Date.now() },
    }).cause,
    'auth_expired',
  )

  for (const rel of [
    'src/features/bots/bot-executors.css',
    'src/features/chat/chat-ext.css',
    'src/features/orca-chat/orca-chat.css',
    'src/styles/ui.css',
    'src/pages/settings/settings.css',
    'src/pages/chat/phone-chat.css',
    'src/components/mcp/mcp.css',
    'src/pages/sources/sources.css',
  ]) {
    const css = readFileSync(resolve(here, '..', rel), 'utf8')
    assert.ok(css.includes('overflow-wrap: anywhere'), `${rel} must guard long unbroken strings with overflow-wrap: anywhere`)
  }
})

test('Scheme D Circuit Breaker rollout: composer-docked amber capsule, upward diagnostics, inline confirm/copy, unified timeline notice, and friendly ACP resume fallback', async () => {
  const bannerSrc = readFileSync(resolve(here, '..', 'src/features/bots/BotCircuitBreakerBanner.tsx'), 'utf8')
  const bannerCss = readFileSync(resolve(here, '..', 'src/features/bots/bot-executors.css'), 'utf8')
  const chatSrc = readFileSync(resolve(here, '..', 'src/pages/chat/index.tsx'), 'utf8')
  const agentsSrc = readFileSync(resolve(here, '..', 'src/pages/settings/Agents.tsx'), 'utf8')
  const transcriptSrc = readFileSync(resolve(here, '..', 'src/features/orca-chat/OrcaTranscript.tsx'), 'utf8')
  const chatExtCss = readFileSync(resolve(here, '..', 'src/features/chat/chat-ext.css'), 'utf8')

  // 1. BotCircuitBreakerBanner implements Scheme D dock/inline placements, upward drawer, inline confirm, copy & error feedback
  assert.ok(bannerSrc.includes("placement?: 'dock' | 'inline'"))
  assert.ok(bannerSrc.includes("isDock ? 'is-above' : 'is-below'"))
  assert.ok(bannerSrc.includes('data-testid="bot-circuit-fallback-confirm"'))
  assert.ok(bannerSrc.includes('data-testid="bot-circuit-fallback-confirm-btn"'))
  assert.ok(bannerSrc.includes('data-testid="bot-circuit-fallback-cancel-btn"'))
  assert.ok(bannerSrc.includes('data-testid="bot-circuit-copy-btn"'))
  assert.ok(bannerSrc.includes('data-testid="bot-circuit-inline-error"'))
  assert.ok(bannerSrc.includes('data-testid="bot-circuit-executors-btn"'))
  assert.ok(!bannerSrc.includes('variant="primary"'), 'Scheme D must not use heavy solid-black primary Button slab')

  // 2. Chat mounts Scheme D in .chat-bottom-dock (zero top banner above <Transcript>) + quiet amber header dot
  const transcriptPos = chatSrc.indexOf('<Transcript ')
  const bottomDockPos = chatSrc.indexOf('className="chat-bottom-dock"')
  const dockElUsePos = chatSrc.indexOf('{botBreakerDockEl}')
  assert.ok(transcriptPos > 0 && bottomDockPos > transcriptPos, 'chat-bottom-dock sits below Transcript')
  assert.ok(dockElUsePos > bottomDockPos, 'botBreakerDockEl is mounted inside chat-bottom-dock, not above Transcript')
  assert.ok(chatSrc.includes('placement="dock"'), 'chat mounts BotCircuitBreakerBanner in dock placement')
  assert.ok(chatSrc.includes('data-testid="chat-float-pill-breaker-dot"'), 'desktop header shows quiet amber pause dot when breaker is open')

  // 3. Settings > Agents aligns breaker status pill to protective amber (`warn`) instead of loud `danger`
  assert.ok(!agentsSrc.includes('<Pill tone="danger">{t(\'settings.botExec.badge.breakerOpen\')}</Pill>'))
  assert.ok(agentsSrc.includes('<Pill tone="warn">{t(\'settings.botExec.badge.breakerOpen\')}</Pill>'))

  // 4. CSS uses protective amber tokens + mobile / keyboard-open bounded drawer caps
  assert.ok(bannerCss.includes('.bot-breaker-banner.is-dock'))
  assert.ok(bannerCss.includes('.bot-breaker-drawer.is-above'))
  assert.ok(bannerCss.includes('.app-phone.kb-open .bot-breaker-banner.is-dock .bot-breaker-drawer'))
  assert.ok(chatExtCss.includes('.cx-notice.is-breaker') && chatExtCss.includes('--cx-cb-bg:'))

  // 5. OrcaTranscript inline breaker notice uses calm amber (not .is-error) and handles all cause buckets
  assert.ok(transcriptSrc.includes('className="cx-notice is-breaker"'))
  assert.ok(transcriptSrc.includes("diag.cause === 'auth_expired'"))
  assert.ok(transcriptSrc.includes("diag.cause === 'device_offline'"))
  assert.ok(transcriptSrc.includes("diag.cause === 'runtime_exited'"))

  // 6. Runtime helper checks: diagnostics copy payload & friendly ACP resume fallback formatting
  const webDir = resolve(here, '..')
  const cacheRoot = join(webDir, 'node_modules', '.cache', 'bot-executors-ui-test')
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'scheme-d-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: {
        contents: `
          export { formatFriendlyNotice } from './src/features/chat/wikilinks'
          export { default as zhChat } from './src/i18n/zh/chat'
          export { default as enChat } from './src/i18n/en/chat'
        `,
        resolveDir: webDir,
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
    })
    const mod = await import(pathToFileURL(outfile).href) as {
      formatFriendlyNotice: (t: (k: string) => string, code?: string, text?: string) => { text: string; isFriendly: boolean } | undefined
      zhChat: Record<string, string>
      enChat: Record<string, string>
    }

    const diag = parseCircuitBreakerDiagnostics({
      breaker: {
        open: true,
        code: 'E_BOT_CIRCUIT_OPEN',
        causeCode: 'E_MCP_ERROR',
        reason: 'drift detected: missing_tools:session_list,project_dispatch; mcp_server_errors:anywhere: ECONNREFUSED 127.0.0.1:41901',
        receiptId: 'inj_H0oPPodQlukuUgT4',
        triggeredAt: 1_767_000_000_000,
      },
    })
    const copied = buildCircuitBreakerDiagnosticsText({
      bot: { name: 'opsd-shift 管家', executorKind: 'acp', executorEngine: 'antigravity', hostDeviceId: 'dev_mac' },
      breaker: {
        open: true,
        code: 'E_BOT_CIRCUIT_OPEN',
        causeCode: 'E_MCP_ERROR',
        reason: 'mcp error',
        receiptId: 'inj_H0oPPodQlukuUgT4',
        triggeredAt: 1_767_000_000_000,
      },
      diag,
      headline: 'MCP 连接异常',
    })
    assert.ok(copied.includes('Bot: opsd-shift 管家'))
    assert.ok(copied.includes('Code: E_BOT_CIRCUIT_OPEN (E_MCP_ERROR)'))
    assert.ok(copied.includes('Receipt: inj_H0oPPodQlukuUgT4'))
    assert.ok(copied.includes('Missing Tools: session_list, project_dispatch'))
    assert.ok(copied.includes('MCP Errors: anywhere: ECONNREFUSED 127.0.0.1:41901'))

    const tZh = (k: string) => mod.zhChat[k] ?? k
    const tEn = (k: string) => mod.enChat[k] ?? k
    const rawAcpErr = 'Could not resume ACP session 240570a5-38da-4e45-9f63-aadcdae0e5a1; started a fresh session instead (Session not found: 240570a5-38da-4e45-9f63-aadcdae0e5a1 belongs to another app (app data dir mismatch))'
    const resZh = mod.formatFriendlyNotice(tZh, 'E_ACP_RESUME_FALLBACK', rawAcpErr)
    const resEn = mod.formatFriendlyNotice(tEn, 'E_ACP_RESUME_FALLBACK', rawAcpErr)
    const resRawTextOnly = mod.formatFriendlyNotice(tZh, undefined, rawAcpErr)
    const resCodexRawOnly = mod.formatFriendlyNotice(tZh, undefined, 'Could not resume thread thr_123; started a fresh thread (not found)')
    assert.equal(resZh?.isFriendly, true)
    assert.ok(resZh?.text.includes('自动开启新会话'))
    assert.ok(!resZh?.text.includes('belongs to another app'))
    assert.equal(resEn?.isFriendly, true)
    assert.ok(resEn?.text.includes('fresh session'))
    assert.equal(resRawTextOnly?.text, resZh?.text)
    assert.equal(resCodexRawOnly?.text, resZh?.text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Scheme D adversarial review regressions: redaction, Escape isolation, copy failure fallback, cross-bot guards, layout alignment, and resume-fallback details', () => {
  const bannerSrc = readFileSync(resolve(here, '..', 'src/features/bots/BotCircuitBreakerBanner.tsx'), 'utf8')
  const bannerCss = readFileSync(resolve(here, '..', 'src/features/bots/bot-executors.css'), 'utf8')
  const chatSrc = readFileSync(resolve(here, '..', 'src/pages/chat/index.tsx'), 'utf8')
  const dailySrc = readFileSync(resolve(here, '..', 'src/pages/settings/DailyDigest.tsx'), 'utf8')
  const transcriptSrc = readFileSync(resolve(here, '..', 'src/features/orca-chat/OrcaTranscript.tsx'), 'utf8')
  const chatExtCss = readFileSync(resolve(here, '..', 'src/features/chat/chat-ext.css'), 'utf8')

  // 1. Privacy & Sanitization: redacts tokens, keys, JWTs, URL creds, query secrets, and OS user paths
  // while preserving error codes, localhost ports, receipt IDs, and relative ~/.anywhereai paths
  const sensitiveSample = [
    'Authorization: Bearer tok_sess_secret1234567890',
    'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.signature1234567890',
    'https://alice:hunter2@hub.example.com/mcp?token=abc999xyz&api_key=sk-ant-api03-secretkey1234567890&ok=1',
    'OPENAI_API_KEY=sk-proj-verysecret1234567890abcdef',
    'E_UNAUTHENTICATED: API_KEY_INVALID',
    'ECONNREFUSED 127.0.0.1:41901',
    'app data dir /Users/alice/.anywhereai/node/bot-executors/bot_1',
    'win path C:\\Users\\bob\\.anywhereai\\node',
    'linux path /home/carol/.config/agy',
  ].join(' ; ')
  const clean = sanitizeCircuitBreakerText(sensitiveSample)
  assert.ok(!clean.includes('tok_sess_secret1234567890'), 'session token must be redacted')
  assert.ok(!clean.includes('eyJhbGciOiJIUzI1NiJ9'), 'JWT must be redacted')
  assert.ok(!clean.includes('alice:hunter2'), 'URL userinfo must be redacted')
  assert.ok(!clean.includes('abc999xyz'), 'URL query token must be redacted')
  assert.ok(!clean.includes('sk-ant-api03-secretkey1234567890'), 'Anthropic key must be redacted')
  assert.ok(!clean.includes('sk-proj-verysecret1234567890abcdef'), 'OpenAI key must be redacted')
  assert.ok(!clean.includes('/Users/alice/'), 'macOS username must be redacted')
  assert.ok(!clean.includes('C:\\Users\\bob\\'), 'Windows username must be redacted')
  assert.ok(!clean.includes('/home/carol/'), 'Linux username must be redacted')
  assert.ok(clean.includes('E_UNAUTHENTICATED: API_KEY_INVALID'), 'error code API_KEY_INVALID must stay intact')
  assert.ok(clean.includes('ECONNREFUSED 127.0.0.1:41901'), 'localhost port must stay intact')
  assert.ok(clean.includes('~/.anywhereai/node/bot-executors/bot_1'), 'relative ~/.anywhereai path must stay intact')
  assert.ok(clean.includes('~\\.anywhereai\\node'), 'Windows relative ~\\ path must stay intact')
  assert.ok(clean.includes('~/.config/agy'), 'Linux relative ~/.config path must stay intact')

  // parseCircuitBreakerDiagnostics classifies cause BEFORE redaction and deduplicates redacted MCP errors
  const diagRedacted = parseCircuitBreakerDiagnostics({
    breaker: {
      open: true,
      code: 'E_BOT_CIRCUIT_OPEN',
      reason: 'drift detected: mcp_server_errors:anywhere: HTTP 401 E_TOKEN_REVOKED Authorization: Bearer tok_sess_11111111111111; anywhere: HTTP 401 E_TOKEN_REVOKED Authorization: Bearer tok_sess_22222222222222',
      receiptId: 'inj_H0oPPodQlukuUgT4',
      triggeredAt: Date.now(),
    },
  })
  assert.equal(diagRedacted.cause, 'token_revoked')
  assert.equal(diagRedacted.mcpServerErrors.length, 1, 'identical errors after token redaction must deduplicate')
  assert.ok(!diagRedacted.mcpServerErrors[0]!.includes('tok_sess_'))
  assert.ok(!diagRedacted.rawDetail!.includes('tok_sess_'))

  const copiedRedacted = buildCircuitBreakerDiagnosticsText({
    bot: { name: 'opsd-shift', executorKind: 'acp', executorEngine: 'antigravity', hostDeviceId: 'dev_1' },
    breaker: {
      open: true,
      code: 'E_BOT_CIRCUIT_OPEN',
      reason: 'Bearer sk-ant-api03-abcdefghijklmnopqrstuv at /Users/alice/.anywhereai/node',
      receiptId: 'inj_H0oPPodQlukuUgT4',
      triggeredAt: Date.now(),
    },
    diag: diagRedacted,
    headline: 'Error at /Users/alice/.anywhereai/node',
  })
  assert.ok(copiedRedacted.includes('Receipt: inj_H0oPPodQlukuUgT4'), 'receipt ID must remain intact')
  assert.ok(!copiedRedacted.includes('/Users/alice/'), 'OS username must not leak into copied payload')
  assert.ok(!copiedRedacted.includes('sk-ant-api03-'), 'API key must not leak into copied payload')

  // 2. State machine & interaction hardening in BotCircuitBreakerBanner + Chat
  assert.ok(bannerSrc.includes('busyRef.current'), 'synchronous ref guard prevents double-click re-entry')
  assert.ok(bannerSrc.includes('actionGenRef.current'), 'generation counter prevents cross-bot stale async updates')
  assert.ok(bannerSrc.includes('clearCopyTimer()'), 'copy timeout is cleared on bot switch and unmount')
  assert.ok(bannerSrc.includes("setCopyState('failed')"), 'clipboard failure surfaces explicit fallback feedback')
  assert.ok(bannerSrc.includes("t('settings.botExec.breaker.copyFailed')"), 'clipboard failure shows localized toast')
  assert.ok(bannerSrc.includes("document.addEventListener('keydown', onKey, true)"), 'capture-phase Escape avoids dismissing outer Overlay or stopping chat')
  assert.ok(bannerSrc.includes('e.stopImmediatePropagation()') && bannerSrc.includes('isImeEvent(e)'))
  assert.ok(bannerSrc.includes("aria-label={t('settings.botExec.fallback.confirmAria')}"), 'role="region" has accessible name')
  assert.ok(bannerSrc.includes('aria-controls={confirmFallback ? confirmId : undefined}'))
  assert.ok(bannerSrc.includes('className="bot-breaker-drawer-scroll"'), 'drawer body scrolls independently while copy footer stays pinned')
  assert.ok(chatSrc.includes('key={liveBotReg.id}') && chatSrc.includes('cur.id !== updated.id'), 'Chat prevents cross-bot liveBotReg overwrite')

  // 3. Layout alignment, phone breathing margin, WKWebView focus fallback, and pinned footer CSS
  assert.ok(bannerCss.includes('width: min(calc(100% - 2 * var(--s5, 20px)), 780px);'), 'desktop dock capsule aligns with 780px composer track')
  assert.ok(bannerCss.includes('margin: 6px 10px 6px;'), 'phone dock capsule reserves top breathing gap above transcript edge')
  assert.ok(bannerCss.includes('.app-phone .chat-bottom-dock:has(.chat-input:focus) .bot-breaker-banner.is-dock'), 'WKWebView focus fallback caps dock height')
  assert.ok(bannerCss.includes('@media (max-height: 680px)'), 'short desktop viewports cap dock capsule height')
  assert.ok(bannerCss.includes('.bot-breaker-copy-btn.is-failed'))

  // 4. Transcript chevron indicator, resume-fallback collapsible troubleshooting details, and DailyDigest warn pill
  assert.ok(transcriptSrc.includes('data-testid="transcript-resume-fallback-details"'), 'E_ACP_RESUME_FALLBACK retains sanitized troubleshooting detail in collapsible disclosure')
  assert.ok(transcriptSrc.includes('cx-notice-details-chev'), 'transcript disclosure summary renders visible chevron indicator')
  assert.ok(chatExtCss.includes('.cx-notice-details[open] > summary .cx-notice-details-chev'))
  assert.ok(dailySrc.includes('<Pill tone="warn">{t(\'settings.botExec.badge.breakerOpen\')}</Pill>'), 'DailyDigest displays matching warn breaker badge')
})
