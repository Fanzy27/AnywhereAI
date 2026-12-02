/**
 * Phone chat-list message preview helpers.
 * Privacy invariant: sessions with `privacy !== 'normal'` must NEVER expose message text via `lastPreview` or `sessionStore` fallback.
 */
import type { Session } from '../../data/types'
import { stripWikilinksForPreview } from './wikilinks.ts'

export interface PreviewTranscriptNode {
  k: string
  text?: string
  attachments?: readonly { name?: string }[]
}

export interface PreviewCacheEntry {
  meta?: { privacy?: Session['privacy'] } | null
  transcript: { nodes: readonly PreviewTranscriptNode[] }
}

export function stripPreviewText(raw: string): string {
  return stripWikilinksForPreview(raw).replace(/[#*_`>\[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 140)
}

export function isNonNormalPrivacy(privacy?: Session['privacy']): boolean {
  return Boolean(privacy && privacy !== 'normal')
}

export function liveSessionPreview(s: Session, cached?: PreviewCacheEntry): string | undefined {
  if (isNonNormalPrivacy(s.privacy) || isNonNormalPrivacy(cached?.meta?.privacy)) return undefined
  if (s.lastPreview) {
    const clean = stripPreviewText(s.lastPreview)
    if (clean) return clean
  }
  if (!cached) return undefined
  const nodes = cached.transcript.nodes
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]!
    if (n.k === 'assistant' || n.k === 'user') {
      const rawText = n.text?.trim() ? n.text : (n.k === 'user' && n.attachments?.[0]?.name ? n.attachments[0].name : '')
      const clean = stripPreviewText(rawText)
      if (clean) return clean
    }
  }
  return undefined
}

export function computeLivePreviews(
  sessions: readonly Session[],
  getCached: (sessionId: string) => PreviewCacheEntry | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const s of sessions) {
    if (isNonNormalPrivacy(s.privacy)) continue
    const preview = liveSessionPreview(s, getCached(s.id))
    if (preview) out[s.id] = preview
  }
  return out
}
