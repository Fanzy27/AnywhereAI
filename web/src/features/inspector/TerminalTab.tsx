/** Real device PTY view. xterm.js (MIT) renders raw ANSI; HTTP only transports the existing node WebSocket's output. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Eraser, Plus, Search, X } from 'lucide-react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { TerminalHandoffResultSchema, TerminalInfoSchema, TerminalReadResultSchema } from '../../../../packages/protocol/src/terminal.ts'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { bindXtermCopyShortcut, XTERM_SELECTION_THEME } from '../../lib/clipboard'
import { useT } from '../../lib/i18n'
import { buildResumeTerminalCommand } from '../chat/terminalHandoff'
import { terminalHandoffErrorText } from '../live/errors'

export interface TerminalSearchMatch {
  row: number
  col: number
  length: number
}

/** Pure xterm buffer search helper (case-insensitive) for unit testing and zero-dependency terminal search. */
export function searchTerminalBuffer(lines: readonly string[], rawQuery: string): TerminalSearchMatch[] {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return []
  const out: TerminalSearchMatch[] = []
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row]!.toLowerCase()
    if (!line) continue
    let pos = 0
    while (true) {
      const col = line.indexOf(q, pos)
      if (col < 0) break
      out.push({ row, col, length: q.length })
      pos = col + q.length
    }
  }
  return out
}

