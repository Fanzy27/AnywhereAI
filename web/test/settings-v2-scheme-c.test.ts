import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import {
  getLastNonSettingsRoute,
  rememberNonSettingsRoute,
  resetLastNonSettingsRouteForTest,
} from '../src/shell/sidebarState.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

interface SettingsV2Bundle {
  React: typeof import('react')
  renderToStaticMarkup: typeof import('react-dom/server').renderToStaticMarkup
  I18nProvider: typeof import('../src/lib/i18n.tsx').I18nProvider
  SettingsPage: typeof import('../src/pages/settings/index.tsx').default
  DESKTOP_SETTINGS_GROUPS: typeof import('../src/pages/settings/index.tsx').DESKTOP_SETTINGS_GROUPS
  PLUGIN_SEARCH_KEYWORDS: typeof import('../src/pages/settings/index.tsx').PLUGIN_SEARCH_KEYWORDS
  resolveSettingsBackToAppTarget: typeof import('../src/pages/settings/index.tsx').resolveSettingsBackToAppTarget
  setPluginsUiState: typeof import('../src/kernel/uiRegistry.ts').setPluginsUiState
  resetUiContributionsForTest: typeof import('../src/kernel/uiRegistry.ts').resetUiContributionsForTest
  getUiContributionsSnapshot: typeof import('../src/kernel/uiRegistry.ts').getUiContributionsSnapshot
}

function ensureDomStubs(): void {
  const g = globalThis as unknown as Record<string, unknown>
  const storage = new Map<string, string>()
  g.localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, String(v)) },
    removeItem: (k: string) => { storage.delete(k) },
    clear: () => { storage.clear() },
  }
  g.window = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { hash: '#/settings/devices', origin: 'http://127.0.0.1:4173', href: 'http://127.0.0.1:4173/#/settings/devices' },
    matchMedia: (q: string) => ({
      matches: q.includes('min-width') ? true : false,
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener() {},
    removeEventListener() {},
  }
  g.location = (g.window as { location: unknown }).location
  g.document = {
    body: {},
    documentElement: { dataset: {}, style: { setProperty() {}, fontSize: '' } },
    addEventListener() {},
    removeEventListener() {},
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0 (Macintosh)', language: 'zh-CN', languages: ['zh-CN'] },
    configurable: true,
  })
}

