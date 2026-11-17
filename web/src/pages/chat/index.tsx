/**
 * 对话 (Chat) — the single question this screen answers:
 * 「我想让总管 / 某个 Agent（的某个会话）做点什么，或者问它点什么」
 *
 * Model: Agent → Sessions. Device CLIs (Claude Code, Codex, dsh) are natively multi-session (session id + working dir);
 * Chief has one long-lived session. A session can be started by you, by Chief, or on the device itself (discovered).
 * Chief can message any session; those messages are labelled "Chief →" so you always know who said what.
 *
 * Visual rules (DESIGN.md §5.1 de-noise): no bubbles for agent text, no icon plates, no boxes for informational
 * attachments (steps / writes / receipts are single grey lines). The only card on this screen is an actionable proposal.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Archive, ArrowLeft, Check, ChevronDown, ChevronRight, Circle, CornerDownRight, FileText, FolderGit2, Laptop, Lock, Mic, MoreHorizontal, Paperclip, Plus, Send, Sparkles, Square, Undo2 } from 'lucide-react'
import './chat.css'
import type { PageProps } from '../../App'
import type { Agent, ChatMsg, Session } from '../../data/types'
import { NOW, localIso } from '../../data/mock'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { relTime, fullDate } from '../../lib/format'
import { useBreakpoint } from '../../lib/router'
import { ProposalCard } from '../../features/ProposalCard'
import { Button, Dot, EmptyState, IconButton, Overlay, Skeleton, platformIcon, cx } from '../../ui'
import { extraChat, reply, suggestions } from './data'

type LocalMsg = ChatMsg & { stopped?: boolean; streaming?: boolean }
const nowIso = () => localIso(NOW)
const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
const ACTIVE_MS = 24 * 3600 * 1000
const isActive = (s: Session) => s.state === 'running' || s.state === 'waiting_user' || s.state === 'queued' || NOW.getTime() - new Date(s.lastAt).getTime() < ACTIVE_MS

function useLoading(ms = 280) {
  const [l, setL] = useState(true)
  useEffect(() => { const id = window.setTimeout(() => setL(false), ms); return () => window.clearTimeout(id) }, [ms])
  return l
}

export default function Page({ param, go }: PageProps) {
  const { agents, sessions: baseSessions, chat, lang, stopAgent, toast } = useStore()
  const t = useT()
  const bp = useBreakpoint()
  const phone = bp === 'phone'
  const loading = useLoading()
  const [extra, setExtra] = useState<Record<string, LocalMsg[]>>({})
  const [created, setCreated] = useState<Session[]>([])
  const [archived, setArchived] = useState<string[]>([])
  const [newFor, setNewFor] = useState<Agent | null>(null)
  const [streaming, setStreaming] = useState<{ sessionId: string; id: string } | null>(null)
  const run = useRef<{ sessionId: string; id: string; full: string; pos: number; step: number; t1?: number; t2?: number } | null>(null)

  const sessions = useMemo(() => [...baseSessions, ...created].map((s) => (archived.includes(s.id) ? { ...s, state: 'archived' as const } : s)), [baseSessions, created, archived])
  const ordered = useMemo(() => [...agents].sort((a, b) => (a.kind === 'super' ? -1 : b.kind === 'super' ? 1 : 0)), [agents])

  // route param: a session id, or an agent id (→ its most recent session)
  const bySession = sessions.find((s) => s.id === param)
  const byAgent = !bySession && param ? sessions.filter((s) => s.agentId === param && s.state !== 'archived').sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1))[0] : undefined
  const selected = bySession ?? byAgent ?? (phone ? undefined : sessions.find((s) => s.id === 'se_chief'))
  const selAgent = selected ? agents.find((a) => a.id === selected.agentId) : undefined

  const base = useCallback((s: Session): LocalMsg[] => {
    const all = [...chat, ...(s.id === 'se_chief' ? extraChat(lang) : [])].filter((m) => (m.sessionId ?? 'se_chief') === s.id)
    return all.sort((x, y) => (x.at < y.at ? -1 : 1))
  }, [chat, lang])
  const thread = useCallback((s: Session) => [...base(s), ...(extra[s.id] ?? [])], [base, extra])

  const patch = (sid: string, id: string, f: (m: LocalMsg) => LocalMsg) => setExtra((e) => ({ ...e, [sid]: (e[sid] ?? []).map((m) => (m.id === id ? f(m) : m)) }))
  const stopStream = useCallback((complete: boolean) => {
    const r = run.current; if (!r) return
    window.clearTimeout(r.t1); window.clearInterval(r.t2); run.current = null
    patch(r.sessionId, r.id, (m) => ({ ...m, streaming: false, ...(complete ? { text: r.full } : { stopped: r.pos < r.full.length }) }))
    setStreaming(null)
  }, [])
  useEffect(() => () => { const r = run.current; if (r) { window.clearTimeout(r.t1); window.clearInterval(r.t2) } }, [])

  const send = (s: Session, a: Agent, text: string) => {
    stopStream(true)
    const stamp = Date.now()
    const user: LocalMsg = { id: `u_${stamp}`, sessionId: s.id, role: 'user', from: 'you', text, at: nowIso() }
    // A running turn is never interrupted by a new message: it queues (DESIGN.md / platform §6.2).
    if (s.state === 'running' && s.agentId !== 'ag_chief') {
      setExtra((e) => ({ ...e, [s.id]: [...(e[s.id] ?? []), { ...user, queuedMsg: true } as LocalMsg] }))
      toast(t('chat.queued.toast'))
      return
    }
    const full = reply(lang, a.kind, a.name)
    const rid = `r_${stamp}`
    const agentMsg: LocalMsg = { id: rid, sessionId: s.id, role: 'agent', agentId: a.id, text: reduced() ? full : '', at: nowIso(), streaming: !reduced() }
    setExtra((e) => ({ ...e, [s.id]: [...(e[s.id] ?? []), user, agentMsg] }))
    if (reduced()) return
    const r = { sessionId: s.id, id: rid, full, pos: 0, step: lang === 'zh' ? 1 : 2 } as NonNullable<typeof run.current>
    run.current = r; setStreaming({ sessionId: s.id, id: rid })
    r.t1 = window.setTimeout(() => {
      r.t2 = window.setInterval(() => {
        r.pos = Math.min(r.full.length, r.pos + r.step)
        patch(r.sessionId, r.id, (m) => ({ ...m, text: r.full.slice(0, r.pos) }))
        if (r.pos >= r.full.length) stopStream(true)
      }, 50)
    }, 450)
  }

  const createSession = (a: Agent, title: string, cwd: string, writes: boolean) => {
    const s: Session = { id: `se_new_${Date.now()}`, agentId: a.id, title: title || t('chat.new.untitled'), cwd: cwd || undefined, state: 'idle', startedBy: 'you', writes, lastAt: nowIso() }
    setCreated((c) => [...c, s]); setNewFor(null); go('chat', s.id)
  }

  return (
    <div className={cx('page page-full chat', phone && 'chat-phone', bp === 'tablet' && 'chat-tablet')}>
      {(!phone || !selected) && (
        <SessionList agents={ordered} sessions={sessions} selectedId={selected?.id} loading={loading} onPick={(id) => go('chat', id)} onNew={setNewFor} />
      )}
      {selected && selAgent && (
        <Conversation key={selected.id} session={selected} agent={selAgent} sessions={sessions} msgs={thread(selected)} loading={loading} phone={phone}
          streaming={streaming?.sessionId === selected.id} onBack={() => go('chat')} onSend={(txt) => send(selected, selAgent, txt)}
          onStopStream={() => stopStream(false)} onStopAgent={() => stopAgent(selAgent.id)} go={go}
          onArchive={() => { setArchived((x) => [...x, selected.id]); toast(t('chat.archived.toast'), { undo: () => setArchived((x) => x.filter((y) => y !== selected.id)) }); go('chat', selAgent.id === 'ag_chief' ? 'se_chief' : undefined) }} />
      )}
      {newFor && <NewSession agent={newFor} sessions={sessions} onClose={() => setNewFor(null)} onCreate={createSession} />}
    </div>
  )
}

/* ---------------- session list: grouped by agent ---------------- */
function SessionList({ agents, sessions, selectedId, loading, onPick, onNew }: { agents: Agent[]; sessions: Session[]; selectedId?: string; loading: boolean; onPick: (id: string) => void; onNew: (a: Agent) => void }) {
  const t = useT()
  const { devices } = useStore()
  const [showOld, setShowOld] = useState<Record<string, boolean>>({})
  return (
    <nav className="chat-list" aria-label={t('chat.list.label')}>
      {loading ? (
        <div className="stack gap-4" style={{ padding: 'var(--s4)' }}>{[0, 1, 2, 3].map((i) => <div key={i} className="stack gap-2"><Skeleton w="40%" h={12} /><Skeleton w="85%" /></div>)}</div>
      ) : agents.map((a) => {
        const mine = sessions.filter((s) => s.agentId === a.id && s.state !== 'archived').sort((x, y) => (x.lastAt < y.lastAt ? 1 : -1))
        const active = mine.filter(isActive), older = mine.filter((s) => !isActive(s))
        const dev = devices.find((d) => d.id === a.deviceId)
        const multi = a.kind !== 'super'
        return (
          <section key={a.id} className="chat-group" aria-label={a.name}>
            <div className="chat-group-h">
              <Dot state={a.state} />
              <span className="grow clamp-1"><b>{a.name}</b>{dev && <span className="chat-group-dev"> · {dev.name}</span>}{!dev && multi && <span className="chat-group-dev"> · {t('chat.server')}</span>}</span>
              {multi && a.state !== 'offline' && <IconButton className="chat-group-add" icon={Plus} size={16} label={t('chat.new.for', { name: a.name })} onClick={() => onNew(a)} />}
            </div>
            <ul className="chat-sessions">
              {(a.kind === 'super' ? mine.slice(0, 1) : active).map((s) => <SessionRow key={s.id} s={s} sel={s.id === selectedId} onPick={onPick} chief={a.kind === 'super'} />)}
              {multi && !active.length && !older.length && <li className="chat-none">{a.state === 'offline' ? t('chat.list.offlineNone') : t('chat.list.none')}</li>}
              {multi && older.length > 0 && (
                <>
                  <li><button className="chat-more" aria-expanded={!!showOld[a.id]} onClick={() => setShowOld((o) => ({ ...o, [a.id]: !o[a.id] }))}>
                    {showOld[a.id] ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}{t('chat.list.older', { n: older.length })}</button></li>
                  {showOld[a.id] && older.map((s) => <SessionRow key={s.id} s={s} sel={s.id === selectedId} onPick={onPick} />)}
                </>
              )}
            </ul>
          </section>
        )
      })}
    </nav>
  )
}

