/**
 * Declarative CLI specifications, unified unknown-flag matching, shared config merge helpers,
 * and bounded structured runtime diagnostics for multi-version CLI adaptation.
 *
 * Single source of truth for built-in structured CLIs (`claude`, `codex`) so version floors,
 * install/upgrade hints, version-probe flags, and diagnostic snapshots never drift across
 * `node/`, `agent-host-scanner.ts`, `ssh-transport.ts`, and `desktop/src/setup.cjs`.
 */
import { redact, REDACTED, type CliDiagnostic, type CliProbeStatus } from '@anywhereai/protocol'

export type StructuredCliId = 'claude' | 'codex'

export interface StructuredCliSpec {
  readonly id: StructuredCliId
  readonly name: string
  readonly commands: readonly string[]
  readonly versionArgs: readonly string[]
  /** Hard minimum supported CLI version(s) when enforced / flagged as `too_old`. */
  readonly minimumVersions?: readonly string[] | undefined
  /** Advisory recommended version floor (`compatStatus: 'outdated'` below this). */
  readonly outdatedBelow?: string | undefined
  /** Actionable upgrade command shown in warnings, errors, and UI badges. */
  readonly installHint: string
  readonly loginHint: string
  readonly loginCommand: string
  readonly resumeCommand: string
  /** Feature-specific minimum version gates (single source of truth). */
  readonly featureFloors: Readonly<Record<string, string>>
}

export const STRUCTURED_CLI_SPECS: Readonly<Record<StructuredCliId, StructuredCliSpec>> = {
  claude: {
    id: 'claude',
    name: 'Claude Code',
    commands: ['claude'],
    versionArgs: ['--version'],
    outdatedBelow: '2.0.0',
    installHint: 'npm install -g @anthropic-ai/claude-code',
    loginHint: 'Run claude in terminal to sign in',
    loginCommand: 'claude',
    resumeCommand: 'claude --resume {{sessionId}}',
    featureFloors: {
      settingSources: '2.0.0',
      allowDangerouslySkipPermissions: '2.0.0',
      pluginDir: '2.0.25',
      dontAskAndTools: '2.0.43',
      noSessionPersistence: '2.0.63',
      effortFlag: '2.1.38',
      applyFlagSettings: '2.1.50',
      thinkingDisplay: '2.1.94',
      contextUsageSummary: '2.1.100',
      compactionSteerNext: '2.1.139',
    },
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    commands: ['codex'],
    versionArgs: ['--version'],
    minimumVersions: ['0.136.0'],
    installHint: 'npm install -g @openai/codex',
    loginHint: 'Run codex login in terminal',
    loginCommand: 'codex login',
    resumeCommand: 'codex resume {{sessionId}}',
    featureFloors: {
      threadMcpConfig: '0.100.0',
      appServer: '0.136.0',
      threadUnloadDelay: '0.154.0',
    },
  },
}

export function getStructuredCliSpec(id: string): StructuredCliSpec | undefined {
  const norm = id.trim().toLowerCase()
  if (norm === 'claude' || norm.startsWith('claude-')) return STRUCTURED_CLI_SPECS.claude
  if (norm === 'codex' || norm.startsWith('codex-')) return STRUCTURED_CLI_SPECS.codex
  return undefined
}

const EXPLICIT_VERSION_ARG_RE = /^(?:--version|-v|-V|version)$/

/**
 * Assemble argv for `--version` probing without double-appending `'--version'`.
 * - If `versionArgs` is empty -> `[...prefixArgs, '--version']`
 * - If `versionArgs` already contains an explicit version flag/subcommand (`--version`, `-V`, `-v`, `version`)
 *   -> `[...prefixArgs, ...versionArgs]`
 * - Otherwise treats `versionArgs` as a subcommand prefix (e.g. `['acp']`) and appends `'--version'`.
 */
