import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_BOT_TOOLS } from '../../../packages/protocol/src/project.ts'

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

function extractSessionId(res) {
  return res?.session_id ?? res?.sessionId ?? res?.session?.id
}

export function registerTests(registry) {
  // ── 1. t3-pair-01 (F1 + F3) ───────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-01',
    tier: 3,
    feature: [1, 3],
    name: '0049_projects archive/rebind interacts cleanly with deepest-prefix attribution and manual/detached pins',
    tags: ['tier3', 'pairwise', 'phase1', 'm1', 'f01', 'f03'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const devId = env.device.deviceId

      const { project: prjRoot } = await createProject(env.http, assert, {
        deviceId: devId,
        rootPath: '/work/mono',
        slug: 'mono-root',
      })
      const { project: prjChild } = await createProject(env.http, assert, {
        deviceId: devId,
        rootPath: '/work/mono/apps/web',
        slug: 'mono-web',
      })

      const resAuto = await env.http.post('/api/v1/sessions', {
        deviceId: devId,
        agentId: 'agent-1',
        cwd: '/work/mono/apps/web/src',
      })
      assert.equal(resAuto.status, 201, resAuto.text)
      assert.equal(resAuto.body.session.projectId, prjChild.id)
      assert.equal(resAuto.body.session.projectPin, 'auto')

      const resManual = await env.http.post('/api/v1/sessions', {
        deviceId: devId,
        agentId: 'agent-1',
        cwd: '/work/mono/apps/web',
      })
      assert.equal(resManual.status, 201, resManual.text)
      const sesManualId = resManual.body.session.id
      const pinManual = await env.http.patch(`/api/v1/sessions/${sesManualId}/project`, {
        projectId: prjRoot.id,
        pin: 'manual',
      })
      assert.equal(pinManual.status, 200, pinManual.text)
      assert.equal(pinManual.body.session.projectId, prjRoot.id)
      assert.equal(pinManual.body.session.projectPin, 'manual')

      const resDetached = await env.http.post('/api/v1/sessions', {
        deviceId: devId,
        agentId: 'agent-1',
        cwd: '/work/mono/apps/web',
      })
      assert.equal(resDetached.status, 201, resDetached.text)
      const sesDetachedId = resDetached.body.session.id
      const pinDetach = await env.http.patch(`/api/v1/sessions/${sesDetachedId}/project`, {
        projectId: null,
        pin: 'detached',
      })
      assert.equal(pinDetach.status, 200, pinDetach.text)
      assert.equal(pinDetach.body.session.projectId, null)
      assert.equal(pinDetach.body.session.projectPin, 'detached')

      const delRes = await env.http.del(`/api/v1/projects/${prjChild.id}`)
      assert.equal(delRes.status, 200, delRes.text)
      assert.equal(delRes.body.project.status, 'archived')

      const resAfterArchive = await env.http.post('/api/v1/sessions', {
        deviceId: devId,
        agentId: 'agent-1',
        cwd: '/work/mono/apps/web/components',
      })
      assert.equal(resAfterArchive.status, 201, resAfterArchive.text)
      assert.equal(
        resAfterArchive.body.session.projectId,
        prjRoot.id,
        'Archived child project must be excluded so deepest-prefix falls back to parent',
      )

      const { project: prjChildV2 } = await createProject(env.http, assert, {
        deviceId: devId,
        rootPath: '/work/mono/apps/web',
        slug: 'mono-web-v2',
      })
      assert.notEqual(prjChildV2.id, prjChild.id)

      const resAfterRebind = await env.http.post('/api/v1/sessions', {
        deviceId: devId,
        agentId: 'agent-1',
        cwd: '/work/mono/apps/web/pages',
      })
      assert.equal(resAfterRebind.status, 201, resAfterRebind.text)
      assert.equal(resAfterRebind.body.session.projectId, prjChildV2.id)

      const patchDetach = await env.http.patch(`/api/v1/sessions/${sesDetachedId}`, {
        cwd: '/work/mono/apps/web/next',
      })
      assert.equal(patchDetach.status, 200, patchDetach.text)
      assert.equal(patchDetach.body.session.projectId, null)
      assert.equal(patchDetach.body.session.projectPin, 'detached')

      const manualCheck = await env.http.get(`/api/v1/sessions/${sesManualId}`)
      assert.equal(manualCheck.status, 200, manualCheck.text)
      assert.equal(manualCheck.body.session.projectId, prjRoot.id)
      assert.equal(manualCheck.body.session.projectPin, 'manual')

      const digestSessions = [resAfterRebind.body.session.id, sesManualId, sesDetachedId]
      const now = Date.now()
      for (const sid of digestSessions) {
        await env.device.appendEvents(sid, [
          env.ev(sid, 'turn_started', 1, { receivedAt: now }),
          env.ev(sid, 'text_delta', 2, { text: `digest check ${sid}`, receivedAt: now + 1 }),
          env.ev(sid, 'turn_ended', 3, { outcome: { kind: 'completed' }, receivedAt: now + 2 }),
        ])
      }
      let headById = new Map()
      await env.waitFor(async () => {
        const headRows = await env.db.query(
          `SELECT session_id, project_id FROM session_digest_head WHERE session_id = ANY($1::text[])`,
          [digestSessions],
        )
        headById = new Map(headRows.rows.map((r) => [r.session_id, r.project_id]))
        return headRows.rows.length === digestSessions.length
      }, 'session_digest_head rows materialized for t3-pair-01')

      assert.equal(headById.get(resAfterRebind.body.session.id), prjChildV2.id)
      assert.equal(headById.get(sesManualId), prjRoot.id)
      assert.equal(headById.get(sesDetachedId), null)

      const projRows = await env.db.query(
        `SELECT id, status FROM projects WHERE device_id=$1 AND root_path='/work/mono/apps/web' ORDER BY created_at`,
        [devId],
      )
      assert.equal(projRows.rows.length, 2)
      assert.equal(projRows.rows[0].status, 'archived')
      assert.equal(projRows.rows[1].status, 'active')
    },
  })

  // ── 2. t3-pair-02 (F3 + F4) ───────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-02',
    tier: 3,
    feature: [3, 4],
    name: 'Deepest-prefix auto-attributed sessions obey same-device execution lock and E_DEVICE_OFFLINE across multi-device identical paths',
    tags: ['tier3', 'pairwise', 'phase1', 'm1', 'f03', 'f04'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 2 })
      const [devA, devB] = env.devices

      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/mono',
        slug: 'mono-a',
      })
      const { project: prjANest } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/mono/web',
        slug: 'mono-a-web',
      })
      const { project: prjB } = await createProject(env.http, assert, {
        deviceId: devB.deviceId,
        rootPath: '/work/mono',
        slug: 'mono-b',
      })
      assert.ok(prjA.id && prjANest.id && prjB.id)

      const sesARes = await env.http.post('/api/v1/sessions', {
        deviceId: devA.deviceId,
        agentId: 'agent-1',
        cwd: '/work/mono/web/src',
      })
      assert.equal(sesARes.status, 201, sesARes.text)
      const sesA = sesARes.body.session
      assert.equal(sesA.projectId, prjANest.id)
      assert.equal(sesA.deviceId, devA.deviceId)

      const sendOk = await env.http.post(`/api/v1/sessions/${sesA.id}/messages`, {
        text: 'build',
        when: 'now',
      })
      assert.equal(sendOk.status, 202, sendOk.text)
      assert.equal(devA.calls.sessionSend.length, 1)
      assert.equal(devB.calls.sessionSend.length, 0)

      await devA.disconnect()

      const sendOffline = await env.http.post(`/api/v1/sessions/${sesA.id}/messages`, {
        text: 'build again while offline',
        when: 'now',
      })
      assertNotStub404(sendOffline, assert, 'send message while bound device offline')
      env.http.expectError(sendOffline, 503, 'E_DEVICE_OFFLINE')
      assert.equal(devB.calls.sessionSend.length, 0, 'Must never fall back to devB even with identical /work/mono')

      const crossDevOpen = await env.http.post('/api/v1/sessions', {
        deviceId: devB.deviceId,
        agentId: 'agent-1',
        projectId: prjANest.id,
        cwd: '/work/mono/web',
      })
      assertNotStub404(crossDevOpen, assert, 'cross-device session open')
      env.http.expectError(crossDevOpen, 403, 'E_FORBIDDEN')

      const sesBRes = await env.http.post('/api/v1/sessions', {
        deviceId: devB.deviceId,
        agentId: 'agent-1',
        cwd: '/work/mono/sub',
      })
      assert.equal(sesBRes.status, 201, sesBRes.text)
      assert.equal(sesBRes.body.session.projectId, prjB.id)
      assert.equal(devB.calls.sessionOpen.at(-1).cwd, '/work/mono/sub')
    },
  })

  // ── 3. t3-pair-03 (F5 + F6) ───────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-03',
    tier: 3,
    feature: [5, 6],
    name: 'Project CRUD, collect & board API interoperate with Project Bot enable/doc-binding/disable/archive lifecycle & SSE',
    tags: ['tier3', 'pairwise', 'phase1', 'm1', 'f05', 'f06'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const sse = await env.openSse('/api/v1/client/events')

      await env.device.upsertSession('ses_pre', { cwd: '/work/svc' })
      const { project: prj, collectedSessions } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/svc',
        slug: 'svc',
        collectExisting: false,
      })
      assert.equal(collectedSessions, 0)
      await sse.waitForEvent((e) => e.data?.type === 'project_created' && e.data?.projectId === prj.id)

      const boardPlain = await env.http.get(`/api/v1/projects/${prj.id}/board`)
      assert.equal(boardPlain.status, 200, boardPlain.text)
      assert.equal(boardPlain.body.project.hasBot, false)
      assert.equal(boardPlain.body.sessions.length, 0)

      const collectRes = await env.http.post(`/api/v1/projects/${prj.id}/sessions/collect`, {})
      assert.equal(collectRes.status, 200, collectRes.text)
      assert.equal(collectRes.body.collected, 1)
      assert.deepEqual(collectRes.body.sessionIds, ['ses_pre'])

      const botRes = await env.http.post(`/api/v1/projects/${prj.id}/bot`, {
        enabled: true,
        docMode: 'create_template',
        botName: 'Svc管家',
      })
      assert.equal(botRes.status, 200, botRes.text)
      assert.ok(botRes.body.project.botAgentId)
      assert.equal(botRes.body.project.docPath, 'projects/svc')
      assert.equal(botRes.body.project.hasBot, true)
      await sse.waitForEvent((e) => e.data?.type === 'project_updated' && e.data?.projectId === prj.id)

      const docRes = await env.http.get('/api/v1/docs/projects/svc')
      assert.equal(docRes.status, 200, docRes.text)
      assert.ok(docRes.body.doc.body.includes('type: project'))

      const boardManaged = await env.http.get(`/api/v1/projects/${prj.id}/board`)
      assert.equal(boardManaged.status, 200, boardManaged.text)
      assert.equal(boardManaged.body.project.hasBot, true)
      assert.ok(boardManaged.body.sessions.some((s) => s.id === 'ses_pre'))

      const disRes = await env.http.post(`/api/v1/projects/${prj.id}/bot`, { enabled: false })
      assert.equal(disRes.status, 200, disRes.text)
      assert.equal(disRes.body.project.botAgentId, null)
      assert.equal(disRes.body.project.botDeviceId, null)
      assert.equal(disRes.body.project.botSessionId, null)
      assert.equal(disRes.body.project.docPath, 'projects/svc')
      assert.equal(disRes.body.project.hasBot, false)

      const sesCheck = await env.http.get('/api/v1/sessions/ses_pre')
      assert.equal(sesCheck.status, 200)
      assert.equal(sesCheck.body.session.projectId, prj.id)

      const delRes = await env.http.del(`/api/v1/projects/${prj.id}`)
      assert.equal(delRes.status, 200, delRes.text)
      assert.equal(delRes.body.project.status, 'archived')
      await sse.waitForEvent((e) => e.data?.type === 'project_archived' && e.data?.projectId === prj.id)
      sse.close()
    },
  })

  // ── 4. t3-pair-04 (F6 + F8) ───────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-04',
    tier: 3,
    feature: [6, 8],
    name: '3-state doc binding via /projects/:id/bot directly governs project-bot-policy.mjs native write boundaries',
    tags: ['tier3', 'pairwise', 'phase1', 'm2', 'f06', 'f08', 'policy'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prj } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pol',
        slug: 'pol-app',
      })

      const botNone = await enableProjectBot(env.http, assert, prj, { docMode: 'none' })
      assert.equal(botNone.docPath, null)

      const hNone = await dsh.createMockPolicyHarness({
        vaultDir: env.vaultDir,
        docPath: botNone.docPath,
      })

      for (const tool of ['write', 'edit', 'apply_patch']) {
        const payload =
          tool === 'apply_patch'
            ? { patch: '*** Begin Patch\n*** Update File: projects/pol-app.md\n@@\n-x\n+y\n*** End Patch' }
            : { path: 'projects/pol-app.md', content: 'blocked' }
        const res = await hNone.invokeTool(tool, payload)
        assert.equal(res.kind, 'deny', `docMode=none must deny native ${tool} on projects/pol-app.md`)
      }
      assert.equal((await hNone.invokeTool('write', { path: 'inbox/tasks.md', content: 'wipe' })).kind, 'deny')
      assert.equal((await hNone.invokeTool('read', { path: 'AGENTS.md' })).kind, 'allow')
      assert.equal((await hNone.invokeTool('mcp__anywhere__project_todo_add', { text: 'Via MCP' })).kind, 'allow')

      const botBound = await enableProjectBot(env.http, assert, prj, {
        docMode: 'create_template',
      })
      assert.equal(botBound.docPath, 'projects/pol-app')

      const hBound = await dsh.createMockPolicyHarness({
        vaultDir: env.vaultDir,
        docPath: botBound.docPath,
      })

      assert.equal(
        (await hBound.invokeTool('write', { path: 'projects/pol-app.md', content: 'ok' })).kind,
        'allow',
      )
      assert.equal(
        (await hBound.invokeTool('write', { path: 'projects/pol-app/sub.md', content: 'ok' })).kind,
        'allow',
      )
      assert.equal(
        (await hBound.invokeTool('write', { path: 'projects/other.md', content: 'no' })).kind,
        'deny',
      )
      assert.equal(
        (await hBound.invokeTool('write', { path: 'inbox/tasks.md', content: 'no' })).kind,
        'deny',
      )
      assert.equal(
        (await hBound.invokeTool('write', { path: 'journal/2026/11/2026-11-29.md', content: 'no' })).kind,
        'deny',
      )
    },
  })

  // ── 5. t3-pair-05 (F7 + F9) ───────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-05',
    tier: 3,
    feature: [7, 9],
    name: 'POST /api/v1/chief/project-bot scoped token provisioning & rotation enforces exact 14-tool and project/device boundaries in ToolRouter',
    tags: ['tier3', 'pairwise', 'phase1', 'm3', 'f07', 'f09', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          {
            name: 'DevA',
            agents: [
              { id: 'chief', kind: 'super', name: 'Anywhere', state: 'ready', engine: { runtime: 'dsh', model: 'mock-mcp-model' }, capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, mcpServers: true } },
              makeCliAgentSpec('exec_a', 'Exec A'),
            ],
          },
          {
            name: 'DevB',
            agents: [makeCliAgentSpec('exec_b', 'Exec B')],
          },
        ],
      })
      const [devA, devB] = env.devices

      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/pa',
        slug: 'proj-a',
      })
      const { project: prjB } = await createProject(env.http, assert, {
        deviceId: devB.deviceId,
        rootPath: '/work/pb',
        slug: 'proj-b',
      })
      const mA = await enableProjectBot(env.http, assert, prjA, { botName: 'BotA', docMode: 'none' })
      await enableProjectBot(env.http, assert, prjB, { botName: 'BotB', docMode: 'none' })

      const sesARes = await env.http.post('/api/v1/sessions', {
        deviceId: devA.deviceId,
        agentId: 'exec_a',
        projectId: prjA.id,
        cwd: '/work/pa',
      })
      assert.equal(sesARes.status, 201)
      const sesA = sesARes.body.session

      const sesBRes = await env.http.post('/api/v1/sessions', {
        deviceId: devB.deviceId,
        agentId: 'exec_b',
        projectId: prjB.id,
        cwd: '/work/pb',
      })
      assert.equal(sesBRes.status, 201)
      const sesB = sesBRes.body.session

      const chief = await env.tokens.pairAgent('chief-p5')
      const botA1 = await env.tokens.provisionProjectBot(chief.token, mA.botAgentId, prjA.id)

      const toolsList = await botA1.mcp.listTools()
      assert.deepEqual(
        toolsList.map((t) => t.name).sort(),
        [...PROJECT_BOT_TOOLS].sort(),
      )

      const botA2 = await env.tokens.provisionProjectBot(chief.token, mA.botAgentId, prjA.id)
      assert.notEqual(botA2.token, botA1.token)

      const oldCall = await botA1.mcp.callTool('project_board', {})
      env.http.expectError({ status: oldCall.status, body: oldCall.rpc, text: oldCall.text }, 401, 'E_TOKEN_REVOKED')

      const board = await botA2.mcp.expectToolOk('project_board', {})
      const b = board.board ?? board
      assert.equal(b.project?.id ?? b.project_id, prjA.id)

      const sessionsOut = await botA2.mcp.expectToolOk('project_sessions', {})
      const sessIds = (sessionsOut.sessions ?? []).map((s) => s.id)
      assert.ok(sessIds.includes(sesA.id), 'project_sessions must include sesA')
      assert.ok(!sessIds.includes(sesB.id), 'project_sessions must exclude sesB')

      const agentsOut = await botA2.mcp.expectToolOk('agent_list', {})
      const agentIds = (agentsOut.agents ?? []).map((a) => a.id)
      assert.ok(agentIds.includes('exec_a'), 'agent_list must show exec_a on devA')
      assert.ok(!agentIds.includes('exec_b'), 'agent_list must hide exec_b on devB')

      await botA2.mcp.expectToolError('session_read', { session: sesB.id }, 'E_FORBIDDEN')

      const dispOut = await botA2.mcp.callTool('project_dispatch', {
        project: prjA.id,
        goal: 'x',
        request_id: 'req-p5-disp',
      })
      assert.equal(dispOut.isError, true)
      assert.ok(
        ['E_TOOL_NOT_DECLARED', 'E_FORBIDDEN'].includes(dispOut.structured?.code),
        `Expected E_TOOL_NOT_DECLARED or E_FORBIDDEN for project_dispatch on Project Bot, got ${JSON.stringify(dispOut.structured)}`,
      )
    },
  })

  // ── 6. t3-pair-06 (F8 + F10) ──────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-06',
    tier: 3,
    feature: [8, 10],
    name: 'project-bot-policy.mjs native write blocks pair with project_todo_add append-only Vault & inbox/tasks writes',
    tags: ['tier3', 'pairwise', 'phase1', 'm2', 'm3', 'f08', 'f10'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 1 })
      await seedInboxTasksDoc(env)
      await seedProjectDoc(env, 'projects/bound', 'Bound Project', ['- [ ] bound existing'])

      const { project: prjUnb } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/unb',
        slug: 'unb',
        docPath: null,
      })
      const mUnb = await enableProjectBot(env.http, assert, prjUnb, { docMode: 'none', botName: 'UnbBot' })

      const { project: prjBnd } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/bound',
        slug: 'bound',
        docPath: 'projects/bound',
      })
      const mBnd = await enableProjectBot(env.http, assert, prjBnd, {
        docMode: 'existing',
        docPath: 'projects/bound',
        botName: 'BndBot',
      })

      const chief = await env.tokens.pairAgent('chief-p6')
      const botUnb = await env.tokens.provisionProjectBot(chief.token, mUnb.botAgentId, prjUnb.id)
      const botBnd = await env.tokens.provisionProjectBot(chief.token, mBnd.botAgentId, prjBnd.id)

      const hUnb = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: null })
      assert.equal((await hUnb.invokeTool('write', { path: 'inbox/tasks.md', content: 'wipe' })).kind, 'deny')
      assert.equal((await hUnb.invokeTool('mcp__anywhere__project_todo_add', { text: 'Via MCP' })).kind, 'allow')

      const unbRes = await botUnb.mcp.expectToolOk('project_todo_add', {
        text: 'Loose todo',
        prio: 'high',
      })
      assert.equal(unbRes.doc_path, 'inbox/tasks')
      const inboxDoc = (await env.http.get('/api/v1/docs/inbox/tasks')).body.doc
      assert.ok(inboxDoc.body.includes('- [ ] existing user todo'))
      assert.ok(inboxDoc.body.includes('Loose todo'))
      assert.ok(inboxDoc.body.includes('@project(unb)'))
      assert.ok(inboxDoc.body.includes(`<!-- from:project-bot:${prjUnb.id} -->`))

      const bndRes = await botBnd.mcp.expectToolOk('project_todo_add', {
        text: 'Detailed todo',
        notes: 'Spec',
        acceptance: ['A1'],
      })
      assert.equal(bndRes.doc_path, 'projects/bound')
      assert.ok(bndRes.changeset_id)

      const boundDoc = (await env.http.get('/api/v1/docs/projects/bound')).body.doc
      assert.ok(boundDoc.body.includes('- [ ] bound existing'))
      const match = /\[\[(projects\/bound\/[^|\]]+)\|详情\]\]/.exec(boundDoc.body)
      assert.ok(match, `Expected companion detail wikilink in:\n${boundDoc.body}`)
      const detailPath = match[1]

      const hBnd = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: 'projects/bound' })
      assert.equal((await hBnd.invokeTool('read', { path: `${detailPath}.md` })).kind, 'allow')
      assert.equal((await hBnd.invokeTool('edit', { path: `${detailPath}.md`, content: 'updated' })).kind, 'allow')

      const revRes = await env.http.post(`/api/v1/docs/revert/${bndRes.changeset_id}`, { session: 'ui' })
      assert.equal(revRes.status, 200, revRes.text)
      assert.equal(revRes.body.ok, true)
      const revertedDoc = (await env.http.get('/api/v1/docs/projects/bound')).body.doc
      assert.ok(!revertedDoc.body.includes('Detailed todo'))
      assert.ok(revertedDoc.body.includes('- [ ] bound existing'))
    },
  })

  // ── 7. t3-pair-07 (F9 + F11) ──────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-07',
    tier: 3,
    feature: [9, 11],
    name: 'Project Bot MCP agent_send & project_status_update trigger AnywhereBridge scoped Project Board re-injection & quiet reply_to="bot" wake delivery',
    tags: ['tier3', 'pairwise', 'phase1', 'm2', 'm3', 'f09', 'f11', 'bridge'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prj } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p7',
        slug: 'proj-7',
      })
      const managed = await enableProjectBot(env.http, assert, prj, { docMode: 'create_template' })
      const chief = await env.tokens.pairAgent('chief-p7')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prj.id)

      const { AnywhereBridge } = await import(join(rootDir, 'agents/src/bridge.ts'))
      const { resolveConfig } = await import(join(rootDir, 'agents/src/config.ts'))
      const { StaticChiefLocator } = await import(join(rootDir, 'agents/src/locator.ts'))

      const pbotAgent = { id: 'ses_pbot_p7', followup: (m) => botMsgs.push(m) }
      const chiefAgent = { id: 'ses_chief_p7', followup: (m) => chiefMsgs.push(m) }
      const botMsgs = []
      const chiefMsgs = []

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
          botSessions: { [managed.botAgentId]: [pbotAgent.id] },
          projectBotAgentIds: [managed.botAgentId],
        }),
      })

      const ac = new AbortController()
      const initMsgs = await bridge.onPreStep({ agent: pbotAgent, turn: 1, step: 1, signal: ac.signal })
      assert.ok(initMsgs.length >= 2, `Expected time + project board on turn 1 step 1, got ${initMsgs.length}`)
      assert.ok(initMsgs.some((m) => String(m.text).includes(prj.id) || String(m.text).includes(prj.name)))

      await bot.mcp.expectToolOk('project_status_update', { status_summary: 'Running suite' })
      const sendOut = await bot.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'Execute tests',
        request_id: 'req-p7',
      })
      const childSes = extractSessionId(sendOut)
      const childInputId = sendOut.input_id ?? env.device.calls.sessionSend.at(-1)?.inputId
      assert.ok(childSes && childInputId, `Expected session_id and input_id in agent_send result: ${JSON.stringify(sendOut)}`)

      const step2Msgs = await bridge.onPreStep({ agent: pbotAgent, turn: 2, step: 1, signal: ac.signal })
      assert.ok(
        step2Msgs.some((m) => String(m.text).includes('Running suite')),
        'Project Board must re-inject with updated status_summary',
      )

      const now = Date.now()
      await env.device.appendEvents(childSes, [
        env.ev(childSes, 'user_message', 1, {
          inputId: childInputId,
          input: 'Execute tests',
          evidence: 'acknowledged',
          origin: { kind: 'automation', source: 'project_bot' },
          receivedAt: now,
        }),
        env.ev(childSes, 'turn_started', 2, { input: 'Execute tests', receivedAt: now + 1 }),
        env.ev(childSes, 'text_delta', 3, { text: 'All 42 passed', receivedAt: now + 2 }),
        env.ev(childSes, 'turn_ended', 4, { outcome: { kind: 'completed' }, receivedAt: now + 3 }),
      ])

      bridge.start()
      try {
        await env.waitFor(() => botMsgs.length > 0, 'quiet reply_to=bot wake delivered to Project Bot', 10_000)
        assert.equal(chiefMsgs.length, 0, 'Chief must NOT be woken by reply_to=bot completion')
        const combined = botMsgs.map((m) => String(m.text)).join('\n')
        assert.ok(
          combined.includes(childSes) || combined.includes('All 42 passed') || combined.includes('req-p7'),
          `Expected child receipt summary in bot wake: ${combined}`,
        )
        await env.waitFor(async () => {
          const r = await env.db.query(
            `SELECT status, target_agent_id FROM chief_wakes WHERE target_agent_id=$1 ORDER BY id DESC LIMIT 1`,
            [managed.botAgentId],
          )
          return r.rows[0]?.status === 'acked' && r.rows[0]?.target_agent_id === managed.botAgentId
        }, 'chief_wakes acked for botAgentId')
      } finally {
        await bridge.stop()
      }
    },
  })

  // ── 8. t3-pair-08 (F6 + F12) ──────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-08',
    tier: 3,
    feature: [6, 12],
    name: 'Enabling/disabling Project Bot dynamically toggles chief_board folding & waiting_user approval penetration',
    tags: ['tier3', 'pairwise', 'phase2', 'm3', 'f06', 'f12'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pa',
        name: 'AlphaProj',
        slug: 'alpha-p8',
      })
      const { project: prjB } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pb',
        name: 'BetaPlain',
        slug: 'beta-p8',
      })

      await env.device.upsertSession('ses_a_idle', { cwd: '/work/pa', title: 'Alpha Idle' })
      await env.device.upsertSession('ses_a_wait', { cwd: '/work/pa', title: 'Alpha Wait', state: 'waiting_user', pendingCount: 1 })
      await env.device.appendEvents('ses_a_wait', [
        env.ev('ses_a_wait', 'app_request', 1, {
          requestId: 'rq_p8',
          type: 'approval',
          requestKind: 'approval',
          title: 'Allow migration?',
        }),
      ])
      await env.device.upsertSession('ses_b1', { cwd: '/work/pb', title: 'Beta Session' })

      const chief = await env.tokens.pairAgent('chief-p8')
      const board1 = await chief.mcp.expectToolOk('chief_board', {})
      assert.ok(!String(board1.board).includes('Managed Projects'), 'Plain projects must not render in Managed Projects section')
      assert.ok(String(board1.board).includes('ses_a_idle') && String(board1.board).includes('ses_a_wait'))

      const managed = await enableProjectBot(env.http, assert, prjA, { docMode: 'create_template' })
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prjA.id)
      await bot.mcp.expectToolOk('project_status_update', { status_summary: 'Reviewing PR #7' })

      const board2 = await chief.mcp.expectToolOk('chief_board', {})
      assert.notEqual(board2.hash, board1.hash)
      const b2Text = String(board2.board)
      assert.ok(
        /Managed Projects|托管项目/i.test(b2Text),
        `Expected Managed Projects folded section in chief_board:\n${b2Text}`,
      )
      assert.ok(b2Text.includes('Reviewing PR #7'), 'Folded section must display status_summary')
      assert.ok(
        /approvals waiting\([^)]*\):[^\n]*ses_a_wait/.test(b2Text),
        `Expected waiting_user approval penetration for ses_a_wait in chief_board:\n${b2Text}`,
      )
      assert.ok(b2Text.includes('ses_b1') && b2Text.includes(prjB.name), 'Plain BetaPlain must stay unfolded with project tag')

      const dis = await env.http.post(`/api/v1/projects/${prjA.id}/bot`, { enabled: false })
      assert.equal(dis.status, 200, dis.text)

      const board3 = await chief.mcp.expectToolOk('chief_board', {})
      assert.notEqual(board3.hash, board2.hash)
      assert.ok(!/Managed Projects|托管项目/i.test(String(board3.board)), 'Disabled Bot project must unfold immediately')
      assert.ok(String(board3.board).includes('ses_a_idle'))
    },
  })

  // ── 9. t3-pair-09 (F12 + F15) ─────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-09',
    tier: 3,
    feature: [12, 15],
    name: 'project_dispatch, project_status_update & project_escalate update folded chief_board and wake target_agent_id cleanly',
    tags: ['tier3', 'pairwise', 'phase2', 'm3', 'f12', 'f15'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prj } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p9',
        name: 'OAuthProj',
        slug: 'oauth-p9',
      })
      const managed = await enableProjectBot(env.http, assert, prj, { docMode: 'create_template' })
      const chief = await env.tokens.pairAgent('chief-p9')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prj.id)

      const dispOut = await chief.mcp.expectToolOk('project_dispatch', {
        project: prj.id,
        goal: 'Implement OAuth',
        done_when: ['OAuth passes'],
        request_id: 'req-p9-disp',
      })

      assert.ok(
        env.device.calls.sessionSend.some(
          (s) => s.sessionId === managed.botSessionId && String(s.text ?? '').includes('Implement OAuth'),
        ),
        'Expected project_dispatch delivered directly to Project Bot session via node.session.send',
      )

      const receipts = await env.db.query(
        `SELECT project_id, dispatch_depth, session_id FROM agent_dispatch_receipts WHERE project_id=$1 ORDER BY created_at DESC LIMIT 1`,
        [prj.id],
      )
      assert.equal(receipts.rows.length, 1, 'Expected dispatch receipt for project_dispatch')
      assert.equal(receipts.rows[0].dispatch_depth, 1)
      assert.equal(receipts.rows[0].session_id, dispOut.bot_session_id ?? managed.botSessionId)

      const botSend = await bot.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'Check OAuth config',
        request_id: 'req-p9-bot',
      })
      const childSes = extractSessionId(botSend)
      const childInputId = botSend.input_id ?? env.device.calls.sessionSend.at(-1)?.inputId
      assert.ok(childSes && childInputId)
      const now = Date.now()
      await env.device.appendEvents(childSes, [
        env.ev(childSes, 'user_message', 1, {
          inputId: childInputId,
          input: 'Check OAuth config',
          evidence: 'acknowledged',
          origin: { kind: 'automation', source: 'project_bot' },
          receivedAt: now,
        }),
        env.ev(childSes, 'turn_started', 2, { input: 'Check OAuth config', receivedAt: now + 1 }),
        env.ev(childSes, 'text_delta', 3, { text: 'OAuth config checked', receivedAt: now + 2 }),
        env.ev(childSes, 'turn_ended', 4, { outcome: { kind: 'completed' }, receivedAt: now + 3 }),
      ])
      await env.waitFor(async () => {
        const r = await env.db.query(
          `SELECT target_agent_id, status FROM chief_wakes WHERE target_agent_id=$1 ORDER BY id DESC LIMIT 1`,
          [managed.botAgentId],
        )
        return r.rows.length === 1
      }, 'Expected pending reply_to=bot wake targeting Project Bot')

      await bot.mcp.expectToolOk('project_status_update', {
        status_summary: 'OAuth needs client secret',
        blockers: ['Missing OAUTH_SECRET'],
      })
      await bot.mcp.expectToolOk('project_escalate', {
        kind: 'need_decision',
        subject: 'Missing OAUTH_SECRET',
        summary: 'Need user credential',
      })

      const board = await chief.mcp.expectToolOk('chief_board', {})
      assert.ok(String(board.board).includes('OAuth needs client secret'))

      const escWakes = await env.db.query(
        `SELECT target_agent_id, text FROM chief_wakes WHERE target_agent_id IS NULL ORDER BY id DESC LIMIT 5`,
      )
      assert.ok(
        escWakes.rows.some((w) => w.text.includes('Missing OAUTH_SECRET')),
        'project_escalate must enqueue Chief wake with target_agent_id IS NULL',
      )
    },
  })

  // ── 10. t3-pair-10 (F13 + F15) ────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-10',
    tier: 3,
    feature: [13, 15],
    name: 'Anywhere MCP agent_sessions & agent_digest fold managed children dispatched via project_dispatch/agent_send and expand on drill-down',
    tags: ['tier3', 'pairwise', 'phase2', 'm3', 'f13', 'f15'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/m',
        name: 'ManagedM',
        slug: 'managed-m10',
      })
      const managed = await enableProjectBot(env.http, assert, prjM, { docMode: 'none' })

      const { project: prjP } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p',
        name: 'PlainP',
        slug: 'plain-p10',
      })

      await env.device.upsertSession('ses_m1', { cwd: '/work/m', title: 'M1' })
      await env.device.appendEvents('ses_m1', [
        env.ev('ses_m1', 'turn_started', 1),
        env.ev('ses_m1', 'text_delta', 2, { text: 'managed-detail-xyz' }),
        env.ev('ses_m1', 'turn_ended', 3, { outcome: { kind: 'completed' } }),
      ])
      await env.device.upsertSession('ses_p1', { cwd: '/work/p', title: 'P1' })
      await env.device.appendEvents('ses_p1', [
        env.ev('ses_p1', 'turn_started', 1),
        env.ev('ses_p1', 'text_delta', 2, { text: 'plain-detail-abc' }),
        env.ev('ses_p1', 'turn_ended', 3, { outcome: { kind: 'completed' } }),
      ])

      const chief = await env.tokens.pairAgent('chief-p10')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prjM.id)

      await chief.mcp.expectToolOk('project_dispatch', {
        project: prjM.id,
        goal: 'Run child task',
        done_when: ['Child completes'],
        request_id: 'r10-disp',
      })
      const sendOut = await bot.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        session: 'new',
        message: 'child work',
        request_id: 'r10-bot',
      })
      const sesM2 = extractSessionId(sendOut)
      assert.ok(sesM2)
      assert.notEqual(sesM2, 'ses_m1', 'agent_send(session="new") must open a distinct child session')
      const now = Date.now()
      await env.device.appendEvents(sesM2, [
        env.ev(sesM2, 'turn_started', 1, { receivedAt: now }),
        env.ev(sesM2, 'text_delta', 2, { text: 'bot-dispatched-child', receivedAt: now + 1 }),
        env.ev(sesM2, 'turn_ended', 3, { outcome: { kind: 'completed' }, receivedAt: now + 2 }),
      ])
      await env.waitFor(async () => {
        const r = await env.db.query(
          `SELECT count(*)::int AS n FROM session_digest_entry WHERE session_id = ANY($1::text[])`,
          [['ses_m1', 'ses_p1', sesM2]],
        )
        return r.rows[0].n >= 3
      }, 'digest entries materialized')

      const defSess = await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1' })
      const defSessIds = (defSess.sessions ?? []).map((s) => s.id)
      assert.ok(defSessIds.includes('ses_p1'), 'Plain project session ses_p1 must stay unfolded')
      assert.ok(!defSessIds.includes('ses_m1') && !defSessIds.includes(sesM2), 'Managed child sessions must fold by default')
      assert.ok(
        JSON.stringify(defSess).includes(prjM.id) || JSON.stringify(defSess).includes(prjM.name),
        'Folded summary entry must reference ManagedM',
      )

      const defDigest = await chief.mcp.expectToolOk('agent_digest', { agent: 'agent-1', detail: 'entries' })
      const defDigText = JSON.stringify(defDigest)
      assert.ok(defDigText.includes('plain-detail-abc'), 'Plain project digest must be visible')
      assert.ok(!defDigText.includes('managed-detail-xyz'), 'Managed child digest entries must fold by default')

      const expSess = await chief.mcp.expectToolOk('agent_sessions', {
        agent: 'agent-1',
        include_project_children: true,
      })
      const expIds = (expSess.sessions ?? []).map((s) => s.id)
      assert.ok(expIds.includes('ses_m1') && expIds.includes(sesM2), 'include_project_children=true must expand children')

      const projSess = await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1', project: prjM.id })
      const projIds = (projSess.sessions ?? []).map((s) => s.id)
      assert.ok(projIds.includes('ses_m1') && projIds.includes(sesM2))

      const projDig = await chief.mcp.expectToolOk('agent_digest', { agent: 'agent-1', project: prjM.id, detail: 'entries' })
      const projDigText = JSON.stringify(projDig)
      assert.ok(projDigText.includes('managed-detail-xyz') && projDigText.includes('bot-dispatched-child'))
    },
  })

  // ── 11. t3-pair-11 (F14 + F18) ────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-11',
    tier: 3,
    feature: [14, 18],
    name: 'Reporter loadCompressedSessionBriefing folding markers align with updated Reporter & Project Bot system prompts',
    tags: ['tier3', 'pairwise', 'phase2', 'm2', 'm3', 'f14', 'f18'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/m',
        name: 'Managed11',
        slug: 'managed-11',
      })
      const managed = await enableProjectBot(env.http, assert, prjM, { docMode: 'create_template' })
      const chief = await env.tokens.pairAgent('chief-p11')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prjM.id)
      await bot.mcp.expectToolOk('project_status_update', { status_summary: 'Sprint 3 on track' })

      const { project: prjP } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p',
        name: 'Plain11',
        slug: 'plain-11',
      })

      const now = Date.now()
      let evOffset = 0
      for (const [id, cwd, text] of [
        ['ses_m1', '/work/m', 'm1 work'],
        ['ses_m2', '/work/m/sub', 'm2 work'],
        ['ses_p1', '/work/p', 'p1 work'],
        ['ses_solo', '/work/solo', 'solo work'],
      ]) {
        await env.device.upsertSession(id, { cwd, title: `Title ${id}` })
        await env.device.appendEvents(id, [
          env.ev(id, 'turn_started', 1, { receivedAt: now + evOffset++ }),
          env.ev(id, 'text_delta', 2, { text, receivedAt: now + evOffset++ }),
          env.ev(id, 'turn_ended', 3, { outcome: { kind: 'completed' }, receivedAt: now + evOffset++ }),
        ])
      }
      await env.waitFor(async () => {
        const r = await env.db.query(
          `SELECT count(*)::int AS n FROM session_digest_head WHERE session_id = ANY($1::text[]) AND turn_count >= 1`,
          [['ses_m1', 'ses_m2', 'ses_p1', 'ses_solo']],
        )
        return r.rows[0].n === 4
      }, '4 digest heads synced')

      const { loadCompressedSessionBriefing } = await import(join(rootDir, 'server/core/src/digest/daily.ts'))
      const promptsMod = await import(join(rootDir, 'server/core/src/reports/prompts.ts'))
      const promptMod = await import(join(rootDir, 'agents/runtime/platform-prompt.mjs'))

      assert.equal(
        typeof promptMod.projectBotContract,
        'function',
        'agents/runtime/platform-prompt.mjs must export projectBotContract()',
      )

      const briefing = await loadCompressedSessionBriefing(env.db, {
        startMs: now - 3_600_000,
        endMs: now + 3_600_000,
        timeZone: 'Asia/Shanghai',
        maxChars: 28_000,
      })

      assert.ok(briefing.text.includes('[托管折叠]'), `Expected [托管折叠] in briefing:\n${briefing.text}`)
      assert.ok(briefing.text.includes('Sprint 3 on track'))
      assert.ok(briefing.text.includes('ses_m1') && briefing.text.includes('ses_m2'))
      assert.ok(
        /\[纯目录项目 · 不折叠(?:\s*·\s*[^\]]+)?\]/.test(briefing.text),
        `Expected [纯目录项目 · 不折叠] in briefing:\n${briefing.text}`,
      )
      assert.ok(briefing.text.includes('ses_p1') && briefing.text.includes('ses_solo'))

      const pbotPrompt = promptMod.projectBotContract(env.vaultDir, {
        name: prjM.name,
        deviceName: env.device.name,
        rootPath: prjM.rootPath,
        docPath: 'projects/managed-11',
      })
      assert.ok(
        pbotPrompt.includes(prjM.name) && pbotPrompt.includes('projects/managed-11'),
        'projectBotContract(bound) must describe project identity and bound docPath',
      )
      const pbotUnboundPrompt = promptMod.projectBotContract(env.vaultDir, {
        name: prjM.name,
        deviceName: env.device.name,
        rootPath: prjM.rootPath,
        docPath: null,
      })
      assert.ok(
        pbotUnboundPrompt.includes('project_todo_add') && pbotUnboundPrompt.includes(prjM.name),
        'projectBotContract(unbound) must describe project identity and project_todo_add rule',
      )

      const repPrompt = promptMod.platformContract(env.vaultDir, 'reporter')
      assert.ok(
        repPrompt.includes('托管折叠') || repPrompt.includes('托管项目'),
        'Reporter contract must document managed project folding',
      )
      const chiefPrompt = promptMod.platformContract(env.vaultDir, 'chief')
      assert.ok(chiefPrompt.includes('project_dispatch'), 'Chief contract must document project_dispatch')

      const todayUtc = new Date(now).toISOString().slice(0, 10)
      const dailyPrompt = await promptsMod.buildReportWorkerPrompt({
        db: env.db,
        runId: 'run_p11',
        reportKind: 'daily_digest',
        date: todayUtc,
        timezone: 'UTC',
        periodKey: todayUtc,
        targetDocPath: `journal/${todayUtc.slice(0, 4)}/${todayUtc.slice(5, 7)}/${todayUtc}`,
      })
      assert.ok(
        String(dailyPrompt).includes('[托管折叠]') && String(dailyPrompt).includes('[纯目录项目 · 不折叠]'),
        'buildReportWorkerPrompt must surface folded and plain project markers',
      )
    },
  })

  // ── 12. t3-pair-12 (F15 + F17) ────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-12',
    tier: 3,
    feature: [15, 17],
    name: 'project_dispatch & Project Bot agent_send enforce minimum privilege intersection and hop/loop circuit breakers',
    tags: ['tier3', 'pairwise', 'phase2', 'm3', 'f15', 'f17', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pa',
        slug: 'proj-a12',
        autonomyMode: 'auto_low_risk',
      })
      const { project: prjB } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pb',
        slug: 'proj-b12',
        autonomyMode: 'auto_low_risk',
      })
      const mA = await enableProjectBot(env.http, assert, prjA, { docMode: 'none', botName: 'BotA12' })
      const mB = await enableProjectBot(env.http, assert, prjB, { docMode: 'none', botName: 'BotB12' })

      const chief = await env.tokens.pairAgent('chief-p12')
      const botA = await env.tokens.provisionProjectBot(chief.token, mA.botAgentId, prjA.id)

      const tierRead = await env.http.put(`/api/v1/devices/${env.device.deviceId}/chief-tier`, { tier: 'read' })
      assert.equal(tierRead.status, 200, tierRead.text)

      const boardRead = await env.http.get(`/api/v1/projects/${prjA.id}/board`)
      assert.equal(boardRead.status, 200)
      assert.equal(boardRead.body.effectiveTier, 'read')

      await botA.mcp.expectToolError(
        'agent_send',
        { agent: 'agent-1', message: 'write code', writes: true, request_id: 'r12-1' },
        'E_FORBIDDEN',
      )

      const propRes = await botA.mcp.expectToolOk('proposal_create', {
        title: 'High risk fix',
        feasible: true,
        reason: 'Needs approval under read tier',
        message: 'Apply config change',
        goal: 'Fix config',
        done_when: ['Config verified'],
        target: { mode: 'new', agent: 'agent-1', device: env.device.deviceId, cwd: '/work/pa' },
      })
      assert.equal(propRes.proposal?.target?.projectId, prjA.id)
      assert.equal(propRes.proposal?.target?.cwd, '/work/pa')

      await env.http.put(`/api/v1/devices/${env.device.deviceId}/chief-tier`, { tier: 'act' })
      const patchAsk = await env.http.patch(`/api/v1/projects/${prjA.id}`, { autonomyMode: 'ask_all' })
      assert.equal(patchAsk.status, 200)
      await botA.mcp.expectToolError(
        'agent_send',
        { agent: 'agent-1', message: 'write code', writes: true, request_id: 'r12-2' },
        'E_FORBIDDEN',
      )

      await env.http.patch(`/api/v1/projects/${prjA.id}`, { autonomyMode: 'auto_low_risk' })

      await botA.mcp.expectToolError(
        'agent_send',
        { agent: mB.botAgentId, message: 'lateral ping', request_id: 'r12-bot2bot' },
        'E_FORBIDDEN',
      )
      const toChief = await botA.mcp.callTool('agent_send', {
        agent: 'chief',
        message: 'loop to chief',
        request_id: 'r12-chief',
      })
      assert.equal(toChief.isError, true)
      assert.ok(['E_FORBIDDEN', 'E_WAITING_LOOP'].includes(toChief.structured?.code))

      await chief.mcp.expectToolOk('project_dispatch', {
        project: prjA.id,
        goal: 'Implement feature',
        done_when: ['Passes'],
        request_id: 'r12-disp',
      })
      const botSend = await botA.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'Do implementation',
        request_id: 'r12-ok',
      })
      const sesDepth2 = extractSessionId(botSend)
      assert.ok(sesDepth2)

      const depthBlock = await chief.mcp.callTool('agent_send', {
        agent: 'agent-1',
        message: 'hop 3',
        from_session: sesDepth2,
        request_id: 'r12-hop3',
      })
      assert.equal(depthBlock.isError, true)
      assert.ok(
        ['E_CONFLICT', 'E_WAITING_LOOP', 'E_FORBIDDEN', 'E_BUDGET'].includes(depthBlock.structured?.code),
        `Expected circuit-breaker error at dispatch_depth >= 2, got ${JSON.stringify(depthBlock.structured)}`,
      )
    },
  })

  // ── 13. t3-pair-13 (F16 + F4) ─────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-13',
    tier: 3,
    feature: [16, 4],
    name: 'ProposalTarget(project_bot) & direct_cli override obey same-device execution lock and E_DEVICE_OFFLINE',
    tags: ['tier3', 'pairwise', 'phase2', 'm3', 'f16', 'f04'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'DevA' },
          { name: 'DevB', agents: [makeCliAgentSpec('agent-1', 'Claude Code')] },
        ],
      })
      const [devA, devB] = env.devices
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/pa',
        slug: 'proj-a13',
      })
      await enableProjectBot(env.http, assert, prjA, { docMode: 'none', botName: 'BotA13' })

      const { candidateId: cand1 } = await createCandidateForProject(env, 'p13_1', 'Patch API', 'Patch endpoint')
      const { candidateId: cand2 } = await createCandidateForProject(env, 'p13_2', 'Direct CLI task', 'Run script')

      const chief = await env.tokens.pairAgent('chief-p13')
      const p1Res = await chief.mcp.expectToolOk('proposal_create', {
        candidate: cand1,
        feasible: true,
        reason: 'Route via project bot',
        message: 'Patch endpoint in /work/pa',
        goal: 'Patch endpoint',
        done_when: ['Endpoint patched'],
        target: { mode: 'project_bot', project_id: prjA.id },
      })
      const prop1Id = p1Res.proposal?.id
      assert.ok(prop1Id)
      assert.equal(p1Res.proposal?.target?.mode, 'project_bot')

      const inboxRes = await env.http.get('/api/v1/extraction/inbox')
      assert.equal(inboxRes.status, 200)
      assert.ok(inboxRes.body.proposals.some((p) => p.id === prop1Id && p.target?.mode === 'project_bot'))

      await devA.disconnect()
      const offDecide = await env.http.post(`/api/v1/proposals/${prop1Id}/decide`, { action: 'approve' })
      assertNotStub404(offDecide, assert, 'approve project_bot proposal while device offline')
      const offCode = offDecide.body?.error?.code ?? offDecide.body?.code
      assert.equal(offCode, 'E_DEVICE_OFFLINE', `Expected E_DEVICE_OFFLINE, got ${offDecide.status}: ${offDecide.text}`)
      assert.equal(devB.calls.sessionOpen.length, 0)

      await devA.reconnect()
      const onDecide = await env.http.post(`/api/v1/proposals/${prop1Id}/decide`, { action: 'approve' })
      assert.equal(onDecide.status, 200, onDecide.text)
      assert.equal(onDecide.body.ok, true, onDecide.text)
      assert.equal(devB.calls.sessionOpen.length, 0)

      const crossProp = await chief.mcp.expectToolOk('proposal_create', {
        candidate: cand2,
        feasible: true,
        reason: 'Route via project bot before direct override',
        message: 'Override device check',
        goal: 'Run script',
        done_when: ['Done'],
        target: { mode: 'project_bot', project_id: prjA.id },
      })
      const crossDecide = await env.http.post(`/api/v1/proposals/${crossProp.proposal.id}/decide`, {
        action: 'approve',
        target: { mode: 'new', agentId: 'agent-1', deviceId: devB.deviceId, cwd: '/work/pa' },
      })
      const cCode = crossDecide.body?.error?.code ?? crossDecide.body?.code
      assert.equal(crossDecide.status, 403, `Expected 403 E_FORBIDDEN for cross-device direct_cli override, got ${crossDecide.status}: ${crossDecide.text}`)
      assert.equal(cCode, 'E_FORBIDDEN', `Cross-device override must yield E_FORBIDDEN, got ${crossDecide.text}`)
      assert.equal(devB.calls.sessionOpen.length, 0)

      const { candidateId: cand3 } = await createCandidateForProject(env, 'p13_3', 'Valid direct CLI', 'Run on devA')
      const p3Res = await chief.mcp.expectToolOk('proposal_create', {
        candidate: cand3,
        feasible: true,
        reason: 'Direct CLI fallback',
        message: 'Run tests in /work/pa',
        goal: 'Run on devA',
        done_when: ['Done'],
        target: { mode: 'new', agent: 'agent-1', device: devA.deviceId, cwd: '/work/pa' },
      })
      const okDecide = await env.http.post(`/api/v1/proposals/${p3Res.proposal.id}/decide`, { action: 'approve' })
      assert.equal(okDecide.status, 200, okDecide.text)
      assert.equal(okDecide.body.ok, true, okDecide.text)
      assert.ok(devA.calls.sessionOpen.length >= 1)
      assert.equal(devB.calls.sessionOpen.length, 0)
    },
  })

  // ── 14. t3-pair-14 (F19 + F12) ────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-14',
    tier: 3,
    feature: [19, 12],
    name: 'Desktop Chat left sidebar renders folded managed projects with waiting_user penetration badge, plain rows without upsell, and clean Agent rail',
    tags: ['tier3', 'pairwise', 'phase3', 'm4', 'f19', 'f12', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: 1, browser: true, webProxy: true })
      const { project: prjM } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        name: 'AlphaProj',
        slug: 'alpha-14',
      })
      await enableProjectBot(env.http, assert, prjM, { botName: 'Alpha管家', docMode: 'none' })
      const { project: prjP } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/plain',
        name: 'PlainProj',
        slug: 'plain-14',
      })

      await env.device.upsertSession('ses_m_wait', { cwd: '/work/alpha', title: 'Alpha Wait', state: 'waiting_user', pendingCount: 1 })
      await env.device.appendEvents('ses_m_wait', [
        env.ev('ses_m_wait', 'app_request', 1, {
          requestId: 'rq_p14',
          type: 'approval',
          requestKind: 'approval',
          title: 'Allow bash?',
        }),
      ])
      await env.device.upsertSession('ses_m_idle', { cwd: '/work/alpha', title: 'Alpha Idle' })
      await env.device.upsertSession('ses_p_idle', { cwd: '/work/plain', title: 'Plain Task' })
      await env.device.upsertSession('ses_solo', { cwd: '/work/other', title: 'Standalone Chat' })

      const chief = await env.tokens.pairAgent('chief-p14')
      const boardRes = await chief.mcp.expectToolOk('chief_board', {})
      assert.ok(/Managed Projects|托管项目/i.test(String(boardRes.board)))
      assert.ok(/approvals waiting\([^)]*\):[^\n]*ses_m_wait/.test(String(boardRes.board)))

      const pw = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/chat',
      })
      try {
        const sidebar = pw.page.locator('nav.chat-list, [data-testid="chat-sidebar"]').first()
        await sidebar.waitFor({ timeout: 10_000 })
        await sidebar.getByText('项目', { exact: true }).first().waitFor({ timeout: 10_000 })
        await sidebar.getByRole('button', { name: /筛选|分组|ListFilter|filter/i }).first().waitFor({ timeout: 5_000 })
        await sidebar.getByRole('button', { name: /新建项目|创建项目|FolderPlus/i }).first().waitFor({ timeout: 5_000 })

        const prjMRow = sidebar.getByText(prjM.name, { exact: false }).first()
        const prjPRow = sidebar.getByText(prjP.name, { exact: false }).first()
        await prjMRow.waitFor({ timeout: 5_000 })
        await prjPRow.waitFor({ timeout: 5_000 })
        await sidebar.getByText('其他会话', { exact: false }).first().waitFor({ timeout: 5_000 })
        await sidebar.getByText('Standalone Chat', { exact: false }).first().waitFor({ timeout: 5_000 })

        const mRowText = await prjMRow.locator('xpath=ancestor::*[self::div or self::li or self::button][1]').innerText()
        assert.ok(mRowText.includes('1'), `Expected penetrated [1] waiting badge on collapsed ${prjM.name}: ${mRowText}`)

        const agentSection = sidebar.locator('section.chat-agent-section, [data-testid="agent-rail"]').first()
        await agentSection.waitFor({ timeout: 5_000 })
        const agentText = await agentSection.innerText()
        assert.ok(
          agentText.includes('Anywhere'),
          `Expected baseline Anywhere agent inside chat-agent-section, got: ${agentText}`,
        )
        assert.ok(!agentText.includes('Alpha管家'), `Project Bot must not duplicate in top Agent rail: ${agentText}`)

        await prjMRow.click()
        await sidebar.getByText('项目管家', { exact: false }).first().waitFor({ timeout: 5_000 })

        await prjPRow.click()
        await sidebar.getByText('Plain Task', { exact: false }).first().waitFor({ timeout: 5_000 })
        const sidebarText = await sidebar.innerText()
        assert.ok(
          sidebarText.includes(prjP.name) && sidebarText.includes('Plain Task'),
          `Expected expanded plain project and child session inside nav.chat-list, got: ${sidebarText}`,
        )
        assert.ok(
          !sidebarText.includes('升级为托管项目') && !sidebarText.includes('暂无管家，点击启用'),
          `Plain project must not show dashed upsell: ${sidebarText}`,
        )

        await uiAudit.auditDesignChecklist(pw, { checkNoise: true })
      } finally {
        await pw.close()
      }
    },
  })

  // ── 15. t3-pair-15 (F20 + F15) ────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-15',
    tier: 3,
    feature: [20, 15],
    name: 'Desktop Project Bot view, child session breadcrumb/WorkspaceControl lock & Anywhere 2-hop receipt reflect project_dispatch and reply_to="bot"',
    tags: ['tier3', 'pairwise', 'phase3', 'm4', 'f20', 'f15', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: 1, browser: true, webProxy: true })
      const { project: prjM } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/m15',
        name: 'AuthProj',
        slug: 'auth-15',
      })
      const managed = await enableProjectBot(env.http, assert, prjM, {
        docMode: 'create_template',
        botName: 'Auth管家',
      })
      const chief = await env.tokens.pairAgent('chief-p15')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prjM.id)

      await chief.mcp.expectToolOk('project_dispatch', {
        project: prjM.id,
        goal: 'Fix login',
        done_when: ['Login works'],
        request_id: 'r15-disp',
      })
      await bot.mcp.expectToolOk('project_status_update', { status_summary: 'Auth patched' })
      const sendOut = await bot.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'Patch login handler',
        request_id: 'r15-send',
      })
      const childSes = extractSessionId(sendOut)
      assert.ok(childSes)
      await bot.mcp.expectToolOk('project_todo_add', { text: 'Verify login redirect' })

      const pw = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/chat',
      })
      try {
        const sidebar = pw.page.locator('nav.chat-list, [data-testid="chat-sidebar"]').first()
        const conv = pw.page.locator('section.chat-conv').first()
        const inspector = pw.page.locator('aside.cx-inspector, [data-testid="inspector"]').first()

        await sidebar.getByText('AuthProj', { exact: false }).first().click()
        await sidebar.getByText('项目管家', { exact: false }).first().click()

        await pw.page.locator('section.chat-conv, header.topstrip').getByText(/仅本项目|单机调度|projects\/auth-15/, { exact: false }).first().waitFor({ timeout: 10_000 })
        await inspector.getByText('项目会话', { exact: true }).first().waitFor({ timeout: 5_000 })
        await inspector.getByText('治理与边界', { exact: true }).first().waitFor({ timeout: 5_000 })
        await conv.getByText(/Anywhere\s*派单|派单/, { exact: false }).first().waitFor({ timeout: 5_000 })

        await pw.page.locator('section.chat-conv, aside.cx-inspector, [data-testid="inspector"]').getByText(/查看会话|Patch login handler|E2E Session/, { exact: false }).first().click()
        await pw.page.locator('section.chat-conv, header.topstrip').getByText('返回项目管家', { exact: false }).first().waitFor({ timeout: 5_000 })
        await pw.page.locator('section.chat-conv, header.topstrip').getByText('AuthProj', { exact: false }).first().waitFor({ timeout: 5_000 })

        const anywhereBtn = sidebar.locator('section.chat-agent-section').getByText('Anywhere', { exact: true }).first()
        await anywhereBtn.click()
        await conv.getByText('AuthProj', { exact: false }).first().waitFor({ timeout: 5_000 })

        await uiAudit.auditDesignChecklist(pw)
      } finally {
        await pw.close()
      }
    },
  })

  // ── 16. t3-pair-16 (F21 + F6) ─────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-16',
    tier: 3,
    feature: [21, 6],
    name: 'Create & Edit Project Modal 3-state Vault doc selector drives /projects/:id/bot existing, none, and create_template transitions',
    tags: ['tier3', 'pairwise', 'phase3', 'm4', 'f21', 'f06', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: 1, browser: true, webProxy: true })
      await seedProjectDoc(env, 'projects/hit-doc', 'Hit Doc', ['- [ ] custom preserved text'])

      const pw = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/chat',
      })
      try {
        await pw.page.getByRole('button', { name: /新建项目|创建项目|FolderPlus/i }).first().click()
        const modal = pw.page.locator('[role="dialog"]').first()
        await modal.waitFor({ timeout: 5_000 })

        const dirInput = modal.getByLabel(/工作目录|根目录|rootPath|路径/i).first()
        await dirInput.fill('/work/hit-doc')
        await modal.getByRole('switch', { name: /管家|Bot/i }).first().click()
        await modal.getByText(/关联已有文档/, { exact: false }).first().waitFor({ timeout: 5_000 })
        await modal.getByRole('button', { name: /创建|提交|完成/i }).first().click()

        await env.waitFor(async () => {
          const list = await env.http.get('/api/v1/projects')
          return (list.body?.projects ?? []).some((p) => p.rootPath === '/work/hit-doc' && p.hasBot && p.docPath === 'projects/hit-doc')
        }, 'hit-doc project created with existing doc')

        const docCheck = await env.http.get('/api/v1/docs/projects/hit-doc')
        assert.ok(docCheck.body.doc.body.includes('custom preserved text'))

        await pw.page.getByRole('button', { name: /新建项目|创建项目|FolderPlus/i }).first().click()
        await modal.waitFor({ timeout: 5_000 })
        await modal.getByLabel(/工作目录|根目录|rootPath|路径/i).first().fill('/work/no-doc')
        await modal.getByRole('switch', { name: /管家|Bot/i }).first().click()
        await modal.getByText(/按模板自动创建|按模板新建文档/, { exact: false }).first().waitFor({ timeout: 5_000 })
        await modal.getByText(/暂不关联文档/, { exact: false }).first().click()
        await modal.getByText(/project_todo_add|追加待办/, { exact: false }).first().waitFor({ timeout: 5_000 })
        await modal.getByRole('button', { name: /创建|提交|完成/i }).first().click()

        let noDocProj
        await env.waitFor(async () => {
          const list = await env.http.get('/api/v1/projects')
          noDocProj = (list.body?.projects ?? []).find((p) => p.rootPath === '/work/no-doc')
          return Boolean(noDocProj && noDocProj.hasBot && noDocProj.docPath === null)
        }, 'no-doc project created with docPath=null')

        const sidebar = pw.page.locator('nav.chat-list, [data-testid="chat-sidebar"]').first()
        const noDocRow = sidebar.getByText(noDocProj.name, { exact: false }).first()
        await noDocRow.hover()
        await pw.page.getByRole('button', { name: /项目设置|更多|⋯/i }).first().click()
        await pw.page.getByText(/项目与管家设置|项目设置与治理/, { exact: false }).first().click()
        await modal.waitFor({ timeout: 5_000 })
        await modal.getByText(/按模板自动创建|按模板新建文档/, { exact: false }).first().click()
        await modal.getByRole('button', { name: /保存|确认/i }).first().click()

        await env.waitFor(async () => {
          const got = await env.http.get(`/api/v1/projects/${noDocProj.id}`)
          return got.body?.project?.docPath === `projects/${noDocProj.slug}`
        }, 'no-doc upgraded to template doc')

        const newDoc = await env.http.get(`/api/v1/docs/projects/${noDocProj.slug}`)
        assert.equal(newDoc.status, 200)

        await uiAudit.auditDesignChecklist(pw)
      } finally {
        await pw.close()
      }
    },
  })

  // ── 17. t3-pair-17 (F22 + F10) ────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-17',
    tier: 3,
    feature: [22, 10],
    name: 'Docs binding bar & Today widget surface project_todo_add bound and unbound (@project) todos',
    tags: ['tier3', 'pairwise', 'phase3', 'm5', 'f22', 'f10', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: 1, browser: true, webProxy: true })
      await seedProjectDoc(env, 'projects/alpha', 'Alpha')
      await seedInboxTasksDoc(env)

      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        name: 'Alpha',
        slug: 'alpha',
        docPath: 'projects/alpha',
      })
      const mA = await enableProjectBot(env.http, assert, prjA, { docMode: 'existing', docPath: 'projects/alpha' })

      const { project: prjB } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/beta',
        name: 'Beta',
        slug: 'beta',
        docPath: null,
      })
      const mB = await enableProjectBot(env.http, assert, prjB, { docMode: 'none' })

      const chief = await env.tokens.pairAgent('chief-p17')
      const botA = await env.tokens.provisionProjectBot(chief.token, mA.botAgentId, prjA.id)
      const botB = await env.tokens.provisionProjectBot(chief.token, mB.botAgentId, prjB.id)

      await botA.mcp.expectToolOk('project_todo_add', {
        text: 'Alpha bound deliverable',
        notes: 'Spec note',
        acceptance: ['Green'],
      })
      await botB.mcp.expectToolOk('project_todo_add', {
        text: 'Beta unbound task',
      })

      const docAlphaPage = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/docs/projects/alpha',
      })
      try {
        await docAlphaPage.page.getByText('Alpha', { exact: false }).first().waitFor({ timeout: 10_000 })
        await docAlphaPage.page.getByText('/work/alpha', { exact: false }).first().waitFor({ timeout: 5_000 })
        await docAlphaPage.page.getByText(/打开项目管家|打开管家/, { exact: false }).first().waitFor({ timeout: 5_000 })
        await docAlphaPage.page.getByText('Alpha bound deliverable', { exact: false }).first().waitFor({ timeout: 5_000 })
        await uiAudit.auditDesignChecklist(docAlphaPage)
      } finally {
        await docAlphaPage.close()
      }

      const docInboxPage = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/docs/inbox/tasks',
      })
      try {
        await docInboxPage.page.getByText('Beta unbound task', { exact: false }).first().waitFor({ timeout: 10_000 })
        await uiAudit.auditDesignChecklist(docInboxPage)
      } finally {
        await docInboxPage.close()
      }

      const todayPage = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/today',
      })
      try {
        await todayPage.page.getByText('项目推进', { exact: false }).first().waitFor({ timeout: 10_000 })
        await todayPage.page.getByText('Alpha', { exact: false }).first().waitFor({ timeout: 5_000 })
        await todayPage.page.getByText('Beta', { exact: false }).first().waitFor({ timeout: 5_000 })
        await todayPage.page.getByText(/找管家|看会话/, { exact: false }).first().waitFor({ timeout: 5_000 })
        await uiAudit.auditDesignChecklist(todayPage)
      } finally {
        await todayPage.close()
      }
    },
  })

  // ── 18. t3-pair-18 (F23 + F6) ─────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-18',
    tier: 3,
    feature: [23, 6],
    name: 'Mobile iOS (<720px) PhoneChat push-nav Project Detail reflects & toggles Plain <-> Managed Project Bot lifecycle',
    tags: ['tier3', 'pairwise', 'phase3', 'm5', 'f23', 'f06', 'mobile', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: 1, browser: true, webProxy: true })
      const { project: prjPlain } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/plain',
        name: 'PlainBlog',
        slug: 'plain-blog-18',
      })
      const { project: prjManaged } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/managed',
        name: 'ManagedApp',
        slug: 'managed-app-18',
      })
      const mManaged = await enableProjectBot(env.http, assert, prjManaged, { botName: 'M管家', docMode: 'none' })
      const chief = await env.tokens.pairAgent('chief-p18')
      const bot = await env.tokens.provisionProjectBot(chief.token, mManaged.botAgentId, prjManaged.id)
      await bot.mcp.expectToolOk('project_status_update', { status_summary: 'Ready' })
      await env.device.upsertSession('ses_plain_18', { cwd: '/work/plain', title: 'Draft post' })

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
        assert.ok(!railText.includes('M管家'), `Mobile avatar rail must exclude Project Bots, got: ${railText}`)

        await mob.page.getByRole('button', { name: '项目', exact: true }).first().click()
        await mob.page.getByText('PlainBlog', { exact: false }).first().waitFor({ timeout: 10_000 })
        await mob.page.getByText('ManagedApp', { exact: false }).first().waitFor({ timeout: 5_000 })

        await mob.page.getByText('PlainBlog', { exact: false }).first().click()
        await mob.page.getByText('对话', { exact: false }).first().waitFor({ timeout: 5_000 })
        await mob.page.getByText(/在此项目新建会话/, { exact: false }).first().waitFor({ timeout: 5_000 })
        await uiAudit.auditDesignChecklist(mob, { phone: true })

        await mob.page.getByRole('button', { name: /更多|操作|⋯/i }).first().click()
        await mob.page.getByText(/启用项目管家|启用管家/, { exact: false }).first().click()
        const confirmBtn = mob.page.getByRole('button', { name: /确认|开启|创建|启用/i }).first()
        if (await confirmBtn.isVisible().catch(() => false)) {
          await confirmBtn.click()
        }

        await env.waitFor(async () => {
          const res = await env.http.get(`/api/v1/projects/${prjPlain.id}`)
          return Boolean(res.body?.project?.botAgentId)
        }, 'PlainBlog upgraded to managed on mobile')

        await mob.page.getByText('找项目管家', { exact: false }).first().waitFor({ timeout: 10_000 })
        await uiAudit.auditDesignChecklist(mob, { phone: true })
      } finally {
        await mob.close()
      }
    },
  })

  // ── 19. t3-pair-19 (F2 + F11) ─────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-19',
    tier: 3,
    feature: [2, 11],
    name: 'Incremental 0049 DB extensions (sessions, digest_head, chief_wakes.target_agent_id, receipts.reply_to="bot") drive AnywhereBridge wake routing end-to-end',
    tags: ['tier3', 'pairwise', 'phase1', 'm2', 'f02', 'f11'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prj } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p19',
        slug: 'proj-19',
      })
      const managed = await enableProjectBot(env.http, assert, prj, { docMode: 'none' })
      const chief = await env.tokens.pairAgent('chief-p19')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prj.id)

      const sendOut = await bot.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'Check DB columns',
        request_id: 'req-p19',
      })
      const childSes = extractSessionId(sendOut)
      const childInputId = sendOut.input_id ?? env.device.calls.sessionSend.at(-1)?.inputId
      assert.ok(childSes && childInputId)

      const sRow = await env.db.query(`SELECT project_id FROM sessions WHERE id=$1`, [childSes])
      assert.equal(sRow.rows[0]?.project_id, prj.id)
      const rRow = await env.db.query(
        `SELECT reply_to, project_id, dispatch_depth FROM agent_dispatch_receipts WHERE request_id='req-p19'`,
      )
      assert.equal(rRow.rows[0]?.reply_to, 'bot')
      assert.equal(rRow.rows[0]?.project_id, prj.id)
      assert.equal(rRow.rows[0]?.dispatch_depth, 1)

      const now = Date.now()
      await env.device.appendEvents(childSes, [
        env.ev(childSes, 'user_message', 1, {
          inputId: childInputId,
          input: 'Check DB columns',
          evidence: 'acknowledged',
          origin: { kind: 'automation', source: 'project_bot' },
          receivedAt: now,
        }),
        env.ev(childSes, 'turn_started', 2, { input: 'Check DB columns', receivedAt: now + 1 }),
        env.ev(childSes, 'text_delta', 3, { text: 'DB verified', receivedAt: now + 2 }),
        env.ev(childSes, 'turn_ended', 4, { outcome: { kind: 'completed' }, receivedAt: now + 3 }),
      ])

      await env.waitFor(async () => {
        const h = await env.db.query(`SELECT project_id FROM session_digest_head WHERE session_id=$1`, [childSes])
        const w = await env.db.query(
          `SELECT id, target_agent_id FROM chief_wakes WHERE target_agent_id=$1`,
          [managed.botAgentId],
        )
        return h.rows[0]?.project_id === prj.id && w.rows.length > 0
      }, 'digest head and target_agent_id wake created')

      const { AnywhereBridge } = await import(join(rootDir, 'agents/src/bridge.ts'))
      const { resolveConfig } = await import(join(rootDir, 'agents/src/config.ts'))
      const { StaticChiefLocator } = await import(join(rootDir, 'agents/src/locator.ts'))
      const chiefMsgs = []
      const botMsgs = []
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
            id === 'ses_chief_19'
              ? { id, followup: (m) => chiefMsgs.push(m) }
              : id === 'ses_pbot_19'
                ? { id, followup: (m) => botMsgs.push(m) }
                : undefined,
        },
        locator: new StaticChiefLocator(['ses_chief_19'], {
          botSessions: { [managed.botAgentId]: ['ses_pbot_19'] },
          projectBotAgentIds: [managed.botAgentId],
        }),
      })

      bridge.start()
      try {
        await env.waitFor(() => botMsgs.length > 0, 'Project Bot wake delivered', 10_000)
        assert.equal(chiefMsgs.length, 0)
        await env.waitFor(async () => {
          const w = await env.db.query(
            `SELECT status FROM chief_wakes WHERE target_agent_id=$1 ORDER BY id DESC LIMIT 1`,
            [managed.botAgentId],
          )
          return w.rows[0]?.status === 'acked'
        }, 'wake acked')
      } finally {
        await bridge.stop()
      }
    },
  })

  // ── 20. t3-pair-20 (F3 + F17) ─────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-20',
    tier: 3,
    feature: [3, 17],
    name: 'Deepest-prefix attribution into ask_all child project & detached pin enforce autonomy limits and user-session agent_stop protection',
    tags: ['tier3', 'pairwise', 'phase2', 'm3', 'f03', 'f17', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjParent } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/mono',
        slug: 'mono-p20',
        autonomyMode: 'auto_low_risk',
      })
      const mParent = await enableProjectBot(env.http, assert, prjParent, { docMode: 'none', botName: 'ParentBot' })

      const { project: prjChild } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/mono/sec',
        slug: 'sec-p20',
        autonomyMode: 'ask_all',
      })
      const mChild = await enableProjectBot(env.http, assert, prjChild, { docMode: 'none', botName: 'ChildBot' })

      const chief = await env.tokens.pairAgent('chief-p20')
      const botParent = await env.tokens.provisionProjectBot(chief.token, mParent.botAgentId, prjParent.id)
      const botChild = await env.tokens.provisionProjectBot(chief.token, mChild.botAgentId, prjChild.id)

      await botParent.mcp.expectToolOk('project_board', {})
      await botChild.mcp.expectToolOk('project_board', {})

      const openRes = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: '/work/mono/sec/auth',
      })
      assert.equal(openRes.status, 201)
      const sesUser = openRes.body.session
      assert.equal(sesUser.projectId, prjChild.id)
      assert.equal(sesUser.startedBy, 'you')

      await botChild.mcp.expectToolError(
        'agent_send',
        { session: sesUser.id, message: 'modify auth', writes: true, request_id: 'r20-1' },
        'E_FORBIDDEN',
      )

      await botChild.mcp.expectToolError(
        'agent_stop',
        { session: sesUser.id, reason: 'pause work' },
        'E_FORBIDDEN',
      )

      const patchAuto = await env.http.patch(`/api/v1/projects/${prjChild.id}`, { autonomyMode: 'auto_low_risk' })
      assert.equal(patchAuto.status, 200, patchAuto.text)

      const stopRes = await botChild.mcp.expectToolOk('agent_stop', {
        session: sesUser.id,
        reason: 'pause work',
      })
      assert.equal(stopRes.confirmation_required, true)
      assert.equal(stopRes.status, 'pending')
      assert.equal(env.device.calls.sessionStop.length, 0)

      const confs = await env.http.get('/api/v1/session-confirmations')
      assert.equal(confs.status, 200)
      assert.ok(confs.body.confirmations.some((c) => c.sessionId === sesUser.id && c.status === 'pending'))

      const patchAskBack = await env.http.patch(`/api/v1/projects/${prjChild.id}`, { autonomyMode: 'ask_all' })
      assert.equal(patchAskBack.status, 200, patchAskBack.text)

      const det = await env.http.patch(`/api/v1/sessions/${sesUser.id}/project`, {
        projectId: null,
        pin: 'detached',
      })
      assert.equal(det.status, 200)
      await env.http.patch(`/api/v1/sessions/${sesUser.id}`, { cwd: '/work/mono/lib' })

      const after = await env.http.get(`/api/v1/sessions/${sesUser.id}`)
      assert.equal(after.body.session.projectId, null)
      assert.equal(after.body.session.projectPin, 'detached')

      await botParent.mcp.expectToolError('session_read', { session: sesUser.id }, 'E_FORBIDDEN')
      await botChild.mcp.expectToolError('session_read', { session: sesUser.id }, 'E_FORBIDDEN')
    },
  })

  // ── 21. t3-pair-21 (F5 + F22) ─────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-21',
    tier: 3,
    feature: [5, 22],
    name: 'PATCH /api/v1/projects/:id SSE live-updates Today widget, Console label & ⌘K palette jump across zh/en dark mode',
    tags: ['tier3', 'pairwise', 'phase3', 'm5', 'f05', 'f22', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: 1, browser: true, webProxy: true })
      const { project: prj } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p21',
        name: 'InitialProj',
        slug: 'proj-21',
      })
      await enableProjectBot(env.http, assert, prj, { botName: 'InitialBot', docMode: 'none' })

      const pw = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/today',
      })
      try {
        await pw.page.getByText('项目推进', { exact: false }).first().waitFor({ timeout: 10_000 })
        await pw.page.getByText('InitialProj', { exact: false }).first().waitFor({ timeout: 5_000 })

        const patchRes = await env.http.patch(`/api/v1/projects/${prj.id}`, {
          name: 'RenamedProj',
          statusSummary: 'Live SSE summary',
        })
        assert.equal(patchRes.status, 200, patchRes.text)

        await pw.page.getByText('RenamedProj', { exact: false }).first().waitFor({ timeout: 10_000 })
        await pw.page.waitForFunction(
          () => document.querySelector('.page-slot[data-active="on"] [data-widget="projects"] .wb-proj-row-main')?.getAttribute('title') === 'Live SSE summary',
          null,
          { timeout: 5_000 },
        )

        await pw.page.evaluate(() => {
          location.hash = '#/console'
        })
        await pw.page.getByText(/项目管家\s*·\s*RenamedProj/, { exact: false }).first().waitFor({ timeout: 10_000 })

        await pw.page.keyboard.press('Meta+k')
        const palette = pw.page.locator('[role="dialog"]').first()
        const cmdInput = palette.locator('input').first()
        await cmdInput.waitFor({ timeout: 5_000 })
        await cmdInput.fill('RenamedProj')
        const matchOpt = palette.locator('[role="option"]').filter({ hasText: 'RenamedProj' }).first()
        await matchOpt.waitFor({ timeout: 5_000 })
        await pw.page.keyboard.press('Enter')

        await env.waitFor(() => pw.page.url().includes('#/chat'), '⌘K navigated to #/chat', 5_000)
        await pw.page.locator('nav.chat-list, section.chat-conv').getByText('RenamedProj', { exact: false }).first().waitFor({ timeout: 5_000 })
        await uiAudit.auditDesignChecklist(pw)
      } finally {
        await pw.close()
      }

      const enPage = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'en',
        theme: 'dark',
        hash: '#/today',
      })
      try {
        await enPage.page.getByText('RenamedProj', { exact: false }).first().waitFor({ timeout: 10_000 })
        await uiAudit.auditDesignChecklist(enPage, { theme: 'dark', lang: 'en' })
      } finally {
        await enPage.close()
      }
    },
  })

  // ── 22. t3-pair-22 (F7 + F17) ─────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-22',
    tier: 3,
    feature: [7, 17],
    name: 'Project-scoped tokens from POST /api/v1/chief/project-bot enforce sub-bot provision denial, none/read device tier cap & Bot-to-Bot isolation',
    tags: ['tier3', 'pairwise', 'phase2', 'm3', 'f07', 'f17', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pa22',
        slug: 'proj-a22',
        autonomyMode: 'auto_all',
      })
      const { project: prjB } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pb22',
        slug: 'proj-b22',
        autonomyMode: 'auto_low_risk',
      })
      const mA = await enableProjectBot(env.http, assert, prjA, { docMode: 'none', botName: 'BotA22' })
      const mB = await enableProjectBot(env.http, assert, prjB, { docMode: 'none', botName: 'BotB22' })

      const chief = await env.tokens.pairAgent('chief-p22')
      const botA = await env.tokens.provisionProjectBot(chief.token, mA.botAgentId, prjA.id)

      const subProv = await env.http.post(
        '/api/v1/chief/project-bot',
        { agentId: mB.botAgentId, projectId: prjB.id },
        { token: botA.token },
      )
      env.http.expectError(subProv, 403, 'E_FORBIDDEN')

      await env.http.put(`/api/v1/devices/${env.device.deviceId}/chief-tier`, { tier: 'none' })
      await botA.mcp.expectToolError('session_open', { agent: 'agent-1' }, 'E_FORBIDDEN')
      await botA.mcp.expectToolError(
        'agent_send',
        { agent: 'agent-1', message: 'blocked at none', request_id: 'r22-none' },
        'E_FORBIDDEN',
      )

      await env.http.put(`/api/v1/devices/${env.device.deviceId}/chief-tier`, { tier: 'read' })
      await botA.mcp.expectToolOk('project_board', {})
      await botA.mcp.expectToolError(
        'agent_send',
        { agent: 'agent-1', message: 'blocked at read', writes: true, request_id: 'r22-read' },
        'E_FORBIDDEN',
      )

      await env.http.put(`/api/v1/devices/${env.device.deviceId}/chief-tier`, { tier: 'act' })
      await botA.mcp.expectToolError(
        'agent_send',
        { agent: mB.botAgentId, message: 'lateral', request_id: 'r22-lat' },
        'E_FORBIDDEN',
      )
      const okSend = await botA.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'permitted at act',
        request_id: 'r22-ok',
      })
      assert.ok(extractSessionId(okSend))
    },
  })

  // ── 23. t3-pair-23 (F9 + F14) ─────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-23',
    tier: 3,
    feature: [9, 14],
    name: 'Project Bot dispatched sessions & status_summary fold into Reporter loadCompressedSessionBriefing while Reporter drills down and Project Bot stays scoped',
    tags: ['tier3', 'pairwise', 'phase2', 'm3', 'f09', 'f14'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/m23',
        name: 'Managed23',
        slug: 'managed-23',
      })
      const managed = await enableProjectBot(env.http, assert, prjM, { docMode: 'none' })
      const chief = await env.tokens.pairAgent('chief-p23')
      const botM = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prjM.id)

      const now = Date.now()
      await env.device.upsertSession('ses_solo_23', { cwd: '/work/solo23', title: 'Solo Secret' })
      await env.device.appendEvents('ses_solo_23', [
        env.ev('ses_solo_23', 'turn_started', 1, { receivedAt: now }),
        env.ev('ses_solo_23', 'text_delta', 2, { text: 'solo-only-secret', receivedAt: now + 1 }),
        env.ev('ses_solo_23', 'turn_ended', 3, { outcome: { kind: 'completed' }, receivedAt: now + 2 }),
      ])

      await botM.mcp.expectToolOk('project_status_update', { status_summary: 'Briefing status 23' })
      const sendOut = await botM.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'Build report module',
        request_id: 'req-23',
      })
      const childSes = extractSessionId(sendOut)
      assert.ok(childSes)

      await env.device.appendEvents(childSes, [
        env.ev(childSes, 'turn_started', 1, { receivedAt: now + 10 }),
        env.ev(childSes, 'text_delta', 2, { text: 'turn 1 done', receivedAt: now + 11 }),
        env.ev(childSes, 'turn_ended', 3, { outcome: { kind: 'completed' }, receivedAt: now + 12 }),
        env.ev(childSes, 'turn_started', 4, { receivedAt: now + 13 }),
        env.ev(childSes, 'text_delta', 5, { text: 'child-turn2-marker-99', receivedAt: now + 14 }),
        env.ev(childSes, 'turn_ended', 6, { outcome: { kind: 'completed' }, receivedAt: now + 15 }),
      ])
      await env.waitFor(async () => {
        const r = await env.db.query(`SELECT turn_count FROM session_digest_head WHERE session_id=$1`, [childSes])
        return Number(r.rows[0]?.turn_count ?? 0) >= 2
      }, 'child session turns digested')

      const { loadCompressedSessionBriefing } = await import(join(rootDir, 'server/core/src/digest/daily.ts'))
      const briefing = await loadCompressedSessionBriefing(env.db, {
        startMs: now - 3_600_000,
        endMs: now + 3_600_000,
        timeZone: 'UTC',
        maxChars: 1500,
      })
      assert.ok(briefing.text.includes('[托管折叠]'), `Expected [托管折叠] in:\n${briefing.text}`)
      assert.ok(briefing.text.includes('Briefing status 23'))
      assert.ok(briefing.text.includes(childSes))

      const rep = await env.tokens.provisionReporterBot(chief.token, 'ag_rep_p23')
      const repRead = await rep.mcp.expectToolOk('session_read', { session: childSes, tail: 2 })
      assert.ok(JSON.stringify(repRead).includes('child-turn2-marker-99'))

      await botM.mcp.expectToolError('session_read', { session: 'ses_solo_23' }, 'E_FORBIDDEN')
    },
  })

  // ── 24. t3-pair-24 (F16 + F22) ────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-24',
    tier: 3,
    feature: [16, 22],
    name: 'Inbox ProposalCard (project_bot + direct_cli override) & Today TodoLaunchPopover project auto-bind render across zh/en',
    tags: ['tier3', 'pairwise', 'phase3', 'm5', 'f16', 'f22', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({
        devices: [
          {
            name: 'DevA',
            agents: [
              { id: 'chief', kind: 'super', name: 'Anywhere', state: 'ready', engine: { runtime: 'dsh', model: 'mock-mcp-model' }, capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, mcpServers: true } },
              makeCliAgentSpec('exec_a', 'Exec A'),
            ],
          },
          {
            name: 'DevB',
            agents: [makeCliAgentSpec('exec_b', 'Exec B')],
          },
        ],
        browser: true,
        webProxy: true,
      })
      const [devA] = env.devices
      await seedProjectDoc(env, 'projects/alpha', 'Alpha', ['- [ ] Ship M5 @project(alpha)'])

      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/alpha',
        name: 'Alpha',
        slug: 'alpha',
        docPath: 'projects/alpha',
        defaultAgentId: 'exec_a',
      })
      await enableProjectBot(env.http, assert, prjA, {
        docMode: 'existing',
        docPath: 'projects/alpha',
        botName: 'Alpha管家',
      })

      const { candidateId } = await createCandidateForProject(env, 'p24', 'Ship M5 feature', 'Implement UI integration')
      const chief = await env.tokens.pairAgent('chief-p24')
      await chief.mcp.expectToolOk('proposal_create', {
        candidate: candidateId,
        feasible: true,
        reason: 'Belongs to Alpha',
        message: 'Implement UI integration in /work/alpha',
        goal: 'Implement UI integration',
        done_when: ['Tests green'],
        target: { mode: 'project_bot', project_id: prjA.id },
      })

      const inboxPw = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/inbox',
      })
      try {
        await inboxPw.page.getByText('Ship M5 feature', { exact: false }).first().waitFor({ timeout: 10_000 })
        await inboxPw.page.getByText(/交给项目管家路由|Alpha管家/, { exact: false }).first().waitFor({ timeout: 5_000 })

        const overrideBtn = inboxPw.page.getByText(/直连|direct|覆盖/i).first()
        await overrideBtn.click()
        const overrideScope = inboxPw.page.locator('[role="dialog"], .ext-card, .card').filter({ hasText: 'Exec A' }).first()
        await overrideScope.waitFor({ timeout: 5_000 })
        const overrideText = await overrideScope.innerText()
        assert.ok(overrideText.includes('Exec A'), `Expected Exec A in direct override selector, got: ${overrideText}`)
        assert.ok(!overrideText.includes('Exec B'), `Direct CLI override must exclude exec_b on DevB, got: ${overrideText}`)
        await uiAudit.auditDesignChecklist(inboxPw)
      } finally {
        await inboxPw.close()
      }

      const todayPw = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/today',
      })
      try {
        await todayPw.page.getByText('Ship M5', { exact: false }).first().waitFor({ timeout: 10_000 })
        await todayPw.page.locator('button.tl-start').first().click()
        const pop = todayPw.page.locator('[role="dialog"], .tl-popover').first()
        await pop.waitFor({ timeout: 5_000 })
        await pop.getByText(/交给项目管家路由/, { exact: false }).first().waitFor({ timeout: 5_000 })
        await pop.getByText('/work/alpha', { exact: false }).first().waitFor({ timeout: 5_000 })
        const popText = await pop.innerText()
        assert.ok(popText.includes('/work/alpha'), `Expected /work/alpha inside TodoLaunchPopover, got: ${popText}`)
        assert.ok(!popText.includes('Exec B'), `TodoLaunchPopover must exclude agents from DevB, got: ${popText}`)
        await uiAudit.auditDesignChecklist(todayPw)
      } finally {
        await todayPw.close()
      }

      const enTodayPw = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'en',
        theme: 'light',
        hash: '#/today',
      })
      try {
        await enTodayPw.page.getByText('Alpha', { exact: false }).first().waitFor({ timeout: 10_000 })
        await uiAudit.auditDesignChecklist(enTodayPw, { lang: 'en', theme: 'light' })
      } finally {
        await enTodayPw.close()
      }
    },
  })

  // ── 25. t3-pair-25 (F1 + F21) ─────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't3-pair-25',
    tier: 3,
    feature: [1, 21],
    name: 'Create Project Modal surfaces 0049 (device_id, root_path) 409 E_CONFLICT inline and allows re-creating after archive',
    tags: ['tier3', 'pairwise', 'phase3', 'm4', 'f01', 'f21', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: 1, browser: true, webProxy: true })
      const { project: prj1 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/occupied',
        name: 'OccupiedProj',
        slug: 'occupied-25',
      })

      const pw = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/chat',
      })
      try {
        await pw.page.getByRole('button', { name: /新建项目|创建项目|FolderPlus/i }).first().click()
        const modal = pw.page.locator('[role="dialog"]').first()
        await modal.waitFor({ timeout: 5_000 })
        await modal.getByLabel(/工作目录|根目录|rootPath|路径/i).first().fill('/work/occupied')
        await modal.getByRole('button', { name: /创建|提交|完成/i }).first().click()

        await modal.getByText(/已绑定|已存在|冲突|E_CONFLICT/, { exact: false }).first().waitFor({ timeout: 5_000 })
        uiAudit.assertNoPageErrors(pw, '409 conflict in Create Project Modal')

        const beforeCnt = await env.db.query(
          `SELECT count(*)::int AS n FROM projects WHERE device_id=$1 AND root_path='/work/occupied' AND status<>'archived'`,
          [env.device.deviceId],
        )
        assert.equal(beforeCnt.rows[0].n, 1)

        await pw.page.keyboard.press('Escape')
        const sidebar = pw.page.locator('nav.chat-list, [data-testid="chat-sidebar"]').first()
        const row = sidebar.getByText(prj1.name, { exact: false }).first()
        await row.hover()
        await pw.page.getByRole('button', { name: /项目设置|更多|⋯/i }).first().click()
        await pw.page.getByText(/归档项目/, { exact: false }).first().click()
        await pw.page.getByRole('button', { name: /确认归档|归档/i }).first().click()

        await env.waitFor(async () => {
          const got = await env.http.get(`/api/v1/projects/${prj1.id}`)
          return got.body?.project?.status === 'archived'
        }, 'prj1 archived via UI')

        await pw.page.getByRole('button', { name: /新建项目|创建项目|FolderPlus/i }).first().click()
        await modal.waitFor({ timeout: 5_000 })
        await modal.getByLabel(/工作目录|根目录|rootPath|路径/i).first().fill('/work/occupied')
        await modal.getByRole('switch', { name: /管家|Bot/i }).first().click()
        await modal.getByRole('button', { name: /创建|提交|完成/i }).first().click()

        await env.waitFor(async () => {
          const rows = await env.db.query(
            `SELECT status FROM projects WHERE device_id=$1 AND root_path='/work/occupied' ORDER BY created_at`,
            [env.device.deviceId],
          )
          return rows.rows.length === 2 && rows.rows[0].status === 'archived' && rows.rows[1].status === 'active'
        }, 'new active project created on same rootPath after archive')

        await uiAudit.auditDesignChecklist(pw)
      } finally {
        await pw.close()
      }
    },
  })
}
