/**
 * Phone chat-list message preview helpers.
 * Privacy invariant: sessions with `privacy !== 'normal'` must NEVER expose message text via `lastPreview` or `sessionStore` fallback.
 */
import type { Session } from '../../data/types'
import { isSilentPreviewArtifact } from '../../lib/agentEvents.ts'
import { stripWikilinksForPreview } from './wikilinks.ts'

export { isSilentPreviewArtifact }

export interface PreviewTranscriptNode {
  k: string
  text?: string
  attachments?: readonly { name?: string }[]
  reviewComments?: readonly { id: string }[]
  quoteRefs?: readonly { path: string; fileName?: string; quote: string }[]
}

export interface PreviewCacheEntry {
  meta?: { privacy?: Session['privacy'] } | null
  transcript: { nodes: readonly PreviewTranscriptNode[] }
}

const PUNCT_ONLY_PREVIEW_RE = /^[\s\[\](){}<>`_#*~|/:;,.!?'"\\\-–—…·•「」『』【】《》〈〉（）［］｛｝、。，！？：；\u200b-\u200d\ufeff]+$/u

/** Clean a Bot / Project Keeper sidebar subtitle preview, filtering silent markers and bare bracket/punctuation leftovers. */
export function cleanBotPreview(raw?: string | null): string {
  if (!raw) return ''
  if (isSilentPreviewArtifact(raw)) return ''
  const unlinked = stripWikilinksForPreview(raw).replace(/```[\s\S]*?```/g, ' ')
  if (!unlinked.trim() || isSilentPreviewArtifact(unlinked)) return ''
  const cleaned = unlinked
    .replace(/[#>*`_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned || isSilentPreviewArtifact(cleaned) || PUNCT_ONLY_PREVIEW_RE.test(cleaned)) return ''
  return cleaned
}

export function stripPreviewText(raw: string): string {
  if (!raw || isSilentPreviewArtifact(raw)) return ''
  const unlinked = stripWikilinksForPreview(raw)
  if (!unlinked.trim() || isSilentPreviewArtifact(unlinked)) return ''
  const cleaned = unlinked.replace(/[#*_`>\[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 140)
  if (!cleaned || PUNCT_ONLY_PREVIEW_RE.test(cleaned)) return ''
  return cleaned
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
      let rawText = n.text?.trim() ? n.text : ''
      if (!rawText && n.k === 'user') {
        if (n.reviewComments?.length) {
          rawText = n.reviewComments.length === 1 ? '1 Comment' : `${n.reviewComments.length} Comments`
        } else if (n.quoteRefs?.length) {
          const first = n.quoteRefs[0]!
          const fn = first.fileName || first.path.split('/').filter(Boolean).pop() || first.path
          rawText = `[${fn}] ${first.quote}`
        } else if (n.attachments?.[0]?.name) {
          rawText = n.attachments[0].name
        }
      }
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
