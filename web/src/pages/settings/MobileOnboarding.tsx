/**
 * Mobile first-run (Plan A — Scan-First minimal layout with on-demand bottom sheets):
 * - Landing (`connect`): Clean, airy hero + thumb-zone primary CTA ("Scan QR to connect")
 *   with secondary "Paste code" and "Manual setup" actions.
 * - Appearance & language live in an on-demand bottom sheet (top-right pill) so they never
 *   clutter the pairing flow and never repeat after connecting.
 * - Manual setup (connection code or URL + token + optional device name) and the 2-step guide
 *   live in dedicated bottom sheets.
 * - Once connected: Stage 2 lets the user confirm their preferred mobile chat layout
 *   (Scheme C "Clean keeper roster" default vs Scheme A "Chat-first · Top switcher").
 *   Daily digest (`/api/v1/daily-digest`) is inherited directly when the server already has
 *   documents; only a brand-new empty server also shows the Daily Digest card in Stage 2.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRight,
  CalendarClock,
  ClipboardPaste,
  HelpCircle,
  Loader2,
  Palette,
  ScanLine,
  SlidersHorizontal,
} from 'lucide-react'
import { AiMark, Check, Laptop, X } from '../../ui/icons'
import { AutoGrowTextarea, Button, Overlay, Pill, ScanCodeButton, Switch, TimeField, cx } from '../../ui'
import { isScanSupported } from '../../ui/ScanCode'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { getHub, setHub, useHub, HubClient, type HubConfig } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import {
  parseConnectionCode,
  exchangeConnectionCode,
  consumePendingConnectCode,
  subscribePendingConnectCode,
  isLoopbackUrl,
  isPlainHttpUrl,
} from '../../lib/api/join'
import { isNativeApp } from '../../lib/native'
import { getAppVersion } from '../../lib/appVersion'
import { checkServer, initializeDocuments } from '../../lib/setup'
import { errText } from '../../features/live/errors'
import { docSync } from '../../features/live/docSync'
import { getPrefs, setPrefs, usePrefs } from './prefs'
import { AccentSwatchPicker, DAILY_TIME_PRESETS, LangQuickSwitch, MobileLayoutPreview, MobileLayoutStylePicker, ThemeModePicker } from './lookControls'
import { ServerSetupGuide } from './ServerSetupGuide'
import './settings.css'

type ActiveSheet = null | 'look' | 'manual' | 'guide'
type ManualTab = 'code' | 'url'

const localTimeZone = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai' } catch { return 'Asia/Shanghai' }
}

const hostLabel = (rawUrl: string): string => {
  try { return new URL(rawUrl).host || rawUrl } catch { return rawUrl }
}

/**
 * Daily digest is one server-owned config shared across desktop and mobile.
 * When connecting a phone to a server already initialized on desktop/server, skip the daily-digest setup step
 * and apply the server's existing schedule directly.
 */
export function shouldSkipMobileDailySetup(checked: { documents: number; devices: number }): boolean {
  return checked.documents > 0
}

/**
 * Fallback base URL when a user pastes only a bare short pairing code (without `https://...|`).
 * Never falls back to Capacitor's bundled `https://localhost` / `capacitor://localhost` or any loopback address.
 */
export function resolveMobileFallbackUrl(opts: {
  url?: string
  savedUrl?: string
  isNative?: boolean
  origin?: string
  protocol?: string
}): string | undefined {
  const trimmed = (opts.url ?? '').trim()
  if (trimmed && trimmed !== '/' && !isLoopbackUrl(trimmed)) return trimmed
  const saved = (opts.savedUrl ?? '').trim()
  if (saved && saved !== '/' && !isLoopbackUrl(saved)) return saved
  if (!opts.isNative && opts.protocol?.startsWith('http') && opts.origin && !isLoopbackUrl(opts.origin)) {
    return opts.origin
  }
  return undefined
}

