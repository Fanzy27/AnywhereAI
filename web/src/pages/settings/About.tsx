/** Settings > About: real runtime hub URL, real desktop device ID (when available), version and open-source notices. */
import { useEffect, useState } from 'react'
import { Card } from '../../ui'
import { useT } from '../../lib/i18n'
import { useHub } from '../../lib/api'
import { APP_VERSION, LICENSES } from './data'

export function About() {
  const t = useT()
  const hub = useHub()
  const [deviceId, setDeviceId] = useState<string | null>(null)
  const [mode, setMode] = useState<'local' | 'remote' | null>(null)
  const [serverUrl, setServerUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!window.aaSetup) return
    let alive = true
    void window.aaSetup.status().then((r) => {
      if (!alive || !r.ok) return
      if (r.value.deviceId) setDeviceId(r.value.deviceId)
      if (r.value.mode) setMode(r.value.mode)
      setServerUrl(r.value.serverUrl ?? null)
    }).catch(() => undefined)
    return () => { alive = false }
  }, [hub?.url])

  const runtimeLabel = window.aaSetup
    ? (mode === 'local' ? t('settings.about.runtime.local') : t('settings.about.runtime.desktop'))
    : t('settings.about.runtime.web')
  const hubAddress = hub ? (serverUrl || hub.url || window.location.origin) : null

  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <dl className="settings-kv">
          <dt>{t('settings.about.version')}</dt><dd className="num">{APP_VERSION}</dd>
          <dt>{t('settings.about.runtime')}</dt><dd>{runtimeLabel}</dd>
          {deviceId && <><dt>{t('settings.about.deviceId')}</dt><dd><code>{deviceId}</code></dd></>}
          <dt>{t('settings.about.hub')}</dt>
          <dd>{hubAddress ? <code>{hubAddress}</code> : <span className="muted">{t('settings.about.hub.none')}</span>}</dd>
        </dl>
      </Card>
      <Card className="settings-card">
        <h3>{t('settings.about.licenses')}</h3>
        <ul className="settings-licenses">{LICENSES.map((l) => <li key={l}>{l}</li>)}</ul>
      </Card>
    </div>
  )
}
