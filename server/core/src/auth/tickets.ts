/** One-shot, short-lived SSE stream tickets (browsers' EventSource cannot set headers). In memory by design: a restart invalidates them. Own work. */
import type { Principal } from './service.ts'
import { newId } from '../util/ids.ts'

export interface Ticket { principal: Principal; sessionId: string; exp: number }

export class TicketStore {
  private readonly map = new Map<string, Ticket>()
  private readonly now: () => number
  constructor(now: () => number = Date.now) { this.now = now }
  issue(principal: Principal, sessionId: string, ttlMs = 30_000): { ticket: string; expiresInMs: number } {
    const ticket = 'stk_' + newId('t')
    this.map.set(ticket, { principal, sessionId, exp: this.now() + ttlMs })
    return { ticket, expiresInMs: ttlMs }
  }
  /** Single use: the ticket is removed whether or not it is valid for this session. */
  consume(ticket: string, sessionId: string): Ticket | undefined {
    const t = this.map.get(ticket)
    this.map.delete(ticket)
    return t && t.exp >= this.now() && t.sessionId === sessionId ? t : undefined
  }
  /** Drop expired tickets; returns how many. */
  sweep(): number {
    const t = this.now(); let n = 0
    for (const [k, v] of this.map) if (v.exp < t) { this.map.delete(k); n++ }
    return n
  }
  get size(): number { return this.map.size }
}
