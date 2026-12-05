/**
 * Shared appearance & daily-digest controls reused across First-Run Onboarding,
 * Mobile Onboarding, and Settings (Appearance / DailyDigest) so every place stays consistent.
 */
import { ArrowUp, ChevronDown, Globe, Home, Inbox, MessageCircle, Mic, Monitor, Moon, MoreHorizontal, Plus, Sun, Terminal } from 'lucide-react'
import { AiMark, Check } from '../../ui/icons'
import { cx } from '../../ui'
import { useT } from '../../lib/i18n'
import type { AccentId, Lang, ThemePref } from '../../data/types'
import type { MobileInboxStyle, MobileLayoutStyle, SidebarStyle } from './prefs'

export interface AccentSwatch {
  id: AccentId
  light: string
  dark: string
  paperLight: string
  paperDark: string
}

export const ACCENT_SWATCHES: readonly AccentSwatch[] = [
  { id: 'ink', light: '#181818', dark: '#4d8ef7', paperLight: '#ededed', paperDark: '#111115' },
  { id: 'terracotta', light: '#aa4626', dark: '#e48a6b', paperLight: '#f3e4dc', paperDark: '#261a16' },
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

/**
 * Compact direct language switch (`中文 / EN`) shown in onboarding headers so first-run users
 * can switch UI language in one click without hunting inside the Appearance sheet.
 */
export function LangQuickSwitch({
  value,
  onChange,
  disabled = false,
  variant = 'minimal',
}: {
  value: Lang
  onChange: (v: Lang) => void
  disabled?: boolean
  variant?: 'minimal' | 'pill'
}) {
  const t = useT()
  return (
    <div
      className={cx('onb-lang-switch', `is-${variant}`)}
      role="group"
      aria-label={t('onboarding.s1.lang')}
      data-testid="onboarding-lang-switch"
    >
      <Globe size={variant === 'pill' ? 14 : 13} strokeWidth={1.85} className="onb-lang-switch-ic" aria-hidden />
      {([
        { id: 'zh', label: '中文', ariaLabel: '简体中文' },
        { id: 'en', label: 'EN', ariaLabel: 'English' },
      ] as const).map((opt) => {
        const active = value === opt.id
        return (
          <button
            key={opt.id}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            aria-label={opt.ariaLabel}
            data-lang-opt={opt.id}
            className={cx('onb-lang-switch-btn', active && 'is-on')}
            onClick={() => onChange(opt.id)}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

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

export function MobileLayoutStylePicker({
  value,
  onChange,
  label,
  variant = 'cards',
}: {
  value: MobileLayoutStyle
  onChange: (v: MobileLayoutStyle) => void
  label: string
  variant?: 'cards' | 'segmented'
}) {
  const t = useT()
  const items: { value: MobileLayoutStyle; titleKey: string; descKey: string; shortKey: string; isDefault?: boolean }[] = [
    {
      value: 'roster',
      titleKey: 'settings.look.mobileLayoutStyle.roster',
      descKey: 'settings.look.mobileLayoutStyle.roster.desc',
      shortKey: 'settings.look.mobileLayoutStyle.roster.short',
      isDefault: true,
    },
    {
      value: 'direct',
      titleKey: 'settings.look.mobileLayoutStyle.direct',
      descKey: 'settings.look.mobileLayoutStyle.direct.desc',
      shortKey: 'settings.look.mobileLayoutStyle.direct.short',
    },
  ]

  if (variant === 'segmented') {
    return (
      <div className="look-layout-seg" role="radiogroup" aria-label={label}>
        {items.map(({ value: v, titleKey, shortKey, isDefault }) => {
          const active = value === v
          return (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={active}
              data-mobile-layout-opt={v}
              className={cx('look-layout-seg-btn', active && 'is-on')}
              onClick={() => onChange(v)}
            >
              <span className="look-layout-seg-top">
                <span className="look-layout-seg-title">{t(titleKey)}</span>
                {isDefault && <span className="look-layout-seg-def">{t('mobileSetup.defaultTag')}</span>}
                {active && <Check size={13} strokeWidth={2.5} className="look-sidebar-check" aria-hidden />}
              </span>
              <span className="look-layout-seg-sub">{t(shortKey)}</span>
            </button>
          )
        })}
      </div>
    )
  }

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
            data-mobile-layout-opt={v}
            className={cx('look-sidebar-opt look-inbox-opt', active && 'is-on')}
            onClick={() => onChange(v)}
          >
            <span className={cx('look-sidebar-glyph', `is-mobile-layout-${v}`)} aria-hidden>
              {v === 'direct' ? (
                <svg viewBox="0 0 64 40" fill="none">
                  {/* Top horizontal keeper switcher pills */}
                  <rect x="4" y="3.5" width="18" height="6.5" rx="3.25" className="lsg-accent" />
                  <rect x="24" y="3.5" width="16" height="6.5" rx="3.25" className="lsg-card" />
                  <circle cx="37.5" cy="6.75" r="1.2" className="lsg-terra" />
                  <rect x="42" y="3.5" width="14" height="6.5" rx="3.25" className="lsg-card" />
                  {/* Continuous chat messages */}
                  <rect x="26" y="13" width="32" height="5.5" rx="2.75" className="lsg-strong" />
                  <rect x="6" y="21" width="38" height="3" rx="1.5" className="lsg-mid" />
                  <rect x="6" y="25.5" width="28" height="2.4" rx="1.2" className="lsg-muted" />
                  {/* Clean composer + 4-tab capsule dock */}
                  <rect x="6" y="30.5" width="52" height="6.5" rx="3.25" className="lsg-card" />
                  <circle cx="15" cy="33.75" r="1.3" className="lsg-accent" />
                  <circle cx="26.5" cy="33.75" r="1.3" className="lsg-terra" />
                  <circle cx="38" cy="33.75" r="1.3" className="lsg-muted" />
                  <circle cx="49" cy="33.75" r="1.3" className="lsg-muted" />
                </svg>
              ) : (
                <svg viewBox="0 0 64 40" fill="none">
                  {/* Pinned Chief hero card */}
                  <rect x="4" y="3" width="56" height="9.5" rx="3.5" className="lsg-card lsg-card-terra" />
                  <circle cx="10" cy="7.75" r="2.2" className="lsg-terra" />
                  <rect x="15" y="5.8" width="20" height="2.2" rx="1.1" className="lsg-strong" />
                  <rect x="15" y="9.1" width="30" height="1.8" rx="0.9" className="lsg-muted" />
                  {/* Clean Project Keepers group */}
                  <rect x="4" y="14.5" width="56" height="15" rx="3.5" className="lsg-card" />
                  <circle cx="10" cy="18.6" r="1.8" className="lsg-accent" />
                  <rect x="15" y="17.5" width="26" height="2.2" rx="1.1" className="lsg-strong" />
                  <line x1="15" y1="22" x2="57" y2="22" className="lsg-line" />
                  <circle cx="10" cy="25.8" r="1.8" className="lsg-ok" />
                  <rect x="15" y="24.7" width="22" height="2.2" rx="1.1" className="lsg-mid" />
                  {/* 4-tab capsule dock */}
                  <rect x="6" y="31.5" width="52" height="6" rx="3" className="lsg-card" />
                  <circle cx="15" cy="34.5" r="1.2" className="lsg-muted" />
                  <circle cx="26.5" cy="34.5" r="1.2" className="lsg-terra" />
                  <circle cx="38" cy="34.5" r="1.2" className="lsg-accent" />
                  <circle cx="49" cy="34.5" r="1.2" className="lsg-muted" />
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

/**
 * Clean, visual-first miniature phone screen diagram for onboarding ("Stage 2") so users grasp
 * Contacts-style ("roster") vs Chat-first ("direct") at a glance without reading paragraphs.
 */
export function MobileLayoutPreview({
  value,
  compact = false,
}: {
  value: MobileLayoutStyle
  compact?: boolean
}) {
  const t = useT()
  const isRoster = value === 'roster'
  const tabs = isRoster
    ? ([
        { id: 'today', label: t('nav.todayShort'), icon: Home, active: false },
        { id: 'inbox', label: t('nav.inbox'), icon: Inbox, active: false, badge: 1 },
        { id: 'chat', label: t('nav.keepers'), icon: MessageCircle, active: true },
        { id: 'more', label: t('nav.more'), icon: MoreHorizontal, active: false },
      ] as const)
    : ([
        { id: 'chat', label: t('nav.keepers'), icon: MessageCircle, active: true },
        { id: 'inbox', label: t('nav.inbox'), icon: Inbox, active: false, badge: 1 },
        { id: 'today', label: t('nav.todayShort'), icon: Home, active: false },
        { id: 'more', label: t('nav.more'), icon: MoreHorizontal, active: false },
      ] as const)

  return (
    <div
      className={cx('ml-preview', compact && 'is-compact')}
      data-testid="mobile-layout-preview"
      data-layout={value}
      aria-hidden="true"
    >
      <div className="ml-preview-phone">
        <span className="ml-preview-notch" />
        <div className="ml-preview-body">
          {isRoster ? (
            <div className="ml-pv-roster">
              <div className="ml-pv-title">{t('nav.keepers')}</div>

              <div className="ml-pv-chief">
                <span className="ml-pv-av is-chief">
                  <AiMark size={13} />
                  <span className="ml-pv-dot is-ok" />
                </span>
                <span className="ml-pv-copy">
                  <span className="ml-pv-row1">
                    <b>{t('mobileSetup.preview.chief')}</b>
                    <span className="ml-pv-bar is-xs" />
                  </span>
                  <span className="ml-pv-bar is-lg" />
                </span>
              </div>

              <div className="ml-pv-group">
                <div className="ml-pv-krow">
                  <span className="ml-pv-av is-proj">
                    <AiMark size={11} />
                    <span className="ml-pv-dot is-ok" />
                  </span>
                  <span className="ml-pv-copy">
                    <span className="ml-pv-row1">
                      <b>{t('mobileSetup.preview.proj')}</b>
                      <span className="ml-pv-dot-inline is-ok" />
                    </span>
                    <span className="ml-pv-bar is-md" />
                  </span>
                </div>
                {!compact && (
                  <div className="ml-pv-krow is-div">
                    <span className="ml-pv-av is-bot">
                      <AiMark size={11} />
                    </span>
                    <span className="ml-pv-copy">
                      <span className="ml-pv-row1">
                        <b>{t('mobileSetup.preview.bot')}</b>
                      </span>
                      <span className="ml-pv-bar is-sm" />
                    </span>
                  </div>
                )}
              </div>

              <div className="ml-pv-backstage">
                <span className="ml-pv-backstage-l">
                  <Terminal size={10} strokeWidth={2} />
                  <span>{t('mobileSetup.preview.backstage')}</span>
                </span>
                <ChevronDown size={11} />
              </div>
            </div>
          ) : (
            <div className="ml-pv-direct">
              <div className="ml-pv-rail">
                <span className="ml-pv-kpill is-on">
                  <AiMark size={10} />
                  <span>{t('mobileSetup.preview.chief')}</span>
                  <span className="ml-pv-dot-inline is-ok" />
                </span>
                <span className="ml-pv-kpill">
                  <span>{t('mobileSetup.preview.proj')}</span>
                  <span className="ml-pv-dot-inline is-ok" />
                </span>
                <span className="ml-pv-kpill is-muted">
                  <span>{t('mobileSetup.preview.bot')}</span>
                </span>
                <MoreHorizontal size={12} className="ml-pv-more-ic" />
              </div>

              <div className="ml-pv-msgs">
                <div className="ml-pv-ububble">
                  <span className="ml-pv-bar is-dark is-w72" />
                </div>
                <div className="ml-pv-breply">
                  <span className="ml-pv-bars">
                    <span className="ml-pv-bar is-dark is-w88" />
                    <span className="ml-pv-bar is-w55" />
                  </span>
                  <span className="ml-pv-approve">
                    <Check size={9} strokeWidth={2.8} />
                    {t('mobileSetup.preview.approve')}
                  </span>
                </div>
              </div>

              <div className="ml-pv-composer">
                <span className="ml-pv-cplus"><Plus size={10} /></span>
                <span className="ml-pv-cinput">
                  <span className="ml-pv-bar is-sm" />
                  <span className="ml-pv-cacts">
                    <Mic size={10} />
                    <span className="ml-pv-csend"><ArrowUp size={9} /></span>
                  </span>
                </span>
              </div>
            </div>
          )}

          <div className="ml-pv-tabbar">
            {tabs.map((tab) => {
              const Icon = tab.icon
              return (
                <span key={tab.id} className={cx('ml-pv-tab', tab.active && 'is-on')}>
                  <span className="ml-pv-tab-ic">
                    <Icon size={11} strokeWidth={2} />
                    {'badge' in tab && tab.badge ? <span className="ml-pv-tab-badge">{tab.badge}</span> : null}
                  </span>
                  <span>{tab.label}</span>
                </span>
              )
            })}
          </div>
        </div>
      </div>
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
