/**
 * Kernel in-process coalesced event bus.
 *
 * `inboxBus`: signals that the user's approval / attention surface changed (confirmation, candidate, proposal,
 * acceptance, calendar conflict created or decided). The HTTP SSE layer subscribes once and republishes a
 * payload-free `inbox_changed` frame; emits are coalesced (40 ms) and never throw.
 */
type Listener = () => void

export interface CoalescedSignalBus {
  emit(): void
  subscribe(fn: Listener): () => void
}

export function createCoalescedBus(coalesceMs = 40): CoalescedSignalBus {
  const listeners = new Set<Listener>()
  let timer: ReturnType<typeof setTimeout> | null = null
  return {
    emit(): void {
      if (timer !== null || listeners.size === 0) return
      timer = setTimeout(() => {
        timer = null
        for (const fn of [...listeners]) {
          try {
            fn()
          } catch {
            /* one bad listener must not break the others */
          }
        }
      }, coalesceMs)
      timer.unref?.()
    },
    subscribe(fn: Listener): () => void {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
  }
}

/** Shared signal emitted whenever inbox/attention items change across kernel or plugin domains. */
export const inboxBus: CoalescedSignalBus = createCoalescedBus(40)
