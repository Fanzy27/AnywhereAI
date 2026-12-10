/**
 * Client-side error ring buffer & Agent-ready diagnostic report builder.
 * Strictly sanitizes secrets/tokens/query params and never captures chat message bodies.
 */

export interface DesktopLogFileInfo {
  name: string
  path: string
  sizeBytes: number
  updatedAt: string | null
}

export interface DesktopDiagnosticsInfo {
  logDir: string
  files: DesktopLogFileInfo[]
  verbose: boolean
  devToolsOpen: boolean
  platform: string
  arch: string
  appVersion: string
  electronVersion: string
  nodeVersion: string
  remoteDebuggingPort: number | null
}

export interface DesktopRecentLogs {
  logDir: string
  channels: Record<string, string[]>
}

export type DiagnosticsIpcResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message?: string } }

export interface ElectronDiagnosticsBridge {
  getInfo(): Promise<DiagnosticsIpcResult<DesktopDiagnosticsInfo>>
  toggleDevTools(): Promise<DiagnosticsIpcResult<{ open: boolean }>>
  openDevTools(): Promise<DiagnosticsIpcResult<{ open: boolean }>>
  openLogDir(): Promise<DiagnosticsIpcResult<{ opened: boolean; path: string }>>
  setVerbose(verbose: boolean): Promise<DiagnosticsIpcResult<{ verbose: boolean; coreLevel: string }>>
  clearLogs(): Promise<DiagnosticsIpcResult<{ cleared: boolean; files: DesktopLogFileInfo[] }>>
  getRecentLogs(opts?: { maxLines?: number; maxBytesPerChannel?: number }): Promise<DiagnosticsIpcResult<DesktopRecentLogs>>
  reportRendererError(entry: {
    kind?: string
    level?: string
    message?: string
    route?: string
    source?: string
    code?: string
    status?: number
    method?: string
    path?: string
    stack?: string
  }): Promise<DiagnosticsIpcResult<{ accepted: boolean; reason?: string }>>
}

declare global {
  interface Window {
    aaDiagnostics?: ElectronDiagnosticsBridge
  }
}

export type ClientDiagnosticKind = 'error' | 'unhandledrejection' | 'render' | 'api'

export interface ClientDiagnosticEvent {
  ts: string
  kind: ClientDiagnosticKind
  level: 'warn' | 'error'
  message: string
  route?: string
  source?: string
  code?: string
  status?: number
  method?: string
  path?: string
  stack?: string
}

const MAX_CLIENT_EVENTS = 80
const PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const AUTH_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi
const TOKEN_RE = /\b(?:aa-admin|aa-dev|aa-tok|aai|sk-ant|sk-proj|sk|ghp|gho|ghu|ghs|ghr|xox[baprs])-[A-Za-z0-9._-]{8,}\b/g
const GOOGLE_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}\b/g
const QUERY_SECRET_RE = /([?&](?:token|ticket|code|key|secret|password|passphrase|access_token|refresh_token|api_key|apikey|auth)=)[^&#\s"'`]+/gi
const KV_SECRET_RE = /((?:authorization|cookie|set-cookie|password|passphrase|api[_-]?key|access[_-]?token|refresh[_-]?token|device[_-]?token|admin[_-]?token|pairing[_-]?code|client[_-]?secret)["']?\s*[:=]\s*["']?)[^\s"',;}{)\]]+/gi

export function sanitizeDiagnosticText(input: unknown, maxLen = 600): string {
  let s = typeof input === 'string' ? input : String(input ?? '')
  s = s.replace(PEM_RE, '[redacted-private-key]')
  s = s.replace(AUTH_RE, '$1 [redacted]')
  s = s.replace(TOKEN_RE, '[redacted]')
  s = s.replace(GOOGLE_KEY_RE, '[redacted]')
  s = s.replace(QUERY_SECRET_RE, '$1[redacted]')
  s = s.replace(KV_SECRET_RE, '$1[redacted]')
  s = s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s
}

