/**
 * Generalized ACP (Agent Client Protocol) adapter supporting 17+ coding agent CLIs via lightweight dialects.
 * Rebuilt on top of Orca's `AcpJsonRpcPeer`, POSIX process-group supervisor, and dialect hooks
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.; earlier DS-Bot Apache-2.0 lineage kept in NOTICE).
 *
 * Capabilities:
 *  - Incremental NDJSON framing with 16 MiB oversized-line safety + 32 MiB write backpressure queue.
 *  - Supervised POSIX process group + crash ownership journal.
 *  - Full ACP lifecycle: `initialize` (capability negotiation), optional `authenticate`, `session/new`,
 *    `session/load` / `session/resume`, `session/fork` (when advertised), `session/prompt`, `session/cancel`,
 *    `session/set_config_option`, `session/set_model`.
 *  - Native permission approval (`session/request_permission`) + structured question forms (`elicitation/create` / `session/request_form`).
 *  - Deterministic 128 KiB UTF-8 tool output bounding and dialect hooks (OpenCode, Grok, Cursor, Kimi, Copilot, etc.).
 */
import { randomUUID } from 'node:crypto'
import {
  boundText,
  canonicalizeToolStart,
  classifyFailure,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  deriveDiffs,
  type AgentCapabilities,
  type DiffFile,
  type InputOrigin,
  type SessionEventDraft,
} from '@anywhereai/protocol'
import { cleanEnv, findExecutable, probeVersion } from './env.ts'
import { DraftEmitter } from './emitter.ts'
import { AcpJsonRpcPeer, type AcpRequestContext } from './acp-peer.ts'
import { getAcpAgentSpec, extraSearchDirsForAcp, type AcpAgentSpec, type AcpDialectHooks } from './acp-dialects.ts'
import { spawnSupervisedProcess, type SupervisedProcess } from '../runtime/supervisor.ts'
import type { OwnershipHandle, ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import type {
  AgentAdapter,
  OpenOptions,
  AnswerInput,
  AdapterSession,
  DetectResult,
  ModelInfo,
  LaunchSpec,
  CatalogInfo,
  PermissionTier,
} from './types.ts'

const kindOf = (k: unknown): 'allow_once' | 'allow_always' | 'deny' =>
  k === 'allow_once' ? 'allow_once' : k === 'allow_always' ? 'allow_always' : 'deny'

const textOf = (c: unknown): string =>
  c !== null && typeof c === 'object' && (c as { type?: string }).type === 'text'
    ? String((c as { text?: unknown }).text ?? '')
    : ''

const toolKind = (k: unknown): 'read' | 'edit' | 'run' | 'search' | 'web' | 'other' => {
  switch (k) {
    case 'read': return 'read'
    case 'edit': case 'delete': case 'move': return 'edit'
    case 'execute': return 'run'
    case 'search': return 'search'
    case 'fetch': return 'web'
    default: return 'other'
  }
}

const isRec = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/** One `configOptions` entry the agent advertises (ACP session config: model / thought_level / mode …). */
interface ConfigOption {
  id: string
  category?: string
  name?: string
  currentValue?: string
  options?: Array<{ value: string; name?: string }>
}

function configOptionsOf(raw: unknown): ConfigOption[] {
  return Array.isArray(raw)
    ? raw.filter(isRec).flatMap((o) => {
        const id = typeof o['id'] === 'string' ? o['id'] : undefined
        if (id === undefined) return []
        return [{
          id,
          ...(typeof o['category'] === 'string' ? { category: o['category'] } : {}),
          ...(typeof o['name'] === 'string' ? { name: o['name'] } : {}),
          ...(typeof o['currentValue'] === 'string' ? { currentValue: o['currentValue'] } : {}),
          ...(Array.isArray(o['options'])
            ? {
                options: o['options']
                  .filter(isRec)
                  .flatMap((x) => (typeof x['value'] === 'string'
                    ? [{ value: x['value'], ...(typeof x['name'] === 'string' ? { name: x['name'] } : {}) }]
                    : [])),
              }
            : {}),
        }]
      })
    : []
}

const categoryOf = (o: ConfigOption): string => o.category ?? o.id
const findOption = (opts: readonly ConfigOption[], category: string): ConfigOption | undefined =>
  opts.find((o) => categoryOf(o) === category || o.id === category)

interface Listed {
  models: ModelInfo[]
  config: ConfigOption[]
}

interface PendingAcpAnswer {
  resolve: (input: AnswerInput | null) => void
}

class AcpSession implements AdapterSession {
  readonly sessionId: string
  readonly emitter: DraftEmitter
  acpId: string | undefined
  dead = false
  running = false
  mode: PermissionTier = 'write'
  readonly pending = new Map<string, PendingAcpAnswer>()
  readonly calls = new Set<string>()
  model: string | undefined
  effort: string | undefined
  config: ConfigOption[] = []
  private readonly host: AcpHost

  constructor(sessionId: string, host: AcpHost) {
    this.sessionId = sessionId
    this.emitter = new DraftEmitter(sessionId)
    this.host = host
  }

  engineRef(): string | undefined { return this.acpId }
  whenEngineRef(): Promise<string | undefined> { return Promise.resolve(this.acpId) }
  state(): 'idle' | 'running' | 'closed' { return this.dead ? 'closed' : this.running ? 'running' : 'idle' }
  canSteer(): boolean { return false }
  activeTasks(): number { return this.calls.size }
  pendingRequests(): number { return this.pending.size }
  onEvent(cb: (d: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }

  async prompt(inputId: string, text: string, origin?: InputOrigin): Promise<void> {
    if (this.dead) throw new Error('ACP session is closed')
    this.running = true
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}) })
    this.emitter.emit({ kind: 'turn_started' })
    void this.host.peer().request('session/prompt', { sessionId: this.acpId, prompt: [{ type: 'text', text }] }, { timeoutMs: null }).then(
      (r) => {
        this.running = false
        const stop = (r as { stopReason?: string } | undefined)?.stopReason
        this.emitter.emit({
          kind: 'turn_ended',
          outcome: stop === 'cancelled'
            ? { kind: 'aborted' }
            : stop === 'refusal'
              ? { kind: 'failed', failure: 'invalid_request', reason: 'refusal' }
              : { kind: 'completed' },
        })
      },
      (e: unknown) => {
        this.running = false
        const reason = e instanceof Error ? e.message : String(e)
        this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'failed', failure: classifyFailure(reason), reason } })
      },
    )
    await Promise.resolve()
  }

  async cancel(): Promise<void> {
    if (this.acpId !== undefined && !this.dead) {
      this.host.peer().notify('session/cancel', { sessionId: this.acpId })
    }
  }

  async fork(boundary: 'last_turn_end' | 'now'): Promise<{ forkRef: string }> {
    void boundary
    if (!this.host.forkAdvertised || !this.acpId) {
      throw Object.assign(new Error('ACP agent does not advertise session/fork'), { code: 'E_FORK_UNSUPPORTED' })
    }
    const r = (await this.host.peer().request('session/fork', { sessionId: this.acpId }, { timeoutMs: 30_000 })) as { sessionId?: unknown } | undefined
    if (typeof r?.sessionId !== 'string' || !r.sessionId) {
      throw Object.assign(new Error('ACP session/fork returned no sessionId'), { code: 'E_FORK_UNSUPPORTED' })
    }
    return { forkRef: r.sessionId }
  }

  answer(requestId: string, input: AnswerInput): Promise<boolean> {
    const entry = this.pending.get(requestId)
    if (entry === undefined) return Promise.resolve(false)
    this.pending.delete(requestId)
    entry.resolve(input)
    return Promise.resolve(true)
  }

  close(): Promise<void> {
    if (this.dead) return Promise.resolve()
    this.dead = true
    for (const entry of this.pending.values()) entry.resolve(null)
    this.pending.clear()
    this.calls.clear()
    if (this.acpId !== undefined) {
      try { this.host.peer().notify('session/cancel', { sessionId: this.acpId }) } catch { /* ignore */ }
    }
    this.host.sessions.delete(this)
    return Promise.resolve()
  }
}

