// Turn digests from dsh session events: the hook the design calls "patch #2/#3" exists without patching ds-bot
// (`session/event` with `turn/start`, `assistant/message`, `turn/end`; ds-bot's turns.js:828 uses the same ones).
// The hub endpoint that would receive them is not defined yet, so the sink is injected and defaults to none.

export interface SessionEventLike {
  type: string
  time?: number
  data?: unknown
}

export interface TurnDigest {
  sessionId: string
  turn: number
  endedAt: number
  /** Last assistant text of the turn (clipped), the raw material of `reply_summary`. */
  replyText: string
  toolCalls: number
  reason: string
}

export type TurnSink = (digest: TurnDigest) => void

const textOfContent = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text' ? String((block as { text?: unknown }).text ?? '') : '')).join('')
}

export class TurnCollector {
  private readonly sink: TurnSink
  private readonly maxChars: number
  private readonly open = new Map<string, { turn: number; text: string; tools: number }>()

  constructor(sink: TurnSink, maxChars = 4000) {
    this.sink = sink
    this.maxChars = maxChars
  }

  onEvent(sessionId: string, event: SessionEventLike): void {
    const data = (event.data ?? {}) as Record<string, unknown>
    if (event.type === 'turn/start') {
      this.open.set(sessionId, { turn: Number(data.turn ?? 0), text: '', tools: 0 })
    } else if (event.type === 'assistant/message') {
      const held = this.open.get(sessionId)
      const message = data.message as { content?: unknown } | undefined
      const text = textOfContent(message?.content)
      if (held !== undefined && text !== '') held.text = text
    } else if (event.type === 'tool/call') {
      const held = this.open.get(sessionId)
      if (held !== undefined) held.tools += 1
    } else if (event.type === 'turn/end') {
      const held = this.open.get(sessionId)
      this.open.delete(sessionId)
      if (held === undefined) return
      const reason = (data.reason as { kind?: unknown } | undefined)?.kind
      this.sink({
        sessionId,
        turn: held.turn,
        endedAt: event.time ?? Date.now(),
        replyText: held.text.slice(0, this.maxChars),
        toolCalls: held.tools,
        reason: typeof reason === 'string' ? reason : 'completed',
      })
    }
  }
}