export function buildVersionProbeArgs(
  versionArgs?: readonly string[],
  prefixArgs?: readonly string[],
): string[] {
  const prefix = prefixArgs && prefixArgs.length > 0 ? [...prefixArgs] : []
  if (!versionArgs || versionArgs.length === 0) return [...prefix, '--version']
  const hasExplicitVersion = versionArgs.some((a) => EXPLICIT_VERSION_ARG_RE.test(a))
  return hasExplicitVersion ? [...prefix, ...versionArgs] : [...prefix, ...versionArgs, '--version']
}

/**
 * Unified unknown-flag / unrecognized-option regex shared across Claude, Codex, ACP, Node, and Desktop.
 * Matches Clap (`unexpected argument '--foo'`), Commander (`unknown option '--foo'`), GNU getopt
 * (`unrecognized option '--foo'`), Go flag (`flag provided but not defined: -foo`), and generic CLI stderr.
 */
export const UNKNOWN_CLI_FLAG_RE =
  /(?:unknown|unrecognized|unexpected|invalid)\s+(?:option|flag|argument|parameter)\s*:?\s*['"`]?(--?[a-zA-Z][a-zA-Z0-9_-]*)['"`]?|flag provided but not defined:\s*['"`]?(--?[a-zA-Z][a-zA-Z0-9_-]*)['"`]?|no such option:\s*['"`]?(--?[a-zA-Z][a-zA-Z0-9_-]*)['"`]?/i

/** Extract the rejected CLI flag name (e.g. `--effort`, `--no-session-persistence`) from stderr, if present. */
export function extractRejectedCliFlag(text: string): string | undefined {
  const m = UNKNOWN_CLI_FLAG_RE.exec(text)
  if (!m) return undefined
  const raw = m[1] ?? m[2] ?? m[3]
  if (!raw) return undefined
  return raw.startsWith('--') ? raw : raw.startsWith('-') && raw.length > 2 ? `--${raw.slice(1)}` : raw
}

/** Shared JSON deep-merge for `OPENCODE_CONFIG_CONTENT` (override wins over base; preserves nested objects). */
function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function deepMergeJsonObjects(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(override)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
    if (isPlainRecord(v) && isPlainRecord(out[k])) {
      out[k] = deepMergeJsonObjects(out[k] as Record<string, unknown>, v)
    } else {
      out[k] = v
    }
  }
  return out
}

/**
 * Merge two `OPENCODE_CONFIG_CONTENT` JSON strings.
 * - `mode: 'override'` (default): `incoming` keys take precedence over `base` keys (profile/patch layering).
 * - `mode: 'preserve-existing'`: `base` (user-provided env) takes precedence over `incoming` (adapter defaults).
 */
export function mergeOpenCodeConfigJson(
  baseJson: string | undefined,
  incomingJson: string,
  opts?: { mode?: 'override' | 'preserve-existing' },
): string {
  const baseTrimmed = (baseJson ?? '').trim()
  const incTrimmed = incomingJson.trim()
  if (!baseTrimmed) return incomingJson
  if (!incTrimmed) return baseJson ?? ''
  let baseObj: unknown
  let incObj: unknown
  try {
    baseObj = JSON.parse(baseTrimmed)
    incObj = JSON.parse(incTrimmed)
  } catch {
    return opts?.mode === 'preserve-existing' ? (baseJson ?? incomingJson) : incomingJson
  }
  if (!isPlainRecord(baseObj) || !isPlainRecord(incObj)) {
    return opts?.mode === 'preserve-existing' ? (baseJson ?? incomingJson) : incomingJson
  }
  const merged = opts?.mode === 'preserve-existing'
    ? deepMergeJsonObjects(incObj, baseObj)
    : deepMergeJsonObjects(baseObj, incObj)
  return JSON.stringify(merged)
}

/**
 * Bounded, deduplicated runtime diagnostic collector per adapter/agent.
 * Replaces silent catch blocks and opaque private capability maps with structured, non-secret
 * telemetry surfaced via `AgentDecl.engine.diagnostics` and optional logger sinks.
 */
const MAX_CLI_DIAGNOSTICS = 16
const MAX_DIAG_DETAIL_KEYS = 8
const MAX_DIAG_DETAIL_STR_LEN = 200
const MAX_DIAG_DETAIL_ARRAY_LEN = 8

