import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { ProposalTarget } from '../../../packages/protocol/src/extraction.ts'

async function createProject(http, assert, body, expectedStatus = 201) {
  const res = await http.post('/api/v1/projects', body)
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
  assert.equal(res.status, 200, `POST /api/v1/projects/${project.id}/bot failed (${res.status}): ${res.text}`)
  assert.ok(res.body?.project?.botAgentId, `Expected botAgentId on project ${project.id}`)
  return res.body.project
}

async function seedProjectDoc(env, path, title = 'Project Doc', extraTodo = '') {
  const todoLines = ['- [ ] existing item']
  if (extraTodo) todoLines.push(extraTodo)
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
    ...todoLines,
    '',
    '## 近期日志',
    '- initial',
    '',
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

async function seedTurn(env, dev, sessionId, { query = 'User task', reply = 'Assistant done', seqBase = 1, receivedAt = Date.now(), outcome = { kind: 'completed' }, inputId, minTurns = 1 } = {}) {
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

async function seedApprovalSession(env, dev, sessionId, { cwd, title = 'Deploy DB', action = 'bash', detail = 'npm run migrate', requestId } = {}) {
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

async function seedCandidate(env, id, { title = 'Task candidate', goal = 'Complete task', doneWhen = ['Tests pass'], sourceId = `src_${id}` } = {}) {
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

function makeChiefAndCliAgents(cliId = 'agent-1', cliName = 'Claude Code') {
  return [
    {
      id: 'chief',
      kind: 'super',
      name: 'Anywhere',
      state: 'ready',
      engine: { runtime: 'dsh', model: 'mock-mcp-model' },
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, mcpServers: true },
    },
    ...makeCliOnlyAgents(cliId, cliName),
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

function makeAgentsWithCodex() {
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
      id: 'agent-1',
      kind: 'cli',
      name: 'Claude Code',
      state: 'ready',
      engine: { runtime: 'claude', model: 'claude-sonnet' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false, mcpServers: true },
    },
    {
      id: 'agent-codex',
      kind: 'cli',
      name: 'Codex',
      state: 'ready',
      engine: { runtime: 'codex', model: 'gpt-5-codex' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false, mcpServers: true },
    },
    {
      id: 'ag_monitor',
      kind: 'server-bot',
      name: '监控员',
      state: 'ready',
      engine: { runtime: 'dsh', model: 'mock-mcp-model' },
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, mcpServers: true },
    },
    {
      id: 'ag_reporter',
      kind: 'server-bot',
      name: '报告员',
      state: 'ready',
      engine: { runtime: 'dsh', model: 'mock-mcp-model' },
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, mcpServers: true },
    },
  ]
}

export function registerTests(registry) {
  // ── Feature 12: chief_board folding by Bot presence ──────────────────────────────────────────────────
  registry.add({
    id: 't1-f12-01',
    tier: 1,
    feature: 12,
    name: 'Managed project folds on chief_board into summary + bounded child block without duplicating children',
    tags: ['phase2', 'm3', 'f12', 'board'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const dev = env.device
      const { project: prjM } = await createProject(env.http, assert, {
        deviceId: dev.deviceId,
        rootPath: '/work/managed',
        name: 'ManagedAlpha',
      })
      const managed = await enableProjectBot(env.http, assert, prjM)
      await env.http.patch(`/api/v1/projects/${prjM.id}`, { statusSummary: 'API refactor 60%' })

      await dev.upsertSession('ses_m1', { cwd: '/work/managed', state: 'running', title: 'Child M1' })
      await seedTurn(env, dev, 'ses_m1', { query: 'Refactor router', reply: 'Halfway' })
      await dev.upsertSession('ses_m2', { cwd: '/work/managed', state: 'idle', title: 'Child M2' })
      await seedTurn(env, dev, 'ses_m2', { query: 'Write tests', reply: 'Done' })
      await dev.upsertSession('ses_free', { cwd: '/work/free', state: 'idle', title: 'Free Work' })
      await seedTurn(env, dev, 'ses_free', { query: 'Adhoc task', reply: 'Complete' })

      const chief = await env.tokens.pairAgent('chief-f12-01')
      const mcpBoard = await chief.mcp.expectToolOk('chief_board', {})
      const httpBoard = await chief.client.get('/api/v1/chief/board')
      assert.equal(httpBoard.status, 200, httpBoard.text)

      for (const text of [mcpBoard.board, httpBoard.body.text]) {
        const { managedSection, standaloneSection } = parseBoardSections(text)
        assert.ok(managedSection.includes('== Managed Projects'), `Missing Managed Projects folded header in:\n${text}`)
        assert.ok(managedSection.includes(`[${managed.id}]`) && managedSection.includes('ManagedAlpha'), `Missing managed project header in:\n${text}`)
        assert.ok(managedSection.includes(`bot=${managed.botAgentId}`), `Missing bot=${managed.botAgentId} in:\n${text}`)
        assert.ok(managedSection.includes('API refactor 60%'), `Missing statusSummary in:\n${text}`)
        assert.ok(managedSection.includes('ses_m1') && managedSection.includes('ses_m2'), `Expected folded children ses_m1 and ses_m2 in Managed Projects section:\n${text}`)
        assert.ok(!standaloneSection.includes('ses_m1') && !standaloneSection.includes('ses_m2'), `Managed children must not duplicate in standalone Sessions section:\n${text}`)
        const m1Count = text.split('ses_m1').length - 1
        assert.equal(m1Count, 1, `Expected ses_m1 to appear once (folded, not duplicated in standalone list), got ${m1Count}:\n${text}`)
        const m2Count = text.split('ses_m2').length - 1
        assert.equal(m2Count, 1, `Expected ses_m2 to appear once (folded, not duplicated in standalone list), got ${m2Count}:\n${text}`)
        assert.ok(standaloneSection.includes('ses_free') && !managedSection.includes('ses_free'), `Expected standalone ses_free in Sessions section only:\n${text}`)
      }
    },
  })

  registry.add({
    id: 't1-f12-02',
    tier: 1,
    feature: 12,
    name: 'Plain directory project (no Bot) stays unfolded on chief_board with [ProjectName] tag',
    tags: ['phase2', 'm3', 'f12', 'board'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/plain',
        name: 'PlainApp',
      })
      await env.device.upsertSession('ses_p1', { cwd: '/work/plain', title: 'Layout Fix' })
      await seedTurn(env, env.device, 'ses_p1', { query: 'Fix CSS grid', reply: 'Updated layout' })

      const chief = await env.tokens.pairAgent('chief-f12-02')
      const res = await chief.mcp.expectToolOk('chief_board', {})
      const { managedIdx, standaloneSection } = parseBoardSections(res.board)
      assert.ok(managedIdx === -1 && !res.board.includes('projects folded'), `Plain project should not fold:\n${res.board}`)
      assert.ok(standaloneSection.includes('ses_p1'), `Missing ses_p1 on board:\n${res.board}`)
      assert.ok(standaloneSection.includes('[PlainApp]'), `Expected [PlainApp] tag on unfolded plain project session:\n${res.board}`)
      assert.ok(standaloneSection.includes('Fix CSS grid') || standaloneSection.includes('Updated layout'), `Expected summary on unfolded board:\n${res.board}`)
    },
  })

  registry.add({
    id: 't1-f12-03',
    tier: 1,
    feature: 12,
    name: 'waiting_user approval inside managed project child session penetrates to top approvals waiting(...) line',
    tags: ['phase2', 'm3', 'f12', 'board'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/m',
        name: 'ManagedWait',
      })
      await enableProjectBot(env.http, assert, project)
      await seedApprovalSession(env, env.device, 'ses_wait', { cwd: '/work/m', title: 'Deploy DB' })

      const chief = await env.tokens.pairAgent('chief-f12-03')
      const res = await chief.mcp.expectToolOk('chief_board', {})
      assert.ok(res.counts.approvals >= 1, `Expected counts.approvals >= 1, got ${JSON.stringify(res.counts)}`)
      const lines = res.board.split('\n')
      const approvalLine = lines.find((l) => l.startsWith('approvals waiting('))
      assert.ok(approvalLine, `Expected top approvals waiting(...) line in:\n${res.board}`)
      assert.ok(approvalLine.includes('ses_wait'), `Expected ses_wait penetrated to top approvals line: ${approvalLine}`)
      assert.ok(approvalLine.includes('Deploy DB'), `Expected "Deploy DB" in top approvals line: ${approvalLine}`)
      assert.ok(/waiting/i.test(res.board.slice(res.board.indexOf('ManagedWait'))), `Expected waiting count inside managed block:\n${res.board}`)
    },
  })

  registry.add({
    id: 't1-f12-04',
    tier: 1,
    feature: 12,
    name: 'chief_board caps child skeleton lines at <= 3 per managed project, stays <= 2500 chars, and updates hash on change',
    tags: ['phase2', 'm3', 'f12', 'board'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/m',
        name: 'ScaleProj',
      })
      await enableProjectBot(env.http, assert, project)

      for (let i = 1; i <= 5; i++) {
        const sid = `ses_c${i}`
        await env.device.upsertSession(sid, { cwd: '/work/m', title: `Task ${i}` })
        await seedTurn(env, env.device, sid, { query: `Work ${i}`, reply: `Done ${i}`, receivedAt: Date.now() + i * 10 })
      }

      const chief = await env.tokens.pairAgent('chief-f12-04')
      const b1 = await chief.mcp.expectToolOk('chief_board', {})
      const b2 = await chief.mcp.expectToolOk('chief_board', {})
      assert.ok(b1.chars <= 2500 && b1.board.length <= 2500, `chief_board exceeded 2500 chars: ${b1.chars}`)
      assert.equal(b1.hash, b2.hash, 'Unchanged state should keep deterministic chief_board hash')
      const { managedSection, standaloneSection } = parseBoardSections(b1.board)
      assert.ok(managedSection.includes('== Managed Projects') && managedSection.includes(`[${project.id}]`) && managedSection.includes('ScaleProj'), `Expected Managed Projects folded header in:\n${b1.board}`)

      const childIds = ['ses_c1', 'ses_c2', 'ses_c3', 'ses_c4', 'ses_c5']
      const shownChildren = childIds.filter((id) => managedSection.includes(id))
      assert.ok(shownChildren.length >= 1 && shownChildren.length <= 3, `Expected 1..3 child skeletons shown, got ${shownChildren.length}: ${shownChildren.join(', ')}`)
      assert.ok(/\+2 more child sessions/i.test(managedSection), `Expected +2 more child sessions summary in:\n${b1.board}`)
      assert.ok(!childIds.some((id) => standaloneSection.includes(id)), `Folded children must not appear in standalone Sessions section:\n${b1.board}`)

      await env.http.patch(`/api/v1/projects/${project.id}`, { statusSummary: 'All 5 active' })
      const b3 = await chief.mcp.expectToolOk('chief_board', {})
      assert.notEqual(b3.hash, b1.hash, 'State update should change chief_board hash')
      assert.ok(b3.board.includes('All 5 active'), `Updated statusSummary missing in:\n${b3.board}`)
    },
  })

  registry.add({
    id: 't1-f12-05',
    tier: 1,
    feature: 12,
    name: 'Disabling Project Bot immediately unfolds project on chief_board; re-enabling folds it again',
    tags: ['phase2', 'm3', 'f12', 'board'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/toggle',
        name: 'ToggleProj',
      })
      await enableProjectBot(env.http, assert, project)
      await env.device.upsertSession('ses_t1', { cwd: '/work/toggle', title: 'Toggle Work' })
      await seedTurn(env, env.device, 'ses_t1', { query: 'Refactor auth', reply: 'Updated auth' })

      const chief = await env.tokens.pairAgent('chief-f12-05')
      const bManaged1 = await chief.mcp.expectToolOk('chief_board', {})
      const m1Sections = parseBoardSections(bManaged1.board)
      assert.ok(
        m1Sections.managedSection.includes('== Managed Projects') &&
          m1Sections.managedSection.includes(`[${project.id}]`) &&
          m1Sections.managedSection.includes('ToggleProj') &&
          m1Sections.managedSection.includes('ses_t1') &&
          !m1Sections.standaloneSection.includes('ses_t1'),
        `Expected folded managed project initially:\n${bManaged1.board}`,
      )

      const dis = await env.http.post(`/api/v1/projects/${project.id}/bot`, { enabled: false })
      assert.equal(dis.status, 200, dis.text)
      const bPlain = await chief.mcp.expectToolOk('chief_board', {})
      const pSections = parseBoardSections(bPlain.board)
      assert.equal(pSections.managedIdx, -1, `Expected unfolded after bot disabled:\n${bPlain.board}`)
      assert.ok(pSections.standaloneSection.includes('[ToggleProj]'), `Expected [ToggleProj] tag when plain:\n${bPlain.board}`)
      assert.ok(pSections.standaloneSection.includes('ses_t1'), `Expected ses_t1 unfolded when plain:\n${bPlain.board}`)
      assert.ok(pSections.standaloneSection.includes('Refactor auth'), `Expected query summary when plain:\n${bPlain.board}`)

      await enableProjectBot(env.http, assert, project, { docMode: 'none' })
      const bManaged2 = await chief.mcp.expectToolOk('chief_board', {})
      const m2Sections = parseBoardSections(bManaged2.board)
      assert.ok(
        m2Sections.managedSection.includes('== Managed Projects') &&
          m2Sections.managedSection.includes(`[${project.id}]`) &&
          m2Sections.managedSection.includes('ses_t1') &&
          !m2Sections.standaloneSection.includes('ses_t1'),
        `Expected re-folded after bot re-enabled:\n${bManaged2.board}`,
      )
    },
  })

  // ── Feature 13: Anywhere MCP folding (agent_sessions / agent_digest) ─────────────────────────────────
  registry.add({
    id: 't1-f13-01',
    tier: 1,
    feature: 13,
    name: 'Chief agent_sessions default-folds managed project children while keeping plain & standalone unfolded',
    tags: ['phase2', 'm3', 'f13', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m', name: 'MProj' })
      await enableProjectBot(env.http, assert, prjM)
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p', name: 'PProj' })

      await env.device.upsertSession('ses_m1', { agentId: 'agent-1', cwd: '/work/m' })
      await env.device.upsertSession('ses_m2', { agentId: 'agent-1', cwd: '/work/m' })
      await env.device.upsertSession('ses_p1', { agentId: 'agent-1', cwd: '/work/p' })
      await env.device.upsertSession('ses_free', { agentId: 'agent-1', cwd: '/work/free' })

      const chief = await env.tokens.pairAgent('chief-f13-01')
      const res = await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1' })
      const ids = (res.sessions ?? []).map((s) => s.id)
      assert.ok(ids.includes('ses_p1') && ids.includes('ses_free'), `Expected plain and standalone sessions unfolded, got ${ids}`)
      assert.ok(!ids.includes('ses_m1') && !ids.includes('ses_m2'), `Managed children should be folded out of default sessions: ${ids}`)
      const folded = res.folded_projects ?? res.folded ?? []
      assert.ok(
        Array.isArray(folded) && folded.some((f) => (f.project_id ?? f.projectId ?? f.id) === prjM.id && (f.child_count ?? f.childCount ?? f.session_count ?? f.sessionCount ?? f.children ?? 0) >= 2),
        `Expected folded_projects summary for ${prjM.id}, got: ${JSON.stringify(res)}`,
      )
    },
  })

  registry.add({
    id: 't1-f13-02',
    tier: 1,
    feature: 13,
    name: 'Chief agent_sessions expands managed children via include_project_children or project param',
    tags: ['phase2', 'm3', 'f13', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m', name: 'MProj' })
      await enableProjectBot(env.http, assert, prjM)
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p', name: 'PProj' })

      await env.device.upsertSession('ses_m1', { agentId: 'agent-1', cwd: '/work/m' })
      await env.device.upsertSession('ses_m2', { agentId: 'agent-1', cwd: '/work/m' })
      await env.device.upsertSession('ses_p1', { agentId: 'agent-1', cwd: '/work/p' })
      await env.device.upsertSession('ses_free', { agentId: 'agent-1', cwd: '/work/free' })

      const chief = await env.tokens.pairAgent('chief-f13-02')
      const allRes = await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1', include_project_children: true })
      const allIds = (allRes.sessions ?? []).map((s) => s.id).sort()
      assert.deepEqual(allIds, ['ses_free', 'ses_m1', 'ses_m2', 'ses_p1'])

      const scopedRes = await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1', project: prjM.id })
      const scopedIds = (scopedRes.sessions ?? []).map((s) => s.id).sort()
      assert.deepEqual(scopedIds, ['ses_m1', 'ses_m2'])
    },
  })

  registry.add({
    id: 't1-f13-03',
    tier: 1,
    feature: 13,
    name: 'Chief agent_digest default-folds managed project sessions while returning plain & standalone digests',
    tags: ['phase2', 'm3', 'f13', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m', name: 'MDigest' })
      await enableProjectBot(env.http, assert, prjM)
      await env.http.patch(`/api/v1/projects/${prjM.id}`, { statusSummary: 'Digest folded status' })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p', name: 'PDigest' })

      await env.device.upsertSession('ses_m1', { cwd: '/work/m' })
      await seedTurn(env, env.device, 'ses_m1', { query: 'managed needle', reply: 'managed reply' })
      await env.device.upsertSession('ses_p1', { cwd: '/work/p' })
      await seedTurn(env, env.device, 'ses_p1', { query: 'plain needle', reply: 'plain reply' })
      await env.device.upsertSession('ses_free', { cwd: '/work/free' })
      await seedTurn(env, env.device, 'ses_free', { query: 'free needle', reply: 'free reply' })

      const chief = await env.tokens.pairAgent('chief-f13-03')
      const res = await chief.mcp.expectToolOk('agent_digest', { detail: 'entries' })
      const itemIds = (res.items ?? []).map((it) => it.head?.session_id ?? it.head?.sessionId)
      assert.ok(itemIds.includes('ses_p1') && itemIds.includes('ses_free'), `Expected plain/free items in agent_digest, got ${itemIds}`)
      assert.ok(!itemIds.includes('ses_m1'), `Managed session ses_m1 should be folded out of default agent_digest items: ${itemIds}`)
      const folded = res.folded_projects ?? res.folded ?? []
      assert.ok(
        Array.isArray(folded) && folded.some((f) => (f.project_id ?? f.projectId ?? f.id) === prjM.id),
        `Expected folded_projects entry for ${prjM.id}: ${JSON.stringify(res)}`,
      )
    },
  })

  registry.add({
    id: 't1-f13-04',
    tier: 1,
    feature: 13,
    name: 'Chief agent_digest drill-down (project / include_project_children) & session_outline/read/grep on managed child',
    tags: ['phase2', 'm3', 'f13', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m', name: 'DrillProj' })
      await enableProjectBot(env.http, assert, prjM)

      await env.device.upsertSession('ses_m1', { cwd: '/work/m' })
      await seedTurn(env, env.device, 'ses_m1', { query: 'Inspect deep-detail-token', reply: 'Found deep-detail-token in module' })

      const chief = await env.tokens.pairAgent('chief-f13-04')
      const d1 = await chief.mcp.expectToolOk('agent_digest', { project: prjM.id, detail: 'entries' })
      assert.ok((d1.items ?? []).some((it) => (it.head?.session_id ?? it.head?.sessionId) === 'ses_m1'))

      const d2 = await chief.mcp.expectToolOk('agent_digest', { include_project_children: true, topic: 'deep-detail-token', detail: 'entries' })
      assert.ok(JSON.stringify(d2).includes('ses_m1'))

      const outline = await chief.mcp.expectToolOk('session_outline', { session: 'ses_m1' })
      assert.ok(JSON.stringify(outline).includes('deep-detail-token'))

      const readRes = await chief.mcp.expectToolOk('session_read', { session: 'ses_m1', tail: 1 })
      assert.ok(JSON.stringify(readRes).includes('deep-detail-token'))

      const grepRes = await chief.mcp.expectToolOk('session_grep', { pattern: 'deep-detail-token' })
      assert.ok(JSON.stringify(grepRes).includes('ses_m1'))
    },
  })

  registry.add({
    id: 't1-f13-05',
    tier: 1,
    feature: 13,
    name: 'agent_sessions & agent_digest reflect live Bot enable/disable transitions immediately',
    tags: ['phase2', 'm3', 'f13', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prj } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/live' })
      await env.device.upsertSession('ses_l1', { agentId: 'agent-1', cwd: '/work/live' })
      await seedTurn(env, env.device, 'ses_l1', { query: 'Live transition check', reply: 'Ready' })

      const chief = await env.tokens.pairAgent('chief-f13-05')
      const sPlain1 = await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1' })
      const dPlain1 = await chief.mcp.expectToolOk('agent_digest', { detail: 'entries' })
      assert.ok((sPlain1.sessions ?? []).some((s) => s.id === 'ses_l1'))
      assert.ok((dPlain1.items ?? []).some((it) => (it.head?.session_id ?? it.head?.sessionId) === 'ses_l1'))

      await enableProjectBot(env.http, assert, prj, { docMode: 'none' })
      const sMan = await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1' })
      const dMan = await chief.mcp.expectToolOk('agent_digest', { detail: 'entries' })
      assert.ok(!(sMan.sessions ?? []).some((s) => s.id === 'ses_l1'))
      assert.ok(!(dMan.items ?? []).some((it) => (it.head?.session_id ?? it.head?.sessionId) === 'ses_l1'))

      await env.http.post(`/api/v1/projects/${prj.id}/bot`, { enabled: false })
      const sPlain2 = await chief.mcp.expectToolOk('agent_sessions', { agent: 'agent-1' })
      const dPlain2 = await chief.mcp.expectToolOk('agent_digest', { detail: 'entries' })
      assert.ok((sPlain2.sessions ?? []).some((s) => s.id === 'ses_l1'))
      assert.ok((dPlain2.items ?? []).some((it) => (it.head?.session_id ?? it.head?.sessionId) === 'ses_l1'))
    },
  })

  // ── Feature 14: Reporter loadCompressedSessionBriefing folding ────────────────────────────────────────
  registry.add({
    id: 't1-f14-01',
    tier: 1,
    feature: 14,
    name: 'Managed project renders as [托管折叠] block with Bot summary + status_summary + 1-line/session table',
    tags: ['phase2', 'm3', 'f14', 'reporter'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/m',
        name: 'ManagedAlpha',
      })
      const managed = await enableProjectBot(env.http, assert, prjM)
      await env.http.patch(`/api/v1/projects/${prjM.id}`, { statusSummary: 'Backend green' })

      const now = Date.now()
      await seedTurn(env, env.device, managed.botSessionId, { query: 'Triage', reply: 'Triaged 3 tasks', receivedAt: now })
      for (const sid of ['ses_m1', 'ses_m2', 'ses_m3']) {
        await env.device.upsertSession(sid, { cwd: '/work/m', title: `Work ${sid}` })
        await seedTurn(env, env.device, sid, { query: `Q ${sid}`, reply: `R ${sid}`, receivedAt: now + 10 })
      }

      const dailyMod = await import(join(rootDir, 'server/core/dist/digest/daily.js'))
      const res = await dailyMod.loadCompressedSessionBriefing(env.db, {
        startMs: now - 3_600_000,
        endMs: now + 3_600_000,
        timeZone: 'UTC',
        maxChars: 24_000,
      })
      assert.equal(res.sessionsIncluded, res.sessionsTotal, 'Expected 100% session coverage')
      assert.ok(res.text.includes('[托管折叠]'), `Expected [托管折叠] tag in:\n${res.text}`)
      assert.ok(res.text.includes('ManagedAlpha'), `Missing project name in:\n${res.text}`)
      assert.ok(res.text.includes('Backend green'), `Missing status_summary in:\n${res.text}`)
      assert.ok(res.text.includes('Triaged 3 tasks'), `Missing bot summary in:\n${res.text}`)
      for (const sid of ['ses_m1', 'ses_m2', 'ses_m3']) {
        assert.ok(res.text.includes(sid), `Missing child ${sid} in folded briefing:\n${res.text}`)
      }
    },
  })

  registry.add({
    id: 't1-f14-02',
    tier: 1,
    feature: 14,
    name: 'Plain directory project renders with [纯目录项目 · 不折叠] into normal 4-tier lossless compression',
    tags: ['phase2', 'm3', 'f14', 'reporter'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p',
        name: 'PlainBeta',
      })
      const now = Date.now()
      await env.device.upsertSession('ses_p1', { cwd: '/work/p', title: 'Plain Session' })
      await seedTurn(env, env.device, 'ses_p1', { query: 'Plain query one', reply: 'Plain reply one', seqBase: 1, receivedAt: now })
      await seedTurn(env, env.device, 'ses_p1', { query: 'Plain query two', reply: 'Plain reply two', seqBase: 4, receivedAt: now + 20 })
      await env.device.upsertSession('ses_free', { cwd: '/work/free', title: 'Free Session' })
      await seedTurn(env, env.device, 'ses_free', { query: 'Standalone query', reply: 'Standalone reply', receivedAt: now + 40 })

      const dailyMod = await import(join(rootDir, 'server/core/dist/digest/daily.js'))
      const res = await dailyMod.loadCompressedSessionBriefing(env.db, {
        startMs: now - 3_600_000,
        endMs: now + 3_600_000,
        timeZone: 'UTC',
        maxChars: 24_000,
      })
      assert.ok(/\[纯目录项目 · 不折叠(?:\s*·\s*[^\]]+)?\]/.test(res.text), `Expected [纯目录项目 · 不折叠] in:\n${res.text}`)
      assert.ok(res.text.includes('PlainBeta'), `Missing PlainBeta in:\n${res.text}`)
      assert.ok(!res.text.includes('[托管折叠]'), `Unexpected [托管折叠] for plain project:\n${res.text}`)
      assert.ok(res.text.includes('ses_p1') && res.text.includes('ses_free'))
      assert.equal(res.sessionsIncluded, res.sessionsTotal)
    },
  })

  registry.add({
    id: 't1-f14-03',
    tier: 1,
    feature: 14,
    name: 'HTTP POST /api/v1/daily-digest/run & buildReportWorkerPrompt surface both folding tags in mixed workspace',
    tags: ['phase2', 'm3', 'f14', 'reporter'],
    async run({ makeEnv, assert, rootDir }) {
      // Omit ag_reporter so reports.isAvailable() is false and daily-digest/run returns DailyDigest prompt
      const env = await makeEnv({ devices: [{ agents: makeChiefAndCliAgents() }] })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m', name: 'MixM' })
      await enableProjectBot(env.http, assert, prjM)
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p', name: 'MixP' })

      const now = Date.now()
      await env.device.upsertSession('ses_m1', { cwd: '/work/m' })
      await seedTurn(env, env.device, 'ses_m1', { query: 'Managed work', reply: 'Done M', receivedAt: now })
      await env.device.upsertSession('ses_p1', { cwd: '/work/p' })
      await seedTurn(env, env.device, 'ses_p1', { query: 'Plain work', reply: 'Done P', receivedAt: now + 10 })
      await env.device.upsertSession('ses_free', { cwd: '/work/free' })
      await seedTurn(env, env.device, 'ses_free', { query: 'Free work', reply: 'Done F', receivedAt: now + 20 })

      const cfgRes = await env.http.patch('/api/v1/daily-digest', { enabled: true, localTime: '00:00', timezone: 'UTC' })
      assert.equal(cfgRes.status, 200, cfgRes.text)

      const chief = await env.tokens.pairAgent('chief-f14-03')
      const runRes = await chief.client.post('/api/v1/daily-digest/run', {})
      assert.equal(runRes.status, 200, runRes.text)
      assert.equal(runRes.body?.ok, true, `Expected daily-digest/run ok:true, got: ${runRes.text}`)
      const httpPrompt = runRes.body.prompt

      const todayUtc = new Date(now).toISOString().slice(0, 10)
      const promptsMod = await import(join(rootDir, 'server/core/dist/reports/prompts.js'))
      const workerPrompt = await promptsMod.buildReportWorkerPrompt({
        db: env.db,
        runId: 'rpt_t1',
        reportKind: 'evening_brief',
        date: todayUtc,
        timezone: 'UTC',
        periodKey: todayUtc,
        targetDocPath: `journal/${todayUtc.slice(0, 4)}/${todayUtc.slice(5, 7)}/${todayUtc}`,
      })

      for (const p of [httpPrompt, workerPrompt]) {
        assert.ok(p.includes('[托管折叠]'), `Missing [托管折叠] in prompt:\n${p.slice(0, 1200)}`)
        assert.ok(/\[纯目录项目 · 不折叠(?:\s*·\s*[^\]]+)?\]/.test(p), `Missing [纯目录项目 · 不折叠] in prompt`)
        assert.ok(p.includes('ses_m1') && p.includes('ses_p1') && p.includes('ses_free'))
      }
    },
  })

  registry.add({
    id: 't1-f14-04',
    tier: 1,
    feature: 14,
    name: 'Reporter Bot drills down into folded child sessions from [托管折叠] via session_outline/read/grep',
    tags: ['phase2', 'm3', 'f14', 'reporter'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjM } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/m', name: 'DrillRep' })
      await enableProjectBot(env.http, assert, prjM)

      const now = Date.now()
      await env.device.upsertSession('ses_m1', { cwd: '/work/m' })
      await seedTurn(env, env.device, 'ses_m1', { query: 'Check reporter-drill-target', reply: 'Verified reporter-drill-target OK', receivedAt: now })

      const dailyMod = await import(join(rootDir, 'server/core/dist/digest/daily.js'))
      const brief = await dailyMod.loadCompressedSessionBriefing(env.db, {
        startMs: now - 3_600_000,
        endMs: now + 3_600_000,
        timeZone: 'UTC',
        maxChars: 24_000,
      })
      assert.ok(brief.text.includes('ses_m1') && brief.text.includes('[托管折叠]'))

      const chief = await env.tokens.pairAgent('chief-f14-04')
      const reporter = await env.tokens.provisionReporterBot(chief.token)
      const outline = await reporter.mcp.expectToolOk('session_outline', { session: 'ses_m1' })
      const readRes = await reporter.mcp.expectToolOk('session_read', { session: 'ses_m1', tail: 1 })
      const grepRes = await reporter.mcp.expectToolOk('session_grep', { pattern: 'reporter-drill-target' })
      assert.ok(JSON.stringify(outline).includes('reporter-drill-target'))
      assert.ok(JSON.stringify(readRes).includes('reporter-drill-target'))
      assert.ok(JSON.stringify(grepRes).includes('ses_m1'))
    },
  })

  registry.add({
    id: 't1-f14-05',
    tier: 1,
    feature: 14,
    name: 'Toggling Project Bot switches project seamlessly between [托管折叠] and [纯目录项目 · 不折叠]',
    tags: ['phase2', 'm3', 'f14', 'reporter'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prj } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/sw', name: 'SwitchProj' })
      const now = Date.now()
      await env.device.upsertSession('ses_s1', { cwd: '/work/sw' })
      await seedTurn(env, env.device, 'ses_s1', { query: 'Switch test', reply: 'Switch done', receivedAt: now })

      const dailyMod = await import(join(rootDir, 'server/core/dist/digest/daily.js'))
      const opts = { startMs: now - 3_600_000, endMs: now + 3_600_000, timeZone: 'UTC', maxChars: 24_000 }

      const b1 = await dailyMod.loadCompressedSessionBriefing(env.db, opts)
      assert.ok(/\[纯目录项目 · 不折叠(?:\s*·\s*[^\]]+)?\]/.test(b1.text) && b1.text.includes('ses_s1'))

      await enableProjectBot(env.http, assert, prj, { docMode: 'none' })
      const b2 = await dailyMod.loadCompressedSessionBriefing(env.db, opts)
      assert.ok(b2.text.includes('[托管折叠]') && b2.text.includes('ses_s1'))

      await env.http.post(`/api/v1/projects/${prj.id}/bot`, { enabled: false })
      const b3 = await dailyMod.loadCompressedSessionBriefing(env.db, opts)
      assert.ok(/\[纯目录项目 · 不折叠(?:\s*·\s*[^\]]+)?\]/.test(b3.text) && b3.text.includes('ses_s1'))
    },
  })

  // ── Feature 15: project_dispatch, project_escalate, project_status_update & reply_to='bot' ────────────
  registry.add({
    id: 't1-f15-01',
    tier: 1,
    feature: 15,
    name: 'Chief project_dispatch creates dispatch_depth=1 receipt & delivers goal to Project Bot session',
    tags: ['phase2', 'm3', 'f15', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/d1' })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f15-01')

      const res = await chief.mcp.expectToolOk('project_dispatch', {
        project: project.id,
        goal: 'Implement OAuth',
        done_when: ['Tests green'],
        context: 'See docs',
        request_id: 'req-pd-1',
      })
      assert.equal(res.ok, true)
      assert.equal(res.project_id, project.id)
      assert.equal(res.bot_session_id, managed.botSessionId)
      assert.equal(res.dispatch_depth, 1)

      const rcps = await env.db.query(
        `SELECT project_id, dispatch_depth, session_id FROM agent_dispatch_receipts WHERE request_id='req-pd-1' OR project_id=$1`,
        [project.id],
      )
      assert.ok(
        rcps.rows.some((r) => r.project_id === project.id && r.dispatch_depth === 1 && r.session_id === managed.botSessionId),
        `Expected depth=1 receipt for ${managed.botSessionId}: ${JSON.stringify(rcps.rows)}`,
      )

      const wakes = await env.db.query(
        `SELECT id, target_agent_id, text FROM chief_wakes WHERE target_agent_id=$1 ORDER BY id DESC LIMIT 5`,
        [managed.botAgentId],
      )
      const deliveredToBot =
        env.device.calls.sessionSend.some(
          (s) => s.sessionId === managed.botSessionId && String(s.text ?? '').includes('Implement OAuth'),
        ) || wakes.rows.some((w) => w.text.includes('Implement OAuth'))
      assert.ok(
        deliveredToBot,
        `Expected project_dispatch delivered to ${managed.botSessionId} via sessionSend or chief_wakes`,
      )
    },
  })

  registry.add({
    id: 't1-f15-02',
    tier: 1,
    feature: 15,
    name: 'project_dispatch is idempotent on repeated request_id with identical parameters',
    tags: ['phase2', 'm3', 'f15', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/d2' })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f15-02')

      const args = { project: project.id, goal: 'Sync docs', request_id: 'req-pd-idem' }
      const r1 = await chief.mcp.expectToolOk('project_dispatch', args)
      const r2 = await chief.mcp.expectToolOk('project_dispatch', args)
      assert.equal(r1.ok, true)
      assert.equal(r2.ok, true)
      assert.equal(r2.replayed, true)

      const rcps = await env.db.query(`SELECT count(*)::int AS n FROM agent_dispatch_receipts WHERE request_id='req-pd-idem'`)
      assert.equal(rcps.rows[0].n, 1)
      const sendCount = env.device.calls.sessionSend.filter(
        (s) => s.sessionId === managed.botSessionId && String(s.text ?? '').includes('Sync docs'),
      ).length
      const wakes = await env.db.query(
        `SELECT count(*)::int AS n FROM chief_wakes WHERE target_agent_id=$1 AND text LIKE '%Sync docs%'`,
        [managed.botAgentId],
      )
      assert.equal(sendCount + wakes.rows[0].n, 1, `Expected single delivery, got sessionSend=${sendCount}, wakes=${wakes.rows[0].n}`)
    },
  })

  registry.add({
    id: 't1-f15-03',
    tier: 1,
    feature: 15,
    name: 'Project Bot project_escalate enqueues upward Chief wake (target_agent_id IS NULL) claimable by Chief',
    tags: ['phase2', 'm3', 'f15', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/esc' })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f15-03')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      await bot.mcp.expectToolOk('project_escalate', {
        kind: 'out_of_scope',
        subject: 'Cross-device GPU build needed',
        summary: 'Need GPU-Server build',
        suggested_action: 'Dispatch GPU node',
        request_id: 'req-esc-1',
      })

      const wakes = await env.db.query(
        `SELECT id, target_agent_id, text FROM chief_wakes WHERE target_agent_id IS NULL ORDER BY id DESC LIMIT 5`,
      )
      assert.ok(wakes.rows.some((w) => w.text.includes('Need GPU-Server build') && w.text.includes('Cross-device GPU build needed')))

      const botClaim = await bot.client.get('/api/v1/chief/wakes/next')
      assert.equal(botClaim.body.wake ?? null, null, 'Bot must not claim Chief upward wake')

      const chiefClaim = await chief.client.get('/api/v1/chief/wakes/next')
      assert.ok(chiefClaim.body.wake, 'Chief should claim escalation wake')
    },
  })

  registry.add({
    id: 't1-f15-04',
    tier: 1,
    feature: 15,
    name: 'project_status_update updates status_summary + status_meta, refreshes board/API, and emits SSE',
    tags: ['phase2', 'm3', 'f15', 'mcp', 'sse'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/st' })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f15-04')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const sse = await env.openSse('/api/v1/client/events')
      await bot.mcp.expectToolOk('project_status_update', {
        status_summary: 'Auth merged, testing UI',
        focus: 'UI tests',
        blockers: ['none'],
        next_steps: ['Run E2E'],
      })
      const evt = await sse.waitForEvent((e) => e.data?.type === 'project_status_updated' && e.data?.projectId === project.id)
      assert.equal(evt.data.projectId, project.id)
      sse.close()

      const getRes = await env.http.get(`/api/v1/projects/${project.id}`)
      assert.equal(getRes.body.project.statusSummary, 'Auth merged, testing UI')
      assert.equal(getRes.body.project.statusMeta.focus, 'UI tests')
      const boardRes = await env.http.get(`/api/v1/projects/${project.id}/board`)
      assert.equal(boardRes.body.project.statusSummary, 'Auth merged, testing UI')
    },
  })

  registry.add({
    id: 't1-f15-05',
    tier: 1,
    feature: 15,
    name: 'Project Bot agent_send (reply_to="bot") completion routes quiet wake back to Bot without waking Chief',
    tags: ['phase2', 'm3', 'f15', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/rb' })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f15-05')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const sent = await bot.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'Run unit suite',
        request_id: 'req-rbot-1',
      })
      const sesId = sent.session_id ?? sent.sessionId
      const inputId = sent.input_id ?? env.device.calls.sessionSend.at(-1)?.inputId
      assert.ok(sesId)
      assert.ok(inputId)

      await seedTurn(env, env.device, sesId, { query: 'Run unit suite', reply: 'All 42 tests passed', inputId })

      await env.waitFor(async () => {
        const r = await env.db.query(
          `SELECT reply_to, completed_at, delivered_at FROM agent_dispatch_receipts WHERE request_id='req-rbot-1'`,
        )
        return r.rows[0]?.completed_at !== null && r.rows[0]?.delivered_at !== null
      }, 'reply_to=bot receipt completion & delivery')

      const rcp = (await env.db.query(
        `SELECT reply_to, completed_at, delivered_at FROM agent_dispatch_receipts WHERE request_id='req-rbot-1'`,
      )).rows[0]
      assert.equal(rcp.reply_to, 'bot')

      const chiefClaim = await chief.client.get('/api/v1/chief/wakes/next')
      assert.equal(chiefClaim.body.wake ?? null, null, 'Chief must NOT be woken by reply_to=bot receipt')

      const botClaim = await bot.client.get('/api/v1/chief/wakes/next')
      assert.ok(botClaim.body.wake, 'Project Bot should claim receipt wake')
      assert.ok(JSON.stringify(botClaim.body.wake).includes('All 42 tests passed') || JSON.stringify(botClaim.body.wake).includes('req-rbot-1'))
    },
  })

  // ── Feature 16: ProposalTarget(project_bot) & TodoLaunchPopover binding (Backend + UI) ────────────────
  registry.add({
    id: 't1-f16-01',
    tier: 1,
    feature: 16,
    name: 'ProposalTarget validates mode="project_bot" and proposal_create persists projectId in proposals & inbox',
    tags: ['phase2', 'm3', 'f16', 'protocol'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p16' })
      const managed = await enableProjectBot(env.http, assert, project)

      const parsed = ProposalTarget.parse({
        mode: 'project_bot',
        projectId: project.id,
        botAgentId: managed.botAgentId,
        fallbackMode: 'new',
      })
      assert.equal(parsed.mode, 'project_bot')
      assert.equal(parsed.projectId, project.id)

      await seedCandidate(env, 'cand_16_1', { title: 'Build feature X', goal: 'Build X', doneWhen: ['Unit tests pass'] })
      const chief = await env.tokens.pairAgent('chief-f16-01')
      const created = await chief.mcp.expectToolOk('proposal_create', {
        candidate: 'cand_16_1',
        feasible: true,
        reason: 'Managed project handles this',
        message: 'Build feature X',
        goal: 'Build X',
        done_when: ['Unit tests pass'],
        target: { mode: 'project_bot', project_id: project.id },
      })
      const propId = created.proposal?.id ?? created.id
      assert.ok(propId)

      const got = await env.http.get(`/api/v1/proposals/${propId}`)
      assert.equal(got.status, 200, got.text)
      assert.equal(got.body.proposal.target.mode, 'project_bot')
      assert.equal(got.body.proposal.target.projectId, project.id)

      const inbox = await env.http.get('/api/v1/extraction/inbox')
      assert.equal(inbox.status, 200, inbox.text)
      const inList = (inbox.body.proposals ?? []).find((p) => p.id === propId)
      assert.ok(inList && inList.target?.mode === 'project_bot' && inList.target?.projectId === project.id)
    },
  })

  registry.add({
    id: 't1-f16-02',
    tier: 1,
    feature: 16,
    name: 'Approving mode="project_bot" proposal via /decide dispatches to Project Bot and marks dispatched',
    tags: ['phase2', 'm3', 'f16', 'proposals'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p16d' })
      const managed = await enableProjectBot(env.http, assert, project)
      await seedCandidate(env, 'cand_16_2', { title: 'Build feature X', goal: 'Build X', doneWhen: ['Done'] })

      const chief = await env.tokens.pairAgent('chief-f16-02')
      const created = await chief.mcp.expectToolOk('proposal_create', {
        candidate: 'cand_16_2',
        feasible: true,
        reason: 'Managed',
        message: 'Build feature X',
        goal: 'Build X',
        done_when: ['Done'],
        target: { mode: 'project_bot', project_id: project.id },
      })
      const propId = created.proposal?.id ?? created.id

      const dec = await env.http.post(`/api/v1/proposals/${propId}/decide`, {
        action: 'approve',
        note: 'Prioritize latency',
      })
      assert.equal(dec.status, 200, dec.text)
      assert.equal(dec.body.proposal.status, 'dispatched')
      assert.ok(dec.body.proposal.taskId)

      const wakes = await env.db.query(`SELECT text FROM chief_wakes WHERE target_agent_id=$1`, [managed.botAgentId])
      const deliveredToBot =
        env.device.calls.sessionSend.some((s) => s.sessionId === managed.botSessionId && String(s.text ?? '').includes('Build feature X')) ||
        wakes.rows.some((w) => w.text.includes('Build feature X'))
      assert.ok(deliveredToBot, 'Expected approved project_bot proposal dispatched to Project Bot')
    },
  })

  registry.add({
    id: 't1-f16-03',
    tier: 1,
    feature: 16,
    name: 'Project Bot proposal_create binds projectId & (project.device_id, root_path) and dispatches on bound device',
    tags: ['phase2', 'm3', 'f16', 'proposals'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'PrimaryMac' },
          { name: 'SecondaryBox', agents: makeCliOnlyAgents('agent-2', 'Claude Secondary') },
        ],
      })
      const [dev1, dev2] = env.devices
      const { project } = await createProject(env.http, assert, { deviceId: dev1.deviceId, rootPath: '/work/p1' })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f16-03')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)
      const created = await bot.mcp.expectToolOk('proposal_create', {
        feasible: true,
        reason: 'Risky migration',
        message: 'Run DB migration',
        goal: 'Migrate schema',
        done_when: ['Migrated'],
        target: { mode: 'new', agent: 'agent-1', device: dev1.deviceId, cwd: '/work/p1' },
      })
      const propId = created.proposal?.id ?? created.id
      const stored = (await env.http.get(`/api/v1/proposals/${propId}`)).body.proposal
      assert.equal(stored.target.projectId, project.id)

      const opensBefore = dev1.calls.sessionOpen.length
      const dec = await env.http.post(`/api/v1/proposals/${propId}/decide`, { action: 'approve' })
      assert.equal(dec.status, 200, dec.text)
      assert.equal(dec.body.proposal.status, 'dispatched')
      assert.equal(dev1.calls.sessionOpen.length, opensBefore + 1)
      assert.equal(dev1.calls.sessionOpen.at(-1).cwd, '/work/p1')
      assert.equal(dev2.calls.sessionOpen.length, 0)
    },
  })

  registry.add({
    id: 't1-f16-04',
    tier: 1,
    feature: 16,
    name: 'mode="project_bot" proposal with direct_cli fallback override dispatches to CLI agent on project.device_id',
    tags: ['phase2', 'm3', 'f16', 'proposals'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/p1' })
      await enableProjectBot(env.http, assert, project)

      await seedPendingProposal(env, {
        id: 'prop_16_4',
        candidateId: 'cand_16_4',
        title: 'Direct CLI fallback',
        goal: 'Run CLI directly',
        doneWhen: ['Done'],
        target: {
          mode: 'project_bot',
          projectId: project.id,
          fallbackMode: 'new',
          agentId: 'agent-1',
          deviceId: env.device.deviceId,
          cwd: '/work/p1',
        },
        message: 'Execute CLI command',
      })

      const dec = await env.http.post('/api/v1/proposals/prop_16_4/decide', {
        action: 'approve',
        target: { mode: 'new', agentId: 'agent-1', deviceId: env.device.deviceId, cwd: '/work/p1' },
      })
      assert.equal(dec.status, 200, dec.text)
      assert.equal(dec.body.proposal.status, 'dispatched')
      assert.ok(env.device.calls.sessionOpen.length >= 1, 'Expected sessionOpen on project bound device for direct CLI override')
      assert.equal(env.device.calls.sessionOpen.at(-1).agentId, 'agent-1')
      assert.equal(env.device.calls.sessionOpen.at(-1).cwd, '/work/p1')
    },
  })

  registry.add({
    id: 't1-f16-05',
    tier: 1,
    feature: 16,
    name: 'todo_launch on project-bound todo binds session to owning project (device_id, root_path)',
    tags: ['phase2', 'm3', 'f16', 'todo'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await seedProjectDoc(env, 'projects/alpha', 'Alpha', '- [ ] Ship CLI <!-- todo:t_prj1 -->')
      const { project: alpha } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        slug: 'alpha',
        docPath: 'projects/alpha',
      })

      const chief = await env.tokens.pairAgent('chief-f16-05')
      const res = await chief.mcp.expectToolOk('todo_launch', {
        todo_id: 't_prj1',
        doc_path: 'projects/alpha',
        agent: 'agent-1',
        device: env.device.deviceId,
        cwd: '/work/alpha',
      })
      const sesId = res.session_id ?? res.sessionId ?? res.session?.id
      assert.ok(sesId)

      const sesRes = await env.http.get(`/api/v1/sessions/${sesId}`)
      assert.equal(sesRes.status, 200, sesRes.text)
      assert.equal(sesRes.body.session.projectId, alpha.id)
      assert.equal(sesRes.body.session.deviceId, env.device.deviceId)
      assert.equal(sesRes.body.session.cwd, '/work/alpha')

      const doc = (await env.http.get('/api/v1/docs/projects/alpha')).body.doc
      assert.ok(doc.body.includes('t_prj1') && doc.body.includes('running'), `Expected todo updated to running:\n${doc.body}`)
    },
  })

  registry.add({
    id: 't1-f16-06',
    tier: 1,
    feature: 16,
    name: 'TodoLaunchPopover auto-detects managed project from project doc, puts Project Bot #1, and locks cwd',
    tags: ['phase3', 'm5', 'f16', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({
        devices: [{ name: 'MacBook', agents: makeAgentsWithCodex() }],
        browser: true,
      })
      const rootPath = join(env.workspaceDir, 'alpha')
      await seedProjectDoc(env, 'projects/alpha', 'Alpha', '- [ ] Build MCP registry')
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath,
        slug: 'alpha',
        docPath: 'projects/alpha',
        name: 'Alpha',
      })
      await enableProjectBot(env.http, assert, project, { botName: 'Alpha 管家' })

      const pageWrap = await env.openAppPage({ lang: 'zh', theme: 'light', hash: '#/docs/projects/alpha' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const dialog = await openTodoLaunchFromDoc(pageWrap.page, active, 'Build MCP registry')
      assert.ok((await dialog.innerText()).includes('Build MCP registry'))

      const agentBtns = dialog.locator('.tl-agents button')
      assert.ok((await agentBtns.count()) >= 2, 'Expected Project Bot + CLI candidates in TodoLaunchPopover')
      const firstText = await agentBtns.first().innerText()
      assert.ok(firstText.includes('Alpha 管家') || /项目管家|Project Bot/i.test(firstText), `First candidate should be Project Bot, got: ${firstText}`)
      assert.ok(/推荐|recommended/i.test(firstText), `First candidate should show recommended badge, got: ${firstText}`)
      assert.equal(await agentBtns.first().getAttribute('aria-pressed'), 'true')

      const allAgentsText = await dialog.locator('.tl-agents').innerText()
      assert.ok(allAgentsText.includes('Claude Code') || allAgentsText.includes('Codex'))

      await dialog.getByRole('button', { name: /启动|开始|Launch|Start/i }).last().click()
      await env.waitFor(async () => {
        const b = await env.http.get(`/api/v1/projects/${project.id}`)
        return (b.body?.sessions?.length ?? 0) > 0 || env.device.calls.sessionSend.length > 0
      }, 'TodoLaunchPopover dispatch to Alpha')
      await uiAudit.auditDesignChecklist(pageWrap)
    },
  })

  registry.add({
    id: 't1-f16-07',
    tier: 1,
    feature: 16,
    name: 'TodoLaunchPopover auto-detects project from @project(<slug>) in inbox/tasks and allows direct CLI override',
    tags: ['phase3', 'm5', 'f16', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'MacBook', agents: makeAgentsWithCodex() },
          { name: 'GPU-Box', agents: makeCliOnlyAgents('agent-gpu', 'Codex-GPU') },
        ],
        browser: true,
      })
      const [dev1] = env.devices
      const rootPath = join(env.workspaceDir, 'beta')
      const { project: beta } = await createProject(env.http, assert, {
        deviceId: dev1.deviceId,
        rootPath,
        slug: 'beta',
        name: 'Beta',
      })
      await enableProjectBot(env.http, assert, beta, { docMode: 'none', botName: 'Beta 管家' })
      await env.commitDoc(
        'inbox/tasks',
        [
          '---',
          'type: tasks',
          'created: 2026-11-29',
          '---',
          '# 待办收件箱',
          '',
          '## 待办',
          `- [ ] Fix GPU eval @project(beta) <!-- from:project-bot:${beta.id} -->`,
          '',
        ].join('\n'),
      )

      const pageWrap = await env.openAppPage({ lang: 'zh', theme: 'light', hash: '#/docs/inbox/tasks' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const dialog = await openTodoLaunchFromDoc(pageWrap.page, active, 'Fix GPU eval')
      const claudeBtn = dialog.locator('.tl-agents button', { hasText: /Claude Code/i }).first()
      await claudeBtn.waitFor({ timeout: 5_000 })
      await claudeBtn.click()

      const cwdVal = await dialog.locator('#tl-cwd').inputValue()
      assert.equal(cwdVal, rootPath)

      await dialog.getByRole('button', { name: /启动|开始|Launch|Start/i }).last().click()
      await env.waitFor(() => dev1.calls.sessionOpen.some((c) => c.cwd === rootPath && c.agentId === 'agent-1'), 'CLI launch on Beta')
      const detail = await env.http.get(`/api/v1/projects/${beta.id}`)
      assert.ok(detail.body.sessions.some((s) => s.cwd === rootPath && s.agentId === 'agent-1'))
    },
  })

  registry.add({
    id: 't1-f16-08',
    tier: 1,
    feature: 16,
    name: 'Inbox ProposalCard defaults to project_bot mode for managed project and supports direct_cli override',
    tags: ['phase3', 'm5', 'f16', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const rootPath = join(env.workspaceDir, 'gamma')
      const { project: gamma } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath,
        name: 'Gamma',
      })
      const managed = await enableProjectBot(env.http, assert, gamma, { docMode: 'none', botName: 'Gamma 管家' })
      await seedPendingProposal(env, {
        id: 'prop_ui_16_8',
        candidateId: 'cand_ui_16_8',
        title: 'Optimize Gamma cache',
        goal: 'Speed up lookups',
        doneWhen: ['Benchmarks pass'],
        target: {
          mode: 'project_bot',
          projectId: gamma.id,
          botAgentId: managed.botAgentId,
          deviceId: env.device.deviceId,
          cwd: rootPath,
          agentId: 'agent-1',
        },
        message: 'Optimize Gamma cache layer',
      })

      const pageWrap = await env.openAppPage({ lang: 'zh', theme: 'light', hash: '#/inbox' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const railItem = active.locator('[id="live-inbox-prop:prop_ui_16_8"]')
      await railItem.waitFor({ timeout: 10_000 })
      await railItem.click()
      const stage = active.locator('.inbox-stage')
      await stage.waitFor({ timeout: 10_000 })
      const cardText = await stage.innerText()
      assert.ok(cardText.includes('Gamma 管家') || /项目管家|project_bot/i.test(cardText), `Expected project_bot mode in card:\n${cardText}`)

      const directToggle = stage.getByRole('tab', { name: /直派本机 CLI|Direct CLI/i })
      await directToggle.click()
      const expandedText = await stage.innerText()
      assert.ok(expandedText.includes('MacBook') && expandedText.includes('Claude Code') && expandedText.includes('gamma'))

      const botToggle = stage.getByRole('tab', { name: /交给项目管家|Project Bot/i })
      await botToggle.click()
      await stage.getByRole('button', { name: /批准|Approve/i }).click()

      await env.waitFor(async () => {
        const res = await env.http.get('/api/v1/proposals/prop_ui_16_8')
        return res.body?.proposal?.status === 'dispatched'
      }, 'Proposal prop_ui_16_8 dispatched')
      await uiAudit.auditDesignChecklist(pageWrap)
    },
  })

  // ── Feature 17: Minimum privilege intersection & circuit breakers ─────────────────────────────────────
  registry.add({
    id: 't1-f17-01',
    tier: 1,
    feature: 17,
    name: 'Minimum privilege intersection matrix (effectiveTier on /board & agent-level tier override)',
    tags: ['phase2', 'm3', 'f17', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const devId = env.device.deviceId
      const { project } = await createProject(env.http, assert, { deviceId: devId, rootPath: '/work/priv' })
      const managed = await enableProjectBot(env.http, assert, project)

      const cases = [
        ['act', 'auto_low_risk', 'act'],
        ['act', 'ask_all', 'read'],
        ['read', 'auto_all', 'read'],
        ['none', 'auto_all', 'none'],
      ]
      for (const [devTier, autonomyMode, expected] of cases) {
        const r1 = await env.http.put(`/api/v1/devices/${devId}/chief-tier`, { tier: devTier })
        assert.equal(r1.status, 200, r1.text)
        const r2 = await env.http.patch(`/api/v1/projects/${project.id}`, { autonomyMode })
        assert.equal(r2.status, 200, r2.text)
        const b = await env.http.get(`/api/v1/projects/${project.id}/board`)
        assert.equal(b.status, 200, b.text)
        assert.equal(b.body.effectiveTier ?? b.body.project?.effectiveTier, expected, `Expected effectiveTier=${expected} for (${devTier}, ${autonomyMode})`)
      }

      await env.http.put(`/api/v1/devices/${devId}/chief-tier`, { tier: 'act' })
      await env.http.patch(`/api/v1/projects/${project.id}`, { autonomyMode: 'auto_low_risk' })
      const agTier = await env.http.put(`/api/v1/devices/${devId}/agents/agent-1/chief-tier`, { tier: 'read' })
      assert.equal(agTier.status, 200, agTier.text)

      const chief = await env.tokens.pairAgent('chief-f17-01')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)
      await bot.mcp.expectToolError('session_open', { agent: 'agent-1', writes: true }, 'E_FORBIDDEN')
    },
  })

  registry.add({
    id: 't1-f17-02',
    tier: 1,
    feature: 17,
    name: '2-hop dispatch depth (Chief(0) -> ProjectBot(1) -> ExecAgent(2)) succeeds with depth 1 and 2',
    tags: ['phase2', 'm3', 'f17', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/d2' })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f17-02')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      await chief.mcp.expectToolOk('project_dispatch', {
        project: project.id,
        goal: 'Coordinate work',
        request_id: 'req-d1',
      })
      await bot.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        from_session: managed.botSessionId,
        message: 'Execute step',
        request_id: 'req-d2',
      })

      const r1 = (await env.db.query(`SELECT dispatch_depth FROM agent_dispatch_receipts WHERE request_id='req-d1'`)).rows[0]
      const r2 = (await env.db.query(`SELECT reply_to, dispatch_depth FROM agent_dispatch_receipts WHERE request_id='req-d2'`)).rows[0]
      assert.equal(r1?.dispatch_depth, 1)
      assert.equal(r2?.dispatch_depth, 2)
      assert.equal(r2?.reply_to, 'bot')
    },
  })

  registry.add({
    id: 't1-f17-03',
    tier: 1,
    feature: 17,
    name: 'agent_stop on started_by=chief stops immediately, while started_by=you creates confirmation card',
    tags: ['phase2', 'm3', 'f17', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/stop' })
      const managed = await enableProjectBot(env.http, assert, project)

      await env.device.upsertSession('ses_bot_owned', { cwd: '/work/stop', startedBy: 'chief', state: 'running' })
      await env.device.upsertSession('ses_user_owned', { cwd: '/work/stop', startedBy: 'you', state: 'running' })

      const chief = await env.tokens.pairAgent('chief-f17-03')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      await bot.mcp.expectToolOk('agent_stop', { session: 'ses_bot_owned', reason: 'finished' })
      assert.equal(env.device.calls.sessionStop.length, 1)
      assert.equal(env.device.calls.sessionStop[0].sessionId, 'ses_bot_owned')

      const stopUser = await bot.mcp.expectToolOk('agent_stop', { session: 'ses_user_owned', reason: 'cleanup' })
      assert.equal(stopUser.confirmation_required, true)
      assert.ok(stopUser.confirmation_id)
      assert.equal(env.device.calls.sessionStop.length, 1, 'Must NOT stop user-started session before approval')

      const listRes = await env.http.get('/api/v1/session-confirmations')
      assert.equal(listRes.status, 200, listRes.text)
      assert.ok((listRes.body.confirmations ?? []).some((c) => c.id === stopUser.confirmation_id && c.status === 'pending'))

      const approveRes = await env.http.post(`/api/v1/session-confirmations/${stopUser.confirmation_id}/decide`, { action: 'approve' })
      assert.equal(approveRes.status, 200, approveRes.text)
      assert.equal(approveRes.body.confirmation.status, 'approved')
      assert.equal(env.device.calls.sessionStop.length, 2)
      assert.equal(env.device.calls.sessionStop[1].sessionId, 'ses_user_owned')
    },
  })

  registry.add({
    id: 't1-f17-04',
    tier: 1,
    feature: 17,
    name: 'Rejecting session_action_confirmations card leaves user-started session intact without node.session.stop',
    tags: ['phase2', 'm3', 'f17', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/stoprej' })
      const managed = await enableProjectBot(env.http, assert, project)
      await env.device.upsertSession('ses_user', { cwd: '/work/stoprej', startedBy: 'you', state: 'running' })

      const chief = await env.tokens.pairAgent('chief-f17-04')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)
      const stopRes = await bot.mcp.expectToolOk('agent_stop', { session: 'ses_user', reason: 'stale' })
      assert.equal(stopRes.confirmation_required, true)

      const dec = await env.http.post(`/api/v1/session-confirmations/${stopRes.confirmation_id}/decide`, {
        action: 'reject',
        reason: 'Still monitoring',
      })
      assert.equal(dec.status, 200, dec.text)
      assert.equal(dec.body.confirmation.status, 'rejected')
      assert.equal(env.device.calls.sessionStop.length, 0)
    },
  })

  registry.add({
    id: 't1-f17-05',
    tier: 1,
    feature: 17,
    name: 'User can always bypass Project Bot directly, and 1st failure auto-retry is permitted',
    tags: ['phase2', 'm3', 'f17', 'security'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/bypass' })
      const managed = await enableProjectBot(env.http, assert, project)

      const userOpen = await env.http.post('/api/v1/sessions', {
        projectId: project.id,
        agentId: 'agent-1',
        deviceId: env.device.deviceId,
      })
      assert.equal(userOpen.status, 201, userOpen.text)
      const userSesId = userOpen.body.session.id
      assert.equal(userSesId === managed.botSessionId, false)

      const userSend = await env.http.post(`/api/v1/sessions/${userSesId}/messages`, { text: 'Direct user command', when: 'now' })
      assert.equal(userSend.status, 202, userSend.text)

      const chief = await env.tokens.pairAgent('chief-f17-05')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)
      const first = await bot.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'Attempt 1',
        request_id: 'req-retry-0',
      })
      const execSesId = first.session_id ?? first.sessionId
      const inputId0 = first.input_id ?? env.device.calls.sessionSend.at(-1)?.inputId
      assert.ok(inputId0)
      await seedTurn(env, env.device, execSesId, {
        query: 'Attempt 1',
        reply: 'Crash',
        inputId: inputId0,
        outcome: { kind: 'failed', failure: 'unknown', reason: 'transient' },
      })
      await env.waitFor(async () => {
        const r = await env.db.query(`SELECT completed_at FROM agent_dispatch_receipts WHERE request_id='req-retry-0'`)
        return r.rows[0]?.completed_at !== null
      }, 'req-retry-0 receipt completed')

      const retry1 = await bot.mcp.expectToolOk('agent_send', {
        session: execSesId,
        message: 'Retry 1',
        request_id: 'req-retry-1',
      })
      assert.equal(retry1.ok, true)
    },
  })

  // ── Feature 18: projectBotContract + Chief & Reporter prompt updates ──────────────────────────────────
  registry.add({
    id: 't1-f18-01',
    tier: 1,
    feature: 18,
    name: 'projectBotContract in platform-prompt.mjs renders bound-doc Router + Doc Collaborator contract',
    tags: ['phase2', 'm2', 'f18', 'prompts'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      const promptMod = await dsh.importAgentRuntimeModule('agents/runtime/platform-prompt.mjs')
      assert.equal(typeof promptMod.projectBotContract, 'function', 'platform-prompt.mjs must export projectBotContract()')

      const text = promptMod.projectBotContract(env.vaultDir, {
        name: 'AlphaProj',
        deviceName: 'MacBook Pro',
        rootPath: '/work/alpha',
        docPath: 'projects/alpha',
        routingHint: 'Prefer Codex for backend',
        autonomyMode: 'auto_low_risk',
      })
      assert.ok(text.includes(promptMod.PLATFORM_PROMPT_MARKER))
      for (const expected of ['AlphaProj', 'MacBook Pro', '/work/alpha', 'projects/alpha', 'Prefer Codex for backend', 'AGENTS.md', 'agent_send', 'project_escalate', 'proposal_create', 'project_status_update']) {
        assert.ok(text.includes(expected), `projectBotContract missing "${expected}"`)
      }
    },
  })

  registry.add({
    id: 't1-f18-02',
    tier: 1,
    feature: 18,
    name: 'enforceProjectBotPolicy mounts projectBotContract as anywhere-platform-contract at order=640, interpolate=false',
    tags: ['phase2', 'm2', 'f18', 'prompts'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      const promptMod = await dsh.importAgentRuntimeModule('agents/runtime/platform-prompt.mjs')
      assert.equal(typeof promptMod.projectBotContract, 'function')
      const contractText = promptMod.projectBotContract(env.vaultDir, {
        name: 'AlphaProj',
        deviceName: 'MacBook',
        rootPath: '/work/alpha',
        docPath: 'projects/alpha',
      })

      const staged = dsh.stageDshRuntime(env.root)
      assert.ok(staged.dshDir)
      const h = await dsh.createMockPolicyHarness({
        vaultDir: env.vaultDir,
        docPath: 'projects/alpha',
        contractText,
      })
      assert.equal(h.promptSections.length, 1)
      assert.deepEqual(h.promptSections[0], {
        name: 'anywhere-platform-contract',
        order: 640,
        interpolate: false,
        text: contractText,
      })
    },
  })

  registry.add({
    id: 't1-f18-03',
    tier: 1,
    feature: 18,
    name: 'projectBotContract unbound-doc mode (docPath=null) disables native Vault writes and directs to project_todo_add',
    tags: ['phase2', 'm2', 'f18', 'prompts'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      const promptMod = await dsh.importAgentRuntimeModule('agents/runtime/platform-prompt.mjs')
      assert.equal(typeof promptMod.projectBotContract, 'function')
      const text = promptMod.projectBotContract(env.vaultDir, {
        name: 'UnboundProj',
        deviceName: 'MacBook Pro',
        rootPath: '/work/unb',
        docPath: null,
      })
      assert.ok(text.includes(promptMod.PLATFORM_PROMPT_MARKER))
      assert.ok(text.includes('project_todo_add'), `Unbound contract missing project_todo_add:\n${text}`)
      assert.ok(text.includes('inbox/tasks') || text.includes('@project('), `Unbound contract missing inbox/tasks or @project(:\n${text}`)
    },
  })

  registry.add({
    id: 't1-f18-04',
    tier: 1,
    feature: 18,
    name: 'platformContract(vault, "chief") & roleInstructions("chief", vault) document project_dispatch, folding & drill-down',
    tags: ['phase2', 'm2', 'f18', 'prompts'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      const promptMod = await dsh.importAgentRuntimeModule('agents/runtime/platform-prompt.mjs')
      const contract = promptMod.platformContract(env.vaultDir, 'chief')
      const roleInstr = promptMod.roleInstructions('chief', env.vaultDir)
      const combined = `${contract}\n${roleInstr}`
      assert.ok(combined.includes('project_dispatch'), `Chief contract missing project_dispatch:\n${combined}`)
      assert.ok(/project_sessions|session_outline|session_read|session_grep/.test(combined), 'Chief contract missing drill-down tools')
      assert.ok(/托管|折叠|managed|folded/i.test(combined), 'Chief contract missing managed project folding explanation')
    },
  })

  registry.add({
    id: 't1-f18-05',
    tier: 1,
    feature: 18,
    name: 'platformContract(vault, "reporter") & buildReportWorkerPrompt document [托管折叠] vs [纯目录项目 · 不折叠]',
    tags: ['phase2', 'm2', 'm3', 'f18', 'prompts'],
    async run({ makeEnv, dsh, assert, rootDir }) {
      const env = await makeEnv({ devices: 0 })
      const promptMod = await dsh.importAgentRuntimeModule('agents/runtime/platform-prompt.mjs')
      const repContract = promptMod.platformContract(env.vaultDir, 'reporter')
      assert.ok(/托管折叠|纯目录项目|折叠|managed/i.test(repContract), `Reporter contract missing folding rules:\n${repContract}`)
      assert.ok(/session_outline|session_read|session_grep/.test(repContract), 'Reporter contract missing drill-down tools')

      const promptsMod = await import(join(rootDir, 'server/core/dist/reports/prompts.js'))
      const workerPrompt = await promptsMod.buildReportWorkerPrompt({
        db: env.db,
        runId: 'rpt_p',
        reportKind: 'daily_digest',
        date: '2026-11-29',
        timezone: 'UTC',
        periodKey: '2026-11-29',
        targetDocPath: 'journal/2026/11/2026-11-29',
      })
      assert.ok(/托管折叠|纯目录项目|折叠/i.test(workerPrompt), `buildReportWorkerPrompt missing project folding rules`)
      assert.ok(/session_outline|session_read|session_grep/.test(workerPrompt), `buildReportWorkerPrompt missing drill-down guidance`)
    },
  })

  // ── Feature 19: Desktop Chat left sidebar (项目 section) ──────────────────────────────────────────────
  registry.add({
    id: 't1-f19-01',
    tier: 1,
    feature: 19,
    name: 'Desktop Chat sidebar renders Agent section (no Project Bots) and 项目 section with 2 header buttons',
    tags: ['phase3', 'm4', 'f19', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const { project: pManaged } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/aa', name: 'AnywhereAI' })
      await enableProjectBot(env.http, assert, pManaged, { docMode: 'none', botName: 'AnywhereAI 管家' })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/blog', name: 'PersonalBlog' })
      await env.device.upsertSession('ses_free', { cwd: '/work/free', title: 'Free Session' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', theme: 'dark', hash: '#/chat' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const nav = active.locator('nav.chat-list')
      await nav.waitFor({ timeout: 10_000 })

      const agentSection = nav.locator('.chat-agent-section')
      const agentText = await agentSection.innerText()
      assert.ok(agentText.includes('Anywhere') && agentText.includes('MacBook'))
      assert.ok(!agentText.includes('AnywhereAI 管家'), `Project Bot must NOT duplicate in Agent section:\n${agentText}`)

      const projSection = nav.locator('[data-testid="chat-project-section"], section:has-text("项目")').last()
      await projSection.waitFor({ timeout: 10_000 })
      const headerBtns = projSection.locator('> header button, > .chat-section-head button, > .chat-list-head button, > .chat-list-heading button')
      const btnCount = await headerBtns.count()
      assert.equal(btnCount, 2, `Expected exact 2 icon buttons (ListFilter + FolderPlus) in 项目 header, got ${btnCount}`)

      const navText = await nav.innerText()
      assert.ok(navText.includes('AnywhereAI') && navText.includes('PersonalBlog'))
      assert.ok(navText.includes('其他会话') && navText.includes('Free Session'))

      const projRowCheck = await nav.evaluate(() => {
        const rows = [...document.querySelectorAll('.page-slot[data-active="on"] nav.chat-list [data-project-row], .page-slot[data-active="on"] nav.chat-list .chat-project-row, .page-slot[data-active="on"] nav.chat-list .chat-proj-row')]
        return {
          count: rows.length,
          hasChevron: rows.some((r) => r.querySelector('.lucide-chevron-right, .lucide-chevron-down')),
        }
      })
      assert.ok(projRowCheck.count >= 2, `Expected >=2 project rows, got ${projRowCheck.count}`)
      assert.equal(projRowCheck.hasChevron, false, 'Project rows must not show chevron arrows')

      await uiAudit.auditDesignChecklist(pageWrap, { checkNoise: true })
    },
  })

  registry.add({
    id: 't1-f19-02',
    tier: 1,
    feature: 19,
    name: 'Project row toggles expand/collapse; collapsed penetrates [N] terracotta badge, spinner & count',
    tags: ['phase3', 'm4', 'f19', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      const { project: pWait } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/pw', name: 'ProjWait' })
      await enableProjectBot(env.http, assert, pWait, { docMode: 'none' })
      await seedApprovalSession(env, env.device, 'ses_pw1', { cwd: '/work/pw', title: 'Wait Child' })

      const { project: pRun } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/pr', name: 'ProjRun' })
      await enableProjectBot(env.http, assert, pRun, { docMode: 'none' })
      await env.device.upsertSession('ses_pr1', { cwd: '/work/pr', state: 'running', title: 'Run Child' })
      await env.device.appendEvents('ses_pr1', [env.ev('ses_pr1', 'turn_started', 1)])

      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/pi', name: 'ProjIdle' })
      await env.device.upsertSession('ses_pi1', { cwd: '/work/pi', state: 'idle', title: 'Idle 1' })
      await env.device.upsertSession('ses_pi2', { cwd: '/work/pi', state: 'idle', title: 'Idle 2' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      const nav = pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list')
      const waitRow = nav.getByRole('button', { name: /ProjWait/i }).first()
      const runRow = nav.getByRole('button', { name: /ProjRun/i }).first()
      const idleRow = nav.getByRole('button', { name: /ProjIdle/i }).first()
      await waitRow.waitFor({ timeout: 10_000 })

      // Ensure collapsed if expanded by default
      for (const r of [waitRow, runRow, idleRow]) {
        if ((await r.getAttribute('aria-expanded')) === 'true') await r.click()
      }
      await pageWrap.page.mouse.move(0, 0)
      await idleRow.evaluate((el) => el instanceof HTMLElement && el.blur())

      const waitText = await waitRow.innerText()
      assert.ok(waitText.includes('1'), `Collapsed ProjWait should display waiting badge 1: ${waitText}`)
      const hasWaitBadge = await waitRow.evaluate((el) => {
        const nodes = [el, ...el.querySelectorAll('*')]
        return nodes.some((n) => {
          const cls = typeof n.className === 'string' ? n.className : ''
          const s = getComputedStyle(n)
          const isTerra = /217,\s*119,\s*87|224,\s*131,\s*100|179,\s*87,\s*57|247,\s*235,\s*230/.test(`${s.backgroundColor} ${s.color}`)
          const hasClass = /pending|wait|alert|terra|badge/i.test(cls)
          const hasRole = /status|alert/i.test(n.getAttribute('role') || '') || /待确认|waiting|approval/i.test(n.getAttribute('aria-label') || '')
          return (isTerra || hasClass || hasRole) && /\b1\b/.test(n.textContent || '')
        })
      })
      assert.ok(hasWaitBadge, `Collapsed ProjWait should display terracotta/waiting badge styling/role for 1: ${waitText}`)
      const idleText = await idleRow.innerText()
      assert.ok(idleText.includes('2'), `Collapsed ProjIdle should display count 2: ${idleText}`)
      const runSvgCount = await runRow.locator('svg').count()
      const hasSpinner = (await runRow.locator('.cx-spin, [class*="spin"], [aria-label*="运行"], [aria-label*="running" i]').count()) > 0
      assert.ok(runSvgCount >= 2 || hasSpinner, `Collapsed ProjRun should render spinner icon (svgs=${runSvgCount})`)

      // Expand ProjWait
      await waitRow.click()
      assert.equal(await waitRow.getAttribute('aria-expanded'), 'true')
      const navText = await nav.innerText()
      assert.ok(navText.includes('项目管家') || navText.includes('管家'))
      assert.ok(navText.includes('Wait Child'))
      const childRow = nav.locator('li, button, .chat-item', { hasText: 'Wait Child' }).first()
      await childRow.waitFor({ timeout: 5_000 })
      const childPl = await childRow.evaluate((el) => {
        const inner = el.querySelector('button, a')
        const childrenWrap = el.closest('.chat-proj-children')
        const wrapPl = childrenWrap ? parseFloat(getComputedStyle(childrenWrap).paddingLeft) || 0 : 0
        return wrapPl + Math.max(
          parseFloat(getComputedStyle(el).paddingLeft) || 0,
          inner ? parseFloat(getComputedStyle(inner).paddingLeft) || 0 : 0,
        )
      })
      const waitBox = await waitRow.boundingBox()
      const childBox = await childRow.boundingBox()
      const visualOffset = (waitBox && childBox) ? (childBox.x - waitBox.x) : 0
      assert.ok(childPl >= 20 || visualOffset >= 14, `Expanded child row must have indentation >= 20px (got ${childPl}px, visual offset=${visualOffset}px)`)
    },
  })

  registry.add({
    id: 't1-f19-03',
    tier: 1,
    feature: 19,
    name: 'Project row hover reveals + (quick new locked to project device/root) and ⋯ project menu',
    tags: ['phase3', 'm4', 'f19', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'MacBook' },
          { name: 'GPU-Box', agents: makeCliOnlyAgents('agent-gpu', 'Codex-GPU') },
        ],
        browser: true,
      })
      const [dev1, dev2] = env.devices
      const rootPath = join(env.workspaceDir, 'alpha')
      const { project } = await createProject(env.http, assert, { deviceId: dev1.deviceId, rootPath, name: 'Alpha' })
      await enableProjectBot(env.http, assert, project, { docMode: 'none' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      const nav = pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list')
      const rowGroup = nav.locator('[data-project="' + project.id + '"].chat-proj-item, [data-project-id="' + project.id + '"], .chat-project-group', { hasText: 'Alpha' }).first()
      await rowGroup.waitFor({ timeout: 10_000 })
      await rowGroup.hover()

      const addBtn = rowGroup.getByRole('button', { name: /新建|新会话|New/i }).first()
      await addBtn.click()
      // If agent picker opens, pick Claude Code
      const pickerOption = pageWrap.page.locator('[role="menu"], [role="dialog"]').getByRole('button', { name: /Claude Code/i }).first()
      if (await pickerOption.isVisible().catch(() => false)) {
        await pickerOption.click()
      }
      const draft = pageWrap.page.locator('.page-slot[data-active="on"] .chat-draft')
      await draft.waitFor({ timeout: 10_000 })
      const draftText = await draft.innerText()
      assert.ok(draftText.includes('Alpha') && draftText.includes('MacBook'), `DraftSession must lock to Alpha on MacBook: ${draftText}`)
      const draftTrigger = draft.locator('.aa-workspace-bar button.aa-project-trigger')
      if (await draftTrigger.isVisible().catch(() => false)) {
        assert.ok((await draftTrigger.innerText()).toLowerCase().includes('alpha'))
      }
      await draft.locator('.chat-input').fill('Start work in Alpha')
      await draft.locator('.chat-input').press('Enter')
      await env.waitFor(() => dev1.calls.sessionOpen.some((c) => c.cwd === rootPath), 'Quick-new locked to Alpha rootPath')
      assert.equal(dev2.calls.sessionOpen.length, 0)

      await rowGroup.hover()
      const moreBtn = rowGroup.getByRole('button', { name: /更多|菜单|More|Actions/i }).first()
      await moreBtn.click()
      const menuText = await pageWrap.page.locator('[role="menu"], [role="dialog"]').last().innerText()
      assert.ok(/新建|设置|重命名|归档|Archive|Settings/i.test(menuText), `Expected project menu actions, got:\n${menuText}`)
    },
  })

  registry.add({
    id: 't1-f19-04',
    tier: 1,
    feature: 19,
    name: 'ListFilter popover switches grouping (按项目/全部/按 Agent), status filter & opens 导入外部会话',
    tags: ['phase3', 'm4', 'f19', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/act', name: 'ActiveProj' })
      await env.device.upsertSession('ses_act', { cwd: '/work/act', title: 'Active Child' })
      await env.device.upsertSession('ses_arch', { cwd: '/work/act', title: 'Archived Child', state: 'archived' })
      await env.device.upsertSession('ses_free', { cwd: '/work/free', title: 'Free One' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      const nav = pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list')
      const filterBtn = nav.getByRole('button', { name: /视图|筛选|过滤|会话列表设置|Filter|View|list options/i }).first()
      await filterBtn.waitFor({ timeout: 10_000 })

      await filterBtn.click()
      await pageWrap.page.getByRole('menuitemradio', { name: /^全部（按时间）$|^All \(by time\)$/i }).click()
      assert.ok((await nav.innerText()).includes('全部会话'))

      await filterBtn.click()
      await pageWrap.page.getByRole('menuitemradio', { name: /按 Agent/i }).click()
      assert.ok((await nav.innerText()).includes('按 Agent'))

      await filterBtn.click()
      await pageWrap.page.getByRole('menuitemradio', { name: /按项目/i }).click()
      await filterBtn.click()
      await pageWrap.page.getByRole('menuitemradio', { name: /已归档/i }).click()
      const activeProjRow = nav.getByRole('button', { name: /ActiveProj/i }).first()
      await activeProjRow.waitFor({ timeout: 5_000 })
      if ((await activeProjRow.getAttribute('aria-expanded')) !== 'true') {
        await activeProjRow.click()
      }
      const archNavText = await nav.innerText()
      assert.ok(archNavText.includes('Archived Child'))

      await filterBtn.click()
      await pageWrap.page.getByRole('button', { name: /导入外部会话/i }).click()
      await pageWrap.page.locator('[role="dialog"]').waitFor({ timeout: 10_000 })
    },
  })

  registry.add({
    id: 't1-f19-05',
    tier: 1,
    feature: 19,
    name: 'Pinned section appears only when pinned sessions exist, and 其他会话 hides when zero standalone sessions',
    tags: ['phase3', 'm4', 'f19', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/solo', name: 'SoloProj' })
      await env.device.upsertSession('ses_in_proj', { cwd: '/work/solo', title: 'Solo Child' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      const nav = pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list')
      await nav.waitFor({ timeout: 10_000 })

      const initialText = await nav.innerText()
      assert.ok(initialText.includes('SoloProj'))
      assert.ok(!initialText.includes('置顶'), 'Pinned section should hide when 0 pinned sessions')
      assert.ok(!initialText.includes('其他会话'), '其他会话 should hide when 0 standalone sessions')

      const childRow = nav.locator('li, button, .chat-item', { hasText: 'Solo Child' }).first()
      await childRow.hover()
      const pinBtn = childRow.getByRole('button', { name: /置顶|固定|Pin/i }).first()
      await pinBtn.click()

      await pageWrap.page.waitForFunction(
        () => document.querySelector('.page-slot[data-active="on"] nav.chat-list')?.innerText?.includes('置顶'),
        null,
        { timeout: 10_000 },
      )
    },
  })

  // ── Feature 20: Desktop main panes & Inspector perspectives ───────────────────────────────────────────
  registry.add({
    id: 't1-f20-01',
    tier: 1,
    feature: 20,
    name: 'Project Bot view renders 36-42px 1-line context bar, Anywhere 派单 receipt, routing & purple Vault receipt',
    tags: ['phase3', 'm4', 'f20', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      await seedProjectDoc(env, 'projects/anywhere-ai', 'AnywhereAI')
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/anywhere-ai',
        docPath: 'projects/anywhere-ai',
        name: 'AnywhereAI',
      })
      const managed = await enableProjectBot(env.http, assert, project, { botName: 'AnywhereAI 管家' })
      await env.device.upsertSession('ses_child', { cwd: '/work/anywhere-ai', title: 'Child Task' })

      const docCommit = await env.commitDoc(
        'projects/anywhere-ai',
        [
          '---',
          'type: project',
          'created: 2026-11-29',
          'status: active',
          'summary: AnywhereAI',
          '---',
          '# AnywhereAI',
          '',
          '## 目标',
          'Deliver Project Mechanism.',
          '',
          '## 下一步',
          '1. Updated by Bot.',
          '',
          '## 待办',
          '- [ ] existing item',
          '',
          '## 近期日志',
          '- Updated by Bot',
          '',
        ].join('\n'),
      )
      await env.device.appendEvents(managed.botSessionId, [
        env.ev(managed.botSessionId, 'message', 1, { id: 'm_c1', role: 'user', from: 'chief', text: 'Implement routing', receivedAt: Date.now() }),
        env.ev(managed.botSessionId, 'tool_call_started', 2, { callId: 'call_route', tool: 'agent_send', input: JSON.stringify({ session: 'ses_child' }), receivedAt: Date.now() + 1 }),
        env.ev(managed.botSessionId, 'tool_call_ended', 3, { callId: 'call_route', result: 'ok', content: [{ type: 'text', text: JSON.stringify({ ok: true, session_id: 'ses_child' }) }], receivedAt: Date.now() + 2 }),
        env.ev(managed.botSessionId, 'doc_written', 4, { path: 'projects/anywhere-ai', revision: 2, changesetId: docCommit.changeset_id ?? docCommit.changesetId, change: 'update', receivedAt: Date.now() + 3 }),
      ])

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: `#/chat/${managed.botSessionId}` })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const ctxBar = active.locator('[data-testid="project-bot-context-bar"], .project-bot-bar, .chat-ctx-bar, .chat-conv-head').first()
      await ctxBar.waitFor({ timeout: 10_000 })

      const box = await ctxBar.boundingBox()
      assert.ok(box && box.height >= 34 && box.height <= 46, `Expected 36-42px context bar height, got ${box?.height}`)
      const barText = await ctxBar.innerText()
      assert.ok(barText.includes('AnywhereAI 管家') && barText.includes('projects/anywhere-ai'))
      assert.ok(barText.includes('新建会话'))

      const mainText = await active.locator('.chat-conv').innerText()
      assert.ok(mainText.includes('Anywhere 派单') || mainText.includes('Implement routing'))
      assert.ok(mainText.includes('projects/anywhere-ai'))
      assert.ok(mainText.includes('撤销') || mainText.includes('Undo'))
    },
  })

  registry.add({
    id: 't1-f20-02',
    tier: 1,
    feature: 20,
    name: 'Project Bot Inspector renders exactly 2 Tabs (项目会话 & 治理与边界), summary preview & filters',
    tags: ['phase3', 'm4', 'f20', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/ins', name: 'InsProj' })
      const managed = await enableProjectBot(env.http, assert, project, { docMode: 'none' })
      await env.http.patch(`/api/v1/projects/${project.id}`, {
        statusSummary: 'MCP registry in progress',
        routingHint: 'UI -> Claude',
      })
      await env.device.upsertSession('ses_run', { cwd: '/work/ins', state: 'running', title: 'Running Child' })
      await seedApprovalSession(env, env.device, 'ses_wait', { cwd: '/work/ins', title: 'Waiting Child' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: `#/chat/${managed.botSessionId}` })
      const inspToggle = pageWrap.page.getByRole('button', { name: /检查器|Inspector/i }).first()
      await inspToggle.waitFor({ timeout: 10_000 })
      if ((await inspToggle.getAttribute('aria-expanded')) !== 'true') await inspToggle.click()
      const inspector = pageWrap.page.locator('.page-slot[data-active="on"] aside[data-testid="project-inspector"], .page-slot[data-active="on"] aside[data-testid="inspector"]').first()
      await inspector.waitFor({ timeout: 10_000 })

      const tabs = pageWrap.page.locator('.topstrip .strip-panel-tabs [role="tab"]')
      assert.equal(await tabs.count(), 2, 'Project Bot Inspector must render exactly 2 tabs')
      const tab1Text = await tabs.nth(0).innerText()
      const tab2Text = await tabs.nth(1).innerText()
      assert.ok(tab1Text.includes('项目会话') && tab2Text.includes('治理与边界'))

      const insText1 = await inspector.innerText()
      assert.ok(insText1.includes('对外折叠摘要') && insText1.includes('MCP registry in progress'))
      await inspector.getByRole('button', { name: /待确认/i }).click()
      const filteredText = await inspector.innerText()
      assert.ok(filteredText.includes('Waiting Child') && !filteredText.includes('Running Child'))

      await tabs.nth(1).click()
      const insText2 = await inspector.innerText()
      assert.ok(insText2.includes('UI -> Claude') && insText2.includes('/work/ins'))
    },
  })

  registry.add({
    id: 't1-f20-03',
    tier: 1,
    feature: 20,
    name: 'Project child session view renders 📁 Project › breadcrumb, 返回项目管家, pre-filled WorkspaceControl & 5-Tab Inspector',
    tags: ['phase3', 'm4', 'f20', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      const rootPath = join(env.workspaceDir, 'alpha')
      const { project } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath, name: 'Alpha' })
      const managed = await enableProjectBot(env.http, assert, project, { docMode: 'none' })
      await env.device.upsertSession('ses_c1', { cwd: rootPath, agentId: 'agent-1', title: 'Alpha Child' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat/ses_c1' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const head = active.locator('.chat-ctx-bar, .chat-conv-head, header').first()
      await head.waitFor({ timeout: 10_000 })
      const headText = await head.innerText()
      assert.ok(headText.includes('Alpha') && headText.includes('Alpha Child'))

      const trigger = active.locator('.aa-workspace-bar button.aa-project-trigger')
      await trigger.waitFor({ timeout: 10_000 })
      assert.ok((await trigger.innerText()).includes('alpha'))

      const inspToggle = pageWrap.page.getByRole('button', { name: /检查器|Inspector/i }).first()
      await inspToggle.waitFor({ timeout: 10_000 })
      if ((await inspToggle.getAttribute('aria-expanded')) !== 'true') await inspToggle.click()
      await active.locator('aside[data-testid="inspector"]').waitFor({ timeout: 10_000 })
      const inspectorTabs = pageWrap.page.locator('.topstrip .strip-panel-tabs [role="tab"]')
      assert.equal(await inspectorTabs.count(), 5, 'Child dev session must show 5 Dev Inspector tabs')

      const backBtn = active.getByRole('button', { name: /返回项目管家/i })
      await backBtn.click()
      await pageWrap.page.waitForFunction(
        (botSes) => window.location.hash.includes(botSes),
        managed.botSessionId,
        { timeout: 10_000 },
      )
    },
  })

  registry.add({
    id: 't1-f20-04',
    tier: 1,
    feature: 20,
    name: 'Plain project child session view shows muted plain-project badge (no 返回项目管家) & keeps 5-Tab Inspector',
    tags: ['phase3', 'm4', 'f20', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      const rootPath = join(env.workspaceDir, 'blog')
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath, name: 'Blog' })
      await env.device.upsertSession('ses_blog', { cwd: rootPath, agentId: 'agent-1', title: 'Blog Post' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat/ses_blog' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const head = active.locator('.chat-ctx-bar, .chat-conv-head').first()
      await head.waitFor({ timeout: 10_000 })
      const text = await head.innerText()
      assert.ok(text.includes('Blog') && /纯目录项目|Plain directory/i.test(text))
      assert.equal(await active.getByRole('button', { name: /返回项目管家/i }).count(), 0)
      const inspToggle = pageWrap.page.getByRole('button', { name: /检查器|Inspector/i }).first()
      await inspToggle.waitFor({ timeout: 10_000 })
      if ((await inspToggle.getAttribute('aria-expanded')) !== 'true') await inspToggle.click()
      await active.locator('aside[data-testid="inspector"]').waitFor({ timeout: 10_000 })
      assert.equal(await pageWrap.page.locator('.topstrip .strip-panel-tabs [role="tab"]').count(), 5)
    },
  })

  registry.add({
    id: 't1-f20-05',
    tier: 1,
    feature: 20,
    name: 'Anywhere global view renders collapsible 2-hop dispatch receipt for managed vs 1-hop for plain project',
    tags: ['phase3', 'm4', 'f20', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: 1, browser: true })
      const { project: pAlpha } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/alpha', name: 'Alpha' })
      const managed = await enableProjectBot(env.http, assert, pAlpha, { docMode: 'none', botName: 'Alpha 管家' })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/blog', name: 'Blog' })
      await env.device.upsertSession('ses_c1', { cwd: '/work/alpha', title: 'Alpha Sub' })
      await env.device.upsertSession('ses_blog', { cwd: '/work/blog', title: 'Blog Sub' })

      await env.device.upsertSession('ses_chief', { agentId: 'chief', title: 'Anywhere' })
      await env.device.appendEvents('ses_chief', [
        env.ev('ses_chief', 'tool_call_started', 1, { callId: 'c_pd', tool: 'project_dispatch', input: JSON.stringify({ project: pAlpha.id, goal: 'Build API' }), receivedAt: Date.now() }),
        env.ev('ses_chief', 'tool_call_ended', 2, {
          callId: 'c_pd',
          result: 'ok',
          content: [{ type: 'text', text: JSON.stringify({ ok: true, project_id: pAlpha.id, project_name: 'Alpha', bot_agent_id: managed.botAgentId, bot_session_id: managed.botSessionId, child_sessions: ['ses_c1'] }) }],
          receivedAt: Date.now() + 1,
        }),
        env.ev('ses_chief', 'tool_call_started', 3, { callId: 'c_as', tool: 'agent_send', input: JSON.stringify({ session: 'ses_blog', message: 'Write post' }), receivedAt: Date.now() + 2 }),
        env.ev('ses_chief', 'tool_call_ended', 4, { callId: 'c_as', result: 'ok', content: [{ type: 'text', text: JSON.stringify({ ok: true, session_id: 'ses_blog' }) }], receivedAt: Date.now() + 3 }),
      ])

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat/ses_chief' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const conv = active.locator('.chat-conv')
      await conv.waitFor({ timeout: 10_000 })

      const toggleBtn = conv.getByRole('button', { name: /Alpha|展开|折叠|2 跳/i }).first()
      await toggleBtn.waitFor({ timeout: 10_000 })
      const convText = await conv.innerText()
      assert.ok(convText.includes('Alpha') && convText.includes('Blog'))
      const expandedBefore = await toggleBtn.getAttribute('aria-expanded')
      const childBefore = await conv.evaluate((el) => el.innerText.includes('ses_c1') || el.innerText.includes('Alpha Sub'))
      await toggleBtn.click()
      const expandedAfter = await toggleBtn.getAttribute('aria-expanded')
      const childAfter = await conv.evaluate((el) => el.innerText.includes('ses_c1') || el.innerText.includes('Alpha Sub'))
      assert.ok(
        (expandedBefore !== null && expandedAfter !== null && expandedBefore !== expandedAfter) || childBefore !== childAfter,
        `Expected 2-hop receipt toggle to change aria-expanded (${expandedBefore}->${expandedAfter}) or child visibility (${childBefore}->${childAfter})`,
      )
      await uiAudit.auditDesignChecklist(pageWrap, { checkNoise: true })
    },
  })

  // ── Feature 21: Create & Edit Project Modal (3-state Vault doc selector) ──────────────────────────────
  registry.add({
    id: 't1-f21-01',
    tier: 1,
    feature: 21,
    name: 'Create Modal Step 1: device switcher + recentProjects auto-fills name & renders green detection banner',
    tags: ['phase3', 'm4', 'f21', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'MacBook', recentProjects: ['/work/existing-app'] },
          { name: 'GPU-Server', agents: makeCliOnlyAgents('agent-gpu', 'Codex-GPU'), recentProjects: ['/gpu/exp1'] },
        ],
        browser: true,
      })
      const [dev1] = env.devices
      await dev1.upsertSession('ses_ex1', { cwd: '/work/existing-app', title: 'Existing Work' })
      await seedProjectDoc(env, 'projects/existing-app', 'existing-app')

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      const nav = pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list')
      await nav.getByRole('button', { name: /创建新项目|新建项目|New Project/i }).click()

      const dialog = pageWrap.page.locator('[role="dialog"]')
      await dialog.waitFor({ timeout: 10_000 })
      await dialog.getByRole('tab', { name: /MacBook/i }).click()
      await dialog.getByRole('button', { name: /\/work\/existing-app/i }).click()

      const nameVal = await dialog.getByLabel(/项目名称|Project name/i).inputValue()
      assert.equal(nameVal, 'existing-app')

      const dialogText = await dialog.innerText()
      assert.ok(dialogText.includes('1') && dialogText.includes('projects/existing-app'))

      await dialog.getByRole('tab', { name: /GPU-Server/i }).click()
      await dialog.getByRole('button', { name: /\/gpu\/exp1/i }).waitFor({ timeout: 10_000 })
      assert.ok((await dialog.innerText()).includes('/gpu/exp1'))
    },
  })

  registry.add({
    id: 't1-f21-02',
    tier: 1,
    feature: 21,
    name: 'Create Modal Step 2: Bot toggle ON with matched Vault doc auto-selects existing mode & creates Managed Project',
    tags: ['phase3', 'm4', 'f21', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [{ name: 'MacBook', recentProjects: ['/work/matched-repo'] }],
        browser: true,
      })
      await seedProjectDoc(env, 'projects/matched-repo', 'matched-repo')

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      await pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list').getByRole('button', { name: /创建新项目|新建项目|New Project/i }).click()

      const dialog = pageWrap.page.locator('[role="dialog"]')
      await dialog.waitFor({ timeout: 10_000 })
      await dialog.getByRole('button', { name: /\/work\/matched-repo/i }).click()
      const botSwitch = dialog.getByRole('switch').first()
      if ((await botSwitch.getAttribute('aria-checked')) !== 'true') await botSwitch.click()

      const existingBtn = dialog.getByRole('radio', { name: /关联已有文档/i })
      assert.equal(await existingBtn.getAttribute('aria-checked'), 'true')
      assert.ok((await dialog.innerText()).includes('projects/matched-repo'))

      await dialog.getByRole('button', { name: /创建项目|Create.*project/i }).click()
      await dialog.waitFor({ state: 'detached', timeout: 10_000 })

      const listRes = await env.http.get('/api/v1/projects')
      const created = (listRes.body.projects ?? []).find((p) => p.rootPath === '/work/matched-repo')
      assert.ok(created && created.botAgentId && created.docPath === 'projects/matched-repo')
    },
  })

  registry.add({
    id: 't1-f21-03',
    tier: 1,
    feature: 21,
    name: 'Create Modal Step 2: Bot toggle ON without matched doc auto-selects create_template & creates projects/<slug>.md',
    tags: ['phase3', 'm4', 'f21', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [{ name: 'MacBook', recentProjects: ['/work/fresh-repo'] }],
        browser: true,
      })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      await pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list').getByRole('button', { name: /创建新项目|新建项目|New Project/i }).click()

      const dialog = pageWrap.page.locator('[role="dialog"]')
      await dialog.waitFor({ timeout: 10_000 })
      await dialog.getByRole('button', { name: /\/work\/fresh-repo/i }).click()
      const botSwitch = dialog.getByRole('switch').first()
      if ((await botSwitch.getAttribute('aria-checked')) !== 'true') await botSwitch.click()

      const existingBtn = dialog.getByRole('radio', { name: /关联已有文档/i })
      const createTplBtn = dialog.getByRole('radio', { name: /按模板新建文档/i })
      assert.ok((await existingBtn.isDisabled()) || (await existingBtn.getAttribute('aria-disabled')) === 'true')
      assert.equal(await createTplBtn.getAttribute('aria-checked'), 'true')

      await dialog.getByRole('button', { name: /创建项目|Create.*project/i }).click()
      await dialog.waitFor({ state: 'detached', timeout: 10_000 })

      const docRes = await env.http.get('/api/v1/docs/projects/fresh-repo')
      assert.equal(docRes.status, 200, docRes.text)
      assert.ok(docRes.body.doc.body.includes('type: project'))
      const created = (await env.http.get('/api/v1/projects')).body.projects.find((p) => p.rootPath === '/work/fresh-repo')
      assert.ok(created && created.botAgentId && created.docPath === 'projects/fresh-repo')
    },
  })

  registry.add({
    id: 't1-f21-04',
    tier: 1,
    feature: 21,
    name: 'Create Modal Step 2: explicit 暂不关联文档 (none) shows dashed warning & creates unbound Managed Project',
    tags: ['phase3', 'm4', 'f21', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [{ name: 'MacBook', recentProjects: ['/work/unbound-repo'] }],
        browser: true,
      })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      await pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list').getByRole('button', { name: /创建新项目|新建项目|New Project/i }).click()

      const dialog = pageWrap.page.locator('[role="dialog"]')
      await dialog.waitFor({ timeout: 10_000 })
      await dialog.getByRole('button', { name: /\/work\/unbound-repo/i }).click()
      const botSwitch = dialog.getByRole('switch').first()
      if ((await botSwitch.getAttribute('aria-checked')) !== 'true') await botSwitch.click()

      await dialog.getByRole('radio', { name: /暂不关联文档/i }).click()
      const warnText = await dialog.innerText()
      assert.ok(/只追加|project_todo_add|inbox\/tasks|@project/i.test(warnText), `Expected unbound doc warning in:\n${warnText}`)

      await dialog.getByRole('button', { name: /创建项目|Create.*project/i }).click()
      await dialog.waitFor({ state: 'detached', timeout: 10_000 })

      const created = (await env.http.get('/api/v1/projects')).body.projects.find((p) => p.rootPath === '/work/unbound-repo')
      assert.ok(created && created.botAgentId && created.docPath === null)
    },
  })

  registry.add({
    id: 't1-f21-05',
    tier: 1,
    feature: 21,
    name: 'Step 2 OFF creates Plain Project, Step 3 Advanced collapsed by default, and Edit Modal upgrades Plain -> Managed',
    tags: ['phase3', 'm4', 'f21', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [{ name: 'MacBook', recentProjects: ['/work/plain-repo'] }],
        browser: true,
      })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/chat' })
      const nav = pageWrap.page.locator('.page-slot[data-active="on"] nav.chat-list')
      await nav.getByRole('button', { name: /创建新项目|新建项目|New Project/i }).click()

      const dialog = pageWrap.page.locator('[role="dialog"]')
      await dialog.waitFor({ timeout: 10_000 })
      await dialog.getByRole('button', { name: /\/work\/plain-repo/i }).click()

      const advToggle = dialog.getByRole('button', { name: /更多治理选项|Advanced/i })
      assert.equal(await advToggle.getAttribute('aria-expanded'), 'false')

      const botSwitch = dialog.getByRole('switch').first()
      if ((await botSwitch.getAttribute('aria-checked')) === 'true') await botSwitch.click()
      await dialog.getByRole('button', { name: /创建纯目录项目|创建项目|Create.*project/i }).click()
      await dialog.waitFor({ state: 'detached', timeout: 10_000 })

      let proj = (await env.http.get('/api/v1/projects')).body.projects.find((p) => p.rootPath === '/work/plain-repo')
      assert.ok(proj && proj.botAgentId === null)

      const rowGroup = nav.locator('[data-project="' + proj.id + '"].chat-proj-item, [data-project-id="' + proj.id + '"], .chat-project-group', { hasText: 'plain-repo' }).first()
      await rowGroup.hover()
      await rowGroup.getByRole('button', { name: /更多|菜单|More|Actions/i }).first().click()
      await pageWrap.page.locator('[role="menu"], [role="dialog"]').getByRole('menuitem', { name: /项目与管家设置|启用项目管家/i }).first().click()

      await dialog.waitFor({ timeout: 10_000 })
      const editBotSwitch = dialog.getByRole('switch').first()
      if ((await editBotSwitch.getAttribute('aria-checked')) !== 'true') await editBotSwitch.click()
      await dialog.getByRole('button', { name: /更多治理选项|Advanced/i }).click()
      await dialog.getByRole('radio', { name: /每次审批|ask_all|Ask every time/i }).click()
      await dialog.getByLabel(/路由指引|路由提示|routing/i).fill('Prefer Claude for docs')
      await dialog.getByRole('button', { name: /保存|Save/i }).click()
      await dialog.waitFor({ state: 'detached', timeout: 10_000 })

      proj = (await env.http.get(`/api/v1/projects/${proj.id}`)).body.project
      assert.ok(proj.botAgentId !== null)
      assert.equal(proj.autonomyMode, 'ask_all')
      assert.equal(proj.routingHint, 'Prefer Claude for docs')
    },
  })

  // ── Feature 22: Ecosystem UI (Docs, Today, Inbox, Console, ⌘K, zh/en i18n) ────────────────────────────
  registry.add({
    id: 't1-f22-01',
    tier: 1,
    feature: 22,
    name: 'Docs projects/*.md shows top project binding bar + right sidebar & jumps to Project Bot / New Session',
    tags: ['phase3', 'm5', 'f22', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      await seedProjectDoc(env, 'projects/alpha', 'Alpha')
      await seedProjectDoc(env, 'projects/beta', 'Beta')
      const { project: alpha } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        docPath: 'projects/alpha',
        name: 'Alpha',
      })
      const managedAlpha = await enableProjectBot(env.http, assert, alpha, { docMode: 'existing', docPath: 'projects/alpha' })
      await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/beta',
        docPath: 'projects/beta',
        name: 'Beta',
      })
      await env.device.upsertSession('ses_a1', { cwd: '/work/alpha', title: 'Alpha S1' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/docs/projects/alpha' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const openBotBtn = active.getByRole('button', { name: /打开项目管家|打开管家|Open Keeper|Open Project Bot/i })
      await openBotBtn.waitFor({ timeout: 10_000 })

      const activeText = await active.innerText()
      assert.ok(activeText.includes('Alpha') && activeText.includes('MacBook') && activeText.includes('/work/alpha'))
      assert.ok(activeText.includes('管家可读写本文档') || activeText.includes('Alpha S1'))

      await openBotBtn.click()
      await pageWrap.page.waitForFunction((sid) => window.location.hash.includes(sid), managedAlpha.botSessionId, { timeout: 10_000 })

      await pageWrap.page.evaluate(() => { window.location.hash = '#/docs/projects/beta' })
      const betaActive = pageWrap.page.locator('.page-slot[data-active="on"]')
      await betaActive.getByRole('button', { name: /新建项目会话|启用管家/i }).first().waitFor({ timeout: 10_000 })
    },
  })

  registry.add({
    id: 't1-f22-02',
    tier: 1,
    feature: 22,
    name: 'Today 项目推进 widget shows live managed status_summary, waiting count, plain latest session & jumps',
    tags: ['phase3', 'm5', 'f22', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const { project: alpha } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/alpha', name: 'Alpha' })
      const managedAlpha = await enableProjectBot(env.http, assert, alpha, { docMode: 'none' })
      await env.http.patch(`/api/v1/projects/${alpha.id}`, { statusSummary: 'PR #42 awaiting review' })
      await seedApprovalSession(env, env.device, 'ses_wait_a', { cwd: '/work/alpha', title: 'Alpha Gate' })

      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/beta', name: 'Beta' })
      await env.device.upsertSession('ses_beta_1', { cwd: '/work/beta', title: 'Refactor blog CSS' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/today' })
      const widget = pageWrap.page.locator('.page-slot[data-active="on"] [data-widget="projects"]')
      await widget.waitFor({ timeout: 10_000 })
      const wText = await widget.innerText()
      assert.ok(wText.includes('Alpha') && wText.includes('找管家'))
      assert.ok(wText.includes('Beta') && wText.includes('看会话'))
      const alphaRowTitle = await widget.locator('.wb-proj-row-main', { hasText: 'Alpha' }).first().getAttribute('title')
      assert.equal(alphaRowTitle, 'PR #42 awaiting review')

      await widget.getByRole('button', { name: /找管家/i }).first().click()
      await pageWrap.page.waitForFunction((sid) => window.location.hash.includes(sid), managedAlpha.botSessionId, { timeout: 10_000 })
    },
  })

  registry.add({
    id: 't1-f22-03',
    tier: 1,
    feature: 22,
    name: 'Inbox shows penetrated waiting_user approval & SessionConfirmCard alongside project_bot ProposalCard',
    tags: ['phase3', 'm5', 'f22', 'ui'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const rootPath = join(env.workspaceDir, 'alpha')
      const { project: alpha } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath, name: 'Alpha' })
      const managed = await enableProjectBot(env.http, assert, alpha, { docMode: 'none', botName: 'Alpha 管家' })
      await seedApprovalSession(env, env.device, 'ses_wait_inb', { cwd: rootPath, title: 'Alpha Approval Gate' })
      await seedPendingProposal(env, {
        id: 'prop_inb_22',
        candidateId: 'cand_inb_22',
        title: 'Ship Alpha telemetry',
        goal: 'Add metrics',
        doneWhen: ['Metrics exported'],
        target: { mode: 'project_bot', projectId: alpha.id, botAgentId: managed.botAgentId, deviceId: env.device.deviceId, cwd: rootPath, agentId: 'agent-1' },
        message: 'Add telemetry',
      })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/inbox' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const propRailBtn = active.locator('[id="live-inbox-prop:prop_inb_22"]')
      await propRailBtn.waitFor({ timeout: 10_000 })
      const initialText = await active.innerText()
      assert.ok(initialText.includes('Alpha Approval Gate'), `Expected Alpha Approval Gate in initial inbox view:\n${initialText}`)
      await propRailBtn.click()
      const stage = active.locator('.inbox-stage')
      await stage.waitFor({ timeout: 10_000 })
      const stageText = await stage.innerText()
      assert.ok(stageText.includes('Alpha 管家') && stageText.includes('Alpha'), `Expected Alpha 管家 & Alpha in stage:\n${stageText}`)
      await uiAudit.auditDesignChecklist(pageWrap)
    },
  })

  registry.add({
    id: 't1-f22-04',
    tier: 1,
    feature: 22,
    name: 'Console identifies Project Bots with 项目管家 · <项目名> role/label & shows scoped detail',
    tags: ['phase3', 'm5', 'f22', 'ui'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      await seedProjectDoc(env, 'projects/alpha', 'Alpha')
      const { project: alpha } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        docPath: 'projects/alpha',
        name: 'Alpha',
      })
      await enableProjectBot(env.http, assert, alpha, { docMode: 'existing', docPath: 'projects/alpha', botName: 'Alpha 管家' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'zh', hash: '#/console' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const row = active.locator('ul.console-list li, .console-row', { hasText: /项目管家\s*·\s*Alpha|Alpha 管家/i }).first()
      await row.waitFor({ timeout: 10_000 })
      assert.ok((await row.innerText()).includes('项目管家') && (await row.innerText()).includes('Alpha'))

      await row.click()
      const detailText = await active.innerText()
      assert.ok(detailText.includes('projects/alpha') && detailText.includes('MacBook'))
    },
  })

  registry.add({
    id: 't1-f22-05',
    tier: 1,
    feature: 22,
    name: 'Command Palette (⌘K) indexes & jumps directly to Projects, and ecosystem renders cleanly in English',
    tags: ['phase3', 'm5', 'f22', 'ui', 'i18n'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      await seedProjectDoc(env, 'projects/hyperion', 'Hyperion')
      const { project: hyperion } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/hyperion',
        slug: 'hyperion',
        docPath: 'projects/hyperion',
        name: 'Hyperion',
      })
      const managed = await enableProjectBot(env.http, assert, hyperion, { docMode: 'existing', docPath: 'projects/hyperion' })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/nebula', name: 'Nebula' })

      const pageWrap = await env.openAppPage({ viewport: { width: 1440, height: 900 }, lang: 'en', theme: 'light', hash: '#/today' })
      await uiAudit.auditThemeAndI18n(pageWrap.page, { theme: 'light', lang: 'en' })
      await assertNoRawI18nKeys(pageWrap.page, assert, 'body')

      await pageWrap.page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
      const dialog = pageWrap.page.locator('[role="dialog"]')
      if (!(await dialog.isVisible().catch(() => false))) {
        await pageWrap.page.locator('button.strip-search').click()
      }
      await dialog.waitFor({ timeout: 10_000 })
      await dialog.locator('input[role="combobox"]').fill('Hyperion')
      const projGroup = dialog.locator('[role="listbox"] [role="group"][aria-label*="Project" i], [role="listbox"] [role="group"][aria-label*="项目"]')
      await projGroup.waitFor({ timeout: 10_000 })
      const opt = projGroup.locator('[role="option"]', { hasText: 'Hyperion' }).first()
      await opt.waitFor({ timeout: 10_000 })
      await opt.click()

      await pageWrap.page.waitForFunction(
        (botSes) => window.location.hash.includes(botSes) || window.location.hash.includes('/chat/'),
        managed.botSessionId,
        { timeout: 10_000 },
      )
      await assertNoRawI18nKeys(pageWrap.page, assert, 'body')
    },
  })

  // ── Feature 23: Mobile iOS (<720px, 390x844) List & Push-Nav Project Detail ───────────────────────────
  registry.add({
    id: 't1-f23-01',
    tier: 1,
    feature: 23,
    name: 'Mobile List (390x844): FolderPlus button, avatar rail w/o Project Bots & 全部/项目/其他 filter',
    tags: ['phase3', 'm5', 'f23', 'mobile'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const { project: aa } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/aa', name: 'AnywhereAI' })
      await enableProjectBot(env.http, assert, aa, { docMode: 'none', botName: 'AnywhereAI 管家' })
      await seedApprovalSession(env, env.device, 'ses_aa_w', { cwd: '/work/aa', title: 'Wait Gate' })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/blog', name: 'Blog' })
      await env.device.upsertSession('ses_free', { cwd: '/work/free', title: 'Standalone Mobile' })

      const pageWrap = await env.openAppPage({ phone: true, viewport: { width: 390, height: 844 }, lang: 'zh', theme: 'light', hash: '#/chat' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      const list = active.locator('nav.ph-chat-list')
      await list.waitFor({ timeout: 10_000 })

      const newProjBtn = list.getByRole('button', { name: /创建新项目|新建项目|New Project/i })
      await newProjBtn.waitFor({ timeout: 10_000 })
      const box = await newProjBtn.boundingBox()
      assert.ok(box && box.width >= 43.5 && box.height >= 43.5, `Mobile FolderPlus tap target < 44px: ${JSON.stringify(box)}`)

      const railText = await list.locator('.ph-agents').innerText()
      assert.ok(railText.includes('Anywhere'))
      assert.ok(!railText.includes('AnywhereAI 管家'), `Avatar rail must exclude Project Bots:\n${railText}`)

      await list.locator('button, [role="tab"]', { hasText: /^项目/i }).first().click()
      const projListText = await list.locator('ul.ph-projects').innerText()
      assert.ok(projListText.includes('AnywhereAI') && projListText.includes('Blog') && !projListText.includes('Standalone Mobile'))

      await list.locator('button, [role="tab"]', { hasText: /^其他/i }).first().click()
      const otherText = await list.locator('ul.ph-sessions:not(.ph-projects)').innerText()
      assert.ok(otherText.includes('Standalone Mobile') && !otherText.includes('AnywhereAI'))

      await list.locator('button, [role="tab"]', { hasText: /^全部/i }).first().click()
    },
  })

  registry.add({
    id: 't1-f23-02',
    tier: 1,
    feature: 23,
    name: 'Mobile Managed Project Detail (Level 2): < 对话 back, pinned Bot card, child sessions & bottom 2-btn bar',
    tags: ['phase3', 'm5', 'f23', 'mobile'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const { project: aa } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/aa', name: 'AnywhereAI' })
      const managed = await enableProjectBot(env.http, assert, aa, { docMode: 'none', botName: 'AnywhereAI 管家' })
      await env.http.patch(`/api/v1/projects/${aa.id}`, { statusSummary: 'Fixing SSE race' })
      await env.device.upsertSession('ses_1', { cwd: '/work/aa', title: 'Child One' })
      await env.device.upsertSession('ses_2', { cwd: '/work/aa', title: 'Child Two' })

      const pageWrap = await env.openAppPage({ phone: true, viewport: { width: 390, height: 844 }, lang: 'zh', hash: '#/chat' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      await active.locator('nav.ph-chat-list').getByRole('button', { name: /AnywhereAI/i }).first().click()

      const push = active.locator('.ph-push')
      await push.waitFor({ timeout: 10_000 })
      const pushText = await push.innerText()
      assert.ok(pushText.includes('AnywhereAI 管家') && pushText.includes('Fixing SSE race'))
      assert.ok(pushText.includes('Child One') && pushText.includes('Child Two'))

      const botBtn = push.getByRole('button', { name: /找项目管家/i })
      const newBtn = push.getByRole('button', { name: /在此项目新建会话/i })
      await botBtn.waitFor({ timeout: 5_000 })
      await newBtn.waitFor({ timeout: 5_000 })
      assert.ok((await botBtn.boundingBox()).height >= 43.5)
      assert.ok((await newBtn.boundingBox()).height >= 43.5)

      await botBtn.click()
      await pageWrap.page.waitForFunction((sid) => window.location.hash.includes(sid), managed.botSessionId, { timeout: 10_000 })
      await active.getByRole('button', { name: /返回会话列表|对话|Chat|Back/i }).first().click()
    },
  })

  registry.add({
    id: 't1-f23-03',
    tier: 1,
    feature: 23,
    name: 'Mobile Plain Project Detail: subtle caption, child sessions, single primary button & ⋯ action sheet',
    tags: ['phase3', 'm5', 'f23', 'mobile'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/blog', name: 'Blog' })
      await env.device.upsertSession('ses_blog', { cwd: '/work/blog', title: 'Blog Draft' })

      const pageWrap = await env.openAppPage({ phone: true, viewport: { width: 390, height: 844 }, lang: 'zh', hash: '#/chat' })
      const active = pageWrap.page.locator('.page-slot[data-active="on"]')
      await active.locator('nav.ph-chat-list').getByRole('button', { name: /Blog/i }).first().click()

      const push = active.locator('.ph-push')
      await push.waitFor({ timeout: 10_000 })
      const pushText = await push.innerText()
      assert.ok(/纯目录项目|Plain directory/i.test(pushText) && pushText.includes('Blog Draft'))
      assert.equal(await push.getByRole('button', { name: /找项目管家/i }).count(), 0)
      const singleBtn = push.getByRole('button', { name: /在此项目新建会话/i })
      await singleBtn.waitFor({ timeout: 5_000 })
      assert.ok((await singleBtn.boundingBox()).height >= 43.5)

      await push.getByRole('button', { name: /更多|操作|More/i }).first().click()
      const sheet = pageWrap.page.locator('[role="dialog"]').last()
      await sheet.waitFor({ timeout: 10_000 })
      const sheetText = await sheet.innerText()
      assert.ok(/启用项目管家|新建执行会话|归档项目/i.test(sheetText))
    },
  })

  registry.add({
    id: 't1-f23-04',
    tier: 1,
    feature: 23,
    name: 'Mobile DESIGN.md §9 full audit in Dark Mode + zh across Level 1 List and Level 2 Project Detail',
    tags: ['phase3', 'm5', 'f23', 'mobile', 'design'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const { project: aa } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/aa', name: 'AnywhereAI' })
      await enableProjectBot(env.http, assert, aa, { docMode: 'none' })
      await seedApprovalSession(env, env.device, 'ses_aa_w', { cwd: '/work/aa', title: 'Gate' })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/blog', name: 'Blog' })
      await env.device.upsertSession('ses_free', { cwd: '/work/free', title: 'Free' })

      const pageWrap = await env.openAppPage({ phone: true, viewport: { width: 390, height: 844 }, lang: 'zh', theme: 'dark', hash: '#/chat' })
      await uiAudit.auditDesignChecklist(pageWrap, { phone: true, theme: 'dark', lang: 'zh' })

      await pageWrap.page.locator('.page-slot[data-active="on"] nav.ph-chat-list').getByRole('button', { name: /AnywhereAI/i }).first().click()
      await pageWrap.page.locator('.page-slot[data-active="on"] .ph-push').waitFor({ timeout: 10_000 })
      await uiAudit.auditDesignChecklist(pageWrap, { phone: true, theme: 'dark', lang: 'zh' })
    },
  })

  registry.add({
    id: 't1-f23-05',
    tier: 1,
    feature: 23,
    name: 'Mobile English (en) + Light Mode Level 1, Level 2 & Create Modal pass tap target, overflow & i18n audits',
    tags: ['phase3', 'm5', 'f23', 'mobile', 'i18n'],
    async run({ makeEnv, uiAudit, assert }) {
      const env = await makeEnv({ devices: [{ name: 'MacBook' }], browser: true })
      const { project: alpha } = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/alpha', name: 'Alpha' })
      await enableProjectBot(env.http, assert, alpha, { docMode: 'none' })
      await env.http.patch(`/api/v1/projects/${alpha.id}`, { statusSummary: 'Deploying registry' })
      await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/work/beta', name: 'Beta' })

      const pageWrap = await env.openAppPage({ phone: true, viewport: { width: 390, height: 844 }, lang: 'en', theme: 'light', hash: '#/chat' })
      await uiAudit.auditDesignChecklist(pageWrap, { phone: true, theme: 'light', lang: 'en' })
      await assertNoRawI18nKeys(pageWrap.page, assert, 'body')

      await pageWrap.page.locator('.page-slot[data-active="on"] nav.ph-chat-list').getByRole('button', { name: /Alpha/i }).first().click()
      await pageWrap.page.locator('.page-slot[data-active="on"] .ph-push').waitFor({ timeout: 10_000 })
      await uiAudit.auditDesignChecklist(pageWrap, { phone: true, theme: 'light', lang: 'en' })
      await assertNoRawI18nKeys(pageWrap.page, assert, 'body')

      await pageWrap.page.locator('.page-slot[data-active="on"] .ph-push').getByRole('button', { name: /Chat|Back/i }).first().click()
      await pageWrap.page.locator('.page-slot[data-active="on"] nav.ph-chat-list').getByRole('button', { name: /New Project/i }).click()
      await pageWrap.page.locator('[role="dialog"]').waitFor({ timeout: 10_000 })
      await uiAudit.auditDesignChecklist(pageWrap, { phone: true, theme: 'light', lang: 'en' })
      await assertNoRawI18nKeys(pageWrap.page, assert, '[role="dialog"]')
    },
  })
}
