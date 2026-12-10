import './top-bar-update.css'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, ArrowUpCircle, CheckCircle2, Clock, Copy, Download, ExternalLink, RefreshCw, RotateCcw, ShieldCheck, Sparkles, X } from 'lucide-react'
import { Button, Pill, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { nativePlatform } from '../../lib/native'
import { copyText } from '../../lib/clipboard'
import {
  formatBytes,
  formatSpeed,
  hasVisibleUpdateBadge,
  isNewerVersion,
  parseReleaseNotesBlocks,
  quotePosixShellUrl,
  type ReleaseNoteBlock,
} from './updateModel'
import {
  applyWebHotUpdate,
  cancelAppUpdateDownload,
  cancelWebHotUpdate,
  clearJustUpdatedNotice,
  dismissBannerForSession,
  dismissUpdateReminder,
  downloadAppUpdate,
  fetchRunningSessionsCount,
  installAndRestartUpdate,
  openAndroidInstallPermission,
  openUpdateDownload,
  setInstallWhenIdle,
  useAppUpdate,
} from './useAppUpdate'

const POPOVER_WIDTH = 388
const REMIND_WIDTH = 340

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
  const width = Math.min(desiredWidth, Math.max(264, vw - 24))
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

function formatPublishedDate(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ''
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function renderReleaseNotes(blocks: ReleaseNoteBlock[], emptyLabel: string) {
  if (blocks.length === 0) {
    return <p style={{ margin: 0 }}>{emptyLabel}</p>
  }
  const elements: React.ReactNode[] = []
  let bullets: Array<{ lead?: string; text: string }> = []
  const flushBullets = (keyPrefix: string) => {
    if (bullets.length === 0) return
    elements.push(
      <ul key={`ul-${keyPrefix}`} className="aa-upd-notes-ul">
        {bullets.map((b, i) => (
          <li key={i}>
            {b.lead ? <><span className="aa-upd-notes-lead">{b.lead}</span>{b.text ? `：${b.text}` : ''}</> : b.text}
          </li>
        ))}
      </ul>,
    )
    bullets = []
  }
  blocks.forEach((b, idx) => {
    if (b.kind === 'bullet') {
      bullets.push({ lead: b.lead, text: b.text })
    } else {
      flushBullets(String(idx))
      if (b.kind === 'heading') {
        elements.push(<div key={`h-${idx}`} className="aa-upd-notes-h">{b.text}</div>)
      } else {
        elements.push(<p key={`p-${idx}`} style={{ margin: 0 }}>{b.text}</p>)
      }
    }
  })
  flushBullets('end')
  return elements
}

export interface TopBarUpdateBadgeProps {
  panelWidth: number
  phone?: boolean
  externalOverlayOpen?: boolean
}

export function TopBarUpdateBadge({
  panelWidth,
  phone = false,
  externalOverlayOpen = false,
}: TopBarUpdateBadgeProps) {
  const t = useT()
  const live = useLiveMode()
  const { agents, toast } = useStore()
  const { state, waitForIdle, bannerDismissedThisSession } = useAppUpdate()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [liveRunningSessions, setLiveRunningSessions] = useState(0)

  const visible = hasVisibleUpdateBadge(state)
  const localWorkingAgents = useMemo(
    () => agents.filter((a) => a.state === 'working').length,
    [agents],
  )
  const activeTaskCount = Math.max(liveRunningSessions, localWorkingAgents)

  // One-time confirmation toast right after an in-app restart lands on the new version.
  useEffect(() => {
    if (!state.justUpdated) return
    toast(t('update.justUpdatedToast', { version: state.justUpdated.toVersion }), { tone: 'ok' })
    void clearJustUpdatedNotice()
  }, [state.justUpdated, toast, t])

  // Close popover when shell overlays (Cmd+K / Quick Capture / Guide) open.
  useEffect(() => {
    if (externalOverlayOpen && open) setOpen(false)
  }, [externalOverlayOpen, open])

  // Close popover on outside click or Escape key.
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

  // Poll live running sessions while the popover is open (pre-warmed before download completes!) OR while waiting for tasks to finish.
  const shouldWatchTasks = open || (waitForIdle && state.phase === 'downloaded')
  useEffect(() => {
    if (!shouldWatchTasks) return
    let alive = true
    const poll = () => {
      void fetchRunningSessionsCount(live).then((n) => {
        if (alive) setLiveRunningSessions(n)
      })
    }
    poll()
    const timer = window.setInterval(poll, 3_000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [shouldWatchTasks, live])

  // Auto-trigger install & restart once all active tasks complete when user chose "Update after tasks finish".
  const autoRestartFiredRef = useRef(false)
  useEffect(() => {
    if (!waitForIdle || state.phase !== 'downloaded') {
      autoRestartFiredRef.current = false
      return
    }
    if (activeTaskCount === 0 && !autoRestartFiredRef.current) {
      autoRestartFiredRef.current = true
      void installAndRestartUpdate()
    }
  }, [waitForIdle, state.phase, activeTaskCount])

  const showPacedReminder = Boolean(
    visible
    && state.mode === 'remind'
    && state.phase === 'available'
    && state.reminder.shouldPrompt
    && !bannerDismissedThisSession
    && !open
    && !externalOverlayOpen,
  )

  const popoverGeo = useAnchorGeometry(triggerRef, visible && open, POPOVER_WIDTH, [panelWidth, state.phase, state.progress?.percent])
  const remindGeo = useAnchorGeometry(triggerRef, showPacedReminder, REMIND_WIDTH, [panelWidth, state.latestVersion])

  const notesBlocks = useMemo(() => parseReleaseNotesBlocks(state.releaseNotes), [state.releaseNotes])

  const debCurlCmd = useMemo(() => {
    const quoted = quotePosixShellUrl(state.downloadUrl)
    return quoted ? `curl -fsSL ${quoted} -o /tmp/AnywhereAI.deb && sudo dpkg -i /tmp/AnywhereAI.deb` : null
  }, [state.downloadUrl])

  const onCopyDebCommand = useCallback(async () => {
    if (!debCurlCmd) return
    const ok = await copyText(debCurlCmd)
    if (ok) toast(t('update.action.copiedCmd'), { tone: 'ok' })
  }, [debCurlCmd, toast, t])

  if (!visible) return null

  const plat = nativePlatform()
  const webHot = state.webHotUpdate || null
  const hotAvailable = Boolean(webHot?.available)
  const hotBusy = webHot?.phase === 'downloading' || webHot?.phase === 'verifying' || webHot?.phase === 'applying'
  const hotError = webHot?.phase === 'error' ? webHot.error : null
  const nativeHasNewer = Boolean(state.latestVersion && isNewerVersion(state.latestVersion, state.currentVersion))
  const hotOnlyUpdate = hotAvailable && !nativeHasNewer
  const displayFromVersion = hotOnlyUpdate && webHot?.activeWebVersion ? webHot.activeWebVersion : state.currentVersion
  const displayTargetVersion = (hotOnlyUpdate ? webHot?.availableVersion : state.latestVersion) ?? webHot?.availableVersion ?? state.currentVersion
  const isReady = state.phase === 'downloaded'
  const isDownloading = state.phase === 'downloading'
  const isVerifying = state.phase === 'verifying'
  const isInstalling = state.phase === 'installing'
  const isError = state.phase === 'error'
  const isWindowsInstaller = state.installKind === 'installer'
  const isAndroidApk = state.installKind === 'apk'

  let pillLabel = t(phone ? 'update.pill.availableShort' : 'update.pill.available')
  if (isDownloading) pillLabel = t('update.pill.downloading', { pct: state.progress?.percent ?? 0 })
  else if (hotBusy && webHot?.phase === 'downloading') pillLabel = t('update.pill.downloading', { pct: webHot.progress?.percent ?? 0 })
  else if (isVerifying || webHot?.phase === 'verifying') pillLabel = t('update.pill.verifying')
  else if (isInstalling || webHot?.phase === 'applying') pillLabel = t('update.pill.installing')
  else if (isReady) pillLabel = t(waitForIdle ? 'update.pill.waitingIdle' : 'update.pill.ready')
  else if (isError) pillLabel = t('update.pill.error')

  const strategyLabel = hotAvailable && !state.canInstallInApp
    ? t('update.pop.strategy.hotReload')
    : state.canInstallInApp
      ? t('update.pop.strategy.inApp')
      : plat === 'ios'
        ? t('update.pop.strategy.testflight')
        : t('update.pop.strategy.remind')

  const downloadActionLabel = plat === 'ios'
    ? t('update.action.openTestFlight')
    : plat === 'android'
      ? t('update.action.downloadApk')
      : t('update.action.openDownload')

  const readyActionLabel = isWindowsInstaller
    ? t('update.action.launchInstaller')
    : isAndroidApk
      ? t('update.action.installApk')
      : t('update.action.restartNow')

  const unavailableReasonKey = state.inAppUnavailableReason
    ? `update.reason.${state.inAppUnavailableReason}`
    : (plat === 'ios' ? 'update.reason.ios' : plat === 'android' ? 'update.reason.android' : plat === 'web' ? 'update.reason.web' : '')
  const unavailableReasonText = unavailableReasonKey ? t(unavailableReasonKey) : ''
  const hasUnavailableReason = Boolean(unavailableReasonText && unavailableReasonText !== unavailableReasonKey)

  const errKey = state.error?.code ? `update.err.${state.error.code}` : 'update.err.generic'
  const errTranslated = t(errKey)
  const errDisplay = errTranslated === errKey ? t('update.err.generic') : errTranslated

  const hotErrKey = hotError?.code ? `update.err.${hotError.code}` : 'update.err.generic'
  const hotErrTranslated = t(hotErrKey)
  const hotErrDisplay = hotErrTranslated === hotErrKey ? t('update.err.generic') : hotErrTranslated

  const publishedDate = formatPublishedDate(state.publishedAt)

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={cx(
          'strip-action strip-update no-drag',
          isReady && 'is-ready',
          isError && 'is-error',
          open && 'is-open',
        )}
        onClick={() => setOpen((v) => !v)}
        aria-label={t('update.pill.aria', { version: displayTargetVersion })}
        title={t('update.pill.aria', { version: displayTargetVersion })}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="topbar-update-pill"
        data-phase={state.phase}
        data-version={displayTargetVersion}
      >
        <span className="strip-update-ic" aria-hidden>
          {isReady ? <RotateCcw size={12} strokeWidth={2} /> : isDownloading || isVerifying || hotBusy ? <Download size={12} strokeWidth={2} /> : <ArrowUpCircle size={13} strokeWidth={1.9} />}
        </span>
        <span>{pillLabel}</span>
      </button>

      {/* Non-intrusive paced reminder banner for remind-only platforms (Linux .deb, Windows unsigned, iOS, Android) */}
      {showPacedReminder && remindGeo && createPortal(
        <div
          className="aa-upd-remind"
          role="status"
          aria-live="polite"
          data-testid="update-paced-reminder"
          style={{
            top: `${remindGeo.top}px`,
            left: `${remindGeo.left}px`,
            width: `${remindGeo.width}px`,
            '--aa-upd-arrow-x': `${remindGeo.arrowLeft}px`,
          } as CSSProperties}
        >
          <span className="aa-upd-caret" aria-hidden />
          <div className="aa-upd-remind-head">
            <ArrowUpCircle size={15} strokeWidth={1.9} aria-hidden />
            <span className="aa-upd-remind-title">{t('update.remind.bannerTitle', { version: state.latestVersion ?? '' })}</span>
            <button
              type="button"
              className="aa-upd-close"
              aria-label={t('update.action.later')}
              onClick={() => dismissBannerForSession()}
            >
              <X size={13} strokeWidth={1.9} aria-hidden />
            </button>
          </div>
          <div className="aa-upd-remind-sub">
            {t('update.remind.bannerSub', { current: state.currentVersion })}
          </div>
          <div className="aa-upd-remind-actions">
            <Button size="sm" variant="primary" icon={ExternalLink} onClick={() => openUpdateDownload(false)}>
              {downloadActionLabel}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
              {t('update.remind.viewDetails')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void dismissUpdateReminder('later')}>
              {t('update.action.snoozeDay')}
            </Button>
          </div>
        </div>,
        document.body,
      )}

      {/* Full Update Popover: version delta, release notes, download progress, handoff checks & actions */}
      {open && popoverGeo && createPortal(
        <div
          ref={popoverRef}
          className="aa-upd-popover"
          role="dialog"
          aria-label={t('update.pop.title')}
          data-testid="topbar-update-popover"
          style={{
            top: `${popoverGeo.top}px`,
            left: `${popoverGeo.left}px`,
            width: `${popoverGeo.width}px`,
            '--aa-upd-arrow-x': `${popoverGeo.arrowLeft}px`,
          } as CSSProperties}
        >
          <span className="aa-upd-caret" aria-hidden />

          <div className="aa-upd-head">
            <div className="aa-upd-head-copy">
              <div className="aa-upd-title-row">
                <h3 className="aa-upd-title">
                  {t(isInstalling ? 'update.pop.installingTitle' : isReady ? 'update.pop.readyTitle' : 'update.pop.title')}
                </h3>
                <Pill tone={isReady ? 'ok' : 'accent'}>{strategyLabel}</Pill>
              </div>
              <div className="aa-upd-meta-row">
                <span className="aa-upd-ver">
                  {t('update.pop.versionArrow', { from: displayFromVersion, to: displayTargetVersion })}
                </span>
                {publishedDate && <span>· {t('update.pop.publishedAt', { date: publishedDate })}</span>}
                {!hotOnlyUpdate && state.downloadSize > 0 && <span>· {formatBytes(state.downloadSize)}</span>}
                {hotOnlyUpdate && (webHot?.downloadSize || 0) > 0 && <span>· {formatBytes(webHot?.downloadSize || 0)}</span>}
              </div>
            </div>
            <button
              type="button"
              className="aa-upd-close"
              aria-label={t('common.close')}
              onClick={() => setOpen(false)}
            >
              <X size={14} strokeWidth={1.9} aria-hidden />
            </button>
          </div>

          <div className="aa-upd-body">
            {/* Release notes */}
            <div className="aa-upd-notes-label">{t('update.pop.notesHeading')}</div>
            <div className="aa-upd-notes" data-testid="update-release-notes">
              {renderReleaseNotes(notesBlocks, t('update.pop.notesEmpty'))}
            </div>

            {/* Download / Verify / Install progress */}
            {(isDownloading || isVerifying || isInstalling) && (
              <div className="aa-upd-progress-card" data-testid="update-progress-card">
                <div className="aa-upd-progress-top">
                  <span>
                    {isDownloading
                      ? t('update.progress.downloading', { version: state.latestVersion ?? '', pct: state.progress?.percent ?? 0 })
                      : isVerifying
                        ? t('update.progress.verifying')
                        : t('update.progress.installing', { version: state.latestVersion ?? '' })}
                  </span>
                  {isDownloading && state.progress && state.progress.bytesPerSecond > 0 && (
                    <span>{formatSpeed(state.progress.bytesPerSecond)}</span>
                  )}
                </div>
                <div className="aa-upd-bar-track" role="progressbar" aria-valuenow={state.progress?.percent ?? 0} aria-valuemin={0} aria-valuemax={100}>
                  <div
                    className={cx('aa-upd-bar-fill', (isVerifying || isInstalling) && 'is-indeterminate')}
                    style={isDownloading ? { width: `${Math.max(3, state.progress?.percent ?? 0)}%` } : undefined}
                  />
                </div>
                {isDownloading && state.progress && state.progress.totalBytes > 0 && (
                  <div className="aa-upd-progress-top">
                    <span>
                      {t('update.progress.detail', {
                        received: formatBytes(state.progress.receivedBytes),
                        total: formatBytes(state.progress.totalBytes),
                      })}
                    </span>
                    {state.progress.source && <span>{t('update.progress.via', { source: state.progress.source })}</span>}
                  </div>
                )}
              </div>
            )}

            {/* Lightweight Web UI Hot-Update fast-path (when compatible with running native shell) */}
            {hotAvailable && !hotBusy && !isDownloading && !isVerifying && !isInstalling && !isReady && (
              <div className="aa-upd-callout is-safe" data-testid="update-hot-reload-banner">
                <Sparkles size={15} className="aa-upd-callout-ic" aria-hidden />
                <div className="stack gap-2" style={{ flex: 1 }}>
                  <span>
                    {t('update.hot.banner', {
                      version: webHot?.availableVersion ?? state.latestVersion ?? '',
                      size: formatBytes(webHot?.downloadSize || 0),
                    })}
                  </span>
                  <div>
                    <Button
                      size="sm"
                      variant="primary"
                      icon={Sparkles}
                      data-testid="update-hot-reload-btn"
                      onClick={() => void applyWebHotUpdate()}
                    >
                      {t('update.action.hotReload', { size: formatBytes(webHot?.downloadSize || 0) })}
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {hotBusy && webHot && (
              <div className="aa-upd-progress-card" data-testid="update-hot-progress-card">
                <div className="aa-upd-progress-top">
                  <span>
                    {webHot.phase === 'downloading'
                      ? t('update.progress.downloading', { version: webHot.availableVersion ?? '', pct: webHot.progress?.percent ?? 0 })
                      : webHot.phase === 'verifying'
                        ? t('update.progress.verifying')
                        : t('update.hot.applying')}
                  </span>
                  {webHot.phase === 'downloading' && webHot.progress && webHot.progress.bytesPerSecond > 0 && (
                    <span>{formatSpeed(webHot.progress.bytesPerSecond)}</span>
                  )}
                </div>
                <div className="aa-upd-bar-track" role="progressbar" aria-valuenow={webHot.progress?.percent ?? 0} aria-valuemin={0} aria-valuemax={100}>
                  <div
                    className={cx('aa-upd-bar-fill', webHot.phase !== 'downloading' && 'is-indeterminate')}
                    style={webHot.phase === 'downloading' ? { width: `${Math.max(3, webHot.progress?.percent ?? 0)}%` } : undefined}
                  />
                </div>
              </div>
            )}

            {webHot?.phase === 'rolled-back' && (
              <div className="aa-upd-callout is-warn">
                <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                <span>{t('update.hot.rolledBack')}</span>
              </div>
            )}

            {hotError && (
              <div className="aa-upd-callout is-err" role="alert" data-testid="update-hot-error-banner">
                <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                <div className="stack gap-1">
                  <span>{hotErrDisplay}</span>
                  {hotError.detail && (
                    <span style={{ opacity: 0.8, wordBreak: 'break-word' }}>{hotError.detail}</span>
                  )}
                </div>
              </div>
            )}

            {/* Pre-restart handoff checks when update is downloaded & verified */}
            {isReady && (
              <>
                {isAndroidApk && state.needsInstallPermission ? (
                  <div className="aa-upd-callout is-warn" data-testid="update-android-perm-callout">
                    <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                    <span>{t('update.android.needPerm')}</span>
                  </div>
                ) : (
                  <div className="aa-upd-callout is-safe">
                    <ShieldCheck size={15} className="aa-upd-callout-ic" aria-hidden />
                    <span>{t('update.handoff.safe')}</span>
                  </div>
                )}
                {!isAndroidApk && activeTaskCount > 0 && (
                  <div className="aa-upd-callout is-warn" data-testid="update-active-tasks-warn">
                    <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                    <span>
                      {waitForIdle
                        ? t('update.handoff.waitingIdleBanner', { n: activeTaskCount })
                        : t('update.handoff.activeTasksWarn', { n: activeTaskCount })}
                    </span>
                  </div>
                )}
              </>
            )}

            {/* Remind-only explanation & optional .deb helper */}
            {!state.canInstallInApp && !hotOnlyUpdate && !isError && hasUnavailableReason && (
              <div className="aa-upd-callout">
                <CheckCircle2 size={14} className="aa-upd-callout-ic" aria-hidden />
                <span>{unavailableReasonText}</span>
              </div>
            )}

            {!state.canInstallInApp && !hotOnlyUpdate && state.platformKey === 'linux-x64-deb' && debCurlCmd && (
              <div className="aa-upd-cmd-row">
                <code>{debCurlCmd}</code>
                <Button size="sm" variant="ghost" icon={Copy} onClick={() => void onCopyDebCommand()}>
                  {t('common.copy')}
                </Button>
              </div>
            )}

            {/* Error state with clear cause + recovery path */}
            {isError && (
              <div className="aa-upd-callout is-err" role="alert" data-testid="update-error-banner">
                <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                <div className="stack gap-1">
                  <span>{errDisplay}</span>
                  {state.error?.detail && (
                    <span style={{ opacity: 0.8, wordBreak: 'break-word' }}>{state.error.detail}</span>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Footer actions */}
          <div className="aa-upd-foot">
            <div className="aa-upd-foot-links">
              <Button size="sm" variant="ghost" onClick={() => openUpdateDownload(true)}>
                {t('update.action.openReleases')}
              </Button>
              {!isDownloading && !isVerifying && !isInstalling && !isReady && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void dismissUpdateReminder('skip')
                    setOpen(false)
                  }}
                >
                  {t('update.action.skipVersion')}
                </Button>
              )}
            </div>

            <div className="aa-upd-foot-actions">
              {hotBusy && webHot?.phase === 'downloading' && (
                <Button size="sm" variant="secondary" onClick={() => void cancelWebHotUpdate()}>
                  {t('update.action.cancel')}
                </Button>
              )}

              {isDownloading && (
                <Button size="sm" variant="secondary" onClick={() => void cancelAppUpdateDownload()}>
                  {t('update.action.cancel')}
                </Button>
              )}

              {isReady && isAndroidApk && state.needsInstallPermission && (
                <Button
                  size="sm"
                  variant="primary"
                  icon={ExternalLink}
                  data-testid="update-android-perm-btn"
                  onClick={() => void openAndroidInstallPermission()}
                >
                  {t('update.action.grantInstallPerm')}
                </Button>
              )}

              {isReady && !isAndroidApk && activeTaskCount > 0 && !waitForIdle && (
                <>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={Clock}
                    data-testid="update-wait-idle-btn"
                    onClick={() => setInstallWhenIdle(true)}
                  >
                    {t('update.action.waitAndRestart')}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    icon={RotateCcw}
                    data-testid="update-install-restart-btn"
                    onClick={() => void installAndRestartUpdate()}
                  >
                    {t('update.action.restartForce')}
                  </Button>
                </>
              )}

              {isReady && !isAndroidApk && activeTaskCount > 0 && waitForIdle && (
                <Button size="sm" variant="secondary" onClick={() => setInstallWhenIdle(false)}>
                  {t('update.action.cancelWait')}
                </Button>
              )}

              {isReady && ((isAndroidApk && !state.needsInstallPermission) || (!isAndroidApk && activeTaskCount === 0)) && (
                <Button
                  size="sm"
                  variant="primary"
                  icon={RotateCcw}
                  data-testid="update-install-restart-btn"
                  onClick={() => void installAndRestartUpdate()}
                >
                  {readyActionLabel}
                </Button>
              )}

              {state.canInstallInApp && !hotBusy && (state.phase === 'available' || isError) && (
                <>
                  {!isError && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        void dismissUpdateReminder('later')
                        setOpen(false)
                      }}
                    >
                      {t('update.action.later')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="primary"
                    icon={isError ? RefreshCw : Download}
                    data-testid="update-download-btn"
                    onClick={() => void downloadAppUpdate()}
                  >
                    {t(isError ? 'update.action.retry' : 'update.action.downloadInstall')}
                  </Button>
                </>
              )}

              {!state.canInstallInApp && !hotOnlyUpdate && !hotBusy && !isDownloading && !isVerifying && !isInstalling && (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      void dismissUpdateReminder('later')
                      setOpen(false)
                    }}
                  >
                    {t('update.action.snoozeDay')}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    icon={ExternalLink}
                    data-testid="update-open-download-btn"
                    onClick={() => openUpdateDownload(false)}
                  >
                    {downloadActionLabel}
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}
