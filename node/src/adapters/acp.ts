/**
 * Generic ACP (Agent Client Protocol) adapter: `<agent> --acp` over stdio JSON-RPC. `session/request_permission` becomes a
 * protocol `app_request` carrying the agent's real options; the answer is `{outcome:{outcome:'selected',optionId}}`.
 *
 * Ported (TypeScript, heavily trimmed) from DS-Bot ds-bot/src/host/local-agents/acp.js — Apache-2.0, Copyright DS-Bot
 * contributors; see NOTICE. Changes: protocol draft events, one process per adapter (no per-cwd worker pool, no MCP
 * fallback ladder, no Devin/Cursor quirks), typed; `session/new` model/config options are read into a real catalogue and
 * model/effort are applied through `session/set_config_option` / `session/set_model` (DS-Bot `setOption`). Unverified
 * against a real ACP agent (fake agent only).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import type { AgentCapabilities, InputOrigin, SessionEventDraft } from '@anywhereai/protocol'
import { cleanEnv, findExecutable, terminateChild, probeVersion } from './env.ts'
import { DraftEmitter } from './emitter.ts'
import { JsonRpcPeer, wireLines } from './jsonrpc.ts'
import type { AgentAdapter, OpenOptions, AnswerInput, AdapterSession, DetectResult, ModelInfo, LaunchSpec, CatalogInfo } from './types.ts'

const kindOf = (k: unknown): 'allow_once' | 'allow_always' | 'deny' => (k === 'allow_once' ? 'allow_once' : k === 'allow_always' ? 'allow_always' : 'deny')
const textOf = (c: unknown): string => (c !== null && typeof c === 'object' && (c as { type?: string }).type === 'text' ? String((c as { text?: unknown }).text ?? '') : '')
const toolKind = (k: unknown): 'read' | 'edit' | 'run' | 'search' | 'web' | 'other' => {
  switch (k) { case 'read': return 'read'; case 'edit': case 'delete': case 'move': return 'edit'; case 'execute': return 'run'; case 'search': return 'search'; case 'fetch': return 'web'; default: return 'other' }
}
const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const strList = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : undefined)

/** One `configOptions` entry the agent advertises (ACP session config: model / thought_level / mode …). */
interface ConfigOption { id: string; category?: string; name?: string; currentValue?: string; options?: Array<{ value: string; name?: string }> }
function configOptionsOf(raw: unknown): ConfigOption[] {
  return Array.isArray(raw) ? raw.filter(isRec).flatMap((o) => {
    const id = typeof o.id === 'string' ? o.id : undefined
    if (id === undefined) return []
    return [{
      id, ...(typeof o.category === 'string' ? { category: o.category } : {}), ...(typeof o.name === 'string' ? { name: o.name } : {}),
      ...(typeof o.currentValue === 'string' ? { currentValue: o.currentValue } : {}),
      ...(Array.isArray(o.options) ? { options: o.options.filter(isRec).flatMap((x) => (typeof x.value === 'string' ? [{ value: x.value, ...(typeof x.name === 'string' ? { name: x.name } : {}) }] : [])) } : {}),
    }]
  }) : []
}
const categoryOf = (o: ConfigOption): string => o.category ?? o.id
const findOption = (opts: readonly ConfigOption[], category: string): ConfigOption | undefined => opts.find((o) => categoryOf(o) === category || o.id === category)

/** Last model catalogue/config the agent listed: `session/new` (and later `config_option_update`) is the only source. */
interface Listed { models: ModelInfo[]; config: ConfigOption[] }

