/**
 * Unified CLI version parsing, BigInt executable fingerprinting, shim classification,
 * concurrency-bounded cached version probing, multi-release-line minimum version evaluation,
 * and PATH namesake disambiguation.
 *
 * Adapted from Orca's multi-version CLI compatibility architecture (`src/main/agent-launch/preflight/`,
 * `src/main/filesystem/file-stat-signature.ts`, `src/main/native-chat/agent-model-catalog/`,
 * `src/main/acp/launch/{acp-minimum-versions,acp-launch-namesakes}.ts`, and
 * `src/main/codex/structured/launch/codex-cli-freshness-probes.ts`) — stablyai/orca, MIT,
 * Copyright (c) 2026 Lovecast Inc.
 */
import { createHash } from 'node:crypto'
import { accessSync, constants as fsConstants, existsSync, openSync, readSync, closeSync, realpathSync, statSync, type BigIntStats } from 'node:fs'
import { open, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { ProtocolError, type CliCompatStatus } from '@anywhereai/protocol'
import { cleanEnv, getSearchDirs, probeVersion, stripAnsiAndCr, type ProbeVersionResult } from './env.ts'
import { compareCliVersions, parseCliVersion } from './agent-profiles.ts'
import { buildVersionProbeArgs } from './cli-specs.ts'
import type { CliCompatibilityInfo, RemoteSpawnTransport } from './types.ts'

/** Multi-release-line ascending version floors (e.g. `['1.18.31', '2.0.14']`) or a family selector function. */
export type AgentCliMinimumVersionPolicy = readonly string[] | ((version: string) => string | null)

export interface ExecutableFingerprint {
  readonly path: string
  readonly realPath: string
  /** `realPath|dev:ino:size:mtimeNs:ctimeNs[|target=...][|pkg=...]` */
  readonly stamp: string
  /** True when the binary looks like a dynamic version-manager shim (`mise`, `asdf`, `volta`, etc.). */
  readonly dynamicShim: boolean
}

export interface CachedCliVersionProbeResult {
  readonly ok: boolean
  readonly status: ProbeVersionResult['status']
  /** Sanitized raw version line (<= 200 chars), only set when `ok === true`. */
  readonly rawVersion?: string | undefined
  /** Canonical extracted version token (e.g. `"2.1.141"`, `"2026.10.22"`), when parseable. */
  readonly parsedVersion?: string | undefined
  /** Executable fingerprint observed during probing (when local file is stat-able). */
  readonly fingerprint?: ExecutableFingerprint | undefined
  readonly exitCode?: number | null | undefined
  readonly rawOutput?: string | undefined
}

// ── ANSI / text sanitization & specialized CLI version parsers ──────────────────────────────────────────────────

export function stripAnsiForVersion(text: string): string {
  return stripAnsiAndCr(text)
}

/** Clamp and strip control characters / ANSI escapes so `AgentDecl.engine.version` never fails schema validation. */
export function sanitizeEngineVersion(raw: string | undefined, maxLen = 200): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  const clean = stripAnsiForVersion(raw)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return undefined
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean
}

const WARNING_LINE_RE = /^(?:\(node:\d+\)|node:internal|warning:|deprecationwarning|experimentalwarning|update available|new version available|checking for updates|hint:|tip:)/i
// Strict 3-part SemVer boundary regex (adapted from Orca's `parseCliVersion`):
// allows `<name>-<version>` ("codex-0.171.0", "claude-code-2.1.50") and trailing sentence punctuation
// ("Copilot CLI 1.0.109.") while rejecting ISO dates ("2026-04-01"), negative floats, and 4-part dotted numbers ("1.2.3.4").
const STRICT_SEMVER_RE = /(?<![\w.]|(?<![A-Za-z][A-Za-z0-9]{0,32})-)v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![\w%+-]|\.\w)/
const TWO_PART_VER_RE = /(?<![\w.]|(?<![A-Za-z][A-Za-z0-9]{0,32})-)v?(\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![\w%+-]|\.\w)/

/**
 * Extract the canonical version token from arbitrary multi-line CLI `--version` output,
 * stripping ANSI codes and skipping Node/update warning banners before falling back.
 */
export function extractStrictSemver(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  const clean = stripAnsiForVersion(raw)
  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (lines.length === 0) return undefined

  const nonWarning = lines.filter((l) => !WARNING_LINE_RE.test(l))
  const searchOrder = nonWarning.length > 0 ? [nonWarning, lines] : [lines]
  for (const pool of searchOrder) {
    for (const line of pool) {
      const m = STRICT_SEMVER_RE.exec(line)
      if (m?.[1]) return m[1]
    }
  }
  for (const pool of searchOrder) {
    for (const line of pool) {
      const m = TWO_PART_VER_RE.exec(line)
      if (m?.[1]) return m[1]
    }
  }
  return undefined
}

const CLAUDE_CODE_VERSION_RE = /(?<![\w.-])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)[ \t]+\(Claude Code\)/i
const KNOWN_WRAPPER_COMMANDS = new Set(['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'bun', 'bunx', 'op', 'mise', 'asdf', 'volta', 'env', 'node', 'sh', 'bash', 'zsh', 'cmd', 'pwsh', 'powershell'])
const WRAPPER_BANNER_LINE_RE = /^(?:npm|npx|pnpm|yarn|bun|1password|op-cli|mise|asdf|volta)\b/i

/**
 * Wrapper-safe Claude CLI version parser (adapted from Orca's `parseClaudeCliVersionOutput`).
 * Prefers `x.y.z (Claude Code)` so launchers like `npx` or `op` answering with their own `--version`
 * never masquerade as Claude Code's version, while still accepting custom-named Claude binaries (e.g. `cc`).
 */
export function parseClaudeCliVersion(raw: string | undefined, opts?: { command?: string }): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  const clean = stripAnsiForVersion(raw)
  const tagged = CLAUDE_CODE_VERSION_RE.exec(clean)
  if (tagged?.[1]) return tagged[1]
  const cmdBase = opts?.command ? basename(opts.command).toLowerCase().replace(/\.(exe|cmd|bat|sh)$/i, '') : ''
  // Only refuse untagged output when the command is a known generic wrapper/launcher (e.g. `npx`, `op`, `mise`),
  // not a user-configured custom Claude binary name (e.g. `cc`, `anthropic-cli`).
  if (cmdBase && KNOWN_WRAPPER_COMMANDS.has(cmdBase)) return undefined
  const nonWarningLines = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !WARNING_LINE_RE.test(l))
  if (nonWarningLines.length > 0 && nonWarningLines.every((l) => WRAPPER_BANNER_LINE_RE.test(l))) return undefined
  return extractStrictSemver(clean)
}

/**
 * Codex CLI version parser (adapted from Orca's `parseCodexCliVersion`).
 * Prefers `codex` / `codex-cli` version lines (requiring a version token immediately after `codex`)
 * and requires agreement across multiple matching lines.
 */
