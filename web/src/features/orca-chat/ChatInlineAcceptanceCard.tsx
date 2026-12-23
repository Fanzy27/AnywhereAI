/**
 * Scheme E — Ultra-Light Message-Level Inline Acceptance Pill:
 *  - Rendered directly BELOW a completed assistant reply message inside `<Transcript>` (never pinned above Composer).
 *  - Scrolls away naturally with the conversation; zero fixed viewport obstruction.
 *  - Clearly differentiates:
 *      1. Newly issued card (`actionKind === 'created'`): 1-line collapsible pill (`● <title>  (N items) ▾  [通过] [提修改]`)
 *         whose disclosure drawer reveals summary, clickable deliverable chips, diff stats, and `打开完整详情 →`.
 *      2. Reply/update to an existing card (`actionKind === 'reply'`): lighter 1-line pill (`↩ 更新「<title>」 · 第N轮  [通过] [提修改]`).
 *  - Live bidirectional sync with the real Inbox (`useExtractionInbox` + `useCompletedInbox` + `useResolvedAcceptance`):
 *    approving/reworking/reopening in Chat immediately updates Inbox, and vice versa.
 */
import { useContext, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  CornerUpLeft,
  FileCode2,
  FileDiff,
  FileText,
  Loader2,
  Paperclip,
  RefreshCw,
} from 'lucide-react'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import type { TNode } from '../../lib/agentEvents'
import { Button, cx } from '../../ui'
import {
  decideAcceptance,
  errorCodeOf,
  retryAcceptance,
  useResolvedAcceptance,
  type Acceptance,
  type AcceptanceFileLink,
} from '../../lib/api/extraction'
import {
  classifyAcceptanceLiveness,
  formatElapsedCompact,
  normalizeDiffSnapshot,
  partitionAcceptanceDocs,
} from '../extraction/acceptanceCollabModel'
import { extractAcceptanceCall, type AcceptanceRefDoc } from '../chat/wikilinks'
import { isToolCallFailed } from '../chat/engine/toolEngine'
import { baseName } from '../inspector/model'
import { errText } from '../live/errors'
import { TranscriptFileMenuContext } from './transcriptFileMenu'

export interface TurnAcceptanceAttachment {
  acceptanceId: string
  turn: number
  /** `'created'` for newly issued cards; `'reply'` when updating/replying to an existing card. */
  actionKind: 'created' | 'reply'
  round: number
  latestRound: number
  isSuperseded: boolean
  cardKind?: 'acceptance' | 'blocker'
  title?: string
  replyText?: string
  summary?: string
  docs?: AcceptanceRefDoc[]
  filesCount?: number
}

/**
 * Scan transcript nodes chronologically and map each turn to the acceptance/blocker cards
 * issued or updated during that turn via card tools (`review_request`, `inbox_request`, etc.).
 * Pure helper exported for unit tests.
 */
