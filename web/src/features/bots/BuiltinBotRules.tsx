/**
 * Built-in background bot custom prompt rule editor (`reporter` = 简报Bot, `monitor` = 信息源Bot).
 * Own work. Reusable across Settings > Agents, Settings > Daily, and Sources > MonitorCard.
 */
import { useEffect, useState, type KeyboardEvent } from 'react'
import { FileText, Radio, RefreshCw, RotateCcw, Save, SlidersHorizontal, Sparkles, Trash2 } from 'lucide-react'
import { AutoGrowTextarea, Button, Card, Overlay, Pill, SectionHeader, Segmented, Switch, cx, isImeEvent } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import {
  MAX_BUILTIN_BOT_RULE_CHARS,
  defaultBuiltinBotRule,
  isBuiltinBotRuleActive,
  saveBuiltinBotRule,
  useBuiltinBotRules,
  type BuiltinBotKey,
  type BuiltinBotRule,
} from '../../lib/api/builtinBotRules'
import './builtin-bot-rules.css'

const PRESET_KEYS: Record<BuiltinBotKey, readonly [string, string, string]> = {
  reporter: [
    'settings.botRules.reporter.preset1',
    'settings.botRules.reporter.preset2',
    'settings.botRules.reporter.preset3',
  ],
  monitor: [
    'settings.botRules.monitor.preset1',
    'settings.botRules.monitor.preset2',
    'settings.botRules.monitor.preset3',
  ],
}

