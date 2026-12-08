/**
 * Runtime Circuit Breaker alert banner for Bot sessions & Settings > Agents.
 * Shown whenever a Bot's non-DSH executor (`claude` / `codex`) loses mandatory capabilities at runtime.
 * Enforces Batch 3 Rule #5: explicit circuit-open state + one-click lossless fallback to server default (`dsh-builtin`).
 */
import { useState } from 'react'
import { AlertTriangle, RotateCcw, SlidersHorizontal } from 'lucide-react'
import { Button, Pill, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { errText } from '../live/errors'
import {
  collectBreakerIssues,
  fallbackBotToDefault,
  isBotCircuitOpen,
  type BotRegistryRecordView,
} from '../../lib/api/botExecutors'
import './bot-executors.css'

export function BotCircuitBreakerBanner({
  bot,
  compact = false,
  onFallbackDone,
  onOpenExecutors,
}: {
  bot: BotRegistryRecordView | null | undefined
  compact?: boolean
  onFallbackDone?: (updated: BotRegistryRecordView) => void
  onOpenExecutors?: () => void
}) {
  const t = useT()
  const { toast } = useStore()
  const [busy, setBusy] = useState(false)

  if (!bot || !isBotCircuitOpen(bot)) return null

  const breaker = bot.circuitBreaker
  const issues = collectBreakerIssues(breaker)

  const handleFallback = async () => {
    if (busy) return
    setBusy(true)
    try {
      const res = await fallbackBotToDefault(bot.id, 'user_one_click_circuit_breaker_fallback')
      toast(t('settings.botExec.fallback.done', { name: bot.name }), { tone: 'ok' })
      onFallbackDone?.(res.bot)
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={cx('bot-breaker-banner', compact && 'is-compact')}
      role="alert"
      data-testid="bot-circuit-breaker-banner"
      data-bot-id={bot.id}
    >
      <div className="bot-breaker-head">
        <div className="bot-breaker-title-row">
          <AlertTriangle size={16} aria-hidden />
          <span>{t('settings.botExec.breaker.title', { name: bot.name })}</span>
          <Pill tone="danger">{breaker?.code ?? 'E_BOT_CIRCUIT_OPEN'}</Pill>
        </div>
        {breaker?.receiptId && (
          <span className="settings-hint" style={{ fontSize: 11.5 }}>
            {t('settings.botExec.breaker.receipt', { id: breaker.receiptId })}
          </span>
        )}
      </div>

      <div className="bot-breaker-body">
        {breaker?.reason || t('settings.botExec.breaker.defaultReason')}
      </div>

      {issues.length > 0 && (
        <ul className="bot-breaker-issues" data-testid="bot-circuit-breaker-issues">
          {issues.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      )}

      <div className="bot-breaker-actions">
        <Button
          size="sm"
          variant="primary"
          icon={RotateCcw}
          disabled={busy}
          data-testid="bot-circuit-fallback-btn"
          onClick={() => void handleFallback()}
        >
          {busy ? t('settings.botExec.fallback.busy') : t('settings.botExec.fallback.btn')}
        </Button>
        {onOpenExecutors && (
          <Button size="sm" variant="ghost" icon={SlidersHorizontal} onClick={onOpenExecutors}>
            {t('settings.botExec.openDetails')}
          </Button>
        )}
      </div>
    </div>
  )
}
