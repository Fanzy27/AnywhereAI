/**
 * OAR-backed adapter: detection, models, usage and non-approval sessions via `@botiverse/oar` (Apache-2.0).
 * Approval-capable runtimes (Claude, Codex) are driven by our own thin adapters (claude.ts / codex.ts); this adapter is
 * the "does not need approvals" path and also the testing path (scripted runtime). Own work.
 *
 * Requests are read from the RECORD stream (`rawEvents` → `fromOarRecord`), not the lossy flat events: only a `toApp`
 * record carries the native body, which is what turns `app_request` into real options/questions. Pending requests are
 * tracked from those records so `pendingRequests()` is a fact, not a constant. OAR's `Session` surface has no answer
 * channel (codex requests are auto-declined by OAR itself, claude's are recorded unanswered — see
 * `oar/dist/runtimes/codex/runtime-requests.js`), so `answer()` only succeeds where the session exposes one.
 */
import type { AgentCapabilities, InputOrigin, SessionEventDraft } from '@anywhereai/protocol'
import { isBackgroundTaskSignal, isTerminalTaskStatus } from '@anywhereai/protocol'
import { fromOarRecord, type OarRecord } from '@anywhereai/protocol/oar'
import * as oar from '@botiverse/oar'
import { scriptedRuntime } from '@botiverse/oar/testing'
import { DraftEmitter } from './emitter.ts'
import {
  detectBackgroundTaskStopCall,
  detectBackgroundToolLaunch,
  extractBackgroundTaskIdFromResult,
  type BackgroundToolHint,
} from './background-helpers.ts'
import type { AgentAdapter, OpenOptions, AnswerInput, AdapterSession, DetectResult, ModelInfo, LaunchSpec, CatalogInfo, LocalAttachment } from './types.ts'
import { stripLocalAttachments } from '../attachments.ts'

export function appendOarAttachmentNotes(text: string, attachments?: readonly LocalAttachment[]): string {
  let enriched = text
  for (const att of attachments ?? []) {
    const kindLabel = att.mediaType ?? att.kind
    const note = att.localPath
      ? `[Attached file: ${att.name} (${kindLabel}) at ${att.localPath}]`
      : `[Attached file: ${att.name} (${kindLabel})]`
    enriched = enriched ? `${enriched}\n${note}` : note
  }
  return enriched
}

/** A pending runtime→app request, as read from the record stream. */
interface PendingReq { type: string; native: unknown }
/** Optional native answer channel a session implementation may expose (no such member in OAR 0.120's public Session). */
type AnswerChannel = { answerAppRequest?: (requestId: string, native: unknown) => unknown }

class OarSession implements AdapterSession {
  readonly sessionId: string
  readonly emitter: DraftEmitter
  private session: oar.Session | undefined
  private off: (() => void) | undefined
  private dead = false
  private readonly runtime: oar.Runtime
  private readonly install: oar.AvailableInstallation | undefined
  private readonly opts: OpenOptions
  readonly pending = new Map<string, PendingReq>()
  private readonly bgTasks = new Set<string>()
  private readonly toolNamesByCallId = new Map<string, string>()
  private readonly pendingBgTools = new Map<string, BackgroundToolHint>()
  private readonly pendingStopTools = new Map<string, string>()
  private readonly toolCallToTaskId = new Map<string, string>()
  /** requestId → native request body / automatic answer / original action, fed into the record mapper. */
  private readonly appRequests = new Map<string, { type: string; native: unknown }>()
  private readonly appAnswers = new Map<string, unknown>()
  private readonly requestActions = new Map<string, string>()
  model: string | undefined
  effort: string | undefined

  constructor(sessionId: string, runtime: oar.Runtime, install: oar.AvailableInstallation | undefined, opts: OpenOptions) {
    this.sessionId = sessionId
    this.emitter = new DraftEmitter(sessionId)
    this.runtime = runtime
    this.install = install
    this.opts = opts
  }

