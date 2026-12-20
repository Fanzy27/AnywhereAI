/**
 * Pure domain & state-machine helpers for v4 Session Ownership, Human Lease & Implicit Handback (B1/B2/B3):
 *  - Bot-started sessions open in Observer mode (NO lease heartbeat until user types/sends or clicks Take Over).
 *  - Tracks 5-minute sliding human lease & mobile 90s background degrade threshold.
 *  - Computes desktop top-bar & mobile micro-pill ownership state + in-place queued-write task banner.
 *  - Tracks recent human sub-session turns to power the 1-line Implicit Handback banner on Project Bot / Chief.
 *  - Persists the dismissible 1-line first-time micro-hint for user-started sessions.
 *
 * Zero React/DOM dependencies so unit tests verify every transition cleanly under `node --test`.
 */
import type { Session } from '../../data/types'

export const HUMAN_LEASE_DURATION_MS = 5 * 60_000
export const HUMAN_LEASE_HEARTBEAT_INTERVAL_MS = 45_000
export const MOBILE_BACKGROUND_DEGRADE_MS = 90_000
export const IMPLICIT_HANDBACK_COOLDOWN_MS = 5 * 60_000
export const USER_SESSION_QUIET_HINT_KEY = 'aa.hint.userSessionQuiet.v1'

export interface QueuedLeaseTaskInfo {
  id: string
  title: string
  sessionId?: string
  projectId?: string
  requestedAt?: number
}

export type SessionOwnershipMode =
  | 'bot_conversation'
  | 'user_owned'
  | 'observer'
  | 'human_lease'
  | 'paused_by_human'

export interface SessionLeaseMetaLike {
  humanLeaseUntil?: number | null
  humanPresenceMode?: 'observer' | 'active' | 'none' | string | null
  lastHumanTurnAt?: number | null
  lastHumanStoppedAt?: number | null
  queuedWriteTasks?: QueuedLeaseTaskInfo[]
  waitingWriteCount?: number
}

export interface SessionOwnershipView {
  mode: SessionOwnershipMode
  /** True when the user currently holds an active write lease on a Bot-started execution session. */
  hasHumanLease: boolean
  /** True when viewing a Bot-started execution session without holding a write lease. */
  isObserver: boolean
  /** True when a Bot-started execution session was stopped by human (hard-halted against auto re-dispatch). */
  isPausedByHuman: boolean
  /** True when this is a user-started (`startedBy === 'you'`) execution session. */
  isUserOwned: boolean
  leaseRemainingMs: number
  queuedWrites: QueuedLeaseTaskInfo[]
  queuedWriteCount: number
  /** Compact mobile micro-pill indicator beside title (null when nothing needs to be shown). */
  mobilePillKind: 'none' | 'observer' | 'lease' | 'lease_queued' | 'paused'
}

