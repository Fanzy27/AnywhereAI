/**
 * 对话 (Chat) — the single question this screen answers:
 * 「我想让总管 / 某个 Agent（的某个会话）做点什么，或者问它点什么」
 *
 * Model: Agent → Sessions. Device CLIs (Claude Code, Codex, dsh) are natively multi-session (session id + working dir);
 * Chief keeps a default long-lived session and supports new threads. A session can be started by you, by Chief, or on the device itself (discovered).
 * Chief can message any session; those messages are labelled "Chief →" so you always know who said what.
 *
 * Visual rules (DESIGN.md §5.1 de-noise): no bubbles for agent text, no icon plates, no boxes for informational
 * attachments (steps / writes / receipts are single grey lines). The only card on this screen is an actionable proposal.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Archive, ArrowLeft, Bot, Check, ChevronDown, ChevronRight, Circle, CornerDownRight, Cpu, FileText, FolderGit2, FolderOpen, House, Laptop, Lock, Menu, MoreHorizontal, Plus, Search, Send, Server, Sparkles, Square, Terminal, Undo2 } from 'lucide-react'
import './chat.css'
import type { PageProps } from '../../App'
import type { Agent, ChatMsg, Session } from '../../data/types'
import { NOW, localIso } from '../../data/mock'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { relTime, fullDate } from '../../lib/format'
import { useBreakpoint } from '../../lib/router'
import { Button, Dot, EmptyState, IconButton, Overlay, Skeleton, cx } from '../../ui'
import { useTodoLaunch } from '../../lib/todoSessions'
import { ENGINES, PLATFORM_ENGINE } from '../../lib/agentAdapter'
import { chatToEvents, estimateTokens, foldEvents, type UserAttachment } from '../../lib/agentEvents'
import { onPrefill, takePrefills } from '../../features/chat/prefill'
import { useChatRuns, defaultPrefs } from '../../features/chat/useChatRuns'
import { Transcript } from '../../features/chat/Transcript'
import { Composer } from '../../features/chat/Composer'
import { ConnectAgent } from '../../features/chat/ConnectAgent'
import { ApprovalDock, GenericPendingDock, QuestionDock, QueueDock, ReadOnlyDock, TodoStrip } from '../../features/chat/docks'
import { dockUi } from '../../features/chat/answerUi'
import { pendingCards } from '../../lib/api/answers'
import { extraChat, reply, suggestions } from './data'
// live mode (opt-in, Settings > Server): real hub data through a thin adapter; every branch below is inert while no hub is configured
import { useLiveMode, hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { useLiveAgents, useLiveSessions, useLiveSession, openLiveSession } from '../../features/live/useLive'
import { ConnBadge } from '../../features/live/ConnBadge'
import { errText } from '../../features/live/errors'

type SavedChatState = { created: Session[]; archived: string[]; activity: Record<string, string> }
const CHAT_STATE_KEY = 'anywhereai.chat.sessions.v1'
function readSavedChatState(): Partial<SavedChatState> {
  try {
    const value = JSON.parse(localStorage.getItem(CHAT_STATE_KEY) || '{}') as Partial<SavedChatState>
    return value && typeof value === 'object' ? value : {}
  } catch { return {} }
}

const NO_CHAT: ChatMsg[] = []
function useLoading(ms = 280) {
  const [l, setL] = useState(true)
  useEffect(() => { const id = window.setTimeout(() => setL(false), ms); return () => window.clearTimeout(id) }, [ms])
  return l
}

export default function Page({ param, go }: PageProps) {
  const { agents: demoAgents, sessions: demoSessions, chat: demoChat, lang, stopSession, toast, markResult: storeMarkResult } = useStore()
  const t = useT()
  const liveOn = useLiveMode()
  const liveAgents = useLiveAgents(), liveSessions = useLiveSessions()
  const agents = liveOn ? liveAgents.data : demoAgents
  const baseSessions = liveOn ? liveSessions.data : demoSessions
  const chat = liveOn ? NO_CHAT : demoChat
  const tl = useTodoLaunch()
  const bp = useBreakpoint()
  const phone = bp === 'phone'
  const loading = useLoading() || (liveOn && liveSessions.loading)
  const [saved] = useState(readSavedChatState)
  const [created, setCreated] = useState<Session[]>(() => saved.created ?? [])
  const [archived, setArchived] = useState<string[]>(() => saved.archived ?? [])
  const [activity, setActivity] = useState<Record<string, string>>(() => saved.activity ?? {})
  const [showNavigation, setShowNavigation] = useState(false)
  const [newFor, setNewFor] = useState<Agent | null>(null)

  useEffect(() => {
    try { localStorage.setItem(CHAT_STATE_KEY, JSON.stringify({ created, archived, activity })) } catch { /* Keep the current tab usable when storage is unavailable. */ }
  }, [created, archived, activity])

  const allSessions = useMemo(() => (liveOn ? baseSessions : [...baseSessions, ...created]), [baseSessions, created, liveOn])
  const ordered = useMemo(() => [...agents].sort((a, b) => (a.kind === 'super' ? -1 : b.kind === 'super' ? 1 : 0)), [agents])

  const base = useCallback((s: Session): ChatMsg[] => {
    const all = [...chat, ...(s.id === 'se_chief' ? extraChat(lang) : [])].filter((m) => (m.sessionId ?? 'se_chief') === s.id)
    return all.sort((x, y) => (x.at < y.at ? -1 : 1))
  }, [chat, lang])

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
  // text queued by other pages (Settings → Home → Ask the agent): becomes the composer draft of that session
  const { setDraft } = runs
  useEffect(() => {
    const apply = () => { for (const [sid, text] of takePrefills()) setDraft(sid, { text, attachments: [] }) }
    apply(); return onPrefill(apply)
  }, [setDraft])

  // Effective session state: a live local run overrides the seeded demo state.
  const runState = useMemo(() => {
    const m: Record<string, 'running' | 'waiting_user'> = {}
    for (const [sid, evs] of Object.entries(runs.data.events)) { const st = foldEvents(evs).state; if (st !== 'idle') m[sid] = st }
    return m
  }, [runs.data.events])
  const sessions = useMemo(() => allSessions.map((s) => ({ ...s, lastAt: activity[s.id] ?? s.lastAt, ...(runState[s.id] ? { state: runState[s.id] } : runs.data.events[s.id] && s.state === 'running' ? { state: 'idle' as const } : {}), ...(archived.includes(s.id) ? { state: 'archived' as const } : {}) })), [allSessions, archived, activity, runState, runs.data.events])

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
  const selected = bySession && bySession.state !== 'archived' ? bySession : byAgent ?? (!param && !phone ? sessions.filter((s) => s.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0] : undefined)
  const selAgent = selected ? agents.find((a) => a.id === selected.agentId) : undefined
  const selectedAgentId = selected?.agentId ?? (agents.some((a) => a.id === param) ? param : undefined)
  const newSessionAgent = ordered.find((a) => a.id === selectedAgentId) ?? ordered[0]
  const { markRead } = runs
  const selId = selected?.id
  useEffect(() => { if (selId) markRead(selId) }, [selId, markRead, runs.data.events])

  const quickNewRef = useRef<(a?: Agent) => void>(() => {})
  useEffect(() => {
    const openNew = () => quickNewRef.current(newSessionAgent)
    window.addEventListener('anywhereai:new-chat', openNew)
    return () => window.removeEventListener('anywhereai:new-chat', openNew)
  }, [newSessionAgent])


  // One click = a new session with defaults (the agent/chief titles it after the first message). Already in a blank session: do nothing.
  const quickNew = (a?: Agent) => {
    if (!a) return
    const blank = selected && (runs.data.events[selected.id]?.length ?? 0) === 0 && base(selected).length === 0 && !runs.data.queue[selected.id]?.length
    if (blank) { document.querySelector<HTMLTextAreaElement>('.chat-conv textarea')?.focus(); return }
    const mine = sessions.filter((s) => s.agentId === a.id && s.cwd && s.state !== 'archived').sort((x, y) => y.lastAt.localeCompare(x.lastAt))
    const cwd = mine[0]?.cwd ?? ''
    const taken = cwd ? sessions.some((s) => s.cwd === cwd && s.writes && s.state !== 'archived') : false
    createSession(a, '', cwd, !taken)
  }
  quickNewRef.current = quickNew
  const createSession = (a: Agent, title: string, cwd: string, writes: boolean) => {
    if (liveOn) {
      if (!a.deviceId) { toast(t('live.chat.noDevice')); return }
      openLiveSession({ deviceId: a.deviceId, agentId: a.id, ...(cwd ? { cwd } : {}), writes, ...(title ? { title } : {}) })
        .then((s) => { void liveSessions.refresh(); setShowNavigation(false); setNewFor(null); go('chat', s.id) })
        .catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }))   // E_WRITE_LEASE_TAKEN, E_DEVICE_OFFLINE, ...
      return
    }
    const previous = Math.max(NOW.getTime(), ...sessions.map((session) => new Date(session.lastAt).getTime()).filter(Number.isFinite))
    const s: Session = { id: `se_new_${Date.now()}`, agentId: a.id, title: title || t('chat.new.untitled'), cwd: cwd || undefined, state: 'idle', startedBy: 'you', writes, lastAt: localIso(new Date(previous + 1000)) }
    setCreated((c) => [...c, s]); setShowNavigation(false); setNewFor(null); go('chat', s.id)
  }

  const previews = useMemo(() => {
    const m = new Map<string, string>()
    for (const [sid, evs] of Object.entries(runs.data.events)) for (let i = evs.length - 1; i >= 0; i--) { const e = evs[i]; if ((e.t === 'text.delta' || e.t === 'user') && e.text.trim()) { m.set(sid, e.text.trim().replace(/\s+/g, ' ')); break } }
    return m
  }, [runs.data.events])

  return (
    <div className={cx('page page-full chat', phone && 'chat-phone', bp === 'tablet' && 'chat-tablet')}>
      {(!phone || !selected || showNavigation) && (
        <>
        {phone && (!selected || showNavigation) && <div className="chat-nav-head"><ChatTools go={go} onNew={() => quickNew(newSessionAgent)} />{selected && <IconButton icon={ArrowLeft} label={t('chat.back')} onClick={() => setShowNavigation(false)} />}</div>}
        <SessionList agents={ordered} sessions={sessions} messages={chat} unread={runs.data.unread} previews={previews} selectedId={selected?.id} selectedAgentId={selectedAgentId} loading={loading}
          onPick={(id) => { setShowNavigation(false); go('chat', id) }} onPickAgent={(agent) => { setShowNavigation(false); const latest = sessions.filter((session) => session.agentId === agent.id && session.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]; if (latest) go('chat', latest.id); else { go('chat', agent.id); setNewFor(agent) } }} />
        </>
      )}
      {!phone && !selected && <section className="chat-no-selection"><div className="chat-empty-tools"><ChatTools go={go} onNew={() => quickNew(newSessionAgent)} /></div><h2>{selectedAgentId ? t('chat.empty.agent.title', { name: ordered.find((agent) => agent.id === selectedAgentId)?.name ?? '' }) : t('chat.empty.choose.title')}</h2><p>{t('chat.empty.choose.body')}</p></section>}
      {selected && selAgent && (!phone || !showNavigation) && (
        <Conversation key={selected.id} session={selected} agent={selAgent} sessions={sessions} base={base(selected)} runs={runs} loading={loading} phone={phone}
          onBack={() => setShowNavigation(true)} onNew={() => quickNew(selAgent)} go={go}
          onTitle={(title) => setCreated((c) => c.map((s) => (s.id === selected.id && s.title === t('chat.new.untitled') ? { ...s, title } : s)))}
          onStopExternal={() => { stopSession(selected.id); setCreated((current) => current.map((s) => s.id === selected.id ? { ...s, state: 'idle' } : s)) }}
          onResult={(id, text, on) => { runs.markResult(selected.id, id, on); storeMarkResult(selected.id, { id, text }, on) }}
          onArchive={() => { if (liveOn) void hubClient.post(`/api/v1/sessions/${encodeURIComponent(selected.id)}/archive`, {}).then(() => liveSessions.refresh()).catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })); const next = sessions.filter((session) => session.agentId === selAgent.id && session.id !== selected.id && session.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]; runs.stop(selected.id); setArchived((x) => [...x, selected.id]); tl.syncSession(selected.id, 'archived'); toast(t('chat.archived.toast'), { undo: () => { setArchived((x) => x.filter((y) => y !== selected.id)); tl.syncSession(selected.id) } }); go('chat', next?.id ?? selAgent.id) }} />
      )}
    </div>
  )
}

