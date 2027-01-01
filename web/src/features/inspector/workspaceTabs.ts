/**
 * Pure multi-tab state machine for the Right Sidebar workspace.
 *
 * Every open window in the right sidebar (Files / File preview / Changes / Terminal / Browser /
 * Subagents / New Tab Launcher) is a top-level tab in a single unified tab strip.
 *
 * Key UX semantics (Scheme B, with Changes integrated inside Files):
 * - No permanent pinned Changes tab on the top bar; Changes lives inside Files as a first-class option
 *   and participates in the tab's in-tab `← →` navigation history.
 * - Clicking `+` opens a lightweight `launcher` tab where the user searches files/paths/URLs or picks
 *   which tool to open inside that tab.
 * - Each `browser` tab owns a host-safe Electron WebContentsView id (`makeBrowserTabId`), respecting
 *   `MAX_BROWSER_TABS` without any nested secondary browser tab bar.
 */
import {
  MAX_BROWSER_TABS,
  makeBrowserTabId,
  normalizeComparableUrl,
  sanitizeBrowserUrl,
  type BrowserTabRecord,
} from './browserTabs.ts'
import type { InspectorTab } from './useInspector'

export const MAX_WORKSPACE_TABS = 24

export type WorkspaceTabKind = 'launcher' | 'files' | 'terminal' | 'browser' | 'subagents' | 'acceptance' | 'info' | 'plugin'

export type FileHistoryEntry =
  | { view: 'hub' }
  | { view: 'changes' }
  | { view: 'file'; fileKey: string; path: string; title?: string }

export interface WorkspaceTab {
  id: string
  kind: WorkspaceTabKind
  /** Registered plugin Inspector tab id when `kind === 'plugin'`. */
  pluginTabId?: string
  /** If this plugin tab replaced a core tab (e.g. `"changes"`), persist it so cold-mount fallback always restores Core `Changes`. */
  replacesCoreTab?: 'changes'
  /** In-tab navigation stack for `files` tabs (`hub` ↔ `changes` ↔ `file`). */
  fileHistory?: FileHistoryEntry[]
  fileHistoryIdx?: number
  /** Whether the collapsible directory tree drawer / split pane is open on this `files` tab. */
  treeOpen?: boolean
  /** Host-safe Electron `WebContentsView` identifier for `browser` tabs. */
  browserId?: string
  initialUrl?: string
  url?: string
  browserTitle?: string
  browserLoading?: boolean
  browserError?: string | null
  /** Stable key per terminal instance so multiple terminal tabs can coexist cleanly. */
  terminalKey?: string
}

export interface WorkspaceTabsState {
  tabs: WorkspaceTab[]
  activeId: string
  seq: number
  browserSeq: number
}

export interface WorkspaceTabMutation {
  state: WorkspaceTabsState
  limitReached?: boolean
  browserLimitReached?: boolean
  invalidUrl?: boolean
  createdId?: string
}

export function currentFileEntry(tab: WorkspaceTab): FileHistoryEntry {
  const hist = tab.fileHistory
  if (!hist || hist.length === 0) return { view: 'hub' }
  const idx = Math.max(0, Math.min(tab.fileHistoryIdx ?? hist.length - 1, hist.length - 1))
  return hist[idx] ?? { view: 'hub' }
}

export function canFileGoBack(tab: WorkspaceTab): boolean {
  if (tab.kind !== 'files' || !tab.fileHistory || tab.fileHistory.length <= 1) return false
  const idx = Math.max(0, Math.min(tab.fileHistoryIdx ?? tab.fileHistory.length - 1, tab.fileHistory.length - 1))
  return idx > 0
}

export function canFileGoForward(tab: WorkspaceTab): boolean {
  if (tab.kind !== 'files' || !tab.fileHistory || tab.fileHistory.length <= 1) return false
  const idx = Math.max(0, Math.min(tab.fileHistoryIdx ?? tab.fileHistory.length - 1, tab.fileHistory.length - 1))
  return idx < tab.fileHistory.length - 1
}

function makeTabId(seq: number): string {
  return `wt_${seq}`
}

function makeFilesTab(
  seq: number,
  initial: FileHistoryEntry | FileHistoryEntry[] = { view: 'hub' },
  treeOpen = false,
): WorkspaceTab {
  const history = Array.isArray(initial) && initial.length > 0 ? initial : [Array.isArray(initial) ? { view: 'hub' as const } : initial]
  return {
    id: makeTabId(seq),
    kind: 'files',
    fileHistory: history,
    fileHistoryIdx: history.length - 1,
    treeOpen,
  }
}

function makeLauncherTab(seq: number): WorkspaceTab {
  return { id: makeTabId(seq), kind: 'launcher' }
}

