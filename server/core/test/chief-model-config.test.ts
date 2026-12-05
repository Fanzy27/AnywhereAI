/**
 * Remote Chief (Super Agent) encrypted model config sync tests:
 *  - GET /api/v1/server/chief-model returns public metadata only (never leaks API key).
 *  - PUT /api/v1/server/chief-model encrypts the API key in Postgres, infers wireApi, and syncs digest settings.
 *  - GET /api/v1/chief/runtime-model rejects normal non-agent client tokens and serves decrypted config to agent/admin tokens.
 *  - Subsequent PUT for the same gateway preserves the stored encrypted API key when apiKey is omitted.
 */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, stopShared, ADMIN, TestDevice } from './helpers.ts'

after(async () => { await stopShared() })

describe('chief remote model config sync', () => {
  test('encrypts API key, hides it from public GET, restricts runtime GET to chiefAuth, and preserves key on model-only updates', async () => {
    const env = await makeEnv()
    try {
      // 1. Fresh server reports unconfigured
      const initial = await env.http('GET', '/api/v1/server/chief-model', { token: ADMIN })
      assert.equal(initial.status, 200)
      assert.equal(initial.body.configured, false)
      assert.equal(initial.body.hasApiKey, false)
      assert.equal('apiKey' in initial.body, false)

      // 2. Client pushes model config
      const secretKey = 'sk-deepseek-secret-key-999999'
      const saved = await env.http('PUT', '/api/v1/server/chief-model', {
        token: ADMIN,
        body: {
          protocol: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: secretKey,
          primaryModel: 'deepseek-chat',
          models: ['deepseek-chat', 'deepseek-reasoner'],
        },
      })
      assert.equal(saved.status, 200)
      assert.equal(saved.body.configured, true)
      assert.equal(saved.body.hasApiKey, true)
      assert.equal(saved.body.wireApi, 'openai-completions')
      assert.equal(saved.body.primaryModel, 'deepseek-chat')
      assert.deepEqual(saved.body.models, ['deepseek-chat', 'deepseek-reasoner'])
      assert.ok(!JSON.stringify(saved.body).includes(secretKey), 'Public response must never contain raw API key')

      // 3. Raw DB row stores encrypted ciphertext, not plaintext secret
      const rawRow = (await env.core.db.query<{ api_key_enc: string }>('SELECT api_key_enc FROM chief_model_config WHERE id = 1')).rows[0]
      assert.ok(rawRow?.api_key_enc && !rawRow.api_key_enc.includes(secretKey), 'DB column must be encrypted')

      // 4. Normal non-agent client token is rejected on /api/v1/chief/runtime-model
      const clientPair = await env.http('POST', '/api/v1/pairing', { token: ADMIN, body: { role: 'client', scope: 'full' } })
      const clientPaired = await env.http('POST', '/api/v1/pair', {
        token: null,
        body: {
          protocolVersions: ['1.0'],
          pairingCode: clientPair.body.pairingCode,
          device: { id: 'client-1', name: 'UI', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.1.0' } },
          client: { kind: 'web', version: '0.1.0' },
        },
      })
      const forbidden = await env.http('GET', '/api/v1/chief/runtime-model', { token: clientPaired.body.deviceToken })
      assert.equal(forbidden.status, 403)

      // 5. Agent-scoped Chief token reads decrypted config cleanly
      const agentPair = await env.http('POST', '/api/v1/pairing', { token: ADMIN, body: { role: 'client', scope: 'write', agent: true } })
      const agentPaired = await env.http('POST', '/api/v1/pair', {
        token: null,
        body: {
          protocolVersions: ['1.0'],
          pairingCode: agentPair.body.pairingCode,
          device: { id: 'chief-1', name: 'Chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'AnywhereAI Chief', version: '0.1.0' } },
          client: { kind: 'node', version: '0.1.0' },
        },
      })
      const rt = await env.http('GET', '/api/v1/chief/runtime-model', { token: agentPaired.body.deviceToken })
      assert.equal(rt.status, 200)
      assert.equal(rt.body.configured, true)
      assert.equal(rt.body.apiKey, secretKey)
      assert.equal(rt.body.primaryModel, 'deepseek-chat')
      const stamp1 = rt.body.updatedAt

      // 6. Updating primaryModel for the same URL without re-sending apiKey keeps existing key and bumps updatedAt
      const updated = await env.http('PUT', '/api/v1/server/chief-model', {
        token: clientPaired.body.deviceToken,
        body: {
          protocol: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          primaryModel: 'deepseek-reasoner',
          models: ['deepseek-reasoner', 'deepseek-chat'],
        },
      })
      assert.equal(updated.status, 200)
      assert.equal(updated.body.primaryModel, 'deepseek-reasoner')
      const rt2 = await env.http('GET', '/api/v1/chief/runtime-model', { token: agentPaired.body.deviceToken })
      assert.equal(rt2.body.apiKey, secretKey)
      assert.ok(rt2.body.updatedAt >= stamp1)
    } finally {
      await env.close()
    }
  })

  test('GET and PUT /api/v1/server/chief-model succeed while regular and super devices are online', async () => {
    const env = await makeEnv()
    const laptopPaired = await env.pairDevice('macbook-pro', 'device', 'full')
    const laptop = new TestDevice(env, laptopPaired.token, 'macbook-pro')
    const chiefPaired = await env.pairDevice('server-chief', 'device', 'full')
    const chiefDev = new TestDevice(env, chiefPaired.token, 'server-chief')
    chiefDev.agents = [{
      id: 'chief',
      name: 'Anywhere',
      kind: 'super',
      engine: { runtime: 'dsh' },
      state: 'ready',
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
    }]
    try {
      // Regression: when a regular desktop node is online (the exact real-world flow right after joinRemote/waitOnline),
      // `hub.onlineDevices` is non-empty so `isChiefOnline()` queries `devices WHERE revoked_at IS NULL`.
      await laptop.connect()
      assert.ok(env.hub.onlineDevices.includes(laptopPaired.deviceId))

      const before = await env.http('GET', '/api/v1/server/chief-model', { token: ADMIN })
      assert.equal(before.status, 200)
      assert.equal(before.body.configured, false)
      assert.equal(before.body.chiefOnline, false)

      const synced = await env.http('PUT', '/api/v1/server/chief-model', {
        token: ADMIN,
        body: {
          protocol: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'sk-online-device-sync-key-123456',
          primaryModel: 'deepseek-chat',
          models: ['deepseek-chat'],
        },
      })
      assert.equal(synced.status, 200)
      assert.equal(synced.body.configured, true)
      assert.equal(synced.body.chiefOnline, false)

      // Once Chief (kind: 'super') connects over WS, chiefOnline flips to true.
      await chiefDev.connect()
      const afterChief = await env.http('GET', '/api/v1/server/chief-model', { token: ADMIN })
      assert.equal(afterChief.status, 200)
      assert.equal(afterChief.body.configured, true)
      assert.equal(afterChief.body.chiefOnline, true)

      // Updating Chief's model list invalidates the Hub's cached node.agent.catalog immediately (no 60s stale single-model list).
      let currentCatalogModels = [{ id: 'deepseek-chat', name: 'deepseek-chat' }]
      chiefDev.handlers.set('node.agent.catalog', () => ({
        agentId: 'chief',
        models: currentCatalogModels,
        model: currentCatalogModels[0]!.id,
        canSwitch: true,
        source: 'runtime',
      }))
      const catBefore = await env.http('GET', `/api/v1/agents/chief/catalog?deviceId=${encodeURIComponent(chiefPaired.deviceId)}`, { token: ADMIN })
      assert.equal(catBefore.status, 200)
      assert.deepEqual(catBefore.body.catalog.models.map((m: { id: string }) => m.id), ['deepseek-chat'])

      currentCatalogModels = [
        { id: 'deepseek-chat', name: 'deepseek-chat' },
        { id: 'deepseek-reasoner', name: 'deepseek-reasoner' },
      ]
      const resynced = await env.http('PUT', '/api/v1/server/chief-model', {
        token: ADMIN,
        body: {
          protocol: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          primaryModel: 'deepseek-chat',
          models: ['deepseek-chat', 'deepseek-reasoner'],
        },
      })
      assert.equal(resynced.status, 200)
      const catAfter = await env.http('GET', `/api/v1/agents/chief/catalog?deviceId=${encodeURIComponent(chiefPaired.deviceId)}`, { token: ADMIN })
      assert.equal(catAfter.status, 200)
      assert.deepEqual(catAfter.body.catalog.models.map((m: { id: string }) => m.id), ['deepseek-chat', 'deepseek-reasoner'])
    } finally {
      laptop.close()
      chiefDev.close()
      await env.close()
    }
  })

  test('standby local Chief (capabilities.awaitingModel = true) is advertised on /api/v1/agents while chiefOnline stays false until activated', async () => {
    const env = await makeEnv()
    const localPaired = await env.pairDevice('local-mac', 'device', 'full')
    const localDev = new TestDevice(env, localPaired.token, 'local-mac')
    localDev.agents = [{
      id: 'dsh',
      name: 'Anywhere',
      kind: 'super',
      engine: { runtime: 'dsh' },
      state: 'ready',
      capabilities: {
        fork: 'none',
        ask: [],
        steer: false,
        queue: { supported: false, durable: false, unifiedWakes: false },
        withdraw: false,
        discover: false,
        resume: true,
        transport: 'rpc',
        awaitingModel: true,
      },
    }]
    try {
      await localDev.connect()

      const agentsRes = await env.http('GET', '/api/v1/agents', { token: ADMIN })
      assert.equal(agentsRes.status, 200)
      const superDecl = agentsRes.body.agents.find((a: { kind?: string }) => a.kind === 'super')
      assert.ok(superDecl, 'standby Chief must appear in /api/v1/agents')
      assert.equal(superDecl.capabilities?.awaitingModel, true)

      const standbyStatus = await env.http('GET', '/api/v1/server/chief-model', { token: ADMIN })
      assert.equal(standbyStatus.status, 200)
      assert.equal(standbyStatus.body.chiefOnline, false, 'standby Chief awaiting model must not report chiefOnline=true')

      // Once Model API is configured and Chief reconnects without awaitingModel, chiefOnline becomes true.
      localDev.agents = [{
        id: 'dsh',
        name: 'Anywhere',
        kind: 'super',
        engine: { runtime: 'dsh', model: 'deepseek-chat' },
        state: 'ready',
        capabilities: {
          fork: 'none',
          ask: ['digest'],
          steer: true,
          queue: { supported: true, durable: true, unifiedWakes: true },
          withdraw: true,
          discover: false,
          resume: true,
          transport: 'rpc',
        },
      }]
      localDev.close()
      await localDev.closed
      await localDev.connect({ revision: 2 })

      const activeStatus = await env.http('GET', '/api/v1/server/chief-model', { token: ADMIN })
      assert.equal(activeStatus.status, 200)
      assert.equal(activeStatus.body.chiefOnline, true)
    } finally {
      localDev.close()
      await env.close()
    }
  })
})
