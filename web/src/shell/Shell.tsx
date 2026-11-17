import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Bell, CalendarDays, FileText, Inbox, LayoutDashboard, MessageCircle, Mic, Plus, Search, Settings, Network, Sparkles, type LucideIcon } from 'lucide-react'
import { PAGES, useBreakpoint, type PageId } from '../lib/router'
import { useStore } from '../lib/store'
import { useT } from '../lib/i18n'
import { Badge, Button, IconButton, Kbd, Overlay, Toasts, cx, Dot } from '../ui'
import { onNativeCapture, onNativeNavigate, scheduleReminders, setBadge } from '../lib/native'
import { NOW } from '../data/mock'

export const NAV: { id: PageId; icon: LucideIcon; primary: boolean }[] = [
  { id: 'today', icon: LayoutDashboard, primary: true },
  { id: 'inbox', icon: Inbox, primary: true },
  { id: 'chat', icon: MessageCircle, primary: true },
  { id: 'calendar', icon: CalendarDays, primary: true },
  { id: 'docs', icon: FileText, primary: true },
  { id: 'console', icon: Network, primary: false },
  { id: 'settings', icon: Settings, primary: false },
]

/** Global status strip: "what are my agents doing" without opening anything (Nielsen #1). */
function StatusStrip({ go }: { go: (p: PageId) => void }) {
  const { agents, devices } = useStore(); const t = useT()
  const working = agents.filter((a) => a.state === 'working').length
  const waiting = agents.filter((a) => a.state === 'waiting_user').length
  const onl = devices.filter((d) => d.state !== 'offline').length
  return (
    <button className="status-strip" onClick={() => go('console')} aria-label={t('shell.statusOpen')}>
      <span className="row gap-2"><Dot state={working ? 'working' : 'idle'} />{t('shell.working', { n: working })}</span>
      {waiting > 0 && <span className="row gap-2"><Dot state="waiting_user" />{t('shell.waiting', { n: waiting })}</span>}
      <span className="row gap-2 faint">{t('shell.devices', { n: onl, m: devices.length })}</span>
    </button>
  )
}

