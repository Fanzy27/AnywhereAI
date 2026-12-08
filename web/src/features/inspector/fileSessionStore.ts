/**
 * Module-level per-session cache (plus optional lightweight localStorage persistence for reload
 * survival) for Inspector open files, active preview tab, and per-tab UI state.
 *
 * Switching conversations in Chat unmounts/remounts `<Conversation key={selected.id}>`, so keeping
 * Inspector state in React component state alone wipes it on every switch. This LRU store preserves
 * each session's open files, selected tab (`activePath`), `blob:` object URLs, file preview modes,
 * Explorer state, Changes diff expansion, Subagent selection, Browser tabs, and mobile preview state
 * across switches while strictly isolating sessions and hubs from one another.
 */
import type { DirEntry, FileSource, OpenFile } from './useInspector'
import type { BrowserTabsState } from './browserTabs'
import type { FileHistoryEntry, WorkspaceTab, WorkspaceTabsState } from './workspaceTabs'

export const MAX_INSPECTOR_FILE_SESSIONS = 48
export const INSPECTOR_FILES_STORAGE_KEY = 'aa.inspector.files.v1'
export const INSPECTOR_FILES_STORAGE_VERSION = 1

export type FilePreviewMode = 'preview' | 'source'

export interface SessionFilesSnapshot {
  files: OpenFile[]
  activePath: string | null
}

export interface SessionDirCacheEntry {
  entries: DirEntry[]
  error: string | null
  errorDetails?: Record<string, unknown>
  errorMessage?: string
  loading: boolean
}

export interface SessionExplorerState {
  viewMode: 'tree' | 'delivered'
  rootPath?: string
  filterQuery: string
  showDotfiles: boolean
  expandedDirs: string[]
  deliveredOpen: boolean
  openEditorsOpen: boolean
  dirCache?: Record<string, SessionDirCacheEntry>
}

export interface SessionInspectorUiState {
  explorer?: SessionExplorerState
  fileViewModes?: Record<string, FilePreviewMode>
  selectedSubagentId?: string | null
  activeDiffPath?: string | null
  expandedDiffs?: Record<string, boolean>
  browserTabs?: BrowserTabsState
  workspaceTabs?: WorkspaceTabsState
  mobileFileOpen?: boolean
}

interface CacheEntry {
  files: OpenFile[]
  activePath: string | null
  ownedBlobs: Map<string, string>
  ui: SessionInspectorUiState
}

interface PersistedOpenFile {
  id?: string
  path: string
  deviceId?: string
  deviceName?: string
  title?: string
  description?: string
  line?: number
  source: FileSource
  at: number
}

interface PersistedSessionRecord {
  files: PersistedOpenFile[]
  activePath: string | null
  fileViewModes?: Record<string, FilePreviewMode>
  explorer?: Omit<SessionExplorerState, 'dirCache'>
  selectedSubagentId?: string | null
  activeDiffPath?: string | null
  expandedDiffs?: Record<string, boolean>
  browserTabs?: BrowserTabsState
  workspaceTabs?: WorkspaceTabsState
  mobileFileOpen?: boolean
  updatedAt: number
}

interface StoredFilesMap {
  version: typeof INSPECTOR_FILES_STORAGE_VERSION
  sessions: Record<string, PersistedSessionRecord>
}

const entries = new Map<string, CacheEntry>()
const pinnedCounts = new Map<string, number>()
const persistKeyByCacheKey = new Map<string, string>()
let persistedCache: Map<string, PersistedSessionRecord> | null = null
let monotonicClock = 0

function nextTimestamp(): number {
  const now = Date.now()
  monotonicClock = now > monotonicClock ? now : monotonicClock + 1
  return monotonicClock
}

function fileKeyOf(file: { id?: string; path: string; deviceId?: string }): string {
  if (file.id) return file.id
  if (file.deviceId) return `device:${file.deviceId}:${file.path}`
  return file.path
}

function getStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function loadPersistedMap(): Map<string, PersistedSessionRecord> {
  if (persistedCache) return persistedCache
  persistedCache = new Map()
  const storage = getStorage()
  if (!storage) return persistedCache
  try {
    const raw = storage.getItem(INSPECTOR_FILES_STORAGE_KEY)
    if (!raw) return persistedCache
    const parsed = JSON.parse(raw) as Partial<StoredFilesMap> | null
    if (
      parsed
      && typeof parsed === 'object'
      && parsed.version === INSPECTOR_FILES_STORAGE_VERSION
      && parsed.sessions
      && typeof parsed.sessions === 'object'
    ) {
      for (const [k, v] of Object.entries(parsed.sessions)) {
        if (!k || !v || typeof v !== 'object') continue
        const rec = v as Partial<PersistedSessionRecord>
        const rawFiles = Array.isArray(rec.files) ? rec.files : []
        const files: PersistedOpenFile[] = []
        for (const item of rawFiles) {
          if (!item || typeof item !== 'object' || typeof item.path !== 'string' || !item.path) continue
          files.push({
            ...(typeof item.id === 'string' && item.id ? { id: item.id } : {}),
            path: item.path,
            ...(typeof item.deviceId === 'string' && item.deviceId ? { deviceId: item.deviceId } : {}),
            ...(typeof item.deviceName === 'string' && item.deviceName ? { deviceName: item.deviceName } : {}),
            ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
            ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
            ...(typeof item.line === 'number' && Number.isFinite(item.line) ? { line: item.line } : {}),
            source: item.source === 'agent' ? 'agent' : 'user',
            at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0,
          })
        }
        const activePath = typeof rec.activePath === 'string' && files.some((f) => fileKeyOf(f) === rec.activePath)
          ? rec.activePath
          : null
        const fileViewModes: Record<string, FilePreviewMode> = {}
        if (rec.fileViewModes && typeof rec.fileViewModes === 'object') {
          for (const [fk, mode] of Object.entries(rec.fileViewModes)) {
            if ((mode === 'preview' || mode === 'source') && files.some((f) => fileKeyOf(f) === fk)) {
              fileViewModes[fk] = mode
            }
          }
        }
        let explorer: Omit<SessionExplorerState, 'dirCache'> | undefined
        if (rec.explorer && typeof rec.explorer === 'object') {
          const ex = rec.explorer
          explorer = {
            viewMode: ex.viewMode === 'delivered' ? 'delivered' : 'tree',
            ...(typeof ex.rootPath === 'string' && ex.rootPath ? { rootPath: ex.rootPath } : {}),
            filterQuery: typeof ex.filterQuery === 'string' ? ex.filterQuery : '',
            showDotfiles: ex.showDotfiles !== false,
            expandedDirs: Array.isArray(ex.expandedDirs) ? ex.expandedDirs.filter((d): d is string => typeof d === 'string') : [],
            deliveredOpen: ex.deliveredOpen !== false,
            openEditorsOpen: ex.openEditorsOpen !== false,
          }
        }
        let expandedDiffs: Record<string, boolean> | undefined
        if (rec.expandedDiffs && typeof rec.expandedDiffs === 'object') {
          const cleaned: Record<string, boolean> = {}
          for (const [p, val] of Object.entries(rec.expandedDiffs)) {
            if (typeof val === 'boolean') cleaned[p] = val
          }
          if (Object.keys(cleaned).length > 0) expandedDiffs = cleaned
        }
        let browserTabs: BrowserTabsState | undefined
        if (
          rec.browserTabs
          && typeof rec.browserTabs === 'object'
          && Array.isArray(rec.browserTabs.tabs)
          && rec.browserTabs.tabs.length > 0
          && typeof rec.browserTabs.activeId === 'string'
        ) {
          const tabs = rec.browserTabs.tabs
            .filter((t) => t && typeof t === 'object' && typeof t.id === 'string' && t.id)
            .map((t) => ({
              id: t.id,
              initialUrl: typeof t.url === 'string' && t.url ? t.url : (typeof t.initialUrl === 'string' ? t.initialUrl : ''),
              url: typeof t.url === 'string' ? t.url : '',
              title: typeof t.title === 'string' ? t.title : '',
              loading: false,
              error: null,
            }))
          if (tabs.length > 0) {
            const activeId = tabs.some((t) => t.id === rec.browserTabs!.activeId) ? rec.browserTabs.activeId : tabs[0]!.id
            const seq = typeof rec.browserTabs.seq === 'number' && Number.isFinite(rec.browserTabs.seq) ? rec.browserTabs.seq : tabs.length
            browserTabs = { tabs, activeId, seq }
          }
        }
        let workspaceTabs: WorkspaceTabsState | undefined
        if (
          rec.workspaceTabs
          && typeof rec.workspaceTabs === 'object'
          && Array.isArray(rec.workspaceTabs.tabs)
          && rec.workspaceTabs.tabs.length > 0
          && typeof rec.workspaceTabs.activeId === 'string'
        ) {
          const parsedTabs: WorkspaceTab[] = []
          for (const rawTab of rec.workspaceTabs.tabs) {
            if (!rawTab || typeof rawTab !== 'object' || typeof rawTab.id !== 'string' || !rawTab.id) continue
            const kind = rawTab.kind
            if (kind !== 'launcher' && kind !== 'files' && kind !== 'terminal' && kind !== 'browser' && kind !== 'subagents' && kind !== 'acceptance') continue
            if (kind === 'files') {
              const rawHist = Array.isArray(rawTab.fileHistory) ? rawTab.fileHistory : []
              const cleanedHist: FileHistoryEntry[] = []
              for (const h of rawHist) {
                if (!h || typeof h !== 'object') continue
                if (h.view === 'hub') cleanedHist.push({ view: 'hub' })
                else if (h.view === 'changes') cleanedHist.push({ view: 'changes' })
                else if (h.view === 'file' && typeof h.fileKey === 'string' && h.fileKey && typeof h.path === 'string' && h.path) {
                  cleanedHist.push({ view: 'file', fileKey: h.fileKey, path: h.path, ...(typeof h.title === 'string' && h.title ? { title: h.title } : {}) })
                }
              }
              const history: FileHistoryEntry[] = cleanedHist.length > 0 ? cleanedHist : [{ view: 'hub' }]
              const idx = typeof rawTab.fileHistoryIdx === 'number' && Number.isFinite(rawTab.fileHistoryIdx)
                ? Math.max(0, Math.min(rawTab.fileHistoryIdx, history.length - 1))
                : history.length - 1
              parsedTabs.push({
                id: rawTab.id,
                kind: 'files',
                fileHistory: history,
                fileHistoryIdx: idx,
                treeOpen: rawTab.treeOpen === true,
              })
            } else if (kind === 'browser') {
              const url = typeof rawTab.url === 'string' ? rawTab.url : ''
              parsedTabs.push({
                id: rawTab.id,
                kind: 'browser',
                ...(typeof rawTab.browserId === 'string' && rawTab.browserId ? { browserId: rawTab.browserId } : {}),
                initialUrl: url || (typeof rawTab.initialUrl === 'string' ? rawTab.initialUrl : ''),
                url,
                browserTitle: typeof rawTab.browserTitle === 'string' ? rawTab.browserTitle : '',
                browserLoading: false,
                browserError: null,
              })
            } else if (kind === 'terminal') {
              parsedTabs.push({
                id: rawTab.id,
                kind: 'terminal',
                ...(typeof rawTab.terminalKey === 'string' && rawTab.terminalKey ? { terminalKey: rawTab.terminalKey } : {}),
              })
            } else {
              parsedTabs.push({ id: rawTab.id, kind })
            }
          }
          if (parsedTabs.length > 0) {
            const activeId = parsedTabs.some((t) => t.id === rec.workspaceTabs!.activeId) ? rec.workspaceTabs.activeId : parsedTabs[0]!.id
            const seq = typeof rec.workspaceTabs.seq === 'number' && Number.isFinite(rec.workspaceTabs.seq) ? rec.workspaceTabs.seq : parsedTabs.length
            const browserSeq = typeof rec.workspaceTabs.browserSeq === 'number' && Number.isFinite(rec.workspaceTabs.browserSeq) ? rec.workspaceTabs.browserSeq : 0
            workspaceTabs = { tabs: parsedTabs, activeId, seq, browserSeq }
          }
        }
        persistedCache.set(k, {
          files,
          activePath,
          ...(Object.keys(fileViewModes).length > 0 ? { fileViewModes } : {}),
          ...(explorer ? { explorer } : {}),
          ...(typeof rec.selectedSubagentId === 'string' && rec.selectedSubagentId ? { selectedSubagentId: rec.selectedSubagentId } : {}),
          ...(typeof rec.activeDiffPath === 'string' && rec.activeDiffPath ? { activeDiffPath: rec.activeDiffPath } : {}),
          ...(expandedDiffs ? { expandedDiffs } : {}),
          ...(browserTabs ? { browserTabs } : {}),
          ...(workspaceTabs ? { workspaceTabs } : {}),
          ...(rec.mobileFileOpen === true && activePath !== null ? { mobileFileOpen: true } : {}),
          updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
        })
      }
    }
  } catch {
    /* ignore malformed or unavailable storage */
  }
  return persistedCache
}