function ChatTools({ go, onNew }: { go: PageProps['go']; onNew: () => void }) {
  const t = useT(); const { setCommandOpen } = useStore()
  return <div className="chat-tools">
    <IconButton icon={House} label={t('nav.today')} onClick={() => go('today')} />
    <IconButton icon={FolderOpen} label={t('nav.docs')} onClick={() => go('docs')} />
    <IconButton icon={Search} label={t('shell.search')} onClick={() => setCommandOpen(true)} />
    <IconButton icon={Plus} label={t('chat.new.button')} onClick={onNew} />
  </div>
}

/* ---------------- Compact Agent picker + one globally time-sorted session list ---------------- */
function SessionList({ agents, sessions, messages, unread, previews, selectedId, selectedAgentId, loading, onPick, onPickAgent }: { agents: Agent[]; sessions: Session[]; messages: ChatMsg[]; unread: Record<string, boolean>; previews: Map<string, string>; selectedId?: string; selectedAgentId?: string; loading: boolean; onPick: (id: string) => void; onPickAgent: (agent: Agent) => void }) {
  const t = useT(); const lang = useLang()
  if (loading) return <nav className="chat-list" aria-label={t('chat.list.label')}><div className="stack gap-3" style={{ padding: 'var(--s4)' }}>{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} w={85 - i * 9 + '%'} />)}</div></nav>

  const visibleSessions = sessions.filter((session) => session.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))
  const previewBySession = new Map<string, string>()
  for (const message of [...messages].sort((a, b) => b.at.localeCompare(a.at))) {
    const id = message.sessionId ?? 'se_chief'
    if (message.text.trim() && !previewBySession.has(id)) previewBySession.set(id, message.text.trim().replace(/\s+/g, ' '))
  }
  return (
    <nav className="chat-list" aria-label={t('chat.list.label')}>
      <section className="chat-agent-section" aria-label={t('chat.agents')}>
        <div className="chat-list-heading"><h3>{t('chat.agents')}</h3></div>
        <div className="chat-agent-list">
          {agents.map((agent) => {
            const latest = visibleSessions.find((session) => session.agentId === agent.id)
            return <button key={agent.id} className={cx('chat-agent-row', selectedAgentId === agent.id && 'is-sel')} aria-label={`${agent.name} · ${t(`status.agent.${agent.state}`)}`} aria-current={selectedAgentId === agent.id ? 'true' : undefined} onClick={() => onPickAgent(agent)} title={`${agent.role} · ${t(`status.agent.${agent.state}`)}`}>
              <AgentIcon agent={agent} />
              <span className="chat-agent-copy"><span>{agent.name}</span><span className="chat-agent-status"><Dot state={agent.state} />{t(`status.agent.${agent.state}`)}</span></span>
              {latest && <span className="chat-agent-session-dot"><StateDot s={latest} /></span>}
            </button>
          })}
        </div>
      </section>
      <section className="chat-session-section" aria-label={t('chat.sessions.all')}>
        <div className="chat-list-heading"><h3>{t('chat.sessions.all')}</h3><span>{visibleSessions.length}</span></div>
        <ul className="chat-sessions-all">
          {visibleSessions.map((session) => {
            const agent = agents.find((item) => item.id === session.agentId)
            const preview = previews.get(session.id) || previewBySession.get(session.id) || ''
            return <li key={session.id}>
              <button className={cx('chat-session-row', session.id === selectedId && 'is-sel')} aria-current={session.id === selectedId ? 'true' : undefined} onClick={() => onPick(session.id)}
                title={[session.startedBy === 'chief' ? t('chat.by.chief') : session.startedBy === 'device' ? t('chat.by.device') : t('chat.by.you'), session.cwd].filter(Boolean).join(' · ')}>
                <AgentIcon agent={agent} />
                {unread[session.id] && <span className="chat-unread" role="img" aria-label={t('cx.unread')} />}<span className="chat-session-copy"><span className="chat-session-title" style={unread[session.id] ? { fontWeight: 600 } : undefined}>{session.title}</span><span className="chat-session-preview">{agent?.name}{preview ? ' · ' + preview : ''}</span></span>
                <time className="chat-session-time" dateTime={session.lastAt} title={fullDate(session.lastAt, lang)}>{relTime(session.lastAt, lang).replace(/ ?(ago|前)$/, '')}</time>
              </button>
            </li>
          })}
          {!visibleSessions.length && <li className="chat-none">{t('chat.list.none')}</li>}
        </ul>
      </section>
    </nav>
  )
}

