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

export interface DownloadTicket {
  principal: Principal
  resource: string
  exp: number
  remainingUses: number
}

/**
 * Short-lived, resource-bound download tickets for native browser / Electron / mobile downloads where custom
 * `Authorization` headers cannot be attached to an OS-managed download URL. Supports up to `maxUses` (default 3)
 * within the short TTL so browser/OS HEAD + Range probes succeed cleanly while keeping the bearer token out of URLs.
 */
export class DownloadTicketStore {
  private readonly map = new Map<string, DownloadTicket>()
  private readonly now: () => number
  constructor(now: () => number = Date.now) { this.now = now }
  issue(principal: Principal, resource: string, ttlMs = 60_000, maxUses = 3): { ticket: string; expiresInMs: number } {
    const ticket = 'dlk_' + newId('d')
    this.map.set(ticket, { principal, resource, exp: this.now() + ttlMs, remainingUses: Math.max(1, maxUses) })
    return { ticket, expiresInMs: ttlMs }
  }
  use(ticket: string, resource: string): DownloadTicket | undefined {
    const t = this.map.get(ticket)
    if (!t) return undefined
    if (t.exp < this.now() || t.resource !== resource || t.remainingUses <= 0) {
      this.map.delete(ticket)
      return undefined
    }
    t.remainingUses -= 1
    if (t.remainingUses <= 0) this.map.delete(ticket)
    return t
  }
  sweep(): number {
    const t = this.now(); let n = 0
    for (const [k, v] of this.map) if (v.exp < t || v.remainingUses <= 0) { this.map.delete(k); n++ }
    return n
  }
  get size(): number { return this.map.size }
}

