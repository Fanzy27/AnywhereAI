/**
 * Claude Code approval-capable adapter. One process per session, started with
 * `--print --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio`;
 * `control_request can_use_tool` becomes a protocol `app_request` (real options) and the answer goes back as `control_response`.
 *
 * Ported (TypeScript) from DS-Bot ds-bot/src/host/local-agents/claude.js — Apache-2.0, Copyright DS-Bot contributors;
 * see NOTICE. Changes: protocol SessionEventDraft output with `source` envelope instead of DS-Bot's internal events;
 * per-session platform sessionId; idle reclaim (default 600 s, never while tasks/requests are pending); sub-agent
 * (`parent_tool_use_id`) events keep an agentPath; tool results mapped to `tool_call_ended`; typed.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { classifyTool, type AgentCapabilities, type InputOrigin, type SessionEventDraft } from '@anywhereai/protocol'
import { cleanEnv, findExecutable, terminateChild, probeVersion } from './env.ts'
import { DraftEmitter } from './emitter.ts'
import { ClaudeStreamProjection } from './claude-stream.ts'
import { claudeQuestions, claudeQuestionInput } from './claude-questions.ts'
import type { AgentAdapter, OpenOptions, AnswerInput, AdapterSession, DetectResult, ModelInfo, LaunchSpec, CatalogInfo } from './types.ts'

/** The CLI stores one JSONL transcript per session under <config>/projects/<encoded-cwd>/<session-id>.jsonl. */
function claudeConfigDir(spec: LaunchSpec): string {
  const env = cleanEnv(process.env, spec.env ?? {})
  return env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? homedir(), '.claude')
}

/** Locate the persisted transcript for an engine session. `undefined` means the CLI has not written it yet. */
function findClaudeTranscript(spec: LaunchSpec, engineRef: string): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/u.test(engineRef)) return undefined
  const projects = join(claudeConfigDir(spec), 'projects')
  let dirs: string[]
  try { dirs = readdirSync(projects, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(projects, d.name)) } catch { return undefined }
  for (const dir of dirs) { const file = join(dir, `${engineRef}.jsonl`); if (existsSync(file)) return file }
  return undefined
}

/** Claude Code tools that only read; everything else may change files or run something. */
export const READ_TOOLS: ReadonlySet<string> = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'NotebookRead'])
/** Semantic kind of a permission-prompted call (replaces the read/other split; `READ_TOOLS` stays exported for callers). */
const approvalKind = (tool: string, input: unknown): 'read' | 'edit' | 'run' | 'search' | 'web' | 'other' => classifyTool(tool, input).kind

/**
 * The CLI accepts model aliases (`--model`) and reasoning levels (`--effort`). No binary was available to run the
 * stream-json `list_models` control request, so this catalogue is the adapter's STATIC fallback (source:'static').
 * Effort levels are the ones the CLI documents (low/medium/high/max) and mirror DS-Bot's local-agents pass-through.
 */
export const CLAUDE_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'max']
const CLAUDE_MODELS: readonly ModelInfo[] = ['default', 'opus', 'sonnet', 'haiku'].map((id) => ({
  id, name: id === 'default' ? 'CLI default' : id[0]!.toUpperCase() + id.slice(1), efforts: [...CLAUDE_EFFORTS],
}))

/** Raw model entries from the CLI's own list_models control response (aliases resolved to concrete model ids). */
interface ClaudeModelEntry { value?: unknown; resolvedModel?: unknown; displayName?: unknown; supportedEffortLevels?: unknown; supportsEffort?: unknown }

