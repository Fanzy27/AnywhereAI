/**
 * Phase 4 (0.2.0) Frontend Adaptive Collapse & Dynamic ChiefStarterPrompts Verification Suite:
 *  - All 5 official plugins (`anywhere.reports`, `anywhere.sources`, `anywhere.inbox`, `anywhere.daily`,
 *    `anywhere.docs`) default enabled and can be dynamically disabled/re-enabled.
 *  - Empty `#/today` auto-hide (`hasActiveTodayWidgets() === false`) & smooth redirect (`resolveAdaptiveFallbackRoute`)
 *    for `#/today`, `#/calendar`, `#/docs`, `#/inbox`, `#/sources` -> `#/chat`, with automatic recovery when ANY
 *    Today-widget plugin is re-enabled!
 *  - Mobile bottom tab bar (`phoneTabsFor`, `phoneTabOf`) adaptively collapses to core `['chat']` (+ `'more'`).
 *  - Dynamic `ChiefStarterPrompts`: renders 4 cards when official plugins are enabled, drops to pure microkernel
 *    cards (`dispatch`, `project`, `0/2`) with ZERO domain-leakage regex matches when all 5 official plugins are
 *    disabled, and renders custom plugin `ui.starterPrompts` dynamically!
 *  - Command Palette (`buildCommandItems`) hides all disabled plugin nav/actions/docs/todos/events/sources.
 *  - Wikilinks (`linkifyDocRefs`) degrade `[[path]]` doc refs to plain inline code when `!docsEnabled` while
 *    keeping kernel `[[session:...]]` & `[[worker:...]]` links clickable.
 *  - Static structural invariants: `NeedsYouDrawer` remains permanent in `Shell.tsx`, `App.tsx` wires
 *    `resolveAdaptiveFallbackRoute`, and `ProjectModal.tsx` surfaces the `vault_only -> read_only` lock notice.
 */
import { describe, test, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'plugin-phase4-ui-test')

const ALL_FIVE_OFFICIAL = [
  'anywhere.reports',
  'anywhere.sources',
  'anywhere.inbox',
  'anywhere.daily',
  'anywhere.docs',
] as const

type Bundle = {
  getUiContributionsSnapshot: typeof import('../src/kernel/uiRegistry.ts').getUiContributionsSnapshot
  setPluginsUiState: typeof import('../src/kernel/uiRegistry.ts').setPluginsUiState
  resetUiContributionsForTest: typeof import('../src/kernel/uiRegistry.ts').resetUiContributionsForTest
  isPluginEnabled: typeof import('../src/kernel/uiRegistry.ts').isPluginEnabled
  hasActiveTodayWidgets: typeof import('../src/kernel/uiRegistry.ts').hasActiveTodayWidgets
  resolveAdaptiveFallbackRoute: typeof import('../src/kernel/uiRegistry.ts').resolveAdaptiveFallbackRoute
  registerStarterPrompt: typeof import('../src/kernel/uiRegistry.ts').registerStarterPrompt
  phoneTabsFor: typeof import('../src/shell/phone.ts').phoneTabsFor
  phoneTabOf: typeof import('../src/shell/phone.ts').phoneTabOf
  buildCommandItems: typeof import('../src/features/command/commandModel.ts').buildCommandItems
  linkifyDocRefs: typeof import('../src/features/chat/wikilinks.ts').linkifyDocRefs
  encodeInternalMarkdownLinks: typeof import('../src/features/chat/wikilinks.ts').encodeInternalMarkdownLinks
  computeChiefStarterProgress: typeof import('../src/features/chat/ChiefStarterPrompts.tsx').computeChiefStarterProgress
  normalizeStarterPromptRoute: typeof import('../src/features/chat/ChiefStarterPrompts.tsx').normalizeStarterPromptRoute
  projectBoundaryDenyKey: typeof import('../src/lib/api/projects.ts').projectBoundaryDenyKey
  mapProjectView: typeof import('../src/lib/api/mappers.ts').mapProjectView
  renderChiefStartersHtml: (lang: 'zh' | 'en') => string
}

let B!: Bundle

