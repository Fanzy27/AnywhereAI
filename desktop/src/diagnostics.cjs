// Desktop diagnostics & sanitized rotating file logger (Electron main + Core + DeviceNode/DSH).
// Own work. Never logs secrets, tokens, cookies, private keys, or user chat content.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { Writable } = require('node:stream')

const MAX_LOG_BYTES = 5 * 1024 * 1024 // 5 MB per active file (+ 1 rotated backup = max ~10 MB/channel)
const MAX_LINE_BYTES = 4096
const MAX_FIELD_STRING = 1500
const MAX_DEPTH = 5
const MAX_KEYS = 40
const MAX_REPORT_PER_MINUTE = 60
const LOG_CHANNELS = Object.freeze(['main', 'core', 'node'])
const LEVEL_RANK = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40, fatal: 50 })

const SENSITIVE_KEY_RE =
  /(?:token|secret|password|passwd|passphrase|authorization|cookie|set-cookie|apikey|api_key|privatekey|private_key|credential|credentials|pairingcode|pairing_code|ticket|authheader|sessionkey|session_key)$/i

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi
const TOKEN_PREFIX_RE = /\b(?:aa-admin|aa-dev|aa-tok|aai|sk-ant|sk-proj|sk|ghp|gho|ghu|ghs|ghr|xox[baprs])-[A-Za-z0-9._-]{8,}\b/g
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}\b/g
const QUERY_SECRET_RE = /([?&](?:token|ticket|code|key|secret|password|passphrase|access_token|refresh_token|api_key|apikey|auth)=)[^&#\s"'`]+/gi
const KV_SECRET_RE = /((?:authorization|cookie|set-cookie|password|passphrase|api[_-]?key|access[_-]?token|refresh[_-]?token|device[_-]?token|admin[_-]?token|pairing[_-]?code|client[_-]?secret)["']?\s*[:=]\s*["']?)[^\s"',;}{)\]]+/gi

function sanitizeString(input, maxLen = MAX_FIELD_STRING) {
  let s = typeof input === 'string' ? input : String(input ?? '')
  s = s.replace(PEM_PRIVATE_KEY_RE, '[redacted-private-key]')
  s = s.replace(AUTH_SCHEME_RE, '$1 [redacted]')
  s = s.replace(TOKEN_PREFIX_RE, '[redacted]')
  s = s.replace(GOOGLE_API_KEY_RE, '[redacted]')
  s = s.replace(QUERY_SECRET_RE, '$1[redacted]')
  s = s.replace(KV_SECRET_RE, '$1[redacted]')
  // Strip control characters except tab/newline so JSONL stays single-line clean
  s = s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
  if (s.length > maxLen) s = s.slice(0, maxLen) + '…'
  return s
}

function sanitizeValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value
  const t = typeof value
  if (t === 'string') return sanitizeString(value)
  if (t === 'number') return Number.isFinite(value) ? value : String(value)
  if (t === 'boolean') return value
  if (t === 'bigint') return String(value)
  if (value instanceof Error) {
    return {
      name: sanitizeString(value.name || 'Error', 120),
      message: sanitizeString(value.message || '', 800),
      ...(typeof value.code === 'string' ? { code: sanitizeString(value.code, 120) } : {}),
      ...(typeof value.stack === 'string' ? { stack: sanitizeString(value.stack, 1200) } : {}),
    }
  }
  if (t !== 'object') return sanitizeString(String(value), 200)
  if (seen.has(value) || depth >= MAX_DEPTH) return '[truncated]'
  seen.add(value)
  if (Array.isArray(value)) {
    const out = []
    const limit = Math.min(value.length, MAX_KEYS)
    for (let i = 0; i < limit; i++) out.push(sanitizeValue(value[i], depth + 1, seen))
    if (value.length > limit) out.push(`[+${value.length - limit} more]`)
    return out
  }
  const out = {}
  let count = 0
  for (const [k, v] of Object.entries(value)) {
    if (++count > MAX_KEYS) {
      out._truncated = true
      break
    }
    const cleanKey = sanitizeString(k, 120)
    if (SENSITIVE_KEY_RE.test(cleanKey)) {
      out[cleanKey] = '[redacted]'
    } else {
      out[cleanKey] = sanitizeValue(v, depth + 1, seen)
    }
  }
  return out
}

function normalizeLevel(raw) {
  if (typeof raw === 'number') {
    if (raw >= 3) return 'error'
    if (raw === 2) return 'warn'
    if (raw === 1) return 'info'
    return 'debug'
  }
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'fatal') return 'fatal'
  if (s === 'error' || s === 'err') return 'error'
  if (s === 'warn' || s === 'warning') return 'warn'
  if (s === 'info' || s === 'log') return 'info'
  if (s === 'debug' || s === 'verbose') return 'debug'
  return 'info'
}