export function collectTurnAcceptances(
  nodes: readonly TNode[],
): Map<number, TurnAcceptanceAttachment[]> {
  interface RawEntry {
    acceptanceId: string
    turn: number
    actionKind: 'created' | 'reply'
    cardKind?: 'acceptance' | 'blocker'
    title?: string
    replyText?: string
    summary?: string
    docs?: AcceptanceRefDoc[]
    filesCount?: number
  }

  // Per-turn deduped list (in chronological turn order)
  const byTurn = new Map<number, Map<string, RawEntry>>()
  const turnOrder: number[] = []

  const visitNode = (n: TNode): void => {
    if (n.k === 'agent') {
      for (const child of n.nodes) visitNode(child)
      return
    }
    if (n.k !== 'tool') return
    if (n.status === 'running' || n.status === 'stopped' || isToolCallFailed(n)) return
    const ref = extractAcceptanceCall(n.rawTool || n.name, n.input, n.output)
    if (!ref || !ref.isCardTool) return

    let turnMap = byTurn.get(n.turn)
    if (!turnMap) {
      turnMap = new Map()
      byTurn.set(n.turn, turnMap)
      turnOrder.push(n.turn)
    }
    const prev = turnMap.get(ref.acceptanceId)
    if (!prev) {
      turnMap.set(ref.acceptanceId, {
        acceptanceId: ref.acceptanceId,
        turn: n.turn,
        actionKind: ref.actionKind,
        ...(ref.cardKind ? { cardKind: ref.cardKind } : {}),
        ...(ref.title ? { title: ref.title } : {}),
        ...(ref.replyText ? { replyText: ref.replyText } : {}),
        ...(ref.summary ? { summary: ref.summary } : {}),
        ...(ref.docs ? { docs: ref.docs } : {}),
        ...(ref.filesCount !== undefined ? { filesCount: ref.filesCount } : {}),
      })
    } else {
      // Same acceptance touched twice in one turn: preserve `'created'` if created in this turn, keep latest details
      turnMap.set(ref.acceptanceId, {
        ...prev,
        actionKind: prev.actionKind === 'created' ? 'created' : ref.actionKind,
        cardKind: ref.cardKind ?? prev.cardKind,
        title: ref.title ?? prev.title,
        replyText: ref.replyText ?? prev.replyText,
        summary: ref.summary ?? prev.summary,
        docs: ref.docs ?? prev.docs,
        filesCount: ref.filesCount ?? prev.filesCount,
      })
    }
  }

  for (const n of nodes) visitNode(n)
  if (byTurn.size === 0) return new Map()

  // First pass: assign sequential rounds per acceptanceId across turns
  const roundCount = new Map<string, number>()
  const flat: Array<RawEntry & { round: number }> = []
  for (const tNo of turnOrder) {
    const turnMap = byTurn.get(tNo)!
    for (const entry of turnMap.values()) {
      const prevRound = roundCount.get(entry.acceptanceId) ?? 0
      const round = prevRound + 1
      roundCount.set(entry.acceptanceId, round)
      // If this acceptance already appeared in an earlier turn, later appearances are always replies/updates
      const actionKind: 'created' | 'reply' = prevRound > 0 ? 'reply' : entry.actionKind
      flat.push({ ...entry, actionKind, round })
    }
  }

  // Second pass: mark earlier rounds superseded by later rounds in the same transcript
  const result = new Map<number, TurnAcceptanceAttachment[]>()
  for (const item of flat) {
    const latestRound = roundCount.get(item.acceptanceId) ?? item.round
    const list = result.get(item.turn) ?? []
    list.push({
      ...item,
      latestRound,
      isSuperseded: item.round < latestRound,
    })
    result.set(item.turn, list)
  }

  return result
}

/**
 * Legacy selector retained for compatibility with callers filtering pending session acceptances.
 */
export function selectOriginChatAcceptances(opts: {
  acceptances: readonly Acceptance[]
  draftingAcceptances?: readonly Acceptance[]
  sessionId?: string
  projectId?: string
  isSuper?: boolean
}): Acceptance[] {
  const { acceptances, draftingAcceptances = [], sessionId, projectId, isSuper } = opts
  if (!sessionId) return []

  const seen = new Set<string>()
  const out: Acceptance[] = []
  const combined = [...acceptances, ...draftingAcceptances]

  for (const a of combined) {
    if (!a || !a.id || seen.has(a.id) || a.status !== 'pending') continue
    const matchOrigin = a.originSessionId === sessionId
    const matchOwner = a.ownerSessionId === sessionId
    const matchDirect = !isSuper && !projectId && a.sessionId === sessionId
    const matchProjectBot = Boolean(projectId) && a.projectId === projectId && !a.originSessionId && !a.ownerSessionId
    if (!matchOrigin && !matchOwner && !matchDirect && !matchProjectBot) continue
    seen.add(a.id)
    out.push(a)
  }

  return out.sort((a, b) => {
    const rank = (x: Acceptance) =>
      x.turnState === 'needs_user' || x.turnState === 'stale_no_reply' || !x.turnState ? 0
        : x.turnState === 'drafting' ? 1 : 2
    const ra = rank(a)
    const rb = rank(b)
    if (ra !== rb) return ra - rb
    return (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0)
  })
}

