import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_BOT_MCP_TOOLS, PROJECT_BOT_TOOLS } from '../../../packages/protocol/src/project.ts'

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

async function seedProjectDoc(env, path, title = 'Project Doc') {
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
    '',
    '## 近期日志',
    '- initial',
    '',
  ].join('\n')
  await env.commitDoc(path, body)
  return body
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

export function registerTests(registry) {
  // ── Feature 1: 0049_projects.sql projects table ───────────────────────────────────────────────────────
  registry.add({
    id: 't1-f01-01',
    tier: 1,
    feature: 1,
    name: '0049_projects.sql applied after 0047/0048 with all 22 columns',
    tags: ['phase1', 'm1', 'f01', 'db'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 0 })
      const migs = await env.db.query(`SELECT name FROM schema_migrations ORDER BY name`)
      const names = migs.rows.map((r) => r.name)
      const i47 = names.findIndex((n) => n.startsWith('0047_'))
      const i48 = names.findIndex((n) => n.startsWith('0048_'))
      const i49 = names.findIndex((n) => n.startsWith('0049_'))
      assert.ok(i47 >= 0, `Missing 0047 migration in schema_migrations: ${names.join(', ')}`)
      assert.ok(i48 > i47, `Missing/misordered 0048 migration in schema_migrations`)
      assert.ok(i49 > i48, `Missing 0049_projects migration after 0048 in schema_migrations`)

      const colsRes = await env.db.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='projects'`,
      )
      const cols = new Set(colsRes.rows.map((r) => r.column_name))
      const expectedCols = [
        'id', 'name', 'slug', 'description', 'status', 'device_id', 'root_path', 'doc_path',
        'bot_agent_id', 'bot_device_id', 'bot_session_id', 'default_agent_id', 'default_permission',
        'default_model', 'default_effort', 'routing_hint', 'autonomy_mode', 'status_summary',
        'status_meta', 'created_at', 'updated_at', 'archived_at',
      ]
      for (const c of expectedCols) {
        assert.ok(cols.has(c), `projects table missing column ${c}`)
      }
      assert.equal(cols.size, 22, `Expected 22 columns on projects, got ${cols.size}`)
    },
  })

  registry.add({
    id: 't1-f01-02',
    tier: 1,
    feature: 1,
    name: 'projects table column defaults match v2.1 specification',
    tags: ['phase1', 'm1', 'f01', 'db'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const devId = env.device.deviceId
      const now = Date.now()
      const res = await env.db.query(
        `INSERT INTO projects(id, name, slug, device_id, root_path, created_at, updated_at)
         VALUES ('prj_t1_def', 'Proj', 'proj-def', $1, '/w/p1', $2, $2) RETURNING *`,
        [devId, now],
      )
      const row = res.rows[0]
      assert.equal(row.status, 'active')
      assert.equal(row.description, '')
      assert.equal(row.default_permission, 'write')
      assert.equal(row.routing_hint, '')
      assert.equal(row.autonomy_mode, 'auto_low_risk')
      assert.equal(row.status_summary, '')
      assert.deepEqual(row.status_meta, {})
      assert.equal(row.doc_path, null)
      assert.equal(row.bot_agent_id, null)
      assert.equal(row.archived_at, null)
    },
  })

  registry.add({
    id: 't1-f01-03',
    tier: 1,
    feature: 1,
    name: 'Identical root_path permitted across distinct device_ids',
    tags: ['phase1', 'm1', 'f01', 'db'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 2 })
      const [dev1, dev2] = env.devices
      const now = Date.now()
      await env.db.query(
        `INSERT INTO projects(id, name, slug, device_id, root_path, created_at, updated_at)
         VALUES ('prj_a', 'Repo A', 'repo-a', $1, '/shared/repo', $2, $2)`,
        [dev1.deviceId, now],
      )
      await env.db.query(
        `INSERT INTO projects(id, name, slug, device_id, root_path, created_at, updated_at)
         VALUES ('prj_b', 'Repo B', 'repo-b', $1, '/shared/repo', $2, $2)`,
        [dev2.deviceId, now],
      )
      const cnt = await env.db.query(`SELECT count(*)::int AS n FROM projects WHERE root_path = '/shared/repo'`)
      assert.equal(cnt.rows[0].n, 2)
    },
  })

  registry.add({
    id: 't1-f01-04',
    tier: 1,
    feature: 1,
    name: 'Archiving project frees (device_id, root_path) for new active project',
    tags: ['phase1', 'm1', 'f01', 'db'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const devId = env.device.deviceId
      const now = Date.now()
      await env.db.query(
        `INSERT INTO projects(id, name, slug, device_id, root_path, created_at, updated_at)
         VALUES ('prj_old', 'App', 'app-v1', $1, '/w/app', $2, $2)`,
        [devId, now],
      )
      await env.db.query(`UPDATE projects SET status='archived', archived_at=$1 WHERE id='prj_old'`, [now + 1])
      await env.db.query(
        `INSERT INTO projects(id, name, slug, device_id, root_path, created_at, updated_at)
         VALUES ('prj_new', 'App', 'app-v2', $1, '/w/app', $2, $2)`,
        [devId, now + 2],
      )
      const rows = await env.db.query(
        `SELECT id, status FROM projects WHERE device_id=$1 AND root_path='/w/app' ORDER BY created_at`,
        [devId],
      )
      assert.equal(rows.rows.length, 2)
      assert.equal(rows.rows[0].status, 'archived')
      assert.equal(rows.rows[1].status, 'active')
    },
  })

  registry.add({
    id: 't1-f01-05',
    tier: 1,
    feature: 1,
    name: 'projects indexes exist and status_meta JSONB round-trips cleanly',
    tags: ['phase1', 'm1', 'f01', 'db'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const idxRes = await env.db.query(`SELECT indexname FROM pg_indexes WHERE tablename='projects'`)
      const idxs = new Set(idxRes.rows.map((r) => r.indexname))
      for (const name of ['projects_device_root_active_uniq', 'projects_status_idx', 'projects_bot_agent_idx', 'projects_doc_path_idx']) {
        assert.ok(idxs.has(name), `Missing projects index ${name}`)
      }
      const meta = { focus: 'M1', blockers: ['b1'], nextSteps: ['n1'], updatedBy: 'bot', updatedAt: 12345 }
      const now = Date.now()
      await env.db.query(
        `INSERT INTO projects(id, name, slug, device_id, root_path, status_meta, created_at, updated_at)
         VALUES ('prj_meta', 'Meta', 'meta', $1, '/w/meta', $2::jsonb, $3, $3)`,
        [env.device.deviceId, JSON.stringify(meta), now],
      )
      const got = await env.db.query(`SELECT status_meta FROM projects WHERE id='prj_meta'`)
      assert.deepEqual(got.rows[0].status_meta, meta)
    },
  })

  // ── Feature 2: Incremental DB extensions ──────────────────────────────────────────────────────────────
  registry.add({
    id: 't1-f02-01',
    tier: 1,
    feature: 2,
    name: 'sessions.project_id/project_pin columns, index & ON DELETE SET NULL',
    tags: ['phase1', 'm1', 'f02', 'db'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const cols = new Set(
        (await env.db.query(`SELECT column_name FROM information_schema.columns WHERE table_name='sessions'`)).rows.map((r) => r.column_name),
      )
      assert.ok(cols.has('project_id'), 'sessions missing project_id')
      assert.ok(cols.has('project_pin'), 'sessions missing project_pin')
      const idxs = new Set((await env.db.query(`SELECT indexname FROM pg_indexes WHERE tablename='sessions'`)).rows.map((r) => r.indexname))
      assert.ok(idxs.has('sessions_project_state_last_idx'), 'missing sessions_project_state_last_idx')

      const now = Date.now()
      await env.db.query(
        `INSERT INTO projects(id, name, slug, device_id, root_path, created_at, updated_at)
         VALUES ('prj_s1', 'P', 'p-s1', $1, '/w/s1', $2, $2)`,
        [env.device.deviceId, now],
      )
      await env.db.query(
        `INSERT INTO sessions(id, agent_id, device_id, title, state, started_by, writes, project_id, created_at, last_at)
         VALUES ('ses_fk1', 'agent-1', $1, 'T', 'idle', 'you', false, 'prj_s1', $2, $2)`,
        [env.device.deviceId, now],
      )
      const before = await env.db.query(`SELECT project_id, project_pin FROM sessions WHERE id='ses_fk1'`)
      assert.equal(before.rows[0].project_id, 'prj_s1')
      assert.equal(before.rows[0].project_pin, 'auto')

      await env.db.query(`DELETE FROM projects WHERE id='prj_s1'`)
      const after = await env.db.query(`SELECT project_id FROM sessions WHERE id='ses_fk1'`)
      assert.equal(after.rows.length, 1)
      assert.equal(after.rows[0].project_id, null)
    },
  })

  registry.add({
    id: 't1-f02-02',
    tier: 1,
    feature: 2,
    name: 'session_digest_head.project_id synced with sessions.project_id',
    tags: ['phase1', 'm1', 'f02', 'db'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const cols = new Set(
        (await env.db.query(`SELECT column_name FROM information_schema.columns WHERE table_name='session_digest_head'`)).rows.map((r) => r.column_name),
      )
      assert.ok(cols.has('project_id'), 'session_digest_head missing project_id')
      const idxs = new Set(
        (await env.db.query(`SELECT indexname FROM pg_indexes WHERE tablename='session_digest_head'`)).rows.map((r) => r.indexname),
      )
      assert.ok(idxs.has('session_digest_head_project_idx'), 'missing session_digest_head_project_idx')

      const created = await createProject(env.http, assert, { deviceId: env.device.deviceId, rootPath: '/w/app' })
      const prjId = created.project.id
      const openRes = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: '/w/app',
      })
      assert.equal(openRes.status, 201, `openSession failed: ${openRes.text}`)
      const sesId = openRes.body.session.id
      await env.device.appendEvents(sesId, [
        env.ev(sesId, 'turn_started', 1),
        env.ev(sesId, 'text_delta', 2, { text: 'hello' }),
        env.ev(sesId, 'turn_ended', 3),
      ])
      await env.waitFor(async () => {
        const r = await env.db.query(`SELECT project_id FROM session_digest_head WHERE session_id=$1`, [sesId])
        return r.rows[0]?.project_id === prjId
      }, 'session_digest_head.project_id sync')
    },
  })

  registry.add({
    id: 't1-f02-03',
    tier: 1,
    feature: 2,
    name: 'device_tokens.project_id column, index & ON DELETE CASCADE',
    tags: ['phase1', 'm1', 'f02', 'db'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const cols = new Set(
        (await env.db.query(`SELECT column_name FROM information_schema.columns WHERE table_name='device_tokens'`)).rows.map((r) => r.column_name),
      )
      assert.ok(cols.has('project_id'), 'device_tokens missing project_id')
      const idxs = new Set(
        (await env.db.query(`SELECT indexname FROM pg_indexes WHERE tablename='device_tokens'`)).rows.map((r) => r.indexname),
      )
      assert.ok(idxs.has('device_tokens_project_idx'), 'missing device_tokens_project_idx')

      const now = Date.now()
      await env.db.query(
        `INSERT INTO projects(id, name, slug, device_id, root_path, created_at, updated_at)
         VALUES ('prj_tok', 'PTok', 'p-tok', $1, '/w/tok', $2, $2)`,
        [env.device.deviceId, now],
      )
      await env.db.query(
        `INSERT INTO device_tokens(id, device_id, role, hash, prefix, issued_at, scope, agent_scope, agent_id, project_id)
         VALUES ('tok_p1', $1, 'client', $2, 'aat_test12', $3, 'read', true, 'ag_b1', 'prj_tok')`,
        [env.device.deviceId, randomBytes(32).toString('hex'), now],
      )
      await env.db.query(`DELETE FROM projects WHERE id='prj_tok'`)
      const left = await env.db.query(`SELECT id FROM device_tokens WHERE id='tok_p1'`)
      assert.equal(left.rows.length, 0)
    },
  })

  registry.add({
    id: 't1-f02-04',
    tier: 1,
    feature: 2,
    name: 'chief_wakes.target_agent_id column, index & NULL vs bot filtering',
    tags: ['phase1', 'm1', 'f02', 'db'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 0 })
      const cols = new Set(
        (await env.db.query(`SELECT column_name FROM information_schema.columns WHERE table_name='chief_wakes'`)).rows.map((r) => r.column_name),
      )
      assert.ok(cols.has('target_agent_id'), 'chief_wakes missing target_agent_id')
      const idxs = new Set(
        (await env.db.query(`SELECT indexname FROM pg_indexes WHERE tablename='chief_wakes'`)).rows.map((r) => r.indexname),
      )
      assert.ok(idxs.has('chief_wakes_target_pending_idx'), 'missing chief_wakes_target_pending_idx')

      const now = Date.now()
      await env.db.query(
        `INSERT INTO chief_wakes(kind, text, priority, available_at, target_agent_id, created_at)
         VALUES ('turn_done', 'chief wake', 80, $1, NULL, $1),
                ('turn_done', 'bot wake', 80, $1, 'ag_pbot_1', $1)`,
        [now],
      )
      const chiefRows = await env.db.query(`SELECT text FROM chief_wakes WHERE target_agent_id IS NULL`)
      const botRows = await env.db.query(`SELECT text FROM chief_wakes WHERE target_agent_id = 'ag_pbot_1'`)
      assert.ok(chiefRows.rows.some((r) => r.text === 'chief wake'))
      assert.ok(!chiefRows.rows.some((r) => r.text === 'bot wake'))
      assert.deepEqual(botRows.rows.map((r) => r.text), ['bot wake'])
    },
  })

  registry.add({
    id: 't1-f02-05',
    tier: 1,
    feature: 2,
    name: 'agent_dispatch_receipts supports reply_to="bot", project_id, dispatch_depth',
    tags: ['phase1', 'm1', 'f02', 'db'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const cols = new Set(
        (await env.db.query(`SELECT column_name FROM information_schema.columns WHERE table_name='agent_dispatch_receipts'`)).rows.map((r) => r.column_name),
      )
      assert.ok(cols.has('project_id'), 'agent_dispatch_receipts missing project_id')
      assert.ok(cols.has('dispatch_depth'), 'agent_dispatch_receipts missing dispatch_depth')
      const idxs = new Set(
        (await env.db.query(`SELECT indexname FROM pg_indexes WHERE tablename='agent_dispatch_receipts'`)).rows.map((r) => r.indexname),
      )
      assert.ok(idxs.has('agent_dispatch_project_idx'), 'missing agent_dispatch_project_idx')

      const now = Date.now()
      await env.db.query(
        `INSERT INTO projects(id, name, slug, device_id, root_path, created_at, updated_at)
         VALUES ('prj_r1', 'PR', 'p-r1', $1, '/w/r1', $2, $2)`,
        [env.device.deviceId, now],
      )
      await env.db.query(
        `INSERT INTO sessions(id, agent_id, device_id, title, state, started_by, writes, created_at, last_at)
         VALUES ('ses_r1', 'agent-1', $1, 'S', 'idle', 'chief', false, $2, $2)`,
        [env.device.deviceId, now],
      )
      for (const [idx, replyTo] of ['chief', 'bot', 'user'].entries()) {
        await env.db.query(
          `INSERT INTO agent_dispatch_receipts(actor, request_id, session_id, input_id, reply_to, agent_id, project_id, dispatch_depth, intent_id, created_at)
           VALUES ('test', $1, 'ses_r1', $2, $3, 'agent-1', 'prj_r1', 1, $4, $5)`,
          [`req_${replyTo}`, `inp_${replyTo}`, replyTo, idx + 1, now],
        )
      }
      const rows = await env.db.query(`SELECT reply_to, dispatch_depth FROM agent_dispatch_receipts WHERE project_id='prj_r1'`)
      assert.equal(rows.rows.length, 3)
      assert.ok(rows.rows.every((r) => r.dispatch_depth === 1))
    },
  })

  // ── Feature 3: Deepest-prefix auto-attribution & project_pin ──────────────────────────────────────────
  registry.add({
    id: 't1-f03-01',
    tier: 1,
    feature: 3,
    name: 'Exact root_path match auto-attributes session & digest head',
    tags: ['phase1', 'm1', 'f03'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/repo',
      })
      const openRes = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: '/work/repo',
      })
      assert.equal(openRes.status, 201, openRes.text)
      const sesId = openRes.body.session.id
      const sesRow = await env.db.query(`SELECT project_id, project_pin FROM sessions WHERE id=$1`, [sesId])
      assert.equal(sesRow.rows[0].project_id, project.id)
      assert.equal(sesRow.rows[0].project_pin, 'auto')
      const headRow = await env.db.query(`SELECT project_id FROM session_digest_head WHERE session_id=$1`, [sesId])
      if (headRow.rows.length > 0) {
        assert.equal(headRow.rows[0].project_id, project.id)
      }
    },
  })

  registry.add({
    id: 't1-f03-02',
    tier: 1,
    feature: 3,
    name: 'Nested subdirectory cwd matches parent project root_path',
    tags: ['phase1', 'm1', 'f03'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/repo',
      })
      const openRes = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: '/work/repo/packages/api/src',
      })
      assert.equal(openRes.status, 201, openRes.text)
      assert.equal(openRes.body.session.projectId, project.id)
      assert.equal(openRes.body.session.projectPin, 'auto')
    },
  })

  registry.add({
    id: 't1-f03-03',
    tier: 1,
    feature: 3,
    name: 'Deepest-prefix wins among nested monorepo projects',
    tags: ['phase1', 'm1', 'f03'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjRoot } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/mono',
        slug: 'mono-root',
      })
      const { project: prjSub } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/mono/apps/web',
        slug: 'mono-web',
      })
      const resSub = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: '/work/mono/apps/web/components',
      })
      assert.equal(resSub.status, 201)
      assert.equal(resSub.body.session.projectId, prjSub.id)

      const resRoot = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: '/work/mono/libs/util',
      })
      assert.equal(resRoot.status, 201)
      assert.equal(resRoot.body.session.projectId, prjRoot.id)
    },
  })

  registry.add({
    id: 't1-f03-04',
    tier: 1,
    feature: 3,
    name: 'PATCH /api/v1/sessions/:id cwd change re-attributes project & digest head',
    tags: ['phase1', 'm1', 'f03'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/a',
        slug: 'proj-a',
      })
      const { project: prjB } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/b',
        slug: 'proj-b',
      })
      const openRes = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: '/work/a',
      })
      assert.equal(openRes.status, 201)
      const sesId = openRes.body.session.id
      assert.equal(openRes.body.session.projectId, prjA.id)

      const p1 = await env.http.patch(`/api/v1/sessions/${sesId}`, { cwd: '/work/b/sub' })
      assert.equal(p1.status, 200, p1.text)
      assert.equal(p1.body.session.projectId, prjB.id)
      const row1 = await env.db.query(`SELECT project_id FROM sessions WHERE id=$1`, [sesId])
      assert.equal(row1.rows[0].project_id, prjB.id)

      const p2 = await env.http.patch(`/api/v1/sessions/${sesId}`, { cwd: '/work/other' })
      assert.equal(p2.status, 200, p2.text)
      assert.equal(p2.body.session.projectId, null)
    },
  })

  registry.add({
    id: 't1-f03-05',
    tier: 1,
    feature: 3,
    name: 'core.sessions.sync auto-attributes sessions & updates session_digest_head',
    tags: ['phase1', 'm1', 'f03'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/a',
      })
      const now = Date.now()
      const syncRes = await env.device.rpc('core.sessions.sync', {
        agentId: 'agent-1',
        sessions: [
          {
            id: 'ses_sync1',
            agentId: 'agent-1',
            deviceId: env.device.deviceId,
            title: 'Synced',
            state: 'idle',
            startedBy: 'device',
            writes: false,
            cwd: '/work/a/sub',
            noProject: false,
            permissionMode: 'read',
            queued: 0,
            privacy: 'normal',
            kind: 'normal',
            createdAt: now,
            lastAt: now,
            lastSeq: 0,
            turnCount: 0,
            titleSource: 'engine',
            pendingCount: 0,
          },
        ],
      })
      assert.equal(syncRes.count, 1)
      const row = await env.db.query(`SELECT project_id, project_pin FROM sessions WHERE id='ses_sync1'`)
      assert.equal(row.rows[0].project_id, prjA.id)
      assert.equal(row.rows[0].project_pin, 'auto')
    },
  })

  // ── Feature 4: Same-device execution lock ─────────────────────────────────────────────────────────────
  registry.add({
    id: 't1-f04-01',
    tier: 1,
    feature: 4,
    name: 'Opening project session routes node.session.open strictly to bound device',
    tags: ['phase1', 'm1', 'f04'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 2 })
      const [devA, devB] = env.devices
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/alpha',
      })
      const openRes = await env.http.post('/api/v1/sessions', {
        deviceId: devA.deviceId,
        agentId: 'agent-1',
        projectId: prjA.id,
        cwd: '/work/alpha',
      })
      assert.equal(openRes.status, 201, openRes.text)
      assert.equal(devA.calls.sessionOpen.length, 1)
      assert.equal(devA.calls.sessionOpen[0].cwd, '/work/alpha')
      assert.equal(devB.calls.sessionOpen.length, 0)
      assert.equal(openRes.body.session.deviceId, devA.deviceId)
      assert.equal(openRes.body.session.projectId, prjA.id)
    },
  })

  registry.add({
    id: 't1-f04-02',
    tier: 1,
    feature: 4,
    name: 'Project session open supports subdirectory cwd inside project root',
    tags: ['phase1', 'm1', 'f04'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const devA = env.device
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/alpha',
      })
      const openRes = await env.http.post('/api/v1/sessions', {
        deviceId: devA.deviceId,
        agentId: 'agent-1',
        projectId: prjA.id,
        cwd: '/work/alpha/packages/core',
      })
      assert.equal(openRes.status, 201, openRes.text)
      assert.equal(devA.calls.sessionOpen[0].cwd, '/work/alpha/packages/core')
      assert.equal(openRes.body.session.projectId, prjA.id)
    },
  })

  registry.add({
    id: 't1-f04-03',
    tier: 1,
    feature: 4,
    name: 'Sending message in project session routes node.session.send strictly to bound device',
    tags: ['phase1', 'm1', 'f04'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 2 })
      const [devA, devB] = env.devices
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/alpha',
      })
      const openRes = await env.http.post('/api/v1/sessions', {
        deviceId: devA.deviceId,
        agentId: 'agent-1',
        projectId: prjA.id,
        cwd: '/work/alpha',
      })
      assert.equal(openRes.status, 201)
      const sesId = openRes.body.session.id
      const sendRes = await env.http.post(`/api/v1/sessions/${sesId}/messages`, {
        text: 'run tests',
        when: 'now',
      })
      assert.equal(sendRes.status, 202, sendRes.text)
      assert.equal(devA.calls.sessionSend.length, 1)
      assert.equal(devA.calls.sessionSend[0].sessionId, sesId)
      assert.equal(devB.calls.sessionSend.length, 0)
    },
  })

  registry.add({
    id: 't1-f04-04',
    tier: 1,
    feature: 4,
    name: 'GET /api/v1/projects/:id lists availableAgents strictly from bound device',
    tags: ['phase1', 'm1', 'f04'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          {
            name: 'DevA',
            agents: [
              { id: 'ag_a1', kind: 'cli', name: 'A1', state: 'ready', engine: { runtime: 'claude' }, capabilities: { fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } },
              { id: 'ag_a2', kind: 'cli', name: 'A2', state: 'ready', engine: { runtime: 'codex' }, capabilities: { fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } },
            ],
          },
          {
            name: 'DevB',
            agents: [
              { id: 'ag_b1', kind: 'cli', name: 'B1', state: 'ready', engine: { runtime: 'claude' }, capabilities: { fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } },
            ],
          },
        ],
      })
      const [devA] = env.devices
      const { project } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/alpha',
        defaultAgentId: 'ag_a1',
      })
      assert.equal(project.defaultAgentId, 'ag_a1')
      const detail = await env.http.get(`/api/v1/projects/${project.id}`)
      assert.equal(detail.status, 200, detail.text)
      const ids = (detail.body.availableAgents ?? []).map((a) => a.id)
      assert.ok(ids.includes('ag_a1') && ids.includes('ag_a2'), `expected ag_a1/ag_a2 in ${ids}`)
      assert.ok(!ids.includes('ag_b1'), 'availableAgents leaked agent from another device')
    },
  })

  registry.add({
    id: 't1-f04-05',
    tier: 1,
    feature: 4,
    name: 'Project deviceOnline tracks disconnect -> false and reconnect -> true',
    tags: ['phase1', 'm1', 'f04'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const devA = env.device
      const { project } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/alpha',
      })
      await devA.disconnect()
      const offRes = await env.http.get(`/api/v1/projects/${project.id}`)
      assert.equal(offRes.status, 200)
      assert.equal(offRes.body.deviceOnline, false)

      await devA.reconnect()
      const onRes = await env.http.get(`/api/v1/projects/${project.id}`)
      assert.equal(onRes.status, 200)
      assert.equal(onRes.body.deviceOnline, true)

      const openRes = await env.http.post('/api/v1/sessions', {
        deviceId: devA.deviceId,
        agentId: 'agent-1',
        projectId: project.id,
        cwd: '/work/alpha',
      })
      assert.equal(openRes.status, 201)
    },
  })

  // ── Feature 5: Project CRUD, collect & board API ──────────────────────────────────────────────────────
  registry.add({
    id: 't1-f05-01',
    tier: 1,
    feature: 5,
    name: 'POST /api/v1/projects normalizes path, applies defaults & emits project_created SSE',
    tags: ['phase1', 'm1', 'f05'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const sse = await env.openSse('/api/v1/client/events')
      const body = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/Users/dev/my-app/',
      })
      assert.equal(body.project.name, 'my-app')
      assert.equal(body.project.rootPath, '/Users/dev/my-app')
      assert.equal(body.project.autonomyMode, 'auto_low_risk')
      assert.equal(body.collectedSessions, 0)
      const evt = await sse.waitForEvent((e) => e.data?.type === 'project_created' && e.data?.projectId === body.project.id)
      assert.equal(evt.data.projectId, body.project.id)
      sse.close()
    },
  })

  registry.add({
    id: 't1-f05-02',
    tier: 1,
    feature: 5,
    name: 'GET /api/v1/projects filters & returns stats; GET /:id returns detail',
    tags: ['phase1', 'm1', 'f05'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prj1 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p1',
      })
      const { project: prj2 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p2',
      })
      await env.http.patch(`/api/v1/projects/${prj2.id}`, { status: 'paused' })

      await env.device.upsertSession('ses_run', { cwd: '/work/p1' })
      await env.device.appendEvents('ses_run', [env.ev('ses_run', 'turn_started', 1)])
      await env.device.upsertSession('ses_wait', { cwd: '/work/p1' })
      await env.device.appendEvents('ses_wait', [
        env.ev('ses_wait', 'app_request', 1, {
          requestId: 'rq_f05_wait',
          type: 'approval',
          requestKind: 'approval',
          title: 'Allow?',
        }),
      ])

      const listRes = await env.http.get('/api/v1/projects', {
        query: { status: 'active', deviceId: env.device.deviceId, includeStats: 'true' },
      })
      assert.equal(listRes.status, 200, listRes.text)
      assert.equal(listRes.body.projects.length, 1)
      const p = listRes.body.projects[0]
      assert.equal(p.id, prj1.id)
      assert.equal(p.deviceOnline, true)
      assert.equal(p.stats.totalSessions, 2)
      assert.equal(p.stats.runningSessions, 1)
      assert.equal(p.stats.waitingSessions, 1)

      const detailRes = await env.http.get(`/api/v1/projects/${prj1.id}`)
      assert.equal(detailRes.status, 200)
      assert.equal(detailRes.body.deviceOnline, true)
      assert.equal(detailRes.body.sessions.length, 2)
      assert.ok(Array.isArray(detailRes.body.availableAgents))
    },
  })

  registry.add({
    id: 't1-f05-03',
    tier: 1,
    feature: 5,
    name: 'PATCH & DELETE /api/v1/projects/:id update/soft-archive & emit SSE',
    tags: ['phase1', 'm1', 'f05'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/upd',
      })
      const sse = await env.openSse('/api/v1/client/events')

      const patchRes = await env.http.patch(`/api/v1/projects/${project.id}`, {
        name: 'Renamed',
        description: 'desc',
        status: 'paused',
        autonomyMode: 'ask_all',
        routingHint: 'use codex',
        defaultPermission: 'full',
      })
      assert.equal(patchRes.status, 200, patchRes.text)
      assert.equal(patchRes.body.project.name, 'Renamed')
      assert.equal(patchRes.body.project.status, 'paused')
      assert.equal(patchRes.body.project.autonomyMode, 'ask_all')
      assert.equal(patchRes.body.project.routingHint, 'use codex')
      assert.equal(patchRes.body.project.defaultPermission, 'full')
      await sse.waitForEvent((e) => e.data?.type === 'project_updated' && e.data?.projectId === project.id)

      const delRes = await env.http.del(`/api/v1/projects/${project.id}`)
      assert.equal(delRes.status, 200, delRes.text)
      assert.equal(delRes.body.project.status, 'archived')
      assert.ok(delRes.body.project.archivedAt > 0)
      await sse.waitForEvent((e) => e.data?.type === 'project_archived' && e.data?.projectId === project.id)
      sse.close()
    },
  })

  registry.add({
    id: 't1-f05-04',
    tier: 1,
    feature: 5,
    name: 'sessions/collect & PATCH /sessions/:id/project manual attach/detach',
    tags: ['phase1', 'm1', 'f05'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await env.device.upsertSession('ses_c1', { cwd: '/work/x/a' })
      await env.device.upsertSession('ses_c2', { cwd: '/work/other' })

      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/x',
        collectExisting: false,
      })
      const colRes = await env.http.post(`/api/v1/projects/${project.id}/sessions/collect`, {})
      assert.equal(colRes.status, 200, colRes.text)
      assert.equal(colRes.body.collected, 1)
      assert.deepEqual(colRes.body.sessionIds, ['ses_c1'])

      const attachRes = await env.http.patch('/api/v1/sessions/ses_c2/project', {
        projectId: project.id,
        pin: 'manual',
      })
      assert.equal(attachRes.status, 200, attachRes.text)
      assert.equal(attachRes.body.session.projectId, project.id)
      assert.equal(attachRes.body.session.projectPin, 'manual')

      const detachRes = await env.http.patch('/api/v1/sessions/ses_c1/project', {
        projectId: null,
        pin: 'detached',
      })
      assert.equal(detachRes.status, 200, detachRes.text)
      assert.equal(detachRes.body.session.projectId, null)
      assert.equal(detachRes.body.session.projectPin, 'detached')
    },
  })

  registry.add({
    id: 't1-f05-05',
    tier: 1,
    feature: 5,
    name: 'GET /api/v1/projects/:id/board returns scoped agents, sessions, waitingApprovals & docOverview',
    tags: ['phase1', 'm1', 'f05'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 2 })
      const [devA] = env.devices
      await seedProjectDoc(env, 'projects/x', 'Project X')
      const { project } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/x',
        docPath: 'projects/x',
      })
      await devA.upsertSession('ses_w1', { cwd: '/work/x', state: 'waiting_user', pendingCount: 1 })
      await devA.appendEvents('ses_w1', [
        env.ev('ses_w1', 'app_request', 1, {
          requestId: 'rq_board_1',
          type: 'approval',
          requestKind: 'approval',
          title: 'Allow npm test?',
        }),
      ])

      const boardRes = await env.http.get(`/api/v1/projects/${project.id}/board`)
      assert.equal(boardRes.status, 200, boardRes.text)
      const b = boardRes.body
      assert.equal(b.project.id, project.id)
      assert.equal(b.deviceOnline, true)
      assert.ok(b.agents.some((a) => a.id === 'agent-1'))
      assert.ok(b.sessions.some((s) => s.id === 'ses_w1'))
      assert.ok(b.waitingApprovals.some((w) => w.sessionId === 'ses_w1'))
      assert.equal(b.docOverview.path, 'projects/x')
      assert.equal(b.docOverview.exists, true)
    },
  })

  // ── Feature 6: Project Bot lifecycle & 3-state doc binding ────────────────────────────────────────────
  registry.add({
    id: 't1-f06-01',
    tier: 1,
    feature: 6,
    name: 'Enable Project Bot auto-hits existing projects/<slug>.md without overwriting content',
    tags: ['phase1', 'm1', 'f06'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const customNote = 'custom user notes preserved 100%'
      const body = [
        '---', 'type: project', 'created: 2026-11-29', 'status: active', 'summary: Alpha', '---',
        '# Alpha', '', '## 目标', customNote, '', '## 下一步', '1. Step', '', '## 待办', '- [ ] t1', '', '## 近期日志', '- log', '',
      ].join('\n')
      await env.commitDoc('projects/alpha', body)

      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        slug: 'alpha',
      })
      const botRes = await env.http.post(`/api/v1/projects/${project.id}/bot`, { enabled: true })
      assert.equal(botRes.status, 200, botRes.text)
      const p = botRes.body.project
      assert.equal(p.docPath, 'projects/alpha')
      assert.ok(p.botAgentId, 'expected botAgentId')
      assert.equal(p.botDeviceId, env.device.deviceId)
      assert.ok(p.botSessionId, 'expected botSessionId')

      const docRes = await env.http.get('/api/v1/docs/projects/alpha')
      assert.equal(docRes.status, 200)
      assert.ok(docRes.body.doc.body.includes(customNote))
    },
  })

  registry.add({
    id: 't1-f06-02',
    tier: 1,
    feature: 6,
    name: 'Enable Project Bot with docMode=create_template creates valid project template doc',
    tags: ['phase1', 'm1', 'f06'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/beta',
        slug: 'beta',
      })
      const botRes = await env.http.post(`/api/v1/projects/${project.id}/bot`, {
        enabled: true,
        docMode: 'create_template',
      })
      assert.equal(botRes.status, 200, botRes.text)
      assert.equal(botRes.body.project.docPath, 'projects/beta')

      const docRes = await env.http.get('/api/v1/docs/projects/beta')
      assert.equal(docRes.status, 200, docRes.text)
      assert.ok(docRes.body.doc.body.includes('type: project'))
    },
  })

  registry.add({
    id: 't1-f06-03',
    tier: 1,
    feature: 6,
    name: 'Enable Project Bot with docMode=none keeps docPath=null without creating Vault doc',
    tags: ['phase1', 'm1', 'f06'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/gamma',
        slug: 'gamma',
      })
      const botRes = await env.http.post(`/api/v1/projects/${project.id}/bot`, {
        enabled: true,
        docMode: 'none',
        botName: 'Gamma管家',
      })
      assert.equal(botRes.status, 200, botRes.text)
      assert.ok(botRes.body.project.botAgentId)
      assert.equal(botRes.body.project.docPath, null)

      const docRes = await env.http.get('/api/v1/docs/projects/gamma')
      env.http.expectError(docRes, 404, 'E_DOC_NOT_FOUND')
    },
  })

  registry.add({
    id: 't1-f06-04',
    tier: 1,
    feature: 6,
    name: 'Update active Project Bot settings and bind doc later via create_template',
    tags: ['phase1', 'm1', 'f06'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/gamma2',
        slug: 'gamma2',
      })
      await env.http.post(`/api/v1/projects/${project.id}/bot`, { enabled: true, docMode: 'none' })
      const upd = await env.http.post(`/api/v1/projects/${project.id}/bot`, {
        enabled: true,
        autonomyMode: 'ask_all',
        routingHint: 'prefer claude',
        docMode: 'create_template',
      })
      assert.equal(upd.status, 200, upd.text)
      assert.equal(upd.body.project.autonomyMode, 'ask_all')
      assert.equal(upd.body.project.routingHint, 'prefer claude')
      assert.equal(upd.body.project.docPath, 'projects/gamma2')
      const docRes = await env.http.get('/api/v1/docs/projects/gamma2')
      assert.equal(docRes.status, 200)
    },
  })

  registry.add({
    id: 't1-f06-05',
    tier: 1,
    feature: 6,
    name: 'Disable Project Bot preserves docPath & sessions, clears Bot fields & revokes tokens',
    tags: ['phase1', 'm1', 'f06'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await seedProjectDoc(env, 'projects/alpha', 'Alpha')
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        slug: 'alpha',
      })
      const en = await env.http.post(`/api/v1/projects/${project.id}/bot`, { enabled: true })
      assert.equal(en.status, 200)
      const sesRes = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        projectId: project.id,
        cwd: '/work/alpha',
      })
      assert.equal(sesRes.status, 201)

      const chiefAgent = await env.tokens.pairAgent('chief-f6')
      await env.tokens.provisionProjectBot(chiefAgent.token, en.body.project.botAgentId, project.id)

      const dis = await env.http.post(`/api/v1/projects/${project.id}/bot`, { enabled: false })
      assert.equal(dis.status, 200, dis.text)
      assert.equal(dis.body.project.botAgentId, null)
      assert.equal(dis.body.project.botDeviceId, null)
      assert.equal(dis.body.project.botSessionId, null)
      assert.equal(dis.body.project.docPath, 'projects/alpha')

      const sesCheck = await env.http.get(`/api/v1/sessions/${sesRes.body.session.id}`)
      assert.equal(sesCheck.body.session.projectId, project.id)

      const activeToks = await env.db.query(
        `SELECT id FROM device_tokens WHERE project_id=$1 AND revoked_at IS NULL`,
        [project.id],
      )
      assert.equal(activeToks.rows.length, 0)

      const reen = await env.http.post(`/api/v1/projects/${project.id}/bot`, {
        enabled: true,
        docMode: 'existing',
        docPath: 'projects/alpha',
      })
      assert.equal(reen.status, 200, reen.text)
      assert.ok(reen.body.project.botAgentId)
    },
  })

  // ── Feature 7: POST /api/v1/chief/project-bot & scoped tokens ─────────────────────────────────────────
  registry.add({
    id: 't1-f07-01',
    tier: 1,
    feature: 7,
    name: 'POST /api/v1/chief/project-bot issues aat_ token & exact 14 PROJECT_BOT_TOOLS',
    tags: ['phase1', 'm1', 'f07'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p1',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f7')
      const res = await env.http.post(
        '/api/v1/chief/project-bot',
        { agentId: managed.botAgentId, projectId: project.id },
        { token: chief.token },
      )
      assert.equal(res.status, 200, res.text)
      env.secrets.track(res.body.token)
      assert.equal(res.body.agentId, managed.botAgentId)
      assert.equal(res.body.projectId, project.id)
      assert.ok(res.body.token.startsWith('aat_'))
      assert.deepEqual([...res.body.tools].sort(), [...PROJECT_BOT_TOOLS].sort())
    },
  })

  registry.add({
    id: 't1-f07-02',
    tier: 1,
    feature: 7,
    name: 'Provisioned token persists project_id in device_tokens and 14 agent_tool_policies',
    tags: ['phase1', 'm1', 'f07'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p2',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f7-2')
      await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const tokRows = await env.db.query(
        `SELECT agent_scope, role, scope, project_id FROM device_tokens WHERE agent_id=$1 AND revoked_at IS NULL`,
        [managed.botAgentId],
      )
      assert.equal(tokRows.rows.length, 1)
      assert.equal(tokRows.rows[0].agent_scope, true)
      assert.equal(tokRows.rows[0].role, 'client')
      assert.equal(tokRows.rows[0].scope, 'read')
      assert.equal(tokRows.rows[0].project_id, project.id)

      const polRows = await env.db.query(
        `SELECT tool, allowed FROM agent_tool_policies WHERE agent_id=$1`,
        [managed.botAgentId],
      )
      assert.equal(polRows.rows.length, 14)
      assert.ok(polRows.rows.every((r) => r.allowed === true))
      assert.deepEqual(polRows.rows.map((r) => r.tool).sort(), [...PROJECT_BOT_TOOLS].sort())
    },
  })

  registry.add({
    id: 't1-f07-03',
    tier: 1,
    feature: 7,
    name: 'Re-provisioning Project Bot rotates token and revokes prior token',
    tags: ['phase1', 'm1', 'f07'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p3',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f7-3')
      const bot1 = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)
      const bot2 = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)
      assert.notEqual(bot2.token, bot1.token)

      const ping1 = await bot1.mcp.ping()
      env.http.expectError({ status: ping1.status, body: ping1.body, text: ping1.text }, 401, 'E_TOKEN_REVOKED')

      const ping2 = await bot2.mcp.ping()
      assert.equal(ping2.status, 200)
      assert.equal(ping2.error, undefined)
    },
  })

  registry.add({
    id: 't1-f07-04',
    tier: 1,
    feature: 7,
    name: 'Project Bot token sees 14 tools on /api/v1/mcp and 200 on own /board',
    tags: ['phase1', 'm1', 'f07'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p4',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f7-4')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)
      const tools = await bot.mcp.listTools()
      assert.deepEqual(tools.map((t) => t.name).sort(), [...PROJECT_BOT_TOOLS].sort())

      const boardRes = await bot.client.get(`/api/v1/projects/${project.id}/board`)
      assert.equal(boardRes.status, 200, boardRes.text)
      assert.equal(boardRes.body.project.id, project.id)
    },
  })

  registry.add({
    id: 't1-f07-05',
    tier: 1,
    feature: 7,
    name: 'POST /api/v1/chief/project-bot records audit_log without leaking raw token',
    tags: ['phase1', 'm1', 'f07'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p5',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f7-5')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const audit = await env.db.query(
        `SELECT action, target_kind, target_id, details FROM audit_log
          WHERE action='project_bot.provision' AND (target_id=$1 OR target_id=$2)`,
        [project.id, managed.botAgentId],
      )
      assert.equal(audit.rows.length, 1)
      const row = audit.rows[0]
      assert.ok(row.target_kind === 'project' || row.target_kind === 'agent')
      assert.ok(
        row.details?.agentId === managed.botAgentId || row.target_id === managed.botAgentId,
        `Expected audit_log to reference ${managed.botAgentId}: ${JSON.stringify(row)}`,
      )
      assert.ok(!JSON.stringify(row.details).includes(bot.token), 'Raw token leaked into audit_log')
    },
  })

  // ── Feature 8: agents/runtime/project-bot-policy.mjs 3-layer isolation ────────────────────────────────
  registry.add({
    id: 't1-f08-01',
    tier: 1,
    feature: 8,
    name: 'enforceProjectBotPolicy restricts global tools & sets workspace-write sandbox',
    tags: ['phase1', 'm2', 'f08', 'policy'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      const h = await dsh.createMockPolicyHarness({
        vaultDir: env.vaultDir,
        docPath: 'projects/alpha',
        contractText: 'Project Bot Contract',
      })
      assert.equal(h.initialResult.alreadyApplied, false)
      assert.equal(h.restrictions.length, 1)
      const allow = h.restrictions[0].allow ?? []
      assert.ok(allow.includes('read') && allow.includes('write') && allow.includes('ask_user'))
      for (const banned of ['bash', 'exec', 'shell', 'browser', 'subagent', 'create_bot', 'message_bot', 'run_code']) {
        assert.ok(!allow.includes(banned), `banned tool ${banned} should not be in allow list`)
      }
      assert.equal(h.sandboxCalls.length, 1)
      assert.equal(h.sandboxCalls[0].mode, 'workspace-write')
    },
  })

  registry.add({
    id: 't1-f08-02',
    tier: 1,
    feature: 8,
    name: 'Project Bot policy allows 14 MCP tools & native reads across non-sealed Vault',
    tags: ['phase1', 'm2', 'f08', 'policy'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      mkdirSync(join(env.vaultDir, 'projects'), { recursive: true })
      mkdirSync(join(env.vaultDir, 'knowledge'), { recursive: true })
      mkdirSync(join(env.vaultDir, 'people'), { recursive: true })
      writeFileSync(join(env.vaultDir, 'AGENTS.md'), '# Root')
      writeFileSync(join(env.vaultDir, 'projects', 'AGENTS.md'), '# Projects')
      writeFileSync(join(env.vaultDir, 'projects', 'alpha.md'), '# Alpha')
      writeFileSync(join(env.vaultDir, 'knowledge', 'arch.md'), '# Arch')
      writeFileSync(join(env.vaultDir, 'people', 'bob.md'), '# Bob')

      const h = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: 'projects/alpha' })
      for (const mcpTool of PROJECT_BOT_MCP_TOOLS) {
        const res = await h.invokeTool(mcpTool, {})
        assert.equal(res.kind, 'allow', `Expected ${mcpTool} to be allowed`)
      }
      for (const p of ['AGENTS.md', 'projects/AGENTS.md', 'projects/alpha.md', 'knowledge/arch.md', 'people/bob.md']) {
        for (const rt of ['read', 'glob', 'grep']) {
          const res = await h.invokeTool(rt, { path: p })
          assert.equal(res.kind, 'allow', `Expected ${rt} on ${p} to be allowed`)
        }
      }
    },
  })

  registry.add({
    id: 't1-f08-03',
    tier: 1,
    feature: 8,
    name: 'Project Bot policy allows native writes strictly inside bound projects/<slug> subtree',
    tags: ['phase1', 'm2', 'f08', 'policy'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      mkdirSync(join(env.vaultDir, 'projects', 'alpha', 'sub'), { recursive: true })
      writeFileSync(join(env.vaultDir, 'projects', 'alpha.md'), '# Alpha')

      for (const docSpec of ['projects/alpha', 'projects/alpha.md']) {
        const h = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: docSpec })
        for (const target of ['projects/alpha.md', 'projects/alpha/log.md', 'projects/alpha/decisions.md', 'projects/alpha/sub/spec.md']) {
          for (const wt of ['write', 'edit', 'write_file', 'edit_file']) {
            const r = await h.invokeTool(wt, { path: target, content: 'x' })
            assert.equal(r.kind, 'allow', `Expected ${wt} on ${target} allowed for docPath=${docSpec}`)
          }
          const patchRes = await h.invokeTool('apply_patch', {
            patch: `*** Update File: ${target}\n@@\n-a\n+b\n`,
          })
          assert.equal(patchRes.kind, 'allow', `Expected apply_patch on ${target} allowed`)
        }
      }
    },
  })

  registry.add({
    id: 't1-f08-04',
    tier: 1,
    feature: 8,
    name: 'enforceProjectBotPolicy is idempotent and registers order=640 contract once',
    tags: ['phase1', 'm2', 'f08', 'policy'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      const h = await dsh.createMockPolicyHarness({
        vaultDir: env.vaultDir,
        docPath: 'projects/alpha',
        contractText: 'Project Bot Prompt Contract',
      })
      const second = h.enforce()
      assert.equal(second.alreadyApplied, true)
      assert.equal(h.restrictions.length, 1)
      assert.equal(h.preExecuteHandlers.length, 1)
      assert.equal(h.promptSections.length, 1)
      assert.equal(h.promptSections[0].name, 'anywhere-platform-contract')
      assert.equal(h.promptSections[0].order, 640)
      assert.equal(h.promptSections[0].interpolate, false)
    },
  })

  registry.add({
    id: 't1-f08-05',
    tier: 1,
    feature: 8,
    name: 'Policy-allowed write to Vault projects/alpha.md syncs cleanly into Core documents',
    tags: ['phase1', 'm2', 'f08', 'policy'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      const initial = await seedProjectDoc(env, 'projects/alpha', 'Alpha')
      const h = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: 'projects/alpha' })
      const updated = initial.replace('Deliver Project Mechanism.', 'Deliver Project Mechanism — synced!')

      const decision = await h.invokeTool('write', { path: 'projects/alpha.md', content: updated })
      assert.equal(decision.kind, 'allow')
      writeFileSync(join(env.vaultDir, 'projects', 'alpha.md'), updated, 'utf8')
      await env.core.vault?.scan?.()

      const got = await env.http.get('/api/v1/docs/projects/alpha')
      assert.equal(got.status, 200, got.text)
      assert.ok(got.body.doc.body.includes('Deliver Project Mechanism — synced!'))
    },
  })

  // ── Feature 9: 14 Project-scoped MCP tools in ToolRouter ──────────────────────────────────────────────
  registry.add({
    id: 't1-f09-01',
    tier: 1,
    feature: 9,
    name: 'Project Bot MCP tools/list exposes exact 14 PROJECT_BOT_TOOLS and hides Chief-only tools',
    tags: ['phase1', 'm3', 'f09', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p1',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f9-1')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)
      const tools = await bot.mcp.listTools()
      const names = tools.map((t) => t.name).sort()
      assert.deepEqual(names, [...PROJECT_BOT_TOOLS].sort())
      for (const excluded of ['chief_board', 'project_dispatch', 'task_create', 'device_call', 'browser_open']) {
        assert.ok(!names.includes(excluded), `Excluded tool ${excluded} exposed to Project Bot`)
      }
    },
  })

  registry.add({
    id: 't1-f09-02',
    tier: 1,
    feature: 9,
    name: 'project_board, project_sessions, agent_list strictly scoped to project & bound device',
    tags: ['phase1', 'm3', 'f09', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          {
            name: 'Dev1',
            agents: [
              { id: 'chief', kind: 'super', name: 'Anywhere', state: 'ready', engine: { runtime: 'dsh' }, capabilities: { fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } },
              { id: 'exec_a', kind: 'cli', name: 'ExecA', state: 'ready', engine: { runtime: 'claude' }, capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
              { id: 'ag_bot_other', kind: 'server-bot', name: 'OtherBot', state: 'ready', engine: { runtime: 'dsh' }, capabilities: { fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } },
            ],
          },
          {
            name: 'Dev2',
            agents: [
              { id: 'exec_b', kind: 'cli', name: 'ExecB', state: 'ready', engine: { runtime: 'codex' }, capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
            ],
          },
        ],
      })
      const [dev1, dev2] = env.devices
      const { project: prj1 } = await createProject(env.http, assert, { deviceId: dev1.deviceId, rootPath: '/work/p1' })
      await createProject(env.http, assert, { deviceId: dev2.deviceId, rootPath: '/work/p2' })

      await dev1.upsertSession('ses_p1', { agentId: 'exec_a', cwd: '/work/p1' })
      await dev1.upsertSession('ses_worker', { agentId: 'ag_bot_other', cwd: '/work/p1', worker: true })
      await dev2.upsertSession('ses_p2', { agentId: 'exec_b', cwd: '/work/p2' })
      await dev1.upsertSession('ses_free', { agentId: 'exec_a', cwd: '/work/free' })

      const managed1 = await enableProjectBot(env.http, assert, prj1)
      const chief = await env.tokens.pairAgent('chief-f9-2')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed1.botAgentId, prj1.id)

      const board = await bot.mcp.expectToolOk('project_board', {})
      const b = board.board ?? board
      const sessRes = await bot.mcp.expectToolOk('project_sessions', {})
      const agentRes = await bot.mcp.expectToolOk('agent_list', {})

      const boardSesIds = (b.sessions ?? []).map((s) => s.id)
      const listSesIds = (sessRes.sessions ?? []).map((s) => s.id)
      assert.deepEqual(boardSesIds, ['ses_p1'])
      assert.deepEqual(listSesIds, ['ses_p1'])

      const agentIds = (agentRes.agents ?? []).map((a) => a.id)
      assert.deepEqual(agentIds, ['exec_a'])
    },
  })

  registry.add({
    id: 't1-f09-03',
    tier: 1,
    feature: 9,
    name: 'agent_digest, session_outline, session_read & unscoped session_grep respect project boundary',
    tags: ['phase1', 'm3', 'f09', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          { name: 'Dev1' },
          { name: 'Dev2', agents: [makeCliAgentSpec('agent-1', 'Claude Code')] },
        ],
      })
      const [dev1, dev2] = env.devices
      const { project: prj1 } = await createProject(env.http, assert, { deviceId: dev1.deviceId, rootPath: '/work/p1' })
      await createProject(env.http, assert, { deviceId: dev2.deviceId, rootPath: '/work/p2' })

      await dev1.upsertSession('ses_p1', { cwd: '/work/p1' })
      await dev1.appendEvents('ses_p1', [
        env.ev('ses_p1', 'turn_started', 1),
        env.ev('ses_p1', 'text_delta', 2, { text: 'found alpha-needle here' }),
        env.ev('ses_p1', 'turn_ended', 3),
      ])
      await dev2.upsertSession('ses_p2', { cwd: '/work/p2' })
      await dev2.appendEvents('ses_p2', [
        env.ev('ses_p2', 'turn_started', 1),
        env.ev('ses_p2', 'text_delta', 2, { text: 'beta-secret data' }),
        env.ev('ses_p2', 'turn_ended', 3),
      ])

      const managed1 = await enableProjectBot(env.http, assert, prj1)
      const chief = await env.tokens.pairAgent('chief-f9-3')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed1.botAgentId, prj1.id)

      await bot.mcp.expectToolOk('agent_digest', { session: 'ses_p1' })
      await bot.mcp.expectToolOk('session_outline', { session: 'ses_p1' })
      const readRes = await bot.mcp.expectToolOk('session_read', { session: 'ses_p1', tail: 1 })
      assert.ok(JSON.stringify(readRes).includes('alpha-needle'))

      const grepOk = await bot.mcp.expectToolOk('session_grep', { pattern: 'alpha-needle' })
      assert.ok((grepOk.matches ?? grepOk.hits ?? []).length > 0 || JSON.stringify(grepOk).includes('ses_p1'))

      const grepOther = await bot.mcp.expectToolOk('session_grep', { pattern: 'beta-secret' })
      assert.ok(!JSON.stringify(grepOther).includes('ses_p2'), 'unscoped session_grep leaked prj2 match')
    },
  })

  registry.add({
    id: 't1-f09-04',
    tier: 1,
    feature: 9,
    name: 'Project Bot session_open & agent_send bind to project, device, reply_to="bot" & depth >= 1',
    tags: ['phase1', 'm3', 'f09', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prj1 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p1',
      })
      const managed1 = await enableProjectBot(env.http, assert, prj1)
      const chief = await env.tokens.pairAgent('chief-f9-4')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed1.botAgentId, prj1.id)

      const opened = await bot.mcp.expectToolOk('session_open', {
        agent: 'agent-1',
        title: 'Sub',
        writes: true,
      })
      assert.equal(env.device.calls.sessionOpen.at(-1).cwd, '/work/p1')
      const sesId = opened.session_id ?? opened.sessionId ?? opened.session?.id
      assert.ok(sesId)

      await bot.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'build it',
        request_id: 'req-pb-1',
      })
      const rcps = await env.db.query(
        `SELECT reply_to, project_id, dispatch_depth FROM agent_dispatch_receipts WHERE project_id=$1`,
        [prj1.id],
      )
      assert.ok(rcps.rows.length >= 1)
      assert.equal(rcps.rows[0].reply_to, 'bot')
      assert.equal(rcps.rows[0].project_id, prj1.id)
      assert.ok(rcps.rows[0].dispatch_depth >= 1)
    },
  })

  registry.add({
    id: 't1-f09-05',
    tier: 1,
    feature: 9,
    name: 'project_status_update, proposal_create, agent_stop & project_escalate work for Project Bot',
    tags: ['phase1', 'm3', 'f09', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prj1 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p1',
      })
      await env.device.upsertSession('ses_bot_child', {
        cwd: '/work/p1',
        state: 'running',
        startedBy: 'chief',
      })

      const managed1 = await enableProjectBot(env.http, assert, prj1)
      const chief = await env.tokens.pairAgent('chief-f9-5')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed1.botAgentId, prj1.id)

      const sse = await env.openSse('/api/v1/client/events')
      await bot.mcp.expectToolOk('project_status_update', {
        status_summary: 'Phase 1 green',
        status_meta: { focus: 'tests' },
      })
      await sse.waitForEvent((e) => e.data?.type === 'project_status_updated' && e.data?.projectId === prj1.id)
      sse.close()

      const propRes = await bot.mcp.expectToolOk('proposal_create', {
        title: 'Refactor auth',
        feasible: true,
        reason: 'Needs user approval',
        message: 'Extract middleware in /work/p1',
        goal: 'Extract middleware',
        done_when: ['Tests pass'],
        target: { mode: 'new', agent: 'agent-1', device: env.device.deviceId, cwd: '/work/p1' },
      })
      const propId = propRes.proposal?.id ?? propRes.id
      assert.ok(propId)
      assert.equal(propRes.proposal?.target?.projectId, prj1.id)
      assert.equal(propRes.proposal?.target?.deviceId, env.device.deviceId)
      assert.equal(propRes.proposal?.target?.cwd, '/work/p1')
      const extInboxRes = await env.http.get('/api/v1/extraction/inbox')
      assert.equal(extInboxRes.status, 200, extInboxRes.text)
      assert.ok(
        extInboxRes.body.proposals.some(
          (p) =>
            p.id === propId &&
            p.title === 'Refactor auth' &&
            p.candidateId === undefined &&
            p.target?.projectId === prj1.id &&
            p.target?.deviceId === env.device.deviceId &&
            p.target?.cwd === '/work/p1',
        ),
      )

      await bot.mcp.expectToolOk('agent_stop', { session: 'ses_bot_child', reason: 'done' })
      assert.equal(env.device.calls.sessionStop.length, 1)

      await bot.mcp.expectToolOk('project_escalate', {
        kind: 'out_of_scope',
        subject: 'Cross-device coordination',
        summary: 'need cross-device',
      })
      const wakes = await env.db.query(
        `SELECT target_agent_id, text FROM chief_wakes WHERE target_agent_id IS NULL ORDER BY id DESC LIMIT 5`,
      )
      assert.ok(wakes.rows.some((w) => w.text.includes('need cross-device') && w.text.includes('Cross-device coordination')))
    },
  })

  // ── Feature 10: project_todo_add append-only tool ─────────────────────────────────────────────────────
  registry.add({
    id: 't1-f10-01',
    tier: 1,
    feature: 10,
    name: 'project_todo_add appends formatted todo to bound doc ## 待办 preserving existing items',
    tags: ['phase1', 'm3', 'f10', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await seedProjectDoc(env, 'projects/alpha', 'Alpha')
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        slug: 'alpha',
        docPath: 'projects/alpha',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f10-1')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const res = await bot.mcp.expectToolOk('project_todo_add', {
        text: 'Add E2E tests',
        due: '2026-12-01',
        prio: 'high',
      })
      assert.equal(res.doc_path, 'projects/alpha')
      assert.ok(res.todo_id)
      assert.ok(res.changeset_id)

      const doc = (await env.http.get('/api/v1/docs/projects/alpha')).body.doc
      assert.ok(doc.body.includes('- [ ] existing item'))
      assert.ok(doc.body.includes('- [ ] Add E2E tests @due(2026-12-01) @prio(high)'))
    },
  })

  registry.add({
    id: 't1-f10-02',
    tier: 1,
    feature: 10,
    name: 'project_todo_add with notes & acceptance creates companion detail doc & wikilink',
    tags: ['phase1', 'm3', 'f10', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await seedProjectDoc(env, 'projects/alpha', 'Alpha')
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        slug: 'alpha',
        docPath: 'projects/alpha',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f10-2')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const res = await bot.mcp.expectToolOk('project_todo_add', {
        text: 'Benchmark latency',
        notes: 'Compare p95 before/after',
        acceptance: ['p95 < 50ms'],
      })
      const doc = (await env.http.get('/api/v1/docs/projects/alpha')).body.doc
      const match = /\[\[(projects\/alpha\/[^|\]]+)\|详情\]\]/.exec(doc.body)
      assert.ok(match, `Expected companion wikilink in:\n${doc.body}`)
      const detail = await env.http.get(`/api/v1/docs/${match[1]}`)
      assert.equal(detail.status, 200, detail.text)
      assert.ok(detail.body.doc.body.includes('Compare p95 before/after'))
      assert.ok(detail.body.doc.body.includes('p95 < 50ms'))
      assert.ok(res.changeset_id)
    },
  })

  registry.add({
    id: 't1-f10-03',
    tier: 1,
    feature: 10,
    name: 'project_todo_add on unbound project (docPath=null) writes to inbox/tasks with @project & provenance',
    tags: ['phase1', 'm3', 'f10', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await env.commitDoc(
        'inbox/tasks',
        '---\ntype: tasks\ncreated: 2026-11-29\nsummary: Inbox tasks\n---\n# 待办\n\n## 待办\n- [ ] manual task\n',
      )
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/gamma',
        slug: 'gamma',
        docPath: null,
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f10-3')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const res = await bot.mcp.expectToolOk('project_todo_add', {
        text: 'Triage bug',
        prio: 'medium',
      })
      assert.equal(res.doc_path, 'inbox/tasks')
      const doc = (await env.http.get('/api/v1/docs/inbox/tasks')).body.doc
      assert.ok(doc.body.includes('- [ ] manual task'))
      assert.ok(doc.body.includes('@project(gamma)'))
      assert.ok(doc.body.includes(`<!-- from:project-bot:${project.id} -->`))
    },
  })

  registry.add({
    id: 't1-f10-04',
    tier: 1,
    feature: 10,
    name: 'project_todo_add changeset_id is atomically revertible via /api/v1/docs/revert',
    tags: ['phase1', 'm3', 'f10', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const original = await seedProjectDoc(env, 'projects/alpha', 'Alpha')
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        slug: 'alpha',
        docPath: 'projects/alpha',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f10-4')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const addRes = await bot.mcp.expectToolOk('project_todo_add', { text: 'Undoable task' })
      const revRes = await env.http.post(`/api/v1/docs/revert/${addRes.changeset_id}`, { session: 'ui' })
      assert.equal(revRes.status, 200, revRes.text)
      assert.equal(revRes.body.ok, true)

      const after = (await env.http.get('/api/v1/docs/projects/alpha')).body.doc
      assert.equal(after.body, original)
    },
  })

  registry.add({
    id: 't1-f10-05',
    tier: 1,
    feature: 10,
    name: 'Sequential project_todo_add calls append in order without disturbing prose or done items',
    tags: ['phase1', 'm3', 'f10', 'mcp'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const prose = 'Important user rationale paragraph.'
      await env.commitDoc(
        'projects/alpha',
        `---\ntype: project\ncreated: 2026-11-29\nstatus: active\nsummary: Alpha\n---\n# Alpha\n\n## 目标\n${prose}\n\n## 下一步\n1. One\n\n## 待办\n- [x] done item\n- [ ] open item\n\n## 近期日志\n- log\n`,
      )
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        slug: 'alpha',
        docPath: 'projects/alpha',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f10-5')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      for (const t of ['Seq 1', 'Seq 2', 'Seq 3']) {
        await bot.mcp.expectToolOk('project_todo_add', { text: t })
      }
      const doc = (await env.http.get('/api/v1/docs/projects/alpha')).body.doc.body
      assert.ok(doc.includes(prose))
      assert.ok(doc.includes('- [x] done item'))
      assert.ok(doc.includes('- [ ] open item'))
      const i1 = doc.indexOf('Seq 1')
      const i2 = doc.indexOf('Seq 2')
      const i3 = doc.indexOf('Seq 3')
      assert.ok(i1 > 0 && i2 > i1 && i3 > i2, 'Sequential todos out of order')
    },
  })

  // ── Feature 11: anywhere-bridge project board & wake routing ──────────────────────────────────────────
  registry.add({
    id: 't1-f11-01',
    tier: 1,
    feature: 11,
    name: 'bot-host provisions Project Bot token, enforces policy & excludes Project Bots from Chief MCP sync',
    tags: ['phase1', 'm2', 'f11', 'bridge'],
    async run({ makeEnv, dsh, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p1',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f11-1')
      const botHost = await dsh.importAgentRuntimeModule('agents/runtime/bot-host.mjs')
      const mcpSync = await dsh.importAgentRuntimeModule('agents/runtime/mcp-sync.mjs')
      assert.equal(
        typeof botHost.provisionProjectBot,
        'function',
        'agents/runtime/bot-host.mjs must export provisionProjectBot',
      )
      assert.equal(
        typeof botHost.provisionProjectBotToken,
        'function',
        'agents/runtime/bot-host.mjs must export provisionProjectBotToken',
      )

      const provisioned = await botHost.provisionProjectBot({
        hubUrl: env.baseUrl,
        chiefToken: chief.token,
        agentId: managed.botAgentId,
        projectId: project.id,
      })
      assert.ok(provisioned && typeof provisioned === 'object', 'provisionProjectBot must return config object')
      assert.equal(provisioned.agentId, managed.botAgentId)
      assert.equal(provisioned.projectId, project.id)
      assert.ok(typeof provisioned.token === 'string' && provisioned.token.startsWith('aat_'))
      assert.ok(Array.isArray(provisioned.tools) && provisioned.tools.includes('project_board'))
      env.secrets.track(provisioned.token)

      const tok = await botHost.provisionProjectBotToken({
        hubUrl: env.baseUrl,
        chiefToken: chief.token,
        agentId: managed.botAgentId,
        projectId: project.id,
      })
      assert.ok(typeof tok === 'string' && tok.startsWith('aat_'), 'provisionProjectBotToken must return token string')
      env.secrets.track(tok)

      const pbotRecord = {
        id: managed.botAgentId,
        name: 'PBot',
        role: botHost.DEFAULT_BOT_ROLE,
        brief: botHost.PROJECT_BOT_BRIEF,
        projectId: project.id,
        sessionId: 'ses_pbot_f11_1',
      }
      assert.equal(botHost.isProjectBot(pbotRecord), true, 'isProjectBot must identify Project Bot record')
      assert.equal(
        botHost.isProjectBot({ id: 'ag_chief', name: botHost.CHIEF_BOT_NAME }),
        false,
        'isProjectBot must not match Chief',
      )

      // planBotAgentSync retains DEFAULT_BOT_ROLE bots in node.hello so Core can route sessions to botAgentId
      const syncPlan = botHost.planBotAgentSync({ agents: [], bots: [pbotRecord] })
      assert.equal(syncPlan.add.length, 1)
      assert.equal(syncPlan.add[0].id, managed.botAgentId)

      // Chief/user MCP sync and AnywhereBridge must strictly exclude Project Bots
      const synced = []
      const unmounted = []
      const chiefBot = { id: 'ag_chief', name: botHost.CHIEF_BOT_NAME, sessionId: 'ses_chief_f11_1' }
      const ctrl = mcpSync.createHostMcpSyncController({
        api: async (endpoint) => (endpoint === 'state' ? { bots: { [chiefBot.id]: chiefBot, [pbotRecord.id]: pbotRecord } } : {}),
        chief: chiefBot,
        chiefId: chiefBot.sessionId,
        projectBotsByAgentId: new Map([[managed.botAgentId, { projectId: project.id, botAgentId: managed.botAgentId }]]),
        resolveAgent: async (sid) => ({ id: sid, ctx: {} }),
        bridge: {
          mountedAgentIds: () => [],
          syncAgent: async (id, _ctx, mounts) => synced.push({ id, mounts }),
          unmountAgent: async (id) => unmounted.push(id),
          getAgentStatuses: () => [],
          close: async () => {},
        },
      })
      await ctrl.handleSync({
        revision: '1',
        agents: {
          chief: [{ serverId: 's1', slug: 's1', name: 'S1', transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp' }],
          [managed.botAgentId]: [{ serverId: 's2', slug: 's2', name: 'S2', transport: 'streamable-http', url: 'http://127.0.0.1:2/mcp' }],
        },
      })
      assert.ok(synced.some((s) => s.id === 'chief'), 'Chief should receive user MCP sync')
      assert.ok(!synced.some((s) => s.id === managed.botAgentId), 'Project Bot must be excluded from Chief/user MCP sync')
      assert.ok(unmounted.includes(managed.botAgentId), 'Project Bot must be unmounted during MCP sync')

      const { AnywhereBridge } = await import(join(rootDir, 'agents/src/bridge.ts'))
      const { resolveConfig } = await import(join(rootDir, 'agents/src/config.ts'))
      const { StaticChiefLocator } = await import(join(rootDir, 'agents/src/locator.ts'))
      const mountedSessions = []
      const bridge = new AnywhereBridge({
        config: resolveConfig({ hubUrl: env.baseUrl, token: chief.token, mountMcp: true, wakeOnEvents: false }),
        host: {
          makeMessage: (text, kind) => ({ text, kind }),
          mountMcp: async (agent) => { mountedSessions.push(agent.id) },
          agentOf: async () => undefined,
        },
        locator: new StaticChiefLocator([chiefBot.sessionId], {
          botSessions: { [managed.botAgentId]: [pbotRecord.sessionId] },
          projectBotAgentIds: [managed.botAgentId],
        }),
      })
      await bridge.onAgentCreated({ id: chiefBot.sessionId, followup() {} })
      await bridge.onAgentCreated({ id: pbotRecord.sessionId, followup() {} })
      assert.deepEqual(mountedSessions, [chiefBot.sessionId], 'AnywhereBridge must mount Chief MCP only on Chief, never Project Bot')
    },
  })

  registry.add({
    id: 't1-f11-02',
    tier: 1,
    feature: 11,
    name: 'AnywhereBridge onPreStep injects scoped Project Board on step 1 and re-injects on change',
    tags: ['phase1', 'm2', 'f11', 'bridge'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p1',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f11-2')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const { AnywhereBridge } = await import(join(rootDir, 'agents/src/bridge.ts'))
      const { resolveConfig } = await import(join(rootDir, 'agents/src/config.ts'))
      const { StaticChiefLocator } = await import(join(rootDir, 'agents/src/locator.ts'))

      const pbotAgent = { id: 'ses_pbot_f11_2', followup() {} }
      const cfg = resolveConfig({
        hubUrl: env.baseUrl,
        token: chief.token,
        wakeTransport: 'queue',
        injectVault: false,
        mountMcp: false,
      })
      const bridge = new AnywhereBridge({
        config: cfg,
        host: {
          makeMessage: (text, kind) => ({ text, kind }),
          mountMcp: async () => {},
          agentOf: async (id) => (id === pbotAgent.id ? pbotAgent : undefined),
        },
        locator: new StaticChiefLocator([], {
          botSessions: { [managed.botAgentId]: [pbotAgent.id] },
          projectBotAgentIds: [managed.botAgentId],
        }),
      })

      const ac = new AbortController()
      const m1 = await bridge.onPreStep({ agent: pbotAgent, turn: 1, step: 1, signal: ac.signal })
      assert.ok(m1.length >= 2, `Expected time + scoped project board on turn 1 step 1, got ${m1.length}`)
      assert.ok(m1.some((m) => String(m.text).includes(project.id) || String(m.text).includes(project.name)))

      const m2 = await bridge.onPreStep({ agent: pbotAgent, turn: 1, step: 2, signal: ac.signal })
      assert.equal(m2.length, 0)

      const m3 = await bridge.onPreStep({ agent: pbotAgent, turn: 2, step: 1, signal: ac.signal })
      assert.ok(!m3.some((m) => m.kind === 'anywhere-digest'), 'Unchanged board should be skipped on turn 2')

      await bot.mcp.expectToolOk('project_status_update', { status_summary: 'Updated status X' })
      const m4 = await bridge.onPreStep({ agent: pbotAgent, turn: 3, step: 1, signal: ac.signal })
      assert.ok(
        m4.some((m) => String(m.text).includes('Updated status X')),
        'Updated Project Board should re-inject on turn 3',
      )
    },
  })

  registry.add({
    id: 't1-f11-03',
    tier: 1,
    feature: 11,
    name: 'AnywhereBridge wakeTick routes target_agent_id wake strictly to Project Bot session',
    tags: ['phase1', 'm2', 'f11', 'bridge'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p1',
      })
      const chief = await env.tokens.pairAgent('chief-f11-3')

      const wakeId = await env.core.chief.wakes.enqueue({
        kind: 'project_dispatch',
        text: 'Investigate auth',
        targetAgentId: 'ag_pbot_f11_3',
        payload: { projectId: project.id },
      })
      assert.ok(wakeId)

      const { AnywhereBridge } = await import(join(rootDir, 'agents/src/bridge.ts'))
      const { resolveConfig } = await import(join(rootDir, 'agents/src/config.ts'))
      const { StaticChiefLocator } = await import(join(rootDir, 'agents/src/locator.ts'))

      const chiefMsgs = []
      const botMsgs = []
      const chiefAgent = { id: 'ses_chief', followup: (m) => chiefMsgs.push(m) }
      const botAgent = { id: 'ses_pbot', followup: (m) => botMsgs.push(m) }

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
          agentOf: async (id) => (id === 'ses_chief' ? chiefAgent : id === 'ses_pbot' ? botAgent : undefined),
        },
        locator: new StaticChiefLocator(['ses_chief'], {
          botSessions: { ag_pbot_f11_3: ['ses_pbot'] },
          projectBotAgentIds: ['ag_pbot_f11_3'],
        }),
      })

      bridge.start()
      try {
        await env.waitFor(() => botMsgs.length > 0, 'Project Bot wake delivery', 10_000)
        assert.equal(chiefMsgs.length, 0)
        assert.ok(String(botMsgs[0].text).includes('Investigate auth'))
        await env.waitFor(async () => {
          const r = await env.db.query(`SELECT status FROM chief_wakes WHERE id=$1`, [wakeId])
          return r.rows[0]?.status === 'acked'
        }, 'wake acked')
      } finally {
        await bridge.stop()
      }
    },
  })

  registry.add({
    id: 't1-f11-04',
    tier: 1,
    feature: 11,
    name: 'Project Bot agent_send reply_to="bot" loops receipt wake back to Project Bot session',
    tags: ['phase1', 'm2', 'f11', 'bridge'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p1',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f11-4')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const sendOut = await bot.mcp.expectToolOk('agent_send', {
        agent: 'agent-1',
        message: 'build module',
        request_id: 'req-loop-1',
      })
      const childSes = sendOut.session_id ?? sendOut.sessionId ?? sendOut.session?.id
      const childInputId = sendOut.input_id ?? env.device.calls.sessionSend.at(-1)?.inputId
      assert.ok(childSes && childInputId)

      const now = Date.now()
      await env.device.appendEvents(childSes, [
        env.ev(childSes, 'user_message', 1, {
          inputId: childInputId,
          input: 'build module',
          evidence: 'acknowledged',
          origin: { kind: 'automation', source: 'project_bot' },
          receivedAt: now,
        }),
        env.ev(childSes, 'turn_started', 2, { input: 'build module', receivedAt: now + 1 }),
        env.ev(childSes, 'text_delta', 3, { text: 'module built ok', receivedAt: now + 2 }),
        env.ev(childSes, 'turn_ended', 4, { outcome: { kind: 'completed' }, receivedAt: now + 3 }),
      ])

      await env.waitFor(async () => {
        const w = await env.db.query(
          `SELECT id, target_agent_id FROM chief_wakes WHERE target_agent_id=$1`,
          [managed.botAgentId],
        )
        return w.rows.length > 0
      }, 'reply_to=bot wake enqueued', 10_000)

      const { AnywhereBridge } = await import(join(rootDir, 'agents/src/bridge.ts'))
      const { resolveConfig } = await import(join(rootDir, 'agents/src/config.ts'))
      const { StaticChiefLocator } = await import(join(rootDir, 'agents/src/locator.ts'))
      const chiefMsgs = []
      const botMsgs = []
      const bridge = new AnywhereBridge({
        config: resolveConfig({ hubUrl: env.baseUrl, token: chief.token, wakeTransport: 'queue', mountMcp: false, wakeOnEvents: false }),
        host: {
          makeMessage: (text, kind) => ({ text, kind }),
          mountMcp: async () => {},
          agentOf: async (id) =>
            id === 'ses_chief'
              ? { id, followup: (m) => chiefMsgs.push(m) }
              : id === 'ses_pbot'
                ? { id, followup: (m) => botMsgs.push(m) }
                : undefined,
        },
        locator: new StaticChiefLocator(['ses_chief'], {
          botSessions: { [managed.botAgentId]: ['ses_pbot'] },
          projectBotAgentIds: [managed.botAgentId],
        }),
      })
      bridge.start()
      try {
        await env.waitFor(() => botMsgs.length > 0, 'bot wake delivered', 10_000)
        assert.equal(chiefMsgs.length, 0)
      } finally {
        await bridge.stop()
      }
    },
  })

  registry.add({
    id: 't1-f11-05',
    tier: 1,
    feature: 11,
    name: 'Concurrent Chief + multiple Project Bot wakes route cleanly without cross-talk',
    tags: ['phase1', 'm2', 'f11', 'bridge'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const chief = await env.tokens.pairAgent('chief-f11-5')
      const wChief = await env.core.chief.wakes.enqueue({ kind: 'turn_done', text: 'for-chief' })
      const wA = await env.core.chief.wakes.enqueue({ kind: 'project_dispatch', text: 'for-botA', targetAgentId: 'ag_bot_a' })
      const wB = await env.core.chief.wakes.enqueue({ kind: 'project_dispatch', text: 'for-botB', targetAgentId: 'ag_bot_b' })

      const { AnywhereBridge } = await import(join(rootDir, 'agents/src/bridge.ts'))
      const { resolveConfig } = await import(join(rootDir, 'agents/src/config.ts'))
      const { StaticChiefLocator } = await import(join(rootDir, 'agents/src/locator.ts'))

      const delivered = { chief: [], a: [], b: [] }
      const bridge = new AnywhereBridge({
        config: resolveConfig({ hubUrl: env.baseUrl, token: chief.token, wakeTransport: 'queue', mountMcp: false, wakeOnEvents: false }),
        host: {
          makeMessage: (text, kind) => ({ text, kind }),
          mountMcp: async () => {},
          agentOf: async (id) => ({
            id,
            followup: (m) => {
              if (id === 'ses_chief') delivered.chief.push(m.text)
              else if (id === 'ses_bot_a') delivered.a.push(m.text)
              else if (id === 'ses_bot_b') delivered.b.push(m.text)
            },
          }),
        },
        locator: new StaticChiefLocator(['ses_chief'], {
          botSessions: { ag_bot_a: ['ses_bot_a'], ag_bot_b: ['ses_bot_b'] },
          projectBotAgentIds: ['ag_bot_a', 'ag_bot_b'],
        }),
      })

      bridge.start()
      try {
        await env.waitFor(
          () => delivered.chief.length > 0 && delivered.a.length > 0 && delivered.b.length > 0,
          'all 3 wakes delivered',
          10_000,
        )
        assert.ok(delivered.chief.join(' ').includes('for-chief') && !delivered.chief.join(' ').includes('for-bot'))
        assert.ok(delivered.a.join(' ').includes('for-botA') && !delivered.a.join(' ').includes('for-botB'))
        assert.ok(delivered.b.join(' ').includes('for-botB') && !delivered.b.join(' ').includes('for-botA'))
        await env.waitFor(async () => {
          const r = await env.db.query(`SELECT id, status FROM chief_wakes WHERE id = ANY($1::int[])`, [[wChief, wA, wB]])
          return r.rows.length === 3 && r.rows.every((row) => row.status === 'acked')
        }, 'all 3 wakes acked', 10_000)
        const acked = await env.db.query(`SELECT id, status FROM chief_wakes WHERE id = ANY($1::int[])`, [[wChief, wA, wB]])
        assert.equal(acked.rows.length, 3)
        assert.ok(acked.rows.every((r) => r.status === 'acked'))
      } finally {
        await bridge.stop()
      }
    },
  })
}
