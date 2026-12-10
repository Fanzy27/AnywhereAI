/**
 * UI controls for v4 Session Ownership, Human Lease, Implicit Handback & Human-Stop Toast (B1/B2/B3):
 *  - Desktop ownership pills & standalone bar (`旁观中 · [我来接管]` / `你正在接管 · [交回管家]` / `已人工中止`)
 *  - In-place queued Bot write task banner (`管家有 N 个写任务排队中：「xxx」· [交回并立即开始] [我先继续]`)
 *  - 1-line dismissible first-time micro-hint on user-started sessions (`你发起的会话，管家默认不打扰 · [交给管家]`)
 *  - 1-line dismissible Implicit Handback banner above Project Bot / Chief composer
 *  - Mobile Bottom Sheet opened by the compact title micro-pill (`接管中 · 1排队`)
 *  - Non-blocking Human-Stop Toast (`已中止管家派单，管家不会自动重派 · [告诉管家原因]`)
 */
import { AlertCircle, ArrowRightLeft, Eye, Hand, PauseCircle, ShieldCheck, X } from 'lucide-react'
import { useT } from '../../lib/i18n'
import { Button, Overlay, cx } from '../../ui'
import type { SessionOwnershipView } from './sessionLeaseModel'

export function SessionLeaseStatusPills({
  ownership,
  busy,
  compact = false,
  onTakeOver,
  onHandBack,
}: {
  ownership: SessionOwnershipView
  busy?: boolean
  /** Compact single split pill for the 38px desktop ProjectContextBar. */
  compact?: boolean
  onTakeOver: () => void
  onHandBack: () => void
}) {
  const t = useT()
  if (ownership.mode === 'bot_conversation' || ownership.mode === 'user_owned') return null

  if (compact) {
    if (ownership.hasHumanLease) {
      return (
        <span
          className="aa-lease-split is-active"
          data-testid="session-lease-active"
          title={t('wb.lease.takingOver')}
        >
          <span className="aa-lease-split-status">
            <Hand size={12} aria-hidden />
            <span>{t('wb.lease.mobilePill.lease')}</span>
          </span>
          <button
            type="button"
            className="aa-lease-split-act"
            data-testid="session-lease-handback"
            disabled={busy}
            title={t('wb.lease.handBack')}
            onClick={onHandBack}
          >
            <span>{t('wb.lease.short.handBack')}</span>
          </button>
        </span>
      )
    }

    if (ownership.isPausedByHuman) {
      return (
        <span
          className="aa-lease-split is-paused"
          data-testid="session-lease-paused"
          title={t('wb.lease.pausedByHuman')}
        >
          <span className="aa-lease-split-status">
            <PauseCircle size={12} aria-hidden />
            <span>{t('wb.lease.mobilePill.paused')}</span>
          </span>
          <button
            type="button"
            className="aa-lease-split-act"
            data-testid="session-lease-takeover"
            disabled={busy}
            title={t('wb.lease.takeOver')}
            onClick={onTakeOver}
          >
            <span>{t('wb.lease.short.takeOver')}</span>
          </button>
        </span>
      )
    }

    return (
      <span
        className="aa-lease-split is-observer"
        data-testid="session-lease-observer"
        title={t('wb.lease.observer')}
      >
        <span className="aa-lease-split-status">
          <Eye size={12} aria-hidden />
          <span>{t('wb.lease.observer')}</span>
        </span>
        <button
          type="button"
          className="aa-lease-split-act"
          data-testid="session-lease-takeover"
          disabled={busy}
          title={t('wb.lease.takeOver')}
          onClick={onTakeOver}
        >
          <span>{t('wb.lease.short.takeOver')}</span>
        </button>
      </span>
    )
  }

  if (ownership.hasHumanLease) {
    return (
      <span className="aa-lease-inline" data-testid="session-lease-active">
        <span className="aa-lease-badge is-active">
          <Hand size={12} aria-hidden />
          <span>{t('wb.lease.takingOver')}</span>
        </span>
        <button
          type="button"
          className="chat-ctx-btn is-lease-action"
          data-testid="session-lease-handback"
          disabled={busy}
          onClick={onHandBack}
        >
          <ArrowRightLeft size={12} aria-hidden />
          <span>{t('wb.lease.handBack')}</span>
        </button>
      </span>
    )
  }

  if (ownership.isPausedByHuman) {
    return (
      <span className="aa-lease-inline" data-testid="session-lease-paused">
        <span className="aa-lease-badge is-paused">
          <PauseCircle size={12} aria-hidden />
          <span>{t('wb.lease.pausedByHuman')}</span>
        </span>
        <button
          type="button"
          className="chat-ctx-btn"
          data-testid="session-lease-takeover"
          disabled={busy}
          onClick={onTakeOver}
        >
          <span>{t('wb.lease.takeOver')}</span>
        </button>
      </span>
    )
  }

  return (
    <span className="aa-lease-inline" data-testid="session-lease-observer">
      <span className="aa-lease-badge is-observer">
        <Eye size={12} aria-hidden />
        <span>{t('wb.lease.observer')}</span>
      </span>
      <button
        type="button"
        className="chat-ctx-btn"
        data-testid="session-lease-takeover"
        disabled={busy}
        onClick={onTakeOver}
      >
        <Hand size={12} aria-hidden />
        <span>{t('wb.lease.takeOver')}</span>
      </button>
    </span>
  )
}

