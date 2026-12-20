/**
 * Phase 1 (0.2.0) Frontend Open Base, Inspector Open Tab Registration, Injection Pill Helpers,
 * Microkernel `KernelWorkerRunsDrawer` Decoupling & `anywhere.reports` Settings Gating Tests.
 */
import { describe, test, beforeEach, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

type Bundle = {
  getUiContributionsSnapshot: typeof import('../src/kernel/uiRegistry.ts').getUiContributionsSnapshot
  isPluginEnabled: typeof import('../src/kernel/uiRegistry.ts').isPluginEnabled
  matchesInspectorTabContext: typeof import('../src/kernel/uiRegistry.ts').matchesInspectorTabContext
  registerInspectorTab: typeof import('../src/kernel/uiRegistry.ts').registerInspectorTab
  resetUiContributionsForTest: typeof import('../src/kernel/uiRegistry.ts').resetUiContributionsForTest
  setPluginsUiState: typeof import('../src/kernel/uiRegistry.ts').setPluginsUiState
  closeKernelWorkerDrawer: typeof import('../src/kernel/workerRuns.ts').closeKernelWorkerDrawer
  getKernelWorkerDrawerTarget: typeof import('../src/kernel/workerRuns.ts').getKernelWorkerDrawerTarget
  openKernelWorkerDrawer: typeof import('../src/kernel/workerRuns.ts').openKernelWorkerDrawer
  subscribeKernelWorkerDrawer: typeof import('../src/kernel/workerRuns.ts').subscribeKernelWorkerDrawer
  openWorkerDrawer: typeof import('../src/lib/api/reports.ts').openWorkerDrawer
  fetchSessionInjectionSummary: typeof import('../src/lib/api/plugins.ts').fetchSessionInjectionSummary
  fetchWidgetsSummary: typeof import('../src/lib/api/plugins.ts').fetchWidgetsSummary
  formatCompactTokens: typeof import('../src/lib/api/plugins.ts').formatCompactTokens
  reloadSessionTools: typeof import('../src/lib/api/plugins.ts').reloadSessionTools
  resolvePluginText: typeof import('../src/lib/api/plugins.ts').resolvePluginText
  setSessionPluginOverride: typeof import('../src/lib/api/plugins.ts').setSessionPluginOverride
  normalizeInspectorTab: typeof import('../src/features/inspector/panelSessionStore.ts').normalizeInspectorTab
  convertTabTo: typeof import('../src/features/inspector/workspaceTabs.ts').convertTabTo
  createInitialWorkspaceTabs: typeof import('../src/features/inspector/workspaceTabs.ts').createInitialWorkspaceTabs
  inspectorTabOf: typeof import('../src/features/inspector/workspaceTabs.ts').inspectorTabOf
  sanitizeWorkspaceTabs: typeof import('../src/features/inspector/workspaceTabs.ts').sanitizeWorkspaceTabs
  buildCommandItems: typeof import('../src/features/command/commandModel.ts').buildCommandItems
}

let B!: Bundle

async function loadBundle(): Promise<Bundle> {
  const out = await build({
    stdin: {
      contents: `
        export {
          getUiContributionsSnapshot,
          isPluginEnabled,
          matchesInspectorTabContext,
          registerInspectorTab,
          resetUiContributionsForTest,
          setPluginsUiState,
        } from './src/kernel/uiRegistry.ts'
        export {
          closeKernelWorkerDrawer,
          getKernelWorkerDrawerTarget,
          openKernelWorkerDrawer,
          subscribeKernelWorkerDrawer,
        } from './src/kernel/workerRuns.ts'
        export { openWorkerDrawer } from './src/lib/api/reports.ts'
        export {
          fetchSessionInjectionSummary,
          fetchWidgetsSummary,
          formatCompactTokens,
          reloadSessionTools,
          resolvePluginText,
          setSessionPluginOverride,
        } from './src/lib/api/plugins.ts'
        export { normalizeInspectorTab } from './src/features/inspector/panelSessionStore.ts'
        export {
          convertTabTo,
          createInitialWorkspaceTabs,
          inspectorTabOf,
          sanitizeWorkspaceTabs,
        } from './src/features/inspector/workspaceTabs.ts'
        export { buildCommandItems } from './src/features/command/commandModel.ts'
      `,
      resolveDir: webRoot,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    plugins: [
      {
        name: 'stub-react',
        setup(buildApi) {
          buildApi.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub-react' }))
          buildApi.onLoad({ filter: /.*/, namespace: 'stub-react' }, () => ({
            contents: [
              'export const useSyncExternalStore = (_sub, getSnap) => getSnap();',
              'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];',
              'export const useEffect = () => {};',
              'export const useCallback = (fn) => fn;',
              'export const useRef = (v) => ({ current: v });',
              'export const useMemo = (fn) => fn();',
              'export const useContext = () => ({});',
              'export const createContext = (v) => ({ Provider: () => null, _currentValue: v });',
              'export default {};',
            ].join('\n'),
            loader: 'js',
          }))
        },
      },
    ],
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<Bundle>
}

describe('Phase 1 Frontend Open Base & Microkernel UI', () => {
  before(async () => {
    B = await loadBundle()
  })

  beforeEach(() => {
    B.resetUiContributionsForTest()
    B.closeKernelWorkerDrawer()
  })

  test('UiContributionRegistry: registers, orders, context-filters & hides Inspector tabs when plugin disabled', () => {
    const Dummy = () => null
    const offB = B.registerInspectorTab({
      id: 'community.orca:diff',
      pluginId: 'community.orca',
      title: { zh: '改动与分支', en: 'Worktree & Diff' },
      order: 20,
      when: { surfaces: ['chat'], hasProject: true },
      render: Dummy,
    })
    const offA = B.registerInspectorTab({
      id: 'community.lit:citations',
      pluginId: 'community.lit',
      title: { zh: '引用文献', en: 'Citations' },
      order: 10,
      when: { surfaces: ['chat'] },
      render: Dummy,
    })

    // Third-party plugins are hidden until enabled by Hub
    assert.equal(B.getUiContributionsSnapshot().inspectorTabs.length, 0)

    B.setPluginsUiState({
      enabledPluginIds: ['anywhere.reports', 'community.orca', 'community.lit'],
      disabledPluginIds: [],
    })
    const tabs = B.getUiContributionsSnapshot().inspectorTabs
    assert.deepEqual(tabs.map((x) => x.id), ['community.lit:citations', 'community.orca:diff'])

    // Context matching
    assert.equal(B.matchesInspectorTabContext(tabs[1]!, { surface: 'chat', hasProject: true }), true)
    assert.equal(B.matchesInspectorTabContext(tabs[1]!, { surface: 'chat', hasProject: false }), false)
    assert.equal(B.matchesInspectorTabContext(tabs[1]!, { surface: 'inbox', hasProject: true }), false)

    // Disable `community.orca` -> its tab immediately disappears while `community.lit` remains
    B.setPluginsUiState({
      enabledPluginIds: ['anywhere.reports', 'community.lit'],
      disabledPluginIds: ['community.orca'],
    })
    assert.deepEqual(B.getUiContributionsSnapshot().inspectorTabs.map((x) => x.id), ['community.lit:citations'])

    offA()
    offB()
    assert.equal(B.getUiContributionsSnapshot().inspectorTabs.length, 0)
  })

  test('Inspector open tabs: normalizeInspectorTab, convertTabTo & sanitizeWorkspaceTabs preserve `plugin:*` tabs', () => {
    assert.equal(B.normalizeInspectorTab('plugin:community.lit:citations', ['files', 'terminal']), 'plugin:community.lit:citations')
    assert.equal(B.normalizeInspectorTab('unknown_tab', ['files', 'terminal']), 'files')

    const init = B.createInitialWorkspaceTabs({ sessionId: 'ses_ui_1' })
    const converted = B.convertTabTo(init, init.activeId, 'ses_ui_1', { kind: 'plugin', pluginTabId: 'community.lit:citations' })
    const active = converted.state.tabs.find((t) => t.id === converted.state.activeId)!
    assert.equal(active.kind, 'plugin')
    assert.equal(active.pluginTabId, 'community.lit:citations')
    assert.equal(B.inspectorTabOf(active), 'plugin:community.lit:citations')

    const restored = B.sanitizeWorkspaceTabs(converted.state, { sessionId: 'ses_ui_1', allowedTabs: ['files', 'terminal'] })
    assert.equal(restored.tabs[0]?.kind, 'plugin')
    assert.equal(restored.tabs[0]?.pluginTabId, 'community.lit:citations')
  })

  test('KernelWorkerRunsDrawer stays functional in microkernel even when anywhere.reports is disabled', () => {
    B.setPluginsUiState({
      enabledPluginIds: [],
      disabledPluginIds: ['anywhere.reports'],
    })
    assert.equal(B.isPluginEnabled('anywhere.reports'), false)

    const seen: Array<string | null> = []
    const unsub = B.subscribeKernelWorkerDrawer((target) => seen.push(target?.sessionId ?? null))

    // Generic plugin worker opens drawer directly
    B.openKernelWorkerDrawer('ses_worker_git_1', {
      title: 'PR Reviewer #42',
      tags: ['community.orca-git:reviewer'],
    })
    assert.equal(B.getKernelWorkerDrawerTarget()?.sessionId, 'ses_worker_git_1')
    assert.deepEqual(B.getKernelWorkerDrawerTarget()?.tags, ['community.orca-git:reviewer'])

    // Legacy `openWorkerDrawer` wrapper delegates seamlessly to kernel drawer
    B.openWorkerDrawer('ses_worker_rep_2', { title: 'Daily Digest' })
    assert.equal(B.getKernelWorkerDrawerTarget()?.sessionId, 'ses_worker_rep_2')

    B.closeKernelWorkerDrawer()
    assert.equal(B.getKernelWorkerDrawerTarget(), null)
    unsub()
    assert.deepEqual(seen, [null, 'ses_worker_git_1', 'ses_worker_rep_2', null])
  })

  test('Disabling anywhere.reports hides Settings > DailyDigest from CommandPalette', () => {
    const t = (k: string) => k
    const baseInput = {
      query: 'daily',
      scope: 'settings' as const,
      lang: 'en' as const,
      t,
      live: true,
      agents: [],
      sessions: [],
      projects: [],
      docs: [],
      todos: [],
      events: [],
      sources: [],
      theme: 'system' as const,
      recentDocPaths: [],
    }
    // Enabled -> `nav:settings:daily` present
    B.setPluginsUiState({ enabledPluginIds: ['anywhere.reports'], disabledPluginIds: [] })
    const withReports = B.buildCommandItems(baseInput)
    assert.equal(withReports.items.some((c) => c.id === 'nav:settings:daily'), true)

    // Disabled -> `nav:settings:daily` hidden cleanly!
    B.setPluginsUiState({ enabledPluginIds: [], disabledPluginIds: ['anywhere.reports'] })
    const withoutReports = B.buildCommandItems(baseInput)
    assert.equal(withoutReports.items.some((c) => c.id === 'nav:settings:daily'), false)
  })

  test('Plugin Injection Pill & Widgets Summary API client helpers', async () => {
    assert.equal(B.formatCompactTokens(0), '0')
    assert.equal(B.formatCompactTokens(850), '850')
    assert.equal(B.formatCompactTokens(1250), '1.3k')
    assert.equal(B.formatCompactTokens(14200), '14k')
    assert.equal(B.resolvePluginText({ zh: '中文', en: 'English' }, 'zh'), '中文')
    assert.equal(B.resolvePluginText({ zh: '中文', en: 'English' }, 'en'), 'English')

    const calls: Array<{ method: string; path: string; body?: unknown }> = []
    const mockClient = {
      async get<T>(path: string): Promise<T> {
        calls.push({ method: 'GET', path })
        return { ok: true } as T
      },
      async post<T>(path: string, body?: unknown): Promise<T> {
        calls.push({ method: 'POST', path, body })
        return { ok: true } as T
      },
      async patch<T>(path: string, body?: unknown): Promise<T> {
        calls.push({ method: 'PATCH', path, body })
        return { ok: true } as T
      },
    }

    await B.fetchSessionInjectionSummary('ses_1', mockClient)
    await B.setSessionPluginOverride('ses_1', 'community.demo', false, mockClient)
    await B.reloadSessionTools('ses_1', mockClient)
    await B.fetchWidgetsSummary({ widgets: ['kernel.sessions'], limit: 5 }, mockClient)

    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.path}`),
      [
        'GET /api/v1/sessions/ses_1/injection-summary',
        'PATCH /api/v1/sessions/ses_1/plugin-overrides',
        'POST /api/v1/sessions/ses_1/reload-tools',
        'GET /api/v1/widgets/summary',
      ],
    )
  })

  test('Adversarial UI guards: PluginInjectionPill hub/session race protection, WidgetWeeklyDigest & CommandPaletteBody plugin reactivity, and Inspector disabled tab fallback', () => {
    const pillSrc = readFileSync(resolve(webRoot, 'src/features/plugins/PluginInjectionPill.tsx'), 'utf8')
    assert.match(pillSrc, /\buseHub\(\)/, 'PluginInjectionPill must subscribe to useHub() to clear stale state on Hub switch')
    assert.match(pillSrc, /setBusyPluginId\(null\)/, 'PluginInjectionPill must reset busyPluginId on session/hub switch')
    assert.match(pillSrc, /setReloading\(false\)/, 'PluginInjectionPill must reset reloading on session/hub switch')
    // Both handleToggle and handleReload must bump reqIdRef and guard stale replies
    const toggleIdx = pillSrc.indexOf('const handleToggle')
    const reloadIdx = pillSrc.indexOf('const handleReload')
    const returnIdx = pillSrc.indexOf('return (', reloadIdx)
    const toggleBlock = pillSrc.slice(toggleIdx, reloadIdx)
    const reloadBlock = pillSrc.slice(reloadIdx, returnIdx)
    assert.match(toggleBlock, /reqId !== reqIdRef\.current/, 'handleToggle must discard stale responses after session/hub switch')
    assert.match(reloadBlock, /reqId !== reqIdRef\.current/, 'handleReload must discard stale responses after session/hub switch')

    const registrySrc = readFileSync(resolve(webRoot, 'src/kernel/uiRegistry.ts'), 'utf8')
    assert.match(registrySrc, /inFlightRefresh\.hubKey === hubKey/, 'refreshPluginsFromHub must not swallow refreshes when switching Hubs mid-flight')

    const widgetsSrc = readFileSync(resolve(webRoot, 'src/widgets/index.tsx'), 'utf8')
    const wdStart = widgetsSrc.indexOf('export function WidgetWeeklyDigest')
    const wdBlock = widgetsSrc.slice(wdStart, wdStart + 900)
    assert.match(wdBlock, /usePluginEnabled\('anywhere\.reports'\)/, 'WidgetWeeklyDigest must check anywhere.reports enabled state')
    assert.match(wdBlock, /if \(live && !reportsEnabled\) return null/, 'WidgetWeeklyDigest must hide cleanly when anywhere.reports is disabled')

    const cmdSrc = readFileSync(resolve(webRoot, 'src/features/command/CommandPaletteBody.tsx'), 'utf8')
    assert.match(cmdSrc, /useUiContributions\(\)/, 'CommandPaletteBody must subscribe to useUiContributions() so plugin toggles refresh commands')

    const inspectorSrc = readFileSync(resolve(webRoot, 'src/features/inspector/Inspector.tsx'), 'utf8')
    assert.match(inspectorSrc, /data-plugin-inspector-tab-disabled/, 'Inspector must render disabled fallback when an open plugin tab becomes disabled')
  })
})