function AgentIcon({ agent }: { agent?: Agent }) {
  const Icon = agent?.kind === 'super' ? Sparkles : agent?.kind === 'cli' ? Terminal : agent?.kind === 'external' ? Cpu : agent?.kind === 'server-bot' ? Server : Bot
  return <span className="chat-agent-icon" aria-hidden><Icon size={18} strokeWidth={1.75} /></span>
}

/** Session state as a single dot with an accessible label; idle sessions get an invisible spacer so titles align. */
function StateDot({ s }: { s: Session }) {
  const t = useT()
  const map = { waiting_user: ['waiting_user', 'chat.s.waiting'], running: ['working', 'chat.s.running'], queued: ['offline', 'chat.s.queued'] } as const
  const m = map[s.state as keyof typeof map]
  if (!m) return <span className="chat-dot-spacer" aria-hidden />
  return <span className="chat-sdot" role="img" aria-label={t(m[1])} title={t(m[1])}><Dot state={m[0]} /></span>
}

/* ---------------- conversation ---------------- */
function Conversation({ session, agent, sessions, base, runs, loading, phone, onTitle, onBack, onNew, onStopExternal, onResult, onArchive, go }: {
  session: Session; agent: Agent; sessions: Session[]; base: ChatMsg[]; runs: ReturnType<typeof useChatRuns>; loading: boolean; phone: boolean
  onBack: () => void; onNew: () => void; onStopExternal: () => void; onResult: (id: string, text: string, on: boolean) => void; onArchive: () => void; go: PageProps['go']
; onTitle?: (title: string) => void}) {
  const t = useT(); const lang = useLang()
  const { toast, online } = useStore()
  const tl = useTodoLaunch()
  const sid = session.id
  const [menu, setMenu] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menu) return
    const outside = (e: PointerEvent) => { if (!menuRef.current?.contains(e.target as Node)) setMenu(false) }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { setMenu(false); menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus() } }
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [menu])

  const liveOn = useLiveMode()
  const ls = useLiveSession(liveOn ? sid : undefined)
  const events = liveOn ? ls.events : runs.data.events[sid]
  const tr = useMemo(() => foldEvents([...chatToEvents(base), ...(events ?? [])]), [base, events])
  const running = liveOn ? (ls.meta?.state ?? session.state) === 'running' || tr.state === 'running' : runs.live.includes(sid)
  const extBusy = !running && session.state === 'running' && agent.kind !== 'super'
  const queue = liveOn ? [] : runs.data.queue[sid] ?? []   // live: the hub owns the queue (ls.queue / session.queued)
  const cli = agent.kind === 'cli' || agent.kind === 'device-bot'
  const prefs = runs.data.prefs[sid] ?? defaultPrefs(!!session.writes)
  const draft = runs.data.drafts[sid] ?? { text: '', attachments: [] }
  const todos = tl.todosOf(sid)
  const chief = agent.kind === 'super'
  const engine = !cli ? PLATFORM_ENGINE : ENGINES.find((e) => agent.name.toLowerCase().includes(e.command.split(' ')[0]) || e.models.some((m) => m.id === agent.model)) ?? ENGINES[0]
  const window_ = engine.models.find((m) => m.id === (prefs.model ?? engine.models[0].id))?.window ?? 0
  const usage = cli ? { used: tr.usage?.used ?? estimateTokens(tr.nodes), window: tr.usage?.window ?? window_ } : undefined
  const offline = agent.state === 'offline'
  const liveConn = liveOn ? ls.conn : undefined
  const liveLastLiveAt = liveOn ? ls.lastLiveAt : null
  const notes = [
    !online ? t('chat.netOffline', { name: agent.name }) : offline ? t('chat.offlineQueue', { name: agent.name }) : extBusy ? t('chat.runningQueue') : '',
  ].filter(Boolean)
  const holder = cli && session.writes && session.cwd ? sessions.find((x) => x.cwd === session.cwd && x.writes && x.id !== session.id && x.state !== 'archived' && x.startedBy !== 'device') : undefined
  const roReason = cli && offline ? t('cx.ro.offline', { name: agent.name }) : holder ? t('cx.ro.lease', { title: holder.title }) : ''
  const liveUi = (rid: string) => dockUi(t, ls.answers.stateOf(rid), () => { void ls.answers.recheck(rid) })
  // Live, late-joining client: the snapshot lists requests the folded transcript has no node for (raised before the window). Render what the summary
  // holds (real options / question texts) or degrade to a generic "open it on the device" card; never invent options.
  const knownIds = new Set(tr.nodes.flatMap((n) => (n.k === 'approval' || n.k === 'question' ? [n.id] : [])))
  const lateCard = liveOn && !tr.pendingApproval && !tr.pendingQuestion ? pendingCards(ls.pending, knownIds)[0] : undefined
  const unknownId = liveOn ? tr.pendingUnknown?.id ?? (lateCard?.kind === 'unknown' ? lateCard.id : undefined) : undefined
  const dock = !lateCard ? null
    : lateCard.kind === 'approval' ? <ApprovalDock node={{ k: 'approval', id: lateCard.id, action: '', options: lateCard.options.filter((o): o is { id: string; kind: 'allow_once' | 'allow_always' | 'deny'; name: string } => o.kind === 'allow_once' || o.kind === 'allow_always' || o.kind === 'deny'), state: 'pending', at: 0, turn: 0 }}
        onDecide={(d, optionId) => void ls.answers.submit(lateCard.id, { decision: d, ...(optionId ? { optionId } : {}) })} ui={liveUi(lateCard.id)} />
    : lateCard.kind === 'question' ? <QuestionDock node={{ k: 'question', id: lateCard.id, questions: lateCard.questions.map((q) => ({ ...q, options: [] })), at: 0, turn: 0 }} onAnswer={(_l, ids) => void ls.answers.submit(lateCard.id, { answers: ids })} ui={liveUi(lateCard.id)} />
    : null
  // an unknown kind cannot be answered here: a card above the composer (the composer stays usable; the request may be stale)
  const generic = unknownId ? <GenericPendingDock id={unknownId} ui={{ ...liveUi(unknownId), busy: false, recheck: { label: t('live.answer.recheck'), busy: ls.answers.stateOf(unknownId).phase === 'rechecking', onClick: () => { void ls.answers.recheck(unknownId) } } }} /> : null
  const suggest = tr.nodes.length === 0 ? suggestions(lang, agent.kind).slice(0, 3) : undefined

  const send = (text: string, attachments: UserAttachment[]) => {
    const body = text || attachments.map((a) => a.name).join(', ')
    // The agent (or the chief) names an untitled session from its first message; mocked here as a short summary of it.
    if (session.title === t('chat.new.untitled')) onTitle?.(body.replace(/\s+/g, ' ').trim().slice(0, 28))
    if (liveOn) {
      // attachments are not part of the hub message API yet (InputAttachment needs a blob ref): text only
      ls.send(body).then((r) => { if (r.landed === 'queue') toast(t('chat.queued.toast')); else if (r.landed === 'rejected') toast(t('live.chat.rejected', { reason: r.reason ?? r.code ?? '' }), { tone: 'danger' }) })
        .catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' }))
      return
    }
    if (runs.send(sid, body, attachments.length ? attachments : undefined) === 'queued') toast(t('chat.queued.toast'))
  }
  const stop = () => { if (liveOn) { void ls.stop().catch((e) => toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })) } else if (running) runs.stop(sid); else if (extBusy) onStopExternal() }

  return (
    <section className="chat-conv" aria-label={t('chat.conv.label', { name: chief ? agent.name : session.title })}>
      <header className="chat-head">
        {phone && <IconButton icon={Menu} label={t('chat.list.label')} onClick={onBack} />}
        {session.cwd && <span className="chat-workspace clamp-1" title={session.cwd}><FolderGit2 size={14} aria-hidden />{session.cwd}</span>}
        <span className="grow" />
        {liveConn && <ConnBadge state={liveConn} lastLiveAt={liveLastLiveAt ?? undefined} onRetry={() => ls.retry()} />}
        <ChatTools go={go} onNew={onNew} />
        <div className="chat-menu-wrap" ref={menuRef}>
          <IconButton icon={MoreHorizontal} label={t('common.more')} aria-expanded={menu} onClick={() => setMenu(!menu)} />
          {menu && <div className="chat-menu" role="menu">
            {session.taskId && <button role="menuitem" onClick={() => { setMenu(false); go('console', 'tasks') }}>{t('chat.menu.task')}</button>}
            <button role="menuitem" onClick={() => { setMenu(false); go('settings', 'agents') }}>{t('chat.menu.agent')}</button>
            <button role="menuitem" onClick={() => { setMenu(false); onArchive() }}><Archive size={14} aria-hidden />{t('chat.menu.archive')}</button>
          </div>}
        </div>
      </header>
      <TodoStrip todos={todos} onOpenTodo={() => go('today')} />
      <Transcript nodes={tr.nodes} running={running} chiefSession={chief} canResult={todos.length > 0} onResult={onResult} go={go}
        loading={loading ? <div className="chat-msgs stack gap-4"><Skeleton w="60%" h={18} /><Skeleton w="90%" h={40} /><Skeleton w="40%" h={18} /></div> : null}
        empty={<EmptyState icon={CornerDownRight} title={t('chat.empty.title2')} body={t('chat.empty.body2', { name: agent.name })} />} />
      {generic}
      {dock ?? (tr.pendingApproval ? <ApprovalDock node={tr.pendingApproval} onDecide={(d, optionId) => (liveOn ? void ls.answers.submit(tr.pendingApproval!.id, { decision: d, ...(optionId ? { optionId } : {}) }) : runs.answerApproval(sid, tr.pendingApproval!.id, d))} ui={liveOn ? liveUi(tr.pendingApproval.id) : undefined} />
        : tr.pendingQuestion ? <QuestionDock node={tr.pendingQuestion} onAnswer={(labels, ids) => (liveOn ? void ls.answers.submit(tr.pendingQuestion!.id, { answers: ids }) : runs.answerQuestion(sid, tr.pendingQuestion!.id, labels))} ui={liveOn ? liveUi(tr.pendingQuestion.id) : undefined} />
        : roReason && !running ? <ReadOnlyDock reason={roReason} actionLabel={holder ? t('cx.ro.open') : t('cx.ro.settings')} onAction={() => (holder ? go('chat', holder.id) : go('settings', 'agents'))} />
        : <>
          <QueueDock items={queue} canSteer={running && cli} onEdit={(id, text) => runs.setQueue(sid, (q) => q.map((x) => (x.id === id ? { ...x, text } : x)))}
            onRemove={(id) => runs.setQueue(sid, (q) => q.filter((x) => x.id !== id))} onSteer={(id) => { if (!runs.steer(sid, id)) toast(t('cx.queue.noSteer')) }} />
          <Composer name={chief ? agent.name : session.title} cli={cli} engineId={engine.id} draft={draft} onDraft={(d) => runs.setDraft(sid, d)} prefs={prefs}
            onPrefs={(p) => runs.setPrefs(sid, !!session.writes, p)} busy={running || extBusy} canSteer={running && cli && !liveOn} disabled={!online} notes={notes} suggestions={suggest}
            onSend={send} onStop={stop} onCommand={(c) => { if (c === 'compact') runs.compact(sid); else if (c === 'stop') stop(); else if (c === 'new') onNew() }} usage={usage}
            attachDisabled={liveOn ? t('live.att.unavailable') : undefined} />
        </>)}
    </section>
  )
}

