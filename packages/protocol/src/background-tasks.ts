/**
 * Cross-agent background task & monitoring lifecycle primitives.
 *
 * Adapted from Orca's two-layer status fold & background task model (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.):
 *   - Separates active foreground model reasoning (`running`) from background task monitoring (`workingMode: 'monitoring'`)
 *     and active subagent child work (`background_agent`).
 *   - Works uniformly for ANY agent adapter or transcript importer that emits standard `task_started` / `task_updated` /
 *     `task_ended` events (Claude SDK/CLI, Codex, Antigravity, ACP dialects, OAR/DSH, etc.).
 */
import { z } from 'zod'
import { looseObject, Id, EpochMs, ShortText } from './common.ts'

export const WorkingModeSchema = z.enum(['monitoring'])
export type WorkingMode = z.infer<typeof WorkingModeSchema>

export const TurnTriggerSchema = z.enum(['user', 'task_notification', 'continuation'])
export type TurnTrigger = z.infer<typeof TurnTriggerSchema>

export const TurnYieldModeSchema = z.enum(['monitoring', 'background_agent'])
export type TurnYieldMode = z.infer<typeof TurnYieldModeSchema>

export const BackgroundTaskTypeSchema = z.enum(['shell', 'agent', 'tool', 'workflow', 'other'])
export type BackgroundTaskType = z.infer<typeof BackgroundTaskTypeSchema>

export const BackgroundTaskStatusSchema = z.enum(['pending', 'running', 'paused', 'completed', 'failed', 'stopped'])
export type BackgroundTaskStatus = z.infer<typeof BackgroundTaskStatusSchema>

export const BackgroundTaskKindSchema = z.enum(['agent', 'shell', 'monitor', 'workflow', 'tool', 'other'])
export type BackgroundTaskKind = z.infer<typeof BackgroundTaskKindSchema>

export const BackgroundTaskSummarySchema = looseObject({
  taskId: Id,
  taskType: BackgroundTaskTypeSchema,
  nativeType: z.string().max(100).optional(),
  description: ShortText.optional(),
  status: BackgroundTaskStatusSchema.optional(),
  startedAt: EpochMs.optional(),
  /** True for indefinite/session-lifetime monitors (`Monitor(persistent: true)`); does not hold a finite turn open forever. */
  persistent: z.boolean().optional(),
  /** True when the runtime supports targeted stopping of this task (`node.session.stop_task`). */
  stoppable: z.boolean().optional(),
})
export type BackgroundTaskSummary = z.infer<typeof BackgroundTaskSummarySchema>

/** Rank live child/background work: human wait > active agent subagent > non-agent monitoring > none. */
export type ChildWorkLiveness = 'waiting' | 'working' | 'monitoring' | null

export const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'stopped'])

export function isTerminalTaskStatus(status: unknown): status is 'completed' | 'failed' | 'stopped' {
  return typeof status === 'string' && TERMINAL_TASK_STATUSES.has(status)
}

/** Normalize an agent-specific `(taskType, nativeType)` pair to a canonical background task kind. */
export function classifyBackgroundTaskKind(taskType?: string, nativeType?: string): BackgroundTaskKind {
  const native = nativeType?.trim().toLowerCase()
  if (native === 'monitor') return 'monitor'
  if (native === 'workflow' || native === 'local_workflow' || taskType === 'workflow') return 'workflow'
  if (
    taskType === 'agent'
    || native === 'agent'
    || native === 'local_agent'
    || native === 'remote_agent'
    || native === 'local_subagent'
    || native === 'subagent'
    || native === 'teammate'
    || native === 'in_process_teammate'
  ) {
    return 'agent'
  }
  if (
    taskType === 'shell'
    || native === 'local_bash'
    || native === 'bash'
    || native === 'shell'
    || native === 'background_shell'
  ) {
    return 'shell'
  }
  if (taskType === 'tool' || native === 'tool') return 'tool'
  return 'other'
}

export function isAgentBackgroundTask(task: Pick<BackgroundTaskSummary, 'taskType' | 'nativeType'>): boolean {
  return classifyBackgroundTaskKind(task.taskType, task.nativeType) === 'agent'
}

/** True when a `task_started` / `task_updated` payload represents background work that outlives a foreground step. */
export function isBackgroundTaskSignal(ev: {
  background?: unknown
  persistent?: unknown
  taskType?: unknown
  nativeType?: unknown
}): boolean {
  if (ev.background === true || ev.persistent === true) return true
  const kind = classifyBackgroundTaskKind(
    typeof ev.taskType === 'string' ? ev.taskType : undefined,
    typeof ev.nativeType === 'string' ? ev.nativeType : undefined,
  )
  return kind === 'monitor' || kind === 'workflow'
}

