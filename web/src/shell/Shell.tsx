import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, type LucideIcon } from 'lucide-react'
import { CalendarDays, ChevronLeft, Ellipsis, FileText, Inbox, MessageCircle, Search, Settings, Radio } from '../ui/icons'
import { PAGES, useBreakpoint, useHistoryNav, type PageId } from '../lib/router'
import { prefetchPage } from '../lib/pagePreload'
import { useStore } from '../lib/store'
import { hubClient, useDemoMode, useLiveMode } from '../lib/api'
import { usePendingNotifications } from '../lib/pendingNotify'
import { useNotificationPush } from '../lib/notificationsPush'
import { useReminderAlerts, useServerReminders } from '../lib/reminders'
import { useWidgetSync } from '../lib/useWidgetSync'
import { useDesktopPetSync } from '../lib/useDesktopPetSync'
import { useT } from '../lib/i18n'
import { AutoGrowTextarea, Badge, BrandIcon, Button, Kbd, Overlay, Toasts, createImeGuard, cx, isImeEvent, type ImeGuard } from '../ui'
import { isFullscreen, kind, nativePlatform, onNativeCapture, onNativeKeyboard, onNativeNavigate, onNativeNotificationClick, scheduleReminders, setBadge, setStatusBarDark, type Reminder } from '../lib/native'
import { DEFAULT_QUIET_CATEGORIES, detectLocalTimezone, normalizeQuietHours, shouldSilenceInQuietHours, type ProactivitySettingsView, type QuietHoursConfig } from '../pages/settings/quietHours'
import { isWebPushSupported, syncExistingWebPushSubscription } from '../lib/webPush'
import { NOW } from '../data/mock'
import { CommandPalette } from '../features/command/CommandPalette'
import { FeatureGuide } from '../features/guide/FeatureGuide'
import { useGuideState } from '../features/guide/guideModel'
import { TopBarNotifications } from '../features/notifications/TopBarNotifications'
import { useReminderCenter, type ReminderCenterController } from '../features/notifications/useReminderCenter'
import { useDesktopTraySync } from '../features/notifications/useDesktopTraySync'
import { useWindowBarHost, WindowBarProvider } from './WindowBar'
import { setShellInboxBadge, sidebarScopeForPage, toggleSidebarCollapsed, useSidebarCollapsed } from './sidebarState'
import { usePrefs } from '../pages/settings/prefs'
import { computeNativeKeyboardViewport, phoneBackOf, phoneHasLargeTitle, phoneImmersive, phoneOwnBar, phoneTabLabelKey, phoneTabOf, phoneTabsFor, usePhoneDirectPushed } from './phone'

export type NavGroup = 'core' | 'library' | 'system'

const isApplePlatform = (): boolean =>
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)

const SAFE_SW_NAVIGATE_HASH_RE = /^#\/(?!\/)[^\s\x00-\x1f\x7f\\]{0,480}$/
export function sanitizeSwNavigateHash(raw: unknown): string | null {
  return typeof raw === 'string' && SAFE_SW_NAVIGATE_HASH_RE.test(raw) ? raw : null
}

/** Build upcoming local reminders with click target hashes and quiet-hours filtering (`shouldSilenceInQuietHours`). */
export function buildScheduledReminders(input: {
  events: ReadonlyArray<{ id: string; title: string; start: string; allDay?: boolean; status?: string }>
  todos: ReadonlyArray<{ id: string; text: string; done?: boolean; due?: string }>
  serverReminders: ReadonlyArray<{ id: string; title: string; body?: string; dueAt: number; sessionId?: string }>
  nowMs: number
  quietCfg: Pick<QuietHoursConfig, 'enabled' | 'start' | 'end' | 'timezone' | 'categories'>
  labels: { soon: string; due: string }
}): Reminder[] {
  const all: Reminder[] = [
    ...input.events
      .filter((e) => e.status !== 'cancelled' && !e.allDay)
      .map((e) => ({
        id: e.id,
        at: new Date(new Date(e.start).getTime() - 15 * 60000),
        title: e.title,
        body: input.labels.soon,
        hash: '#/calendar',
      })),
    ...input.todos
      .filter((x) => !x.done && x.due)
      .map((x) => ({
        id: x.id,
        at: new Date(`${x.due}T09:00:00`),
        title: x.text,
        body: input.labels.due,
        hash: '#/today',
      })),
    ...input.serverReminders.map((r) => ({
      id: r.id,
      at: new Date(r.dueAt),
      title: r.title,
      body: r.body,
      hash: r.sessionId ? `#/chat/${encodeURIComponent(r.sessionId)}` : '#/today',
    })),
  ]
  return all.filter((r) => {
    const ts = r.at.getTime()
    if (!Number.isFinite(ts) || ts <= input.nowMs) return false
    return !shouldSilenceInQuietHours(input.quietCfg, 'proactive', ts)
  })
}