export interface AcpAdapterOptions {
  dialectId?: string
  dialect?: AcpDialectHooks
  ownership?: ProviderOwnershipJournal
  extraSearchDirs?: string[]
  directSpawn?: boolean
}

class AcpHost {
  private proc: SupervisedProcess | undefined
  private ownershipHandle: OwnershipHandle | undefined
  private rpc: AcpJsonRpcPeer | undefined
  private starting: Promise<AcpJsonRpcPeer> | undefined
  readonly sessions = new Set<AcpSession>()
  listed: Listed = { models: [], config: [] }
  forkAdvertised: boolean | undefined
  loadAdvertised = false
  resumeAdvertised = false
  private readonly spec: LaunchSpec
  private readonly opts: AcpAdapterOptions

  constructor(spec: LaunchSpec, opts: AcpAdapterOptions = {}) {
    this.spec = spec
    this.opts = opts
  }

  peer(): AcpJsonRpcPeer {
    if (this.rpc === undefined || this.rpc.closed) throw new Error('ACP agent is not running')
    return this.rpc
  }

  ensure(): Promise<AcpJsonRpcPeer> {
    if (this.rpc !== undefined && !this.rpc.closed) return Promise.resolve(this.rpc)
    this.starting ??= this.start().finally(() => { this.starting = undefined })
    return this.starting
  }

