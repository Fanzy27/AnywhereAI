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
import { AlertCircle, Check, CircleHelp, Loader2, ShieldQuestion, X } from 'lucide-react'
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
import { OptimisticSend, PendingWorkHeader, type PendingSend } from '../chat/OptimisticSend'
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
import { AssistantMsg, ChatTimeDivider, DocumentReceipt, HubRow, TurnHeader, UserMsg, goalText } from './OrcaMessageRow'
import { OrcaJumpToLatest } from './OrcaJumpToLatest'
import { OrcaMessageRail, type RailTurnItem } from './OrcaMessageRail'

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

function turnOfBlock(b: Block): number | undefined {
  if (b.k === 'node' && b.n.k === 'user') return undefined
  const list = b.k === 'proc' ? b.nodes : [b.n]
  const n = list.find((x) => 'turn' in x && typeof x.turn === 'number')
  return n !== undefined && 'turn' in n ? n.turn : undefined
}

/** O(log N) binary search over direct rendered children to locate the first child intersecting the top of the scrollport. */
function findTopVisibleChild(sc: HTMLDivElement, inner: HTMLDivElement): { el: Element; y: number } | null {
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
    if (el.classList.contains('cx-vspacer') || el.classList.contains('cx-history')) {
      // Skip non-anchor spacer/loading rows linearly forward
      let k = mid + 1
      while (k <= hi && (kids[k]!.classList.contains('cx-vspacer') || kids[k]!.classList.contains('cx-history'))) k++
      if (k > hi) { hi = mid - 1; continue }
      const r = kids[k]!.getBoundingClientRect()
      if (r.bottom > scTop + 1) { hit = k; hi = mid - 1 } else { lo = k + 1 }
      continue
    }
    const r = el.getBoundingClientRect()
    if (r.bottom > scTop + 1) { hit = mid; hi = mid - 1 } else { lo = mid + 1 }
  }
  if (hit < 0) return null
  const el = kids[hit]!
  return { el, y: el.getBoundingClientRect().top - scTop }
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
  pendingTurn: number | undefined
  pendingSend: (PendingSend & { showBubble?: boolean; showHeader?: boolean }) | undefined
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
  const { b, headerTurn, turnMeta, foldable, collapsed, tailId, pendingTurn, pendingSend, chiefSession, running, canResult, onResult, onForkMessage, onReplyMessage, onToggleTurn, onOpenFile, onOpenSubagent, onOpenDiff, onOpenTerminal, onOpenUrl, sessions, go } = p

  const header = headerTurn !== undefined && turnMeta !== undefined ? (
    pendingTurn !== undefined && headerTurn === pendingTurn && turnMeta.endedAt === undefined && pendingSend?.showHeader !== false && pendingSend ? (
      <PendingWorkHeader at={pendingSend.at} turn={headerTurn} />
    ) : (
      <TurnHeader turn={headerTurn} meta={turnMeta} foldable={foldable} open={!collapsed} onToggle={() => onToggleTurn(headerTurn)} />
    )
  ) : null

  if (b.k === 'proc') {
    return (
      <div className="cx-process-seat">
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
    case 'doc': return <DocumentReceipt n={n} go={go} />
    case 'hub': return <HubRow n={n} sessions={sessions} go={go} />
    case 'user': return <UserMsg n={n} groupIndex={p.groupIndex} />
    case 'assistant': {
      const isTail = tailId === n.id
      return (
        <div className="cx-response-seat">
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
        return <div className="cx-step"><div className="chat-line"><Check size={14} aria-hidden /><span className="cx-mono clamp-1">{n.action}</span><span className="faint">{t(`cx.approval.${n.state}`)}</span></div></div>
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
  && a.pendingTurn === b.pendingTurn
  && a.pendingSend === b.pendingSend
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
  const lastOlderLoad = useRef(0)
  const resultRef = useRef(onResult); resultRef.current = onResult
  const stableResult = useCallback((id: string, text: string, on: boolean) => resultRef.current(id, text, on), [])

  // Reference-stable Block assembly: untouched nodes/proc-groups reuse their exact previous Block object!
  const prevBlockCache = useRef<Map<string, Block>>(new Map())
  const blocks = useMemo(() => {
    const raw: Block[] = []
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!
      if (n.k === 'info' && !n.goal) continue
      if (isProcessNode(n)) {
        const last = raw[raw.length - 1]
        if (last?.k === 'proc') last.nodes.push(n)
        else raw.push({ k: 'proc', nodes: [n], key: 'proc:' + n.id })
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

  const headers = useMemo(() => {
    const map = new Map<Block, number>()
    const seen = new Set<number>()
    for (const b of blocks) {
      const list = b.k === 'proc' ? b.nodes : [b.n]
      for (const node of list) {
        if (!('turn' in node) || seen.has(node.turn)) continue
        const meta = turns[node.turn]
        if (meta === undefined || (!meta.endedAt && !running)) continue
        seen.add(node.turn)
        map.set(b, node.turn)
        break
      }
    }
    return map
  }, [blocks, turns, running])

  const pendingTurnHasBlock = pendingTurn !== undefined && blocks.some((b) => headers.get(b) === pendingTurn)

  const renderGroups = useMemo(() => {
    if (!chiefSession) return blocks.map((b) => [b])
    const out: Block[][] = []
    for (const b of blocks) {
      const isUser = b.k === 'node' && b.n.k === 'user'
      const turn = turnOfBlock(b)
      const last = out[out.length - 1]
      if (!isUser && last !== undefined && turnOfBlock(last[0]!) !== undefined && (turn === undefined || turnOfBlock(last[0]!) === turn)) {
        last.push(b)
      } else {
        out.push([b])
      }
    }
    return out
  }, [blocks, chiefSession])

  const lastBlock = blocks[blocks.length - 1]

  // Super Agent only: a centered clock before a bubble when the previous bubble is more than a few minutes earlier (or another day).
  const { timeBreaks, lastBubbleAt } = useMemo(() => {
    const map = new Map<string, number>()
    if (!chiefSession) return { timeBreaks: map, lastBubbleAt: undefined as number | undefined }
    let prev: number | undefined
    for (const group of renderGroups) {
      for (const b of group) {
        if (b.k !== 'node' || (b.n.k !== 'user' && b.n.k !== 'assistant')) continue
        const at = b.n.at
        if (!Number.isFinite(at) || at <= 0) continue
        if (prev === undefined || at - prev >= CHAT_BUBBLE_GAP_MS || !sameLocalDay(prev, at)) map.set(b.key, at)
        prev = at
      }
    }
    return { timeBreaks: map, lastBubbleAt: prev }
  }, [renderGroups, chiefSession])
  const pendingBreak = chiefSession && pendingSend?.showBubble && Number.isFinite(pendingSend.at) && pendingSend.at > 0
    && (lastBubbleAt === undefined || pendingSend.at - lastBubbleAt >= CHAT_BUBBLE_GAP_MS || !sameLocalDay(lastBubbleAt, pendingSend.at))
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
    count: useVirtual ? renderGroups.length : 0,
    getScrollElement: () => scroller.current,
    estimateSize: () => 96,
    overscan: 8,
    getItemKey: (index) => renderGroups[index]?.[0]?.key ?? index,
  })
  const virtualItems = useVirtual ? virtualizer.getVirtualItems() : []
  const topSpacerPx = useVirtual && virtualItems.length > 0 ? virtualItems[0]!.start : 0
  const bottomSpacerPx = useVirtual && virtualItems.length > 0
    ? Math.max(0, virtualizer.getTotalSize() - virtualItems[virtualItems.length - 1]!.end)
    : 0

  const view = useRef<{ el: Element; y: number } | null>(null)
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
    setAway(false)
    setFresh(0)
  }, [progMarks])

  const loadOlderNow = useCallback(() => {
    lastOlderLoad.current = Date.now()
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
  }, [])

  const onTouchStart = useCallback(() => {
    const el = scroller.current
    if (!el) return
    if (stick.current && readerGestureLeavesEnd({ kind: 'touch-drag' }, geometryOf(el))) {
      stick.current = false
      setAway(true)
    }
  }, [])

  const onKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    const el = scroller.current
    if (!el) return
    if (stick.current && readerGestureLeavesEnd({ kind: 'key', key: e.key, shift: e.shiftKey }, geometryOf(el))) {
      stick.current = false
      setAway(true)
    }
  }, [])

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

    if (el.scrollTop <= 32 && !stick.current && hasMoreHistory && !loadingHistory && onLoadOlder !== undefined
      && Date.now() - lastOlderLoad.current > 450) {
      loadOlderNow()
    }
  }, [hasMoreHistory, loadingHistory, loadOlderNow, onLoadOlder, progMarks, remember])

  useEffect(() => () => { if (railTimer.current !== null) window.clearTimeout(railTimer.current) }, [])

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

  // Anchor compensation ONLY on layout-changing commits (history prepend / loading spinner / nodes change) when detached
  useLayoutEffect(() => {
    const sc = scroller.current
    const v = view.current
    if (!sc || !v || stick.current || !sc.contains(v.el)) return
    const delta = (v.el.getBoundingClientRect().top - sc.getBoundingClientRect().top) - v.y
    if (Math.abs(delta) > 0.5) {
      const nextTop = sc.scrollTop + delta
      progMarks.mark(nextTop)
      sc.scrollTop = nextTop
    }
    remember()
  }, [renderGroups, loadingHistory, collapsedTurns, expandedTurns, progMarks, remember])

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
        if (sc && v && sc.contains(v.el)) {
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
  }, [loading, progMarks])

  // Track unread tail appends (never count prepended history as unread!)
  useEffect(() => {
    const firstId = nodes[0]?.id
    const prepended = firstId !== prevFirstId.current
    if (!prepended && nodes.length > prevCount.current && !stick.current) {
      setFresh((f) => f + nodes.length - prevCount.current)
    }
    prevCount.current = nodes.length
    prevFirstId.current = firstId
    const last = nodes[nodes.length - 1]
    if (last?.k === 'user' && last.from === 'you') toBottom()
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
      const hTurn = headers.get(b)
      const bTurn = b.k === 'proc' ? ('turn' in b.nodes[0]! ? b.nodes[0].turn : -1) : b.n.k === 'assistant' ? b.n.turn : -1
      const metaTurn = hTurn ?? (bTurn >= 0 ? bTurn : undefined)
      const stamp = timeBreaks.get(b.key)
      return (
        <Fragment key={b.key}>
        {stamp !== undefined && <ChatTimeDivider at={stamp} />}
        <RenderBlock
          b={b}
          groupIndex={gi}
          isLastBlock={b === lastBlock}
          headerTurn={hTurn}
          turnMeta={metaTurn !== undefined ? turns[metaTurn] : undefined}
          foldable={hTurn !== undefined ? processTurns.has(hTurn) : false}
          collapsed={bTurn >= 0 ? isTurnCollapsed(bTurn) : false}
          tailId={b.k === 'node' && b.n.k === 'assistant' ? tails.get(b.n.turn) : undefined}
          pendingTurn={pendingTurn}
          pendingSend={pendingSend}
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
          sessions={sessions}
          go={go}
        />
        </Fragment>
      )
    })

  return (
    <SubagentNames.Provider value={subagentNames}>
      <div className="cx-scroll-wrap">
        <div
          className="chat-scroll"
          ref={scroller}
          onScroll={onScroll}
          onWheel={onWheel}
          onTouchStart={onTouchStart}
          onKeyDown={onKeyDown}
          role="log"
          aria-live="off"
          aria-busy={running}
          aria-label={t('chat.log')}
          tabIndex={-1}
        >
          {loading && nodes.length === 0 ? (
            pendingSend ? (
              <div className="chat-msgs" ref={inner} data-lang={lang}>
                {pendingBreak !== undefined && <ChatTimeDivider at={pendingBreak} />}
                <OptimisticSend text={pendingSend.text} at={pendingSend.at} showHeader={pendingSend.showHeader ?? !running} showBubble={pendingSend.showBubble ?? true} />
              </div>
            ) : loading
          ) : nodes.length === 0 ? (
            pendingSend ? (
              <div className="chat-msgs" ref={inner} data-lang={lang}>
                {pendingBreak !== undefined && <ChatTimeDivider at={pendingBreak} />}
                <OptimisticSend text={pendingSend.text} at={pendingSend.at} showHeader={pendingSend.showHeader ?? !running} showBubble={pendingSend.showBubble ?? true} />
              </div>
            ) : empty
          ) : (
            <div className="chat-msgs" ref={inner} data-lang={lang}>
              {loadingHistory && (
                <div className="cx-history" role="status">
                  <span className="cx-history-loading">
                    <Loader2 size={14} className="cx-spin" aria-hidden />
                    {t('cx.history.loading')}
                  </span>
                </div>
              )}
              {useVirtual ? (
                <>
                  {topSpacerPx > 0 && <div className="cx-vspacer" style={{ height: topSpacerPx }} aria-hidden />}
                  {virtualItems.map((vi) => {
                    const group = renderGroups[vi.index]!
                    const turn = turnOfBlock(group[0]!)
                    const card = turn !== undefined && chiefSession
                    return (
                      <div
                        key={vi.key}
                        data-index={vi.index}
                        data-orca-gidx={vi.index}
                        ref={virtualizer.measureElement}
                        className={card ? 'cx-bot-turn cx-vrow' : 'cx-vrow'}
                      >
                        {renderGroupContent(group, vi.index)}
                      </div>
                    )
                  })}
                  {bottomSpacerPx > 0 && <div className="cx-vspacer" style={{ height: bottomSpacerPx }} aria-hidden />}
                </>
              ) : (
                renderGroups.map((group, gi) => {
                  const turn = turnOfBlock(group[0]!)
                  if (turn !== undefined && chiefSession) {
                    return <div key={`bot:${group[0]!.key}`} data-orca-gidx={gi} className="cx-bot-turn">{renderGroupContent(group, gi)}</div>
                  }
                  return <Fragment key={group[0]!.key}>{renderGroupContent(group, gi)}</Fragment>
                })
              )}
              {pendingBreak !== undefined && <ChatTimeDivider at={pendingBreak} />}
              {pendingSend?.showBubble && <OptimisticSend text={pendingSend.text} at={pendingSend.at} showBubble showHeader={false} />}
              {pendingSend?.showHeader && !pendingTurnHasBlock && <PendingWorkHeader at={pendingSend.at} turn={pendingTurn} />}
            </div>
          )}
        </div>
        <OrcaMessageRail items={railItems} activeId={activeRailId} awake={railAwake} onSelect={onSelectRail} />
        <OrcaJumpToLatest visible={away} unreadCount={fresh} onJump={() => toBottom(true)} />
      </div>
    </SubagentNames.Provider>
  )
}
