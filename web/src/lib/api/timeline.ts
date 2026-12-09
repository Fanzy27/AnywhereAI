/**
 * Session timeline: protocol `SessionEvent[]` -> the web `AgentEvent[]` that `TranscriptFolder` / `foldEvents` renders.
 * Uses the protocol projector (`createAgentEventProjector`, incremental) so streamed events fold identically to a full
 * re-projection, WITHOUT O(N²) array copying on every incoming event.
 *  - `seq` is kept on every projected event; the caller dedupes by raw `seq` (`Timeline.lastSeq`).
 *  - Sub-agent events (non-empty `agentPath`) are KEPT with their `agentPath`; `TranscriptFolder` groups them under the
 *    spawning tool row (`agent` nodes) and never lets them touch the root turn/state.
 *  - Native request/notice/retry metadata and EXPLICIT document receipts remain visible; observer-mirrored file edits
 *    carry their writer label (`agent:…`/`vault-files`) and are dropped from chat (docs history keeps them).
 */
import type { AgentEvent } from '../agentEvents'
import type { Protocol, SessionEvent } from './protocol'

/** Append in-place on a private buffer (O(1)), coalescing consecutive same-id text/thought deltas for storage compactness. */
function appendMutable(list: AgentEvent[], ev: AgentEvent): void {
  const n = list.length
  if (n > 0 && (ev.t === 'text.delta' || ev.t === 'thought.delta')) {
    const last = list[n - 1]!
    if (last.t === ev.t && last.id === ev.id) {
      const samePath = (last.agentPath?.length ?? 0) === (ev.agentPath?.length ?? 0)
        && (!last.agentPath || last.agentPath.every((p, i) => p === ev.agentPath?.[i]))
      if (samePath) {
        list[n - 1] = { ...last, text: last.text + ev.text, at: ev.at, ...(ev.seq !== undefined ? { seq: ev.seq } : {}) } as AgentEvent
        return
      }
    }
  }
  list.push(ev)
}

export class Timeline {
  private readonly proj: ReturnType<Protocol['createAgentEventProjector']>
  private readonly buf: AgentEvent[] = []
  private cachedSnapshot: AgentEvent[] = []
  private dirty = false
  lastSeq = 0
  /** Smallest seq held (for history paging). */
  firstSeq: number | null = null

  constructor(private readonly proto: Pick<Protocol, 'createAgentEventProjector'>) {
    this.proj = proto.createAgentEventProjector()
  }

  /** Frozen shallow snapshot of projected AgentEvents; allocates at most once per dirty batch (never per event). */
  get events(): AgentEvent[] {
    if (this.dirty) {
      this.cachedSnapshot = this.buf.slice()
      this.dirty = false
    }
    return this.cachedSnapshot
  }

  /**
   * Apply one raw durable event in O(1); returns the emitted `AgentEvent` deltas (empty when duplicate/older or elided)
   * so an incremental `TranscriptFolder` can apply ONLY those deltas without scanning prior events.
   */
  pushDelta(e: SessionEvent): AgentEvent[] {
    if (e.seq <= this.lastSeq) return []
    this.lastSeq = e.seq
    if (this.firstSeq === null) this.firstSeq = e.seq
    if (e.kind === 'doc_written') {
      const ev: AgentEvent = {
        t: 'doc.write',
        path: e.path,
        revision: e.revision,
        changesetId: e.changesetId,
        change: e.change,
        session: e.session,
        at: e.receivedAt,
        seq: e.seq,
      }
      appendMutable(this.buf, ev)
      this.dirty = true
      return [ev]
    }
    const raw = this.proj.push(e) as unknown as AgentEvent[]
    if (raw.length === 0) return []
    for (let i = 0; i < raw.length; i++) appendMutable(this.buf, raw[i]!)
    this.dirty = true
    return raw
  }

  /** Apply one raw event; false when it was a duplicate / older than the cursor. */
  push(e: SessionEvent): boolean {
    if (e.seq <= this.lastSeq) return false
    this.pushDelta(e)
    return true
  }

  pushAll(list: readonly SessionEvent[]): number {
    let n = 0
    for (let i = 0; i < list.length; i++) if (this.push(list[i]!)) n++
    return n
  }
}

/** Fresh projection of an ordered event list (snapshot / history prepend). Fast path skips sorting if already ascending. */
export function projectAll(proto: Pick<Protocol, 'createAgentEventProjector'>, list: readonly SessionEvent[]): Timeline {
  const t = new Timeline(proto)
  let sorted = true
  for (let i = 1; i < list.length; i++) {
    if (list[i]!.seq < list[i - 1]!.seq) { sorted = false; break }
  }
  const ordered = sorted ? list : [...list].sort((a, b) => a.seq - b.seq)
  t.pushAll(ordered)
  return t
}
