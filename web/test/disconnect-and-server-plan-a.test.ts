import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'disconnect-plan-a-test')

const makeShimPlugin = (): Plugin => ({
  name: 'disconnect-plan-a-shims',
  setup(b) {
    b.onResolve({ filter: /\.(css|png|jpg|jpeg|webp|woff2?)$/ }, (args) => ({ path: args.path, namespace: 'empty-asset' }))
    b.onLoad({ filter: /.*/, namespace: 'empty-asset' }, () => ({ contents: 'export default ""', loader: 'js' }))
    b.onResolve({ filter: /^@xterm\// }, (args) => ({ path: args.path, namespace: 'empty-xterm' }))
    b.onLoad({ filter: /.*/, namespace: 'empty-xterm' }, () => ({
      contents: 'export class Terminal {}; export class FitAddon {}; export default {}',
      loader: 'js',
    }))
    b.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, (args) => ({ path: args.path, namespace: 'empty-pdfjs' }))
    b.onLoad({ filter: /.*/, namespace: 'empty-pdfjs' }, () => ({
      contents: 'export const GlobalWorkerOptions = {}; export const getDocument = () => ({ promise: Promise.reject(new Error("stub")) }); export class PDFDataRangeTransport {}; export class EventBus {}; export class PDFFindController {}; export class PDFLinkService {}; export class PDFViewer {}; export default {}',
      loader: 'js',
    }))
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
    // Allow React 19 renderToStaticMarkup to read live client snapshot cleanly.
    b.onLoad({ filter: /src\/.*\.(ts|tsx)$/ }, (args) => {
      if (/i18n\.tsx$|pagePreload\.ts$/.test(args.path)) return undefined
      const src = readFileSync(args.path, 'utf8')
      if (!src.includes('useSyncExternalStore')) return undefined
      const patched = src.replace(
        /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
        "import {$1useSyncExternalStore as __origSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T) => __origSync(sub, snap, snap))",
      )
      return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
    })
  },
})

const storage = new Map<string, string>()
const fakeStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => { storage.set(k, String(v)) },
  removeItem: (k: string) => { storage.delete(k) },
  clear: () => { storage.clear() },
  get length() { return storage.size },
  key: (i: number) => [...storage.keys()][i] ?? null,
}

function setupDom(opts: { desktop: boolean; phone?: boolean; hub?: { url: string; token: string } | null }) {
  storage.clear()
  if (opts.hub) storage.set('aa.hub', JSON.stringify(opts.hub))
  const g = globalThis as unknown as Record<string, unknown>
  const fakeWindow: Record<string, unknown> = {
    innerWidth: opts.phone ? 390 : 1280,
    location: { protocol: 'https:', origin: 'https://app.example.test', href: 'https://app.example.test/', hash: '', search: '' },
    localStorage: fakeStorage,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    matchMedia: (q: string) => {
      const w = opts.phone ? 390 : 1280
      const min = q.match(/min-width:\s*(\d+)px/)
      const max = q.match(/max-width:\s*(\d+)px/)
      const matches = Boolean(min || max) && (!min || w >= Number(min[1])) && (!max || w <= Number(max[1]))
      return {
        matches,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
      }
    },
    ...(opts.desktop
      ? {
          aaSetup: {
            status: async () => ({ ok: true, value: { sshKeys: [], sshHosts: [] } }),
            disconnect: async () => ({ ok: true, value: { disconnected: true } }),
            startLocal: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:8787', token: 't' } } }),
            connectRemote: async () => ({ ok: true, value: { hub: { url: 'https://hub.example.test', token: 't' } } }),
            joinRemote: async () => ({ ok: true, value: { hub: { url: 'https://hub.example.test', token: 't' }, deviceId: 'd1' } }),
            scanAgents: async () => ({ ok: true, value: [] }),
            configureModel: async () => ({ ok: true, value: { latencyMs: 10 } }),
            openAssistant: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:8787', token: 't' }, sessionId: 's1' } }),
            enableAgents: async () => ({ ok: true, value: {} }),
            disconnectAgent: async () => ({ ok: true, value: {} }),
            provisionServer: async () => ({ ok: true, value: { ok: true, url: 'https://hub.example.test', deviceCode: 'A', clientCode: 'B' } }),
          },
        }
      : {}),
  }
  g.window = fakeWindow
  g.self = fakeWindow
  g.location = fakeWindow.location
  g.localStorage = fakeStorage
  g.document = {
    compatMode: 'CSS1Compat',
    body: {},
    documentElement: { dataset: {}, style: { setProperty: () => {} } },
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: opts.phone ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' : 'Mozilla/5.0 (Macintosh)',
      language: 'zh-CN',
      languages: ['zh-CN'],
      onLine: true,
    },
    configurable: true,
  })
}

