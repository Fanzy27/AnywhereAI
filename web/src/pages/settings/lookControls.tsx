/**
 * Shared appearance & daily-digest controls reused across First-Run Onboarding,
 * Mobile Onboarding, and Settings (Appearance / DailyDigest) so every place stays consistent.
 */
import { Monitor, Moon, Sun } from 'lucide-react'
import { Check } from '../../ui/icons'
import { cx } from '../../ui'
import { useT } from '../../lib/i18n'
import type { AccentId, ThemePref } from '../../data/types'
import type { MobileInboxStyle, SidebarStyle } from './prefs'

export interface AccentSwatch {
  id: AccentId
  light: string
  dark: string
  paperLight: string
  paperDark: string
}

export const ACCENT_SWATCHES: readonly AccentSwatch[] = [
  { id: 'ink', light: '#181818', dark: '#4d8ef7', paperLight: '#ededed', paperDark: '#111115' },
  { id: 'terracotta', light: '#c25936', dark: '#e48a6b', paperLight: '#f3e4dc', paperDark: '#261a16' },
  { id: 'sage', light: '#245c49', dark: '#7ec7a8', paperLight: '#dcece4', paperDark: '#16241f' },
  { id: 'cobalt', light: '#2556bd', dark: '#73adff', paperLight: '#dfe8fa', paperDark: '#16233d' },
  { id: 'iris', light: '#5946a6', dark: '#b8a8f2', paperLight: '#e7e2f8', paperDark: '#221c33' },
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

export function SidebarStylePicker({
  value,
  onChange,
  label,
}: {
  value: SidebarStyle
  onChange: (v: SidebarStyle) => void
  label: string
}) {
  const t = useT()
  const items: { value: SidebarStyle; titleKey: string; descKey: string }[] = [
    { value: 'cards', titleKey: 'settings.look.sidebarStyle.cards', descKey: 'settings.look.sidebarStyle.cards.desc' },
    { value: 'rail', titleKey: 'settings.look.sidebarStyle.rail', descKey: 'settings.look.sidebarStyle.rail.desc' },
  ]
  return (
    <div className="look-sidebar-styles" role="radiogroup" aria-label={label}>
      {items.map(({ value: v, titleKey, descKey }) => {
        const active = value === v
        const title = t(titleKey)
        const desc = t(descKey)
        return (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={active}
            className={cx('look-sidebar-opt', active && 'is-on')}
            onClick={() => onChange(v)}
          >
            <span className={cx('look-sidebar-glyph', `is-${v}`)} aria-hidden>
              {v === 'cards' ? (
                <svg viewBox="0 0 64 40" fill="none">
                  <rect x="3" y="3" width="58" height="27" rx="5" className="lsg-card" />
                  <circle cx="11" cy="9.5" r="2" className="lsg-strong" />
                  <rect x="16" y="8" width="24" height="3" rx="1.5" className="lsg-strong" />
                  <line x1="8" y1="14.5" x2="56" y2="14.5" className="lsg-line" />
                  <circle cx="11" cy="19.5" r="1.7" className="lsg-accent" />
                  <rect x="16" y="18.2" width="30" height="2.6" rx="1.3" className="lsg-mid" />
                  <circle cx="11" cy="25.2" r="1.5" className="lsg-muted" />
                  <rect x="16" y="24" width="22" height="2.4" rx="1.2" className="lsg-muted" />
                  <circle cx="11" cy="35" r="1.6" className="lsg-muted" />
                  <rect x="16" y="33.8" width="18" height="2.4" rx="1.2" className="lsg-muted" />
                </svg>
              ) : (
                <svg viewBox="0 0 64 40" fill="none">
                  <circle cx="11" cy="8.5" r="2" className="lsg-strong" />
                  <rect x="16" y="7" width="25" height="3" rx="1.5" className="lsg-strong" />
                  <line x1="11" y1="13" x2="11" y2="30" className="lsg-rail" />
                  <circle cx="18" cy="16.5" r="1.7" className="lsg-accent" />
                  <rect x="23" y="15.2" width="29" height="2.6" rx="1.3" className="lsg-mid" />
                  <circle cx="18" cy="22.5" r="1.5" className="lsg-muted" />
                  <rect x="23" y="21.3" width="24" height="2.4" rx="1.2" className="lsg-muted" />
                  <circle cx="18" cy="28.3" r="1.5" className="lsg-muted" />
                  <rect x="23" y="27.1" width="19" height="2.4" rx="1.2" className="lsg-muted" />
                  <circle cx="11" cy="35.5" r="1.6" className="lsg-muted" />
                  <rect x="16" y="34.3" width="18" height="2.4" rx="1.2" className="lsg-muted" />
                </svg>
              )}
            </span>
            <span className="look-sidebar-copy">
              <span className="look-sidebar-title">
                <span>{title}</span>
                {active && <Check size={12} strokeWidth={2.5} className="look-sidebar-check" aria-hidden />}
              </span>
              <span className="look-sidebar-desc">{desc}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

export function MobileInboxStylePicker({
  value,
  onChange,
  label,
}: {
  value: MobileInboxStyle
  onChange: (v: MobileInboxStyle) => void
  label: string
}) {
  const t = useT()
  const items: { value: MobileInboxStyle; titleKey: string; descKey: string }[] = [
    { value: 'cards', titleKey: 'settings.look.mobileInboxStyle.cards', descKey: 'settings.look.mobileInboxStyle.cards.desc' },
    { value: 'compact', titleKey: 'settings.look.mobileInboxStyle.compact', descKey: 'settings.look.mobileInboxStyle.compact.desc' },
    { value: 'project', titleKey: 'settings.look.mobileInboxStyle.project', descKey: 'settings.look.mobileInboxStyle.project.desc' },
    { value: 'focus', titleKey: 'settings.look.mobileInboxStyle.focus', descKey: 'settings.look.mobileInboxStyle.focus.desc' },
  ]
  return (
    <div className="look-inbox-styles" role="radiogroup" aria-label={label}>
      {items.map(({ value: v, titleKey, descKey }) => {
        const active = value === v
        const title = t(titleKey)
        const desc = t(descKey)
        return (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={active}
            data-inbox-style-opt={v}
            className={cx('look-sidebar-opt look-inbox-opt', active && 'is-on')}
            onClick={() => onChange(v)}
          >
            <span className={cx('look-sidebar-glyph', `is-inbox-${v}`)} aria-hidden>
              {v === 'cards' ? (
                <svg viewBox="0 0 64 40" fill="none">
                  <rect x="4" y="3" width="56" height="15" rx="4" className="lsg-card" />
                  <rect x="4" y="3" width="2.4" height="15" rx="1.2" className="lsg-terra" />
                  <rect x="9.5" y="6" width="4.5" height="4.5" rx="1.2" className="lsg-terra-soft" />
                  <rect x="16.5" y="7" width="16" height="2.4" rx="1.2" className="lsg-muted" />
                  <rect x="9.5" y="12.5" width="38" height="2.6" rx="1.3" className="lsg-strong" />
                  <rect x="4" y="21.5" width="56" height="15" rx="4" className="lsg-card" />
                  <rect x="9.5" y="24.5" width="4.5" height="4.5" rx="1.2" className="lsg-ok" />
                  <rect x="16.5" y="25.5" width="18" height="2.4" rx="1.2" className="lsg-muted" />
                  <rect x="9.5" y="31" width="34" height="2.6" rx="1.3" className="lsg-strong" />
                </svg>
              ) : v === 'compact' ? (
                <svg viewBox="0 0 64 40" fill="none">
                  <rect x="4" y="3" width="56" height="34" rx="5" className="lsg-card" />
                  <circle cx="10" cy="9" r="1.7" className="lsg-terra" />
                  <rect x="14.5" y="7.8" width="20" height="2.3" rx="1.15" className="lsg-muted" />
                  <rect x="9" y="12.4" width="38" height="2.5" rx="1.25" className="lsg-strong" />
                  <line x1="9" y1="17.5" x2="58" y2="17.5" className="lsg-line" />
                  <circle cx="10" cy="22" r="1.7" className="lsg-terra" />
                  <rect x="14.5" y="20.8" width="18" height="2.3" rx="1.15" className="lsg-muted" />
                  <rect x="9" y="25.2" width="34" height="2.5" rx="1.25" className="lsg-strong" />
                  <line x1="9" y1="30" x2="58" y2="30" className="lsg-line" />
                  <rect x="9" y="32.6" width="28" height="2.4" rx="1.2" className="lsg-mid" />
                </svg>
              ) : v === 'project' ? (
                <svg viewBox="0 0 64 40" fill="none">
                  <rect x="4" y="3" width="56" height="21" rx="4.5" className="lsg-card" />
                  <rect x="8.5" y="6.2" width="4" height="3.4" rx="1" className="lsg-mid" />
                  <rect x="14.5" y="6.6" width="20" height="2.6" rx="1.3" className="lsg-strong" />
                  <line x1="5" y1="12" x2="59" y2="12" className="lsg-line" />
                  <rect x="8.5" y="14.5" width="10" height="3.6" rx="1.4" className="lsg-terra-soft" />
                  <rect x="21" y="15" width="31" height="2.6" rx="1.3" className="lsg-strong" />
                  <rect x="8.5" y="19.8" width="10" height="2.4" rx="1.2" className="lsg-ok" />
                  <rect x="21" y="19.8" width="25" height="2.4" rx="1.2" className="lsg-mid" />
                  <rect x="4" y="27" width="56" height="10" rx="4" className="lsg-card" />
                  <rect x="8.5" y="30.5" width="10" height="3" rx="1.2" className="lsg-accent" />
                  <rect x="21" y="30.7" width="28" height="2.6" rx="1.3" className="lsg-strong" />
                </svg>
              ) : (
                <svg viewBox="0 0 64 40" fill="none">
                  <rect x="4" y="3" width="38" height="13" rx="3.5" className="lsg-card lsg-card-terra" />
                  <circle cx="9" cy="7.2" r="1.5" className="lsg-terra" />
                  <rect x="12.5" y="6.1" width="18" height="2.2" rx="1.1" className="lsg-strong" />
                  <rect x="8" y="10.8" width="26" height="2.1" rx="1" className="lsg-muted" />
                  <rect x="45" y="3" width="16" height="13" rx="3.5" className="lsg-card lsg-card-terra" />
                  <rect x="49" y="6.2" width="9" height="2.2" rx="1.1" className="lsg-strong" />
                  <rect x="4" y="19.5" width="56" height="17.5" rx="4.5" className="lsg-card" />
                  <circle cx="10.5" cy="24.5" r="2.3" className="lsg-ok" />
                  <rect x="15.5" y="23.3" width="34" height="2.4" rx="1.2" className="lsg-strong" />
                  <line x1="15.5" y1="28.3" x2="58" y2="28.3" className="lsg-line" />
                  <circle cx="10.5" cy="32.5" r="2.3" className="lsg-muted" />
                  <rect x="15.5" y="31.3" width="28" height="2.4" rx="1.2" className="lsg-mid" />
                </svg>
              )}
            </span>
            <span className="look-sidebar-copy">
              <span className="look-sidebar-title">
                <span>{title}</span>
                {active && <Check size={12} strokeWidth={2.5} className="look-sidebar-check" aria-hidden />}
              </span>
              <span className="look-inbox-desc">{desc}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}
