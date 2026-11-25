import { memo, useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { CalendarDays, FileText, Inbox, House, MessageCircle, Settings, Radio, Sparkles, type LucideIcon } from 'lucide-react'
import { PAGES, useBreakpoint, type PageId } from '../lib/router'
import { prefetchPage } from '../lib/pagePreload'
import { useStore } from '../lib/store'
import { useLiveMode } from '../lib/api'
import { usePendingNotifications } from '../lib/pendingNotify'
import { useNotificationPush } from '../lib/notificationsPush'
import { useReminderAlerts, useServerReminders } from '../lib/reminders'
import { useT } from '../lib/i18n'
import { Badge, Button, Kbd, Overlay, Toasts, cx } from '../ui'
import { isFullscreen, onNativeCapture, onNativeNavigate, scheduleReminders, setBadge } from '../lib/native'
import { NOW } from '../data/mock'
import { useWindowBarHost, WindowBarProvider } from './WindowBar'

export const NAV: { id: PageId; icon: LucideIcon; primary: boolean }[] = [
  { id: 'today', icon: House, primary: true },
  { id: 'inbox', icon: Inbox, primary: true },
  { id: 'chat', icon: MessageCircle, primary: true },
  { id: 'calendar', icon: CalendarDays, primary: true },
  { id: 'docs', icon: FileText, primary: true },
  { id: 'sources', icon: Radio, primary: false },
  { id: 'settings', icon: Settings, primary: false },
]

export function Shell({ page, go, children, detail }: {
  page: PageId; go: (p: PageId, param?: string) => void
  children: ReactNode; detail?: ReactNode
}) {
  const bp = useBreakpoint(); const t = useT()
  const windowBar = useWindowBarHost()
  const [moreOpen, setMoreOpen] = useState(false)
  const { inbox, setCaptureOpen, toasts, dismissToast } = useStore()
  const blocking = inbox.filter((i) => i.urgency === 'blocking').length
  // Live mode: the pending list is hub state (agent questions/approvals) and the shell notifies + badges it, on every page.
  const live = useLiveMode()
  const livePending = usePendingNotifications()
  const serverReminders = useServerReminders()
  useReminderAlerts()
  const pending = live ? livePending : inbox.length
  const { events, todos } = useStore()
  // Live mode: one 30 s poll of unread user notifications feeds both the OS toasts (P2-5) and the settings badge.
  const noticeUnread = useNotificationPush()

  // Native shells: app-icon badge = blocking items (red-dot rule, DESIGN.md §6); global shortcut opens capture; tray/menu navigates.
  useEffect(() => { if (!live) setBadge(blocking) }, [blocking, live])
  useEffect(() => onNativeCapture(() => setCaptureOpen(true)), [setCaptureOpen])
  useEffect(() => onNativeNavigate((h) => { window.location.hash = h }), [])
  // Mobile: pre-schedule upcoming reminders as local notifications (works offline, needs no push service).
  useEffect(() => {
    const rem = [
      ...events.filter((e) => e.status !== 'cancelled' && !e.allDay).map((e) => ({ id: e.id, at: new Date(new Date(e.start).getTime() - 15 * 60000), title: e.title, body: t('shell.reminderSoon') })),
      ...todos.filter((x) => !x.done && x.due).map((x) => ({ id: x.id, at: new Date(`${x.due}T09:00:00`), title: x.text, body: t('shell.reminderDue') })),
      ...serverReminders.map((r) => ({ id: r.id, at: new Date(r.dueAt), title: r.title, body: r.body })),
    ].filter((r) => r.at.getTime() > NOW.getTime())
    void scheduleReminders(rem)
  }, [events, todos, serverReminders, t])

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement)?.isContentEditable
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') { e.preventDefault(); setCaptureOpen(true) }
      else if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // A sheet owns the keyboard while it is open: don't switch pages underneath it.
        if (document.querySelector('[role="dialog"]')) return
        const idx = Number(e.key); if (idx >= 1 && idx <= 5) go(PAGES[idx - 1])
        if (e.key === 'c') { e.preventDefault(); setCaptureOpen(true) }
      }
    }
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k)
  }, [go, setCaptureOpen])

  // Badge as primitives (not an element): the memoized nav items then skip re-rendering on every route change.
  const badgeOf = (id: PageId): { n?: number; tone?: 'alert' | 'plain' } => {
    if (id === 'settings') return noticeUnread ? { n: noticeUnread, tone: 'plain' } : {}
    if (id !== 'inbox') return {}
    if (live) return pending ? { n: pending, tone: 'alert' } : {}
    return blocking ? { n: blocking, tone: 'alert' } : pending ? { n: pending, tone: 'plain' } : {}
  }

  // All pages share the chrome; only the active page can fill its fixed control slots.
  const strip = <TopStrip page={page} phone={bp === 'phone'} refs={windowBar.refs} panelWidth={windowBar.panelWidth} />

  if (bp === 'phone') {
    return (
      <WindowBarProvider value={windowBar.value}><div className={cx('app app-phone', page === 'chat' && 'app-chat')}>
        {strip}
        <main className="main" id="main">{children}</main>
        <nav className="tabbar" aria-label={t('shell.nav')}>
          {NAV.filter((n) => n.primary).slice(0, 4).map((n) => { const b = badgeOf(n.id); return <TabItem key={n.id} n={n} active={page === n.id} go={go} badgeN={b.n} badgeTone={b.tone} /> })}
          <TabItem n={{ id: 'settings', icon: Settings, primary: false }} active={['settings', 'sources', 'docs'].includes(page)} go={() => setMoreOpen(true)} label={t('nav.more')} />
        </nav>
        {moreOpen && <Overlay open title={t('nav.more')} onClose={() => setMoreOpen(false)}>
          <nav className="shell-more" aria-label={t('shell.nav')}>
            {NAV.filter((n) => ['docs', 'sources', 'settings'].includes(n.id)).map((n) => <Button key={n.id} icon={n.icon} variant="ghost" onClick={() => { setMoreOpen(false); go(n.id) }}>{t('nav.' + n.id)}</Button>)}
          </nav>
        </Overlay>}
        <Overlays />
        <Toasts items={toasts} onDismiss={dismissToast} />
      </div></WindowBarProvider>
    )
  }

  return (
    <WindowBarProvider value={windowBar.value}><div className={cx('app app-compact', page === 'chat' && 'app-chat')}>
      {strip}
      <aside className="sidebar" aria-label={t('shell.nav')}>
        <div className="brand" title="AnywhereAI" aria-hidden><Sparkles size={20} strokeWidth={2} /></div>
        <nav className="side-nav">
          {NAV.filter((n) => n.primary).map((n) => { const b = badgeOf(n.id); return <SideItem key={n.id} n={n} active={page === n.id} go={go} badgeN={b.n} badgeTone={b.tone} /> })}
        </nav>
        <div className="grow" />
        <nav className="side-nav" aria-label={t('nav.more')}>
          {NAV.filter((n) => !n.primary).map((n) => { const b = badgeOf(n.id); return <SideItem key={n.id} n={n} active={page === n.id} go={go} badgeN={b.n} badgeTone={b.tone} /> })}
        </nav>
      </aside>
      <div className="content">
        <div className="body">
          <main className="main" id="main">{children}</main>
          {detail}
        </div>
      </div>
      <Overlays />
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
function TopStrip({ page, phone, refs, panelWidth }: { page: PageId; phone: boolean; refs: ReturnType<typeof useWindowBarHost>['refs']; panelWidth: number }) {
  const t = useT()
  const onDblClick = (e: React.MouseEvent) => {
    // Only the empty strip background (not a button/input) maximises. macOS + Windows already do this natively for a
    // drag region; asking again would cancel itself out, so we only nudge Linux.
    if (e.target !== e.currentTarget) return
    if (window.aaNative?.platform === 'linux') window.aaNative.toggleMaximize?.()
  }
  return (
    <header className={cx('topstrip', isFullscreen() && 'is-fullscreen')} onDoubleClick={onDblClick}
      // Desktop navigation already identifies the page; only the phone needs a visible title here.
      data-platform={window.aaNative?.platform ?? 'web'} data-panel-open={panelWidth > 0 ? 'on' : 'off'}
      style={{ '--strip-panel-width': `${panelWidth}px` } as CSSProperties}>
      <div className="strip-slot strip-navigation" ref={refs.navigation} />
      {phone && <h2 className="strip-title clamp-1">{t('nav.' + page)}</h2>}
      <div className="strip-actions" role="group" aria-label={t('shell.pageActions')}>
        <div className="strip-slot strip-tools" ref={refs.tools} />
        <div className="strip-slot strip-primary" ref={refs.primary} />
        <div className="strip-panel">
          <div className="strip-panel-tabs" ref={refs.panelTabs} />
          <div className="strip-slot strip-panel-tools" ref={refs.panelTools} />
          <div className="strip-slot strip-panel-toggle" ref={refs.panel} />
        </div>
      </div>
    </header>
  )
}

/* Memoized nav items: a route change re-renders the Shell (the page title changes) but must not re-render every item.
   All props are primitives or stable module constants (NAV entries, the route callback), so the default shallow compare works. */
const SideItem = memo(function SideItem({ n, active, go, badgeN, badgeTone }: { n: (typeof NAV)[number]; active: boolean; go: (p: PageId) => void; badgeN?: number; badgeTone?: 'alert' | 'plain' }) {
  const t = useT(); const I = n.icon
  return (
    <button className={cx('side-item', active && 'active')} onClick={() => go(n.id)} aria-current={active ? 'page' : undefined} aria-label={t('nav.' + n.id)} title={t('nav.' + n.id)}
      onPointerEnter={() => prefetchPage(n.id)} onFocus={() => prefetchPage(n.id)}>
      <I size={20} strokeWidth={1.8} aria-hidden /><span className="side-label">{t('nav.' + n.id)}</span>
      {badgeN ? <span className="side-badge"><Badge n={badgeN} tone={badgeTone ?? 'plain'} /></span> : null}
    </button>
  )
})
const TabItem = memo(function TabItem({ n, active, go, badgeN, badgeTone, label }: { n: (typeof NAV)[number]; active: boolean; go: (p: PageId) => void; badgeN?: number; badgeTone?: 'alert' | 'plain'; label?: string }) {
  const t = useT(); const I = n.icon
  return (
    <button className={cx('tab', active && 'active')} onClick={() => go(n.id)} aria-current={active ? 'page' : undefined}
      onPointerEnter={() => prefetchPage(n.id)} onFocus={() => prefetchPage(n.id)}>
      <span className="tab-ic"><I size={22} strokeWidth={active ? 2.1 : 1.7} aria-hidden />{badgeN ? <span className="tab-badge"><Badge n={badgeN} tone={badgeTone ?? 'plain'} /></span> : null}</span>
      <span>{label ?? t(`nav.${n.id}`)}</span>
    </button>
  )
})

function Overlays() { return <CaptureSheet /> }

/* ---------------- Quick capture (Postel: accept anything, echo understanding back) ---------------- */
const parseHint = (text: string, zh: boolean) => {
  const m: string[] = []
  if (/周[一二三四五六日天]|星期|mon|tue|wed|thu|fri|sat|sun/i.test(text)) m.push(zh ? '识别到日期' : 'date detected')
  if (/\d{1,2}[:：点]\d{0,2}|下午|上午|\d\s?(am|pm)/i.test(text)) m.push(zh ? '识别到时间' : 'time detected')
  if (/提醒|记得|别忘|remind|todo|need to|don't forget/i.test(text)) m.push(zh ? '像是待办' : 'looks like a to-do')
  return m
}
function CaptureSheet() {
  const { captureOpen, setCaptureOpen, addCapture, lang } = useStore(); const t = useT()
  const [text, setText] = useState('')
  useEffect(() => { if (captureOpen) setText('') }, [captureOpen])
  const hints = parseHint(text, lang === 'zh')
  const submit = () => { if (text.trim()) { addCapture(text.trim()); setCaptureOpen(false) } }
  return (
    <Overlay open={captureOpen} onClose={() => setCaptureOpen(false)} title={t('capture.title')}>
      <div className="stack gap-3">
        <textarea className="textarea" data-autofocus value={text} onChange={(e) => setText(e.target.value)} placeholder={t('capture.placeholder')} aria-label={t('capture.title')} rows={4}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit() }} />
        <div className="row gap-2 wrap" style={{ minHeight: 22 }} aria-live="polite">
          {hints.map((h) => <span key={h} className="pill pill-agent">{h}</span>)}
          {!hints.length && <span className="field-hint">{t('capture.hint')}</span>}
        </div>
        <div className="row gap-2 between">
          <span />
          <div className="row gap-2"><Button variant="ghost" onClick={() => setCaptureOpen(false)}>{t('common.cancel')}</Button><Button variant="primary" onClick={submit} disabled={!text.trim()}>{t('capture.save')} <Kbd>⌘↵</Kbd></Button></div>
        </div>
      </div>
    </Overlay>
  )
}
