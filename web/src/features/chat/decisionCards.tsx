/**
 * The ONE decision surface for pending agent requests — question, approval, and the "cannot answer here"
 * fallback, in both places the platform shows them:
 *
 *  - Chat (surface `chat`): it takes over the composer slot (DSH `ChatView`: questions and approvals both
 *    own the composer seat, so the timeline never draws a second waiting card). Collapsed, it becomes one
 *    compact bar above the input. A queue serves one request at a time, questions → approvals → unknown.
 *  - Inbox (surface `inbox`): the same panel with the session title and an "open session" action.
 *  - `dock`: a chrome-less alias surface kept for the presentation script and older callers.
 *
 * Interaction follows linger's `decision-question-view.tsx`: eyebrow → bold question → full-width choice
 * rows → a short lit beat on a single choice before the card moves on → checkboxes + explicit Send for
 * multiple choice → an "Other…" row only when the request allows it → "1 / N" paging for a batch.
 *
 * The components only consume folded question/approval nodes (`lib/agentEvents`); no agent gets a special
 * case. Answers keep the platform protocol (`ls.answers.submit` / `runs.answer*`); nothing here marks a
 * request resolved locally — the panel disappears when `question.resolve` / `app_resolved` folds.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ChevronUp, CircleHelp } from 'lucide-react'
import { Check, ChevronDown, ChevronLeft, ChevronRight } from '../../ui/icons'
import type { ApprovalDecision, ApprovalNode, QuestionNode } from '../../lib/agentEvents'
import { useT } from '../../lib/i18n'
import { AutoGrowTextarea, Button, Overlay, cx } from '../../ui'
import {
  allowsOther, choiceBeatMs, encodeAnswers, freeForm, OTHER_PICK, pickedValues, questionAnswered,
  showsSend, type QuestionOther, type QuestionPicks,
} from './decisionRules'
import { recommendedOption } from './questionPresentation'
import './chat-ext.css'

/** Live-mode answer state shown by the decision surface: `busy` disables every action; `note` explains the
 *  current state ("sent, waiting for the timeline"); `recheck` offers "Check again". */
export interface DockUi { busy: boolean; note?: string; tone?: 'info' | 'danger'; recheck?: { label: string; busy: boolean; onClick: () => void } }

/** The three surfaces the one decision panel renders on. */
export type DecisionSurface = 'chat' | 'inbox' | 'dock'

/** A pending request after folding — the only shape this component consumes. */
export type DecisionItem =
  | { kind: 'question'; id: string; at?: number; node: QuestionNode }
  | { kind: 'approval'; id: string; at?: number; node: ApprovalNode }
  | { kind: 'unknown'; id: string; at?: number; hint?: string; title?: string }

/** Callbacks supplied by the owner of the protocol (chat page or inbox page). */
export interface DecisionHandlers {
  ui?: (requestId: string) => DockUi | undefined
  /** `message`: the user's optional written reply (reason for a deny, extra instructions with an allow). */
  decide?: (node: ApprovalNode, decision: ApprovalDecision, optionId?: string, message?: string) => void
  answer?: (node: QuestionNode, labels: Record<string, string>, ids: Record<string, string>) => void
  /** Explicitly decline/dismiss a question request without answering (`decision: 'deny'`). */
  declineQuestion?: (node: QuestionNode) => void
}

const approvalOrder: ApprovalDecision[] = ['allow_once', 'allow_always', 'deny']

function approvalName(t: ReturnType<typeof useT>, kind: ApprovalDecision, name?: string): string {
  const text = name?.trim()
  if (text) return text
  if (kind === 'allow_always') return t('cx.approval.always')
  if (kind === 'deny') return t('cx.approval.deny')
  return t('cx.approval.once')
}

