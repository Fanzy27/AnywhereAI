import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
// @ts-expect-error production runtime is plain ESM
import { __clearProviderModelCache, applyConfiguredModelCapabilities, configuredModelCapabilities, discoverProviderModels, extractInputModalities, fallbackCatalogue, mapProviderModel } from '../runtime/models.mjs'
// @ts-expect-error production runtime is plain ESM
import { appendImageInputCapabilityHint, enrichImageInputCapabilityError, enrichImageInputToolResult, extractManualPatchInputModalities, mergePreservedPatchModalities, providerConfig, serializeManagedPatchYaml } from '../runtime/provider.mjs'

const GATEWAY_ENV = {
  AA_MODEL_PROVIDER: 'user-configured',
  AA_MODEL_PROTOCOL: 'openai-completions',
  AA_MODEL_BASE_URL: 'https://custom-gateway.example.invalid/v1',
  AA_MODEL_ID: 'my-vl-primary',
  AA_MODEL_KEY_ENV: 'AA_MODEL_API_KEY',
  AA_MODEL_API_KEY: 'sk-custom-key-123456',
}

test('extractInputModalities recognizes extended vision/multimodal metadata variants and normalizes image-only lists', () => {
  assert.deepEqual(extractInputModalities({ id: 'm1', supports_vision: true }), ['text', 'image'])
  assert.deepEqual(extractInputModalities({ id: 'm2', supportsVision: true }), ['text', 'image'])
  assert.deepEqual(extractInputModalities({ id: 'm3', supports_image_input: true }), ['text', 'image'])
  assert.deepEqual(extractInputModalities({ id: 'm4', supportsImageInput: true }), ['text', 'image'])
  assert.deepEqual(extractInputModalities({ id: 'm5', capabilities: { image: true } }), ['text', 'image'])
  assert.deepEqual(extractInputModalities({ id: 'm6', capabilities: { images: true } }), ['text', 'image'])
  assert.deepEqual(extractInputModalities({ id: 'm7', capabilities: { image_input: true } }), ['text', 'image'])
  assert.deepEqual(extractInputModalities({ id: 'm8', multimodal: true }), ['text', 'image'])
  assert.deepEqual(extractInputModalities({ id: 'm9', model_info: { supports_vision: true } }), ['text', 'image'])
  assert.deepEqual(extractInputModalities({ id: 'm10', architecture: { modality: 'text+image->text' } }), ['text', 'image'])
  assert.deepEqual(extractInputModalities({ id: 'm11', input_modalities: ['image'] }), ['text', 'image'])
  assert.deepEqual(extractInputModalities({ id: 'm12', input_modalities: ['text'] }), ['text'])
  assert.equal(extractInputModalities({ id: 'm13', object: 'model', owned_by: 'litellm' }), undefined)
  assert.deepEqual(mapProviderModel({ id: 'm14', supports_image_input: true }).input, ['text', 'image'])
})

test('configuredModelCapabilities parses JSON safely and ignores malformed or dangerous keys', () => {
  assert.equal(configuredModelCapabilities({}), undefined)
  assert.equal(configuredModelCapabilities({ AA_MODEL_CAPABILITIES: '{bad json' }), undefined)
  assert.deepEqual(
    configuredModelCapabilities({
      AA_MODEL_CAPABILITIES: JSON.stringify({
        'my-vl': { input: ['text', 'image'] },
        'my-vl-shorthand': ['image'],
        'my-ds': { inputModalities: ['text'] },
        '__proto__': { input: ['text', 'image'] },
        'constructor': { input: ['text', 'image'] },
        '': { input: ['text', 'image'] },
      }),
    }),
    {
      'my-vl': { input: ['text', 'image'] },
      'my-vl-shorthand': { input: ['text', 'image'] },
      'my-ds': { input: ['text'] },
    },
  )
})

