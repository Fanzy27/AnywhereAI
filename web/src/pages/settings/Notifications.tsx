import { BellRing, Smartphone } from 'lucide-react'
import { Button, Card, Pill, Segmented, SectionHeader } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { notifyNow } from '../../lib/native'
import { estimateInterruptions, setPrefs, usePrefs } from './prefs'
import { Row, Saved } from './shared'

export function Notifications() {
  const t = useT()
  const { quietHours, setQuietHours, toast } = useStore()
  const p = usePrefs()
  const est = estimateInterruptions(quietHours.from, quietHours.to, p.digests)
  const setQ = (patch: Partial<typeof quietHours>) => { setQuietHours({ ...quietHours, ...patch }); setPrefs({}, 'quiet') }

  const preview = (
    <Card className="settings-preview" role="group" aria-label={t('settings.notif.preview.title')}>
      <div className="eyebrow">{t('settings.notif.preview.title')}</div>
      <div className="settings-preview-n" aria-live="polite"><strong>{est.total}</strong><span>{t('settings.notif.preview.unit')}</span></div>
      <p className="muted">{t('settings.notif.preview.breakdown', { b: est.blocking, d: est.digests })}</p>
      <p className="settings-hint">{t('settings.notif.preview.note', { h: est.quiet })}</p>
    </Card>
  )

  return (
    <div className="settings-notif">
        <Card className="settings-card">
          <SectionHeader title={t('settings.notif.quiet.title')} sub={<span className="num">{quietHours.from} – {quietHours.to}</span>} />
          <div className="settings-time-pair">
            <div><label className="field-label" htmlFor="settings-q-from">{t('settings.notif.quiet.from')}</label><input id="settings-q-from" type="time" className="input" value={quietHours.from} onChange={(e) => e.target.value && setQ({ from: e.target.value })} /></div>
            <div><label className="field-label" htmlFor="settings-q-to">{t('settings.notif.quiet.to')}</label><input id="settings-q-to" type="time" className="input" value={quietHours.to} onChange={(e) => e.target.value && setQ({ to: e.target.value })} /></div>
            <Saved id="quiet" />
          </div>
          <p className="settings-hint">{t('settings.notif.quiet.hint')}</p>
          <Row label={t('settings.notif.digest.label')} hint={t('settings.notif.digest.hint')} savedId="digests">
            <Segmented<'1' | '2' | '3'> label={t('settings.notif.digest.label')} value={String(p.digests) as '1' | '2' | '3'}
              options={[{ value: '1', label: t('settings.notif.digest.n', { n: 1 }) }, { value: '2', label: t('settings.notif.digest.n', { n: 2 }) }, { value: '3', label: t('settings.notif.digest.n', { n: 3 }) }]}
              onChange={(v) => setPrefs({ digests: Number(v) as 1 | 2 | 3 }, 'digests')} />
          </Row>
        </Card>

        {preview}

        <Card className="settings-card">
          <SectionHeader title={t('settings.notif.levels.title')} sub={t('settings.notif.levels.sub')} />
          <ul className="settings-levels">
            {(['blocking', 'pending', 'fyi'] as const).map((k) => (
              <li key={k}>
                <div className="settings-level-head"><Pill tone={k === 'blocking' ? 'danger' : k === 'pending' ? 'warn' : undefined}>{t(`settings.notif.lv.${k}`)}</Pill><span className="settings-level-when">{t(`settings.notif.lv.${k}.when`)}</span></div>
                <p className="muted">{t(`settings.notif.lv.${k}.how`)}</p>
              </li>
            ))}
          </ul>
        </Card>

        <Card className="settings-card">
          <div className="row gap-3" style={{ alignItems: 'flex-start' }}>
            <span className="tile tile-info" aria-hidden><Smartphone size={18} strokeWidth={1.75} /></span>
            <div className="grow stack gap-1"><h3>{t('settings.notif.ios.title')}</h3><p className="muted">{t('settings.notif.ios.body')}</p></div>
          </div>
          <ol className="settings-steps">
            {[1, 2, 3].map((n) => <li key={n}><span className="settings-step-n" aria-hidden>{n}</span><span>{t(`settings.notif.ios.step${n}`)}</span></li>)}
          </ol>
          <Button icon={BellRing} onClick={async () => { const ok = await notifyNow('AnywhereAI', t('settings.notif.test.body')); toast(t(ok ? 'settings.notif.test.toast' : 'settings.notif.test.denied'), ok ? { tone: 'ok' } : {}) }}>{t('settings.notif.test')}</Button>
        </Card>
    </div>
  )
}
