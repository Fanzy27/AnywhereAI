/**
 * Optimistic send: the moment the user hits send, paint their bubble and a ticking "working" header — before the hub has
 * acknowledged the message, before the device has opened an engine and before any turn event exists. Real events replace
 * these as soon as they arrive (the caller drops the pending state once the echoed user message is in the fold).
 */
import { useEffect, useState } from 'react'
import { StateDot, UserMessageBubble } from '@deepseek-ai/dsh-client-ui-primitives'
import { useT } from '../../lib/i18n'

export interface PendingSend { text: string; at: number }

export function PendingWorkHeader({ at, turn }: { at: number; turn?: number }) {
  const t = useT()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(id) }, [])
  const secs = Math.max(1, Math.round((now - at) / 1000))
  const duration = secs >= 60 ? t('cx.turn.duration.minutes', { m: Math.floor(secs / 60), s: secs % 60 }) : t('cx.turn.duration.seconds', { s: secs })
  return (
    <div className="cx-turn-header is-running" role="status" aria-busy="true" data-pending-working="" data-pending-turn={turn}>
      <span className="cx-turn-label"><StateDot state="ongoing" />{t('cx.turn.workingWithDuration', { duration })}</span>
    </div>
  )
}

export function OptimisticSend({ text, at, showHeader = true, showBubble = true }: PendingSend & { showHeader?: boolean; showBubble?: boolean }) {
  if (!showBubble && !showHeader) return null
  return (
    <div className="cx-pending-send" data-pending-send="">
      {showBubble && <div className="chat-msg chat-msg-you"><UserMessageBubble className="cx-user-bubble">{text}</UserMessageBubble></div>}
      {showHeader && <PendingWorkHeader at={at} />}
    </div>
  )
}
