/**
 * Pure planning helpers for "an agent is waiting on you" notifications (no React, no DOM, no i18n import at runtime).
 * Own work; unit-tested by scripts/live-api.mjs.
 */
import type { TFn } from './i18n'
import { inboxItemKey, type InboxPending } from './api/inbox'
import { candidateCardsOf, isAcceptanceActiveForUser, isAcceptanceStaleNoReply, type ExtractionInboxData } from './api/extraction'

export const SEEN_KEY = 'aa.pending.seen'
export type SeenMap = Record<string, number>

/** Drop entries older than `keepMs`, cap the map (oldest out) so localStorage cannot grow without bound. */
export function pruneSeen(seen: SeenMap, now: number, keepMs = 7 * 24 * 60 * 60 * 1000, max = 500): SeenMap {
  const out: [string, number][] = []
  for (const [k, at] of Object.entries(seen)) if (Number.isFinite(at) && now - at < keepMs) out.push([k, at])
  out.sort((a, b) => b[1] - a[1])
  return Object.fromEntries(out.slice(0, max))
}

/** Requests the user has never been told about (identity = session + request id). */
export function newPendingItems(seen: SeenMap, items: readonly InboxPending[]): InboxPending[] {
  return items.filter((i) => seen[inboxItemKey(i)] === undefined)
}

/** One notification for the whole batch: the session title plus what is being asked (or how many are waiting). */
export function notificationFor(t: TFn, items: readonly InboxPending[]): { title: string; body: string } {
  const first = items[0]
  const title = t('inbox.notify.title')
  if (!first) return { title, body: '' }
  const who = first.title?.trim() || t('inbox.live.untitled')
  const asks = (first.action ?? first.detail ?? '').replace(/\s+/g, ' ').trim()
  const body = items.length > 1
    ? t('inbox.notify.more', { n: items.length, first: who })
    : t('inbox.notify.body', { title: who, asks: asks.slice(0, 180) })
  return { title, body }
}

/** One thing in the extraction queue that is waiting on the user (proposal / blocker / delivery acceptance / reply / document or todo candidate). */
export interface ExtNotice { key: string; kind: 'proposal' | 'acceptance' | 'blocker' | 'reply' | 'candidate'; title: string; entityId?: string }

/** Extraction items the user has never been told about. Task candidates are excluded: they wait on Anywhere, not on the user. */
export function newExtractionItems(seen: SeenMap, data: ExtractionInboxData): ExtNotice[] {
  const out: ExtNotice[] = []
  for (const p of data.proposals) out.push({ key: `ext:prop:${p.id}`, kind: 'proposal', title: p.title, entityId: p.id })
  for (const a of data.acceptances) {
    // Waiting-on-assistant cards are inactive; stale cards notify via the dedicated server `acceptance_stale` row.
    if (!isAcceptanceActiveForUser(a) || isAcceptanceStaleNoReply(a)) continue
    const baseKey = `ext:acc:${a.id}`
    const isBlocker = a.cardKind === 'blocker'
    const baseTitle = (a.title ?? a.actionNeeded ?? a.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
    const lastAgentReply = a.replies && a.replies.length > 0
      ? [...a.replies].reverse().find((r) => r.by === 'agent')
      : undefined
    const activeAt = lastAgentReply
      ? (lastAgentReply.createdAt || a.updatedAt || a.createdAt || 0)
      : (a.updatedAt || a.createdAt || 0)
    // Skip items already marked read on this or another device.
    if (a.readAt !== undefined && a.readAt >= activeAt) continue
    if (lastAgentReply) {
      const repKey = `ext:acc:${a.id}:rep:${lastAgentReply.id}`
      if (seen[repKey] === undefined) {
        const owner = a.ownerName?.trim() || 'Anywhere'
        const preview = lastAgentReply.text.replace(/\s+/g, ' ').trim().slice(0, 60)
        out.push({ key: repKey, kind: 'reply', title: preview ? `${owner}：${preview}` : baseTitle, entityId: a.id })
      }
    } else if (seen[baseKey] === undefined) {
      out.push({ key: baseKey, kind: isBlocker ? 'blocker' : 'acceptance', title: baseTitle, entityId: a.id })
    }
  }
  for (const c of candidateCardsOf(data)) out.push({ key: `ext:cand:${c.id}`, kind: 'candidate', title: c.title, entityId: c.id })
  return out.filter((n) => seen[n.key] === undefined)
}

export function extNotification(t: TFn, items: readonly ExtNotice[]): { title: string; body: string } {
  const first = items[0]
  const title = t('inbox.notify.ext.title')
  if (!first) return { title, body: '' }
  const label = t(`inbox.notify.ext.${first.kind}`)
  const body = items.length > 1
    ? t('inbox.notify.ext.more', { n: items.length, first: first.title || label })
    : t('inbox.notify.ext.body', { kind: label, title: first.title })
  return { title, body }
}
