/** Row <-> protocol object mapping for sessions and events. Own work. */
import { type SessionEvent, type SessionEventDraft, type SessionMeta, type SessionState, type EventSource } from '@anywhereai/protocol'

export interface SessionRow {
  id: string; agent_id: string; device_id: string | null; title: string; cwd: string | null; engine_ref: string | null
  state: SessionState; started_by: 'you' | 'chief' | 'device'; writes: boolean; task_id: string | null; queued_count: number
  privacy: 'normal' | 'private' | 'sensitive'; kind: 'normal' | 'ask-fork'; parent_session_id: string | null
  turn_count: number; turn_active: boolean; last_seq: number; reset_seq: number; last_source: EventSource | null
  pending_requests: string[]; queue: unknown[]; queue_revision: number; created_at: number; last_at: number
}

export function rowToMeta(r: SessionRow): SessionMeta {
  const m: SessionMeta = {
    id: r.id, agentId: r.agent_id, deviceId: r.device_id, title: r.title, state: r.state, startedBy: r.started_by, writes: r.writes,
    queued: r.queued_count, privacy: r.privacy, kind: r.kind, createdAt: r.created_at, lastAt: r.last_at, lastSeq: r.last_seq, turnCount: r.turn_count,
  }
  if (r.cwd !== null) m.cwd = r.cwd
  if (r.engine_ref !== null) m.engineRef = r.engine_ref
  if (r.task_id !== null) m.taskId = r.task_id
  if (r.parent_session_id !== null) m.parentSessionId = r.parent_session_id
  return m
}

export interface EventRow { seq: number; agent_path: string[]; payload: Record<string, unknown>; source: EventSource | null; received_at: number }

/** Envelope fields live in columns; everything else (kind + body + spanId/elided + unknown fields) stays in `payload`. */
export function splitDraft(d: SessionEventDraft): { payload: Record<string, unknown>; source: EventSource | undefined } {
  const { sessionId: _s, agentPath: _a, receivedAt: _r, source, ...rest } = d as SessionEventDraft & { seq?: number }
  delete (rest as { seq?: number }).seq
  return { payload: rest as Record<string, unknown>, source }
}

export function rowToEvent(sessionId: string, r: EventRow): SessionEvent {
  const e: Record<string, unknown> = { ...r.payload, sessionId, agentPath: r.agent_path, receivedAt: r.received_at, seq: r.seq }
  if (r.source) e['source'] = r.source
  return e as unknown as SessionEvent
}

/** Dedup key of a source: (stream '', seq, index 0) when the draft carries a source, otherwise null (hub-generated). */
export function sourceKey(s: EventSource | undefined): { stream: string; seq: number; index: number } | null {
  return s ? { stream: s.streamId ?? '', seq: s.seq, index: s.index ?? 0 } : null
}