export const NAV: { id: PageId; icon: LucideIcon; primary: boolean; group: NavGroup; shortcut?: string }[] = [
  { id: 'chat', icon: MessageCircle, primary: true, group: 'core', shortcut: '1' },
  { id: 'inbox', icon: Inbox, primary: true, group: 'core', shortcut: '2' },
  { id: 'today', icon: CalendarDays, primary: true, group: 'core', shortcut: '3' },
  { id: 'docs', icon: FileText, primary: true, group: 'core', shortcut: '4' },
  { id: 'sources', icon: Radio, primary: false, group: 'system' },
  { id: 'settings', icon: Settings, primary: false, group: 'system' },
]

export function Shell({ page, param, go, onSelectPage, children, detail }: {
  page: PageId; param?: string; go: (p: PageId, param?: string) => void; onSelectPage?: (p: PageId) => void
  children: ReactNode; detail?: ReactNode
}) {
  const navGo = onSelectPage ?? go
  const bp = useBreakpoint(); const t = useT()
  const windowBar = useWindowBarHost()
  const { inbox, commandOpen, captureOpen, setCommandOpen, setCaptureOpen, toasts, dismissToast } = useStore()
  const guideOpen = useGuideState().phase !== 'closed'
  const commandOpenRef = useRef(commandOpen)
  commandOpenRef.current = commandOpen
  const blocking = inbox.filter((i) => i.urgency === 'blocking').length
  // Live mode: the pending list is hub state (agent questions/approvals) and the shell notifies + badges it, on every page.
  const live = useLiveMode()
  const demo = useDemoMode()
  const livePending = usePendingNotifications({ manageBadge: false })
  const serverReminders = useServerReminders()
  useReminderAlerts()
  useWidgetSync()
  useDesktopPetSync()
  const pending = live ? livePending : demo ? inbox.length : 0
  const { events, todos, quietHours } = useStore()
  const [serverQuietCfg, setServerQuietCfg] = useState<QuietHoursConfig | null>(null)
  useEffect(() => {
    if (!live || kind() !== 'capacitor') { setServerQuietCfg(null); return }
    let cancelled = false
    const pull = () => {
      void hubClient.get<{ settings: ProactivitySettingsView | null }>('/api/v1/proactivity')
        .then((r) => {
          if (cancelled) return
          setServerQuietCfg(r?.settings ? normalizeQuietHours(r.settings, detectLocalTimezone()) : null)
        })
        .catch(() => { /* keep previous quiet config when offline */ })
    }
    pull()
    const onFocus = () => pull()
    window.addEventListener('focus', onFocus)
    return () => { cancelled = true; window.removeEventListener('focus', onFocus) }
  }, [live])
  // Live mode: one 30 s poll + SSE wakeup of unread user notifications feeds OS toasts (P2-5), top-bar center, desktop menu bar, and phone arrival alerts.
  useNotificationPush()
  const reminderCenter = useReminderCenter({ enabled: true })
  const { suppressInAppArrival } = useDesktopTraySync(reminderCenter, go)

  // Native shells: app-icon badge mirrors unread notifications only (clears once viewed; pending inbox actions stay on Inbox nav badge).
  const appBadge = reminderCenter.unreadCount
  useEffect(() => { setBadge(appBadge) }, [appBadge])
  useEffect(() => onNativeCapture(() => setCaptureOpen(true)), [setCaptureOpen])
  useEffect(() => onNativeNavigate((h) => { window.location.hash = h }), [])
  useEffect(() => onNativeNotificationClick((h) => { window.location.hash = h }), [])
  // Browser/PWA Web Push: route notificationclick `aa:navigate` messages from sw.js (strict safe-hash guard) and resync on subscription changes.
  const liveRef = useRef(live)
  liveRef.current = live
  useEffect(() => {
    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
    if (!sw?.addEventListener) return
    const onMsg = (e: MessageEvent) => {
      const data = e.data as { type?: string; hash?: unknown } | null
      if (data?.type === 'aa:navigate') {
        const safeHash = sanitizeSwNavigateHash(data.hash)
        if (safeHash) window.location.hash = safeHash
        return
      }
      if (
        data?.type === 'aa:push-subscription-changed'
        && liveRef.current
        && isWebPushSupported()
        && typeof Notification !== 'undefined'
        && Notification.permission === 'granted'
      ) {
        void syncExistingWebPushSubscription().catch(() => undefined)
      }
    }
    sw.addEventListener('message', onMsg)
    return () => sw.removeEventListener('message', onMsg)
  }, [])
  useEffect(() => {
    if (!live || !isWebPushSupported()) return
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      void syncExistingWebPushSubscription().catch(() => undefined)
    }
  }, [live])
  // Mobile: pre-schedule upcoming reminders as local notifications (works offline, needs no push service).
  // Deduplicate by content signature so doc edits or 60s reminder refreshes don't cancel/reschedule unchanged OS notifications.
  const lastScheduledRemSig = useRef<string>('')
  useEffect(() => {
    const quietCfg: QuietHoursConfig = serverQuietCfg ?? {
      enabled: Boolean(quietHours.from && quietHours.to && quietHours.from !== quietHours.to),
      start: quietHours.from,
      end: quietHours.to,
      timezone: detectLocalTimezone(),
      categories: DEFAULT_QUIET_CATEGORIES,
      onEnd: 'digest',
    }
    const rem = buildScheduledReminders({
      events,
      todos,
      serverReminders,
      nowMs: demo ? NOW.getTime() : Date.now(),
      quietCfg,
      labels: { soon: t('shell.reminderSoon'), due: t('shell.reminderDue') },
    })
    const sig = rem.map((r) => `${r.id}@${r.at.getTime()}:${r.title}:${r.body ?? ''}:${r.hash ?? ''}`).join('\n')
    if (sig === lastScheduledRemSig.current) return
    lastScheduledRemSig.current = sig
    void scheduleReminders(rem)
  }, [events, todos, serverReminders, quietHours, serverQuietCfg, demo, t])

  // Keep browser/PWA <meta name="theme-color"> and Android native status bar synced to the active accent + theme + viewport tokens.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    const root = document.documentElement
    const phoneMq = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 719px)') : null
    const darkMq = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
    const syncMeta = () => {
      const dark = root.dataset.theme === 'dark' || (root.dataset.theme !== 'light' && Boolean(darkMq?.matches))
      const cs = window.getComputedStyle(root)
      const color = dark && phoneMq?.matches
        ? (cs.getPropertyValue('--surface').trim() || '#070708')
        : (cs.getPropertyValue('--bg').trim() || (dark ? '#111115' : '#ededed'))
      const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
      if (meta && meta.content !== color) meta.content = color
      setStatusBarDark(dark, color)
    }
    let raf = 0
    const schedule = () => {
      if (raf) window.cancelAnimationFrame(raf)
      raf = window.requestAnimationFrame(() => { raf = 0; syncMeta() })
    }
    syncMeta()
    const mo = new MutationObserver(schedule)
    mo.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-accent'] })
    phoneMq?.addEventListener('change', schedule)
    darkMq?.addEventListener('change', schedule)
    return () => {
      if (raf) window.cancelAnimationFrame(raf)
      mo.disconnect()
      phoneMq?.removeEventListener('change', schedule)
      darkMq?.removeEventListener('change', schedule)
    }
  }, [])

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (isImeEvent(e)) return
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCaptureOpen(false)
        setCommandOpen(!commandOpenRef.current)
        return
      }
      const tag = (e.target as HTMLElement)?.tagName
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement)?.isContentEditable
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'j') {
        e.preventDefault()
        setCommandOpen(false)
        setCaptureOpen(true)
      } else if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // A sheet owns the keyboard while it is open: don't switch pages underneath it.
        if (document.querySelector('[role="dialog"]')) return
        const idx = Number(e.key); if (idx >= 1 && idx <= 4) navGo(PAGES[idx - 1])
        if (e.key === 'c') { e.preventDefault(); setCaptureOpen(true) }
      }
    }
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k)
  }, [navGo, setCaptureOpen, setCommandOpen])

  // Badge as primitives (not an element): the memoized nav items then skip re-rendering on every route change.
  const badgeOf = (id: PageId): { n?: number; tone?: 'alert' | 'plain'; dot?: boolean } => {
    if (id !== 'inbox') return {}
    if (live) return pending ? { n: pending, tone: 'alert' } : {}
    if (!demo) return {}
    return blocking ? { n: blocking, tone: 'alert' } : pending ? { n: pending, tone: 'plain' } : {}
  }
  const inboxBadge = badgeOf('inbox')
  useEffect(() => {
    setShellInboxBadge({ n: inboxBadge.n, tone: inboxBadge.tone })
  }, [inboxBadge.n, inboxBadge.tone])

  // All pages share the chrome; only the active page can fill its fixed control slots.
  const shortcutHint = isApplePlatform() ? '⌘K' : 'Ctrl+K'
  const sidebarScope = sidebarScopeForPage(page, bp === 'desktop')
  const sidebarCollapsed = useSidebarCollapsed(sidebarScope)
  const railCollapsed = sidebarScope === 'rail' && sidebarCollapsed
  const strip = (
    <TopStrip
      page={page}
      phone={bp === 'phone'}
      sidebarOpen={!sidebarCollapsed}
      onToggleSidebar={() => toggleSidebarCollapsed(sidebarScope)}
      suppressArrival={suppressInAppArrival}
      refs={windowBar.refs}
      panelWidth={windowBar.panelWidth}
      shortcutHint={shortcutHint}
      onOpenCommand={() => setCommandOpen(true)}
      go={go}
      reminderCenter={reminderCenter}
      externalOverlayOpen={commandOpen || captureOpen || guideOpen}
    />
  )

  const keyboard = usePhoneKeyboard(bp === 'phone')
  const { mobileLayoutStyle } = usePrefs()
  const directPushed = usePhoneDirectPushed()
  if (bp === 'phone') {
    const immersive = phoneImmersive(page, param, { layout: mobileLayoutStyle, directPushed })
    const ownBar = !immersive && phoneOwnBar(page, param, { layout: mobileLayoutStyle })
    const directChatRoot = page === 'chat' && mobileLayoutStyle === 'direct' && !immersive
    const tab = phoneTabOf(page, mobileLayoutStyle)
    const primaryTabs = phoneTabsFor(mobileLayoutStyle)
    return (
      <WindowBarProvider value={windowBar.value}><div className={cx('app app-phone', page === 'chat' && 'app-chat', immersive && 'is-immersive', ownBar && 'has-own-bar', directChatRoot && 'is-direct-chat', keyboard && 'kb-open')} data-page={page} data-mobile-layout={mobileLayoutStyle}>
        {!immersive && !ownBar ? (
          <PhoneTopBar
            page={page}
            param={param}
            go={go}
            refs={windowBar.refs}
            reminderCenter={reminderCenter}
            externalOverlayOpen={commandOpen || captureOpen || guideOpen}
            suppressArrival={suppressInAppArrival}
          />
        ) : (
          <TopBarNotifications
            center={reminderCenter}
            go={go}
            panelWidth={0}
            externalOverlayOpen={commandOpen || captureOpen || guideOpen}
            suppressArrival={suppressInAppArrival}
            floatingOnly
          />
        )}
        <main className="main" id="main">{children}</main>
        {!immersive && <nav className="tabbar" aria-label={t('shell.nav')}>
          {primaryTabs.map((id) => { const n = NAV.find((x) => x.id === id); if (!n) return null; const b = badgeOf(id); return <TabItem key={id} n={n} active={tab === id} go={navGo} label={t(phoneTabLabelKey(id))} badgeN={b.n} badgeTone={b.tone} badgeDot={b.dot} /> })}
          {(() => { const b = badgeOf('settings'); return <TabItem n={MORE_TAB} active={tab === 'more'} go={() => navGo('settings')} label={t('nav.more')} badgeN={b.n} badgeTone={b.tone} badgeDot={b.dot} /> })()}
        </nav>}
        <Overlays page={page} go={go} />
        <Toasts items={toasts} onDismiss={dismissToast} />
      </div></WindowBarProvider>
    )
  }

  return (
    <WindowBarProvider value={windowBar.value}><div className={cx('app app-compact', bp === 'desktop' && 'app-desktop', page === 'chat' && 'app-chat', railCollapsed && 'is-rail-collapsed')} data-page={page}>
      {strip}
      <aside className="sidebar" aria-label={t('shell.nav')}>
        <div className="brand" title="AnywhereAI" aria-hidden><span className="brand-mark"><BrandIcon brand="anywhere" variant="mono" size={18} /></span></div>
        <nav className="side-nav" data-nav-group="core">
          {NAV.filter((n) => n.group === 'core').map((n) => {
            const b = badgeOf(n.id)
            const active = page === n.id || (n.id === 'today' && page === 'calendar')
            return <SideItem key={n.id} n={n} active={active} go={navGo} badgeN={b.n} badgeTone={b.tone} badgeDot={b.dot} />
          })}
        </nav>
        <div className="grow" />
        <nav className="side-nav" data-nav-group="bottom" aria-label={t('nav.more')}>
          <div className="side-sep" role="separator" aria-hidden="true" />
          {NAV.filter((n) => n.group === 'system').map((n) => { const b = badgeOf(n.id); return <SideItem key={n.id} n={n} active={page === n.id} go={navGo} badgeN={b.n} badgeTone={b.tone} badgeDot={b.dot} /> })}
        </nav>
      </aside>
      <div className="content">
        <div className="body">
          <main className="main" id="main">{children}</main>
          {detail}
        </div>
      </div>
      <Overlays page={page} go={go} />
      <Toasts items={toasts} onDismiss={dismissToast} />
    </div></WindowBarProvider>
  )
}

