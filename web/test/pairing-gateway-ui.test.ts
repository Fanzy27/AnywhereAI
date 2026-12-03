import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const makeViteShimPlugin = (): Plugin => ({
  name: 'vite-shim',
  setup(b) {
    b.onResolve({ filter: /\.(css|png|jpg|jpeg|webp|woff2?)$/ }, (args) => ({ path: args.path, namespace: 'empty-asset' }))
    b.onLoad({ filter: /.*/, namespace: 'empty-asset' }, () => ({ contents: 'export default ""', loader: 'js' }))
    b.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
      namespace: 'raw-text',
    }))
    b.onLoad({ filter: /.*/, namespace: 'raw-text' }, (args) => ({
      contents: readFileSync(args.path, 'utf8'),
      loader: 'text',
    }))
    b.onLoad({ filter: /src\/lib\/i18n\.tsx$/ }, (args) => {
      const zhNames = readdirSync(resolve(webRoot, 'src/i18n/zh')).filter((f) => f.endsWith('.ts'))
      const enNames = readdirSync(resolve(webRoot, 'src/i18n/en')).filter((f) => f.endsWith('.ts'))
      const imports = [
        ...zhNames.map((f, i) => `import zh_${i} from '../i18n/zh/${f}'`),
        ...enNames.map((f, i) => `import en_${i} from '../i18n/en/${f}'`),
      ].join('\n')
      const zhObj = `{ ${zhNames.map((f, i) => `'${f}': zh_${i}`).join(', ')} }`
      const enObj = `{ ${enNames.map((f, i) => `'${f}': en_${i}`).join(', ')} }`
      const src = readFileSync(args.path, 'utf8')
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/zh\/\*\.ts['"][^)]*\)/, zhObj)
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/en\/\*\.ts['"][^)]*\)/, enObj)
      return { contents: `${imports}\n${src}`, loader: 'tsx' }
    })
    b.onLoad({ filter: /src\/lib\/store\.tsx$/ }, () => ({
      contents: `
        let currentLang = 'en'
        export const __setTestLang = (l) => { currentLang = l }
        export const useStore = () => ({ lang: currentLang, setLang: () => {}, theme: 'light', setTheme: () => {}, accent: 'blue', setAccent: () => {}, toast: () => {} })
      `,
      loader: 'js',
    }))
    b.onLoad({ filter: /src\/features\/live\/useLive\.ts$/ }, () => ({
      contents: `
        let mockDevicesState = { data: [], raw: [], loading: false, refreshing: false, error: null, refresh: async () => {} }
        export const __setMockDevices = (next) => { mockDevicesState = { ...mockDevicesState, ...next } }
        export const useLiveDevices = () => mockDevicesState
      `,
      loader: 'js',
    }))
  },
})

const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

function setupDomStubs() {
  const g = globalThis as unknown as Record<string, unknown>
  g.window = {
    location: { protocol: 'https:', origin: 'https://app.example.test', href: 'https://app.example.test/', hash: '' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    aaSetup: {
      status: async () => ({ ok: true, value: {} }),
      scanAgents: async () => ({ ok: true, value: [] }),
      listModels: async () => ({ ok: true, value: { models: [], source: 'gateway' } }),
      configureModel: async () => ({ ok: true, value: { latencyMs: 10, models: [] } }),
    },
  }
  g.document = { documentElement: { dataset: {}, style: { setProperty: () => {} } } }
  const storage = new Map<string, string>()
  g.localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, String(v)) },
    removeItem: (k: string) => { storage.delete(k) },
    clear: () => { storage.clear() },
  }
}

