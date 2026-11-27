/**
 * Bounded payload helpers for adapter tool outputs, diffs, and large text blocks (pure ES2023, zero Node/DOM deps).
 * Adapted in spirit from Orca's AgentJournalBoundedPayload (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 * Prevents oversized tool outputs from breaking WebSocket frame limits or bloating Postgres timelines while
 * preserving exact UTF-8 byte counts and deterministic truncation markers.
 */
import { z } from 'zod'
import { looseObject } from './common.ts'
import { utf8ByteLength } from './limits.ts'

export const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 128 * 1024
export const DEFAULT_DIFF_TEXT_MAX_BYTES = 256 * 1024

export const BoundedPayloadMetaSchema = looseObject({
  truncated: z.boolean(),
  originalBytes: z.number().int().min(0),
  keptBytes: z.number().int().min(0),
  digest: z.string().max(64).optional(),
})
export type BoundedPayloadMeta = z.infer<typeof BoundedPayloadMetaSchema>

export interface BoundedTextResult {
  text: string
  truncated: boolean
  originalBytes: number
  keptBytes: number
  digest?: string
}

/** Fast deterministic 64-bit FNV-1a hex digest over UTF-16 code units (pure ES2023, zero deps). */
function fnv1a64Hex(s: string): string {
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    hash ^= BigInt(c & 0xff)
    hash = (hash * prime) & mask
    hash ^= BigInt((c >>> 8) & 0xff)
    hash = (hash * prime) & mask
  }
  return hash.toString(16).padStart(16, '0')
}

function charUtf8Bytes(s: string, index: number): { bytes: number; units: number } {
  const c = s.charCodeAt(index)
  if (c < 0x80) return { bytes: 1, units: 1 }
  if (c < 0x800) return { bytes: 2, units: 1 }
  if (c >= 0xd800 && c <= 0xdbff && index + 1 < s.length) {
    const d = s.charCodeAt(index + 1)
    if (d >= 0xdc00 && d <= 0xdfff) return { bytes: 4, units: 2 }
  }
  return { bytes: 3, units: 1 }
}

function sliceUtf8Head(s: string, maxBytes: number): string {
  let used = 0
  let i = 0
  while (i < s.length) {
    const { bytes, units } = charUtf8Bytes(s, i)
    if (used + bytes > maxBytes) break
    used += bytes
    i += units
  }
  return s.slice(0, i)
}

function sliceUtf8Tail(s: string, maxBytes: number): string {
  let used = 0
  let i = s.length
  while (i > 0) {
    let start = i - 1
    let bytes = 3
    const c = s.charCodeAt(start)
    if (c < 0x80) bytes = 1
    else if (c < 0x800) bytes = 2
    else if (c >= 0xdc00 && c <= 0xdfff && start > 0) {
      const hi = s.charCodeAt(start - 1)
      if (hi >= 0xd800 && hi <= 0xdbff) {
        start = i - 2
        bytes = 4
      }
    }
    if (used + bytes > maxBytes) break
    used += bytes
    i = start
  }
  return s.slice(i)
}

/**
 * Truncate a UTF-8 string cleanly at codepoint boundaries so its encoded size does not exceed `maxBytes`.
 * When `mode === 'head-tail'`, preserves both the opening context and the trailing error/summary lines.
 */
export function boundText(
  text: string,
  maxBytes = DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  opts: { mode?: 'head' | 'head-tail'; includeDigest?: boolean } = {},
): BoundedTextResult {
  const originalBytes = utf8ByteLength(text)
  if (originalBytes <= maxBytes) {
    return { text, truncated: false, originalBytes, keptBytes: originalBytes }
  }
  const digest = opts.includeDigest ? fnv1a64Hex(text) : undefined
  const mode = opts.mode ?? 'head-tail'
  const marker = `\n… [truncated ${String(originalBytes)} bytes → ${String(maxBytes)} bytes] …\n`
  const markerBytes = utf8ByteLength(marker)
  const budget = Math.max(64, maxBytes - markerBytes)

  let out: string
  if (mode === 'head' || budget < 256) {
    out = sliceUtf8Head(text, budget) + marker
  } else {
    const headBudget = Math.floor(budget * 0.65)
    const tailBudget = budget - headBudget
    out = sliceUtf8Head(text, headBudget) + marker + sliceUtf8Tail(text, tailBudget)
  }
  const keptBytes = utf8ByteLength(out)
  return { text: out, truncated: true, originalBytes, keptBytes, ...(digest ? { digest } : {}) }
}
