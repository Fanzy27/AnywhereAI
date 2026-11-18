import { Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useRoute, useHistoryNav, type PageId } from './lib/router'
import { Shell } from './shell/Shell'
import { loadPage, prefetchPage, PREFETCH_ORDER, type PageProps } from './lib/pagePreload'
import { PageActiveProvider } from './lib/active'
import { onIdle } from './lib/cache'

export type { PageProps }

/* ---------------- keep-alive ----------------
 * Visited pages stay mounted and are hidden with `content-visibility: hidden` + `visibility: hidden` (not `display:none`):
 * the DOM stays alive, so local component state survives, and because each slot is its own scroll container the scroll
 * position comes back untouched. At most KEEP_ALIVE heavy slots are retained, LRU by last visit — the next page to go is
 * the least recently seen one, never the current one.
 *
 * A hidden page can still run effects; `PageActiveProvider` tells each page whether it is the visible one, so pages
 * that own global keys can skip their listeners (see lib/active.tsx).
 */
const KEEP_ALIVE = 5

interface Slot { page: PageId; param?: string; key: number; visited: number }

export function App() {
  const [route, go] = useRoute()
  const nav = useHistoryNav()
  const tick = useRef(0)
  const [slots, setSlots] = useState<Slot[]>(() => [{ page: route.page, param: route.param, key: 0, visited: ++tick.current }])

  // Reconcile the slot list with the route: reuse the page's slot (keeping its state), else mount a new one, then evict.
  useEffect(() => {
    setSlots((prev) => {
      const cur = prev.find((s) => s.page === route.page)
      const now = ++tick.current
      // A param change (docs/<path>, chat/<id>) is a navigation inside the same page: keep the slot, hand it the new param.
      let next = cur
        ? prev.map((s) => (s === cur ? { ...s, param: route.param, visited: now } : s))
        : [...prev, { page: route.page, param: route.param, key: now, visited: now }]
      if (next.length > KEEP_ALIVE) {
        const drop = [...next].filter((s) => s.page !== route.page).sort((a, b) => a.visited - b.visited).slice(0, next.length - KEEP_ALIVE)
        const gone = new Set(drop.map((s) => s.key))
        next = next.filter((s) => !gone.has(s.key))
      }
      return next
    })
  }, [route.page, route.param])

  // Chunk prefetch: warm the rest of the nav once the first page is on screen (idle only; never competes with the page).
  useEffect(() => {
    const queue = PREFETCH_ORDER.filter((id) => id !== route.page)
    let stop: (() => void) | undefined
    let i = 0
    const step = () => {
      const id = queue[i++]
      if (!id) return
      prefetchPage(id)
      stop = onIdle(step, 2000)
    }
    stop = onIdle(step, 1200)
    return () => stop?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])   // once

  return (
    <Shell page={route.page} go={go} nav={nav}>
      {slots.map((slot) => (
        <PageSlot key={slot.key} slot={slot} active={slot.page === route.page} routeParam={route.param} go={go} />
      ))}
    </Shell>
  )
}

function PageSlot({ slot, active, routeParam, go }: { slot: Slot; active: boolean; routeParam?: string; go: PageProps['go'] }) {
  const Page = loadPage(slot.page)
  const ref = useRef<HTMLDivElement>(null)
  // Last scroll offset seen while this slot was visible. Recorded from `onScroll` only: by the time a deactivating
  // layout effect runs, the DOM already carries data-active="off" (position:absolute + content-visibility:hidden)
  // and reading scrollTop would return 0 and wipe the very value we want to keep.
  const scrolled = useRef(0)

  useLayoutEffect(() => {
    if (!active) return
    const el = ref.current
    if (!el) return
    if (scrolled.current) el.scrollTop = scrolled.current
    // Restoring can be clamped if the slot was not laid out yet (chunk still loading): retry once after paint.
    const raf = requestAnimationFrame(() => { if (el.isConnected && el.scrollTop !== scrolled.current) el.scrollTop = scrolled.current })
    return () => cancelAnimationFrame(raf)
  }, [active])

  return (
    <div
      ref={ref}
      className="page-slot"
      data-page={slot.page}
      data-active={active ? 'on' : 'off'}
      aria-hidden={!active || undefined}
      // Keeping a hidden slot out of the tab order and out of AT: it is still in the DOM for state, not for the user.
      inert={!active}
      onScroll={(e) => { if (active) scrolled.current = e.currentTarget.scrollTop }}
    >
      <PageActiveProvider value={active}>
        <Suspense fallback={<SlotFallback />}>
          <Page param={active ? routeParam : slot.param} go={go} />
        </Suspense>
      </PageActiveProvider>
    </div>
  )
}

/** Cold visit only (chunk not downloaded yet): no skeleton theatre — the strip and sidebar are already painted. */
const SlotFallback = (): ReactNode => <div className="page page-cold" aria-busy="true" />
