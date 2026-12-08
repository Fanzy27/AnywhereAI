/**
 * UX Batch 4 regression & unit tests (Three-platform parity, DnD, Web Shell G2, Terminology & Cleanup):
 * - Platform shortcut formatting (`platform.ts`)
 * - Mobile gestures (`SwipeBackLayer`, `SwipeActionRow`, `PullToRefresh`)
 * - Mobile Docs parity & C2.2 Docs DnD (`docsTreeOrder.ts`: minimal single-file write, HTML reorder, phone doc stack, MD export)
 * - G2.1 Global SSE bar (`GlobalConnectionBar.tsx`)
 * - G2.2 Virtual-scroll-compatible In-chat Find (`chatSearch.ts`) & narrow desktop scrollbar
 * - G2.3 `<1100px` Inspector drawer & global `Cmd+Shift+B` / `Ctrl+`` / `Alt+T` (no `Cmd+T` hijack)
 * - G2.4 Multi-terminal tabs (`openNewTerminalWorkspaceTab`, `MAX_TERMINAL_TABS`) & buffer search (`searchTerminalBuffer`)
 * - Global Shortcuts cheatsheet (`ShortcutsModal`, `?` / `Cmd+/`, CommandPalette `shortcuts` action)
 * - Full-site Chinese terminology unification & dead-code removal invariants
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(__dirname, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'ux-batch4-test')
const readSrc = (rel: string) => readFileSync(resolve(webDir, rel), 'utf8')

async function bundle(code: string) {
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'mod-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webDir, loader: 'ts' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      logLevel: 'silent',
      banner: { js: 'const __vite_glob = () => ({});' },
      define: { 'import.meta.glob': '__vite_glob' },
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react'],
      plugins: [{
        name: 'stub-assets',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
          b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
          b.onResolve({ filter: /\.(svg|png|jpe?g|webp|woff2?)(\?.*)?$/ }, (args) => ({ path: args.path, namespace: 'stub-raw' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-raw' }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onResolve({ filter: /^@xterm\// }, (args) => ({ path: args.path, namespace: 'stub-xterm' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-xterm' }, () => ({ contents: 'export class Terminal {}; export class FitAddon {};', loader: 'js' }))
        },
      }],
    })
    return await import(pathToFileURL(outFile).href)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

const bundlePromise = bundle(`
  export * as platform from './src/lib/platform.ts'
  export * as swipeBack from './src/ui/SwipeBackLayer.tsx'
  export * as swipeRow from './src/ui/SwipeActionRow.tsx'
  export * as ptr from './src/ui/PullToRefresh.tsx'
  export * as docsOrder from './src/pages/docs/docsTreeOrder.ts'
  export * as chatSearch from './src/features/orca-chat/chatSearch.ts'
  export * as wsTabs from './src/features/inspector/workspaceTabs.ts'
  export * as termTab from './src/features/inspector/TerminalTab.tsx'
  export * as connBar from './src/features/live/GlobalConnectionBar.tsx'
  export * as cmd from './src/features/command/commandModel.ts'
  export { default as zhChat } from './src/i18n/zh/chat.ts'
  export { default as zhCommon } from './src/i18n/zh/common.ts'
  export { default as zhFirstRun } from './src/i18n/zh/firstRun.ts'
  export { default as zhInbox } from './src/i18n/zh/inbox.ts'
  export { default as zhMcp } from './src/i18n/zh/mcp.ts'
  export { default as zhProjects } from './src/i18n/zh/projects.ts'
  export { default as zhSettings } from './src/i18n/zh/settings.ts'
  export { default as zhSources } from './src/i18n/zh/sources.ts'
  export { default as zhToday } from './src/i18n/zh/today.ts'
`)

test('SHELL-07 platform shortcut formatting adapts dynamically between Apple and Windows/Linux', async () => {
  const { platform } = await bundlePromise
  assert.equal(platform.isApplePlatform({ platform: 'MacIntel' }), true)
  assert.equal(platform.isApplePlatform({ platform: 'Win32' }), false)
  assert.equal(platform.isApplePlatform({ platform: 'Linux x86_64' }), false)

  assert.equal(platform.formatShortcut('Mod+K', true), '⌘K')
  assert.equal(platform.formatShortcut('Mod+K', false), 'Ctrl+K')
  assert.equal(platform.formatShortcut('Mod+Shift+B', true), '⌘⇧B')
  assert.equal(platform.formatShortcut('Mod+Shift+B', false), 'Ctrl+Shift+B')
  assert.equal(platform.formatShortcut('Alt+T', true), '⌥T')
  assert.equal(platform.formatShortcut('Alt+T', false), 'Alt+T')
  assert.equal(platform.formatShortcut('Mod+/', true), '⌘/')
  assert.equal(platform.formatShortcut('Mod+/', false), 'Ctrl+/')

  assert.equal(platform.adaptShortcutText('撤销 (⌘Z)', true), '撤销 (⌘Z)')
  assert.equal(platform.adaptShortcutText('撤销 (⌘Z)', false), '撤销 (Ctrl+Z)')
  assert.equal(platform.adaptShortcutText('重做 (⌘⇧Z)', false), '重做 (Ctrl+Shift+Z)')
  assert.equal(platform.adaptShortcutText('发送 (⌘Enter)', false), '发送 (Ctrl+Enter)')
})

test('H2 mobile gesture helpers: SwipeBackLayer edge/velocity, SwipeActionRow axis lock, PullToRefresh thresholds', async () => {
  const { swipeBack, swipeRow, ptr } = await bundlePromise

  // Edge swipe back: only 1 touch within <=24px left edge
  assert.equal(swipeBack.shouldStartEdgeSwipe({ clientX: 12, touchCount: 1 }), true)
  assert.equal(swipeBack.shouldStartEdgeSwipe({ clientX: 25, touchCount: 1 }), false)
  assert.equal(swipeBack.shouldStartEdgeSwipe({ clientX: 10, touchCount: 2 }), false)
  assert.equal(swipeBack.shouldCommitSwipeBack({ dx: 140, width: 390, velocityPxPerMs: 0.1 }), true)
  assert.equal(swipeBack.shouldCommitSwipeBack({ dx: 60, width: 390, velocityPxPerMs: 0.6 }), true)
  assert.equal(swipeBack.shouldCommitSwipeBack({ dx: 60, width: 390, velocityPxPerMs: 0.2 }), false)

  // SwipeActionRow: vertical scroll locks to 'y', right-drag from closed ignores, left-drag locks to 'x'
  const vertical = swipeRow.resolveSwipeOffset({ dx: -6, dy: 24, startOffset: 0, maxReveal: 144, lockedAxis: 'none' })
  assert.equal(vertical.axis, 'y')
  assert.equal(vertical.offset, 0)

  const rightFromClosed = swipeRow.resolveSwipeOffset({ dx: 20, dy: 2, startOffset: 0, maxReveal: 144, lockedAxis: 'none' })
  assert.equal(rightFromClosed.axis, 'y')
  assert.equal(rightFromClosed.offset, 0)

  const leftDrag = swipeRow.resolveSwipeOffset({ dx: -80, dy: 5, startOffset: 0, maxReveal: 144, lockedAxis: 'none' })
  assert.equal(leftDrag.axis, 'x')
  assert.equal(leftDrag.offset, 80)

  assert.equal(swipeRow.shouldSnapOpen({ offset: 72, maxReveal: 144, velocityPxPerMs: 0 }), true)
  assert.equal(swipeRow.shouldSnapOpen({ offset: 40, maxReveal: 144, velocityPxPerMs: 0 }), false)
  assert.equal(swipeRow.shouldSnapOpen({ offset: 36, maxReveal: 144, velocityPxPerMs: 0.6 }), true)

  // PullToRefresh
  assert.equal(ptr.computePullDistance(-10), 0)
  assert.ok(ptr.computePullDistance(150) >= ptr.PTR_THRESHOLD_PX)
  assert.equal(ptr.shouldTriggerRefresh(ptr.PTR_THRESHOLD_PX), true)
  assert.equal(ptr.shouldTriggerRefresh(ptr.PTR_THRESHOLD_PX - 1), false)
})

test('H2.1 & C2.2 Docs helpers: minimal single-file sibling reorder (with HTML support), phone back-stack, MD export', async () => {
  const { docsOrder } = await bundlePromise

  // Reordering a .md doc between two ordered neighbors writes AT MOST 1 frontmatter update (zero untouched sibling writes)
  const resMd = docsOrder.computeMinimalSiblingOrder([
    { path: 'notes/a', isHtml: false, frontmatterOrder: 10 },
    { path: 'notes/moved', isHtml: false, frontmatterOrder: 90 },
    { path: 'notes/b', isHtml: false, frontmatterOrder: 30 },
  ], 'notes/moved')
  assert.deepEqual(resMd.folderOrder, ['notes/a', 'notes/moved', 'notes/b'])
  assert.deepEqual(resMd.singleFrontmatterWrite, { path: 'notes/moved', order: 20 })

  // Reordering an .html doc records exact order in folderOrder without faking/rewriting any frontmatter
  const resHtml = docsOrder.computeMinimalSiblingOrder([
    { path: 'notes/report.html', isHtml: true },
    { path: 'notes/a', isHtml: false, frontmatterOrder: 10 },
  ], 'notes/report.html')
  assert.deepEqual(resHtml.folderOrder, ['notes/report.html', 'notes/a'])
  assert.equal(resHtml.singleFrontmatterWrite, null)

  // resolveEffectiveDocOrder respects folderOrder for HTML docs before falling back to frontmatter order
  const map = { notes: ['notes/report.html', 'notes/a'] }
  assert.equal(docsOrder.resolveEffectiveDocOrder('notes/report.html', map, () => undefined), 0)
  assert.equal(docsOrder.resolveEffectiveDocOrder('notes/a', map, () => 99), 10)
  assert.equal(docsOrder.resolveEffectiveDocOrder('other/x', map, () => 42), 42)

  // Phone reading history back-stack: Doc A -> Doc B -> Doc C -> back pops B -> back pops A -> back returns null (home)
  let stack: string[] = []
  stack = docsOrder.pushPhoneDocStack(stack, 'notes/a', 'notes/b')
  stack = docsOrder.pushPhoneDocStack(stack, 'notes/b', 'notes/c')
  assert.deepEqual(stack, ['notes/a', 'notes/b'])
  const p1 = docsOrder.popPhoneDocStack(stack)
  assert.equal(p1.target, 'notes/b')
  const p2 = docsOrder.popPhoneDocStack(p1.rest)
  assert.equal(p2.target, 'notes/a')
  const p3 = docsOrder.popPhoneDocStack(p2.rest)
  assert.equal(p3.target, null)

  // Markdown export filename sanitization
  assert.equal(docsOrder.exportMarkdownFilename('projects/alpha', 'Project Alpha / Q4'), 'Project Alpha - Q4.md')
  assert.equal(docsOrder.exportMarkdownFilename('notes/readme.md', 'readme.md'), 'readme.md')
})

test('G2.1 GlobalConnectionBar visibility state across demo/live/reconnecting/offline/auth', async () => {
  const { connBar } = await bundlePromise
  assert.equal(connBar.resolveGlobalConnectionBarState(false, 'offline'), null)
  assert.equal(connBar.resolveGlobalConnectionBarState(true, 'live'), null)
  assert.equal(connBar.resolveGlobalConnectionBarState(true, 'idle'), null)
  assert.equal(connBar.resolveGlobalConnectionBarState(true, 'connecting'), null)
  assert.equal(connBar.resolveGlobalConnectionBarState(true, 'reconnecting'), 'reconnecting')
  assert.equal(connBar.resolveGlobalConnectionBarState(true, 'offline'), 'offline')
  assert.equal(connBar.resolveGlobalConnectionBarState(true, 'auth'), 'auth')
})

test('G2.2 In-chat Find searches underlying groups regardless of virtualization and wraps cleanly', async () => {
  const { chatSearch } = await bundlePromise
  const groups = [
    [{ key: 'g0', k: 'node', n: { k: 'user', text: 'Please check the deployment pipeline' } }],
    [{ key: 'g1', k: 'node', n: { k: 'assistant', text: 'Running build verification now' } }],
    [{ key: 'g2', k: 'tools', tools: [{ name: 'bash', input: { command: 'npm run build' }, output: 'Deployment succeeded!' }] }],
  ]
  const hits = chatSearch.findChatMatches(groups, 'deployment')
  assert.equal(hits.length, 2)
  assert.deepEqual(hits.map((h: { groupIndex: number }) => h.groupIndex), [0, 2])
  assert.equal(chatSearch.stepSearchIndex(0, 2, -1), 1)
  assert.equal(chatSearch.stepSearchIndex(1, 2, 1), 0)
  assert.deepEqual(chatSearch.findChatMatches(groups, '   '), [])
})

test('G2.4 Multi-terminal tabs enforce MAX_TERMINAL_TABS with unique terminalKey and searchTerminalBuffer finds multi-line hits', async () => {
  const { wsTabs, termTab } = await bundlePromise

  let st = wsTabs.createInitialWorkspaceTabs('ses_1', 'files')
  const keys = new Set<string>()
  for (let i = 0; i < wsTabs.MAX_TERMINAL_TABS; i++) {
    const res = wsTabs.openNewTerminalWorkspaceTab(st, 'ses_1')
    assert.equal(res.terminalLimitReached, undefined)
    st = res.state
    const created = st.tabs.find((x: { id: string }) => x.id === res.createdId)
    assert.equal(created?.kind, 'terminal')
    assert.ok(created?.terminalKey && !keys.has(created.terminalKey), 'each terminal tab must get a distinct terminalKey')
    keys.add(created.terminalKey)
  }
  const over = wsTabs.openNewTerminalWorkspaceTab(st, 'ses_1')
  assert.equal(over.terminalLimitReached, true)

  const matches = termTab.searchTerminalBuffer([
    'npm run build',
    'error TS2304: Cannot find name Foo (error)',
    'done',
  ], 'ERROR')
  assert.equal(matches.length, 2)
  assert.deepEqual(matches[0], { row: 1, col: 0, length: 5 })
  assert.deepEqual(matches[1], { row: 1, col: 36, length: 5 })
})

test('G2.3 Inspector replaces browser-conflicting Cmd+T with Alt+T and enables <1100px drawer + Cmd+Shift+B/Ctrl+`', () => {
  const inspSrc = readSrc('src/features/inspector/Inspector.tsx')
  const chatSrc = readSrc('src/pages/chat/index.tsx')
  assert.ok(!inspSrc.includes("event.key.toLowerCase() === 't'\n          event.preventDefault()"), 'must not bind Cmd+T')
  assert.ok(inspSrc.includes('event.altKey') && inspSrc.includes("event.key.toLowerCase() === 't'"), 'Inspector new-tab shortcut must use Alt+T')
  assert.ok(!inspSrc.includes('(⌘T)'), 'Inspector tooltip must not hardcode (⌘T)')
  assert.ok(chatSrc.includes("e.key.toLowerCase() === 'b'") && chatSrc.includes('e.shiftKey'), 'Chat must bind Cmd/Ctrl+Shift+B to toggle inspector')
  assert.ok(chatSrc.includes("e.key === '`'") && chatSrc.includes('inspector.openTerminal()'), 'Chat must bind Ctrl+` even when inspector is closed')
  assert.ok(chatSrc.includes('drawerMode={Boolean(inspector.drawerMode)}'), 'Chat must mount Inspector in drawerMode for <1100px viewports')
})

test('SHELL-07 CommandPalette exposes keyboard shortcuts action and Chinese i18n copy eliminates split terminology', async () => {
  const { cmd, zhChat, zhCommon, zhFirstRun, zhInbox, zhMcp, zhProjects, zhSettings, zhSources, zhToday } = await bundlePromise

  const res = cmd.buildCommandItems({
    query: '快捷键',
    scope: 'all',
    lang: 'zh',
    t: (k: string) => zhCommon[k] ?? k,
    live: false,
    docs: [],
    documentBodies: {},
    sessions: [],
    agents: [],
    todos: [],
    events: [],
    sources: [],
    resolvedTheme: 'light',
  })
  assert.ok(res.items.some((i: { id: string }) => i.id === 'action:shortcuts'), 'Cmd+K must surface shortcuts cheatsheet action')

  const zhMaps: Record<string, Record<string, string>> = {
    zhChat, zhCommon, zhFirstRun, zhInbox, zhMcp, zhProjects, zhSettings, zhSources, zhToday,
  }
  const forbidden = [/Work Agents?/, /后台子 Agent/, /简报Bot/, /信息源Bot/, /专项Bot/, /专属常驻管家/]
  for (const [name, dict] of Object.entries(zhMaps)) {
    for (const [key, val] of Object.entries(dict)) {
      for (const re of forbidden) {
        assert.equal(re.test(val), false, `${name}[${key}] still contains deprecated term matching ${re}: ${val}`)
      }
    }
  }
})

test('Dead code cleanup removed all 9 confirmed 0-reference dead files while preserving test-referenced boardModel', () => {
  const deleted = [
    'src/features/inspector/ProjectInspector.tsx',
    'src/features/inspector/BrowserWorkspace.tsx',
    'src/features/chat/ConnectAgent.tsx',
    'src/features/chat/engine/index.ts',
    'src/components/mcp/ChatMcpAppsTrigger.tsx',
    'src/lib/oarBridge.ts',
    'src/lib/mdCore.ts',
    'src/presets/shared.ts',
    'src/presets/types.ts',
  ]
  for (const rel of deleted) {
    assert.equal(existsSync(resolve(webDir, rel)), false, `${rel} should have been removed as dead code`)
  }
  assert.equal(existsSync(resolve(webDir, 'src/pages/docs/boardModel.ts')), true, 'boardModel.ts stays intact for existing tests')
})
