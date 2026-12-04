/**
 * Answering an agent's pending request (approval / question) over `POST /api/v1/sessions/:id/answers`. Own work; pure (no React).
 * Schema: server/core/src/http/server.ts AnswerBody = SessionAnswerParams (+ optional `idempotencyKey`, 8..128 chars of [A-Za-z0-9._:-]).
 *
 *  - One idempotency key per *click* (`AnswerTracker.begin`): a repeat of the same click while the first one is still in flight
 *    gets the same key and is reported as a duplicate (no second POST). A new attempt after a failure uses a NEW key, because the
 *    hub keeps a ledger row per key (`sending`/`unknown`) and would answer E_CONFLICT / E_OUTCOME_UNKNOWN to a replay of a failed key.
 *  - The only automatic retry with the SAME key is a 429 (the hub rejected the request before touching the ledger): `submitAnswer`.
 *  - Success (202 `{accepted}`) is only an ack. The authoritative resolution is the timeline `app_resolved` event; until it arrives the
 *    UI shows "sent, waiting" with the buttons disabled.
 *  - `answerReducer` is the per-request UI state machine; `classifyAnswerError` maps hub errors to UI kinds.
 */
import type { PendingRequestSummary } from '../../../../packages/protocol/src/recovery.ts'
import type { HubClient } from './client'
import { ApiError, isApiError } from './client'

export interface AnswerPayload {
  decision?: 'allow_once' | 'allow_always' | 'deny'
  optionId?: string
  answers?: Record<string, string>
  /** Written reply to an approval: the hub hands it to the engine with the decision, or sends it as the next message. */
  message?: string
}
export interface AnswerBody extends AnswerPayload { requestId: string; by: 'user'; idempotencyKey: string }

const KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/
/** Fresh idempotency key (`ans_<uuid>`); satisfies the hub's key pattern. */
export function newAnswerKey(rand: () => string = () => globalThis.crypto.randomUUID()): string {
  const k = `ans_${rand()}`
  if (!KEY_RE.test(k)) throw new Error('invalid idempotency key')
  return k
}
export const isValidAnswerKey = (k: string): boolean => KEY_RE.test(k)

/** Stable fingerprint of what the user chose (the same click => the same fingerprint). */
export function fingerprintOf(requestId: string, p: AnswerPayload): string {
  const a = p.answers ? Object.keys(p.answers).sort().map((k) => [k, p.answers![k]]) : null
  return JSON.stringify([requestId, p.decision ?? null, p.optionId ?? null, a, p.message ?? null])
}

export type AnswerReplyDelivery = 'native' | 'message' | 'failed'
export interface AnswerResult { accepted: boolean; key: string; reply?: AnswerReplyDelivery }

/** POST the answer. A 429 (rejected before any processing) is retried once with the SAME key; every other error propagates. */
export async function submitAnswer(
  client: Pick<HubClient, 'post'>, sessionId: string, requestId: string, payload: AnswerPayload, key: string,
  o: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<AnswerResult> {
  const body: AnswerBody = { requestId, by: 'user', ...(payload.decision ? { decision: payload.decision } : {}), ...(payload.optionId ? { optionId: payload.optionId } : {}), ...(payload.answers ? { answers: payload.answers } : {}), ...(payload.message?.trim() ? { message: payload.message.trim() } : {}), idempotencyKey: key }
  const path = `/api/v1/sessions/${encodeURIComponent(sessionId)}/answers`
  const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)))
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await client.post<{ accepted: boolean; reply?: unknown }>(path, body)
      const reply: AnswerReplyDelivery | undefined =
        r?.reply === 'native' || r?.reply === 'message' || r?.reply === 'failed' ? r.reply : undefined
      return { accepted: r.accepted !== false, key, ...(reply ? { reply } : {}) }
    } catch (e) {
      if (attempt === 0 && isApiError(e) && e.code === 'E_RATE_LIMITED') {
        const d = (e.details as { retryAfterMs?: unknown } | undefined)?.retryAfterMs
        await sleep(typeof d === 'number' ? Math.min(3_000, Math.max(0, d)) : 1_000); continue
      }
      throw e
    }
  }
}