function makeTerminalTab(seq: number, sessionId: string): WorkspaceTab {
  return { id: makeTabId(seq), kind: 'terminal', terminalKey: `${sessionId}:term_${seq}` }
}

function makeSubagentsTab(seq: number): WorkspaceTab {
  return { id: makeTabId(seq), kind: 'subagents' }
}

function makeAcceptanceTab(seq: number): WorkspaceTab {
  return { id: makeTabId(seq), kind: 'acceptance' }
}

function makeInfoTab(seq: number): WorkspaceTab {
  return { id: makeTabId(seq), kind: 'info' }
}

function makeBrowserTab(seq: number, sessionId: string, browserSeq: number, initialUrl = ''): WorkspaceTab {
  const safeInit = initialUrl.trim() ? (sanitizeBrowserUrl(initialUrl) ?? '') : ''
  return {
    id: makeTabId(seq),
    kind: 'browser',
    browserId: makeBrowserTabId(sessionId, browserSeq),
    initialUrl: safeInit,
    url: '',
    browserTitle: '',
    browserLoading: false,
    browserError: null,
  }
}

function isBlankBrowserTab(tab: WorkspaceTab): boolean {
  return tab.kind === 'browser' && !tab.url && !tab.initialUrl && !tab.browserLoading && !tab.browserError
}

function countBrowserTabs(tabs: readonly WorkspaceTab[]): number {
  let n = 0
  for (const t of tabs) if (t.kind === 'browser') n++
  return n
}

export function isTabAllowed(kind: WorkspaceTabKind, allowedTabs?: readonly InspectorTab[]): boolean {
  if (kind === 'launcher' || kind === 'plugin') return true
  if (!allowedTabs || allowedTabs.length === 0) return true
  return allowedTabs.includes(kind)
}

export function inspectorTabOf(tab: WorkspaceTab | undefined): InspectorTab {
  if (!tab) return 'files'
  if (tab.kind === 'files') {
    return currentFileEntry(tab).view === 'changes' ? 'changes' : 'files'
  }
  if (tab.kind === 'launcher') return 'files'
  if (tab.kind === 'plugin') return tab.pluginTabId ? `plugin:${tab.pluginTabId}` : 'files'
  return tab.kind
}

export interface CreateInitialWorkspaceOptions {
  sessionId: string
  initialTab?: InspectorTab
  allowedTabs?: readonly InspectorTab[]
  activeFile?: { fileKey: string; path: string; title?: string } | null
  legacyBrowserTabs?: readonly BrowserTabRecord[]
}

export function createInitialWorkspaceTabs(opts: CreateInitialWorkspaceOptions): WorkspaceTabsState {
  const { sessionId, initialTab = 'files', allowedTabs, activeFile, legacyBrowserTabs } = opts
  const allowChanges = !allowedTabs || allowedTabs.length === 0 || allowedTabs.includes('changes')
  let seq = 0
  let browserSeq = 0
  const tabs: WorkspaceTab[] = []
  let activeId = ''

  if (initialTab === 'browser' && isTabAllowed('browser', allowedTabs)) {
    const validLegacy = (legacyBrowserTabs ?? []).slice(0, MAX_BROWSER_TABS)
    if (validLegacy.length > 0) {
      for (const bt of validLegacy) {
        seq++
        browserSeq++
        tabs.push({
          id: makeTabId(seq),
          kind: 'browser',
          browserId: bt.id || makeBrowserTabId(sessionId, browserSeq),
          initialUrl: bt.url || bt.initialUrl || '',
          url: bt.url || '',
          browserTitle: bt.title || '',
          browserLoading: false,
          browserError: null,
        })
      }
      activeId = tabs[0]!.id
    } else {
      seq++
      browserSeq++
      const b = makeBrowserTab(seq, sessionId, browserSeq, '')
      tabs.push(b)
      activeId = b.id
    }
  } else if (initialTab === 'terminal' && isTabAllowed('terminal', allowedTabs)) {
    seq++
    const t = makeTerminalTab(seq, sessionId)
    tabs.push(t)
    activeId = t.id
  } else if (initialTab === 'subagents' && isTabAllowed('subagents', allowedTabs)) {
    seq++
    const s = makeSubagentsTab(seq)
    tabs.push(s)
    activeId = s.id
  } else if (initialTab === 'acceptance' && isTabAllowed('acceptance', allowedTabs)) {
    seq++
    const a = makeAcceptanceTab(seq)
    tabs.push(a)
    activeId = a.id
  } else if (initialTab === 'info' && isTabAllowed('info', allowedTabs)) {
    seq++
    const infoTab = makeInfoTab(seq)
    tabs.push(infoTab)
    activeId = infoTab.id
  } else if (initialTab === 'changes' && allowChanges && isTabAllowed('files', allowedTabs)) {
    seq++
    const f = makeFilesTab(seq, [{ view: 'hub' }, { view: 'changes' }], false)
    tabs.push(f)
    activeId = f.id
  } else if (isTabAllowed('files', allowedTabs)) {
    seq++
    const f = activeFile
      ? makeFilesTab(seq, [{ view: 'hub' }, { view: 'file', fileKey: activeFile.fileKey, path: activeFile.path, ...(activeFile.title ? { title: activeFile.title } : {}) }], false)
      : makeFilesTab(seq, { view: 'hub' }, false)
    tabs.push(f)
    activeId = f.id
  } else {
    seq++
    const l = makeLauncherTab(seq)
    tabs.push(l)
    activeId = l.id
  }

  return { tabs, activeId, seq, browserSeq }
}

