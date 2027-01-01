/**
 * Bot Tiering (`0109`), Authoritative Policy Compiler (`resolveEffectiveBotPolicy`),
 * `scoped_mcp_only` PATCH/switch, `defaultReportsTo: 'none'`, `ephemeral_worker`, and
 * Three-Way Prompt Governance (`composeBotTemplatePrompt`) Regression Suite.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { OFFICIAL_MONITOR_TEMPLATE_ID, OFFICIAL_REPORTER_TEMPLATE_ID, type PluginManifest } from '@anywhereai/protocol'
import { resolveEffectiveBotPolicy } from '../src/bots/policy.ts'
import { buildUnifiedRoleContract } from '../src/bots/contract.ts'
import { makeEnv, stopShared, TestDevice } from './helpers.ts'

after(async () => { await stopShared() })

const TPL_MANIFEST: PluginManifest = {
  id: 'community.tier-test',
  slug: 'tiertest',
  version: '1.0.0',
  pluginApiVersion: '1.0',
  displayName: { zh: '分级测试', en: 'Tier Test' },
  description: { zh: '测试模板', en: 'Test template' },
  author: { name: 'Tester' },
  license: 'Apache-2.0',
  engines: { anywhereai: '>=0.2.0-0' },
  runtime: { core: { kind: 'none' } },
  permissions: ['storage:kv', 'ai:inject:bots', 'bot:register'],
  contributes: {
    botTemplates: [
      {
        key: 'scoped-worker',
        defaultName: { zh: '受限插件工兵', en: 'Scoped Worker' },
        defaultRole: { zh: '插件工兵', en: 'Plugin Worker' },
        baseSystemPrompt: { zh: '模板基础规则：始终输出 JSON。', en: 'Base rule: output JSON.' },
        executionStance: 'scoped_mcp_only',
        nativeToolPolicy: 'deny_all',
        headless: true,
        allowExternalMcpRelay: false,
        cardinality: 'per_project',
        sessionMode: 'ephemeral_worker',
        defaultReportsTo: 'none',
        defaultToolGrants: { coreTools: ['session_list'] },
      },
      {
        key: 'writable-project-worker',
        defaultName: { zh: '可写项目工兵', en: 'Writable Project Worker' },
        defaultRole: { zh: '项目工兵', en: 'Project Worker' },
        baseSystemPrompt: { zh: '可写项目插件工兵。', en: 'Writable project plugin worker.' },
        executionStance: 'hands_on',
        nativeToolPolicy: 'project_scoped',
        headless: false,
        allowExternalMcpRelay: false,
        cardinality: 'per_project',
        sessionMode: 'persistent',
        defaultReportsTo: 'chief',
        defaultToolGrants: { coreTools: ['session_list'] },
      },
      {
        key: 'vault-mcp-worker',
        defaultName: { zh: '知识库工兵', en: 'Vault MCP Worker' },
        defaultRole: { zh: '知识库工兵', en: 'Vault MCP Worker' },
        baseSystemPrompt: { zh: '仅通过 Vault MCP 写入。', en: 'Write only via Vault MCP.' },
        executionStance: 'vault_mcp_only',
        nativeToolPolicy: 'deny_all',
        headless: true,
        allowExternalMcpRelay: false,
        cardinality: 'singleton',
        sessionMode: 'persistent',
        defaultReportsTo: 'chief',
        defaultToolGrants: { coreTools: ['session_list'] },
      },
    ],
  },
}

test('0109 backfill, 4-tier policy compiler, scoped_mcp_only PATCH, defaultReportsTo=none, ephemeral_worker, and composeBotTemplatePrompt', async () => {
  const env = await makeEnv()
  const pair = await env.pairDevice('tier-host')
  const dev = new TestDevice(env, pair.token, 'tier-host')
  dev.agents = [
    { id: 'chief', kind: 'super', name: 'Anywhere', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false, unifiedWakes: true }, withdraw: true, discover: false } },
  ]
  try {
    await dev.connect()

    // 1. Check 0109 backfilled built-in bots cleanly
    const chief = await env.hub.botRegistry!.getBot('chief')
    assert.equal(chief?.botTier, 'chief')
    assert.equal(chief?.uiVisibility, 'sidebar')
    assert.equal(chief?.sessionMode, 'persistent')

    const mon = await env.hub.botRegistry!.findBuiltinWorkerBot('monitor')
    const rep = await env.hub.botRegistry!.findBuiltinWorkerBot('reporter')
    assert.equal(mon?.botTier, 'plugin_worker')
    assert.equal(mon?.uiVisibility, 'worker_drawer')
    assert.equal(mon?.templateId, OFFICIAL_MONITOR_TEMPLATE_ID)
    assert.equal(rep?.botTier, 'plugin_worker')
    assert.equal(rep?.templateId, OFFICIAL_REPORTER_TEMPLATE_ID)

    // 2. Register community plugin + create per_project ephemeral_worker template Bot
    await env.hub.plugins.installPlugin({ manifest: TPL_MANIFEST, trustTier: 'community_local', enabled: true })

    const projRes = await env.http('POST', '/api/v1/projects', {
      body: { name: 'Alpha', slug: 'alpha', deviceId: pair.deviceId, rootPath: '/work/alpha' },
    })
    assert.equal(projRes.status, 201)
    const projectId = projRes.body.project.id as string

    const created = await env.http('POST', '/api/v1/bots/registry', {
      body: {
        kind: 'custom',
        name: 'Alpha Scoped Worker',
        templateId: 'community.tier-test:scoped-worker',
        projectId,
        executionMode: 'server',
        executorKind: 'dsh-builtin',
        hostDeviceId: pair.deviceId,
        hostAgentId: 'chief',
      },
    })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const bot = created.body.bot
    assert.equal(bot.botTier, 'plugin_worker')
    assert.equal(bot.uiVisibility, 'worker_drawer')
    assert.equal(bot.sessionMode, 'ephemeral_worker')
    assert.equal(bot.reportsTo, null, 'defaultReportsTo: none MUST stay null instead of forcing chief')
    assert.equal(bot.primarySessionId, null, 'ephemeral_worker MUST NOT eagerly create a permanent primary session')
    assert.equal(bot.executionStance, 'scoped_mcp_only')
    assert.equal(bot.permissionMode, 'read')
    assert.deepEqual(bot.allowedStances, ['scoped_mcp_only', 'readonly_mcp', 'vault_mcp_only'])
    assert.equal(bot.allowedStances.includes('hands_on'), false)
    assert.equal(bot.allowedStances.includes('delegate_only'), false)

    // 3. PATCH preserving `scoped_mcp_only` succeeds, while escalating stance or permissionMode fails with 403 E_FORBIDDEN!
    const okPatch = await env.http('PATCH', `/api/v1/bots/${bot.id}`, {
      body: { name: 'Alpha Scoped Worker v2', executionStance: 'scoped_mcp_only', followChiefConfig: true },
    })
    assert.equal(okPatch.status, 200, JSON.stringify(okPatch.body))
    assert.equal(okPatch.body.bot.name, 'Alpha Scoped Worker v2')
    assert.equal(okPatch.body.bot.executionStance, 'scoped_mcp_only')
    assert.equal(okPatch.body.bot.followChiefConfig, true, 'any plugin_worker may follow Chief config')

    const badStance = await env.http('PATCH', `/api/v1/bots/${bot.id}`, {
      body: { executionStance: 'hands_on' },
    })
    assert.equal(badStance.status, 403, `escalating plugin_worker stance must return 403: ${JSON.stringify(badStance.body)}`)

    const badPerm = await env.http('PATCH', `/api/v1/bots/${bot.id}`, {
      body: { permissionMode: 'full' },
    })
    assert.equal(badPerm.status, 403, `escalating deny_all worker permissionMode to full must return 403: ${JSON.stringify(badPerm.body)}`)

    // 4. Three-way prompt governance (`composeBotTemplatePrompt`) executes in policy & buildUnifiedRoleContract!
    await env.db.query(
      `UPDATE bots SET user_prompt_mode = 'append_rules', user_rules_text = '用户补充规则：使用中文总结。' WHERE id = $1`,
      [bot.id],
    )
    const freshAppend = (await env.hub.botRegistry!.getBot(bot.id))!
    const policyAppend = resolveEffectiveBotPolicy({ bot: freshAppend, plugins: env.hub.plugins })
    assert.match(policyAppend.effectiveInstructions, /模板基础规则/)
    assert.match(policyAppend.effectiveInstructions, /用户补充规则：使用中文总结/)
    const contractAppend = buildUnifiedRoleContract({ bot: freshAppend, diskless: true, plugins: env.hub.plugins })
    assert.match(contractAppend, /模板基础规则/)
    assert.match(contractAppend, /用户补充规则：使用中文总结/)

    await env.db.query(
      `UPDATE bots SET user_prompt_mode = 'fork_override', user_forked_prompt = '完全自定义覆盖提示词。' WHERE id = $1`,
      [bot.id],
    )
    const freshFork = (await env.hub.botRegistry!.getBot(bot.id))!
    const contractFork = buildUnifiedRoleContract({ bot: freshFork, diskless: true, plugins: env.hub.plugins })
    assert.match(contractFork, /完全自定义覆盖提示词/)
    assert.doesNotMatch(contractFork, /模板基础规则/)

    // 5. ADR-1 vault_only clamp in resolveEffectiveBotPolicy when anywhere.docs is disabled
    const projPolicy = resolveEffectiveBotPolicy({
      bot: { ...freshAppend, id: 'bot_proj', kind: 'project', templateId: null, executionStance: 'delegate_only', nativeToolPolicy: 'full', headless: false, permissionMode: 'full' },
      project: { id: projectId, codeWritePolicy: 'vault_only' },
      docsEnabled: false,
    })
    assert.equal(projPolicy.vaultOnlyClamped, true)
    assert.equal(projPolicy.nativeToolPolicy, 'readonly_sandbox')
    assert.equal(projPolicy.permissionMode, 'read')
    assert.equal(projPolicy.allowNativeExec, false)

    // 6. R3 P1-1: Writable non-vault_mcp_only plugin_worker MUST resolve doc writer for memory_write while keeping doc_write blocked!
    const writableRes = await env.http('POST', '/api/v1/bots/registry', {
      body: {
        kind: 'custom',
        name: 'Writable Project Worker',
        templateId: 'community.tier-test:writable-project-worker',
        projectId,
        permissionMode: 'write',
        executionMode: 'server',
        executorKind: 'dsh-builtin',
        hostDeviceId: pair.deviceId,
        hostAgentId: 'chief',
      },
    })
    assert.equal(writableRes.status, 201, JSON.stringify(writableRes.body))
    const writableId = writableRes.body.bot.id as string
    assert.equal(
      await env.hub.botRegistry!.resolveDocWriter(writableId),
      undefined,
      'plugin_worker default doc_write MUST remain blocked',
    )
    const memWriter = await env.hub.botRegistry!.resolveDocWriter(writableId, { operation: 'memory_write' })
    assert.ok(memWriter, 'writable non-vault_mcp_only plugin_worker MUST resolve memory_write DocWriter')
    assert.equal(memWriter.role, 'custom_bot')

    // R3 P1-3: per_project plugin_worker on a vault_only project MUST clamp when anywhere.docs is disabled!
    const writableRec = (await env.hub.botRegistry!.getBot(writableId))!
    const clampedWorkerPolicy = resolveEffectiveBotPolicy({
      bot: writableRec,
      project: { id: projectId, codeWritePolicy: 'vault_only' },
      docsEnabled: false,
      plugins: env.hub.plugins,
    })
    assert.equal(clampedWorkerPolicy.vaultOnlyClamped, true)
    assert.equal(clampedWorkerPolicy.permissionMode, 'read')
    assert.equal(clampedWorkerPolicy.allowNativeExec, false)

    // 7. R3 P1-2: vault_mcp_only plugin_worker gets 'write' when plugin is active (never 'full'),
    //    AND clamps strictly to 'read' + read-only memory tools when its owning plugin is disabled!
    const vaultRes = await env.http('POST', '/api/v1/bots/registry', {
      body: {
        kind: 'custom',
        name: 'Vault MCP Worker',
        templateId: 'community.tier-test:vault-mcp-worker',
        permissionMode: 'write',
        executionMode: 'server',
        executorKind: 'dsh-builtin',
        hostDeviceId: pair.deviceId,
        hostAgentId: 'chief',
      },
    })
    assert.equal(vaultRes.status, 201, JSON.stringify(vaultRes.body))
    const vaultBotId = vaultRes.body.bot.id as string
    assert.equal(vaultRes.body.bot.permissionMode, 'write', 'active vault_mcp_only worker MUST allow permissionMode=write')
    const badVaultFull = await env.http('PATCH', `/api/v1/bots/${vaultBotId}`, {
      body: { permissionMode: 'full' },
    })
    assert.equal(badVaultFull.status, 403, 'vault_mcp_only worker MUST reject permissionMode=full')

    await env.hub.plugins.disable('community.tier-test')
    const disabledVaultRec = (await env.hub.botRegistry!.getBot(vaultBotId))!
    const disabledVaultPolicy = resolveEffectiveBotPolicy({
      bot: disabledVaultRec,
      docsEnabled: true,
      plugins: env.hub.plugins,
    })
    assert.equal(disabledVaultPolicy.pluginActive, false)
    assert.equal(disabledVaultPolicy.permissionMode, 'read', 'disabled vault_mcp_only plugin MUST clamp permissionMode to read')
    assert.equal(disabledVaultPolicy.allowedMemoryTools.includes('doc_write'), false)
    assert.equal(disabledVaultPolicy.allowedMemoryTools.includes('memory_write'), false)
  } finally {
    dev.close()
    await env.close()
  }
})
