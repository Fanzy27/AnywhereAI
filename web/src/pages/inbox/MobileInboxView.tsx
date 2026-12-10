/**
 * Mobile Inbox (phone < 720px): 4 switchable first-screen list layouts + calm editorial detail layer.
 *  - 'cards'   (Scheme B, default): 1px independent light cards (NO body summary line) + 91% Bottom Sheet drawer
 *  - 'compact' (Scheme A): 1px hairline inset-grouped message list + full-screen Push detail
 *  - 'project' (Scheme C): project-grouped cards with 52px aligned prefix column + in-project Push queue
 *  - 'focus'   (Scheme D): horizontal blocking focus rail + flat timeline + progress-bar focus triage queue
 *
 * Strictly reuses real existing detail components (`renderDetail`) and never invents backend fields.
 */
import { createPortal } from 'react-dom'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  CheckSquare,
  ChevronUp,
  Clock,
  FileText,
  Folder,
  HelpCircle,
  ListChecks,
  Lock,
  MessageSquare,
  Paperclip,
  Play,
  Scale,
  Search,
  Terminal,
  Trash2,
  Zap,
} from 'lucide-react'
import { Check, ChevronDown, ChevronLeft, ChevronRight, Inbox as InboxIcon, RefreshCw, X } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { registerBackHandler, triggerHaptic } from '../../lib/native'
import { Progress, Skeleton, cx, useListLongPress } from '../../ui'
import { SwipeBackLayer } from '../../ui/SwipeBackLayer'
import { SwipeActionRow, type SwipeAction } from '../../ui/SwipeActionRow'
import { PullToRefresh } from '../../ui/PullToRefresh'
import { ShellNotificationBell } from '../../shell/ShellNotificationContext'
import type { MobileInboxStyle } from '../settings/prefs'
import { useMobileBackLayer } from './mobileBackStack'
import {
  countMobileInboxFilters,
  filterMobileInboxItems,
  groupMobileInboxByProject,
  groupMobileInboxByType,
  resolveNextAfterRemoval,
  sortMobileInboxByTime,
  splitActiveAndWaitingMobileItems,
  splitFocusItems,
  type MobileCardIcon,
  type MobileClearedHandoff,
  type MobileInboxCardItem,
  type MobileInboxFilterId,
  type MobileInboxGroupMode,
} from './mobileInboxModel'

export interface MobileInboxBatchProps {
  eligibleCount: number
  selectedKeys: ReadonlySet<string>
  busy: 'approve' | 'reject' | null
  onToggleKey: (key: string) => void
  onSelectAll: () => void
  onApprove: () => void
  onDismiss: () => void
  onClear: () => void
}

export interface MobileInboxViewProps {
  style: MobileInboxStyle
  items: readonly MobileInboxCardItem[]
  completedItems?: readonly MobileInboxCardItem[]
  completedLoading?: boolean
  completedEmptyState?: ReactNode
  filter: MobileInboxFilterId
  onFilterChange: (filter: MobileInboxFilterId) => void
  totalCount: number
  subtitle?: string
  progressValue?: number
  loading?: boolean
  loadFailed?: boolean
  errorBanner?: ReactNode
  /** Optional default-collapsed 1-line In-Progress bar shown right above the inbox list. */
  topStrip?: ReactNode
  emptyState: ReactNode
  pendingTasksNote?: { count: number; firstTitle?: string }
  onRefresh?: () => void
  refreshing?: boolean
  onOpenSearch?: () => void
  onToast?: (msg: string) => void
  batch?: MobileInboxBatchProps
  onQuickApprove?: (key: string) => Promise<void> | void
  onQuickSnooze?: (key: string) => void
  onQuickDismiss?: (key: string) => Promise<void> | void
  onLongPressItem?: (item: MobileInboxCardItem) => void
  renderDetail: (key: string) => ReactNode
  openKey: string | null
  onOpenKeyChange: (key: string | null) => void
  onActive: boolean
}

function CardIcon({ name, size = 13 }: { name: MobileCardIcon; size?: number }) {
  const sw = 1.85
  switch (name) {
    case 'lock': return <Lock size={size} strokeWidth={sw} aria-hidden />
    case 'scale': return <Scale size={size} strokeWidth={sw} aria-hidden />
    case 'input': return <MessageSquare size={size} strokeWidth={sw} aria-hidden />
    case 'terminal': return <Terminal size={size} strokeWidth={sw} aria-hidden />
    case 'help': return <HelpCircle size={size} strokeWidth={sw} aria-hidden />
    case 'calendar': return <CalendarClock size={size} strokeWidth={sw} aria-hidden />
    case 'checkCircle': return <CheckCircle2 size={size} strokeWidth={sw} aria-hidden />
    case 'zap': return <Zap size={size} strokeWidth={sw} aria-hidden />
    case 'checkSq': return <CheckSquare size={size} strokeWidth={sw} aria-hidden />
    case 'fileText': return <FileText size={size} strokeWidth={sw} aria-hidden />
    default: return <AlertTriangle size={size} strokeWidth={sw} aria-hidden />
  }
}

