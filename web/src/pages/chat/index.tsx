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
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { copyText } from '../../lib/clipboard'
import { ArrowLeft, Circle, CornerDownRight, Cpu, Download, FolderGit2, Layers, List, Loader2, Menu, PanelRight, PinOff, RefreshCw, Send, Square, Undo2 } from 'lucide-react'
import { AlertCircle, Archive, Bot, Check, ChevronRight, Copy, FileText, Folder, GitFork, Inbox, Laptop, Lock, MoreHorizontal, Pin, Plus, Server, Terminal } from '../../ui/icons'
import './chat.css'
import type { PageProps } from '../../App'
import type { Agent, ChatMsg, Session } from '../../data/types'
import { NOW, localIso } from '../../data/mock'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { relTime, fullDate } from '../../lib/format'
import { useBreakpoint } from '../../lib/router'
import { useActivePage } from '../../lib/active'
import { WindowBarContent } from '../../shell/WindowBar'
import { BotAvatar, BrandIcon, Button, Dot, EmptyState, IconButton, Overlay, Skeleton, brandOfAgent, cx, isQuietCatAgent, platformIcon } from '../../ui'
import { useTodoLaunch } from '../../lib/todoSessions'
import { ENGINES, PLATFORM_ENGINE } from '../../lib/agentAdapter'
import { chatToEvents, estimateTokens, foldEvents, markChiefKickoff, type UserAttachment } from '../../lib/agentEvents'
import { CHIEF_SESSION, onPrefill, takePrefills } from '../../features/chat/prefill'
import { useChatRuns, defaultPrefs } from '../../features/chat/useChatRuns'
import { Transcript } from '../../features/chat/Transcript'
import { OrcaDockedTaskList } from '../../features/orca-chat'
import { Composer } from '../../features/chat/Composer'
import { DraftSession, type DraftStart } from '../../features/chat/DraftSession'
import type { PendingSend } from '../../features/chat/OptimisticSend'
import { WorkspaceControl, PermissionControl } from '../../features/chat/WorkspaceControl'
import { draftAgentOf, draftParamOf } from '../../features/chat/workspaces'
import { isUntitled, sessionTitle } from '../../features/chat/sessionTitle'
import { computeLivePreviews, isNonNormalPrivacy, stripPreviewText } from '../../features/chat/sessionPreview'
import { BotCreate } from '../../features/chat/BotCreate'
import { ImportSessionModal } from '../../features/chat/ImportSession'
import { chatListSessions, isBot, isBuiltinWorkerBot } from '../../features/chat/botUi'
import { useAgentCatalog } from '../../lib/api/catalog'
import { QueueDock, ReadOnlyDock, TodoStrip } from '../../features/chat/docks'
import { PendingDecisions, type DecisionHandlers, type DecisionItem } from '../../features/chat/decisionCards'
import { orderPending } from '../../features/chat/decisionRules'
import { dockUi } from '../../features/chat/answerUi'
import { pendingCards } from '../../lib/api/answers'
import { extraChat, reply } from './data'
// live mode (opt-in, Settings > Server): real hub data through a thin adapter; every branch below is inert while no hub is configured
import { useLiveMode, hubClient, useHub, hubKey } from '../../lib/api'
import { toWireAttachments } from '../../lib/api/attachments'
import { isApiError } from '../../lib/api/client'
import { useLiveAgents, useLiveSessions, useLiveSession, openLiveSession, useSessionPatch } from '../../features/live/useLive'
import { useMonitor } from '../../lib/api/monitor'
import { ConnBadge } from '../../features/live/ConnBadge'
import { installLiveIngest } from '../../features/live/liveIngest'
import { prefetchSession, ensureSnapshot, storeGet } from '../../features/live/sessionStore'
import { errText } from '../../features/live/errors'
import { Inspector } from '../../features/inspector/Inspector'
import { PhoneChatList, PhoneConvBar, PhonePush } from './PhoneChat'
import { useInspector } from '../../features/inspector/useInspector'

type SavedChatState = { created: Session[]; archived: string[]; activity: Record<string, string> }
const CHAT_STATE_KEY = 'anywhereai.chat.sessions.v1'
function readSavedChatState(): Partial<SavedChatState> {
  try {
    const value = JSON.parse(localStorage.getItem(CHAT_STATE_KEY) || '{}') as Partial<SavedChatState>
    return value && typeof value === 'object' ? value : {}
  } catch { return {} }
}

const NO_CHAT: ChatMsg[] = []