export function validateMobileTargetUrl(rawUrl: string, nativeMobile: boolean): 'E_LOOPBACK_URL' | 'E_MOBILE_HTTPS_REQUIRED' | null {
  const trimmed = rawUrl.trim()
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : (trimmed ? `http://${trimmed}` : trimmed)
  if (isLoopbackUrl(trimmed) || (withScheme !== trimmed && isLoopbackUrl(withScheme))) return 'E_LOOPBACK_URL'
  if (nativeMobile && isPlainHttpUrl(trimmed)) return 'E_MOBILE_HTTPS_REQUIRED'
  return null
}

export function MobileOnboarding({ go, onClose }: { go: (page: 'today' | 'chat') => void; onClose?: () => void }) {
  const t = useT()
  const p = usePrefs()
  const { toast, lang, setLang, theme, setTheme, accent, setAccent } = useStore()
  const hub = useHub()

  const [stage, setStage] = useState<'connect' | 'daily'>('connect')
  const [needsDailySetup, setNeedsDailySetup] = useState(true)
  const [syncedDaily, setSyncedDaily] = useState(false)
  const [remoteDailySnap, setRemoteDailySnap] = useState<{ enabled: boolean; localTime: string } | null>(null)
  const [sheet, setSheet] = useState<ActiveSheet>(null)
  const [manualTab, setManualTab] = useState<ManualTab>('code')

  const [code, setCode] = useState('')
  const codeRef = useRef<HTMLTextAreaElement | null>(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [url, setUrl] = useState(getHub()?.url ?? '')
  const [token, setToken] = useState('')
  const [activeHub, setActiveHub] = useState<HubConfig | null>(hub)

  const [dailyEnabled, setDailyEnabled] = useState(p.setup.dailyEnabled)
  const [dailyTime, setDailyTime] = useState(p.setup.dailyTime || '22:30')
  const [dailyTz, setDailyTz] = useState(localTimeZone)
  const [dailyTouched, setDailyTouched] = useState(false)

  const scanSupported = isScanSupported()

  useEffect(() => {
    const initial = consumePendingConnectCode()
    if (initial) { setCode(initial); setError(''); setStage('connect'); setSheet(null) }
    return subscribePendingConnectCode((next) => {
      consumePendingConnectCode()
      setCode(next)
      setError('')
      setStage('connect')
      setSheet(null)
    })
  }, [])

  const nativeMobile = isNativeApp()
  const resolveFallbackUrl = (): string | undefined => resolveMobileFallbackUrl({
    url,
    savedUrl: getHub()?.url,
    isNative: nativeMobile,
    origin: typeof window !== 'undefined' ? window.location.origin : undefined,
    protocol: typeof window !== 'undefined' ? window.location.protocol : undefined,
  })

  const parsedCode = useMemo(
    () => (code.trim() ? parseConnectionCode(code, resolveFallbackUrl()) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [code, url],
  )
  const parsedUrlIssue = parsedCode ? validateMobileTargetUrl(parsedCode.url, nativeMobile) : null

  const renderErrorText = (err: string): string => {
    if (err === 'E_CONNECTION_CODE') return t('first.join.invalid')
    if (err === 'E_LOOPBACK_URL') return t('mobileSetup.errLoopback')
    if (err === 'E_MOBILE_HTTPS_REQUIRED') return t('mobileSetup.errHttpsRequired')
    if (/^E_[A-Z_]+$/.test(err)) return t('mobileSetup.error', { code: errText(t, err) })
    return err
  }

  const pasteCode = async (openSheetIfFallback = false) => {
    try {
      const text = await navigator.clipboard?.readText?.()
      if (typeof text === 'string' && text.trim()) {
        setCode(text.trim())
        setError('')
        toast(t('mobileSetup.pasted'), { tone: 'ok' })
        return
      }
      toast(t('scan.pasteEmpty'))
    } catch {
      toast(t('scan.pasteDenied'))
    }
    if (openSheetIfFallback) {
      setManualTab('code')
      setSheet('manual')
    } else {
      codeRef.current?.focus()
    }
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
    const skipDaily = shouldSkipMobileDailySetup(checked)
    setNeedsDailySetup(!skipDaily)
    setSyncedDaily(Boolean(skipDaily && remoteDaily))
    setRemoteDailySnap(remoteDaily ? { enabled: remoteDaily.enabled, localTime: remoteDaily.localTime } : null)
    toast(t(skipDaily && remoteDaily ? 'mobileSetup.connectedSynced' : 'mobileSetup.connected'), { tone: 'ok' })
    setSheet(null)
    setStage('daily')
  }

  const finishAndEnter = async () => {
    if (busy) return
    setError(''); setBusy(true)
    try {
      const target = activeHub ?? hub
      if (!target) throw new Error('E_CONNECTION_REQUIRED')
      const checked = await checkServer(target)
      if (needsDailySetup && dailyTouched) {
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
      const syncedSetup = !needsDailySetup && remoteDailySnap
        ? { dailyEnabled: remoteDailySnap.enabled, dailyTime: remoteDailySnap.localTime }
        : needsDailySetup
          ? { dailyEnabled, dailyTime }
          : {}
      setPrefs({
        packApplied: true,
        onboardingDone: true,
        guideDone: cur.onboardingDone ? cur.guideDone : false,
        setup: { ...cur.setup, version: 4, mode: 'remote', ...syncedSetup },
      })
      go(cur.mobileLayoutStyle === 'direct' ? 'chat' : 'today')
    } catch (e) {
      setError(isApiError(e) ? e.code : (e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_SETUP_FAILED'))
    } finally {
      setBusy(false)
    }
  }

  const connect = async (opts?: { codeOverride?: string; mode?: ManualTab }) => {
    if (busy) return
    setError(''); setBusy(true)
    try {
      const activeCode = (opts?.codeOverride ?? code).trim()
      const useManualUrl = opts?.mode === 'url' || (opts?.mode === undefined && activeCode === '')
      let hubConfig: HubConfig
      if (!useManualUrl && activeCode !== '') {
        const parsed = parseConnectionCode(activeCode, resolveFallbackUrl())
        if (parsed === null) throw new Error('E_CONNECTION_CODE')
        const urlIssue = validateMobileTargetUrl(parsed.url, nativeMobile)
        if (urlIssue) throw new Error(urlIssue)
        const joined = await exchangeConnectionCode(parsed, { deviceName: name.trim() || undefined, appVersion: getAppVersion() })
        hubConfig = { url: parsed.url, token: joined.clientToken ?? joined.deviceToken }
      } else {
        const candidate = { url: url.trim(), token: token.trim() }
        if (!candidate.url || !candidate.token) throw new Error('E_VALIDATION')
        const urlIssue = validateMobileTargetUrl(candidate.url, nativeMobile)
        if (urlIssue) throw new Error(urlIssue)
        hubConfig = candidate
      }
      const checked = await checkServer(hubConfig)
      docSync.reset()
      setHub(checked.hub)
      setActiveHub(checked.hub)
      setSheet(null)
      await finishOrAdvance(checked)
    } catch (e) {
      setError(isApiError(e) ? e.code : (e instanceof Error && /^E_/.test(e.message) ? e.message : 'E_NETWORK'))
    } finally {
      setBusy(false)
    }
  }

  const handleScannedCode = (scanned: string) => {
    const trimmed = scanned.trim()
    setCode(trimmed)
    setError('')
    const parsed = parseConnectionCode(trimmed, resolveFallbackUrl())
    if (parsed !== null) {
      const urlIssue = validateMobileTargetUrl(parsed.url, nativeMobile)
      if (urlIssue) {
        setError(urlIssue)
        return
      }
      void connect({ codeOverride: trimmed, mode: 'code' })
    } else {
      setError('E_CONNECTION_CODE')
    }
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

  const manualCanSubmit = manualTab === 'code'
    ? code.trim() !== ''
    : (url.trim() !== '' && token.trim() !== '')

  return (
    <div className="mobile-setup">
      <div className="mobile-setup-shell">
        {stage === 'connect' ? (
          <>
            {/* Top utility bar: quiet appearance & guide triggers (zero clutter on main canvas) */}
            <header className="mobile-top">
              <div className="mobile-top-actions">
                <LangQuickSwitch value={lang} onChange={setLang} disabled={busy} variant="pill" />
                <button
                  type="button"
                  className="mobile-util-pill"
                  onClick={() => setSheet('look')}
                  aria-label={t('mobileSetup.lookTitle')}
                >
                  <Palette size={15} strokeWidth={1.85} aria-hidden />
                  <span>{t('mobileSetup.look')}</span>
                </button>
                <button
                  type="button"
                  className="mobile-util-icon"
                  onClick={() => setSheet('guide')}
                  aria-label={t('mobileSetup.guideTitle')}
                >
                  <HelpCircle size={17} strokeWidth={1.85} aria-hidden />
                </button>
                {onClose && (
                  <button
                    type="button"
                    className="mobile-util-icon"
                    aria-label={t('common.close')}
                    onClick={onClose}
                  >
                    <X size={17} aria-hidden />
                  </button>
                )}
              </div>
            </header>

            {/* Centered airy brand hero */}
            <main className="mobile-hero">
              <div className="mobile-hero-mark-wrap" aria-hidden>
                <span className="mobile-hero-halo" />
                <span className="mobile-hero-emblem">
                  <AiMark size={40} />
                </span>
              </div>
              <span className="mobile-hero-brand">AnywhereAI</span>
              <h1 className="mobile-hero-title">{t('mobileSetup.title')}</h1>
              <p className="mobile-hero-sub">{t('mobileSetup.heroSub')}</p>

              {/* Detected / pasted connection code confirmation card */}
              {code.trim() !== '' && (
                <div className="mobile-detected-card">
                  <div className="mobile-detected-head">
                    <span className={cx('mobile-detected-badge', parsedCode && !parsedUrlIssue ? 'is-ok' : 'is-raw')}>
                      {parsedCode && !parsedUrlIssue && <Check size={13} strokeWidth={2.4} aria-hidden />}
                      <span>{parsedCode && !parsedUrlIssue ? t('mobileSetup.parsedHost') : t('mobileSetup.code')}</span>
                    </span>
                    <button
                      type="button"
                      className="mobile-detected-clear"
                      aria-label={t('common.close')}
                      disabled={busy}
                      onClick={() => { setCode(''); setError('') }}
                    >
                      <X size={14} aria-hidden />
                    </button>
                  </div>
                  <div className="mobile-detected-host">
                    {parsedCode ? hostLabel(parsedCode.url) : code.trim()}
                  </div>
                  {parsedUrlIssue && error === '' && sheet !== 'manual' && (
                    <p className="mobile-err-banner" role="alert" style={{ marginTop: 8 }}>
                      {renderErrorText(parsedUrlIssue)}
                    </p>
                  )}
                </div>
              )}

              {/* Existing hub resume card (only shown when no new code is staged) */}
              {hub && code.trim() === '' && (
                <div className="mobile-existing-card">
                  <div className="mobile-existing-copy">
                    <span className="mobile-existing-dot" aria-hidden />
                    <span className="mobile-existing-url">{t('mobileSetup.current', { url: hostLabel(hub.url) })}</span>
                  </div>
                  <Button variant="secondary" size="sm" disabled={busy} onClick={() => void continueExisting()}>
                    {t('mobileSetup.continue')}
                  </Button>
                </div>
              )}

              {/* Inline error banner (shown on main screen when manual sheet is closed) */}
              {error !== '' && sheet !== 'manual' && (
                <p className="mobile-err-banner" role="alert">
                  {renderErrorText(error)}
                </p>
              )}
            </main>

            {/* Bottom thumb-zone action dock */}
            <footer className="mobile-dock">
              {code.trim() !== '' ? (
                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  block
                  className="mobile-primary-cta"
                  disabled={busy}
                  onClick={() => void connect({ mode: 'code' })}
                >
                  {busy ? (
                    <>
                      <Loader2 size={18} className="spin" aria-hidden />
                      <span>{t('mobileSetup.connecting')}</span>
                    </>
                  ) : (
                    <>
                      <span>{t('mobileSetup.connect')}</span>
                      <ArrowRight size={17} strokeWidth={2} aria-hidden />
                    </>
                  )}
                </Button>
              ) : scanSupported ? (
                <ScanCodeButton
                  variant="primary"
                  size="lg"
                  block
                  className="mobile-primary-cta"
                  disabled={busy}
                  label={t('mobileSetup.scanConnect')}
                  scanningLabel={t('scan.opening')}
                  onResult={handleScannedCode}
                  onError={(msg) => setError(msg)}
                />
              ) : (
                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  block
                  className="mobile-primary-cta"
                  disabled={busy}
                  icon={ClipboardPaste}
                  onClick={() => void pasteCode(true)}
                >
                  {t('scan.paste')}
                </Button>
              )}

              <div className={cx('mobile-dock-sub', !scanSupported && code.trim() === '' && 'is-single')}>
                {(scanSupported || code.trim() !== '') && (
                  <button
                    type="button"
                    className="mobile-soft-cta"
                    disabled={busy}
                    onClick={() => void pasteCode(true)}
                  >
                    <ClipboardPaste size={15} strokeWidth={1.9} aria-hidden />
                    <span>{t('scan.paste')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="mobile-soft-cta"
                  disabled={busy}
                  onClick={() => { setError(''); setManualTab('code'); setSheet('manual') }}
                >
                  <SlidersHorizontal size={15} strokeWidth={1.9} aria-hidden />
                  <span>{t('mobileSetup.manual')}</span>
                </button>
              </div>

              <button
                type="button"
                className="mobile-guide-link"
                onClick={() => setSheet('guide')}
              >
                {t('mobileSetup.howToGet')}
              </button>
            </footer>

            {/* Sheet 1: Appearance & Language (on-demand only — never clutters landing or repeats in stage 2) */}
            <Overlay
              open={sheet === 'look'}
              onClose={() => setSheet(null)}
              title={t('mobileSetup.lookTitle')}
              compact
            >
              <div className="mobile-sheet-stack">
                <div className="mobile-sheet-sec">
                  <span className="mobile-sheet-label">{t('settings.look.theme')}</span>
                  <ThemeModePicker label={t('settings.look.theme')} value={theme} onChange={setTheme} />
                </div>

                <div className="mobile-sheet-sec">
                  <span className="mobile-sheet-label">{t('settings.look.accent')}</span>
                  <AccentSwatchPicker label={t('settings.look.accent')} value={accent} onChange={setAccent} />
                </div>

                <div className="mobile-sheet-sec">
                  <span className="mobile-sheet-label">{t('onboarding.s1.lang')}</span>
                  <div className="mobile-lang-seg" role="group" aria-label={t('onboarding.s1.lang')}>
                    <button type="button" className={cx(lang === 'zh' && 'is-on')} onClick={() => setLang('zh')}>简体中文</button>
                    <button type="button" className={cx(lang === 'en' && 'is-on')} onClick={() => setLang('en')}>English</button>
                  </div>
                </div>

                <div className="mobile-sheet-sec">
                  <span className="mobile-sheet-label">{t('settings.look.mobileLayoutStyle')}</span>
                  <MobileLayoutStylePicker
                    label={t('settings.look.mobileLayoutStyle')}
                    value={p.mobileLayoutStyle}
                    onChange={(v) => setPrefs({ mobileLayoutStyle: v })}
                  />
                </div>

                <Button type="button" variant="primary" size="lg" block onClick={() => setSheet(null)}>
                  {t('common.done')}
                </Button>
              </div>
            </Overlay>

            {/* Sheet 2: Manual Setup (Connection code | URL & Token + Optional Device Name) */}
            <Overlay
              open={sheet === 'manual'}
              onClose={() => setSheet(null)}
              title={t('mobileSetup.manualTitle')}
              compact
            >
              <div className="mobile-sheet-stack">
                <div className="mobile-lang-seg" role="tablist" aria-label={t('first.connect.methodLabel')}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={manualTab === 'code'}
                    className={cx(manualTab === 'code' && 'is-on')}
                    onClick={() => { setManualTab('code'); setError('') }}
                  >
                    {t('mobileSetup.tabCode')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={manualTab === 'url'}
                    className={cx(manualTab === 'url' && 'is-on')}
                    onClick={() => { setManualTab('url'); setError('') }}
                  >
                    {t('mobileSetup.tabManual')}
                  </button>
                </div>

                {manualTab === 'code' ? (
                  <div className="mobile-sheet-sec">
                    <div className="row between gap-2" style={{ alignItems: 'center' }}>
                      <label className="mobile-sheet-label" htmlFor="mobile-join-code">{t('mobileSetup.code')}</label>
                      <button
                        type="button"
                        className="mobile-inline-paste"
                        disabled={busy}
                        onClick={() => void pasteCode(false)}
                      >
                        <ClipboardPaste size={13} aria-hidden />
                        <span>{t('mobileSetup.pasteShort')}</span>
                      </button>
                    </div>
                    <AutoGrowTextarea
                      ref={codeRef}
                      id="mobile-join-code"
                      className="textarea"
                      minRows={2}
                      value={code}
                      readOnly={busy}
                      aria-busy={busy || undefined}
                      placeholder={t('first.join.placeholder')}
                      onChange={(e) => { if (busy) return; setCode(e.target.value); setError('') }}
                      aria-label={t('mobileSetup.code')}
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                    {parsedCode && !parsedUrlIssue && (
                      <div className="mobile-parsed-chip">
                        <Check size={12} strokeWidth={2.5} aria-hidden />
                        <span>{t('mobileSetup.parsedHost')}: {hostLabel(parsedCode.url)}</span>
                      </div>
                    )}
                    {parsedUrlIssue && error === '' && (
                      <p className="mobile-err-banner" role="alert">
                        {renderErrorText(parsedUrlIssue)}
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="stack gap-3">
                    <label className="agent-setup-field">
                      <span className="mobile-sheet-label">{t('first.server.url')}</span>
                      <input
                        className="input"
                        value={url}
                        disabled={busy}
                        placeholder="https://hub.example.com"
                        onChange={(e) => { setUrl(e.target.value); setError('') }}
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                      />
                    </label>
                    <label className="agent-setup-field">
                      <span className="mobile-sheet-label">{t('first.server.token')}</span>
                      <input
                        className="input"
                        type="password"
                        autoComplete="off"
                        value={token}
                        disabled={busy}
                        placeholder={t('first.server.token')}
                        onChange={(e) => { setToken(e.target.value); setError('') }}
                      />
                    </label>
                  </div>
                )}

                <label className="agent-setup-field">
                  <span className="mobile-sheet-label">{t('mobileSetup.name')}</span>
                  <input
                    className="input"
                    value={name}
                    disabled={busy}
                    placeholder={t('mobileSetup.namePh')}
                    onChange={(e) => setName(e.target.value)}
                    aria-label={t('mobileSetup.name')}
                  />
                </label>

                {error !== '' && (
                  <p className="mobile-err-banner" role="alert">
                    {renderErrorText(error)}
                  </p>
                )}

                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  block
                  disabled={busy || !manualCanSubmit}
                  onClick={() => void connect({ mode: manualTab })}
                >
                  {busy ? (
                    <>
                      <Loader2 size={16} className="spin" aria-hidden />
                      <span>{t('mobileSetup.connecting')}</span>
                    </>
                  ) : (
                    t('mobileSetup.connect')
                  )}
                </Button>
              </div>
            </Overlay>

            {/* Sheet 3: Clean 2-step guide + collapsible ServerSetupGuide */}
            <Overlay
              open={sheet === 'guide'}
              onClose={() => setSheet(null)}
              title={t('mobileSetup.guideTitle')}
              compact
            >
              <div className="mobile-sheet-stack">
                <div className="mobile-guide-cards">
                  <div className="mobile-guide-step">
                    <span className="mobile-guide-icon" aria-hidden><Laptop size={17} /></span>
                    <div className="stack gap-1">
                      <strong>{t('mobileSetup.guideS1Title')}</strong>
                      <p>{t('mobileSetup.step1')}</p>
                    </div>
                  </div>
                  <div className="mobile-guide-step">
                    <span className="mobile-guide-icon" aria-hidden><ScanLine size={17} /></span>
                    <div className="stack gap-1">
                      <strong>{t('mobileSetup.guideS2Title')}</strong>
                      <p>{scanSupported ? t('mobileSetup.step2') : t('mobileSetup.step2Paste')}</p>
                    </div>
                  </div>
                </div>

                <ServerSetupGuide
                  compact
                  defaultTab="installed"
                  tabs={['installed', 'credentials', 'prereqs']}
                />

                <Button type="button" variant="primary" size="lg" block onClick={() => setSheet(null)}>
                  {t('common.done')}
                </Button>
              </div>
            </Overlay>
          </>
        ) : (
          /* Stage 2: Mobile chat layout choice (+ Daily Digest only for brand-new uninitialized server) */
          <div className="mobile-daily-stage">
            <header className="mobile-top">
              <div className="mobile-top-actions">
                <LangQuickSwitch value={lang} onChange={setLang} disabled={busy} variant="pill" />
                {onClose && (
                  <button type="button" className="mobile-util-icon" aria-label={t('common.close')} onClick={onClose}>
                    <X size={17} aria-hidden />
                  </button>
                )}
              </div>
            </header>

            <main className="mobile-daily-body">
              <div className="onb-connected-bar" role="status">
                <Check size={15} aria-hidden />
                <span>{t(syncedDaily ? 'mobileSetup.connectedSynced' : 'mobileSetup.connected')}</span>
              </div>

              <div className="stack gap-1">
                <h1 className="mobile-daily-title">
                  {t(needsDailySetup ? 'mobileSetup.finishTitle' : 'mobileSetup.layoutStageTitle')}
                </h1>
                <p className="settings-hint">
                  {t(needsDailySetup ? 'mobileSetup.finishLead' : 'mobileSetup.layoutStageLead')}
                </p>
              </div>

              <div className="stack gap-2">
                {needsDailySetup && (
                  <div className="row between gap-2 wrap" style={{ alignItems: 'baseline' }}>
                    <span className="mobile-sheet-label">{t('settings.look.mobileLayoutStyle')}</span>
                    <span className="settings-hint">{t('mobileSetup.layoutSectionHint')}</span>
                  </div>
                )}
                <MobileLayoutPreview value={p.mobileLayoutStyle} compact={needsDailySetup} />
                <MobileLayoutStylePicker
                  variant="segmented"
                  label={t('settings.look.mobileLayoutStyle')}
                  value={p.mobileLayoutStyle}
                  onChange={(v) => setPrefs({ mobileLayoutStyle: v })}
                />
              </div>

              {needsDailySetup && (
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
              )}

              {error !== '' && (
                <p className="mobile-err-banner" role="alert">
                  {renderErrorText(error)}
                </p>
              )}
            </main>

            <footer className="mobile-dock">
              <Button
                type="button"
                variant="primary"
                size="lg"
                block
                className="mobile-primary-cta"
                disabled={busy}
                onClick={() => void finishAndEnter()}
              >
                {busy ? t('first.busy') : t('first.done.go')}
              </Button>
            </footer>
          </div>
        )}
      </div>
    </div>
  )
}
