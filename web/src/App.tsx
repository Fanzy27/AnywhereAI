import { Suspense, lazy, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useBreakpoint, useRoute, type PageId } from './lib/router'
import { phoneLargeTitle } from './shell/phone'
import { Shell } from './shell/Shell'
import { loadPage, prefetchPage, preloadAllPages, type PageProps } from './lib/pagePreload'
import { PageActiveProvider } from './lib/active'
import { onIdle } from './lib/cache'
import { usePrefs } from './kernel/prefs'
import { useT } from './lib/i18n'
import { Button, Toasts } from './ui'
import { PaneErrorBoundary } from './ui/PaneErrorBoundary'
import { useStore } from './lib/store'
import { subscribeKernelWorkerDrawer } from './kernel/workerRuns'
import {
  hasActiveTodayWidgets,
  refreshPluginsFromHub,
  resolveAdaptiveFallbackRoute,
  useHasActiveTodayWidgets,
  usePluginEnabled,
  useUiContributions,
} from './kernel/uiRegistry'
import { getHub, onHubChange } from './lib/api/hub'
import { clientStream } from './lib/api/clientStream'
import { subscribeDocQuickPreview } from './features/docs/docQuickPreview'
import { isNativeApp, kind } from './lib/native'
import { subscribePendingConnectCode } from './lib/api/join'
import { PendingMigrationHost } from './features/devices/PendingMigrationHost'

const FirstRun = lazy(() => import('./pages/settings/Onboarding'))
const MobileFirstRun = lazy(() => import('./pages/settings/MobileOnboarding').then((m) => ({ default: m.MobileOnboarding })))
const KernelWorkerRunsDrawer = lazy(() => import('./features/kernel/KernelWorkerRunsDrawer').then((m) => ({ default: m.KernelWorkerRunsDrawer })))
const DocQuickPreviewSheet = lazy(() => import('./features/docs/DocQuickPreviewSheet').then((m) => ({ default: m.DocQuickPreviewSheet })))

function KernelWorkerRunsDrawerHost({ go }: { go: PageProps['go'] }) {
  const [mounted, setMounted] = useState(false)
  useEffect(() => subscribeKernelWorkerDrawer((target) => {
    if (target) setMounted(true)
  }), [])
  if (!mounted) return null
  return (
    <Suspense fallback={null}>
      <KernelWorkerRunsDrawer go={go} />
    </Suspense>
  )
}

function DocQuickPreviewHost({ go }: { go: PageProps['go'] }) {
  const docsEnabled = usePluginEnabled('anywhere.docs')
  const [mounted, setMounted] = useState(false)
  useEffect(() => subscribeDocQuickPreview((st) => {
    if (st.stack.length > 0) setMounted(true)
  }), [])
  if (!mounted || !docsEnabled) return null
  return (
    <Suspense fallback={null}>
      <DocQuickPreviewSheet go={go} />
    </Suspense>
  )
}

function OnboardingToasts() {
  const { toasts, dismissToast } = useStore()
  return <Toasts items={toasts} onDismiss={dismissToast} />
}

export type { PageProps }

/* ---------------- keep-alive ----------------
 * Every page stays mounted and is hidden with `content-visibility: hidden` + `visibility: hidden` (not `display:none`):
 * the DOM stays alive, so local component state survives, and because each slot is its own scroll container the scroll
 * position comes back untouched. KEEP_ALIVE is the number of routable pages (8): nothing is ever evicted, so switching
 * back never re-mounts a page or refetches its data — the DSH behaviour, and the reason switching is instant.
 *
 * A hidden page can still run effects; `PageActiveProvider` tells each page whether it is the visible one, so pages
 * that own global keys can skip their listeners (see lib/active.tsx).
 */
const KEEP_ALIVE = 10

interface Slot { page: PageId; param?: string; query?: string; key: number; visited: number }