const EXTRA_DIAGNOSTIC_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\b((?:https?|wss?|ftp|ssh):\/\/[^/\s:@]+):([^/\s@]+)@/gi,
  /\b(?:tok|aa)_[A-Za-z0-9._-]{8,}/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|bot[_-]?token|device[_-]?token|token|secret|password|passwd|authorization|cookie|private[_-]?key)\s*([:=])\s*(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s'",;}{)\]]{4,})/gi,
]

/** Scrub control chars and credential/token patterns from any diagnostic string before persistence/UI display. */
export function redactDiagnosticText(raw: string, maxLen = 300): string {
  let out = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  if (!out) return ''
  const protocolScrubbed = redact(out)
  if (typeof protocolScrubbed === 'string') out = protocolScrubbed
  for (const re of EXTRA_DIAGNOSTIC_SECRET_PATTERNS) {
    out = out.replace(re, (match, g1?: string, g2?: string) => {
      if (match.includes('://') && g1 && g2) return `${g1}:${REDACTED}@`
      if (g1 && (g2 === '=' || g2 === ':')) return `${g1}${g2}${REDACTED}`
      return REDACTED
    })
  }
  return out.slice(0, maxLen)
}

export function sanitizeCliDiagnosticDetailValue(val: unknown, depth = 0): unknown {
  if (val === null) return null
  if (typeof val === 'boolean') return val
  if (typeof val === 'number') return Number.isFinite(val) ? val : undefined
  if (typeof val === 'string') return redactDiagnosticText(val, MAX_DIAG_DETAIL_STR_LEN)
  if (depth >= 2) return undefined
  if (Array.isArray(val)) {
    const arr: unknown[] = []
    for (const item of val) {
      if (arr.length >= MAX_DIAG_DETAIL_ARRAY_LEN) break
      const clean = sanitizeCliDiagnosticDetailValue(item, depth + 1)
      if (clean !== undefined) arr.push(clean)
    }
    return arr
  }
  if (typeof val === 'object') {
    const redactedObj = redact(val)
    if (!redactedObj || typeof redactedObj !== 'object' || Array.isArray(redactedObj)) return undefined
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [k, v] of Object.entries(redactedObj as Record<string, unknown>)) {
      if (count >= MAX_DIAG_DETAIL_KEYS) break
      const cleanKey = k.replace(/[\u0000-\u001f\u007f]+/g, '').trim().slice(0, 64)
      if (!cleanKey || cleanKey === '__proto__' || cleanKey === 'constructor' || cleanKey === 'prototype') continue
      const cleanVal = sanitizeCliDiagnosticDetailValue(v, depth + 1)
      if (cleanVal !== undefined) {
        out[cleanKey] = cleanVal
        count++
      }
    }
    return out
  }
  return undefined
}

export function sanitizeCliDiagnosticDetail(
  detail: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return undefined
  const clean = sanitizeCliDiagnosticDetailValue(detail, 0)
  if (!clean || typeof clean !== 'object' || Array.isArray(clean)) return undefined
  return Object.keys(clean as Record<string, unknown>).length > 0
    ? (clean as Record<string, unknown>)
    : undefined
}

export function sanitizeCliDiagnostic(diag: CliDiagnostic): CliDiagnostic | undefined {
  const code = diag.code.replace(/[\u0000-\u001f\u007f]+/g, '').trim().slice(0, 80)
  if (!code) return undefined
  const level = diag.level === 'error' || diag.level === 'warn' || diag.level === 'info' ? diag.level : 'warn'
  const message = redactDiagnosticText(String(diag.message ?? ''), 300) || code
  const at = typeof diag.at === 'number' && Number.isFinite(diag.at) && diag.at >= 0 && diag.at <= Number.MAX_SAFE_INTEGER
    ? Math.floor(diag.at)
    : undefined
  const detail = sanitizeCliDiagnosticDetail(diag.detail as Record<string, unknown> | undefined)
  return {
    code,
    level,
    message,
    ...(at !== undefined ? { at } : {}),
    ...(detail ? { detail: detail as CliDiagnostic['detail'] } : {}),
  }
}

