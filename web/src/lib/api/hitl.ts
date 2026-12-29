/**
 * Permanent Core Microkernel HITL API Client (`0.2.0` Phase 3).
 *
 * Strictly backed by permanent microkernel endpoints (`/api/v1/hitl/pending`, `/api/v1/hitl/ask-user`,
 * `/api/v1/sessions/:id/answers`, `/api/v1/session-confirmations/:id/decide`, `/api/v1/sessions/:id/stop`).
 * 100% independent of `anywhere.inbox` — continues working identically when `anywhere.inbox` is disabled or uninstalled!
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { hubClient } from './index'
import { isApiError, type HubClient } from './client'
import { useHub } from './hub'
import { clientStream } from './clientStream'

export interface KernelHitlAppRequest {
  sessionId: string
  agentId: string
  deviceId?: string
  requestId: string
  kind: 'approval' | 'question' | 'unknown'
  askedAt: number
  title?: string
  privacy?: 'normal' | 'private' | 'sensitive'
  action?: string
  detail?: string
  persistent?: boolean
  options?: Array<{ id: string; label: string; kind?: string }>
  questions?: Array<{
    id: string
    text: string
    header?: string
    options?: Array<{ id: string; label: string; hint?: string }>
    allowFreeText?: boolean
  }>
}

export interface KernelHitlConfirmation {
  id: string
  sessionId: string
  deviceId?: string
  agentId?: string
  reason?: string
  sessionTitle?: string
  privacy?: 'normal' | 'private' | 'sensitive'
  status: string
  createdAt: number
}

export interface KernelHitlHumanLeaseItem {
  id: string
  sessionId: string
  projectId?: string
  taskId?: string
  title: string
  createdAt: number
}

export interface KernelHitlPendingState {
  appRequests: KernelHitlAppRequest[]
  confirmations: KernelHitlConfirmation[]
  waitingHumanLease: KernelHitlHumanLeaseItem[]
  totalCount: number
}

const EMPTY_HITL: KernelHitlPendingState = {
  appRequests: [],
  confirmations: [],
  waitingHumanLease: [],
  totalCount: 0,
}

export async function fetchKernelHitlPending(
  limit = 50,
  client: Pick<HubClient, 'get'> = hubClient,
  reqOpts?: { retries?: number; priority?: 'high' | 'normal' | 'background' },
): Promise<KernelHitlPendingState> {
  return client.get<KernelHitlPendingState>(`/api/v1/hitl/pending?limit=${Math.min(200, Math.max(1, limit))}`, reqOpts)
}

export async function answerKernelHitlRequest(
  sessionId: string,
  body: {
    requestId: string
    by?: 'user'
    decision?: 'allow_once' | 'allow_always' | 'deny'
    optionId?: string
    answers?: Record<string, string>
    message?: string
    idempotencyKey?: string
  },
  client: Pick<HubClient, 'post'> = hubClient,
): Promise<{ accepted: boolean }> {
  return client.post<{ accepted: boolean }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/answers`, {
    by: 'user',
    ...body,
  })
}

export async function decideKernelConfirmation(
  confirmationId: string,
  decision: 'approve' | 'deny' | 'reject',
  reason?: string,
  client: Pick<HubClient, 'post'> = hubClient,
): Promise<{ ok: boolean }> {
  // Core route `/api/v1/session-confirmations/:id/decide` expects `{ action: 'approve' | 'reject', reason?: string }`
  const wireAction: 'approve' | 'reject' = decision === 'approve' ? 'approve' : 'reject'
  return client.post<{ ok: boolean }>(`/api/v1/session-confirmations/${encodeURIComponent(confirmationId)}/decide`, {
    action: wireAction,
    ...(reason ? { reason } : {}),
  })
}

export async function stopSessionFromHitl(
  sessionId: string,
  client: Pick<HubClient, 'post'> = hubClient,
): Promise<{ ok: boolean }> {
  return client.post<{ ok: boolean }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/stop`, {})
}

const HITL_STREAM_EVENTS = new Set([
  'app_request',
  'app_resolved',
  'app_answered',
  'app_request_cancelled',
])

export function useKernelHitl(enabled = true) {
  const hub = useHub()
  const hubKey = hub ? `${hub.url}\0${hub.token}` : ''
  const [data, setData] = useState<KernelHitlPendingState>(EMPTY_HITL)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reqSeqRef = useRef(0)
  const inFlightCountRef = useRef(0)

  const refresh = useCallback(async (opts?: { background?: boolean }) => {
    if (opts?.background && inFlightCountRef.current > 0) return
    const seq = ++reqSeqRef.current
    if (!enabled || !hubKey) {
      setData(EMPTY_HITL)
      setError(null)
      setLoading(false)
      return
    }
    inFlightCountRef.current += 1
    if (!opts?.background) setLoading(true)
    try {
      const res = await fetchKernelHitlPending(
        50,
        hubClient,
        opts?.background ? { retries: 0, priority: 'background' } : undefined,
      )
      if (seq !== reqSeqRef.current) return
      setData(res)
      setError(null)
    } catch (err) {
      if (seq !== reqSeqRef.current) return
      if (isApiError(err) && err.code === 'E_ABORTED') return
      setError(err instanceof Error ? err.message : 'Failed to load pending items')
    } finally {
      inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1)
      if (seq === reqSeqRef.current) setLoading(false)
    }
  }, [enabled, hubKey])

  useEffect(() => {
    reqSeqRef.current += 1
    inFlightCountRef.current = 0
    setData(EMPTY_HITL)
    setError(null)
    if (!enabled || !hubKey) return
    void refresh()
    const stream = clientStream()
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (stream.state === 'offline' || stream.isRestDegraded) return
      void refresh({ background: true })
    }, 15_000)
    let prevState = stream.state
    const unsubState = stream.onState((st) => {
      if (st === 'live' && prevState !== 'live' && stream.shouldReconcileRest()) {
        void refresh({ background: true })
      }
      prevState = st
    })
    const unsubInbox = stream.subscribeInbox(() => { void refresh({ background: true }) })
    const unsubReset = stream.subscribeReset(() => { void refresh({ background: true }) })
    const unsubEvent = stream.subscribe((frame) => {
      if (frame.msg.t === 'event') {
        const ev = frame.msg.event as { type?: unknown } | null | undefined
        if (typeof ev?.type === 'string' && HITL_STREAM_EVENTS.has(ev.type)) {
          void refresh({ background: true })
        }
      }
    })
    return () => {
      reqSeqRef.current += 1
      inFlightCountRef.current = 0
      window.clearInterval(timer)
      unsubState()
      unsubInbox()
      unsubReset()
      unsubEvent()
    }
  }, [enabled, hubKey, refresh])

  return { data, loading, error, refresh }
}
