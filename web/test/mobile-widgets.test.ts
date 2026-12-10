import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'mobile-widgets-test')

function setupDomGlobals(opts?: {
  storage?: Record<string, string>
  platform?: 'android' | 'ios' | 'web'
  capacitorPlugins?: Record<string, unknown>
}) {
  const map = new Map<string, string>(Object.entries(opts?.storage ?? {}))
  const listeners = new Map<string, Set<(ev: unknown) => void>>()
  const g = globalThis as Record<string, unknown>

  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
  }
  const win = {
    localStorage: storage,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    navigator: { language: 'zh-CN', languages: ['zh-CN'], userAgent: 'Mozilla/5.0' },
    location: { hash: '', search: '', pathname: '/', href: 'http://localhost/' },
    addEventListener: (type: string, cb: (ev: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(cb)
    },
    removeEventListener: (type: string, cb: (ev: unknown) => void) => {
      listeners.get(type)?.delete(cb)
    },
    dispatchEvent: (ev: { type?: string }) => {
      for (const cb of listeners.get(ev?.type ?? '') ?? []) cb(ev)
      return true
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Capacitor: opts?.platform && opts.platform !== 'web'
      ? {
          isNativePlatform: () => true,
          getPlatform: () => opts.platform,
          Plugins: opts.capacitorPlugins ?? {},
        }
      : undefined,
  }

  g.localStorage = storage
  g.window = win
  g.document = {
    documentElement: { dataset: {}, style: { setProperty: () => {} }, lang: 'zh-CN' },
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
    visibilityState: 'visible',
  }
  g.Event = class FakeEvent {
    type: string
    constructor(type: string) { this.type = type }
  }
  return { map, win }
}

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const loadInlineTsx = async <T = Record<string, unknown>>(code: string, opts?: Parameters<typeof setupDomGlobals>[0]): Promise<T> => {
  setupDomGlobals(opts)
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webDir, loader: 'tsx' },
      bundle: true,
      format: 'esm',
      outfile,
      platform: 'node',
      packages: 'external',
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [{
        name: 'ignore-assets',
        setup(b) {
          b.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' }))
          b.onResolve({ filter: /\.svg(\?raw)?$/ }, (args) => ({ path: args.path, namespace: 'svg-stub' }))
          b.onLoad({ filter: /.*/, namespace: 'svg-stub' }, () => ({ contents: 'export default "<svg></svg>"', loader: 'js' }))
          b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'md-stub' }))
          b.onLoad({ filter: /.*/, namespace: 'md-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
            let src = readFileSync(args.path, 'utf8')
            const namespaces = ['common', 'inbox', 'live', 'projects', 'settings', 'today']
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
              "import {$1useSyncExternalStore as __mwOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, _srv?: () => T) => __mwOrigUseSync(sub, snap, snap))",
            )
            return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
          })
        },
      }],
    })
    return await import(pathToFileURL(outfile).href) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('WidgetConfig normalization & persistence remembers user choices across reloads', async () => {
  const { map } = setupDomGlobals()
  const mod = await loadTs<typeof import('../src/lib/mobileWidgets.ts')>('../src/lib/mobileWidgets.ts')

  const initial = mod.loadWidgetConfig()
  assert.equal(initial.configured, false)
  assert.deepEqual(initial.enabledCategories, ['todos', 'inbox', 'schedule'])

  const saved = mod.saveWidgetConfig({
    configured: true,
    enabledCategories: ['todos', 'schedule'],
    defaultCategory: 'schedule',
    projectFilter: 'projects/alpha',
    projectFilterLabel: 'Alpha App',
    scheduleDays: 7,
    maxItems: 12,
    refreshIntervalMinutes: 15,
    includeOverdueTodos: false,
  })
  assert.equal(saved.configured, true)
  assert.deepEqual(saved.enabledCategories, ['todos', 'schedule'])
  assert.equal(saved.defaultCategory, 'schedule')
  assert.equal(saved.projectFilter, 'projects/alpha')
  assert.equal(saved.scheduleDays, 7)
  assert.equal(saved.maxItems, 12)
  assert.equal(saved.refreshIntervalMinutes, 15)
  assert.equal(saved.includeOverdueTodos, false)
  assert.ok(map.has('aa.mobileWidgets.v1'), 'config persisted to localStorage')

  // Invalid inputs sanitize cleanly (never allows 0 categories or bogus intervals)
  const sanitized = mod.normalizeWidgetConfig({
    enabledCategories: [],
    defaultCategory: 'bogus',
    scheduleDays: 99,
    maxItems: 999,
    refreshIntervalMinutes: 7,
  })
  assert.deepEqual(sanitized.enabledCategories, ['todos'])
  assert.equal(sanitized.defaultCategory, 'todos')
  assert.equal(sanitized.scheduleDays, 3)
  assert.equal(sanitized.maxItems, 8)
  assert.equal(sanitized.refreshIntervalMinutes, 30)
})