/* ---------------- new session ---------------- */
function NewSession({ agent, sessions, onClose, onCreate }: { agent: Agent; sessions: Session[]; onClose: () => void; onCreate: (a: Agent, title: string, cwd: string, writes: boolean) => void }) {
  const t = useT()
  const [connect, setConnect] = useState(false)
  const { devices } = useStore()
  const cli = agent.kind === 'cli' || agent.kind === 'device-bot'
  const dirs = Array.from(new Set(sessions.filter((s) => s.agentId === agent.id && s.cwd).map((s) => s.cwd!)))
  const [cwd, setCwd] = useState(dirs[0] ?? '')
  const [writes, setWrites] = useState(true)
  const writer = cwd ? sessions.find((s) => s.cwd === cwd && s.writes && s.state !== 'archived') : undefined
  const dev = devices.find((d) => d.id === agent.deviceId)
  return (
    <Overlay open onClose={onClose} title={t('chat.new.title', { name: agent.name })}>
      <ConnectAgent open={connect} onClose={() => setConnect(false)} />
      <div className="stack gap-4">
        {dev && <p className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{t('chat.new.where', { device: dev.name })}</p>}
        {cli && (
          <div><label className="field-label" htmlFor="chat-new-cwd">{t('chat.new.cwd')}</label>
            <input id="chat-new-cwd" className="input chat-mono" list="chat-new-dirs" value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="~/code/…" />
            <datalist id="chat-new-dirs">{dirs.map((d) => <option key={d} value={d} />)}</datalist></div>
        )}
        {cli && (
          <fieldset className="chat-new-mode">
            <legend className="field-label">{t('chat.new.mode')}</legend>
            <label className={cx('chat-radio', writer && 'is-disabled')}><input type="radio" name="mode" checked={writes && !writer} disabled={!!writer} onChange={() => setWrites(true)} /><span><b>{t('chat.new.write')}</b><small>{writer ? t('chat.new.writeTaken', { title: writer.title }) : t('chat.new.writeHint')}</small></span></label>
            <label className="chat-radio"><input type="radio" name="mode" checked={!writes || !!writer} onChange={() => setWrites(false)} /><span><b>{t('chat.new.read')}</b><small>{t('chat.new.readHint')}</small></span></label>
          </fieldset>
        )}
        <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={() => setConnect(true)}>{t('cx.connect.open')}</Button>
          <span className="grow" />
          <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" onClick={() => onCreate(agent, '', cwd.trim(), writes && !writer)}>{t('chat.new.create')}</Button>
        </div>
      </div>
    </Overlay>
  )
}
