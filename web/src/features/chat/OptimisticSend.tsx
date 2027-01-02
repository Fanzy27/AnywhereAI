/**
 * Optimistic send: the moment the user hits send, paint their bubble and a ticking "working" header — before the hub has
 * acknowledged the message, before the device has opened an engine and before any turn event exists. Real events replace
 * these as soon as they arrive (the caller drops the pending state once the echoed user message is in the fold).
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { FileText, MessageSquare, Quote } from 'lucide-react'
import { StateDot, UserMessageBubble } from '@deepseek-ai/dsh-client-ui-primitives'
import type { UserAttachment } from '../../lib/agentEvents'
import type { MessageQuoteRef, MessageReviewComment } from '../../lib/api/protocol'
import { fetchAttachmentBlobUrl, isImageAttachment, peekAttachmentBlobUrl } from '../../lib/api/attachments'
import { getHub } from '../../lib/api/hub'
import { copyText } from '../../lib/clipboard'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { cx } from '../../ui'
import { Check, Copy } from '../../ui/icons'
import { loadDraftBlob } from './draftBlobStore'
import { PlainTextWithLinks } from './PlainTextWithLinks'
import { AnnotationFileIcon } from './ReviewCommentsModal'
import { useReviewAnnotationContext } from './reviewAnnotationContext'
import {
  annotationFileName,
  extractAgentReplyMessageId,
  formatAnnotationLocation,
  formatCommentCountLabel,
  isAgentReplyQuoteRef,
} from './reviewComments'

export interface PendingSend {
  text: string
  at: number
  attachments?: UserAttachment[]
  reviewComments?: MessageReviewComment[]
  quoteRefs?: MessageQuoteRef[]
  inputId?: string
}

const calcElapsed = (startAt: number, endAt: number): number => Math.max(1, Math.round((endAt - startAt) / 1000))

/**
 * Elapsed whole seconds from `startAt`, aligned to exact half-second rounding boundaries so the display ticks smoothly
 * (`1s` → `2s` at 1.5s, then every 1.0s) and matches `Math.round((endedAt - startedAt) / 1000)` on completion.
 */
export function useElapsedSeconds(startAt: number, active = true): number {
  const [secs, setSecs] = useState(() => calcElapsed(startAt, Date.now()))
  useEffect(() => {
    if (!active) return
    let timer = 0
    const tick = () => {
      const now = Date.now()
      const cur = calcElapsed(startAt, now)
      setSecs((prev) => (prev === cur ? prev : cur))
      const nextAt = startAt + (cur + 0.5) * 1000
      timer = window.setTimeout(tick, Math.max(50, nextAt - now + 10))
    }
    tick()
    return () => window.clearTimeout(timer)
  }, [startAt, active])
  return secs
}

export const PendingWorkHeader = memo(function PendingWorkHeader({
  at,
  turn,
  bot = false,
}: {
  at: number
  turn?: number
  bot?: boolean
}) {
  const t = useT()
  const secs = useElapsedSeconds(at, true)
  const duration = secs >= 60 ? t('cx.turn.duration.minutes', { m: Math.floor(secs / 60), s: secs % 60 }) : t('cx.turn.duration.seconds', { s: secs })
  if (bot) {
    return (
      <div
        className="cx-turn-header is-running is-bot-pending is-bot-drawer-head"
        role="status"
        aria-busy="true"
        data-pending-working=""
        data-pending-turn={turn}
      >
        <span className="cx-turn-label">
          <StateDot state="ongoing" />
          <span className="cx-bot-turn-headline">{t('chat.thinking')}</span>
        </span>
        <span className="cx-bot-turn-meta">
          <span className="cx-bot-turn-dur">{t('cx.bot.turn.worked', { duration })}</span>
        </span>
      </div>
    )
  }
  return (
    <div
      className="cx-turn-header is-running"
      role="status"
      aria-busy="true"
      data-pending-working=""
      data-pending-turn={turn}
    >
      <span className="cx-turn-label"><StateDot state="ongoing" />{t('cx.turn.workingWithDuration', { duration })}</span>
    </div>
  )
})