export function deriveSessionOwnershipView(opts: {
  session: Pick<Session, 'id' | 'startedBy' | 'state' | 'taskId'> & SessionLeaseMetaLike
  isBotConversation: boolean
  localLeaseUntil?: number | null
  taskPausedByHuman?: boolean
  queuedWrites?: readonly QueuedLeaseTaskInfo[]
  nowMs?: number
}): SessionOwnershipView {
  const now = opts.nowMs ?? Date.now()
  if (opts.isBotConversation || opts.session.state === 'archived') {
    return {
      mode: 'bot_conversation',
      hasHumanLease: false,
      isObserver: false,
      isPausedByHuman: false,
      isUserOwned: false,
      leaseRemainingMs: 0,
      queuedWrites: [],
      queuedWriteCount: 0,
      mobilePillKind: 'none',
    }
  }

  const mergedQueued = opts.queuedWrites && opts.queuedWrites.length > 0
    ? [...opts.queuedWrites]
    : [...(opts.session.queuedWriteTasks ?? [])]
  const queuedWriteCount = Math.max(mergedQueued.length, opts.session.waitingWriteCount ?? 0)

  const isUserLed =
    opts.session.startedBy === 'you'
    || (opts.session.startedBy === 'device' && !opts.session.taskId)
  if (isUserLed) {
    return {
      mode: 'user_owned',
      hasHumanLease: false,
      isObserver: false,
      isPausedByHuman: false,
      isUserOwned: true,
      leaseRemainingMs: 0,
      queuedWrites: mergedQueued,
      queuedWriteCount,
      mobilePillKind: queuedWriteCount > 0 ? 'lease_queued' : 'none',
    }
  }

  const effectiveLeaseUntil = Math.max(
    opts.session.humanLeaseUntil ?? 0,
    opts.localLeaseUntil ?? 0,
  )
  const hasHumanLease = effectiveLeaseUntil > 0
    ? effectiveLeaseUntil > now
    : opts.session.humanPresenceMode === 'active'
  const leaseRemainingMs = Math.max(0, effectiveLeaseUntil - now)
  const isPausedByHuman = Boolean(
    opts.taskPausedByHuman
    || (opts.session.lastHumanStoppedAt && opts.session.lastHumanStoppedAt > 0 && opts.session.state === 'idle'),
  )

  if (hasHumanLease) {
    return {
      mode: 'human_lease',
      hasHumanLease: true,
      isObserver: false,
      isPausedByHuman,
      isUserOwned: false,
      leaseRemainingMs,
      queuedWrites: mergedQueued,
      queuedWriteCount,
      mobilePillKind: queuedWriteCount > 0 ? 'lease_queued' : 'lease',
    }
  }

  if (isPausedByHuman) {
    return {
      mode: 'paused_by_human',
      hasHumanLease: false,
      isObserver: true,
      isPausedByHuman: true,
      isUserOwned: false,
      leaseRemainingMs: 0,
      queuedWrites: mergedQueued,
      queuedWriteCount,
      mobilePillKind: 'paused',
    }
  }

  return {
    mode: 'observer',
    hasHumanLease: false,
    isObserver: true,
    isPausedByHuman: false,
    isUserOwned: false,
    leaseRemainingMs: 0,
    queuedWrites: mergedQueued,
    queuedWriteCount,
    mobilePillKind: queuedWriteCount > 0 ? 'lease_queued' : 'observer',
  }
}

/**
 * Pure guard: Observer mode MUST NOT send a lease-acquire heartbeat when simply opening/viewing a session.
 * Lease acquisition happens ONLY on real human typing, sending a message, or clicking `[我来接管]`.
 */
export function shouldAcquireHumanLease(opts: {
  isBotConversation: boolean
  startedBy: Session['startedBy']
  taskId?: string | null
  trigger: 'open' | 'typing' | 'send' | 'takeover'
}): boolean {
  if (opts.isBotConversation) return false
  if (opts.startedBy === 'you') return false
  if (opts.startedBy === 'device' && !opts.taskId) return false
  return opts.trigger === 'typing' || opts.trigger === 'send' || opts.trigger === 'takeover'
}

/** True when mobile background duration exceeded the 90s lease degrade threshold. */
export function shouldDegradeLeaseAfterBackground(hiddenAtMs: number | null, nowMs: number): boolean {
  if (!hiddenAtMs || hiddenAtMs <= 0) return false
  return nowMs - hiddenAtMs >= MOBILE_BACKGROUND_DEGRADE_MS
}

/* ---------------- Implicit Handback Sub-Session Tracker (B3) ---------------- */

export interface RecentSubSessionInteraction {
  sessionId: string
  projectId: string | null
  title: string
  turns: number
  updatedAt: number
  keepExclusive: boolean
  dismissed: boolean
}

const recentSubSessions = new Map<string, RecentSubSessionInteraction>()
const trackerSubs = new Set<() => void>()
const notifyTracker = () => {
  for (const fn of [...trackerSubs]) fn()
}

export function subscribeRecentSubSessions(fn: () => void): () => void {
  trackerSubs.add(fn)
  return () => { trackerSubs.delete(fn) }
}

/** Record a human turn (or explicit takeover) in an execution sub-session so returning to Keeper can offer implicit handback. */
export function recordSubSessionHumanTurn(opts: {
  sessionId: string
  projectId?: string | null
  title: string
  incrementTurns?: boolean
  nowMs?: number
}): void {
  const now = opts.nowMs ?? Date.now()
  const prev = recentSubSessions.get(opts.sessionId)
  const nextTurns = opts.incrementTurns === false
    ? Math.max(prev?.turns ?? 0, 1)
    : (prev?.turns ?? 0) + 1
  recentSubSessions.set(opts.sessionId, {
    sessionId: opts.sessionId,
    projectId: opts.projectId !== undefined ? opts.projectId : (prev?.projectId ?? null),
    title: opts.title.trim() || prev?.title || opts.sessionId,
    turns: nextTurns,
    updatedAt: now,
    keepExclusive: false,
    dismissed: false,
  })
  notifyTracker()
}

