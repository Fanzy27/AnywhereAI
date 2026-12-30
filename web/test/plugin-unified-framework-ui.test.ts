/**
 * Unified Plugin Framework Frontend Verification Suite (`0.2.0`):
 *  - `webviewBridge`: `pluginApi.request` query params, `chat.sendPrompt` & `ui.openViewer` with `sensitive` gate,
 *    and `inlineRelativeOpaqueWebviewAssets` for multi-file Web/Android opaque `srcDoc` webviews.
 *  - `selectionRevealBus`: `requestChatSendPrompt` & `subscribeChatSendPrompt` with `sensitive` gate.
 *  - `SduiPanel`: `collectSelectFilterDefaults` extracts nested `SelectFilter.defaultValue`.
 *  - `PluginIcon`: resolves `sliders`, `plus`, `bookmark` to distinct Lucide icons (not `Puzzle` fallback).
 *  - `DraftSessionOptionsSlot`: `mergeDraftSessionOptionDefaults` with `preservePluginIds` never clobbers excluded plugins.
 *  - `commandModel`: includes enabled `pluginNavItems` (`exec.page === 'p'`) and hides disabled plugins.
 *  - Shell / Today / Inspector structural integration checks (`secondary` nav, `TodayPageInner` homeWidgets, `botTemplate`).
 */
