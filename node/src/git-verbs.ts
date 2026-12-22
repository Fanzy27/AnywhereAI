/**
 * Six-Layer Hardened Typed Git Verbs Engine (`0.2.0` Phase 2B, `design-final.md` §5.2).
 *
 * Defense-in-depth layers:
 *   Layer 1 — Git version hard gate (`>= 2.45.1`, fail-closed `E_GIT_TOO_OLD`)
 *   Layer 2 — Static & local `.git/config` + commondir + `config.worktree` pre-scan (`E_GIT_UNSAFE_CONFIG`)
 *   Layer 3 — Zero-shell `execFile('git', ...)`, minimal sanitized env (`GIT_CONFIG_NOSYSTEM=1`,
 *             `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_TERMINAL_PROMPT=0`, `GIT_LFS_SKIP_SMUDGE=1`), and
 *             per-invocation `-c` disabling of hooks, fsmonitor, sshCommand, pager, editor, askPass,
 *             diff.external, diff.textconv, credential.helper, filter.*, url.*.pushInsteadOf,
 *             protocol.file.allow=never, protocol.ext.allow=never
 *   Layer 4 — OAuth / remote push credential isolation: explicit HTTPS URL only, ZERO credentials in
 *             argv/URL/.git/config/logs, ephemeral 0700 `GIT_ASKPASS` script reading token from env,
 *             immediate cleanup in `finally` + secret scrubbing
 *   Layer 5 — `realpath` canonicalization & boundary enforcement (repo & `<AA_HOME>/worktrees/`),
 *             strict ref/branch/relative-path option-injection blocking + `--` separators
 *   Layer 6 — Pure whitelist typed verbs (`DeviceVerbParamsSchema`), ZERO arbitrary git passthrough
 */
import { execFile } from 'node:child_process'
import { lookup as dnsLookup } from 'node:dns/promises'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  DeviceVerbParamsSchema,
  ProtocolError,
  isPrivateOrLoopbackHost,
  isSafeGitRef,
  isSafeGitRelPath,
  isSafeGitRemoteUrl,
  type DeviceVerbParams,
  type DeviceVerbResult,
} from '@anywhereai/protocol'
import type { ResolvedLocations } from './locations/resolve.ts'
import {
  assertDevicePathAllowed,
  canonicalizePath,
  isPathWithin,
  resolveWorktreesRoot,
} from './path-guard.ts'

export const MIN_GIT_VERSION = [2, 45, 1] as const
const MAX_CONFIG_SCAN_BYTES = 1_048_576
const DEFAULT_GIT_TIMEOUT_MS = 30_000
const DEFAULT_GIT_MAX_BUFFER = 4 * 1024 * 1024
const DEFAULT_DIFF_MAX_BYTES = 262_144

const SAFE_BASE_ENV_KEYS = new Set([
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'SYSTEMROOT',
  'COMSPEC',
  'TMPDIR',
  'TEMP',
  'TMP',
])

/** Explicit per-invocation git hardening flags (Layer 3). */
export const HARDENED_GIT_BASE_ARGS: readonly string[] = [
  '--no-pager',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.sshCommand=false',
  '-c', 'core.pager=cat',
  '-c', 'core.editor=false',
  '-c', 'core.askPass=',
  '-c', 'core.attributesFile=/dev/null',
  '-c', 'diff.external=',
  '-c', 'diff.textconv=',
  '-c', 'credential.helper=',
  '-c', 'filter.lfs.clean=',
  '-c', 'filter.lfs.smudge=',
  '-c', 'filter.lfs.process=',
  '-c', 'protocol.allow=never',
  '-c', 'protocol.https.allow=always',
  '-c', 'protocol.file.allow=never',
  '-c', 'protocol.ext.allow=never',
  '-c', 'submodule.recurse=false',
]

export interface ParsedGitVersion {
  raw: string
  major: number
  minor: number
  patch: number
}

export function parseGitVersion(output: string): ParsedGitVersion | null {
  const m = /git\s+version\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(output.trim())
  if (!m) return null
  return {
    raw: output.trim(),
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: m[3] !== undefined ? Number(m[3]) : 0,
  }
}

export function isGitVersionAtLeast(
  parsed: Pick<ParsedGitVersion, 'major' | 'minor' | 'patch'>,
  min: readonly [number, number, number] = MIN_GIT_VERSION,
): boolean {
  if (parsed.major !== min[0]) return parsed.major > min[0]
  if (parsed.minor !== min[1]) return parsed.minor > min[1]
  return parsed.patch >= min[2]
}

// ── Layer 2: `.git/config` Dangerous Directive Classifier ─────────────────────────────────────────

const MAX_GITFILE_BYTES = 16_384

const FORBIDDEN_WHOLE_SECTIONS = new Set([
  'include',
  'includeif',
  'filter',
  'credential',
  'pager',
  'difftool',
  'mergetool',
  'submodule',
  'uploadpack',
  'receivepack',
  'alias',
])

const FORBIDDEN_SECTION_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  core: new Set([
    'fsmonitor',
    'sshcommand',
    'hookspath',
    'pager',
    'editor',
    'askpass',
    'gitproxy',
    'alternaterefscommand',
    'sequenceeditor',
    'worktree',
    'attributesfile',
    'excludesfile',
  ]),
  sequence: new Set(['editor']),
  ssh: new Set(['variant']),
  diff: new Set(['external', 'command', 'textconv', 'tool', 'guitool']),
  merge: new Set(['driver', 'tool']),
  remote: new Set(['uploadpack', 'receivepack', 'proxy', 'vcs', 'promisor', 'partialclonefilter']),
  protocol: new Set(['allow']),
  url: new Set(['insteadof', 'pushinsteadof']),
  gpg: new Set(['program', 'defaultkeycommand']),
  http: new Set(['extraheader', 'proxy', 'cookiefile', 'savecookies', 'sslkey', 'sslcert', 'proxyauthmethod', 'followredirects']),
  pack: new Set(['packobjectshook']),
}

export interface UnsafeGitConfigFinding {
  file: string
  directive: string
  reason: string
}

export function isDangerousGitConfigKey(sectionRaw: string, keyRaw: string, subsection?: string): string | null {
  const section = sectionRaw.trim().toLowerCase()
  const key = keyRaw.trim().toLowerCase()
  if (FORBIDDEN_WHOLE_SECTIONS.has(section)) {
    return `forbidden git config section "${section}"${subsection ? ` ("${subsection}")` : ''}`
  }
  const keySet = FORBIDDEN_SECTION_KEYS[section]
  if (keySet && keySet.has(key)) {
    return `forbidden git config key "${section}${subsection ? `.${subsection}` : ''}.${key}"`
  }
  return null
}

/**
 * Character-aware Git INI lexer & static security scanner (`config.c` compatible):
 *  - Comments (`#` / `;` outside quotes) terminate at newline and NEVER honor trailing `\` continuations.
 *  - Quoted subsections `[section "a] [b"]` properly handle `\"`, `\\`, and embedded `]` without spoofing sections.
 *  - Multi-line values with odd-count trailing `\` continuations and quoted strings are tracked accurately.
 *  - Any malformed section header or unclosed quote fails closed as an unsafe finding.
 */
