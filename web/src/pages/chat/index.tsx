/**
 * 对话 (Chat) — the single question this screen answers:
 * 「我想让总管 / 某个 Agent（的某个会话）做点什么，或者问它点什么」
 *
 * Model: Agent → Sessions. Device CLIs (Claude Code, Codex, dsh) are natively multi-session (session id + working dir);
 * Chief keeps one permanent conversation. A session can be started by you, by Chief, or on the device itself (discovered).
 * Chief can message any session; those messages are labelled "Chief →" so you always know who said what.
 *
 * Visual rules (DESIGN.md §5.1 de-noise): no bubbles for agent text, no icon plates, no boxes for informational
 * attachments (steps / writes / receipts are single grey lines). The only card on this screen is an actionable proposal.
 */
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { copyText } from '../../lib/clipboard'
import { ArrowLeft, Circle, CornerDownRight, Cpu, Download, FolderGit2, FolderPlus, Layers, List, ListFilter, Loader2, Menu, PanelRight, PinOff, RefreshCw, Send, Settings2, Square, Trash2, Undo2, X } from 'lucide-react'
import { AlertCircle, Archive, Bot, Check, ChevronDown, ChevronRight, Copy, FileText, Folder, FolderOpen, GitFork, Inbox, Laptop, Lock, MessageCircle, MoreHorizontal, Pin, Plus, Server, Terminal } from '../../ui/icons'
import './chat.css'
import type { PageProps } from '../../App'
import type { Agent, ChatMsg, Device, DeviceState, ProjectView, Session } from '../../data/types'
import type { WorkingMode } from '../../lib/api/protocol'
import { NOW, localIso } from '../../data/mock'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { relTime, fullDate } from '../../lib/format'
import { previousRoute, useBreakpoint } from '../../lib/router'
import { registerBackHandler } from '../../lib/native'
import { useActivePage } from '../../lib/active'
import { WindowBarContent } from '../../shell/WindowBar'
import { BotAvatar, BrandIcon, Button, ConfirmDialog, Dot, EmptyState, IconButton, Overlay, Skeleton, brandOfAgent, cx, isQuietCatAgent, platformIcon } from '../../ui'
import { PaneErrorBoundary } from '../../ui/PaneErrorBoundary'
import { useTodoLaunch } from '../../lib/todoSessions'
import { ENGINES, PLATFORM_ENGINE } from '../../lib/agentAdapter'
import { chatToEvents, estimateTokens, foldEvents, markChiefKickoff, type UserAttachment } from '../../lib/agentEvents'
import { CHIEF_SESSION, onPrefill, takePrefills } from '../../features/chat/prefill'
import { useChatRuns, defaultPrefs } from '../../features/chat/useChatRuns'
import { Transcript } from '../../features/chat/Transcript'
import { OrcaBackgroundTasksStrip, OrcaDockedTaskList } from '../../features/orca-chat'
import { Composer } from '../../features/chat/Composer'
import { DraftSession, type DraftStart } from '../../features/chat/DraftSession'
import type { PendingSend } from '../../features/chat/OptimisticSend'
import { WorkspaceControl } from '../../features/chat/WorkspaceControl'
import { deepLinkProjectIdOf, draftAgentOf, draftParamOf, draftProjectOf, projectIdOfParam, projectParamOf, resolveImplicitDraftAgent } from '../../features/chat/workspaces'
import { isUntitled, sessionTitle } from '../../features/chat/sessionTitle'
import { resolveSessionAgent } from '../../features/chat/sessionAgent'
import { computeLivePreviews, isNonNormalPrivacy, stripPreviewText } from '../../features/chat/sessionPreview'
import { computeLiveUnreadMap, pendingServerReadWatermark } from '../../features/chat/sessionUnread'
import { permissionEngineOf, permissionLabel, permissionView } from '../../features/chat/permissionLabel'
import { BotCreate } from '../../features/chat/BotCreate'
import { ImportSessionModal, type ImportSessionLaunchOpts } from '../../features/chat/ImportSession'
import { ProjectModal } from '../../features/chat/ProjectModal'
import { ProjectContextBar } from '../../features/chat/ProjectContextBar'
import { collectProjectKeepers, computeFloatingMenuPosition, computeProjectSidebarModel, DESKTOP_KEEPER_PREVIEW_LIMIT, DESKTOP_PROJECT_VISIBLE_LIMIT, findProjectBotAgent, parseSidebarViewPref, resolveBotDisplayState, resolveDeviceAgentRowIssue, resolveDeviceGroupPresence, sliceProjectKeepers, sliceProjectSessions, type ProjectKeeperEntry, type SidebarFilterMode, type SidebarGroupMode } from '../../features/chat/projectSidebar'
import { usePrefs, type SidebarStyle } from '../settings/prefs'
import { chatListSessions, collectProjectBotIds, findLatestAgentSession, isBot, isBuiltinWorkerBot, isDeviceExecutionAgent, isProjectBotAgent, selectWarmSessionIds } from '../../features/chat/botUi'
import { modelOf, useAgentCatalog } from '../../lib/api/catalog'
import { findMatchingSlashCommand, isCompactSlashCommand, pickNonEmptyList } from '../../features/chat/slashCommands'
import { executeSessionCommand, useAgentCommands, useSessionCommands } from '../../lib/api/commands'
import { projectsApi } from '../../lib/api/projects'
import { mcpWireAgentId, uiAgentId } from '../../lib/api/mappers'
import { isMcpEligibleBot } from '../../lib/api/mcp'
import { ChatMcpAppsTrigger } from '../../components/mcp/ChatMcpAppsTrigger'
import { isQueuedItemCancellable, QueueDock, ReadOnlyDock, TodoStrip } from '../../features/chat/docks'
import { PendingDecisions, type DecisionHandlers, type DecisionItem } from '../../features/chat/decisionCards'
import { orderPending } from '../../features/chat/decisionRules'
import { dockUi } from '../../features/chat/answerUi'
import { pendingCards } from '../../lib/api/answers'
import { extraChat, reply } from './data'
// live mode (opt-in, Settings > Server): real hub data through a thin adapter; every branch below is inert while no hub is configured
import { useDemoMode, useLiveMode, hubClient, useHub, hubKey } from '../../lib/api'
import { ServerRequiredState } from '../../features/live/ServerRequiredState'
import { toWireAttachments } from '../../lib/api/attachments'
import { isApiError } from '../../lib/api/client'
import { clientStream } from '../../lib/api/clientStream'
import { useLiveAgents, useLiveDevices, useLiveProjects, useLiveSessions, useLiveSession, openLiveSession, useSessionPatch, patchAgentPreferences, markLiveSessionRead, type LiveSendOptions } from '../../features/live/useLive'
import { useMonitor } from '../../lib/api/monitor'
import { ConnBadge } from '../../features/live/ConnBadge'
import { installLiveIngest } from '../../features/live/liveIngest'
import { prefetchSession, prefetchSessions, prehydrateCachedSessions, ensureSnapshot, resolveEffectiveModeId, storeGet, storePatchMeta } from '../../features/live/sessionStore'
import { errText } from '../../features/live/errors'
import { Inspector } from '../../features/inspector/Inspector'
import { OrcaFilePreviewPane } from '../../features/inspector/FilesTab'
import { patchSessionInspectorUi, readSessionInspectorUi } from '../../features/inspector/fileSessionStore'
import { baseName, type FileOpenRequest } from '../../features/inspector/model'
import { browserAvailable } from '../../lib/browserNative'
import { PhoneConvBar, PhoneProjectDetail, PhonePush } from './PhoneChat'
import { PhoneDirectHeader, PhoneKeeperProfileSheet, PhoneKeeperRoster, PhoneWorkerPeekSheet } from './PhoneKeepers'
import { buildPhoneKeepersModel, findActivePhoneKeeper, type PhoneKeeperItem } from '../../features/chat/phoneKeepers'
import { setPhoneDirectPushed } from '../../shell/phone'
import { openFileKey, useInspector } from '../../features/inspector/useInspector'
import { useDocActiveViewing, useReportViewedTarget } from '../../features/notifications/reminderReadStore'

type SavedChatState = { created: Session[]; archived: string[]; activity: Record<string, string> }
const CHAT_STATE_KEY = 'anywhereai.chat.sessions.v1'
function readSavedChatState(): Partial<SavedChatState> {
  try {
    const value = JSON.parse(localStorage.getItem(CHAT_STATE_KEY) || '{}') as Partial<SavedChatState>
    return value && typeof value === 'object' ? value : {}
  } catch { return {} }
}

const NO_CHAT: ChatMsg[] = []

export default function Page(props: PageProps) {
  const live = useLiveMode()
  const demo = useDemoMode()
  if (!live && !demo) {
    return <ServerRequiredState icon={MessageCircle} titleKey="offline.chat.title" bodyKey="offline.chat.body" go={props.go} />
  }
  return <ChatPageInner {...props} />
}