/** Pure latch controller backing `useAnswerLatch`, exported for deterministic unit testing. */
export function createAnswerLatch(opts: {
  isBusy: () => boolean
  onStateChange?: (sent: boolean) => void
  scheduleCheck?: (fn: () => void) => () => void
}) {
  let locked = false
  let disposed = false
  let cancelCheck: (() => void) | null = null
  const schedule = opts.scheduleCheck ?? ((fn: () => void) => {
    const id = setTimeout(fn, 0)
    return () => clearTimeout(id)
  })
  const clearScheduled = () => {
    if (cancelCheck) {
      cancelCheck()
      cancelCheck = null
    }
  }
  const unlock = () => {
    clearScheduled()
    if (!locked) return
    locked = false
    if (!disposed) opts.onStateChange?.(false)
  }
  const scheduleUnlockIfIdle = () => {
    clearScheduled()
    cancelCheck = schedule(() => {
      cancelCheck = null
      if (!disposed && !opts.isBusy()) unlock()
    })
  }
  return {
    isLocked: () => locked,
    unlock,
    syncFromUi() {
      if (!opts.isBusy()) unlock()
    },
    dispose() {
      disposed = true
      clearScheduled()
    },
    send(action: () => void | Promise<unknown>): boolean {
      if (locked || opts.isBusy()) return false
      locked = true
      if (!disposed) opts.onStateChange?.(true)
      let res: void | Promise<unknown>
      try {
        res = action()
      } catch {
        unlock()
        return false
      }
      if (res && typeof (res as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(res).then(
          () => {
            if (!disposed && !opts.isBusy()) scheduleUnlockIfIdle()
          },
          () => {
            if (!disposed && !opts.isBusy()) unlock()
          },
        )
      } else {
        scheduleUnlockIfIdle()
      }
      return true
    },
  }
}

/** Latch a decision before React's next render, so a double click / Enter sends exactly one answer,
 *  and always unlocks if `action` throws (sync or async) or returns early while `ui?.busy` stays false. */
function useAnswerLatch(ui?: DockUi, requestId?: string) {
  const [sent, setSent] = useState(false)
  const busyRef = useRef(Boolean(ui?.busy))
  busyRef.current = Boolean(ui?.busy)
  const ctrlRef = useRef<ReturnType<typeof createAnswerLatch> | null>(null)
  if (!ctrlRef.current) {
    ctrlRef.current = createAnswerLatch({
      isBusy: () => busyRef.current,
      onStateChange: setSent,
    })
  }
  useEffect(() => () => { ctrlRef.current?.dispose() }, [])
  useEffect(() => {
    ctrlRef.current?.syncFromUi()
  }, [requestId, ui?.busy, ui?.note, ui?.tone])
  return {
    sent,
    send(action: () => void | Promise<unknown>) {
      ctrlRef.current?.send(action)
    },
  }
}

/** live-mode answer state (sending / waiting for the timeline / "Check again") under the choices. */
function AnswerNote({ ui }: { ui?: DockUi }) {
  if (!ui?.note && !ui?.recheck) return null
  return (
    <p className={cx('cx-decision-note', ui.tone === 'danger' && 'is-error')} role="status">
      {ui.note}
      {ui.recheck && <> <button type="button" className="cx-queue-btn" disabled={ui.recheck.busy} onClick={ui.recheck.onClick}>{ui.recheck.label}</button></>}
    </p>
  )
}

// CHAT-03: Preserve in-progress approval replies & question answers across session switches (keyed by request id).
const approvalReplyDrafts = new Map<string, string>()
const questionProgressDrafts = new Map<string, { picks: QuestionPicks; other: QuestionOther; step: number }>()

/** A pending approval as choice rows built from the request's own options (no invented allow/deny). */
function ApprovalPrompt({ node, onDecide, disabledReason, ui }: {
  node: ApprovalNode
  onDecide: (decision: ApprovalDecision, optionId?: string, message?: string) => void
  disabledReason?: string
  ui?: DockUi
}) {
  const t = useT()
  const latch = useAnswerLatch(ui, node.id)
  const composing = useRef(false), compositionEnded = useRef(false)
  // Anti-misclick guard (Orca WorkerDockFrame pattern): ignore Enter during the first 250ms after a new
  // approval prompt appears so a user finishing a message in the composer cannot accidentally approve a tool call.
  const mountedAt = useRef(Date.now())
  useEffect(() => { mountedAt.current = Date.now() }, [node.id])
  const off = !!disabledReason || !!ui?.busy || latch.sent
  const [reply, setReplyState] = useState(() => approvalReplyDrafts.get(node.id) ?? '')
  const setReply = (next: string) => {
    setReplyState(next)
    if (next) approvalReplyDrafts.set(node.id, next)
    else approvalReplyDrafts.delete(node.id)
  }
  // One option per decision kind; the wire may repeat a kind for engine-specific names.
  const options = approvalOrder
    .flatMap((kind) => node.options.filter((o) => o.kind === kind))
    .filter((o, i, all) => all.findIndex((x) => x.kind === o.kind) === i)
  const byKind = (kind: ApprovalDecision) => options.find((o) => o.kind === kind)
  const choose = (option: ApprovalNode['options'][number]) => {
    if (off) return
    const message = reply.trim()
    approvalReplyDrafts.delete(node.id)
    latch.send(() => onDecide(option.kind, option.id, message || undefined))
  }
  // CHAT-04: Enter (outside inputs) or Cmd/Ctrl+Enter allows; Esc is ALWAYS safe (never triggers deny — bubbles to fold or blurs).
  const keyboard = (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target as Element | null
    if (Date.now() - mountedAt.current < 250 && (!target || !event.currentTarget.contains(target))) return
    if (event.defaultPrevented || event.repeat || off || composing.current || compositionEnded.current) return
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.altKey || event.shiftKey) return
    if (event.key === 'Escape') {
      // Never deny on Esc: if focused inside detail/input and no parent collapses, just blur safely.
      if (target instanceof HTMLElement && target.closest('input,textarea')) {
        target.blur()
      }
      return
    }
    if (event.key !== 'Enter') return
    const isModEnter = event.metaKey || event.ctrlKey
    if (!isModEnter && target instanceof Element && (target.closest('input,textarea,select,[contenteditable="true"]') || target.closest('button,a[href]'))) return
    const option = byKind('allow_once') ?? byKind('allow_always')
    if (!option) return
    event.preventDefault()
    event.stopPropagation()
    choose(option)
  }
  if (!options.length) return <UnknownPrompt id={node.id} ui={ui} />
  return (
    <section className="cx-decision cx-decision-approval" aria-label={t('cx.approval.title')} aria-busy={off || undefined} data-request-id={node.id}
      onCompositionStartCapture={() => { composing.current = true }}
      onCompositionEndCapture={() => { composing.current = false; compositionEnded.current = true }}
      onKeyUpCapture={() => { compositionEnded.current = false }}
      onKeyDown={keyboard}>
      <div className="cx-decision-detail-block" data-approval-scroll="" tabIndex={0} role="group" aria-label={t('cx.approval.detail')}>
        <h3 className="cx-decision-title">{node.action || t('cx.approval.title')}</h3>
      {node.detail ? <p className="cx-decision-detail">{node.detail}</p> : null}
      {disabledReason ? <p className="cx-decision-note">{disabledReason}</p> : null}
      </div>
      <label className="cx-decision-reply">
        <span className="cx-decision-reply-label">{t('cx.approval.reply')}</span>
        <AutoGrowTextarea className="cx-decision-reply-input" minRows={2} value={reply} disabled={off} maxLength={8000}
          placeholder={t('cx.approval.replyPh')} aria-label={t('cx.approval.reply')}
          onChange={(e) => setReply(e.target.value)} />
      </label>
      <div className="cx-decision-choices" role="group" aria-label={t('cx.approval.options')}>
        {options.map((option) => {
          const name = approvalName(t, option.kind, option.name)
          return (
            <button key={option.kind} type="button" className={cx('cx-choice', option.kind === 'deny' && 'is-deny')} aria-label={name} disabled={off} onClick={() => choose(option)}>
              <span className="cx-choice-copy"><span className="cx-choice-label">{name}</span></span>
            </button>
          )
        })}
      </div>
      {latch.sent && !ui?.note ? <p className="cx-decision-note" role="status">{t('cx.question.sending')}</p> : null}
      <AnswerNote ui={ui} />
    </section>
  )
}

