/**
 * Regression & behavior tests for the Unified Multi-Tab Right Sidebar (Scheme B, Changes in Files):
 * - Pure `workspaceTabs.ts` state machine (tab lifecycle, launcher conversion, in-tab `← →` file history,
 *   integrated Changes inside Files, browser URL deduplication & MAX_BROWSER_TABS enforcement, allowedTabs).
 * - Per-session `fileSessionStore` persistence & isolation for `workspaceTabs` across simulated reloads.
 * - Source & SSR verification that the fixed 5-icon rail is replaced by the unified tab strip and that
 *   Changes lives inside the Files Hub as an option rather than a permanent pinned tab.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  MAX_WORKSPACE_TABS,
  addLauncherTab,
  canFileGoBack,
  canFileGoForward,
  closeWorkspaceTab,
  convertTabTo,
  createInitialWorkspaceTabs,
  currentFileEntry,
  inspectorTabOf,
  openBrowserWorkspaceTab,
  openChangesWorkspaceTab,
  openFileWorkspaceTab,
  openFilesHubWorkspaceTab,
  openSingletonWorkspaceTab,
  pruneClosedFileFromWorkspaceTabs,
  pushFileTabEntry,
  sanitizeWorkspaceTabs,
  selectWorkspaceTab,
  setFileTabTreeOpen,
  stepFileTabHistory,
  updateBrowserWorkspaceTab,
} from '../src/features/inspector/workspaceTabs.ts'
import { MAX_BROWSER_TABS } from '../src/features/inspector/browserTabs.ts'
import {
  INSPECTOR_FILES_STORAGE_KEY,
  flushInspectorFilesPersistence,
  bindSessionPersistKey,
  clearAllSessionFiles,
  fileSessionKey,
  readSessionWorkspaceTabs,
  writeSessionWorkspaceTabs,
} from '../src/features/inspector/fileSessionStore.ts'

describe('workspaceTabs unified multi-tab state machine', () => {
  it('starts with a single Files Hub tab by default and migrates legacy changes/file/browser states cleanly', () => {
    const st0 = createInitialWorkspaceTabs({ sessionId: 'ses_1' })
    assert.equal(st0.tabs.length, 1)
    assert.equal(st0.tabs[0]?.kind, 'files')
    assert.deepEqual(currentFileEntry(st0.tabs[0]!), { view: 'hub' })
    assert.equal(inspectorTabOf(st0.tabs[0]), 'files')

    // Legacy `changes` tab hydrates inside a `files` tab with Hub behind it for `←` Back navigation.
    const stChanges = createInitialWorkspaceTabs({ sessionId: 'ses_1', initialTab: 'changes' })
    assert.equal(stChanges.tabs.length, 1)
    assert.equal(stChanges.tabs[0]?.kind, 'files')
    assert.deepEqual(currentFileEntry(stChanges.tabs[0]!), { view: 'changes' })
    assert.equal(canFileGoBack(stChanges.tabs[0]!), true)
    assert.equal(inspectorTabOf(stChanges.tabs[0]), 'changes')

    // Inbox allowedTabs (`['files', 'browser']`) strips disallowed `changes` / `terminal` / `subagents`.
    const sanitized = sanitizeWorkspaceTabs(
      {
        tabs: [
          { id: 'wt_1', kind: 'files', fileHistory: [{ view: 'hub' }, { view: 'changes' }], fileHistoryIdx: 1 },
          { id: 'wt_2', kind: 'terminal', terminalKey: 'ses_1:term_2' },
          { id: 'wt_3', kind: 'browser', browserId: 'b_ses_1_1', url: 'https://example.com', browserLoading: true, browserError: 'E_NET' },
        ],
        activeId: 'wt_2',
        seq: 3,
        browserSeq: 1,
      },
      { sessionId: 'ses_1', allowedTabs: ['files', 'browser'] },
    )
    assert.deepEqual(sanitized.tabs.map((t) => t.kind), ['files', 'browser'])
    assert.deepEqual(currentFileEntry(sanitized.tabs[0]!), { view: 'hub' })
    assert.equal(sanitized.tabs[1]?.browserLoading, false)
    assert.equal(sanitized.tabs[1]?.browserError, null)
    assert.equal(sanitized.tabs[1]?.initialUrl, 'https://example.com')
    assert.equal(sanitized.activeId, 'wt_1')
  })

  it('supports + new-tab launcher, in-place tool conversion, and closing down to a fresh launcher tab', () => {
    let st = createInitialWorkspaceTabs({ sessionId: 'ses_nav' })

    // Clicking + appends a launcher tab; clicking + again while already on launcher reuses it cleanly.
    const added1 = addLauncherTab(st)
    st = added1.state
    assert.equal(st.tabs.length, 2)
    assert.equal(st.tabs[1]?.kind, 'launcher')
    assert.equal(st.activeId, st.tabs[1]!.id)

    const addedAgain = addLauncherTab(st)
    assert.equal(addedAgain.state.tabs.length, 2)
    assert.equal(addedAgain.createdId, st.tabs[1]!.id)

    // Convert launcher tab into Terminal, then open another launcher and convert into Subagents.
    st = convertTabTo(st, st.activeId, 'ses_nav', { kind: 'terminal' }).state
    assert.equal(st.tabs[1]?.kind, 'terminal')

    st = addLauncherTab(st).state
    st = convertTabTo(st, st.activeId, 'ses_nav', { kind: 'subagents' }).state
    assert.deepEqual(st.tabs.map((t) => t.kind), ['files', 'terminal', 'subagents'])

    // Close active right-most tab -> activates left neighbor; close remaining tabs -> fresh launcher tab.
    st = closeWorkspaceTab(st, st.tabs[2]!.id)
    assert.equal(st.tabs.length, 2)
    assert.equal(st.activeId, st.tabs[1]!.id)
    st = closeWorkspaceTab(st, st.tabs[1]!.id)
    st = closeWorkspaceTab(st, st.tabs[0]!.id)
    assert.equal(st.tabs.length, 1)
    assert.equal(st.tabs[0]?.kind, 'launcher')
  })

  it('maintains per-tab ← → file history across Hub, Changes, and File views, and opens dedicated tabs on demand', () => {
    let st = createInitialWorkspaceTabs({ sessionId: 'ses_files' })
    const tabId = st.activeId

    // Navigate Hub -> Changes -> README.md -> Inspector.tsx inside the same Files tab.
    st = pushFileTabEntry(st, tabId, { view: 'changes' })
    st = openFileWorkspaceTab(st, { fileKey: '/repo/README.md', path: '/repo/README.md' }, { inCurrentTab: true }).state
    st = openFileWorkspaceTab(st, { fileKey: '/repo/Inspector.tsx', path: '/repo/Inspector.tsx' }, { inCurrentTab: true }).state

    assert.equal(st.tabs.length, 1)
    assert.deepEqual(currentFileEntry(st.tabs[0]!), { view: 'file', fileKey: '/repo/Inspector.tsx', path: '/repo/Inspector.tsx' })
    assert.equal(canFileGoBack(st.tabs[0]!), true)
    assert.equal(canFileGoForward(st.tabs[0]!), false)

    // Step back twice: Inspector.tsx -> README.md -> Changes.
    st = stepFileTabHistory(st, tabId, -1)
    assert.equal(currentFileEntry(st.tabs[0]!).view, 'file')
    assert.equal((currentFileEntry(st.tabs[0]!) as { path: string }).path, '/repo/README.md')
    assert.equal(canFileGoForward(st.tabs[0]!), true)

    st = stepFileTabHistory(st, tabId, -1)
    assert.deepEqual(currentFileEntry(st.tabs[0]!), { view: 'changes' })

    // Step forward once -> back to README.md.
    st = stepFileTabHistory(st, tabId, 1)
    assert.equal((currentFileEntry(st.tabs[0]!) as { path: string }).path, '/repo/README.md')

    // Opening a different file from chat (`inCurrentTab: false`) spawns a dedicated top-level tab;
    // clicking the same file again reuses that tab instead of duplicating.
    st = openFileWorkspaceTab(st, { fileKey: '/repo/App.tsx', path: '/repo/App.tsx' }, { inCurrentTab: false }).state
    assert.equal(st.tabs.length, 2)
    assert.equal(st.activeId, st.tabs[1]!.id)
    assert.equal(canFileGoBack(st.tabs[1]!), true, 'dedicated file tab keeps Hub in back history')

    const reused = openFileWorkspaceTab(st, { fileKey: '/repo/README.md', path: '/repo/README.md' }, { inCurrentTab: false })
    assert.equal(reused.state.tabs.length, 2)
    assert.equal(reused.state.activeId, st.tabs[0]!.id)

    // Tree toggle and closing a file prune cleanly.
    st = setFileTabTreeOpen(st, st.tabs[0]!.id, true)
    assert.equal(st.tabs[0]?.treeOpen, true)
    st = pruneClosedFileFromWorkspaceTabs(st, '/repo/App.tsx')
    assert.deepEqual(currentFileEntry(st.tabs[1]!), { view: 'hub' })
  })

  it('routes openChangesWorkspaceTab & openFilesHubWorkspaceTab without a permanent pinned Changes tab', () => {
    let st = createInitialWorkspaceTabs({ sessionId: 'ses_chg' })
    // From initial Files Hub -> navigates smoothly to Changes inside that Files tab.
    st = openChangesWorkspaceTab(st).state
    assert.equal(st.tabs.length, 1)
    assert.equal(st.tabs[0]?.kind, 'files')
    assert.deepEqual(currentFileEntry(st.tabs[0]!), { view: 'changes' })

    // Open a file tab, then openChangesWorkspaceTab reuses the existing Changes tab.
    st = openFileWorkspaceTab(st, { fileKey: '/repo/a.ts', path: '/repo/a.ts' }).state
    assert.equal(st.tabs.length, 2)
    st = openChangesWorkspaceTab(st).state
    assert.equal(st.tabs.length, 2)
    assert.equal(st.activeId, st.tabs[0]!.id)

    // openFilesHubWorkspaceTab with treeOpen opens Hub + tree cleanly.
    st = openFilesHubWorkspaceTab(st, { treeOpen: true }).state
    assert.deepEqual(currentFileEntry(st.tabs[0]!), { view: 'hub' })
    assert.equal(st.tabs[0]?.treeOpen, true)

    // Singleton terminal & subagents reuse open tabs cleanly.
    st = openSingletonWorkspaceTab(st, 'ses_chg', 'terminal').state
    const termId = st.activeId
    st = selectWorkspaceTab(st, st.tabs[0]!.id)
    st = openSingletonWorkspaceTab(st, 'ses_chg', 'terminal').state
    assert.equal(st.activeId, termId)
  })

  it('elevates Browser tabs to top-level tabs, deduplicates URLs, rejects unsafe schemes, and enforces MAX_BROWSER_TABS', () => {
    let st = createInitialWorkspaceTabs({ sessionId: 'ses_web' })

    // Unsafe scheme is rejected without mutating tabs.
    const bad = openBrowserWorkspaceTab(st, 'ses_web', 'javascript:alert(1)')
    assert.equal(bad.invalidUrl, true)
    assert.strictEqual(bad.state, st)

    // Valid URL appends a top-level browser tab.
    st = openBrowserWorkspaceTab(st, 'ses_web', 'https://example.com').state
    assert.equal(st.tabs.length, 2)
    assert.equal(st.tabs[1]?.kind, 'browser')
    assert.match(st.tabs[1]!.browserId!, /^[A-Za-z0-9_-]{1,100}$/)

    // Normalized trailing slash reuses existing browser tab.
    const dup = openBrowserWorkspaceTab(st, 'ses_web', 'https://example.com/')
    assert.equal(dup.state.tabs.length, 2)
    assert.equal(dup.state.activeId, st.tabs[1]!.id)

    // Updating browser tab state preserves reference identity on no-op.
    st = updateBrowserWorkspaceTab(st, st.tabs[1]!.id, { url: 'https://example.com/', title: 'Example', loading: false })
    assert.equal(st.tabs[1]?.browserTitle, 'Example')
    assert.strictEqual(updateBrowserWorkspaceTab(st, st.tabs[1]!.id, { title: 'Example' }), st)

    // Enforce MAX_BROWSER_TABS.
    for (let i = 2; i <= MAX_BROWSER_TABS; i++) {
      const res = openBrowserWorkspaceTab(st, 'ses_web', `https://site${i}.example.com`)
      assert.equal(res.browserLimitReached, undefined)
      st = res.state
    }
    const over = openBrowserWorkspaceTab(st, 'ses_web', 'https://overflow.example.com')
    assert.equal(over.browserLimitReached, true)
    assert.equal(st.tabs.filter((t) => t.kind === 'browser').length, MAX_BROWSER_TABS)

    // Enforce MAX_WORKSPACE_TABS on `+` launcher.
    while (st.tabs.length < MAX_WORKSPACE_TABS) {
      st = openFileWorkspaceTab(st, { fileKey: `/repo/f_${st.tabs.length}.ts`, path: `/repo/f_${st.tabs.length}.ts` }).state
    }
    const overWs = addLauncherTab(st)
    assert.equal(overWs.limitReached, true)
  })
})

describe('workspaceTabs per-session persistence & UI invariants', () => {
  it('persists and isolates workspaceTabs per session across simulated reloads', () => {
    const storeMap = new Map<string, string>()
    const fakeStorage: Storage = {
      get length() { return storeMap.size },
      clear() { storeMap.clear() },
      getItem(k: string) { return storeMap.get(k) ?? null },
      key(i: number) { return [...storeMap.keys()][i] ?? null },
      removeItem(k: string) { storeMap.delete(k) },
      setItem(k: string, v: string) { storeMap.set(k, v) },
    }
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage
    Object.defineProperty(globalThis, 'localStorage', { value: fakeStorage, configurable: true, writable: true })
    clearAllSessionFiles()
    try {
      const liveA = fileSessionKey('uuid-1', 'ses_A')
      const liveB = fileSessionKey('uuid-1', 'ses_B')
      const persistA = fileSessionKey('local-app', 'ses_A')
      const persistB = fileSessionKey('local-app', 'ses_B')
      bindSessionPersistKey(liveA, persistA)
      bindSessionPersistKey(liveB, persistB)

      let stA = createInitialWorkspaceTabs({ sessionId: 'ses_A' })
      stA = openFileWorkspaceTab(stA, { fileKey: '/repo/README.md', path: '/repo/README.md' }).state
      stA = openBrowserWorkspaceTab(stA, 'ses_A', 'https://docs.example.com').state
      stA = updateBrowserWorkspaceTab(stA, stA.activeId, { url: 'https://docs.example.com/intro', title: 'Docs', loading: true })

      writeSessionWorkspaceTabs(liveA, stA)
      assert.equal(readSessionWorkspaceTabs(liveB), undefined, 'Session B must stay isolated from Session A')

      // Simulate reload with fresh hub uuid.
      flushInspectorFilesPersistence()
      const raw = fakeStorage.getItem(INSPECTOR_FILES_STORAGE_KEY)
      assert.ok(raw)
      clearAllSessionFiles()
      fakeStorage.setItem(INSPECTOR_FILES_STORAGE_KEY, raw)

      const reloadA = fileSessionKey('uuid-2', 'ses_A')
      bindSessionPersistKey(reloadA, persistA)
      const restored = readSessionWorkspaceTabs(reloadA)
      assert.ok(restored)
      assert.equal(restored.tabs.length, 3)
      assert.equal(restored.tabs[2]?.kind, 'browser')
      assert.equal(restored.tabs[2]?.initialUrl, 'https://docs.example.com/intro')
      assert.equal(restored.tabs[2]?.browserLoading, false)
    } finally {
      clearAllSessionFiles()
      if (prevStorage === undefined) delete (globalThis as { localStorage?: Storage }).localStorage
      else Object.defineProperty(globalThis, 'localStorage', { value: prevStorage, configurable: true, writable: true })
    }
  })

  it('Inspector renders unified tab bar + launcher (no fixed 5-icon rail) and FilesTab integrates Changes inside Hub', () => {
    const inspSrc = readFileSync(new URL('../src/features/inspector/Inspector.tsx', import.meta.url), 'utf8')
    const filesSrc = readFileSync(new URL('../src/features/inspector/FilesTab.tsx', import.meta.url), 'utf8')

    assert.ok(!inspSrc.includes('orca-actbar'), 'Inspector must replace legacy fixed 5-icon orca-actbar with unified tab strip')
    assert.ok(inspSrc.includes('data-testid="workspace-tabbar"'), 'Inspector renders unified top tab strip')
    assert.ok(inspSrc.includes('data-testid="workspace-new-tab"'), 'Inspector renders + button for new tabs')
    assert.ok(inspSrc.includes('data-testid="workspace-launcher"'), 'Inspector renders in-tab launcher to choose what to open')
    assert.ok(!inspSrc.includes('<BrowserWorkspace'), 'Inspector mounts BrowserTab directly as top-level tabs without nested tabbar')
    assert.ok(inspSrc.includes('<BrowserTab'), 'Inspector mounts BrowserTab directly for top-level browser tabs')

    assert.ok(filesSrc.includes('data-testid="files-nav-back"'), 'FilesTab provides in-tab Back history')
    assert.ok(filesSrc.includes('data-testid="files-nav-forward"'), 'FilesTab provides in-tab Forward history')
    assert.ok(filesSrc.includes('data-testid="files-hub-changes"'), 'FilesTab includes Changes as an option inside the Files Hub')
    assert.ok(filesSrc.includes('data-testid="files-toggle-tree"'), 'FilesTab provides collapsible directory tree toggle')
  })
})
