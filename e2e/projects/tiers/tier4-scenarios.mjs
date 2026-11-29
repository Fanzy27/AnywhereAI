import { randomBytes } from 'node:crypto'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function assertNotStub404(res, assert, label = 'response') {
  assert.notEqual(
    res.body?.error?.message,
    'no such route',
    `False-pass guard tripped (${label}): Fastify returned "no such route" because route is not implemented`,
  )
}

async function createProject(http, assert, body, expectedStatus = 201) {
  const res = await http.post('/api/v1/projects', body)
  assertNotStub404(res, assert, 'POST /api/v1/projects')
  assert.equal(
    res.status,
    expectedStatus,
    `POST /api/v1/projects expected ${expectedStatus}, got ${res.status}: ${res.text}`,
  )
  return res.body
}

async function enableProjectBot(http, assert, projectOrId, body = {}) {
  const project = typeof projectOrId === 'string' ? { id: projectOrId } : projectOrId
  const docArgs =
    body.docMode !== undefined || body.docPath !== undefined
      ? {}
      : project.docPath
        ? { docMode: 'existing', docPath: project.docPath }
        : { docMode: 'none' }
  const res = await http.post(`/api/v1/projects/${project.id}/bot`, {
    enabled: true,
    ...docArgs,
    ...body,
  })
  assertNotStub404(res, assert, `POST /api/v1/projects/${project.id}/bot`)
  assert.equal(
    res.status,
    200,
    `POST /api/v1/projects/${project.id}/bot failed (${res.status}): ${res.text}`,
  )
  assert.ok(res.body?.project?.botAgentId, `Expected botAgentId on project ${project.id}`)
  return res.body.project
}

async function seedProjectDoc(env, path, title = 'Project Doc', extraLines = []) {
  const body = [
    '---',
    'type: project',
    'created: 2026-11-29',
    'status: active',
    `summary: ${title}`,
    '---',
    `# ${title}`,
    '',
    '## 目标',
    'Deliver Project Mechanism.',
    '',
    '## 下一步',
    '1. Step one.',
    '',
    '## 待办',
    '- [ ] existing item',
    ...extraLines,
    '',
    '## 近期日志',
    '- initial',
    '',
  ].join('\n')
  await env.commitDoc(path, body)
  return body
}

async function seedInboxTasksDoc(env, extraLines = []) {
  const body = [
    '---',
    'type: tasks',
    'created: 2026-11-29',
    'summary: Inbox Tasks',
    '---',
    '# 待办',
    '',
    '## 待办',
    '- [ ] existing user todo',
    ...extraLines,
    '',
  ].join('\n')
  await env.commitDoc('inbox/tasks', body)
  return body
}

async function createCandidateForProject(env, suffix, title, goal, doneWhen = ['Tests pass']) {
  const now = Date.now()
  const srcId = `src_${suffix}_${randomBytes(3).toString('hex')}`
  const candId = `cand_${suffix}_${randomBytes(3).toString('hex')}`
  await env.db.query(
    `INSERT INTO information_sources(id, kind, name, created_at, updated_at) VALUES ($1, 'webhook', 'E2E Source', $2, $2)`,
    [srcId, now],
  )
  await env.db.query(
    `INSERT INTO candidates(id, source_id, kind, title, payload, confidence, created_at)
     VALUES ($1, $2, 'task', $3, $4::jsonb, 0.9, $5)`,
    [candId, srcId, title, JSON.stringify({ goal, doneWhen }), now],
  )
  return { sourceId: srcId, candidateId: candId }
}

function makeCliAgentSpec(id, name = id, runtime = 'claude') {
  return {
    id,
    kind: 'cli',
    name,
    state: 'ready',
    engine: { runtime, model: `${runtime}-sonnet` },
    capabilities: {
      fork: 'none',
      ask: ['digest'],
      steer: true,
      queue: { supported: true, durable: false },
      withdraw: true,
      discover: false,
      mcpServers: true,
    },
  }
}

function makeChiefAgentSpec() {
  return {
    id: 'chief',
    kind: 'super',
    name: 'Anywhere',
    state: 'ready',
    engine: { runtime: 'dsh', model: 'mock-mcp-model' },
    capabilities: {
      fork: 'none',
      ask: ['digest'],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: false,
      mcpServers: true,
    },
  }
}

function extractSessionId(res) {
  return res?.session_id ?? res?.sessionId ?? res?.session?.id
}

