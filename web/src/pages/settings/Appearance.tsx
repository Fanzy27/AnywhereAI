/** Settings > Appearance & language: only controls that genuinely take effect immediately. */
import { Card, Segmented } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import type { Lang } from '../../data/types'
import { applyFontSize, applySidebarStyle, setPrefs, usePrefs, type FontSize } from './prefs'
import { AccentSwatchPicker, SidebarStylePicker, ThemeModePicker } from './lookControls'
import { Row } from './shared'

export function Appearance() {
  const t = useT()
  const { theme, setTheme, accent, setAccent, lang, setLang } = useStore()
  const p = usePrefs()
  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <Row label={t('settings.look.theme')} hint={t('settings.look.theme.hint')} savedId="theme">
          <ThemeModePicker
            label={t('settings.look.theme')}
            value={theme}
            onChange={(v) => { setTheme(v); setPrefs({}, 'theme') }}
          />
        </Row>
        <Row label={t('settings.look.accent')} hint={t('settings.look.accent.hint')} savedId="accent">
          <AccentSwatchPicker
            label={t('settings.look.accent')}
            value={accent}
            onChange={(v) => { setAccent(v); setPrefs({}, 'accent') }}
          />
        </Row>
        <Row label={t('settings.look.sidebarStyle')} hint={t('settings.look.sidebarStyle.hint')} savedId="sidebarStyle">
          <SidebarStylePicker
            label={t('settings.look.sidebarStyle')}
            value={p.sidebarStyle}
            onChange={(v) => { applySidebarStyle(v); setPrefs({ sidebarStyle: v }, 'sidebarStyle') }}
          />
        </Row>
        <Row label={t('settings.look.lang')} hint={t('settings.look.lang.hint')} savedId="lang">
          <Segmented<Lang> label={t('settings.look.lang')} value={lang}
            options={[{ value: 'zh', label: '中文' }, { value: 'en', label: 'English' }]}
            onChange={(v) => { setLang(v); setPrefs({}, 'lang') }} />
        </Row>
        <Row label={t('settings.look.font')} hint={t('settings.look.font.hint')} savedId="font">
          <Segmented<FontSize> label={t('settings.look.font')} value={p.fontSize}
            options={[{ value: 'sm', label: t('settings.look.font.sm') }, { value: 'md', label: t('settings.look.font.md') }, { value: 'lg', label: t('settings.look.font.lg') }]}
            onChange={(v) => { applyFontSize(v); setPrefs({ fontSize: v }, 'font') }} />
        </Row>
        <p className={`settings-fs-sample is-${p.fontSize}`}>{t('settings.look.font.sample')}</p>
      </Card>
    </div>
  )
}
