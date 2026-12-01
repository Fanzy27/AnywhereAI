/**
 * Orca-style memoized Markdown renderer with block-split streaming stability (`remend` on trailing active block only),
 * AnywhereAI `[[Wikilink]]` document linking, and Orca `file://` / local file-citation link normalization.
 */
import { memo, useMemo } from 'react'
import { MarkdownText, type MarkdownFileMentions } from '@deepseek-ai/dsh-client-ui-primitives'
import { useT } from '../../lib/i18n'
import { encodeInternalMarkdownLinks, linkifyDocRefs } from '../chat/wikilinks'
import { normalizeMarkdownFileLinks } from '../chat/fileLinks'
import { normalizeMarkdownBareUrls } from '../chat/urlLinks'
import { splitStableMarkdownBlocks } from '../chat/engine/markdownBlocks'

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
  const copy = t('cx.copy')
  const copied = t('cx.copied')
  const footnotes = t('cx.footnotes')
  const labels = useMemo(() => ({ code: { copyLabel: copy, copiedLabel: copied }, footnotes }), [copy, copied, footnotes])
  const rendered = useMemo(
    () => normalizeMarkdownBareUrls(normalizeMarkdownFileLinks(encodeInternalMarkdownLinks(linkifyDocRefs(text)))),
    [text],
  )

  // Orca block-split pipeline: completed prefix blocks stay memoized (0 reparses per token delta),
  // while only the trailing active block runs through `remend()` so unclosed code fences/links never flicker.
  const segments = useMemo(
    () => (streaming && rendered.includes('\n\n') ? splitStableMarkdownBlocks(rendered, true) : null),
    [rendered, streaming],
  )
  if (segments && segments.length > 1) {
    return (
      <div className="cx-md-blocks">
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
  return <MarkdownText text={rendered} streaming={streaming} labels={labels} fileMentions={streaming ? undefined : fileMentions} />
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
