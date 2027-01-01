/**
 * Runtime Circuit Breaker alert capsule (Scheme D · Soft Amber Protective Capsule)
 * for Bot sessions (composer-docked), Settings > Agents / DailyDigest, and BotExecutorModal (inline compact).
 * Shown whenever a Bot's non-DSH executor loses mandatory capabilities at runtime.
 * Enforces Batch 3 Rule #5: explicit circuit-open state + lossless fallback to server default (`dsh-builtin`).
 */
import { useEffect, useId, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react'
import { cx, isImeEvent } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { errText } from '../live/errors'
import {
  buildCircuitBreakerDiagnosticsText,
  executorEngineDisplayName,
  fallbackBotToDefault,
  formatBreakerTriggeredTime,
  isBotCircuitOpen,
  parseCircuitBreakerDiagnostics,
  resetBotCircuitBreaker,
  type BotRegistryRecordView,
} from '../../lib/api/botExecutors'
import './bot-executors.css'

function ShieldPauseIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <line x1="10" y1="9.5" x2="10" y2="14.5" />
      <line x1="14" y1="9.5" x2="14" y2="14.5" />
    </svg>
  )
}

async function copyTextSafely(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to execCommand fallback for restricted WebViews / iframes.
  }
  try {
    if (typeof document !== 'undefined') {
      const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
      const ta = document.createElement('textarea')
      ta.value = text
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.top = '0'
      ta.style.left = '0'
      ta.style.opacity = '0'
      ta.style.pointerEvents = 'none'
      document.body.appendChild(ta)
      ta.focus({ preventScroll: true })
      ta.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(ta)
      prevFocus?.focus({ preventScroll: true })
      return ok
    }
  } catch {
    return false
  }
  return false
}

