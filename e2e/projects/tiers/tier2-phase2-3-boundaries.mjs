import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { ProposalTarget } from '../../../packages/protocol/src/extraction.ts'

async function createProject(http, assert, body) {
  const res = await http.post('/api/v1/projects', body)
  assert.equal(res.status, 201, `Precondition POST /api/v1/projects failed (${res.status}): ${res.text}`)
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
  assert.equal(res.status, 200, `Precondition POST /api/v1/projects/${project.id}/bot failed (${res.status}): ${res.text}`)
  assert.ok(res.body?.project?.botAgentId, `Expected botAgentId on project ${project.id}`)
  return res.body.project
}

function assertNotStub404(res, assert, label = 'response') {
  assert.notEqual(
    res.body?.error?.message,
    'no such route',
    `False-pass guard tripped (${label}): Fastify returned "no such route" because route is not implemented`,
  )
}

async function seedProjectDoc(env, path, title = 'Doc', extraTodo = '') {
  const todos = ['- [ ] existing']
  if (extraTodo) todos.push(extraTodo)
  const body = [
    '---', 'type: project', 'created: 2026-11-29', 'status: active', `summary: ${title}`, '---',
    `# ${title}`, '', '## 目标', 'Goal.', '', '## 下一步', '1. One', '', '## 待办', ...todos, '', '## 近期日志', '- log', '',
  ].join('\n')
  await env.commitDoc(path, body)
  return body
}

async function waitForDigestEntry(env, sessionId, minTurns = 1) {
  await env.core.digest?.idle?.()
  await env.waitFor(async () => {
    const r = await env.db.query(
      `SELECT count(*)::int AS n FROM session_digest_entry WHERE session_id=$1`,
      [sessionId],
    )
    return (r.rows[0]?.n ?? 0) >= minTurns
  }, `digest entries >= ${minTurns} for ${sessionId}`)
}