export function parseCodexCliVersion(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  const lines = stripAnsiForVersion(raw)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const codexLines = lines.filter((l) => /^codex(?:-cli)?(?:\s+|-)v?\d+\.\d+/i.test(l))
  if (codexLines.length > 0) {
    const found = new Set<string>()
    for (const line of codexLines) {
      const v = extractStrictSemver(line)
      if (v) found.add(v)
    }
    if (found.size === 1) return [...found][0]
    if (found.size > 1) return undefined
  }
  return extractStrictSemver(raw)
}

/** Extract Codex CLI version from `initialize` response `userAgent` (e.g. `"codex/0.171.0 (macOS)"`). */
export function parseCodexInitializeVersion(initResult: unknown): string | undefined {
  if (!initResult || typeof initResult !== 'object' || Array.isArray(initResult)) return undefined
  const ua = (initResult as Record<string, unknown>)['userAgent']
  if (typeof ua !== 'string' || !ua.trim()) return undefined
  const token = /^[^\s/]+\/([^\s()]+)/.exec(ua.trim())?.[1]?.replace(/^v/i, '')
  if (!token) return undefined
  return extractStrictSemver(token)
}

/** Antigravity (`agy`) CLI version parser (adapted from Orca's `parseAntigravityCliVersion`). */
export function parseAntigravityCliVersion(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  const clean = stripAnsiForVersion(raw)
  const agyRe = /^[ \t]*agy[ \t]+v?(\d\S*)(?:[ \t]+.*)?$/gim
  const found = new Set<string>()
  let m: RegExpExecArray | null
  while ((m = agyRe.exec(clean)) !== null) {
    const extracted = extractStrictSemver(m[1])
    if (extracted) found.add(extracted)
  }
  if (found.size === 1) return [...found][0]
  if (found.size > 1) return undefined
  return extractStrictSemver(clean)
}

/** Legacy Cursor builds use `YYYY.MM.DD[-<commitHash>]` calendar versions; unified builds use `2.x+` semver. */
export function isUnifiedCursorVersion(version: string): boolean {
  const parsed = parseCliVersion(version)
  if (!parsed) return false
  return parsed.major >= 2 && parsed.major < 2000
}

/** Dual release-line floor for Cursor Agent (`2.0.13` for SemVer < 2000, `2026.10.21` for CalVer >= 2000). */
export function cursorMinimumVersion(version: string): string {
  const parsed = parseCliVersion(version)
  if (parsed && parsed.major < 2000) return '2.0.13'
  return '2026.10.21'
}

/**
 * Normalize Cursor CLI versions so legacy calendar builds carrying a hex commit hash suffix
 * (e.g. `2026.10.22-a1b2c3d4`) compare cleanly against `2026.10.22` without SemVer prerelease demotion,
 * while preserving genuine prereleases like `2026.12.01-beta.2`.
 */
export function normalizeCursorCliVersion(raw: string | undefined): string | undefined {
  const v = extractStrictSemver(raw)
  if (!v) return undefined
  const calverHash = /^(\d{4}\.\d{1,2}\.\d{1,2})-(?:[0-9a-f]{6,40}|g[0-9a-f]{6,40})$/i.exec(v)
  if (calverHash?.[1]) return calverHash[1]
  return v
}

/** Dispatch to the agent-specific version parser when available, otherwise extract strict SemVer. */
export function parseAgentCliVersion(
  agentId: string,
  raw: string | undefined,
  opts?: { command?: string; customParser?: (raw: string) => string | undefined },
): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  if (opts?.customParser) {
    const custom = opts.customParser(raw)
    if (custom) return custom
  }
  const base = agentId.trim().toLowerCase()
  if (base === 'claude' || base.startsWith('claude-')) return parseClaudeCliVersion(raw, opts)
  if (base === 'codex' || base.startsWith('codex-')) return parseCodexCliVersion(raw)
  if (base === 'antigravity' || base.startsWith('antigravity-') || base === 'agy') return parseAntigravityCliVersion(raw)
  if (base === 'cursor' || base.startsWith('cursor-')) return normalizeCursorCliVersion(raw)
  return extractStrictSemver(raw)
}

// ── Multi-release-line minimum version & compatibility evaluation ───────────────────────────────────────────────

export interface EvaluateCliVersionCompatOptions {
  readonly agentId: string
  readonly agentName?: string | undefined
  readonly command?: string | undefined
  readonly customParser?: ((raw: string) => string | undefined) | undefined
  readonly minimumVersions?: AgentCliMinimumVersionPolicy | undefined
  readonly outdatedBelow?: string | undefined
  readonly ignoreMinimumVersion?: boolean | undefined
  readonly installHint?: string | undefined
}

/**
 * Ascending floor arrays select the last floor whose major <= installed major (or first floor for older majors),
 * enabling simultaneous support for parallel major release lines (e.g. OpenCode `['1.18.31', '2.0.14']`).
 */
export function selectMinimumVersion(
  version: string,
  policy: AgentCliMinimumVersionPolicy,
): string | null {
  if (typeof policy === 'function') return policy(version)
  if (policy.length === 0) return null
  const sorted = [...policy]
    .map((floor) => ({ floor, parsed: parseCliVersion(floor) }))
    .filter((entry): entry is { floor: string; parsed: NonNullable<ReturnType<typeof parseCliVersion>> } => entry.parsed !== undefined)
    .sort((a, b) => a.parsed.major - b.parsed.major || compareCliVersions(a.parsed, b.parsed))
  if (sorted.length === 0) return policy[0] ?? null
  const parsed = parseCliVersion(version)
  if (!parsed) return sorted[0]!.floor
  let chosen: string | undefined
  for (const entry of sorted) {
    if (entry.parsed.major <= parsed.major) chosen = entry.floor
  }
  return chosen ?? sorted[0]!.floor
}

/**
 * Fail-closed version threshold check for opt-in CLI flags / protocol features:
 * returns `false` whenever `current` is missing or unparseable.
 */
export function hasReachedCliVersion(current: string | undefined, floor: string): boolean {
  const cur = parseCliVersion(current)
  const target = parseCliVersion(floor)
  if (!cur || !target) return false
  return compareCliVersions(cur, target) >= 0
}

/**
 * Evaluate installed CLI version against hard minimum floors and optional soft `outdatedBelow` advisory floors.
 * Follows Orca's fail-open/fail-closed policy:
 *  - Unparseable/unknown version → `status: 'unknown'` (permits launch).
 *  - Below hard `minimumVersions` → `status: 'too_old'` (unless `ignoreMinimumVersion: true`, which downgrades to `'outdated'`).
 *  - Below soft `outdatedBelow` → `status: 'outdated'` (permits launch with actionable warning).
 *  - Otherwise → `status: 'supported'`.
 */
