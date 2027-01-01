/**
 * Orca-style memoized Markdown renderer with block-split streaming stability (`remend` on trailing active block only),
 * AnywhereAI `[[Wikilink]]` document linking, Orca `file://` / local file-citation link normalization,
 * and automatic session reference (`ses_...` / `` `ses_...` ``) title resolution + tooltip/state enrichment.
 */
import { memo, useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { MarkdownText, type MarkdownFileMentions } from '@deepseek-ai/dsh-client-ui-primitives'
import { useT, type TFn } from '../../lib/i18n'
import { usePluginEnabled } from '../../kernel/uiRegistry'
import { encodeInternalMarkdownLinks, linkifyDocRefs, sessionIdFromHref } from '../chat/wikilinks'
import { normalizeMarkdownFileLinks } from '../chat/fileLinks'
import { normalizeMarkdownBareUrls, normalizeMarkdownPluginLinks } from '../chat/urlLinks'
import { IncrementalMarkdownBlocks } from '../chat/engine/markdownBlocks'
import {
  extractSessionRefIds,
  formatSessionRefLabel,
  normalizeMarkdownSessionRefs,
  resolveSessionRefPresentation,
  type SessionRefEntry,
  type SessionRefPresentation,
} from '../chat/sessionRefs'
import { useResolvedSessionRefs } from '../chat/sessionRefStore'

interface SessionRefNormalizer {
  readonly resolveLabel: (sessionId: string) => string
  readonly resolveWikiLabel: (sessionId: string) => string | undefined
}

function normalizeMarkdownChunk(
  chunk: string,
  docsEnabled = true,
  sessionRefs?: SessionRefNormalizer,
  streamingTail = false,
): string {
  const base = normalizeMarkdownPluginLinks(
    normalizeMarkdownBareUrls(
      normalizeMarkdownFileLinks(
        encodeInternalMarkdownLinks(
          linkifyDocRefs(chunk, {
            docsEnabled,
            ...(sessionRefs ? { resolveSessionLabel: sessionRefs.resolveWikiLabel } : {}),
          }),
          { docsEnabled },
        ),
      ),
    ),
  )
  if (!sessionRefs) return base
  return normalizeMarkdownSessionRefs(base, sessionRefs.resolveLabel, { streaming: streamingTail })
}

const MemoMarkdownBlock = memo(function MemoMarkdownBlock({
  text,
  streaming,
  labels,
  fileMentions,
}: {
  text: string
  streaming: boolean
  labels: { code: { copyLabel: string; copiedLabel: string }; footnotes: string }
  fileMentions?: MarkdownFileMentions
}) {
  return <MarkdownText text={text} streaming={streaming} labels={labels} fileMentions={fileMentions} />
})

const EMPTY_REF_IDS: readonly string[] = []
const EMPTY_PRESENTATIONS = new Map<string, SessionRefPresentation>()

function buildPresentationMap(
  refIds: readonly string[],
  entries: ReadonlyMap<string, SessionRefEntry | undefined>,
  t: TFn,
): {
  presentations: Map<string, SessionRefPresentation>
  signature: string
} {
  if (refIds.length === 0) return { presentations: EMPTY_PRESENTATIONS, signature: '' }
  const presentations = new Map<string, SessionRefPresentation>()
  const parts: string[] = []
  for (const id of refIds) {
    const p = resolveSessionRefPresentation(id, entries.get(id), t)
    presentations.set(id, p)
    parts.push(`${id}\u0001${p.state}\u0001${p.label}\u0001${p.tooltip}`)
  }
  return { presentations, signature: parts.join('\u0002') }
}

export const Rich = memo(function Rich({
  text,
  streaming = false,
  fileMentions,
}: {
  text: string
  streaming?: boolean
  fileMentions?: MarkdownFileMentions
}) {
  const t = useT()
  const docsEnabled = usePluginEnabled('anywhere.docs')
  const copy = t('cx.copy')
  const copied = t('cx.copied')
  const footnotes = t('cx.footnotes')
  const labels = useMemo(() => ({ code: { copyLabel: copy, copiedLabel: copied }, footnotes }), [copy, copied, footnotes])

  // Stabilize `refIds` by content key so streaming deltas without new session refs never thrash subscriptions or memos,
  // and keep a single component identity so the first `ses_*` arriving mid-stream never unmounts/remounts settled blocks.
  const refIdKey = useMemo(() => {
    const ids = extractSessionRefIds(text, { streaming })
    return ids.length > 0 ? ids.join('\u0000') : ''
  }, [text, streaming])
  const refIds = useMemo(
    () => (refIdKey ? refIdKey.split('\u0000') : EMPTY_REF_IDS),
    [refIdKey],
  )
  const hasSessionRefs = refIds.length > 0

  const entries = useResolvedSessionRefs(refIds)
  const { presentations, signature } = useMemo(
    () => buildPresentationMap(refIds, entries, t),
    [refIds, entries, t],
  )

  const normalizer = useMemo<SessionRefNormalizer | undefined>(() => {
    if (!hasSessionRefs) return undefined
    return {
      resolveLabel: (id) => presentations.get(id)?.label ?? id,
      resolveWikiLabel: (id) => {
        const p = presentations.get(id)
        if (!p) return undefined
        return formatSessionRefLabel(p.label) || p.label
      },
    }
  }, [hasSessionRefs, presentations])

  const transformChunk = useCallback(
    (chunk: string, streamingTail = false) => normalizeMarkdownChunk(chunk, docsEnabled, normalizer, streamingTail),
    [docsEnabled, normalizer],
  )

  const splitterRef = useRef<IncrementalMarkdownBlocks | null>(null)
  const prevResetKeyRef = useRef('')
  const resetKey = `${docsEnabled ? '1' : '0'}\u0000${signature}`

  // Orca incremental block-split pipeline: completed prefix blocks are normalized & split ONCE (O(1) amortized
  // per streaming delta), while only the active tail runs through `remend()` with `streamingTail = true`.
  const segments = useMemo(() => {
    if (prevResetKeyRef.current !== resetKey) {
      prevResetKeyRef.current = resetKey
      splitterRef.current?.reset()
    }
    if (!streaming || !text.includes('\n\n')) {
      splitterRef.current?.reset()
      return null
    }
    const splitter = (splitterRef.current ??= new IncrementalMarkdownBlocks())
    return splitter.update(text, true, transformChunk)
  }, [text, streaming, transformChunk, resetKey])

  const rendered = useMemo(
    () => (segments && segments.length > 1 ? null : normalizeMarkdownChunk(text, docsEnabled, normalizer, streaming)),
    [segments, text, docsEnabled, normalizer, streaming],
  )

  // Attach safe hover tooltips and visual state attributes onto rendered `a[href^="aa-session:"]` anchors
  // (pure attribute updates — never `innerHTML`, completely skipped when `hasSessionRefs` is false).
  const wrapRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!hasSessionRefs) return
    const el = wrapRef.current
    if (!el) return
    const anchors = el.querySelectorAll<HTMLAnchorElement>('a[href^="aa-session:"], a[href^="#/session/"]')
    for (const a of anchors) {
      const sid = sessionIdFromHref(a.getAttribute('href'))
      if (!sid) continue
      const p = presentations.get(sid) ?? resolveSessionRefPresentation(sid, entries.get(sid), t)
      a.setAttribute('data-session-id', sid)
      a.setAttribute('data-session-ref', '1')
      a.setAttribute('data-session-ref-state', p.state)
      a.setAttribute('title', p.tooltip)
      if (!p.navigable) {
        a.setAttribute('aria-disabled', 'true')
      } else {
        a.removeAttribute('aria-disabled')
      }
    }
  }, [hasSessionRefs, presentations, entries, t, rendered, segments])

  if (segments && segments.length > 1) {
    return (
      <div className="cx-md-blocks" ref={wrapRef}>
        {segments.map((seg) => (
          <MemoMarkdownBlock
            key={seg.key}
            text={seg.content}
            streaming={!seg.settled}
            labels={labels}
            fileMentions={seg.settled ? fileMentions : undefined}
          />
        ))}
      </div>
    )
  }
  return (
    <div className="cx-md-blocks" ref={wrapRef}>
      <MarkdownText text={rendered ?? ''} streaming={streaming} labels={labels} fileMentions={streaming ? undefined : fileMentions} />
    </div>
  )
})

/* ---------- line diff (LCS, bounded for UI responsiveness) ---------- */
export type DiffLine = { k: ' ' | '+' | '-'; s: string }

export function lineDiff(a: string, b: string): DiffLine[] {
  const x = a ? a.split('\n') : []
  const y = b ? b.split('\n') : []
  if (x.length * y.length > 40000) {
    return [...x.map((s) => ({ k: '-' as const, s })), ...y.map((s) => ({ k: '+' as const, s }))]
  }
  const m = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0))
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      m[i]![j] = x[i] === y[j] ? m[i + 1]![j + 1]! + 1 : Math.max(m[i + 1]![j]!, m[i]![j + 1]!)
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) { out.push({ k: ' ', s: x[i]! }); i++; j++ }
    else if (m[i + 1]![j]! >= m[i]![j + 1]!) out.push({ k: '-', s: x[i++]! })
    else out.push({ k: '+', s: y[j++]! })
  }
  while (i < x.length) out.push({ k: '-', s: x[i++]! })
  while (j < y.length) out.push({ k: '+', s: y[j++]! })
  return out
}