/**
 * Persisting re-serializes every session's record (up to the LRU cap) into one localStorage value, and callers fire on
 * every filter keystroke, directory load and browser-tab update. Coalesce into one write per quiet 500 ms; the
 * in-memory `persistedCache` stays authoritative for reads in the meantime, and page hide flushes synchronously.
 */
const PERSIST_DEBOUNCE_MS = 500
let persistTimer: ReturnType<typeof setTimeout> | null = null
let pendingPersistMap: Map<string, PersistedSessionRecord> | null = null
let persistFlushBound = false

function flushPersistedMap(map: Map<string, PersistedSessionRecord>): void {
  pendingPersistMap = map
  if (!persistFlushBound && typeof window !== 'undefined') {
    persistFlushBound = true
    window.addEventListener?.('pagehide', flushInspectorFilesPersistence)
    window.addEventListener?.('beforeunload', flushInspectorFilesPersistence)
    if (typeof document !== 'undefined') {
      document.addEventListener?.('visibilitychange', () => { if (document.visibilityState === 'hidden') flushInspectorFilesPersistence() })
    }
  }
  if (persistTimer === null) {
    persistTimer = setTimeout(flushInspectorFilesPersistence, PERSIST_DEBOUNCE_MS)
    ;(persistTimer as unknown as { unref?: () => void }).unref?.()
  }
}