async function buildBundle(demoForce: boolean) {
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: {
        contents: `
          import React from 'react'
          import { renderToStaticMarkup } from 'react-dom/server'
          import { StoreProvider, useStore } from './src/lib/store'
          import { I18nProvider } from './src/lib/i18n'
          import { isDemoMode, isDemoOptIn, setHub, clearHub } from './src/lib/api/hub'
          import TodayPage from './src/pages/today'
          import InboxPage from './src/pages/inbox'
          import ChatPage from './src/pages/chat'
          import DocsPage from './src/pages/docs'
          import CalendarPage from './src/pages/calendar'
          import ConsolePage from './src/pages/console'
          import { Home as SettingsHome } from './src/pages/settings/Home'
          import { Server as SettingsServer } from './src/pages/settings/Server'
          import { useReminderCenter } from './src/features/notifications/useReminderCenter'

          export {
            React, renderToStaticMarkup, StoreProvider, useStore, I18nProvider,
            isDemoMode, isDemoOptIn, setHub, clearHub,
            TodayPage, InboxPage, ChatPage, DocsPage, CalendarPage, ConsolePage,
            SettingsHome, SettingsServer, useReminderCenter,
          }
        `,
        resolveDir: webRoot,
        loader: 'tsx',
      },
      bundle: true,
      format: 'esm',
      outfile,
      platform: 'node',
      jsx: 'automatic',
      logLevel: 'silent',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode'],
      define: { 'import.meta.env': demoForce ? '{"VITE_AA_DEMO":"force"}' : '{}' },
      plugins: [makeShimPlugin()],
    })
    return await import(pathToFileURL(outfile).href)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('Disconnected mode (no hub, no ?aa-demo) produces zero mock data in Store, ReminderCenter, and every server-backed page', async () => {
  setupDom({ desktop: true, hub: null })
  const mod = await buildBundle(false)
  assert.equal(mod.isDemoOptIn(), false)
  assert.equal(mod.isDemoMode(), false)

  let storeSnap: Record<string, unknown> = {}
  let reminderCount = -1
  function Probe() {
    const s = mod.useStore()
    const rc = mod.useReminderCenter({ enabled: true })
    storeSnap = {
      docs: s.docs.length,
      todos: s.todos.length,
      events: s.events.length,
      inbox: s.inbox.length,
      inboxTotal: s.inboxTotal,
      agents: s.agents.length,
      devices: s.devices.length,
      sessions: s.sessions.length,
      chat: s.chat.length,
      tasks: s.tasks.length,
      sources: s.sources.length,
    }
    reminderCount = rc.items.length
    return null
  }

  mod.renderToStaticMarkup(mod.React.createElement(mod.StoreProvider, null, mod.React.createElement(Probe)))
  assert.deepEqual(storeSnap, {
    docs: 0, todos: 0, events: 0, inbox: 0, inboxTotal: 0,
    agents: 0, devices: 0, sessions: 0, chat: 0, tasks: 0, sources: 0,
  })
  assert.equal(reminderCount, 0, 'ReminderCenter must produce 0 fake demo alerts when disconnected')

  const noopGo = () => {}
  const pages = [
    ['Today', mod.React.createElement(mod.TodayPage, { go: noopGo })],
    ['Inbox', mod.React.createElement(mod.InboxPage, { go: noopGo })],
    ['Chat', mod.React.createElement(mod.ChatPage, { go: noopGo })],
    ['Docs', mod.React.createElement(mod.DocsPage, { go: noopGo })],
    ['Calendar', mod.React.createElement(mod.CalendarPage, { go: noopGo })],
    ['Console', mod.React.createElement(mod.ConsolePage, { go: noopGo })],
    ['Console(embedded)', mod.React.createElement(mod.ConsolePage, { go: noopGo, embedded: true })],
    ['SettingsHome', mod.React.createElement(mod.SettingsHome, { go: noopGo })],
  ] as const

  const rawKeyRe = /\b(offline\.|live\.server\.)/
  for (const [name, el] of pages) {
    const html = mod.renderToStaticMarkup(
      mod.React.createElement(mod.StoreProvider, null, mod.React.createElement(mod.I18nProvider, { lang: 'zh' }, el)),
    )
    assert.ok(html.includes('data-offline-state="true"'), `${name} must render honest ServerRequiredState when disconnected`)
    assert.ok(html.includes('前往连接服务器'), `${name} must offer Connect Server CTA`)
    assert.ok(!rawKeyRe.test(html), `${name} must not leak raw i18n keys`)
  }
})