/* ---------------- the window top strip ----------------
 * Frameless-window chrome. The whole strip is the drag region (-webkit-app-region: drag); every control inside it is
 * made clickable again with `no-drag` (shell.css). Double-clicking empty strip space maximises: the OS does that itself
 * for a drag region on macOS and Windows; Linux gets a small handler that asks the shell over IPC.
 *
 * Left inset leaves room for the macOS traffic lights, right inset for the Windows/Linux caption buttons: both are
 * published as --strip-inset-* by lib/native.ts from the preload's report, and collapse in full screen. In a browser or
 * PWA the insets are 0, and Window Controls Overlay (if the app is installed that way) is honoured via env() in CSS.
 */
function SidebarToggleIcon({ open, size = 16 }: { open: boolean; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="3" />
      {open && <path d="M6 4h3.5v16H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Z" fill="currentColor" stroke="none" opacity="0.88" />}
      <line x1="9.5" y1="4" x2="9.5" y2="20" />
    </svg>
  )
}

function TopStrip({
  page,
  phone,
  sidebarOpen,
  onToggleSidebar,
  suppressArrival,
  refs,
  panelWidth,
  shortcutHint,
  onOpenCommand,
  go,
  reminderCenter,
  externalOverlayOpen,
}: {
  page: PageId
  phone: boolean
  sidebarOpen: boolean
  onToggleSidebar: () => void
  suppressArrival: boolean
  refs: ReturnType<typeof useWindowBarHost>['refs']
  panelWidth: number
  shortcutHint: string
  onOpenCommand: () => void
  go: (p: PageId, param?: string) => void
  reminderCenter: ReminderCenterController
  externalOverlayOpen: boolean
}) {
  const t = useT()
  const historyNav = useHistoryNav()
  const onDblClick = (e: React.MouseEvent) => {
    // Only the empty strip background (not a button/input) maximises. macOS + Windows already do this natively for a
    // drag region; asking again would cancel itself out, so we only nudge Linux.
    if (e.target !== e.currentTarget) return
    if (window.aaNative?.platform === 'linux') window.aaNative.toggleMaximize?.()
  }
  return (
    <header className={cx('topstrip', isFullscreen() && 'is-fullscreen')} onDoubleClick={onDblClick}
      data-platform={window.aaNative?.platform ?? 'web'} data-panel-open={panelWidth > 0 ? 'on' : 'off'}
      style={{ '--strip-panel-width': `${panelWidth}px` } as CSSProperties}>
      <div className="strip-left">
        {!phone && (
          <div className="strip-nav-cluster" role="group" aria-label={t('shell.nav')}>
            <button
              type="button"
              className="strip-action strip-nav-btn"
              data-testid="strip-sidebar-toggle"
              aria-pressed={sidebarOpen}
              onClick={onToggleSidebar}
              aria-label={t('shell.toggleSidebar')}
              title={t('shell.toggleSidebar')}
            >
              <SidebarToggleIcon open={sidebarOpen} size={16} />
            </button>
            <button
              type="button"
              className="strip-action strip-nav-btn"
              data-testid="strip-nav-back"
              disabled={!historyNav.canBack}
              onClick={historyNav.back}
              aria-label={t('shell.back')}
              title={t('shell.back')}
            >
              <ArrowLeft size={15} strokeWidth={1.85} aria-hidden />
            </button>
            <button
              type="button"
              className="strip-action strip-nav-btn"
              data-testid="strip-nav-forward"
              disabled={!historyNav.canForward}
              onClick={historyNav.forward}
              aria-label={t('shell.forward')}
              title={t('shell.forward')}
            >
              <ArrowRight size={15} strokeWidth={1.85} aria-hidden />
            </button>
            <button
              type="button"
              className="strip-action strip-nav-btn strip-search"
              data-testid="strip-search-btn"
              onClick={onOpenCommand}
              aria-label={t('shell.search')}
              title={`${t('shell.search')} (${shortcutHint})`}
            >
              <Search size={15} strokeWidth={1.85} aria-hidden />
            </button>
          </div>
        )}
        <div className="strip-slot strip-navigation" ref={refs.navigation} />
        {phone && <h2 className="strip-title clamp-1">{t('nav.' + page)}</h2>}
      </div>

      {!phone && <div className="strip-center" data-testid="strip-title-slot" ref={refs.title} />}

      <div className="strip-actions" role="group" aria-label={t('shell.pageActions')}>
        <div className="strip-slot strip-tools" ref={refs.tools} />
        <div className="strip-slot strip-primary" ref={refs.primary} />
        {!phone && (
          <TopBarNotifications
            center={reminderCenter}
            go={go}
            panelWidth={panelWidth}
            externalOverlayOpen={externalOverlayOpen}
            suppressArrival={suppressArrival}
          />
        )}
        <div className="strip-panel">
          <div className="strip-panel-tabs" ref={refs.panelTabs} />
          <div className="strip-slot strip-panel-tools" ref={refs.panelTools} />
          <div className="strip-slot strip-panel-toggle" ref={refs.panel} />
        </div>
      </div>
    </header>
  )
}

