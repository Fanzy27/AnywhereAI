import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
// @ts-expect-error production runtime is plain ESM
import { isOfficialDeepSeekUrl, providerConfig, webSearchPatchEntries } from '../runtime/provider.mjs'

test('provider: no hard-coded thinking:disabled; the configured model is the catalogue the adapter reports', () => {
  const official = providerConfig({ DEEPSEEK_API_KEY: 'test-key', AA_MODEL_ID: 'deepseek-flash' })
  assert.equal(official.provider, 'deepseek-official')
  assert.equal(official.model, 'deepseek-flash')
  assert.equal('thinking' in official.plugin.config, false, 'thinking must not be forced off (the user chooses effort)')
  // The official endpoint follows its own /models listing and carries effort metadata: an explicit list would disable both.
  assert.equal(official.plugin.config.models, undefined)
  const custom = providerConfig({ AA_MODEL_PROVIDER: 'gateway', AA_MODEL_PROTOCOL: 'openai-completions', AA_MODEL_BASE_URL: 'https://example.com/v1', AA_MODEL_ID: 'gw-model', AA_MODEL_KEY_ENV: 'GW_KEY' })
  assert.equal(custom.model, 'gw-model')
  assert.equal(custom.plugin.config.providers['anywhere-user'].models[0].id, 'gw-model')
  assert.throws(() => providerConfig({ AA_MODEL_PROVIDER: 'gateway', AA_MODEL_PROTOCOL: 'nope', AA_MODEL_BASE_URL: 'https://example.com/v1' }), /E_DSH_PROVIDER_PROTOCOL/)
})

