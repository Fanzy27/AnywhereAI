import './top-bar-notifications.css'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Bell, Check, ChevronRight, Inbox, RefreshCw, Settings, X } from '../../ui/icons'
import { useLang, useT } from '../../lib/i18n'
import { useLiveMode } from '../../lib/api'
import { relTime } from '../../lib/format'
import type { PageId } from '../../lib/router'
import { cx } from '../../ui'
import { openExternal } from '../../lib/native'
import { openDocQuickPreview } from '../docs/docQuickPreview'
import { PlainTextWithLinks } from '../chat/PlainTextWithLinks'
import type { ReminderCenterController } from './useReminderCenter'
import { isReportNotificationKind, type ReminderCategory, type ReminderFeedItem } from './reminderCenterModel'

const ARRIVAL_AUTO_DISMISS_MS = 8_000
const REPORT_ARRIVAL_AUTO_DISMISS_MS = 12_000
const ARRIVAL_RESUME_MIN_MS = 2_500
const ARRIVAL_WIDTH = 348
const POPOVER_WIDTH = 376

interface AnchorGeometry {
  top: number
  left: number
  width: number
  arrowLeft: number
}

function measureAnchor(el: HTMLElement | null, desiredWidth: number): AnchorGeometry | null {
  if (!el || typeof window === 'undefined') return null
  const rect = el.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return null
  const vw = window.innerWidth
  const width = Math.min(desiredWidth, Math.max(260, vw - 24))
  const idealLeft = rect.right - width + 10
  const left = Math.max(12, Math.min(vw - width - 12, Math.round(idealLeft)))
  const center = rect.left + rect.width / 2
  const arrowLeft = Math.max(20, Math.min(width - 20, Math.round(center - left)))
  return { top: Math.round(rect.bottom + 8), left, width, arrowLeft }
}