/* ---------------- phone keyboard ----------------
 * iOS WebViews (no Capacitor Keyboard plugin) shrink only the *visual* viewport when the keyboard opens; the layout
 * viewport — and so a 100dvh app — stays full height and the composer ends up under the keyboard. The phone shell is
 * pinned to the visual viewport instead (--ph-vvh / --ph-vvtop, phone.css) and reports whether a keyboard is up.
 */
function usePhoneKeyboard(enabled: boolean): boolean {
  const [open, setOpen] = useState(false)
  // Mobile app: Capacitor Keyboard reports keyboardHeight (CSS px). On iOS (`resize: none`) the WebView keeps its full
  // height so we subtract `height` and animate smoothly; on Android (`resizeOnFullScreen: true` / `adjustResize`) the
  // OS already shrinks `window.innerHeight`, so `computeNativeKeyboardViewport` avoids double-subtracting `height`.
  useEffect(() => {
    if (!enabled) return
    const root = document.documentElement
    const isIos = nativePlatform() === 'ios'
    let height = 0
    let baseHeight = window.innerHeight
    let lastWidth = window.innerWidth
    const apply = () => {
      if (window.innerWidth !== lastWidth) {
        lastWidth = window.innerWidth
        baseHeight = window.innerHeight
      } else if (height === 0 && window.innerHeight >= baseHeight - 80) {
        baseHeight = window.innerHeight
      } else if (window.innerHeight > baseHeight) {
        baseHeight = window.innerHeight
      }
      const m = computeNativeKeyboardViewport({ innerHeight: window.innerHeight, baseHeight, keyboardHeight: height })
      root.style.setProperty('--ph-vvh', `${m.viewportHeight}px`)
      root.style.setProperty('--ph-vvtop', '0px')
      root.style.setProperty('--ph-kb-offset', `${m.extraInset}px`)
      setOpen(m.open)
    }
    const off = onNativeKeyboard((h) => {
      height = h
      if (isIos) root.classList.add('kb-native')
      apply()
    })
    if (!off) return
    apply()
    window.addEventListener('resize', apply)
    return () => {
      off()
      window.removeEventListener('resize', apply)
      root.classList.remove('kb-native')
      root.style.removeProperty('--ph-vvh')
      root.style.removeProperty('--ph-vvtop')
      root.style.removeProperty('--ph-kb-offset')
    }
  }, [enabled])
  useEffect(() => {
    const vv = window.visualViewport
    if (!enabled || !vv || window.Capacitor?.Plugins?.Keyboard) return
    const root = document.documentElement
    let frame = 0
    const apply = () => {
      frame = 0
      const kbOffset = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop))
      root.style.setProperty('--ph-vvh', `${Math.round(vv.height)}px`)
      root.style.setProperty('--ph-vvtop', `${Math.round(vv.offsetTop)}px`)
      root.style.setProperty('--ph-kb-offset', `${kbOffset > 80 ? kbOffset : 0}px`)
      setOpen(window.innerHeight - vv.height > 120)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(apply) }
    apply()
    vv.addEventListener('resize', schedule); vv.addEventListener('scroll', schedule)
    return () => {
      cancelAnimationFrame(frame)
      vv.removeEventListener('resize', schedule); vv.removeEventListener('scroll', schedule)
      root.style.removeProperty('--ph-vvh'); root.style.removeProperty('--ph-vvtop'); root.style.removeProperty('--ph-kb-offset')
    }
  }, [enabled])
  return open
}