test('buildWidgetSnapshot filters by project, sorts overdue/prio/blocking/events, excludes sealed projects, never leaks token', async () => {
  setupDomGlobals()
  const mod = await loadTs<typeof import('../src/lib/mobileWidgets.ts')>('../src/lib/mobileWidgets.ts')

  const now = new Date('2026-12-02T10:30:00')
  const docs = [
    { id: 'p1', title: 'Alpha App', path: 'projects/alpha', type: 'project', zone: 'open', updatedAt: '2026-12-02', by: 'human' },
    { id: 'p2', title: 'Beta Lab', path: 'projects/beta', type: 'project', zone: 'open', updatedAt: '2026-12-02', by: 'human' },
    { id: 's1', title: 'Secret', path: 'sealed/private', type: 'project', zone: 'personal', updatedAt: '2026-12-02', by: 'human' },
  ] as any[]
  const documentBodies = {
    'projects/alpha': '---\ntype: project\n---\n# Alpha App\n',
    'projects/beta': '---\ntype: project\n---\n# Beta Lab\n',
    'sealed/private': '---\ntype: project\n---\n# Secret\n',
  }
  const todos = [
    { id: 't_done', text: 'Already done', done: true, by: 'human', due: '2026-12-01', project: 'Alpha App', projectPath: 'projects/alpha', doc: { path: 'projects/alpha', line: 1 } },
    { id: 't_over', text: 'Overdue alpha task', done: false, by: 'human', due: '2026-11-30', priority: 'low', project: 'Alpha App', projectPath: 'projects/alpha', doc: { path: 'projects/alpha', line: 2 } },
    { id: 't_today_hi', text: 'Urgent alpha task', done: false, by: 'agent', due: '2026-12-02', priority: 'high', project: 'Alpha App', projectPath: 'projects/alpha', doc: { path: 'projects/alpha', line: 3 } },
    { id: 't_today_lo', text: 'Minor alpha task', done: false, by: 'human', due: '2026-12-02', priority: 'low', project: 'Alpha App', projectPath: 'projects/alpha', doc: { path: 'projects/alpha', line: 4 } },
    { id: 't_beta', text: 'Beta task', done: false, by: 'human', due: '2026-12-01', priority: 'high', project: 'Beta Lab', projectPath: 'projects/beta', doc: { path: 'projects/beta', line: 2 } },
  ] as any[]
  const events = [
    { id: 'e_cancel', title: 'Cancelled sync', start: '2026-12-02T11:00:00', end: '2026-12-02T12:00:00', status: 'cancelled', by: 'human', project: 'Alpha App' },
    { id: 'e_ongoing', title: 'Alpha standup', start: '2026-12-02T10:00:00', end: '2026-12-02T11:00:00', status: 'confirmed', by: 'human', project: 'Alpha App', location: 'Room A' },
    { id: 'e_allday', title: 'Alpha release day', start: '2026-12-02T00:00:00', end: '2026-12-02T23:59:00', allDay: true, status: 'confirmed', by: 'human', project: 'Alpha App' },
    { id: 'e_far', title: 'Next month review', start: '2026-12-20T09:00:00', end: '2026-12-20T10:00:00', status: 'confirmed', by: 'human', project: 'Alpha App' },
    { id: 'e_beta', title: 'Beta sync', start: '2026-12-02T14:00:00', end: '2026-12-02T15:00:00', status: 'confirmed', by: 'human', project: 'Beta Lab' },
  ] as any[]
  const inbox = [
    { id: 'i_pend', kind: 'candidate', urgency: 'pending', title: 'Candidate note', why: 'From WeChat', createdAt: '2026-12-02T10:20:00Z' },
    { id: 'i_block', kind: 'approval', urgency: 'blocking', title: 'Run deploy script', why: 'Needs approval', createdAt: '2026-12-02T10:10:00Z' },
  ] as any[]

  const cfg = mod.normalizeWidgetConfig({
    configured: true,
    projectFilter: 'projects/alpha',
    projectFilterLabel: 'Alpha App',
    scheduleDays: 3,
    maxItems: 5,
    includeOverdueTodos: true,
  })

  const snap = mod.buildWidgetSnapshot({
    todos,
    events,
    inbox,
    docs,
    documentBodies,
    config: cfg,
    live: true,
    lang: 'zh',
    theme: 'dark',
    hubUrl: 'https://hub.example.com/base',
    now,
  })

  assert.equal(snap.mode, 'live')
  assert.equal(snap.hubOrigin, 'https://hub.example.com')
  assert.deepEqual(snap.projects.map((p) => p.path), ['projects/alpha', 'projects/beta'], 'sealed project excluded')
  assert.deepEqual(snap.todos.map((x) => x.id), ['t_over', 't_today_hi', 't_today_lo'], 'Alpha open todos sorted overdue -> due/prio')
  assert.equal(snap.todos[0]?.overdue, true)
  assert.equal(snap.todos[0]?.deepLink, 'anywhereai://open?page=today&param=board&todo=t_over')
  assert.equal(snap.todosTotalOpen, 3)

  assert.deepEqual(snap.events.map((e) => e.id), ['e_allday', 'e_ongoing'], 'all-day first, cancelled & out-of-window & Beta excluded')
  assert.equal(snap.events[1]?.ongoing, true)

  assert.deepEqual(snap.inbox.map((i) => i.id), ['i_block', 'i_pend'], 'blocking inbox item sorted first')
  assert.equal(snap.inboxBlockingCount, 1)
  assert.equal(snap.inboxTotalCount, 2)
  assert.equal(JSON.stringify(snap).includes('secret-token'), false)
})