export function scanGitConfigText(text: string, fileLabel: string): UnsafeGitConfigFinding[] {
  const findings: UnsafeGitConfigFinding[] = []
  let currentSection = ''
  let currentSubsection: string | undefined

  const len = text.length
  let i = 0

  const skipSpaces = (): void => {
    while (i < len && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r')) i++
  }

  const skipToLineEnd = (): void => {
    while (i < len && text[i] !== '\n') i++
    if (i < len && text[i] === '\n') i++
  }

  while (i < len) {
    skipSpaces()
    if (i >= len) break
    const ch = text[i]!
    if (ch === '\n') {
      i++
      continue
    }
    if (ch === '#' || ch === ';') {
      // Comments NEVER honor trailing backslash continuation in Git's config parser!
      skipToLineEnd()
      continue
    }

    // Section header: `[section]`, `[section "subsection"]`, or legacy `[section.subsection]`
    if (ch === '[') {
      i++
      skipSpaces()
      const secStart = i
      while (i < len && /[A-Za-z0-9-]/.test(text[i]!)) i++
      const secName = text.slice(secStart, i).toLowerCase()
      if (!secName) {
        findings.push({ file: fileLabel, directive: text.slice(secStart - 1, secStart + 40), reason: 'malformed git config section header' })
        skipToLineEnd()
        continue
      }
      skipSpaces()
      let sub: string | undefined
      let malformed = false
      if (i < len && text[i] === '"') {
        // Quoted subsection: parse until unescaped closing `"` (embedded `]` is part of subsection!)
        i++
        let subBuf = ''
        let closed = false
        while (i < len) {
          const c = text[i]!
          if (c === '\n') {
            malformed = true
            break
          }
          if (c === '\\') {
            if (i + 1 >= len || text[i + 1] === '\n') {
              malformed = true
              break
            }
            subBuf += text[i + 1]!
            i += 2
            continue
          }
          if (c === '"') {
            i++
            closed = true
            break
          }
          subBuf += c
          i++
        }
        if (!closed) malformed = true
        sub = subBuf
        skipSpaces()
      } else if (i < len && text[i] === '.') {
        // Legacy dot subsection `[section.subsection]`
        i++
        const subStart = i
        while (i < len && text[i] !== ']' && text[i] !== '\n') i++
        sub = text.slice(subStart, i).trim()
      }

      if (malformed || i >= len || text[i] !== ']') {
        findings.push({
          file: fileLabel,
          directive: `[${secName}${sub !== undefined ? ` "${sub}"` : ''}`,
          reason: 'malformed git config section header',
        })
        skipToLineEnd()
        continue
      }
      i++ // consume `]`
      currentSection = secName
      currentSubsection = sub

      if (FORBIDDEN_WHOLE_SECTIONS.has(currentSection)) {
        findings.push({
          file: fileLabel,
          directive: `[${currentSection}${currentSubsection ? ` "${currentSubsection}"` : ''}]`,
          reason: `forbidden git config section "${currentSection}"`,
        })
      }
      // Continue loop directly so inline `key = val` or another `[section]` on the same line is parsed!
      continue
    }

    // Variable entry (`key = value` or boolean `key`)
    const keyStart = i
    while (i < len && /[A-Za-z0-9-]/.test(text[i]!)) i++
    const keyName = text.slice(keyStart, i)
    if (!keyName) {
      findings.push({
        file: fileLabel,
        directive: text.slice(keyStart, keyStart + 40).trim(),
        reason: 'malformed git config key syntax',
      })
      skipToLineEnd()
      continue
    }
    if (!currentSection) {
      findings.push({
        file: fileLabel,
        directive: keyName,
        reason: 'git config directive outside any section',
      })
      skipToLineEnd()
      continue
    }
    const danger = isDangerousGitConfigKey(currentSection, keyName, currentSubsection)
    if (danger) {
      findings.push({
        file: fileLabel,
        directive: `${currentSection}${currentSubsection ? `.${currentSubsection}` : ''}.${keyName.toLowerCase()}`,
        reason: danger,
      })
    }

    skipSpaces()
    if (i < len && text[i] === '=') {
      i++
      // Consume value respecting quotes, escapes, and line continuations (`\` before `\r?\n`).
      let inQuotes = false
      while (i < len) {
        const c = text[i]!
        if (c === '\\') {
          if (i + 1 < len && text[i + 1] === '\r' && i + 2 < len && text[i + 2] === '\n') {
            i += 3
            continue
          }
          if (i + 1 < len && text[i + 1] === '\n') {
            i += 2
            continue
          }
          i += 2
          continue
        }
        if (c === '"') {
          inQuotes = !inQuotes
          i++
          continue
        }
        if (!inQuotes && (c === '#' || c === ';')) {
          skipToLineEnd()
          break
        }
        if (c === '\n') {
          i++
          if (inQuotes) {
            findings.push({
              file: fileLabel,
              directive: `${currentSection}.${keyName.toLowerCase()}`,
              reason: 'malformed git config: unescaped newline inside quoted value',
            })
            inQuotes = false
          }
          break
        }
        i++
      }
      if (inQuotes) {
        findings.push({
          file: fileLabel,
          directive: `${currentSection}.${keyName.toLowerCase()}`,
          reason: 'malformed git config: unclosed quote in value',
        })
      }
    } else if (i < len && (text[i] === '#' || text[i] === ';')) {
      skipToLineEnd()
    } else if (i < len && text[i] === '\n') {
      i++
    } else if (i < len && text[i] !== '[') {
      // Unexpected trailing token after boolean key
      skipToLineEnd()
    }
  }

  return findings
}

/**
 * Secondary check on `git config --list --null --no-includes --file <path>` output.
 * Records are NUL-separated (`section[.sub].key\nvalue\0` or `section[.sub].key\0`).
 */
export function scanGitConfigNullListOutput(stdout: string, fileLabel = 'git config --file'): UnsafeGitConfigFinding[] {
  const findings: UnsafeGitConfigFinding[] = []
  for (const record of stdout.split('\0')) {
    if (!record) continue
    const nlIdx = record.indexOf('\n')
    const fullKey = (nlIdx === -1 ? record : record.slice(0, nlIdx)).trim()
    if (!fullKey) continue
    const firstDot = fullKey.indexOf('.')
    if (firstDot <= 0) continue
    const lastDot = fullKey.lastIndexOf('.')
    const section = fullKey.slice(0, firstDot)
    const key = fullKey.slice(lastDot + 1)
    const subsection = lastDot > firstDot ? fullKey.slice(firstDot + 1, lastDot) : undefined
    const danger = isDangerousGitConfigKey(section, key, subsection)
    if (danger) {
      findings.push({ file: fileLabel, directive: fullKey, reason: danger })
    }
  }
  return findings
}

/**
 * Secondary check on newline-delimited `git config --list --local --no-includes` output (`section[.sub].key=val`).
 */
export function scanGitConfigListOutput(stdout: string, fileLabel = 'git config --local'): UnsafeGitConfigFinding[] {
  const findings: UnsafeGitConfigFinding[] = []
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const eqIdx = line.indexOf('=')
    const fullKey = (eqIdx === -1 ? line : line.slice(0, eqIdx)).trim()
    const firstDot = fullKey.indexOf('.')
    if (firstDot <= 0) continue
    const lastDot = fullKey.lastIndexOf('.')
    const section = fullKey.slice(0, firstDot)
    const key = fullKey.slice(lastDot + 1)
    const subsection = lastDot > firstDot ? fullKey.slice(firstDot + 1, lastDot) : undefined
    const danger = isDangerousGitConfigKey(section, key, subsection)
    if (danger) {
      findings.push({ file: fileLabel, directive: fullKey, reason: danger })
    }
  }
  return findings
}

// ── Layer 3: Isolated Minimal Environment ─────────────────────────────────────────────────────────

export function buildHardenedGitEnv(opts: {
  isolatedHome: string
  extra?: Record<string, string>
}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const k of SAFE_BASE_ENV_KEYS) {
    const v = process.env[k]
    if (v !== undefined) env[k] = v
  }
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null'
  env['HOME'] = opts.isolatedHome
  env['USERPROFILE'] = opts.isolatedHome
  env['XDG_CONFIG_HOME'] = join(opts.isolatedHome, '.config')
  env['GIT_CONFIG_NOSYSTEM'] = '1'
  env['GIT_CONFIG_GLOBAL'] = nullDev
  env['GIT_ATTR_NOSYSTEM'] = '1'
  env['GIT_TERMINAL_PROMPT'] = '0'
  env['GIT_LFS_SKIP_SMUDGE'] = '1'
  env['GIT_ASKPASS'] = ''
  env['SSH_ASKPASS'] = ''
  env['GIT_SSH_COMMAND'] = 'false'
  env['GIT_EXTERNAL_DIFF'] = ''
  env['GIT_PAGER'] = 'cat'
  env['GIT_EDITOR'] = 'false'
  if (opts.extra) {
    for (const [k, v] of Object.entries(opts.extra)) {
      env[k] = v
    }
  }
  return env
}

export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  for (const s of secrets) {
    if (!s || s.length < 4) continue
    out = out.split(s).join('[redacted]')
  }
  // Also scrub standard PAT / Bearer patterns defensively
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted]')
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}/g, '[redacted]')
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, 'https://[redacted]@')
  return out
}

function truncateUtf8Bytes(input: string, maxBytes: number): { text: string; truncated: boolean; bytes: number } {
  const totalBytes = Buffer.byteLength(input, 'utf8')
  if (totalBytes <= maxBytes) return { text: input, truncated: false, bytes: totalBytes }
  let bytes = 0
  let end = 0
  for (const ch of input) {
    const cb = Buffer.byteLength(ch, 'utf8')
    if (bytes + cb > maxBytes) break
    bytes += cb
    end += ch.length
  }
  return { text: input.slice(0, end), truncated: true, bytes }
}

interface ExecGitResult {
  code: number
  stdout: string
  stderr: string
}

export interface GitVerbExecutorOptions {
  homeDir: string
  locations?: ResolvedLocations | undefined
  /** Override root directory for isolated git worktrees (defaults to `<AA_HOME>/worktrees`). */
  worktreesRoot?: string | undefined
  /** Optional explicit list of allowed repository root boundaries (in addition to `worktreesRoot`). */
  allowedRepoRoots?: readonly string[] | undefined
  /** Override git executable path (defaults to `'git'`). */
  gitBinary?: string | undefined
  /** Test hook: override version check output (e.g. `'git version 2.39.0'`) to exercise fail-closed `E_GIT_TOO_OLD`. */
  gitVersionOverride?: string | undefined
  /** Test hook: allow loopback `http://127.0.0.1` remoteUrl for local OAuth push tests. NEVER enabled in production. */
  allowLoopbackHttpRemoteForTest?: boolean | undefined
  timeoutMs?: number | undefined
}

