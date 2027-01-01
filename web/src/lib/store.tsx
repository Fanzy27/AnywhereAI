import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createStoreBox, useStoreBoxSelector, useTrackedStore, type StoreBox } from './storeTracked.ts'
import { ensurePackNodes } from './presets'
import { buildMock, localIso, NOW, type Mock } from '../data/mock'
import type { Agent, Lang, ThemePref, AccentId, InboxItem, CalEvent, DocNode, Task, Session, SessionState, TodoItem, TodoState } from '../data/types'
import { ACCENT_IDS, applyAccent, getPrefs, setPrefs } from '../kernel/prefs'
import { buildFirstPrompt, deriveTodoState, resolveLaunchPreview, todoSessionTitle, todoStateOf, TODO_ACTIVE, type LaunchOptions, type LaunchResult } from './todoLaunchCore'
import { I18nProvider, translate } from './i18n'
import { resolveInitialLang } from './locale'
import { BODIES } from '../kernel/demoDocs'
import { appendTodo, applyTodoPatch, removeTodo } from './mdTodos'
import { serializeTodoDetailDoc, todoDetailPath } from './todoDetail'
import { appendEvent, applyEventPatch, eventDocPath, isCalendarPath, newCalendarDoc, removeEvent } from './mdEvents'
import { normalizeExternalPath } from './allFiles'
import { journalPathOf, newJournalDoc, parseShardPath } from './shard'
import { buildIndex, defaultProjectOf, docOrder, type DocInfo } from './mdIndex'
import { getNativeLaunchUrl, onNativeDeepLink, readThemeChromeColor, setStatusBarDark } from './native'
import { resolveWidgetDeepLink } from './mobileWidgets'
import { extractConnectCodeFromUrl, setPendingConnectCode, stripConnectParamFromUrl } from './api/join'
import { docSync } from '../features/live/docSync'
import { LiveDocDialogs, UnsyncedBanner } from '../features/live/LiveDocDialogs'
import { isDemoOptIn, useHub } from './api/hub'
import { hubKey } from './api'
import { DEMO_SESSION_REF_SCOPE, syncSessionRefCatalog } from '../features/chat/sessionRefStore'
import { useLiveInbox } from './api/inbox'
import { useExtractionInbox } from './api/extraction'
import { deriveLiveAgents, mapLiveInbox, mergeLiveTasks, wireAgentId } from './api/mappers'
import { withBodyNodes, withFolderNodes } from './allFiles'
import { rewriteWikilinks } from '../kernel/docPrimitives'
import { openLiveSession, useLiveDevices, useLiveAgents, useLiveProjects, useLiveSessions, useLiveSources, useLiveTasks } from '../features/live/useLive'
import { isPathWithinRoot } from './api/projects'
import { errText } from '../features/live/errors'
import { hubClient } from './api'
import { isApiError } from './api/client'
import { clientStream, type ClientStreamState } from './api/clientStream'
import { computeOnlineState } from './connectivity'
import { usePluginEnabled } from '../kernel/uiRegistry'

export interface Toast { id: number; text: string; undo?: () => void; tone?: 'default' | 'ok' | 'danger'; groupKey?: string; count?: number }
export interface ToastOptions { undo?: () => void; tone?: Toast['tone']; groupKey?: string; durationMs?: number }
interface ApproveOptions { edited?: boolean; title?: string; agentId?: string; events?: CalEvent[] }
type DocumentMeta = Pick<DocNode, 'updatedAt' | 'by'>
const readDocumentMeta = (): Record<string, DocumentMeta> => {
  try { return JSON.parse(localStorage.getItem('aa.documentMeta') || '{}') } catch { return {} }
}
const applyDocumentMeta = (nodes: DocNode[], metadata: Record<string, DocumentMeta>): DocNode[] => nodes.map((node) => ({ ...node, ...metadata[node.path], ...(node.children ? { children: applyDocumentMeta(node.children, metadata) } : {}) }))

const flatDocs = (nodes: DocNode[]): DocNode[] => nodes.flatMap((n) => [n, ...(n.children ? flatDocs(n.children) : [])])
const removeDocNode = (nodes: DocNode[], path: string): DocNode[] => nodes.filter(n => n.path !== path).map(n => n.children ? { ...n, children: removeDocNode(n.children, path) } : n)
const CAL_RE = /^calendar\/\d{4}-\d{2}$/
/** Calendar docs created at runtime (one per month) need a tree node, or the Docs page cannot list them. */
function withCalendarNodes(docsIn: DocNode[], paths: string[], lang: Lang): DocNode[] {
  const docs = ensurePackNodes(docsIn, paths, lang)           // starter-pack documents (lib/presets.ts) get their tree nodes the same way
  const have = new Set(flatDocs(docs).map((n) => n.path))
  const missing = paths.filter((p) => CAL_RE.test(p) && !have.has(p)).sort()
  if (!missing.length) return withJournalNodes(docs, paths, have, lang)
  const node = (path: string): DocNode => ({ id: 'd_cal_' + path.slice(9).replace('-', '_'), title: lang === 'zh' ? `${path.slice(9)} 日历` : `${path.slice(9)} calendar`, path, type: 'calendar', zone: 'open', updatedAt: localIso(new Date()), by: 'human' })
  const folder = docs.find((n) => n.path === 'calendar')
  if (!folder) return withJournalNodes([...docs, { id: 'd_calendar', title: lang === 'zh' ? '日历' : 'Calendar', path: 'calendar', type: 'folder', zone: 'open', children: missing.map(node) }], paths, have, lang)
  return withJournalNodes(docs.map((n) => n === folder ? { ...n, children: [...(n.children ?? []), ...missing.map(node)].sort((a, b) => a.path.localeCompare(b.path)) } : n), paths, have, lang)
}
/** Sharded journal documents created at runtime (journal/YYYY/MM/YYYY-MM-DD, weekly, monthly) need a tree node; the Docs page groups them by year / month (lib/docTree.ts). */
function withJournalNodes(docs: DocNode[], paths: string[], have: Set<string>, lang: Lang): DocNode[] {
  const want = paths.filter((p) => { const i = parseShardPath(p); return i?.ok && !have.has(p) }).sort()
  if (!want.length) return docs
  const type = (k: string) => k === 'daily' ? 'daily' : k === 'week' ? 'review-week' : 'review-month'
  const nodes = want.map((path): DocNode => ({ id: 'd_jr_' + path.replace(/[^\w]+/g, '_'), title: path.slice(path.lastIndexOf('/') + 1), path, type: type(parseShardPath(path)!.kind), zone: 'open', updatedAt: localIso(new Date()), by: 'human' }))
  const folder = docs.find((n) => n.path === 'journal')
  if (!folder) return [...docs, { id: 'd_journal', title: lang === 'zh' ? '日记' : 'Journal', path: 'journal', type: 'folder', zone: 'open', children: nodes }]
  return docs.map((n) => n === folder ? { ...n, children: [...(n.children ?? []), ...nodes] } : n)
}
/** An edit to one document: `update` rewrites its Markdown; `inverse` is how to take it back when the doc has been edited since (otherwise undo restores the prior text). */
interface DocEdit { path: string; update: (md: string) => string; inverse?: (md: string) => string; create?: () => string }
const INBOX_TASKS = 'inbox/tasks'
const without = <T extends object>(o: T, ...keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k))) as T
/** Patch that turns `a` into `b` (fields missing in `b` are cleared). */
const fullPatch = <T extends object>(a: T, b: T): Partial<T> => { const out: Record<string, unknown> = {}; for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (k !== 'doc' && k !== 'id') out[k] = (b as Record<string, unknown>)[k]; return out as Partial<T> }

/** One file reported by the scanner. `path` may carry `.md`; hidden / temp / non-Markdown files are ignored. */
export interface ExternalFile { path: string; body?: string }
/** The todo fields the detail sheet edits. `undefined` clears a field. */
export type TodoDetailsPatch = Partial<Pick<TodoItem, 'text' | 'detailDoc' | 'notes' | 'acceptance' | 'links' | 'priority' | 'due' | 'launch'>>

/** Pure in-flight lock tracker for stopAgent / stopSession / stopAll to prevent duplicate concurrent stop requests. */
export interface StopFlightSnapshot {
  stoppingAgentIds: ReadonlySet<string>
  stoppingSessionIds: ReadonlySet<string>
  stoppingAll: boolean
}

export function createStopFlightController(onChange?: (snap: StopFlightSnapshot) => void) {
  const agents = new Set<string>()
  const sessions = new Set<string>()
  let all = false
  const emit = () => onChange?.({
    stoppingAgentIds: new Set(agents),
    stoppingSessionIds: new Set(sessions),
    stoppingAll: all,
  })
  return {
    snapshot(): StopFlightSnapshot {
      return { stoppingAgentIds: new Set(agents), stoppingSessionIds: new Set(sessions), stoppingAll: all }
    },
    runAgent<T>(id: string, fn: () => Promise<T>): Promise<T> | null {
      if (all || agents.has(id)) return null
      agents.add(id)
      emit()
      let p: Promise<T>
      try { p = Promise.resolve(fn()) } catch (err) {
        agents.delete(id)
        emit()
        return Promise.reject(err)
      }
      return p.finally(() => {
        agents.delete(id)
        emit()
      })
    },
    runSession<T>(id: string, fn: () => Promise<T>): Promise<T> | null {
      if (all || sessions.has(id)) return null
      sessions.add(id)
      emit()
      let p: Promise<T>
      try { p = Promise.resolve(fn()) } catch (err) {
        sessions.delete(id)
        emit()
        return Promise.reject(err)
      }
      return p.finally(() => {
        sessions.delete(id)
        emit()
      })
    },
    runAll<T>(fn: () => Promise<T>): Promise<T> | null {
      if (all) return null
      all = true
      emit()
      let p: Promise<T>
      try { p = Promise.resolve(fn()) } catch (err) {
        all = false
        emit()
        return Promise.reject(err)
      }
      return p.finally(() => {
        all = false
        emit()
      })
    },
  }
}

/** Unified deep-link dispatcher handling both widget routes (`anywhereai://open?...`) and connection codes (`anywhereai://connect?...` / `?connect=`). */
export function dispatchIncomingDeepLink(
  rawUrl: string,
  env: {
    currentHref: string
    currentHash: string
    onboardingDone: boolean
    setHash: (hash: string) => void
    replaceUrl?: (cleaned: string) => void
    onConnectCode?: (code: string) => void
  },
): 'widget' | 'connect' | null {
  const widgetHash = resolveWidgetDeepLink(rawUrl)
  if (widgetHash) {
    if (env.currentHash !== widgetHash) env.setHash(widgetHash)
    return 'widget'
  }
  const code = extractConnectCodeFromUrl(rawUrl)
  if (!code) return null
  ;(env.onConnectCode ?? setPendingConnectCode)(code)
  const cleaned = stripConnectParamFromUrl(env.currentHref)
  if (cleaned !== null) env.replaceUrl?.(cleaned)
  if (env.onboardingDone && !env.currentHash.startsWith('#/settings/server')) {
    env.setHash('#/settings/server')
  }
  return 'connect'
}

