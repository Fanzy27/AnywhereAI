/**
 * Pure state & persistence helpers for Obsidian-style Docs workspace:
 * multi-tabs, back/forward history, last-opened document memory, and fuzzy Quick Switcher ranking.
 * Stored strictly in localStorage — never writes proprietary metadata into Markdown files.
 */

export const DOCS_TABS_STORAGE_KEY = 'aa.docs.tabs.v1'
export const DOCS_LAST_DOC_STORAGE_KEY = 'aa.docs.lastDoc.v1'
export const MAX_DOCS_TABS = 12
export const MAX_DOCS_HISTORY = 50

export interface DocsWorkspaceState {
  tabs: string[]
  history: string[]
  histIdx: number
  lastDocPath: string | null
}

function readStorage(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    /* ignore quota / privacy mode */
  }
}

export function loadDocsWorkspaceState(): DocsWorkspaceState {
  let tabs: string[] = []
  try {
    const raw = JSON.parse(readStorage(DOCS_TABS_STORAGE_KEY) || 'null') as unknown
    if (Array.isArray(raw)) {
      const seen = new Set<string>()
      for (const item of raw) {
        if (typeof item === 'string' && item.trim() && !seen.has(item)) {
          seen.add(item)
          tabs.push(item)
          if (tabs.length >= MAX_DOCS_TABS) break
        }
      }
    }
  } catch {
    tabs = []
  }
  const rawLast = readStorage(DOCS_LAST_DOC_STORAGE_KEY)
  const lastDocPath = rawLast && rawLast.trim() ? rawLast.trim() : (tabs[tabs.length - 1] ?? null)
  return {
    tabs,
    history: lastDocPath ? [lastDocPath] : [],
    histIdx: lastDocPath ? 0 : -1,
    lastDocPath,
  }
}

export function saveDocsWorkspaceState(state: Pick<DocsWorkspaceState, 'tabs' | 'lastDocPath'>): void {
  writeStorage(DOCS_TABS_STORAGE_KEY, JSON.stringify(state.tabs.slice(0, MAX_DOCS_TABS)))
  writeStorage(DOCS_LAST_DOC_STORAGE_KEY, state.lastDocPath)
}

export function openDocInWorkspace(
  state: DocsWorkspaceState,
  path: string,
  opts: { pushHistory?: boolean } = {},
): DocsWorkspaceState {
  const pushHistory = opts.pushHistory ?? true
  let tabs = state.tabs
  if (!tabs.includes(path)) {
    tabs = [...tabs, path]
    if (tabs.length > MAX_DOCS_TABS) {
      tabs = tabs.slice(tabs.length - MAX_DOCS_TABS)
    }
  }
  let history = state.history
  let histIdx = state.histIdx
  if (pushHistory) {
    const cur = histIdx >= 0 && histIdx < history.length ? history[histIdx] : undefined
    if (cur !== path) {
      const base = histIdx >= 0 ? history.slice(0, histIdx + 1) : []
      history = [...base, path]
      if (history.length > MAX_DOCS_HISTORY) {
        history = history.slice(history.length - MAX_DOCS_HISTORY)
      }
      histIdx = history.length - 1
    }
  }
  if (tabs === state.tabs && history === state.history && histIdx === state.histIdx && state.lastDocPath === path) {
    return state
  }
  return { tabs, history, histIdx, lastDocPath: path }
}

export function closeDocTab(
  state: DocsWorkspaceState,
  path: string,
  activePath?: string,
): { nextState: DocsWorkspaceState; nextPath: string | null } {
  const idx = state.tabs.indexOf(path)
  if (idx < 0) {
    return { nextState: state, nextPath: activePath ?? state.lastDocPath }
  }
  const tabs = state.tabs.filter((p) => p !== path)
  let nextPath: string | null
  if (activePath === path) {
    nextPath = tabs[Math.min(idx, tabs.length - 1)] ?? null
  } else {
    nextPath = activePath ?? state.lastDocPath
    if (nextPath === path) nextPath = tabs[tabs.length - 1] ?? null
  }
  const lastDocPath = state.lastDocPath === path ? nextPath : state.lastDocPath
  return {
    nextState: { ...state, tabs, lastDocPath },
    nextPath,
  }
}

