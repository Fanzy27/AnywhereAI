/**
 * Chief wake-up feed (v1.3 §6.4, super-agent-tools §3.7 #4). Own work.
 * Sources: digest `turn_done` (carries the turn's reply summary), task review/failed, device offline/online, approval waiting (session enters waiting_user),
 * agent stuck (running session silent for AA_CHIEF_STUCK_MIN). A bounded in-memory ring keeps the last events so a reconnecting consumer resumes by id
 * (`Last-Event-ID` / `?after=`); a slow SSE consumer is cut (it reconnects with its last id) exactly like the session streams. Single instance (like Fanout).
 */
import type { ChiefEvent, ChiefEventKind, JsonValue } from '@anywhereai/protocol'

export interface ChiefEventSink { write(ev: ChiefEvent): void; backlog(): number; close(reason: string): void }
export type EmitInput = { kind: ChiefEventKind; summary: string; sessionId?: string; deviceId?: string; taskId?: string; replySummary?: string; details?: Record<string, JsonValue>; at?: number }

export class ChiefEvents {
  private readonly ring: ChiefEvent[] = []
  private nextId = 1
  private readonly subs = new Set<{ sink: ChiefEventSink; closed: boolean }>()
  private readonly ringSize: number
  private readonly maxBacklog: number
  private readonly now: () => number
  private sink: ((ev: ChiefEvent) => void) | undefined
  readonly stats = { emitted: 0, slowConsumers: 0 }

  setSink(fn: (ev: ChiefEvent) => void): void { this.sink = fn }

  constructor(o: { ringSize?: number; maxBacklog?: number; now?: () => number } = {}) { this.ringSize = o.ringSize ?? 500; this.maxBacklog = o.maxBacklog ?? 262_144; this.now = o.now ?? Date.now }

  get subscribers(): number { return this.subs.size }
  get lastId(): number { return this.nextId - 1 }

  emit(e: EmitInput): ChiefEvent {
    const ev: ChiefEvent = { ...e, id: this.nextId++, at: e.at ?? this.now() }
    this.ring.push(ev)
    if (this.ring.length > this.ringSize) this.ring.shift()
    this.stats.emitted++
    try { this.sink?.(ev) } catch { /* queue failures never break the event ring */ }
    for (const s of [...this.subs]) this.send(s, ev)
    return ev
  }
  private send(s: { sink: ChiefEventSink; closed: boolean }, ev: ChiefEvent): void {
    if (s.closed) return
    try { s.sink.write(ev) } catch { return this.drop(s, 'sink_error') }
    if (s.sink.backlog() > this.maxBacklog) { this.stats.slowConsumers++; this.drop(s, 'slow_consumer') }
  }
  private drop(s: { sink: ChiefEventSink; closed: boolean }, reason: string): void {
    if (s.closed) return
    s.closed = true; this.subs.delete(s)
    try { s.sink.close(reason) } catch { /* transport gone */ }
  }

  /** Events with id > `after` still in the ring; `gap` = the consumer's cursor is older than the oldest retained event (something was missed). */
  since(after: number, kinds?: ReadonlySet<ChiefEventKind>, limit = 200): { events: ChiefEvent[]; gap: boolean; lastId: number } {
    const first = this.ring[0]?.id
    const gap = first !== undefined && after + 1 < first
    const events = this.ring.filter((e) => e.id > after && (!kinds || kinds.has(e.kind))).slice(0, limit)
    return { events, gap, lastId: this.lastId }
  }

  /** Replay from `after` then go live, atomically (single-threaded: no emit can interleave between the replay and the subscribe). */
  subscribe(sink: ChiefEventSink, after: number | undefined, kinds?: ReadonlySet<ChiefEventKind>): { gap: boolean; unsubscribe(): void } {
    const rep = after === undefined ? { events: [] as ChiefEvent[], gap: false } : this.since(after, kinds, this.ringSize)
    const sub = { sink: kinds ? { write: (e: ChiefEvent) => { if (kinds.has(e.kind)) sink.write(e) }, backlog: () => sink.backlog(), close: (r: string) => sink.close(r) } : sink, closed: false }
    for (const e of rep.events) this.send(sub, e)
    if (!sub.closed) this.subs.add(sub)
    return { gap: rep.gap, unsubscribe: () => { sub.closed = true; this.subs.delete(sub) } }
  }

  closeAll(reason: string): void { for (const s of [...this.subs]) this.drop(s, reason) }
}
