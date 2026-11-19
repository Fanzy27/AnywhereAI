/**
 * Failure-counting rate limiter with lock-out (pairing / auth attempts, dev-standards §4.4).
 * `check(key)` throws E_RATE_LIMITED while locked; `fail(key)` records a failure; `ok(key)` clears. Also a global ceiling across all keys,
 * because per-IP limits are bypassable behind shared/spoofed addresses.
 */
import { ProtocolError } from '@anywhereai/protocol'

export interface RateLimitOpts { maxFailures: number; windowMs: number; lockMs: number; globalMaxFailures: number; now?: () => number }
interface Entry { fails: number[]; lockedUntil: number }

export class FailureLimiter {
  private readonly entries = new Map<string, Entry>()
  private globalFails: number[] = []
  private globalLockedUntil = 0
  private readonly now: () => number
  private readonly opts: RateLimitOpts
  constructor(opts: RateLimitOpts) { this.opts = opts; this.now = opts.now ?? Date.now }

  check(key: string): void {
    const t = this.now()
    if (this.globalLockedUntil > t) throw new ProtocolError('E_RATE_LIMITED', 'too many failed attempts', { retryAfterMs: this.globalLockedUntil - t })
    const e = this.entries.get(key)
    if (e && e.lockedUntil > t) throw new ProtocolError('E_RATE_LIMITED', 'too many failed attempts', { retryAfterMs: e.lockedUntil - t })
  }
  fail(key: string): void {
    const t = this.now()
    const e = this.entries.get(key) ?? { fails: [], lockedUntil: 0 }
    e.fails = e.fails.filter((x) => x > t - this.opts.windowMs)
    e.fails.push(t)
    if (e.fails.length >= this.opts.maxFailures) { e.lockedUntil = t + this.opts.lockMs; e.fails = [] }
    this.entries.set(key, e)
    this.globalFails = this.globalFails.filter((x) => x > t - this.opts.windowMs)
    this.globalFails.push(t)
    if (this.globalFails.length >= this.opts.globalMaxFailures) { this.globalLockedUntil = t + this.opts.lockMs; this.globalFails = [] }
    if (this.entries.size > 10_000) this.gc()
  }
  ok(key: string): void { this.entries.delete(key) }
  private gc(): void {
    const t = this.now()
    for (const [k, e] of this.entries) if (e.lockedUntil < t && e.fails.every((x) => x < t - this.opts.windowMs)) this.entries.delete(k)
  }
}

/** Plain request-rate limiter (sliding window per key) for REST endpoints. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>()
  private readonly max: number
  private readonly windowMs: number
  private readonly now: () => number
  constructor(max: number, windowMs: number, now: () => number = () => Date.now()) { this.max = max; this.windowMs = windowMs; this.now = now }
  hit(key: string): void {
    const t = this.now()
    const arr = (this.hits.get(key) ?? []).filter((x) => x > t - this.windowMs)
    if (arr.length >= this.max) {
      this.hits.set(key, arr)
      throw new ProtocolError('E_RATE_LIMITED', 'rate limit exceeded', { retryAfterMs: Math.max(1, (arr[0] ?? t) + this.windowMs - t) })
    }
    arr.push(t)
    this.hits.set(key, arr)
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.every((x) => x <= t - this.windowMs)) this.hits.delete(k)
  }
}
