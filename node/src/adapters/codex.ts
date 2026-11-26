/**
 * Codex approval-capable adapter via `codex app-server --listen stdio://` (JSON-RPC, one process multiplexing threads).
 * Server-initiated approval requests (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
 * `execCommandApproval`, `patchApproval`) become protocol `app_request`s with the runtime's real `availableDecisions`,
 * and the answer is returned as the JSON-RPC response `{decision}`.
 *
 * Ported (TypeScript) from DS-Bot ds-bot/src/host/local-agents/codex.js — Apache-2.0, Copyright DS-Bot contributors;
 * see NOTICE. Changes: protocol draft events with `source`, per-session platform id, decision mapping to
 * allow_once / allow_always / deny, `thread/list` for discovery, typed. The DS-Bot MCP bridge parts are dropped.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { classifyTool, type AgentCapabilities, type InputOrigin, type SessionEventDraft } from '@anywhereai/protocol'
import { cleanEnv, findExecutable, terminateChild, probeVersion } from './env.ts'
import { DraftEmitter } from './emitter.ts'
import { CodexStreamProjection } from './codex-stream.ts'
import { JsonRpcPeer, wireLines } from './jsonrpc.ts'
import type { AgentAdapter, OpenOptions, AnswerInput, AdapterSession, DetectResult, ModelInfo, LaunchSpec, EngineSessionMeta, SideAskOptions, SideAskResult, CatalogInfo, SubagentListOutcome } from './types.ts'

const SANDBOX = { read: 'read-only', write: 'workspace-write', full: 'danger-full-access' } as const

/**
 * The argument object a tool item carries, verbatim. The real item types keep their arguments in different fields
 * (`item/started` commandExecution carries `command`/`cwd`; mcpToolCall carries `arguments`); the whole item is NEVER
 * used as the input (that produced `{id,type,...}` in the UI). Undefined = the runtime has not published arguments yet.
 */
export function toolItemInput(item: Record<string, unknown>): string | undefined {
  const args = item.arguments
  if (args !== undefined && args !== null) return typeof args === 'string' ? args : JSON.stringify(args)
  const picked: Record<string, unknown> = {}
  for (const key of ['command', 'cmd', 'cwd', 'path', 'file_path', 'grantRoot', 'query', 'pattern', 'url', 'server', 'tool']) {
    if (item[key] !== undefined && item[key] !== null) picked[key] = item[key]
  }
  return Object.keys(picked).length > 0 ? JSON.stringify(picked) : undefined
}

/**
 * Server requests verified against the real `codex app-server generate-ts` (codex-cli 0.167.0-alpha.3.2, see test/fixtures/codex-real):
 *  - `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`: answer `{decision}` with accept | acceptForSession | decline | cancel;
 *  - legacy `execCommandApproval`, `applyPatchApproval` (NOT `patchApproval`): answer `{decision}` of ReviewDecision (approved | approved_for_session | denied{rejection} | abort);
 *  - `item/permissions/requestApproval`: answer `{permissions, scope}`; `item/tool/requestUserInput`: answer `{answers:{id:{answers:[..]}}}`.
 *  - `mcpServer/elicitation/request` (codex 0.171+, MCP server asks the client): answer `{action, content:null, _meta:null}`.
 * The real params carry NO `availableDecisions`; options are therefore synthesised from the method's documented decision enum.
 */
const NEW_APPROVALS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'])
const LEGACY_APPROVALS = new Set(['execCommandApproval', 'applyPatchApproval', 'patchApproval'])
const PERMISSIONS = 'item/permissions/requestApproval'
const USER_INPUT = 'item/tool/requestUserInput'
const ELICITATION = 'mcpServer/elicitation/request'
const DYNAMIC_TOOL = 'item/tool/call'

/**
 * Codex only exposes the native `request_user_input` tool when this feature flag is on (`codex features list`:
 * `default_mode_request_user_input`, under development / off by default). Codex's own app enables it; without it a
 * question never reaches `item/tool/requestUserInput`, so the platform can only render the model's prose. Same flag on
 * every app-server we spawn; a caller may still override it in `spec.args`.
 */
const CODEX_FEATURE_ARGS = ['-c', 'features.default_mode_request_user_input=true']

function kindOfDecision(d: string): 'allow_once' | 'allow_always' | 'deny' {
  if (d === 'accept' || d === 'approved' || d === 'acceptOnce') return 'allow_once'
  if (d === 'acceptForSession' || d === 'approved_for_session' || d === 'acceptAlways') return 'allow_always'
  return 'deny'
}

/** The wire value of a ReviewDecision/CommandExecutionApprovalDecision id (`denied` needs its `{rejection}` payload). */
function nativeDecision(id: string): unknown { return id === 'denied' ? { denied: { rejection: 'Denied by the user from AnywhereAI' } } : id }

/** Deny/empty answer for a server request nobody can answer (side thread, closed session): never leaves Codex waiting. */
function refusalFor(method: string): unknown {
  if (NEW_APPROVALS.has(method)) return { decision: 'decline' }
  if (LEGACY_APPROVALS.has(method)) return { decision: 'abort' }
  if (method === PERMISSIONS) return { permissions: {}, scope: 'turn' }
  if (method === USER_INPUT) return { answers: {} }
  return undefined
}

const SIDE_RULES = 'This is a read-only side question about the conversation so far. Answer ONLY from the conversation history/snapshot. Do NOT call any tool, run any command or edit any file. Reply with plain text only.'

interface Thread { session: CodexSession; threadId: string | undefined }

class CodexSession implements AdapterSession {
  readonly sessionId: string
  readonly emitter: DraftEmitter
  threadId: string | undefined
  /** Working directory of this thread (children inherit it for the sub-agent card). */
  cwd: string | undefined
  turnId: string | undefined
  notifiedTurnId: string | undefined
  lastCompletedTurnId: string | undefined
  dead = false
  readonly pending = new Map<string, (input: AnswerInput | undefined) => void>()
  readonly tasks = new Set<string>()
  /** Tool calls already announced by `tool_call_started` (a late subscriber that only sees `item/completed` still gets one). */
  readonly announced = new Set<string>()
  /** Async `request_user_input_async` prompts already surfaced as a platform question (Codex puts them on the agentMessage item). */
  readonly asyncAsked = new Set<string>()
  readonly content = new CodexStreamProjection()
  /** Children ever seen for this thread (survives `endChild`): the read-only catalog behind `node.subagent.list`. */
  readonly childCatalog = new Map<string, { name?: string; status: 'running' | 'done' | 'failed' | 'stopped' }>()
  model: string | undefined
  effort: string | undefined
  /** Sub-agent lane: this session shares its parent's emitter and tags every event with `agentPath = [threadId]`. */
  readonly childOf: CodexSession | undefined
  /** The synthetic parent-side "spawn subagent" tool row that owns this child lane. */
  spawnCallId: string | undefined
  spawnEnded = false
  private readonly extraPath: readonly string[]
  private readonly host: CodexHost
  private readonly idWaiters: Array<(id: string | undefined) => void> = []
  private idleTimer: NodeJS.Timeout | undefined
  private readonly idleMs: number

