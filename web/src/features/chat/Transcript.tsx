/** Transcript: renders folded AgentEvent nodes. Quiet by default — one grey line per process step, detail on demand. */
import { Fragment, createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { Activity, AlertCircle, ArrowDown, Brain, Check, ChevronDown, Copy, Bot, FilePen, FileText, Flag, GitFork, Globe, ListChecks, Loader2, Search, ShieldQuestion, Sparkles, Terminal, Wrench, X, CircleHelp, Reply } from 'lucide-react'
import { useStore } from '../../lib/store'
import { useT } from '../../lib/i18n'
import { fullDate, relTime } from '../../lib/format'
import { countGroupActions, subagentCallOf, parseAgentStates, countSubagentStatuses, type SubagentRunStatus } from '../../../../packages/protocol/src/tool-semantics'
import { finalAnswerIds, isProcessNode, toolArgsOf, toolField, toolHasArgs, toolSemantic, toolDiffs, toolTodos, type AgentGroupNode, type ToolNode, type TNode, type Transcript as FoldedTranscript } from '../../lib/agentEvents'
import { toolFilePaths, type FileOpenRequest } from '../inspector/model'
import { Dot, cx, platformIcon } from '../../ui'
import { ProposalCard } from '../ProposalCard'
// DSH MIT dependency: incremental GFM/TeX rendering keeps completed blocks stable.
import { MarkdownText, UserMessageBubble, DisclosureRow, StateDot, TerminalBlock, ReadBlock, DiffBlock, JsonTree, diffTotals, IconThinkOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { answerLabel, isQuestionTool, questionToolDetails } from './questionPresentation'
import { hubSessionId, parseHubEvent } from './hubEvent'
import type { Session } from '../../data/types'
import { docSync } from '../live/docSync'
import type { PageProps } from '../../App'
import './chat-ext.css'
import { OptimisticSend, PendingWorkHeader, type PendingSend } from './OptimisticSend'
import { useSmoothText } from './useSmoothText'

/** threadId -> display name of that sub-agent (derived from the folded agent groups), so a `collab.wait` row can name them. */
const SubagentNames = createContext<ReadonlyMap<string, string>>(new Map())
type ProcNode = Extract<TNode, { k: 'thought' | 'tool' | 'plan' | 'agent' }>


export const Rich = memo(function Rich({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const t = useT()
  const copy = t('cx.copy'), copied = t('cx.copied'), footnotes = t('cx.footnotes')
  const labels = useMemo(() => ({ code: { copyLabel: copy, copiedLabel: copied }, footnotes }), [copy, copied, footnotes])
  return <MarkdownText text={text} streaming={streaming} labels={labels} />
})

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

function useToolLabels() {
  const t = useT()
  return {
    copy: t('cx.copy'), copied: t('cx.copied'), codeLabel: t('cx.tool.code'), wrapLabel: t('cx.tool.wrap'), unwrapLabel: t('cx.tool.unwrap'),
    collapse: t('cx.fold.less'), collapseAria: t('cx.fold.less'), expand: (n: number) => t('cx.tool.moreLines', { n }), expandAria: (n: number) => t('cx.tool.moreLines', { n }),
    commandLine: (n: number) => t('cx.tool.commandLine', { n }), signal: (signal: string) => signal, exitCode: (n: number) => t('cx.tool.exitCode', { n }),
    noExitCode: t('cx.tool.stopped'), running: t('cx.agent.running'), failed: t('cx.agent.failed'), done: t('cx.agent.done'), noOutput: t('cx.tool.noOutput'),
    window: (shown: number, total: number) => t('cx.tool.lines', { shown, total }),
  }
}

function ToolDetails({ n, onOpenFile }: { n: ToolNode; onOpenFile?: (target: FileOpenRequest) => void }) {
  const t = useT(), labels = useToolLabels()
  const subNames = useContext(SubagentNames)
  const filePaths = toolFilePaths(n.input, n.locations)
  if (isQuestionTool(n.name)) {
    return <div className="cx-question-record">{questionToolDetails(n.input).map((q, i) => <div key={i}><p>{q.text}</p>{q.options.length > 0 && <ul>{q.options.map((o, j) => <li key={j}>{o}</li>)}</ul>}</div>)}<span className="faint">{n.status === 'running' ? t('cx.question.waiting') : t('cx.question.completed')}</span></div>
  }
  // Arguments arrive already parsed by the hub bridge; older logs carry a JSON string and streamed args are a partial string.
  const view = toolArgsOf(n)
  const field = (...keys: string[]) => toolField(n, ...keys)
  const partial = n.inputPartial === true && !!view.raw
  const sem0 = toolSemantic(n)
  const subCall = subagentCallOf(n.name, n.input)
  if (subCall !== undefined) {
    const states = subCall.action === 'wait' ? parseAgentStates(n.output) : []
    const byId = new Map(states.map(st => [st.id, st]))
    const ids = subCall.receivers.length > 0 ? subCall.receivers : states.map(st => st.id)
    // A wait's own text is the child's answer when the engine sent no state map: show it, never the raw "{}".
    const plain = n.output !== undefined && !/^\s*[\[{]/.test(n.output) ? n.output.trim() : undefined
    return <div className="cx-subcall">
      {subCall.prompt && <p className="cx-subcall-prompt">{subCall.prompt}</p>}
      {ids.map(id => { const st = byId.get(id); return <div key={id} className="cx-subcall-state">
        <StateDot state={st?.status === 'done' ? 'done' : st?.status === 'failed' ? 'error' : st === undefined || st.status === 'running' ? 'ongoing' : 'idle'} />
        <span>{subagentLabel(id, subNames)}</span>
        <span className="faint">{st ? t(`cx.agent.${st.status}`) : t('cx.agent.call.running')}</span>
        {st?.message && <span className="faint clamp-1">{st.message}</span>}
      </div> })}
      {plain && <p className="cx-subcall-result">{plain}</p>}
      {ids.length === 0 && !plain && <p className="cx-inspector-note">{t('cx.subcall.none')}</p>}
    </div>
  }
  if (sem0.category === 'shell' || (sem0.category === 'other' && n.kind === 'run')) return <TerminalBlock command={sem0.command ?? field('command', 'cmd') ?? n.title ?? n.name} cwd={field('cwd', 'workdir')} output={n.output} exitCode={n.exitCode} running={n.status === 'running'} runStateDot={false} labels={labels} />
  const diffs = toolDiffs(n).map((f) => ({ ...f, oldText: f.oldText ?? null }))
  const todos = toolTodos(n)
  if (todos.length > 0) return <ol className="chat-steps-list">{todos.map((e, i) => <li key={i} className={cx('chat-step', `chat-step-${e.status}`)}><StateDot state={e.status === 'done' ? 'done' : e.status === 'running' ? 'ongoing' : 'idle'} appearance="step" /><span>{e.text}</span></li>)}</ol>
  return <>
    {onOpenFile && filePaths.length > 0 && <div className="cx-tool-paths">{filePaths.map((path) => (
      <button key={path} type="button" className="cx-path-link" title={path} onClick={() => onOpenFile({ path, text: n.output, eof: n.status !== 'running' })}>{path}</button>
    ))}</div>}
    {(sem0.category === 'read' || (sem0.category === 'other' && n.kind === 'read')) && n.output ? <ReadBlock label={field('path', 'file_path') ?? n.title} lines={n.output.split('\n').map((text, i) => ({ number: i + 1, text }))} totalLines={n.output.split('\n').length} labels={labels} /> : <>
      {partial ? <pre className="cx-out cx-args-live" tabIndex={0} aria-label={t('cx.tool.argsStreaming')}>{view.raw}</pre> : null}
      {!partial && view.args && !diffs?.length ? <JsonTree data={view.args} label={t('cx.tool.input')} copyable={false} labels={{ copyValue: t('cx.copy'), copyJson: t('cx.copy'), copyPath: t('cx.copy'), copyPrettyJson: t('cx.copy'), copyCompactJson: t('cx.copy'), copied: t('cx.copied'), copyFailed: t('cx.tool.copyFailed'), collapseNode: t('cx.fold.less'), expandNode: t('cx.tool.expand'), copyButtonTitle: (action) => action }} /> : null}
      {!partial && !view.args && view.raw ? <pre className="cx-out" tabIndex={0}>{view.raw}</pre> : null}
      {n.output && <pre className="cx-out" tabIndex={0}>{n.output}</pre>}
      {n.name.startsWith('collab.wait') && (n.output === '{}' || n.output === '') && !partial ? <p className="cx-inspector-note">{t('cx.tool.collab.empty')}</p> : null}
    </>}
    {diffs?.length ? <DiffBlock diffs={diffs} labels={labels} /> : null}
  </>
}

/* ---------- process rows ---------- */
const toolIcon = { read: FileText, edit: FilePen, run: Terminal, search: Search, web: Globe, other: Wrench } as const
const secs = (a: number, b?: number) => Math.max(1, Math.round(((b ?? Date.now()) - a) / 1000))

/** Row headline of a sub-agent call: what it did, and for a wait, how many children it is waiting on. */
function subagentTitle(
  call: { action: string; receivers: string[] },
  states: ReadonlyArray<{ id: string; status: SubagentRunStatus }>,
  status: string,
  t: ReturnType<typeof useT>,
): string {
  const running = status === 'running'
  const n = call.receivers.length > 0 ? call.receivers.length : states.length
  // A wait with no known child ids still reads as a normal wait, never as "none linked".
  const key = `cx.agent.call.${call.action}${running ? '' : '.done'}`
  return call.action === 'wait' && running && n === 0 ? t('cx.agent.call.waitAny') : t(key, { n })
}

/** Display name of a child id: the folded agent group's name, else the id shortened (ids are UUIDs). */
function subagentLabel(id: string, names: ReadonlyMap<string, string>): string {
  return names.get(id) ?? `${id.slice(0, 8)}…`
}

/** "Waiting for 2 sub-agents: Review · Fix tests — 1 working · 1 done" (never "none linked" when the parent has children). */
function subagentWaitSummary(
  call: { action: string; receivers: string[] },
  states: ReadonlyArray<{ id: string; status: SubagentRunStatus; message?: string }>,
  names: ReadonlyMap<string, string>,
  t: ReturnType<typeof useT>,
): string | undefined {
  const ids = call.receivers.length > 0 ? call.receivers : states.map((s) => s.id)
  if (ids.length === 0) return undefined
  const label = (id: string): string => names.get(id) ?? id.slice(0, 8)
  const listed = ids.slice(0, 3).map(label).join(' · ') + (ids.length > 3 ? ` +${ids.length - 3}` : '')
  const by = new Map<string, SubagentRunStatus>()
  for (const s of states) by.set(s.id, s.status)
  const c = { running: 0, done: 0, failed: 0, stopped: 0 }
  for (const id of ids) c[by.get(id) ?? 'running']++
  const parts = (['running', 'done', 'failed', 'stopped'] as const).filter((k) => c[k] > 0).map((k) => t(`cx.agent.count.${k}`, { n: c[k] }))
  return `${listed}${parts.length ? ' — ' + parts.join(' · ') : ''}`
}

const ToolRow = memo(function ToolRow({ n, onOpenFile }: { n: ToolNode; onOpenFile?: (target: FileOpenRequest) => void }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const sem = useMemo(() => toolSemantic(n), [n.name, n.input, n.kind, n.locations])
  const Icon = isQuestionTool(n.name) ? CircleHelp : sem.category === 'todo' || sem.category === 'plan' ? ListChecks : sem.category === 'subagent' ? Bot : sem.category === 'glob' ? Search : toolIcon[sem.category === 'other' ? n.kind : sem.kind]
  // The real command / path is the row's headline: the tool's own name alone told the user nothing.
  const field = (...keys: string[]) => toolField(n, ...keys)
  const kind = sem.category === 'other' ? n.kind : sem.kind
  const command = kind === 'run' ? (sem.command ?? field('command', 'cmd') ?? n.title) : undefined
  const path = kind === 'read' || kind === 'edit' || kind === 'search' ? (sem.target ?? field('path', 'file_path') ?? n.title) : sem.category === 'web_search' || sem.category === 'web_fetch' || sem.category === 'mcp' ? sem.target : undefined
  // A file path in the row is a click-path into the inspector's Files tab (input.path / file_path / locations).
  const filePaths = useMemo(() => toolFilePaths(n.input, n.locations), [n.input, n.locations])
  const clickablePath = path && filePaths.includes(path) ? path : filePaths[0]
  const args = toolArgsOf(n)
  const subNames = useContext(SubagentNames)
  const sub = subagentCallOf(n.name, n.input)
  const subStatuses = useMemo(() => (sub?.action === 'wait' ? parseAgentStates(n.output) : []), [sub?.action, n.output])
  const rowDiffs = useMemo(() => toolDiffs(n), [n.diff, n.input, n.inputPartial, n.name])
  const todoList = useMemo(() => toolTodos(n), [n.input, n.inputPartial, n.name])
  const detail = sub !== undefined ? true : !!(n.output || rowDiffs.length || todoList.length || toolHasArgs(n) || (n.inputPartial && !!args.raw) || command)
  const failed = n.status === 'failed' || (n.exitCode ?? 0) !== 0
  const totals = useMemo(() => rowDiffs.length ? diffTotals(rowDiffs.map((f) => ({ ...f, oldText: f.oldText ?? null }))) : null, [rowDiffs])
  const summary = isQuestionTool(n.name) ? questionToolDetails(n.input).map((q) => q.text).join(' · ')
    : sub?.action === 'spawn' || sub?.action === 'send' ? sub.prompt
    : sub !== undefined ? subagentWaitSummary(sub, subStatuses, subNames, t) : undefined
  const openFile = clickablePath && onOpenFile
    ? (e: ReactMouseEvent<HTMLButtonElement>) => { e.stopPropagation(); onOpenFile({ path: clickablePath, text: n.output, eof: n.status !== 'running' }) }
    : undefined
  return <DisclosureRow expandOnRowClick className="cx-step" icon={n.status === 'running' ? <StateDot state="ongoing" /> : failed ? <StateDot state="error" /> : <Icon size={14} aria-hidden />} title={isQuestionTool(n.name) ? t('cx.question.title') : sub !== undefined ? subagentTitle(sub, subStatuses, n.status, t) : toolTitle(n, t)} open={open} expandable={detail} onToggle={() => setOpen(!open)} running={n.status === 'running'} keepContentWhenOpen collapsedContent={<>{summary && <span className="cx-step-title clamp-1">{summary}</span>}{todoList.length > 0 && <span className="cx-step-title clamp-1">{todoList.filter((e) => e.status === 'done').length}/{todoList.length}</span>}{sem.category === 'subagent' && sem.target && <span className="cx-step-title clamp-1">{sem.target}</span>}{command && <span className="cx-step-title clamp-1 cx-mono">{command}</span>}{path && (openFile ? <button type="button" className="cx-step-title clamp-1 cx-mono cx-path-link" title={path} onClick={openFile}>{path}</button> : <span className="cx-step-title clamp-1 cx-mono">{path}</span>)}{!path && clickablePath && openFile && <button type="button" className="cx-step-title clamp-1 cx-mono cx-path-link" title={clickablePath} onClick={openFile}>{clickablePath}</button>}{n.status === 'stopped' && <span>{t('cx.tool.stopped')}</span>}{totals && <span className="cx-add">+{totals.added} <span className="cx-del">−{totals.removed}</span></span>}</>}>
    {open && <div className="cx-step-body"><ToolDetails n={n} onOpenFile={onOpenFile} /></div>}
  </DisclosureRow>
}, (a, b) => a.n.id === b.n.id && a.n.name === b.n.name && a.n.kind === b.n.kind && a.n.title === b.n.title && a.n.input === b.n.input && a.n.inputPartial === b.n.inputPartial && a.n.status === b.n.status && a.n.output === b.n.output && a.n.diff === b.n.diff && a.n.exitCode === b.n.exitCode && a.n.locations === b.n.locations && a.onOpenFile === b.onOpenFile)

/**
 * A hub/runtime injection (agents' wake batch) — activity, not a person's message. One quiet line names the event type and
 * the conversation it belongs to ("和「文档整理」的会话"); the raw payload and the model-facing instruction stay expandable.
 */
const HubRow = memo(function HubRow({ n, sessions, go }: { n: Extract<TNode, { k: 'hub' }>; sessions?: Session[]; go: PageProps['go'] }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const parsed = useMemo(() => parseHubEvent(n.text), [n.text])
  if (parsed === undefined) {
    // Other automation sources (e.g. a runtime's own creation prompt) are still not the human's words: one quiet,
    // expandable row instead of a bubble, with the raw text on demand.
    return <DisclosureRow expandOnRowClick className="cx-step cx-hub" icon={<Activity size={14} aria-hidden />} title={t('cx.hub.automation')} open={open} expandable onToggle={() => setOpen(!open)}>
      {open && <div className="cx-step-body cx-hub-body"><pre className="cx-hub-raw">{n.text}</pre></div>}
    </DisclosureRow>
  }
  const sessionId = hubSessionId(parsed)
  const session = sessionId !== undefined ? sessions?.find((s) => s.id === sessionId) : undefined
  const sessionLabel = sessionId === undefined ? '' : session !== undefined ? t('cx.hub.session', { name: session.title || t('chat.new.untitled') }) : t('cx.hub.sessionUnknown', { id: sessionId.slice(0, 12) })
  const types = [...new Set(parsed.items.map((item) => item.type))].join(' / ')
  const title = parsed.count > 1 ? t('cx.hub.batch', { n: parsed.count }) : t('cx.hub.title')
  return <DisclosureRow expandOnRowClick className="cx-step cx-hub" icon={<Activity size={14} aria-hidden />} title={title} open={open} expandable onToggle={() => setOpen(!open)} collapsedContent={<><span className="cx-step-title clamp-1">{types}</span>{sessionLabel !== '' && <span className="cx-hub-session clamp-1">{sessionLabel}</span>}</>}>
    {open && <div className="cx-step-body cx-hub-body">
      <ul className="cx-hub-list">{parsed.items.map((item, index) => <li key={index}><code>{item.type}</code><span>{item.text === '' ? '—' : item.text}</span></li>)}</ul>
      {sessionId !== undefined && <button type="button" className="cx-hub-open" onClick={() => go('chat', sessionId)}>{t('cx.hub.open')}</button>}
      {parsed.hint !== undefined && <div className="cx-hub-hint"><span>{t('cx.hub.hint')}</span><pre>{parsed.hint}</pre></div>}
    </div>}
  </DisclosureRow>
})

/** Sub-agent detail card (T3 SubagentTooltipContent): what it was asked, which model/effort/folder it runs with, how it ended. */
function AgentCard({ n }: { n: AgentGroupNode }) {
  const t = useT()
  const rows: Array<[string, string]> = []
  if (n.model) rows.push([t('cx.agent.card.model'), n.effort ? `${n.model} · ${n.effort}` : n.model])
  else if (n.effort) rows.push([t('cx.agent.card.effort'), n.effort])
  if (n.cwd) rows.push([t('cx.agent.card.cwd'), n.cwd])
  rows.push([t('cx.agent.card.status'), t(`cx.agent.${n.status}`)])
  if (n.toolCount > 0) rows.push([t('cx.agent.card.tools'), String(n.toolCount)])
  const task = n.name
  const result = n.summary?.trim()
  return <dl className="cx-agent-card" data-status={n.status}>
    <dt>{t('cx.agent.card.task')}</dt><dd className="cx-agent-card-task">{task}</dd>
    {rows.map(([k, v]) => [<dt key={k + 't'}>{k}</dt>, <dd key={k + 'd'} className={k === t('cx.agent.card.cwd') ? 'cx-mono' : undefined}>{v}</dd>])}
    {result ? [<dt key="rt">{t('cx.agent.card.result')}</dt>, <dd key="rd" className="cx-agent-card-result">{result.length > 400 ? result.slice(0, 400) + '…' : result}</dd>] : null}
  </dl>
}

/** One sub-agent: a collapsible group under the tool row that spawned it. Open while running, closed once done (the user can toggle). */
function AgentRow({ n, onOpenFile }: { n: AgentGroupNode; onOpenFile?: (target: FileOpenRequest) => void }) {
  const t = useT()
  const running = n.status === 'running'
  const [open, setOpen] = useState<boolean | null>(null)       // null = follow status
  const isOpen = open ?? running
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { if (!running) return; const id = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(id) }, [running])
  const elapsed = secs(n.at, n.endAt ?? now)
  const state = t(`cx.agent.${n.status}`)
  const tail = running && n.lastTool ? t('cx.agent.last', { tool: n.lastTool }) : ''
  return <DisclosureRow expandOnRowClick className="cx-step cx-agent" title={t('cx.agent.title', { name: n.name })} icon={running ? <StateDot state="ongoing" /> : n.status === 'failed' ? <StateDot state="error" /> : <Bot size={14} aria-hidden />} open={isOpen} expandable onToggle={() => setOpen(!isOpen)} running={running} keepContentWhenOpen collapsedContent={<><span className="cx-step-title clamp-1">{t('cx.agent.summary', { state, n: n.toolCount, s: elapsed })}{tail ? ` · ${tail}` : ''}</span>{n.model&&<span className="cx-agent-chip">{n.model}{n.effort?` · ${n.effort}`:''}</span>}</>}>
    {isOpen && <div className="cx-agent-body"><AgentCard n={n} /><ProcessList nodes={n.nodes} onOpenFile={onOpenFile} />{n.summary && !running && <div className="cx-thought"><Rich text={n.summary} /></div>}</div>}
  </DisclosureRow>
}
/** Nodes inside a sub-agent: tool/thought/plan/nested agents as rows; the sub-agent's own text as plain quiet lines. */
function ProcessList({ nodes, onOpenFile }: { nodes: TNode[]; onOpenFile?: (target: FileOpenRequest) => void }) {
  return <div className="cx-group">{nodes.map((n) => n.k === 'tool' ? <ToolRow key={n.id} n={n} onOpenFile={onOpenFile} /> : n.k === 'thought' ? <ThoughtRow key={n.id} n={n} /> : n.k === 'plan' ? <PlanRow key={n.id} n={n} /> : n.k === 'agent' ? <AgentRow key={n.id} n={n} onOpenFile={onOpenFile} /> : n.k === 'assistant' && n.text ? <div key={n.id} className="cx-thought"><Rich text={n.text} /></div> : <SubStatus key={n.id} n={n} />)}</div>
}

/** Inside a sub-agent group: its own notices / retries / queued input / compaction must stay visible (a child error used to vanish). */
function SubStatus({ n }: { n: TNode }) {
  const t = useT()
  if (n.k === 'notice') return <div className={cx('cx-notice', n.tone === 'error' && 'is-error')} role="status"><AlertCircle size={14} aria-hidden />{n.tone === 'stopped' ? t('cx.notice.stopped') : n.tone === 'overflow' ? t('cx.notice.overflow') : n.text || t('cx.notice.info')}</div>
  if (n.k === 'retry') return <div className="cx-notice" role="status"><AlertCircle size={14} aria-hidden />{t('cx.retry', { n: n.attempt })}{n.reason ? ` · ${n.reason}` : ''}</div>
  if (n.k === 'input') return <div className={cx('cx-notice', (n.state === 'dropped' || n.state === 'withdrawn') && 'is-error')} role="status"><AlertCircle size={14} aria-hidden />{t(`cx.input.${n.state}`)}{n.reason ? ` · ${n.reason}` : ''}</div>
  if (n.k === 'compaction') return <div className="cx-divider"><span>{n.status === 'started' ? t('cx.compact.running') : n.status === 'done' ? t('cx.compact.done') : t('cx.compact.failed')}</span></div>
  if (n.k === 'unknown') return <UnknownRow name={n.name} />
  return null
}

const ThoughtRow = memo(function ThoughtRow({ n }: { n: Extract<TNode, { k: 'thought' }> }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  return <DisclosureRow expandOnRowClick className="cx-step" icon={<IconThinkOutlineRegular size={14} />} title={n.streaming ? t('chat.thinking') : t('cx.thought.completed')} open={open} expandable onToggle={() => setOpen(!open)} running={n.streaming}>
    {open && <div className="cx-thought"><Rich text={n.text} streaming={n.streaming} /></div>}
  </DisclosureRow>
}, (a, b) => a.n.id === b.n.id && a.n.text === b.n.text && a.n.streaming === b.n.streaming && a.n.at === b.n.at && a.n.endAt === b.n.endAt)

function PlanRow({ n }: { n: Extract<TNode, { k: 'plan' }> }) {
  const t = useT()
  const done = n.entries.filter((e) => e.status === 'done').length
  const [open, setOpen] = useState(true)
  return <DisclosureRow expandOnRowClick className="cx-step" icon={<ListChecks size={14} aria-hidden />} title={t('cx.plan', { done, total: n.entries.length })} open={open} expandable onToggle={() => setOpen(!open)}>
    {open && <ol className="chat-steps-list">{n.entries.map((e, i) => <li key={i} className={cx('chat-step', `chat-step-${e.status}`)}><StateDot state={e.status === 'done' ? 'done' : e.status === 'running' ? 'ongoing' : 'idle'} appearance="step" /><span>{e.text}</span></li>)}</ol>}
  </DisclosureRow>
}

/** A batch of parallel sub-agents as one group (T3 workflow group): "3 sub-agents · 1 working · 2 done", members inside. */
function AgentWorkflow({ agents, onOpenFile }: { agents: AgentGroupNode[]; onOpenFile?: (target: FileOpenRequest) => void }) {
  const t = useT()
  const active = agents.some(a => a.status === 'running')
  const [open, setOpen] = useState<boolean | null>(null)
  const isOpen = open ?? active
  const c = countSubagentStatuses(agents.map(a => a.status))
  const parts = (['running', 'done', 'failed', 'stopped'] as const).filter(k => c[k] > 0).map(k => t(`cx.agent.count.${k}`, { n: c[k] }))
  const title = t(active ? 'cx.agent.workflow.running' : 'cx.agent.workflow.done', { n: agents.length })
  return <DisclosureRow expandOnRowClick className="cx-step cx-agent cx-workflow" icon={active ? <StateDot state="ongoing" /> : c.failed > 0 ? <StateDot state="error" /> : <Bot size={14} aria-hidden />} title={title} open={isOpen} expandable onToggle={() => setOpen(!isOpen)} running={active} keepContentWhenOpen collapsedContent={<span className="cx-step-title clamp-1">{parts.join(' · ')}</span>}>
    {isOpen && <div className="cx-agent-body">{agents.map(a => <AgentRow key={a.id} n={a} onOpenFile={onOpenFile} />)}</div>}
  </DisclosureRow>
}

/** Consecutive process nodes: shown inline while live or short; otherwise one summary line that expands. */
function ProcessGroup({ nodes, onOpenFile }: { nodes: ProcNode[]; live: boolean; onOpenFile?: (target: FileOpenRequest) => void }) {
  // A sub-agent "span" = spawn/wait/send tool rows and agent groups back to back. Two or more agents in one span are a
  // workflow: show them as one group (spawn rows stay out of the way, the group carries the counts).
  const isSubTool = (n: ProcNode): boolean => n.k === 'tool' && subagentCallOf(n.name, n.input) !== undefined
  const out: Array<ProcNode[] | { workflow: AgentGroupNode[]; calls: ToolNode[] }> = []
  let i = 0
  while (i < nodes.length) {
    const n = nodes[i]!
    if (n.k === 'agent' || isSubTool(n)) {
      let j = i; const span: ProcNode[] = []
      while (j < nodes.length && (nodes[j]!.k === 'agent' || isSubTool(nodes[j]!))) span.push(nodes[j++]!)
      const agents = span.filter((x): x is AgentGroupNode => x.k === 'agent')
      if (agents.length > 1) { out.push({ workflow: agents, calls: span.filter((x): x is ToolNode => x.k === 'tool' && subagentCallOf(x.name, x.input)?.action !== 'spawn') }); i = j; continue }
    }
    const last = out.at(-1)
    if (n.k === 'tool' && !isQuestionTool(n.name) && Array.isArray(last) && last.every(x => x.k === 'tool' && !isQuestionTool(x.name))) last.push(n)
    else out.push([n])
    i++
  }
  return <div className="cx-group">{out.map(g => !Array.isArray(g) ? <Fragment key={g.workflow[0]!.id}><AgentWorkflow agents={g.workflow} onOpenFile={onOpenFile} />{g.calls.map(c => <ToolRow key={c.id} n={c} onOpenFile={onOpenFile} />)}</Fragment> : g.length > 1 ? <ToolGroup key={g[0]!.id} nodes={g as ToolNode[]} onOpenFile={onOpenFile} /> : g.map(n => n.k === 'tool' ? <ToolRow key={n.id} n={n} onOpenFile={onOpenFile} /> : n.k === 'thought' ? <ThoughtRow key={n.id} n={n} /> : n.k === 'agent' ? <AgentRow key={n.id} n={n} onOpenFile={onOpenFile} /> : <PlanRow key={n.id} n={n} />))}</div>
}

function ToolGroup({nodes,onOpenFile}:{nodes:ToolNode[];onOpenFile?:(target: FileOpenRequest)=>void}) {
  const t=useT(),[open,setOpen]=useState(false)
  const active=nodes.some(n=>n.status==='running'),failed=nodes.some(n=>n.status==='failed')
  const counts=countGroupActions(nodes.map(toolSemantic))
  const names=counts.map(c=>t(`cx.tool.grp.${active?'running':'done'}.${c.action}${c.count===1?'.one':''}`,{n:c.count,f:c.files||c.count}))
  const title=failed?t('cx.tool.failed'):names.join(t('cx.tool.group.join'))
  return <DisclosureRow className="cx-step" expandOnRowClick icon={active?<StateDot state="ongoing"/>:<Terminal size={14}/>} title={title} open={open} expandable onToggle={()=>setOpen(!open)} running={active}>{open&&<div className="cx-tool-group-body">{nodes.map(n=><ToolRow key={n.id} n={n} onOpenFile={onOpenFile}/>)}</div>}</DisclosureRow>
}

/* ---------- messages ---------- */
const AssistantMsg = memo(function AssistantMsg({ n, prev, chiefSession, canResult, onResult, onForkMessage, onReply, go, tail = true, turnMeta }: { n: Extract<TNode, { k: 'assistant' }>; prev?: TNode; chiefSession: boolean; canResult: boolean; onResult: (id: string, text: string, on: boolean) => void; onForkMessage?: (at: number) => void; onReply?: (m: { id: string; text: string }) => void; go: PageProps['go']; tail?: boolean; turnMeta?: FoldedTranscript['turns'][number] }) {
  const { agents, devices, lang, toast } = useStore()
  const t = useT()
  const agent = agents.find((a) => a.id === n.agentId || n.executedOn && a.id===`${n.executedOn.deviceId}:${n.agentId}`)
  const device = n.executedOn ? devices.find((d) => d.id === n.executedOn!.deviceId) : undefined
  const DevIcon = device ? platformIcon[device.platform] : null
  // Bursty provider deltas are revealed progressively instead of jumping chunk-by-chunk.
  const display = useSmoothText(n.text, n.streaming)
  return (
    <div className={cx('chat-msg chat-msg-agent cx-msg', chiefSession && 'chat-msg-bot')}>
      <div className={cx('chat-text cx-assistant-body', chiefSession && 'cx-bot-bubble')}>
        {display ? <Rich text={display} streaming={n.streaming} /> : <span className="faint">{t('chat.thinking')}</span>}
        {n.streaming && n.text && <span className="chat-caret" aria-hidden />}
        {n.stopped && <span className="chat-stopped"> {t('chat.stoppedMark')}</span>}
      </div>
      {n.executedOn && device && DevIcon && <div className="chat-line" role="note" aria-label={t('chat.receipt')}><DevIcon size={14} aria-hidden />{t('chat.receipt.on', { device: device.name, summary: n.executedOn.summary })}</div>}
      {n.card?.type === 'steps' && <StepsCard steps={n.card.steps} />}
      {n.card?.type === 'write' && <WriteLine card={n.card} go={go} />}
      {n.card?.type === 'proposal' && <ProposalSlot id={n.card.inboxId} go={go} />}
      {tail && !n.streaming && n.text && (
        <div className="cx-actions">
          {onReply && <button type="button" className="cx-act" onClick={() => onReply({ id: n.id, text: n.text })} aria-label={t('cx.reply')} title={t('cx.reply')}><Reply size={16} aria-hidden /></button>}
          <button type="button" className="cx-act" onClick={() => { void navigator.clipboard?.writeText(n.text); toast(t('cx.copied')) }} aria-label={t('cx.copy')} title={t('cx.copy')}><Copy size={16} aria-hidden /></button>
          {!chiefSession && onForkMessage && <button type="button" className="cx-act" onClick={() => onForkMessage(n.at)} aria-label={t('chat.fork.action')} title={t('chat.fork.action')}><GitFork size={16} aria-hidden /></button>}
          {!chiefSession && (turnMeta?.endedAt ?? n.at) > 0 && <time className="cx-turn-time" title={fullDate(new Date(turnMeta?.endedAt ?? n.at).toISOString(), lang)}>{new Date(turnMeta?.endedAt ?? n.at).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})}</time>}
        </div>
      )}
    </div>
  )
}, (a, b) => a.n.text === b.n.text && a.n.id === b.n.id && a.n.streaming === b.n.streaming && a.n.stopped === b.n.stopped && a.n.result === b.n.result && a.n.agentId === b.n.agentId && a.n.at === b.n.at && JSON.stringify(a.n.card) === JSON.stringify(b.n.card) && JSON.stringify(a.n.executedOn) === JSON.stringify(b.n.executedOn) && a.prev?.k === b.prev?.k && (a.prev?.k !== 'assistant' || b.prev?.k !== 'assistant' || a.prev.agentId === b.prev.agentId) && a.chiefSession === b.chiefSession && a.canResult === b.canResult && a.onResult === b.onResult && a.onForkMessage === b.onForkMessage && a.onReply === b.onReply && a.go === b.go && a.tail === b.tail && a.turnMeta?.endedAt === b.turnMeta?.endedAt && a.turnMeta?.tokens === b.turnMeta?.tokens)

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

function DocumentReceipt({ n, go }: {n:Extract<TNode,{k:'doc'}>; go:PageProps['go']}) {
  const t=useT(), [busy,setBusy]=useState(false), [undone,setUndone]=useState(false)
  return <div className="chat-line chat-write"><FileText size={14} aria-hidden /><button className="chat-doc-link" onClick={()=>go('docs',n.path)}>{n.path}</button><span className="faint">{t('cx.doc.revision',{n:n.revision})}</span>{undone?<span className="faint">{t('chat.write.undone')}</span>:<button className="chat-undo" disabled={busy} onClick={()=>{setBusy(true);void docSync.revert(n.changesetId,n.path).then(ok=>setUndone(ok)).finally(()=>setBusy(false))}}>{t('common.undo')}</button>}</div>
}

/* ---------- the list ---------- */
type Block = { k: 'node'; n: TNode; prev?: TNode; key: string } | { k: 'proc'; nodes: ProcNode[]; key: string }

export function Transcript({ nodes, running, pendingSend, pendingTurn, chiefSession, canResult, onResult, onForkMessage, onReplyMessage, go, empty, loading, turns = {}, sessions, hasMoreHistory = false, loadingHistory = false, onLoadOlder, onOpenFile }: {
  nodes: TNode[]; running: boolean; /** Optimistic bubble + ticking working header shown until the real user message/turn header has content. */ pendingSend?: PendingSend & { showBubble?: boolean; showHeader?: boolean }; /** The turn this send created: its running header is replaced by the continuous send timer. */ pendingTurn?: number; chiefSession: boolean; canResult: boolean; onResult: (id: string, text: string, on: boolean) => void; onForkMessage?: (at: number) => void; onReplyMessage?: (m: { id: string; text: string }) => void; go: PageProps['go']; empty: ReactNode; loading: ReactNode
  /** Click-path hook: a file path inside a tool row opens the inspector's Files tab. */
  onOpenFile?: (target: FileOpenRequest) => void
  turns?: FoldedTranscript['turns']
  /** Session list used by hub-event rows to name the conversation an injected event belongs to. */
  sessions?: Session[]
  /** Older history is loaded in chunks when the reader scrolls to the top (never all at once). */
  hasMoreHistory?: boolean
  /** An older chunk is being fetched right now: show the spinner at the top instead of an empty gap. */
  loadingHistory?: boolean
  onLoadOlder?: () => void
}) {
  const t = useT()
  const { lang } = useStore()
  const scroller = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [away, setAway] = useState(false)
  const [fresh, setFresh] = useState(0)
  const [collapsedTurns,setCollapsedTurns]=useState<Set<number>>(()=>new Set())
  // Completed Bot turns start folded; the set remembers the ones the reader explicitly opened. Ordinary agents keep their
  // historical default-expanded behaviour, and running Bot turns stay open until they finish.
  const [expandedTurns,setExpandedTurns]=useState<Set<number>>(()=>new Set())
  const prevCount = useRef(nodes.length)
  const prevFirstId = useRef<string | undefined>(nodes[0]?.id)
  // Scroll anchor for prepending older chunks: keep the currently read message at the same screen position.
  const anchor = useRef<{ h: number; top: number } | null>(null)
  // The top-scroll trigger and an explicit click can land together: rate-limit so one gesture reveals one block.
  const lastOlderLoad = useRef(0)
  const resultRef = useRef(onResult); resultRef.current = onResult
  const stableResult = useCallback((id: string, text: string, on: boolean) => resultRef.current(id, text, on), [])

  const blocks = useMemo(() => {
    const out: Block[] = []
    nodes.forEach((n, i) => {
      if (n.k === 'info' && !n.goal) return
      if (isProcessNode(n)) { const last = out[out.length - 1]; if (last?.k === 'proc') last.nodes.push(n); else out.push({ k: 'proc', nodes: [n], key: 'proc:' + n.id }) }
      else out.push({ k: 'node', n, prev: nodes[i - 1], key: n.k + ':' + n.id })
    })
    return out
  }, [nodes])

  // Only a finished turn's final answer owns the footer; an interim sentence followed by tools is commentary.
  const tails = useMemo(() => finalAnswerIds(nodes, turns), [nodes, turns])
  const processTurns=useMemo(()=>new Set(nodes.filter(isProcessNode).flatMap(n=>'turn' in n?[n.turn]:[])),[nodes])
  // Turn numbers are re-assigned from 1 on every projection, so revealing OLDER history renumbers every turn. Collapse state
  // is therefore keyed by the turn's native start time (stable), never by its number: otherwise a prepend silently
  // folds/unfolds turns the reader is looking at and the page jumps.
  const turnKey = (turn: number): number => turns[turn]?.startedAt ?? -turn
  const isTurnCollapsed = (turn: number): boolean =>
    chiefSession && turns[turn]?.endedAt !== undefined ? !expandedTurns.has(turnKey(turn)) : collapsedTurns.has(turnKey(turn))
  const toggleTurn = (turn: number): void => {
    const k = turnKey(turn)
    if (chiefSession && turns[turn]?.endedAt !== undefined) {
      setExpandedTurns((prev) => { const next = new Set(prev); next.has(k) ? next.delete(k) : next.add(k); return next })
    } else {
      setCollapsedTurns((prev) => { const next = new Set(prev); next.has(k) ? next.delete(k) : next.add(k); return next })
    }
  }
  // Turn headers are derived, not recorded during render: build a map (block key → turn) once per fold instead of mutating a
  // Set while mapping (that made the render order-dependent and could not be memoised).
  const headers = useMemo(() => {
    // Keyed by block identity, never by a node id: a reasoning node and the assistant text of the same attempt share one
    // native id, and string keys would then hand the same turn header to two blocks (it used to render twice).
    const map = new Map<Block, number>()
    const seen = new Set<number>()
    for (const b of blocks) {
      const list = b.k === 'proc' ? b.nodes : [b.n]
      for (const node of list) {
        if (!('turn' in node) || seen.has(node.turn)) continue
        const meta = turns[node.turn]
        // Finished turns show "Completed, took …"; the turn that is still running shows "Working · …" right above it.
        if (meta === undefined || (!meta.endedAt && !running)) continue
        seen.add(node.turn)
        map.set(b, node.turn)
        break
      }
    }
    return map
  }, [blocks, turns, running])
  const headerFor = (b: Block) => {
    const turn = headers.get(b)
    if (turn === undefined) return null
    // One continuous timer per send: the pending turn's running header shows the send-time clock; once the turn ends the
    // normal completed header (also anchored at send time by the caller) takes over.
    if (pendingTurn !== undefined && turn === pendingTurn && turns[turn] && turns[turn]!.endedAt === undefined && pendingSend?.showHeader !== false && pendingSend) {
      return <PendingWorkHeader at={pendingSend.at} turn={turn} />
    }
    return <TurnHeader turn={turn} meta={turns[turn]!} foldable={processTurns.has(turn)} open={!isTurnCollapsed(turn)} onToggle={() => toggleTurn(turn)} />
  }
  const pendingTurnHasBlock = pendingTurn !== undefined && blocks.some((b) => headers.get(b) === pendingTurn)
  const turnOf = (b: Block): number | undefined => {
    // User/chief messages are conversation boundaries, never part of a Bot turn bubble.
    if (b.k === 'node' && b.n.k === 'user') return undefined
    const list = b.k === 'proc' ? b.nodes : [b.n]
    const n = list.find((x) => 'turn' in x && typeof x.turn === 'number')
    return n !== undefined && 'turn' in n ? n.turn : undefined
  }
  // Bot conversations: one rounded bubble per turn, so the collapsible header/work process lives inside the bubble too.
  const renderGroups = useMemo(() => {
    if (!chiefSession) return blocks.map((b) => [b])
    const out: Block[][] = []
    for (const b of blocks) {
      const isUser = b.k === 'node' && b.n.k === 'user'
      const turn = turnOf(b), last = out[out.length - 1]
      // Notices/errors have no turn of their own: keep them inside the Bot bubble they belong to instead of
      // rendering a raw E_DSH_VAULT_SYNC line outside the frame.
      if (!isUser && last !== undefined && turnOf(last[0]!) !== undefined && (turn === undefined || turnOf(last[0]!) === turn)) last.push(b)
      else out.push([b])
    }
    return out
  }, [blocks, chiefSession])
  const blockIndex = useMemo(() => new Map(blocks.map((b, i) => [b, i])), [blocks])
  const toBottom = (smooth = false) => { const el = scroller.current; if (!el) return; el.scrollTo({ top: el.scrollHeight, behavior: smooth && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto' }); stick.current = true; setAway(false); setFresh(0) }
  const loadOlderNow = () => {
    lastOlderLoad.current = Date.now()
    const el = scroller.current
    if (el) anchor.current = { h: el.scrollHeight, top: el.scrollTop }
    onLoadOlder?.()
  }
  const onScroll = () => {
    const el = scroller.current; if (!el) return
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    stick.current = near; setAway(!near); if (near) setFresh(0)
    remember()
    // Reaching the top starts the next page automatically. The spinner is rendered while `loadingHistory` is true;
    // keep a small cooldown so one gesture cannot request two blocks before React has applied the loading state.
    if (el.scrollTop <= 32 && !near && hasMoreHistory && !loadingHistory && onLoadOlder !== undefined
      && Date.now() - lastOlderLoad.current > 450) loadOlderNow()
  }

  // Land at the tail ONCE per mounted conversation (first content paint). A later `loading` flip (cache paint -> revalidation,
  // reconnect) used to force-scroll to the bottom and throw a reader who had scrolled up.
  const landed = useRef(false)
  useLayoutEffect(() => { if (!landed.current && !loading && nodes.length > 0) { landed.current = true; toBottom() } }, [loading, nodes.length]) // eslint-disable-line react-hooks/exhaustive-deps
  // Continuously remember a visible element and its offset while the reader is NOT following the tail. After any commit that
  // changes the content above (older history prepended by ANY path - top trigger, prefetch, reveal - or a spinner row
  // appearing/disappearing) put that same element back where it was. Height deltas alone are not enough: the spinner and the
  // prepended block change the height in different commits.
  const view = useRef<{ el: Element; y: number } | null>(null)
  const remember = () => {
    const sc = scroller.current; if (!sc || stick.current) { view.current = null; return }
    const top = sc.getBoundingClientRect().top
    const cand = sc.querySelectorAll('.chat-msg, .cx-process-seat, .cx-response-seat, .cx-turn-header, .cx-step')
    for (const el of cand) { const r = el.getBoundingClientRect(); if (r.bottom > top + 1) { view.current = { el, y: r.top - top }; return } }
    view.current = null
  }
  useLayoutEffect(() => {
    const sc = scroller.current; const v = view.current
    if (!sc || !v || stick.current || !sc.contains(v.el)) return
    const delta = (v.el.getBoundingClientRect().top - sc.getBoundingClientRect().top) - v.y
    if (Math.abs(delta) > 0.5) sc.scrollTop += delta
    remember()
  }) // every commit: cheap (one rect read), and it is the only place that sees the final layout
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !anchor.current) return
    if (!loadingHistory) anchor.current = null
  }, [nodes, loadingHistory])
  // Content grows (stream, expand, images): follow only while the reader is at the tail; otherwise leave the viewport alone.
  useEffect(() => {
    const el = inner.current; if (!el || typeof ResizeObserver === 'undefined') return
    let frame = 0
    const ro = new ResizeObserver(() => { if (stick.current && !frame) frame = requestAnimationFrame(() => { frame = 0; if (stick.current) { const s = scroller.current; if (s) s.scrollTop = s.scrollHeight } }) })
    ro.observe(el); return () => { ro.disconnect(); cancelAnimationFrame(frame) }
  }, [loading])
  useEffect(() => {
    const firstId = nodes[0]?.id
    // Only append-at-the-tail counts as "new". Revealing an older block prepends nodes and must never inflate the
    // floating unread pill into a fake "dozens of new messages" count.
    const prepended = firstId !== prevFirstId.current
    if (!prepended && nodes.length > prevCount.current && !stick.current) setFresh((f) => f + nodes.length - prevCount.current)
    prevCount.current = nodes.length
    prevFirstId.current = firstId
    const last = nodes[nodes.length - 1]
    if (last?.k === 'user' && last.from === 'you') toBottom() // you just sent: always go to the tail
  }, [nodes]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (pendingSend) toBottom() }, [pendingSend?.at]) // eslint-disable-line react-hooks/exhaustive-deps

    const renderBlockBody = (b: Block, i: number): ReactNode => {
      if (b.k === 'proc') return <div className="cx-process-seat">{headerFor(b)}{!isTurnCollapsed('turn' in b.nodes[0]! ? b.nodes[0].turn : -1)&&<ProcessGroup nodes={b.nodes} live={running && i === blocks.length - 1} onOpenFile={onOpenFile} />}</div>
      const n = b.n
      switch (n.k) {
        case 'doc': return <DocumentReceipt key={n.id} n={n} go={go} />
        case 'hub': return <HubRow key={n.id} n={n} sessions={sessions} go={go} />
        case 'user': return n.from === 'chief'
          ? <div key={n.id} className="chat-msg chat-msg-chief"><div className="chat-who"><Sparkles size={13} aria-hidden /><b>{t('chat.from.chief')}</b></div><div className="chat-text">{n.text}</div></div>
          : <div key={n.id} className="chat-msg chat-msg-you"><UserMessageBubble className="cx-user-bubble">{n.attachments?.length ? <div className="cx-att-row">{n.attachments.map((a) => <span key={a.id} className="cx-att-chip">{a.preview ? <img src={a.preview} alt="" /> : <FileText size={13} aria-hidden />}{a.name}</span>)}</div> : null}{n.text}</UserMessageBubble></div>
        case 'assistant': return <div className="cx-response-seat">{headerFor(b)}{(!isTurnCollapsed(n.turn)||tails.get(n.turn)===n.id)&&<AssistantMsg n={n} tail={tails.get(n.turn)===n.id} turnMeta={turns[n.turn]} chiefSession={chiefSession} canResult={canResult} onResult={stableResult} onForkMessage={onForkMessage} onReply={onReplyMessage} go={go} />}</div>
        case 'approval': {
          // Answered / expired approvals keep their record row.
          if (n.state !== 'pending') return <div key={n.id} className="cx-step"><div className="chat-line"><Check size={14} aria-hidden /><span className="cx-mono clamp-1">{n.action}</span><span className="faint">{t(`cx.approval.${n.state}`)}</span></div></div>
          // Pending requests live in the composer takeover now: the timeline keeps one quiet pointer, never a card.
          return <div key={n.id} className="cx-step"><div className="chat-line faint" data-decision-pending={n.id}><ShieldQuestion size={14} aria-hidden />{n.requestKind === 'unknown' ? t('cx.decision.inline.unknown') : t('cx.decision.inline.approval')}</div></div>
        }
        case 'question': {
          // Answered / expired questions keep the "question + chosen answer" record; a pending one points at the takeover.
          if (n.answers) return <div key={n.id} className="cx-question-record"><DisclosureRow expandOnRowClick icon={<StateDot state="done" />} title={t('cx.question.completed')} open expandable={false} onToggle={() => {}}>{n.questions.map((q) => <div className="cx-question-reply" key={q.id}><span>{q.text}</span><span className="faint">{answerLabel(q, n.answers![q.id] ?? '')}</span></div>)}</DisclosureRow></div>
          if (n.expired) return <div key={n.id} className="cx-step"><div className="chat-line faint"><X size={14} aria-hidden />{t('cx.question.expired')}</div></div>
          return <div key={n.id} className="cx-step"><div className="chat-line faint" data-decision-pending={n.id}><CircleHelp size={14} aria-hidden />{t('cx.decision.inline.question')}</div></div>
        }
        case 'compaction': return <div key={n.id} className="cx-divider"><span>{n.status === 'started' ? t('cx.compact.running') : n.status === 'done' ? t('cx.compact.done') : t('cx.compact.failed')}</span></div>
        case 'retry': return <div key={n.id} className="cx-notice" role="status"><AlertCircle size={14} aria-hidden />{t('cx.retry', { n: n.attempt })}{n.maxAttempts ? ` / ${n.maxAttempts}` : ''}{n.reason ? ` · ${n.reason}` : ''}</div>
        case 'info': return <div key={n.id} className="chat-line faint cx-runtime-info">{n.goal ? t('cx.goal', { goal: goalText(n.goal) }) : [n.model, n.effort, n.serviceTier].filter(Boolean).join(' · ')}</div>
        case 'input': return <div key={n.id} className={cx('cx-notice', (n.state === 'dropped' || n.state === 'withdrawn') && 'is-error')} role="status"><AlertCircle size={14} aria-hidden />{t(`cx.input.${n.state}`)}{n.reason ? ` · ${n.reason}` : ''}</div>
        case 'session': return <div key={n.id} className="cx-divider"><span>{t(`cx.session.${n.state}`)}</span></div>
        case 'notice': return <div key={n.id} className={cx('cx-notice', n.tone === 'error' && 'is-error')}><AlertCircle size={14} aria-hidden />{n.tone === 'stopped' ? t('cx.notice.stopped') : n.tone === 'overflow' ? t('cx.notice.overflow') : n.text || (n.tone === 'warn' ? t('cx.notice.warn') : n.tone === 'info' ? t('cx.notice.info') : t('cx.notice.error'))}</div>
        case 'unknown': return <UnknownRow key={n.id} name={n.name} />
        default: { const raw = n as unknown as { id?: string; name?: string }; return <UnknownRow key={raw.id ?? 'unknown'} name={raw.name ?? 'event'} /> }
      }
    }

  const subagentNames = useMemo(() => {
    const m = new Map<string, string>()
    const walk = (list: TNode[]): void => { for (const x of list) if (x.k === 'agent') { m.set(x.path[x.path.length - 1] ?? x.id, x.name); walk(x.nodes) } }
    walk(nodes)
    return m
  }, [nodes])
  return (
    <SubagentNames.Provider value={subagentNames}>
    <div className="cx-scroll-wrap">
      <div className="chat-scroll" ref={scroller} onScroll={onScroll} role="log" aria-live="off" aria-busy={running} aria-label={t('chat.log')} tabIndex={-1}>
        {loading && nodes.length === 0 ? (pendingSend ? <div className="chat-msgs" ref={inner} data-lang={lang}><OptimisticSend text={pendingSend.text} at={pendingSend.at} showHeader={pendingSend.showHeader ?? !running} showBubble={pendingSend.showBubble ?? true} /></div> : loading) : nodes.length === 0 ? (
          // Nothing real yet: the optimistic send (bubble + ticking working header) still fills the pane, so a slow engine
          // start never leaves the user staring at an empty "tell the agent what to do" page.
          pendingSend ? <div className="chat-msgs" ref={inner} data-lang={lang}><OptimisticSend text={pendingSend.text} at={pendingSend.at} showHeader={pendingSend.showHeader ?? !running} showBubble={pendingSend.showBubble ?? true} /></div> : empty
        ) : (
          <div className="chat-msgs" ref={inner} data-lang={lang}>
            {loadingHistory && <div className="cx-history" role="status">
              <span className="cx-history-loading"><Loader2 size={14} className="cx-spin" aria-hidden />{t('cx.history.loading')}</span>
            </div>}
            {renderGroups.map((group, gi) => {
              const turn = turnOf(group[0]!)
              const content = <>{group.map((b) => <Fragment key={b.key}>{renderBlockBody(b, blockIndex.get(b) ?? 0)}</Fragment>)}</>
              return turn !== undefined && chiefSession
                ? <div key={`bot:${group[0]!.key}`} className="cx-bot-turn">{content}</div>
                : <Fragment key={group[0]!.key}>{content}</Fragment>
            })}
            {pendingSend?.showBubble && <OptimisticSend text={pendingSend.text} at={pendingSend.at} showBubble showHeader={false} />}
            {pendingSend?.showHeader && !pendingTurnHasBlock && <PendingWorkHeader at={pendingSend.at} turn={pendingTurn} />}
          </div>
        )}
      </div>
      {away && <button type="button" className="cx-jump" onClick={() => toBottom(true)} aria-label={t('cx.jump')}><ArrowDown size={14} aria-hidden />{fresh > 0 ? t('cx.jump.new', { n: fresh }) : t('cx.jump')}</button>}
    </div>
    </SubagentNames.Provider>
  )
}

/** DSH TurnProcessNodeView chrome: 33px header, 0.5px divider, 16px clearance. */
function TurnHeader({meta,foldable,open,onToggle,turn}:{meta:FoldedTranscript['turns'][number];foldable:boolean;open:boolean;onToggle:()=>void;turn?:number}) {
  const t=useT()
  // A turn that is still running gets the same chrome, labelled "Working · 12s" and ticking every second, so the user sees
  // the agent is busy before the first token/answer lands instead of an empty gap above the process rows.
  const running=meta.endedAt===undefined
  const [now,setNow]=useState(()=>Date.now())
  useEffect(()=>{ if(!running)return; const id=window.setInterval(()=>setNow(Date.now()),1000); return ()=>window.clearInterval(id) },[running])
  const elapsed=Math.max(1,Math.round(((meta.endedAt??now)-meta.startedAt)/1000))
  const duration=elapsed>=60?t('cx.turn.duration.minutes',{m:Math.floor(elapsed/60),s:elapsed%60}):t('cx.turn.duration.seconds',{s:elapsed})
  const label=running?t('cx.turn.workingWithDuration',{duration}):meta.reason==='cancelled'?t('chat.stoppedMark'):meta.reason==='error'?t('cx.turn.failed'):t('cx.turn.completed',{duration})
  return <button type="button" className={cx('cx-turn-header',running&&'is-running')} data-turn={turn} data-turn-process="" data-turn-running={running||undefined} disabled={!foldable} aria-expanded={foldable?open:undefined} aria-busy={running||undefined} onClick={onToggle}><span className="cx-turn-label">{running&&<StateDot state="ongoing"/>}{label}</span>{foldable&&<ChevronDown size={14} className={open?'is-open':''}/>}</button>
}
function toolTitle(n:ToolNode,t:ReturnType<typeof useT>):string {
  // Codex collaboration tools are a native sub-agent channel, not a generic "other" tool. Give them a real label so the
  // expanded JSON is understandable and the row is not confused with ordinary shell/file calls.
  if (n.name === 'subagent.spawn') return n.status === 'running' ? t('cx.tool.subagent.spawnRunning') : t('cx.tool.subagent.spawnDone')
  // A tool row may carry its own display title (e.g. the synthetic Codex subagent spawn); never downgrade it to the
  // generic “tool completed” label.
  if (n.kind === 'other' && n.title) return n.title
  if (n.name.startsWith('collab.')) {
    const action = n.name.slice('collab.'.length)
    if (action === 'wait') {
      const args = toolArgsOf(n)
      const recv = args.args && typeof args.args === 'object' ? (args.args as { receivers?: unknown }).receivers : undefined
      const empty = Array.isArray(recv) && recv.length === 0
      if (empty) return t('cx.tool.collab.waitEmpty')
      return n.status === 'running' ? t('cx.tool.collab.waiting') : t('cx.tool.collab.waited')
    }
    if (action === 'spawnAgent' || action === 'spawn_agent') return t('cx.tool.collab.spawn')
    return t('cx.tool.collab.other')
  }
  if(n.status==='failed')return t('cx.tool.failed')
  if(n.status==='stopped')return t('cx.tool.stopped')
  const running=n.status==='running'
  const sem=toolSemantic(n)
  // Shell commands are named by what they DO ("Ran tests"), not by the tool that carried them.
  if(sem.category==='shell'&&sem.intent&&sem.intent!=='run'&&sem.intent!=='other')return t(running?`cx.tool.intent.running.${sem.intent}`:`cx.tool.intent.${sem.intent}`)
  if(sem.category==='mcp'&&sem.mcp)return t(running?'cx.tool.cat.running.mcp':'cx.tool.cat.mcp',{server:sem.mcp.server})
  if(['write','glob','list','web_search','todo','subagent','notebook','plan'].includes(sem.category))return t(running?`cx.tool.cat.running.${sem.category}`:`cx.tool.cat.${sem.category}`)
  const k=sem.category==='other'?n.kind:sem.kind
  return t(running?'cx.tool.running.'+k:'cx.tool.completed.'+k)
}

/** An event kind this build does not render yet: one grey line naming it. Silent drops hide real agent activity (DSH `fallback.ts`). */
function UnknownRow({ name }: { name: string }) {
  const t = useT()
  return <div className="chat-line faint cx-unknown" role="status"><AlertCircle size={14} aria-hidden />{t('cx.unknown', { name })}</div>
}

/** `info.goal` payload → one short human line (the protocol keeps the raw object; layouts differ per engine). */
function goalText(goal: Record<string, unknown> | null | undefined): string {
  if (!goal) return ''
  for (const k of ['title', 'text', 'objective', 'description', 'name', 'goal']) { const v = goal[k]; if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 200) }
  try { return JSON.stringify(goal).slice(0, 200) } catch { return '' }
}
