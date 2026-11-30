/**
 * Orca-architecture high-performance transcript renderer for AnywhereAI.
 *
 * Combines:
 *  - Reference-stable memoized rows (`RenderGroupRow`, `AssistantMsg`, `ProcessGroup`, `ToolGroup`, `ToolRow`) backed
 *    by Copy-on-Write `TNode` snapshots from `TranscriptFolder` — live 30fps streaming updates ONLY the active tail row.
 *  - Flow-Spacer virtualization (`@tanstack/react-virtual`) for long histories (160+ groups) without unmounting anchors.
 *  - Reader-intent autoscroll (`engine/autoscroll.ts`) + O(log N) binary-search viewport anchor preservation across
 *    history prepends, loading flips, and above-viewport disclosure expansions.
 *  - Orca right-edge `OrcaMessageRail` turn quick-navigator (desktop) + frosted `OrcaJumpToLatest` pill.
 *  - Full support for both coding-agent sessions (DSH / Claude / Codex / 17 ACP) and Bot Personal skin (`chiefSession`).
 */
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { AlertCircle, CircleHelp, Loader2, ShieldQuestion } from 'lucide-react'
import { Check, X } from '../../ui/icons'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { OrcaDisclosureRow } from './OrcaDisclosureRow'
import { useStore } from '../../lib/store'
import { useT } from '../../lib/i18n'
import {
  finalAnswerIds,
  isProcessNode,
  type TNode,
  type Transcript as FoldedTranscript,
} from '../../lib/agentEvents'
import type { FileOpenRequest } from '../inspector/model'
import type { Session } from '../../data/types'
import type { PageProps } from '../../App'
import { cx } from '../../ui'
import { answerLabel } from '../chat/questionPresentation'
import { friendlyNoticeKey } from '../chat/wikilinks'
import { OptimisticBubble, PendingWorkHeader, type PendingSend } from '../chat/OptimisticSend'
import {
  createProgrammaticScrollMarks,
  distanceFromBottom,
  geometryOf,
  nextFollowingEnd,
  readerGestureLeavesEnd,
  shouldShowJumpToLatest,
} from '../chat/engine/autoscroll'
import '../chat/chat-ext.css'
import './orca-chat.css'
import { ProcessGroup, SubagentNames, UnknownRow, type ProcNode } from './OrcaToolRun'
import { AssistantMsg, ChatTimeDivider, HubRow, TurnHeader, UserMsg, goalText } from './OrcaMessageRow'
import { OrcaJumpToLatest } from './OrcaJumpToLatest'
import { OrcaMessageRail, type RailTurnItem } from './OrcaMessageRail'
import { ProjectTranscriptContext, type ProjectTranscriptEnv } from './projectReceipts'

type Block = { k: 'node'; n: TNode; key: string } | { k: 'proc'; nodes: ProcNode[]; key: string }

/** Super Agent bubbles split like a chat history once this much time passes between them. */
const CHAT_BUBBLE_GAP_MS = 5 * 60 * 1000

function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a), db = new Date(b)
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate()
}

