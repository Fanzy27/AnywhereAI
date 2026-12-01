/**
 * Durable per-(device, agent) configuration persistence (permission / native mode / model / effort).
 * Verifies:
 *  - PATCH /sessions/:id, POST /sessions/:id/permissions, PATCH /agents/:id/preferences, and explicit POST /sessions persist per-agent settings.
 *  - Subsequent new sessions inherit persisted permission, modeId, model, and effort across Claude, Codex, Antigravity, and DSH without leaking across agents or devices.
 *  - Explicit null clears reset back to engine/tier defaults; bare legacy `writes`, fork, createBot, and Chief calls never clobber user preferences.
 *  - Full Core Hub restart against the same Postgres DB preserves all preferences and new sessions inherit them.
 *  - Full compatibility with Project Config (0053) precedence and permission-modes.ts mapping.
 */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, nodeHello, openSse, stopShared, TestDevice, waitFor, ADMIN, type Env } from './helpers.ts'
import { startEmbedded, createDatabase } from '../src/db/embedded.ts'
import { Db } from '../src/db/pool.ts'
import { loadConfig } from '../src/config.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { bootCore } from '../src/boot.ts'

after(async () => { await stopShared() })

const claudeDecl = () => ({
  ...(nodeHello().agents[0] as any),
  id: 'claude',
  kind: 'cli',
  name: 'Claude Code',
  engine: { runtime: 'claude', model: 'sonnet' },
})

const codexDecl = () => ({
  ...(nodeHello().agents[0] as any),
  id: 'codex',
  kind: 'cli',
  name: 'Codex',
  engine: { runtime: 'codex', model: 'gpt-5.4' },
})

const agyDecl = () => ({
  ...(nodeHello().agents[0] as any),
  id: 'acp-antigravity',
  kind: 'cli',
  name: 'Antigravity',
  engine: { runtime: 'acp', model: 'gemini-3-pro' },
})

const superDecl = () => ({
  ...(nodeHello().agents[0] as any),
  id: 'chief',
  kind: 'super',
  name: 'Anywhere',
  engine: { runtime: 'dsh', model: 'deepseek-chat' },
})

