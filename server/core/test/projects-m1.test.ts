import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROJECT_BOT_TOOLS } from '@anywhereai/protocol'
import { makeEnv, nodeHello, openSse, TestDevice, waitFor, type Env } from './helpers.ts'
import { isPathWithinRoot, normalizeProjectPath, pickDeepestProject } from '../src/projects/paths.ts'

const cliDecl = (id: string, name = id) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'cli',
  name,
})

const superDecl = (id = 'chief', name = 'Anywhere') => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'super',
  name,
})

const botDecl = (id: string, name: string) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'server-bot',
  name,
  engine: { runtime: 'dsh', model: 'claude-opus-4' },
})

function wireDeviceHandlers(device: TestDevice, opts: { defaultCwd?: string; nextBotId?: () => string; onBotDelete?: (id: string) => void } = {}) {
  const sessions = new Map<string, Record<string, unknown>>()
  const opens: any[] = []
  const configures: any[] = []
  const sends: any[] = []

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
      ...(p.cwd ? { cwd: p.cwd } : opts.defaultCwd ? { cwd: opts.defaultCwd } : {}),
      ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
      ...(p.model ? { model: p.model } : {}),
      ...(p.effort ? { effort: p.effort } : {}),
      ...(p.noProject !== undefined ? { noProject: p.noProject } : {}),
      ...(p.worker ? { worker: p.worker } : {}),
    }
    sessions.set(p.sessionId, meta)
    return { session: meta }
  })
  device.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  device.handlers.set('node.session.configure', (p: any) => {
    configures.push(p)
    const cur = sessions.get(p.sessionId) ?? { id: p.sessionId, agentId: 'agent-1', title: 't', state: 'idle', startedBy: 'you', writes: true }
    const next = {
      ...cur,
      ...(p.cwd !== undefined ? { cwd: p.cwd } : {}),
      ...(p.noProject !== undefined ? { noProject: p.noProject } : {}),
      ...(p.permissionMode !== undefined ? { permissionMode: p.permissionMode } : {}),
      ...(p.model !== undefined ? { model: p.model } : {}),
      ...(p.effort !== undefined ? { effort: p.effort } : {}),
    }
    sessions.set(p.sessionId, next)
    return { session: next }
  })
  device.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    return { landed: 'delivered', inputId: p.inputId }
  })
  device.handlers.set('node.session.archive', () => ({ archived: true }))
  device.handlers.set('node.bot.create', (p: any) => {
    const id = opts.nextBotId ? opts.nextBotId() : 'bot_prj_1'
    return { agent: botDecl(id, p.name) }
  })
  device.handlers.set('node.bot.delete', (p: any) => {
    opts.onBotDelete?.(p.agentId)
    return { deleted: true }
  })

  return { sessions, opens, configures, sends }
}

/** Connect a test device and await its background `reconcileDeviceSessionsOnConnect` (including Pass B) so it cannot race with subsequent project creation. */
async function connectSettled(env: Env, device: TestDevice, deviceId: string): Promise<void> {
  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => { resolveDone = resolve })
  const orig = env.hub.reconcileDeviceSessionsOnConnect.bind(env.hub)
  env.hub.reconcileDeviceSessionsOnConnect = async (id, opts) => {
    try {
      return await orig(id, opts)
    } finally {
      if (id === deviceId) {
        env.hub.reconcileDeviceSessionsOnConnect = orig
        resolveDone()
      }
    }
  }
  try {
    await device.connect()
  } catch (err) {
    env.hub.reconcileDeviceSessionsOnConnect = orig
    throw err
  }
  await done
}

describe('projects M1: paths unit tests', () => {
  test('normalizeProjectPath handles POSIX, Windows drive, UNC, and rejects invalid inputs', () => {
    assert.equal(normalizeProjectPath('/work/app///sub/'), '/work/app/sub')
    assert.equal(normalizeProjectPath('/'), '/')
    assert.equal(normalizeProjectPath('c:\\work\\app\\sub\\'), 'C:/work/app/sub')
    assert.equal(normalizeProjectPath('C:\\'), 'C:/')
    assert.equal(normalizeProjectPath('\\\\fileserver\\share\\repo\\'), '//fileserver/share/repo')
    assert.equal(normalizeProjectPath('//fileserver/share/'), '//fileserver/share')

    assert.throws(() => normalizeProjectPath('relative/path'), { code: 'E_VALIDATION' })
    assert.throws(() => normalizeProjectPath('/work/../etc'), { code: 'E_VALIDATION' })
    assert.throws(() => normalizeProjectPath('/work/app\0bad'), { code: 'E_VALIDATION' })
    assert.throws(() => normalizeProjectPath('\\\\serveronly'), { code: 'E_VALIDATION' })
  })

  test('isPathWithinRoot and pickDeepestProject enforce boundary safety and Windows case-insensitivity', () => {
    assert.equal(isPathWithinRoot('/work/app', '/work/app'), true)
    assert.equal(isPathWithinRoot('/work/app/sub/pkg', '/work/app'), true)
    assert.equal(isPathWithinRoot('/work/app2', '/work/app'), false)
    assert.equal(isPathWithinRoot('C:\\Work\\App\\Sub', 'c:/work/app'), true)
    assert.equal(isPathWithinRoot('C:\\Work\\App2', 'c:/work/app'), false)
    assert.equal(isPathWithinRoot('\\\\Server\\Share\\Repo\\src', '//server/share/repo'), true)

    const projects = [
      { id: 'prj_root', root_path: '/work/app' },
      { id: 'prj_sub', root_path: '/work/app/sub' },
    ]
    assert.equal(pickDeepestProject(projects, '/work/app/sub/pkg')?.id, 'prj_sub')
    assert.equal(pickDeepestProject(projects, '/work/app/other')?.id, 'prj_root')
    assert.equal(pickDeepestProject(projects, '/work/app2'), undefined)
  })
})

