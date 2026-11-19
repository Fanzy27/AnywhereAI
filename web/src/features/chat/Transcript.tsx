/** Transcript: renders folded AgentEvent nodes. Quiet by default — one grey line per process step, detail on demand. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AlertCircle, ArrowDown, Brain, Check, ChevronDown, Copy, Bot, FilePen, FileText, Flag, Globe, ListChecks, Search, Sparkles, Terminal, Wrench, X } from 'lucide-react'
import { useStore } from '../../lib/store'
import { useT } from '../../lib/i18n'
import { fullDate, relTime } from '../../lib/format'
import { isProcessNode, type AgentGroupNode, type DiffFile, type ToolNode, type TNode } from '../../lib/agentEvents'
import { Dot, cx, platformIcon } from '../../ui'
import { ProposalCard } from '../ProposalCard'
import type { PageProps } from '../../App'
import './chat-ext.css'

type ProcNode = Extract<TNode, { k: 'thought' | 'tool' | 'plan' | 'agent' }>
const FOLD_CHARS = 1500, FOLD_LINES = 25

/* ---------- tiny markdown: fenced code, inline code, bold. No HTML is ever injected. ---------- */
function inline(s: string): ReactNode[] {
  return s.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g).map((p, i) => p.startsWith('`') && p.length > 2 ? <code key={i} className="cx-code">{p.slice(1, -1)}</code> : p.startsWith('**') && p.length > 4 ? <b key={i}>{p.slice(2, -2)}</b> : p)
}
export function Rich({ text }: { text: string }) {
  const t = useT()
  const parts = useMemo(() => text.split(/```([^\n]*)\n([\s\S]*?)(?:```|$)/g), [text])
  const out: ReactNode[] = []
  for (let i = 0; i < parts.length; i += 3) {
    if (parts[i]) out.push(<span key={`t${i}`}>{inline(parts[i])}</span>)
    if (i + 2 < parts.length) out.push(<pre key={`c${i}`} className="cx-pre" tabIndex={0}><button type="button" className="cx-copy" aria-label={t('cx.copy')} onClick={() => void navigator.clipboard?.writeText(parts[i + 2])}><Copy size={13} aria-hidden /></button>{parts[i + 1] && <span className="cx-lang">{parts[i + 1]}</span>}<code>{parts[i + 2]}</code></pre>)
  }
  return <>{out}</>
}

/* ---------- line diff (LCS, fine for the sizes an edit tool reports) ---------- */
type DL = { k: ' ' | '+' | '-'; s: string }
export function lineDiff(a: string, b: string): DL[] {
  const x = a ? a.split('\n') : [], y = b ? b.split('\n') : []
  if (x.length * y.length > 40000) return [...x.map((s) => ({ k: '-' as const, s })), ...y.map((s) => ({ k: '+' as const, s }))]
  const m = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0))
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) m[i][j] = x[i] === y[j] ? m[i + 1][j + 1] + 1 : Math.max(m[i + 1][j], m[i][j + 1])
  const out: DL[] = []; let i = 0, j = 0
  while (i < x.length && j < y.length) { if (x[i] === y[j]) { out.push({ k: ' ', s: x[i] }); i++; j++ } else if (m[i + 1][j] >= m[i][j + 1]) out.push({ k: '-', s: x[i++] }); else out.push({ k: '+', s: y[j++] }) }
  while (i < x.length) out.push({ k: '-', s: x[i++] })
  while (j < y.length) out.push({ k: '+', s: y[j++] })
  return out
}
function DiffBlock({ f }: { f: DiffFile }) {
  const lines = useMemo(() => lineDiff(f.oldText ?? '', f.newText), [f])
  const add = lines.filter((l) => l.k === '+').length, del = lines.filter((l) => l.k === '-').length
  return (
    <div className="cx-diff">
      <div className="cx-diff-head"><span className="cx-mono clamp-1">{f.path}</span><span className="cx-add">+{add}</span><span className="cx-del">−{del}</span></div>
      <pre tabIndex={0}>{lines.map((l, i) => <span key={i} className={cx('cx-dl', l.k === '+' && 'is-add', l.k === '-' && 'is-del')}>{l.k}{' '}{l.s}{'\n'}</span>)}</pre>
    </div>
  )
}

/* ---------- process rows ---------- */
const toolIcon = { read: FileText, edit: FilePen, run: Terminal, search: Search, web: Globe, other: Wrench } as const
const secs = (a: number, b?: number) => Math.max(1, Math.round(((b ?? Date.now()) - a) / 1000))