export function sanitizeCliDiagnostics(
  diags: readonly CliDiagnostic[] | undefined,
  maxItems = MAX_CLI_DIAGNOSTICS,
): CliDiagnostic[] | undefined {
  if (!Array.isArray(diags) || diags.length === 0) return undefined
  const byCode = new Map<string, CliDiagnostic>()
  for (const d of diags) {
    if (!d || typeof d !== 'object') continue
    const clean = sanitizeCliDiagnostic(d)
    if (!clean) continue
    byCode.delete(clean.code)
    byCode.set(clean.code, clean)
  }
  const out = [...byCode.values()].slice(-maxItems)
  return out.length > 0 ? out : undefined
}

/** Build a non-secret structured diagnostic when a CLI binary exists on disk but version probing failed. */
export function buildProbeFailureDiagnostics(
  label: string,
  probeStatus: CliProbeStatus | undefined,
  exitCode?: number | null,
): CliDiagnostic[] | undefined {
  if (!probeStatus || probeStatus === 'ok' || probeStatus === 'missing') return undefined
  const cleanLabel = redactDiagnosticText(label, 80) || 'CLI'
  const codeMap: Record<string, string> = {
    timeout: 'cli_probe_timeout',
    refused: 'cli_probe_refused',
    cwd_access_denied: 'cli_probe_cwd_denied',
    output_limit: 'cli_probe_output_limit',
    unprobed: 'cli_probe_unprobed',
  }
  const msgMap: Record<string, string> = {
    timeout: `${cleanLabel} --version timed out before returning a version`,
    refused: `${cleanLabel} --version exited with a non-zero status${exitCode != null ? ` (exit ${exitCode})` : ''}`,
    cwd_access_denied: `${cleanLabel} --version could not access the working directory`,
    output_limit: `${cleanLabel} --version exceeded the probe output size limit`,
    unprobed: `${cleanLabel} binary was found but its version could not be probed`,
  }
  return [{
    code: codeMap[probeStatus] ?? 'cli_probe_failed',
    level: 'warn',
    message: msgMap[probeStatus] ?? `${cleanLabel} version probe failed (${probeStatus})`,
    at: Date.now(),
    detail: {
      probeStatus,
      ...(exitCode != null ? { exitCode } : {}),
    },
  }]
}

export class CliDiagnosticsCollector {
  private readonly entries = new Map<string, CliDiagnostic>()
  private readonly onRecord: ((diag: CliDiagnostic) => void) | undefined

  constructor(opts?: { onRecord?: (diag: CliDiagnostic) => void }) {
    this.onRecord = opts?.onRecord
  }

  record(
    code: string,
    level: CliDiagnostic['level'],
    message: string,
    detail?: CliDiagnostic['detail'],
  ): void {
    const cleanCode = code.replace(/[\u0000-\u001f\u007f]+/g, '').trim().slice(0, 80)
    if (!cleanCode) return
    const cleanMsg = redactDiagnosticText(message, 300)
    const cleanDetail = sanitizeCliDiagnosticDetail(detail as Record<string, unknown> | undefined)
    const entry: CliDiagnostic = {
      code: cleanCode,
      level,
      message: cleanMsg || cleanCode,
      at: Date.now(),
      ...(cleanDetail ? { detail: cleanDetail as CliDiagnostic['detail'] } : {}),
    }
    if (this.entries.has(cleanCode)) {
      this.entries.delete(cleanCode)
    } else if (this.entries.size >= MAX_CLI_DIAGNOSTICS) {
      const oldest = this.entries.keys().next()
      if (!oldest.done) this.entries.delete(oldest.value)
    }
    this.entries.set(cleanCode, entry)
    try { this.onRecord?.(entry) } catch { /* ignore */ }
  }

  delete(code: string): boolean {
    return this.entries.delete(code)
  }

  clear(): void {
    this.entries.clear()
  }

  snapshot(): CliDiagnostic[] {
    return [...this.entries.values()]
  }

  get size(): number {
    return this.entries.size
  }
}