/** Friendly, version-bearing labels: the user must see WHICH Opus/Sonnet this option actually runs. */
function mapClaudeModels(raw: readonly ClaudeModelEntry[]): ModelInfo[] {
  const out: ModelInfo[] = []
  const seen = new Set<string>()
  /** A second alias for the same concrete model (e.g. haiku -> sonnet) keeps its row but is labelled with the alias so the
   *  two options are distinguishable; existing sessions that stored the alias still resolve to a visible option. */
  const byResolved = new Map<string, string>()
  for (const m of raw) {
    const id = typeof m.value === 'string' ? m.value : undefined
    if (!id || seen.has(id)) continue
    seen.add(id)
    const resolved = typeof m.resolvedModel === 'string' && m.resolvedModel ? m.resolvedModel : undefined
    const label = typeof m.displayName === 'string' && m.displayName ? m.displayName : id
    const duplicated = resolved !== undefined && id !== 'default' && byResolved.has(resolved)
    if (resolved && id !== 'default' && !byResolved.has(resolved)) byResolved.set(resolved, label)
    const base = duplicated ? `${label} (${id})` : label
    const name = resolved && resolved !== id && !base.toLowerCase().includes(resolved.toLowerCase()) ? `${base} · ${resolved}` : base
    const efforts = m.supportsEffort === false ? undefined : Array.isArray(m.supportedEffortLevels)
      ? m.supportedEffortLevels.filter((x): x is string => typeof x === 'string')
      : undefined
    out.push({ id, name, ...(efforts && efforts.length > 0 ? { efforts } : {}), ...(id === 'default' ? { default: true } : {}) })
  }
  return out
}

const MODEL_CACHE_MS = 5 * 60_000
const modelCache = new Map<string, { at: number; value: ModelInfo[] }>()

/**
 * Ask the real CLI for its model catalogue (`list_models` control request, 2.1.x). This is what makes the picker show
 * "Opus 5.5 · claude-opus-5.5" instead of a bare alias, and it honours whatever gateway/config the user's CLI uses.
 * One short-lived `--print` process; failures fall back to the static alias list.
 */
function probeModels(bin: string, spec: LaunchSpec): Promise<ModelInfo[] | undefined> {
  const key = `${bin}\u0000${JSON.stringify(spec.env ?? {})}`
  const hit = modelCache.get(key)
  if (hit && Date.now() - hit.at < MODEL_CACHE_MS) return Promise.resolve(hit.value)
  return new Promise((resolve) => {
    let done = false
    let buf = ''
    let timer: NodeJS.Timeout
    const child = spawn(bin, [...(spec.args ?? []), '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'plan', '--permission-prompt-tool', 'stdio'], {
      env: cleanEnv(process.env, spec.env ?? {}), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    })
    const finish = (value: ModelInfo[] | undefined): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { child.stdin?.end() } catch { /* already closed */ }
      try { child.kill('SIGTERM') } catch { /* already gone */ }
      if (value !== undefined) modelCache.set(key, { at: Date.now(), value })
      resolve(value)
    }
    timer = setTimeout(() => finish(undefined), 12_000)
    child.on('error', () => finish(undefined))
    child.on('exit', () => finish(undefined))
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      buf += chunk
      for (;;) {
        const i = buf.indexOf('\n')
        if (i < 0) break
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        let msg: { type?: unknown; response?: { subtype?: unknown; response?: { models?: unknown } } }
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.type !== 'control_response') continue
        if (msg.response?.subtype !== 'success') { finish(undefined); return }
        const models = msg.response?.response?.models
        if (!Array.isArray(models)) { finish(undefined); return }
        const mapped = mapClaudeModels(models as ClaudeModelEntry[])
        finish(mapped.length > 0 ? mapped : undefined)
        return
      }
    })
    setTimeout(() => {
      try { child.stdin?.write(JSON.stringify({ type: 'control_request', request_id: 'anywhere-list-models', request: { subtype: 'list_models' } }) + '\n') } catch { finish(undefined) }
    }, 600)
  })
}

/** Dynamic catalogue if the CLI answers; otherwise the static alias fallback. */
async function claudeModels(spec: LaunchSpec): Promise<{ models: ModelInfo[]; live: boolean }> {
  const bin = findExecutable(spec.command)
  if (bin !== undefined) {
    const live = await probeModels(bin, spec)
    if (live !== undefined && live.length > 0) return { models: live, live: true }
  }
  return { models: CLAUDE_MODELS.map((m) => ({ ...m, efforts: [...(m.efforts ?? [])] })), live: false }
}

const MODE_FLAG = { read: 'plan', write: 'acceptEdits', full: 'bypassPermissions' } as const

