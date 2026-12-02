/**
 * Mobile first-run: streamlined 1-step connect flow for already-configured servers.
 * - Stage 1 (`connect`): Language + compact theme/color bar (shown ONCE here) + scan/paste connection code.
 * - Once connected: Daily digest (`/api/v1/daily-digest`) is a single server-side configuration shared with desktop.
 *   When the server already has documents or another paired device, inherit the server's digest config directly and
 *   enter AnywhereAI immediately without showing a duplicate appearance bar or asking to configure daily digest again.
 * - Only on a brand-new uninitialized server (0 documents, <=1 device) does Stage 2 (`daily`) appear — without
 *   repeating the appearance bar.
 */
import { useEffect, useRef, useState } from 'react'
import { CalendarClock, ClipboardPaste } from 'lucide-react'
import { AiMark, Check, X } from '../../ui/icons'
import { AutoGrowTextarea, Button, Pill, ScanCodeButton, Switch, TimeField, cx } from '../../ui'
import { isScanSupported } from '../../ui/ScanCode'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { getHub, setHub, useHub, HubClient, type HubConfig } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { parseConnectionCode, exchangeConnectionCode, consumePendingConnectCode, subscribePendingConnectCode } from '../../lib/api/join'
import { checkServer, initializeDocuments } from '../../lib/setup'
import { errText } from '../../features/live/errors'
import { docSync } from '../../features/live/docSync'
import { getPrefs, setPrefs, usePrefs } from './prefs'
import { AccentSwatchPicker, DAILY_TIME_PRESETS, ThemeModePicker } from './lookControls'
import { ServerSetupGuide } from './ServerSetupGuide'
import './settings.css'

const localTimeZone = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai' } catch { return 'Asia/Shanghai' }
}

/**
 * Daily digest is one server-owned config shared across desktop and mobile.
 * When connecting a phone to a server already initialized on desktop/server, skip the daily-digest setup step
 * and apply the server's existing schedule directly.
 */
export function shouldSkipMobileDailySetup(checked: { documents: number; devices: number }): boolean {
  return checked.documents > 0
}