async function loadBundle() {
  setupDomStubs()
  const out = await build({
    stdin: {
      contents: `
        import React from 'react'
        import { renderToStaticMarkup } from 'react-dom/server'
        import { __setTestLang } from './src/lib/store'
        import { __setMockDevices } from './src/features/live/useLive'
        import { I18nProvider } from './src/lib/i18n'
        import { Devices } from './src/pages/settings/Devices'
        import { DevicesLive, classifyDevice } from './src/pages/settings/DevicesLive'
        import {
          normGatewayUrl,
          sameGatewayUrl,
          detectPresetForUrl,
          isValidGatewayUrl,
        } from './src/pages/settings/modelGateways'
        export {
          React,
          renderToStaticMarkup,
          __setTestLang,
          __setMockDevices,
          I18nProvider,
          Devices,
          DevicesLive,
          classifyDevice,
          normGatewayUrl,
          sameGatewayUrl,
          detectPresetForUrl,
          isValidGatewayUrl,
        }
      `,
      resolveDir: webRoot,
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    jsx: 'automatic',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
    banner: { js: cjsBanner },
    plugins: [makeViteShimPlugin()],
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64'))
}

test('web modelGateways matches desktop URL normalization across query/hash suffixes, casing, default ports, and Anthropic /v1', async () => {
  const mod = await loadBundle()

  // Pasted endpoint URLs with query/hash/double-slash
  assert.equal(mod.normGatewayUrl('https://api.openai.com/v1//chat/completions?foo=1#frag'), 'https://api.openai.com/v1')
  assert.equal(mod.normGatewayUrl('https://api.anthropic.com/v1/messages?beta=true'), 'https://api.anthropic.com/v1')
  assert.equal(mod.normGatewayUrl('https://api.anthropic.com/v1/messages?beta=true', 'anthropic'), 'https://api.anthropic.com')
  assert.equal(mod.normGatewayUrl('https://api.deepseek.com/anthropic/v1/', 'anthropic'), 'https://api.deepseek.com/anthropic')

  // Same-gateway equality across uppercase hosts, default ports, and Anthropic /v1 equivalence
  assert.equal(typeof mod.sameGatewayUrl, 'function')
  assert.equal(mod.sameGatewayUrl('HTTPS://API.OPENAI.COM:443/v1/', 'https://api.openai.com/v1/responses', 'openai'), true)
  assert.equal(mod.sameGatewayUrl('https://api.anthropic.com/v1', 'https://api.anthropic.com', 'anthropic'), true)
  assert.equal(mod.sameGatewayUrl('https://api.openai.com/v1', 'https://api.openai.com/v2', 'openai'), false)

  // Preset detection with default port & pasted endpoint suffix
  assert.equal(mod.detectPresetForUrl('https://api.openai.com:443/v1/responses', 'openai'), 'openai')
  assert.equal(mod.detectPresetForUrl('https://openrouter.ai/api/v1/chat/completions', 'openai'), 'openrouter')
  assert.equal(mod.detectPresetForUrl('https://api.anthropic.com/v1/messages?beta=true', 'anthropic'), 'anthropic')
  assert.equal(mod.isValidGatewayUrl('https://api.anthropic.com/v1/messages?beta=true'), true)
  assert.equal(mod.isValidGatewayUrl('https://api.openai.com/v1?arbitrary=1'), false)
})

test('DevicesLive classifyDevice filters internal bot rows and DevicesLive does not show misleading empty-devices state on fetch error', async () => {
  const mod = await loadBundle()

  assert.equal(
    mod.classifyDevice({ id: 'dev_monitor_internal', name: 'Monitor Bot Internal', platform: 'linux', state: 'offline', active: false, lastSeen: '', tools: [] }, undefined),
    'internal',
  )
  assert.equal(
    mod.classifyDevice({ id: 'dev_project_bot_internal', name: 'Project Bot Internal', platform: 'linux', state: 'offline', active: false, lastSeen: '', tools: [] }, undefined),
    'internal',
  )
  assert.equal(
    mod.classifyDevice(
      { id: 'dev_phone_1', name: 'iPhone', platform: 'ios', state: 'offline', active: false, lastSeen: '', tools: [] },
      { id: 'dev_phone_1', name: 'iPhone', platform: 'ios', createdAt: 1, revoked: false, online: false, role: 'client', clientKind: 'mobile', agents: [] },
    ),
    'mobile',
  )
  assert.equal(
    mod.classifyDevice(
      { id: 'dev_tok_1', name: 'Web Token', platform: 'web', state: 'offline', active: false, lastSeen: '', tools: [] },
      { id: 'dev_tok_1', name: 'Web Token', platform: 'web', createdAt: 1, revoked: false, online: false, role: 'client', clientKind: 'web', agents: [] },
    ),
    'token',
  )

  // When GET /api/v1/devices errors (e.g. E_TOKEN_REVOKED), DevicesLive must display the error alert and NOT the "No devices paired yet" EmptyState!
  mod.__setTestLang('en')
  mod.__setMockDevices({
    data: [],
    raw: [],
    loading: false,
    error: { code: 'E_TOKEN_REVOKED', message: 'token was revoked' },
  })
  const errHtml = mod.renderToStaticMarkup(
    mod.React.createElement(mod.I18nProvider, { lang: 'en' }, mod.React.createElement(mod.DevicesLive)),
  )
  assert.ok(errHtml.includes('This token was revoked'), 'DevicesLive must surface E_TOKEN_REVOKED error message')
  assert.ok(!errHtml.includes('No devices paired yet') && !errHtml.includes('empty-state'), 'DevicesLive must NOT render misleading EmptyState when device fetch failed')

  // Offline Devices component renders cleanly in both en and zh with zero raw i18n keys
  for (const lang of ['en', 'zh'] as const) {
    mod.__setTestLang(lang)
    const offHtml = mod.renderToStaticMarkup(
      mod.React.createElement(mod.I18nProvider, { lang }, mod.React.createElement(mod.Devices, { go: () => {} })),
    )
    assert.ok(!/\bsettings\.dev\./.test(offHtml), `Untranslated key in Devices (${lang})`)
  }
})