async function seedTurn(env, dev, sessionId, { query = 'Query', reply = 'Reply', seqBase = 1, receivedAt = Date.now(), outcome = { kind: 'completed' }, inputId, minTurns = 1 } = {}) {
  const events = []
  let seq = seqBase
  if (inputId) {
    events.push(env.ev(sessionId, 'user_message', seq++, { inputId, input: query, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' }, receivedAt }))
  }
  events.push(
    env.ev(sessionId, 'turn_started', seq++, { input: query, receivedAt: receivedAt + 1 }),
    env.ev(sessionId, 'text_delta', seq++, { text: reply, receivedAt: receivedAt + 2 }),
    env.ev(sessionId, 'turn_ended', seq++, { outcome, receivedAt: receivedAt + 3 }),
  )
  await dev.appendEvents(sessionId, events)
  await waitForDigestEntry(env, sessionId, minTurns)
}

async function seedApprovalSession(env, dev, sessionId, { cwd, title = 'Approval Gate', action = 'bash', detail = 'npm test', requestId } = {}) {
  const rid = requestId ?? `req_${randomBytes(4).toString('hex')}`
  await dev.upsertSession(sessionId, { cwd, title, state: 'waiting_user', pendingCount: 1 })
  await dev.appendEvents(sessionId, [
    env.ev(sessionId, 'turn_started', 1, { input: title, receivedAt: Date.now() }),
    env.ev(sessionId, 'app_request', 2, {
      requestId: rid,
      type: 'approval',
      requestKind: 'approval',
      action,
      detail,
      title,
      receivedAt: Date.now() + 1,
    }),
  ])
  await env.waitFor(async () => {
    const r = await env.db.query(`SELECT state, pending_requests FROM sessions WHERE id=$1`, [sessionId])
    const row = r.rows[0]
    return row?.state === 'waiting_user' || (Array.isArray(row?.pending_requests) && row.pending_requests.length > 0)
  }, `waiting_user session ${sessionId}`)
  return rid
}

async function seedCandidate(env, id, { title = 'Candidate', goal = 'Do work', doneWhen = ['Done'], sourceId = `src_${id}` } = {}) {
  const now = Date.now()
  await env.db.query(
    `INSERT INTO information_sources(id, kind, name, created_at, updated_at)
     VALUES ($1, 'webhook', 'E2E', $2, $2) ON CONFLICT (id) DO NOTHING`,
    [sourceId, now],
  )
  await env.db.query(
    `INSERT INTO candidates(id, source_id, kind, title, payload, confidence, created_at)
     VALUES ($1, $2, 'task', $3, $4::jsonb, 0.9, $5)`,
    [id, sourceId, title, JSON.stringify({ goal, doneWhen }), now],
  )
}

async function seedPendingProposal(env, { id, candidateId, title, goal, doneWhen, target, message, risk = 'medium' }) {
  const now = Date.now()
  await seedCandidate(env, candidateId, { title, goal, doneWhen })
  const hash = createHash('sha256')
    .update(JSON.stringify({ title, goal, doneWhen, target, message, sideEffects: [] }))
    .digest('hex')
  await env.db.query(
    `INSERT INTO proposals(id, candidate_id, title, goal, done_when, target, message, side_effects, budget, risk, content_hash, status, evidence, acceptance_mode, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, '[]'::jsonb, NULL, $8, $9, 'pending', '[]'::jsonb, 'user', $10, $10)`,
    [id, candidateId, title, goal, JSON.stringify(doneWhen), JSON.stringify(target), message, risk, hash, now],
  )
}

async function assertNoRawI18nKeys(page, assert, selector = 'body') {
  const leaked = await page.evaluate((sel) => {
    const el = document.querySelector(sel)
    const text = el?.innerText ?? ''
    const m = text.match(/\b(?:projects|chat|inspector|today|inbox|docs|console|cmd|todoLaunch|wb)\.[a-z0-9_.]+\b/i)
    return m ? m[0] : null
  }, selector)
  assert.equal(leaked, null, `Raw i18n key leaked in ${selector}: ${leaked}`)
}

function makeDevAgents(cliId, cliName) {
  return [
    {
      id: 'chief',
      kind: 'super',
      name: 'Anywhere',
      state: 'ready',
      engine: { runtime: 'dsh', model: 'mock-mcp-model' },
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, mcpServers: true },
    },
    {
      id: cliId,
      kind: 'cli',
      name: cliName,
      state: 'ready',
      engine: { runtime: 'claude', model: 'claude-sonnet' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false, mcpServers: true },
    },
  ]
}

function makeCliOnlyAgents(cliId = 'agent-1', cliName = 'Claude Code') {
  return [
    {
      id: cliId,
      kind: 'cli',
      name: cliName,
      state: 'ready',
      engine: { runtime: 'claude', model: 'claude-sonnet' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false, mcpServers: true },
    },
  ]
}

function parseBoardSections(boardText) {
  const lines = String(boardText).split('\n')
  const managedIdx = lines.findIndex((l) => /^== Managed Projects\b/.test(l))
  const sessionsIdx = lines.findIndex((l) => /^== Sessions\b/.test(l))
  const managedSection =
    managedIdx === -1
      ? ''
      : lines.slice(managedIdx, sessionsIdx > managedIdx ? sessionsIdx : lines.length).join('\n')
  const standaloneSection =
    sessionsIdx !== -1
      ? lines.slice(sessionsIdx).join('\n')
      : managedIdx === -1
        ? String(boardText)
        : ''
  return { managedIdx, sessionsIdx, managedSection, standaloneSection }
}

async function openTodoLaunchFromDoc(page, active, todoText) {
  const trigger = active.locator('li', { hasText: todoText }).getByRole('button').first()
  await trigger.waitFor({ timeout: 10_000 })
  await trigger.click()

  const dialog = page.locator('[role="dialog"]').last()
  await dialog.waitFor({ timeout: 10_000 })

  const agentsVisible = await dialog.locator('.tl-agents').isVisible().catch(() => false)
  if (!agentsVisible) {
    const saveAndStartBtn = dialog.getByRole('button', { name: /保存并开始|保存并启动|Save.*start/i })
    if ((await saveAndStartBtn.count()) > 0) {
      await saveAndStartBtn.first().click()
      await page.locator('[role="dialog"] .tl-agents').last().waitFor({ timeout: 10_000 })
    }
  }
  return page.locator('[role="dialog"]').filter({ has: page.locator('.tl-agents') }).last()
}

export function registerTests(registry) {
  // ── Feature 12 Boundaries: chief_board folding ────────────────────────────────────────────────────────
  registry.add({
    id: 't2-f12-01',
    tier: 2,
    feature: 12,
    name: 'Private/sensitive child sessions inside managed project never leak title/query/reply on chief_board',
    tags: ['phase2', 'm3', 'f12', 'boundary', 'privacy'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m', name: 'PrivProj' })
      await enableProjectBot(env.http, assert, prjM)

      await env.device.upsertSession('ses_pub', { cwd: '/work/m', title: 'PublicTask' })
      await seedTurn(env, env.device, 'ses_pub', { query: 'PublicQ', reply: 'PublicR' })

      const chief = await env.tokens.pairAgent('chief-f12-b1')
      const pre = await chief.mcp.expectToolOk('chief_board', {})
      const preSections = parseBoardSections(pre.board)
      assert.ok(
        preSections.managedSection.includes('== Managed Projects') &&
          preSections.managedSection.includes(`[${prjM.id}]`) &&
          preSections.managedSection.includes('PrivProj') &&
          preSections.managedSection.includes('ses_pub') &&
          !preSections.standaloneSection.includes('ses_pub'),
        `Precondition failed: managed folded block missing:\n${pre.board}`,
      )

      await env.device.upsertSession('ses_priv', { cwd: '/work/m', privacy: 'private', title: 'TopSecretTitle', state: 'waiting_user', pendingCount: 1 })
      await env.device.appendEvents('ses_priv', [
        env.ev('ses_priv', 'app_request', 1, {
          requestId: 'rq_priv_12',
          type: 'approval',
          requestKind: 'approval',
          action: 'bash',
          detail: 'SecretCmd',
          receivedAt: Date.now(),
        }),
      ])
      await env.waitFor(async () => {
        const r = await env.db.query(`SELECT state FROM sessions WHERE id='ses_priv'`)
        return r.rows[0]?.state === 'waiting_user'
      }, 'ses_priv waiting_user')

      const res = await chief.mcp.expectToolOk('chief_board', {})
      assert.ok(!res.board.includes('TopSecretTitle'), `Private title leaked on chief_board:\n${res.board}`)
      assert.ok(!res.board.includes('SecretCmd'), `Private detail leaked on chief_board:\n${res.board}`)
      assert.ok(res.counts.approvals >= 1 && res.board.includes('ses_priv'), `Expected private waiting session ID counted:\n${res.board}`)
      assert.ok(res.board.includes('[private]'), `Expected [private] marker on chief_board:\n${res.board}`)
    },
  })

  registry.add({
    id: 't2-f12-02',
    tier: 2,
    feature: 12,
    name: 'Managed project with 0 active sessions or only archived children renders cleanly without phantom children',
    tags: ['phase2', 'm3', 'f12', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m', name: 'EmptyFoldProj' })
      const managed = await enableProjectBot(env.http, assert, prjM)
      await env.device.upsertSession('ses_a', { cwd: '/work/m', title: 'SoonArchived' })

      const chief = await env.tokens.pairAgent('chief-f12-b2')
      const pre = await chief.mcp.expectToolOk('chief_board', {})
      const preSections = parseBoardSections(pre.board)
      assert.ok(
        preSections.managedSection.includes('== Managed Projects') &&
          preSections.managedSection.includes(`[${prjM.id}]`) &&
          preSections.managedSection.includes('EmptyFoldProj') &&
          preSections.managedSection.includes('ses_a') &&
          !preSections.standaloneSection.includes('ses_a'),
        `Precondition failed:\n${pre.board}`,
      )

      const arch = await env.http.post('/api/v1/sessions/ses_a/archive', {})
      assert.equal(arch.status, 200, arch.text)

      const res = await chief.mcp.expectToolOk('chief_board', {})
      const resSections = parseBoardSections(res.board)
      assert.ok(resSections.managedSection.includes('== Managed Projects'), `Expected Managed Projects section:\n${res.board}`)
      assert.ok(resSections.managedSection.includes('EmptyFoldProj') || resSections.managedSection.includes(prjM.id))
      assert.ok(/0 active child sessions|no active/i.test(resSections.managedSection), `Expected 0 active child sessions:\n${res.board}`)
      assert.ok(!res.board.includes('ses_a'), `Archived session ses_a leaked on chief_board:\n${res.board}`)
      assert.ok(!res.board.includes(managed.botSessionId), `botSessionId leaked on chief_board:\n${res.board}`)
      assert.equal(res.counts.sessions, pre.counts.sessions - 1, 'Archiving ses_a should decrement sessions count by 1 (leaving only botSessionId)')
    },
  })

  registry.add({
    id: 't2-f12-03',
    tier: 2,
    feature: 12,
    name: 'Extreme scale: 6 managed projects x 6 children + 5 plain sessions strictly <= 2500 chars & preserves approvals',
    tags: ['phase2', 'm3', 'f12', 'boundary', 'scale'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const chief = await env.tokens.pairAgent('chief-f12-b3')

      // Precondition: managed folding exists on chief_board
      const { project: pPre } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p0', name: 'Scale0' })
      await enableProjectBot(env.http, assert, pPre)
      await env.device.upsertSession('ses_pre', { cwd: '/work/p0', title: 'Pre' })
      const pre = await chief.mcp.expectToolOk('chief_board', {})
      const preSections = parseBoardSections(pre.board)
      assert.ok(
        preSections.managedSection.includes('== Managed Projects') &&
          preSections.managedSection.includes(`[${pPre.id}]`) &&
          preSections.managedSection.includes('Scale0') &&
          preSections.managedSection.includes('ses_pre') &&
          !preSections.standaloneSection.includes('ses_pre'),
        `Precondition failed: chief_board not folding managed projects:\n${pre.board}`,
      )

      for (let p = 1; p <= 6; p++) {
        const { project } = await createProject(env.http, assert, {
          deviceId: env.device.deviceId,
          rootPath: `/work/scale${p}`,
          name: `ScaleProjectLongName${p}`,
        })
        await enableProjectBot(env.http, assert, project)
        await env.http.patch(`/api/v1/projects/${project.id}`, { statusSummary: `Progress summary for project ${p} working on modules` })
        for (let c = 1; c <= 6; c++) {
          const sid = `ses_s${p}_${c}`
          if (p === 6 && c === 6) {
            await seedApprovalSession(env, env.device, sid, { cwd: `/work/scale${p}`, title: 'CriticalApproval6' })
          } else {
            await env.device.upsertSession(sid, { cwd: `/work/scale${p}`, title: `Task ${p}-${c}` })
            await seedTurn(env, env.device, sid, { query: `Long query description ${p}-${c}`, reply: `Long reply ${p}-${c}` })
          }
        }
      }
      for (let f = 1; f <= 5; f++) {
        const sid = `ses_plain_${f}`
        await env.device.upsertSession(sid, { cwd: '/work/plain', title: `Plain ${f}` })
        await seedTurn(env, env.device, sid, { query: `Plain work ${f}`, reply: `Plain done ${f}` })
      }

      const res = await chief.mcp.expectToolOk('chief_board', {})
      assert.ok(res.chars <= 2500 && res.board.length <= 2500, `chief_board exceeded 2500 chars: ${res.chars}`)
      assert.ok(res.counts.approvals >= 1 && res.board.includes('ses_s6_6'), `Approval ses_s6_6 lost under truncation:\n${res.board}`)
    },
  })

  registry.add({
    id: 't2-f12-04',
    tier: 2,
    feature: 12,
    name: 'Project Bot permanent session (bot_session_id) is never counted as a child in folded Managed Projects block',
    tags: ['phase2', 'm3', 'f12', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m', name: 'BotExclProj' })
      const managed = await enableProjectBot(env.http, assert, prjM)
      await env.device.upsertSession('ses_real', { cwd: '/work/m', title: 'Real Child' })
      await seedTurn(env, env.device, 'ses_real', { query: 'Real', reply: 'Done' })

      const chief = await env.tokens.pairAgent('chief-f12-b4')
      const pre = await chief.mcp.expectToolOk('chief_board', {})
      const preSections = parseBoardSections(pre.board)
      assert.ok(
        preSections.managedSection.includes('== Managed Projects') &&
          preSections.managedSection.includes(`[${prjM.id}]`) &&
          preSections.managedSection.includes('ses_real') &&
          !preSections.standaloneSection.includes('ses_real'),
        `Precondition failed:\n${pre.board}`,
      )

      await seedTurn(env, env.device, managed.botSessionId, { query: 'Chief dispatch', reply: 'Triaged child' })
      const res = await chief.mcp.expectToolOk('chief_board', {})
      const resSections = parseBoardSections(res.board)
      assert.ok(
        resSections.managedSection.includes('== Managed Projects') &&
          resSections.managedSection.includes(`[${prjM.id}]`) &&
          resSections.managedSection.includes('ses_real') &&
          !resSections.standaloneSection.includes('ses_real'),
        `Expected ses_real folded in Managed Projects section:\n${res.board}`,
      )
      assert.ok(!/\+\d+ more child sessions/i.test(resSections.managedSection), `botSessionId should not inflate child count:\n${res.board}`)
      assert.ok(!res.board.includes(managed.botSessionId), `botSessionId should not appear as child skeleton:\n${res.board}`)
    },
  })

  registry.add({
    id: 't2-f12-05',
    tier: 2,
    feature: 12,
    name: 'Project Bot token cannot call chief_board MCP tool or GET /api/v1/chief/board',
    tags: ['phase2', 'm3', 'f12', 'boundary', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m' })
      const managed = await enableProjectBot(env.http, assert, prjM)
      const chief = await env.tokens.pairAgent('chief-f12-b5')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prjM.id)

      // Precondition
      await chief.mcp.expectToolOk('chief_board', {})
      const preHttp = await chief.client.get('/api/v1/chief/board')
      assert.equal(preHttp.status, 200)
      await bot.mcp.expectToolOk('project_board', {})

      const mcpDeny = await bot.mcp.callTool('chief_board', {})
      assert.ok(mcpDeny.isError === true || mcpDeny.error !== undefined, `Expected chief_board MCP rejection for Project Bot`)
      const code = mcpDeny.structured?.code ?? mcpDeny.error?.data?.code
      assert.ok(['E_FORBIDDEN', 'E_TOOL_NOT_DECLARED', 'E_UNSUPPORTED_METHOD'].includes(code) || mcpDeny.isError, `Unexpected code: ${JSON.stringify(mcpDeny)}`)

      const httpDeny = await bot.client.get('/api/v1/chief/board')
      assertNotStub404(httpDeny, assert, 'GET /api/v1/chief/board')
      bot.client.expectError(httpDeny, 403, 'E_FORBIDDEN')
    },
  })

  // ── Feature 13 Boundaries: Anywhere MCP folding ───────────────────────────────────────────────────────
  registry.add({
    id: 't2-f13-01',
    tier: 2,
    feature: 13,
    name: 'Project Bot cannot pass another project param or session ID to agent_digest/session_outline/read/grep',
    tags: ['phase2', 'm3', 'f13', 'boundary', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/pa' })
      const { project: prjB } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/pb' })
      const manA = await enableProjectBot(env.http, assert, prjA)
      await env.device.upsertSession('ses_a', { cwd: '/work/pa' })
      await seedTurn(env, env.device, 'ses_a', { query: 'QA', reply: 'RA' })
      await env.device.upsertSession('ses_b', { cwd: '/work/pb' })
      await seedTurn(env, env.device, 'ses_b', { query: 'QB', reply: 'RB' })

      const chief = await env.tokens.pairAgent('chief-f13-b1')
      const botA = await env.tokens.provisionProjectBot(chief.token, manA.botAgentId, prjA.id)

      // Precondition
      await chief.mcp.expectToolOk('agent_digest', { project: prjB.id })
      await botA.mcp.expectToolOk('agent_digest', { session: 'ses_a' })

      await botA.mcp.expectToolError('agent_digest', { project: prjB.id }, 'E_FORBIDDEN')
      await botA.mcp.expectToolError('agent_digest', { session: 'ses_b' }, 'E_FORBIDDEN')
      await botA.mcp.expectToolError('session_outline', { session: 'ses_b' }, 'E_FORBIDDEN')
      await botA.mcp.expectToolError('session_read', { session: 'ses_b' }, 'E_FORBIDDEN')
      await botA.mcp.expectToolError('session_grep', { session: 'ses_b', pattern: 'RB' }, 'E_FORBIDDEN')
    },
  })

  registry.add({
    id: 't2-f13-02',
    tier: 2,
    feature: 13,
    name: 'Project Bot agent_digest with include_project_children or topic cannot leak sibling or standalone sessions',
    tags: ['phase2', 'm3', 'f13', 'boundary', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/pa' })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/pb' })
      const manA = await enableProjectBot(env.http, assert, prjA)

      await env.device.upsertSession('ses_a', { cwd: '/work/pa' })
      await seedTurn(env, env.device, 'ses_a', { query: 'shared-canary-13 A', reply: 'ok A' })
      await env.device.upsertSession('ses_b', { cwd: '/work/pb' })
      await seedTurn(env, env.device, 'ses_b', { query: 'shared-canary-13 B', reply: 'ok B' })
      await env.device.upsertSession('ses_free', { cwd: '/work/free' })
      await seedTurn(env, env.device, 'ses_free', { query: 'shared-canary-13 Free', reply: 'ok F' })

      const chief = await env.tokens.pairAgent('chief-f13-b2')
      const botA = await env.tokens.provisionProjectBot(chief.token, manA.botAgentId, prjA.id)

      // Precondition
      const pre = await chief.mcp.expectToolOk('agent_digest', { topic: 'shared-canary-13', include_project_children: true })
      assert.ok((pre.items ?? []).length >= 3, 'Precondition: Chief sees all 3 canary sessions')

      const res = await botA.mcp.expectToolOk('agent_digest', { topic: 'shared-canary-13', include_project_children: true })
      const ids = (res.items ?? []).map((it) => it.head?.session_id ?? it.head?.sessionId)
      assert.deepEqual(ids, ['ses_a'])
    },
  })

  registry.add({
    id: 't2-f13-03',
    tier: 2,
    feature: 13,
    name: 'Chief agent_sessions & agent_digest with non-existent project="prj_ghost" return E_NOT_FOUND',
    tags: ['phase2', 'm3', 'f13', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m' })
      await enableProjectBot(env.http, assert, prjM)
      const chief = await env.tokens.pairAgent('chief-f13-b3')

      // Precondition: tools accept project param
      await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1', project: prjM.id })
      await chief.mcp.expectToolOk('agent_digest', { project: prjM.id })

      await chief.mcp.expectToolError('agent_sessions', { agent: 'agent-1', project: 'prj_ghost' }, 'E_NOT_FOUND')
      await chief.mcp.expectToolError('agent_digest', { project: 'prj_ghost' }, 'E_NOT_FOUND')
    },
  })

  registry.add({
    id: 't2-f13-04',
    tier: 2,
    feature: 13,
    name: 'Chief agent_digest with include_project_children=true still redacts privacy="private" child sessions',
    tags: ['phase2', 'm3', 'f13', 'boundary', 'privacy'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m' })
      await enableProjectBot(env.http, assert, prjM)
      await env.device.upsertSession('ses_pub', { cwd: '/work/m', title: 'Pub' })
      await seedTurn(env, env.device, 'ses_pub', { query: 'pub q', reply: 'public-visible-text' })

      const chief = await env.tokens.pairAgent('chief-f13-b4')
      const pre = await chief.mcp.expectToolOk('agent_digest', { project: prjM.id, include_project_children: true, detail: 'full' })
      assert.ok(JSON.stringify(pre).includes('public-visible-text'), 'Precondition: public child exposed')

      await env.device.upsertSession('ses_priv', { cwd: '/work/m', privacy: 'private', title: 'PrivateSecret' })
      await seedTurn(env, env.device, 'ses_priv', { query: 'secret q', reply: 'secret-private-payload' })

      const res = await chief.mcp.expectToolOk('agent_digest', { project: prjM.id, include_project_children: true, detail: 'entries' })
      assert.ok(!JSON.stringify(res).includes('secret-private-payload'), 'Private reply leaked in agent_digest')
      const privItem = (res.items ?? []).find((it) => (it.head?.session_id ?? it.head?.sessionId) === 'ses_priv')
      assert.ok(privItem && privItem.private === true && (privItem.entries ?? []).length === 0)

      await chief.mcp.expectToolError('agent_digest', { session: 'ses_priv', detail: 'full' }, 'E_PRIVATE')
    },
  })

  registry.add({
    id: 't2-f13-05',
    tier: 2,
    feature: 13,
    name: 'Shared execution agent (agent-1) spanning managed + plain + standalone folds ONLY managed by default',
    tags: ['phase2', 'm3', 'f13', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m' })
      await enableProjectBot(env.http, assert, prjM)
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p' })

      await env.device.upsertSession('ses_m1', { agentId: 'agent-1', cwd: '/work/m' })
      await env.device.upsertSession('ses_m2', { agentId: 'agent-1', cwd: '/work/m' })
      await env.device.upsertSession('ses_p1', { agentId: 'agent-1', cwd: '/work/p' })
      await env.device.upsertSession('ses_free', { agentId: 'agent-1', cwd: '/work/free' })

      const chief = await env.tokens.pairAgent('chief-f13-b5')
      const pre = await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1', include_project_children: true })
      assert.equal((pre.sessions ?? []).length, 4, 'Precondition: include_project_children=true returns all 4')

      const def = await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1' })
      const ids = (def.sessions ?? []).map((s) => s.id).sort()
      assert.deepEqual(ids, ['ses_free', 'ses_p1'])
      const folded = def.folded_projects ?? def.folded ?? []
      assert.ok(folded.some((f) => (f.project_id ?? f.projectId ?? f.id) === prjM.id))
    },
  })

  // ── Feature 14 Boundaries: Reporter loadCompressedSessionBriefing ───────────────────────────────────────
  registry.add({
    id: 't2-f14-01',
    tier: 2,
    feature: 14,
    name: 'Tight maxChars=2000 budget across 12 mixed sessions enforces 100% session coverage without silent drops',
    tags: ['phase2', 'm3', 'f14', 'boundary'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project: pA } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/a', name: 'ManA' })
      await enableProjectBot(env.http, assert, pA)
      const { project: pB } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/b', name: 'ManB' })
      await enableProjectBot(env.http, assert, pB)
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/c', name: 'PlainC' })

      const now = Date.now()
      const allIds = []
      const seedGroup = async (prefix, cwd, count) => {
        for (let i = 1; i <= count; i++) {
          const sid = `${prefix}_${i}`
          allIds.push(sid)
          await env.device.upsertSession(sid, { cwd, title: `Title ${sid}` })
          await seedTurn(env, env.device, sid, { query: `Long query payload ${sid} ` + 'x'.repeat(80), reply: `Long reply ${sid} ` + 'y'.repeat(120), receivedAt: now + allIds.length * 10 })
        }
      }
      await seedGroup('ses_a', '/work/a', 4)
      await seedGroup('ses_b', '/work/b', 4)
      await seedGroup('ses_c', '/work/c', 2)
      await seedGroup('ses_f', '/work/free', 2)

      const dailyMod = await import(join(rootDir, 'server/core/dist/digest/daily.js'))
      const pre = await dailyMod.loadCompressedSessionBriefing(env.db, { startMs: now - 3_600_000, endMs: now + 3_600_000, timeZone: 'UTC', maxChars: 28_000 })
      assert.ok(pre.text.includes('[托管折叠]') && /\[纯目录项目 · 不折叠(?:\s*·\s*[^\]]+)?\]/.test(pre.text), 'Precondition failed: missing folding tags')

      const tight = await dailyMod.loadCompressedSessionBriefing(env.db, { startMs: now - 3_600_000, endMs: now + 3_600_000, timeZone: 'UTC', maxChars: 2000 })
      assert.ok(tight.sessionsTotal >= 12, `Expected >= 12 sessionsTotal, got ${tight.sessionsTotal}`)
      assert.equal(tight.sessionsIncluded, tight.sessionsTotal)
      for (const sid of allIds) {
        assert.ok(tight.text.includes(sid), `Tight budget dropped session ${sid}:\n${tight.text}`)
      }
    },
  })

  registry.add({
    id: 't2-f14-02',
    tier: 2,
    feature: 14,
    name: 'Private child session in managed project keeps 100% ID coverage in [托管折叠] without leaking title/reply',
    tags: ['phase2', 'm3', 'f14', 'boundary', 'privacy'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m', name: 'PrivBrief' })
      await enableProjectBot(env.http, assert, prjM)

      const now = Date.now()
      await env.device.upsertSession('ses_pub', { cwd: '/work/m', title: 'PublicTitleY' })
      await seedTurn(env, env.device, 'ses_pub', { query: 'pub', reply: 'PublicReplyY', receivedAt: now })
      await env.device.upsertSession('ses_priv', { cwd: '/work/m', privacy: 'private', title: 'PrivateTitleX' })
      await seedTurn(env, env.device, 'ses_priv', { query: 'PrivateQueryX', reply: 'PrivateReplyX', receivedAt: now + 10 })

      const dailyMod = await import(join(rootDir, 'server/core/dist/digest/daily.js'))
      const res = await dailyMod.loadCompressedSessionBriefing(env.db, { startMs: now - 3_600_000, endMs: now + 3_600_000, timeZone: 'UTC', maxChars: 24_000 })
      assert.ok(res.text.includes('[托管折叠]') && res.text.includes('PublicTitleY'), `Precondition failed:\n${res.text}`)
      assert.equal(res.sessionsIncluded, res.sessionsTotal)
      assert.ok(res.text.includes('ses_priv'), 'Private session ID must remain covered')
      assert.ok(!res.text.includes('PrivateTitleX') && !res.text.includes('PrivateReplyX'), `Private content leaked:\n${res.text}`)
    },
  })

  registry.add({
    id: 't2-f14-03',
    tier: 2,
    feature: 14,
    name: 'Managed project with 0 child turns in window emits no phantom children; Bot-only turns handled cleanly',
    tags: ['phase2', 'm3', 'f14', 'boundary'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project: p1 } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m1', name: 'ActiveM1' })
      await enableProjectBot(env.http, assert, p1)
      const { project: p2 } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m2', name: 'BotOnlyM2' })
      const man2 = await enableProjectBot(env.http, assert, p2)
      const { project: p3 } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m3', name: 'QuietM3' })
      await enableProjectBot(env.http, assert, p3)

      const now = Date.now()
      await env.device.upsertSession('ses_m1_c', { cwd: '/work/m1', title: 'ChildM1' })
      await seedTurn(env, env.device, 'ses_m1_c', { query: 'Work', reply: 'Done', receivedAt: now })
      await seedTurn(env, env.device, man2.botSessionId, { query: 'Route check', reply: 'No child runs needed', receivedAt: now + 10 })

      const dailyMod = await import(join(rootDir, 'server/core/dist/digest/daily.js'))
      const res = await dailyMod.loadCompressedSessionBriefing(env.db, { startMs: now - 3_600_000, endMs: now + 3_600_000, timeZone: 'UTC', maxChars: 24_000 })
      assert.ok(res.text.includes('[托管折叠]') && res.text.includes('ses_m1_c'), `Precondition failed:\n${res.text}`)
      assert.ok(!res.text.includes('QuietM3'), `QuietM3 with 0 turns should not emit phantom rows:\n${res.text}`)
      assert.ok(!res.text.includes(`| ${man2.botSessionId} `) && !res.text.includes(`- ${man2.botSessionId}`), `Bot permanent session must not appear as child dev row:\n${res.text}`)
    },
  })

  registry.add({
    id: 't2-f14-04',
    tier: 2,
    feature: 14,
    name: 'Worker sessions, archived sessions, and out-of-window turns are excluded cleanly',
    tags: ['phase2', 'm3', 'f14', 'boundary'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m', name: 'FilterM' })
      await enableProjectBot(env.http, assert, prjM)

      const now = Date.now()
      await env.device.upsertSession('ses_in', { cwd: '/work/m', title: 'InWindow' })
      await seedTurn(env, env.device, 'ses_in', { query: 'In', reply: 'Ok', receivedAt: now })
      await env.device.upsertSession('ses_worker', { cwd: '/work/m', worker: true, title: 'WorkerSes' })
      await env.device.appendEvents('ses_worker', [
        env.ev('ses_worker', 'turn_started', 1, { input: 'W', receivedAt: now + 5 }),
        env.ev('ses_worker', 'text_delta', 2, { text: 'W', receivedAt: now + 6 }),
        env.ev('ses_worker', 'turn_ended', 3, { outcome: { kind: 'completed' }, receivedAt: now + 7 }),
      ])
      await env.core.digest?.idle?.()
      await env.device.upsertSession('ses_old', { cwd: '/work/m', title: 'OldSes' })
      await seedTurn(env, env.device, 'ses_old', { query: 'Old', reply: 'Old', receivedAt: now - 10 * 86_400_000 })

      const dailyMod = await import(join(rootDir, 'server/core/dist/digest/daily.js'))
      const res = await dailyMod.loadCompressedSessionBriefing(env.db, { startMs: now - 3_600_000, endMs: now + 3_600_000, timeZone: 'UTC', maxChars: 24_000 })
      assert.ok(res.text.includes('[托管折叠]') && res.text.includes('ses_in'), `Precondition failed:\n${res.text}`)
      assert.ok(!res.text.includes('ses_worker') && !res.text.includes('ses_old'))
    },
  })

  registry.add({
    id: 't2-f14-05',
    tier: 2,
    feature: 14,
    name: 'POST /api/v1/daily-digest/run rejects Project Bot (403 E_FORBIDDEN) & Reporter cannot call write/dispatch tools',
    tags: ['phase2', 'm3', 'f14', 'boundary', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m' })
      const managed = await enableProjectBot(env.http, assert, prjM)
      const chief = await env.tokens.pairAgent('chief-f14-b5')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prjM.id)
      const reporter = await env.tokens.provisionReporterBot(chief.token)

      await env.device.upsertSession('ses_r', { cwd: '/work/m' })
      await seedTurn(env, env.device, 'ses_r', { query: 'Rep', reply: 'RepDone' })

      // Precondition
      const preRun = await chief.client.post('/api/v1/daily-digest/run', {})
      assert.equal(preRun.status, 200)
      await reporter.mcp.expectToolOk('session_read', { session: 'ses_r', tail: 1 })
      const chiefTools = await chief.mcp.listTools()
      assert.ok(chiefTools.some((t) => t.name === 'project_dispatch'), 'Precondition: Chief tools/list must include project_dispatch')

      const botRun = await bot.client.post('/api/v1/daily-digest/run', {})
      assertNotStub404(botRun, assert, 'POST /api/v1/daily-digest/run')
      bot.client.expectError(botRun, 403, 'E_FORBIDDEN')

      const sendDeny = await reporter.mcp.callTool('agent_send', { agent: 'agent-1', message: 'hi', request_id: 'r-rep-1' })
      const pdDeny = await reporter.mcp.callTool('project_dispatch', { project: prjM.id, goal: 'hi', request_id: 'r-rep-2' })
      assert.ok(sendDeny.isError === true || sendDeny.error !== undefined)
      assert.ok(pdDeny.isError === true || pdDeny.error !== undefined)
    },
  })

  // ── Feature 15 Boundaries: project_dispatch, project_escalate, project_status_update ──────────────────
  registry.add({
    id: 't2-f15-01',
    tier: 2,
    feature: 15,
    name: 'Chief project_dispatch rejects plain project (no Bot), archived project, and missing project',
    tags: ['phase2', 'm3', 'f15', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m' })
      await enableProjectBot(env.http, assert, prjM)
      const { project: prjPlain } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/plain' })
      const { project: prjArch } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/arch' })
      await enableProjectBot(env.http, assert, prjArch)
      await env.http.del(`/api/v1/projects/${prjArch.id}`)

      const chief = await env.tokens.pairAgent('chief-f15-b1')
      await chief.mcp.expectToolOk('project_dispatch', { project: prjM.id, goal: 'Precondition', request_id: 'pre-pd' })

      const plainErr = await chief.mcp.expectToolError('project_dispatch', { project: prjPlain.id, goal: 'Fail', request_id: 'pd-plain' })
      assert.ok(['E_CONFLICT', 'E_VALIDATION'].includes(plainErr.code), `Expected E_CONFLICT/E_VALIDATION, got ${plainErr.code}`)
      const archErr = await chief.mcp.expectToolError('project_dispatch', { project: prjArch.id, goal: 'Fail', request_id: 'pd-arch' })
      assert.ok(['E_CONFLICT', 'E_VALIDATION'].includes(archErr.code), `Expected E_CONFLICT/E_VALIDATION, got ${archErr.code}`)
      await chief.mcp.expectToolError('project_dispatch', { project: 'prj_missing', goal: 'Fail', request_id: 'pd-miss' }, 'E_NOT_FOUND')
    },
  })

  registry.add({
    id: 't2-f15-02',
    tier: 2,
    feature: 15,
    name: 'Project Bot cannot invoke project_dispatch (even for its own project)',
    tags: ['phase2', 'm3', 'f15', 'boundary', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m' })
      const managed = await enableProjectBot(env.http, assert, prjM)
      const chief = await env.tokens.pairAgent('chief-f15-b2')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prjM.id)

      const chiefTools = await chief.mcp.listTools()
      assert.ok(chiefTools.some((t) => t.name === 'project_dispatch'), 'Precondition: Chief tools/list must include project_dispatch')
      await chief.mcp.expectToolOk('project_dispatch', { project: prjM.id, goal: 'Pre', request_id: 'pre-pd-2' })

      const deny = await bot.mcp.callTool('project_dispatch', { project: prjM.id, goal: 'Self dispatch', request_id: 'req-self-pd' })
      assert.ok(deny.isError === true || deny.error !== undefined)
      const code = deny.structured?.code ?? deny.error?.data?.code
      assert.ok(['E_FORBIDDEN', 'E_TOOL_NOT_DECLARED', 'E_UNSUPPORTED_METHOD'].includes(code) || deny.isError)
    },
  })

  registry.add({
    id: 't2-f15-03',
    tier: 2,
    feature: 15,
    name: 'Chief cannot invoke project_escalate & Project Bot cannot update another project status',
    tags: ['phase2', 'm3', 'f15', 'boundary', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/a' })
      const manA = await enableProjectBot(env.http, assert, prjA)
      const { project: prjB } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/b' })
      await enableProjectBot(env.http, assert, prjB)
      await env.http.patch(`/api/v1/projects/${prjB.id}`, { statusSummary: 'Original B' })

      const chief = await env.tokens.pairAgent('chief-f15-b3')
      const botA = await env.tokens.provisionProjectBot(chief.token, manA.botAgentId, prjA.id)

      await botA.mcp.expectToolOk('project_status_update', { status_summary: 'OK A' })
      await botA.mcp.expectToolOk('project_escalate', { kind: 'blocker', subject: 'pre', summary: 'pre' })

      const chiefEsc = await chief.mcp.callTool('project_escalate', { kind: 'blocker', subject: 'chief', summary: 'cannot' })
      assert.ok(chiefEsc.isError === true || chiefEsc.error !== undefined)
      const chiefEscCode = chiefEsc.structured?.code ?? chiefEsc.error?.data?.code
      assert.ok(['E_FORBIDDEN', 'E_TOOL_NOT_DECLARED', 'E_UNSUPPORTED_METHOD'].includes(chiefEscCode) || chiefEsc.isError)

      await botA.mcp.expectToolError('project_status_update', { project: prjB.id, status_summary: 'Hijack' }, 'E_FORBIDDEN')
      const getB = await env.http.get(`/api/v1/projects/${prjB.id}`)
      assert.equal(getB.body.project.statusSummary, 'Original B')
    },
  })

  registry.add({
    id: 't2-f15-04',
    tier: 2,
    feature: 15,
    name: 'project_dispatch request_id param mismatch (E_CONFLICT) & invalid args (E_VALIDATION)',
    tags: ['phase2', 'm3', 'f15', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m' })
      const managed = await enableProjectBot(env.http, assert, prjM)
      const chief = await env.tokens.pairAgent('chief-f15-b4')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prjM.id)

      await chief.mcp.expectToolOk('project_dispatch', { project: prjM.id, goal: 'G1', request_id: 'req-dup-1' })
      await chief.mcp.expectToolError('project_dispatch', { project: prjM.id, goal: 'G2', request_id: 'req-dup-1' }, 'E_CONFLICT')

      await chief.mcp.expectToolError('project_dispatch', { project: prjM.id, goal: '', request_id: 'req-val-1' }, 'E_VALIDATION')
      await bot.mcp.expectToolError('project_escalate', { kind: 'out_of_scope', subject: '', summary: 's' }, 'E_VALIDATION')
      await bot.mcp.expectToolError('project_status_update', { status_summary: 'x'.repeat(2500) }, 'E_VALIDATION')
    },
  })

  registry.add({
    id: 't2-f15-05',
    tier: 2,
    feature: 15,
    name: 'project_escalate forces target_agent_id=NULL & project_dispatch respects "none" device tier (E_FORBIDDEN)',
    tags: ['phase2', 'm3', 'f15', 'boundary', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/a' })
      const manA = await enableProjectBot(env.http, assert, prjA)
      const { project: prjB } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/b' })
      const manB = await enableProjectBot(env.http, assert, prjB)

      const chief = await env.tokens.pairAgent('chief-f15-b5')
      const botA = await env.tokens.provisionProjectBot(chief.token, manA.botAgentId, prjA.id)

      await chief.mcp.expectToolOk('project_dispatch', { project: prjA.id, goal: 'Pre', request_id: 'pre-tier' })
      await botA.mcp.expectToolOk('project_escalate', {
        kind: 'out_of_scope',
        subject: 'Help cross-project',
        summary: 'Lateral attempt',
        target_agent_id: manB.botAgentId,
        target_project: prjB.id,
      })

      const wakes = await env.db.query(`SELECT target_agent_id, text FROM chief_wakes ORDER BY id DESC LIMIT 5`)
      const escWake = wakes.rows.find((w) => w.text.includes('Lateral attempt'))
      assert.ok(escWake && escWake.target_agent_id === null, `Escalation wake must force target_agent_id=NULL: ${JSON.stringify(escWake)}`)

      await env.http.put(`/api/v1/devices/${env.device.deviceId}/chief-tier`, { tier: 'none' })
      await chief.mcp.expectToolError('project_dispatch', { project: prjB.id, goal: 'Blocked', request_id: 'pd-none' }, 'E_FORBIDDEN')
    },
  })

  // ── Feature 16 Boundaries: ProposalTarget(project_bot) & TodoLaunchPopover (Backend + UI) ─────────────
  registry.add({
    id: 't2-f16-01',
    tier: 2,
    feature: 16,
    name: 'proposal_create with mode="project_bot" rejects missing projectId, ghost, archived, or plain project',
    tags: ['phase2', 'm3', 'f16', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m' })
      await enableProjectBot(env.http, assert, prjM)
      const { project: prjPlain } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/plain' })
      const { project: prjArch } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/arch' })
      await enableProjectBot(env.http, assert, prjArch)
      await env.http.del(`/api/v1/projects/${prjArch.id}`)

      const chief = await env.tokens.pairAgent('chief-f16-b1')
      await seedCandidate(env, 'cand_16_b1_ok', { title: 'Valid' })
      await chief.mcp.expectToolOk('proposal_create', {
        candidate: 'cand_16_b1_ok',
        feasible: true,
        reason: 'Ok',
        message: 'Do valid',
        goal: 'Valid',
        done_when: ['Ok'],
        target: { mode: 'project_bot', project_id: prjM.id },
      })

      await seedCandidate(env, 'cand_16_b1_bad', { title: 'Invalid' })
      for (const target of [
        { mode: 'project_bot' },
        { mode: 'project_bot', project_id: 'prj_missing' },
        { mode: 'project_bot', project_id: prjArch.id },
        { mode: 'project_bot', project_id: prjPlain.id },
      ]) {
        const res = await chief.mcp.callTool('proposal_create', {
          candidate: 'cand_16_b1_bad',
          feasible: true,
          reason: 'Bad',
          message: 'Do bad',
          goal: 'Bad',
          done_when: ['Ok'],
          target,
        })
        assert.equal(res.isError, true, `Expected error for target ${JSON.stringify(target)}`)
      }
      const props = await env.db.query(`SELECT count(*)::int AS n FROM proposals WHERE candidate_id='cand_16_b1_bad'`)
      assert.equal(props.rows[0].n, 0)
    },
  })

  registry.add({
    id: 't2-f16-02',
    tier: 2,
    feature: 16,
    name: 'Project Bot proposal_create rejects cross-project projectId, cross-device device & out-of-root cwd',
    tags: ['phase2', 'm3', 'f16', 'boundary', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'PrimaryMac' },
          { name: 'SecondaryBox', agents: makeCliOnlyAgents('agent-1', 'Claude Secondary') },
        ],
      })
      const [dev1, dev2] = env.devices
      const { project: prjA } = await createProject(env.http, assert, { deviceId: dev1.deviceId, rootPath: '/work/pa' })
      const manA = await enableProjectBot(env.http, assert, prjA)
      const { project: prjB } = await createProject(env.http, assert, { deviceId: dev2.deviceId, rootPath: '/work/pb' })
      await enableProjectBot(env.http, assert, prjB)

      const chief = await env.tokens.pairAgent('chief-f16-b2')
      const botA = await env.tokens.provisionProjectBot(chief.token, manA.botAgentId, prjA.id)

      await botA.mcp.expectToolOk('proposal_create', {
        feasible: true,
        reason: 'Ok',
        message: 'Do A',
        goal: 'A',
        done_when: ['Done'],
        target: { mode: 'new', agent: 'agent-1', device: dev1.deviceId, cwd: '/work/pa' },
      })

      for (const target of [
        { mode: 'project_bot', project_id: prjB.id },
        { mode: 'new', agent: 'agent-1', device: dev2.deviceId, cwd: '/work/pb' },
        { mode: 'new', agent: 'agent-1', device: dev1.deviceId, cwd: '/outside' },
      ]) {
        const res = await botA.mcp.callTool('proposal_create', {
          feasible: true,
          reason: 'Bad',
          message: 'Bad',
          goal: 'Bad',
          done_when: ['Done'],
          target,
        })
        assert.equal(res.isError, true, `Expected rejection for ${JSON.stringify(target)}`)
      }
      const cnt = await env.db.query(`SELECT count(*)::int AS n FROM proposals WHERE target->>'projectId'=$1`, [prjA.id])
      assert.equal(cnt.rows[0].n, 1)
      const badCnt = await env.db.query(`SELECT count(*)::int AS n FROM proposals WHERE goal='Bad'`)
      assert.equal(badCnt.rows[0].n, 0)
    },
  })

  registry.add({
    id: 't2-f16-03',
    tier: 2,
    feature: 16,
    name: 'Approving mode="project_bot" proposal after Bot disabled or device offline fails cleanly without dev2 fallback',
    tags: ['phase2', 'm3', 'f16', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'PrimaryMac' },
          { name: 'SecondaryBox', agents: makeCliOnlyAgents('agent-2', 'Claude Secondary') },
        ],
      })
      const [dev1, dev2] = env.devices
      const { project: prj1 } = await createProject(env.http, assert, { deviceId: dev1.deviceId, rootPath: '/work/p1' })
      const man1 = await enableProjectBot(env.http, assert, prj1)

      await seedPendingProposal(env, {
        id: 'prop_16_b3_a',
        candidateId: 'cand_16_b3_a',
        title: 'Bot disabled test',
        goal: 'Goal A',
        doneWhen: ['Done'],
        target: { mode: 'project_bot', projectId: prj1.id, botAgentId: man1.botAgentId },
        message: 'Run A',
      })
      const pre = await env.http.get('/api/v1/proposals/prop_16_b3_a')
      assert.equal(pre.status, 200)

      await env.http.post(`/api/v1/projects/${prj1.id}/bot`, { enabled: false })
      const decDisabled = await env.http.post('/api/v1/proposals/prop_16_b3_a/decide', { action: 'approve' })
      assertNotStub404(decDisabled, assert, 'decide disabled bot')
      assert.ok(decDisabled.body?.ok === false || decDisabled.status >= 400, `Expected failure when Bot disabled: ${decDisabled.text}`)

      const { project: prj2 } = await createProject(env.http, assert, { deviceId: dev1.deviceId, rootPath: '/work/p2' })
      const man2 = await enableProjectBot(env.http, assert, prj2)
      await seedPendingProposal(env, {
        id: 'prop_16_b3_b',
        candidateId: 'cand_16_b3_b',
        title: 'Device offline test',
        goal: 'Goal B',
        doneWhen: ['Done'],
        target: { mode: 'project_bot', projectId: prj2.id, botAgentId: man2.botAgentId },
        message: 'Run B',
      })
      await dev1.disconnect()
      const decOffline = await env.http.post('/api/v1/proposals/prop_16_b3_b/decide', { action: 'approve' })
      assert.ok(decOffline.body?.ok === false || decOffline.status === 503 || decOffline.status === 409, `Expected offline error: ${decOffline.text}`)
      assert.equal(dev2.calls.sessionOpen.length, 0, 'Must NEVER fall back to dev2')
    },
  })

  registry.add({
    id: 't2-f16-04',
    tier: 2,
    feature: 16,
    name: 'ProposalTarget strict Zod rejects unknown/invalid fields & cross-device direct-CLI override rejected',
    tags: ['phase2', 'm3', 'f16', 'boundary', 'protocol'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'PrimaryMac' },
          { name: 'SecondaryBox', agents: makeCliOnlyAgents('agent-1', 'Claude Secondary') },
        ],
      })
      const [dev1, dev2] = env.devices
      const { project: prjM } = await createProject(env.http, assert, { deviceId: dev1.deviceId, rootPath: '/work/m' })
      await enableProjectBot(env.http, assert, prjM)

      assert.equal(ProposalTarget.safeParse({ mode: 'project_bot', projectId: prjM.id }).success, true)
      assert.equal(ProposalTarget.safeParse({ mode: 'project_bot', projectId: prjM.id, bogus: 1 }).success, false)
      assert.equal(ProposalTarget.safeParse({ mode: 'bad' }).success, false)
      assert.equal(ProposalTarget.safeParse({ mode: 'project_bot', fallbackMode: 'bad' }).success, false)

      await seedPendingProposal(env, {
        id: 'prop_16_b4',
        candidateId: 'cand_16_b4',
        title: 'Override guard',
        goal: 'Goal',
        doneWhen: ['Done'],
        target: { mode: 'project_bot', projectId: prjM.id },
        message: 'Run on dev1 only',
      })

      const decCross = await env.http.post('/api/v1/proposals/prop_16_b4/decide', {
        action: 'approve',
        target: { mode: 'new', agentId: 'agent-1', deviceId: dev2.deviceId, cwd: '/work/m' },
      })
      assert.ok(decCross.status >= 400 || decCross.body?.ok === false, `Cross-device override must be rejected: ${decCross.text}`)
      assert.equal(dev2.calls.sessionOpen.length, 0)
    },
  })

  registry.add({
    id: 't2-f16-05',
    tier: 2,
    feature: 16,
    name: 'todo_launch on project-owned todo rejects wrong device, out-of-root cwd, and offline bound device',
    tags: ['phase2', 'm3', 'f16', 'boundary', 'todo'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'PrimaryMac' },
          { name: 'SecondaryBox', agents: makeCliOnlyAgents('agent-1', 'Claude Secondary') },
        ],
      })
      const [dev1, dev2] = env.devices
      await seedProjectDoc(env, 'projects/alpha', 'Alpha', '- [ ] First <!-- todo:t_ok -->\n- [ ] Second <!-- todo:t_bad -->')
      await createProject(env.http, assert, {
        deviceId: dev1.deviceId,
        rootPath: '/work/alpha',
        slug: 'alpha',
        docPath: 'projects/alpha',
      })

      const chief = await env.tokens.pairAgent('chief-f16-b5')
      await chief.mcp.expectToolOk('todo_launch', {
        todo_id: 't_ok',
        doc_path: 'projects/alpha',
        agent: 'agent-1',
        device: dev1.deviceId,
        cwd: '/work/alpha',
      })

      await chief.mcp.expectToolError('todo_launch', {
        todo_id: 't_bad',
        doc_path: 'projects/alpha',
        agent: 'agent-1',
        device: dev2.deviceId,
        cwd: '/work/alpha',
      }, 'E_FORBIDDEN')

      const badCwd = await chief.mcp.expectToolError('todo_launch', {
        todo_id: 't_bad',
        doc_path: 'projects/alpha',
        agent: 'agent-1',
        device: dev1.deviceId,
        cwd: '/outside',
      })
      assert.ok(['E_VALIDATION', 'E_FORBIDDEN'].includes(badCwd.code))

      await dev1.disconnect()
      await chief.mcp.expectToolError('todo_launch', {
        todo_id: 't_bad',
        doc_path: 'projects/alpha',
        agent: 'agent-1',
        device: dev1.deviceId,
        cwd: '/work/alpha',
      }, 'E_DEVICE_OFFLINE')
      assert.equal(dev2.calls.sessionOpen.length, 0)
    },
  })

  registry.add({
    id: 't2-f16-06',
    tier: 2,
    feature: 16,
    name: 'TodoLaunchPopover excludes cross-device agents when todo belongs to a single-device project',
    tags: ['phase3', 'm5', 'f16', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'MacBook', agents: makeDevAgents('agent-1', 'Claude Code') },
          { name: 'Linux-Rig', agents: makeCliOnlyAgents('agent-linux', 'Codex-Linux') },
        ],
        browser: true,
      })
      const [dev1] = env.devices
      const rootPath = join(env.workspaceDir, 'mac-repo')
      await seedProjectDoc(env, 'projects/mac-repo', 'MacRepo', '- [ ] Run local lint')
      await createProject(env.http, assert, {
        deviceId: dev1.deviceId,
        rootPath,
        slug: 'mac-repo',
        docPath: 'projects/mac-repo',
        name: 'MacRepo',
      })

      const pageWrap = await env.openAppPage({ lang: 'zh', theme: 'light', hash: '#/docs/projects/mac-repo' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const dialog = await openTodoLaunchFromDoc(pageWrap.page, active, 'Run local lint')
      // Positive guard
      const claudeBtn = dialog.locator('.tl-agents button', { hasText: /Claude Code/i }).first()
      await claudeBtn.waitFor({ timeout: 5_000 })
      assert.equal(await claudeBtn.isDisabled(), false)
      assert.equal(await dialog.locator('#tl-cwd').inputValue(), rootPath)

      // Boundary: cross-device Codex-Linux must not be selectable
      const linuxBtns = dialog.locator('.tl-agents button', { hasText: /Codex-Linux|Linux-Rig/i })
      const cnt = await linuxBtns.count()
      for (let i = 0; i < cnt; i++) {
        assert.equal(await linuxBtns.nth(i).isDisabled(), true, 'Cross-device agent must be excluded or disabled')
      }
    },
  })

  registry.add({
    id: 't2-f16-07',
    tier: 2,
    feature: 16,
    name: 'TodoLaunchPopover shows offline blocker when bound device disconnects (never falls back to online dev2)',
    tags: ['phase3', 'm5', 'f16', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'MacBook', agents: makeDevAgents('agent-1', 'Claude Code') },
          { name: 'BackupMac', agents: makeCliOnlyAgents('agent-2', 'Claude Backup') },
        ],
        browser: true,
      })
      const [dev1, dev2] = env.devices
      const rootPath = join(env.workspaceDir, 'offline-proj')
      await seedProjectDoc(env, 'projects/offline-proj', 'OfflineProj', '- [ ] Ship patch')
      const { project } = await createProject(env.http, assert, {
        deviceId: dev1.deviceId,
        rootPath,
        slug: 'offline-proj',
        docPath: 'projects/offline-proj',
        name: 'OfflineProj',
      })
      await enableProjectBot(env.http, assert, project, { docMode: 'existing', docPath: 'projects/offline-proj' })
      await dev1.disconnect()

      const pageWrap = await env.openAppPage({ lang: 'zh', theme: 'light', hash: '#/docs/projects/offline-proj' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const dialog = await openTodoLaunchFromDoc(pageWrap.page, active, 'Ship patch')
      const txt = await dialog.innerText()
      // Positive guard
      assert.ok(txt.includes('OfflineProj') || txt.includes('MacBook') || txt.includes('Ship patch'))
      // Boundary: BackupMac never offered, offline blocker visible
      assert.ok(!txt.includes('BackupMac') && !txt.includes('Claude Backup'), `BackupMac must never appear:\n${txt}`)
      assert.ok(/离线|offline|E_DEVICE_OFFLINE/i.test(txt) || (await dialog.getByRole('button', { name: /启动|开始|Launch/i }).last().isDisabled()))
      assert.equal(dev2.calls.sessionOpen.length, 0)
    },
  })

  registry.add({
    id: 't2-f16-08',
    tier: 2,
    feature: 16,
    name: 'ProposalCard direct_cli override excludes cross-device agents and locks cwd to project root_path',
    tags: ['phase3', 'm5', 'f16', 'boundary', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'MacBook', agents: makeDevAgents('agent-1', 'Claude Code') },
          { name: 'GPU-Box', agents: makeCliOnlyAgents('agent-gpu', 'Codex-GPU') },
        ],
        browser: true,
      })
      const [dev1] = env.devices
      const rootPath = join(env.workspaceDir, 'pinned')
      const { project } = await createProject(env.http, assert, { deviceId: dev1.deviceId, rootPath, name: 'PinnedProj' })
      const managed = await enableProjectBot(env.http, assert, project, { docMode: 'none', botName: 'PinnedProj Bot' })
      await seedPendingProposal(env, {
        id: 'prop_ui_16_b8',
        candidateId: 'cand_ui_16_b8',
        title: 'Verify direct_cli device lock',
        goal: 'Lock to dev1',
        doneWhen: ['Locked'],
        target: { mode: 'project_bot', projectId: project.id, botAgentId: managed.botAgentId, deviceId: dev1.deviceId, cwd: rootPath, agentId: 'agent-1' },
        message: 'Check override',
      })

      const pageWrap = await env.openAppPage({ lang: 'en', theme: 'light', hash: '#/inbox' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const railItem = active.locator('[id="live-inbox-prop:prop_ui_16_b8"]')
      await railItem.waitFor({ timeout: 10_000 })
      await railItem.click()
      const stage = active.locator('.inbox-stage')
      await stage.waitFor({ timeout: 10_000 })
      const directBtn = stage.getByRole('tab', { name: /直派本机 CLI|Direct (device )?CLI/i })
      await directBtn.click()

      const cardText = await stage.innerText()
      assert.ok(cardText.includes('MacBook') && cardText.includes('Claude Code'))
      assert.ok(!cardText.includes('GPU-Box') && !cardText.includes('Codex-GPU'), `Cross-device agent leaked in ProposalCard:\n${cardText}`)
      await uiAudit.auditThemeAndI18n(pageWrap.page, { theme: 'light', lang: 'en' })
      await assertNoRawI18nKeys(pageWrap.page, assert, '.page-slot[data-active="on"]')
    },
  })

  // ── Feature 17 Boundaries: Minimum privilege intersection & circuit breakers ──────────────────────────
  registry.add({
    id: 't2-f17-01',
    tier: 2,
    feature: 17,
    name: 'Device tier "read" blocks Project Bot write dispatch even when autonomy_mode is "auto_all"',
    tags: ['phase2', 'm3', 'f17', 'boundary', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/priv', autonomyMode: 'auto_all' })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f17-b1')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      await env.http.put(`/api/v1/devices/${env.device.deviceId}/chief-tier`, { tier: 'act' })
      await bot.mcp.expectToolOk('session_open', { agent: 'agent-1', writes: true })
      const countBefore = env.device.calls.sessionOpen.length

      await env.http.put(`/api/v1/devices/${env.device.deviceId}/chief-tier`, { tier: 'read' })
      await bot.mcp.expectToolError('session_open', { agent: 'agent-1', writes: true }, 'E_FORBIDDEN')
      await bot.mcp.expectToolError('agent_send', { agent: 'agent-1', message: 'edit', writes: true, request_id: 'r-read-blk' }, 'E_FORBIDDEN')
      assert.equal(env.device.calls.sessionOpen.length, countBefore)
    },
  })

  registry.add({
    id: 't2-f17-02',
    tier: 2,
    feature: 17,
    name: 'Project autonomy_mode="ask_all" blocks auto-dispatch even under device tier "act", allowing proposal_create',
    tags: ['phase2', 'm3', 'f17', 'boundary', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/ask', autonomyMode: 'ask_all' })
      const managed = await enableProjectBot(env.http, assert, project)
      await env.http.put(`/api/v1/devices/${env.device.deviceId}/chief-tier`, { tier: 'act' })
      const chief = await env.tokens.pairAgent('chief-f17-b2')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)
      const opensBefore = env.device.calls.sessionOpen.length

      await bot.mcp.expectToolOk('proposal_create', {
        feasible: true,
        reason: 'ask_all requires user',
        message: 'Execute work',
        goal: 'Work',
        done_when: ['Done'],
        target: { mode: 'new', agent: 'agent-1', device: env.device.deviceId, cwd: '/work/ask' },
      })

      await bot.mcp.expectToolError('session_open', { agent: 'agent-1', writes: true }, 'E_FORBIDDEN')
      await bot.mcp.expectToolError('agent_send', { agent: 'agent-1', message: 'run', request_id: 'r-ask-blk' }, 'E_FORBIDDEN')
      assert.equal(env.device.calls.sessionOpen.length, opensBefore)
    },
  })

  registry.add({
    id: 't2-f17-03',
    tier: 2,
    feature: 17,
    name: 'dispatch_depth >= 2 hard-blocks 3rd hop with zero device RPCs',
    tags: ['phase2', 'm3', 'f17', 'boundary', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/depth' })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f17-b3')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      // Precondition: depth 1 + depth 2 succeed
      await chief.mcp.expectToolOk('project_dispatch', { project: project.id, goal: 'Hop 1', request_id: 'req-d1-b' })
      const d2 = await bot.mcp.expectToolOk('agent_send', { agent: 'agent-1', from_session: managed.botSessionId, message: 'Hop 2', request_id: 'req-d2-b' })
      const sesD2 = d2.session_id ?? d2.sessionId
      await env.db.query(`UPDATE agent_dispatch_receipts SET dispatch_depth = 2 WHERE request_id='req-d2-b'`)

      const sendsBefore = env.device.calls.sessionSend.length
      const hop3 = await bot.mcp.expectToolError('agent_send', {
        session: sesD2,
        from_session: sesD2,
        message: 'Hop 3',
        request_id: 'req-hop3',
      })
      assert.ok(['E_CONFLICT', 'E_FORBIDDEN', 'E_WAITING_LOOP', 'E_BUDGET'].includes(hop3.code), `Unexpected code: ${hop3.code}`)
      assert.equal(env.device.calls.sessionSend.length, sendsBefore)
    },
  })

  registry.add({
    id: 't2-f17-04',
    tier: 2,
    feature: 17,
    name: 'Lateral ProjectBot A <-> ProjectBot B messaging via agent_send is hard-blocked (E_FORBIDDEN)',
    tags: ['phase2', 'm3', 'f17', 'boundary', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/pa' })
      const manA = await enableProjectBot(env.http, assert, prjA)
      const { project: prjB } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/pb' })
      const manB = await enableProjectBot(env.http, assert, prjB)

      const chief = await env.tokens.pairAgent('chief-f17-b4')
      const botA = await env.tokens.provisionProjectBot(chief.token, manA.botAgentId, prjA.id)

      // Precondition: Bot A can message its own exec agent
      await botA.mcp.expectToolOk('agent_send', { agent: 'agent-1', message: 'valid own exec', request_id: 'req-lat-ok' })
      const sendsBefore = env.device.calls.sessionSend.filter((s) => s.sessionId === manB.botSessionId).length

      await botA.mcp.expectToolError('agent_send', { agent: manB.botAgentId, message: 'lateral ping', request_id: 'req-lat-1' }, 'E_FORBIDDEN')
      await botA.mcp.expectToolError('agent_send', { session: manB.botSessionId, message: 'lateral ses', request_id: 'req-lat-2' }, 'E_FORBIDDEN')
      assert.equal(env.device.calls.sessionSend.filter((s) => s.sessionId === manB.botSessionId).length, sendsBefore)
    },
  })

  registry.add({
    id: 't2-f17-05',
    tier: 2,
    feature: 17,
    name: 'Chief -> ProjectBot -> Chief ping-pong loop is blocked & single-task auto-retry > 1 is blocked',
    tags: ['phase2', 'm3', 'f17', 'boundary', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/loop' })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f17-b5')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      await chief.mcp.expectToolOk('project_dispatch', { project: project.id, goal: 'Start loop', request_id: 'req-pp-0' })
      const pingPong = await bot.mcp.expectToolError('agent_send', {
        agent: 'chief',
        from_session: managed.botSessionId,
        message: 'ping-pong',
        request_id: 'req-pp-1',
      })
      assert.ok(['E_FORBIDDEN', 'E_WAITING_LOOP'].includes(pingPong.code), `Unexpected ping-pong code: ${pingPong.code}`)

      // Precondition: 1st retry succeeds after failed turn
      const first = await bot.mcp.expectToolOk('agent_send', { agent: 'agent-1', message: 'Run 0', request_id: 'req-r0' })
      const execSes = first.session_id ?? first.sessionId
      const inputId0 = first.input_id ?? env.device.calls.sessionSend.at(-1)?.inputId
      assert.ok(inputId0)
      await seedTurn(env, env.device, execSes, {
        query: 'Run 0',
        reply: 'Err 0',
        seqBase: 1,
        minTurns: 1,
        inputId: inputId0,
        outcome: { kind: 'failed', failure: 'unknown', reason: 'e0' },
      })
      await env.waitFor(async () => {
        const r = await env.db.query(`SELECT completed_at FROM agent_dispatch_receipts WHERE request_id='req-r0'`)
        return r.rows[0]?.completed_at !== null
      }, 'req-r0 receipt completed')

      const retry1 = await bot.mcp.expectToolOk('agent_send', { session: execSes, message: 'Retry 1', request_id: 'req-r1' })
      const inputId1 = retry1.input_id ?? env.device.calls.sessionSend.at(-1)?.inputId
      assert.ok(inputId1)
      await seedTurn(env, env.device, execSes, {
        query: 'Retry 1',
        reply: 'Err 1',
        seqBase: 5,
        minTurns: 2,
        inputId: inputId1,
        outcome: { kind: 'failed', failure: 'unknown', reason: 'e1' },
      })
      await env.waitFor(async () => {
        const r = await env.db.query(`SELECT completed_at FROM agent_dispatch_receipts WHERE request_id='req-r1'`)
        return r.rows[0]?.completed_at !== null
      }, 'req-r1 receipt completed')

      const retry2 = await bot.mcp.expectToolError('agent_send', { session: execSes, message: 'Retry 2', request_id: 'req-r2' })
      assert.ok(['E_BUDGET', 'E_CONFLICT', 'E_FORBIDDEN'].includes(retry2.code), `Expected 2nd auto-retry blocked, got ${retry2.code}`)
    },
  })

  // ── Feature 18 Boundaries: projectBotContract + Chief & Reporter prompts ────────────────────────────────
  registry.add({
    id: 't2-f18-01',
    tier: 2,
    feature: 18,
    name: 'projectBotContract omits banned tools and preserves interpolate=false against {{...}}/${...} injection',
    tags: ['phase2', 'm2', 'f18', 'boundary', 'security'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      const promptMod = await dsh.importAgentRuntimeModule('agents/runtime/platform-prompt.mjs')
      assert.equal(typeof promptMod.projectBotContract, 'function', 'Precondition: projectBotContract must be exported')

      const text = promptMod.projectBotContract(env.vaultDir, {
        name: 'Proj ${process.env.SECRET} {{hack}}',
        deviceName: 'Dev',
        rootPath: '/w',
        docPath: 'projects/p',
      })
      assert.ok(text.includes('${process.env.SECRET}') && text.includes('{{hack}}'))
      const bannedTools = ['bash', 'exec', 'browser', 'subagent', 'create_bot', 'message_bot']
      const lines = text.split('\n')
      for (const tool of bannedTools) {
        const re = new RegExp(`\\b${tool}\\b`, 'i')
        for (const ln of lines) {
          if (re.test(ln)) {
            assert.ok(
              /禁|不可|不能|严禁|无.*权限|ban|forbid|prohibit|disabled|cannot|never|\bno\b/i.test(ln),
              `projectBotContract must not offer banned tool "${tool}" as usable: ${ln}`,
            )
          }
        }
      }

      const h = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: 'projects/p', contractText: text })
      assert.equal(h.promptSections[0].interpolate, false)
      assert.ok(h.restrictions.length >= 1, 'Expected enforceProjectBotPolicy to apply tools.restrict')
      const allowList = h.restrictions[0]?.allow
      if (Array.isArray(allowList)) {
        for (const banned of bannedTools) {
          assert.ok(!allowList.includes(banned), `restrictions.allow must omit banned tool ${banned}`)
        }
      }
      for (const banned of bannedTools) {
        const res = await h.invokeTool(banned, banned === 'bash' ? { command: 'ls' } : {})
        assert.equal(res.kind, 'deny', `invokeTool(${banned}) must be denied`)
      }
      env.secrets.assertNoSecretLeaks(text, 'projectBotContract')
    },
  })

  registry.add({
    id: 't2-f18-02',
    tier: 2,
    feature: 18,
    name: 'projectBotContract bound vs unbound (docPath=null) modes do not cross-contradict write permissions',
    tags: ['phase2', 'm2', 'f18', 'boundary'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      const promptMod = await dsh.importAgentRuntimeModule('agents/runtime/platform-prompt.mjs')
      assert.equal(typeof promptMod.projectBotContract, 'function')

      const bound = promptMod.projectBotContract(env.vaultDir, { name: 'Bound', deviceName: 'Dev', rootPath: '/w', docPath: 'projects/p' })
      const unbound = promptMod.projectBotContract(env.vaultDir, { name: 'Unbound', deviceName: 'Dev', rootPath: '/w', docPath: null })
      assert.ok(bound.includes(promptMod.PLATFORM_PROMPT_MARKER) && unbound.includes(promptMod.PLATFORM_PROMPT_MARKER))

      assert.ok(bound.includes('projects/p'))
      assert.ok(!unbound.includes('projects/p'))
      assert.ok(unbound.includes('project_todo_add') && /禁止|禁用|readonly|disabled|cannot write/i.test(unbound))
    },
  })

  registry.add({
    id: 't2-f18-03',
    tier: 2,
    feature: 18,
    name: 'Repeated enforceProjectBotPolicy calls never duplicate anywhere-platform-contract (order=640) section',
    tags: ['phase2', 'm2', 'f18', 'boundary'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      const h = await dsh.createMockPolicyHarness({
        vaultDir: env.vaultDir,
        docPath: 'projects/p',
        contractText: 'Contract v1',
      })
      assert.equal(h.initialResult.alreadyApplied, false)
      assert.equal(h.promptSections.length, 1)
      assert.equal(h.promptSections[0].order, 640)

      const second = h.enforce()
      assert.equal(second.alreadyApplied, true)
      assert.equal(h.promptSections.length, 1)
    },
  })

  registry.add({
    id: 't2-f18-04',
    tier: 2,
    feature: 18,
    name: 'Ordinary device role contract does NOT inherit Chief project_dispatch or chief_board platform instructions',
    tags: ['phase2', 'm2', 'f18', 'boundary'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      const promptMod = await dsh.importAgentRuntimeModule('agents/runtime/platform-prompt.mjs')
      const chiefContract = promptMod.platformContract(env.vaultDir, 'chief')
      assert.ok(chiefContract.includes('project_dispatch') && chiefContract.includes('chief_board'), 'Precondition: chiefContract includes project_dispatch & chief_board')

      const deviceContract = promptMod.platformContract(env.vaultDir, 'device')
      const agentRole = promptMod.roleInstructions('agent', env.vaultDir)
      assert.ok(!deviceContract.includes('project_dispatch') && !deviceContract.includes('chief_board'))
      assert.ok(!agentRole.includes('project_dispatch') && !agentRole.includes('chief_board'))
    },
  })

  registry.add({
    id: 't2-f18-05',
    tier: 2,
    feature: 18,
    name: 'buildReportWorkerPrompt preserves strict read-only on morning_brief while exposing folding on daily_digest',
    tags: ['phase2', 'm3', 'f18', 'boundary'],
    async run({ makeEnv, dsh, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const promptMod = await dsh.importAgentRuntimeModule('agents/runtime/platform-prompt.mjs')
      const repContract = promptMod.platformContract(env.vaultDir, 'reporter')
      assert.ok(/托管折叠|纯目录项目|折叠/i.test(repContract), 'Precondition: reporter contract must include folding rules')

      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m', name: 'RepMan' })
      await enableProjectBot(env.http, assert, prjM)
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p', name: 'RepPlain' })

      const now = Date.now()
      const todayUtc = new Date(now).toISOString().slice(0, 10)
      await env.device.upsertSession('ses_rm', { cwd: '/work/m' })
      await seedTurn(env, env.device, 'ses_rm', { query: 'Morning check', reply: 'Done', receivedAt: now })
      await env.device.upsertSession('ses_rp', { cwd: '/work/p' })
      await seedTurn(env, env.device, 'ses_rp', { query: 'Plain check', reply: 'Done', receivedAt: now + 10 })

      const promptsMod = await import(join(rootDir, 'server/core/dist/reports/prompts.js'))
      const morning = await promptsMod.buildReportWorkerPrompt({
        db: env.db,
        runId: 'rpt_am',
        reportKind: 'morning_brief',
        date: todayUtc,
        timezone: 'UTC',
        periodKey: todayUtc,
        targetDocPath: `journal/${todayUtc.slice(0, 4)}/${todayUtc.slice(5, 7)}/${todayUtc}`,
      })
      assert.ok(morning.includes('docs_updated') && /只读|read-only|不得写入|不得修改/i.test(morning))
      assert.ok(!morning.includes('[托管折叠]'))

      const daily = await promptsMod.buildReportWorkerPrompt({
        db: env.db,
        runId: 'rpt_dd',
        reportKind: 'daily_digest',
        date: todayUtc,
        timezone: 'UTC',
        periodKey: todayUtc,
        targetDocPath: `journal/${todayUtc.slice(0, 4)}/${todayUtc.slice(5, 7)}/${todayUtc}`,
      })
      assert.ok(daily.includes('[托管折叠]') && /\[纯目录项目 · 不折叠(?:\s*·\s*[^\]]+)?\]/.test(daily))
      assert.ok(/session_outline|session_read|session_grep/.test(daily))
    },
  })

  // ── Feature 19 Boundaries: Desktop Chat left sidebar ──────────────────────────────────────────────────
  registry.add({
    id: 't2-f19-01',
    tier: 2,
    feature: 19,
    name: 'Plain directory project expands directly to child sessions with NO dashed upsell banner and NO Bot row',
    tags: ['phase3', 'm4', 'f19', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/plain', name: 'PlainRepo' })
      await env.device.upsertSession('ses_p1', { cwd: '/work/plain', title: 'Plain Child 1' })
      await env.device.upsertSession('ses_p2', { cwd: '/work/plain', title: 'Plain Child 2' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      const nav = pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list')
      const group = nav.locator('.chat-proj-item', { hasText: 'PlainRepo' }).first()
      await group.waitFor({ timeout: 10_000 })
      const rowBtn = group.getByRole('button', { name: /PlainRepo/i }).first()
      if ((await rowBtn.getAttribute('aria-expanded')) !== 'true') await rowBtn.click()

      const groupText = await group.innerText()
      assert.ok(groupText.includes('Plain Child 1') && groupText.includes('Plain Child 2'), `Precondition failed:\n${groupText}`)
      assert.ok(!groupText.includes('启用管家') && !groupText.includes('项目管家'), `Plain project must NOT show upsell or Bot row:\n${groupText}`)

      const hasDashed = await group.evaluate((el) =>
        [...el.querySelectorAll('*')].some((node) => getComputedStyle(node).borderStyle === 'dashed'),
      )
      assert.equal(hasDashed, false, 'Plain project must NOT render dashed upsell box')
    },
  })

  registry.add({
    id: 't2-f19-02',
    tier: 2,
    feature: 19,
    name: 'Managed Project Bot never duplicates into top Agent section or 全部会话 flat list',
    tags: ['phase3', 'm4', 'f19', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      const { project: p1 } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p1', name: 'Proj1' })
      await enableProjectBot(env.http, assert, p1, { docMode: 'none', botName: 'Proj1 管家' })
      const { project: p2 } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p2', name: 'Proj2' })
      await enableProjectBot(env.http, assert, p2, { docMode: 'none', botName: 'Proj2 管家' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      const nav = pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list')
      await nav.locator('.chat-agent-section').waitFor({ timeout: 10_000 })
      const agentText = await nav.locator('.chat-agent-section').innerText()
      assert.ok(agentText.includes('Anywhere'), 'Precondition: Anywhere visible in Agent section')
      assert.ok((await nav.innerText()).includes('Proj1') && (await nav.innerText()).includes('Proj2'))

      assert.ok(!agentText.includes('Proj1 管家') && !agentText.includes('Proj2 管家'), `Project Bots duplicated into Agent section:\n${agentText}`)

      await nav.getByRole('button', { name: /视图|筛选|过滤|会话列表设置|Filter|View|list options/i }).first().click()
      await pageWrap.page.getByRole('menuitemradio', { name: /^全部（按时间）$|^All \(by time\)$/i }).click()
      const flatText = await nav.locator('.chat-all-section').innerText()
      assert.ok(!flatText.includes('Proj1 管家') && !flatText.includes('Proj2 管家'), `Project Bots leaked into 全部会话 flat list:\n${flatText}`)
    },
  })

  registry.add({
    id: 't2-f19-03',
    tier: 2,
    feature: 19,
    name: 'Project row hover + quick-new on offline bound device blocks E_DEVICE_OFFLINE without switching to dev2',
    tags: ['phase3', 'm4', 'f19', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'MacBook' },
          { name: 'OnlineBox', agents: makeCliOnlyAgents('agent-online', 'Claude Online') },
        ],
        browser: true,
      })
      const [dev1, dev2] = env.devices
      const { project } = await createProject(env.http, assert, { deviceId: dev1.deviceId, rootPath: '/work/locked', name: 'LockedProj' })
      await dev1.disconnect()

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      const nav = pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list')
      const group = nav.locator('.chat-proj-item', { hasText: 'LockedProj' }).first()
      await group.waitFor({ timeout: 10_000 })
      await group.hover()

      const addBtn = group.getByRole('button', { name: /新建|新会话|New/i }).first()
      await addBtn.waitFor({ timeout: 10_000 })
      if (await addBtn.isDisabled()) {
        const gText = await group.innerText()
        const btnHint = [
          await addBtn.getAttribute('title'),
          await addBtn.getAttribute('aria-label'),
        ].filter(Boolean).join(' ')
        assert.ok(
          /(?:离线|不在线|offline|E_DEVICE_OFFLINE)/i.test(`${gText} ${btnHint}`),
          `Disabled + button on offline project must expose offline indicator (group="${gText}", hint="${btnHint}")`,
        )
      } else {
        await addBtn.click()
        const picker = pageWrap.page.locator('[role="menu"], [role="dialog"]').last()
        if (await picker.isVisible().catch(() => false)) {
          const boundAgentOpt = picker.getByRole('button', { name: /Claude Code|agent-1/i }).first()
          if ((await boundAgentOpt.count()) > 0 && !(await boundAgentOpt.isDisabled())) {
            await boundAgentOpt.click()
          }
        }
        await pageWrap.page.waitForFunction(
          () => /(?:离线|不在线|offline|E_DEVICE_OFFLINE)/i.test(document.body.innerText),
          null,
          { timeout: 5_000 },
        ).catch(() => {})
        const bodyText = await pageWrap.page.locator('body').innerText()
        assert.ok(
          /(?:离线|不在线|offline|E_DEVICE_OFFLINE)/i.test(bodyText),
          `Clicking + on offline project must surface offline error, got:\n${bodyText.slice(0, 500)}`,
        )
      }
      assert.equal(dev2.calls.sessionOpen.length, 0)
    },
  })

  registry.add({
    id: 't2-f19-04',
    tier: 2,
    feature: 19,
    name: 'Archiving project via ⋯ menu requires confirmation dialog & removes from active 项目 list',
    tags: ['phase3', 'm4', 'f19', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/arch', name: 'ToArchive' })
      await env.device.upsertSession('ses_arch_child', { cwd: '/work/arch', title: 'Child Kept' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      const nav = pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list')
      const group = nav.locator('.chat-proj-item', { hasText: 'ToArchive' }).first()
      await group.waitFor({ timeout: 10_000 })
      await group.hover()
      await group.getByRole('button', { name: /更多|菜单|More/i }).first().click()
      await pageWrap.page.locator('[role="menu"], [role="dialog"]').getByRole('menuitem', { name: /归档项目|Archive project/i }).first().click()

      const confirmDialog = pageWrap.page.locator('[role="dialog"]').last()
      await confirmDialog.waitFor({ timeout: 10_000 })
      const beforeConfirm = (await env.http.get('/api/v1/projects', { query: { status: 'active' } })).body.projects
      assert.equal(beforeConfirm.length, 1, 'Project must NOT archive before user confirms')

      await confirmDialog.getByRole('button', { name: /确认|归档|Archive|Confirm/i }).last().click()
      await confirmDialog.waitFor({ state: 'detached', timeout: 10_000 })
      await env.waitFor(async () => {
        const list = (await env.http.get('/api/v1/projects', { query: { status: 'active' } })).body.projects
        return list.length === 0
      }, 'ToArchive archived')
      await env.waitFor(
        async () => !(await nav.innerText()).includes('ToArchive'),
        'ToArchive removed from active sidebar nav',
      )
      assert.ok(!(await nav.innerText()).includes('ToArchive'))
    },
  })

  registry.add({
    id: 't2-f19-05',
    tier: 2,
    feature: 19,
    name: 'Empty projects state (0 projects) stays within DESIGN.md noise budget & exposes 2 header buttons',
    tags: ['phase3', 'm4', 'f19', 'boundary', 'design'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'en', theme: 'light', hash: '#/chat' })
      const nav = pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list')
      await nav.waitFor({ timeout: 10_000 })
      const projSection = nav.locator('[data-testid="chat-project-section"], section:has-text("Projects")').last()
      await projSection.waitFor({ timeout: 10_000 })
      const headerBtns = projSection.locator('> header button, > .chat-section-head button, > .chat-list-head button, > .chat-list-heading button')
      assert.equal(await headerBtns.count(), 2)
      await uiAudit.auditDesignChecklist(pageWrap, { checkNoise: true })
      await assertNoRawI18nKeys(pageWrap.page, assert, 'body')
    },
  })

  // ── Feature 20 Boundaries: Desktop main panes & Inspector ─────────────────────────────────────────────
  registry.add({
    id: 't2-f20-01',
    tier: 2,
    feature: 20,
    name: 'Unbound-doc (doc_path IS NULL) Project Bot view shows todo-only governance notice instead of writable doc chip',
    tags: ['phase3', 'm4', 'f20', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/unb', name: 'UnboundProj' })
      const managed = await enableProjectBot(env.http, assert, project, { docMode: 'none', botName: 'UnboundProj 管家' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: `#/chat/${managed.botSessionId}` })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const ctxBar = active.locator('[data-testid="project-bot-context-bar"], .project-bot-bar, .chat-ctx-bar, .chat-conv-head').first()
      await ctxBar.waitFor({ timeout: 10_000 })
      const barText = await ctxBar.innerText()
      assert.ok(barText.includes('UnboundProj'), 'Positive guard: context bar rendered')
      assert.ok(!/projects\/.*\.md/.test(barText), `Unbound project must not display a linked projects/*.md chip:\n${barText}`)

      const inspToggle = pageWrap.page.getByRole('button', { name: /检查器|Inspector/i }).first()
      await inspToggle.waitFor({ timeout: 10_000 })
      if ((await inspToggle.getAttribute('aria-expanded')) !== 'true') await inspToggle.click()
      const inspector = active.locator('aside[data-testid="project-inspector"], aside[data-testid="inspector"]').first()
      await inspector.waitFor({ timeout: 10_000 })
      await pageWrap.page.locator('.topstrip .strip-panel-tabs [role="tab"]').nth(1).click()
      const govText = await inspector.innerText()
      assert.ok(/未关联|project_todo_add|只追加|inbox\/tasks/i.test(govText), `Expected unbound governance notice:\n${govText}`)
    },
  })

  registry.add({
    id: 't2-f20-02',
    tier: 2,
    feature: 20,
    name: 'Project child session WorkspaceControl locks/constrains directory selection to bound project (MacBook, /work/alpha)',
    tags: ['phase3', 'm4', 'f20', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'MacBook', recentProjects: ['/work/alpha', '/work/alpha/sub', '/work/unrelated'] },
          { name: 'GPU-Box', agents: makeCliOnlyAgents('agent-gpu', 'Codex-GPU'), recentProjects: ['/gpu/secret-repo'] },
        ],
        browser: true,
      })
      const [dev1] = env.devices
      const rootPath = '/work/alpha'
      const { project } = await createProject(env.http, assert, { deviceId: dev1.deviceId, rootPath, name: 'Alpha' })
      const managed = await enableProjectBot(env.http, assert, project, { docMode: 'none' })
      await dev1.upsertSession('ses_c1', { cwd: rootPath, agentId: 'agent-1', title: 'Alpha Child' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat/ses_c1' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      await active.locator('.chat-conv').waitFor({ timeout: 10_000 })

      // Positive M4 precondition guard: child-session breadcrumb & 返回项目管家 button must render
      const headerText = (await active.locator('.chat-conv-head, .win-bar, .chat-conv').allInnerTexts()).join('\n')
      assert.ok(
        headerText.includes('Alpha') && headerText.includes('Alpha Child'),
        `Precondition failed: M4 child-session project breadcrumb missing from main view:\n${headerText}`,
      )
      const backBtn = active.getByRole('button', { name: /返回项目管家/i })
      assert.ok((await backBtn.count()) > 0, `Precondition failed: M4 返回项目管家 button missing (bot=${managed.botSessionId})`)

      const trigger = active.locator('.aa-workspace-bar button.aa-project-trigger')
      await trigger.waitFor({ timeout: 10_000 })
      assert.ok((await trigger.innerText()).includes('alpha'), 'Positive guard: WorkspaceControl trigger shows alpha')

      const isLockedDisabled = await trigger.isDisabled()
      if (!isLockedDisabled) {
        await trigger.click()
        const picker = active.locator('#aa-project-picker')
        const opened = await picker.waitFor({ timeout: 2_000 }).then(() => true, () => false)
        if (opened) {
          const pickerText = await picker.innerText()
          assert.ok(pickerText.includes('alpha'), 'Positive guard: picker shows alpha')
          assert.ok(!pickerText.includes('secret-repo') && !pickerText.includes('GPU-Box'), `GPU-Box dirs leaked:\n${pickerText}`)
          const unrelatedEnabled = await picker
            .locator('button:not([disabled]), [role="option"]:not([aria-disabled="true"]), [role="menuitem"]:not([aria-disabled="true"])', { hasText: 'unrelated' })
            .count()
          assert.equal(unrelatedEnabled, 0, `Unrelated non-project directory /work/unrelated must not be selectable in child session:\n${pickerText}`)
        }
      }
    },
  })

  registry.add({
    id: 't2-f20-03',
    tier: 2,
    feature: 20,
    name: 'Project Bot Composer suppresses CLI-only WorkspaceControl and PermissionControl',
    tags: ['phase3', 'm4', 'f20', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/alpha', name: 'Alpha' })
      const managed = await enableProjectBot(env.http, assert, project, { docMode: 'none', botName: 'Alpha 管家' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: `#/chat/${managed.botSessionId}` })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      await active.locator('textarea').first().waitFor({ timeout: 10_000 })
      const ctxBar = active.locator('[data-testid="project-bot-context-bar"], .project-bot-bar, .chat-ctx-bar, .chat-conv-head').first()
      await ctxBar.waitFor({ timeout: 10_000 })
      const barText = await ctxBar.innerText()
      assert.ok(
        barText.includes('Alpha 管家') && /仅本项目|单机调度|Project-scoped|新建会话/i.test(barText),
        `Precondition failed: M4 Project Bot context bar not rendered:\n${barText}`,
      )
      const inspToggle = pageWrap.page.getByRole('button', { name: /检查器|Inspector/i }).first()
      await inspToggle.waitFor({ timeout: 10_000 })
      if ((await inspToggle.getAttribute('aria-expanded')) !== 'true') await inspToggle.click()
      const inspector = active.locator('aside[data-testid="project-inspector"], aside[data-testid="inspector"]').first()
      await inspector.waitFor({ timeout: 10_000 })
      const insTabsText = await pageWrap.page.locator('.topstrip .strip-panel-tabs').innerText()
      assert.ok(
        insTabsText.includes('项目会话') && insTabsText.includes('治理与边界'),
        `Precondition failed: M4 2-tab Project Inspector not rendered:\n${insTabsText}`,
      )
      assert.equal(await active.locator('.aa-workspace-bar').count(), 0, 'Project Bot must not show WorkspaceControl')
      assert.equal(await active.locator('.aa-permission-trigger').count(), 0, 'Project Bot must not show PermissionControl')
    },
  })

  registry.add({
    id: 't2-f20-04',
    tier: 2,
    feature: 20,
    name: 'Vault doc write receipt undo button reverts changeset and updates UI cleanly',
    tags: ['phase3', 'm4', 'f20', 'boundary', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      const mkUndoDoc = (content) => [
        '---',
        'type: project',
        'created: 2026-11-29',
        'status: active',
        'summary: Undo Test',
        '---',
        '# Undo Test',
        '',
        '## 目标',
        content,
        '',
        '## 下一步',
        '1. Verify undo',
        '',
        '## 待办',
        '- [ ] existing',
        '',
        '## 近期日志',
        `- ${content}`,
        '',
      ].join('\n')
      await env.commitDoc('projects/undo-test', mkUndoDoc('v1 content'))
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/undo',
        docPath: 'projects/undo-test',
        name: 'UndoProj',
      })
      const managed = await enableProjectBot(env.http, assert, project, { docMode: 'existing', docPath: 'projects/undo-test' })
      const c2 = await env.commitDoc('projects/undo-test', mkUndoDoc('v2 bot edit'))

      await env.device.appendEvents(managed.botSessionId, [
        env.ev(managed.botSessionId, 'doc_written', 1, {
          path: 'projects/undo-test',
          revision: 2,
          changesetId: c2.changeset_id ?? c2.changesetId,
          change: 'update',
          receivedAt: Date.now(),
        }),
      ])

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: `#/chat/${managed.botSessionId}` })
      const conv = pageWrap.page.locator('.page-slot[data-active="on"] .chat-conv')
      const undoBtn = conv.locator('button.chat-undo', { hasText: /撤销|Undo/i }).first()
      await undoBtn.waitFor({ timeout: 10_000 })
      await undoBtn.click()

      await env.waitFor(async () => {
        const d = await env.http.get('/api/v1/docs/projects/undo-test')
        return d.body?.doc?.body?.includes('v1 content') && !d.body?.doc?.body?.includes('v2 bot edit')
      }, 'Vault doc reverted to v1')
      uiAudit.assertNoPageErrors(pageWrap, 't2-f20-04')
    },
  })

  registry.add({
    id: 't2-f20-05',
    tier: 2,
    feature: 20,
    name: 'Tablet width (900x800) degrades Project Bot view & Inspector cleanly with zero horizontal overflow',
    tags: ['phase3', 'm4', 'f20', 'boundary', 'design'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/tab', name: 'TabletProj' })
      const managed = await enableProjectBot(env.http, assert, project, { docMode: 'none' })
      await env.device.upsertSession('ses_tab', { cwd: '/work/tab', title: 'Tab Child' })

      const pageWrap = await env.openAppPage({ viewport: { width: 900, height: 800 }, lang: 'zh', theme: 'dark', hash: `#/chat/${managed.botSessionId}` })
      const bar = pageWrap.page.locator('.page-slot[data-active="on"] [data-testid="project-bot-context-bar"], .page-slot[data-active="on"] .project-bot-bar, .page-slot[data-active="on"] .chat-ctx-bar, .page-slot[data-active="on"] .chat-conv-head').first()
      await bar.waitFor({ timeout: 10_000 })
      assert.ok((await bar.innerText()).includes('TabletProj'))
      await uiAudit.auditHorizontalOverflow(pageWrap.page)
      await uiAudit.auditThemeAndI18n(pageWrap.page, { theme: 'dark', lang: 'zh' })
    },
  })

  // ── Feature 21 Boundaries: Create & Edit Project Modal ────────────────────────────────────────────────
  registry.add({
    id: 't2-f21-01',
    tier: 2,
    feature: 21,
    name: 'Duplicate (device_id, root_path) submission renders inline 409 error without closing modal',
    tags: ['phase3', 'm4', 'f21', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [{ name: 'MacBook', recentProjects: ['/work/dup-app'] }],
        browser: true,
      })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/dup-app', name: 'DupApp' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      await pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list').getByRole('button', { name: /创建新项目|新建项目|New Project/i }).click()

      const dialog = pageWrap.page.locator('[role="dialog"]')
      await dialog.waitFor({ timeout: 10_000 })
      await dialog.getByRole('button', { name: /\/work\/dup-app/i }).click()
      await dialog.getByRole('button', { name: /创建项目|Create project/i }).click()

      const alertEl = dialog.locator('[role="alert"]')
      await alertEl.waitFor({ timeout: 10_000 })
      assert.equal(await dialog.isVisible(), true, 'Modal must stay open on 409 conflict')
      const list = (await env.http.get('/api/v1/projects')).body.projects.filter((p) => p.rootPath === '/work/dup-app')
      assert.equal(list.length, 1)
    },
  })

  registry.add({
    id: 't2-f21-02',
    tier: 2,
    feature: 21,
    name: '关联已有文档 (existing) pill is disabled when Vault has no matching project doc',
    tags: ['phase3', 'm4', 'f21', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [{ name: 'MacBook', recentProjects: ['/work/no-doc-yet'] }],
        browser: true,
      })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      await pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list').getByRole('button', { name: /创建新项目|新建项目|New Project/i }).click()

      const dialog = pageWrap.page.locator('[role="dialog"]')
      await dialog.waitFor({ timeout: 10_000 })
      await dialog.getByRole('button', { name: /\/work\/no-doc-yet/i }).click()
      const botSwitch = dialog.getByRole('switch').first()
      if ((await botSwitch.getAttribute('aria-checked')) !== 'true') await botSwitch.click()

      const existingBtn = dialog.getByRole('radio', { name: /关联已有文档/i })
      const createBtn = dialog.getByRole('radio', { name: /按模板新建文档/i })
      const noneBtn = dialog.getByRole('radio', { name: /暂不关联文档/i })
      await existingBtn.waitFor({ timeout: 5_000 })
      await createBtn.waitFor({ timeout: 5_000 })
      await noneBtn.waitFor({ timeout: 5_000 })

      assert.ok((await existingBtn.isDisabled()) || (await existingBtn.getAttribute('aria-disabled')) === 'true')
    },
  })

  registry.add({
    id: 't2-f21-03',
    tier: 2,
    feature: 21,
    name: 'Step 2 default execution agent selector filters out agents from other devices & global Bots',
    tags: ['phase3', 'm4', 'f21', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'MacBook', agents: [...makeDevAgents('agent-1', 'Claude Code'), { id: 'ag_rep', kind: 'server-bot', name: '周报助手', state: 'ready', engine: { runtime: 'dsh' }, capabilities: { fork: 'none', ask: [], steer: false, queue: { supported: false, durable: false }, withdraw: false, discover: false, mcpServers: true } }] },
          { name: 'GPU-Box', agents: makeCliOnlyAgents('agent-gpu', 'Codex-GPU') },
        ],
        browser: true,
      })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      await pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list').getByRole('button', { name: /创建新项目|新建项目|New Project/i }).click()
      const dialog = pageWrap.page.locator('[role="dialog"]')
      await dialog.waitFor({ timeout: 10_000 })
      await dialog.getByRole('tab', { name: /MacBook/i }).click()
      const botSwitch = dialog.getByRole('switch').first()
      if ((await botSwitch.getAttribute('aria-checked')) !== 'true') await botSwitch.click()

      const agentPicker = dialog.getByLabel(/默认执行 Agent|Default execution agent/i)
      await agentPicker.waitFor({ timeout: 5_000 })
      const optText = await agentPicker.innerText()
      assert.ok(optText.includes('Claude Code'), `Expected MacBook Claude Code in:\n${optText}`)
      assert.ok(!optText.includes('Codex-GPU') && !optText.includes('周报助手'), `Cross-device or global bot leaked:\n${optText}`)
    },
  })

  registry.add({
    id: 't2-f21-04',
    tier: 2,
    feature: 21,
    name: 'Disabling Bot via Edit Modal preserves sessions & doc_path while removing Project Bot row',
    tags: ['phase3', 'm4', 'f21', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      await seedProjectDoc(env, 'projects/downgrade-proj', 'DowngradeProj')
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/downgrade-proj',
        docPath: 'projects/downgrade-proj',
        name: 'DowngradeProj',
      })
      await enableProjectBot(env.http, assert, project, { docMode: 'existing', docPath: 'projects/downgrade-proj', botName: 'Downgrade 管家' })
      await env.device.upsertSession('ses_keep', { cwd: '/work/downgrade-proj', title: 'Kept Child' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      const nav = pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list')
      const group = nav.locator('.chat-proj-item', { hasText: 'DowngradeProj' }).first()
      await group.waitFor({ timeout: 10_000 })
      const preText = await group.innerText()
      assert.ok(preText.includes('项目管家'), `Positive guard: expected 项目管家 keeper row before disable:\n${preText}`)
      await group.hover()
      await group.getByRole('button', { name: /更多|菜单|More/i }).first().click()
      await pageWrap.page.locator('[role="menu"], [role="dialog"]').getByRole('menuitem', { name: /项目与管家设置|设置/i }).first().click()

      const dialog = pageWrap.page.locator('[role="dialog"]')
      await dialog.waitFor({ timeout: 10_000 })
      const botSwitch = dialog.getByRole('switch').first()
      assert.equal(await botSwitch.getAttribute('aria-checked'), 'true', 'Positive guard: Bot toggle starts ON')
      await botSwitch.click()
      await dialog.getByRole('button', { name: /保存|Save/i }).click()
      await dialog.waitFor({ state: 'detached', timeout: 10_000 })

      const immediateText = await group.innerText()
      assert.ok(!immediateText.includes('项目管家'), `项目管家 keeper row must be removed immediately when dialog detaches:\n${immediateText}`)
      assert.ok(!immediateText.includes('Downgrade 管家'), `Downgrade 管家 must not appear in sidebar:\n${immediateText}`)

      const updated = (await env.http.get(`/api/v1/projects/${project.id}`)).body
      assert.equal(updated.project.botAgentId, null)
      assert.equal(updated.project.docPath, 'projects/downgrade-proj')
      assert.ok(updated.sessions.some((s) => s.id === 'ses_keep'))

      const rowBtn = group.getByRole('button', { name: /DowngradeProj/i }).first()
      if ((await rowBtn.getAttribute('aria-expanded')) !== 'true') await rowBtn.click()
      const postText = await group.innerText()
      assert.ok(!postText.includes('项目管家'), `项目管家 keeper row must stay absent when expanded:\n${postText}`)
      assert.ok(!postText.includes('Downgrade 管家'), `Downgrade 管家 must stay absent when expanded:\n${postText}`)
      assert.ok(postText.includes('Kept Child'), `Child session Kept Child must remain visible in sidebar:\n${postText}`)
    },
  })

  registry.add({
    id: 't2-f21-05',
    tier: 2,
    feature: 21,
    name: 'Create Project Modal passes keyboard Escape/a11y and zero raw i18n keys in en dark mode',
    tags: ['phase3', 'm4', 'f21', 'boundary', 'a11y', 'i18n'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook', recentProjects: ['/work/a11y-repo'] }], browser: true })
      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'en', theme: 'dark', hash: '#/chat' })
      await pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list').getByRole('button', { name: /New Project/i }).click()

      const dialog = pageWrap.page.locator('[role="dialog"]')
      await dialog.waitFor({ timeout: 10_000 })
      assert.ok((await dialog.innerText()).length > 20)
      await uiAudit.auditAccessibleNames(pageWrap.page)
      await assertNoRawI18nKeys(pageWrap.page, assert, '[role="dialog"]')

      await pageWrap.page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'detached', timeout: 5_000 })
    },
  })

  // ── Feature 22 Boundaries: Ecosystem UI ───────────────────────────────────────────────────────────────
  registry.add({
    id: 't2-f22-01',
    tier: 2,
    feature: 22,
    name: 'Non-project Docs (knowledge/* or unlinked projects/*) do NOT render a bogus project binding bar',
    tags: ['phase3', 'm5', 'f22', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      await seedProjectDoc(env, 'projects/alpha', 'Alpha')
      const { project: alpha } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/alpha', docPath: 'projects/alpha', name: 'Alpha' })
      await enableProjectBot(env.http, assert, alpha, { docMode: 'existing', docPath: 'projects/alpha' })

      await env.commitDoc(
        'knowledge/architecture',
        [
          '---',
          'type: note',
          'created: 2026-11-29',
          '---',
          '# Architecture',
          '',
          'System notes.',
          '',
        ].join('\n'),
      )
      await seedProjectDoc(env, 'projects/draft-idea', 'Draft Idea')

      // Positive M5 precondition guard: linked project doc MUST render the binding bar
      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/docs/projects/alpha' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      await active.getByRole('button', { name: /打开项目管家|打开管家|Open Keeper|Open Project Bot/i }).waitFor({ timeout: 10_000 })

      await pageWrap.page.evaluate(() => { window.location.hash = '#/docs/knowledge/architecture' })
      await active.locator('.docs-article', { hasText: 'System notes' }).waitFor({ timeout: 10_000 })
      assert.equal(await active.getByRole('button', { name: /打开项目管家|打开管家|Open Keeper|Open Project Bot|新建项目会话|New session/i }).count(), 0)

      await pageWrap.page.evaluate(() => { window.location.hash = '#/docs/projects/draft-idea' })
      await active.locator('.docs-article', { hasText: 'Draft Idea' }).waitFor({ timeout: 10_000 })
      assert.ok(!(await active.innerText()).includes('/work/alpha'))
      assert.equal(await active.getByRole('button', { name: /打开项目管家|打开管家|Open Keeper|Open Project Bot|新建项目会话|New session/i }).count(), 0)
    },
  })

  registry.add({
    id: 't2-f22-02',
    tier: 2,
    feature: 22,
    name: 'Archived project does NOT appear in Today 项目推进 widget or ⌘K active project results',
    tags: ['phase3', 'm5', 'f22', 'boundary', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/active-one', name: 'ActiveOne' })
      const { project: arch } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/arch-one', name: 'ArchivedOne' })
      await env.http.del(`/api/v1/projects/${arch.id}`)

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/today' })
      const widget = pageWrap.page.locator('.page-slot[data-active="on"] section.wb-widget[data-widget="projects"]')
      await widget.waitFor({ timeout: 10_000 })
      const wText = await widget.innerText()
      assert.ok(wText.includes('ActiveOne'), `Positive guard: ActiveOne missing:\n${wText}`)
      assert.ok(!wText.includes('ArchivedOne'), `Archived project leaked into Today widget:\n${wText}`)

      await pageWrap.page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
      const dialog = pageWrap.page.locator('[role="dialog"]')
      if (!(await dialog.isVisible().catch(() => false))) await pageWrap.page.locator('button.strip-search').click()
      await dialog.waitFor({ timeout: 10_000 })
      await dialog.locator('input[role="combobox"]').fill('ActiveOne')
      await dialog.locator('[role="listbox"] [role="option"]', { hasText: 'ActiveOne' }).first().waitFor({ timeout: 10_000 })

      await dialog.locator('input[role="combobox"]').fill('ArchivedOne')
      assert.equal(await dialog.locator('[role="listbox"] [role="option"]', { hasText: 'ArchivedOne' }).count(), 0)
    },
  })

  registry.add({
    id: 't2-f22-03',
    tier: 2,
    feature: 22,
    name: 'Today 项目推进 widget stays live via SSE when project_status_update changes status_summary without reload',
    tags: ['phase3', 'm5', 'f22', 'boundary', 'sse', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/live', name: 'LiveProj' })
      const managed = await enableProjectBot(env.http, assert, project, { docMode: 'none' })
      await env.http.patch(`/api/v1/projects/${project.id}`, { statusSummary: 'Initial summary' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/today' })
      const widget = pageWrap.page.locator('.page-slot[data-active="on"] [data-widget="projects"]')
      await widget.waitFor({ timeout: 10_000 })
      assert.equal(
        await widget.locator('.wb-proj-row-main', { hasText: 'LiveProj' }).first().getAttribute('title'),
        'Initial summary',
        'Positive guard: Initial summary reflected in project row tooltip',
      )

      const chief = await env.tokens.pairAgent('chief-f22-b3')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)
      await bot.mcp.expectToolOk('project_status_update', { status_summary: 'SSE Updated Milestone' })

      await pageWrap.page.waitForFunction(
        () => document.querySelector('.page-slot[data-active="on"] [data-widget="projects"] .wb-proj-row-main')?.getAttribute('title') === 'SSE Updated Milestone',
        null,
        { timeout: 10_000 },
      )
    },
  })

  registry.add({
    id: 't2-f22-04',
    tier: 2,
    feature: 22,
    name: 'English (+30% label expansion) causes zero horizontal overflow or raw i18n keys across Today/Docs/Inbox/Console',
    tags: ['phase3', 'm5', 'f22', 'boundary', 'i18n', 'design'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      await seedProjectDoc(env, 'projects/i18n-check', 'Internationalization Verification Workspace')
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/i18n-check',
        docPath: 'projects/i18n-check',
        name: 'Internationalization Verification Workspace',
      })
      const managed = await enableProjectBot(env.http, assert, project, { docMode: 'existing', docPath: 'projects/i18n-check' })
      await seedApprovalSession(env, env.device, 'ses_i18n_w', { cwd: '/work/i18n-check', title: 'I18n Gate' })
      await seedPendingProposal(env, {
        id: 'prop_i18n_22',
        candidateId: 'cand_i18n_22',
        title: 'Verify English labels',
        goal: 'Check overflow',
        doneWhen: ['Clean'],
        target: { mode: 'project_bot', projectId: project.id, botAgentId: managed.botAgentId, deviceId: env.device.deviceId, cwd: '/work/i18n-check', agentId: 'agent-1' },
        message: 'Check English labels',
      })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'en', theme: 'light', hash: '#/today' })
      const assertRouteHasM5ProjectUi = async (hash) => {
        const active = pageWrap.page.locator('.page-slot[data-active="on"]')
        if (hash === '#/today') {
          const widget = active.locator('[data-widget="projects"]')
          await widget.waitFor({ timeout: 10_000 })
          const wText = await widget.innerText()
          assert.ok(
            wText.includes('Internationalization Verification Workspace') && /Ask Keeper|Ask Bot|Open Bot|Project Bot|找管家/i.test(wText),
            `Today Projects widget missing M5 project runtime info:\n${wText}`,
          )
        } else if (hash.startsWith('#/docs/')) {
          await active.getByRole('button', { name: /打开项目管家|打开管家|Open Keeper|Open Project Bot/i }).waitFor({ timeout: 10_000 })
          const dText = await active.innerText()
          assert.ok(dText.includes('Internationalization Verification Workspace'), `Docs binding bar missing project:\n${dText}`)
        } else if (hash === '#/inbox') {
          await active.locator('[id="live-inbox-prop:prop_i18n_22"]').waitFor({ timeout: 10_000 })
          const iText = await active.innerText()
          assert.ok(
            iText.includes('Internationalization Verification Workspace') && iText.includes('I18n Gate'),
            `Inbox missing project proposal or penetrated approval:\n${iText}`,
          )
        } else if (hash === '#/console') {
          const botRow = active.locator('ul.console-list li, .console-row', { hasText: 'Internationalization Verification Workspace' }).first()
          await botRow.waitFor({ timeout: 10_000 })
          const rText = await botRow.innerText()
          assert.ok(/Project (Keeper|Bot)|项目管家/i.test(rText), `Console missing Project Bot label:\n${rText}`)
        }
      }
      for (const h of ['#/today', '#/docs/projects/i18n-check', '#/inbox', '#/console']) {
        await pageWrap.page.evaluate((hash) => { window.location.hash = hash }, h)
        await assertRouteHasM5ProjectUi(h)
        await uiAudit.auditDesignChecklist(pageWrap, { theme: 'light', lang: 'en' })
        await assertNoRawI18nKeys(pageWrap.page, assert, 'body')
      }
    },
  })

  registry.add({
    id: 't2-f22-05',
    tier: 2,
    feature: 22,
    name: 'Check i18n parity & no leaked raw keys in CommandPalette and Today widgets',
    tags: ['phase3', 'm5', 'f22', 'boundary', 'i18n'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/alpha', name: 'Alpha' })
      await enableProjectBot(env.http, assert, project, { docMode: 'none' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'en', hash: '#/today' })
      const widget = pageWrap.page.locator('.page-slot[data-active="on"] section.wb-widget[data-widget="projects"]')
      await widget.waitFor({ timeout: 10_000 })
      assert.ok((await widget.innerText()).includes('Alpha'), 'Precondition failed: Today Projects widget must render Alpha')

      await pageWrap.page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
      const dialog = pageWrap.page.locator('[role="dialog"]')
      if (!(await dialog.isVisible().catch(() => false))) await pageWrap.page.locator('button.strip-search').click()
      await dialog.waitFor({ timeout: 10_000 })
      await dialog.locator('input[role="combobox"]').fill('Alpha')
      const projGroup = dialog.locator('[role="listbox"] [role="group"][aria-label*="Project" i], [role="listbox"] [role="group"][aria-label*="项目"]')
      await projGroup.waitFor({ timeout: 10_000 })
      await projGroup.locator('[role="option"]', { hasText: 'Alpha' }).first().waitFor({ timeout: 10_000 })

      await assertNoRawI18nKeys(pageWrap.page, assert, '[role="dialog"]')
      await assertNoRawI18nKeys(pageWrap.page, assert, '#main')
    },
  })

  // ── Feature 23 Boundaries: Mobile iOS (<720px, 390x844) ───────────────────────────────────────────────
  registry.add({
    id: 't2-f23-01',
    tier: 2,
    feature: 23,
    name: 'Mobile avatar rail strictly excludes Project Bots while keeping global Bots',
    tags: ['phase3', 'm5', 'f23', 'boundary', 'mobile'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const { project: p1 } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p1', name: 'P1' })
      await enableProjectBot(env.http, assert, p1, { docMode: 'none', botName: 'P1 管家' })
      const { project: p2 } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p2', name: 'P2' })
      await enableProjectBot(env.http, assert, p2, { docMode: 'none', botName: 'P2 管家' })

      const pageWrap = await env.openAppPage({ phone: true, viewport: { width: 390, height: 844 }, lang: 'zh', hash: '#/chat' })
      const list = pageWrap.page.locator('.page-slot[data-active="on"] nav.ph-chat-list')
      await list.waitFor({ timeout: 10_000 })
      const railText = await list.locator('.ph-agents').innerText()
      const listText = await list.locator('ul.ph-projects').innerText()
      assert.ok(railText.includes('Anywhere') && listText.includes('P1') && listText.includes('P2'))
      assert.ok(!railText.includes('P1 管家') && !railText.includes('P2 管家'), `Project Bots leaked into mobile avatar rail:\n${railText}`)
    },
  })

  registry.add({
    id: 't2-f23-02',
    tier: 2,
    feature: 23,
    name: 'Mobile Level 2 Project Detail has zero hover-only critical actions & >= 44px sheet targets',
    tags: ['phase3', 'm5', 'f23', 'boundary', 'mobile'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/touch', name: 'TouchProj' })
      await env.device.upsertSession('ses_t', { cwd: '/work/touch', title: 'Touch Child' })

      const pageWrap = await env.openAppPage({ phone: true, viewport: { width: 390, height: 844 }, lang: 'zh', hash: '#/chat' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      await active.locator('nav.ph-chat-list').getByRole('button', { name: /TouchProj/i }).first().click()

      const push = active.locator('.ph-push')
      await push.waitFor({ timeout: 10_000 })
      await push.getByRole('button', { name: /在此项目新建会话/i }).waitFor({ timeout: 5_000 })
      await push.getByRole('button', { name: /更多|操作|More/i }).first().click()

      const sheet = pageWrap.page.locator('[role="dialog"]').last()
      await sheet.waitFor({ timeout: 10_000 })
      const sheetText = await sheet.innerText()
      assert.ok(/启用项目管家|新建执行会话|归档项目/i.test(sheetText))
      await uiAudit.auditMobileTapTargets(pageWrap.page)
    },
  })

  registry.add({
    id: 't2-f23-03',
    tier: 2,
    feature: 23,
    name: 'Mobile long project name & long status_summary truncate cleanly without horizontal overflow',
    tags: ['phase3', 'm5', 'f23', 'boundary', 'mobile', 'design'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const longName = 'SuperLongProjectNameThatMustTruncateCleanlyWithoutBreakingMobileViewportLayout'
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/long', name: longName })
      await enableProjectBot(env.http, assert, project, { docMode: 'none' })
      await env.http.patch(`/api/v1/projects/${project.id}`, { statusSummary: 'LongStatusSummary_'.repeat(10) })

      const pageWrap = await env.openAppPage({ phone: true, viewport: { width: 390, height: 844 }, lang: 'en', hash: '#/chat' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const list = active.locator('nav.ph-chat-list')
      await list.waitFor({ timeout: 10_000 })
      assert.ok((await list.innerText()).includes('SuperLongProjectName'))
      await uiAudit.auditHorizontalOverflow(pageWrap.page)

      await list.getByRole('button', { name: /SuperLongProjectName/i }).first().click()
      await active.locator('.ph-push').waitFor({ timeout: 10_000 })
      assert.ok((await active.locator('.ph-push').innerText()).includes('SuperLongProjectName'))
      await uiAudit.auditHorizontalOverflow(pageWrap.page)
    },
  })

  registry.add({
    id: 't2-f23-04',
    tier: 2,
    feature: 23,
    name: 'Mobile segmented filter counts & empty state behave correctly with 0 standalone sessions',
    tags: ['phase3', 'm5', 'f23', 'boundary', 'mobile'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/only', name: 'OnlyProj' })
      await enableProjectBot(env.http, assert, project, { docMode: 'none' })
      await env.device.upsertSession('ses_only', { cwd: '/work/only', title: 'Only Child' })

      const pageWrap = await env.openAppPage({ phone: true, viewport: { width: 390, height: 844 }, lang: 'zh', hash: '#/chat' })
      const list = pageWrap.page.locator('.page-slot[data-active="on"] nav.ph-chat-list')
      await list.waitFor({ timeout: 10_000 })

      await list.locator('button, [role="tab"]', { hasText: /^项目/i }).first().click()
      assert.ok((await list.locator('ul.ph-projects').innerText()).includes('OnlyProj'))

      await list.locator('button, [role="tab"]', { hasText: /^其他/i }).first().click()
      assert.ok(!(await list.locator('ul.ph-sessions:not(.ph-projects)').innerText()).includes('OnlyProj'))
      uiAudit.assertNoPageErrors(pageWrap, 't2-f23-04')
    },
  })

  registry.add({
    id: 't2-f23-05',
    tier: 2,
    feature: 23,
    name: 'Mobile Project Detail action sheet Cancel dismisses cleanly & bottom bar respects >= 44px thumb zone',
    tags: ['phase3', 'm5', 'f23', 'boundary', 'mobile', 'design'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/thumb', name: 'ThumbProj' })
      await enableProjectBot(env.http, assert, project, { docMode: 'none' })
      await env.device.upsertSession('ses_thumb', { cwd: '/work/thumb', title: 'Thumb Child' })

      const pageWrap = await env.openAppPage({ phone: true, viewport: { width: 390, height: 844 }, lang: 'zh', theme: 'dark', hash: '#/chat' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      await active.locator('nav.ph-chat-list').getByRole('button', { name: /ThumbProj/i }).first().click()

      const push = active.locator('.ph-push')
      await push.waitFor({ timeout: 10_000 })
      await push.getByRole('button', { name: /更多|操作|More/i }).first().click()

      const sheet = pageWrap.page.locator('[role="dialog"]').last()
      await sheet.waitFor({ timeout: 10_000 })
      await sheet.getByRole('button', { name: /取消|Cancel/i }).click()
      await sheet.waitFor({ state: 'detached', timeout: 5_000 })

      await uiAudit.auditMobileTapTargets(pageWrap.page)
      const botBtnBox = await push.getByRole('button', { name: /找项目管家/i }).boundingBox()
      const newBtnBox = await push.getByRole('button', { name: /在此项目新建会话/i }).boundingBox()
      assert.ok(botBtnBox && botBtnBox.height >= 43.5 && botBtnBox.y + botBtnBox.height >= 700, `Expected bottom thumb-zone placement: ${JSON.stringify(botBtnBox)}`)
      assert.ok(newBtnBox && newBtnBox.height >= 43.5 && newBtnBox.y + newBtnBox.height >= 700, `Expected bottom thumb-zone placement: ${JSON.stringify(newBtnBox)}`)
    },
  })
}
