/** Size limits enforced at the codec boundary (dev-standards §4.4: input size caps). Own work. */
export const LIMITS = {
  /** One WebSocket text frame, UTF-8 bytes. Larger => E_PAYLOAD_TOO_LARGE, connection stays usable. */
  maxFrameBytes: 1_048_576,
  /** Events accepted in one `core.events.append` batch. */
  maxBatchEvents: 500,
  /** Events returned by one recovery / history page. */
  maxPageEvents: 500,
  /** Default history page size. */
  defaultPageEvents: 100,
  /** Digest field caps (super-agent-tools §3.5). */
  digest: { queryText: 400, replyText: 4_000, querySummary: 120, replySummary: 300, rollingSummary: 600 },
  /**
   * One free-text value of a question answer (`POST /sessions/:id/answers` `answers[k]`, `node.session.answer`), UTF-8 bytes.
   * Explicit constant (was derived from the digest reply cap x10); the numeric value is unchanged so existing clients keep working.
   */
  answerValueMaxBytes: 40_000,
  /** Super-agent (Chief) tool surface (super-agent-tools §3.7/§4/§7). */
  chief: {
    /** Per-turn board injected into the Chief's context, in characters. */
    boardChars: 2_500,
    /** Default byte budget of one tool result (design: <= 8 KB). */
    toolResultBytes: 8_192,
  },
  /** Longest method name. */
  maxMethodLength: 64,
} as const

/** UTF-8 byte length without Node/DOM APIs (the package is isomorphic). */
export function utf8ByteLength(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) { n += 4; i++ } else n += 3
    } else n += 3
  }
  return n
}