test('resolveWidgetDeepLink validates allow-listed pages and rejects unsafe schemes', async () => {
  setupDomGlobals()
  const mod = await loadTs<typeof import('../src/lib/mobileWidgets.ts')>('../src/lib/mobileWidgets.ts')

  assert.equal(mod.resolveWidgetDeepLink('anywhereai://open?page=inbox'), '#/inbox')
  assert.equal(mod.resolveWidgetDeepLink('anywhereai://open?page=today&param=board&todo=t_over'), '#/today/board?todo=t_over')
  assert.equal(mod.resolveWidgetDeepLink('anywhereai://open?page=calendar&param=ev_1'), '#/calendar/ev_1')
  assert.equal(mod.resolveWidgetDeepLink('anywhereai://open?page=docs&param=projects%2Falpha%2Flog'), '#/docs/projects/alpha/log')
  assert.equal(mod.resolveWidgetDeepLink('anywhereai://open?page=settings&param=widgets'), '#/settings/widgets')
  assert.equal(mod.resolveWidgetDeepLink('anywhereai://open?page=evil'), null)
  assert.equal(mod.resolveWidgetDeepLink('javascript:alert(1)'), null)
  assert.equal(mod.resolveWidgetDeepLink('anywhereai://connect?code=abc'), null)
})

