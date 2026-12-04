/** Real device PTY view. xterm.js (MIT) renders raw ANSI; HTTP only transports the existing node WebSocket's output. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { TerminalInfoSchema, TerminalReadResultSchema } from '../../../../packages/protocol/src/terminal.ts'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { bindXtermCopyShortcut, XTERM_SELECTION_THEME } from '../../lib/clipboard'
import { useT } from '../../lib/i18n'
import { buildResumeTerminalCommand } from '../chat/terminalHandoff'

export interface TerminalTabProps {
  sessionId: string
  deviceId?: string
  cwd?: string
  visible: boolean
  /** Optional agent id & native session ref for lossless Chat -> Terminal CLI handoff. */
  agentId?: string
  sessionEngineRef?: string
}
export function TerminalTab({ sessionId, deviceId, cwd, visible, agentId, sessionEngineRef }: TerminalTabProps) {
  const t = useT()
  const host = useRef<HTMLDivElement>(null)
  const terminal = useRef<Terminal | null>(null)
  const fit = useRef<FitAddon | null>(null)
  const resizeRef = useRef<(() => void) | null>(null)
  const sendLineRef = useRef<((cmd: string) => void) | null>(null)
  /** Wakes the remote poll loop (fast poll) after the tab or the document becomes visible again. */
  const wakeRef = useRef<(() => void) | null>(null)
  const visibleRef = useRef(visible); visibleRef.current = visible
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<'opening' | 'running' | 'exited' | 'error'>('opening')
  const [attempt, setAttempt] = useState(0)
  const [mode, setMode] = useState<'detecting' | 'local' | 'remote'>('detecting')
  const [resourceId, setResourceId] = useState<string | null>(null)
  const [handedOff, setHandedOff] = useState(false)
  const handoff = useMemo(
    () => (agentId ? buildResumeTerminalCommand({ agentId, engineRef: sessionEngineRef, cwd }) : null),
    [agentId, sessionEngineRef, cwd],
  )
  const labels = useRef(t); labels.current = t
  useEffect(() => {
    let cancelled = false
    setMode('detecting')
    void (async () => {
      let local = false
      try {
        if (deviceId && window.aaTerminal) {
          if (typeof window.aaTerminal.canDirect === 'function') {
            const direct = await window.aaTerminal.canDirect({ deviceId })
            local = direct.ok && direct.value.direct
          } else if (window.aaDevice) {
            const status = await window.aaDevice.status()
            local = status.ok && status.value.deviceId === deviceId
          }
        }
      } catch { /* fall through to the hub path */ }
      if (!cancelled) setMode(local ? 'local' : 'remote')
    })()
    return () => { cancelled = true }
  }, [deviceId, attempt])
  // Local device & locally hosted SSH relays: main-process PTY over Electron IPC (zero Cloud Hub hop, zero HTTP polling).
  useEffect(() => {
    if (mode !== 'local' || !host.current || !window.aaTerminal) return
    let closed = false
    let lastCols = 0, lastRows = 0
    const bridge = window.aaTerminal
    const id = `local_${crypto.randomUUID()}`
    const screen = new Terminal({ cursorBlink: true, convertEol: false, fontSize: 13, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', scrollback: 5000, theme: { background: '#14171c', foreground: '#e1e5ec', cursor: '#e1e5ec', ...XTERM_SELECTION_THEME } })
    const fitting = new FitAddon(); screen.loadAddon(fitting); screen.open(host.current); terminal.current = screen; fit.current = fitting
    const unbindCopy = bindXtermCopyShortcut(screen, host.current)
    setResourceId(null); setStatus('opening'); setError(null)
    let exited = false
    const offData = bridge.onData((event) => { if (!closed && event.id === id) screen.write(event.data) })
    const offExit = bridge.onExit((event) => { if (!closed && event.id === id) { exited = true; setStatus('exited'); screen.write(`\r\n${labels.current('insp.terminal.exited', { code: event.exitCode ?? '?' })}\r\n`) } })
    const resize = () => {
      if (closed || exited || !host.current) return
      const rect = host.current.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return
      try { fitting.fit() } catch { return }
      const cols = Math.max(10, Math.min(500, screen.cols))
      const rows = Math.max(2, Math.min(300, screen.rows))
      if (!closed && !exited && (cols !== lastCols || rows !== lastRows)) {
        lastCols = cols; lastRows = rows
        void bridge.resize({ id, cols, rows }).catch(() => undefined)
      }
    }
    resizeRef.current = resize
    const observer = new ResizeObserver(resize); observer.observe(host.current)
    void bridge.open({ id, cols: 80, rows: 24, ...(cwd ? { cwd } : {}), ...(deviceId ? { deviceId } : {}) }).then((result) => {
      if (closed) { void bridge.close({ id }).catch(() => undefined); return }
      if (!result.ok) { setStatus('error'); setError(result.error.code); screen.write(`\r\n${labels.current('insp.terminal.disconnected')} (${result.error.code})\r\n`); return }
      setResourceId(result.value.terminalId); setStatus('running'); resize(); screen.focus()
    }).catch(() => { if (!closed) { setStatus('error'); setError('E_TERMINAL_UNAVAILABLE') } })
    const input = screen.onData((data) => { if (!closed && !exited) void bridge.input({ id, data }).catch(() => undefined) })
    sendLineRef.current = (cmd: string) => { if (!closed && !exited) void bridge.input({ id, data: `${cmd}\r` }).catch(() => undefined) }
    const hide = () => { void bridge.close({ id }).catch(() => undefined) }
    window.addEventListener('pagehide', hide)
    return () => {
      closed = true; resizeRef.current = null; sendLineRef.current = null; unbindCopy(); offData(); offExit(); observer.disconnect(); input.dispose(); window.removeEventListener('pagehide', hide); hide()
      try { screen.dispose() } catch { /* ignore disposal race during session switch */ }
      terminal.current = null; fit.current = null
    }
  }, [mode, sessionId, deviceId, attempt, cwd])

  useEffect(() => {
    if (!host.current || mode === 'detecting' || mode === 'local') return
    let closed = false, exited = false, terminalId: string | undefined, cursor = 0
    let polling: ReturnType<typeof setTimeout> | undefined, pollInFlight = false, wakePending = false, idlePolls = 0
    let inputBuffer = '', inputTimer: ReturnType<typeof setTimeout> | undefined, sendingInput = false, inputFailed = false
    let resizeTimer: ReturnType<typeof setTimeout> | undefined, lastCols = 0, lastRows = 0
    const screen = new Terminal({ cursorBlink: true, convertEol: false, fontSize: 13, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', scrollback: 3000, theme: { background: '#14171c', foreground: '#e1e5ec', cursor: '#e1e5ec', ...XTERM_SELECTION_THEME } })
    const fitting = new FitAddon(); screen.loadAddon(fitting); screen.open(host.current); terminal.current = screen; fit.current = fitting
    const unbindCopy = bindXtermCopyShortcut(screen, host.current)
    const path = () => `/api/v1/sessions/${encodeURIComponent(sessionId)}/terminals/${encodeURIComponent(terminalId!)}`
    const fail = (reason: unknown) => {
      inputFailed = true
      clearTimeout(polling); polling = undefined
      clearTimeout(inputTimer); inputTimer = undefined
      clearTimeout(resizeTimer); resizeTimer = undefined
      if (!closed && !exited) {
        const code = isApiError(reason) ? reason.code : 'E_NETWORK'
        setStatus('error'); setError(code)
        screen.write(`\r\n${labels.current('insp.terminal.disconnected')} (${code})\r\n`)
      }
    }
    const schedulePoll = (delayMs: number) => {
      if (closed || exited || inputFailed || !terminalId) return
      clearTimeout(polling)
      polling = setTimeout(() => { void poll() }, delayMs)
    }
    const wakePoll = () => {
      if (closed || exited || inputFailed || !terminalId) return
      idlePolls = 0
      if (pollInFlight) { wakePending = true; return }
      schedulePoll(0)
    }
    wakeRef.current = wakePoll
    const onVisibility = () => { if (document.visibilityState === 'visible') wakePoll() }
    document.addEventListener('visibilitychange', onVisibility)
    const drainInput = async () => {
      if (sendingInput || closed || exited || inputFailed || !terminalId) return
      sendingInput = true
      try {
        while (!closed && !exited && !inputFailed && inputBuffer.length > 0) {
          let end = Math.min(inputBuffer.length, 8192)
          if (end < inputBuffer.length && end > 1 && /[\uD800-\uDBFF]/.test(inputBuffer[end - 1]!)) end--
          const chunk = inputBuffer.slice(0, end)
          inputBuffer = inputBuffer.slice(end)
          const inputId = crypto.randomUUID()
          await hubClient.post(path() + '/input', { data: chunk, inputId }, { retries: 0 })
          wakePoll()
        }
      } catch (reason) {
        fail(reason)
      } finally {
        sendingInput = false
      }
    }
    const flush = () => {
      inputTimer = undefined
      if (!inputBuffer || !terminalId || closed || exited || inputFailed) return
      void drainInput()
    }
    const input = screen.onData(data => {
      if (!terminalId || closed || exited || inputFailed) return
      inputBuffer += data
      if (inputBuffer.length >= 8192) { clearTimeout(inputTimer); flush() }
      else if (!inputTimer) inputTimer = setTimeout(flush, 4)
    })
    sendLineRef.current = (cmd: string) => {
      if (!terminalId || closed || exited || inputFailed) return
      inputBuffer += `${cmd}\r`
      clearTimeout(inputTimer); flush()
    }
    const sendResize = (cols: number, rows: number) => {
      if (!terminalId || closed || exited || inputFailed) return
      if (cols === lastCols && rows === lastRows) return
      lastCols = cols; lastRows = rows
      void hubClient.post(path() + '/resize', { cols, rows }, { retries: 0 }).catch((reason) => { if (!exited) fail(reason) })
    }
    const resize = (immediate = false) => {
      if (closed || exited || !host.current) return
      const rect = host.current.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return
      try { fitting.fit() } catch { return }
      const cols = Math.max(10, Math.min(500, screen.cols))
      const rows = Math.max(2, Math.min(300, screen.rows))
      if (!terminalId || closed || exited || inputFailed) return
      clearTimeout(resizeTimer)
      if (immediate) sendResize(cols, rows)
      else resizeTimer = setTimeout(() => sendResize(cols, rows), 80)
    }
    resizeRef.current = () => resize(true)
    const observer = new ResizeObserver(() => resize(false)); observer.observe(host.current)
    const poll = async () => {
      if (closed || exited || inputFailed || !terminalId || pollInFlight) return
      pollInFlight = true
      wakePending = false
      try {
        const data = TerminalReadResultSchema.parse(await hubClient.get(path() + '?after=' + cursor, { retries: 0 }))
        pollInFlight = false
        if (closed || inputFailed) return
        if (data.truncated) screen.write(`\r\n${labels.current('insp.terminal.truncated')}\r\n`)
        let batch = ''
        for (const chunk of data.chunks) {
          if (chunk.seq <= cursor) continue
          if (!data.truncated && chunk.seq !== cursor + 1) throw new Error('terminal cursor gap')
          batch += chunk.data
          cursor = chunk.seq
        }
        if (batch) screen.write(batch)
        setStatus(data.status)
        if (data.status === 'exited' && data.chunks.length < 8) {
          exited = true
          screen.write(`\r\n${labels.current('insp.terminal.exited', { code: data.exitCode ?? '?' })}\r\n`)
          return
        }
        if (wakePending || data.chunks.length >= 16 || (data.status === 'exited' && data.chunks.length >= 8)) {
          idlePolls = 0
          schedulePoll(0)
        } else if (data.chunks.length > 0) {
          idlePolls = 0
          schedulePoll(16)
        } else {
          idlePolls++
          // Idle backoff: fast right after output, then settle at 500 ms; a hidden tab or document polls every 2 s.
          // Input, a visibility return or new output resets it to a fast poll.
          const hidden = !visibleRef.current || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
          schedulePoll(hidden ? 2000 : idlePolls <= 3 ? 24 : idlePolls <= 8 ? 48 : idlePolls <= 20 ? 160 : 500)
        }
      } catch (reason) {
        pollInFlight = false
        fail(reason)
      }
    }
    setResourceId(null); setStatus('opening'); setError(null)
    void hubClient.post(`/api/v1/sessions/${encodeURIComponent(sessionId)}/terminals`, { cols: 80, rows: 24 }, { retries: 0 })
      .then(async data => {
        const opened = TerminalInfoSchema.parse(data); terminalId = opened.terminalId
        if (closed) { await hubClient.delete(path(), { retries: 0 }); return }
        setResourceId(terminalId); setStatus('running'); resize(true); screen.focus(); void poll()
      }).catch(fail)
    const hide = () => { if (terminalId) void hubClient.delete(path(), { retries: 0 }).catch(() => {}) }
    window.addEventListener('pagehide', hide)
    return () => {
      closed = true; resizeRef.current = null; sendLineRef.current = null; wakeRef.current = null; document.removeEventListener('visibilitychange', onVisibility); unbindCopy(); clearTimeout(polling); clearTimeout(inputTimer); clearTimeout(resizeTimer); observer.disconnect(); input.dispose(); hide(); window.removeEventListener('pagehide', hide)
      try { screen.dispose() } catch { /* ignore disposal race during session switch */ }
      terminal.current = null; fit.current = null
    }
  }, [sessionId, attempt, mode])
  useEffect(() => {
    setHandedOff(false)
  }, [sessionId, attempt, mode, handoff?.command])
  useEffect(() => {
    if (!visible) return
    const fitNow = () => {
      if (resizeRef.current) { resizeRef.current(); return }
      if (!host.current || !fit.current || !terminal.current) return
      const rect = host.current.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return
      try { fit.current.fit() } catch { /* ignore transient layout transitions */ }
    }
    fitNow()
    wakeRef.current?.()
    const frame = requestAnimationFrame(fitNow)
    terminal.current?.focus()
    return () => cancelAnimationFrame(frame)
  }, [visible])
  const runHandoff = useCallback(() => {
    if (!handoff || !sendLineRef.current) return
    sendLineRef.current(handoff.command)
    setHandedOff(true)
    terminal.current?.focus()
  }, [handoff])
  return <div className="cx-terminal-tab" data-testid="terminal-tab" data-terminal-id={resourceId} data-status={status} style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', background: '#14171c' }}>
    {status === 'running' && handoff && !handedOff && (
      <div className="cx-terminal-handoff">
        <code className="cx-terminal-handoff-cmd" title={handoff.command}>{handoff.command}</code>
        <button type="button" className="cx-terminal-handoff-btn" onClick={runHandoff}>{handoff.label}</button>
      </div>
    )}
    {(status === 'opening' || status === 'error' || error) && <div className="cx-inspector-note" role={error ? 'alert' : 'status'}>
      {error ? <span className="row gap-2" style={{ flexWrap: 'wrap' }}><span>{t('insp.terminal.error', { code: error })}{error === 'E_DEVICE_OFFLINE' ? ` · ${t('insp.terminal.hintOffline')}` : error === 'E_UNSUPPORTED_METHOD' ? ` · ${t('insp.terminal.hintUnsupported')}` : error === 'E_AGENT_UNAVAILABLE' ? ` · ${t('insp.terminal.hintUnavailable')}` : ''}</span><button type="button" className="cx-link-btn" onClick={() => { setError(null); setAttempt((n) => n + 1) }}>{t('insp.terminal.retry')}</button></span> : t('insp.terminal.opening')}
    </div>}
    <div ref={host} aria-label={t('insp.terminal.label')} style={{ flex: 1, minHeight: 0, padding: '8px' }} />
  </div>
}