/** Write any pending inspector file/UI metadata to localStorage now (page hide, tests). */
export function flushInspectorFilesPersistence(): void {
  if (persistTimer !== null) { clearTimeout(persistTimer); persistTimer = null }
  const map = pendingPersistMap
  pendingPersistMap = null
  if (map) writePersistedMap(map)
}

function writePersistedMap(map: Map<string, PersistedSessionRecord>): void {
  const storage = getStorage()
  if (!storage) return
  try {
    if (map.size > MAX_INSPECTOR_FILE_SESSIONS) {
      const ordered = [...map.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      const excess = map.size - MAX_INSPECTOR_FILE_SESSIONS
      for (let i = 0; i < excess; i++) map.delete(ordered[i]![0])
    }
    const sessions: Record<string, PersistedSessionRecord> = {}
    for (const [k, v] of map.entries()) sessions[k] = v
    const payload: StoredFilesMap = {
      version: INSPECTOR_FILES_STORAGE_VERSION,
      sessions,
    }
    storage.setItem(INSPECTOR_FILES_STORAGE_KEY, JSON.stringify(payload))
  } catch {
    /* storage full or blocked */
  }
}

function hasUiState(ui: SessionInspectorUiState): boolean {
  return Boolean(
    ui.explorer
    || (ui.fileViewModes && Object.keys(ui.fileViewModes).length > 0)
    || ui.selectedSubagentId
    || ui.activeDiffPath
    || (ui.expandedDiffs && Object.keys(ui.expandedDiffs).length > 0)
    || ui.browserTabs
    || ui.workspaceTabs
    || ui.mobileFileOpen,
  )
}

function persistEntryFor(cacheKey: string, entry: CacheEntry | undefined): void {
  const persistKey = persistKeyByCacheKey.get(cacheKey)
  if (!persistKey) return
  const map = loadPersistedMap()
  if (!entry || (entry.files.length === 0 && entry.activePath === null && !hasUiState(entry.ui))) {
    if (map.delete(persistKey)) flushPersistedMap(map)
    return
  }
  const files: PersistedOpenFile[] = entry.files.map((f) => ({
    ...(f.id ? { id: f.id } : {}),
    path: f.path,
    ...(f.deviceId ? { deviceId: f.deviceId } : {}),
    ...(f.deviceName ? { deviceName: f.deviceName } : {}),
    ...(f.title ? { title: f.title } : {}),
    ...(f.description ? { description: f.description } : {}),
    ...(f.line !== undefined ? { line: f.line } : {}),
    source: f.source,
    at: f.at,
  }))
  const explorer = entry.ui.explorer
    ? {
        viewMode: entry.ui.explorer.viewMode,
        ...(entry.ui.explorer.rootPath ? { rootPath: entry.ui.explorer.rootPath } : {}),
        filterQuery: entry.ui.explorer.filterQuery,
        showDotfiles: entry.ui.explorer.showDotfiles,
        expandedDirs: entry.ui.explorer.expandedDirs,
        deliveredOpen: entry.ui.explorer.deliveredOpen,
        openEditorsOpen: entry.ui.explorer.openEditorsOpen,
      }
    : undefined
  const browserTabs = entry.ui.browserTabs
    ? {
        ...entry.ui.browserTabs,
        tabs: entry.ui.browserTabs.tabs.map((t) => ({
          ...t,
          initialUrl: t.url || t.initialUrl,
          loading: false,
          error: null,
        })),
      }
    : undefined
  const workspaceTabs = entry.ui.workspaceTabs
    ? {
        ...entry.ui.workspaceTabs,
        tabs: entry.ui.workspaceTabs.tabs.map((t) => (
          t.kind === 'browser'
            ? { ...t, initialUrl: t.url || t.initialUrl || '', browserLoading: false, browserError: null }
            : t
        )),
      }
    : undefined
  map.set(persistKey, {
    files,
    activePath: entry.activePath,
    ...(entry.ui.fileViewModes && Object.keys(entry.ui.fileViewModes).length > 0 ? { fileViewModes: entry.ui.fileViewModes } : {}),
    ...(explorer ? { explorer } : {}),
    ...(entry.ui.selectedSubagentId ? { selectedSubagentId: entry.ui.selectedSubagentId } : {}),
    ...(entry.ui.activeDiffPath ? { activeDiffPath: entry.ui.activeDiffPath } : {}),
    ...(entry.ui.expandedDiffs && Object.keys(entry.ui.expandedDiffs).length > 0 ? { expandedDiffs: entry.ui.expandedDiffs } : {}),
    ...(browserTabs ? { browserTabs } : {}),
    ...(workspaceTabs ? { workspaceTabs } : {}),
    ...(entry.ui.mobileFileOpen && entry.activePath !== null ? { mobileFileOpen: true } : {}),
    updatedAt: nextTimestamp(),
  })
  flushPersistedMap(map)
}

function revokeBlobUrl(url: string | undefined): void {
  if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try { URL.revokeObjectURL(url) } catch { /* ignore */ }
  }
}

