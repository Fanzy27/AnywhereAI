/**
 * Conversation prompt shown inside Chief (Anywhere)'s chat when Chief is active in standby mode
 * without a configured Model API gateway & model.
 */
import { KeyRound, Settings2 } from 'lucide-react'
import { BrandIcon, Button } from '../../ui'
import { useT } from '../../lib/i18n'

export interface ChiefModelSetupCardProps {
  canOpenQuickModal: boolean
  onConfigure: () => void
  onOpenSettings: () => void
}

export function ChiefModelSetupCard({
  canOpenQuickModal,
  onConfigure,
  onOpenSettings,
}: ChiefModelSetupCardProps) {
  const t = useT()
  return (
    <div
      className="chat-chief-setup"
      data-testid="chief-awaiting-model-card"
      role="region"
      aria-label={t('chat.chief.needModelTitle')}
    >
      <div className="chat-chief-setup-mark" aria-hidden>
        <BrandIcon brand="anywhere" variant="mono" size={24} />
      </div>
      <h2 className="chat-chief-setup-title">{t('chat.chief.needModelTitle')}</h2>
      <p className="chat-chief-setup-body">{t('chat.chief.needModelBody')}</p>
      <div className="chat-chief-setup-actions">
        <Button
          variant="primary"
          size="md"
          icon={KeyRound}
          data-testid="chief-configure-model-btn"
          onClick={onConfigure}
        >
          {t('chat.chief.needModelCta')}
        </Button>
        {canOpenQuickModal && (
          <Button
            variant="ghost"
            size="md"
            icon={Settings2}
            data-testid="chief-open-settings-btn"
            onClick={onOpenSettings}
          >
            {t('chat.chief.needModelSettings')}
          </Button>
        )}
      </div>
    </div>
  )
}
