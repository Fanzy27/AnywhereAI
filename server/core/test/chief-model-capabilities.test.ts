/**
 * Issue #27: Per-model input modality capability declarations (`modelCapabilities`)
 * - Migration 0085 adds `model_capabilities JSONB` defaulting to `{}`.
 * - PUT /api/v1/server/chief-model persists and normalizes per-model `input` modalities.
 * - Both GET /api/v1/server/chief-model and GET /api/v1/chief/runtime-model return `modelCapabilities`.
 * - Backward-compatible PUT omitting `modelCapabilities` preserves existing declarations for retained models on the same gateway.
 * - listHubGatewayModels surfaces optional `input` modality hints when gateways expose them.
 */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, stopShared, ADMIN } from './helpers.ts'
import { listHubGatewayModels } from '../src/chief/model-gateway.ts'

after(async () => { await stopShared() })

describe('chief model capabilities (issue #27)', () => {
  test('stores, normalizes, exposes, preserves on legacy PUT, and clears modelCapabilities via chief-model API', async () => {
    const env = await makeEnv()
    try {
      // 1. Fresh DB defaults to empty modelCapabilities
      const initial = await env.http('GET', '/api/v1/server/chief-model', { token: ADMIN })
      assert.equal(initial.status, 200)
      assert.deepEqual(initial.body.modelCapabilities, {})

      const agentPair = await env.http('POST', '/api/v1/pairing', { token: ADMIN, body: { role: 'client', scope: 'write', agent: true } })
      const agentPaired = await env.http('POST', '/api/v1/pair', {
        token: null,
        body: {
          protocolVersions: ['1.0'],
          pairingCode: agentPair.body.pairingCode,
          device: { id: 'chief-cap-1', name: 'Chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'AnywhereAI Chief', version: '0.1.2' } },
          client: { kind: 'node', version: '0.1.2' },
        },
      })

      // 2. Save custom gateway with explicit per-model image input declarations (`['image']` normalizes to `['text', 'image']`)
      const saved = await env.http('PUT', '/api/v1/server/chief-model', {
        token: ADMIN,
        body: {
          protocol: 'openai',
          baseUrl: 'https://litellm.example.invalid/v1',
          apiKey: 'sk-custom-litellm-key-123456',
          primaryModel: 'qwen-vl-max',
          models: ['qwen-vl-max', 'deepseek-r1', 'gpt-4o-proxy'],
          modelCapabilities: {
            'qwen-vl-max': { input: ['image'] },
            'deepseek-r1': { input: ['text'] },
            'gpt-4o-proxy': { input: ['text', 'image'] },
          },
        },
      })
      assert.equal(saved.status, 200, `PUT failed: ${JSON.stringify(saved.body)}`)
      assert.deepEqual(saved.body.modelCapabilities, {
        'qwen-vl-max': { input: ['text', 'image'] },
        'deepseek-r1': { input: ['text'] },
        'gpt-4o-proxy': { input: ['text', 'image'] },
      })

      // 3. Runtime endpoint returns decrypted key AND normalized modelCapabilities
      const rt1 = await env.http('GET', '/api/v1/chief/runtime-model', { token: agentPaired.body.deviceToken })
      assert.equal(rt1.status, 200)
      assert.deepEqual(rt1.body.modelCapabilities, {
        'qwen-vl-max': { input: ['text', 'image'] },
        'deepseek-r1': { input: ['text'] },
        'gpt-4o-proxy': { input: ['text', 'image'] },
      })

      // 4. Older client PUT omitting `modelCapabilities` on the SAME gateway preserves declarations for retained models
      //    and prunes removed models (`gpt-4o-proxy`).
      const legacyPut = await env.http('PUT', '/api/v1/server/chief-model', {
        token: ADMIN,
        body: {
          protocol: 'openai',
          baseUrl: 'https://litellm.example.invalid/v1',
          primaryModel: 'qwen-vl-max',
          models: ['qwen-vl-max', 'deepseek-r1'],
        },
      })
      assert.equal(legacyPut.status, 200)
      assert.deepEqual(legacyPut.body.modelCapabilities, {
        'qwen-vl-max': { input: ['text', 'image'] },
        'deepseek-r1': { input: ['text'] },
      })

      // 5. Explicit `modelCapabilities: {}` clears declarations cleanly
      const cleared = await env.http('PUT', '/api/v1/server/chief-model', {
        token: ADMIN,
        body: {
          protocol: 'openai',
          baseUrl: 'https://litellm.example.invalid/v1',
          primaryModel: 'qwen-vl-max',
          models: ['qwen-vl-max', 'deepseek-r1'],
          modelCapabilities: {},
        },
      })
      assert.equal(cleared.status, 200)
      assert.deepEqual(cleared.body.modelCapabilities, {})

      // 6. Switching to a DIFFERENT gateway without specifying `modelCapabilities` starts clean (`{}`)
      await env.http('PUT', '/api/v1/server/chief-model', {
        token: ADMIN,
        body: {
          protocol: 'openai',
          baseUrl: 'https://litellm.example.invalid/v1',
          primaryModel: 'qwen-vl-max',
          models: ['qwen-vl-max'],
          modelCapabilities: { 'qwen-vl-max': { input: ['text', 'image'] } },
        },
      })
      const switched = await env.http('PUT', '/api/v1/server/chief-model', {
        token: ADMIN,
        body: {
          protocol: 'openai',
          baseUrl: 'https://other-gateway.example.invalid/v1',
          apiKey: 'sk-other-gateway-key-987654',
          primaryModel: 'qwen-vl-max',
          models: ['qwen-vl-max'],
        },
      })
      assert.equal(switched.status, 200)
      assert.deepEqual(switched.body.modelCapabilities, {})

      // 7. Validation rejects unknown modalities and > 64 entries
      const badModality = await env.http('PUT', '/api/v1/server/chief-model', {
        token: ADMIN,
        body: {
          protocol: 'openai',
          baseUrl: 'https://other-gateway.example.invalid/v1',
          primaryModel: 'qwen-vl-max',
          modelCapabilities: { 'qwen-vl-max': { input: ['text', 'audio'] } },
        },
      })
      assert.equal(badModality.status, 400)

      const tooMany: Record<string, { input: ['text', 'image'] }> = {}
      for (let i = 0; i < 65; i++) tooMany[`m-${i}`] = { input: ['text', 'image'] }
      const overflow = await env.http('PUT', '/api/v1/server/chief-model', {
        token: ADMIN,
        body: {
          protocol: 'openai',
          baseUrl: 'https://other-gateway.example.invalid/v1',
          primaryModel: 'qwen-vl-max',
          modelCapabilities: tooMany,
        },
      })
      assert.equal(overflow.status, 400)
    } finally {
      await env.close()
    }
  })

  test('listHubGatewayModels extracts optional input modality hints across common gateway formats', async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({
      data: [
        { id: 'bare-custom-model', object: 'model', owned_by: 'one-api' },
        { id: 'openrouter-vl', architecture: { modality: 'text+image->text' } },
        { id: 'litellm-vl', model_info: { supports_vision: true } },
        { id: 'cap-image-vl', capabilities: { image: true } },
        { id: 'flag-vision-vl', supports_image_input: true },
        { id: 'explicit-text', input_modalities: ['text'] },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch

    const res = await listHubGatewayModels({
      protocol: 'openai',
      baseUrl: 'https://gateway.example.invalid/v1',
      apiKey: 'sk-test-12345678',
      fetchFn: fakeFetch,
    })

    const byId = Object.fromEntries(res.models.map((m) => [m.id, m]))
    assert.equal(byId['bare-custom-model']?.input, undefined)
    assert.deepEqual(byId['openrouter-vl']?.input, ['text', 'image'])
    assert.deepEqual(byId['litellm-vl']?.input, ['text', 'image'])
    assert.deepEqual(byId['cap-image-vl']?.input, ['text', 'image'])
    assert.deepEqual(byId['flag-vision-vl']?.input, ['text', 'image'])
    assert.deepEqual(byId['explicit-text']?.input, ['text'])
  })
})
