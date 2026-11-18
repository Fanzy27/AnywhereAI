import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { buildMock, localIso, NOW, type Mock } from '../data/mock'
import type { Lang, ThemePref, InboxItem, CalEvent, DocNode, Task, Session, SessionState, TodoState } from '../data/types'
import { buildFirstPrompt, deriveTodoState, resolveLaunchPreview, todoSessionTitle, todoStateOf, TODO_ACTIVE, type LaunchOptions, type LaunchResult } from './todoLaunchCore'
import { I18nProvider, translate } from './i18n'
import { setStatusBarDark } from './native'

export interface Toast { id: number; text: string; undo?: () => void; tone?: 'default' | 'ok' | 'danger' }
interface ApproveOptions { edited?: boolean; title?: string; agentId?: string; events?: CalEvent[] }
type DocumentMeta = Pick<DocNode, 'updatedAt' | 'by'>
const readDocumentMeta = (): Record<string, DocumentMeta> => {
  try { return JSON.parse(localStorage.getItem('aa.documentMeta') || '{}') } catch { return {} }
}
const applyDocumentMeta = (nodes: DocNode[], metadata: Record<string, DocumentMeta>): DocNode[] => nodes.map((node) => ({ ...node, ...metadata[node.path], ...(node.children ? { children: applyDocumentMeta(node.children, metadata) } : {}) }))

interface Store extends Mock {
  lang: Lang; setLang: (l: Lang) => void
  theme: ThemePref; setTheme: (t: ThemePref) => void
  // inbox
  inboxTotal: number                       // size of today's queue at start → progress "3 of 7"
  approve: (id: string, opts?: ApproveOptions) => void
  reject: (id: string) => void
  snooze: (id: string) => void
  answer: (id: string, option: string) => void
  handledIds: string[]
  // other mutations
  toggleTodo: (id: string) => void
  // todo ⇄ session binding (docs/todo-sessions.md). Prefer the `useTodoLaunch()` hook in lib/todoSessions.ts over calling these directly.
  launchTodo: (todoId: string, opts?: LaunchOptions) => LaunchResult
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
  addCapture: (text: string) => void
  putEvent: (event: CalEvent) => void
  putTask: (task: Task) => void
  removeTask: (id: string) => void
  documentBodies: Record<string, string>
  putDocumentBody: (path: string, body: string | undefined, metadata?: DocumentMeta) => void
  // prefs
  quietHours: { from: string; to: string }
  setQuietHours: (v: { from: string; to: string }) => void
  autoApprove: Record<string, boolean>
  setAutoApprove: (kind: string, v: boolean) => void
  // ui
  commandOpen: boolean; setCommandOpen: (v: boolean) => void
  captureOpen: boolean; setCaptureOpen: (v: boolean) => void
  toasts: Toast[]; toast: (text: string, o?: { undo?: () => void; tone?: Toast['tone'] }) => void; dismissToast: (id: number) => void
  online: boolean
}

const Ctx = createContext<Store | null>(null)
export const useStore = () => {
  const s = useContext(Ctx)
  if (!s) throw new Error('StoreProvider missing')
  return s
}