function OptimisticAttachmentChip({ a }: { a: UserAttachment }) {
  const isImg = isImageAttachment(a)
  const canFetchLive = Boolean(a.ref || (getHub() && a.id))
  const [blobUrl, setBlobUrl] = useState<string | null>(() => (
    isImg && !a.preview && canFetchLive ? peekAttachmentBlobUrl(a.id) : null
  ))
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setBlobUrl(isImg && !a.preview && canFetchLive ? peekAttachmentBlobUrl(a.id) : null)
    setFailed(false)
  }, [isImg, a.id, a.ref, a.preview, canFetchLive])

  useEffect(() => {
    if (!isImg || a.preview) return
    let dead = false
    let localCreated: string | null = null
    if (canFetchLive) {
      const cached = peekAttachmentBlobUrl(a.id)
      if (cached) {
        setBlobUrl((prev) => (prev === cached ? prev : cached))
        return
      }
      void fetchAttachmentBlobUrl(a.id, a.ref)
        .then((u) => { if (!dead) setBlobUrl(u) })
        .catch(() => { if (!dead) setFailed(true) })
    } else if (a.id) {
      void loadDraftBlob(a.id).then((rec) => {
        if (dead || !rec || typeof URL.createObjectURL !== 'function') return
        localCreated = URL.createObjectURL(rec.blob)
        setBlobUrl(localCreated)
      })
    }
    return () => {
      dead = true
      if (localCreated && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(localCreated)
    }
  }, [isImg, a.preview, a.ref, a.id, canFetchLive])

  const src = !failed ? (a.preview || blobUrl) : null
  return (
    <span className={cx('cx-att-chip', isImg && src && 'is-image')}>
      {src ? <img src={src} alt={a.name} decoding="sync" onError={() => setFailed(true)} /> : <FileText size={13} aria-hidden />}
      <span className="clamp-1">{a.name}</span>
    </span>
  )
}