/**
 * Supports both Electron <=34 `(event, level, message, line, sourceId)` and
 * Electron 35+ single-object `(event)` where fields live on `event`.
 */
function parseElectronConsoleMessageArgs(event, levelArg, messageArg, lineArg, sourceIdArg) {
  const hasPositional = typeof messageArg === 'string'
  const rawLevel = hasPositional ? levelArg : event?.level
  const rawMessage = hasPositional ? messageArg : event?.message
  const rawLine = hasPositional ? lineArg : event?.lineNumber
  const rawSourceId = hasPositional ? sourceIdArg : event?.sourceId
  return {
    level: normalizeLevel(rawLevel),
    message: typeof rawMessage === 'string' ? rawMessage : '',
    line: Number.isFinite(Number(rawLine)) ? Number(rawLine) : undefined,
    sourceId: typeof rawSourceId === 'string' ? rawSourceId : '',
  }
}

function extractRemoteDebuggingPort(argv = []) {
  if (!Array.isArray(argv)) return null
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || '')
    const eq = /^--remote-debugging-port=(\d{1,5})$/.exec(a)
    if (eq) {
      const p = Number(eq[1])
      return p > 0 && p <= 65535 ? p : null
    }
    if (a === '--remote-debugging-port' && i + 1 < argv.length) {
      const p = Number(argv[i + 1])
      return Number.isInteger(p) && p > 0 && p <= 65535 ? p : null
    }
  }
  return null
}

function createRotatingFileWriter(filePath, { maxBytes = MAX_LOG_BYTES } = {}) {
  let ensuredDir = false
  let currentSize = -1

  const ensureDir = () => {
    if (ensuredDir) return
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    ensuredDir = true
  }

  const statSize = () => {
    if (currentSize >= 0) return currentSize
    try {
      currentSize = fs.statSync(filePath).size
    } catch {
      currentSize = 0
    }
    return currentSize
  }

  const rotateIfNeeded = (incomingBytes) => {
    if (statSize() + incomingBytes <= maxBytes) return
    const backup = `${filePath}.1`
    try { fs.unlinkSync(backup) } catch { /* ignore */ }
    try { fs.renameSync(filePath, backup) } catch { /* ignore */ }
    currentSize = 0
  }

  return {
    filePath,
    writeLine(rawLine) {
      try {
        ensureDir()
        let line = sanitizeString(rawLine, MAX_LINE_BYTES).replace(/\r?\n/g, ' ')
        if (!line.endsWith('\n')) line += '\n'
        const bytes = Buffer.byteLength(line, 'utf8')
        rotateIfNeeded(bytes)
        fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 })
        currentSize = Math.max(0, currentSize) + bytes
      } catch {
        // Diagnostics logging must never crash or stall the app.
      }
    },
    resetSizeCache() {
      currentSize = -1
      ensuredDir = false
    },
  }
}

/** Writable stream compatible with pino `createRootLogger({ destination })`. */
function createRotatingPinoDestination(filePath, opts = {}) {
  const writer = createRotatingFileWriter(filePath, opts)
  let carry = ''
  return new Writable({
    decodeStrings: false,
    write(chunk, _encoding, callback) {
      try {
        const text = carry + (typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
        const lines = text.split('\n')
        carry = lines.pop() || ''
        for (const line of lines) {
          if (line.trim()) writer.writeLine(line)
        }
        if (carry.length > MAX_LINE_BYTES) {
          writer.writeLine(carry)
          carry = ''
        }
      } catch { /* ignore */ }
      callback()
    },
    final(callback) {
      try {
        if (carry.trim()) writer.writeLine(carry)
        carry = ''
      } catch { /* ignore */ }
      callback()
    },
  })
}

function readTailLines(filePath, maxLines, maxBytes) {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile() || stat.size === 0) return []
    const readBytes = Math.min(stat.size, Math.max(4096, maxBytes * 2))
    const fd = fs.openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(readBytes)
      const offset = Math.max(0, stat.size - readBytes)
      const n = fs.readSync(fd, buf, 0, readBytes, offset)
      const raw = buf.subarray(0, n).toString('utf8')
      let lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0)
      if (offset > 0 && lines.length > 1) lines = lines.slice(1) // drop partial first line
      const sliced = lines.slice(-maxLines).map((l) => sanitizeString(l, 1200))
      let total = 0
      const bounded = []
      for (let i = sliced.length - 1; i >= 0; i--) {
        const line = sliced[i]
        const len = Buffer.byteLength(line, 'utf8') + 1
        if (total + len > maxBytes && bounded.length > 0) break
        total += len
        bounded.push(line)
      }
      return bounded.reverse()
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return []
  }
}

