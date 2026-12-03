/** Interactive WeChat ClawBot QR login widget (creation + re-authentication). */
import { useCallback, useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { CheckCircle2, QrCode } from 'lucide-react'
import { RefreshCw } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { isApiError } from '../../lib/api/client'
import { sourcesApi, type ClawbotQrPoll, type SourceSubject } from '../../lib/api/sources'
import { Button } from '../../ui'

export interface ClawbotConfirmedPayload {
  claimToken?: string
  reconnected?: boolean
  accountLabel: string
  suggestedTarget?: SourceSubject
}

export function ClawbotQrCard({
  sourceId,
  baseUrl,
  onConfirmed,
}: {
  sourceId?: string
  baseUrl?: string
  onConfirmed(payload: ClawbotConfirmedPayload): void
}) {
  const t = useT()
  const [phase, setPhase] = useState<'idle' | 'loading' | 'wait' | 'scaned' | 'confirmed' | 'expired' | 'error'>('idle')
  const [qrDataUrl, setQrDataUrl] = useState('')
  const [accountLabel, setAccountLabel] = useState('')
  const [errMsg, setErrMsg] = useState('')
  const timerRef = useRef<number | null>(null)
  const aliveRef = useRef(true)
  const genRef = useRef(0)

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      genRef.current += 1
      clearTimer()
    }
  }, [clearTimer])

  const pollOnce = useCallback(
    async (loginId: string, gen: number) => {
      if (!aliveRef.current || gen !== genRef.current) return
      try {
        const res: ClawbotQrPoll = await sourcesApi.pollClawbotQr(loginId, sourceId)
        if (!aliveRef.current || gen !== genRef.current) return
        if (res.status === 'confirmed') {
          clearTimer()
          const label = res.accountLabel || 'WeChat ClawBot'
          setAccountLabel(label)
          setPhase('confirmed')
          onConfirmed({
            claimToken: res.claimToken,
            reconnected: res.reconnected,
            accountLabel: label,
            suggestedTarget: res.suggestedTarget,
          })
          return
        }
        if (res.status === 'expired') {
          clearTimer()
          setPhase('expired')
          return
        }
        setPhase(res.status === 'scaned' ? 'scaned' : 'wait')
        clearTimer()
        timerRef.current = window.setTimeout(() => void pollOnce(loginId, gen), 1500)
      } catch (e) {
        if (!aliveRef.current || gen !== genRef.current) return
        clearTimer()
        setErrMsg(isApiError(e) ? e.code : 'E_NETWORK')
        setPhase('error')
      }
    },
    [clearTimer, onConfirmed, sourceId],
  )

  const generate = useCallback(async () => {
    const gen = ++genRef.current
    clearTimer()
    setPhase('loading')
    setErrMsg('')
    setQrDataUrl('')
    try {
      const started = await sourcesApi.startClawbotQr(baseUrl)
      if (!aliveRef.current || gen !== genRef.current) return
      const dataUrl = await QRCode.toDataURL(started.qrcodeImgContent, {
        width: 220,
        margin: 2,
      })
      if (!aliveRef.current || gen !== genRef.current) return
      setQrDataUrl(dataUrl)
      setPhase('wait')
      clearTimer()
      timerRef.current = window.setTimeout(() => void pollOnce(started.loginId, gen), 1000)
    } catch (e) {
      if (!aliveRef.current || gen !== genRef.current) return
      clearTimer()
      setErrMsg(isApiError(e) ? e.code : 'E_CONNECTOR_UNAVAILABLE')
      setPhase('error')
    }
  }, [baseUrl, clearTimer, pollOnce])

  return (
    <div className="sources-clawbot-card">
      <div className="sources-clawbot-head">
        <strong>{t('sources.clawbot.title')}</strong>
        <p>{t('sources.clawbot.desc')}</p>
      </div>

      {phase === 'idle' && (
        <Button variant="primary" icon={QrCode} onClick={() => void generate()}>
          {sourceId ? t('sources.clawbot.reauth') : t('sources.clawbot.generate')}
        </Button>
      )}

      {phase === 'loading' && (
        <p className="muted">{t('sources.clawbot.preparing')}</p>
      )}

      {(phase === 'wait' || phase === 'scaned') && qrDataUrl && (
        <div className="sources-clawbot-qr-wrap">
          <img
            className="sources-clawbot-qr"
            src={qrDataUrl}
            alt="WeChat ClawBot QR Code"
            width={220}
            height={220}
          />
          <div className="sources-clawbot-status">
            <p className={phase === 'scaned' ? 'is-scaned' : ''}>
              {t(phase === 'scaned' ? 'sources.clawbot.scaned' : 'sources.clawbot.wait')}
            </p>
            <Button variant="ghost" icon={RefreshCw} onClick={() => void generate()}>
              {t('sources.clawbot.refresh')}
            </Button>
          </div>
        </div>
      )}

      {phase === 'confirmed' && (
        <div className="sources-test-banner is-ok">
          <CheckCircle2 size={16} />
          <span>{t('sources.clawbot.confirmed', { account: accountLabel })}</span>
        </div>
      )}

      {phase === 'expired' && (
        <div className="sources-clawbot-retry">
          <p className="muted">{t('sources.clawbot.expired')}</p>
          <Button variant="secondary" icon={RefreshCw} onClick={() => void generate()}>
            {t('sources.clawbot.refresh')}
          </Button>
        </div>
      )}

      {phase === 'error' && (
        <div className="sources-clawbot-retry">
          <div className="sources-error" role="alert">
            {t('sources.error', { code: errMsg || 'E_CONNECTOR_UNAVAILABLE' })}
          </div>
          <Button variant="secondary" icon={RefreshCw} onClick={() => void generate()}>
            {t('sources.clawbot.refresh')}
          </Button>
        </div>
      )}
    </div>
  )
}
