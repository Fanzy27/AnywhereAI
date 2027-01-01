import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AgentScanParamsSchema,
  AgentScanResultSchema,
  AgentSetEnabledParamsSchema,
  AgentSetEnabledResultSchema,
  DEFAULT_BOT_EXECUTION_MODE,
  METHODS,
  BATCH3_ENABLED_CLI_EXECUTORS,
  BOT_MEMORY_ALL_TOOLS,
  BotCircuitBreakerStateSchema,
  BotExecutorAuthSummarySchema,
  BotRegistryRecordSchema,
  BotSwitchModeRequestSchema,
  BotSwitchModeResultSchema,
  CapabilityParityReportSchema,
  classifyFailure,
  DeliverParamsSchema,
  DeliverResultSchema,
  ENABLED_ACP_BOT_EXECUTORS,
  EXTERNAL_BOT_ALLOWED_ROLES,
  EXTERNAL_BOT_LIFECYCLE_TOOLS,
  EXTERNAL_BOT_LOCKED_ROLES,
  ExternalBotConnectorViewSchema,
  ExternalBotJobViewSchema,
  ExecutorCapabilityDeclarationSchema,
  httpStatusOf,
  InjectionAckSchema,
  InjectionDriftReportSchema,
  isEnabledAcpBotExecutor,
  isExternalBotRoleAllowed,
  PreTurnInjectionBundleSchema,
  PreTurnInjectionRequestSchema,
  redact,
  SessionOpenParamsSchema,
  StreamMsgSchema,
} from '../src/index.ts'

