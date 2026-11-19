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
import type { AgentCapabilities, SessionEventDraft } from '@anywhereai/protocol'
import { cleanEnv, findExecutable, terminateChild, probeVersion } from './env.ts'
import { DraftEmitter } from './emitter.ts'
import { JsonRpcPeer, wireLines } from './jsonrpc.ts'
import type { AgentAdapter, OpenOptions, AnswerInput, AdapterSession, DetectResult, ModelInfo, LaunchSpec, EngineSessionMeta, SideAskOptions, SideAskResult } from './types.ts'

const SANDBOX = { read: 'read-only', write: 'workspace-write', full: 'danger-full-access' } as const

/**
 * Server requests verified against the real `codex app-server generate-ts` (codex-cli 0.167.0-alpha.3.2, see test/fixtures/codex-real):
 *  - `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`: answer `{decision}` with accept | acceptForSession | decline | cancel;
 *  - legacy `execCommandApproval`, `applyPatchApproval` (NOT `patchApproval`): answer `{decision}` of ReviewDecision (approved | approved_for_session | denied{rejection} | abort);
 *  - `item/permissions/requestApproval`: answer `{permissions, scope}`; `item/tool/requestUserInput`: answer `{answers:{id:{answers:[..]}}}`.
 * The real params carry NO `availableDecisions`; options are therefore synthesised from the method's documented decision enum.
 */
