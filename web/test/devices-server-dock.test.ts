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
    b.onLoad({ filter: /src\/lib\/pagePreload\.ts$/ }, (args) => ({
      contents: readFileSync(args.path, 'utf8').replace(/import\.meta\.glob\([^)]*\)/g, '{}'),
      loader: 'ts',
    }))
    // Inline createPortal to render Overlay children directly during Node SSR tests
    b.onLoad({ filter: /src\/ui\/index\.tsx$/ }, (args) => ({
      contents: readFileSync(args.path, 'utf8').replace(
        /return createPortal\(([\s\S]*?),\s*document\.body\)/g,
        'return ($1)',
      ),
      loader: 'tsx',
    }))
    // Allow SSR renderToStaticMarkup to observe setHub()/clearHub() via getServerSnapshot
    b.onLoad({ filter: /src\/lib\/api\/hub\.ts$/ }, (args) => ({
      contents: readFileSync(args.path, 'utf8').replace(
        'useSyncExternalStore(subscribe, getHub, () => null)',
        'useSyncExternalStore(subscribe, getHub, getHub)',
      ),
      loader: 'ts',
    }))
    b.onLoad({ filter: /src\/lib\/store\.tsx$/ }, () => ({
      contents: `
        import { buildMock } from '../data/mock'
        let currentLang = 'zh'
        export const __setTestLang = (l) => { currentLang = l }
        export const useOptionalStoreBox = () => null
        export const useStore = () => {
          const m = buildMock(currentLang)
          return {
            lang: currentLang,
            setLang: (l) => { currentLang = l },
            theme: 'light',
            setTheme: () => {},
            accent: 'ink',
            setAccent: () => {},
            toast: () => {},
            setCommandOpen: () => {},
            devices: m.devices,
            agents: m.agents,
            sources: m.sources,
            todos: m.todos,
            events: m.events,
            inbox: m.inbox,
            docs: m.docs,
            documentBodies: {},
          }
        }
      `,
      loader: 'js',
    }))
  },
})

const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

function ensureDomStubs(opts: { desktop?: boolean; width?: number } = {}) {
  const { desktop = false, width = 1280 } = opts
  const g = globalThis as unknown as Record<string, unknown>
  const storage = new Map<string, string>()
  g.localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, String(v)) },
    removeItem: (k: string) => { storage.delete(k) },
    clear: () => { storage.clear() },
  }
  const fakeWindow = {
    innerWidth: width,
    location: { protocol: 'https:', origin: 'https://app.example.test', href: 'https://app.example.test/?aa-demo', search: '?aa-demo', hash: '' },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    matchMedia: (q: string) => ({
      matches: q.includes('max-width: 719px')
        ? width <= 719
        : q.includes('min-width: 1100px')
          ? width >= 1100
          : q.includes('min-width: 720px')
            ? width >= 720
            : false,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }),
    ...(desktop
      ? {
          aaSetup: {
            status: async () => ({ ok: true, value: { mode: 'local', deviceId: 'dv_mac', agents: [] } }),
            startLocal: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:8787', token: 't' } } }),
            scanAgents: async () => ({ ok: true, value: [] }),
            enableAgents: async () => ({ ok: true, value: {} }),
            disconnectAgent: async () => ({ ok: true, value: {} }),
          },
          aaRemote: {
            list: async () => ({ ok: true, value: [] }),
          },
        }
      : {}),
  }
  g.window = fakeWindow
  g.location = fakeWindow.location
  g.document = {
    body: {},
    documentElement: { dataset: {}, style: { setProperty: () => {}, fontSize: '' } },
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0 (Macintosh)', language: 'zh-CN', languages: ['zh-CN'] },
    configurable: true,
  })
}