export function MobileInboxView({
  style,
  items,
  completedItems,
  completedLoading,
  completedEmptyState,
  filter,
  onFilterChange,
  totalCount,
  subtitle,
  progressValue,
  loading,
  loadFailed,
  errorBanner,
  topStrip,
  emptyState,
  pendingTasksNote,
  onRefresh,
  refreshing,
  onOpenSearch,
  onToast,
  batch,
  onQuickApprove,
  onQuickSnooze,
  onQuickDismiss,
  onLongPressItem,
  renderDetail,
  openKey,
  onOpenKeyChange,
  onActive,
}: MobileInboxViewProps) {
  const t = useT()
  const [batchMode, setBatchMode] = useState(false)
  const [groupMode, setGroupMode] = useState<MobileInboxGroupMode>('project')
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set())
  const [focusRestFilter, setFocusRestFilter] = useState<MobileInboxFilterId>('all')
  const [pinnedQueueKeys, setPinnedQueueKeys] = useState<string[] | null>(null)
  const [contextLabel, setContextLabel] = useState<string | null>(null)
  const [clearedGroup, setClearedGroup] = useState<MobileClearedHandoff | null>(null)
  const [quickBusyKey, setQuickBusyKey] = useState<string | null>(null)
  const [sheetDragY, setSheetDragY] = useState(0)
  const dragStartYRef = useRef<number | null>(null)
  const detScrollRef = useRef<HTMLDivElement>(null)
  const itemLP = useListLongPress<MobileInboxCardItem>((it) => onLongPressItem?.(it), { disabled: !onLongPressItem })

  const hasCompletedTab = completedItems !== undefined
  const completedList = useMemo(
    () => (completedItems ? sortMobileInboxByTime(completedItems) : []),
    [completedItems],
  )
  const isCompletedView = hasCompletedTab && filter === 'completed'
  const showFilterChrome = items.length > 0 || (hasCompletedTab && (completedList.length > 0 || isCompletedView))
  const allLookupItems = useMemo(
    () => (completedItems ? [...items, ...completedItems] : items),
    [items, completedItems],
  )

  const counts = useMemo(() => countMobileInboxFilters(items), [items])
  const { active: activeItems, waiting: waitingItems } = useMemo(
    () => splitActiveAndWaitingMobileItems(items),
    [items],
  )
  const activeFiltered = useMemo(() => filterMobileInboxItems(activeItems, isCompletedView ? 'all' : filter), [activeItems, filter, isCompletedView])
  const waitingFiltered = useMemo(() => filterMobileInboxItems(waitingItems, isCompletedView ? 'all' : filter), [waitingItems, filter, isCompletedView])
  const filtered = useMemo(() => [...activeFiltered, ...waitingFiltered], [activeFiltered, waitingFiltered])
  const blockingFiltered = useMemo(() => activeFiltered.filter((i) => i.blocking), [activeFiltered])
  const normalFiltered = useMemo(() => activeFiltered.filter((i) => !i.blocking), [activeFiltered])
  const focusSplit = useMemo(() => splitFocusItems(items), [items])
  const focusRestVisible = useMemo(
    () => (focusRestFilter === 'all' ? focusSplit.rest : focusSplit.rest.filter((i) => i.group === focusRestFilter)),
    [focusSplit.rest, focusRestFilter],
  )

  const fallbackProjName = t('inbox.mobile.otherProject')
  const fallbackProjOwner = t('inbox.mobile.otherProjectSub')
  const projectGroups = useMemo(
    () => groupMobileInboxByProject(activeItems, fallbackProjName, fallbackProjOwner),
    [activeItems, fallbackProjName, fallbackProjOwner],
  )
  const typeGroups = useMemo(
    () => groupMobileInboxByType(activeItems, {
      decisions: { name: t('inbox.mobile.typeGroup.decisions'), owner: t('inbox.mobile.typeGroup.decisionsSub') },
      acceptances: { name: t('inbox.mobile.typeGroup.acceptances'), owner: t('inbox.mobile.typeGroup.acceptancesSub') },
      proposals: { name: t('inbox.mobile.typeGroup.proposals'), owner: t('inbox.mobile.typeGroup.proposalsSub') },
      candidates: { name: t('inbox.mobile.typeGroup.candidates'), owner: t('inbox.mobile.typeGroup.candidatesSub') },
    }),
    [activeItems, t],
  )
  const timeSorted = useMemo(() => sortMobileInboxByTime(activeItems), [activeItems])

  // Exit batch mode automatically once no eligible items remain or when viewing completed archive
  useEffect(() => {
    if (batchMode && (isCompletedView || !batch || batch.eligibleCount === 0)) setBatchMode(false)
  }, [batchMode, batch, isCompletedView])

  // Snapshot of the active queue so prev/next & auto-advance behave predictably
  const activeQueue = useMemo(() => {
    if (pinnedQueueKeys && pinnedQueueKeys.length > 0) {
      const byKey = new Map(allLookupItems.map((i) => [i.key, i]))
      const live = pinnedQueueKeys.map((k) => byKey.get(k)).filter((x): x is MobileInboxCardItem => x !== undefined)
      if (live.length > 0) return live
    }
    if (isCompletedView) return completedList
    if (style === 'focus') return [...focusSplit.urgent, ...focusSplit.rest, ...focusSplit.waiting]
    if (style === 'project') {
      if (groupMode === 'time') return [...timeSorted, ...waitingItems]
      const gs = groupMode === 'project' ? projectGroups : typeGroups
      return [...gs.flatMap((g) => g.items), ...waitingItems]
    }
    return filtered
  }, [pinnedQueueKeys, allLookupItems, isCompletedView, completedList, style, focusSplit, groupMode, timeSorted, projectGroups, typeGroups, waitingItems, filtered])

  const prevOpenRef = useRef<{ key: string | null; queueKeys: string[] }>({ key: null, queueKeys: [] })
  useEffect(() => {
    if (openKey && allLookupItems.some((i) => i.key === openKey)) {
      prevOpenRef.current = { key: openKey, queueKeys: activeQueue.map((x) => x.key) }
    }
  }, [openKey, allLookupItems, activeQueue])

  // Auto-advance when the currently-open item is resolved & disappears from `items`
  useEffect(() => {
    if (!openKey) return
    if (allLookupItems.some((i) => i.key === openKey)) return
    const prevKeys = prevOpenRef.current.queueKeys.length > 0
      ? prevOpenRef.current.queueKeys
      : (pinnedQueueKeys ?? [])
    const res = resolveNextAfterRemoval({
      removedKey: openKey,
      prevQueueKeys: prevKeys,
      remainingItems: items,
      style,
      contextLabel,
      groupMode,
      fallbackGroupName: fallbackProjName,
      fallbackGroupOwner: fallbackProjOwner,
    })
    if (res.nextKey) {
      onOpenKeyChange(res.nextKey)
    } else if (res.clearedGroup) {
      setClearedGroup(res.clearedGroup)
      onOpenKeyChange(null)
    } else {
      setPinnedQueueKeys(null)
      setContextLabel(null)
      setClearedGroup(null)
      onOpenKeyChange(null)
    }
  }, [openKey, items, allLookupItems, pinnedQueueKeys, style, contextLabel, groupMode, fallbackProjName, fallbackProjOwner, onOpenKeyChange])

  // Scroll detail body back to top when switching items
  useEffect(() => {
    if (openKey && detScrollRef.current) detScrollRef.current.scrollTop = 0
  }, [openKey])

  const closeDetail = useCallback(() => {
    setPinnedQueueKeys(null)
    setContextLabel(null)
    setClearedGroup(null)
    setSheetDragY(0)
    onOpenKeyChange(null)
  }, [onOpenKeyChange])

  const detailOpen = onActive && Boolean(openKey || clearedGroup)

  // System Back Layer 1 (browser Back / iOS edge swipe / WebView Back): unwinds detail back to inbox list.
  useMobileBackLayer(detailOpen, closeDetail)

  // Android Capacitor hardware/gesture Back for non-dialog detail views (Schemes A/C/D push `role="region"`).
  // Nested `Overlay` previews (`[role="dialog"]`) are handled earlier by `dispatchBackAction`'s Escape branch.
  useEffect(() => {
    if (!detailOpen) return
    return registerBackHandler(() => {
      if (typeof document !== 'undefined' && document.querySelector('[role="dialog"]:not(.mob-inbox-sheet)')) {
        return false
      }
      closeDetail()
      return true
    })
  }, [detailOpen, closeDetail])

  // Escape on `document` closes detail (also receives Android `dispatchBackAction`'s non-bubbling
  // `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))` for Scheme B sheet).
  // Yields whenever a nested `Overlay` dialog (file preview / HTML doc preview / lightbox / edit form) is on top.
  useEffect(() => {
    if (!detailOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      const nestedDialogs = document.querySelectorAll('[role="dialog"]:not(.mob-inbox-sheet)')
      if (nestedDialogs.length > 0) return
      e.preventDefault()
      closeDetail()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [detailOpen, closeDetail])

  const openEntry = (key: string, opts?: { queueKeys?: string[]; ctxLabel?: string | null }) => {
    setClearedGroup(null)
    setSheetDragY(0)
    setPinnedQueueKeys(opts?.queueKeys ?? null)
    setContextLabel(opts?.ctxLabel ?? null)
    onOpenKeyChange(key)
  }

  const startFocusTriage = () => {
    const queue = [...focusSplit.urgent, ...focusSplit.rest]
    if (queue.length === 0) return
    openEntry(queue[0].key, { queueKeys: queue.map((x) => x.key), ctxLabel: null })
  }

  const toggleGroupCollapse = (gid: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(gid)) next.delete(gid)
      else next.add(gid)
      return next
    })
  }

  const toggleBatchMode = () => {
    setBatchMode((prev) => {
      if (prev) batch?.onClear()
      return !prev
    })
  }

  const handleQuickApprove = async (key: string) => {
    if (!onQuickApprove || quickBusyKey) return
    triggerHaptic('light')
    setQuickBusyKey(key)
    try {
      await onQuickApprove(key)
    } finally {
      setQuickBusyKey(null)
    }
  }

  const filterTabs: { id: MobileInboxFilterId; label: string; n: number }[] = [
    { id: 'all', label: t('inbox.live.filter.all'), n: counts.all },
    { id: 'decisions', label: t('inbox.live.filter.decisions'), n: counts.decisions },
    { id: 'acceptances', label: t('inbox.live.filter.acceptances'), n: counts.acceptances },
    { id: 'proposals', label: t('inbox.live.filter.proposals'), n: counts.proposals },
    { id: 'candidates', label: t('inbox.live.filter.candidates'), n: counts.candidates },
    ...(hasCompletedTab ? [{ id: 'completed' as const, label: t('inbox.live.filter.completed'), n: completedList.length }] : []),
  ]

  const cardFilterPills: { id: MobileInboxFilterId; label: string; n: number }[] = [
    { id: 'all', label: t('inbox.live.filter.all'), n: counts.all },
    { id: 'decisions', label: t('inbox.mobile.pill.decisions'), n: counts.decisions },
    { id: 'acceptances', label: t('inbox.mobile.pill.acceptances'), n: counts.acceptances },
    { id: 'proposals', label: t('inbox.mobile.pill.proposals'), n: counts.proposals },
    { id: 'candidates', label: t('inbox.mobile.pill.candidates'), n: counts.candidates },
    ...(hasCompletedTab ? [{ id: 'completed' as const, label: t('inbox.mobile.pill.completed'), n: completedList.length }] : []),
  ]

  const batchBar = batchMode && batch && batch.eligibleCount > 0 ? (
    <div className="mob-batch-bar" role="region" aria-label={t('inbox.batch.selectedCount', { n: batch.selectedKeys.size })}>
      <span className="mob-batch-label">
        {batch.selectedKeys.size > 0
          ? t('inbox.batch.selectedCount', { n: batch.selectedKeys.size })
          : t('inbox.mobile.batchHint', { n: batch.eligibleCount })}
      </span>
      <div className="mob-batch-acts">
        {batch.selectedKeys.size < batch.eligibleCount && (
          <button type="button" className="mob-mini-btn is-ghost" disabled={batch.busy !== null} onClick={batch.onSelectAll}>
            {t('inbox.mobile.selectAll')}
          </button>
        )}
        {batch.selectedKeys.size > 0 && (
          <>
            <button type="button" className="mob-mini-btn is-primary" disabled={batch.busy !== null} onClick={batch.onApprove}>
              {batch.busy === 'approve' ? t('inbox.batch.working') : t('inbox.batch.approveSelected', { n: batch.selectedKeys.size })}
            </button>
            <button type="button" className="mob-mini-btn is-ghost" disabled={batch.busy !== null} onClick={batch.onDismiss}>
              {batch.busy === 'reject' ? t('inbox.batch.working') : t('inbox.mobile.dismissShort')}
            </button>
          </>
        )}
      </div>
    </div>
  ) : null

  const pendingFooter = pendingTasksNote && pendingTasksNote.count > 0 ? (
    <div className="mob-foot-note" role="note">
      <span className="clamp-1">
        {pendingTasksNote.firstTitle
          ? t('inbox.mobile.pendingTaskOne', { title: pendingTasksNote.firstTitle })
          : t('inbox.extract.group.taskCandidates')}
      </span>
      <span className="mob-foot-note-n">{t('inbox.extract.count', { n: pendingTasksNote.count })}</span>
    </div>
  ) : null

  /* ---------------- Scheme A: Compact Inset-Grouped Stream ---------------- */
  const renderCompactRow = (it: MobileInboxCardItem) => {
    const checked = batch?.selectedKeys.has(it.key) ?? false
    const kindTone = it.waitingAgent ? 't-muted' : it.tone === 'terra' ? 't-terra' : it.tone === 'ok' ? 't-ok' : it.tone === 'agent' ? 't-agent' : 't-muted'
    const turnState = it.waitingAgent ? 'waiting_agent' : it.staleNoReply ? 'stale_no_reply' : 'needs_user'
    const lp = itemLP.bind(it)
    return (
      <div key={it.key} id={`live-inbox-${it.key}`} className="mob-a-row-wrap">
        {batchMode && it.batchEligible && batch && (
          <button
            type="button"
            className="mob-row-check"
            aria-label={t('inbox.batch.selectItem', { title: it.title })}
            aria-pressed={checked}
            onClick={(e) => { e.stopPropagation(); batch.onToggleKey(it.key) }}
          >
            <span className={cx('mob-check-box', checked && 'is-checked')}>
              {checked && <Check size={12} strokeWidth={2.6} aria-hidden />}
            </span>
          </button>
        )}
        <button
          type="button"
          className={cx('mob-a-row', it.blocking && !it.waitingAgent && 'is-blocking', it.waitingAgent && 'is-waiting')}
          data-mobile-inbox-item={it.key}
          data-turn-state={turnState}
          onPointerDown={lp.onPointerDown}
          onPointerMove={lp.onPointerMove}
          onPointerUp={lp.onPointerUp}
          onPointerCancel={lp.onPointerCancel}
          onClickCapture={lp.onClickCapture}
          onContextMenu={onLongPressItem ? (e) => { e.preventDefault(); e.stopPropagation(); onLongPressItem(it) } : undefined}
          onClick={() => openEntry(it.key)}
        >
          <div className="mob-a-top">
            {it.blocking && !it.waitingAgent && <span className="mob-dot-terra" aria-label={t('inbox.blocking')} />}
            <span className={cx('mob-a-kind', kindTone)}>{it.kindLabel}</span>
            {it.outcomeLabel && (
              <span className={cx('mob-outcome-pill', it.outcomeTone === 'ok' ? 'is-ok' : it.outcomeTone === 'rej' ? 'is-rej' : 'is-muted')}>
                {it.outcomeLabel}
              </span>
            )}
            {it.sourceDisplay && <span className="mob-a-src">{it.sourceDisplay}</span>}
            {it.time && <span className="mob-a-time">{it.time}</span>}
            <ChevronRight size={13} strokeWidth={2} className="mob-chev" aria-hidden />
          </div>
          <div className="mob-a-title clamp-2">{it.title}</div>
          {(it.waitingAgent || it.staleNoReply || it.hasNewAgentReply || it.highRisk || it.microSignal) && (
            <div className="mob-a-sub">
              {it.waitingAgent && <span className="mob-pill-waiting">{t('inbox.extract.acceptance.waitingAgentShort')}</span>}
              {it.staleNoReply && <span className="mob-pill-stale">{t('inbox.extract.acceptance.staleBadge')}</span>}
              {!it.waitingAgent && !it.staleNoReply && it.hasNewAgentReply && <span className="mob-pill-replied">{t('inbox.extract.acceptance.repliedBadge')}</span>}
              {!it.waitingAgent && it.highRisk && <span className="mob-pill-risk">{t('inbox.mobile.highRisk')}</span>}
              {it.microSignal && (
                <span className={cx('mob-a-sub-txt clamp-1', it.microMono && 'is-mono')}>{it.microSignal}</span>
              )}
            </div>
          )}
        </button>
      </div>
    )
  }

  const swipeActionsFor = (it: MobileInboxCardItem): SwipeAction[] => {
    if (isCompletedView || batchMode || it.waitingAgent) return []
    const out: SwipeAction[] = []
    if (it.batchEligible && onQuickApprove) {
      out.push({
        id: 'approve',
        label: t('swipe.approve'),
        icon: <Check size={15} aria-hidden />,
        tone: 'ok',
        onSelect: () => { void handleQuickApprove(it.key) },
      })
    }
    if (onQuickSnooze) {
      out.push({
        id: 'snooze',
        label: t('swipe.snooze'),
        icon: <Clock size={15} aria-hidden />,
        tone: 'accent',
        onSelect: () => onQuickSnooze(it.key),
      })
    }
    if (it.batchEligible && onQuickDismiss) {
      out.push({
        id: 'dismiss',
        label: t('swipe.dismiss'),
        icon: <Trash2 size={15} aria-hidden />,
        tone: 'danger',
        onSelect: () => { void onQuickDismiss(it.key) },
      })
    }
    return out
  }

  /* ---------------- Scheme B (DEFAULT): Independent Light Cards (NO body summary line!) ---------------- */
  const renderLightCard = (it: MobileInboxCardItem) => {
    const checked = batch?.selectedKeys.has(it.key) ?? false
    const tileTone = it.waitingAgent ? 't-gray' : it.tone === 'terra' ? 't-terra' : it.tone === 'ok' ? 't-ok' : it.tone === 'agent' ? 't-agent' : 't-gray'
    const turnState = it.waitingAgent ? 'waiting_agent' : it.staleNoReply ? 'stale_no_reply' : 'needs_user'
    const topRightMeta = it.projectName || ''
    const hasMetaFooter = Boolean(it.ownerName || it.filesCount || it.todosCount || it.dueText || (it.batchEligible && !batchMode && onQuickApprove))
    const lp = itemLP.bind(it)
    const swipeActs = swipeActionsFor(it)
    return (
      <SwipeActionRow key={it.key} enabled={swipeActs.length > 0} actions={swipeActs}>
      <div
        id={`live-inbox-${it.key}`}
        className={cx('mob-b-card', it.blocking && !it.waitingAgent && 'is-blocking', it.waitingAgent && 'is-waiting')}
        data-mobile-inbox-card={it.key}
        data-turn-state={turnState}
      >
        <div className="mob-b-card-inner">
          {batchMode && it.batchEligible && batch && (
            <button
              type="button"
              className="mob-b-check"
              aria-label={t('inbox.batch.selectItem', { title: it.title })}
              aria-pressed={checked}
              onClick={(e) => { e.stopPropagation(); batch.onToggleKey(it.key) }}
            >
              <span className={cx('mob-check-box', checked && 'is-checked')}>
                {checked && <Check size={12} strokeWidth={2.6} aria-hidden />}
              </span>
            </button>
          )}
          <div className="mob-b-main">
            <button
              type="button"
              className="mob-b-hit"
              data-mobile-inbox-item={it.key}
              data-turn-state={turnState}
              onPointerDown={lp.onPointerDown}
              onPointerMove={lp.onPointerMove}
              onPointerUp={lp.onPointerUp}
              onPointerCancel={lp.onPointerCancel}
              onClickCapture={lp.onClickCapture}
              onContextMenu={onLongPressItem ? (e) => { e.preventDefault(); e.stopPropagation(); onLongPressItem(it) } : undefined}
              onClick={() => openEntry(it.key)}
            >
              <div className="mob-b-top">
                <span className={cx('mob-b-tile', tileTone)}><CardIcon name={it.icon} size={13} /></span>
                <span className="mob-b-kind">{it.kindLabel}</span>
                {it.outcomeLabel && (
                  <span className={cx('mob-outcome-pill', it.outcomeTone === 'ok' ? 'is-ok' : it.outcomeTone === 'rej' ? 'is-rej' : 'is-muted')}>
                    {it.outcomeLabel}
                  </span>
                )}
                {it.waitingAgent && <span className="mob-pill-waiting">{t('inbox.extract.acceptance.waitingAgentShort')}</span>}
                {it.staleNoReply && <span className="mob-pill-stale">{t('inbox.extract.acceptance.staleBadge')}</span>}
                {!it.waitingAgent && !it.staleNoReply && it.hasNewAgentReply && <span className="mob-pill-replied">{t('inbox.extract.acceptance.repliedBadge')}</span>}
                {!it.waitingAgent && it.highRisk && <span className="mob-pill-risk">{t('inbox.mobile.highRisk')}</span>}
                {it.siblingBadge && <span className="mob-sibling-tag clamp-1" data-testid="mobile-sibling-badge">{it.siblingBadge}</span>}
                {(topRightMeta || it.time) && (
                  <span className="mob-b-top-right">
                    {topRightMeta && <span className="mob-b-proj clamp-1">{topRightMeta}</span>}
                    {topRightMeta && it.time && <span aria-hidden>·</span>}
                    {it.time && <span>{it.time}</span>}
                  </span>
                )}
              </div>
              <div className="mob-b-title clamp-2">{it.title}</div>
              {hasMetaFooter && (
                <div className="mob-b-foot">
                  <div className="mob-b-foot-left">
                    {it.ownerName && <span className="mob-b-owner clamp-1">{it.ownerName}</span>}
                    {Boolean(it.filesCount) && (
                      <span className="mob-b-micro">
                        <Paperclip size={11} aria-hidden />
                        <span>{t('inbox.mobile.filesShort', { n: it.filesCount! })}</span>
                      </span>
                    )}
                    {Boolean(it.todosCount) && (
                      <span className="mob-b-micro">
                        <CheckSquare size={11} aria-hidden />
                        <span>{t('inbox.mobile.todosShort', { n: it.todosCount! })}</span>
                      </span>
                    )}
                    {it.dueText && (
                      <span className="mob-b-micro">{t('inbox.extract.candidate.due', { date: it.dueText })}</span>
                    )}
                  </div>
                  {!(it.batchEligible && !batchMode && onQuickApprove) && (
                    <ChevronRight size={13} strokeWidth={2} className="mob-chev" aria-hidden />
                  )}
                </div>
              )}
            </button>
            {it.batchEligible && !batchMode && onQuickApprove && (
              <button
                type="button"
                className="mob-b-quick-ok"
                disabled={quickBusyKey !== null}
                onClick={(e) => { e.stopPropagation(); void handleQuickApprove(it.key) }}
              >
                {quickBusyKey === it.key ? t('common.loading') : t('inbox.extract.candidate.approve')}
              </button>
            )}
          </div>
        </div>
      </div>
      </SwipeActionRow>
    )
  }

  /* ---------------- Scheme C: Grouped by Project / Type / Time ---------------- */
  const renderProjectRow = (it: MobileInboxCardItem, groupLabel: string, groupKeys: string[]) => {
    const checked = batch?.selectedKeys.has(it.key) ?? false
    const prefixTone = it.waitingAgent ? 't-gray' : it.tone === 'terra' ? 't-terra' : it.tone === 'ok' ? 't-ok' : it.tone === 'agent' ? 't-agent' : 't-gray'
    const turnState = it.waitingAgent ? 'waiting_agent' : it.staleNoReply ? 'stale_no_reply' : 'needs_user'
    const subText = it.waitingAgent
      ? (it.sourceDisplay || it.microSignal || '')
      : (it.microSignal || (groupMode === 'time' ? it.sourceDisplay : ''))
    const lp = itemLP.bind(it)
    return (
      <div key={it.key} id={`live-inbox-${it.key}`} className="mob-c-row-wrap">
        {batchMode && it.batchEligible && batch && (
          <button
            type="button"
            className="mob-row-check"
            aria-label={t('inbox.batch.selectItem', { title: it.title })}
            aria-pressed={checked}
            onClick={(e) => { e.stopPropagation(); batch.onToggleKey(it.key) }}
          >
            <span className={cx('mob-check-box', checked && 'is-checked')}>
              {checked && <Check size={12} strokeWidth={2.6} aria-hidden />}
            </span>
          </button>
        )}
        <button
          type="button"
          className={cx('mob-c-row', it.blocking && !it.waitingAgent && 'is-blocking', it.waitingAgent && 'is-waiting')}
          data-mobile-inbox-item={it.key}
          data-turn-state={turnState}
          onPointerDown={lp.onPointerDown}
          onPointerMove={lp.onPointerMove}
          onPointerUp={lp.onPointerUp}
          onPointerCancel={lp.onPointerCancel}
          onClickCapture={lp.onClickCapture}
          onContextMenu={onLongPressItem ? (e) => { e.preventDefault(); e.stopPropagation(); onLongPressItem(it) } : undefined}
          onClick={() => openEntry(it.key, { queueKeys: groupKeys, ctxLabel: groupLabel })}
        >
          <span className={cx('mob-c-prefix', prefixTone)}>
            {it.waitingAgent ? t('inbox.extract.acceptance.waitingAgentTag') : it.shortTag}
          </span>
          <div className="mob-c-body">
            <div className="mob-c-title clamp-2">{it.title}</div>
            {(it.outcomeLabel || it.waitingAgent || it.staleNoReply || it.hasNewAgentReply || it.highRisk || it.siblingBadge || subText) && (
              <div className="mob-c-sub">
                {it.outcomeLabel && (
                  <span className={cx('mob-outcome-pill', it.outcomeTone === 'ok' ? 'is-ok' : it.outcomeTone === 'rej' ? 'is-rej' : 'is-muted')}>
                    {it.outcomeLabel}
                  </span>
                )}
                {it.waitingAgent && <span className="mob-pill-waiting">{t('inbox.extract.acceptance.waitingAgentShort')}</span>}
                {it.staleNoReply && <span className="mob-pill-stale">{t('inbox.extract.acceptance.staleBadge')}</span>}
                {!it.waitingAgent && !it.staleNoReply && it.hasNewAgentReply && <span className="mob-pill-replied">{t('inbox.extract.acceptance.repliedBadge')}</span>}
                {!it.waitingAgent && it.highRisk && <span className="mob-pill-risk">{t('inbox.mobile.highRisk')}</span>}
                {it.siblingBadge && <span className="mob-sibling-tag clamp-1" data-testid="mobile-sibling-badge">{it.siblingBadge}</span>}
                {subText && <span className={cx('clamp-1', it.microMono && 'is-mono')}>{subText}</span>}
              </div>
            )}
          </div>
          {it.time && <span className="mob-c-time">{it.time}</span>}
        </button>
      </div>
    )
  }

  /* ---------------- Scheme D: Focus Rail + Minimal Timeline ---------------- */
  const renderFocusRestRow = (it: MobileInboxCardItem) => {
    const checked = batch?.selectedKeys.has(it.key) ?? false
    const ringTone = it.waitingAgent ? 't-gray' : it.tone === 'ok' ? 't-ok' : it.tone === 'agent' ? 't-agent' : it.tone === 'terra' ? 't-terra' : 't-gray'
    const turnState = it.waitingAgent ? 'waiting_agent' : it.staleNoReply ? 'stale_no_reply' : 'needs_user'
    const line2 = [
      it.waitingAgent ? t('inbox.extract.acceptance.waitingAgentShort') : it.shortTag,
      it.siblingBadge,
      it.projectName || it.ownerName,
      it.microSignal,
    ].filter(Boolean).join(' · ')
    const lp = itemLP.bind(it)
    return (
      <div key={it.key} id={`live-inbox-${it.key}`} className="mob-d-row-wrap">
        {batchMode && it.batchEligible && batch && (
          <button
            type="button"
            className="mob-row-check"
            aria-label={t('inbox.batch.selectItem', { title: it.title })}
            aria-pressed={checked}
            onClick={(e) => { e.stopPropagation(); batch.onToggleKey(it.key) }}
          >
            <span className={cx('mob-check-box', checked && 'is-checked')}>
              {checked && <Check size={12} strokeWidth={2.6} aria-hidden />}
            </span>
          </button>
        )}
        <button
          type="button"
          className={cx('mob-d-row', it.waitingAgent && 'is-waiting')}
          data-mobile-inbox-item={it.key}
          data-turn-state={turnState}
          onPointerDown={lp.onPointerDown}
          onPointerMove={lp.onPointerMove}
          onPointerUp={lp.onPointerUp}
          onPointerCancel={lp.onPointerCancel}
          onClickCapture={lp.onClickCapture}
          onContextMenu={onLongPressItem ? (e) => { e.preventDefault(); e.stopPropagation(); onLongPressItem(it) } : undefined}
          onClick={() => openEntry(it.key)}
        >
          <span className={cx('mob-d-ring', ringTone)}><CardIcon name={it.icon} size={14} /></span>
          <div className="mob-d-mid">
            <div className="mob-d-l1">
              <span className="mob-d-title clamp-1">{it.title}</span>
              {it.time && <span className="mob-d-time">{it.time}</span>}
            </div>
            {line2 && (
              <div className="mob-d-l2">
                {it.outcomeLabel && (
                  <span className={cx('mob-outcome-pill', it.outcomeTone === 'ok' ? 'is-ok' : it.outcomeTone === 'rej' ? 'is-rej' : 'is-muted')}>
                    {it.outcomeLabel}
                  </span>
                )}
                <span className="clamp-1">{line2}</span>
              </div>
            )}
          </div>
          {!it.waitingAgent && it.hasNewAgentReply
            ? <span className="mob-dot-unread" aria-label={t('inbox.extract.acceptance.repliedBadge')} />
            : <ChevronRight size={13} strokeWidth={2} className="mob-chev" aria-hidden />}
        </button>
      </div>
    )
  }

  /* ---------------- Detail Portal (Sheet for B, Immersive Push for A / C / D) ---------------- */
  const detailPortal = (() => {
    if (!onActive || (!openKey && !clearedGroup) || typeof document === 'undefined') return null
    const isSheet = style === 'cards'

    // Scheme C project-cleared handoff
    if (clearedGroup && !openKey) {
      return createPortal(
        <div className="mob-inbox-push" role="region" aria-label={clearedGroup.clearedName}>
          <div className="mob-det-nav">
            <button type="button" className="mob-det-back" onClick={closeDetail}>
              <ChevronLeft size={19} strokeWidth={2} aria-hidden />
              <span>{t('nav.inbox')}</span>
            </button>
            <span className="mob-det-mid clamp-1">{clearedGroup.clearedName}</span>
            <span />
          </div>
          <div className="mob-cleared-body">
            <div className="mob-cleared-ic"><CheckCircle2 size={24} strokeWidth={2} aria-hidden /></div>
            <h3>{t('inbox.mobile.groupClearedTitle', { name: clearedGroup.clearedName })}</h3>
            <p>{t('inbox.mobile.groupClearedBody')}</p>
            {clearedGroup.nextGroupName && clearedGroup.nextFirstKey ? (
              <button
                type="button"
                className="mob-cleared-cta"
                onClick={() => openEntry(clearedGroup.nextFirstKey!, { queueKeys: clearedGroup.nextKeys, ctxLabel: clearedGroup.nextGroupName })}
              >
                {t('inbox.mobile.groupClearedNext', { name: clearedGroup.nextGroupName, n: clearedGroup.nextKeys.length })}
              </button>
            ) : (
              <button type="button" className="mob-cleared-cta" onClick={closeDetail}>
                {t('inbox.mobile.backToInbox')}
              </button>
            )}
          </div>
        </div>,
        document.body,
      )
    }

    const activeItem = openKey ? allLookupItems.find((i) => i.key === openKey) : undefined
    if (!activeItem) return null
    const idx = Math.max(0, activeQueue.findIndex((i) => i.key === activeItem.key))
    const queueTotal = Math.max(1, activeQueue.length)
    const prevItem = idx > 0 ? activeQueue[idx - 1] : null
    const nextItem = idx < activeQueue.length - 1 ? activeQueue[idx + 1] : null
    const backLabel = style === 'project' && contextLabel ? contextLabel : t('nav.inbox')
    const midLabel = style === 'project' && contextLabel
      ? `${contextLabel} · ${idx + 1}/${queueTotal}`
      : style === 'cards'
        ? `${activeItem.kindLabel} · ${idx + 1}/${queueTotal}`
        : `${idx + 1} / ${queueTotal}`

    const onSheetTouchStart = (e: React.TouchEvent) => {
      dragStartYRef.current = e.touches[0]?.clientY ?? null
    }
    const onSheetTouchMove = (e: React.TouchEvent) => {
      if (dragStartYRef.current === null) return
      const dy = (e.touches[0]?.clientY ?? dragStartYRef.current) - dragStartYRef.current
      if (dy > 0) setSheetDragY(dy)
    }
    const onSheetTouchEnd = () => {
      if (sheetDragY > 72) closeDetail()
      else setSheetDragY(0)
      dragStartYRef.current = null
    }
    const onSheetTouchCancel = () => {
      setSheetDragY(0)
      dragStartYRef.current = null
    }

    const detailContent = (
      <div ref={detScrollRef} className="mob-inbox-det-body">
        {renderDetail(activeItem.key)}
      </div>
    )

    if (isSheet) {
      return createPortal(
        <>
          <div className="mob-inbox-scrim" onClick={closeDetail} />
          <div
            className="mob-inbox-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={activeItem.title}
            data-testid="mobile-inbox-sheet"
            style={sheetDragY > 0 ? { transform: `translate3d(0, ${sheetDragY}px, 0)`, transition: 'none' } : undefined}
          >
            <div
              className="mob-sheet-handle-zone"
              onTouchStart={onSheetTouchStart}
              onTouchMove={onSheetTouchMove}
              onTouchEnd={onSheetTouchEnd}
              onTouchCancel={onSheetTouchCancel}
            >
              <div className="mob-sheet-grip" />
              <div className="mob-det-nav is-sheet">
                <button type="button" className="mob-det-back" data-testid="mobile-inbox-close" onClick={closeDetail}>
                  {t('inbox.less')}
                </button>
                <span className="mob-det-mid clamp-1">{midLabel}</span>
                <div className="mob-det-switcher">
                  <button
                    type="button"
                    className="mob-sw-btn"
                    aria-label={t('inbox.mobile.prevItem')}
                    disabled={!prevItem}
                    onClick={() => prevItem && onOpenKeyChange(prevItem.key)}
                  >
                    <ChevronUp size={15} strokeWidth={2} aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="mob-sw-btn"
                    aria-label={t('inbox.mobile.nextItem')}
                    disabled={!nextItem}
                    onClick={() => nextItem && onOpenKeyChange(nextItem.key)}
                  >
                    <ChevronDown size={15} strokeWidth={2} aria-hidden />
                  </button>
                </div>
              </div>
            </div>
            {detailContent}
          </div>
        </>,
        document.body,
      )
    }

    return createPortal(
      <SwipeBackLayer
        mode="push"
        pushKey={activeItem.key}
        onBack={closeDetail}
        className="mob-inbox-push"
      >
        <div
          role="region"
          aria-label={activeItem.title}
          data-testid="mobile-inbox-push"
          style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, width: '100%' }}
        >
        <div className="mob-det-nav">
          <button type="button" className="mob-det-back" data-testid="mobile-inbox-close" onClick={closeDetail}>
            {style === 'focus'
              ? <><X size={17} strokeWidth={2} aria-hidden /><span>{t('common.close')}</span></>
              : <><ChevronLeft size={19} strokeWidth={2} aria-hidden /><span className="clamp-1">{backLabel}</span></>}
          </button>
          <span className="mob-det-mid clamp-1">{midLabel}</span>
          <div className="mob-det-switcher">
            <button
              type="button"
              className="mob-sw-btn"
              aria-label={t('inbox.mobile.prevItem')}
              disabled={!prevItem}
              onClick={() => prevItem && onOpenKeyChange(prevItem.key)}
            >
              <ChevronLeft size={15} strokeWidth={2} aria-hidden />
            </button>
            <button
              type="button"
              className="mob-sw-btn"
              aria-label={t('inbox.mobile.nextItem')}
              disabled={!nextItem}
              onClick={() => nextItem && onOpenKeyChange(nextItem.key)}
            >
              <ChevronRight size={15} strokeWidth={2} aria-hidden />
            </button>
          </div>
        </div>
        {style === 'focus' && (
          <div className="mob-det-progress" aria-hidden>
            <div className="mob-det-progress-fill" style={{ width: `${Math.round(((idx + 1) / queueTotal) * 100)}%` }} />
          </div>
        )}
        {detailContent}
        </div>
      </SwipeBackLayer>,
      document.body,
    )
  })()

  const handlePtrRefresh = useCallback(async () => {
    if (onRefresh) {
      await Promise.resolve(onRefresh())
    } else {
      await new Promise((r) => window.setTimeout(r, 200))
    }
    onToast?.(t('ptr.done'))
  }, [onRefresh, onToast, t])

  /* ---------------- Main Mobile Screen ---------------- */
  return (
    <PullToRefresh
      enabled={!openKey}
      onRefresh={handlePtrRefresh}
      pullLabel={t('ptr.pull')}
      releaseLabel={t('ptr.release')}
      refreshingLabel={t('ptr.refreshing')}
    >
    <div className={cx('mob-inbox', `is-style-${style}`)} data-mobile-inbox-style={style}>
      <header className="mob-head">
        <div className="mob-head-top">
          <div className="mob-title-wrap">
            <h1 className="mob-large-title">{t('nav.inbox')}</h1>
            {subtitle ? (
              <span className="mob-total-count">{subtitle}</span>
            ) : totalCount > 0 ? (
              <span className="mob-total-count" data-testid="mob-active-count">
                {style === 'compact' ? t('inbox.live.count', { n: totalCount }) : totalCount}
              </span>
            ) : counts.waiting > 0 ? (
              <span className="mob-total-count" data-testid="mob-active-count">0</span>
            ) : null}
          </div>
          <div className="mob-head-actions">
            {!isCompletedView && style === 'focus' && (focusSplit.urgent.length + focusSplit.rest.length) > 0 && (
              <button
                type="button"
                className="mob-pill-btn is-primary"
                data-testid="mobile-focus-triage-btn"
                onClick={startFocusTriage}
              >
                <Play size={11} strokeWidth={2.2} fill="currentColor" aria-hidden />
                <span>{t('inbox.mobile.triageStart')}</span>
              </button>
            )}
            {!isCompletedView && batch && batch.eligibleCount > 0 && (
              <button
                type="button"
                className={cx('mob-pill-btn', batchMode && 'is-on')}
                data-testid="mobile-batch-toggle"
                onClick={toggleBatchMode}
              >
                <ListChecks size={13} strokeWidth={2} aria-hidden />
                <span>{batchMode ? t('inbox.mobile.batchDone') : t('inbox.mobile.batch')}</span>
              </button>
            )}
            {onRefresh && (
              <button
                type="button"
                className="mob-icon-btn"
                aria-label={t('inbox.live.refresh')}
                disabled={refreshing}
                onClick={onRefresh}
              >
                <RefreshCw size={15} strokeWidth={2} className={cx(refreshing && 'cx-spin')} aria-hidden />
              </button>
            )}
            {onOpenSearch && (
              <button
                type="button"
                className="mob-icon-btn"
                data-testid="mobile-inbox-search-btn"
                aria-label={t('shell.search')}
                onClick={onOpenSearch}
              >
                <Search size={15} strokeWidth={2} aria-hidden />
              </button>
            )}
            <ShellNotificationBell className="mob-icon-btn" />
          </div>
        </div>

        {progressValue !== undefined && (
          <div aria-label={t('inbox.progressLabel')}><Progress value={progressValue} /></div>
        )}

        {/* Style-specific top filter / view switcher */}
        {style === 'compact' && showFilterChrome && (
          <div className="mob-seg-scroll">
            <div className="mob-seg" role="tablist" aria-label={t('inbox.filter.label')}>
              {filterTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={filter === tab.id}
                  className={cx('mob-seg-item', filter === tab.id && 'is-active')}
                  onClick={() => onFilterChange(tab.id)}
                >
                  <span>{tab.label}</span>
                  {tab.n > 0 && <span className="mob-seg-n">{tab.n}</span>}
                </button>
              ))}
            </div>
          </div>
        )}

        {style === 'cards' && showFilterChrome && (
          <div className="mob-pills" role="tablist" aria-label={t('inbox.filter.label')}>
            {cardFilterPills.map((p) => (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={filter === p.id}
                className={cx('mob-chip-filter', filter === p.id && 'is-active')}
                onClick={() => onFilterChange(p.id)}
              >
                <span>{p.label}</span>
                {p.n > 0 && <span className="mob-seg-n">{p.n}</span>}
              </button>
            ))}
          </div>
        )}

        {style === 'project' && showFilterChrome && (
          <div className="mob-seg" role="tablist" aria-label={t('inbox.mobile.groupByLabel')}>
            {(['project', 'type', 'time'] as const).map((gm) => (
              <button
                key={gm}
                type="button"
                role="tab"
                aria-selected={!isCompletedView && groupMode === gm}
                className={cx('mob-seg-item', !isCompletedView && groupMode === gm && 'is-active')}
                onClick={() => {
                  setGroupMode(gm)
                  if (isCompletedView) onFilterChange('all')
                }}
              >
                {t(`inbox.mobile.groupBy.${gm}`)}
              </button>
            ))}
            {hasCompletedTab && (
              <button
                type="button"
                role="tab"
                aria-selected={isCompletedView}
                className={cx('mob-seg-item', isCompletedView && 'is-active')}
                onClick={() => onFilterChange('completed')}
              >
                <span>{t('inbox.live.filter.completed')}</span>
                {completedList.length > 0 && <span className="mob-seg-n">{completedList.length}</span>}
              </button>
            )}
          </div>
        )}

        {style === 'focus' && hasCompletedTab && showFilterChrome && (
          <div className="mob-pills" role="tablist" aria-label={t('inbox.filter.label')}>
            <button
              type="button"
              role="tab"
              aria-selected={!isCompletedView}
              className={cx('mob-chip-filter', !isCompletedView && 'is-active')}
              onClick={() => onFilterChange('all')}
            >
              <span>{t('inbox.live.filter.all')}</span>
              {counts.all > 0 && <span className="mob-seg-n">{counts.all}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isCompletedView}
              className={cx('mob-chip-filter', isCompletedView && 'is-active')}
              onClick={() => onFilterChange('completed')}
            >
              <span>{t('inbox.mobile.pill.completed')}</span>
              {completedList.length > 0 && <span className="mob-seg-n">{completedList.length}</span>}
            </button>
          </div>
        )}

        {errorBanner}
      </header>

      {!isCompletedView && topStrip}
      {batchBar}

      {isCompletedView ? (
        completedLoading && completedList.length === 0 ? (
          <div className="mob-skel-list" role="status" aria-label={t('inbox.live.loading')}>
            {[0, 1, 2].map((i) => (
              <div key={i} className="mob-skel-card">
                <Skeleton h={11} w="42%" />
                <Skeleton h={15} w="88%" />
                <Skeleton h={11} w="54%" />
              </div>
            ))}
          </div>
        ) : completedList.length === 0 ? (
          completedEmptyState ?? (
            <div className="mob-filter-empty">
              <p>{t('inbox.completed.emptyTitle')}</p>
            </div>
          )
        ) : (
          <>
            {style === 'compact' ? (
              <div className="mob-a-group" data-testid="mob-completed-list">{completedList.map(renderCompactRow)}</div>
            ) : style === 'cards' ? (
              <div className="mob-b-list" role="list" data-testid="mob-completed-list" aria-label={t('inbox.live.filter.completed')}>
                {completedList.map(renderLightCard)}
              </div>
            ) : style === 'project' ? (
              <div className="mob-c-card" data-testid="mob-completed-list">
                {completedList.map((it) => renderProjectRow(it, t('inbox.live.filter.completed'), completedList.map((x) => x.key)))}
              </div>
            ) : (
              <div className="mob-d-feed-card" data-testid="mob-completed-list">{completedList.map(renderFocusRestRow)}</div>
            )}
            <p className="mob-waiting-hint" role="note">{t('inbox.completed.retentionHint')}</p>
          </>
        )
      ) : loading ? (
        <div className="mob-skel-list" role="status" aria-label={t('inbox.live.loading')}>
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="mob-skel-card">
              <Skeleton h={11} w="42%" />
              <Skeleton h={15} w="88%" />
              <Skeleton h={11} w="54%" />
            </div>
          ))}
        </div>
      ) : items.length === 0 ? (
        loadFailed ? null : (
          <>
            {emptyState}
            {pendingFooter}
          </>
        )
      ) : style === 'compact' ? (
        activeFiltered.length === 0 && waitingFiltered.length === 0 ? (
          <div className="mob-filter-empty">
            <p>{t('inbox.live.emptyFilter')}</p>
            <button type="button" className="mob-pill-btn" onClick={() => onFilterChange('all')}>
              {t('inbox.showAll')}
            </button>
          </div>
        ) : (
          <>
            {activeFiltered.length === 0 && waitingFiltered.length > 0 && (
              <p className="mob-waiting-hint" role="status">{t('inbox.live.allWaitingHint')}</p>
            )}
            {blockingFiltered.length > 0 && (
              <section className="mob-a-sec" aria-label={t('inbox.mobile.sectionBlocking')}>
                <div className="mob-a-sec-h">
                  <span className="mob-a-sec-hl">
                    <span className="mob-dot-terra" aria-hidden />
                    <span>{t('inbox.mobile.sectionBlocking')}</span>
                  </span>
                  <span>{blockingFiltered.length}</span>
                </div>
                <div className="mob-a-group">{blockingFiltered.map(renderCompactRow)}</div>
              </section>
            )}
            {normalFiltered.length > 0 && (
              <section className="mob-a-sec" aria-label={t('inbox.mobile.sectionNormal')}>
                <div className="mob-a-sec-h">
                  <span>{t('inbox.mobile.sectionNormal')}</span>
                  <span>{normalFiltered.length}</span>
                </div>
                <div className="mob-a-group">{normalFiltered.map(renderCompactRow)}</div>
              </section>
            )}
            {waitingFiltered.length > 0 && (
              <section className="mob-a-sec is-waiting" data-testid="mob-waiting-section" aria-label={t('inbox.mobile.sectionWaiting')}>
                <div className="mob-a-sec-h">
                  <span>{t('inbox.mobile.sectionWaiting')}</span>
                  <span>{waitingFiltered.length}</span>
                </div>
                <div className="mob-a-group">{waitingFiltered.map(renderCompactRow)}</div>
              </section>
            )}
            {pendingFooter}
          </>
        )
      ) : style === 'cards' ? (
        activeFiltered.length === 0 && waitingFiltered.length === 0 ? (
          <div className="mob-filter-empty">
            <p>{t('inbox.live.emptyFilter')}</p>
            <button type="button" className="mob-pill-btn" onClick={() => onFilterChange('all')}>
              {t('inbox.showAll')}
            </button>
          </div>
        ) : (
          <>
            {filter === 'all' && counts.blocking > 0 && (
              <div className="mob-b-banner" role="status">
                <span className="mob-b-banner-l">
                  <span className="mob-dot-terra" aria-hidden />
                  <span>{t('inbox.mobile.blockingBanner', { n: counts.blocking })}</span>
                </span>
                <span className="mob-b-banner-r">{t('inbox.mobile.tapToPeek')}</span>
              </div>
            )}
            {activeFiltered.length === 0 && waitingFiltered.length > 0 && (
              <p className="mob-waiting-hint" role="status">{t('inbox.live.allWaitingHint')}</p>
            )}
            {activeFiltered.length > 0 && (
              <div className="mob-b-list" role="list" aria-label={t('inbox.listLabel')}>
                {activeFiltered.map(renderLightCard)}
              </div>
            )}
            {waitingFiltered.length > 0 && (
              <section className="mob-a-sec is-waiting" data-testid="mob-waiting-section" aria-label={t('inbox.mobile.sectionWaiting')}>
                <div className="mob-a-sec-h">
                  <span>{t('inbox.mobile.sectionWaiting')}</span>
                  <span>{waitingFiltered.length}</span>
                </div>
                <div className="mob-b-list" role="list" aria-label={t('inbox.mobile.sectionWaiting')}>
                  {waitingFiltered.map(renderLightCard)}
                </div>
              </section>
            )}
            {pendingFooter}
          </>
        )
      ) : style === 'project' ? (
        <>
          {activeItems.length === 0 && waitingItems.length > 0 && (
            <p className="mob-waiting-hint" role="status">{t('inbox.live.allWaitingHint')}</p>
          )}
          {activeItems.length > 0 && (groupMode === 'time' ? (
            <div className="mob-c-card">
              {timeSorted.map((it) => renderProjectRow(it, t('nav.inbox'), timeSorted.map((x) => x.key)))}
            </div>
          ) : (
            <div className="mob-c-groups">
              {(groupMode === 'project' ? projectGroups : typeGroups).map((g) => {
                const collapsed = collapsedGroups.has(g.id)
                const keys = g.items.map((x) => x.key)
                return (
                  <section key={g.id} className={cx('mob-c-card', collapsed && 'is-collapsed')} aria-label={g.name}>
                    <button
                      type="button"
                      className="mob-c-head"
                      aria-expanded={!collapsed}
                      onClick={() => toggleGroupCollapse(g.id)}
                    >
                      <span className="mob-c-proj-ic" aria-hidden>
                        {groupMode === 'project' ? <Folder size={13} strokeWidth={1.9} /> : <InboxIcon size={13} strokeWidth={1.9} />}
                      </span>
                      <span className="mob-c-proj-meta">
                        <span className="mob-c-proj-name clamp-1">{g.name}</span>
                        {g.owner && <span className="mob-c-proj-owner clamp-1">{g.owner}</span>}
                      </span>
                      <span className="mob-c-proj-badges">
                        {g.blockingCount > 0 && (
                          <span className="mob-c-blk-pill">{t('inbox.mobile.blockingShort', { n: g.blockingCount })}</span>
                        )}
                        <span className="mob-c-count">{g.items.length}</span>
                        <span className="mob-chev" aria-hidden>
                          {collapsed ? <ChevronRight size={13} strokeWidth={2} /> : <ChevronDown size={13} strokeWidth={2} />}
                        </span>
                      </span>
                    </button>
                    {!collapsed && g.items.map((it) => renderProjectRow(it, g.name, keys))}
                  </section>
                )
              })}
            </div>
          ))}
          {waitingItems.length > 0 && (() => {
            const wid = '__waiting__'
            const collapsed = collapsedGroups.has(wid)
            const keys = waitingItems.map((x) => x.key)
            return (
              <section
                className={cx('mob-c-card is-waiting', collapsed && 'is-collapsed')}
                data-testid="mob-waiting-section"
                aria-label={t('inbox.mobile.sectionWaiting')}
              >
                <button
                  type="button"
                  className="mob-c-head"
                  aria-expanded={!collapsed}
                  onClick={() => toggleGroupCollapse(wid)}
                >
                  <span className="mob-c-proj-ic" aria-hidden>
                    <InboxIcon size={13} strokeWidth={1.9} />
                  </span>
                  <span className="mob-c-proj-meta">
                    <span className="mob-c-proj-name clamp-1">{t('inbox.mobile.sectionWaiting')}</span>
                    <span className="mob-c-proj-owner clamp-1">{t('inbox.mobile.waitingSub')}</span>
                  </span>
                  <span className="mob-c-proj-badges">
                    <span className="mob-c-count">{waitingItems.length}</span>
                    <span className="mob-chev" aria-hidden>
                      {collapsed ? <ChevronRight size={13} strokeWidth={2} /> : <ChevronDown size={13} strokeWidth={2} />}
                    </span>
                  </span>
                </button>
                {!collapsed && waitingItems.map((it) => renderProjectRow(it, t('inbox.mobile.sectionWaiting'), keys))}
              </section>
            )
          })()}
          {pendingFooter}
        </>
      ) : (
        /* Scheme D: Focus Horizontal Rail + Minimal Timeline */
        <>
          {focusSplit.urgent.length === 0 && focusSplit.rest.length === 0 && focusSplit.waiting.length > 0 && (
            <p className="mob-waiting-hint" role="status">{t('inbox.live.allWaitingHint')}</p>
          )}
          {focusSplit.urgent.length > 0 && (
            <section className="mob-d-rail-sec" aria-label={t('inbox.mobile.focusRailTitle', { n: focusSplit.urgent.length })}>
              <div className="mob-d-rail-head">
                <span className="mob-d-rail-hl">
                  <span className="mob-dot-terra" aria-hidden />
                  <span>{t('inbox.mobile.focusRailTitle', { n: focusSplit.urgent.length })}</span>
                </span>
                {focusSplit.urgent.length > 1 && <span className="mob-d-rail-hint">{t('inbox.mobile.swipeHint')}</span>}
              </div>
              <div className="mob-d-rail-scroll">
                {focusSplit.urgent.map((it) => {
                  const lp = itemLP.bind(it)
                  return (
                  <button
                    key={it.key}
                    type="button"
                    className="mob-d-focus-card"
                    data-mobile-inbox-item={it.key}
                    data-turn-state={it.staleNoReply ? 'stale_no_reply' : 'needs_user'}
                    onPointerDown={lp.onPointerDown}
                    onPointerMove={lp.onPointerMove}
                    onPointerUp={lp.onPointerUp}
                    onPointerCancel={lp.onPointerCancel}
                    onClickCapture={lp.onClickCapture}
                    onContextMenu={onLongPressItem ? (e) => { e.preventDefault(); e.stopPropagation(); onLongPressItem(it) } : undefined}
                    onClick={() => openEntry(it.key, { queueKeys: focusSplit.urgent.map((x) => x.key) })}
                  >
                    <div className="mob-d-focus-top">
                      <span className="mob-d-focus-kind">
                        <CardIcon name={it.icon} size={12} />
                        <span>{it.staleNoReply ? t('inbox.extract.acceptance.staleBadge') : it.kindLabel}</span>
                      </span>
                      {it.time && <span className="mob-d-focus-time">{it.time}</span>}
                    </div>
                    <div className="mob-d-focus-title clamp-1">{it.title}</div>
                    {(it.focusCue || it.microSignal) && (
                      <div className={cx('mob-d-focus-cue clamp-1', (it.focusCueMono || it.microMono) && 'is-mono')}>
                        {it.focusCue || it.microSignal}
                      </div>
                    )}
                    <div className="mob-d-focus-foot">
                      <span className="clamp-1">{it.sourceDisplay || it.ownerName || ''}</span>
                      <span className="mob-d-focus-go">
                        <span>{t('inbox.mobile.handleNow')}</span>
                        <ChevronRight size={12} strokeWidth={2.2} aria-hidden />
                      </span>
                    </div>
                  </button>
                  )
                })}
              </div>
            </section>
          )}

          {focusSplit.rest.length > 0 && (
            <section className="mob-d-feed-sec" aria-label={t('inbox.mobile.sectionNormal')}>
              <div className="mob-d-feed-head">
                <span>{t('inbox.mobile.restHeader', { n: focusSplit.rest.length })}</span>
              </div>
              <div className="mob-pills" style={{ marginBottom: 10 }} role="tablist" aria-label={t('inbox.filter.label')}>
                {(
                  [
                    { id: 'all' as const, label: t('inbox.live.filter.all'), n: focusSplit.rest.length },
                    { id: 'acceptances' as const, label: t('inbox.live.filter.acceptances'), n: focusSplit.rest.filter((i) => i.group === 'acceptances').length },
                    { id: 'proposals' as const, label: t('inbox.live.filter.proposals'), n: focusSplit.rest.filter((i) => i.group === 'proposals').length },
                    { id: 'candidates' as const, label: t('inbox.mobile.pill.candidates'), n: focusSplit.rest.filter((i) => i.group === 'candidates').length },
                  ]
                ).filter((p) => p.id === 'all' || p.n > 0).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    role="tab"
                    aria-selected={focusRestFilter === p.id}
                    className={cx('mob-chip-filter', focusRestFilter === p.id && 'is-active')}
                    onClick={() => setFocusRestFilter(p.id)}
                  >
                    <span>{p.label}</span>
                    <span className="mob-seg-n">{p.n}</span>
                  </button>
                ))}
              </div>
              {focusRestVisible.length > 0 ? (
                <div className="mob-d-feed-card">{focusRestVisible.map(renderFocusRestRow)}</div>
              ) : (
                <div className="mob-filter-empty">
                  <p>{t('inbox.live.emptyFilter')}</p>
                </div>
              )}
            </section>
          )}

          {focusSplit.waiting.length > 0 && (
            <section className="mob-d-feed-sec is-waiting" data-testid="mob-waiting-section" aria-label={t('inbox.mobile.sectionWaiting')}>
              <div className="mob-d-feed-head">
                <span>{t('inbox.mobile.sectionWaiting')}（{focusSplit.waiting.length}）</span>
              </div>
              <div className="mob-d-feed-card">{focusSplit.waiting.map(renderFocusRestRow)}</div>
            </section>
          )}

          {pendingFooter}
        </>
      )}

      {detailPortal}
    </div>
    </PullToRefresh>
  )
}