test('Explicit demo mode (VITE_AA_DEMO=force) continues to load demo fixtures without regression', async () => {
  setupDom({ desktop: false, hub: null })
  const mod = await buildBundle(true)
  assert.equal(mod.isDemoOptIn(), true)
  assert.equal(mod.isDemoMode(), true)

  let counts = { docs: 0, inbox: 0, agents: 0 }
  function Probe() {
    const s = mod.useStore()
    counts = { docs: s.docs.length, inbox: s.inbox.length, agents: s.agents.length }
    return null
  }
  mod.renderToStaticMarkup(mod.React.createElement(mod.StoreProvider, null, mod.React.createElement(Probe)))
  assert.ok(counts.docs > 0 && counts.inbox > 0 && counts.agents > 0, 'explicit demo opt-in still renders demo fixtures')
})

test('Settings > Server (Plan A) renders clean focused cards in disconnected & connected states across Desktop, Phone, zh & en with zero duplicate guides or stacked forms', async () => {
  setupDom({ desktop: true, hub: null })
  const mod = await buildBundle(false)
  const rawKeyRe = /\b(live\.server\.|first\.|serverGuide\.|offline\.)/

  // 1. Desktop disconnected (zh & en)
  for (const lang of ['zh', 'en'] as const) {
    setupDom({ desktop: true, hub: null })
    mod.clearHub()
    const html = mod.renderToStaticMarkup(
      mod.React.createElement(
        mod.StoreProvider,
        null,
        mod.React.createElement(mod.I18nProvider, { lang }, mod.React.createElement(mod.SettingsServer, { go: () => {} })),
      ),
    )
    assert.ok(!rawKeyRe.test(html), `Desktop disconnected (${lang}) must have zero raw i18n keys`)
    assert.ok(html.includes('data-server-action="connect"'), 'Disconnected Server shows Connect Existing card')
    assert.ok(html.includes('data-server-action="deploy"'), 'Desktop disconnected Server shows Deploy card')
    assert.ok(html.includes('data-server-action="local"'), 'Desktop disconnected Server shows Local Edition card')
    assert.ok(!html.includes('agent-setup-hero'), 'Must NOT force-expand nested AgentSetupChat hero inline')
    assert.ok(!html.includes('server-guide-tabs'), 'Must NOT render inline duplicate ServerSetupGuide blocks')
    assert.ok(!html.includes('id="hub-url"'), 'Must NOT stack raw manual URL inputs inline')
  }

  // 2. Phone disconnected hides desktop-only Deploy / Local cards and focuses on Scan/Code connect
  setupDom({ desktop: false, phone: true, hub: null })
  mod.clearHub()
  const phoneHtml = mod.renderToStaticMarkup(
    mod.React.createElement(
      mod.StoreProvider,
      null,
      mod.React.createElement(mod.I18nProvider, { lang: 'zh' }, mod.React.createElement(mod.SettingsServer, { go: () => {} })),
    ),
  )
  assert.ok(phoneHtml.includes('data-server-action="connect"'))
  assert.ok(phoneHtml.includes('扫码或粘贴连接码'))
  assert.ok(!phoneHtml.includes('data-server-action="deploy"'), 'Phone disconnected view hides Linux SSH deploy card')
  assert.ok(!phoneHtml.includes('data-server-action="local"'), 'Phone disconnected view hides desktop Local Edition card')

  // 3. Desktop connected shows status hero + atomic Switch Server entry without inline setup clutter
  setupDom({ desktop: true, hub: { url: 'https://hub.example.test', token: 'aat_connected_token_123456' } })
  mod.setHub({ url: 'https://hub.example.test', token: 'aat_connected_token_123456' })
  const connHtml = mod.renderToStaticMarkup(
    mod.React.createElement(
      mod.StoreProvider,
      null,
      mod.React.createElement(mod.I18nProvider, { lang: 'zh' }, mod.React.createElement(mod.SettingsServer, { go: () => {} })),
    ),
  )
  assert.ok(!rawKeyRe.test(connHtml), 'Connected Server must have zero raw i18n keys')
  assert.ok(connHtml.includes('https://hub.example.test'))
  assert.ok(connHtml.includes('data-server-action="switch"'), 'Connected Server offers atomic Switch Server card')
  assert.ok(connHtml.includes('断开连接'))
  assert.ok(!connHtml.includes('agent-setup-hero'), 'Connected Server has zero stacked setup forms')
  mod.clearHub()
})