function ToolRow({ n }: { n: ToolNode }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const Icon = toolIcon[n.kind]
  const detail = !!(n.output || n.diff?.length || n.input)
  const failed = n.status === 'failed' || (n.exitCode ?? 0) !== 0
  return (
    <div className="cx-step">
      <button type="button" className="chat-line chat-line-btn cx-step-btn" aria-expanded={detail ? open : undefined} disabled={!detail} onClick={() => setOpen(!open)}>
        {n.status === 'running' ? <Dot state="working" /> : failed ? <X size={14} aria-hidden /> : <Icon size={14} aria-hidden />}
        <span className="cx-step-name">{n.name}</span><span className="cx-mono clamp-1 cx-step-title">{n.title}</span>
        {n.status === 'stopped' && <span className="faint">{t('cx.tool.stopped')}</span>}
        {n.diff?.length ? <span className="cx-add">+{n.diff.reduce((s, d) => s + lineDiff(d.oldText ?? '', d.newText).filter((l) => l.k === '+').length, 0)}</span> : null}
        {detail && <ChevronDown size={14} className={cx('chat-chev', open && 'chat-chev-open')} aria-hidden />}
      </button>
      {open && (
        <div className="cx-step-body">
          {n.diff?.map((f) => <DiffBlock key={f.path} f={f} />)}
          {n.output && <pre className="cx-out" tabIndex={0}>{n.output}{n.exitCode !== undefined ? `\n[exit ${n.exitCode}]` : ''}</pre>}
        </div>
      )}
    </div>
  )
}

/** One sub-agent: a collapsible group under the tool row that spawned it. Open while running, closed once done (the user can toggle). */
function AgentRow({ n }: { n: AgentGroupNode }) {
  const t = useT()
  const running = n.status === 'running'
  const [open, setOpen] = useState<boolean | null>(null)       // null = follow status
  const isOpen = open ?? running
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { if (!running) return; const id = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(id) }, [running])
  const elapsed = secs(n.at, n.endAt ?? now)
  const state = t(`cx.agent.${n.status}`)
  const tail = running && n.lastTool ? t('cx.agent.last', { tool: n.lastTool }) : ''
  return (
    <div className="cx-step cx-agent" data-status={n.status}>
      <button type="button" className="chat-line chat-line-btn cx-step-btn" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>
        {running ? <Dot state="working" /> : n.status === 'failed' ? <X size={14} aria-hidden /> : <Bot size={14} aria-hidden />}
        <span className="cx-step-name">{t('cx.agent.title', { name: n.name })}</span>
        <span className="cx-mono clamp-1 cx-step-title">{t('cx.agent.summary', { state, n: n.toolCount, s: elapsed })}{tail ? ` · ${tail}` : ''}</span>
        <ChevronDown size={14} className={cx('chat-chev', isOpen && 'chat-chev-open')} aria-hidden />
      </button>
      {isOpen && <div className="cx-agent-body"><ProcessList nodes={n.nodes} />{n.summary && !running && <div className="cx-thought">{n.summary}</div>}</div>}
    </div>
  )
}
/** Nodes inside a sub-agent: tool/thought/plan/nested agents as rows; the sub-agent's own text as plain quiet lines. */
function ProcessList({ nodes }: { nodes: TNode[] }) {
  return <div className="cx-group">{nodes.map((n) => n.k === 'tool' ? <ToolRow key={n.id} n={n} /> : n.k === 'thought' ? <ThoughtRow key={n.id} n={n} /> : n.k === 'plan' ? <PlanRow key={n.id} n={n} /> : n.k === 'agent' ? <AgentRow key={n.id} n={n} /> : n.k === 'assistant' && n.text ? <div key={n.id} className="cx-thought"><Rich text={n.text} /></div> : null)}</div>
}

function ThoughtRow({ n }: { n: Extract<TNode, { k: 'thought' }> }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  return (
    <div className="cx-step">
      <button type="button" className="chat-line chat-line-btn cx-step-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        {n.streaming ? <Dot state="working" /> : <Brain size={14} aria-hidden />}
        <span>{n.streaming ? t('chat.thinking') : t('cx.thought', { s: secs(n.at, n.endAt) })}</span>
        <ChevronDown size={14} className={cx('chat-chev', open && 'chat-chev-open')} aria-hidden />
      </button>
      {open && <div className="cx-thought">{n.text}</div>}
    </div>
  )
}

