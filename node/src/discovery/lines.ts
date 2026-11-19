/** Tolerant JSONL reading: head + tail windows only, malformed lines counted and skipped. Own work. */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

export interface JsonlWindow { head: unknown[]; tail: unknown[]; skipped: number; size: number }

function readRange(fd: number, start: number, length: number): string {
  const buf = Buffer.alloc(length)
  const n = readSync(fd, buf, 0, length, start)
  return buf.subarray(0, n).toString('utf8')
}

function parseLines(text: string, dropFirst: boolean, dropLast: boolean, out: unknown[]): number {
  const lines = text.split('\n')
  if (dropFirst) lines.shift()
  if (dropLast) lines.pop()
  let skipped = 0
  for (const l of lines) {
    const t = l.trim()
    if (t === '') continue
    try { out.push(JSON.parse(t)) } catch { skipped++ }
  }
  return skipped
}

/** Read the first `headBytes` and the last `tailBytes` of a JSONL file (partial first/last lines of a window are dropped). */
export function readJsonlWindow(file: string, headBytes = 65_536, tailBytes = 65_536): JsonlWindow {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const head: unknown[] = []
    const tail: unknown[] = []
    if (size <= headBytes + tailBytes) {
      const skipped = parseLines(readRange(fd, 0, size), false, false, head)
      return { head, tail: [], skipped, size }
    }
    let skipped = parseLines(readRange(fd, 0, headBytes), false, true, head)
    skipped += parseLines(readRange(fd, size - tailBytes, tailBytes), true, false, tail)
    return { head, tail, skipped, size }
  } finally { closeSync(fd) }
}

export const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
export const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

/** Timestamp (ISO string or epoch s/ms) -> epoch ms. */
export function toMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? Math.round(v * 1000) : Math.round(v)
  if (typeof v === 'string') { const t = Date.parse(v); return Number.isNaN(t) ? undefined : t }
  return undefined
}

/** Text of a message content that is either a string or an array of blocks. Tool blocks are ignored. */
export function textOfContent(c: unknown): string {
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c.map((b) => (isObj(b) && (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text') ? str(b.text) ?? '' : '')).filter(Boolean).join('\n')
}

export const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`)
