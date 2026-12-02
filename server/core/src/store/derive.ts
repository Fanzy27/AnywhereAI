/** Hub-side session state derivation from the event log (running / waiting_user / idle / queued / archived + monitoring sub-mode). Own work. */
import {
  BackgroundTaskTracker,
  foldPersistentChildWorkLiveness,
  type BackgroundTaskSummary,
  type SessionState,
  type WorkingMode,
} from '@anywhereai/protocol'

export interface DerivedState {
  turnActive: boolean
  turnCount: number
  pending: string[]
  lastTurnReason?: 'done' | 'cancelled' | 'error' | 'overflow' | null
  workingMode?: WorkingMode | null
  backgroundTasks?: BackgroundTaskSummary[]
}

export interface DraftLike {
  kind: string
  agentPath: string[]
  receivedAt?: number
  requestId?: unknown
  reason?: unknown
  outcome?: unknown
  code?: unknown
  mode?: unknown
  state?: unknown
  workingMode?: unknown
  taskId?: unknown
  taskType?: unknown
  nativeType?: unknown
  description?: unknown
  status?: unknown
  background?: unknown
  persistent?: unknown
  stoppable?: unknown
}

export function extractTurnReason(e: DraftLike): 'done' | 'cancelled' | 'error' | 'overflow' | undefined {
  if (e.reason === 'done' || e.reason === 'cancelled' || e.reason === 'error' || e.reason === 'overflow') return e.reason
  if (e.outcome && typeof e.outcome === 'object') {
    const o = e.outcome as { kind?: unknown; failure?: unknown }
    if (o.kind === 'completed') return 'done'
    if (o.kind === 'aborted') return 'cancelled'
    if (o.kind === 'failed') return o.failure === 'input_too_large' ? 'overflow' : 'error'
  }
  return undefined
}

/** Pure fold of one event into the derived counters. Only the root agent's turns drive `running`; sub-agent requests still block on the user. */
export function applyEvent(s: DerivedState, e: DraftLike): void {
  const root = e.agentPath.length === 0
  switch (e.kind) {
    case 'turn_started':
    case 'turn_active':
      if (root) {
        s.turnActive = true
        s.workingMode = null
      }
      break
    case 'turn_yielded':
      if (root) {
        s.turnActive = true
        s.workingMode = e.mode === 'monitoring' ? 'monitoring' : null
      }
      break
    case 'turn_ended':
      if (root) {
        s.turnActive = false
        s.turnCount += 1
        const r = extractTurnReason(e)
        if (r !== undefined) s.lastTurnReason = r
        const live = s.backgroundTasks ?? []
        s.workingMode = foldPersistentChildWorkLiveness(live) === 'monitoring' ? 'monitoring' : null
      }
      break
    case 'task_started':
    case 'task_updated':
    case 'task_ended': {
      const tracker = new BackgroundTaskTracker(s.backgroundTasks ?? [])
      const changed = tracker.apply(e)
      if (changed) {
        s.backgroundTasks = tracker.liveBackgroundTasks()
        // If we are idle (persistent monitor only) and the last persistent monitoring task ended, clear monitoring mode.
        if (!s.turnActive) {
          s.workingMode = foldPersistentChildWorkLiveness(s.backgroundTasks) === 'monitoring' ? 'monitoring' : null
        }
      }
      break
    }
    case 'state_changed':
      if (root) {
        if (e.workingMode === 'monitoring') s.workingMode = 'monitoring'
        else if (e.state === 'running' || e.state === 'waiting_user' || e.state === 'archived') {
          s.workingMode = null
        } else if (e.state === 'idle') {
          const live = s.backgroundTasks ?? []
          s.workingMode = foldPersistentChildWorkLiveness(live) === 'monitoring' ? 'monitoring' : null
        }
      }
      break
    case 'exited':
    case 'released':
      if (root) {
        if (s.turnActive && e.kind === 'exited') {
          s.lastTurnReason = e.code === 0 ? 'done' : 'error'
        }
        s.turnActive = false
        s.pending = []
        s.workingMode = null
        s.backgroundTasks = []
      }
      break
    case 'app_request':
      if (typeof e.requestId === 'string' && !s.pending.includes(e.requestId) && s.pending.length < 100) s.pending.push(e.requestId)
      break
    case 'app_answered':
    case 'app_resolved':
    case 'app_request_cancelled':
      if (typeof e.requestId === 'string') s.pending = s.pending.filter((x) => x !== e.requestId)
      break
    default:
      break
  }
}

export function deriveState(current: SessionState, s: DerivedState, queued: number): SessionState {
  if (current === 'archived') return 'archived'
  if (s.pending.length > 0) return 'waiting_user'
  if (s.turnActive) return 'running'
  if (queued > 0) return 'queued'
  return 'idle'
}
