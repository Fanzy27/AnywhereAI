/**
 * Pure multi-tab state machine for the Right Sidebar embedded browser.
 * Keeps tab IDs strictly within desktop `browser-host.cjs` constraints (`/^[A-Za-z0-9_-]{1,100}$/`, `MAX_TABS = 12`).
 */
export const MAX_BROWSER_TABS = 12

export interface BrowserTabRecord {
  id: string
  initialUrl: string
  url: string
  title: string
  loading: boolean
  error: string | null
}

export interface BrowserTabsState {
  tabs: BrowserTabRecord[]
  activeId: string
  seq: number
}

export interface BrowserTabMutation {
  state: BrowserTabsState
  limitReached: boolean
  createdId?: string
  invalidUrl?: boolean
}

/** Generate a host-safe tab identifier matching `/^[A-Za-z0-9_-]{1,100}$/`. */
export function makeBrowserTabId(sessionId: string, seq: number): string {
  const safeSession = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'session'
  return `b_${safeSession}_${seq}`
}

const EXPLICIT_SCHEME_RE = /^[A-Za-z][A-Za-z\d+.-]*:(?!\d+(?:[/?#]|$))/

/**
 * Validate and normalize a user/agent-supplied browser URL.
 * Allows only `http:` and `https:` URLs without embedded credentials, rejecting `javascript:`, `file:`, `data:`,
 * `chrome:`, control characters, and whitespace. Bare hostnames (e.g. `docs.example.org/guide`) default to `https://`.
 */
export function sanitizeBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null
  const hasExplicitScheme = EXPLICIT_SCHEME_RE.test(trimmed)
  const candidate = hasExplicitScheme ? trimmed : `https://${trimmed}`
  try {
    const u = new URL(candidate)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (u.username || u.password) return null
    if (!u.hostname) return null
    return hasExplicitScheme ? trimmed : candidate
  } catch {
    return null
  }
}

/** Normalize an HTTP(S) URL for tab deduplication (e.g. `https://example.com` === `https://example.com/`). */
export function normalizeComparableUrl(raw: string): string {
  const safe = sanitizeBrowserUrl(raw)
  if (!safe) return ''
  try {
    return new URL(safe).href
  } catch {
    return ''
  }
}

function isBlankTab(tab: BrowserTabRecord): boolean {
  return !tab.url && !tab.initialUrl && !tab.loading && !tab.error
}

function createTab(sessionId: string, seq: number, initialUrl = ''): BrowserTabRecord {
  const safeInitial = initialUrl.trim() ? (sanitizeBrowserUrl(initialUrl) ?? '') : ''
  return {
    id: makeBrowserTabId(sessionId, seq),
    initialUrl: safeInitial,
    url: '',
    title: '',
    loading: false,
    error: null,
  }
}

export function createInitialBrowserTabs(sessionId: string, initialUrl = ''): BrowserTabsState {
  const first = createTab(sessionId, 1, initialUrl)
  return { tabs: [first], activeId: first.id, seq: 1 }
}

export function addBlankBrowserTab(state: BrowserTabsState, sessionId: string): BrowserTabMutation {
  if (state.tabs.length >= MAX_BROWSER_TABS) {
    return { state, limitReached: true }
  }
  const nextSeq = state.seq + 1
  const tab = createTab(sessionId, nextSeq, '')
  return {
    state: {
      tabs: [...state.tabs, tab],
      activeId: tab.id,
      seq: nextSeq,
    },
    limitReached: false,
    createdId: tab.id,
  }
}

export function openBrowserUrlTab(
  state: BrowserTabsState,
  sessionId: string,
  rawUrl: string,
  opts: { reuseExisting?: boolean } = {},
): BrowserTabMutation {
  const trimmed = rawUrl.trim()
  if (!trimmed) return { state, limitReached: false }
  const url = sanitizeBrowserUrl(trimmed)
  if (!url) return { state, limitReached: false, invalidUrl: true }
  const comparable = normalizeComparableUrl(url)

  // 1. Optionally activate an already-open healthy tab displaying the exact same URL.
  if (opts.reuseExisting !== false) {
    const existing = state.tabs.find((tab) => {
      if (tab.error) return false
      const current = normalizeComparableUrl(tab.url || tab.initialUrl)
      return current !== '' && current === comparable
    })
    if (existing) {
      return {
        state: existing.id === state.activeId ? state : { ...state, activeId: existing.id },
        limitReached: false,
      }
    }
  }

  // 2. Reuse the currently active tab in place if it is completely blank (avoids stray empty tabs).
  const activeIndex = state.tabs.findIndex((tab) => tab.id === state.activeId)
  if (activeIndex >= 0 && isBlankTab(state.tabs[activeIndex]!)) {
    const nextSeq = state.seq + 1
    const replacement = createTab(sessionId, nextSeq, url)
    const nextTabs = [...state.tabs]
    nextTabs[activeIndex] = replacement
    return {
      state: { tabs: nextTabs, activeId: replacement.id, seq: nextSeq },
      limitReached: false,
      createdId: replacement.id,
    }
  }

  // 3. Respect MAX_BROWSER_TABS (reuse any other blank tab before failing with limitReached).
  if (state.tabs.length >= MAX_BROWSER_TABS) {
    const blankIndex = state.tabs.findIndex(isBlankTab)
    if (blankIndex >= 0) {
      const nextSeq = state.seq + 1
      const replacement = createTab(sessionId, nextSeq, url)
      const nextTabs = [...state.tabs]
      nextTabs[blankIndex] = replacement
      return {
        state: { tabs: nextTabs, activeId: replacement.id, seq: nextSeq },
        limitReached: false,
        createdId: replacement.id,
      }
    }
    return { state, limitReached: true }
  }

  // 4. Append and activate a new tab right beside the others.
  const nextSeq = state.seq + 1
  const created = createTab(sessionId, nextSeq, url)
  return {
    state: {
      tabs: [...state.tabs, created],
      activeId: created.id,
      seq: nextSeq,
    },
    limitReached: false,
    createdId: created.id,
  }
}

export function selectBrowserTab(state: BrowserTabsState, id: string): BrowserTabsState {
  if (state.activeId === id) return state
  if (!state.tabs.some((tab) => tab.id === id)) return state
  return { ...state, activeId: id }
}

export function closeBrowserTab(state: BrowserTabsState, sessionId: string, id: string): BrowserTabsState {
  const index = state.tabs.findIndex((tab) => tab.id === id)
  if (index < 0) return state
  const remaining = state.tabs.filter((tab) => tab.id !== id)
  if (remaining.length === 0) {
    const nextSeq = state.seq + 1
    const fresh = createTab(sessionId, nextSeq, '')
    return { tabs: [fresh], activeId: fresh.id, seq: nextSeq }
  }
  const activeId = state.activeId === id
    ? remaining[Math.min(index, remaining.length - 1)]!.id
    : state.activeId
  return { ...state, tabs: remaining, activeId }
}

export function updateBrowserTabState(
  state: BrowserTabsState,
  id: string,
  patch: Partial<Pick<BrowserTabRecord, 'url' | 'title' | 'loading' | 'error'>>,
): BrowserTabsState {
  const index = state.tabs.findIndex((tab) => tab.id === id)
  if (index < 0) return state
  const prev = state.tabs[index]!
  const next: BrowserTabRecord = {
    ...prev,
    ...(patch.url !== undefined ? { url: patch.url } : {}),
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.loading !== undefined ? { loading: patch.loading } : {}),
    ...(patch.error !== undefined ? { error: patch.error } : {}),
  }
  if (
    next.url === prev.url
    && next.title === prev.title
    && next.loading === prev.loading
    && next.error === prev.error
  ) {
    return state
  }
  const nextTabs = [...state.tabs]
  nextTabs[index] = next
  return { ...state, tabs: nextTabs }
}

export function browserTabLabel(tab: Pick<BrowserTabRecord, 'title' | 'url' | 'initialUrl'>, emptyLabel: string): string {
  const title = tab.title.trim()
  if (title) return title
  const raw = (tab.url || tab.initialUrl).trim()
  if (!raw) return emptyLabel
  try {
    const u = new URL(/^[A-Za-z][A-Za-z\d+.-]*:/.test(raw) ? raw : `https://${raw}`)
    return u.hostname || raw
  } catch {
    return raw
  }
}

export function activeBrowserTabCount(tabs: readonly BrowserTabRecord[]): number {
  const loaded = tabs.filter((tab) => !isBlankTab(tab)).length
  return loaded > 0 ? loaded : tabs.length > 1 ? tabs.length : 0
}