  private async start(): Promise<AcpJsonRpcPeer> {
    const bin = findExecutable(this.spec.command, process.env['PATH'] ?? '', this.opts.extraSearchDirs ?? [])
    if (bin === undefined) throw Object.assign(new Error(`${this.spec.command}: not found`), { code: 'NOT_FOUND' })
    const env = cleanEnv(process.env, this.spec.env ?? {})
    const proc = spawnSupervisedProcess({
      command: bin,
      args: [...(this.spec.args ?? [])],
      cwd: process.cwd(),
      env,
      lifetime: 'session',
      closeRequest: 'stdin-end-and-sigterm',
      direct: this.opts.directSpawn ?? false,
    })
    this.proc = proc
    if (this.opts.ownership) {
      void proc.pgid.then((pgid) => {
        if (pgid && this.proc === proc) {
          this.ownershipHandle = this.opts.ownership!.register({
            pgid,
            agentId: this.opts.dialectId ?? 'acp',
          })
        }
      })
    }

    const stdout = proc.child.stdout
    const stdin = proc.child.stdin
    if (!stdout || !stdin) {
      await proc.stop({ immediate: true }).catch(() => undefined)
      throw new Error('ACP child process missing stdio pipes')
    }

    const gone = (error: Error): void => {
      if (this.proc !== proc) return
      this.proc = undefined
      this.rpc = undefined
      this.ownershipHandle?.remove()
      this.ownershipHandle = undefined
      for (const s of [...this.sessions]) {
        s.dead = true
        s.running = false
        for (const [reqId, p] of s.pending) {
          s.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId })
          p.resolve(null)
        }
        s.pending.clear()
        s.emitter.emit({ kind: 'exited', code: null, reason: error.message })
      }
    }

    const rpc = new AcpJsonRpcPeer(stdout, stdin, {
      onNotification: (m, p) => this.onNotice(m, isRec(p) ? p : undefined),
      onRequest: (m, p, ctx) => this.onRequest(m, isRec(p) ? p : undefined, ctx),
      onClose: (err) => gone(err),
    })

    proc.child.on('exit', (code) => {
      const err = new Error(`ACP agent exited${code === null ? '' : ` (${String(code)})`}`)
      rpc.close(err)
      gone(err)
    })
    proc.child.on('error', (e) => {
      const err = new Error(`ACP agent could not start: ${e.message}`)
      rpc.close(err)
      gone(err)
    })

    try {
      const init = (await rpc.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...(this.opts.dialect?.clientCapabilities ?? {}),
        },
        clientInfo: { name: 'anywhereai-node', version: '1' },
      }, { timeoutMs: 30_000 })) as {
        authMethods?: Array<{ id?: unknown }>
        agentCapabilities?: {
          loadSession?: boolean
          sessionCapabilities?: { fork?: unknown; resume?: unknown; list?: unknown }
        }
      } | undefined

      const caps = init?.agentCapabilities
      this.forkAdvertised = caps?.sessionCapabilities?.fork !== undefined && caps.sessionCapabilities.fork !== false
      this.loadAdvertised = caps?.loadSession === true
      this.resumeAdvertised = caps?.sessionCapabilities?.resume !== undefined && caps.sessionCapabilities.resume !== false

      // Optional non-interactive auth handshake (e.g. Grok XAI_API_KEY / cached_token)
      const advertisedAuth = Array.isArray(init?.authMethods)
        ? init.authMethods.map((a) => (typeof a?.id === 'string' ? a.id : '')).filter(Boolean)
        : []
      const methodId = this.opts.dialect?.pickAuthMethod?.(advertisedAuth, env)
      if (methodId) {
        await rpc.request('authenticate', { methodId }, { timeoutMs: 15_000 }).catch(() => undefined)
      }
    } catch (e) {
      rpc.close(e instanceof Error ? e : new Error(String(e)))
      this.proc = undefined
      await proc.stop({ immediate: true }).catch(() => undefined)
      throw e
    }
    this.rpc = rpc
    return rpc
  }

  rememberModels(reply: Record<string, unknown> | undefined): void {
    const modelsRaw = isRec(reply?.['models']) ? reply!['models'] : undefined
    const fromList = Array.isArray(modelsRaw?.['availableModels'])
      ? (modelsRaw['availableModels'] as unknown[]).filter(isRec).flatMap((m): ModelInfo[] => {
          const id = typeof m['modelId'] === 'string' ? m['modelId'] : typeof m['id'] === 'string' ? m['id'] : undefined
          if (id === undefined) return []
          return [{ id, name: typeof m['name'] === 'string' ? m['name'] : id }]
        })
      : []
    const config = configOptionsOf(reply?.['configOptions'])
    const modelOption = findOption(config, 'model')
    const fromConfig = (modelOption?.options ?? []).map((o): ModelInfo => ({ id: o.value, name: o.name ?? o.value }))
    const models = fromList.length > 0 ? fromList : fromConfig
    if (models.length === 0 && config.length === 0) return
    this.listed = { models, config }
    const effort = findOption(config, 'thought_level') ?? findOption(config, 'effort')
    if (effort !== undefined) {
      const levels = (effort.options ?? []).map((o) => o.value)
      if (levels.length > 0) {
        this.listed.models = this.listed.models.map((m) => ({
          ...m,
          efforts: levels,
          ...(effort.currentValue !== undefined ? { defaultEffort: effort.currentValue } : {}),
        }))
      }
    }
  }

  private byAcpId(id: unknown): AcpSession | undefined {
    for (const s of this.sessions) if (s.acpId === id) return s
    return undefined
  }

  async setOption(s: AcpSession, category: string, value: string): Promise<void> {
    const rpc = this.peer()
    const option = findOption(s.config, category)
    if (option === undefined && category === 'model') {
      await rpc.request('session/set_model', { sessionId: s.acpId, modelId: value }, { timeoutMs: 15_000 })
      return
    }
    const reply = (await rpc.request(
      'session/set_config_option',
      { sessionId: s.acpId, configId: option?.id ?? category, value },
      { timeoutMs: 15_000 },
    )) as Record<string, unknown> | undefined
    const next = configOptionsOf(reply?.['configOptions'])
    if (next.length > 0) {
      s.config = next
      this.listed.config = next
    }
  }

  private onNotice(method: string, p: Record<string, unknown> | undefined): void {
    if (method !== 'session/update' || p === undefined) return
    const s = this.byAcpId(p['sessionId'])
    const u = isRec(p['update']) ? p['update'] : undefined
    if (s === undefined || u === undefined) return

    switch (u['sessionUpdate']) {
      case 'agent_message_chunk': {
        const txt = textOf(u['content'])
        if (txt) s.emitter.emit({ kind: 'text_delta', text: txt })
        break
      }
      case 'agent_thought_chunk': {
        const txt = textOf(u['content'])
        if (txt) s.emitter.emit({ kind: 'reasoning', content: { kind: 'text', text: txt } })
        break
      }
      case 'tool_call': {
        const id = String(u['toolCallId'] ?? '')
        s.calls.add(id)
        const raw = u['rawInput']
        const input = raw !== undefined && raw !== null && (typeof raw !== 'object' || Object.keys(raw as object).length > 0)
          ? JSON.stringify(raw)
          : undefined
        const locations = extractAcpLocations(u['locations'])
        const toolName = String(u['title'] ?? u['kind'] ?? 'tool')
        const rawKind = typeof u['kind'] === 'string' ? toolKind(u['kind']) : undefined
        const canon = canonicalizeToolStart(toolName, raw, { hintKind: rawKind }, locations)
        s.emitter.emit({
          kind: 'tool_call_started',
          callId: id,
          tool: toolName,
          toolKind: canon.toolKind,
          ...(typeof u['title'] === 'string' && u['title'] !== '' ? { title: u['title'] } : canon.title ? { title: canon.title } : {}),
          ...(input !== undefined ? { input } : {}),
          ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
          ...(canon.server ? { server: canon.server } : {}),
          ...(canon.toolName ? { toolName: canon.toolName } : {}),
        })
        break
      }
      case 'tool_call_update': {
        const id = String(u['toolCallId'] ?? '')
        const raw = u['rawInput']
        if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Object.keys(raw as object).length > 0)) {
          s.emitter.emit({ kind: 'tool_call_input', callId: id, input: JSON.stringify(raw) })
        }
        const dialectNorm = this.opts.dialect?.normalizeToolOutput?.(u) ?? {}
        const diffs: DiffFile[] = []
        let contentText = ''
        if (Array.isArray(u['content'])) {
          const parts: string[] = []
          for (const part of u['content']) {
            if (!isRec(part)) continue
            if (part['type'] === 'diff' && typeof part['path'] === 'string' && typeof part['newText'] === 'string') {
              diffs.push({ path: part['path'], oldText: typeof part['oldText'] === 'string' ? part['oldText'] : null, newText: part['newText'] })
            } else {
              const t = textOf(isRec(part['content']) ? part['content'] : part)
              if (t) parts.push(t)
            }
          }
          contentText = parts.join('\n')
        }
        const mergedOutput = contentText || dialectNorm.text || ''
        if (mergedOutput && u['status'] !== 'completed' && u['status'] !== 'failed') {
          s.emitter.emit({ kind: 'tool_call_progress', callId: id, output: boundText(mergedOutput, DEFAULT_TOOL_OUTPUT_MAX_BYTES).text })
        }
        if (u['status'] === 'completed' || u['status'] === 'failed') {
          s.calls.delete(id)
          if (diffs.length === 0 && raw !== undefined && raw !== null) {
            const derived = deriveDiffs(String(u['title'] ?? u['kind'] ?? 'edit'), raw)
            for (const d of derived) diffs.push({ path: d.path, oldText: d.oldText, newText: d.newText })
          }
          const bounded = mergedOutput ? boundText(mergedOutput, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : undefined
          s.emitter.emit({
            kind: 'tool_call_ended',
            callId: id,
            result: u['status'] === 'failed' ? 'failed' : 'ok',
            ...(bounded !== undefined ? { content: [{ type: 'text', text: bounded }] } : {}),
            ...(diffs.length > 0 ? { diff: diffs } : {}),
            ...(dialectNorm.exitCode !== undefined ? { exitCode: dialectNorm.exitCode } : {}),
          })
        }
        break
      }
      case 'plan': {
        const entries = ((u['entries'] ?? []) as Array<{ content?: string; status?: string }>).map((e) => ({
          text: String(e.content ?? ''),
          status: e.status === 'completed' ? 'done' as const : e.status === 'in_progress' ? 'running' as const : 'pending' as const,
        }))
        s.emitter.emit({ kind: 'plan', entries })
        break
      }
      case 'usage_update': {
        const used = typeof u['used'] === 'number' ? u['used'] : typeof u['tokens'] === 'number' ? u['tokens'] : undefined
        const size = typeof u['size'] === 'number' ? u['size'] : typeof u['contextWindow'] === 'number' ? u['contextWindow'] : undefined
        if (used !== undefined || size !== undefined) {
          s.emitter.emit({
            kind: 'usage',
            usage: {
              context: {
                tokens: used ?? null,
                contextWindow: size ?? null,
                percent: used !== undefined && size !== undefined && size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : null,
              },
            },
          })
        }
        break
      }
      case 'config_option_update': {
        const next = configOptionsOf(u['configOptions'])
        if (next.length === 0) break
        s.config = next
        this.listed.config = next
        const model = findOption(next, 'model')?.currentValue
        if (model !== undefined && model !== s.model) { s.model = model; s.emitter.emit({ kind: 'model', model }) }
        const effort = (findOption(next, 'thought_level') ?? findOption(next, 'effort'))?.currentValue
        if (effort !== undefined && effort !== s.effort) { s.effort = effort; s.emitter.emit({ kind: 'effort', effort }) }
        break
      }
      case 'compaction_update': {
        const status = String(u['status'] ?? '')
        if (status === 'started' || status === 'running' || status === 'in_progress') s.emitter.emit({ kind: 'compaction_started' })
        else if (status === 'completed' || status === 'failed' || status === 'aborted' || status === 'cancelled') {
          s.emitter.emit({ kind: 'compaction_ended', outcome: status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'aborted' })
        }
        break
      }
      case 'session_info_update': {
        if (typeof u['title'] === 'string' && u['title'].trim()) {
          s.emitter.emit({ kind: 'session_title', title: u['title'].trim().slice(0, 500), source: this.opts.dialectId ?? 'acp' })
        }
        const comp = this.opts.dialect?.compactionFromInfo?.(u)
        if (comp === 'started') s.emitter.emit({ kind: 'compaction_started' })
        else if (comp) s.emitter.emit({ kind: 'compaction_ended', outcome: comp })
        const retry = this.opts.dialect?.retryFromInfo?.(u)
        if (retry) s.emitter.emit({ kind: 'retry', attempt: retry.attempt, ...(retry.reason ? { reason: retry.reason } : {}) })
        break
      }
      case 'available_commands_update':
      case 'current_mode_update':
        break
      default:
        if (typeof u['sessionUpdate'] === 'string') {
          s.emitter.emit({ kind: 'notice', tone: 'info', code: 'E_ACP_UNKNOWN_UPDATE', text: u['sessionUpdate'].slice(0, 200) })
        }
        break
    }
  }

  private onRequest(method: string, p: Record<string, unknown> | undefined, ctx: AcpRequestContext): Promise<unknown> {
    if (method === 'session/request_permission') {
      const s = this.byAcpId(p?.['sessionId'])
      if (s === undefined) return Promise.reject({ code: -32603, message: 'unknown session' })
      const options = ((p?.['options'] ?? []) as Array<{ optionId?: string; name?: string; kind?: string }>).map((o) => ({
        id: String(o.optionId),
        kind: kindOf(o.kind),
        name: String(o.name ?? o.optionId),
        nativeKind: o.kind,
      }))
      // Full permission mode auto-approves permission requests when allowed by the dialect
      if (s.mode === 'full' && this.opts.dialect?.autoApproveInFullMode) {
        const allowOpt = options.find((o) => o.kind === 'allow_always') ?? options.find((o) => o.kind === 'allow_once')
        if (allowOpt) return Promise.resolve({ outcome: { outcome: 'selected', optionId: allowOpt.id } })
      }
      const call = isRec(p?.['toolCall']) ? p!['toolCall'] : {}
      const requestId = `acp-${String(call['toolCallId'] ?? randomUUID().slice(0, 8))}-${String(s.pending.size)}`
      return new Promise((resolve) => {
        const onAbort = (): void => {
          if (!s.pending.delete(requestId)) return
          s.emitter.emit({ kind: 'app_request_cancelled', requestId })
          resolve({ outcome: { outcome: 'cancelled' } })
        }
        ctx.signal.addEventListener('abort', onAbort, { once: true })
        s.pending.set(requestId, {
          resolve: (input) => {
            ctx.signal.removeEventListener('abort', onAbort)
            if (!input) { resolve({ outcome: { outcome: 'cancelled' } }); return }
            const chosenId = input.optionId ?? options.find((o) => o.kind === input.decision)?.id
            resolve(chosenId ? { outcome: { outcome: 'selected', optionId: chosenId } } : { outcome: { outcome: 'cancelled' } })
          },
        })
        s.emitter.emit({
          kind: 'app_request',
          requestId,
          type: method,
          requestKind: 'approval',
          action: String(call['title'] ?? 'The agent asks for permission'),
          ...(typeof call['toolCallId'] === 'string' ? { callId: call['toolCallId'] } : {}),
          options,
          optionsSource: 'native',
        })
      })
    }

    // Structured ACP user question / elicitation form (OpenCode 2, Grok, OMP, etc.)
    if (method === 'elicitation/create' || method === 'session/request_form') {
      const s = this.byAcpId(p?.['sessionId']) ?? (this.sessions.size === 1 ? this.sessions.values().next().value as AcpSession : undefined)
      if (!s) return Promise.resolve({ action: 'decline' })
      const requestId = `acp-form-${randomUUID().slice(0, 8)}`
      const message = typeof p?.['message'] === 'string' ? p['message'] : 'The agent asks a question'
      const schema = isRec(p?.['requestedSchema']) ? p!['requestedSchema'] : undefined
      const props = isRec(schema?.['properties']) ? schema!['properties'] : {}
      const questions = Object.entries(props).map(([key, def]) => {
        const d = isRec(def) ? def : {}
        const enumOpts = Array.isArray(d['enum']) ? d['enum'].map((v) => ({ id: String(v), label: String(v) })) : []
        return {
          id: key,
          text: typeof d['description'] === 'string' ? d['description'] : typeof d['title'] === 'string' ? d['title'] : key,
          options: enumOpts,
          allowOther: enumOpts.length === 0,
        }
      })
      const finalQuestions = questions.length > 0 ? questions : [{ id: 'answer', text: message, options: [], allowOther: true }]
      return new Promise((resolve) => {
        const onAbort = (): void => {
          if (!s.pending.delete(requestId)) return
          s.emitter.emit({ kind: 'app_request_cancelled', requestId })
          resolve({ action: 'cancel' })
        }
        ctx.signal.addEventListener('abort', onAbort, { once: true })
        s.pending.set(requestId, {
          resolve: (input) => {
            ctx.signal.removeEventListener('abort', onAbort)
            if (!input?.answers) { resolve({ action: 'decline' }); return }
            resolve({ action: 'accept', content: input.answers })
          },
        })
        s.emitter.emit({
          kind: 'app_request',
          requestId,
          type: method,
          requestKind: 'question',
          action: message,
          questions: finalQuestions,
        })
      })
    }

    return Promise.reject({ code: -32601, message: `method not found: ${method}` })
  }

  catalog(): CatalogInfo {
    const models = this.listed.models.map((m) => ({ ...m, ...(m.efforts !== undefined ? { efforts: [...m.efforts] } : {}) }))
    const model = findOption(this.listed.config, 'model')?.currentValue
    const effort = (findOption(this.listed.config, 'thought_level') ?? findOption(this.listed.config, 'effort'))?.currentValue
    return {
      models,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      canSwitch: true,
      source: models.length > 0 || this.listed.config.length > 0 ? 'runtime' : 'static',
    }
  }

  async close(): Promise<void> {
    const proc = this.proc
    this.proc = undefined
    const rpc = this.rpc
    this.rpc = undefined
    rpc?.close()
    for (const s of [...this.sessions]) {
      s.dead = true
      for (const p of s.pending.values()) p.resolve(null)
      s.pending.clear()
    }
    this.sessions.clear()
    if (proc) await proc.stop().catch(() => undefined)
    this.ownershipHandle?.remove()
    this.ownershipHandle = undefined
  }
}

