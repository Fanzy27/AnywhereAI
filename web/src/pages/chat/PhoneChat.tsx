/**
 * Phone (iOS-first) chat chrome — 2026-11-25 redesign (docs/frontend/mobile-redesign-2026-11-25.md §3.2).
 *  - PhoneChatList: Messages-style list — large title, search, a row of Agent avatars, two-line session rows.
 *  - PhonePush: the conversation is pushed over the list (slide-in) and can be dismissed by an edge swipe.
 *  - PhoneConvBar: the conversation's own navigation bar ("‹ Chat", centred title + Agent · device, "…").
 *  - PhoneActionSheet: an iOS action sheet for the "…" menu.
 * Desktop/tablet never render these.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Cpu } from 'lucide-react'
import { Bot, ChevronLeft, Ellipsis, Plus, Search, Server, SquarePen, Terminal, X } from '../../ui/icons'
import type { Agent, Session } from '../../data/types'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { relTime } from '../../lib/format'
import { BotAvatar, BrandIcon, Button, brandOfAgent, cx, isQuietCatAgent, resolveBotAvatar } from '../../ui'
import { chatListSessions, isBot } from '../../features/chat/botUi'
import { sessionTitle } from '../../features/chat/sessionTitle'
import { createPortal } from 'react-dom'
import './phone-chat.css'

/* ---------- agent identity ---------- */
export function agentTone(agent?: Agent): string {
  if (!agent) return 'tone-slate'
  if (agent.kind === 'super') return 'tone-chief'
  const id = (agent.id + ' ' + agent.name).toLowerCase()
  if (id.includes('claude')) return 'tone-claude'
  if (id.includes('codex')) return 'tone-codex'
  if (id.includes('dsh')) return 'tone-dsh'
  if (isQuietCatAgent(agent)) return `tone-cat-${resolveBotAvatar(agent).tone}`
  if (agent.kind === 'server-bot') return 'tone-teal'
  if (agent.kind === 'device-bot') return 'tone-green'
  return 'tone-slate'
}
function AgentGlyph({ agent, size }: { agent?: Agent; size: number }) {
  // Chief and platform Bots use the Quiet Cat Clan silhouettes; vendor CLIs keep their vendor marks.
  if (isQuietCatAgent(agent)) return <BotAvatar agent={agent} size={Math.round(size * 1.12)} />
  const brand = brandOfAgent(agent)
  if (brand) return <BrandIcon brand={brand} variant="mono" size={Math.round(size * 1.05)} />
  const Icon = agent?.kind === 'cli' ? Terminal : agent?.kind === 'external' ? Cpu : agent?.kind === 'server-bot' ? Server : Bot
  return <Icon size={size} strokeWidth={1.9} aria-hidden />
}

