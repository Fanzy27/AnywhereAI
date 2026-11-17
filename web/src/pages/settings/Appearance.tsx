import { Card, Segmented } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import type { Lang, ThemePref } from '../../data/types'
import { applyFontSize, setPrefs, usePrefs, type FontSize } from './prefs'
import { Advanced, Row } from './shared'

export function Appearance() {
  const t = useT()
  const { theme, setTheme, lang, setLang } = useStore()
  const p = usePrefs()
  const langOpts = [{ value: 'ui', label: t('settings.look.lang.ui') }, { value: 'zh', label: t('settings.look.lang.zh') }, { value: 'en', label: t('settings.look.lang.en') }]
  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <Row label={t('settings.look.theme')} hint={t('settings.look.theme.hint')} savedId="theme">
          <Segmented<ThemePref> label={t('settings.look.theme')} value={theme}
            options={[{ value: 'system', label: t('settings.look.theme.system') }, { value: 'light', label: t('settings.look.theme.light') }, { value: 'dark', label: t('settings.look.theme.dark') }]}
            onChange={(v) => { setTheme(v); setPrefs({}, 'theme') }} />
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
        <Advanced title={t('settings.advanced')}>
          <Row label={t('settings.look.docLang')} hint={t('settings.look.docLang.hint')} savedId="docLang" htmlFor="settings-doclang">
            <select id="settings-doclang" className="select" value={p.docLang} onChange={(e) => setPrefs({ docLang: e.target.value as 'zh' | 'en' | 'ui' }, 'docLang')}>
              {langOpts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </Row>
          <Row label={t('settings.look.agentLang')} hint={t('settings.look.agentLang.hint')} savedId="agentLang" htmlFor="settings-agentlang">
            <select id="settings-agentlang" className="select" value={p.agentLang} onChange={(e) => setPrefs({ agentLang: e.target.value as 'zh' | 'en' | 'ui' }, 'agentLang')}>
              {langOpts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </Row>
        </Advanced>
      </Card>
    </div>
  )
}
