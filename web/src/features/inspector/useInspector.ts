/**
 * Inspector state for the right-hand panel (contract §2).
 *
 * Semantics the owner asked for: the Files tab shows (a) files the AGENT explicitly presents (`present` tool / DSH
 * deliverables) and (b) files the OWNER opens (clicked a path in a tool row, or picked one in the panel's file browser).
 * A file is NOT shown just because an agent read it while working.
 *
 * Subagents: the hub list with an event-derived read-only fallback (debounced refresh), and continuation state.
 * File bodies come from the device (`GET /sessions/:id/files`), which also covers presented files that were never read
 * through a tool (the old tool-output source stays as a fallback for engines that cannot read files).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { hubClient, useHub } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import type { AgentEvent } from '../../lib/agentEvents'
import {
  cleanReadOutput, deriveSubagents, fileTargets, mergeSubagents, presentedFiles,
  type FileOpenRequest, type PresentedFile, type SubagentEntry, type SubagentListResult,
} from './model'

export type InspectorTab = 'start' | 'subagents' | 'files' | 'workspace' | 'terminal' | 'browser' | 'deliveries'
/** Why a file is in the tab: the owner opened it, or the agent presented it. */
export type FileSource = 'user' | 'agent'

/** A file open in the Files tab. `text` may still be loading (the device read is one round trip). */
export interface OpenFile {
  path: string
  text: string
  eof: boolean
  /** Timestamp the entry was opened/updated. */
  at: number
  source: FileSource
  description?: string
  loading?: boolean
  error?: string
}

/** The owner's file browser (one directory at a time; the device enforces its workspace/home scopes). */
export interface BrowserState {
  open: boolean
  path: string
  entries: { name: string; kind: 'file' | 'dir' | 'symlink' | 'other' }[]
  loading: boolean
  error: string | null
}

export interface InspectorStore {
  /** Panel is mounted (wide viewport, not closed by the user). */
  visible: boolean
  /** Viewport allows the panel at all (>= 1100px); the header toggle is hidden below this. */
  wide: boolean
  hidden: boolean
  tab: InspectorTab
  selectedId: string | null
  files: OpenFile[]
  activePath: string | null
  /** Files the agent explicitly presented in this conversation (not the ones it merely read). */
  presented: PresentedFile[]
  subagents: SubagentEntry[]
  /** Hub list support: true (API), false (engine without subagent API), null (unknown / not fetched). */
  supported: boolean | null
  loading: boolean
  error: string | null
  browser: BrowserState
  openPanel: (tab?: InspectorTab) => void
  closePanel: () => void
  togglePanel: () => void
  setTab: (tab: InspectorTab) => void
  selectSubagent: (id: string | null) => void
  /** The owner clicked a file path inside a tool row. */
  openFile: (target: FileOpenRequest) => void
  /** The owner clicked a file the agent presented. */
  openPresented: (path: string) => void
  setActiveFile: (path: string) => void
  closeFile: (path: string) => void
  openBrowser: (startPath?: string) => void
  browse: (path: string) => void
  browseUp: () => void
  closeBrowser: () => void
  refresh: () => Promise<void>
}

/** localStorage key fixed by the web contract. */
export const INSPECTOR_STORAGE_KEY = 'aa.inspector.v1'
/** The panel is never rendered below this width (contract: hidden below 1100px). */
export const INSPECTOR_MIN_WIDTH = 1100
/** New events refresh the subagent list after this debounce. */
export const SUBAGENT_REFRESH_MS = 800