const NEW_APPROVALS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'])
const LEGACY_APPROVALS = new Set(['execCommandApproval', 'applyPatchApproval', 'patchApproval'])
const PERMISSIONS = 'item/permissions/requestApproval'
const USER_INPUT = 'item/tool/requestUserInput'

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
  turnId: string | undefined
  lastCompletedTurnId: string | undefined
  dead = false
  readonly pending = new Map<string, (input: AnswerInput | undefined) => void>()
  readonly tasks = new Set<string>()
  private readonly host: CodexHost
  private readonly idWaiters: Array<(id: string | undefined) => void> = []
  private idleTimer: NodeJS.Timeout | undefined
  private readonly idleMs: number

  constructor(sessionId: string, host: CodexHost, idleMs: number) {
    this.sessionId = sessionId
    this.emitter = new DraftEmitter(sessionId)
    this.host = host
    this.idleMs = idleMs
  }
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

  async prompt(inputId: string, text: string): Promise<void> {
    clearTimeout(this.idleTimer)
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged' })
    const reply = (await this.host.peer().request('turn/start', { threadId: this.threadId, input: [{ type: 'text', text, text_elements: [] }] }, { timeout: 0 })) as { turn?: { id?: string }; id?: string } | undefined
    const id = reply?.turn?.id ?? reply?.id
    if (id !== undefined && !this.host.completed.has(id)) this.turnId = id
  }
  async steer(inputId: string, text: string): Promise<boolean> {
    if (this.turnId === undefined) return false
    try {
      await this.host.peer().request('turn/steer', { threadId: this.threadId, expectedTurnId: this.turnId, input: [{ type: 'text', text, text_elements: [] }] }, { timeout: 15_000 })
      this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged' })
      return true
    } catch { return false }
  }
  async cancel(): Promise<void> {
    if (this.turnId === undefined) return
    await this.host.peer().request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, { timeout: 15_000 }).catch(() => undefined)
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
  close(): Promise<void> {
    clearTimeout(this.idleTimer)
    this.dead = true
    for (const r of this.idWaiters.splice(0)) r(undefined)
    for (const fn of this.pending.values()) fn(undefined)
    this.pending.clear()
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
    const child = spawn(bin, [...(this.spec.args ?? []), 'app-server', '--listen', 'stdio://'], { env: cleanEnv(process.env, this.spec.env ?? {}), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    this.child = child
    const rpc = new JsonRpcPeer((m) => { child.stdin.write(`${JSON.stringify(m)}\n`) })
    wireLines(child, (l) => { rpc.handleLine(l) })
    const gone = (error: Error): void => {
      rpc.close(error)
      if (this.child !== child) return
      this.child = undefined
      this.rpc = undefined
      for (const t of this.threads) { t.dead = true; t.turnId = undefined; t.emitter.emit({ kind: 'exited', code: null, reason: error.message }) }
    }
    child.on('exit', (code) => { gone(new Error(`codex exited${code === null ? '' : ` (${String(code)})`}`)) })
    child.on('error', (e) => { gone(new Error(`codex could not start: ${e.message}`)) })
    rpc.notificationHandler = (m, p) => { this.onNotice(m, p as Record<string, unknown> | undefined) }
    rpc.requestHandler = (m, p) => this.onRequest(m, p as Record<string, unknown> | undefined)
    try {
      await rpc.request('initialize', { clientInfo: { name: 'anywhereai-node', title: null, version: '1' }, capabilities: null }, { timeout: 30_000 })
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
    return undefined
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
    if (p !== undefined && this.onSideNotice(method, p)) return
    const t = this.byThreadId(p?.threadId)
    if (t === undefined || p === undefined) return
    const item = (p.item ?? {}) as Record<string, unknown>
    switch (method) {
      case 'turn/started': t.turnId = String((p.turn as { id?: unknown } | undefined)?.id ?? ''); break
      case 'item/started':
      case 'item/completed': {
        const type = String(item.type ?? '')
        const done = method === 'item/completed'
        const id = String(item.id ?? p.itemId ?? '')
        if (type === 'agentMessage' || type === 'agent_message') { if (done) t.emitter.emit({ kind: 'text_delta', text: String(item.text ?? '') }) }
        else if (type === 'reasoning') { if (done) t.emitter.emit({ kind: 'reasoning', content: { kind: 'text', text: Array.isArray(item.content) ? item.content.join('') : String(item.text ?? '') } }) }
        else if (type === 'commandExecution' || type === 'fileChange' || type === 'mcpToolCall') {
          if (!done) { t.tasks.add(id); t.emitter.emit({ kind: 'tool_call_started', callId: id, tool: type === 'commandExecution' ? 'shell' : type, input: JSON.stringify(item) }) }
          else { t.tasks.delete(id); t.emitter.emit({ kind: 'tool_call_ended', callId: id, result: item.status === 'failed' || item.status === 'declined' ? 'failed' : 'ok', exitCode: typeof item.exitCode === 'number' ? item.exitCode : null, content: item.aggregatedOutput !== undefined ? [{ type: 'text', text: String(item.aggregatedOutput) }] : [] }) }
        } else if (type === 'contextCompaction') t.emitter.emit(done ? { kind: 'compaction_ended', outcome: 'completed' } : { kind: 'compaction_started' })
        break
      }
      case 'turn/completed': {
        const turn = (p.turn ?? {}) as { id?: string; status?: string; error?: { message?: string } }
        if (turn.id !== undefined) this.completed.add(turn.id)
        if (turn.id !== undefined && turn.status !== 'inProgress') t.lastCompletedTurnId = turn.id
        if (turn.id === undefined || t.turnId === turn.id) t.turnId = undefined
        t.emitter.emit({ kind: 'turn_ended', outcome: turn.status === 'failed' ? { kind: 'failed', failure: 'unknown', reason: turn.error?.message ?? 'the turn failed' } : turn.status === 'interrupted' ? { kind: 'aborted' } : { kind: 'completed' } })
        t.scheduleIdle()
        break
      }
      case 'thread/tokenUsage/updated': {
        const tu = p.tokenUsage as { last?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }; modelContextWindow?: number } | undefined
        const last = tu?.last
        if (last !== undefined) t.emitter.emit({ kind: 'usage', usage: { tokens: { input: last.inputTokens ?? 0, output: last.outputTokens ?? 0 }, context: { tokens: last.totalTokens ?? null, contextWindow: tu?.modelContextWindow ?? null, percent: null } } })
        break
      }
      default: break
    }
  }

  private onRequest(method: string, p: Record<string, unknown> | undefined): Promise<unknown> | undefined {
    const known = NEW_APPROVALS.has(method) || LEGACY_APPROVALS.has(method) || method === PERMISSIONS || method === USER_INPUT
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
        t.emitter.emit({
          kind: 'app_request', requestId, type: method, requestKind: 'question', ...(callId ? { callId } : {}),
          action: String(qs[0]?.question ?? 'The agent asks a question').slice(0, 2_000),
          questions: qs.map((q, i) => ({
            id: String(q.id ?? `q${String(i)}`), text: String(q.question ?? '').slice(0, 10_000), ...(q.header ? { header: String(q.header).slice(0, 500) } : {}),
            options: (q.options ?? []).map((o, j) => ({ id: String(o.label ?? `o${String(j)}`).slice(0, 200), label: String(o.label ?? '').slice(0, 2_000), ...(o.description ? { hint: String(o.description).slice(0, 2_000) } : {}) })),
            ...(q.isOther ? { allowOther: true } : {}), ...(q.isSecret ? { secret: true } : {}),
          })),
        })
      })
    }

    // approvals: the real decision enum of the method (no availableDecisions in the real schema; tolerated if a build adds it)
    const legacy = LEGACY_APPROVALS.has(method)
    const declared = Array.isArray(p?.availableDecisions) ? (p.availableDecisions as unknown[]).map(String) : undefined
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
      t.emitter.emit({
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

  forget(t: CodexSession): void { this.threads.delete(t) }

  async close(): Promise<void> {
    const c = this.child
    this.child = undefined
    this.rpc = undefined
    for (const t of [...this.threads]) { t.dead = true }
    this.threads.clear()
    await terminateChild(c)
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
    async listModels(): Promise<ModelInfo[]> {
      const rpc = await host.ensure()
      const r = (await rpc.request('model/list', {}, { timeout: 30_000 })) as { data?: Array<Record<string, unknown>>; models?: Array<Record<string, unknown>> } | undefined
      return (r?.data ?? r?.models ?? []).map((e) => ({
        id: String(e.id ?? e.model), name: String(e.displayName ?? e.name ?? e.id ?? e.model),
        ...(Array.isArray(e.supportedReasoningEfforts) ? { efforts: e.supportedReasoningEfforts.map((o: unknown) => String((o as { reasoningEffort?: unknown })?.reasoningEffort ?? o)) } : {}),
      }))
    },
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
            title: String(t.name ?? t.preview ?? t.id).replace(/\s+/g, ' ').trim().slice(0, 200) || String(t.id),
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
    async open(opts: OpenOptions): Promise<AdapterSession> {
      const rpc = await host.ensure()
      const s = new CodexSession(opts.sessionId, host, idleMs)
      host.threads.add(s)
      const params = {
        cwd: opts.cwd,
        ...(opts.model && opts.model !== 'default' ? { model: opts.model } : {}),
        ...(opts.mode ? { sandbox: SANDBOX[opts.mode], approvalPolicy: opts.mode === 'full' ? 'never' : 'on-request' } : {}),
      }
      if (opts.engineRef !== undefined) {
        s.threadId = opts.engineRef
        try { await rpc.request('thread/resume', { threadId: opts.engineRef, ...params }, { timeout: 30_000 }); s.setThread(opts.engineRef); return s } catch { s.threadId = undefined }
      }
      const r = (await rpc.request('thread/start', params, { timeout: 60_000 })) as { thread?: { id?: string }; threadId?: string } | undefined
      const id = r?.thread?.id ?? r?.threadId
      if (id === undefined) { host.forget(s); throw new Error('thread/start returned no id') }
      s.setThread(id)
      return s
    },
    dispose(): Promise<void> { return host.close() },
  }
}

export type { Thread }