/** One question request: one question at a time, then explicit Send or an automatic submit. */
function QuestionPrompt({ node, onAnswer, onDecline, disabledReason, ui }: {
  node: QuestionNode
  onAnswer: (labels: Record<string, string>, ids: Record<string, string>) => void
  onDecline?: () => void
  disabledReason?: string
  ui?: DockUi
}) {
  const t = useT()
  const questions = node.questions
  const savedDraft = questionProgressDrafts.get(node.id)
  const [picks, setPicks] = useState<QuestionPicks>(() => savedDraft?.picks ?? {})
  const [other, setOther] = useState<QuestionOther>(() => savedDraft?.other ?? {})
  const [step, setStep] = useState(() => savedDraft?.step ?? 0)
  // Fade a step in only once the card has moved, not when it first shows (linger).
  const [stepped, setStepped] = useState(false)
  const latch = useAnswerLatch(ui, node.id)
  const beat = useRef<number | null>(null)
  useEffect(() => () => { if (beat.current !== null) window.clearTimeout(beat.current) }, [])
  useEffect(() => {
    const hasData = Object.keys(picks).length > 0 || Object.values(other).some(Boolean) || step > 0
    if (hasData) questionProgressDrafts.set(node.id, { picks, other, step })
    else questionProgressDrafts.delete(node.id)
  }, [node.id, picks, other, step])
  if (!questions.length) return <UnknownPrompt id={node.id} ui={ui} />
  const index = Math.max(0, Math.min(step, questions.length - 1))
  const question = questions[index]!
  const isFinal = index >= questions.length - 1
  const off = !!disabledReason || !!ui?.busy || latch.sent
  const multi = question.multi === true
  const value = pickedValues(question, picks, other)
  const answered = questionAnswered(question, picks, other)
  const sendShown = showsSend(question, other)
  const pager = questions.length > 1
  // A single choice answers by itself after the beat; a paged batch still offers the explicit final Submit.
  const submitShown = sendShown || (pager && isFinal)
  const submitLabel = latch.sent ? t('cx.question.sending') : isFinal ? (multi ? t('cx.question.send') : t('cx.question.submit')) : t('cx.question.nextStep')

  function goTo(next: number) {
    setStepped(true)
    setStep(Math.max(0, Math.min(next, questions.length - 1)))
  }

  function send(nextPicks: QuestionPicks = picks, nextOther: QuestionOther = other) {
    if (off) return
    questionProgressDrafts.delete(node.id)
    latch.send(() => onAnswer(encodeAnswers(questions, nextPicks, nextOther, { labels: true }), encodeAnswers(questions, nextPicks, nextOther)))
  }

  function decline() {
    if (off || !onDecline) return
    if (beat.current !== null) { window.clearTimeout(beat.current); beat.current = null }
    questionProgressDrafts.delete(node.id)
    latch.send(() => onDecline())
  }

  // A single choice lights up for a beat, then the card moves on or submits (linger's 140ms).
  function select(optionId: string) {
    if (off) return
    if (beat.current !== null) window.clearTimeout(beat.current)
    const nextPicks = { ...picks, [question.id]: [optionId] }
    const nextOther = { ...other, [question.id]: '' }
    setPicks(nextPicks)
    setOther(nextOther)
    beat.current = window.setTimeout(() => {
      beat.current = null
      if (isFinal) send(nextPicks, nextOther)
      else goTo(index + 1)
    }, choiceBeatMs)
  }

  function toggle(optionId: string) {
    if (off) return
    const current = (picks[question.id] ?? []).filter((v) => v !== OTHER_PICK)
    setPicks({ ...picks, [question.id]: current.includes(optionId) ? current.filter((v) => v !== optionId) : [...current, optionId] })
  }

  // A written answer replaces a single choice and joins checkbox choices.
  function write(text: string) {
    setOther((o) => ({ ...o, [question.id]: text }))
    if (!multi) setPicks((p) => ({ ...p, [question.id]: text.trim() ? [OTHER_PICK] : [] }))
  }

  const submitForm = () => {
    if (off || !answered) return
    if (isFinal) send()
    else goTo(index + 1)
  }
  const titleId = `cx-q-${node.id}-${question.id}`

  const handleQuestionKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.defaultPrevented || event.repeat || off) return
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return
    const target = event.target as Element | null
    if (target instanceof Element && target.closest('input,textarea,select,[contenteditable="true"]')) return
    if (event.key >= '1' && event.key <= '9') {
      const idxNum = Number(event.key) - 1
      const opt = question.options[idxNum]
      if (!opt) return
      event.preventDefault()
      event.stopPropagation()
      if (multi) toggle(opt.id)
      else select(opt.id)
    }
  }

  return (
    <form
      className="cx-decision cx-decision-question"
      aria-label={t('cx.question.title')}
      aria-busy={off || undefined}
      data-request-id={node.id}
      onKeyDown={handleQuestionKeyDown}
      onSubmit={(event) => { event.preventDefault(); submitForm() }}
    >
      <div className={cx('cx-decision-step', stepped && 'is-stepped')} key={question.id}>
        <h3 className="cx-decision-title" id={titleId}>{question.text}</h3>
        <div className="cx-decision-choices" role={multi ? 'group' : 'radiogroup'} aria-labelledby={titleId}>
          {question.options.map((option) => {
            const selected = value.includes(option.id)
            const display = recommendedOption(option.label)
            return (
              <button
                key={option.id}
                type="button"
                className={cx('cx-choice', selected && 'is-selected')}
                role={multi ? 'checkbox' : 'radio'}
                aria-checked={selected}
                disabled={off}
                onClick={() => (multi ? toggle(option.id) : select(option.id))}
              >
                <span className={multi ? cx('cx-choice-box', selected && 'is-checked') : 'cx-choice-dot'} aria-hidden>
                  {multi ? (selected ? <Check size={12} strokeWidth={2.5} /> : null) : null}
                </span>
                <span className="cx-choice-copy">
                  <span className="cx-choice-label">{display.label}</span>
                  {display.recommended ? <span className="cx-choice-badge">{t('cx.question.recommended')}</span> : null}
                  {option.hint ? <span className="cx-choice-hint">{option.hint}</span> : null}
                </span>
              </button>
            )
          })}
          {(allowsOther(question) || freeForm(question)) && (
            <WrittenAnswer key={question.id} question={question} value={other[question.id] ?? ''} disabled={off} onChange={write} />
          )}
        </div>
      </div>
      {(pager || submitShown || onDecline) && (
        <div className="cx-decision-foot">
          <div className="cx-decision-pager">
            {pager ? (
              <>
                <button type="button" aria-label={t('cx.question.previous')} disabled={off || index === 0} onClick={() => goTo(index - 1)}>
                  <ChevronLeft size={15} aria-hidden />
                </button>
                <span className="cx-decision-count">{index + 1} / {questions.length}</span>
                <button type="button" aria-label={t('cx.question.next')} disabled={off || isFinal || !answered} onClick={() => goTo(index + 1)}>
                  <ChevronRight size={15} aria-hidden />
                </button>
              </>
            ) : (
              <span>{multi ? t('cx.question.chooseAny') : null}</span>
            )}
          </div>
          <div className="cx-decision-foot-actions">
            {onDecline ? (
              <button type="button" className="cx-decision-decline" disabled={off} onClick={decline}>
                {t('cx.question.decline')}
              </button>
            ) : null}
            {submitShown ? (
              <button type="submit" className="cx-decision-send" disabled={off || !answered}>{submitLabel}</button>
            ) : null}
          </div>
        </div>
      )}
      {latch.sent && !ui?.note && !submitShown ? <p className="cx-decision-note" role="status">{t('cx.question.sending')}</p> : null}
      <AnswerNote ui={ui} />
    </form>
  )
}