export default function Page({ param, go }: PageProps) {
  const { agents: demoAgents, sessions: demoSessions, chat: demoChat, devices, lang, stopSession, toast, markResult: storeMarkResult } = useStore()
  const t = useT()
  const activePage = useActivePage()
  const liveOn = useLiveMode()
  const hub = useHub()
  const liveAgents = useLiveAgents(), liveSessions = useLiveSessions()
  // Built-in background worker bots (`监控员` / `报告员`) never appear in the main chat sidebar.
  const monitorAgentId = useMonitor().data?.agentId ?? null
  const hiddenWorkerIds = useMemo(
    () => new Set(liveAgents.data.filter((a) => isBuiltinWorkerBot(a, monitorAgentId)).map((a) => a.id)),
    [liveAgents.data, monitorAgentId],
  )
  // A server Bot only exists once its single conversation exists; a runtime Bot without one is a half-created artifact
  // (failed create) and must not clutter the agent list.
  const agents = liveOn ? liveAgents.data.filter((a) => !hiddenWorkerIds.has(a.id) && (a.kind !== 'server-bot' || liveSessions.data.some((s) => s.agentId === a.id))) : demoAgents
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
      if (r?.ok && r.value?.node === 'online') { await liveAgents.refresh().catch(() => undefined); return }
      if (++tries < 16) window.setTimeout(() => { void tick() }, 1500)
    }
    void tick()
    return () => { stopped = true }
  }, [liveOn]) // eslint-disable-line react-hooks/exhaustive-deps

  const bp = useBreakpoint()
  const phone = bp === 'phone'
  // Only the list waits for its first fetch; an open session paints from the local cache (never a timer-based skeleton).
  const loading = liveOn && liveSessions.loading
  const [saved] = useState(readSavedChatState)
  const [created, setCreated] = useState<Session[]>(() => saved.created ?? [])
  /** A session the draft page just created but the list has not refreshed yet (prevents a blank/no-selection flash). */
  const [createdPending, setCreatedPending] = useState<Session | null>(null)
  /** Draft hand-over: the first message was painted optimistically before the real session existed. */
  const [draftPendingSend, setDraftPendingSend] = useState<{ sid: string; text: string; attachments?: UserAttachment[]; at: number } | null>(null)
  /** The first message of a draft whose session could not be opened: restored into the draft composer. */
  const [draftRetry, setDraftRetry] = useState<{ agentId: string; text: string; attachments?: UserAttachment[]; sessionId: string } | null>(null)
  /** A first message whose session opened but whose delivery failed: clear the optimistic send before returning it to the composer. */
  const [draftAbort, setDraftAbort] = useState<{ sid: string; at: number } | null>(null)
  const [archived, setArchived] = useState<string[]>(() => saved.archived ?? [])
  // Pinned conversations: a UI preference (no hub field); DSH-style, pinned rows sort first.
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => { try { const v = JSON.parse(localStorage.getItem('aa.pinned.v1') || '[]'); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [] } catch { return [] } })
  const pinned = useMemo(() => new Set(pinnedIds), [pinnedIds])
  // Live unread: a session finished since we last looked at it. Chief-assigned sessions count as read.
  const [seenAt, setSeenAt] = useState<Record<string, number>>(() => { try { const v = JSON.parse(localStorage.getItem('aa.session-seen.v1') || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} } })
  const markSeen = useCallback((id: string) => {
    setSeenAt((current) => {
      const next = { ...current, [id]: Date.now() }
      try { localStorage.setItem('aa.session-seen.v1', JSON.stringify(next)) } catch { /* storage blocked: the dot reappears next launch */ }
      return next
    })
  }, [])
  const [activity, setActivity] = useState<Record<string, string>>(() => saved.activity ?? {})
  const [showNavigation, setShowNavigation] = useState(false)
  const panes = usePaneWidths()
  const [creating, setCreating] = useState(false)
  const [unattachedAgent, setUnattachedAgent] = useState<Agent | null>(null)
  const [botOpen, setBotOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const archiving = useRef(false)

  const syncExternalSession = useCallback(async (sid: string) => {
    if (!liveOn) return
    try {
      const res = await hubClient.post<{ importedEvents: number }>(`/api/v1/sessions/${encodeURIComponent(sid)}/sync-external`, {})
      await liveSessions.refresh()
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
  }, [liveOn, liveSessions, hub, toast, t])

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
      return { kind: a.kind === 'cli' || a.kind === 'device-bot' ? 'cli' : 'plain', name: a.name, plainReply: () => reply(lang, a.kind, a.name), writes: !!s.writes } },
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
    () => (superAgent
      ? sessions.filter((s) => s.agentId === superAgent.id && s.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
      : undefined),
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
  // Warm the sessions the user is most likely to open next (list order = recent activity).
  // Never prefetch an optimistic draft session before `openLiveSession` creates it on the hub.
  const warmIds = useMemo(
    () => sessions.filter((s) => s.state !== 'archived' && s.id !== createdPending?.id).slice(0, 5).map((s) => s.id).join(','),
    [sessions, createdPending?.id],
  )
  useEffect(() => {
    if (!liveOn || !hub) return
    const hk = hubKey(hub)
    for (const sid of warmIds ? warmIds.split(',') : []) prefetchSession(hk, sid)
  }, [liveOn, hub, warmIds])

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

  // route param: a session id, or an agent id (→ its most recent session)
  const bySession = sessions.find((s) => s.id === param)
  const byAgent = !bySession && param ? sessions.filter((s) => s.agentId === param && s.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0] : undefined
  const byChiefAlias = liveOn && param === CHIEF_SESSION ? chiefSession : undefined
  const selected = (bySession && bySession.state !== 'archived' ? bySession : undefined) ?? byAgent ?? byChiefAlias ?? (!param && !phone ? sessions.filter((s) => s.state !== 'archived').sort((a, b) => Number(agents.find(x => x.id === b.agentId)?.kind === 'super') - Number(agents.find(x => x.id === a.agentId)?.kind === 'super') || b.lastAt.localeCompare(a.lastAt))[0] : undefined)
  const selAgent = selected ? agents.find((a) => a.id === selected.agentId) : undefined
  /** Seed messages of the selected session, cached by id: `base(selected)` returns a fresh array on every call, which made
   *  `foldEvents([...chatToEvents(base), ...events])` re-fold the whole transcript on every render. */
  const baseMsgs = useMemo(() => (selected ? base(selected) : []), [base, selected?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const selectedAgentId = selected?.agentId ?? (agents.some((a) => a.id === param) ? param : undefined)
  useEffect(() => { if (selected) markSeen(selected.id) }, [selected?.id, selected?.lastAt, markSeen])
  const newSessionAgent = ordered.find((a) => a.id === selectedAgentId) ?? ordered[0]
  /** `#/chat/new~<agent>`: an unsaved composer page; the session exists only after its first message. */
  const draftAgent = useMemo(() => {
    const id = draftAgentOf(param)
    return id ? agents.find((a) => a.id === id) ?? ordered.find((a) => a.id === id) : undefined
  }, [param, agents, ordered])
  const isDraft = draftAgent !== undefined
  const { markRead } = runs
  const selId = selected?.id
  useEffect(() => { if (selId) markRead(selId) }, [selId, markRead, runs.data.events])

  const quickNewRef = useRef<(a?: Agent) => void>(() => {})
  useEffect(() => {
    if (!activePage) return
    const openNew = () => quickNewRef.current(newSessionAgent)
    window.addEventListener('anywhereai:new-chat', openNew)
    return () => window.removeEventListener('anywhereai:new-chat', openNew)
  }, [activePage, newSessionAgent])


  // One click = a new session in the agent's device default workspace. Live: no dialog — the agent's blank session is
  // entered instead (DSH parity), otherwise the hub creates one (POST /sessions without a cwd → device default). Demo
  // keeps creating inline.
  const quickNew = (a?: Agent) => {
    if (!a || creating) return
    // The unsaved draft page IS the new session: any "new session" request there is a no-op (including a Bot's).
    if (isDraft) { document.querySelector<HTMLTextAreaElement>('.chat-draft textarea')?.focus(); return }
    if (isBot(a)) {
      // A Bot has ONE permanent conversation: clicking it always targets that session (live: POST /sessions returns the
      // existing one), never a second thread, never the unsaved draft page.
      if (liveOn) { createLiveSession({ deviceId: a.deviceId ?? undefined, agentId: a.id }, a); return }
      const current = sessions.find((s) => s.agentId === a.id && s.state !== 'archived')
      if (current) go('chat', current.id); else createSession(a)
      return
    }
    if (liveOn) {
      if (!a.deviceId) {
        setUnattachedAgent(a)
        if (!phone) go('chat', a.id)
        toast(t('live.chat.needDevice'))
        return
      }
      // Live: `+` opens the unsaved composer page. Nothing is created until the first message.
      setUnattachedAgent(null)
      setShowNavigation(false)
      go('chat', draftParamOf(a.id))
      return
    }
    const blank = selected?.agentId === a.id && (runs.data.events[selected.id]?.length ?? 0) === 0 && base(selected).length === 0 && !runs.data.queue[selected.id]?.length
    if (blank) { document.querySelector<HTMLTextAreaElement>('.chat-conv textarea')?.focus(); return }
    createSession(a)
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
    if (creating) return
    setCreating(true)
    const permissionMode = o.permissionMode
    openLiveSession({ deviceId, agentId: agent.id, ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.noProject ? { noProject: true } : {}), ...(permissionMode ? { permissionMode, writes: permissionMode !== 'read' } : {}), ...(o.title ? { title: o.title } : {}) })
      .then((s) => {
        void liveSessions.refresh(); setShowNavigation(false); go('chat', s.id)
        window.setTimeout(() => document.querySelector<HTMLTextAreaElement>('.chat-conv textarea')?.focus(), 250)
      })
      .catch((e) => {
        if (isApiError(e) && e.code === 'E_WRITE_LEASE_TAKEN') toast(t('chat.workspace.lease'), { tone: 'danger' })
        else toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })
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
  // If navigated to `se_chief` or Chief's agentId in Live Mode before Chief has a session, ensure-open Chief's single thread once.
  const autoOpenedChiefRef = useRef<string | null>(null)
  useEffect(() => {
    if (!liveOn || !activePage || !superAgent?.deviceId || chiefSession || liveSessions.loading || liveAgents.loading || creating) {
      if (chiefSession) autoOpenedChiefRef.current = null
      return
    }
    if (param !== CHIEF_SESSION && param !== superAgent.id) {
      autoOpenedChiefRef.current = null
      return
    }
    if (autoOpenedChiefRef.current === param) return
    autoOpenedChiefRef.current = param
    createLiveSession({ deviceId: superAgent.deviceId, agentId: superAgent.id }, superAgent)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveOn, activePage, superAgent?.id, superAgent?.deviceId, chiefSession?.id, liveSessions.loading, liveAgents.loading, creating, param])
  /**
   * Draft → conversation without an intermediate "opening" screen: the session id is chosen here, the conversation (optimistic
   * row + the sent bubble with its working timer) is entered at once, and the hub/device round trips run behind it.
   */
  const startFromDraft = (a: Agent, start: DraftStart, firstMessage: string, attachments?: UserAttachment[]) => {
    if (!a.deviceId) {
      setUnattachedAgent(a)
      toast(t('live.chat.needDevice'), { tone: 'danger' })
      return
    }
    const sentAt = Date.now()
    const wireAttachments = attachments?.length ? toWireAttachments(attachments) : []
    // A retry after an ambiguous open failure reuses the id: the server treats an existing same-owner id as an
    // idempotent open, so a session that was actually created is not duplicated behind the user's back.
    const sessionId = draftRetry?.agentId === a.id ? draftRetry.sessionId : `ses_${crypto.randomUUID().replace(/-/g, '')}`
    const optimistic: Session = {
      id: sessionId, agentId: a.id, title: '', ...(start.cwd ? { cwd: start.cwd } : {}), state: 'idle', startedBy: 'you',
      writes: start.permissionMode !== 'read', permissionMode: start.permissionMode, lastAt: localIso(new Date(sentAt)),
      ...(start.model ? { model: start.model } : {}), ...(start.effort ? { effort: start.effort } : {}),
    }
    setDraftRetry(null)
    setDraftAbort(null)
    setCreatedPending(optimistic)
    setDraftPendingSend({ sid: sessionId, text: firstMessage, ...(attachments?.length ? { attachments } : {}), at: sentAt })
    setShowNavigation(false)
    go('chat', sessionId)
    const fail = (e: unknown) => {
      setCreatedPending((cur) => (cur?.id === sessionId ? null : cur))
      setDraftPendingSend((cur) => (cur?.sid === sessionId ? null : cur))
      setDraftRetry({ agentId: a.id, text: firstMessage, ...(attachments?.length ? { attachments } : {}), sessionId }) // give the message back instead of losing it
      go('chat', draftParamOf(a.id))
      toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })
    }
    void openLiveSession({
      deviceId: a.deviceId, agentId: a.id, sessionId,
      ...(start.cwd ? { cwd: start.cwd } : {}), permissionMode: start.permissionMode,
      ...(start.model ? { model: start.model } : {}), ...(start.effort ? { effort: start.effort } : {}),
    }).then(() => {
      void liveSessions.refresh()
      if (hub) void ensureSnapshot(hubKey(hub), sessionId, { history: false }).catch(() => { /* the live stream fills it in */ })
      const inputId = crypto.randomUUID()
      return hubClient.post(`/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
        text: firstMessage,
        when: 'now',
        inputId,
        clientMessageId: `cm_${inputId}`,
        origin: { kind: 'user' },
        ...(wireAttachments.length ? { attachments: wireAttachments } : {}),
      }).catch((e: unknown) => {
        // The session exists, so do not send the user back to the draft (that would create a second one). Drop the
        // optimistic bubble/working header and put the text in THIS conversation's composer; the user can retry safely.
        const code = isApiError(e) ? e.code : 'E_NETWORK'
        setDraftPendingSend((cur) => (cur?.sid === sessionId ? null : cur))
        setDraftAbort({ sid: sessionId, at: Date.now() })
        runs.setDraft(sessionId, { text: firstMessage, attachments: attachments ?? [] })
        toast(t('chat.draft.firstFailed', { code }), { tone: 'danger' })
      })
    }, fail)
  }
  const createSession = (a: Agent, title = '', cwd?: string, writes?: boolean, permissionMode?: 'read' | 'write' | 'full', noProject = false) => {
    if (liveOn) { createLiveSession({ agentId: a.id, ...(cwd ? { cwd } : {}), noProject, ...(permissionMode ? { permissionMode } : {}), ...(title ? { title } : {}) }, a); return }
    const previous = Math.max(NOW.getTime(), ...sessions.map((session) => new Date(session.lastAt).getTime()).filter(Number.isFinite))
    const prior = sessions.filter(s=>s.agentId===a.id).sort((a,b)=>b.lastAt.localeCompare(a.lastAt))[0]
    const mode = permissionMode ?? prior?.permissionMode ?? a.defaultPermission ?? 'write'
    const s: Session = { id: `se_new_${Date.now()}`, agentId: a.id, title: title || t('chat.new.untitled'), cwd: cwd ?? prior?.cwd, state: 'idle', startedBy: 'you', writes: writes ?? mode !== 'read', permissionMode:mode, lastAt: localIso(new Date(previous + 1000)) }
    setCreated((c) => [...c, s]); setShowNavigation(false); go('chat', s.id)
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
    if (!target || isBot(agents.find((agent) => agent.id === target.agentId) ?? ({} as Agent)) || archiving.current) return
    if (liveOn) {
      archiving.current = true
      try {
        await hubClient.post(`/api/v1/sessions/${encodeURIComponent(id)}/archive`, {})
        await liveSessions.refresh()
        toast(t('chat.archived.toast'))
        if (selected?.id === id) go('chat', target.agentId)
      } catch (e) { toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }) }
      finally { archiving.current = false }
      return
    }
    setArchived((current) => [...current, id])
    tl.syncSession(id, 'archived')
    toast(t('chat.archived.toast'))
    if (selected?.id === id) go('chat', target.agentId)
  }, [sessions, agents, archiving, liveOn, liveSessions, toast, t, selected, go, tl])
  /** Native session fork: the device forks its engine session, the hub opens a new conversation bound to the fork. */
  const forkSession = useCallback(async (target: Session, targetAgent: Agent | undefined, upToAt?: number) => {
    if (targetAgent?.fork !== 'native') { toast(t('chat.fork.unsupported'), { tone: 'danger' }); return }
    if (!liveOn) { toast(t('chat.fork.liveOnly'), { tone: 'danger' }); return }
    try {
      const r = await hubClient.post<{ session: Session }>(`/api/v1/sessions/${encodeURIComponent(target.id)}/fork`, upToAt !== undefined ? { upToAt } : {})
      await liveSessions.refresh()
      toast(t('chat.fork.done'))
      if (r?.session?.id) go('chat', r.session.id)
    } catch (e) {
      if (isApiError(e) && e.code === 'E_FORK_UNSUPPORTED') toast(t('chat.fork.unsupported'), { tone: 'danger' })
      else toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })
    }
  }, [liveOn, liveSessions, toast, t, go])
  const archiveSelected = async () => {
    if (!selected || !selAgent || isBot(selAgent) || archiving.current) return
    const next = sessions.filter((s) => s.agentId === selAgent.id && s.id !== selected.id && s.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
    if (liveOn) {
      archiving.current = true
      try {
        await hubClient.post(`/api/v1/sessions/${encodeURIComponent(selected.id)}/archive`, {})
        await liveSessions.refresh()
        toast(t('chat.archived.toast')); go('chat', next?.id ?? selAgent.id)
      } catch (e) { toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }) }
      finally { archiving.current = false }
      return
    }
    runs.stop(selected.id); setArchived((x) => [...x, selected.id]); tl.syncSession(selected.id, 'archived')
    toast(t('chat.archived.toast'), { undo: () => { setArchived((x) => x.filter((y) => y !== selected.id)); tl.syncSession(selected.id) } })
    go('chat', next?.id ?? selAgent.id)
  }

  const unreadMap = useMemo(() => {
    if (!liveOn) return runs.data.unread
    const out: Record<string, true> = {}
    for (const s of sessions) {
      if (s.startedBy === 'chief' || s.id === selected?.id || s.state === 'running') continue
      if (new Date(s.lastAt).getTime() > (seenAt[s.id] ?? 0)) out[s.id] = true
    }
    return out
  }, [liveOn, runs.data.unread, sessions, selected?.id, seenAt])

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
  const windowAgent = draftAgent ?? selAgent ?? newSessionAgent

  const draftEl = draftAgent ? (
        <DraftSession agent={draftAgent}
          initialText={draftRetry?.agentId === draftAgent.id ? draftRetry.text : undefined}
          initialAttachments={draftRetry?.agentId === draftAgent.id ? draftRetry.attachments : undefined}
          onStart={(start, firstMessage, attachments) => startFromDraft(draftAgent, start, firstMessage, attachments)} />
  ) : null
  const convEl = selected && selAgent ? (
        <Conversation key={selected.id} session={selected} agent={selAgent} sessions={sessions} base={baseMsgs} runs={runs} loading={loading} phone={phone}
          initialPendingSend={draftPendingSend?.sid === selected.id ? { text: draftPendingSend.text, attachments: draftPendingSend.attachments, at: draftPendingSend.at } : undefined}
          pendingOpen={createdPending?.id === selected.id}
          abortSendAt={draftAbort?.sid === selected.id ? draftAbort.at : undefined}
          onNew={() => quickNew(selAgent)}
          onCwd={(cwd) => {
            void patchSession(selected.id, { cwd, noProject: false })
              .then(() => { void liveSessions.refresh() })
              .catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }))
          }}
          onRename={(title) => {
            if (liveOn) void patchSession(selected.id, { title }).then(() => { void liveSessions.refresh() }).catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }))
            else setCreated((c) => c.map((s) => (s.id === selected.id ? { ...s, title } : s)))
          }}
          onSessionsChanged={() => { void liveSessions.refresh() }}
          go={go}
          onTitle={(title) => setCreated((c) => c.map((s) => (s.id === selected.id && isUntitled(s.title) ? { ...s, title } : s)))}
          onStopExternal={() => { stopSession(selected.id); setCreated((current) => current.map((s) => s.id === selected.id ? { ...s, state: 'idle' } : s)) }}
          onResult={(id, text, on) => { runs.markResult(selected.id, id, on); storeMarkResult(selected.id, { id, text }, on) }}
          onResizeInspector={panes.startInspectorDrag}
          onForkMessage={(at) => void forkSession(selected, selAgent, at)}
          onArchive={() => void archiveSelected()} />
  ) : null
  const botCreate = <BotCreate open={botOpen} onClose={() => setBotOpen(false)} go={go}
    onCreated={async () => { await Promise.all([liveAgents.refresh(), liveSessions.refresh()]) }} />
  const importModal = liveOn ? (
    <ImportSessionModal
      open={importOpen}
      onClose={() => setImportOpen(false)}
      onImported={(sid) => {
        void liveSessions.refresh().then(async () => {
          if (hub) await ensureSnapshot(hubKey(hub), sid).catch(() => undefined)
          go('chat', sid)
        })
      }}
    />
  ) : null

  /* Phone: the list is the page; a conversation (or the unsaved draft) is pushed over it full-screen (PhoneChat.tsx). */
  if (phone) {
    const pushed = inView && (isDraft ? draftEl : convEl)
    return (
      <div className={cx('page page-full chat chat-phone', inView && 'chat-in-view')}>
        <PhoneChatList agents={ordered} sessions={sessions} unread={unreadMap} previews={previews}
          liveOn={liveOn}
          noDeviceAgent={unattachedAgent}
          onDismissNoDevice={() => setUnattachedAgent(null)}
          onConnectDevices={() => go('settings', 'devices')}
          onConnectServer={() => go('settings', 'server')}
          onAddBot={() => setBotOpen(true)}
          onNew={windowAgent ? () => quickNew(windowAgent) : undefined} newDisabled={creating}
          onPick={(id) => { setUnattachedAgent(null); go('chat', id) }}
          onPickAgent={(agent) => { setUnattachedAgent(null); if (isBot(agent)) { quickNew(agent); return } const latest = sessions.filter((session) => session.agentId === agent.id && session.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]; if (latest) go('chat', latest.id); else { go('chat', agent.id); quickNew(agent) } }} />
        {pushed && (
          <PhonePush pushKey={param ?? ''} onBack={() => go('chat')}>
            <PhoneConvBar title={isDraft ? t('chat.new.button') : selected ? sessionTitle(selected.title, t) : ''} agent={isDraft ? draftAgent : selAgent} onBack={() => go('chat')}
              actions={!isDraft && selected && selAgent ? [
                ...(!isBot(selAgent) ? [{ label: t('chat.new.button'), onClick: () => quickNew(selAgent) }] : []),
                ...(!isBot(selAgent) ? [{ label: t('chat.menu.archive'), onClick: () => void archiveSelected(), danger: true }] : []),
              ] : undefined} />
            {pushed}
          </PhonePush>
        )}
        {botCreate}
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
        <SessionList agents={ordered} sessions={sessions} unread={unreadMap} selectedId={selected?.id} selectedAgentId={selectedAgentId} loading={loading} onAddBot={() => setBotOpen(true)}
          onImportExternal={liveOn ? () => setImportOpen(true) : undefined}
          onSyncExternal={liveOn ? (sid) => void syncExternalSession(sid) : undefined}
          pinned={pinned}
          onPin={togglePin}
          onRename={(id, title) => void renameSession(id, title)}
          onArchive={(id) => void archiveSessionById(id)}
          onFork={(s, a) => void forkSession(s, a)}
          onHoverSession={(sid) => { if (liveOn && hub) prefetchSession(hubKey(hub), sid) }}
          onPick={(id) => { setShowNavigation(false); setUnattachedAgent(null); go('chat', id) }} onPickAgent={(agent) => { setShowNavigation(false); setUnattachedAgent(null); if (isBot(agent)) { quickNew(agent); return } const latest = sessions.filter((session) => session.agentId === agent.id && session.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]; if (latest) go('chat', latest.id); else { go('chat', agent.id); quickNew(agent) } }} />
        {!phone && <div className="chat-resizer" role="separator" aria-orientation="vertical" aria-label={t('chat.resize.list')} onPointerDown={panes.startListDrag} />}
        </>
      )}
      {!phone && !inView && (() => {
        const chosen = selectedAgentId ? ordered.find((agent) => agent.id === selectedAgentId) : undefined
        const needsDevice = Boolean(liveOn && chosen && !chosen.deviceId)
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
        return (
          <section className="chat-no-selection">
            <h2>{chosen ? t('chat.empty.agent.title', { name: chosen.name }) : t('chat.empty.choose.title')}</h2>
            <p>{t('chat.empty.choose.body')}</p>
          </section>
        )
      })()}
      {isDraft && draftAgent && (!phone || !showNavigation) && draftEl}
      {selected && selAgent && (!phone || !showNavigation) && convEl}
      {/* `+` in the Agents heading: create a Bot / find a device's already-declared CLIs (contract bot-feature §6.1). */}
      {botCreate}
      {importModal}
    </div>
  )
}

/* ---------------- Compact Agent picker + one globally time-sorted session list ---------------- */
function SessionList({ agents, sessions, unread, selectedId, selectedAgentId, loading, pinned, onPick, onPickAgent, onAddBot, onImportExternal, onSyncExternal, onHoverSession, onPin, onRename, onArchive, onFork }: {
  agents: Agent[]; sessions: Session[]; unread: Record<string, boolean>; selectedId?: string; selectedAgentId?: string; loading: boolean
  pinned: Set<string>
  onPick: (id: string) => void; onPickAgent: (agent: Agent) => void; onAddBot: () => void; onImportExternal?: () => void; onSyncExternal?: (id: string) => void; onHoverSession?: (id: string) => void
  onPin: (id: string) => void
  onRename: (id: string, title: string) => void
  onArchive: (id: string) => void
  onFork: (session: Session, agent: Agent | undefined) => void
}) {
  const t = useT(); const lang = useLang(); const { devices, toast } = useStore()
  const [editingId, setEditingId] = useState<string | null>(null)
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  // The session-list scrollbar is deliberately quiet: shown on hover, then faded out 5s after the pointer leaves.
  const [scrollbarVisible, setScrollbarVisible] = useState(false)
  const scrollbarTimer = useRef<number | undefined>(undefined)
  const showScrollbar = () => { window.clearTimeout(scrollbarTimer.current); setScrollbarVisible(true) }
  const hideScrollbar = () => { window.clearTimeout(scrollbarTimer.current); scrollbarTimer.current = window.setTimeout(() => setScrollbarVisible(false), 5000) }
  useEffect(() => () => window.clearTimeout(scrollbarTimer.current), [])
  // View options (persisted): grouping (all / by agent / by workspace) and which state of sessions to list.
  const [groupMode, setGroupMode] = useState<'all' | 'agent' | 'workspace'>(() => viewPref().group)
  const [filterMode, setFilterMode] = useState<'all' | 'active' | 'archived'>(() => viewPref().filter)
  const [viewMenu, setViewMenu] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(() => { try { const v = JSON.parse(localStorage.getItem('aa.chat-list-collapsed.v1') || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} } })
  // The two top sections (pinned / all sessions) collapse independently and remember it.
  const [sectionsOpen, setSectionsOpen] = useState<{ pinned: boolean; all: boolean }>(() => { try { const v = JSON.parse(localStorage.getItem('aa.chat-sections-open.v1') || '{}'); return { pinned: v?.pinned !== false, all: v?.all !== false } } catch { return { pinned: true, all: true } } })
  // Non-bot agents are grouped by device and collapsed by default; store only expanded device keys.
  const [expandedDevices, setExpandedDevices] = useState<Record<string, boolean>>(() => { try { const v = JSON.parse(localStorage.getItem('aa.chat-agent-devices-expanded.v1') || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} } })
  const viewMenuRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => { try { localStorage.setItem('aa.chat-list-view.v1', JSON.stringify({ group: groupMode, filter: filterMode })) } catch { /* storage blocked */ } }, [groupMode, filterMode])
  useEffect(() => { try { localStorage.setItem('aa.chat-list-collapsed.v1', JSON.stringify(collapsedGroups)) } catch { /* storage blocked */ } }, [collapsedGroups])
  useEffect(() => { try { localStorage.setItem('aa.chat-sections-open.v1', JSON.stringify(sectionsOpen)) } catch { /* storage blocked */ } }, [sectionsOpen])
  useEffect(() => { try { localStorage.setItem('aa.chat-agent-devices-expanded.v1', JSON.stringify(expandedDevices)) } catch { /* storage blocked */ } }, [expandedDevices])
  useEffect(() => {
    if (!viewMenu) return
    const outside = (e: PointerEvent) => { if (viewMenuRef.current && !viewMenuRef.current.contains(e.target as Node)) setViewMenu(false) }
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

  if (loading) return <nav className="chat-list" aria-label={t('chat.list.label')}><div className="stack gap-3" style={{ padding: 'var(--s4)' }}>{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} w={85 - i * 9 + '%'} />)}</div></nav>

  const filtered = sessions.filter((session) => filterMode === 'all' ? true : filterMode === 'active' ? session.state !== 'archived' : session.state === 'archived')
  // Bots have exactly one conversation each; they belong to the agent rows above, not to the global session list (§6.3).
  const listedSessions = chatListSessions(filtered, agents)
  const byRecent = (items: Session[]) => [...items].sort((a, b) => b.lastAt.localeCompare(a.lastAt))
  // Pinned sessions move out of the grouped list into their own section at the top.
  const pinnedSessions = byRecent(listedSessions.filter((session) => pinned.has(session.id)))
  const restSessions = listedSessions.filter((session) => !pinned.has(session.id))
  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? t('chat.group.unknownAgent')
  const workspaceName = (cwd?: string) => cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd : t('chat.group.noWorkspace')
  // An agent lives on exactly one device; the session headings show that device on the right so agents of the same machine stay together.
  const deviceOfAgent = (agent: Agent) => (agent.deviceId ? devices.find((d) => d.id === agent.deviceId) : undefined) ?? devices.find((d) => agent.id.startsWith(d.id + ':'))
  const deviceKeyOf = (agent: Agent) => deviceOfAgent(agent)?.id ?? agent.deviceId ?? '__other__'
  const deviceNameOf = (agent: Agent): string | undefined => deviceOfAgent(agent)?.name ?? agent.deviceName ?? (agent.deviceId ? agent.deviceId.replace(/^dev_/, '') : undefined)
  interface SessionGroup { key: string; label: string; items: Session[]; agent?: Agent; deviceKey?: string; deviceName?: string }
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
    groups = entries.map(({ agent, items }) => ({ key: 'a:' + agent.id, label: agent.name, items, agent, deviceKey: deviceKeyOf(agent), deviceName: deviceNameOf(agent) }))
    const leftovers = restSessions.filter((session) => !seen.has(session.agentId))
    if (leftovers.length > 0) groups.push({ key: 'a:?', label: t('chat.group.unknownAgent'), items: byRecent(leftovers) })
  } else if (groupMode === 'workspace') {
    const map = new Map<string, Session[]>()
    for (const session of restSessions) {
      const key = session.cwd ?? ''
      const bucket = map.get(key)
      if (bucket) bucket.push(session)
      else map.set(key, [session])
    }
    groups = [...map.entries()].map(([cwd, items]) => ({ key: 'w:' + cwd, label: workspaceName(cwd || undefined), items: byRecent(items) }))
      .sort((a, b) => (b.items[0]?.lastAt ?? '').localeCompare(a.items[0]?.lastAt ?? ''))
  } else {
    groups = [{ key: 'all', label: '', items: byRecent(restSessions) }]
  }
  // Agent rows still show the latest conversation of each agent; archived ones do not count.
  const visibleSessions = sessions.filter((session) => session.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))
  // DSH-style title marquee: only when the title actually overflows, measured per hover (no re-render, CSS var driven).
  const startMarquee = (row: HTMLElement) => {
    const outer = row.querySelector<HTMLElement>('.chat-session-title')
    const inner = row.querySelector<HTMLElement>('.chat-session-title-inner')
    if (!outer || !inner) return
    const distance = inner.scrollWidth - outer.clientWidth
    if (distance <= 2) return
    inner.style.setProperty('--maq-dist', `-${distance}px`)
    inner.style.setProperty('--maq-dur', `${Math.min(9, Math.max(1.4, distance / 45))}s`)
    inner.classList.add('is-marquee')
  }
  const stopMarquee = (row: HTMLElement) => {
    const inner = row.querySelector<HTMLElement>('.chat-session-title-inner')
    if (!inner) return
    inner.classList.remove('is-marquee')
    inner.style.removeProperty('--maq-dist')
    inner.style.removeProperty('--maq-dur')
  }
  const copyId = (id: string) => {
    void copyText(id).then((ok) => toast(ok ? t('chat.copyId.done') : id))
  }
  // One row renderer feeds both the pinned section and the grouped list (the pinned mark lives on the section, not the title).
  const renderSessionRow = (session: Session, grouped: boolean) => {
    const agent = agents.find((item) => item.id === session.agentId)
    const isPinned = pinned.has(session.id)
    const canFork = agent?.fork === 'native'
    const runningNow = session.state === 'running'
    const interrupted = !runningNow && (session.lastTurnReason === 'cancelled' || session.lastTurnReason === 'error' || session.lastTurnReason === 'overflow')
    const statusKind: 'running' | 'interrupted' | 'unread' | 'idle' = runningNow ? 'running' : interrupted ? 'interrupted' : unread[session.id] ? 'unread' : 'idle'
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
        <button className={cx('chat-session-row', session.id === selectedId && 'is-sel')} aria-current={session.id === selectedId ? 'true' : undefined} onClick={() => onPick(session.id)} onPointerEnter={() => onHoverSession?.(session.id)} onFocus={() => onHoverSession?.(session.id)}
          title={[session.startedBy === 'chief' ? t('chat.by.chief') : session.startedBy === 'device' ? t('chat.by.device') : t('chat.by.you'), session.cwd].filter(Boolean).join(' · ')}>
          {/* Left: the state mark (grey dot idle · spinner running · light-blue dot unread · red exclamation on failure). Right: the time, always. */}
          <span className={cx('chat-session-state', `is-${statusKind}`)} data-status={statusKind} title={statusKind === 'running' ? t('chat.s.running') : statusKind === 'interrupted' ? t('chat.interrupted') : statusKind === 'unread' ? t('cx.unread') : undefined}>
            {statusKind === 'running'
              ? <Loader2 size={13} className="cx-spin" aria-label={t('chat.s.running')} />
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
          <button role="menuitem" onClick={() => { setMenuFor(null); copyId(session.id) }}><Copy size={13} aria-hidden />{t('chat.copyId')}</button>
        </div>
      )}
    </li>
  }
  const allCount = groups.reduce((n, group) => n + group.items.length, 0)
  // Top-level Bots stay immediately visible; non-bot agents are grouped under their device and collapsed by default.
  const botAgents = agents.filter((agent) => isBot(agent))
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
  const renderAgentRow = (agent: Agent, nested: boolean) => {
    const latest = visibleSessions.find((session) => session.agentId === agent.id)
    const stateLabel = t(`status.agent.${agent.state}`)
    const offline = agent.state === 'offline'
    const label = nested ? nestedAgentLabel(agent) : agent.name
    return <button key={agent.id} className={cx('chat-agent-row', nested && 'is-nested', selectedAgentId === agent.id && 'is-sel', offline && 'is-offline')} aria-label={`${agent.name} · ${stateLabel}`} aria-current={selectedAgentId === agent.id ? 'true' : undefined} onClick={() => onPickAgent(agent)} title={[agent.role, stateLabel].filter(Boolean).join(' · ')}>
      <AgentIcon agent={agent} />
      <span className="chat-agent-copy">
        <span>{label}</span>
        <span className="chat-agent-status">
          <Dot state={agent.state} />{stateLabel}
          {isBot(agent) && <BotBadge />}
        </span>
      </span>
      {latest && <span className="chat-agent-session-dot"><StateDot s={latest} /></span>}
    </button>
  }
  return (
    <nav className="chat-list" aria-label={t('chat.list.label')}>
      <section className="chat-agent-section" aria-label={t('chat.agents')}>
        <div className="chat-list-heading"><h3>{t('chat.agents')}</h3><IconButton icon={Plus} size={16} label={t('chat.bot.add')} onClick={onAddBot} /></div>
        <div className="chat-agent-list">
          {botAgents.map((agent) => renderAgentRow(agent, false))}
          {deviceGroups.length > 0 && (
            <div className="chat-device-groups">
              {deviceGroups.map((group) => {
                const open = Boolean(expandedDevices[group.key])
                const DevIcon = group.device ? platformIcon[group.device.platform] : Laptop
                const hasSelected = group.agents.some((a) => a.id === selectedAgentId)
                const anyWaiting = group.agents.some((a) => a.state === 'waiting_user' || visibleSessions.some((s) => s.agentId === a.id && s.state === 'waiting_user'))
                const anyWorking = group.agents.some((a) => a.state === 'working' || visibleSessions.some((s) => s.agentId === a.id && s.state === 'running'))
                const allOffline = group.agents.every((a) => a.state === 'offline')
                const groupPresence = anyWaiting ? 'waiting_user' : anyWorking ? 'working' : allOffline ? 'offline' : group.device?.state === 'intermittent' ? 'intermittent' : 'online'
                return (
                  <div key={group.key} className={cx('chat-device-group', open && 'is-open', allOffline && 'is-offline')}>
                    <button
                      type="button"
                      className={cx('chat-device-head', !open && hasSelected && 'has-sel')}
                      aria-expanded={open}
                      onClick={() => setExpandedDevices((prev) => ({ ...prev, [group.key]: !open }))}
                      title={group.name}
                    >
                      <ChevronRight size={12} className={cx('chat-device-chev', open && 'is-open')} aria-hidden />
                      <DevIcon size={13} className="chat-device-ic" aria-hidden />
                      <span className="chat-device-name">{group.name}</span>
                      <span className="chat-device-count">{group.agents.length}</span>
                      {!open && <Dot state={groupPresence} />}
                    </button>
                    {open && (
                      <div className="chat-device-agents">
                        {group.agents.map((agent) => renderAgentRow(agent, true))}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </section>
      <section className="chat-session-section" aria-label={t('chat.sessions.all')}>
        <div className={cx('chat-sessions-scroll', scrollbarVisible && 'is-scrollbar-visible')} onMouseEnter={showScrollbar} onMouseLeave={hideScrollbar}>
          {pinnedSessions.length > 0 && (
            <section className="chat-pinned-section" aria-label={t('chat.sessions.pinned')}>
              <div className="chat-list-heading">
                <button type="button" className="chat-section-toggle" aria-expanded={sectionsOpen.pinned}
                  data-collapsed={!sectionsOpen.pinned || undefined}
                  onClick={() => setSectionsOpen((current) => ({ ...current, pinned: !current.pinned }))}>
                  <span className="chat-agent-icon" aria-hidden><Pin size={13} strokeWidth={1.65} /></span>
                  <span className="chat-section-title">{t('chat.sessions.pinned')}</span>
                  <span className="chat-section-count">{pinnedSessions.length}</span>
                </button>
              </div>
              {sectionsOpen.pinned && <ul className="chat-sessions-all is-pinned-list">{pinnedSessions.map((session) => renderSessionRow(session, false))}</ul>}
            </section>
          )}
          <section className="chat-all-section" aria-label={t('chat.sessions.all')}>
            <div className="chat-list-heading">
              <button type="button" className="chat-section-toggle" aria-expanded={sectionsOpen.all}
                data-collapsed={!sectionsOpen.all || undefined}
                onClick={() => setSectionsOpen((current) => ({ ...current, all: !current.all }))}>
                <span className="chat-agent-icon" aria-hidden><List size={13} strokeWidth={1.65} /></span>
                <span className="chat-section-title">{t('chat.sessions.all')}</span>
                <span className="chat-section-count">{allCount}</span>
              </button>
          <div className="row gap-1" style={{ alignItems: 'center' }}>
          {onImportExternal && (
            <IconButton icon={Download} size={15} label={t('chat.import.open')} onClick={onImportExternal} />
          )}
          <div className="chat-view-wrap" ref={viewMenuRef}>
            <IconButton icon={MoreHorizontal} size={16} label={t('chat.list.options')} aria-expanded={viewMenu} onClick={() => setViewMenu((v) => !v)} />
            {viewMenu && (
              <div className="chat-view-menu" role="dialog" aria-label={t('chat.list.options')}>
                <div className="chat-view-section">
                  <div className="chat-view-label">{t('chat.group.title')}</div>
                  {(['all', 'agent', 'workspace'] as const).map((mode) => (
                    <button key={mode} type="button" role="menuitemradio" aria-checked={groupMode === mode}
                      className={cx('chat-view-option', groupMode === mode && 'is-on')}
                      onClick={() => { setGroupMode(mode); setViewMenu(false) }}>
                      {mode === 'all' ? <List size={14} aria-hidden /> : mode === 'agent' ? <Bot size={14} aria-hidden /> : <Folder size={14} aria-hidden />}
                      <span className="chat-view-option-label">{t('chat.group.' + mode)}</span>
                      {groupMode === mode && <Check size={13} aria-hidden className="chat-view-check" />}
                    </button>
                  ))}
                </div>
                <div className="chat-view-sep" />
                <div className="chat-view-section">
                  <div className="chat-view-label">{t('chat.filter.title')}</div>
                  {(['all', 'active', 'archived'] as const).map((mode) => (
                    <button key={mode} type="button" role="menuitemradio" aria-checked={filterMode === mode}
                      className={cx('chat-view-option', filterMode === mode && 'is-on')}
                      onClick={() => { setFilterMode(mode); setViewMenu(false) }}>
                      {mode === 'all' ? <Layers size={14} aria-hidden /> : mode === 'active' ? <Inbox size={14} aria-hidden /> : <Archive size={14} aria-hidden />}
                      <span className="chat-view-option-label">{t('chat.filter.' + mode)}</span>
                      {filterMode === mode && <Check size={13} aria-hidden className="chat-view-check" />}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          </div>
            </div>
            {sectionsOpen.all && (
              <ul className="chat-sessions-all">
                {groups.map((group, index) => (
                  <Fragment key={group.key}>
                    {group.label !== '' && <li className={cx('chat-group-title', index > 0 && group.deviceKey && group.deviceKey !== groups[index - 1]?.deviceKey && 'is-device-start')} role="presentation">
                      <button type="button" className="chat-group-toggle" aria-expanded={collapsedGroups[group.key] !== true}
                        data-collapsed={collapsedGroups[group.key] === true || undefined}
                        onClick={() => setCollapsedGroups((current) => ({ ...current, [group.key]: current[group.key] !== true }))}>
                        {group.agent ? <AgentIcon agent={group.agent} /> : <span className="chat-agent-icon" aria-hidden><Folder size={13} strokeWidth={1.65} /></span>}
                        <span className="chat-group-label">{group.label}</span>
                        {group.deviceName
                          ? <span className="chat-group-device" title={group.deviceName}>{group.deviceName}</span>
                          : <span className="chat-group-count">{group.items.length}</span>}
                      </button>
                    </li>}
                    {(collapsedGroups[group.key] !== true || group.label === '') && group.items.map((session) => renderSessionRow(session, group.label !== ''))}
                  </Fragment>
                ))}
                {allCount === 0 && pinnedSessions.length === 0 && <li className="chat-none">{t('chat.list.none')}</li>}
              </ul>
            )}
          </section>
        </div>
      </section>
    </nav>
  )
}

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
const viewPref = (): { group: 'all' | 'agent' | 'workspace'; filter: 'all' | 'active' | 'archived' } => { try { const v = JSON.parse(localStorage.getItem('aa.chat-list-view.v1') || '{}'); return { group: v.group === 'agent' || v.group === 'workspace' ? v.group : 'all', filter: v.filter === 'all' || v.filter === 'archived' ? v.filter : 'active' } } catch { return { group: 'all', filter: 'active' } } }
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
function Conversation({ session, agent, sessions, base, runs, loading, phone, initialPendingSend, pendingOpen = false, abortSendAt, onTitle, onNew, onCwd, onRename, onSessionsChanged, onStopExternal, onResult, onForkMessage, onArchive, onResizeInspector, go }: {
  session: Session; agent: Agent; sessions: Session[]; base: ChatMsg[]; runs: ReturnType<typeof useChatRuns>; loading: boolean; phone: boolean
  onNew: () => void; /** switch the session's working directory in place (PATCH /sessions/:id) */ onCwd: (cwd: string) => void
  onRename: (title: string) => void; onSessionsChanged: () => void
  onStopExternal: () => void; onResult: (id: string, text: string, on: boolean) => void; onForkMessage: (at?: number) => void; onArchive: () => void; go: PageProps['go']
  /** Drag handle for the right inspector width (kept on the desktop panes). */
  onResizeInspector?: (e: React.PointerEvent<HTMLDivElement>) => void
; onTitle?: (title: string) => void
  /** Hand-over from the draft page: its first message is already "sent" optimistically. */ initialPendingSend?: PendingSend
  /** Draft session is still being created on the hub (`POST /sessions` in flight): skip premature `/snapshot` 404s. */ pendingOpen?: boolean
  /** The first-message delivery failed: drop the optimistic bubble/working header and return the text to the composer. */ abortSendAt?: number }) {
  const t = useT(); const lang = useLang()
  const { toast, online, devices } = useStore()
  const agentDeviceOffline = agent.state === 'offline' || (!!agent.deviceId && devices.find((d) => d.id === agent.deviceId)?.state === 'offline')
  const deviceOnline = online && !agentDeviceOffline
  const tl = useTodoLaunch()
  const patchSession = useSessionPatch()
  const sid = session.id
  // Composer takeover: which pending request the user folded away (null = expanded). A new request expands.
  const [foldedDecision, setFoldedDecision] = useState<string | null>(null)
  // Optimistic send: bubble + ticking "working" header appear the instant send is pressed, before the hub/device react.
  // `turnBase` + `priorTurns` identify the turn this send creates so its header borrows our send time continuously
  // without restarting, and `anchorNodeId` lets us detect the echoed user message synchronously (no 1-frame double bubble).
  const [sendMark, setSendMark] = useState<{
    text: string
    attachments?: UserAttachment[]
    at: number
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
  // Right-hand inspector (contract §2): subagent catalog + files the agent opened. Enabled in demo mode too — the
  // pure derivation works on whatever events this conversation has; the hub API calls are inert without a hub.
  const inspector = useInspector({ sessionId: sid, events: events ?? [], enabled: !phone, deviceOnline, cwd: ls.meta?.cwd ?? session.cwd })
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
      const textMatch = n.text.trim() === needle && (!hasAtt || (n.attachments?.length ?? 0) > 0)
      if (!textMatch) continue
      if (startIdx > 0 || sendMark.anchorNodeId === null || n.at >= sendMark.at - 60_000) return true
    }
    return false
  }, [sendMark, viewNodes])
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
  const bareAgentId = (session.agentId.split(':').pop() ?? '').toLowerCase()
  const supportsLiveSteer = agent.steer !== undefined ? agent.steer : (bareAgentId === 'claude' || bareAgentId === 'codex')
  const isBusy = running || extBusy || showPendingHeader
  const canLiveCompact = agent.compact === true && !running && !showPendingHeader
  const queue = liveOn
    ? (ls.queue?.items ?? []).map((item) => ({
        id: item.inputId,
        text: item.preview?.trim() || '…',
        at: item.enqueuedAt ?? Date.now(),
      }))
    : runs.data.queue[sid] ?? []
  const cli = agent.kind === 'cli' || agent.kind === 'device-bot'
  const prefs = runs.data.prefs[sid] ?? defaultPrefs(!!session.writes)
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
  const window_ = engine.models.find((m) => m.id === (prefs.model ?? engine.models[0].id))?.window ?? 200_000
  const hasRealUsage = tr.usage?.used !== undefined && (tr.usage.window ?? window_) > 0
  const usage = hasRealUsage
    ? { used: tr.usage!.used!, window: tr.usage!.window ?? window_, real: true }
    : cli ? { used: estimateTokens(tr.nodes), window: window_, real: false } : undefined
  // Live model / effort: the device catalogue is the only source of options; the session meta is the current truth.
  const catalog = useAgentCatalog(liveOn && agent.deviceId && deviceOnline ? agent.id : undefined, agent.deviceId)
  const liveModelValue = ls.meta?.model ?? session.model ?? (runtimeInfo?.k === 'info' ? runtimeInfo.model : undefined)
  const liveEffortValue = ls.meta?.effort ?? session.effort ?? (runtimeInfo?.k === 'info' ? runtimeInfo.effort : undefined)
  const catalogNote = !deviceOnline ? t('pick.offline') : catalog.loading ? t('cx.model.loading') : catalog.error ? errText(t, catalog.error.code) : catalog.data && !catalog.data.canSwitch ? t('cx.model.nextSession') : undefined
  const configureSession = (patch: { model?: string; effort?: string }) => {
    if (catalog.data && !catalog.data.canSwitch) { toast(t('cx.model.nextSession')); return }
    void patchSession(sid, patch)
      .then(() => { void catalog.refresh(); onSessionsChanged() })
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
  const notes = [
    !online ? t('chat.netOffline', { name: agent.name }) : offline ? t(liveOn ? 'live.chat.offline' : 'chat.offlineQueue', { name: agent.name }) : extBusy ? t('chat.runningQueue') : awaitingStart ? t('chat.waitingStart', { name: agent.name }) : '',
  ].filter(Boolean)
  const roReason = !isBotAgent && cli && offline ? t('cx.ro.offline', { name: agent.name }) : ''
  const liveUi = (rid: string) => dockUi(t, ls.answers.stateOf(rid), () => { void ls.answers.recheck(rid) })
  // ONE pending queue for the session: fold-order requests (question, approval, unknown) merged with the
  // late-join snapshot (`pendingRequestDetails`) and de-duplicated by request id. Agent kind never branches here.
  const pending = useMemo<DecisionItem[]>(() => {
    const items: DecisionItem[] = []
    for (const n of tr.nodes) {
      if (n.k === 'question' && !n.answers && !n.expired) items.push({ kind: 'question', id: n.id, at: n.at, node: n })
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
    }
    : {
      decide: (node, d, _optionId, message) => { runs.answerApproval(sid, node.id, d); if (message) runs.send(sid, message) },
      answer: (node, labels) => runs.answerQuestion(sid, node.id, labels),
    }
  // Folded state is per current request: answering it reveals the next one expanded.
  const decisionHead = pending[0]?.id
  // Phone: the decision starts folded into a banner (tap → bottom sheet); desktop starts expanded in the composer seat.
  const folded = decisionHead !== undefined && (phone ? foldedDecision !== 'open:' + decisionHead : foldedDecision === decisionHead)

  const send = (text: string, attachments: UserAttachment[], when?: 'now' | 'after_turn') => {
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
      const markOptimistic = !running && !showPendingHeader && when !== 'after_turn'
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
          turnBase: lastTurnNumber + 1,
          priorTurns,
          anchorNodeId: viewNodes.at(-1)?.id ?? null,
        })
      }
      ls.send(body, when ?? 'now', wireAttachments.length ? wireAttachments : undefined).then((r) => {
        if (r.landed === 'queue') {
          if (markOptimistic) setSendMark((cur) => (cur?.at === sentAt ? undefined : cur))
          toast(t('chat.queued.toast'))
        } else if (r.landed === 'rejected') {
          if (markOptimistic) setSendMark((cur) => (cur?.at === sentAt ? undefined : cur))
          toast(t('live.chat.rejected', { reason: r.reason ?? r.code ?? '' }), { tone: 'danger' })
        }
        onSessionsChanged()
      })
        .catch((e) => {
          if (markOptimistic) setSendMark((cur) => (cur?.at === sentAt ? undefined : cur))
          toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })
        })
      return
    }
    if (runs.send(sid, body, attachments.length ? attachments : undefined) === 'queued') toast(t('chat.queued.toast'))
  }
  const stop = () => { if (liveOn) { void ls.stop().catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })) } else if (running) runs.stop(sid); else if (extBusy) onStopExternal() }
  const editQueuedItem = (id: string, text: string) => {
    const trimmed = text.trim()
    if (!trimmed) return
    if (liveOn) {
      void ls.editQueued(id, trimmed).catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }))
    } else {
      runs.setQueue(sid, (q) => q.map((x) => (x.id === id ? { ...x, text: trimmed } : x)))
    }
  }
  const removeQueuedItem = (id: string) => {
    if (liveOn) {
      void ls.withdrawQueued(id).catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }))
    } else {
      runs.setQueue(sid, (q) => q.filter((x) => x.id !== id))
    }
  }
  const steerQueuedItem = (id: string) => {
    if (liveOn) {
      void ls.steerQueued(id).catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }))
    } else if (!runs.steer(sid, id)) {
      toast(t('cx.queue.noSteer'))
    }
  }

  const composer = (
    <Composer name={isBotAgent ? agent.name : sessionTitle(session.title, t)} cli={cli} engineId={engine.id} sessionId={sid} liveUpload={liveOn} draft={draft} onDraft={(d) => runs.setDraft(sid, d)} prefs={prefs}
      // Bot: platform tools granted per device — never the CLI "read-only" line (§6.4). Model/effort still come from the catalogue.
      runtime={liveOn ? { model: liveModelValue ?? agent.model, permission: isBotAgent ? '' : t('cx.perm.' + (ls.meta?.permissionMode ?? session.permissionMode ?? (session.writes ? 'write' : 'read'))), hint: t('cx.model.current') } : undefined}
      catalog={liveOn && catalog.data ? { ...catalog.data, model: liveModelValue ?? catalog.data.model, effort: liveEffortValue ?? catalog.data.effort, loading: catalog.loading } : undefined}
      catalogNote={catalogNote} onConfigure={configureSession}
      onPrefs={(p) => runs.setPrefs(sid, !!session.writes, p)} busy={isBusy} canSteer={isBusy && cli && (!liveOn || supportsLiveSteer)} canCompact={liveOn ? canLiveCompact : true} disabled={!online} notes={notes}
      onSend={send} onStop={stop} onCommand={(c) => { if (c === 'compact') { if (!liveOn) runs.compact(sid); else if (canLiveCompact) send('/compact', []) } else if (c === 'stop') stop(); else if (c === 'new') onNew() }} usage={usage}
      allowNew={!isBotAgent}
      permissionControl={liveOn && !isBotAgent ? <PermissionControl mode={ls.meta?.permissionMode ?? session.permissionMode ?? (session.writes ? 'write' : 'read')} disabled={running || offline}
        onChange={(mode) => { void patchSession(sid, { permissionMode: mode }).then(onSessionsChanged).catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })) }} /> : undefined}
      footerControls={liveOn && !isBotAgent ? <WorkspaceControl deviceId={agent.deviceId ?? undefined} cwd={ls.meta?.cwd ?? session.cwd}
        disabled={workspaceDisabled} disabledReason={workspaceReason}
        // Switch the working directory *in place* (PATCH cwd); a new session is never created from here.
        onChange={(cwd) => onCwd(cwd)} /> : undefined}
      attachDisabled={liveOn && offline ? t('live.chat.offline', { name: agent.name }) : undefined} quote={replyTo ? { text: replyTo.text, id: replyTo.id, onClear: () => setReplyTo(null) } : undefined} />
  )
  return (
    <>
    <WindowBarContent slot="tools">
      {liveConn && liveConn !== 'live' && <ConnBadge state={liveConn} lastLiveAt={liveLastLiveAt ?? undefined} onRetry={() => ls.retry()} />}
    </WindowBarContent>
    <WindowBarContent slot="panel">
      {inspector.wide && <IconButton className="strip-action" size={18} icon={PanelRight} label={t('insp.toggle')}
        aria-expanded={inspector.visible} aria-pressed={inspector.visible} onClick={inspector.togglePanel} />}
    </WindowBarContent>
    <section className="chat-conv" aria-label={t('chat.conv.label', { name: isBotAgent ? agent.name : sessionTitle(session.title, t) })}>
      <TodoStrip todos={todos} onOpenTodo={() => go('today')} />
      <Transcript nodes={viewNodes} turns={displayTurns} sessions={sessions} running={running} pendingSend={pendingForTranscript} pendingTurn={matchedTurn} chiefSession={isBotAgent} canResult={todos.length > 0} onResult={onResult} onForkMessage={onForkMessage} onReplyMessage={setReplyTo} go={go}
        onOpenFile={inspector.openFile}
        onOpenSubagent={inspector.openSubagent}
        onOpenDiff={inspector.openDiff}
        onOpenTerminal={inspector.openTerminal}
        onOpenUrl={inspector.openUrl}
        hasMoreHistory={liveOn ? ls.hasMoreHistory : false} loadingHistory={liveOn ? ls.loadingOlder : false} onLoadOlder={liveOn ? () => void ls.loadOlder() : undefined}
        loading={(liveOn ? ls.loading : loading) ? <div className="chat-msgs stack gap-4"><Skeleton w="60%" h={18} /><Skeleton w="90%" h={40} /><Skeleton w="40%" h={18} /></div> : null}
        empty={<EmptyState icon={CornerDownRight} title={t('chat.empty.title2')} body={t('chat.empty.body2', { name: agent.name })} />} />
      {pending.length > 0 ? (
        <>
          <QueueDock items={queue} canSteer={running && cli && (!liveOn || supportsLiveSteer)}
            onEdit={editQueuedItem}
            onRemove={removeQueuedItem}
            onSteer={steerQueuedItem} />
          {/* DSH parity: the decision panel takes the composer seat (same place, same width) instead of a timeline card. */}
          <PendingDecisions items={pending} handlers={decisionHandlers} collapsed={folded} sheet={phone}
            onToggle={(next) => setFoldedDecision(phone ? (!next && decisionHead ? 'open:' + decisionHead : null) : next && decisionHead ? decisionHead : null)} />
          {folded ? (
            <div className="chat-bottom-dock">
              <OrcaDockedTaskList nodes={viewNodes} running={running} />
              {composer}
            </div>
          ) : null}
        </>
      ) : roReason && !running ? (
        <ReadOnlyDock reason={roReason} actionLabel={t('cx.ro.settings')} onAction={() => go('settings', 'agents')} />
      ) : (
        <div className="chat-bottom-dock">
          <OrcaDockedTaskList nodes={viewNodes} running={running} />
          <QueueDock items={queue} canSteer={running && cli && (!liveOn || supportsLiveSteer)}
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
    </section>
    {inspector.visible && onResizeInspector && <div className="chat-resizer" role="separator" aria-orientation="vertical" aria-label={t('chat.resize.inspector')} onPointerDown={onResizeInspector} />}
    {inspector.wide && !phone && <Inspector store={inspector} sessionId={sid} sessionEngineRef={ls.meta?.engineRef ?? session.engineRef} agentId={session.agentId} deviceId={agent.deviceId ?? undefined} cwd={ls.meta?.cwd ?? session.cwd} events={events ?? []} go={go} />}
    </>
  )
}
