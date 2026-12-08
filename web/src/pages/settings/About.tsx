/** Settings > About: real runtime version, software update checker/installer, hub URL, device ID, and open-source notices. */
import { useEffect, useState } from 'react'
import { ArrowUpCircle, CheckCircle2, Download, ExternalLink, RefreshCw, RotateCcw } from 'lucide-react'
import { Button, Card, Pill } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useHub } from '../../lib/api'
import { relTime } from '../../lib/format'
import { LICENSES } from './data'
import {
  cancelAppUpdateDownload,
  checkForUpdates,
  downloadAppUpdate,
  installAndRestartUpdate,
  openUpdateDownload,
  useAppUpdate,
} from '../../features/update/useAppUpdate'
import { formatBytes, formatSpeed, hasVisibleUpdateBadge } from '../../features/update/updateModel'

export function About() {
  const t = useT()
  const lang = useLang()
  const hub = useHub()
  const { state } = useAppUpdate()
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

  const updateAvailable = hasVisibleUpdateBadge(state)
  const checking = state.phase === 'checking'
  const downloading = state.phase === 'downloading'
  const verifying = state.phase === 'verifying'
  const downloaded = state.phase === 'downloaded'
  const installing = state.phase === 'installing'

  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <dl className="settings-kv">
          <dt>{t('settings.about.version')}</dt>
          <dd className="num">
            <code>v{state.currentVersion}</code>
            {' '}
            {updateAvailable && state.latestVersion
              ? <Pill tone={downloaded ? 'ok' : 'accent'}>{t('update.availableHint', { version: state.latestVersion })}</Pill>
              : state.phase === 'up-to-date'
                ? <Pill tone="ok">{t('update.devices.upToDate')}</Pill>
                : null}
          </dd>
          <dt>{t('settings.about.runtime')}</dt><dd>{runtimeLabel}</dd>
          {deviceId && <><dt>{t('settings.about.deviceId')}</dt><dd><code>{deviceId}</code></dd></>}
          <dt>{t('settings.about.hub')}</dt>
          <dd>{hubAddress ? <code>{hubAddress}</code> : <span className="muted">{t('settings.about.hub.none')}</span>}</dd>
        </dl>
      </Card>

      {/* Software Update Card */}
      <Card className="settings-card" data-testid="about-update-card">
        <div className="row between gap-3 wrap" style={{ alignItems: 'center' }}>
          <div className="stack gap-1">
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <ArrowUpCircle size={16} aria-hidden />
              <h3 style={{ margin: 0 }}>{t('update.sectionTitle')}</h3>
            </div>
            <span className="settings-hint">
              {t(state.canInstallInApp ? 'update.channel.inApp' : 'update.channel.remind')}
            </span>
          </div>
          <div className="row gap-2 wrap">
            {!downloading && !verifying && !installing && (
              <Button
                size="sm"
                variant="secondary"
                icon={RefreshCw}
                disabled={checking}
                data-testid="about-check-update-btn"
                onClick={() => void checkForUpdates({ silent: false })}
              >
                {checking ? t('update.action.checking') : t('update.action.checkNow')}
              </Button>
            )}
            {downloading && (
              <Button size="sm" variant="secondary" onClick={() => void cancelAppUpdateDownload()}>
                {t('update.action.cancel')}
              </Button>
            )}
            {state.canInstallInApp && state.phase === 'available' && (
              <Button size="sm" variant="primary" icon={Download} onClick={() => void downloadAppUpdate()}>
                {t('update.action.downloadInstall')}
              </Button>
            )}
            {downloaded && (
              <Button size="sm" variant="primary" icon={RotateCcw} onClick={() => void installAndRestartUpdate()}>
                {t('update.action.restartNow')}
              </Button>
            )}
            {!state.canInstallInApp && updateAvailable && (
              <Button size="sm" variant="primary" icon={ExternalLink} onClick={() => openUpdateDownload(false)}>
                {t('update.action.openDownload')}
              </Button>
            )}
          </div>
        </div>

        {(downloading || verifying || installing) && (
          <div className="aa-upd-progress-card" style={{ marginTop: 10 }}>
            <div className="aa-upd-progress-top">
              <span>
                {downloading
                  ? t('update.progress.downloading', { version: state.latestVersion ?? '', pct: state.progress?.percent ?? 0 })
                  : verifying
                    ? t('update.progress.verifying')
                    : t('update.progress.installing', { version: state.latestVersion ?? '' })}
              </span>
              {downloading && state.progress && state.progress.bytesPerSecond > 0 && (
                <span>{formatSpeed(state.progress.bytesPerSecond)}</span>
              )}
            </div>
            <div className="aa-upd-bar-track">
              <div
                className={downloading ? 'aa-upd-bar-fill' : 'aa-upd-bar-fill is-indeterminate'}
                style={downloading ? { width: `${Math.max(3, state.progress?.percent ?? 0)}%` } : undefined}
              />
            </div>
            {downloading && state.progress && state.progress.totalBytes > 0 && (
              <span className="settings-hint">
                {t('update.progress.detail', {
                  received: formatBytes(state.progress.receivedBytes),
                  total: formatBytes(state.progress.totalBytes),
                })}
              </span>
            )}
          </div>
        )}

        {state.phase === 'up-to-date' && (
          <p className="settings-hint" style={{ margin: '8px 0 0', display: 'flex', alignItems: 'center', gap: 6 }}>
            <CheckCircle2 size={14} aria-hidden />
            <span>{t('update.upToDate', { version: state.currentVersion })}</span>
          </p>
        )}

        {state.phase === 'error' && state.error && (
          <p className="settings-err" role="alert" style={{ margin: '8px 0 0' }}>
            {t(`update.err.${state.error.code}`) === `update.err.${state.error.code}`
              ? t('update.err.generic')
              : t(`update.err.${state.error.code}`)}
          </p>
        )}

        {state.checkedAt && (
          <p className="settings-hint" style={{ margin: '6px 0 0' }}>
            {t('update.lastChecked', { time: relTime(new Date(state.checkedAt).toISOString(), lang, new Date()) })}
          </p>
        )}
      </Card>

      <Card className="settings-card">
        <h3>{t('settings.about.licenses')}</h3>
        <ul className="settings-licenses">{LICENSES.map((l) => <li key={l}>{l}</li>)}</ul>
      </Card>
    </div>
  )
}
