/**
 * Unified one-click OAuth2 popup sign-in card (Gmail, Outlook/M365, Feishu/Lark, Slack, Discord).
 * - When the hub has OAuth app credentials configured (env or encrypted DB), shows a single Sign-In button
 *   that opens the official login popup, listens to postMessage + polls the session, and hands back an
 *   opaque server-side `claimToken` plus auto-discovered folders/channels.
 * - When the hub has not configured that provider's OAuth app yet, offers a clean one-time inline setup form
 *   with one-click copyable Redirect URI and developer console link.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, CheckCircle2, ExternalLink, LogIn, Settings2 } from 'lucide-react'
import { Copy, RefreshCw } from '../../ui/icons'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { openExternal } from '../../lib/native'
import { copyText } from '../../lib/clipboard'
import {
  sourcesApi,
  type OAuthAppStatus,
  type OAuthProviderId,
  type SourceSubject,
} from '../../lib/api/sources'
import { Button, brandIcon } from '../../ui'

/** The sign-in button carries the identity provider's own mark. */
const PROVIDER_MARK: Record<OAuthProviderId, ReturnType<typeof brandIcon>> = {
  google: brandIcon('google'), microsoft: brandIcon('microsoft'), feishu: brandIcon('feishu'), lark: brandIcon('feishu'),
  slack: brandIcon('slack'), discord: brandIcon('discord'),
}

const PROVIDER_FALLBACK_LABELS: Record<OAuthProviderId, { zh: string; en: string }> = {
  google: { zh: 'Google / Gmail', en: 'Google / Gmail' },
  microsoft: { zh: 'Microsoft / Outlook', en: 'Microsoft / Outlook' },
  feishu: { zh: '飞书', en: 'Feishu' },
  lark: { zh: 'Lark', en: 'Lark' },
  slack: { zh: 'Slack', en: 'Slack' },
  discord: { zh: 'Discord', en: 'Discord' },
}

/** A sign-in that was started but not yet confirmed (survives page navigations, expires with the server). */
interface PendingOAuthSignIn {
  provider: string
  sourceId?: string
  sessionId: string
  authorizeUrl: string
  startedAt: number
  openedBrowser: boolean
}

const PENDING_KEY = 'aa.oauth.pending'
const PENDING_TTL_MS = 15 * 60_000

function readPendingSignIn(): PendingOAuthSignIn | null {
  try {
    const raw = localStorage.getItem(PENDING_KEY)
    if (!raw) return null
    const p = JSON.parse(raw) as PendingOAuthSignIn
    if (!p?.sessionId || !p.provider || !p.startedAt || Date.now() - p.startedAt > PENDING_TTL_MS) {
      localStorage.removeItem(PENDING_KEY)
      return null
    }
    return p
  } catch {
    return null
  }
}

function savePendingSignIn(p: PendingOAuthSignIn): void {
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(p)) } catch { /* storage full/private mode */ }
}

function clearPendingSignIn(): void {
  try { localStorage.removeItem(PENDING_KEY) } catch { /* ignore */ }
}

export interface OAuthCompletedPayload {
  claimToken?: string
  reconnected?: boolean
  accountLabel: string
  subjects: SourceSubject[]
  suggestedConfig?: Record<string, unknown>
}