export function evaluateCliVersionCompat(
  rawVersion: string | undefined,
  opts: EvaluateCliVersionCompatOptions,
): CliCompatibilityInfo {
  const parsedStr = parseAgentCliVersion(opts.agentId, rawVersion, {
    ...(opts.command ? { command: opts.command } : {}),
    ...(opts.customParser ? { customParser: opts.customParser } : {}),
  })
  const parsed = parsedStr ? parseCliVersion(parsedStr) : undefined
  if (!parsed || !parsedStr) {
    return {
      status: 'unknown',
    }
  }

  const label = opts.agentName || opts.agentId
  if (opts.minimumVersions) {
    const minStr = selectMinimumVersion(parsedStr, opts.minimumVersions)
    const minParsed = minStr ? parseCliVersion(minStr) : undefined
    if (minStr && minParsed && compareCliVersions(parsed, minParsed) < 0) {
      const status: CliCompatStatus = opts.ignoreMinimumVersion ? 'outdated' : 'too_old'
      const hint = opts.installHint ? ` (${opts.installHint})` : ''
      return {
        status,
        installedVersion: parsedStr,
        minimumVersion: minStr,
        warning: `${label} CLI ${parsedStr} is older than minimum supported version ${minStr}${hint}`,
        ...(opts.installHint ? { upgradeHint: opts.installHint } : {}),
      }
    }
    if (minStr) {
      if (opts.outdatedBelow) {
        const recParsed = parseCliVersion(opts.outdatedBelow)
        if (recParsed && compareCliVersions(parsed, recParsed) < 0) {
          const hint = opts.installHint ? ` (${opts.installHint})` : ''
          return {
            status: 'outdated',
            installedVersion: parsedStr,
            minimumVersion: minStr,
            warning: `${label} CLI ${parsedStr} is older than recommended version ${opts.outdatedBelow}${hint}`,
            ...(opts.installHint ? { upgradeHint: opts.installHint } : {}),
          }
        }
      }
      return {
        status: 'supported',
        installedVersion: parsedStr,
        minimumVersion: minStr,
      }
    }
  }

  if (opts.outdatedBelow) {
    const recParsed = parseCliVersion(opts.outdatedBelow)
    if (recParsed && compareCliVersions(parsed, recParsed) < 0) {
      const hint = opts.installHint ? ` (${opts.installHint})` : ''
      return {
        status: 'outdated',
        installedVersion: parsedStr,
        warning: `${label} CLI ${parsedStr} is older than recommended version ${opts.outdatedBelow}${hint}`,
        ...(opts.installHint ? { upgradeHint: opts.installHint } : {}),
      }
    }
  }

  return {
    status: 'supported',
    installedVersion: parsedStr,
  }
}

/** Build a typed `ProtocolError('E_CLI_VERSION_UNSUPPORTED', ...)` for hard minimum-version refusals. */
export function makeCliTooOldError(
  agentId: string,
  compat: CliCompatibilityInfo,
  agentName?: string,
): ProtocolError {
  const label = agentName || agentId
  const message = compat.warning
    ?? `${label} CLI ${compat.installedVersion ?? '(unknown)'} is older than minimum supported version ${compat.minimumVersion ?? '(unknown)'}`
  return new ProtocolError('E_CLI_VERSION_UNSUPPORTED', message, {
    agent: agentId,
    ...(compat.installedVersion ? { installedVersion: compat.installedVersion } : {}),
    ...(compat.minimumVersion ? { minimumVersion: compat.minimumVersion } : {}),
    ...(compat.upgradeHint ? { upgradeHint: compat.upgradeHint } : {}),
  })
}

// ── BigInt executable fingerprinting, wrapper/package stamping & shim detection ─────────────────────────────────

const MAX_WRAPPER_INSPECT_BYTES = 16_384
const MAX_CONFIG_HASH_BYTES = 1_048_576
const DYNAMIC_SHIM_RE = /(?:^|\/)(?:\.?(?:mise|rtx|asdf|proto|pyenv|rbenv|nodenv|scoop|vfox)\/shims|\.?(?:volta|pixi)\/bin|volta-shim(?:\.exe)?|proto-shim(?:\.exe)?|\.?fnm\/(?:aliases|current)|fnm_multishells|aquaproj-aqua\/bin|aqua-proxy(?:\.exe)?)(?:\/|$)/i

const WRAPPER_RUNTIME_BASENAMES = new Set([
  'node', 'node.exe', 'nodejs', 'nodejs.exe',
  'bun', 'bun.exe', 'deno', 'deno.exe',
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe',
  'cmd', 'cmd.exe', 'env', 'sh', 'bash', 'zsh', 'dash',
  'python', 'python3', 'ruby',
])

export function formatBigIntStat(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
}

export function isDynamicShimPath(binPath: string, resolvedPath?: string): boolean {
  const normBin = binPath.replace(/\\/g, '/')
  if (DYNAMIC_SHIM_RE.test(normBin)) return true
  if (resolvedPath) {
    const normResolved = resolvedPath.replace(/\\/g, '/')
    if (DYNAMIC_SHIM_RE.test(normResolved)) return true
  }
  return false
}

