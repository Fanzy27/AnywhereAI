/** Reconnect backoff with full jitter (own work). delay = random(0, min(cap, base * 2^attempt)), floored at `minMs`. */
export interface BackoffOptions { baseMs?: number; capMs?: number; minMs?: number; random?: () => number }
export function backoffDelay(attempt: number, o: BackoffOptions = {}): number {
  const base = o.baseMs ?? 500, cap = o.capMs ?? 30_000, min = o.minMs ?? 100
  const ceil = Math.min(cap, base * 2 ** Math.min(attempt, 20))
  return Math.max(min, Math.floor((o.random ?? Math.random)() * ceil))
}