function extractAcpLocations(raw: unknown): Array<{ path: string; line?: number }> {
  if (!Array.isArray(raw)) return []
  const out: Array<{ path: string; line?: number }> = []
  for (const item of raw) {
    if (!isRec(item) || typeof item['path'] !== 'string' || !item['path']) continue
    out.push({ path: item['path'], ...(typeof item['line'] === 'number' ? { line: item['line'] } : {}) })
  }
  return out
}

export function createAcpAdapter(spec: LaunchSpec, options: AcpAdapterOptions = {}): AgentAdapter {
  const host = new AcpHost(spec, options)
  return {
    kind: options.dialectId ? `acp:${options.dialectId}` : 'acp',
    async detect(): Promise<DetectResult> {
      const path = findExecutable(spec.command, process.env['PATH'] ?? '', options.extraSearchDirs ?? [])
      if (path === undefined) return { found: false, signedIn: 'unknown' }
      const { version } = await probeVersion(path)
      return { found: true, path, signedIn: 'unknown', ...(version ? { version } : {}) }
    },
    listModels(): Promise<ModelInfo[]> { return Promise.resolve(host.catalog().models) },
    catalog(): Promise<CatalogInfo> { return Promise.resolve(host.catalog()) },
    defaultModel(): string | undefined { return host.catalog().model },
    async probeCapabilities(): Promise<void> { await host.ensure() },
    capabilities(): AgentCapabilities {
      const forkSupported = host.forkAdvertised === true
      const resumeSupported = host.resumeAdvertised || host.loadAdvertised || options.dialect?.supportsResume === true
      return {
        fork: forkSupported ? 'native' : 'none',
        ask: [],
        forkProbe: host.forkAdvertised === undefined ? 'unverified' : forkSupported ? 'verified' : 'not_advertised',
        steer: false,
        queue: { supported: true, durable: false },
        withdraw: false,
        discover: false,
        resume: resumeSupported,
        transport: 'acp',
        contextUsage: true,
        approvalEnforcement: true,
        ...(options.dialectId ? { dialect: options.dialectId } : {}),
      }
    },
    async configure(opts: { sessionId: string; model?: string | null; effort?: string | null }): Promise<unknown> {
      const s = [...host.sessions].find((x) => x.sessionId === opts.sessionId)
      if (!s || s.dead) return { hotSwitched: false }
      if (opts.model && opts.model !== 'default' && opts.model !== s.model) {
        await host.setOption(s, 'model', opts.model)
        s.model = opts.model
      }
      if (opts.effort && opts.effort !== s.effort) {
        await host.setOption(s, 'thought_level', opts.effort)
        s.effort = opts.effort
      }
      return { hotSwitched: true }
    },
    async open(opts: OpenOptions): Promise<AdapterSession> {
      const rpc = await host.ensure()
      const s = new AcpSession(opts.sessionId, host)
      s.mode = opts.mode ?? 'write'
      let reply: Record<string, unknown> | undefined
      if (opts.engineRef && (host.resumeAdvertised || host.loadAdvertised)) {
        const method = host.resumeAdvertised ? 'session/resume' : 'session/load'
        try {
          reply = (await rpc.request(method, { sessionId: opts.engineRef, cwd: opts.cwd, mcpServers: [] }, { timeoutMs: 60_000 })) as Record<string, unknown> | undefined
          s.acpId = typeof reply?.['sessionId'] === 'string' ? reply['sessionId'] : opts.engineRef
        } catch {
          reply = undefined
        }
      }
      if (!s.acpId) {
        reply = (await rpc.request('session/new', { cwd: opts.cwd, mcpServers: [] }, { timeoutMs: 60_000 })) as Record<string, unknown> | undefined
        if (reply?.['sessionId'] === undefined) throw new Error('session/new returned no sessionId')
        s.acpId = String(reply['sessionId'])
      }
      host.rememberModels(reply)
      s.config = configOptionsOf(reply?.['configOptions'])
      s.model = findOption(s.config, 'model')?.currentValue
      s.effort = (findOption(s.config, 'thought_level') ?? findOption(s.config, 'effort'))?.currentValue
      host.sessions.add(s)

      if (opts.model !== undefined && opts.model !== 'default' && opts.model !== s.model) {
        try {
          await host.setOption(s, 'model', opts.model)
          s.model = opts.model
        } catch (e) {
          s.close().catch(() => undefined)
          throw Object.assign(new Error(`ACP agent did not switch to model ${opts.model}: ${e instanceof Error ? e.message : String(e)}`), { code: 'E_MODEL_UNSUPPORTED' })
        }
      }
      if (opts.effort !== undefined && opts.effort !== s.effort) {
        try {
          await host.setOption(s, 'thought_level', opts.effort)
          s.effort = opts.effort
        } catch (e) {
          s.close().catch(() => undefined)
          throw Object.assign(new Error(`ACP agent did not accept effort ${opts.effort}: ${e instanceof Error ? e.message : String(e)}`), { code: 'E_EFFORT_UNSUPPORTED' })
        }
      }
      return s
    },
    dispose(): Promise<void> { return host.close() },
  }
}

/** Create an ACP adapter pre-configured with one of the built-in multi-agent dialects (e.g. `opencode`, `grok`, `cursor`, `kimi`). */
export function createDialectAcpAdapter(
  agentId: string,
  overrides: { command?: string; env?: Record<string, string>; mode?: PermissionTier; ownership?: ProviderOwnershipJournal } = {},
): AgentAdapter {
  const spec = getAcpAgentSpec(agentId)
  if (!spec) throw new Error(`Unknown ACP agent dialect: ${agentId}`)
  return createAcpAdapter(
    {
      command: overrides.command ?? spec.command,
      args: spec.args({ ...(overrides.mode ? { mode: overrides.mode } : {}) }),
      env: { ...(spec.env ?? {}), ...(overrides.env ?? {}) },
    },
    {
      dialectId: spec.id,
      ...(spec.dialect ? { dialect: spec.dialect } : {}),
      ...(overrides.ownership ? { ownership: overrides.ownership } : {}),
      extraSearchDirs: extraSearchDirsForAcp(spec),
    },
  )
}

export type { AcpAgentSpec, AcpDialectHooks }
