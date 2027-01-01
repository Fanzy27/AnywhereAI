import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

function makeShimPlugin(): Plugin {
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
          export const useStore = () => ({ lang: 'zh', agents: [], devices: [], tasks: [], stopAgent: () => {}, stopAll: () => {}, toast: () => {} })
        `,
        loader: 'js',
      }))
      b.onLoad({ filter: /src\/features\/live\/useLive\.ts$/ }, () => ({
        contents: `
          export const useLiveDevices = () => ({ data: [], raw: [], loading: false, refreshing: false, error: null, refresh: async () => {} })
          export const useLiveProjects = () => ({ data: [], loading: false, error: null, refresh: async () => {} })
        `,
        loader: 'js',
      }))
      b.onLoad({ filter: /src\/features\/update\/useAppUpdate\.ts$/ }, () => ({
        contents: `
          export const useAppUpdate = () => ({ state: { currentVersion: '0.2.0', latestVersion: '0.2.0', phase: 'up-to-date' }, waitForIdle: false, bannerDismissedThisSession: false, isElectron: false })
        `,
        loader: 'js',
      }))
    },
  }
}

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
  const cacheRoot = join(webRoot, 'node_modules', '.cache', 'device-last-seen-test')
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'run-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: {
        contents: `
          import React from 'react'
          import { renderToStaticMarkup } from 'react-dom/server'
          import { I18nProvider } from './src/lib/i18n'
          import { mapDevice } from './src/lib/api/mappers'
          import { DeviceRow } from './src/pages/console/index'
          import { DeviceLiveDetail } from './src/pages/settings/DevicesLive'
          export { React, renderToStaticMarkup, I18nProvider, mapDevice, DeviceRow, DeviceLiveDetail }
        `,
        resolveDir: webRoot,
        loader: 'tsx',
      },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node20',
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react'],
      define: { 'import.meta.env': '{}' },
      banner: { js: cjsBanner },
      plugins: [makeShimPlugin()],
    })
    return await import(pathToFileURL(outFile).href) as {
      React: typeof import('react')
      renderToStaticMarkup: typeof import('react-dom/server').renderToStaticMarkup
      I18nProvider: React.ComponentType<{ lang: 'zh' | 'en'; children: React.ReactNode }>
      mapDevice: (d: Record<string, unknown>) => { id: string; state: string; lastSeen: string }
      DeviceRow: React.ComponentType<{ device: Record<string, unknown>; go: () => void }>
      DeviceLiveDetail: React.ComponentType<{ raw: Record<string, unknown> | undefined }>
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('mapDevice prioritizes hub lastSeenAt/offlineSince/lastUsedAt over stale presence.lastActivityAt (#45)', async () => {
  const { mapDevice } = await loadBundle()
  const createdAt = 1_700_000_000_000
  const lastActivityAt = 1_700_100_000_000
  const lastUsedAt = 1_700_200_000_000
  const offlineSince = 1_700_300_000_000
  const lastSeenAt = 1_700_400_000_000

  assert.equal(
    mapDevice({
      id: 'dev_1', name: 'Server', platform: 'linux', createdAt, revoked: false, online: false,
      lastSeenAt, offlineSince, lastUsedAt, presence: { state: 'offline', lastActivityAt }, agents: [],
    }).lastSeen,
    new Date(lastSeenAt).toISOString(),
  )
  assert.equal(
    mapDevice({
      id: 'dev_2', name: 'Server', platform: 'linux', createdAt, revoked: false, online: false,
      lastSeenAt: 0, offlineSince, lastUsedAt, presence: { state: 'offline', lastActivityAt }, agents: [],
    }).lastSeen,
    new Date(offlineSince).toISOString(),
    'non-positive lastSeenAt must fall back cleanly to offlineSince',
  )
  assert.equal(
    mapDevice({
      id: 'dev_3', name: 'Phone', platform: 'ios', createdAt, revoked: false, online: false,
      lastUsedAt, presence: { state: 'offline', lastActivityAt }, agents: [],
    }).lastSeen,
    new Date(lastUsedAt).toISOString(),
  )
  assert.equal(
    mapDevice({
      id: 'dev_4', name: 'Legacy', platform: 'macos', createdAt, revoked: false, online: true,
      presence: { state: 'online', lastActivityAt }, agents: [],
    }).lastSeen,
    new Date(lastActivityAt).toISOString(),
  )
  assert.equal(
    mapDevice({
      id: 'dev_5', name: 'PairedOnly', platform: 'windows', createdAt, revoked: false, online: false,
      presence: null, agents: [],
    }).lastSeen,
    new Date(createdAt).toISOString(),
  )
})

test('Console DeviceRow hides contradictory lastSeen on online devices while keeping it for offline/intermittent (#45)', async () => {
  const { React, renderToStaticMarkup, I18nProvider, DeviceRow } = await loadBundle()
  const threeDaysAgoIso = new Date(Date.now() - 3 * 86_400_000).toISOString()

  for (const lang of ['zh', 'en'] as const) {
    const lastSeenLabel = lang === 'zh' ? '最近在线' : 'Last seen'
    const onlineHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { lang },
        React.createElement(DeviceRow, {
          device: {
            id: 'dev_srv', name: 'AnywhereAI Super Agent', platform: 'linux',
            state: 'online', active: true, lastSeen: threeDaysAgoIso, tools: [],
          },
          go: () => {},
        }),
      ),
    )
    assert.ok(!onlineHtml.includes(lastSeenLabel), `online DeviceRow (${lang}) must not display contradictory "${lastSeenLabel}"`)

    const offlineHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { lang },
        React.createElement(DeviceRow, {
          device: {
            id: 'dev_off', name: 'Office PC', platform: 'windows',
            state: 'offline', active: false, lastSeen: threeDaysAgoIso, tools: [],
          },
          go: () => {},
        }),
      ),
    )
    assert.ok(offlineHtml.includes(lastSeenLabel), `offline DeviceRow (${lang}) must still display "${lastSeenLabel}"`)

    const interHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { lang },
        React.createElement(DeviceRow, {
          device: {
            id: 'dev_ios', name: 'iPhone', platform: 'ios',
            state: 'intermittent', active: false, lastSeen: threeDaysAgoIso, tools: [],
          },
          go: () => {},
        }),
      ),
    )
    assert.ok(interHtml.includes(lastSeenLabel), `intermittent DeviceRow (${lang}) must still display "${lastSeenLabel}"`)
  }
})

test('Settings DeviceLiveDetail labels online presence.lastActivityAt as lastActivity rather than lastSeen (#45)', async () => {
  const { React, renderToStaticMarkup, I18nProvider, DeviceLiveDetail } = await loadBundle()
  const threeDaysAgo = Date.now() - 3 * 86_400_000

  for (const lang of ['zh', 'en'] as const) {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { lang },
        React.createElement(DeviceLiveDetail, {
          raw: {
            id: 'dev_srv', name: 'AnywhereAI Super Agent', platform: 'linux',
            createdAt: threeDaysAgo, revoked: false, online: true,
            presence: { state: 'online', active: false, lastActivityAt: threeDaysAgo },
            tools: [], agents: [],
          },
        }),
      ),
    )
    if (lang === 'zh') {
      assert.ok(html.includes('上次使用'), 'zh DeviceLiveDetail must use 上次使用 for lastActivityAt')
      assert.ok(!html.includes('最近在线'), 'zh online DeviceLiveDetail must not show 最近在线 for lastActivityAt')
    } else {
      assert.ok(html.includes('Last active'), 'en DeviceLiveDetail must use Last active for lastActivityAt')
      assert.ok(!html.includes('Last seen'), 'en online DeviceLiveDetail must not show Last seen for lastActivityAt')
    }
  }
})
