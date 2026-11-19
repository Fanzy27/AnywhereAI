/** Per-session draft factory: envelope + `source` (streamId, counter) so replays after a reconnect de-duplicate. Own work. */
import { randomUUID } from 'node:crypto'
import type { SessionEventDraft } from '@anywhereai/protocol'

export interface DraftBody { kind: string; [k: string]: unknown }

export class DraftEmitter {
  /** New stream id per process run: a resumed engine session restarts its own counters (OAR does the same). */
  readonly streamId: string = randomUUID().slice(0, 8)
  readonly sessionId: string
  private seq = 0
  private readonly listeners = new Set<(d: SessionEventDraft) => void>()
  private readonly now: () => number
  constructor(sessionId: string, now: () => number = Date.now) {
    this.sessionId = sessionId
    this.now = now
  }

  onEvent(cb: (d: SessionEventDraft) => void): () => void {
    this.listeners.add(cb)
    return () => { this.listeners.delete(cb) }
  }

  emit(body: DraftBody, agentPath: readonly string[] = []): SessionEventDraft {
    const draft = {
      ...body, sessionId: this.sessionId, agentPath: [...agentPath], receivedAt: this.now(),
      source: { streamId: this.streamId, seq: this.seq++, index: 0 },
    } as unknown as SessionEventDraft
    for (const l of [...this.listeners]) {
      try { l(draft) } catch { /* a bad listener must not break the engine pump */ }
    }
    return draft
  }
}
