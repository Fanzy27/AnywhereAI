/** Settings > About: real runtime version, software update checker/installer, hub URL, device ID, and open-source notices. */
import { useEffect, useState } from 'react'
import { ArrowUpCircle, CheckCircle2, Copy, Download, ExternalLink, FolderOpen, RefreshCw, RotateCcw, Sparkles, Terminal, Trash2 } from 'lucide-react'
import { Button, Card, Pill, Switch } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useHub } from '../../lib/api'
import { useStore } from '../../lib/store'
import { relTime } from '../../lib/format'
import { copyText } from '../../lib/clipboard'
import {
  buildAgentDiagnosticReport,
  clearClientErrors,
  getRecentClientErrors,
  subscribeClientDiagnostics,
  type DesktopDiagnosticsInfo,
} from '../../lib/diagnostics'
import { LICENSES } from './data'
import {
  applyWebHotUpdate,
  cancelAppUpdateDownload,
  cancelWebHotUpdate,
  checkForUpdates,
  downloadAppUpdate,
  installAndRestartUpdate,
  openAndroidInstallPermission,
  openUpdateDownload,
  rollbackWebHotUpdate,
  setUpdateMirrorPrefix,
  useAppUpdate,
} from '../../features/update/useAppUpdate'
import { formatBytes, formatSpeed, hasVisibleUpdateBadge, isNewerVersion } from '../../features/update/updateModel'