function revokeEntryBlobs(entry: CacheEntry): void {
  for (const url of entry.ownedBlobs.values()) revokeBlobUrl(url)
  entry.ownedBlobs.clear()
}

function touch(key: string, entry: CacheEntry): void {
  entries.delete(key)
  entries.set(key, entry)
}

function trim(): void {
  if (entries.size <= MAX_INSPECTOR_FILE_SESSIONS) return
  for (const [key, entry] of entries) {
    if (entries.size <= MAX_INSPECTOR_FILE_SESSIONS) break
    if ((pinnedCounts.get(key) ?? 0) > 0) continue
    revokeEntryBlobs(entry)
    entries.delete(key)
  }
}

function ensureEntry(key: string): CacheEntry {
  let entry = entries.get(key)
  if (!entry) {
    entry = { files: [], activePath: null, ownedBlobs: new Map(), ui: {} }
    entries.set(key, entry)
  }
  return entry
}

export function fileSessionKey(hubScope: string, sessionId: string | undefined): string | null {
  if (!sessionId) return null
  return `${hubScope}\u0000${sessionId}`
}

/**
 * Bind an in-memory session cache key to a reload-stable persistence key (live hubs only).
 * On cold load, hydrates serializable file descriptors and UI state from localStorage so
 * `useInspector` immediately restores open tabs and re-fetches live bytes in the background.
 */