export interface StoreContextValue extends Mock {
  lang: Lang; setLang: (l: Lang) => void
  theme: ThemePref; setTheme: (t: ThemePref) => void
  accent: AccentId; setAccent: (a: AccentId) => void
  // inbox
  inboxTotal: number                       // size of today's queue at start → progress "3 of 7"
  approve: (id: string, opts?: ApproveOptions) => void
  reject: (id: string) => void
  batchDecideDemo: (ids: string[], action: 'approve' | 'reject') => number
  snooze: (id: string) => void
  answer: (id: string, option: string) => void
  handledIds: string[]
  // other mutations
  toggleTodo: (id: string) => void
  /** Add a task line to the project's doc (when `project` names an existing project doc) or to `inbox/tasks`. Returns the new todo's id. */
  addTodo: (todo: Omit<TodoItem, 'id' | 'done' | 'by' | 'doc'> & { id?: string; by?: TodoItem['by'] }) => string
  // todo ⇄ session binding (docs/todo-sessions.md). Prefer the `useTodoLaunch()` hook in lib/todoSessions.ts over calling these directly.
  launchTodo: (todoId: string, opts?: LaunchOptions) => LaunchResult
  /** Live mode: open a real session on the agent's device, send the first prompt (todo details included), bind the todo. */
  launchTodoLive: (todoId: string, opts?: LaunchOptions) => Promise<LaunchResult>
  /** Edit a todo's details (text, notes, acceptance, links, priority, due, assigned agent) and sync its companion detail Markdown doc. */
  updateTodo: (todoId: string, patch: TodoDetailsPatch) => boolean
  /** Delete a todo line from its source Markdown document with an Undo toast. */
  deleteTodo: (todoId: string) => boolean
  /** Move a todo to any Kanban / lifecycle state (`open` / `ready` / `running` / `review` / `done` / `blocked` / `cancelled`). */
  setTodoState: (todoId: string, nextState: TodoState) => boolean
  /** Batch-update multiple todos (status/done/due/priority) in one Markdown transaction with an Undo toast. */
  batchUpdateTodos: (todoIds: string[], patch: Partial<Pick<TodoItem, 'done' | 'state' | 'due' | 'priority'>>) => number
  /** Batch-delete multiple todos in one Markdown transaction with a single Undo toast. */
  batchDeleteTodos: (todoIds: string[]) => number
  /** Demo-mode helper: update a mock agent's editable fields locally so Bot settings work in Demo mode too. */
  updateDemoAgent: (agentId: string, patch: Partial<Pick<Agent, 'name' | 'role' | 'instructions' | 'model' | 'color' | 'botStatus' | 'state'>>) => void
  /** Ensure the todo has a companion Markdown detail document (`inbox/tasks/<slug>` or `projects/<id>/<slug>`) and link it via `[[path|详情]]`. */
  ensureTodoDetailDoc: (todoId: string, patch?: TodoDetailsPatch) => string | null
  bindSession: (todoId: string, sessionId: string) => boolean
  unbindSession: (todoId: string, sessionId?: string) => void
  /** Re-derive bound todos from a session's state. Pass `state` when the session state lives outside the store (e.g. chat archive). */
  syncTodoFromSession: (sessionId: string, state?: SessionState) => void
  /** Todo-side manual transitions: mark done / ask review / cancel / block. */
  markTodo: (todoId: string, to: Extract<TodoState, 'done' | 'review' | 'cancelled' | 'blocked'>, reason?: string) => void
  /** Flag a session message as its "result"; its text is written back to the bound todo(s). */
  markResult: (sessionId: string, msg: { id: string; text: string }, on?: boolean) => void
  undoSettled: (id: string) => void
  stopAgent: (id: string) => void
  stopSession: (id: string) => void
  stopAll: () => void
  stoppingAgentIds: ReadonlySet<string>
  stoppingSessionIds: ReadonlySet<string>
  stoppingAll: boolean
  addCapture: (text: string) => void
  /** The journal document of `date` (default: today) at its sharded path; created from the daily template when absent. Never builds the path by hand (lib/shard.ts). */
  ensureJournalDoc: (date?: string) => { path: string; created: boolean; undo: () => void }
  putEvent: (event: CalEvent) => (() => void) | null
  putTask: (task: Task) => void
  removeTask: (id: string) => void
  documentBodies: Record<string, string>
  /** Real Vault empty/explicit folder paths synced from Core (or localStorage in demo mode). */
  folders: string[]
  /** Path redirects recorded by atomic moves (`oldPath -> newPath`). */
  redirects: Record<string, string>
  putDocumentBody: (path: string, body: string | undefined, metadata?: DocumentMeta) => void
  /** Create a real Vault folder (persisted in Core DB + disk in live mode, localStorage in demo mode). */
  createFolder: (path: string) => Promise<{ ok: boolean; code?: string; message?: string }>
  /** Delete a real Vault folder (recursively deleting child docs/folders when `recursive` is true). */
  deleteFolder: (path: string, recursive?: boolean) => Promise<{ ok: boolean; code?: string; message?: string; changesetId?: string }>
  /** Atomically move/rename a doc (+ owned subtree) or folder, rewriting all `[[wikilinks]]` and recording redirects. */
  moveDoc: (from: string, to: string, kind?: 'auto' | 'doc' | 'folder') => Promise<{ ok: boolean; code?: string; message?: string; moved?: { from: string; to: string }[]; updatedLinks?: string[]; changesetId?: string }>
  /** A server-confirmed body, without producing a second HTTP write. */
  hydrateDocumentBody: (path: string, body: string | undefined) => void
  /** Files that appeared outside the app (Finder / git / sync; the future vault scanner calls this). Unknown `.md` paths get a body, existing ones are left alone. Returns the new paths. */
  syncExternalFiles: (files: ExternalFile[]) => string[]
  // prefs
  quietHours: { from: string; to: string }
  setQuietHours: (v: { from: string; to: string }) => void
  autoApprove: Record<string, boolean>
  setAutoApprove: (kind: string, v: boolean) => void
  // ui
  commandOpen: boolean; setCommandOpen: (v: boolean) => void
  captureOpen: boolean; setCaptureOpen: (v: boolean) => void
  toasts: Toast[]; toast: (text: string, o?: ToastOptions) => void; dismissToast: (id: number) => void
  online: boolean
}

type Store = StoreContextValue
// The context carries a stable box, not the value: consumers subscribe to the keys they read (lib/storeTracked.ts),
// so a toast or a presence change no longer re-renders every page and transcript row.
const Ctx = createContext<StoreBox<Store> | null>(null)
const useStoreBox = (): StoreBox<Store> => {
  const box = useContext(Ctx)
  if (!box) throw new Error('StoreProvider missing')
  return box
}
/** Optional access to the global store box (returns null when rendered standalone outside `<StoreProvider>`). */
export const useOptionalStoreBox = (): StoreBox<Store> | null => useContext(Ctx)
/** The global store. Re-renders the caller only when a key it reads changes; destructure the keys you need. */
export const useStore = (): Store => useTrackedStore(useStoreBox())
/** One derived value of the store (re-renders only when `equal` says it changed). */
export function useStoreSelector<T>(select: (s: Store) => T, equal?: (a: T, b: T) => boolean): T {
  return useStoreBoxSelector(useStoreBox(), select, equal)
}

