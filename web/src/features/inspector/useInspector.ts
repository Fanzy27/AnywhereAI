/**
 * Orca Right Sidebar state (pure Orca 5-panel model: files / changes / subagents / terminal / browser).
 *
 * Semantics preserved across every agent engine:
 * - Files tab opens cleanly to the Orca File Explorer tree; reading a file during agent work NEVER auto-opens or
 *   pollutes open files. Only (a) files the AGENT explicitly presents (`present` / deliverables) and (b) files the
 *   OWNER opens (clicking a path in chat or picking a file in Explorer) open in preview.
 * - Subagents: hub list with event-derived read-only fallback (debounced refresh) and continuable lane messaging.
 * - Deep-links from chat tool cards (`openFile`, `openDiff`, `openSubagent`, `openTerminal`, `openUrl`) route directly
 *   to the corresponding Orca sidebar panel.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { hubClient, useHub } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import type { AgentEvent } from '../../lib/agentEvents'
import {
  cleanReadOutput, deriveSessionChanges, deriveSubagents, fileTargets, mergeSubagents, presentedFiles,
  type FileOpenRequest, type PresentedFile, type SessionFileChange, type SubagentEntry, type SubagentListResult,
} from './model'

export type InspectorTab = 'files' | 'changes' | 'subagents' | 'terminal' | 'browser'
/** Why a file is open in preview: the owner opened it, or the agent presented it. */
export type FileSource = 'user' | 'agent'

export interface OpenFile {
  path: string
  text: string
  eof: boolean
  at: number
  source: FileSource
  description?: string
  loading?: boolean
  error?: string
}

export interface DirEntry {
  name: string
  kind: 'file' | 'dir' | 'symlink' | 'other'
}

export type DirListResult =
  | { ok: true; path: string; entries: DirEntry[]; truncated: boolean }
  | { ok: false; error: string }

export interface InspectorStore {
  /** Panel is mounted (wide viewport, not closed by the user). */
  visible: boolean
  /** Viewport allows the panel at all (>= 1100px); the header toggle is hidden below this. */
  wide: boolean
  hidden: boolean
  tab: InspectorTab
  selectedId: string | null
  activeDiffPath: string | null
  pendingUrl: { id: number; url: string } | null
  terminalReq: number
  files: OpenFile[]
  activePath: string | null
  /** Files the agent explicitly presented in this conversation (not the ones it merely read). */
  presented: PresentedFile[]
  /** Aggregated file diffs across this session (for the Orca Source Control / Changes panel). */
  changes: SessionFileChange[]
  subagents: SubagentEntry[]
  /** Hub list support: true (API), false (engine without subagent API), null (unknown / not fetched). */
  supported: boolean | null
  loading: boolean
  error: string | null
  openPanel: (tab?: InspectorTab) => void
  closePanel: () => void
  togglePanel: () => void
  setTab: (tab: InspectorTab) => void
  selectSubagent: (id: string | null) => void
  openSubagent: (id: string) => void
  openDiff: (path?: string) => void
  openTerminal: () => void
  openUrl: (url: string) => void
  openFile: (target: FileOpenRequest) => void
  openPresented: (path: string) => void
  setActiveFile: (path: string | null) => void
  closeFile: (path: string) => void
  listDirectory: (path: string) => Promise<DirListResult>
  refresh: () => Promise<void>
}

export const INSPECTOR_STORAGE_KEY = 'aa.inspector.v1'
export const INSPECTOR_MIN_WIDTH = 1100
export const SUBAGENT_REFRESH_MS = 800