async function loadBundle(): Promise<Bundle> {
  const g = globalThis as Record<string, unknown>
  const storageMap = new Map<string, string>()
  const fakeStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)) },
    removeItem: (k: string) => { storageMap.delete(k) },
    clear: () => { storageMap.clear() },
    get length() { return storageMap.size },
    key: (i: number) => [...storageMap.keys()][i] ?? null,
  }
  const matchMedia = () => ({
    matches: true,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })
  g.localStorage = fakeStorage
  g.matchMedia = matchMedia
  const nav = { language: 'zh-CN', languages: ['zh-CN'] }
  if (!g.navigator) g.navigator = nav
  g.window = {
    localStorage: fakeStorage,
    matchMedia,
    navigator: nav,
    location: { hash: '#/chat', search: '', pathname: '/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  g.document = {
    body: {},
    activeElement: null,
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  }

  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: {
        contents: `
          import React from 'react'
          import { renderToStaticMarkup } from 'react-dom/server'
          import { ChiefStarterPrompts, computeChiefStarterProgress, normalizeStarterPromptRoute } from './src/features/chat/ChiefStarterPrompts.tsx'
          import { StoreProvider } from './src/lib/store.tsx'
          import { I18nProvider } from './src/lib/i18n.tsx'
          import { setPrefs } from './src/kernel/prefs.ts'

          export {
            getUiContributionsSnapshot,
            setPluginsUiState,
            resetUiContributionsForTest,
            isPluginEnabled,
            hasActiveTodayWidgets,
            resolveAdaptiveFallbackRoute,
            registerStarterPrompt,
          } from './src/kernel/uiRegistry.ts'
          export { phoneTabsFor, phoneTabOf } from './src/shell/phone.ts'
          export { buildCommandItems } from './src/features/command/commandModel.ts'
          export { linkifyDocRefs, encodeInternalMarkdownLinks } from './src/features/chat/wikilinks.ts'
          export { projectBoundaryDenyKey } from './src/lib/api/projects.ts'
          export { mapProjectView } from './src/lib/api/mappers.ts'
          export { computeChiefStarterProgress, normalizeStarterPromptRoute }

          export function renderChiefStartersHtml(lang) {
            setPrefs({ guideDone: false, starterSteps: {} })
            const noop = () => {}
            return renderToStaticMarkup(
              React.createElement(
                StoreProvider,
                null,
                React.createElement(
                  I18nProvider,
                  { lang },
                  React.createElement(ChiefStarterPrompts, {
                    agents: [{ id: 'd1:claude', name: 'Claude Code', kind: 'cli', state: 'idle', deviceId: 'd1', runtime: 'claude' }],
                    devices: [{ id: 'd1', name: 'MacBook', state: 'online' }],
                    hasProjects: false,
                    onPrefillPrompt: noop,
                    onCreateProject: noop,
                    onOpenDevicesModal: noop,
                  }),
                ),
              ),
            )
          }
        `,
        resolveDir: webRoot,
        loader: 'tsx',
      },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /^@xterm\// }, (args) => ({ path: args.path, namespace: 'stub-xterm' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-xterm' }, () => ({ contents: 'export class Terminal {}; export default {}', loader: 'js' }))
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg></svg>"', loader: 'js' }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'firstRun', 'live', 'onboarding', 'projects', 'settings', 'todoLaunch', 'workbench']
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
                "import {$1useSyncExternalStore as __p4OrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __p4OrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`) as Bundle
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

describe('0.2.0 Phase 4: Adaptive frontend collapse, dynamic ChiefStarterPrompts & zero domain leakage', () => {
  before(async () => {
    B = await loadBundle()
  })

  beforeEach(() => {
    B.resetUiContributionsForTest()
  })

  test('empty #/today auto-hides & smoothly redirects to #/chat when all 5 official plugins are disabled, and auto-recovers on re-enable', () => {
    // Default (demo / all enabled)
    for (const pid of ALL_FIVE_OFFICIAL) {
      assert.equal(B.isPluginEnabled(pid), true, `${pid} should be enabled by default`)
    }
    assert.equal(B.hasActiveTodayWidgets(), true)
    assert.equal(B.resolveAdaptiveFallbackRoute('today'), null)
    assert.equal(B.resolveAdaptiveFallbackRoute('docs'), null)

    // Disable ALL 5 official plugins
    B.setPluginsUiState({
      enabledPluginIds: [],
      disabledPluginIds: [...ALL_FIVE_OFFICIAL],
      serverManifest: null,
    })

    assert.equal(B.hasActiveTodayWidgets(), false)
    assert.equal(B.resolveAdaptiveFallbackRoute('today'), 'chat')
    assert.equal(B.resolveAdaptiveFallbackRoute('calendar'), 'chat')
    assert.equal(B.resolveAdaptiveFallbackRoute('docs'), 'chat')
    assert.equal(B.resolveAdaptiveFallbackRoute('inbox'), 'chat')
    assert.equal(B.resolveAdaptiveFallbackRoute('sources'), 'chat')
    // Core routes never redirect
    assert.equal(B.resolveAdaptiveFallbackRoute('chat'), null)
    assert.equal(B.resolveAdaptiveFallbackRoute('settings'), null)

    // Re-enabling ANY plugin providing a Today widget restores #/today immediately
    B.setPluginsUiState({
      enabledPluginIds: ['anywhere.reports'],
      disabledPluginIds: ['anywhere.sources', 'anywhere.inbox', 'anywhere.daily', 'anywhere.docs'],
      serverManifest: {
        enabledPluginIds: ['anywhere.reports'],
        disabledPluginIds: ['anywhere.sources', 'anywhere.inbox', 'anywhere.daily', 'anywhere.docs'],
        settingsSections: [],
        inspectorTabs: [],
        homeWidgets: [{ pluginId: 'anywhere.reports', id: 'weekly_digest', title: 'Weekly Digest', defaultSize: 'wide' }],
      },
    })
    assert.equal(B.hasActiveTodayWidgets(), true)
    assert.equal(B.resolveAdaptiveFallbackRoute('today'), null)
    // Calendar & docs remain redirected because daily/docs are still disabled
    assert.equal(B.resolveAdaptiveFallbackRoute('calendar'), 'chat')
    assert.equal(B.resolveAdaptiveFallbackRoute('docs'), 'chat')

    // Even with all 5 official plugins disabled, a third-party homeWidget plugin keeps #/today alive
    B.setPluginsUiState({
      enabledPluginIds: ['community.weather'],
      disabledPluginIds: [...ALL_FIVE_OFFICIAL],
      serverManifest: {
        enabledPluginIds: ['community.weather'],
        disabledPluginIds: [...ALL_FIVE_OFFICIAL],
        settingsSections: [],
        inspectorTabs: [],
        homeWidgets: [{ pluginId: 'community.weather', id: 'forecast', title: 'Weather', defaultSize: 'compact' }],
      },
    })
    assert.equal(B.hasActiveTodayWidgets(), true)
    assert.equal(B.resolveAdaptiveFallbackRoute('today'), null)
  })

  test('mobile bottom tab bar collapses cleanly to core ["chat"] when all plugins are disabled', () => {
    assert.deepEqual(B.phoneTabsFor('roster', { hasToday: true, inboxEnabled: true }), ['today', 'inbox', 'chat'])
    assert.deepEqual(B.phoneTabsFor('direct', { hasToday: true, inboxEnabled: true }), ['chat', 'inbox', 'today'])

    // All plugins disabled -> only core chat tab (+ "more" rendered by Shell)
    assert.deepEqual(B.phoneTabsFor('roster', { hasToday: false, inboxEnabled: false }), ['chat'])
    assert.deepEqual(B.phoneTabsFor('direct', { hasToday: false, inboxEnabled: false }), ['chat'])
    assert.equal(B.phoneTabOf('chat', 'roster', { hasToday: false, inboxEnabled: false }), 'chat')
    assert.equal(B.phoneTabOf('today', 'roster', { hasToday: false, inboxEnabled: false }), 'more')
    assert.equal(B.phoneTabOf('settings', 'roster', { hasToday: false, inboxEnabled: false }), 'more')
  })

  test('ChiefStarterPrompts renders 4 cards by default and collapses to 2 pure microkernel cards with ZERO domain leakage when all 5 plugins are disabled', () => {
    // 1) All 5 enabled -> 4 cards (todo, dispatch, source, project)
    const fullHtml = B.renderChiefStartersHtml('zh')
    assert.ok(fullHtml.includes('data-starter-card="todo"'))
    assert.ok(fullHtml.includes('data-starter-card="dispatch"'))
    assert.ok(fullHtml.includes('data-starter-card="source"'))
    assert.ok(fullHtml.includes('data-starter-card="project"'))
    assert.ok(fullHtml.includes('0/4'))

    // 2) All 5 disabled -> ONLY pure microkernel cards (`dispatch`, `project`), 0/2, ZERO domain terms!
    B.setPluginsUiState({
      enabledPluginIds: [],
      disabledPluginIds: [...ALL_FIVE_OFFICIAL],
      serverManifest: null,
    })
    const zhKernelHtml = B.renderChiefStartersHtml('zh')
    const enKernelHtml = B.renderChiefStartersHtml('en')

    assert.ok(!zhKernelHtml.includes('data-starter-card="todo"'))
    assert.ok(!zhKernelHtml.includes('data-starter-card="source"'))
    assert.ok(zhKernelHtml.includes('data-starter-card="dispatch"'))
    assert.ok(zhKernelHtml.includes('data-starter-card="project"'))
    assert.ok(zhKernelHtml.includes('0/2'))

    // Strict zero-domain-leak regex across both ZH and EN renders
    const FORBIDDEN_ZH = /待办|日程|收件箱|信息源|日报|Vault|文档库/
    const FORBIDDEN_EN = /\b(to-?do|schedule|inbox|digest|vault|rss)\b/i
    assert.doesNotMatch(zhKernelHtml, FORBIDDEN_ZH, `ZH ChiefStarterPrompts leaked domain terms: ${zhKernelHtml}`)
    assert.doesNotMatch(enKernelHtml, FORBIDDEN_EN, `EN ChiefStarterPrompts leaked domain terms: ${enKernelHtml}`)

    // 3) Dynamic third-party plugin starter prompt renders when enabled and disappears when disabled
    const unregister = B.registerStarterPrompt({
      pluginId: 'community.git-worktree',
      id: 'worktree',
      title: { zh: '新建隔离分支', en: 'Open isolated worktree' },
      subtitle: { zh: '在独立 Worktree 中开发', en: 'Develop in a dedicated worktree' },
      promptText: { zh: '帮我新建一个隔离工作树', en: 'Create a git worktree' },
      order: 60,
    })
    B.setPluginsUiState({
      enabledPluginIds: ['community.git-worktree'],
      disabledPluginIds: [...ALL_FIVE_OFFICIAL],
      serverManifest: null,
    })
    const withCustomHtml = B.renderChiefStartersHtml('zh')
    assert.ok(withCustomHtml.includes('data-starter-card="community.git-worktree:worktree"'))
    assert.ok(withCustomHtml.includes('新建隔离分支'))
    unregister()
  })

  test('commandModel hides all disabled plugin nav/actions/docs/todos/events/sources while preserving core chat/settings/sessions', () => {
    B.setPluginsUiState({
      enabledPluginIds: [],
      disabledPluginIds: [...ALL_FIVE_OFFICIAL],
      serverManifest: null,
    })
    const res = B.buildCommandItems({
      query: '',
      scope: 'all',
      lang: 'en',
      t: (k) => k,
      live: true,
      docs: [{ path: 'notes/a', title: 'Alpha Doc', type: 'note', zone: 'open' }],
      documentBodies: { 'notes/a': '# Alpha' },
      sessions: [{ id: 'ses_1', agentId: 'chief', title: 'Core Chat', state: 'idle', lastAt: '2026-12-21T00:00:00Z', unread: 0, kind: 'normal' } as never],
      agents: [],
      projects: [],
      todos: [{ id: 'td_1', text: 'Buy milk', done: false }],
      events: [{ id: 'ev_1', title: 'Standup', start: '2026-12-21T10:00:00Z', end: '2026-12-21T10:30:00Z', status: 'confirmed' }],
      sources: [{ id: 'src_1', name: 'Gmail', kind: 'email', state: 'ok' } as never],
      resolvedTheme: 'light',
    })
    const ids = new Set(res.items.map((i) => i.id))
    assert.equal(ids.has('nav:today'), false)
    assert.equal(ids.has('nav:calendar'), false)
    assert.equal(ids.has('nav:docs'), false)
    assert.equal(ids.has('nav:inbox'), false)
    assert.equal(ids.has('nav:sources'), false)
    assert.equal(ids.has('action:today-journal'), false)
    assert.equal(ids.has('action:sync-calendars'), false)
    assert.equal(ids.has('action:capture'), false, 'Quick Capture must hide when both daily and docs are disabled')
    assert.equal(ids.has('nav:settings:home'), false, 'Settings > Home must hide when Today has no active widgets')
    assert.equal(ids.has('doc:notes/a'), false)
    // Core items remain intact
    assert.equal(ids.has('nav:chat'), true)
    assert.equal(ids.has('nav:settings'), true)
    assert.equal(ids.has('action:new-chat'), true)
    assert.equal(ids.has('session:ses_1'), true)
  })

  test('linkifyDocRefs & encodeInternalMarkdownLinks degrade docs safely with backtick escaping, and ProjectView maps read_only floor', () => {
    const input = 'Check [[notes/plan|Plan]] and [[session:ses_99|Run]] and [[worker:ses_w1|Worker]]'
    const enabledOut = B.linkifyDocRefs(input, { docsEnabled: true })
    assert.ok(enabledOut.includes('[Plan](#/docs/notes/plan)'))
    assert.ok(enabledOut.includes('[Run](#/session/ses_99)'))
    assert.ok(enabledOut.includes('[Worker](#/worker-session/ses_w1)'))

    const disabledOut = B.linkifyDocRefs(input, { docsEnabled: false })
    assert.ok(!disabledOut.includes('#/docs/'), 'must not emit dead #/docs link when anywhere.docs is disabled')
    assert.ok(disabledOut.includes('`Plan`'))
    assert.ok(disabledOut.includes('[Run](#/session/ses_99)'))
    assert.ok(disabledOut.includes('[Worker](#/worker-session/ses_w1)'))

    // Backtick breakout protection in wikilink label
    const breakout = B.linkifyDocRefs('[[notes/a|foo`bar]]', { docsEnabled: false })
    assert.equal(breakout, '``foo`bar``')

    // Explicit markdown `#/docs/` link degrades to inline code when docsEnabled=false
    const explicitDoc = B.encodeInternalMarkdownLinks('Open [Plan](#/docs/notes/plan) and [Run](#/session/ses_99)', { docsEnabled: false })
    assert.ok(!explicitDoc.includes('aa-doc:'), 'must not produce clickable aa-doc: when docsEnabled=false')
    assert.ok(explicitDoc.includes('`Plan`'))
    assert.ok(explicitDoc.includes('(aa-session:ses_99)'))

    // Starter prompt navigate route validation
    assert.equal(B.normalizeStarterPromptRoute('#/chat/ses_1'), '#/chat/ses_1')
    assert.equal(B.normalizeStarterPromptRoute('/settings/mcp'), '#/settings/mcp')
    assert.equal(B.normalizeStarterPromptRoute('javascript:alert(1)'), null)
    assert.equal(B.normalizeStarterPromptRoute('//evil.example/x'), null)

    // ProjectView preserves effectiveCodeWritePolicy and projectBoundaryDenyKey supports read_only
    const mapped = B.mapProjectView({
      id: 'prj_1',
      name: 'Strict',
      slug: 'strict',
      deviceId: 'd1',
      rootPath: '/repo',
      codeWritePolicy: 'vault_only',
      effectiveCodeWritePolicy: 'read_only',
    })
    assert.equal(mapped?.effectiveCodeWritePolicy, 'read_only')
    assert.equal(B.projectBoundaryDenyKey('read_only'), 'projects.inspector.boundaryDeny.read_only')
  })

  test('Shell keeps NeedsYouDrawer permanent, App wires adaptive redirects, and ProjectModal enforces vault_only read_only lock', () => {
    const shellSrc = readFileSync(resolve(webRoot, 'src/shell/Shell.tsx'), 'utf8')
    assert.ok(shellSrc.includes('<NeedsYouDrawer go={go} />'), 'NeedsYouDrawer must remain permanent in Shell TopStrip')
    assert.ok(shellSrc.includes('useHasActiveTodayWidgets()'), 'Shell must hide Today based on useHasActiveTodayWidgets')
    assert.ok(shellSrc.includes("usePluginEnabled('anywhere.docs')"), 'Shell must gate Docs nav on anywhere.docs')

    const appSrc = readFileSync(resolve(webRoot, 'src/App.tsx'), 'utf8')
    assert.ok(appSrc.includes('resolveAdaptiveFallbackRoute'), 'App must redirect disabled plugin routes smoothly')

    const modalSrc = readFileSync(resolve(webRoot, 'src/features/chat/ProjectModal.tsx'), 'utf8')
    assert.ok(modalSrc.includes('vault-only-readonly-banner'), 'ProjectModal must show read_only security floor notice for vault_only projects when Docs is disabled')
  })
})
