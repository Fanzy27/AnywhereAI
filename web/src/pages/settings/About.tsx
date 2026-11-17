import { Card } from '../../ui'
import { useT } from '../../lib/i18n'
import { APP_VERSION, DEVICE_ID, HUB_URL, LICENSES } from './data'

export function About() {
  const t = useT()
  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <dl className="settings-kv">
          <dt>{t('settings.about.version')}</dt><dd className="num">{APP_VERSION}</dd>
          <dt>{t('settings.about.deviceId')}</dt><dd><code>{DEVICE_ID}</code></dd>
          <dt>{t('settings.about.hub')}</dt><dd><code>{HUB_URL}</code></dd>
        </dl>
      </Card>
      <Card className="settings-card">
        <h3>{t('settings.about.licenses')}</h3>
        <p className="settings-hint">{t('settings.about.licenses.hint')}</p>
        <ul className="settings-licenses">{LICENSES.map((l) => <li key={l}>{l}</li>)}</ul>
      </Card>
    </div>
  )
}