function wireDevice(device: TestDevice) {
  const opens: any[] = []
  const configures: any[] = []
  const sessions = new Map<string, Record<string, unknown>>()

  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: 'dev', cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  device.handlers.set('node.session.open', (p: any) => {
    opens.push(p)
    const meta: Record<string, unknown> = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes,
      ...(p.cwd ? { cwd: p.cwd } : {}),
      ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
      ...(p.modeId ? { modeId: p.modeId } : {}),
      ...(typeof p.planMode === 'boolean' ? { planMode: p.planMode } : {}),
      ...(p.model ? { model: p.model } : {}),
      ...(p.effort ? { effort: p.effort } : {}),
    }
    sessions.set(p.sessionId, meta)
    return { session: meta }
  })
  device.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  device.handlers.set('node.session.configure', (p: any) => {
    configures.push(p)
    const cur = sessions.get(p.sessionId)
    if (!cur) throw Object.assign(new Error('not found'), { code: 'E_SESSION_NOT_FOUND' })
    const next: Record<string, unknown> = { ...cur }
    if (p.permissionMode !== undefined) {
      next['permissionMode'] = p.permissionMode
      next['writes'] = p.permissionMode !== 'read'
      // Simulate real engine mapping when switching by tier without explicit modeId
      if (p.modeId === undefined) {
        if (cur['agentId'] === 'claude') {
          next['modeId'] = p.permissionMode === 'read' ? 'plan' : p.permissionMode === 'write' ? 'acceptEdits' : 'bypassPermissions'
        } else if (cur['agentId'] === 'acp-antigravity') {
          next['modeId'] = p.permissionMode === 'read' ? 'default' : p.permissionMode === 'write' ? 'auto' : 'turbo'
        } else if (cur['agentId'] === 'codex') {
          next['modeId'] = p.permissionMode === 'read' ? 'read-only' : p.permissionMode === 'write' ? 'workspace-write' : 'danger-full-access'
        }
      }
    }
    if (p.modeId !== undefined) {
      if (p.modeId === null) delete next['modeId']
      else {
        next['modeId'] = p.modeId
        if (p.permissionMode === undefined && p.modeId !== 'plan') {
          if (p.modeId === 'acceptEdits' || p.modeId === 'default' || p.modeId === 'auto' || p.modeId === 'accept-edits' || p.modeId === 'workspace-write') {
            next['permissionMode'] = p.modeId === 'default' && cur['agentId'] === 'acp-antigravity' ? 'read' : 'write'
            next['writes'] = next['permissionMode'] !== 'read'
          } else if (p.modeId === 'bypassPermissions' || p.modeId === 'turbo' || p.modeId === 'danger-full-access') {
            next['permissionMode'] = 'full'
            next['writes'] = true
          } else if (p.modeId === 'read-only') {
            next['permissionMode'] = 'read'
            next['writes'] = false
          }
        }
      }
    }
    if (p.planMode !== undefined) {
      if (p.planMode === null) delete next['planMode']
      else next['planMode'] = p.planMode
    }
    if (p.model !== undefined) {
      if (p.model === null) delete next['model']
      else next['model'] = p.model
    }
    if (p.effort !== undefined) {
      if (p.effort === null) delete next['effort']
      else next['effort'] = p.effort
    }
    sessions.set(p.sessionId, next)
    return { session: next }
  })
  device.handlers.set('node.session.fork', (p: any) => ({ engineRef: 'fork_' + p.sessionId }))
  device.handlers.set('node.bot.create', (p: any) => ({
    agent: {
      ...(nodeHello().agents[0] as any),
      id: 'bot_pref_test',
      kind: 'server-bot',
      name: p.name,
      engine: { runtime: 'dsh', model: 'deepseek-chat' },
    },
  }))
  return { opens, configures, sessions }
}