/** Restore persisted tabs safely, stripping disallowed kinds and resetting transient browser states. */
export function sanitizeWorkspaceTabs(
  saved: WorkspaceTabsState | undefined,
  opts: CreateInitialWorkspaceOptions,
): WorkspaceTabsState {
  if (!saved || !Array.isArray(saved.tabs) || saved.tabs.length === 0) {
    return createInitialWorkspaceTabs(opts)
  }
  const allowChanges = !opts.allowedTabs || opts.allowedTabs.length === 0 || opts.allowedTabs.includes('changes')
  let maxSeq = typeof saved.seq === 'number' && Number.isFinite(saved.seq) ? saved.seq : saved.tabs.length
  let maxBrowserSeq = typeof saved.browserSeq === 'number' && Number.isFinite(saved.browserSeq) ? saved.browserSeq : 0
  const seenIds = new Set<string>()
  const tabs: WorkspaceTab[] = []
  let browserCount = 0

  for (const raw of saved.tabs) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id || seenIds.has(raw.id)) continue
    const kind = raw.kind
    if (kind !== 'launcher' && kind !== 'files' && kind !== 'terminal' && kind !== 'browser' && kind !== 'subagents' && kind !== 'acceptance' && kind !== 'info' && kind !== 'plugin') continue
    if (!isTabAllowed(kind, opts.allowedTabs)) continue

    seenIds.add(raw.id)
    if (kind === 'files') {
      const rawHist = Array.isArray(raw.fileHistory) ? raw.fileHistory : []
      const cleaned: FileHistoryEntry[] = []
      for (const h of rawHist) {
        if (!h || typeof h !== 'object') continue
        if (h.view === 'hub') cleaned.push({ view: 'hub' })
        else if (h.view === 'changes' && allowChanges) cleaned.push({ view: 'changes' })
        else if (h.view === 'file' && typeof h.fileKey === 'string' && h.fileKey && typeof h.path === 'string' && h.path) {
          cleaned.push({ view: 'file', fileKey: h.fileKey, path: h.path, ...(typeof h.title === 'string' && h.title ? { title: h.title } : {}) })
        }
      }
      const history: FileHistoryEntry[] = cleaned.length > 0 ? cleaned : [{ view: 'hub' }]
      const idx = typeof raw.fileHistoryIdx === 'number' && Number.isFinite(raw.fileHistoryIdx)
        ? Math.max(0, Math.min(raw.fileHistoryIdx, history.length - 1))
        : history.length - 1
      tabs.push({
        id: raw.id,
        kind: 'files',
        fileHistory: history,
        fileHistoryIdx: idx,
        treeOpen: raw.treeOpen === true,
      })
    } else if (kind === 'browser') {
      if (browserCount >= MAX_BROWSER_TABS) continue
      browserCount++
      maxBrowserSeq++
      const url = typeof raw.url === 'string' ? raw.url : ''
      const initialUrl = url || (typeof raw.initialUrl === 'string' ? raw.initialUrl : '')
      tabs.push({
        id: raw.id,
        kind: 'browser',
        browserId: typeof raw.browserId === 'string' && raw.browserId ? raw.browserId : makeBrowserTabId(opts.sessionId, maxBrowserSeq),
        initialUrl,
        url,
        browserTitle: typeof raw.browserTitle === 'string' ? raw.browserTitle : '',
        browserLoading: false,
        browserError: null,
      })
    } else if (kind === 'terminal') {
      tabs.push({
        id: raw.id,
        kind: 'terminal',
        terminalKey: typeof raw.terminalKey === 'string' && raw.terminalKey ? raw.terminalKey : `${opts.sessionId}:${raw.id}`,
      })
    } else if (kind === 'plugin') {
      if (typeof raw.pluginTabId === 'string' && raw.pluginTabId.trim()) {
        const normalizedId = raw.pluginTabId.trim().replace(/^community\.orca-git:/, 'community.git-worktree:')
        const replacesCoreTab =
          raw.replacesCoreTab === 'changes' || normalizedId === 'community.git-worktree:worktree-pr'
            ? ('changes' as const)
            : undefined
        tabs.push({
          id: raw.id,
          kind: 'plugin',
          pluginTabId: normalizedId,
          ...(replacesCoreTab ? { replacesCoreTab } : {}),
        })
      }
    } else {
      tabs.push({ id: raw.id, kind })
    }
    if (tabs.length >= MAX_WORKSPACE_TABS) break
  }

  if (tabs.length === 0) return createInitialWorkspaceTabs(opts)
  const activeId = tabs.some((t) => t.id === saved.activeId) ? saved.activeId : tabs[0]!.id
  maxSeq = Math.max(maxSeq, tabs.length)
  return { tabs, activeId, seq: maxSeq, browserSeq: maxBrowserSeq }
}

