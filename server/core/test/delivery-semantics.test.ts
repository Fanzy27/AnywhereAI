import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, nodeHello, stopShared, TestDevice, type Env } from './helpers.ts'

after(async () => { await stopShared() })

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

async function mcpCall(env: Env, token: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: Math.floor(Math.random() * 10_000), method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(r.status, 200, `MCP HTTP status for ${name}: ${JSON.stringify(r.body)}`)
  const text = r.body?.result?.content?.[0]?.text
  assert.equal(typeof text, 'string', `MCP text payload missing for ${name}: ${JSON.stringify(r.body)}`)
  return JSON.parse(text) as Record<string, unknown>
}

test('delivery semantics end-to-end: interrupt / queue / ask across Antigravity (steer=false) and Claude/Codex (steer=true), REST + MCP + Project Bot', async () => {
  const env = await makeEnv()
  try {
    const baseAgent = nodeHello().agents[0]!
    const agyDecl = {
      ...baseAgent,
      id: 'antigravity',
      name: 'Antigravity',
      kind: 'cli',
      engine: { runtime: 'antigravity', model: 'gemini-3-pro' },
      capabilities: {
        ...baseAgent.capabilities,
        steer: false,
        fork: 'none' as const,
        ask: [] as const,
        queue: { supported: true, durable: false },
      },
    }
    const claudeDecl = {
      ...baseAgent,
      id: 'claude',
      name: 'Claude Code',
      kind: 'cli',
      engine: { runtime: 'claude', model: 'claude-sonnet-4-6' },
      capabilities: {
        ...baseAgent.capabilities,
        steer: true,
        fork: 'native' as const,
        ask: [] as const,
        queue: { supported: true, durable: false },
      },
    }
    const codexDecl = {
      ...baseAgent,
      id: 'codex',
      name: 'Codex',
      kind: 'cli',
      engine: { runtime: 'codex', model: 'gpt-5-codex' },
      capabilities: {
        ...baseAgent.capabilities,
        steer: true,
        fork: 'native' as const,
        ask: ['fork', 'snapshot'] as const,
        queue: { supported: true, durable: false },
      },
    }
    const chiefDecl = {
      ...baseAgent,
      id: 'chief',
      name: 'Anywhere',
      kind: 'super',
      engine: { runtime: 'dsh', model: 'deepseek-chat' },
      capabilities: {
        ...baseAgent.capabilities,
        steer: false,
        fork: 'none' as const,
        ask: ['digest'] as const,
        queue: { supported: true, durable: false },
      },
    }
    const botDecl = {
      ...baseAgent,
      id: 'bot_proj_1',
      name: 'Alpha 管家',
      kind: 'server-bot',
      engine: { runtime: 'dsh', model: 'deepseek-chat' },
      capabilities: {
        ...baseAgent.capabilities,
        steer: false,
        fork: 'none' as const,
        ask: ['digest'] as const,
        queue: { supported: true, durable: false },
      },
    }

    const paired = await env.pairDevice('mac-dev')
    const devId = paired.deviceId
    const dev = new TestDevice(env, paired.token, 'mac-dev')
    dev.agents = [agyDecl, claudeDecl, codexDecl, chiefDecl, botDecl]
    await dev.connect()
    try {
    const sends: Array<Record<string, unknown>> = []
    const asks: Array<Record<string, unknown>> = []
    const forks: Array<Record<string, unknown>> = []
    const sessionStates = new Map<string, 'idle' | 'running'>()
    const sessionAgents = new Map<string, string>()

    dev.handlers.set('node.lease.acquire', (p: any) => ({
      lease: { leaseId: 'ls_' + p.sessionId, deviceId: devId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
    }))
    dev.handlers.set('node.lease.release', () => ({ released: true }))
    dev.handlers.set('node.bot.create', (p: any) => ({
      agent: { ...botDecl, id: p.agentId ?? 'bot_proj_1', name: p.name ?? 'Alpha 管家' },
    }))
    dev.handlers.set('node.session.open', (p: any) => {
      sessionStates.set(p.sessionId, 'idle')
      sessionAgents.set(p.sessionId, p.agentId)
      return {
        session: {
          id: p.sessionId,
          agentId: p.agentId,
          title: p.title ?? '',
          state: 'idle',
          startedBy: p.startedBy ?? 'you',
          writes: p.writes,
          cwd: p.cwd ?? '/work/alpha',
          engineRef: 'eng_' + p.sessionId,
        },
        engineRef: 'eng_' + p.sessionId,
      }
    })
    dev.handlers.set('node.session.send', (p: any) => {
      sends.push(p)
      const st = sessionStates.get(p.sessionId) ?? 'idle'
      const ag = sessionAgents.get(p.sessionId)
      const canSteer = ag === 'claude' || ag === 'codex'
      if (st === 'idle') {
        sessionStates.set(p.sessionId, 'running')
        return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
      }
      if (p.when === 'interrupt') {
        if (canSteer) {
          return { sessionId: p.sessionId, inputId: p.inputId, landed: 'steer', queued: false, mode: 'interrupt', interrupted: true }
        }
        if (p.stopAndSend === true) {
          return { sessionId: p.sessionId, inputId: p.inputId, landed: 'queue', queued: true, mode: 'interrupt', interrupted: true, stopAndSent: true }
        }
        return {
          sessionId: p.sessionId,
          inputId: p.inputId,
          landed: 'rejected',
          queued: false,
          mode: 'interrupt',
          code: 'E_INTERRUPT_UNSUPPORTED',
          reason: 'steer=false',
        }
      }
      return { sessionId: p.sessionId, inputId: p.inputId, landed: 'queue', queued: true, mode: 'queue' }
    })
    const queueSteers: Array<{ sessionId: string; inputId: string; stopIfUnsupported?: boolean }> = []
    dev.handlers.set('node.session.queue_steer', (p: any) => {
      queueSteers.push(p)
      const agentId = sessionAgents.get(p.sessionId)
      const canSteer = agentId === 'claude' || agentId === 'codex'
      if (canSteer) {
        return { steered: true, landed: 'steer', interrupted: true, queue: { sessionId: p.sessionId, revision: 1, items: [] } }
      }
      if (p.stopIfUnsupported === true) {
        return { steered: true, landed: 'stop_and_send', interrupted: true, stopAndSent: true, queue: { sessionId: p.sessionId, revision: 1, items: [] } }
      }
      return { steered: false, code: 'unsupported' }
    })
    dev.handlers.set('node.session.fork', (p: any) => {
      forks.push(p)
      return { forkRef: 'fork_' + p.sessionId }
    })
    dev.handlers.set('node.session.ask', (p: any) => {
      asks.push(p)
      return {
        answer: `Side answer for ${p.sessionId}: ${p.question}`,
        modeUsed: p.mode,
        forkRef: p.forkRef,
        basedOn: { turn: 1, asOf: Date.now(), includesInflight: false },
      }
    })

    // 1) GET /api/v1/agents exposes explicit delivery capabilities for UI and callers
    const agentsRes = await env.http('GET', '/api/v1/agents')
    assert.equal(agentsRes.status, 200)
    const agyApi = agentsRes.body.agents.find((x: any) => x.id === 'antigravity')
    const claudeApi = agentsRes.body.agents.find((x: any) => x.id === 'claude')
    const codexApi = agentsRes.body.agents.find((x: any) => x.id === 'codex')
    assert.deepEqual(agyApi.delivery.modes, ['queue', 'ask'])
    assert.equal(agyApi.delivery.interrupt, false)
    assert.equal(agyApi.delivery.stopAndSend, true)
    assert.deepEqual(claudeApi.delivery.modes, ['interrupt', 'queue', 'ask'])
    assert.equal(claudeApi.delivery.interrupt, true)
    assert.deepEqual(codexApi.delivery.askModes, ['fork', 'snapshot', 'digest'])

    // Create a Managed Project bound to this device with Project Bot + another isolated project
    const prj1Res = await env.http('POST', '/api/v1/projects', {
      body: {
        name: 'Alpha',
        deviceId: devId,
        rootPath: '/work/alpha',
        defaultAgentId: 'antigravity',
        autonomyMode: 'auto_all',
        enableBot: true,
        botName: 'Alpha 管家',
        docMode: 'none',
      },
    })
    assert.equal(prj1Res.status, 201, JSON.stringify(prj1Res.body))
    const project1 = prj1Res.body.project
    const botProv = await env.http('POST', '/api/v1/chief/project-bot', {
      body: { agentId: project1.botAgentId, projectId: project1.id },
    })
    assert.equal(botProv.status, 200, JSON.stringify(botProv.body))
    const botToken = botProv.body.token as string
    const chiefToken = await pairChiefToken(env)

    // Create a second project for cross-project agent_ask isolation testing
    const prj2Res = await env.http('POST', '/api/v1/projects', {
      body: { name: 'Beta', deviceId: devId, rootPath: '/work/beta', docMode: 'none', enableBot: false },
    })
    assert.equal(prj2Res.status, 201)
    const project2 = prj2Res.body.project

    // Seed running sessions in Project 1:
    //  - ses_agy_chief (Antigravity, Chief/bot-started, running)
    //  - ses_agy_user (Antigravity, user-started, running)
    //  - ses_claude_run (Claude, Chief-started, running)
    //  - ses_codex_run (Codex, Chief-started, running)
    //  - ses_other_proj (Antigravity in Project 2, running)
    const openSeed = async (id: string, agentId: string, projectId: string, startedBy: 'you' | 'chief', cwd: string) => {
      await env.hub.store.upsertSession(devId, {
        id,
        agentId,
        title: id,
        cwd,
        engineRef: 'eng_' + id,
        state: 'running',
        startedBy,
        writes: true,
        permissionMode: 'full',
        projectId,
        projectPin: 'manual',
      })
      sessionStates.set(id, 'running')
      sessionAgents.set(id, agentId)
      await env.hub.store.append(devId, id, [
        { sessionId: id, agentPath: [], kind: 'user_message', input: `initial work on ${id}`, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 's', seq: 1, index: 0 } },
        { sessionId: id, agentPath: [], kind: 'turn_started', receivedAt: Date.now(), source: { streamId: 's', seq: 2, index: 0 } },
      ])
    }
    await openSeed('ses_agy_chief', 'antigravity', project1.id, 'chief', '/work/alpha')
    await openSeed('ses_agy_user', 'antigravity', project1.id, 'you', '/work/alpha')
    await openSeed('ses_claude_run', 'claude', project1.id, 'chief', '/work/alpha')
    await openSeed('ses_codex_run', 'codex', project1.id, 'chief', '/work/alpha')
    await openSeed('ses_other_proj', 'antigravity', project2.id, 'chief', '/work/beta')

    // 2) MCP callers (agent_list, project_board, session_list) see exact delivery capabilities
    const listed = await mcpCall(env, botToken, 'agent_list', { include_models: false })
    const agyListed = (listed.agents as any[]).find((x) => x.id === 'antigravity')
    const claudeListed = (listed.agents as any[]).find((x) => x.id === 'claude')
    assert.deepEqual(agyListed.delivery_modes, ['queue', 'ask'])
    assert.equal(agyListed.steer, false)
    assert.deepEqual(claudeListed.delivery_modes, ['interrupt', 'queue', 'ask'])
    assert.equal(claudeListed.steer, true)

    const pBoard = await mcpCall(env, botToken, 'project_board', {})
    const boardAgents = (pBoard.board as any).agents as any[]
    assert.deepEqual(boardAgents.find((x) => x.id === 'antigravity').delivery_modes, ['queue', 'ask'])
    assert.deepEqual(boardAgents.find((x) => x.id === 'claude').delivery_modes, ['interrupt', 'queue', 'ask'])

    const pSessions = await mcpCall(env, botToken, 'session_list', {})
    const agySessRow = (pSessions.sessions as any[]).find((x) => x.id === 'ses_agy_chief')
    const claudeSessRow = (pSessions.sessions as any[]).find((x) => x.id === 'ses_claude_run')
    assert.equal(agySessRow.can_interrupt, false)
    assert.deepEqual(agySessRow.delivery_modes, ['queue', 'ask'])
    assert.equal(claudeSessRow.can_interrupt, true)
    assert.deepEqual(claudeSessRow.delivery_modes, ['interrupt', 'queue', 'ask'])

    // 3) REST API on Antigravity (steer=false) running session:
    //  3a) mode='interrupt' without stopAndSend -> 422 E_INTERRUPT_UNSUPPORTED, NEVER silently queued
    const sendsBefore = sends.length
    const restAgyInt = await env.http('POST', '/api/v1/sessions/ses_agy_user/messages', {
      body: { text: 'urgent interrupt', mode: 'interrupt', clientMessageId: 'cm_agy_int_1' },
    })
    assert.equal(restAgyInt.status, 422)
    assert.equal(restAgyInt.body.error.code, 'E_INTERRUPT_UNSUPPORTED')
    assert.deepEqual(restAgyInt.body.error.details.supportedModes, ['queue', 'ask'])
    assert.deepEqual(restAgyInt.body.error.details.fallbackActions, ['queue', 'ask', 'stop_and_send'])
    assert.equal(sends.length, sendsBefore, 'blocked at hub before silently queuing on device')

    //  3b) mode='queue' -> 202 queued cleanly
    const restAgyQueue = await env.http('POST', '/api/v1/sessions/ses_agy_user/messages', {
      body: { text: 'follow-up after turn', mode: 'queue', clientMessageId: 'cm_agy_q_1' },
    })
    assert.equal(restAgyQueue.status, 202)
    assert.equal(restAgyQueue.body.landed, 'queue')
    assert.equal(restAgyQueue.body.mode, 'queue')

    //  3c) mode='interrupt' + stopAndSend=true -> 202 stop-and-send path executes explicitly
    const restAgyStopSend = await env.http('POST', '/api/v1/sessions/ses_agy_user/messages', {
      body: { text: 'stop and redirect now', mode: 'interrupt', stopAndSend: true, clientMessageId: 'cm_agy_ss_1' },
    })
    assert.equal(restAgyStopSend.status, 202)
    assert.equal(restAgyStopSend.body.stopAndSent, true)
    assert.equal(restAgyStopSend.body.interrupted, true)
    assert.equal(sends.at(-1)?.stopAndSend, true)

    //  3d) mode='ask' on /messages -> 400 E_VALIDATION pointing to /ask
    const restAskWrong = await env.http('POST', '/api/v1/sessions/ses_agy_user/messages', {
      body: { text: 'what is the progress?', mode: 'ask' },
    })
    assert.equal(restAskWrong.status, 400)
    assert.equal(restAskWrong.body.error.code, 'E_VALIDATION')

    //  3e) POST /api/v1/sessions/:id/ask -> 200 read-only digest, zero timeline events added
    const seqBeforeAsk = (await env.hub.store.require('ses_agy_user')).last_seq
    const restAgyAsk = await env.http('POST', '/api/v1/sessions/ses_agy_user/ask', {
      body: { question: 'what are you working on?' },
    })
    assert.equal(restAgyAsk.status, 200)
    assert.equal(restAgyAsk.body.modeUsed, 'digest')
    assert.equal(restAgyAsk.body.modelAsked, false)
    assert.equal(restAgyAsk.body.degraded, true)
    assert.equal(restAgyAsk.body.degradationReason, 'agent_unsupported')
    assert.ok(typeof restAgyAsk.body.degradationNotice === 'string' && restAgyAsk.body.degradationNotice.length > 0)
    assert.deepEqual(restAgyAsk.body.availableModes, ['digest'])
    assert.equal((await env.hub.store.require('ses_agy_user')).last_seq, seqBeforeAsk, 'ask never writes to main timeline')

    // 4) REST API on Claude & Codex (steer=true) running sessions:
    //  4-default) Omitting mode & when while running defaults to QUEUE (never auto-interrupts even on steer=true!)
    const restClaudeDefault = await env.http('POST', '/api/v1/sessions/ses_claude_run/messages', {
      body: { text: 'follow up after current turn by default', clientMessageId: 'cm_cl_default_q' },
    })
    assert.equal(restClaudeDefault.status, 202)
    assert.equal(restClaudeDefault.body.landed, 'queue')
    assert.equal(restClaudeDefault.body.mode, 'queue')
    assert.equal(sends.at(-1)?.when, 'after_turn')

    //  4-steer-queued) Explicit interrupt on a queued item via /queue/:inputId/steer supports stopIfUnsupported for steer=false
    const steerAgyQueued = await env.http('POST', '/api/v1/sessions/ses_agy_user/queue/11111111-1111-4111-8111-111111111111/steer', {
      body: { stopIfUnsupported: true },
    })
    assert.equal(steerAgyQueued.status, 200)
    assert.equal(steerAgyQueued.body.steered, true)
    assert.equal(steerAgyQueued.body.landed, 'stop_and_send')
    assert.equal(steerAgyQueued.body.stopAndSent, true)
    assert.equal(queueSteers.at(-1)?.stopIfUnsupported, true)

    //  4a) Claude explicit interrupt -> real steer
    const restClaudeInt = await env.http('POST', '/api/v1/sessions/ses_claude_run/messages', {
      body: { text: 'switch to plan B immediately', mode: 'interrupt', clientMessageId: 'cm_cl_int_1' },
    })
    assert.equal(restClaudeInt.status, 202)
    assert.equal(restClaudeInt.body.landed, 'steer')
    assert.equal(restClaudeInt.body.interrupted, true)
    assert.equal(restClaudeInt.body.mode, 'interrupt')

    //  4b) Claude queue -> queues without interrupting
    const restClaudeQueue = await env.http('POST', '/api/v1/sessions/ses_claude_run/messages', {
      body: { text: 'and run lint afterwards', mode: 'queue', clientMessageId: 'cm_cl_q_1' },
    })
    assert.equal(restClaudeQueue.status, 202)
    assert.equal(restClaudeQueue.body.landed, 'queue')
    assert.equal(restClaudeQueue.body.mode, 'queue')

    //  4c) Codex side-channel ask -> uses native read-only fork without touching main timeline
    const seqCodexBefore = (await env.hub.store.require('ses_codex_run')).last_seq
    const restCodexAsk = await env.http('POST', '/api/v1/sessions/ses_codex_run/ask', {
      body: { question: 'which files are you touching?' },
    })
    assert.equal(restCodexAsk.status, 200)
    assert.equal(restCodexAsk.body.modeUsed, 'fork')
    assert.equal(restCodexAsk.body.modelAsked, true)
    assert.equal(restCodexAsk.body.degraded, false)
    assert.equal(restCodexAsk.body.degradationReason, null)
    assert.match(String(restCodexAsk.body.answer), /Side answer for ses_codex_run/)
    assert.equal(forks.length, 0, 'hub ask must not pre-call node.session.fork (no double fork)')
    assert.equal(asks.length, 1)
    assert.equal((await env.hub.store.require('ses_codex_run')).last_seq, seqCodexBefore)

    // 5) Inter-agent MCP tools: two clear tools — side-channel `agent_ask` & queue-only `agent_send`:
    //  5a) Default agent_send to running Antigravity queues cleanly without interrupting and returns an agent_stop hint
    const botAgyDefault = await mcpCall(env, botToken, 'agent_send', {
      session: 'ses_agy_chief',
      message: '这一轮结束后再检查边界条件',
      request_id: 'bot_agy_default_1',
    })
    assert.equal(botAgyDefault.ok, true, JSON.stringify(botAgyDefault))
    assert.equal(botAgyDefault.landed, 'queue')
    assert.equal(botAgyDefault.mode, 'queue')
    assert.match(String(botAgyDefault.hint ?? ''), /agent_stop/)

    //  5b) Default agent_send to running Claude (even steer=true!) is ALSO queue-only and never interrupts
    const botClaudeDefault = await mcpCall(env, botToken, 'agent_send', {
      session: 'ses_claude_run',
      message: '完成后顺手跑一下类型检查',
      request_id: 'bot_claude_default_1',
    })
    assert.equal(botClaudeDefault.ok, true, JSON.stringify(botClaudeDefault))
    assert.equal(botClaudeDefault.landed, 'queue')
    assert.equal(botClaudeDefault.mode, 'queue')
    assert.equal(sends.at(-1)?.when, 'after_turn')

    //  5c) Passing interrupt flags (mode='interrupt', when='interrupt', or stop_and_send=true) to agent_send is rejected with E_VALIDATION instructing agent_stop first
    const botAgyInt = await mcpCall(env, botToken, 'agent_send', {
      session: 'ses_agy_chief',
      message: '请立即打断',
      mode: 'interrupt',
      request_id: 'bot_agy_int_1',
    })
    assert.equal(botAgyInt.ok, false)
    assert.equal(botAgyInt.code, 'E_VALIDATION')
    assert.match(String(botAgyInt.message ?? ''), /agent_stop/)

    const botAgyStopSend = await mcpCall(env, botToken, 'agent_send', {
      session: 'ses_agy_chief',
      message: '停掉当前轮，先修 P0',
      stop_and_send: true,
      request_id: 'bot_agy_ss_1',
    })
    assert.equal(botAgyStopSend.ok, false)
    assert.equal(botAgyStopSend.code, 'E_VALIDATION')
    assert.match(String(botAgyStopSend.message ?? ''), /agent_stop/)

    const botWhenInterrupt = await mcpCall(env, botToken, 'agent_send', {
      session: 'ses_claude_run',
      message: '立即切方案',
      when: 'interrupt',
      request_id: 'bot_claude_when_int_1',
    })
    assert.equal(botWhenInterrupt.ok, false)
    assert.equal(botWhenInterrupt.code, 'E_VALIDATION')
    assert.match(String(botWhenInterrupt.message ?? ''), /agent_stop/)

    //  5d) Explicit when='when_idle' on agent_send queues with when_idle cleanly
    const botAgyIdleQueue = await mcpCall(env, botToken, 'agent_send', {
      session: 'ses_agy_chief',
      message: '空闲后再跑回归测试',
      when: 'when_idle',
      request_id: 'bot_agy_idle_1',
    })
    assert.equal(botAgyIdleQueue.ok, true, JSON.stringify(botAgyIdleQueue))
    assert.equal(botAgyIdleQueue.landed, 'queue')
    assert.equal(sends.at(-1)?.when, 'when_idle')

    //  5e) Project Bot uses side-channel agent_ask on its own running Antigravity session -> read-only digest succeeds, zero timeline change
    const botAskOwn = await mcpCall(env, botToken, 'agent_ask', {
      session: 'ses_agy_chief',
      question: '现在做到哪一步了？',
      mode: 'auto',
      request_id: 'bot_ask_own_1',
    })
    assert.equal(botAskOwn.ok, true, JSON.stringify(botAskOwn))
    assert.equal(botAskOwn.mode_used, 'digest')

    //  5f) Project Bot CANNOT agent_ask another project's session -> E_FORBIDDEN
    const botAskCross = await mcpCall(env, botToken, 'agent_ask', {
      session: 'ses_other_proj',
      question: '偷看别的项目',
      mode: 'digest',
      request_id: 'bot_ask_cross_1',
    })
    assert.equal(botAskCross.ok, false)
    assert.equal(botAskCross.code, 'E_FORBIDDEN')

    // 6) Existing wake / project_dispatch pipeline to a busy steer=false Project Bot still works seamlessly!
    if (project1.botSessionId) {
      await env.hub.db.query(`UPDATE sessions SET state='running' WHERE id=$1`, [project1.botSessionId])
      sessionStates.set(project1.botSessionId, 'running')
      sessionAgents.set(project1.botSessionId, project1.botAgentId)
    }
    const dispatchRes = await mcpCall(env, chiefToken, 'project_dispatch', {
      project: project1.id,
      goal: '检查新消息投递语义',
      request_id: 'dispatch_busy_bot_1',
    })
    assert.equal(dispatchRes.ok, true, `project_dispatch to running bot must keep working: ${JSON.stringify(dispatchRes)}`)
    } finally {
      await dev.close()
    }
  } finally {
    await env.close()
  }
})
