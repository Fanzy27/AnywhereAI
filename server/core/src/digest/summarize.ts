/**
 * Digest text helpers and the pluggable summariser (super-agent-tools §3.5). Own work.
 * Default = deterministic truncation, no network. An LLM-backed `Summarizer` is a later step (the interface is the seam); `SummaryWorker` makes any
 * implementation safe: a throwing / slow / oversized summariser falls back to truncation and flags the digest `degraded`, never blocking a turn.
 */

export interface Summarizer {
  /** Return a summary of `text` of at most `maxChars` characters. May be async. Must not have side effects on the session. */
  summarize(text: string, maxChars: number): string | Promise<string>
}

/** Slice without splitting a surrogate pair. */
export function safeSlice(s: string, start: number, end?: number): string {
  let a = start, b = end ?? s.length
  if (a > 0 && a < s.length && isLow(s.charCodeAt(a))) a++
  if (b > 0 && b < s.length && isLow(s.charCodeAt(b))) b--
  return a >= b ? '' : s.slice(a, b)
}
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff

/** Collapse whitespace runs and truncate to `max` characters with an ellipsis. */
export function truncateText(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length <= max ? t : safeSlice(t, 0, Math.max(0, max - 1)) + '…'
}

/** Keep the first and last part of an over-long text (`…` in between): `tailShare` of the budget goes to the tail. */
export function headTail(s: string, max: number, tailShare = 0.25): { text: string; truncated: boolean } {
  if (s.length <= max) return { text: s, truncated: false }
  const tail = Math.max(0, Math.floor((max - 1) * tailShare))
  const head = Math.max(0, max - 1 - tail)
  return { text: safeSlice(s, 0, head) + '…' + safeSlice(s, s.length - tail), truncated: true }
}

export const truncateSummarizer: Summarizer = { summarize: (text, max) => truncateText(text, max) }

export interface SummaryResult { text: string; degraded: boolean }

export class SummaryWorker {
  private readonly inner: Summarizer
  private readonly timeoutMs: number
  constructor(inner: Summarizer = truncateSummarizer, timeoutMs = 5_000) { this.inner = inner; this.timeoutMs = timeoutMs }

  /** Short text is used as is (no cost); long text goes through the summariser; any failure => truncation + `degraded`. */
  async run(text: string, maxChars: number): Promise<SummaryResult> {
    const flat = text.replace(/\s+/g, ' ').trim()
    if (flat.length <= maxChars) return { text: flat, degraded: false }
    try {
      const out = await Promise.race([
        Promise.resolve(this.inner.summarize(flat, maxChars)),
        new Promise<never>((_, rej) => { const t = setTimeout(() => rej(new Error('summariser timeout')), this.timeoutMs); t.unref?.() }),
      ])
      if (typeof out !== 'string' || out.trim() === '') throw new Error('summariser returned no text')
      return { text: truncateText(out, maxChars), degraded: false }
    } catch {
      return { text: truncateText(flat, maxChars), degraded: true }
    }
  }
}