describe('bot-registry protocol contracts', () => {
  test('default execution mode is server and capability error codes map to 422/409', () => {
    assert.equal(DEFAULT_BOT_EXECUTION_MODE, 'server')
    assert.equal(httpStatusOf('E_CAPABILITY_UNSUPPORTED'), 422)
    assert.equal(httpStatusOf('E_CAPABILITY_DEGRADED'), 409)
  })

  test('BotRegistryRecordSchema and CapabilityParityReportSchema validate canonical shapes', () => {
    const declared = ExecutorCapabilityDeclarationSchema.parse({
      mcpClient: true,
      serverDocsApi: true,
      localVaultMirror: false,
      preTurnHook: 'prompt_envelope',
      wakeTransport: 'unified_queue',
      noReplySuppression: 'hub_filter',
      interactiveAsk: 'inbox_card',
      offlineCapable: false,
    })
    assert.equal(declared.mcpClient, true)

    const parity = CapabilityParityReportSchema.parse({
      status: 'full',
      botKind: 'custom',
      executionMode: 'local',
      executorKind: 'local-cli',
      requiredMet: true,
      offlineCapable: false,
      items: [
        { capability: 'session_inspect', level: 'native', available: true, required: true, via: 'mcp:/api/v1/mcp' },
        { capability: 'memory_read_write', level: 'native', available: true, required: true, via: 'server_api' },
        { capability: 'pre_turn_injection', level: 'prompt_compensated', available: true, required: true, via: 'hub_prompt_envelope', promptCompensated: true },
      ],
      rejectedReasons: [],
      degradedReasons: [],
      promptCompensatedBehaviors: ['pre_turn_context_envelope', 'no_reply_convention_prompt'],
      evaluatedAt: Date.now(),
    })
    assert.equal(parity.status, 'full')

    const record = BotRegistryRecordSchema.parse({
      id: 'bot_alpha',
      kind: 'custom',
      name: 'Alpha Bot',
      role: 'Researcher',
      status: 'active',
      permissionProfile: {
        role: 'custom',
        allowedTools: ['session_list', 'review_request'],
        vaultWriteScope: {
          mode: 'self_only',
          ownPrefix: 'bots/bot_alpha/',
          canEditOrg: false,
        },
        canEditOrg: false,
        canAccessMcpRelay: true,
        readOnly: false,
      },
      memoryPath: 'bots/bot_alpha/memory',
      profilePath: 'bots/bot_alpha/profile',
      memoryScope: 'own_and_shared',
      reportsTo: 'chief',
      executionMode: 'server',
      executorKind: 'dsh-builtin',
      hostDeviceId: 'dev_srv',
      hostAgentId: 'bot_alpha',
      primarySessionId: 'ses_bot_alpha',
      declaredCapabilities: declared,
      capabilityStatus: 'full',
      capabilityReport: parity,
      version: 1,
      createdAt: 1000,
      updatedAt: 1000,
    })
    assert.equal(record.executionMode, 'server')
    assert.equal(record.permissionProfile.canEditOrg, false)
  })

  test('PreTurnInjectionRequest/Bundle/Ack/Drift and SwitchMode schemas validate cleanly', () => {
    const req = PreTurnInjectionRequestSchema.parse({
      sessionId: 'ses_1',
      turn: 1,
      clientState: { sectionHashes: { board: 'abc' } },
    })
    assert.equal(req.sessionId, 'ses_1')

    const parityDegraded = {
      status: 'degraded' as const,
      botKind: 'custom' as const,
      executionMode: 'server' as const,
      executorKind: 'external-mcp' as const,
      requiredMet: true,
      offlineCapable: false,
      items: [{ capability: 'wake_delivery' as const, level: 'degraded' as const, available: true, required: true, via: 'polling' }],
      rejectedReasons: [],
      degradedReasons: ['wake_delivery: pull-only wake polling'],
      promptCompensatedBehaviors: ['no_reply_convention_prompt'],
      evaluatedAt: 1000,
    }

    const bundle = PreTurnInjectionBundleSchema.parse({
      receiptId: 'inj_1',
      botId: 'bot_alpha',
      botKind: 'custom',
      sessionId: 'ses_1',
      turn: 1,
      executionMode: 'server',
      executorKind: 'external-mcp',
      issuedAt: 1000,
      bundleHash: '12345678abcd',
      contract: { version: 'v1', hash: '87654321dcba', changed: true, text: 'contract body' },
      contextDeltas: [
        { kind: 'time', sourceKind: 'anywhere-time', hash: '11111111aaaa', text: '[当前时间] ...', changed: true },
        { kind: 'memory', sourceKind: 'anywhere-memory', hash: '22222222bbbb', text: '## Memory', changed: true },
      ],
      skippedSections: ['board'],
      toolSurface: {
        hash: '33333333cccc',
        mcpEndpoint: '/api/v1/mcp',
        memoryEndpoint: '/api/v1/bots/bot_alpha/memory',
        docsEndpoint: '/api/v1/bots/bot_alpha/docs',
        allowedTools: ['session_list', 'review_request'],
        docWriteScope: { mode: 'self_only', ownPrefix: 'bots/bot_alpha/', canEditOrg: false },
        serverDocApiAvailable: true,
        externalMcpServers: [],
      },
      capabilityParity: parityDegraded,
      conventions: {
        noReplyToken: '[NO_REPLY]',
        silentAbsorb: true,
        cardRulesRequired: true,
        memoryPath: 'bots/bot_alpha/memory',
        orgDocReadOnly: true,
      },
    })
    assert.equal(bundle.contextDeltas.length, 2)

    const ack = InjectionAckSchema.parse({
      receiptId: 'inj_1',
      appliedBundleHash: '12345678abcd',
      appliedContractHash: '87654321dcba',
      appliedSections: ['time', 'memory'],
      mountedTools: ['session_list', 'review_request'],
    })
    assert.equal(ack.receiptId, 'inj_1')

    const drift = InjectionDriftReportSchema.parse({
      ok: true,
      receiptId: 'inj_1',
      botId: 'bot_alpha',
      driftDetected: true,
      contractDrift: false,
      bundleDrift: false,
      missingSections: [],
      missingTools: [],
      unauthorizedExtraTools: ['chief_board'],
      summary: 'unauthorized extra tool chief_board',
      ackedAt: 1001,
    })
    assert.equal(drift.driftDetected, true)

    const swReq = BotSwitchModeRequestSchema.parse({
      executionMode: 'local',
      executorKind: 'local-cli',
      targetDeviceId: 'dev_laptop',
      targetAgentId: 'claude-cli',
    })
    assert.equal(swReq.executionMode, 'local')

    const swRes = BotSwitchModeResultSchema.parse({
      switchId: 'bsw_1',
      bot: {
        id: 'bot_alpha',
        kind: 'custom',
        name: 'Alpha Bot',
        status: 'active',
        permissionProfile: {
          role: 'custom',
          allowedTools: ['session_list'],
          vaultWriteScope: { mode: 'self_only', ownPrefix: 'bots/bot_alpha/', canEditOrg: false },
          canEditOrg: false,
          canAccessMcpRelay: true,
          readOnly: false,
        },
        memoryPath: 'bots/bot_alpha/memory',
        profilePath: 'bots/bot_alpha/profile',
        memoryScope: 'own_and_shared',
        reportsTo: 'chief',
        executionMode: 'local',
        executorKind: 'local-cli',
        hostDeviceId: 'dev_laptop',
        hostAgentId: 'claude-cli',
        primarySessionId: 'ses_1',
        declaredCapabilities: {
          mcpClient: true,
          serverDocsApi: true,
          localVaultMirror: false,
          preTurnHook: 'prompt_envelope',
          wakeTransport: 'unified_queue',
          noReplySuppression: 'hub_filter',
          interactiveAsk: 'inbox_card',
          offlineCapable: false,
        },
        capabilityStatus: 'full',
        capabilityReport: {
          status: 'full',
          botKind: 'custom',
          executionMode: 'local',
          executorKind: 'local-cli',
          requiredMet: true,
          offlineCapable: false,
          items: [],
          rejectedReasons: [],
          degradedReasons: [],
          promptCompensatedBehaviors: [],
          evaluatedAt: 1000,
        },
        version: 2,
        createdAt: 1000,
        updatedAt: 2000,
      },
      sessionId: 'ses_1',
      sessionRebound: true,
      preserved: {
        lastSeq: 12,
        turnCount: 3,
        queueCount: 2,
        openAcceptancesCount: 1,
        pendingWakesCount: 1,
        memoryPath: 'bots/bot_alpha/memory',
      },
      queueReplayed: 2,
      queuePendingOffline: 0,
      capabilityParity: {
        status: 'full',
        botKind: 'custom',
        executionMode: 'local',
        executorKind: 'local-cli',
        requiredMet: true,
        offlineCapable: false,
        items: [],
        rejectedReasons: [],
        degradedReasons: [],
        promptCompensatedBehaviors: [],
        evaluatedAt: 2000,
      },
    })
    assert.equal(swRes.preserved.openAcceptancesCount, 1)
  })

  test('DeliverParams.contextEnvelope, DeliverResult.injectionAck, and bot_registry_updated stream frame parse', () => {
    const dp = DeliverParamsSchema.parse({
      sessionId: 'ses_1',
      inputId: '11111111-1111-4111-8111-111111111111',
      text: 'hello',
      contextEnvelope: {
        receiptId: 'inj_1',
        botId: 'bot_alpha',
        bundleHash: 'bh',
        contractHash: 'ch',
        sections: [{ kind: 'time', sourceKind: 'anywhere-time', text: '[当前时间] now' }],
        expectedTools: ['session_list'],
      },
    })
    assert.equal(dp.contextEnvelope?.sections.length, 1)

    const dr = DeliverResultSchema.parse({
      sessionId: 'ses_1',
      inputId: '11111111-1111-4111-8111-111111111111',
      landed: 'prompt',
      queued: false,
      injectionAck: {
        receiptId: 'inj_1',
        appliedBundleHash: 'bh',
        appliedContractHash: 'ch',
        appliedSections: ['time'],
        mountedTools: ['session_list'],
      },
    })
    assert.equal(dr.injectionAck?.receiptId, 'inj_1')

    const sm = StreamMsgSchema.parse({
      type: 'bot_registry_updated',
      botId: 'bot_alpha',
      action: 'switched',
      executionMode: 'local',
      executorEngine: 'claude',
      at: 1000,
    })
    assert.equal(sm.type, 'bot_registry_updated')

    const cbMsg = StreamMsgSchema.parse({
      type: 'bot_circuit_breaker',
      botId: 'bot_alpha',
      open: true,
      code: 'E_BOT_CIRCUIT_OPEN',
      reason: 'missing tools: review_request',
      receiptId: 'inj_1',
      at: 1001,
    })
    assert.equal(cbMsg.type, 'bot_circuit_breaker')
  })

  test('Batch 3 schemas: enabled CLI allowlist, circuit breaker, executor auth summary, botRuntime redaction', () => {
    assert.deepEqual([...BATCH3_ENABLED_CLI_EXECUTORS], ['claude', 'codex'])
    assert.deepEqual([...BOT_MEMORY_ALL_TOOLS], ['memory_read', 'doc_list', 'doc_read', 'memory_write', 'doc_write'])
    assert.equal(httpStatusOf('E_BOT_CIRCUIT_OPEN'), 409)
    assert.equal(httpStatusOf('E_EXECUTOR_NOT_ENABLED'), 422)

    const cb = BotCircuitBreakerStateSchema.parse({
      open: true,
      code: 'E_BOT_CIRCUIT_OPEN',
      reason: 'runtime MCP tool loss',
      triggeredAt: 1000,
      missingTools: ['review_request'],
      missingMemoryTools: ['memory_write'],
      fallbackAvailable: true,
    })
    assert.equal(cb.open, true)

    const authSum = BotExecutorAuthSummarySchema.parse({
      configured: true,
      engine: 'claude',
      mode: 'api_key',
      baseUrl: 'https://api.example.test',
      keyHint: 'sk-a...9999',
      updatedAt: 1000,
    })
    assert.equal(authSum.configured, true)

    const openParams = SessionOpenParamsSchema.parse({
      agentId: 'claude',
      mode: 'new',
      botRuntime: {
        botId: 'bot_alpha',
        botKind: 'custom',
        executorEngine: 'claude',
        botToken: 'aat_secret_bot_token',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_alpha/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
        isolated: true,
        strictMcp: true,
        providerAuth: {
          apiKey: 'sk-ant-secret-key',
          authToken: 'tok-secret-auth',
          baseUrl: 'http://127.0.0.1:9999',
        },
      },
    })
    const safe = redact(openParams) as any
    assert.equal(safe.botRuntime.botToken, '[redacted]')
    assert.equal(safe.botRuntime.providerAuth.apiKey, '[redacted]')
    assert.equal(safe.botRuntime.providerAuth.authToken, '[redacted]')
  })

  test('Batch 3 External Bot schemas: role allowlist/lock, routine_webhook transport, connector/job views, and secret redaction', () => {
    assert.deepEqual([...EXTERNAL_BOT_ALLOWED_ROLES], ['chief', 'project', 'custom', 'external'])
    assert.deepEqual([...EXTERNAL_BOT_LOCKED_ROLES], ['monitor', 'reporter'])
    assert.equal(isExternalBotRoleAllowed('chief'), true)
    assert.equal(isExternalBotRoleAllowed('project'), true)
    assert.equal(isExternalBotRoleAllowed('custom'), true)
    assert.equal(isExternalBotRoleAllowed('external'), true)
    assert.equal(isExternalBotRoleAllowed('monitor'), false)
    assert.equal(isExternalBotRoleAllowed('reporter'), false)
    assert.deepEqual([...EXTERNAL_BOT_LIFECYCLE_TOOLS], [
      'external_task_claim',
      'external_task_heartbeat',
      'external_task_complete',
      'external_task_fail',
    ])
    assert.equal(httpStatusOf('E_EXTERNAL_ROLE_LOCKED'), 422)
    assert.equal(httpStatusOf('E_EXTERNAL_WAKE_FAILED'), 502)
    assert.equal(httpStatusOf('E_EXTERNAL_WAKE_TIMEOUT'), 504)

    const decl = ExecutorCapabilityDeclarationSchema.parse({
      mcpClient: true,
      serverDocsApi: true,
      localVaultMirror: false,
      preTurnHook: 'prompt_envelope',
      wakeTransport: 'routine_webhook',
      webhookConfigured: true,
      callbackReachable: true,
      callbackVerified: true,
      noReplySuppression: 'hub_filter',
      interactiveAsk: 'inbox_card',
      offlineCapable: true,
      executorEngine: 'external',
      memoryMcpClient: true,
      isolatedRuntime: true,
      authReady: true,
    })
    assert.equal(decl.wakeTransport, 'routine_webhook')
    assert.equal(decl.webhookConfigured, true)

    const conn = ExternalBotConnectorViewSchema.parse({
      botId: 'ext_grok_1',
      provider: 'grok_bot',
      triggerUrl: 'https://hooks.example.test/routine/123',
      triggerMethod: 'POST',
      triggerPayloadMode: 'anywhere_wake_v1',
      triggerAuth: { configured: true, scheme: 'bearer', keyHint: 'grk_...9999', updatedAt: 1000 },
      mcpCallbackUrl: 'https://hub.example.test',
      mcpEndpoints: {
        externalMcpUrl: 'https://hub.example.test/api/v1/bots/ext_grok_1/external/mcp',
        hubMcpUrl: 'https://hub.example.test/api/v1/mcp',
        memoryMcpUrl: 'https://hub.example.test/api/v1/bots/ext_grok_1/mcp',
      },
      mcpToken: { active: true, tokenId: 'tok_ext_1', prefix: 'aat_abcd', issuedAt: 1000, revokedAt: null },
      wakeTimeoutMs: 15_000,
      callbackTimeoutMs: 120_000,
      executionTimeoutMs: 300_000,
      maxRetries: 3,
      baseBackoffMs: 5_000,
      consecutiveFailures: 0,
      lastWakeState: 'idle',
      createdAt: 1000,
      updatedAt: 1000,
    })
    assert.equal(conn.provider, 'grok_bot')

    const job = ExternalBotJobViewSchema.parse({
      id: 'extjob_1',
      botId: 'ext_grok_1',
      sessionId: 'ses_ext_1',
      sourceKind: 'user_message',
      promptPreview: 'Check server status',
      status: 'accepted_awaiting_callback',
      attempts: 1,
      maxAttempts: 4,
      lastHttpStatus: 202,
      webhookAcceptedAt: 1010,
      callbackDeadlineAt: 121010,
      createdAt: 1000,
      updatedAt: 1010,
    })
    assert.equal(job.status, 'accepted_awaiting_callback')

    const scrubbed = redact({ callbackToken: 'aat_secret_1234', webhookSecret: 'whsec_9999', triggerSecret: 'ts_8888' }) as any
    assert.equal(scrubbed.callbackToken, '[redacted]')
    assert.equal(scrubbed.webhookSecret, '[redacted]')
    assert.equal(scrubbed.triggerSecret, '[redacted]')
  })

  test('Verified ACP Bot executor allowlist, antigravity botRuntime/auth schemas, and auth failure classification', () => {
    assert.deepEqual([...ENABLED_ACP_BOT_EXECUTORS], ['antigravity'])
    assert.equal(isEnabledAcpBotExecutor('antigravity'), true)
    assert.equal(isEnabledAcpBotExecutor('cursor'), false)
    assert.equal(isEnabledAcpBotExecutor('gemini'), false)
    assert.equal(isEnabledAcpBotExecutor('other'), false)
    assert.equal(isEnabledAcpBotExecutor(undefined), false)

    const agyAuth = BotExecutorAuthSummarySchema.parse({
      configured: true,
      engine: 'antigravity',
      mode: 'api_key',
      keyHint: 'AIza...9999',
      updatedAt: 1000,
    })
    assert.equal(agyAuth.engine, 'antigravity')

    const agyOpen = SessionOpenParamsSchema.parse({
      agentId: 'antigravity',
      mode: 'new',
      botRuntime: {
        botId: 'bot_agy_1',
        botKind: 'project',
        executorEngine: 'antigravity',
        botToken: 'aat_secret_agy_bot_token',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_agy_1/mcp',
        expectedTools: ['session_list', 'review_request'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
        isolated: true,
        strictMcp: true,
        providerAuth: { apiKey: 'AIzaSecretAgyKey123456' },
      },
    })
    const safe = redact(agyOpen) as any
    assert.equal(safe.botRuntime.botToken, '[redacted]')
    assert.equal(safe.botRuntime.providerAuth.apiKey, '[redacted]')

    assert.equal(classifyFailure('agent executor error: Error 400, Message: API key not valid., reason:API_KEY_INVALID'), 'auth')
    assert.equal(classifyFailure('UNAUTHENTICATED: token expired'), 'auth')
    assert.equal(classifyFailure('token revoked by user'), 'auth')
    assert.equal(classifyFailure('HTTP 403 Forbidden: model access denied'), 'auth')
    assert.equal(classifyFailure('Error (code 403): PERMISSION_DENIED'), 'auth')
  })

  test('Remote device CLI/ACP agent scan & set_enabled RPC contracts', () => {
    assert.equal(METHODS['node.agent.scan'].direction, 'hub_to_device')
    assert.equal(METHODS['node.agent.scan'].sideEffects, false)
    assert.equal(METHODS['node.agent.set_enabled'].direction, 'hub_to_device')
    assert.equal(METHODS['node.agent.set_enabled'].sideEffects, true)

    const scanReq = AgentScanParamsSchema.parse({ force: true, includeMissing: true })
    assert.equal(scanReq.force, true)

    const scanRes = AgentScanResultSchema.parse({
      agents: [
        {
          id: 'antigravity',
          name: 'Antigravity',
          command: 'agy',
          args: ['acp'],
          installed: true,
          path: '/usr/local/bin/agy',
          version: '1.5.28',
          selected: false,
          readiness: 'ready',
          configured: true,
          signedIn: 'yes',
          transport: 'acp',
        },
      ],
      enabledIds: [],
      cliHomeDir: '/var/lib/anywhereai-chief/home',
      scannedAt: Date.now(),
    })
    assert.equal(scanRes.agents[0]?.id, 'antigravity')

    const setReq = AgentSetEnabledParamsSchema.parse({ add: ['antigravity'] })
    assert.deepEqual(setReq.add, ['antigravity'])

    const setRes = AgentSetEnabledResultSchema.parse({
      enabledIds: ['antigravity'],
      addedIds: ['antigravity'],
      removedIds: [],
      agents: [{ ...scanRes.agents[0]!, selected: true }],
    })
    assert.deepEqual(setRes.enabledIds, ['antigravity'])
  })
})