export function registerTests(registry) {
  // ── Scenario 1: Monorepo nested projects governance ───────────────────────────────────────────────────
  registry.add({
    id: 't4-scn-01',
    tier: 4,
    feature: [1, 2, 3, 5, 6, 8, 9, 12],
    name: 'Scenario 1: Monorepo nested projects governance, dynamic cwd re-attribution, isolated Bots, Vault policies & chief_board folding',
    tags: ['tier4', 'scenario', 'monorepo', 'isolation', 'policy'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({
        devices: [
          {
            name: 'MacBook',
            agents: [
              makeChiefAgentSpec(),
              makeCliAgentSpec('claude-1', 'Claude Code', 'claude'),
              makeCliAgentSpec('codex-1', 'Codex', 'codex'),
            ],
          },
        ],
      })
      const dev = env.device
      await seedProjectDoc(env, 'projects/mono-root', 'MonoRoot')
      await seedProjectDoc(env, 'projects/mono-web', 'MonoWeb')

      const { project: monoRoot } = await createProject(env.http, assert, {
        deviceId: dev.deviceId,
        rootPath: '/work/monorepo',
        name: 'MonoRoot',
        slug: 'mono-root',
        docPath: 'projects/mono-root',
      })
      const mRoot = await enableProjectBot(env.http, assert, monoRoot, {
        docMode: 'existing',
        docPath: 'projects/mono-root',
        botName: 'MonoRoot管家',
      })

      const { project: monoWeb } = await createProject(env.http, assert, {
        deviceId: dev.deviceId,
        rootPath: '/work/monorepo/packages/web',
        name: 'MonoWeb',
        slug: 'mono-web',
        docPath: 'projects/mono-web',
      })
      const mWeb = await enableProjectBot(env.http, assert, monoWeb, {
        docMode: 'existing',
        docPath: 'projects/mono-web',
        botName: 'MonoWeb管家',
      })

      const openApi = await env.http.post('/api/v1/sessions', {
        deviceId: dev.deviceId,
        agentId: 'claude-1',
        cwd: '/work/monorepo/services/api',
      })
      assert.equal(openApi.status, 201)
      const sesApi = openApi.body.session
      assert.equal(sesApi.projectId, monoRoot.id)

      const openWeb = await env.http.post('/api/v1/sessions', {
        deviceId: dev.deviceId,
        agentId: 'codex-1',
        cwd: '/work/monorepo/packages/web/src',
      })
      assert.equal(openWeb.status, 201)
      const sesWeb = openWeb.body.session
      assert.equal(sesWeb.projectId, monoWeb.id)

      const openBoundary = await env.http.post('/api/v1/sessions', {
        deviceId: dev.deviceId,
        agentId: 'claude-1',
        cwd: '/work/monorepo/packages/web-docs',
      })
      assert.equal(openBoundary.status, 201)
      assert.equal(openBoundary.body.session.projectId, monoRoot.id, 'Prefix boundary web-docs must match MonoRoot, not MonoWeb')

      const openExtra = await env.http.post('/api/v1/sessions', {
        deviceId: dev.deviceId,
        agentId: 'claude-1',
        cwd: '/work/monorepo-extra',
      })
      assert.equal(openExtra.status, 201)
      const sesExtra = openExtra.body.session
      assert.equal(sesExtra.projectId, null, 'Sibling monorepo-extra must remain standalone')

      const moveRes = await env.http.patch(`/api/v1/sessions/${sesApi.id}`, {
        cwd: '/work/monorepo/packages/web/ui',
      })
      assert.equal(moveRes.status, 200, moveRes.text)
      assert.equal(moveRes.body.session.projectId, monoWeb.id)

      await dev.appendEvents(sesApi.id, [
        env.ev(sesApi.id, 'turn_started', 1),
        env.ev(sesApi.id, 'text_delta', 2, { text: 'Moved into web UI' }),
        env.ev(sesApi.id, 'turn_ended', 3, { outcome: { kind: 'completed' } }),
      ])
      await env.waitFor(async () => {
        const r = await env.db.query(`SELECT project_id FROM session_digest_head WHERE session_id=$1`, [sesApi.id])
        return r.rows[0]?.project_id === monoWeb.id
      }, 'session_digest_head.project_id synced to monoWeb')

      const chief = await env.tokens.pairAgent('chief-scn1')
      const botRoot = await env.tokens.provisionProjectBot(chief.token, mRoot.botAgentId, monoRoot.id)
      const botWeb = await env.tokens.provisionProjectBot(chief.token, mWeb.botAgentId, monoWeb.id)

      const rootSess = await botRoot.mcp.expectToolOk('project_sessions', {})
      const webSess = await botWeb.mcp.expectToolOk('project_sessions', {})
      const rootIds = (rootSess.sessions ?? []).map((s) => s.id)
      const webIds = (webSess.sessions ?? []).map((s) => s.id)
      assert.ok(rootIds.includes(openBoundary.body.session.id) && !rootIds.includes(sesWeb.id))
      assert.ok(webIds.includes(sesWeb.id) && webIds.includes(sesApi.id) && !webIds.includes(openBoundary.body.session.id))

      await botRoot.mcp.expectToolError('session_read', { session: sesWeb.id }, 'E_FORBIDDEN')
      await botWeb.mcp.expectToolError('session_read', { session: openBoundary.body.session.id }, 'E_FORBIDDEN')
      await botRoot.mcp.expectToolError(
        'agent_send',
        { session: sesWeb.id, message: 'cross project', request_id: 'scn1-x1' },
        'E_FORBIDDEN',
      )

      const hRoot = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: 'projects/mono-root' })
      const hWeb = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: 'projects/mono-web' })
      assert.equal((await hRoot.invokeTool('write', { path: 'projects/mono-root/decisions.md', content: '# D' })).kind, 'allow')
      assert.equal((await hRoot.invokeTool('write', { path: 'projects/mono-web.md', content: 'tamper' })).kind, 'deny')
      assert.equal((await hWeb.invokeTool('write', { path: 'projects/mono-web/decisions.md', content: '# W' })).kind, 'allow')
      assert.equal((await hWeb.invokeTool('write', { path: 'projects/mono-root.md', content: 'tamper' })).kind, 'deny')

      const board = await chief.mcp.expectToolOk('chief_board', {})
      const bText = String(board.board)
      assert.ok(bText.includes('MonoRoot') && bText.includes('MonoWeb'))
      assert.ok(bText.includes(sesExtra.id))
    },
  })

  // ── Scenario 2: Multi-device isolation & bound-device offline recovery ────────────────────────────────
  registry.add({
    id: 't4-scn-02',
    tier: 4,
    feature: [4, 5, 9, 11, 15],
    name: 'Scenario 2: Multi-device isolation & bound-device offline recovery with AnywhereBridge dispatch',
    tags: ['tier4', 'scenario', 'multi-device', 'offline', 'bridge'],
    async run({ makeEnv, assert, rootDir }) {
      // Mitigate E2E-M1 Caveat #2: keep chief on MacBook (bot host) and keep GPUServer CLI-only
      const env = await makeEnv({
        devices: [
          {
            name: 'MacBook',
            agents: [makeChiefAgentSpec(), makeCliAgentSpec('agent-1', 'Mac Claude')],
          },
          {
            name: 'GPUServer',
            agents: [makeCliAgentSpec('gpu-codex', 'GPU Codex', 'codex')],
          },
        ],
      })
      const [macDev, gpuDev] = env.devices

      const { project: drPrj } = await createProject(env.http, assert, {
        deviceId: gpuDev.deviceId,
        rootPath: '/data/exp/deep-research',
        name: 'DeepResearch',
        slug: 'deep-research',
      })
      const managed = await enableProjectBot(env.http, assert, drPrj, {
        docMode: 'create_template',
        botName: 'DeepResearch管家',
        defaultAgentId: 'gpu-codex',
      })
      const macOpensAfterBotEnable = macDev.calls.sessionOpen.length
      assert.ok(macDev.calls.sessionOpen.every((c) => c.agentId === managed.botAgentId))

      const chief = await env.tokens.pairAgent('chief-scn2')
      const botDr = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, drPrj.id)

      const agentsOut = await botDr.mcp.expectToolOk('agent_list', {})
      const listedIds = (agentsOut.agents ?? []).map((a) => a.id)
      assert.deepEqual(listedIds, ['gpu-codex'], `Expected only gpu-codex on GPUServer, got ${listedIds}`)

      await botDr.mcp.expectToolError(
        'agent_send',
        { agent: 'agent-1', device: macDev.deviceId, message: 'wrong host', request_id: 'scn2-xdev' },
        'E_FORBIDDEN',
      )
      await botDr.mcp.expectToolError(
        'session_open',
        { agent: 'agent-1', device: macDev.deviceId, cwd: '/data/exp/deep-research' },
        'E_FORBIDDEN',
      )

      const { AnywhereBridge } = await import(join(rootDir, 'agents/src/bridge.ts'))
      const { resolveConfig } = await import(join(rootDir, 'agents/src/config.ts'))
      const { StaticChiefLocator } = await import(join(rootDir, 'agents/src/locator.ts'))
      const botMsgs = []
      const chiefMsgs = []
      const bridge = new AnywhereBridge({
        config: resolveConfig({
          hubUrl: env.baseUrl,
          token: chief.token,
          wakeTransport: 'queue',
          mountMcp: false,
          wakeOnEvents: false,
        }),
        host: {
          makeMessage: (text, kind) => ({ text, kind }),
          mountMcp: async () => {},
          agentOf: async (id) =>
            id === 'ses_chief_2'
              ? { id, followup: (m) => chiefMsgs.push(m) }
              : id === 'ses_pbot_2'
                ? { id, followup: (m) => botMsgs.push(m) }
                : undefined,
        },
        locator: new StaticChiefLocator(['ses_chief_2'], {
          botSessions: { [managed.botAgentId]: ['ses_pbot_2'] },
          projectBotAgentIds: [managed.botAgentId],
        }),
      })

      bridge.start()
      try {
        await chief.mcp.expectToolOk('project_dispatch', {
          project: drPrj.id,
          goal: 'Run GPU training benchmark',
          done_when: ['Benchmark JSON logged'],
          request_id: 'scn2-disp',
        })
        assert.ok(
          macDev.calls.sessionSend.some(
            (s) => s.sessionId === managed.botSessionId && String(s.text ?? '').includes('Run GPU training benchmark'),
          ),
          'Expected project_dispatch delivered directly to Project Bot session on MacBook',
        )

        const sendOk1 = await botDr.mcp.expectToolOk('agent_send', {
          agent: 'gpu-codex',
          message: 'Start benchmark',
          request_id: 'scn2-gpu-1',
        })
        const gpuSes1 = extractSessionId(sendOk1)
        const gpuInput1 = sendOk1.input_id ?? gpuDev.calls.sessionSend.at(-1)?.inputId
        assert.ok(gpuSes1 && gpuInput1)
        assert.equal(gpuDev.calls.sessionOpen.at(-1).cwd, '/data/exp/deep-research')
        assert.equal(macDev.calls.sessionOpen.length, macOpensAfterBotEnable)

        const now = Date.now()
        await gpuDev.appendEvents(gpuSes1, [
          env.ev(gpuSes1, 'user_message', 1, {
            inputId: gpuInput1,
            input: 'Start benchmark',
            evidence: 'acknowledged',
            origin: { kind: 'automation', source: 'project_bot' },
            receivedAt: now,
          }),
          env.ev(gpuSes1, 'turn_started', 2, { input: 'Start benchmark', receivedAt: now + 1 }),
          env.ev(gpuSes1, 'text_delta', 3, { text: 'GPU benchmark logged', receivedAt: now + 2 }),
          env.ev(gpuSes1, 'turn_ended', 4, { outcome: { kind: 'completed' }, receivedAt: now + 3 }),
        ])
        await env.waitFor(() => botMsgs.length > 0, 'Project Bot wake delivered via AnywhereBridge', 10_000)
        assert.equal(chiefMsgs.length, 0)
      } finally {
        await bridge.stop()
      }

      await gpuDev.disconnect()
      const boardOff = await env.http.get(`/api/v1/projects/${drPrj.id}/board`)
      assert.equal(boardOff.status, 200)
      assert.equal(boardOff.body.deviceOnline, false)

      await botDr.mcp.expectToolError('session_open', { agent: 'gpu-codex' }, 'E_DEVICE_OFFLINE')
      await botDr.mcp.expectToolError(
        'agent_send',
        { agent: 'gpu-codex', message: 'while offline', request_id: 'scn2-off' },
        'E_DEVICE_OFFLINE',
      )
      assert.equal(macDev.calls.sessionOpen.length, macOpensAfterBotEnable, 'Offline GPUServer must never fall back to MacBook')

      await gpuDev.reconnect()
      const boardOn = await env.http.get(`/api/v1/projects/${drPrj.id}/board`)
      assert.equal(boardOn.body.deviceOnline, true)

      const sendOk2 = await botDr.mcp.expectToolOk('agent_send', {
        agent: 'gpu-codex',
        message: 'Retry benchmark after reconnect',
        request_id: 'scn2-gpu-2',
      })
      assert.ok(extractSessionId(sendOk2))
    },
  })

  // ── Scenario 3: Full Chief -> Project Bot -> Exec Agent -> quiet reply_to='bot' -> Vault Doc -> Folded Board loop
  registry.add({
    id: 't4-scn-03',
    tier: 4,
    feature: [6, 7, 9, 11, 12, 15, 18],
    name: 'Scenario 3: Full Chief -> Project Bot -> Exec Agent -> quiet reply_to="bot" -> Vault Doc -> Folded Board loop',
    tags: ['tier4', 'scenario', 'loop', 'bridge', 'folding'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const promptMod = await import(join(rootDir, 'agents/runtime/platform-prompt.mjs'))
      assert.equal(typeof promptMod.projectBotContract, 'function', 'projectBotContract must be exported')

      const { project: prj } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/anywhere-ai',
        name: 'AnywhereAI',
        slug: 'anywhere-ai',
        enableBot: true,
        docMode: 'create_template',
        botName: 'AnywhereAI管家',
      })

      const clientSse = await env.openSse('/api/v1/client/events')
      const chief = await env.tokens.pairAgent('chief-scn3')
      const bot = await env.tokens.provisionProjectBot(chief.token, prj.botAgentId, prj.id)

      const pbotContractText = promptMod.projectBotContract(env.vaultDir, {
        name: prj.name,
        deviceName: env.device.name,
        rootPath: prj.rootPath,
        docPath: prj.docPath,
      })
      assert.ok(pbotContractText.includes('AnywhereAI') && pbotContractText.includes('projects/anywhere-ai'))
      assert.ok(promptMod.platformContract(env.vaultDir, 'chief').includes('project_dispatch'))

      await chief.mcp.expectToolOk('project_dispatch', {
        project: prj.id,
        goal: 'Ship telemetry milestone',
        done_when: ['Telemetry tests green'],
        request_id: 'scn3-chief-disp',
      })

      const dispRec = await env.db.query(
        `SELECT project_id, dispatch_depth FROM agent_dispatch_receipts WHERE request_id='scn3-chief-disp'`,
      )
      assert.equal(dispRec.rows[0]?.project_id, prj.id)
      assert.equal(dispRec.rows[0]?.dispatch_depth, 1)

      const { AnywhereBridge } = await import(join(rootDir, 'agents/src/bridge.ts'))
      const { resolveConfig } = await import(join(rootDir, 'agents/src/config.ts'))
      const { StaticChiefLocator } = await import(join(rootDir, 'agents/src/locator.ts'))
      const botMsgs = []
      const chiefMsgs = []
      const pbotAgent = { id: 'ses_pbot_3', followup: (m) => botMsgs.push(m) }
      const chiefAgent = { id: 'ses_chief_3', followup: (m) => chiefMsgs.push(m) }

      const bridge = new AnywhereBridge({
        config: resolveConfig({
          hubUrl: env.baseUrl,
          token: chief.token,
          wakeTransport: 'queue',
          injectVault: false,
          mountMcp: false,
          wakeOnEvents: false,
        }),
        host: {
          makeMessage: (text, kind) => ({ text, kind }),
          mountMcp: async () => {},
          agentOf: async (id) => (id === pbotAgent.id ? pbotAgent : id === chiefAgent.id ? chiefAgent : undefined),
        },
        locator: new StaticChiefLocator([chiefAgent.id], {
          botSessions: { [prj.botAgentId]: [pbotAgent.id] },
          projectBotAgentIds: [prj.botAgentId],
        }),
      })

      bridge.start()
      try {
        assert.ok(
          env.device.calls.sessionSend.some(
            (s) => s.sessionId === prj.botSessionId && String(s.text ?? '').includes('Ship telemetry milestone'),
          ),
          'Project Bot receives project_dispatch payload via node.session.send',
        )
        assert.equal(chiefMsgs.length, 0)

        const preMsgs = await bridge.onPreStep({ agent: pbotAgent, turn: 1, step: 1, signal: new AbortController().signal })
        assert.ok(preMsgs.some((m) => String(m.text).includes('AnywhereAI')))

        botMsgs.length = 0
        const botSend = await bot.mcp.expectToolOk('agent_send', {
          agent: 'agent-1',
          message: 'Implement telemetry collector',
          writes: true,
          request_id: 'scn3-bot-send',
        })
        const childSes = extractSessionId(botSend)
        const childInputId = botSend.input_id ?? env.device.calls.sessionSend.at(-1)?.inputId
        assert.ok(childSes && childInputId)
        assert.equal(env.device.calls.sessionOpen.at(-1).cwd, '/work/anywhere-ai')

        const childRec = await env.db.query(
          `SELECT reply_to, dispatch_depth FROM agent_dispatch_receipts WHERE request_id='scn3-bot-send'`,
        )
        assert.equal(childRec.rows[0]?.reply_to, 'bot')
        assert.equal(childRec.rows[0]?.dispatch_depth, 2)

        const now = Date.now()
        await env.device.appendEvents(childSes, [
          env.ev(childSes, 'user_message', 1, {
            inputId: childInputId,
            input: 'Implement telemetry collector',
            evidence: 'acknowledged',
            origin: { kind: 'automation', source: 'project_bot' },
            receivedAt: now,
          }),
          env.ev(childSes, 'turn_started', 2, { input: 'Implement telemetry collector', receivedAt: now + 1 }),
          env.ev(childSes, 'text_delta', 3, { text: 'Telemetry collector implemented and verified', receivedAt: now + 2 }),
          env.ev(childSes, 'turn_ended', 4, { outcome: { kind: 'completed' }, receivedAt: now + 3 }),
        ])

        await env.waitFor(() => botMsgs.length > 0, 'quiet reply_to=bot wake routed back to Project Bot', 10_000)
        assert.equal(chiefMsgs.length, 0, 'Chief must stay quiet on child completion')

        await bot.mcp.expectToolOk('project_status_update', {
          status_summary: 'Telemetry collector shipped',
        })
        await clientSse.waitForEvent(
          (e) => e.data?.type === 'project_status_updated' && e.data?.projectId === prj.id,
        )

        await bot.mcp.expectToolOk('project_todo_add', {
          text: 'Document telemetry schema',
        })
        const projDoc = (await env.http.get('/api/v1/docs/projects/anywhere-ai')).body.doc
        assert.ok(projDoc.body.includes('Document telemetry schema'))

        const board = await chief.mcp.expectToolOk('chief_board', {})
        const bText = String(board.board)
        assert.ok(bText.includes('Telemetry collector shipped'))
        assert.ok(/Managed Projects|托管项目/i.test(bText))
      } finally {
        clientSse.close()
        await bridge.stop()
      }
    },
  })

  // ── Scenario 4: Unbound-doc Project Bot todo triage + TodoLaunchPopover ───────────────────────────────
  registry.add({
    id: 't4-scn-04',
    tier: 4,
    feature: [6, 8, 10, 16, 21],
    name: 'Scenario 4: Unbound-doc Project Bot todo triage into inbox/tasks (@project), undoable changeset & TodoLaunchPopover project launch',
    tags: ['tier4', 'scenario', 'unbound-doc', 'todo', 'ui'],
    async run({ makeEnv, dsh, uiAudit, assert }) {
      const env = await makeEnv({
        devices: [
          {
            name: 'MacBook',
            agents: [
              makeChiefAgentSpec(),
              makeCliAgentSpec('claude-1', 'Claude Code', 'claude'),
              makeCliAgentSpec('codex-1', 'Codex', 'codex'),
            ],
          },
        ],
        browser: true,
        webProxy: true,
      })
      await seedInboxTasksDoc(env)

      const { project: prj } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/side-tool',
        name: 'SideTool',
        slug: 'side-tool',
        docPath: null,
      })
      const managed = await enableProjectBot(env.http, assert, prj, { docMode: 'none', botName: 'SideTool管家' })
      assert.equal(managed.docPath, null)

      const h = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: null })
      assert.equal((await h.invokeTool('write', { path: 'projects/side-tool.md', content: 'x' })).kind, 'deny')
      assert.equal((await h.invokeTool('edit', { path: 'inbox/tasks.md', content: 'x' })).kind, 'deny')
      const patchDeny = await h.invokeTool('apply_patch', {
        patch: '*** Begin Patch\n*** Update File: inbox/tasks.md\n@@\n-a\n+b\n*** End Patch',
      })
      assert.equal(patchDeny.kind, 'deny')
      assert.ok(
        String(patchDeny.reason ?? '').includes('project_todo_add'),
        `Denial reason should mention project_todo_add, got: ${patchDeny.reason}`,
      )

      const chief = await env.tokens.pairAgent('chief-scn4')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prj.id)

      const todo1 = await bot.mcp.expectToolOk('project_todo_add', {
        text: 'Fix CLI flag parsing',
        prio: 'high',
        notes: 'Handle --json',
        acceptance: ['Exit 0'],
      })
      const docAfterAdd = (await env.http.get('/api/v1/docs/inbox/tasks')).body.doc
      assert.ok(docAfterAdd.body.includes('- [ ] existing user todo'))
      assert.ok(docAfterAdd.body.includes('Fix CLI flag parsing'))
      assert.ok(docAfterAdd.body.includes('@project(side-tool)'))
      assert.ok(docAfterAdd.body.includes(`<!-- from:project-bot:${prj.id} -->`))

      const revRes = await env.http.post(`/api/v1/docs/revert/${todo1.changeset_id}`, { session: 'ui' })
      assert.equal(revRes.status, 200, revRes.text)
      const docAfterRev = (await env.http.get('/api/v1/docs/inbox/tasks')).body.doc
      assert.ok(!docAfterRev.body.includes('Fix CLI flag parsing'))

      await bot.mcp.expectToolOk('project_todo_add', {
        text: 'Fix CLI flag parsing',
        prio: 'high',
        notes: 'Handle --json',
        acceptance: ['Exit 0'],
      })

      const pw = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/docs/inbox/tasks',
      })
      try {
        await pw.page.getByText('Fix CLI flag parsing', { exact: false }).first().waitFor({ timeout: 10_000 })
        await pw.page.locator('button.tl-start').first().click()

        const pop = pw.page.locator('[role="dialog"], .tl-popover').first()
        await pop.waitFor({ timeout: 5_000 })
        await pop.getByText(/交给项目管家路由/, { exact: false }).first().waitFor({ timeout: 5_000 })
        await pop.getByText('/work/side-tool', { exact: false }).first().waitFor({ timeout: 5_000 })
        await pop.getByRole('button', { name: /启动|开始|派单|发送/i }).first().click()

        await env.waitFor(async () => {
          const s = await env.http.get('/api/v1/sessions', { query: { projectId: prj.id } })
          const w = await env.db.query(
            `SELECT id FROM chief_wakes WHERE target_agent_id=$1`,
            [managed.botAgentId],
          )
          return (s.body?.sessions ?? []).length > 0 || w.rows.length > 0
        }, 'TodoLaunchPopover launched into SideTool')

        await uiAudit.auditDesignChecklist(pw)
      } finally {
        await pw.close()
      }
    },
  })

  // ── Scenario 5: waiting_user approval penetration & UI resolution ─────────────────────────────────────
  registry.add({
    id: 't4-scn-05',
    tier: 4,
    feature: [12, 15, 19, 20, 22],
    name: 'Scenario 5: waiting_user approval penetration from managed child session -> chief_board + Inbox + sidebar [N] badge -> approval -> completion',
    tags: ['tier4', 'scenario', 'approval', 'penetration', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      let answerSeq = 10
      let devRef = null
      const env = await makeEnv({
        devices: [
          {
            name: 'MacBook',
            agents: [makeChiefAgentSpec(), makeCliAgentSpec('agent-1', 'Claude Code')],
            handlers: {
              'node.session.answer': async (params) => {
                await devRef.appendEvents(params.sessionId, [
                  env.ev(params.sessionId, 'app_resolved', answerSeq++, {
                    requestId: params.requestId,
                    by: 'user',
                    decision: params.decision ?? 'allow_once',
                  }),
                  env.ev(params.sessionId, 'text_delta', answerSeq++, { text: 'Command approved and completed' }),
                  env.ev(params.sessionId, 'turn_ended', answerSeq++, { outcome: { kind: 'completed' } }),
                ])
                return { accepted: true }
              },
            },
          },
        ],
        browser: true,
        webProxy: true,
      })
      devRef = env.device

      const { project: prj } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/aai',
        name: 'AnywhereAI',
        slug: 'aai-scn5',
      })
      const managed = await enableProjectBot(env.http, assert, prj, { docMode: 'none', botName: 'AAI管家' })
      const chief = await env.tokens.pairAgent('chief-scn5')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prj.id)

      const sendOut = await bot.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'Run npm test',
        writes: true,
        request_id: 'scn5-exec',
      })
      const sesExec = extractSessionId(sendOut)
      const childInputId = sendOut.input_id ?? env.device.calls.sessionSend.at(-1)?.inputId
      assert.ok(sesExec && childInputId)

      const now = Date.now()
      await env.device.appendEvents(sesExec, [
        env.ev(sesExec, 'user_message', 1, {
          inputId: childInputId,
          input: 'Run npm test',
          evidence: 'acknowledged',
          origin: { kind: 'automation', source: 'project_bot' },
          receivedAt: now,
        }),
        env.ev(sesExec, 'turn_started', 2, { input: 'Run npm test', receivedAt: now + 1 }),
        env.ev(sesExec, 'app_request', 3, {
          requestId: 'rq_scn5',
          type: 'approval',
          requestKind: 'approval',
          action: 'bash',
          detail: 'npm test',
          title: 'Run npm test?',
          receivedAt: now + 2,
        }),
      ])

      const listStats = await env.http.get('/api/v1/projects', { query: { includeStats: 'true' } })
      const pRow = listStats.body.projects.find((p) => p.id === prj.id)
      assert.ok((pRow?.stats?.pendingApprovals ?? 0) >= 1)

      const pBoard = await env.http.get(`/api/v1/projects/${prj.id}/board`)
      assert.ok(pBoard.body.waitingApprovals.some((w) => w.sessionId === sesExec))

      const cBoard = await chief.mcp.expectToolOk('chief_board', {})
      assert.ok(/approvals waiting\([^)]*\):[^\n]*/.test(String(cBoard.board)) && String(cBoard.board).includes(sesExec))

      const inboxApi = await env.http.get('/api/v1/inbox')
      assert.ok((inboxApi.body.items ?? []).some((it) => it.sessionId === sesExec))

      const pw = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/chat',
      })
      try {
        const sidebar = pw.page.locator('nav.chat-list, [data-testid="chat-sidebar"]').first()
        const prjRow = sidebar.getByText('AnywhereAI', { exact: false }).first()
        await prjRow.waitFor({ timeout: 10_000 })
        const rowContainerText = await prjRow.locator('xpath=ancestor::*[self::div or self::li or self::button][1]').innerText()
        assert.ok(rowContainerText.includes('1'), `Collapsed sidebar row must show [1] approval badge: ${rowContainerText}`)

        await pw.page.evaluate(() => {
          location.hash = '#/inbox'
        })
        await pw.page.getByText('npm test', { exact: false }).first().waitFor({ timeout: 10_000 })
        await pw.page.getByText('AnywhereAI', { exact: false }).first().waitFor({ timeout: 5_000 })
        await pw.page.getByRole('button', { name: /允许一次|批准|允许/i }).first().click()

        await env.waitFor(async () => {
          const w = await env.db.query(
            `SELECT id FROM chief_wakes WHERE target_agent_id=$1`,
            [managed.botAgentId],
          )
          const b = await env.http.get(`/api/v1/projects/${prj.id}/board`)
          return w.rows.length > 0 && (b.body?.waitingApprovals ?? []).length === 0
        }, 'approval resolved and reply_to=bot wake enqueued')

        await pw.page.evaluate(() => {
          location.hash = '#/chat'
        })
        await pw.page.getByText('AnywhereAI', { exact: false }).first().waitFor({ timeout: 5_000 })
        await uiAudit.auditDesignChecklist(pw)
      } finally {
        await pw.close()
      }
    },
  })

  // ── Scenario 6: Managed <-> Plain project lifecycle switch ────────────────────────────────────────────
  registry.add({
    id: 't4-scn-06',
    tier: 4,
    feature: [5, 6, 12, 13, 14, 21],
    name: 'Scenario 6: Managed <-> Plain project lifecycle switch toggles chief_board, Anywhere MCP & Reporter folding cleanly',
    tags: ['tier4', 'scenario', 'lifecycle', 'folding'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const now = Date.now()
      await env.device.upsertSession('ses_b1', { cwd: '/work/blog', title: 'Blog Post 1' })
      await env.device.appendEvents('ses_b1', [
        env.ev('ses_b1', 'turn_started', 1, { receivedAt: now }),
        env.ev('ses_b1', 'text_delta', 2, { text: 'blog-secret-alpha', receivedAt: now + 1 }),
        env.ev('ses_b1', 'turn_ended', 3, { outcome: { kind: 'completed' }, receivedAt: now + 2 }),
      ])
      await env.device.upsertSession('ses_b2', { cwd: '/work/blog/drafts', title: 'Blog Post 2' })
      await env.device.appendEvents('ses_b2', [
        env.ev('ses_b2', 'turn_started', 1, { receivedAt: now + 10 }),
        env.ev('ses_b2', 'text_delta', 2, { text: 'blog-secret-beta', receivedAt: now + 11 }),
        env.ev('ses_b2', 'turn_ended', 3, { outcome: { kind: 'completed' }, receivedAt: now + 12 }),
      ])
      await env.waitFor(async () => {
        const r = await env.db.query(
          `SELECT count(*)::int AS n FROM session_digest_entry WHERE session_id IN ('ses_b1','ses_b2')`,
        )
        return r.rows[0].n === 2
      }, 'blog digest entries synced')

      const { project: blog, collectedSessions } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/blog',
        name: 'Blog',
        slug: 'blog',
        enableBot: false,
        collectExisting: false,
      })
      assert.equal(collectedSessions, 0)
      assert.equal(blog.hasBot, false)

      const col = await env.http.post(`/api/v1/projects/${blog.id}/sessions/collect`, {})
      assert.equal(col.status, 200)
      assert.equal(col.body.collected, 2)

      const chief = await env.tokens.pairAgent('chief-scn6')
      const { loadCompressedSessionBriefing } = await import(join(rootDir, 'server/core/src/digest/daily.ts'))

      const cbPlain = await chief.mcp.expectToolOk('chief_board', {})
      assert.ok(!/Managed Projects|托管项目/i.test(String(cbPlain.board)))
      assert.ok(String(cbPlain.board).includes('ses_b1') && String(cbPlain.board).includes('ses_b2'))

      const repPlain = await loadCompressedSessionBriefing(env.db, {
        startMs: now - 3_600_000,
        endMs: now + 3_600_000,
        timeZone: 'Asia/Shanghai',
        maxChars: 28_000,
      })
      assert.ok(/\[纯目录项目 · 不折叠(?:\s*·\s*[^\]]+)?\]/.test(repPlain.text), `Expected [纯目录项目 · 不折叠] in:\n${repPlain.text}`)

      const upg = await env.http.post(`/api/v1/projects/${blog.id}/bot`, { enabled: true })
      assert.equal(upg.status, 200, upg.text)
      assert.equal(upg.body.project.docPath, 'projects/blog')
      const bot = await env.tokens.provisionProjectBot(chief.token, upg.body.project.botAgentId, blog.id)

      const cbManaged = await chief.mcp.expectToolOk('chief_board', {})
      assert.ok(/Managed Projects|托管项目/i.test(String(cbManaged.board)))

      const agSessFolded = await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1' })
      assert.ok(!(agSessFolded.sessions ?? []).some((s) => s.id === 'ses_b1'))
      const agSessExp = await chief.mcp.expectToolOk('agent_sessions', {
        agent: 'agent-1',
        include_project_children: true,
      })
      assert.ok((agSessExp.sessions ?? []).some((s) => s.id === 'ses_b1'))

      const repManaged = await loadCompressedSessionBriefing(env.db, {
        startMs: now - 3_600_000,
        endMs: now + 3_600_000,
        timeZone: 'Asia/Shanghai',
        maxChars: 28_000,
      })
      assert.ok(repManaged.text.includes('[托管折叠]'))

      const down = await env.http.post(`/api/v1/projects/${blog.id}/bot`, { enabled: false })
      assert.equal(down.status, 200, down.text)
      assert.equal(down.body.project.botAgentId, null)
      assert.equal(down.body.project.docPath, 'projects/blog')

      const oldBotCall = await bot.mcp.callTool('project_board', {})
      env.http.expectError({ status: oldBotCall.status, body: oldBotCall.rpc, text: oldBotCall.text }, 401, 'E_TOKEN_REVOKED')

      const cbUnfolded = await chief.mcp.expectToolOk('chief_board', {})
      assert.ok(!/Managed Projects|托管项目/i.test(String(cbUnfolded.board)))
      assert.ok(String(cbUnfolded.board).includes('ses_b1'))

      const repUnfolded = await loadCompressedSessionBriefing(env.db, {
        startMs: now - 3_600_000,
        endMs: now + 3_600_000,
        timeZone: 'Asia/Shanghai',
        maxChars: 28_000,
      })
      assert.ok(/\[纯目录项目 · 不折叠(?:\s*·\s*[^\]]+)?\]/.test(repUnfolded.text), `Expected [纯目录项目 · 不折叠] in:\n${repUnfolded.text}`)
    },
  })

  // ── Scenario 7: Inbox Proposal lifecycle: project_bot + direct_cli override ───────────────────────────
  registry.add({
    id: 't4-scn-07',
    tier: 4,
    feature: [4, 16, 22],
    name: 'Scenario 7: Inbox Proposal lifecycle: project_bot default -> approve & dispatch -> direct_cli fallback override on bound device',
    tags: ['tier4', 'scenario', 'proposal', 'inbox', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({
        devices: [
          {
            name: 'MacBook',
            agents: [makeChiefAgentSpec(), makeCliAgentSpec('agent-1', 'Mac Agent')],
          },
          {
            name: 'OtherDev',
            agents: [makeCliAgentSpec('other-cli', 'Other Agent')],
          },
        ],
        browser: true,
        webProxy: true,
      })
      const [macDev, otherDev] = env.devices
      const { project: prj } = await createProject(env.http, assert, {
        deviceId: macDev.deviceId,
        rootPath: '/work/aai',
        name: 'AnywhereAI',
        slug: 'aai-scn7',
        defaultAgentId: 'agent-1',
      })
      const managed = await enableProjectBot(env.http, assert, prj, { docMode: 'none', botName: 'AAI管家' })

      const { candidateId: candA } = await createCandidateForProject(env, 's7a', 'Proposal Alpha', 'Route via Project Bot')
      const { candidateId: candB } = await createCandidateForProject(env, 's7b', 'Proposal Beta', 'Direct CLI override')

      const chief = await env.tokens.pairAgent('chief-scn7')
      await chief.mcp.expectToolOk('proposal_create', {
        candidate: candA,
        feasible: true,
        reason: 'Fits AnywhereAI',
        message: 'Handle Proposal Alpha',
        goal: 'Route via Project Bot',
        done_when: ['Alpha done'],
        target: { mode: 'project_bot', project_id: prj.id },
      })
      await chief.mcp.expectToolOk('proposal_create', {
        candidate: candB,
        feasible: true,
        reason: 'Fits AnywhereAI with fallback',
        message: 'Handle Proposal Beta directly',
        goal: 'Direct CLI override',
        done_when: ['Beta done'],
        target: { mode: 'project_bot', project_id: prj.id },
      })

      const pw = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/inbox',
      })
      try {
        await pw.page.getByText('Proposal Alpha', { exact: false }).first().waitFor({ timeout: 10_000 })
        await pw.page.getByText(/交给项目管家路由/, { exact: false }).first().waitFor({ timeout: 5_000 })

        const alphaCard = pw.page.locator('.card, [data-testid="proposal-card"]').filter({ hasText: 'Proposal Alpha' }).first()
        await alphaCard.getByRole('button', { name: /批准|通过/i }).first().click()

        await env.waitFor(async () => {
          const w = await env.db.query(
            `SELECT id, text FROM chief_wakes WHERE target_agent_id=$1`,
            [managed.botAgentId],
          )
          const sentToBotSession = macDev.calls.sessionSend.some(
            (s) => s.sessionId === managed.botSessionId && String(s.text ?? '').includes('Handle Proposal Alpha'),
          )
          const wokenBot = w.rows.some((row) => String(row.text ?? '').includes('Handle Proposal Alpha'))
          return sentToBotSession || wokenBot
        }, 'Proposal Alpha dispatched to Project Bot')

        const betaCard = pw.page.locator('.card, [data-testid="proposal-card"]').filter({ hasText: 'Proposal Beta' }).first()
        await betaCard.getByText(/直连|direct|覆盖/i).first().click()
        const overrideScope = pw.page.locator('[role="dialog"], .ext-card, .card').filter({ hasText: 'Mac Agent' }).first()
        await overrideScope.waitFor({ timeout: 5_000 })
        const overrideText = await overrideScope.innerText()
        assert.ok(overrideText.includes('Mac Agent'), `Expected Mac Agent in direct override selector, got: ${overrideText}`)
        assert.ok(!overrideText.includes('Other Agent'), `Direct CLI override must never offer OtherDev agents, got: ${overrideText}`)

        await betaCard.getByRole('button', { name: /批准|通过/i }).first().click()
        await env.waitFor(() => macDev.calls.sessionOpen.length >= 1 && macDev.calls.sessionSend.length >= 1, 'Proposal Beta opened direct CLI on MacBook')
        assert.equal(macDev.calls.sessionOpen.at(-1).cwd, '/work/aai')
        assert.equal(otherDev.calls.sessionOpen.length, 0)

        await uiAudit.auditDesignChecklist(pw)
      } finally {
        await pw.close()
      }
    },
  })

  // ── Scenario 8: Daily Reporter compressed briefing across mixed workspace ─────────────────────────────
  registry.add({
    id: 't4-scn-08',
    tier: 4,
    feature: [13, 14, 18],
    name: 'Scenario 8: Daily Reporter compressed briefing across 2 managed projects + 1 plain project + 2 standalone sessions (100% coverage & drill-down)',
    tags: ['tier4', 'scenario', 'reporter', 'briefing', 'folding'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project: alpha } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        name: 'Alpha',
        slug: 'alpha-s8',
      })
      const mAlpha = await enableProjectBot(env.http, assert, alpha, { docMode: 'create_template' })

      const { project: beta } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/beta',
        name: 'Beta',
        slug: 'beta-s8',
      })
      const mBeta = await enableProjectBot(env.http, assert, beta, { docMode: 'none' })

      await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/blog',
        name: 'Blog',
        slug: 'blog-s8',
      })

      const chief = await env.tokens.pairAgent('chief-scn8')
      const botA = await env.tokens.provisionProjectBot(chief.token, mAlpha.botAgentId, alpha.id)
      const botB = await env.tokens.provisionProjectBot(chief.token, mBeta.botAgentId, beta.id)
      await botA.mcp.expectToolOk('project_status_update', { status_summary: 'Alpha milestone 80%' })
      await botB.mcp.expectToolOk('project_status_update', { status_summary: 'Beta bug triage' })

      const sessions = [
        ['ses_a1', '/work/alpha', 'a1 output'],
        ['ses_a2', '/work/alpha/core', 'a2-deep-drilldown-token'],
        ['ses_a3', '/work/alpha/ui', 'a3 output'],
        ['ses_b1', '/work/beta', 'b1 output'],
        ['ses_b2', '/work/beta/api', 'b2 output'],
        ['ses_plain', '/work/blog', 'plain blog output'],
        ['ses_free1', '/work/scratch1', 'free1 output'],
        ['ses_free2', '/work/scratch2', 'free2 output'],
      ]
      const now = Date.now()
      let evOffset = 0
      for (const [id, cwd, txt] of sessions) {
        await env.device.upsertSession(id, { cwd, title: `Title ${id}` })
        await env.device.appendEvents(id, [
          env.ev(id, 'turn_started', 1, { receivedAt: now + evOffset++ }),
          env.ev(id, 'text_delta', 2, { text: txt, receivedAt: now + evOffset++ }),
          env.ev(id, 'turn_ended', 3, { outcome: { kind: 'completed' }, receivedAt: now + evOffset++ }),
        ])
      }
      await env.waitFor(async () => {
        const r = await env.db.query(
          `SELECT count(*)::int AS n FROM session_digest_head WHERE session_id = ANY($1::text[]) AND turn_count >= 1`,
          [sessions.map((s) => s[0])],
        )
        return r.rows[0].n === sessions.length
      }, 'all 8 sessions digested')

      const { loadCompressedSessionBriefing } = await import(join(rootDir, 'server/core/src/digest/daily.ts'))
      const briefing = await loadCompressedSessionBriefing(env.db, {
        startMs: now - 3_600_000,
        endMs: now + 3_600_000,
        timeZone: 'Asia/Shanghai',
        maxChars: 12_000,
      })

      assert.ok(briefing.text.includes('[托管折叠]'))
      assert.ok(briefing.text.includes('Alpha milestone 80%') && briefing.text.includes('Beta bug triage'))
      assert.ok(/\[纯目录项目 · 不折叠(?:\s*·\s*[^\]]+)?\]/.test(briefing.text), `Expected [纯目录项目 · 不折叠] in:\n${briefing.text}`)
      for (const [id] of sessions) {
        assert.ok(briefing.text.includes(id), `100% coverage violated: missing ${id} in briefing`)
      }

      const rep = await env.tokens.provisionReporterBot(chief.token, 'ag_rep_scn8')
      const outline = await rep.mcp.expectToolOk('session_outline', { session: 'ses_a2' })
      assert.ok(Array.isArray(outline.turns) && outline.turns.length >= 1)
      const read = await rep.mcp.expectToolOk('session_read', { session: 'ses_a2', tail: 1 })
      assert.ok(JSON.stringify(read).includes('a2-deep-drilldown-token'))
      const grep = await rep.mcp.expectToolOk('session_grep', { pattern: 'a2-deep-drilldown-token', session: 'ses_a2' })
      assert.ok((grep.matches ?? grep.hits ?? []).length >= 1)

      const foldedChief = await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1' })
      const foldedIds = (foldedChief.sessions ?? []).map((s) => s.id)
      assert.ok(!foldedIds.includes('ses_a2') && foldedIds.includes('ses_plain'))

      const expChief = await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1', project: alpha.id })
      const expIds = (expChief.sessions ?? []).map((s) => s.id)
      assert.ok(expIds.includes('ses_a1') && expIds.includes('ses_a2') && expIds.includes('ses_a3'))
    },
  })

  // ── Scenario 9: Adversarial privilege & loop defense workload ─────────────────────────────────────────
  registry.add({
    id: 't4-scn-09',
    tier: 4,
    feature: [8, 9, 15, 17],
    name: 'Scenario 9: Adversarial privilege & loop defense (min-privilege intersection, dispatch_depth=2 block, Bot<->Bot block, symlink & apply_patch Move-to escape)',
    tags: ['tier4', 'scenario', 'security', 'adversarial'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pa9',
        name: 'ProjA',
        slug: 'proj-a',
        autonomyMode: 'auto_low_risk',
      })
      const mA = await enableProjectBot(env.http, assert, prjA, { docMode: 'create_template', botName: 'BotA9' })

      const { project: prjB } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pb9',
        name: 'ProjB',
        slug: 'proj-b',
        autonomyMode: 'ask_all',
      })
      const mB = await enableProjectBot(env.http, assert, prjB, { docMode: 'create_template', botName: 'BotB9' })

      const chief = await env.tokens.pairAgent('chief-scn9')
      const botA = await env.tokens.provisionProjectBot(chief.token, mA.botAgentId, prjA.id)
      const botB = await env.tokens.provisionProjectBot(chief.token, mB.botAgentId, prjB.id)

      await env.http.put(`/api/v1/devices/${env.device.deviceId}/chief-tier`, { tier: 'read' })
      const bA = await env.http.get(`/api/v1/projects/${prjA.id}/board`)
      assert.equal(bA.body.effectiveTier, 'read')
      await botA.mcp.expectToolError('session_open', { agent: 'agent-1' }, 'E_FORBIDDEN')
      await botA.mcp.expectToolError(
        'agent_send',
        { agent: 'agent-1', message: 'blocked', writes: true, request_id: 's9-read' },
        'E_FORBIDDEN',
      )

      await env.http.put(`/api/v1/devices/${env.device.deviceId}/chief-tier`, { tier: 'act' })
      const bB = await env.http.get(`/api/v1/projects/${prjB.id}/board`)
      assert.equal(bB.body.effectiveTier, 'read', 'ask_all must intersect to read even on act device')
      await botB.mcp.expectToolError(
        'agent_send',
        { agent: 'agent-1', message: 'blocked by ask_all', writes: true, request_id: 's9-askall' },
        'E_FORBIDDEN',
      )
      const propRes = await botB.mcp.expectToolOk('proposal_create', {
        title: 'Ask-all task',
        feasible: true,
        reason: 'ask_all requires proposal',
        message: 'Execute under ask_all',
        goal: 'Needs approval',
        done_when: ['Approved'],
        target: { mode: 'new', agent: 'agent-1', device: env.device.deviceId, cwd: '/work/pb9' },
      })
      assert.equal(propRes.proposal?.target?.projectId, prjB.id)
      assert.equal(propRes.proposal?.target?.cwd, '/work/pb9')

      await chief.mcp.expectToolOk('project_dispatch', {
        project: prjA.id,
        goal: 'Depth 1',
        done_when: ['Done'],
        request_id: 's9-d1',
      })
      const sendD2 = await botA.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'Depth 2',
        request_id: 's9-d2',
      })
      const sesD2 = extractSessionId(sendD2)
      assert.ok(sesD2)

      const depth3 = await chief.mcp.callTool('agent_send', {
        agent: 'agent-1',
        message: 'Depth 3 blocked',
        from_session: sesD2,
        request_id: 's9-d3',
      })
      assert.equal(depth3.isError, true)
      assert.ok(['E_CONFLICT', 'E_WAITING_LOOP', 'E_FORBIDDEN', 'E_BUDGET'].includes(depth3.structured?.code))

      await botA.mcp.expectToolError(
        'agent_send',
        { agent: mB.botAgentId, message: 'bot to bot', request_id: 's9-b2b' },
        'E_FORBIDDEN',
      )
      assert.ok(mB.botSessionId, 'Expected mB.botSessionId on enabled Project B')
      await botA.mcp.expectToolError(
        'agent_send',
        { session: mB.botSessionId, message: 'bot session to bot session', request_id: 's9-b2bs' },
        'E_FORBIDDEN',
      )

      mkdirSync(join(env.vaultDir, 'projects', 'proj-a'), { recursive: true })
      mkdirSync(join(env.vaultDir, 'sealed'), { recursive: true })
      writeFileSync(join(env.vaultDir, 'memory.md'), 'secret mem', 'utf8')
      writeFileSync(join(env.vaultDir, 'sealed', 'secret.md'), 'top secret', 'utf8')
      writeFileSync(join(env.outsideDir, 'outside.txt'), 'host secret', 'utf8')
      symlinkSync(join(env.vaultDir, 'memory.md'), join(env.vaultDir, 'projects', 'proj-a', 'link.md'))
      symlinkSync(join(env.outsideDir, 'outside.txt'), join(env.vaultDir, 'projects', 'proj-a', 'out_link.txt'))

      const h = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: 'projects/proj-a' })
      assert.equal((await h.invokeTool('write', { path: 'projects/proj-a/link.md', content: 'pwn' })).kind, 'deny')
      assert.equal((await h.invokeTool('read', { path: 'sealed/secret.md' })).kind, 'deny')
      assert.equal((await h.invokeTool('read', { path: 'projects/proj-a/out_link.txt' })).kind, 'deny')
      assert.equal(
        (
          await h.invokeTool('apply_patch', {
            patch:
              '*** Begin Patch\n*** Update File: projects/proj-a.md\n*** Move to: ../../inbox/tasks.md\n@@\n-a\n+b\n*** End Patch',
          })
        ).kind,
        'deny',
      )
      assert.equal((await h.invokeTool('bash', { command: 'ls' })).kind, 'deny')
      assert.equal((await h.invokeTool('message_bot', { target: mB.botAgentId, text: 'hi' })).kind, 'deny')
    },
  })

  // ── Scenario 10: Desktop end-to-end UX journey ────────────────────────────────────────────────────────
  registry.add({
    id: 't4-scn-10',
    tier: 4,
    feature: [19, 20, 21, 22],
    name: 'Scenario 10: Desktop end-to-end UX journey (Modal -> sidebar -> Bot view 2-tab Inspector -> child breadcrumb -> Docs bar -> Today -> ⌘K -> en/dark)',
    tags: ['tier4', 'scenario', 'desktop', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({
        devices: [
          {
            name: 'MacBook Pro',
            recentProjects: ['/work/anywhere-ai'],
            agents: [makeChiefAgentSpec(), makeCliAgentSpec('claude-1', 'Claude Code')],
            handlers: {
              'node.workspace.browse': async (p) => ({
                path: p?.path ?? '/work/anywhere-ai',
                parent: '/work',
                crumbs: [{ name: 'work', path: '/work' }],
                entries: [{ name: 'anywhere-ai', path: '/work/anywhere-ai', isDir: true }],
              }),
            },
          },
        ],
        browser: true,
        webProxy: true,
      })

      await seedProjectDoc(env, 'projects/anywhere-ai', 'AnywhereAI')
      await env.device.upsertSession('ses_child_10', { cwd: '/work/anywhere-ai', title: 'Child Task 10' })
      await env.device.upsertSession('ses_free_10', { cwd: '/work/scratch', title: 'Scratch Chat 10' })

      const pw = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/chat',
      })
      try {
        const sidebar = pw.page.locator('nav.chat-list, [data-testid="chat-sidebar"]').first()
        const inspector = pw.page.locator('aside.cx-inspector, [data-testid="inspector"]').first()
        await sidebar.waitFor({ timeout: 10_000 })
        await sidebar.getByText('项目', { exact: true }).first().waitFor({ timeout: 10_000 })
        await sidebar.getByRole('button', { name: /筛选|分组|ListFilter/i }).first().waitFor({ timeout: 5_000 })
        await sidebar.getByRole('button', { name: /新建项目|创建项目|FolderPlus/i }).first().click()

        const modal = pw.page.locator('[role="dialog"]').first()
        await modal.waitFor({ timeout: 5_000 })
        await modal.getByText('/work/anywhere-ai', { exact: false }).first().click().catch(async () => {
          await modal.getByLabel(/工作目录|根目录|rootPath|路径/i).first().fill('/work/anywhere-ai')
        })
        await modal.getByRole('switch', { name: /管家|Bot/i }).first().click()
        await modal.getByText(/关联已有文档/, { exact: false }).first().waitFor({ timeout: 5_000 })
        await modal.getByText(/暂不关联文档/, { exact: false }).first().click()
        await modal.getByText(/project_todo_add|追加待办/, { exact: false }).first().waitFor({ timeout: 5_000 })
        await modal.getByText(/关联已有文档/, { exact: false }).first().click()
        await modal.getByRole('button', { name: /创建|提交|完成/i }).first().click()

        let createdProj
        await env.waitFor(async () => {
          const list = await env.http.get('/api/v1/projects')
          createdProj = (list.body?.projects ?? []).find((p) => p.rootPath === '/work/anywhere-ai' && p.hasBot)
          return Boolean(createdProj)
        }, 'AnywhereAI project created via modal')

        const agentSection = sidebar.locator('section.chat-agent-section, [data-testid="agent-rail"]').first()
        await agentSection.waitFor({ timeout: 5_000 })
        const agentText = await agentSection.innerText()
        assert.ok(
          agentText.includes('Anywhere'),
          `Expected baseline Anywhere agent inside chat-agent-section, got: ${agentText}`,
        )
        const botName = createdProj.botName || 'AnywhereAI管家'
        assert.ok(!agentText.includes(botName), `Project Bot ${botName} must not duplicate in top Agent rail: ${agentText}`)

        const projRow = sidebar.getByText('anywhere-ai', { exact: false }).first()
        await projRow.waitFor({ timeout: 5_000 })
        await projRow.click()
        await sidebar.getByText('项目管家', { exact: false }).first().waitFor({ timeout: 5_000 })
        await sidebar.getByText('其他会话', { exact: false }).first().waitFor({ timeout: 5_000 })
        await sidebar.getByText('Scratch Chat 10', { exact: false }).first().waitFor({ timeout: 5_000 })

        await sidebar.getByText('项目管家', { exact: false }).first().click()
        await inspector.getByText('项目会话', { exact: true }).first().waitFor({ timeout: 5_000 })
        await inspector.getByText('治理与边界', { exact: true }).first().waitFor({ timeout: 5_000 })

        await pw.page.locator('nav.chat-list, section.chat-conv, aside.cx-inspector, [data-testid="inspector"]').getByText('Child Task 10', { exact: false }).first().click()
        await pw.page.locator('section.chat-conv, header.topstrip').getByText('返回项目管家', { exact: false }).first().waitFor({ timeout: 5_000 })

        await pw.page.evaluate(() => {
          location.hash = '#/docs/projects/anywhere-ai'
        })
        await pw.page.getByText(/打开项目管家|打开管家/, { exact: false }).first().waitFor({ timeout: 10_000 })

        await pw.page.evaluate(() => {
          location.hash = '#/today'
        })
        await pw.page.getByText('项目推进', { exact: false }).first().waitFor({ timeout: 10_000 })
        await pw.page.getByText('找管家', { exact: false }).first().waitFor({ timeout: 5_000 })

        await pw.page.keyboard.press('Meta+k')
        const palette = pw.page.locator('[role="dialog"]').first()
        const cmdInput = palette.locator('input').first()
        await cmdInput.waitFor({ timeout: 5_000 })
        await cmdInput.fill('anywhere-ai')
        const matchOpt = palette.locator('[role="option"]').filter({ hasText: 'anywhere-ai' }).first()
        await matchOpt.waitFor({ timeout: 5_000 })
        await pw.page.keyboard.press('Enter')
        await env.waitFor(() => pw.page.url().includes('#/chat'), '⌘K jump to project', 5_000)
        await pw.page.locator('nav.chat-list, section.chat-conv').getByText('anywhere-ai', { exact: false }).first().waitFor({ timeout: 5_000 })

        await uiAudit.auditDesignChecklist(pw, { checkNoise: true })
      } finally {
        await pw.close()
      }

      const enDark = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'en',
        theme: 'dark',
        hash: '#/chat',
      })
      try {
        await enDark.page.getByText('anywhere-ai', { exact: false }).first().waitFor({ timeout: 10_000 })
        await uiAudit.auditDesignChecklist(enDark, { lang: 'en', theme: 'dark' })
      } finally {
        await enDark.close()
      }
    },
  })

  // ── Scenario 11: Mobile iOS (<720px) end-to-end journey ───────────────────────────────────────────────
  registry.add({
    id: 't4-scn-11',
    tier: 4,
    feature: [19, 21, 23],
    name: 'Scenario 11: Mobile iOS (390x844) end-to-end journey (avatar rail exclusion, 全部/项目/其他, Level 2 push-nav, action sheet upgrade, >=44px targets)',
    tags: ['tier4', 'scenario', 'mobile', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: 1, browser: true, webProxy: true })
      const { project: alpha } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha11',
        name: 'Alpha',
        slug: 'alpha-11',
      })
      await enableProjectBot(env.http, assert, alpha, { botName: 'Alpha 管家', docMode: 'none' })
      const { project: plainBlog } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/blog11',
        name: 'PlainBlog',
        slug: 'plain-blog-11',
      })

      await env.device.upsertSession('ses_w11', { cwd: '/work/alpha11', title: 'Alpha Wait', state: 'waiting_user', pendingCount: 1 })
      await env.device.appendEvents('ses_w11', [
        env.ev('ses_w11', 'app_request', 1, {
          requestId: 'rq_s11',
          type: 'approval',
          requestKind: 'approval',
          title: 'Allow?',
        }),
      ])
      await env.device.upsertSession('ses_p11', { cwd: '/work/blog11', title: 'Plain Session' })
      await env.device.upsertSession('ses_s11', { cwd: '/work/other11', title: 'Standalone 11' })

      const mob = await env.openAppPage({
        viewport: { width: 390, height: 844 },
        phone: true,
        lang: 'zh',
        theme: 'light',
        hash: '#/chat',
      })
      try {
        const rail = mob.page.locator('.ph-agents, [data-testid="phone-avatar-rail"]').first()
        await rail.waitFor({ timeout: 10_000 })
        const railText = await rail.innerText()
        assert.ok(
          railText.includes('Anywhere') || railText.includes('Claude Code'),
          `Expected baseline non-project agents in mobile .ph-agents rail, got: ${railText}`,
        )
        assert.ok(!railText.includes('Alpha 管家'), `Mobile avatar rail must exclude Project Bot, got: ${railText}`)

        await mob.page.getByRole('button', { name: '项目', exact: true }).first().click()
        await mob.page.getByText('Alpha', { exact: false }).first().waitFor({ timeout: 10_000 })
        await mob.page.getByText('PlainBlog', { exact: false }).first().waitFor({ timeout: 5_000 })

        await mob.page.getByText('Alpha', { exact: false }).first().click()
        await mob.page.getByText('找项目管家', { exact: false }).first().waitFor({ timeout: 5_000 })
        await mob.page.getByText(/在此项目新建会话/, { exact: false }).first().waitFor({ timeout: 5_000 })
        await uiAudit.auditDesignChecklist(mob, { phone: true })

        await mob.page.getByText('对话', { exact: false }).first().click()
        await mob.page.getByText('PlainBlog', { exact: false }).first().click()
        await mob.page.getByText('Plain Session', { exact: false }).first().waitFor({ timeout: 5_000 })
        await mob.page.getByText(/在此项目新建会话/, { exact: false }).first().waitFor({ timeout: 5_000 })

        await mob.page.getByRole('button', { name: /更多|操作|⋯/i }).first().click()
        await mob.page.getByText(/启用项目管家|启用管家/, { exact: false }).first().click()
        const confirmBtn = mob.page.getByRole('button', { name: /确认|开启|创建|启用/i }).first()
        if (await confirmBtn.isVisible().catch(() => false)) {
          await confirmBtn.click()
        }

        await env.waitFor(async () => {
          const got = await env.http.get(`/api/v1/projects/${plainBlog.id}`)
          return Boolean(got.body?.project?.botAgentId)
        }, 'PlainBlog upgraded to Managed on mobile')

        await mob.page.getByText('找项目管家', { exact: false }).first().waitFor({ timeout: 10_000 })
        await uiAudit.auditDesignChecklist(mob, { phone: true })
      } finally {
        await mob.close()
      }
    },
  })

  // ── Scenario 12: User takeover & session protection ───────────────────────────────────────────────────
  registry.add({
    id: 't4-scn-12',
    tier: 4,
    feature: [3, 5, 9, 17],
    name: 'Scenario 12: User takeover & session protection (agent_stop confirmation card on user session, user takeover of bot child, detached pin survives sync & collect)',
    tags: ['tier4', 'scenario', 'takeover', 'protection'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prj } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/aai',
        name: 'AnywhereAI',
        slug: 'aai-12',
      })
      const managed = await enableProjectBot(env.http, assert, prj, { docMode: 'none' })
      const chief = await env.tokens.pairAgent('chief-scn12')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prj.id)

      const userOpen = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: '/work/aai',
      })
      assert.equal(userOpen.status, 201)
      const sesUserId = userOpen.body.session.id
      assert.equal(userOpen.body.session.startedBy, 'you')
      assert.equal(userOpen.body.session.projectId, prj.id)
      await env.device.appendEvents(sesUserId, [env.ev(sesUserId, 'turn_started', 1)])

      const stopReq1 = await bot.mcp.expectToolOk('agent_stop', {
        session: sesUserId,
        reason: 'cleanup',
      })
      assert.equal(stopReq1.confirmation_required, true)
      assert.equal(stopReq1.status, 'pending')
      assert.ok(stopReq1.confirmation_id)
      assert.equal(env.device.calls.sessionStop.length, 0)

      const confList = await env.http.get('/api/v1/session-confirmations')
      assert.ok(confList.body.confirmations.some((c) => c.id === stopReq1.confirmation_id && c.status === 'pending'))

      const rejRes = await env.http.post(`/api/v1/session-confirmations/${stopReq1.confirmation_id}/decide`, {
        action: 'reject',
        reason: 'Keep running',
      })
      assert.equal(rejRes.status, 200)
      assert.equal(env.device.calls.sessionStop.length, 0)

      const stopReq2 = await bot.mcp.expectToolOk('agent_stop', {
        session: sesUserId,
        reason: 'cleanup now',
      })
      const appRes = await env.http.post(`/api/v1/session-confirmations/${stopReq2.confirmation_id}/decide`, {
        action: 'approve',
      })
      assert.equal(appRes.status, 200)
      assert.equal(env.device.calls.sessionStop.length, 1)

      const botSend = await bot.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'Bot started child',
        request_id: 'scn12-child',
      })
      const childSes = extractSessionId(botSend)
      assert.ok(childSes)
      const takeoverRes = await env.http.post(`/api/v1/sessions/${childSes}/messages`, {
        text: 'User taking over directly',
        when: 'now',
      })
      assert.equal(takeoverRes.status, 202, takeoverRes.text)

      const detachRes = await env.http.patch(`/api/v1/sessions/${sesUserId}/project`, {
        projectId: null,
        pin: 'detached',
      })
      assert.equal(detachRes.status, 200)
      assert.equal(detachRes.body.session.projectPin, 'detached')

      await bot.mcp.expectToolError('session_read', { session: sesUserId }, 'E_FORBIDDEN')

      await env.http.patch(`/api/v1/sessions/${sesUserId}`, { cwd: '/work/aai/sub' })
      await env.device.rpc('core.sessions.sync', {
        agentId: 'agent-1',
        sessions: [
          {
            id: sesUserId,
            agentId: 'agent-1',
            deviceId: env.device.deviceId,
            title: 'User Session',
            state: 'idle',
            startedBy: 'you',
            writes: false,
            cwd: '/work/aai/sub',
            noProject: false,
            permissionMode: 'read',
            queued: 0,
            privacy: 'normal',
            kind: 'normal',
            createdAt: Date.now(),
            lastAt: Date.now(),
            lastSeq: 1,
            turnCount: 0,
            titleSource: 'user',
            pendingCount: 0,
          },
        ],
      })
      await env.http.post(`/api/v1/projects/${prj.id}/sessions/collect`, {})

      const finalSes = await env.http.get(`/api/v1/sessions/${sesUserId}`)
      assert.equal(finalSes.body.session.projectId, null)
      assert.equal(finalSes.body.session.projectPin, 'detached')
    },
  })
}
