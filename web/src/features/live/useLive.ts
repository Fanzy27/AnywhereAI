/**
 * Live data hooks. Return the shapes the UI already uses (Device / Agent / Session / AgentEvent) so pages need no new types.
 * Lists use stale-while-revalidate (lib/cache.ts `useCached`) keyed by hub; the open session folds a snapshot + SSE tail.
 * All hooks are inert (no fetch, empty data) when no hub is configured.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Agent, Device, Session } from '../../data/types'
import type { AgentEvent } from '../../lib/agentEvents'
import { put, snapshot as cacheGet, useCached } from '../../lib/cache'
import { hubClient, hubKey, useHub } from '../../lib/api'
import { ApiError, isApiError } from '../../lib/api/client'
import { AnswerTracker, IDLE, submitAnswer, type AnswerPayload, type AnswerState } from '../../lib/api/answers'
import type { PendingRequestSummary } from '../../../../packages/protocol/src/recovery.ts'
import { mapAgent, mapDevice, mapSession, visibleSession, type HubAgent, type HubDevice } from '../../lib/api/mappers'
import { loadProtocol, type DeliverResult, type SessionEvent, type SessionMeta, type SessionQueueState, type SnapshotResponse, type StreamMsg } from '../../lib/api/protocol'
import { SessionStream, type ConnState } from '../../lib/api/stream'
import { Timeline, projectAll } from '../../lib/api/timeline'

const REFRESH_MS = 12_000
function useInterval(fn: () => void, ms: number, on: boolean) {
  const ref = useRef(fn); ref.current = fn
  useEffect(() => { if (!on) return; const id = window.setInterval(() => ref.current(), ms); return () => window.clearInterval(id) }, [ms, on])
}

export interface LiveList<T> { data: T[]; loading: boolean; refreshing: boolean; error: ApiError | null; refresh: () => Promise<void> }
const asErr = (e: unknown): ApiError | null => (e == null ? null : isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable'))

function useLiveList<R, T>(name: string, path: string, pick: (r: R) => T[]): LiveList<T> {
  const hub = useHub(); const on = hub !== null
  const c = useCached<T[]>(`live:${hubKey(hub)}:${name}`, async () => pick(await hubClient.get<R>(path)), { ttl: 8_000, persist: true, enabled: on })
  useInterval(() => { void c.refresh() }, REFRESH_MS, on)
  return { data: c.data ?? [], loading: on && c.data === undefined && !c.error, refreshing: c.refreshing, error: asErr(c.error), refresh: c.refresh }
}

/** Devices incl. revoked ones are filtered out (the hub keeps them for audit). */
export function useLiveDevices(): LiveList<Device> & { raw: HubDevice[] } {
  const l = useLiveList<{ devices: HubDevice[] }, HubDevice>('devices', '/api/v1/devices', (r) => r.devices)
  const data = useMemo(() => l.data.filter((d) => !d.revoked).map(mapDevice), [l.data])
  return { ...l, data, raw: l.data }
}
export function useLiveAgents(): LiveList<Agent> {
  const l = useLiveList<{ agents: HubAgent[] }, HubAgent>('agents', '/api/v1/agents', (r) => r.agents)
  return { ...l, data: useMemo(() => l.data.map(mapAgent), [l.data]) }
}
export function useLiveSessions(): LiveList<Session> {
  const l = useLiveList<{ sessions: SessionMeta[] }, SessionMeta>('sessions', '/api/v1/sessions?limit=100', (r) => r.sessions.filter(visibleSession))
  return { ...l, data: useMemo(() => l.data.map(mapSession), [l.data]) }
}

/* ---------------- one session: snapshot + stream ---------------- */

export interface LiveSession {
  events: AgentEvent[]
  meta: SessionMeta | null
  queue: SessionQueueState | null
  conn: ConnState
  lastLiveAt: number | null
  loading: boolean
  error: ApiError | null
  hasMoreBefore: boolean
  loadOlder: () => Promise<void>
  send: (text: string, when?: 'now' | 'after_turn' | 'when_idle' | 'interrupt') => Promise<DeliverResult>
  stop: (dropQueue?: boolean) => Promise<void>
  archive: () => Promise<void>
  retry: () => void
  /** Pending requests the snapshot reported (minus those resolved by later events): for clients that joined after the request was raised. */
  pending: PendingRequestSummary[]
  /** Answering (POST /answers): per-request state machine + idempotency-key handling, see lib/api/answers.ts. */
  answers: { stateOf: (requestId: string) => AnswerState; submit: (requestId: string, p: AnswerPayload) => Promise<void>; recheck: (requestId: string) => Promise<void> }
}
interface Cached { events: AgentEvent[] }
const FLUSH_MS = 33