export function BuiltinBotRuleEditor({
  botKey,
  compact = false,
  onSaved,
}: {
  botKey: BuiltinBotKey
  compact?: boolean
  onSaved?: (rule: BuiltinBotRule) => void
}) {
  const t = useT()
  const lang = useLang()
  const toast = useStore().toast
  const { rules, loading, error, refresh } = useBuiltinBotRules(true)
  const serverRule = rules?.[botKey] ?? defaultBuiltinBotRule(botKey)

  const [draftPrompt, setDraftPrompt] = useState(serverRule.prompt)
  const [draftEnabled, setDraftEnabled] = useState(serverRule.enabled)
  const [saving, setSaving] = useState(false)

  // Sync draft when switching bot or when server rule updates (e.g. initial load or saved elsewhere).
  useEffect(() => {
    setDraftPrompt(serverRule.prompt)
    setDraftEnabled(serverRule.enabled)
  }, [botKey, serverRule.prompt, serverRule.enabled, serverRule.updatedAt])

  const dirty = draftPrompt !== serverRule.prompt || draftEnabled !== serverRule.enabled
  const overLimit = draftPrompt.length > MAX_BUILTIN_BOT_RULE_CHARS
  const savedActive = isBuiltinBotRuleActive(serverRule)
  const hasSavedText = serverRule.prompt.trim().length > 0

  const statusTone: 'ok' | 'warn' | undefined = savedActive ? 'ok' : hasSavedText ? 'warn' : undefined
  const statusText = savedActive
    ? t('settings.botRules.status.active')
    : hasSavedText
      ? t('settings.botRules.status.disabled')
      : t('settings.botRules.status.empty')

  const BotIcon = botKey === 'reporter' ? FileText : Radio
  const botName = t(`settings.botRules.bot.${botKey}`)
  const botDesc = t(`settings.botRules.desc.${botKey}`)

  const commitSave = async (nextPrompt: string, nextEnabled: boolean) => {
    if (saving || nextPrompt.length > MAX_BUILTIN_BOT_RULE_CHARS) return
    setSaving(true)
    try {
      const saved = await saveBuiltinBotRule(botKey, { prompt: nextPrompt, enabled: nextEnabled })
      setDraftPrompt(saved.prompt)
      setDraftEnabled(saved.enabled)
      toast(t('settings.botRules.saved', { bot: botName }), { tone: 'ok' })
      onSaved?.(saved)
    } catch (e) {
      toast(
        t('settings.botRules.saveFailed') + (isApiError(e) ? ` · ${e.code}` : ''),
        { tone: 'danger' },
      )
    } finally {
      setSaving(false)
    }
  }

  const handleToggleEnabled = (nextEnabled: boolean) => {
    setDraftEnabled(nextEnabled)
    // If prompt text has no unsaved edits, persist the enable/disable switch immediately for crisp UX.
    if (draftPrompt === serverRule.prompt && !saving && rules !== null) {
      void commitSave(draftPrompt, nextEnabled)
    }
  }

  const appendPreset = (text: string) => {
    const bullet = `- ${text}`
    const trimmed = draftPrompt.trimEnd()
    const next = trimmed ? `${trimmed}\n${bullet}` : bullet
    if (next.length > MAX_BUILTIN_BOT_RULE_CHARS) return
    setDraftPrompt(next)
    if (!draftEnabled) setDraftEnabled(true)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeEvent(e)) return
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && dirty && !overLimit && !saving) {
      e.preventDefault()
      void commitSave(draftPrompt, draftEnabled)
    }
  }

  const updatedIso =
    typeof serverRule.updatedAt === 'number' && Number.isFinite(serverRule.updatedAt) && serverRule.updatedAt > 0
      ? new Date(serverRule.updatedAt).toISOString()
      : null

  return (
    <div className={cx('br-editor', compact && 'is-compact')}>
      <div className="br-head">
        <div className="br-head-left">
          <span className="br-bot-icon" aria-hidden>
            <BotIcon size={16} strokeWidth={1.85} />
          </span>
          <div className="br-head-copy">
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <strong className="br-bot-name">{botName}</strong>
              <Pill tone={statusTone}>{statusText}</Pill>
            </div>
            <p className="settings-hint br-bot-desc">{botDesc}</p>
          </div>
        </div>
        <div className="br-toggle">
          <span className="br-toggle-label">{t('settings.botRules.enable')}</span>
          <Switch
            checked={draftEnabled}
            onChange={handleToggleEnabled}
            label={t('settings.botRules.enableAria', { bot: botName })}
          />
        </div>
      </div>

      {error && !rules ? (
        <div className="settings-banner">
          <p className="settings-hint grow">{t('settings.botRules.loadFailed')}</p>
          <Button size="sm" icon={RefreshCw} onClick={() => void refresh()}>
            {t('live.server.browser.refresh')}
          </Button>
        </div>
      ) : loading && !rules ? (
        <p className="settings-hint">{t('common.loading')}</p>
      ) : (
        <>
          <div className="br-field">
            <label className="sr-only" htmlFor={`br-prompt-${botKey}`}>
              {t('settings.botRules.promptLabel', { bot: botName })}
            </label>
            <AutoGrowTextarea
              id={`br-prompt-${botKey}`}
              className="textarea br-textarea"
              minRows={compact ? 5 : 6}
              maxLength={MAX_BUILTIN_BOT_RULE_CHARS}
              value={draftPrompt}
              disabled={saving}
              onChange={(e) => setDraftPrompt(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={t(`settings.botRules.placeholder.${botKey}`)}
            />
          </div>

          <div className="br-presets">
            <span className="br-presets-label">
              <Sparkles size={13} aria-hidden />
              {t('settings.botRules.presetsLabel')}
            </span>
            <div className="br-presets-list">
              {PRESET_KEYS[botKey].map((key) => {
                const label = t(key)
                return (
                  <button
                    key={key}
                    type="button"
                    className="br-preset-chip"
                    disabled={saving}
                    onClick={() => appendPreset(label)}
                  >
                    + {label}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="br-footer">
            <div className="br-meta">
              <span className={cx('br-count', overLimit && 'is-over')}>
                {t('settings.botRules.charCount', { n: draftPrompt.length, max: MAX_BUILTIN_BOT_RULE_CHARS })}
              </span>
              {updatedIso && (
                <span className="br-updated">
                  · {t('settings.botRules.updatedAt', { time: relTime(updatedIso, lang) })}
                </span>
              )}
              <span className="br-effect-hint">· {t('settings.botRules.effectHint')}</span>
            </div>

            <div className="br-actions">
              {dirty ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={RotateCcw}
                  disabled={saving}
                  onClick={() => {
                    setDraftPrompt(serverRule.prompt)
                    setDraftEnabled(serverRule.enabled)
                  }}
                >
                  {t('settings.botRules.revert')}
                </Button>
              ) : draftPrompt.trim().length > 0 ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={Trash2}
                  disabled={saving}
                  onClick={() => void commitSave('', draftEnabled)}
                >
                  {t('settings.botRules.clear')}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="primary"
                icon={Save}
                disabled={saving || !dirty || overLimit}
                onClick={() => void commitSave(draftPrompt, draftEnabled)}
              >
                {saving ? t('settings.botRules.saving') : t('settings.botRules.save')}
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

export function BuiltinBotRulesCard({
  bots = ['reporter', 'monitor'],
}: {
  bots?: BuiltinBotKey[]
}) {
  const t = useT()
  const { rules } = useBuiltinBotRules(true)
  const [selected, setSelected] = useState<BuiltinBotKey>(bots[0] ?? 'reporter')
  const activeBot = bots.includes(selected) ? selected : (bots[0] ?? 'reporter')

  const single = bots.length === 1
  const title = single
    ? t(`settings.botRules.cardTitle.${activeBot}`)
    : t('settings.botRules.cardTitle.all')
  const sub = single
    ? t(`settings.botRules.cardSub.${activeBot}`)
    : t('settings.botRules.cardSub.all')

  return (
    <Card className="settings-card br-card" data-testid="builtin-bot-rules-card">
      <div className="br-card-top">
        <SectionHeader title={title} sub={sub} />
        {!single && (
          <Segmented<BuiltinBotKey>
            label={t('settings.botRules.selectBot')}
            value={activeBot}
            onChange={setSelected}
            options={bots.map((key) => {
              const active = isBuiltinBotRuleActive(rules?.[key])
              return {
                value: key,
                label: (
                  <span className="br-tab-label">
                    <span>{t(`settings.botRules.bot.${key}`)}</span>
                    {active && <span className="br-tab-dot" aria-hidden />}
                  </span>
                ),
              }
            })}
          />
        )}
      </div>
      <BuiltinBotRuleEditor botKey={activeBot} />
    </Card>
  )
}

export function BuiltinBotRulesModal({
  botKey,
  onClose,
}: {
  botKey: BuiltinBotKey | null
  onClose: () => void
}) {
  const t = useT()
  const title = botKey
    ? t('settings.botRules.modalTitle', { bot: t(`settings.botRules.bot.${botKey}`) })
    : ''
  return (
    <Overlay open={botKey !== null} onClose={onClose} title={title} wide>
      {botKey && <BuiltinBotRuleEditor botKey={botKey} compact />}
    </Overlay>
  )
}

export function BuiltinBotRuleTriggerButton({
  botKey,
  onClick,
  size = 'sm',
}: {
  botKey: BuiltinBotKey
  onClick: () => void
  size?: 'sm' | 'md'
}) {
  const t = useT()
  const { rules } = useBuiltinBotRules(true)
  const active = isBuiltinBotRuleActive(rules?.[botKey])
  return (
    <Button
      size={size}
      variant="ghost"
      icon={SlidersHorizontal}
      className={cx('br-trigger-btn', active && 'is-active')}
      onClick={onClick}
    >
      {active ? t('settings.botRules.triggerConfigured') : t('settings.botRules.trigger')}
    </Button>
  )
}