export function bindSessionPersistKey(cacheKey: string | null, persistKey: string | null): void {
  if (!cacheKey || !persistKey) return
  persistKeyByCacheKey.set(cacheKey, persistKey)
  if (entries.has(cacheKey)) return
  const stored = loadPersistedMap().get(persistKey)
  if (!stored) return
  const files: OpenFile[] = stored.files.map((f) => ({
    ...(f.id ? { id: f.id } : {}),
    path: f.path,
    ...(f.deviceId ? { deviceId: f.deviceId } : {}),
    ...(f.deviceName ? { deviceName: f.deviceName } : {}),
    ...(f.title ? { title: f.title } : {}),
    ...(f.description ? { description: f.description } : {}),
    ...(f.line !== undefined ? { line: f.line } : {}),
    text: '',
    eof: false,
    at: f.at,
    source: f.source,
    loading: false,
  }))
  const validActive = stored.activePath !== null && files.some((f) => fileKeyOf(f) === stored.activePath)
    ? stored.activePath
    : null
  const entry: CacheEntry = {
    files,
    activePath: validActive,
    ownedBlobs: new Map(),
    ui: {
      ...(stored.explorer ? { explorer: { ...stored.explorer } } : {}),
      ...(stored.fileViewModes ? { fileViewModes: { ...stored.fileViewModes } } : {}),
      ...(stored.selectedSubagentId ? { selectedSubagentId: stored.selectedSubagentId } : {}),
      ...(stored.activeDiffPath ? { activeDiffPath: stored.activeDiffPath } : {}),
      ...(stored.expandedDiffs ? { expandedDiffs: { ...stored.expandedDiffs } } : {}),
      ...(stored.browserTabs ? { browserTabs: stored.browserTabs } : {}),
      ...(stored.workspaceTabs ? { workspaceTabs: stored.workspaceTabs } : {}),
      ...(stored.mobileFileOpen && validActive !== null ? { mobileFileOpen: true } : {}),
    },
  }
  entries.set(cacheKey, entry)
  trim()
}

export function pinSessionFiles(key: string | null): () => void {
  if (!key) return () => {}
  pinnedCounts.set(key, (pinnedCounts.get(key) ?? 0) + 1)
  return () => {
    const next = (pinnedCounts.get(key) ?? 1) - 1
    if (next <= 0) pinnedCounts.delete(key)
    else pinnedCounts.set(key, next)
    trim()
  }
}

export function readSessionFiles(key: string | null): SessionFilesSnapshot {
  if (!key) return { files: [], activePath: null }
  const entry = entries.get(key)
  if (!entry) return { files: [], activePath: null }
  touch(key, entry)
  const validActive = entry.activePath !== null && entry.files.some((f) => fileKeyOf(f) === entry.activePath)
    ? entry.activePath
    : null
  return { files: entry.files, activePath: validActive }
}

export function writeSessionFiles(key: string | null, files: OpenFile[], activePath: string | null): void {
  if (!key) return
  const validActive = activePath !== null && files.some((f) => fileKeyOf(f) === activePath) ? activePath : null
  const existing = entries.get(key)
  if (files.length === 0 && validActive === null) {
    if (existing) {
      revokeEntryBlobs(existing)
      existing.files = []
      existing.activePath = null
      if (existing.ui.fileViewModes) delete existing.ui.fileViewModes
      if (existing.ui.mobileFileOpen) existing.ui.mobileFileOpen = false
      if (!hasUiState(existing.ui)) {
        entries.delete(key)
        persistEntryFor(key, undefined)
      } else {
        touch(key, existing)
        persistEntryFor(key, existing)
      }
    } else {
      persistEntryFor(key, undefined)
    }
    return
  }
  const entry = ensureEntry(key)
  entry.files = files
  entry.activePath = validActive
  if (entry.ui.fileViewModes) {
    const validKeys = new Set(files.map((f) => fileKeyOf(f)))
    for (const fk of Object.keys(entry.ui.fileViewModes)) {
      if (!validKeys.has(fk)) delete entry.ui.fileViewModes[fk]
    }
    if (Object.keys(entry.ui.fileViewModes).length === 0) delete entry.ui.fileViewModes
  }
  if (validActive === null && entry.ui.mobileFileOpen) {
    entry.ui.mobileFileOpen = false
  }
  touch(key, entry)
  trim()
  persistEntryFor(key, entry)
}

export function readSessionInspectorUi(key: string | null): SessionInspectorUiState {
  if (!key) return {}
  const entry = entries.get(key)
  if (!entry) return {}
  touch(key, entry)
  return entry.ui
}

export function patchSessionInspectorUi(key: string | null, patch: Partial<SessionInspectorUiState>): void {
  if (!key) return
  const entry = ensureEntry(key)
  entry.ui = { ...entry.ui, ...patch }
  if (entry.files.length === 0 && entry.activePath === null && !hasUiState(entry.ui)) {
    revokeEntryBlobs(entry)
    entries.delete(key)
    persistEntryFor(key, undefined)
    return
  }
  touch(key, entry)
  trim()
  persistEntryFor(key, entry)
}