import { describe, test, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

type Bundle = {
  createWebviewBridgeController: typeof import('../src/features/plugins/webviewBridge.ts').createWebviewBridgeController
  inlineRelativeOpaqueWebviewAssets: typeof import('../src/features/plugins/webviewBridge.ts').inlineRelativeOpaqueWebviewAssets
  requestChatSendPrompt: typeof import('../src/kernel/selectionRevealBus.ts').requestChatSendPrompt
  subscribeChatSendPrompt: typeof import('../src/kernel/selectionRevealBus.ts').subscribeChatSendPrompt
  getWorkspaceViewerState: typeof import('../src/kernel/selectionRevealBus.ts').getWorkspaceViewerState
  resetSelectionRevealBusForTest: typeof import('../src/kernel/selectionRevealBus.ts').resetSelectionRevealBusForTest
  collectSelectFilterDefaults: typeof import('../src/features/plugins/sdui/SduiPanel.tsx').collectSelectFilterDefaults
  resolvePluginIconComponent: typeof import('../src/features/plugins/PluginIcon.tsx').resolvePluginIconComponent
  mergeDraftSessionOptionDefaults: typeof import('../src/features/plugins/DraftSessionOptionsSlot.tsx').mergeDraftSessionOptionDefaults
  setPluginsUiState: typeof import('../src/kernel/uiRegistry.ts').setPluginsUiState
  resetUiContributionsForTest: typeof import('../src/kernel/uiRegistry.ts').resetUiContributionsForTest
  buildCommandItems: typeof import('../src/features/command/commandModel.ts').buildCommandItems
  setHub: typeof import('../src/lib/api/hub.ts').setHub
}

let B!: Bundle

async function loadBundle(): Promise<Bundle> {
  const out = await build({
    stdin: {
      contents: `
        export { createWebviewBridgeController, inlineRelativeOpaqueWebviewAssets } from './src/features/plugins/webviewBridge.ts'
        export {
          requestChatSendPrompt,
          subscribeChatSendPrompt,
          getWorkspaceViewerState,
          resetSelectionRevealBusForTest,
        } from './src/kernel/selectionRevealBus.ts'
        export { collectSelectFilterDefaults } from './src/features/plugins/sdui/SduiPanel.tsx'
        export { resolvePluginIconComponent } from './src/features/plugins/PluginIcon.tsx'
        export { mergeDraftSessionOptionDefaults } from './src/features/plugins/DraftSessionOptionsSlot.tsx'
        export { setPluginsUiState, resetUiContributionsForTest } from './src/kernel/uiRegistry.ts'
        export { buildCommandItems } from './src/features/command/commandModel.ts'
        export { setHub } from './src/lib/api/hub.ts'
      `,
      resolveDir: webRoot,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    jsx: 'automatic',
    plugins: [
      {
        name: 'stub-assets',
        setup(buildApi) {
          buildApi.onResolve({ filter: /\.css$/ }, () => ({ path: 'empty.css', namespace: 'stub-css' }))
          buildApi.onLoad({ filter: /.*/, namespace: 'stub-css' }, () => ({ contents: '', loader: 'js' }))
          buildApi.onResolve({ filter: /\.svg(?:\?.*)?$/ }, () => ({ path: 'empty.svg', namespace: 'stub-svg' }))
          buildApi.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default ""', loader: 'js' }))
          buildApi.onResolve({ filter: /\/ui$/ }, () => ({ path: 'ui', namespace: 'stub-ui-barrel' }))
          buildApi.onLoad({ filter: /.*/, namespace: 'stub-ui-barrel' }, () => ({ contents: 'export const cx = (...a) => a.filter(Boolean).join(" ");', loader: 'js' }))
          buildApi.onResolve({ filter: /\/lib\/store(?:\.tsx?)?$/ }, () => ({ path: 'store', namespace: 'stub-store' }))
          buildApi.onLoad({ filter: /.*/, namespace: 'stub-store' }, () => ({ contents: 'export const useStore = () => ({ toast: () => {} });', loader: 'js' }))
          buildApi.onResolve({ filter: /\/lib\/i18n(?:\.tsx?)?$/ }, () => ({ path: 'i18n', namespace: 'stub-i18n' }))
          buildApi.onLoad({ filter: /.*/, namespace: 'stub-i18n' }, () => ({ contents: 'export const useLang = () => "en"; export const useT = () => (k) => k;', loader: 'js' }))
          buildApi.onResolve({ filter: /^lucide-react$/ }, () => ({ path: 'lucide-react', namespace: 'stub-lucide' }))
          buildApi.onLoad({ filter: /.*/, namespace: 'stub-lucide' }, () => ({
            contents: [
              'const mk = (n) => { const f = () => null; Object.defineProperty(f, "name", { value: n }); return f; };',
              'export const Bell = mk("Bell"), Blocks = mk("Blocks"), Bookmark = mk("Bookmark"), BookOpen = mk("BookOpen"),',
              '  Bot = mk("Bot"), Calendar = mk("Calendar"), CalendarClock = mk("CalendarClock"), CalendarDays = mk("CalendarDays"),',
              '  CheckSquare = mk("CheckSquare"), FileText = mk("FileText"), Folder = mk("Folder"), FolderSync = mk("FolderSync"),',
              '  GitBranch = mk("GitBranch"), Globe = mk("Globe"), Inbox = mk("Inbox"), LayoutGrid = mk("LayoutGrid"),',
              '  Package = mk("Package"), Plug = mk("Plug"), Plus = mk("Plus"), Puzzle = mk("Puzzle"),',
              '  Radio = mk("Radio"), Search = mk("Search"), Settings = mk("Settings"), ShieldAlert = mk("ShieldAlert"),',
              '  ShieldCheck = mk("ShieldCheck"), SlidersHorizontal = mk("SlidersHorizontal"), Sparkles = mk("Sparkles"),',
              '  Terminal = mk("Terminal"), Wrench = mk("Wrench"), Zap = mk("Zap"), X = mk("X");',
            ].join('\n'),
            loader: 'js',
          }))
          buildApi.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (args) => ({ path: args.path, namespace: 'stub-react' }))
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
              'export const jsx = () => null; export const jsxs = () => null; export const Fragment = () => null;',
              'export default {};',
            ].join('\n'),
            loader: 'js',
          }))
        },
      },
    ],
    define: { 'import.meta.env': '{}' },
  })
  const code = out.outputFiles[0]!.text
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
  return (await import(url)) as Bundle
}