function ChatPageInner({ param, go }: PageProps) {
  const { agents: demoAgents, sessions: demoSessions, chat: demoChat, devices, lang, online, stopSession, toast, markResult: storeMarkResult } = useStore()
  const t = useT()
  const activePage = useActivePage()
  const liveOn = useLiveMode()
  const hub = useHub()
  const liveDevices = useLiveDevices(), liveAgents = useLiveAgents(), liveSessions = useLiveSessions(), liveProjects = useLiveProjects({ status: 'active', includeStats: true })
  const projects = liveOn ? liveProjects.data : []
  const projectBotIds = useMemo(() => collectProjectBotIds(projects), [projects])
  // Built-in background worker bots (`监控员` / `报告员`) never appear in the main chat sidebar.
  const monitorAgentId = useMonitor().data?.agentId ?? null
  const hiddenWorkerIds = useMemo(
    () => new Set(liveAgents.data.filter((a) => isBuiltinWorkerBot(a, monitorAgentId)).map((a) => a.id)),
    [liveAgents.data, monitorAgentId],
  )
  // A server Bot only exists once its single conversation exists (or an active project declares it as its Keeper);
  // a runtime Bot without either is a half-created artifact and must not clutter the agent list.
  const agents = liveOn
    ? liveAgents.data.filter(
        (a) =>
          !hiddenWorkerIds.has(a.id)
          && (a.kind !== 'server-bot'
            || projectBotIds.has(a.id)
            || projectBotIds.has(mcpWireAgentId(a))
            || liveSessions.data.some((s) => s.agentId === a.id)),
      )
    : demoAgents
  const baseSessions = useMemo(
    () => (liveOn ? liveSessions.data.filter((s) => !hiddenWorkerIds.has(s.agentId) && s.agentId !== monitorAgentId && s.agentId !== 'ag_reporter') : demoSessions),
    [liveOn, liveSessions.data, hiddenWorkerIds, monitorAgentId, demoSessions],
  )
  const chat = liveOn ? NO_CHAT : demoChat
  const tl = useTodoLaunch()
  const patchSession = useSessionPatch()
  // One mux per tab keeps every cached session current; switching sessions never reconnects.
  useEffect(() => { if (liveOn) installLiveIngest() }, [liveOn])
  // Startup presence: the desktop node may finish its hello a moment after the page paints. Poll the shell's
  // device health and refresh agents as soon as it is online, so the local computer never looks "offline" for
  // a whole 12 s poll interval.
  useEffect(() => {
    if (!liveOn) return
    const bridge = (window as unknown as { aaDevice?: { health?: () => Promise<{ ok: boolean; value?: { node?: string } }> } }).aaDevice
    if (bridge?.health === undefined) return
    let stopped = false
    let tries = 0
    const tick = async () => {
      if (stopped) return
      const r = await bridge.health?.().catch(() => null)
      if (r?.ok && r.value?.node === 'online') { await Promise.all([liveAgents.refresh(), liveDevices.refresh()]).catch(() => undefined); return }
      if (++tries < 16) window.setTimeout(() => { void tick() }, 1500)
    }
    void tick()
    return () => { stopped = true }
  }, [liveOn]) // eslint-disable-line react-hooks/exhaustive-deps

  const bp = useBreakpoint()
  const phone = bp === 'phone'
  const { mobileLayoutStyle } = usePrefs()
  const phoneDirect = phone && mobileLayoutStyle === 'direct'
  // Only the list waits for its first fetch; an open session paints from the local cache (never a timer-based skeleton).
  const loading = liveOn && liveSessions.loading
  const [saved] = useState(readSavedChatState)
  const [created, setCreated] = useState<Session[]>(() => saved.created ?? [])
  /** A session the draft page just created but the list has not refreshed yet (prevents a blank/no-selection flash). */
  const [createdPending, setCreatedPending] = useState<Session | null>(null)
  /** Draft hand-over: the first message was painted optimistically before the real session existed. */
  const [draftPendingSend, setDraftPendingSend] = useState<{ sid: string; text: string; attachments?: UserAttachment[]; at: number; inputId?: string } | null>(null)
  /** The first message of a draft whose session could not be opened: restored into the draft composer. */
  const [draftRetry, setDraftRetry] = useState<{
    agentId: string
    projectId?: string
    text: string
    attachments?: UserAttachment[]
    sessionId: string
    cwd?: string
    permissionMode?: 'read' | 'write' | 'full'
    model?: string
    effort?: string
    planMode?: boolean
    modeId?: string
  } | null>(null)
  /** A first message whose session opened but whose delivery failed: clear the optimistic send before returning it to the composer. */
  const [draftAbort, setDraftAbort] = useState<{ sid: string; at: number } | null>(null)
  /** Demo mode: send the first message from a draft once the newly created local session is in `allSessions`. */
  const [demoPendingSend, setDemoPendingSend] = useState<{ sid: string; text: string; attachments?: UserAttachment[] } | null>(null)
  const [archived, setArchived] = useState<string[]>(() => saved.archived ?? [])
  // Pinned conversations: a UI preference (no hub field); DSH-style, pinned rows sort first.
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => { try { const v = JSON.parse(localStorage.getItem('aa.pinned.v1') || '[]'); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [] } catch { return [] } })
  const pinned = useMemo(() => new Set(pinnedIds), [pinnedIds])
  // Live unread: a session finished since we last looked at it (synced via hub `lastReadAt`, with localStorage fallback).
  const [seenAt, setSeenAt] = useState<Record<string, number>>(() => { try { const v = JSON.parse(localStorage.getItem('aa.session-seen.v1') || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} } })
  const syncedReadRef = useRef<Record<string, number>>({})
  const activelyViewing = useDocActiveViewing(activePage, phone)
  const markSeen = useCallback((id: string, atMs?: number) => {
    const stamp = Math.max(Date.now(), typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : 0)
    setSeenAt((current) => {
      if ((current[id] ?? 0) >= stamp) return current
      const next = { ...current, [id]: stamp }
      try { localStorage.setItem('aa.session-seen.v1', JSON.stringify(next)) } catch { /* storage blocked: the dot reappears next launch */ }
      return next
    })
  }, [])
  const [activity, setActivity] = useState<Record<string, string>>(() => saved.activity ?? {})
  const [showNavigation, setShowNavigation] = useState(false)
  const panes = usePaneWidths()
  const [creating, setCreating] = useState(false)
  const [openError, setOpenError] = useState<string | null>(null)
  const [unattachedAgent, setUnattachedAgent] = useState<Agent | null>(null)
  useEffect(() => { setOpenError(null) }, [param])
  const [botOpen, setBotOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importLaunch, setImportLaunch] = useState<ImportSessionLaunchOpts>({})
  const openImportModal = (opts: ImportSessionLaunchOpts = {}) => {
    setImportLaunch(opts)
    setImportOpen(true)
  }
  const [projectModal, setProjectModal] = useState<{ open: boolean; mode: 'create' | 'edit'; project?: ProjectView }>({ open: false, mode: 'create' })
  const [archiveProjTarget, setArchiveProjTarget] = useState<ProjectView | null>(null)
  const [convStatus, setConvStatus] = useState<{ sid: string; state: 'running' | 'waiting_user' | 'idle'; workingMode?: WorkingMode } | null>(null)
  const [phoneFiles, setPhoneFiles] = useState<{ sid: string; count: number } | null>(null)
  const [phoneFilesOpenReq, setPhoneFilesOpenReq] = useState<{ sid: string; seq: number }>({ sid: '', seq: 0 })
  const [phoneOptsOpenReq, setPhoneOptsOpenReq] = useState<{ sid: string; seq: number }>({ sid: '', seq: 0 })
  const [phoneRosterQuery, setPhoneRosterQuery] = useState('')
  const [phoneProfileOpen, setPhoneProfileOpen] = useState(false)
  const [phoneWorkersOpen, setPhoneWorkersOpen] = useState(false)
  const handlePhoneFilesChange = useCallback((sid: string, count: number) => {
    setPhoneFiles((cur) => (cur?.sid === sid && cur.count === count ? cur : { sid, count }))
  }, [])
  const archiving = useRef(false)
  const forkingRef = useRef(false)
  const paramRef = useRef(param)
  paramRef.current = param
  useEffect(() => {
    if (!draftRetry) return
    const retryDraftParam = draftParamOf(draftRetry.agentId, draftRetry.projectId)
    if (param !== retryDraftParam && param !== draftRetry.sessionId) {
      setDraftRetry(null)
    }
  }, [param, draftRetry])

  const syncExternalSession = useCallback(async (sid: string) => {
    if (!liveOn) return
    try {
      const res = await hubClient.post<{ importedEvents: number }>(`/api/v1/sessions/${encodeURIComponent(sid)}/sync-external`, {})
      await Promise.all([liveSessions.refresh(), liveProjects.refresh()])
      if (hub) await ensureSnapshot(hubKey(hub), sid).catch(() => undefined)
      toast(
        res.importedEvents > 0
          ? t('chat.syncExternal.done', { n: res.importedEvents })
          : t('chat.syncExternal.upToDate'),
        { tone: 'ok' },
      )
    } catch (e) {
      toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })
    }
  }, [liveOn, liveSessions, liveProjects, hub, toast, t])

  useEffect(() => {
    try { localStorage.setItem(CHAT_STATE_KEY, JSON.stringify({ created, archived, activity })) } catch { /* Keep the current tab usable when storage is unavailable. */ }
  }, [created, archived, activity])

  const allSessions = useMemo(() => {
    if (!liveOn) return [...baseSessions, ...created]
    return createdPending && !baseSessions.some((s) => s.id === createdPending.id) ? [...baseSessions, createdPending] : baseSessions
  }, [baseSessions, created, createdPending, liveOn])
  // The hub list has caught up: drop the optimistic copy so the row is not duplicated.
  useEffect(() => {
    if (createdPending && baseSessions.some((s) => s.id === createdPending.id)) setCreatedPending(null)
  }, [baseSessions, createdPending])
  useEffect(() => {
    if (!draftPendingSend) return
    const id = window.setTimeout(() => setDraftPendingSend((cur) => (cur === draftPendingSend ? null : cur)), 5_000)
    return () => window.clearTimeout(id)
  }, [draftPendingSend])
  const ordered = useMemo(() => [...agents].sort((a, b) => (a.kind === 'super' ? -1 : b.kind === 'super' ? 1 : 0)), [agents])
  const sidebarAgents = useMemo(() => ordered.filter((a) => !isProjectBotAgent(a, projectBotIds)), [ordered, projectBotIds])

  const base = useCallback((s: Session): ChatMsg[] => {
    const all = [...chat, ...(!liveOn && s.id === 'se_chief' ? extraChat(lang) : [])].filter((m) => (m.sessionId ?? 'se_chief') === s.id)
    return all.sort((x, y) => (x.at < y.at ? -1 : 1))
  }, [chat, lang, liveOn])

  const touch = useCallback((sid: string) => setActivity((cur) => {
    const prev = Math.max(NOW.getTime(), ...Object.values(cur).map((v) => new Date(v).getTime()).filter(Number.isFinite))
    return { ...cur, [sid]: localIso(new Date(prev + 1000)) }
  }), [])
  const hasRunRef = useRef<(sid: string) => boolean>(() => false)
  const runs = useChatRuns({
    lang, activeId: param,
    target: (sid) => { const s = allSessions.find((x) => x.id === sid); const a = agents.find((x) => x.id === s?.agentId); if (!s || !a) return undefined
      return { kind: a.kind === 'cli' || a.kind === 'device-bot' ? 'cli' : 'plain', name: a.name, plainReply: () => reply(lang, a.kind, a.name), writes: !!s.writes, agentId: a.id } },
    busyElsewhere: (sid) => { const s = allSessions.find((x) => x.id === sid); return !!s && s.state === 'running' && s.agentId !== 'ag_chief' && !hasRunRef.current(sid) },
    onTouch: touch,
    baseEvents: (sid) => { const s = allSessions.find((x) => x.id === sid); return s ? chatToEvents(base(s)) : [] },
  })
  hasRunRef.current = runs.hasRun

  // Effective session state: a live local run overrides the seeded demo state.
  const runState = useMemo(() => {
    const m: Record<string, 'running' | 'waiting_user'> = {}
    for (const [sid, evs] of Object.entries(runs.data.events)) { const st = foldEvents(evs).state; if (st !== 'idle') m[sid] = st }
    return m
  }, [runs.data.events])
  const sessions = useMemo(() => liveOn ? allSessions : allSessions.map((s) => ({ ...s, lastAt: activity[s.id] ?? s.lastAt, ...(runState[s.id] ? { state: runState[s.id] } : runs.data.events[s.id] && s.state === 'running' ? { state: 'idle' as const } : {}), ...(archived.includes(s.id) ? { state: 'archived' as const } : {}) })), [allSessions, archived, activity, runState, runs.data.events, liveOn])
  const superAgent = useMemo(() => ordered.find((a) => a.kind === 'super'), [ordered])
  const chiefSession = useMemo(
    () => (superAgent ? findLatestAgentSession(superAgent, sessions) : undefined),
    [superAgent, sessions],
  )
  // text queued by other pages (Home → Ask Chief, Settings → Home → Ask the agent): becomes the composer draft of that session
  const pendingChiefPrefillRef = useRef<string | null>(null)
  const { setDraft } = runs
  useEffect(() => {
    const apply = () => {
      for (const [sid, text] of takePrefills()) {
        if (liveOn && (sid === CHIEF_SESSION || (superAgent && sid === superAgent.id))) {
          if (chiefSession) {
            pendingChiefPrefillRef.current = null
            setDraft(chiefSession.id, { text, attachments: [] })
          } else {
            pendingChiefPrefillRef.current = text
          }
        } else {
          setDraft(sid, { text, attachments: [] })
        }
      }
    }
    apply(); return onPrefill(apply)
  }, [liveOn, setDraft, superAgent, chiefSession])
  useEffect(() => {
    if (liveOn && chiefSession && pendingChiefPrefillRef.current !== null) {
      const text = pendingChiefPrefillRef.current
      pendingChiefPrefillRef.current = null
      setDraft(chiefSession.id, { text, attachments: [] })
    }
  }, [liveOn, chiefSession, setDraft])
  /** First visit after this feature shipped: everything older counts as read; only completions from now on get a dot. */
  const seenInitialized = useRef(false)
  useEffect(() => {
    if (seenInitialized.current || liveOn === false || sessions.length === 0) return
    seenInitialized.current = true
    try {
      const initialized = localStorage.getItem('aa.session-seen.init.v1') === '1'
      if (!initialized) {
        const now = Date.now()
        const seeded: Record<string, number> = {}
        for (const s of sessions) seeded[s.id] = now
        setSeenAt(seeded)
        localStorage.setItem('aa.session-seen.v1', JSON.stringify(seeded))
        localStorage.setItem('aa.session-seen.init.v1', '1')
      }
    } catch { /* storage blocked: the feature still works for this session, the dots may start noisy next launch */ }
  }, [liveOn, sessions])
  // Warm the sessions the user is most likely to open next:
  //  1. Pre-hydrate local IndexedDB cache for the top 15 recent sessions (0 bytes network -> instant 0ms paint on tap).
  //  2. Bounded-concurrency (`concurrency: 2`), TTL/in-flight deduplicated snapshot prefetch for Anywhere + top recent sessions.
  const hydrateIds = useMemo(
    () => selectWarmSessionIds({ sessions, chiefSessionId: chiefSession?.id, excludeId: createdPending?.id, limit: 15 }).join(','),
    [sessions, chiefSession?.id, createdPending?.id],
  )
  const warmIds = useMemo(
    () => selectWarmSessionIds({ sessions, chiefSessionId: chiefSession?.id, excludeId: createdPending?.id, limit: 6 }).join(','),
    [sessions, chiefSession?.id, createdPending?.id],
  )
  useEffect(() => {
    if (!liveOn || !hub) return
    const hk = hubKey(hub)
    if (hydrateIds) prehydrateCachedSessions(hk, hydrateIds.split(','))
    if (warmIds) prefetchSessions(hk, warmIds.split(','), { concurrency: 2 })
  }, [liveOn, hub, hydrateIds, warmIds])

  // Keep bound todos in step with what the session does (only for sessions this page drives).
  const lastState = useRef<Record<string, string>>({})
  const { syncSession } = tl
  useEffect(() => {
    for (const s of sessions) {
      if (!runs.data.events[s.id]) continue
      if (lastState.current[s.id] !== undefined && lastState.current[s.id] !== s.state) syncSession(s.id, s.state)
      lastState.current[s.id] = s.state
    }
  }, [sessions, runs.data.events, syncSession])

  // route param: a session id, a project deep-link (`project:<id>` / `prj~<id>`), or an agent id (→ its most recent session)
  const deepLinkProjId = deepLinkProjectIdOf(param)
  const deepLinkProject = useMemo(
    () => (deepLinkProjId ? projects.find((p) => p.id === deepLinkProjId && p.status !== 'archived') : undefined),
    [deepLinkProjId, projects],
  )
  // On mobile, opening a Level-2 Project Detail pre-hydrates all child sessions from IndexedDB (0 network)
  // and bounded-prefetches the project keeper + top 2 recent child sessions before the user taps into one.
  const projectWarmIds = useMemo(() => {
    if (!phone || !deepLinkProject) return ''
    const ids: string[] = []
    if (deepLinkProject.botSessionId) ids.push(deepLinkProject.botSessionId)
    const children = sessions
      .filter((s) => s.projectId === deepLinkProject.id && s.state !== 'archived' && s.id !== deepLinkProject.botSessionId)
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
    for (const c of children.slice(0, 8)) ids.push(c.id)
    return ids.join(',')
  }, [phone, deepLinkProject, sessions])
  useEffect(() => {
    if (!liveOn || !hub || !projectWarmIds) return
    const hk = hubKey(hub)
    const list = projectWarmIds.split(',')
    prehydrateCachedSessions(hk, list)
    prefetchSessions(hk, list.slice(0, 3), { concurrency: 2 })
  }, [liveOn, hub, projectWarmIds])
  const byProjectLink = useMemo(() => {
    if (phone || !deepLinkProject) return undefined
    if (deepLinkProject.hasBot && deepLinkProject.botSessionId) {
      const bs = sessions.find((s) => s.id === deepLinkProject.botSessionId && s.state !== 'archived')
      if (bs) return bs
    }
    return sessions
      .filter((s) => s.projectId === deepLinkProject.id && s.state !== 'archived' && !projectBotIds.has(s.agentId))
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
  }, [phone, deepLinkProject, sessions, projectBotIds])
  const bySession = sessions.find((s) => s.id === param)
  const byAgent = !bySession && !byProjectLink && param ? sessions.filter((s) => s.agentId === param && s.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0] : undefined
  const byChiefAlias = liveOn && param === CHIEF_SESSION ? chiefSession : undefined
  // Remember the last active desktop session (and phone direct keeper session) so returning to `#/chat` restores it seamlessly.
  const lastDesktopSessionRef = useRef<{ scope: string; id: string } | null>(null)
  const lastPhoneKeeperSessionRef = useRef<{ scope: string; id: string } | null>(null)
  const chatScope = liveOn && hub ? hubKey(hub) : 'demo'
  const rememberedDesktop = !param && !phone && lastDesktopSessionRef.current?.scope === chatScope
    ? sessions.find((s) => s.id === lastDesktopSessionRef.current!.id && s.state !== 'archived')
    : undefined
  const rememberedPhoneKeeper = !param && phoneDirect && lastPhoneKeeperSessionRef.current?.scope === chatScope
    ? sessions.find((s) => s.id === lastPhoneKeeperSessionRef.current!.id && s.state !== 'archived')
    : undefined
  const firstPhoneKeeperSession = !param && phoneDirect
    ? (chiefSession
        ?? sessions
            .filter((s) => {
              if (s.state === 'archived') return false
              const a = agents.find((x) => x.id === s.agentId)
              return Boolean(a && (isBot(a) || isProjectBotAgent(a, projectBotIds)))
            })
            .sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0])
    : undefined
  const selected = (bySession && bySession.state !== 'archived' ? bySession : undefined)
    ?? byProjectLink
    ?? byAgent
    ?? byChiefAlias
    ?? rememberedDesktop
    ?? rememberedPhoneKeeper
    ?? firstPhoneKeeperSession
    ?? (!param && !phone ? sessions.filter((s) => s.state !== 'archived').sort((a, b) => Number(agents.find(x => x.id === b.agentId)?.kind === 'super') - Number(agents.find(x => x.id === a.agentId)?.kind === 'super') || b.lastAt.localeCompare(a.lastAt))[0] : undefined)
  if (!phone && selected) lastDesktopSessionRef.current = { scope: chatScope, id: selected.id }
  const resolvedSelAgent = useMemo(
    () => resolveSessionAgent(selected, agents, liveOn && liveDevices.data.length > 0 ? liveDevices.data : devices),
    [selected, agents, liveOn, liveDevices.data, devices],
  )
  const selAgent = resolvedSelAgent.agent
  const selAgentRegistered = resolvedSelAgent.registered
  /** Seed messages of the selected session, cached by id: `base(selected)` returns a fresh array on every call, which made
   *  `foldEvents([...chatToEvents(base), ...events])` re-fold the whole transcript on every render. */
  const baseMsgs = useMemo(() => (selected ? base(selected) : []), [base, selected?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  /** `#/chat/new~<agent>`: an unsaved composer page; the session exists only after its first message. */
  const explicitDraftAgent = useMemo(() => {
    const id = draftAgentOf(param)
    return id ? agents.find((a) => a.id === id) ?? ordered.find((a) => a.id === id) : undefined
  }, [param, agents, ordered])
  const implicitDraftAgent = useMemo(
    () =>
      resolveImplicitDraftAgent({
        param,
        hasSelected: Boolean(selected),
        hasExplicitDraft: Boolean(explicitDraftAgent),
        loading: loading || (liveOn && liveAgents.loading),
        phone,
        liveOn,
        agents: ordered,
        sidebarAgents,
      }),
    [param, selected, explicitDraftAgent, loading, liveOn, liveAgents.loading, phone, ordered, sidebarAgents],
  )
  const draftAgent = explicitDraftAgent ?? implicitDraftAgent
  const draftLockedProject = useMemo(() => {
    const pid = draftProjectOf(param)
    return pid ? projects.find((p) => p.id === pid && p.status !== 'archived') : undefined
  }, [param, projects])
  const isDraft = draftAgent !== undefined
  const selectedAgentId = selected?.agentId ?? draftAgent?.id ?? (agents.some((a) => a.id === param) ? param : undefined)
  useEffect(() => {
    if (!selected || !activelyViewing) return
    const lastAtMs = new Date(selected.lastAt).getTime()
    markSeen(selected.id, Number.isFinite(lastAtMs) ? lastAtMs : undefined)
    if (!liveOn || selected.id === createdPending?.id) return
    const wm = pendingServerReadWatermark(selected, syncedReadRef.current)
    if (wm === null) return
    syncedReadRef.current[selected.id] = wm
    void markLiveSessionRead(selected.id, wm).then((meta) => {
      if (!meta && syncedReadRef.current[selected.id] === wm) delete syncedReadRef.current[selected.id]
    })
  }, [selected, activelyViewing, liveOn, createdPending?.id, markSeen])
  useReportViewedTarget(
    'chat',
    activelyViewing && selected && selected.id !== createdPending?.id
      ? {
          kind: 'session',
          sessionId: selected.id,
          isChief: selected.agentId === 'chief' || selAgent?.kind === 'super',
          isBotSession: (selAgent ? isBot(selAgent) : false) || selAgent?.kind === 'super',
        }
      : null,
  )
  // Canonicalize an implicit draft (e.g. `#/chat/<agentId>` with 0 sessions or bare `#/chat` with no sessions)
  // to `#/chat/new~<agentId>` via replace so an incoming session from another device never wipes out an in-progress draft.
  useEffect(() => {
    if (!activePage || !liveOn || !implicitDraftAgent) return
    go('chat', draftParamOf(implicitDraftAgent.id), { replace: true })
  }, [activePage, liveOn, implicitDraftAgent, go])
  const newSessionAgent = ordered.find((a) => a.id === selectedAgentId) ?? ordered[0]
  const { markRead } = runs
  const selId = selected?.id
  useEffect(() => { if (selId) markRead(selId) }, [selId, markRead, runs.data.events])

  const isDraftRef = useRef(isDraft)
  isDraftRef.current = isDraft
  const quickNewRef = useRef<(a?: Agent) => void>(() => {})
  useEffect(() => {
    if (!activePage) return
    const openNew = () => {
      if (isDraftRef.current) { document.querySelector<HTMLTextAreaElement>('.chat-draft textarea')?.focus(); return }
      quickNewRef.current(newSessionAgent)
    }
    window.addEventListener('anywhereai:new-chat', openNew)
    return () => window.removeEventListener('anywhereai:new-chat', openNew)
  }, [activePage, newSessionAgent])


  // One click = a new session in the agent's device default workspace. Live & Demo open the unsaved draft composer for
  // multi-session agents (nothing is created until the first message); Bots always enter or open their single thread.
  const inPhoneConv = phone && Boolean(param && !deepLinkProjId)
  const goChatSession = useCallback(
    (nextParam: string) => go('chat', nextParam, inPhoneConv ? { replace: true } : undefined),
    [go, inPhoneConv],
  )
  const quickNew = (a?: Agent) => {
    if (!a) return
    if (isBot(a)) {
      // A Bot has ONE permanent conversation: when it already exists locally, enter it in 0ms (same fast path as
      // Project Keepers) instead of blocking navigation on `POST /sessions` + device RPC round-trip. Only call
      // `createLiveSession` when the permanent session does not exist yet (e.g. fresh hub).
      const current = findLatestAgentSession(a, sessions)
      if (current) {
        setShowNavigation(false)
        setUnattachedAgent(null)
        goChatSession(current.id)
        return
      }
      if (creating) return
      if (liveOn) { createLiveSession({ deviceId: a.deviceId ?? undefined, agentId: a.id }, a); return }
      createSession(a)
      return
    }
    // Already showing the unsaved draft for this exact agent (not project-locked): keep it and focus the composer.
    if (isDraft && draftAgent?.id === a.id && !draftLockedProject) {
      document.querySelector<HTMLTextAreaElement>('.chat-draft textarea')?.focus()
      return
    }
    if (liveOn) {
      if (!a.deviceId) {
        setUnattachedAgent(a)
        if (!phone) go('chat', a.id)
        toast(t('live.chat.needDevice'))
        return
      }
      // Live: `+` or picking a session-less agent opens the unsaved composer page. Nothing is created until the first message.
      setUnattachedAgent(null)
      setShowNavigation(false)
      goChatSession(draftParamOf(a.id))
      return
    }
    // Demo: also open the unsaved draft composer so every session-less agent behaves consistently.
    setUnattachedAgent(null)
    setShowNavigation(false)
    goChatSession(draftParamOf(a.id))
  }
  quickNewRef.current = quickNew

  /** Live create — the single live path for `+` (chief and every other agent). Never carries a cwd: the device default applies. */
  const createLiveSession = (o: { deviceId?: string; agentId: string; cwd?: string; noProject?: boolean; permissionMode?: 'read' | 'write' | 'full'; title?: string }, preset?: Agent) => {
    if (!liveOn) { const a = preset ?? agents.find((x) => x.id === o.agentId); if (a) createSession(a, o.title ?? '', o.cwd, o.permissionMode ? o.permissionMode !== 'read' : true, o.permissionMode, o.noProject); return }
    const agent = preset ?? agents.find((a) => a.id === o.agentId)
    const deviceId = o.deviceId ?? agent?.deviceId
    if (!agent || !deviceId) {
      if (agent) {
        setUnattachedAgent(agent)
        if (!phone) go('chat', agent.id)
      }
      toast(t('live.chat.needDevice'))
      return
    }
    setUnattachedAgent(null)
    setOpenError(null)
    if (creating) return
    setCreating(true)
    const permissionMode = o.permissionMode
    openLiveSession({ deviceId, agentId: agent.id, ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.noProject ? { noProject: true } : {}), ...(permissionMode ? { permissionMode, writes: permissionMode !== 'read' } : {}), ...(o.title ? { title: o.title } : {}) })
      .then((s) => {
        void liveSessions.refresh(); setShowNavigation(false); goChatSession(s.id)
        if (!phone) window.setTimeout(() => document.querySelector<HTMLTextAreaElement>('.chat-conv textarea')?.focus(), 250)
      })
      .catch((e) => {
        const msg = isApiError(e) && e.code === 'E_WRITE_LEASE_TAKEN'
          ? t('chat.workspace.lease')
          : errText(t, isApiError(e) ? e.code : 'E_NETWORK')
        setOpenError(msg)
        toast(msg, { tone: 'danger' })
      })
      .finally(() => setCreating(false))
  }
  // If navigated directly to a freshly opened `ses_*` (e.g. from WidgetWeeklyDigest before list poll catches up), refresh sessions once.
  const refreshedParamRef = useRef<string | null>(null)
  useEffect(() => {
    if (!liveOn || !activePage || !param || !param.startsWith('ses_') || bySession || liveSessions.loading) {
      if (!param || bySession) refreshedParamRef.current = null
      return
    }
    if (refreshedParamRef.current === param) return
    refreshedParamRef.current = param
    void liveSessions.refresh()
  }, [liveOn, activePage, param, bySession, liveSessions])
  // If navigated to `se_chief`, Chief's agentId, or bare `#/chat` in phone Scheme A ("direct") before Chief has a session, ensure-open Chief's single thread once.
  const autoOpenedChiefRef = useRef<string | null>(null)
  useEffect(() => {
    if (!liveOn || !activePage || !superAgent?.deviceId || chiefSession || liveSessions.loading || liveAgents.loading || creating) {
      if (chiefSession) autoOpenedChiefRef.current = null
      return
    }
    const wantChief = param === CHIEF_SESSION || param === superAgent.id || (phoneDirect && !param)
    if (!wantChief) {
      autoOpenedChiefRef.current = null
      return
    }
    const openKey = param ?? '__direct_chief__'
    if (autoOpenedChiefRef.current === openKey) return
    autoOpenedChiefRef.current = openKey
    createLiveSession({ deviceId: superAgent.deviceId, agentId: superAgent.id }, superAgent)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveOn, activePage, phoneDirect, superAgent?.id, superAgent?.deviceId, chiefSession?.id, liveSessions.loading, liveAgents.loading, creating, param])
  useEffect(() => {
    if (liveOn || !demoPendingSend) return
    if (!allSessions.some((s) => s.id === demoPendingSend.sid)) return
    const pending = demoPendingSend
    setDemoPendingSend(null)
    runs.send(pending.sid, pending.text, pending.attachments?.length ? pending.attachments : undefined)
  }, [liveOn, demoPendingSend, allSessions, runs])
  /**
   * Draft → conversation without an intermediate "opening" screen: the session id is chosen here, the conversation (optimistic
   * row + the sent bubble with its working timer) is entered at once, and the hub/device round trips run behind it.
   */
  const startFromDraft = (a: Agent, start: DraftStart, firstMessage: string, attachments?: UserAttachment[]) => {
    if (!liveOn) {
      const previous = Math.max(NOW.getTime(), ...sessions.map((session) => new Date(session.lastAt).getTime()).filter(Number.isFinite))
      const prior = sessions.filter((s) => s.agentId === a.id).sort((x, y) => y.lastAt.localeCompare(x.lastAt))[0]
      const sessionId = `se_new_${Date.now()}`
      const title = firstMessage.trim().slice(0, 40) || t('chat.new.untitled')
      const s: Session = {
        id: sessionId,
        agentId: a.id,
        title,
        cwd: start.cwd ?? prior?.cwd,
        state: 'idle',
        startedBy: 'you',
        writes: start.permissionMode !== 'read',
        permissionMode: start.permissionMode,
        lastAt: localIso(new Date(previous + 1000)),
        ...(start.model ? { model: start.model } : {}),
        ...(start.effort ? { effort: start.effort } : {}),
        ...(start.planMode !== undefined ? { planMode: start.planMode } : {}),
        ...(start.modeId ? { modeId: start.modeId } : {}),
      }
      setCreated((c) => [...c, s])
      setDemoPendingSend({ sid: sessionId, text: firstMessage, ...(attachments?.length ? { attachments } : {}) })
      setShowNavigation(false)
      go('chat', sessionId, phone ? { replace: true } : undefined)
      return
    }
    if (!a.deviceId) {
      setUnattachedAgent(a)
      toast(t('live.chat.needDevice'), { tone: 'danger' })
      return
    }
    const sentAt = Date.now()
    const inputId = crypto.randomUUID()
    const wireAttachments = attachments?.length ? toWireAttachments(attachments) : []
    const draftRouteParam = draftParamOf(a.id, start.projectId)
    // A retry after an ambiguous open failure reuses the id: the server treats an existing same-owner id as an
    // idempotent open, so a session that was actually created is not duplicated behind the user's back.
    const reuseRetry = draftRetry?.agentId === a.id && (draftRetry.projectId ?? undefined) === (start.projectId ?? undefined)
    const sessionId = reuseRetry ? draftRetry.sessionId : `ses_${crypto.randomUUID().replace(/-/g, '')}`
    const optimistic: Session = {
      id: sessionId, agentId: a.id, title: '', ...(start.cwd ? { cwd: start.cwd } : {}), ...(start.projectId ? { projectId: start.projectId, projectPin: 'manual' } : {}), state: 'idle', startedBy: 'you',
      writes: start.permissionMode !== 'read', permissionMode: start.permissionMode, lastAt: localIso(new Date(sentAt)),
      ...(start.model ? { model: start.model } : {}), ...(start.effort ? { effort: start.effort } : {}),
      ...(start.planMode !== undefined ? { planMode: start.planMode } : {}), ...(start.modeId ? { modeId: start.modeId } : {}),
    }
    setDraftRetry(null)
    setDraftAbort(null)
    setCreatedPending(optimistic)
    setDraftPendingSend({ sid: sessionId, text: firstMessage, ...(attachments?.length ? { attachments } : {}), at: sentAt, inputId })
    setShowNavigation(false)
    go('chat', sessionId, phone ? { replace: true } : undefined)
    const fail = (e: unknown) => {
      setCreatedPending((cur) => (cur?.id === sessionId ? null : cur))
      setDraftPendingSend((cur) => (cur?.sid === sessionId ? null : cur))
      const stillOnPending = paramRef.current === sessionId || paramRef.current === draftRouteParam
      if (stillOnPending) {
        setDraftRetry({
          agentId: a.id,
          ...(start.projectId ? { projectId: start.projectId } : {}),
          text: firstMessage,
          ...(attachments?.length ? { attachments } : {}),
          sessionId,
          ...(start.cwd ? { cwd: start.cwd } : {}),
          permissionMode: start.permissionMode,
          ...(start.model ? { model: start.model } : {}),
          ...(start.effort ? { effort: start.effort } : {}),
          ...(start.planMode !== undefined ? { planMode: start.planMode } : {}),
          ...(start.modeId ? { modeId: start.modeId } : {}),
        }) // give the message back instead of losing it
        go('chat', draftRouteParam, phone ? { replace: true } : undefined)
      }
      toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })
    }
    void openLiveSession({
      deviceId: a.deviceId, agentId: a.id, sessionId,
      ...(start.cwd ? { cwd: start.cwd } : {}),
      ...(start.projectId ? { projectId: start.projectId } : {}),
      permissionMode: start.permissionMode,
      ...(start.model ? { model: start.model } : {}), ...(start.effort ? { effort: start.effort } : {}),
      ...(start.planMode !== undefined ? { planMode: start.planMode } : {}), ...(start.modeId ? { modeId: start.modeId } : {}),
    }).then(() => {
      void liveSessions.refresh()
      if (hub) void ensureSnapshot(hubKey(hub), sessionId, { history: false }).catch(() => { /* the live stream fills it in */ })
      const restoreFirstMessage = (reasonText: string) => {
        // The session exists, so do not send the user back to the draft (that would create a second one). Drop the
        // optimistic bubble/working header and put the text + attachments in THIS conversation's composer.
        setDraftPendingSend((cur) => (cur?.sid === sessionId ? null : cur))
        setDraftAbort({ sid: sessionId, at: Date.now() })
        runs.restoreDraftIfEmpty(sessionId, { text: firstMessage, attachments: attachments ?? [] })
        toast(reasonText, { tone: 'danger' })
      }
      return hubClient.post<{ landed?: 'sent' | 'queue' | 'steered' | 'rejected'; reason?: string; code?: string }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
        text: firstMessage,
        when: 'now',
        inputId,
        clientMessageId: `cm_${inputId}`,
        origin: { kind: 'user' },
        ...(wireAttachments.length ? { attachments: wireAttachments } : {}),
      }, { idempotentRetry: true, retries: 2 }).then((res) => {
        if (res?.landed === 'rejected') {
          restoreFirstMessage(t('live.chat.rejected', { reason: res.reason ?? res.code ?? '' }))
        }
      }).catch((e: unknown) => {
        const code = isApiError(e) ? e.code : 'E_NETWORK'
        restoreFirstMessage(t('chat.draft.firstFailed', { code }))
      })
    }, fail)
  }
  const createSession = (a: Agent, title = '', cwd?: string, writes?: boolean, permissionMode?: 'read' | 'write' | 'full', noProject = false) => {
    if (liveOn) { createLiveSession({ agentId: a.id, ...(cwd ? { cwd } : {}), noProject, ...(permissionMode ? { permissionMode } : {}), ...(title ? { title } : {}) }, a); return }
    const previous = Math.max(NOW.getTime(), ...sessions.map((session) => new Date(session.lastAt).getTime()).filter(Number.isFinite))
    const prior = sessions.filter(s=>s.agentId===a.id).sort((a,b)=>b.lastAt.localeCompare(a.lastAt))[0]
    const savedAgentPref = runs.data.agentPrefs[a.id]
    const mode = permissionMode ?? savedAgentPref?.permission ?? prior?.permissionMode ?? a.defaultPermission ?? 'full'
    const s: Session = { id: `se_new_${Date.now()}`, agentId: a.id, title: title || t('chat.new.untitled'), cwd: cwd ?? prior?.cwd, state: 'idle', startedBy: 'you', writes: writes ?? mode !== 'read', permissionMode:mode, lastAt: localIso(new Date(previous + 1000)) }
    setCreated((c) => [...c, s]); setShowNavigation(false); goChatSession(s.id)
  }
  const togglePin = useCallback((id: string) => {
    setPinnedIds((current) => {
      const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id]
      try { localStorage.setItem('aa.pinned.v1', JSON.stringify(next)) } catch { /* storage blocked: pin still applies this session */ }
      return next
    })
  }, [])
  const renameSession = useCallback(async (id: string, title: string) => {
    if (liveOn) {
      try { await hubClient.patch(`/api/v1/sessions/${encodeURIComponent(id)}`, { title }); await liveSessions.refresh(); toast(t('chat.renamed.toast')) }
      catch (e) { toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }) }
      return
    }
    setCreated((current) => current.map((session) => session.id === id ? { ...session, title } : session))
    toast(t('chat.renamed.toast'))
  }, [liveOn, liveSessions, toast, t])
  const archiveSessionById = useCallback(async (id: string) => {
    const target = sessions.find((session) => session.id === id)
    const targetAgent = target ? agents.find((agent) => agent.id === target.agentId) : undefined
    if (!target || isBot(targetAgent ?? ({} as Agent)) || archiving.current) return
    const next = sessions
      .filter((s) => s.agentId === target.agentId && s.id !== id && s.state !== 'archived')
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
    const nextParam = next?.id
      ?? (targetAgent && !isBot(targetAgent) && (!liveOn || targetAgent.deviceId) ? draftParamOf(targetAgent.id) : target.agentId)
    if (liveOn) {
      archiving.current = true
      try {
        await hubClient.post(`/api/v1/sessions/${encodeURIComponent(id)}/archive`, {})
        await liveSessions.refresh()
        toast(t('chat.archived.toast'))
        if (selected?.id === id) go('chat', nextParam)
      } catch (e) { toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }) }
      finally { archiving.current = false }
      return
    }
    setArchived((current) => [...current, id])
    tl.syncSession(id, 'archived')
    toast(t('chat.archived.toast'))
    if (selected?.id === id) go('chat', nextParam)
  }, [sessions, agents, archiving, liveOn, liveSessions, toast, t, selected, go, tl])
  /** Native session fork: the device forks its engine session, the hub opens a new conversation bound to the fork. */
  const forkSession = useCallback(async (target: Session, targetAgent: Agent | undefined, upToAt?: number) => {
    if (forkingRef.current) return
    if (targetAgent?.fork !== 'native') { toast(t('chat.fork.unsupported'), { tone: 'danger' }); return }
    if (!liveOn) { toast(t('chat.fork.liveOnly'), { tone: 'danger' }); return }
    forkingRef.current = true
    try {
      const safeUpToAt = typeof upToAt === 'number' && Number.isFinite(upToAt) && upToAt > 0 ? Math.trunc(upToAt) : undefined
      const r = await hubClient.post<{ session: Session }>(`/api/v1/sessions/${encodeURIComponent(target.id)}/fork`, safeUpToAt !== undefined ? { upToAt: safeUpToAt } : {})
      await liveSessions.refresh().catch(() => undefined)
      toast(t('chat.fork.done'))
      if (r?.session?.id) goChatSession(r.session.id)
    } catch (e) {
      if (isApiError(e) && e.code === 'E_FORK_UNSUPPORTED') toast(t('chat.fork.unsupported'), { tone: 'danger' })
      else if (isApiError(e)) toast(errText(t, e.code, e.details, e.message), { tone: 'danger' })
      else toast(errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      forkingRef.current = false
    }
  }, [liveOn, liveSessions, toast, t, goChatSession])
  const archiveSelected = async () => {
    if (!selected || !selAgent || isBot(selAgent) || archiving.current) return
    const next = sessions.filter((s) => s.agentId === selAgent.id && s.id !== selected.id && s.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
    const afterArchiveParam = next?.id
      ?? (selAgentRegistered
        ? (!isBot(selAgent) && (!liveOn || selAgent.deviceId) ? draftParamOf(selAgent.id) : selAgent.id)
        : undefined)
    if (liveOn) {
      archiving.current = true
      try {
        await hubClient.post(`/api/v1/sessions/${encodeURIComponent(selected.id)}/archive`, {})
        await liveSessions.refresh()
        toast(t('chat.archived.toast'))
        if (phone) convBack()
        else go('chat', afterArchiveParam)
      } catch (e) { toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }) }
      finally { archiving.current = false }
      return
    }
    runs.stop(selected.id); setArchived((x) => [...x, selected.id]); tl.syncSession(selected.id, 'archived')
    toast(t('chat.archived.toast'), { undo: () => { setArchived((x) => x.filter((y) => y !== selected.id)); tl.syncSession(selected.id); go('chat', selected.id) } })
    if (phone) convBack()
    else go('chat', afterArchiveParam)
  }

  const unreadMap = useMemo(() => {
    if (!liveOn) return runs.data.unread
    return computeLiveUnreadMap(sessions, selected?.id, seenAt, activelyViewing)
  }, [liveOn, runs.data.unread, sessions, selected?.id, seenAt, activelyViewing])

  /** Phone list: one line of the latest message per session (demo data carries it; live rows use SessionMeta.lastPreview with sessionStore fallback, never for non-normal privacy). */
  const previews = useMemo(() => {
    if (!phone) return {} as Record<string, string>
    if (!liveOn) {
      const out: Record<string, string> = {}
      for (const s of sessions) {
        if (isNonNormalPrivacy(s.privacy)) continue
        const last = base(s).at(-1)
        if (last) {
          const clean = stripPreviewText(last.text)
          if (clean) out[s.id] = clean
        }
      }
      return out
    }
    const hk = hub ? hubKey(hub) : ''
    return computeLivePreviews(sessions, (id) => (hk ? storeGet(hk, id) : undefined))
  }, [phone, liveOn, hub, sessions, base])

  const inView = !!selected || isDraft
  const windowAgent = draftAgent ?? (selAgentRegistered ? selAgent : undefined) ?? newSessionAgent

  // Keeper-first mobile model shared by Scheme A ("direct") and Scheme C ("roster").
  const phoneKeepersModel = useMemo(
    () =>
      phone
        ? buildPhoneKeepersModel({
            agents: ordered,
            projects,
            sessions,
            devices: liveOn && liveDevices.data.length > 0 ? liveDevices.data : devices,
            unread: unreadMap,
            previews,
            projectBotIds,
            translateTitle: (raw) => sessionTitle(raw, t),
            keeperSuffix: t('projects.modal.keeperSuffix'),
            query: phoneDirect ? '' : phoneRosterQuery,
          })
        : null,
    [phone, phoneDirect, ordered, projects, sessions, liveOn, liveDevices.data, devices, unreadMap, previews, projectBotIds, t, phoneRosterQuery],
  )
  const activePhoneKeeper = useMemo(
    () =>
      phoneKeepersModel && !isDraft && !deepLinkProject
        ? findActivePhoneKeeper(phoneKeepersModel.keepers, {
            sessionId: selected?.id,
            agentId: selAgent?.id ?? (param === CHIEF_SESSION ? superAgent?.id : param),
          })
        : undefined,
    [phoneKeepersModel, isDraft, deepLinkProject, selected?.id, selAgent?.id, param, superAgent?.id],
  )
  // Remember the active keeper session in Scheme A so returning from a pushed CLI terminal or switching tabs resumes seamlessly.
  if (phone && activePhoneKeeper && selected) {
    lastPhoneKeeperSessionRef.current = { scope: chatScope, id: selected.id }
  }
  const phoneDirectTargetIsChiefAlias = Boolean(param && (param === CHIEF_SESSION || (superAgent && param === superAgent.id)))
  const phoneDirectIsPushed = Boolean(
    phoneDirect
    && (deepLinkProject
      || isDraft
      || (param && !activePhoneKeeper && !phoneDirectTargetIsChiefAlias)),
  )
  useLayoutEffect(() => {
    setPhoneDirectPushed(phoneDirectIsPushed)
    return () => { setPhoneDirectPushed(false) }
  }, [phoneDirectIsPushed])

  const openedProjectLinkRef = useRef<string | null>(null)
  const returnProjectIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (!param) returnProjectIdRef.current = null
  }, [param])

  const navigatePhoneBack = useCallback((targetParam?: string) => {
    const prev = previousRoute()
    if (prev && prev.page === 'chat' && prev.param === targetParam) {
      window.history.back()
      return
    }
    go('chat', targetParam, { replace: true })
  }, [go])

  const convBack = useCallback(() => {
    const rp = returnProjectIdRef.current
    returnProjectIdRef.current = null
    setOpenError(null)
    if (phoneDirect && !rp) {
      const remembered = lastPhoneKeeperSessionRef.current?.scope === chatScope ? lastPhoneKeeperSessionRef.current.id : undefined
      navigatePhoneBack(remembered)
      return
    }
    navigatePhoneBack(rp ? projectParamOf(rp) : undefined)
  }, [navigatePhoneBack, phoneDirect, chatScope])

  const projectBack = useCallback(() => {
    returnProjectIdRef.current = null
    setOpenError(null)
    if (phoneDirect) {
      const remembered = lastPhoneKeeperSessionRef.current?.scope === chatScope ? lastPhoneKeeperSessionRef.current.id : undefined
      navigatePhoneBack(remembered)
      return
    }
    navigatePhoneBack(undefined)
  }, [navigatePhoneBack, phoneDirect, chatScope])

  // Android hardware/gesture Back: close open phone sheets first; inside a pushed conversation or project detail return cleanly.
  // In Scheme A's top-level direct keeper view, don't trap Back inside `#/chat`.
  useEffect(() => {
    if (!phone || !activePage) return
    if (phoneProfileOpen || phoneWorkersOpen) {
      return registerBackHandler(() => {
        setPhoneProfileOpen(false)
        setPhoneWorkersOpen(false)
        return true
      })
    }
    const hasPushedLayer = phoneDirect ? phoneDirectIsPushed : Boolean(param)
    if (!hasPushedLayer) return
    return registerBackHandler(() => {
      if (deepLinkProject) projectBack()
      else convBack()
      return true
    })
  }, [phone, activePage, phoneProfileOpen, phoneWorkersOpen, phoneDirect, phoneDirectIsPushed, param, deepLinkProject, projectBack, convBack])

  const prefetchPhoneKeeper = (k: PhoneKeeperItem) => {
    if (!liveOn || !hub) return
    if (k.sessionId) prefetchSession(hubKey(hub), k.sessionId)
    else if (k.agent) {
      const latest = findLatestAgentSession(k.agent, sessions)
      if (latest) prefetchSession(hubKey(hub), latest.id)
    }
  }
  const openPhoneKeeper = (k: PhoneKeeperItem) => {
    setShowNavigation(false)
    setUnattachedAgent(null)
    returnProjectIdRef.current = null
    if (k.projectKeeperEntry) {
      const sid = k.sessionId ?? k.project?.botSessionId
      if (sid) {
        go('chat', sid, phoneDirect ? { replace: true } : undefined)
        return
      }
      openProjectKeeper(k.projectKeeperEntry)
      return
    }
    if (k.sessionId) {
      go('chat', k.sessionId, phoneDirect ? { replace: true } : undefined)
      return
    }
    if (k.agent) {
      const latest = findLatestAgentSession(k.agent, sessions)
      if (latest) {
        go('chat', latest.id, phoneDirect ? { replace: true } : undefined)
        return
      }
      quickNew(k.agent)
    }
  }

  const openProjectKeeper = (entry: ProjectKeeperEntry) => {
    setShowNavigation(false)
    setUnattachedAgent(null)
    returnProjectIdRef.current = null
    const targetSessionId = entry.sessionId ?? entry.project.botSessionId
    if (targetSessionId) {
      go('chat', targetSessionId)
      return
    }
    if (entry.botAgent) {
      if (liveOn) {
        createLiveSession(
          {
            deviceId: entry.botAgent.deviceId ?? entry.project.botDeviceId ?? entry.project.deviceId,
            agentId: entry.botAgent.id,
          },
          entry.botAgent,
        )
        return
      }
      quickNew(entry.botAgent)
      return
    }
    go('chat', projectParamOf(entry.project.id))
  }

  const openNewProjectSession = useCallback((project: ProjectView) => {
    if (!liveOn) { toast(t('chat.soon')); return }
    const dev = devices.find((d) => d.id === project.deviceId)
    if (dev?.state === 'offline' || project.deviceOnline === false) {
      toast(errText(t, 'E_DEVICE_OFFLINE'), { tone: 'danger' })
      return
    }
    const candidates = ordered.filter((a) => isDeviceExecutionAgent(a, project.deviceId, projectBotIds))
    const preferred = project.defaultAgentId
      ? candidates.find((a) => a.id === project.defaultAgentId || a.id === uiAgentId(project.deviceId, project.defaultAgentId!))
      : undefined
    const target = preferred ?? candidates[0]
    if (!target) {
      toast(t('projects.modal.noDeviceAgents'), { tone: 'danger' })
      return
    }
    setShowNavigation(false)
    setUnattachedAgent(null)
    goChatSession(draftParamOf(target.id, project.id))
  }, [liveOn, devices, ordered, projectBotIds, goChatSession, toast, t])

  useEffect(() => {
    if (phone || !liveOn || !activePage || !deepLinkProject || byProjectLink || liveProjects.loading || liveSessions.loading) {
      if (!deepLinkProject || byProjectLink) openedProjectLinkRef.current = null
      return
    }
    if (openedProjectLinkRef.current === param) return
    openedProjectLinkRef.current = param ?? null
    if (deepLinkProject.hasBot && deepLinkProject.botAgentId) {
      const bot = ordered.find((a) =>
        a.projectId === deepLinkProject.id
        || a.id === deepLinkProject.botAgentId
        || (deepLinkProject.botDeviceId && a.id === uiAgentId(deepLinkProject.botDeviceId, deepLinkProject.botAgentId!)),
      )
      if (bot) {
        createLiveSession({ deviceId: bot.deviceId ?? deepLinkProject.botDeviceId ?? deepLinkProject.deviceId, agentId: bot.id }, bot)
        return
      }
    }
    openNewProjectSession(deepLinkProject)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, liveOn, activePage, param, deepLinkProject?.id, byProjectLink?.id, liveProjects.loading, liveSessions.loading])

  const assignSessionProject = useCallback(async (sessionId: string, projectId: string | null) => {
    if (!liveOn) return
    try {
      await projectsApi.setSessionProject(sessionId, { projectId, pin: projectId ? 'manual' : 'detached' })
      await Promise.all([liveSessions.refresh(), liveProjects.refresh()])
      toast(t(projectId ? 'projects.menu.movedIn' : 'projects.menu.movedOut'), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, { ...(typeof e.details === 'object' && e.details ? e.details as Record<string, unknown> : {}), scope: 'project' }, e.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    }
  }, [liveOn, liveSessions, liveProjects, toast, t])

  const renameProjectById = useCallback(async (project: ProjectView, nextName: string) => {
    if (!liveOn) return
    try {
      await projectsApi.patch(project.id, { name: nextName })
      await liveProjects.refresh()
      toast(t('chat.renamed.toast'))
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, { ...(typeof e.details === 'object' && e.details ? e.details as Record<string, unknown> : {}), scope: 'project' }, e.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    }
  }, [liveOn, liveProjects, toast, t])

  const confirmArchiveProject = useCallback(async () => {
    const target = archiveProjTarget
    if (!target || !liveOn) return
    try {
      await projectsApi.archive(target.id)
      setArchiveProjTarget(null)
      await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()])
      toast(t('projects.modal.archivedToast', { name: target.name }))
      if (selected?.id === target.botSessionId || selected?.projectId === target.id || projectIdOfParam(param) === target.id || deepLinkProjId === target.id) go('chat')
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, { ...(typeof e.details === 'object' && e.details ? e.details as Record<string, unknown> : {}), scope: 'project' }, e.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    }
  }, [archiveProjTarget, liveOn, liveProjects, liveSessions, liveAgents, selected?.id, selected?.projectId, param, deepLinkProjId, go, toast, t])

  const retryForDraft = draftAgent && draftRetry?.agentId === draftAgent.id && (draftRetry.projectId ?? undefined) === (draftLockedProject?.id ?? undefined) ? draftRetry : undefined
  const draftEl = draftAgent ? (
        <DraftSession
          key={draftAgent.id + (draftLockedProject ? ':' + draftLockedProject.id : '')}
          agent={draftAgent}
          lockedProject={draftLockedProject}
          initialText={retryForDraft?.text}
          initialAttachments={retryForDraft?.attachments}
          initialCwd={retryForDraft?.cwd}
          initialPermissionMode={retryForDraft?.permissionMode}
          initialModel={retryForDraft?.model}
          initialEffort={retryForDraft?.effort}
          initialPlanMode={retryForDraft?.planMode}
          initialModeId={retryForDraft?.modeId}
          onStart={(start, firstMessage, attachments) => startFromDraft(draftAgent, start, firstMessage, attachments)}
          onAgentsChanged={() => { void liveAgents.refresh() }} />
  ) : null
  const convEl = selected && selAgent ? (
        <PaneErrorBoundary
          resetKey={selected.id}
          title={t('chat.renderError.title')}
          body={t('chat.renderError.body')}
          retryLabel={t('common.retry')}
        >
        <Conversation key={selected.id} session={selected} agent={selAgent} allAgents={ordered} sessions={sessions} projects={projects} base={baseMsgs} runs={runs} loading={loading} phone={phone}
          initialPendingSend={draftPendingSend?.sid === selected.id ? { text: draftPendingSend.text, attachments: draftPendingSend.attachments, at: draftPendingSend.at, ...(draftPendingSend.inputId ? { inputId: draftPendingSend.inputId } : {}) } : undefined}
          pendingOpen={createdPending?.id === selected.id}
          abortSendAt={draftAbort?.sid === selected.id ? draftAbort.at : undefined}
          onNew={() => quickNew(selAgentRegistered ? selAgent : newSessionAgent)}
          onNewProjectSession={openNewProjectSession}
          onOpenProjectSettings={(p) => setProjectModal({ open: true, mode: 'edit', project: p })}
          onCwd={(cwd) => {
            void patchSession(selected.id, { cwd, noProject: false })
              .then(() => { void liveSessions.refresh() })
              .catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }))
          }}
          onRename={(title) => {
            if (liveOn) void patchSession(selected.id, { title }).then(() => { void liveSessions.refresh() }).catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }))
            else setCreated((c) => c.map((s) => (s.id === selected.id ? { ...s, title } : s)))
          }}
          onSessionsChanged={() => { void liveSessions.refresh(); void liveAgents.refresh() }}
          go={go}
          onTitle={(title) => setCreated((c) => c.map((s) => (s.id === selected.id && isUntitled(s.title) ? { ...s, title } : s)))}
          onStopExternal={() => { stopSession(selected.id); setCreated((current) => current.map((s) => s.id === selected.id ? { ...s, state: 'idle' } : s)) }}
          onResult={(id, text, on) => { runs.markResult(selected.id, id, on); storeMarkResult(selected.id, { id, text }, on) }}
          onResizeInspector={panes.startInspectorDrag}
          onForkMessage={(at) => {
            if (selAgentRegistered) void forkSession(selected, selAgent, at)
            else toast(t('chat.fork.unsupported'), { tone: 'danger' })
          }}
          onStatusChange={phone ? (state, workingMode) => setConvStatus((cur) => (cur?.sid === selected.id && cur.state === state && cur.workingMode === workingMode ? cur : { sid: selected.id, state, ...(workingMode ? { workingMode } : {}) })) : undefined}
          onPhoneFilesChange={phone ? handlePhoneFilesChange : undefined}
          phoneOpenFilesSeq={phone && phoneFilesOpenReq.sid === selected.id ? phoneFilesOpenReq.seq : 0}
          phoneOpenOptionsSeq={phone && phoneOptsOpenReq.sid === selected.id ? phoneOptsOpenReq.seq : 0}
          onArchive={() => void archiveSelected()} />
        </PaneErrorBoundary>
  ) : null
  const botCreate = <BotCreate open={botOpen} onClose={() => setBotOpen(false)} go={go}
    onImportSessions={liveOn ? (opts) => openImportModal(opts) : undefined}
    onCreated={async () => { await Promise.all([liveAgents.refresh(), liveSessions.refresh()]) }} />
  const projectModalEl = liveOn ? (
    <ProjectModal
      open={projectModal.open}
      mode={projectModal.mode}
      project={projectModal.project}
      onClose={() => setProjectModal((cur) => ({ ...cur, open: false }))}
      onOpenDoc={(path) => {
        setProjectModal((cur) => ({ ...cur, open: false }))
        go('docs', path)
      }}
      onCreated={async (p) => {
        await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()])
        if (p.hasBot && p.botSessionId) go('chat', p.botSessionId)
        else if (phone) go('chat', projectParamOf(p.id))
      }}
      onUpdated={async () => {
        await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()])
      }}
      onArchived={async (pid) => {
        await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()])
        if (selected?.projectId === pid || selected?.id === projectModal.project?.botSessionId || projectIdOfParam(param) === pid || deepLinkProjId === pid) go('chat')
      }}
    />
  ) : null
  const archiveProjDialog = archiveProjTarget ? (
    <ConfirmDialog
      open={true}
      danger
      title={t('projects.archive.title', { name: archiveProjTarget.name })}
      body={t('projects.archive.body', { name: archiveProjTarget.name })}
      confirmLabel={t('projects.menu.archive')}
      onConfirm={() => void confirmArchiveProject()}
      onClose={() => setArchiveProjTarget(null)}
    />
  ) : null
  const importModal = liveOn ? (
    <ImportSessionModal
      open={importOpen}
      initialDeviceId={importLaunch.deviceId}
      initialAgentId={importLaunch.agentId}
      afterAgentConnect={importLaunch.afterAgentConnect}
      onClose={() => { setImportOpen(false); setImportLaunch({}) }}
      onImported={(sid) => {
        void Promise.all([liveSessions.refresh(), liveProjects.refresh()]).then(async () => {
          if (hub) await ensureSnapshot(hubKey(hub), sid).catch(() => undefined)
          go('chat', sid)
        })
      }}
      onBatchImported={(sids) => {
        void Promise.all([liveSessions.refresh(), liveProjects.refresh()]).then(async () => {
          if (hub && sids[0]) await ensureSnapshot(hubKey(hub), sids[0]).catch(() => undefined)
          if (sids[0]) go('chat', sids[0])
        })
      }}
    />
  ) : null

  /* Phone: two user-selectable keeper-first layouts (`Settings → Appearance`):
   *  - Scheme A ("direct", default): top horizontal keeper switcher + direct continuous chat + 4-tab bar (Keepers · Inbox · Today · More).
   *    Secondary CLI terminals / drafts / plain project details push full-screen over it.
   *  - Scheme C ("roster"): clean pinned Chief + Project Keepers list + collapsed backstage drawer; tapping a keeper pushes full-screen. */
  if (phone && phoneKeepersModel) {
    const pushedProject = deepLinkProject
    const pushed = inView && (isDraft ? draftEl : convEl)
    const orphanParam = Boolean(param && !pushedProject && !pushed)
    const retryConnection = () => {
      if (liveOn) {
        clientStream().kick()
        void Promise.all([liveSessions.refresh(), liveAgents.refresh(), liveDevices.refresh(), liveProjects.refresh()])
      }
    }
    const retryOrphanParam = () => {
      setOpenError(null)
      autoOpenedChiefRef.current = null
      refreshedParamRef.current = null
      retryConnection()
      if (liveOn && superAgent?.deviceId && (!param || param === CHIEF_SESSION || param === superAgent.id)) {
        createLiveSession({ deviceId: superAgent.deviceId, agentId: superAgent.id }, superAgent)
      }
    }
    const orphanBusy = creating || loading || (liveOn && (liveSessions.refreshing || liveAgents.loading || liveProjects.loading))
    const streamDown = liveOn && (!online || clientStream().displayState === 'offline' || clientStream().displayState === 'auth')
    const orphanErr = openError
      ?? (liveOn && liveSessions.error ? errText(t, liveSessions.error.code) : null)
      ?? (liveOn && liveProjects.error && deepLinkProjId ? errText(t, liveProjects.error.code) : null)
      ?? (streamDown ? t('live.conn.offline.hint') : null)
    const activeSessionProject =
      draftLockedProject
      ?? (selected?.projectId ? projects.find((p) => p.id === selected.projectId && p.status !== 'archived') : undefined)
      ?? (selected ? projects.find((p) => p.status !== 'archived' && p.botSessionId === selected.id) : undefined)

    const projectChildSessions = pushedProject
      ? sessions
          .filter((s) => s.projectId === pushedProject.id && s.state !== 'archived' && !projectBotIds.has(s.agentId) && s.id !== pushedProject.botSessionId)
          .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
      : []
    const pushedProjectBotAgent = pushedProject?.hasBot && pushedProject.botAgentId
      ? ordered.find((a) =>
          a.projectId === pushedProject.id
          || a.id === pushedProject.botAgentId
          || (pushedProject.botDeviceId ? a.id === uiAgentId(pushedProject.botDeviceId, pushedProject.botAgentId!) : false),
        )
      : undefined
    const pushedProjectBotSession = pushedProject?.botSessionId
      ? sessions.find((s) => s.id === pushedProject.botSessionId)
      : undefined
    const pushedProjectDeviceOnline = pushedProject
      ? (pushedProject.deviceOnline !== false && devices.find((d) => d.id === pushedProject.deviceId)?.state !== 'offline')
      : true
    const activePhoneState: 'running' | 'waiting_user' | 'idle' | undefined = !isDraft && selected
      ? (convStatus?.sid === selected.id
          ? convStatus.state
          : (selected.state === 'waiting_user' || (selected.pendingCount ?? 0) > 0)
            ? 'waiting_user'
            : (selected.state === 'running' || runs.live.includes(selected.id))
              ? 'running'
              : 'idle')
      : undefined
    const activePhoneWorkingMode: WorkingMode | undefined = !isDraft && selected
      ? (convStatus?.sid === selected.id ? convStatus.workingMode : selected.workingMode)
      : undefined

    const handleCreateProject = () => {
      if (!liveOn) { toast(t('chat.soon')); return }
      setProjectModal({ open: true, mode: 'create' })
    }
    const handlePickDeviceAgent = (agent: Agent) => {
      setUnattachedAgent(null)
      returnProjectIdRef.current = null
      const latest = findLatestAgentSession(agent, sessions)
      if (latest) { go('chat', latest.id); return }
      quickNew(agent)
    }
    const handlePickWorkerSession = (sid: string) => {
      setUnattachedAgent(null)
      returnProjectIdRef.current = null
      go('chat', sid)
    }
    const handlePickPlainProject = (pid: string) => {
      setUnattachedAgent(null)
      returnProjectIdRef.current = null
      go('chat', projectParamOf(pid))
    }

    // Scheme A quiet pulse strip: show the most urgent active background worker for this project keeper, or globally for Chief.
    const directActiveKeeper = activePhoneKeeper ?? phoneKeepersModel.chief ?? phoneKeepersModel.keepers[0]
    const isChiefKeeper = directActiveKeeper?.kind === 'chief'
    const directPulseWorker = directActiveKeeper?.kind === 'project'
      ? directActiveKeeper.workers.find((w) => w.waiting || w.running || w.monitoring)
      : isChiefKeeper
        ? phoneKeepersModel.activeWorkers[0]
        : undefined
    const peekWorkers = isChiefKeeper
      ? phoneKeepersModel.allWorkers
      : (directActiveKeeper?.workers ?? [])

    const showPushedLayer = phoneDirect ? phoneDirectIsPushed : Boolean(pushedProject || pushed || orphanParam)
    const isPushedKeeper = Boolean(!isDraft && activePhoneKeeper)
    const activeOpenFilesCount = !isDraft && selected && phoneFiles?.sid === selected.id ? phoneFiles.count : 0
    const openActiveFiles = activeOpenFilesCount > 0 && selected
      ? () => setPhoneFilesOpenReq((cur) => ({ sid: selected.id, seq: cur.seq + 1 }))
      : undefined

    return (
      <div className={cx('page page-full chat chat-phone', showPushedLayer && 'chat-in-view')}>
        {phoneDirect ? (
          <div className="ph-direct-shell" data-testid="phone-direct-chat">
            <PhoneDirectHeader
              keepers={phoneKeepersModel.keepers}
              activeKeeper={directActiveKeeper}
              pulseWorker={directPulseWorker}
              openFilesCount={!phoneDirectIsPushed ? activeOpenFilesCount : 0}
              onOpenFiles={!phoneDirectIsPushed ? openActiveFiles : undefined}
              onSelectKeeper={openPhoneKeeper}
              onPrefetchKeeper={prefetchPhoneKeeper}
              onOpenProfile={() => setPhoneProfileOpen(true)}
              onOpenWorkers={() => setPhoneWorkersOpen(true)}
            />
            {!phoneDirectIsPushed && convEl ? (
              convEl
            ) : !phoneDirectIsPushed ? (
              <div className="ph-direct-empty" role={orphanErr ? 'alert' : 'status'}>
                {orphanBusy && !orphanErr ? (
                  <>
                    <Skeleton w="62%" h={18} />
                    <span>{t('chat.ph.directLoading')}</span>
                  </>
                ) : orphanErr ? (
                  <>
                    <strong>{orphanErr}</strong>
                    {liveOn && <Button size="sm" variant="primary" onClick={retryOrphanParam}>{t('common.retry')}</Button>}
                  </>
                ) : (
                  <>
                    <strong>{t('chat.ph.directEmptyTitle')}</strong>
                    <span className="settings-hint">{t('chat.ph.directEmptyBody')}</span>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => go('settings', liveOn ? 'devices' : 'server')}
                    >
                      {t(liveOn ? 'live.chat.empty.connectDevice' : 'live.chat.empty.connectServer')}
                    </Button>
                  </>
                )}
              </div>
            ) : null}
          </div>
        ) : (
          <PhoneKeeperRoster
            model={phoneKeepersModel}
            query={phoneRosterQuery}
            onQueryChange={setPhoneRosterQuery}
            loading={loading || (liveOn && liveProjects.loading)}
            liveOn={liveOn}
            online={online}
            sessionsError={liveOn && liveSessions.error ? errText(t, liveSessions.error.code) : null}
            onRetrySessions={retryConnection}
            onSelectKeeper={openPhoneKeeper}
            onPrefetchKeeper={prefetchPhoneKeeper}
            onPickWorkerSession={handlePickWorkerSession}
            onPrefetchSession={(sid) => { if (liveOn && hub) prefetchSession(hubKey(hub), sid) }}
            onPickPlainProject={handlePickPlainProject}
            onPickDeviceAgent={handlePickDeviceAgent}
            onAddBot={() => setBotOpen(true)}
            onCreateProject={handleCreateProject}
            onConnectDevices={() => go('settings', 'devices')}
            onConnectServer={() => go('settings', 'server')}
          />
        )}

        {showPushedLayer && (pushedProject ? (
          <PhonePush pushKey={param ?? ''} onBack={projectBack}>
            <PhoneProjectDetail
              project={pushedProject}
              botAgent={pushedProjectBotAgent}
              botSession={pushedProjectBotSession}
              sessions={projectChildSessions}
              agents={ordered}
              unread={unreadMap}
              previews={previews}
              deviceOnline={pushedProjectDeviceOnline}
              onBack={projectBack}
              onPickSession={(sid) => {
                returnProjectIdRef.current = pushedProject.id
                go('chat', sid)
              }}
              onPrefetchSession={(sid) => {
                if (liveOn && hub) prefetchSession(hubKey(hub), sid)
              }}
              onOpenBot={() => {
                returnProjectIdRef.current = pushedProject.id
                if (pushedProject.botSessionId) {
                  go('chat', pushedProject.botSessionId)
                } else if (pushedProjectBotAgent) {
                  createLiveSession({ deviceId: pushedProjectBotAgent.deviceId ?? pushedProject.botDeviceId ?? pushedProject.deviceId, agentId: pushedProjectBotAgent.id }, pushedProjectBotAgent)
                }
              }}
              onNewSession={() => {
                returnProjectIdRef.current = pushedProject.id
                openNewProjectSession(pushedProject)
              }}
              onEditProject={() => setProjectModal({ open: true, mode: 'edit', project: pushedProject })}
              onOpenDoc={pushedProject.docPath ? (docPath) => go('docs', docPath) : undefined}
              onArchiveProject={() => setArchiveProjTarget(pushedProject)}
            />
          </PhonePush>
        ) : pushed ? (
          <PhonePush pushKey={param ?? ''} onBack={convBack}>
            <PhoneConvBar
              title={isDraft ? t('chat.new.button') : isPushedKeeper && activePhoneKeeper ? activePhoneKeeper.name : selected ? sessionTitle(selected.title, t) : ''}
              agent={isDraft ? draftAgent : selAgent}
              sessionState={activePhoneState}
              workingMode={activePhoneWorkingMode}
              onBack={convBack}
              backLabel={t('nav.keepers')}
              keeperSubtitle={isPushedKeeper ? t('chat.ph.keeperTapInfo') : undefined}
              onOpenProfile={isPushedKeeper ? () => setPhoneProfileOpen(true) : undefined}
              openFilesCount={activeOpenFilesCount}
              onOpenFiles={openActiveFiles}
              actions={!isPushedKeeper && !isDraft && selected && selAgent ? [
                ...(activeSessionProject ? [
                  { label: t('projects.phone.viewProject'), onClick: () => { returnProjectIdRef.current = null; go('chat', projectParamOf(activeSessionProject.id)) } },
                  { label: t('projects.menu.settings'), onClick: () => setProjectModal({ open: true, mode: 'edit', project: activeSessionProject }) },
                  ...(activeSessionProject.docPath ? [{ label: t('projects.menu.openDoc'), onClick: () => go('docs', activeSessionProject.docPath!) }] : []),
                ] : []),
                ...(!isBot(selAgent) ? [{ label: t('chat.new.button'), onClick: () => (activeSessionProject ? openNewProjectSession(activeSessionProject) : quickNew(selAgent)) }] : []),
                ...(!isBot(selAgent) ? [{ label: t('chat.menu.archive'), onClick: () => void archiveSelected(), danger: true }] : []),
              ] : undefined}
            />
            {pushed}
          </PhonePush>
        ) : orphanParam ? (
          <PhonePush pushKey={param ?? ''} onBack={convBack}>
            <PhoneConvBar
              title={param === CHIEF_SESSION && superAgent ? superAgent.name : t('nav.keepers')}
              agent={param === CHIEF_SESSION ? superAgent : undefined}
              backLabel={t('nav.keepers')}
              onBack={convBack}
            />
            <div className="ph-pushed-state" role={orphanErr ? 'alert' : 'status'}>
              {orphanBusy && !orphanErr ? (
                <>
                  <Skeleton w="55%" h={16} />
                  <span>{t('common.loading')}</span>
                </>
              ) : (
                <>
                  <strong>{orphanErr ?? t('live.err.E_SESSION_NOT_FOUND')}</strong>
                  <div className="ph-pushed-state-acts">
                    <Button variant="secondary" onClick={convBack}>{t('chat.back')}</Button>
                    {liveOn && <Button variant="primary" onClick={retryOrphanParam}>{t('common.retry')}</Button>}
                  </div>
                </>
              )}
            </div>
          </PhonePush>
        ) : null)}

        <PhoneKeeperProfileSheet
          open={phoneProfileOpen}
          onClose={() => setPhoneProfileOpen(false)}
          keeper={directActiveKeeper}
          allWorkersCount={phoneKeepersModel.allWorkers.length}
          activeWorkersCount={phoneKeepersModel.activeWorkers.length}
          onOpenWorkers={() => setPhoneWorkersOpen(true)}
          onOpenDoc={(path) => go('docs', path)}
          onEditProject={(proj) => setProjectModal({ open: true, mode: 'edit', project: proj })}
          onOpenModelOptions={selected ? () => setPhoneOptsOpenReq((cur) => ({ sid: selected.id, seq: cur.seq + 1 })) : undefined}
          onAddBot={() => setBotOpen(true)}
          onCreateProject={handleCreateProject}
        />
        <PhoneWorkerPeekSheet
          open={phoneWorkersOpen}
          onClose={() => setPhoneWorkersOpen(false)}
          title={isChiefKeeper ? undefined : t('chat.ph.keeperWorkers')}
          workers={peekWorkers}
          plainProjects={isChiefKeeper ? phoneKeepersModel.plainProjects : []}
          deviceAgents={isChiefKeeper ? phoneKeepersModel.deviceAgents : []}
          onPickWorkerSession={handlePickWorkerSession}
          onPickPlainProject={handlePickPlainProject}
          onPickDeviceAgent={handlePickDeviceAgent}
        />
        {botCreate}
        {projectModalEl}
        {archiveProjDialog}
      </div>
    )
  }

  return (
    <div className={cx('page page-full chat', phone && 'chat-phone', bp === 'tablet' && 'chat-tablet')}>
      {phone && inView && <WindowBarContent slot="navigation">
        <IconButton className="strip-action" size={18} icon={showNavigation ? ArrowLeft : Menu}
          label={t(showNavigation ? 'chat.back' : 'chat.list.label')} onClick={() => setShowNavigation((open) => !open)} />
      </WindowBarContent>}
      {windowAgent && !isBot(windowAgent) && !isDraft && <WindowBarContent slot="primary">
        <IconButton className="strip-action" size={18} icon={Plus} label={t('chat.new.button')}
          disabled={creating} onClick={() => quickNew(windowAgent)} />
      </WindowBarContent>}
      {(!phone || !inView || showNavigation) && (
        <>
        <SessionList
          agents={sidebarAgents}
          allAgents={ordered}
          projects={projects}
          projectBotIds={projectBotIds}
          sessions={sessions}
          unread={unreadMap}
          selectedId={selected?.id}
          selectedAgentId={selectedAgentId}
          loading={loading}
          onAddBot={() => setBotOpen(true)}
          onCreateProject={() => {
            if (!liveOn) { toast(t('chat.soon')); return }
            setProjectModal({ open: true, mode: 'create' })
          }}
          onNewProjectSession={openNewProjectSession}
          onEditProject={(p) => setProjectModal({ open: true, mode: 'edit', project: p })}
          onOpenProjectDoc={(docPath) => go('docs', docPath)}
          onRenameProject={(p, next) => void renameProjectById(p, next)}
          onArchiveProject={(p) => setArchiveProjTarget(p)}
          onSetSessionProject={liveOn ? (sid, pid) => void assignSessionProject(sid, pid) : undefined}
          onImportExternal={liveOn ? () => openImportModal() : undefined}
          onSyncExternal={liveOn ? (sid) => void syncExternalSession(sid) : undefined}
          pinned={pinned}
          onPin={togglePin}
          onRename={(id, title) => void renameSession(id, title)}
          onArchive={(id) => void archiveSessionById(id)}
          onFork={(s, a) => void forkSession(s, a)}
          onHoverSession={(sid) => { if (liveOn && hub) prefetchSession(hubKey(hub), sid) }}
          onPickProjectKeeper={openProjectKeeper}
          onPick={(id) => { setShowNavigation(false); setUnattachedAgent(null); go('chat', id) }}
          onPickAgent={(agent) => {
            setShowNavigation(false)
            setUnattachedAgent(null)
            const latest = findLatestAgentSession(agent, sessions)
            if (latest) { go('chat', latest.id); return }
            quickNew(agent)
          }} />
        {!phone && <div className="chat-resizer" role="separator" aria-orientation="vertical" aria-label={t('chat.resize.list')} onPointerDown={panes.startListDrag} />}
        </>
      )}
      {!phone && !inView && (() => {
        const chosen = selectedAgentId ? ordered.find((agent) => agent.id === selectedAgentId) : undefined
        const needsDevice = Boolean(liveOn && chosen && !chosen.deviceId)
        if ((loading || (liveOn && liveAgents.loading) || creating) && !openError) {
          return (
            <section className="chat-no-selection" role="status" aria-label={t('common.loading')}>
              <Skeleton w="36%" h={18} />
              <Skeleton w="54%" h={14} />
            </section>
          )
        }
        if (ordered.length === 0) {
          return (
            <section className="chat-no-selection">
              <h2>{t('live.chat.empty.noAgents.title')}</h2>
              <p>{t('live.chat.empty.noAgents.body')}</p>
              <div className="row gap-2 wrap" style={{ marginTop: 'var(--s2)' }}>
                {liveOn ? (
                  <>
                    <Button variant="primary" size="sm" onClick={() => go('settings', 'devices')}>{t('live.chat.empty.connectDevice')}</Button>
                    <Button variant="secondary" size="sm" onClick={() => go('settings', 'agents')}>{t('live.chat.empty.openSettings')}</Button>
                  </>
                ) : (
                  <Button variant="primary" size="sm" onClick={() => go('settings', 'server')}>{t('live.chat.empty.connectServer')}</Button>
                )}
              </div>
            </section>
          )
        }
        if (needsDevice && chosen) {
          return (
            <section className="chat-no-selection">
              <h2>{t('live.chat.needDevice.title')}</h2>
              <p>{t('live.chat.needDevice.body', { name: chosen.name })}</p>
              <div className="row gap-2 wrap" style={{ marginTop: 'var(--s2)' }}>
                <Button variant="primary" size="sm" onClick={() => go('settings', 'devices')}>{t('live.chat.empty.connectDevice')}</Button>
                <Button variant="secondary" size="sm" onClick={() => go('settings', 'server')}>{t('live.chat.empty.openSettings')}</Button>
              </div>
            </section>
          )
        }
        const startTarget = chosen ?? newSessionAgent
        const canStart = Boolean(startTarget && (!liveOn || startTarget.deviceId))
        return (
          <section className="chat-no-selection">
            <h2>{chosen ? t('chat.empty.agent.title', { name: chosen.name }) : t('chat.empty.choose.title')}</h2>
            <p>{openError ?? t('chat.empty.choose.body')}</p>
            {canStart && startTarget && (
              <div className="row gap-2 wrap" style={{ marginTop: 'var(--s2)' }}>
                <Button variant="primary" size="sm" disabled={creating} onClick={() => quickNew(startTarget)}>
                  {openError ? t('common.retry') : t('chat.new.button')}
                </Button>
              </div>
            )}
          </section>
        )
      })()}
      {isDraft && draftAgent && (!phone || !showNavigation) && draftEl}
      {selected && selAgent && (!phone || !showNavigation) && convEl}
      {/* `+` in the Agents heading: create a Bot / find a device's already-declared CLIs (contract bot-feature §6.1). */}
      {botCreate}
      {importModal}
      {projectModalEl}
      {archiveProjDialog}
    </div>
  )
}

