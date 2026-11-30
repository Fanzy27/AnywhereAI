import { useCallback, useEffect, useRef, useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { Check, RefreshCw } from '../../ui/icons'
import { Button, Overlay } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { openExternal } from '../../lib/native'
import { getMcpStore, useMcpStore } from '../../features/mcp/mcpStore'
import { errText } from '../../features/live/errors'
import './mcp.css'

export function McpOAuthModal({
  open,
  serverId,
  serverName,
  onClose,
}: {
  open: boolean
  serverId: string | null
  serverName: string
  onClose: () => void
}) {
  const t = useT()
  const { toast } = useStore()
  const flow = useMcpStore((s) => (serverId ? s.oauthFlowsByServer[serverId] : undefined))

  const [callbackUrl, setCallbackUrl] = useState('')
  const [finishing, setFinishing] = useState(false)
  const [finishErr, setFinishErr] = useState('')
  const [openedBrowser, setOpenedBrowser] = useState(false)
  const [showPaste, setShowPaste] = useState(false)
  const [retryCount, setRetryCount] = useState(0)

  const aliveRef = useRef(true)
  const popupRef = useRef<Window | null>(null)
  const pollActiveRef = useRef<string | null>(null)
  const flowAttemptRef = useRef(0)
  const inFlightAttemptRef = useRef<{ serverId: string; attemptId: number } | null>(null)
  const settledFlowRef = useRef<string | null>(null)
  const handledRetryRef = useRef(0)
  const autoCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const toastRef = useRef(toast)
  toastRef.current = toast
  const tRef = useRef(t)
  tRef.current = t
  const serverNameRef = useRef(serverName)
  serverNameRef.current = serverName
  const activeSessionRef = useRef<{ open: boolean; serverId: string | null }>({ open, serverId })
  activeSessionRef.current = { open, serverId }

  const stopTimers = useCallback(() => {
    pollActiveRef.current = null
    if (autoCloseTimerRef.current !== null) {
      clearTimeout(autoCloseTimerRef.current)
      autoCloseTimerRef.current = null
    }
  }, [])

  const invalidateSession = useCallback(() => {
    flowAttemptRef.current += 1
    inFlightAttemptRef.current = null
    settledFlowRef.current = null
    stopTimers()
  }, [stopTimers])

  const markCompleted = useCallback((flowId: string) => {
    if (settledFlowRef.current === flowId) return
    settledFlowRef.current = flowId
    pollActiveRef.current = null
    try { popupRef.current?.close() } catch { /* ignore */ }
    const sid = activeSessionRef.current.serverId
    if (sid) void getMcpStore().getState().testServer(sid).catch(() => undefined)
    toastRef.current(tRef.current('mcp.oauth.completed', { name: serverNameRef.current }), { tone: 'ok' })
    if (autoCloseTimerRef.current !== null) {
      clearTimeout(autoCloseTimerRef.current)
    }
    autoCloseTimerRef.current = setTimeout(() => {
      autoCloseTimerRef.current = null
      if (aliveRef.current) onCloseRef.current()
    }, 900)
  }, [])

  const runWaitLoop = useCallback(async (sid: string, flowId: string) => {
    if (settledFlowRef.current === flowId || pollActiveRef.current === flowId) return
    pollActiveRef.current = flowId
    while (
      aliveRef.current &&
      pollActiveRef.current === flowId &&
      activeSessionRef.current.open &&
      activeSessionRef.current.serverId === sid
    ) {
      try {
        const res = await getMcpStore().getState().pollOAuthFlow(sid, flowId, 10_000)
        if (
          !aliveRef.current ||
          pollActiveRef.current !== flowId ||
          !activeSessionRef.current.open ||
          activeSessionRef.current.serverId !== sid
        ) {
          return
        }
        if (res.status === 'completed' || res.status === 'failed' || res.status === 'expired') {
          pollActiveRef.current = null
          if (res.status === 'completed') {
            markCompleted(flowId)
          }
          return
        }
      } catch (e) {
        if (!aliveRef.current || pollActiveRef.current !== flowId) return
        if (isApiError(e) && (e.code === 'E_NOT_FOUND' || e.code === 'E_FORBIDDEN')) {
          pollActiveRef.current = null
          return
        }
        await new Promise((r) => setTimeout(r, 1500))
      }
    }
  }, [markCompleted])

  const startFlow = useCallback(async (sid: string, forceManual = false) => {
    stopTimers()
    settledFlowRef.current = null
    const attemptId = ++flowAttemptRef.current
    inFlightAttemptRef.current = { serverId: sid, attemptId }
    setFinishErr('')
    setCallbackUrl('')
    setOpenedBrowser(false)
    setShowPaste(forceManual)

    // Synchronous popup open on user click to avoid browser popup blockers.
    let popup: Window | null = null
    if (!forceManual && typeof window !== 'undefined' && typeof window.open === 'function') {
      const w = 560
      const h = 720
      const left = Math.max(0, Math.round((window.screen.width - w) / 2))
      const top = Math.max(0, Math.round((window.screen.height - h) / 2))
      popup = window.open(
        'about:blank',
        'anywhereai_mcp_oauth_popup',
        `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`,
      )
      popupRef.current = popup
    }

    const st = getMcpStore().getState()
    try {
      const started = await st.startOAuthFlow(sid, { mode: forceManual ? 'manual' : 'popup' })
      if (inFlightAttemptRef.current?.attemptId === attemptId) {
        inFlightAttemptRef.current = null
      }
      if (
        !aliveRef.current ||
        flowAttemptRef.current !== attemptId ||
        !activeSessionRef.current.open ||
        activeSessionRef.current.serverId !== sid
      ) {
        try { popup?.close() } catch { /* ignore */ }
        return
      }
      const blocked = !popup || popup.closed
      if (popup && !blocked && !forceManual) {
        popup.location.href = started.authorizationUrl
        popup.focus()
      } else {
        setOpenedBrowser(true)
        setShowPaste(true)
        openExternal(started.authorizationUrl)
      }
      void runWaitLoop(sid, started.flowId)
    } catch (e) {
      if (inFlightAttemptRef.current?.attemptId === attemptId) {
        inFlightAttemptRef.current = null
      }
      try { popup?.close() } catch { /* ignore */ }
      if (
        !aliveRef.current ||
        flowAttemptRef.current !== attemptId ||
        !activeSessionRef.current.open ||
        activeSessionRef.current.serverId !== sid
      ) {
        return
      }
      // Loopback-to-remote Hub without AA_PUBLIC_URL returns E_CONNECTOR_CONFIG for popup mode; retry with manual paste mode.
      if (!forceManual && isApiError(e) && e.code === 'E_CONNECTOR_CONFIG') {
        void startFlow(sid, true)
        return
      }
      setFinishErr(
        isApiError(e)
          ? errText(tRef.current, e.code, e.details, e.message)
          : tRef.current('mcp.oauth.failed', { error: 'E_NETWORK' }),
      )
    }
  }, [runWaitLoop, stopTimers])

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      stopTimers()
    }
  }, [stopTimers])

  useEffect(() => {
    const isExplicitRetry = retryCount !== handledRetryRef.current
    handledRetryRef.current = retryCount
    if (!open || !serverId) {
      invalidateSession()
      return
    }
    const existing = getMcpStore().getState().oauthFlowsByServer[serverId]
    const hasLiveAttempt =
      inFlightAttemptRef.current?.serverId === serverId &&
      inFlightAttemptRef.current?.attemptId === flowAttemptRef.current
    if (
      isExplicitRetry ||
      !existing ||
      existing.status === 'failed' ||
      existing.status === 'expired' ||
      existing.status === 'completed' ||
      (existing.status === 'starting' && !hasLiveAttempt)
    ) {
      void startFlow(serverId, false)
    } else if (
      existing.status === 'waiting' &&
      existing.flowId &&
      pollActiveRef.current !== existing.flowId &&
      settledFlowRef.current !== existing.flowId
    ) {
      void runWaitLoop(serverId, existing.flowId)
    }
    return () => {
      stopTimers()
    }
  }, [open, serverId, retryCount, startFlow, runWaitLoop, invalidateSession, stopTimers])

  useEffect(() => {
    if (!open || !serverId) return
    if (
      flow?.status === 'waiting' &&
      flow.flowId &&
      pollActiveRef.current !== flow.flowId &&
      settledFlowRef.current !== flow.flowId
    ) {
      void runWaitLoop(serverId, flow.flowId)
    }
  }, [open, serverId, flow?.status, flow?.flowId, runWaitLoop])

  useEffect(() => {
    if (!open || !serverId) return
    const checkNow = () => {
      const f = getMcpStore().getState().oauthFlowsByServer[serverId]
      if (f?.flowId && f.status === 'waiting') {
        void getMcpStore().getState().pollOAuthFlow(serverId, f.flowId, 1500).catch(() => {})
      }
    }
    const onMessage = (ev: MessageEvent) => {
      const handled = getMcpStore().getState().handleOAuthPostMessage(ev.data)
      if (handled) {
        const next = getMcpStore().getState().oauthFlowsByServer[serverId]
        if (next?.status === 'completed' && next.flowId) {
          markCompleted(next.flowId)
        }
      }
    }
    const onVisible = () => { if (document.visibilityState === 'visible') checkNow() }
    window.addEventListener('message', onMessage)
    window.addEventListener('focus', checkNow)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('message', onMessage)
      window.removeEventListener('focus', checkNow)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [open, serverId, markCompleted])

  const submitManual = async () => {
    if (!serverId || !flow?.flowId || !callbackUrl.trim() || finishing) return
    setFinishing(true)
    setFinishErr('')
    try {
      const res = await getMcpStore().getState().finishOAuthManual(serverId, flow.flowId, callbackUrl.trim())
      if (res.ok) {
        settledFlowRef.current = flow.flowId
        stopTimers()
        try { popupRef.current?.close() } catch { /* ignore */ }
        void getMcpStore().getState().testServer(serverId).catch(() => undefined)
        toast(t('mcp.oauth.completed', { name: serverName }), { tone: 'ok' })
        onClose()
      } else {
        setFinishErr(res.error || t('mcp.oauth.failed', { error: res.authStatus }))
      }
    } catch (e) {
      setFinishErr(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('mcp.oauth.failed', { error: 'E_NETWORK' }))
    } finally {
      setFinishing(false)
    }
  }

  return (
    <Overlay open={open} onClose={onClose} title={t('mcp.oauth.title', { name: serverName })}>
      <div className="stack gap-4">
        {(!flow || flow.status === 'starting') && (
          <p className="muted">{t('mcp.oauth.starting')}</p>
        )}

        {flow?.status === 'waiting' && (
          <>
            <p className="settings-hint">
              {flow.mode === 'manual'
                ? t('mcp.oauth.waitingManual')
                : openedBrowser
                  ? t('mcp.oauth.waitingBrowser')
                  : t('mcp.oauth.waitingPopup')}
            </p>
            <div className="row gap-2 wrap">
              {flow.authorizationUrl && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  icon={ExternalLink}
                  onClick={() => openExternal(flow.authorizationUrl)}
                >
                  {t('mcp.oauth.openAgain')}
                </Button>
              )}
              {!showPaste && (
                <Button type="button" variant="ghost" size="sm" onClick={() => setShowPaste(true)}>
                  {t('mcp.oauth.pasteLabel')}
                </Button>
              )}
            </div>

            {showPaste && (
              <div className="mcp-field">
                <label className="field-label" htmlFor="mcp-oauth-paste">{t('mcp.oauth.pasteLabel')}</label>
                <input
                  id="mcp-oauth-paste"
                  className="input"
                  value={callbackUrl}
                  placeholder={t('mcp.oauth.pastePh')}
                  disabled={finishing}
                  onChange={(e) => setCallbackUrl(e.target.value)}
                />
                <span className="field-hint">{t('mcp.oauth.pasteHint')}</span>
                <div className="row gap-2" style={{ justifyContent: 'flex-end', marginTop: 'var(--s2)' }}>
                  <Button
                    type="button"
                    variant="primary"
                    disabled={finishing || !callbackUrl.trim()}
                    onClick={() => void submitManual()}
                  >
                    {finishing ? t('mcp.oauth.finishing') : t('mcp.oauth.finishBtn')}
                  </Button>
                </div>
              </div>
            )}
          </>
        )}

        {flow?.status === 'completed' && (
          <div className="mcp-ok-box">
            <Check size={16} aria-hidden />
            <span>{t('mcp.oauth.completed', { name: serverName })}</span>
          </div>
        )}

        {flow?.status === 'expired' && (
          <div className="mcp-warn-box" role="alert">
            <span>{t('mcp.oauth.expired')}</span>
          </div>
        )}

        {(flow?.status === 'failed' || finishErr) && (
          <div className="mcp-err-box" role="alert">
            <span>{finishErr || t('mcp.oauth.failed', { error: flow?.error ?? 'E_CONNECTOR_AUTH' })}</span>
          </div>
        )}

        <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={onClose}>{t('common.close')}</Button>
          {(flow?.status === 'failed' || flow?.status === 'expired') && (
            <Button type="button" variant="primary" icon={RefreshCw} onClick={() => setRetryCount((c) => c + 1)}>
              {t('mcp.oauth.tryAgain')}
            </Button>
          )}
        </div>
      </div>
    </Overlay>
  )
}
