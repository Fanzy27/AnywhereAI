import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

function makeViteShimPlugin(): Plugin {
  return {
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
      b.onLoad({ filter: /src\/features\/update\/useAppUpdate\.ts$/ }, () => ({
        contents: `
          let mockUpdateState = { currentVersion: '0.1.2', latestVersion: '0.1.2', phase: 'up-to-date' }
          export const __setMockUpdateState = (next) => { mockUpdateState = { ...mockUpdateState, ...next } }
          export const useAppUpdate = () => ({ state: mockUpdateState, waitForIdle: false, bannerDismissedThisSession: false, isElectron: false })
        `,
        loader: 'js',
      }))
    },
  }
}

function setupDomStubs(nativeVersion?: string) {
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
    ...(nativeVersion ? { aaNative: { version: nativeVersion } } : {}),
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

async function loadDevicesBundle() {
  setupDomStubs()
  const out = await build({
    stdin: {
      contents: `
        import React from 'react'
        import { renderToStaticMarkup } from 'react-dom/server'
        import { __setTestLang } from './src/lib/store'
        import { __setMockDevices } from './src/features/live/useLive'
        import { __setMockUpdateState } from './src/features/update/useAppUpdate'
        import { I18nProvider } from './src/lib/i18n'
        import {
          DevicesLive,
          normalizeDeviceVersion,
          resolveDeviceVersion,
          resolveRecommendedDeviceVersion,
          isDeviceVersionOutdated,
        } from './src/pages/settings/DevicesLive'
        export {
          React,
          renderToStaticMarkup,
          __setTestLang,
          __setMockDevices,
          __setMockUpdateState,
          I18nProvider,
          DevicesLive,
          normalizeDeviceVersion,
          resolveDeviceVersion,
          resolveRecommendedDeviceVersion,
          isDeviceVersionOutdated,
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

async function loadTs<T>(relPath: string): Promise<T> {
  const out = await build({
    entryPoints: [resolve(webRoot, relPath)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

test('pairing call sites use getAppVersion() instead of hardcoded 0.1.0 / 1.1', async () => {
  for (const rel of [
    'src/pages/settings/Onboarding.tsx',
    'src/pages/settings/MobileOnboarding.tsx',
    'src/features/devices/ServerModeDock.tsx',
    'src/lib/api/join.ts',
  ]) {
    const src = readFileSync(resolve(webRoot, rel), 'utf8')
    assert.ok(src.includes('getAppVersion'), `${rel} must use getAppVersion()`)
    assert.ok(!/appVersion\s*[:?]+\s*['"](?:0\.1\.0|1\.1)['"]/.test(src), `${rel} must not hardcode stale appVersion`)
  }

  // Runtime test: exchangeConnectionCode defaults appVersion to getAppVersion()
  setupDomStubs('0.2.5')
  const { exchangeConnectionCode } = await loadTs<typeof import('../src/lib/api/join.ts')>('src/lib/api/join.ts')
  const prevFetch = globalThis.fetch
  const sentBodies: Array<Record<string, unknown>> = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
    return new Response(JSON.stringify({ deviceId: 'dev_1', deviceToken: 'aat_1', role: 'client', scope: 'write' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    await exchangeConnectionCode({ url: 'https://hub.example.test', code: 'ABCD-EFGH' }, { deviceName: 'Phone' })
    await exchangeConnectionCode({ url: 'https://hub.example.test', code: 'ABCD-EFGH' }, { deviceName: 'Phone', appVersion: '0.3.1' })
  } finally {
    globalThis.fetch = prevFetch
  }
  assert.equal(sentBodies[0]?.appVersion, '0.2.5', 'exchangeConnectionCode must default appVersion to runtime getAppVersion()')
  assert.equal(sentBodies[1]?.appVersion, '0.3.1', 'explicit appVersion override must be preserved')
})

test('HubClient attaches clientVersion via query param (zero extra CORS headers) only on version/manifest endpoints', async () => {
  const { HubClient } = await loadTs<typeof import('../src/lib/api/client.ts')>('src/lib/api/client.ts')
  const seen: Array<{ url: string; headers: Record<string, string> }> = []
  const client = new HubClient({
    hub: () => ({ url: 'https://hub.example.test', token: 'tok_test' }),
    appVersion: () => '0.2.5',
    retries: 0,
    fetch: (async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> })
      return new Response(JSON.stringify({ ok: true, version: '0.2.5' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch,
  })

  await client.get('/api/v1/server/version')
  await client.get('/api/v1/update/manifest?refresh=1')
  await client.get('/api/v1/devices')

  assert.equal(seen[0]?.url, 'https://hub.example.test/api/v1/server/version?clientVersion=0.2.5')
  assert.deepEqual(Object.keys(seen[0]?.headers ?? {}).sort(), ['accept', 'authorization'])
  assert.equal(seen[1]?.url, 'https://hub.example.test/api/v1/update/manifest?refresh=1&clientVersion=0.2.5')
  assert.deepEqual(Object.keys(seen[1]?.headers ?? {}).sort(), ['accept', 'authorization'])
  assert.equal(seen[2]?.url, 'https://hub.example.test/api/v1/devices', 'unrelated endpoints must not receive extra query params')

  // Zero placeholder versions (`0`, `v0`, `0.0.0`, `v0.0.0`, `0.0.0-dev`) must never be sent as ?clientVersion=
  for (const placeholder of ['0', 'v0', '0.0.0', 'v0.0.0', '0.0.0-dev']) {
    const urls: string[] = []
    const zeroClient = new HubClient({
      hub: () => ({ url: 'https://hub.example.test', token: 'tok_test' }),
      appVersion: () => placeholder,
      retries: 0,
      fetch: (async (url: unknown) => {
        urls.push(String(url))
        return new Response(JSON.stringify({ ok: true, version: '0.1.2' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch,
    })
    await zeroClient.get('/api/v1/server/version')
    await zeroClient.get('/api/v1/update/manifest?refresh=1')
    assert.equal(urls[0], 'https://hub.example.test/api/v1/server/version', `must omit clientVersion for ${placeholder}`)
    assert.equal(urls[1], 'https://hub.example.test/api/v1/update/manifest?refresh=1', `must omit clientVersion for ${placeholder}`)
  }
})

test('DevicesLive version helpers compare against maxSemver(latestVersion, serverVersion) including offline/air-gapped hubs', async () => {
  const mod = await loadDevicesBundle()

  assert.equal(mod.normalizeDeviceVersion('v0.1.2'), '0.1.2')
  assert.equal(mod.normalizeDeviceVersion(' 0.1.2 '), '0.1.2')
  assert.equal(mod.normalizeDeviceVersion('0'), null)
  assert.equal(mod.normalizeDeviceVersion('v0'), null)
  assert.equal(mod.normalizeDeviceVersion('0.0.0'), null)
  assert.equal(mod.normalizeDeviceVersion('v0.0.0'), null)
  assert.equal(mod.normalizeDeviceVersion('0.0.0-dev'), null)
  assert.equal(mod.normalizeDeviceVersion(''), null)

  // Offline / intranet hub: latestVersion is null, serverVersion is 0.1.2 -> flags 0.1.1 as outdated!
  assert.equal(mod.resolveRecommendedDeviceVersion(null, '0.1.2'), '0.1.2')
  assert.equal(mod.isDeviceVersionOutdated('0.1.1', mod.resolveRecommendedDeviceVersion(null, '0.1.2')), true)
  assert.equal(mod.isDeviceVersionOutdated('0.1.2', mod.resolveRecommendedDeviceVersion(null, '0.1.2')), false)

  // Zero placeholder versions must never be marked outdated
  assert.equal(mod.isDeviceVersionOutdated('0.0.0', '0.1.2'), false)
  assert.equal(mod.isDeviceVersionOutdated('v0.0.0-dev', '0.1.2'), false)
  assert.equal(mod.isDeviceVersionOutdated('0.1.1', '0.0.0'), false)

  // Prerelease semver comparisons (e.g. 0.1.2-rc.1 < 0.1.2)
  assert.equal(mod.isDeviceVersionOutdated('0.1.2-rc.1', '0.1.2'), true)
  assert.equal(mod.isDeviceVersionOutdated('0.1.2', '0.1.2-rc.1'), false)
  assert.equal(mod.resolveRecommendedDeviceVersion('0.1.2-rc.1', '0.1.2'), '0.1.2')
  assert.equal(mod.resolveRecommendedDeviceVersion('0.1.2', '0.1.2-rc.1'), '0.1.2')
  assert.equal(mod.resolveRecommendedDeviceVersion('0.1.2-beta.1', '0.1.2-rc.1'), '0.1.2-rc.1')

  // Self-hosted server upgraded ahead of cached manifest -> uses serverVersion
  assert.equal(mod.resolveRecommendedDeviceVersion('0.1.2', '0.1.3'), '0.1.3')
  // Public manifest newer than running server -> uses latestVersion
  assert.equal(mod.resolveRecommendedDeviceVersion('0.1.4', '0.1.2'), '0.1.4')
  // Zero / invalid versions are ignored
  assert.equal(mod.resolveRecommendedDeviceVersion(null, '0.0.0'), null)
  assert.equal(mod.resolveRecommendedDeviceVersion('bad', '0.1.2'), '0.1.2')

  // resolveDeviceVersion priority: raw.appVersion > raw.meta.appVersion > fallback (skipping zero placeholders)
  assert.equal(mod.resolveDeviceVersion({ appVersion: '0.1.3', meta: { appVersion: '0.1.2' } }, '0.1.1'), '0.1.3')
  assert.equal(mod.resolveDeviceVersion({ appVersion: '0', meta: { appVersion: '0.1.2' } }, '0.1.1'), '0.1.2')
  assert.equal(mod.resolveDeviceVersion({ appVersion: '0.0.0', meta: { appVersion: '0.1.2' } }), '0.1.2')
  assert.equal(mod.resolveDeviceVersion({ appVersion: '0.0.0-dev' }, '0.1.2'), '0.1.2')
  assert.equal(mod.resolveDeviceVersion({ appVersion: undefined }, '0.1.1'), '0.1.1')
})

test('DevicesLive renders v{version} and outdated badges directly on both collapsed desktop and mobile device cards', async () => {
  const mod = await loadDevicesBundle()

  mod.__setMockUpdateState({ currentVersion: '0.1.2', latestVersion: '0.1.2', phase: 'up-to-date' })
  mod.__setMockDevices({
    loading: false,
    error: null,
    data: [
      { id: 'dev_mac', name: 'Work MacBook', platform: 'macos', state: 'online', active: true, lastSeen: new Date().toISOString(), tools: [] },
      { id: 'dev_phone_old', name: 'Old Pixel', platform: 'android', state: 'offline', active: false, lastSeen: new Date().toISOString(), tools: [] },
      { id: 'dev_phone_new', name: 'New iPhone', platform: 'ios', state: 'offline', active: false, lastSeen: new Date().toISOString(), tools: [] },
    ],
    raw: [
      { id: 'dev_mac', name: 'Work MacBook', platform: 'macos', createdAt: 1, revoked: false, online: true, role: 'device', appVersion: '0.1.1', agents: [] },
      { id: 'dev_phone_old', name: 'Old Pixel', platform: 'android', createdAt: 1, revoked: false, online: false, role: 'client', clientKind: 'mobile', appVersion: '0.1.0', agents: [] },
      { id: 'dev_phone_new', name: 'New iPhone', platform: 'ios', createdAt: 1, revoked: false, online: false, role: 'client', clientKind: 'mobile', appVersion: '0.1.2', agents: [] },
    ],
  })

  for (const [lang, expectedOutdated] of [['en', 'Update to v0.1.2'], ['zh', '可更新至 v0.1.2']] as const) {
    mod.__setTestLang(lang)
    const html = mod.renderToStaticMarkup(
      mod.React.createElement(mod.I18nProvider, { lang }, mod.React.createElement(mod.DevicesLive)),
    )

    // Collapsed desktop card must show v0.1.1 and outdated badge directly without expanding
    assert.ok(html.includes('data-testid="device-version-dev_mac"'), `desktop version chip missing (${lang})`)
    assert.ok(html.includes('v0.1.1'), `desktop v0.1.1 text missing (${lang})`)
    assert.ok(html.includes('data-testid="device-outdated-dev_mac"'), `desktop outdated chip missing (${lang})`)

    // Mobile outdated card must show v0.1.0 and outdated badge directly
    assert.ok(html.includes('data-testid="device-version-dev_phone_old"'), `mobile version chip missing (${lang})`)
    assert.ok(html.includes('v0.1.0'), `mobile v0.1.0 text missing (${lang})`)
    assert.ok(html.includes('data-testid="device-outdated-dev_phone_old"'), `mobile outdated chip missing (${lang})`)
    assert.ok(html.includes(expectedOutdated), `localized outdated badge missing (${lang})`)

    // Up-to-date mobile card must show v0.1.2 and NO outdated chip
    assert.ok(html.includes('data-testid="device-version-dev_phone_new"'), `up-to-date mobile version chip missing (${lang})`)
    assert.ok(html.includes('v0.1.2'), `up-to-date mobile v0.1.2 text missing (${lang})`)
    assert.ok(!html.includes('data-testid="device-outdated-dev_phone_new"'), `up-to-date mobile must not show outdated badge (${lang})`)
  }
})
