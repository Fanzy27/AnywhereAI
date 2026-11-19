/** Hub-side session state derivation from the event log (running / waiting_user / idle / queued / archived). Own work. */
import type { SessionState } from '@anywhereai/protocol'

export interface DerivedState { turnActive: boolean; turnCount: number; pending: string[] }

export interface DraftLike { kind: string; agentPath: string[]; requestId?: unknown }

/** Pure fold of one event into the derived counters. Only the root agent's turns drive `running`; sub-agent requests still block on the user. */
export function applyEvent(s: DerivedState, e: DraftLike): void {
  const root = e.agentPath.length === 0
  switch (e.kind) {
    case 'turn_started': case 'turn_active': if (root) s.turnActive = true; break
    case 'turn_ended': if (root) { s.turnActive = false; s.turnCount += 1 } break
    case 'exited': case 'released': if (root) { s.turnActive = false; s.pending = [] } break
    case 'app_request': if (typeof e.requestId === 'string' && !s.pending.includes(e.requestId) && s.pending.length < 100) s.pending.push(e.requestId); break
    case 'app_answered': case 'app_resolved': case 'app_request_cancelled':
      if (typeof e.requestId === 'string') s.pending = s.pending.filter((x) => x !== e.requestId)
      break
    default: break
  }
}

export function deriveState(current: SessionState, s: DerivedState, queued: number): SessionState {
  if (current === 'archived') return 'archived'
  if (s.pending.length > 0) return 'waiting_user'
  if (s.turnActive) return 'running'
  if (queued > 0) return 'queued'
  return 'idle'
}