export function selectWorkspaceTab(state: WorkspaceTabsState, id: string): WorkspaceTabsState {
  if (state.activeId === id) return state
  if (!state.tabs.some((t) => t.id === id)) return state
  return { ...state, activeId: id }
}

export function addLauncherTab(state: WorkspaceTabsState): WorkspaceTabMutation {
  // Reuse an already-active launcher tab rather than piling up identical empty tabs on repeated `+` clicks.
  const active = state.tabs.find((t) => t.id === state.activeId)
  if (active?.kind === 'launcher') {
    return { state, createdId: active.id }
  }
  if (state.tabs.length >= MAX_WORKSPACE_TABS) {
    const existingLauncher = state.tabs.find((t) => t.kind === 'launcher')
    if (existingLauncher) return { state: { ...state, activeId: existingLauncher.id }, createdId: existingLauncher.id }
    return { state, limitReached: true }
  }
  const nextSeq = state.seq + 1
  const created = makeLauncherTab(nextSeq)
  return {
    state: {
      ...state,
      tabs: [...state.tabs, created],
      activeId: created.id,
      seq: nextSeq,
    },
    createdId: created.id,
  }
}

export function closeWorkspaceTab(state: WorkspaceTabsState, id: string): WorkspaceTabsState {
  const index = state.tabs.findIndex((t) => t.id === id)
  if (index < 0) return state
  const remaining = state.tabs.filter((t) => t.id !== id)
  if (remaining.length === 0) {
    const nextSeq = state.seq + 1
    const fresh = makeLauncherTab(nextSeq)
    return { ...state, tabs: [fresh], activeId: fresh.id, seq: nextSeq }
  }
  const activeId = state.activeId === id
    ? remaining[Math.min(index, remaining.length - 1)]!.id
    : state.activeId
  return { ...state, tabs: remaining, activeId }
}

/** Close every workspace tab except `keepId`, activating `keepId`. No-op if not found or already the sole tab. */
export function closeOtherWorkspaceTabs(state: WorkspaceTabsState, keepId: string): WorkspaceTabsState {
  if (state.tabs.length <= 1) return state
  const kept = state.tabs.find((t) => t.id === keepId)
  if (!kept) return state
  return { ...state, tabs: [kept], activeId: kept.id }
}

