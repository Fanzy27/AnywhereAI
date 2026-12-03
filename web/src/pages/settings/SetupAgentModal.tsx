/**
 * Conversational Bootstrap Setup Agent modal (powered by desktop/src/bootstrap-agent.cjs):
 * - Zero daunting SSH forms: the agent scans local SSH, asks minimal follow-up questions in plain language,
 *   pops native locked secret cards inside the thread (0 bytes of password ever reach the LLM),
 *   requests explicit confirmation before modifying the server, streams live install progress,
 *   auto-connects this desktop, syncs Model API to remote 24/7 Chief, and shows a scannable mobile QR code.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import QRCode from 'qrcode'
import { Loader2, Lock, Send, ShieldCheck, Smartphone } from 'lucide-react'
import { AiMark, Check, Copy, X } from '../../ui/icons'
import { Button, Pill, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { copyText } from '../../lib/clipboard'
import {
  setupValue,
  type BootstrapAgentEvent,
  type BootstrapAgentMode,
  type ServerProvisionProgress,
} from '../../lib/setup'
import type { HubConfig } from '../../lib/api'

type FeedItem =
  | { id: string; kind: 'user'; text: string }
  | { id: string; kind: 'assistant'; text: string }
  | { id: string; kind: 'tool'; tool: string; status: 'running' | 'ok' | 'fail'; detail?: string }
  | {
      id: string
      kind: 'secret'
      requestId: string
      hostLabel: string
      user: string
      fields: ('password' | 'sudoPassword' | 'passphrase' | 'keyPaste')[]
      reason?: string
      resolved?: 'submitted' | 'canceled'
    }
  | {
      id: string
      kind: 'confirm'
      requestId: string
      target: string
      tlsSummary: string
      actions: string[]
      warnings?: string[]
      resolved?: 'approved' | 'rejected'
    }
  | {
      id: string
      kind: 'connected'
      mode: 'remote' | 'local'
      url: string
      hub?: HubConfig
      clientCode?: string
      deepLink?: string
      tlsMode?: string
      chiefSynced?: boolean
      serviceManager?: 'systemd' | 'supervisor'
      containerType?: 'none' | 'docker' | 'podman' | 'wsl' | 'container'
      isIntranet?: boolean
      listenHost?: string
      listenPort?: number
      manageCommand?: string
      logPath?: string
      codeCommand?: string
      notices?: string[]
    }
  | { id: string; kind: 'error'; text: string }

export interface SetupAgentModalProps {
  open: boolean
  mode: BootstrapAgentMode
  engine: 'api' | 'cli'
  cliId?: 'claude' | 'codex'
  onClose: () => void
  onConnected?: (hub: HubConfig, mode: 'remote' | 'local') => void | Promise<void>
}

/** Safe lightweight inline formatter for assistant chat bubbles: `code` and **bold**. */
function renderBubbleInline(text: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g
  let last = 0
  let match: RegExpExecArray | null
  let key = 0
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) out.push(text.slice(last, match.index))
    const tok = match[0]
    if (tok.startsWith('`') && tok.endsWith('`')) {
      out.push(<code key={key++} className="bs-inline-code">{tok.slice(1, -1)}</code>)
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      out.push(<strong key={key++}>{tok.slice(2, -2)}</strong>)
    }
    last = match.index + tok.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

