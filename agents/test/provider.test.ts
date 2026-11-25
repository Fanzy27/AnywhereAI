import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error production runtime is plain ESM
import { providerConfig } from '../runtime/provider.mjs'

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