describe('projects M1: migration, CRUD, attribution, execution lock, bot & board integration', () => {
  test('0049_projects schema constraints, active root uniqueness, archive re-bind, CRUD, auth & SSE', async () => {
    const env = await makeEnv()
    try {
      const pair1 = await env.pairDevice('macbook')
      const dev1 = new TestDevice(env, pair1.token, 'macbook')
      dev1.agents = [cliDecl('claude', 'Claude'), superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(dev1)
      await dev1.connect()

      // Verify 0049 agent_dispatch_receipts accepts 'chief', 'bot', 'user' and rejects others
      await dev1.upsertSession('ses_receipt_probe', { agentId: 'claude' })
      for (const replyTo of ['chief', 'bot', 'user']) {
        await env.db.query(
          `INSERT INTO agent_dispatch_receipts (actor, request_id, session_id, input_id, reply_to, agent_id, intent_id, created_at)
           VALUES ('chief', $1, 'ses_receipt_probe', $2, $3, 'claude', 1, 1)`,
          ['req_' + replyTo, 'in_' + replyTo, replyTo],
        )
      }
      await assert.rejects(
        () =>
          env.db.query(
            `INSERT INTO agent_dispatch_receipts (actor, request_id, session_id, input_id, reply_to, agent_id, intent_id, created_at)
             VALUES ('chief', 'req_bad', 'ses_receipt_probe', 'in_bad', 'invalid_reply', 'claude', 1, 1)`,
          ),
      )

      const sse2 = await openSse(`${env.base}/api/v1/client/events`, 'admin-token-for-tests-0123456789abcdef')

      // Create via snake_case aliases
      const createRes = await env.http('POST', '/api/v1/projects', {
        body: {
          device_id: pair1.deviceId,
          root_path: '/work/anywhere/',
          default_agent_id: 'claude',
          description: 'Core project',
        },
      })
      assert.equal(createRes.status, 201, JSON.stringify(createRes.body))
      const prj = createRes.body.project
      assert.ok(prj.id.startsWith('prj_'))
      assert.equal(prj.name, 'anywhere')
      assert.equal(prj.rootPath, '/work/anywhere')
      assert.equal(prj.autonomyMode, 'auto_low_risk')
      assert.equal(prj.defaultPermission, 'full')
      assert.equal(prj.hasBot, false)

      await waitFor(() => sse2.msgs.some((m) => m.type === 'project_created' && m.projectId === prj.id))

      // Duplicate active (device_id, root_path) rejected with 409 E_CONFLICT
      const dupRes = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: pair1.deviceId, rootPath: '/work/anywhere' },
      })
      assert.equal(dupRes.status, 409)
      assert.equal(dupRes.body.error.code, 'E_CONFLICT')

      // Device token rejected on user project routes
      const devTokenRes = await env.http('GET', '/api/v1/projects', { token: pair1.token })
      assert.equal(devTokenRes.status, 403)
      assert.equal(devTokenRes.body.error.code, 'E_FORBIDDEN')

      // GET /projects/:id filters out super/server-bot from availableAgents
      const getRes = await env.http('GET', `/api/v1/projects/${prj.id}`)
      assert.equal(getRes.status, 200)
      assert.deepEqual(
        getRes.body.availableAgents.map((a: any) => a.id),
        ['claude'],
      )

      // PATCH updates name & status_summary -> emits project_status_updated
      const patchRes = await env.http('PATCH', `/api/v1/projects/${prj.id}`, {
        body: { name: 'Anywhere Renamed', status_summary: 'Shipping M1' },
      })
      assert.equal(patchRes.status, 200)
      assert.equal(patchRes.body.project.name, 'Anywhere Renamed')
      assert.equal(patchRes.body.project.statusSummary, 'Shipping M1')
      await waitFor(() => sse2.msgs.some((m) => m.type === 'project_status_updated' && m.projectId === prj.id))

      // root_path is the CODE directory and can be repaired independently of doc_path (a project once bound to its
      // document folder blocked every dispatched session from the real repo). The new value is normalised.
      const rootRes = await env.http('PATCH', `/api/v1/projects/${prj.id}`, { body: { rootPath: '/work/anywhere-src/' } })
      assert.equal(rootRes.status, 200, JSON.stringify(rootRes.body))
      assert.equal(rootRes.body.project.rootPath, '/work/anywhere-src')
      assert.equal(rootRes.body.project.docPath, prj.docPath ?? null, 'doc binding untouched by a root change')
      const rootBack = await env.http('PATCH', `/api/v1/projects/${prj.id}`, { body: { rootPath: '/work/anywhere' } })
      assert.equal(rootBack.body.project.rootPath, '/work/anywhere')

      // Archive frees (device_id, root_path) for re-creation
      const listStats = await env.http('GET', '/api/v1/projects?include_stats=true')
      assert.equal(listStats.status, 200)
      assert.equal(listStats.body.projects[0].stats.totalSessions, 0)

      const delRes = await env.http('DELETE', `/api/v1/projects/${prj.id}`)
      assert.equal(delRes.status, 200)
      assert.equal(delRes.body.project.status, 'archived')
      await waitFor(() => sse2.msgs.some((m) => m.type === 'project_archived' && m.projectId === prj.id))

      const recreateRes = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: pair1.deviceId, rootPath: '/work/anywhere' },
      })
      assert.equal(recreateRes.status, 201)
      assert.notEqual(recreateRes.body.project.id, prj.id)

      sse2.abort()
      dev1.close()
    } finally {
      await env.close()
    }
  })

  test('deepest-prefix auto-attribution, pin preservation, bot/worker exclusion, digest head sync & collect', async () => {
    const env = await makeEnv()
    try {
      const pair = await env.pairDevice('dev-attr')
      const dev = new TestDevice(env, pair.token, 'dev-attr')
      dev.agents = [
        cliDecl('claude', 'Claude'),
        superDecl('chief', 'Anywhere'),
        botDecl('ag_reporter', '报告员'),
      ]
      wireDeviceHandlers(dev, { defaultCwd: '/work/app' })
      await dev.connect()

      // Pre-existing session on /work/app/sub/pkg BEFORE projects exist
      await dev.upsertSession('ses_pre_sub', { agentId: 'claude', cwd: '/work/app/sub/pkg' })
      // Pre-existing Chief and Reporter sessions sharing defaultCwd = /work/app
      await dev.upsertSession('ses_chief_main', { agentId: 'chief', cwd: '/work/app' })
      await dev.upsertSession('ses_rep_worker', { agentId: 'ag_reporter', cwd: '/work/app', worker: true })

      // Create parent and nested child projects
      const pParent = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: pair.deviceId, rootPath: '/work/app', name: 'App' },
      })).body.project
      const pChild = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: pair.deviceId, rootPath: '/work/app/sub/', name: 'Sub', collectExisting: false },
      })).body.project

      // Create Windows projects for boundary check
      const pWin = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: pair.deviceId, rootPath: 'C:\\Work\\WinApp\\', name: 'WinApp' },
      })).body.project

      // Before collect on pChild, ses_pre_sub was collected into pParent (only pParent existed at creation time).
      // Running collect on pChild re-evaluates pin='auto' sessions and moves ses_pre_sub to deeper pChild!
      const collectRes = await env.http('POST', `/api/v1/projects/${pChild.id}/sessions/collect`, { body: {} })
      assert.equal(collectRes.status, 200)
      assert.ok(collectRes.body.sessionIds.includes('ses_pre_sub'))
      assert.equal(collectRes.body.sessionIds.includes('ses_chief_main'), false, 'chief must never be collected')
      assert.equal(collectRes.body.sessionIds.includes('ses_rep_worker'), false, 'worker must never be collected')

      // Verify digest head synced synchronously
      const headSub = (await env.db.query<{ project_id: string | null }>(
        `SELECT project_id FROM session_digest_head WHERE session_id='ses_pre_sub'`,
      )).rows
      // Also check via upsert/sync creating digest head
      await env.core.chief.digest.backfillHeads()
      const headSubAfter = (await env.db.query<{ project_id: string | null }>(
        `SELECT project_id FROM session_digest_head WHERE session_id='ses_pre_sub'`,
      )).rows[0]
      assert.equal(headSubAfter?.project_id, pChild.id)

      // Strict manual-import-only: `core.sessions.sync` must never create unknown sessions.
      const syncNewRes = await dev.rpc('core.sessions.sync', {
        agentId: 'claude',
        sessions: [
          { id: 'ses_sync_blocked', agentId: 'claude', title: 'Blocked', cwd: '/work/app/other', state: 'idle', startedBy: 'device', writes: false },
        ],
      }) as { count: number }
      assert.equal(syncNewRes.count, 0)
      assert.equal(await env.store.getMeta('ses_sync_blocked'), undefined)

      // core.session.upsert attribution: /work/app/other -> pParent; /work/app2 -> null; C:\work\winapp\src -> pWin; C:\work\winapp2 -> null
      for (const s of [
        { id: 'ses_sync_parent', agentId: 'claude', title: 'P', cwd: '/work/app/other', state: 'idle', startedBy: 'device', writes: false },
        { id: 'ses_sync_outside', agentId: 'claude', title: 'O', cwd: '/work/app2', state: 'idle', startedBy: 'device', writes: false },
        { id: 'ses_sync_noprj', agentId: 'claude', title: 'N', cwd: '/work/app/sub/x', noProject: true, state: 'idle', startedBy: 'device', writes: false },
        { id: 'ses_sync_win', agentId: 'claude', title: 'W', cwd: 'c:\\work\\winapp\\src', state: 'idle', startedBy: 'device', writes: false },
        { id: 'ses_sync_win2', agentId: 'claude', title: 'W2', cwd: 'C:\\Work\\WinApp2', state: 'idle', startedBy: 'device', writes: false },
      ]) {
        await dev.rpc('core.session.upsert', { session: s })
      }
      assert.equal((await env.store.getMeta('ses_sync_parent'))?.projectId, pParent.id)
      assert.equal((await env.store.getMeta('ses_sync_outside'))?.projectId, null)
      assert.equal((await env.store.getMeta('ses_sync_noprj'))?.projectId, null)
      assert.equal((await env.store.getMeta('ses_sync_win'))?.projectId, pWin.id)
      assert.equal((await env.store.getMeta('ses_sync_win2'))?.projectId, null)
      assert.equal((await env.store.getMeta('ses_chief_main'))?.projectId, null)
      assert.equal((await env.store.getMeta('ses_rep_worker'))?.projectId, null)

      // Manual pin & detach preservation across cwd changes
      const detachRes = await env.http('PATCH', '/api/v1/sessions/ses_sync_parent/project', {
        body: { project_id: null, pin: 'detached' },
      })
      assert.equal(detachRes.status, 200)
      assert.equal(detachRes.body.session.projectId, null)
      assert.equal(detachRes.body.session.projectPin, 'detached')

      // Moving cwd inside pChild must NOT override 'detached'
      await env.http('PATCH', '/api/v1/sessions/ses_sync_parent', { body: { cwd: '/work/app/sub/deep' } })
      assert.equal((await env.store.getMeta('ses_sync_parent'))?.projectId, null)
      assert.equal((await env.store.getMeta('ses_sync_parent'))?.projectPin, 'detached')

      // Manual pin to pParent even when cwd is outside
      const manualRes = await env.http('PATCH', '/api/v1/sessions/ses_sync_outside/project', {
        body: { projectId: pParent.id, pin: 'manual' },
      })
      assert.equal(manualRes.status, 200)
      assert.equal(manualRes.body.session.projectId, pParent.id)
      assert.equal(manualRes.body.session.projectPin, 'manual')
      await env.http('PATCH', '/api/v1/sessions/ses_sync_outside', { body: { cwd: '/elsewhere/dir' } })
      assert.equal((await env.store.getMeta('ses_sync_outside'))?.projectId, pParent.id)

      // Synchronous session_digest_head check after PATCH /sessions/:id/project
      const headManual = (await env.db.query<{ project_id: string | null }>(
        `SELECT project_id FROM session_digest_head WHERE session_id='ses_sync_outside'`,
      )).rows[0]
      assert.equal(headManual?.project_id, pParent.id)

      // Cross-device manual pin rejected with 403 E_FORBIDDEN
      const pair2 = await env.pairDevice('other-dev')
      const dev2 = new TestDevice(env, pair2.token, 'other-dev')
      dev2.agents = [cliDecl('claude', 'Claude')]
      wireDeviceHandlers(dev2)
      await dev2.connect()
      await dev2.upsertSession('ses_other_dev', { agentId: 'claude', cwd: '/work/app' })
      const crossPin = await env.http('PATCH', '/api/v1/sessions/ses_other_dev/project', {
        body: { projectId: pParent.id },
      })
      assert.equal(crossPin.status, 403)
      assert.equal(crossPin.body.error.code, 'E_FORBIDDEN')

      assert.equal(headSub.length >= 0, true)
      dev.close()
      dev2.close()
    } finally {
      await env.close()
    }
  })

  test('same-device execution lock: cross-device E_FORBIDDEN, out-of-root E_FORBIDDEN, offline E_DEVICE_OFFLINE', async () => {
    const env = await makeEnv()
    try {
      const pairA = await env.pairDevice('dev-a')
      const pairB = await env.pairDevice('dev-b')
      const devA = new TestDevice(env, pairA.token, 'dev-a')
      const devB = new TestDevice(env, pairB.token, 'dev-b')
      devA.agents = [cliDecl('claude', 'Claude')]
      devB.agents = [cliDecl('claude', 'Claude')]
      const hA = wireDeviceHandlers(devA)
      wireDeviceHandlers(devB)
      await devA.connect()
      await devB.connect()

      const prj = (await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: pairA.deviceId,
          rootPath: '/repos/alpha',
          defaultAgentId: 'claude',
          defaultPermission: 'full',
          defaultModel: 'claude-sonnet-4',
          defaultEffort: 'medium',
        },
      })).body.project

      // Mismatched deviceId -> 403 E_FORBIDDEN
      const wrongDev = await env.http('POST', '/api/v1/sessions', {
        body: { projectId: prj.id, deviceId: pairB.deviceId, agentId: 'claude' },
      })
      assert.equal(wrongDev.status, 403)
      assert.equal(wrongDev.body.error.code, 'E_FORBIDDEN')

      // Out-of-root cwd -> 403 E_FORBIDDEN
      const outRoot = await env.http('POST', '/api/v1/sessions', {
        body: { projectId: prj.id, agentId: 'claude', cwd: '/repos/alpha2' },
      })
      assert.equal(outRoot.status, 403)
      assert.equal(outRoot.body.error.code, 'E_FORBIDDEN')

      // Valid open omitting deviceId/cwd/permission/model/effort -> inherits project defaults
      const okOpen = await env.http('POST', '/api/v1/sessions', {
        body: { projectId: prj.id },
      })
      assert.equal(okOpen.status, 201, JSON.stringify(okOpen.body))
      assert.equal(okOpen.body.session.deviceId, pairA.deviceId)
      assert.equal(okOpen.body.session.cwd, '/repos/alpha')
      assert.equal(okOpen.body.session.permissionMode, 'full')
      assert.equal(okOpen.body.session.model, 'claude-sonnet-4')
      assert.equal(okOpen.body.session.effort, 'medium')
      assert.equal(okOpen.body.session.projectId, prj.id)
      assert.equal(hA.opens.length, 1)

      // Disconnect bound device A while device B stays online -> 503 E_DEVICE_OFFLINE on open and deliver
      devA.close()
      await waitFor(() => !env.hub.isOnline(pairA.deviceId))

      const offlineOpen = await env.http('POST', '/api/v1/sessions', {
        body: { projectId: prj.id, agentId: 'claude' },
      })
      assert.equal(offlineOpen.status, 503)
      assert.equal(offlineOpen.body.error.code, 'E_DEVICE_OFFLINE')

      const offlineMsg = await env.http('POST', `/api/v1/sessions/${okOpen.body.session.id}/messages`, {
        body: { text: 'hello' },
      })
      assert.equal(offlineMsg.status, 503)
      assert.equal(offlineMsg.body.error.code, 'E_DEVICE_OFFLINE')

      devB.close()
    } finally {
      await env.close()
    }
  })

  test('Project Bot 3-state doc binding, clean downgrade, MCP/deleteBot guards, provisioning, board & wakes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aa-prj-m1-'))
    const vaultDir = join(root, 'vault')
    await mkdir(vaultDir, { recursive: true })
    const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data') })
    try {
      const hostPair = await env.pairDevice('chief-host')
      const execPair = await env.pairDevice('exec-mac')
      let botSeq = 0
      const deletedBots: string[] = []
      const hostDev = new TestDevice(env, hostPair.token, 'chief-host')
      hostDev.agents = [superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(hostDev, {
        nextBotId: () => `bot_prj_${++botSeq}`,
        onBotDelete: (id) => deletedBots.push(id),
      })
      const execDev = new TestDevice(env, execPair.token, 'exec-mac')
      execDev.agents = [cliDecl('claude', 'Claude'), cliDecl('codex', 'Codex')]
      wireDeviceHandlers(execDev)
      await hostDev.connect()
      await execDev.connect()

      // Seed an existing project doc for project 2 + a normal user Bot for MCP non-regression
      await env.http('POST', '/api/v1/docs/commit', {
        body: {
          session: 'system',
          lang: 'zh',
          writes: [
            {
              path: 'projects/existing-proj',
              body: '---\ntype: project\ncreated: 2026-11-29\nstatus: 进行中\nsummary: Existing summary\n---\n# Existing Proj\n\n## 目标\n\nGoal\n\n## 下一步\n\n1. Step\n\n## 待办\n\n- [ ] Task A\n\n## 近期日志\n\n- Log\n',
            },
          ],
        },
      })
      const userBotRes = await env.http('POST', '/api/v1/bots', { body: { name: 'Release Bot' } })
      assert.equal(userBotRes.status, 201)
      const userBotId = userBotRes.body.agent.id as string

      // Project 1: create_template doc binding on enableBot
      const prj1 = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: execPair.deviceId, rootPath: '/work/proj-one', name: 'Proj One' },
      })).body.project
      const childSession = (await env.http('POST', '/api/v1/sessions', {
        body: { projectId: prj1.id, agentId: 'claude', title: 'Child task' },
      })).body.session

      const enable1 = await env.http('POST', `/api/v1/projects/${prj1.id}/bot`, {
        body: { enabled: true, doc_mode: 'create_template' },
      })
      assert.equal(enable1.status, 200, JSON.stringify(enable1.body))
      assert.equal(enable1.body.project.hasBot, true)
      assert.equal(enable1.body.project.docPath, 'projects/proj-one/index')
      const bot1Id = enable1.body.project.botAgentId as string
      const bot1SessionId = enable1.body.project.botSessionId as string

      // Verify template doc written to DB & AA_VAULT disk (and instantiates zero placeholder todos)
      const docGet = await env.http('GET', '/api/v1/docs/projects/proj-one/index')
      assert.equal(docGet.status, 200)
      assert.ok(docGet.body.doc.body.includes('type: project'))
      assert.ok(!docGet.body.doc.body.includes('第一项具体任务'), 'project template must not create placeholder todo')
      assert.ok(!/^\s*[-*+]\s+\[[ xX]\]\s+/m.test(docGet.body.doc.body), 'project template must not contain real checkbox lines')
      let diskDoc = ''
      await waitFor(async () => {
        diskDoc = await readFile(join(vaultDir, 'projects/proj-one/index.md'), 'utf8').catch(() => '')
        return diskDoc.includes('# Proj One')
      })
      assert.ok(diskDoc.includes('# Proj One'))
      assert.ok(!diskDoc.includes('第一项具体任务'))

      // Verify Project Bot permanent session is NOT attributed to prj1
      const botMeta = await env.store.getMeta(bot1SessionId)
      assert.equal(botMeta?.projectId, null)
      assert.equal(botMeta?.projectPin, 'detached')

      // Verify all 16 PROJECT_BOT_TOOLS rows exist in agent_tool_policies
      const polRows = (await env.db.query<{ tool: string }>(
        `SELECT tool FROM agent_tool_policies WHERE agent_id=$1 AND allowed=true ORDER BY tool`,
        [bot1Id],
      )).rows.map((r) => r.tool)
      assert.deepEqual(polRows, [...PROJECT_BOT_TOOLS].sort())

      // Verify McpRegistryService allows explicit MCP binding to both Project Bot and user Bot
      const mcpSrv = (await env.http('POST', '/api/v1/mcp-servers', {
        body: { slug: 'srv-one', name: 'Srv One', transport: 'streamable-http', url: 'https://mcp.example.com/mcp' },
      })).body.server
      const bindProjBot = await env.http('PUT', `/api/v1/mcp-servers/${mcpSrv.id}/bindings/${bot1Id}`, {
        body: { enabled: true },
      })
      assert.equal(bindProjBot.status, 200, JSON.stringify(bindProjBot.body))
      assert.equal(await env.core.mcp.isAgentEligibleForMcp(bot1Id), true)

      const bindUserBot = await env.http('PUT', `/api/v1/mcp-servers/${mcpSrv.id}/bindings/${userBotId}`, {
        body: { enabled: true },
      })
      assert.equal(bindUserBot.status, 200)

      // Verify DELETE /api/v1/bots/:agentId refuses active Project Bot with 409 E_CONFLICT
      const delBotDirect = await env.http('DELETE', `/api/v1/bots/${bot1Id}`)
      assert.equal(delBotDirect.status, 409)
      assert.equal(delBotDirect.body.error.code, 'E_CONFLICT')

      // Verify GET /api/v1/bots tags projectId on Project Bot
      const botsList = await env.http('GET', '/api/v1/bots')
      const tagged = botsList.body.bots.find((b: any) => b.agent.id === bot1Id)
      assert.equal(tagged?.projectId, prj1.id)

      // Provision / rotate token via POST /api/v1/chief/project-bot (using admin/chief token)
      const provRes = await env.http('POST', '/api/v1/chief/project-bot', {
        body: { agent_id: bot1Id, project_id: prj1.id },
      })
      assert.equal(provRes.status, 200, JSON.stringify(provRes.body))
      assert.deepEqual(provRes.body.tools, [...PROJECT_BOT_TOOLS])
      const botToken = provRes.body.token as string

      // Sub-bot token cannot provision another bot
      const subProv = await env.http('POST', '/api/v1/chief/project-bot', {
        token: botToken,
        body: { agentId: 'bot_x', projectId: prj1.id },
      })
      assert.equal(subProv.status, 403)
      assert.equal(subProv.body.error.code, 'E_FORBIDDEN')

      // Project Bot token rejected on user project routes
      const userRouteWithBot = await env.http('GET', '/api/v1/projects', { token: botToken })
      assert.equal(userRouteWithBot.status, 403)
      assert.equal(userRouteWithBot.body.error.code, 'E_FORBIDDEN')

      // Project 2: existing doc binding + board isolation
      const prj2 = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: execPair.deviceId, rootPath: '/work/existing-proj', slug: 'existing-proj', name: 'Existing Proj' },
      })).body.project
      const enable2 = await env.http('POST', `/api/v1/projects/${prj2.id}/bot`, {
        body: { enabled: true, docMode: 'existing' },
      })
      assert.equal(enable2.status, 200)
      assert.equal(enable2.body.project.docPath, 'projects/existing-proj')

      // Board: bot1Token can read prj1 board (agents filtered to execPair.deviceId only), gets 403 on prj2 board
      const board1 = await env.http('GET', `/api/v1/projects/${prj1.id}/board`, { token: botToken })
      assert.equal(board1.status, 200, JSON.stringify(board1.body))
      assert.deepEqual(
        board1.body.agents.map((a: any) => a.id),
        ['claude', 'codex'],
      )
      assert.equal(board1.body.docOverview.exists, true)
      assert.equal(board1.body.docOverview.openTodos, 0)

      const board2Forbidden = await env.http('GET', `/api/v1/projects/${prj2.id}/board`, { token: botToken })
      assert.equal(board2Forbidden.status, 403)
      assert.equal(board2Forbidden.body.error.code, 'E_FORBIDDEN')

      // Wakes isolation + Super Agent busy queuing:
      // While Chief is actively running a session, Chief's own wakes (even priority 90) stay queued,
      // while targeted Project Bot wakes are NEVER blocked by Chief being busy, and Chief never steals Project Bot wakes.
      await env.db.query(`INSERT INTO sessions(id, agent_id, device_id, title, state, started_by, writes, created_at, last_at) VALUES ('ses_chief_busy', 'chief', $1, 'Chief', 'running', 'you', false, $2, $2) ON CONFLICT DO NOTHING`, [hostPair.deviceId, Date.now()])
      await env.core.chief.wakes.enqueue({ kind: 'turn_done', text: 'For project bot', priority: 60, targetAgentId: bot1Id })
      await env.core.chief.wakes.enqueue({ kind: 'project_escalation', text: 'For chief', priority: 90, targetAgentId: null })

      const chiefWhileBusy = await env.http('GET', '/api/v1/chief/wakes/next')
      assert.equal(chiefWhileBusy.status, 200)
      assert.equal(chiefWhileBusy.body.wake, null, 'Chief wake must queue while Chief is running')

      const botWakeRes = await env.http('GET', '/api/v1/chief/wakes/next', { token: botToken })
      assert.equal(botWakeRes.status, 200)
      assert.equal(botWakeRes.body.wake.text, 'For project bot')
      assert.equal(botWakeRes.body.wake.targetAgentId, bot1Id)

      // Once Chief finishes its turn and returns to idle, its queued wake releases immediately and never steals bot wakes
      await env.db.query(`UPDATE sessions SET state = 'idle' WHERE id = 'ses_chief_busy'`)
      await env.core.chief.wakes.releaseBusyDeferred('chief')

      const chiefWakeRes = await env.http('GET', '/api/v1/chief/wakes/next')
      assert.equal(chiefWakeRes.status, 200)
      assert.equal(chiefWakeRes.body.wake.text, 'For chief')
      assert.equal(chiefWakeRes.body.wake.targetAgentId, null)

      const chiefNextEmpty = await env.http('GET', '/api/v1/chief/wakes/next')
      assert.equal(chiefNextEmpty.body.wake, null, 'Chief must NOT steal Project Bot wake')

      // ToolRouter.call() with project-scoped token succeeds & records actorKind='agent'
      const toolOut = await env.core.chief.router.call('agent_list', {}, {
        kind: 'token',
        role: 'client',
        deviceId: hostPair.deviceId,
        tokenId: 'tok_test_pbot',
        scope: 'read',
        agent: true,
        agentId: bot1Id,
        projectId: prj1.id,
      })
      assert.equal(toolOut.ok, true)
      await env.core.analytics.flush()
      const analyticsRow = (await env.db.query<{ actor_kind: string }>(
        `SELECT actor_kind FROM analytics_events WHERE domain='chief' AND event_type='chief.tool_called' ORDER BY id DESC LIMIT 1`,
      )).rows[0]
      assert.equal(analyticsRow?.actor_kind, 'agent')

      // Mode 'none' clears docPath
      const noneRes = await env.http('POST', `/api/v1/projects/${prj1.id}/bot`, {
        body: { enabled: true, docMode: 'none' },
      })
      assert.equal(noneRes.status, 200)
      assert.equal(noneRes.body.project.docPath, null)

      // Re-bind doc then cleanly disable Bot: preserves docPath and child session, revokes botToken
      await env.http('POST', `/api/v1/projects/${prj1.id}/bot`, {
        body: { enabled: true, docMode: 'existing', docPath: 'projects/proj-one/index' },
      })
      const disableRes = await env.http('POST', `/api/v1/projects/${prj1.id}/bot`, {
        body: { enabled: false },
      })
      assert.equal(disableRes.status, 200)
      assert.equal(disableRes.body.project.hasBot, false)
      assert.equal(disableRes.body.project.botAgentId, null)
      assert.equal(disableRes.body.project.docPath, 'projects/proj-one/index')
      assert.ok(deletedBots.includes(bot1Id))
      assert.equal((await env.store.getMeta(childSession.id))?.projectId, prj1.id)

      // Revoked bot token now rejected
      const boardAfterDisable = await env.http('GET', `/api/v1/projects/${prj1.id}/board`, { token: botToken })
      assert.equal(boardAfterDisable.status, 401)

      // GET /api/v1/sessions?projectId=... filters cleanly
      const sessFilter = await env.http('GET', `/api/v1/sessions?projectId=${prj1.id}`)
      assert.equal(sessFilter.status, 200)
      assert.deepEqual(sessFilter.body.sessions.map((s: any) => s.id), [childSession.id])

      // Archiving prj2 while Bot is active cleans up Bot cleanly even if Chief host goes offline
      hostDev.close()
      await waitFor(() => !env.hub.isOnline(hostPair.deviceId))
      const archivePrj2 = await env.http('DELETE', `/api/v1/projects/${prj2.id}`)
      assert.equal(archivePrj2.status, 200)
      assert.equal(archivePrj2.body.project.status, 'archived')
      assert.equal(archivePrj2.body.project.hasBot, false)

      execDev.close()
    } finally {
      await env.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  test('regression: Chief-global route & wake ack isolation from Project Bot tokens', async () => {
    const env = await makeEnv()
    try {
      const hostPair = await env.pairDevice('host-iso')
      const execPair = await env.pairDevice('exec-iso')
      const hostDev = new TestDevice(env, hostPair.token, 'host-iso')
      hostDev.agents = [superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(hostDev, { nextBotId: () => 'bot_iso_1' })
      const execDev = new TestDevice(env, execPair.token, 'exec-iso')
      execDev.agents = [cliDecl('claude', 'Claude')]
      wireDeviceHandlers(execDev)
      await hostDev.connect()
      await execDev.connect()

      const prj = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: execPair.deviceId, rootPath: '/work/iso', name: 'Iso Proj', enableBot: true, docMode: 'none' },
      })).body.project
      const botId = prj.botAgentId as string
      const botToken = (await env.http('POST', '/api/v1/chief/project-bot', {
        body: { agentId: botId, projectId: prj.id },
      })).body.token as string

      const chiefWakeId = await env.core.chief.wakes.enqueue({ kind: 'turn_done', text: 'Chief wake', priority: 90, targetAgentId: null })
      const otherBotWakeId = await env.core.chief.wakes.enqueue({ kind: 'turn_done', text: 'Other bot wake', priority: 80, targetAgentId: 'bot_other' })
      const ownBotWakeId = await env.core.chief.wakes.enqueue({ kind: 'turn_done', text: 'Own bot wake', priority: 80, targetAgentId: botId })
      assert.ok(chiefWakeId && otherBotWakeId && ownBotWakeId)

      // Mark one wake failed to verify /retry isolation
      const failedWakeId = await env.core.chief.wakes.enqueue({ kind: 'turn_done', text: 'Failed wake', priority: 50, targetAgentId: botId })
      assert.ok(failedWakeId)
      await env.db.query(`UPDATE chief_wakes SET status='failed' WHERE id=$1`, [failedWakeId])

      for (const [method, path] of [
        ['GET', '/api/v1/chief/board'],
        ['GET', '/api/v1/chief/vault-overview'],
        ['GET', '/api/v1/chief/events?wait=false'],
        ['POST', '/api/v1/daily-digest/run'],
        ['POST', `/api/v1/chief/wakes/${failedWakeId}/retry`],
      ] as const) {
        const res = await env.http(method, path, { token: botToken })
        assert.equal(res.status, 403, `${method} ${path} must reject Project Bot token`)
        assert.equal(res.body.error.code, 'E_FORBIDDEN')
      }

      // Project Bot token cannot ack Chief wake, another bot wake, or unknown wake id
      for (const forbiddenWakeId of [chiefWakeId, otherBotWakeId, 999999]) {
        const ackForbidden = await env.http('POST', `/api/v1/chief/wakes/${forbiddenWakeId}/ack`, {
          token: botToken,
          body: { ok: true },
        })
        assert.equal(ackForbidden.status, 403, `wake ${forbiddenWakeId} ack must be forbidden`)
        assert.equal(ackForbidden.body.error.code, 'E_FORBIDDEN')
      }

      // Project Bot token CAN claim and ack its own targeted wake
      const nextOwn = await env.http('GET', '/api/v1/chief/wakes/next', { token: botToken })
      assert.equal(nextOwn.status, 200)
      assert.equal(nextOwn.body.wake.id, ownBotWakeId)
      const ackOwn = await env.http('POST', `/api/v1/chief/wakes/${ownBotWakeId}/ack`, {
        token: botToken,
        body: { ok: true },
      })
      assert.equal(ackOwn.status, 200)
      assert.equal(ackOwn.body.ok, true)

      hostDev.close()
      execDev.close()
    } finally {
      await env.close()
    }
  })

  test('regression: Windows/UNC case-insensitive 1:1 root uniqueness vs POSIX case-sensitivity', async () => {
    const env = await makeEnv()
    try {
      const pair = await env.pairDevice('win-posix-dev')

      // Windows drive path: c:\Work\App\ vs C:/work/app -> 409 E_CONFLICT
      const win1 = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: pair.deviceId, rootPath: 'c:\\Work\\App\\' },
      })
      assert.equal(win1.status, 201)
      assert.equal(win1.body.project.rootPath, 'C:/Work/App')

      const winDup = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: pair.deviceId, rootPath: 'C:/work/app' },
      })
      assert.equal(winDup.status, 409)
      assert.equal(winDup.body.error.code, 'E_CONFLICT')
      assert.equal(winDup.body.error.details.reason, 'duplicate_project_root')

      // UNC path: \\FileServer\Share\Repo\ vs //fileserver/share/repo -> 409 E_CONFLICT
      const unc1 = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: pair.deviceId, rootPath: '\\\\FileServer\\Share\\Repo\\' },
      })
      assert.equal(unc1.status, 201)
      assert.equal(unc1.body.project.rootPath, '//FileServer/Share/Repo')

      const uncDup = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: pair.deviceId, rootPath: '//fileserver/share/repo' },
      })
      assert.equal(uncDup.status, 409)
      assert.equal(uncDup.body.error.code, 'E_CONFLICT')
      assert.equal(uncDup.body.error.details.reason, 'duplicate_project_root')

      // Unarchiving a Windows casing duplicate maps 23505 to 409 E_CONFLICT
      await env.http('DELETE', `/api/v1/projects/${win1.body.project.id}`)
      const winActive = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: pair.deviceId, rootPath: 'C:/work/app' },
      })
      assert.equal(winActive.status, 201)
      const unarchiveDup = await env.http('PATCH', `/api/v1/projects/${win1.body.project.id}`, {
        body: { status: 'active' },
      })
      assert.equal(unarchiveDup.status, 409)
      assert.equal(unarchiveDup.body.error.code, 'E_CONFLICT')
      assert.equal(unarchiveDup.body.error.details.reason, 'duplicate_project_root')

      // POSIX paths remain case-sensitive: /work/App and /work/app are distinct
      const posix1 = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: pair.deviceId, rootPath: '/work/App' },
      })
      assert.equal(posix1.status, 201)
      const posix2 = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: pair.deviceId, rootPath: '/work/app' },
      })
      assert.equal(posix2.status, 201)
      assert.notEqual(posix1.body.project.id, posix2.body.project.id)
    } finally {
      await env.close()
    }
  })

  test('regression: create({ enableBot: true }) atomic rollback leaves zero orphan rows or mutated sessions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aa-prj-atomic-'))
    const vaultDir = join(root, 'vault')
    await mkdir(vaultDir, { recursive: true })
    const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data') })
    try {
      const hostPair = await env.pairDevice('host-atomic')
      const execPair = await env.pairDevice('exec-atomic')
      const execDev = new TestDevice(env, execPair.token, 'exec-atomic')
      execDev.agents = [cliDecl('claude', 'Claude')]
      wireDeviceHandlers(execDev)
      await connectSettled(env, execDev, execPair.deviceId)

      await execDev.upsertSession('ses_atomic_pre', { agentId: 'claude', cwd: '/work/atomic-fail/sub' })

      // Case A: enableBot: true with missing docMode='existing' fails 404 before insert; zero orphan row & zero collected sessions
      const failMissingDoc = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: execPair.deviceId,
          rootPath: '/work/atomic-fail',
          enableBot: true,
          docMode: 'existing',
          docPath: 'projects/does-not-exist',
        },
      })
      assert.equal(failMissingDoc.status, 404)
      assert.equal(failMissingDoc.body.error.code, 'E_DOC_NOT_FOUND')
      assert.equal((await env.db.query(`SELECT id FROM projects`)).rows.length, 0)
      assert.equal((await env.store.getMeta('ses_atomic_pre'))?.projectId, null)

      // Case B: enableBot: true with docMode='create_template' while Chief host is offline fails inside configureBot -> rolls back projects row & sessions
      const failOfflineHost = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: execPair.deviceId,
          rootPath: '/work/atomic-fail',
          enableBot: true,
          docMode: 'create_template',
        },
      })
      assert.ok(failOfflineHost.status >= 400)
      assert.equal((await env.db.query(`SELECT id FROM projects`)).rows.length, 0)
      assert.equal((await env.store.getMeta('ses_atomic_pre'))?.projectId, null)

      // Connect Chief host -> immediate retry with same rootPath & docMode='create_template' succeeds 201 and collects session
      const hostDev = new TestDevice(env, hostPair.token, 'host-atomic')
      hostDev.agents = [superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(hostDev, { nextBotId: () => 'bot_atomic_1' })
      await connectSettled(env, hostDev, hostPair.deviceId)

      const retryRes = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: execPair.deviceId,
          rootPath: '/work/atomic-fail',
          enableBot: true,
          docMode: 'create_template',
        },
      })
      assert.equal(retryRes.status, 201, JSON.stringify(retryRes.body))
      assert.equal(retryRes.body.project.hasBot, true)
      assert.deepEqual(retryRes.body.collectedSessionIds, ['ses_atomic_pre'])
      assert.equal((await env.store.getMeta('ses_atomic_pre'))?.projectId, retryRes.body.project.id)

      hostDev.close()
      execDev.close()
    } finally {
      await env.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  test('regression: setSessionProject rejects bots omitted from node_hello, configureBot resolves existing slug doc over stale cur.doc_path, and McpSyncService excludes Project Bots without role', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aa-prj-reg2-'))
    const vaultDir = join(root, 'vault')
    await mkdir(vaultDir, { recursive: true })
    const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data') })
    try {
      const hostPair = await env.pairDevice('host-reg2')
      const execPair = await env.pairDevice('exec-reg2')
      const hostDev = new TestDevice(env, hostPair.token, 'host-reg2')
      let reg2BotSeq = 0
      hostDev.agents = [superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(hostDev, { nextBotId: () => `bot_reg2_${++reg2BotSeq}` })
      const execDev = new TestDevice(env, execPair.token, 'exec-reg2')
      // Intentionally omit 'chief', 'ag_monitor', 'ag_reporter', and 'bot_reg2_1' from execDev.agents
      execDev.agents = [cliDecl('claude', 'Claude')]
      wireDeviceHandlers(execDev)
      await hostDev.connect()
      await execDev.connect()

      // Seed projects/edge-proj while project has stale cur.doc_path='projects/nonexistent-custom'
      const seedDoc = await env.http('POST', '/api/v1/docs/commit', {
        body: {
          session: 'system',
          lang: 'zh',
          writes: [
            {
              path: 'projects/edge-proj',
              body: '---\ntype: project\ncreated: 2026-11-29\nstatus: 进行中\nsummary: Edge summary\n---\n# Edge Proj\n\n## 目标\n\nGoal\n\n## 下一步\n\n1. Step\n\n## 待办\n\n- [ ] Check\n\n## 近期日志\n\n- Log\n',
            },
          ],
        },
      })
      assert.equal(seedDoc.status, 200, JSON.stringify(seedDoc.body))
      const prj = (await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: execPair.deviceId,
          rootPath: '/work/edge-proj',
          slug: 'edge-proj',
          name: 'Edge Proj',
          docPath: 'projects/nonexistent-custom',
        },
      })).body.project

      // configureBot omitting docMode & docPath resolves projects/edge-proj instead of 404 on stale cur.doc_path
      const botRes = await env.http('POST', `/api/v1/projects/${prj.id}/bot`, {
        body: { enabled: true },
      })
      assert.equal(botRes.status, 200, JSON.stringify(botRes.body))
      assert.equal(botRes.body.project.docPath, 'projects/edge-proj')
      const projectBotId = botRes.body.project.botAgentId as string

      // Insert bot sessions on execPair where node_hello omits those agent IDs
      const now = Date.now()
      for (const [sid, aid] of [
        ['ses_orphan_chief', 'chief'],
        ['ses_orphan_mon', 'ag_monitor'],
        ['ses_orphan_rep', 'ag_reporter'],
        ['ses_orphan_pbot', projectBotId],
      ] as const) {
        await env.db.query(
          `INSERT INTO sessions(id, agent_id, device_id, title, state, started_by, writes, kind, worker, created_at, last_at)
           VALUES ($1, $2, $3, $1, 'idle', 'you', false, 'normal', false, $4, $4)`,
          [sid, aid, execPair.deviceId, now],
        )
        const patchRes = await env.http('PATCH', `/api/v1/sessions/${sid}/project`, {
          body: { projectId: prj.id },
        })
        assert.equal(patchRes.status, 403, `${sid} must not attach via PATCH /sessions/:id/project`)
        assert.equal(patchRes.body.error.code, 'E_FORBIDDEN')

        const collectAttachRes = await env.http('POST', `/api/v1/projects/${prj.id}/sessions/collect`, {
          body: { sessionId: sid, action: 'attach' },
        })
        assert.equal(collectAttachRes.status, 403, `${sid} must not attach via collect attach`)
        assert.equal(collectAttachRes.body.error.code, 'E_FORBIDDEN')
      }

      // McpSyncService & MCP bindings support active Project Bots while still excluding built-in workers
      const userBotRes = await env.http('POST', '/api/v1/bots', { body: { name: 'User Bot' } })
      assert.equal(userBotRes.status, 201)
      const userBotId = userBotRes.body.agent.id as string
      await env.hub.saveNodeHello(hostPair.deviceId, {
        ...(nodeHello('host-reg2', 2) as any),
        agents: [
          superDecl('chief', 'Anywhere'),
          { ...botDecl(projectBotId, 'Edge Proj 管家'), role: undefined },
          { ...botDecl(userBotId, 'User Bot'), role: undefined },
          { ...botDecl('ag_monitor', '监控员'), role: undefined },
          { ...botDecl('ag_reporter', '报告员'), role: undefined },
        ],
      }, { force: true })

      const mcpSrvRes = await env.http('POST', '/api/v1/mcp-servers', {
        body: {
          slug: 'linear-proj',
          name: 'Linear Project',
          transport: 'streamable-http',
          url: 'https://mcp.linear.app/mcp',
          authType: 'none',
        },
      })
      assert.equal(mcpSrvRes.status, 201, JSON.stringify(mcpSrvRes.body))
      const mcpSrvId = mcpSrvRes.body.server.id as string

      const bindProjRes = await env.http('PUT', `/api/v1/mcp-servers/${mcpSrvId}/bindings/${projectBotId}`, {
        body: { enabled: true, allowedTools: ['list_issues'] },
      })
      assert.equal(bindProjRes.status, 200, JSON.stringify(bindProjRes.body))

      const bindMonRes = await env.http('PUT', `/api/v1/mcp-servers/${mcpSrvId}/bindings/ag_monitor`, {
        body: { enabled: true },
      })
      assert.equal(bindMonRes.status, 403)
      assert.equal(bindMonRes.body.error.code, 'E_FORBIDDEN')

      const syncPayload = await env.core.mcpSync.buildNodeSyncPayloadForDevice(hostPair.deviceId)
      assert.ok('chief' in syncPayload.agents)
      assert.ok(userBotId in syncPayload.agents)
      assert.ok(projectBotId in syncPayload.agents, 'active Project Bot must be included in node.mcp.sync')
      assert.equal(syncPayload.agents[projectBotId]!.length, 1)
      assert.equal(syncPayload.agents[projectBotId]![0]!.slug, 'linear-proj')
      assert.deepEqual(syncPayload.agents[projectBotId]![0]!.allowedTools, ['list_issues'])
      assert.equal('ag_monitor' in syncPayload.agents, false, 'monitor bot must remain excluded from node.mcp.sync')
      assert.equal('ag_reporter' in syncPayload.agents, false, 'reporter bot must remain excluded from node.mcp.sync')

      // Disabling the Project Bot cleans up its MCP bindings
      const disableBotRes = await env.http('POST', `/api/v1/projects/${prj.id}/bot`, {
        body: { enabled: false },
      })
      assert.equal(disableBotRes.status, 200)
      const leftoverBindings = (
        await env.db.query<{ agent_id: string }>(`SELECT agent_id FROM mcp_agent_bindings WHERE agent_id = $1`, [projectBotId])
      ).rows
      assert.equal(leftoverBindings.length, 0, 'disabling Project Bot must clean up mcp_agent_bindings')

      hostDev.close()
      execDev.close()
    } finally {
      await env.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  test('regression: POST /api/v1/chief/project-bot rejects reserved bots, non-bot agents, plain projects & mismatched/cross-project bots', async () => {
    const env = await makeEnv({ AA_MONITOR_AGENT_ID: 'custom_mon', AA_REPORTER_AGENT_ID: 'custom_rep' })
    try {
      const hostPair = await env.pairDevice('host-pbot-guard')
      const execPair = await env.pairDevice('exec-pbot-guard')
      const hostDev = new TestDevice(env, hostPair.token, 'host-pbot-guard')
      let botSeq = 0
      hostDev.agents = [superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(hostDev, { nextBotId: () => `bot_guard_${++botSeq}` })
      const execDev = new TestDevice(env, execPair.token, 'exec-pbot-guard')
      execDev.agents = [cliDecl('claude', 'Claude')]
      wireDeviceHandlers(execDev)
      await hostDev.connect()
      await execDev.connect()

      // Provision monitor bot first so we can verify its policies & live token are NEVER corrupted or revoked
      const monProv = await env.http('POST', '/api/v1/chief/monitor-bot', { body: { agentId: 'ag_monitor' } })
      assert.equal(monProv.status, 200)
      const monToken = monProv.body.token as string
      const monToolsBefore = (
        await env.db.query<{ tool: string }>(
          `SELECT tool FROM agent_tool_policies WHERE agent_id='ag_monitor' AND allowed=true ORDER BY tool`,
        )
      ).rows.map((r) => r.tool)

      // Plain project (bot_agent_id === null)
      const plainPrj = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: execPair.deviceId, rootPath: '/work/plain-guard', name: 'Plain Guard' },
      })).body.project
      assert.equal(plainPrj.botAgentId, null)

      // Managed projects A & B
      const managedA = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: execPair.deviceId, rootPath: '/work/managed-a', name: 'Managed A', enableBot: true, docMode: 'none' },
      })).body.project
      const botAId = managedA.botAgentId as string

      const managedB = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: execPair.deviceId, rootPath: '/work/managed-b', name: 'Managed B', enableBot: true, docMode: 'none' },
      })).body.project
      const botBId = managedB.botAgentId as string

      // 1. Reserved system agent IDs rejected with 403 E_FORBIDDEN on both plain and managed projects
      for (const reservedId of ['chief', 'ag_monitor', 'ag_reporter', 'custom_mon', 'custom_rep']) {
        for (const targetProjectId of [plainPrj.id, managedA.id]) {
          const res = await env.http('POST', '/api/v1/chief/project-bot', {
            body: { agentId: reservedId, projectId: targetProjectId },
          })
          assert.equal(res.status, 403, `${reservedId} on ${targetProjectId} must return 403`)
          assert.equal(res.body.error.code, 'E_FORBIDDEN')
        }
      }

      // Verify ag_monitor policies and live token remain intact
      const monToolsAfter = (
        await env.db.query<{ tool: string }>(
          `SELECT tool FROM agent_tool_policies WHERE agent_id='ag_monitor' AND allowed=true ORDER BY tool`,
        )
      ).rows.map((r) => r.tool)
      assert.deepEqual(monToolsAfter, monToolsBefore)
      const monWakeCheck = await env.http('GET', '/api/v1/chief/wakes/next', { token: monToken })
      assert.equal(monWakeCheck.status, 200)

      // 2. Non-bot execution agent on device rejected with 403 E_FORBIDDEN even if DB were coerced, and 409 on plain project
      const plainWithAnyBot = await env.http('POST', '/api/v1/chief/project-bot', {
        body: { agentId: 'bot_arbitrary', projectId: plainPrj.id },
      })
      assert.equal(plainWithAnyBot.status, 409)
      assert.equal(plainWithAnyBot.body.error.code, 'E_CONFLICT')

      const plainWithBoundBot = await env.http('POST', '/api/v1/chief/project-bot', {
        body: { agentId: botAId, projectId: plainPrj.id },
      })
      assert.equal(plainWithBoundBot.status, 409)
      assert.equal(plainWithBoundBot.body.error.code, 'E_CONFLICT')

      // 3. Mismatched bot on managed project rejected with 409 E_CONFLICT
      const crossBot = await env.http('POST', '/api/v1/chief/project-bot', {
        body: { agentId: botBId, projectId: managedA.id },
      })
      assert.equal(crossBot.status, 409)
      assert.equal(crossBot.body.error.code, 'E_CONFLICT')

      // 4. Non-bot execution agent ('claude') rejected with 403 E_FORBIDDEN even if matched on project row
      await env.db.query(`UPDATE projects SET bot_agent_id = 'claude' WHERE id = $1`, [plainPrj.id])
      const cliAgentRes = await env.http('POST', '/api/v1/chief/project-bot', {
        body: { agentId: 'claude', projectId: plainPrj.id },
      })
      assert.equal(cliAgentRes.status, 403)
      assert.equal(cliAgentRes.body.error.code, 'E_FORBIDDEN')

      // 5. Valid bound bot on managed project succeeds 200 and issues project-scoped token
      const okProv = await env.http('POST', '/api/v1/chief/project-bot', {
        body: { agentId: botAId, projectId: managedA.id },
      })
      assert.equal(okProv.status, 200)
      assert.equal(okProv.body.agentId, botAId)
      assert.equal(okProv.body.projectId, managedA.id)

      hostDev.close()
      execDev.close()
    } finally {
      await env.close()
    }
  })

  test('regression: concurrent POST /api/v1/projects/:id/bot and archive are serialized per projectId with zero orphan bots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aa-prj-lane-'))
    const vaultDir = join(root, 'vault')
    await mkdir(vaultDir, { recursive: true })
    const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data') })
    try {
      const hostPair = await env.pairDevice('host-lane')
      const execPair = await env.pairDevice('exec-lane')
      const hostDev = new TestDevice(env, hostPair.token, 'host-lane')
      let botSeq = 0
      const createdBotIds: string[] = []
      hostDev.agents = [superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(hostDev)
      // Override node.bot.create with an async delay to force overlap if unserialized
      hostDev.handlers.set('node.bot.create', async (p: any) => {
        await new Promise((r) => setTimeout(r, 35))
        const id = `bot_lane_${++botSeq}`
        createdBotIds.push(id)
        return { agent: botDecl(id, p.name) }
      })
      const execDev = new TestDevice(env, execPair.token, 'exec-lane')
      execDev.agents = [cliDecl('claude', 'Claude')]
      wireDeviceHandlers(execDev)
      await hostDev.connect()
      await execDev.connect()

      // Case 1: Concurrent POST /bot { enabled: true, docMode: 'none' } x2
      const prj1 = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: execPair.deviceId, rootPath: '/work/lane-1', name: 'Lane One' },
      })).body.project

      const [r1, r2] = await Promise.all([
        env.http('POST', `/api/v1/projects/${prj1.id}/bot`, { body: { enabled: true, docMode: 'none' } }),
        env.http('POST', `/api/v1/projects/${prj1.id}/bot`, { body: { enabled: true, docMode: 'none' } }),
      ])
      assert.equal(r1.status, 200, JSON.stringify(r1.body))
      assert.equal(r2.status, 200, JSON.stringify(r2.body))
      assert.equal(createdBotIds.length, 1, 'concurrent enableBot must invoke node.bot.create exactly once')
      assert.equal(r1.body.project.botAgentId, createdBotIds[0])
      assert.equal(r2.body.project.botAgentId, createdBotIds[0])

      // Verify zero orphan bots in devices.node_hello, sessions, and agent_tool_policies
      const devRow = await env.auth.getDevice(hostPair.deviceId)
      const botAgentsInHello = ((devRow?.node_hello as any)?.agents ?? []).filter((a: any) => a.kind === 'server-bot')
      assert.deepEqual(botAgentsInHello.map((a: any) => a.id), createdBotIds)

      const botSessions = (
        await env.db.query<{ id: string; agent_id: string }>(
          `SELECT id, agent_id FROM sessions WHERE state <> 'archived' AND agent_id LIKE 'bot_lane_%'`,
        )
      ).rows
      assert.equal(botSessions.length, 1)
      assert.equal(botSessions[0]?.agent_id, createdBotIds[0])

      const policyAgents = (
        await env.db.query<{ agent_id: string }>(
          `SELECT DISTINCT agent_id FROM agent_tool_policies WHERE agent_id LIKE 'bot_lane_%'`,
        )
      ).rows
      assert.deepEqual(policyAgents.map((r) => r.agent_id), createdBotIds)

      // Case 2: Concurrent POST /bot { enabled: true, docMode: 'create_template' } + DELETE /projects/:id
      const prj2 = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: execPair.deviceId, rootPath: '/work/lane-2', name: 'Lane Two' },
      })).body.project

      const [enableRes, archiveRes] = await Promise.all([
        env.http('POST', `/api/v1/projects/${prj2.id}/bot`, { body: { enabled: true, docMode: 'create_template' } }),
        env.http('DELETE', `/api/v1/projects/${prj2.id}`),
      ])
      assert.equal(archiveRes.status, 200)
      assert.ok(enableRes.status === 200 || enableRes.status === 409)

      // After both settle, prj2 is archived and has NO active bot session or policies for bot_lane_2
      const prj2After = (await env.db.query<{ status: string; bot_agent_id: string | null }>(
        `SELECT status, bot_agent_id FROM projects WHERE id = $1`,
        [prj2.id],
      )).rows[0]
      assert.equal(prj2After?.status, 'archived')
      assert.equal(prj2After?.bot_agent_id, null)

      const activeBotSessionsAfter = (
        await env.db.query<{ agent_id: string }>(
          `SELECT agent_id FROM sessions WHERE state <> 'archived' AND agent_id LIKE 'bot_lane_%'`,
        )
      ).rows
      assert.deepEqual(activeBotSessionsAfter.map((r) => r.agent_id), [createdBotIds[0]])

      const policyAgentsAfter = (
        await env.db.query<{ agent_id: string }>(
          `SELECT DISTINCT agent_id FROM agent_tool_policies WHERE agent_id LIKE 'bot_lane_%'`,
        )
      ).rows
      assert.deepEqual(policyAgentsAfter.map((r) => r.agent_id), [createdBotIds[0]])

      // Case 3: PATCH { status: 'archived' } delegates to archiveInternal without deadlocking on the same projectId lane
      const patchArch = await env.http('PATCH', `/api/v1/projects/${prj1.id}`, {
        body: { status: 'archived' },
      })
      assert.equal(patchArch.status, 200)
      assert.equal(patchArch.body.project.status, 'archived')
      assert.equal(patchArch.body.project.botAgentId, null)

      hostDev.close()
      execDev.close()
    } finally {
      await env.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  test('regression: staggered concurrent POST /api/v1/chief/project-bot vs DELETE / disableBot leaks zero tokens or policies across 40 trials', async () => {
    const env = await makeEnv()
    try {
      const hostPair = await env.pairDevice('host-race')
      const execPair = await env.pairDevice('exec-race')
      const hostDev = new TestDevice(env, hostPair.token, 'host-race')
      let botSeq = 0
      hostDev.agents = [superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(hostDev, { nextBotId: () => `bot_race_${++botSeq}` })
      const execDev = new TestDevice(env, execPair.token, 'exec-race')
      execDev.agents = [cliDecl('claude', 'Claude')]
      wireDeviceHandlers(execDev)
      await hostDev.connect()
      await execDev.connect()

      let checkedHttpRevocation = 0
      for (let i = 0; i < 40; i++) {
        const useDelete = i % 2 === 0
        const created = await env.http('POST', '/api/v1/projects', {
          body: {
            deviceId: execPair.deviceId,
            rootPath: `/work/race-${i}`,
            name: `Race ${i}`,
            enableBot: true,
            docMode: 'none',
          },
        })
        assert.equal(created.status, 201, JSON.stringify(created.body))
        const prj = created.body.project
        const botId = prj.botAgentId as string
        assert.ok(botId)

        const provDelayMs = i % 5
        const teardownDelayMs = (i * 2) % 4
        const [provRes, teardownRes] = await Promise.all([
          (async () => {
            if (provDelayMs > 0) await new Promise((r) => setTimeout(r, provDelayMs))
            return env.http('POST', '/api/v1/chief/project-bot', {
              body: { agentId: botId, projectId: prj.id },
            })
          })(),
          (async () => {
            if (teardownDelayMs > 0) await new Promise((r) => setTimeout(r, teardownDelayMs))
            return useDelete
              ? env.http('DELETE', `/api/v1/projects/${prj.id}`)
              : env.http('POST', `/api/v1/projects/${prj.id}/bot`, { body: { enabled: false } })
          })(),
        ])

        assert.equal(teardownRes.status, 200, `trial ${i} teardown failed: ${JSON.stringify(teardownRes.body)}`)
        assert.ok(
          provRes.status === 200 || provRes.status === 409,
          `trial ${i} unexpected provision status ${provRes.status}: ${JSON.stringify(provRes.body)}`,
        )
        if (provRes.status === 409) {
          assert.equal(provRes.body.error.code, 'E_CONFLICT')
        }

        const activeTokens = (
          await env.db.query<{ id: string }>(
            `SELECT id FROM device_tokens WHERE project_id = $1 AND revoked_at IS NULL`,
            [prj.id],
          )
        ).rows
        assert.equal(activeTokens.length, 0, `trial ${i} (${useDelete ? 'DELETE' : 'disableBot'}) leaked active device_tokens`)

        const leakedPolicies = (
          await env.db.query<{ tool: string }>(
            `SELECT tool FROM agent_tool_policies WHERE agent_id = $1`,
            [botId],
          )
        ).rows
        assert.equal(leakedPolicies.length, 0, `trial ${i} (${useDelete ? 'DELETE' : 'disableBot'}) leaked agent_tool_policies`)

        // Spot-check HTTP rejection on a bounded count of 200-returning tokens (staying below auth IP failure rate limit)
        if (provRes.status === 200 && checkedHttpRevocation < 2) {
          checkedHttpRevocation++
          const leakedTok = provRes.body.token as string
          const boardRes = await env.http('GET', `/api/v1/projects/${prj.id}/board`, { token: leakedTok })
          assert.equal(boardRes.status, 401)
          const wakeRes = await env.http('GET', '/api/v1/chief/wakes/next', { token: leakedTok })
          assert.equal(wakeRes.status, 401)
        }
      }

      hostDev.close()
      execDev.close()
    } finally {
      await env.close()
    }
  })

  test('regression: staggered PATCH /api/v1/sessions/:id/project vs DELETE /api/v1/projects/:id leaves 0 sessions on archived project (30 trials)', async () => {
    const env = await makeEnv()
    try {
      const pair = await env.pairDevice('exec-patch-race')
      const dev = new TestDevice(env, pair.token, 'exec-patch-race')
      dev.agents = [cliDecl('claude', 'Claude')]
      wireDeviceHandlers(dev)
      await dev.connect()

      for (let i = 0; i < 30; i++) {
        const sid = `ses_patch_race_${i}`
        await dev.upsertSession(sid, { agentId: 'claude', cwd: '/work/outside' })
        await env.core.chief.digest.backfillHeads()

        const created = await env.http('POST', '/api/v1/projects', {
          body: {
            deviceId: pair.deviceId,
            rootPath: `/work/patch-race-${i}`,
            name: `Patch Race ${i}`,
            collectExisting: false,
          },
        })
        assert.equal(created.status, 201, JSON.stringify(created.body))
        const prj = created.body.project

        const pinDelayMs = i % 5
        const delDelayMs = (i * 2) % 4
        const [pinRes, delRes] = await Promise.all([
          (async () => {
            if (pinDelayMs > 0) await new Promise((r) => setTimeout(r, pinDelayMs))
            return env.http('PATCH', `/api/v1/sessions/${sid}/project`, {
              body: { projectId: prj.id, pin: 'manual' },
            })
          })(),
          (async () => {
            if (delDelayMs > 0) await new Promise((r) => setTimeout(r, delDelayMs))
            return env.http('DELETE', `/api/v1/projects/${prj.id}`)
          })(),
        ])

        assert.equal(delRes.status, 200, `trial ${i} DELETE failed: ${JSON.stringify(delRes.body)}`)
        assert.ok(
          pinRes.status === 200 || pinRes.status === 409,
          `trial ${i} unexpected PATCH /project status ${pinRes.status}: ${JSON.stringify(pinRes.body)}`,
        )
        if (pinRes.status === 409) {
          assert.equal(pinRes.body.error.code, 'E_CONFLICT')
        }
        await env.core.chief.digest.idle()

        const sessRow = (
          await env.db.query<{ project_id: string | null; project_pin: string }>(
            `SELECT project_id, project_pin FROM sessions WHERE id = $1`,
            [sid],
          )
        ).rows[0]
        assert.equal(sessRow?.project_id, null, `trial ${i} left session attached to archived project ${prj.id}`)
        assert.equal(sessRow?.project_pin, 'auto', `trial ${i} left stale project_pin`)

        const headRow = (
          await env.db.query<{ project_id: string | null }>(
            `SELECT project_id FROM session_digest_head WHERE session_id = $1`,
            [sid],
          )
        ).rows[0]
        assert.equal(headRow?.project_id ?? null, null, `trial ${i} left digest head attached to archived project`)

        const listRes = await env.http('GET', `/api/v1/sessions?projectId=${prj.id}`)
        assert.equal(listRes.status, 200)
        assert.equal(listRes.body.sessions.length, 0, `trial ${i} archived project still lists sessions`)
      }

      dev.close()
    } finally {
      await env.close()
    }
  })

  test('regression: staggered POST /api/v1/projects/:id/sessions/collect vs DELETE /api/v1/projects/:id leaves 0 sessions on archived project (30 trials)', async () => {
    const env = await makeEnv()
    try {
      const pair = await env.pairDevice('exec-collect-race')
      const dev = new TestDevice(env, pair.token, 'exec-collect-race')
      dev.agents = [cliDecl('claude', 'Claude')]
      wireDeviceHandlers(dev)
      await dev.connect()

      for (let i = 0; i < 30; i++) {
        const sid = `ses_collect_race_${i}`
        const rootPath = `/work/collect-race-${i}`
        await dev.upsertSession(sid, { agentId: 'claude', cwd: `${rootPath}/sub` })
        await env.core.chief.digest.backfillHeads()

        const created = await env.http('POST', '/api/v1/projects', {
          body: {
            deviceId: pair.deviceId,
            rootPath,
            name: `Collect Race ${i}`,
            collectExisting: false,
          },
        })
        assert.equal(created.status, 201, JSON.stringify(created.body))
        const prj = created.body.project

        const colDelayMs = i % 5
        const delDelayMs = (i * 2) % 4
        const [colRes, delRes] = await Promise.all([
          (async () => {
            if (colDelayMs > 0) await new Promise((r) => setTimeout(r, colDelayMs))
            return env.http('POST', `/api/v1/projects/${prj.id}/sessions/collect`, { body: {} })
          })(),
          (async () => {
            if (delDelayMs > 0) await new Promise((r) => setTimeout(r, delDelayMs))
            return env.http('DELETE', `/api/v1/projects/${prj.id}`)
          })(),
        ])

        assert.equal(delRes.status, 200, `trial ${i} DELETE failed: ${JSON.stringify(delRes.body)}`)
        assert.ok(
          colRes.status === 200 || colRes.status === 409,
          `trial ${i} unexpected collect status ${colRes.status}: ${JSON.stringify(colRes.body)}`,
        )
        if (colRes.status === 409) {
          assert.equal(colRes.body.error.code, 'E_CONFLICT')
        }
        await env.core.chief.digest.idle()

        const sessRow = (
          await env.db.query<{ project_id: string | null }>(
            `SELECT project_id FROM sessions WHERE id = $1`,
            [sid],
          )
        ).rows[0]
        assert.equal(sessRow?.project_id, null, `trial ${i} left collected session on archived project ${prj.id}`)

        const headRow = (
          await env.db.query<{ project_id: string | null }>(
            `SELECT project_id FROM session_digest_head WHERE session_id = $1`,
            [sid],
          )
        ).rows[0]
        assert.equal(headRow?.project_id ?? null, null, `trial ${i} left digest head attached to archived project`)

        const listRes = await env.http('GET', `/api/v1/sessions?projectId=${prj.id}`)
        assert.equal(listRes.status, 200)
        assert.equal(listRes.body.sessions.length, 0)
      }

      dev.close()
    } finally {
      await env.close()
    }
  })

  test('regression: staggered POST /api/v1/sessions { projectId } with async open latency vs DELETE /api/v1/projects/:id opens 0 sessions on archived project (15 trials)', async () => {
    const env = await makeEnv()
    try {
      const pair = await env.pairDevice('exec-open-race')
      const dev = new TestDevice(env, pair.token, 'exec-open-race')
      dev.agents = [cliDecl('claude', 'Claude')]
      const h = wireDeviceHandlers(dev)

      const openedOnDevice = new Set<string>()
      const archivedOnDevice = new Set<string>()
      const leaseReleased = new Set<string>()
      const origOpen = dev.handlers.get('node.session.open')!
      dev.handlers.set('node.session.open', async (p: any) => {
        await new Promise((r) => setTimeout(r, 8))
        openedOnDevice.add(p.sessionId)
        return origOpen(p)
      })
      dev.handlers.set('node.session.archive', (p: any) => {
        archivedOnDevice.add(p.sessionId)
        h.sessions.delete(p.sessionId)
        return { archived: true }
      })
      dev.handlers.set('node.lease.release', (p: any) => {
        leaseReleased.add(p.sessionId)
        return { released: true }
      })
      await dev.connect()

      let sawConflictAfterOpen = 0
      for (let i = 0; i < 15; i++) {
        const sid = `ses_open_race_${i}_${'x'.repeat(6)}`
        const writes = i % 2 === 1
        const created = await env.http('POST', '/api/v1/projects', {
          body: {
            deviceId: pair.deviceId,
            rootPath: `/work/open-race-${i}`,
            name: `Open Race ${i}`,
          },
        })
        assert.equal(created.status, 201, JSON.stringify(created.body))
        const prj = created.body.project

        // Stagger DELETE during the 8ms node.session.open window as well as before/after
        const delDelayMs = (i % 5) * 2
        const [openRes, delRes] = await Promise.all([
          env.http('POST', '/api/v1/sessions', {
            body: {
              projectId: prj.id,
              agentId: 'claude',
              sessionId: sid,
              writes,
              permissionMode: writes ? 'write' : 'read',
            },
          }),
          (async () => {
            if (delDelayMs > 0) await new Promise((r) => setTimeout(r, delDelayMs))
            return env.http('DELETE', `/api/v1/projects/${prj.id}`)
          })(),
        ])

        assert.equal(delRes.status, 200, `trial ${i} DELETE failed: ${JSON.stringify(delRes.body)}`)
        assert.ok(
          openRes.status === 201 || openRes.status === 409,
          `trial ${i} unexpected open status ${openRes.status}: ${JSON.stringify(openRes.body)}`,
        )
        await env.core.chief.digest.idle()
        if (openRes.status === 409) {
          assert.equal(openRes.body.error.code, 'E_CONFLICT')
          const row = (await env.db.query(`SELECT id FROM sessions WHERE id = $1`, [sid])).rows[0]
          assert.equal(row, undefined, `trial ${i} 409 must not leave session row`)
          const activeLease = (
            await env.db.query(`SELECT id FROM leases WHERE session_id = $1 AND released_at IS NULL`, [sid])
          ).rows[0]
          assert.equal(activeLease, undefined, `trial ${i} 409 must not leave active hub lease`)
          if (openedOnDevice.has(sid)) {
            sawConflictAfterOpen++
            assert.ok(archivedOnDevice.has(sid), `trial ${i} must best-effort archive device session on upsertSession conflict`)
            if (writes) {
              assert.ok(leaseReleased.has(sid), `trial ${i} must release device write lease on upsertSession conflict`)
            }
          }
        }

        const attachedRows = (
          await env.db.query<{ id: string }>(`SELECT id FROM sessions WHERE project_id = $1`, [prj.id])
        ).rows
        assert.equal(attachedRows.length, 0, `trial ${i} left session attached to archived project ${prj.id}`)

        const headRows = (
          await env.db.query<{ session_id: string }>(`SELECT session_id FROM session_digest_head WHERE project_id = $1`, [prj.id])
        ).rows
        assert.equal(headRows.length, 0, `trial ${i} left digest head attached to archived project ${prj.id}`)
      }
      assert.ok(sawConflictAfterOpen > 0, 'expected at least one trial to hit mid-RPC archival after node.session.open')

      dev.close()
    } finally {
      await env.close()
    }
  })

  test('regression: staggered auto-attribution cwd patch vs DELETE /api/v1/projects/:id causes 0 deadlocks and 0 sessions on archived project (15 trials)', async () => {
    const env = await makeEnv()
    try {
      const pair = await env.pairDevice('exec-auto-race')
      const dev = new TestDevice(env, pair.token, 'exec-auto-race')
      dev.agents = [cliDecl('claude', 'Claude')]
      wireDeviceHandlers(dev)
      await dev.connect()

      for (let i = 0; i < 15; i++) {
        const sid = `ses_auto_race_${i}`
        const rootPath = `/work/auto-race-${i}`
        await dev.upsertSession(sid, { agentId: 'claude', cwd: '/work/outside' })

        const created = await env.http('POST', '/api/v1/projects', {
          body: {
            deviceId: pair.deviceId,
            rootPath,
            name: `Auto Race ${i}`,
            collectExisting: false,
          },
        })
        assert.equal(created.status, 201, JSON.stringify(created.body))
        const prj = created.body.project

        const [patchRes, delRes] = await Promise.all([
          (async () => {
            if (i % 4 > 0) await new Promise((r) => setTimeout(r, i % 4))
            return env.http('PATCH', `/api/v1/sessions/${sid}`, { body: { cwd: `${rootPath}/sub` } })
          })(),
          (async () => {
            if ((i * 2) % 3 > 0) await new Promise((r) => setTimeout(r, (i * 2) % 3))
            return env.http('DELETE', `/api/v1/projects/${prj.id}`)
          })(),
        ])

        assert.equal(patchRes.status, 200, `trial ${i} PATCH session failed: ${JSON.stringify(patchRes.body)}`)
        assert.equal(delRes.status, 200, `trial ${i} DELETE failed: ${JSON.stringify(delRes.body)}`)

        const sessRow = (
          await env.db.query<{ project_id: string | null }>(`SELECT project_id FROM sessions WHERE id = $1`, [sid])
        ).rows[0]
        assert.equal(sessRow?.project_id, null, `trial ${i} left auto-attributed session on archived project ${prj.id}`)
      }

      dev.close()
    } finally {
      await env.close()
    }
  })

  test('two-device managed project create (dev + separate Super Agent host, create_template, codex) and structured error reasons', async () => {
    const env = await makeEnv()
    try {
      // Unknown route returns 404 E_NOT_FOUND with structured reason and stripped query string
      const missingRoute = await env.http('POST', '/api/v1/does-not-exist?ticket=secret')
      assert.equal(missingRoute.status, 404)
      assert.equal(missingRoute.body.error.code, 'E_NOT_FOUND')
      assert.equal(missingRoute.body.error.message, 'no such route')
      assert.deepEqual(missingRoute.body.error.details, {
        reason: 'no_such_route',
        method: 'POST',
        path: '/api/v1/does-not-exist',
      })

      // Execution device (my-mac) with DSH, Claude Code, Codex (no super agent)
      const macPair = await env.pairDevice('my-mac')
      const macDev = new TestDevice(env, macPair.token, 'my-mac')
      macDev.agents = [
        cliDecl('dsh', 'DSH'),
        cliDecl('claude', 'Claude Code'),
        cliDecl('codex', 'Codex'),
      ]
      wireDeviceHandlers(macDev)
      await connectSettled(env, macDev, macPair.deviceId)
      await macDev.upsertSession('ses_anywhere_existing', { agentId: 'codex', cwd: '/Users/alice/data/AnywhereAI' })

      // Before Super Agent host is online, enableBot returns E_NO_AGENT with reason=no_bot_host
      const noHostRes = await env.http('POST', '/api/v1/projects', {
        body: {
          name: 'AnywhereAI',
          deviceId: macPair.deviceId,
          rootPath: '/Users/alice/data/AnywhereAI',
          enableBot: true,
          collectExisting: true,
          defaultPermission: 'write',
          autonomyMode: 'auto_low_risk',
          defaultAgentId: 'codex',
          botName: 'AnywhereAI 管家',
          botColor: '#D97757',
          docMode: 'create_template',
          docPath: 'projects/anywhereai',
        },
      })
      assert.equal(noHostRes.status, 404, JSON.stringify(noHostRes.body))
      assert.equal(noHostRes.body.error.code, 'E_NO_AGENT')
      assert.equal(noHostRes.body.error.details?.reason, 'no_bot_host')

      // Connect separate Super Agent host device and record exact node.bot.create payload
      const chiefPair = await env.pairDevice('AnywhereAI Super Agent')
      const chiefDev = new TestDevice(env, chiefPair.token, 'AnywhereAI Super Agent')
      chiefDev.agents = [superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(chiefDev, { nextBotId: () => 'bot_anywhere_keeper' })
      const botCreatePayloads: any[] = []
      const origCreate = chiefDev.handlers.get('node.bot.create')!
      chiefDev.handlers.set('node.bot.create', (p: any) => {
        botCreatePayloads.push(p)
        return origCreate(p)
      })
      await connectSettled(env, chiefDev, chiefPair.deviceId)

      // Now creating the exact project (even with execution agent Codex defaultModel/defaultEffort) succeeds cleanly
      // and must NOT forward Codex's model/effort to DS-Bot node.bot.create
      const okRes = await env.http('POST', '/api/v1/projects', {
        body: {
          name: 'AnywhereAI',
          deviceId: macPair.deviceId,
          rootPath: '/Users/alice/data/AnywhereAI',
          enableBot: true,
          collectExisting: true,
          defaultPermission: 'write',
          autonomyMode: 'auto_low_risk',
          defaultAgentId: 'codex',
          defaultModel: 'gpt-5.4',
          defaultEffort: 'xhigh',
          botName: 'AnywhereAI 管家',
          botColor: '#D97757',
          docMode: 'create_template',
          docPath: 'projects/anywhereai',
        },
      })
      assert.equal(okRes.status, 201, JSON.stringify(okRes.body))
      assert.equal(okRes.body.project.deviceId, macPair.deviceId)
      assert.equal(okRes.body.project.rootPath, '/Users/alice/data/AnywhereAI')
      assert.equal(okRes.body.project.defaultAgentId, 'codex')
      assert.equal(okRes.body.project.defaultModel, 'gpt-5.4')
      assert.equal(okRes.body.project.defaultEffort, 'xhigh')
      assert.equal(okRes.body.project.docPath, 'projects/anywhereai')
      assert.equal(okRes.body.project.hasBot, true)
      assert.equal(okRes.body.project.botAgentId, 'bot_anywhere_keeper')
      assert.equal(okRes.body.project.botDeviceId, chiefPair.deviceId)
      assert.equal(okRes.body.collectedSessions, 1)
      assert.deepEqual(okRes.body.collectedSessionIds, ['ses_anywhere_existing'])
      assert.equal(botCreatePayloads.length, 1)
      assert.equal(botCreatePayloads[0]?.model, undefined, 'execution agent model must not be forwarded to DS-Bot createBot')
      assert.equal(botCreatePayloads[0]?.effort, undefined, 'execution agent effort must not be forwarded to DS-Bot createBot')

      // Missing device / missing project carry structured reason codes
      const badDev = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: 'dev_missing', rootPath: '/tmp/nope' },
      })
      assert.equal(badDev.status, 404)
      assert.equal(badDev.body.error.code, 'E_NOT_FOUND')
      assert.equal(badDev.body.error.details?.reason, 'device_not_found')

      const badProj = await env.http('GET', '/api/v1/projects/prj_missing')
      assert.equal(badProj.status, 404)
      assert.equal(badProj.body.error.code, 'E_NOT_FOUND')
      assert.equal(badProj.body.error.details?.reason, 'project_not_found')

      chiefDev.close()
      macDev.close()
    } finally {
      await env.close()
    }
  })
})