/* ---------------- error -> UI kind ---------------- */
export type AnswerErrorKind =
  | 'offline'     // E_DEVICE_OFFLINE: nothing was sent; the user may retry
  | 'unknown'     // E_OUTCOME_UNKNOWN / timeout / lost connection: may or may not have been applied; wait for the timeline
  | 'conflict'    // E_CONFLICT: already answered (or not pending any more) -> refetch
  | 'forbidden'   // 403: the token has read scope only
  | 'auth'        // token revoked / not signed in
  | 'too_large'
  | 'failed'      // anything else; nothing is known to have been applied, the user may retry

export function classifyAnswerError(e: unknown): { kind: AnswerErrorKind; code: string } {
  const code = isApiError(e) ? e.code : 'E_NETWORK'
  const status = isApiError(e) ? e.status : 0
  if (code === 'E_DEVICE_OFFLINE') return { kind: 'offline', code }
  if (code === 'E_OUTCOME_UNKNOWN' || code === 'E_TIMEOUT' || code === 'E_NETWORK') return { kind: 'unknown', code }
  if (code === 'E_CONFLICT') return { kind: 'conflict', code }
  if (code === 'E_FORBIDDEN' || status === 403) return { kind: 'forbidden', code }
  if (code === 'E_UNAUTHENTICATED' || code === 'E_TOKEN_REVOKED') return { kind: 'auth', code }
  if (code === 'E_PAYLOAD_TOO_LARGE') return { kind: 'too_large', code }
  return { kind: 'failed', code }
}

/* ---------------- per-request state machine ---------------- */
export type AnswerPhase =
  | 'idle'        // buttons enabled
  | 'sending'     // POST in flight: buttons disabled
  | 'acked'       // hub acked; waiting for the timeline event (buttons disabled, nothing is shown as resolved yet)
  | 'error'       // `kind` says which; `offline`/`failed`/`too_large` re-enable the buttons, the others keep them disabled
  | 'rechecking'  // "Check again" in flight (snapshot refetch)
  | 'still_pending' // after a check the request is still pending: the user may retry (with a NEW key)
export interface AnswerState { phase: AnswerPhase; key?: string; fingerprint?: string; kind?: AnswerErrorKind; code?: string; reply?: AnswerReplyDelivery }
export const IDLE: AnswerState = { phase: 'idle' }

export type AnswerAction =
  | { type: 'click'; key: string; fingerprint: string }
  | { type: 'ack'; reply?: AnswerReplyDelivery }
  | { type: 'error'; kind: AnswerErrorKind; code: string }
  | { type: 'recheck' }
  | { type: 'rechecked'; stillPending: boolean }

export function answerReducer(s: AnswerState, a: AnswerAction): AnswerState {
  switch (a.type) {
    case 'click': return s.phase === 'sending' || s.phase === 'rechecking' ? s : { phase: 'sending', key: a.key, fingerprint: a.fingerprint }
    case 'ack': return s.phase === 'sending' ? { phase: 'acked', ...(s.key ? { key: s.key } : {}), ...(s.fingerprint ? { fingerprint: s.fingerprint } : {}), ...(a.reply ? { reply: a.reply } : {}) } : s
    case 'error': return s.phase === 'sending' ? { phase: 'error', kind: a.kind, code: a.code, ...(s.key ? { key: s.key } : {}), ...(s.fingerprint ? { fingerprint: s.fingerprint } : {}) } : s
    case 'recheck': return s.phase === 'error' || s.phase === 'acked' ? { ...s, phase: 'rechecking' } : s
    case 'rechecked':
      if (s.phase !== 'rechecking') return s
      return a.stillPending ? { phase: 'still_pending', ...(s.kind ? { kind: s.kind } : {}) } : IDLE
  }
}
/** Buttons are usable only here. */
export function canAnswer(s: AnswerState): boolean {
  if (s.phase === 'idle' || s.phase === 'still_pending') return true
  return s.phase === 'error' && (s.kind === 'offline' || s.kind === 'failed' || s.kind === 'too_large')
}
/** "Check again" is offered while the outcome is unknown or the ack has not been confirmed by an event. */
export const canRecheck = (s: AnswerState): boolean => s.phase === 'acked' || (s.phase === 'error' && (s.kind === 'unknown' || s.kind === 'conflict'))