function summarizeConclusion(raw: string | undefined, maxLen = 140): string {
  if (!raw) return ''
  const firstLines = raw
    .replace(/^#+\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(' · ')
  if (firstLines.length <= maxLen) return firstLines
  return `${firstLines.slice(0, maxLen - 1)}…`
}

export interface ChatAcceptancePillProps {
  /** Live Acceptance record when available (from pending/drafting/completed stores or direct prop). */
  acceptance?: Acceptance | null
  /** Transcript attachment metadata (distinguishes newly issued card vs reply update + fallback copy). */
  attachment?: TurnAcceptanceAttachment
  /** True while inbox stores are still performing their initial load (avoids flashing stale approve buttons). */
  inboxLoading?: boolean
  onChanged?: () => Promise<void> | void
  onRequestRework?: (acceptance: Acceptance) => void
  onExpandDetail?: (acceptanceId: string) => void
  onOpenSession?: (sessionId: string) => void
  onOpenDoc?: (docPath: string) => void
}

/**
 * Scheme E — Single-line collapsible acceptance pill (New Card vs Reply Update Card + live synced states).
 */
export function ChatInlineAcceptancePill({
  acceptance,
  attachment,
  inboxLoading = false,
  onChanged,
  onRequestRework,
  onExpandDetail,
  onOpenSession,
  onOpenDoc,
}: ChatAcceptancePillProps) {
  const t = useT()
  const lang = useLang()
  const { toast } = useStore()
  const onFileContextMenu = useContext(TranscriptFileMenuContext)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState<'accept' | 'retry' | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())

  const id = acceptance?.id ?? attachment?.acceptanceId ?? ''
  const isReply = attachment?.actionKind === 'reply'
  const round = attachment?.round ?? 1
  const latestRound = attachment?.latestRound ?? round
  const isSuperseded = Boolean(attachment?.isSuperseded)
  const cardKind = acceptance?.cardKind ?? attachment?.cardKind ?? 'acceptance'

  const liveness = useMemo(
    () => (acceptance ? classifyAcceptanceLiveness(acceptance, nowTick) : null),
    [acceptance, nowTick],
  )

  useEffect(() => {
    if (!liveness || (liveness.kind !== 'reworking' && liveness.kind !== 'drafting')) return
    const timer = window.setInterval(() => setNowTick(Date.now()), 5_000)
    return () => window.clearInterval(timer)
  }, [liveness?.kind])

  const title =
    acceptance?.title?.trim()
    || acceptance?.actionNeeded?.trim()
    || attachment?.title?.trim()
    || t('inbox.extract.group.acceptances')

  const summary = useMemo(
    () => summarizeConclusion(
      (isReply ? attachment?.replyText : undefined)
      || acceptance?.summary
      || acceptance?.actionNeeded
      || acceptance?.context
      || attachment?.summary,
    ),
    [isReply, attachment?.replyText, acceptance?.summary, acceptance?.actionNeeded, acceptance?.context, attachment?.summary],
  )

  const diffSnap = useMemo(
    () => normalizeDiffSnapshot(acceptance?.diffSnapshot),
    [acceptance?.diffSnapshot],
  )

  const { htmlDocs, deliverableMarkdownDocs } = useMemo(
    () => partitionAcceptanceDocs(acceptance?.docs ?? attachment?.docs, {
      projectDocPath: acceptance?.projectDocPath,
      projectSlug: acceptance?.projectSlug,
      projectName: acceptance?.projectName,
    }),
    [acceptance?.docs, attachment?.docs, acceptance?.projectDocPath, acceptance?.projectSlug, acceptance?.projectName],
  )

  const files = acceptance?.files ?? []
  const deliverableChips = useMemo(() => {
    const out: Array<{ key: string; icon: 'md' | 'html' | 'file'; label: string; docPath?: string; file?: AcceptanceFileLink }> = []
    for (const d of deliverableMarkdownDocs.slice(0, 3)) {
      out.push({ key: `md:${d.path}`, icon: 'md', label: d.title?.trim() || baseName(d.path), docPath: d.path })
    }
    for (const d of htmlDocs.slice(0, 2)) {
      out.push({ key: `html:${d.path}`, icon: 'html', label: d.title?.trim() || baseName(d.path), docPath: d.path })
    }
    for (const f of files.slice(0, 3)) {
      const p = f.path || f.name || f.attachmentId || 'file'
      out.push({ key: `file:${p}`, icon: 'file', label: f.title?.trim() || f.name?.trim() || baseName(p), file: f })
    }
    return out
  }, [deliverableMarkdownDocs, htmlDocs, files])

  const totalDeliverables = deliverableChips.length || (attachment?.filesCount ?? 0)
  const hasDrawerDetails = Boolean(summary || deliverableChips.length > 0 || diffSnap || liveness?.showFallbackNotice)

  if (!id) return null

  // 1. Live synced terminal states: Accepted or Rejected (whether decided in Chat or in real Inbox!)
  if (acceptance && acceptance.status === 'accepted') {
    const statusText = isReply && round > 1
      ? t('wb.chatAcc.statusAcceptedReply', { n: round })
      : t('wb.chatAcc.statusAccepted')
    return (
      <div
        className={cx('aa-msg-acc is-accepted', isReply && 'is-reply')}
        data-testid="chat-inline-acceptance-card"
        data-acceptance-id={id}
        data-acceptance-state="accepted"
        data-acceptance-kind={isReply ? 'reply' : 'created'}
      >
        <div className="aa-msg-acc-row">
          <span className="aa-msg-acc-main">
            <span className="aa-msg-acc-check" aria-hidden>
              <Check size={11} />
            </span>
            <span className="aa-msg-acc-state-label">{statusText}</span>
            <span className="aa-msg-acc-sep" aria-hidden>·</span>
            <span className="aa-msg-acc-title clamp-1">{title}</span>
          </span>
          {onExpandDetail && (
            <button
              type="button"
              className="aa-msg-acc-link"
              data-testid={`chat-inline-expand-${id}`}
              onClick={() => onExpandDetail(id)}
            >
              {t('wb.chatAcc.viewRecord')}
            </button>
          )}
        </div>
      </div>
    )
  }

  if (acceptance && acceptance.status === 'rejected') {
    return (
      <div
        className={cx('aa-msg-acc is-rejected', isReply && 'is-reply')}
        data-testid="chat-inline-acceptance-card"
        data-acceptance-id={id}
        data-acceptance-state="rejected"
        data-acceptance-kind={isReply ? 'reply' : 'created'}
      >
        <div className="aa-msg-acc-row">
          <span className="aa-msg-acc-main">
            <span className="aa-msg-acc-dot is-muted" aria-hidden />
            <span className="aa-msg-acc-state-label">{t('wb.chatAcc.statusRejected')}</span>
            <span className="aa-msg-acc-sep" aria-hidden>·</span>
            <span className="aa-msg-acc-title clamp-1">{title}</span>
          </span>
          {onExpandDetail && (
            <button
              type="button"
              className="aa-msg-acc-link"
              data-testid={`chat-inline-expand-${id}`}
              onClick={() => onExpandDetail(id)}
            >
              {t('wb.chatAcc.viewRecord')}
            </button>
          )}
        </div>
      </div>
    )
  }

  // 2. Superseded earlier round in the same chat (a newer reply pill below now owns the live action buttons)
  if (isSuperseded) {
    return (
      <div
        className={cx('aa-msg-acc is-superseded', isReply && 'is-reply')}
        data-testid="chat-inline-acceptance-card"
        data-acceptance-id={id}
        data-acceptance-state="superseded"
        data-acceptance-kind={isReply ? 'reply' : 'created'}
      >
        <div className="aa-msg-acc-row">
          <span className="aa-msg-acc-main">
            {isReply ? <CornerUpLeft size={12} className="aa-msg-acc-ic" aria-hidden /> : <span className="aa-msg-acc-dot is-muted" aria-hidden />}
            <span className="aa-msg-acc-title clamp-1">{title}</span>
          </span>
          <span className="aa-msg-acc-meta">
            {latestRound > 1 ? t('wb.chatAcc.statusSupersededRound', { n: latestRound }) : t('wb.chatAcc.statusSuperseded')}
          </span>
        </div>
      </div>
    )
  }

  // 3. Drafting state (sub-session done, Keeper still curating)
  if (liveness?.kind === 'drafting') {
    return (
      <div
        className="aa-msg-acc is-drafting"
        role="status"
        data-testid={`chat-inline-drafting-${id}`}
        data-acceptance-id={id}
        data-acceptance-state="drafting"
      >
        <div className="aa-msg-acc-row">
          <span className="aa-msg-acc-main">
            <Loader2 size={12} className="cx-spin aa-msg-acc-ic" aria-hidden />
            <span className="aa-msg-acc-state-label">{t('inbox.extract.acceptance.draftingNotice')}</span>
            <span className="aa-msg-acc-sep" aria-hidden>·</span>
            <span className="aa-msg-acc-title clamp-1">{title}</span>
          </span>
          {acceptance?.sessionId && onOpenSession && (
            <button
              type="button"
              className="aa-msg-acc-link"
              onClick={() => onOpenSession(acceptance.sessionId!)}
            >
              {t('inbox.extract.acceptance.viewSession')}
            </button>
          )}
        </div>
      </div>
    )
  }

  // 4. Reworking / dispatch error / silence stall state
  if (liveness && (liveness.kind === 'reworking' || liveness.kind === 'dispatch_error' || liveness.kind === 'silence_stall')) {
    const isWarn = liveness.kind === 'dispatch_error' || liveness.kind === 'silence_stall'
    const handleRetry = async () => {
      if (busy) return
      setBusy('retry')
      try {
        await retryAcceptance(id)
        toast(t('inbox.extract.acceptance.retrySent'), { tone: 'ok' })
        await onChanged?.()
      } catch (e) {
        toast(t('inbox.extract.acceptance.error', { error: errText(t, errorCodeOf(e)) }), { tone: 'danger' })
      } finally {
        setBusy(null)
      }
    }
    return (
      <div
        className={cx('aa-msg-acc is-reworking', isWarn && 'is-warn', isReply && 'is-reply')}
        role="status"
        data-testid={`chat-inline-reworking-${id}`}
        data-acceptance-id={id}
        data-acceptance-state={liveness.kind}
      >
        <div className="aa-msg-acc-row">
          <span className="aa-msg-acc-main">
            {liveness.kind === 'reworking'
              ? <Loader2 size={12} className="cx-spin aa-msg-acc-ic" aria-hidden />
              : <AlertTriangle size={12} className="aa-msg-acc-ic is-warn" aria-hidden />}
            <span className="aa-msg-acc-state-label">
              {liveness.kind === 'dispatch_error'
                ? t('inbox.extract.acceptance.dispatchErrorTitle')
                : liveness.kind === 'silence_stall'
                  ? t('inbox.extract.acceptance.silenceStallNotice')
                  : t('inbox.extract.acceptance.reworkingElapsed', { elapsed: formatElapsedCompact(liveness.elapsedMs, lang) })}
            </span>
            <span className="aa-msg-acc-sep" aria-hidden>·</span>
            <span className="aa-msg-acc-title clamp-1">{title}</span>
          </span>
          <span className="aa-msg-acc-acts">
            {liveness.showRetry && (
              <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void handleRetry()}>
                <RefreshCw size={11} className={busy === 'retry' ? 'cx-spin' : undefined} aria-hidden />
                <span>{t('inbox.extract.acceptance.retryRework')}</span>
              </Button>
            )}
            {onExpandDetail && (
              <button
                type="button"
                className="aa-msg-acc-link"
                data-testid={`chat-inline-expand-${id}`}
                onClick={() => onExpandDetail(id)}
              >
                {t('wb.chatAcc.expandDetail')}
              </button>
            )}
          </span>
        </div>
      </div>
    )
  }

  // 5. Historical / unresolved card (still loading inbox OR deleted on server): render calm non-actionable 1-line pill
  if (!acceptance) {
    return (
      <div
        className={cx('aa-msg-acc is-muted', isReply && 'is-reply')}
        data-testid="chat-inline-acceptance-card"
        data-acceptance-id={id}
        data-acceptance-state={inboxLoading ? 'loading' : 'archived'}
        data-acceptance-kind={isReply ? 'reply' : 'created'}
      >
        <div className="aa-msg-acc-row">
          <span className="aa-msg-acc-main">
            {isReply
              ? <CornerUpLeft size={12} className="aa-msg-acc-ic" aria-hidden />
              : <span className="aa-msg-acc-dot is-muted" aria-hidden />}
            <span className="aa-msg-acc-title clamp-1">
              {isReply ? t('wb.chatAcc.replyPrefix', { title }) : title}
            </span>
          </span>
          {onExpandDetail && (
            <button
              type="button"
              className="aa-msg-acc-link"
              data-testid={`chat-inline-expand-${id}`}
              onClick={() => onExpandDetail(id)}
            >
              {t('wb.chatAcc.expandDetail')}
            </button>
          )}
        </div>
      </div>
    )
  }

  // 6. Active pending acceptance / blocker card — Scheme E ultra-light 1-line collapsible pill!
  const handleAccept = async () => {
    if (busy) return
    setBusy('accept')
    try {
      const res = await decideAcceptance(acceptance.id, { action: 'accept' })
      if (!res.ok) throw new Error('E_INTERNAL')
      toast(
        res.completedTodos && res.completedTodos.length > 0
          ? t('inbox.extract.acceptance.acceptedWithTodos', { n: res.completedTodos.length })
          : t('inbox.extract.acceptance.accepted'),
        { tone: 'ok', groupKey: 'inbox:acceptance:accept' },
      )
      await onChanged?.()
    } catch (e) {
      toast(t('inbox.extract.acceptance.error', { error: errText(t, errorCodeOf(e)) }), { tone: 'danger' })
    } finally {
      setBusy(null)
    }
  }

  const isBlocker = cardKind === 'blocker'

  return (
    <article
      className={cx('aa-msg-acc is-pending', isReply ? 'is-reply' : 'is-created', expanded && 'is-expanded')}
      data-testid="chat-inline-acceptance-card"
      data-acceptance-id={acceptance.id}
      data-acceptance-state="pending"
      data-acceptance-kind={isReply ? 'reply' : 'created'}
    >
      <div className="aa-msg-acc-row">
        <button
          type="button"
          className="aa-msg-acc-trigger"
          aria-expanded={hasDrawerDetails ? expanded : undefined}
          onClick={() => {
            if (hasDrawerDetails) setExpanded((v) => !v)
            else onExpandDetail?.(acceptance.id)
          }}
        >
          {isReply ? (
            <CornerUpLeft size={12} className="aa-msg-acc-ic is-reply" aria-hidden />
          ) : (
            <span className={cx('aa-msg-acc-dot', isBlocker ? 'is-warn' : 'is-ok')} aria-hidden />
          )}
          <span className="aa-msg-acc-title clamp-1">
            {isReply ? t('wb.chatAcc.replyPrefix', { title }) : title}
          </span>
          {isReply && round > 1 && (
            <span className="aa-msg-acc-meta">· {t('wb.chatAcc.roundTag', { n: round })}</span>
          )}
          {!isReply && totalDeliverables > 0 && (
            <span className="aa-msg-acc-meta">({t('wb.chatAcc.docsCount', { n: totalDeliverables })})</span>
          )}
          {hasDrawerDetails && (
            <ChevronDown size={13} className={cx('aa-msg-acc-chev', expanded && 'is-open')} aria-hidden />
          )}
        </button>

        <div className="aa-msg-acc-acts">
          {isBlocker ? (
            onExpandDetail && (
              <Button
                size="sm"
                variant="primary"
                data-testid={`chat-inline-expand-${acceptance.id}`}
                onClick={() => onExpandDetail(acceptance.id)}
              >
                <span>{t('wb.chatAcc.handleBlocker')}</span>
              </Button>
            )
          ) : (
            <Button
              size="sm"
              variant="primary"
              disabled={busy !== null}
              data-testid={`chat-inline-accept-${acceptance.id}`}
              onClick={() => void handleAccept()}
            >
              <Check size={12} aria-hidden />
              <span>{busy === 'accept' ? t('common.loading') : t('wb.chatAcc.approveShort')}</span>
            </Button>
          )}
          {onRequestRework && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              data-testid={`chat-inline-rework-${acceptance.id}`}
              onClick={() => onRequestRework(acceptance)}
            >
              <span>{t('wb.chatAcc.requestRework')}</span>
            </Button>
          )}
        </div>
      </div>

      {expanded && hasDrawerDetails && (
        <div className="aa-msg-acc-drawer" data-testid={`chat-inline-drawer-${acceptance.id}`}>
          {liveness?.showFallbackNotice && (
            <div className="aa-inline-acc-fallback">{t('inbox.extract.acceptance.fallback90sNotice')}</div>
          )}
          {summary && <p className="aa-msg-acc-summary clamp-2">{summary}</p>}
          <div className="aa-msg-acc-drawer-foot">
            <div className="aa-inline-acc-chips">
              {diffSnap && onExpandDetail && (
                <button
                  type="button"
                  className="aa-inline-acc-chip is-diff"
                  onClick={() => onExpandDetail(acceptance.id)}
                >
                  <FileDiff size={11} aria-hidden />
                  <span>
                    {t('inbox.extract.acceptance.diffSnapshotSummary', {
                      files: diffSnap.filesChanged,
                      added: diffSnap.additions,
                      removed: diffSnap.deletions,
                    })}
                  </span>
                </button>
              )}
              {deliverableChips.map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  className="aa-inline-acc-chip"
                  title={chip.file?.path || chip.docPath || chip.label}
                  onClick={() => (chip.docPath && onOpenDoc ? onOpenDoc(chip.docPath) : onExpandDetail?.(acceptance.id))}
                  onContextMenu={chip.file && onFileContextMenu ? (ev) => {
                    const displayPath = chip.file!.path || chip.file!.name || chip.file!.attachmentId || ''
                    if (!displayPath) return
                    onFileContextMenu({
                      path: displayPath,
                      ...(chip.file!.deviceId ? { deviceId: chip.file!.deviceId } : {}),
                      ...(chip.file!.deviceName ? { deviceName: chip.file!.deviceName } : {}),
                      ...(chip.file!.attachmentId ? { attachmentId: chip.file!.attachmentId } : {}),
                      ...(chip.file!.title || chip.file!.name ? { title: chip.file!.title ?? chip.file!.name } : {}),
                    }, ev)
                  } : undefined}
                >
                  {chip.icon === 'html' ? <FileCode2 size={11} aria-hidden /> : chip.icon === 'md' ? <FileText size={11} aria-hidden /> : <Paperclip size={11} aria-hidden />}
                  <span className="clamp-1">{chip.label}</span>
                </button>
              ))}
            </div>
            {onExpandDetail && (
              <button
                type="button"
                className="aa-msg-acc-link"
                data-testid={`chat-inline-expand-${acceptance.id}`}
                onClick={() => onExpandDetail(acceptance.id)}
              >
                {t('wb.chatAcc.openFullDetail')}
              </button>
            )}
          </div>
        </div>
      )}
    </article>
  )
}