const initialLang = (): Lang => resolveInitialLang()
const initialTheme = (): ThemePref => {
  const q = new URLSearchParams(window.location.search).get('theme')
  if (q === 'light' || q === 'dark' || q === 'system') return q
  const pref = getPrefs().theme
  if (pref === 'light' || pref === 'dark' || pref === 'system') return pref
  return (localStorage.getItem('aa.theme') as ThemePref) || 'system'
}
const initialAccent = (): AccentId => {
  const q = new URLSearchParams(window.location.search).get('accent')
  if (q && (ACCENT_IDS as readonly string[]).includes(q)) return q as AccentId
  const pref = getPrefs().accent
  if (pref && (ACCENT_IDS as readonly string[]).includes(pref)) return pref
  const saved = localStorage.getItem('aa.accent')
  if (saved && (ACCENT_IDS as readonly string[]).includes(saved)) return saved as AccentId
  return 'ink'
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const hub = useHub(), live = Boolean(hub), demo = !live && isDemoOptIn()
  const liveRef = useRef(live); liveRef.current = live
  const demoRef = useRef(demo); demoRef.current = demo
  const liveDevices = useLiveDevices(), liveAgents = useLiveAgents(), liveSessions = useLiveSessions(), liveProjects = useLiveProjects({ status: 'active', includeStats: false }), liveSources = useLiveSources(), liveTasks = useLiveTasks(), liveInbox = useLiveInbox(), liveExtraction = useExtractionInbox()
  const liveAgentsRef = useRef(liveAgents.data); liveAgentsRef.current = liveAgents.data
  const clockNow = () => demoRef.current ? NOW : new Date()
  const emptyData = (): Mock => ({devices:[],agents:[],tasks:[],inbox:[],events:[],todos:[],settled:[],docs:[],sources:[],chat:[],sessions:[]})
  const [lang, setLangState] = useState<Lang>(initialLang)
  const [theme, setThemeState] = useState<ThemePref>(initialTheme)
  const [accent, setAccentState] = useState<AccentId>(initialAccent)
  const [browserOnline, setBrowserOnline] = useState<boolean>(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  )
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onOnline = () => setBrowserOnline(true)
    const onOffline = () => setBrowserOnline(false)
    const syncNav = () => {
      if (typeof navigator !== 'undefined' && navigator.onLine !== false) setBrowserOnline(true)
    }
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') syncNav()
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    window.addEventListener('focus', syncNav)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
    const offReachable = hubClient.onReachable(() => setBrowserOnline(true))
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('focus', syncNav)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
      offReachable()
    }
  }, [])
  const [streamState, setStreamState] = useState<ClientStreamState>(() => (live ? clientStream().state : 'idle'))
  useEffect(() => {
    if (!live) { setStreamState('idle'); return }
    const cs = clientStream()
    setStreamState(cs.state)
    if (cs.state === 'live') setBrowserOnline(true)
    return cs.onState((st) => {
      setStreamState(st)
      if (st === 'live') setBrowserOnline(true)
    })
  }, [live])
  const online = computeOnlineState(browserOnline, live, streamState)
  const [documentMeta, setDocumentMeta] = useState<Record<string, DocumentMeta>>(() => (demo ? readDocumentMeta() : {}))
  const [documentBodies, setDocumentBodies] = useState<Record<string, string>>(() => {
    try {
      // live mode: docSync.startLibrary() paints the persisted library right after the first frame
      if (live) return {}
      if (!demo) return {}
      return JSON.parse(localStorage.getItem('aa.documentBodies') || '{}')
    } catch { return {} }
  })
  const [folders, setFolders] = useState<string[]>(() => {
    if (!demo) return []
    try { const v = JSON.parse(localStorage.getItem('aa.documentFolders') || '[]'); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [] } catch { return [] }
  })
  const [redirects, setRedirects] = useState<Record<string, string>>(() => {
    if (!demo) return {}
    try { const v = JSON.parse(localStorage.getItem('aa.documentRedirects') || '{}'); return v && typeof v === 'object' ? v as Record<string, string> : {} } catch { return {} }
  })
  const [deletedDemo, setDeletedDemo] = useState<string[]>(() => {
    if (!demo) return []
    try { const v = JSON.parse(localStorage.getItem('aa.documentDeleted') || '[]'); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [] } catch { return [] }
  })
  const deletedDemoRef = useRef(deletedDemo); deletedDemoRef.current = deletedDemo
  const foldersRef = useRef(folders); foldersRef.current = folders
  const [data, setData] = useState<Mock>(() => {
    const l = initialLang()
    const mock = demo ? buildMock(l) : emptyData()
    return { ...mock, docs: demo ? applyDocumentMeta(withCalendarNodes(mock.docs, Object.keys(documentBodies), l), readDocumentMeta()) : [] }
  })
  // The documents are the source of truth: `overridesRef` = edited/created bodies (persisted), seeds come from BODIES[lang] in explicit demo mode only.
  // `todos` / `events` below are a derived index of those bodies; every mutation is a patch of a doc.
  const overridesRef = useRef(documentBodies)
  const langRef = useRef(lang); langRef.current = lang
  const dataRef = useRef(data); dataRef.current = data
  const bodyOf = useCallback((path: string): string | undefined => {
    if (path in overridesRef.current) return overridesRef.current[path]
    if (!demoRef.current || deletedDemoRef.current.includes(path)) return undefined
    return BODIES[langRef.current][path]
  }, [])
  const docInfos = useCallback((): DocInfo[] => {
    const del = demoRef.current ? new Set(deletedDemoRef.current) : new Set<string>()
    const paths = [...Object.keys(demoRef.current ? BODIES[langRef.current] : {}).filter((p) => !del.has(p)), ...Object.keys(overridesRef.current)]
    return docOrder(dataRef.current.docs, paths)
  }, [])
  const liveIndex = useCallback(() => buildIndex(docInfos(), bodyOf), [docInfos, bodyOf])
  const { todos, events } = useMemo(() => {
    const del = demo ? new Set(deletedDemo) : new Set<string>()
    const paths = [...Object.keys(demo ? BODIES[lang] : {}).filter((p) => !del.has(p)), ...Object.keys(documentBodies)]
    return buildIndex(docOrder(data.docs, paths), (p) => (p in documentBodies ? documentBodies[p] : !demo || del.has(p) ? undefined : BODIES[lang][p]))
  }, [data.docs, documentBodies, deletedDemo, lang, demo])
  useEffect(() => { if (!demo) return; try { localStorage.setItem('aa.documentBodies', JSON.stringify(documentBodies)) } catch {} }, [documentBodies, demo])
  useEffect(() => { if (!demo) return; try { localStorage.setItem('aa.documentMeta', JSON.stringify(documentMeta)) } catch {} }, [documentMeta, demo])
  useEffect(() => { if (!demo) return; try { localStorage.setItem('aa.documentFolders', JSON.stringify(folders)) } catch {} }, [folders, demo])
  useEffect(() => { if (!demo) return; try { localStorage.setItem('aa.documentRedirects', JSON.stringify(redirects)) } catch {} }, [redirects, demo])
  useEffect(() => { if (!demo) return; try { localStorage.setItem('aa.documentDeleted', JSON.stringify(deletedDemo)) } catch {} }, [deletedDemo, demo])
  /** Apply a document change locally (state + persisted bodies). Everything else goes through `putDocumentBody`, which also hands the change to the DocBackend. */
  const putLocal = useCallback((path: string, body: string | undefined, metadata?: DocumentMeta) => {
    const next = { ...overridesRef.current }; if (body === undefined) delete next[path]; else next[path] = body
    overridesRef.current = next; setDocumentBodies(next)
    if (demoRef.current) {
      if (body === undefined) {
        if (!deletedDemoRef.current.includes(path)) { const d = [...deletedDemoRef.current, path]; deletedDemoRef.current = d; setDeletedDemo(d) }
      } else if (deletedDemoRef.current.includes(path)) {
        const d = deletedDemoRef.current.filter((x) => x !== path); deletedDemoRef.current = d; setDeletedDemo(d)
      }
    }
    const change = { [path]: metadata ?? { updatedAt: localIso(clockNow()), by: 'human' as const } }
    setDocumentMeta((current) => ({ ...current, ...change }))
    setData((current) => ({ ...current, docs: body === undefined ? removeDocNode(current.docs, path) : applyDocumentMeta(withCalendarNodes(current.docs, [path], langRef.current), change) }))
  }, [])
  /** Apply a batch of remote library document changes in a single React state update (1 index rebuild instead of N). */
  const putLocalBatch = useCallback((changes: Array<{ path: string; body: string | undefined }>) => {
    if (changes.length === 0) return
    const next = { ...overridesRef.current }
    const addedPaths: string[] = []
    const removedPaths: string[] = []
    const metaPatch: Record<string, DocumentMeta> = {}
    const stamp = localIso(clockNow())
    for (const { path, body } of changes) {
      if (body === undefined) {
        delete next[path]
        removedPaths.push(path)
      } else {
        next[path] = body
        addedPaths.push(path)
      }
      metaPatch[path] = { updatedAt: stamp, by: 'human' }
    }
    overridesRef.current = next
    setDocumentBodies(next)
    setDocumentMeta((current) => ({ ...current, ...metaPatch }))
    setData((current) => {
      let docs = current.docs
      for (const p of removedPaths) docs = removeDocNode(docs, p)
      if (addedPaths.length > 0) docs = applyDocumentMeta(withCalendarNodes(docs, addedPaths, langRef.current), metaPatch)
      return { ...current, docs }
    })
  }, [])
  // DocBackend seam: demo mode = localBackend (docSync.push is a no-op, behaviour unchanged); live mode = POST /docs/commit (features/live/docSync.ts)
  const putDocumentBody = useCallback((path: string, body: string | undefined, metadata?: DocumentMeta) => { putLocal(path, body, metadata); docSync.push(path, body) }, [putLocal])

  const createFolder = useCallback(async (rawPath: string): Promise<{ ok: boolean; code?: string; message?: string }> => {
    const clean = rawPath.trim().replace(/^\/+|\/+$/g, '')
    if (!clean || clean === 'system' || clean.startsWith('system/')) return { ok: false, code: 'E_VALIDATION', message: 'invalid folder path' }
    if (liveRef.current) {
      try {
        const r = await docSync.createFolder(clean)
        return r.ok ? { ok: true } : { ok: false, code: r.code, message: r.message }
      } catch (e) {
        return { ok: false, code: isApiError(e) ? e.code : 'E_NETWORK', message: e instanceof Error ? e.message : String(e) }
      }
    }
    if (!demoRef.current) return { ok: false, code: 'E_NETWORK', message: 'not connected' }
    const segs = clean.split('/')
    const toAdd: string[] = []
    for (let i = 1; i <= segs.length; i++) toAdd.push(segs.slice(0, i).join('/'))
    const next = [...new Set([...foldersRef.current, ...toAdd])].sort()
    foldersRef.current = next; setFolders(next)
    return { ok: true }
  }, [])

  const deleteFolder = useCallback(async (rawPath: string, recursive = false): Promise<{ ok: boolean; code?: string; message?: string; changesetId?: string }> => {
    const clean = rawPath.trim().replace(/^\/+|\/+$/g, '')
    const CORE = ['inbox', 'journal', 'calendar', 'projects', 'people', 'system']
    if (!clean || CORE.includes(clean) || clean.startsWith('system/')) return { ok: false, code: 'E_CORE_LOCKED', message: 'core directory cannot be deleted' }
    if (liveRef.current) {
      try {
        const r = await docSync.deleteFolder(clean, recursive)
        return r.ok ? { ok: true, changesetId: r.changesetId } : { ok: false, code: r.code, message: r.message }
      } catch (e) {
        return { ok: false, code: isApiError(e) ? e.code : 'E_NETWORK', message: e instanceof Error ? e.message : String(e) }
      }
    }
    if (!demoRef.current) return { ok: false, code: 'E_NETWORK', message: 'not connected' }
    const prefix = `${clean}/`
    const allPaths = [...new Set([...Object.keys(BODIES[langRef.current]).filter((p) => !deletedDemoRef.current.includes(p)), ...Object.keys(overridesRef.current)])]
    const childDocs = allPaths.filter((p) => p.startsWith(prefix))
    const childFolders = foldersRef.current.filter((f) => f === clean || f.startsWith(prefix))
    if (!recursive && (childDocs.length > 0 || childFolders.some((f) => f !== clean))) return { ok: false, code: 'E_CONFLICT', message: 'folder is not empty' }
    for (const p of childDocs) putLocal(p, undefined)
    const next = foldersRef.current.filter((f) => f !== clean && !f.startsWith(prefix))
    foldersRef.current = next; setFolders(next)
    setData((current) => ({ ...current, docs: removeDocNode(current.docs, clean) }))
    return { ok: true }
  }, [putLocal])

  const moveDoc = useCallback(async (rawFrom: string, rawTo: string, kind: 'auto' | 'doc' | 'folder' = 'auto'): Promise<{ ok: boolean; code?: string; message?: string; moved?: { from: string; to: string }[]; updatedLinks?: string[]; changesetId?: string }> => {
    const from = rawFrom.trim().replace(/^\/+|\/+$/g, '')
    const to = rawTo.trim().replace(/^\/+|\/+$/g, '')
    if (!from || !to || from === to) return { ok: false, code: 'E_VALIDATION', message: 'invalid move path' }
    if (to.startsWith(from + '/')) return { ok: false, code: 'E_MOVE_CYCLE', message: 'cannot move into own subtree' }
    if (liveRef.current) {
      try {
        const r = await docSync.move(from, to, kind)
        return r.ok ? { ok: true, moved: r.moved, updatedLinks: r.updatedLinks, changesetId: r.changesetId } : { ok: false, code: r.code, message: r.message }
      } catch (e) {
        return { ok: false, code: isApiError(e) ? e.code : 'E_NETWORK', message: e instanceof Error ? e.message : String(e) }
      }
    }
    if (!demoRef.current) return { ok: false, code: 'E_NETWORK', message: 'not connected' }
    // Demo mode: atomic in-memory move + full wikilink rewrite
    const CORE = ['inbox', 'journal', 'calendar', 'projects', 'people', 'system']
    if (from.split('/')[0] === 'system' || to.split('/')[0] === 'system' || CORE.includes(from)) return { ok: false, code: 'E_CORE_LOCKED', message: 'core path locked' }
    const del = new Set(deletedDemoRef.current)
    const allPaths = [...new Set([...Object.keys(BODIES[langRef.current]).filter((p) => !del.has(p)), ...Object.keys(overridesRef.current)])]
    const prefix = `${from}/`
    const srcDocs = allPaths.filter((p) => (kind !== 'folder' && p === from) || p.startsWith(prefix))
    const srcFolders = foldersRef.current.filter((f) => f === from || f.startsWith(prefix))
    if (srcDocs.length === 0 && srcFolders.length === 0) return { ok: false, code: 'E_DOC_NOT_FOUND', message: 'not found' }
    const remap = (p: string) => (p === from ? to : `${to}${p.slice(from.length)}`)
    const moved = srcDocs.map((p) => ({ from: p, to: remap(p) }))
    const srcSet = new Set(srcDocs)
    const existingSet = new Set(allPaths)
    if (moved.some((m) => existingSet.has(m.to) && !srcSet.has(m.to))) return { ok: false, code: 'E_MOVE_EXISTS', message: 'target already exists' }
    const rewriteMap = new Map(moved.map((m) => [m.from, m.to]))
    const snapshots = new Map<string, string>()
    for (const p of srcDocs) { const b = bodyOf(p); if (b !== undefined) snapshots.set(p, b) }
    for (const m of moved) putLocal(m.from, undefined)
    for (const m of moved) {
      const oldBody = snapshots.get(m.from) ?? ''
      putLocal(m.to, rewriteWikilinks(oldBody, rewriteMap))
    }
    const updatedLinks: string[] = []
    for (const p of allPaths) {
      if (srcSet.has(p)) continue
      const b = bodyOf(p); if (!b) continue
      const nextB = rewriteWikilinks(b, rewriteMap)
      if (nextB !== b) { putLocal(p, nextB); updatedLinks.push(p) }
    }
    if (srcFolders.length > 0) {
      const kept = foldersRef.current.filter((f) => f !== from && !f.startsWith(prefix))
      const added: string[] = []
      for (const f of srcFolders) {
        const mapped = remap(f)
        const segs = mapped.split('/')
        for (let i = 1; i <= segs.length; i++) added.push(segs.slice(0, i).join('/'))
      }
      const nextF = [...new Set([...kept, ...added])].sort()
      foldersRef.current = nextF; setFolders(nextF)
    }
    if (moved.length > 0) {
      setRedirects((prev) => {
        const next = { ...prev }
        for (const m of moved) {
          for (const [k, v] of Object.entries(next)) if (v === m.from) next[k] = m.to
          next[m.from] = m.to
        }
        return next
      })
    }
    return { ok: true, moved, updatedLinks }
  }, [bodyOf, putLocal])
  const syncExternalFiles = useCallback((files: ExternalFile[]): string[] => {
    const added: string[] = []
    for (const f of files) {
      const path = normalizeExternalPath(f.path)
      if (!path || bodyOf(path) !== undefined || added.includes(path)) continue
      putDocumentBody(path, f.body ?? '', { updatedAt: localIso(clockNow()), by: 'human' }); added.push(path)
    }
    return added
  }, [bodyOf, putDocumentBody])
  useEffect(() => {
    if (!import.meta.env.DEV) return
    const w = window as unknown as { __aaDev?: Record<string, unknown> }
    w.__aaDev = { ...w.__aaDev, syncExternalFiles }
    return () => { if (w.__aaDev) delete w.__aaDev.syncExternalFiles }
  }, [syncExternalFiles])
  /** One user gesture = one change per document, via putDocumentBody. Returns the undo (restores the prior text), or null when nothing changed. */
  const editDocs = useCallback((edits: DocEdit[]): (() => void) | null => {
    const rec: { path: string; before: string | undefined; after: string; meta?: DocumentMeta; inverses: ((md: string) => string)[] }[] = []
    for (const path of new Set(edits.map((e) => e.path))) {
      const mine = edits.filter((e) => e.path === path)
      const cur = bodyOf(path), before = overridesRef.current[path]
      const after = mine.reduce((md, e) => e.update(md), cur ?? mine.find((e) => e.create)?.create?.() ?? '')
      if (after === cur) continue
      const node = flatDocs(dataRef.current.docs).find((n) => n.path === path)
      rec.push({ path, before, after, meta: node ? { updatedAt: node.updatedAt, by: node.by } : undefined, inverses: mine.map((e) => e.inverse).filter((f): f is (md: string) => string => !!f).reverse() })
      putDocumentBody(path, after, { updatedAt: localIso(clockNow()), by: 'human' })
    }
    if (!rec.length) return null
    return () => { for (const r of rec) { const now = bodyOf(r.path); if (now === r.after) putDocumentBody(r.path, r.before, r.meta); else if (r.inverses.length && now !== undefined) putDocumentBody(r.path, r.inverses.reduce((md, f) => f(md), now)) } }
  }, [bodyOf, putDocumentBody])
  const todoEdit = useCallback((todo: TodoItem, patch: Partial<TodoItem>): DocEdit => {
    const path = todo.doc?.path ?? INBOX_TASKS, defaultProject = defaultProjectOf(docInfos().find((d) => d.path === path))
    return { path, update: (md) => applyTodoPatch(md, todo.id, patch, { docPath: path, defaultProject, lang: langRef.current }) }
  }, [docInfos])
  /** Edits that make `next` true in the calendar docs (create / patch in place / move to another month's doc). */
  const eventEdits = useCallback((prev: CalEvent | undefined, next: CalEvent): DocEdit[] => {
    const ev = without(next, 'doc') as CalEvent
    const add = (path: string): DocEdit => ({ path, create: () => newCalendarDoc(path.slice(9), langRef.current === 'zh' ? `${path.slice(9)} 日历` : `${path.slice(9)} calendar`, localIso(clockNow()).slice(0, 10)), update: (md) => appendEvent(md, ev, { docPath: path }), inverse: (md) => removeEvent(md, ev.id, { docPath: path }) })
    if (!prev) return [add(eventDocPath(ev))]
    const from = prev.doc?.path ?? eventDocPath(prev), to = isCalendarPath(from) ? eventDocPath(ev) : from
    if (from === to) return [{ path: from, update: (md) => applyEventPatch(md, prev.id, fullPatch(prev, ev), { docPath: from }), inverse: (md) => applyEventPatch(md, prev.id, fullPatch(ev, without(prev, 'doc') as CalEvent), { docPath: from }) }]
    return [{ path: from, update: (md) => removeEvent(md, prev.id, { docPath: from }), inverse: (md) => appendEvent(md, without(prev, 'doc') as CalEvent, { docPath: from }) }, add(to)]
  }, [])
  const putEvent = useCallback((event: CalEvent) => editDocs(eventEdits(liveIndex().events.find((e) => e.id === event.id), event)), [editDocs, eventEdits, liveIndex])
  const putTask = useCallback((task: Task) => setData((current) => ({ ...current, tasks: current.tasks.some((item) => item.id === task.id) ? current.tasks.map((item) => item.id === task.id ? task : item) : [...current.tasks, task] })), [])
  const removeTask = useCallback((id: string) => setData((current) => ({ ...current, tasks: current.tasks.filter((task) => task.id !== id) })), [])
  const [handledIds, setHandled] = useState<string[]>([])
  const [inboxTotal] = useState(() => (demo ? buildMock(initialLang()).inbox.length : 0))
  const [quietHours, setQuietHours] = useState({ from: '22:00', to: '08:00' })
  const [autoApprove, setAuto] = useState<Record<string, boolean>>({ suggestion: false, proposal: false })
  const [commandOpen, setCommandOpen] = useState(false)
  const [captureOpen, setCaptureOpen] = useState(false)
  const [toasts, setToasts] = useState<Toast[]>([])
  const nextToast = useRef(1)
  const snoozed = useRef<InboxItem[]>([])
  const settledUndos = useRef(new Map<string, () => void>())

  // switching language re-builds demo data in that language but keeps user's handled state
  const setLang = useCallback((l: Lang) => {
    try { localStorage.setItem('aa.lang', l) } catch {}
    setPrefs({ lang: l })
    setLangState(l)
    setData((prev) => {
      if (!demoRef.current) return prev
      const fresh = buildMock(l)
      return { ...fresh, docs: applyDocumentMeta(withCalendarNodes(fresh.docs, Object.keys(overridesRef.current), l), documentMeta), inbox: fresh.inbox.filter((i) => prev.inbox.some((p) => p.id === i.id)), sessions: [...fresh.sessions.map((x) => { const p = prev.sessions.find((y) => y.id === x.id); return p ? { ...x, state: p.state, writes: p.writes, todoIds: p.todoIds } : x }), ...prev.sessions.filter((p) => p.id.startsWith('se_td_'))], chat: [...fresh.chat, ...prev.chat.filter((m) => m.todoId || m.id.startsWith('td_'))], tasks: [...fresh.tasks, ...prev.tasks.filter((k) => k.id.startsWith('tk_td_'))] }
    })
  }, [documentMeta])
  const setTheme = useCallback((t: ThemePref) => {
    try { localStorage.setItem('aa.theme', t) } catch {}
    setPrefs({ theme: t })
    setThemeState(t)
  }, [])
  const setAccent = useCallback((a: AccentId) => {
    try { localStorage.setItem('aa.accent', a) } catch {}
    applyAccent(a)
    setPrefs({ accent: a })
    setAccentState(a)
  }, [])

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const phoneMq = window.matchMedia('(max-width: 719px)')
    const apply = () => {
      const dark = theme === 'dark' || (theme === 'system' && mq.matches)
      document.documentElement.dataset.theme = dark ? 'dark' : 'light'
      applyAccent(accent)
      setStatusBarDark(dark, readThemeChromeColor(dark, phoneMq.matches))
      document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
    }
    apply()
    mq.addEventListener('change', apply)
    phoneMq.addEventListener('change', apply)
    return () => {
      mq.removeEventListener('change', apply)
      phoneMq.removeEventListener('change', apply)
    }
  }, [theme, accent, lang])

  // Unified deep-link consumer (`?connect=`, `anywhereai://connect?...`, and widget `anywhereai://open?...`) across browser URL, Electron `consumeDeepLink`/`onDeepLink`, and Capacitor `getLaunchUrl`/`appUrlOpen`.
  const nativeLaunchFetchedRef = useRef(false)
  useEffect(() => {
    const handleUrl = (rawUrl: string) => {
      dispatchIncomingDeepLink(rawUrl, {
        currentHref: window.location.href,
        currentHash: window.location.hash,
        onboardingDone: getPrefs().onboardingDone,
        setHash: (hash) => { window.location.hash = hash },
        replaceUrl: (cleaned) => {
          if (typeof window.history?.replaceState === 'function') {
            window.history.replaceState(null, '', cleaned)
          }
        },
      })
    }
    handleUrl(window.location.href)
    if (!nativeLaunchFetchedRef.current) {
      nativeLaunchFetchedRef.current = true
      void getNativeLaunchUrl().then((url) => { if (url) handleUrl(url) })
    }
    const onHash = () => handleUrl(window.location.href)
    window.addEventListener('hashchange', onHash)
    const offNative = onNativeDeepLink(handleUrl)
    return () => { window.removeEventListener('hashchange', onHash); offNative() }
  }, [])

  const toastsRef = useRef<Toast[]>([])
  const toastTimers = useRef(new Map<number, number>())
  const dismissToast = useCallback((id: number) => {
    const timer = toastTimers.current.get(id)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      toastTimers.current.delete(id)
    }
    const next = toastsRef.current.filter((x) => x.id !== id)
    toastsRef.current = next
    setToasts(next)
  }, [])
  useEffect(() => () => {
    for (const timer of toastTimers.current.values()) window.clearTimeout(timer)
    toastTimers.current.clear()
  }, [])
  const toast = useCallback((text: string, o?: ToastOptions) => {
    const tone = o?.tone ?? 'default'
    const duration = o?.durationMs ?? (o?.undo ? 6000 : tone === 'danger' ? 3800 : 2400)
    const groupKey = o?.groupKey ?? (!o?.undo ? `${tone}:${text}` : undefined)
    const prev = toastsRef.current
    const existingIdx = groupKey && !o?.undo
      ? prev.findIndex((x) => x.groupKey === groupKey && !x.undo)
      : -1
    let id: number
    let next: Toast[]
    if (existingIdx >= 0) {
      const cur = prev[existingIdx]!
      id = cur.id
      next = prev.slice()
      next[existingIdx] = { ...cur, text, tone: o?.tone, count: (cur.count ?? 1) + 1 }
    } else {
      id = nextToast.current++
      const dropped = prev.slice(0, Math.max(0, prev.length - 1))
      for (const d of dropped) {
        const dt = toastTimers.current.get(d.id)
        if (dt !== undefined) { window.clearTimeout(dt); toastTimers.current.delete(d.id) }
      }
      next = [...prev.slice(-1), { id, text, undo: o?.undo, tone: o?.tone, groupKey, count: 1 }]
    }
    toastsRef.current = next
    setToasts(next)
    const prevTimer = toastTimers.current.get(id)
    if (prevTimer !== undefined) window.clearTimeout(prevTimer)
    toastTimers.current.set(id, window.setTimeout(() => dismissToast(id), duration))
  }, [dismissToast])

  const tr = useCallback((k: string, p?: Record<string, string | number>) => translate(lang, k, p), [lang])
  // live mode: wire the doc write-through to this store and pull the hub's documents when a hub is configured
  const namespace = useRef(hub)
  useEffect(() => {
    if (namespace.current === hub) return
    namespace.current = hub; docSync.reset()
    // a hub we have seen before paints its last accepted library once docSync.startLibrary() has read it
    const cached: Record<string, string> = {}
    overridesRef.current = cached; setDocumentBodies(cached); setDocumentMeta({}); setFolders([]); setRedirects({}); setHandled([])
    setData(() => {
      const mock = demo ? buildMock(langRef.current) : emptyData()
      return { ...mock, docs: withCalendarNodes(mock.docs, Object.keys(cached), langRef.current) }
    })
  }, [hub, live, demo])
  const docsEnabled = usePluginEnabled('anywhere.docs')
  useEffect(() => { docSync.attach({ putLocal: (p, b) => putLocal(p, b), putLocalBatch, setFolders, setRedirects, bodyOf, paths: () => Object.keys(overridesRef.current), lang: () => langRef.current, toast, t: tr }) }, [putLocal, putLocalBatch, bodyOf, toast, tr])
  useEffect(() => { if (!hub || !docsEnabled) return; return docSync.startLibrary() }, [hub, docsEnabled])

  const removeInbox = useCallback((id: string) => {
    let removed: InboxItem | undefined
    setData((d) => { removed = d.inbox.find((i) => i.id === id); return { ...d, inbox: d.inbox.filter((i) => i.id !== id) } })
    setHandled((h) => [...h, id])
    return () => { if (removed) { const r = removed; setData((d) => ({ ...d, inbox: [r, ...d.inbox] })); setHandled((h) => h.filter((x) => x !== id)) } }
  }, [])

  const approve = useCallback((id: string, opts?: ApproveOptions) => {
    const item = data.inbox.find((i) => i.id === id)
    if (!item) return
    const events = liveIndex().events
    const affectedIds = new Set([...(item.attachedEvents ?? []), ...(opts?.events ?? []).map((event) => event.id)])
    const after = new Map((opts?.events ?? []).map((event) => [event.id, event]))
    // events are Markdown lines: approving = patching those lines (one change per calendar doc)
    const edits = [...affectedIds].flatMap((eid) => { const prev = events.find((event) => event.id === eid); const next = after.get(eid) ?? (prev && { ...prev, status: 'confirmed' as const }); return next ? eventEdits(prev, next) : [] })
    const undoDocs = editDocs(edits)
    const restore = removeInbox(id)
    const receipt = { id: 'approval_' + id, kind: 'approval' as const, text: opts?.title?.trim() || item.title, docTitle: tr('capture.inboxDoc'), docPath: 'inbox/tasks', at: localIso(clockNow()), by: data.agents.find((agent) => agent.id === (opts?.agentId ?? item.agentId))?.name ?? tr('common.agent') }
    setData((d) => ({ ...d, settled: [receipt, ...d.settled.filter((entry) => entry.id !== receipt.id)] }))
    const undo = () => {
      if (!settledUndos.current.has(receipt.id)) return
      settledUndos.current.delete(receipt.id)
      restore()
      undoDocs?.()
      setData((d) => ({ ...d, settled: d.settled.filter((entry) => entry.id !== receipt.id) }))
    }
    settledUndos.current.set(receipt.id, undo)
    toast(tr(opts?.edited ? 'toast.approvedEdited' : 'toast.approved'), { tone: 'ok', undo })
  }, [data.inbox, data.agents, removeInbox, toast, tr, liveIndex, editDocs, eventEdits])
  const reject = useCallback((id: string) => { const restore = removeInbox(id); toast(tr('toast.rejected'), { undo: restore }) }, [removeInbox, toast, tr])
  const batchDecideDemo = useCallback((ids: string[], action: 'approve' | 'reject'): number => {
    const idSet = new Set(ids)
    const items = data.inbox.filter((i) => idSet.has(i.id))
    if (items.length === 0) return 0
    const idList = items.map((i) => i.id)
    const idSetMatched = new Set(idList)
    let undoDocs: (() => void) | null = null
    const receipts: Mock['settled'] = []
    if (action === 'approve') {
      const events = liveIndex().events
      const affectedIds = new Set(items.flatMap((it) => it.attachedEvents ?? []))
      const edits = [...affectedIds].flatMap((eid) => {
        const prev = events.find((ev) => ev.id === eid)
        const next = prev ? { ...prev, status: 'confirmed' as const } : undefined
        return next ? eventEdits(prev, next) : []
      })
      undoDocs = editDocs(edits)
      const nowIso = localIso(clockNow())
      for (const item of items) {
        receipts.push({
          id: 'approval_' + item.id,
          kind: 'approval',
          text: item.title,
          docTitle: tr('capture.inboxDoc'),
          docPath: 'inbox/tasks',
          at: nowIso,
          by: data.agents.find((agent) => agent.id === item.agentId)?.name ?? tr('common.agent'),
        })
      }
    }
    const receiptIds = new Set(receipts.map((r) => r.id))
    setData((d) => ({
      ...d,
      inbox: d.inbox.filter((i) => !idSetMatched.has(i.id)),
      settled: action === 'approve'
        ? [...receipts, ...d.settled.filter((entry) => !receiptIds.has(entry.id))]
        : d.settled,
    }))
    setHandled((h) => [...h, ...idList])
    let undone = false
    const undo = () => {
      if (undone) return
      undone = true
      for (const r of receipts) settledUndos.current.delete(r.id)
      undoDocs?.()
      setData((d) => ({
        ...d,
        inbox: [...items, ...d.inbox.filter((x) => !idSetMatched.has(x.id))],
        settled: action === 'approve' ? d.settled.filter((entry) => !receiptIds.has(entry.id)) : d.settled,
      }))
      setHandled((h) => h.filter((x) => !idSetMatched.has(x)))
    }
    for (const r of receipts) settledUndos.current.set(r.id, undo)
    toast(
      tr(action === 'approve' ? 'inbox.batch.approvedSummary' : 'inbox.batch.dismissedSummary', { n: items.length }),
      { ...(action === 'approve' ? { tone: 'ok' as const } : {}), undo },
    )
    return items.length
  }, [data.inbox, data.agents, liveIndex, eventEdits, editDocs, tr, toast])
  const snooze = useCallback((id: string) => {
    const item = data.inbox.find((i) => i.id === id); if (item) snoozed.current.push(item)
    const restore = removeInbox(id); toast(tr('toast.snoozed'), { undo: restore })
  }, [data.inbox, removeInbox, toast, tr])
  const answer = useCallback((id: string, option: string) => { const restore = removeInbox(id); toast(tr('toast.answered', { option }), { tone: 'ok', undo: restore }) }, [removeInbox, toast, tr])

  const toggleTodo = useCallback((id: string) => {
    const todo = liveIndex().todos.find((t) => t.id === id); if (!todo) return
    const done = !todo.done
    editDocs([todoEdit(todo, { done, state: done ? 'done' : todo.sessionIds?.length ? 'ready' : 'open' })])
  }, [liveIndex, editDocs, todoEdit])
  const deleteTodo = useCallback((todoId: string): boolean => {
    const todo = liveIndex().todos.find((x) => x.id === todoId)
    if (!todo) return false
    const path = todo.doc?.path ?? INBOX_TASKS
    const defaultProject = defaultProjectOf(docInfos().find((d) => d.path === path))
    const saved = without(todo, 'doc')
    const undo = editDocs([{
      path,
      update: (md) => removeTodo(md, todo.id, { docPath: path }),
      inverse: (md) => appendTodo(md, saved, { defaultProject }),
    }])
    toast(tr('todo.toast.deleted'), undo ? { undo } : undefined)
    return true
  }, [liveIndex, docInfos, editDocs, toast, tr])
  const setTodoState = useCallback((todoId: string, nextState: TodoState): boolean => {
    const todo = liveIndex().todos.find((x) => x.id === todoId)
    if (!todo) return false
    const done = nextState === 'done'
    const patch: Partial<TodoItem> = {
      done,
      state: nextState,
      ...(nextState !== 'blocked' ? { blockedReason: undefined } : {}),
    }
    editDocs([todoEdit(todo, patch)])
    return true
  }, [liveIndex, editDocs, todoEdit])
  const batchUpdateTodos = useCallback((todoIds: string[], patch: Partial<Pick<TodoItem, 'done' | 'state' | 'due' | 'priority'>>): number => {
    const idSet = new Set(todoIds)
    const matched = liveIndex().todos.filter((x) => idSet.has(x.id))
    if (!matched.length) return 0
    const normalizedPatch: Partial<TodoItem> = {
      ...patch,
      ...(patch.state !== undefined && patch.done === undefined ? { done: patch.state === 'done' } : {}),
      ...(patch.done !== undefined && patch.state === undefined ? { state: patch.done ? 'done' : 'open' } : {}),
    }
    const undo = editDocs(matched.map((todo) => todoEdit(todo, normalizedPatch)))
    if (undo) {
      toast(tr('todo.board.batchUpdated', { n: matched.length }), { tone: 'ok', undo })
    }
    return matched.length
  }, [liveIndex, editDocs, todoEdit, toast, tr])
  const batchDeleteTodos = useCallback((todoIds: string[]): number => {
    const idSet = new Set(todoIds)
    const matched = liveIndex().todos.filter((x) => idSet.has(x.id))
    if (!matched.length) return 0
    const infos = docInfos()
    const edits: DocEdit[] = matched.map((todo) => {
      const path = todo.doc?.path ?? INBOX_TASKS
      const defaultProject = defaultProjectOf(infos.find((d) => d.path === path))
      const saved = without(todo, 'doc')
      return {
        path,
        update: (md) => removeTodo(md, todo.id, { docPath: path }),
        inverse: (md) => appendTodo(md, saved, { defaultProject }),
      }
    })
    const undo = editDocs(edits)
    toast(tr('todo.board.batchDeleted', { n: matched.length }), undo ? { undo } : undefined)
    return matched.length
  }, [liveIndex, docInfos, editDocs, toast, tr])
  const updateDemoAgent = useCallback((agentId: string, patch: Partial<Pick<Agent, 'name' | 'role' | 'instructions' | 'model' | 'color' | 'botStatus' | 'state'>>) => {
    setData((d) => ({
      ...d,
      agents: d.agents.map((a) => (a.id === agentId ? { ...a, ...patch } : a)),
    }))
  }, [])
  const undoSettled = useCallback((id: string) => { settledUndos.current.get(id)?.(); setData((d) => ({ ...d, settled: d.settled.map((s) => (s.id === id ? { ...s, undone: true } : s)) })); toast(tr('toast.undone')) }, [toast, tr])
  const [stopFlight, setStopFlight] = useState<StopFlightSnapshot>(() => ({
    stoppingAgentIds: new Set<string>(),
    stoppingSessionIds: new Set<string>(),
    stoppingAll: false,
  }))
  const stopFlightCtrl = useRef<ReturnType<typeof createStopFlightController> | null>(null)
  if (!stopFlightCtrl.current) {
    stopFlightCtrl.current = createStopFlightController((snap) => setStopFlight(snap))
  }
  const stopAgent = useCallback((id: string) => {
    if (liveRef.current) {
      const ag = liveAgentsRef.current.find((a) => a.id === id)
      const deviceId = ag?.deviceId ?? (id.includes(':') ? id.slice(0, id.indexOf(':')) : undefined)
      const wireId = deviceId ? wireAgentId(deviceId, id) : id
      const req = stopFlightCtrl.current!.runAgent(id, () =>
        hubClient.post<{ stoppedSessions?: number; failed?: { sessionId: string; code: string }[] }>(
          `/api/v1/agents/${encodeURIComponent(wireId)}/stop`,
          { ...(deviceId ? { deviceId } : {}), dropQueue: true },
        ),
      )
      if (!req) return
      void req.then((r) => {
        void Promise.all([liveSessions.refresh(), liveTasks.refresh(), liveInbox.refresh()])
        if (r?.failed?.length) {
          const reason = errText(tr, r.failed[0].code)
          toast(r.stoppedSessions ? tr('toast.stopPartial', { stopped: r.stoppedSessions, failed: r.failed.length, reason }) : reason, { tone: 'danger' })
        } else {
          toast(tr('toast.stopped'), { tone: 'ok' })
        }
      }).catch((e) => {
        void Promise.all([liveSessions.refresh(), liveTasks.refresh(), liveInbox.refresh()])
        toast(errText(tr, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })
      })
      return
    }
    setData((d) => ({ ...d, agents: d.agents.map((a) => (a.id === id && a.state !== 'offline' ? { ...a, state: 'idle', doing: undefined } : a)), sessions: d.sessions.map((s) => s.agentId === id && s.state !== 'archived' ? { ...s, state: 'idle', queued: 0 } : s), tasks: d.tasks.map((task) => task.agentId === id && ['running', 'queued', 'waiting_user', 'waiting_device'].includes(task.state) ? { ...task, state: 'paused' } : task) }))
    toast(tr('toast.stopped'))
  }, [liveSessions, liveTasks, liveInbox, toast, tr])
  const stopSession = useCallback((id: string) => {
    if (liveRef.current) {
      const req = stopFlightCtrl.current!.runSession(id, () =>
        hubClient.post(`/api/v1/sessions/${encodeURIComponent(id)}/stop`, { dropQueue: true }),
      )
      if (!req) return
      void req.then(() => {
        void Promise.all([liveSessions.refresh(), liveTasks.refresh(), liveInbox.refresh()])
        toast(tr('toast.stopped'), { tone: 'ok' })
      }).catch((e) => {
        void Promise.all([liveSessions.refresh(), liveTasks.refresh(), liveInbox.refresh()])
        toast(errText(tr, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })
      })
      return
    }
    setData((d) => {
      const target = d.sessions.find((session) => session.id === id)
      const sessions = d.sessions.map((session) => session.id === id ? { ...session, state: 'idle' as const, queued: 0 } : session)
      const stillBusy = sessions.some((session) => session.agentId === target?.agentId && ['running', 'waiting_user', 'queued'].includes(session.state))
      return { ...d, sessions, agents: d.agents.map((agent) => agent.id === target?.agentId && !stillBusy && agent.state !== 'offline' ? { ...agent, state: 'idle', doing: undefined } : agent), tasks: d.tasks.map((task) => task.id === target?.taskId && ['running', 'queued', 'waiting_user', 'waiting_device'].includes(task.state) ? { ...task, state: 'paused' } : task) }
    })
    toast(tr('toast.stopped'))
  }, [liveSessions, liveTasks, liveInbox, toast, tr])
  const stopAll = useCallback(() => {
    if (liveRef.current) {
      const req = stopFlightCtrl.current!.runAll(() =>
        hubClient.post<{ stoppedSessions?: number; failed?: { sessionId: string; code: string }[] }>(
          '/api/v1/sessions/stop-all',
          { dropQueue: true },
        ),
      )
      if (!req) return
      void req.then((r) => {
        void Promise.all([liveSessions.refresh(), liveTasks.refresh(), liveInbox.refresh()])
        if (r?.failed?.length) {
          const reason = errText(tr, r.failed[0].code)
          toast(r.stoppedSessions ? tr('toast.stopPartial', { stopped: r.stoppedSessions, failed: r.failed.length, reason }) : reason, { tone: 'danger' })
        } else {
          toast(tr('toast.stoppedAll'), { tone: 'ok' })
        }
      }).catch((e) => {
        void Promise.all([liveSessions.refresh(), liveTasks.refresh(), liveInbox.refresh()])
        toast(errText(tr, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })
      })
      return
    }
    setData((d) => ({ ...d, agents: d.agents.map((a) => (a.state === 'offline' ? a : { ...a, state: 'idle', doing: undefined })), sessions: d.sessions.map((s) => s.state !== 'archived' ? { ...s, state: 'idle', queued: 0 } : s), tasks: d.tasks.map((task) => ['running', 'queued', 'waiting_user', 'waiting_device'].includes(task.state) ? { ...task, state: 'paused' } : task) }))
    toast(tr('toast.stoppedAll'))
  }, [liveSessions, liveTasks, liveInbox, toast, tr])
  /** New todo → a task line. Destination: the project's doc when `project` names an existing project doc, else `inbox/tasks` (created if absent). Returns the undo. */
  const createTodo = useCallback((todo: TodoItem): (() => void) | null => {
    const proj = (todo.projectPath || todo.project)
      ? docInfos().find((d) => d.type === 'project' && (d.path === todo.projectPath || d.path === todo.project || d.title === todo.project) && bodyOf(d.path) !== undefined)
      : undefined
    const path = proj?.path ?? INBOX_TASKS
    const defaultProject = defaultProjectOf(proj)
    return editDocs([{ path, create: () => `---\ntype: tasks\ncreated: ${localIso(clockNow()).slice(0, 10)}\n---\n# ${tr('capture.inboxDoc')}\n\n## ${langRef.current === 'zh' ? '待办' : 'Tasks'}\n`, update: (md) => appendTodo(md, todo, { defaultProject }), inverse: (md) => removeTodo(md, todo.id, { docPath: path, defaultProject }) }])
  }, [docInfos, bodyOf, editDocs, tr])
  const addTodo = useCallback((todo: Omit<TodoItem, 'id' | 'done' | 'by' | 'doc'> & { id?: string; by?: TodoItem['by'] }) => {
    const id = todo.id ?? `td_${Date.now().toString(36)}`
    createTodo({ ...todo, id, done: false, by: todo.by ?? 'human' })
    return id
  }, [createTodo])
  const ensureJournalDoc = useCallback((date?: string) => {
    const day = date ?? localIso(clockNow()).slice(0, 10), path = journalPathOf(day)
    if (bodyOf(path) !== undefined) return { path, created: false, undo: () => {} }
    putDocumentBody(path, newJournalDoc(day, langRef.current), { updatedAt: localIso(clockNow()), by: 'human' })
    return { path, created: true, undo: () => putDocumentBody(path, undefined) }
  }, [bodyOf, putDocumentBody])
  const addCapture = useCallback((text: string) => {
    const s = { id: `s_${Date.now()}`, kind: 'capture' as const, text, docTitle: tr('capture.inboxDoc'), docPath: INBOX_TASKS, at: localIso(clockNow()), by: tr('common.you') }
    const undoDoc = createTodo({ id: s.id, text, done: false, by: 'human', due: localIso(clockNow()).slice(0, 10) })
    setData((d) => ({ ...d, settled: [s, ...d.settled] }))
    const undo = () => {
      if (!settledUndos.current.has(s.id)) return
      settledUndos.current.delete(s.id)
      undoDoc?.()
      setData((d) => ({ ...d, settled: d.settled.filter((entry) => entry.id !== s.id) }))
    }
    settledUndos.current.set(s.id, undo)
    toast(tr('toast.captured'), { tone: 'ok', undo })
  }, [toast, tr, createTodo])

  // ---- todo ⇄ session binding (mock backend: simulates queued → running → review) ----
  const launching = useRef(new Set<string>())
  const settleSession = useCallback((d: Mock, sessionId: string, state: SessionState): Mock => {
    const s = d.sessions.find((x) => x.id === sessionId); if (!s) return d
    const sessions = d.sessions.map((x) => x.id === sessionId ? { ...x, state, lastAt: localIso(clockNow()), queued: state === 'queued' ? x.queued : 0, ...(state === 'archived' ? { writes: false } : {}) } : x)
    const agents = d.agents.map((a) => a.id !== s.agentId || a.state === 'offline' ? a : sessions.some((x) => x.agentId === a.id && x.state === 'waiting_user') ? { ...a, state: 'waiting_user' as const } : sessions.some((x) => x.agentId === a.id && x.state === 'running') ? { ...a, state: 'working' as const } : { ...a, state: 'idle' as const, doing: undefined })
    const tasks = d.tasks.map((k) => k.id === s.taskId && k.id.startsWith('tk_td_') ? { ...k, state: state === 'running' ? 'running' as const : state === 'waiting_user' ? 'waiting_user' as const : state === 'idle' ? 'review' as const : k.state } : k)
    return { ...d, sessions, agents, tasks }
  }, [])
  /** The todo half of a session state change: the todos it drives are task lines, so this patches their docs (docs/todo-sessions.md §3.2). */
  const settleTodos = useCallback((sessionId: string, state: SessionState, extra: Partial<TodoItem> = {}) => {
    const edits = liveIndex().todos.filter((t) => t.activeSessionId === sessionId).map((t) => todoEdit(t, state === 'archived'
      ? { ...extra, activeSessionId: undefined, ...(TODO_ACTIVE.includes(todoStateOf(t)) ? { state: 'ready' as const } : {}) }
      : { ...extra, state: deriveTodoState(state, todoStateOf(t)) }))
    editDocs(edits)
  }, [liveIndex, todoEdit, editDocs])
  const syncTodoFromSession = useCallback((sessionId: string, state?: SessionState) => {
    const curSessions = liveRef.current ? liveSessions.data : dataRef.current.sessions
    const st = state ?? curSessions.find((x) => x.id === sessionId)?.state ?? 'idle'
    if (!curSessions.some((x) => x.id === sessionId)) return
    if (!liveRef.current) setData((d) => settleSession(d, sessionId, st))
    settleTodos(sessionId, st)
  }, [liveSessions.data, settleSession, settleTodos])

  const launchTodo = useCallback((todoId: string, o: LaunchOptions = {}): LaunchResult => {
    if (!demoRef.current) { toast(langRef.current === 'zh' ? '请在对话页选择真实 Agent 发起会话' : 'Open a real agent session from Chat'); return {ok:false,code:'E_NO_AGENT'} }
    const todos = liveIndex().todos
    const todo = todos.find((x) => x.id === todoId)
    if (!todo) return { ok: false, code: 'E_TODO_NOT_FOUND' }
    if (launching.current.has(todoId)) return { ok: false, code: 'E_ALREADY_LAUNCHED', sessionId: todo.activeSessionId }
    const pv = resolveLaunchPreview({ agents: data.agents, devices: data.devices, sessions: data.sessions, todos }, todo, o)
    if (pv.blocker) return { ok: false, code: pv.blocker, sessionId: pv.activeSession?.id }
    const agent = pv.agent!
    const target = pv.mode === 'attach' ? data.sessions.find((x) => x.id === o.sessionId) : pv.mode === 'resume' ? data.sessions.find((x) => x.id === (o.sessionId ?? pv.boundSession?.id)) : undefined
    if (pv.mode === 'attach' && (!target || target.state === 'archived')) return { ok: false, code: 'E_SESSION_NOT_FOUND' }
    if (pv.mode === 'attach' && !pv.attachable.some((x) => x.id === target!.id) && !todo.sessionIds?.includes(target!.id)) return { ok: false, code: 'E_SESSION_BOUND_ELSEWHERE', sessionId: target!.id }
    if (pv.mode === 'resume' && (!target || (agent.kind === 'cli' && !target.engineRef))) return { ok: false, code: 'E_NO_ENGINE_REF', sessionId: target?.id }
    const mode = pv.mode
    const now = localIso(clockNow()), stamp = Date.now().toString(36)
    const sessionId = target?.id ?? `se_td_${stamp}`
    const taskId = `tk_td_${stamp}`
    const queued = pv.willQueue
    const customPrompt = o.prompt?.trim()
    const text = customPrompt || buildFirstPrompt(todo, tr, { cwd: pv.cwd, writes: pv.writes, ...(pv.budget ? { budget: pv.budget } : {}), mode })
    const task: Task = { id: taskId, title: todo.text, goal: todo.notes ?? todo.text, state: queued ? 'waiting_device' : 'queued', agentId: agent.id, deviceId: agent.deviceId ?? undefined, startedAt: now, doneWhen: todo.acceptance ?? [] }
    const session: Session = target ? { ...target, state: 'queued', taskId, writes: mode === 'resume' ? pv.writes : target.writes, lastAt: now, todoIds: Array.from(new Set([...(target.todoIds ?? []), todoId])) }
      : { id: sessionId, agentId: agent.id, title: todoSessionTitle(todo), cwd: pv.cwd || undefined, state: 'queued', startedBy: o.startedBy ?? 'you', writes: pv.writes && !!pv.cwd, taskId, lastAt: now, queued: queued ? 1 : 0, todoIds: [todoId] }
    launching.current.add(todoId)
    setData((d) => ({
      ...d, tasks: [...d.tasks, task],
      sessions: target ? d.sessions.map((x) => x.id === sessionId ? session : x) : [session, ...d.sessions],
      chat: o.sendContext === false && mode === 'attach' ? d.chat : [...d.chat, { id: `td_${stamp}`, sessionId, role: 'user', from: o.startedBy ?? 'you', text, at: now, todoId }],
    }))
    // the todo's launch / binding state lives in its task line's machine comment (one doc patch)
    editDocs([todoEdit(todo, { done: false, state: 'launching', activeSessionId: sessionId, taskId, blockedReason: undefined, sessionIds: Array.from(new Set([...(todo.sessionIds ?? []), sessionId])), launch: { ...todo.launch, agentId: agent.id, deviceId: agent.deviceId ?? undefined, cwd: pv.cwd || undefined, writes: pv.writes, approval: pv.approval, ...(pv.budget ? { budget: pv.budget } : {}) } })])
    window.setTimeout(() => launching.current.delete(todoId), 600)
    if (!queued) {
      window.setTimeout(() => {
        if (dataRef.current.sessions.find((x) => x.id === sessionId)?.state !== 'queued') return
        setData((d) => {
          const next = settleSession(d, sessionId, 'running')
          return { ...next, sessions: next.sessions.map((x) => x.id === sessionId && !x.engineRef && agent.kind === 'cli' ? { ...x, engineRef: stamp.slice(-6) } : x), agents: next.agents.map((a) => a.id === agent.id ? { ...a, doing: todo.text } : a) }
        })
        settleTodos(sessionId, 'running')
      }, 700)
      window.setTimeout(() => {
        if (dataRef.current.sessions.find((x) => x.id === sessionId)?.state !== 'running') return
        const summary = tr('todoLaunch.sim.result', { text: todo.text })
        setData((d) => {
          const next = settleSession(d, sessionId, 'idle')
          return { ...next, chat: [...next.chat, { id: `td_r_${stamp}`, sessionId, role: 'agent', agentId: agent.id, text: summary, at: localIso(clockNow()), result: true, card: { type: 'write', docTitle: todo.project ?? tr('capture.inboxDoc'), docPath: 'inbox/tasks', summary: tr('todoLaunch.sim.write') } }] }
        })
        settleTodos(sessionId, 'idle', { resultSummary: summary })
      }, 4700)
    }
    toast(tr(queued ? 'todoLaunch.toast.queued' : mode === 'attach' ? 'todoLaunch.toast.attached' : 'todoLaunch.toast.started', { agent: agent.name }), { tone: 'ok' })
    return { ok: true, sessionId, queued, mode }
  }, [data, tr, toast, settleSession, settleTodos, liveIndex, editDocs, todoEdit])

  const updateTodo = useCallback((todoId: string, patch: TodoDetailsPatch): boolean => {
    const todo = liveIndex().todos.find((x) => x.id === todoId)
    if (!todo) return false
    const next: TodoDetailsPatch = { ...patch }
    if ('text' in next && !next.text?.trim()) delete next.text
    if (next.launch && !Object.values(next.launch).some((v) => v !== undefined)) next.launch = undefined

    const mergedText = (next.text?.trim() || todo.text).trim()
    const mergedNotes = 'notes' in next ? next.notes : todo.notes
    const mergedAccept = 'acceptance' in next ? next.acceptance : todo.acceptance
    const mergedLinks = 'links' in next ? next.links : todo.links
    const mergedPrio = 'priority' in next ? next.priority : todo.priority
    const mergedDue = 'due' in next ? next.due : todo.due
    const wantDetailDoc = Boolean(todo.detailDoc || next.detailDoc || mergedNotes?.trim() || mergedAccept?.length)

    const edits: DocEdit[] = []
    if (wantDetailDoc) {
      const todoDocPath = todo.doc?.path ?? INBOX_TASKS
      const existingPaths = [...Object.keys(demoRef.current ? BODIES[langRef.current] : {}), ...Object.keys(overridesRef.current)]
      const detailPath = next.detailDoc ?? todo.detailDoc ?? todoDetailPath(todoDocPath, mergedText, todo.id, existingPaths)
      next.detailDoc = detailPath
      const detailBody = serializeTodoDetailDoc({
        title: mergedText,
        todoDocPath,
        due: mergedDue,
        priority: mergedPrio,
        project: todo.project,
        notes: mergedNotes,
        acceptance: mergedAccept,
        links: mergedLinks,
        source: todo.source,
        created: localIso(clockNow()).slice(0, 10),
        lang: langRef.current,
        existingBody: bodyOf(detailPath),
      })
      edits.push({ path: detailPath, create: () => '', update: () => detailBody })
    }
    edits.push(todoEdit(todo, next))
    return editDocs(edits) !== null
  }, [liveIndex, bodyOf, editDocs, todoEdit])

  const ensureTodoDetailDoc = useCallback((todoId: string, patch: TodoDetailsPatch = {}): string | null => {
    const todo = liveIndex().todos.find((x) => x.id === todoId)
    if (!todo) return null
    const todoDocPath = todo.doc?.path ?? INBOX_TASKS
    const mergedText = (patch.text?.trim() || todo.text).trim()
    const existingPaths = [...Object.keys(demoRef.current ? BODIES[langRef.current] : {}), ...Object.keys(overridesRef.current)]
    const detailPath = todo.detailDoc ?? patch.detailDoc ?? todoDetailPath(todoDocPath, mergedText, todo.id, existingPaths)
    updateTodo(todoId, { ...patch, detailDoc: detailPath })
    return detailPath
  }, [liveIndex, updateTodo])

  const launchTodoLive = useCallback(async (todoId: string, o: LaunchOptions = {}): Promise<LaunchResult> => {
    const todos = liveIndex().todos
    const todo = todos.find((x) => x.id === todoId)
    if (!todo) return { ok: false, code: 'E_TODO_NOT_FOUND' }
    if (launching.current.has(todoId)) return { ok: false, code: 'E_ALREADY_LAUNCHED', sessionId: todo.activeSessionId }
    const sessions = liveSessions.data, agents = liveAgents.data
    const pv = resolveLaunchPreview({ agents, devices: liveDevices.data, sessions, todos, projects: liveProjects.data }, todo, o)
    if (pv.blocker) return { ok: false, code: pv.blocker, sessionId: pv.activeSession?.id }
    const agent = pv.agent!
    if (!agent.deviceId && !pv.isProjectBotTarget) return { ok: false, code: 'E_AGENT_UNAVAILABLE' }
    const mode = pv.mode
    const target = mode === 'attach' ? sessions.find((x) => x.id === o.sessionId) : mode === 'resume' ? sessions.find((x) => x.id === (o.sessionId ?? pv.boundSession?.id)) : undefined
    if (mode !== 'new' && (!target || target.state === 'archived')) return { ok: false, code: 'E_SESSION_NOT_FOUND' }
    if (pv.project && !pv.isProjectBotTarget && target && target.projectId !== pv.project.id) {
      return { ok: false, code: 'E_LAUNCH_FAILED', detail: 'E_FORBIDDEN' }
    }
    if (pv.project && !pv.isProjectBotTarget && pv.cwd && !isPathWithinRoot(pv.cwd, pv.project.rootPath)) {
      return { ok: false, code: 'E_LAUNCH_FAILED', detail: 'E_FORBIDDEN' }
    }
    const text = o.prompt?.trim() || buildFirstPrompt(todo, tr, {
      cwd: pv.cwd,
      writes: pv.writes,
      ...(pv.budget ? { budget: pv.budget } : {}),
      mode,
      includeRef: Boolean(pv.isProjectBotTarget),
    })
    launching.current.add(todoId)
    try {
      if (pv.isProjectBotTarget && pv.project) {
        const botDeviceId = pv.project.botDeviceId ?? agent.deviceId ?? pv.project.deviceId
        const botAgentId = pv.project.botAgentId ?? agent.id
        if (!botDeviceId || !botAgentId) return { ok: false, code: 'E_AGENT_UNAVAILABLE' }
        // CRITICAL: Never pass `projectId` when opening a single-session Project Bot (`hub.ts:512` throws 403 E_FORBIDDEN).
        const sessionId = pv.project.botSessionId || (await openLiveSession({ deviceId: botDeviceId, agentId: botAgentId })).id
        const inputId = crypto.randomUUID()
        await hubClient.post(`/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`, { text, when: 'after_turn', inputId, clientMessageId: `cm_${inputId}`, origin: { kind: 'user' } })
        // Record the keeper back-link in `sessionIds` + `state: 'ready'` WITHOUT locking `activeSessionId`,
        // so the Project Bot can still call Core's `todo_launch` without triggering `E_ALREADY_LAUNCHED`.
        const curState = todoStateOf(todo)
        const undoRoute = editDocs([todoEdit(todo, {
          done: false,
          ...(curState === 'open' || curState === 'done' || curState === 'cancelled' ? { state: 'ready' as const } : {}),
          blockedReason: undefined,
          sessionIds: Array.from(new Set([...(todo.sessionIds ?? []), sessionId])),
          launch: { ...todo.launch, agentId: botAgentId, deviceId: botDeviceId, cwd: pv.cwd || undefined, writes: pv.writes, approval: pv.approval },
        })])
        void liveSessions.refresh()
        toast(tr('todoLaunch.toast.routedKeeper', { agent: agent.name }), { tone: 'ok', ...(undoRoute ? { undo: undoRoute } : {}) })
        return { ok: true, sessionId, queued: false, mode: 'attach' }
      }
      const targetDeviceId = pv.project ? pv.project.deviceId : agent.deviceId!
      const sessionId = target?.id ?? (await openLiveSession({
        deviceId: targetDeviceId, agentId: agent.id, title: todoSessionTitle(todo),
        ...(pv.project ? { projectId: pv.project.id } : {}),
        ...(pv.cwd ? { cwd: pv.cwd } : {}), permissionMode: pv.writes ? 'write' : 'read', writes: pv.writes,
        ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort } : {}),
      })).id
      if (!(mode === 'attach' && o.sendContext === false)) {
        const inputId = crypto.randomUUID()
        await hubClient.post(`/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`, { text, when: target ? 'after_turn' : 'now', inputId, clientMessageId: `cm_${inputId}`, origin: { kind: 'user' } })
      }
      // the binding lives in the todo's machine comment; the session state is read live from the hub (no doc write per turn)
      const undoLaunch = editDocs([todoEdit(todo, { done: false, state: 'launching', activeSessionId: sessionId, blockedReason: undefined, sessionIds: Array.from(new Set([...(todo.sessionIds ?? []), sessionId])), launch: { ...todo.launch, agentId: agent.id, deviceId: targetDeviceId, cwd: pv.cwd || undefined, writes: pv.writes, approval: pv.approval } })])
      void liveSessions.refresh()
      toast(tr(mode === 'attach' ? 'todoLaunch.toast.attached' : 'todoLaunch.toast.started', { agent: agent.name }), { tone: 'ok', ...(undoLaunch ? { undo: undoLaunch } : {}) })
      return { ok: true, sessionId, queued: false, mode }
    } catch (e) {
      const code = isApiError(e) ? e.code : 'E_NETWORK'
      if (code === 'E_WRITE_LEASE_TAKEN') return { ok: false, code }
      if (code === 'E_DEVICE_OFFLINE') return { ok: false, code: pv.project ? 'E_DEVICE_OFFLINE' : 'E_AGENT_UNAVAILABLE' }
      if (code === 'E_AGENT_NOT_FOUND') return { ok: false, code: 'E_AGENT_UNAVAILABLE' }
      return { ok: false, code: 'E_LAUNCH_FAILED', detail: code }
    } finally { launching.current.delete(todoId) }
  }, [liveIndex, liveSessions, liveAgents.data, liveDevices.data, liveProjects.data, tr, editDocs, todoEdit, toast])

  const bindSession = useCallback((todoId: string, sessionId: string) => {
    const curSessions = liveRef.current ? liveSessions.data : data.sessions
    const s = curSessions.find((x) => x.id === sessionId), todo = liveIndex().todos.find((x) => x.id === todoId)
    if (!s || !todo || s.state === 'archived') return false
    if (!liveRef.current) {
      setData((d) => ({ ...d, sessions: d.sessions.map((x) => x.id === sessionId ? { ...x, todoIds: Array.from(new Set([...(x.todoIds ?? []), todoId])) } : x) }))
    }
    editDocs([todoEdit(todo, { activeSessionId: sessionId, taskId: s.taskId ?? todo.taskId, sessionIds: Array.from(new Set([...(todo.sessionIds ?? []), sessionId])), state: s.state === 'idle' ? 'ready' : deriveTodoState(s.state, 'ready') })])
    toast(tr('todoLaunch.toast.bound'), { tone: 'ok' })
    return true
  }, [liveSessions.data, data.sessions, liveIndex, editDocs, todoEdit, tr, toast])
  const unbindSession = useCallback((todoId: string, sessionId?: string) => {
    const todo = liveIndex().todos.find((x) => x.id === todoId); const sid = sessionId ?? todo?.activeSessionId
    if (!todo || !sid) return
    if (!liveRef.current) {
      setData((d) => ({ ...d, sessions: d.sessions.map((x) => x.id === sid ? { ...x, todoIds: (x.todoIds ?? []).filter((id) => id !== todoId) } : x) }))
    }
    const nextSessionIds = (todo.sessionIds ?? []).filter((id) => id !== sid)
    const nextActive = todo.activeSessionId === sid ? undefined : todo.activeSessionId
    const nextState = todo.activeSessionId === sid && TODO_ACTIVE.includes(todoStateOf(todo))
      ? (nextSessionIds.length ? 'ready' : 'open')
      : (!nextActive && nextSessionIds.length === 0 && todoStateOf(todo) === 'ready' ? 'open' : todo.state)
    const undo = editDocs([todoEdit(todo, {
      activeSessionId: nextActive,
      sessionIds: nextSessionIds.length ? nextSessionIds : undefined,
      state: nextState,
    })])
    toast(tr('todoLaunch.toast.unbound'), undo ? { undo } : undefined)
  }, [liveIndex, editDocs, todoEdit, tr, toast])
  const markTodo = useCallback((todoId: string, to: Extract<TodoState, 'done' | 'review' | 'cancelled' | 'blocked'>, reason?: string) => {
    const todo = liveIndex().todos.find((x) => x.id === todoId); if (!todo) return
    const path = todo.doc?.path ?? INBOX_TASKS, defaultProject = defaultProjectOf(docInfos().find((d) => d.path === path))
    const patch = todoEdit(todo, { state: to, done: to === 'done', blockedReason: to === 'blocked' ? reason : undefined })
    // a recurring todo spawns its next occurrence in the same doc, in the same change
    const spawn: TodoItem | undefined = to === 'done' && todo.recur ? { ...without(todo, 'doc'), id: `${todoId}_r${Date.now().toString(36)}`, done: false, state: 'open', sessionIds: undefined, activeSessionId: undefined, taskId: undefined, resultSummary: undefined } : undefined
    editDocs([{ ...patch, update: (md) => { const next = patch.update(md); return spawn ? appendTodo(next, spawn, { defaultProject }) : next } }])
    if (to === 'done' && todo.resultSummary) {
      const curAgents = liveRef.current ? liveAgents.data : data.agents
      const curSessions = liveRef.current ? liveSessions.data : data.sessions
      const receipt = { id: `td_done_${todoId}`, kind: 'approval' as const, text: todo.resultSummary, docTitle: todo.project ?? tr('capture.inboxDoc'), docPath: INBOX_TASKS, at: localIso(clockNow()), by: curAgents.find((a) => a.id === curSessions.find((x) => x.id === todo.activeSessionId)?.agentId)?.name ?? tr('common.you') }
      setData((d) => ({ ...d, settled: [receipt, ...d.settled] }))
    }
    if (to === 'review') toast(tr('todoLaunch.toast.review'))
  }, [liveIndex, docInfos, editDocs, todoEdit, liveAgents.data, liveSessions.data, data.agents, data.sessions, tr, toast])
  const markResult = useCallback((sessionId: string, msg: { id: string; text: string }, on = true) => {
    setData((d) => ({ ...d, chat: d.chat.map((m) => m.id === msg.id ? { ...m, result: on } : m) }))
    editDocs(liveIndex().todos.filter((x) => x.activeSessionId === sessionId || x.sessionIds?.includes(sessionId)).map((x) => todoEdit(x, { resultSummary: on ? msg.text : undefined })))
  }, [liveIndex, editDocs, todoEdit])

  const visibleDocs = useMemo(() => {
    const prune = (nodes: DocNode[], del: Set<string>): DocNode[] =>
      nodes.filter((n) => !del.has(n.path)).map((n) => (n.children ? { ...n, children: prune(n.children, del) } : n))
    if (live) {
      const withBodies = withBodyNodes([], Object.keys(documentBodies), (p) => documentBodies[p], lang)
      return withFolderNodes(withBodies, folders)
    }
    if (!demo) return []
    const del = new Set(deletedDemo)
    const base = del.size ? prune(data.docs, del) : data.docs
    const withBodies = withBodyNodes(base, Object.keys(documentBodies), (p) => documentBodies[p] ?? (del.has(p) ? undefined : BODIES[lang][p]), lang)
    return withFolderNodes(withBodies, folders)
  }, [live, demo, data.docs, documentBodies, folders, deletedDemo, lang])
  const mergedLiveTasks = useMemo(
    () => (live ? mergeLiveTasks(liveTasks.data, liveSessions.data, liveAgents.data) : []),
    [live, liveTasks.data, liveSessions.data, liveAgents.data],
  )
  const derivedLiveAgents = useMemo(
    () => (live ? deriveLiveAgents(liveAgents.data, liveSessions.data, mergedLiveTasks) : []),
    [live, liveAgents.data, liveSessions.data, mergedLiveTasks],
  )
  const mergedLiveInbox = useMemo(() => {
    if (!live) return []
    const base = mapLiveInbox(liveInbox.data, liveExtraction.data)
    const confs = (liveExtraction.data.confirmations ?? []).map((c): InboxItem => {
      const at = new Date(c.createdAt || 0).toISOString()
      const uiAgent = c.deviceId && c.agentId ? `${c.deviceId}:${c.agentId}` : c.agentId
      const safeTitle = c.privacy === 'normal'
        ? (c.sessionTitle.trim() || tr('inbox.live.untitled'))
        : tr('inbox.extract.confirm.privateTitle')
      const actionLabel = tr(c.action === 'agent_stop' ? 'inbox.extract.confirm.agentStop' : 'inbox.extract.confirm.sessionArchive')
      return {
        id: `conf:${c.id}`,
        kind: 'confirm',
        urgency: 'blocking',
        title: `${actionLabel} · ${safeTitle}`,
        why: c.reason || actionLabel,
        impact: [],
        external: false,
        reversible: false,
        confidence: 'sure',
        source: { source: c.deviceName ?? c.agentId ?? 'chief', at, quote: c.reason || '' },
        createdAt: at,
        agentId: uiAgent,
      }
    })
    return [...confs, ...base]
  }, [live, liveInbox.data, liveExtraction.data, tr])
  const value: Store = useMemo(() => ({
    ...data, docs: visibleDocs, ...(live ? {devices:liveDevices.data,agents:derivedLiveAgents,sessions:liveSessions.data,tasks:mergedLiveTasks,inbox:mergedLiveInbox,chat:[],sources:liveSources.data} : {}), todos, events, lang, setLang, theme, setTheme, accent, setAccent, inboxTotal, approve, reject, batchDecideDemo, snooze, answer, handledIds,
    toggleTodo, addTodo, launchTodo, launchTodoLive, updateTodo, deleteTodo, setTodoState, batchUpdateTodos, batchDeleteTodos, updateDemoAgent, ensureTodoDetailDoc, bindSession, unbindSession, syncTodoFromSession, markTodo, markResult, undoSettled, stopAgent, stopSession, stopAll,
    stoppingAgentIds: stopFlight.stoppingAgentIds, stoppingSessionIds: stopFlight.stoppingSessionIds, stoppingAll: stopFlight.stoppingAll,
    addCapture, ensureJournalDoc, quietHours, setQuietHours,
    putEvent, putTask, removeTask, documentBodies, folders, redirects, putDocumentBody, createFolder, deleteFolder, moveDoc, hydrateDocumentBody: putLocal, syncExternalFiles,
    autoApprove, setAutoApprove: (k, v) => setAuto((a) => ({ ...a, [k]: v })),
    commandOpen, setCommandOpen, captureOpen, setCaptureOpen, toasts, toast, dismissToast, online,
  }), [live, online, visibleDocs, liveDevices.data,derivedLiveAgents,liveSessions.data,mergedLiveTasks,mergedLiveInbox,liveSources.data,data, todos, events, lang, setLang, theme, setTheme, accent, setAccent, inboxTotal, approve, reject, batchDecideDemo, snooze, answer, handledIds, toggleTodo, addTodo, undoSettled, stopAgent, stopSession, stopAll, stopFlight, addCapture, ensureJournalDoc, launchTodo, launchTodoLive, updateTodo, deleteTodo, setTodoState, batchUpdateTodos, batchDeleteTodos, updateDemoAgent, ensureTodoDetailDoc, bindSession, unbindSession, syncTodoFromSession, markTodo, markResult, quietHours, autoApprove, commandOpen, captureOpen, toasts, toast, dismissToast, putEvent, putTask, removeTask, documentBodies, folders, redirects, putDocumentBody, createFolder, deleteFolder, moveDoc, putLocal, syncExternalFiles])

  const boxRef = useRef<StoreBox<Store> | null>(null)
  if (boxRef.current === null) boxRef.current = createStoreBox(value)
  else boxRef.current.set(value)
  const box = boxRef.current
  useLayoutEffect(() => { box.set(value); box.notify() }, [box, value])
  const sessionRefScope = hub ? hubKey(hub) : DEMO_SESSION_REF_SCOPE
  const sessionRefList = live ? liveSessions.data : data.sessions
  useEffect(() => {
    syncSessionRefCatalog(sessionRefScope, sessionRefList, live ? liveProjects.data : undefined)
  }, [sessionRefScope, sessionRefList, live, liveProjects.data])
  return <Ctx.Provider value={box}><I18nProvider lang={lang}>{children}<UnsyncedBanner /><LiveDocDialogs /></I18nProvider></Ctx.Provider>
}
