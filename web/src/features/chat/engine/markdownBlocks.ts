/**
 * Block-split streaming Markdown pipeline powered by `remend`.
 * Adapted from Orca's `markdown-top-level-blocks.ts` + `comment-markdown-block-pipeline.tsx`
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 *
 * Splits streaming Markdown into stable top-level blocks (paragraphs, fenced code blocks, headings, lists,
 * blockquotes, tables) so completed prefix blocks keep identical string references across deltas and are
 * skipped by `React.memo`. Only the active trailing block is repaired via `remend()` while streaming so
 * unclosed code fences, emphasis, links, or math never flicker or corrupt layout.
 */
import remend from 'remend'

export interface MarkdownBlockSegment {
  readonly key: string
  readonly content: string
  /** True for blocks before the active tail (never re-parsed while later blocks stream). */
  readonly settled: boolean
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/

/**
 * Split Markdown into independent top-level blocks separated by blank lines outside fenced code blocks
 * and display math (`$$`) blocks. Preserves reference-style link definitions by keeping documents that
 * contain reference definitions (`[id]: url`) or footnotes (`[^id]:`) intact when needed.
 */
export function splitStableMarkdownBlocks(source: string, streaming: boolean): MarkdownBlockSegment[] {
  if (!source) return []
  // Footnotes or reference-link definitions can reference earlier blocks: render as a single block to stay accurate.
  if (/^\s*\[[^\]]+\]:\s+/m.test(source)) {
    return [{
      key: 'b0',
      content: streaming ? safeRemend(source) : source,
      settled: !streaming,
    }]
  }

  const lines = source.split('\n')
  const rawBlocks: string[] = []
  let current: string[] = []
  let inFence: { ch: string; len: number } | null = null
  let inMathBlock = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const trimmed = line.trim()

    if (!inFence && trimmed === '$$') {
      inMathBlock = !inMathBlock
      current.push(line)
      continue
    }

    if (!inMathBlock) {
      const m = FENCE_RE.exec(line)
      if (m) {
        const marker = m[1]!
        const ch = marker[0]!
        if (!inFence) {
          inFence = { ch, len: marker.length }
        } else if (inFence.ch === ch && marker.length >= inFence.len && trimmed === ch.repeat(marker.length)) {
          inFence = null
        }
        current.push(line)
        continue
      }
    }

    if (!inFence && !inMathBlock && trimmed === '') {
      if (current.length > 0) {
        rawBlocks.push(current.join('\n'))
        current = []
      }
      continue
    }

    current.push(line)
  }

  if (current.length > 0) {
    rawBlocks.push(current.join('\n'))
  }

  if (rawBlocks.length === 0) return []

  return rawBlocks.map((block, idx) => {
    const isLast = idx === rawBlocks.length - 1
    const settled = !streaming || !isLast
    return {
      key: `b${idx}`,
      content: streaming && isLast ? safeRemend(block) : block,
      settled,
    }
  })
}

function safeRemend(text: string): string {
  try {
    return remend(text)
  } catch {
    return text
  }
}
