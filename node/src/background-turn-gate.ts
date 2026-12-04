/**
 * Universal cross-agent background turn gate (`BackgroundTurnGate`).
 *
 * Sits above EVERY `AdapterSession` inside `DeviceNode` so ANY agent engine (Claude SDK, Claude CLI, Codex,
 * all ACP dialects, OAR/DSH, Antigravity, etc.) that emits standard `task_started` / `task_updated` / `task_ended`
 * events automatically gets:
 *   1. Foreground yield (`turn_yielded`) instead of premature `turn_ended` when finite background tasks/monitors remain live.
 *   2. Seamless wakeup pulses (`turn_active`) inside the SAME logical turn (no `● 已完成，用时 1 秒` turn splitting).
 *   3. Standalone `turn_started { trigger: 'task_notification' }` when a persistent monitor fires after the turn settled.
 *   4. Owed-settle grace timer ONLY AFTER the last finite background task has already authoritatively ended
 *      while foreground is yielded (never fires while any finite background task is still running; there is
 *      deliberately NO idle timeout fallback that marks an open task as completed).
 *   5. Clean prior-turn closure when a human sends a new `user_message` mid-monitoring (while keeping live background tasks visible),
 *      and explicit manual settlement (`settleAborted`) when the user manually ends a stuck wait.
 */
import {
  BackgroundTaskTracker,
  foldPersistentChildWorkLiveness,
  isTerminalTaskStatus,
  nativeQuestionReply,
  type BackgroundTaskSummary,
  type SessionEventDraft,
  type TurnYieldMode,
  type WorkingMode,
} from '@anywhereai/protocol'

export interface BackgroundTurnGateOptions {
  sessionId: string
  /** Invoked asynchronously when the owed-settle grace timer fires or explicit abort settles a held turn. */
  onDeferredEvent: (draft: SessionEventDraft) => void
  /** Grace period after the last finite background task ends while foreground is yielded (default 5_000 ms). */
  settleGraceMs?: number
  now?: () => number
}

const DEFAULT_SETTLE_GRACE_MS = 5_000

export class BackgroundTurnGate {
  private readonly sessionId: string
  private readonly onDeferredEvent: (draft: SessionEventDraft) => void
  private readonly settleGraceMs: number
  private readonly now: () => number
  private readonly tracker = new BackgroundTaskTracker()

  private turnOpen = false
  private foregroundActive = false
  private heldMode: TurnYieldMode | null = null
  private settleTimer: ReturnType<typeof setTimeout> | null = null
  private gateSeq = 0

  constructor(opts: BackgroundTurnGateOptions) {
    this.sessionId = opts.sessionId
    this.onDeferredEvent = opts.onDeferredEvent
    this.settleGraceMs = opts.settleGraceMs ?? DEFAULT_SETTLE_GRACE_MS
    this.now = opts.now ?? Date.now
  }

  private synth(body: Record<string, unknown>, receivedAt?: number): SessionEventDraft {
    this.gateSeq += 1
    return {
      ...body,
      sessionId: this.sessionId,
      agentPath: [],
      receivedAt: receivedAt ?? this.now(),
      source: { streamId: `gate:${this.sessionId}`, seq: this.gateSeq, index: 0 },
    } as unknown as SessionEventDraft
  }