const dirOf = (path: string): string => {
  const slash = path.lastIndexOf('/')
  return slash > 0 ? path.slice(0, slash) : '/'
}
const joinPath = (dir: string, name: string): string => (dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`)

interface StoredState {
  workbenchVersion?: number
  hidden?: boolean
  tab?: InspectorTab
  /** The user closed the panel: history/automatic reveals stay quiet. A NEW agent presentation still opens it. */
  manual?: boolean
}

function readStored(): StoredState {
  try {
    const value = JSON.parse(localStorage.getItem(INSPECTOR_STORAGE_KEY) || '{}') as StoredState | null
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

const isTab = (value: unknown): value is InspectorTab => value === 'start' || value === 'subagents' || value === 'files'

function useWide(): boolean {
  const query = `(min-width: ${INSPECTOR_MIN_WIDTH}px)`
  const [wide, setWide] = useState(() => (typeof window === 'undefined' ? false : !window.matchMedia || window.matchMedia(query).matches))
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia(query)
    const update = () => setWide(media.matches)
    update()
    media.addEventListener?.('change', update)
    return () => media.removeEventListener?.('change', update)
  }, [query])
  return wide
}

/** Cheap identity for "the event stream changed" without hashing every event on every delta. */
const eventSignature = (events: readonly AgentEvent[]): string => {
  const last = events[events.length - 1]
  return `${events.length}:${last?.at ?? 0}:${last?.t ?? ''}`
}

const normalizeEntry = (entry: SubagentEntry): SubagentEntry => ({
  ...entry,
  mode: entry.mode === 'one-shot' || entry.mode === 'continuable' || entry.mode === 'external' ? entry.mode : 'unknown',
})

interface FileReadResult { text: string; bytes: number; truncated: boolean }

export function useInspector(options: { sessionId?: string; events: AgentEvent[]; enabled?: boolean; cwd?: string }): InspectorStore {
  const { sessionId, events, cwd } = options
  const enabled = options.enabled !== false
  const hub = useHub()
  const wide = useWide()
  const [stored] = useState<StoredState>(readStored)
  const [hidden, setHidden] = useState(stored.hidden ?? true)
  // Old two-category inspector preferences have no resource tabs to restore: enter the new Start doorway.
  const [tab, setTabState] = useState<InspectorTab>(stored.workbenchVersion === 1 && isTab(stored.tab) ? stored.tab : 'start')
  const [manual, setManual] = useState(stored.manual === true)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [files, setFiles] = useState<OpenFile[]>([])
  const [activePath, setActivePath] = useState<string | null>(null)
  const [apiEntries, setApiEntries] = useState<SubagentEntry[]>([])
  const [supported, setSupported] = useState<boolean | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [browser, setBrowser] = useState<BrowserState>({ open: false, path: '', entries: [], loading: false, error: null })
  const requestSeq = useRef(0)
  const fileSeq = useRef(new Map<string, number>())
  const fileGeneration = useRef(0)
  const directorySeq = useRef(0)
  const hydratedFor = useRef<string | undefined>(undefined)
  const subSeeded = useRef<Set<string> | null>(null)
  const presentedSeeded = useRef<boolean>(false)
  const seenPresented = useRef<Set<string>>(new Set())
  /** When this conversation was opened; older presentations are history (windowed loading may reveal them later). */
  const openedAt = useRef(Date.now())

  useEffect(() => {
    try { localStorage.setItem(INSPECTOR_STORAGE_KEY, JSON.stringify({ hidden, tab, manual, workbenchVersion: 1 } satisfies StoredState)) } catch { /* storage full/blocked: the panel still works this tab */ }
  }, [hidden, tab, manual])

  const derived = useMemo(() => deriveSubagents(events), [events])
  const subagents = useMemo(() => mergeSubagents(apiEntries, derived), [apiEntries, derived])
  const presented = useMemo(() => presentedFiles(events), [events])
  const clickable = useMemo(() => fileTargets(events), [events])

  const refresh = useCallback(async () => {
    if (!enabled || !sessionId || !hub) { setSupported(null); return }
    const seq = ++requestSeq.current
    setLoading(true)
    try {
      const result = await hubClient.get<SubagentListResult>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/subagents`)
      if (seq !== requestSeq.current) return
      const list = Array.isArray(result?.subagents) ? result.subagents : []
      setSupported(result?.supported === true)
      setApiEntries(list.filter((entry): entry is SubagentEntry => !!entry && typeof entry.id === 'string' && entry.id.length > 0).map(normalizeEntry))
      setError(null)
    } catch (e) {
      if (seq !== requestSeq.current) return
      setApiEntries([])
      setSupported(null)
      setError(isApiError(e) ? e.code : 'E_NETWORK')
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [enabled, sessionId, hub])

  // Session switch: reset everything (files are per conversation).
  useEffect(() => {
    hydratedFor.current = undefined
    subSeeded.current = null
    presentedSeeded.current = false
    seenPresented.current = new Set()
    openedAt.current = Date.now()
    fileSeq.current = new Map()
    fileGeneration.current++
    directorySeq.current++
    requestSeq.current++
    setSelectedId(null)
    setFiles([])
    setActivePath(null)
    setApiEntries([])
    setSupported(null)
    setError(null)
    setBrowser({ open: false, path: '', entries: [], loading: false, error: null })
    if (!enabled || !sessionId || !hub) return
    void refresh()
  }, [enabled, sessionId, hub, refresh])

  const signature = useMemo(() => eventSignature(events), [events])
  useEffect(() => {
    if (!enabled || !sessionId || !hub) return
    if (hydratedFor.current !== sessionId) { hydratedFor.current = sessionId; return }
    const timer = window.setTimeout(() => { void refresh() }, SUBAGENT_REFRESH_MS)
    return () => window.clearTimeout(timer)
  }, [signature, enabled, sessionId, hub, refresh])

  // A subagent that appears after this session loaded switches the panel to the subagents tab.
  useEffect(() => {
    if (!enabled) return
    const ids = subagents.map((entry) => entry.id)
    if (ids.length === 0) return
    if (subSeeded.current === null) { subSeeded.current = new Set(ids); return }
    const fresh = ids.filter((id) => !subSeeded.current!.has(id))
    if (fresh.length === 0) return
    for (const id of ids) subSeeded.current.add(id)
    setHidden(false)
    setTabState('subagents')
  }, [subagents, enabled])

  /** Read a file body from the session's device (workspace/home scopes apply there). */
  const fetchFile = useCallback(async (path: string): Promise<FileReadResult | undefined> => {
    if (!sessionId || !hub) return undefined
    try {
      return await hubClient.get<FileReadResult>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/files`, { query: { path } })
    } catch {
      return undefined
    }
  }, [sessionId, hub])

  /** Show one file (source decides the badge/note), loading its body from the device, with an optional local fallback. */
  const showFile = useCallback((path: string, source: FileSource, fallback?: string, description?: string) => {
    const at = Date.now()
    const generation = fileGeneration.current
    const seq = (fileSeq.current.get(path) ?? 0) + 1
    fileSeq.current.set(path, seq)
    setFiles((current) => {
      const index = current.findIndex((file) => file.path === path)
      const entry: OpenFile = { path, text: fallback ? cleanReadOutput(fallback) : '', eof: false, at, source, loading: true, ...(description ? { description } : {}) }
      if (index < 0) return [...current, entry]
      const next = [...current]
      next[index] = { ...next[index]!, ...entry }
      return next
    })
    setActivePath(path)
    setTabState('files')
    setHidden(false)
    setManual(false)
    void (async () => {
      const result = await fetchFile(path)
      if (fileGeneration.current !== generation || fileSeq.current.get(path) !== seq) return
      setFiles((current) => current.map((file) => {
        if (file.path !== path) return file
        if (result === undefined) {
          return { ...file, loading: false, eof: true, ...(file.text ? { error: undefined } : { error: 'E_FILE_UNREADABLE' }) }
        }
        return { ...file, text: result.text, eof: true, loading: false, error: undefined, at: Date.now() }
      }))
    })()
  }, [fetchFile])

  // A presented file appearing after this session loaded opens the panel: the agent deliberately handed it to the user.
  // History only seeds the set, so opening an old conversation never pops files by itself.
  useEffect(() => {
    if (!enabled) return
    if (!presentedSeeded.current) {
      if (events.length === 0) return
      presentedSeeded.current = true
      for (const item of presented) seenPresented.current.add(`${item.toolId}\u0000${item.path}`)
      return
    }
    const unseen = presented.filter((item) => !seenPresented.current.has(`${item.toolId}\u0000${item.path}`))
    if (unseen.length === 0) return
    for (const item of presented) seenPresented.current.add(`${item.toolId}\u0000${item.path}`)
    // Only a presentation that happened while this conversation was open is a live delivery; anything older is history
    // that the windowed loader revealed later.
    const fresh = unseen.filter((item) => item.at >= openedAt.current - 5_000)
    if (fresh.length === 0) return
    const last = fresh[fresh.length - 1]!
    setManual(false)
    showFile(last.path, 'agent', undefined, last.description)
  }, [presented, events.length, enabled, showFile])

  const openPanel = useCallback((nextTab?: InspectorTab) => {
    setHidden(false)
    setManual(false)
    if (nextTab !== undefined) setTabState(nextTab)
  }, [])
  const closePanel = useCallback(() => { setHidden(true); setManual(true) }, [])
  const togglePanel = useCallback(() => { if (hidden) { setHidden(false); setManual(false) } else { setHidden(true); setManual(true) } }, [hidden])
  const setTab = useCallback((next: InspectorTab) => setTabState(next), [])
  const selectSubagent = useCallback((id: string | null) => setSelectedId(id), [])

  // The owner clicked a path in a tool row: remember the agent's read as a fallback body, then fetch the real file.
  const openFile = useCallback((target: FileOpenRequest) => {
    const known = clickable.filter((candidate) => candidate.path === target.path).sort((a, b) => b.at - a.at)[0]
    showFile(target.path, 'user', target.text || known?.text)
  }, [clickable, showFile])

  const openPresented = useCallback((path: string) => {
    const item = [...presented].reverse().find((candidate) => candidate.path === path)
    showFile(path, 'agent', undefined, item?.description)
  }, [presented, showFile])

  const setActiveFile = useCallback((path: string) => { setActivePath(path); setTabState('files') }, [])
  const closeFile = useCallback((path: string) => {
    const next = files.filter((file) => file.path !== path)
    setFiles(next)
    if (activePath === path) setActivePath(next[next.length - 1]?.path ?? null)
  }, [files, activePath])

  const browse = useCallback((path: string) => {
    const seq = ++directorySeq.current
    setBrowser((current) => ({ ...current, open: true, path, loading: true, error: null }))
    if (!sessionId || !hub || path === '') {
      setBrowser((current) => ({ ...current, loading: false, entries: [], error: 'E_DEVICE_OFFLINE' }))
      return
    }
    void (async () => {
      try {
        const result = await hubClient.get<{ path: string; entries: BrowserState['entries']; truncated: boolean }>(
          `/api/v1/sessions/${encodeURIComponent(sessionId)}/files/list`, { query: { path } })
        if (seq !== directorySeq.current) return
        setBrowser((current) => ({ ...current, path: result.path, entries: Array.isArray(result.entries) ? result.entries : [], loading: false, error: null }))
      } catch (e) {
        if (seq !== directorySeq.current) return
        setBrowser((current) => ({ ...current, loading: false, entries: [], error: isApiError(e) ? e.code : 'E_NETWORK' }))
      }
    })()
  }, [sessionId, hub])

  const openBrowser = useCallback((startPath?: string) => {
    const current = activePath ?? presented[presented.length - 1]?.path ?? clickable[clickable.length - 1]?.path
    const start = startPath ?? cwd ?? (current ? dirOf(current) : '.')
    setTabState('files')
    setHidden(false)
    setManual(false)
    setBrowser((state) => ({ ...state, open: true }))
    if (start !== '') browse(start)
  }, [activePath, presented, clickable, browse, cwd])

  const browseUp = useCallback(() => {
    if (browser.path === '' || browser.path === '/') return
    browse(dirOf(browser.path))
  }, [browser.path, browse])

  const closeBrowser = useCallback(() => setBrowser((current) => ({ ...current, open: false })), [])

  return {
    visible: enabled && wide && !hidden,
    wide,
    hidden,
    tab,
    selectedId,
    files,
    activePath,
    presented,
    subagents,
    supported,
    loading,
    error,
    browser,
    openPanel,
    closePanel,
    togglePanel,
    setTab,
    selectSubagent,
    openFile,
    openPresented,
    setActiveFile,
    closeFile,
    openBrowser,
    browse,
    browseUp,
    closeBrowser,
    refresh,
  }
}
