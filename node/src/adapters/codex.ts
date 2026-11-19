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
import type { AgentAdapter, OpenOptions, AnswerInput, AdapterSession, DetectResult, ModelInfo, LaunchSpec, EngineSessionMeta } from './types.ts'

const SANDBOX = { read: 'read-only', write: 'workspace-write', full: 'danger-full-access' } as const

const APPROVAL_METHODS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'execCommandApproval', 'patchApproval'])

function kindOfDecision(d: string): 'allow_once' | 'allow_always' | 'deny' {
  if (d === 'accept' || d === 'approved' || d === 'acceptOnce') return 'allow_once'
  if (d === 'acceptForSession' || d === 'approved_for_session' || d === 'acceptAlways') return 'allow_always'
  return 'deny'
}

interface Thread { session: CodexSession; threadId: string | undefined }

class CodexSession implements AdapterSession {
  readonly sessionId: string
  readonly emitter: DraftEmitter
  threadId: string | undefined
  turnId: string | undefined
  dead = false
  readonly pending = new Map<string, (decision: string) => void>()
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
    const reply = (await this.host.peer().request('turn/start', { threadId: this.threadId, input: [{ type: 'text', text }] }, { timeout: 0 })) as { turn?: { id?: string }; id?: string } | undefined
    const id = reply?.turn?.id ?? reply?.id
    if (id !== undefined && !this.host.completed.has(id)) this.turnId = id
  }
  async steer(inputId: string, text: string): Promise<boolean> {
    if (this.turnId === undefined) return false
    try {
      await this.host.peer().request('turn/steer', { threadId: this.threadId, expectedTurnId: this.turnId, input: [{ type: 'text', text }] }, { timeout: 15_000 })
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
    fn(input.optionId ?? (input.decision === 'allow_always' ? 'acceptForSession' : input.decision === 'allow_once' ? 'accept' : 'decline'))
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
    for (const fn of this.pending.values()) fn('decline')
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
      await rpc.request('initialize', { clientInfo: { name: 'anywhereai-node', title: null, version: '1' } }, { timeout: 30_000 })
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

  private onNotice(method: string, p: Record<string, unknown> | undefined): void {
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
    if (!APPROVAL_METHODS.has(method)) return Promise.reject({ code: -32601, message: `method not found: ${method}` })
    const t = this.byThreadId(p?.threadId ?? p?.conversationId)
    if (t === undefined) return Promise.resolve({ decision: 'decline' })
    const natives = ((p?.availableDecisions ?? p?.decisions ?? ['accept', 'decline']) as unknown[]).map(String)
    const requestId = String(p?.approvalId ?? p?.itemId ?? p?.callId ?? `perm-${String(Date.now())}-${String(t.pending.size)}`)
    return new Promise((resolve) => {
      t.pending.set(requestId, (decision) => { resolve({ decision }) })
      t.emitter.emit({
        kind: 'app_request', requestId, type: method, requestKind: 'approval',
        action: String(p?.reason ?? p?.command ?? 'The agent asks to run an action').slice(0, 2_000),
        detail: [p?.command, p?.reason, JSON.stringify(p?.changes ?? p?.patch ?? '')].filter(Boolean).join('\n').slice(0, 4_000),
        callId: typeof p?.itemId === 'string' ? p.itemId : undefined,
        options: natives.map((d) => ({ id: d, kind: kindOfDecision(d), name: d, nativeKind: d })),
        optionsSource: Array.isArray(p?.availableDecisions) ? 'native' : 'synthesized',
      })
    })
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
      return { fork: 'none', ask: ['readonly_resume'], steer: true, queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true }
    },
    async listSessions(cwd?: string): Promise<EngineSessionMeta[]> {
      const rpc = await host.ensure()
      const r = (await rpc.request('thread/list', cwd ? { cwd } : {}, { timeout: 30_000 })) as { data?: Array<Record<string, unknown>>; threads?: Array<Record<string, unknown>> } | undefined
      return (r?.data ?? r?.threads ?? []).map((t) => ({
        engineRef: String(t.id), cwd: typeof t.cwd === 'string' ? t.cwd : undefined,
        title: String(t.preview ?? t.name ?? t.id).slice(0, 200),
        lastAt: typeof t.updatedAt === 'number' ? t.updatedAt * (t.updatedAt < 1e12 ? 1000 : 1) : undefined, startedBy: 'device' as const, engine: 'codex',
      }))
    },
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