class AcpSession implements AdapterSession {
  readonly sessionId: string
  readonly emitter: DraftEmitter
  acpId: string | undefined
  dead = false
  running = false
  readonly pending = new Map<string, (optionId: string | null) => void>()
  readonly calls = new Set<string>()
  model: string | undefined
  effort: string | undefined
  config: ConfigOption[] = []
  private readonly host: AcpHost
  constructor(sessionId: string, host: AcpHost) { this.sessionId = sessionId; this.emitter = new DraftEmitter(sessionId); this.host = host }
  engineRef(): string | undefined { return this.acpId }
  whenEngineRef(): Promise<string | undefined> { return Promise.resolve(this.acpId) }
  state(): 'idle' | 'running' | 'closed' { return this.dead ? 'closed' : this.running ? 'running' : 'idle' }
  canSteer(): boolean { return false }
  activeTasks(): number { return this.calls.size }
  pendingRequests(): number { return this.pending.size }
  onEvent(cb: (d: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }
  async prompt(inputId: string, text: string, origin?: InputOrigin): Promise<void> {
    void origin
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
  /** Catalogue the agent listed for the last session it opened (ACP has no agent-global listing). */
  listed: Listed = { models: [], config: [] }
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
  /** Models the agent listed as `availableModels` (+ the config option model entries when the agent has no model list). */
  rememberModels(reply: Record<string, unknown> | undefined): void {
    const modelsRaw = isRec(reply?.models) ? reply!.models : undefined
    const fromList = Array.isArray(modelsRaw?.availableModels)
      ? modelsRaw.availableModels.filter(isRec).flatMap((m: Record<string, unknown>): ModelInfo[] => {
        const id = typeof m.modelId === 'string' ? m.modelId : typeof m.id === 'string' ? m.id : undefined
        if (id === undefined) return []
        return [{ id, name: typeof m.name === 'string' ? m.name : id }]
      })
      : []
    const config = configOptionsOf(reply?.configOptions)
    const modelOption = findOption(config, 'model')
    const fromConfig = (modelOption?.options ?? []).map((o): ModelInfo => ({ id: o.value, name: o.name ?? o.value }))
    const models = fromList.length > 0 ? fromList : fromConfig
    if (models.length === 0 && config.length === 0) return
    this.listed = { models, config }
    const effort = findOption(config, 'thought_level') ?? findOption(config, 'effort')
    if (effort !== undefined) {
      const levels = (effort.options ?? []).map((o) => o.value)
      if (levels.length > 0) this.listed.models = this.listed.models.map((m) => ({ ...m, efforts: levels, ...(effort.currentValue !== undefined ? { defaultEffort: effort.currentValue } : {}) }))
    }
  }
  private byAcpId(id: unknown): AcpSession | undefined { for (const s of this.sessions) if (s.acpId === id) return s; return undefined }
  /** Apply one config option with the real requests: `session/set_config_option`, falling back to the legacy per-category request. */
  async setOption(s: AcpSession, category: string, value: string): Promise<void> {
    const rpc = this.peer()
    const option = findOption(s.config, category)
    if (option === undefined && category === 'model') {
      await rpc.request('session/set_model', { sessionId: s.acpId, modelId: value }, { timeout: 15_000 })
      return
    }
    const reply = (await rpc.request('session/set_config_option', { sessionId: s.acpId, configId: option?.id ?? category, value }, { timeout: 15_000 })) as Record<string, unknown> | undefined
    const next = configOptionsOf(reply?.configOptions)
    if (next.length > 0) { s.config = next; this.listed.config = next }
  }
  private onNotice(method: string, p: Record<string, unknown> | undefined): void {
    if (method !== 'session/update' || p === undefined) return
    const s = this.byAcpId(p?.sessionId)
    const u = (p?.update ?? {}) as Record<string, unknown>
    if (s === undefined) return
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': s.emitter.emit({ kind: 'text_delta', text: textOf(u.content) }); break
      case 'agent_thought_chunk': s.emitter.emit({ kind: 'reasoning', content: { kind: 'text', text: textOf(u.content) } }); break
      case 'tool_call': {
        const id = String(u.toolCallId ?? ''); s.calls.add(id)
        // `rawInput` is the runtime's real argument object: pass it through as the tool input (never the whole update).
        const raw = u.rawInput
        const input = raw !== undefined && raw !== null && (typeof raw !== 'object' || Object.keys(raw as object).length > 0) ? JSON.stringify(raw) : undefined
        s.emitter.emit({ kind: 'tool_call_started', callId: id, tool: String(u.title ?? u.kind ?? 'tool'), toolKind: toolKind(u.kind), ...(typeof u.title === 'string' ? { title: u.title } : {}), ...(input !== undefined ? { input } : {}) })
        break
      }
      case 'tool_call_update': {
        const id = String(u.toolCallId ?? '')
        const raw = u.rawInput
        if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Object.keys(raw as object).length > 0)) s.emitter.emit({ kind: 'tool_call_input', callId: id, input: JSON.stringify(raw) })
        const content = u.content
        if (Array.isArray(content)) {
          const text = content.map((part) => (isRec(part) ? textOf((isRec(part.content) ? part.content : part)) : '')).filter(Boolean).join('\n')
          if (text !== '') s.emitter.emit({ kind: 'tool_call_progress', callId: id, output: text })
        }
        if (u.status === 'completed' || u.status === 'failed') { s.calls.delete(id); s.emitter.emit({ kind: 'tool_call_ended', callId: id, result: u.status === 'failed' ? 'failed' : 'ok' }) }
        break
      }
      case 'plan': s.emitter.emit({ kind: 'plan', entries: ((u.entries ?? []) as Array<{ content?: string; status?: string }>).map((e) => ({ text: String(e.content ?? ''), status: e.status === 'completed' ? 'done' as const : e.status === 'in_progress' ? 'running' as const : 'pending' as const })) }); break
      case 'usage_update': {
        const used = typeof u.used === 'number' ? u.used : typeof u.tokens === 'number' ? u.tokens : undefined
        const size = typeof u.size === 'number' ? u.size : typeof u.contextWindow === 'number' ? u.contextWindow : undefined
        if (used !== undefined || size !== undefined) s.emitter.emit({ kind: 'usage', usage: { context: { tokens: used ?? null, contextWindow: size ?? null, percent: used !== undefined && size !== undefined && size > 0 ? Math.min(1, used / size) : null } } })
        break
      }
      case 'config_option_update': {
        const next = configOptionsOf(u.configOptions)
        if (next.length === 0) break
        s.config = next; this.listed.config = next
        const model = findOption(next, 'model')?.currentValue
        if (model !== undefined && model !== s.model) { s.model = model; s.emitter.emit({ kind: 'model', model }) }
        const effort = (findOption(next, 'thought_level') ?? findOption(next, 'effort'))?.currentValue
        if (effort !== undefined && effort !== s.effort) { s.effort = effort; s.emitter.emit({ kind: 'effort', effort }) }
        break
      }
      case 'compaction_update': {
        const status = String(u.status ?? '')
        if (status === 'started' || status === 'running' || status === 'in_progress') s.emitter.emit({ kind: 'compaction_started' })
        else if (status === 'completed' || status === 'failed' || status === 'aborted') s.emitter.emit({ kind: 'compaction_ended', outcome: status === 'completed' ? 'completed' : status === 'aborted' ? 'aborted' : 'failed' })
        break
      }
      case 'available_commands_update':
      case 'session_info_update':
      case 'current_mode_update':
        break
      default:
        // Never silently drop a runtime update: keep its kind visible as an info notice.
        if (typeof u.sessionUpdate === 'string') s.emitter.emit({ kind: 'notice', tone: 'info', code: 'E_ACP_UNKNOWN_UPDATE', text: u.sessionUpdate.slice(0, 200) })
        break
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
  /** The agent-global catalogue is whatever the last `session/new` listed; an empty set is reported as such (no invention). */
  catalog(): CatalogInfo {
    const models = this.listed.models.map((m) => ({ ...m, ...(m.efforts !== undefined ? { efforts: [...m.efforts] } : {}) }))
    const model = findOption(this.listed.config, 'model')?.currentValue
    const effort = (findOption(this.listed.config, 'thought_level') ?? findOption(this.listed.config, 'effort'))?.currentValue
    return { models, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}), canSwitch: true, source: models.length > 0 || this.listed.config.length > 0 ? 'runtime' : 'static' }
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
    listModels(): Promise<ModelInfo[]> { return Promise.resolve(host.catalog().models) },
    catalog(): Promise<CatalogInfo> { return Promise.resolve(host.catalog()) },
    defaultModel(): string | undefined { return host.catalog().model },
    async probeCapabilities(): Promise<void> { await host.ensure() },
    capabilities(): AgentCapabilities { return { fork: 'none', ask: [], ...(host.forkAdvertised === undefined ? { forkProbe: 'unverified' } : { forkProbe: host.forkAdvertised ? 'advertised_not_implemented' : 'not_advertised' }), steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, resume: false } },
    async open(opts: OpenOptions): Promise<AdapterSession> {
      const rpc = await host.ensure()
      const s = new AcpSession(opts.sessionId, host)
      const reply = (await rpc.request('session/new', { cwd: opts.cwd, mcpServers: [] }, { timeout: 60_000 })) as Record<string, unknown> | undefined
      if (reply?.sessionId === undefined) throw new Error('session/new returned no sessionId')
      s.acpId = String(reply.sessionId)
      host.rememberModels(reply)
      s.config = configOptionsOf(reply.configOptions)
      s.model = findOption(s.config, 'model')?.currentValue
      s.effort = (findOption(s.config, 'thought_level') ?? findOption(s.config, 'effort'))?.currentValue
      host.sessions.add(s)
      // `--acp` takes neither model nor effort as a flag: apply them through the agent's config channel, and fail the
      // open with a clear error when the agent refuses the requested value (never run on a model the caller did not pick).
      if (opts.model !== undefined && opts.model !== 'default' && opts.model !== s.model) {
        try { await host.setOption(s, 'model', opts.model); s.model = opts.model } catch (e) { s.close().catch(() => undefined); throw Object.assign(new Error(`ACP agent did not switch to model ${opts.model}: ${e instanceof Error ? e.message : String(e)}`), { code: 'E_MODEL_UNSUPPORTED' }) }
      }
      if (opts.effort !== undefined && opts.effort !== s.effort) {
        try { await host.setOption(s, 'thought_level', opts.effort); s.effort = opts.effort } catch (e) { s.close().catch(() => undefined); throw Object.assign(new Error(`ACP agent did not accept effort ${opts.effort}: ${e instanceof Error ? e.message : String(e)}`), { code: 'E_EFFORT_UNSUPPORTED' }) }
      }
      return s
    },
    dispose(): Promise<void> { return host.close() },
  }
}