/** Convert an existing tab (typically a `launcher` tab) into a concrete tool view in place. */
export function convertTabTo(
  state: WorkspaceTabsState,
  tabId: string,
  sessionId: string,
  target:
    | { kind: 'files'; entry?: FileHistoryEntry; treeOpen?: boolean }
    | { kind: 'terminal' }
    | { kind: 'subagents' }
    | { kind: 'acceptance' }
    | { kind: 'info' }
    | { kind: 'plugin'; pluginTabId: string; replacesCoreTab?: 'changes' }
    | { kind: 'browser'; url?: string },
): WorkspaceTabMutation {
  const index = state.tabs.findIndex((t) => t.id === tabId)
  if (index < 0) return { state }

  if (target.kind === 'browser') {
    const rawUrl = (target.url ?? '').trim()
    let safeUrl = ''
    if (rawUrl) {
      const checked = sanitizeBrowserUrl(rawUrl)
      if (!checked) return { state, invalidUrl: true }
      safeUrl = checked
    }
    const currentIsBrowser = state.tabs[index]!.kind === 'browser'
    if (!currentIsBrowser && countBrowserTabs(state.tabs) >= MAX_BROWSER_TABS) {
      return { state, browserLimitReached: true }
    }
    const nextBrowserSeq = state.browserSeq + 1
    const replacement: WorkspaceTab = {
      id: tabId,
      kind: 'browser',
      browserId: makeBrowserTabId(sessionId, nextBrowserSeq),
      initialUrl: safeUrl,
      url: '',
      browserTitle: '',
      browserLoading: false,
      browserError: null,
    }
    const nextTabs = [...state.tabs]
    nextTabs[index] = replacement
    return {
      state: { ...state, tabs: nextTabs, activeId: tabId, browserSeq: nextBrowserSeq },
      createdId: tabId,
    }
  }

  let replacement: WorkspaceTab
  if (target.kind === 'files') {
    const hist: FileHistoryEntry[] = target.entry && target.entry.view !== 'hub'
      ? [{ view: 'hub' }, target.entry]
      : [{ view: 'hub' }]
    replacement = {
      id: tabId,
      kind: 'files',
      fileHistory: hist,
      fileHistoryIdx: hist.length - 1,
      treeOpen: target.treeOpen === true,
    }
  } else if (target.kind === 'terminal') {
    replacement = {
      id: tabId,
      kind: 'terminal',
      terminalKey: `${sessionId}:term_${state.seq + 1}`,
    }
  } else if (target.kind === 'acceptance') {
    replacement = { id: tabId, kind: 'acceptance' }
  } else if (target.kind === 'info') {
    replacement = { id: tabId, kind: 'info' }
  } else if (target.kind === 'plugin') {
    replacement = {
      id: tabId,
      kind: 'plugin',
      pluginTabId: target.pluginTabId,
      ...(target.replacesCoreTab ? { replacesCoreTab: target.replacesCoreTab } : {}),
    }
  } else {
    replacement = { id: tabId, kind: 'subagents' }
  }

  const nextTabs = [...state.tabs]
  nextTabs[index] = replacement
  return {
    state: {
      ...state,
      tabs: nextTabs,
      activeId: tabId,
      seq: target.kind === 'terminal' ? state.seq + 1 : state.seq,
    },
    createdId: tabId,
  }
}

/** Navigate in-place within a `files` tab, pushing onto its `← →` history stack. */
export function pushFileTabEntry(state: WorkspaceTabsState, tabId: string, entry: FileHistoryEntry): WorkspaceTabsState {
  const index = state.tabs.findIndex((t) => t.id === tabId)
  if (index < 0) return state
  const tab = state.tabs[index]!
  if (tab.kind !== 'files') return state

  const hist = tab.fileHistory && tab.fileHistory.length > 0 ? tab.fileHistory : [{ view: 'hub' as const }]
  const idx = Math.max(0, Math.min(tab.fileHistoryIdx ?? hist.length - 1, hist.length - 1))
  const cur = hist[idx]!
  const same =
    cur.view === entry.view
    && (entry.view !== 'file' || (cur.view === 'file' && cur.fileKey === entry.fileKey))
  if (same) {
    // Update title if changed, otherwise no-op.
    if (entry.view === 'file' && cur.view === 'file' && entry.title !== cur.title) {
      const nextHist = [...hist]
      nextHist[idx] = entry
      const nextTabs = [...state.tabs]
      nextTabs[index] = { ...tab, fileHistory: nextHist }
      return { ...state, tabs: nextTabs }
    }
    return state
  }

  const nextHist = [...hist.slice(0, idx + 1), entry].slice(-40)
  const nextTabs = [...state.tabs]
  nextTabs[index] = {
    ...tab,
    fileHistory: nextHist,
    fileHistoryIdx: nextHist.length - 1,
  }
  return { ...state, tabs: nextTabs }
}

export function stepFileTabHistory(state: WorkspaceTabsState, tabId: string, delta: -1 | 1): WorkspaceTabsState {
  const index = state.tabs.findIndex((t) => t.id === tabId)
  if (index < 0) return state
  const tab = state.tabs[index]!
  if (tab.kind !== 'files' || !tab.fileHistory || tab.fileHistory.length <= 1) return state
  const curIdx = Math.max(0, Math.min(tab.fileHistoryIdx ?? tab.fileHistory.length - 1, tab.fileHistory.length - 1))
  const nextIdx = curIdx + delta
  if (nextIdx < 0 || nextIdx >= tab.fileHistory.length) return state
  const nextTabs = [...state.tabs]
  nextTabs[index] = { ...tab, fileHistoryIdx: nextIdx }
  return { ...state, tabs: nextTabs }
}