test('explicit AA_MODEL_CAPABILITIES and AA_MODEL_INPUT_MODALITIES take precedence over gateway metadata across all models', async () => {
  __clearProviderModelCache()
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: [
        // Self-hosted gateway omits metadata on primary and secondary VL models
        { id: 'my-vl-primary', object: 'model', owned_by: 'proxy' },
        { id: 'my-vl-secondary', object: 'model', owned_by: 'proxy' },
        // Gateway erroneously claims text-only on a vision model, and claims vision on a text model
        { id: 'gateway-misreported-text', input_modalities: ['text'] },
        { id: 'gateway-misreported-vision', input_modalities: ['text', 'image'] },
        // Untouched model keeps gateway metadata
        { id: 'gateway-native-vision', supports_vision: true },
      ],
    }),
  })

  const env = {
    ...GATEWAY_ENV,
    AA_MODEL_LIST: 'my-vl-primary,my-vl-secondary,gateway-misreported-text,gateway-misreported-vision,gateway-native-vision',
    AA_MODEL_CAPABILITIES: JSON.stringify({
      'my-vl-primary': { input: ['text', 'image'] },
      'my-vl-secondary': { input: ['text', 'image'] },
      'gateway-misreported-text': { input: ['text', 'image'] },
      'gateway-misreported-vision': { input: ['text'] },
    }),
  }

  const found = await discoverProviderModels(env, fetchImpl as never)
  const byId = Object.fromEntries(found.models.map((m: { id: string; input?: string[] }) => [m.id, m]))
  assert.deepEqual(byId['my-vl-primary'].input, ['text', 'image'])
  assert.deepEqual(byId['my-vl-secondary'].input, ['text', 'image'])
  assert.deepEqual(byId['gateway-misreported-text'].input, ['text', 'image'])
  assert.deepEqual(byId['gateway-misreported-vision'].input, ['text'])
  assert.deepEqual(byId['gateway-native-vision'].input, ['text', 'image'])

  // Changing AA_MODEL_CAPABILITIES must not hit a stale discovery cache entry
  const envUpdated = {
    ...env,
    AA_MODEL_CAPABILITIES: JSON.stringify({ 'my-vl-secondary': { input: ['text', 'image'] } }),
  }
  const found2 = await discoverProviderModels(envUpdated, fetchImpl as never)
  const byId2 = Object.fromEntries(found2.models.map((m: { id: string; input?: string[] }) => [m.id, m]))
  assert.equal(byId2['my-vl-primary'].input, undefined)
  assert.deepEqual(byId2['my-vl-secondary'].input, ['text', 'image'])

  // AA_MODEL_INPUT_MODALITIES overrides gateway metadata for primary model, while AA_MODEL_CAPABILITIES wins over both
  const primaryOnlyEnv = {
    ...GATEWAY_ENV,
    AA_MODEL_ID: 'gateway-misreported-text',
    AA_MODEL_INPUT_MODALITIES: 'text,image',
  }
  const applied = applyConfiguredModelCapabilities(
    [
      { id: 'gateway-misreported-text', input: ['text'] },
      { id: 'other', input: ['text'] },
    ],
    primaryOnlyEnv,
  )
  assert.deepEqual(applied[0].input, ['text', 'image'])
  assert.deepEqual(applied[1].input, ['text'])

  // Fallback catalogue (offline gateway) also applies per-model capabilities across ALL selected models
  const fb = fallbackCatalogue({
    AA_MODEL_ID: 'm-primary',
    AA_MODEL_LIST: 'm-primary,m-vision,m-text',
    AA_MODEL_CAPABILITIES: JSON.stringify({
      'm-vision': { input: ['text', 'image'] },
      'm-text': { input: ['text'] },
    }),
  })
  const fbById = Object.fromEntries(fb.models.map((m: { id: string; input?: string[] }) => [m.id, m]))
  assert.equal(fbById['m-primary'].input, undefined)
  assert.deepEqual(fbById['m-vision'].input, ['text', 'image'])
  assert.deepEqual(fbById['m-text'].input, ['text'])

  // providerConfig forwards per-model capabilities to both pi-ai (`input`) and custom DeepSeek (`inputModalities`)
  const piCfg = providerConfig(env, found.models)
  const piModels = Object.fromEntries(
    piCfg.plugin.config.providers['anywhere-user'].models.map((m: { id: string; input?: string[] }) => [m.id, m]),
  )
  assert.deepEqual(piModels['my-vl-primary'].input, ['text', 'image'])
  assert.deepEqual(piModels['my-vl-secondary'].input, ['text', 'image'])
  assert.deepEqual(piModels['gateway-misreported-vision'].input, ['text'])

  const dsCfg = providerConfig(
    {
      AA_MODEL_PROVIDER: 'deepseek',
      AA_MODEL_BASE_URL: 'https://custom-ds.example.invalid/v1',
      AA_MODEL_ID: 'ds-main',
      AA_MODEL_CAPABILITIES: JSON.stringify({ 'ds-vl': { input: ['text', 'image'] } }),
    },
    [{ id: 'ds-main', name: 'DS Main' }, { id: 'ds-vl', name: 'DS VL' }],
  )
  assert.equal(dsCfg.plugin.id, 'llm-deepseek')
  assert.equal(dsCfg.plugin.config.models[0].inputModalities, undefined)
  assert.deepEqual(dsCfg.plugin.config.models[1].inputModalities, ['text', 'image'])
})

