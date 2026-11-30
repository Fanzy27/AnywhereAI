/**
 * Pure session unread & cross-device read-watermark helpers.
 *
 * Unread state merges the durable hub watermark (`session.lastReadAt`, synced over SSE `meta` frames)
 * with each client's local optimistic watermark (`localSeenAt`). That way:
 *  - reading a session on desktop clears its blue dot on phone immediately (and across reloads);
 *  - older hubs that do not yet expose `/read` or `lastReadAt` degrade gracefully to local `seenAt`.
 */
import type { Session } from '../../data/types'

export function sessionLastAtMs(s: Pick<Session, 'lastAt'>): number {
  const ms = new Date(s.lastAt).getTime()
  return Number.isFinite(ms) ? ms : 0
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
  s: Pick<Session, 'id' | 'startedBy' | 'state' | 'lastAt' | 'lastReadAt'>,
  selectedId: string | undefined,
  localSeenAt: Readonly<Record<string, number>>,
  pageActive = true,
): boolean {
  if (s.startedBy === 'chief' || s.state === 'running') return false
  if (pageActive && s.id === selectedId) return false
  const lastAtMs = sessionLastAtMs(s)
  if (lastAtMs <= 0) return false
  return lastAtMs > effectiveSessionReadAt(s, localSeenAt)
}

export function computeLiveUnreadMap(
  sessions: readonly Pick<Session, 'id' | 'startedBy' | 'state' | 'lastAt' | 'lastReadAt'>[],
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
 * or `null` if the server (or an in-flight sync) already covers this session's latest activity.
 */
export function pendingServerReadWatermark(
  s: Pick<Session, 'id' | 'state' | 'lastAt' | 'lastReadAt'>,
  syncedReadAt: Readonly<Record<string, number>>,
): number | null {
  if (s.state === 'running') return null
  const lastAtMs = sessionLastAtMs(s)
  if (lastAtMs <= 0) return null
  const remote = typeof s.lastReadAt === 'number' && Number.isFinite(s.lastReadAt) ? s.lastReadAt : 0
  const synced = typeof syncedReadAt[s.id] === 'number' && Number.isFinite(syncedReadAt[s.id]) ? syncedReadAt[s.id]! : 0
  if (Math.max(remote, synced) >= lastAtMs) return null
  return lastAtMs
}
