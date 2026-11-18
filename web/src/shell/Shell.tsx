import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { CalendarDays, ChevronLeft, ChevronRight, FileText, Inbox, House, MessageCircle, Plus, Search, Settings, Network, Sparkles, type LucideIcon } from 'lucide-react'
import { PAGES, useBreakpoint, type HistoryNav, type PageId } from '../lib/router'
import { prefetchPage } from '../lib/pagePreload'
import { useStore } from '../lib/store'
import { useT } from '../lib/i18n'
import { Badge, Button, IconButton, Kbd, Overlay, Toasts, cx } from '../ui'
import { isFullscreen, onNativeCapture, onNativeNavigate, scheduleReminders, setBadge } from '../lib/native'
import { NOW } from '../data/mock'

export const NAV: { id: PageId; icon: LucideIcon; primary: boolean }[] = [
  { id: 'today', icon: House, primary: true },
  { id: 'inbox', icon: Inbox, primary: true },
  { id: 'chat', icon: MessageCircle, primary: true },
  { id: 'calendar', icon: CalendarDays, primary: true },
  { id: 'docs', icon: FileText, primary: true },
  { id: 'console', icon: Network, primary: false },
  { id: 'settings', icon: Settings, primary: false },
]

export function Shell({ page, go, nav, children, detail }: {
  page: PageId; go: (p: PageId, param?: string) => void; nav: HistoryNav
  children: ReactNode; detail?: ReactNode
}) {
  const bp = useBreakpoint(); const t = useT()
  const [moreOpen, setMoreOpen] = useState(false)
  const { inbox, setCommandOpen, setCaptureOpen, toasts, dismissToast } = useStore()
  const blocking = inbox.filter((i) => i.urgency === 'blocking').length
  const pending = inbox.length
  const { events, todos } = useStore()

  // Native shells: app-icon badge = blocking items (red-dot rule, DESIGN.md §6); global shortcut opens capture; tray/menu navigates.
  useEffect(() => { setBadge(blocking) }, [blocking])
  useEffect(() => onNativeCapture(() => setCaptureOpen(true)), [setCaptureOpen])
  useEffect(() => onNativeNavigate((h) => { window.location.hash = h }), [])
  // Mobile: pre-schedule upcoming reminders as local notifications (works offline, needs no push service).
  useEffect(() => {
    const rem = [
      ...events.filter((e) => e.status !== 'cancelled' && !e.allDay).map((e) => ({ id: e.id, at: new Date(new Date(e.start).getTime() - 15 * 60000), title: e.title, body: t('shell.reminderSoon') })),
      ...todos.filter((x) => !x.done && x.due).map((x) => ({ id: x.id, at: new Date(`${x.due}T09:00:00`), title: x.text, body: t('shell.reminderDue') })),
    ].filter((r) => r.at.getTime() > NOW.getTime())
    void scheduleReminders(rem)
  }, [events, todos, t])

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement)?.isContentEditable
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setCommandOpen(true) }
      else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') { e.preventDefault(); setCaptureOpen(true) }
      else if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // A sheet owns the keyboard while it is open: don't switch pages underneath it.
        if (document.querySelector('[role="dialog"]')) return
        const idx = Number(e.key); if (idx >= 1 && idx <= 5) go(PAGES[idx - 1])
        if (e.key === '/') { e.preventDefault(); setCommandOpen(true) }
        if (e.key === 'c') { e.preventDefault(); setCaptureOpen(true) }
      }
    }
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k)
  }, [go, setCommandOpen, setCaptureOpen])

  const badgeFor = (id: PageId) => (id === 'inbox' ? (blocking ? <Badge n={blocking} tone="alert" /> : pending ? <Badge n={pending} tone="plain" /> : null) : null)

  /* The top strip is shared by every layout: it is the window drag region, hosts history, the page title and the
     two global actions. It is rendered once, above both the sidebar and the content column (see shell.css). */
  const strip = <TopStrip page={page} go={go} nav={nav} phone={bp === 'phone'} />

  if (bp === 'phone') {
    return (
      <div className={cx('app app-phone', page === 'chat' && 'app-chat')}>
        {strip}
        <main className="main" id="main">{children}</main>
        <nav className="tabbar" aria-label={t('shell.nav')}>
          {NAV.filter((n) => n.primary).slice(0, 4).map((n) => <TabItem key={n.id} n={n} active={page === n.id} go={go} badge={badgeFor(n.id)} />)}
          <TabItem n={{ id: 'settings', icon: Settings, primary: false }} active={['settings', 'console', 'docs'].includes(page)} go={() => setMoreOpen(true)} label={t('nav.more')} />
        </nav>
        {moreOpen && <Overlay open title={t('nav.more')} onClose={() => setMoreOpen(false)}>
          <nav className="shell-more" aria-label={t('shell.nav')}>
            {NAV.filter((n) => ['docs', 'console', 'settings'].includes(n.id)).map((n) => <Button key={n.id} icon={n.icon} variant="ghost" onClick={() => { setMoreOpen(false); go(n.id) }}>{t('nav.' + n.id)}</Button>)}
          </nav>
        </Overlay>}
        <Overlays />
        <Toasts items={toasts} onDismiss={dismissToast} />
      </div>
    )
  }

  return (
    <div className={cx('app app-compact', page === 'chat' && 'app-chat')}>
      {strip}
      <aside className="sidebar" aria-label={t('shell.nav')}>
        <div className="brand" title="AnywhereAI" aria-hidden><Sparkles size={20} strokeWidth={2} /></div>
        <nav className="side-nav">
          {NAV.filter((n) => n.primary).map((n) => <SideItem key={n.id} n={n} active={page === n.id} go={go} badge={badgeFor(n.id)} />)}
        </nav>
        <div className="grow" />
        <nav className="side-nav" aria-label={t('nav.more')}>
          {NAV.filter((n) => !n.primary).map((n) => <SideItem key={n.id} n={n} active={page === n.id} go={go} badge={null} />)}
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
    </div>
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
function TopStrip({ page, go, nav, phone }: { page: PageId; go: (p: PageId, param?: string) => void; nav: HistoryNav; phone: boolean }) {
  const t = useT()
  const { setCommandOpen, setCaptureOpen } = useStore()
  const onDblClick = (e: React.MouseEvent) => {
    // Only the empty strip background (not a button/input) maximises. macOS + Windows already do this natively for a
    // drag region; asking again would cancel itself out, so we only nudge Linux.
    if (e.target !== e.currentTarget) return
    if (window.aaNative?.platform === 'linux') window.aaNative.toggleMaximize?.()
  }
  return (
    <header className={cx('topstrip', isFullscreen() && 'is-fullscreen')} onDoubleClick={onDblClick}
      // No landmark role duplication: the page title below is the real heading for assistive tech.
      data-platform={window.aaNative?.platform ?? 'web'}>
      <div className="strip-nav">
        <button className="strip-btn" onClick={nav.back} disabled={!nav.canBack} aria-label={t('shell.back')} title={t('shell.back')}><ChevronLeft size={18} strokeWidth={1.9} aria-hidden /></button>
        <button className="strip-btn" onClick={nav.forward} disabled={!nav.canForward} aria-label={t('shell.forward')} title={t('shell.forward')}><ChevronRight size={18} strokeWidth={1.9} aria-hidden /></button>
      </div>
      <h2 className="strip-title clamp-1">{t('nav.' + page)}</h2>
      <span className="grow" />
      <div className="strip-actions">
        <IconButton icon={Plus} label={t('capture.title')} onClick={() => setCaptureOpen(true)} />
        {!phone && <IconButton icon={Search} label={t('shell.search')} onClick={() => setCommandOpen(true)} />}
      </div>
    </header>
  )
}

function SideItem({ n, active, go, badge }: { n: (typeof NAV)[number]; active: boolean; go: (p: PageId) => void; badge: ReactNode }) {
  const t = useT(); const I = n.icon
  return (
    <button className={cx('side-item', active && 'active')} onClick={() => go(n.id)} aria-current={active ? 'page' : undefined} aria-label={t('nav.' + n.id)} title={t('nav.' + n.id)}
      onPointerEnter={() => prefetchPage(n.id)} onFocus={() => prefetchPage(n.id)}>
      <I size={20} strokeWidth={1.8} aria-hidden /><span className="side-label">{t('nav.' + n.id)}</span>
      {badge && <span className="side-badge">{badge}</span>}
    </button>
  )
}
function TabItem({ n, active, go, badge, label }: { n: (typeof NAV)[number]; active: boolean; go: (p: PageId) => void; badge?: ReactNode; label?: string }) {
  const t = useT(); const I = n.icon
  return (
    <button className={cx('tab', active && 'active')} onClick={() => go(n.id)} aria-current={active ? 'page' : undefined}
      onPointerEnter={() => prefetchPage(n.id)} onFocus={() => prefetchPage(n.id)}>
      <span className="tab-ic"><I size={22} strokeWidth={active ? 2.1 : 1.7} aria-hidden />{badge && <span className="tab-badge">{badge}</span>}</span>
      <span>{label ?? t(`nav.${n.id}`)}</span>
    </button>
  )
}

function Overlays() { return <><CommandPalette /><CaptureSheet /></> }

/* ---------------- Command palette (recognition over recall) ---------------- */
function CommandPalette() {
  const { commandOpen, setCommandOpen, setCaptureOpen, stopAll, agents, docs } = useStore()
  const t = useT()
  const [q, setQ] = useState(''); const [sel, setSel] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const nav = (id: PageId, param?: string) => { window.location.hash = `#/${id}${param ? '/' + param : ''}`; setCommandOpen(false) }
  const flat = useMemo(() => { const out: { title: string; path: string }[] = []; const walk = (ns: typeof docs) => ns.forEach((n) => { if (n.type !== 'folder') out.push({ title: n.title, path: n.path }); if (n.children) walk(n.children) }); walk(docs); return out }, [docs])
  const items = useMemo(() => {
    const acts = [
      { k: 'cap', label: t('capture.title'), hint: '⌘J', run: () => { setCommandOpen(false); setCaptureOpen(true) } },
      ...NAV.map((n) => ({ k: n.id, label: t('cmd.goto', { page: t(`nav.${n.id}`) }), hint: '', run: () => nav(n.id) })),
      { k: 'stop', label: t('cmd.stopAll'), hint: '', run: () => { stopAll(); setCommandOpen(false) } },
    ]
    const ag = agents.map((a) => ({ k: a.id, label: t('cmd.agent', { name: a.name }), hint: '', run: () => nav('chat', a.id) }))
    const dc = flat.map((d) => ({ k: d.path, label: t('cmd.doc', { title: d.title }), hint: '', run: () => nav('docs', d.path) }))
    const all = [...acts, ...ag, ...dc]
    const s = q.trim().toLowerCase()
    return (s ? all.filter((x) => x.label.toLowerCase().includes(s)) : all.slice(0, 9)).slice(0, 10)
  }, [q, t, agents, flat]) // eslint-disable-line
  useEffect(() => { setSel(0) }, [q, commandOpen])
  useEffect(() => { if (commandOpen) { setQ(''); setTimeout(() => inputRef.current?.focus(), 30) } }, [commandOpen])
  return (
    <Overlay open={commandOpen} onClose={() => setCommandOpen(false)} phoneSheet>
      <div className="cmd">
        <div className="cmd-input"><Search size={17} aria-hidden /><input ref={inputRef} data-autofocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('cmd.placeholder')} aria-label={t('cmd.placeholder')}
          onKeyDown={(e) => { if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(s + 1, items.length - 1)) } else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)) } else if (e.key === 'Enter') items[sel]?.run() }} /></div>
        <div className="cmd-list" role="listbox">
          {items.map((it, i) => (<button key={it.k} role="option" aria-selected={i === sel} className={cx('cmd-item', i === sel && 'sel')} onMouseEnter={() => setSel(i)} onClick={it.run}><span className="grow clamp-1" style={{ textAlign: 'left' }}>{it.label}</span>{it.hint && <Kbd>{it.hint}</Kbd>}</button>))}
          {!items.length && <div className="faint" style={{ padding: 'var(--s5)', textAlign: 'center' }}>{t('cmd.none')}</div>}
        </div>
      </div>
    </Overlay>
  )
}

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