export function sanitizeApiPath(rawPath: string): string {
  const noQuery = String(rawPath || '').split(/[?#]/, 1)[0] || ''
  return sanitizeDiagnosticText(noQuery, 200)
}

export function sanitizeHubUrlForReport(rawUrl: string | null | undefined): string {
  if (!rawUrl) return '(not connected)'
  try {
    const u = new URL(rawUrl)
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`
  } catch {
    return sanitizeDiagnosticText(rawUrl, 120)
  }
}

const buffer: ClientDiagnosticEvent[] = []
const listeners = new Set<() => void>()
let globalInstalled = false

function notify(): void {
  for (const fn of listeners) {
    try { fn() } catch { /* isolate */ }
  }
}

function currentRoute(): string {
  if (typeof window === 'undefined') return ''
  return sanitizeDiagnosticText(window.location?.hash || '#/', 160)
}

function forwardToDesktop(ev: ClientDiagnosticEvent): void {
  try {
    if (typeof window === 'undefined' || !window.aaDiagnostics?.reportRendererError) return
    void window.aaDiagnostics.reportRendererError({
      kind: ev.kind,
      level: ev.level,
      message: ev.message,
      ...(ev.route ? { route: ev.route } : {}),
      ...(ev.source ? { source: ev.source } : {}),
      ...(ev.code ? { code: ev.code } : {}),
      ...(ev.status !== undefined ? { status: ev.status } : {}),
      ...(ev.method ? { method: ev.method } : {}),
      ...(ev.path ? { path: ev.path } : {}),
      ...(ev.stack ? { stack: ev.stack } : {}),
    }).catch(() => undefined)
  } catch { /* best effort */ }
}

export function recordClientDiagnostic(
  input: Omit<ClientDiagnosticEvent, 'ts' | 'route'> & { route?: string; forwardToMain?: boolean },
): ClientDiagnosticEvent {
  const ev: ClientDiagnosticEvent = {
    ts: new Date().toISOString(),
    kind: input.kind,
    level: input.level,
    message: sanitizeDiagnosticText(input.message, 600),
    route: input.route !== undefined ? sanitizeDiagnosticText(input.route, 160) : currentRoute(),
    ...(input.source ? { source: sanitizeDiagnosticText(input.source, 240) } : {}),
    ...(input.code ? { code: sanitizeDiagnosticText(input.code, 80) } : {}),
    ...(typeof input.status === 'number' && Number.isFinite(input.status) ? { status: input.status } : {}),
    ...(input.method ? { method: sanitizeDiagnosticText(input.method, 16) } : {}),
    ...(input.path ? { path: sanitizeApiPath(input.path) } : {}),
    ...(input.stack ? { stack: sanitizeDiagnosticText(input.stack, 1000) } : {}),
  }
  buffer.push(ev)
  if (buffer.length > MAX_CLIENT_EVENTS) buffer.splice(0, buffer.length - MAX_CLIENT_EVENTS)
  notify()
  if (input.forwardToMain !== false) forwardToDesktop(ev)
  return ev
}

export function recordRenderError(error: unknown, componentStack?: string): void {
  const err = error instanceof Error ? error : null
  const msg = err ? `${err.name}: ${err.message}` : String(error ?? 'Unknown render error')
  const combinedStack = [err?.stack, componentStack].filter(Boolean).join('\n--- Component Stack ---\n')
  recordClientDiagnostic({
    kind: 'render',
    level: 'error',
    message: msg,
    ...(combinedStack ? { stack: combinedStack } : {}),
  })
}

export function recordApiError(input: {
  method: string
  path: string
  status?: number
  code?: string
  message: string
}): void {
  if (input.code === 'E_ABORTED') return
  const status = typeof input.status === 'number' ? input.status : 0
  const isSevere =
    status >= 500
    || input.code === 'E_INTERNAL'
    || input.code === 'E_OUTCOME_UNKNOWN'
    || input.code === 'E_NETWORK'
    || input.code === 'E_TIMEOUT'
  recordClientDiagnostic({
    kind: 'api',
    level: isSevere ? 'error' : 'warn',
    method: input.method,
    path: input.path,
    ...(status > 0 ? { status } : {}),
    ...(input.code ? { code: input.code } : {}),
    message: input.message,
    forwardToMain: isSevere,
  })
}

export function installGlobalErrorCollector(): void {
  if (globalInstalled || typeof window === 'undefined') return
  globalInstalled = true

  window.addEventListener('error', (event: ErrorEvent) => {
    const err = event.error instanceof Error ? event.error : null
    const src = event.filename
      ? `${event.filename}${event.lineno ? `:${event.lineno}` : ''}${event.colno ? `:${event.colno}` : ''}`
      : undefined
    recordClientDiagnostic({
      kind: 'error',
      level: 'error',
      message: err ? `${err.name}: ${err.message}` : (event.message || 'Uncaught window error'),
      ...(src ? { source: src } : {}),
      ...(err?.stack ? { stack: err.stack } : {}),
    })
  })

  window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    const reason = event.reason
    const err = reason instanceof Error ? reason : null
    recordClientDiagnostic({
      kind: 'unhandledrejection',
      level: 'error',
      message: err ? `${err.name}: ${err.message}` : String(reason ?? 'Unhandled promise rejection'),
      ...(err?.stack ? { stack: err.stack } : {}),
    })
  })
}

export function getRecentClientErrors(): readonly ClientDiagnosticEvent[] {
  return buffer.slice()
}

export function clearClientErrors(): void {
  if (buffer.length === 0) return
  buffer.length = 0
  notify()
}

export function subscribeClientDiagnostics(cb: () => void): () => void {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

export interface AgentDiagnosticReportInput {
  appVersion: string
  activeWebVersion?: string | null
  usingHotBundle?: boolean
  runtimeLabel: string
  mode?: 'local' | 'remote' | null
  hubUrl?: string | null
  deviceId?: string | null
  route?: string
  desktopInfo?: DesktopDiagnosticsInfo | null
  recentDesktopLogs?: DesktopRecentLogs | null
  clientErrors?: readonly ClientDiagnosticEvent[]
}

export function buildAgentDiagnosticReport(input: AgentDiagnosticReportInput): string {
  const lines: string[] = []
  const now = new Date().toISOString()
  const errors = input.clientErrors ?? getRecentClientErrors()
  const info = input.desktopInfo

  lines.push('# AnywhereAI Diagnostic Report (Sanitized)')
  lines.push('')
  lines.push(`- Generated: ${now}`)
  lines.push(`- App Version: v${input.appVersion}${input.usingHotBundle && input.activeWebVersion ? ` (web hot-bundle v${input.activeWebVersion})` : ''}`)
  lines.push(`- Runtime: ${input.runtimeLabel}`)
  if (input.mode) lines.push(`- Mode: ${input.mode}`)
  if (info) {
    lines.push(`- OS / Arch: ${info.platform} (${info.arch})`)
    if (info.electronVersion) lines.push(`- Electron / Node: ${info.electronVersion} / ${info.nodeVersion}`)
    lines.push(`- Verbose Logging: ${info.verbose ? 'enabled' : 'disabled (warn/error only)'}`)
    if (info.remoteDebuggingPort) lines.push(`- Remote Debugging (CDP): http://127.0.0.1:${info.remoteDebuggingPort}`)
  } else if (typeof navigator !== 'undefined' && navigator.userAgent) {
    lines.push(`- User-Agent: ${sanitizeDiagnosticText(navigator.userAgent, 240)}`)
  }
  lines.push(`- Hub: ${sanitizeHubUrlForReport(input.hubUrl)}`)
  if (input.deviceId) lines.push(`- Device ID: ${sanitizeDiagnosticText(input.deviceId, 120)}`)
  lines.push(`- Route: ${sanitizeDiagnosticText(input.route ?? currentRoute(), 160)}`)

  if (info?.logDir) {
    lines.push('')
    lines.push('## Local Log Files (Agent can read these directly)')
    lines.push(`- Directory: \`${info.logDir}\``)
    for (const f of info.files) {
      lines.push(`- \`${f.name}\` (${f.sizeBytes} bytes${f.updatedAt ? `, updated ${f.updatedAt}` : ', empty'}) — \`${f.path}\``)
    }
  }

  lines.push('')
  lines.push(`## Recent Client / API Errors (${errors.length})`)
  if (errors.length === 0) {
    lines.push('_No client or API errors captured in this session._')
  } else {
    for (const e of errors.slice(-30)) {
      const meta = [
        e.ts,
        e.level.toUpperCase(),
        e.kind,
        e.method && e.path ? `${e.method} ${e.path}` : '',
        e.status ? `HTTP ${e.status}` : '',
        e.code ? `(${e.code})` : '',
        e.route ? `[${e.route}]` : '',
      ].filter(Boolean).join(' ')
      lines.push(`- ${meta}: ${e.message}`)
      if (e.source) lines.push(`  source: ${e.source}`)
      if (e.stack) {
        const firstLines = e.stack.split('\n').slice(0, 6).join('\n  ')
        lines.push(`  stack: ${firstLines}`)
      }
    }
  }

  if (input.recentDesktopLogs?.channels) {
    for (const [channel, entries] of Object.entries(input.recentDesktopLogs.channels)) {
      if (!Array.isArray(entries) || entries.length === 0) continue
      lines.push('')
      lines.push(`## Recent ${channel}.log Tail (${entries.length} lines)`)
      lines.push('```jsonl')
      for (const row of entries.slice(-25)) lines.push(sanitizeDiagnosticText(row, 1000))
      lines.push('```')
    }
  }

  return lines.join('\n') + '\n'
}