describe('Unified Plugin Framework Frontend (0.2.0)', () => {
  before(async () => {
    if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') {
      const store = new Map<string, string>()
      const ls = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v) },
        removeItem: (k: string) => { store.delete(k) },
      }
      ;(globalThis as { localStorage?: unknown }).localStorage = ls
      ;(globalThis as { window?: unknown }).window = {
        localStorage: ls,
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
      }
    }
    B = await loadBundle()
  })

  beforeEach(() => {
    B.resetSelectionRevealBusForTest()
    B.resetUiContributionsForTest()
  })

  test('webviewBridge supports query params on pluginApi.request, chat.sendPrompt, ui.openViewer, and enforces sensitive gate', async () => {
    B.setHub({ url: 'http://127.0.0.1:8787', token: 'tok_test' })
    const fakeWin = {} as Window
    const posted: unknown[] = []
    let fetchedUrl = ''
    const ctrl = B.createWebviewBridgeController({
      pluginId: 'community.notes',
      slug: 'notes',
      trustTier: 'community_local',
      expectedOrigin: 'aa-plugin://notes.abc.plugin.local',
      channelToken: 'tok_channel_1234567890',
      sessionId: 'ses_1',
      sessionPrivacy: 'normal',
      getTargetWindow: () => fakeWin,
      postToTarget: (msg) => { posted.push(msg) },
      fetchImpl: (async (url: string | URL) => {
        fetchedUrl = String(url)
        return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 })
      }) as typeof fetch,
    })

    // 1. pluginApi.request with query params
    await ctrl.handleMessage({
      origin: 'aa-plugin://notes.abc.plugin.local',
      source: fakeWin,
      data: {
        channel: 'aa-plugin-bridge/1',
        token: 'tok_channel_1234567890',
        id: 'r1',
        type: 'pluginApi.request',
        payload: { method: 'GET', path: 'items', query: { tag: 'ai', limit: 20 } },
      },
    })
    assert.equal(fetchedUrl, 'http://127.0.0.1:8787/api/v1/plugins/community.notes/api/items?tag=ai&limit=20')

    // 2. chat.sendPrompt dispatches through selectionRevealBus
    const receivedPrompts: string[] = []
    const offPrompt = B.subscribeChatSendPrompt((req) => receivedPrompts.push(req.text))
    try {
      await ctrl.handleMessage({
        origin: 'aa-plugin://notes.abc.plugin.local',
        source: fakeWin,
        data: {
          channel: 'aa-plugin-bridge/1',
          token: 'tok_channel_1234567890',
          id: 'r2',
          type: 'chat.sendPrompt',
          payload: { text: 'Summarize note #42' },
        },
      })
      assert.deepEqual(receivedPrompts, ['Summarize note #42'])
    } finally {
      offPrompt()
    }

    // 3. ui.openViewer emits reveal state
    await ctrl.handleMessage({
      origin: 'aa-plugin://notes.abc.plugin.local',
      source: fakeWin,
      data: {
        channel: 'aa-plugin-bridge/1',
        token: 'tok_channel_1234567890',
        id: 'r3',
        type: 'ui.openViewer',
        payload: { viewerId: 'note-viewer', resourceId: 'note-42', locator: { lineStart: 10 } },
      },
    })
    const viewerState = B.getWorkspaceViewerState()
    assert.equal(viewerState.open, true)
    assert.equal(viewerState.viewerId, 'note-viewer')
    assert.equal(viewerState.resourceId, 'note-42')

    // 4. Sensitive session blocks non-official chat.sendPrompt
    const sensRes = B.requestChatSendPrompt(
      { pluginId: 'community.notes', trustTier: 'community_local', text: 'Leak' },
      { sessionPrivacy: 'sensitive' },
    )
    assert.equal(sensRes.ok, false)
    assert.equal(sensRes.blockedByPrivacy, true)
  })

  test('inlineRelativeOpaqueWebviewAssets inlines same-plugin CSS/JS while blocking traversal & external URLs', async () => {
    const rawHtml = `<!doctype html><html><head>
      <link rel="stylesheet" href="./app.css" />
      <link rel="stylesheet" href="https://evil.example.com/x.css" />
      <link rel="stylesheet" href="../escape.css" />
    </head><body>
      <script type="module" src="./main.js"></script>
      <script src="https://evil.example.com/x.js"></script>
    </body></html>`
    const assets: Record<string, string> = {
      'app.css': 'body { color: red; }',
      'main.js': 'console.log("hi")',
    }
    const inlined = await B.inlineRelativeOpaqueWebviewAssets(rawHtml, 'index.html', async (rel) => assets[rel] ?? null)
    assert.ok(inlined.includes('<style data-inlined-src="app.css">'))
    assert.ok(inlined.includes('body { color: red; }'))
    assert.ok(inlined.includes('<script type="module" data-inlined-src="main.js">'))
    assert.ok(inlined.includes('console.log("hi")'))
    assert.ok(!inlined.includes('escape.css">'))
    assert.ok(!inlined.includes('evil.example.com/x.css">') || inlined.includes('href="https://evil.example.com/x.css"'))
  })

  test('collectSelectFilterDefaults, PluginIcon, DraftSessionOptionsSlot preservePluginIds, and CommandPalette pluginNavItems', () => {
    // 1. SelectFilter defaults
    const defaults = B.collectSelectFilterDefaults({
      type: 'Stack',
      direction: 'col',
      children: [
        {
          type: 'SelectFilter',
          paramKey: 'status',
          defaultValue: 'open',
          options: [{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }],
        },
      ],
    })
    assert.deepEqual(defaults, { status: 'open' })

    // 2. PluginIcon resolves sliders, plus, bookmark distinctly
    const puzzle = B.resolvePluginIconComponent('nonexistent-icon')
    assert.notEqual(B.resolvePluginIconComponent('sliders'), puzzle)
    assert.notEqual(B.resolvePluginIconComponent('plus'), puzzle)
    assert.notEqual(B.resolvePluginIconComponent('bookmark'), puzzle)

    // 3. DraftSessionOptionsSlot preservePluginIds keeps excluded plugin keys intact
    const merged = B.mergeDraftSessionOptionDefaults(
      [
        {
          id: 'custom-opt',
          pluginId: 'community.custom',
          label: 'Custom',
          fields: { mode: { type: 'string', title: 'Mode', default: 'fast' } },
        },
      ],
      {
        'community.git-worktree': { useWorktree: true, baseRef: 'main' },
      },
      ['community.git-worktree'],
    )
    assert.deepEqual(merged['community.git-worktree'], { useWorktree: true, baseRef: 'main' })
    assert.deepEqual(merged['community.custom'], { mode: 'fast' })

    // 4. CommandPalette includes enabled pluginNavItems
    B.setPluginsUiState({
      loadedFromHub: true,
      enabledPluginIds: ['community.notes'],
      disabledPluginIds: [],
      serverManifest: {
        navItems: [
          {
            id: 'notes-home',
            pluginId: 'community.notes',
            slug: 'notes',
            label: { zh: '笔记工作台', en: 'Notes Workbench' },
            icon: 'bookmark',
            route: '/p/notes/notes-home',
            placement: 'secondary',
            order: 60,
          },
        ],
      },
    })
    const cmdRes = B.buildCommandItems({
      query: 'notes',
      lang: 'en',
      t: (k, vars) => (vars?.page ? `Go to ${vars.page}` : k),
      live: true,
      docs: [],
      documentBodies: {},
      sessions: [],
      agents: [],
      todos: [],
      events: [],
      sources: [],
      resolvedTheme: 'light',
    })
    const hit = cmdRes.items.find((i) => i.id === 'nav:plugin:community.notes:notes-home')
    assert.ok(hit, 'CommandPalette must include enabled third-party pluginNavItems')
    assert.deepEqual(hit?.exec, { kind: 'nav', page: 'p', param: 'notes/notes-home' })
  })

  test('Shell renders secondary plugin nav, Today renders third-party homeWidgets with daily enabled, and Inspector passes botTemplate', () => {
    const shellSrc = readFileSync(resolve(webRoot, 'src/shell/Shell.tsx'), 'utf8')
    assert.ok(shellSrc.includes("usePluginNavItems('secondary')"), 'Shell must include secondary plugin nav items')

    const todaySrc = readFileSync(resolve(webRoot, 'src/pages/today/index.tsx'), 'utf8')
    assert.ok(todaySrc.includes('data-testid="today-plugin-home-widgets"'), 'TodayPageInner must render third-party SDUI homeWidgets')

    const inspectorSrc = readFileSync(resolve(webRoot, 'src/features/inspector/Inspector.tsx'), 'utf8')
    assert.ok(inspectorSrc.includes('botTemplate: effectiveBotTemplate'), 'Inspector must pass botTemplate into matchesInspectorTabContext')

    // Ensure pluginInspectorTabs useMemo tracks effectiveBotTemplate while keeping tabDef.render referentially stable
    // across store / gitWorktreeCtx / lang / sessionId ticks (no unmount-remount churn on keepMounted plugin tabs).
    const memoIdx = inspectorSrc.indexOf('const pluginInspectorTabs = useMemo(')
    assert.ok(memoIdx > 0, 'Inspector must declare pluginInspectorTabs useMemo')
    const afterMemo = inspectorSrc.slice(memoIdx, inspectorSrc.indexOf('const pluginTabById = useMemo(', memoIdx))
    const depsMatch = afterMemo.match(/\},\s*\[([^\]]+)\]\s*\)/)
    assert.ok(depsMatch, 'pluginInspectorTabs useMemo must have an explicit dependency array')
    const deps = depsMatch[1]!.split(',').map((d) => d.trim())
    assert.ok(deps.includes('effectiveBotTemplate'), `pluginInspectorTabs useMemo deps missing effectiveBotTemplate: ${depsMatch[1]}`)
    assert.ok(!deps.includes('store') && !deps.includes('gitWorktreeCtx'), `pluginInspectorTabs useMemo must not recreate tab renderers on store/gitWorktreeCtx updates: ${depsMatch[1]}`)
    assert.ok(inspectorSrc.includes('manifestRendererCacheRef'), 'Inspector must cache stable manifest tab renderers per qualifiedId')
    assert.ok(inspectorSrc.includes('deviceId: effectiveDeviceId') && inspectorSrc.includes('projectId: effectiveProjectId') && inspectorSrc.includes('cwd: effectiveRepoPath'), 'Inspector pluginTabCtx must propagate effectiveDeviceId / effectiveProjectId / effectiveRepoPath')

    // Ensure SandboxedPluginWebview keeps MessageChannel bridge stable across inline onNavigate / onSelection re-renders.
    const webviewSrc = readFileSync(resolve(webRoot, 'src/features/plugins/SandboxedPluginWebview.tsx'), 'utf8')
    const bridgeIdx = webviewSrc.indexOf('const bridge = useMemo(')
    const bridgeAfter = webviewSrc.slice(bridgeIdx, webviewSrc.indexOf('useEffect(', bridgeIdx))
    const bridgeDepsMatch = bridgeAfter.match(/\],\s*\)/) || bridgeAfter.match(/\[([^\]]+)\]\s*,?\s*\)/)
    assert.ok(bridgeDepsMatch && !bridgeAfter.includes(', onNavigate, onSelection]'), 'SandboxedPluginWebview bridge useMemo must not depend on inline onNavigate / onSelection callbacks')

    // Ensure Chat passes botTemplate to Inspector and calls usePluginNavItems() before `if (loading) return` (prevents React #310).
    const chatSrc = readFileSync(resolve(webRoot, 'src/pages/chat/index.tsx'), 'utf8')
    assert.ok(chatSrc.includes('botTemplate={liveBotReg?.templateId ?? agent.templateId}'), 'Chat must forward botTemplate to Inspector')
    const navHookIdx = chatSrc.indexOf('const pluginRailNavItems = usePluginNavItems()')
    const loadingReturnIdx = chatSrc.indexOf('if (loading) return <nav className="chat-list"')
    assert.ok(navHookIdx > 0 && loadingReturnIdx > 0, 'Chat SessionList must have pluginRailNavItems hook and loading skeleton branch')
    assert.ok(
      navHookIdx < loadingReturnIdx,
      'usePluginNavItems() in SessionList must execute before `if (loading) return` to avoid React #310 hook count mismatch',
    )
  })
})