function sameProcNodes(a: readonly ProcNode[], b: readonly ProcNode[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function validAt(t: number | undefined): number | undefined {
  return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : undefined
}

function isTimeBreak(prev: number, cur: number): boolean {
  return cur - prev >= CHAT_BUBBLE_GAP_MS || !sameLocalDay(prev, cur)
}

function blockTimeRange(b: Block): { start: number; end: number } | undefined {
  if (b.k === 'proc') {
    let start: number | undefined
    let end: number | undefined
    for (const n of b.nodes) {
      const a = 'at' in n ? validAt(n.at) : undefined
      const e = ('endAt' in n ? validAt(n.endAt) : undefined) ?? a
      if (a !== undefined && (start === undefined || a < start)) start = a
      if (e !== undefined && (end === undefined || e > end)) end = e
    }
    return start !== undefined ? { start, end: end ?? start } : undefined
  }
  const n = b.n
  if (!('at' in n)) return undefined
  const a = validAt(n.at)
  return a !== undefined ? { start: a, end: a } : undefined
}

function groupTimeRange(group: readonly Block[], turns: FoldedTranscript['turns']): { start: number; end: number } | undefined {
  const first = group[0]
  if (first === undefined) return undefined
  if (first.k === 'node' && first.n.k === 'user') {
    const a = validAt(first.n.at)
    return a !== undefined ? { start: a, end: a } : undefined
  }
  const turn = turnOfBlock(first)
  if (turn === undefined) return undefined
  const meta = turns[turn]
  const metaStart = validAt(meta?.startedAt)
  const metaEnd = validAt(meta?.endedAt)
  if (metaStart !== undefined && metaEnd !== undefined) return { start: metaStart, end: metaEnd }
  let minStart: number | undefined
  let maxEnd: number | undefined
  for (const b of group) {
    const r = blockTimeRange(b)
    if (r === undefined) continue
    if (minStart === undefined || r.start < minStart) minStart = r.start
    if (maxEnd === undefined || r.end > maxEnd) maxEnd = r.end
  }
  const start = metaStart ?? minStart
  if (start === undefined) return undefined
  const end = metaEnd ?? (maxEnd !== undefined && maxEnd > start ? maxEnd : start)
  return { start, end }
}

function turnOfBlock(b: Block): number | undefined {
  if (b.k === 'node' && b.n.k === 'user') return undefined
  const list = b.k === 'proc' ? b.nodes : [b.n]
  const n = list.find((x) => 'turn' in x && typeof x.turn === 'number')
  return n !== undefined && 'turn' in n ? n.turn : undefined
}

interface ScrollAnchor {
  el: Element | null
  key: string | null
  y: number
  scrollTop: number
  scrollHeight: number
  groupIndex: number | null
}

/** Transient or non-message rows that must NEVER be chosen as a scroll anchor (time dividers unmount on prepend!). */
function isTransientAnchor(el: Element): boolean {
  return (
    el.classList.contains('cx-vspacer')
    || el.classList.contains('cx-history')
    || el.classList.contains('chat-time-break')
  )
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value)
  return value.replace(/["\\]/g, '\\$&')
}

/** O(log N) binary search over direct rendered children to locate the first visible message/turn child intersecting the top of the scrollport. */
function findTopVisibleChild(sc: HTMLDivElement, inner: HTMLDivElement): ScrollAnchor | null {
  const kids = inner.children
  const n = kids.length
  if (n === 0) return null
  const scTop = sc.getBoundingClientRect().top
  let lo = 0
  let hi = n - 1
  let hit = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const el = kids[mid]!
    const r = el.getBoundingClientRect()
    if (isTransientAnchor(el) || r.height <= 0) {
      // Skip non-anchor spacer/loading/time-divider/display:none rows linearly forward
      let k = mid + 1
      while (k <= hi) {
        const cand = kids[k]!
        if (!isTransientAnchor(cand) && cand.getBoundingClientRect().height > 0) break
        k++
      }
      if (k > hi) { hi = mid - 1; continue }
      const rk = kids[k]!.getBoundingClientRect()
      if (rk.bottom > scTop + 1) { hit = k; hi = mid - 1 } else { lo = k + 1 }
      continue
    }
    if (r.bottom > scTop + 1) { hit = mid; hi = mid - 1 } else { lo = mid + 1 }
  }
  if (hit < 0) return null
  const el = kids[hit]!
  const gAttr = el.getAttribute('data-orca-gidx')
  const groupIndex = gAttr !== null && gAttr !== '' && Number.isFinite(Number(gAttr)) ? Number(gAttr) : null
  return {
    el,
    key: el.getAttribute('data-orca-key'),
    y: el.getBoundingClientRect().top - scTop,
    scrollTop: sc.scrollTop,
    scrollHeight: sc.scrollHeight,
    groupIndex,
  }
}

interface RenderBlockProps {
  b: Block
  groupIndex: number
  isLastBlock: boolean
  headerTurn: number | undefined
  turnMeta: FoldedTranscript['turns'][number] | undefined
  foldable: boolean
  collapsed: boolean
  tailId: string | undefined
  chiefSession: boolean
  running: boolean
  canResult: boolean
  onResult: (id: string, text: string, on: boolean) => void
  onForkMessage?: (at: number) => void
  onReplyMessage?: (m: { id: string; text: string }) => void
  onToggleTurn: (turn: number) => void
  onOpenFile?: (target: FileOpenRequest) => void
  onOpenSubagent?: (id: string) => void
  onOpenDiff?: (path?: string) => void
  onOpenTerminal?: () => void
  onOpenUrl?: (url: string) => void
  sessions?: Session[]
  go: PageProps['go']
}

const RenderBlock = memo(function RenderBlock(p: RenderBlockProps) {
  const t = useT()
  const { b, headerTurn, turnMeta, foldable, collapsed, tailId, chiefSession, running, canResult, onResult, onForkMessage, onReplyMessage, onToggleTurn, onOpenFile, onOpenSubagent, onOpenDiff, onOpenTerminal, onOpenUrl, sessions, go } = p

  const header = headerTurn !== undefined && turnMeta !== undefined ? (
    <TurnHeader turn={headerTurn} meta={turnMeta} foldable={foldable} open={!collapsed} onToggle={() => onToggleTurn(headerTurn)} />
  ) : null

  if (b.k === 'proc') {
    return (
      <div className="cx-process-seat" data-orca-key={b.key}>
        {header}
        {!collapsed && (
          <ProcessGroup
            nodes={b.nodes}
            live={running && p.isLastBlock}
            onOpenFile={onOpenFile}
            onOpenSubagent={onOpenSubagent}
            onOpenDiff={onOpenDiff}
            onOpenTerminal={onOpenTerminal}
            onOpenUrl={onOpenUrl}
          />
        )}
      </div>
    )
  }

  const n = b.n
  switch (n.k) {
    case 'doc': return null
    case 'hub':
      return header ? (
        <div className="cx-process-seat" data-orca-key={b.key}>
          {header}
          <HubRow n={n} sessions={sessions} go={go} />
        </div>
      ) : (
        <HubRow n={n} sessions={sessions} go={go} />
      )
    case 'user': return <UserMsg n={n} groupIndex={p.groupIndex} anchorKey={b.key} />
    case 'assistant': {
      const isTail = tailId === n.id
      return (
        <div className="cx-response-seat" data-orca-key={b.key}>
          {header}
          {(!collapsed || isTail) && (
            <AssistantMsg
              n={n}
              tail={isTail}
              turnMeta={turnMeta}
              chiefSession={chiefSession}
              canResult={canResult}
              onResult={onResult}
              onForkMessage={onForkMessage}
              onReply={onReplyMessage}
              go={go}
            />
          )}
        </div>
      )
    }
    case 'approval':
      if (n.state !== 'pending') {
        return <div className="cx-step"><div className="chat-line"><Check size={14} aria-hidden /><span className="cx-mono clamp-1">{n.action}</span><span className="faint">{t(`cx.approval.${n.state}`)}</span></div>{n.reply && <p className="cx-approval-reply"><span className="faint">{t('cx.approval.yourReply')}</span>{n.reply}</p>}</div>
      }
      return <div className="cx-step"><div className="chat-line faint" data-decision-pending={n.id}><ShieldQuestion size={14} aria-hidden />{n.requestKind === 'unknown' ? t('cx.decision.inline.unknown') : t('cx.decision.inline.approval')}</div></div>
    case 'question':
      if (n.answers) {
        return (
          <div className="cx-question-record">
            <OrcaDisclosureRow icon={<span className="orca-icon-pill is-edit" aria-hidden><StateDot state="done" /></span>} title={t('cx.question.completed')} open expandable={false} onToggle={() => {}}>
              {n.questions.map((q) => (
                <div className="cx-question-reply" key={q.id}>
                  <span>{q.text}</span>
                  <span className="faint">{answerLabel(q, n.answers![q.id] ?? '')}</span>
                </div>
              ))}
            </OrcaDisclosureRow>
          </div>
        )
      }
      if (n.expired) return <div className="cx-step"><div className="chat-line faint"><X size={14} aria-hidden />{t('cx.question.expired')}</div></div>
      return <div className="cx-step"><div className="chat-line faint" data-decision-pending={n.id}><CircleHelp size={14} aria-hidden />{t('cx.decision.inline.question')}</div></div>
    case 'compaction':
      return <div className="cx-divider"><span>{n.status === 'started' ? t('cx.compact.running') : n.status === 'done' ? t('cx.compact.done') : t('cx.compact.failed')}</span></div>
    case 'retry':
      return <div className="cx-notice" role="status"><AlertCircle size={14} aria-hidden />{t('cx.retry', { n: n.attempt })}{n.maxAttempts ? ` / ${n.maxAttempts}` : ''}{n.reason ? ` · ${n.reason}` : ''}</div>
    case 'info':
      return <div className="chat-line faint cx-runtime-info">{n.goal ? t('cx.goal', { goal: goalText(n.goal) }) : [n.model, n.effort, n.serviceTier].filter(Boolean).join(' · ')}</div>
    case 'input':
      return <div className={cx('cx-notice', (n.state === 'dropped' || n.state === 'withdrawn') && 'is-error')} role="status"><AlertCircle size={14} aria-hidden />{t(`cx.input.${n.state}`)}{n.reason ? ` · ${n.reason}` : ''}</div>
    case 'session':
      return <div className="cx-divider"><span>{t(`cx.session.${n.state}`)}</span></div>
    case 'command':
      return (
        <div className={cx('cx-cmd-result', !n.ok && 'is-error')} role={n.ok ? 'status' : 'alert'}>
          <code>/{n.command}{n.args ? ` ${n.args}` : ''}</code>
          {(n.error || n.output) && <span>{n.error ?? n.output}</span>}
        </div>
      )
    case 'notice': {
      const friendly = friendlyNoticeKey(n.code, n.text)
      const label = n.tone === 'stopped' ? t('cx.notice.stopped')
        : n.tone === 'overflow' ? t('cx.notice.overflow')
          : friendly ? t(friendly)
            : n.text || (n.tone === 'warn' ? t('cx.notice.warn') : n.tone === 'info' ? t('cx.notice.info') : t('cx.notice.error'))
      return <div className={cx('cx-notice', n.tone === 'error' && !friendly && 'is-error')}><AlertCircle size={14} aria-hidden />{label}</div>
    }
    case 'unknown':
      return <UnknownRow name={n.name} />
    default: {
      const raw = n as unknown as { name?: string }
      return <UnknownRow name={raw.name ?? 'event'} />
    }
  }
}, (a, b) =>
  a.b === b.b
  && a.groupIndex === b.groupIndex
  && a.isLastBlock === b.isLastBlock
  && a.headerTurn === b.headerTurn
  && a.turnMeta === b.turnMeta
  && a.foldable === b.foldable
  && a.collapsed === b.collapsed
  && a.tailId === b.tailId
  && a.chiefSession === b.chiefSession
  && a.running === b.running
  && a.canResult === b.canResult
  && a.onResult === b.onResult
  && a.onForkMessage === b.onForkMessage
  && a.onReplyMessage === b.onReplyMessage
  && a.onToggleTurn === b.onToggleTurn
  && a.onOpenFile === b.onOpenFile
  && a.onOpenSubagent === b.onOpenSubagent
  && a.onOpenDiff === b.onOpenDiff
  && a.onOpenTerminal === b.onOpenTerminal
  && a.onOpenUrl === b.onOpenUrl
  && a.sessions === b.sessions
  && a.go === b.go)

export interface OrcaTranscriptProps {
  nodes: TNode[]
  running: boolean
  /** Optimistic bubble + ticking working header shown until the real user message/turn header has content. */
  pendingSend?: PendingSend & { showBubble?: boolean; showHeader?: boolean }
  /** The turn this send created: its running header is replaced by the continuous send timer. */
  pendingTurn?: number
  chiefSession: boolean
  canResult: boolean
  onResult: (id: string, text: string, on: boolean) => void
  onForkMessage?: (at: number) => void
  onReplyMessage?: (m: { id: string; text: string }) => void
  go: PageProps['go']
  empty: ReactNode
  loading: ReactNode
  /** Click-path hook: a file path inside a tool row opens the inspector's Files tab. */
  onOpenFile?: (target: FileOpenRequest) => void
  /** Deep-link from a subagent card/tool row into that subagent's lane in the right Orca workbench. */
  onOpenSubagent?: (id: string) => void
  /** Deep-link from a diff badge or rollup into the right Orca workbench Changes tab. */
  onOpenDiff?: (path?: string) => void
  /** Deep-link from a shell tool into the right Orca workbench Terminal tab. */
  onOpenTerminal?: () => void
  /** Deep-link from a web tool URL into the right Orca workbench Browser tab. */
  onOpenUrl?: (url: string) => void
  turns?: FoldedTranscript['turns']
  /** Session list used by hub-event rows to name the conversation an injected event belongs to. */
  sessions?: Session[]
  /** Older history is loaded in chunks when the reader scrolls to the top (never all at once). */
  hasMoreHistory?: boolean
  /** An older chunk is being fetched right now: show the spinner at the top instead of an empty gap. */
  loadingHistory?: boolean
  onLoadOlder?: () => void
  /** Project awareness for rendering 2-hop Anywhere receipts, Bot routing receipts, and kickoff labels. */
  projectEnv?: ProjectTranscriptEnv
}

export function OrcaTranscript({
  nodes,
  running,
  pendingSend,
  pendingTurn,
  chiefSession,
  canResult,
  onResult,
  onForkMessage,
  onReplyMessage,
  go,
  empty,
  loading,
  turns = {},
  sessions,
  hasMoreHistory = false,
  loadingHistory = false,
  onLoadOlder,
  onOpenFile,
  onOpenSubagent,
  onOpenDiff,
  onOpenTerminal,
  onOpenUrl,
  projectEnv,
}: OrcaTranscriptProps) {
  const t = useT()
  const { lang } = useStore()
  const scroller = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [away, setAway] = useState(false)
  const [fresh, setFresh] = useState(0)
  const [railAwake, setRailAwake] = useState(false)
  const [activeRailId, setActiveRailId] = useState<string | null>(null)
  const railTimer = useRef<number | null>(null)

  const [collapsedTurns, setCollapsedTurns] = useState<Set<number>>(() => new Set())
  const [expandedTurns, setExpandedTurns] = useState<Set<number>>(() => new Set())
  const prevCount = useRef(nodes.length)
  const prevFirstId = useRef<string | undefined>(nodes[0]?.id)
  const prevLastId = useRef<string | undefined>(nodes[nodes.length - 1]?.id)
  const prevFirstGroupKey = useRef<string | null>(null)
  const prevLoadingHistory = useRef(loadingHistory)
  const lastOlderLoad = useRef(0)
  /** Re-arm guard so a single top hit cannot chain-load multiple older blocks without leaving the top or gesturing up again. */
  const topLoadArmed = useRef(true)
  const touchActive = useRef(false)
  const snapBackFrame = useRef(0)
  const resultRef = useRef(onResult); resultRef.current = onResult
  const stableResult = useCallback((id: string, text: string, on: boolean) => resultRef.current(id, text, on), [])

  // Reference-stable Block assembly: untouched nodes/proc-groups reuse their exact previous Block object!
  const prevBlockCache = useRef<Map<string, Block>>(new Map())
  const blocks = useMemo(() => {
    const raw: Block[] = []
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!
      if (n.k === 'doc') continue
      if (n.k === 'info' && !n.goal) continue
      if (isProcessNode(n)) {
        const last = raw[raw.length - 1]
        const lastTurn = last?.k === 'proc' ? turnOfBlock(last) : undefined
        const nTurn = 'turn' in n && typeof n.turn === 'number' ? n.turn : undefined
        if (last?.k === 'proc' && (lastTurn === undefined || nTurn === undefined || lastTurn === nTurn)) {
          last.nodes.push(n)
        } else {
          raw.push({ k: 'proc', nodes: [n], key: 'proc:' + n.id })
        }
      } else {
        raw.push({ k: 'node', n, key: n.k + ':' + n.id })
      }
    }
    const prev = prevBlockCache.current
    const nextCache = new Map<string, Block>()
    const stable = raw.map((b) => {
      const old = prev.get(b.key)
      if (old) {
        if (b.k === 'node' && old.k === 'node' && old.n === b.n) { nextCache.set(b.key, old); return old }
        if (b.k === 'proc' && old.k === 'proc' && sameProcNodes(old.nodes, b.nodes)) { nextCache.set(b.key, old); return old }
      }
      nextCache.set(b.key, b)
      return b
    })
    prevBlockCache.current = nextCache
    return stable
  }, [nodes])

  const tails = useMemo(() => finalAnswerIds(nodes, turns), [nodes, turns])
  const processTurns = useMemo(() => {
    const set = new Set<number>()
    for (const n of nodes) if (isProcessNode(n) && 'turn' in n) set.add(n.turn)
    return set
  }, [nodes])

  const turnsRef = useRef(turns); turnsRef.current = turns
  const chiefRef = useRef(chiefSession); chiefRef.current = chiefSession
  const tailsRef = useRef(tails); tailsRef.current = tails
  const turnKey = (turn: number): number => turns[turn]?.startedAt ?? -turn
  const autoFoldBotTurn = (turn: number): boolean =>
    chiefSession && turns[turn]?.endedAt !== undefined && tails.has(turn)
  const isTurnCollapsed = (turn: number): boolean =>
    autoFoldBotTurn(turn) ? !expandedTurns.has(turnKey(turn)) : collapsedTurns.has(turnKey(turn))

  const toggleTurn = useCallback((turn: number): void => {
    const curTurns = turnsRef.current
    const k = curTurns[turn]?.startedAt ?? -turn
    if (chiefRef.current && curTurns[turn]?.endedAt !== undefined && tailsRef.current.has(turn)) {
      setExpandedTurns((prev) => { const next = new Set(prev); next.has(k) ? next.delete(k) : next.add(k); return next })
    } else {
      setCollapsedTurns((prev) => { const next = new Set(prev); next.has(k) ? next.delete(k) : next.add(k); return next })
    }
  }, [])

  const showPendingBubble = Boolean(pendingSend && (pendingSend.showBubble ?? true))
  const showPendingHeader = Boolean(pendingSend && (pendingSend.showHeader ?? !running))
  const showMessages = blocks.length > 0 || showPendingBubble || showPendingHeader

  const headers = useMemo(() => {
    const map = new Map<Block, number>()
    const seen = new Set<number>()
    for (const b of blocks) {
      const list = b.k === 'proc' ? b.nodes : [b.n]
      for (const node of list) {
        if (!('turn' in node) || seen.has(node.turn)) continue
        const meta = turns[node.turn]
        const isPendingActive = showPendingHeader && pendingTurn !== undefined && node.turn === pendingTurn
        if (meta === undefined || (!meta.endedAt && !running && !isPendingActive)) continue
        seen.add(node.turn)
        map.set(b, node.turn)
        break
      }
    }
    return map
  }, [blocks, turns, running, showPendingHeader, pendingTurn])

  // Super Agent: each turn stays in one bubble (process header + reply together); only turnless assistant rows split on a long pause.
  const renderGroups = useMemo(() => {
    if (!chiefSession) return blocks.map((b) => [b])
    const out: Block[][] = []
    for (const b of blocks) {
      const isUser = b.k === 'node' && b.n.k === 'user'
      const turn = turnOfBlock(b)
      const last = out[out.length - 1]
      const lastTurn = last !== undefined ? turnOfBlock(last[0]!) : undefined
      let splitTurnless = false
      if (
        last !== undefined
        && turn !== undefined
        && lastTurn === turn
        && turns[turn] === undefined
        && b.k === 'node' && b.n.k === 'assistant'
        && !last.some((x) => x.k === 'proc')
      ) {
        const prevAt = groupTimeRange(last, turns)?.end
        const curAt = blockTimeRange(b)?.start
        if (prevAt !== undefined && curAt !== undefined && isTimeBreak(prevAt, curAt)) splitTurnless = true
      }
      if (!isUser && !splitTurnless && last !== undefined && lastTurn !== undefined && (turn === undefined || lastTurn === turn)) {
        last.push(b)
      } else {
        out.push([b])
      }
    }
    return out
  }, [blocks, chiefSession, turns])

  const pendingHeaderGroupIndex = useMemo(() => {
    if (!showPendingHeader || pendingTurn === undefined) return -1
    for (let gi = 0; gi < renderGroups.length; gi++) {
      if (renderGroups[gi]!.some((b) => headers.get(b) === pendingTurn)) return gi
    }
    return -1
  }, [showPendingHeader, pendingTurn, renderGroups, headers])

  const lastBlock = blocks[blocks.length - 1]

  // Super Agent only: a centered clock sits between bubbles when the gap exceeds the threshold (or crosses midnight).
  const { timeBreaks, lastBubbleAt } = useMemo(() => {
    const map = new Map<number, number>()
    if (!chiefSession) return { timeBreaks: map, lastBubbleAt: undefined as number | undefined }
    let prev: number | undefined
    renderGroups.forEach((group, gi) => {
      const range = groupTimeRange(group, turns)
      if (range === undefined) return
      if (prev === undefined || isTimeBreak(prev, range.start)) map.set(gi, range.start)
      prev = range.end
    })
    return { timeBreaks: map, lastBubbleAt: prev }
  }, [renderGroups, chiefSession, turns])
  const pendingBreak = chiefSession && showPendingBubble && pendingSend && validAt(pendingSend.at) !== undefined
    && (lastBubbleAt === undefined || isTimeBreak(lastBubbleAt, pendingSend.at))
    ? pendingSend.at
    : undefined

  // Orca right-edge MessageRail ticks (one per user/chief prompt)
  const railItems = useMemo<RailTurnItem[]>(() => {
    const items: RailTurnItem[] = []
    let turnNum = 0
    for (let gi = 0; gi < renderGroups.length; gi++) {
      const first = renderGroups[gi]![0]!
      if (first.k === 'node' && first.n.k === 'user') {
        turnNum++
        // Peek at the next group to detect turn status
        const nextGroup = renderGroups[gi + 1]
        const nextTurn = nextGroup ? turnOfBlock(nextGroup[0]!) : undefined
        const nextMeta = nextTurn !== undefined ? turns[nextTurn] : undefined
        const status = nextMeta === undefined ? undefined : nextMeta.endedAt === undefined ? 'running' : nextMeta.reason === 'error' ? 'error' : 'done'
        items.push({
          id: first.n.id,
          groupIndex: gi,
          label: first.n.text.trim().slice(0, 120) || '…',
          turnNumber: turnNum,
          status,
        })
      }
    }
    return items
  }, [renderGroups, turns])

  // Orca reader-intent autoscroll
  const progMarks = useMemo(() => createProgrammaticScrollMarks(), [])
  const prevDistRef = useRef(0)

  // Engage Flow-Spacer virtualization only for genuinely long transcripts (160+ groups) and never toggle modes
  // mid-prepend while detached.
  const virtualModeRef = useRef(renderGroups.length > 160)
  if (!virtualModeRef.current && renderGroups.length > 160 && stick.current) {
    virtualModeRef.current = true
  }
  const useVirtual = virtualModeRef.current && renderGroups.length > 80
  const virtualizer = useVirtualizer({
    enabled: useVirtual,
    count: useVirtual ? renderGroups.length : 0,
    getScrollElement: () => scroller.current,
    estimateSize: () => 96,
    overscan: 8,
    anchorTo: 'end',
    followOnAppend: false,
    getItemKey: (index) => renderGroups[index]?.[0]?.key ?? index,
  })
  const virtualItems = useVirtual ? virtualizer.getVirtualItems() : []
  const topSpacerPx = useVirtual && virtualItems.length > 0 ? virtualItems[0]!.start : 0
  const bottomSpacerPx = useVirtual && virtualItems.length > 0
    ? Math.max(0, virtualizer.getTotalSize() - virtualItems[virtualItems.length - 1]!.end)
    : 0

  const view = useRef<ScrollAnchor | null>(null)
  const remember = useCallback(() => {
    const sc = scroller.current
    const inn = inner.current
    if (!sc || !inn || stick.current) { view.current = null; return }
    view.current = findTopVisibleChild(sc, inn)
  }, [])

  const toBottom = useCallback((smooth = false) => {
    const el = scroller.current
    if (!el) return
    const target = Math.max(0, el.scrollHeight - el.clientHeight)
    progMarks.mark(target)
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto',
    })
    stick.current = true
    view.current = null
    prevDistRef.current = 0
    topLoadArmed.current = true
    setAway(false)
    setFresh(0)
  }, [progMarks])

  const loadOlderNow = useCallback(() => {
    lastOlderLoad.current = Date.now()
    topLoadArmed.current = false
    remember()
    onLoadOlder?.()
  }, [onLoadOlder, remember])

  const onWheel = useCallback((e: ReactWheelEvent<HTMLDivElement>) => {
    const el = scroller.current
    if (!el) return
    if (stick.current && readerGestureLeavesEnd({ kind: 'wheel', deltaY: e.deltaY, zoom: e.ctrlKey }, geometryOf(el))) {
      stick.current = false
      setAway(true)
    }
    if (e.deltaY < 0 && !loadingHistory && Date.now() - lastOlderLoad.current > 600) {
      topLoadArmed.current = true
    }
  }, [loadingHistory])

  const onTouchStart = useCallback(() => {
    touchActive.current = true
    const el = scroller.current
    if (!el) return
    if (stick.current && readerGestureLeavesEnd({ kind: 'touch-drag' }, geometryOf(el))) {
      stick.current = false
      setAway(true)
    }
    if (!loadingHistory && Date.now() - lastOlderLoad.current > 600) {
      topLoadArmed.current = true
    }
  }, [loadingHistory])

  const onTouchEnd = useCallback(() => {
    touchActive.current = false
  }, [])

  const onKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    const el = scroller.current
    if (!el) return
    if (stick.current && readerGestureLeavesEnd({ kind: 'key', key: e.key, shift: e.shiftKey }, geometryOf(el))) {
      stick.current = false
      setAway(true)
    }
    if ((e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') && !loadingHistory && Date.now() - lastOlderLoad.current > 600) {
      topLoadArmed.current = true
    }
  }, [loadingHistory])

  const railItemsRef = useRef(railItems); railItemsRef.current = railItems

  const onScroll = useCallback(() => {
    const el = scroller.current
    if (!el) return
    const geo = geometryOf(el)
    const dist = distanceFromBottom(geo)
    const programmatic = progMarks.consume(geo.scrollTop)
    if (stick.current) {
      if (!programmatic && (dist > 80 || (geo.scrollTop <= 32 && hasMoreHistory && geo.scrollHeight > geo.clientHeight))) {
        stick.current = false
      }
    } else {
      const rearmed = nextFollowingEnd({
        following: false,
        programmatic,
        geometry: geo,
        previousDistanceFromEnd: prevDistRef.current,
        settling: loadingHistory,
      })
      if (rearmed) stick.current = true
    }
    prevDistRef.current = dist
    const showJump = shouldShowJumpToLatest(stick.current, geo)
    setAway(showJump)
    if (stick.current) setFresh(0)
    if (el.scrollTop > 48) topLoadArmed.current = true
    remember()

    // Wake right-edge rail briefly on reader scroll (desktop >= 2 turns)
    if (railItemsRef.current.length >= 2) {
      setRailAwake(true)
      if (railTimer.current !== null) window.clearTimeout(railTimer.current)
      railTimer.current = window.setTimeout(() => { railTimer.current = null; setRailAwake(false) }, 1400)
      const anchorEl = view.current?.el
      const gIdxAttr = anchorEl?.getAttribute('data-orca-gidx')
      if (gIdxAttr !== null && gIdxAttr !== undefined) {
        const gIdx = Number(gIdxAttr)
        let active: string | null = railItemsRef.current[0]?.id ?? null
        for (const item of railItemsRef.current) {
          if (item.groupIndex <= gIdx) active = item.id
          else break
        }
        setActiveRailId(active)
      }
    }

    if (!programmatic && topLoadArmed.current && el.scrollTop <= 32 && !stick.current && hasMoreHistory && !loadingHistory && onLoadOlder !== undefined
      && Date.now() - lastOlderLoad.current > 600) {
      loadOlderNow()
    }
  }, [hasMoreHistory, loadingHistory, loadOlderNow, onLoadOlder, progMarks, remember])

  useEffect(() => () => {
    if (railTimer.current !== null) window.clearTimeout(railTimer.current)
    if (snapBackFrame.current) cancelAnimationFrame(snapBackFrame.current)
  }, [])

  const onSelectRail = useCallback((item: RailTurnItem) => {
    const sc = scroller.current
    if (!sc) return
    stick.current = false
    setActiveRailId(item.id)
    if (useVirtual) {
      virtualizer.scrollToIndex(item.groupIndex, { align: 'start', behavior: 'smooth' })
      return
    }
    const target = sc.querySelector(`[data-orca-gidx="${item.groupIndex}"]`)
    if (target) target.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }, [useVirtual, virtualizer])

  // Land at tail ONCE per mounted conversation
  const landed = useRef(false)
  useLayoutEffect(() => {
    if (!landed.current && !loading && nodes.length > 0) { landed.current = true; toBottom() }
  }, [loading, nodes.length, toBottom])

  // Anchor compensation ONLY on layout-changing commits (history prepend / loading spinner / nodes change) when detached.
  // Uses a 3-tier strategy so prepends NEVER leave the reader stranded at `scrollTop = 0`:
  //   1) exact remembered DOM node delta (when still mounted and visible),
  //   2) re-located DOM node via stable `data-orca-key` (when re-folded into a fresh DOM node),
  //   3) virtualizer offset / `scrollHeight` delta fallback (when mid-turn key merges or virtual overscan unmounted the node).
  useLayoutEffect(() => {
    const sc = scroller.current
    const inn = inner.current
    const curFirstKey = renderGroups[0]?.[0]?.key ?? null
    const oldFirstKey = prevFirstGroupKey.current
    let prependedCount = 0
    if (oldFirstKey !== null && curFirstKey !== null && curFirstKey !== oldFirstKey) {
      const idx = renderGroups.findIndex((g) => g[0]?.key === oldFirstKey)
      if (idx > 0) prependedCount = idx
    }
    const loadJustFinished = prevLoadingHistory.current && !loadingHistory
    prevFirstGroupKey.current = curFirstKey
    prevLoadingHistory.current = loadingHistory

    if (prependedCount > 0 || loadJustFinished) {
      lastOlderLoad.current = Date.now()
    }

    const v = view.current
    if (!sc || !inn || !v || stick.current) return

    let nextTop: number | null = null
    if (v.el && sc.contains(v.el) && v.el.getBoundingClientRect().height > 0) {
      const delta = (v.el.getBoundingClientRect().top - sc.getBoundingClientRect().top) - v.y
      if (Math.abs(delta) > 0.5) nextTop = Math.max(0, sc.scrollTop + delta)
    } else if (v.key) {
      const matched = inn.querySelector(`[data-orca-key="${escapeAttrValue(v.key)}"]`)
      if (matched && matched.getBoundingClientRect().height > 0) {
        const delta = (matched.getBoundingClientRect().top - sc.getBoundingClientRect().top) - v.y
        if (Math.abs(delta) > 0.5) nextTop = Math.max(0, sc.scrollTop + delta)
      }
    }

    if (nextTop === null && prependedCount > 0) {
      if (useVirtual) {
        const targetIdx = (v.groupIndex ?? 0) + prependedCount
        const offsetInfo = virtualizer.getOffsetForIndex(targetIdx, 'start')
        const estimated = offsetInfo ? offsetInfo[0] : (prependedCount * 96)
        nextTop = Math.max(0, estimated - v.y)
      } else {
        const heightDelta = sc.scrollHeight - v.scrollHeight
        if (heightDelta > 0.5) nextTop = Math.max(0, v.scrollTop + heightDelta)
      }
    }

    if (nextTop !== null && Math.abs(nextTop - sc.scrollTop) > 0.5) {
      progMarks.mark(nextTop)
      sc.scrollTop = nextTop
      if (useVirtual) virtualizer.scrollToOffset(nextTop, { align: 'start', behavior: 'auto' })
      // Mobile WebKit/WKWebView momentum can overwrite a synchronous `scrollTop` write back to `0` on the
      // next compositor frame right after a top-edge fling; restore once if it snapped back to <= 32.
      if (prependedCount > 0 && nextTop > 32) {
        const restoredTop = nextTop
        if (snapBackFrame.current) cancelAnimationFrame(snapBackFrame.current)
        snapBackFrame.current = requestAnimationFrame(() => {
          snapBackFrame.current = 0
          const el = scroller.current
          if (!el || stick.current || touchActive.current) return
          if (el.scrollTop <= 32 && restoredTop - el.scrollTop > 24) {
            progMarks.mark(restoredTop)
            el.scrollTop = restoredTop
            if (useVirtual) virtualizer.scrollToOffset(restoredTop, { align: 'start', behavior: 'auto' })
            remember()
          }
        })
      }
    }
    if (sc.scrollTop > 48) topLoadArmed.current = true
    remember()
  }, [renderGroups, loadingHistory, collapsedTurns, expandedTurns, progMarks, remember, useVirtual, virtualizer])

  // Content height growth (streaming tokens, image load, above-viewport child disclosure toggle)
  useEffect(() => {
    const el = inner.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let frame = 0
    const ro = new ResizeObserver(() => {
      if (stick.current) {
        if (!frame) {
          frame = requestAnimationFrame(() => {
            frame = 0
            if (stick.current) {
              const s = scroller.current
              if (s) { progMarks.mark(Math.max(0, s.scrollHeight - s.clientHeight)); s.scrollTop = s.scrollHeight }
            }
          })
        }
      } else {
        // Detached reader: if a child disclosure row ABOVE the viewport expanded/collapsed, restore anchor synchronously!
        const sc = scroller.current
        const v = view.current
        if (sc && v && v.el && sc.contains(v.el) && v.el.getBoundingClientRect().height > 0) {
          const delta = (v.el.getBoundingClientRect().top - sc.getBoundingClientRect().top) - v.y
          if (Math.abs(delta) > 0.5) {
            const nextTop = sc.scrollTop + delta
            progMarks.mark(nextTop)
            sc.scrollTop = nextTop
          }
        }
      }
    })
    ro.observe(el)
    return () => { ro.disconnect(); if (frame) cancelAnimationFrame(frame) }
  }, [showMessages, progMarks])

  // Viewport shrink (phone keyboard opening, the composer growing a line): move the messages up with it, like a
  // messenger — the bottom edge of what you were reading stays just above the composer. At the end: stay at the end.
  useEffect(() => {
    const sc = scroller.current
    if (!sc || typeof ResizeObserver === 'undefined') return
    let last = sc.clientHeight
    const ro = new ResizeObserver(() => {
      const h = sc.clientHeight, shrink = last - h
      last = h
      if (shrink <= 0.5) return
      const nextTop = stick.current ? Math.max(0, sc.scrollHeight - h) : sc.scrollTop + shrink
      progMarks.mark(nextTop)
      sc.scrollTop = nextTop
      remember()
    })
    ro.observe(sc)
    return () => ro.disconnect()
  }, [progMarks, remember])

  // Track unread tail appends (never count prepended history as unread, and only auto-scroll on a NEW user message!)
  useEffect(() => {
    const firstId = nodes[0]?.id
    const last = nodes[nodes.length - 1]
    const lastId = last?.id
    const prepended = firstId !== prevFirstId.current
    const newTailUser = last?.k === 'user' && last.from === 'you' && lastId !== prevLastId.current
    if (!prepended && nodes.length > prevCount.current && !stick.current) {
      setFresh((f) => f + nodes.length - prevCount.current)
    }
    prevCount.current = nodes.length
    prevFirstId.current = firstId
    prevLastId.current = lastId
    if (newTailUser) toBottom()
  }, [nodes, toBottom])

  useEffect(() => { if (pendingSend) toBottom() }, [pendingSend?.at, toBottom]) // eslint-disable-line react-hooks/exhaustive-deps

  const subagentNames = useMemo(() => {
    const m = new Map<string, string>()
    const walk = (list: TNode[]): void => {
      for (const x of list) if (x.k === 'agent') { m.set(x.path[x.path.length - 1] ?? x.id, x.name); walk(x.nodes) }
    }
    walk(nodes)
    return m
  }, [nodes])

  const renderGroupContent = (group: Block[], gi: number) =>
    group.map((b) => {
      const rawHTurn = headers.get(b)
      const suppressPendingHeader = showPendingHeader && pendingTurn !== undefined && gi === pendingHeaderGroupIndex && rawHTurn === pendingTurn
      const hTurn = suppressPendingHeader ? undefined : rawHTurn
      const bTurn = b.k === 'proc' ? ('turn' in b.nodes[0]! ? b.nodes[0].turn : -1) : b.n.k === 'assistant' ? b.n.turn : -1
      const metaTurn = rawHTurn ?? (bTurn >= 0 ? bTurn : undefined)
      return (
        <RenderBlock
          key={b.key}
          b={b}
          groupIndex={gi}
          isLastBlock={b === lastBlock}
          headerTurn={hTurn}
          turnMeta={metaTurn !== undefined ? turns[metaTurn] : undefined}
          foldable={hTurn !== undefined ? processTurns.has(hTurn) : false}
          collapsed={bTurn >= 0 ? isTurnCollapsed(bTurn) : false}
          tailId={b.k === 'node' && b.n.k === 'assistant' ? tails.get(b.n.turn) : undefined}
          chiefSession={chiefSession}
          running={running}
          canResult={canResult}
          onResult={stableResult}
          onForkMessage={onForkMessage}
          onReplyMessage={onReplyMessage}
          onToggleTurn={toggleTurn}
          onOpenFile={onOpenFile}
          onOpenSubagent={onOpenSubagent}
          onOpenDiff={onOpenDiff}
          onOpenTerminal={onOpenTerminal}
          onOpenUrl={onOpenUrl}
          sessions={b.k === 'node' && b.n.k === 'hub' ? sessions : undefined}
          go={go}
        />
      )
    })

  // Render ONE unified `.chat-msgs` child list so `<PendingWorkHeader>` keeps the exact same parent, key, and DOM
  // node across draft loading → user echo → turn start → first live output (zero unmount, zero spinner/timer reset).
  const pendingHeaderEl = showPendingHeader && pendingSend ? (
    <PendingWorkHeader
      key={`pending-work:${pendingSend.at}`}
      at={pendingSend.at}
      turn={pendingTurn}
      bot={chiefSession}
    />
  ) : null

  const renderMessageItems = (): ReactNode[] => {
    const items: ReactNode[] = []
    if (loadingHistory) {
      items.push(
        <div key="__history" className="cx-history" role="status">
          <span className="cx-history-loading">
            <Loader2 size={14} className="cx-spin" aria-hidden />
            {t('cx.history.loading')}
          </span>
        </div>,
      )
    }
    let placedPendingHeader = false
    if (useVirtual) {
      if (topSpacerPx > 0) items.push(<div key="__vtop" className="cx-vspacer" style={{ height: topSpacerPx }} aria-hidden />)
      for (const vi of virtualItems) {
        const group = renderGroups[vi.index]!
        const turn = turnOfBlock(group[0]!)
        const card = turn !== undefined && chiefSession
        const stamp = timeBreaks.get(vi.index)
        if (pendingHeaderEl && vi.index === pendingHeaderGroupIndex) {
          if (stamp !== undefined) items.push(<ChatTimeDivider key={`t:${vi.key}`} at={stamp} />)
          items.push(pendingHeaderEl)
          placedPendingHeader = true
          items.push(
            <div key={vi.key} data-index={vi.index} data-orca-gidx={vi.index} data-orca-key={String(vi.key)} ref={virtualizer.measureElement} className="cx-vrow">
              {card
                ? <div className="cx-bot-turn">{renderGroupContent(group, vi.index)}</div>
                : renderGroupContent(group, vi.index)}
            </div>,
          )
          continue
        }
        items.push(
          <div key={vi.key} data-index={vi.index} data-orca-gidx={vi.index} data-orca-key={String(vi.key)} ref={virtualizer.measureElement} className="cx-vrow">
            {stamp !== undefined && <ChatTimeDivider at={stamp} />}
            {card
              ? <div className="cx-bot-turn">{renderGroupContent(group, vi.index)}</div>
              : renderGroupContent(group, vi.index)}
          </div>,
        )
      }
      if (bottomSpacerPx > 0) items.push(<div key="__vbot" className="cx-vspacer" style={{ height: bottomSpacerPx }} aria-hidden />)
    } else {
      for (let gi = 0; gi < renderGroups.length; gi++) {
        const group = renderGroups[gi]!
        const gKey = group[0]!.key
        const turn = turnOfBlock(group[0]!)
        const stamp = timeBreaks.get(gi)
        if (stamp !== undefined) items.push(<ChatTimeDivider key={`t:${gKey}`} at={stamp} />)
        if (pendingHeaderEl && gi === pendingHeaderGroupIndex) {
          items.push(pendingHeaderEl)
          placedPendingHeader = true
        }
        if (turn !== undefined && chiefSession) {
          items.push(<div key={`bot:${gKey}`} data-orca-gidx={gi} data-orca-key={gKey} className="cx-bot-turn">{renderGroupContent(group, gi)}</div>)
        } else {
          items.push(<Fragment key={gKey}>{renderGroupContent(group, gi)}</Fragment>)
        }
      }
    }
    if (pendingBreak !== undefined) items.push(<ChatTimeDivider key="pending-break" at={pendingBreak} />)
    if (showPendingBubble && pendingSend) {
      items.push(<OptimisticBubble key={`pending-bubble:${pendingSend.at}`} text={pendingSend.text} attachments={pendingSend.attachments} />)
    }
    if (pendingHeaderEl && !placedPendingHeader) {
      items.push(pendingHeaderEl)
    }
    return items
  }

  return (
    <ProjectTranscriptContext.Provider value={projectEnv ?? null}>
      <SubagentNames.Provider value={subagentNames}>
        <div className="cx-scroll-wrap">
          <div
            className="chat-scroll"
            ref={scroller}
            onScroll={onScroll}
            onWheel={onWheel}
            onTouchStart={onTouchStart}
            onTouchEnd={onTouchEnd}
            onTouchCancel={onTouchEnd}
            onKeyDown={onKeyDown}
            role="log"
            aria-live="off"
            aria-busy={running}
            aria-label={t('chat.log')}
            tabIndex={-1}
          >
            {!showMessages ? (
              loading || empty
            ) : (
              <div className="chat-msgs" ref={inner} data-lang={lang}>
                {renderMessageItems()}
              </div>
            )}
          </div>
          <OrcaMessageRail items={railItems} activeId={activeRailId} awake={railAwake} onSelect={onSelectRail} />
          <OrcaJumpToLatest visible={away} unreadCount={fresh} onJump={() => toBottom(true)} />
        </div>
      </SubagentNames.Provider>
    </ProjectTranscriptContext.Provider>
  )
}