export function MobileOnboarding({ go, onClose }: { go: (page: 'today') => void; onClose?: () => void }) {
  const t = useT()
  const p = usePrefs()
  const { toast, lang, setLang, theme, setTheme, accent, setAccent } = useStore()
  const hub = useHub()

  const [stage, setStage] = useState<'connect' | 'daily'>('connect')
  const [code, setCode] = useState('')
  const codeRef = useRef<HTMLTextAreaElement | null>(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [advanced, setAdvanced] = useState(false)
  const [url, setUrl] = useState(getHub()?.url ?? '')
  const [token, setToken] = useState('')
  const [activeHub, setActiveHub] = useState<HubConfig | null>(hub)

  const [dailyEnabled, setDailyEnabled] = useState(p.setup.dailyEnabled)
  const [dailyTime, setDailyTime] = useState(p.setup.dailyTime || '22:30')
  const [dailyTz, setDailyTz] = useState(localTimeZone)
  const [dailyTouched, setDailyTouched] = useState(false)

  useEffect(() => {
    const initial = consumePendingConnectCode()
    if (initial) { setCode(initial); setStage('connect') }
    return subscribePendingConnectCode((next) => { setCode(next); setStage('connect') })
  }, [])

  const pasteCode = async () => {
    try {
      const text = await navigator.clipboard?.readText?.()
      if (typeof text === 'string' && text.trim()) {
        setCode(text.trim())
        setError('')
        return
      }
      toast(t('scan.pasteEmpty'))
    } catch {
      toast(t('scan.pasteDenied'))
    }
    codeRef.current?.focus()
  }

  const loadDailyFromHub = async (target: HubConfig): Promise<{ enabled: boolean; localTime: string; timezone: string } | null> => {
    try {
      const res = await new HubClient({ hub: () => target, retries: 0 })
        .request<{ enabled: boolean; localTime: string; timezone: string }>('GET', '/api/v1/daily-digest')
      const enabled = Boolean(res.enabled)
      const localTime = typeof res.localTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(res.localTime)
        ? res.localTime
        : (p.setup.dailyTime || '22:30')
      const timezone = typeof res.timezone === 'string' && res.timezone ? res.timezone : localTimeZone()
      setDailyEnabled(enabled)
      setDailyTime(localTime)
      setDailyTz(timezone)
      return { enabled, localTime, timezone }
    } catch { return null }
  }

  const finishOrAdvance = async (checked: { hub: HubConfig; devices: number; documents: number }) => {
    const remoteDaily = await loadDailyFromHub(checked.hub)
    if (shouldSkipMobileDailySetup(checked)) {
      const cur = getPrefs()
      setPrefs({
        packApplied: true,
        onboardingDone: true,
        guideDone: cur.onboardingDone ? cur.guideDone : false,
        setup: {
          ...cur.setup,
          version: 4,
          mode: 'remote',
          ...(remoteDaily ? { dailyEnabled: remoteDaily.enabled, dailyTime: remoteDaily.localTime } : {}),
        },
      })
      toast(t(remoteDaily ? 'mobileSetup.connectedSynced' : 'mobileSetup.connected'), { tone: 'ok' })
      go('today')
      return
    }
    toast(t('mobileSetup.connected'), { tone: 'ok' })
    setStage('daily')
  }

  const finishAndEnter = async () => {
    if (busy) return
    setError(''); setBusy(true)
    try {
      const target = activeHub ?? hub
      if (!target) throw new Error('E_CONNECTION_REQUIRED')
      const checked = await checkServer(target)
      if (dailyTouched) {
        const tz = localTimeZone()
        await new HubClient({ hub: () => checked.hub, retries: 0 })
          .request('PATCH', '/api/v1/daily-digest', { body: { enabled: dailyEnabled, localTime: dailyTime, timezone: tz } })
          .catch(() => undefined)
      }
      if (checked.documents === 0) {
        const r = await initializeDocuments(checked.hub, p.pack, lang, p.setup.documentTypes)
        docSync.acceptCommitted(r.documents)
      }
      const cur = getPrefs()
      setPrefs({
        packApplied: true,
        onboardingDone: true,
        guideDone: cur.onboardingDone ? cur.guideDone : false,
        setup: { ...cur.setup, version: 4, mode: 'remote', dailyEnabled, dailyTime },
      })
      go('today')
    } catch (e) {
      setError(isApiError(e) ? e.code : (e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_SETUP_FAILED'))
    } finally {
      setBusy(false)
    }
  }

  const connect = async () => {
    if (busy) return
    setError(''); setBusy(true)
    try {
      let hubConfig: HubConfig
      if (code.trim() !== '') {
        const fallbackUrl = (url.trim() && url.trim() !== '/' ? url.trim() : '')
          || (getHub()?.url && getHub()?.url !== '/' ? getHub()!.url : '')
          || (typeof window !== 'undefined' && window.location.protocol.startsWith('http') ? window.location.origin : '')
          || undefined
        const parsed = parseConnectionCode(code, fallbackUrl)
        if (parsed === null) throw new Error('E_CONNECTION_CODE')
        const joined = await exchangeConnectionCode(parsed, { deviceName: name.trim() || undefined, appVersion: '1.1' })
        hubConfig = { url: parsed.url, token: joined.clientToken ?? joined.deviceToken }
      } else {
        const candidate = { url, token: token.trim() }
        if (!candidate.url || !candidate.token) throw new Error('E_VALIDATION')
        hubConfig = candidate
      }
      const checked = await checkServer(hubConfig)
      docSync.reset()
      setHub(checked.hub)
      setActiveHub(checked.hub)
      await finishOrAdvance(checked)
    } catch (e) {
      setError(isApiError(e) ? e.code : (e instanceof Error && /^E_/.test(e.message) ? e.message : 'E_NETWORK'))
    } finally { setBusy(false) }
  }

  const continueExisting = async () => {
    if (!hub || busy) return
    setError(''); setBusy(true)
    try {
      const checked = await checkServer(hub)
      setActiveHub(checked.hub)
      await finishOrAdvance(checked)
    } catch (e) {
      setError(isApiError(e) ? e.code : (e instanceof Error && /^E_/.test(e.message) ? e.message : 'E_NETWORK'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mobile-setup">
      <div className="mobile-setup-card">
        <div className="row between gap-2" style={{ alignItems: 'center' }}>
          <span className="mobile-setup-badge"><AiMark size={13} aria-hidden />AnywhereAI</span>
          <div className="row gap-2" style={{ alignItems: 'center' }}>
            <div className="onb-lang-switch" role="group" aria-label={t('onboarding.s1.lang')}>
              <button type="button" className={cx(lang === 'zh' && 'is-on')} onClick={() => setLang('zh')}>中文</button>
              <button type="button" className={cx(lang === 'en' && 'is-on')} onClick={() => setLang('en')}>EN</button>
            </div>
            {onClose && (
              <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={onClose}>
                <X size={16} aria-hidden />
              </button>
            )}
          </div>
        </div>

        {stage === 'connect' ? (
          <>
            {/* Inline compact theme + color picker — shown once on the connect screen, never repeated after connecting */}
            <div className="mobile-look-bar">
              <ThemeModePicker compact label={t('settings.look.theme')} value={theme} onChange={setTheme} />
              <AccentSwatchPicker compact label={t('settings.look.accent')} value={accent} onChange={setAccent} />
            </div>

            <div className="stack gap-1">
              <h1>{t('mobileSetup.title')}</h1>
              <p className="settings-hint">{t('mobileSetup.lead')}</p>
            </div>

            <ol className="mobile-setup-steps">
              <li><span>1</span><span>{t('mobileSetup.step1')}</span></li>
              <li><span>2</span><span>{isScanSupported() ? t('mobileSetup.step2') : t('mobileSetup.step2Paste')}</span></li>
            </ol>

            {hub && (
              <div className="mobile-setup-current">
                <span className="settings-hint">{t('mobileSetup.current', { url: hub.url })}</span>
                <Button variant="secondary" disabled={busy} onClick={() => void continueExisting()}>{t('mobileSetup.continue')}</Button>
              </div>
            )}

            <label className="agent-setup-field">
              <span className="field-label">{t('mobileSetup.code')}</span>
              <AutoGrowTextarea
                ref={codeRef}
                className="textarea"
                minRows={2}
                value={code}
                disabled={busy}
                placeholder={t('first.join.placeholder')}
                onChange={(e) => setCode(e.target.value)}
                aria-label={t('mobileSetup.code')}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
              />
              <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                <ScanCodeButton disabled={busy} onResult={(value) => setCode(value)} />
                <Button type="button" variant="ghost" size="sm" icon={ClipboardPaste} disabled={busy} onClick={() => void pasteCode()}>
                  {t('scan.paste')}
                </Button>
                <span className="settings-hint grow">{isScanSupported() ? t('mobileSetup.codeHint') : t('scan.iosHint')}</span>
              </div>
            </label>
            <label className="agent-setup-field">
              <span className="field-label">{t('mobileSetup.name')}</span>
              <input className="input" value={name} disabled={busy} placeholder={t('mobileSetup.namePh')} onChange={(e) => setName(e.target.value)} aria-label={t('mobileSetup.name')} />
            </label>
            <details className="agent-setup-help" open={advanced} onToggle={(e) => setAdvanced((e.target as HTMLDetailsElement).open)}>
              <summary className="settings-hint">{t('mobileSetup.advanced')}</summary>
              <div className="stack gap-2" style={{ marginTop: 8 }}>
                <label className="agent-setup-field"><span className="field-label">{t('first.server.url')}</span><input className="input" value={url} disabled={busy} placeholder="https://hub.example.com" onChange={(e) => setUrl(e.target.value)} /></label>
                <label className="agent-setup-field"><span className="field-label">{t('first.server.token')}</span><input className="input" type="password" autoComplete="off" value={token} disabled={busy} placeholder={t('first.server.token')} onChange={(e) => setToken(e.target.value)} /></label>
              </div>
            </details>
            {error !== '' && (
              <p className="settings-err" role="alert">
                {error === 'E_CONNECTION_CODE' ? t('first.join.invalid') : t('mobileSetup.error', { code: errText(t, error) })}
              </p>
            )}
            <Button variant="primary" size="lg" block disabled={busy || (code.trim() === '' && (!url.trim() || !token.trim()))} onClick={() => void connect()}>
              {busy ? t('mobileSetup.connecting') : t('mobileSetup.connect')}
            </Button>
            <ServerSetupGuide
              compact
              defaultTab="installed"
              tabs={['installed', 'credentials', 'prereqs']}
            />
            <p className="settings-hint">{t('mobileSetup.note')}</p>
          </>
        ) : (
          <>
            <div className="onb-connected-bar" role="status">
              <Check size={15} aria-hidden />
              <span>{t('mobileSetup.connected')}</span>
            </div>
            <div className="stack gap-1">
              <h1>{t('first.daily.title')}</h1>
              <p className="settings-hint">{t('first.daily.lead')}</p>
            </div>
            <div className="onb-digest-card is-compact">
              <div className="row between gap-2" style={{ alignItems: 'center' }}>
                <div className="row gap-2" style={{ alignItems: 'center' }}>
                  <CalendarClock size={16} aria-hidden />
                  <strong>{t('settings.daily.enable')}</strong>
                  <Pill tone="accent">{t('first.daily.badge')}</Pill>
                </div>
                <Switch
                  checked={dailyEnabled}
                  onChange={(v) => { setDailyEnabled(v); setDailyTouched(true) }}
                  label={t('settings.daily.enable')}
                />
              </div>
              <div className={cx('stack gap-2 onb-digest-picker', !dailyEnabled && 'is-muted')}>
                <div className="daily-preset-pills" role="radiogroup" aria-label={t('first.daily.pickTime')}>
                  {DAILY_TIME_PRESETS.map((pr) => (
                    <button
                      key={pr.time}
                      type="button"
                      role="radio"
                      aria-checked={dailyEnabled && dailyTime === pr.time}
                      className={cx('daily-preset-pill', dailyEnabled && dailyTime === pr.time && 'is-on')}
                      onClick={() => { setDailyEnabled(true); setDailyTime(pr.time); setDailyTouched(true) }}
                    >
                      {pr.time}
                    </button>
                  ))}
                </div>
                <div className="row gap-2" style={{ alignItems: 'center' }}>
                  <TimeField
                    value={dailyTime}
                    ariaLabel={t('settings.daily.time')}
                    sheetTitle={t('settings.daily.time')}
                    onChange={(v) => { if (v) { setDailyEnabled(true); setDailyTime(v); setDailyTouched(true) } }}
                  />
                  <span className="settings-hint">{dailyTz}</span>
                </div>
              </div>
              <p className="onb-digest-foot">
                {dailyEnabled
                  ? t('first.daily.scheduleOn', { time: dailyTime, tz: dailyTz })
                  : t('first.daily.scheduleOff')}
              </p>
            </div>
            {error !== '' && (
              <p className="settings-err" role="alert">
                {t('mobileSetup.error', { code: errText(t, error) })}
              </p>
            )}
            <Button variant="primary" size="lg" block disabled={busy} onClick={() => void finishAndEnter()}>
              {busy ? t('first.busy') : t('first.done.go')}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}
