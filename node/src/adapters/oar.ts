/**
 * OAR-backed adapter: detection, models, usage and non-approval sessions via `@botiverse/oar` (Apache-2.0).
 * Approval-capable runtimes (Claude, Codex) are driven by our own thin adapters (claude.ts / codex.ts); this adapter is
 * the "does not need approvals" path and also the testing path (scripted runtime). Own work.
 */
import type { AgentCapabilities, SessionEventDraft } from '@anywhereai/protocol'
import { fromOar } from '@anywhereai/protocol/oar'
import * as oar from '@botiverse/oar'
import { scriptedRuntime } from '@botiverse/oar/testing'
import { DraftEmitter } from './emitter.ts'
import type { AgentAdapter, OpenOptions, AnswerInput, AdapterSession, DetectResult, ModelInfo, LaunchSpec } from './types.ts'

class OarSession implements AdapterSession {
  readonly sessionId: string
  readonly emitter: DraftEmitter
  private session: oar.Session | undefined
  private off: (() => void) | undefined
  private dead = false
  private readonly runtime: oar.Runtime
  private readonly install: oar.AvailableInstallation | undefined
  private readonly opts: OpenOptions

  constructor(sessionId: string, runtime: oar.Runtime, install: oar.AvailableInstallation | undefined, opts: OpenOptions) {
    this.sessionId = sessionId
    this.emitter = new DraftEmitter(sessionId)
    this.runtime = runtime
    this.install = install
    this.opts = opts
  }

  async start(): Promise<void> {
    const so: oar.SessionOptions = { cwd: this.opts.cwd, resume: this.opts.engineRef }
    this.session = await this.runtime.session(this.install ?? { kind: 'available', via: 'bundled' }, so)
    this.off = this.session.events((ev: oar.Event) => {
      // Pure mapper in the protocol package; unknown kinds become unknown_runtime_event (nothing dropped).
      const draft = fromOar(ev as Parameters<typeof fromOar>[0], { streamId: this.emitter.streamId })
      this.emitter.emit(draft as Parameters<DraftEmitter['emit']>[0])
    })
  }

  engineRef(): string | undefined { return this.session?.id }
  whenEngineRef(): Promise<string | undefined> { return Promise.resolve(this.session?.id) }
  state(): 'idle' | 'running' | 'closed' { return this.dead ? 'closed' : this.session === undefined ? 'idle' : 'running' }
  canSteer(): boolean { return this.session?.steer !== undefined && !this.dead }
  activeTasks(): number { return 0 }
  pendingRequests(): number { return 0 }
  onEvent(cb: (d: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }
  async prompt(inputId: string, text: string): Promise<void> {
    if (this.session === undefined) throw new Error('session not open')
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged' })
    const r = await this.session.deliver(text, { when: 'now', origin: { kind: 'user' } })
    if (r.landed !== 'prompted' && r.landed !== 'queued') throw Object.assign(new Error(`deliver rejected: ${r.landed}`), { code: 'REJECTED', ...(r as object) })
  }
  async steer(inputId: string, text: string): Promise<boolean> {
    if (this.session === undefined || this.session.steer === undefined) return false
    const r = await this.session.steerOrQueue(text)
    return r.landed === 'steered'
  }
  async cancel(): Promise<void> { await this.session?.abort() }
  async answer(_requestId: string, _input: AnswerInput): Promise<boolean> { return false }
  async close(): Promise<void> {
    this.dead = true
    this.off?.()
    this.off = undefined
    await this.session?.dispose()
    this.session = undefined
  }
}

export interface OarAdapterOptions { runtime?: oar.Runtime; runtimeId?: string }

export function createOarAdapter(options: OarAdapterOptions = {}): AgentAdapter {
  const runtime = options.runtime ?? (options.runtimeId === 'scripted' ? scriptedRuntime({ turn: async (t) => { t.say(`echo:${t.input}`) } }) : oar.claudeRuntime)
  let install: oar.AvailableInstallation | undefined
  return {
    kind: `oar:${runtime.id}`,
    async detect(): Promise<DetectResult> {
      try { const r = await runtime.installation?.(); if (r && r.kind === 'available') { install = r; const path = (r as { via?: string }).via === 'bundled' ? undefined : (r as { path?: string }).path; const version = (r as { version?: string }).version; return { found: true, signedIn: 'unknown', ...(path ? { path } : {}), ...(version ? { version } : {}) } } if (r && (r.kind === 'not_found' || r.kind === 'unsupported')) return { found: false, signedIn: 'unknown' } } catch { /* installation probe optional */ }
      return { found: true, signedIn: 'unknown' }
    },
    async listModels(): Promise<ModelInfo[]> {
      const r = await runtime.listModels?.(install ?? { kind: 'available', via: 'bundled' }).catch(() => undefined)
      if (r?.kind !== 'ok') return []
      return r.models.map((m) => ({ id: String(m.id), name: String((m as { displayName?: string }).displayName ?? m.id) }))
    },
    capabilities(): AgentCapabilities { return { fork: 'none', ask: [], forkProbe: 'unsupported', steer: runtime.sessionCapabilities?.(install ?? { kind: 'available', via: 'bundled' })?.steer === true, queue: { supported: true, durable: false }, withdraw: true, discover: false, resume: true } },
    async open(opts: OpenOptions): Promise<AdapterSession> {
      const s = new OarSession(opts.sessionId, runtime, install, opts)
      await s.start()
      return s
    },
    async dispose(): Promise<void> {},
  }
}