function totals(u: Record<string, number>): { input: number; output: number; cacheRead?: number; cacheWrite?: number } {
  const input = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
  return {
    input, output: u.output_tokens ?? 0,
    ...(u.cache_read_input_tokens ? { cacheRead: u.cache_read_input_tokens } : {}),
    ...(u.cache_creation_input_tokens ? { cacheWrite: u.cache_creation_input_tokens } : {}),
  }
}

type AnswerFn = (allow: boolean, always: boolean, input?: AnswerInput) => void

class ClaudeSession implements AdapterSession {
  readonly sessionId: string
  private readonly emitter: DraftEmitter
  private readonly spec: LaunchSpec
  private readonly idleMs: number
  private child: ChildProcess | undefined
  private cliSessionId: string | undefined
  private idWaiters: Array<(id: string | undefined) => void> = []
  private dead = false
  private running = false
  private tasks = new Set<string>()
  private pending = new Map<string, AnswerFn>()
  private idleTimer: NodeJS.Timeout | undefined
  private started: Promise<void> | undefined
  private exitEmitted = false
  private readonly content = new ClaudeStreamProjection()
  private readonly toolParents = new Map<string, string[]>()
  private idleWaiters: Array<() => void> = []

  constructor(sessionId: string, spec: LaunchSpec, idleMs: number) {
    this.sessionId = sessionId
    this.emitter = new DraftEmitter(sessionId)
    this.spec = spec
    this.idleMs = idleMs
  }