export function OAuthConnectCard({
  provider,
  appStatus,
  sourceId,
  onAppUpdated,
  onCompleted,
  onBackToMethods,
}: {
  provider: OAuthProviderId
  appStatus?: OAuthAppStatus
  sourceId?: string
  onAppUpdated?: (updated: OAuthAppStatus) => void
  onCompleted(payload: OAuthCompletedPayload): void
  /** Present when the wizard has a method step: lets the user fall back to a no-config method. */
  onBackToMethods?: () => void
}) {
  const t = useT()
  const lang = useLang()
  const { toast } = useStore()

  const [status, setStatus] = useState<OAuthAppStatus | undefined>(appStatus)
  const [phase, setPhase] = useState<'idle' | 'starting' | 'waiting' | 'completed' | 'error' | 'expired'>('idle')
  const [authorizeUrl, setAuthorizeUrl] = useState('')
  const [accountLabel, setAccountLabel] = useState('')
  const [subjectCount, setSubjectCount] = useState(0)
  const [errDetail, setErrDetail] = useState('')
  // The desktop shell opens external links in the system browser and denies popups; this remembers
  // that the sign-in page was handed over there, so the copy matches what the user actually sees.
  const [openedBrowser, setOpenedBrowser] = useState(false)

  // One-time hub OAuth app config inputs
  const [clientId, setClientId] = useState(appStatus?.clientId ?? '')
  const [clientSecret, setClientSecret] = useState('')
  const [botToken, setBotToken] = useState('')
  const [savingApp, setSavingApp] = useState(false)
  const [showManage, setShowManage] = useState(false)

  const sessionIdRef = useRef<string | null>(null)
  const timerRef = useRef<number | null>(null)
  const popupRef = useRef<Window | null>(null)
  const aliveRef = useRef(true)
  // The wizard re-renders on unrelated page activity; keeping the callback in a ref means the polling loop
  // never depends on a fresh prop identity (that used to tear the timer down mid-sign-in).
  const onCompletedRef = useRef(onCompleted)
  onCompletedRef.current = onCompleted
  const pollOnceRef = useRef<(sid: string) => Promise<void>>(async () => {})

  const clearPoll = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => {
    setStatus(appStatus)
    if (appStatus?.clientId) setClientId(appStatus.clientId)
  }, [appStatus])

  // Load status on demand if parent didn't pass it (e.g., re-auth inside SourceDetails)
  useEffect(() => {
    if (appStatus) return
    let mounted = true
    void sourcesApi.oauthApps().then((r) => {
      if (!mounted) return
      const found = r.apps.find((a) => a.provider === provider)
      if (found) {
        setStatus(found)
        if (found.clientId) setClientId(found.clientId)
      }
    }).catch(() => {})
    return () => { mounted = false }
  }, [appStatus, provider])

  // Reset transient state if provider switches (e.g., Feishu CN <-> Lark Global)
  useEffect(() => {
    clearPoll()
    sessionIdRef.current = null
    setPhase('idle')
    setAuthorizeUrl('')
    setErrDetail('')
    setOpenedBrowser(false)
  }, [provider, clearPoll])

  const pollOnce = useCallback(
    async (sid: string) => {
      if (!aliveRef.current || sessionIdRef.current !== sid) return
      try {
        const res = await sourcesApi.pollOAuthSession(sid)
        if (!aliveRef.current || sessionIdRef.current !== sid) return
        if (res.status === 'completed') {
          clearPoll()
          clearPendingSignIn()
          const label = res.accountLabel || provider
          const subjects = res.subjects ?? []
          setAccountLabel(label)
          setSubjectCount(subjects.length)
          setPhase('completed')
          try { popupRef.current?.close() } catch { /* cross-origin close ignored */ }
          onCompletedRef.current({
            claimToken: res.claimToken,
            reconnected: res.reconnected,
            accountLabel: label,
            subjects,
            suggestedConfig: res.suggestedConfig,
          })
          return
        }
        if (res.status === 'error') {
          clearPoll()
          clearPendingSignIn()
          setErrDetail(res.errorMessage || res.errorCode || 'E_CONNECTOR_AUTH')
          setPhase('error')
          return
        }
        if (res.status === 'expired') {
          clearPoll()
          clearPendingSignIn()
          setPhase('expired')
          return
        }
        timerRef.current = window.setTimeout(() => { void pollOnceRef.current(sid) }, 1200)
      } catch (e) {
        if (!aliveRef.current) return
        setErrDetail(isApiError(e) ? e.code : 'E_NETWORK')
        const pending = readPendingSignIn()
        if (pending?.sessionId === sid) {
          // A blip (sleep, network switch, hub restart) must not kill the sign-in: keep polling until it expires.
          timerRef.current = window.setTimeout(() => { void pollOnceRef.current(sid) }, 3000)
        } else {
          setPhase('error')
        }
      }
    },
    [clearPoll, provider],
  )
  pollOnceRef.current = pollOnce

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      clearPoll()
    }
  }, [clearPoll])

  // Reset transient state when the provider switches (e.g. Feishu CN <-> Lark Global).
  useEffect(() => {
    clearPoll()
    sessionIdRef.current = null
    setPhase('idle')
    setAuthorizeUrl('')
    setErrDetail('')
    setOpenedBrowser(false)
  }, [provider, clearPoll])

  // Resume a sign-in that was started before this card mounted (page navigation / app restart).
  useEffect(() => {
    const pending = readPendingSignIn()
    if (!pending || pending.provider !== provider || (pending.sourceId ?? '') !== (sourceId ?? '')) return
    sessionIdRef.current = pending.sessionId
    setAuthorizeUrl(pending.authorizeUrl)
    setOpenedBrowser(pending.openedBrowser)
    setPhase('waiting')
    timerRef.current = window.setTimeout(() => { void pollOnceRef.current(pending.sessionId) }, 300)
    return () => clearPoll()
  }, [provider, sourceId, clearPoll])

  // The browser tab comes back into focus after the user authorises: check immediately instead of waiting.
  useEffect(() => {
    const pollIfPending = () => {
      const sid = sessionIdRef.current
      if (!sid) return
      clearPoll()
      void pollOnceRef.current(sid)
    }
    const onVisible = () => { if (document.visibilityState === 'visible') pollIfPending() }
    const onMessage = (ev: MessageEvent) => {
      const d = ev.data as { type?: string; sessionId?: string } | null
      if (d?.type === 'anywhereai:oauth' && d.sessionId && d.sessionId === sessionIdRef.current) pollIfPending()
    }
    window.addEventListener('focus', pollIfPending)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('message', onMessage)
    return () => {
      window.removeEventListener('focus', pollIfPending)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('message', onMessage)
    }
  }, [clearPoll])

  const startPopup = async () => {
    clearPoll()
    setPhase('starting')
    setErrDetail('')
    // Open popup synchronously on click to avoid browser popup blockers.
    const w = 560
    const h = 720
    const left = Math.max(0, Math.round((window.screen.width - w) / 2))
    const top = Math.max(0, Math.round((window.screen.height - h) / 2))
    const popup = window.open(
      'about:blank',
      'anywhereai_oauth_popup',
      `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`,
    )
    popupRef.current = popup

    try {
      const started = await sourcesApi.startOAuth(provider, sourceId)
      if (!aliveRef.current) {
        try { popup?.close() } catch { /* ignore */ }
        return
      }
      sessionIdRef.current = started.sessionId
      setAuthorizeUrl(started.authorizeUrl)
      setPhase('waiting')
      const blocked = !popup || popup.closed
      if (!blocked) {
        popup.location.href = started.authorizeUrl
        popup.focus()
      } else {
        // Electron shells deny window.open and route external links to the system browser.
        // Hand the page over there directly so the primary button never looks dead.
        setOpenedBrowser(true)
        openExternal(started.authorizeUrl)
      }
      // Remember the sign-in so navigating away (or closing the browser tab first) does not lose the result.
      savePendingSignIn({
        provider,
        ...(sourceId ? { sourceId } : {}),
        sessionId: started.sessionId,
        authorizeUrl: started.authorizeUrl,
        startedAt: Date.now(),
        openedBrowser: blocked,
      })
      timerRef.current = window.setTimeout(() => { void pollOnceRef.current(started.sessionId) }, 1000)
    } catch (e) {
      try { popup?.close() } catch { /* ignore */ }
      if (!aliveRef.current) return
      setErrDetail(isApiError(e) ? e.message || e.code : 'E_CONNECTOR_CONFIG')
      setPhase('error')
    }
  }

  const saveApp = async () => {
    if (!clientId.trim() || (!clientSecret.trim() && !status?.hasClientSecret)) return
    setSavingApp(true)
    setErrDetail('')
    try {
      const res = await sourcesApi.saveOAuthApp(provider, {
        clientId: clientId.trim(),
        ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
        ...(botToken.trim() ? { botToken: botToken.trim() } : {}),
      })
      if (!aliveRef.current) return
      setStatus(res.app)
      setClientSecret('')
      setBotToken('')
      setShowManage(false)
      onAppUpdated?.(res.app)
      toast(t('sources.oauth.appSaved'))
    } catch (e) {
      if (aliveRef.current) setErrDetail(isApiError(e) ? e.code : 'E_NETWORK')
    } finally {
      if (aliveRef.current) setSavingApp(false)
    }
  }

  const copyRedirect = () => {
    if (!status?.redirectUri) return
    void copyText(status.redirectUri).then((ok) => toast(t(ok ? 'sources.copied' : 'sources.copyFailed')))
  }

  const fallbackLabel = PROVIDER_FALLBACK_LABELS[provider]
  const providerLabel =
    (lang === 'zh' ? status?.labelZh : status?.labelEn) ||
    (lang === 'zh' ? fallbackLabel.zh : fallbackLabel.en)
  const configured = Boolean(status?.configured)
  // A loopback callback can never be registered with the identity provider; warn instead of pretending.
  const redirectIsLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|$)/.test(status?.redirectUri ?? '')

  const renderConfigForm = () => (
    <div className="sources-oauth-config">
      {status && (
        <>
          <p className="muted">{lang === 'zh' ? status.setupHintZh : status.setupHintEn}</p>
          <div className="sources-oauth-redirect">
            <span className="sources-oauth-redirect-label">{t('sources.oauth.redirectUri')}</span>
            <div className="sources-inline-input">
              <code className="sources-cmd sources-redirect-code">{status.redirectUri}</code>
              <Button variant="ghost" icon={Copy} onClick={copyRedirect}>
                {t('sources.oauth.copyRedirect')}
              </Button>
            </div>
            <p className="sources-calm-note">{t('sources.oauth.redirectHint')}</p>
            {redirectIsLoopback && (
              <p className="sources-warn-note">{t('sources.oauth.localRedirectWarn')}</p>
            )}
          </div>
          <div className="sources-oauth-links-row">
            {provider === 'google' && (
              <a
                className="sources-oauth-console-link"
                href="https://console.cloud.google.com/apis/library/gmail.googleapis.com"
                target="_blank"
                rel="noreferrer"
              >
                {t('sources.oauth.enableGmailApi')} <ExternalLink size={13} />
              </a>
            )}
            <a
              className="sources-oauth-console-link"
              href={status.consoleUrl}
              target="_blank"
              rel="noreferrer"
            >
              {t('sources.oauth.openConsole')} <ExternalLink size={13} />
            </a>
          </div>
        </>
      )}

      <div className="sources-form-row">
        <label className="sources-field">
          {t('sources.oauth.clientId')}
          <input
            className="input"
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
            placeholder="Client ID"
          />
        </label>
        <label className="sources-field">
          {t('sources.oauth.clientSecret')}
          <input
            className="input"
            type="password"
            value={clientSecret}
            onChange={(e) => setClientSecret(e.target.value)}
            placeholder={status?.hasClientSecret ? '•••••••• (saved)' : 'Client Secret'}
          />
        </label>
      </div>

      {status?.needsBotToken && (
        <label className="sources-field">
          {t('sources.oauth.botToken')}
          <input
            className="input"
            type="password"
            value={botToken}
            onChange={(e) => setBotToken(e.target.value)}
            placeholder={status.hasBotToken ? '•••••••• (saved)' : 'MTI3...'}
          />
        </label>
      )}

      <div className="sources-actions">
        <Button
          variant="primary"
          disabled={
            savingApp ||
            !clientId.trim() ||
            (!clientSecret.trim() && !status?.hasClientSecret) ||
            (Boolean(status?.needsBotToken) && !botToken.trim() && !status?.hasBotToken)
          }
          onClick={() => void saveApp()}
        >
          {t('sources.oauth.saveApp')}
        </Button>
        <span className="sources-enc-note">{t('sources.simple.encryptedShort')}</span>
      </div>
    </div>
  )

  return (
    <div className="sources-oauth-card">
      {configured ? (
        <>
          <div className="sources-oauth-head">
            <div>
              <strong>{providerLabel}</strong>
              <p>{t('sources.oauth.subReady')}</p>
            </div>
          </div>

          {(phase === 'idle' || phase === 'expired' || phase === 'error') && (
            <div className="sources-oauth-cta">
              <Button variant="primary" icon={sourceId ? LogIn : PROVIDER_MARK[provider] ?? LogIn} onClick={() => void startPopup()}>
                {sourceId
                  ? t('sources.oauth.reauth')
                  : t('sources.oauth.signIn', { provider: providerLabel })}
              </Button>
            </div>
          )}

          {phase === 'starting' && <p className="muted">{t('sources.testing')}</p>}

          {phase === 'waiting' && (
            <div className="sources-oauth-waiting">
              <p>{t(openedBrowser ? 'sources.oauth.waitingBrowser' : 'sources.oauth.waiting')}</p>
              {errDetail && <p className="sources-warn-note">{t('sources.oauth.retrying', { detail: errDetail })}</p>}
              <div className="sources-oauth-wait-actions">
                {authorizeUrl && (
                  <a
                    className="sources-oauth-console-link"
                    href={authorizeUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('sources.oauth.openFallback')}
                  </a>
                )}
                <Button variant="ghost" icon={RefreshCw} onClick={() => void startPopup()}>
                  {t('sources.oauth.reauth')}
                </Button>
              </div>
            </div>
          )}

          {phase === 'completed' && (
            <div className="sources-test-banner is-ok">
              <CheckCircle2 size={16} />
              <span>
                {sourceId
                  ? t('sources.oauth.reconnected', { account: accountLabel })
                  : subjectCount > 0
                    ? t('sources.oauth.completed', { account: accountLabel, count: subjectCount })
                    : t('sources.oauth.completedNoSubjects', { account: accountLabel })}
              </span>
            </div>
          )}

          {phase === 'expired' && <p className="sources-warn-note">{t('sources.oauth.expired')}</p>}

          {phase === 'error' && errDetail && (
            <div className="sources-error" role="alert">
              {t('sources.oauth.failed', { detail: errDetail })}
            </div>
          )}

          <div className="sources-oauth-footer">
            <button
              type="button"
              className="sources-link-btn"
              onClick={() => setShowManage((v) => !v)}
            >
              <Settings2 size={13} /> {t('sources.oauth.manageApp')}
            </button>
          </div>
          {showManage && (
            <>
              {status?.source === 'env' && status.clientId && (
                <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                  {t('sources.oauth.envManaged', { clientId: status.clientId.slice(0, 18) + '…' })}
                </p>
              )}
              {renderConfigForm()}
            </>
          )}
        </>
      ) : (
        <>
          <div className="sources-oauth-head">
            <div>
              <strong>{t('sources.oauth.notConfiguredTitle')}</strong>
              <p>{t('sources.oauth.notConfiguredHint')}</p>
            </div>
          </div>
          {onBackToMethods && (
            <button type="button" className="sources-link-btn" onClick={onBackToMethods}>
              <ArrowLeft size={13} /> {t(provider === 'google' ? 'sources.oauth.useSimplerGoogle' : 'sources.oauth.useSimpler')}
            </button>
          )}
          <details className="sources-collapse">
            <summary>{t('sources.oauth.advancedConfig')}</summary>
            <div className="sources-collapse-body">{renderConfigForm()}</div>
          </details>
          {errDetail && (
            <div className="sources-error" role="alert">
              {t('sources.error', { code: errDetail })}
            </div>
          )}
        </>
      )}
    </div>
  )
}