function SecretCardInline({
  item,
  onSubmit,
}: {
  item: Extract<FeedItem, { kind: 'secret' }>
  onSubmit: (requestId: string, secrets: { password?: string; sudoPassword?: string; passphrase?: string; keyContent?: string }, canceled?: boolean) => void
}) {
  const t = useT()
  const [password, setPassword] = useState('')
  const [sudoPassword, setSudoPassword] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [keyContent, setKeyContent] = useState('')

  if (item.resolved === 'submitted') {
    return (
      <div className="bs-card bs-card-done">
        <Lock size={14} aria-hidden />
        <span>{t('setupAgent.secretSubmitted', { host: item.hostLabel })}</span>
      </div>
    )
  }
  if (item.resolved === 'canceled') {
    return (
      <div className="bs-card bs-card-muted">
        <Lock size={14} aria-hidden />
        <span>{t('setupAgent.secretCanceled')}</span>
      </div>
    )
  }

  const submit = () => {
    const payload = {
      ...(password ? { password } : {}),
      ...(sudoPassword ? { sudoPassword } : {}),
      ...(passphrase ? { passphrase } : {}),
      ...(keyContent ? { keyContent } : {}),
    }
    setPassword('')
    setSudoPassword('')
    setPassphrase('')
    setKeyContent('')
    onSubmit(item.requestId, payload, false)
  }

  const hasAny = Boolean(password || sudoPassword || passphrase || keyContent.trim())

  return (
    <div className="bs-card bs-secret-card">
      <div className="row between gap-2" style={{ alignItems: 'center' }}>
        <div className="row gap-2" style={{ alignItems: 'center' }}>
          <Lock size={15} aria-hidden />
          <strong>{t('setupAgent.secretTitle', { target: `${item.user}@${item.hostLabel}` })}</strong>
        </div>
        <Pill tone="ok">{t('setupAgent.secretZeroLlm')}</Pill>
      </div>
      {item.reason && <p className="settings-hint" style={{ margin: 0 }}>{item.reason}</p>}
      <div className="stack gap-2">
        {item.fields.includes('password') && (
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            autoFocus
            value={password}
            placeholder={t('serverSetup.passwordPh')}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && hasAny) submit() }}
          />
        )}
        {item.fields.includes('sudoPassword') && (
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            value={sudoPassword}
            placeholder={t('serverSetup.sudoPasswordPh')}
            onChange={(e) => setSudoPassword(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && hasAny) submit() }}
          />
        )}
        {item.fields.includes('passphrase') && (
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            value={passphrase}
            placeholder={t('serverSetup.passphrasePh')}
            onChange={(e) => setPassphrase(e.target.value)}
          />
        )}
        {item.fields.includes('keyPaste') && (
          <textarea
            className="textarea ssh-key-textarea"
            rows={4}
            spellCheck={false}
            value={keyContent}
            placeholder={t('serverSetup.keyPastePh')}
            onChange={(e) => setKeyContent(e.target.value)}
          />
        )}
      </div>
      <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
        <span className="settings-hint">{t('setupAgent.secretPrivacy')}</span>
        <div className="row gap-2">
          <Button size="sm" variant="ghost" onClick={() => onSubmit(item.requestId, {}, true)}>{t('common.cancel')}</Button>
          <Button size="sm" variant="primary" disabled={!hasAny} onClick={submit}>{t('setupAgent.secretSubmit')}</Button>
        </div>
      </div>
    </div>
  )
}

