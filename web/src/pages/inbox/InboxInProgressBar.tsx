/**
 * Compact default-collapsed In-Progress indicators for Inbox (v4 §F + Scheme B desktop rail):
 *  - `InboxInProgressBar`: 1-line collapsible bar used on tablet/mobile (`进行中 N · 等待租约 M ▾`).
 *  - `InboxInProgressPill` + `InboxInProgressPanel`: ultra-compact top-right status capsule and
 *    expandable drawer used in the 276px desktop rail (Scheme B).
 * Highlights ONLY when blocked, stalled, or waiting on human lease.
 * Keeps full active task list on the Today/Home page (`去首页看全部 →`).
 */
import { useState } from 'react'
import { AlertCircle, ChevronDown, ChevronRight, Clock, Loader2, MessageSquare } from 'lucide-react'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'
import type { InboxInProgressSummary } from './inboxCollabModel'

function hasInProgressEntries(summary: InboxInProgressSummary): boolean {
  return summary.inProgressCount > 0 || summary.waitingLeaseCount > 0 || summary.items.length > 0
}

function inProgressTotalCount(summary: InboxInProgressSummary): number {
  return Math.max(summary.inProgressCount + summary.waitingLeaseCount, summary.items.length)
}

function InProgressRows({
  summary,
  onOpenSession,
  onSelectAcceptance,
  onOpenToday,
}: {
  summary: InboxInProgressSummary
  onOpenSession?: (sessionId: string) => void
  onSelectAcceptance?: (acceptanceId: string) => void
  onOpenToday?: () => void
}) {
  const t = useT()
  return (
    <>
      {summary.items.slice(0, 8).map((item) => (
        <div key={item.id} className={cx('inbox-inprog-row', item.waitingLease && 'is-lease', item.blocked && 'is-blocked')}>
          <span className={cx('inbox-inprog-tag', item.waitingLease && 'is-lease', item.blocked && 'is-blocked')}>
            {item.waitingLease ? <Clock size={10} aria-hidden /> : null}
            <span>{t(`inbox.inProgressBar.kind.${item.kind}`)}</span>
          </span>
          <span className="inbox-inprog-title clamp-1" title={item.title}>{item.title}</span>
          {item.kind !== 'drafting' && item.acceptanceId && onSelectAcceptance ? (
            <button
              type="button"
              className="inbox-inprog-link"
              onClick={() => onSelectAcceptance(item.acceptanceId!)}
            >
              {t('inbox.ctx.viewDetail')}
            </button>
          ) : item.sessionId && onOpenSession ? (
            <button
              type="button"
              className="inbox-inprog-link"
              onClick={() => onOpenSession(item.sessionId!)}
            >
              <MessageSquare size={11} aria-hidden />
              <span>{t('inbox.extract.acceptance.viewSession')}</span>
            </button>
          ) : null}
        </div>
      ))}
      {onOpenToday && (
        <div className="inbox-inprog-foot">
          <button type="button" className="inbox-inprog-today" onClick={onOpenToday}>
            {t('inbox.inProgressBar.viewAllToday')}
          </button>
        </div>
      )}
    </>
  )
}

/** Top-right compact capsule for Scheme B desktop rail header. */
export function InboxInProgressPill({
  summary,
  expanded,
  onToggle,
}: {
  summary: InboxInProgressSummary
  expanded: boolean
  onToggle: () => void
}) {
  const t = useT()
  if (!hasInProgressEntries(summary)) return null

  const label = summary.waitingLeaseCount > 0
    ? t('inbox.inProgressBar.summary', { inProgress: summary.inProgressCount, waitingLease: summary.waitingLeaseCount })
    : t('inbox.inProgressBar.summaryOnlyActive', { inProgress: summary.inProgressCount })

  return (
    <button
      type="button"
      className={cx('inbox-inprog-pill', summary.highlight && 'is-highlight', expanded && 'is-open')}
      aria-expanded={expanded}
      aria-label={label}
      title={label}
      data-testid="inbox-in-progress-toggle"
      data-highlight={summary.highlight ? 'true' : 'false'}
      onClick={onToggle}
    >
      {summary.highlight ? (
        <AlertCircle size={12} aria-hidden />
      ) : (
        <Loader2 size={11.5} className="cx-spin" aria-hidden />
      )}
      <span className="inbox-inprog-pill-n">{inProgressTotalCount(summary)}</span>
    </button>
  )
}

/** Expandable compact drawer shown under the Scheme B header row when `InboxInProgressPill` is opened. */
export function InboxInProgressPanel({
  summary,
  onOpenSession,
  onSelectAcceptance,
  onOpenToday,
  onClose,
}: {
  summary: InboxInProgressSummary
  onOpenSession?: (sessionId: string) => void
  onSelectAcceptance?: (acceptanceId: string) => void
  onOpenToday?: () => void
  onClose: () => void
}) {
  const t = useT()
  if (!hasInProgressEntries(summary)) return null

  return (
    <div
      className={cx('inbox-inprog-panel', summary.highlight && 'is-highlight')}
      data-testid="inbox-in-progress-body"
      data-highlight={summary.highlight ? 'true' : 'false'}
    >
      <div className="inbox-inprog-panel-h">
        <span>{t('inbox.inProgressBar.header', { n: inProgressTotalCount(summary) })}</span>
        <button type="button" className="inbox-inprog-close" onClick={onClose}>
          {t('inbox.inProgressBar.collapse')}
        </button>
      </div>
      <div className="inbox-inprog-panel-list">
        <InProgressRows
          summary={summary}
          onOpenSession={onOpenSession}
          onSelectAcceptance={onSelectAcceptance}
          onOpenToday={onOpenToday}
        />
      </div>
    </div>
  )
}

export function InboxInProgressBar({
  summary,
  onOpenSession,
  onSelectAcceptance,
  onOpenToday,
  compact = false,
}: {
  summary: InboxInProgressSummary
  onOpenSession?: (sessionId: string) => void
  onSelectAcceptance?: (acceptanceId: string) => void
  onOpenToday?: () => void
  compact?: boolean
}) {
  const t = useT()
  const [expanded, setExpanded] = useState(false)

  if (!hasInProgressEntries(summary)) {
    return null
  }

  const label = summary.waitingLeaseCount > 0
    ? t('inbox.inProgressBar.summary', { inProgress: summary.inProgressCount, waitingLease: summary.waitingLeaseCount })
    : t('inbox.inProgressBar.summaryOnlyActive', { inProgress: summary.inProgressCount })

  return (
    <div
      className={cx('inbox-inprog-bar', summary.highlight && 'is-highlight', expanded && 'is-open', compact && 'is-compact')}
      data-testid="inbox-in-progress-bar"
      data-highlight={summary.highlight ? 'true' : 'false'}
    >
      <button
        type="button"
        className="inbox-inprog-toggle"
        aria-expanded={expanded}
        data-testid="inbox-in-progress-toggle"
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="inbox-inprog-left">
          {summary.highlight ? (
            <AlertCircle size={13} aria-hidden />
          ) : (
            <Loader2 size={12} className="cx-spin" aria-hidden />
          )}
          <span className="inbox-inprog-label clamp-1">{label}</span>
        </span>
        {expanded ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
      </button>

      {expanded && (
        <div className="inbox-inprog-body" data-testid="inbox-in-progress-body">
          <InProgressRows
            summary={summary}
            onOpenSession={onOpenSession}
            onSelectAcceptance={onSelectAcceptance}
            onOpenToday={onOpenToday}
          />
        </div>
      )}
    </div>
  )
}