function createDiagnosticsManager({
  userDataDir,
  appVersion = '0.0.0',
  platform = process.platform,
  arch = process.arch,
  electronVersion = process.versions.electron || '',
  nodeVersion = process.versions.node || '',
  argv = process.argv,
  env = process.env,
  maxBytes = MAX_LOG_BYTES,
} = {}) {
  const logDir = path.join(userDataDir, 'logs')
  const prefsFile = path.join(userDataDir, 'diagnostics.json')
  const writers = new Map()
  const verboseListeners = new Set()
  const remoteDebuggingPort = extractRemoteDebuggingPort(argv)
  const debugForced = env?.AA_DIAGNOSTICS_DEBUG === '1'

  let verbose = env?.AA_DIAGNOSTICS_VERBOSE === '1'
  try {
    const saved = JSON.parse(fs.readFileSync(prefsFile, 'utf8'))
    if (typeof saved?.verbose === 'boolean') verbose = saved.verbose || env?.AA_DIAGNOSTICS_VERBOSE === '1'
  } catch { /* default false */ }

  let reportWindowStart = Date.now()
  let reportCount = 0

  const logPath = (channel) => {
    const safe = LOG_CHANNELS.includes(channel) ? channel : 'main'
    return path.join(logDir, `${safe}.log`)
  }

  const getWriter = (channel) => {
    const safe = LOG_CHANNELS.includes(channel) ? channel : 'main'
    let w = writers.get(safe)
    if (!w) {
      w = createRotatingFileWriter(logPath(safe), { maxBytes })
      writers.set(safe, w)
    }
    return w
  }

  const minRank = () => (debugForced ? LEVEL_RANK.debug : verbose ? LEVEL_RANK.info : LEVEL_RANK.warn)
  const shouldLog = (level) => (LEVEL_RANK[normalizeLevel(level)] ?? LEVEL_RANK.info) >= minRank()

  const persistPrefs = () => {
    try {
      fs.mkdirSync(path.dirname(prefsFile), { recursive: true, mode: 0o700 })
      const tmp = `${prefsFile}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ verbose }, null, 2) + '\n', { mode: 0o600 })
      fs.renameSync(tmp, prefsFile)
    } catch { /* non-fatal */ }
  }

  const log = (channel, level, event, fields) => {
    const normLevel = normalizeLevel(level)
    if (!shouldLog(normLevel)) return false
    const entry = {
      ts: new Date().toISOString(),
      level: normLevel,
      channel: LOG_CHANNELS.includes(channel) ? channel : 'main',
      event: sanitizeString(event, 120),
      ...(fields !== undefined ? { data: sanitizeValue(fields) } : {}),
    }
    getWriter(channel).writeLine(JSON.stringify(entry))
    return true
  }

  const createNodeLogger = (source = 'node') => (level, msg, fields) => {
    log('node', level, `${source}.${sanitizeString(msg, 120)}`, fields)
  }

  const ensureLogDir = () => {
    try { fs.mkdirSync(logDir, { recursive: true, mode: 0o700 }) } catch { /* ignore */ }
    return logDir
  }

  const listFiles = () => {
    const out = []
    for (const ch of LOG_CHANNELS) {
      const fp = logPath(ch)
      try {
        const st = fs.statSync(fp)
        if (st.isFile()) {
          out.push({ name: `${ch}.log`, path: fp, sizeBytes: st.size, updatedAt: st.mtime.toISOString() })
        }
      } catch {
        out.push({ name: `${ch}.log`, path: fp, sizeBytes: 0, updatedAt: null })
      }
    }
    return out
  }

  const setVerbose = (next) => {
    const bool = Boolean(next)
    verbose = bool
    persistPrefs()
    const coreLevel = bool ? 'info' : 'warn'
    for (const fn of verboseListeners) {
      try { fn({ verbose: bool, coreLevel }) } catch { /* isolate */ }
    }
    // Always record a breadcrumb when verbose mode is toggled on.
    if (bool) log('main', 'info', 'diagnostics.verbose_enabled', { coreLevel })
    return { verbose, coreLevel }
  }

  const clearLogs = () => {
    for (const ch of LOG_CHANNELS) {
      const fp = logPath(ch)
      for (const target of [fp, `${fp}.1`]) {
        try { fs.unlinkSync(target) } catch { /* absent */ }
      }
      writers.get(ch)?.resetSizeCache()
    }
    return { cleared: true, files: listFiles() }
  }

  const reportRendererError = (input) => {
    const now = Date.now()
    if (now - reportWindowStart >= 60_000) {
      reportWindowStart = now
      reportCount = 0
    }
    if (reportCount >= MAX_REPORT_PER_MINUTE) return { accepted: false, reason: 'rate_limited' }
    reportCount += 1
    const kind = sanitizeString(input?.kind || 'error', 60)
    const level = normalizeLevel(input?.level || 'error')
    const payload = {
      ...(typeof input?.message === 'string' && input.message ? { message: sanitizeString(input.message, 800) } : {}),
      ...(typeof input?.route === 'string' && input.route ? { route: sanitizeString(input.route, 200) } : {}),
      ...(typeof input?.source === 'string' && input.source ? { source: sanitizeString(input.source, 300) } : {}),
      ...(typeof input?.code === 'string' && input.code ? { code: sanitizeString(input.code, 100) } : {}),
      ...(Number.isFinite(Number(input?.status)) ? { status: Number(input.status) } : {}),
      ...(typeof input?.method === 'string' && input.method ? { method: sanitizeString(input.method, 16) } : {}),
      ...(typeof input?.path === 'string' && input.path ? { path: sanitizeString(input.path, 240) } : {}),
      ...(typeof input?.stack === 'string' && input.stack ? { stack: sanitizeString(input.stack, 1200) } : {}),
    }
    log('main', level, `renderer.${kind}`, payload)
    return { accepted: true }
  }

  const getRecentLogs = (opts = {}) => {
    const maxLines = Math.max(5, Math.min(200, Number(opts?.maxLines) || 40))
    const maxBytesPerChannel = Math.max(1024, Math.min(16_000, Number(opts?.maxBytesPerChannel) || 8000))
    const channels = {}
    for (const ch of LOG_CHANNELS) {
      channels[ch] = readTailLines(logPath(ch), maxLines, maxBytesPerChannel)
    }
    return { logDir, channels }
  }

  const getInfo = ({ devToolsOpen = false } = {}) => ({
    logDir,
    files: listFiles(),
    verbose,
    devToolsOpen: Boolean(devToolsOpen),
    platform,
    arch,
    appVersion,
    electronVersion,
    nodeVersion,
    remoteDebuggingPort,
  })

  return {
    logDir,
    logPath,
    ensureLogDir,
    isVerbose: () => verbose,
    coreLogLevel: () => (debugForced ? 'debug' : verbose ? 'info' : 'warn'),
    onVerboseChange: (fn) => {
      verboseListeners.add(fn)
      return () => { verboseListeners.delete(fn) }
    },
    log,
    createNodeLogger,
    setVerbose,
    clearLogs,
    reportRendererError,
    getRecentLogs,
    getInfo,
  }
}

function registerDiagnosticsIpc({ ipcMain, shell, trusted, getWindow, diagnostics }) {
  const wrap = (channel, fn) => {
    ipcMain.handle(channel, async (e, input) => {
      try {
        trusted(e)
        return { ok: true, value: await fn(input) }
      } catch (err) {
        return {
          ok: false,
          error: {
            code: err?.message === 'forbidden' ? 'E_FORBIDDEN' : 'E_DIAGNOSTICS_FAILED',
            message: sanitizeString(err?.message || 'Diagnostics operation failed', 240),
          },
        }
      }
    })
  }

  wrap('aa:diagnostics:info', () => {
    const w = getWindow?.()
    const devToolsOpen = Boolean(w && !w.isDestroyed() && w.webContents?.isDevToolsOpened?.())
    return diagnostics.getInfo({ devToolsOpen })
  })

  wrap('aa:diagnostics:toggle-devtools', () => {
    const w = getWindow?.()
    if (!w || w.isDestroyed() || !w.webContents) throw new Error('Main window unavailable')
    if (w.webContents.isDevToolsOpened()) {
      w.webContents.closeDevTools()
      return { open: false }
    }
    w.webContents.openDevTools()
    return { open: true }
  })

  wrap('aa:diagnostics:open-devtools', () => {
    const w = getWindow?.()
    if (!w || w.isDestroyed() || !w.webContents) throw new Error('Main window unavailable')
    w.webContents.openDevTools()
    return { open: true }
  })

  wrap('aa:diagnostics:open-log-dir', async () => {
    const dir = diagnostics.ensureLogDir()
    const errMsg = await shell.openPath(dir)
    if (errMsg) throw new Error(errMsg)
    return { opened: true, path: dir }
  })

  wrap('aa:diagnostics:set-verbose', (input) => diagnostics.setVerbose(Boolean(input?.verbose)))
  wrap('aa:diagnostics:clear-logs', () => diagnostics.clearLogs())
  wrap('aa:diagnostics:recent-logs', (input) => diagnostics.getRecentLogs(input))
  wrap('aa:diagnostics:report-error', (input) => diagnostics.reportRendererError(input))
}

module.exports = {
  MAX_LOG_BYTES,
  LOG_CHANNELS,
  sanitizeString,
  sanitizeValue,
  normalizeLevel,
  parseElectronConsoleMessageArgs,
  extractRemoteDebuggingPort,
  createRotatingFileWriter,
  createRotatingPinoDestination,
  createDiagnosticsManager,
  registerDiagnosticsIpc,
}