test('provider: official api.deepseek.com endpoints route through dsh-llm-deepseek-api-key even when AA_MODEL_PROVIDER is user-configured', () => {
  assert.equal(isOfficialDeepSeekUrl('https://api.deepseek.com'), true)
  assert.equal(isOfficialDeepSeekUrl('https://api.deepseek.com/v1'), true)
  assert.equal(isOfficialDeepSeekUrl('https://api.deepseek.com/anthropic'), true)
  assert.equal(isOfficialDeepSeekUrl('https://api.deepseek.com/anthropic/v1/'), true)
  assert.equal(isOfficialDeepSeekUrl('http://api.deepseek.com/v1'), false)
  assert.equal(isOfficialDeepSeekUrl('https://api.deepseek.com:8443/v1'), false)
  assert.equal(isOfficialDeepSeekUrl('https://api.deepseek.com/beta'), false)
  assert.equal(isOfficialDeepSeekUrl('https://proxy.example.invalid/v1'), false)

  // Previously saved OpenAI-mode official DeepSeek config upgrades cleanly to Anthropic Messages adapter.
  const upgraded = providerConfig(
    {
      AA_MODEL_PROVIDER: 'user-configured',
      AA_MODEL_PROTOCOL: 'openai-completions',
      AA_MODEL_BASE_URL: 'https://api.deepseek.com/v1',
      AA_MODEL_ID: 'deepseek-flash',
      AA_MODEL_KEY_ENV: 'AA_MODEL_API_KEY',
      AA_MODEL_API_KEY: 'sk-ds-secret',
    },
    [
      { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', input: ['text', 'image'], efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }], defaultEffort: 'high' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', input: ['text'] },
    ],
  )
  assert.equal(upgraded.provider, 'deepseek-official')
  assert.equal(upgraded.plugin.id, 'llm-deepseek')
  assert.equal(upgraded.plugin.name, '@deepseek-ai/dsh-llm-deepseek-api-key')
  assert.equal(upgraded.plugin.config.baseURL, 'https://api.deepseek.com/anthropic')
  assert.equal(upgraded.plugin.config.apiKeyEnv, 'AA_MODEL_API_KEY')
  assert.equal(upgraded.plugin.config.models, undefined, 'official DeepSeek models should follow live /models listing')
  assert.equal(upgraded.plugin.config.reasoningEffort, 'high')
  assert.doesNotMatch(JSON.stringify(upgraded), /sk-ds-secret/)

  // Invalid DeepSeek effort levels (e.g. `medium`) are ignored instead of tripping Schemastery validation.
  const mediumFiltered = providerConfig(
    {
      AA_MODEL_PROVIDER: 'user-configured',
      AA_MODEL_PROTOCOL: 'anthropic-messages',
      AA_MODEL_BASE_URL: 'https://api.deepseek.com/anthropic',
      AA_MODEL_ID: 'deepseek-flash',
      AA_MODEL_KEY_ENV: 'AA_MODEL_API_KEY',
    },
    [{ id: 'deepseek-flash', defaultEffort: 'medium' }],
  )
  assert.equal(mediumFiltered.plugin.config.reasoningEffort, undefined)

  // Legacy DeepSeek model IDs (`deepseek-chat` / `deepseek-reasoner`) pass explicit `models` without pi-ai `reasoningEfforts`.
  const legacy = providerConfig(
    {
      AA_MODEL_PROVIDER: 'user-configured',
      AA_MODEL_PROTOCOL: 'openai-completions',
      AA_MODEL_BASE_URL: 'https://api.deepseek.com/v1',
      AA_MODEL_ID: 'deepseek-chat',
      AA_MODEL_KEY_ENV: 'AA_MODEL_API_KEY',
    },
    [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text'], efforts: [{ id: 'high' }] }],
  )
  assert.equal(legacy.provider, 'deepseek-official')
  assert.equal(legacy.plugin.config.baseURL, 'https://api.deepseek.com/anthropic')
  assert.equal(legacy.plugin.config.models.length, 1)
  assert.deepEqual(legacy.plugin.config.models[0].inputModalities, ['text'])
  assert.equal(legacy.plugin.config.models[0].reasoningEfforts, undefined)
})

test('webSearchPatchEntries restores native DeepSeek search for official endpoints and preserves ds-bot auto for other gateways', () => {
  const dsPatches = webSearchPatchEntries({
    AA_MODEL_PROVIDER: 'user-configured',
    AA_MODEL_PROTOCOL: 'openai-completions',
    AA_MODEL_BASE_URL: 'https://api.deepseek.com/v1',
    AA_MODEL_KEY_ENV: 'AA_MODEL_API_KEY',
  })
  assert.deepEqual(dsPatches, [
    { id: 'web', name: '@deepseek-ai/dsh-web', config: { searchProvider: 'deepseek-official', fetchProvider: 'http' } },
    { id: 'web-search-deepseek', name: '@deepseek-ai/dsh-web-search-deepseek', config: { apiKeyEnv: 'AA_MODEL_API_KEY' } },
    { id: 'web-deepseek-api', name: '@deepseek-ai/dsh-web-deepseek-api', config: { apiKeyEnv: 'AA_MODEL_API_KEY' } },
  ])

  const searchApiPatches = webSearchPatchEntries({
    AA_MODEL_PROVIDER: 'user-configured',
    AA_MODEL_BASE_URL: 'https://api.deepseek.com/anthropic',
    AA_MODEL_KEY_ENV: 'AA_MODEL_API_KEY',
    AA_WEB_SEARCH_PROVIDER: 'deepseek-search-api',
  })
  assert.equal(searchApiPatches[0]?.config.searchProvider, 'deepseek-search-api')
  assert.equal(searchApiPatches[0]?.config.fetchProvider, 'deepseek-fetch-api')

  assert.deepEqual(webSearchPatchEntries({
    AA_MODEL_PROVIDER: 'user-configured',
    AA_MODEL_BASE_URL: 'https://api.deepseek.com/anthropic',
    AA_WEB_SEARCH_PROVIDER: 'auto',
  }), [])

  // Default official DeepSeek without custom URL also maps apiKeyEnv.
  const defaultDs = webSearchPatchEntries({ DEEPSEEK_API_KEY: 'k' })
  assert.equal(defaultDs[0]?.config.searchProvider, 'deepseek-official')
  assert.equal(defaultDs[1]?.config.apiKeyEnv, 'DEEPSEEK_API_KEY')

  // Non-DeepSeek gateways & custom proxies stay on ds-bot's `auto` search provider.
  assert.deepEqual(webSearchPatchEntries({ AA_MODEL_PROVIDER: 'user-configured', AA_MODEL_BASE_URL: 'https://api.openai.com/v1' }), [])
  assert.deepEqual(webSearchPatchEntries({ AA_MODEL_PROVIDER: 'user-configured', AA_MODEL_BASE_URL: 'https://api.anthropic.com' }), [])
  assert.deepEqual(webSearchPatchEntries({ AA_MODEL_PROVIDER: 'deepseek', AA_MODEL_BASE_URL: 'https://proxy.example.invalid/v1' }), [])

  // Both Chief host and ordinary host apply `webSearchPatchEntries(process.env)` in their generated patch.
  const hostSrc = readFileSync(new URL('../runtime/host.mjs', import.meta.url), 'utf8')
  const ordinarySrc = readFileSync(new URL('../runtime/ordinary-host.mjs', import.meta.url), 'utf8')
  assert.ok(hostSrc.includes('...webSearchPatchEntries(process.env)'))
  assert.ok(ordinarySrc.includes('...webSearchPatchEntries(process.env)'))
})