export function About() {
  const t = useT()
  const lang = useLang()
  const hub = useHub()
  const { toast } = useStore()
  const { state, isElectron } = useAppUpdate()
  const [deviceId, setDeviceId] = useState<string | null>(null)
  const [mode, setMode] = useState<'local' | 'remote' | null>(null)
  const [serverUrl, setServerUrl] = useState<string | null>(null)
  const [mirrorInput, setMirrorInput] = useState(state.mirrorPrefix || '')
  const [diagInfo, setDiagInfo] = useState<DesktopDiagnosticsInfo | null>(null)
  const [clientErrorCount, setClientErrorCount] = useState(() => getRecentClientErrors().length)
  const [copyingDiag, setCopyingDiag] = useState(false)
  const [togglingVerbose, setTogglingVerbose] = useState(false)

  useEffect(() => {
    setMirrorInput(state.mirrorPrefix || '')
  }, [state.mirrorPrefix])

  useEffect(() => {
    setClientErrorCount(getRecentClientErrors().length)
    return subscribeClientDiagnostics(() => {
      setClientErrorCount(getRecentClientErrors().length)
    })
  }, [])

  const refreshDiagInfo = () => {
    if (!window.aaDiagnostics) return
    void window.aaDiagnostics.getInfo().then((r) => {
      if (r.ok) setDiagInfo(r.value)
    }).catch(() => undefined)
  }

  useEffect(() => {
    refreshDiagInfo()
  }, [])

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
  const webHot = state.webHotUpdate || null
  const hotAvailable = Boolean(webHot?.available)
  const hotBusy = webHot?.phase === 'downloading' || webHot?.phase === 'verifying' || webHot?.phase === 'applying'
  const hotError = webHot?.phase === 'error' ? webHot.error : null
  const nativeHasNewer = Boolean(state.latestVersion && isNewerVersion(state.latestVersion, state.currentVersion))
  const badgeTargetVersion = nativeHasNewer ? state.latestVersion : (hotAvailable ? webHot?.availableVersion : null)
  const readyLabel = state.installKind === 'installer'
    ? t('update.action.launchInstaller')
    : state.installKind === 'apk'
      ? t('update.action.installApk')
      : t('update.action.restartNow')

  const saveMirror = async () => {
    const res = await setUpdateMirrorPrefix(mirrorInput.trim())
    if (res.ok) {
      toast(t('update.mirror.saved'), { tone: 'ok' })
    } else {
      const code = res.error?.code || 'E_UPDATE_MIRROR_INVALID'
      const key = `update.err.${code}`
      const msg = t(key) === key ? t('update.err.E_UPDATE_MIRROR_INVALID') : t(key)
      toast(msg, { tone: 'danger' })
    }
  }

  const isMacDesktop = diagInfo?.platform === 'darwin' || window.aaNative?.platform === 'darwin'
  const devToolsShortcut = isMacDesktop ? '⌘⌥I' : 'Ctrl+Shift+I'

  const handleToggleDevTools = async () => {
    if (!window.aaDiagnostics) return
    const res = await window.aaDiagnostics.toggleDevTools().catch(() => ({ ok: false as const }))
    if (!res.ok) {
      toast(t('settings.diag.devToolsFailed'), { tone: 'danger' })
      return
    }
    refreshDiagInfo()
  }

  const handleOpenLogDir = async () => {
    if (!window.aaDiagnostics) return
    const res = await window.aaDiagnostics.openLogDir().catch(() => ({ ok: false as const }))
    if (!res.ok) {
      toast(t('settings.diag.openLogsFailed'), { tone: 'danger' })
      return
    }
    refreshDiagInfo()
  }

  const handleToggleVerbose = async (next: boolean) => {
    if (!window.aaDiagnostics || togglingVerbose) return
    setTogglingVerbose(true)
    try {
      const res = await window.aaDiagnostics.setVerbose(next)
      if (res.ok) {
        setDiagInfo((prev) => (prev ? { ...prev, verbose: res.value.verbose } : prev))
        toast(t(res.value.verbose ? 'settings.diag.verboseOn' : 'settings.diag.verboseOff'), { tone: 'ok' })
      }
    } finally {
      setTogglingVerbose(false)
      refreshDiagInfo()
    }
  }

  const handleClearLogs = async () => {
    clearClientErrors()
    if (window.aaDiagnostics) {
      await window.aaDiagnostics.clearLogs().catch(() => undefined)
      refreshDiagInfo()
    }
    toast(t('settings.diag.cleared'), { tone: 'ok' })
  }

  const handleCopyDiagnostics = async () => {
    if (copyingDiag) return
    setCopyingDiag(true)
    try {
      let freshInfo = diagInfo
      let recentDesktopLogs = null
      if (window.aaDiagnostics) {
        const [infoRes, logsRes] = await Promise.all([
          window.aaDiagnostics.getInfo().catch(() => null),
          window.aaDiagnostics.getRecentLogs({ maxLines: 40, maxBytesPerChannel: 8000 }).catch(() => null),
        ])
        if (infoRes?.ok) {
          freshInfo = infoRes.value
          setDiagInfo(infoRes.value)
        }
        if (logsRes?.ok) recentDesktopLogs = logsRes.value
      }
      const report = buildAgentDiagnosticReport({
        appVersion: state.currentVersion,
        activeWebVersion: webHot?.activeWebVersion ?? null,
        usingHotBundle: Boolean(webHot?.usingHotBundle),
        runtimeLabel,
        mode,
        hubUrl: hubAddress,
        deviceId,
        desktopInfo: freshInfo,
        recentDesktopLogs,
      })
      const ok = await copyText(report)
      toast(t(ok ? 'settings.diag.copied' : 'settings.diag.copyFailed'), { tone: ok ? 'ok' : 'danger' })
    } finally {
      setCopyingDiag(false)
    }
  }

  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <dl className="settings-kv">
          <dt>{t('settings.about.version')}</dt>
          <dd className="num">
            <code>v{state.currentVersion}</code>
            {' '}
            {webHot?.usingHotBundle && (
              <>
                <Pill tone="accent">{t('update.hot.activeBadge', { version: webHot.activeWebVersion })}</Pill>
                {' '}
              </>
            )}
            {updateAvailable && badgeTargetVersion
              ? <Pill tone={downloaded ? 'ok' : 'accent'}>{t('update.availableHint', { version: badgeTargetVersion })}</Pill>
              : state.phase === 'up-to-date' && !hotAvailable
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
            {hotBusy && webHot?.phase === 'downloading' && (
              <Button size="sm" variant="secondary" onClick={() => void cancelWebHotUpdate()}>
                {t('update.action.cancel')}
              </Button>
            )}
            {hotAvailable && !hotBusy && !downloading && !verifying && !installing && (
              <Button size="sm" variant="primary" icon={Sparkles} onClick={() => void applyWebHotUpdate()}>
                {t('update.action.hotReloadShort')}
              </Button>
            )}
            {state.canInstallInApp && !hotBusy && (state.phase === 'available' || state.phase === 'error') && (
              <Button size="sm" variant={hotAvailable ? 'secondary' : 'primary'} icon={state.phase === 'error' ? RefreshCw : Download} onClick={() => void downloadAppUpdate()}>
                {t(state.phase === 'error' ? 'update.action.retry' : 'update.action.downloadInstall')}
              </Button>
            )}
            {downloaded && state.installKind === 'apk' && state.needsInstallPermission && (
              <Button size="sm" variant="primary" icon={ExternalLink} onClick={() => void openAndroidInstallPermission()}>
                {t('update.action.grantInstallPerm')}
              </Button>
            )}
            {downloaded && !(state.installKind === 'apk' && state.needsInstallPermission) && (
              <Button size="sm" variant="primary" icon={RotateCcw} onClick={() => void installAndRestartUpdate()}>
                {readyLabel}
              </Button>
            )}
            {!state.canInstallInApp && updateAvailable && !hotAvailable && (
              <Button size="sm" variant="primary" icon={ExternalLink} onClick={() => openUpdateDownload(false)}>
                {t('update.action.openDownload')}
              </Button>
            )}
            {webHot?.usingHotBundle && !hotBusy && (
              <Button size="sm" variant="ghost" onClick={() => void rollbackWebHotUpdate()}>
                {t('update.action.hotRollback')}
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

        {hotBusy && webHot && (
          <div className="aa-upd-progress-card" style={{ marginTop: 10 }}>
            <div className="aa-upd-progress-top">
              <span>
                {webHot.phase === 'downloading'
                  ? t('update.progress.downloading', { version: webHot.availableVersion ?? '', pct: webHot.progress?.percent ?? 0 })
                  : webHot.phase === 'verifying'
                    ? t('update.progress.verifying')
                    : t('update.hot.applying')}
              </span>
            </div>
            <div className="aa-upd-bar-track">
              <div
                className={webHot.phase === 'downloading' ? 'aa-upd-bar-fill' : 'aa-upd-bar-fill is-indeterminate'}
                style={webHot.phase === 'downloading' ? { width: `${Math.max(3, webHot.progress?.percent ?? 0)}%` } : undefined}
              />
            </div>
          </div>
        )}

        {state.phase === 'up-to-date' && !hotAvailable && (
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

        {hotError && (
          <p className="settings-err" role="alert" style={{ margin: '8px 0 0' }}>
            {t(`update.err.${hotError.code}`) === `update.err.${hotError.code}`
              ? t('update.err.generic')
              : t(`update.err.${hotError.code}`)}
          </p>
        )}

        {isElectron && window.aaUpdater?.setMirrorPrefix && (
          <div className="row gap-2 wrap" style={{ marginTop: 12, alignItems: 'flex-end' }}>
            <label className="agent-setup-field grow" style={{ minWidth: 220 }}>
              <span className="field-label">{t('update.mirror.label')}</span>
              <input
                className="input"
                value={mirrorInput}
                placeholder={t('update.mirror.placeholder')}
                onChange={(e) => setMirrorInput(e.target.value)}
              />
            </label>
            <Button size="sm" variant="secondary" onClick={() => void saveMirror()}>
              {t('update.mirror.save')}
            </Button>
          </div>
        )}

        {state.checkedAt && (
          <p className="settings-hint" style={{ margin: '6px 0 0' }}>
            {t('update.lastChecked', { time: relTime(new Date(state.checkedAt).toISOString(), lang, new Date()) })}
          </p>
        )}
      </Card>

      {/* Developer Tools & Diagnostics Card */}
      <Card className="settings-card" data-testid="about-diagnostics-card">
        <div className="row between gap-3 wrap" style={{ alignItems: 'center' }}>
          <div className="stack gap-1">
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <Terminal size={16} aria-hidden />
              <h3 style={{ margin: 0 }}>{t('settings.diag.title')}</h3>
              {diagInfo?.remoteDebuggingPort ? (
                <Pill tone="warn">CDP :{diagInfo.remoteDebuggingPort}</Pill>
              ) : null}
            </div>
            <span className="settings-hint">{t('settings.diag.sub')}</span>
          </div>
          <div className="row gap-2 wrap">
            {isElectron && window.aaDiagnostics && (
              <Button
                size="sm"
                variant="secondary"
                icon={Terminal}
                data-testid="about-open-devtools-btn"
                onClick={() => void handleToggleDevTools()}
              >
                {t('settings.diag.openDevTools')}
              </Button>
            )}
            {isElectron && window.aaDiagnostics && (
              <Button
                size="sm"
                variant="secondary"
                icon={FolderOpen}
                data-testid="about-open-logs-btn"
                onClick={() => void handleOpenLogDir()}
              >
                {t('settings.diag.openLogs')}
              </Button>
            )}
            <Button
              size="sm"
              variant="primary"
              icon={Copy}
              disabled={copyingDiag}
              data-testid="about-copy-diagnostics-btn"
              onClick={() => void handleCopyDiagnostics()}
            >
              {copyingDiag ? t('settings.diag.copying') : t('settings.diag.copyReport')}
            </Button>
          </div>
        </div>

        <dl className="settings-kv" style={{ marginTop: 12 }}>
          <dt>{t('settings.diag.clientErrors')}</dt>
          <dd>
            {clientErrorCount === 0
              ? <span className="muted">{t('settings.diag.clientErrorsNone')}</span>
              : <Pill tone="warn">{t('settings.diag.clientErrorsCount', { n: clientErrorCount })}</Pill>}
          </dd>
          {diagInfo?.logDir && (
            <>
              <dt>{t('settings.diag.logDir')}</dt>
              <dd><code style={{ wordBreak: 'break-all' }}>{diagInfo.logDir}</code></dd>
              <dt>{t('settings.diag.logFiles')}</dt>
              <dd className="num">
                {diagInfo.files.map((f) => `${f.name} (${formatBytes(f.sizeBytes)})`).join(' · ')}
              </dd>
            </>
          )}
        </dl>

        {isElectron && window.aaDiagnostics && (
          <div className="row between gap-3 wrap" style={{ marginTop: 12, alignItems: 'center' }}>
            <div className="stack gap-1" style={{ flex: '1 1 260px' }}>
              <span style={{ fontWeight: 500 }}>{t('settings.diag.verboseLabel')}</span>
              <span className="settings-hint">{t('settings.diag.verboseHint')}</span>
            </div>
            <div className="row gap-2" style={{ alignItems: 'center' }}>
              <Switch
                checked={Boolean(diagInfo?.verbose)}
                disabled={togglingVerbose}
                label={t('settings.diag.verboseLabel')}
                onChange={(next) => void handleToggleVerbose(next)}
              />
              <Button
                size="sm"
                variant="ghost"
                icon={Trash2}
                data-testid="about-clear-logs-btn"
                onClick={() => void handleClearLogs()}
              >
                {t('settings.diag.clearLogs')}
              </Button>
            </div>
          </div>
        )}

        {isElectron && window.aaDiagnostics && (
          <p className="settings-hint" style={{ margin: '10px 0 0' }}>
            {t('settings.diag.shortcutHint', { shortcut: devToolsShortcut })}
          </p>
        )}

        {diagInfo?.remoteDebuggingPort && (
          <p className="settings-hint" style={{ margin: '6px 0 0' }}>
            {t('settings.diag.cdpActive', { port: diagInfo.remoteDebuggingPort })}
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