/* ---------------- Compact Agent picker + Projects / Sessions list ---------------- */
export const SessionList = memo(function SessionList({
  agents,
  allAgents,
  devices: devicesProp,
  projects,
  projectBotIds,
  sessions,
  unread,
  selectedId,
  selectedAgentId,
  loading,
  pinned,
  initialExpandedDevices,
  initialKeepersOpen,
  initialKeepersShowAll,
  initialSidebarStyle,
  onPick,
  onPickAgent,
  onPickProjectKeeper,
  onAddBot,
  onCreateProject,
  onNewProjectSession,
  onEditProject,
  onOpenProjectDoc,
  onRenameProject,
  onArchiveProject,
  onSetSessionProject,
  onImportExternal,
  onSyncExternal,
  onHoverSession,
  onPin,
  onRename,
  onArchive,
  onFork,
}: {
  agents: Agent[]
  allAgents: Agent[]
  devices?: readonly Device[]
  projects: ProjectView[]
  projectBotIds: ReadonlySet<string>
  sessions: Session[]
  unread: Record<string, boolean>
  selectedId?: string
  selectedAgentId?: string
  loading: boolean
  pinned: Set<string>
  initialExpandedDevices?: Record<string, boolean>
  initialKeepersOpen?: boolean
  initialKeepersShowAll?: boolean
  initialSidebarStyle?: SidebarStyle
  onPick: (id: string) => void
  onPickAgent: (agent: Agent) => void
  onPickProjectKeeper?: (entry: ProjectKeeperEntry) => void
  onAddBot: () => void
  onCreateProject: () => void
  onNewProjectSession: (project: ProjectView) => void
  onEditProject: (project: ProjectView) => void
  onOpenProjectDoc: (docPath: string) => void
  onRenameProject: (project: ProjectView, name: string) => void
  onArchiveProject: (project: ProjectView) => void
  onSetSessionProject?: (sessionId: string, projectId: string | null) => void
  onImportExternal?: () => void
  onSyncExternal?: (id: string) => void
  onHoverSession?: (id: string) => void
  onPin: (id: string) => void
  onRename: (id: string, title: string) => void
  onArchive: (id: string) => void
  onFork: (session: Session, agent: Agent | undefined) => void
}) {
  const t = useT(); const lang = useLang(); const { devices: storeDevices, toast } = useStore(); const activePage = useActivePage()
  const { sidebarStyle: prefSidebarStyle } = usePrefs()
  const sidebarStyle: SidebarStyle = initialSidebarStyle ?? prefSidebarStyle
  const devices = devicesProp ?? storeDevices
  const [editingId, setEditingId] = useState<string | null>(null)
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const [projMenuFor, setProjMenuFor] = useState<string | null>(null)
  const [renamingProjId, setRenamingProjId] = useState<string | null>(null)
  const [projEditText, setProjEditText] = useState('')
  // The sidebar scrollbar is deliberately quiet: shown via pure CSS `:hover` (zero React re-renders)
  // and flashed via direct classList toggle on scroll, fading out shortly after scrolling stops.
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const scrollbarTimer = useRef<number | undefined>(undefined)
  const flashScrollbar = () => {
    const el = scrollContainerRef.current
    if (!el) return
    el.classList.add('is-scrollbar-visible')
    window.clearTimeout(scrollbarTimer.current)
    scrollbarTimer.current = window.setTimeout(() => { el.classList.remove('is-scrollbar-visible') }, 800)
  }
  const marqueeTimerRef = useRef<number | undefined>(undefined)
  const marqueeRafRef = useRef<number | undefined>(undefined)
  const hoverPrefetchTimerRef = useRef<number | undefined>(undefined)
  useEffect(() => () => {
    window.clearTimeout(scrollbarTimer.current)
    window.clearTimeout(marqueeTimerRef.current)
    if (marqueeRafRef.current !== undefined) cancelAnimationFrame(marqueeRafRef.current)
    window.clearTimeout(hoverPrefetchTimerRef.current)
  }, [])
  // View options (persisted): grouping (project / all / by agent) and which state of sessions to list.
  const [groupMode, setGroupMode] = useState<SidebarGroupMode>(() => viewPref().group)
  const [filterMode, setFilterMode] = useState<SidebarFilterMode>(() => viewPref().filter)
  const [viewMenu, setViewMenu] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(() => { try { const v = JSON.parse(localStorage.getItem('aa.chat-list-collapsed.v1') || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} } })
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>(() => { try { const v = JSON.parse(localStorage.getItem('aa.chat-projects-expanded.v1') || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} } })
  const [projectShowAll, setProjectShowAll] = useState<Record<string, boolean>>({})
  // Top-level sections collapse independently and remember their state.
  const [sectionsOpen, setSectionsOpen] = useState<{ agents: boolean; pinned: boolean; all: boolean; other: boolean }>(() => { try { const v = JSON.parse(localStorage.getItem('aa.chat-sections-open.v1') || '{}'); return { agents: v?.agents !== false, pinned: v?.pinned !== false, all: v?.all !== false, other: v?.other !== false } } catch { return { agents: true, pinned: true, all: true, other: true } } })
  // Non-bot agents are grouped by device and collapsed by default; store only expanded device keys.
  const [expandedDevices, setExpandedDevices] = useState<Record<string, boolean>>(() => {
    if (initialExpandedDevices) return initialExpandedDevices
    try { const v = JSON.parse(localStorage.getItem('aa.chat-agent-devices-expanded.v1') || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} }
  })
  // Project Keepers subgroup in the top-left Bot area: collapsed by default to keep projects visible above the fold, expandable anytime.
  const [keepersOpen, setKeepersOpen] = useState<boolean>(() => {
    if (initialKeepersOpen !== undefined) return initialKeepersOpen
    try { const v = localStorage.getItem('aa.chat-keepers-open.v1'); return v === '1' } catch { return false }
  })
  const [keepersShowAll, setKeepersShowAll] = useState<boolean>(() => initialKeepersShowAll ?? false)
  const viewMenuRef = useRef<HTMLDivElement | null>(null)
  const viewMenuPopoverRef = useRef<HTMLDivElement | null>(null)
  const [viewMenuPos, setViewMenuPos] = useState<{ top: number; left: number } | null>(null)
  useEffect(() => { try { localStorage.setItem('aa.chat-list-view.v1', JSON.stringify({ group: groupMode, filter: filterMode })) } catch { /* storage blocked */ } }, [groupMode, filterMode])
  useEffect(() => { try { localStorage.setItem('aa.chat-list-collapsed.v1', JSON.stringify(collapsedGroups)) } catch { /* storage blocked */ } }, [collapsedGroups])
  useEffect(() => { try { localStorage.setItem('aa.chat-projects-expanded.v1', JSON.stringify(expandedProjects)) } catch { /* storage blocked */ } }, [expandedProjects])
  useEffect(() => { try { localStorage.setItem('aa.chat-sections-open.v1', JSON.stringify(sectionsOpen)) } catch { /* storage blocked */ } }, [sectionsOpen])
  useEffect(() => { try { localStorage.setItem('aa.chat-agent-devices-expanded.v1', JSON.stringify(expandedDevices)) } catch { /* storage blocked */ } }, [expandedDevices])
  useEffect(() => { try { localStorage.setItem('aa.chat-keepers-open.v1', keepersOpen ? '1' : '0') } catch { /* storage blocked */ } }, [keepersOpen])
  useEffect(() => { if (!activePage) setViewMenu(false) }, [activePage])
  const updateViewMenuPos = useCallback(() => {
    const anchorEl = viewMenuRef.current
    if (!anchorEl) return
    const anchor = anchorEl.getBoundingClientRect()
    const scrollEl = anchorEl.closest('.chat-sessions-scroll')
    if (scrollEl) {
      const sr = scrollEl.getBoundingClientRect()
      if (anchor.bottom < sr.top || anchor.top > sr.bottom) {
        setViewMenu(false)
        return
      }
    }
    const menuEl = viewMenuPopoverRef.current
    const next = computeFloatingMenuPosition({
      anchor,
      menuWidth: menuEl?.offsetWidth || 208,
      menuHeight: menuEl?.offsetHeight || 280,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    })
    setViewMenuPos((prev) => (prev && prev.top === next.top && prev.left === next.left ? prev : next))
  }, [])
  useLayoutEffect(() => {
    if (!viewMenu || !activePage) { setViewMenuPos(null); return }
    updateViewMenuPos()
    const onScroll = (e: Event) => {
      if (viewMenuPopoverRef.current && e.target instanceof Node && viewMenuPopoverRef.current.contains(e.target)) return
      updateViewMenuPos()
    }
    window.addEventListener('resize', updateViewMenuPos)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('resize', updateViewMenuPos)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [viewMenu, activePage, updateViewMenuPos])
  useEffect(() => {
    if (!viewMenu) return
    const outside = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (target && (viewMenuRef.current?.contains(target) || viewMenuPopoverRef.current?.contains(target))) return
      setViewMenu(false)
    }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setViewMenu(false) }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [viewMenu])

  useEffect(() => {
    if (menuFor === null) return
    const outside = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null
      if (target && (target.closest('.chat-session-menu') || target.closest('.chat-session-actions'))) return
      setMenuFor(null)
    }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuFor(null) }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [menuFor])

  useEffect(() => {
    if (projMenuFor === null) return
    const outside = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null
      if (target && (target.closest('.chat-proj-menu') || target.closest('.chat-proj-actions'))) return
      setProjMenuFor(null)
    }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setProjMenuFor(null) }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [projMenuFor])

  if (loading) return <nav className="chat-list" aria-label={t('chat.list.label')}><div className="stack gap-3" style={{ padding: 'var(--s4)' }}>{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} w={85 - i * 9 + '%'} />)}</div></nav>

  const byRecent = (items: Session[]) => [...items].sort((a, b) => b.lastAt.localeCompare(a.lastAt))
  const sidebarModel = computeProjectSidebarModel({
    projects,
    sessions,
    agents: allAgents,
    pinned,
    filterMode,
    projectBotIds,
  })
  const { pinnedSessions, restSessions, projectGroups, unassignedSessions } = sidebarModel
  // An agent lives on exactly one device; the session headings show that device on the right so agents of the same machine stay together.
  const deviceOfAgent = (agent: Agent) => (agent.deviceId ? devices.find((d) => d.id === agent.deviceId) : undefined) ?? devices.find((d) => agent.id.startsWith(d.id + ':'))
  const deviceKeyOf = (agent: Agent) => deviceOfAgent(agent)?.id ?? agent.deviceId ?? '__other__'
  const deviceNameOf = (agent: Agent): string | undefined => deviceOfAgent(agent)?.name ?? agent.deviceName ?? (agent.deviceId ? agent.deviceId.replace(/^dev_/, '') : undefined)
  interface SessionGroup { key: string; label: string; items: Session[]; agent?: Agent; deviceKey?: string; deviceName?: string; deviceState?: DeviceState }
  let groups: SessionGroup[] = []
  if (groupMode === 'agent') {
    const seen = new Set<string>()
    const entries: { agent: Agent; items: Session[] }[] = []
    for (const agent of agents) {
      const items = restSessions.filter((session) => session.agentId === agent.id)
      if (items.length === 0) continue
      seen.add(agent.id)
      entries.push({ agent, items: byRecent(items) })
    }
    // Same-device agents are adjacent (device order from the store, then the agent order); the icon + name lead each heading.
    const deviceRank = (agent: Agent) => { const index = devices.findIndex((d) => d.id === deviceKeyOf(agent)); return index < 0 ? devices.length : index }
    entries.sort((a, b) => deviceRank(a.agent) - deviceRank(b.agent))
    groups = entries.map(({ agent, items }) => {
      const dev = deviceOfAgent(agent)
      const devName = deviceNameOf(agent)
      return {
        key: 'a:' + agent.id,
        label: agent.name,
        items,
        agent,
        deviceKey: deviceKeyOf(agent),
        deviceName: devName,
        ...(devName ? { deviceState: resolveDeviceGroupPresence(dev, [agent]) } : {}),
      }
    })
    const leftovers = restSessions.filter((session) => !seen.has(session.agentId))
    if (leftovers.length > 0) groups.push({ key: 'a:?', label: t('chat.group.unknownAgent'), items: byRecent(leftovers) })
  } else if (groupMode === 'all') {
    groups = [{ key: 'all', label: '', items: byRecent(restSessions) }]
  }
  // Agent rows still show the latest conversation of each agent; archived ones do not count.
  const visibleSessions = sessions.filter((session) => session.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))
  // DSH-style title marquee: delayed hover-intent + rAF measurement so fast pointer sweeps across
  // sidebar rows cause zero layout thrashing and zero redundant DOM style mutations.
  const startMarquee = (row: HTMLElement) => {
    window.clearTimeout(marqueeTimerRef.current)
    if (marqueeRafRef.current !== undefined) {
      cancelAnimationFrame(marqueeRafRef.current)
      marqueeRafRef.current = undefined
    }
    marqueeTimerRef.current = window.setTimeout(() => {
      marqueeRafRef.current = requestAnimationFrame(() => {
        marqueeRafRef.current = undefined
        if (!row.isConnected) return
        const outer = row.querySelector<HTMLElement>('.chat-session-title')
        const inner = row.querySelector<HTMLElement>('.chat-session-title-inner')
        if (!outer || !inner) return
        const distance = inner.scrollWidth - outer.clientWidth
        if (distance <= 2) return
        inner.style.setProperty('--maq-dist', `-${distance}px`)
        inner.style.setProperty('--maq-dur', `${Math.min(9, Math.max(1.4, distance / 45))}s`)
        inner.classList.add('is-marquee')
      })
    }, 220)
  }
  const stopMarquee = (row: HTMLElement) => {
    window.clearTimeout(marqueeTimerRef.current)
    if (marqueeRafRef.current !== undefined) {
      cancelAnimationFrame(marqueeRafRef.current)
      marqueeRafRef.current = undefined
    }
    const inner = row.querySelector<HTMLElement>('.chat-session-title-inner')
    if (!inner || !inner.classList.contains('is-marquee')) return
    inner.classList.remove('is-marquee')
    inner.style.removeProperty('--maq-dist')
    inner.style.removeProperty('--maq-dur')
  }
  const scheduleHoverPrefetch = (sid: string) => {
    if (!onHoverSession) return
    window.clearTimeout(hoverPrefetchTimerRef.current)
    hoverPrefetchTimerRef.current = window.setTimeout(() => { onHoverSession(sid) }, 120)
  }
  const cancelHoverPrefetch = () => {
    window.clearTimeout(hoverPrefetchTimerRef.current)
  }
  const copyId = (id: string) => {
    void copyText(id).then((ok) => toast(ok ? t('chat.copyId.done') : id))
  }
  // One row renderer feeds both the pinned section and the grouped list (the pinned mark lives on the section, not the title).
  const renderSessionRow = (session: Session, grouped: boolean) => {
    const agent = allAgents.find((item) => item.id === session.agentId)
    const isPinned = pinned.has(session.id)
    const canFork = agent?.fork === 'native'
    const monitoringNow = session.workingMode === 'monitoring'
    const runningNow = session.state === 'running' && !monitoringNow
    const interrupted = !runningNow && !monitoringNow && (session.lastTurnReason === 'cancelled' || session.lastTurnReason === 'error' || session.lastTurnReason === 'overflow')
    const statusKind: 'running' | 'monitoring' | 'interrupted' | 'unread' | 'idle' = runningNow ? 'running' : monitoringNow ? 'monitoring' : interrupted ? 'interrupted' : unread[session.id] ? 'unread' : 'idle'
    const sameDeviceProjects = onSetSessionProject
      ? projects.filter((p) => p.status !== 'archived' && p.id !== session.projectId && (agent?.deviceId === p.deviceId || session.agentId.startsWith(p.deviceId + ':')))
      : []
    const isCliSession = agent?.kind === 'cli' || agent?.kind === 'external'
    const permView = isCliSession ? permissionView({ engine: permissionEngineOf(agent), tier: session.permissionMode, modeId: session.modeId, planMode: session.planMode }) : undefined
    const permText = permView ? permissionLabel(permView, t) : undefined
    return <li key={session.id} className={cx('chat-session-item', isPinned && 'is-pinned', grouped && 'is-grouped')} data-session={session.id} data-pinned={isPinned || undefined}
      onPointerEnter={(e) => startMarquee(e.currentTarget)} onPointerLeave={(e) => stopMarquee(e.currentTarget)}>
      {editingId === session.id ? (
        <form className="chat-session-rename" onSubmit={(e) => { e.preventDefault(); const v = editText.trim(); if (!v) return; onRename(session.id, v); setEditingId(null) }}>
          <input className="input" autoFocus value={editText} aria-label={t('chat.rename.title')} placeholder={t('chat.new.namePh')}
            onChange={(e) => setEditText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') setEditingId(null) }}
            onBlur={() => setEditingId(null)} />
        </form>
      ) : (
        <button className={cx('chat-session-row', session.id === selectedId && 'is-sel')} aria-current={session.id === selectedId ? 'true' : undefined} onClick={() => onPick(session.id)} onPointerEnter={() => scheduleHoverPrefetch(session.id)} onPointerLeave={cancelHoverPrefetch} onFocus={() => onHoverSession?.(session.id)}
          title={[session.startedBy === 'chief' ? t('chat.by.chief') : session.startedBy === 'device' ? t('chat.by.device') : t('chat.by.you'), session.cwd, permText].filter(Boolean).join(' · ')}
          data-permission={permView?.tier} data-native-mode={permView?.nativeMode}>
          {/* Left: the state mark (grey dot idle · spinner running · calm dot monitoring · light-blue dot unread · red exclamation on failure). Right: the time (covered by hover actions). */}
          <span className={cx('chat-session-state', `is-${statusKind}`)} data-status={statusKind} title={statusKind === 'running' ? t('chat.s.running') : statusKind === 'monitoring' ? t('chat.s.monitoring') : statusKind === 'interrupted' ? t('chat.interrupted') : statusKind === 'unread' ? t('cx.unread') : undefined}>
            {statusKind === 'running'
              ? <Loader2 size={13} className="cx-spin" aria-label={t('chat.s.running')} />
              : statusKind === 'monitoring'
                ? <span className="chat-state-monitoring" role="img" aria-label={t('chat.s.monitoring')} />
                : statusKind === 'interrupted'
                  ? <AlertCircle size={13} aria-label={t('chat.interrupted')} />
                  : statusKind === 'unread'
                    ? <span className="chat-state-unread" role="img" aria-label={t('cx.unread')} />
                    : <span className="chat-state-idle" aria-hidden />}
          </span>
          {session.pendingCount ? <span className="chat-pending" role="status" aria-label={t('chat.pending', { n: session.pendingCount })} title={t('chat.pending', { n: session.pendingCount })}>{session.pendingCount}</span> : null}
          <span className="chat-session-copy"><span className={cx('chat-session-title', isUntitled(session.title) && 'is-untitled', statusKind === 'unread' && 'is-unread')}><span className="chat-session-title-inner">{sessionTitle(session.title, t)}</span></span></span>
          <time className="chat-session-time" dateTime={session.lastAt} title={fullDate(session.lastAt, lang)}>{relTime(session.lastAt, lang).replace(/ ?(ago|前)$/, '')}</time>
        </button>
      )}
      {editingId !== session.id && (
        <div className="chat-session-actions" role="group" aria-label={t('chat.actions')}>
          <button type="button" className="chat-session-act" aria-label={isPinned ? t('chat.pin.off') : t('chat.pin.on')} title={isPinned ? t('chat.pin.off') : t('chat.pin.on')} aria-pressed={isPinned} onClick={() => onPin(session.id)}><Pin size={14} aria-hidden /></button>
          <button type="button" className="chat-session-act" aria-label={t('chat.menu.archive')} title={t('chat.menu.archive')} onClick={() => onArchive(session.id)}><Archive size={14} aria-hidden /></button>
          <button type="button" className="chat-session-act" aria-label={t('common.more')} title={t('common.more')} aria-expanded={menuFor === session.id} onClick={() => setMenuFor(menuFor === session.id ? null : session.id)}><MoreHorizontal size={14} aria-hidden /></button>
        </div>
      )}
      {menuFor === session.id && (
        <div className="chat-session-menu" role="menu">
          <button role="menuitem" onClick={() => { setMenuFor(null); setEditingId(session.id); setEditText(isUntitled(session.title) ? '' : session.title) }}>{t('chat.menu.rename')}</button>
          <button role="menuitem" disabled={!canFork} title={canFork ? undefined : t('chat.fork.unsupported')}
            onClick={() => { if (!canFork) return; setMenuFor(null); onFork(session, agent) }}><GitFork size={13} aria-hidden />{t('chat.fork.action')}</button>
          {onSyncExternal && session.engineRef && (
            <button role="menuitem" onClick={() => { setMenuFor(null); onSyncExternal(session.id) }}><RefreshCw size={13} aria-hidden />{t('chat.menu.syncExternal')}</button>
          )}
          {onSetSessionProject && sameDeviceProjects.map((p) => (
            <button key={p.id} role="menuitem" onClick={() => { setMenuFor(null); onSetSessionProject(session.id, p.id) }}>
              <Folder size={13} aria-hidden />{t('projects.menu.moveInto', { name: p.name })}
            </button>
          ))}
          {onSetSessionProject && session.projectId && (
            <button role="menuitem" onClick={() => { setMenuFor(null); onSetSessionProject(session.id, null) }}>
              <Folder size={13} aria-hidden />{t('projects.menu.moveOut')}
            </button>
          )}
          <button role="menuitem" onClick={() => { setMenuFor(null); copyId(session.id) }}><Copy size={13} aria-hidden />{t('chat.copyId')}</button>
        </div>
      )}
    </li>
  }
  const allCount = groups.reduce((n, group) => n + group.items.length, 0)
  // Top-level Bots stay immediately visible; Project Keepers sit in their own clearly labelled collapsible subgroup below them;
  // non-bot device agents are grouped under their device and collapsed by default.
  const botAgents = agents.filter((agent) => isBot(agent))
  const projectKeepers = collectProjectKeepers({ projects, agents: allAgents, sessions })
  const keeperSlice = sliceProjectKeepers(projectKeepers, {
    limit: DESKTOP_KEEPER_PREVIEW_LIMIT,
    expanded: keepersShowAll,
    selectedSessionId: selectedId,
    selectedAgentId,
  })
  const isKeeperSelected = (entry: ProjectKeeperEntry) =>
    Boolean(
      (selectedId && (entry.sessionId === selectedId || entry.project.botSessionId === selectedId))
      || (entry.botAgent && selectedAgentId === entry.botAgent.id),
    )
  const hasSelectedKeeper = projectKeepers.some(isKeeperSelected)
  const keeperPendingTotal = projectKeepers.reduce((sum, entry) => sum + entry.pendingCount, 0)
  const keeperRunningCount = projectKeepers.reduce((sum, entry) => sum + (entry.displayState === 'working' ? 1 : 0), 0)
  const deviceAgents = agents.filter((agent) => !isBot(agent))
  const deviceGroupMap = new Map<string, { key: string; name: string; device: (typeof devices)[number] | undefined; agents: Agent[] }>()
  for (const agent of deviceAgents) {
    const device = deviceOfAgent(agent)
    const key = deviceKeyOf(agent)
    const name = deviceNameOf(agent) ?? t('chat.agents.otherDevice')
    const existing = deviceGroupMap.get(key)
    if (existing) existing.agents.push(agent)
    else deviceGroupMap.set(key, { key, name, device, agents: [agent] })
  }
  const deviceGroups = [...deviceGroupMap.values()]
  const nestedAgentLabel = (agent: Agent) => {
    if (!agent.name.includes('·')) return agent.name
    const tail = agent.name.split('·').slice(1).join('·').trim()
    return tail || agent.name
  }
  const renderAgentRow = (agent: Agent, nested: boolean, parentDeviceState?: DeviceState) => {
    const bot = isBot(agent)
    const label = nested ? nestedAgentLabel(agent) : agent.name

    if (!bot) {
      // Device agents natively support multiple concurrent sessions and have no idle/busy state.
      // Device online/offline status lives on the parent device group heading; only surface genuine
      // agent-specific issues (`blocked` / `needs_login`, or an unavailable agent on an online device).
      const effectiveDeviceState = parentDeviceState ?? resolveDeviceGroupPresence(deviceOfAgent(agent), [agent])
      const deviceOffline = effectiveDeviceState === 'offline'
      const offline = deviceOffline || agent.state === 'offline'
      const issueState = resolveDeviceAgentRowIssue(agent, effectiveDeviceState)
      const issueLabel = issueState
        ? (issueState === 'blocked' && agent.needsLogin ? t('status.agent.needsLogin') : t(`status.agent.${issueState}`))
        : ''
      const deviceStateLabel = t(`status.device.${effectiveDeviceState}`)
      const ariaLabel = [agent.name, issueLabel || (deviceOffline ? deviceStateLabel : '')].filter(Boolean).join(' · ')
      const titleText = [agent.role, issueLabel || deviceStateLabel, agent.needsLogin ? agent.loginHint : undefined].filter(Boolean).join(' · ')
      return (
        <button
          key={agent.id}
          className={cx('chat-agent-row', nested && 'is-nested', selectedAgentId === agent.id && 'is-sel', offline && 'is-offline')}
          aria-label={ariaLabel}
          aria-current={selectedAgentId === agent.id ? 'true' : undefined}
          onClick={() => onPickAgent(agent)}
          title={titleText}
        >
          <AgentIcon agent={agent} />
          <span className="chat-agent-copy">
            <span>{label}</span>
            {issueState && (
              <span className="chat-agent-status">
                <Dot state={issueState} />
                <span>{issueLabel}</span>
              </span>
            )}
          </span>
        </button>
      )
    }

    const latest = findLatestAgentSession(agent, visibleSessions)
    const displayState = resolveBotDisplayState(agent, latest)
    const stateLabel = t(`status.agent.${displayState}`)
    const offline = displayState === 'offline'
    const activeSessionDot = !offline && latest && (latest.state === 'waiting_user' || latest.state === 'running' || latest.state === 'queued')
      ? latest
      : undefined
    return (
      <button
        key={agent.id}
        className={cx('chat-agent-row', nested && 'is-nested', selectedAgentId === agent.id && 'is-sel', offline && 'is-offline')}
        aria-label={`${agent.name} · ${stateLabel}`}
        aria-current={selectedAgentId === agent.id ? 'true' : undefined}
        onPointerEnter={() => { if (latest) onHoverSession?.(latest.id) }}
        onFocus={() => { if (latest) onHoverSession?.(latest.id) }}
        onClick={() => onPickAgent(agent)}
        title={[agent.role, stateLabel].filter(Boolean).join(' · ')}
      >
        <AgentIcon agent={agent} />
        <span className="chat-agent-copy">
          <span>{label}</span>
          <span className="chat-agent-status">
            {activeSessionDot ? <StateDot s={activeSessionDot} /> : <Dot state={displayState} />}
            <span>{stateLabel}</span>
            <BotBadge />
          </span>
        </span>
      </button>
    )
  }
  const renderProjectKeeperRow = (entry: ProjectKeeperEntry) => {
    const { project, botAgent, botSession, displayState, pendingCount, sessionId } = entry
    const keeperLabel = entry.keeperName || `${project.name} ${t('projects.modal.keeperSuffix')}`
    const isSelected = isKeeperSelected(entry)
    const offline = displayState === 'offline'
    const isUnread = Boolean(botSession && !isSelected && unread[botSession.id])
    const stateLabel = t(`status.agent.${displayState}`)
    const activeSessionDot = !offline && botSession && (botSession.state === 'waiting_user' || botSession.state === 'running' || botSession.state === 'queued')
      ? botSession
      : undefined
    const ownerText = t('projects.sidebar.projectOwner', { name: project.name })
    const avatarAgent = botAgent ?? { id: project.botAgentId ?? project.id, kind: 'server-bot' as const, name: keeperLabel }
    return (
      <button
        key={project.id}
        type="button"
        role="listitem"
        className={cx('chat-agent-row chat-keeper-row', isSelected && 'is-sel', offline && 'is-offline')}
        data-project-keeper={project.id}
        aria-label={`${keeperLabel} · ${ownerText} · ${stateLabel}`}
        aria-current={isSelected ? 'true' : undefined}
        title={[keeperLabel, ownerText, project.deviceName, stateLabel].filter(Boolean).join(' · ')}
        onPointerEnter={() => { if (sessionId) onHoverSession?.(sessionId) }}
        onFocus={() => { if (sessionId) onHoverSession?.(sessionId) }}
        onClick={() => {
          if (onPickProjectKeeper) onPickProjectKeeper(entry)
          else if (sessionId) onPick(sessionId)
          else if (botAgent) onPickAgent(botAgent)
        }}
      >
        <span className="chat-agent-icon is-brand chat-keeper-avatar" aria-hidden>
          <BotAvatar agent={avatarAgent} size={17} />
        </span>
        <span className="chat-keeper-copy">
          <span className="chat-keeper-l1">
            <span className={cx('chat-keeper-name', isUnread && 'is-unread')}>{keeperLabel}</span>
            <span className="chat-agent-status">
              {pendingCount > 0 ? (
                <span className="chat-pending" role="status" aria-label={t('chat.pending', { n: pendingCount })}>{pendingCount}</span>
              ) : isUnread && displayState === 'idle' ? (
                <span className="chat-state-unread" role="img" aria-label={t('cx.unread')} />
              ) : (
                <>
                  {activeSessionDot ? <StateDot s={activeSessionDot} /> : <Dot state={displayState} />}
                  <span>{stateLabel}</span>
                </>
              )}
            </span>
          </span>
          <span className="chat-keeper-l2">
            <Folder size={10.5} strokeWidth={1.75} className="chat-keeper-proj-ic" aria-hidden />
            <span className="chat-keeper-proj-name">{project.name}</span>
          </span>
        </span>
      </button>
    )
  }
  const sectionHeading = groupMode === 'project'
    ? t('projects.sidebar.title')
    : groupMode === 'agent'
      ? t('projects.group.agent')
      : t('chat.sessions.all')

  return (
    <nav className="chat-list" data-sidebar-style={sidebarStyle} aria-label={t('chat.list.label')}>
      <div
        ref={scrollContainerRef}
        className="chat-sessions-scroll"
        onScroll={flashScrollbar}
      >
        <section className="chat-agent-section" aria-label={t('chat.agents')}>
          <div className="chat-list-heading chat-proj-header">
            <button
              type="button"
              className="chat-section-toggle"
              aria-expanded={sectionsOpen.agents}
              data-collapsed={!sectionsOpen.agents || undefined}
              onClick={() => setSectionsOpen((current) => ({ ...current, agents: !current.agents }))}
            >
              <span className="chat-proj-heading-title">{t('chat.agents')}</span>
              {!sectionsOpen.agents && <span className="chat-section-count">{agents.length + projectKeepers.length}</span>}
            </button>
            <div className="chat-proj-header-btns">
              <IconButton icon={Plus} size={15} label={t('chat.bot.add')} onClick={onAddBot} />
            </div>
          </div>
          {sectionsOpen.agents && (
            <div className="chat-agent-list">
              {botAgents.map((agent) => renderAgentRow(agent, false))}
              {projectKeepers.length > 0 && (
                <div className={cx('chat-keeper-group', keepersOpen && 'is-open', botAgents.length > 0 && 'has-bots')} data-keeper-group="true">
                  <button
                    type="button"
                    className={cx('chat-device-head chat-keeper-head', !keepersOpen && hasSelectedKeeper && 'has-sel')}
                    aria-expanded={keepersOpen}
                    aria-label={`${t('projects.sidebar.keepersGroup')} · ${projectKeepers.length}`}
                    onClick={() => setKeepersOpen((prev) => !prev)}
                    title={t('projects.sidebar.keepersGroupHint')}
                  >
                    <span className="chat-device-ic" aria-hidden>
                      {keepersOpen
                        ? <FolderOpen key="open" size={15} strokeWidth={1.7} className="chat-folder-ic" />
                        : <Folder key="closed" size={15} strokeWidth={1.7} className="chat-folder-ic" />}
                    </span>
                    <span className="chat-device-name">{t('projects.sidebar.keepersGroup')}</span>
                    <span className="chat-keeper-head-meta">
                      {!keepersOpen && keeperPendingTotal > 0 ? (
                        <span className="chat-pending" role="status" aria-label={t('chat.pending', { n: keeperPendingTotal })}>
                          {keeperPendingTotal}
                        </span>
                      ) : !keepersOpen && keeperRunningCount > 0 ? (
                        <Loader2 size={12} className="cx-spin chat-proj-spin" aria-label={t('chat.s.running')} />
                      ) : null}
                      <span className="chat-device-count">{projectKeepers.length}</span>
                      <ChevronRight size={11} className={cx('chat-device-chev', keepersOpen && 'is-open')} aria-hidden />
                    </span>
                  </button>
                  {keepersOpen && (
                    <div className="chat-keeper-list" role="list" aria-label={t('projects.sidebar.keepersGroup')}>
                      {keeperSlice.visible.map((entry) => renderProjectKeeperRow(entry))}
                      {keeperSlice.hiddenCount > 0 && (
                        <button
                          type="button"
                          className={cx('chat-keeper-more', keeperSlice.selectedInHidden && 'has-sel')}
                          aria-expanded={false}
                          onClick={() => setKeepersShowAll(true)}
                        >
                          <span>{t('projects.sidebar.keepersShowMore', { n: keeperSlice.hiddenCount })}</span>
                        </button>
                      )}
                      {keepersShowAll && keeperSlice.canFold && (
                        <button
                          type="button"
                          className="chat-keeper-more"
                          aria-expanded={true}
                          onClick={() => setKeepersShowAll(false)}
                        >
                          <span>{t('projects.sidebar.keepersShowLess')}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
              {deviceGroups.length > 0 && (
                <div className={cx('chat-device-groups', (botAgents.length > 0 || projectKeepers.length > 0) && 'has-bots')}>
                  {deviceGroups.map((group) => {
                    const open = Boolean(expandedDevices[group.key])
                    const DevIcon = group.device ? platformIcon[group.device.platform] : Laptop
                    const hasSelected = group.agents.some((a) => a.id === selectedAgentId)
                    const deviceState = resolveDeviceGroupPresence(group.device, group.agents)
                    const deviceOffline = deviceState === 'offline'
                    const deviceStateLabel = t(`status.device.${deviceState}`)
                    return (
                      <div key={group.key} className={cx('chat-device-group', open && 'is-open', deviceOffline && 'is-offline')}>
                        <button
                          type="button"
                          className={cx('chat-device-head', !open && hasSelected && 'has-sel')}
                          aria-expanded={open}
                          aria-label={`${group.name} · ${deviceStateLabel}`}
                          onClick={() => setExpandedDevices((prev) => ({ ...prev, [group.key]: !open }))}
                          title={`${group.name} · ${deviceStateLabel}`}
                        >
                          <span className="chat-device-ic" aria-hidden><DevIcon size={15} strokeWidth={1.7} /></span>
                          <span className="chat-device-name">{group.name}</span>
                          <span className={cx('chat-device-status', `is-${deviceState}`)} data-device-state={deviceState}>
                            <Dot state={deviceState} />
                            <span className="chat-device-state-label">{deviceStateLabel}</span>
                          </span>
                          <ChevronRight size={11} className={cx('chat-device-chev', open && 'is-open')} aria-hidden />
                        </button>
                        {open && (
                          <div className="chat-device-agents">
                            {group.agents.map((agent) => renderAgentRow(agent, true, deviceState))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </section>

        <div className="chat-sidebar-divider" role="separator" />

        <section className="chat-session-section" aria-label={sectionHeading}>
          {pinnedSessions.length > 0 && (
            <section className="chat-pinned-section" aria-label={t('chat.sessions.pinned')}>
              <div className="chat-list-heading chat-proj-header">
                <button type="button" className="chat-section-toggle" aria-expanded={sectionsOpen.pinned}
                  data-collapsed={!sectionsOpen.pinned || undefined}
                  onClick={() => setSectionsOpen((current) => ({ ...current, pinned: !current.pinned }))}>
                  <span className="chat-agent-icon" aria-hidden><Pin size={12.5} strokeWidth={1.65} /></span>
                  <span className="chat-proj-heading-title">{t('chat.sessions.pinned')}</span>
                  <span className="chat-section-count">{pinnedSessions.length}</span>
                </button>
              </div>
              {sectionsOpen.pinned && <ul className="chat-sessions-all is-pinned-list">{pinnedSessions.map((session) => renderSessionRow(session, false))}</ul>}
            </section>
          )}
          <section className="chat-all-section" aria-label={sectionHeading}>
            <div className="chat-list-heading chat-proj-header">
              <h3 className="chat-proj-heading-title">{sectionHeading}</h3>
              <div className="chat-proj-header-btns">
                <div className="chat-view-wrap" ref={viewMenuRef}>
                  <IconButton
                    icon={ListFilter}
                    size={15}
                    label={t('chat.list.options')}
                    aria-expanded={viewMenu}
                    onClick={() => setViewMenu((v) => !v)}
                  />
                  {viewMenu && activePage && (() => {
                    const menuNode = (
                      <div
                        ref={viewMenuPopoverRef}
                        className="chat-view-menu"
                        role="dialog"
                        aria-label={t('chat.list.options')}
                        style={viewMenuPos ? { top: viewMenuPos.top, left: viewMenuPos.left } : { top: 0, left: 0, visibility: 'hidden' }}
                      >
                        <div className="chat-view-section">
                          <div className="chat-view-label">{t('chat.group.title')}</div>
                          {(['project', 'all', 'agent'] as const).map((mode) => (
                            <button key={mode} type="button" role="menuitemradio" aria-checked={groupMode === mode}
                              className={cx('chat-view-option', groupMode === mode && 'is-on')}
                              onClick={() => { setGroupMode(mode); setViewMenu(false) }}>
                              {mode === 'project' ? <Folder size={14} aria-hidden /> : mode === 'all' ? <List size={14} aria-hidden /> : <Bot size={14} aria-hidden />}
                              <span className="chat-view-option-label">{t('projects.group.' + mode)}</span>
                              {groupMode === mode && <Check size={13} aria-hidden className="chat-view-check" />}
                            </button>
                          ))}
                        </div>
                        <div className="chat-view-sep" />
                        <div className="chat-view-section">
                          <div className="chat-view-label">{t('chat.filter.title')}</div>
                          {(['active', 'all', 'archived'] as const).map((mode) => (
                            <button key={mode} type="button" role="menuitemradio" aria-checked={filterMode === mode}
                              className={cx('chat-view-option', filterMode === mode && 'is-on')}
                              onClick={() => { setFilterMode(mode); setViewMenu(false) }}>
                              {mode === 'all' ? <Layers size={14} aria-hidden /> : mode === 'active' ? <Inbox size={14} aria-hidden /> : <Archive size={14} aria-hidden />}
                              <span className="chat-view-option-label">{t('projects.filter.' + mode)}</span>
                              {filterMode === mode && <Check size={13} aria-hidden className="chat-view-check" />}
                            </button>
                          ))}
                        </div>
                        {onImportExternal && (
                          <>
                            <div className="chat-view-sep" />
                            <div className="chat-view-section">
                              <button type="button" className="chat-view-option" onClick={() => { setViewMenu(false); onImportExternal() }}>
                                <Download size={14} aria-hidden />
                                <span className="chat-view-option-label">{t('projects.sidebar.importExternal')}</span>
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    )
                    return typeof document !== 'undefined' ? createPortal(menuNode, document.body) : menuNode
                  })()}
                </div>
                <IconButton
                  icon={FolderPlus}
                  size={15}
                  label={t('projects.sidebar.create')}
                  onClick={onCreateProject}
                />
              </div>
            </div>

            {groupMode === 'project' ? (
              <div className="chat-proj-list">
                {projectGroups.map((g) => {
                  const p = g.project
                  const open = expandedProjects[p.id] ?? (p.hasBot || g.sessions.some((s) => s.id === selectedId) || p.botSessionId === selectedId)
                  const selectedInside = (p.hasBot && p.botSessionId === selectedId) || g.sessions.some((s) => s.id === selectedId)
                  const botAgent = findProjectBotAgent(p, allAgents)
                  const hasKeeper = Boolean(p.hasBot && p.botSessionId)
                  const botSession = hasKeeper ? sessions.find((s) => s.id === p.botSessionId) : undefined
                  const keeperDisplayState = hasKeeper ? resolveBotDisplayState({ state: botAgent?.state ?? 'idle' }, botSession) : 'idle'
                  const keeperPending = hasKeeper
                    ? (botSession?.pendingCount ? botSession.pendingCount : (keeperDisplayState === 'waiting_user' ? 1 : 0))
                    : 0
                  const keeperUnread = Boolean(botSession && p.botSessionId !== selectedId && unread[botSession.id])
                  const keeperActive = hasKeeper && (keeperDisplayState === 'working' || keeperDisplayState === 'waiting_user' || keeperPending > 0 || keeperUnread)
                  const projSlice = sliceProjectSessions(g.sessions, {
                    hasKeeper,
                    keeperActive,
                    unread,
                    limit: DESKTOP_PROJECT_VISIBLE_LIMIT,
                    expanded: Boolean(projectShowAll[p.id]),
                    selectedSessionId: selectedId,
                  })
                  const menuOpen = projMenuFor === p.id

                  return (
                    <div
                      key={p.id}
                      className={cx('chat-proj-item', open && 'is-open', projSlice.overflowedByActive && 'is-active-overflow')}
                      data-project={p.id}
                    >
                      {renamingProjId === p.id ? (
                        <form className="chat-session-rename" onSubmit={(e) => {
                          e.preventDefault()
                          const next = projEditText.trim()
                          if (!next) return
                          onRenameProject(p, next)
                          setRenamingProjId(null)
                        }}>
                          <input
                            className="input"
                            autoFocus
                            value={projEditText}
                            aria-label={t('projects.menu.rename')}
                            onChange={(e) => setProjEditText(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Escape') setRenamingProjId(null) }}
                            onBlur={() => setRenamingProjId(null)}
                          />
                        </form>
                      ) : (
                        <div className="chat-proj-row-wrap">
                          <button
                            type="button"
                            className={cx('chat-proj-row', !open && selectedInside && 'is-sel')}
                            aria-expanded={open}
                            title={`${p.name} · ${p.rootPath}`}
                            onClick={() => setExpandedProjects((cur) => ({ ...cur, [p.id]: !open }))}
                          >
                            <span className="chat-proj-ic" aria-hidden>
                              {open
                                ? <FolderOpen key="open" size={15} strokeWidth={1.7} className="chat-folder-ic" />
                                : <Folder key="closed" size={15} strokeWidth={1.7} className="chat-folder-ic" />}
                            </span>
                            <span className="chat-proj-name">{p.name}</span>
                            {!open ? (
                              <span className="chat-proj-status">
                                {g.pendingApprovals > 0 ? (
                                  <span className="chat-pending" role="status" aria-label={t('chat.pending', { n: g.pendingApprovals })}>
                                    {g.pendingApprovals}
                                  </span>
                                ) : g.runningCount > 0 ? (
                                  <Loader2 size={13} className="cx-spin chat-proj-spin" aria-label={t('chat.s.running')} />
                                ) : g.monitoringCount > 0 ? (
                                  <span className="orca-monitoring-dot" role="status" aria-label={t('chat.s.monitoring')} />
                                ) : (
                                  <span className="chat-proj-count">{g.totalCount}</span>
                                )}
                              </span>
                            ) : (
                              <span className="chat-proj-status">
                                {projSlice.overflowedByActive ? (
                                  <span className="chat-proj-active-tag">{t('projects.sidebar.activeCount', { n: projSlice.activeCount })}</span>
                                ) : (
                                  <span className="chat-proj-count">{projSlice.totalItems}</span>
                                )}
                              </span>
                            )}
                          </button>
                          <div className="chat-proj-actions" role="group" aria-label={p.name}>
                            <button
                              type="button"
                              className="chat-session-act"
                              aria-label={t('projects.menu.newSession')}
                              title={t('projects.menu.newSession')}
                              onClick={(e) => { e.stopPropagation(); onNewProjectSession(p) }}
                            >
                              <Plus size={14} aria-hidden />
                            </button>
                            <button
                              type="button"
                              className="chat-session-act"
                              aria-label={t('common.more')}
                              title={t('common.more')}
                              aria-expanded={menuOpen}
                              onClick={(e) => { e.stopPropagation(); setProjMenuFor(menuOpen ? null : p.id) }}
                            >
                              <MoreHorizontal size={14} aria-hidden />
                            </button>
                          </div>
                        </div>
                      )}

                      {menuOpen && (
                        <div className="chat-proj-menu" role="menu">
                          <button role="menuitem" onClick={() => { setProjMenuFor(null); onNewProjectSession(p) }}>
                            <Plus size={13} aria-hidden />{t('projects.menu.newSession')}
                          </button>
                          <button role="menuitem" onClick={() => { setProjMenuFor(null); onEditProject(p) }}>
                            <Settings2 size={13} aria-hidden />{t(p.hasBot ? 'projects.menu.settings' : 'projects.menu.enableBot')}
                          </button>
                          {p.docPath && (
                            <button role="menuitem" onClick={() => { setProjMenuFor(null); onOpenProjectDoc(p.docPath!) }}>
                              <FileText size={13} aria-hidden />{t('projects.menu.openDoc')}
                            </button>
                          )}
                          <button role="menuitem" onClick={() => { setProjMenuFor(null); setRenamingProjId(p.id); setProjEditText(p.name) }}>
                            {t('projects.menu.rename')}
                          </button>
                          <div className="chat-view-sep" />
                          <button role="menuitem" className="is-danger" onClick={() => { setProjMenuFor(null); onArchiveProject(p) }}>
                            <Trash2 size={13} aria-hidden />{t('projects.menu.archive')}
                          </button>
                        </div>
                      )}

                      {open && (
                        <div className="chat-proj-children">
                          <div className="chat-proj-card-divider" aria-hidden />
                          {hasKeeper && p.botSessionId && (
                            <button
                              type="button"
                              className={cx('chat-session-row chat-proj-keeper-row', p.botSessionId === selectedId && 'is-sel')}
                              aria-current={p.botSessionId === selectedId ? 'true' : undefined}
                              onClick={() => onPick(p.botSessionId!)}
                            >
                              <span className="chat-proj-keeper-ic" aria-hidden>
                                <BotAvatar agent={botAgent} size={16} />
                              </span>
                              <span className={cx('chat-proj-keeper-label', keeperUnread && 'is-unread')}>{t('projects.sidebar.keeper')}</span>
                              {keeperPending > 0 ? (
                                <span className="chat-pending" role="status" aria-label={t('chat.pending', { n: keeperPending })}>{keeperPending}</span>
                              ) : keeperDisplayState === 'working' ? (
                                <span className="chat-proj-keeper-status is-working">
                                  <Dot state="working" />
                                  <span>{t('status.agent.working')}</span>
                                </span>
                              ) : keeperUnread ? (
                                <span className="chat-state-unread" role="img" aria-label={t('cx.unread')} />
                              ) : (
                                <span className="chat-proj-keeper-pin">{t('projects.sidebar.pinnedTag')}</span>
                              )}
                            </button>
                          )}
                          {(projSlice.visible.length > 0 || projSlice.hiddenCount > 0 || (projectShowAll[p.id] && projSlice.canFold)) && (
                            <div className={cx('chat-proj-sessions-wrap', projSlice.overflowedByActive && 'is-active-overflow')}>
                              {projSlice.visible.length > 0 && (
                                <ul className="chat-sessions-all">
                                  {projSlice.visible.map((session) => renderSessionRow(session, true))}
                                </ul>
                              )}
                              {projSlice.hiddenCount > 0 && (
                                <button
                                  type="button"
                                  className={cx('chat-proj-more', projSlice.selectedInHidden && 'has-sel')}
                                  aria-expanded={false}
                                  onClick={() => setProjectShowAll((cur) => ({ ...cur, [p.id]: true }))}
                                >
                                  <span className="chat-proj-more-ic" aria-hidden><ChevronDown size={13} strokeWidth={1.8} /></span>
                                  <span className="chat-proj-more-label">
                                    {t(projSlice.overflowedByActive ? 'projects.sidebar.showMoreHistory' : 'projects.sidebar.showMore', { n: projSlice.hiddenCount })}
                                  </span>
                                </button>
                              )}
                              {projectShowAll[p.id] && projSlice.canFold && (
                                <button
                                  type="button"
                                  className="chat-proj-more is-expanded"
                                  aria-expanded={true}
                                  onClick={() => setProjectShowAll((cur) => ({ ...cur, [p.id]: false }))}
                                >
                                  <span className="chat-proj-more-ic is-flipped" aria-hidden><ChevronDown size={13} strokeWidth={1.8} /></span>
                                  <span className="chat-proj-more-label">{t('projects.sidebar.showLess')}</span>
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}

                {unassignedSessions.length > 0 && (() => {
                  const otherOpen = sectionsOpen.other
                  const otherSelectedInside = unassignedSessions.some((s) => s.id === selectedId)
                  let otherPending = 0
                  let otherRunning = 0
                  let otherMonitoring = 0
                  for (const s of unassignedSessions) {
                    if (s.workingMode === 'monitoring') otherMonitoring++
                    else if (s.state === 'running') otherRunning++
                    const p = s.pendingCount ?? 0
                    if (s.state === 'waiting_user' || p > 0) otherPending += p > 0 ? p : 1
                  }
                  return (
                    <div className="chat-proj-other">
                      <button
                        type="button"
                        className={cx('chat-proj-other-head', !otherOpen && otherSelectedInside && 'is-sel')}
                        aria-expanded={otherOpen}
                        data-collapsed={!otherOpen || undefined}
                        onClick={() => setSectionsOpen((current) => ({ ...current, other: !current.other }))}
                      >
                        <span className="chat-proj-other-ic" aria-hidden><ChevronRight size={14} className={cx('chat-proj-other-chev', otherOpen && 'is-open')} /></span>
                        <span className="chat-proj-other-title">{t('projects.sidebar.otherSessions')}</span>
                        <span className="chat-proj-status">
                          {!otherOpen && otherPending > 0 ? (
                            <span className="chat-pending" role="status" aria-label={t('chat.pending', { n: otherPending })}>
                              {otherPending}
                            </span>
                          ) : !otherOpen && otherRunning > 0 ? (
                            <Loader2 size={13} className="cx-spin chat-proj-spin" aria-label={t('chat.s.running')} />
                          ) : !otherOpen && otherMonitoring > 0 ? (
                            <span className="orca-monitoring-dot" role="status" aria-label={t('chat.s.monitoring')} />
                          ) : (
                            <span className="chat-proj-count">{unassignedSessions.length}</span>
                          )}
                        </span>
                      </button>
                      {otherOpen && (
                        <ul className="chat-sessions-all">
                          {unassignedSessions.map((session) => renderSessionRow(session, false))}
                        </ul>
                      )}
                    </div>
                  )
                })()}

                {projectGroups.length === 0 && unassignedSessions.length === 0 && pinnedSessions.length === 0 && (
                  <p className="chat-none">{t('chat.list.none')}</p>
                )}
              </div>
            ) : (
              <ul className="chat-sessions-all">
                {groups.map((group, index) => (
                  <Fragment key={group.key}>
                    {group.label !== '' && <li className={cx('chat-group-title', index > 0 && group.deviceKey && group.deviceKey !== groups[index - 1]?.deviceKey && 'is-device-start')} role="presentation">
                      <button type="button" className="chat-group-toggle" aria-expanded={collapsedGroups[group.key] !== true}
                        data-collapsed={collapsedGroups[group.key] === true || undefined}
                        onClick={() => setCollapsedGroups((current) => ({ ...current, [group.key]: current[group.key] !== true }))}>
                        {group.agent ? <AgentIcon agent={group.agent} /> : (
                          <span className="chat-agent-icon" aria-hidden>
                            {collapsedGroups[group.key] !== true
                              ? <FolderOpen key="open" size={14} strokeWidth={1.65} className="chat-folder-ic" />
                              : <Folder key="closed" size={14} strokeWidth={1.65} className="chat-folder-ic" />}
                          </span>
                        )}
                        <span className="chat-group-label">{group.label}</span>
                        {group.deviceName ? (
                          <span className="chat-group-device" title={`${group.deviceName}${group.deviceState ? ` · ${t(`status.device.${group.deviceState}`)}` : ''}`}>
                            {group.deviceState && <Dot state={group.deviceState} />}
                            <span className="chat-group-device-name">{group.deviceName}</span>
                          </span>
                        ) : <span className="chat-group-count">{group.items.length}</span>}
                      </button>
                    </li>}
                    {(collapsedGroups[group.key] !== true || group.label === '') && group.items.map((session) => renderSessionRow(session, group.label !== ''))}
                  </Fragment>
                ))}
                {allCount === 0 && pinnedSessions.length === 0 && <li className="chat-none">{t('chat.list.none')}</li>}
              </ul>
            )}
          </section>
        </section>
      </div>
    </nav>
  )
})

function AgentIcon({ agent }: { agent?: Agent }) {
  // Chief ("Anywhere") and platform Bots use the Quiet Cat Clan (body in ink + one subtle Morandi dot); vendor CLIs keep their marks.
  const brand = brandOfAgent(agent)
  if (brand === 'anywhere') return <span className="chat-agent-icon is-brand" aria-hidden><BotAvatar agent={agent} size={17} /></span>
  if (brand) return <span className="chat-agent-icon is-brand" aria-hidden><BrandIcon brand={brand} variant="color" size={16} /></span>
  if (isQuietCatAgent(agent)) return <span className="chat-agent-icon is-brand" aria-hidden><BotAvatar agent={agent} size={17} /></span>
  const Icon = agent?.kind === 'cli' ? Terminal : agent?.kind === 'external' ? Cpu : agent?.kind === 'server-bot' ? Server : Bot
  return <span className="chat-agent-icon" aria-hidden><Icon size={16} strokeWidth={1.65} /></span>
}

/** `BOT` marker: an agent that keeps exactly one permanent conversation (super | server-bot). */
function BotBadge() {
  const t = useT()
  return <span className="chat-bot-badge" role="img" aria-label={t('chat.bot.badge')} title={t('chat.bot.badge')}>BOT</span>
}

/** Session state as a single dot with an accessible label; idle sessions get an invisible spacer so titles align. */
function StateDot({ s }: { s: Session }) {
  const t = useT()
  const map = { waiting_user: ['waiting_user', 'chat.s.waiting'], running: ['working', 'chat.s.running'], queued: ['offline', 'chat.s.queued'] } as const
  const m = map[s.state as keyof typeof map]
  if (!m) return <span className="chat-dot-spacer" aria-hidden />
  return <span className="chat-sdot" role="img" aria-label={t(m[1])} title={t(m[1])}><Dot state={m[0]} /></span>
}

/* ---------------- resizable panes ---------------- */
const LAYOUT_KEY = 'aa.chat-layout.v1'
const viewPref = () => parseSidebarViewPref(localStorage.getItem('aa.chat-list-view.v1'))
const clampWidth = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))
const defaultInspectorWidth = (): number => (typeof window === 'undefined' ? 380 : Math.round(Math.min(400, Math.max(360, window.innerWidth * 0.3))))

/** Session list + right inspector widths: drag with pointer capture, paint through CSS vars (one rAF), persist on release. */
function usePaneWidths() {
  const [listW, setListW] = useState<number>(() => {
    try { const v = JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}'); return typeof v.listW === 'number' ? clampWidth(v.listW, 200, 420) : 224 } catch { return 224 }
  })
  const [inspectorW, setInspectorW] = useState<number>(() => {
    try { const v = JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}'); return typeof v.inspectorW === 'number' ? clampWidth(v.inspectorW, 300, 640) : defaultInspectorWidth() } catch { return defaultInspectorWidth() }
  })
  const widths = useRef({ list: listW, inspector: inspectorW })
  useEffect(() => { widths.current = { list: listW, inspector: inspectorW } }, [listW, inspectorW])
  useEffect(() => {
    document.documentElement.style.setProperty('--chat-list-w', listW + 'px')
    document.documentElement.style.setProperty('--cx-inspector-w', inspectorW + 'px')
  }, [listW, inspectorW])
  useEffect(() => {
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ listW, inspectorW })) } catch { /* storage blocked: the width still applies this session */ }
  }, [listW, inspectorW])
  const startDrag = useCallback((side: 'list' | 'inspector') => (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const handle = e.currentTarget
    const startX = e.clientX
    const base = side === 'list' ? widths.current.list : widths.current.inspector
    const min = side === 'list' ? 200 : 300
    const max = side === 'list' ? 420 : 640
    let next = base
    let frame = 0
    handle.setPointerCapture?.(e.pointerId)
    handle.classList.add('is-dragging')
    document.body.classList.add('is-pane-resizing')
    const apply = () => {
      frame = 0
      document.documentElement.style.setProperty(side === 'list' ? '--chat-list-w' : '--cx-inspector-w', next + 'px')
      if (side === 'list') widths.current.list = next
      else widths.current.inspector = next
    }
    const move = (ev: PointerEvent) => {
      const delta = side === 'list' ? ev.clientX - startX : startX - ev.clientX
      next = clampWidth(base + delta, min, max)
      if (frame === 0) frame = requestAnimationFrame(apply)
    }
    const end = () => {
      if (frame !== 0) { cancelAnimationFrame(frame); apply() }
      handle.classList.remove('is-dragging')
      document.body.classList.remove('is-pane-resizing')
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      setListW(widths.current.list)
      setInspectorW(widths.current.inspector)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }, [])
  return { listW, inspectorW, startListDrag: startDrag('list'), startInspectorDrag: startDrag('inspector') }
}

/* ---------------- conversation ---------------- */
function Conversation({ session, agent, allAgents, sessions, projects, base, runs, loading, phone, initialPendingSend, pendingOpen = false, abortSendAt, onTitle, onNew, onNewProjectSession, onOpenProjectSettings, onCwd, onRename, onSessionsChanged, onStopExternal, onResult, onForkMessage, onArchive, onResizeInspector, onStatusChange, onPhoneFilesChange, phoneOpenFilesSeq = 0, phoneOpenOptionsSeq = 0, go }: {
  session: Session; agent: Agent; allAgents: Agent[]; sessions: Session[]; projects: ProjectView[]; base: ChatMsg[]; runs: ReturnType<typeof useChatRuns>; loading: boolean; phone: boolean
  onNew: () => void; onNewProjectSession: (project: ProjectView) => void; onOpenProjectSettings: (project: ProjectView) => void; /** switch the session's working directory in place (PATCH /sessions/:id) */ onCwd: (cwd: string) => void
  onRename: (title: string) => void; onSessionsChanged: () => void
  onStopExternal: () => void; onResult: (id: string, text: string, on: boolean) => void; onForkMessage: (at?: number) => void; onArchive: () => void; go: PageProps['go']
  /** Drag handle for the right inspector width (kept on the desktop panes). */
  onResizeInspector?: (e: React.PointerEvent<HTMLDivElement>) => void
  /** Report live turn/decision state up to mobile navigation chrome. */
  onStatusChange?: (state: 'running' | 'waiting_user' | 'idle', workingMode?: WorkingMode) => void
  /** Report open file count up to mobile navigation chrome so users can reopen saved files anytime. */
  onPhoneFilesChange?: (sid: string, count: number) => void
  /** Incrementing trigger from PhoneConvBar to reopen the session's saved file preview modal. */
  phoneOpenFilesSeq?: number
  /** Incrementing trigger from Keeper Profile Sheet to open the low-frequency session options sheet on demand. */
  phoneOpenOptionsSeq?: number
; onTitle?: (title: string) => void
  /** Hand-over from the draft page: its first message is already "sent" optimistically. */ initialPendingSend?: PendingSend
  /** Draft session is still being created on the hub (`POST /sessions` in flight): skip premature `/snapshot` 404s. */ pendingOpen?: boolean
  /** The first-message delivery failed: drop the optimistic bubble/working header and return the text to the composer. */ abortSendAt?: number }) {
  const t = useT(); const lang = useLang()
  const { toast, online, devices } = useStore()
  const hub = useHub()
  const hk = hub ? hubKey(hub) : ''
  const agentDeviceOffline = agent.state === 'offline' || (!!agent.deviceId && devices.find((d) => d.id === agent.deviceId)?.state === 'offline')
  const deviceOnline = online && !agentDeviceOffline
  const tl = useTodoLaunch()
  const patchSession = useSessionPatch()
  const sid = session.id
  const botProject = useMemo(() => projects.find((p) => p.status !== 'archived' && p.botSessionId === session.id), [projects, session.id])
  const ownerProject = useMemo(
    () => (!botProject && session.projectId ? projects.find((p) => p.status !== 'archived' && p.id === session.projectId) : undefined),
    [botProject, projects, session.projectId],
  )
  const isAnywhereSession = agent.kind === 'super'
  const projectTranscriptEnv = useMemo(
    () => ({ projects, sessions, agents: allAgents, devices, botProject, ownerProject, isAnywhereSession, go }),
    [projects, sessions, allAgents, devices, botProject, ownerProject, isAnywhereSession, go],
  )
  // Composer takeover: which pending request the user folded away (null = expanded). A new request expands.
  const [foldedDecision, setFoldedDecision] = useState<string | null>(null)
  // Optimistic send: bubble + ticking "working" header appear the instant send is pressed, before the hub/device react.
  // `turnBase` + `priorTurns` identify the turn this send creates so its header borrows our send time continuously
  // without restarting, and `anchorNodeId` lets us detect the echoed user message synchronously (no 1-frame double bubble).
  const [sendMark, setSendMark] = useState<{
    text: string
    attachments?: UserAttachment[]
    at: number
    inputId?: string
    turnBase: number
    priorTurns: ReadonlySet<number>
    anchorNodeId: string | null
  } | undefined>(
    initialPendingSend
      ? { ...initialPendingSend, turnBase: 1, priorTurns: new Set<number>(), anchorNodeId: null }
      : undefined,
  )
  useEffect(() => { if (abortSendAt) setSendMark(undefined) }, [abortSendAt])
  const [replyTo, setReplyTo] = useState<{ id: string; text: string } | null>(null)
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameText, setRenameText] = useState('')
  const liveOn = useLiveMode()
  const ls = useLiveSession(liveOn ? sid : undefined, { pendingOpen })
  const events = liveOn ? ls.events : runs.data.events[sid]
  // Live sessions consume the incrementally folded, reference-stable `Transcript` straight from `sessionStore`
  // (0ms switch, zero O(N) full re-fold per 33ms streaming delta).
  const tr = useMemo(
    () => (liveOn && base.length === 0 && ls.transcript ? ls.transcript : foldEvents([...chatToEvents(base), ...(events ?? [])])),
    [liveOn, base, ls.transcript, events],
  )
  /** Highest turn number seen (turns is a sparse Record keyed by turn number, not an array). */
  const lastTurnNumber = useMemo(() => Math.max(0, ...Object.keys(tr.turns).map((k) => Number(k))), [tr.turns])
  // Right-hand inspector (contract §2): unified Orca 5-tab sidebar for all sessions (including Project Bots).
  // For a Project Bot whose runtime lives on a different host than the project's bound device, resolve files
  // against the project's bound device/rootPath while still keying open files and subagents by this session (`sid`).
  const projectDevice = botProject ? devices.find((d) => d.id === botProject.deviceId) : undefined
  const sessionDevice = agent.deviceId ? devices.find((d) => d.id === agent.deviceId) : undefined
  const inspectorFileOnline = botProject
    ? online && (projectDevice ? projectDevice.state !== 'offline' : botProject.deviceOnline !== false)
    : (deviceOnline || (sessionDevice !== undefined && online && sessionDevice.state !== 'offline'))
  const projectFileSessionId = useMemo(() => {
    if (!botProject || !botProject.deviceId || botProject.deviceId === agent.deviceId) return sid
    const agentById = new Map(allAgents.map((a) => [a.id, a]))
    const child = sessions.find((s) =>
      s.id !== sid
      && s.projectId === botProject.id
      && s.state !== 'archived'
      && (agentById.get(s.agentId)?.deviceId === botProject.deviceId || s.agentId.startsWith(`${botProject.deviceId}:`)),
    )
    return child?.id ?? sid
  }, [botProject, agent.deviceId, allAgents, sessions, sid])
  const inspectorCwd = botProject?.rootPath || (ls.meta ?? ls.pendingMeta)?.cwd || session.cwd
  const inspector = useInspector({
    sessionId: sid,
    fileSessionId: projectFileSessionId,
    fileDeviceOnline: inspectorFileOnline,
    events: events ?? [],
    enabled: !phone,
    deviceOnline,
    cwd: inspectorCwd,
  })
  // Legacy Chief-started sessions did not store delivery provenance: label their first user message as the Chief's kickoff.
  const viewNodes = useMemo(() => markChiefKickoff(tr.nodes, session.startedBy), [tr.nodes, session.startedBy])
  // Detect the echoed user message synchronously during render (never a post-paint effect) so the optimistic bubble
  // hands over to the real `<UserMsg>` in the exact same commit — zero 1-frame double bubble flash.
  const echoed = useMemo(() => {
    if (!sendMark) return false
    const needle = sendMark.text.trim()
    const hasAtt = (sendMark.attachments?.length ?? 0) > 0
    let startIdx = 0
    if (sendMark.anchorNodeId !== null) {
      const idx = viewNodes.findIndex((n) => n.id === sendMark.anchorNodeId)
      if (idx >= 0) startIdx = idx + 1
    }
    for (let i = startIdx; i < viewNodes.length; i++) {
      const n = viewNodes[i]!
      if (n.k !== 'user' || n.from !== 'you') continue
      if (sendMark.inputId && n.id === sendMark.inputId) return true
      const textMatch = n.text.trim() === needle && (!hasAtt || (n.attachments?.length ?? 0) > 0)
      if (!textMatch) continue
      if (startIdx > 0 || sendMark.anchorNodeId === null || n.at >= sendMark.at - 60_000) return true
    }
    return false
  }, [sendMark, viewNodes])
  // Revoke optimistic `blob:` URLs once the real user message has echoed into the transcript, or on unmount.
  const revokedMarkAtRef = useRef<number | null>(null)
  const latestSendMarkRef = useRef(sendMark)
  latestSendMarkRef.current = sendMark
  useEffect(() => {
    if (!liveOn || !echoed || !sendMark?.attachments?.length) return
    if (revokedMarkAtRef.current === sendMark.at) return
    revokedMarkAtRef.current = sendMark.at
    if (typeof URL.revokeObjectURL !== 'function') return
    for (const a of sendMark.attachments) {
      if (a.preview?.startsWith('blob:')) URL.revokeObjectURL(a.preview)
    }
  }, [liveOn, echoed, sendMark])
  useEffect(() => () => {
    const cur = latestSendMarkRef.current
    if (!liveOn || !cur?.attachments?.length || revokedMarkAtRef.current === cur.at) return
    revokedMarkAtRef.current = cur.at
    if (typeof URL.revokeObjectURL !== 'function') return
    for (const a of cur.attachments) {
      if (a.preview?.startsWith('blob:')) URL.revokeObjectURL(a.preview)
    }
  }, [liveOn])
  // Resolve the turn number created by this send: prefer `turnBase`, falling back to any new turn not in `priorTurns`
  // (covers engine restarts / non-contiguous turn numbering without spawning a duplicate running header).
  const matchedTurn = useMemo(() => {
    if (!sendMark) return undefined
    if (tr.turns[sendMark.turnBase] !== undefined) return sendMark.turnBase
    let candidate: number | undefined
    for (const k of Object.keys(tr.turns)) {
      const num = Number(k)
      if (!Number.isFinite(num) || sendMark.priorTurns.has(num)) continue
      if (candidate === undefined || num > candidate) candidate = num
    }
    return candidate ?? sendMark.turnBase
  }, [sendMark, tr.turns])
  // Safety net: a send that never reaches the hub (and never starts a turn) must not tick forever.
  useEffect(() => {
    if (!sendMark || (matchedTurn !== undefined && tr.turns[matchedTurn] !== undefined)) return
    const id = window.setTimeout(() => setSendMark((cur) => (cur && cur.at === sendMark.at ? undefined : cur)), 60_000)
    return () => window.clearTimeout(id)
  }, [sendMark, matchedTurn, tr.turns])
  // Live truth first: the sessions LIST can be up to a poll interval stale, so `session.state` here would keep the composer
  // saying "running, messages will queue" for up to ~12s after a turn had already ended. The mux `meta` frame is per-event.
  const liveState = liveOn ? (ls.meta?.state ?? session.state) : session.state
  const running = liveOn ? liveState === 'running' || tr.state === 'running' : runs.live.includes(sid)
  const liveWorkingMode = liveOn
    ? (ls.meta ? ls.meta.workingMode : (tr.workingMode ?? session.workingMode))
    : tr.workingMode
  const isMonitoring = liveWorkingMode === 'monitoring'
  const liveBackgroundTasks = useMemo(
    () => (liveOn
      ? (ls.meta ? (ls.meta.backgroundTasks ?? []) : (tr.backgroundTasks ?? session.backgroundTasks ?? []))
      : (tr.backgroundTasks ?? [])),
    [liveOn, ls.meta, tr.backgroundTasks, session.backgroundTasks],
  )
  const activeTurnYielded = useMemo(() => {
    const entries = Object.values(tr.turns)
    for (let i = entries.length - 1; i >= 0; i--) {
      const tm = entries[i]
      if (tm && tm.endedAt === undefined) return tm.monitoring === true
    }
    return false
  }, [tr.turns])
  const isWaitingBgTasks = running && (isMonitoring || activeTurnYielded)
  // One timer from the send press: the turn this send created starts its header at `sendMark.at` instead of the later
  // `turn_started` timestamp (engine boot time is part of what the user is waiting for). The provisional header below stays
  // on screen in the exact same slot until the turn ends and the completed header takes over.
  const displayTurns = useMemo(() => {
    const t = sendMark && matchedTurn !== undefined ? tr.turns[matchedTurn] : undefined
    if (!sendMark || matchedTurn === undefined || !t || t.startedAt <= sendMark.at) return tr.turns
    return { ...tr.turns, [matchedTurn]: { ...t, startedAt: sendMark.at } }
  }, [tr.turns, sendMark, matchedTurn])
  const sendTurn = sendMark && matchedTurn !== undefined ? tr.turns[matchedTurn] : undefined
  const workDone = sendTurn?.endedAt !== undefined
  const showPendingHeader = liveOn && sendMark !== undefined && !workDone
  const showPendingBubble = liveOn && sendMark !== undefined && !echoed
  // Memoized so every streaming delta does not create a fresh object identity.
  const pendingForTranscript = useMemo(
    () => (sendMark && (showPendingHeader || showPendingBubble)
      ? { text: sendMark.text, ...(sendMark.attachments?.length ? { attachments: sendMark.attachments } : {}), at: sendMark.at, showHeader: showPendingHeader, showBubble: showPendingBubble }
      : undefined),
    [sendMark, showPendingHeader, showPendingBubble],
  )
  const extBusy = !running && liveState === 'running' && !isBot(agent)
  const cli = agent.kind === 'cli' || agent.kind === 'device-bot'
  const bareAgentId = (session.agentId.split(':').pop() ?? '').toLowerCase()
  const supportsLiveSteer = agent.delivery?.interrupt !== undefined
    ? agent.delivery.interrupt
    : agent.steer !== undefined
      ? agent.steer
      : (bareAgentId === 'claude' || bareAgentId === 'codex')
  const isBusy = running || extBusy || showPendingHeader
  // While monitoring background tasks, the foreground model is yielded and ready for immediate human input (`when: 'now'`).
  const foregroundBusy = (running && !isMonitoring) || extBusy || showPendingHeader
  const effectiveMeta = ls.meta ?? ls.pendingMeta
  const sessionCwd = effectiveMeta?.cwd ?? session.cwd
  const sessionCmds = useSessionCommands(liveOn ? sid : undefined, { enabled: liveOn && deviceOnline && !pendingOpen, hubKey: hk || undefined })
  const agentCmds = useAgentCommands(
    liveOn && agent.deviceId && deviceOnline && !(effectiveMeta?.commands?.length || sessionCmds.data?.commands?.length) ? agent.id : undefined,
    agent.deviceId,
    sessionCwd && !sessionCwd.startsWith('~') ? sessionCwd : undefined,
  )
  const liveCommands = pickNonEmptyList(effectiveMeta?.commands, sessionCmds.data?.commands, session.commands, agentCmds.data?.commands)
  const liveModes = pickNonEmptyList(effectiveMeta?.availableModes, sessionCmds.data?.modes, session.availableModes, agentCmds.data?.modes)
  const liveModeId = resolveEffectiveModeId(effectiveMeta, sessionCmds.data?.modeId, session.modeId)
  const livePlanMode = effectiveMeta?.planMode !== undefined
    ? effectiveMeta.planMode
    : (effectiveMeta?.modeId !== undefined
        ? effectiveMeta.modeId === 'plan'
        : (sessionCmds.data?.planMode ?? session.planMode ?? (liveModeId === 'plan')))
  const supportsPlan = liveOn
    ? Boolean(
        livePlanMode
        || agent.planMode === true
        || liveCommands.some((c) => c.name === 'plan' || c.modeAction === 'plan')
        || liveModes.some((m) => m.id === 'plan'),
      )
    : agent.kind === 'cli' || agent.kind === 'device-bot'
  const canLiveCompact = (agent.compact === true || liveCommands.some((c) => c.name === 'compact' || c.modeAction === 'compact')) && !isBusy
  const queue = liveOn
    ? (ls.queue?.items ?? []).map((item) => {
        const origin = item.origin
        const cancellable = item.cancellable !== undefined
          ? item.cancellable
          : (origin === undefined || origin.kind === 'user')
        return {
          id: item.inputId,
          text: item.preview?.trim() || '…',
          at: item.enqueuedAt ?? Date.now(),
          ...(origin ? { origin } : {}),
          cancellable,
        }
      })
    : runs.data.queue[sid] ?? []
  const prefs = runs.data.prefs[sid] ?? runs.data.agentPrefs[agent.id] ?? defaultPrefs(!!session.writes)
  const runtimeInfo = useMemo(() => {
    for (let i = tr.nodes.length - 1; i >= 0; i--) {
      const n = tr.nodes[i]!
      if (n.k === 'info' && n.model) return n
    }
    return undefined
  }, [tr.nodes])
  const actualModel = runtimeInfo?.k==='info'&&runtimeInfo.model ? runtimeInfo.model : agent.model
  const draft = runs.data.drafts[sid] ?? { text: '', attachments: [] }
  const todos = tl.todosOf(sid)
  // A Bot (super | server-bot) runs on the platform runtime, not a CLI: permission tiers, the workspace directory and
  // "read-only" do not apply to it — it still switches model/effort through the same catalogue (§6.4).
  const isBotAgent = isBot(agent)
  const engine = !cli ? PLATFORM_ENGINE : ENGINES.find((e) => agent.name.toLowerCase().includes(e.command.split(' ')[0]) || e.models.some((m) => m.id === agent.model)) ?? ENGINES[0]
  // Live model / effort: the device catalogue is the only source of options; the session meta is the current truth.
  const catalog = useAgentCatalog(liveOn && agent.deviceId && deviceOnline ? agent.id : undefined, agent.deviceId)
  const liveModelValue = effectiveMeta?.model ?? session.model ?? (runtimeInfo?.k === 'info' ? runtimeInfo.model : undefined)
  const liveEffortValue = effectiveMeta?.effort ?? session.effort ?? (runtimeInfo?.k === 'info' ? runtimeInfo.effort : undefined)
  const catalogWindow = liveOn ? modelOf(catalog.data, liveModelValue)?.contextWindow : undefined
  const window_ = catalogWindow ?? engine.models.find((m) => m.id === (prefs.model ?? engine.models[0].id))?.window ?? 200_000
  const hasRealUsage = tr.usage?.used !== undefined && (tr.usage.window ?? window_) > 0
  const estimatedUsageTokens = useMemo(() => (hasRealUsage || !cli ? 0 : estimateTokens(tr.nodes)), [hasRealUsage, cli, tr.nodes])
  const usage = useMemo(
    () => (hasRealUsage
      ? { used: tr.usage!.used!, window: tr.usage!.window ?? window_, real: true }
      : cli ? { used: estimatedUsageTokens, window: window_, real: false } : undefined),
    [hasRealUsage, tr.usage, window_, cli, estimatedUsageTokens],
  )
  const catalogNote = !deviceOnline ? t('pick.offline') : catalog.loading ? t('cx.model.loading') : catalog.error ? errText(t, catalog.error.code) : catalog.data && !catalog.data.canSwitch ? t('cx.model.nextSession') : undefined
  const configureSession = (patch: { model?: string; effort?: string; modeId?: string }) => {
    if ((patch.model !== undefined || patch.effort !== undefined) && catalog.data && !catalog.data.canSwitch) {
      if (agent.deviceId) {
        const target = patch.model !== undefined ? catalog.data.models.find((m) => m.id === patch.model) : undefined
        const dropStaleEffort = patch.model !== undefined && patch.effort === undefined && Boolean(liveEffortValue)
          && Boolean(target) && (!target!.efforts?.length || !target!.efforts.some((e) => e.id === liveEffortValue))
        void patchAgentPreferences(agent.id, agent.deviceId, {
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.effort !== undefined ? { effort: patch.effort } : (dropStaleEffort ? { effort: null } : {})),
        }).catch(() => undefined)
      }
      toast(t('cx.model.nextSession'))
      return
    }
    const targetModel = patch.model !== undefined ? catalog.data?.models.find((m) => m.id === patch.model) : undefined
    const dropStaleEffort = patch.model !== undefined && patch.effort === undefined && Boolean(liveEffortValue)
      && Boolean(targetModel) && (!targetModel!.efforts?.length || !targetModel!.efforts.some((e) => e.id === liveEffortValue))
    const body = {
      ...patch,
      ...(dropStaleEffort ? { effort: null } : {}),
      ...(patch.modeId !== undefined ? { planMode: patch.modeId === 'plan' } : {}),
    }
    void patchSession(sid, body)
      .then(() => { if (patch.model !== undefined || patch.effort !== undefined) void catalog.refresh(); onSessionsChanged() })
      .catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }))
  }
  const togglePlan = (next: boolean) => {
    if (!liveOn) { runs.setPrefs(sid, !!session.writes, { plan: next }, agent.id); return }
    if (!online) { toast(t('chat.netOffline', { name: agent.name }), { tone: 'danger' }); return }
    if (agentDeviceOffline) { toast(errText(t, 'E_DEVICE_OFFLINE'), { tone: 'danger' }); return }
    void patchSession(sid, { planMode: next, ...(!next && liveModeId === 'plan' ? { modeId: null } : {}) })
      .then(() => onSessionsChanged())
      .catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }))
  }
  const offline = agentDeviceOffline
  // The workspace control reads and writes the AGENT's device only: no device / offline / a running turn keeps it disabled,
  // and the trigger explains why instead of silently doing nothing.
  const workspaceDisabled = running || offline || !online || !agent.deviceId
  const workspaceReason = !agent.deviceId ? t('chat.workspace.noDevice') : offline || !online ? t('chat.workspace.offline') : running ? t('chat.workspace.busy') : undefined
  const liveConn = liveOn ? ls.conn : undefined
  const liveLastLiveAt = liveOn ? ls.lastLiveAt : null
  // Right after a send: our bubble is on screen but the engine has not started a turn yet (Codex opens its app-server /
  // thread first). Skip while the inline pending working header is already visible so the composer doesn't bounce.
  const lastNode = tr.nodes.at(-1)
  const awaitingStart = liveOn && !running && !offline && !showPendingHeader && lastNode?.k === 'user' && lastNode.from === 'you'
    && !tr.nodes.some((n) => n.k === 'assistant' || n.k === 'tool' || n.k === 'thought' || n.k === 'plan')
  const roReason = !isBotAgent && cli && offline ? t('cx.ro.offline', { name: agent.name }) : ''
  const showOfflineDock = Boolean(roReason && !running)
  const notes = [
    !online ? t('chat.netOffline', { name: agent.name }) : (offline && !showOfflineDock) ? t(liveOn ? 'live.chat.offline' : 'chat.offlineQueue', { name: agent.name }) : extBusy ? t('chat.runningQueue') : awaitingStart ? t('chat.waitingStart', { name: agent.name }) : '',
  ].filter(Boolean)
  const sendDisabled = !online || showOfflineDock
  const sendDisabledReason = !online ? t('chat.netOffline', { name: agent.name }) : (showOfflineDock ? roReason : undefined)
  const liveUi = (rid: string) => dockUi(t, ls.answers.stateOf(rid), () => { void ls.answers.recheck(rid) })
  // ONE pending queue for the session: fold-order requests (question, approval, unknown) merged with the
  // late-join snapshot (`pendingRequestDetails`) and de-duplicated by request id. Agent kind never branches here.
  const pending = useMemo<DecisionItem[]>(() => {
    const items: DecisionItem[] = []
    for (const n of tr.nodes) {
      if (n.k === 'question' && !n.answers && !n.declined && !n.expired) items.push({ kind: 'question', id: n.id, at: n.at, node: n })
      else if (n.k === 'approval' && n.state === 'pending') {
        if (n.requestKind === 'unknown') items.push({ kind: 'unknown', id: n.id, at: n.at })
        else items.push({ kind: 'approval', id: n.id, at: n.at, node: n })
      }
    }
    // Snapshot entries the fold has no node for (raised before this client joined) join the same queue.
    const known = new Set(tr.nodes.flatMap((n) => (n.k === 'approval' || n.k === 'question' ? [n.id] : [])))
    for (const card of liveOn ? pendingCards(ls.pending, known) : []) {
      if (card.kind === 'approval') {
        items.push({ kind: 'approval', id: card.id, at: 0, node: { k: 'approval', id: card.id, action: card.action ?? '', detail: card.detail, options: card.options.filter((o): o is { id: string; kind: 'allow_once' | 'allow_always' | 'deny'; name: string } => o.kind === 'allow_once' || o.kind === 'allow_always' || o.kind === 'deny'), state: 'pending', at: 0, turn: 0 } })
      } else if (card.kind === 'question') {
        items.push({ kind: 'question', id: card.id, at: 0, node: { k: 'question', id: card.id, questions: card.questions, ...(card.persistent ? { persistent: true } : {}), at: 0, turn: 0 } })
      } else {
        items.push({ kind: 'unknown', id: card.id, at: 0 })
      }
    }
    return orderPending(items)
  }, [tr.nodes, liveOn, ls.pending])
  const decisionHandlers: DecisionHandlers = liveOn
    ? {
      // Requests the web cannot answer keep the composer usable; "Check again" re-reads the hub's snapshot.
      ui: (rid) => {
        const base = liveUi(rid)
        const item = pending.find((p) => p.id === rid)
        if (item?.kind !== 'unknown') return base
        return { ...base, busy: false, recheck: { label: t('live.answer.recheck'), busy: ls.answers.stateOf(rid).phase === 'rechecking', onClick: () => { void ls.answers.recheck(rid) } } }
      },
      decide: (node, d, optionId, message) => { void ls.answers.submit(node.id, { decision: d, ...(optionId ? { optionId } : {}), ...(message ? { message } : {}) }) },
      answer: (node, _labels, ids) => { void ls.answers.submit(node.id, { answers: ids }) },
      declineQuestion: (node) => { void ls.answers.submit(node.id, { decision: 'deny' }) },
    }
    : {
      decide: (node, d, _optionId, message) => { runs.answerApproval(sid, node.id, d); if (message) runs.send(sid, message) },
      answer: (node, labels) => runs.answerQuestion(sid, node.id, labels),
      declineQuestion: (node) => runs.declineQuestion(sid, node.id),
    }
  // Folded state is per current request: answering it reveals the next one expanded.
  const decisionHead = pending[0]?.id
  useEffect(() => {
    if (!onStatusChange) return
    onStatusChange(pending.length > 0 ? 'waiting_user' : isBusy ? 'running' : 'idle', liveWorkingMode)
  }, [onStatusChange, pending.length, isBusy, liveWorkingMode])
  // Phone: the decision starts folded into a banner (tap → bottom sheet); desktop starts expanded in the composer seat.
  const folded = decisionHead !== undefined && (phone ? foldedDecision !== 'open:' + decisionHead : foldedDecision === decisionHead)

  const send = (text: string, attachments: UserAttachment[], when?: 'now' | 'after_turn' | 'interrupt', opts?: LiveSendOptions) => {
    const quote = replyTo ? `> ${replyTo.text.trim().split('\n').map((line) => line).join('\n> ')}\n\n` : ''
    const wireAttachments = liveOn ? toWireAttachments(attachments) : []
    const body = liveOn ? (quote + text).trim() : quote + (text || attachments.map((a) => a.name).join(', '))
    if (liveOn && !body && wireAttachments.length === 0) return
    if (replyTo) setReplyTo(null)
    // Demo: the agent names an untitled session from its first message (mocked). Live: the hub owns titles — refresh the list
    // after the first message so the auto/engine title shows up.
    if (!liveOn && isUntitled(session.title)) onTitle?.(body.replace(/\s+/g, ' ').trim().slice(0, 28))
    if (liveOn) {
      const sentAt = Date.now()
      const inputId = crypto.randomUUID()
      const effectiveWhen = when ?? (foregroundBusy ? 'after_turn' : 'now')
      const markOptimistic = !foregroundBusy && !showPendingHeader && effectiveWhen !== 'after_turn'
      if (markOptimistic) {
        // Paint the bubble + "working" header now; the mark lives until the created turn ends, so the
        // indicator and its timer never blank/restart across engine boot, message echo and first tool call.
        const priorTurns = new Set<number>()
        for (const k of Object.keys(tr.turns)) {
          const num = Number(k)
          if (Number.isFinite(num)) priorTurns.add(num)
        }
        setSendMark({
          text: body,
          ...(attachments.length ? { attachments } : {}),
          at: sentAt,
          inputId,
          turnBase: lastTurnNumber + 1,
          priorTurns,
          anchorNodeId: viewNodes.at(-1)?.id ?? null,
        })
      }
      const restoreDraftOnFail = () => {
        runs.restoreDraftIfEmpty(sid, { text: body || text, attachments })
      }
      ls.send(body, effectiveWhen, wireAttachments.length ? wireAttachments : undefined, inputId, opts).then((r) => {
        if (r.stopAndSent) {
          if (markOptimistic) setSendMark((cur) => (cur?.at === sentAt ? undefined : cur))
          toast(t('cx.delivery.stopAndSentToast'))
        } else if (r.landed === 'queue') {
          if (markOptimistic) setSendMark((cur) => (cur?.at === sentAt ? undefined : cur))
          toast(t('chat.queued.toast'))
        } else if (r.landed === 'rejected') {
          restoreDraftOnFail()
          if (markOptimistic) setSendMark((cur) => (cur?.at === sentAt ? undefined : cur))
          toast(t('live.chat.rejected', { reason: r.reason ?? r.code ?? '' }), { tone: 'danger' })
        }
        onSessionsChanged()
      })
        .catch((e) => {
          restoreDraftOnFail()
          if (markOptimistic) setSendMark((cur) => (cur?.at === sentAt ? undefined : cur))
          toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })
        })
      return
    }
    if ((opts?.stopAndSend || when === 'interrupt') && running) runs.stop(sid)
    if (runs.send(sid, body, attachments.length ? attachments : undefined) === 'queued') toast(t('chat.queued.toast'))
  }
  const executeCommand = async (command: string, args: string, attachments: UserAttachment[], rawText?: string) => {
    const lower = command.replace(/^\/+/, '').trim().toLowerCase()
    const matched = findMatchingSlashCommand(liveCommands, command)
    if (!liveOn) {
      if (lower === 'plan') { runs.setPrefs(sid, !!session.writes, { plan: !prefs.plan }, agent.id); return }
      if (isCompactSlashCommand(command, matched)) { if (canLiveCompact) runs.compact(sid); return }
      toast(t('cx.cmd.unknown', { command: '/' + command }), { tone: 'danger' })
      return
    }
    if (!online) { toast(t('chat.netOffline', { name: agent.name }), { tone: 'danger' }); return }
    if (agentDeviceOffline) { toast(errText(t, 'E_DEVICE_OFFLINE'), { tone: 'danger' }); return }
    if (isCompactSlashCommand(command, matched) && isBusy) {
      toast(t('cx.compact.busyUnavailable'), { tone: 'danger' })
      return
    }
    const wireAttachments = attachments.length ? toWireAttachments(attachments) : []
    try {
      const res = await executeSessionCommand(sid, {
        command: matched?.name.replace(/^\/+/, '') ?? command.replace(/^\/+/, ''),
        ...(args ? { args } : {}),
        ...(wireAttachments.length ? { attachments: wireAttachments } : {}),
      })
      if (res.handled === false) {
        send(rawText ?? (args ? `/${command} ${args}` : `/${command}`), attachments)
        return
      }
      if (hk && (res.planMode !== undefined || res.modeId !== undefined)) {
        storePatchMeta(hk, sid, {
          ...(res.planMode !== undefined ? { planMode: res.planMode } : {}),
          ...(res.modeId !== undefined ? { modeId: res.modeId } : {}),
        })
      }
      if (!res.ok) {
        toast(res.error || t('cx.cmd.failed', { command: '/' + command }), { tone: 'danger' })
      } else if (res.output) {
        toast(res.output, { tone: 'ok' })
      }
      onSessionsChanged()
    } catch (e) {
      toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK', isApiError(e) ? e.details : undefined), { tone: 'danger' })
    }
  }
  const stop = () => {
    if (liveOn) {
      void ls.stop(false, isMonitoring || liveBackgroundTasks.length > 0).catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }))
    } else if (running) runs.stop(sid)
    else if (extBusy) onStopExternal()
  }
  const endBgWait = () => {
    if (liveOn) {
      // Omitting `stopBackgroundTasks` stops finite waiting tasks and settles the held turn as aborted
      // while leaving unrelated persistent monitors intact; if only persistent tasks exist, stop all.
      const hasFinite = liveBackgroundTasks.some((task) => task.persistent !== true)
      void ls.stop(false, hasFinite ? undefined : true).catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }))
    } else {
      stop()
    }
  }
  const stopBgTask = useCallback(async (taskId: string) => {
    if (!liveOn) return
    try {
      const res = await ls.stopTask(taskId)
      if (!res.stopped) toast(t('cx.bg.stopFailed'), { tone: 'danger' })
      onSessionsChanged()
    } catch (e) {
      toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })
    }
  }, [liveOn, ls, onSessionsChanged, t, toast])
  const editQueuedItem = (id: string, text: string) => {
    const target = queue.find((x) => x.id === id)
    if (target && !isQueuedItemCancellable(target)) return
    const trimmed = text.trim()
    if (!trimmed) return
    if (liveOn) {
      void ls.editQueued(id, trimmed).catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK', isApiError(e) ? e.details : undefined), { tone: 'danger' }))
    } else {
      runs.setQueue(sid, (q) => q.map((x) => (x.id === id ? { ...x, text: trimmed } : x)))
    }
  }
  const removeQueuedItem = (id: string) => {
    const target = queue.find((x) => x.id === id)
    if (target && !isQueuedItemCancellable(target)) return
    if (liveOn) {
      void ls.withdrawQueued(id).catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK', isApiError(e) ? e.details : undefined), { tone: 'danger' }))
    } else {
      runs.setQueue(sid, (q) => q.filter((x) => x.id !== id))
    }
  }
  const steerQueuedItem = (id: string) => {
    const target = queue.find((x) => x.id === id)
    if (target && !isQueuedItemCancellable(target)) return
    if (liveOn) {
      void ls.steerQueued(id)
        .then((r) => {
          if (r?.stopAndSent) toast(t('cx.delivery.stopAndSentToast'))
        })
        .catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK', isApiError(e) ? e.details : undefined), { tone: 'danger' }))
    } else if (!runs.steer(sid, id)) {
      toast(t('cx.queue.noSteer'))
    }
  }

  const composer = (
      <Composer name={isBotAgent ? agent.name : sessionTitle(session.title, t)} agentLabel={agent.name} cli={cli} engineId={engine.id} sessionId={sid} liveUpload={liveOn} draft={draft} onDraft={(d) => runs.setDraft(sid, d)} prefs={prefs}
        // Live sessions use each agent's native permission/mode catalog (Claude, Codex, DSH/Super Agent, ACP) instead of a hardcoded 3-tier selector.
        // `permission` only renders when the agent advertised no native modes; it then shows tier + the native mode in use.
        runtime={liveOn ? { model: liveModelValue ?? agent.model, permission: cli ? permissionLabel(permissionView({ engine: permissionEngineOf(agent), tier: effectiveMeta?.permissionMode ?? session.permissionMode, modeId: liveModeId, planMode: livePlanMode }), t) : '', hint: t('cx.model.current') } : undefined}
        catalog={liveOn && catalog.data ? { ...catalog.data, model: liveModelValue ?? catalog.data.model, effort: liveEffortValue ?? catalog.data.effort, loading: catalog.loading } : undefined}
        catalogNote={catalogNote} onConfigure={configureSession}
        onPrefs={(p) => runs.setPrefs(sid, !!session.writes, p, agent.id)} busy={foregroundBusy} monitoring={isMonitoring || liveBackgroundTasks.length > 0} canSteer={foregroundBusy && cli && (!liveOn || supportsLiveSteer)} canCompact={liveOn ? canLiveCompact : true} disabled={sendDisabled} disabledReason={sendDisabledReason} notes={notes}
        onSend={send} onStop={stop} onCommand={(c) => { if (c === 'compact') { if (!liveOn) runs.compact(sid); else if (canLiveCompact) void executeCommand('compact', '', []) } else if (c === 'stop') stop(); else if (c === 'new') onNew() }} usage={usage}
        commands={liveOn ? liveCommands : undefined}
        modes={liveOn ? liveModes : undefined}
        planMode={liveOn ? livePlanMode : undefined}
        modeId={liveOn ? liveModeId : undefined}
        permissionTier={liveOn ? (effectiveMeta?.permissionMode ?? session.permissionMode) : undefined}
        permissionEngine={liveOn ? permissionEngineOf(agent) : undefined}
        supportsPlan={supportsPlan}
        includeDocsSkills={!liveOn || isBotAgent}
        onTogglePlan={togglePlan}
        onExecuteCommand={executeCommand}
        allowNew={!isBotAgent}
        hidePhoneOptions={phone && isBotAgent}
        openOptionsSeq={phoneOpenOptionsSeq}
        footerControls={liveOn && !isBotAgent ? <WorkspaceControl deviceId={agent.deviceId ?? undefined} cwd={effectiveMeta?.cwd ?? session.cwd}
          disabled={workspaceDisabled} disabledReason={workspaceReason}
          lockedProject={ownerProject ? { name: ownerProject.name, rootPath: ownerProject.rootPath, deviceId: ownerProject.deviceId } : undefined}
          // Switch the working directory *in place* (PATCH cwd); a new session is never created from here.
          onChange={(cwd) => onCwd(cwd)} /> : (liveOn && isBotAgent && isMcpEligibleBot({ id: mcpWireAgentId(agent), kind: agent.kind, name: agent.name }) ? <ChatMcpAppsTrigger agentId={mcpWireAgentId(agent)} agentName={agent.name} go={go} /> : undefined)}
        attachDisabled={!online ? t('chat.netOffline', { name: agent.name }) : (liveOn && offline ? t('live.chat.offline', { name: agent.name }) : undefined)} quote={replyTo ? { text: replyTo.text, id: replyTo.id, onClear: () => setReplyTo(null) } : undefined} />
  )
  const handleLoadOlder = useCallback(() => { void ls.loadOlder() }, [ls.loadOlder])
  const effectiveCwd = botProject?.rootPath || effectiveMeta?.cwd || session.cwd
  const hasFileSidebar = inspector.wide && !phone
  const hasBrowserSidebar = hasFileSidebar && browserAvailable()
  const [modalFileOpen, setModalFileOpenState] = useState<boolean>(() =>
    !hasFileSidebar && readSessionInspectorUi(inspector.cacheKey).mobileFileOpen === true,
  )
  const setModalFileOpen = useCallback((next: boolean) => {
    setModalFileOpenState(next)
    patchSessionInspectorUi(inspector.cacheKey, { mobileFileOpen: next })
  }, [inspector.cacheKey])
  useEffect(() => {
    if (hasFileSidebar) {
      setModalFileOpenState(false)
      return
    }
    setModalFileOpenState(readSessionInspectorUi(inspector.cacheKey).mobileFileOpen === true)
  }, [sid, hasFileSidebar, inspector.cacheKey])
  useEffect(() => {
    if (modalFileOpen && inspector.files.length === 0) setModalFileOpenState(false)
  }, [modalFileOpen, inspector.files.length])
  const lastPhoneOpenFilesSeqRef = useRef(phoneOpenFilesSeq)
  useEffect(() => {
    if (phoneOpenFilesSeq <= lastPhoneOpenFilesSeqRef.current) return
    lastPhoneOpenFilesSeqRef.current = phoneOpenFilesSeq
    if (inspector.files.length === 0) return
    if (!inspector.activePath) {
      inspector.setActiveFile(openFileKey(inspector.files[inspector.files.length - 1]!))
    }
    setModalFileOpen(true)
  }, [phoneOpenFilesSeq, inspector, setModalFileOpen])
  useEffect(() => {
    onPhoneFilesChange?.(sid, inspector.files.length)
  }, [onPhoneFilesChange, sid, inspector.files.length])
  const handleOpenChatFile = useCallback((req: FileOpenRequest) => {
    inspector.openFile(req)
    if (!hasFileSidebar) setModalFileOpen(true)
  }, [inspector.openFile, hasFileSidebar, setModalFileOpen])
  const modalActiveFile = !hasFileSidebar && modalFileOpen && inspector.activePath
    ? inspector.files.find((f) => openFileKey(f) === inspector.activePath)
    : undefined
  const effectiveConn = !online && liveConn === 'live' ? 'offline' : liveConn
  return (
    <>
    <WindowBarContent slot="tools">
      {effectiveConn && effectiveConn !== 'live' && <ConnBadge state={effectiveConn} lastLiveAt={liveLastLiveAt ?? undefined} onRetry={() => ls.retry()} />}
    </WindowBarContent>
    <WindowBarContent slot="panel">
      {inspector.wide && <IconButton className="strip-action" size={18} icon={PanelRight} label={t('insp.toggle')}
        aria-expanded={inspector.visible} aria-pressed={inspector.visible} onClick={inspector.togglePanel} />}
    </WindowBarContent>
    <section
      className={cx('chat-conv', inspector.expanded && 'is-hidden-by-inspector')}
      hidden={inspector.expanded}
      aria-hidden={inspector.expanded || undefined}
      inert={inspector.expanded}
      aria-label={t('chat.conv.label', { name: isBotAgent ? agent.name : sessionTitle(session.title, t) })}
    >
      {phone && effectiveConn && effectiveConn !== 'live' && effectiveConn !== 'connecting' && (
        <div className="ph-conn-strip">
          <ConnBadge state={effectiveConn} lastLiveAt={liveLastLiveAt ?? undefined} onRetry={() => ls.retry()} />
        </div>
      )}
      {!phone && (botProject || ownerProject) && (
        <ProjectContextBar
          botProject={botProject}
          ownerProject={ownerProject}
          session={session}
          agent={agent}
          devices={devices}
          go={go}
          onNewProjectSession={onNewProjectSession}
          onOpenProjectSettings={onOpenProjectSettings}
        />
      )}
      <TodoStrip todos={todos} onOpenTodo={() => go('today')} />
      <Transcript nodes={viewNodes} turns={displayTurns} sessions={sessions} running={running} pendingSend={pendingForTranscript} pendingTurn={matchedTurn} chiefSession={isBotAgent} canResult={todos.length > 0} onResult={onResult} onForkMessage={onForkMessage} onReplyMessage={setReplyTo} go={go}
        projectEnv={projectTranscriptEnv}
        cwd={effectiveCwd}
        onOpenFile={handleOpenChatFile}
        onOpenSubagent={inspector.openSubagent}
        onOpenDiff={inspector.openDiff}
        onOpenTerminal={inspector.openTerminal}
        onOpenUrl={hasBrowserSidebar ? inspector.openUrl : undefined}
        hasMoreHistory={liveOn ? ls.hasMoreHistory : false} loadingHistory={liveOn ? ls.loadingOlder : false} onLoadOlder={liveOn ? handleLoadOlder : undefined}
        loading={(liveOn ? ls.loading : loading) ? (
          <div className="chat-msgs cx-load-skel" role="status" aria-label={t('common.loading')} data-testid="chat-loading-skeleton">
            <div className="cx-skel-row is-you"><Skeleton w="54%" h={34} /></div>
            <div className="cx-skel-row is-agent">
              <Skeleton w="78%" h={15} />
              <Skeleton w="92%" h={15} />
              <Skeleton w="62%" h={15} />
            </div>
            <div className="cx-skel-row is-you"><Skeleton w="40%" h={30} /></div>
            <div className="cx-skel-row is-agent">
              <Skeleton w="84%" h={15} />
              <Skeleton w="50%" h={15} />
            </div>
          </div>
        ) : null}
        empty={<EmptyState icon={CornerDownRight} title={t('chat.empty.title2')} body={t('chat.empty.body2', { name: agent.name })} />} />
      {pending.length > 0 ? (
        <div className="chat-bottom-dock">
          {folded ? (
            <>
              <OrcaBackgroundTasksStrip tasks={liveBackgroundTasks} monitoring={isMonitoring} waiting={isWaitingBgTasks} onStopTask={liveOn ? stopBgTask : undefined} onStopAll={stop} onEndWait={isWaitingBgTasks ? endBgWait : undefined} />
              <OrcaDockedTaskList nodes={viewNodes} running={running} />
            </>
          ) : null}
          <QueueDock items={queue} canSteer={running} supportsDirectSteer={cli && (!liveOn || supportsLiveSteer)}
            onEdit={editQueuedItem}
            onRemove={removeQueuedItem}
            onSteer={steerQueuedItem} />
          {/* DSH parity: the decision panel takes the composer seat (same place, same width) instead of a timeline card. */}
          <PendingDecisions items={pending} handlers={decisionHandlers} collapsed={folded} sheet={phone}
            onToggle={(next) => setFoldedDecision(phone ? (!next && decisionHead ? 'open:' + decisionHead : null) : next && decisionHead ? decisionHead : null)} />
          {folded ? composer : null}
        </div>
      ) : (
        <div className="chat-bottom-dock">
          {showOfflineDock && (
            <ReadOnlyDock reason={roReason} actionLabel={t('cx.ro.settings')} onAction={() => go('settings', 'agents')} />
          )}
          <OrcaBackgroundTasksStrip tasks={liveBackgroundTasks} monitoring={isMonitoring} waiting={isWaitingBgTasks} onStopTask={liveOn ? stopBgTask : undefined} onStopAll={stop} onEndWait={isWaitingBgTasks ? endBgWait : undefined} />
          <OrcaDockedTaskList nodes={viewNodes} running={running} />
          <QueueDock items={queue} canSteer={foregroundBusy} supportsDirectSteer={cli && (!liveOn || supportsLiveSteer)}
            onEdit={editQueuedItem}
            onRemove={removeQueuedItem}
            onSteer={steerQueuedItem} />
          {composer}
        </div>
      )}
      <Overlay open={renameOpen} onClose={() => setRenameOpen(false)} title={t('chat.rename.title')}>
        <form className="stack gap-4" onSubmit={(e) => { e.preventDefault(); const v = renameText.trim(); if (!v) return; onRename(v); setRenameOpen(false) }}>
          <div><label className="field-label" htmlFor="chat-rename">{t('chat.rename.label')}</label>
            <input id="chat-rename" className="input" value={renameText} onChange={(e) => setRenameText(e.target.value)} placeholder={t('chat.new.namePh')} autoFocus /></div>
          <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setRenameOpen(false)}>{t('common.cancel')}</Button>
            <Button variant="primary" type="submit" disabled={!renameText.trim()}>{t('chat.rename.save')}</Button>
          </div>
        </form>
      </Overlay>
      <Overlay
        open={modalActiveFile !== undefined}
        onClose={() => setModalFileOpen(false)}
        title={modalActiveFile ? (modalActiveFile.title?.trim() || baseName(modalActiveFile.path)) : ''}
        wide
      >
        {modalActiveFile && (
          <div className="orca-modal-preview" data-testid="chat-mobile-file-preview">
            <OrcaFilePreviewPane store={inspector} file={modalActiveFile} hideBack />
          </div>
        )}
      </Overlay>
    </section>
    {inspector.visible && !inspector.expanded && onResizeInspector && <div className="chat-resizer" role="separator" aria-orientation="vertical" aria-label={t('chat.resize.inspector')} onPointerDown={onResizeInspector} />}
    {inspector.wide && !phone && (
      <Inspector
        store={inspector}
        sessionId={sid}
        terminalSessionId={botProject ? projectFileSessionId : sid}
        sessionEngineRef={botProject ? undefined : (effectiveMeta?.engineRef ?? session.engineRef)}
        agentId={session.agentId}
        deviceId={botProject ? (botProject.deviceId || agent.deviceId || undefined) : (agent.deviceId ?? undefined)}
        cwd={effectiveCwd}
        events={events ?? []}
        go={go}
      />
    )}
    </>
  )
}