  private clearSettleTimer(): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer)
      this.settleTimer = null
    }
  }

  private armSettleTimer(): void {
    this.clearSettleTimer()
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null
      if (!this.turnOpen || this.foregroundActive || this.heldMode === null) return
      if (this.tracker.hasFiniteBackgroundWork()) return
      this.turnOpen = false
      this.heldMode = null
      this.tracker.retireForegroundTasks()
      this.onDeferredEvent(this.synth({ kind: 'turn_ended', outcome: { kind: 'completed' } }))
    }, this.settleGraceMs)
    this.settleTimer.unref?.()
  }

  private applyTaskLifecycleEvent(d: SessionEventDraft): SessionEventDraft[] {
    this.tracker.apply(d as unknown as Record<string, unknown> & { kind: string })
    const out: SessionEventDraft[] = [d]
    if (this.heldMode !== null && !this.foregroundActive && this.turnOpen) {
      const ended = d.kind === 'task_ended' || (d.kind === 'task_updated' && isTerminalTaskStatus(d.status))
      const next = this.tracker.finiteLiveness()
      if (next === null) {
        if (ended) this.armSettleTimer()
      } else {
        // Live finite background work exists — cancel any pending settle timer and reconcile held mode.
        this.clearSettleTimer()
        const nextMode: TurnYieldMode = next === 'working' ? 'background_agent' : 'monitoring'
        if (nextMode !== this.heldMode) {
          this.heldMode = nextMode
          out.push(this.synth({ kind: 'turn_yielded', mode: nextMode, activeTasks: this.tracker.finiteBackgroundCount() }, d.receivedAt))
        }
      }
    }
    return out
  }

  /** Transform one raw adapter event into 1+ gated protocol drafts for timeline, digest, and state derivation. */
  process(d: SessionEventDraft): SessionEventDraft[] {
    const root = !Array.isArray(d.agentPath) || d.agentPath.length === 0
    if (!root) {
      if (d.kind === 'task_started' || d.kind === 'task_updated' || d.kind === 'task_ended') {
        return this.applyTaskLifecycleEvent(d)
      }
      return [d]
    }

    switch (d.kind) {
      case 'user_message': {
        if (nativeQuestionReply(d.input)) return [d]
        this.clearSettleTimer()
        if (this.heldMode !== null && !this.foregroundActive && this.turnOpen) {
          // Human sent a fresh prompt while monitoring: cleanly close the monitored turn first,
          // then let the new user message start a fresh turn (still-running background tasks remain tracked!).
          const closeEv = this.synth({ kind: 'turn_ended', outcome: { kind: 'completed' } }, d.receivedAt)
          this.turnOpen = false
          this.heldMode = null
          this.tracker.retireForegroundTasks()
          return [closeEv, d]
        }
        return [d]
      }

      case 'turn_started': {
        this.clearSettleTimer()
        if (this.heldMode !== null && !this.foregroundActive && this.turnOpen) {
          if (d.trigger === 'user') {
            // Explicit user turn started without a preceding user_message: close the monitored turn first.
            const closeEv = this.synth({ kind: 'turn_ended', outcome: { kind: 'completed' } }, d.receivedAt)
            this.turnOpen = true
            this.foregroundActive = true
            this.heldMode = null
            this.tracker.retireForegroundTasks()
            return [closeEv, d]
          }
          // Engine woke up for a background task/monitor notification without a preceding human `user_message`:
          // stay inside the SAME logical turn by converting `turn_started` -> `turn_active`!
          this.foregroundActive = true
          this.heldMode = null
          const activeEv: SessionEventDraft = {
            kind: 'turn_active',
            sessionId: d.sessionId,
            agentPath: [],
            receivedAt: d.receivedAt,
            ...(d.source ? { source: d.source } : {}),
          }
          return [activeEv]
        }
        this.turnOpen = true
        this.foregroundActive = true
        this.heldMode = null
        return [d]
      }

      case 'turn_active': {
        this.clearSettleTimer()
        this.turnOpen = true
        this.foregroundActive = true
        this.heldMode = null
        return [d]
      }

      case 'reasoning':
      case 'text_delta':
      case 'tool_call_started': {
        this.clearSettleTimer()
        if (this.heldMode !== null && !this.foregroundActive && this.turnOpen) {
          this.foregroundActive = true
          this.heldMode = null
          return [this.synth({ kind: 'turn_active' }, d.receivedAt), d]
        }
        if (!this.turnOpen) {
          // Spontaneous engine wakeup while idle (e.g., persistent monitor notification after finite turn ended).
          this.turnOpen = true
          this.foregroundActive = true
          this.heldMode = null
          return [this.synth({ kind: 'turn_started', trigger: 'task_notification' }, d.receivedAt), d]
        }
        this.foregroundActive = true
        return [d]
      }

      case 'message': {
        if (d.role === 'agent') {
          this.clearSettleTimer()
          if (this.heldMode !== null && !this.foregroundActive && this.turnOpen) {
            this.foregroundActive = true
            this.heldMode = null
            return [this.synth({ kind: 'turn_active' }, d.receivedAt), d]
          }
          if (!this.turnOpen) {
            this.turnOpen = true
            this.foregroundActive = true
            this.heldMode = null
            return [this.synth({ kind: 'turn_started', trigger: 'task_notification' }, d.receivedAt), d]
          }
        }
        return [d]
      }

      case 'task_started':
      case 'task_updated':
      case 'task_ended': {
        return this.applyTaskLifecycleEvent(d)
      }

      case 'turn_ended': {
        this.clearSettleTimer()
        this.tracker.retireForegroundTasks()
        const outcomeKind = (d.outcome as { kind?: string } | undefined)?.kind
        const finite = this.tracker.finiteLiveness()
        if (outcomeKind === 'completed' && finite !== null) {
          const mode: TurnYieldMode = finite === 'working' ? 'background_agent' : 'monitoring'
          this.turnOpen = true
          this.foregroundActive = false
          this.heldMode = mode
          const yieldEv: SessionEventDraft = {
            kind: 'turn_yielded',
            mode,
            activeTasks: this.tracker.finiteBackgroundCount(),
            sessionId: d.sessionId,
            agentPath: [],
            receivedAt: d.receivedAt,
            ...(d.source ? { source: d.source } : {}),
          }
          return [yieldEv]
        }
        this.turnOpen = false
        this.foregroundActive = false
        this.heldMode = null
        return [d]
      }

      case 'exited':
      case 'released': {
        this.clearSettleTimer()
        const out: SessionEventDraft[] = []
        if (this.turnOpen && this.heldMode !== null) {
          const failed = d.kind === 'exited' && d.code !== 0
          out.push(this.synth({
            kind: 'turn_ended',
            outcome: failed
              ? { kind: 'failed', failure: 'runtime_exited', reason: d.reason ?? `exit ${String(d.code)}` }
              : { kind: 'aborted' },
          }, d.receivedAt))
        }
        this.turnOpen = false
        this.foregroundActive = false
        this.heldMode = null
        this.tracker.clear()
        out.push(d)
        return out
      }

      default:
        return [d]
    }
  }

  /** True while the logical turn is held open waiting for finite background tasks/monitors. */
  isHeld(): boolean {
    return this.heldMode !== null && this.turnOpen
  }

  isTurnOpen(): boolean {
    return this.turnOpen
  }

  heldModeValue(): TurnYieldMode | null {
    return this.heldMode
  }

  /** Effective monitoring sub-mode for SessionMeta / status reporting. */
  workingMode(): WorkingMode | undefined {
    if (this.heldMode === 'monitoring') return 'monitoring'
    // A closed turn only keeps reporting `monitoring` for PERSISTENT monitors, which can still wake the session later.
    // A finite task left over from a failed/aborted turn can no longer settle that turn;
    // reporting it as `monitoring` would leave sessions looking "running" after a provider error.
    if (!this.turnOpen && foldPersistentChildWorkLiveness(this.tracker.liveBackgroundTasks()) === 'monitoring') return 'monitoring'
    return undefined
  }

  backgroundTasks(): BackgroundTaskSummary[] {
    return this.tracker.liveBackgroundTasks()
  }

  activeBackgroundCount(): number {
    return this.tracker.backgroundCount()
  }

  finiteTaskIds(): string[] {
    return this.tracker.liveBackgroundTasks().filter((t) => t.persistent !== true).map((t) => t.taskId)
  }

  allTaskIds(): string[] {
    return this.tracker.liveBackgroundTasks().map((t) => t.taskId)
  }

  /** Synthesize `task_ended { status: 'stopped' }` when `stopTask(id)` succeeds on an adapter that doesn't emit it itself. */
  markTaskStopped(taskId: string): void {
    if (!this.tracker.has(taskId)) return
    const synthetic = this.synth({ kind: 'task_ended', taskId, status: 'stopped' })
    for (const out of this.process(synthetic)) {
      this.onDeferredEvent(out)
    }
  }

  /** Settle a held turn immediately as aborted (called by `node.session.stop` when foreground is already idle). */
  settleAborted(clearFiniteTasks = true, clearAllTasks = false): boolean {
    this.clearSettleTimer()
    let emitted = false
    if (clearAllTasks || clearFiniteTasks) {
      const targetIds = clearAllTasks ? this.allTaskIds() : this.finiteTaskIds()
      for (const tid of targetIds) {
        const endTask = this.synth({ kind: 'task_ended', taskId: tid, status: 'stopped' })
        this.tracker.apply(endTask as unknown as Record<string, unknown> & { kind: string })
        this.onDeferredEvent(endTask)
        emitted = true
      }
    }
    if (!this.turnOpen || this.foregroundActive || this.heldMode === null) return emitted
    this.turnOpen = false
    this.heldMode = null
    this.tracker.retireForegroundTasks()
    this.onDeferredEvent(this.synth({ kind: 'turn_ended', outcome: { kind: 'aborted' } }))
    return true
  }

  dispose(): void {
    this.clearSettleTimer()
  }
}
