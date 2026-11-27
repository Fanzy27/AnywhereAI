import { Lock } from '../../ui/icons'
import { Button, Card, Pill, Progress, SectionHeader } from '../../ui'
import { useT } from '../../lib/i18n'
import { setPrefs, usePrefs, type Autonomy as A } from './prefs'
import { RadioGroup, Saved } from './shared'

const ADJUSTABLE = ['tidy', 'nextstep', 'event', 'draft', 'script'] as const
const LOCKED = ['send', 'spend', 'delete', 'control'] as const

export function Autonomy() {
  const t = useT()
  const p = usePrefs()
  const set = (k: string, v: A) => setPrefs({ autonomy: { ...p.autonomy, [k]: v } }, `auto-${k}`)
  const opts: { value: A; label: string }[] = [
    { value: 'ask', label: t('settings.auto.ask') }, { value: 'auto', label: t('settings.auto.auto') }, { value: 'notify', label: t('settings.auto.notify') },
  ]
  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <SectionHeader title={t('settings.auto.adjustable')} sub={t('settings.auto.adjustable.sub')} />
        <ul className="settings-auto-list">
          {ADJUSTABLE.map((k) => (
            <li key={k} className="settings-auto-row">
              <div className="settings-auto-text">
                <div className="settings-row-label"><span>{t(`settings.auto.kind.${k}`)}</span><Saved id={`auto-${k}`} /></div>
                <div className="settings-hint">{t(`settings.auto.kind.${k}.hint`)}</div>
              </div>
              <RadioGroup name={`auto-${k}`} label={t(`settings.auto.kind.${k}`)} value={p.autonomy[k] ?? 'ask'} options={opts} onChange={(v) => set(k, v)} />
            </li>
          ))}
        </ul>
        {p.autonomy.tidy === 'ask' && (
          <div className="settings-suggest">
            <span className="grow">{t('settings.auto.suggest')}</span>
            <Button size="sm" onClick={() => set('tidy', 'auto')}>{t('settings.auto.suggest.action')}</Button>
          </div>
        )}
      </Card>

      <Card className="settings-card">
        <SectionHeader title={t('settings.auto.locked')} sub={<span className="settings-lock-note">{t('settings.auto.locked.note')}</span>} />
        <ul className="settings-auto-list">
          {LOCKED.map((k) => (
            <li key={k} className="settings-auto-row">
              <div className="settings-auto-text">
                <div className="settings-row-label"><span>{t(`settings.auto.kind.${k}`)}</span></div>
                <div className="settings-hint">{t(`settings.auto.kind.${k}.hint`)}</div>
              </div>
              <Pill icon={Lock}>{t('settings.auto.lockedValue')}</Pill>
            </li>
          ))}
        </ul>
      </Card>

      <Card className="settings-card" flat>
        <div className="eyebrow">{t('settings.auto.calib.title')}</div>
        <p>{t('settings.auto.calib.body', { rate: 94, auto: 12, undone: 0 })}</p>
        <Progress value={0.94} tone="ok" />
      </Card>
    </div>
  )
}