/* ---------------- phone navigation bar (iOS) ----------------
 * Frosted, overlaid on the page (content scrolls under it). The centred small title fades in once the page's large
 * title has scrolled away; pages without a large title show it at once. Pushed pages inside "More" get a "‹ More" back
 * button; a page can replace the title or put its own controls in the navigation / primary slots.
 */
const MORE_TAB = { id: 'settings' as PageId, icon: Ellipsis, primary: false, group: 'system' as NavGroup }
function PhoneTopBar({ page, param, go, refs, reminderCenter, externalOverlayOpen, suppressArrival = false }: {
  page: PageId
  param?: string
  go: (p: PageId, param?: string) => void
  refs: ReturnType<typeof useWindowBarHost>['refs']
  reminderCenter: ReminderCenterController
  externalOverlayOpen: boolean
  suppressArrival?: boolean
}) {
  const t = useT()
  const large = phoneHasLargeTitle(page, param)
  const back = phoneBackOf(page, param)
  const [scrolled, setScrolled] = useState(false)
  const bar = useRef<HTMLElement>(null)
  useEffect(() => {
    const main = document.getElementById('main')
    if (!main) return
    const read = (el: Element | null) => setScrolled(!!el && (el as HTMLElement).scrollTop > 34)
    const on = (e: Event) => { const el = e.target as HTMLElement; if (el instanceof HTMLElement && el.closest('.page-slot[data-active="on"]')) read(el) }
    read(main.querySelector('.page-slot[data-active="on"]'))
    main.addEventListener('scroll', on, { capture: true, passive: true })
    return () => main.removeEventListener('scroll', on, { capture: true })
  }, [page, param])
  return (
    <header ref={bar} className={cx('topstrip phone-bar', (!large || scrolled) && 'show-title', scrolled && 'is-scrolled')} data-platform={window.aaNative?.platform ?? 'web'}>
      <div className="phone-bar-side">
        {back && <button type="button" className="phone-back" onClick={() => go(back.page, back.param)}><ChevronLeft size={26} strokeWidth={2.2} aria-hidden /><span>{t(back.label)}</span></button>}
        <div className="strip-slot strip-navigation" ref={refs.navigation} />
      </div>
      <div className="phone-bar-title">
        <div className="strip-slot strip-title-slot" ref={refs.title} />
        <h2 className="strip-title clamp-1">{t('nav.' + page)}</h2>
      </div>
      <div className="phone-bar-side is-end" role="group" aria-label={t('shell.pageActions')}>
        <div className="strip-slot strip-tools" ref={refs.tools} />
        <div className="strip-slot strip-primary" ref={refs.primary} />
        <TopBarNotifications
          center={reminderCenter}
          go={go}
          panelWidth={0}
          externalOverlayOpen={externalOverlayOpen}
          suppressArrival={suppressArrival}
        />
        <div className="strip-slot strip-panel-tabs" ref={refs.panelTabs} hidden />
        <div className="strip-slot strip-panel-tools" ref={refs.panelTools} hidden />
        <div className="strip-slot strip-panel-toggle" ref={refs.panel} hidden />
      </div>
    </header>
  )
}

