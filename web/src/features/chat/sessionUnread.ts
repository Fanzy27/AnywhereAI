/**
 * Pure session unread & cross-device read-watermark helpers.
 *
 * Unread state compares the hub's authoritative unread-worthy reply timestamp (`session.lastUnreadAt`,
 * falling back to `session.lastAt` only on older hubs that do not yet expose `lastUnreadAt`) against
 * the merged read watermark `max(session.lastReadAt, localSeenAt[session.id])`.
 *
 * Separating `lastUnreadAt` from `lastAt` guarantees:
 *  - startup eager-resume probes (`mode_changed`, `commands_updated`, `session_linked`) never mark bots unread;
 *  - silent `[NO_REPLY]` / `[PASS]` bot wakes, dispatch receipts, and child/subagent events never mark bots unread;
 *  - completed turns (including Chief / Project Bot dispatched execution sessions) reliably show unread dots;
 *  - reading a session on desktop clears its blue dot on phone immediately (and across reloads), without client
 *    clock skew ever swallowing future completions.
 */
import type { Session } from '../../data/types'

export type UnreadSessionLike = Pick<
  Session,
  'id' | 'startedBy' | 'state' | 'lastAt' | 'lastReadAt' | 'lastUnreadAt' | 'workingMode'
>

export function sessionLastAtMs(s: Pick<Session, 'lastAt'>): number {
  const ms = new Date(s.lastAt).getTime()
  return Number.isFinite(ms) ? ms : 0
}

/**
 * Authoritative unread-worthy timestamp (epoch ms) for a session:
 * - When the hub provides `lastUnreadAt` (including `0`), trust it exclusively (`0` = no unread-worthy reply yet).
 * - When `lastUnreadAt` is absent (legacy hub or legacy fixture), degrade gracefully to `lastAt`.
 */
export function sessionUnreadAtMs(s: Pick<Session, 'lastAt' | 'lastUnreadAt'>): number {
  if (typeof s.lastUnreadAt === 'number' && Number.isFinite(s.lastUnreadAt)) {
    return s.lastUnreadAt > 0 ? s.lastUnreadAt : 0
  }
  return sessionLastAtMs(s)
}

export function effectiveSessionReadAt(
  s: Pick<Session, 'id' | 'lastReadAt'>,
  localSeenAt: Readonly<Record<string, number>>,
): number {
  const local = typeof localSeenAt[s.id] === 'number' && Number.isFinite(localSeenAt[s.id]) ? localSeenAt[s.id]! : 0
  const remote = typeof s.lastReadAt === 'number' && Number.isFinite(s.lastReadAt) ? s.lastReadAt : 0
  return Math.max(local, remote)
}

export function isSessionUnread(
  s: UnreadSessionLike,
  selectedId: string | undefined,
  localSeenAt: Readonly<Record<string, number>>,
  pageActive = true,
): boolean {
  if (s.state === 'archived') return false
  if (s.state === 'running' && s.workingMode !== 'monitoring') return false
  // Legacy hubs without `lastUnreadAt` lacked silent-turn filtering, so preserve the old `startedBy === 'chief'` guard only there.
  if (s.lastUnreadAt === undefined && s.startedBy === 'chief') return false
  if (pageActive && s.id === selectedId) return false
  const unreadAtMs = sessionUnreadAtMs(s)
  if (unreadAtMs <= 0) return false
  return unreadAtMs > effectiveSessionReadAt(s, localSeenAt)
}

export function computeLiveUnreadMap(
  sessions: readonly UnreadSessionLike[],
  selectedId: string | undefined,
  localSeenAt: Readonly<Record<string, number>>,
  pageActive = true,
): Record<string, true> {
  const out: Record<string, true> = {}
  for (const s of sessions) {
    if (isSessionUnread(s, selectedId, localSeenAt, pageActive)) out[s.id] = true
  }
  return out
}

/**
 * Return the watermark (epoch ms) that should be pushed to `POST /api/v1/sessions/:id/read`,
 * or `null` if the server (or an in-flight sync) already covers this session's latest unread-worthy reply.
 */
export function pendingServerReadWatermark(
  s: Pick<Session, 'id' | 'state' | 'workingMode' | 'lastAt' | 'lastReadAt' | 'lastUnreadAt'>,
  syncedReadAt: Readonly<Record<string, number>>,
): number | null {
  if (s.state === 'archived') return null
  if (s.state === 'running' && s.workingMode !== 'monitoring') return null
  const targetMs = sessionUnreadAtMs(s)
  if (targetMs <= 0) return null
  const remote = typeof s.lastReadAt === 'number' && Number.isFinite(s.lastReadAt) ? s.lastReadAt : 0
  const synced = typeof syncedReadAt[s.id] === 'number' && Number.isFinite(syncedReadAt[s.id]) ? syncedReadAt[s.id]! : 0
  if (Math.max(remote, synced) >= targetMs) return null
  return targetMs
}

/**
 * Seed local `seenAt` on first launch against a legacy hub that does not expose `lastUnreadAt`.
 * Always anchors to each session's own server `lastAt` (never client `Date.now()`) so clock skew
 * between client and server can never suppress future completions.
 */
export function computeLegacyInitialSeenAt(
  sessions: readonly Pick<Session, 'id' | 'lastAt' | 'lastUnreadAt'>[],
): Record<string, number> {
  const seeded: Record<string, number> = {}
  for (const s of sessions) {
    if (typeof s.lastUnreadAt === 'number' && Number.isFinite(s.lastUnreadAt)) continue
    const ms = sessionLastAtMs(s)
    if (ms > 0) seeded[s.id] = ms
  }
  return seeded
}