function ResolvedTurnAcceptancePill({
  attachment,
  acceptances,
  draftingAcceptances,
  completedAcceptances,
  inboxLoading,
  onChanged,
  onRequestRework,
  onExpandDetail,
  onOpenSession,
  onOpenDoc,
}: {
  attachment: TurnAcceptanceAttachment
  acceptances?: readonly Acceptance[]
  draftingAcceptances?: readonly Acceptance[]
  completedAcceptances?: readonly Acceptance[]
  inboxLoading?: boolean
  onChanged?: () => Promise<void> | void
  onRequestRework?: (acceptance: Acceptance) => void
  onExpandDetail?: (acceptanceId: string) => void
  onOpenSession?: (sessionId: string) => void
  onOpenDoc?: (docPath: string) => void
}) {
  const resolved = useResolvedAcceptance(attachment.acceptanceId, {
    acceptances,
    draftingAcceptances,
    completedAcceptances,
    enabled: !inboxLoading,
  })
  return (
    <ChatInlineAcceptancePill
      acceptance={resolved}
      attachment={attachment}
      inboxLoading={inboxLoading}
      onChanged={onChanged}
      onRequestRework={onRequestRework}
      onExpandDetail={onExpandDetail}
      onOpenSession={onOpenSession}
      onOpenDoc={onOpenDoc}
    />
  )
}