export function BotCircuitBreakerBanner({
  bot,
  compact = false,
  placement,
  onFallbackDone,
  onOpenExecutors,
}: {
  bot: BotRegistryRecordView | null | undefined
  compact?: boolean
  /** `'dock'` floats above the chat composer with upward-expanding diagnostics; `'inline'` embeds cleanly inside Settings / Modals. */
  placement?: 'dock' | 'inline'
  onFallbackDone?: (updated: BotRegistryRecordView) => void
  onOpenExecutors?: () => void
}) {
  const t = useT()
  const { toast } = useStore()
  const drawerId = useId()
  const confirmId = useId()
  const [busyAction, setBusyAction] = useState<'reset' | 'fallback' | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [confirmFallback, setConfirmFallback] = useState(false)
  const [retryError, setRetryError] = useState<string | null>(null)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const bannerRef = useRef<HTMLDivElement | null>(null)
  const fallbackBtnRef = useRef<HTMLButtonElement | null>(null)
  const copyTimerRef = useRef<number | null>(null)
  const busyRef = useRef<'reset' | 'fallback' | null>(null)
  const mountedRef = useRef(true)
  const actionGenRef = useRef(0)

  const botId = bot?.id
  const triggeredAt = bot?.circuitBreaker?.triggeredAt
  const activeKey = `${botId ?? ''}:${triggeredAt ?? ''}`
  const activeKeyRef = useRef(activeKey)
  activeKeyRef.current = activeKey

  const clearCopyTimer = () => {
    if (copyTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
  }

  useEffect(() => {
    actionGenRef.current += 1
    busyRef.current = null
    clearCopyTimer()
    setBusyAction(null)
    setDetailsOpen(false)
    setConfirmFallback(false)
    setRetryError(null)
    setCopyState('idle')
  }, [botId, triggeredAt])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearCopyTimer()
    }
  }, [])

  // Capture-phase Escape cancels ONLY the inline confirm bar without dismissing an outer Overlay modal
  // or triggering Chat's global Escape-to-stop-generation shortcut.
  useEffect(() => {
    if (!confirmFallback || typeof document === 'undefined') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isImeEvent(e)) return
      const bannerEl = bannerRef.current
      if (!bannerEl) return
      const hostDialog = bannerEl.closest('[role="dialog"], [role="alertdialog"]')
      const topOverlays = Array.from(
        document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .ctx-menu, .cmdk-panel'),
      )
      if (hostDialog) {
        const lastOverlay = topOverlays[topOverlays.length - 1]
        if (lastOverlay && lastOverlay !== hostDialog && !hostDialog.contains(lastOverlay)) return
      } else if (topOverlays.length > 0) {
        return
      }
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      setConfirmFallback(false)
      fallbackBtnRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [confirmFallback])

  if (!bot || !isBotCircuitOpen(bot)) return null

  const effectivePlacement = placement ?? (compact ? 'inline' : 'dock')
  const isDock = effectivePlacement === 'dock'
  const breaker = bot.circuitBreaker
  const diag = parseCircuitBreakerDiagnostics({ breaker })
  const missingToolCount = diag.missingTools.length + diag.missingMemoryTools.length

  const causeLabel = diag.cause === 'token_revoked'
    ? t('settings.botExec.breaker.cause.tokenRevoked')
    : diag.cause === 'auth_expired'
      ? t('settings.botExec.breaker.cause.authExpired')
      : diag.cause === 'device_offline'
        ? t('settings.botExec.breaker.cause.deviceOffline')
        : diag.cause === 'runtime_exited'
          ? t('settings.botExec.breaker.cause.runtimeExited')
          : diag.cause === 'mcp_error'
            ? t('settings.botExec.breaker.cause.mcpError')
            : diag.cause === 'missing_tools'
              ? t('settings.botExec.breaker.cause.missingTools')
              : t('settings.botExec.breaker.cause.generic')

  const headline = diag.cause === 'token_revoked'
    ? t('settings.botExec.breaker.tokenRevokedHeadline')
    : diag.cause === 'auth_expired'
      ? t('settings.botExec.breaker.authExpiredHeadline')
      : diag.cause === 'device_offline'
        ? t('settings.botExec.breaker.deviceOfflineHeadline')
        : diag.cause === 'runtime_exited'
          ? t('settings.botExec.breaker.runtimeExitedHeadline')
          : diag.cause === 'mcp_error'
            ? t('settings.botExec.breaker.mcpErrorHeadline')
            : diag.cause === 'missing_tools'
              ? t('settings.botExec.breaker.missingToolsHeadline', { n: missingToolCount })
              : (diag.plainReason || t('settings.botExec.breaker.defaultReason'))

  const codeDisplay = breaker?.code ?? 'E_BOT_CIRCUIT_OPEN'
  const executorDisplay = executorEngineDisplayName(bot.executorEngine, bot.executorKind)
  const triggeredDisplay = formatBreakerTriggeredTime(breaker?.triggeredAt)
  const fallbackAllowed = breaker?.fallbackAvailable !== false

  const handleReset = async () => {
    if (busyRef.current) return
    const reqGen = ++actionGenRef.current
    const targetBotId = bot.id
    const targetBotName = bot.name
    busyRef.current = 'reset'
    setConfirmFallback(false)
    setRetryError(null)
    setBusyAction('reset')
    try {
      const res = await resetBotCircuitBreaker(targetBotId)
      toast(t('settings.botExec.breaker.resetDone', { name: targetBotName }), { tone: 'ok' })
      onFallbackDone?.(res.bot)
    } catch (err) {
      const msg = isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK')
      if (mountedRef.current && actionGenRef.current === reqGen) {
        setRetryError(msg)
      }
      toast(msg, { tone: 'danger' })
    } finally {
      if (mountedRef.current && actionGenRef.current === reqGen) {
        busyRef.current = null
        setBusyAction(null)
      }
    }
  }

  const handleFallbackConfirmed = async () => {
    if (busyRef.current) return
    const reqGen = ++actionGenRef.current
    const targetBotId = bot.id
    const targetBotName = bot.name
    busyRef.current = 'fallback'
    setConfirmFallback(false)
    setRetryError(null)
    setBusyAction('fallback')
    try {
      const res = await fallbackBotToDefault(targetBotId, 'user_one_click_circuit_breaker_fallback')
      toast(t('settings.botExec.fallback.done', { name: targetBotName }), { tone: 'ok' })
      onFallbackDone?.(res.bot)
    } catch (err) {
      const msg = isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK')
      if (mountedRef.current && actionGenRef.current === reqGen) {
        setRetryError(msg)
      }
      toast(msg, { tone: 'danger' })
    } finally {
      if (mountedRef.current && actionGenRef.current === reqGen) {
        busyRef.current = null
        setBusyAction(null)
      }
    }
  }

  const handleCopyDiagnostics = async () => {
    const reqKey = activeKeyRef.current
    const payload = buildCircuitBreakerDiagnosticsText({ bot, breaker, diag, headline })
    const ok = await copyTextSafely(payload)
    if (!mountedRef.current || activeKeyRef.current !== reqKey) return
    clearCopyTimer()
    if (ok) {
      setCopyState('copied')
      if (typeof window !== 'undefined') {
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null
          if (mountedRef.current && activeKeyRef.current === reqKey) {
            setCopyState('idle')
          }
        }, 1800)
      }
    } else {
      setCopyState('failed')
      toast(t('settings.botExec.breaker.copyFailed'), { tone: 'danger' })
      if (typeof window !== 'undefined') {
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null
          if (mountedRef.current && activeKeyRef.current === reqKey) {
            setCopyState('idle')
          }
        }, 2600)
      }
    }
  }

  const codeFullValue = breaker?.causeCode ? `${codeDisplay} · ${breaker.causeCode}` : codeDisplay
  const diagnosticsDrawer = detailsOpen ? (
    <div
      id={drawerId}
      className={cx('bot-breaker-drawer', isDock ? 'is-above' : 'is-below')}
      data-testid="bot-circuit-breaker-issues"
    >
      <div className="bot-breaker-drawer-scroll">
        <div className="bot-breaker-diag-grid">
          <div className="bot-breaker-diag-kv">
            <span className="bot-breaker-diag-k">{t('settings.botExec.breaker.metaCode')}</span>
            <code className="bot-breaker-diag-v" title={codeFullValue}>{codeFullValue}</code>
          </div>
          {breaker?.receiptId && (
            <div className="bot-breaker-diag-kv">
              <span className="bot-breaker-diag-k">{t('settings.botExec.breaker.metaReceipt')}</span>
              <code className="bot-breaker-diag-v" title={breaker.receiptId}>{breaker.receiptId}</code>
            </div>
          )}
          <div className="bot-breaker-diag-kv">
            <span className="bot-breaker-diag-k">{t('settings.botExec.breaker.metaExecutor')}</span>
            <code className="bot-breaker-diag-v" title={executorDisplay}>{executorDisplay}</code>
          </div>
          {triggeredDisplay && (
            <div className="bot-breaker-diag-kv">
              <span className="bot-breaker-diag-k">{t('settings.botExec.breaker.metaTime')}</span>
              <code className="bot-breaker-diag-v" title={triggeredDisplay}>{triggeredDisplay}</code>
            </div>
          )}
        </div>

        {diag.mcpServerErrors.length > 0 && (
          <div className="bot-breaker-detail-sec">
            <span className="bot-breaker-detail-label">{t('settings.botExec.breaker.mcpErrorsLabel')}</span>
            <ul className="bot-breaker-issues">
              {diag.mcpServerErrors.map((errItem) => (
                <li key={errItem}>{errItem}</li>
              ))}
            </ul>
          </div>
        )}

        {diag.missingTools.length > 0 && (
          <div className="bot-breaker-detail-sec">
            <span className="bot-breaker-detail-label">
              {t('settings.botExec.breaker.missingToolsLabel', { n: diag.missingTools.length })}
            </span>
            <div className="bot-breaker-chip-list">
              {diag.missingTools.map((toolName) => (
                <code key={toolName} className="bot-breaker-chip">{toolName}</code>
              ))}
            </div>
          </div>
        )}

        {diag.missingMemoryTools.length > 0 && (
          <div className="bot-breaker-detail-sec">
            <span className="bot-breaker-detail-label">
              {t('settings.botExec.breaker.missingMemToolsLabel', { n: diag.missingMemoryTools.length })}
            </span>
            <div className="bot-breaker-chip-list">
              {diag.missingMemoryTools.map((toolName) => (
                <code key={toolName} className="bot-breaker-chip">{toolName}</code>
              ))}
            </div>
          </div>
        )}

        {diag.unauthorizedExtraTools.length > 0 && (
          <div className="bot-breaker-detail-sec">
            <span className="bot-breaker-detail-label">
              {t('settings.botExec.breaker.extraToolsLabel', { n: diag.unauthorizedExtraTools.length })}
            </span>
            <div className="bot-breaker-chip-list">
              {diag.unauthorizedExtraTools.map((toolName) => (
                <code key={toolName} className="bot-breaker-chip">{toolName}</code>
              ))}
            </div>
          </div>
        )}

        {diag.missingSections.length > 0 && (
          <div className="bot-breaker-detail-sec">
            <span className="bot-breaker-detail-label">
              {t('settings.botExec.breaker.missingSectionsLabel', { n: diag.missingSections.length })}
            </span>
            <div className="bot-breaker-chip-list">
              {diag.missingSections.map((secName) => (
                <code key={secName} className="bot-breaker-chip">{secName}</code>
              ))}
            </div>
          </div>
        )}

        {diag.rawDetail && (
          <div className="bot-breaker-detail-sec">
            <span className="bot-breaker-detail-label">{t('settings.botExec.breaker.rawLabel')}</span>
            <pre className="bot-breaker-raw">{diag.rawDetail}</pre>
          </div>
        )}
      </div>

      <div className="bot-breaker-diag-foot">
        <span className="bot-breaker-diag-note">{t('settings.botExec.breaker.sanitizedNote')}</span>
        <button
          type="button"
          className={cx(
            'bot-breaker-copy-btn',
            copyState === 'copied' && 'is-copied',
            copyState === 'failed' && 'is-failed',
          )}
          data-testid="bot-circuit-copy-btn"
          onClick={() => void handleCopyDiagnostics()}
        >
          {copyState === 'copied'
            ? <Check size={12} aria-hidden />
            : copyState === 'failed'
              ? <AlertCircle size={12} aria-hidden />
              : <Copy size={12} aria-hidden />}
          <span>
            {copyState === 'copied'
              ? t('settings.botExec.breaker.copied')
              : copyState === 'failed'
                ? t('settings.botExec.breaker.copyFailedBtn')
                : t('settings.botExec.breaker.copyBtn')}
          </span>
        </button>
      </div>
    </div>
  ) : null

  return (
    <div
      ref={bannerRef}
      className={cx('bot-breaker-banner', isDock ? 'is-dock' : 'is-inline', compact && 'is-compact')}
      role="alert"
      data-testid="bot-circuit-breaker-banner"
      data-placement={effectivePlacement}
      data-bot-id={bot.id}
    >
      {isDock && diagnosticsDrawer}

      <div className="bot-breaker-main">
        <div className="bot-breaker-head">
          <div className="bot-breaker-head-left">
            <span className="bot-breaker-shield" aria-hidden="true">
              <ShieldPauseIcon />
            </span>
            <div className="bot-breaker-copy">
              <div className="bot-breaker-title-row">
                <span className="bot-breaker-title">{t('settings.botExec.breaker.title', { name: bot.name })}</span>
                <span className="bot-breaker-cause">· {causeLabel}</span>
              </div>
              <div className="bot-breaker-body" data-testid="bot-circuit-breaker-headline">
                {headline}
              </div>
            </div>
          </div>

          {onOpenExecutors && (
            <button
              type="button"
              className="bot-breaker-icon-btn"
              data-testid="bot-circuit-executors-btn"
              aria-label={t('settings.botExec.openDetails')}
              title={t('settings.botExec.openDetails')}
              onClick={onOpenExecutors}
            >
              <SlidersHorizontal size={14} aria-hidden />
            </button>
          )}
        </div>

        {retryError && (
          <div className="bot-breaker-inline-err" role="status" data-testid="bot-circuit-inline-error">
            <AlertCircle size={13} aria-hidden />
            <span>{retryError}</span>
          </div>
        )}

        {confirmFallback && (
          <div
            id={confirmId}
            className="bot-breaker-confirm"
            role="region"
            aria-label={t('settings.botExec.fallback.confirmAria')}
            data-testid="bot-circuit-fallback-confirm"
          >
            <div className="bot-breaker-confirm-copy">
              <CheckCircle2 size={14} aria-hidden />
              <span>{t('settings.botExec.fallback.confirmCopy')}</span>
            </div>
            <div className="bot-breaker-confirm-btns">
              <button
                type="button"
                className="bot-breaker-confirm-ok"
                data-testid="bot-circuit-fallback-confirm-btn"
                disabled={busyAction !== null}
                onClick={() => void handleFallbackConfirmed()}
              >
                {t('settings.botExec.fallback.confirmBtn')}
              </button>
              <button
                type="button"
                className="bot-breaker-confirm-cancel"
                data-testid="bot-circuit-fallback-cancel-btn"
                disabled={busyAction !== null}
                onClick={() => {
                  setConfirmFallback(false)
                  fallbackBtnRef.current?.focus({ preventScroll: true })
                }}
              >
                {t('common.cancel')}
              </button>
            </div>
          </div>
        )}

        <div className="bot-breaker-actions">
          <div className="bot-breaker-acts-left">
            <button
              type="button"
              className="bot-breaker-btn-primary"
              disabled={busyAction !== null}
              data-testid="bot-circuit-reset-btn"
              onClick={() => void handleReset()}
            >
              <RefreshCw size={13} className={cx(busyAction === 'reset' && 'bot-breaker-spin')} aria-hidden />
              <span>{busyAction === 'reset' ? t('settings.botExec.breaker.resetBusy') : t('settings.botExec.breaker.resetBtn')}</span>
            </button>

            {fallbackAllowed && (
              <button
                ref={fallbackBtnRef}
                type="button"
                className={cx('bot-breaker-btn-secondary', confirmFallback && 'is-active')}
                disabled={busyAction !== null}
                aria-expanded={confirmFallback}
                aria-controls={confirmFallback ? confirmId : undefined}
                data-testid="bot-circuit-fallback-btn"
                onClick={() => {
                  setRetryError(null)
                  setConfirmFallback((v) => !v)
                }}
              >
                <RotateCcw size={13} className={cx(busyAction === 'fallback' && 'bot-breaker-spin')} aria-hidden />
                <span>{busyAction === 'fallback' ? t('settings.botExec.fallback.busy') : t('settings.botExec.fallback.btn')}</span>
              </button>
            )}
          </div>

          <button
            type="button"
            className={cx('bot-breaker-diag-toggle', detailsOpen && 'is-open')}
            data-testid="bot-circuit-breaker-details"
            aria-expanded={detailsOpen}
            aria-controls={drawerId}
            onClick={() => setDetailsOpen((v) => !v)}
          >
            <span>{detailsOpen ? t('settings.botExec.breaker.detailsHide') : t('settings.botExec.breaker.detailsToggle')}</span>
            {isDock
              ? (detailsOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronUp size={13} aria-hidden />)
              : (detailsOpen ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />)}
          </button>
        </div>
      </div>

      {!isDock && diagnosticsDrawer}
    </div>
  )
}