test('evaluateWidgetHealth surfaces unsupported system, permission denied, refresh failure, and empty states clearly', async () => {
  setupDomGlobals()
  const mod = await loadTs<typeof import('../src/lib/mobileWidgets.ts')>('../src/lib/mobileWidgets.ts')

  const baseSnap = mod.buildWidgetSnapshot({
    todos: [],
    events: [],
    inbox: [],
    docs: [],
    documentBodies: {},
    config: mod.DEFAULT_WIDGET_CONFIG,
    live: false,
    lang: 'zh',
    theme: 'system',
  })

  // 1. Web unsupported + disconnected
  const webHealth = mod.evaluateWidgetHealth({
    platform: 'web',
    live: false,
    status: mod.fallbackWidgetStatus(mod.DEFAULT_WIDGET_CONFIG),
    config: mod.DEFAULT_WIDGET_CONFIG,
    snapshot: baseSnap,
  })
  assert.ok(webHealth.diagnostics.some((d) => d.code === 'unsupported_platform'))
  assert.ok(webHealth.diagnostics.some((d) => d.code === 'disconnected'))
  assert.equal(webHealth.emptyByCategory.todos, 'disconnected')

  // 2. Android live + auth permission denied + background restricted + pin unsupported + project filtered empty
  const androidCfg = mod.normalizeWidgetConfig({ configured: true, projectFilter: 'projects/alpha', projectFilterLabel: 'Alpha' })
  const androidStatus = {
    ...mod.fallbackWidgetStatus(androidCfg),
    platform: 'android' as const,
    supported: true,
    bridgeAvailable: true,
    pinSupported: false,
    backgroundRestricted: true,
    lastErrorCode: 'E_UNAUTHENTICATED',
    lastErrorMessage: 'HTTP 401 Unauthorized',
  }
  const androidHealth = mod.evaluateWidgetHealth({
    platform: 'android',
    live: true,
    status: androidStatus,
    config: androidCfg,
    snapshot: { ...baseSnap, mode: 'live' },
  })
  assert.ok(androidHealth.diagnostics.some((d) => d.code === 'permission_auth_denied'))
  assert.ok(androidHealth.diagnostics.some((d) => d.code === 'permission_background_restricted'))
  assert.ok(androidHealth.diagnostics.some((d) => d.code === 'pin_unsupported'))
  assert.equal(androidHealth.emptyByCategory.todos, 'filtered_empty')
  assert.equal(androidHealth.emptyByCategory.inbox, 'empty')

  // 3. iOS App Group unavailable + network refresh failure
  const iosStatus = {
    ...mod.fallbackWidgetStatus(mod.DEFAULT_WIDGET_CONFIG),
    platform: 'ios' as const,
    supported: false,
    bridgeAvailable: true,
    appGroupAvailable: false,
    lastErrorCode: 'E_TIMEOUT',
    lastErrorMessage: 'Request timed out',
  }
  const iosHealth = mod.evaluateWidgetHealth({
    platform: 'ios',
    live: true,
    status: iosStatus,
    config: mod.DEFAULT_WIDGET_CONFIG,
    snapshot: { ...baseSnap, mode: 'live' },
  })
  assert.ok(iosHealth.diagnostics.some((d) => d.code === 'app_group_unavailable'))
  assert.ok(iosHealth.diagnostics.some((d) => d.code === 'refresh_failed'))
})