/** Fold a list of live background tasks into a single liveness rank (`working` for agents, `monitoring` for shells/monitors/workflows). */
export function foldChildWorkLiveness(tasks: readonly BackgroundTaskSummary[]): 'working' | 'monitoring' | null {
  let hasNonAgent = false
  for (const t of tasks) {
    if (isTerminalTaskStatus(t.status)) continue
    if (isAgentBackgroundTask(t)) return 'working'
    hasNonAgent = true
  }
  return hasNonAgent ? 'monitoring' : null
}

/** Fold only finite (non-persistent) live background tasks — used to decide whether a turn should remain held open. */
export function foldFiniteChildWorkLiveness(tasks: readonly BackgroundTaskSummary[]): 'working' | 'monitoring' | null {
  let hasNonAgent = false
  for (const t of tasks) {
    if (t.persistent === true || isTerminalTaskStatus(t.status)) continue
    if (isAgentBackgroundTask(t)) return 'working'
    hasNonAgent = true
  }
  return hasNonAgent ? 'monitoring' : null
}

/**
 * Fold only persistent (`persistent: true`) live background tasks — used to decide whether a CLOSED (idle)
 * session should still display `workingMode: 'monitoring'`. Finite tasks left behind by a failed/aborted turn
 * must never disguise a closed session as still monitoring.
 */
export function foldPersistentChildWorkLiveness(tasks: readonly BackgroundTaskSummary[]): 'working' | 'monitoring' | null {
  let hasNonAgent = false
  for (const t of tasks) {
    if (t.persistent !== true || isTerminalTaskStatus(t.status)) continue
    if (isAgentBackgroundTask(t)) return 'working'
    hasNonAgent = true
  }
  return hasNonAgent ? 'monitoring' : null
}

/** Working time accrues only during active reasoning/execution, never while passively monitoring background tasks. */
export function isWorkingTimeAccruing(state: string, workingMode?: WorkingMode | null): boolean {
  return state === 'running' && workingMode !== 'monitoring'
}

export interface TrackedTaskEntry extends BackgroundTaskSummary {
  background: boolean
}

export interface BackgroundTaskEventLike {
  kind: string
  agentPath?: readonly string[]
  receivedAt?: number
  taskId?: unknown
  taskType?: unknown
  nativeType?: unknown
  description?: unknown
  status?: unknown
  background?: unknown
  persistent?: unknown
  stoppable?: unknown
}

const MAX_TRACKED_TASKS = 64

function asTaskType(v: unknown): BackgroundTaskType {
  if (v === 'shell' || v === 'agent' || v === 'tool' || v === 'workflow' || v === 'other') return v
  return 'other'
}

function asTaskStatus(v: unknown): BackgroundTaskStatus | undefined {
  if (v === 'pending' || v === 'running' || v === 'paused' || v === 'completed' || v === 'failed' || v === 'stopped') return v
  return undefined
}

/**
 * Pure cross-agent background task tracker.
 *
 * Tracks both background tasks (which survive foreground `turn_yielded` / `turn_ended` until their own `task_ended`)
 * and foreground tasks (which retire automatically when a foreground turn settles unless promoted via `background: true`).
 */
export class BackgroundTaskTracker {
  private readonly tasks = new Map<string, TrackedTaskEntry>()

  constructor(initial?: readonly BackgroundTaskSummary[]) {
    if (initial) {
      for (const t of initial) {
        if (t && typeof t.taskId === 'string' && t.taskId !== '' && !isTerminalTaskStatus(t.status)) {
          this.tasks.set(t.taskId, { ...t, background: true })
        }
      }
    }
  }