/** Standalone thin top bar for non-project Bot-started execution sessions on Desktop. */
export function StandaloneSessionOwnershipBar({
  ownership,
  busy,
  onTakeOver,
  onHandBack,
}: {
  ownership: SessionOwnershipView
  busy?: boolean
  onTakeOver: () => void
  onHandBack: () => void
}) {
  if (ownership.mode === 'bot_conversation' || ownership.mode === 'user_owned') return null
  return (
    <div className="aa-lease-standalone-bar" data-testid="standalone-session-lease-bar">
      <SessionLeaseStatusPills
        ownership={ownership}
        busy={busy}
        onTakeOver={onTakeOver}
        onHandBack={onHandBack}
      />
    </div>
  )
}

/** In-place banner right at the top of a session when a Keeper write task is queued waiting on human lease. */
export function SessionLeaseQueuedBanner({
  ownership,
  busy,
  onHandBackAndRun,
  onKeepContinuing,
}: {
  ownership: SessionOwnershipView
  busy?: boolean
  onHandBackAndRun: () => void
  onKeepContinuing: () => void
}) {
  const t = useT()
  if (ownership.queuedWriteCount <= 0) return null
  const firstTitle = ownership.queuedWrites[0]?.title || '…'

  return (
    <div
      className="aa-lease-queued-banner"
      role="status"
      data-testid="session-lease-queued-banner"
    >
      <div className="aa-lease-queued-copy">
        <AlertCircle size={14} aria-hidden />
        <span className="clamp-1">
          {t('wb.lease.queuedBanner', { n: ownership.queuedWriteCount, title: firstTitle })}
        </span>
      </div>
      <div className="aa-lease-queued-acts">
        <Button
          size="sm"
          variant="primary"
          disabled={busy}
          data-testid="lease-handback-and-run"
          onClick={onHandBackAndRun}
        >
          {t('wb.lease.handBackAndRun')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          data-testid="lease-keep-continuing"
          onClick={onKeepContinuing}
        >
          {t('wb.lease.keepContinuing')}
        </Button>
      </div>
    </div>
  )
}

/** 1-line dismissible first-time micro-hint on user-started sessions (`startedBy === 'you'`). */
export function UserSessionQuietMicroHint({
  visible,
  busy,
  onHandToKeeper,
  onDismiss,
}: {
  visible: boolean
  busy?: boolean
  onHandToKeeper: () => void
  onDismiss: () => void
}) {
  const t = useT()
  if (!visible) return null
  return (
    <div className="aa-user-quiet-hint" role="note" data-testid="user-session-quiet-hint">
      <span className="aa-user-quiet-copy">
        <ShieldCheck size={13} aria-hidden />
        <span>{t('wb.lease.userOwnedHint')}</span>
      </span>
      <span className="aa-user-quiet-acts">
        <button
          type="button"
          className="aa-hint-link-btn"
          disabled={busy}
          data-testid="user-session-hand-to-keeper"
          onClick={onHandToKeeper}
        >
          {t('wb.lease.handToKeeper')}
        </button>
        <button
          type="button"
          className="aa-hint-close-btn"
          aria-label={t('common.close')}
          onClick={onDismiss}
        >
          <X size={13} aria-hidden />
        </button>
      </span>
    </div>
  )
}

/** 1-line dismissible Implicit Handback banner above Project Bot / Chief composer. */
export function ImplicitHandbackBanner({
  title,
  turns,
  keepExclusive,
  onToggleKeepExclusive,
  onDismiss,
}: {
  title: string
  turns: number
  keepExclusive: boolean
  onToggleKeepExclusive: () => void
  onDismiss: () => void
}) {
  const t = useT()
  return (
    <div
      className={cx('aa-handback-banner', keepExclusive && 'is-exclusive')}
      role="status"
      data-testid="implicit-handback-banner"
    >
      <span className="aa-handback-copy clamp-1">
        <ArrowRightLeft size={12} aria-hidden />
        <span>{t('wb.lease.implicitHandback', { title, n: Math.max(1, turns) })}</span>
      </span>
      <span className="aa-handback-acts">
        <button
          type="button"
          className={cx('aa-hint-link-btn', keepExclusive && 'is-active')}
          aria-pressed={keepExclusive}
          data-testid="implicit-handback-keep-exclusive"
          onClick={onToggleKeepExclusive}
        >
          {keepExclusive ? t('wb.lease.keepExclusiveActive') : t('wb.lease.keepExclusive')}
        </button>
        <button
          type="button"
          className="aa-hint-close-btn"
          aria-label={t('common.close')}
          onClick={onDismiss}
        >
          <X size={13} aria-hidden />
        </button>
      </span>
    </div>
  )
}

/** Mobile Bottom Sheet for Session Ownership & Queued Write Tasks (opened via the compact header micro-pill). */
export function SessionOwnershipSheet({
  open,
  onClose,
  ownership,
  busy,
  onTakeOver,
  onHandBack,
  onHandBackAndRun,
  onKeepContinuing,
}: {
  open: boolean
  onClose: () => void
  ownership: SessionOwnershipView
  busy?: boolean
  onTakeOver: () => void
  onHandBack: () => void
  onHandBackAndRun: () => void
  onKeepContinuing: () => void
}) {
  const t = useT()
  return (
    <Overlay open={open} onClose={onClose} title={t('wb.lease.sheetTitle')}>
      <div className="aa-lease-sheet" data-testid="mobile-session-lease-sheet">
        <div className="aa-lease-sheet-state">
          {ownership.hasHumanLease
            ? t('wb.lease.takingOver')
            : ownership.isPausedByHuman
              ? t('wb.lease.pausedByHuman')
              : t('wb.lease.observer')}
        </div>

        {ownership.queuedWriteCount > 0 && (
          <div className="aa-lease-sheet-queue">
            <AlertCircle size={14} aria-hidden />
            <span>
              {t('wb.lease.queuedBanner', {
                n: ownership.queuedWriteCount,
                title: ownership.queuedWrites[0]?.title || '…',
              })}
            </span>
          </div>
        )}

        <div className="aa-lease-sheet-acts">
          {ownership.queuedWriteCount > 0 ? (
            <>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => { onHandBackAndRun(); onClose() }}
              >
                {t('wb.lease.handBackAndRun')}
              </Button>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => { onKeepContinuing(); onClose() }}
              >
                {t('wb.lease.keepContinuing')}
              </Button>
            </>
          ) : ownership.hasHumanLease ? (
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => { onHandBack(); onClose() }}
            >
              {t('wb.lease.handBack')}
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => { onTakeOver(); onClose() }}
            >
              {t('wb.lease.takeOver')}
            </Button>
          )}
        </div>
      </div>
    </Overlay>
  )
}

