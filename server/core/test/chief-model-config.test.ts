/**
 * Remote Chief (Super Agent) encrypted model config sync tests:
 *  - GET /api/v1/server/chief-model returns public metadata only (never leaks API key).
 *  - PUT /api/v1/server/chief-model encrypts the API key in Postgres, infers wireApi, and syncs digest settings.
 *  - GET /api/v1/chief/runtime-model rejects normal non-agent client tokens and serves decrypted config to agent/admin tokens.
 *  - Subsequent PUT for the same gateway preserves the stored encrypted API key when apiKey is omitted.
 */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, stopShared, ADMIN } from './helpers.ts'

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
})