  /** Apply one protocol event draft. Returns true if the set of live background tasks changed. */
  apply(ev: BackgroundTaskEventLike): boolean {
    const root = !ev.agentPath || ev.agentPath.length === 0
    if (ev.kind === 'exited' || ev.kind === 'released') {
      if (!root || this.tasks.size === 0) return false
      this.tasks.clear()
      return true
    }
    if (ev.kind === 'turn_ended') {
      if (!root) return false
      return this.retireForegroundTasks()
    }
    if (ev.kind === 'task_started') {
      const taskId = typeof ev.taskId === 'string' && ev.taskId !== '' ? ev.taskId : undefined
      if (!taskId) return false
      const prev = this.tasks.get(taskId)
      const taskType = asTaskType(ev.taskType ?? prev?.taskType)
      const nativeType = typeof ev.nativeType === 'string' && ev.nativeType !== '' ? ev.nativeType.slice(0, 100) : prev?.nativeType
      const background = prev?.background === true || isBackgroundTaskSignal({ background: ev.background, persistent: ev.persistent, taskType, nativeType })
      const description = typeof ev.description === 'string' && ev.description.trim() !== '' ? ev.description.trim().slice(0, 2_000) : prev?.description
      const persistent = typeof ev.persistent === 'boolean' ? ev.persistent : prev?.persistent
      const stoppable = typeof ev.stoppable === 'boolean' ? ev.stoppable : prev?.stoppable
      const startedAt = prev?.startedAt ?? (typeof ev.receivedAt === 'number' ? ev.receivedAt : undefined)
      this.evictIfFull(taskId)
      this.tasks.set(taskId, {
        taskId,
        taskType,
        ...(nativeType !== undefined ? { nativeType } : {}),
        ...(description !== undefined ? { description } : {}),
        status: 'running',
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(persistent !== undefined ? { persistent } : {}),
        ...(stoppable !== undefined ? { stoppable } : {}),
        background,
      })
      return background
    }
    if (ev.kind === 'task_updated') {
      const taskId = typeof ev.taskId === 'string' && ev.taskId !== '' ? ev.taskId : undefined
      if (!taskId) return false
      const status = asTaskStatus(ev.status)
      if (isTerminalTaskStatus(status)) {
        const hadBg = this.tasks.get(taskId)?.background === true
        this.tasks.delete(taskId)
        return hadBg
      }
      const prev = this.tasks.get(taskId)
      const promoted = isBackgroundTaskSignal({
        background: ev.background,
        persistent: ev.persistent,
        taskType: ev.taskType,
        nativeType: ev.nativeType,
      })
      if (!prev && !promoted) return false
      const taskType = prev ? prev.taskType : asTaskType(ev.taskType)
      const nativeType = typeof ev.nativeType === 'string' && ev.nativeType !== '' ? ev.nativeType.slice(0, 100) : prev?.nativeType
      const background = (prev?.background === true) || promoted || isBackgroundTaskSignal({ background: ev.background, persistent: ev.persistent, taskType, nativeType })
      const description = typeof ev.description === 'string' && ev.description.trim() !== '' ? ev.description.trim().slice(0, 2_000) : prev?.description
      const persistent = typeof ev.persistent === 'boolean' ? ev.persistent : prev?.persistent
      const stoppable = typeof ev.stoppable === 'boolean' ? ev.stoppable : prev?.stoppable
      const startedAt = prev?.startedAt ?? (typeof ev.receivedAt === 'number' ? ev.receivedAt : undefined)
      this.evictIfFull(taskId)
      this.tasks.set(taskId, {
        taskId,
        taskType,
        ...(nativeType !== undefined ? { nativeType } : {}),
        ...(description !== undefined ? { description } : {}),
        status: status ?? prev?.status ?? 'running',
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(persistent !== undefined ? { persistent } : {}),
        ...(stoppable !== undefined ? { stoppable } : {}),
        background,
      })
      return background
    }
    if (ev.kind === 'task_ended') {
      const taskId = typeof ev.taskId === 'string' && ev.taskId !== '' ? ev.taskId : undefined
      if (!taskId) return false
      const hadBg = this.tasks.get(taskId)?.background === true
      this.tasks.delete(taskId)
      return hadBg
    }
    return false
  }

  /** Retire non-background tasks when a foreground turn closes; background tasks persist until explicitly ended. */
  retireForegroundTasks(): boolean {
    let changed = false
    for (const [id, task] of this.tasks) {
      if (!task.background) {
        this.tasks.delete(id)
        changed = true
      }
    }
    return changed
  }

  clear(): void {
    this.tasks.clear()
  }

  has(taskId: string): boolean {
    return this.tasks.has(taskId)
  }

  get(taskId: string): TrackedTaskEntry | undefined {
    return this.tasks.get(taskId)
  }

  /** Live background tasks (suitable for SessionMeta / UI strip / status reports). */
  liveBackgroundTasks(): BackgroundTaskSummary[] {
    const out: BackgroundTaskSummary[] = []
    for (const t of this.tasks.values()) {
      if (!t.background || isTerminalTaskStatus(t.status)) continue
      const { background: _bg, ...summary } = t
      void _bg
      out.push(summary)
    }
    return out
  }

  /** Count of live background tasks (both finite and persistent). */
  backgroundCount(): number {
    let n = 0
    for (const t of this.tasks.values()) {
      if (t.background && !isTerminalTaskStatus(t.status)) n++
    }
    return n
  }

  /** Count of live finite (non-persistent) background tasks that hold a turn open. */
  finiteBackgroundCount(): number {
    let n = 0
    for (const t of this.tasks.values()) {
      if (t.background && t.persistent !== true && !isTerminalTaskStatus(t.status)) n++
    }
    return n
  }

  liveness(): 'working' | 'monitoring' | null {
    return foldChildWorkLiveness(this.liveBackgroundTasks())
  }

  finiteLiveness(): 'working' | 'monitoring' | null {
    return foldFiniteChildWorkLiveness(this.liveBackgroundTasks())
  }

  hasFiniteBackgroundWork(): boolean {
    return this.finiteLiveness() !== null
  }

  private evictIfFull(incomingId: string): void {
    if (this.tasks.has(incomingId) || this.tasks.size < MAX_TRACKED_TASKS) return
    const oldest = this.tasks.keys().next().value
    if (oldest !== undefined) this.tasks.delete(oldest)
  }
}
