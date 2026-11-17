/**
 * 对话 (Chat) — the single question this screen answers:
 * 「我想让总管 / 某个 Agent 做点什么，或者问它点什么」
 *
 * Desktop/tablet: session list (Chief pinned first) + current conversation. Phone: list first, tap → full-screen conversation (route param = agent id).
 * Trust calibration: statuses are always colour + text, agent writes carry the purple mark, device actions always name the device,
 * the user can stop a streaming reply (composer) or the agent itself (header).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Check, ChevronDown, Circle, FileText, Mic, MessageCircle, Paperclip, Radio, Send, Square, Undo2 } from 'lucide-react'
import './chat.css'
import type { PageProps } from '../../App'
import type { Agent, ChatMsg } from '../../data/types'
import { NOW, localIso } from '../../data/mock'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { relTime, fullDate } from '../../lib/format'
import { useBreakpoint } from '../../lib/router'
import { ProposalCard } from '../../features/ProposalCard'
import { AgentTile, Button, DeviceTile, Dot, EmptyState, IconButton, Kbd, Pill, Skeleton, StatusLabel, cx } from '../../ui'
import { extraChat, reply, suggestions } from './data'

type LocalMsg = ChatMsg & { stopped?: boolean; streaming?: boolean }
const nowIso = () => localIso(NOW)
const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

function useLoading(ms = 320) {
  const [l, setL] = useState(true)
  useEffect(() => { const id = window.setTimeout(() => setL(false), ms); return () => window.clearTimeout(id) }, [ms])
  return l
}

export default function Page({ param, go }: PageProps) {
  const { agents, chat, lang, stopAgent } = useStore()
  const bp = useBreakpoint()
  const phone = bp === 'phone'
  const loading = useLoading()
  const [extra, setExtra] = useState<Record<string, LocalMsg[]>>({})
  const [streaming, setStreaming] = useState<{ agentId: string; id: string } | null>(null)
  const run = useRef<{ agentId: string; id: string; full: string; pos: number; step: number; t1?: number; t2?: number } | null>(null)

  // order: Chief first, then the rest in given order
  const ordered = useMemo(() => [...agents].sort((a, b) => (a.kind === 'super' ? -1 : b.kind === 'super' ? 1 : 0)), [agents])
  const paramAgent = ordered.find((a) => a.id === param)
  const selected = paramAgent ?? (phone ? undefined : ordered[0])

  const base = useCallback((a: Agent): LocalMsg[] => {
    const all = a.kind === 'super' ? [...chat, ...extraChat(lang)] : chat.filter((m) => m.agentId === a.id)
    return all.sort((x, y) => (x.at < y.at ? -1 : 1))
  }, [chat, lang])
  const thread = useCallback((a: Agent) => [...base(a), ...(extra[a.id] ?? [])], [base, extra])

  const patch = (agentId: string, id: string, f: (m: LocalMsg) => LocalMsg) =>
    setExtra((e) => ({ ...e, [agentId]: (e[agentId] ?? []).map((m) => (m.id === id ? f(m) : m)) }))

  const stopStream = useCallback((complete: boolean) => {
    const r = run.current; if (!r) return
    window.clearTimeout(r.t1); window.clearInterval(r.t2)
    run.current = null
    patch(r.agentId, r.id, (m) => ({ ...m, streaming: false, ...(complete ? { text: r.full } : { stopped: r.pos < r.full.length }) }))
    setStreaming(null)
  }, [])
  useEffect(() => () => { const r = run.current; if (r) { window.clearTimeout(r.t1); window.clearInterval(r.t2) } }, [])

  const send = (agent: Agent, text: string) => {
    stopStream(true)
    const stamp = Date.now()
    const user: LocalMsg = { id: `u_${stamp}`, role: 'user', text, at: nowIso() }
    const full = reply(lang, agent.kind, agent.name)
    const rid = `r_${stamp}`
    const agentMsg: LocalMsg = { id: rid, role: 'agent', agentId: agent.id, text: reduced() ? full : '', at: nowIso(), streaming: !reduced() }
    setExtra((e) => ({ ...e, [agent.id]: [...(e[agent.id] ?? []), user, agentMsg] }))
    if (reduced()) return
    const r = { agentId: agent.id, id: rid, full, pos: 0, step: lang === 'zh' ? 1 : 2 } as NonNullable<typeof run.current>
    run.current = r
    setStreaming({ agentId: agent.id, id: rid })
    r.t1 = window.setTimeout(() => {          // short "thinking" beat, then ~20 chars/s (zh) / ~40 (en)
      r.t2 = window.setInterval(() => {
        r.pos = Math.min(r.full.length, r.pos + r.step)
        patch(r.agentId, r.id, (m) => ({ ...m, text: r.full.slice(0, r.pos) }))
        if (r.pos >= r.full.length) stopStream(true)
      }, 50)
    }, 450)
  }

  return (
    <div className={cx('page page-full chat', phone && 'chat-phone', bp === 'tablet' && 'chat-tablet')}>
      {(!phone || !selected) && (
        <SessionList agents={ordered} selectedId={selected?.id} loading={loading} thread={thread} onPick={(id) => go('chat', id)} />
      )}
      {selected && (
        <Conversation key={selected.id} agent={selected} msgs={thread(selected)} loading={loading} phone={phone}
          streaming={streaming?.agentId === selected.id ? streaming : null}
          onBack={() => go('chat')} onSend={(txt) => send(selected, txt)} onStopStream={() => stopStream(false)}
          onStopAgent={() => stopAgent(selected.id)} go={go} />
      )}
    </div>
  )
}

/* ---------------- session list ---------------- */
function SessionList({ agents, selectedId, loading, thread, onPick }: { agents: Agent[]; selectedId?: string; loading: boolean; thread: (a: Agent) => LocalMsg[]; onPick: (id: string) => void }) {
  const t = useT()
  return (
    <nav className="chat-list" aria-label={t('chat.list.label')}>
      {loading ? (
        <div className="stack gap-4" style={{ padding: 'var(--s4)' }}>{[0, 1, 2, 3].map((i) => <div key={i} className="row gap-3"><Skeleton w={36} h={36} /><div className="grow stack gap-2"><Skeleton w="50%" /><Skeleton w="85%" h={12} /></div></div>)}</div>
      ) : (
        <ul className="chat-list-ul">
          {agents.map((a) => {
            const m = thread(a); const last = m[m.length - 1]
            const line = last ? last.text : a.doing ?? a.role
            return (
              <li key={a.id}>
                <button className={cx('chat-row', a.id === selectedId && 'chat-row-sel', a.state === 'offline' && 'chat-row-off')} aria-current={a.id === selectedId ? 'true' : undefined} onClick={() => onPick(a.id)}>
                  <AgentTile agent={a} />
                  <span className="grow chat-row-main">
                    <span className="row gap-2"><b className="clamp-1">{a.name}</b>{a.kind === 'super' && <span className="chat-pin">{t('chat.list.pinned')}</span>}</span>
                    <StatusLabel state={a.state} />
                    <span className="chat-row-last clamp-1">{line}</span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </nav>
  )
}

/* ---------------- conversation ---------------- */
function Conversation({ agent, msgs, loading, phone, streaming, onBack, onSend, onStopStream, onStopAgent, go }: {
  agent: Agent; msgs: LocalMsg[]; loading: boolean; phone: boolean; streaming: { id: string } | null; onBack: () => void; onSend: (t: string) => void
  onStopStream: () => void; onStopAgent: () => void; go: PageProps['go']
}) {
  const t = useT()
  const scroller = useRef<HTMLDivElement>(null)
  const last = msgs[msgs.length - 1]
  useEffect(() => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight }, [msgs.length, last?.text, loading])
  const canStop = agent.state === 'working' || agent.state === 'waiting_user'

  return (
    <section className="chat-conv" aria-label={t('chat.conv.label', { name: agent.name })}>
      <header className="chat-head">
        {phone && <IconButton icon={ArrowLeft} label={t('chat.back')} onClick={onBack} />}
        <AgentTile agent={agent} />
        <div className="grow chat-head-main">
          <div className="row gap-3 wrap"><b className="clamp-1">{agent.name}</b><StatusLabel state={agent.state} /></div>
          <div className="chat-doing clamp-1">{agent.doing ?? agent.role}</div>
        </div>
        <Button size="sm" icon={Square} disabled={!canStop} onClick={onStopAgent} title={canStop ? t('chat.stopAgent.hint') : t('chat.stopAgent.none')}>{t('chat.stop')}</Button>
      </header>
      {agent.kind === 'super' && <LiveBar />}
      <div className="chat-scroll" ref={scroller} role="log" aria-live="polite" aria-busy={!!streaming} aria-label={t('chat.log')}>
        {loading ? (
          <div className="stack gap-4"><Skeleton w="60%" h={44} /><Skeleton w="75%" h={72} /></div>
        ) : msgs.length === 0 ? (
          <EmptyState icon={MessageCircle} title={t('chat.empty.title', { name: agent.name })} body={t('chat.empty.body')} />
        ) : (
          <div className="chat-msgs">{msgs.map((m) => <Message key={m.id} m={m} go={go} />)}</div>
        )}
      </div>
      <Composer agent={agent} streaming={!!streaming} onSend={onSend} onStop={onStopStream} />
    </section>
  )
}

/** Chief-only: "what the Chief knows about the field right now" — device roster with the in-use device marked. */
function LiveBar() {
  const { devices, tasks } = useStore()
  const t = useT()
  const [open, setOpen] = useState(false)
  const online = devices.filter((d) => d.state !== 'offline').length
  const running = tasks.filter((x) => ['running', 'waiting_user', 'waiting_device', 'review'].includes(x.state)).length
  return (
    <div className="chat-live">
      <button className="chat-live-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Radio size={14} aria-hidden /><span className="grow clamp-1">{t('chat.live.summary', { n: online, m: running })}</span>
        <ChevronDown size={14} className={cx('chat-chev', open && 'chat-chev-open')} aria-hidden />
      </button>
      {open && (
        <ul className="chat-roster" aria-label={t('chat.live.roster')}>
          {devices.map((d) => (
            <li key={d.id} className="chat-roster-row">
              <DeviceTile platform={d.platform} size="sm" />
              <span className="grow stack"><b className="clamp-1">{d.name}</b><StatusLabel kind="device" state={d.state} /></span>
              {d.active && <Pill tone="info">{t('chat.live.inUse')}{d.focusApp ? ` · ${d.focusApp}` : ''}</Pill>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/* ---------------- messages ---------------- */
function Message({ m, go }: { m: LocalMsg; go: PageProps['go'] }) {
  const { agents, devices, lang } = useStore()
  const t = useT()
  if (m.role === 'user') {
    return (
      <div className="chat-msg chat-msg-user">
        <div className="chat-bubble chat-bubble-user">{m.text}</div>
        <time className="chat-time" dateTime={m.at} title={fullDate(m.at, lang)}>{relTime(m.at, lang)}</time>
      </div>
    )
  }
  const agent = agents.find((a) => a.id === m.agentId)
  const device = m.executedOn ? devices.find((d) => d.id === m.executedOn!.deviceId) : undefined
  return (
    <div className="chat-msg chat-msg-agent">
      {agent && <AgentTile agent={agent} size="sm" />}
      <div className="chat-msg-body">
        <div className="row gap-2 chat-meta"><b>{agent?.name ?? t('common.agent')}</b><time className="faint" dateTime={m.at} title={fullDate(m.at, lang)}>{relTime(m.at, lang)}</time></div>
        {(m.text || m.streaming) && (
          <div className="chat-bubble">
            {m.text || <span className="faint">{t('chat.thinking')}</span>}
            {m.streaming && m.text && <span className="chat-caret" aria-hidden />}
            {m.stopped && <div className="chat-stopped">{t('chat.stoppedMark')}</div>}
          </div>
        )}
        {m.card?.type === 'steps' && <Steps steps={m.card.steps} />}
        {m.card?.type === 'proposal' && <ProposalSlot id={m.card.inboxId} />}
        {m.card?.type === 'write' && <WriteCard card={m.card} go={go} />}
        {m.executedOn && device && (
          <div className="chat-receipt" role="note" aria-label={t('chat.receipt')}>
            <DeviceTile platform={device.platform} size="sm" />
            <span className="grow">{t('chat.receipt.on', { device: device.name, summary: m.executedOn.summary })}</span>
          </div>
        )}
      </div>
    </div>
  )
}

function Steps({ steps }: { steps: { label: string; state: 'done' | 'running' | 'pending' }[] }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const done = steps.filter((s) => s.state === 'done').length
  const run = steps.find((s) => s.state === 'running')
  const summary = run ? t('chat.steps.summary', { done, total: steps.length, now: run.label }) : t('chat.steps.summaryDone', { done, total: steps.length })
  return (
    <div className="chat-steps">
      <button className="chat-steps-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        {run ? <Dot state="working" /> : <Check size={14} aria-hidden />}
        <span className="grow">{summary}</span>
        <ChevronDown size={14} className={cx('chat-chev', open && 'chat-chev-open')} aria-hidden />
      </button>
      {open && (
        <ol className="chat-steps-list" aria-label={t('chat.steps.label')}>
          {steps.map((s, i) => (
            <li key={i} className={cx('chat-step', `chat-step-${s.state}`)}>
              <span className="chat-step-ic">{s.state === 'done' ? <Check size={14} strokeWidth={2.5} aria-label={t('chat.steps.done')} /> : s.state === 'running' ? <Dot state="working" /> : <Circle size={14} aria-label={t('chat.steps.pending')} />}</span>
              <span>{s.state === 'running' ? t('chat.steps.running', { label: s.label }) : s.label}</span>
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
  if (!item) return <div className="chat-handled"><Check size={14} aria-hidden />{t('chat.proposal.handled')}</div>
  return <ProposalCard item={item} compact />
}

function WriteCard({ card, go }: { card: { docTitle: string; docPath: string; summary: string }; go: PageProps['go'] }) {
  const { toast } = useStore()
  const t = useT()
  const [undone, setUndone] = useState(false)
  return (
    <div className={cx('chat-write', undone && 'chat-write-undone')}>
      <div className="row gap-2"><FileText size={14} aria-hidden /><span className="agent-mark">{t('chat.write.label')}</span>
        <button className="chat-doc-link clamp-1" onClick={() => go('docs', card.docPath)}>{card.docTitle}</button></div>
      <p className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{card.summary}</p>
      <div className="row gap-2">
        {undone ? <span className="faint" style={{ fontSize: 'var(--fs-sm)' }}>{t('chat.write.undone')}</span>
          : <Button size="sm" variant="ghost" icon={Undo2} onClick={() => { setUndone(true); toast(t('toast.undone')) }}>{t('common.undo')}</Button>}
      </div>
    </div>
  )
}

/* ---------------- composer ---------------- */
function Composer({ agent, streaming, onSend, onStop }: { agent: Agent; streaming: boolean; onSend: (t: string) => void; onStop: () => void }) {
  const t = useT(); const lang = useLang()
  const { toast, online } = useStore()
  const [text, setText] = useState('')
  const ta = useRef<HTMLTextAreaElement>(null)
  const offline = agent.state === 'offline'
  const disabled = offline || !online
  const chips = suggestions(lang, agent.kind).slice(0, 3)

  const fit = () => { const el = ta.current; if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 140)}px` }
  useEffect(fit, [text])

  const submit = () => {
    const v = text.trim(); if (!v || streaming || disabled) return
    onSend(v); setText('')
  }
  return (
    <div className="chat-composer">
      {!disabled && !text && (
        <div className="chat-chips" role="group" aria-label={t('chat.suggest')}>
          {chips.map((c) => <button key={c} className="chat-chip" onClick={() => { setText(c); ta.current?.focus() }}>{c}</button>)}
        </div>
      )}
      {disabled && <div className="chat-offline" role="status">{t(offline ? 'chat.offline' : 'chat.netOffline', { name: agent.name })}</div>}
      <div className="chat-inputrow">
        <IconButton icon={Paperclip} label={t('chat.attach')} disabled={disabled} onClick={() => toast(t('chat.soon'))} />
        <IconButton icon={Mic} label={t('chat.voice')} disabled={disabled} onClick={() => toast(t('chat.soon'))} />
        <textarea ref={ta} className="chat-input" rows={1} value={text} disabled={disabled} aria-label={t('chat.input.label', { name: agent.name })} placeholder={t('chat.input.ph', { name: agent.name })}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit() } }} />
        {streaming
          ? <Button className="chat-act" icon={Square} onClick={onStop} aria-label={t('chat.stopGen')} title={t('chat.stopGen')}><span className="chat-act-label">{t('chat.stop')}</span></Button>
          : <Button className="chat-act" variant="primary" icon={Send} disabled={disabled || !text.trim()} onClick={submit} aria-label={t('chat.send')}><span className="chat-act-label">{t('chat.send')}</span></Button>}
      </div>
      <div className="chat-hint faint"><Kbd>Enter</Kbd> {t('chat.send')} · <Kbd>Shift</Kbd><Kbd>Enter</Kbd> {t('chat.newline')}</div>
    </div>
  )
}
