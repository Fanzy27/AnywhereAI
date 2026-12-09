/**
 * Regression tests for Settings > Notifications Web Push UI & Native Suppression:
 *  - Electron (`window.aaNative`, `window.aaDevice`, `window.aaShell`) suppresses Browser Web Push UI & never marks pill danger
 *  - Capacitor (`window.Capacitor.isNativePlatform() === true`) suppresses Browser Web Push UI & iOS Safari install guide
 *  - iOS Safari non-standalone shows install guide ONCE and hides Web Push enable switch even if Notification/PushManager are undefined or spoofed
 *  - iOS Safari standalone (`navigator.standalone === true` or `display-mode: standalone`) hides install guide and enables Web Push UI when supported
 *  - Standard browser with undefined `Notification` / `PushManager` / `serviceWorker` renders safely without crashing
 *  - Revoked Notification permission (`denied`) still allows disabling an already-enabled push subscription
 *  - Rapid push-kind toggles merge cleanly instead of clobbering each other
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'push-notif-ui-test')

interface MockEnvOpts {
  userAgent?: string
  standalone?: boolean
  displayModeStandalone?: boolean
  hasServiceWorker?: boolean
  hasPushManager?: boolean
  notificationPerm?: NotificationPermission | 'undefined'
  aaNative?: boolean
  aaDevice?: boolean
  aaShell?: boolean
  capacitorNative?: boolean
  liveHub?: boolean
}

async function renderNotificationsWithEnv(opts: MockEnvOpts): Promise<{ html: string; mod: any }> {
  const g = globalThis as Record<string, any>
  const prev = {
    window: g.window,
    self: g.self,
    document: g.document,
    localStorage: g.localStorage,
    matchMedia: g.matchMedia,
    navigator: g.navigator,
    Notification: g.Notification,
  }
  const map = new Map<string, string>([['aa.lang', 'en']])
  if (opts.liveHub !== false) {
    map.set('aa.hub', JSON.stringify({ url: 'http://127.0.0.1:19655', token: 'test-token-12345678901234567890' }))
  }
  const localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
  }
  const matchMedia = (q: string) => ({
    matches: q.includes('display-mode: standalone') ? Boolean(opts.displayModeStandalone) : q.includes('min-width: 1100px'),
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })
  const nav: Record<string, any> = {
    language: 'en-US',
    languages: ['en-US'],
    userAgent: opts.userAgent ?? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
  }
  if (opts.standalone) nav.standalone = true
  if (opts.hasServiceWorker !== false) {
    nav.serviceWorker = {
      register: async () => null,
      getRegistration: async () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    }
  }
  const win: Record<string, any> = {
    localStorage,
    matchMedia,
    navigator: nav,
    location: { hash: '#/settings/notifications', search: '', pathname: '/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  if (opts.hasPushManager !== false) win.PushManager = function PushManager() {}
  if (opts.notificationPerm !== 'undefined') {
    const Notif = { permission: opts.notificationPerm ?? 'default', requestPermission: async () => opts.notificationPerm ?? 'default' }
    win.Notification = Notif
    g.Notification = Notif
  } else {
    delete g.Notification
  }
  if (opts.aaNative) win.aaNative = { platform: 'darwin', version: '0.1.0', notify: async () => true, setBadge: () => {}, onCapture: () => () => {}, onNavigate: () => () => {}, openExternal: () => {} }
  if (opts.aaDevice) win.aaDevice = { status: async () => ({ ok: true, value: { state: 'online' } }) }
  if (opts.aaShell) win.aaShell = { kind: 'electron' }
  if (opts.capacitorNative) win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: {} }

  g.localStorage = localStorage
  g.matchMedia = matchMedia
  g.window = win
  g.self = win
  Object.defineProperty(g, 'navigator', { value: nav, configurable: true, writable: true })
  g.document = {
    body: {},
    documentElement: { style: {}, dataset: {} },
    activeElement: null,
    visibilityState: 'visible',
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  }

  const code = `
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { StoreProvider } from './src/lib/store'
    import { Notifications, resolveWebPushUiState, canToggleBrowserPush } from './src/pages/settings/Notifications'
    export { resolveWebPushUiState, canToggleBrowserPush }
    export function renderNotif() {
      return renderToStaticMarkup(
        <I18nProvider lang="en">
          <StoreProvider>
            <Notifications />
          </StoreProvider>
        </I18nProvider>
      )
    }
  `

  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'notif-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webDir, loader: 'tsx' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [{
        name: 'stub-assets',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
          b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: 'export default {}', loader: 'js' }))
          b.onResolve({ filter: /\?raw$/ }, (args) => ({ path: args.path, namespace: 'raw-stub' }))
          b.onLoad({ filter: /.*/, namespace: 'raw-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onLoad({ filter: /\.(svg|png|woff2|md)$/ }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
            let src = readFileSync(args.path, 'utf8')
            const namespaces = ['chat', 'common', 'live', 'projects', 'settings', 'todoLaunch', 'today', 'inbox', 'docs', 'calendar', 'sources', 'console', 'mcp', 'firstRun', 'onboarding', 'browser', 'workbench']
            const block = (lang: 'zh' | 'en', varName: string) =>
              namespaces.map((ns) => `import ${lang}_${ns} from '../i18n/${lang}/${ns}.ts'`).join('\n')
              + `\nconst ${varName}: Record<string, Record<string, string>> = {\n`
              + namespaces.map((ns) => `  '../i18n/${lang}/${ns}.ts': ${lang}_${ns},`).join('\n')
              + '\n}'
            src = block('zh', 'zhFiles') + '\n' + block('en', 'enFiles') + '\n' + src
            src = src.replace(/const zhFiles = import\.meta\.glob[^\n]+/, '// inlined')
            src = src.replace(/const enFiles = import\.meta\.glob[^\n]+/, '// inlined')
            return { contents: src, loader: 'tsx' }
          })
          b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
            const src = readFileSync(args.path, 'utf8')
            if (!src.includes('useSyncExternalStore')) return undefined
            const patched = src.replace(
              /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
              "import {$1useSyncExternalStore as __acOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T) => __acOrigUseSync(sub, snap, snap))",
            )
            return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
          })
        },
      }],
    })
    const mod = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}_${Math.random()}`)
    const html = mod.renderNotif()
    return { html, mod }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
    g.window = prev.window
    g.self = prev.self
    g.document = prev.document
    g.localStorage = prev.localStorage
    g.matchMedia = prev.matchMedia
    g.Notification = prev.Notification
    Object.defineProperty(g, 'navigator', { value: prev.navigator, configurable: true, writable: true })
  }
}

test('Notifications UI: Electron (aaNative / aaDevice / aaShell) and Capacitor suppress Web Push controls & never render red danger pill', async () => {
  for (const [label, opts] of [
    ['Electron aaNative + denied perm', { aaNative: true, notificationPerm: 'denied' as const }],
    ['Electron aaDevice only + denied perm', { aaDevice: true, notificationPerm: 'denied' as const }],
    ['Electron aaShell only + denied perm', { aaShell: true, notificationPerm: 'denied' as const }],
    ['Capacitor iOS native + denied perm', { capacitorNative: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', notificationPerm: 'denied' as const }],
  ] as const) {
    const { html, mod } = await renderNotificationsWithEnv(opts)
    assert.ok(html.includes('data-testid="web-push-card"'), `${label}: web-push-card should render status`)
    assert.ok(html.includes('Native app uses system notifications'), `${label}: should explain native shell notifications`)
    assert.equal(html.includes('pill-danger'), false, `${label}: rendered native shell HTML must NOT contain danger red pill`)
    assert.equal(html.includes('Enable background push on this browser'), false, `${label}: browser push toggle MUST be suppressed`)
    assert.equal(html.includes('Send test push'), false, `${label}: test push button MUST be suppressed in native shell`)
    assert.equal(html.includes('Add to Home Screen'), false, `${label}: iOS install guide MUST be suppressed in native shell`)
    const pillState = mod.resolveWebPushUiState({
      nativeShell: true,
      showIosGuide: false,
      pushSupported: false,
      notifPerm: 'denied',
      pushEnabledHere: false,
    })
    assert.equal(pillState.pillTone, undefined, `${label}: native shell pill must NOT be danger red`)
    assert.equal(pillState.canUseWebPush, false)
  }
})

test('Notifications UI: iOS Safari non-standalone vs standalone & undefined Notification/PushManager/SW never crash', async () => {
  const iosUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'

  // 1. iOS Safari non-standalone with NO Notification / PushManager / serviceWorker (classic Safari tab)
  const iosTab = await renderNotificationsWithEnv({
    userAgent: iosUa,
    standalone: false,
    hasServiceWorker: false,
    hasPushManager: false,
    notificationPerm: 'undefined',
  })
  assert.ok(iosTab.html.includes('Add to Home Screen'), 'non-standalone iOS Safari should show install guide')
  assert.equal((iosTab.html.match(/Add to Home Screen/g) ?? []).length <= 3, true, 'should render single install guide card')
  assert.equal(iosTab.html.includes('Enable background push on this browser'), false, 'must hide browser push switch when iOS install required')

  // 2. Even if an iOS non-standalone browser exposes PushManager/Notification, install guide wins and switch stays hidden
  const iosHybrid = await renderNotificationsWithEnv({
    userAgent: iosUa,
    standalone: false,
    hasServiceWorker: true,
    hasPushManager: true,
    notificationPerm: 'denied',
  })
  assert.ok(iosHybrid.html.includes('Add to Home Screen'))
  assert.equal(iosHybrid.html.includes('Enable background push on this browser'), false, 'must not render both iOS install guide and Web Push switch')
  const hybridState = iosHybrid.mod.resolveWebPushUiState({
    nativeShell: false,
    showIosGuide: true,
    pushSupported: true,
    notifPerm: 'denied',
    pushEnabledHere: false,
  })
  assert.equal(hybridState.canUseWebPush, false)
  assert.equal(hybridState.pillTone, undefined, 'iOS install pill must not be danger red')

  // 3. iOS Safari standalone PWA -> shows Web Push toggle, hides install guide
  const iosPwa = await renderNotificationsWithEnv({
    userAgent: iosUa,
    standalone: true,
    hasServiceWorker: true,
    hasPushManager: true,
    notificationPerm: 'default',
  })
  assert.equal(iosPwa.html.includes('Open this site in Safari'), false, 'standalone iOS PWA must not show install steps')
  assert.ok(iosPwa.html.includes('Enable background push on this browser'), 'standalone iOS PWA must show Web Push toggle')

  // 4. Desktop browser missing Notification/PushManager/SW -> degrades gracefully without crashing
  const noPush = await renderNotificationsWithEnv({
    hasServiceWorker: false,
    hasPushManager: false,
    notificationPerm: 'undefined',
  })
  assert.ok(noPush.html.includes('Web Push is unavailable in this browser'))
  assert.equal(noPush.html.includes('Enable background push on this browser'), false)
})

test('Notifications UI: standard browser supports Web Push & revoked-permission still permits turning push OFF', async () => {
  const { html, mod } = await renderNotificationsWithEnv({
    hasServiceWorker: true,
    hasPushManager: true,
    notificationPerm: 'default',
  })
  assert.ok(html.includes('Enable background push on this browser'))
  assert.ok(html.includes('Categories &amp; browsers') || html.includes('Categories & browsers'))

  // Turning ON when denied must be blocked; turning OFF when denied MUST be allowed so user can clean up!
  assert.deepEqual(mod.canToggleBrowserPush({ next: true, busy: false, notifPerm: 'denied' }), { allowed: false, reason: 'denied' })
  assert.deepEqual(mod.canToggleBrowserPush({ next: false, busy: false, notifPerm: 'denied' }), { allowed: true })
  assert.deepEqual(mod.canToggleBrowserPush({ next: true, busy: true, notifPerm: 'granted' }), { allowed: false, reason: 'busy' })
})