const initialLang = (): Lang => {
  const q = new URLSearchParams(window.location.search).get('lang')
  if (q === 'en' || q === 'zh') return q
  const saved = localStorage.getItem('aa.lang')
  if (saved === 'en' || saved === 'zh') return saved
  return navigator.language.startsWith('zh') ? 'zh' : 'en'
}
const initialTheme = (): ThemePref => {
  const q = new URLSearchParams(window.location.search).get('theme')
  if (q === 'light' || q === 'dark' || q === 'system') return q
  return (localStorage.getItem('aa.theme') as ThemePref) || 'system'
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(initialLang)
  const [theme, setThemeState] = useState<ThemePref>(initialTheme)
  const [documentMeta, setDocumentMeta] = useState(readDocumentMeta)
  const [data, setData] = useState<Mock>(() => { const mock = buildMock(initialLang()); return { ...mock, docs: applyDocumentMeta(mock.docs, readDocumentMeta()) } })
  const [documentBodies, setDocumentBodies] = useState<Record<string, string>>(() => {
    try { return JSON.parse(localStorage.getItem('aa.documentBodies') || '{}') } catch { return {} }
  })
  useEffect(() => { try { localStorage.setItem('aa.documentBodies', JSON.stringify(documentBodies)) } catch {} }, [documentBodies])
  useEffect(() => { try { localStorage.setItem('aa.documentMeta', JSON.stringify(documentMeta)) } catch {} }, [documentMeta])
  const putDocumentBody = useCallback((path: string, body: string | undefined, metadata?: DocumentMeta) => {
    setDocumentBodies((current) => { const next = { ...current }; if (body === undefined) delete next[path]; else next[path] = body; return next })
    const change = { [path]: metadata ?? { updatedAt: localIso(NOW), by: 'human' as const } }
    setDocumentMeta((current) => ({ ...current, ...change }))
    setData((current) => ({ ...current, docs: applyDocumentMeta(current.docs, change) }))
  }, [])
  const putEvent = useCallback((event: CalEvent) => setData((current) => ({ ...current, events: current.events.some((item) => item.id === event.id) ? current.events.map((item) => item.id === event.id ? event : item) : [...current.events, event] })), [])
  const putTask = useCallback((task: Task) => setData((current) => ({ ...current, tasks: current.tasks.some((item) => item.id === task.id) ? current.tasks.map((item) => item.id === task.id ? task : item) : [...current.tasks, task] })), [])
  const removeTask = useCallback((id: string) => setData((current) => ({ ...current, tasks: current.tasks.filter((task) => task.id !== id) })), [])
  const [handledIds, setHandled] = useState<string[]>([])
  const [inboxTotal] = useState(() => buildMock(initialLang()).inbox.length)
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
    localStorage.setItem('aa.lang', l); setLangState(l)
    setData((prev) => {
      const fresh = buildMock(l)
      return { ...fresh, docs: applyDocumentMeta(fresh.docs, documentMeta), inbox: fresh.inbox.filter((i) => prev.inbox.some((p) => p.id === i.id)), todos: [...fresh.todos.map((t) => { const p = prev.todos.find((x) => x.id === t.id); return p ? { ...t, done: p.done, state: p.state, launch: p.launch, sessionIds: p.sessionIds, activeSessionId: p.activeSessionId, taskId: p.taskId, blockedReason: p.blockedReason, resultSummary: p.resultSummary } : t }), ...prev.todos.filter((p) => p.sessionIds?.length && !fresh.todos.some((t) => t.id === p.id))], sessions: [...fresh.sessions.map((x) => { const p = prev.sessions.find((y) => y.id === x.id); return p ? { ...x, state: p.state, writes: p.writes, todoIds: p.todoIds } : x }), ...prev.sessions.filter((p) => p.id.startsWith('se_td_'))], chat: [...fresh.chat, ...prev.chat.filter((m) => m.todoId || m.id.startsWith('td_'))], tasks: [...fresh.tasks, ...prev.tasks.filter((k) => k.id.startsWith('tk_td_'))] }
    })
  }, [documentMeta])
  const setTheme = useCallback((t: ThemePref) => { localStorage.setItem('aa.theme', t); setThemeState(t) }, [])

  useEffect(() => {
    const apply = () => {
      const dark = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
      document.documentElement.dataset.theme = dark ? 'dark' : 'light'
      setStatusBarDark(dark)
      document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
    }
    apply()
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [theme, lang])

  const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), [])
  const toast = useCallback((text: string, o?: { undo?: () => void; tone?: Toast['tone'] }) => {
    const id = nextToast.current++
    setToasts((t) => [...t.slice(-2), { id, text, undo: o?.undo, tone: o?.tone }])
    window.setTimeout(() => dismissToast(id), o?.undo ? 6000 : 3500)
  }, [dismissToast])

  const tr = useCallback((k: string, p?: Record<string, string | number>) => translate(lang, k, p), [lang])

  const removeInbox = useCallback((id: string) => {
    let removed: InboxItem | undefined
    setData((d) => { removed = d.inbox.find((i) => i.id === id); return { ...d, inbox: d.inbox.filter((i) => i.id !== id) } })
    setHandled((h) => [...h, id])
    return () => { if (removed) { const r = removed; setData((d) => ({ ...d, inbox: [r, ...d.inbox] })); setHandled((h) => h.filter((x) => x !== id)) } }
  }, [])

  const approve = useCallback((id: string, opts?: ApproveOptions) => {
    const item = data.inbox.find((i) => i.id === id)
    if (!item) return
    const affectedIds = new Set([...(item.attachedEvents ?? []), ...(opts?.events ?? []).map((event) => event.id)])
    const before = data.events.filter((event) => affectedIds.has(event.id))
    const after = new Map((opts?.events ?? []).map((event) => [event.id, event]))
    setData((d) => ({ ...d, events: d.events.map((event) => after.get(event.id) ?? (affectedIds.has(event.id) ? { ...event, status: 'confirmed' as const } : event)) }))
    const restore = removeInbox(id)
    const receipt = { id: 'approval_' + id, kind: 'approval' as const, text: opts?.title?.trim() || item.title, docTitle: tr('capture.inboxDoc'), docPath: 'inbox/tasks', at: localIso(NOW), by: data.agents.find((agent) => agent.id === (opts?.agentId ?? item.agentId))?.name ?? tr('common.agent') }
    setData((d) => ({ ...d, settled: [receipt, ...d.settled.filter((entry) => entry.id !== receipt.id)] }))
    const undo = () => {
      if (!settledUndos.current.has(receipt.id)) return
      settledUndos.current.delete(receipt.id)
      restore()
      setData((d) => ({ ...d, events: d.events.map((event) => before.find((previous) => previous.id === event.id) ?? event), settled: d.settled.filter((entry) => entry.id !== receipt.id) }))
    }
    settledUndos.current.set(receipt.id, undo)
    toast(tr(opts?.edited ? 'toast.approvedEdited' : 'toast.approved'), { tone: 'ok', undo })
  }, [data.inbox, data.events, data.agents, removeInbox, toast, tr])
  const reject = useCallback((id: string) => { const restore = removeInbox(id); toast(tr('toast.rejected'), { undo: restore }) }, [removeInbox, toast, tr])
  const snooze = useCallback((id: string) => {
    const item = data.inbox.find((i) => i.id === id); if (item) snoozed.current.push(item)
    const restore = removeInbox(id); toast(tr('toast.snoozed'), { undo: restore })
  }, [data.inbox, removeInbox, toast, tr])
  const answer = useCallback((id: string, option: string) => { const restore = removeInbox(id); toast(tr('toast.answered', { option }), { tone: 'ok', undo: restore }) }, [removeInbox, toast, tr])

  const toggleTodo = useCallback((id: string) => setData((d) => ({ ...d, todos: d.todos.map((t) => (t.id === id ? { ...t, done: !t.done, state: !t.done ? 'done' as const : t.sessionIds?.length ? 'ready' as const : 'open' as const } : t)) })), [])
  const undoSettled = useCallback((id: string) => { settledUndos.current.get(id)?.(); setData((d) => ({ ...d, settled: d.settled.map((s) => (s.id === id ? { ...s, undone: true } : s)) })); toast(tr('toast.undone')) }, [toast, tr])
  const stopAgent = useCallback((id: string) => { setData((d) => ({ ...d, agents: d.agents.map((a) => (a.id === id && a.state !== 'offline' ? { ...a, state: 'idle', doing: undefined } : a)), sessions: d.sessions.map((s) => s.agentId === id && s.state !== 'archived' ? { ...s, state: 'idle', queued: 0 } : s), tasks: d.tasks.map((task) => task.agentId === id && ['running', 'queued', 'waiting_user', 'waiting_device'].includes(task.state) ? { ...task, state: 'paused' } : task) })); toast(tr('toast.stopped')) }, [toast, tr])
  const stopSession = useCallback((id: string) => {
    setData((d) => {
      const target = d.sessions.find((session) => session.id === id)
      const sessions = d.sessions.map((session) => session.id === id ? { ...session, state: 'idle' as const, queued: 0 } : session)
      const stillBusy = sessions.some((session) => session.agentId === target?.agentId && ['running', 'waiting_user', 'queued'].includes(session.state))
      return { ...d, sessions, agents: d.agents.map((agent) => agent.id === target?.agentId && !stillBusy && agent.state !== 'offline' ? { ...agent, state: 'idle', doing: undefined } : agent), tasks: d.tasks.map((task) => task.id === target?.taskId && ['running', 'queued', 'waiting_user', 'waiting_device'].includes(task.state) ? { ...task, state: 'paused' } : task) }
    })
    toast(tr('toast.stopped'))
  }, [toast, tr])
  const stopAll = useCallback(() => { setData((d) => ({ ...d, agents: d.agents.map((a) => (a.state === 'offline' ? a : { ...a, state: 'idle', doing: undefined })), sessions: d.sessions.map((s) => s.state !== 'archived' ? { ...s, state: 'idle', queued: 0 } : s), tasks: d.tasks.map((task) => ['running', 'queued', 'waiting_user', 'waiting_device'].includes(task.state) ? { ...task, state: 'paused' } : task) })); toast(tr('toast.stoppedAll')) }, [toast, tr])
  const addCapture = useCallback((text: string) => {
    const s = { id: `s_${Date.now()}`, kind: 'capture' as const, text, docTitle: tr('capture.inboxDoc'), docPath: 'inbox/tasks', at: localIso(NOW), by: tr('common.you') }
    setData((d) => ({ ...d, settled: [s, ...d.settled], todos: [{ id: s.id, text, done: false, by: 'human', due: localIso(NOW).slice(0, 10) }, ...d.todos] }))
    const undo = () => {
      if (!settledUndos.current.has(s.id)) return
      settledUndos.current.delete(s.id)
      setData((d) => ({ ...d, todos: d.todos.filter((todo) => todo.id !== s.id), settled: d.settled.filter((entry) => entry.id !== s.id) }))
    }
    settledUndos.current.set(s.id, undo)
    toast(tr('toast.captured'), { tone: 'ok', undo })
  }, [toast, tr])

  // ---- todo ⇄ session binding (mock backend: simulates queued → running → review) ----
  const launching = useRef(new Set<string>())
  const settleSession = useCallback((d: Mock, sessionId: string, state: SessionState): Mock => {
    const s = d.sessions.find((x) => x.id === sessionId); if (!s) return d
    const sessions = d.sessions.map((x) => x.id === sessionId ? { ...x, state, lastAt: localIso(NOW), queued: state === 'queued' ? x.queued : 0, ...(state === 'archived' ? { writes: false } : {}) } : x)
    const todos = d.todos.map((t) => {
      if (t.activeSessionId !== sessionId) return t
      if (state === 'archived') return { ...t, activeSessionId: undefined, state: TODO_ACTIVE.includes(todoStateOf(t)) ? 'ready' as const : t.state }
      return { ...t, state: deriveTodoState(state, todoStateOf(t)) }
    })
    const agents = d.agents.map((a) => a.id !== s.agentId || a.state === 'offline' ? a : sessions.some((x) => x.agentId === a.id && x.state === 'waiting_user') ? { ...a, state: 'waiting_user' as const } : sessions.some((x) => x.agentId === a.id && x.state === 'running') ? { ...a, state: 'working' as const } : { ...a, state: 'idle' as const, doing: undefined })
    const tasks = d.tasks.map((k) => k.id === s.taskId && k.id.startsWith('tk_td_') ? { ...k, state: state === 'running' ? 'running' as const : state === 'waiting_user' ? 'waiting_user' as const : state === 'idle' ? 'review' as const : k.state } : k)
    return { ...d, sessions, todos, agents, tasks }
  }, [])
  const syncTodoFromSession = useCallback((sessionId: string, state?: SessionState) => setData((d) => settleSession(d, sessionId, state ?? d.sessions.find((x) => x.id === sessionId)?.state ?? 'idle')), [settleSession])

  const launchTodo = useCallback((todoId: string, o: LaunchOptions = {}): LaunchResult => {
    const todo = data.todos.find((x) => x.id === todoId)
    if (!todo) return { ok: false, code: 'E_TODO_NOT_FOUND' }
    if (launching.current.has(todoId)) return { ok: false, code: 'E_ALREADY_LAUNCHED', sessionId: todo.activeSessionId }
    const pv = resolveLaunchPreview(data, todo, o)
    if (pv.blocker) return { ok: false, code: pv.blocker, sessionId: pv.blocker === 'E_WRITE_LEASE_TAKEN' ? pv.lease?.id : pv.activeSession?.id }
    const agent = pv.agent!
    const target = pv.mode === 'attach' ? data.sessions.find((x) => x.id === o.sessionId) : pv.mode === 'resume' ? data.sessions.find((x) => x.id === (o.sessionId ?? pv.boundSession?.id)) : undefined
    if (pv.mode === 'attach' && (!target || target.state === 'archived')) return { ok: false, code: 'E_SESSION_NOT_FOUND' }
    if (pv.mode === 'attach' && !pv.attachable.some((x) => x.id === target!.id) && !todo.sessionIds?.includes(target!.id)) return { ok: false, code: 'E_SESSION_BOUND_ELSEWHERE', sessionId: target!.id }
    if (pv.mode === 'resume' && (!target || (agent.kind === 'cli' && !target.engineRef))) return { ok: false, code: 'E_NO_ENGINE_REF', sessionId: target?.id }
    const mode = pv.mode
    const now = localIso(NOW), stamp = Date.now().toString(36)
    const sessionId = target?.id ?? `se_td_${stamp}`
    const taskId = `tk_td_${stamp}`
    const queued = pv.willQueue
    const prompt = buildFirstPrompt(todo, tr, { cwd: pv.cwd, writes: pv.writes, budget: pv.budget, mode })
    const text = mode === 'resume' ? tr('todoLaunch.prompt.reopen', { text: todo.text }) + '\n\n' + prompt : prompt
    const task: Task = { id: taskId, title: todo.text, goal: todo.notes ?? todo.text, state: queued ? 'waiting_device' : 'queued', agentId: agent.id, deviceId: agent.deviceId ?? undefined, startedAt: now, doneWhen: todo.acceptance ?? [] }
    const session: Session = target ? { ...target, state: 'queued', taskId, writes: mode === 'resume' ? pv.writes : target.writes, lastAt: now, todoIds: Array.from(new Set([...(target.todoIds ?? []), todoId])) }
      : { id: sessionId, agentId: agent.id, title: todoSessionTitle(todo), cwd: pv.cwd || undefined, state: 'queued', startedBy: o.startedBy ?? 'you', writes: pv.writes && !!pv.cwd, taskId, lastAt: now, queued: queued ? 1 : 0, todoIds: [todoId] }
    launching.current.add(todoId)
    setData((d) => ({
      ...d, tasks: [...d.tasks, task],
      sessions: target ? d.sessions.map((x) => x.id === sessionId ? session : x) : [session, ...d.sessions],
      todos: d.todos.map((x) => x.id === todoId ? { ...x, done: false, state: 'launching' as const, activeSessionId: sessionId, taskId, blockedReason: undefined, sessionIds: Array.from(new Set([...(x.sessionIds ?? []), sessionId])), launch: { ...x.launch, agentId: agent.id, deviceId: agent.deviceId ?? undefined, cwd: pv.cwd || undefined, writes: pv.writes, approval: pv.approval, budget: pv.budget } } : x),
      chat: o.sendContext === false && mode === 'attach' ? d.chat : [...d.chat, { id: `td_${stamp}`, sessionId, role: 'user', from: o.startedBy ?? 'you', text, at: now, todoId }],
    }))
    window.setTimeout(() => launching.current.delete(todoId), 600)
    if (!queued) {
      window.setTimeout(() => setData((d) => {
        const cur = d.sessions.find((x) => x.id === sessionId)
        if (cur?.state !== 'queued') return d
        const next = settleSession(d, sessionId, 'running')
        return { ...next, sessions: next.sessions.map((x) => x.id === sessionId && !x.engineRef && agent.kind === 'cli' ? { ...x, engineRef: stamp.slice(-6) } : x), agents: next.agents.map((a) => a.id === agent.id ? { ...a, doing: todo.text } : a) }
      }), 700)
      window.setTimeout(() => setData((d) => {
        if (d.sessions.find((x) => x.id === sessionId)?.state !== 'running') return d
        const summary = tr('todoLaunch.sim.result', { text: todo.text })
        const next = settleSession(d, sessionId, 'idle')
        return { ...next, todos: next.todos.map((x) => x.activeSessionId === sessionId ? { ...x, resultSummary: summary } : x), chat: [...next.chat, { id: `td_r_${stamp}`, sessionId, role: 'agent', agentId: agent.id, text: summary, at: localIso(NOW), result: true, card: { type: 'write', docTitle: todo.project ?? tr('capture.inboxDoc'), docPath: 'inbox/tasks', summary: tr('todoLaunch.sim.write') } }] }
      }), 4700)
    }
    toast(tr(queued ? 'todoLaunch.toast.queued' : mode === 'attach' ? 'todoLaunch.toast.attached' : 'todoLaunch.toast.started', { agent: agent.name }), { tone: 'ok' })
    return { ok: true, sessionId, queued, mode }
  }, [data, tr, toast, settleSession])

  const bindSession = useCallback((todoId: string, sessionId: string) => {
    const s = data.sessions.find((x) => x.id === sessionId), todo = data.todos.find((x) => x.id === todoId)
    if (!s || !todo || s.state === 'archived') return false
    setData((d) => ({
      ...d,
      sessions: d.sessions.map((x) => x.id === sessionId ? { ...x, todoIds: Array.from(new Set([...(x.todoIds ?? []), todoId])) } : x),
      todos: d.todos.map((x) => x.id === todoId ? { ...x, activeSessionId: sessionId, taskId: s.taskId ?? x.taskId, sessionIds: Array.from(new Set([...(x.sessionIds ?? []), sessionId])), state: s.state === 'idle' ? 'ready' as const : deriveTodoState(s.state, 'ready') } : x),
    }))
    toast(tr('todoLaunch.toast.bound'), { tone: 'ok' })
    return true
  }, [data.sessions, data.todos, tr, toast])
  const unbindSession = useCallback((todoId: string, sessionId?: string) => {
    setData((d) => {
      const todo = d.todos.find((x) => x.id === todoId); const sid = sessionId ?? todo?.activeSessionId
      if (!todo || !sid) return d
      return {
        ...d,
        sessions: d.sessions.map((x) => x.id === sid ? { ...x, todoIds: (x.todoIds ?? []).filter((id) => id !== todoId) } : x),
        todos: d.todos.map((x) => x.id === todoId ? { ...x, activeSessionId: x.activeSessionId === sid ? undefined : x.activeSessionId, state: x.activeSessionId === sid && TODO_ACTIVE.includes(todoStateOf(x)) ? 'ready' as const : x.state } : x),
      }
    })
    toast(tr('todoLaunch.toast.unbound'))
  }, [tr, toast])
  const markTodo = useCallback((todoId: string, to: Extract<TodoState, 'done' | 'review' | 'cancelled' | 'blocked'>, reason?: string) => {
    const todo = data.todos.find((x) => x.id === todoId); if (!todo) return
    setData((d) => {
      const base = d.todos.map((x) => x.id === todoId ? { ...x, state: to, done: to === 'done', blockedReason: to === 'blocked' ? reason : undefined } : x)
      const spawn = to === 'done' && todo.recur ? [{ ...todo, id: `${todoId}_r${Date.now().toString(36)}`, done: false, state: 'open' as const, sessionIds: undefined, activeSessionId: undefined, taskId: undefined, resultSummary: undefined }] : []
      const receipt = to === 'done' && todo.resultSummary ? [{ id: `td_done_${todoId}`, kind: 'approval' as const, text: todo.resultSummary, docTitle: todo.project ?? tr('capture.inboxDoc'), docPath: 'inbox/tasks', at: localIso(NOW), by: d.agents.find((a) => a.id === d.sessions.find((x) => x.id === todo.activeSessionId)?.agentId)?.name ?? tr('common.you') }] : []
      return { ...d, todos: [...spawn, ...base], settled: [...receipt, ...d.settled] }
    })
    if (to === 'review') toast(tr('todoLaunch.toast.review'))
  }, [data.todos, tr, toast])
  const markResult = useCallback((sessionId: string, msg: { id: string; text: string }, on = true) => {
    setData((d) => ({ ...d, chat: d.chat.map((m) => m.id === msg.id ? { ...m, result: on } : m), todos: d.todos.map((x) => x.activeSessionId === sessionId ? { ...x, resultSummary: on ? msg.text : undefined } : x) }))
  }, [])

  const value: Store = useMemo(() => ({
    ...data, lang, setLang, theme, setTheme, inboxTotal, approve, reject, snooze, answer, handledIds,
    toggleTodo, launchTodo, bindSession, unbindSession, syncTodoFromSession, markTodo, markResult, undoSettled, stopAgent, stopSession, stopAll, addCapture, quietHours, setQuietHours,
    putEvent, putTask, removeTask, documentBodies, putDocumentBody,
    autoApprove, setAutoApprove: (k, v) => setAuto((a) => ({ ...a, [k]: v })),
    commandOpen, setCommandOpen, captureOpen, setCaptureOpen, toasts, toast, dismissToast, online: true,
  }), [data, lang, setLang, theme, setTheme, inboxTotal, approve, reject, snooze, answer, handledIds, toggleTodo, undoSettled, stopAgent, stopSession, stopAll, addCapture, launchTodo, bindSession, unbindSession, syncTodoFromSession, markTodo, markResult, quietHours, autoApprove, commandOpen, captureOpen, toasts, toast, dismissToast, putEvent, putTask, removeTask, documentBodies, putDocumentBody])

  return <Ctx.Provider value={value}><I18nProvider lang={lang}>{children}</I18nProvider></Ctx.Provider>
}