export function setFileTabTreeOpen(state: WorkspaceTabsState, tabId: string, open: boolean): WorkspaceTabsState {
  const index = state.tabs.findIndex((t) => t.id === tabId)
  if (index < 0) return state
  const tab = state.tabs[index]!
  if (tab.kind !== 'files' || Boolean(tab.treeOpen) === open) return state
  const nextTabs = [...state.tabs]
  nextTabs[index] = { ...tab, treeOpen: open }
  return { ...state, tabs: nextTabs }
}

/** Open or activate a file tab (used for external chat citations, deliverables, or explicit "Open in new tab"). */
export function openFileWorkspaceTab(
  state: WorkspaceTabsState,
  entry: { fileKey: string; path: string; title?: string },
  opts: { inCurrentTab?: boolean; reuseExisting?: boolean; forceNewTab?: boolean } = {},
): WorkspaceTabMutation {
  const fileEntry: FileHistoryEntry = {
    view: 'file',
    fileKey: entry.fileKey,
    path: entry.path,
    ...(entry.title ? { title: entry.title } : {}),
  }

  const active = state.tabs.find((t) => t.id === state.activeId)

  if (!opts.forceNewTab) {
    // 1. In-tab navigation (e.g. clicking a file inside the Files Hub or Directory Tree).
    if (opts.inCurrentTab) {
      if (active?.kind === 'files') {
        return { state: pushFileTabEntry(state, active.id, fileEntry), createdId: active.id }
      }
      if (active?.kind === 'launcher') {
        return convertTabTo(state, active.id, '', { kind: 'files', entry: fileEntry })
      }
    }

    // 2. Reuse an already-open tab currently displaying this exact file.
    if (opts.reuseExisting !== false) {
      const existing = state.tabs.find((t) => {
        if (t.kind !== 'files') return false
        const cur = currentFileEntry(t)
        return cur.view === 'file' && cur.fileKey === entry.fileKey
      })
      if (existing) {
        return { state: selectWorkspaceTab(state, existing.id), createdId: existing.id }
      }
    }

    // 3. Reuse active empty `launcher` tab cleanly.
    if (active?.kind === 'launcher') {
      return convertTabTo(state, active.id, '', { kind: 'files', entry: fileEntry })
    }
  }

  // 4. Open a fresh top-level `files` tab positioned on the requested file (with Hub behind it for `←`).
  if (state.tabs.length >= MAX_WORKSPACE_TABS) {
    // Fallback: navigate the active files tab (or first files tab) in place rather than dropping the open request.
    const fallback = active?.kind === 'files' ? active : state.tabs.find((t) => t.kind === 'files')
    if (fallback) {
      return {
        state: selectWorkspaceTab(pushFileTabEntry(state, fallback.id, fileEntry), fallback.id),
        limitReached: true,
        createdId: fallback.id,
      }
    }
    return { state, limitReached: true }
  }
  const nextSeq = state.seq + 1
  const created = makeFilesTab(nextSeq, [{ view: 'hub' }, fileEntry], false)
  return {
    state: {
      ...state,
      tabs: [...state.tabs, created],
      activeId: created.id,
      seq: nextSeq,
    },
    createdId: created.id,
  }
}

/** Open or activate the integrated Changes view inside a `files` tab. */
export function openChangesWorkspaceTab(state: WorkspaceTabsState): WorkspaceTabMutation {
  // 1. Reuse an existing files tab already viewing Changes.
  const existing = state.tabs.find((t) => t.kind === 'files' && currentFileEntry(t).view === 'changes')
  if (existing) {
    return { state: selectWorkspaceTab(state, existing.id), createdId: existing.id }
  }
  // 2. If active tab is a launcher or files hub, navigate it to Changes.
  const active = state.tabs.find((t) => t.id === state.activeId)
  if (active?.kind === 'launcher') {
    return convertTabTo(state, active.id, '', { kind: 'files', entry: { view: 'changes' } })
  }
  if (active?.kind === 'files' && currentFileEntry(active).view === 'hub') {
    return { state: pushFileTabEntry(state, active.id, { view: 'changes' }), createdId: active.id }
  }
  // 3. Otherwise open a dedicated tab positioned on Changes (with Hub behind it for `←`).
  if (state.tabs.length >= MAX_WORKSPACE_TABS) {
    const anyFiles = active?.kind === 'files' ? active : state.tabs.find((t) => t.kind === 'files')
    if (anyFiles) {
      return {
        state: selectWorkspaceTab(pushFileTabEntry(state, anyFiles.id, { view: 'changes' }), anyFiles.id),
        limitReached: true,
        createdId: anyFiles.id,
      }
    }
    return { state, limitReached: true }
  }
  const nextSeq = state.seq + 1
  const created = makeFilesTab(nextSeq, [{ view: 'hub' }, { view: 'changes' }], false)
  return {
    state: {
      ...state,
      tabs: [...state.tabs, created],
      activeId: created.id,
      seq: nextSeq,
    },
    createdId: created.id,
  }
}