/** The "Other…" row (linger): a muted row that becomes the Human's own answer in place. */
function WrittenAnswer({ question, value, disabled, onChange }: {
  question: QuestionNode['questions'][number]
  value: string
  disabled: boolean
  onChange: (text: string) => void
}) {
  const t = useT()
  const [writing, setWriting] = useState(value !== '' || freeForm(question))
  const field = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null)
  useEffect(() => {
    if (writing) field.current?.focus()
  }, [writing])
  if (!writing) {
    return (
      <button type="button" className="cx-choice cx-choice-other" disabled={disabled} onClick={() => setWriting(true)}>
        <span className="cx-choice-copy"><span className="cx-choice-label">{t('cx.question.other')}</span></span>
      </button>
    )
  }
  const common = {
    className: 'cx-choice-input',
    disabled,
    'aria-label': t('cx.question.otherAria', { question: question.text }),
    placeholder: t('cx.question.otherPlaceholder'),
    value,
    onChange: (event: { target: { value: string } }) => onChange(event.target.value),
  }
  // A single answer's field is an <input> so Enter submits; a multiple-choice answer can hold
  // several lines, so it is a textarea and the explicit Send button submits.
  const multiline = question.multi === true && !question.secret
  return (
    <label className="cx-choice cx-choice-writing">
      {question.secret ? (
        <input {...common} ref={(el) => { field.current = el }} type="password" autoComplete="off" spellCheck={false} />
      ) : multiline ? (
        <textarea {...common} ref={(el) => { field.current = el }} rows={1} autoComplete="off" />
      ) : (
        <input {...common} ref={(el) => { field.current = el }} type="text" autoComplete="off" />
      )}
    </label>
  )
}

