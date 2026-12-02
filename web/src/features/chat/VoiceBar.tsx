/**
 * Inline composer voice activity strip (DSH `VoiceInput` + `Waveform` inspired).
 * Renders only while voice input is active (`requesting`, `recording`, `transcribing`, `feedback`),
 * keeping idle composer geometry untouched on both desktop and 390px mobile.
 */
import { useEffect, useRef, useState } from 'react'
import { Download, SlidersHorizontal, Square } from 'lucide-react'
import { Check, Mic, X } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'
import {
  formatVoiceElapsed,
  type VoicePhase,
  type VoicePrepareProgress,
  type VoiceSessionController,
} from './voiceInput'

function VoiceWaveform({ controller, label, compact }: {
  controller?: VoiceSessionController
  label: string
  compact?: boolean
}) {
  const svgRef = useRef<SVGSVGElement>(null)
  const metered = Boolean(controller?.hasMeter())
  const barCount = compact ? 22 : 44

  useEffect(() => {
    if (!metered || !controller || !svgRef.current) return
    const lines = Array.from(svgRef.current.querySelectorAll('line'))
      .reverse()
      .map((el) => ({ el, level: 0 }))
    let frame = 0
    let last = -Infinity
    const draw = (now: number) => {
      if (now - last >= 55) {
        last = now
        let next = controller.amplitude()
        for (const bar of lines) {
          const prev = bar.level
          bar.level = next
          next = prev
          const half = 1.5 + Math.min(1, bar.level * 1.35) * 10.5
          bar.el.setAttribute('y1', String(14 - half))
          bar.el.setAttribute('y2', String(14 + half))
        }
      }
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(frame)
  }, [controller, metered, barCount])

  if (!metered) {
    return (
      <span className="cx-voice-eq" role="img" aria-label={label}>
        <i /><i /><i /><i /><i />
      </span>
    )
  }

  const width = barCount * 6
  return (
    <svg
      ref={svgRef}
      className="cx-voice-wave"
      viewBox={`0 0 ${width} 28`}
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
    >
      {Array.from({ length: barCount }, (_, i) => (
        <line
          key={i}
          x1={i * 6 + 3}
          x2={i * 6 + 3}
          y1="12.5"
          y2="15.5"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          opacity={0.3 + (i / barCount) * 0.7}
        />
      ))}
    </svg>
  )
}

export function VoiceBar({
  phase,
  controller,
  interimText,
  feedbackMessage,
  feedbackTone,
  pendingText,
  retryable,
  startedAt,
  compact,
  prepareProgress,
  prepareAction,
  showOpenSettings,
  onStop,
  onCancel,
  onRetry,
  onInsertPending,
  onPrepare,
  onOpenSettings,
}: {
  phase: Exclude<VoicePhase, 'idle'>
  controller?: VoiceSessionController
  interimText: string
  feedbackMessage: string
  feedbackTone: 'error' | 'warn' | 'info'
  pendingText: string
  retryable: boolean
  startedAt: number | null
  compact?: boolean
  prepareProgress?: VoicePrepareProgress | null
  prepareAction?: { readonly target: 'electron' | 'hub'; readonly modelSizeMb?: number } | null
  showOpenSettings?: boolean
  onStop: () => void
  onCancel: () => void
  onRetry: () => void
  onInsertPending: () => void
  onPrepare?: () => void
  onOpenSettings?: () => void
}) {
  const t = useT()
  const [elapsedMs, setElapsedMs] = useState(0)

  useEffect(() => {
    if (phase !== 'recording' || startedAt === null) {
      setElapsedMs(0)
      return
    }
    setElapsedMs(Math.max(0, Date.now() - startedAt))
    const timer = setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startedAt))
    }, 500)
    return () => clearInterval(timer)
  }, [phase, startedAt])

  const keepFocus = (e: React.MouseEvent) => e.preventDefault()

  const preparingLabel = (() => {
    const target = prepareProgress?.target ?? 'electron'
    if (prepareProgress?.phase === 'verifying') return t('cx.voice.verifying')
    if (prepareProgress?.phase === 'downloading' && typeof prepareProgress.pct === 'number') {
      return t(target === 'hub' ? 'cx.voice.preparingHubPct' : 'cx.voice.preparingLocalPct', { pct: prepareProgress.pct })
    }
    return t(target === 'hub' ? 'cx.voice.preparingHub' : 'cx.voice.preparingLocal')
  })()

  return (
    <div
      className={cx(
        'cx-voice-bar',
        compact && 'is-compact',
        phase === 'feedback' && `is-${feedbackTone}`,
      )}
      data-voice-phase={phase}
      data-voice-bar="true"
    >
      <button
        type="button"
        className="cx-voice-ctl cx-voice-cancel"
        data-voice-action="cancel"
        aria-label={pendingText ? t('cx.voice.discard') : t('cx.voice.cancel')}
        title={pendingText ? t('cx.voice.discard') : t('cx.voice.cancel')}
        onMouseDown={keepFocus}
        onClick={onCancel}
      >
        <X size={14} strokeWidth={2} aria-hidden />
      </button>

      <div
        className="cx-voice-body"
        role={phase === 'feedback' ? 'alert' : 'status'}
        aria-live="polite"
      >
        {phase === 'preparing' && (
          <>
            <span className="cx-voice-dot is-pulse" aria-hidden />
            <span className="cx-voice-msg clamp-1">{preparingLabel}</span>
          </>
        )}
        {phase === 'requesting' && (
          <>
            <span className="cx-voice-dot is-pulse" aria-hidden />
            <span className="cx-voice-msg clamp-1">{t('cx.voice.requesting')}</span>
          </>
        )}
        {phase === 'recording' && (
          <>
            <span className="cx-voice-dot is-live" aria-hidden />
            <VoiceWaveform controller={controller} label={t('cx.voice.recording')} compact={compact} />
            {interimText ? (
              <span className="cx-voice-interim clamp-1" title={interimText}>{interimText}</span>
            ) : (
              <span className="cx-voice-hint clamp-1">{t('cx.voice.listening')}</span>
            )}
            <span className="cx-voice-timer" aria-hidden>{formatVoiceElapsed(elapsedMs)}</span>
          </>
        )}
        {phase === 'transcribing' && (
          <>
            <span className="cx-voice-dot is-pulse" aria-hidden />
            <span className="cx-voice-msg clamp-1">{t('cx.voice.transcribing')}</span>
          </>
        )}
        {phase === 'feedback' && (
          <span className="cx-voice-msg" title={pendingText || feedbackMessage}>
            {feedbackMessage}
          </span>
        )}
      </div>

      {phase === 'recording' && (
        <button
          type="button"
          className="cx-voice-ctl cx-voice-stop"
          data-voice-action="stop"
          aria-label={t('cx.voice.stop')}
          title={t('cx.voice.stop')}
          onMouseDown={keepFocus}
          onClick={onStop}
        >
          <Square size={11} fill="currentColor" aria-hidden />
        </button>
      )}

      {phase === 'feedback' && pendingText && (
        <button
          type="button"
          className="cx-voice-insert"
          data-voice-action="insert"
          onMouseDown={keepFocus}
          onClick={onInsertPending}
        >
          <Check size={13} strokeWidth={2.2} aria-hidden />
          <span>{t('cx.voice.insert')}</span>
        </button>
      )}

      {phase === 'feedback' && !pendingText && showOpenSettings && onOpenSettings && (
        <button
          type="button"
          className="cx-voice-insert cx-voice-settings"
          data-voice-action="open-settings"
          onMouseDown={keepFocus}
          onClick={onOpenSettings}
        >
          <SlidersHorizontal size={13} strokeWidth={2.1} aria-hidden />
          <span>{t('cx.voice.openSettings')}</span>
        </button>
      )}

      {phase === 'feedback' && !pendingText && prepareAction && onPrepare && (
        <button
          type="button"
          className="cx-voice-insert cx-voice-prepare"
          data-voice-action="prepare"
          onMouseDown={keepFocus}
          onClick={onPrepare}
        >
          <Download size={13} strokeWidth={2.1} aria-hidden />
          <span>
            {t(
              prepareAction.target === 'hub' ? 'cx.voice.prepareHubBtn' : 'cx.voice.prepareLocalBtn',
              { mb: prepareAction.modelSizeMb ?? 241 },
            )}
          </span>
        </button>
      )}

      {phase === 'feedback' && !pendingText && !prepareAction && !showOpenSettings && retryable && (
        <button
          type="button"
          className="cx-voice-ctl cx-voice-retry"
          data-voice-action="retry"
          aria-label={t('cx.voice.retry')}
          title={t('cx.voice.retry')}
          onMouseDown={keepFocus}
          onClick={onRetry}
        >
          <Mic size={15} strokeWidth={2} aria-hidden />
        </button>
      )}
    </div>
  )
}