  async start(): Promise<void> {
    const so: oar.SessionOptions = {
      cwd: this.opts.cwd,
      ...(this.opts.engineRef !== undefined ? { resume: this.opts.engineRef } : {}),
      ...(this.opts.model !== undefined && this.opts.model !== 'default' ? { model: this.opts.model } : {}),
      ...(this.opts.effort !== undefined ? { effort: this.opts.effort } : {}),
      ...(this.opts.title !== undefined && this.opts.title !== '' ? { name: this.opts.title } : {}),
    }
    this.session = await this.runtime.session(this.install ?? { kind: 'available', via: 'bundled' }, so)
    // The open option is what the engine was asked for; later `model`/`effort` events are the runtime's own report.
    this.model = this.opts.model !== undefined && this.opts.model !== 'default' ? this.opts.model : undefined
    this.effort = this.opts.effort
    const streamId = this.emitter.streamId
    this.off = this.session.rawEvents((record) => this.onRecord(record as OarRecord, streamId))
  }

  private onRecord(record: OarRecord, streamId: string): void {
    this.trackRequest(record)
    const drafts = fromOarRecord(record, { streamId, appRequests: this.appRequests, appAnswers: this.appAnswers, requestActions: this.requestActions })
    for (const draft of drafts) {
      if (draft.kind === 'app_request') this.pending.set(draft.requestId, { type: draft.type, native: this.appRequests.get(draft.requestId)?.native })
      else if (draft.kind === 'app_answered' || draft.kind === 'app_request_cancelled') this.pending.delete(draft.requestId)
      else if (draft.kind === 'tool_call_started') {
        const toolName = String(draft.toolName ?? draft.tool ?? '')
        if (toolName) {
          if (this.toolNamesByCallId.size >= 512) this.toolNamesByCallId.delete(this.toolNamesByCallId.keys().next().value!)
          this.toolNamesByCallId.set(draft.callId, toolName)
        }
        const hint = detectBackgroundToolLaunch(draft.callId, toolName, draft.input)
        if (hint) {
          if (this.pendingBgTools.size >= 256) this.pendingBgTools.delete(this.pendingBgTools.keys().next().value!)
          this.pendingBgTools.set(draft.callId, hint)
        }
        const stopTarget = detectBackgroundTaskStopCall(toolName, draft.input)
        if (stopTarget) this.pendingStopTools.set(draft.callId, stopTarget)
      } else if (draft.kind === 'tool_call_input') {
        const prev = this.pendingBgTools.get(draft.callId)
        const toolName = prev?.tool ?? this.toolNamesByCallId.get(draft.callId) ?? ''
        if (toolName) {
          const refined = detectBackgroundToolLaunch(draft.callId, toolName, draft.input)
          if (refined) {
            if (this.pendingBgTools.size >= 256) this.pendingBgTools.delete(this.pendingBgTools.keys().next().value!)
            this.pendingBgTools.set(draft.callId, refined)
          }
          const stopTarget = detectBackgroundTaskStopCall(toolName, draft.input)
          if (stopTarget) this.pendingStopTools.set(draft.callId, stopTarget)
        }
      } else if (draft.kind === 'task_started') {
        const tcId = (draft as { toolCallId?: string }).toolCallId
        const priorTaskId = tcId ? this.toolCallToTaskId.get(tcId) : undefined
        const pendingHint = tcId ? this.pendingBgTools.get(tcId) : undefined
        if (tcId) this.pendingBgTools.delete(tcId)
        if (priorTaskId && priorTaskId !== draft.taskId) {
          this.bgTasks.delete(priorTaskId)
          this.emitter.emit({ kind: 'task_ended', taskId: priorTaskId, status: 'stopped', summary: `superseded by ${draft.taskId}` })
        }
        if (tcId) this.toolCallToTaskId.set(tcId, draft.taskId)
        if (isBackgroundTaskSignal(draft) || pendingHint) this.bgTasks.add(draft.taskId)
      } else if (draft.kind === 'task_updated') {
        if (isTerminalTaskStatus(draft.status)) this.bgTasks.delete(draft.taskId)
        else if (isBackgroundTaskSignal(draft)) this.bgTasks.add(draft.taskId)
      } else if (draft.kind === 'task_ended') {
        this.bgTasks.delete(draft.taskId)
      } else if (draft.kind === 'exited') {
        this.pending.clear()
        this.bgTasks.clear()
        this.toolNamesByCallId.clear()
        this.pendingBgTools.clear()
        this.pendingStopTools.clear()
        this.toolCallToTaskId.clear()
      } else if (draft.kind === 'model') this.model = draft.model
      else if (draft.kind === 'effort') this.effort = draft.effort
      this.emitter.emit(draft)
      if (draft.kind === 'tool_call_ended') {
        const callId = draft.callId
        this.toolNamesByCallId.delete(callId)
        const failed = draft.result === 'failed'
        const bgHint = this.pendingBgTools.get(callId)
        if (failed) {
          this.pendingBgTools.delete(callId)
        } else if (bgHint && !this.toolCallToTaskId.has(callId)) {
          const outText = (draft.content ?? []).map((p) => (p.type === 'text' ? p.text : '')).filter(Boolean).join('\n')
          const resolvedId = extractBackgroundTaskIdFromResult(undefined, outText) ?? callId
          if (!this.bgTasks.has(resolvedId)) {
            this.bgTasks.add(resolvedId)
            this.toolCallToTaskId.set(callId, resolvedId)
            this.emitter.emit({
              kind: 'task_started',
              taskId: resolvedId,
              taskType: bgHint.taskType,
              ...(bgHint.nativeType ? { nativeType: bgHint.nativeType } : {}),
              ...(bgHint.description ? { description: bgHint.description } : {}),
              toolCallId: callId,
              background: true,
              ...(bgHint.persistent ? { persistent: true } : {}),
              stoppable: false,
            })
          }
        }
        const stopTarget = this.pendingStopTools.get(callId)
        this.pendingStopTools.delete(callId)
        if (stopTarget && !failed && this.bgTasks.has(stopTarget)) {
          this.bgTasks.delete(stopTarget)
          this.emitter.emit({ kind: 'task_ended', taskId: stopTarget, status: 'stopped' })
        }
      }
    }
  }