export function stepWorkspaceHistory(
  state: DocsWorkspaceState,
  delta: -1 | 1,
): { nextState: DocsWorkspaceState; targetPath: string | null } {
  const nextIdx = state.histIdx + delta
  if (nextIdx < 0 || nextIdx >= state.history.length) {
    return { nextState: state, targetPath: null }
  }
  const targetPath = state.history[nextIdx] ?? null
  if (!targetPath) return { nextState: state, targetPath: null }
  const opened = openDocInWorkspace(state, targetPath, { pushHistory: false })
  return {
    nextState: { ...opened, histIdx: nextIdx },
    targetPath,
  }
}

function mapMovedPath(p: string, from: string, to: string): string {
  if (p === from) return to
  if (p.startsWith(from + '/')) return `${to}${p.slice(from.length)}`
  return p
}

export function rewriteWorkspacePath(state: DocsWorkspaceState, from: string, to: string): DocsWorkspaceState {
  if (!from || !to || from === to) return state
  const dedupe = (list: string[]): string[] => {
    const out: string[] = []
    for (const item of list) {
      if (!out.includes(item)) out.push(item)
    }
    return out
  }
  const tabs = dedupe(state.tabs.map((p) => mapMovedPath(p, from, to)))
  const history = state.history.map((p) => mapMovedPath(p, from, to))
  const lastDocPath = state.lastDocPath ? mapMovedPath(state.lastDocPath, from, to) : null
  return { ...state, tabs, history, lastDocPath }
}

export function removeWorkspacePath(state: DocsWorkspaceState, removedPath: string): DocsWorkspaceState {
  const matches = (p: string) => p === removedPath || p.startsWith(removedPath + '/')
  const tabs = state.tabs.filter((p) => !matches(p))
  const history: string[] = []
  let histIdx = -1
  state.history.forEach((p, idx) => {
    if (matches(p)) return
    if (history[history.length - 1] === p) {
      if (idx <= state.histIdx) histIdx = history.length - 1
      return
    }
    history.push(p)
    if (idx <= state.histIdx) histIdx = history.length - 1
  })
  const lastDocPath = state.lastDocPath && matches(state.lastDocPath) ? (tabs[tabs.length - 1] ?? null) : state.lastDocPath
  return { tabs, history, histIdx, lastDocPath }
}

export function pruneMissingTabs(state: DocsWorkspaceState, validPaths: ReadonlySet<string>): DocsWorkspaceState {
  if (validPaths.size === 0) return state
  const tabs = state.tabs.filter((p) => validPaths.has(p))
  const lastDocPath = state.lastDocPath && validPaths.has(state.lastDocPath)
    ? state.lastDocPath
    : (tabs[tabs.length - 1] ?? null)
  if (tabs.length === state.tabs.length && lastDocPath === state.lastDocPath) return state
  return { ...state, tabs, lastDocPath }
}

export interface QuickSwitchItem {
  path: string
  title: string
  crumb: string
  type: string
  pinned: boolean
  ago: number
  byAgent: boolean
}

/** Fuzzy/substring scorer for Quick Switcher (`⌘O`). Returns null when query does not match. */
export function scoreQuickSwitchDoc(item: QuickSwitchItem, rawQuery: string): number | null {
  const q = rawQuery.trim().toLowerCase()
  if (!q) {
    return (item.pinned ? 1_000_000 : 0) - item.ago
  }
  const title = item.title.toLowerCase()
  const path = item.path.toLowerCase()
  const crumb = item.crumb.toLowerCase()
  if (title === q) return 10_000 - item.ago * 0.001
  if (title.startsWith(q)) return 8_000 - title.length - item.ago * 0.001
  const ti = title.indexOf(q)
  if (ti >= 0) return 6_000 - ti * 10 - item.ago * 0.001
  const pi = path.indexOf(q)
  if (pi >= 0) return 4_000 - pi * 5 - item.ago * 0.001
  const ci = crumb.indexOf(q)
  if (ci >= 0) return 3_000 - ci * 5 - item.ago * 0.001
  // Subsequence fuzzy match on title
  let qi = 0
  let gap = 0
  for (let i = 0; i < title.length && qi < q.length; i++) {
    if (title[i] === q[qi]) qi++
    else if (qi > 0) gap++
  }
  if (qi === q.length) return 1_500 - gap * 8 - item.ago * 0.001
  return null
}