test('Capacitor AnywhereWidget bridge forwards status, sync, clear, refresh, and pin responses cleanly', async () => {
  const calls: string[] = []
  setupDomGlobals({
    platform: 'android',
    capacitorPlugins: {
      AnywhereWidget: {
        getStatus: async () => {
          calls.push('getStatus')
          return {
            platform: 'android',
            supported: true,
            pinSupported: true,
            pinnedCounts: { todos: 1, inbox: 0, schedule: 1, total: 2 },
            backgroundRestricted: false,
            ignoringBatteryOptimizations: true,
            hasCredentials: true,
            configured: true,
            lastSyncAt: 1733110000000,
            lastRefreshSource: 'background',
          }
        },
        syncSnapshot: async () => { calls.push('syncSnapshot'); return { ok: true, syncedAt: 1733110001000 } },
        clearCredentials: async () => { calls.push('clearCredentials'); return { ok: true } },
        refreshNow: async () => { calls.push('refreshNow'); return { ok: true, syncedAt: 1733110002000, counts: { todos: 3, inbox: 1, events: 2 } } },
        requestPinWidget: async ({ kind }: { kind: string }) => { calls.push(`pin:${kind}`); return { ok: true, status: 'requested' } },
        openAppSettings: async () => { calls.push('openAppSettings'); return { ok: true } },
      },
    },
  })

  const mod = await loadTs<typeof import('../src/lib/mobileWidgets.ts')>('../src/lib/mobileWidgets.ts')
  const st = await mod.getWidgetPlatformStatus(mod.DEFAULT_WIDGET_CONFIG)
  assert.equal(st.bridgeAvailable, true)
  assert.equal(st.pinnedCounts.total, 2)
  assert.equal(st.lastRefreshSource, 'background')

  const pin = await mod.requestPinAndroidWidget('todos')
  assert.equal(pin.ok, true)
  assert.equal(pin.status, 'requested')

  const ref = await mod.refreshWidgetNative()
  assert.equal(ref.ok, true)
  assert.equal(ref.counts?.todos, 3)

  const cleared = await mod.clearWidgetCredentials()
  assert.equal(cleared, true)
  assert.deepEqual(calls, ['getStatus', 'pin:todos', 'refreshNow', 'clearCredentials'])
})

test('WidgetsSettings renders first-time wizard before configuration and configured dashboard after saving (zero raw <select>)', async () => {
  const widgetSrc = readFileSync(resolve(webDir, 'src/pages/settings/Widgets.tsx'), 'utf8')
  assert.equal(/<select\b/.test(widgetSrc), false, 'Widgets.tsx must use SelectField instead of raw <select>')

  const uiUnset = await loadInlineTsx<{ render: () => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { StoreProvider } from './src/lib/store.tsx'
    import { WidgetsSettings } from './src/pages/settings/Widgets.tsx'
    export const render = () => renderToStaticMarkup(
      <StoreProvider>
        <WidgetsSettings go={() => {}} />
      </StoreProvider>
    )
  `, { storage: { 'aa.lang': 'zh' } })
  const wizardHtml = uiUnset.render()
  assert.ok(wizardHtml.includes('data-widget-view="wizard"'), 'first visit shows first-time widget setup wizard')
  assert.ok(wizardHtml.includes('首次配置桌面小组件'), 'wizard title rendered in zh')
  assert.ok(wizardHtml.includes('data-diag="unsupported_platform"'), 'unsupported platform banner shown in web runtime')
  assert.ok(wizardHtml.includes('data-diag="disconnected"'), 'disconnected banner shown in demo mode')

  const uiConfigured = await loadInlineTsx<{ render: () => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { StoreProvider } from './src/lib/store.tsx'
    import { WidgetsSettings } from './src/pages/settings/Widgets.tsx'
    export const render = () => renderToStaticMarkup(
      <StoreProvider>
        <WidgetsSettings go={() => {}} />
      </StoreProvider>
    )
  `, {
    storage: {
      'aa.lang': 'zh',
      'aa.mobileWidgets.v1': JSON.stringify({
        version: 1,
        configured: true,
        promptDismissed: true,
        enabledCategories: ['todos', 'inbox', 'schedule'],
        defaultCategory: 'todos',
        projectFilter: '',
        projectFilterLabel: '',
        scheduleDays: 3,
        maxItems: 8,
        refreshIntervalMinutes: 30,
        includeOverdueTodos: true,
      }),
    },
  })
  const cfgHtml = uiConfigured.render()
  assert.ok(cfgHtml.includes('data-widget-view="configured"'), 'configured visit shows management dashboard')
  assert.ok(cfgHtml.includes('同步状态与更新时机'), 'sync timing section rendered')
  assert.ok(cfgHtml.includes('实时小组件预览'), 'live widget preview rendered')
})