export interface ChatTurnAcceptanceListProps {
  attachments: readonly TurnAcceptanceAttachment[]
  acceptances?: readonly Acceptance[]
  draftingAcceptances?: readonly Acceptance[]
  completedAcceptances?: readonly Acceptance[]
  inboxLoading?: boolean
  onChanged?: () => Promise<void> | void
  onRequestRework?: (acceptance: Acceptance) => void
  onExpandDetail?: (acceptanceId: string) => void
  onOpenSession?: (sessionId: string) => void
  onOpenDoc?: (docPath: string) => void
}

/**
 * Renders the Scheme E acceptance pill(s) attached directly below a completed assistant reply.
 */
export function ChatTurnAcceptanceList({
  attachments,
  acceptances,
  draftingAcceptances,
  completedAcceptances,
  inboxLoading,
  onChanged,
  onRequestRework,
  onExpandDetail,
  onOpenSession,
  onOpenDoc,
}: ChatTurnAcceptanceListProps) {
  if (attachments.length === 0) return null
  return (
    <div className="aa-msg-acc-list" data-testid="chat-turn-acceptance-list">
      {attachments.map((att) => (
        <ResolvedTurnAcceptancePill
          key={`${att.turn}:${att.acceptanceId}`}
          attachment={att}
          acceptances={acceptances}
          draftingAcceptances={draftingAcceptances}
          completedAcceptances={completedAcceptances}
          inboxLoading={inboxLoading}
          onChanged={onChanged}
          onRequestRework={onRequestRework}
          onExpandDetail={onExpandDetail}
          onOpenSession={onOpenSession}
          onOpenDoc={onOpenDoc}
        />
      ))}
    </div>
  )
}

export interface ChatInlineAcceptanceStripProps {
  acceptances: readonly Acceptance[]
  onChanged: () => Promise<void> | void
  onRequestRework: (acceptance: Acceptance) => void
  onExpandDetail: (acceptanceId: string) => void
  onOpenSession?: (sessionId: string) => void
  onOpenDoc?: (docPath: string) => void
}

/**
 * Compatibility wrapper rendering Scheme E pills for a direct acceptance list.
 */
export function ChatInlineAcceptanceStrip({
  acceptances,
  onChanged,
  onRequestRework,
  onExpandDetail,
  onOpenSession,
  onOpenDoc,
}: ChatInlineAcceptanceStripProps) {
  if (acceptances.length === 0) return null
  return (
    <div className="aa-msg-acc-list" data-testid="chat-inline-acceptance-tray">
      {acceptances.slice(0, 3).map((acc) => (
        <ChatInlineAcceptancePill
          key={acc.id}
          acceptance={acc}
          onChanged={onChanged}
          onRequestRework={onRequestRework}
          onExpandDetail={onExpandDetail}
          onOpenSession={onOpenSession}
          onOpenDoc={onOpenDoc}
        />
      ))}
    </div>
  )
}