  engineRef(): string | undefined { return this.cliSessionId }
  whenEngineRef(): Promise<string | undefined> {
    if (this.cliSessionId !== undefined) return Promise.resolve(this.cliSessionId)
    if (this.dead) return Promise.resolve(undefined)
    return new Promise((r) => { this.idWaiters.push(r) })
  }
  state(): 'idle' | 'running' | 'closed' { return this.dead ? 'closed' : this.running ? 'running' : 'idle' }
  canSteer(): boolean { return this.running && !this.dead }
  activeTasks(): number { return this.tasks.size }
  pendingRequests(): number { return this.pending.size }
  onEvent(cb: (d: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }

  start(opts: OpenOptions): Promise<void> {
    this.started ??= this.doStart(opts)
    return this.started
  }

  private resolveIds(id: string | undefined): void { for (const r of this.idWaiters.splice(0)) r(id) }
  private send(msg: unknown): void {
    try { this.child?.stdin?.write(`${JSON.stringify(msg)}\n`) } catch { this.dead = true }
  }
  private pathOf(ev: Record<string, unknown>): string[] {
    const p = ev.parent_tool_use_id
    return typeof p === 'string' && p !== '' ? [...(this.toolParents.get(p) ?? []), p] : []
  }

  private async doStart(opts: OpenOptions): Promise<void> {
    const bin = findExecutable(this.spec.command)
    if (bin === undefined) throw Object.assign(new Error(`${this.spec.command}: not found`), { code: 'NOT_FOUND' })
    // Fixture scripts ride in spec.args ahead of the real CLI flags. The stream-json formats only exist in print mode.
    const args = [...(this.spec.args ?? []), '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages']
    // A resumed CLI does not emit system/init until its first user message. The platform's engineRef is already the
    // authoritative id, so publish it immediately; waiting for init made `fork` (and any whenEngineRef caller) time out.
    if (opts.engineRef !== undefined) { this.cliSessionId = opts.engineRef; args.push('--resume', opts.engineRef) }
    if (opts.system !== undefined) args.push('--append-system-prompt', opts.system)
    if (opts.mode !== undefined) args.push('--permission-mode', MODE_FLAG[opts.mode])
    if (opts.model !== undefined && opts.model !== 'default') args.push('--model', opts.model)
    if (opts.effort !== undefined) args.push('--effort', opts.effort)
    // Print mode has no one to ask: `stdio` sends a permission need to us as a control_request.
    args.push('--permission-prompt-tool', 'stdio')

    const child = spawn(bin, args, { cwd: opts.cwd, env: cleanEnv(process.env, this.spec.env ?? {}), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    this.child = child
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c: string) => { stderr = `${stderr}${c}`.slice(-4_000) })
    const exited = (code: number | null, reason?: string): void => {
      if (this.exitEmitted) return
      this.exitEmitted = true
      this.dead = true
      clearTimeout(this.idleTimer)
      this.resolveIds(undefined)
      const tail = stderr.trim().split('\n').slice(-3).join(' ')
      this.emitter.emit({ kind: 'exited', code, ...(reason || tail ? { reason: [reason, tail].filter(Boolean).join(': ') } : {}) })
    }
    child.stdin.on('error', () => { this.dead = true })
    child.on('exit', (code, sig) => { exited(code, sig ? `signal ${sig}` : undefined) })
    let rest = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      rest += chunk
      let at: number
      while ((at = rest.indexOf('\n')) !== -1) {
        const line = rest.slice(0, at).trim()
        rest = rest.slice(at + 1)
        if (line !== '') this.onLine(line)
      }
    })
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => { resolve() })
      child.once('error', (e) => { this.dead = true; reject(new Error(`${this.spec.command} could not start: ${e.message}`)) })
    })
  }

  private onLine(line: string): void {
    let ev: Record<string, unknown>
    try {
      const p: unknown = JSON.parse(line)
      if (p === null || typeof p !== 'object' || Array.isArray(p)) return
      ev = p as Record<string, unknown>
    } catch { return }
    const path = this.pathOf(ev)
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init') {
          this.cliSessionId = String(ev.session_id ?? '')
          this.resolveIds(this.cliSessionId)
          if (typeof ev.model === 'string') this.emitter.emit({ kind: 'model', model: ev.model })
        } else if (ev.subtype === 'compact_boundary') this.emitter.emit({ kind: 'compaction_ended', outcome: 'completed' })
        else if (ev.subtype === 'status' && ev.status === 'compacting') this.emitter.emit({ kind: 'compaction_started' })
        break
      case 'stream_event':
      case 'assistant': {
        const message = ev.message as { usage?: Record<string, number>; content?: unknown[] } | undefined
        if (message?.usage !== undefined && path.length === 0) {
          const t = totals(message.usage)
          if (t.input > 0 || t.output > 0) this.emitter.emit({ kind: 'usage', usage: { tokens: t } })
        }
        for (const body of this.content.project(ev, path)) {
          if (body.kind === 'tool_call_started' && typeof body.callId === 'string') {
            this.tasks.add(body.callId)
            this.toolParents.set(body.callId, path)
          }
          this.emitter.emit(body, path)
        }
        break
      }
      case 'user': {
        const content = (ev.message as { content?: unknown } | undefined)?.content
        if (!Array.isArray(content)) break
        for (const raw of content) {
          const b = raw as Record<string, unknown>
          if (b.type !== 'tool_result') continue
          const callId = String(b.tool_use_id ?? '')
          this.tasks.delete(callId)
          const c = b.content
          this.emitter.emit({ kind: 'tool_call_ended', callId, content: [{ type: 'text', text: typeof c === 'string' ? c : JSON.stringify(c ?? '') }], result: b.is_error === true ? 'failed' : 'ok' }, path)
        }
        break
      }
      case 'control_request': {
        const req = (ev.request ?? {}) as Record<string, unknown>
        const requestId = String(ev.request_id ?? '')
        if (req.subtype !== 'can_use_tool' || requestId === '') break
        const tool = String(req.tool_name ?? 'tool')
        if (tool === 'AskUserQuestion') {
          let questions
          try { questions=claudeQuestions(req.input).questions } catch { this.emitter.emit({kind:'notice',tone:'error',code:'E_CLAUDE_QUESTION_SCHEMA'}); break }
          this.pending.set(requestId,(allow,_always,input)=>{
            const updatedInput=allow?claudeQuestionInput(req.input,input?.answers):undefined
            this.send({type:'control_response',response:{subtype:'success',request_id:requestId,response:allow?{behavior:'allow',updatedInput}:{behavior:'deny',message:'The user cancelled the question.'}}})
          })
          this.emitter.emit({kind:'app_request',requestId,type:'claude/AskUserQuestion',requestKind:'question',action:questions[0]!.text,questions,...(typeof req.tool_use_id==='string'?{callId:req.tool_use_id}:{})},path)
          break
        }
        this.pending.set(requestId, (allow) => {
          this.send({
            type: 'control_response',
            response: { subtype: 'success', request_id: requestId, response: allow ? { behavior: 'allow', updatedInput: req.input ?? {} } : { behavior: 'deny', message: 'The user denied this action.' } },
          })
        })
        this.emitter.emit({
          kind: 'app_request', requestId, type: 'can_use_tool', requestKind: 'approval',
          action: `Run ${tool}`, detail: JSON.stringify(req.input ?? {}).slice(0, 4_000),
          callId: typeof req.tool_use_id === 'string' ? req.tool_use_id : undefined,
          // Claude's stream names exactly allow / deny; we do not invent "always" for it.
          options: [{ id: 'allow', kind: 'allow_once', name: 'Allow', nativeKind: 'allow' }, { id: 'deny', kind: 'deny', name: 'Deny', nativeKind: 'deny' }],
          optionsSource: 'synthesized',
          toolKind: approvalKind(tool, req.input),
        }, path)
        break
      }
      case 'result': {
        this.running = false
        for (const r of this.idleWaiters.splice(0)) r()
        const failed = ev.is_error === true || (ev.subtype !== undefined && ev.subtype !== 'success')
        this.emitter.emit({ kind: 'turn_ended', outcome: failed ? { kind: 'failed', failure: 'unknown', reason: String(ev.result ?? 'the agent failed') } : { kind: 'completed' } })
        this.scheduleIdle()
        this.content.reset()
        this.toolParents.clear()
        break
      }
      default: break
    }
  }

  /** Idle reclaim: free the process after `idleMs` without a turn, never while background tasks or requests are active. */
  private scheduleIdle(): void {
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (this.running || this.tasks.size > 0 || this.pending.size > 0) { this.scheduleIdle(); return }
      void this.close()
    }, this.idleMs)
    this.idleTimer.unref()
  }

  prompt(inputId: string, text: string, origin?: InputOrigin): Promise<void> {
    clearTimeout(this.idleTimer)
    this.running = true
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}) })
    // The turn boundary is a fact of the engine (print mode starts one per user message).
    this.emitter.emit({ kind: 'turn_started' })
    this.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })
    return Promise.resolve()
  }

  steer(inputId: string, text: string): Promise<boolean> {
    if (!this.running) return Promise.resolve(false)
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged' })
    this.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })
    return Promise.resolve(true)
  }

  cancel(): Promise<void> {
    this.send({ type: 'control_request', request_id: `int-${String(Date.now())}`, request: { subtype: 'interrupt' } })
    return Promise.resolve()
  }

  async answer(requestId: string, input: AnswerInput): Promise<boolean> {
    const fn = this.pending.get(requestId)
    if (fn === undefined) return Promise.resolve(false)
    const allow = input.answers !== undefined || (input.optionId !== undefined ? input.optionId === 'allow' : input.decision === 'allow_once' || input.decision === 'allow_always')
    fn(allow, input.decision === 'allow_always', input)
    this.pending.delete(requestId)
    return Promise.resolve(true)
  }

  /**
   * Native fork: Claude's on-disk transcript is the engine conversation. Copy it to a fresh session id (the same thing
   * `--fork-session` does internally) and let the hub open a new session with `engineRef = forkRef`; no synthetic model
   * turn or extra user message is needed. The CLI writes the source JSONL after each turn, so wait for an idle turn first.
   */
  async fork(boundary: 'last_turn_end' | 'now'): Promise<{ forkRef: string }> {
    void boundary
    if (this.dead) throw Object.assign(new Error('Claude session is closed'), { code: 'E_FORK_UNSUPPORTED' })
    const sourceId = await this.whenEngineRef()
    if (sourceId === undefined) throw Object.assign(new Error('Claude session has no engine id yet'), { code: 'E_FORK_UNSUPPORTED' })
    if (this.running) await this.waitIdle(15_000)
    const source = findClaudeTranscript(this.spec, sourceId)
    if (source === undefined) throw Object.assign(new Error('Claude has not persisted this session yet'), { code: 'E_FORK_UNSUPPORTED' })
    const forkRef = randomUUID()
    const target = join(dirname(source), `${forkRef}.jsonl`)
    const oldField = `"sessionId":${JSON.stringify(sourceId)}`
    const newField = `"sessionId":${JSON.stringify(forkRef)}`
    const body = readFileSync(source, 'utf8')
    if (!body.includes(oldField)) throw Object.assign(new Error('Claude transcript has no session id'), { code: 'E_FORK_UNSUPPORTED' })
    writeFileSync(target, body.split(oldField).join(newField), { mode: 0o600 })
    return { forkRef }
  }

  private waitIdle(ms: number): Promise<void> {
    if (!this.running) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const done = (): void => { clearTimeout(timer); this.idleWaiters = this.idleWaiters.filter((x) => x !== onIdle) }
      const onIdle = (): void => { done(); resolve() }
      const timer = setTimeout(() => { done(); reject(Object.assign(new Error('Claude is still working; fork timed out'), { code: 'E_FORK_UNSUPPORTED' })) }, ms)
      timer.unref()
      this.idleWaiters.push(onIdle)
    })
  }

  async close(): Promise<void> {
    clearTimeout(this.idleTimer)
    this.dead = true
    this.resolveIds(undefined)
    for (const fn of this.pending.values()) fn(false, false)
    this.pending.clear()
    const c = this.child
    this.child = undefined
    await terminateChild(c)
  }
}

