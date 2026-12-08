// Public API for todo ⇄ session binding. Spec: platform/docs/todo-sessions.md (exports listed at the top).
import { useCallback, useMemo } from 'react'
import type { Session, SessionState, TodoItem, TodoState } from '../data/types'
import { useLiveMode } from './api'
import { useLiveProjects } from '../features/live/useLive'
import { useStore } from './store'
import { useT } from './i18n'
import { buildFirstPrompt, resolveLaunchPreview, resolveTodosForSession, todoStateOf, TODO_ACTIVE, TODO_LAUNCHABLE, type LaunchOptions, type LaunchPreview, type LaunchResult } from './todoLaunchCore'

export * from './todoLaunchCore'

/** todo.state → short dot state for ui `<Dot>`. */
export const todoDot = (s: TodoState): 'working' | 'waiting_user' | 'intermittent' | 'ok' | 'blocked' | 'offline' | 'idle' =>
  ({ open: 'offline', ready: 'idle', launching: 'intermittent', running: 'working', waiting_user: 'waiting_user', review: 'ok', done: 'ok', blocked: 'blocked', failed: 'blocked', cancelled: 'offline' } as const)[s]

export function useTodoLaunch() {
  const store = useStore()
  const live = useLiveMode()
  const liveProjects = useLiveProjects({ status: 'active', includeStats: false })
  const projects = live ? liveProjects.data : []
  const t = useT()
  const { agents, devices, sessions, todos, launchTodo, launchTodoLive, bindSession, unbindSession, syncTodoFromSession, markTodo, setTodoState, markResult } = store
  const ctx = useMemo(() => ({ agents, devices, sessions, todos, projects }), [agents, devices, sessions, todos, projects])
  const find = useCallback((todo: TodoItem | string) => typeof todo === 'string' ? todos.find((x) => x.id === todo) : todo, [todos])

  /** Resolved defaults (recommended agent + ranking, device/online, cwd, lease conflict, mode, approval, budget). Pure; call on every render of the popover. */
  const preview = useCallback((todo: TodoItem, overrides: Partial<LaunchOptions> = {}): LaunchPreview => resolveLaunchPreview(ctx, todo, overrides), [ctx])
  /** The exact first message `launch` would send for these options. */
  const previewPrompt = useCallback((todo: TodoItem, pv: LaunchPreview) => buildFirstPrompt(todo, t, { cwd: pv.cwd, writes: pv.writes, budget: pv.budget, mode: pv.mode }), [t])
  const launch = useCallback((todo: TodoItem | string, opts?: LaunchOptions): LaunchResult => launchTodo(typeof todo === 'string' ? todo : todo.id, opts), [launchTodo])
  /** Live mode: opens a real hub session and sends the first message (async). */
  const launchLive = useCallback((todo: TodoItem | string, opts?: LaunchOptions): Promise<LaunchResult> => launchTodoLive(typeof todo === 'string' ? todo : todo.id, opts), [launchTodoLive])
  /** Attach an existing session and (by default) post the todo context into it. */
  const attach = useCallback((todoId: string, sessionId: string, o: { sendContext?: boolean; startedBy?: 'you' | 'chief' } = {}) => launchTodo(todoId, { mode: 'attach', sessionId, ...o }), [launchTodo])
  const sessionsOf = useCallback((todo: TodoItem | string): Session[] => { const x = find(todo); return (x?.sessionIds ?? []).map((id) => sessions.find((s) => s.id === id)).filter((s): s is Session => !!s) }, [find, sessions])
  const todosOf = useCallback((sessionId: string): TodoItem[] => resolveTodosForSession(todos, sessions, sessionId, live), [todos, sessions, live])
  const activeSessionOf = useCallback((todo: TodoItem | string) => { const x = find(todo); return x?.activeSessionId ? sessions.find((s) => s.id === x.activeSessionId) : undefined }, [find, sessions])
  const canLaunch = useCallback((todo: TodoItem) => TODO_LAUNCHABLE.includes(todoStateOf(todo)), [])
  const errorText = useCallback((code: string) => t('todoLaunch.err.' + code), [t])
  return {
    preview, previewPrompt, launch, launchLive, attach, unbind: unbindSession, bind: bindSession,
    markDone: (id: string) => markTodo(id, 'done'), askReview: (id: string) => markTodo(id, 'review'), cancel: (id: string) => markTodo(id, 'cancelled'), block: (id: string, reason?: string) => markTodo(id, 'blocked', reason), setState: setTodoState,
    markResult, /** call with the session's new state when it changes outside the store (e.g. chat archive → 'archived') */ syncSession: (id: string, state?: SessionState) => syncTodoFromSession(id, state),
    sessionsOf, todosOf, activeSessionOf, canLaunch, errorText, stateOf: todoStateOf, isActive: (todo: TodoItem) => TODO_ACTIVE.includes(todoStateOf(todo)),
  }
}
