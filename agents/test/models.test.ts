import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error production runtime is plain ESM
import { discoverProviderModels, mapProviderModel, modelListCandidates, fallbackCatalogue, __clearProviderModelCache } from '../runtime/models.mjs'
// @ts-expect-error production runtime is plain ESM
import { providerConfig } from '../runtime/provider.mjs'

const ENV = { AA_MODEL_PROVIDER: 'user-configured', AA_MODEL_PROTOCOL: 'anthropic-messages', AA_MODEL_BASE_URL: 'https://api.deepseek.com/anthropic', AA_MODEL_ID: 'deepseek-flash', AA_MODEL_KEY_ENV: 'AA_MODEL_API_KEY', AA_MODEL_API_KEY: 'k' }

test('the provider model list comes from the real API: ids, display names, limits and effort levels', async () => {
  __clearProviderModelCache()
  const seen: string[] = []
  const fetchImpl = async (url: string) => {
    seen.push(url)
    if (!url.endsWith('/models') || url.includes('/anthropic')) return { ok: false, status: 404, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => ({ object: 'list', data: [
      { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', context_window: 1048576, max_output_tokens: 393216, input_modalities: ['text', 'image'], effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' } },
      { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', effort: { supported_levels: ['low', 'high'], default_level: 'low' } },
    ] }) }
  }
  const r = await discoverProviderModels(ENV, fetchImpl as never)
  assert.equal(r.source, 'runtime')
  assert.equal(r.model, 'deepseek-flash', 'the configured model is kept when the provider serves it')
  assert.deepEqual(r.models.map((m: { id: string }) => m.id), ['deepseek-flash', 'deepseek-v4-pro'])
  assert.deepEqual(r.models[0].efforts.map((e: { id: string }) => e.id), ['low', 'high', 'max'])
  assert.equal(r.models[0].defaultEffort, 'high')
  assert.equal(r.models[0].contextWindow, 1048576)
  assert.deepEqual(r.models[0].input, ['text', 'image'])
  assert.ok(seen.includes('https://api.deepseek.com/models'), 'the /anthropic base must fall back to the OpenAI-style list: ' + JSON.stringify(seen))
})

test('an unreachable provider degrades to the configured single model (never an invented list)', async () => {
  __clearProviderModelCache()
  const r = await discoverProviderModels({ ...ENV, AA_MODEL_BASE_URL: 'https://127.0.0.1:1/api' }, (async () => { throw new Error('offline') }) as never)
  assert.equal(r.source, 'static')
  assert.deepEqual(r.models, [{ id: 'deepseek-flash', name: 'deepseek-flash' }])
})

test('the plugin config can serve every advertised model and carries the effort metadata', async () => {
  const gatewayEnv = { ...ENV, AA_MODEL_BASE_URL: 'https://gateway.example.invalid/anthropic' }
  const models = [
    { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', contextWindow: 1000, maxTokens: 100, input: ['text'], efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' },
    { id: 'deepseek-v4-pro', name: 'Pro' },
  ]
  const cfg = providerConfig(gatewayEnv, models)
  assert.equal(cfg.model, 'deepseek-flash')
  const list = cfg.plugin.config.providers['anywhere-user'].models
  assert.deepEqual(list.map((m: { id: string }) => m.id), ['deepseek-flash', 'deepseek-v4-pro'])
  // pi-ai declares the wire value per DSH thinking level; the route-level default comes from the provider's default_level.
  assert.deepEqual(list[0].reasoningEfforts, { low: 'low', high: 'high' })
  assert.equal(cfg.plugin.config.providers['anywhere-user'].reasoning, 'high')
  assert.equal(list[0].contextWindow, 1000)
  assert.equal(list[0].maxTokens, 100)
  // No catalogue => the configured model only, with no invented effort levels.
  const bare = providerConfig(gatewayEnv).plugin.config.providers['anywhere-user'].models
  assert.deepEqual(bare.map((m: { id: string }) => m.id), ['deepseek-flash'])
  assert.equal(bare[0].reasoningEfforts, undefined)
})

