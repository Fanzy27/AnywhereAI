/**
 * Global "waiting on you" list for the inbox page (live mode): approvals/questions raised by any session.
 * Source: `GET /api/v1/inbox?limit=50` (bugfix contract 2026-11-22 §3.3). Own work; answers go through the
 * existing per-session endpoint `POST /api/v1/sessions/:id/answers` (lib/api/answers.ts).
 *
 * Contract notes:
 *  - The hub derives this list from durable state (restart-safe); the client only renders what it gets.
 *  - An approval without real options, or a question without question texts, cannot be answered here:
 *    it is kept as an `unknown` item (the card points at the device) instead of inventing allow/deny buttons.
 *  - Answered items disappear because the hub stops returning them; the page also hides them optimistically
 *    the moment the hub acks (the timeline event is the authority, but this screen is not the transcript).
 * Pure helpers are unit-tested by scripts/live-api.mjs.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentQuestion, ApprovalOption } from '../agentEvents'
import { ApiError, isApiError } from './client'
import { hubClient } from './index'
import { hubKey, useHub } from './hub'
import { AnswerTracker, IDLE, submitAnswer, type AnswerPayload, type AnswerState } from './answers'
import { clientStream } from './clientStream'

export const INBOX_POLL_MS = 12_000
export const INBOX_LIMIT = 50

export interface InboxPending {
  sessionId: string
  agentId: string
  deviceId?: string
  requestId: string
  kind: 'approval' | 'question' | 'unknown'
  action?: string
  detail?: string
  options?: ApprovalOption[]
  questions?: AgentQuestion[]
  persistent?: boolean
  /** epoch ms */
  askedAt: number
  /** session title, so the card can say which conversation it belongs to */
  title?: string
}

const DECISIONS: readonly string[] = ['allow_once', 'allow_always', 'deny']
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function parseOptions(raw: unknown): ApprovalOption[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: ApprovalOption[] = []
  for (const o of raw) {
    if (!isObj(o)) continue
    const id = str(o.id), kind = str(o.kind), name = str(o.name)
    if (id && kind && name && DECISIONS.includes(kind)) out.push({ id, kind: kind as ApprovalOption['kind'], name })
  }
  return out.length ? out : undefined
}

function parseQuestions(raw: unknown): AgentQuestion[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: AgentQuestion[] = []
  for (const q of raw) {
    if (!isObj(q)) continue
    const id = str(q.id), text = str(q.text)
    if (!id || !text) continue
    const options = Array.isArray(q.options)
      ? q.options.flatMap((o) => {
          if (!isObj(o)) return []
          const oid = str(o.id), label = str(o.label)
          return oid && label ? [{ id: oid, label, ...(str(o.hint) ? { hint: str(o.hint)! } : {}) }] : []
        })
      : []
    out.push({ id, text, options, ...(q.multi === true ? { multi: true } : {}), ...(q.allowOther === false ? { allowOther: false } : {}), ...(q.secret === true ? { secret: true } : {}) })
  }
  return out.length ? out : undefined
}

/** Identity of a pending item across refetches: a request id is unique per session. */
export const inboxItemKey = (i: InboxPending): string => `${i.sessionId}:${i.requestId}`