/** Clean non-blocking floating toast after user stops a Bot-dispatched session (v4 §B2). */
export function HumanStopToast({
  visible,
  onTellKeeper,
  onDismiss,
}: {
  visible: boolean
  onTellKeeper?: () => void
  onDismiss: () => void
}) {
  const t = useT()
  if (!visible) return null
  return (
    <div className="aa-human-stop-toast" role="status" data-testid="human-stop-toast">
      <PauseCircle size={14} aria-hidden />
      <span className="aa-human-stop-toast-text">{t('wb.humanStop.toast')}</span>
      {onTellKeeper && (
        <button
          type="button"
          className="aa-human-stop-toast-cta"
          data-testid="human-stop-tell-keeper"
          onClick={onTellKeeper}
        >
          {t('wb.humanStop.tellKeeper')}
        </button>
      )}
      <button
        type="button"
        className="aa-hint-close-btn"
        aria-label={t('common.close')}
        onClick={onDismiss}
      >
        <X size={13} aria-hidden />
      </button>
    </div>
  )
}

/** Build compact mobile micro-pill label from `SessionOwnershipView` (never adds an extra horizontal bar). */
export function mobileOwnershipPillLabel(
  ownership: SessionOwnershipView,
  t: (k: string, vars?: Record<string, string | number>) => string,
): { label: string; urgent: boolean } | null {
  switch (ownership.mobilePillKind) {
    case 'lease_queued':
      return { label: t('wb.lease.mobilePill.leaseQueued', { n: ownership.queuedWriteCount }), urgent: true }
    case 'lease':
      return { label: t('wb.lease.mobilePill.lease'), urgent: false }
    case 'paused':
      return { label: t('wb.lease.mobilePill.paused'), urgent: false }
    case 'observer':
      return { label: t('wb.lease.mobilePill.observer'), urgent: false }
    default:
      return null
  }
}
