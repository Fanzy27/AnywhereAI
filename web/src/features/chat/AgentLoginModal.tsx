/**
 * Direct in-platform CLI sign-in modal for agents in `needs_login` state.
 * Opens a real interactive PTY on the owning device (local IPC PTY or remote Hub/SSH `ssh -tt` PTY
 * via `/api/v1/devices/:id/terminals`) so the user can run the CLI's native login flow without leaving
 * the platform, while credentials remain strictly on the device itself.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CheckCircle2, Copy, KeyRound, Play, RefreshCw, Terminal as TerminalIcon } from 'lucide-react'
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'

const loadXterm = () => Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')])
import { TerminalInfoSchema, TerminalReadResultSchema } from '../../../../packages/protocol/src/terminal.ts'
import type { Agent } from '../../data/types'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { bindXtermCopyShortcut, copyText, XTERM_SELECTION_THEME } from '../../lib/clipboard'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { Button, Overlay, Pill } from '../../ui'
import { recheckAgentAuth } from '../live/useLive'
import { errText } from '../live/errors'
import { buildLoginTerminalCommand } from './terminalHandoff'

export interface AgentLoginModalProps {
  open: boolean
  agent: Agent | null
  deviceOnline?: boolean
  onClose: () => void
  onAuthenticated?: () => void | Promise<void>
}

export function AgentLoginModal({
  open,
  agent,
  deviceOnline = true,
  onClose,
  onAuthenticated,
}: AgentLoginModalProps) {
  const t = useT()
  const { toast } = useStore()
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const sendLineRef = useRef<((cmd: string) => void) | null>(null)
  const labelsRef = useRef(t)
  labelsRef.current = t

  const [mode, setMode] = useState<'idle' | 'detecting' | 'local' | 'remote'>('idle')
  const [termStatus, setTermStatus] = useState<'opening' | 'running' | 'exited' | 'error'>('opening')
  const [termError, setTermError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [cmdSent, setCmdSent] = useState(false)
  const [rechecking, setRechecking] = useState(false)
  const [verifiedReady, setVerifiedReady] = useState(false)

  const deviceId = agent?.deviceId
  const deviceName = agent?.deviceName ?? deviceId ?? ''
  const isReady = verifiedReady || (Boolean(agent) && !agent!.needsLogin && agent!.state !== 'blocked')

  const loginSpec = useMemo(
    () => (agent ? buildLoginTerminalCommand(agent.id, agent.runtime, agent.loginHint) : null),
    [agent],
  )

  useEffect(() => {
    if (!open || !agent) {
      setMode('idle')
      setVerifiedReady(false)
      setCmdSent(false)
      setTermError(null)
      return
    }
    setVerifiedReady(!agent.needsLogin && agent.state !== 'blocked')
    setCmdSent(false)
    setTermError(null)
    if (!deviceOnline || !deviceId) {
      setMode('idle')
      return
    }
    let cancelled = false
    setMode('detecting')
    void (async () => {
      let local = false
      try {
        if (window.aaTerminal && window.aaDevice) {
          const st = await window.aaDevice.status()
          local = st.ok && st.value.deviceId === deviceId
        }
      } catch {
        /* fall through to remote hub device terminal */
      }
      if (!cancelled) setMode(local ? 'local' : 'remote')
    })()
    return () => { cancelled = true }
  }, [open, agent?.id, deviceId, deviceOnline, attempt])

  const triggerRecheck = useCallback(async (opts: { silent?: boolean } = {}) => {
    if (!agent || !deviceId || rechecking) return
    setRechecking(true)
    try {
      const res = await recheckAgentAuth(agent.id, deviceId)
      const nowReady = res.agent?.state === 'ready'
      if (nowReady) {
        setVerifiedReady(true)
        await Promise.resolve(onAuthenticated?.()).catch(() => undefined)
        if (!opts.silent) toast(t('cx.login.ready', { name: agent.name }), { tone: 'ok' })
      } else if (!opts.silent) {
        toast(t('cx.login.stillNeeded', { name: agent.name }))
      }
    } catch (err) {
      if (!opts.silent) {
        toast(isApiError(err) ? errText(t, err.code, undefined, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
      }
    } finally {
      setRechecking(false)
    }
  }, [agent, deviceId, onAuthenticated, rechecking, t, toast])

  const triggerRecheckRef = useRef(triggerRecheck)
  triggerRecheckRef.current = triggerRecheck

  // Local device PTY over Electron IPC
  useEffect(() => {
    if (!open || mode !== 'local' || !hostRef.current || !window.aaTerminal || !deviceId) return
    let closed = false
    let cleanup: (() => void) | undefined
    const bridge = window.aaTerminal
    const id = `login_${crypto.randomUUID()}`
    setTermStatus('opening')
    setTermError(null)
    void loadXterm().then(([{ Terminal }, { FitAddon }]) => {
      if (closed || !hostRef.current) return
      const screen = new Terminal({
        cursorBlink: true,
        convertEol: false,
        fontSize: 13,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        scrollback: 3000,
        theme: { background: '#14171c', foreground: '#e1e5ec', cursor: '#e1e5ec', ...XTERM_SELECTION_THEME },
      })
      const fitting = new FitAddon()
      screen.loadAddon(fitting)
      screen.open(hostRef.current)
      const unbindCopy = bindXtermCopyShortcut(screen, hostRef.current)
      termRef.current = screen
      fitRef.current = fitting

      const offData = bridge.onData((event) => {
        if (!closed && event.id === id) screen.write(event.data)
      })
      const offExit = bridge.onExit((event) => {
        if (!closed && event.id === id) {
          setTermStatus('exited')
          screen.write(`\r\n${labelsRef.current('insp.terminal.exited', { code: event.exitCode ?? '?' })}\r\n`)
          void triggerRecheckRef.current({ silent: true })
        }
      })
      const resize = () => {
        if (closed || !hostRef.current) return
        const rect = hostRef.current.getBoundingClientRect()
        if (rect.width === 0 || rect.height === 0) return
        try { fitting.fit() } catch { return }
        if (!closed) {
          void bridge.resize({
            id,
            cols: Math.max(10, Math.min(500, screen.cols)),
            rows: Math.max(2, Math.min(300, screen.rows)),
          }).catch(() => undefined)
        }
      }
      const observer = new ResizeObserver(resize)
      observer.observe(hostRef.current)

      void bridge.open({ id, cols: 80, rows: 22 }).then((result) => {
        if (closed) { void bridge.close({ id }).catch(() => undefined); return }
        if (!result.ok) {
          setTermStatus('error')
          setTermError(result.error.code)
          return
        }
        setTermStatus('running')
        resize()
        screen.focus()
      }).catch(() => {
        if (!closed) { setTermStatus('error'); setTermError('E_TERMINAL_UNAVAILABLE') }
      })

      const input = screen.onData((data) => { if (!closed) void bridge.input({ id, data }).catch(() => undefined) })
      sendLineRef.current = (cmd: string) => { if (!closed) void bridge.input({ id, data: `${cmd}\r` }).catch(() => undefined) }
      const hide = () => { void bridge.close({ id }).catch(() => undefined) }
      window.addEventListener('pagehide', hide)

      cleanup = () => {
        unbindCopy()
        offData()
        offExit()
        observer.disconnect()
        input.dispose()
        window.removeEventListener('pagehide', hide)
        hide()
        try { screen.dispose() } catch { /* ignore */ }
        termRef.current = null
        fitRef.current = null
      }
    }).catch(() => {
      if (!closed) { setTermStatus('error'); setTermError('E_TERMINAL_UNAVAILABLE') }
    })

    return () => {
      closed = true
      sendLineRef.current = null
      cleanup?.()
    }
  }, [open, mode, deviceId, attempt])

  // Remote device PTY via Hub `/api/v1/devices/:id/terminals` (works over SSH `ssh -tt` relays such as remote-box)
  useEffect(() => {
    if (!open || mode !== 'remote' || !hostRef.current || !deviceId) return
    let closed = false
    let cleanup: (() => void) | undefined
    setTermStatus('opening')
    setTermError(null)
    void loadXterm().then(([{ Terminal }, { FitAddon }]) => {
      if (closed || !hostRef.current) return
      let terminalId: string | undefined
      let cursor = 0
      let polling: ReturnType<typeof setTimeout> | undefined
      let inputBuffer = ''
      let inputTimer: ReturnType<typeof setTimeout> | undefined
      let writes = Promise.resolve()
      let inputFailed = false

      const screen = new Terminal({
        cursorBlink: true,
        convertEol: false,
        fontSize: 13,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        scrollback: 3000,
        theme: { background: '#14171c', foreground: '#e1e5ec', cursor: '#e1e5ec', ...XTERM_SELECTION_THEME },
      })
      const fitting = new FitAddon()
      screen.loadAddon(fitting)
      screen.open(hostRef.current)
      const unbindCopy = bindXtermCopyShortcut(screen, hostRef.current)
      termRef.current = screen
      fitRef.current = fitting

    const basePath = `/api/v1/devices/${encodeURIComponent(deviceId)}/terminals`
    const termPath = () => `${basePath}/${encodeURIComponent(terminalId!)}`
    const fail = (reason: unknown) => {
      inputFailed = true
      if (!closed) {
        const code = isApiError(reason) ? reason.code : 'E_NETWORK'
        setTermStatus('error')
        setTermError(code)
      }
    }
    const flush = () => {
      inputTimer = undefined
      const data = inputBuffer
      inputBuffer = ''
      if (!data || !terminalId || closed || inputFailed) return
      for (let offset = 0; offset < data.length;) {
        let end = Math.min(data.length, offset + 8192)
        if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1]!)) end--
        const chunk = data.slice(offset, end)
        const inputId = crypto.randomUUID()
        offset = end
        writes = writes.then(async () => {
          if (closed || inputFailed) return
          await hubClient.post(`${termPath()}/input`, { data: chunk, inputId }, { retries: 0 })
        }).catch(fail)
      }
    }
    const input = screen.onData((data) => {
      if (!terminalId || closed || inputFailed) return
      inputBuffer += data
      if (inputBuffer.length >= 8192) { clearTimeout(inputTimer); flush() }
      else if (!inputTimer) inputTimer = setTimeout(flush, 8)
    })
    sendLineRef.current = (cmd: string) => {
      if (!terminalId || closed || inputFailed) return
      inputBuffer += `${cmd}\r`
      clearTimeout(inputTimer)
      flush()
    }
    const resize = () => {
      if (closed || !hostRef.current) return
      const rect = hostRef.current.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return
      try { fitting.fit() } catch { return }
      if (terminalId && !closed) {
        void hubClient.post(`${termPath()}/resize`, {
          cols: Math.max(10, Math.min(500, screen.cols)),
          rows: Math.max(2, Math.min(300, screen.rows)),
        }, { retries: 0 }).catch(() => undefined)
      }
    }
    const observer = new ResizeObserver(resize)
    observer.observe(hostRef.current)

    const poll = async () => {
      if (closed || !terminalId) return
      try {
        const data = TerminalReadResultSchema.parse(await hubClient.get(`${termPath()}?after=${cursor}`, { retries: 0 }))
        if (closed) return
        if (data.truncated) screen.write(`\r\n${labelsRef.current('insp.terminal.truncated')}\r\n`)
        for (const chunk of data.chunks) {
          if (chunk.seq <= cursor) continue
          if (!data.truncated && chunk.seq !== cursor + 1) throw new Error('terminal cursor gap')
          screen.write(chunk.data)
          cursor = chunk.seq
        }
        setTermStatus(data.status)
        if (data.status === 'exited' && data.chunks.length < 8) {
          screen.write(`\r\n${labelsRef.current('insp.terminal.exited', { code: data.exitCode ?? '?' })}\r\n`)
          void triggerRecheckRef.current({ silent: true })
          return
        }
        polling = setTimeout(() => { void poll() }, 80)
      } catch (reason) {
        fail(reason)
      }
    }

      void hubClient.post(basePath, { cols: 80, rows: 22 }, { retries: 0 })
        .then(async (data) => {
          const opened = TerminalInfoSchema.parse(data)
          terminalId = opened.terminalId
          if (closed) { await hubClient.delete(termPath(), { retries: 0 }).catch(() => undefined); return }
          setTermStatus('running')
          resize()
          screen.focus()
          void poll()
        })
        .catch(fail)

      const hide = () => { if (terminalId) void hubClient.delete(termPath(), { retries: 0 }).catch(() => undefined) }
      window.addEventListener('pagehide', hide)

      cleanup = () => {
        unbindCopy()
        clearTimeout(polling)
        clearTimeout(inputTimer)
        observer.disconnect()
        input.dispose()
        window.removeEventListener('pagehide', hide)
        hide()
        try { screen.dispose() } catch { /* ignore */ }
        termRef.current = null
        fitRef.current = null
      }
    }).catch(() => {
      if (!closed) { setTermStatus('error'); setTermError('E_NETWORK') }
    })

    return () => {
      closed = true
      sendLineRef.current = null
      cleanup?.()
    }
  }, [open, mode, deviceId, attempt])

  const copyCommand = useCallback(() => {
    const text = loginSpec?.command ?? agent?.loginHint
    if (!text) return
    void copyText(text).then((ok) => {
      if (ok) toast(t('cx.login.copied'), { tone: 'ok' })
    })
  }, [agent?.loginHint, loginSpec?.command, t, toast])

  const runCommandInTerminal = useCallback(() => {
    if (!loginSpec?.command || !sendLineRef.current) return
    sendLineRef.current(loginSpec.command)
    setCmdSent(true)
    termRef.current?.focus()
  }, [loginSpec?.command])

  const terminalUnsupported = termError === 'E_UNSUPPORTED_METHOD' || termError === 'E_NOT_FOUND'
  const showTerminalBox = deviceOnline && Boolean(deviceId) && !terminalUnsupported

  return (
    <Overlay
      open={open && Boolean(agent)}
      onClose={onClose}
      title={agent ? t('cx.login.modalTitle', { name: agent.name }) : ''}
      wide
    >
      {agent && (
        <div className="agent-login-modal">
          <div className="row between gap-2 wrap">
            <p className="agent-login-sub">
              {deviceName
                ? t('cx.login.modalSub', { device: deviceName })
                : t('cx.login.whereGeneric')}
            </p>
            <Pill tone={isReady ? 'ok' : 'warn'} icon={isReady ? CheckCircle2 : KeyRound}>
              {isReady ? t('cx.login.badgeReady') : t('status.agent.needsLogin')}
            </Pill>
          </div>

          {isReady && (
            <div className="agent-login-ready" role="status">
              <CheckCircle2 size={16} aria-hidden />
              <span>{t('cx.login.ready', { name: agent.name })}</span>
            </div>
          )}

          <div className="agent-login-guide">
            {(loginSpec?.command || agent.loginHint) && (
              <div className="agent-login-cmd-row">
                <span className="agent-login-cmd-label">{t('cx.login.cmdLabel')}</span>
                <code className="agent-login-cmd">{loginSpec?.command ?? agent.loginHint}</code>
                <div className="row gap-2">
                  {showTerminalBox && loginSpec?.command && termStatus === 'running' && (
                    <Button type="button" size="sm" variant={cmdSent ? 'secondary' : 'primary'} icon={Play} onClick={runCommandInTerminal}>
                      {t('cx.login.runCommand')}
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="ghost" icon={Copy} onClick={copyCommand}>
                    {t('cx.login.copyCommand')}
                  </Button>
                </div>
              </div>
            )}
            {loginSpec?.mode === 'slash_login' && loginSpec.followUp && (
              <p className="agent-login-note">{t('cx.login.slashNote', { cmd: loginSpec.followUp })}</p>
            )}
            <p className="agent-login-note">
              {loginSpec?.mode === 'browser_oauth' ? t('cx.login.oauthNote') : t('cx.login.localCredNote')}
            </p>
          </div>

          {!deviceOnline ? (
            <div className="agent-login-fallback" role="status">
              <TerminalIcon size={16} aria-hidden />
              <span>{t('cx.login.terminalOffline', { device: deviceName })}</span>
            </div>
          ) : terminalUnsupported ? (
            <div className="agent-login-fallback" role="status">
              <TerminalIcon size={16} aria-hidden />
              <span>{t('cx.login.terminalUnsupported', { device: deviceName })}</span>
            </div>
          ) : showTerminalBox ? (
            <div className="agent-login-term-wrap" data-testid="agent-login-terminal" data-status={termStatus}>
              {(termStatus === 'opening' || termStatus === 'error') && (
                <div className="cx-inspector-note" role={termError ? 'alert' : 'status'}>
                  {termError ? (
                    <span className="row gap-2 wrap">
                      <span>{t('insp.terminal.error', { code: termError })}</span>
                      <button
                        type="button"
                        className="cx-link-btn"
                        onClick={() => { setTermError(null); setAttempt((n) => n + 1) }}
                      >
                        {t('insp.terminal.retry')}
                      </button>
                    </span>
                  ) : (
                    t('insp.terminal.opening')
                  )}
                </div>
              )}
              <div ref={hostRef} aria-label={t('insp.terminal.label')} className="agent-login-term-host" />
            </div>
          ) : null}

          <div className="row between gap-2 wrap" style={{ marginTop: 4 }}>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              icon={RefreshCw}
              disabled={!deviceOnline || rechecking}
              onClick={() => void triggerRecheck()}
            >
              {rechecking ? t('cx.login.rechecking') : t('cx.login.recheck')}
            </Button>
            <Button type="button" size="sm" variant={isReady ? 'primary' : 'ghost'} onClick={onClose}>
              {isReady ? t('cx.login.done') : t('common.close')}
            </Button>
          </div>
        </div>
      )}
    </Overlay>
  )
}