function OptimisticCopyButton({ text }: { text: string }) {
  const { toast } = useStore()
  const t = useT()
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => () => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
  }, [])

  const onCopy = useCallback(() => {
    void copyText(text).then((ok) => {
      toast(t(ok ? 'cx.copied' : 'sources.copyFailed'))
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
    <div className="cx-user-actions">
      <button
        type="button"
        className={cx('cx-act', copied && 'is-copied')}
        onClick={onCopy}
        aria-label={t(copied ? 'cx.copied' : 'cx.copy')}
        title={t(copied ? 'cx.copied' : 'cx.copy')}
      >
        {copied ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
      </button>
    </div>
  )
}

/** Optimistic user bubble matching `UserMsg`'s exact class/margin contract so replacing it on echo causes 0px shift. */
export const OptimisticBubble = memo(function OptimisticBubble({
  text,
  attachments,
  reviewComments,
  quoteRefs,
  currentSessionId,
  onOpenUrl,
  onOpenSession,
}: {
  text: string
  attachments?: UserAttachment[]
  reviewComments?: MessageReviewComment[]
  quoteRefs?: MessageQuoteRef[]
  currentSessionId?: string
  onOpenUrl?: (url: string) => void
  onOpenSession?: (sessionId: string) => void
}) {
  const t = useT()
  const reviewCtx = useReviewAnnotationContext()
  const hasComments = Boolean(reviewComments?.length)
  const hasQuotes = Boolean(quoteRefs?.length)
  const hasBelowComments = hasQuotes || Boolean(attachments?.length) || Boolean(text)
  return (
    <div className="chat-msg chat-msg-you" data-pending-send="">
      <UserMessageBubble className="cx-user-bubble">
        {hasComments && reviewComments ? (
          <button
            type="button"
            className={cx('aa-rc-bubble-trigger', !hasBelowComments && 'is-only')}
            data-testid="user-bubble-comments-trigger"
            onClick={() => reviewCtx?.openSentCommentsModal(reviewComments)}
          >
            <MessageSquare size={14} strokeWidth={1.9} aria-hidden />
            <span>{formatCommentCountLabel(reviewComments.length)}</span>
          </button>
        ) : null}
        {hasQuotes && quoteRefs ? (
          <div className={cx('aa-rc-bubble-quotes', !attachments?.length && !text && 'is-only')}>
            {quoteRefs.map((qt) => {
              const isReply = isAgentReplyQuoteRef(qt)
              const replyLabel = t('wb.rc.agentReplySource')
              const name = isReply ? replyLabel : annotationFileName(qt.path, qt.fileName)
              const loc = isReply ? '' : formatAnnotationLocation(qt)
              return (
                <button
                  key={qt.id}
                  type="button"
                  className={cx('aa-rc-bubble-quote-btn', isReply && 'is-agent-reply')}
                  data-quote-source={isReply ? 'agent_reply' : 'file'}
                  title={isReply ? `${replyLabel}\n${qt.quote}` : `${qt.path}${loc ? ` (${loc})` : ''}\n${qt.quote}`}
                  onClick={() => {
                    if (isReply) {
                      reviewCtx?.jumpToAgentReply?.({
                        messageId: extractAgentReplyMessageId(qt),
                        seq: qt.turnSeq,
                        quote: qt.quote,
                      })
                      return
                    }
                    reviewCtx?.jumpToAnnotation({
                      path: qt.path,
                      ...(qt.lineStart !== undefined ? { line: qt.lineStart } : {}),
                      ...(qt.page !== undefined ? { page: qt.page } : {}),
                      quote: qt.quote,
                      ...(qt.deviceId ? { deviceId: qt.deviceId } : {}),
                      anchorId: qt.id,
                    })
                  }}
                >
                  {isReply ? (
                    <Quote size={12.5} strokeWidth={2} className="aa-rc-reply-quote-ic" aria-hidden />
                  ) : (
                    <AnnotationFileIcon fileName={name} size={13} />
                  )}
                  <span className="aa-rc-quote-loc">{loc ? `${name}:${loc}` : name}</span>
                  <span className="aa-rc-quote-excerpt">“{qt.quote}”</span>
                </button>
              )
            })}
          </div>
        ) : null}
        {attachments?.length ? (
          <div className={cx('cx-att-row', !text && 'is-only')}>
            {attachments.map((a) => <OptimisticAttachmentChip key={a.id} a={a} />)}
          </div>
        ) : null}
        {text ? <PlainTextWithLinks text={text} currentSessionId={currentSessionId} onOpenUrl={onOpenUrl} onOpenSession={onOpenSession} /> : null}
      </UserMessageBubble>
      {text ? <OptimisticCopyButton text={text} /> : null}
    </div>
  )
})

export function OptimisticSend({
  text,
  attachments,
  reviewComments,
  quoteRefs,
  at,
  showHeader = true,
  showBubble = true,
  currentSessionId,
  onOpenUrl,
  onOpenSession,
}: PendingSend & {
  showHeader?: boolean
  showBubble?: boolean
  currentSessionId?: string
  onOpenUrl?: (url: string) => void
  onOpenSession?: (sessionId: string) => void
}) {
  if (!showBubble && !showHeader) return null
  return (
    <div className="cx-pending-send" data-pending-send="">
      {showBubble && (
        <OptimisticBubble
          text={text}
          attachments={attachments}
          reviewComments={reviewComments}
          quoteRefs={quoteRefs}
          currentSessionId={currentSessionId}
          onOpenUrl={onOpenUrl}
          onOpenSession={onOpenSession}
        />
      )}
      {showHeader && <PendingWorkHeader at={at} />}
    </div>
  )
}