export function App() {
  const prefs = usePrefs()
  const t = useT()
  const bp = useBreakpoint()
  const [setupPaused, setSetupPaused] = useState(false)
  const [route, go] = useRoute()
  const uiContrib = useUiContributions()
  const hasToday = hasActiveTodayWidgets(uiContrib)
  const tick = useRef(0)
  // Bare root launch defaults to 'chat' everywhere (desktop, tablet, and phone Scheme A "direct").
  // Phone Scheme C ("roster") redirects bare root launch to 'today' ONLY when Today widgets are active.
  const bareLaunchRef = useRef(typeof window !== 'undefined' && (!window.location.hash || window.location.hash === '#' || window.location.hash === '#/'))
  const appliedPhoneLandingRef = useRef(false)
  useEffect(() => {
    if (appliedPhoneLandingRef.current) return
    if (!prefs.onboardingDone) return
    if (bp !== 'phone' || prefs.mobileLayoutStyle !== 'roster') return
    if (!bareLaunchRef.current || route.page !== 'chat' || route.param) return
    // Wait for Hub plugin manifest to load on live cold-boot so we never flicker to `#/today` then bounce back to `#/chat`.
    if (getHub() && !uiContrib.loadedFromHub) return
    appliedPhoneLandingRef.current = true
    if (hasToday) {
      go('today', undefined, { replace: true })
    }
  }, [bp, prefs.onboardingDone, prefs.mobileLayoutStyle, route.page, route.param, hasToday, uiContrib.loadedFromHub, go])

  // Adaptive collapse redirect: smoothly redirect disabled/empty plugin surfaces (e.g. empty #/today, disabled #/docs, or disabled #/p/:slug/...) to #/chat.
  useEffect(() => {
    const fallback = resolveAdaptiveFallbackRoute(route.page, uiContrib, route.param)
    if (fallback && fallback !== route.page) {
      go(fallback, undefined, { replace: true })
    }
  }, [route.page, route.param, uiContrib, go])
  const [slots, setSlots] = useState<Slot[]>(() => [{ page: route.page, param: route.param, query: route.query, key: 0, visited: ++tick.current }])
  const lastParamByPageRef = useRef<Partial<Record<PageId, string>>>({})
  lastParamByPageRef.current[route.page] = route.param

  // Top-level navigation returns to the last active Chat route (e.g. `#/chat/<sessionId>`) instead of resetting to `#/chat`.
  // Exception: in phone Scheme C ("roster"), tapping the Keepers tab always lands on the clean roster list root.
  const goNav = useCallback((target: PageId) => {
    if (target === 'chat') {
      if (bp === 'phone' && prefs.mobileLayoutStyle === 'roster') {
        go('chat')
        return
      }
      const remembered = lastParamByPageRef.current.chat
      if (remembered) {
        go('chat', remembered)
        return
      }
    }
    go(target)
  }, [go, bp, prefs.mobileLayoutStyle])

  // Sync active plugin registry & UI contributions on boot, Hub change, and live SSE `plugins_changed` events.
  useEffect(() => {
    void refreshPluginsFromHub()
    const offHub = onHubChange(() => { void refreshPluginsFromHub({ force: true }) })
    const offPlugins = clientStream().subscribePlugins(() => { void refreshPluginsFromHub({ force: true }) })
    return () => {
      offHub()
      offPlugins()
    }
  }, [])

  // Confirm clean UI boot immediately on top-level mount (including onboarding screens) so a freshly
  // applied desktop Web UI hot-update cancels its 15s rollback watchdog even before Shell mounts.
  useEffect(() => {
    if (typeof window !== 'undefined') {
      void window.aaUpdater?.confirmWebBundle?.().catch(() => undefined)
    }
  }, [])

  // React to connect deep links consumed centrally by StoreProvider (avoid double-consuming one-shot native launch URLs).
  useEffect(() => {
    return subscribePendingConnectCode(() => {
      setSetupPaused(false)
      if (prefs.onboardingDone) go('settings', 'server')
    })
  }, [prefs.onboardingDone, go])

  // Reconcile the slot list with the route: reuse the page's slot (keeping its state), else mount a new one, then evict.
  useEffect(() => {
    setSlots((prev) => {
      const cur = prev.find((s) => s.page === route.page)
      const now = ++tick.current
      // A param change (docs/<path>, chat/<id>) is a navigation inside the same page: keep the slot, hand it the new param.
      let next = cur
        ? prev.map((s) => (s === cur ? { ...s, param: route.param, query: route.query, visited: now } : s))
        : [...prev, { page: route.page, param: route.param, query: route.query, key: now, visited: now }]
      if (next.length > KEEP_ALIVE) {
        const drop = [...next].filter((s) => s.page !== route.page).sort((a, b) => a.visited - b.visited).slice(0, next.length - KEEP_ALIVE)
        const gone = new Set(drop.map((s) => s.key))
        next = next.filter((s) => !gone.has(s.key))
      }
      return next
    })
  }, [route.page, route.param, route.query])

  // Chunk prefetch: on desktop fetch all page chunks right after first paint so tab switches are instant;
  // on mobile/Capacitor or save-data connections, stagger into idle slices so WebView startup & first paint stay responsive.
  useEffect(() => {
    let stop: (() => void) | undefined
    let stopRest: (() => void) | undefined
    let cancelled = false
    const conn = typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: { saveData?: boolean } }).connection : undefined
    const isMobileRuntime = kind() === 'capacitor' || (typeof window !== 'undefined' && !isNativeApp() && window.innerWidth < 720) || Boolean(conn?.saveData)
    const frame = requestAnimationFrame(() => {
      if (cancelled) return
      if (isMobileRuntime) {
        stop = onIdle(() => {
          if (cancelled) return
          for (const id of ['chat', 'inbox', 'today', 'docs'] as const) prefetchPage(id)
          stopRest = onIdle(() => {
            if (!cancelled) preloadAllPages()
          }, 4000)
        }, 1200)
      } else {
        preloadAllPages()
        stop = onIdle(preloadAllPages, 3000)
      }
    })
    return () => { cancelled = true; cancelAnimationFrame(frame); stop?.(); stopRest?.() }
  }, [])   // once

  if (!prefs.onboardingDone) {
    const phoneShell = typeof window !== 'undefined' && (Boolean(window.Capacitor?.isNativePlatform?.()) || (typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) && !window.aaNative))
    if (phoneShell) return <><Suspense fallback={<div className="first-run-paused" aria-busy="true">AnywhereAI</div>}><MobileFirstRun go={go} /></Suspense><OnboardingToasts /></>
    if (setupPaused) return <div className="first-run-paused"><h1>{t('first.paused')}</h1><p>{t('first.paused.sub')}</p><Button variant="primary" onClick={() => setSetupPaused(false)}>{t('first.continue')}</Button></div>
    return <><Suspense fallback={<div className="first-run-paused" aria-busy="true">AnywhereAI</div>}><FirstRun go={go} onPause={() => setSetupPaused(true)} /></Suspense><PendingMigrationHost /><OnboardingToasts /></>
  }
  return (
    <PaneErrorBoundary
      resetKey={`${route.page}:${route.param ?? ''}`}
      title={t('common.errorBoundary.title')}
      body={t('common.errorBoundary.body')}
      retryLabel={t('common.retry')}
      homeLabel={t('common.errorBoundary.goHome')}
      onGoHome={() => go(hasToday ? 'today' : 'chat')}
      copyLabel={t('common.errorBoundary.copySummary')}
      copiedLabel={t('common.errorBoundary.copied')}
    >
      <Shell page={route.page} param={route.param} query={route.query} go={go} onSelectPage={goNav}>
        {slots.map((slot) => (
          <PageSlot key={slot.key} slot={slot} active={slot.page === route.page} routeParam={route.param} routeQuery={route.query} go={go} />
        ))}
      </Shell>
      <PendingMigrationHost />
      <KernelWorkerRunsDrawerHost go={go} />
      <DocQuickPreviewHost go={go} />
    </PaneErrorBoundary>
  )
}