/** A pending request the web cannot answer (or details missing): no invented options, only a pointer. */
function UnknownPrompt({ id, ui, hint, title }: { id: string; ui?: DockUi; hint?: string; title?: string }) {
  const t = useT()
  return (
    <section className="cx-decision cx-decision-notice" aria-label={title ?? t('live.pending.generic')} data-request-id={id}>
      <p className="cx-decision-detail">{hint ?? t('live.pending.generic.hint')}</p>
      <AnswerNote ui={ui} />
    </section>
  )
}

export interface DecisionPanelProps {
  item: DecisionItem
  /** Where the panel is presented; chrome differs, the decision body never does. */
  surface?: DecisionSurface
  handlers: DecisionHandlers
  disabledReason?: string
  /** Chat queue: total waiting requests (the panel serves one at a time). */
  count?: number
  /** Chat takeover: fold the panel back into the compact bar above the input. */
  onCollapse?: () => void
  /** Inbox chrome: kind/time eyebrow, session title and the session action. */
  eyebrow?: string
  sessionTitle?: string
  detailLine?: string
  onOpenSession?: () => void
}

/** The one decision panel: chrome for the surface, then exactly one decision body. */
export function DecisionPanel({ item, surface = 'chat', handlers, disabledReason, count, onCollapse, eyebrow, sessionTitle, detailLine, onOpenSession }: DecisionPanelProps) {
  const t = useT()
  const ui = handlers.ui?.(item.id)
  const defaultEyebrow = item.kind === 'question' ? t('cx.question.eyebrow') : item.kind === 'approval' ? t('cx.approval.eyebrow') : t('cx.decision.unknown.eyebrow')
  let body: ReactNode
  if (item.kind === 'question') {
    body = (
      <QuestionPrompt
        key={item.id}
        node={item.node}
        onAnswer={(labels, ids) => handlers.answer?.(item.node, labels, ids)}
        onDecline={handlers.declineQuestion ? () => handlers.declineQuestion?.(item.node) : undefined}
        disabledReason={disabledReason}
        ui={ui}
      />
    )
  } else if (item.kind === 'approval') {
    body = <ApprovalPrompt key={item.id} node={item.node} onDecide={(decision, optionId, message) => handlers.decide?.(item.node, decision, optionId, message)} disabledReason={disabledReason} ui={ui} />
  } else {
    body = <UnknownPrompt key={item.id} id={item.id} hint={item.hint} title={item.title} ui={ui} />
  }
  return (
    <section
      className={cx('cx-decision-panel', `cx-decision-panel--${surface}`)}
      data-surface={surface}
      data-request-id={item.id}
      aria-label={t('cx.decision.panel')}
      onKeyDown={(event) => {
        // CHAT-04: Esc always folds the panel safely without ever triggering deny.
        if (event.key !== 'Escape' || event.defaultPrevented || !onCollapse) return
        event.preventDefault()
        event.stopPropagation()
        onCollapse()
      }}
    >
      <header className="cx-decision-head">
        <div className="cx-decision-heading">
          <p className="cx-decision-eyebrow">{eyebrow ?? defaultEyebrow}</p>
          {sessionTitle ? <h3 className="cx-decision-session">{sessionTitle}</h3> : null}
          {detailLine ? <p className="cx-decision-meta">{detailLine}</p> : null}
        </div>
        <div className="cx-decision-head-actions">
          {count !== undefined ? <span className="cx-decision-count-pill">{t('cx.decision.count', { n: count })}</span> : null}
          {onOpenSession ? <Button size="sm" variant="ghost" onClick={onOpenSession}>{t('inbox.live.openSession')}</Button> : null}
          {onCollapse ? (
            <button type="button" className="cx-decision-collapse" onClick={onCollapse}>
              <ChevronDown size={14} aria-hidden />{t('cx.decision.collapse')}
            </button>
          ) : null}
        </div>
      </header>
      <div className="cx-decision-body">{body}</div>
      {count !== undefined && count > 1 ? <p className="cx-decision-remaining" role="status">{t('cx.decision.remaining', { n: count - 1 })}</p> : null}
    </section>
  )
}