let cachedBundle: Promise<any> | null = null
function loadBundle() {
  if (!cachedBundle) cachedBundle = _loadBundle()
  return cachedBundle
}
async function _loadBundle() {
  ensureDomStubs({ desktop: false, width: 1280 })
  const out = await build({
    stdin: {
      contents: `
        import React from 'react'
        import { renderToStaticMarkup } from 'react-dom/server'
        import { __setTestLang } from './src/lib/store'
        import { I18nProvider } from './src/lib/i18n'
        import { clearHub, setHub } from './src/lib/api'
        import { migrateStarterSteps, setPrefs } from './src/pages/settings/prefs'
        import {
          DevicesAgentsModal,
          buildDeviceWorkAgentGroups,
          extractInstallCommand,
          INSTALLABLE_WORK_AGENTS,
        } from './src/features/devices/DevicesAgentsModal'
        import { ServerModeDock, detectServerDockMode } from './src/features/devices/ServerModeDock'
        import SettingsPage, {
          COMMON_SETTINGS_IDS,
          ADVANCED_SETTINGS_IDS,
          DESKTOP_SETTINGS_GROUPS,
          filterSettingsSections,
          isAdvancedSettingsSection,
        } from './src/pages/settings/index'
        export {
          React,
          renderToStaticMarkup,
          __setTestLang,
          I18nProvider,
          clearHub,
          setHub,
          migrateStarterSteps,
          setPrefs,
          DevicesAgentsModal,
          buildDeviceWorkAgentGroups,
          extractInstallCommand,
          INSTALLABLE_WORK_AGENTS,
          ServerModeDock,
          detectServerDockMode,
          SettingsPage,
          COMMON_SETTINGS_IDS,
          ADVANCED_SETTINGS_IDS,
          DESKTOP_SETTINGS_GROUPS,
          filterSettingsSections,
          isAdvancedSettingsSection,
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
    define: { 'import.meta.env': '{"DEV":true}' },
    banner: { js: cjsBanner },
    plugins: [makeViteShimPlugin()],
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64'))
}

test('prefs.migrateStarterSteps preserves legacy chat/project/source and accepts new todo/dispatch flags', async () => {
  const mod = await loadBundle()

  assert.deepEqual(mod.migrateStarterSteps(undefined), {})
  assert.deepEqual(mod.migrateStarterSteps(null), {})
  assert.deepEqual(
    mod.migrateStarterSteps({ chat: true, project: true, source: false }),
    { chat: true, project: true },
  )
  assert.deepEqual(
    mod.migrateStarterSteps({ chat: true, todo: true, dispatch: true, project: true, source: true, extra: true }),
    { chat: true, todo: true, dispatch: true, project: true, source: true },
  )
})

test('detectServerDockMode distinguishes Local Mode (demo/loopback/local) from Remote 7x24 Mode (including Electron proxy)', async () => {
  const mod = await loadBundle()

  // Demo mode & disconnected default to Local Mode upgrade card
  assert.equal(mod.detectServerDockMode({ hub: null, isDemo: true }).kind, 'local')
  assert.equal(mod.detectServerDockMode({ hub: null, isDemo: false }).kind, 'local')

  // Local loopback hub
  assert.equal(
    mod.detectServerDockMode({
      hub: { url: 'http://127.0.0.1:8787', token: 't' },
      setupMode: 'local',
      desktopMode: 'local',
      isDesktop: true,
    }).kind,
    'local',
  )

  // Electron desktop connected to a remote server via local loopback gateway proxy
  const deskRemote = mod.detectServerDockMode({
    hub: { url: 'http://127.0.0.1:54321', token: 't' },
    setupMode: 'remote',
    desktopMode: 'remote',
    desktopServerUrl: 'https://hub.example.com',
    isDesktop: true,
  })
  assert.equal(deskRemote.kind, 'remote')
  assert.equal(deskRemote.hostLabel, 'hub.example.com')

  // Web browser connected directly to remote HTTPS server
  const webRemote = mod.detectServerDockMode({
    hub: { url: 'https://ai.example.org', token: 't' },
    isDesktop: false,
  })
  assert.equal(webRemote.kind, 'remote')
  assert.equal(webRemote.hostLabel, 'ai.example.org')
})

test('ServerModeDock renders cleanly in Local Mode and Remote Mode in zh & en with zero raw keys', async () => {
  const mod = await loadBundle()
  const rawKeyPattern = /\b(serverDock\.|devicesModal\.|settings\.group\.)/

  for (const lang of ['zh', 'en'] as const) {
    mod.__setTestLang(lang)

    // Local / Demo mode (unopened default -> expanded 3-line card)
    ensureDomStubs({ desktop: false, width: 1280 })
    mod.setPrefs({ serverDockSeen: false })
    mod.clearHub()
    const localHtml = mod.renderToStaticMarkup(
      mod.React.createElement(
        mod.I18nProvider,
        { lang },
        mod.React.createElement(mod.ServerModeDock, { go: () => {} }),
      ),
    )
    assert.ok(!rawKeyPattern.test(localHtml), `Untranslated key in Local ServerModeDock (${lang})`)
    assert.ok(localHtml.includes('data-testid="server-mode-dock"'))
    assert.ok(localHtml.includes('data-mode="local"'))
    assert.ok(localHtml.includes('data-dock-compact="false"'))
    assert.ok(localHtml.includes(lang === 'zh' ? '本地版' : 'Local Edition'))
    assert.ok(localHtml.includes(lang === 'zh' ? '推荐部署' : 'Recommended'))
    assert.ok(localHtml.includes(lang === 'zh' ? '部署 7×24 服务器版' : 'Deploy 24/7 Server'))

    // Local mode after user has opened the overlay once -> Variant B compact 1-line card
    mod.setPrefs({ serverDockSeen: true })
    const compactHtml = mod.renderToStaticMarkup(
      mod.React.createElement(
        mod.I18nProvider,
        { lang },
        mod.React.createElement(mod.ServerModeDock, { go: () => {} }),
      ),
    )
    assert.ok(!rawKeyPattern.test(compactHtml), `Untranslated key in Compact Local ServerModeDock (${lang})`)
    assert.ok(compactHtml.includes('data-testid="server-mode-dock"'))
    assert.ok(compactHtml.includes('data-mode="local"'))
    assert.ok(compactHtml.includes('data-dock-compact="true"'))
    assert.ok(compactHtml.includes('is-local-compact'))
    assert.ok(compactHtml.includes(lang === 'zh' ? '本地版' : 'Local Edition'))
    assert.ok(compactHtml.includes(lang === 'zh' ? '部署 7×24' : 'Deploy 24/7'))
    assert.equal(compactHtml.includes('server-dock-pill'), false, 'Compact card omits expanded badge pill')
    assert.equal(compactHtml.includes('server-dock-sub'), false, 'Compact card omits expanded subtitle line')
    mod.setPrefs({ serverDockSeen: false })

    // Remote 7x24 mode
    mod.setHub({ url: 'https://hub.example.com', token: 'tok_remote_123' })
    const remoteHtml = mod.renderToStaticMarkup(
      mod.React.createElement(
        mod.I18nProvider,
        { lang },
        mod.React.createElement(mod.ServerModeDock, { go: () => {} }),
      ),
    )
    assert.ok(!rawKeyPattern.test(remoteHtml), `Untranslated key in Remote ServerModeDock (${lang})`)
    assert.ok(remoteHtml.includes('data-mode="remote"'))
    assert.ok(remoteHtml.includes(lang === 'zh' ? '7×24 服务器版' : '24/7 Server Edition'))
    assert.ok(remoteHtml.includes('hub.example.com'))
  }
  mod.clearHub()
})

test('DevicesAgentsModal groups Work Agents by computer/SSH device, filters bots/internals, and renders list & add tabs cleanly', async () => {
  const mod = await loadBundle()

  const grouped = mod.buildDeviceWorkAgentGroups({
    devices: [
      { id: 'dev_monitor_internal', name: 'Monitor Bot Internal', platform: 'linux', state: 'online', active: false, lastSeen: '', tools: [] },
      { id: 'dv_gpu', name: 'GPU-Box', platform: 'linux', state: 'online', active: false, lastSeen: '', tools: [] },
      { id: 'dv_mac', name: 'My Mac', platform: 'macos', state: 'online', active: true, lastSeen: '', tools: [] },
      { id: 'dv_ios', name: 'iPhone', platform: 'ios', state: 'intermittent', active: false, lastSeen: '', tools: [] },
    ],
    agents: [
      { id: 'ag_chief', name: 'Chief', role: 'super', kind: 'super', deviceId: null, state: 'idle', model: '', tokensToday: 0, docScope: { read: '', write: '' } },
      { id: 'dv_mac:claude', name: 'Claude Code', role: 'cli', kind: 'cli', deviceId: 'dv_mac', state: 'idle', model: '', tokensToday: 0, docScope: { read: '', write: '' } },
      { id: 'dv_gpu:codex', name: 'Codex', role: 'cli', kind: 'cli', deviceId: 'dv_gpu', state: 'blocked', needsLogin: true, loginHint: 'codex login', model: '', tokensToday: 0, docScope: { read: '', write: '' } },
    ],
    relays: [
      { id: 'r1', displayName: 'GPU-Box', host: 'gpu.lab', user: 'ubuntu', agents: ['codex'], autoConnect: true, deviceId: 'dv_gpu', state: 'online' },
    ],
    localDeviceId: 'dv_mac',
  })

  assert.equal(grouped.computers.length, 2)
  assert.equal(grouped.computers[0].device.id, 'dv_mac', 'Local device must sort first')
  assert.equal(grouped.computers[0].isLocal, true)
  assert.equal(grouped.computers[1].device.id, 'dv_gpu')
  assert.equal(grouped.computers[1].isSshRelay, true)
  assert.equal(grouped.computers[1].sshLabel, 'ubuntu@gpu.lab')
  assert.equal(grouped.mobiles.length, 1)
  assert.equal(grouped.mobiles[0].id, 'dv_ios')
  assert.equal(grouped.totalWorkAgents, 2)

  assert.equal(mod.extractInstallCommand('Run `npm i -g @openai/codex` to install'), 'npm i -g @openai/codex')
  assert.equal(mod.extractInstallCommand(undefined, 'claude'), 'npm install -g @anthropic-ai/claude-code')

  // Render closed -> null
  ensureDomStubs({ desktop: false, width: 1280 })
  mod.clearHub()
  const closedHtml = mod.renderToStaticMarkup(
    mod.React.createElement(
      mod.I18nProvider,
      { lang: 'zh' },
      mod.React.createElement(mod.DevicesAgentsModal, { open: false, onClose: () => {} }),
    ),
  )
  assert.equal(closedHtml, '')

  // Render open in both list and add tabs across zh and en
  const rawKeyPattern = /\b(devicesModal\.|serverDock\.)/
  for (const lang of ['zh', 'en'] as const) {
    mod.__setTestLang(lang)
    const listHtml = mod.renderToStaticMarkup(
      mod.React.createElement(
        mod.I18nProvider,
        { lang },
        mod.React.createElement(mod.DevicesAgentsModal, { open: true, initialTab: 'list', onClose: () => {}, onLaunchAgent: () => {} }),
      ),
    )
    assert.ok(!rawKeyPattern.test(listHtml), `Untranslated key in DevicesAgentsModal list (${lang})`)
    assert.ok(listHtml.includes('data-testid="devices-modal-tab-list"'))
    assert.ok(listHtml.includes('Claude Code'))
    assert.ok(listHtml.includes(lang === 'zh' ? '打开对话' : 'Open chat'))

    const addHtml = mod.renderToStaticMarkup(
      mod.React.createElement(
        mod.I18nProvider,
        { lang },
        mod.React.createElement(mod.DevicesAgentsModal, { open: true, initialTab: 'add', onClose: () => {} }),
      ),
    )
    assert.ok(!rawKeyPattern.test(addHtml), `Untranslated key in DevicesAgentsModal add (${lang})`)
    assert.ok(addHtml.includes('data-testid="devices-modal-tab-add"'))
    assert.ok(addHtml.includes('data-add-card="ssh"'))
    assert.ok(addHtml.includes('data-add-card="computer"'))
    assert.ok(addHtml.includes('data-add-card="mobile"'))
  }
})

test('Desktop Settings renders clean ux-demo 2-group nav (Core System Settings + Installed Plugins Config) without duplicate plugin entries or mobile-only widgets', async () => {
  const mod = await loadBundle()

  assert.deepEqual(mod.COMMON_SETTINGS_IDS, ['devices', 'agents', 'server', 'notifications', 'appearance'])
  assert.equal(mod.ADVANCED_SETTINGS_IDS.length, 12)
  const combined = new Set([...mod.COMMON_SETTINGS_IDS, ...mod.ADVANCED_SETTINGS_IDS])
  assert.equal(combined.size, 17, 'Common + Advanced legacy exports must still cover all 17 settings sections')

  for (const id of mod.COMMON_SETTINGS_IDS) {
    assert.equal(mod.isAdvancedSettingsSection(id), false)
  }
  for (const id of mod.ADVANCED_SETTINGS_IDS) {
    assert.equal(mod.isAdvancedSettingsSection(id), true)
  }

  const desktopIds = mod.DESKTOP_SETTINGS_GROUPS.flatMap((g: { items: readonly string[] }) => [...g.items])
  assert.equal(desktopIds.length, 12, 'Desktop Core System Settings covers 12 system sections (excludes duplicate plugin entries & mobile-only widgets)')
  assert.ok(!desktopIds.includes('widgets'), 'Desktop nav hides mobile-only widgets item')
  for (const dup of ['plugins', 'sources', 'daily', 'home']) {
    assert.ok(!desktopIds.includes(dup), `Desktop Core System Settings must not duplicate plugin entry "${dup}"`)
  }
  assert.ok(desktopIds.includes('mcp') && desktopIds.includes('autonomy') && desktopIds.includes('data') && desktopIds.includes('about'))

  ensureDomStubs({ desktop: false, width: 1280 })
  mod.clearHub()
  for (const lang of ['zh', 'en'] as const) {
    mod.__setTestLang(lang)

    const html = mod.renderToStaticMarkup(
      mod.React.createElement(
        mod.I18nProvider,
        { lang },
        mod.React.createElement(mod.SettingsPage, { param: 'appearance', go: () => {} }),
      ),
    )
    assert.ok(html.includes('data-testid="settings-nav-search"'), 'Desktop settings nav must render search box')
    assert.ok(html.includes('data-testid="settings-group-core"'), 'Desktop settings nav must render Core System Settings group')
    assert.ok(html.includes('data-testid="settings-group-installed-plugins"'), 'Desktop settings nav must render Installed Plugins Config group')
    assert.ok(html.includes('data-testid="settings-nav-plugins-overview"'), 'Installed Plugins group must include All Plugins Overview')
    assert.ok(html.includes('data-settings-sec="mcp"'), 'MCP must be directly visible without accordion')
    assert.ok(html.includes('data-settings-sec="about"'), 'About must be directly visible without accordion')
    assert.ok(!html.includes('data-settings-sec="widgets"'), 'Mobile-only widgets must not leak into desktop nav')
    assert.ok(!html.includes('data-settings-sec="plugins"'), 'Duplicate Plugins Marketplace entry must not appear in Core System Settings')
    assert.ok(!html.includes('data-settings-sec="sources"'), 'Duplicate Sources entry must not appear in Core System Settings')
    assert.ok(!html.includes('data-settings-sec="daily"'), 'Duplicate Daily Digest entry must not appear in Core System Settings')
    assert.ok(!html.includes('data-settings-sec="home"'), 'Duplicate Home entry must not appear in Core System Settings')

    // Deep-linking directly to widgets still renders cleanly even though hidden from desktop nav
    const widgetsHtml = mod.renderToStaticMarkup(
      mod.React.createElement(
        mod.I18nProvider,
        { lang },
        mod.React.createElement(mod.SettingsPage, { param: 'widgets', go: () => {} }),
      ),
    )
    assert.ok(widgetsHtml.includes('id="settings-title"'))
  }
})