function ConnectedCardInline({
  item,
  onDone,
}: {
  item: Extract<FeedItem, { kind: 'connected' }>
  onDone: () => void
}) {
  const t = useT()
  const { toast } = useStore()
  const [qrUrl, setQrUrl] = useState<string>('')
  const mobilePayload = item.clientCode ? `${item.url}|${item.clientCode}` : ''

  useEffect(() => {
    if (!mobilePayload) return
    let live = true
    void QRCode.toDataURL(mobilePayload, { width: 176, margin: 1 })
      .then((dataUrl) => { if (live) setQrUrl(dataUrl) })
      .catch(() => undefined)
    return () => { live = false }
  }, [mobilePayload])

  return (
    <div className="bs-card bs-connected-card">
      <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
        <div className="row gap-2" style={{ alignItems: 'center' }}>
          <Check size={16} aria-hidden />
          <strong>{item.mode === 'local' ? t('setupAgent.connectedLocal') : t('setupAgent.connectedRemote')}</strong>
        </div>
        {item.chiefSynced && <Pill tone="ok">{t('setupAgent.chiefSynced')}</Pill>}
      </div>
      <code className="bs-url-code">{item.url}</code>

      {(item.serviceManager === 'supervisor' || item.isIntranet || (item.notices && item.notices.length > 0)) && (
        <div className="server-probe-alert is-warn" role="note">
          <strong>{t('serverSetup.postNoticeTitle')}</strong>
          <ul>
            {(item.notices && item.notices.length > 0
              ? item.notices
              : [
                  ...(item.serviceManager === 'supervisor'
                    ? [item.containerType && item.containerType !== 'none' ? 'container_supervisor_mode' : 'non_systemd_supervisor_mode']
                    : []),
                  ...(item.isIntranet ? ['intranet_direct_http_mode'] : []),
                ]
            ).map((notice) => (
              <li key={notice}>
                {t(`serverSetup.postNotice.${notice}`, {
                  container: item.containerType || 'container',
                  host: item.listenHost || '0.0.0.0',
                  port: String(item.listenPort ?? 8787),
                  url: item.url,
                  cmd: item.manageCommand || '/opt/anywhereai/bin/anywhereai-ctl status',
                  log: item.logPath || '/var/log/anywhereai/core.log',
                })}
              </li>
            ))}
          </ul>
          {item.manageCommand && (
            <div className="settings-hint">
              {t('serverSetup.manageCmdLabel')}：<code>{item.manageCommand}</code>
            </div>
          )}
        </div>
      )}

      {item.mode === 'remote' && (
        <div className="settings-hint">
          {t('serverSetup.codeCmdHint')}：<code>{item.codeCommand || 'sudo anywhereai-code'}</code>
        </div>
      )}

      {mobilePayload && (
        <div className="bs-qr-row">
          {qrUrl && <img src={qrUrl} alt={t('live.pair.qr')} className="bs-qr-img" width={132} height={132} />}
          <div className="stack gap-2 grow">
            <div className="row gap-1" style={{ alignItems: 'center' }}>
              <Smartphone size={14} aria-hidden />
              <strong>{t('setupAgent.mobileReadyTitle')}</strong>
            </div>
            <p className="settings-hint" style={{ margin: 0 }}>{t('setupAgent.mobileReadySub')}</p>
            <div className="row gap-2 wrap">
              <Button
                size="sm"
                variant="secondary"
                icon={Copy}
                onClick={() => void copyText(mobilePayload).then((ok) => toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' }))}
              >
                {t('serverSetup.copyMobile')}
              </Button>
            </div>
          </div>
        </div>
      )}

      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <Button variant="primary" onClick={onDone}>{t('setupAgent.finishBtn')}</Button>
      </div>
    </div>
  )
}

export function SetupAgentModal({ open, mode, engine, cliId = 'claude', onClose, onConnected }: SetupAgentModalProps) {
  const t = useT()
  const { lang } = useStore()
  const bridge = window.aaSetup
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [feed, setFeed] = useState<FeedItem[]>([])
  const [thinking, setThinking] = useState(false)
  const [installProgress, setInstallProgress] = useState<ServerProvisionProgress | null>(null)
  const [installLogs, setInstallLogs] = useState<string[]>([])
  const [input, setInput] = useState('')
  const [connectedResult, setConnectedResult] = useState<{ hub?: HubConfig; mode: 'remote' | 'local' } | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const sidRef = useRef<string | null>(null)
  const seqRef = useRef(0)
  const nextId = () => `bsi_${++seqRef.current}`

  useEffect(() => {
    if (!open || !bridge?.bootstrapStart) return
    let active = true
    setFeed([])
    setThinking(true)
    setInstallProgress(null)
    setInstallLogs([])
    setConnectedResult(null)
    setInput('')

    const offEvt = bridge.onBootstrapEvent?.((evt: BootstrapAgentEvent) => {
      if (!active || (sidRef.current && evt.sessionId !== sidRef.current)) return
      if (evt.type === 'thinking') {
        setThinking(evt.active)
      } else if (evt.type === 'assistant_message') {
        setFeed((prev) => [...prev, { id: nextId(), kind: 'assistant', text: evt.text }])
      } else if (evt.type === 'tool_start') {
        if (evt.tool === 'install_remote_server') {
          setInstallProgress({ phase: 'ssh', step: 1, totalSteps: 5, percent: 10, messageKey: 'setup.agentSetup.progressSsh' })
          setInstallLogs([])
        }
        setFeed((prev) => [...prev, { id: nextId(), kind: 'tool', tool: evt.tool, status: 'running' }])
      } else if (evt.type === 'tool_done') {
        if (evt.tool === 'install_remote_server' && evt.ok) {
          setInstallProgress((p) => (p ? { ...p, percent: 100, step: 5, messageKey: 'setup.agentSetup.progressDone' } : p))
        }
        setFeed((prev) => {
          const idx = [...prev].reverse().findIndex((x) => x.kind === 'tool' && x.tool === evt.tool && x.status === 'running')
          if (idx < 0) return prev
          const realIdx = prev.length - 1 - idx
          const copy = [...prev]
          const cur = copy[realIdx] as Extract<FeedItem, { kind: 'tool' }>
          copy[realIdx] = { ...cur, status: evt.ok ? 'ok' : 'fail', detail: evt.summary || evt.error }
          return copy
        })
      } else if (evt.type === 'secret_card') {
        setFeed((prev) => [...prev, {
          id: nextId(),
          kind: 'secret',
          requestId: evt.requestId,
          hostLabel: evt.hostLabel,
          user: evt.user,
          fields: evt.fields,
          reason: evt.reason,
        }])
      } else if (evt.type === 'confirm_card') {
        setFeed((prev) => [...prev, {
          id: nextId(),
          kind: 'confirm',
          requestId: evt.requestId,
          target: evt.target,
          tlsSummary: evt.tlsSummary,
          actions: evt.actions,
          warnings: evt.warnings,
        }])
      } else if (evt.type === 'connected_card') {
        setConnectedResult({ hub: evt.hub, mode: evt.mode })
        setFeed((prev) => [...prev, {
          id: nextId(),
          kind: 'connected',
          mode: evt.mode,
          url: evt.url,
          hub: evt.hub,
          clientCode: evt.clientCode,
          deepLink: evt.deepLink,
          tlsMode: evt.tlsMode,
          chiefSynced: evt.chiefSynced,
          serviceManager: evt.serviceManager,
          containerType: evt.containerType,
          isIntranet: evt.isIntranet,
          listenHost: evt.listenHost,
          listenPort: evt.listenPort,
          manageCommand: evt.manageCommand,
          logPath: evt.logPath,
          codeCommand: evt.codeCommand,
          notices: evt.notices,
        }])
        if (evt.hub) {
          void onConnected?.(evt.hub, evt.mode)
        }
      } else if (evt.type === 'error') {
        setFeed((prev) => [...prev, { id: nextId(), kind: 'error', text: evt.message }])
      }
    })

    const offProg = bridge.onProvisionProgress?.((prog) => {
      if (!active) return
      setInstallProgress(prog)
      if (prog.logLine) setInstallLogs((prev) => [...prev.slice(-6), prog.logLine!])
    })

    void setupValue(bridge.bootstrapStart({ mode, lang, engine, cliId }))
      .then((res) => {
        if (!active) {
          void bridge.bootstrapClose?.({ sessionId: res.sessionId })
          return
        }
        sidRef.current = res.sessionId
        setSessionId(res.sessionId)
      })
      .catch((e) => {
        if (!active) return
        setThinking(false)
        setFeed([{ id: nextId(), kind: 'error', text: e instanceof Error ? e.message : 'Failed to start setup assistant' }])
      })

    return () => {
      active = false
      offEvt?.()
      offProg?.()
      if (sidRef.current) {
        void bridge.bootstrapClose?.({ sessionId: sidRef.current })
        sidRef.current = null
      }
    }
  }, [open, mode, engine, cliId]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [feed, thinking, installProgress])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !installProgress) {
        e.stopImmediatePropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, installProgress, onClose])

  if (!open) return null

  const sendText = async () => {
    const text = input.trim()
    if (!text || !sessionId || thinking || !bridge?.bootstrapSend) return
    setInput('')
    setFeed((prev) => [...prev, { id: nextId(), kind: 'user', text }])
    try {
      await setupValue(bridge.bootstrapSend({ sessionId, text }))
    } catch (e) {
      setFeed((prev) => [...prev, { id: nextId(), kind: 'error', text: e instanceof Error ? e.message : 'Send failed' }])
    }
  }

  const handleSecretSubmit = (
    requestId: string,
    secrets: { password?: string; sudoPassword?: string; passphrase?: string; keyContent?: string },
    canceled?: boolean,
  ) => {
    if (!sessionId || !bridge?.bootstrapSubmitSecret) return
    setFeed((prev) => prev.map((it) => (it.kind === 'secret' && it.requestId === requestId
      ? { ...it, resolved: canceled ? 'canceled' : 'submitted' }
      : it)))
    void bridge.bootstrapSubmitSecret({ sessionId, requestId, secrets, canceled })
  }

  const handleConfirm = (requestId: string, approved: boolean) => {
    if (!sessionId || !bridge?.bootstrapConfirm) return
    setFeed((prev) => prev.map((it) => (it.kind === 'confirm' && it.requestId === requestId
      ? { ...it, resolved: approved ? 'approved' : 'rejected' }
      : it)))
    void bridge.bootstrapConfirm({ sessionId, requestId, approved })
  }

  const titleKey = mode === 'manage-server'
    ? 'setupAgent.titleManage'
    : mode === 'setup-local'
      ? 'setupAgent.titleLocal'
      : 'setupAgent.titleRemote'

  const modal = (
    <div className="setup-modal-backdrop" role="dialog" aria-modal="true" aria-label={t(titleKey)}>
      <div className="setup-modal-card is-chat">
        <header className="setup-modal-head">
          <div className="row gap-2 grow" style={{ alignItems: 'center', minWidth: 0 }}>
            <span className="agent-setup-hero-mark" aria-hidden><AiMark size={16} strokeWidth={2} /></span>
            <div className="stack" style={{ minWidth: 0 }}>
              <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                <strong>{t(titleKey)}</strong>
                <Pill tone="accent">{engine === 'cli' ? cliId.toUpperCase() : t('setupAgent.badgeInstant')}</Pill>
              </div>
              <span className="settings-hint">{t('setupAgent.sub')}</span>
            </div>
          </div>
          <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={onClose}>
            <X size={16} aria-hidden />
          </button>
        </header>

        <div className="bs-feed" ref={scrollRef}>
          {feed.map((item) => {
            if (item.kind === 'user') {
              return <div key={item.id} className="bs-bubble is-user">{item.text}</div>
            }
            if (item.kind === 'assistant') {
              return <div key={item.id} className="bs-bubble is-ai">{renderBubbleInline(item.text)}</div>
            }
            if (item.kind === 'tool') {
              return (
                <div key={item.id} className={cx('bs-tool-pill', item.status === 'ok' && 'is-ok', item.status === 'fail' && 'is-fail')}>
                  {item.status === 'running' ? <Loader2 size={12} className="spin" aria-hidden /> : <Check size={12} aria-hidden />}
                  <span>{t(`setupAgent.tool.${item.tool}`)}</span>
                  {item.detail && <code>{item.detail}</code>}
                </div>
              )
            }
            if (item.kind === 'secret') {
              return <SecretCardInline key={item.id} item={item} onSubmit={handleSecretSubmit} />
            }
            if (item.kind === 'confirm') {
              return (
                <div key={item.id} className="bs-card bs-confirm-card">
                  <div className="row gap-2" style={{ alignItems: 'center' }}>
                    <ShieldCheck size={15} aria-hidden />
                    <strong>{t('setupAgent.confirmTitle', { target: item.target })}</strong>
                  </div>
                  <p className="settings-hint" style={{ margin: 0 }}>{item.tlsSummary}</p>
                  <ul className="bs-action-list">
                    {item.actions.map((a, i) => <li key={i}>{a}</li>)}
                  </ul>
                  {item.warnings && item.warnings.length > 0 && (
                    <ul className="bs-warn-list">
                      {item.warnings.map((w, i) => <li key={i}>{w}</li>)}
                    </ul>
                  )}
                  {item.resolved ? (
                    <span className="settings-hint">
                      {item.resolved === 'approved' ? t('setupAgent.confirmApproved') : t('setupAgent.confirmRejected')}
                    </span>
                  ) : (
                    <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
                      <Button size="sm" variant="ghost" onClick={() => handleConfirm(item.requestId, false)}>{t('common.cancel')}</Button>
                      <Button size="sm" variant="primary" onClick={() => handleConfirm(item.requestId, true)}>{t('setupAgent.confirmStart')}</Button>
                    </div>
                  )}
                </div>
              )
            }
            if (item.kind === 'connected') {
              return <ConnectedCardInline key={item.id} item={item} onDone={onClose} />
            }
            return <div key={item.id} className="onb-result is-bad" role="alert">{item.text}</div>
          })}

          {installProgress && installProgress.percent < 100 && (
            <div className="server-progress-box">
              <div className="row between gap-2" style={{ alignItems: 'center' }}>
                <strong>{t(installProgress.messageKey || 'serverSetup.running')}</strong>
                <span className="settings-hint num">{installProgress.percent}%</span>
              </div>
              <div className="server-progress-bar">
                <div className="server-progress-fill" style={{ width: `${Math.min(100, Math.max(8, installProgress.percent))}%` }} />
              </div>
              {installLogs.length > 0 && <pre className="server-progress-log">{installLogs.join('\n')}</pre>}
            </div>
          )}

          {thinking && (
            <div className="bs-thinking">
              <Loader2 size={13} className="spin" aria-hidden />
              <span>{t('setupAgent.thinking')}</span>
            </div>
          )}
        </div>

        <footer className="bs-composer">
          <input
            className="input grow"
            value={input}
            disabled={!sessionId || thinking}
            placeholder={t('setupAgent.inputPh')}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void sendText() } }}
          />
          <Button variant="primary" icon={Send} disabled={!sessionId || thinking || !input.trim()} onClick={() => void sendText()}>
            {t('serverChat.send')}
          </Button>
          {connectedResult && (
            <Button variant="secondary" onClick={onClose}>{t('setupAgent.finishBtn')}</Button>
          )}
        </footer>
      </div>
    </div>
  )

  return typeof document !== 'undefined' && document.body ? createPortal(modal, document.body) : modal
}