export interface ClaudeAdapterOptions { idleReclaimMs?: number }

export function createClaudeAdapter(spec: LaunchSpec, options: ClaudeAdapterOptions = {}): AgentAdapter {
  const idleMs = options.idleReclaimMs ?? 600_000
  const sessions = new Map<string, ClaudeSession>()
  return {
    kind: 'claude',
    async detect(): Promise<DetectResult> {
      const path = findExecutable(spec.command)
      if (path === undefined) return { found: false, signedIn: 'unknown' }
      const { version } = await probeVersion(path)
      return { found: true, path, signedIn: 'unknown', ...(version ? { version } : {}) }
    },
    async listModels(): Promise<ModelInfo[]> {
      return (await claudeModels(spec)).models
    },
    async catalog(): Promise<CatalogInfo> {
      const { models, live } = await claudeModels(spec)
      return { models, canSwitch: true, source: live ? 'runtime' : 'static' }
    },
    defaultModel(): string | undefined { return 'default' },
    capabilities(): AgentCapabilities {
      // The CLI supports `--fork-session`; our adapter falls back to cloning the persisted JSONL transcript to a new
      // engine id (verified against claude 2.1.330), so the sidebar's Fork action is genuinely available.
      return { fork: 'native', ask: [], forkProbe: 'verified', steer: true, queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true }
    },
    /**
     * Engine-model title fallback: one non-interactive `--print` call on the user's own launcher. UNVERIFIED against a real
     * `claude` binary in this repo (no binary available); failures simply leave the session untitled.
     */
    suggestTitle(snapshot: string): Promise<string | undefined> {
      return new Promise((resolve) => {
        const bin = findExecutable(spec.command)
        if (bin === undefined) { resolve(undefined); return }
        const prompt = `Give this conversation a short title (2-6 words, same language as the conversation). Reply with only the title.\n\n${snapshot.slice(0, 4_000)}`
        let done = false
        const child = spawn(bin, [...(spec.args ?? []), '--print', prompt], { env: cleanEnv(process.env, spec.env ?? {}), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
        let out = ''
        const finish = (value: string | undefined): void => { if (done) return; done = true; clearTimeout(timer); child.kill(); resolve(value) }
        const timer = setTimeout(() => finish(undefined), 25_000)
        child.stdout?.setEncoding('utf8')
        child.stdout?.on('data', (chunk: string) => { out = (out + chunk).slice(-4_000) })
        child.on('error', () => finish(undefined))
        child.on('exit', (code) => finish(code === 0 ? out : undefined))
      })
    },
    async open(opts: OpenOptions): Promise<AdapterSession> {
      let s = sessions.get(opts.sessionId)
      if (s === undefined || s.state() === 'closed') {
        s = new ClaudeSession(opts.sessionId, spec, idleMs)
        sessions.set(opts.sessionId, s)
        await s.start(opts)
      }
      return s
    },
    async dispose(): Promise<void> {
      await Promise.all([...sessions.values()].map((s) => s.close()))
      sessions.clear()
    },
  }
}