/** Open or focus a Files Hub tab (optionally opening the directory tree, e.g. for `openDirectory` or `Cmd+P`). */
export function openFilesHubWorkspaceTab(
  state: WorkspaceTabsState,
  opts: { treeOpen?: boolean } = {},
): WorkspaceTabMutation {
  const active = state.tabs.find((t) => t.id === state.activeId)
  if (active?.kind === 'files') {
    let next = pushFileTabEntry(state, active.id, { view: 'hub' })
    if (opts.treeOpen !== undefined) next = setFileTabTreeOpen(next, active.id, opts.treeOpen)
    return { state: next, createdId: active.id }
  }
  const existingHub = state.tabs.find((t) => t.kind === 'files' && currentFileEntry(t).view === 'hub')
  if (existingHub) {
    let next = selectWorkspaceTab(state, existingHub.id)
    if (opts.treeOpen !== undefined) next = setFileTabTreeOpen(next, existingHub.id, opts.treeOpen)
    return { state: next, createdId: existingHub.id }
  }
  if (active?.kind === 'launcher') {
    return convertTabTo(state, active.id, '', { kind: 'files', entry: { view: 'hub' }, treeOpen: opts.treeOpen })
  }
  if (state.tabs.length >= MAX_WORKSPACE_TABS) {
    const anyFiles = state.tabs.find((t) => t.kind === 'files')
    if (anyFiles) {
      let next = selectWorkspaceTab(pushFileTabEntry(state, anyFiles.id, { view: 'hub' }), anyFiles.id)
      if (opts.treeOpen !== undefined) next = setFileTabTreeOpen(next, anyFiles.id, opts.treeOpen)
      return { state: next, limitReached: true, createdId: anyFiles.id }
    }
    return { state, limitReached: true }
  }
  const nextSeq = state.seq + 1
  const created = makeFilesTab(nextSeq, { view: 'hub' }, opts.treeOpen === true)
  return {
    state: {
      ...state,
      tabs: [...state.tabs, created],
      activeId: created.id,
      seq: nextSeq,
    },
    createdId: created.id,
  }
}

/** Open or focus a top-level Browser tab for a URL (reuses normalized URL or blank browser/launcher tab). */
export function openBrowserWorkspaceTab(
  state: WorkspaceTabsState,
  sessionId: string,
  rawUrl: string,
  opts: { reuseExisting?: boolean } = {},
): WorkspaceTabMutation {
  const trimmed = rawUrl.trim()
  const safeUrl = trimmed ? sanitizeBrowserUrl(trimmed) : ''
  if (trimmed && !safeUrl) {
    return { state, invalidUrl: true }
  }
  const comparable = safeUrl ? normalizeComparableUrl(safeUrl) : ''

  // 1. Reuse an already-open healthy browser tab showing the exact same normalized URL.
  if (comparable && opts.reuseExisting !== false) {
    const existing = state.tabs.find((t) => {
      if (t.kind !== 'browser' || t.browserError) return false
      const cur = normalizeComparableUrl(t.url || t.initialUrl || '')
      return cur !== '' && cur === comparable
    })
    if (existing) {
      return { state: selectWorkspaceTab(state, existing.id), createdId: existing.id }
    }
  }

  // 2. Reuse active blank browser tab or active launcher tab in place.
  const active = state.tabs.find((t) => t.id === state.activeId)
  if (active && (isBlankBrowserTab(active) || active.kind === 'launcher')) {
    return convertTabTo(state, active.id, sessionId, { kind: 'browser', url: safeUrl || '' })
  }

  // 3. Enforce MAX_BROWSER_TABS (reusing any other blank browser tab before returning browserLimitReached).
  if (countBrowserTabs(state.tabs) >= MAX_BROWSER_TABS) {
    const blankBrowser = state.tabs.find(isBlankBrowserTab)
    if (blankBrowser) {
      return convertTabTo(state, blankBrowser.id, sessionId, { kind: 'browser', url: safeUrl || '' })
    }
    return { state, browserLimitReached: true }
  }

  if (state.tabs.length >= MAX_WORKSPACE_TABS) {
    return { state, limitReached: true }
  }

  const nextSeq = state.seq + 1
  const nextBrowserSeq = state.browserSeq + 1
  const created = makeBrowserTab(nextSeq, sessionId, nextBrowserSeq, safeUrl || '')
  return {
    state: {
      ...state,
      tabs: [...state.tabs, created],
      activeId: created.id,
      seq: nextSeq,
      browserSeq: nextBrowserSeq,
    },
    createdId: created.id,
  }
}