function SessionRow({ s, sel, onPick, chief }: { s: Session; sel: boolean; onPick: (id: string) => void; chief?: boolean }) {
  const t = useT(); const lang = useLang()
  const status = s.state === 'waiting_user' ? t('chat.s.waiting') : s.state === 'running' ? t('chat.s.running') : s.state === 'queued' ? t('chat.s.queued') : null
  return (
    <li>
      <button className={cx('chat-srow', sel && 'chat-srow-sel')} aria-current={sel ? 'true' : undefined} onClick={() => onPick(s.id)}>
        <span className="grow chat-srow-main">
          <span className="chat-srow-title clamp-1">{chief ? t('chat.chief.title') : s.title}</span>
          <span className="chat-srow-sub clamp-1">
            {status && <span className={cx('chat-srow-state', s.state === 'waiting_user' && 'is-warn')}>{status}</span>}
            {status && ' · '}
            {s.startedBy === 'chief' ? t('chat.by.chief') : s.startedBy === 'device' ? t('chat.by.device') : chief ? t('chat.chief.sub') : t('chat.by.you')}
            {s.cwd && <> · <span className="chat-mono">{s.cwd.replace(/^~\/code\//, '')}</span></>}
          </span>
        </span>
        <time className="chat-srow-time" dateTime={s.lastAt}>{relTime(s.lastAt, lang)}</time>
      </button>
    </li>
  )
}

/* ---------------- conversation ---------------- */
function Conversation({ session, agent, sessions, msgs, loading, phone, streaming, onBack, onSend, onStopStream, onStopAgent, onArchive, go }: {
  session: Session; agent: Agent; sessions: Session[]; msgs: LocalMsg[]; loading: boolean; phone: boolean; streaming: boolean
  onBack: () => void; onSend: (t: string) => void; onStopStream: () => void; onStopAgent: () => void; onArchive: () => void; go: PageProps['go']
}) {
  const t = useT()
  const { devices } = useStore()
  const scroller = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState(false)
  const last = msgs[msgs.length - 1]
  useEffect(() => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight }, [msgs.length, last?.text, loading])
  const busy = session.state === 'running' || session.state === 'waiting_user' || agent.state === 'working' || agent.state === 'waiting_user'
  const dev = devices.find((d) => d.id === agent.deviceId)
  const chief = agent.kind === 'super'
  const writer = session.cwd && sessions.find((x) => x.cwd === session.cwd && x.writes && x.id !== session.id && x.state !== 'archived')

  return (
    <section className="chat-conv" aria-label={t('chat.conv.label', { name: chief ? agent.name : session.title })}>
      <header className="chat-head">
        {phone && <IconButton icon={ArrowLeft} label={t('chat.back')} onClick={onBack} />}
        <div className="grow chat-head-main">
          <h3 className="clamp-1">{chief ? agent.name : session.title}</h3>
          <div className="chat-head-meta clamp-1">
            <Dot state={agent.state} /> {t(`status.agent.${agent.state}`)}
            {!chief && <> · {agent.name}</>}
            {dev && <> · {dev.name}</>}
            {session.cwd && <> · <span className="chat-mono">{session.cwd}</span></>}
            {chief && agent.doing && <> · {agent.doing}</>}
          </div>
        </div>
        {busy && <Button size="sm" variant="ghost" icon={Square} onClick={onStopAgent} title={t('chat.stopAgent.hint')}>{t('chat.stop')}</Button>}
        {!chief && (
          <div className="chat-menu-wrap">
            <IconButton icon={MoreHorizontal} label={t('common.more')} aria-expanded={menu} onClick={() => setMenu(!menu)} />
            {menu && (
              <div className="chat-menu" role="menu" onMouseLeave={() => setMenu(false)}>
                {session.taskId && <button role="menuitem" onClick={() => go('console', 'tasks')}>{t('chat.menu.task')}</button>}
                <button role="menuitem" onClick={() => go('console')}>{t('chat.menu.agent')}</button>
                <button role="menuitem" onClick={() => { setMenu(false); onArchive() }}><Archive size={14} aria-hidden /> {t('chat.menu.archive')}</button>
              </div>
            )}
          </div>
        )}
      </header>

      {(session.startedBy !== 'you' || writer || session.engineRef) && !chief && (
        <div className="chat-context">
          {session.startedBy === 'chief' && <span><Sparkles size={13} aria-hidden /> {t('chat.ctx.chief')}</span>}
          {session.startedBy === 'device' && <span><Laptop size={13} aria-hidden /> {t('chat.ctx.device', { device: dev?.name ?? '' })}</span>}
          {session.writes ? <span><FolderGit2 size={13} aria-hidden /> {t('chat.ctx.writer')}</span> : writer ? <span><Lock size={13} aria-hidden /> {t('chat.ctx.readonly', { title: writer.title })}</span> : null}
        </div>
      )}

      <div className="chat-scroll" ref={scroller} role="log" aria-live="polite" aria-busy={streaming} aria-label={t('chat.log')}>
        {loading ? (
          <div className="chat-msgs stack gap-4"><Skeleton w="60%" h={18} /><Skeleton w="90%" h={40} /><Skeleton w="40%" h={18} /></div>
        ) : msgs.length === 0 ? (
          <EmptyState icon={CornerDownRight} title={t('chat.empty.title2')} body={t('chat.empty.body2', { name: agent.name })} />
        ) : (
          <div className="chat-msgs">{msgs.map((m, i) => <Message key={m.id} m={m} prev={msgs[i - 1]} chiefSession={chief} go={go} />)}</div>
        )}
      </div>
      <Composer agent={agent} session={session} empty={msgs.length === 0} streaming={streaming} onSend={onSend} onStop={onStopStream} />
    </section>
  )
}

/* ---------------- messages (no bubbles) ---------------- */
function Message({ m, prev, chiefSession, go }: { m: LocalMsg & { queuedMsg?: boolean }; prev?: LocalMsg; chiefSession: boolean; go: PageProps['go'] }) {
  const { agents, devices, lang } = useStore()
  const t = useT()
  const time = <time className="chat-time" dateTime={m.at} title={fullDate(m.at, lang)}>{relTime(m.at, lang)}</time>
  if (m.role === 'user') {
    if (m.from === 'chief') {
      // Chief speaking into another agent's session — visibly not you.
      return (
        <div className="chat-msg chat-msg-chief">
          <div className="chat-who"><Sparkles size={13} aria-hidden /><b>{t('chat.from.chief')}</b>{time}</div>
          <div className="chat-text">{m.text}</div>
        </div>
      )
    }
    return (
      <div className="chat-msg chat-msg-you">
        <div className="chat-you">{m.text}</div>
        <div className="chat-you-meta">{m.queuedMsg ? <span className="chat-queued">{t('chat.queued')}</span> : time}</div>
      </div>
    )
  }
  const agent = agents.find((a) => a.id === m.agentId)
  const device = m.executedOn ? devices.find((d) => d.id === m.executedOn!.deviceId) : undefined
  const sameAuthor = prev && prev.role === 'agent' && prev.agentId === m.agentId
  const showName = !sameAuthor && (chiefSession ? m.agentId !== 'ag_chief' : true)
  const DevIcon = device ? platformIcon[device.platform] : null
  return (
    <div className="chat-msg chat-msg-agent">
      {showName ? <div className="chat-who"><b>{agent?.name ?? t('common.agent')}</b>{time}</div> : null}
      {(m.text || m.streaming) && (
        <div className="chat-text">
          {m.text || <span className="faint">{t('chat.thinking')}</span>}
          {m.streaming && m.text && <span className="chat-caret" aria-hidden />}
          {m.stopped && <span className="chat-stopped"> {t('chat.stoppedMark')}</span>}
        </div>
      )}
      {m.executedOn && device && DevIcon && (
        <div className="chat-line" role="note" aria-label={t('chat.receipt')}><DevIcon size={14} aria-hidden />{t('chat.receipt.on', { device: device.name, summary: m.executedOn.summary })}</div>
      )}
      {m.card?.type === 'steps' && <Steps steps={m.card.steps} />}
      {m.card?.type === 'write' && <WriteLine card={m.card} go={go} />}
      {m.card?.type === 'proposal' && <ProposalSlot id={m.card.inboxId} />}
    </div>
  )
}

function Steps({ steps }: { steps: { label: string; state: 'done' | 'running' | 'pending' }[] }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const done = steps.filter((s) => s.state === 'done').length
  const run = steps.find((s) => s.state === 'running')
  return (
    <div className="chat-steps">
      <button className="chat-line chat-line-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        {run ? <Dot state="working" /> : <Check size={14} aria-hidden />}
        <span>{run ? t('chat.steps.summary', { done, total: steps.length, now: run.label }) : t('chat.steps.summaryDone', { done, total: steps.length })}</span>
        <ChevronDown size={14} className={cx('chat-chev', open && 'chat-chev-open')} aria-hidden />
      </button>
      {open && (
        <ol className="chat-steps-list" aria-label={t('chat.steps.label')}>
          {steps.map((s, i) => (
            <li key={i} className={cx('chat-step', `chat-step-${s.state}`)}>
              <span className="chat-step-ic">{s.state === 'done' ? <Check size={14} strokeWidth={2.5} aria-label={t('chat.steps.done')} /> : s.state === 'running' ? <Dot state="working" /> : <Circle size={12} aria-label={t('chat.steps.pending')} />}</span>
              <span>{s.label}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

function ProposalSlot({ id }: { id: string }) {
  const { inbox } = useStore()
  const t = useT()
  const item = inbox.find((i) => i.id === id)
  if (!item) return <div className="chat-line"><Check size={14} aria-hidden />{t('chat.proposal.handled')}</div>
  return <div className="chat-proposal"><ProposalCard item={item} compact /></div>
}

function WriteLine({ card, go }: { card: { docTitle: string; docPath: string; summary: string }; go: PageProps['go'] }) {
  const { toast } = useStore()
  const t = useT()
  const [undone, setUndone] = useState(false)
  return (
    <div className={cx('chat-line chat-write', undone && 'chat-write-undone')}>
      <FileText size={14} aria-hidden className="chat-write-ic" />
      <span className="grow">
        {t('chat.write.wrote')} <button className="chat-doc-link" onClick={() => go('docs', card.docPath)}>{card.docTitle}</button>
        <span className="faint"> — {card.summary}</span>
      </span>
      {undone ? <span className="faint">{t('chat.write.undone')}</span>
        : <button className="chat-undo" onClick={() => { setUndone(true); toast(t('toast.undone')) }}><Undo2 size={13} aria-hidden /> {t('common.undo')}</button>}
    </div>
  )
}

/* ---------------- composer ---------------- */
function Composer({ agent, session, empty, streaming, onSend, onStop }: { agent: Agent; session: Session; empty: boolean; streaming: boolean; onSend: (t: string) => void; onStop: () => void }) {
  const t = useT(); const lang = useLang()
  const { toast, online } = useStore()
  const [text, setText] = useState('')
  const ta = useRef<HTMLTextAreaElement>(null)
  const offline = agent.state === 'offline'
  const disabled = !online
  const fit = () => { const el = ta.current; if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 160)}px` }
  useEffect(fit, [text])
  const submit = () => { const v = text.trim(); if (!v || streaming || disabled) return; onSend(v); setText('') }
  const target = agent.kind === 'super' ? agent.name : session.title
  return (
    <div className="chat-composer">
      {empty && !text && (
        <div className="chat-suggest" role="group" aria-label={t('chat.suggest')}>
          {suggestions(lang, agent.kind).slice(0, 3).map((c) => <button key={c} onClick={() => { setText(c); ta.current?.focus() }}>{c}</button>)}
        </div>
      )}
      {(offline || session.state === 'running') && !disabled && (
        <div className="chat-note" role="status">{offline ? t('chat.offlineQueue', { name: agent.name }) : agent.kind !== 'super' ? t('chat.runningQueue') : null}</div>
      )}
      {disabled && <div className="chat-note" role="status">{t('chat.netOffline', { name: agent.name })}</div>}
      <div className={cx('chat-box', text && 'has-text')}>
        <textarea ref={ta} className="chat-input" rows={1} value={text} disabled={disabled} aria-label={t('chat.input.label', { name: target })} placeholder={t('chat.input.ph2', { name: target })}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit() } }} />
        <div className="chat-box-row">
          <IconButton icon={Paperclip} size={17} label={t('chat.attach')} disabled={disabled} onClick={() => toast(t('chat.soon'))} />
          <IconButton icon={Mic} size={17} label={t('chat.voice')} disabled={disabled} onClick={() => toast(t('chat.soon'))} />
          <span className="grow" />
          {streaming
            ? <Button size="sm" icon={Square} onClick={onStop}>{t('chat.stopGen')}</Button>
            : <Button size="sm" variant={text.trim() ? 'primary' : 'ghost'} icon={Send} disabled={disabled || !text.trim()} onClick={submit} title={t('chat.enterHint')}>{t('chat.send')}</Button>}
        </div>
      </div>
    </div>
  )
}

/* ---------------- new session ---------------- */
function NewSession({ agent, sessions, onClose, onCreate }: { agent: Agent; sessions: Session[]; onClose: () => void; onCreate: (a: Agent, title: string, cwd: string, writes: boolean) => void }) {
  const t = useT()
  const { devices } = useStore()
  const cli = agent.kind === 'cli' || agent.kind === 'device-bot'
  const dirs = Array.from(new Set(sessions.filter((s) => s.agentId === agent.id && s.cwd).map((s) => s.cwd!)))
  const [title, setTitle] = useState('')
  const [cwd, setCwd] = useState(dirs[0] ?? '')
  const [writes, setWrites] = useState(true)
  const writer = cwd ? sessions.find((s) => s.cwd === cwd && s.writes && s.state !== 'archived') : undefined
  const dev = devices.find((d) => d.id === agent.deviceId)
  return (
    <Overlay open onClose={onClose} title={t('chat.new.title', { name: agent.name })}>
      <div className="stack gap-4">
        {dev && <p className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{t('chat.new.where', { device: dev.name })}</p>}
        <div><label className="field-label" htmlFor="chat-new-title">{t('chat.new.name')}</label>
          <input id="chat-new-title" className="input" data-autofocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('chat.new.namePh')} /></div>
        {cli && (
          <div><label className="field-label" htmlFor="chat-new-cwd">{t('chat.new.cwd')}</label>
            <input id="chat-new-cwd" className="input chat-mono" list="chat-new-dirs" value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="~/code/…" />
            <datalist id="chat-new-dirs">{dirs.map((d) => <option key={d} value={d} />)}</datalist></div>
        )}
        {cli && (
          <fieldset className="chat-new-mode">
            <legend className="field-label">{t('chat.new.mode')}</legend>
            <label className={cx('chat-radio', writer && 'is-disabled')}><input type="radio" name="mode" checked={writes && !writer} disabled={!!writer} onChange={() => setWrites(true)} /><span><b>{t('chat.new.write')}</b><small>{writer ? t('chat.new.writeTaken', { title: writer.title }) : t('chat.new.writeHint')}</small></span></label>
            <label className="chat-radio"><input type="radio" name="mode" checked={!writes || !!writer} onChange={() => setWrites(false)} /><span><b>{t('chat.new.read')}</b><small>{t('chat.new.readHint')}</small></span></label>
          </fieldset>
        )}
        <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" onClick={() => onCreate(agent, title.trim(), cwd.trim(), writes && !writer)}>{t('chat.new.create')}</Button>
        </div>
      </div>
    </Overlay>
  )
}