/* ---------- list ---------- */
export function PhoneChatList({ agents, sessions, unread, previews, liveOn, noDeviceAgent, onDismissNoDevice, onConnectDevices, onConnectServer, onPick, onPickAgent, onAddBot, onNew, newDisabled }: {
  agents: Agent[]; sessions: Session[]; unread: Record<string, boolean>; previews: Record<string, string>
  liveOn?: boolean; noDeviceAgent?: Agent | null; onDismissNoDevice?: () => void
  onConnectDevices?: () => void; onConnectServer?: () => void
  onPick: (id: string) => void; onPickAgent: (agent: Agent) => void; onAddBot: () => void
  /** "New conversation" on the large-title row (iOS Messages): there is no separate bar above the title. */
  onNew?: () => void; newDisabled?: boolean
}) {
  const t = useT(); const lang = useLang(); const { devices } = useStore()
  const [q, setQ] = useState('')
  const active = useMemo(() => sessions.filter((s) => s.state !== 'archived'), [sessions])
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase()
    // Bots' single conversations are reached from the avatar row, not listed (same rule as the desktop list).
    const all = chatListSessions(active, agents).sort((a, b) => b.lastAt.localeCompare(a.lastAt))
    if (!needle) return all
    return all.filter((s) => sessionTitle(s.title, t).toLowerCase().includes(needle) || (previews[s.id] ?? '').toLowerCase().includes(needle))
  }, [active, agents, q, previews, t])
  const waitingAgent = (a: Agent) => active.some((s) => s.agentId === a.id && (s.state === 'waiting_user' || (s.pendingCount ?? 0) > 0))
  const deviceOf = (a?: Agent) => (a?.deviceId ? devices.find((d) => d.id === a.deviceId) : undefined) ?? (a ? devices.find((d) => a.id.startsWith(d.id + ':')) : undefined)

  return (
    <nav className="ph-chat-list" aria-label={t('chat.list.label')}>
      <div className="ph-list-head">
        <h1 className="phone-large-title">{t('nav.chat')}</h1>
        {onNew && <button type="button" className="ph-icon-btn ph-list-new" onClick={onNew} disabled={newDisabled} aria-label={t('chat.new.button')}><SquarePen size={23} strokeWidth={2} aria-hidden /></button>}
      </div>
      <label className="ph-search">
        <Search size={17} strokeWidth={2} aria-hidden />
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('chat.ph.search')} aria-label={t('chat.ph.search')} enterKeyHint="search" />
        {q && <button type="button" className="ph-search-clear" aria-label={t('common.close')} onClick={() => setQ('')}><X size={14} strokeWidth={2.4} /></button>}
      </label>
      {!q && <div className="ph-agents" role="list" aria-label={t('chat.agents')}>
        {agents.map((a) => {
          const offline = a.state === 'offline' || deviceOf(a)?.state === 'offline'
          return (
            <button key={a.id} type="button" role="listitem" className="ph-agent" onClick={() => onPickAgent(a)}
              aria-label={`${a.name}${waitingAgent(a) ? ' · ' + t('chat.s.waiting') : ''}`}>
              <span className={cx('ph-avatar', agentTone(a), waitingAgent(a) && 'is-waiting')}>
                <AgentGlyph agent={a} size={24} />
                <span className={cx('ph-presence', offline ? 'is-off' : a.state === 'working' ? 'is-busy' : 'is-on')} />
              </span>
              <span className="ph-agent-name">{a.name.split(' · ').pop()}</span>
            </button>
          )
        })}
        <button type="button" role="listitem" className="ph-agent" onClick={onAddBot} aria-label={t('chat.bot.add')}>
          <span className="ph-avatar tone-add"><Plus size={24} strokeWidth={1.9} aria-hidden /></span>
          <span className="ph-agent-name">{t('chat.ph.new')}</span>
        </button>
      </div>}
      {noDeviceAgent && (
        <div className="stack gap-2" role="status" style={{ padding: '12px 16px', margin: '0 16px 8px', borderRadius: 12, background: 'var(--bg-2)', border: '1px solid var(--line)' }}>
          <div className="row between gap-2" style={{ alignItems: 'center' }}>
            <strong style={{ fontSize: 13.5 }}>{t('live.chat.needDevice.title')}</strong>
            {onDismissNoDevice && (
              <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={onDismissNoDevice}><X size={14} aria-hidden /></button>
            )}
          </div>
          <p className="settings-hint" style={{ margin: 0 }}>{t('live.chat.needDevice.body', { name: noDeviceAgent.name })}</p>
          <div>
            <Button size="sm" variant="primary" onClick={() => { if (onConnectDevices) onConnectDevices(); else window.location.hash = '#/settings/devices' }}>
              {t('live.chat.empty.connectDevice')}
            </Button>
          </div>
        </div>
      )}
      <ul className="ph-sessions">
        {rows.map((s) => {
          const a = agents.find((x) => x.id === s.agentId)
          const waiting = s.state === 'waiting_user' || (s.pendingCount ?? 0) > 0
          const running = s.state === 'running'
          const status = waiting ? t('chat.s.waiting') : running ? t('chat.s.running') : ''
          const preview = previews[s.id] || a?.name || ''
          return (
            <li key={s.id}>
              <button type="button" className="ph-session chat-session-item" data-session={s.id} onClick={() => onPick(s.id)}>
                <span className={cx('ph-session-icon', agentTone(a))}><AgentGlyph agent={a} size={20} /></span>
                <span className="ph-session-copy">
                  <span className="ph-session-l1">
                    <b className={cx(unread[s.id] && 'is-unread')}>{sessionTitle(s.title, t)}</b>
                    <time dateTime={s.lastAt}>{relTime(s.lastAt, lang).replace(/ ?(ago|前)$/, '')}</time>
                  </span>
                  <span className="ph-session-l2">
                    <span className="ph-session-preview">{status && <em className={cx(waiting ? 'is-waiting' : 'is-running')}>{status}</em>}{status && ' · '}{preview}</span>
                    {unread[s.id] && <span className="ph-unread" role="img" aria-label={t('cx.unread')} />}
                  </span>
                </span>
              </button>
            </li>
          )
        })}
        {rows.length === 0 && (
          <li className="ph-none">
            {q ? t('chat.ph.noMatch') : agents.length === 0 ? (
              <div className="stack gap-2" style={{ alignItems: 'center' }}>
                <strong style={{ color: 'var(--text)' }}>{t('live.chat.empty.noAgents.title')}</strong>
                <span className="settings-hint">{t('live.chat.empty.noAgents.body')}</span>
                <div className="row gap-2 wrap" style={{ justifyContent: 'center', marginTop: 4 }}>
                  <Button size="sm" variant="primary" onClick={() => {
                    if (liveOn) { if (onConnectDevices) onConnectDevices(); else window.location.hash = '#/settings/devices' }
                    else { if (onConnectServer) onConnectServer(); else window.location.hash = '#/settings/server' }
                  }}>
                    {t(liveOn ? 'live.chat.empty.connectDevice' : 'live.chat.empty.connectServer')}
                  </Button>
                </div>
              </div>
            ) : t('chat.list.none')}
          </li>
        )}
      </ul>
    </nav>
  )
}

