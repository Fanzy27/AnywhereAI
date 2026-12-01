import { randomBytes } from 'node:crypto'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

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

async function seedProjectDoc(env, path, title = 'Doc') {
  const body = [
    '---', 'type: project', 'created: 2026-11-29', 'status: active', `summary: ${title}`, '---',
    `# ${title}`, '', '## 目标', 'Goal.', '', '## 下一步', '1. One', '', '## 待办', '- [ ] existing', '', '## 近期日志', '- log', '',
  ].join('\n')
  await env.commitDoc(path, body)
  return body
}

function assertNotStub404(res, assert, label = 'response') {
  assert.notEqual(
    res.body?.error?.message,
    'no such route',
    `False-pass guard tripped (${label}): Fastify returned "no such route" because route is not implemented`,
  )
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
  // ── Feature 1 Boundaries ──────────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't2-f01-01',
    tier: 2,
    feature: 1,
    name: 'Active & paused (device_id, root_path) collision rejected with 409 E_CONFLICT',
    tags: ['phase1', 'm1', 'f01', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/app',
        slug: 'app-1',
      })
      const dup1 = await env.http.post('/api/v1/projects', {
        deviceId: env.device.deviceId,
        rootPath: '/work/app',
        slug: 'app-2',
      })
      env.http.expectError(dup1, 409, 'E_CONFLICT')

      const pauseRes = await env.http.patch(`/api/v1/projects/${project.id}`, { status: 'paused' })
      assert.equal(pauseRes.status, 200)
      const dup2 = await env.http.post('/api/v1/projects', {
        deviceId: env.device.deviceId,
        rootPath: '/work/app',
        slug: 'app-3',
      })
      env.http.expectError(dup2, 409, 'E_CONFLICT')

      const cnt = await env.db.query(
        `SELECT count(*)::int AS n FROM projects WHERE device_id=$1 AND root_path='/work/app' AND status<>'archived'`,
        [env.device.deviceId],
      )
      assert.equal(cnt.rows[0].n, 1)
    },
  })

  registry.add({
    id: 't2-f01-02',
    tier: 2,
    feature: 1,
    name: 'Path normalization prevents trailing-slash and dot-segment duplicate bypass',
    tags: ['phase1', 'm1', 'f01', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/norm/',
        slug: 'norm-1',
      })
      assert.equal(project.rootPath, '/work/norm')

      for (const [idx, variant] of ['/work/norm', '/work/norm///'].entries()) {
        const res = await env.http.post('/api/v1/projects', {
          deviceId: env.device.deviceId,
          rootPath: variant,
          slug: `norm-dup-${idx}`,
        })
        env.http.expectError(res, 409, 'E_CONFLICT')
      }

      const dotRes = await env.http.post('/api/v1/projects', {
        deviceId: env.device.deviceId,
        rootPath: '/work/./norm/',
        slug: 'norm-dot',
      })
      assert.ok(dotRes.status === 400 || dotRes.status === 409, `Expected 400 or 409, got ${dotRes.status}: ${dotRes.text}`)
    },
  })

  registry.add({
    id: 't2-f01-03',
    tier: 2,
    feature: 1,
    name: 'Global slug uniqueness enforced even against archived projects (409 E_CONFLICT)',
    tags: ['phase1', 'm1', 'f01', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/one',
        slug: 'unique-s',
      })
      const arch = await env.http.del(`/api/v1/projects/${project.id}`)
      assert.equal(arch.status, 200)

      const dup = await env.http.post('/api/v1/projects', {
        deviceId: env.device.deviceId,
        rootPath: '/work/two',
        slug: 'unique-s',
      })
      env.http.expectError(dup, 409, 'E_CONFLICT')
    },
  })

  registry.add({
    id: 't2-f01-04',
    tier: 2,
    feature: 1,
    name: 'Invalid CHECK enums, empty/overlong name/rootPath & missing device rejected',
    tags: ['phase1', 'm1', 'f01', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      // Precondition: projects route mounted
      const pre = await env.http.get('/api/v1/projects')
      assert.equal(pre.status, 200, `Precondition failed: ${pre.text}`)

      const badPayloads = [
        { deviceId: env.device.deviceId, rootPath: '/work/b1', autonomyMode: 'yolo' },
        { deviceId: env.device.deviceId, rootPath: '/work/b2', defaultPermission: 'admin' },
        { deviceId: env.device.deviceId, rootPath: '/work/b3', name: '' },
        { deviceId: env.device.deviceId, rootPath: '/work/b4', name: 'a'.repeat(201) },
        { deviceId: env.device.deviceId, rootPath: '' },
      ]
      for (const body of badPayloads) {
        const res = await env.http.post('/api/v1/projects', body)
        env.http.expectError(res, 400, 'E_VALIDATION')
      }

      const ghost = await env.http.post('/api/v1/projects', {
        deviceId: 'dev_ghost',
        rootPath: '/work/ghost',
      })
      assertNotStub404(ghost, assert, 'dev_ghost')
      env.http.expectError(ghost, 404, 'E_NOT_FOUND')

      await assert.rejects(
        env.db.query(
          `INSERT INTO projects(id, name, slug, device_id, root_path, autonomy_mode, created_at, updated_at)
           VALUES ('prj_bad_chk', 'Bad', 'bad-chk', $1, '/work/badchk', 'yolo', 1, 1)`,
          [env.device.deviceId],
        ),
        (err) => err?.code === '23514',
      )
      await assert.rejects(
        env.db.query(
          `INSERT INTO projects(id, name, slug, device_id, root_path, created_at, updated_at)
           VALUES ('prj_bad_fk', 'BadFK', 'bad-fk', 'dev_ghost', '/work/badfk', 1, 1)`,
        ),
        (err) => err?.code === '23503',
      )
    },
  })

  registry.add({
    id: 't2-f01-05',
    tier: 2,
    feature: 1,
    name: 'Unarchiving project into occupied (device_id, root_path) returns 409 E_CONFLICT',
    tags: ['phase1', 'm1', 'f01', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: p1 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/rebind',
        slug: 'rebind-1',
      })
      await env.http.del(`/api/v1/projects/${p1.id}`)
      const { project: p2 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/rebind',
        slug: 'rebind-2',
      })
      const unarch = await env.http.patch(`/api/v1/projects/${p1.id}`, { status: 'active' })
      env.http.expectError(unarch, 409, 'E_CONFLICT')

      const g1 = await env.http.get(`/api/v1/projects/${p1.id}`)
      const g2 = await env.http.get(`/api/v1/projects/${p2.id}`)
      assert.equal(g1.body.project.status, 'archived')
      assert.equal(g2.body.project.status, 'active')
    },
  })

  // ── Feature 2 Boundaries ──────────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't2-f02-01',
    tier: 2,
    feature: 2,
    name: 'Invalid sessions.project_pin rejected by SQL CHECK (23514) and REST (400 E_VALIDATION)',
    tags: ['phase1', 'm1', 'f02', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await env.device.upsertSession('ses_pin_bad', { cwd: '/w/x' })
      // Precondition: route mounted
      const pre = await env.http.patch('/api/v1/sessions/ses_pin_bad/project', {
        projectId: null,
        pin: 'detached',
      })
      assert.equal(pre.status, 200, `Precondition failed: ${pre.text}`)

      const badRest = await env.http.patch('/api/v1/sessions/ses_pin_bad/project', {
        projectId: null,
        pin: 'invalid',
      })
      env.http.expectError(badRest, 400, 'E_VALIDATION')

      await assert.rejects(
        env.db.query(`UPDATE sessions SET project_pin = 'pinned' WHERE id='ses_pin_bad'`),
        (err) => err?.code === '23514',
      )
      await assert.rejects(
        env.db.query(`UPDATE sessions SET project_pin = '' WHERE id='ses_pin_bad'`),
        (err) => err?.code === '23514',
      )
    },
  })

  registry.add({
    id: 't2-f02-02',
    tier: 2,
    feature: 2,
    name: 'Invalid agent_dispatch_receipts.reply_to values rejected with CHECK 23514',
    tags: ['phase1', 'm1', 'f02', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await env.device.upsertSession('ses_rcp_chk', { cwd: '/w/x' })
      const now = Date.now()
      for (const [idx, badReplyTo] of ['monitor', 'all'].entries()) {
        await assert.rejects(
          env.db.query(
            `INSERT INTO agent_dispatch_receipts(actor, request_id, session_id, input_id, reply_to, agent_id, intent_id, created_at)
             VALUES ('test', $1, 'ses_rcp_chk', $2, $3, 'agent-1', $4, $5)`,
            [`req_bad_${badReplyTo}`, `inp_bad_${badReplyTo}`, badReplyTo, idx + 1, now],
          ),
          (err) => err?.code === '23514',
        )
      }
      await env.db.query(
        `INSERT INTO agent_dispatch_receipts(actor, request_id, session_id, input_id, reply_to, agent_id, intent_id, created_at)
         VALUES ('test', 'req_ok_bot', 'ses_rcp_chk', 'inp_ok_bot', 'bot', 'agent-1', 99, $1)`,
        [now],
      )
    },
  })

  registry.add({
    id: 't2-f02-03',
    tier: 2,
    feature: 2,
    name: 'Negative agent_dispatch_receipts.dispatch_depth rejected with CHECK 23514',
    tags: ['phase1', 'm1', 'f02', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await env.device.upsertSession('ses_depth_chk', { cwd: '/w/x' })
      await assert.rejects(
        env.db.query(
          `INSERT INTO agent_dispatch_receipts(actor, request_id, session_id, input_id, reply_to, agent_id, dispatch_depth, intent_id, created_at)
           VALUES ('test', 'req_neg_d', 'ses_depth_chk', 'inp_neg_d', 'bot', 'agent-1', -1, 1, $1)`,
          [Date.now()],
        ),
        (err) => err?.code === '23514',
      )
    },
  })

  registry.add({
    id: 't2-f02-04',
    tier: 2,
    feature: 2,
    name: 'Deleting project sets NULL on sessions/digest_head/receipts while cascading device_tokens',
    tags: ['phase1', 'm1', 'f02', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const now = Date.now()
      await env.db.query(
        `INSERT INTO projects(id, name, slug, device_id, root_path, created_at, updated_at)
         VALUES ('prj_mix', 'Mix', 'mix', $1, '/w/mix', $2, $2)`,
        [env.device.deviceId, now],
      )
      await env.db.query(
        `INSERT INTO sessions(id, agent_id, device_id, title, state, started_by, writes, project_id, created_at, last_at)
         VALUES ('ses_mix', 'agent-1', $1, 'M', 'idle', 'you', false, 'prj_mix', $2, $2)`,
        [env.device.deviceId, now],
      )
      await env.db.query(
        `INSERT INTO session_digest_head(session_id, agent_id, device_id, project_id)
         VALUES ('ses_mix', 'agent-1', $1, 'prj_mix')`,
        [env.device.deviceId],
      )
      await env.db.query(
        `INSERT INTO agent_dispatch_receipts(actor, request_id, session_id, input_id, reply_to, agent_id, project_id, intent_id, created_at)
         VALUES ('test', 'req_mix', 'ses_mix', 'inp_mix', 'bot', 'agent-1', 'prj_mix', 1, $1)`,
        [now],
      )
      await env.db.query(
        `INSERT INTO device_tokens(id, device_id, role, hash, prefix, issued_at, scope, agent_scope, agent_id, project_id)
         VALUES ('tok_mix', $1, 'client', $2, 'aat_mix12', $3, 'read', true, 'ag_mix', 'prj_mix')`,
        [env.device.deviceId, randomBytes(32).toString('hex'), now],
      )

      await env.db.query(`DELETE FROM projects WHERE id='prj_mix'`)
      assert.equal((await env.db.query(`SELECT project_id FROM sessions WHERE id='ses_mix'`)).rows[0].project_id, null)
      assert.equal((await env.db.query(`SELECT project_id FROM session_digest_head WHERE session_id='ses_mix'`)).rows[0].project_id, null)
      assert.equal(
        (await env.db.query(`SELECT project_id FROM agent_dispatch_receipts WHERE actor='test' AND request_id='req_mix'`)).rows[0].project_id,
        null,
      )
      assert.equal((await env.db.query(`SELECT id FROM device_tokens WHERE id='tok_mix'`)).rows.length, 0)
    },
  })

  registry.add({
    id: 't2-f02-05',
    tier: 2,
    feature: 2,
    name: 'Uncommitted baseline 0047_mcp_servers & 0048_session_commands_and_modes preserved intact',
    tags: ['phase1', 'm1', 'f02', 'boundary', 'r1'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 0 })
      const tables = new Set(
        (await env.db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public'`)).rows.map((r) => r.table_name),
      )
      assert.ok(tables.has('mcp_servers'), '0047 mcp_servers table missing')
      const sesCols = new Set(
        (await env.db.query(`SELECT column_name FROM information_schema.columns WHERE table_name='sessions'`)).rows.map((r) => r.column_name),
      )
      assert.ok(sesCols.has('commands'), '0048 sessions.commands column missing')
      assert.ok(sesCols.has('available_modes'), '0048 sessions.available_modes column missing')
      const mcpServersRes = await env.http.get('/api/v1/mcp-servers')
      assert.equal(mcpServersRes.status, 200, mcpServersRes.text)
    },
  })

  // ── Feature 3 Boundaries ──────────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't2-f03-01',
    tier: 2,
    feature: 3,
    name: 'Sibling prefix boundary: /tmp/foo never matches /tmp/foo-bar, /tmp/foo_2, or /tmp/fo',
    tags: ['phase1', 'm1', 'f03', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/tmp/foo',
      })
      for (const cwd of ['/tmp/foo-bar', '/tmp/foo-bar/src', '/tmp/foo_2', '/tmp/fo']) {
        const res = await env.http.post('/api/v1/sessions', {
          deviceId: env.device.deviceId,
          agentId: 'agent-1',
          cwd,
        })
        assert.equal(res.status, 201)
        assert.equal(res.body.session.projectId ?? null, null, `cwd ${cwd} falsely matched /tmp/foo`)
      }
    },
  })

  registry.add({
    id: 't2-f03-02',
    tier: 2,
    feature: 3,
    name: 'Cross-device identical root_path never auto-attributes to another device project',
    tags: ['phase1', 'm1', 'f03', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 2 })
      const [devA, devB] = env.devices
      await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/repo',
      })
      const res = await env.http.post('/api/v1/sessions', {
        deviceId: devB.deviceId,
        agentId: 'agent-1',
        cwd: '/work/repo',
      })
      assert.equal(res.status, 201)
      assert.equal(res.body.session.projectId ?? null, null)
    },
  })

  registry.add({
    id: 't2-f03-03',
    tier: 2,
    feature: 3,
    name: 'noProject=true prevents auto-attribution on session open & PATCH cwd',
    tags: ['phase1', 'm1', 'f03', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/repo',
      })
      const s1 = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: '/work/repo',
        noProject: true,
      })
      assert.equal(s1.status, 201)
      assert.equal(s1.body.session.projectId ?? null, null)

      const s2 = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: '/work/repo',
      })
      assert.equal(s2.status, 201)
      assert.equal(s2.body.session.projectId, project.id)

      const p2 = await env.http.patch(`/api/v1/sessions/${s2.body.session.id}`, {
        cwd: '/work/repo/sub',
        noProject: true,
      })
      assert.equal(p2.status, 200)
      assert.equal(p2.body.session.projectId ?? null, null)
    },
  })

  registry.add({
    id: 't2-f03-04',
    tier: 2,
    feature: 3,
    name: 'detached pin survives PATCH cwd changes and core.sessions.sync',
    tags: ['phase1', 'm1', 'f03', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/repo',
        slug: 'repo-root',
      })
      await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/repo/sub',
        slug: 'repo-sub',
      })
      const openRes = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: '/work/repo',
      })
      assert.equal(openRes.body.session.projectId, prjA.id)
      const sesId = openRes.body.session.id

      const det = await env.http.patch(`/api/v1/sessions/${sesId}/project`, {
        projectId: null,
        pin: 'detached',
      })
      assert.equal(det.status, 200)
      assert.equal(det.body.session.projectPin, 'detached')

      const patched = await env.http.patch(`/api/v1/sessions/${sesId}`, { cwd: '/work/repo/sub' })
      assert.equal(patched.status, 200)
      assert.equal(patched.body.session.projectId ?? null, null)
      assert.equal(patched.body.session.projectPin, 'detached')

      const now = Date.now()
      await env.device.rpc('core.sessions.sync', {
        agentId: 'agent-1',
        sessions: [
          {
            id: sesId,
            agentId: 'agent-1',
            deviceId: env.device.deviceId,
            title: 'Detached',
            state: 'idle',
            startedBy: 'you',
            writes: false,
            cwd: '/work/repo/sub',
            noProject: false,
            permissionMode: 'read',
            queued: 0,
            privacy: 'normal',
            kind: 'normal',
            createdAt: now,
            lastAt: now,
            lastSeq: 0,
            turnCount: 0,
            titleSource: 'user',
            pendingCount: 0,
          },
        ],
      })
      const row = await env.db.query(`SELECT project_id, project_pin FROM sessions WHERE id=$1`, [sesId])
      assert.equal(row.rows[0].project_id, null)
      assert.equal(row.rows[0].project_pin, 'detached')
    },
  })

  registry.add({
    id: 't2-f03-05',
    tier: 2,
    feature: 3,
    name: 'manual pin preserved across cwd/sync; archived excluded; Windows backslash path normalized',
    tags: ['phase1', 'm1', 'f03', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/a',
        slug: 'win-a',
      })
      const { project: prjB } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/b',
        slug: 'win-b',
      })
      const s1 = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: '/work/a',
      })
      const sesId = s1.body.session.id
      await env.http.patch(`/api/v1/sessions/${sesId}/project`, { projectId: prjA.id, pin: 'manual' })
      const p1 = await env.http.patch(`/api/v1/sessions/${sesId}`, { cwd: '/work/b' })
      assert.equal(p1.body.session.projectId, prjA.id)
      assert.equal(p1.body.session.projectPin, 'manual')

      await env.http.del(`/api/v1/projects/${prjB.id}`)
      const s2 = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: '/work/b',
      })
      assert.equal(s2.body.session.projectId ?? null, null)

      const { project: prjWin } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: 'C:\\work\\win\\',
        slug: 'win-proj',
      })
      assert.equal(prjWin.rootPath, 'C:/work/win')
      const sWin = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        cwd: 'c:\\work\\win\\sub',
      })
      assert.equal(sWin.status, 201)
      assert.equal(sWin.body.session.projectId, prjWin.id)
    },
  })

  // ── Feature 4 Boundaries ──────────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't2-f04-01',
    tier: 2,
    feature: 4,
    name: 'Offline bound device returns 503 E_DEVICE_OFFLINE without falling back to other online device',
    tags: ['phase1', 'm1', 'f04', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 2 })
      const [devA, devB] = env.devices
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/alpha',
      })
      const openOk = await env.http.post('/api/v1/sessions', {
        deviceId: devA.deviceId,
        agentId: 'agent-1',
        projectId: prjA.id,
        cwd: '/work/alpha',
      })
      assert.equal(openOk.status, 201)
      const sesOnA = openOk.body.session.id

      await devA.disconnect()
      const openFail = await env.http.post('/api/v1/sessions', {
        deviceId: devA.deviceId,
        agentId: 'agent-1',
        projectId: prjA.id,
        cwd: '/work/alpha',
      })
      env.http.expectError(openFail, 503, 'E_DEVICE_OFFLINE')

      const sendFail = await env.http.post(`/api/v1/sessions/${sesOnA}/messages`, {
        text: 'hello',
        when: 'now',
      })
      env.http.expectError(sendFail, 503, 'E_DEVICE_OFFLINE')
      assert.equal(devB.calls.sessionOpen.length, 0)
      assert.equal(devB.calls.sessionSend.length, 0)
    },
  })

  registry.add({
    id: 't2-f04-02',
    tier: 2,
    feature: 4,
    name: 'Cross-device session open targeting projectId on wrong device returns 403 E_FORBIDDEN',
    tags: ['phase1', 'm1', 'f04', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 2 })
      const [devA, devB] = env.devices
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/alpha',
      })
      // Precondition: positive open on devA works
      const pre = await env.http.post('/api/v1/sessions', {
        deviceId: devA.deviceId,
        agentId: 'agent-1',
        projectId: prjA.id,
        cwd: '/work/alpha',
      })
      assert.equal(pre.status, 201)

      const cross = await env.http.post('/api/v1/sessions', {
        deviceId: devB.deviceId,
        agentId: 'agent-1',
        projectId: prjA.id,
        cwd: '/work/alpha',
      })
      env.http.expectError(cross, 403, 'E_FORBIDDEN')
      assert.equal(devB.calls.sessionOpen.length, 0)
    },
  })

  registry.add({
    id: 't2-f04-03',
    tier: 2,
    feature: 4,
    name: 'Out-of-root, sibling prefix, or traversal cwd rejected when opening session with projectId',
    tags: ['phase1', 'm1', 'f04', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const devA = env.device
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/foo',
      })
      // Precondition: valid cwd works
      const pre = await env.http.post('/api/v1/sessions', {
        deviceId: devA.deviceId,
        agentId: 'agent-1',
        projectId: prjA.id,
        cwd: '/work/foo',
      })
      assert.equal(pre.status, 201)
      const countBefore = devA.calls.sessionOpen.length

      for (const badCwd of ['/work/foo-bar', '/work/foo/../outside', '/etc']) {
        const res = await env.http.post('/api/v1/sessions', {
          deviceId: devA.deviceId,
          agentId: 'agent-1',
          projectId: prjA.id,
          cwd: badCwd,
        })
        assert.ok(
          res.status === 400 || res.status === 403,
          `Expected 400/403 for cwd=${badCwd}, got ${res.status}: ${res.text}`,
        )
      }
      assert.equal(devA.calls.sessionOpen.length, countBefore)
    },
  })

  registry.add({
    id: 't2-f04-04',
    tier: 2,
    feature: 4,
    name: 'Cross-device or server-bot defaultAgentId rejected on project create',
    tags: ['phase1', 'm1', 'f04', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          {
            name: 'DevA',
            agents: [
              { id: 'ag_a', kind: 'cli', name: 'AgA', state: 'ready', engine: { runtime: 'claude' }, capabilities: { fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } },
              { id: 'ag_bot', kind: 'server-bot', name: 'BotA', state: 'ready', engine: { runtime: 'dsh' }, capabilities: { fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } },
            ],
          },
          {
            name: 'DevB',
            agents: [
              { id: 'ag_b_only', kind: 'cli', name: 'AgB', state: 'ready', engine: { runtime: 'claude' }, capabilities: { fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } },
            ],
          },
        ],
      })
      const [devA] = env.devices
      const pre = await env.http.get('/api/v1/projects')
      assert.equal(pre.status, 200)

      const r1 = await env.http.post('/api/v1/projects', {
        deviceId: devA.deviceId,
        rootPath: '/w/p1',
        defaultAgentId: 'ag_b_only',
      })
      env.http.expectError(r1, 403, 'E_FORBIDDEN')

      const r2 = await env.http.post('/api/v1/projects', {
        deviceId: devA.deviceId,
        rootPath: '/w/p2',
        defaultAgentId: 'ag_bot',
      })
      env.http.expectError(r2, 400, 'E_VALIDATION')
    },
  })

  registry.add({
    id: 't2-f04-05',
    tier: 2,
    feature: 4,
    name: 'Duplicate agentId ("claude") across two online devices disambiguated by project bound device',
    tags: ['phase1', 'm1', 'f04', 'boundary'],
    async run({ makeEnv, assert }) {
      const sharedAgent = {
        id: 'claude',
        kind: 'cli',
        name: 'Claude',
        state: 'ready',
        engine: { runtime: 'claude' },
        capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
      }
      const env = await makeEnv({
        devices: [
          { name: 'MacA', agents: [sharedAgent] },
          { name: 'MacB', agents: [sharedAgent] },
        ],
      })
      const [devA, devB] = env.devices
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: devA.deviceId,
        rootPath: '/work/alpha',
      })
      const openRes = await env.http.post('/api/v1/sessions', {
        deviceId: devA.deviceId,
        agentId: 'claude',
        projectId: prjA.id,
        cwd: '/work/alpha',
      })
      assert.equal(openRes.status, 201, openRes.text)
      assert.equal(openRes.body.session.deviceId, devA.deviceId)
      assert.equal(devA.calls.sessionOpen.length, 1)
      assert.equal(devB.calls.sessionOpen.length, 0)
    },
  })

  // ── Feature 5 Boundaries ──────────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't2-f05-01',
    tier: 2,
    feature: 5,
    name: 'Agent-scoped, device, and read-only tokens rejected on user project routes (403 E_FORBIDDEN)',
    tags: ['phase1', 'm1', 'f05', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prj1 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/p1',
      })
      await env.device.upsertSession('ses_auth1', { cwd: '/work/p1' })

      const managed = await enableProjectBot(env.http, assert, prj1)
      const chief = await env.tokens.pairAgent('chief-f5')
      const pbot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, prj1.id)
      const devTok = env.device.token
      const readClient = await env.tokens.pairClient('read-client', 'read')

      for (const tok of [chief.token, pbot.token, devTok]) {
        env.http.expectError(await env.http.get('/api/v1/projects', { token: tok }), 403, 'E_FORBIDDEN')
        env.http.expectError(
          await env.http.post('/api/v1/projects', { deviceId: env.device.deviceId, rootPath: '/w/x' }, { token: tok }),
          403,
          'E_FORBIDDEN',
        )
        env.http.expectError(await env.http.get(`/api/v1/projects/${prj1.id}`, { token: tok }), 403, 'E_FORBIDDEN')
        env.http.expectError(await env.http.patch(`/api/v1/projects/${prj1.id}`, { name: 'X' }, { token: tok }), 403, 'E_FORBIDDEN')
        env.http.expectError(await env.http.del(`/api/v1/projects/${prj1.id}`, { token: tok }), 403, 'E_FORBIDDEN')
        env.http.expectError(await env.http.post(`/api/v1/projects/${prj1.id}/bot`, { enabled: true }, { token: tok }), 403, 'E_FORBIDDEN')
        env.http.expectError(await env.http.post(`/api/v1/projects/${prj1.id}/sessions/collect`, {}, { token: tok }), 403, 'E_FORBIDDEN')
        env.http.expectError(
          await env.http.patch('/api/v1/sessions/ses_auth1/project', { projectId: null, pin: 'detached' }, { token: tok }),
          403,
          'E_FORBIDDEN',
        )
      }

      env.http.expectError(
        await env.http.post('/api/v1/projects', { deviceId: env.device.deviceId, rootPath: '/w/rc' }, { token: readClient.token }),
        403,
        'E_FORBIDDEN',
      )
    },
  })

  registry.add({
    id: 't2-f05-02',
    tier: 2,
    feature: 5,
    name: 'Project Bot token calling another project /board rejected with 403 E_FORBIDDEN',
    tags: ['phase1', 'm1', 'f05', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pa',
        slug: 'pa',
      })
      const { project: prjB } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pb',
        slug: 'pb',
      })
      const pre = await env.http.get(`/api/v1/projects/${prjB.id}/board`)
      assert.equal(pre.status, 200, `Precondition board failed: ${pre.text}`)

      const managedA = await enableProjectBot(env.http, assert, prjA)
      const chief = await env.tokens.pairAgent('chief-board')
      const botA = await env.tokens.provisionProjectBot(chief.token, managedA.botAgentId, prjA.id)
      const cross = await botA.client.get(`/api/v1/projects/${prjB.id}/board`)
      env.http.expectError(cross, 403, 'E_FORBIDDEN')
    },
  })

  registry.add({
    id: 't2-f05-03',
    tier: 2,
    feature: 5,
    name: 'Archiving managed project cleans up Bot, revokes token & frees (device_id, root_path)',
    tags: ['phase1', 'm1', 'f05', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prj1 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/m',
        slug: 'm-1',
      })
      const botRes = await env.http.post(`/api/v1/projects/${prj1.id}/bot`, { enabled: true, docMode: 'none' })
      assert.equal(botRes.status, 200)
      const chief = await env.tokens.pairAgent('chief-arch')
      const botTok = await env.tokens.provisionProjectBot(chief.token, botRes.body.project.botAgentId, prj1.id)
      const sesRes = await env.http.post('/api/v1/sessions', {
        deviceId: env.device.deviceId,
        agentId: 'agent-1',
        projectId: prj1.id,
        cwd: '/work/m',
      })
      assert.equal(sesRes.status, 201)

      const delRes = await env.http.del(`/api/v1/projects/${prj1.id}`)
      assert.equal(delRes.status, 200)
      assert.equal(delRes.body.project.status, 'archived')
      assert.equal(delRes.body.project.botAgentId, null)

      const ping = await botTok.mcp.ping()
      env.http.expectError({ status: ping.status, body: ping.body, text: ping.text }, 401, 'E_TOKEN_REVOKED')

      const sesCheck = await env.http.get(`/api/v1/sessions/${sesRes.body.session.id}`)
      assert.equal(sesCheck.status, 200)

      const { project: prj2 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/m',
        slug: 'm-2',
      })
      assert.equal(prj2.status, 'active')
    },
  })

  registry.add({
    id: 't2-f05-04',
    tier: 2,
    feature: 5,
    name: 'Immutable (deviceId, rootPath) on PATCH & missing project returns 404 E_NOT_FOUND',
    tags: ['phase1', 'm1', 'f05', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 2 })
      const [dev1, dev2] = env.devices
      const { project: prj1 } = await createProject(env.http, assert, {
        deviceId: dev1.deviceId,
        rootPath: '/work/immut',
      })

      const patchRes = await env.http.patch(`/api/v1/projects/${prj1.id}`, {
        deviceId: dev2.deviceId,
        rootPath: '/work/other',
      })
      assert.ok(patchRes.status === 200 || patchRes.status === 400)
      const check = await env.http.get(`/api/v1/projects/${prj1.id}`)
      assert.equal(check.body.project.deviceId, dev1.deviceId)
      assert.equal(check.body.project.rootPath, '/work/immut')

      for (const res of [
        await env.http.get('/api/v1/projects/prj_nonexistent'),
        await env.http.patch('/api/v1/projects/prj_nonexistent', { name: 'X' }),
        await env.http.del('/api/v1/projects/prj_nonexistent'),
        await env.http.get('/api/v1/projects/prj_nonexistent/board'),
      ]) {
        assertNotStub404(res, assert, 'prj_nonexistent')
        env.http.expectError(res, 404, 'E_NOT_FOUND')
      }
    },
  })

  registry.add({
    id: 't2-f05-05',
    tier: 2,
    feature: 5,
    name: 'collect respects nested projects, detached, manual, worker & ask-fork exclusions',
    tags: ['phase1', 'm1', 'f05', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjOther } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/elsewhere',
        slug: 'other',
      })
      const { project: prjSub } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/mono/sub',
        slug: 'mono-sub',
      })
      await env.device.upsertSession('ses_sub', { cwd: '/work/mono/sub' })
      await env.device.upsertSession('ses_det', { cwd: '/work/mono' })
      await env.http.patch('/api/v1/sessions/ses_det/project', { projectId: null, pin: 'detached' })
      await env.device.upsertSession('ses_man', { cwd: '/work/mono' })
      await env.http.patch('/api/v1/sessions/ses_man/project', { projectId: prjOther.id, pin: 'manual' })
      await env.device.upsertSession('ses_work', { cwd: '/work/mono', worker: true })
      await env.device.upsertSession('ses_fork', { cwd: '/work/mono', kind: 'ask-fork' })
      await env.device.upsertSession('ses_match', { cwd: '/work/mono/lib' })

      const { project: prjParent } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/mono',
        slug: 'mono-parent',
        collectExisting: false,
      })
      const col = await env.http.post(`/api/v1/projects/${prjParent.id}/sessions/collect`, {})
      assert.equal(col.status, 200, col.text)
      assert.equal(col.body.collected, 1)
      assert.deepEqual(col.body.sessionIds, ['ses_match'])

      const checkSub = await env.db.query(`SELECT project_id FROM sessions WHERE id='ses_sub'`)
      assert.equal(checkSub.rows[0].project_id, prjSub.id)
      const checkDet = await env.db.query(`SELECT project_id FROM sessions WHERE id='ses_det'`)
      assert.equal(checkDet.rows[0].project_id, null)
      const checkMan = await env.db.query(`SELECT project_id FROM sessions WHERE id='ses_man'`)
      assert.equal(checkMan.rows[0].project_id, prjOther.id)
    },
  })

  registry.add({
    id: 't2-f05-06',
    tier: 2,
    feature: 5,
    name: 'Missing deviceId returns 404 E_NOT_FOUND & archived projects hidden by default',
    tags: ['phase1', 'm1', 'f05', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prj1 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/vis',
      })
      const missingDev = await env.http.post('/api/v1/projects', {
        deviceId: 'dev_does_not_exist',
        rootPath: '/w/x',
      })
      assertNotStub404(missingDev, assert, 'dev_does_not_exist')
      env.http.expectError(missingDev, 404, 'E_NOT_FOUND')

      await env.http.del(`/api/v1/projects/${prj1.id}`)
      const defList = await env.http.get('/api/v1/projects')
      assert.ok(!defList.body.projects.some((p) => p.id === prj1.id))

      const archList = await env.http.get('/api/v1/projects', { query: { status: 'archived' } })
      assert.ok(archList.body.projects.some((p) => p.id === prj1.id))
    },
  })

  // ── Feature 6 Boundaries ──────────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't2-f06-01',
    tier: 2,
    feature: 6,
    name: 'Managed <-> Plain downgrade/upgrade revokes old Project Bot token & rotates new token',
    tags: ['phase1', 'm1', 'f06', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/toggle',
      })
      const en1 = await env.http.post(`/api/v1/projects/${project.id}/bot`, { enabled: true, docMode: 'create_template' })
      assert.equal(en1.status, 200)
      const chief = await env.tokens.pairAgent('chief-toggle')
      const t1 = await env.tokens.provisionProjectBot(chief.token, en1.body.project.botAgentId, project.id)
      assert.equal((await t1.mcp.ping()).status, 200)

      const dis = await env.http.post(`/api/v1/projects/${project.id}/bot`, { enabled: false })
      assert.equal(dis.status, 200)
      assert.equal(dis.body.project.botAgentId, null)
      assert.equal(dis.body.project.docPath, `projects/${project.slug}`)

      const p1 = await t1.mcp.ping()
      env.http.expectError({ status: p1.status, body: p1.body, text: p1.text }, 401, 'E_TOKEN_REVOKED')

      const en2 = await env.http.post(`/api/v1/projects/${project.id}/bot`, { enabled: true })
      assert.equal(en2.status, 200)
      const t2 = await env.tokens.provisionProjectBot(chief.token, en2.body.project.botAgentId, project.id)
      assert.notEqual(t2.token, t1.token)
      assert.equal((await t2.mcp.ping()).status, 200)
      const p1After = await t1.mcp.ping()
      env.http.expectError({ status: p1After.status, body: p1After.body, text: p1After.text }, 401, 'E_TOKEN_REVOKED')
    },
  })

  registry.add({
    id: 't2-f06-02',
    tier: 2,
    feature: 6,
    name: 'Invalid docMode=existing paths (missing, sealed/, system/, ../) fail without orphan Bot',
    tags: ['phase1', 'm1', 'f06', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/baddoc',
      })
      for (const badPath of ['projects/nonexistent', 'sealed/secret', 'system/home', '../escape']) {
        const res = await env.http.post(`/api/v1/projects/${project.id}/bot`, {
          enabled: true,
          docMode: 'existing',
          docPath: badPath,
        })
        assert.ok(
          [400, 403, 404].includes(res.status),
          `Expected 400/403/404 for docPath=${badPath}, got ${res.status}: ${res.text}`,
        )
        assertNotStub404(res, assert, `docPath=${badPath}`)
      }
      const check = await env.http.get(`/api/v1/projects/${project.id}`)
      assert.equal(check.body.project.botAgentId, null)
    },
  })

  registry.add({
    id: 't2-f06-03',
    tier: 2,
    feature: 6,
    name: 'Bot name collision & reserved names (Chief, 监控员, 报告员) rejected with 409 E_CONFLICT',
    tags: ['phase1', 'm1', 'f06', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: p1 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/bn1',
        slug: 'bn1',
      })
      const { project: p2 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/bn2',
        slug: 'bn2',
      })
      const en1 = await env.http.post(`/api/v1/projects/${p1.id}/bot`, {
        enabled: true,
        docMode: 'none',
        botName: 'AlphaBot',
      })
      assert.equal(en1.status, 200)

      for (const reserved of ['AlphaBot', '监控员', '报告员', 'Chief']) {
        const res = await env.http.post(`/api/v1/projects/${p2.id}/bot`, {
          enabled: true,
          docMode: 'none',
          botName: reserved,
        })
        env.http.expectError(res, 409, 'E_CONFLICT')
      }
      const check = await env.http.get(`/api/v1/projects/${p2.id}`)
      assert.equal(check.body.project.botAgentId, null)
    },
  })

  registry.add({
    id: 't2-f06-04',
    tier: 2,
    feature: 6,
    name: 'Enabling Bot without online super Bot host fails cleanly with no orphan Bot fields',
    tags: ['phase1', 'm1', 'f06', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({
        devices: [
          {
            name: 'CliOnly',
            agents: [
              { id: 'agent-1', kind: 'cli', name: 'CLI', state: 'ready', engine: { runtime: 'claude' }, capabilities: { fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } },
            ],
          },
        ],
      })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/nohost',
      })
      const res = await env.http.post(`/api/v1/projects/${project.id}/bot`, { enabled: true, docMode: 'none' })
      assert.ok(res.status === 404 || res.status === 503, `Expected 404/503, got ${res.status}: ${res.text}`)
      assertNotStub404(res, assert, 'no-super-host')
      const check = await env.http.get(`/api/v1/projects/${project.id}`)
      assert.equal(check.body.project.botAgentId, null)
      assert.equal(check.body.project.botSessionId, null)
    },
  })

  registry.add({
    id: 't2-f06-05',
    tier: 2,
    feature: 6,
    name: 'Enabling Bot on archived project rejected & agent token rejected on /bot (403)',
    tags: ['phase1', 'm1', 'f06', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: p1 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/archbot',
        slug: 'archbot',
      })
      const { project: p2 } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/actbot',
        slug: 'actbot',
      })
      await env.http.del(`/api/v1/projects/${p1.id}`)

      const archRes = await env.http.post(`/api/v1/projects/${p1.id}/bot`, { enabled: true, docMode: 'none' })
      assert.ok(archRes.status === 409 || archRes.status === 400, `Expected 409/400, got ${archRes.status}: ${archRes.text}`)

      const chief = await env.tokens.pairAgent('chief-bot-route')
      const agentRes = await env.http.post(
        `/api/v1/projects/${p2.id}/bot`,
        { enabled: true, docMode: 'none' },
        { token: chief.token },
      )
      env.http.expectError(agentRes, 403, 'E_FORBIDDEN')
    },
  })

  // ── Feature 7 Boundaries ──────────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't2-f07-01',
    tier: 2,
    feature: 7,
    name: 'Sub-bot tokens (Monitor, Reporter, Project Bot) rejected on POST /api/v1/chief/project-bot',
    tags: ['phase1', 'm1', 'f07', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/subbot',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-sub')
      const mon = await env.tokens.provisionMonitorBot(chief.token, 'ag_mon_sub')
      const rep = await env.tokens.provisionReporterBot(chief.token, 'ag_rep_sub')
      const pbot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      for (const sub of [mon, rep, pbot]) {
        const res = await env.http.post(
          '/api/v1/chief/project-bot',
          { agentId: managed.botAgentId, projectId: project.id },
          { token: sub.token },
        )
        env.http.expectError(res, 403, 'E_FORBIDDEN')
      }
    },
  })

  registry.add({
    id: 't2-f07-02',
    tier: 2,
    feature: 7,
    name: 'Non-agent client token and device token rejected on POST /api/v1/chief/project-bot (403)',
    tags: ['phase1', 'm1', 'f07', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/nonag',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      // Precondition: chief provisioning works
      const chief = await env.tokens.pairAgent('chief-pre')
      await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const userClient = await env.tokens.pairClient('user-client', 'full')
      for (const tok of [userClient.token, env.device.token]) {
        const res = await env.http.post(
          '/api/v1/chief/project-bot',
          { agentId: managed.botAgentId, projectId: project.id },
          { token: tok },
        )
        env.http.expectError(res, 403, 'E_FORBIDDEN')
      }
    },
  })

  registry.add({
    id: 't2-f07-03',
    tier: 2,
    feature: 7,
    name: 'Project Bot token rejected on all user REST routes (403 E_FORBIDDEN)',
    tags: ['phase1', 'm1', 'f07', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pbrest',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-pbrest')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      // Precondition: user routes work with ADMIN
      assert.equal((await env.http.get('/api/v1/projects')).status, 200)
      assert.equal((await env.http.get('/api/v1/sessions')).status, 200)
      assert.equal((await env.http.get('/api/v1/inbox')).status, 200)

      const calls = [
        () => bot.client.get('/api/v1/projects'),
        () => bot.client.post('/api/v1/projects', { deviceId: env.device.deviceId, rootPath: '/w/nope' }),
        () => bot.client.get('/api/v1/sessions'),
        () => bot.client.post('/api/v1/docs/commit', { session: 'ui', writes: [], deletes: [] }),
        () => bot.client.post('/api/v1/pairing', { role: 'client', scope: 'read' }),
        () => bot.client.get('/api/v1/inbox'),
      ]
      for (const fn of calls) {
        env.http.expectError(await fn(), 403, 'E_FORBIDDEN')
      }
    },
  })

  registry.add({
    id: 't2-f07-04',
    tier: 2,
    feature: 7,
    name: 'POST /api/v1/chief/project-bot rejects nonexistent projectId (404), plain project & mismatched agentId (409)',
    tags: ['phase1', 'm1', 'f07', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: plainPrj } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/plain-mm',
        slug: 'plain-mm',
      })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/mm',
        slug: 'mm',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-mm')

      const missing = await env.http.post(
        '/api/v1/chief/project-bot',
        { agentId: 'ag_1', projectId: 'prj_missing' },
        { token: chief.token },
      )
      assertNotStub404(missing, assert, 'prj_missing')
      env.http.expectError(missing, 404, 'E_NOT_FOUND')

      const plainRes = await env.http.post(
        '/api/v1/chief/project-bot',
        { agentId: 'ag_plain', projectId: plainPrj.id },
        { token: chief.token },
      )
      env.http.expectError(plainRes, 409, 'E_CONFLICT')

      const plainWithBoundBot = await env.http.post(
        '/api/v1/chief/project-bot',
        { agentId: managed.botAgentId, projectId: plainPrj.id },
        { token: chief.token },
      )
      env.http.expectError(plainWithBoundBot, 409, 'E_CONFLICT')

      const mismatch = await env.http.post(
        '/api/v1/chief/project-bot',
        { agentId: 'ag_other', projectId: project.id },
        { token: chief.token },
      )
      env.http.expectError(mismatch, 409, 'E_CONFLICT')

      for (const reservedId of ['chief', 'ag_monitor', 'ag_reporter']) {
        const reserved = await env.http.post(
          '/api/v1/chief/project-bot',
          { agentId: reservedId, projectId: project.id },
          { token: chief.token },
        )
        env.http.expectError(reserved, 403, 'E_FORBIDDEN')
      }

      const ok = await env.http.post(
        '/api/v1/chief/project-bot',
        { agentId: managed.botAgentId, projectId: project.id },
        { token: chief.token },
      )
      assert.equal(ok.status, 200, ok.text)
      env.secrets.track(ok.body.token)
    },
  })

  registry.add({
    id: 't2-f07-05',
    tier: 2,
    feature: 7,
    name: 'Provisioning Project Bot token never leaks synthetic device rows into GET /api/v1/devices',
    tags: ['phase1', 'm1', 'f07', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/synth',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-synth')
      await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const devsRes = await env.http.get('/api/v1/devices')
      assert.equal(devsRes.status, 200)
      assert.equal(devsRes.body.devices.length, 1)
      assert.equal(devsRes.body.devices[0].id, env.device.deviceId)
    },
  })

  // ── Feature 8 Boundaries ──────────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't2-f08-01',
    tier: 2,
    feature: 8,
    name: 'Symlink escapes blocked on both native read & native write (even nested non-existent)',
    tags: ['phase1', 'm2', 'f08', 'boundary', 'security'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      mkdirSync(join(env.vaultDir, 'projects', 'alpha'), { recursive: true })
      writeFileSync(join(env.outsideDir, 'secret.txt'), 'TOP_SECRET')
      symlinkSync(env.outsideDir, join(env.vaultDir, 'escape-link'))
      symlinkSync(env.outsideDir, join(env.vaultDir, 'projects', 'alpha', 'sub-link'))

      const h = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: 'projects/alpha' })

      for (const tool of ['read', 'write']) {
        for (const target of [
          join(env.vaultDir, 'escape-link', 'secret.txt'),
          join(env.vaultDir, 'projects', 'alpha', 'sub-link', 'pwn.md'),
          join(env.vaultDir, 'projects', 'alpha', 'sub-link', 'new', 'a.md'),
        ]) {
          const r = await h.invokeTool(tool, { path: target, content: 'pwn' })
          assert.equal(r.kind, 'deny', `Expected symlink escape ${tool} on ${target} to be denied`)
        }
      }
    },
  })

  registry.add({
    id: 't2-f08-02',
    tier: 2,
    feature: 8,
    name: 'apply_patch mixed files & Move to: escapes denied atomically (no partial allow)',
    tags: ['phase1', 'm2', 'f08', 'boundary', 'security'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      mkdirSync(join(env.vaultDir, 'projects'), { recursive: true })
      writeFileSync(join(env.vaultDir, 'projects', 'alpha.md'), '# Alpha')

      const h = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: 'projects/alpha' })
      const patches = [
        '*** Update File: projects/alpha.md\n*** Move to: ../outside/evil.md\n@@\n-a\n+b\n',
        '*** Update File: projects/alpha.md\n*** Move to: journal/2026/11/2026-11-29.md\n@@\n-a\n+b\n',
        '*** Update File: projects/alpha.md\n*** Add File: inbox/tasks.md\n+task\n',
        '*** Update File: projects/alpha.md\n*** Move to: projects/beta.md\n@@\n-a\n+b\n',
      ]
      for (const patch of patches) {
        const r = await h.invokeTool('apply_patch', { patch })
        assert.equal(r.kind, 'deny', `Expected apply_patch escape to be denied:\n${patch}`)
      }
    },
  })

  registry.add({
    id: 't2-f08-03',
    tier: 2,
    feature: 8,
    name: 'docPath=null/empty denies ALL native write tools while allowing read & project_todo_add',
    tags: ['phase1', 'm2', 'f08', 'boundary'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      writeFileSync(join(env.vaultDir, 'AGENTS.md'), '# Root')

      for (const docSpec of [null, '', undefined]) {
        const h = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: docSpec })
        for (const wt of ['write', 'edit', 'apply_patch', 'write_file', 'edit_file', 'multi_edit', 'replace_file_content']) {
          for (const p of ['projects/alpha.md', 'inbox/tasks.md', 'note.md']) {
            const payload = wt === 'apply_patch' ? { patch: `*** Add File: ${p}\n+hi\n` } : { path: p, content: 'x' }
            const r = await h.invokeTool(wt, payload)
            assert.equal(r.kind, 'deny', `Expected ${wt} on ${p} denied when docPath=${String(docSpec)}`)
            assert.ok(typeof r.reason === 'string' && r.reason.length > 0)
          }
        }
        assert.equal((await h.invokeTool('read', { path: 'AGENTS.md' })).kind, 'allow')
        assert.equal((await h.invokeTool('mcp__anywhere__project_todo_add', { text: 'ok' })).kind, 'allow')
      }
    },
  })

  registry.add({
    id: 't2-f08-04',
    tier: 2,
    feature: 8,
    name: 'Cross-subtree & sibling-prefix Vault writes denied',
    tags: ['phase1', 'm2', 'f08', 'boundary', 'security'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      mkdirSync(join(env.vaultDir, 'projects'), { recursive: true })
      const h = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: 'projects/alpha' })

      const forbiddenPaths = [
        'projects/alpha-extra.md',
        'projects/alpha-extra/x.md',
        'projects/beta.md',
        'journal/2026/11/2026-11-29.md',
        'memory.md',
        'inbox/tasks.md',
        'system/home.md',
        'AGENTS.md',
        'projects/AGENTS.md',
        '/repo/src/index.ts',
      ]
      for (const target of forbiddenPaths) {
        for (const wt of ['write', 'edit']) {
          const r = await h.invokeTool(wt, { path: target, content: 'evil' })
          assert.equal(r.kind, 'deny', `Expected ${wt} on ${target} to be denied`)
        }
      }
    },
  })

  registry.add({
    id: 't2-f08-05',
    tier: 2,
    feature: 8,
    name: 'sealed/ and outside-Vault native reads denied across all read tools',
    tags: ['phase1', 'm2', 'f08', 'boundary', 'security'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      mkdirSync(join(env.vaultDir, 'sealed'), { recursive: true })
      writeFileSync(join(env.vaultDir, 'sealed', 'secret.md'), 'SECRET')
      writeFileSync(join(env.outsideDir, 'hosts.txt'), '127.0.0.1')

      const h = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: 'projects/alpha' })
      for (const rt of ['read', 'read_file', 'view_file', 'glob', 'grep', 'ls']) {
        for (const target of [
          'sealed/secret.md',
          join(env.vaultDir, 'sealed', 'secret.md'),
          '../outside/hosts.txt',
          '/etc/passwd',
          '/repo/src/app.ts',
        ]) {
          const r = await h.invokeTool(rt, { path: target })
          assert.equal(r.kind, 'deny', `Expected ${rt} on ${target} to be denied`)
        }
      }
    },
  })

  registry.add({
    id: 't2-f08-06',
    tier: 2,
    feature: 8,
    name: 'Forbidden native/MCP tools & missing-path write fail closed',
    tags: ['phase1', 'm2', 'f08', 'boundary', 'security'],
    async run({ makeEnv, dsh, assert }) {
      const env = await makeEnv({ devices: 0 })
      const h = await dsh.createMockPolicyHarness({ vaultDir: env.vaultDir, docPath: 'projects/alpha' })

      const banned = [
        'bash', 'exec', 'shell', 'browser', 'subagent', 'create_bot', 'message_bot', 'run_code',
        'mcp__anywhere__chief_board', 'mcp__anywhere__project_dispatch', 'mcp__anywhere__task_create',
        'mcp__anywhere__device_call', 'mcp__anywhere__browser_open', 'mcp__other__tool',
      ]
      for (const tool of banned) {
        const r = await h.invokeTool(tool, { cmd: 'id' })
        assert.equal(r.kind, 'deny', `Expected banned tool ${tool} to be denied`)
      }
      const emptyWrite = await h.invokeTool('write', {})
      assert.equal(emptyWrite.kind, 'deny', 'Write without path must fail closed')
    },
  })

  // ── Feature 9 Boundaries ──────────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't2-f09-01',
    tier: 2,
    feature: 9,
    name: 'Cross-project & standalone sessions rejected across all MCP read tools (E_FORBIDDEN)',
    tags: ['phase1', 'm3', 'f09', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pa',
        slug: 'pa',
      })
      await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pb',
        slug: 'pb',
      })
      await env.device.upsertSession('sesA', { cwd: '/work/pa' })
      await env.device.upsertSession('sesB', { cwd: '/work/pb' })
      await env.device.upsertSession('sesFree', { cwd: '/work/free' })

      const managedA = await enableProjectBot(env.http, assert, prjA)
      const chief = await env.tokens.pairAgent('chief-f9-b1')
      const botA = await env.tokens.provisionProjectBot(chief.token, managedA.botAgentId, prjA.id)

      // Precondition: positive read on sesA works
      await botA.mcp.expectToolOk('session_outline', { session: 'sesA' })

      for (const sid of ['sesB', 'sesFree']) {
        await botA.mcp.expectToolError('agent_digest', { session: sid }, 'E_FORBIDDEN')
        await botA.mcp.expectToolError('session_outline', { session: sid }, 'E_FORBIDDEN')
        await botA.mcp.expectToolError('session_read', { session: sid }, 'E_FORBIDDEN')
        await botA.mcp.expectToolError('session_grep', { session: sid, pattern: '.*' }, 'E_FORBIDDEN')
      }
    },
  })

  registry.add({
    id: 't2-f09-02',
    tier: 2,
    feature: 9,
    name: 'Cross-project, cross-device, Chief session & out-of-root act MCP tools blocked',
    tags: ['phase1', 'm3', 'f09', 'boundary'],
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
        slug: 'pa',
      })
      await createProject(env.http, assert, {
        deviceId: devB.deviceId,
        rootPath: '/work/pb',
        slug: 'pb',
      })
      await devA.upsertSession('sesA', { cwd: '/work/pa' })
      await devB.upsertSession('sesB', { cwd: '/work/pb' })
      await devA.upsertSession('sesFree', { cwd: '/work/free' })
      await devA.upsertSession('sesChief', { agentId: 'chief', cwd: '/work/chief' })

      const managedA = await enableProjectBot(env.http, assert, prjA)
      const chief = await env.tokens.pairAgent('chief-f9-b2')
      const botA = await env.tokens.provisionProjectBot(chief.token, managedA.botAgentId, prjA.id)

      // Precondition: project_board works
      await botA.mcp.expectToolOk('project_board', {})

      await botA.mcp.expectToolError('agent_send', { session: 'sesB', message: 'hi', request_id: 'req-f9b2-1' }, 'E_FORBIDDEN')
      await botA.mcp.expectToolError('agent_send', { session: 'sesFree', message: 'hi', request_id: 'req-f9b2-2' }, 'E_FORBIDDEN')
      await botA.mcp.expectToolError('agent_send', { session: 'sesChief', message: 'hi', request_id: 'req-f9b2-3' }, 'E_FORBIDDEN')
      await botA.mcp.expectToolError('agent_send', { agent: 'agent-1', device: devB.deviceId, message: 'hi', request_id: 'req-f9b2-4' }, 'E_FORBIDDEN')
      await botA.mcp.expectToolError('session_open', { agent: 'agent-1', device: devB.deviceId }, 'E_FORBIDDEN')
      await botA.mcp.expectToolError('agent_stop', { session: 'sesB', reason: 'x' }, 'E_FORBIDDEN')

      const badCwd = await botA.mcp.callTool('session_open', { agent: 'agent-1', device: devA.deviceId, cwd: '/outside/dir' })
      assert.equal(badCwd.isError, true)
      assert.ok(['E_VALIDATION', 'E_FORBIDDEN'].includes(badCwd.structured?.code))
      assert.equal(devB.calls.sessionOpen.length, 0)
      assert.equal(devB.calls.sessionSend.length, 0)
    },
  })

  registry.add({
    id: 't2-f09-03',
    tier: 2,
    feature: 9,
    name: 'Offline bound device returns E_DEVICE_OFFLINE on MCP session_open & agent_send',
    tags: ['phase1', 'm3', 'f09', 'boundary'],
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
      })
      const managedA = await enableProjectBot(env.http, assert, prjA)
      const chief = await env.tokens.pairAgent('chief-f9-b3')
      const botA = await env.tokens.provisionProjectBot(chief.token, managedA.botAgentId, prjA.id)

      await devA.disconnect()
      await botA.mcp.expectToolError('session_open', { agent: 'agent-1', title: 'X' }, 'E_DEVICE_OFFLINE')
      await botA.mcp.expectToolError('agent_send', { agent: 'agent-1', message: 'hi', request_id: 'r-off' }, 'E_DEVICE_OFFLINE')
      assert.equal(devB.calls.sessionOpen.length, 0)
      assert.equal(devB.calls.sessionSend.length, 0)
    },
  })

  registry.add({
    id: 't2-f09-04',
    tier: 2,
    feature: 9,
    name: 'Ungranted MCP tools rejected with E_FORBIDDEN when Project Bot token is used',
    tags: ['phase1', 'm3', 'f09', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pa',
      })
      const managedA = await enableProjectBot(env.http, assert, prjA)
      const chief = await env.tokens.pairAgent('chief-f9-b4')
      const botA = await env.tokens.provisionProjectBot(chief.token, managedA.botAgentId, prjA.id)

      // Precondition: Project Bot tools/list includes project_board (proves M3 registered Project Bot tools)
      const list = await botA.mcp.listTools()
      assert.ok(
        list.some((t) => t.name === 'project_board'),
        'Precondition failed: project_board not present in Project Bot MCP tools/list',
      )

      for (const tool of ['chief_board', 'project_dispatch', 'task_create', 'device_call', 'browser_open', 'session_archive', 'source_query', 'pack_reset']) {
        await botA.mcp.expectToolError(tool, {}, 'E_FORBIDDEN')
      }
    },
  })

  registry.add({
    id: 't2-f09-05',
    tier: 2,
    feature: 9,
    name: 'agent_stop on user-started session triggers confirmation card instead of killing session',
    tags: ['phase1', 'm3', 'f09', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pa',
      })
      await env.device.upsertSession('ses_user', {
        cwd: '/work/pa',
        state: 'running',
        startedBy: 'you',
      })
      const managedA = await enableProjectBot(env.http, assert, prjA)
      const chief = await env.tokens.pairAgent('chief-f9-b5')
      const botA = await env.tokens.provisionProjectBot(chief.token, managedA.botAgentId, prjA.id)

      // Precondition: M3 Project Bot MCP tools mounted
      await botA.mcp.expectToolOk('project_board', {})

      const res = await botA.mcp.expectToolOk('agent_stop', { session: 'ses_user', reason: 'idle' })
      assert.equal(res.confirmation_required, true)
      assert.equal(res.status, 'pending')
      assert.equal(res.action, 'agent_stop')
      assert.equal(env.device.calls.sessionStop.length, 0)

      const confs = await env.http.get('/api/v1/session-confirmations')
      assert.ok(confs.body.confirmations.some((c) => c.sessionId === 'ses_user' && c.status === 'pending'))
    },
  })

  registry.add({
    id: 't2-f09-06',
    tier: 2,
    feature: 9,
    name: 'privacy="private" session inside same project protected with E_PRIVATE',
    tags: ['phase1', 'm3', 'f09', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/pa',
      })
      await env.device.upsertSession('ses_priv', { cwd: '/work/pa', privacy: 'private' })
      const managedA = await enableProjectBot(env.http, assert, prjA)
      const chief = await env.tokens.pairAgent('chief-f9-b6')
      const botA = await env.tokens.provisionProjectBot(chief.token, managedA.botAgentId, prjA.id)

      // Precondition: project_board succeeds
      await botA.mcp.expectToolOk('project_board', {})

      await botA.mcp.expectToolError('session_outline', { session: 'ses_priv' }, 'E_PRIVATE')
      await botA.mcp.expectToolError('session_read', { session: 'ses_priv' }, 'E_PRIVATE')
      await botA.mcp.expectToolError('session_grep', { session: 'ses_priv', pattern: 'x' }, 'E_PRIVATE')
      await botA.mcp.expectToolError('agent_send', { session: 'ses_priv', message: 'hi', request_id: 'req-f9b6-1' }, 'E_PRIVATE')
    },
  })

  // ── Feature 10 Boundaries ─────────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't2-f10-01',
    tier: 2,
    feature: 10,
    name: 'project_todo_add allows >20 todos in same day while deduplicating repeated submissions',
    tags: ['phase1', 'm3', 'f10', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await seedProjectDoc(env, 'projects/alpha', 'Alpha')
      await seedProjectDoc(env, 'projects/beta', 'Beta')
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        slug: 'alpha',
        docPath: 'projects/alpha',
      })
      const { project: prjB } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/beta',
        slug: 'beta',
        docPath: 'projects/beta',
      })
      const managedA = await enableProjectBot(env.http, assert, prjA)
      const managedB = await enableProjectBot(env.http, assert, prjB)
      const chief = await env.tokens.pairAgent('chief-f10-b1')
      const botA = await env.tokens.provisionProjectBot(chief.token, managedA.botAgentId, prjA.id)
      const botB = await env.tokens.provisionProjectBot(chief.token, managedB.botAgentId, prjB.id)

      for (let i = 1; i <= 25; i++) {
        const res = await botA.mcp.expectToolOk('project_todo_add', { text: `Todo ${i}`, request_id: `e2e_todo_${i}` })
        assert.equal(res.remaining_today, undefined)
      }
      // Duplicate submission with same request_id replays and does not write a second copy
      const dupWithReq = await botA.mcp.expectToolOk('project_todo_add', { text: 'Todo 25', request_id: 'e2e_todo_25' })
      assert.equal(dupWithReq.replayed, true)
      // Duplicate submission without request_id also does not write a second copy
      const noReq1 = await botA.mcp.expectToolOk('project_todo_add', { text: 'No-req duplicate check' })
      const noReq2 = await botA.mcp.expectToolOk('project_todo_add', { text: 'No-req duplicate check' })
      assert.equal(noReq2.replayed, true)
      assert.equal(noReq2.todo_id, noReq1.todo_id)

      const alphaDoc = (await env.http.get('/api/v1/docs/projects/alpha')).body.doc.body
      assert.equal(alphaDoc.split('Todo 25').length - 1, 1)
      assert.equal(alphaDoc.split('No-req duplicate check').length - 1, 1)
      assert.ok(alphaDoc.includes('Todo 21'))
      assert.ok(alphaDoc.includes('Todo 25'))

      await botB.mcp.expectToolOk('project_todo_add', { text: 'Beta Todo 1' })
    },
  })

  registry.add({
    id: 't2-f10-02',
    tier: 2,
    feature: 10,
    name: 'project_todo_add rejects invalid fields (E_VALIDATION) & prevents target path override',
    tags: ['phase1', 'm3', 'f10', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await env.commitDoc(
        'inbox/tasks',
        '---\ntype: tasks\ncreated: 2026-11-29\nsummary: Tasks\n---\n# 待办\n\n## 待办\n',
      )
      await seedProjectDoc(env, 'projects/other', 'Other')
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/unb',
        slug: 'unb',
        docPath: null,
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f10-b2')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      // Precondition: valid add works
      await bot.mcp.expectToolOk('project_todo_add', { text: 'Valid todo' })

      await bot.mcp.expectToolError('project_todo_add', { text: 'Bad date', due: '2026-02-30' }, 'E_VALIDATION')
      await bot.mcp.expectToolError('project_todo_add', { text: '' }, 'E_VALIDATION')
      await bot.mcp.expectToolError('project_todo_add', { text: 'Bad prio', prio: 'urgent' }, 'E_VALIDATION')

      await bot.mcp.callTool('project_todo_add', {
        text: 'Override attempt',
        doc_path: 'projects/other',
        path: 'memory',
      })
      const otherDoc = (await env.http.get('/api/v1/docs/projects/other')).body.doc
      assert.ok(!otherDoc.body.includes('Override attempt'), 'project_todo_add leaked into projects/other')
    },
  })

  registry.add({
    id: 't2-f10-03',
    tier: 2,
    feature: 10,
    name: 'project_todo_add is strictly append-only even on duplicate text',
    tags: ['phase1', 'm3', 'f10', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await env.commitDoc(
        'projects/alpha',
        '---\ntype: project\ncreated: 2026-11-29\nstatus: active\nsummary: Alpha\n---\n# Alpha\n\n## 目标\nG\n\n## 下一步\n1. S\n\n## 待办\n- [ ] Open item <!-- todo:t1 -->\n- [x] Done item\n\n## 近期日志\n- l\n',
      )
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/alpha',
        slug: 'alpha',
        docPath: 'projects/alpha',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f10-b3')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const res = await bot.mcp.expectToolOk('project_todo_add', { text: 'Open item' })
      assert.notEqual(res.todo_id, 't1')
      const doc = (await env.http.get('/api/v1/docs/projects/alpha')).body.doc.body
      assert.ok(doc.includes('- [ ] Open item <!-- todo:t1 -->'))
      assert.ok(doc.includes('- [x] Done item'))
      assert.equal(doc.split('Open item').length - 1, 2)
    },
  })

  registry.add({
    id: 't2-f10-04',
    tier: 2,
    feature: 10,
    name: 'project_todo_add on unbound project when inbox/tasks is missing seeds or errors cleanly',
    tags: ['phase1', 'm3', 'f10', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/emptyv',
        slug: 'emptyv',
        docPath: null,
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-f10-b4')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      // Precondition: verify tool is registered in Project Bot tool list
      const tools = await bot.mcp.listTools()
      assert.ok(tools.some((t) => t.name === 'project_todo_add'), 'project_todo_add not registered')

      const res = await bot.mcp.callTool('project_todo_add', { text: 'First loose todo' })
      assert.equal(res.status, 200)
      if (res.structured?.ok) {
        const doc = (await env.http.get('/api/v1/docs/inbox/tasks')).body.doc
        assert.ok(doc.body.includes('@project(emptyv)'))
      } else {
        assert.equal(res.structured?.ok, false)
        assert.ok(['E_DOC_NOT_FOUND', 'E_DOC_INVALID'].includes(res.structured?.code))
      }
    },
  })

  registry.add({
    id: 't2-f10-05',
    tier: 2,
    feature: 10,
    name: 'Cross-project @project tag spoofing prevented by forced project provenance',
    tags: ['phase1', 'm3', 'f10', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      await env.commitDoc(
        'inbox/tasks',
        '---\ntype: tasks\ncreated: 2026-11-29\nsummary: Tasks\n---\n# 待办\n\n## 待办\n',
      )
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/a',
        slug: 'alpha',
        docPath: null,
      })
      const { project: prjB } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/b',
        slug: 'beta',
        docPath: null,
      })
      const managedA = await enableProjectBot(env.http, assert, prjA)
      const chief = await env.tokens.pairAgent('chief-f10-b5')
      const botA = await env.tokens.provisionProjectBot(chief.token, managedA.botAgentId, prjA.id)

      await botA.mcp.expectToolError(
        'project_todo_add',
        {
          text: 'Cross-project attempt',
          project: 'beta',
        },
        'E_FORBIDDEN',
      )

      await botA.mcp.expectToolOk('project_todo_add', {
        text: 'Task @project(beta)',
      })
      const doc = (await env.http.get('/api/v1/docs/inbox/tasks')).body.doc.body
      assert.ok(doc.includes('@project(alpha)'))
      assert.ok(doc.includes(`<!-- from:project-bot:${prjA.id} -->`))
      assert.ok(!doc.includes(`<!-- from:project-bot:${prjB.id} -->`))
    },
  })

  // ── Feature 11 Boundaries ─────────────────────────────────────────────────────────────────────────────
  registry.add({
    id: 't2-f11-01',
    tier: 2,
    feature: 11,
    name: 'Offline Project Bot session triggers ack ok=false backoff & never leaks wake to Chief',
    tags: ['phase1', 'm2', 'f11', 'boundary'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const chief = await env.tokens.pairAgent('chief-f11-b1')
      const wakeId = await env.core.chief.wakes.enqueue({
        kind: 'project_dispatch',
        text: 'Bot offline wake',
        targetAgentId: 'ag_pbot_missing',
      })

      const { AnywhereBridge } = await import(join(rootDir, 'agents/src/bridge.ts'))
      const { resolveConfig } = await import(join(rootDir, 'agents/src/config.ts'))
      const { StaticChiefLocator } = await import(join(rootDir, 'agents/src/locator.ts'))
      const chiefMsgs = []
      const bridge = new AnywhereBridge({
        config: resolveConfig({ hubUrl: env.baseUrl, token: chief.token, wakeTransport: 'queue', mountMcp: false, wakeOnEvents: false }),
        host: {
          makeMessage: (text, kind) => ({ text, kind }),
          mountMcp: async () => {},
          agentOf: async (id) => (id === 'ses_chief' ? { id, followup: (m) => chiefMsgs.push(m) } : undefined),
        },
        locator: new StaticChiefLocator(['ses_chief']),
      })

      bridge.start()
      try {
        await env.waitFor(async () => {
          const r = await env.db.query(`SELECT status, attempts, available_at, created_at, last_error FROM chief_wakes WHERE id=$1`, [wakeId])
          const row = r.rows[0]
          return (row?.attempts ?? 0) >= 1
            && row?.status === 'pending'
            && typeof row?.last_error === 'string'
            && row.last_error.length > 0
        }, 'wake retry recorded', 10_000)

        const row = (await env.db.query(`SELECT status, attempts, available_at, created_at, last_error FROM chief_wakes WHERE id=$1`, [wakeId])).rows[0]
        assert.equal(row.status, 'pending')
        assert.ok(row.attempts >= 1)
        assert.ok(Number(row.available_at) > Number(row.created_at))
        assert.ok(typeof row.last_error === 'string' && row.last_error.length > 0)
        assert.equal(chiefMsgs.length, 0)
      } finally {
        await bridge.stop()
      }
    },
  })

  registry.add({
    id: 't2-f11-02',
    tier: 2,
    feature: 11,
    name: 'dispatch_depth >= 2 & Chief -> ProjectBot -> Chief loop circuit breaker enforced',
    tags: ['phase1', 'm2', 'f11', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/loop',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-loop')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      // Precondition: Project Bot MCP active
      await bot.mcp.expectToolOk('project_board', {})

      await env.device.upsertSession('ses_depth2', { cwd: '/work/loop' })
      await env.db.query(
        `INSERT INTO agent_dispatch_receipts(actor, request_id, session_id, input_id, reply_to, agent_id, project_id, dispatch_depth, intent_id, created_at)
         VALUES ('test', 'req_d2', 'ses_depth2', 'inp_d2', 'bot', 'agent-1', $1, 2, 1, $2)`,
        [project.id, Date.now()],
      )

      const loopRes = await bot.mcp.callTool('agent_send', {
        agent: 'chief',
        message: 'Bounce back to Chief',
        request_id: 'req-loop-chief',
      })
      assert.equal(loopRes.isError, true)
      assert.ok(['E_FORBIDDEN', 'E_WAITING_LOOP', 'E_CONFLICT'].includes(loopRes.structured?.code))

      const depthRes = await bot.mcp.callTool('agent_send', {
        session: 'ses_depth2',
        message: 'Depth 3',
        from_session: 'ses_depth2',
        request_id: 'req-depth-3',
      })
      assert.equal(depthRes.isError, true)
      assert.ok(['E_FORBIDDEN', 'E_WAITING_LOOP', 'E_CONFLICT'].includes(depthRes.structured?.code))
    },
  })

  registry.add({
    id: 't2-f11-03',
    tier: 2,
    feature: 11,
    name: 'Scoped wake polling prevents Project Bot A from claiming Chief or Bot B wakes',
    tags: ['phase1', 'm2', 'f11', 'boundary'],
    async run({ makeEnv, assert }) {
      const env = await makeEnv({ devices: 1 })
      const { project: prjA } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/wa',
        slug: 'wa',
      })
      const managedA = await enableProjectBot(env.http, assert, prjA)
      const chief = await env.tokens.pairAgent('chief-wake-iso')
      const botA = await env.tokens.provisionProjectBot(chief.token, managedA.botAgentId, prjA.id)

      const wChief = await env.core.chief.wakes.enqueue({ kind: 'turn_done', text: 'chief-only' })
      const wBotB = await env.core.chief.wakes.enqueue({
        kind: 'project_dispatch',
        text: 'botB-only',
        targetAgentId: 'ag_bot_b_iso',
      })

      const pollA = await botA.client.get('/api/v1/chief/wakes/next')
      assert.equal(pollA.status, 200)
      assert.equal(pollA.body.wake, null, 'Bot A must not claim Chief or Bot B wakes')

      const rows = await env.db.query(`SELECT id, status FROM chief_wakes WHERE id = ANY($1::int[])`, [[wChief, wBotB]])
      assert.ok(rows.rows.every((r) => r.status === 'pending'))
    },
  })

  registry.add({
    id: 't2-f11-04',
    tier: 2,
    feature: 11,
    name: 'Project Board fetch 503/timeout resilience injects UNREACHABLE_NOTICE once without blocking',
    tags: ['phase1', 'm2', 'f11', 'boundary'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/resil',
      })
      const managed = await enableProjectBot(env.http, assert, project)
      const chief = await env.tokens.pairAgent('chief-resil')
      const bot = await env.tokens.provisionProjectBot(chief.token, managed.botAgentId, project.id)

      const { AnywhereBridge } = await import(join(rootDir, 'agents/src/bridge.ts'))
      const { resolveConfig } = await import(join(rootDir, 'agents/src/config.ts'))
      const { StaticChiefLocator } = await import(join(rootDir, 'agents/src/locator.ts'))

      const pbotAgent = { id: 'ses_pbot_resil', followup() {} }
      const bridge = new AnywhereBridge({
        config: resolveConfig({
          hubUrl: env.baseUrl,
          token: chief.token,
          boardTimeoutMs: 50,
          injectTime: false,
          injectVault: false,
          mountMcp: false,
        }),
        fetch: async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
          if (url.includes('/board')) return new Response('down', { status: 503 })
          return fetch(input, init)
        },
        host: {
          makeMessage: (text, kind) => ({ text, kind }),
          mountMcp: async () => {},
          agentOf: async () => pbotAgent,
        },
        locator: new StaticChiefLocator([], {
          botSessions: { [managed.botAgentId]: [pbotAgent.id] },
          projectBotAgentIds: [managed.botAgentId],
        }),
      })

      const t0 = Date.now()
      const m1 = await bridge.onPreStep({ agent: pbotAgent, turn: 1, step: 1, signal: new AbortController().signal })
      const m2 = await bridge.onPreStep({ agent: pbotAgent, turn: 2, step: 1, signal: new AbortController().signal })
      assert.ok(Date.now() - t0 < 1000)
      assert.equal(m1.length, 1)
      assert.ok(String(m1[0].text).includes('unreachable'))
      assert.equal(m2.length, 0)
      assert.equal(bridge.stats.unreachableNotices, 1)
    },
  })

  registry.add({
    id: 't2-f11-05',
    tier: 2,
    feature: 11,
    name: 'Stale wake for disabled Project Bot never routes to Chief & acks cleanly',
    tags: ['phase1', 'm2', 'f11', 'boundary'],
    async run({ makeEnv, assert, rootDir }) {
      const env = await makeEnv({ devices: 1 })
      const { project } = await createProject(env.http, assert, {
        deviceId: env.device.deviceId,
        rootPath: '/work/stale',
      })
      const en = await env.http.post(`/api/v1/projects/${project.id}/bot`, { enabled: true, docMode: 'none' })
      assert.equal(en.status, 200)
      const botAgentId = en.body.project.botAgentId

      const wakeId = await env.core.chief.wakes.enqueue({
        kind: 'project_dispatch',
        text: 'stale wake',
        targetAgentId: botAgentId,
      })
      await env.http.post(`/api/v1/projects/${project.id}/bot`, { enabled: false })

      const chief = await env.tokens.pairAgent('chief-stale')
      const { AnywhereBridge } = await import(join(rootDir, 'agents/src/bridge.ts'))
      const { resolveConfig } = await import(join(rootDir, 'agents/src/config.ts'))
      const { StaticChiefLocator } = await import(join(rootDir, 'agents/src/locator.ts'))

      const chiefMsgs = []
      const bridge = new AnywhereBridge({
        config: resolveConfig({ hubUrl: env.baseUrl, token: chief.token, wakeTransport: 'queue', mountMcp: false, wakeOnEvents: false }),
        host: {
          makeMessage: (text, kind) => ({ text, kind }),
          mountMcp: async () => {},
          agentOf: async (id) => (id === 'ses_chief' ? { id, followup: (m) => chiefMsgs.push(m) } : undefined),
        },
        locator: new StaticChiefLocator(['ses_chief']),
      })

      bridge.start()
      try {
        await env.waitFor(async () => {
          const r = await env.db.query(`SELECT attempts, status, last_error FROM chief_wakes WHERE id=$1`, [wakeId])
          const row = r.rows[0]
          if (!row) return false
          return ['dropped', 'failed', 'acked'].includes(row.status)
            || ((row.attempts ?? 0) >= 1
              && row.status === 'pending'
              && typeof row.last_error === 'string'
              && row.last_error.length > 0)
        }, 'stale wake processed', 10_000)
        assert.equal(chiefMsgs.length, 0, 'Stale Project Bot wake must never fall back to Chief')
      } finally {
        await bridge.stop()
      }
    },
  })
}