  constructor(sessionId: string, host: CodexHost, idleMs: number, opts: { emitter?: DraftEmitter; path?: readonly string[]; childOf?: CodexSession } = {}) {
    this.sessionId = sessionId
    this.emitter = opts.emitter ?? new DraftEmitter(sessionId)
    this.extraPath = opts.path ?? []
    this.childOf = opts.childOf
    this.host = host
    this.idleMs = idleMs
  }
  /** Emit into this lane (the root lane has an empty path; a child lane carries its thread id). */
  emit(body: { kind: string; [k: string]: unknown }): void { this.emitter.emit(body, this.extraPath) }
  engineRef(): string | undefined { return this.threadId }
  lastTurnId(): string | undefined { return this.lastCompletedTurnId }
  whenEngineRef(): Promise<string | undefined> {
    if (this.threadId !== undefined) return Promise.resolve(this.threadId)
    if (this.dead) return Promise.resolve(undefined)
    return new Promise((r) => { this.idWaiters.push(r) })
  }
  setThread(id: string): void { this.threadId = id; for (const r of this.idWaiters.splice(0)) r(id) }
  state(): 'idle' | 'running' | 'closed' { return this.dead ? 'closed' : this.turnId !== undefined ? 'running' : 'idle' }
  canSteer(): boolean { return this.turnId !== undefined && !this.dead }
  activeTasks(): number { return this.tasks.size }
  pendingRequests(): number { return this.pending.size }
  onEvent(cb: (d: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }

  async prompt(inputId: string, text: string, origin?: InputOrigin): Promise<void> {
    clearTimeout(this.idleTimer)
    if (this.model !== undefined) this.emit({ kind: 'model', model: this.model })
    this.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}) })
    const reply = (await this.host.peer().request('turn/start', {
      threadId: this.threadId, input: [{ type: 'text', text, text_elements: [] }],
      // Effort is a per-turn override in the real TurnStartParams; the model is fixed by the thread.
      ...(this.effort !== undefined ? { effort: this.effort } : {}),
    }, { timeout: 0 })) as { turn?: { id?: string }; id?: string } | undefined
    const id = reply?.turn?.id ?? reply?.id
    if (id !== undefined && !this.host.completed.has(id)) this.turnId = id
  }
  async steer(inputId: string, text: string): Promise<boolean> {
    if (this.turnId === undefined) return false
    try {
      await this.host.peer().request('turn/steer', { threadId: this.threadId, expectedTurnId: this.turnId, input: [{ type: 'text', text, text_elements: [] }] }, { timeout: 15_000 })
      this.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged' })
      return true
    } catch { return false }
  }
  async cancel(): Promise<void> {
    if (this.turnId === undefined) return
    await this.host.peer().request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, { timeout: 15_000 }).catch(() => undefined)
  }

  async fork(boundary: 'last_turn_end' | 'now'): Promise<{ forkRef: string }> {
    const threadId = this.threadId
    if (threadId === undefined) throw Object.assign(new Error('fork needs an engine session'), { code: 'NO_ENGINE_REF' })
    const r = (await this.host.peer().request('thread/fork', {
      threadId,
      excludeTurns: false,
      ...(boundary === 'last_turn_end' && this.lastCompletedTurnId !== undefined ? { lastTurnId: this.lastCompletedTurnId } : {}),
    }, { timeout: 30_000 })) as { thread?: { id?: string } } | undefined
    const forkRef = r?.thread?.id
    if (typeof forkRef !== 'string' || forkRef === '') throw new Error('thread/fork returned no thread id')
    return { forkRef }
  }
  /**
   * A Codex async question is answered by a normal user message, not by a JSON-RPC response: publish the platform question
   * event and remember how to turn the human's answer into the next user message in this thread.
   */
  announceAsyncQuestions(itemId: string, raw: Array<Record<string, unknown>>): void {
    if (itemId === '' || this.asyncAsked.has(itemId)) return
    this.asyncAsked.add(itemId)
    const questions = raw.map((q, i) => {
      const options = Array.isArray(q['options']) ? (q['options'] as unknown[]).filter((x): x is string => typeof x === 'string') : []
      return { id: `q${String(i)}`, text: String(q['title'] ?? '').slice(0, 10_000), options: options.map((label) => ({ id: label, label })), allowOther: true }
    }).filter((q) => q.text !== '')
    if (questions.length === 0) return
    const requestId = `async-${itemId}`
    this.pending.set(requestId, (input) => { void this.sendAsyncAnswer(questions, input) })
    this.emit({
      // Async questions outlive the turn that asks them (Codex ends the turn right after the message), so the platform must
      // keep the card alive: `persistent` stops the transcript fold from expiring it at turn end.
      kind: 'app_request', requestId, type: 'request_user_input_async', requestKind: 'question', persistent: true,
      action: String(raw[0]?.['title'] ?? 'The agent asks a question').slice(0, 2_000), questions,
    })
  }

  /** Turn the answered question(s) into a normal user message (steer while a turn runs, otherwise start a new turn). */
  private async sendAsyncAnswer(questions: Array<{ id: string; text: string; options: Array<{ id: string; label: string }> }>, input: AnswerInput | undefined): Promise<void> {
    const answers = input?.answers ?? {}
    const parts: string[] = []
    for (const q of questions) {
      const value = answers[q.id]
      if (value === undefined || value === '') continue
      const label = q.options.find((o) => o.id === value)?.label ?? value
      parts.push(questions.length === 1 ? label : `${q.text}: ${label}`)
    }
    if (parts.length === 0) return
    const text = parts.join('\n')
    try {
      const liveTurn = this.turnId !== undefined && !this.host.completed.has(this.turnId)
      const steered = liveTurn ? await this.steer(randomUUID(), text) : false
      if (!steered) await this.prompt(randomUUID(), text)
    } catch { /* delivery failures surface through the node's own error path */ }
  }

  answer(requestId: string, input: AnswerInput): Promise<boolean> {
    const fn = this.pending.get(requestId)
    if (fn === undefined) return Promise.resolve(false)
    this.pending.delete(requestId)
    fn(input)
    return Promise.resolve(true)
  }
  scheduleIdle(): void {
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (this.turnId !== undefined || this.tasks.size > 0 || this.pending.size > 0) { this.scheduleIdle(); return }
      void this.close()
    }, this.idleMs)
    this.idleTimer.unref()
  }
  /** Read-only child catalog (inspector panel). Local facts only: never opens or disturbs a child session. */
  async listSubagents(): Promise<SubagentListOutcome> {
    const root: CodexSession = this.childOf ?? this
    const rows = [...root.childCatalog.entries()].map(([id, r]) => ({
      id,
      ...(r.name !== undefined ? { name: r.name } : {}),
      mode: 'one-shot' as const,
      activity: (r.status === 'running' ? 'running' : 'inactive') as 'running' | 'inactive',
      parentId: root.threadId ?? root.sessionId,
      depth: 1,
      hasChildren: false,
    }))
    return { supported: rows.length > 0, subagents: rows }
  }

  close(): Promise<void> {
    clearTimeout(this.idleTimer)
    this.dead = true
    for (const r of this.idWaiters.splice(0)) r(undefined)
    for (const fn of this.pending.values()) fn(undefined)
    this.pending.clear()
    this.content.clear()
    this.host.forget(this)
    return Promise.resolve()
  }
}