test('model list candidates strip known protocol sub-paths and are de-duplicated', () => {
  assert.deepEqual(modelListCandidates('https://api.deepseek.com/anthropic').slice(0, 2), ['https://api.deepseek.com/anthropic/models', 'https://api.deepseek.com/models'])
  assert.ok(modelListCandidates('http://127.0.0.1:8898/v1').includes('http://127.0.0.1:8898/v1/models'))
  assert.equal(mapProviderModel({ id: 'x' }).id, 'x')
  assert.equal(mapProviderModel(null), undefined)
  assert.deepEqual(fallbackCatalogue({ AA_CHIEF_MODEL: 'deepseek-flash' }).models.map((m: { id: string }) => m.id), ['deepseek-flash'])
})

test('operator-declared effort levels fill in only for the configured model when the provider advertises none', async () => {
  __clearProviderModelCache()
  const env = { ...ENV, AA_MODEL_BASE_URL: 'https://api.example.invalid/v1', AA_MODEL_ID: 'gpt-x', AA_MODEL_EFFORTS: 'low,medium,high', AA_MODEL_EFFORT: 'medium' }
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'gpt-x' }, { id: 'other' }, { id: 'adv', effort: { supported_levels: ['high'], default_level: 'high' } }] }) })
  const found = await discoverProviderModels(env, fetchImpl)
  const byId = Object.fromEntries(found.models.map((m: { id: string }) => [m.id, m]))
  assert.deepEqual(byId['gpt-x'].efforts.map((e: { id: string }) => e.id), ['low', 'medium', 'high'])
  assert.equal(byId['gpt-x'].defaultEffort, 'medium')
  assert.equal(byId.other.efforts, undefined)
  const cfg = providerConfig(env, found.models).plugin.config.providers['anywhere-user']
  assert.equal(cfg.reasoning, 'medium')
  assert.deepEqual(Object.keys(cfg.models.find((m: { id: string }) => m.id === 'gpt-x').reasoningEfforts), ['low', 'medium', 'high'])
  // A provider's own levels are never overridden.
  assert.equal(byId.adv.defaultEffort, 'high')
  // Unknown default falls back to the first declared level; nothing declared means nothing invented.
  assert.equal(fallbackCatalogue({ AA_MODEL_ID: 'm', AA_MODEL_EFFORTS: 'low,high', AA_MODEL_EFFORT: 'max' }).models[0].defaultEffort, 'low')
  assert.equal(fallbackCatalogue({ AA_MODEL_ID: 'm' }).models[0].efforts, undefined)
})

