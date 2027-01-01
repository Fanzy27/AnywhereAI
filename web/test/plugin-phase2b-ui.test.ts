/**
 * Phase 2B (0.2.0) Frontend Verification Suite:
 *  - `ui.draftSessionOptions` registration, `serverManifest.draftSessionOptions` hydration, context matching,
 *    default merging / payload filtering, and clean disappearance when a plugin is disabled or uninstalled.
 *  - `community.git-worktree` v0.9.0 pure `sdui/1` `Worktree & PR` Inspector tab passes strict 16-primitive client
 *    validation with zero custom Webview and zero `replacesCoreTab` override.
 *  - `DraftSession`, `useLive`, `pages/chat`, and `Inspector` wire `pluginOptions` & `projectId` cleanly.
 */
import { describe, test, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const repoRoot = resolve(webRoot, '..')

type Bundle = {
  getUiContributionsSnapshot: typeof import('../src/kernel/uiRegistry.ts').getUiContributionsSnapshot
  registerDraftSessionOption: typeof import('../src/kernel/uiRegistry.ts').registerDraftSessionOption
  unregisterDraftSessionOption: typeof import('../src/kernel/uiRegistry.ts').unregisterDraftSessionOption
  matchesDraftSessionOptionContext: typeof import('../src/kernel/uiRegistry.ts').matchesDraftSessionOptionContext
  resetUiContributionsForTest: typeof import('../src/kernel/uiRegistry.ts').resetUiContributionsForTest
  setPluginsUiState: typeof import('../src/kernel/uiRegistry.ts').setPluginsUiState
  mergeDraftSessionOptionDefaults: typeof import('../src/features/plugins/DraftSessionOptionsSlot.tsx').mergeDraftSessionOptionDefaults
  buildActiveDraftPluginOptionsPayload: typeof import('../src/features/plugins/DraftSessionOptionsSlot.tsx').buildActiveDraftPluginOptionsPayload
  validateSduiViewSpecClient: typeof import('../src/features/plugins/sdui/validate.ts').validateSduiViewSpecClient
}

let B!: Bundle

async function loadBundle(): Promise<Bundle> {
  const out = await build({
    stdin: {
      contents: `
        export {
          getUiContributionsSnapshot,
          registerDraftSessionOption,
          unregisterDraftSessionOption,
          matchesDraftSessionOptionContext,
          resetUiContributionsForTest,
          setPluginsUiState,
        } from './src/kernel/uiRegistry.ts'
        export {
          mergeDraftSessionOptionDefaults,
          buildActiveDraftPluginOptionsPayload,
        } from './src/features/plugins/DraftSessionOptionsSlot.tsx'
        export { validateSduiViewSpecClient } from './src/features/plugins/sdui/validate.ts'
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
        name: 'stub-react-and-css',
        setup(buildApi) {
          buildApi.onResolve({ filter: /\.css$/ }, () => ({ path: 'empty.css', namespace: 'stub-css' }))
          buildApi.onLoad({ filter: /.*/, namespace: 'stub-css' }, () => ({ contents: '', loader: 'js' }))
          buildApi.onResolve({ filter: /^lucide-react$/ }, () => ({ path: 'lucide-react', namespace: 'stub-lucide' }))
          buildApi.onLoad({ filter: /.*/, namespace: 'stub-lucide' }, () => ({
            contents: [
              'const Stub = () => null;',
              'export const Bell = Stub, Blocks = Stub, Bookmark = Stub, BookOpen = Stub, Bot = Stub,',
              '  Calendar = Stub, CalendarClock = Stub, CalendarDays = Stub, CheckSquare = Stub,',
              '  FileText = Stub, Folder = Stub, FolderSync = Stub, GitBranch = Stub, Globe = Stub,',
              '  Inbox = Stub, LayoutGrid = Stub, Package = Stub, Plug = Stub, Plus = Stub, Puzzle = Stub,',
              '  Radio = Stub, Search = Stub, Settings = Stub, ShieldCheck = Stub, SlidersHorizontal = Stub,',
              '  Sparkles = Stub, Terminal = Stub, Wrench = Stub, Zap = Stub;',
            ].join('\n'),
            loader: 'js',
          }))
          buildApi.onResolve({ filter: /\/lib\/i18n(?:\.tsx?)?$/ }, () => ({ path: 'i18n', namespace: 'stub-i18n' }))
          buildApi.onLoad({ filter: /.*/, namespace: 'stub-i18n' }, () => ({
            contents: 'export const useLang = () => "en"; export const useT = () => (k) => k;',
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
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<Bundle>
}

describe('Phase 2B Frontend ui.draftSessionOptions & community.git-worktree v0.9 Pure SDUI', () => {
  before(async () => {
    B = await loadBundle()
  })

  beforeEach(() => {
    B.resetUiContributionsForTest()
  })

  test('ui.draftSessionOptions hydrates from serverManifest, filters by context, and vanishes cleanly when disabled', () => {
    const manifest = JSON.parse(readFileSync(resolve(repoRoot, 'plugins/community-git-worktree/manifest.json'), 'utf8'))
    const serverOpt = { pluginId: manifest.id, ...manifest.contributes.ui.draftSessionOptions[0] }

    // 1) Enabled plugin surfaces option in uiRegistry snapshot
    B.setPluginsUiState({
      enabledPluginIds: ['anywhere.reports', 'anywhere.sources', 'community.git-worktree'],
      disabledPluginIds: [],
      serverManifest: {
        enabledPluginIds: ['anywhere.reports', 'anywhere.sources', 'community.git-worktree'],
        disabledPluginIds: [],
        settingsSections: [],
        inspectorTabs: [],
        draftSessionOptions: [serverOpt],
        homeWidgets: [],
      },
    })
    const snapEnabled = B.getUiContributionsSnapshot()
    assert.equal(snapEnabled.draftSessionOptions.length, 1)
    assert.equal(snapEnabled.draftSessionOptions[0]!.pluginId, 'community.git-worktree')
    assert.equal(snapEnabled.draftSessionOptions[0]!.id, 'worktree-opts')

    // Context matching (`workspaceContains: ['.git']`)
    assert.equal(
      B.matchesDraftSessionOptionContext(snapEnabled.draftSessionOptions[0]!, { hasProject: true, workspaceHints: ['.git'] }),
      true,
    )
    assert.equal(
      B.matchesDraftSessionOptionContext(snapEnabled.draftSessionOptions[0]!, { hasProject: true, workspaceHints: ['README.md'] }),
      false,
    )

    // Defaults merging preserves explicit user false toggles and strips empty fields
    const defaults = B.mergeDraftSessionOptionDefaults(snapEnabled.draftSessionOptions, {})
    assert.equal(defaults['community.git-worktree']?.['useWorktree'], false)
    assert.equal(defaults['community.git-worktree']?.['baseRef'], 'HEAD')
    assert.equal(defaults['community.git-worktree']?.['forkDirty'], false)

    const userEnabled = B.mergeDraftSessionOptionDefaults(snapEnabled.draftSessionOptions, {
      'community.git-worktree': { useWorktree: true, baseRef: 'main', branchName: 'feat/x', forkDirty: true, staleKey: 'drop-me' },
    })
    assert.equal('staleKey' in (userEnabled['community.git-worktree'] ?? {}), false, 'undeclared keys must be pruned')
    const payload = B.buildActiveDraftPluginOptionsPayload(snapEnabled.draftSessionOptions, userEnabled, {
      hasProject: true,
      workspaceHints: ['.git'],
    })
    assert.deepEqual(payload, {
      'community.git-worktree': { useWorktree: true, baseRef: 'main', branchName: 'feat/x', forkDirty: true },
    })
    // Non-matching workspace context strips pluginOptions completely!
    assert.equal(
      B.buildActiveDraftPluginOptionsPayload(snapEnabled.draftSessionOptions, userEnabled, {
        hasProject: true,
        workspaceHints: ['README.md'],
      }),
      undefined,
    )

    // 2) Disabling `community.git-worktree` immediately removes its draftSessionOptions and strips its payload!
    B.setPluginsUiState({
      enabledPluginIds: ['anywhere.reports', 'anywhere.sources'],
      disabledPluginIds: ['community.git-worktree'],
      serverManifest: {
        enabledPluginIds: ['anywhere.reports', 'anywhere.sources'],
        disabledPluginIds: ['community.git-worktree'],
        settingsSections: [],
        inspectorTabs: [],
        draftSessionOptions: [serverOpt],
        homeWidgets: [],
      },
    })
    const snapDisabled = B.getUiContributionsSnapshot()
    assert.equal(snapDisabled.draftSessionOptions.length, 0)
    assert.equal(B.buildActiveDraftPluginOptionsPayload(snapDisabled.draftSessionOptions, userEnabled), undefined)
  })

  test('community.git-worktree v1.0 Worktree & PR tab validates cleanly as closed 16-primitive sdui/1 fallback & declares replacesCoreTab', () => {
    const manifest = JSON.parse(readFileSync(resolve(repoRoot, 'plugins/community-git-worktree/manifest.json'), 'utf8'))
    assert.equal(manifest.id, 'community.git-worktree')
    assert.equal(manifest.version, '1.0.0')
    assert.equal(manifest.runtime.web.tier, 'sandboxed-webview')

    const tab = manifest.contributes.ui.inspectorTabs.find((t: { id: string }) => t.id === 'worktree-pr')
    assert.ok(tab, 'Worktree & PR tab must exist')
    assert.equal(tab.replacesCoreTab, 'changes', 'v1.0 replaces core Changes tab (with graceful disable fallback)')

    const validation = B.validateSduiViewSpecClient(tab.sdui)
    assert.equal(validation.ok, true, `SDUI validation failed: ${validation.issues.join('; ')}`)
    assert.ok(validation.nodeCount > 5 && validation.nodeCount <= 250)
  })

  test('DraftSession, Chat page, clientStream, useLive, and Inspector wire pluginOptions, state reset, allocation progress & projectId cleanly', () => {
    const draftSrc = readFileSync(resolve(webRoot, 'src/features/chat/DraftSession.tsx'), 'utf8')
    const chatSrc = readFileSync(resolve(webRoot, 'src/pages/chat/index.tsx'), 'utf8')
    const streamSrc = readFileSync(resolve(webRoot, 'src/lib/api/clientStream.ts'), 'utf8')
    const liveSrc = readFileSync(resolve(webRoot, 'src/features/live/useLive.ts'), 'utf8')
    const inspSrc = readFileSync(resolve(webRoot, 'src/features/inspector/Inspector.tsx'), 'utf8')
    const enLive = readFileSync(resolve(webRoot, 'src/i18n/en/live.ts'), 'utf8')
    const zhLive = readFileSync(resolve(webRoot, 'src/i18n/zh/live.ts'), 'utf8')

    assert.match(draftSrc, /DraftSessionOptionsSlot/)
    assert.match(draftSrc, /pluginOptionsScopeKey/)
    assert.match(draftSrc, /setPluginOptions\(\{\}\)/)
    assert.match(chatSrc, /start\.pluginOptions/)
    assert.match(chatSrc, /subscribeWorkspaceAllocations/)
    assert.match(chatSrc, /\$\{hubKeyId\}:\$\{draftAgent\.id\}/)
    assert.match(streamSrc, /'workspace_allocation_progress'/)
    assert.match(streamSrc, /subscribeWorkspaceAllocations/)
    assert.match(liveSrc, /pluginOptions\?:/)
    assert.match(inspSrc, /projectId: ctx\.projectId/)
    for (const key of ['E_GIT_UNSAFE_CONFIG', 'E_GIT_TOO_OLD', 'E_WORKTREE_BUSY', 'E_DEVICE_OFFLINE', 'E_PLUGIN_HOST_OFFLINE', 'live.workspace.preparing']) {
      assert.ok(enLive.includes(key), `en/live.ts missing ${key}`)
      assert.ok(zhLive.includes(key), `zh/live.ts missing ${key}`)
    }
  })
})
