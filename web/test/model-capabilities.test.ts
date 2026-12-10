import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'model-capabilities-test')

const loadModelConfigHelpers = async () => {
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'run-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      entryPoints: [resolve(webRoot, 'src/pages/settings/ModelConfiguration.tsx')],
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'react/jsx-runtime', 'lucide-react', 'zustand', 'zod'],
      logLevel: 'silent',
      loader: { '.md': 'text', '.css': 'empty', '.svg': 'text' },
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-i18n-and-assets',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-raw' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-raw' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, () => ({
              contents: 'export const useT = () => (k) => k; export const useLang = () => "en"; export const setLang = () => {};',
              loader: 'js',
            }))
          },
        },
      ],
    })
    return await import(pathToFileURL(outFile).href)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('ModelConfiguration capability helpers handle custom gateways, gateway-detected vision, overrides, pruning, and equality', async () => {
  const mod = await loadModelConfigHelpers()

  // 1. Normalization sanitizes keys, caps modalities, always includes text when image is present
  assert.deepEqual(
    mod.normalizeModelCapabilitiesMap({
      'my-vl': { input: ['image'] },
      'my-text': { input: ['text'] },
      '__proto__': { input: ['text', 'image'] },
      'empty': { input: [] },
    }),
    {
      'my-vl': { input: ['text', 'image'] },
      'my-text': { input: ['text'] },
    },
  )

  // 2. Custom gateway omitting metadata: default -> manual enable -> back to default
  assert.deepEqual(mod.resolveModelImageCapability('my-vl', {}, undefined), { enabled: false, source: 'default' })
  const enabledCustom = mod.toggleModelImageCapability('my-vl', {}, undefined)
  assert.deepEqual(enabledCustom, { 'my-vl': { input: ['text', 'image'] } })
  assert.deepEqual(mod.resolveModelImageCapability('my-vl', enabledCustom, undefined), { enabled: true, source: 'manual' })
  const disabledCustom = mod.toggleModelImageCapability('my-vl', enabledCustom, undefined)
  assert.deepEqual(disabledCustom, {})
  assert.deepEqual(mod.resolveModelImageCapability('my-vl', disabledCustom, undefined), { enabled: false, source: 'default' })

  // 3. Gateway advertising ['text', 'image']: auto gateway -> manual override to text-only -> clear back to gateway
  assert.deepEqual(mod.resolveModelImageCapability('gpt-4o', {}, ['text', 'image']), { enabled: true, source: 'gateway' })
  const forcedText = mod.toggleModelImageCapability('gpt-4o', {}, ['text', 'image'])
  assert.deepEqual(forcedText, { 'gpt-4o': { input: ['text'] } })
  assert.deepEqual(mod.resolveModelImageCapability('gpt-4o', forcedText, ['text', 'image']), { enabled: false, source: 'manual' })
  const restoredGateway = mod.toggleModelImageCapability('gpt-4o', forcedText, ['text', 'image'])
  assert.deepEqual(restoredGateway, {})
  assert.deepEqual(mod.resolveModelImageCapability('gpt-4o', restoredGateway, ['text', 'image']), { enabled: true, source: 'gateway' })

  // 4. Gateway advertising ['text']: auto gateway -> manual override to vision -> clear back to gateway
  assert.deepEqual(mod.resolveModelImageCapability('proxy-vl', {}, ['text']), { enabled: false, source: 'gateway' })
  const forcedVision = mod.toggleModelImageCapability('proxy-vl', {}, ['text'])
  assert.deepEqual(forcedVision, { 'proxy-vl': { input: ['text', 'image'] } })
  assert.deepEqual(mod.resolveModelImageCapability('proxy-vl', forcedVision, ['text']), { enabled: true, source: 'manual' })
  const clearedBack = mod.toggleModelImageCapability('proxy-vl', forcedVision, ['text'])
  assert.deepEqual(clearedBack, {})

  // 5. Pruning & equality
  const pruned = mod.pruneCapabilitiesForModels(
    { a: { input: ['text', 'image'] }, b: { input: ['text'] }, removed: { input: ['text', 'image'] } },
    ['a', 'b'],
  )
  assert.deepEqual(pruned, { a: { input: ['text', 'image'] }, b: { input: ['text'] } })
  assert.equal(mod.sameModelCapabilities(pruned, { b: { input: ['text'] }, a: { input: ['text', 'image'] } }), true)
  assert.equal(mod.sameModelCapabilities(pruned, { a: { input: ['text'] }, b: { input: ['text'] } }), false)
})

test('settings i18n defines matching vision capability keys in zh and en', () => {
  const zh = readFileSync(resolve(webRoot, 'src/i18n/zh/settings.ts'), 'utf8')
  const en = readFileSync(resolve(webRoot, 'src/i18n/en/settings.ts'), 'utf8')
  for (const key of [
    'settings.model.vision.on',
    'settings.model.vision.gateway',
    'settings.model.vision.off',
    'settings.model.vision.tipOn',
    'settings.model.vision.tipGateway',
    'settings.model.vision.tipOff',
    'settings.model.vision.hint',
    'settings.model.vision.aria',
  ]) {
    assert.ok(zh.includes(`"${key}":`), `zh/settings.ts missing ${key}`)
    assert.ok(en.includes(`"${key}":`), `en/settings.ts missing ${key}`)
  }
})