function useAnchorGeometry(
  ref: React.RefObject<HTMLButtonElement | null>,
  active: boolean,
  desiredWidth: number,
  layoutDeps: unknown[],
): AnchorGeometry | null {
  const [geo, setGeo] = useState<AnchorGeometry | null>(null)

  useLayoutEffect(() => {
    if (!active) { setGeo(null); return }
    const update = () => setGeo(measureAnchor(ref.current, desiredWidth))
    update()
    const strip = ref.current?.closest('.topstrip')
    const ro = typeof ResizeObserver !== 'undefined' && strip ? new ResizeObserver(update) : null
    if (ro && strip) ro.observe(strip)
    window.addEventListener('resize', update)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', update)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, active, desiredWidth, ...layoutDeps])

  return geo
}

function formatItemTime(item: ReminderFeedItem, lang: 'zh' | 'en'): string {
  if (!item.createdAt || !Number.isFinite(item.createdAt)) return ''
  const iso = new Date(item.createdAt).toISOString()
  return item.source === 'demo' ? relTime(iso, lang) : relTime(iso, lang, new Date())
}

function categoryKey(category: ReminderCategory, notificationKind?: string): string {
  if (notificationKind === 'acceptance_stale') return 'notifCenter.cat.staleNoReply'
  if (isReportNotificationKind(notificationKind)) return 'notifCenter.cat.report'
  return `notifCenter.cat.${category}`
}

export interface TopBarNotificationsProps {
  center: ReminderCenterController
  go: (page: PageId, param?: string) => void
  /** Right inspector panel width (triggers anchor re-measurement when panel toggles/resizes). */
  panelWidth: number
  /** Close the popover automatically when a shell-level modal (Cmd+K / Capture) opens. */
  externalOverlayOpen?: boolean
  /** Render only the floating top arrival banner (used on phone screens that hide the shared top bar). */
  floatingOnly?: boolean
  /** Suppress only the auto-popping arrival card (e.g., while OS menu bar alerts are active) while keeping the bell and popover usable. */
  suppressArrival?: boolean
  /** Optional extra className for the trigger button. */
  className?: string
}

export function TopBarNotifications({
  center,
  go,
  panelWidth,
  externalOverlayOpen = false,
  floatingOnly = false,
  suppressArrival = false,
  className,
}: TopBarNotificationsProps) {
  const t = useT()
  const lang = useLang()
  const live = useLiveMode()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState<'unread' | 'all'>('unread')
  const [pulsing, setPulsing] = useState(false)
  const [bannerHovered, setBannerHovered] = useState(false)
  const [bannerFocused, setBannerFocused] = useState(false)

  const { items, unreadItems, unreadCount, arrivalBanner, pulseSeq, markRead, markAllRead, openItem, dismissArrival, refresh } = center

  // Brief non-looping pulse on the top-bar bell icon when a brand-new reminder arrives.
  useEffect(() => {
    if (pulseSeq === 0) return
    setPulsing(true)
    const id = window.setTimeout(() => setPulsing(false), 1400)
    return () => window.clearTimeout(id)
  }, [pulseSeq])

  // Close the dropdown when a shell overlay (CommandPalette / CaptureSheet) opens.
  useEffect(() => {
    if (externalOverlayOpen && open) setOpen(false)
  }, [externalOverlayOpen, open])

  // Close the dropdown on outside click or Escape key (never intercepts Escape while closed).
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  // Auto-dismiss timer for the anchored Arrival Notification Box (pauses on hover/focus, resumes cleanly).
  const bannerPaused = bannerHovered || bannerFocused
  const primaryCandidate = arrivalBanner?.items[0] ?? null
  const arrivalDurationMs = isReportNotificationKind(primaryCandidate?.notificationKind)
    ? REPORT_ARRIVAL_AUTO_DISMISS_MS
    : ARRIVAL_AUTO_DISMISS_MS
  const remainingRef = useRef(arrivalDurationMs)
  const timerStartRef = useRef(0)
  const lastSeqRef = useRef(0)

  useEffect(() => {
    if (!arrivalBanner || open || suppressArrival) {
      remainingRef.current = arrivalDurationMs
      setBannerHovered(false)
      setBannerFocused(false)
      return
    }
    if (lastSeqRef.current !== arrivalBanner.seq) {
      lastSeqRef.current = arrivalBanner.seq
      remainingRef.current = arrivalDurationMs
    }
    if (bannerPaused) return
    const delay = Math.max(ARRIVAL_RESUME_MIN_MS, remainingRef.current)
    timerStartRef.current = Date.now()
    const timer = window.setTimeout(() => {
      dismissArrival()
    }, delay)
    return () => {
      window.clearTimeout(timer)
      const elapsed = Date.now() - timerStartRef.current
      remainingRef.current = Math.max(0, delay - elapsed)
    }
  }, [arrivalBanner, arrivalDurationMs, open, suppressArrival, bannerPaused, dismissArrival])

  const showArrival = Boolean(!suppressArrival && arrivalBanner && arrivalBanner.items.length > 0 && !open)

  const popoverGeo = useAnchorGeometry(triggerRef, !floatingOnly && open, POPOVER_WIDTH, [panelWidth, unreadCount])
  const anchoredArrivalGeo = useAnchorGeometry(triggerRef, !floatingOnly && showArrival, ARRIVAL_WIDTH, [panelWidth, unreadCount, arrivalBanner?.seq])
  const arrivalGeo: AnchorGeometry | null = anchoredArrivalGeo ?? (
    floatingOnly && showArrival && typeof window !== 'undefined'
      ? {
          top: 12,
          left: Math.max(12, Math.round((window.innerWidth - Math.min(ARRIVAL_WIDTH, Math.max(260, window.innerWidth - 24))) / 2)),
          width: Math.min(ARRIVAL_WIDTH, Math.max(260, window.innerWidth - 24)),
          arrowLeft: 0,
        }
      : null
  )

  const toggleOpen = useCallback(() => {
    setOpen((prev) => {
      const next = !prev
      if (next) {
        dismissArrival()
        setFilter(unreadCount > 0 ? 'unread' : 'all')
        if (live) refresh()
      }
      return next
    })
  }, [dismissArrival, unreadCount, live, refresh])

  const handleOpenItem = useCallback((item: ReminderFeedItem) => {
    setOpen(false)
    if (item.target.page === 'docs' && item.target.param) {
      markRead(item)
      dismissArrival()
      openDocQuickPreview({ path: item.target.param, title: item.title })
      return
    }
    openItem(item, go)
  }, [openItem, go, markRead, dismissArrival])

  const handleOpenDoc = useCallback((item: ReminderFeedItem, docPath: string) => {
    setOpen(false)
    markRead(item)
    dismissArrival()
    openDocQuickPreview({ path: docPath, title: item.title })
  }, [markRead, dismissArrival])

  const handleOpenSession = useCallback((item: ReminderFeedItem, sessionId: string) => {
    setOpen(false)
    markRead(item)
    dismissArrival()
    go('chat', sessionId)
  }, [markRead, dismissArrival, go])

  const handleOpenDropdownFromArrival = useCallback(() => {
    dismissArrival()
    setFilter('unread')
    setOpen(true)
  }, [dismissArrival])

  const badgeText = unreadCount > 99 ? '99+' : String(unreadCount)
  const triggerLabel = unreadCount > 0
    ? t('notifCenter.triggerUnread', { n: unreadCount })
    : t('notifCenter.triggerEmpty')

  const displayedItems = filter === 'unread' ? unreadItems : items
  const primaryArrival = showArrival ? arrivalBanner!.items[0]! : null
  const extraArrivalCount = showArrival ? Math.max(0, arrivalBanner!.items.length - 1) : 0

  return (
    <>
      {!floatingOnly && (
      <button
        ref={triggerRef}
        type="button"
        className={cx(
          'strip-action strip-notif',
          unreadCount > 0 && 'has-unread',
          pulsing && 'is-pulsing',
          open && 'is-open',
          className,
        )}
        onClick={toggleOpen}
        aria-label={triggerLabel}
        title={triggerLabel}
        aria-expanded={open}
        aria-haspopup="true"
        data-testid="topbar-notif-trigger"
        data-unread={unreadCount}
      >
        <span className="strip-notif-ic" aria-hidden>
          <Bell size={14} strokeWidth={1.8} />
        </span>
        {unreadCount > 0 && (
          <span className="strip-notif-count" data-testid="topbar-notif-badge">{badgeText}</span>
        )}
      </button>
      )}

      {showArrival && primaryArrival && arrivalGeo && createPortal(
        <div
          className={cx('aa-notif-arrival', primaryArrival.urgent && 'is-urgent', bannerPaused && 'is-paused')}
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="topbar-notif-arrival"
          data-item-id={primaryArrival.id}
          style={{
            top: floatingOnly ? 'calc(var(--safe-top, 0px) + 12px)' : `${arrivalGeo.top}px`,
            left: `${arrivalGeo.left}px`,
            width: `${arrivalGeo.width}px`,
            '--aa-notif-arrow-x': `${arrivalGeo.arrowLeft}px`,
            '--aa-notif-duration': `${arrivalDurationMs}ms`,
          } as CSSProperties}
          onMouseEnter={() => setBannerHovered(true)}
          onMouseLeave={() => setBannerHovered(false)}
          onFocus={() => setBannerFocused(true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setBannerFocused(false)
          }}
        >
          {!floatingOnly && <span className="aa-notif-caret" aria-hidden />}
          <div className="aa-notif-arrival-head">
            <span className={cx('aa-notif-live-dot', primaryArrival.urgent && 'is-urgent')} aria-hidden />
            <span className="aa-notif-cat">{t(categoryKey(primaryArrival.category, primaryArrival.notificationKind))}</span>
            {formatItemTime(primaryArrival, lang) && (
              <span className="aa-notif-time">{formatItemTime(primaryArrival, lang)}</span>
            )}
            {extraArrivalCount > 0 && (
              <span className="aa-notif-more-pill">+{extraArrivalCount}</span>
            )}
            <button
              type="button"
              className="aa-notif-close"
              aria-label={t('notifCenter.dismiss')}
              title={t('notifCenter.dismiss')}
              data-testid="topbar-notif-arrival-dismiss"
              onMouseDown={(e) => e.preventDefault()}
              onClick={dismissArrival}
            >
              <X size={13} strokeWidth={1.9} aria-hidden />
            </button>
          </div>

          <div
            role="button"
            tabIndex={0}
            className="aa-notif-arrival-body"
            data-testid="topbar-notif-arrival-open"
            onClick={(e) => {
              if ((e.target as HTMLElement | null)?.closest('a')) return
              handleOpenItem(primaryArrival)
            }}
            onKeyDown={(e) => {
              if ((e.target as HTMLElement | null)?.closest('a')) return
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                handleOpenItem(primaryArrival)
              }
            }}
          >
            <div className="aa-notif-title clamp-2">
              <PlainTextWithLinks
                text={primaryArrival.richTitle ?? primaryArrival.title}
                onOpenDoc={(docPath) => handleOpenDoc(primaryArrival, docPath)}
                onOpenSession={(sid) => handleOpenSession(primaryArrival, sid)}
                onOpenUrl={openExternal}
              />
            </div>
            {primaryArrival.body && (
              <div className="aa-notif-snippet clamp-2">
                <PlainTextWithLinks
                  text={primaryArrival.richBody ?? primaryArrival.body}
                  onOpenDoc={(docPath) => handleOpenDoc(primaryArrival, docPath)}
                  onOpenSession={(sid) => handleOpenSession(primaryArrival, sid)}
                  onOpenUrl={openExternal}
                />
              </div>
            )}
            {primaryArrival.meta && (
              <div className="aa-notif-meta clamp-1">{primaryArrival.meta}</div>
            )}
          </div>

          <div className="aa-notif-arrival-actions">
            <button
              type="button"
              className="aa-notif-btn aa-notif-btn-primary"
              data-testid="topbar-notif-arrival-view"
              onClick={() => handleOpenItem(primaryArrival)}
            >
              {t('notifCenter.view')}
              <ChevronRight size={12} strokeWidth={2} aria-hidden />
            </button>
            <button
              type="button"
              className="aa-notif-btn"
              data-testid="topbar-notif-arrival-read"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => markRead(primaryArrival)}
            >
              <Check size={12} strokeWidth={2} aria-hidden />
              {t('notifCenter.markRead')}
            </button>
            {!floatingOnly && unreadCount > 1 && (
              <button
                type="button"
                className="aa-notif-link"
                data-testid="topbar-notif-arrival-all"
                onClick={handleOpenDropdownFromArrival}
              >
                {t('notifCenter.viewAllUnread', { n: unreadCount })}
              </button>
            )}
          </div>

          <div key={arrivalBanner!.seq} className="aa-notif-progress" aria-hidden />
        </div>,
        document.body,
      )}

      {open && popoverGeo && createPortal(
        <div
          ref={popoverRef}
          className="aa-notif-popover"
          role="region"
          aria-label={t('notifCenter.title')}
          data-testid="topbar-notif-popover"
          style={{
            top: `${popoverGeo.top}px`,
            left: `${popoverGeo.left}px`,
            width: `${popoverGeo.width}px`,
            '--aa-notif-arrow-x': `${popoverGeo.arrowLeft}px`,
          } as CSSProperties}
        >
          <span className="aa-notif-caret" aria-hidden />
          <div className="aa-notif-pop-head">
            <div className="aa-notif-pop-title-row">
              <h3 className="aa-notif-pop-title">{t('notifCenter.title')}</h3>
              {unreadCount > 0 && <span className="aa-notif-pop-count">{unreadCount}</span>}
            </div>
            <div className="aa-notif-pop-tools">
              {unreadCount > 0 && (
                <button
                  type="button"
                  className="aa-notif-text-btn"
                  data-testid="topbar-notif-read-all"
                  onClick={markAllRead}
                >
                  <Check size={12} strokeWidth={2} aria-hidden />
                  {t('notifCenter.markAllRead')}
                </button>
              )}
              {live && (
                <button
                  type="button"
                  className="aa-notif-icon-btn"
                  aria-label={t('inbox.live.refresh')}
                  title={t('inbox.live.refresh')}
                  onClick={refresh}
                >
                  <RefreshCw size={13} strokeWidth={1.8} aria-hidden />
                </button>
              )}
            </div>
          </div>

          <div className="aa-notif-tabs" role="tablist" aria-label={t('notifCenter.filterLabel')}>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'unread'}
              className={cx('aa-notif-tab', filter === 'unread' && 'is-active')}
              data-testid="topbar-notif-tab-unread"
              onClick={() => setFilter('unread')}
            >
              {t('notifCenter.tabUnread', { n: unreadCount })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'all'}
              className={cx('aa-notif-tab', filter === 'all' && 'is-active')}
              data-testid="topbar-notif-tab-all"
              onClick={() => setFilter('all')}
            >
              {t('notifCenter.tabAll', { n: items.length })}
            </button>
          </div>

          <div className="aa-notif-list" data-testid="topbar-notif-list">
            {displayedItems.length === 0 ? (
              <div className="aa-notif-empty" data-testid="topbar-notif-empty">
                <span className="aa-notif-empty-ic" aria-hidden>
                  <Bell size={18} strokeWidth={1.6} />
                </span>
                <div className="aa-notif-empty-title">
                  {filter === 'unread' ? t('notifCenter.emptyUnread') : t('notifCenter.emptyAll')}
                </div>
                <div className="aa-notif-empty-hint">{t('notifCenter.emptyHint')}</div>
                {filter === 'unread' && items.length > 0 && (
                  <button
                    type="button"
                    className="aa-notif-text-btn"
                    onClick={() => setFilter('all')}
                  >
                    {t('notifCenter.showRead', { n: items.length })}
                  </button>
                )}
              </div>
            ) : (
              displayedItems.map((item) => {
                const when = formatItemTime(item, lang)
                return (
                  <div
                    key={item.id}
                    className={cx('aa-notif-row', !item.read && 'is-unread', item.urgent && 'is-urgent')}
                    data-testid="topbar-notif-item"
                    data-item-id={item.id}
                    data-read={item.read ? 'true' : 'false'}
                  >
                    <div
                      role="button"
                      tabIndex={0}
                      className="aa-notif-row-main"
                      onClick={(e) => {
                        if ((e.target as HTMLElement | null)?.closest('a')) return
                        handleOpenItem(item)
                      }}
                      onKeyDown={(e) => {
                        if ((e.target as HTMLElement | null)?.closest('a')) return
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          handleOpenItem(item)
                        }
                      }}
                    >
                      <span className={cx('aa-notif-row-dot', !item.read && 'is-on', item.urgent && 'is-urgent')} aria-hidden />
                      <div className="aa-notif-row-content">
                        <div className="aa-notif-row-meta">
                          <span className="aa-notif-cat">{t(categoryKey(item.category, item.notificationKind))}</span>
                          {item.meta && <span className="aa-notif-meta clamp-1">{item.meta}</span>}
                          {when && <span className="aa-notif-time">{when}</span>}
                        </div>
                        <div className="aa-notif-title clamp-2">
                          <PlainTextWithLinks
                            text={item.richTitle ?? item.title}
                            onOpenDoc={(docPath) => handleOpenDoc(item, docPath)}
                            onOpenSession={(sid) => handleOpenSession(item, sid)}
                            onOpenUrl={openExternal}
                          />
                        </div>
                        {item.body && (
                          <div className="aa-notif-snippet clamp-2">
                            <PlainTextWithLinks
                              text={item.richBody ?? item.body}
                              onOpenDoc={(docPath) => handleOpenDoc(item, docPath)}
                              onOpenSession={(sid) => handleOpenSession(item, sid)}
                              onOpenUrl={openExternal}
                            />
                          </div>
                        )}
                      </div>
                    </div>
                    {!item.read && (
                      <button
                        type="button"
                        className="aa-notif-row-read"
                        aria-label={t('notifCenter.markReadItem', { title: item.title })}
                        title={t('notifCenter.markRead')}
                        data-testid="topbar-notif-item-read"
                        onClick={() => markRead(item)}
                      >
                        <Check size={13} strokeWidth={2} aria-hidden />
                      </button>
                    )}
                  </div>
                )
              })
            )}
          </div>

          <div className="aa-notif-pop-foot">
            <button
              type="button"
              className="aa-notif-foot-link"
              data-testid="topbar-notif-go-inbox"
              onClick={() => { setOpen(false); go('inbox') }}
            >
              <Inbox size={13} strokeWidth={1.8} aria-hidden />
              {t('notifCenter.openInbox')}
            </button>
            <button
              type="button"
              className="aa-notif-foot-link"
              data-testid="topbar-notif-go-settings"
              onClick={() => { setOpen(false); go('settings', 'notifications') }}
            >
              <Settings size={13} strokeWidth={1.8} aria-hidden />
              {t('notifCenter.openSettings')}
            </button>
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}