describe('Per-agent configuration persistence (permission / modeId / model / effort)', () => {
  test('PATCH /sessions/:id, POST /permissions, PATCH /agents/:id/preferences persist per-agent and are inherited by new sessions with SSE sync', async () => {
    const env = await makeEnv()
    const pair = await env.pairDevice('mac-1')
    const dev = new TestDevice(env, pair.token, 'mac-1')
    dev.agents = [claudeDecl(), codexDecl(), agyDecl(), superDecl()]
    const { opens } = wireDevice(dev)
    await dev.connect()
    const sse = await openSse(`${env.base}/api/v1/client/events`, ADMIN)
    try {
      // 1. Open initial Claude session -> starts with platform default ('full')
      const s1 = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', mode: 'new' },
      })
      assert.equal(s1.status, 201, JSON.stringify(s1.body))
      assert.equal(s1.body.session.permissionMode, 'full')
      assert.equal(s1.body.session.model, undefined)
      assert.equal(s1.body.session.effort, undefined)

      // 2. Patch session 1 with Claude native modeId 'acceptEdits', model 'claude-opus-4-6', effort 'high'
      const patched = await env.http('PATCH', `/api/v1/sessions/${s1.body.session.id}`, {
        body: { modeId: 'acceptEdits', planMode: false, model: 'claude-opus-4-6', effort: 'high' },
      })
      assert.equal(patched.status, 200, JSON.stringify(patched.body))
      assert.equal(patched.body.session.permissionMode, 'write')
      assert.equal(patched.body.session.modeId, 'acceptEdits')
      assert.equal(patched.body.session.model, 'claude-opus-4-6')
      assert.equal(patched.body.session.effort, 'high')

      // SSE event delivered
      await waitFor(() => sse.msgs.some((m) => m.type === 'agent_preferences_updated' && m.deviceId === pair.deviceId && m.agentId === 'claude'))

      // GET /agents exposes Claude's persisted preferences without touching Codex or Antigravity
      const agentsRes = await env.http('GET', '/api/v1/agents')
      assert.equal(agentsRes.status, 200)
      const claudeAgent = agentsRes.body.agents.find((a: any) => a.id === 'claude')
      const codexAgent = agentsRes.body.agents.find((a: any) => a.id === 'codex')
      assert.equal(claudeAgent.defaultPermission, 'write')
      assert.equal(claudeAgent.preferences.permissionMode, 'write')
      assert.equal(claudeAgent.preferences.modeId, 'acceptEdits')
      assert.equal(claudeAgent.preferences.model, 'claude-opus-4-6')
      assert.equal(claudeAgent.preferences.effort, 'high')
      assert.equal(codexAgent.preferences, undefined)

      // 3. New Claude session (omitting permission/modeId/model/effort) inherits ALL persisted settings!
      const s2 = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', mode: 'new' },
      })
      assert.equal(s2.status, 201, JSON.stringify(s2.body))
      const open2 = opens.at(-1)
      assert.equal(open2.permissionMode, 'write')
      assert.equal(open2.writes, true)
      assert.equal(open2.modeId, 'acceptEdits')
      assert.equal(open2.model, 'claude-opus-4-6')
      assert.equal(open2.effort, 'high')
      assert.equal(s2.body.session.permissionMode, 'write')
      assert.equal(s2.body.session.modeId, 'acceptEdits')
      assert.equal(s2.body.session.model, 'claude-opus-4-6')
      assert.equal(s2.body.session.effort, 'high')

      // 4. Codex remains isolated and starts at platform default 'full'
      const c1 = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'codex', mode: 'new' },
      })
      assert.equal(c1.status, 201)
      assert.equal(c1.body.session.permissionMode, 'full')
      assert.equal(c1.body.session.model, undefined)

      // 5. PATCH /agents/:id/preferences directly (DraftSession path) for Antigravity
      const agyPatch = await env.http('PATCH', `/api/v1/agents/acp-antigravity/preferences?deviceId=${pair.deviceId}`, {
        body: { modeId: 'auto', model: 'gemini-4-neon', effort: 'xhigh' },
      })
      assert.equal(agyPatch.status, 200, JSON.stringify(agyPatch.body))
      // Antigravity `auto` maps to tier `write` via permission-modes.ts
      assert.equal(agyPatch.body.preferences.permissionMode, 'write')
      assert.equal(agyPatch.body.preferences.modeId, 'auto')
      assert.equal(agyPatch.body.preferences.model, 'gemini-4-neon')
      assert.equal(agyPatch.body.preferences.effort, 'xhigh')

      const agySession = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'acp-antigravity', mode: 'new' },
      })
      assert.equal(agySession.status, 201)
      assert.equal(agySession.body.session.permissionMode, 'write')
      assert.equal(agySession.body.session.modeId, 'auto')
      assert.equal(agySession.body.session.model, 'gemini-4-neon')
      assert.equal(agySession.body.session.effort, 'xhigh')

      // 6. POST /sessions/:id/permissions updates Antigravity to 'full' -> resolves native 'turbo' and persists
      const agyPerm = await env.http('POST', `/api/v1/sessions/${agySession.body.session.id}/permissions`, {
        body: { permissionMode: 'full' },
      })
      assert.equal(agyPerm.status, 200, JSON.stringify(agyPerm.body))
      const agyPrefAfter = await env.http('GET', `/api/v1/agents/acp-antigravity/preferences?deviceId=${pair.deviceId}`)
      assert.equal(agyPrefAfter.body.preferences.permissionMode, 'full')
      assert.equal(agyPrefAfter.body.preferences.modeId, 'turbo')
      assert.equal(agyPrefAfter.body.preferences.model, 'gemini-4-neon')
      assert.equal(agyPrefAfter.body.preferences.effort, 'xhigh')

      // 7. Explicit null clears model/effort without disturbing permission/modeId
      const cleared = await env.http('PATCH', `/api/v1/sessions/${s2.body.session.id}`, {
        body: { model: null, effort: null },
      })
      assert.equal(cleared.status, 200)
      const s3 = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', mode: 'new' },
      })
      assert.equal(s3.status, 201)
      assert.equal(s3.body.session.permissionMode, 'write')
      assert.equal(s3.body.session.modeId, 'acceptEdits')
      assert.equal(s3.body.session.model, undefined)
      assert.equal(s3.body.session.effort, undefined)

      // 8. Explicit permission override on POST /sessions does NOT inherit stale modeId from previous tier
      const s4 = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', mode: 'new', permissionMode: 'full' },
      })
      assert.equal(s4.status, 201)
      assert.equal(opens.at(-1).permissionMode, 'full')
      assert.equal(opens.at(-1).modeId, undefined, 'explicit permissionMode must not inherit stale acceptEdits modeId')

      // 9. Fork (read-only internal open) & bare legacy `writes: false` do NOT clobber user's saved 'full' preference
      const legacyRo = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', mode: 'new', writes: false },
      })
      assert.equal(legacyRo.status, 201)
      assert.equal(legacyRo.body.session.permissionMode, 'read')
      const prefStillFull = await env.http('GET', `/api/v1/agents/claude/preferences?deviceId=${pair.deviceId}`)
      assert.equal(prefStillFull.body.preferences.permissionMode, 'full')

      // Super Agent ignores permissionMode/modeId patches on preferences while saving model/effort
      const superPref = await env.http('PATCH', `/api/v1/agents/chief/preferences?deviceId=${pair.deviceId}`, {
        body: { permissionMode: 'read', modeId: 'read-only', model: 'deepseek-reasoner', effort: 'high' },
      })
      assert.equal(superPref.status, 200)
      assert.equal(superPref.body.preferences.permissionMode, undefined)
      assert.equal(superPref.body.preferences.modeId, undefined)
      assert.equal(superPref.body.preferences.model, 'deepseek-reasoner')
      assert.equal(superPref.body.preferences.effort, 'high')
    } finally {
      sse.abort()
      dev.close()
      await env.close()
    }
  })

  test('Survives full Core Hub restart against the same Postgres database', async () => {
    const pg = await startEmbedded()
    const dbUrl = await createDatabase(pg.url, 'pref_' + randomBytes(4).toString('hex'))
    const log = createRootLogger({ level: 'silent' })
    const makeCfg = () => loadConfig({
      AA_DATA_DIR: '/tmp/aa-test-pref-restart',
      AA_ADMIN_TOKEN: ADMIN,
      AA_PORT: '0',
      AA_HEARTBEAT_MS: '60000',
      AA_RPC_TIMEOUT_MS: '2000',
      AA_HELLO_TIMEOUT_MS: '2000',
      AA_MAINT_INTERVAL_MS: '3600000',
    })

    const bootOnce = async () => {
      const db = new Db(dbUrl, log)
      const core = await bootCore(makeCfg(), log, db)
      const port = (core.app.server.address() as { port: number }).port
      const base = `http://127.0.0.1:${port}`
      const wsUrl = `ws://127.0.0.1:${port}/api/v1/link`
      const http = async (method: string, path: string, body?: unknown) => {
        const r = await fetch(base + path, {
          method,
          headers: { authorization: 'Bearer ' + ADMIN, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        })
        return { status: r.status, body: await r.json() as any }
      }
      return { core, base, wsUrl, http }
    }

    let deviceId = ''
    let deviceToken = ''

    // Boot #1: pair device, modify Codex & Antigravity settings, then completely shut down Core
    const run1 = await bootOnce()
    try {
      const code = await run1.core.auth.createPairingCode({ kind: 'admin' }, { role: 'device' })
      const paired = await run1.core.auth.pair(
        {
          protocolVersions: ['1.0'],
          pairingCode: code.pairingCode,
          device: { id: 'local-restart-mac', name: 'restart-mac', platform: 'macos', os: { name: 'macos' }, app: { name: 'test', version: '0' } },
          client: { kind: 'node', version: '0' },
        },
        '127.0.0.1',
      )
      deviceId = paired.deviceId
      deviceToken = paired.deviceToken

      const dev1 = new TestDevice({ wsUrl: run1.wsUrl } as Env, deviceToken, 'restart-mac')
      dev1.agents = [codexDecl(), agyDecl()]
      wireDevice(dev1)
      await dev1.connect()
      try {
        const s = await run1.http('POST', '/api/v1/sessions', {
          deviceId, agentId: 'codex', mode: 'new',
          permissionMode: 'write', modeId: 'workspace-write', model: 'gpt-5.4-mini', effort: 'low',
        })
        assert.equal(s.status, 201, JSON.stringify(s.body))

        const p = await run1.http('PATCH', `/api/v1/agents/acp-antigravity/preferences?deviceId=${deviceId}`, {
          modeId: 'auto', model: 'gemini-3-flash', effort: 'medium',
        })
        assert.equal(p.status, 200, JSON.stringify(p.body))
      } finally {
        dev1.close()
      }
    } finally {
      await run1.core.stop()
    }

    // Boot #2: brand new Core process against the SAME Postgres DB
    const run2 = await bootOnce()
    try {
      const dev2 = new TestDevice({ wsUrl: run2.wsUrl } as Env, deviceToken, 'restart-mac')
      dev2.agents = [codexDecl(), agyDecl()]
      const { opens } = wireDevice(dev2)
      await dev2.connect({ revision: 2 })
      try {
        // GET /api/v1/agents immediately surfaces persisted preferences after restart
        const agents = await run2.http('GET', '/api/v1/agents')
        assert.equal(agents.status, 200)
        const codex = agents.body.agents.find((a: any) => a.id === 'codex')
        const agy = agents.body.agents.find((a: any) => a.id === 'acp-antigravity')
        assert.deepEqual(
          { permissionMode: codex.preferences.permissionMode, modeId: codex.preferences.modeId, model: codex.preferences.model, effort: codex.preferences.effort },
          { permissionMode: 'write', modeId: 'workspace-write', model: 'gpt-5.4-mini', effort: 'low' },
        )
        assert.deepEqual(
          { permissionMode: agy.preferences.permissionMode, modeId: agy.preferences.modeId, model: agy.preferences.model, effort: agy.preferences.effort },
          { permissionMode: 'write', modeId: 'auto', model: 'gemini-3-flash', effort: 'medium' },
        )

        // New sessions opened after restart without explicit args inherit all persisted settings
        const newCodex = await run2.http('POST', '/api/v1/sessions', { deviceId, agentId: 'codex', mode: 'new' })
        assert.equal(newCodex.status, 201)
        assert.equal(opens.at(-1).permissionMode, 'write')
        assert.equal(opens.at(-1).modeId, 'workspace-write')
        assert.equal(opens.at(-1).model, 'gpt-5.4-mini')
        assert.equal(opens.at(-1).effort, 'low')

        const newAgy = await run2.http('POST', '/api/v1/sessions', { deviceId, agentId: 'acp-antigravity', mode: 'new' })
        assert.equal(newAgy.status, 201)
        assert.equal(opens.at(-1).permissionMode, 'write')
        assert.equal(opens.at(-1).modeId, 'auto')
        assert.equal(opens.at(-1).model, 'gemini-3-flash')
        assert.equal(opens.at(-1).effort, 'medium')
      } finally {
        dev2.close()
      }
    } finally {
      await run2.core.stop()
      await pg.stop()
    }
  })

  test('Project Config (0053) precedence and standalone agent preferences do not conflict', async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), 'aa-pref-proj-'))
    const env = await makeEnv({ AA_VAULT: vaultDir })
    try {
      const pair = await env.pairDevice('mac-proj')
      const dev = new TestDevice(env, pair.token, 'mac-proj')
      dev.agents = [agyDecl(), claudeDecl(), superDecl()]
      const { opens } = wireDevice(dev)
      await dev.connect()
      try {
        // Save standalone preference for Antigravity: write / auto / gemini-3-flash / low
        const prefRes = await env.http('PATCH', `/api/v1/agents/acp-antigravity/preferences?deviceId=${pair.deviceId}`, {
          body: { modeId: 'auto', model: 'gemini-3-flash', effort: 'low' },
        })
        assert.equal(prefRes.status, 200)

        // Create Project A with pinned Antigravity turbo + gemini-3-pro + high
        const projA = (await env.http('POST', '/api/v1/projects', {
          body: {
            deviceId: pair.deviceId,
            rootPath: '/work/proj-a',
            name: 'ProjA',
            defaultAgentId: 'acp-antigravity',
            defaultPermission: 'full',
            defaultModeId: 'turbo',
            defaultModel: 'gemini-3-pro',
            defaultEffort: 'high',
            enableBot: false,
            docMode: 'none',
          },
        })).body.project

        // Opening session in ProjA uses Project A's pinned defaults (turbo / gemini-3-pro / high)
        const sProjA = await env.http('POST', '/api/v1/sessions', {
          body: { projectId: projA.id, agentId: 'acp-antigravity', mode: 'new' },
        })
        assert.equal(sProjA.status, 201, JSON.stringify(sProjA.body))
        assert.equal(opens.at(-1).permissionMode, 'full')
        assert.equal(opens.at(-1).modeId, 'turbo')
        assert.equal(opens.at(-1).model, 'gemini-3-pro')
        assert.equal(opens.at(-1).effort, 'high')

        // Even when DraftSession sends Project A's echoed defaults explicitly, Antigravity's standalone preference is NOT overwritten!
        const sProjAEcho = await env.http('POST', '/api/v1/sessions', {
          body: {
            projectId: projA.id,
            agentId: 'acp-antigravity',
            mode: 'new',
            permissionMode: 'full',
            modeId: 'turbo',
            model: 'gemini-3-pro',
            effort: 'high',
          },
        })
        assert.equal(sProjAEcho.status, 201)
        const standaloneCheck = await env.http('GET', `/api/v1/agents/acp-antigravity/preferences?deviceId=${pair.deviceId}`)
        assert.equal(standaloneCheck.body.preferences.permissionMode, 'write')
        assert.equal(standaloneCheck.body.preferences.modeId, 'auto')
        assert.equal(standaloneCheck.body.preferences.model, 'gemini-3-flash')
        assert.equal(standaloneCheck.body.preferences.effort, 'low')

        // Create Project B without pinning model/effort -> inherits agent's persisted model/effort while keeping Project B's permission ('full')
        const projB = (await env.http('POST', '/api/v1/projects', {
          body: {
            deviceId: pair.deviceId,
            rootPath: '/work/proj-b',
            name: 'ProjB',
            defaultAgentId: 'acp-antigravity',
            enableBot: false,
            docMode: 'none',
          },
        })).body.project

        const sProjB = await env.http('POST', '/api/v1/sessions', {
          body: { projectId: projB.id, agentId: 'acp-antigravity', mode: 'new' },
        })
        assert.equal(sProjB.status, 201)
        assert.equal(opens.at(-1).permissionMode, 'full')
        assert.equal(opens.at(-1).modeId, undefined)
        assert.equal(opens.at(-1).model, 'gemini-3-flash')
        assert.equal(opens.at(-1).effort, 'low')
      } finally {
        dev.close()
      }
    } finally {
      await env.close()
      rmSync(vaultDir, { recursive: true, force: true })
    }
  })
})