function isWrapperRuntimeToken(token: string): boolean {
  const trimmed = token.trim()
  if (!trimmed || trimmed.startsWith('-')) return true
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(trimmed)) return true
  if (/^(?:\$[A-Za-z0-9_@*#?!]+|\$\{[A-Za-z0-9_@*#?!]+\}|%[^%]+%)$/.test(trimmed)) return true
  const base = trimmed.split(/[\\/]+/).pop()?.toLowerCase() ?? ''
  return WRAPPER_RUNTIME_BASENAMES.has(base)
}

function tokenizeShellCommand(cmd: string): string[] {
  const tokens: string[] = []
  let i = 0
  const len = cmd.length
  while (i < len) {
    while (i < len && (cmd[i] === ' ' || cmd[i] === '\t')) i++
    if (i >= len) break
    const ch = cmd[i]!
    if (ch === '#' || ch === ';' || ch === '|' || ch === '&') break
    let tok = ''
    let inSingle = false
    let inDouble = false
    let parenDepth = 0
    while (i < len) {
      const c = cmd[i]!
      if (!inSingle && !inDouble && parenDepth === 0 && (c === ' ' || c === '\t' || c === ';' || c === '|' || c === '&')) {
        break
      }
      if (inSingle) {
        if (c === "'") { inSingle = false; i++; continue }
        tok += c; i++; continue
      }
      if (c === '\\' && i + 1 < len) {
        tok += cmd[i + 1]!; i += 2; continue
      }
      if (c === '$' && cmd[i + 1] === '(') {
        parenDepth++
        tok += '$('; i += 2; continue
      }
      if (parenDepth > 0) {
        if (c === ')') parenDepth--
        tok += c; i++; continue
      }
      if (inDouble) {
        if (c === '"') { inDouble = false; i++; continue }
        tok += c; i++; continue
      }
      if (c === "'") { inSingle = true; i++; continue }
      if (c === '"') { inDouble = true; i++; continue }
      tok += c; i++
    }
    if (tok) tokens.push(tok)
  }
  return tokens
}

function resolveShellWrapperPath(rawToken: string, baseDir: string): string | undefined {
  const relVarMatch = /^(?:\$basedir|\$\{basedir\}|\$\(\s*dirname\s+["']?\$0["']?\s*\)|`\s*dirname\s+["']?\$0["']?\s*`|\$\{0%\/\*\})\/+(.+)$/.exec(rawToken)
  if (relVarMatch?.[1]) {
    if (/[$`%]/.test(relVarMatch[1])) return undefined
    return resolve(baseDir, relVarMatch[1])
  }
  if (rawToken.startsWith('./') || rawToken.startsWith('../')) {
    if (/[$`%]/.test(rawToken)) return undefined
    return resolve(baseDir, rawToken)
  }
  if (isAbsolute(rawToken) && !/[$`%]/.test(rawToken)) {
    return rawToken
  }
  return undefined
}

function extractWrapperTargetCandidates(text: string, baseDir: string): string[] {
  const scripts: string[] = []
  const others: string[] = []
  const seen = new Set<string>()
  const pushCandidate = (candidate: string) => {
    if (!candidate || seen.has(candidate) || isWrapperRuntimeToken(candidate)) return
    seen.add(candidate)
    if (/\.(?:mjs|cjs|js)$/i.test(candidate)) scripts.push(candidate)
    else others.push(candidate)
  }

  // 1. Windows `.cmd` / `.bat` shims: iterate ALL `%~dp0` / `%dp0%` references, skipping runtimes (node.exe, etc.).
  const cmdRe = /(?:"([^"\r\n]*?%~?dp0%?[^"\r\n]*)"|'([^'\r\n]*?%~?dp0%?[^'\r\n]*)'|([^\s"'\r\n]*%~?dp0%?[^\s"'\r\n]*))/gi
  let cmdMatch: RegExpExecArray | null
  while ((cmdMatch = cmdRe.exec(text)) !== null) {
    const raw = (cmdMatch[1] ?? cmdMatch[2] ?? cmdMatch[3] ?? '').trim()
    if (!raw) continue
    // Skip `SET "_prog=%dp0%\node.exe"` / `SET dp0=%~dp0` assignments.
    const eqIdx = raw.indexOf('=')
    const pctIdx = raw.indexOf('%')
    if (eqIdx >= 0 && eqIdx < pctIdx) continue
    const rel = raw.replace(/^%~?dp0%?[\\/]*/i, '')
    if (!rel || /[%!]/.test(rel)) continue
    pushCandidate(resolve(baseDir, rel.replace(/\\/g, '/')))
  }

  // 2. POSIX shell `exec ...` wrappers (`$basedir/...`, `${basedir}/...`, `$(dirname "$0")/...`, `${0%/*}/...`, or absolute).
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const execMatch = /\bexec\s+(.+)$/.exec(line)
    if (!execMatch?.[1]) continue
    const tokens = tokenizeShellCommand(execMatch[1])
    for (let idx = 0; idx < tokens.length; idx++) {
      const tok = tokens[idx]!
      if (tok === '-a') { idx++; continue }
      if (tok === '--' || tok.startsWith('-')) continue
      if (isWrapperRuntimeToken(tok)) continue
      const resolved = resolveShellWrapperPath(tok, baseDir)
      if (!resolved || isWrapperRuntimeToken(resolved)) continue
      pushCandidate(resolved)
    }
  }

  // 3. JS / CJS / ESM wrappers (`require('./...')`, `import('./...')`, `import ... from './...'`, `import './...'`).
  const jsCallRe = /(?:require|import)\(\s*['"](\.[^'"]+)['"]\s*\)/g
  let jsMatch: RegExpExecArray | null
  while ((jsMatch = jsCallRe.exec(text)) !== null) {
    if (jsMatch[1]) pushCandidate(resolve(baseDir, jsMatch[1]))
  }
  const esmStaticRe = /\b(?:import|export)\s+(?:[^'"\r\n;]*?\s+from\s+)?['"](\.[^'"]+)['"]/g
  let esmMatch: RegExpExecArray | null
  while ((esmMatch = esmStaticRe.exec(text)) !== null) {
    if (esmMatch[1]) pushCandidate(resolve(baseDir, esmMatch[1]))
  }

  return [...scripts, ...others]
}

function candidateFilePathsToProbe(candidate: string): string[] {
  const base = basename(candidate)
  if (/\.[A-Za-z0-9]{1,8}$/.test(base)) return [candidate]
  return [
    candidate,
    `${candidate}.js`,
    `${candidate}.mjs`,
    `${candidate}.cjs`,
    join(candidate, 'index.js'),
    join(candidate, 'index.mjs'),
    join(candidate, 'index.cjs'),
  ]
}

function findAncestorPackageJsonStampSync(startFile: string): string | undefined {
  let dir = dirname(startFile)
  for (let depth = 0; depth < 3; depth++) {
    const pkgPath = join(dir, 'package.json')
    try {
      const st = statSync(pkgPath, { bigint: true })
      if (st.isFile()) return `${pkgPath}:${st.size}:${st.mtimeNs}`
    } catch { /* continue walking */ }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

async function findAncestorPackageJsonStamp(startFile: string): Promise<string | undefined> {
  let dir = dirname(startFile)
  for (let depth = 0; depth < 3; depth++) {
    const pkgPath = join(dir, 'package.json')
    try {
      const st = await stat(pkgPath, { bigint: true })
      if (st.isFile()) return `${pkgPath}:${st.size}:${st.mtimeNs}`
    } catch { /* continue walking */ }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

function resolveCandidateTargetSync(candidates: readonly string[]): { realTarget: string; st: BigIntStats } | undefined {
  for (const cand of candidates) {
    for (const probePath of candidateFilePathsToProbe(cand)) {
      try {
        const realTarget = realpathSync(probePath)
        const st = statSync(realTarget, { bigint: true })
        if (st.isFile()) return { realTarget, st }
      } catch { /* try next candidate */ }
    }
  }
  return undefined
}

async function resolveCandidateTarget(candidates: readonly string[]): Promise<{ realTarget: string; st: BigIntStats } | undefined> {
  for (const cand of candidates) {
    for (const probePath of candidateFilePathsToProbe(cand)) {
      try {
        const realTarget = await realpath(probePath)
        const st = await stat(realTarget, { bigint: true })
        if (st.isFile()) return { realTarget, st }
      } catch { /* try next candidate */ }
    }
  }
  return undefined
}

const wrapperInspectCache = new Map<string, readonly string[]>()
const MAX_WRAPPER_INSPECT_CACHE = 128

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

function parseWrapperCandidatesSync(realFile: string, wrapperKey: string, bypassCache: boolean): readonly string[] {
  if (!bypassCache) {
    const hit = wrapperInspectCache.get(wrapperKey)
    if (hit !== undefined) return hit
  }
  let fd: number | undefined
  try {
    const buf = Buffer.allocUnsafe(MAX_WRAPPER_INSPECT_BYTES)
    fd = openSync(realFile, 'r')
    const n = readSync(fd, buf, 0, MAX_WRAPPER_INSPECT_BYTES, 0)
    if (n <= 0) {
      setBoundedMap(wrapperInspectCache, wrapperKey, [], MAX_WRAPPER_INSPECT_CACHE)
      return []
    }
    const slice = buf.subarray(0, n)
    // Native ELF/Mach-O/PE binaries contain NUL bytes; skip text wrapper inspection.
    if (slice.includes(0)) {
      setBoundedMap(wrapperInspectCache, wrapperKey, [], MAX_WRAPPER_INSPECT_CACHE)
      return []
    }
    const candidates = extractWrapperTargetCandidates(slice.toString('utf8'), dirname(realFile))
    setBoundedMap(wrapperInspectCache, wrapperKey, candidates, MAX_WRAPPER_INSPECT_CACHE)
    return candidates
  } catch {
    return []
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

async function parseWrapperCandidates(realFile: string, wrapperKey: string, bypassCache: boolean): Promise<readonly string[]> {
  if (!bypassCache) {
    const hit = wrapperInspectCache.get(wrapperKey)
    if (hit !== undefined) return hit
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    const buf = Buffer.allocUnsafe(MAX_WRAPPER_INSPECT_BYTES)
    handle = await open(realFile, 'r')
    const { bytesRead } = await handle.read(buf, 0, MAX_WRAPPER_INSPECT_BYTES, 0)
    if (bytesRead <= 0) {
      setBoundedMap(wrapperInspectCache, wrapperKey, [], MAX_WRAPPER_INSPECT_CACHE)
      return []
    }
    const slice = buf.subarray(0, bytesRead)
    if (slice.includes(0)) {
      setBoundedMap(wrapperInspectCache, wrapperKey, [], MAX_WRAPPER_INSPECT_CACHE)
      return []
    }
    const candidates = extractWrapperTargetCandidates(slice.toString('utf8'), dirname(realFile))
    setBoundedMap(wrapperInspectCache, wrapperKey, candidates, MAX_WRAPPER_INSPECT_CACHE)
    return candidates
  } catch {
    return []
  } finally {
    if (handle !== undefined) {
      try { await handle.close() } catch { /* ignore */ }
    }
  }
}

const MAX_WRAPPER_FILE_SIZE_BYTES = 262_144n

function inspectWrapperTargetSync(realFile: string, fileSize: bigint, wrapperKey: string, bypassCache: boolean): string | undefined {
  const candidates = fileSize <= MAX_WRAPPER_FILE_SIZE_BYTES
    ? parseWrapperCandidatesSync(realFile, wrapperKey, bypassCache)
    : []
  const parts: string[] = []
  const resolved = resolveCandidateTargetSync(candidates)
  if (resolved) {
    parts.push(`t=${resolved.realTarget}:${formatBigIntStat(resolved.st)}`)
    const pkg = findAncestorPackageJsonStampSync(resolved.realTarget)
    if (pkg) parts.push(`pkg=${pkg}`)
  } else {
    const pkg = findAncestorPackageJsonStampSync(realFile)
    if (pkg) parts.push(`pkg=${pkg}`)
  }
  return parts.length > 0 ? parts.join('|') : undefined
}

async function inspectWrapperTarget(realFile: string, fileSize: bigint, wrapperKey: string, bypassCache: boolean): Promise<string | undefined> {
  const candidates = fileSize <= MAX_WRAPPER_FILE_SIZE_BYTES
    ? await parseWrapperCandidates(realFile, wrapperKey, bypassCache)
    : []
  const parts: string[] = []
  const resolved = await resolveCandidateTarget(candidates)
  if (resolved) {
    parts.push(`t=${resolved.realTarget}:${formatBigIntStat(resolved.st)}`)
    const pkg = await findAncestorPackageJsonStamp(resolved.realTarget)
    if (pkg) parts.push(`pkg=${pkg}`)
  } else {
    const pkg = await findAncestorPackageJsonStamp(realFile)
    if (pkg) parts.push(`pkg=${pkg}`)
  }
  return parts.length > 0 ? parts.join('|') : undefined
}

/** Synchronous BigInt executable fingerprint (always live-stats binary, target, and package.json). Returns `undefined` if unreadable. */
export function statExecutableFingerprintSync(binPath: string, opts?: { bypassCache?: boolean }): ExecutableFingerprint | undefined {
  if (!binPath) return undefined
  try {
    const real = realpathSync(binPath)
    const st = statSync(real, { bigint: true })
    if (!st.isFile()) return undefined
    const statSig = formatBigIntStat(st)
    const wrapperKey = `${real}|${statSig}`
    const wrapperStamp = inspectWrapperTargetSync(real, st.size, wrapperKey, opts?.bypassCache === true)
    const stamp = wrapperStamp ? `${wrapperKey}|${wrapperStamp}` : wrapperKey
    return {
      path: binPath,
      realPath: real,
      stamp,
      dynamicShim: isDynamicShimPath(binPath, real),
    }
  } catch {
    return undefined
  }
}

/** Async BigInt executable fingerprint (zero sync I/O; always live-stats binary, target, and package.json). */
export async function statExecutableFingerprint(binPath: string, opts?: { bypassCache?: boolean }): Promise<ExecutableFingerprint | undefined> {
  if (!binPath) return undefined
  try {
    const real = await realpath(binPath)
    const st = await stat(real, { bigint: true })
    if (!st.isFile()) return undefined
    const statSig = formatBigIntStat(st)
    const wrapperKey = `${real}|${statSig}`
    const wrapperStamp = await inspectWrapperTarget(real, st.size, wrapperKey, opts?.bypassCache === true)
    const stamp = wrapperStamp ? `${wrapperKey}|${wrapperStamp}` : wrapperKey
    return {
      path: binPath,
      realPath: real,
      stamp,
      dynamicShim: isDynamicShimPath(binPath, real),
    }
  } catch {
    return undefined
  }
}

/**
 * Compute a content-hashed input stamp combining executable fingerprint, relevant config files (SHA-256 <= 1 MiB
 * so no-op atomic rewrites don't bust caches), and filtered env vars — used to invalidate model & command caches
 * immediately on CLI upgrades or provider/settings edits.
 */
export async function computeCatalogInputStamp(opts: {
  binPath?: string | undefined
  configPaths?: readonly string[] | undefined
  env?: Readonly<Record<string, string | undefined>> | undefined
  extra?: string | undefined
}): Promise<string> {
  const hash = createHash('sha256')
  if (opts.binPath) {
    const fp = await statExecutableFingerprint(opts.binPath)
    hash.update(`bin:${fp?.stamp ?? opts.binPath}\n`)
    if (fp?.dynamicShim) {
      hash.update(`shimBucket:${Math.floor(Date.now() / DYNAMIC_SHIM_VERSION_TTL_MS)}\n`)
    }
  }
  for (const cfgPath of opts.configPaths ?? []) {
    try {
      const st = await stat(cfgPath, { bigint: true })
      if (!st.isFile()) {
        hash.update(`cfg:${cfgPath}:missing\n`)
        continue
      }
      if (st.size <= BigInt(MAX_CONFIG_HASH_BYTES)) {
        const bytes = await readFile(cfgPath)
        const digest = createHash('sha256').update(bytes).digest('hex')
        hash.update(`cfg:${cfgPath}:sha256=${digest}\n`)
      } else {
        hash.update(`cfg:${cfgPath}:${formatBigIntStat(st)}\n`)
      }
    } catch {
      hash.update(`cfg:${cfgPath}:missing\n`)
    }
  }
  if (opts.env) {
    const sorted = Object.entries(opts.env)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
    hash.update(`env:${JSON.stringify(sorted)}\n`)
  }
  if (opts.extra) hash.update(`extra:${opts.extra}\n`)
  return hash.digest('hex')
}

// ── Concurrency-bounded, fingerprint-cached version probing ─────────────────────────────────────────────────────

class BoundedSemaphore {
  private active = 0
  private readonly queue: Array<() => void> = []
  private readonly limit: number
  constructor(limit: number) {
    this.limit = limit
  }
  acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active++
      return Promise.resolve(() => this.release())
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.active++
        resolve(() => this.release())
      })
    })
  }
  private release(): void {
    this.active = Math.max(0, this.active - 1)
    const next = this.queue.shift()
    if (next) next()
  }
}

const versionProbeSemaphore = new BoundedSemaphore(4)
export const DYNAMIC_SHIM_VERSION_TTL_MS = 5_000
const MAX_VERSION_CACHE = 128

interface VersionCacheEntry {
  readonly result: CachedCliVersionProbeResult
  readonly expiresAt: number
}

const versionProbeCache = new Map<string, VersionCacheEntry>()
const versionProbeInFlight = new Map<string, Promise<CachedCliVersionProbeResult>>()
const customParserIds = new WeakMap<Function, number>()
let nextCustomParserId = 1
let cacheGeneration = 0

function getCustomParserId(fn: ((raw: string) => string | undefined) | undefined): number {
  if (!fn) return 0
  let id = customParserIds.get(fn)
  if (id === undefined) {
    id = nextCustomParserId++
    customParserIds.set(fn, id)
  }
  return id
}

function hashShort(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 16)
}

/** Fingerprint any local script-file arguments passed in `args` (e.g. `node fake-cli.mjs --version`) so edits bust cache. */
async function fingerprintArgFiles(args: readonly string[], cwd?: string, bypassCache = false): Promise<string> {
  const parts: string[] = []
  for (const arg of args) {
    if (!arg || arg.startsWith('-')) continue
    if (!arg.includes('/') && !arg.includes('\\') && !/\.(?:[cm]?js|ts|sh|py|cmd|bat|exe)$/i.test(arg)) continue
    const candidate = isAbsolute(arg) ? arg : resolve(cwd ?? process.cwd(), arg)
    const fp = await statExecutableFingerprint(candidate, { bypassCache })
    if (fp) parts.push(fp.stamp)
  }
  return parts.length > 0 ? hashShort(parts.join('\n')) : ''
}

/**
 * Probe a local CLI binary's version with BigInt binary-fingerprint caching, concurrency bounding (max 4),
 * in-flight deduplication, shim auto-install suppression, and agent-specific version parsing.
 *
 * - Static binaries cache indefinitely until their BigInt fingerprint (`dev:ino:size:mtimeNs:ctimeNs` + wrapper/pkg) changes.
 * - Dynamic shims (`mise`/`asdf`/`volta`/etc.) cache for 5s keyed by `(bin, stamp, cwd, envHash)`.
 * - Failed / timed-out probes are NEVER cached so transient glitches self-heal.
 */
export async function probeCliVersion(opts: {
  agentId: string
  executable: string
  versionArgs?: readonly string[] | undefined
  prefixArgs?: readonly string[] | undefined
  env?: Record<string, string> | undefined
  /** Ambient env keys to strip before spawning (unless explicitly present in `opts.env`). */
  stripEnv?: readonly string[] | undefined
  /** When true on Windows, strip `SHELL` if it points at Git Bash / MSYS2 (`usr/bin/bash`, etc.). */
  scrubWindowsShell?: boolean | undefined
  cwd?: string | undefined
  timeoutMs?: number | undefined
  maxOutputBytes?: number | undefined
  killOnOutputLimit?: boolean | undefined
  customParser?: ((raw: string) => string | undefined) | undefined
  bypassCache?: boolean | undefined
}): Promise<CachedCliVersionProbeResult> {
  const genAtStart = cacheGeneration
  const args = buildVersionProbeArgs(opts.versionArgs, opts.prefixArgs)
  const effectiveTimeoutMs = opts.timeoutMs ?? 6_000
  const effectiveMaxOutputBytes = opts.maxOutputBytes ?? 16_384
  const effectiveKillOnOutputLimit = opts.killOnOutputLimit ?? false
  const parserId = getCustomParserId(opts.customParser)
  const fp = await statExecutableFingerprint(opts.executable, { bypassCache: opts.bypassCache === true })
  const argFileSig = await fingerprintArgFiles(args, opts.cwd, opts.bypassCache === true)
  const envSig = opts.env ? hashShort(JSON.stringify(Object.entries(opts.env).sort(([a], [b]) => a.localeCompare(b)))) : ''
  const stripSig = opts.stripEnv && opts.stripEnv.length > 0 ? [...opts.stripEnv].sort().join(',') : ''
  const optsSig = `t=${effectiveTimeoutMs}|m=${effectiveMaxOutputBytes}|k=${effectiveKillOnOutputLimit ? 1 : 0}|p=${parserId}|af=${argFileSig}|se=${stripSig}|sw=${opts.scrubWindowsShell ? 1 : 0}`
  const cacheKey = fp
    ? fp.dynamicShim
      ? `${opts.agentId}|${fp.stamp}|${args.join('\0')}|${opts.cwd ?? ''}|${envSig}|${optsSig}`
      : `${opts.agentId}|${fp.stamp}|${args.join('\0')}|${envSig}|${optsSig}`
    : `${opts.agentId}|${opts.executable}|${args.join('\0')}|${opts.cwd ?? ''}|${envSig}|${optsSig}`

  const now = Date.now()
  if (!opts.bypassCache) {
    const hit = versionProbeCache.get(cacheKey)
    if (hit && now < hit.expiresAt) return hit.result
    const inflight = versionProbeInFlight.get(cacheKey)
    if (inflight) return inflight
  }

  const run = (async (): Promise<CachedCliVersionProbeResult> => {
    const release = await versionProbeSemaphore.acquire()
    try {
      const env = opts.env ? cleanEnv(process.env, opts.env) : cleanEnv()
      if (opts.stripEnv && opts.stripEnv.length > 0) {
        const isWin = process.platform === 'win32'
        const explicit = opts.env
          ? new Set(Object.keys(opts.env).map((k) => (isWin ? k.toUpperCase() : k)))
          : undefined
        const stripSet = new Set(opts.stripEnv.map((k) => (isWin ? k.toUpperCase() : k)))
        for (const k of Object.keys(env)) {
          const norm = isWin ? k.toUpperCase() : k
          if (stripSet.has(norm) && !explicit?.has(norm)) delete env[k]
        }
      }
      if (opts.scrubWindowsShell && process.platform === 'win32') {
        const explicitShell = opts.env && Object.keys(opts.env).some((k) => k.toUpperCase() === 'SHELL')
        if (!explicitShell) {
          for (const k of Object.keys(env)) {
            if (k.toUpperCase() === 'SHELL' && /(?:git[\\/].*bash|msys|mingw|cygwin|busybox|sh\.exe|usr[\\/]bin[\\/])/i.test(env[k] ?? '')) {
              delete env[k]
            }
          }
        }
      }
      const probed = await probeVersion(opts.executable, args, env, effectiveTimeoutMs, {
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        maxOutputBytes: effectiveMaxOutputBytes,
        killOnOutputLimit: effectiveKillOnOutputLimit,
        noAutoInstall: true,
      })
      if (!probed.ok) {
        return {
          ok: false,
          status: probed.status,
          ...(fp ? { fingerprint: fp } : {}),
          ...(probed.exitCode !== undefined ? { exitCode: probed.exitCode } : {}),
          ...(probed.rawOutput ? { rawOutput: probed.rawOutput } : {}),
        }
      }
      const rawForParse = probed.rawOutput ?? probed.version ?? ''
      const parsedVersion = parseAgentCliVersion(opts.agentId, rawForParse, {
        command: opts.executable,
        ...(opts.customParser ? { customParser: opts.customParser } : {}),
      })
      const rawVersion = sanitizeEngineVersion(probed.version ?? parsedVersion)
      const result: CachedCliVersionProbeResult = {
        ok: true,
        status: 'ok',
        ...(rawVersion ? { rawVersion } : {}),
        ...(parsedVersion ? { parsedVersion } : {}),
        ...(fp ? { fingerprint: fp } : {}),
        exitCode: probed.exitCode ?? 0,
        ...(probed.rawOutput ? { rawOutput: probed.rawOutput } : {}),
      }
      // Cache only successful probes if caches were not cleared while this probe was in flight.
      if (cacheGeneration === genAtStart) {
        const expiresAt = fp && !fp.dynamicShim ? Number.POSITIVE_INFINITY : Date.now() + DYNAMIC_SHIM_VERSION_TTL_MS
        setBoundedMap(versionProbeCache, cacheKey, { result, expiresAt }, MAX_VERSION_CACHE)
      }
      return result
    } finally {
      release()
    }
  })().finally(() => {
    if (versionProbeInFlight.get(cacheKey) === run) versionProbeInFlight.delete(cacheKey)
  })

  if (!opts.bypassCache && cacheGeneration === genAtStart) {
    versionProbeInFlight.set(cacheKey, run)
  }
  return run
}

/**
 * Shared remote SSH CLI version prober: normalizes exit-code -> `ProbeVersionResult['status']`
 * (`124/137/143` -> `timeout`, `126/127` -> `missing`, other non-zero -> `refused`), uses
 * `buildVersionProbeArgs`, and parses the version through `parseAgentCliVersion`.
 */
export async function probeRemoteCliVersion(opts: {
  remote: RemoteSpawnTransport
  agentId: string
  executable: string
  versionArgs?: readonly string[] | undefined
  prefixArgs?: readonly string[] | undefined
  env?: Record<string, string> | undefined
  cwd?: string | undefined
  timeoutMs?: number | undefined
  customParser?: ((raw: string) => string | undefined) | undefined
}): Promise<CachedCliVersionProbeResult> {
  const args = buildVersionProbeArgs(opts.versionArgs, opts.prefixArgs)
  try {
    const res = await opts.remote.exec({
      command: opts.executable,
      args,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      timeoutMs: opts.timeoutMs ?? 10_000,
    })
    const combined = `${res.stdout}\n${res.stderr}`
    if (res.code !== 0) {
      const status: ProbeVersionResult['status'] =
        res.code === 124 || res.code === 137 || res.code === 143
          ? 'timeout'
          : res.code === 126 || res.code === 127
            ? 'missing'
            : 'refused'
      return {
        ok: false,
        status,
        exitCode: res.code,
        ...(combined.trim() ? { rawOutput: combined.slice(0, 16_384) } : {}),
      }
    }
    const parsedVersion = parseAgentCliVersion(opts.agentId, combined, {
      command: opts.executable,
      ...(opts.customParser ? { customParser: opts.customParser } : {}),
    })
    const rawVersion = sanitizeEngineVersion(parsedVersion ?? res.stdout.trim() ?? res.stderr.trim())
    return {
      ok: true,
      status: 'ok',
      exitCode: 0,
      ...(rawVersion ? { rawVersion } : {}),
      ...(parsedVersion ? { parsedVersion } : {}),
      ...(combined.trim() ? { rawOutput: combined.slice(0, 16_384) } : {}),
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const status: ProbeVersionResult['status'] = /timed?\s*out/i.test(msg) ? 'timeout' : 'refused'
    return { ok: false, status, rawOutput: msg.slice(0, 1024) }
  }
}

// ── Namesake disambiguation (DSH FreeSurfer, Antigravity IDE launcher, VS Code Copilot shim) ────────────────────

interface RefusedNamesakeEntry {
  readonly refused: boolean
  readonly expiresAt: number
}

const refusedNamesakeCache = new Map<string, RefusedNamesakeEntry>()
const MAX_REFUSED_NAMESAKE_CACHE = 32

/** True when `candidate` points to the Antigravity Electron IDE launcher rather than the `agy` CLI binary. */
export function isAntigravityIdeLauncher(candidate: string, opts?: { local?: boolean }): boolean {
  const norm = candidate.replace(/\\/g, '/').toLowerCase()
  if (!norm) return false
  // Allow `Antigravity.app/Contents/Resources/app/bin/agy` and `Library/Application Support/Antigravity/bin/agy`,
  // reject the GUI binary inside `Antigravity.app/Contents/MacOS/`.
  if (norm.includes('.app/contents/macos/')) return true
  if (opts?.local === false) return false
  try {
    const real = realpathSync(candidate).replace(/\\/g, '/').toLowerCase()
    if (real.includes('.app/contents/macos/')) return true
  } catch { /* ignore */ }
  return false
}

/** True when `candidate` points to a VS Code internal Copilot extension shim rather than standalone `@github/copilot` CLI. */
export function isVsCodeCopilotShim(candidate: string, opts?: { local?: boolean }): boolean {
  const norm = candidate.replace(/\\/g, '/').toLowerCase()
  if (!norm) return false
  if (norm.includes('/.vscode/extensions/') || norm.includes('/.vscode-insiders/extensions/')) return true
  if (opts?.local === false) return false
  try {
    const real = realpathSync(candidate).replace(/\\/g, '/').toLowerCase()
    if (real.includes('/.vscode/extensions/') || real.includes('/.vscode-insiders/extensions/')) return true
  } catch { /* ignore */ }
  return false
}

function isRunnableCandidate(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false
    if (process.platform !== 'win32') accessSync(p, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Walk PATH + extraDirs to find the first executable for `commands` that does not belong to an excluded
 * namesake (e.g. FreeSurfer's `dsh` which exits non-zero on `--version`, Antigravity IDE launcher, or bundled DSH).
 * Clean non-zero `--version` refusals are cached by `(candidate, bigintFingerprint, envHash)` (LRU 32; 5s TTL + cwd for dynamic shims).
 */
export async function findExecutablePastNamesakes(opts: {
  commands: readonly string[]
  homeDir?: string | undefined
  cwd?: string | undefined
  searchPath?: string | undefined
  extraDirs?: readonly string[] | undefined
  includeShellPath?: boolean | undefined
  exclude?: ((candidate: string) => boolean) | undefined
  skipRefusedVersion?: boolean | undefined
  versionArgs?: readonly string[] | undefined
  env?: Record<string, string> | undefined
  stripEnv?: readonly string[] | undefined
}): Promise<{ command: string; path: string } | undefined> {
  const home = opts.homeDir ?? homedir()
  const dirs = opts.searchPath === undefined
    ? getSearchDirs(home, {
        extraDirs: opts.extraDirs ?? [],
        includeShellPath: opts.includeShellPath ?? true,
        existingOnly: false,
      })
    : [...new Set([
        ...opts.searchPath.split(delimiter).map((s) => s.trim()).filter(Boolean),
        ...(opts.extraDirs ?? []),
      ])]
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  const envHash = opts.env ? hashShort(JSON.stringify(Object.entries(opts.env).sort(([a], [b]) => a.localeCompare(b)))) : ''
  const seenReal = new Set<string>()
  const vArgs = buildVersionProbeArgs(opts.versionArgs)

  const isExcluded = (p: string): boolean => {
    if (!opts.exclude) return false
    if (opts.exclude(p)) return true
    try {
      const real = realpathSync(p)
      if (real !== p && opts.exclude(real)) return true
    } catch { /* ignore */ }
    return false
  }

  let fallbackCandidate: { command: string; path: string } | undefined

  for (const rawCmd of opts.commands) {
    if (!rawCmd) continue
    const expanded = rawCmd === '~' ? home : (rawCmd.startsWith('~/') || rawCmd.startsWith('~\\')) ? join(home, rawCmd.slice(2)) : rawCmd
    const candidates: string[] = []
    if (expanded.includes('/') || expanded.includes('\\')) {
      if (isRunnableCandidate(expanded)) {
        candidates.push(expanded)
      } else if (process.platform === 'win32' && !/\.(?:exe|cmd|bat)$/i.test(expanded)) {
        for (const ext of ['.exe', '.cmd', '.bat']) {
          const p = expanded + ext
          if (existsSync(p) && isRunnableCandidate(p)) candidates.push(p)
        }
      }
    } else {
      for (const dir of dirs) {
        for (const ext of exts) {
          const p = join(dir, expanded + ext)
          if (existsSync(p) && isRunnableCandidate(p)) candidates.push(p)
        }
      }
    }

    for (const candidate of candidates) {
      if (isExcluded(candidate)) continue
      let real = candidate
      try { real = realpathSync(candidate) } catch { /* keep candidate */ }
      const seenKey = `${rawCmd}\0${real}`
      if (seenReal.has(seenKey)) continue
      seenReal.add(seenKey)

      if (!opts.skipRefusedVersion) {
        return { command: rawCmd, path: candidate }
      }
      const genAtStart = cacheGeneration
      const fp = await statExecutableFingerprint(candidate)
      const isDynamicOrUnknown = !fp || fp.dynamicShim
      const effectiveCwd = isDynamicOrUnknown ? (opts.cwd ?? process.cwd()) : ''
      const refusalKey = isDynamicOrUnknown
        ? `${candidate}|${fp?.stamp ?? ''}|${vArgs.join('\0')}|${envHash}|${effectiveCwd}`
        : `${candidate}|${fp.stamp}|${vArgs.join('\0')}|${envHash}`
      const cached = refusedNamesakeCache.get(refusalKey)
      if (cached) {
        if (Date.now() < cached.expiresAt) {
          if (cached.refused) continue
          return { command: rawCmd, path: candidate }
        }
        refusedNamesakeCache.delete(refusalKey)
      }

      const release = await versionProbeSemaphore.acquire()
      let probed: ProbeVersionResult
      try {
        const probeEnv = opts.env ? cleanEnv(process.env, opts.env) : cleanEnv()
        if (opts.stripEnv && opts.stripEnv.length > 0) {
          const isWin = process.platform === 'win32'
          const explicit = opts.env
            ? new Set(Object.keys(opts.env).map((k) => (isWin ? k.toUpperCase() : k)))
            : undefined
          const stripSet = new Set(opts.stripEnv.map((k) => (isWin ? k.toUpperCase() : k)))
          for (const k of Object.keys(probeEnv)) {
            const norm = isWin ? k.toUpperCase() : k
            if (stripSet.has(norm) && !explicit?.has(norm)) delete probeEnv[k]
          }
        }
        probed = await probeVersion(candidate, vArgs, probeEnv, 4_000, {
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          maxOutputBytes: 16_384,
          killOnOutputLimit: true,
          noAutoInstall: true,
        })
      } finally {
        release()
      }
      const ttlExpiresAt = isDynamicOrUnknown ? Date.now() + DYNAMIC_SHIM_VERSION_TTL_MS : Number.POSITIVE_INFINITY
      if (probed.status === 'refused') {
        if (cacheGeneration === genAtStart) {
          setBoundedMap(refusedNamesakeCache, refusalKey, { refused: true, expiresAt: ttlExpiresAt }, MAX_REFUSED_NAMESAKE_CACHE)
        }
        continue
      }
      if (probed.ok) {
        if (cacheGeneration === genAtStart) {
          setBoundedMap(refusedNamesakeCache, refusalKey, { refused: false, expiresAt: ttlExpiresAt }, MAX_REFUSED_NAMESAKE_CACHE)
        }
        return { command: rawCmd, path: candidate }
      }
      // Only preserve indeterminate non-refused outcomes (timeout / output_limit) as fallback.
      if (probed.status === 'timeout' || probed.status === 'output_limit') {
        fallbackCandidate ??= { command: rawCmd, path: candidate }
      }
    }
  }
  return fallbackCandidate
}

/** Clear all in-memory CLI version, wrapper inspection, and namesake refusal caches. */
export function clearCliVersionCaches(): void {
  cacheGeneration++
  wrapperInspectCache.clear()
  versionProbeCache.clear()
  versionProbeInFlight.clear()
  refusedNamesakeCache.clear()
}