export function Shell({ page, go, children, detail }: { page: PageId; go: (p: PageId, param?: string) => void; children: ReactNode; detail?: ReactNode }) {
  const bp = useBreakpoint(); const t = useT()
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
        const idx = Number(e.key); if (idx >= 1 && idx <= 5) go(PAGES[idx - 1])
        if (e.key === '/') { e.preventDefault(); setCommandOpen(true) }
        if (e.key === 'c') { e.preventDefault(); setCaptureOpen(true) }
      }
    }
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k)
  }, [go, setCommandOpen, setCaptureOpen])

  const badgeFor = (id: PageId) => (id === 'inbox' ? (blocking ? <Badge n={blocking} tone="alert" /> : pending ? <Badge n={pending} tone="plain" /> : null) : null)

  if (bp === 'phone') {
    return (
      <div className="app app-phone">
        <header className="topbar-phone">
          <h2 className="grow clamp-1">{t(`nav.${page}`)}</h2>
          <StatusStrip go={go} />
          <IconButton icon={Search} label={t('shell.search')} onClick={() => setCommandOpen(true)} />
        </header>
        <main className="main" id="main">{children}</main>
        <nav className="tabbar" aria-label={t('shell.nav')}>
          {NAV.filter((n) => n.primary).slice(0, 2).map((n) => <TabItem key={n.id} n={n} active={page === n.id} go={go} badge={badgeFor(n.id)} />)}
          <button className="tab-capture" onClick={() => setCaptureOpen(true)} aria-label={t('capture.title')}><Plus size={24} strokeWidth={2.2} aria-hidden /></button>
          {NAV.filter((n) => n.primary).slice(2, 4).map((n) => <TabItem key={n.id} n={n} active={page === n.id} go={go} badge={badgeFor(n.id)} />)}
          <TabItem n={{ id: 'settings', icon: Settings, primary: false }} active={['settings', 'console', 'docs'].includes(page)} go={() => go('console')} label={t('nav.more')} />
        </nav>
        <Overlays />
        <Toasts items={toasts} onDismiss={dismissToast} />
      </div>
    )
  }

  const compact = bp === 'tablet'
  return (
    <div className={cx('app', compact && 'app-compact')}>
      <aside className="sidebar" aria-label={t('shell.nav')}>
        <div className="brand"><span className="brand-mark"><Sparkles size={16} strokeWidth={2} aria-hidden /></span>{!compact && <span>AnywhereAI</span>}</div>
        {!compact && (
          <button className="capture-cta" onClick={() => setCaptureOpen(true)}>
            <Plus size={16} aria-hidden /> <span className="grow" style={{ textAlign: 'left' }}>{t('capture.title')}</span><Kbd>⌘J</Kbd>
          </button>
        )}
        {compact && <IconButton icon={Plus} label={t('capture.title')} onClick={() => setCaptureOpen(true)} />}
        <nav className="side-nav">
          {NAV.filter((n) => n.primary).map((n, i) => <SideItem key={n.id} n={n} active={page === n.id} go={go} compact={compact} badge={badgeFor(n.id)} hint={String(i + 1)} />)}
          <div className="side-sep" />
          {NAV.filter((n) => !n.primary).map((n) => <SideItem key={n.id} n={n} active={page === n.id} go={go} compact={compact} badge={null} />)}
        </nav>
        <div className="grow" />
        {!compact && <button className="cmdk" onClick={() => setCommandOpen(true)}><Search size={14} aria-hidden /><span className="grow" style={{ textAlign: 'left' }}>{t('shell.search')}</span><Kbd>⌘K</Kbd></button>}
        {compact && <IconButton icon={Search} label={t('shell.search')} onClick={() => setCommandOpen(true)} />}
      </aside>
      <div className="content">
        <header className="topbar"><h2 className="grow clamp-1">{t(`nav.${page}`)}</h2><StatusStrip go={go} /><IconButton icon={Bell} label={t('shell.notifications')} onClick={() => go('inbox')} /></header>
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

function SideItem({ n, active, go, compact, badge, hint }: { n: (typeof NAV)[number]; active: boolean; go: (p: PageId) => void; compact: boolean; badge: ReactNode; hint?: string }) {
  const t = useT(); const I = n.icon
  return (
    <button className={cx('side-item', active && 'active')} onClick={() => go(n.id)} aria-current={active ? 'page' : undefined} title={compact ? t(`nav.${n.id}`) : undefined}>
      <I size={18} strokeWidth={1.8} aria-hidden />{!compact && <span className="grow" style={{ textAlign: 'left' }}>{t(`nav.${n.id}`)}</span>}
      {badge}{!compact && hint && !badge && <span className="side-hint">{hint}</span>}
    </button>
  )
}
function TabItem({ n, active, go, badge, label }: { n: (typeof NAV)[number]; active: boolean; go: (p: PageId) => void; badge?: ReactNode; label?: string }) {
  const t = useT(); const I = n.icon
  return (
    <button className={cx('tab', active && 'active')} onClick={() => go(n.id)} aria-current={active ? 'page' : undefined}>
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
    const ag = agents.map((a) => ({ k: a.id, label: t('cmd.agent', { name: a.name }), hint: '', run: () => nav('console') }))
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
          <div className="row gap-1"><IconButton icon={Mic} label={t('capture.voice')} /></div>
          <div className="row gap-2"><Button variant="ghost" onClick={() => setCaptureOpen(false)}>{t('common.cancel')}</Button><Button variant="primary" onClick={submit} disabled={!text.trim()}>{t('capture.save')} <Kbd>⌘↵</Kbd></Button></div>
        </div>
      </div>
    </Overlay>
  )
}
