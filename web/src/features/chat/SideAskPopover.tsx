/**
 * Restrained Read-Only Side-Channel Ask Popover (`侧边提问 ⌘E`).
 *
 * - Anchors inside `.chat-conv` on desktop so it NEVER closes or covers an open Right Inspector
 *   file/PDF preview; renders as a clean bottom sheet with backdrop on phone (`<= 640px` / `phone`).
 * - Strictly read-only: queries `POST /api/v1/sessions/:id/ask` without writing to main history,
 *   interrupting active turns, or changing permission modes.
 * - Honest degradation: whenever `modelAsked === false` or `modeUsed === 'digest'` /
 *   `answerKind === 'retrieved_entries'`, displays an explicit amber degradation notice and
 *   renders historical digest summaries/entries honestly instead of disguising them as live answers.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, AlertTriangle, ArrowUp, Loader2, MessageCircleQuestion, Quote, RotateCcw, Trash2 } from 'lucide-react'
import { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { Check, Copy, X } from '../../ui/icons'
import { copyText } from '../../lib/clipboard'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { createImeGuard, isImeEvent } from '../../ui/ime'
import { cx } from '../../ui'
import {
  resolveSideAskPresentation,
  type SideAskTarget,
  type SideAskTurn,
} from './sideAsk'
import './review-annotations.css'

export interface SideAskPopoverProps {
  open: boolean
  sessionId?: string
  phone?: boolean
  target: SideAskTarget | null
  turns: readonly SideAskTurn[]
  submitting: boolean
  onClose: () => void
  onClear: () => void
  onSubmit: (question: string) => void
  onRetry: (turnId: string) => void
  onJumpToQuote?: (target: SideAskTarget) => void
}

function SideAskCopyButton({ text }: { text: string }) {
  const t = useT()
  const { toast } = useStore()
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => () => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
  }, [])

  const onCopy = useCallback(() => {
    void copyText(text).then((ok) => {
      toast(t(ok ? 'wb.sa.copied' : 'sources.copyFailed'))
      if (!ok) return
      setCopied(true)
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined
        setCopied(false)
      }, 1500)
    })
  }, [text, toast, t])

  return (
    <button
      type="button"
      className={cx('aa-sa-icon-btn', copied && 'is-copied')}
      aria-label={t(copied ? 'wb.sa.copied' : 'wb.sa.copyAnswer')}
      title={t(copied ? 'wb.sa.copied' : 'wb.sa.copyAnswer')}
      onClick={onCopy}
    >
      {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
    </button>
  )
}

export function SideAskPopover({
  open,
  sessionId,
  phone = false,
  target,
  turns,
  submitting,
  onClose,
  onClear,
  onSubmit,
  onRetry,
  onJumpToQuote,
}: SideAskPopoverProps) {
  const t = useT()
  const [draft, setDraft] = useState('')
  const [quoteExpanded, setQuoteExpanded] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const imeRef = useRef(createImeGuard())
  const prevTargetKeyRef = useRef<string>('')

  const mdLabels = useMemo(() => ({
    code: { copyLabel: t('cx.copy'), copiedLabel: t('cx.copied') },
    footnotes: t('cx.footnotes'),
  }), [t])

  // Clear unsent side-ask draft cleanly whenever session or quoted excerpt changes (prevents cross-session draft leak)
  const targetKey = `${sessionId ?? ''}\u0000${target?.messageId ?? ''}\u0000${target?.quote ?? ''}`
  useEffect(() => {
    if (prevTargetKeyRef.current !== targetKey) {
      prevTargetKeyRef.current = targetKey
      setDraft('')
      if (textareaRef.current) textareaRef.current.style.height = 'auto'
    }
  }, [targetKey])

  // Reset expanded quote state and focus composer when opened or switched to a new excerpt
  useEffect(() => {
    if (!open || !target) return
    setQuoteExpanded(false)
    const timer = window.setTimeout(() => {
      const ta = textareaRef.current
      if (ta) {
        ta.focus()
        ta.setSelectionRange(ta.value.length, ta.value.length)
      }
    }, 24)
    return () => window.clearTimeout(timer)
  }, [open, target?.quote, target?.messageId])

  // Auto-scroll answer list to the newest turn
  useEffect(() => {
    if (!open) return
    const el = bodyRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [open, turns])

  // Global Escape handler (Chinese IME-guarded) while open
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== 'Escape') return
      if (isImeEvent(e) || imeRef.current.shouldIgnore(e)) return
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  const adjustHeight = useCallback(() => {
    const ta = textareaRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = `${Math.min(ta.scrollHeight, 120)}px`
  }, [])

  const handleSend = useCallback(() => {
    const trimmed = draft.trim()
    if (!trimmed || submitting) return
    setDraft('')
    if (textareaRef.current) textareaRef.current.style.height = 'auto'
    onSubmit(trimmed)
  }, [draft, submitting, onSubmit])

  if (!open || !target) return null

  const quickPrompts = [
    t('wb.sa.quickExplain'),
    t('wb.sa.quickExample'),
    t('wb.sa.quickAssumptions'),
  ]
  const quoteIsLong = target.quote.length > 150 || target.quote.includes('\n')

  const card = (
    <section
      className={cx('aa-sa-card', phone && 'is-sheet')}
      role="dialog"
      aria-modal={phone || undefined}
      aria-label={t('wb.sa.title')}
      data-testid="side-ask-popover"
      data-layout={phone ? 'sheet' : 'floating'}
    >
      <header className="aa-sa-head">
        <div className="aa-sa-head-left">
          <MessageCircleQuestion size={15} strokeWidth={2} className="aa-sa-head-ic" aria-hidden />
          <span className="aa-sa-title">{t('wb.sa.title')}</span>
          <span className="aa-sa-badge" data-testid="side-ask-readonly-badge">{t('wb.sa.readonlyBadge')}</span>
        </div>
        <div className="aa-sa-head-actions">
          {turns.length > 0 && (
            <button
              type="button"
              className="aa-sa-icon-btn"
              aria-label={t('wb.sa.clear')}
              title={t('wb.sa.clear')}
              data-testid="side-ask-clear"
              onClick={onClear}
            >
              <Trash2 size={13.5} strokeWidth={1.9} aria-hidden />
            </button>
          )}
          <button
            type="button"
            className="aa-sa-icon-btn"
            aria-label={t('wb.sa.close')}
            title={t('wb.sa.close')}
            data-testid="side-ask-close"
            onClick={onClose}
          >
            <X size={14} aria-hidden />
          </button>
        </div>
      </header>

      <div className="aa-sa-quote-wrap">
        <button
          type="button"
          className="aa-sa-quote-box"
          title={onJumpToQuote ? t('wb.sa.jumpSource') : undefined}
          data-testid="side-ask-quote"
          onClick={() => {
            if (onJumpToQuote) onJumpToQuote(target)
            else if (quoteIsLong) setQuoteExpanded((v) => !v)
          }}
        >
          <span className="aa-sa-quote-head">
            <Quote size={11.5} strokeWidth={2} aria-hidden />
            <span>{target.agentName ? `${t('wb.sa.quoteLabel')} · ${target.agentName}` : t('wb.sa.quoteLabel')}</span>
          </span>
          <span className={cx('aa-sa-quote-text', !quoteExpanded && 'is-clamped')}>
            {target.quote}
          </span>
        </button>
        {quoteIsLong && (
          <button
            type="button"
            className="aa-sa-quote-more"
            onClick={() => setQuoteExpanded((v) => !v)}
          >
            {quoteExpanded ? t('wb.sa.collapseQuote') : t('wb.sa.expandQuote')}
          </button>
        )}
      </div>

      <div className="aa-sa-body" ref={bodyRef} data-testid="side-ask-body">
        {turns.length === 0 ? (
          <div className="aa-sa-empty">
            <p className="aa-sa-empty-hint">{t('wb.sa.emptyHint')}</p>
            <div className="aa-sa-chips">
              {quickPrompts.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className="aa-sa-chip"
                  disabled={submitting}
                  data-testid="side-ask-quick-chip"
                  onClick={() => onSubmit(prompt)}
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="aa-sa-turns">
            {turns.map((turn) => {
              const pres = turn.status === 'done' && turn.response
                ? resolveSideAskPresentation(turn.response)
                : null
              return (
                <div key={turn.id} className="aa-sa-turn" data-testid="side-ask-turn" data-status={turn.status}>
                  <div className="aa-sa-q-row">
                    <span className="aa-sa-q-bubble">{turn.question}</span>
                  </div>

                  {turn.status === 'loading' && (
                    <div className="aa-sa-loading" role="status" data-testid="side-ask-loading">
                      <Loader2 size={13.5} className="cx-spin" aria-hidden />
                      <span>{t('wb.sa.thinking')}</span>
                    </div>
                  )}

                  {turn.status === 'error' && (
                    <div className="aa-sa-error" role="alert" data-testid="side-ask-error">
                      <AlertCircle size={14} className="aa-sa-error-ic" aria-hidden />
                      <span className="aa-sa-error-text">{turn.error || t('wb.sa.errGeneric')}</span>
                      <button
                        type="button"
                        className="aa-sa-retry-btn"
                        disabled={submitting}
                        data-testid="side-ask-retry"
                        onClick={() => onRetry(turn.id)}
                      >
                        <RotateCcw size={12} aria-hidden />
                        <span>{t('wb.sa.retry')}</span>
                      </button>
                    </div>
                  )}

                  {pres && pres.isLiveModel && (
                    <div className="aa-sa-answer" data-testid="side-ask-live-answer">
                      {pres.degraded && pres.degradationKey && (
                        <div className="aa-sa-info-note" role="note" data-testid="side-ask-snapshot-note">
                          <AlertCircle size={12.5} aria-hidden />
                          <span>{t(pres.degradationKey)}</span>
                        </div>
                      )}
                      <div className="aa-sa-answer-md">
                        <MarkdownText text={pres.answerText ?? ''} streaming={false} labels={mdLabels} />
                      </div>
                      <div className="aa-sa-meta-row">
                        <span className="aa-sa-mode-pill" data-testid="side-ask-mode-pill">
                          {t(pres.modeLabelKey)}
                        </span>
                        {pres.answerText && <SideAskCopyButton text={pres.answerText} />}
                      </div>
                    </div>
                  )}

                  {pres && !pres.isLiveModel && (
                    <div className="aa-sa-digest-wrap" data-testid="side-ask-digest-results">
                      <div className="aa-sa-degraded" role="status" data-testid="side-ask-degraded-banner">
                        <AlertTriangle size={14} className="aa-sa-degraded-ic" aria-hidden />
                        <div className="aa-sa-degraded-copy">
                          <div className="aa-sa-degraded-title">{t('wb.sa.degradedTitle')}</div>
                          <div className="aa-sa-degraded-desc">
                            {pres.degradationKey
                              ? t(pres.degradationKey)
                              : (pres.backendNotice || t('wb.sa.degradedUnsupported'))}
                          </div>
                        </div>
                      </div>

                      {pres.rollingSummary && (
                        <div className="aa-sa-digest-section">
                          <div className="aa-sa-digest-label">{t('wb.sa.digestSummaryLabel')}</div>
                          <div className="aa-sa-digest-summary">{pres.rollingSummary}</div>
                        </div>
                      )}

                      {pres.entries.length > 0 && (
                        <div className="aa-sa-digest-section">
                          <div className="aa-sa-digest-label">{t('wb.sa.digestEntries', { n: pres.entries.length })}</div>
                          <ul className="aa-sa-digest-list">
                            {pres.entries.slice(0, 4).map((entry, idx) => {
                              const replyBody = entry.replyExcerpt?.trim() || entry.replySummary?.trim() || ''
                              return (
                                <li key={`${entry.turn ?? idx}-${idx}`} className="aa-sa-digest-entry">
                                  {entry.querySummary && <div className="aa-sa-digest-user">{entry.querySummary}</div>}
                                  {replyBody && <div className="aa-sa-digest-reply">{replyBody}</div>}
                                </li>
                              )
                            })}
                          </ul>
                        </div>
                      )}

                      {!pres.rollingSummary && pres.entries.length === 0 && (
                        <div className="aa-sa-digest-empty">{t('wb.sa.digestEmpty')}</div>
                      )}

                      <div className="aa-sa-meta-row">
                        <span className="aa-sa-mode-pill is-degraded" data-testid="side-ask-mode-pill">
                          {t('wb.sa.modeDigest')}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      <footer className="aa-sa-footer">
        <textarea
          ref={textareaRef}
          className="aa-sa-input"
          rows={1}
          value={draft}
          placeholder={turns.length > 0 ? t('wb.sa.followUpPlaceholder') : t('wb.sa.placeholder')}
          aria-label={t('wb.sa.placeholder')}
          data-testid="side-ask-input"
          onChange={(e) => {
            setDraft(e.target.value)
            adjustHeight()
          }}
          onCompositionStart={(e) => imeRef.current.onCompositionStart(e.currentTarget)}
          onCompositionEnd={() => imeRef.current.onCompositionEnd()}
          onKeyDown={(e) => {
            if (isImeEvent(e) || imeRef.current.shouldIgnore(e)) return
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              onClose()
            } else if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              handleSend()
            }
          }}
        />
        <button
          type="button"
          className="aa-sa-send"
          disabled={!draft.trim() || submitting}
          aria-label={t('wb.sa.send')}
          title={t('wb.sa.send')}
          data-testid="side-ask-submit"
          onClick={handleSend}
        >
          {submitting ? <Loader2 size={14} className="cx-spin" aria-hidden /> : <ArrowUp size={15} strokeWidth={2.3} aria-hidden />}
        </button>
      </footer>
    </section>
  )

  if (phone && typeof document !== 'undefined') {
    return createPortal(
      <div
        className="aa-sa-scrim"
        data-testid="side-ask-scrim"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose()
        }}
      >
        {card}
      </div>,
      document.body,
    )
  }

  return card
}