export function updateBrowserWorkspaceTab(
  state: WorkspaceTabsState,
  tabId: string,
  patch: { url?: string; title?: string; loading?: boolean; error?: string | null },
): WorkspaceTabsState {
  const index = state.tabs.findIndex((t) => t.id === tabId)
  if (index < 0) return state
  const prev = state.tabs[index]!
  if (prev.kind !== 'browser') return state
  const next: WorkspaceTab = {
    ...prev,
    ...(patch.url !== undefined ? { url: patch.url } : {}),
    ...(patch.title !== undefined ? { browserTitle: patch.title } : {}),
    ...(patch.loading !== undefined ? { browserLoading: patch.loading } : {}),
    ...(patch.error !== undefined ? { browserError: patch.error } : {}),
  }
  if (
    next.url === prev.url
    && next.browserTitle === prev.browserTitle
    && next.browserLoading === prev.browserLoading
    && next.browserError === prev.browserError
  ) {
    return state
  }
  const nextTabs = [...state.tabs]
  nextTabs[index] = next
  return { ...state, tabs: nextTabs }
}

export function openSingletonWorkspaceTab(
  state: WorkspaceTabsState,
  sessionId: string,
  kind: 'terminal' | 'subagents' | 'acceptance' | 'info',
): WorkspaceTabMutation {
  const existing = state.tabs.find((t) => t.kind === kind)
  if (existing) {
    return { state: selectWorkspaceTab(state, existing.id), createdId: existing.id }
  }
  const active = state.tabs.find((t) => t.id === state.activeId)
  if (active?.kind === 'launcher') {
    return convertTabTo(state, active.id, sessionId, { kind })
  }
  if (state.tabs.length >= MAX_WORKSPACE_TABS) {
    return { state, limitReached: true }
  }
  const nextSeq = state.seq + 1
  const created =
    kind === 'terminal'
      ? makeTerminalTab(nextSeq, sessionId)
      : kind === 'acceptance'
        ? makeAcceptanceTab(nextSeq)
        : kind === 'info'
          ? makeInfoTab(nextSeq)
          : makeSubagentsTab(nextSeq)
  return {
    state: {
      ...state,
      tabs: [...state.tabs, created],
      activeId: created.id,
      seq: nextSeq,
    },
    createdId: created.id,
  }
}

/** Remove closed file keys from file-tab histories so closed files never render dead entries. */
export function pruneClosedFileFromWorkspaceTabs(state: WorkspaceTabsState, closedFileKey: string): WorkspaceTabsState {
  let changed = false
  const nextTabs = state.tabs.map((tab) => {
    if (tab.kind !== 'files' || !tab.fileHistory) return tab
    const cur = currentFileEntry(tab)
    const filtered = tab.fileHistory.filter((h) => !(h.view === 'file' && h.fileKey === closedFileKey))
    if (filtered.length === tab.fileHistory.length) return tab
    changed = true
    const history: FileHistoryEntry[] = filtered.length > 0 ? filtered : [{ view: 'hub' }]
    const nextIdx = cur.view === 'file' && cur.fileKey === closedFileKey
      ? history.length - 1
      : Math.max(0, Math.min(tab.fileHistoryIdx ?? history.length - 1, history.length - 1))
    return { ...tab, fileHistory: history, fileHistoryIdx: nextIdx }
  })
  return changed ? { ...state, tabs: nextTabs } : state
}

export const MAX_TERMINAL_TABS = 6

/** Always opens a fresh Terminal tab (up to MAX_TERMINAL_TABS & MAX_WORKSPACE_TABS) for multi-terminal support (Batch 4 · G2.4). */
export function openNewTerminalWorkspaceTab(
  state: WorkspaceTabsState,
  sessionId: string,
): WorkspaceTabMutation & { terminalLimitReached?: boolean } {
  const existingTerminals = state.tabs.filter((t) => t.kind === 'terminal').length
  if (existingTerminals >= MAX_TERMINAL_TABS) {
    return { state, terminalLimitReached: true }
  }
  const active = state.tabs.find((t) => t.id === state.activeId)
  if (active?.kind === 'launcher') {
    return convertTabTo(state, active.id, sessionId, { kind: 'terminal' })
  }
  if (state.tabs.length >= MAX_WORKSPACE_TABS) {
    return { state, limitReached: true }
  }
  const nextSeq = state.seq + 1
  const created = makeTerminalTab(nextSeq, sessionId)
  return {
    state: {
      ...state,
      tabs: [...state.tabs, created],
      activeId: created.id,
      seq: nextSeq,
    },
    createdId: created.id,
  }
}
