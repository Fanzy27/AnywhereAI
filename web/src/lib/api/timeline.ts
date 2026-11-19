/**
 * Session timeline: protocol `SessionEvent[]` -> the web `AgentEvent[]` that `foldEvents` (lib/agentEvents.ts) renders.
 * Uses the protocol projector (`toAgentEvents` logic, incremental) so streamed events fold exactly like a full re-projection.
 *  - `seq` is kept on every projected event; the caller dedupes by raw `seq` (`Timeline.lastSeq`).
 *  - Sub-agent events (non-empty `agentPath`) are projected by the protocol but NOT shown yet: the v1 fold has no lane model.
 *  - AgentEvent v2 kinds the fold does not know (agent.link, task.*, input.state, retry, info, notice, session.state) are ignored by it.
 */
import type { AgentEvent } from '../agentEvents'
import { appendEvent } from '../agentEvents'
import type { Protocol, SessionEvent } from './protocol'

export class Timeline {
  private readonly proj: ReturnType<Protocol['createAgentEventProjector']>
  events: AgentEvent[] = []
  lastSeq = 0
  /** Smallest seq held (for history paging). */
  firstSeq: number | null = null
  constructor(private readonly proto: Pick<Protocol, 'createAgentEventProjector'>) { this.proj = proto.createAgentEventProjector() }

  /** Apply one raw event; false when it was a duplicate / older than the cursor. */
  push(e: SessionEvent): boolean {
    if (e.seq <= this.lastSeq) return false
    this.lastSeq = e.seq
    if (this.firstSeq === null) this.firstSeq = e.seq
    for (const a of this.proj.push(e)) if (!a.agentPath || a.agentPath.length === 0) this.events = appendEvent(this.events, a as unknown as AgentEvent)
    return true
  }
  pushAll(list: readonly SessionEvent[]): number { let n = 0; for (const e of list) if (this.push(e)) n++; return n }
}

/** Fresh projection of an ordered event list (snapshot / history prepend). */
export function projectAll(proto: Pick<Protocol, 'createAgentEventProjector'>, list: readonly SessionEvent[]): Timeline {
  const t = new Timeline(proto); t.pushAll([...list].sort((a, b) => a.seq - b.seq)); return t
}