/**
 * Chat composer takeover: one request at a time from the merged queue, foldable to a compact bar. The
 * panel stays mounted while folded, so a half-typed answer / paged step survives expand-collapse.
 */
export function PendingDecisions({ items, handlers, collapsed, onToggle, sheet }: {
  items: DecisionItem[]
  handlers: DecisionHandlers
  collapsed: boolean
  onToggle: (collapsed: boolean) => void
  /** Phone: collapsed = a floating banner above the composer; expanded = an iOS bottom sheet over the conversation. */
  sheet?: boolean
}) {
  const t = useT()
  if (!items.length) return null
  const current = items[0]!
  const bar = current.kind === 'question' ? t('cx.decision.bar.question') : current.kind === 'approval' ? t('cx.decision.bar.approval') : t('cx.decision.bar.unknown')
  if (sheet) {
    const head = current.kind === 'question' ? t('cx.ph.waitQuestion') : current.kind === 'approval' ? t('cx.ph.waitApproval') : t('cx.ph.waitOther')
    const detail = current.kind === 'approval' ? current.node.action : current.kind === 'question' ? (current.node.questions[0]?.text ?? '') : (current.title ?? current.hint ?? '')
    return (
      <>
        <div className="ph-banner-seat">
          <button type="button" className="ph-banner" aria-expanded={!collapsed} onClick={() => onToggle(false)}>
            <span className={cx('ph-banner-icon', current.kind === 'approval' ? 'is-approval' : 'is-question')} aria-hidden><CircleHelp size={17} strokeWidth={2} /></span>
            <span className="ph-banner-copy"><b>{head}{items.length > 1 ? ` · ${items.length}` : ''}</b>{detail && <span className="clamp-1">{detail}</span>}</span>
            <span className="ph-banner-go">{t('cx.ph.view')}</span>
          </button>
        </div>
        <Overlay open={!collapsed} onClose={() => onToggle(true)}>
          <div className="ph-decision-sheet" aria-live="polite">
            <DecisionPanel item={current} surface="chat" handlers={handlers} count={items.length} onCollapse={() => onToggle(true)} />
          </div>
        </Overlay>
      </>
    )
  }
  return (
    <>
      {collapsed ? (
        <div className="cx-pending-seat">
          <button type="button" className="cx-pending-bar" aria-expanded={false} onClick={() => onToggle(false)}>
            <CircleHelp size={15} aria-hidden />
            <span className="grow clamp-1">{bar}</span>
            <ChevronUp size={15} aria-hidden />
          </button>
        </div>
      ) : null}
      <div className="cx-decision-seat" hidden={collapsed} aria-live="polite">
        <DecisionPanel item={current} surface="chat" handlers={handlers} count={items.length} onCollapse={() => onToggle(true)} />
      </div>
    </>
  )
}
