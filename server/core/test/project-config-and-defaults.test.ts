import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, nodeHello, openSse, TestDevice, waitFor, ADMIN, type Env } from './helpers.ts'

async function pairChiefToken(env: Env): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: { id: 'chief-host-' + Math.random().toString(36).slice(2, 6), name: 'chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  return r.deviceToken
}

const agyDecl = () => ({
  ...(nodeHello().agents[0] as any),
  id: 'acp-antigravity',
  kind: 'cli',
  name: 'Antigravity',
  engine: { runtime: 'acp', model: 'gemini-3-pro' },
})

const claudeDecl = () => ({
  ...(nodeHello().agents[0] as any),
  id: 'claude',
  kind: 'cli',
  name: 'Claude Code',
  engine: { runtime: 'claude', model: 'sonnet' },
})

const superDecl = () => ({
  ...(nodeHello().agents[0] as any),
  id: 'chief',
  kind: 'super',
  name: 'Anywhere',
})

const botDecl = (id: string, name: string) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'server-bot',
  name,
  engine: { runtime: 'dsh', model: 'deepseek-chat' },
})

function wireDevice(device: TestDevice) {
  const opens: any[] = []
  const sends: any[] = []
  const sessions = new Map<string, Record<string, unknown>>()

  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: 'dev', cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  device.handlers.set('node.session.open', (p: any) => {
    opens.push(p)
    const meta = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes,
      ...(p.cwd ? { cwd: p.cwd } : {}),
      ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
      ...(p.modeId ? { modeId: p.modeId } : {}),
      ...(p.model ? { model: p.model } : {}),
      ...(p.effort ? { effort: p.effort } : {}),
    }
    sessions.set(p.sessionId, meta)
    return { session: meta }
  })
  device.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  device.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  device.handlers.set('node.agent.catalog', (p: any) => {
    if (p.agentId === 'acp-antigravity') {
      return {
        agentId: 'acp-antigravity',
        models: [
          { id: 'gemini-3-pro', name: 'Gemini 3 Pro', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
          { id: 'gemini-3-flash', name: 'Gemini 3 Flash', efforts: ['low', 'medium'], defaultEffort: 'medium' },
        ],
        defaultModel: 'gemini-3-pro',
      }
    }
    return {
      agentId: p.agentId,
      models: [{ id: 'sonnet', name: 'Sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }],
      defaultModel: 'sonnet',
    }
  })
  device.handlers.set('node.bot.create', (p: any) => ({ agent: botDecl('bot_cfg_1', p.name) }))
  device.handlers.set('node.bot.delete', () => ({ deleted: true }))
  return { opens, sends, sessions }
}

async function mcpListFull(env: Env, token: string): Promise<Array<{ name: string; description: string; inputSchema: any }>> {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  return (res.body?.result?.tools ?? []) as Array<{ name: string; description: string; inputSchema: any }>
}

async function mcpCall(env: Env, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const text = res.body?.result?.content?.[0]?.text
  assert.ok(typeof text === 'string', JSON.stringify(res.body))
  return JSON.parse(text) as Record<string, any>
}

describe('Project Markdown config sync, MCP default tool linkage & global full-access defaults', () => {
  test('bidirectional config.md sync (API <-> Vault disk observe) + MCP tool defaults + execution inheritance', async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), 'aa-proj-cfg-vault-'))
    const env = await makeEnv({ AA_VAULT: vaultDir })
    try {
      const pair = await env.pairDevice('dev-workstation')
      const dev = new TestDevice(env, pair.token, 'dev-workstation')
      dev.agents = [agyDecl(), claudeDecl(), superDecl()]
      const { opens } = wireDevice(dev)
      await dev.connect()

      const sse = await openSse(`${env.base}/api/v1/stream`, ADMIN)

      // 1. Create project with Antigravity default + turbo mode (defaultPermission omitted -> defaults to 'full')
      const createRes = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: pair.deviceId,
          rootPath: '/work/demo-repo',
          name: 'DemoRepo',
          defaultAgentId: 'acp-antigravity',
          defaultModel: 'gemini-3-pro',
          defaultEffort: 'high',
          defaultModeId: 'turbo',
          routingHint: '所有项目调研和开发必须优先派给 Antigravity。',
          enableBot: true,
          docMode: 'none',
          botName: 'DemoRepo管家',
        },
      })
      assert.equal(createRes.status, 201, JSON.stringify(createRes.body))
      const prj = createRes.body.project
      assert.equal(prj.defaultAgentId, 'acp-antigravity')
      assert.equal(prj.defaultPermission, 'full')
      assert.equal(prj.defaultModeId, 'turbo')
      assert.equal(prj.defaultModel, 'gemini-3-pro')
      assert.equal(prj.defaultEffort, 'high')
      assert.equal(prj.configDocPath, `projects/${prj.slug}/config`)

      // 2. Verify Markdown config.md was created in DB and mirrored to Vault disk
      const cfgDocRes = await env.http('GET', `/api/v1/docs/${prj.configDocPath}`)
      assert.equal(cfgDocRes.status, 200, JSON.stringify(cfgDocRes.body))
      const cfgBody = cfgDocRes.body.doc.body as string
      assert.ok(cfgBody.includes('type: project-config'))
      assert.ok(cfgBody.includes('default_agent: acp-antigravity'))
      assert.ok(cfgBody.includes('default_model: gemini-3-pro'))
      assert.ok(cfgBody.includes('default_effort: high'))
      assert.ok(cfgBody.includes('default_permission: full'))
      assert.ok(cfgBody.includes('default_mode: turbo'))
      assert.ok(cfgBody.includes('所有项目调研和开发必须优先派给 Antigravity。'))

      const diskPath = join(vaultDir, `${prj.configDocPath}.md`)
      await waitFor(() => {
        try { return readFileSync(diskPath, 'utf8').includes('default_agent: acp-antigravity') } catch { return false }
      }, 3000)

      // 3. GET /api/v1/chief/project-bots exposes full default metadata & configDocPath
      const chiefToken = await pairChiefToken(env)
      const botsRes = await env.http('GET', '/api/v1/chief/project-bots', { token: chiefToken })
      assert.equal(botsRes.status, 200, JSON.stringify(botsRes.body))
      const botMeta = botsRes.body.projectBots.find((b: any) => b.projectId === prj.id)
      assert.ok(botMeta)
      assert.equal(botMeta.defaultAgentId, 'acp-antigravity')
      assert.equal(botMeta.defaultAgentName, 'Antigravity')
      assert.equal(botMeta.defaultModel, 'gemini-3-pro')
      assert.equal(botMeta.defaultEffort, 'high')
      assert.equal(botMeta.defaultPermission, 'full')
      assert.equal(botMeta.defaultModeId, 'turbo')
      assert.equal(botMeta.configDocPath, prj.configDocPath)

      // Provision Project Bot token
      const prov = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: prj.botAgentId, projectId: prj.id },
      })
      assert.equal(prov.status, 200, JSON.stringify(prov.body))
      const botToken = prov.body.token as string

      // 4. MCP tools/list for Project Bot injects live project defaults & HIGHEST PRIORITY routing_hint
      const botTools = await mcpListFull(env, botToken)
      const sendTool = botTools.find((t) => t.name === 'agent_send')!
      const openTool = botTools.find((t) => t.name === 'session_open')!
      assert.ok(sendTool && openTool)
      assert.ok(sendTool.description.includes('HIGHEST PRIORITY routing_hint'))
      assert.ok(sendTool.description.includes('所有项目调研和开发必须优先派给 Antigravity。'))
      assert.equal(sendTool.inputSchema.properties.agent.default, 'acp-antigravity')
      assert.equal(sendTool.inputSchema.properties.permission.default, 'full')
      assert.equal(sendTool.inputSchema.properties.mode_id.default, 'turbo')
      assert.equal(sendTool.inputSchema.properties.model.default, 'gemini-3-pro')
      assert.equal(sendTool.inputSchema.properties.effort.default, 'high')
      assert.equal(sendTool.inputSchema.properties.cwd.default, '/work/demo-repo')
      assert.equal(openTool.inputSchema.properties.agent.default, 'acp-antigravity')
      assert.equal(openTool.inputSchema.properties.permission.default, 'full')
      assert.ok(!(openTool.inputSchema.required ?? []).includes('agent'), 'session_open.agent should be optional so project default applies')

      // Chief tools/list defaults permission to 'full'
      const chiefTools = await mcpListFull(env, chiefToken)
      const chiefSend = chiefTools.find((t) => t.name === 'agent_send')!
      assert.equal(chiefSend.inputSchema.properties.permission.default, 'full')

      // 5. Project Bot calls agent_send & session_open OMITTING agent/permission/writes/mode_id/model/effort
      //    Must inherit Antigravity + full + turbo + gemini-3-pro + high (NEVER degrade to writes=false or Claude)
      const execOpens = () => opens.filter((o) => o.agentId !== prj.botAgentId)
      const sendOut = await mcpCall(env, botToken, 'agent_send', {
        message: '调研一下这个项目在做什么',
        request_id: 'req-pbot-inherit-1',
      })
      assert.equal(sendOut.ok, true, JSON.stringify(sendOut))
      assert.equal(execOpens().length, 1)
      assert.equal(execOpens()[0].agentId, 'acp-antigravity')
      assert.equal(execOpens()[0].permissionMode, 'full')
      assert.equal(execOpens()[0].writes, true)
      assert.equal(execOpens()[0].modeId, 'turbo')
      assert.equal(execOpens()[0].model, 'gemini-3-pro')
      assert.equal(execOpens()[0].effort, 'high')

      const openOut = await mcpCall(env, botToken, 'session_open', {
        title: 'Second session',
        request_id: 'req-pbot-open-1',
      })
      assert.equal(openOut.ok, true, JSON.stringify(openOut))
      assert.equal(execOpens().length, 2)
      assert.equal(execOpens()[1].agentId, 'acp-antigravity')
      assert.equal(execOpens()[1].permissionMode, 'full')
      assert.equal(execOpens()[1].modeId, 'turbo')
      assert.equal(execOpens()[1].model, 'gemini-3-pro')
      assert.equal(execOpens()[1].effort, 'high')

      // 5b. Legacy `writes: true` (without `permission`) MUST NEVER downgrade project `default_permission: full` to `write`
      const legacySend = await mcpCall(env, botToken, 'agent_send', {
        session: 'new',
        writes: true,
        message: '用旧 writes:true 参数派单，不能降级成 write',
        request_id: 'req-pbot-legacy-writes-send',
      })
      assert.equal(legacySend.ok, true, JSON.stringify(legacySend))
      assert.equal(execOpens().at(-1).permissionMode, 'full', 'legacy writes:true on agent_send must inherit project full default')
      assert.equal(execOpens().at(-1).modeId, 'turbo', 'legacy writes:true on agent_send must keep project default_mode turbo')
      assert.equal(execOpens().at(-1).writes, true)

      const legacyOpen = await mcpCall(env, botToken, 'session_open', {
        title: 'Legacy writes true open',
        writes: true,
        request_id: 'req-pbot-legacy-writes-open',
      })
      assert.equal(legacyOpen.ok, true, JSON.stringify(legacyOpen))
      assert.equal(execOpens().at(-1).permissionMode, 'full', 'legacy writes:true on session_open must inherit project full default')
      assert.equal(execOpens().at(-1).modeId, 'turbo')

      // Direct REST openSession with legacy `writes: true` inside a `full`-default project must also preserve `full`
      const legacyRest = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'acp-antigravity', projectId: prj.id, mode: 'new', writes: true },
      })
      assert.equal(legacyRest.status, 201, JSON.stringify(legacyRest.body))
      assert.equal(execOpens().at(-1).permissionMode, 'full')
      assert.equal(execOpens().at(-1).modeId, 'turbo')

      // Explicit `writes: false` still forces read-only, and explicit `permission: 'write'` still selects write
      const explicitRo = await mcpCall(env, botToken, 'session_open', {
        title: 'Explicit read-only',
        writes: false,
        request_id: 'req-pbot-explicit-ro',
      })
      assert.equal(explicitRo.ok, true, JSON.stringify(explicitRo))
      assert.equal(execOpens().at(-1).permissionMode, 'read')
      assert.equal(execOpens().at(-1).writes, false)

      const explicitWrite = await mcpCall(env, botToken, 'session_open', {
        title: 'Explicit write tier',
        permission: 'write',
        request_id: 'req-pbot-explicit-write',
      })
      assert.equal(explicitWrite.ok, true, JSON.stringify(explicitWrite))
      assert.equal(execOpens().at(-1).permissionMode, 'write')
      assert.equal(execOpens().at(-1).writes, true)

      // proposal_create inherits project defaults too
      const propOut = await mcpCall(env, botToken, 'proposal_create', {
        title: 'Run deep architecture analysis',
        target: { mode: 'new' },
        message: 'Analyze the codebase architecture.',
        goal: 'Produce a comprehensive architecture report',
        done_when: ['Report delivered'],
      })
      assert.equal(propOut.ok, true, JSON.stringify(propOut))
      const propId = propOut.proposalId ?? propOut.proposal?.id ?? propOut.id
      assert.ok(propId, JSON.stringify(propOut))
      const propRow = (await env.db.query<{ target: any }>(`SELECT target FROM proposals WHERE id=$1`, [propId])).rows[0]
      assert.equal(propRow?.target?.agentId, 'acp-antigravity')
      assert.equal(propRow?.target?.permission, 'full')
      assert.equal(propRow?.target?.modeId, 'turbo')
      assert.equal(propRow?.target?.model, 'gemini-3-pro')
      assert.equal(propRow?.target?.effort, 'high')

      // 6. Simulate Project Bot editing config.md natively on disk -> Vault observe() syncs back to Postgres & SSE & MCP tools/list!
      const updatedMd = readFileSync(diskPath, 'utf8')
        .replace('default_model: gemini-3-pro', 'default_model: gemini-3-flash')
        .replace('default_effort: high', 'default_effort: medium')
        .replace('default_mode: turbo', 'default_mode: auto')
        .replace('所有项目调研和开发必须优先派给 Antigravity。', '前端问题用 Antigravity，重构测试用 Claude。')
        + '\n## 团队补充说明\n- 请保留此自定义章节\n'
      writeFileSync(diskPath, updatedMd, 'utf8')
      const guideReads: Array<{ path: string; body: string }> = []
      for (const gp of ['AGENTS', 'projects/AGENTS']) {
        const gr = await env.http('GET', `/api/v1/docs/${gp}`)
        if (gr.status === 200 && typeof gr.body?.doc?.body === 'string') {
          guideReads.push({ path: gp, body: gr.body.doc.body })
        }
      }
      const obs = await env.core.vault!.observe(pair.deviceId, {
        sessionId: prj.botSessionId,
        reads: guideReads,
        writes: [{ path: prj.configDocPath, body: updatedMd }],
      })
      assert.equal(obs.accepted, 1, JSON.stringify(obs))

      const afterDiskEdit = await env.http('GET', `/api/v1/projects/${prj.id}`)
      assert.equal(afterDiskEdit.status, 200)
      assert.equal(afterDiskEdit.body.project.defaultModel, 'gemini-3-flash')
      assert.equal(afterDiskEdit.body.project.defaultEffort, 'medium')
      assert.equal(afterDiskEdit.body.project.defaultModeId, 'auto')
      assert.equal(afterDiskEdit.body.project.routingHint, '前端问题用 Antigravity，重构测试用 Claude。')
      await waitFor(() => sse.msgs.some((m) => m.type === 'project_updated' && m.projectId === prj.id))

      // MCP tools/list immediately reflects the updated config.md defaults!
      const botToolsAfter = await mcpListFull(env, botToken)
      const sendToolAfter = botToolsAfter.find((t) => t.name === 'agent_send')!
      assert.equal(sendToolAfter.inputSchema.properties.model.default, 'gemini-3-flash')
      assert.equal(sendToolAfter.inputSchema.properties.effort.default, 'medium')
      assert.equal(sendToolAfter.inputSchema.properties.mode_id.default, 'auto')
      assert.ok(sendToolAfter.description.includes('前端问题用 Antigravity，重构测试用 Claude。'))

      // 7. PATCH via API updates config.md while preserving custom trailing ## 团队补充说明 section
      const patchRes = await env.http('PATCH', `/api/v1/projects/${prj.id}`, {
        body: { defaultModeId: 'turbo' },
      })
      assert.equal(patchRes.status, 200, JSON.stringify(patchRes.body))
      const docAfterPatch = await env.http('GET', `/api/v1/docs/${prj.configDocPath}`)
      assert.ok((docAfterPatch.body.doc.body as string).includes('default_mode: turbo'))
      assert.ok((docAfterPatch.body.doc.body as string).includes('## 团队补充说明'))

      // 8. Editing config.md with a nonexistent default_agent does NOT corrupt DB default_agent_id
      const badAgentMd = (docAfterPatch.body.doc.body as string).replace('default_agent: acp-antigravity', 'default_agent: nonexistent-agent-xyz')
      writeFileSync(diskPath, badAgentMd, 'utf8')
      const obsBad = await env.core.vault!.observe(pair.deviceId, {
        sessionId: prj.botSessionId,
        reads: guideReads,
        writes: [{ path: prj.configDocPath, body: badAgentMd }],
      })
      assert.equal(obsBad.accepted, 1, JSON.stringify(obsBad))
      const afterBadAgent = await env.http('GET', `/api/v1/projects/${prj.id}`)
      assert.equal(afterBadAgent.body.project.defaultAgentId, 'acp-antigravity')

      sse.abort()
      dev.close()
    } finally {
      await env.close()
      rmSync(vaultDir, { recursive: true, force: true })
    }
  })
})