function PlanRow({ n }: { n: Extract<TNode, { k: 'plan' }> }) {
  const t = useT()
  const done = n.entries.filter((e) => e.status === 'done').length
  const [open, setOpen] = useState(true)
  return (
    <div className="cx-step">
      <button type="button" className="chat-line chat-line-btn cx-step-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ListChecks size={14} aria-hidden /><span>{t('cx.plan', { done, total: n.entries.length })}</span>
        <ChevronDown size={14} className={cx('chat-chev', open && 'chat-chev-open')} aria-hidden />
      </button>
      {open && <ol className="chat-steps-list">{n.entries.map((e, i) => <li key={i} className={cx('chat-step', `chat-step-${e.status}`)}><span className="chat-step-ic">{e.status === 'done' ? <Check size={14} strokeWidth={2.5} aria-label={t('chat.steps.done')} /> : e.status === 'running' ? <Dot state="working" /> : <span className="cx-hollow" aria-label={t('chat.steps.pending')} />}</span><span>{e.text}</span></li>)}</ol>}
    </div>
  )
}

/** Consecutive process nodes: shown inline while live or short; otherwise one summary line that expands. */
function ProcessGroup({ nodes, live }: { nodes: ProcNode[]; live: boolean }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const tools = nodes.filter((n) => n.k === 'tool')
  const collapsible = !live && nodes.length > 3
  if (collapsible && !open) {
    const edits = tools.filter((n) => n.kind === 'edit').length
    return <div className="cx-step"><button type="button" className="chat-line chat-line-btn" aria-expanded={false} onClick={() => setOpen(true)}><Check size={14} aria-hidden /><span>{t('cx.group', { n: tools.length, edits })}</span><ChevronDown size={14} className="chat-chev" aria-hidden /></button></div>
  }
  return <div className="cx-group">{nodes.map((n) => n.k === 'tool' ? <ToolRow key={n.id} n={n} /> : n.k === 'thought' ? <ThoughtRow key={n.id} n={n} /> : n.k === 'agent' ? <AgentRow key={n.id} n={n} /> : <PlanRow key={n.id} n={n} />)}
    {collapsible && <button type="button" className="chat-line chat-line-btn" onClick={() => setOpen(false)}>{t('cx.group.hide')}</button>}</div>
}