const activeIsolatedHomes = new Set<string>()
let exitCleanupRegistered = false

function registerIsolatedHomeCleanup(dir: string): void {
  activeIsolatedHomes.add(dir)
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true
    process.once('exit', () => {
      for (const d of activeIsolatedHomes) {
        try { rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ }
      }
      activeIsolatedHomes.clear()
    })
  }
}

export class GitVerbExecutor {
  private readonly homeDir: string
  private readonly locations: ResolvedLocations | undefined
  private readonly worktreesRoot: string
  private readonly allowedRepoRoots: readonly string[] | undefined
  private readonly gitBinary: string
  private readonly gitVersionOverride: string | undefined
  private readonly allowLoopbackHttpRemoteForTest: boolean
  private readonly timeoutMs: number
  private isolatedHomeDir: string | undefined

  constructor(opts: GitVerbExecutorOptions) {
    this.homeDir = opts.homeDir
    this.locations = opts.locations
    this.worktreesRoot = opts.worktreesRoot ?? resolveWorktreesRoot(opts.homeDir, opts.locations)
    this.allowedRepoRoots = opts.allowedRepoRoots
    this.gitBinary = opts.gitBinary ?? 'git'
    this.gitVersionOverride = opts.gitVersionOverride
    this.allowLoopbackHttpRemoteForTest = opts.allowLoopbackHttpRemoteForTest === true
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  }

  private ensureIsolatedHome(): string {
    if (!this.isolatedHomeDir) {
      this.isolatedHomeDir = mkdtempSync(join(tmpdir(), 'aa-git-home-'))
      try { chmodSync(this.isolatedHomeDir, 0o700) } catch { /* win32 */ }
      registerIsolatedHomeCleanup(this.isolatedHomeDir)
    }
    return this.isolatedHomeDir
  }

  dispose(): void {
    if (!this.isolatedHomeDir) return
    const dir = this.isolatedHomeDir
    this.isolatedHomeDir = undefined
    activeIsolatedHomes.delete(dir)
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  getWorktreesRoot(): string {
    return this.worktreesRoot
  }

  private execGitRaw(
    args: readonly string[],
    opts: { cwd?: string; extraEnv?: Record<string, string>; secrets?: readonly string[]; timeoutMs?: number; maxBuffer?: number } = {},
  ): Promise<ExecGitResult> {
    const env = buildHardenedGitEnv({
      isolatedHome: this.ensureIsolatedHome(),
      ...(opts.extraEnv ? { extra: opts.extraEnv } : {}),
    })
    const secrets = opts.secrets ?? []
    return new Promise((resolvePromise, rejectPromise) => {
      execFile(
        this.gitBinary,
        [...args],
        {
          cwd: opts.cwd,
          env,
          shell: false,
          encoding: 'utf8',
          maxBuffer: opts.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
          timeout: opts.timeoutMs ?? this.timeoutMs,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const cleanOut = scrubSecrets(String(stdout ?? ''), secrets)
          const cleanErr = scrubSecrets(String(stderr ?? ''), secrets)
          if (!err) {
            resolvePromise({ code: 0, stdout: cleanOut, stderr: cleanErr })
            return
          }
          const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean }
          if (e.code === 'ENOENT') {
            rejectPromise(new ProtocolError('E_GIT_TOO_OLD', 'git binary is not installed or unavailable on this device'))
            return
          }
          if (e.killed) {
            rejectPromise(new ProtocolError('E_TIMEOUT', 'git operation timed out'))
            return
          }
          const numericCode = typeof e.code === 'number' ? e.code : 1
          resolvePromise({ code: numericCode, stdout: cleanOut, stderr: cleanErr })
        },
      )
    })
  }

  private async runGit(
    cwd: string,
    subArgs: readonly string[],
    opts: { extraEnv?: Record<string, string>; secrets?: readonly string[]; allowNonZero?: boolean; timeoutMs?: number } = {},
  ): Promise<ExecGitResult> {
    const res = await this.execGitRaw([...HARDENED_GIT_BASE_ARGS, ...subArgs], {
      cwd,
      extraEnv: opts.extraEnv,
      secrets: opts.secrets,
      timeoutMs: opts.timeoutMs,
    })
    if (res.code !== 0 && !opts.allowNonZero) {
      const msg = (res.stderr || res.stdout || `git exited with code ${res.code}`).trim().slice(0, 1_500)
      throw new ProtocolError('E_VALIDATION', `git command failed: ${msg}`, { exitCode: res.code })
    }
    return res
  }

  /** Layer 1: Enforce `git --version >= 2.45.1` (fail-closed `E_GIT_TOO_OLD`). */
  async assertGitVersion(): Promise<ParsedGitVersion> {
    let rawOutput: string
    if (this.gitVersionOverride !== undefined) {
      rawOutput = this.gitVersionOverride
    } else {
      const res = await this.execGitRaw(['--version'])
      if (res.code !== 0) {
        throw new ProtocolError('E_GIT_TOO_OLD', `failed to query git version: ${res.stderr.trim() || 'unknown error'}`)
      }
      rawOutput = res.stdout
    }
    const parsed = parseGitVersion(rawOutput)
    if (!parsed) {
      throw new ProtocolError('E_GIT_TOO_OLD', `unable to parse git version from "${rawOutput.trim().slice(0, 120)}"`, {
        requiredVersion: MIN_GIT_VERSION.join('.'),
      })
    }
    if (!isGitVersionAtLeast(parsed, MIN_GIT_VERSION)) {
      throw new ProtocolError(
        'E_GIT_TOO_OLD',
        `device git version ${parsed.major}.${parsed.minor}.${parsed.patch} is below required minimum ${MIN_GIT_VERSION.join('.')}`,
        {
          detectedVersion: `${parsed.major}.${parsed.minor}.${parsed.patch}`,
          requiredVersion: MIN_GIT_VERSION.join('.'),
        },
      )
    }
    return parsed
  }

  /** Layer 5: Canonicalize and enforce repository path boundaries. */
  private resolveAndGuardRepoPath(rawRepoPath: string): { canonicalRepoPath: string; repoRoot: string; gitDir: string; commonGitDir: string } {
    const checked = assertDevicePathAllowed(rawRepoPath, {
      homeDir: this.homeDir,
      locations: this.locations,
      mode: 'cwd',
      field: 'repoPath',
    })
    const canonical = checked.canonical
    if (!existsSync(canonical) || !statSync(canonical).isDirectory()) {
      throw new ProtocolError('E_NOT_FOUND', `repository directory does not exist: ${rawRepoPath}`, { repoPath: rawRepoPath })
    }
    const allowedRoots = this.allowedRepoRoots && this.allowedRepoRoots.length > 0
      ? [
          ...this.allowedRepoRoots.map((r) => canonicalizePath(r)),
          canonicalizePath(this.worktreesRoot),
        ]
      : null
    const assertInAllowedRoots = (candidate: string, field: string): void => {
      if (allowedRoots && !allowedRoots.some((root) => isPathWithin(candidate, root))) {
        throw new ProtocolError('E_FORBIDDEN', `${field} escapes allowed workspace boundaries`, { [field]: candidate })
      }
    }
    assertInAllowedRoots(canonical, 'repoPath')

    // Locate `.git` directory or worktree pointer file strictly without following malicious symlinks.
    let dir = canonical
    for (let depth = 0; depth < 32; depth++) {
      const dotGit = join(dir, '.git')
      if (existsSync(dotGit)) {
        const lst = lstatSync(dotGit)
        if (lst.isSymbolicLink()) {
          throw new ProtocolError('E_GIT_UNSAFE_CONFIG', '.git must not be a symbolic link', { path: dotGit })
        }
        if (lst.isDirectory()) {
          const realDir = canonicalizePath(dir)
          const realGitDir = canonicalizePath(dotGit)
          assertInAllowedRoots(realDir, 'repoRoot')
          assertInAllowedRoots(realGitDir, 'gitdir')
          return { canonicalRepoPath: canonical, repoRoot: realDir, gitDir: realGitDir, commonGitDir: realGitDir }
        }
        if (lst.isFile()) {
          if (lst.size > MAX_GITFILE_BYTES) {
            throw new ProtocolError('E_GIT_UNSAFE_CONFIG', '.git pointer file exceeds safety size limit', { path: dotGit })
          }
          const content = readFileSync(dotGit, 'utf8')
          const firstLine = content.split(/\r?\n/, 1)[0] ?? ''
          const m = /^gitdir:\s*(.+?)\s*$/.exec(firstLine)
          if (!m?.[1] || /[\x00-\x1f\x7f]/.test(m[1])) {
            throw new ProtocolError('E_GIT_UNSAFE_CONFIG', 'malformed .git worktree pointer file', { path: dotGit })
          }
          const rawGitDir = isAbsolute(m[1]) ? resolve(m[1]) : resolve(dir, m[1])
          assertDevicePathAllowed(rawGitDir, {
            homeDir: this.homeDir,
            locations: this.locations,
            mode: 'read',
            field: 'gitdir',
          })
          const realGitDir = canonicalizePath(rawGitDir)
          if (!existsSync(realGitDir) || !statSync(realGitDir).isDirectory()) {
            throw new ProtocolError('E_GIT_UNSAFE_CONFIG', 'gitdir target does not exist or is not a directory', { path: dotGit })
          }
          const realDir = canonicalizePath(dir)
          assertInAllowedRoots(realDir, 'repoRoot')
          assertInAllowedRoots(realGitDir, 'gitdir')
          let commonGitDir = realGitDir
          const commondirFile = join(realGitDir, 'commondir')
          if (existsSync(commondirFile)) {
            const cLst = lstatSync(commondirFile)
            if (cLst.isSymbolicLink()) {
              throw new ProtocolError('E_GIT_UNSAFE_CONFIG', 'git commondir pointer must not be a symlink', { path: commondirFile })
            }
            if (!cLst.isFile() || cLst.size > MAX_GITFILE_BYTES) {
              throw new ProtocolError('E_GIT_UNSAFE_CONFIG', 'invalid git commondir pointer file', { path: commondirFile })
            }
            const relCommon = readFileSync(commondirFile, 'utf8').trim()
            if (relCommon) {
              if (/[\x00-\x1f\x7f]/.test(relCommon)) {
                throw new ProtocolError('E_GIT_UNSAFE_CONFIG', 'malformed git commondir pointer', { path: commondirFile })
              }
              const resolvedCommon = isAbsolute(relCommon) ? resolve(relCommon) : resolve(realGitDir, relCommon)
              assertDevicePathAllowed(resolvedCommon, {
                homeDir: this.homeDir,
                locations: this.locations,
                mode: 'read',
                field: 'commondir',
              })
              commonGitDir = canonicalizePath(resolvedCommon)
              if (!existsSync(commonGitDir) || !statSync(commonGitDir).isDirectory()) {
                throw new ProtocolError('E_GIT_UNSAFE_CONFIG', 'commondir target does not exist or is not a directory', { path: commondirFile })
              }
              assertInAllowedRoots(commonGitDir, 'commondir')
            }
          }
          return {
            canonicalRepoPath: canonical,
            repoRoot: realDir,
            gitDir: realGitDir,
            commonGitDir,
          }
        }
      }
      const parent = dirname(dir)
      if (parent === dir) break
      // Never climb outside allowed workspace boundaries looking for an unrelated ancestor `.git`!
      if (allowedRoots && !allowedRoots.some((root) => isPathWithin(parent, root))) break
      dir = parent
    }
    throw new ProtocolError('E_VALIDATION', `directory is not a git repository: ${rawRepoPath}`, { repoPath: rawRepoPath })
  }

