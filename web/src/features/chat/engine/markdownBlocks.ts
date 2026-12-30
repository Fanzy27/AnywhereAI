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
const REF_DEF_RE = /^\s*\[[^\]]+\]:\s+/m

interface ScannedRawBlock {
  readonly raw: string
  /** Character offset in `source` immediately after the blank line(s) closing this block (only valid when closed). */
  readonly endAfterBlank: number
  readonly closed: boolean
}

function scanTopLevelBlocks(source: string, startOffset = 0): ScannedRawBlock[] {
  const blocks: ScannedRawBlock[] = []
  const len = source.length
  let pos = startOffset
  let blockStart = -1
  let blockEnd = -1
  let inFence: { ch: string; len: number } | null = null
  let inMathBlock = false

  while (pos <= len) {
    const nl = source.indexOf('\n', pos)
    const lineEnd = nl === -1 ? len : nl
    const line = source.slice(pos, lineEnd)
    const trimmed = line.trim()
    const nextPos = nl === -1 ? len + 1 : nl + 1

    if (!inFence && trimmed === '$$') {
      inMathBlock = !inMathBlock
      if (blockStart === -1) blockStart = pos
      blockEnd = lineEnd
      pos = nextPos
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
        if (blockStart === -1) blockStart = pos
        blockEnd = lineEnd
        pos = nextPos
        continue
      }
    }

    if (!inFence && !inMathBlock && trimmed === '') {
      if (blockStart !== -1) {
        blocks.push({
          raw: source.slice(blockStart, blockEnd),
          endAfterBlank: nl === -1 ? len : nl + 1,
          closed: true,
        })
        blockStart = -1
        blockEnd = -1
      }
      pos = nextPos
      continue
    }

    if (blockStart === -1) blockStart = pos
    blockEnd = lineEnd
    pos = nextPos
  }

  if (blockStart !== -1) {
    blocks.push({
      raw: source.slice(blockStart, blockEnd),
      endAfterBlank: len,
      closed: false,
    })
  }
  return blocks
}

/**
 * Split Markdown into independent top-level blocks separated by blank lines outside fenced code blocks
 * and display math (`$$`) blocks. Preserves reference-style link definitions by keeping documents that
 * contain reference definitions (`[id]: url`) or footnotes (`[^id]:`) intact when needed.
 */
export function splitStableMarkdownBlocks(source: string, streaming: boolean): MarkdownBlockSegment[] {
  if (!source) return []
  // Footnotes or reference-link definitions can reference earlier blocks: render as a single block to stay accurate.
  if (REF_DEF_RE.test(source)) {
    return [{
      key: 'b0',
      content: streaming ? safeRemend(source) : source,
      settled: !streaming,
    }]
  }

  const rawBlocks = scanTopLevelBlocks(source, 0)
  if (rawBlocks.length === 0) return []

  const lastIdx = rawBlocks.length - 1
  const out: MarkdownBlockSegment[] = new Array(rawBlocks.length)
  for (let idx = 0; idx < rawBlocks.length; idx++) {
    const block = rawBlocks[idx]!.raw
    const isLast = idx === lastIdx
    const settled = !streaming || !isLast
    out[idx] = {
      key: `b${idx}`,
      content: streaming && isLast ? safeRemend(block) : block,
      settled,
    }
  }
  return out
}

/**
 * Incremental O(1)-amortized streaming Markdown block splitter & per-block normalizer.
 * Completed prefix blocks (separated by blank lines outside code fences / math) are scanned and transformed
 * EXACTLY ONCE and retain strict `===` `MarkdownBlockSegment` references across subsequent deltas.
 * Only the active trailing block is scanned, normalized, and repaired via `remend()`.
 */
export class IncrementalMarkdownBlocks {
  private prevSource = ''
  private prevStreaming = false
  private settledOffset = 0
  private settledPrefix = ''
  private settledSegments: MarkdownBlockSegment[] = []
  private lastResult: MarkdownBlockSegment[] = []
  private hasRefDef = false
  private prevTransform: ((block: string, streamingTail?: boolean) => string) | undefined

  reset(): void {
    this.prevSource = ''
    this.prevStreaming = false
    this.settledOffset = 0
    this.settledPrefix = ''
    this.settledSegments = []
    this.lastResult = []
    this.hasRefDef = false
  }

  update(
    source: string,
    streaming: boolean,
    transform?: (block: string, streamingTail?: boolean) => string,
  ): MarkdownBlockSegment[] {
    if (!source) {
      this.reset()
      return []
    }
    if (
      source === this.prevSource
      && streaming === this.prevStreaming
      && transform === this.prevTransform
    ) {
      return this.lastResult
    }
    const prefixStillValid =
      this.prevTransform === transform
      && !this.hasRefDef
      && this.settledOffset > 0
      && source.length >= this.settledOffset
      && source.startsWith(this.settledPrefix)

    if (!prefixStillValid) {
      this.reset()
      this.prevTransform = transform
    }

    const tailSlice = this.settledOffset > 0 ? source.slice(this.settledOffset) : source
    if (REF_DEF_RE.test(tailSlice)) {
      this.hasRefDef = true
      this.settledOffset = 0
      this.settledPrefix = ''
      this.settledSegments = []
      this.prevSource = source
      this.prevStreaming = streaming
      const full = transform ? transform(source, streaming) : source
      this.lastResult = [{
        key: 'b0',
        content: streaming ? safeRemend(full) : full,
        settled: !streaming,
      }]
      return this.lastResult
    }

    const scanned = scanTopLevelBlocks(source, this.settledOffset)
    if (scanned.length === 0) {
      this.prevSource = source
      this.prevStreaming = streaming
      this.lastResult = this.settledSegments.slice()
      return this.lastResult
    }

    // Only permanently settle blocks closed by a blank line (`b.closed === true`) and strictly before the trailing
    // block while `streaming === true`. Unclosed trailing blocks (even when `streaming === false`) must NOT advance
    // `settledOffset`, so a subsequent append ("hello" -> "hello world" or an unclosed code fence continuing) never
    // splits a single block into two.
    const maxSettle = streaming ? Math.max(0, scanned.length - 1) : scanned.length
    let settledNew = 0
    for (let i = 0; i < maxSettle; i++) {
      const b = scanned[i]!
      if (!b.closed) break
      const content = transform ? transform(b.raw, false) : b.raw
      this.settledSegments.push({
        key: `b${this.settledSegments.length}`,
        content,
        settled: true,
      })
      this.settledOffset = b.endAfterBlank
      settledNew++
    }
    if (settledNew > 0) {
      this.settledPrefix = source.slice(0, this.settledOffset)
    }
    this.prevSource = source
    this.prevStreaming = streaming

    const out = this.settledSegments.slice()
    for (let i = settledNew; i < scanned.length; i++) {
      const b = scanned[i]!
      const isLast = i === scanned.length - 1
      const isStreamingTail = streaming && isLast
      const rawContent = transform ? transform(b.raw, isStreamingTail) : b.raw
      out.push({
        key: `b${out.length}`,
        content: isStreamingTail ? safeRemend(rawContent) : rawContent,
        settled: !isStreamingTail,
      })
    }
    this.lastResult = out
    return out
  }
}

function safeRemend(text: string): string {
  try {
    return remend(text)
  } catch {
    return text
  }
}
