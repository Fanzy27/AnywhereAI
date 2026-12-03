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
  /** Digest field caps (super-agent-tools §3.5; expanded for rich drill-down & lossless compression). */
  digest: { queryText: 4_000, replyText: 16_000, querySummary: 400, replySummary: 1_000, rollingSummary: 1_500 },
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
    /** Byte budget for file-like session drill-down tools (session_outline / session_read / session_grep / agent_transcript). */
    drilldownResultBytes: 32_768,
  },
  /** Information-source extraction pipeline (docs/backend/source-extraction-pipeline.md). */
  extract: {
    /** candidates one window may produce */
    maxCandidatesPerWindow: 20,
    /** candidates accepted by one `candidate_write` call */
    maxDraftsPerCall: 20,
    /** characters of one source event put into the prompt (supports long meeting transcripts/notes) */
    eventChars: 12_000,
    /** characters of the whole window packet */
    packetChars: 48_000,
    /** window closing rules (matches information-sources §健康监控 defaults) */
    idleMinutes: 10,
    maxEventsPerWindow: 50,
    /** candidates kept pending per source before new ones are deferred */
    maxOpenCandidates: 500,
  },
  /** Longest method name. */
  maxMethodLength: 64,
} as const

/** Attachment size and count limits enforced across protocol, Core upload, and Web/Mobile UI. */
export const ATTACHMENT_LIMITS = {
  maxBytes: 100 * 1024 * 1024,
  maxImageBytes: 10 * 1024 * 1024,
  maxPasteBytes: 2 * 1024 * 1024,
  maxCount: 20,
} as const

/** Unified Hub attachment retention bounds (days; `null` = keep forever). */
export const ATTACHMENT_RETENTION_LIMITS = {
  defaultDays: 3,
  minDays: 1,
  maxDays: 3_650,
  presets: [1, 3, 7, 30] as const,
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