interface StoredState {
  workbenchVersion?: number
  hidden?: boolean
  tab?: InspectorTab | string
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

const normalizeTab = (value: unknown): InspectorTab => {
  if (value === 'files' || value === 'changes' || value === 'subagents' || value === 'terminal' || value === 'browser') {
    return value
  }
  return 'files'
}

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

const eventSignature = (events: readonly AgentEvent[]): string => {
  const last = events[events.length - 1]
  return `${events.length}:${last?.at ?? 0}:${last?.t ?? ''}`
}

const normalizeEntry = (entry: SubagentEntry): SubagentEntry => ({
  ...entry,
  mode: entry.mode === 'one-shot' || entry.mode === 'continuable' || entry.mode === 'external' ? entry.mode : 'unknown',
})

interface FileReadResult { text: string; bytes: number; truncated: boolean }

export function useInspector(options: { sessionId?: string; events: AgentEvent[]; enabled?: boolean; deviceOnline?: boolean; cwd?: string }): InspectorStore {
  const { sessionId, events } = options
  const enabled = options.enabled !== false
  const deviceOnline = options.deviceOnline !== false
  const hub = useHub()
  const wide = useWide()
  const [stored] = useState<StoredState>(readStored)
  const [hidden, setHidden] = useState(stored.hidden ?? true)
  const [tab, setTabState] = useState<InspectorTab>(stored.workbenchVersion === 2 ? normalizeTab(stored.tab) : 'files')
  const [manual, setManual] = useState(stored.manual === true)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [activeDiffPath, setActiveDiffPath] = useState<string | null>(null)
  const [pendingUrl, setPendingUrl] = useState<{ id: number; url: string } | null>(null)
  const [terminalReq, setTerminalReq] = useState(0)
  const [files, setFiles] = useState<OpenFile[]>([])
  const [activePath, setActivePath] = useState<string | null>(null)
  const [apiEntries, setApiEntries] = useState<SubagentEntry[]>([])
  const [supported, setSupported] = useState<boolean | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestSeq = useRef(0)
  const fileSeq = useRef(new Map<string, number>())
  const fileGeneration = useRef(0)
  const hydratedFor = useRef<string | undefined>(undefined)
  const subSeeded = useRef<Set<string> | null>(null)
  const presentedSeeded = useRef<boolean>(false)
  const seenPresented = useRef<Set<string>>(new Set())
  const openedAt = useRef(Date.now())

  useEffect(() => {
    try {
      localStorage.setItem(INSPECTOR_STORAGE_KEY, JSON.stringify({ hidden, tab, manual, workbenchVersion: 2 } satisfies StoredState))
    } catch { /* storage full/blocked: the panel still works this tab */ }
  }, [hidden, tab, manual])

  const derived = useMemo(() => deriveSubagents(events), [events])
  const subagents = useMemo(() => mergeSubagents(apiEntries, derived), [apiEntries, derived])
  const presented = useMemo(() => presentedFiles(events), [events])
  const changes = useMemo(() => deriveSessionChanges(events), [events])
  const clickable = useMemo(() => fileTargets(events), [events])

  const refresh = useCallback(async () => {
    if (!enabled || !deviceOnline || !sessionId || !hub) { setSupported(null); return }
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
  }, [enabled, deviceOnline, sessionId, hub])

  // Session switch: reset per-conversation state.
  useEffect(() => {
    hydratedFor.current = undefined
    subSeeded.current = null
    presentedSeeded.current = false
    seenPresented.current = new Set()
    openedAt.current = Date.now()
    fileSeq.current = new Map()
    fileGeneration.current++
    requestSeq.current++
    setSelectedId(null)
    setActiveDiffPath(null)
    setPendingUrl(null)
    setFiles([])
    setActivePath(null)
    setApiEntries([])
    setSupported(null)
    setError(null)
  }, [enabled, sessionId, hub])

  useEffect(() => {
    if (!enabled || !deviceOnline || !sessionId || !hub) return
    void refresh()
  }, [enabled, deviceOnline, sessionId, hub, refresh])

  const signature = useMemo(() => eventSignature(events), [events])
  useEffect(() => {
    if (!enabled || !deviceOnline || !sessionId || !hub) return
    if (hydratedFor.current !== sessionId) { hydratedFor.current = sessionId; return }
    const timer = window.setTimeout(() => { void refresh() }, SUBAGENT_REFRESH_MS)
    return () => window.clearTimeout(timer)
  }, [signature, enabled, deviceOnline, sessionId, hub, refresh])

  // A subagent appearing live after load switches the right sidebar to Subagents.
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

  const fetchFile = useCallback(async (path: string): Promise<FileReadResult | undefined> => {
    if (!sessionId || !hub || !deviceOnline) return undefined
    try {
      return await hubClient.get<FileReadResult>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/files`, { query: { path } })
    } catch {
      return undefined
    }
  }, [sessionId, hub, deviceOnline])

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

  // Fresh agent `present` delivery opens the sidebar and previews the delivered file; history stays quiet.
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
  const togglePanel = useCallback(() => {
    if (hidden) { setHidden(false); setManual(false) } else { setHidden(true); setManual(true) }
  }, [hidden])
  const setTab = useCallback((next: InspectorTab) => setTabState(next), [])
  const selectSubagent = useCallback((id: string | null) => setSelectedId(id), [])

  const openSubagent = useCallback((id: string) => {
    setSelectedId(id)
    setTabState('subagents')
    setHidden(false)
    setManual(false)
    void refresh()
  }, [refresh])

  const openDiff = useCallback((path?: string) => {
    setActiveDiffPath(path ?? null)
    setTabState('changes')
    setHidden(false)
    setManual(false)
  }, [])

  const openTerminal = useCallback(() => {
    setTerminalReq((n) => n + 1)
    setTabState('terminal')
    setHidden(false)
    setManual(false)
  }, [])

  const openUrl = useCallback((url: string) => {
    setPendingUrl((prev) => ({ id: (prev?.id ?? 0) + 1, url }))
    setTabState('browser')
    setHidden(false)
    setManual(false)
  }, [])

  const openFile = useCallback((target: FileOpenRequest) => {
    const known = clickable.filter((candidate) => candidate.path === target.path).sort((a, b) => b.at - a.at)[0]
    showFile(target.path, 'user', target.text || known?.text)
  }, [clickable, showFile])

  const openPresented = useCallback((path: string) => {
    const item = [...presented].reverse().find((candidate) => candidate.path === path)
    showFile(path, 'agent', undefined, item?.description)
  }, [presented, showFile])

  const setActiveFile = useCallback((path: string | null) => {
    setActivePath(path)
    if (path !== null) setTabState('files')
  }, [])

  const closeFile = useCallback((path: string) => {
    setFiles((current) => {
      const next = current.filter((file) => file.path !== path)
      setActivePath((active) => (active === path ? (next[next.length - 1]?.path ?? null) : active))
      return next
    })
  }, [])

  const listDirectory = useCallback(async (path: string): Promise<DirListResult> => {
    if (!sessionId || !hub || !deviceOnline || !path.trim()) return { ok: false, error: 'E_DEVICE_OFFLINE' }
    try {
      const result = await hubClient.get<{ path: string; entries: DirEntry[]; truncated: boolean }>(
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/files/list`,
        { query: { path: path.trim() } },
      )
      return {
        ok: true,
        path: result.path,
        entries: Array.isArray(result.entries) ? result.entries : [],
        truncated: result.truncated === true,
      }
    } catch (e) {
      return { ok: false, error: isApiError(e) ? e.code : 'E_NETWORK' }
    }
  }, [sessionId, hub, deviceOnline])

  return {
    visible: enabled && wide && !hidden,
    wide,
    hidden,
    tab,
    selectedId,
    activeDiffPath,
    pendingUrl,
    terminalReq,
    files,
    activePath,
    presented,
    changes,
    subagents,
    supported,
    loading,
    error,
    openPanel,
    closePanel,
    togglePanel,
    setTab,
    selectSubagent,
    openSubagent,
    openDiff,
    openTerminal,
    openUrl,
    openFile,
    openPresented,
    setActiveFile,
    closeFile,
    listDirectory,
    refresh,
  }
}