/** Keys + fingerprints for clicks. `begin` returns the key to POST with, or `duplicate` when the same click is already in flight. */
export class AnswerTracker {
  private state = new Map<string, AnswerState>()
  constructor(private readonly mkKey: () => string = () => newAnswerKey()) {}
  get(requestId: string): AnswerState { return this.state.get(requestId) ?? IDLE }
  private set(requestId: string, s: AnswerState): AnswerState { this.state.set(requestId, s); return s }
  begin(requestId: string, payload: AnswerPayload): { duplicate: true; key: string } | { duplicate: false; key: string } {
    const cur = this.get(requestId)
    const fp = fingerprintOf(requestId, payload)
    if (cur.phase === 'sending' || cur.phase === 'rechecking') return { duplicate: true, key: cur.key ?? '' }
    if (!canAnswer(cur)) return { duplicate: true, key: cur.key ?? '' }        // disabled in the UI; a stray call must not send
    const key = this.mkKey()
    this.set(requestId, answerReducer(cur.phase === 'error' || cur.phase === 'still_pending' ? IDLE : cur, { type: 'click', key, fingerprint: fp }))
    return { duplicate: false, key }
  }
  ack(requestId: string, reply?: AnswerReplyDelivery): AnswerState { return this.set(requestId, answerReducer(this.get(requestId), { type: 'ack', ...(reply ? { reply } : {}) })) }
  fail(requestId: string, e: unknown): AnswerState { const c = classifyAnswerError(e); return this.set(requestId, answerReducer(this.get(requestId), { type: 'error', kind: c.kind, code: c.code })) }
  recheck(requestId: string): AnswerState { return this.set(requestId, answerReducer(this.get(requestId), { type: 'recheck' })) }
  rechecked(requestId: string, stillPending: boolean): AnswerState { return this.set(requestId, answerReducer(this.get(requestId), { type: 'rechecked', stillPending })) }
  drop(requestId: string): void { this.state.delete(requestId) }
}

/* ---------------- late-joining clients: pending requests from the snapshot ---------------- */
export type PendingCard =
  | { kind: 'approval'; id: string; options: { id: string; kind: string; name: string }[]; action?: string; detail?: string }
  | { kind: 'question'; id: string; questions: NonNullable<PendingRequestSummary['questions']>; persistent?: boolean }
  | { kind: 'unknown'; id: string; rawKind: string }

/**
 * Snapshot `pendingRequestDetails` entries that the folded transcript has no node for (the request was raised before the snapshot window).
 * An approval without real options, a question without question texts, and any other kind degrade to the generic card (no invented options).
 */
export function pendingCards(details: readonly PendingRequestSummary[], knownIds: ReadonlySet<string>): PendingCard[] {
  const out: PendingCard[] = []
  for (const d of details) {
    if (knownIds.has(d.id)) continue
    if (d.kind === 'approval' && d.options?.some((o) => o.id && (o.kind === 'allow_once' || o.kind === 'allow_always' || o.kind === 'deny'))) out.push({ kind: 'approval', id: d.id, options: d.options.filter((o) => o.id), ...(d.action ? { action: d.action } : {}), ...(d.detail ? { detail: d.detail } : {}) })
    else if (d.kind === 'question' && d.questions?.length) out.push({ kind: 'question', id: d.id, questions: d.questions.map((q) => ({ ...q, options: q.options ?? [] })), ...(d.persistent ? { persistent: true } : {}) })
    else out.push({ kind: 'unknown', id: d.id, rawKind: d.kind })
  }
  return out
}
export { ApiError }
