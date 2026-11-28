/**
 * Shared appearance & daily-digest controls reused across First-Run Onboarding,
 * Mobile Onboarding, and Settings (Appearance / DailyDigest) so every place stays consistent.
 */
import { Monitor, Moon, Sun } from 'lucide-react'
import { Check } from '../../ui/icons'
import { cx } from '../../ui'
import { useT } from '../../lib/i18n'
import type { AccentId, ThemePref } from '../../data/types'

export interface AccentSwatch {
  id: AccentId
  light: string
  dark: string
  paperLight: string
  paperDark: string
}

export const ACCENT_SWATCHES: readonly AccentSwatch[] = [
  { id: 'ink', light: '#171717', dark: '#f0f0f0', paperLight: '#f5f5f5', paperDark: '#242424' },
  { id: 'terracotta', light: '#c25936', dark: '#e48a6b', paperLight: '#f6e7e0', paperDark: '#36231c' },
  { id: 'sage', light: '#245c49', dark: '#7ec7a8', paperLight: '#dfeee7', paperDark: '#1c2f27' },
  { id: 'cobalt', light: '#2556bd', dark: '#80afff', paperLight: '#e2eafb', paperDark: '#1c283e' },
  { id: 'iris', light: '#5946a6', dark: '#b8a8f2', paperLight: '#eae5fa', paperDark: '#29223f' },
]

export const DAILY_TIME_PRESETS: readonly { time: string; labelKey: string }[] = [
  { time: '20:00', labelKey: 'first.daily.preset.2000' },
  { time: '21:30', labelKey: 'first.daily.preset.2130' },
  { time: '22:30', labelKey: 'first.daily.preset.2230' },
  { time: '23:00', labelKey: 'first.daily.preset.2300' },
]

export function AccentSwatchPicker({
  value,
  onChange,
  label,
  compact = false,
}: {
  value: AccentId
  onChange: (v: AccentId) => void
  label: string
  compact?: boolean
}) {
  const t = useT()
  return (
    <div className={cx('look-swatches', compact && 'is-compact')} role="radiogroup" aria-label={label}>
      {ACCENT_SWATCHES.map((s) => {
        const active = value === s.id
        const name = t(`settings.look.accent.${s.id}`)
        return (
          <button
            key={s.id}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={name}
            title={name}
            className={cx('look-swatch', active && 'is-on')}
            onClick={() => onChange(s.id)}
          >
            <span
              className="look-swatch-orb"
              style={{
                ['--sw-light' as string]: s.light,
                ['--sw-dark' as string]: s.dark,
                ['--sw-paper-light' as string]: s.paperLight,
                ['--sw-paper-dark' as string]: s.paperDark,
              }}
              aria-hidden
            >
              {active && <Check size={11} strokeWidth={2.8} />}
            </span>
            {!compact && <span className="look-swatch-name">{name}</span>}
          </button>
        )
      })}
    </div>
  )
}

export function ThemeModePicker({
  value,
  onChange,
  label,
  compact = false,
}: {
  value: ThemePref
  onChange: (v: ThemePref) => void
  label: string
  compact?: boolean
}) {
  const t = useT()
  const items: { value: ThemePref; icon: typeof Sun; key: string }[] = [
    { value: 'system', icon: Monitor, key: 'settings.look.theme.system' },
    { value: 'light', icon: Sun, key: 'settings.look.theme.light' },
    { value: 'dark', icon: Moon, key: 'settings.look.theme.dark' },
  ]
  return (
    <div className={cx('look-modes', compact && 'is-compact')} role="radiogroup" aria-label={label}>
      {items.map(({ value: v, icon: Icon, key }) => {
        const active = value === v
        const text = t(key)
        return (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={text}
            title={text}
            className={cx('look-mode', active && 'is-on')}
            onClick={() => onChange(v)}
          >
            <Icon size={14} strokeWidth={1.85} aria-hidden />
            {!compact && <span>{text}</span>}
          </button>
        )
      })}
    </div>
  )
}