export function useLiveSession(id: string | undefined): LiveSession {
  const hub = useHub()
  const key = id && hub ? `live:${hubKey(hub)}:sess:${id}` : ''
  // stale-while-revalidate: the last projected tail of this session paints first, the snapshot replaces it
  const [events, setEvents] = useState<AgentEvent[]>(() => (key ? cacheGet<Cached>(key)?.value.events ?? [] : []))
  const [meta, setMeta] = useState<SessionMeta | null>(null)
  const [queue, setQueue] = useState<SessionQueueState | null>(null)
  const [conn, setConn] = useState<ConnState>('connecting')
  const [lastLiveAt, setLastLiveAt] = useState<number | null>(null)
  const [loading, setLoading] = useState(!!key)
  const [error, setError] = useState<ApiError | null>(null)
  const [hasMoreBefore, setHasMoreBefore] = useState(false)
  const [pending, setPending] = useState<PendingRequestSummary[]>([])
  const pendingRef = useRef<PendingRequestSummary[]>([])
  const tracker = useRef(new AnswerTracker())
  const [, bump] = useState(0)
  const snapRef = useRef<(() => Promise<number>) | null>(null)
  const raw = useRef<SessionEvent[]>([])
  const tl = useRef<Timeline | null>(null)
  const oldest = useRef<number | null>(null)
  const protoRef = useRef<Awaited<ReturnType<typeof loadProtocol>> | null>(null)
  const streamRef = useRef<SessionStream | null>(null)

  useEffect(() => {
    setEvents(key ? cacheGet<Cached>(key)?.value.events ?? [] : []); setMeta(null); setQueue(null); setError(null); setHasMoreBefore(false); setConn('connecting'); setLoading(!!key)
    raw.current = []; tl.current = null; oldest.current = null; pendingRef.current = []; setPending([]); tracker.current = new AnswerTracker(); snapRef.current = null
    if (!id || !hub) return
    let dead = false
    let flush: number | null = null
    const publish = () => { flush = null; if (!dead && tl.current) setEvents(tl.current.events) }
    const schedule = () => { if (flush === null) flush = window.setTimeout(publish, FLUSH_MS) }
    const cacheNow = () => { if (key && tl.current) put<Cached>(key, { events: tl.current.events.slice(-400) }) }

    const loadSnapshot = async (): Promise<number> => {
      const proto = protoRef.current ?? (protoRef.current = await loadProtocol())
      const r = await hubClient.get<SnapshotResponse>(`/api/v1/sessions/${encodeURIComponent(id)}/snapshot`)
      const ok = proto.SnapshotResponseSchema.safeParse(r)
      if (!ok.success) throw new ApiError('E_VALIDATION', 'snapshot failed validation')
      const snap = ok.data as SnapshotResponse
      raw.current = [...snap.events]
      tl.current = projectAll(proto, raw.current)
      oldest.current = snap.oldestOrderSeq
      setHasMoreBefore(snap.hasMoreBefore); setMeta(snap.session); setQueue(snap.queue ?? null)
      pendingRef.current = snap.pendingRequestDetails ?? (snap.pendingRequests ?? []).map((rid) => ({ id: rid, kind: 'unknown' })); setPending(pendingRef.current)
      setEvents(tl.current.events); setLoading(false)
      return Math.max(snap.asOfSeq, tl.current.lastSeq)
    }
  const onMessage = (m: StreamMsg) => {
      if (dead) return
      if (m.type === 'event') {
        if (!tl.current) return
        if (tl.current.push(m.event)) {
          raw.current.push(m.event); schedule()
          const k = m.event.kind
          if ((k === 'app_resolved' || k === 'app_answered' || k === 'app_request_cancelled') && pendingRef.current.some((p) => p.id === (m.event as { requestId?: string }).requestId)) {
            pendingRef.current = pendingRef.current.filter((p) => p.id !== (m.event as { requestId?: string }).requestId); setPending(pendingRef.current)
          }
        }
      } else if (m.type === 'meta') setMeta(m.session)
      else if (m.type === 'queue') setQueue(m.queue)
      else if (m.type === 'reset') { void loadSnapshot().then((seq) => streamRef.current?.setCursor(seq)).catch((e) => setError(asErr(e))) }
    }

    snapRef.current = loadSnapshot
    void (async () => {
      try {
        const proto = (protoRef.current = await loadProtocol())
        const cursor = await loadSnapshot()
        if (dead) return
        const s = new SessionStream({
          client: hubClient, sessionId: id, after: cursor,
          validate: (v) => { const r = proto.StreamMsgSchema.safeParse(v); return r.success ? (r.data as StreamMsg) : null },
          onMessage, onState: (st, info) => { if (!dead) { setConn(st); setError(info?.error ?? null); if (info?.lastLiveAt) setLastLiveAt(info.lastLiveAt) } },
          onSnapshotRequired: () => loadSnapshot(),
        })
        streamRef.current = s; s.start()
      } catch (e) { if (!dead) { setError(asErr(e)); setLoading(false); setConn('offline') } }
    })()

    const kick = () => { if (document.visibilityState === 'visible') streamRef.current?.kick() }
    const kickOnline = () => streamRef.current?.kick()
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        // pause: stop timers to avoid waking a sleeping tab
        streamRef.current?.stop()
      } else {
        streamRef.current?.kick()
      }
    }
    document.addEventListener('visibilitychange', handleVisibility); window.addEventListener('online', kickOnline)
    void kick  // suppress unused-variable lint without removing the reference
    return () => {
      dead = true; cacheNow()
      if (flush !== null) window.clearTimeout(flush)
      document.removeEventListener('visibilitychange', handleVisibility); window.removeEventListener('online', kickOnline)
      streamRef.current?.stop(); streamRef.current = null
    }
  }, [id, hub?.url, hub?.token, key])  // eslint-disable-line react-hooks/exhaustive-deps

  const retry = useCallback(() => { streamRef.current?.kick() }, [])

  const loadOlder = useCallback(async () => {
    const proto = protoRef.current
    if (!id || !proto || oldest.current === null) return
    const r = await hubClient.get<{ events: SessionEvent[]; hasMore: boolean; nextBeforeOrderSeq: number | null }>(`/api/v1/sessions/${encodeURIComponent(id)}/history`, { query: { beforeOrderSeq: oldest.current, limit: 200 } })
    raw.current = [...r.events, ...raw.current]
    tl.current = projectAll(proto, raw.current)           // history never moves the live cursor: lastSeq is the max seq again
    oldest.current = r.nextBeforeOrderSeq; setHasMoreBefore(r.hasMore); setEvents(tl.current.events)
  }, [id])

  const send = useCallback(async (text: string, when: 'now' | 'after_turn' | 'when_idle' | 'interrupt' = 'now') => {
    if (!id) throw new ApiError('E_SESSION_NOT_FOUND', 'no session')
    // inputId (uuid) + clientMessageId make a retry of the same logical message idempotent on the hub
    const inputId = crypto.randomUUID()
    return hubClient.post<DeliverResult>(`/api/v1/sessions/${encodeURIComponent(id)}/messages`, { text, when, inputId, clientMessageId: `cm_${inputId}`, origin: { kind: 'user' } })
  }, [id])
  const stop = useCallback(async (dropQueue = false) => { if (id) await hubClient.post(`/api/v1/sessions/${encodeURIComponent(id)}/stop`, { dropQueue }) }, [id])
  const archive = useCallback(async () => { if (id) await hubClient.post(`/api/v1/sessions/${encodeURIComponent(id)}/archive`, {}) }, [id])

  /** Refetch the snapshot (new cursor for the stream) and report whether `requestId` is still pending on the hub. */
  const recheck = useCallback(async (requestId: string) => {
    const tr = tracker.current
    tr.recheck(requestId); bump((n) => n + 1)
    let still = true
    try {
      const seq = await snapRef.current?.()
      if (seq !== undefined) streamRef.current?.setCursor(seq)
      still = pendingRef.current.some((p) => p.id === requestId)
    } catch { still = true }
    tr.rechecked(requestId, still); bump((n) => n + 1)
  }, [])
  const submit = useCallback(async (requestId: string, p: AnswerPayload) => {
    if (!id) return
    const tr = tracker.current
    const b = tr.begin(requestId, p)
    if (b.duplicate) return                       // same click while in flight / buttons disabled: never a second POST
    bump((n) => n + 1)
    try {
      const r = await submitAnswer(hubClient, id, requestId, p, b.key)
      if (r.accepted) tr.ack(requestId); else tr.fail(requestId, new ApiError('E_CONFLICT', 'the device no longer has this request', 409))
    } catch (e) { tr.fail(requestId, e) }
    bump((n) => n + 1)
    if (tr.get(requestId).kind === 'conflict') void recheck(requestId)   // already answered elsewhere: show the hub's truth
  }, [id, recheck])
  const answers = useMemo(() => ({ stateOf: (rid: string) => tracker.current.get(rid) ?? IDLE, submit, recheck }), [submit, recheck])

  return { events, meta, queue, conn, lastLiveAt, loading, error, hasMoreBefore, loadOlder, send, stop, archive, retry, pending, answers }
}
export type { ConnState }

/** Open a session on a device (POST /sessions). Throws ApiError (E_WRITE_LEASE_TAKEN, E_DEVICE_OFFLINE, …). */
export async function openLiveSession(o: { deviceId: string; agentId: string; cwd?: string; writes: boolean; title?: string }): Promise<Session> {
  const r = await hubClient.post<{ session: SessionMeta }>('/api/v1/sessions', { ...o, mode: 'new' })
  return mapSession(r.session)
}