  /** Layer 5: Enforce `worktreePath` strictly inside `<AA_HOME>/worktrees/` via `realpath`. */
  private resolveAndGuardWorktreePath(rawWorktreePath: string): string {
    if (!rawWorktreePath || rawWorktreePath.startsWith('-') || rawWorktreePath.includes('\0') || /[\r\n]/.test(rawWorktreePath)) {
      throw new ProtocolError('E_VALIDATION', 'invalid worktreePath')
    }
    if (rawWorktreePath.split(/[\\/]+/).includes('..')) {
      throw new ProtocolError('E_FORBIDDEN', 'worktreePath must not contain ".."')
    }
    const wtRootReal = canonicalizePath(this.worktreesRoot)
    const targetCanonical = canonicalizePath(rawWorktreePath)
    if (!isPathWithin(targetCanonical, wtRootReal) || targetCanonical === wtRootReal) {
      throw new ProtocolError('E_FORBIDDEN', 'worktreePath escapes isolated worktrees root', {
        worktreesRoot: wtRootReal,
        worktreePath: rawWorktreePath,
      })
    }
    // Check every existing ancestor inside BOTH lexical `worktreesRoot` AND canonical `wtRootReal`
    // (handles macOS `/tmp` -> `/private/tmp` callers passing canonical paths with internal symlinks).
    const checkNoSymlinkUnder = (start: string, root: string): void => {
      let probe = resolve(start)
      const rootRes = resolve(root)
      while (probe !== dirname(probe) && isPathWithin(probe, rootRes)) {
        if (probe === rootRes) break
        try {
          if (lstatSync(probe).isSymbolicLink()) {
            throw new ProtocolError('E_FORBIDDEN', 'worktreePath must not traverse symbolic links', { path: probe })
          }
        } catch (e) {
          if (e instanceof ProtocolError) throw e
        }
        probe = dirname(probe)
      }
    }
    checkNoSymlinkUnder(rawWorktreePath, this.worktreesRoot)
    checkNoSymlinkUnder(rawWorktreePath, wtRootReal)
    const relFromReal = relative(wtRootReal, targetCanonical)
    if (relFromReal && !relFromReal.startsWith('..')) {
      checkNoSymlinkUnder(join(wtRootReal, relFromReal), wtRootReal)
    }
    return targetCanonical
  }

  /** Layer 5: Guard relative paths against traversal, option injection, or symlink escape out of `repoRoot`. */
  private guardRepoRelativePaths(repoRoot: string, paths: readonly string[] | undefined): string[] {
    if (!paths || paths.length === 0) return []
    const out: string[] = []
    for (const p of paths) {
      if (!isSafeGitRelPath(p)) {
        throw new ProtocolError('E_VALIDATION', `unsafe relative path "${p}"`, { path: p })
      }
      const joined = resolve(repoRoot, p)
      const canonical = canonicalizePath(joined)
      if (!isPathWithin(canonical, repoRoot)) {
        throw new ProtocolError('E_FORBIDDEN', `relative path "${p}" escapes repository root`, { path: p })
      }
      out.push(p)
    }
    return out
  }

  /** Layer 2: Pre-scan `.git/config`, commondir config, and worktree config before ANY git verb runs. */
  async assertSafeGitConfig(repoRoot: string, gitDir: string, commonGitDir: string): Promise<void> {
    const configFiles = [...new Set([
      join(commonGitDir, 'config'),
      join(gitDir, 'config'),
      join(gitDir, 'config.worktree'),
    ])]
    const existingFiles: string[] = []
    const findings: UnsafeGitConfigFinding[] = []
    for (const cfgPath of configFiles) {
      if (!existsSync(cfgPath)) continue
      const lst = lstatSync(cfgPath)
      if (lst.isSymbolicLink()) {
        throw new ProtocolError('E_GIT_UNSAFE_CONFIG', `refusing symlinked git config file: ${cfgPath}`, {
          configPath: cfgPath,
        })
      }
      if (!lst.isFile()) {
        throw new ProtocolError('E_GIT_UNSAFE_CONFIG', `refusing non-regular git config file: ${cfgPath}`, {
          configPath: cfgPath,
        })
      }
      if (lst.size > MAX_CONFIG_SCAN_BYTES) {
        throw new ProtocolError('E_GIT_UNSAFE_CONFIG', `git config file exceeds safety scan size limit (${MAX_CONFIG_SCAN_BYTES} bytes)`, {
          configPath: cfgPath,
        })
      }
      existingFiles.push(cfgPath)
      const text = readFileSync(cfgPath, 'utf8')
      findings.push(...scanGitConfigText(text, cfgPath))
    }
    if (findings.length > 0) {
      throw new ProtocolError(
        'E_GIT_UNSAFE_CONFIG',
        `repository git config blocked (${findings.map((f) => f.directive).slice(0, 5).join(', ')})`,
        { findings: findings.slice(0, 20) as never },
      )
    }

    // Secondary fail-closed check using Git's own C parser (`git config --list --null --no-includes --file <path>`)
    // on EVERY present config file (including `config.worktree`) to eliminate all parser differentials.
    for (const cfgPath of existingFiles) {
      const cfgCheck = await this.runGit(repoRoot, ['config', '--list', '--null', '--no-includes', '--file', cfgPath], {
        allowNonZero: true,
      })
      if (cfgCheck.code !== 0) {
        throw new ProtocolError(
          'E_GIT_UNSAFE_CONFIG',
          `git failed to parse repository config file "${cfgPath}" (fail-closed): ${cfgCheck.stderr.trim().slice(0, 300)}`,
          { configPath: cfgPath },
        )
      }
      const dynFindings = cfgCheck.stdout.includes('\0')
        ? scanGitConfigNullListOutput(cfgCheck.stdout, cfgPath)
        : scanGitConfigListOutput(cfgCheck.stdout, cfgPath)
      if (dynFindings.length > 0) {
        throw new ProtocolError(
          'E_GIT_UNSAFE_CONFIG',
          `repository git config blocked (${dynFindings.map((f) => f.directive).slice(0, 5).join(', ')})`,
          { findings: dynFindings.slice(0, 20) as never },
        )
      }
    }
  }