/* Memoized nav items: a route change re-renders the Shell (the page title changes) but must not re-render every item.
   All props are primitives or stable module constants (NAV entries, the route callback), so the default shallow compare works. */
const SideItem = memo(function SideItem({ n, active, go, badgeN, badgeTone, badgeDot }: { n: (typeof NAV)[number]; active: boolean; go: (p: PageId) => void; badgeN?: number; badgeTone?: 'alert' | 'plain'; badgeDot?: boolean }) {
  const t = useT(); const I = n.icon
  const label = t('nav.' + n.id)
  return (
    <button className={cx('side-item', active && 'active', n.group === 'system' && 'is-system')} data-tour-nav={n.id} onClick={() => go(n.id)} aria-current={active ? 'page' : undefined} aria-label={label} title={n.shortcut ? `${label} (${n.shortcut})` : label}
      onPointerEnter={() => prefetchPage(n.id)} onFocus={() => prefetchPage(n.id)}>
      <I size={20} strokeWidth={1.8} aria-hidden /><span className="side-label">{label}</span>
      {badgeN ? <span className="side-badge"><Badge n={badgeN} tone={badgeTone ?? 'plain'} /></span> : badgeDot ? <span className="side-badge-dot" aria-hidden /> : null}
    </button>
  )
})
const TabItem = memo(function TabItem({ n, active, go, badgeN, badgeTone, badgeDot, label }: { n: (typeof NAV)[number]; active: boolean; go: (p: PageId) => void; badgeN?: number; badgeTone?: 'alert' | 'plain'; badgeDot?: boolean; label?: string }) {
  const t = useT(); const I = n.icon
  return (
    <button className={cx('tab', active && 'active')} data-tour-nav={n.id} onClick={() => go(n.id)} aria-current={active ? 'page' : undefined}
      onPointerEnter={() => prefetchPage(n.id)} onFocus={() => prefetchPage(n.id)}>
      <span className="tab-ic"><I size={19} strokeWidth={active ? 2.05 : 1.75} aria-hidden />{badgeN ? <span className="tab-badge"><Badge n={badgeN} tone={badgeTone ?? 'plain'} /></span> : badgeDot ? <span className="tab-badge-dot" aria-hidden /> : null}</span>
      <span>{label ?? t(`nav.${n.id}`)}</span>
    </button>
  )
})

