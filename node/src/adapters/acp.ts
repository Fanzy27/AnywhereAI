/**
 * Generalized ACP (Agent Client Protocol) adapter supporting 22+ built-in coding agent CLIs plus custom ACP agents.
 * Rebuilt on top of Orca's `AcpJsonRpcPeer`, POSIX process-group supervisor, and dialect hooks
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.; earlier DS-Bot Apache-2.0 lineage kept in NOTICE).
 *
 * Capabilities:
 *  - Incremental NDJSON framing with 16 MiB oversized-line safety + 32 MiB write backpressure queue.
 *  - Supervised POSIX process group + crash ownership journal (and pluggable RemoteSpawnTransport for SSH stdio relay).
 *  - Full ACP lifecycle: `initialize` (capability negotiation), optional `authenticate`, `session/new`,
 *    `session/load` / `session/resume`, `session/list`, `session/fork` (when advertised), `session/prompt`,
 *    `session/cancel`, `session/set_mode`, `session/set_config_option`, `session/set_model`.
 *  - Pre-session model catalog probing (initialize / CLI command / disposable session), idle process reclaim.
 *  - Native permission approval (`session/request_permission`), permission-tier enforcement, structured question forms
 *    (`elicitation/create` / `session/request_form`), full history import via `session/load`, and read-only fork `askSide`.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  boundText,
  canonicalizeToolStart,
  classifyFailure,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  deriveDiffs,
  utf8ByteLength,
  type AgentCapabilities,
  type AgentModeDecl,
  type DiffFile,
  type InputOrigin,
  type SessionEventDraft,
  type SlashCommandDecl,
} from '@anywhereai/protocol'
import { cleanEnv, findExecutable, probeVersion } from './env.ts'
import { DraftEmitter } from './emitter.ts'
import { AcpJsonRpcPeer, type AcpRequestContext } from './acp-peer.ts'
import {
  getAcpAgentSpec,
  extraSearchDirsForAcp,
  parseLineModelListing,
  specFromCustomAcp,
  type AcpAgentSpec,
  type AcpDialectHooks,
  type CustomAcpAgentConfig,
} from './acp-dialects.ts'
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
  EngineSessionMeta,
  ImportedHistoryBatch,
  SideAskOptions,
  SideAskResult,
  RemoteSpawnTransport,
  LocalAttachment,
  CommandListResult,
  ConfigureSessionOptions,
  ExecuteCommandOptions,
  ExecuteCommandResult,
} from './types.ts'
import { stripLocalAttachments } from '../attachments.ts'

export function buildAcpPromptBlocks(
  text: string,
  attachments: readonly LocalAttachment[] | undefined,
  supportsImage = true,
): Array<Record<string, unknown>> {
  let enriched = text
  const images: Array<Record<string, unknown>> = []
  for (const att of attachments ?? []) {
    if (supportsImage && att.base64Image) {
      images.push({
        type: 'image',
        mimeType: att.mediaType ?? 'image/png',
        data: att.base64Image,
      })
    } else {
      const note = att.localPath ? `[Attached file: ${att.name} at ${att.localPath}]` : `[Attached file: ${att.name}]`
      enriched = enriched ? `${enriched}\n${note}` : note
    }
  }
  const blocks: Array<Record<string, unknown>> = []
  if (enriched !== '' || images.length === 0) {
    blocks.push({ type: 'text', text: enriched })
  }
  blocks.push(...images)
  return blocks
}

const CATALOG_CACHE_TTL_MS = 5 * 60_000
const DEFAULT_IDLE_RECLAIM_MS = 10 * 60_000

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

const isPlanModeId = (id: string | undefined): boolean =>
  typeof id === 'string' && /(^|[_:-])plan($|[_:-])/i.test(id.trim())

const ACP_MODE_ACTIONS = new Map<string, string>([
  ['plan', 'plan'],
  ['compact', 'compact'],
  ['review', 'review'],
])

function normalizeAcpCommands(raw: unknown): SlashCommandDecl[] {
  if (!Array.isArray(raw)) return []
  const out: SlashCommandDecl[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isRec(item)) continue
    const rawName = typeof item['name'] === 'string' ? item['name'].trim().replace(/^\/+/, '') : ''
    const name = rawName.slice(0, 120)
    if (!name || seen.has(name)) continue
    seen.add(name)
    const description = typeof item['description'] === 'string' ? item['description'].slice(0, 2_000) : ''
    const input = isRec(item['input']) ? item['input'] : undefined
    const hint = typeof input?.['hint'] === 'string' && input['hint'].trim() !== '' ? input['hint'].trim().slice(0, 500) : undefined
    const modeAction = ACP_MODE_ACTIONS.get(name.toLowerCase())
    out.push({
      name,
      description,
      ...(hint ? { argumentHint: hint } : {}),
      source: 'native',
      scope: 'builtin',
      ...(modeAction ? { modeAction } : {}),
    })
    if (out.length >= 500) break
  }
  return out
}

function parseAcpModes(
  reply: Record<string, unknown> | undefined,
  config: readonly ConfigOption[],
): { availableModes: AgentModeDecl[]; currentModeId?: string } {
  const modesObj = isRec(reply?.['modes']) ? reply!['modes'] : undefined
  const rawList = Array.isArray(modesObj?.['availableModes'])
    ? modesObj!['availableModes']
    : Array.isArray(reply?.['availableModes'])
      ? reply!['availableModes']
      : undefined
  const availableModes: AgentModeDecl[] = []
  const seen = new Set<string>()
  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      if (!isRec(item)) continue
      const id = typeof item['id'] === 'string' && item['id'].trim() !== '' ? item['id'].trim().slice(0, 120) : ''
      if (!id || seen.has(id)) continue
      seen.add(id)
      const label = typeof item['name'] === 'string' && item['name'].trim() !== ''
        ? item['name'].trim().slice(0, 200)
        : typeof item['label'] === 'string' && item['label'].trim() !== ''
          ? item['label'].trim().slice(0, 200)
          : id.slice(0, 200)
      const description = typeof item['description'] === 'string' && item['description'].trim() !== ''
        ? item['description'].trim().slice(0, 2_000)
        : undefined
      availableModes.push({ id, label, ...(description ? { description } : {}) })
      if (availableModes.length >= 64) break
    }
  }
  let currentModeId = typeof modesObj?.['currentModeId'] === 'string' && modesObj['currentModeId'].trim() !== ''
    ? modesObj['currentModeId'].trim().slice(0, 120)
    : typeof reply?.['currentModeId'] === 'string' && reply['currentModeId'].trim() !== ''
      ? reply['currentModeId'].trim().slice(0, 120)
      : undefined
  const modeOpt = findOption(config, 'mode')
  if (availableModes.length === 0 && modeOpt?.options) {
    for (const o of modeOpt.options) {
      const id = o.value.trim().slice(0, 120)
      if (!id || seen.has(id)) continue
      seen.add(id)
      availableModes.push({ id, label: (o.name ?? id).slice(0, 200) })
    }
  }
  if (!currentModeId && modeOpt?.currentValue) {
    currentModeId = modeOpt.currentValue.trim().slice(0, 120) || undefined
  }
  return { availableModes, ...(currentModeId ? { currentModeId } : {}) }
}

function modesFromDialect(dialect: AcpDialectHooks | undefined): AgentModeDecl[] {
  const pm = dialect?.permissionModes
  if (!pm) return []
  const out: AgentModeDecl[] = []
  const seen = new Set<string>()
  for (const id of [pm.read, pm.write, pm.full]) {
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) continue
    seen.add(id)
    out.push({ id, label: id })
  }
  return out
}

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

interface HistoryCapture {
  sessionId: string
  streamId: string
  seq: number
  title?: string
  events: SessionEventDraft[]
  hasOpenTurn: boolean
}

interface SideAskCapture {
  acpId: string
  chunks: string[]
  maxChars: number
}

class AcpSession implements AdapterSession {
  readonly sessionId: string
  readonly emitter: DraftEmitter
  acpId: string | undefined
  dead = false
  running = false
  /** Suppress replayed `session/update` frames while `session/load` is re-attaching an existing session. */
  suppressReplay = false
  pendingCommandsUpdate = false
  pendingModeId: string | undefined
  pendingModeEvent = false
  mode: PermissionTier = 'write'
  readonly pending = new Map<string, PendingAcpAnswer>()
  readonly calls = new Set<string>()
  model: string | undefined
  effort: string | undefined
  config: ConfigOption[] = []
  commands: SlashCommandDecl[] = []
  availableModes: AgentModeDecl[] = []
  modeId: string | undefined
  planMode = false
  private readonly host: AcpHost

  constructor(sessionId: string, host: AcpHost) {
    this.sessionId = sessionId
    this.emitter = new DraftEmitter(sessionId, Date.now, { bufferEarly: true })
    this.host = host
  }

  engineRef(): string | undefined { return this.acpId }
  whenEngineRef(): Promise<string | undefined> { return Promise.resolve(this.acpId) }
  state(): 'idle' | 'running' | 'closed' { return this.dead ? 'closed' : this.running ? 'running' : 'idle' }
  canSteer(): boolean { return false }
  activeTasks(): number { return this.calls.size }
  pendingRequests(): number { return this.pending.size }
  onEvent(cb: (d: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }

  async prompt(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<void> {
    if (this.dead) throw new Error('ACP session is closed')
    this.running = true
    const wireAtts = stripLocalAttachments(attachments)
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
    this.emitter.emit({ kind: 'turn_started' })
    const promptBlocks = buildAcpPromptBlocks(text, attachments, this.host.imageAdvertised === true)
    void this.host.peer().request('session/prompt', { sessionId: this.acpId, prompt: promptBlocks }, { timeoutMs: null }).then(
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

  async listCommands(): Promise<CommandListResult> {
    const cmds = this.commands.length > 0 ? this.commands : this.host.cachedCommands
    const modes = this.availableModes.length > 0 ? this.availableModes : this.host.cachedModes
    return {
      commands: cmds,
      ...(modes.length > 0 ? { modes } : {}),
      planMode: this.planMode,
      ...(this.modeId ? { modeId: this.modeId } : {}),
      source: 'runtime',
    }
  }

  async executeCommand(opts: ExecuteCommandOptions): Promise<ExecuteCommandResult> {
    if (this.dead) return { ok: false, error: 'ACP session is closed' }
    const cmd = opts.command.trim().replace(/^\/+/, '')
    const cleanArgs = opts.args?.trim() ?? ''
    if (!cmd) return { ok: false, error: 'Command must not be empty' }

    if (cmd === 'plan') {
      const isFlag = !cleanArgs || /^(on|off|enter|exit|true|false)$/i.test(cleanArgs)
      const nextPlan = !cleanArgs ? !this.planMode : isFlag ? /^(on|enter|true)$/i.test(cleanArgs) : true
      const targetModeId = nextPlan ? this.host.resolvePlanModeId(this) : this.host.resolveDefaultModeId(this)
      try {
        await this.host.applyModeId(this, targetModeId)
        if (!isFlag && cleanArgs) {
          await this.prompt(randomUUID(), cleanArgs, { kind: 'user' }, opts.attachments)
        }
        return {
          ok: true,
          handled: true,
          planMode: this.planMode,
          ...(this.modeId ? { modeId: this.modeId } : {}),
          output: this.planMode ? 'Plan mode enabled' : 'Plan mode disabled',
        }
      } catch (err) {
        const hasSlashPlan = this.commands.some((c) => c.name === 'plan' || c.aliases?.includes('plan'))
          || this.host.cachedCommands.some((c) => c.name === 'plan' || c.aliases?.includes('plan'))
        if (hasSlashPlan) {
          const slashText = cleanArgs ? `/plan ${cleanArgs}` : '/plan'
          await this.prompt(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
          this.planMode = nextPlan
          return { ok: true, handled: true, planMode: this.planMode }
        }
        return { ok: false, error: err instanceof Error ? err.message : 'Failed to toggle plan mode' }
      }
    }

    const advertised = this.commands.some((c) => c.name === cmd || c.aliases?.includes(cmd))
      || this.host.cachedCommands.some((c) => c.name === cmd || c.aliases?.includes(cmd))
    if (advertised) {
      const slashText = cleanArgs ? `/${cmd} ${cleanArgs}` : `/${cmd}`
      await this.prompt(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
      return { ok: true, handled: true }
    }

    return { ok: false, error: `Unknown ACP command: /${cmd}` }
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
    this.host.scheduleIdleReclaim()
    return Promise.resolve()
  }
}

export interface AcpAdapterOptions {
  dialectId?: string
  dialect?: AcpDialectHooks
  agentSpec?: AcpAgentSpec
  ownership?: ProviderOwnershipJournal
  extraSearchDirs?: string[]
  directSpawn?: boolean
  /** Optional remote transport (e.g. SSH stdio relay) — spawns the ACP CLI on a remote host instead of locally. */
  remote?: RemoteSpawnTransport
  /** Reclaim idle ACP host process after this many ms with zero open sessions (0 disables; default 10 min). */
  idleReclaimMs?: number
  /** Default working directory for host launch / catalog probes. */
  defaultCwd?: string
}

class AcpHost {
  private proc: SupervisedProcess | undefined
  private ownershipHandle: OwnershipHandle | undefined
  private rpc: AcpJsonRpcPeer | undefined
  private starting: Promise<AcpJsonRpcPeer> | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private catalogProbedAt = 0
  private catalogProbing: Promise<void> | undefined
  readonly sessions = new Set<AcpSession>()
  readonly historyCaptures = new Map<string, HistoryCapture>()
  readonly sideAskCaptures = new Map<string, SideAskCapture>()
  readonly commandProbeCaptures = new Map<string, { commands?: SlashCommandDecl[]; resolve?: () => void }>()
  readonly earlySessionCommands = new Map<string, SlashCommandDecl[]>()
  readonly earlySessionModes = new Map<string, string>()
  cachedCommands: SlashCommandDecl[] = []
  cachedModes: AgentModeDecl[] = []
  listed: Listed = { models: [], config: [] }
  forkAdvertised: boolean | undefined
  loadAdvertised = false
  resumeAdvertised = false
  listAdvertised = false
  deleteAdvertised = false
  closeAdvertised = false
  imageAdvertised: boolean | undefined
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

  cancelIdleReclaim(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  scheduleIdleReclaim(): void {
    this.cancelIdleReclaim()
    const ms = this.opts.idleReclaimMs ?? DEFAULT_IDLE_RECLAIM_MS
    if (ms <= 0) return
    if (this.sessions.size > 0 || this.historyCaptures.size > 0 || this.sideAskCaptures.size > 0 || this.commandProbeCaptures.size > 0) return
    if (!this.proc) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.sessions.size === 0 && this.historyCaptures.size === 0 && this.sideAskCaptures.size === 0 && this.commandProbeCaptures.size === 0) {
        void this.close()
      }
    }, ms)
    this.idleTimer.unref?.()
  }

  ensure(): Promise<AcpJsonRpcPeer> {
    this.cancelIdleReclaim()
    if (this.rpc !== undefined && !this.rpc.closed) return Promise.resolve(this.rpc)
    this.starting ??= this.start().finally(() => { this.starting = undefined })
    return this.starting
  }

  private async start(): Promise<AcpJsonRpcPeer> {
    const env = this.opts.remote
      ? { ...(this.spec.env ?? {}) }
      : cleanEnv(process.env, this.spec.env ?? {})
    let proc: SupervisedProcess
    if (this.opts.remote) {
      const bin = await this.opts.remote.which(this.spec.command, this.opts.extraSearchDirs ?? [])
      if (!bin) throw Object.assign(new Error(`${this.spec.command}: not found on ${this.opts.remote.label}`), { code: 'NOT_FOUND' })
      proc = this.opts.remote.spawn({
        command: bin,
        args: [...(this.spec.args ?? [])],
        ...(this.opts.defaultCwd ? { cwd: this.opts.defaultCwd } : {}),
        env,
      })
    } else {
      const bin = findExecutable(this.spec.command, process.env['PATH'] ?? '', this.opts.extraSearchDirs ?? [])
      if (bin === undefined) throw Object.assign(new Error(`${this.spec.command}: not found`), { code: 'NOT_FOUND' })
      proc = spawnSupervisedProcess({
        command: bin,
        args: [...(this.spec.args ?? [])],
        cwd: this.opts.defaultCwd ?? process.cwd(),
        env,
        lifetime: 'session',
        closeRequest: 'stdin-end-and-sigterm',
        direct: this.opts.directSpawn ?? false,
      })
    }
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
      this.cancelIdleReclaim()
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
        clientInfo: this.opts.agentSpec?.clientInfo ?? { name: 'anywhereai-node', version: '1' },
      }, { timeoutMs: 30_000 })) as Record<string, unknown> | undefined

      const caps = isRec(init?.['agentCapabilities']) ? init!['agentCapabilities'] : undefined
      const sessionCaps = isRec(caps?.['sessionCapabilities']) ? caps!['sessionCapabilities'] : undefined
      this.forkAdvertised = sessionCaps?.['fork'] !== undefined && sessionCaps['fork'] !== false
      this.loadAdvertised = caps?.['loadSession'] === true
      this.resumeAdvertised = sessionCaps?.['resume'] !== undefined && sessionCaps['resume'] !== false
      this.listAdvertised = sessionCaps?.['list'] !== undefined && sessionCaps['list'] !== false
      this.deleteAdvertised = sessionCaps?.['delete'] !== undefined && sessionCaps['delete'] !== false
      this.closeAdvertised = sessionCaps?.['close'] !== undefined && sessionCaps['close'] !== false
      const promptCaps = isRec(caps?.['promptCapabilities']) ? caps!['promptCapabilities'] : undefined
      this.imageAdvertised = promptCaps?.['image'] === true

      // Some ACP servers advertise models/configOptions directly on `initialize` (e.g. Grok / custom servers)
      this.rememberModels(init)

      // Optional non-interactive auth handshake (e.g. Grok XAI_API_KEY / cached_token)
      const authMethodsRaw = init?.['authMethods']
      const advertisedAuth = Array.isArray(authMethodsRaw)
        ? authMethodsRaw.map((a) => (isRec(a) && typeof a['id'] === 'string' ? a['id'] : '')).filter(Boolean)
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
    const rawList = Array.isArray(modelsRaw?.['availableModels'])
      ? modelsRaw!['availableModels']
      : Array.isArray(reply?.['availableModels'])
        ? reply!['availableModels']
        : undefined
    const fromList = Array.isArray(rawList)
      ? (rawList as unknown[]).filter(isRec).flatMap((m): ModelInfo[] => {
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
    this.listed = { models: models.length > 0 ? models : this.listed.models, config: config.length > 0 ? config : this.listed.config }
    const effort = findOption(this.listed.config, 'thought_level') ?? findOption(this.listed.config, 'effort')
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

  async probeCatalogIfNeeded(): Promise<void> {
    if (this.listed.models.length > 0 && Date.now() - this.catalogProbedAt < CATALOG_CACHE_TTL_MS) return
    if (this.catalogProbing) return this.catalogProbing
    this.catalogProbing = this.doProbeCatalog().finally(() => {
      this.catalogProbing = undefined
      this.catalogProbedAt = Date.now()
    })
    return this.catalogProbing
  }

  private async doProbeCatalog(): Promise<void> {
    const agentSpec = this.opts.agentSpec
    const strategy = agentSpec?.modelDiscovery ?? 'initialize'
    if (strategy === 'none') return

    if (strategy === 'command' && agentSpec?.modelListArgs && agentSpec.modelListArgs.length > 0) {
      try {
        let stdout = ''
        if (this.opts.remote) {
          const bin = await this.opts.remote.which(this.spec.command, this.opts.extraSearchDirs ?? [])
          if (!bin) return
          const res = await this.opts.remote.exec({
            command: bin,
            args: [...agentSpec.modelListArgs],
            env: { ...(this.spec.env ?? {}) },
            timeoutMs: 12_000,
          })
          if (res.code === 0) stdout = res.stdout
        } else {
          const bin = findExecutable(this.spec.command, process.env['PATH'] ?? '', this.opts.extraSearchDirs ?? [])
          if (!bin) return
          const env = cleanEnv(process.env, this.spec.env ?? {})
          stdout = await new Promise<string>((resolve) => {
            execFile(bin, [...agentSpec.modelListArgs!], { encoding: 'utf8', timeout: 12_000, env, windowsHide: true }, (err, out) => {
              resolve(err ? '' : out)
            })
          })
        }
        const parsed = (agentSpec.parseModelList ?? parseLineModelListing)(stdout)
        if (parsed.length > 0) {
          this.listed = { ...this.listed, models: parsed }
          return
        }
      } catch {
        // Fall through to RPC probe if supported
      }
    }

    if (strategy === 'initialize') {
      try {
        await this.ensure()
        this.scheduleIdleReclaim()
      } catch { /* ignore */ }
      return
    }

    if (strategy === 'session' && !agentSpec?.keepsEverySession) {
      try {
        const rpc = await this.ensure()
        const reply = (await rpc.request('session/new', { cwd: this.opts.defaultCwd ?? process.cwd(), mcpServers: [] }, { timeoutMs: 25_000 })) as Record<string, unknown> | undefined
        this.rememberModels(reply)
        const probeId = typeof reply?.['sessionId'] === 'string' ? reply['sessionId'] : undefined
        if (probeId) {
          if (this.deleteAdvertised) {
            await rpc.request('session/delete', { sessionId: probeId }, { timeoutMs: 10_000 }).catch(() => undefined)
          } else if (this.closeAdvertised) {
            await rpc.request('session/close', { sessionId: probeId }, { timeoutMs: 10_000 }).catch(() => undefined)
          }
        }
        this.scheduleIdleReclaim()
      } catch { /* ignore */ }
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
    if (option === undefined && category === 'mode') {
      await rpc.request('session/set_mode', { sessionId: s.acpId, modeId: value }, { timeoutMs: 15_000 })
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

  async applyPermissionMode(s: AcpSession, tier: PermissionTier): Promise<void> {
    s.mode = tier
    const mapping = this.opts.dialect?.permissionModes
    if (!mapping) return
    const nativeMode = mapping[tier]
    if (!nativeMode) return
    const configId = mapping.configId ?? 'mode'
    try {
      await this.setOption(s, configId, nativeMode)
      s.modeId = nativeMode
      s.planMode = isPlanModeId(nativeMode)
    } catch {
      // Best-effort: older versions may not advertise mode switching
    }
  }

  resolvePlanModeId(s: AcpSession): string {
    const modes = s.availableModes.length > 0 ? s.availableModes : this.cachedModes
    const byId = modes.find((m) => isPlanModeId(m.id))
    if (byId) return byId.id
    const byLabel = modes.find((m) => /plan/i.test(m.label))
    if (byLabel) return byLabel.id
    const opt = findOption(s.config, 'mode')?.options?.find((o) => isPlanModeId(o.value))
    if (opt) return opt.value
    const dialectRead = this.opts.dialect?.permissionModes?.read
    if (dialectRead) return dialectRead
    return 'plan'
  }

  resolveDefaultModeId(s: AcpSession): string {
    const modes = s.availableModes.length > 0 ? s.availableModes : this.cachedModes
    const dialectMode = this.opts.dialect?.permissionModes?.[s.mode]
    if (dialectMode && !isPlanModeId(dialectMode)) return dialectMode
    for (const pref of ['default', 'code', 'auto', 'write', 'acceptEdits', 'autoEdit', 'yolo']) {
      const m = modes.find((x) => x.id === pref)
      if (m) return m.id
    }
    const nonPlan = modes.find((m) => !isPlanModeId(m.id))
    if (nonPlan) return nonPlan.id
    const opt = findOption(s.config, 'mode')?.options?.find((o) => !isPlanModeId(o.value))
    if (opt) return opt.value
    return dialectMode ?? 'default'
  }

  async applyModeId(s: AcpSession, modeId: string): Promise<void> {
    if (!s.acpId || s.dead) return
    const rpc = this.peer()
    const modeOpt = findOption(s.config, 'mode')
    const preferSetMode = s.availableModes.length > 0 || modeOpt === undefined
    let applied = false
    if (preferSetMode) {
      try {
        await rpc.request('session/set_mode', { sessionId: s.acpId, modeId }, { timeoutMs: 15_000 })
        applied = true
      } catch (err) {
        const msg = err instanceof Error ? err.message : String((err as { message?: unknown } | undefined)?.message ?? '')
        const code = (err as { code?: unknown } | undefined)?.code
        if (code !== -32601 && !/method not found/i.test(msg)) {
          throw err
        }
      }
    }
    if (!applied) {
      const reply = (await rpc.request(
        'session/set_config_option',
        { sessionId: s.acpId, configId: modeOpt?.id ?? 'mode', value: modeId },
        { timeoutMs: 15_000 },
      )) as Record<string, unknown> | undefined
      const next = configOptionsOf(reply?.['configOptions'])
      if (next.length > 0) {
        s.config = next
        this.listed.config = next
      }
    }
    const nextPlan = isPlanModeId(modeId)
    if (s.modeId !== modeId || s.planMode !== nextPlan) {
      s.modeId = modeId
      s.planMode = nextPlan
      s.emitter.emit({ kind: 'mode_changed', modeId, planMode: nextPlan })
    }
  }

  async probeCommandsIfNeeded(cwd?: string): Promise<void> {
    for (const s of this.sessions) {
      if (!s.dead && (s.commands.length > 0 || s.availableModes.length > 0)) {
        if (s.commands.length > 0) this.cachedCommands = s.commands
        if (s.availableModes.length > 0) this.cachedModes = s.availableModes
        return
      }
    }
    if (this.cachedCommands.length > 0) return
    if (this.opts.agentSpec?.keepsEverySession) {
      if (this.cachedModes.length === 0) this.cachedModes = modesFromDialect(this.opts.dialect)
      return
    }
    let probeId: string | undefined
    let timer: NodeJS.Timeout | undefined
    try {
      const rpc = await this.ensure()
      const reply = (await rpc.request(
        'session/new',
        { cwd: cwd ?? this.opts.defaultCwd ?? process.cwd(), mcpServers: [] },
        { timeoutMs: 25_000 },
      )) as Record<string, unknown> | undefined
      this.rememberModels(reply)
      const config = configOptionsOf(reply?.['configOptions'])
      const { availableModes } = parseAcpModes(reply, config)
      if (availableModes.length > 0) this.cachedModes = availableModes
      probeId = typeof reply?.['sessionId'] === 'string' && reply['sessionId'] ? reply['sessionId'] : undefined
      if (probeId) {
        const early = this.earlySessionCommands.get(probeId)
        this.earlySessionCommands.delete(probeId)
        if (early && early.length > 0) {
          this.cachedCommands = early
        } else {
          const cap: { commands?: SlashCommandDecl[]; resolve?: () => void } = {}
          const arrived = new Promise<void>((resolve) => {
            cap.resolve = resolve
            timer = setTimeout(resolve, 500)
            timer.unref()
          })
          this.commandProbeCaptures.set(probeId, cap)
          await arrived
          clearTimeout(timer)
          this.commandProbeCaptures.delete(probeId)
          if (cap.commands && cap.commands.length > 0) {
            this.cachedCommands = cap.commands
          }
        }
        if (this.deleteAdvertised) {
          await rpc.request('session/delete', { sessionId: probeId }, { timeoutMs: 10_000 }).catch(() => undefined)
        } else if (this.closeAdvertised) {
          await rpc.request('session/close', { sessionId: probeId }, { timeoutMs: 10_000 }).catch(() => undefined)
        }
      }
    } catch {
      clearTimeout(timer)
      if (probeId) this.commandProbeCaptures.delete(probeId)
    } finally {
      this.scheduleIdleReclaim()
    }
  }

  private handleSessionMetaUpdate(s: AcpSession | undefined, sid: string, u: Record<string, unknown>): boolean {
    const kind = u['sessionUpdate']
    if (kind === 'available_commands_update') {
      const cmds = normalizeAcpCommands(u['availableCommands'])
      const probe = this.commandProbeCaptures.get(sid)
      if (probe) {
        probe.commands = cmds
        probe.resolve?.()
        return true
      }
      if (s) {
        s.commands = cmds
        if (s.suppressReplay) {
          s.pendingCommandsUpdate = true
        } else {
          this.cachedCommands = cmds
          s.emitter.emit({
            kind: 'commands_updated',
            commands: cmds,
            ...(s.availableModes.length > 0 ? { modes: s.availableModes } : {}),
          })
        }
        return true
      }
      this.earlySessionCommands.set(sid, cmds)
      if (this.earlySessionCommands.size > 32) {
        const oldest = this.earlySessionCommands.keys().next().value
        if (oldest !== undefined) this.earlySessionCommands.delete(oldest)
      }
      this.cachedCommands = cmds
      return true
    }
    if (kind === 'current_mode_update') {
      const currentModeId = typeof u['currentModeId'] === 'string' && u['currentModeId'].trim() !== ''
        ? u['currentModeId'].trim().slice(0, 120)
        : undefined
      if (s && currentModeId) {
        if (s.suppressReplay) {
          s.pendingModeId = currentModeId
          s.pendingModeEvent = true
        } else {
          const nextPlan = isPlanModeId(currentModeId)
          if (s.modeId !== currentModeId || s.planMode !== nextPlan) {
            s.modeId = currentModeId
            s.planMode = nextPlan
            s.emitter.emit({ kind: 'mode_changed', modeId: currentModeId, planMode: nextPlan })
          }
        }
      } else if (currentModeId) {
        this.earlySessionModes.set(sid, currentModeId)
        if (this.earlySessionModes.size > 32) {
          const oldest = this.earlySessionModes.keys().next().value
          if (oldest !== undefined) this.earlySessionModes.delete(oldest)
        }
      }
      return true
    }
    return false
  }

  private captureHistoryUpdate(cap: HistoryCapture, u: Record<string, unknown>): void {
    const push = (body: Record<string, unknown>): void => {
      cap.events.push({
        ...body,
        sessionId: cap.sessionId,
        agentPath: [],
        receivedAt: Date.now(),
        source: { streamId: cap.streamId, seq: cap.seq++, index: 0 },
      } as unknown as SessionEventDraft)
    }
    switch (u['sessionUpdate']) {
      case 'user_message_chunk': {
        const txt = textOf(u['content'])
        if (!txt) return
        if (cap.hasOpenTurn) {
          push({ kind: 'turn_ended', outcome: { kind: 'completed' } })
          cap.hasOpenTurn = false
        }
        push({ kind: 'user_message', input: txt, evidence: 'conversation' })
        push({ kind: 'turn_started' })
        cap.hasOpenTurn = true
        break
      }
      case 'agent_message_chunk': {
        const txt = textOf(u['content'])
        if (!txt) return
        if (!cap.hasOpenTurn) {
          push({ kind: 'turn_started' })
          cap.hasOpenTurn = true
        }
        push({ kind: 'text_delta', text: txt })
        break
      }
      case 'agent_thought_chunk': {
        const txt = textOf(u['content'])
        if (!txt) return
        if (!cap.hasOpenTurn) {
          push({ kind: 'turn_started' })
          cap.hasOpenTurn = true
        }
        push({ kind: 'reasoning', content: { kind: 'text', text: txt } })
        break
      }
      case 'tool_call': {
        if (!cap.hasOpenTurn) {
          push({ kind: 'turn_started' })
          cap.hasOpenTurn = true
        }
        const id = String(u['toolCallId'] ?? `tc-${cap.seq}`)
        const raw = u['rawInput']
        const input = raw !== undefined && raw !== null && (typeof raw !== 'object' || Object.keys(raw as object).length > 0)
          ? JSON.stringify(raw)
          : undefined
        const locations = extractAcpLocations(u['locations'])
        const toolName = String(u['title'] ?? u['kind'] ?? 'tool')
        const rawKind = typeof u['kind'] === 'string' ? toolKind(u['kind']) : undefined
        const canon = canonicalizeToolStart(toolName, raw, { hintKind: rawKind }, locations)
        push({
          kind: 'tool_call_started',
          callId: id,
          tool: toolName,
          toolKind: canon.toolKind,
          ...(typeof u['title'] === 'string' && u['title'] !== '' ? { title: u['title'] } : canon.title ? { title: canon.title } : {}),
          ...(input !== undefined ? { input } : {}),
          ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
        })
        break
      }
      case 'tool_call_update': {
        if (u['status'] !== 'completed' && u['status'] !== 'failed') return
        const id = String(u['toolCallId'] ?? `tc-${cap.seq}`)
        const dialectNorm = this.opts.dialect?.normalizeToolOutput?.(u) ?? {}
        let contentText = ''
        const diffs: DiffFile[] = []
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
        const merged = contentText || dialectNorm.text || ''
        const bounded = merged ? boundText(merged, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : undefined
        push({
          kind: 'tool_call_ended',
          callId: id,
          result: u['status'] === 'failed' ? 'failed' : 'ok',
          ...(bounded !== undefined ? { content: [{ type: 'text', text: bounded }] } : {}),
          ...(diffs.length > 0 ? { diff: diffs } : {}),
          ...(dialectNorm.exitCode !== undefined ? { exitCode: dialectNorm.exitCode } : {}),
        })
        break
      }
      case 'plan': {
        const entries = ((u['entries'] ?? []) as Array<{ content?: string; status?: string }>).map((e) => ({
          text: String(e.content ?? ''),
          status: e.status === 'completed' ? 'done' as const : e.status === 'in_progress' ? 'running' as const : 'pending' as const,
        }))
        push({ kind: 'plan', entries })
        break
      }
      case 'session_info_update': {
        if (typeof u['title'] === 'string' && u['title'].trim()) {
          cap.title = u['title'].trim().slice(0, 500)
        }
        break
      }
      default:
        break
    }
  }

  private onNotice(method: string, p: Record<string, unknown> | undefined): void {
    if (method !== 'session/update' || p === undefined) return
    const sid = typeof p['sessionId'] === 'string' ? p['sessionId'] : undefined
    const u = isRec(p['update']) ? p['update'] : undefined
    if (!sid || u === undefined) return

    // Ephemeral read-only fork ask capture
    const sideAsk = this.sideAskCaptures.get(sid)
    if (sideAsk) {
      if (u['sessionUpdate'] === 'agent_message_chunk') {
        const txt = textOf(u['content'])
        if (txt) {
          const curLen = sideAsk.chunks.reduce((n, c) => n + c.length, 0)
          if (curLen < sideAsk.maxChars) {
            sideAsk.chunks.push(txt.slice(0, sideAsk.maxChars - curLen))
          }
        }
      }
      return
    }

    // History import capture via session/load
    const cap = this.historyCaptures.get(sid)
    if (cap) {
      this.captureHistoryUpdate(cap, u)
      return
    }

    const s = this.byAcpId(sid)
    if (this.handleSessionMetaUpdate(s, sid, u)) return
    if (s === undefined) return

    // Suppress historical replay frames while `session/load` attaches an already-imported live session
    if (s.suppressReplay) {
      if (u['sessionUpdate'] === 'config_option_update') {
        const next = configOptionsOf(u['configOptions'])
        if (next.length > 0) {
          s.config = next
          const modeVal = findOption(next, 'mode')?.currentValue?.trim()
          if (modeVal) {
            s.pendingModeId = modeVal.slice(0, 120)
          }
        }
      }
      return
    }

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
        const modeVal = findOption(next, 'mode')?.currentValue?.trim()
        if (modeVal) {
          const clean = modeVal.slice(0, 120)
          const nextPlan = isPlanModeId(clean)
          if (clean !== s.modeId || nextPlan !== s.planMode) {
            s.modeId = clean
            s.planMode = nextPlan
            s.emitter.emit({ kind: 'mode_changed', modeId: clean, planMode: nextPlan })
          }
        }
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
      case 'user_message_chunk':
        break
      default:
        if (typeof u['sessionUpdate'] === 'string') {
          s.emitter.emit({ kind: 'notice', tone: 'info', code: 'E_ACP_UNKNOWN_UPDATE', text: u['sessionUpdate'].slice(0, 200) })
        }
        break
    }
  }

  private onRequest(method: string, p: Record<string, unknown> | undefined, ctx: AcpRequestContext): Promise<unknown> {
    const reqSid = typeof p?.['sessionId'] === 'string' ? p['sessionId'] : undefined
    // Read-only side-ask forks ALWAYS decline every tool permission or elicitation request
    if (reqSid && this.sideAskCaptures.has(reqSid)) {
      if (method === 'session/request_permission') {
        const options = ((p?.['options'] ?? []) as Array<{ optionId?: string; kind?: string }>)
        const deny = options.find((o) => kindOf(o.kind) === 'deny')
        return Promise.resolve(deny?.optionId ? { outcome: { outcome: 'selected', optionId: String(deny.optionId) } } : { outcome: { outcome: 'cancelled' } })
      }
      if (method === 'elicitation/create' || method === 'session/request_form') {
        return Promise.resolve({ action: 'decline' })
      }
    }

    if (method === 'session/request_permission') {
      const s = this.byAcpId(reqSid)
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

    // Structured ACP user question / elicitation form (OpenCode 2, Grok, OMP, etc.) — NEVER auto-approved
    if (method === 'elicitation/create' || method === 'session/request_form') {
      const s = this.byAcpId(reqSid) ?? (this.sessions.size === 1 ? this.sessions.values().next().value as AcpSession : undefined)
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
    this.cancelIdleReclaim()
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
    this.historyCaptures.clear()
    this.sideAskCaptures.clear()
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

function parseEpochMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000)
  if (typeof raw === 'string' && raw.trim()) {
    const n = Date.parse(raw)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

export function createAcpAdapter(spec: LaunchSpec, options: AcpAdapterOptions = {}): AgentAdapter {
  const host = new AcpHost(spec, options)
  const engineId = options.dialectId ?? 'acp'
  return {
    kind: options.dialectId ? `acp:${options.dialectId}` : 'acp',
    async detect(): Promise<DetectResult> {
      if (options.remote) {
        const path = await options.remote.which(spec.command, options.extraSearchDirs ?? [])
        if (!path) return { found: false, signedIn: 'unknown' }
        const res = await options.remote.exec({ command: path, args: ['--version'], timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: '', stderr: '' }))
        const version = `${res.stdout}${res.stderr}`.split('\n').map((l) => l.trim()).find(Boolean)
        return { found: true, path, signedIn: 'unknown', ...(version ? { version: version.slice(0, 200) } : {}) }
      }
      const path = findExecutable(spec.command, process.env['PATH'] ?? '', options.extraSearchDirs ?? [])
      if (path === undefined) return { found: false, signedIn: 'unknown' }
      const { version } = await probeVersion(path)
      return { found: true, path, signedIn: 'unknown', ...(version ? { version } : {}) }
    },
    async listModels(): Promise<ModelInfo[]> {
      await host.probeCatalogIfNeeded()
      return host.catalog().models
    },
    async catalog(): Promise<CatalogInfo> {
      await host.probeCatalogIfNeeded()
      return host.catalog()
    },
    defaultModel(): string | undefined { return host.catalog().model },
    async probeCapabilities(): Promise<void> {
      await host.ensure()
      host.scheduleIdleReclaim()
    },
    capabilities(): AgentCapabilities {
      const forkSupported = host.forkAdvertised === true
      const resumeSupported = host.resumeAdvertised || host.loadAdvertised || options.dialect?.supportsResume === true
      return {
        fork: forkSupported ? 'native' : 'none',
        ask: forkSupported ? ['fork'] : [],
        forkProbe: host.forkAdvertised === undefined ? 'unverified' : forkSupported ? 'verified' : 'not_advertised',
        steer: false,
        queue: { supported: true, durable: false },
        withdraw: false,
        discover: host.listAdvertised,
        resume: resumeSupported,
        transport: 'acp',
        contextUsage: true,
        approvalEnforcement: true,
        commands: true,
        planMode: true,
        ...(host.imageAdvertised !== undefined ? { imagePrompts: host.imageAdvertised } : {}),
        ...(options.dialectId ? { dialect: options.dialectId } : {}),
      }
    },
    async listCommands(opts?: { cwd?: string | undefined; sessionId?: string | undefined }): Promise<CommandListResult> {
      if (opts?.sessionId) {
        const active = [...host.sessions].find((s) => s.sessionId === opts.sessionId && !s.dead)
        if (active) return active.listCommands()
      }
      await host.probeCommandsIfNeeded(opts?.cwd)
      const modes = host.cachedModes.length > 0 ? host.cachedModes : modesFromDialect(options.dialect)
      return {
        commands: host.cachedCommands,
        ...(modes.length > 0 ? { modes } : {}),
        source: 'runtime',
      }
    },
    async listSessions(cwd?: string): Promise<EngineSessionMeta[]> {
      const rpc = await host.ensure()
      if (!host.listAdvertised) return []
      const out: EngineSessionMeta[] = []
      let cursor: string | undefined
      try {
        for (let page = 0; page < 3 && out.length < 200; page++) {
          const params: Record<string, unknown> = { ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) }
          const reply = (await rpc.request('session/list', params, { timeoutMs: 20_000 })) as {
            sessions?: unknown[]
            nextCursor?: unknown
          } | undefined
          const items = Array.isArray(reply?.sessions) ? reply.sessions : []
          for (const raw of items) {
            if (!isRec(raw)) continue
            const id = typeof raw['sessionId'] === 'string' ? raw['sessionId'] : typeof raw['id'] === 'string' ? raw['id'] : undefined
            if (!id) continue
            const itemCwd = typeof raw['cwd'] === 'string' ? raw['cwd'] : undefined
            const title = typeof raw['title'] === 'string' && raw['title'].trim() ? raw['title'].trim().slice(0, 500) : '(untitled)'
            const lastAt = parseEpochMs(raw['updatedAt'] ?? raw['lastAt'] ?? raw['updated_at'])
            const createdAt = parseEpochMs(raw['createdAt'] ?? raw['created_at'])
            out.push({
              engineRef: id,
              ...(itemCwd ? { cwd: itemCwd } : {}),
              title,
              ...(lastAt !== undefined ? { lastAt } : {}),
              ...(createdAt !== undefined ? { createdAt } : {}),
              startedBy: 'device',
              engine: engineId,
              sourceStore: 'acp-rpc',
              sourceLabel: options.agentSpec?.interop?.storeLabel ?? options.agentSpec?.name ?? engineId,
              canImportHistory: host.loadAdvertised,
            })
          }
          cursor = typeof reply?.nextCursor === 'string' && reply.nextCursor ? reply.nextCursor : undefined
          if (!cursor || items.length === 0) break
        }
      } finally {
        host.scheduleIdleReclaim()
      }
      return out
    },
    async loadHistory(
      engineRef: string,
      opts: { sessionId: string; cwd?: string; afterSourceSeq?: number; maxEvents?: number; maxBytes?: number },
    ): Promise<ImportedHistoryBatch | undefined> {
      const rpc = await host.ensure()
      if (!host.loadAdvertised) return undefined
      const capture: HistoryCapture = {
        sessionId: opts.sessionId,
        streamId: `import:${engineRef}`,
        seq: 0,
        events: [],
        hasOpenTurn: false,
      }
      host.historyCaptures.set(engineRef, capture)
      try {
        await rpc.request(
          'session/load',
          { sessionId: engineRef, cwd: opts.cwd ?? options.defaultCwd ?? process.cwd(), mcpServers: [] },
          { timeoutMs: 60_000 },
        )
      } finally {
        host.historyCaptures.delete(engineRef)
        host.scheduleIdleReclaim()
      }
      if (capture.hasOpenTurn) {
        capture.events.push({
          kind: 'turn_ended',
          outcome: { kind: 'completed' },
          sessionId: capture.sessionId,
          agentPath: [],
          receivedAt: Date.now(),
          source: { streamId: capture.streamId, seq: capture.seq++, index: 0 },
        } as unknown as SessionEventDraft)
      }
      const after = opts.afterSourceSeq ?? -1
      const maxEvents = opts.maxEvents ?? 300
      const maxBytes = opts.maxBytes ?? 550_000
      const filtered = capture.events.filter((e) => (e.source?.seq ?? 0) > after)
      const page: SessionEventDraft[] = []
      let bytes = 0
      let truncated = false
      for (const ev of filtered) {
        const sz = utf8ByteLength(JSON.stringify(ev)) + 2
        if (page.length >= maxEvents || (page.length > 0 && bytes + sz > maxBytes)) {
          truncated = true
          break
        }
        page.push(ev)
        bytes += sz
      }
      const nextSourceSeq = page.length > 0 ? (page[page.length - 1]!.source?.seq ?? after) : Math.max(0, after)
      return {
        ...(capture.title ? { title: capture.title } : {}),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        events: page,
        nextSourceSeq,
        hasMore: truncated,
        truncated,
        totalMessages: capture.events.filter((e) => e.kind === 'user_message').length,
      }
    },
    async askSide(opts: SideAskOptions): Promise<SideAskResult> {
      if (opts.mode !== 'fork' || !opts.engineRef) {
        throw Object.assign(new Error('ACP askSide only supports fork mode with an engineRef'), { code: 'E_FORK_UNSUPPORTED' })
      }
      const rpc = await host.ensure()
      if (!host.forkAdvertised) {
        throw Object.assign(new Error('ACP agent does not advertise session/fork'), { code: 'E_FORK_UNSUPPORTED' })
      }
      const forked = (await rpc.request('session/fork', { sessionId: opts.engineRef, cwd: opts.cwd }, { timeoutMs: 30_000 })) as { sessionId?: unknown } | undefined
      const forkRef = typeof forked?.sessionId === 'string' && forked.sessionId ? forked.sessionId : undefined
      if (!forkRef) {
        throw Object.assign(new Error('ACP session/fork returned no sessionId'), { code: 'E_FORK_UNSUPPORTED' })
      }
      const capture: SideAskCapture = { acpId: forkRef, chunks: [], maxChars: opts.maxReplyChars }
      host.sideAskCaptures.set(forkRef, capture)
      const promptText = [
        'Answer the following question using ONLY your existing context from this conversation.',
        'Do NOT run tools, shell commands, or modify any files. Keep the answer concise.',
        '',
        opts.question,
      ].join('\n')
      try {
        await rpc.request(
          'session/prompt',
          { sessionId: forkRef, prompt: [{ type: 'text', text: promptText }] },
          { timeoutMs: opts.timeoutMs },
        )
        return { text: capture.chunks.join('').trim().slice(0, opts.maxReplyChars), forkRef }
      } finally {
        host.sideAskCaptures.delete(forkRef)
        try { rpc.notify('session/cancel', { sessionId: forkRef }) } catch { /* ignore */ }
        if (host.deleteAdvertised) {
          void rpc.request('session/delete', { sessionId: forkRef }, { timeoutMs: 5_000 }).catch(() => undefined)
        } else if (host.closeAdvertised) {
          void rpc.request('session/close', { sessionId: forkRef }, { timeoutMs: 5_000 }).catch(() => undefined)
        }
        host.scheduleIdleReclaim()
      }
    },
    async configure(opts: ConfigureSessionOptions): Promise<unknown> {
      const s = [...host.sessions].find((x) => x.sessionId === opts.sessionId)
      if (!s || s.dead) return { hotSwitched: false }
      if (opts.permissionMode !== undefined) {
        await host.applyPermissionMode(s, opts.permissionMode)
      }
      if (opts.modeId !== undefined) {
        const target = opts.modeId === null ? host.resolveDefaultModeId(s) : opts.modeId
        await host.applyModeId(s, target)
      } else if (opts.planMode !== undefined) {
        const target = opts.planMode === true ? host.resolvePlanModeId(s) : host.resolveDefaultModeId(s)
        await host.applyModeId(s, target)
      }
      if (opts.model && opts.model !== 'default' && opts.model !== s.model) {
        await host.setOption(s, 'model', opts.model)
        s.model = opts.model
      }
      if (opts.effort && opts.effort !== s.effort) {
        await host.setOption(s, 'thought_level', opts.effort)
        s.effort = opts.effort
      }
      return {
        hotSwitched: true,
        planMode: s.planMode,
        ...(s.modeId ? { modeId: s.modeId } : {}),
        ...(s.availableModes.length > 0 ? { availableModes: s.availableModes } : {}),
      }
    },
    async open(opts: OpenOptions): Promise<AdapterSession> {
      const rpc = await host.ensure()
      const s = new AcpSession(opts.sessionId, host)
      s.mode = opts.mode ?? 'write'
      let reply: Record<string, unknown> | undefined
      let loadedExisting = false
      if (opts.engineRef && (host.resumeAdvertised || host.loadAdvertised)) {
        const method = host.resumeAdvertised ? 'session/resume' : 'session/load'
        // Register session early with suppressReplay when using session/load so historical replay doesn't duplicate events
        if (method === 'session/load') {
          s.acpId = opts.engineRef
          s.suppressReplay = true
          host.sessions.add(s)
        }
        try {
          reply = (await rpc.request(method, { sessionId: opts.engineRef, cwd: opts.cwd, mcpServers: [] }, { timeoutMs: 60_000 })) as Record<string, unknown> | undefined
          s.acpId = typeof reply?.['sessionId'] === 'string' ? reply['sessionId'] : opts.engineRef
          loadedExisting = true
        } catch {
          host.sessions.delete(s)
          s.acpId = undefined
          s.commands = []
          s.pendingCommandsUpdate = false
          s.pendingModeId = undefined
          s.pendingModeEvent = false
          s.modeId = undefined
          s.planMode = false
          s.availableModes = []
          s.config = []
          if (opts.engineRef) {
            host.earlySessionCommands.delete(opts.engineRef)
            host.earlySessionModes.delete(opts.engineRef)
          }
          reply = undefined
        } finally {
          s.suppressReplay = false
        }
      }
      if (!s.acpId) {
        const newParams: Record<string, unknown> = {
          cwd: opts.cwd,
          mcpServers: [],
          ...(opts.system && opts.system.trim() ? { _meta: { systemPrompt: opts.system } } : {}),
        }
        reply = (await rpc.request('session/new', newParams, { timeoutMs: 60_000 })) as Record<string, unknown> | undefined
        if (reply?.['sessionId'] === undefined) throw new Error('session/new returned no sessionId')
        s.acpId = String(reply['sessionId'])
      }
      host.rememberModels(reply)
      const replyConfig = configOptionsOf(reply?.['configOptions'])
      if (replyConfig.length > 0) {
        s.config = replyConfig
      } else if (loadedExisting && s.config.length > 0) {
        host.listed.config = s.config
      }
      s.model = findOption(s.config, 'model')?.currentValue
      s.effort = (findOption(s.config, 'thought_level') ?? findOption(s.config, 'effort'))?.currentValue
      const { availableModes, currentModeId } = parseAcpModes(reply, s.config)
      if (availableModes.length > 0) {
        s.availableModes = availableModes
        host.cachedModes = availableModes
      } else if (host.cachedModes.length === 0) {
        const dModes = modesFromDialect(options.dialect)
        if (dModes.length > 0) host.cachedModes = dModes
      }
      if (s.pendingModeId) {
        const pendingModeId = s.pendingModeId
        const shouldEmit = s.pendingModeEvent
        s.pendingModeId = undefined
        s.pendingModeEvent = false
        const nextPlan = isPlanModeId(pendingModeId)
        if (s.modeId !== pendingModeId || s.planMode !== nextPlan) {
          s.modeId = pendingModeId
          s.planMode = nextPlan
          if (shouldEmit) {
            s.emitter.emit({ kind: 'mode_changed', modeId: pendingModeId, planMode: nextPlan })
          }
        }
      }
      if (currentModeId && !s.modeId) {
        s.modeId = currentModeId
        s.planMode = isPlanModeId(currentModeId)
      }
      const earlyMode = host.earlySessionModes.get(s.acpId)
      if (earlyMode) {
        host.earlySessionModes.delete(s.acpId)
        s.modeId = earlyMode
        s.planMode = isPlanModeId(earlyMode)
      }
      const earlyCmds = host.earlySessionCommands.get(s.acpId)
      if (earlyCmds) {
        host.earlySessionCommands.delete(s.acpId)
        s.commands = earlyCmds
        host.cachedCommands = earlyCmds
      }
      if (loadedExisting && s.commands.length > 0) {
        host.cachedCommands = s.commands
      }
      if (s.pendingCommandsUpdate) {
        s.pendingCommandsUpdate = false
        s.emitter.emit({
          kind: 'commands_updated',
          commands: s.commands,
          ...(s.availableModes.length > 0 ? { modes: s.availableModes } : {}),
        })
      }
      host.sessions.add(s)

      // Apply requested modeId / planMode, else dialect permission mode (unless resume/load already populated modeId)
      if (opts.modeId) {
        await host.applyModeId(s, opts.modeId).catch(() => undefined)
      } else if (opts.planMode === true) {
        await host.applyModeId(s, host.resolvePlanModeId(s)).catch(() => undefined)
      } else if (opts.planMode === false) {
        if (s.planMode) {
          await host.applyModeId(s, host.resolveDefaultModeId(s)).catch(() => undefined)
        } else if (!loadedExisting || !s.modeId) {
          await host.applyPermissionMode(s, s.mode)
        }
      } else if (!loadedExisting || !s.modeId) {
        await host.applyPermissionMode(s, s.mode)
      }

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

/** Create an ACP adapter pre-configured with one of the built-in multi-agent dialects or a custom ACP config. */
export function createDialectAcpAdapter(
  agentId: string,
  overrides: {
    command?: string
    env?: Record<string, string>
    mode?: PermissionTier
    ownership?: ProviderOwnershipJournal
    customSpecs?: readonly CustomAcpAgentConfig[]
    remote?: RemoteSpawnTransport
    defaultCwd?: string
  } = {},
): AgentAdapter {
  const spec = getAcpAgentSpec(agentId, overrides.customSpecs)
  if (!spec) throw new Error(`Unknown ACP agent dialect: ${agentId}`)
  return createAcpAdapter(
    {
      command: overrides.command ?? spec.command,
      args: spec.args({ ...(overrides.mode ? { mode: overrides.mode } : {}) }),
      env: { ...(spec.env ?? {}), ...(overrides.env ?? {}) },
    },
    {
      dialectId: spec.id,
      agentSpec: spec,
      ...(spec.dialect ? { dialect: spec.dialect } : {}),
      ...(overrides.ownership ? { ownership: overrides.ownership } : {}),
      ...(overrides.remote ? { remote: overrides.remote } : {}),
      ...(overrides.defaultCwd ? { defaultCwd: overrides.defaultCwd } : {}),
      extraSearchDirs: overrides.remote ? [] : extraSearchDirsForAcp(spec),
    },
  )
}

/** Create an ACP adapter directly from a validated user-defined `CustomAcpAgentConfig`. */
export function createCustomAcpAdapter(
  config: CustomAcpAgentConfig,
  overrides: {
    ownership?: ProviderOwnershipJournal
    remote?: RemoteSpawnTransport
    defaultCwd?: string
  } = {},
): AgentAdapter {
  const spec = specFromCustomAcp(config)
  return createAcpAdapter(
    {
      command: spec.command,
      args: spec.args({}),
      ...(spec.env ? { env: spec.env } : {}),
    },
    {
      dialectId: spec.id,
      agentSpec: spec,
      ...(spec.dialect ? { dialect: spec.dialect } : {}),
      ...(overrides.ownership ? { ownership: overrides.ownership } : {}),
      ...(overrides.remote ? { remote: overrides.remote } : {}),
      ...(overrides.defaultCwd ? { defaultCwd: overrides.defaultCwd } : {}),
      extraSearchDirs: overrides.remote ? [] : extraSearchDirsForAcp(spec),
    },
  )
}

export type { AcpAgentSpec, AcpDialectHooks, CustomAcpAgentConfig } from './acp-dialects.ts'