test('anywhere-chief.patch.yml preserves manual modality edits across restarts while honoring managed overrides and unchecking', () => {
  const baseEnv = {
    ...GATEWAY_ENV,
    AA_MODEL_LIST: 'my-vl-primary,my-vl-secondary',
  }
  const baseModels = [
    { id: 'my-vl-primary', name: 'my-vl-primary' },
    { id: 'my-vl-secondary', name: 'my-vl-secondary' },
  ]
  const baseProvider = providerConfig(baseEnv, baseModels).plugin

  // 1. Pre-upgrade unheadered file where a user manually edited `input: [text, image]`
  const legacyHandEdited = stringifyYaml([
    { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model', config: { provider: 'anywhere-user', model: 'my-vl-primary' } },
    {
      ...structuredClone(baseProvider),
      config: {
        providers: {
          'anywhere-user': {
            ...baseProvider.config.providers['anywhere-user'],
            models: [
              { id: 'my-vl-primary', name: 'my-vl-primary', input: ['text', 'image'] },
              { id: 'my-vl-secondary', name: 'my-vl-secondary' },
            ],
          },
        },
      },
    },
  ])

  const boot1 = mergePreservedPatchModalities(baseProvider, legacyHandEdited, baseEnv)
  assert.deepEqual(boot1.preservedModels, ['my-vl-primary'])
  assert.deepEqual(boot1.plugin.config.providers['anywhere-user'].models[0].input, ['text', 'image'])
  assert.equal(boot1.plugin.config.providers['anywhere-user'].models[1].input, undefined)

  // Serialize with managed header and verify valid YAML
  const boot1Yaml = serializeManagedPatchYaml([boot1.plugin], boot1.manualState)
  const parsedBoot1 = parseYaml(boot1Yaml)
  assert.ok(Array.isArray(parsedBoot1))

  // 2. Subsequent restart without edits still preserves the manual modality override
  const boot2 = mergePreservedPatchModalities(baseProvider, boot1Yaml, baseEnv)
  assert.deepEqual(boot2.preservedModels, ['my-vl-primary'])
  assert.deepEqual(boot2.plugin.config.providers['anywhere-user'].models[0].input, ['text', 'image'])

  // 3. Explicit managed AA_MODEL_CAPABILITIES overrides and supersedes the manual patch edit
  const managedDisableEnv = {
    ...baseEnv,
    AA_MODEL_CAPABILITIES: JSON.stringify({ 'my-vl-primary': { input: ['text'] } }),
  }
  const managedProvider = providerConfig(managedDisableEnv, baseModels).plugin
  const boot3 = mergePreservedPatchModalities(managedProvider, boot1Yaml, managedDisableEnv)
  assert.deepEqual(boot3.preservedModels, [])
  assert.deepEqual(boot3.plugin.config.providers['anywhere-user'].models[0].input, ['text'])
  assert.equal(boot3.manualState, undefined)

  // 4. Managed enable -> managed uncheck (unedited managed file) cleanly clears image input without sticking!
  const managedEnableEnv = {
    ...baseEnv,
    AA_MODEL_CAPABILITIES: JSON.stringify({ 'my-vl-primary': { input: ['text', 'image'] } }),
  }
  const enabledProvider = providerConfig(managedEnableEnv, baseModels).plugin
  const enabledYaml = serializeManagedPatchYaml([enabledProvider], undefined)
  const afterUncheck = mergePreservedPatchModalities(baseProvider, enabledYaml, baseEnv)
  assert.deepEqual(afterUncheck.preservedModels, [])
  assert.equal(afterUncheck.plugin.config.providers['anywhere-user'].models[0].input, undefined)

  // 5. Hand-editing a managed file (changing sha256) to add `modelOverrides` or `inputModalities` on llm-deepseek
  const handEditedManaged = enabledYaml.replace('id: my-vl-secondary\n            name: my-vl-secondary', 'id: my-vl-secondary\n            name: my-vl-secondary\n            input:\n              - text\n              - image')
  const afterHandEdit = mergePreservedPatchModalities(baseProvider, handEditedManaged, baseEnv)
  assert.ok(afterHandEdit.preservedModels.includes('my-vl-secondary'))
  assert.deepEqual(afterHandEdit.plugin.config.providers['anywhere-user'].models[1].input, ['text', 'image'])

  // 6. CRLF line endings (e.g. Windows editors) preserve header recognition:
  //    a) Unmodified managed patch saved with CRLF still matches sha256 -> does not stick after uncheck
  const enabledYamlCrlf = enabledYaml.replace(/\n/g, '\r\n')
  const afterCrlfUncheck = mergePreservedPatchModalities(baseProvider, enabledYamlCrlf, baseEnv)
  assert.deepEqual(afterCrlfUncheck.preservedModels, [])
  assert.equal(afterCrlfUncheck.plugin.config.providers['anywhere-user'].models[0].input, undefined)

  //    b) Hand-edited managed patch saved with CRLF setting text-only override keeps hasHeader=true and honors ['text']
  const gatewayVisionModels = [
    { id: 'my-vl-primary', name: 'my-vl-primary', input: ['text', 'image'] },
    { id: 'my-vl-secondary', name: 'my-vl-secondary' },
  ]
  const gatewayVisionProvider = providerConfig(baseEnv, gatewayVisionModels).plugin
  const gatewayVisionYaml = serializeManagedPatchYaml([gatewayVisionProvider], undefined)
  const crlfHandEditedTextOnly = gatewayVisionYaml
    .replace('input:\n              - text\n              - image', 'input:\n              - text')
    .replace(/\n/g, '\r\n')
  const afterCrlfTextOverride = mergePreservedPatchModalities(gatewayVisionProvider, crlfHandEditedTextOnly, baseEnv)
  assert.deepEqual(afterCrlfTextOverride.preservedModels, ['my-vl-primary'])
  assert.deepEqual(afterCrlfTextOverride.plugin.config.providers['anywhere-user'].models[0].input, ['text'])

  // 7. extractManualPatchInputModalities handles llm-deepseek and modelOverrides cleanly
  const extractedDs = extractManualPatchInputModalities(stringifyYaml([
    {
      id: 'llm-deepseek',
      name: '@deepseek-ai/dsh-llm-deepseek-api-key',
      config: { models: [{ id: 'ds-custom', inputModalities: ['text', 'image'] }] },
    },
  ]))
  assert.deepEqual(extractedDs.byModel['ds-custom'], ['text', 'image'])
})

test('image input capability error enrichment appends actionable guidance once and ignores unrelated errors', () => {
  const rawErr = new Error('cannot read "diagram.png" as an image: model "my-vl" does not declare image input; switch to an image-capable model to read images')
  const enriched = enrichImageInputCapabilityError(rawErr)
  assert.match(enriched.message, /does not declare image input/)
  assert.match(enriched.message, /Settings › Agents & models/)
  assert.match(enriched.message, /支持图片/)
  // Idempotent
  assert.equal(appendImageInputCapabilityHint(enriched.message), enriched.message)

  // Unrelated error untouched
  const otherErr = new Error('ENOENT: file not found')
  assert.equal(enrichImageInputCapabilityError(otherErr), otherErr)

  // Tool error result enrichment
  const toolRes = {
    isError: true,
    content: [{ type: 'text', text: 'model "my-vl" does not declare image input' }],
    error: { message: 'model "my-vl" does not declare image input' },
  }
  const enrichedRes = enrichImageInputToolResult(toolRes)
  assert.match(enrichedRes.content[0].text, /Settings › Agents & models/)
  assert.match(enrichedRes.error.message, /Settings › Agents & models/)

  // Non-error tool result untouched
  const okRes = { isError: false, content: [{ type: 'text', text: 'model "my-vl" does not declare image input' }] }
  assert.equal(enrichImageInputToolResult(okRes), okRes)
})

test('host.mjs and device.mjs wire patch modality preservation, capability error hints, and AA_MODEL_CAPABILITIES reload', () => {
  const hostSrc = readFileSync(new URL('../runtime/host.mjs', import.meta.url), 'utf8')
  const deviceSrc = readFileSync(new URL('../runtime/device.mjs', import.meta.url), 'utf8')
  assert.ok(hostSrc.includes('mergePreservedPatchModalities('))
  assert.ok(hostSrc.includes('serializeManagedPatchYaml('))
  assert.ok(hostSrc.includes('W_CHIEF_PATCH_MANUAL_MODALITIES_PRESERVED'))
  assert.ok(hostSrc.includes('enrichImageInputCapabilityError('))
  assert.ok(deviceSrc.includes('AA_MODEL_CAPABILITIES'))
  assert.ok(deviceSrc.includes('remoteModelFingerprint('))
})
