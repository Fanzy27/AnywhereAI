/**
 * Tiny in-process signal: "the user's approval inbox changed" (candidate / proposal / acceptance created or decided).
 *
 * Why: these rows are written by the extraction worker, the Super Agent's MCP tools and the decision routes, none of which
 * touch a session timeline, so nothing reached the shell's global SSE mux and the web client only noticed on its 30 s poll.
 * The HTTP layer subscribes once and republishes one payload-free `inbox_changed` frame; clients refetch on it.
 * Emits are coalesced (a worker window can insert many candidates in a row) and never throw.
 */
type Listener = () => void

const listeners = new Set<Listener>()
let timer: ReturnType<typeof setTimeout> | null = null
const COALESCE_MS = 40

export const inboxBus = {
  /** Mark the inbox as changed. Cheap and safe to call after any write; listeners run once per burst. */
  emit(): void {
    if (timer !== null || listeners.size === 0) return
    timer = setTimeout(() => {
      timer = null
      for (const fn of [...listeners]) { try { fn() } catch { /* one bad listener must not break the others */ } }
    }, COALESCE_MS)
    timer.unref?.()
  },
  subscribe(fn: Listener): () => void {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  },
}