  /** Main Layer-6 typed dispatcher. */
  async execute(rawParams: unknown): Promise<DeviceVerbResult> {
    const parsed = DeviceVerbParamsSchema.safeParse(rawParams)
    if (!parsed.success) {
      throw new ProtocolError('E_VALIDATION', 'invalid device verb parameters', {
        issues: parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`),
      })
    }
    const p: DeviceVerbParams = parsed.data

    // Layer 1: Git version >= 2.45.1
    const gitVer = await this.assertGitVersion()

    // Layer 5 + Layer 2: Repo canonicalization + `.git/config` pre-scan
    const { repoRoot, gitDir, commonGitDir } = this.resolveAndGuardRepoPath(p.repoPath)
    await this.assertSafeGitConfig(repoRoot, gitDir, commonGitDir)

    switch (p.verb) {
      case 'git.status':
        return this.execStatus(repoRoot, commonGitDir, gitVer.raw)
      case 'git.diff':
        return this.execDiff(repoRoot, p)
      case 'git.log':
        return this.execLog(repoRoot, p)
      case 'git.branches':
        return this.execBranches(repoRoot, p)
      case 'git.worktree.list':
        return this.execWorktreeList(repoRoot, commonGitDir)
      case 'git.worktree.create':
        return this.execWorktreeCreate(repoRoot, commonGitDir, p)
      case 'git.worktree.remove':
        return this.execWorktreeRemove(repoRoot, p)
      case 'git.commit':
        return this.execCommit(repoRoot, p)
      case 'git.merge':
        return this.execMerge(repoRoot, gitDir, p)
      case 'git.push':
        return this.execPush(repoRoot, p)
      case 'git.pr.prepare':
        return this.execPrPrepare(repoRoot, p)
    }
  }

  private async execStatus(
    repoRoot: string,
    commonGitDir: string,
    gitVersion: string,
  ): Promise<Extract<DeviceVerbResult, { verb: 'git.status' }>> {
    const res = await this.runGit(repoRoot, ['status', '--porcelain=v2', '--branch', '-z'])
    let branch: string | null = null
    let headSha: string | null = null
    let upstream: string | null = null
    let ahead = 0
    let behind = 0
    const files: Array<{ path: string; indexStatus: string; worktreeStatus: string; origPath?: string }> = []

    const entries = res.stdout.split('\0')
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (!entry) continue
      if (entry.startsWith('# branch.oid ')) {
        const oid = entry.slice('# branch.oid '.length).trim()
        headSha = oid === '(initial)' ? null : oid
      } else if (entry.startsWith('# branch.head ')) {
        const b = entry.slice('# branch.head '.length).trim()
        branch = b === '(detached)' ? null : b
      } else if (entry.startsWith('# branch.upstream ')) {
        upstream = entry.slice('# branch.upstream '.length).trim() || null
      } else if (entry.startsWith('# branch.ab ')) {
        const m = /\+(\d+)\s+-(\d+)/.exec(entry)
        if (m) {
          ahead = Number(m[1])
          behind = Number(m[2])
        }
      } else if (entry.startsWith('1 ')) {
        const xy = entry.slice(2, 4)
        // Format: 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
        const parts = entry.split(' ')
        const path = parts.slice(8).join(' ')
        files.push({ path, indexStatus: xy[0] ?? '.', worktreeStatus: xy[1] ?? '.' })
      } else if (entry.startsWith('2 ')) {
        const xy = entry.slice(2, 4)
        const parts = entry.split(' ')
        const path = parts.slice(9).join(' ')
        const origPath = entries[i + 1]
        if (origPath !== undefined) i += 1
        files.push({ path, indexStatus: xy[0] ?? '.', worktreeStatus: xy[1] ?? '.', ...(origPath ? { origPath } : {}) })
      } else if (entry.startsWith('u ')) {
        const xy = entry.slice(2, 4)
        const parts = entry.split(' ')
        const path = parts.slice(10).join(' ')
        files.push({ path, indexStatus: xy[0] ?? 'U', worktreeStatus: xy[1] ?? 'U' })
      } else if (entry.startsWith('? ')) {
        files.push({ path: entry.slice(2), indexStatus: '?', worktreeStatus: '?' })
      }
    }

    return {
      verb: 'git.status',
      repoRoot,
      gitCommonDir: commonGitDir,
      gitVersion,
      branch,
      headSha,
      upstream,
      ahead,
      behind,
      dirty: files.length > 0,
      files,
    }
  }

  private async execDiff(
    repoRoot: string,
    p: Extract<DeviceVerbParams, { verb: 'git.diff' }>,
  ): Promise<Extract<DeviceVerbResult, { verb: 'git.diff' }>> {
    const safePaths = this.guardRepoRelativePaths(repoRoot, p.paths)
    const maxBytes = p.maxBytes ?? DEFAULT_DIFF_MAX_BYTES
    const baseFlags = ['diff', '--no-ext-diff', '--no-textconv', '--no-color']
    if (p.staged) baseFlags.push('--cached')
    if (p.baseRef) {
      if (!isSafeGitRef(p.baseRef)) throw new ProtocolError('E_VALIDATION', 'invalid baseRef')
      baseFlags.push(p.baseRef)
    }
    const pathTail = safePaths.length > 0 ? ['--', ...safePaths] : ['--']

    const [diffRes, statRes] = await Promise.all([
      this.runGit(repoRoot, [...baseFlags, ...pathTail]),
      this.runGit(repoRoot, [...baseFlags, '--stat', ...pathTail]),
    ])
    const capped = truncateUtf8Bytes(diffRes.stdout, maxBytes)
    return {
      verb: 'git.diff',
      repoRoot,
      diff: capped.text,
      stat: statRes.stdout.trim(),
      truncated: capped.truncated,
      bytes: capped.bytes,
    }
  }

  private async execLog(
    repoRoot: string,
    p: Extract<DeviceVerbParams, { verb: 'git.log' }>,
  ): Promise<Extract<DeviceVerbResult, { verb: 'git.log' }>> {
    const limit = Math.min(Math.max(p.limit ?? 20, 1), 200)
    const rangeArgs: string[] = []
    if (p.baseRef && p.ref) {
      rangeArgs.push(`${p.baseRef}..${p.ref}`)
    } else if (p.baseRef) {
      rangeArgs.push(`${p.baseRef}..HEAD`)
    } else if (p.ref) {
      rangeArgs.push(p.ref)
    } else if (p.allBranches) {
      rangeArgs.push('--branches', '--topo-order')
    }
    const fmt = '%x1e%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D'
    const logArgs = [
      'log',
      `--max-count=${limit}`,
      `--format=${fmt}`,
      ...(p.includeStat ? ['--numstat'] : []),
      ...rangeArgs,
      '--',
    ]
    const res = await this.runGit(repoRoot, logArgs, { allowNonZero: true })
    if (res.code !== 0) {
      // Unborn branch with zero commits returns non-zero on `git log`
      if (/does not have any commits yet/i.test(res.stderr)) {
        return { verb: 'git.log', repoRoot, commits: [] }
      }
      throw new ProtocolError('E_VALIDATION', `git log failed: ${res.stderr.trim()}`)
    }
    const commits = res.stdout
      .split('\x1e')
      .map((chunk) => chunk.trim())
      .filter(Boolean)
      .map((chunk) => {
        const lines = chunk.split(/\r?\n/)
        const header = lines[0] ?? ''
        const [
          sha = '',
          shortSha = '',
          subject = '',
          authorName = '',
          authorEmail = '',
          authoredAt = '',
          parentsRaw = '',
          refsRaw = '',
        ] = header.split('\x1f')
        const parents = parentsRaw.trim() ? parentsRaw.trim().split(/\s+/).filter(Boolean) : []
        const refs: string[] = []
        if (refsRaw.trim()) {
          for (const part of refsRaw.split(',')) {
            const tok = part.trim()
            if (!tok) continue
            const headArrow = /^HEAD\s*->\s*(.+)$/.exec(tok)
            if (headArrow?.[1]) {
              refs.push('HEAD', headArrow[1].trim())
            } else if (!tok.startsWith('tag: ')) {
              refs.push(tok)
            } else {
              refs.push(tok)
            }
          }
        }
        const entry: {
          sha: string
          shortSha: string
          subject: string
          authorName: string
          authorEmail: string
          authoredAt: string
          parents: string[]
          refs: string[]
          files?: Array<{ path: string; added: number; removed: number }>
        } = { sha, shortSha, subject, authorName, authorEmail, authoredAt, parents, refs }
        if (p.includeStat) {
          const files: Array<{ path: string; added: number; removed: number }> = []
          for (let i = 1; i < lines.length && files.length < 50; i++) {
            const ln = lines[i]?.trim()
            if (!ln) continue
            const tabParts = ln.split('\t')
            if (tabParts.length < 3) continue
            const added = tabParts[0] === '-' ? 0 : Math.max(0, Number.parseInt(tabParts[0] ?? '0', 10) || 0)
            const removed = tabParts[1] === '-' ? 0 : Math.max(0, Number.parseInt(tabParts[1] ?? '0', 10) || 0)
            const filePath = tabParts.slice(2).join('\t').trim()
            if (filePath) files.push({ path: filePath, added, removed })
          }
          entry.files = files
        }
        return entry
      })
    return { verb: 'git.log', repoRoot, commits }
  }

  private async execBranches(
    repoRoot: string,
    p: Extract<DeviceVerbParams, { verb: 'git.branches' }>,
  ): Promise<Extract<DeviceVerbResult, { verb: 'git.branches' }>> {
    const refs = p.includeRemote ? ['refs/heads', 'refs/remotes'] : ['refs/heads']
    const res = await this.runGit(repoRoot, [
      'for-each-ref',
      '--format=%(HEAD)%09%(refname)%09%(refname:short)%09%(objectname)%09%(upstream:short)',
      ...refs,
    ])
    let currentBranch: string | null = null
    const branches: Array<{ name: string; current: boolean; remote: boolean; headSha: string; upstream?: string | null }> = []
    for (const raw of res.stdout.split(/\r?\n/)) {
      if (!raw.trim()) continue
      const [headMark = '', fullRef = '', shortName = '', sha = '', upstream = ''] = raw.split('\t')
      const current = headMark.trim() === '*'
      const remote = fullRef.startsWith('refs/remotes/')
      if (current) currentBranch = shortName
      branches.push({
        name: shortName,
        current,
        remote,
        headSha: sha,
        upstream: upstream || null,
      })
    }
    return { verb: 'git.branches', repoRoot, currentBranch, branches }
  }

  private async execWorktreeList(
    repoRoot: string,
    commonGitDir: string,
  ): Promise<Extract<DeviceVerbResult, { verb: 'git.worktree.list' }>> {
    const res = await this.runGit(repoRoot, ['worktree', 'list', '--porcelain'])
    const worktrees: Array<{
      path: string
      headSha: string | null
      branch: string | null
      bare: boolean
      detached: boolean
      locked: boolean
      prunable: boolean
    }> = []

    const blocks = res.stdout.trim().split(/\r?\n\r?\n/)
    for (const block of blocks) {
      const lines = block.split(/\r?\n/).filter(Boolean)
      if (lines.length === 0) continue
      let wtPath = ''
      let headSha: string | null = null
      let branch: string | null = null
      let bare = false
      let detached = false
      let locked = false
      let prunable = false
      for (const line of lines) {
        if (line.startsWith('worktree ')) wtPath = line.slice('worktree '.length).trim()
        else if (line.startsWith('HEAD ')) headSha = line.slice('HEAD '.length).trim()
        else if (line.startsWith('branch ')) {
          const ref = line.slice('branch '.length).trim()
          branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
        } else if (line === 'bare') bare = true
        else if (line === 'detached') detached = true
        else if (line === 'locked' || line.startsWith('locked ')) locked = true
        else if (line === 'prunable' || line.startsWith('prunable ')) prunable = true
      }
      if (wtPath) {
        worktrees.push({ path: wtPath, headSha, branch, bare, detached, locked, prunable })
      }
    }
    return { verb: 'git.worktree.list', repoRoot, gitCommonDir: commonGitDir, worktrees }
  }

  private async execWorktreeCreate(
    repoRoot: string,
    commonGitDir: string,
    p: Extract<DeviceVerbParams, { verb: 'git.worktree.create' }>,
  ): Promise<Extract<DeviceVerbResult, { verb: 'git.worktree.create' }>> {
    if (!isSafeGitRef(p.branchName)) {
      throw new ProtocolError('E_VALIDATION', `invalid branchName "${p.branchName}"`)
    }
    const baseRef = p.baseRef ?? 'HEAD'
    if (!isSafeGitRef(baseRef)) {
      throw new ProtocolError('E_VALIDATION', `invalid baseRef "${baseRef}"`)
    }

    // Ensure `<AA_HOME>/worktrees` exists and canonicalize target strictly inside it.
    mkdirSync(this.worktreesRoot, { recursive: true, mode: 0o700 })
    const worktreePath = this.resolveAndGuardWorktreePath(p.worktreePath)
    if (existsSync(worktreePath)) {
      throw new ProtocolError('E_WORKTREE_BUSY', `worktree target path already exists: ${worktreePath}`, {
        worktreePath,
      })
    }

    // Verify baseRef exists (or existingBranch exists and is not checked out elsewhere / protected).
    if (p.existingBranch && !p.detach) {
      if (p.branchName === 'main' || p.branchName === 'master') {
        throw new ProtocolError('E_FORBIDDEN', `refusing to mount protected default branch "${p.branchName}" as a linked worktree`, {
          branchName: p.branchName,
        })
      }
      const branchExists = await this.runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${p.branchName}`], {
        allowNonZero: true,
      })
      if (branchExists.code !== 0) {
        throw new ProtocolError('E_NOT_FOUND', `branch "${p.branchName}" does not exist`, { branchName: p.branchName })
      }
      const listed = await this.execWorktreeList(repoRoot, commonGitDir)
      if (listed.worktrees.some((w) => w.branch === p.branchName)) {
        throw new ProtocolError('E_WORKTREE_BUSY', `branch "${p.branchName}" is already checked out by another worktree`, {
          branchName: p.branchName,
        })
      }
    } else {
      const revCheck = await this.runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`], {
        allowNonZero: true,
      })
      if (revCheck.code !== 0) {
        throw new ProtocolError('E_VALIDATION', `baseRef "${baseRef}" does not resolve to a commit`, { baseRef })
      }

      // Refuse if branch already exists (avoid silently clobbering or hijacking an existing branch).
      if (!p.detach) {
        const branchExists = await this.runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${p.branchName}`], {
          allowNonZero: true,
        })
        if (branchExists.code === 0) {
          throw new ProtocolError('E_WORKTREE_BUSY', `branch "${p.branchName}" already exists`, { branchName: p.branchName })
        }
      }
    }

    // Read-only dirty fork capture: `git stash create` creates a dangling stash commit WITHOUT touching
    // the source working tree, index, or `refs/stash`!
    let dirtyForkStashSha: string | null = null
    if (p.forkDirty) {
      const stashCreate = await this.runGit(repoRoot, ['stash', 'create', 'anywhereai-dirty-fork'], { allowNonZero: true })
      if (stashCreate.code === 0) {
        const sha = stashCreate.stdout.trim()
        if (/^[0-9a-f]{40,64}$/i.test(sha)) {
          dirtyForkStashSha = sha
        }
      }
    }

    // Create parent directory cleanly inside worktreesRoot and double-check canonical path.
    const parentDir = dirname(worktreePath)
    mkdirSync(parentDir, { recursive: true, mode: 0o700 })
    const verifiedTarget = this.resolveAndGuardWorktreePath(worktreePath)

    const addArgs = p.detach
      ? ['worktree', 'add', '--detach', '--', verifiedTarget, baseRef]
      : p.existingBranch
        ? ['worktree', 'add', '--', verifiedTarget, p.branchName]
        : ['worktree', 'add', '-b', p.branchName, '--', verifiedTarget, baseRef]
    const addRes = await this.runGit(repoRoot, addArgs, { allowNonZero: true })
    if (addRes.code !== 0) {
      const msg = (addRes.stderr || addRes.stdout).trim()
      if (/already (checked out|used by worktree|exists)/i.test(msg)) {
        throw new ProtocolError('E_WORKTREE_BUSY', msg, { worktreePath: verifiedTarget, branchName: p.branchName })
      }
      throw new ProtocolError('E_VALIDATION', `git worktree add failed: ${msg}`, { worktreePath: verifiedTarget })
    }

    let dirtyApplied = false
    if (dirtyForkStashSha) {
      // Apply the captured stash commit ONLY inside the brand-new worktree (never modifies source repo!).
      const applyIdx = await this.runGit(verifiedTarget, ['stash', 'apply', '--index', dirtyForkStashSha], {
        allowNonZero: true,
      })
      if (applyIdx.code === 0) {
        dirtyApplied = true
      } else {
        // Reset any partial state from failed `--index` attempt before falling back to plain apply.
        await this.runGit(verifiedTarget, ['reset', '--hard', 'HEAD'], { allowNonZero: true })
        await this.runGit(verifiedTarget, ['clean', '-fd'], { allowNonZero: true })
        const applyPlain = await this.runGit(verifiedTarget, ['stash', 'apply', dirtyForkStashSha], {
          allowNonZero: true,
        })
        if (applyPlain.code === 0) {
          dirtyApplied = true
        } else {
          // Leave brand-new worktree clean rather than littered with conflict markers when reporting dirtyApplied=false.
          await this.runGit(verifiedTarget, ['reset', '--hard', 'HEAD'], { allowNonZero: true })
          await this.runGit(verifiedTarget, ['clean', '-fd'], { allowNonZero: true })
          dirtyApplied = false
        }
      }
    }

    const headRes = await this.runGit(verifiedTarget, ['rev-parse', 'HEAD'], { allowNonZero: true })
    const headSha = headRes.code === 0 ? headRes.stdout.trim() : null

    return {
      verb: 'git.worktree.create',
      repoRoot,
      gitCommonDir: commonGitDir,
      worktreePath: verifiedTarget,
      branchName: p.branchName,
      baseRef,
      headSha,
      dirtyForkStashSha,
      dirtyApplied,
    }
  }

  private async execWorktreeRemove(
    repoRoot: string,
    p: Extract<DeviceVerbParams, { verb: 'git.worktree.remove' }>,
  ): Promise<Extract<DeviceVerbResult, { verb: 'git.worktree.remove' }>> {
    const targetPath = this.resolveAndGuardWorktreePath(p.worktreePath)
    if (canonicalizePath(targetPath) === canonicalizePath(repoRoot)) {
      throw new ProtocolError('E_FORBIDDEN', 'cannot remove the main repository checkout')
    }

    // Confirm target is actually a linked worktree of this repo.
    const listed = await this.execWorktreeList(repoRoot, join(repoRoot, '.git'))
    const match = listed.worktrees.find((w) => canonicalizePath(w.path) === targetPath)
    if (!match) {
      throw new ProtocolError('E_NOT_FOUND', `linked worktree not found: ${targetPath}`, { worktreePath: targetPath })
    }
    if (match.locked && !p.force) {
      throw new ProtocolError('E_WORKTREE_BUSY', 'worktree is locked; unlock or pass force after confirmation', {
        worktreePath: targetPath,
      })
    }

    // Check dirty status when not forced.
    if (!p.force && existsSync(targetPath)) {
      const st = await this.runGit(targetPath, ['status', '--porcelain'], { allowNonZero: true })
      if (st.code === 0 && st.stdout.trim().length > 0) {
        throw new ProtocolError('E_WORKTREE_BUSY', 'worktree has uncommitted changes; explicit confirmation required', {
          worktreePath: targetPath,
          dirty: true,
        })
      }
    }

    // Enforce branch ownership & protect default branches BEFORE removing worktree.
    if (p.deleteBranch) {
      if (p.branchName && (!match.branch || p.branchName !== match.branch)) {
        throw new ProtocolError('E_FORBIDDEN', `refusing to delete branch "${p.branchName}" not checked out by target worktree`, {
          worktreePath: targetPath,
          requestedBranch: p.branchName,
          worktreeBranch: match.branch,
        })
      }
      if (match.branch === 'main' || match.branch === 'master') {
        throw new ProtocolError('E_FORBIDDEN', `refusing to delete protected default branch "${match.branch}"`, {
          worktreePath: targetPath,
          worktreeBranch: match.branch,
        })
      }
    }

    const rmArgs = p.force
      ? ['worktree', 'remove', '--force', '--', targetPath]
      : ['worktree', 'remove', '--', targetPath]
    const rmRes = await this.runGit(repoRoot, rmArgs, { allowNonZero: true })
    if (rmRes.code !== 0) {
      const msg = (rmRes.stderr || rmRes.stdout).trim()
      if (/contains modified or untracked|locked/i.test(msg)) {
        throw new ProtocolError('E_WORKTREE_BUSY', msg, { worktreePath: targetPath })
      }
      throw new ProtocolError('E_VALIDATION', `git worktree remove failed: ${msg}`, { worktreePath: targetPath })
    }

    let branchDeleted = false
    const branchToDelete = match.branch ?? undefined
    if (p.deleteBranch && branchToDelete) {
      if (!isSafeGitRef(branchToDelete)) {
        throw new ProtocolError('E_VALIDATION', `invalid branchName "${branchToDelete}"`)
      }
      const delFlag = p.force ? '-D' : '-d'
      const delRes = await this.runGit(repoRoot, ['branch', delFlag, '--', branchToDelete], { allowNonZero: true })
      branchDeleted = delRes.code === 0
    }

    return {
      verb: 'git.worktree.remove',
      repoRoot,
      worktreePath: targetPath,
      removed: true,
      branchDeleted,
    }
  }

  private async execCommit(
    repoRoot: string,
    p: Extract<DeviceVerbParams, { verb: 'git.commit' }>,
  ): Promise<Extract<DeviceVerbResult, { verb: 'git.commit' }>> {
    const safePaths = this.guardRepoRelativePaths(repoRoot, p.paths)
    if (safePaths.length > 0) {
      await this.runGit(repoRoot, ['add', '--', ...safePaths])
    } else if (p.stageAll) {
      await this.runGit(repoRoot, ['add', '-A'])
    }

    // Check staged changes exist.
    const cachedCheck = await this.runGit(repoRoot, ['diff', '--cached', '--quiet'], { allowNonZero: true })
    if (cachedCheck.code === 0) {
      throw new ProtocolError('E_VALIDATION', 'no staged changes to commit')
    }

    // Because GIT_CONFIG_GLOBAL=/dev/null hides global identity, check local identity and supply clean defaults if absent.
    const localName = (await this.runGit(repoRoot, ['config', '--local', '--get', 'user.name'], { allowNonZero: true })).stdout.trim()
    const localEmail = (await this.runGit(repoRoot, ['config', '--local', '--get', 'user.email'], { allowNonZero: true })).stdout.trim()
    const authorName = p.authorName ?? (localName || 'AnywhereAI')
    const authorEmail = p.authorEmail ?? (localEmail || 'anywhereai@local')

    const commitRes = await this.runGit(repoRoot, [
      '-c', `user.name=${authorName}`,
      '-c', `user.email=${authorEmail}`,
      'commit',
      '-m', p.message,
      '--',
    ])
    const shaRes = await this.runGit(repoRoot, ['rev-parse', 'HEAD'])
    const branchRes = await this.runGit(repoRoot, ['symbolic-ref', '--short', 'HEAD'], { allowNonZero: true })

    return {
      verb: 'git.commit',
      repoRoot,
      branch: branchRes.code === 0 ? branchRes.stdout.trim() : null,
      commitSha: shaRes.stdout.trim(),
      summary: commitRes.stdout.trim().slice(0, 500),
    }
  }

  /** Hardened fail-closed local merge (`git merge --no-ff --no-edit`), aborting cleanly on conflict or dirty target. */
  private async execMerge(
    repoRoot: string,
    gitDir: string,
    p: Extract<DeviceVerbParams, { verb: 'git.merge' }>,
  ): Promise<Extract<DeviceVerbResult, { verb: 'git.merge' }>> {
    if (!isSafeGitRef(p.sourceBranch)) {
      throw new ProtocolError('E_VALIDATION', `invalid sourceBranch "${p.sourceBranch}"`)
    }
    if (p.targetBranch && !isSafeGitRef(p.targetBranch)) {
      throw new ProtocolError('E_VALIDATION', `invalid targetBranch "${p.targetBranch}"`)
    }
    // Fail closed if another merge/rebase/cherry-pick is already in progress so we NEVER abort a user's manual operation!
    for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply']) {
      if (existsSync(join(gitDir, marker))) {
        throw new ProtocolError('E_WORKTREE_BUSY', `repository already has an in-progress git operation (${marker}); refusing to merge`, {
          marker,
          repoRoot,
        })
      }
    }
    const status = await this.execStatus(repoRoot, join(repoRoot, '.git'), 'verified')
    if (status.dirty) {
      throw new ProtocolError(
        'E_WORKTREE_BUSY',
        'target checkout has uncommitted changes; commit or clean before merging',
        { dirty: true, repoRoot },
      )
    }
    if (!status.branch) {
      throw new ProtocolError('E_WORKTREE_BUSY', 'target checkout is on a detached HEAD; refusing to merge', {
        repoRoot,
      })
    }
    const targetBranch = p.targetBranch ?? status.branch
    if (status.branch !== targetBranch) {
      throw new ProtocolError(
        'E_WORKTREE_BUSY',
        `target checkout is currently on "${status.branch}", expected "${targetBranch}"`,
        { currentBranch: status.branch, targetBranch },
      )
    }
    if (p.sourceBranch === targetBranch) {
      throw new ProtocolError('E_VALIDATION', `cannot merge branch "${p.sourceBranch}" into itself`)
    }
    const srcCheck = await this.runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${p.sourceBranch}`], {
      allowNonZero: true,
    })
    if (srcCheck.code !== 0) {
      throw new ProtocolError('E_NOT_FOUND', `source branch "${p.sourceBranch}" does not exist`, {
        sourceBranch: p.sourceBranch,
      })
    }

    const localName = (await this.runGit(repoRoot, ['config', '--local', '--get', 'user.name'], { allowNonZero: true })).stdout.trim()
    const localEmail = (await this.runGit(repoRoot, ['config', '--local', '--get', 'user.email'], { allowNonZero: true })).stdout.trim()
    const authorName = p.authorName ?? (localName || 'AnywhereAI')
    const authorEmail = p.authorEmail ?? (localEmail || 'anywhereai@local')
    const mergeMsg = p.message ?? `Merge branch '${p.sourceBranch}' into ${targetBranch}`

    const mergeArgs = [
      '-c', `user.name=${authorName}`,
      '-c', `user.email=${authorEmail}`,
      'merge',
      ...(p.noFf !== false ? ['--no-ff'] : []),
      '--no-edit',
      '-m', mergeMsg,
      '--',
      p.sourceBranch,
    ]
    const mergeRes = await this.runGit(repoRoot, mergeArgs, { allowNonZero: true })
    if (mergeRes.code !== 0) {
      await this.runGit(repoRoot, ['merge', '--abort'], { allowNonZero: true }).catch(() => undefined)
      const msg = (mergeRes.stderr || mergeRes.stdout || 'merge conflict').trim().slice(0, 1_000)
      throw new ProtocolError(
        'E_WORKTREE_BUSY',
        `merge failed and was aborted cleanly: ${msg}`,
        { conflict: true, sourceBranch: p.sourceBranch, targetBranch },
      )
    }

    const shaRes = await this.runGit(repoRoot, ['rev-parse', 'HEAD'])
    return {
      verb: 'git.merge',
      repoRoot,
      sourceBranch: p.sourceBranch,
      targetBranch,
      mergeCommitSha: shaRes.stdout.trim(),
      merged: true,
      summary: (mergeRes.stdout || mergeRes.stderr || `Merged ${p.sourceBranch} into ${targetBranch}`).trim().slice(0, 500),
    }
  }

  /** Layer 4: Push with explicit HTTPS URL and ephemeral `GIT_ASKPASS` (ZERO creds in argv/URL/.git/config/logs). */
  private async execPush(
    repoRoot: string,
    p: Extract<DeviceVerbParams, { verb: 'git.push' }>,
  ): Promise<Extract<DeviceVerbResult, { verb: 'git.push' }>> {
    if (!isSafeGitRemoteUrl(p.remoteUrl, { allowLoopbackHttp: this.allowLoopbackHttpRemoteForTest })) {
      throw new ProtocolError('E_FORBIDDEN', 'remoteUrl must be an explicit HTTPS URL with no embedded credentials or private/loopback host')
    }
    if (!this.allowLoopbackHttpRemoteForTest) {
      const host = new URL(p.remoteUrl).hostname.replace(/^\[|\]$/g, '')
      if (isPrivateOrLoopbackHost(host)) {
        throw new ProtocolError('E_FORBIDDEN', 'remoteUrl host targets a private, loopback, or metadata network')
      }
      try {
        const resolved = await dnsLookup(host, { all: true })
        for (const rec of resolved) {
          if (isPrivateOrLoopbackHost(rec.address)) {
            throw new ProtocolError('E_FORBIDDEN', 'remoteUrl resolves to a private, loopback, or metadata IP address')
          }
        }
      } catch (err) {
        if (err instanceof ProtocolError) throw err
        // Fail closed on unresolvable host when invoking real git; allow offline custom test shims.
        if (this.gitBinary === 'git') {
          throw new ProtocolError('E_FORBIDDEN', `unable to resolve remoteUrl host "${host}" for SSRF check`)
        }
      }
    }
    if (!isSafeGitRef(p.branchName)) {
      throw new ProtocolError('E_VALIDATION', `invalid branchName "${p.branchName}"`)
    }
    const remoteBranch = p.remoteBranch ?? p.branchName
    if (!isSafeGitRef(remoteBranch)) {
      throw new ProtocolError('E_VALIDATION', `invalid remoteBranch "${remoteBranch}"`)
    }

    let askpassDir: string | undefined
    const extraEnv: Record<string, string> = {}
    const secrets: string[] = []
    if (p.oauthToken) {
      secrets.push(p.oauthToken)
      askpassDir = mkdtempSync(join(tmpdir(), 'aa-git-askpass-'))
      try { chmodSync(askpassDir, 0o700) } catch { /* win32 */ }
      const scriptPath = join(askpassDir, process.platform === 'win32' ? 'askpass.cmd' : 'askpass.sh')
      // Token NEVER appears in the script file on disk — only read at runtime from ephemeral child env.
      const scriptBody = process.platform === 'win32'
        ? '@echo off\r\necho %1 | findstr /I "Username" >nul && (echo %AA_GIT_OAUTH_USER%) || (echo %AA_GIT_OAUTH_TOKEN%)\r\n'
        : '#!/bin/sh\ncase "$1" in\n  *[Uu]sername*) printf "%s\\n" "$AA_GIT_OAUTH_USER" ;;\n  *) printf "%s\\n" "$AA_GIT_OAUTH_TOKEN" ;;\nesac\n'
      writeFileSync(scriptPath, scriptBody, { mode: 0o700 })
      try { chmodSync(scriptPath, 0o700) } catch { /* win32 */ }
      extraEnv['GIT_ASKPASS'] = scriptPath
      extraEnv['AA_GIT_OAUTH_USER'] = p.oauthUsername || 'x-access-token'
      extraEnv['AA_GIT_OAUTH_TOKEN'] = p.oauthToken
    }

    try {
      const refspec = `refs/heads/${p.branchName}:refs/heads/${remoteBranch}`
      const askpassOverride = extraEnv['GIT_ASKPASS'] ? ['-c', `core.askPass=${extraEnv['GIT_ASKPASS']}`] : []
      const testHttpOverride = this.allowLoopbackHttpRemoteForTest && p.remoteUrl.toLowerCase().startsWith('http://')
        ? ['-c', 'protocol.http.allow=always']
        : []
      const pushArgs = [...testHttpOverride, ...askpassOverride, 'push', ...(p.setUpstream ? ['--set-upstream'] : []), '--', p.remoteUrl, refspec]
      const res = await this.runGit(repoRoot, pushArgs, {
        extraEnv,
        secrets,
        allowNonZero: true,
        timeoutMs: Math.max(this.timeoutMs, 60_000),
      })
      if (res.code !== 0) {
        const cleanMsg = scrubSecrets((res.stderr || res.stdout || 'git push failed').trim(), secrets).slice(0, 1_500)
        throw new ProtocolError('E_VALIDATION', `git push failed: ${cleanMsg}`, { exitCode: res.code })
      }
      return {
        verb: 'git.push',
        repoRoot,
        branchName: p.branchName,
        remoteBranch,
        pushed: true,
        summary: scrubSecrets((res.stderr || res.stdout || 'pushed').trim(), secrets).slice(0, 500),
      }
    } finally {
      if (askpassDir) {
        try { rmSync(askpassDir, { recursive: true, force: true }) } catch { /* best-effort */ }
      }
    }
  }

  private async execPrPrepare(
    repoRoot: string,
    p: Extract<DeviceVerbParams, { verb: 'git.pr.prepare' }>,
  ): Promise<Extract<DeviceVerbResult, { verb: 'git.pr.prepare' }>> {
    if (!isSafeGitRef(p.baseRef)) {
      throw new ProtocolError('E_VALIDATION', `invalid baseRef "${p.baseRef}"`)
    }
    const status = await this.execStatus(repoRoot, join(repoRoot, '.git'), 'verified')
    const headBranch = p.headBranch ?? status.branch
    if (!headBranch || !isSafeGitRef(headBranch)) {
      throw new ProtocolError('E_VALIDATION', 'cannot prepare PR from detached HEAD without explicit headBranch')
    }
    const headShaRes = await this.runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${headBranch}^{commit}`])
    const headSha = headShaRes.stdout.trim()

    const countRes = await this.runGit(repoRoot, ['rev-list', '--left-right', '--count', `${p.baseRef}...${headBranch}`])
    const [behindStr = '0', aheadStr = '0'] = countRes.stdout.trim().split(/\s+/)
    const behind = Number(behindStr) || 0
    const ahead = Number(aheadStr) || 0

    const logRes = await this.execLog(repoRoot, {
      verb: 'git.log',
      repoPath: repoRoot,
      baseRef: p.baseRef,
      ref: headBranch,
      limit: 50,
    })

    const maxBytes = p.maxDiffBytes ?? DEFAULT_DIFF_MAX_BYTES
    const [diffRes, statRes] = await Promise.all([
      this.runGit(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', `${p.baseRef}...${headBranch}`, '--']),
      this.runGit(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--stat', `${p.baseRef}...${headBranch}`, '--']),
    ])
    const capped = truncateUtf8Bytes(diffRes.stdout, maxBytes)

    return {
      verb: 'git.pr.prepare',
      repoRoot,
      baseRef: p.baseRef,
      headBranch,
      headSha,
      ahead,
      behind,
      dirty: status.dirty,
      commits: logRes.commits,
      stat: statRes.stdout.trim(),
      diff: capped.text,
      diffTruncated: capped.truncated,
    }
  }
}