/** `{items:[…]}` (or a bare array) -> validated items. Malformed entries are dropped; duplicates keep the first. */
export function parseInbox(raw: unknown): InboxPending[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.items) ? raw.items : null
  if (!list) return []
  const out: InboxPending[] = [], seen = new Set<string>()
  for (const it of list) {
    if (!isObj(it)) continue
    const sessionId = str(it.sessionId), requestId = str(it.requestId)
    if (!sessionId || !requestId) continue
    const askedAt = num(it.askedAt) ?? 0
    const options = parseOptions(it.options)
    const questions = parseQuestions(it.questions)
    const declared = it.kind === 'approval' || it.kind === 'question' ? it.kind : 'unknown'
    // Answerable only with the device's real payload; otherwise the card degrades to "handle it on the device".
    const kind: InboxPending['kind'] =
      declared === 'approval' && options ? 'approval'
      : declared === 'question' && questions ? 'question'
      : 'unknown'
    const item: InboxPending = {
      sessionId, requestId, kind, askedAt,
      agentId: str(it.agentId) ?? '',
      ...(str(it.deviceId) ? { deviceId: str(it.deviceId)! } : {}),
      ...(str(it.action) ? { action: str(it.action)! } : {}),
      ...(str(it.detail) ? { detail: str(it.detail)! } : {}),
      ...(options ? { options } : {}),
      ...(questions ? { questions } : {}),
      ...(it.persistent === true ? { persistent: true } : {}),
      ...(it.title !== undefined ? { title: typeof it.title === 'string' ? it.title : '' } : {}),
    }
    const key = inboxItemKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/** Drop one answered item (the list is also refreshed, but the card must not flash back in between). */
export const removeInboxItem = (items: readonly InboxPending[], requestId: string, sessionId?: string): InboxPending[] =>
  items.filter((i) => !(i.requestId === requestId && (sessionId === undefined || i.sessionId === sessionId)))
/** Number of things waiting on you (also the page badge). */
export const inboxCount = (items: readonly InboxPending[]): number => items.length

const asErr = (e: unknown): ApiError => (isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable'))

export interface LiveInbox {
  data: InboxPending[]
  loading: boolean
  error: ApiError | null
  refresh(): Promise<void>
  count: number
}

/**
 * Live-mode pending list. Polls every 12 s while the tab is visible, plus manual `refresh()`.
 * Inert in demo mode (no hub): empty list, no error, no fetch.
 */
export function useLiveInbox(): LiveInbox {
  const hub = useHub()
  const on = hub !== null
  const [data, setData] = useState<InboxPending[]>([])
  const [loading, setLoading] = useState(on)
  const [error, setError] = useState<ApiError | null>(null)
  const alive = useRef(true)
  const hubRef = useRef(hub); hubRef.current = hub
  const lastAt = useRef(0)

  const load = useCallback(async (opts: { silent?: boolean } = {}): Promise<void> => {
    if (!hubRef.current) return
    if (!opts.silent) setLoading(true)
    try {
      const r = await hubClient.get<unknown>(`/api/v1/inbox?limit=${INBOX_LIMIT}`)
      if (!alive.current) return
      setData(parseInbox(r)); setError(null); lastAt.current = Date.now()
    } catch (e) {
      if (!alive.current) return
      setError(asErr(e))
    } finally {
      if (alive.current && !opts.silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    alive.current = true
    if (!on) { setData([]); setError(null); setLoading(false); return () => { alive.current = false } }
    setLoading(true)
    void load()
    // Poll even when the window is hidden: a pending request is exactly when a reminder must fire (the desktop shell also
    // disables Chromium's background timer throttling for this reason). Coming back to the window refreshes immediately.
    const id = window.setInterval(() => { void load({ silent: true }) }, INBOX_POLL_MS)
    const onVisible = () => { if (document.visibilityState !== 'hidden' && Date.now() - lastAt.current > INBOX_POLL_MS) void load({ silent: true }) }
    document.addEventListener('visibilitychange', onVisible)
    // The badge must not wait for the 12 s poll: the global mux already carries every session event, so a request being
    // raised/resolved anywhere triggers one immediate (debounced) refetch. Polling stays as a fallback/reconciler.
    let due: number | null = null
    const offFrames = clientStream().subscribe((frame) => {
      const m = frame.msg
      if (m.type !== 'event') return
      const k = m.event.kind
      if (k !== 'app_request' && k !== 'app_resolved' && k !== 'app_answered' && k !== 'app_request_cancelled') return
      if (due !== null) return
      due = window.setTimeout(() => { due = null; void load({ silent: true }) }, 120)
    })
    return () => {
      alive.current = false
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
      offFrames()
      if (due !== null) window.clearTimeout(due)
    }
  }, [on, load, hub?.url, hub?.token])

  return { data, loading, error, refresh: load, count: data.length }
}

/* ---------------- answering from the inbox ---------------- */

export interface InboxAnswers {
  /** Answer state of one pending item (request ids are only unique within a session, so the key is session + request). */
  stateOf(item: Pick<InboxPending, 'sessionId' | 'requestId'>): AnswerState
  submit(item: InboxPending, p: AnswerPayload): Promise<void>
  /** Refetch the list and report whether the request is still pending (hub truth, not the local ack). */
  recheck(item: InboxPending): Promise<boolean>
}

/**
 * Answer one inbox item through the same per-session answer API the chat dock uses, with the same idempotency rules.
 * `onAnswered` fires only after the hub acks (202) — the caller hides the item and refreshes the list.
 */
export function useInboxAnswers(onAnswered: (item: InboxPending) => void): InboxAnswers {
  const tracker = useRef(new AnswerTracker())
  const keyOf = (item: Pick<InboxPending, 'sessionId' | 'requestId'>) => `${item.sessionId}\u0000${item.requestId}`
  const [, bump] = useState(0)
  const answeredRef = useRef(onAnswered); answeredRef.current = onAnswered

  const submit = useCallback(async (item: InboxPending, p: AnswerPayload) => {
    const tr = tracker.current
    const k = keyOf(item)
    const b = tr.begin(k, p)
    if (b.duplicate) return
    bump((n) => n + 1)
    try {
      const r = await submitAnswer(hubClient, item.sessionId, item.requestId, p, b.key)
      if (r.accepted) { tr.ack(k); answeredRef.current(item) } else tr.fail(k, new ApiError('E_CONFLICT', 'the device no longer has this request', 409))
    } catch (e) { tr.fail(k, e) }
    bump((n) => n + 1)
  }, [])

  const recheck = useCallback(async (item: InboxPending): Promise<boolean> => {
    const tr = tracker.current
    const k = keyOf(item)
    tr.recheck(k); bump((n) => n + 1)
    let still = true
    try {
      const r = await hubClient.get<unknown>(`/api/v1/inbox?limit=${INBOX_LIMIT}`)
      const list = parseInbox(r)
      still = list.some((i) => i.requestId === item.requestId && i.sessionId === item.sessionId)
      if (!still) answeredRef.current(item)
    } catch { still = true }
    tr.rechecked(k, still); bump((n) => n + 1)
    return still
  }, [])

  return { stateOf: (item) => tracker.current.get(keyOf(item)) ?? IDLE, submit, recheck }
}
