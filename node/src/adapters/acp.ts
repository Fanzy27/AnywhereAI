/**
 * Generic ACP (Agent Client Protocol) adapter: `<agent> --acp` over stdio JSON-RPC. `session/request_permission` becomes a
 * protocol `app_request` carrying the agent's real options; the answer is `{outcome:{outcome:'selected',optionId}}`.
 *
 * Ported (TypeScript, heavily trimmed) from DS-Bot ds-bot/src/host/local-agents/acp.js — Apache-2.0, Copyright DS-Bot
 * contributors; see NOTICE. Changes: protocol draft events, one process per adapter (no per-cwd worker pool, no MCP
 * fallback ladder, no Devin/Cursor quirks), typed. Unverified against any real ACP agent (fake agent only).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import type { AgentCapabilities, SessionEventDraft } from '@anywhereai/protocol'
import { cleanEnv, findExecutable, terminateChild, probeVersion } from './env.ts'
import { DraftEmitter } from './emitter.ts'
import { JsonRpcPeer, wireLines } from './jsonrpc.ts'
import type { AgentAdapter, OpenOptions, AnswerInput, AdapterSession, DetectResult, ModelInfo, LaunchSpec } from './types.ts'

const kindOf = (k: unknown): 'allow_once' | 'allow_always' | 'deny' => (k === 'allow_once' ? 'allow_once' : k === 'allow_always' ? 'allow_always' : 'deny')
const textOf = (c: unknown): string => (c !== null && typeof c === 'object' && (c as { type?: string }).type === 'text' ? String((c as { text?: unknown }).text ?? '') : '')
const toolKind = (k: unknown): 'read' | 'edit' | 'run' | 'search' | 'web' | 'other' => {
  switch (k) { case 'read': return 'read'; case 'edit': case 'delete': case 'move': return 'edit'; case 'execute': return 'run'; case 'search': return 'search'; case 'fetch': return 'web'; default: return 'other' }
}

class AcpSession implements AdapterSession {
  readonly sessionId: string
  readonly emitter: DraftEmitter
  acpId: string | undefined
  dead = false
  running = false
  readonly pending = new Map<string, (optionId: string | null) => void>()
  readonly calls = new Set<string>()
  private readonly host: AcpHost
  constructor(sessionId: string, host: AcpHost) { this.sessionId = sessionId; this.emitter = new DraftEmitter(sessionId); this.host = host }
  engineRef(): string | undefined { return this.acpId }
  whenEngineRef(): Promise<string | undefined> { return Promise.resolve(this.acpId) }
  state(): 'idle' | 'running' | 'closed' { return this.dead ? 'closed' : this.running ? 'running' : 'idle' }
  canSteer(): boolean { return false }
  activeTasks(): number { return this.calls.size }
  pendingRequests(): number { return this.pending.size }
  onEvent(cb: (d: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }
  async prompt(inputId: string, text: string): Promise<void> {
    this.running = true
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged' })
    void this.host.peer().request('session/prompt', { sessionId: this.acpId, prompt: [{ type: 'text', text }] }, { timeout: 0 }).then((r) => {
      this.running = false
      const stop = (r as { stopReason?: string } | undefined)?.stopReason
      this.emitter.emit({ kind: 'turn_ended', outcome: stop === 'cancelled' ? { kind: 'aborted' } : stop === 'refusal' ? { kind: 'failed', failure: 'unknown', reason: 'refusal' } : { kind: 'completed' } })
    }, (e: unknown) => {
      this.running = false
      this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'failed', failure: 'unknown', reason: e instanceof Error ? e.message : String(e) } })
    })
    await Promise.resolve()
  }
  async cancel(): Promise<void> { if (this.acpId !== undefined) this.host.peer().notify('session/cancel', { sessionId: this.acpId }) }
  answer(requestId: string, input: AnswerInput): Promise<boolean> {
    const fn = this.pending.get(requestId)
    if (fn === undefined) return Promise.resolve(false)
    this.pending.delete(requestId)
    fn(input.optionId ?? null)
    return Promise.resolve(true)
  }
  close(): Promise<void> {
    this.dead = true
    for (const fn of this.pending.values()) fn(null)
    this.pending.clear()
    if (this.acpId !== undefined) this.host.peer().notify('session/cancel', { sessionId: this.acpId })
    this.host.sessions.delete(this)
    return Promise.resolve()
  }
}

class AcpHost {
  private child: ChildProcess | undefined
  private rpc: JsonRpcPeer | undefined
  private starting: Promise<JsonRpcPeer> | undefined
  readonly sessions = new Set<AcpSession>()
  private readonly spec: LaunchSpec
  constructor(spec: LaunchSpec) { this.spec = spec }
  peer(): JsonRpcPeer { if (this.rpc === undefined) throw new Error('ACP agent is not running'); return this.rpc }
  ensure(): Promise<JsonRpcPeer> {
    if (this.rpc !== undefined) return Promise.resolve(this.rpc)
    this.starting ??= this.start().finally(() => { this.starting = undefined })
    return this.starting
  }
  private async start(): Promise<JsonRpcPeer> {
    const bin = findExecutable(this.spec.command)
    if (bin === undefined) throw Object.assign(new Error(`${this.spec.command}: not found`), { code: 'NOT_FOUND' })
    const child = spawn(bin, [...(this.spec.args ?? [])], { env: cleanEnv(process.env, this.spec.env ?? {}), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    this.child = child
    const rpc = new JsonRpcPeer((m) => { child.stdin.write(`${JSON.stringify(m)}\n`) })
    wireLines(child, (l) => { rpc.handleLine(l) })
    const gone = (error: Error): void => {
      rpc.close(error)
      if (this.child !== child) return
      this.child = undefined; this.rpc = undefined
      for (const s of this.sessions) { s.dead = true; s.running = false; s.emitter.emit({ kind: 'exited', code: null, reason: error.message }) }
    }
    child.on('exit', (c) => { gone(new Error(`ACP agent exited${c === null ? '' : ` (${String(c)})`}`)) })
    child.on('error', (e) => { gone(new Error(`ACP agent could not start: ${e.message}`)) })
    rpc.notificationHandler = (m, p) => { this.onNotice(m, p as Record<string, unknown> | undefined) }
    rpc.requestHandler = (m, p) => this.onRequest(m, p as Record<string, unknown> | undefined)
    try {
      const init = (await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'anywhereai-node', version: '1' } }, { timeout: 30_000 })) as { agentCapabilities?: { sessionCapabilities?: { fork?: unknown } } } | undefined
      // UNVERIFIED path (kimi docs: sessionCapabilities.fork); we only record that the agent advertises it, no ACP fork is implemented
      this.forkAdvertised = init?.agentCapabilities?.sessionCapabilities?.fork !== undefined && init.agentCapabilities.sessionCapabilities.fork !== false
    } catch (e) { rpc.close(e); this.child = undefined; void terminateChild(child); throw e }
    this.rpc = rpc
    return rpc
  }
  forkAdvertised: boolean | undefined
  private byAcpId(id: unknown): AcpSession | undefined { for (const s of this.sessions) if (s.acpId === id) return s; return undefined }
  private onNotice(method: string, p: Record<string, unknown> | undefined): void {
    if (method !== 'session/update') return
    const s = this.byAcpId(p?.sessionId)
    const u = (p?.update ?? {}) as Record<string, unknown>
    if (s === undefined) return
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': s.emitter.emit({ kind: 'text_delta', text: textOf(u.content) }); break
      case 'agent_thought_chunk': s.emitter.emit({ kind: 'reasoning', content: { kind: 'text', text: textOf(u.content) } }); break
      case 'tool_call': { const id = String(u.toolCallId ?? ''); s.calls.add(id); s.emitter.emit({ kind: 'tool_call_started', callId: id, tool: String(u.title ?? u.kind ?? 'tool'), toolKind: toolKind(u.kind), title: typeof u.title === 'string' ? u.title : undefined, input: u.rawInput === undefined ? undefined : JSON.stringify(u.rawInput) }); break }
      case 'tool_call_update': {
        const id = String(u.toolCallId ?? '')
        if (u.status === 'completed' || u.status === 'failed') { s.calls.delete(id); s.emitter.emit({ kind: 'tool_call_ended', callId: id, result: u.status === 'failed' ? 'failed' : 'ok' }) }
        break
      }
      case 'plan': s.emitter.emit({ kind: 'plan', entries: ((u.entries ?? []) as Array<{ content?: string; status?: string }>).map((e) => ({ text: String(e.content ?? ''), status: e.status === 'completed' ? 'done' as const : e.status === 'in_progress' ? 'running' as const : 'pending' as const })) }); break
      default: break
    }
  }
  private onRequest(method: string, p: Record<string, unknown> | undefined): Promise<unknown> | undefined {
    if (method !== 'session/request_permission') return Promise.reject({ code: -32601, message: `method not found: ${method}` })
    const s = this.byAcpId(p?.sessionId)
    if (s === undefined) return Promise.reject({ code: -32603, message: 'unknown session' })
    const options = ((p?.options ?? []) as Array<{ optionId?: string; name?: string; kind?: string }>).map((o) => ({ id: String(o.optionId), kind: kindOf(o.kind), name: String(o.name ?? o.optionId), nativeKind: o.kind }))
    const call = (p?.toolCall ?? {}) as Record<string, unknown>
    const requestId = `acp-${String(call.toolCallId ?? Date.now())}-${String(s.pending.size)}`
    return new Promise((resolve) => {
      s.pending.set(requestId, (optionId) => { resolve(optionId === null ? { outcome: { outcome: 'cancelled' } } : { outcome: { outcome: 'selected', optionId } }) })
      s.emitter.emit({ kind: 'app_request', requestId, type: method, requestKind: 'approval', action: String(call.title ?? 'The agent asks for permission'), callId: typeof call.toolCallId === 'string' ? call.toolCallId : undefined, options, optionsSource: 'native' })
    })
  }
  async close(): Promise<void> { const c = this.child; this.child = undefined; this.rpc = undefined; this.sessions.clear(); await terminateChild(c) }
}

export function createAcpAdapter(spec: LaunchSpec): AgentAdapter {
  const host = new AcpHost(spec)
  return {
    kind: 'acp',
    async detect(): Promise<DetectResult> {
      const path = findExecutable(spec.command)
      if (path === undefined) return { found: false, signedIn: 'unknown' }
      const { version } = await probeVersion(path)
      return { found: true, path, signedIn: 'unknown', ...(version ? { version } : {}) }
    },
    listModels(): Promise<ModelInfo[]> { return Promise.resolve([]) },
    async probeCapabilities(): Promise<void> { await host.ensure() },
    capabilities(): AgentCapabilities { return { fork: 'none', ask: [], ...(host.forkAdvertised === undefined ? { forkProbe: 'unverified' } : { forkProbe: host.forkAdvertised ? 'advertised_not_implemented' : 'not_advertised' }), steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, resume: false } },
    async open(opts: OpenOptions): Promise<AdapterSession> {
      const rpc = await host.ensure()
      const s = new AcpSession(opts.sessionId, host)
      const r = (await rpc.request('session/new', { cwd: opts.cwd, mcpServers: [] }, { timeout: 60_000 })) as { sessionId?: string } | undefined
      if (r?.sessionId === undefined) throw new Error('session/new returned no sessionId')
      s.acpId = r.sessionId
      host.sessions.add(s)
      return s
    },
    dispose(): Promise<void> { return host.close() },
  }
}