async function loadSettingsV2Bundle(): Promise<SettingsV2Bundle> {
  ensureDomStubs()
  const out = await build({
    stdin: {
      contents: `
        import * as React from 'react'
        export { React }
        export { renderToStaticMarkup } from 'react-dom/server'
        export { I18nProvider } from './src/lib/i18n.tsx'
        export {
          default as SettingsPage,
          DESKTOP_SETTINGS_GROUPS,
          PLUGIN_SEARCH_KEYWORDS,
          resolveSettingsBackToAppTarget,
        } from './src/pages/settings/index.tsx'
        export {
          setPluginsUiState,
          resetUiContributionsForTest,
          getUiContributionsSnapshot,
        } from './src/kernel/uiRegistry.ts'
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
    define: { 'import.meta.env': '{"DEV":true}' },
    banner: {
      js: `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`,
    },
    plugins: [
      {
        name: 'vite-shim',
        setup(api) {
          api.onResolve({ filter: /\.(css|svg|png|jpg|jpeg|webp|woff2?)$/ }, (args) => ({ path: args.path, namespace: 'empty-asset' }))
          api.onLoad({ filter: /.*/, namespace: 'empty-asset' }, () => ({ contents: 'export default ""', loader: 'js' }))
          api.onResolve({ filter: /\?raw$/ }, (args) => ({ path: args.path, namespace: 'raw-stub' }))
          api.onLoad({ filter: /.*/, namespace: 'raw-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
          api.onLoad({ filter: /src\/lib\/pagePreload\.ts$/ }, (args) => ({
            contents: readFileSync(args.path, 'utf8').replace(/import\.meta\.glob\([^)]*\)/g, '{}'),
            loader: 'ts',
          }))
          api.onLoad({ filter: /src\/lib\/i18n\.tsx$/ }, (args) => {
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
          api.onLoad({ filter: /src\/ui\/index\.tsx$/ }, (args) => ({
            contents: readFileSync(args.path, 'utf8').replace(
              /return createPortal\(([\s\S]*?),\s*document\.body\)/g,
              'return ($1)',
            ),
            loader: 'tsx',
          }))
          api.onLoad({ filter: /src\/lib\/store\.tsx$/ }, () => ({
            contents: `export const useOptionalStoreBox = () => null; export const useStore = () => ({ toast: () => {}, setCommandOpen: () => {}, devices: [], sources: [], agents: [], theme: 'light', accent: 'default', lang: 'zh', documentBodies: {}, setTheme: () => {}, setAccent: () => {}, setLang: () => {} })`,
            loader: 'js',
          }))
        },
      },
    ],
  })
  const code = out.outputFiles[0]!.text
  return (await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)) as SettingsV2Bundle
}

describe('Settings v2 Scheme C immersive space & hybrid layout', () => {
  test('rememberNonSettingsRoute tracks last workspace route and ignores settings self-transitions', () => {
    resetLastNonSettingsRouteForTest()
    assert.deepEqual(getLastNonSettingsRoute(), { page: 'chat' })

    rememberNonSettingsRoute('docs', 'projects/alpha/plan.md')
    assert.deepEqual(getLastNonSettingsRoute(), { page: 'docs', param: 'projects/alpha/plan.md' })

    rememberNonSettingsRoute('settings', 'devices')
    assert.deepEqual(getLastNonSettingsRoute(), { page: 'docs', param: 'projects/alpha/plan.md' })

    rememberNonSettingsRoute('p', 'community.literature/library')
    assert.deepEqual(getLastNonSettingsRoute(), { page: 'p', param: 'community.literature/library' })

    rememberNonSettingsRoute('plugins', 'anywhere.reports', '?tab=config')
    assert.deepEqual(getLastNonSettingsRoute(), { page: 'plugins', param: 'anywhere.reports', query: 'tab=config' })

    resetLastNonSettingsRouteForTest()
  })

  test('Shell enables full-screen immersive settings mode on desktop without double-sidebar nesting', () => {
    const shellSrc = readFileSync(resolve(webRoot, 'src/shell/Shell.tsx'), 'utf8')
    const shellCss = readFileSync(resolve(webRoot, 'src/styles/shell.css'), 'utf8')
    assert.match(shellSrc, /settingsImmersive\s*=\s*bp\s*!==\s*'phone'\s*&&\s*page\s*===\s*'settings'/)
    assert.match(shellSrc, /is-settings-immersive/)
    assert.match(shellSrc, /rememberNonSettingsRoute\(page,\s*param,\s*query\)/)
    assert.match(shellSrc, /if\s*\(settingsImmersive\)\s*return/)
    assert.match(shellCss, /\.app-compact\.is-settings-immersive\s*>\s*\.sidebar\s*\{\s*display:\s*none;\s*\}/)
  })

  test('Desktop Level-1 renders Scheme C Back-to-App, 3+1 calm groups, elevated canvas, and plugin workbench search keywords', async () => {
    const B = await loadSettingsV2Bundle()

    assert.equal(B.DESKTOP_SETTINGS_GROUPS.length, 3)
    assert.deepEqual(
      B.DESKTOP_SETTINGS_GROUPS.map((g) => g.id),
      ['core', 'devices_agents', 'data_system'],
    )
    assert.equal(B.DESKTOP_SETTINGS_GROUPS.flatMap((g) => [...g.items]).length, 12)

    assert.ok(B.PLUGIN_SEARCH_KEYWORDS['anywhere.sources']?.includes('飞书'))
    assert.ok(B.PLUGIN_SEARCH_KEYWORDS['community.literature']?.includes('引文'))
    assert.ok(B.PLUGIN_SEARCH_KEYWORDS['community.git-worktree']?.includes('worktree'))

    for (const lang of ['zh', 'en'] as const) {
      const html = B.renderToStaticMarkup(
        B.React.createElement(
          B.I18nProvider,
          { lang },
          B.React.createElement(B.SettingsPage, { param: 'devices', go: () => {} }),
        ),
      )
      assert.ok(html.includes('is-scheme-c'), 'Level-1 shell must carry Scheme C class')
      assert.ok(html.includes('data-testid="settings-back-to-app"'), 'Must render ← Back to App action')
      assert.ok(html.includes('class="settings-canvas"'), 'Must render elevated rounded right canvas')
      assert.ok(html.includes('data-testid="settings-group-core"'))
      assert.ok(html.includes('data-testid="settings-group-devices_agents"'))
      assert.ok(html.includes('data-testid="settings-group-data_system"'))
      assert.ok(html.includes('data-testid="settings-group-installed-plugins"'))
      assert.ok(html.includes('data-settings-guide="true"'), 'Footer must preserve feature guide entry')
      assert.ok(html.includes(lang === 'zh' ? '返回应用' : 'Back to app'))
    }
  })

  test('Review #1 regressions: Back-to-App query & disabled-plugin fallback (P2-1), onPluginMutated sync (P1-3), mobile search & duplicate-row cleanup (P1-4 & P1-5)', async () => {
    const B = await loadSettingsV2Bundle()

    // P2-1: resolveSettingsBackToAppTarget preserves query when target surface is active, and falls back to safe home when disabled
    B.resetUiContributionsForTest()
    try {
      const defaultSnap = B.getUiContributionsSnapshot()
      assert.deepEqual(
        B.resolveSettingsBackToAppTarget({ page: 'plugins', param: 'anywhere.docs', query: 'tab=config' }, defaultSnap),
        { page: 'plugins', param: 'anywhere.docs', query: 'tab=config' },
      )
      assert.deepEqual(
        B.resolveSettingsBackToAppTarget({ page: 'docs', param: 'notes/plan.md', query: 'rev=2' }, defaultSnap),
        { page: 'docs', param: 'notes/plan.md', query: 'rev=2' },
      )

      // Disable all plugins -> returning to #/docs/... or #/p/lit/library must gracefully degrade to chat
      B.setPluginsUiState({
        installedPluginIds: ['anywhere.docs'],
        enabledPluginIds: [],
        disabledPluginIds: ['anywhere.docs', 'anywhere.daily', 'anywhere.inbox', 'anywhere.sources', 'anywhere.reports'],
      })
      const disabledSnap = B.getUiContributionsSnapshot()
      assert.deepEqual(
        B.resolveSettingsBackToAppTarget({ page: 'docs', param: 'notes/plan.md', query: 'rev=2' }, disabledSnap),
        { page: 'chat' },
      )
      assert.deepEqual(
        B.resolveSettingsBackToAppTarget({ page: 'p', param: 'lit/library' }, disabledSnap),
        { page: 'chat' },
      )
    } finally {
      B.resetUiContributionsForTest()
    }

    // P1-3: Both SettingsPage and InstalledPluginsOverviewPanel subscribe to local onPluginMutated events
    const settingsSrc = readFileSync(resolve(webRoot, 'src/pages/settings/index.tsx'), 'utf8')
    const overviewSrc = readFileSync(resolve(webRoot, 'src/pages/settings/InstalledPluginsOverviewPanel.tsx'), 'utf8')
    assert.match(settingsSrc, /onPluginMutated\(pull\)/)
    assert.match(overviewSrc, /onPluginMutated\(\(\)\s*=>\s*\{\s*void\s+reload\(\)\s*\}\)/)

    // P1-4 CSS: Hide native WebKit search clear button so custom clear button never doubles up
    const settingsCss = readFileSync(resolve(webRoot, 'src/pages/settings/settings.css'), 'utf8')
    assert.match(settingsCss, /::-webkit-search-cancel-button/)

    // Switch viewport stub to phone (390x844) to test mobile More tab (P1-4 & P1-5)
    const g = globalThis as unknown as {
      window: {
        innerWidth: number
        innerHeight: number
        matchMedia: (q: string) => { matches: boolean; addEventListener(): void; removeEventListener(): void }
      }
    }
    const prevWidth = g.window.innerWidth
    const prevMatchMedia = g.window.matchMedia
    g.window.innerWidth = 390
    g.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    try {
      const mobileDefaultHtml = B.renderToStaticMarkup(
        B.React.createElement(
          B.I18nProvider,
          { lang: 'zh' },
          B.React.createElement(B.SettingsPage, { go: () => {} }),
        ),
      )
      assert.ok(mobileDefaultHtml.includes('data-testid="settings-mobile-search"'))
      // P1-5: Legacy duplicate `data-row="sources"` removed from upper quick-launch group while `plugin:anywhere.sources` remains
      assert.ok(!mobileDefaultHtml.includes('data-row="sources"'), 'Mobile More must not render duplicate legacy sources row')
      assert.ok(mobileDefaultHtml.includes('data-row="plugin:anywhere.sources"'), 'Mobile More must render Installed Plugins sources row')

      // P1-4: Mobile search reaches installed plugins ("飞书"), server ("中枢"), console ("队列"), and Plugin Store ("侧载")
      const searchFeishuHtml = B.renderToStaticMarkup(
        B.React.createElement(
          B.I18nProvider,
          { lang: 'zh' },
          B.React.createElement(B.SettingsPage, { go: () => {}, initialNavQuery: '飞书' }),
        ),
      )
      assert.ok(searchFeishuHtml.includes('data-row="plugin:anywhere.sources"'), 'Mobile search for 飞书 must match anywhere.sources plugin')

      const searchServerHtml = B.renderToStaticMarkup(
        B.React.createElement(
          B.I18nProvider,
          { lang: 'zh' },
          B.React.createElement(B.SettingsPage, { go: () => {}, initialNavQuery: '中枢' }),
        ),
      )
      assert.ok(searchServerHtml.includes('data-row="server"'), 'Mobile search must reach Hub/Server connection')

      const searchConsoleHtml = B.renderToStaticMarkup(
        B.React.createElement(
          B.I18nProvider,
          { lang: 'zh' },
          B.React.createElement(B.SettingsPage, { go: () => {}, initialNavQuery: '队列' }),
        ),
      )
      assert.ok(searchConsoleHtml.includes('data-row="console"'), 'Mobile search must reach Agent Console')

      const searchStoreHtml = B.renderToStaticMarkup(
        B.React.createElement(
          B.I18nProvider,
          { lang: 'zh' },
          B.React.createElement(B.SettingsPage, { go: () => {}, initialNavQuery: '侧载' }),
        ),
      )
      assert.ok(searchStoreHtml.includes('data-row="plugins-store"'), 'Mobile search must reach Plugin Store')
      assert.ok(searchStoreHtml.includes('data-row="plugins-overview"'), 'Mobile search must reach Installed Plugins Overview')
    } finally {
      g.window.innerWidth = prevWidth
      g.window.matchMedia = prevMatchMedia
    }
  })
})