export interface TerminalTabProps {
  sessionId: string
  deviceId?: string
  cwd?: string
  visible: boolean
  /** Optional agent id & native session ref for lossless Chat -> Terminal CLI handoff. */
  agentId?: string
  agentName?: string
  agentResumeCommand?: string
  agentDialect?: string
  sessionEngineRef?: string
  /** Optional callback to open an additional independent terminal tab (multi-terminal). */
  onNewTerminal?: () => void
  canAddTerminal?: boolean
}
export function TerminalTab({ sessionId, deviceId, cwd, visible, agentId, agentName, agentResumeCommand, agentDialect, sessionEngineRef, onNewTerminal, canAddTerminal = true }: TerminalTabProps) {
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
  const statusRef = useRef(status); statusRef.current = status
  const [attempt, setAttempt] = useState(0)
  const [mode, setMode] = useState<'detecting' | 'local' | 'remote'>('detecting')
  const directFallbackRef = useRef<string | null>(null)
  const [resourceId, setResourceId] = useState<string | null>(null)
  const [handedOff, setHandedOff] = useState(false)
  const [handoffBusy, setHandoffBusy] = useState(false)
  const [handoffError, setHandoffError] = useState<unknown>(null)
  const handoffReqRef = useRef(0)
  const handoffAbortRef = useRef<AbortController | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchMatches, setSearchMatches] = useState<TerminalSearchMatch[]>([])
  const [searchIdx, setSearchIdx] = useState(0)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const handoff = useMemo(
    () => (agentId ? buildResumeTerminalCommand({ agentId, engineRef: sessionEngineRef, cwd, resumeCommand: agentResumeCommand, agentName, dialect: agentDialect }) : null),
    [agentId, sessionEngineRef, cwd, agentResumeCommand, agentName, agentDialect],
  )
  const labels = useRef(t); labels.current = t
  useEffect(() => {
    let cancelled = false
    directFallbackRef.current = null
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
    const fallbackKey = `${deviceId ?? ''}:${attempt}`
    void bridge.open({ id, cols: 80, rows: 24, ...(cwd ? { cwd } : {}), ...(deviceId ? { deviceId } : {}) }).then((result) => {
      if (closed) { void bridge.close({ id }).catch(() => undefined); return }
      if (!result.ok) {
        if ((result.error.code === 'E_TERMINAL_UNAVAILABLE' || result.error.code === 'E_NOT_FOUND') && directFallbackRef.current !== fallbackKey) {
          directFallbackRef.current = fallbackKey
          setMode('remote')
          return
        }
        setStatus('error'); setError(result.error.code); screen.write(`\r\n${labels.current('insp.terminal.disconnected')} (${result.error.code})\r\n`); return
      }
      setResourceId(result.value.terminalId); setStatus('running'); resize(); screen.focus()
    }).catch(() => {
      if (closed) return
      if (directFallbackRef.current !== fallbackKey) {
        directFallbackRef.current = fallbackKey
        setMode('remote')
        return
      }
      setStatus('error'); setError('E_TERMINAL_UNAVAILABLE')
    })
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
    handoffReqRef.current += 1
    handoffAbortRef.current?.abort()
    handoffAbortRef.current = null
    setHandedOff(false)
    setHandoffBusy(false)
    setHandoffError(null)
    return () => {
      handoffReqRef.current += 1
      handoffAbortRef.current?.abort()
      handoffAbortRef.current = null
    }
  }, [sessionId, attempt, mode, handoff?.command])
  useEffect(() => {
    if (status !== 'exited' && status !== 'error') return
    handoffReqRef.current += 1
    handoffAbortRef.current?.abort()
    handoffAbortRef.current = null
    setHandoffBusy(false)
    setHandoffError(null)
  }, [status])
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
    if (!handoff || !sendLineRef.current || handoffBusy) return
    if (!handoff.prepareOnDevice) {
      sendLineRef.current(handoff.command)
      setHandedOff(true)
      setHandoffError(null)
      terminal.current?.focus()
      return
    }
    const reqId = ++handoffReqRef.current
    handoffAbortRef.current?.abort()
    const ctl = new AbortController()
    handoffAbortRef.current = ctl
    setHandoffBusy(true)
    setHandoffError(null)
    void hubClient.post(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/terminal-handoff`,
      {},
      { retries: 0, timeoutMs: 50_000, signal: ctl.signal },
    )
      .then((raw) => {
        if (handoffReqRef.current !== reqId) return
        handoffAbortRef.current = null
        setHandoffBusy(false)
        const prepared = TerminalHandoffResultSchema.parse(raw)
        if (!sendLineRef.current || statusRef.current !== 'running') return
        sendLineRef.current(prepared.command)
        setHandedOff(true)
        setHandoffError(null)
        terminal.current?.focus()
      })
      .catch((reason: unknown) => {
        if (handoffReqRef.current !== reqId) return
        handoffAbortRef.current = null
        setHandoffBusy(false)
        if (isApiError(reason) && reason.code === 'E_ABORTED') return
        setHandoffError(reason)
      })
  }, [handoff, handoffBusy, sessionId])
  const handoffErrorText = useMemo(
    () => (handoffError !== null ? terminalHandoffErrorText(t, handoffError) : null),
    [handoffError, t],
  )
  const runFallbackHandoff = useCallback(() => {
    if (!handoff?.fallbackCommand || !sendLineRef.current || handoffBusy) return
    sendLineRef.current(handoff.fallbackCommand)
    setHandedOff(true)
    setHandoffError(null)
    terminal.current?.focus()
  }, [handoff, handoffBusy])
  const restartTerminal = useCallback(() => {
    setError(null)
    setHandedOff(false)
    setAttempt((n) => n + 1)
  }, [])
  const clearTerminal = useCallback(() => {
    terminal.current?.clear()
    setSearchMatches([])
    setSearchIdx(0)
    terminal.current?.focus()
  }, [])
  const focusTerminalMatch = useCallback((match: TerminalSearchMatch | undefined) => {
    const term = terminal.current
    if (!term || !match) return
    try {
      term.scrollToLine(Math.max(0, match.row - 2))
      term.select(match.col, match.row, match.length)
    } catch { /* ignore out-of-range selection race */ }
  }, [])
  const runTerminalSearch = useCallback((query: string, jumpToEnd = true) => {
    setSearchQuery(query)
    const term = terminal.current
    if (!term || !query.trim()) {
      setSearchMatches([])
      setSearchIdx(0)
      term?.clearSelection()
      return
    }
    const buf = term.buffer.active
    const lines: string[] = []
    for (let i = 0; i < buf.length; i++) {
      lines.push(buf.getLine(i)?.translateToString(true) ?? '')
    }
    const found = searchTerminalBuffer(lines, query)
    setSearchMatches(found)
    const startIdx = jumpToEnd && found.length > 0 ? found.length - 1 : 0
    setSearchIdx(startIdx)
    focusTerminalMatch(found[startIdx])
  }, [focusTerminalMatch])
  const stepTerminalSearch = useCallback((delta: 1 | -1) => {
    if (searchMatches.length === 0) return
    const next = (searchIdx + delta + searchMatches.length) % searchMatches.length
    setSearchIdx(next)
    focusTerminalMatch(searchMatches[next])
  }, [searchMatches, searchIdx, focusTerminalMatch])
  const openTerminalSearch = useCallback(() => {
    setSearchOpen(true)
    requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
  }, [])
  const closeTerminalSearch = useCallback(() => {
    setSearchOpen(false)
    terminal.current?.clearSelection()
    terminal.current?.focus()
  }, [])
  return <div
    className="cx-terminal-tab"
    data-testid="terminal-tab"
    data-terminal-id={resourceId}
    data-status={status}
    tabIndex={status === 'exited' ? 0 : undefined}
    onKeyDown={(e) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        e.stopPropagation()
        openTerminalSearch()
        return
      }
      if (status === 'exited' && !error && e.key === 'Enter') {
        e.preventDefault()
        restartTerminal()
      }
    }}
    style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', background: '#14171c' }}
  >
    <div className="cx-terminal-bar" data-testid="terminal-toolbar">
      {searchOpen ? (
        <div className="cx-terminal-search" role="search" aria-label={t('wb.term.search')}>
          <Search size={12} aria-hidden />
          <input
            ref={searchInputRef}
            type="search"
            className="cx-terminal-search-input"
            data-testid="terminal-search-input"
            value={searchQuery}
            placeholder={t('wb.term.searchPh')}
            onChange={(e) => runTerminalSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeTerminalSearch(); return }
              if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); stepTerminalSearch(e.shiftKey ? -1 : 1) }
            }}
          />
          <span className="cx-terminal-search-count" aria-live="polite">
            {searchQuery.trim()
              ? (searchMatches.length > 0 ? `${searchIdx + 1}/${searchMatches.length}` : t('wb.term.searchEmpty'))
              : ''}
          </span>
          <button type="button" className="cx-terminal-tool-btn" disabled={searchMatches.length === 0} aria-label={t('chat.find.prev')} onClick={() => stepTerminalSearch(-1)}>
            <ChevronUp size={13} aria-hidden />
          </button>
          <button type="button" className="cx-terminal-tool-btn" disabled={searchMatches.length === 0} aria-label={t('chat.find.next')} onClick={() => stepTerminalSearch(1)}>
            <ChevronDown size={13} aria-hidden />
          </button>
          <button type="button" className="cx-terminal-tool-btn" aria-label={t('common.close')} onClick={closeTerminalSearch}>
            <X size={13} aria-hidden />
          </button>
        </div>
      ) : (
        <span className="cx-terminal-bar-spacer" />
      )}
      <div className="cx-terminal-bar-acts">
        {!searchOpen && (
          <button type="button" className="cx-terminal-tool-btn" data-testid="terminal-search-btn" title={t('wb.term.search')} aria-label={t('wb.term.search')} onClick={openTerminalSearch}>
            <Search size={13} aria-hidden />
          </button>
        )}
        <button type="button" className="cx-terminal-tool-btn" data-testid="terminal-clear-btn" title={t('wb.term.clear')} aria-label={t('wb.term.clear')} onClick={clearTerminal}>
          <Eraser size={13} aria-hidden />
        </button>
        {onNewTerminal && (
          <button type="button" className="cx-terminal-tool-btn" data-testid="terminal-new-btn" disabled={!canAddTerminal} title={t('wb.term.newTab')} aria-label={t('wb.term.newTab')} onClick={onNewTerminal}>
            <Plus size={13} aria-hidden />
          </button>
        )}
      </div>
    </div>
    {status === 'running' && handoff && !handedOff && (
      <div className="cx-terminal-handoff" data-testid="terminal-handoff-bar">
        <code
          className="cx-terminal-handoff-cmd"
          title={handoff.prepareOnDevice ? t('insp.terminal.handoffForkHint') : handoff.command}
        >
          {handoff.previewCommand ?? handoff.command}
        </code>
        <button
          type="button"
          className="cx-terminal-handoff-btn"
          data-testid="terminal-handoff-btn"
          disabled={handoffBusy}
          aria-busy={handoffBusy || undefined}
          title={handoff.prepareOnDevice ? t('insp.terminal.handoffForkHint') : undefined}
          onClick={runHandoff}
        >
          {handoffBusy ? t('insp.terminal.handoffPreparing') : handoff.label}
        </button>
      </div>
    )}
    {status === 'running' && handoff && !handedOff && handoffErrorText && (
      <div className="cx-terminal-handoff-err" role="alert" data-testid="terminal-handoff-error">
        <span className="cx-terminal-handoff-err-msg">
          {t('insp.terminal.handoffFailed', { detail: handoffErrorText })}
        </span>
        <div className="cx-terminal-handoff-err-acts">
          <button
            type="button"
            className="cx-terminal-handoff-act"
            data-testid="terminal-handoff-retry"
            onClick={runHandoff}
            disabled={handoffBusy}
          >
            {t('insp.terminal.retry')}
          </button>
          {handoff.fallbackCommand && (
            <button
              type="button"
              className="cx-terminal-handoff-act is-primary"
              data-testid="terminal-handoff-fallback"
              onClick={runFallbackHandoff}
              disabled={handoffBusy}
            >
              {t('insp.terminal.handoffOpenFresh')}
            </button>
          )}
          <button
            type="button"
            className="cx-terminal-handoff-dismiss"
            data-testid="terminal-handoff-dismiss"
            aria-label={t('common.close')}
            title={t('common.close')}
            disabled={handoffBusy}
            onClick={() => {
              setHandoffError(null)
              terminal.current?.focus()
            }}
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      </div>
    )}
    {(status === 'opening' || status === 'error' || error) && <div className="cx-inspector-note" role={error ? 'alert' : 'status'}>
      {error ? <span className="row gap-2" style={{ flexWrap: 'wrap' }}><span>{t('insp.terminal.error', { code: error })}{error === 'E_DEVICE_OFFLINE' ? ` · ${t('insp.terminal.hintOffline')}` : error === 'E_UNSUPPORTED_METHOD' ? ` · ${t('insp.terminal.hintUnsupported')}` : error === 'E_AGENT_UNAVAILABLE' ? ` · ${t('insp.terminal.hintUnavailable')}` : ''}</span><button type="button" className="cx-link-btn" onClick={restartTerminal}>{t('insp.terminal.retry')}</button></span> : t('insp.terminal.opening')}
    </div>}
    {status === 'exited' && !error && (
      <div className="cx-inspector-note" role="status" data-testid="terminal-exited-banner">
        <span className="row gap-2" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
          <span>{t('wb.term.exitedHint')}</span>
          <button type="button" className="cx-link-btn" data-testid="terminal-restart-btn" onClick={restartTerminal}>
            {t('wb.term.restart')}
          </button>
        </span>
      </div>
    )}
    <div ref={host} aria-label={t('insp.terminal.label')} style={{ flex: 1, minHeight: 0, padding: '8px' }} />
  </div>
}