/** One `codex app-server` process shared by all Codex sessions of this adapter. */
class CodexHost {
  private child: ChildProcess | undefined
  private rpc: JsonRpcPeer | undefined
  private starting: Promise<JsonRpcPeer> | undefined
  readonly threads = new Set<CodexSession>()
  /** Native sub-agent threads, keyed by thread id: lanes on their parent's emitter (never a second platform session). */
  readonly children = new Map<string, CodexSession>()
  readonly completed = new Set<string>()
  /** Ephemeral side threads (ask): their notifications never reach a platform session. */
  readonly side = new Map<string, { texts: string[]; done: (status: string, error?: string) => void }>()
  private readonly spec: LaunchSpec
  constructor(spec: LaunchSpec) { this.spec = spec }

  peer(): JsonRpcPeer {
    if (this.rpc === undefined) throw new Error('codex app-server is not running')
    return this.rpc
  }

  ensure(): Promise<JsonRpcPeer> {
    if (this.rpc !== undefined) return Promise.resolve(this.rpc)
    this.starting ??= this.start().finally(() => { this.starting = undefined })
    return this.starting
  }

  private async start(): Promise<JsonRpcPeer> {
    const bin = findExecutable(this.spec.command)
    if (bin === undefined) throw Object.assign(new Error(`${this.spec.command}: not found`), { code: 'NOT_FOUND' })
    const child = spawn(bin, [...(this.spec.args ?? []), ...CODEX_FEATURE_ARGS, 'app-server', '--listen', 'stdio://'], { env: cleanEnv(process.env, this.spec.env ?? {}), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    this.child = child
    const rpc = new JsonRpcPeer((m) => { child.stdin.write(`${JSON.stringify(m)}\n`) })
    wireLines(child, (l) => { rpc.handleLine(l) })
    const gone = (error: Error): void => {
      rpc.close(error)
      if (this.child !== child) return
      this.child = undefined
      this.rpc = undefined
      for (const t of [...this.threads, ...this.children.values()]) { t.dead = true; t.turnId = undefined; t.emit({ kind: 'exited', code: null, reason: error.message }) }
      this.children.clear()
    }
    child.on('exit', (code) => { gone(new Error(`codex exited${code === null ? '' : ` (${String(code)})`}`)) })
    child.on('error', (e) => { gone(new Error(`codex could not start: ${e.message}`)) })
    rpc.notificationHandler = (m, p) => { this.onNotice(m, p as Record<string, unknown> | undefined) }
    rpc.requestHandler = (m, p) => this.onRequest(m, p as Record<string, unknown> | undefined)
    try {
      await rpc.request('initialize', { clientInfo: { name: 'anywhereai-node', title: null, version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } }, { timeout: 30_000 })
      rpc.notify('initialized', {})
    } catch (e) {
      rpc.close(e)
      this.child = undefined
      void terminateChild(child)
      throw e
    }
    this.rpc = rpc
    return rpc
  }

  private byThreadId(id: unknown): CodexSession | undefined {
    for (const t of this.threads) if (t.threadId === id) return t
    for (const c of this.children.values()) if (c.threadId === id) return c
    return undefined
  }

  /**
   * A codex sub-agent thread runs INSIDE the same app-server process and is a native child session, not a new platform
   * session: it gets a lane on its parent's emitter (`agentPath = [threadId]`), plus `session_linked` and one task pair.
   */
  private ensureChild(threadId: string, parentEngineRef?: string): CodexSession | undefined {
    const existing = this.children.get(threadId)
    if (existing !== undefined) return existing
    const explicit = parentEngineRef !== undefined ? this.byThreadId(parentEngineRef) : undefined
    const only = this.threads.size === 1 ? this.threads.values().next().value as CodexSession : undefined
    const parent = explicit ?? only
    if (parent === undefined) return undefined
    const child = new CodexSession(parent.sessionId, this, 0, { emitter: parent.emitter, path: [threadId], childOf: parent })
    child.threadId = threadId
    child.cwd = parent.cwd
    if (!parent.childCatalog.has(threadId)) parent.childCatalog.set(threadId, { status: 'running' })
    child.spawnCallId = `spawn:${threadId}`
    this.children.set(threadId, child)
    // Codex creates the child thread without emitting a visible spawnAgent item on every build. Synthesize the same
    // parent-side tool row the Claude adapter provides, so the transcript always shows “启动子智能体 …” and the child
    // lane (task_started.toolCallId) nests under it. This is observation/display only; app-server already did the spawn.
    parent.emit({ kind: 'tool_call_started', callId: child.spawnCallId, tool: 'subagent.spawn', toolKind: 'other', title: '启动子智能体', input: JSON.stringify({ child: threadId }) })
    child.emit({ kind: 'session_linked', parent: parent.sessionId, child: threadId, via: 'tool_call' })
    child.emit({ kind: 'task_started', taskId: threadId, taskType: 'agent', childSessionId: threadId, background: true, toolCallId: child.spawnCallId, ...(parent.model ? { model: parent.model } : {}), ...(parent.effort ? { effort: parent.effort } : {}), ...(parent.cwd ? { cwd: parent.cwd } : {}) })
    return child
  }

  private endChild(threadId: string, status: 'completed' | 'failed' | 'stopped'): void {
    const child = this.children.get(threadId)
    if (child === undefined) return
    this.children.delete(threadId)
    const rec = child.childOf?.childCatalog.get(threadId)
    if (rec !== undefined) rec.status = status === 'completed' ? 'done' : status
    child.dead = true
    child.emit({ kind: 'task_ended', taskId: threadId, status })
    this.endSpawnTool(child, status)
  }

  /** Close the synthetic parent tool row once; turn/end and thread/close can both report the child. */
  private endSpawnTool(child: CodexSession, status: 'completed' | 'failed' | 'stopped'): void {
    if (child.spawnEnded || child.spawnCallId === undefined || child.childOf === undefined) return
    child.spawnEnded = true
    child.childOf.emit({ kind: 'tool_call_ended', callId: child.spawnCallId, result: status === 'completed' ? 'ok' : 'failed', content: status === 'failed' ? [{ type: 'text', text: 'subagent failed' }] : [] })
  }

  private onSideNotice(method: string, p: Record<string, unknown>): boolean {
    const side = typeof p.threadId === 'string' ? this.side.get(p.threadId) : undefined
    if (side === undefined) return false
    if (method === 'item/completed') {
      const item = (p.item ?? {}) as Record<string, unknown>
      if ((item.type === 'agentMessage' || item.type === 'agent_message') && typeof item.text === 'string') side.texts.push(item.text)
    } else if (method === 'turn/completed') {
      const turn = (p.turn ?? {}) as { status?: string; error?: { message?: string } }
      side.done(turn.status ?? 'completed', turn.error?.message)
    }
    return true
  }

  private onNotice(method: string, p: Record<string, unknown> | undefined): void {
    if (p === undefined) return
    if (this.onSideNotice(method, p)) return
    if (method === 'thread/started') {
      const th = (p.thread ?? {}) as Record<string, unknown>
      const id = typeof th.id === 'string' ? th.id : typeof p.threadId === 'string' ? p.threadId : undefined
      if (id !== undefined && this.byThreadId(id) === undefined) this.ensureChild(id, typeof th.parentThreadId === 'string' ? th.parentThreadId : undefined)
      return
    }
    if ((method === 'thread/closed' || method === 'thread/archived') && typeof p.threadId === 'string' && this.children.has(p.threadId)) {
      this.endChild(p.threadId, method === 'thread/closed' ? 'completed' : 'stopped')
      return
    }
    let t = this.byThreadId(p.threadId)
    if (t === undefined) {
      // A child thread whose `thread/started` we never saw still becomes a lane instead of being dropped.
      if (typeof p.threadId !== 'string') return
      t = this.ensureChild(p.threadId)
      if (t === undefined) return
    }
    // A late item from a completed/replaced turn must not append to the next
    // turn or change its state. Token-usage notices may not name a turn.
    if (typeof p.turnId === 'string' && this.completed.has(p.turnId)) return
    if (typeof p.turnId === 'string' && t.turnId !== undefined && p.turnId !== t.turnId) return
    const item = (p.item ?? {}) as Record<string, unknown>
    switch (method) {
      case 'turn/started': {
        const id = (p.turn as { id?: unknown } | undefined)?.id
        if (typeof id !== 'string' || this.completed.has(id) || t.notifiedTurnId === id) break
        t.turnId = id; t.notifiedTurnId = id; t.content.begin(id)
        t.emit({ kind: 'turn_started' })
        break
      }
      case 'item/agentMessage/delta':
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        for (const body of t.content.delta(method, p)) t.emit(body)
        break
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta':
        if (typeof p.itemId === 'string' && t.tasks.has(p.itemId) && typeof p.delta === 'string') t.emit({ kind: 'tool_call_progress', callId: p.itemId, outputDelta: p.delta })
        break
      case 'turn/plan/updated':
        if (Array.isArray(p.plan)) t.emit({ kind: 'plan', entries: p.plan.slice(0, 200).map((step: unknown) => {
          const entry = step as { step?: unknown; status?: unknown }
          return { text: typeof entry?.step === 'string' ? entry.step.slice(0, 2000) : '', status: entry?.status === 'completed' ? 'done' : entry?.status === 'inProgress' ? 'running' : 'pending' }
        }) })
        break
      case 'item/started':
      case 'item/completed': {
        const type = String(item.type ?? '')
        const done = method === 'item/completed'
        const id = String(item.id ?? p.itemId ?? '')
        if (type === 'agentMessage' || type === 'agent_message' || type === 'reasoning') {
          if (done) for (const body of t.content.complete(item)) t.emit(body)
          // `request_user_input_async` (the tool stronger models pick) is NOT an app-server request: Codex attaches the
          // questions to the agentMessage item (`questions:[{title,options}]`, `delivery:"async"`) and the user answers with a
          // normal next message. Surface it as the platform's own question event so the same card renders as every other agent.
          const raw = Array.isArray(item.questions) ? (item.questions as Array<Record<string, unknown>>) : []
          if (raw.length > 0) t.announceAsyncQuestions(id, raw)
        }
        else if (type.replace(/[_-]/g, '').toLowerCase() === 'collabagenttoolcall' || type.replace(/[_-]/g, '').toLowerCase() === 'collabtoolcall') {
          // Native Codex collaboration/sub-agent tool item (app-server names it collabAgentToolCall; older/codex exec emits
          // collab_tool_call). Display/navigation only: the app-server still performs spawn/wait itself. Keeping the item
          // here preserves the task prompt and child thread mapping that would otherwise disappear from the UI.
          const callId = String(item.id ?? p.itemId ?? id)
          const tool = String(item.tool ?? 'collab')
          const receiverList = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
          const explicitReceivers = [...new Set([
            ...receiverList(item.receiver_thread_ids), ...receiverList(item.receiverThreadIds),
            ...receiverList(item.new_thread_ids), ...receiverList(item.newThreadIds),
            ...Object.keys((item.agents_states ?? {}) as Record<string, unknown>),
            ...Object.keys((item.agentsStates ?? {}) as Record<string, unknown>),
          ])]
          // Codex often sends `wait` with no receivers (it waits on "any"): attribute it to this thread's live children so the
          // row names the sub-agents it is actually waiting for instead of showing an unlinked wait.
          const liveChildren = [...this.children.entries()].filter(([, c]) => c.childOf === t).map(([id]) => id)
          const receivers = explicitReceivers.length === 0 && /wait/i.test(tool) ? liveChildren : explicitReceivers
          const prompt = typeof item.prompt === 'string' ? item.prompt : typeof item.task === 'string' ? item.task : undefined
          const cModel = typeof item.model === 'string' && item.model !== '' ? item.model : undefined
          const cEffort = typeof item.reasoningEffort === 'string' && item.reasoningEffort !== '' ? item.reasoningEffort : typeof item.reasoning_effort === 'string' ? item.reasoning_effort : undefined
          const input = JSON.stringify({ tool, ...(prompt !== undefined ? { prompt } : {}), ...(cModel ? { model: cModel } : {}), ...(cEffort ? { effort: cEffort } : {}), receivers })
          if (!done) {
            if (!t.announced.has(callId)) {
              t.announced.add(callId)
              t.emit({ kind: 'tool_call_started', callId, tool: `collab.${tool}`, toolKind: 'other', input })
            }
            for (const child of receivers) this.ensureChild(child, t.threadId)
          } else {
            if (!t.announced.has(callId)) {
              t.announced.add(callId)
              t.emit({ kind: 'tool_call_started', callId, tool: `collab.${tool}`, toolKind: 'other', input })
            }
            t.announced.delete(callId)
            t.emit({ kind: 'tool_call_ended', callId, result: item.status === 'failed' || item.status === 'interrupted' ? 'failed' : 'ok', content: item.agents_states !== undefined || item.agentsStates !== undefined ? [{ type: 'text', text: JSON.stringify(item.agents_states ?? item.agentsStates) }] : [] })
            // The spawn item carries the task prompt; attach it to the child lane so the UI can show what was delegated.
            if (prompt !== undefined || cModel !== undefined) for (const child of receivers) t.emit({ kind: 'task_updated', taskId: child, ...(prompt !== undefined ? { description: prompt.slice(0, 500) } : {}), ...(cModel ? { model: cModel } : {}), ...(cEffort ? { effort: cEffort } : {}), ...(t.cwd ? { cwd: t.cwd } : {}) })
          }
        }
        else if (type === 'subAgentActivity') {
          // Newer app-servers report child activity as its own item (started | interacted | interrupted | completed) instead of
          // a spawnAgent collab call. Register the child and carry its model/effort so the card can show them.
          const child = typeof item.agentThreadId === 'string' ? item.agentThreadId : undefined
          if (child !== undefined) {
            this.ensureChild(child, t.threadId)
            const m = typeof item.model === 'string' && item.model !== '' ? item.model : undefined
            const e = typeof item.reasoningEffort === 'string' && item.reasoningEffort !== '' ? item.reasoningEffort : undefined
            const name = typeof item.agentPath === 'string' ? item.agentPath : undefined
            if (name !== undefined) { const owner = t.childOf ?? t; const rec = owner.childCatalog.get(child) ?? { status: 'running' as const }; rec.name = name; owner.childCatalog.set(child, rec) }
            if (m !== undefined || e !== undefined || name !== undefined) t.emit({ kind: 'task_updated', taskId: child, ...(name ? { description: name.slice(0, 200) } : {}), ...(m ? { model: m } : {}), ...(e ? { effort: e } : {}), ...(t.cwd ? { cwd: t.cwd } : {}) })
            if (done && item.kind === 'completed') this.endChild(child, 'completed')
            else if (done && item.kind === 'interrupted') this.endChild(child, 'stopped')
          }
        }
        else if (type === 'commandExecution' || type === 'fileChange' || type === 'mcpToolCall' || type === 'webSearch') {
          // fileChange carries its payload in `changes: [{path,kind,diff}]`, not in command/path/arguments. Without this
          // the UI showed an edit with no path, no args and no output (the file was written but invisible).
          const changes = type === 'fileChange' && Array.isArray(item.changes)
            ? (item.changes as Array<{ path?: unknown; kind?: unknown; diff?: unknown }>) : []
          const kindOf = (v: unknown): string => typeof v === 'string' ? v : v && typeof v === 'object' ? (Object.keys(v as Record<string, unknown>)[0] ?? 'update') : String(v ?? 'update')
          const input = changes.length > 0
            ? JSON.stringify({ changes: changes.map((c) => ({ path: String(c.path ?? ''), kind: kindOf(c.kind), diff: String(c.diff ?? '') })) })
            : toolItemInput(item)
          const locations = changes.map((c) => ({ path: String(c.path ?? '') })).filter((x) => x.path !== '')
          const toolKind = type === 'commandExecution' ? 'shell' : type === 'webSearch' ? 'search' : type
          // mcpToolCall names the real server/tool in `server`/`tool`; keep them so the UI shows "MCP · server" and the tool.
          const mcpServer = type === 'mcpToolCall' && typeof item.server === 'string' && item.server !== '' ? item.server : undefined
          const mcpTool = type === 'mcpToolCall' && typeof item.tool === 'string' && item.tool !== '' ? item.tool : undefined
          // Semantic kind: a commandExecution is `run`, fileChange `edit`, webSearch `web`, an MCP call stays `other` (own category).
          const semKind = type === 'commandExecution' ? 'run' as const : type === 'fileChange' ? 'edit' as const : type === 'webSearch' ? 'web' as const
            : classifyTool(mcpTool ?? toolKind, input, { server: mcpServer }, locations).kind
          // Only real arguments: the complete `item` (id/type/timestamps) is never the input.
          const started = { kind: 'tool_call_started', callId: id, tool: mcpTool ?? toolKind, ...(mcpServer !== undefined ? { server: mcpServer, toolName: mcpTool } : {}), toolKind: semKind, ...(input !== undefined ? { input } : {}), ...(locations.length > 0 ? { locations } : {}) }
          if (!done) {
            t.tasks.add(id)
            if (!t.announced.has(id)) { t.announced.add(id); t.emit(started) }
          } else {
            t.tasks.delete(id)
            // A late subscriber may only see `item/completed`: still give the UI a start line carrying the input.
            if (!t.announced.has(id)) { t.announced.add(id); t.emit(started) }
            t.announced.delete(id)
            const output = changes.length > 0 ? changes.map((c) => String(c.diff ?? '')).filter(Boolean).join('\n') : undefined
            t.emit({ kind: 'tool_call_ended', callId: id, result: item.status === 'failed' || item.status === 'declined' ? 'failed' : 'ok', exitCode: typeof item.exitCode === 'number' ? item.exitCode : null, content: item.aggregatedOutput !== undefined ? [{ type: 'text', text: String(item.aggregatedOutput) }] : output !== undefined ? [{ type: 'text', text: output }] : [] })
          }
        } else if (type === 'contextCompaction') t.emit(done ? { kind: 'compaction_ended', outcome: 'completed' } : { kind: 'compaction_started' })
        break
      }
      case 'turn/completed': {
        const turn = (p.turn ?? {}) as { id?: string; status?: string; error?: { message?: string } }
        if (turn.id !== undefined && this.completed.has(turn.id)) break
        if (turn.id !== undefined) this.completed.add(turn.id)
        if (this.completed.size > 2000) this.completed.delete(this.completed.values().next().value as string)
        if (turn.id !== undefined && t.turnId !== undefined && t.turnId !== turn.id) break
        if (turn.id !== undefined && turn.status !== 'inProgress') t.lastCompletedTurnId = turn.id
        if (turn.id === undefined || t.turnId === turn.id) t.turnId = undefined
        const status = turn.status === 'failed' ? 'failed' : turn.status === 'interrupted' ? 'interrupted' : 'completed'
        t.emit({ kind: 'turn_ended', outcome: status === 'failed' ? { kind: 'failed', failure: 'unknown', reason: turn.error?.message ?? 'the turn failed' } : status === 'interrupted' ? { kind: 'aborted' } : { kind: 'completed' } })
        if (t.childOf !== undefined && t.threadId !== undefined) {
          const taskStatus = status === 'completed' ? 'completed' : status === 'interrupted' ? 'stopped' : 'failed'
          t.emit({ kind: 'task_updated', taskId: t.threadId, status: taskStatus })
          // Codex does not emit thread/closed for sub-agent threads; without this the inspector kept showing every child
          // "running" forever even after its turn had completed.
          t.emit({ kind: 'task_ended', taskId: t.threadId, status: taskStatus })
          this.endSpawnTool(t, taskStatus)
        }
        t.scheduleIdle()
        t.content.clear()
        t.announced.clear()
        break
      }
      case 'thread/name/updated': {
        // Codex names the thread on its own (threadName; older builds may use name). Reuse it as the conversation title.
        const name = typeof p.threadName === 'string' ? p.threadName : typeof p.name === 'string' ? p.name : undefined
        if (name !== undefined && name.trim() !== '') t.emit({ kind: 'session_title', title: name.trim().slice(0, 500), source: 'codex' })
        break
      }
      case 'thread/settings/updated': {
        // The engine's own read-back of the model/effort in effect (not an echo of our request).
        const settings = (p.threadSettings ?? p.settings ?? {}) as Record<string, unknown>
        const model = typeof settings.model === 'string' ? settings.model : typeof p.model === 'string' ? p.model : undefined
        const effort = typeof settings.effort === 'string' ? settings.effort : typeof p.effort === 'string' ? p.effort : undefined
        if (model !== undefined) { t.model = model; t.emit({ kind: 'model', model }) }
        if (effort !== undefined) { t.effort = effort; t.emit({ kind: 'effort', effort }) }
        break
      }
      case 'thread/tokenUsage/updated': {
        const tu = p.tokenUsage as { last?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }; modelContextWindow?: number } | undefined
        const last = tu?.last
        if (last !== undefined) t.emit({ kind: 'usage', usage: { tokens: { input: last.inputTokens ?? 0, output: last.outputTokens ?? 0 }, context: { tokens: last.totalTokens ?? null, contextWindow: tu?.modelContextWindow ?? null, percent: null } } })
        break
      }
      default: break
    }
  }

  private onRequest(method: string, p: Record<string, unknown> | undefined): Promise<unknown> | undefined {
    const known = NEW_APPROVALS.has(method) || LEGACY_APPROVALS.has(method) || method === PERMISSIONS || method === USER_INPUT || method === ELICITATION || method === DYNAMIC_TOOL
    if (!known) return Promise.reject({ code: -32601, message: `method not found: ${method}` })
    const tid = p?.threadId ?? p?.conversationId
    if (typeof tid === 'string' && this.side.has(tid)) return Promise.resolve(refusalFor(method)) // side questions never get tools or approvals
    const t = this.byThreadId(tid)
    if (t === undefined) return Promise.resolve(refusalFor(method))
    const requestId = String(p?.approvalId ?? p?.itemId ?? p?.callId ?? `perm-${String(Date.now())}-${String(t.pending.size)}`)
    const callId = typeof p?.itemId === 'string' ? p.itemId : typeof p?.callId === 'string' ? p.callId : undefined

    if (method === USER_INPUT) {
      const qs = (Array.isArray(p?.questions) ? p.questions : []) as Array<{ id?: string; header?: string; question?: string; isOther?: boolean; isSecret?: boolean; options?: Array<{ label?: string; description?: string }> | null }>
      return new Promise((resolve) => {
        t.pending.set(requestId, (input) => {
          const out: Record<string, { answers: string[] }> = {}
          for (const [k, v] of Object.entries(input?.answers ?? {})) out[k] = { answers: [v] }
          resolve({ answers: out })
        })
        t.emit({
          kind: 'app_request', requestId, type: method, requestKind: 'question', ...(callId ? { callId } : {}),
          action: String(qs[0]?.question ?? 'The agent asks a question').slice(0, 2_000),
          questions: qs.map((q, i) => ({
            id: String(q.id ?? `q${String(i)}`), text: String(q.question ?? '').slice(0, 10_000), ...(q.header ? { header: String(q.header).slice(0, 500) } : {}),
            options: (q.options ?? []).map((o, j) => ({ id: String(o.label ?? `o${String(j)}`).slice(0, 200), label: String(o.label ?? '').slice(0, 2_000), ...(o.description ? { hint: String(o.description).slice(0, 2_000) } : {}) })),
            allowOther: q.isOther === true, ...(q.isSecret ? { secret: true } : {}),
          })),
        })
      })
    }

    if (method === ELICITATION) {
      // An MCP server asks the client for input/auth. The platform cannot answer a third-party elicitation form, and a
      // silent accept would let a server collect data the user never saw: decline explicitly so Codex reports it back.
      return Promise.resolve({ action: 'decline', content: null, _meta: null })
    }
    if (method === DYNAMIC_TOOL) {
      // Client-provided dynamic tools are not registered by this node; answer the call as a failed tool instead of
      // leaving Codex waiting on a protocol error.
      return Promise.resolve({ contentItems: [{ type: 'inputText', text: 'AnywhereAI does not provide dynamic tools to Codex.' }], success: false })
    }

    // approvals: the real decision enum of the method (no availableDecisions in the real schema; tolerated if a build adds it)
    const legacy = LEGACY_APPROVALS.has(method)
    // Codex may send enum strings or tagged objects ({ decline: {...} }); String(object) produced "[object Object]" ids.
    const decisionId = (d: unknown): string => typeof d === 'string' ? d : d && typeof d === 'object' ? (Object.keys(d as Record<string, unknown>)[0] ?? 'decline') : String(d)
    const declared = Array.isArray(p?.availableDecisions) ? (p.availableDecisions as unknown[]).map(decisionId) : undefined
    const natives = declared ?? (method === PERMISSIONS ? ['accept', 'acceptForSession', 'decline'] : legacy ? ['approved', 'approved_for_session', 'denied'] : ['accept', 'acceptForSession', 'decline'])
    const pick = (input: AnswerInput | undefined): string => {
      if (input === undefined) return legacy ? 'abort' : 'decline'
      if (input.optionId !== undefined && natives.includes(input.optionId)) return input.optionId
      const kind = input.decision ?? 'deny'
      return natives.find((n) => kindOfDecision(n) === kind) ?? (legacy ? 'abort' : 'decline')
    }
    const requested = (p?.permissions ?? {}) as Record<string, unknown>
    const granted = Object.fromEntries(Object.entries(requested).filter(([, v]) => v !== null && v !== undefined))
    const kind = typeof p?.kind === 'string' && p.kind !== 'command' ? ` (${p.kind})` : ''
    const command = Array.isArray(p?.command) ? (p.command as unknown[]).map(String).join(' ') : p?.command
    return new Promise((resolve) => {
      t.pending.set(requestId, (input) => {
        const d = pick(input)
        if (method === PERMISSIONS) resolve(kindOfDecision(d) === 'deny' ? { permissions: {}, scope: 'turn' } : { permissions: granted, scope: kindOfDecision(d) === 'allow_always' ? 'session' : 'turn' })
        else resolve({ decision: nativeDecision(d) })
      })
      t.emit({
        kind: 'app_request', requestId, type: method, requestKind: 'approval',
        action: String(p?.reason ?? command ?? p?.grantRoot ?? `The agent asks for approval${kind}`).slice(0, 2_000),
        detail: [command, p?.cwd, p?.reason, p?.grantRoot, method === PERMISSIONS ? JSON.stringify(requested) : undefined, JSON.stringify(p?.changes ?? p?.patch ?? '')].filter((x) => Boolean(x) && x !== '""').join('\n').slice(0, 4_000),
        ...(callId ? { callId } : {}),
        options: natives.map((d) => ({ id: d, kind: kindOfDecision(d), name: d, nativeKind: d })),
        optionsSource: declared !== undefined ? 'native' : 'synthesized',
      })
    })
  }

  /** One side question on an EPHEMERAL thread (fork of the target, or a fresh thread fed with a snapshot). Never touches a platform session. */
  async askSide(o: SideAskOptions): Promise<SideAskResult> {
    const rpc = await this.ensure()
    const common = { cwd: o.cwd, approvalPolicy: 'never', sandbox: 'read-only', developerInstructions: SIDE_RULES }
    let threadId: string | undefined
    try {
      if (o.mode === 'fork') {
        if (o.engineRef === undefined) throw Object.assign(new Error('fork needs an engine session'), { code: 'NO_ENGINE_REF' })
        const r = (await rpc.request('thread/fork', { threadId: o.engineRef, ephemeral: true, excludeTurns: true, ...(o.lastTurnId ? { lastTurnId: o.lastTurnId } : {}), ...common }, { timeout: 30_000 })) as { thread?: { id?: string } } | undefined
        threadId = r?.thread?.id
      } else {
        const r = (await rpc.request('thread/start', { ephemeral: true, ...common }, { timeout: 30_000 })) as { thread?: { id?: string } } | undefined
        threadId = r?.thread?.id
      }
      if (threadId === undefined) throw new Error('thread/fork|start returned no thread id')
      const id = threadId
      const texts: string[] = []
      const finished = new Promise<{ status: string; error?: string | undefined }>((resolve) => { this.side.set(id, { texts, done: (status, error) => { resolve({ status, error }) } }) })
      const prompt = [o.mode === 'snapshot' && o.snapshot ? `Conversation snapshot (oldest first):\n${o.snapshot}\n` : '', `Question: ${o.question}`, `(Keep the reply under ${String(o.maxReplyChars)} characters.)`].filter(Boolean).join('\n')
      await rpc.request('turn/start', { threadId: id, input: [{ type: 'text', text: prompt, text_elements: [] }] }, { timeout: o.timeoutMs })
      let timer: NodeJS.Timeout | undefined
      const r = await Promise.race([finished, new Promise<'timeout'>((res) => { timer = setTimeout(() => { res('timeout') }, o.timeoutMs) })])
      clearTimeout(timer)
      if (r === 'timeout') { await rpc.request('turn/interrupt', { threadId: id }, { timeout: 5_000 }).catch(() => undefined); throw Object.assign(new Error('side question timed out'), { code: 'TIMEOUT' }) }
      if (r.status !== 'completed' && r.status !== 'success') throw new Error(`side turn ${r.status}${r.error ? `: ${r.error}` : ''}`)
      const text = texts.join('\n\n').trim()
      return { text: text.slice(0, o.maxReplyChars), ...(o.mode === 'fork' ? { forkRef: id } : {}) }
    } finally {
      if (threadId !== undefined) {
        this.side.delete(threadId)
        await rpc.request('thread/unsubscribe', { threadId }, { timeout: 5_000 }).catch(() => undefined)
      }
    }
  }

  forget(t: CodexSession): void {
    this.threads.delete(t)
    for (const [id, c] of this.children) if (c === t) this.children.delete(id)
  }

  async close(): Promise<void> {
    const c = this.child
    this.child = undefined
    this.rpc = undefined
    for (const t of [...this.threads, ...this.children.values()]) { t.dead = true }
    this.threads.clear()
    this.children.clear()
    await terminateChild(c)
  }
}

/**
 * Real `model/list` (the engine's own picker): `supportedReasoningEfforts` and `defaultReasoningEffort` are runtime
 * truth, never invented. An engine that cannot list models is a failed catalogue, not an empty static one.
 */
async function readCodexModels(host: CodexHost): Promise<CatalogInfo> {
  const rpc = await host.ensure()
  const r = (await rpc.request('model/list', {}, { timeout: 30_000 })) as { data?: Array<Record<string, unknown>>; models?: Array<Record<string, unknown>> } | undefined
  const models: ModelInfo[] = []
  let current: string | undefined
  for (const e of r?.data ?? r?.models ?? []) {
    const id = typeof e.model === 'string' ? e.model : typeof e.id === 'string' ? e.id : undefined
    if (id === undefined || e.hidden === true) continue
    const efforts = Array.isArray(e.supportedReasoningEfforts)
      ? e.supportedReasoningEfforts.map((o: unknown) => String((o as { reasoningEffort?: unknown })?.reasoningEffort ?? o)).filter((x) => x !== '' && x !== 'undefined')
      : undefined
    models.push({
      id, name: String(e.displayName ?? e.name ?? id),
      ...(efforts !== undefined && efforts.length > 0 ? { efforts } : {}),
      ...(typeof e.defaultReasoningEffort === 'string' ? { defaultEffort: e.defaultReasoningEffort } : {}),
    })
    if (e.isDefault === true && current === undefined) current = id
  }
  // The engine's own effective settings win for "what model/effort am I on": `config/read` returns exactly what the real
  // `codex` CLI would use (its CODEX_HOME config: gateway, model, reasoning effort). Older engines answer with an error here;
  // then the `isDefault` catalogue entry remains the best available answer.
  let configuredModel: string | undefined
  let configuredEffort: string | undefined
  try {
    const cfg = (await rpc.request('config/read', {}, { timeout: 10_000 })) as { config?: { model?: unknown; model_reasoning_effort?: unknown } } | undefined
    if (typeof cfg?.config?.model === 'string' && cfg.config.model.trim()) configuredModel = cfg.config.model.trim()
    if (typeof cfg?.config?.model_reasoning_effort === 'string' && cfg.config.model_reasoning_effort.trim()) configuredEffort = cfg.config.model_reasoning_effort.trim()
  } catch { /* engine predates config/read */ }
  // A config default missing from `model/list` (stale catalogue) is still a real, selectable model.
  if (configuredModel !== undefined && !models.some((m) => m.id === configuredModel)) models.unshift({ id: configuredModel, name: configuredModel })
  const model = configuredModel ?? current
  return {
    models,
    ...(model !== undefined ? { model } : {}),
    ...(configuredEffort !== undefined ? { effort: configuredEffort } : {}),
    canSwitch: true, source: 'runtime',
  }
}

export interface CodexAdapterOptions { idleReclaimMs?: number }

export function createCodexAdapter(spec: LaunchSpec, options: CodexAdapterOptions = {}): AgentAdapter {
  const host = new CodexHost(spec)
  const idleMs = options.idleReclaimMs ?? 600_000
  return {
    kind: 'codex',
    async detect(): Promise<DetectResult> {
      const path = findExecutable(spec.command)
      if (path === undefined) return { found: false, signedIn: 'unknown' }
      const { version } = await probeVersion(path)
      return { found: true, path, signedIn: 'unknown', ...(version ? { version } : {}) }
    },
    async listModels(): Promise<ModelInfo[]> { return (await readCodexModels(host)).models },
    async catalog(): Promise<CatalogInfo> { return readCodexModels(host) },
    defaultModel(): string | undefined { return undefined },
    capabilities(): AgentCapabilities {
      // thread/fork (ephemeral, excludeTurns) is in the REAL schema and its thread plumbing was exercised against the real binary
      // without a model turn; the model turn on the fork needs a login and is UNVERIFIED => forkProbe says so.
      return { fork: 'native', ask: ['fork', 'snapshot'], steer: true, queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true, forkProbe: 'schema_confirmed_turn_unverified' }
    },
    async listSessions(cwd?: string): Promise<EngineSessionMeta[]> {
      const rpc = await host.ensure()
      const out: EngineSessionMeta[] = []
      let cursor: string | null = null
      for (let page = 0; page < 10; page++) { // real schema: {data, nextCursor}; timestamps are epoch SECONDS
        const r = (await rpc.request('thread/list', { limit: 100, sortKey: 'updated_at', ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) }, { timeout: 30_000 })) as { data?: Array<Record<string, unknown>>; threads?: Array<Record<string, unknown>>; nextCursor?: string | null } | undefined
        for (const t of r?.data ?? r?.threads ?? []) {
          out.push({
            engineRef: String(t.id), cwd: typeof t.cwd === 'string' ? t.cwd : undefined,
            // Engine NAME only: `preview` is the first user message, and the platform must not turn owner text into a title.
            title: (typeof t.name === 'string' ? t.name : '').replace(/\s+/g, ' ').trim().slice(0, 200),
            lastAt: typeof t.updatedAt === 'number' ? t.updatedAt * (t.updatedAt < 1e12 ? 1000 : 1) : undefined,
            createdAt: typeof t.createdAt === 'number' ? t.createdAt * (t.createdAt < 1e12 ? 1000 : 1) : undefined,
            startedBy: 'device' as const, engine: 'codex',
            ...(typeof t.parentThreadId === 'string' ? { parentEngineRef: t.parentThreadId } : {}),
          })
        }
        cursor = r?.nextCursor ?? null
        if (cursor === null) break
      }
      return out
    },
    askSide(o: SideAskOptions): Promise<SideAskResult> { return host.askSide(o) },
    /** Engine-model title fallback: one ephemeral snapshot thread, a tiny prompt, no platform session touched. */
    async suggestTitle(snapshot: string): Promise<string | undefined> {
      const r = await host.askSide({
        mode: 'snapshot', cwd: process.cwd(), snapshot,
        question: 'Give this conversation a short title (2-6 words, same language as the conversation). Reply with only the title.',
        timeoutMs: 30_000, maxReplyChars: 80,
      })
      return r.text
    },
    async open(opts: OpenOptions): Promise<AdapterSession> {
      const rpc = await host.ensure()
      const s = new CodexSession(opts.sessionId, host, idleMs)
      host.threads.add(s)
      const params = {
        cwd: opts.cwd,
        ...(opts.system ? { developerInstructions: opts.system } : {}),
        ...(opts.model && opts.model !== 'default' ? { model: opts.model } : {}),
        ...(opts.mode ? { sandbox: SANDBOX[opts.mode], approvalPolicy: opts.mode === 'full' ? 'never' : 'on-request' } : {}),
      }
      s.model = opts.model && opts.model !== 'default' ? opts.model : undefined
      s.effort = opts.effort
      s.cwd = opts.cwd
      if (opts.engineRef !== undefined) {
        s.threadId = opts.engineRef
        try { await rpc.request('thread/resume', { threadId: opts.engineRef, ...params }, { timeout: 30_000 }); s.setThread(opts.engineRef); return s } catch { s.threadId = undefined }
      }
      const r = (await rpc.request('thread/start', params, { timeout: 60_000 })) as { thread?: { id?: string }; threadId?: string; model?: string } | undefined
      if (typeof r?.model === 'string') s.model = r.model
      const id = r?.thread?.id ?? r?.threadId
      if (id === undefined) { host.forget(s); throw new Error('thread/start returned no id') }
      s.setThread(id)
      return s
    },
    dispose(): Promise<void> { return host.close() },
  }
}

export type { Thread }