export function readSessionFileViewMode(key: string | null, fileKey: string): FilePreviewMode | undefined {
  if (!key || !fileKey) return undefined
  return entries.get(key)?.ui.fileViewModes?.[fileKey]
}

export function writeSessionFileViewMode(key: string | null, fileKey: string, mode: FilePreviewMode | undefined): void {
  if (!key || !fileKey) return
  const entry = entries.get(key)
  if (!entry && mode === undefined) return
  const target = entry ?? ensureEntry(key)
  const nextModes = { ...(target.ui.fileViewModes ?? {}) }
  if (mode === undefined) delete nextModes[fileKey]
  else nextModes[fileKey] = mode
  target.ui = {
    ...target.ui,
    ...(Object.keys(nextModes).length > 0 ? { fileViewModes: nextModes } : { fileViewModes: undefined }),
  }
  touch(key, target)
  trim()
  persistEntryFor(key, target)
}

export function readSessionBrowserTabs(key: string | null): BrowserTabsState | undefined {
  if (!key) return undefined
  const entry = entries.get(key)
  if (!entry?.ui.browserTabs) return undefined
  touch(key, entry)
  return entry.ui.browserTabs
}

export function writeSessionBrowserTabs(key: string | null, state: BrowserTabsState | undefined): void {
  if (!key) return
  if (!state && !entries.has(key)) return
  patchSessionInspectorUi(key, { browserTabs: state })
}

export function readSessionWorkspaceTabs(key: string | null): WorkspaceTabsState | undefined {
  if (!key) return undefined
  const entry = entries.get(key)
  if (!entry?.ui.workspaceTabs) return undefined
  touch(key, entry)
  return entry.ui.workspaceTabs
}

export function writeSessionWorkspaceTabs(key: string | null, state: WorkspaceTabsState | undefined): void {
  if (!key) return
  if (!state && !entries.has(key)) return
  patchSessionInspectorUi(key, { workspaceTabs: state })
}

export function setSessionFileBlob(key: string | null, path: string, nextUrl: string | undefined): void {
  if (!key) {
    if (nextUrl) revokeBlobUrl(nextUrl)
    return
  }
  let entry = entries.get(key)
  if (!entry) {
    if (!nextUrl) return
    entry = { files: [], activePath: null, ownedBlobs: new Map(), ui: {} }
    entries.set(key, entry)
  }
  const prevUrl = entry.ownedBlobs.get(path)
  if (prevUrl && prevUrl !== nextUrl) revokeBlobUrl(prevUrl)
  if (nextUrl) entry.ownedBlobs.set(path, nextUrl)
  else entry.ownedBlobs.delete(path)
}

/**
 * Called when an Inspector unmounts or switches away after aborting in-flight file fetches.
 * Clears transient `loading: true` flags without revoking cached blob URLs so returning to this
 * session restores completed previews instantly and cleanly re-fetches interrupted ones.
 */
export function markSessionFilesIdle(key: string | null): void {
  if (!key) return
  const entry = entries.get(key)
  if (!entry) return
  let changed = false
  const nextFiles = entry.files.map((file) => {
    if (!file.loading) return file
    changed = true
    return { ...file, loading: false }
  })
  if (changed) entry.files = nextFiles
  if (entry.ui.explorer?.dirCache) {
    let dirChanged = false
    const nextDirCache: Record<string, SessionDirCacheEntry> = {}
    for (const [p, dc] of Object.entries(entry.ui.explorer.dirCache)) {
      if (dc.loading) {
        dirChanged = true
        nextDirCache[p] = { ...dc, loading: false }
      } else {
        nextDirCache[p] = dc
      }
    }
    if (dirChanged) {
      entry.ui = {
        ...entry.ui,
        explorer: { ...entry.ui.explorer, dirCache: nextDirCache },
      }
    }
  }
}

/** @internal Clear all cached sessions, persisted metadata, and owned blob URLs (for deterministic tests). */
export function clearAllSessionFiles(): void {
  for (const entry of entries.values()) revokeEntryBlobs(entry)
  entries.clear()
  pinnedCounts.clear()
  persistKeyByCacheKey.clear()
  persistedCache = null
  if (persistTimer !== null) { clearTimeout(persistTimer); persistTimer = null }
  pendingPersistMap = null
  try { getStorage()?.removeItem(INSPECTOR_FILES_STORAGE_KEY) } catch { /* ignore */ }
}