interface PageSlotProps { slot: Slot; active: boolean; routeParam?: string; routeQuery?: string; go: PageProps['go'] }

/**
 * A route change only re-renders the two slots it concerns (the one leaving, the one entering). Without this, every
 * navigation re-rendered all kept-alive page trees — the second half of the switch latency.
 */
function pageSlotEqual(a: PageSlotProps, b: PageSlotProps): boolean {
  return a.active === b.active && a.routeParam === b.routeParam && a.routeQuery === b.routeQuery && a.go === b.go &&
    a.slot.page === b.slot.page && a.slot.key === b.slot.key && a.slot.param === b.slot.param && a.slot.query === b.slot.query
}

const PageSlot = memo(function PageSlot({ slot, active, routeParam, routeQuery, go }: PageSlotProps) {
  const Page = loadPage(slot.page)
  const ref = useRef<HTMLDivElement>(null)
  const t = useT()
  const hasToday = useHasActiveTodayWidgets()
  // Phone: iOS large title above the page (the shell's small centred title fades in once this scrolls away).
  const largeTitle = useBreakpoint() === 'phone' ? phoneLargeTitle(slot.page, active ? routeParam : slot.param) : null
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
        {largeTitle && <h1 className="phone-large-title">{t(largeTitle)}</h1>}
        <Suspense fallback={<SlotFallback />}>
          <PaneErrorBoundary
            resetKey={`${slot.page}:${active ? routeParam ?? '' : slot.param ?? ''}`}
            title={t('common.errorBoundary.title')}
            body={t('common.errorBoundary.body')}
            retryLabel={t('common.retry')}
            homeLabel={t('common.errorBoundary.goHome')}
            onGoHome={() => go(hasToday ? 'today' : 'chat')}
            copyLabel={t('common.errorBoundary.copySummary')}
            copiedLabel={t('common.errorBoundary.copied')}
          >
            <Page param={active ? routeParam : slot.param} query={active ? routeQuery : slot.query} go={go} />
          </PaneErrorBoundary>
        </Suspense>
      </PageActiveProvider>
    </div>
  )
}, pageSlotEqual)

/** Cold visit only (chunk not downloaded yet): no skeleton theatre — the strip and sidebar are already painted. */
const SlotFallback = (): ReactNode => <div className="page page-cold" aria-busy="true" />