test('custom DeepSeek gateway maps inputModalities for dsh-llm-deepseek and preserves pi-ai input modalities', () => {
  assert.deepEqual(mapProviderModel({ id: 'm1', inputModalities: ['text', 'image'] }).input, ['text', 'image'])
  assert.deepEqual(mapProviderModel({ id: 'm2', architecture: { input_modalities: ['text', 'image', 'audio'] } }).input, ['text', 'image'])
  assert.deepEqual(mapProviderModel({ id: 'm3', capabilities: { vision: true } }).input, ['text', 'image'])

  const deepseekCustom = providerConfig(
    { AA_MODEL_PROVIDER: 'deepseek', AA_MODEL_BASE_URL: 'https://proxy.example.invalid/v1', AA_MODEL_ID: 'deepseek-flash' },
    [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', input: ['text', 'image'] }],
  )
  assert.equal(deepseekCustom.plugin.id, 'llm-deepseek')
  assert.deepEqual(deepseekCustom.plugin.config.models[0].inputModalities, ['text', 'image'])
  assert.equal(deepseekCustom.plugin.config.models[0].input, undefined)

  const piAiCustom = providerConfig(
    { AA_MODEL_PROVIDER: 'openai-compat', AA_MODEL_PROTOCOL: 'openai-completions', AA_MODEL_BASE_URL: 'https://proxy.example.invalid/v1', AA_MODEL_ID: 'deepseek-flash' },
    [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', input: ['text', 'image'] }],
  )
  assert.equal(piAiCustom.plugin.id, 'llm-pi-ai')
  assert.deepEqual(piAiCustom.plugin.config.providers['anywhere-user'].models[0].input, ['text', 'image'])

  const fallbackWithEnvModalities = fallbackCatalogue({ AA_MODEL_ID: 'deepseek-flash', AA_MODEL_INPUT_MODALITIES: 'text,image' })
  assert.deepEqual(fallbackWithEnvModalities.models[0].input, ['text', 'image'])
})

test('discoverProviderModels supports official Anthropic (x-api-key + pagination + display_name), Bearer fallback, and bounds huge catalogs to 64', async () => {
  __clearProviderModelCache()
  // 1. Official Anthropic with x-api-key + cursor pagination
  const anthEnv = {
    AA_MODEL_PROVIDER: 'user-configured',
    AA_MODEL_PROTOCOL: 'anthropic-messages',
    AA_MODEL_BASE_URL: 'https://api.anthropic.com',
    AA_MODEL_ID: 'claude-sonnet-4-5',
    AA_MODEL_KEY_ENV: 'AA_MODEL_API_KEY',
    AA_MODEL_API_KEY: 'sk-ant-key',
  }
  const anthFound = await discoverProviderModels(anthEnv, (async (url: string, opts: { headers: Record<string, string> }) => {
    assert.equal(opts.headers['x-api-key'], 'sk-ant-key')
    assert.equal(opts.headers['anthropic-version'], '2023-06-01')
    assert.equal(opts.headers.authorization, undefined)
    if (!url.includes('after_id=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }],
          has_more: true,
          last_id: 'claude-sonnet-4-5',
        }),
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [{ id: 'claude-opus-4-5', display_name: 'Claude Opus 4.5' }],
        has_more: false,
      }),
    }
  }) as never)
  assert.equal(anthFound.source, 'runtime')
  assert.deepEqual(anthFound.models.map((m: { id: string; name: string }) => [m.id, m.name]), [
    ['claude-sonnet-4-5', 'Claude Sonnet 4.5'],
    ['claude-opus-4-5', 'Claude Opus 4.5'],
  ])

  // 2. Bearer-only Anthropic proxy falls back to Authorization: Bearer on 401
  __clearProviderModelCache()
  const proxyFound = await discoverProviderModels({
    ...anthEnv,
    AA_MODEL_BASE_URL: 'https://proxy.example.invalid/anthropic/v1',
  }, (async (url: string, opts: { headers: Record<string, string> }) => {
    if (url.includes('/anthropic')) return { ok: false, status: 404, json: async () => ({}) }
    if (!opts.headers.authorization) return { ok: false, status: 401, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => ({ data: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-haiku-4-5' }] }) }
  }) as never)
  assert.deepEqual(proxyFound.models.map((m: { id: string }) => m.id), ['claude-sonnet-4-5', 'claude-haiku-4-5'])

  // 3. Large OpenRouter catalog (> 64 models) is bounded to 64 with configured model kept first, and context_length is mapped
  __clearProviderModelCache()
  const many = Array.from({ length: 90 }, (_, i) => ({ id: `provider/m-${i}`, name: `M ${i}`, context_length: 128000 }))
  many.push({ id: 'provider/configured-model', name: 'Configured', context_length: 200000 })
  const bounded = await discoverProviderModels({
    AA_MODEL_PROVIDER: 'user-configured',
    AA_MODEL_PROTOCOL: 'openai-completions',
    AA_MODEL_BASE_URL: 'https://openrouter.ai/api/v1',
    AA_MODEL_ID: 'provider/configured-model',
    AA_MODEL_KEY_ENV: 'AA_MODEL_API_KEY',
    AA_MODEL_API_KEY: 'sk-or-key',
  }, (async () => ({ ok: true, status: 200, json: async () => ({ data: many }) })) as never)
  assert.equal(bounded.models.length, 64)
  assert.equal(bounded.models[0].id, 'provider/configured-model')
  assert.equal(bounded.models[0].contextWindow, 200000)
})