function Overlays({ page, go }: { page: PageId; go: (p: PageId, param?: string) => void }) {
  return (
    <>
      <CaptureSheet />
      <CommandPalette go={go} />
      <FeatureGuide page={page} go={go} />
    </>
  )
}

/* ---------------- Quick capture (Postel: accept anything, echo understanding back) ---------------- */
const parseHint = (text: string, t: (key: string) => string) => {
  const m: string[] = []
  if (/周[一二三四五六日天]|星期|mon|tue|wed|thu|fri|sat|sun/i.test(text)) m.push(t('capture.hint.date'))
  if (/\d{1,2}[:：点]\d{0,2}|下午|上午|\d\s?(am|pm)/i.test(text)) m.push(t('capture.hint.time'))
  if (/提醒|记得|别忘|remind|todo|need to|don't forget/i.test(text)) m.push(t('capture.hint.todo'))
  return m
}
function CaptureSheet() {
  const { captureOpen, setCaptureOpen, addCapture, toast } = useStore(); const t = useT()
  const live = useLiveMode()
  const demo = useDemoMode()
  const [text, setText] = useState('')
  const imeRef = useRef<ImeGuard>(createImeGuard())
  useEffect(() => {
    if (captureOpen) {
      setText('')
      imeRef.current.reset()
    }
  }, [captureOpen])
  const hints = parseHint(text, t)
  const submitShortcut = isApplePlatform() ? '⌘↵' : 'Ctrl+↵'
  const submit = () => {
    if (!text.trim()) return
    if (!live && !demo) {
      toast(t('offline.capture.needServer'), { tone: 'danger' })
      setCaptureOpen(false)
      return
    }
    addCapture(text.trim())
    setCaptureOpen(false)
  }
  return (
    <Overlay open={captureOpen} onClose={() => setCaptureOpen(false)} title={t('capture.title')}>
      <div className="stack gap-3">
        <AutoGrowTextarea className="textarea" data-autofocus value={text} onChange={(e) => setText(e.target.value)} placeholder={t('capture.placeholder')} aria-label={t('capture.title')} minRows={4}
          onCompositionStart={(e) => imeRef.current.onCompositionStart(e.currentTarget)}
          onCompositionEnd={() => imeRef.current.onCompositionEnd()}
          onKeyDown={(e) => {
            if (isImeEvent(e) || imeRef.current.shouldIgnore(e)) return
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit() }
          }} />
        <div className="row gap-2 wrap" style={{ minHeight: 22 }} aria-live="polite">
          {hints.map((h) => <span key={h} className="pill pill-agent">{h}</span>)}
          {!hints.length && <span className="field-hint">{t('capture.hint')}</span>}
        </div>
        <div className="row gap-2 between">
          <span />
          <div className="row gap-2"><Button variant="ghost" onClick={() => setCaptureOpen(false)}>{t('common.cancel')}</Button><Button variant="primary" onClick={submit} disabled={!text.trim()}>{t('capture.save')} <Kbd>{submitShortcut}</Kbd></Button></div>
        </div>
      </div>
    </Overlay>
  )
}
