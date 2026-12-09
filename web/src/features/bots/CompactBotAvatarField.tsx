/**
 * Compact Name + Clickable Avatar button row (Plan B compact header).
 * Collapses the 130px Quiet Cat grid behind a single 38x38 avatar trigger next to the name input,
 * keeping Create Bot and Bot Settings within one clean viewport on both desktop and mobile.
 */
import { useState } from 'react'
import { BotAvatarPicker, BotCatIcon, cx, isImeEvent, type BotAvatarSpec } from '../../ui'
import { useT } from '../../lib/i18n'
import './bot-executors.css'

export function CompactBotAvatarField({
  id,
  name,
  onNameChange,
  placeholder,
  avatar,
  onAvatarChange,
  showAvatar = true,
  disabled = false,
  autoFocus = false,
  required = false,
  maxLength = 80,
  inputTestId,
  label,
}: {
  id: string
  name: string
  onNameChange: (next: string) => void
  placeholder: string
  avatar: BotAvatarSpec
  onAvatarChange: (next: BotAvatarSpec) => void
  showAvatar?: boolean
  disabled?: boolean
  autoFocus?: boolean
  required?: boolean
  maxLength?: number
  inputTestId?: string
  label: string
}) {
  const t = useT()
  const [pickerOpen, setPickerOpen] = useState(false)

  return (
    <div className="bot-compact-ident">
      <div className="bot-compact-ident-row">
        {showAvatar && (
          <button
            type="button"
            className={cx('bot-compact-av-btn', pickerOpen && 'is-open')}
            disabled={disabled}
            aria-expanded={pickerOpen}
            aria-label={t('chat.bot.avatar')}
            title={t('chat.bot.avatar')}
            data-testid="bot-avatar-toggle"
            onClick={() => setPickerOpen((v) => !v)}
          >
            <BotCatIcon pose={avatar.pose} tone={avatar.tone} size={22} />
          </button>
        )}
        <div className="bot-compact-name-wrap">
          <label className="field-label" htmlFor={id}>{label}</label>
          <input
            id={id}
            type="text"
            className="input"
            value={name}
            maxLength={maxLength}
            required={required}
            autoFocus={autoFocus}
            data-autofocus={autoFocus ? '' : undefined}
            data-testid={inputTestId}
            placeholder={placeholder}
            disabled={disabled}
            onChange={(e) => onNameChange(e.target.value)}
            onKeyDown={(e) => { if (isImeEvent(e)) e.stopPropagation() }}
          />
        </div>
      </div>
      {showAvatar && pickerOpen && (
        <div className="bot-compact-av-panel">
          <BotAvatarPicker value={avatar} disabled={disabled} onChange={onAvatarChange} />
        </div>
      )}
    </div>
  )
}