/* ---------- pushed conversation layer with edge-swipe back ---------- */
export function PhonePush({ children, onBack, pushKey }: { children: ReactNode; onBack: () => void; pushKey: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const back = useRef(onBack)
  back.current = onBack
  // Slide in once per pushed page (not on every re-render of the same conversation).
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    el.classList.remove('is-entering'); void el.offsetWidth; el.classList.add('is-entering')
    const done = () => el.classList.remove('is-entering')
    el.addEventListener('animationend', done, { once: true })
    return () => el.removeEventListener('animationend', done)
  }, [pushKey])
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let startX = 0, startY = 0, dx = 0, tracking = false, decided = false
    const width = () => el.getBoundingClientRect().width || window.innerWidth
    const set = (x: number, anim: boolean) => {
      el.style.transition = anim ? 'transform .32s cubic-bezier(.32,.72,0,1)' : 'none'
      el.style.transform = x > 0 ? `translate3d(${x}px,0,0)` : ''
      el.parentElement?.style.setProperty('--ph-push-progress', String(Math.min(1, x / width())))
    }
    const start = (e: TouchEvent) => {
      const p = e.touches[0]
      if (!p || e.touches.length > 1 || p.clientX > 24) return
      startX = p.clientX; startY = p.clientY; dx = 0; tracking = true; decided = false
    }
    const move = (e: TouchEvent) => {
      if (!tracking) return
      const p = e.touches[0]; if (!p) return
      const x = p.clientX - startX, y = p.clientY - startY
      if (!decided) {
        if (Math.abs(x) < 6 && Math.abs(y) < 6) return
        decided = true
        if (Math.abs(y) > Math.abs(x) || x < 0) { tracking = false; return }
        el.classList.add('is-dragging')
      }
      dx = Math.max(0, x)
      if (e.cancelable) e.preventDefault()
      set(dx, false)
    }
    const end = () => {
      if (!tracking) return
      tracking = false
      el.classList.remove('is-dragging')
      if (!decided) return
      if (dx > width() * 0.33) {
        set(width(), true)
        window.setTimeout(() => { back.current(); el.style.transform = ''; el.style.transition = ''; el.parentElement?.style.removeProperty('--ph-push-progress') }, 300)
      } else set(0, true)
    }
    el.addEventListener('touchstart', start, { passive: true })
    el.addEventListener('touchmove', move, { passive: false })
    el.addEventListener('touchend', end)
    el.addEventListener('touchcancel', end)
    return () => {
      el.removeEventListener('touchstart', start)
      el.removeEventListener('touchmove', move)
      el.removeEventListener('touchend', end)
      el.removeEventListener('touchcancel', end)
    }
  }, [])
  return <div ref={ref} className="ph-push">{children}</div>
}

/* ---------- conversation navigation bar ---------- */
export function PhoneConvBar({ title, agent, onBack, actions }: {
  title: string; agent?: Agent; onBack: () => void
  actions?: { label: string; onClick: () => void; danger?: boolean }[]
}) {
  const t = useT(); const { devices } = useStore()
  const [sheet, setSheet] = useState(false)
  const device = agent ? (agent.deviceId ? devices.find((d) => d.id === agent.deviceId) : undefined) ?? devices.find((d) => agent.id.startsWith(d.id + ':')) : undefined
  const offline = agent?.state === 'offline' || device?.state === 'offline'
  const sub = agent ? [agent.name, isBot(agent) ? t('chat.bot.badge') : device?.name ?? agent.deviceName].filter(Boolean).join(' · ') : ''
  return (
    <header className="ph-conv-bar">
      <button type="button" className="phone-back" onClick={onBack} aria-label={t('chat.back')}><ChevronLeft size={26} strokeWidth={2.2} aria-hidden /><span>{t('nav.chat')}</span></button>
      <div className="ph-conv-title">
        <b className="clamp-1">{title}</b>
        {sub && <span className="clamp-1"><span className={cx('ph-status-dot', !offline && 'is-on')} />{sub}</span>}
      </div>
      <div className="ph-conv-end">
        {actions && actions.length > 0 && <button type="button" className="ph-icon-btn" aria-label={t('chat.ph.actions')} onClick={() => setSheet(true)}><Ellipsis size={24} strokeWidth={2} aria-hidden /></button>}
      </div>
      {actions && <PhoneActionSheet open={sheet} onClose={() => setSheet(false)} title={title} actions={actions} />}
    </header>
  )
}

/* ---------- iOS action sheet ---------- */
export function PhoneActionSheet({ open, onClose, title, actions }: {
  open: boolean; onClose: () => void; title?: string
  actions: { label: string; onClick: () => void; danger?: boolean }[]
}) {
  const t = useT()
  useEffect(() => {
    if (!open) return
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k)
  }, [open, onClose])
  if (!open) return null
  return createPortal(
    <div className="ph-action-layer" role="presentation" onClick={onClose}>
      <div className="ph-action-sheet" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="ph-action-group">
          {title && <div className="ph-action-title clamp-1">{title}</div>}
          {actions.map((a) => <button key={a.label} type="button" className={cx('ph-action', a.danger && 'is-danger')} onClick={() => { onClose(); a.onClick() }}>{a.label}</button>)}
        </div>
        <button type="button" className="ph-action ph-action-cancel" onClick={onClose}>{t('common.cancel')}</button>
      </div>
    </div>, document.body)
}