/* ---------- messages ---------- */
function Foldable({ text, streaming, children }: { text: string; streaming: boolean; children: ReactNode }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const long = text.length > FOLD_CHARS || text.split('\n').length > FOLD_LINES
  const fold = long && !streaming && !open
  return <>
    <div className={cx('chat-text', fold && 'cx-folded')}>{children}</div>
    {long && !streaming && <button type="button" className="cx-fold-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t('cx.fold.less') : t('cx.fold.more', { n: text.length > FOLD_CHARS ? Math.round(text.length / 100) / 10 + 'k' : text.split('\n').length })}</button>}
  </>
}

function AssistantMsg({ n, prev, chiefSession, canResult, onResult, go }: { n: Extract<TNode, { k: 'assistant' }>; prev?: TNode; chiefSession: boolean; canResult: boolean; onResult: (id: string, text: string, on: boolean) => void; go: PageProps['go'] }) {
  const { agents, devices, lang, toast } = useStore()
  const t = useT()
  const agent = agents.find((a) => a.id === n.agentId)
  const device = n.executedOn ? devices.find((d) => d.id === n.executedOn!.deviceId) : undefined
  const DevIcon = device ? platformIcon[device.platform] : null
  const sameAuthor = prev?.k === 'assistant' && prev.agentId === n.agentId
  const showName = !!n.agentId && !sameAuthor && (chiefSession ? n.agentId !== 'ag_chief' : true)
  return (
    <div className="chat-msg chat-msg-agent cx-msg">
      {showName && <div className="chat-who"><b>{agent?.name ?? t('common.agent')}</b>{n.at > 0 && <time className="chat-time" dateTime={new Date(n.at).toISOString()} title={fullDate(new Date(n.at).toISOString(), lang)}>{relTime(new Date(n.at).toISOString(), lang)}</time>}</div>}
      <Foldable text={n.text} streaming={n.streaming}>
        {n.text ? <Rich text={n.text} /> : <span className="faint">{t('chat.thinking')}</span>}
        {n.streaming && n.text && <span className="chat-caret" aria-hidden />}
        {n.stopped && <span className="chat-stopped"> {t('chat.stoppedMark')}</span>}
      </Foldable>
      {n.executedOn && device && DevIcon && <div className="chat-line" role="note" aria-label={t('chat.receipt')}><DevIcon size={14} aria-hidden />{t('chat.receipt.on', { device: device.name, summary: n.executedOn.summary })}</div>}
      {n.card?.type === 'steps' && <StepsCard steps={n.card.steps} />}
      {n.card?.type === 'write' && <WriteLine card={n.card} go={go} />}
      {n.card?.type === 'proposal' && <ProposalSlot id={n.card.inboxId} go={go} />}
      {!n.streaming && n.text && (
        <div className="cx-actions">
          <button type="button" className="cx-act" onClick={() => { void navigator.clipboard?.writeText(n.text); toast(t('cx.copied')) }} aria-label={t('cx.copy')}><Copy size={13} aria-hidden /><span>{t('cx.copy')}</span></button>
          {canResult && <button type="button" className={cx('cx-act', n.result && 'is-on')} aria-pressed={!!n.result} onClick={() => onResult(n.id, n.text, !n.result)}><Flag size={13} aria-hidden /><span>{n.result ? t('cx.result.on') : t('cx.result.set')}</span></button>}
        </div>
      )}
    </div>
  )
}

function StepsCard({ steps }: { steps: { label: string; state: 'done' | 'running' | 'pending' }[] }) {
  const t = useT(); const [open, setOpen] = useState(false)
  const done = steps.filter((s) => s.state === 'done').length, run = steps.find((s) => s.state === 'running')
  return <div className="chat-steps">
    <button className="chat-line chat-line-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{run ? <Dot state="working" /> : <Check size={14} aria-hidden />}<span>{run ? t('chat.steps.summary', { done, total: steps.length, now: run.label }) : t('chat.steps.summaryDone', { done, total: steps.length })}</span><ChevronDown size={14} className={cx('chat-chev', open && 'chat-chev-open')} aria-hidden /></button>
    {open && <ol className="chat-steps-list">{steps.map((s, i) => <li key={i} className={cx('chat-step', `chat-step-${s.state}`)}><span className="chat-step-ic">{s.state === 'done' ? <Check size={14} strokeWidth={2.5} aria-label={t('chat.steps.done')} /> : s.state === 'running' ? <Dot state="working" /> : <span className="cx-hollow" aria-label={t('chat.steps.pending')} />}</span><span>{s.label}</span></li>)}</ol>}
  </div>
}
function ProposalSlot({ id, go }: { id: string; go: PageProps['go'] }) {
  const { inbox } = useStore(); const t = useT()
  const item = inbox.find((i) => i.id === id)
  if (!item) return <div className="chat-line"><Check size={14} aria-hidden />{t('chat.proposal.handled')}</div>
  return <div className="chat-proposal"><ProposalCard item={item} compact onOpen={() => go('inbox', item.id)} /></div>
}
function WriteLine({ card, go }: { card: { docTitle: string; docPath: string; summary: string }; go: PageProps['go'] }) {
  const { toast } = useStore(); const t = useT(); const [undone, setUndone] = useState(false)
  return <div className={cx('chat-line chat-write', undone && 'chat-write-undone')}><FileText size={14} aria-hidden className="chat-write-ic" />
    <span className="grow">{t('chat.write.wrote')} <button className="chat-doc-link" onClick={() => go('docs', card.docPath)}>{card.docTitle}</button><span className="faint"> — {card.summary}</span></span>
    {undone ? <span className="faint">{t('chat.write.undone')}</span> : <button className="chat-undo" onClick={() => { setUndone(true); toast(t('toast.undone')) }}>{t('common.undo')}</button>}</div>
}

/* ---------- the list ---------- */
type Block = { k: 'node'; n: TNode; prev?: TNode } | { k: 'proc'; nodes: ProcNode[]; key: string }

export function Transcript({ nodes, running, chiefSession, canResult, onResult, go, empty, loading }: {
  nodes: TNode[]; running: boolean; chiefSession: boolean; canResult: boolean; onResult: (id: string, text: string, on: boolean) => void; go: PageProps['go']; empty: ReactNode; loading: ReactNode
}) {
  const t = useT()
  const { lang } = useStore()
  const scroller = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [away, setAway] = useState(false)
  const [fresh, setFresh] = useState(0)
  const prevCount = useRef(nodes.length)

  const blocks = useMemo(() => {
    const out: Block[] = []
    nodes.forEach((n, i) => {
      if (isProcessNode(n)) { const last = out[out.length - 1]; if (last?.k === 'proc') last.nodes.push(n); else out.push({ k: 'proc', nodes: [n], key: n.id }) }
      else out.push({ k: 'node', n, prev: nodes[i - 1] })
    })
    return out
  }, [nodes])

  const toBottom = (smooth = false) => { const el = scroller.current; if (!el) return; el.scrollTo({ top: el.scrollHeight, behavior: smooth && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto' }); stick.current = true; setAway(false); setFresh(0) }
  const onScroll = () => { const el = scroller.current; if (!el) return; const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80; stick.current = near; setAway(!near); if (near) setFresh(0) }

  useLayoutEffect(() => { toBottom() }, [loading]) // eslint-disable-line react-hooks/exhaustive-deps
  // Content grows (stream, expand, images): follow only while the reader is at the tail; otherwise leave the viewport alone.
  useEffect(() => {
    const el = inner.current; if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => { if (stick.current) { const s = scroller.current; if (s) s.scrollTop = s.scrollHeight } })
    ro.observe(el); return () => ro.disconnect()
  }, [loading])
  useEffect(() => {
    if (nodes.length > prevCount.current && !stick.current) setFresh((f) => f + nodes.length - prevCount.current)
    prevCount.current = nodes.length
    const last = nodes[nodes.length - 1]
    if (last?.k === 'user' && last.from === 'you') toBottom() // you just sent: always go to the tail
  }, [nodes]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="cx-scroll-wrap">
      <div className="chat-scroll" ref={scroller} onScroll={onScroll} role="log" aria-live="off" aria-busy={running} aria-label={t('chat.log')} tabIndex={-1}>
        {loading ? loading : nodes.length === 0 ? empty : (
          <div className="chat-msgs" ref={inner} data-lang={lang}>
            {blocks.map((b, i) => {
              if (b.k === 'proc') return <ProcessGroup key={b.key} nodes={b.nodes} live={running && i === blocks.length - 1} />
              const n = b.n
              switch (n.k) {
                case 'user': return n.from === 'chief'
                  ? <div key={n.id} className="chat-msg chat-msg-chief"><div className="chat-who"><Sparkles size={13} aria-hidden /><b>{t('chat.from.chief')}</b></div><div className="chat-text">{n.text}</div></div>
                  : <div key={n.id} className="chat-msg chat-msg-you"><div className="chat-you">{n.attachments?.length ? <div className="cx-att-row">{n.attachments.map((a) => <span key={a.id} className="cx-att-chip">{a.preview ? <img src={a.preview} alt="" /> : <FileText size={13} aria-hidden />}{a.name}</span>)}</div> : null}{n.text}</div></div>
                case 'assistant': return <AssistantMsg key={n.id} n={n} prev={b.prev} chiefSession={chiefSession} canResult={canResult} onResult={onResult} go={go} />
                case 'approval': return n.state === 'pending' ? null : <div key={n.id} className="cx-step"><div className="chat-line"><Check size={14} aria-hidden /><span className="cx-mono clamp-1">{n.action}</span><span className="faint">{t(`cx.approval.${n.state}`)}</span></div></div>
                case 'question': return n.answers ? <div key={n.id} className="cx-step"><div className="chat-line"><Check size={14} aria-hidden /><span>{n.questions.map((q) => q.text).join(' ')}</span><span className="faint">{Object.entries(n.answers).map(([qid, v]) => n.questions.find((q) => q.id === qid)?.options.find((o) => o.id === v)?.label ?? v).join(', ')}</span></div></div> : n.expired ? <div key={n.id} className="cx-step"><div className="chat-line faint"><X size={14} aria-hidden />{t('cx.question.expired')}</div></div> : null
                case 'compaction': return <div key={n.id} className="cx-divider"><span>{n.status === 'started' ? t('cx.compact.running') : t('cx.compact.done')}</span></div>
                case 'notice': return <div key={n.id} className={cx('cx-notice', n.tone === 'error' && 'is-error')}><AlertCircle size={14} aria-hidden />{n.tone === 'stopped' ? t('cx.notice.stopped') : n.tone === 'overflow' ? t('cx.notice.overflow') : n.text || t('cx.notice.error')}</div>
                default: return null
              }
            })}
          </div>
        )}
      </div>
      {away && <button type="button" className="cx-jump" onClick={() => toBottom(true)} aria-label={t('cx.jump')}><ArrowDown size={14} aria-hidden />{fresh > 0 ? t('cx.jump.new', { n: fresh }) : t('cx.jump')}</button>}
    </div>
  )
}
