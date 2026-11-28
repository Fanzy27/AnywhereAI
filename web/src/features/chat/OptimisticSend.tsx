/**
 * Optimistic send: the moment the user hits send, paint their bubble and a ticking "working" header — before the hub has
 * acknowledged the message, before the device has opened an engine and before any turn event exists. Real events replace
 * these as soon as they arrive (the caller drops the pending state once the echoed user message is in the fold).
 */
import { memo, useEffect, useState } from 'react'
import { FileText } from 'lucide-react'
import { StateDot, UserMessageBubble } from '@deepseek-ai/dsh-client-ui-primitives'
import type { UserAttachment } from '../../lib/agentEvents'
import { useT } from '../../lib/i18n'

export interface PendingSend { text: string; at: number; attachments?: UserAttachment[] }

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
  return (
    <div
      className={bot ? 'cx-turn-header is-running is-bot-pending' : 'cx-turn-header is-running'}
      role="status"
      aria-busy="true"
      data-pending-working=""
      data-pending-turn={turn}
    >
      <span className="cx-turn-label"><StateDot state="ongoing" />{t('cx.turn.workingWithDuration', { duration })}</span>
    </div>
  )
})

/** Optimistic user bubble matching `UserMsg`'s exact class/margin contract so replacing it on echo causes 0px shift. */
export const OptimisticBubble = memo(function OptimisticBubble({ text, attachments }: { text: string; attachments?: UserAttachment[] }) {
  return (
    <div className="chat-msg chat-msg-you" data-pending-send="">
      <UserMessageBubble className="cx-user-bubble">
        {attachments?.length ? (
          <div className="cx-att-row">
            {attachments.map((a) => (
              <span key={a.id} className="cx-att-chip">
                {a.preview ? <img src={a.preview} alt="" /> : <FileText size={13} aria-hidden />}
                <span className="clamp-1">{a.name}</span>
              </span>
            ))}
          </div>
        ) : null}
        {text}
      </UserMessageBubble>
    </div>
  )
})

export function OptimisticSend({ text, attachments, at, showHeader = true, showBubble = true }: PendingSend & { showHeader?: boolean; showBubble?: boolean }) {
  if (!showBubble && !showHeader) return null
  return (
    <div className="cx-pending-send" data-pending-send="">
      {showBubble && <div className="chat-msg chat-msg-you"><UserMessageBubble className="cx-user-bubble">{attachments?.length ? <div className="cx-att-row">{attachments.map((a) => <span key={a.id} className="cx-att-chip">{a.preview ? <img src={a.preview} alt="" /> : <FileText size={13} aria-hidden />}<span className="clamp-1">{a.name}</span></span>)}</div> : null}{text}</UserMessageBubble></div>}
      {showHeader && <PendingWorkHeader at={at} />}
    </div>
  )
}