/**
 * Find the most recent sub-session interaction eligible for Implicit Handback when user is talking to
 * a Project Bot (matches `projectId`) or Chief (matches any active project/standalone sub-session within cooldown).
 */
export function findPendingImplicitHandback(opts: {
  targetProjectId?: string | null
  isChief: boolean
  nowMs?: number
}): RecentSubSessionInteraction | null {
  const now = opts.nowMs ?? Date.now()
  let best: RecentSubSessionInteraction | null = null
  for (const rec of recentSubSessions.values()) {
    if (rec.dismissed) continue
    if (now - rec.updatedAt > IMPLICIT_HANDBACK_COOLDOWN_MS) continue
    const matches = opts.targetProjectId
      ? rec.projectId === opts.targetProjectId
      : opts.isChief
    if (!matches) continue
    if (!best || rec.updatedAt > best.updatedAt) best = rec
  }
  return best
}

export function toggleSubSessionKeepExclusive(sessionId: string, keepExclusive?: boolean): void {
  const rec = recentSubSessions.get(sessionId)
  if (!rec) return
  rec.keepExclusive = keepExclusive ?? !rec.keepExclusive
  notifyTracker()
}

export function dismissSubSessionHandback(sessionId: string): void {
  const rec = recentSubSessions.get(sessionId)
  if (!rec) return
  rec.dismissed = true
  notifyTracker()
}

export function clearSubSessionInteraction(sessionId: string): void {
  if (recentSubSessions.delete(sessionId)) notifyTracker()
}

/** Sync or clear tracked sub-session project attribution when a session is moved out of or between projects. */
export function updateSubSessionProject(sessionId: string, projectId: string | null): void {
  const rec = recentSubSessions.get(sessionId)
  if (!rec) return
  if (projectId === null) {
    recentSubSessions.delete(sessionId)
    notifyTracker()
    return
  }
  if (rec.projectId !== projectId) {
    rec.projectId = projectId
    notifyTracker()
  }
}

export function resetAllSubSessionInteractionsForTest(): void {
  recentSubSessions.clear()
  notifyTracker()
}

/* ---------------- First-time dismissible micro-hint (B1) ---------------- */

export function isUserSessionQuietHintDismissed(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false
    return localStorage.getItem(USER_SESSION_QUIET_HINT_KEY) === '1'
  } catch {
    return false
  }
}

export function dismissUserSessionQuietHint(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(USER_SESSION_QUIET_HINT_KEY, '1')
  } catch { /* ignore */ }
}

/* ---------------- Pending Open-Session-Diff Handoff (Wave 3 🟡#32) ---------------- */

export interface PendingSessionDiffRequest {
  sessionId: string
  path?: string
  requestedAt: number
}

let pendingSessionDiffReq: PendingSessionDiffRequest | null = null
const PENDING_DIFF_TTL_MS = 30_000
const diffReqSubs = new Set<() => void>()

export function subscribeOpenSessionDiff(fn: () => void): () => void {
  diffReqSubs.add(fn)
  return () => { diffReqSubs.delete(fn) }
}

/** Record intent to open the target session's Changes/Diff panel immediately upon navigating to Chat. */
export function requestOpenSessionDiff(sessionId: string, path?: string, nowMs = Date.now()): void {
  pendingSessionDiffReq = {
    sessionId,
    ...(path ? { path } : {}),
    requestedAt: nowMs,
  }
  for (const fn of [...diffReqSubs]) fn()
}

/** Consume a matching pending diff-panel intent for `sessionId` (expires automatically after 30s). */
export function consumePendingOpenSessionDiff(sessionId: string, nowMs = Date.now()): PendingSessionDiffRequest | null {
  if (!pendingSessionDiffReq) return null
  if (nowMs - pendingSessionDiffReq.requestedAt > PENDING_DIFF_TTL_MS) {
    pendingSessionDiffReq = null
    return null
  }
  if (pendingSessionDiffReq.sessionId !== sessionId) return null
  const hit = pendingSessionDiffReq
  pendingSessionDiffReq = null
  return hit
}
