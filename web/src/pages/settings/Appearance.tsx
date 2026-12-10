/** Settings > Appearance & language: only controls that genuinely take effect immediately. */
import { Button, Card, Segmented, Switch } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useMedia } from '../../lib/router'
import type { Lang } from '../../data/types'
import { electronPet } from '../../lib/desktopPet'
import {
  applyFontSize,
  applyMobileInboxStyle,
  applyMobileLayoutStyle,
  applySidebarStyle,
  getPrefs,
  setPrefs,
  usePrefs,
  type DesktopPetScale,
  type FontSize,
} from './prefs'
import { AccentSwatchPicker, MobileInboxStylePicker, MobileLayoutStylePicker, SidebarStylePicker, ThemeModePicker } from './lookControls'
import { Row } from './shared'

export function Appearance() {
  const t = useT()
  const { theme, setTheme, accent, setAccent, lang, setLang } = useStore()
  const isPhone = useMedia('(max-width: 719px)')
  const p = usePrefs()
  const petBridge = electronPet()

  const patchPet = (patch: Partial<typeof p.desktopPet>, flashId: string) => {
    const next = { ...getPrefs().desktopPet, ...patch }
    setPrefs({ desktopPet: next }, flashId)
    void petBridge?.configure(next)
  }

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
        {!isPhone && (
          <Row label={t('settings.look.sidebarStyle')} hint={t('settings.look.sidebarStyle.hint')} savedId="sidebarStyle">
            <SidebarStylePicker
              label={t('settings.look.sidebarStyle')}
              value={p.sidebarStyle}
              onChange={(v) => { applySidebarStyle(v); setPrefs({ sidebarStyle: v, sidebarStyleExplicit: true }, 'sidebarStyle') }}
            />
          </Row>
        )}
        {isPhone && (
          <>
            <Row label={t('settings.look.mobileLayoutStyle')} hint={t('settings.look.mobileLayoutStyle.hint')} savedId="mobileLayoutStyle">
              <MobileLayoutStylePicker
                label={t('settings.look.mobileLayoutStyle')}
                value={p.mobileLayoutStyle}
                onChange={(v) => { applyMobileLayoutStyle(v); setPrefs({ mobileLayoutStyle: v }, 'mobileLayoutStyle') }}
              />
            </Row>
            <Row label={t('settings.look.mobileInboxStyle')} hint={t('settings.look.mobileInboxStyle.hint')} savedId="mobileInboxStyle">
              <MobileInboxStylePicker
                label={t('settings.look.mobileInboxStyle')}
                value={p.mobileInboxStyle}
                onChange={(v) => { applyMobileInboxStyle(v); setPrefs({ mobileInboxStyle: v }, 'mobileInboxStyle') }}
              />
            </Row>
          </>
        )}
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

      {petBridge && (
        <Card className="settings-card">
          <Row label={t('settings.pet.enabled')} hint={t('settings.pet.enabled.hint')} savedId="petEnabled">
            <Switch
              checked={p.desktopPet.enabled}
              onChange={(v) => patchPet({ enabled: v }, 'petEnabled')}
              label={t('settings.pet.enabled')}
            />
          </Row>
          {p.desktopPet.enabled && (
            <>
              <Row label={t('settings.pet.scale')} hint={t('settings.pet.scale.hint')} savedId="petScale">
                <Segmented<DesktopPetScale>
                  label={t('settings.pet.scale')}
                  value={p.desktopPet.scale}
                  options={[
                    { value: 'sm', label: t('settings.pet.scale.sm') },
                    { value: 'md', label: t('settings.pet.scale.md') },
                    { value: 'lg', label: t('settings.pet.scale.lg') },
                  ]}
                  onChange={(v) => patchPet({ scale: v }, 'petScale')}
                />
              </Row>
              <Row label={t('settings.pet.proactive')} hint={t('settings.pet.proactive.hint')} savedId="petProactive">
                <Switch
                  checked={p.desktopPet.showProactivePill}
                  onChange={(v) => patchPet({ showProactivePill: v }, 'petProactive')}
                  label={t('settings.pet.proactive')}
                />
              </Row>
              <Row label={t('settings.pet.autoSleep')} hint={t('settings.pet.autoSleep.hint')} savedId="petAutoSleep">
                <Switch
                  checked={p.desktopPet.autoSleep}
                  onChange={(v) => patchPet({ autoSleep: v }, 'petAutoSleep')}
                  label={t('settings.pet.autoSleep')}
                />
              </Row>
              <Row label={t('settings.pet.reset')} hint={t('settings.pet.reset.hint')} savedId="petReset">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => { void petBridge.resetPosition(); setPrefs({}, 'petReset') }}
                >
                  {t('settings.pet.reset.btn')}
                </Button>
              </Row>
            </>
          )}
        </Card>
      )}
    </div>
  )
}