  /** Keep the context maps the mapper needs (native body for `app_request`, the real decision for `app_answered`). */
  private trackRequest(record: OarRecord): void {
    if (record.kind === 'request') {
      if (record.direction === 'toApp' && record.body.kind === 'native') this.appRequests.set(record.id, { type: String(record.body.type), native: record.body.native })
      else if (record.direction === 'toRuntime') this.requestActions.set(record.id, String(record.body.kind))
      return
    }
    if (record.kind === 'response') {
      const body = record.body
      if (body.kind === 'answered') this.appAnswers.set(record.requestId, body.native)
      // Keep the request body: `fromOarRecord` needs it to turn a bare optionId into the real decision kind.
      if (body.kind === 'answered' || body.kind === 'rejected') this.pending.delete(record.requestId)
    }
  }

  engineRef(): string | undefined { return this.session?.id }
  whenEngineRef(): Promise<string | undefined> { return Promise.resolve(this.session?.id) }
  state(): 'idle' | 'running' | 'closed' { return this.dead ? 'closed' : this.session === undefined ? 'idle' : 'running' }
  canSteer(): boolean { return this.session?.steer !== undefined && !this.dead }
  activeTasks(): number { return this.bgTasks.size }
  pendingRequests(): number { return this.pending.size }
  onEvent(cb: (d: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }
  async prompt(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<void> {
    if (this.session === undefined) throw new Error('session not open')
    const wireAtts = stripLocalAttachments(attachments)
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
    const enriched = appendOarAttachmentNotes(text, attachments)
    const r = await this.session.deliver(enriched, { when: 'now', origin: { kind: 'user' } })
    if (r.landed !== 'prompted' && r.landed !== 'queued') throw Object.assign(new Error(`deliver rejected: ${r.landed}`), { code: 'REJECTED', ...(r as object) })
  }
  async steer(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<boolean> {
    if (this.session === undefined || this.session.steer === undefined) return false
    const enriched = appendOarAttachmentNotes(text, attachments)
    const r = await this.session.steerOrQueue(enriched)
    if (r.landed === 'steered') {
      const wireAtts = stripLocalAttachments(attachments)
      this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
      return true
    }
    return false
  }
  async cancel(): Promise<void> { await this.session?.abort() }
  /**
   * Answer a pending request where the session exposes a native channel; otherwise `false` (OAR 0.120's `Session` has
   * none: its codex adapter auto-declines and its claude adapter records without answering). Never pretends success.
   */
  async answer(requestId: string, input: AnswerInput): Promise<boolean> {
    if (!this.pending.has(requestId)) return false
    const channel = this.session as unknown as AnswerChannel | undefined
    if (channel?.answerAppRequest === undefined) return false
    try {
      await channel.answerAppRequest(requestId, input)
      this.pending.delete(requestId)
      return true
    } catch { return false }
  }
  async close(): Promise<void> {
    this.dead = true
    this.pending.clear()
    this.bgTasks.clear()
    this.toolNamesByCallId.clear()
    this.pendingBgTools.clear()
    this.pendingStopTools.clear()
    this.toolCallToTaskId.clear()
    this.off?.()
    this.off = undefined
    await this.session?.dispose()
    this.session = undefined
  }
}

export interface OarAdapterOptions { runtime?: oar.Runtime; runtimeId?: string }

/** Runtime model directory: id/name plus the OAR `effortLevels`/`defaultEffort` the old adapter threw away. */
async function readOarModels(runtime: oar.Runtime, install: oar.AvailableInstallation | undefined, fallbackInstall: oar.AvailableInstallation): Promise<ModelInfo[] | undefined> {
  const r = await runtime.listModels?.(install ?? fallbackInstall).catch(() => undefined)
  if (r?.kind !== 'ok') return undefined
  return r.models.map((m) => {
    const entry = m as { id: string; displayName?: string; effortLevels?: readonly string[]; defaultEffort?: string; default?: boolean }
    const efforts = Array.isArray(entry.effortLevels) ? [...entry.effortLevels] : undefined
    return {
      id: String(entry.id), name: String(entry.displayName ?? entry.id),
      ...(efforts !== undefined && efforts.length > 0 ? { efforts } : {}),
      ...(typeof entry.defaultEffort === 'string' ? { defaultEffort: entry.defaultEffort } : {}),
      ...(entry.default === true ? { default: true } : {}),
    }
  })
}

export function createOarAdapter(options: OarAdapterOptions = {}): AgentAdapter {
  const runtime = options.runtime ?? (options.runtimeId === 'scripted' ? scriptedRuntime({ turn: async (t) => { t.say(`echo:${t.input}`) } }) : oar.claudeRuntime)
  let install: oar.AvailableInstallation | undefined
  const fallbackInstall: oar.AvailableInstallation = { kind: 'available', via: 'bundled' }
  return {
    kind: `oar:${runtime.id}`,
    async detect(): Promise<DetectResult> {
      try { const r = await runtime.installation?.(); if (r && r.kind === 'available') { install = r; const path = (r as { via?: string }).via === 'bundled' ? undefined : (r as { path?: string }).path; const version = (r as { version?: string }).version; return { found: true, signedIn: 'unknown', ...(path ? { path } : {}), ...(version ? { version } : {}) } } if (r && (r.kind === 'not_found' || r.kind === 'unsupported')) return { found: false, signedIn: 'unknown' } } catch { /* installation probe optional */ }
      return { found: true, signedIn: 'unknown' }
    },
    async listModels(): Promise<ModelInfo[]> { return (await readOarModels(runtime, install, fallbackInstall)) ?? [] },
    async catalog(): Promise<CatalogInfo> {
      const models = await readOarModels(runtime, install, fallbackInstall)
      if (models === undefined) return { models: [], canSwitch: true, source: 'static' }
      const current = models.find((m) => m.default === true)
      return { models, ...(current !== undefined ? { model: current.id } : {}), canSwitch: true, source: 'runtime' }
    },
    defaultModel(): string | undefined { return undefined },
    capabilities(): AgentCapabilities { return { fork: 'none', ask: [], forkProbe: 'unsupported', steer: runtime.sessionCapabilities?.(install ?? fallbackInstall)?.steer === true, queue: { supported: true, durable: false }, withdraw: true, discover: false, resume: true, commands: false, skills: false, planMode: false, compact: false } },
    async listCommands() { return { commands: [], source: 'static' as const } },
    async open(opts: OpenOptions): Promise<AdapterSession> {
      const s = new OarSession(opts.sessionId, runtime, install, opts)
      await s.start()
      return s
    },
    async dispose(): Promise<void> {},
  }
}
