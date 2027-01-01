/**
 * Pure `ssh -T` stdio transport for running remote agent CLIs (Claude, Codex, 22+ ACP CLIs)
 * and POSIX workspace/probe helpers on remote hosts (e.g. my-server, cloud VMs, lab servers).
 *
 * Strict compliance & security invariants:
 *  - NEVER uses SSH port forwarding (`-L`, `-R`, `-D`, `-W`, LocalForward, RemoteForward, DynamicForward).
 *  - ALWAYS passes `-o BatchMode=yes -o ClearAllForwardings=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=12`.
 *  - NEVER reads or logs SSH private key contents or stores plaintext passwords.
 *  - Strictly validates every host/user/port/path parameter (rejects leading `-`, whitespace, NUL, control chars).
 *  - Requires ZERO daemon, Node.js, or port installation on the remote host.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CliCompatStatus, CliProbeStatus } from '@anywhereai/protocol'
import { spawnSupervisedProcess, type SupervisedProcess } from '../runtime/supervisor.ts'
import { PersistentSshProcess, type PersistentBridgeTuning } from './ssh-persistent-bridge.ts'
import {
  ACP_LAUNCH_SPECS,
  commandsForAcpSpec,
  isBundledDshRuntimePath,
  resolveAllAcpSpecs,
  type AcpAgentSpec,
  type AcpNamesakePolicy,
  type CustomAcpAgentConfig,
} from '../adapters/acp-dialects.ts'
import {
  compileVersionPattern,
  resolveStructuredMinimumPolicy,
  resolveStructuredProfile,
  resolveVersionedAcpSpec,
  type AgentProfileConfig,
} from '../adapters/agent-profiles.ts'
import { buildVersionProbeArgs, getStructuredCliSpec, STRUCTURED_CLI_SPECS } from '../adapters/cli-specs.ts'
import {
  evaluateCliVersionCompat,
  isAntigravityIdeLauncher,
  isVsCodeCopilotShim,
  parseAgentCliVersion,
  sanitizeEngineVersion,
  type AgentCliMinimumVersionPolicy,
} from '../adapters/cli-version.ts'
import { listCustomStructuredProfiles } from '../adapters/registry.ts'
import type { RemoteExecResult, RemoteExecutableResolveOptions, RemoteSpawnTransport } from '../adapters/types.ts'

export interface SshTargetConfig {
  id: string
  displayName: string
  /** SSH config alias (e.g. `my-server`) or hostname/IP. */
  host: string
  user?: string | undefined
  port?: number | undefined
  identityFile?: string | undefined
  sshConfigPath?: string | undefined
  /** Override `ssh` executable (used in automated tests with a fake SSH shim). */
  sshBinary?: string | undefined
  /** Directory for OpenSSH ControlMaster sockets (optional; POSIX only). */
  controlDir?: string | undefined
  /** Disable ControlMaster multiplexing (recommended for test shims or restricted hosts). */
  disableControlMaster?: boolean | undefined
  /** Disable the detached Python 3 persistent stdio bridge for long-lived remote agents (fallback to raw `ssh -T`). */
  disablePersistentBridge?: boolean | undefined
  /** Optional timing/buffer tuning for persistent SSH bridges. */
  persistentBridgeTuning?: PersistentBridgeTuning | undefined
  /** Optional diagnostic logger for SSH transport & bridge reconnect events. */
  log?: ((level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void) | undefined
}

export interface RemoteProbedAgent {
  id: string
  name: string
  command: string
  transport: 'sdk' | 'app-server' | 'acp' | 'cli'
  installed: boolean
  path?: string
  version?: string
  compatStatus?: CliCompatStatus
  minimumVersion?: string
  compatWarning?: string
  upgradeHint?: string
  probeStatus?: CliProbeStatus
  custom?: boolean
}

export interface RemoteHostProbeResult {
  ok: boolean
  host: string
  hostname?: string
  platform: 'linux' | 'macos' | 'windows'
  osName?: string
  arch?: string
  home?: string
  defaultCwd?: string
  /** True when the remote host has an Antigravity Desktop / Hub Server conversation store (`~/.gemini/antigravity`). */
  hasAntigravityDesktop?: boolean
  agents: RemoteProbedAgent[]
  latencyMs: number
  error?: string
}

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,253}$/
const USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

/** Strictly single-quote any argument for POSIX `/bin/sh`. */
export function shellQuote(arg: string): string {
  if (arg === '') return "''"
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/**
 * Quote a remote command or filesystem path for POSIX `/bin/sh`, expanding a leading `~` or `~/`
 * against `$HOME` (instead of disabling tilde expansion via `'~/...'`).
 */
export function shellQuoteRemotePath(arg: string): string {
  if (arg === '~') return '"$HOME"'
  if (arg.startsWith('~/')) return `"$HOME/"${shellQuote(arg.slice(2))}`
  return shellQuote(arg)
}

/** Validate an SSH target configuration before ever spawning `ssh`. */
export function validateSshTarget(cfg: SshTargetConfig): SshTargetConfig {
  const host = cfg.host?.trim() ?? ''
  if (!host || host.startsWith('-') || !HOST_RE.test(host)) {
    throw Object.assign(new Error(`Invalid SSH host: ${host || '(empty)'}`), { code: 'E_VALIDATION' })
  }
  const user = cfg.user?.trim() || undefined
  if (user !== undefined && (user.startsWith('-') || !USER_RE.test(user))) {
    throw Object.assign(new Error(`Invalid SSH user: ${user}`), { code: 'E_VALIDATION' })
  }
  const port = cfg.port
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
    throw Object.assign(new Error(`Invalid SSH port: ${String(port)}`), { code: 'E_VALIDATION' })
  }
  const identityFile = cfg.identityFile?.trim() || undefined
  if (identityFile !== undefined && (identityFile.startsWith('-') || /[\r\n\0]/.test(identityFile))) {
    throw Object.assign(new Error('Invalid SSH identityFile path'), { code: 'E_VALIDATION' })
  }
  const sshConfigPath = cfg.sshConfigPath?.trim() || undefined
  if (sshConfigPath !== undefined && (sshConfigPath.startsWith('-') || /[\r\n\0]/.test(sshConfigPath))) {
    throw Object.assign(new Error('Invalid SSH config path'), { code: 'E_VALIDATION' })
  }
  const displayName = (cfg.displayName?.trim() || host).replace(/[\r\n\0]/g, ' ').slice(0, 100)
  return {
    ...cfg,
    host,
    displayName,
    ...(user ? { user } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(identityFile ? { identityFile } : {}),
    ...(sshConfigPath ? { sshConfigPath } : {}),
  }
}

export function sshDestination(target: SshTargetConfig): string {
  const clean = validateSshTarget(target)
  return clean.user ? `${clean.user}@${clean.host}` : clean.host
}

const MAX_CONTROL_PATH_BYTES = 80 // macOS sun_path is 104 bytes; OpenSSH appends a 17-char temp suffix on bind()

function ensurePrivateSocketDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return false
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false
    try { chmodSync(dir, 0o700) } catch { /* ignore */ }
    return true
  } catch {
    return false
  }
}

/**
 * Resolve a safe OpenSSH `ControlPath` that NEVER contains whitespace/quotes (which OpenSSH splits in `-o ControlPath=...`)
 * and stays strictly within macOS's 104-byte Unix domain socket `sun_path` ceiling (leaving headroom for OpenSSH's mux suffix).
 */
export function resolveSshControlPath(controlDir: string | undefined, target: SshTargetConfig): string | undefined {
  if (!controlDir || target.disableControlMaster || process.platform === 'win32') return undefined
  const key = `${target.user ?? ''}@${target.host}:${String(target.port ?? '')}:${target.sshConfigPath ?? ''}`
  const sockName = `c-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'u'
  const candidates = [controlDir, `/tmp/aa-ssh-${uid}`, join(tmpdir(), `aa-ssh-${uid}`)]
  for (const dir of candidates) {
    if (!dir || /[\s"'\r\n\0]/.test(dir)) continue
    const full = join(dir, sockName)
    if (Buffer.byteLength(full, 'utf8') > MAX_CONTROL_PATH_BYTES) continue
    if (ensurePrivateSocketDir(dir)) return full
  }
  return undefined
}

/**
 * Build hardened OpenSSH CLI arguments.
 * Guarantees ZERO port forwarding (`ClearAllForwardings=yes`, never `-L/-R/-D`) and non-interactive `BatchMode=yes`.
 */
export function buildSshBaseArgs(
  target: SshTargetConfig,
  opts: {
    tty?: boolean
    connectTimeoutSec?: number
    disableControlMaster?: boolean
    serverAliveIntervalSec?: number
    serverAliveCountMax?: number
  } = {},
): string[] {
  const clean = validateSshTarget(target)
  const aliveInterval = opts.serverAliveIntervalSec ?? 15
  const aliveCount = opts.serverAliveCountMax ?? 12
  const args: string[] = [
    opts.tty ? '-tt' : '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ClearAllForwardings=yes',
    '-o', `ConnectTimeout=${String(opts.connectTimeoutSec ?? 10)}`,
    '-o', `ServerAliveInterval=${String(aliveInterval)}`,
    '-o', `ServerAliveCountMax=${String(aliveCount)}`,
  ]
  if (clean.sshConfigPath) args.push('-F', clean.sshConfigPath)
  if (clean.port !== undefined) args.push('-p', String(clean.port))
  if (clean.identityFile) args.push('-i', clean.identityFile)
  const effectiveDisableMux = opts.disableControlMaster === true || clean.disableControlMaster === true
  const controlPath = effectiveDisableMux ? undefined : resolveSshControlPath(clean.controlDir, clean)
  if (controlPath) {
    args.push('-o', 'ControlMaster=auto', '-o', 'ControlPersist=600', '-o', `ControlPath=${controlPath}`)
  } else if (effectiveDisableMux || clean.controlDir !== undefined) {
    // Explicitly override any `Host * ControlMaster auto` in the user's `~/.ssh/config` so disabled or
    // fallback connections never leak unmanaged mux sockets/daemons into `~/.ssh/`.
    args.push('-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no')
  }
  return args
}

function buildRemoteAgentBinDirs(): string {
  const dirs: string[] = []
  const seen = new Set<string>()
  const push = (raw: string): void => {
    const norm = raw.replace(/\\/g, '/').trim()
    if (!norm || /[\r\n\0:'"]/.test(norm)) return
    if (norm.includes('/AppData/')) return
    if (!norm.startsWith('$HOME/') && !norm.startsWith('/')) return
    if (seen.has(norm)) return
    seen.add(norm)
    dirs.push(norm)
  }
  // Structured CLIs & remote macOS app bundles (always included for macOS remotes regardless of local OS)
  for (const dir of [
    '$HOME/.local/bin',
    '$HOME/.claude/local',
    '$HOME/.claude/bin',
    '$HOME/.codex/bin',
    '$HOME/Library/Application Support/Antigravity/bin',
    '/Applications/Cursor.app/Contents/Resources/app/bin',
  ]) {
    push(dir)
  }
  // Dynamically derive all built-in ACP install dirs from ACP_LAUNCH_SPECS with an empty env
  // so local machine env vars (e.g. GROK_HOME / HERMES_HOME) never leak into remote POSIX PATH probes.
  for (const spec of ACP_LAUNCH_SPECS) {
    if (!spec.installDirs) continue
    for (const dir of spec.installDirs('$HOME', {})) {
      push(dir)
    }
  }
  // Shared POSIX toolchain & package manager bin dirs
  for (const dir of [
    '$HOME/.volta/bin',
    '$HOME/.bun/bin',
    '$HOME/.npm/node_modules/bin',
    '$HOME/.npm/bin',
    '$HOME/.npm-global/bin',
    '$HOME/.local/share/pnpm',
    '$HOME/Library/pnpm',
    '$HOME/.yarn/bin',
    '$HOME/.config/yarn/global/node_modules/.bin',
    '$HOME/.fnm/aliases/default/bin',
    '$HOME/.local/share/fnm/aliases/default/bin',
    '$HOME/.asdf/shims',
    '$HOME/.local/share/mise/shims',
    '$HOME/.pyenv/shims',
    '$HOME/.cargo/bin',
    '$HOME/go/bin',
    '$HOME/bin',
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
  ]) {
    push(dir)
  }
  return dirs.join(':')
}

const REMOTE_AGENT_BIN_DIRS = buildRemoteAgentBinDirs()

const REMOTE_PATH_PREAMBLE =
  `export PATH="$PATH:${REMOTE_AGENT_BIN_DIRS}"; if [ -d "$HOME/.nvm/versions/node" ]; then _aa_nvm=$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | awk '{k=$0; sub(/^[vV]/,"",k); print k"\\t"$0}' | sort -t. -k1,1nr -k2,2nr -k3,3nr | cut -f2- | while IFS= read -r _aa_v; do [ -d "$HOME/.nvm/versions/node/$_aa_v/bin" ] && printf '%s:' "$HOME/.nvm/versions/node/$_aa_v/bin"; done); [ -n "$_aa_nvm" ] && PATH="$PATH:\${_aa_nvm%:}"; fi; export PATH`

/** Build an interactive login shell command for `ssh -tt` with agent CLI install dirs (and .nvm versions) preserved on PATH. */
export function buildRemoteTerminalCommand(cwd: string, extraDirs?: readonly string[]): string {
  const parts: string[] = [REMOTE_PATH_PREAMBLE]
  if (extraDirs && extraDirs.length > 0) {
    const safeDirs = [...new Set(extraDirs.filter((d) => d && !/[\r\n\0]/.test(d)))].map(shellQuoteRemotePath).join(':')
    if (safeDirs) parts.push(`export PATH="$PATH":${safeDirs}`)
  }
  parts.push(`cd ${shellQuoteRemotePath(cwd)} && exec "\${SHELL:-/bin/sh}" -l`)
  return parts.join('; ')
}

// Portable per-command timeout helper: GNU timeout -> Homebrew gtimeout -> perl -> python3 -> POSIX sh watchdog.
// Prevents a single hanging CLI on macOS remotes (which lack GNU timeout) from stalling the entire 25s host probe.
// The POSIX sh fallback records the sleep child PID and kills it via TERM trap so fast commands leave zero orphan sleep processes.
const REMOTE_TIMEOUT_SETUP =
  '_aa_to=""; command -v timeout >/dev/null 2>&1 && _aa_to=timeout || { command -v gtimeout >/dev/null 2>&1 && _aa_to=gtimeout; }; _aa_run_to() { _t="$1"; shift; if [ -n "$_aa_to" ]; then "$_aa_to" "$_t" "$@"; return $?; fi; if command -v perl >/dev/null 2>&1; then perl -e \'my $t=shift; my $pid=fork(); if(!defined $pid){exit 125} if($pid==0){setpgrp(0,0); exec @ARGV or exit 127} $SIG{ALRM}=sub{kill "KILL", -$pid; kill "KILL", $pid; exit 124}; alarm $t; waitpid($pid,0); my $s=$?; exit(($s & 127) ? 128 + ($s & 127) : ($s >> 8))\' "$_t" "$@"; return $?; fi; if command -v python3 >/dev/null 2>&1; then python3 -c \'import os,signal,subprocess,sys; t=float(sys.argv[1]); p=subprocess.Popen(sys.argv[2:],start_new_session=True); exec("try:\\n sys.exit(p.wait(timeout=t))\\nexcept subprocess.TimeoutExpired:\\n try: os.killpg(p.pid,signal.SIGKILL)\\n except Exception: p.kill()\\n sys.exit(124)")\' "$_t" "$@"; return $?; fi; "$@" & _aa_cp=$!; ( _aa_sp=""; trap \'[ -n "$_aa_sp" ] && kill "$_aa_sp" 2>/dev/null; exit 0\' TERM INT; kill -0 "$_aa_cp" 2>/dev/null || exit 0; sleep "$_t" & _aa_sp=$!; wait "$_aa_sp" 2>/dev/null || exit 0; kill -TERM "$_aa_cp" 2>/dev/null || exit 0; sleep 1 & _aa_sp=$!; wait "$_aa_sp" 2>/dev/null || exit 0; kill -KILL "$_aa_cp" 2>/dev/null ) </dev/null >/dev/null 2>&1 & _aa_wp=$!; wait "$_aa_cp" 2>/dev/null; _aa_rc=$?; kill "$_aa_wp" 2>/dev/null; wait "$_aa_wp" 2>/dev/null; return "$_aa_rc"; }'

// Mirrors `env.ts` `buildShellPathProbeCommand`: fish stores `$PATH` as a list, so join with `:` via `(string join : $PATH)`.
const REMOTE_LOGIN_PATH_SNIPPET =
  '_aa_sh="${SHELL:-/bin/sh}"; _aa_lto=""; command -v timeout >/dev/null 2>&1 && _aa_lto=timeout || { command -v gtimeout >/dev/null 2>&1 && _aa_lto=gtimeout; }; if [ -x "$_aa_sh" ]; then case "$_aa_sh" in */fish|fish) _aa_pc=\'printf "__AA_RPATH_S__%s__AA_RPATH_E__" (string join : $PATH)\' ;; *) _aa_pc=\'printf "__AA_RPATH_S__%s__AA_RPATH_E__" "$PATH"\' ;; esac; if [ -n "$_aa_lto" ]; then _aa_lp=$("$_aa_lto" 3 "$_aa_sh" -lc "$_aa_pc" </dev/null 2>/dev/null || true); else _aa_lp=$(_aa_run_to 3 "$_aa_sh" -lc "$_aa_pc" </dev/null 2>/dev/null || true); fi; case "$_aa_lp" in *__AA_RPATH_S__*__AA_RPATH_E__*) _aa_lp=${_aa_lp#*__AA_RPATH_S__}; _aa_lp=${_aa_lp%%__AA_RPATH_E__*}; if [ -n "$_aa_lp" ]; then export PATH="$_aa_lp:$PATH"; printf \'RPATH\\t%s\\n\' "$_aa_lp"; fi ;; esac; fi'

/**
 * Wrap a POSIX `sh` script so it executes cleanly under ANY remote user login shell
 * (`/bin/sh`, `dash`, `bash`, `zsh`, `fish`, `csh`, `tcsh`) while preserving outer `stdin`.
 * The single-quoted body contains strictly `[A-Za-z0-9+/= ]` + POSIX tokens with zero `'`, `\`, `!`, or newlines.
 */
export function wrapPosixScriptForAnyRemoteShell(script: string): string {
  const b64 = Buffer.from(script, 'utf8').toString('base64')
  return `exec /bin/sh -c 'eval "$(printf %s ${b64} | (base64 -d 2>/dev/null || base64 -D 2>/dev/null || openssl base64 -d -A 2>/dev/null))"'`
}

// Define path/seen helper functions OUTSIDE `$(...)` so macOS Bash 3.2 `/bin/sh` never misparses `case ... )` inside command substitution.
// Resolve remote symlink targets (`readlink`) inside `_aa_skip_agy` and `_aa_skip_cop` without ever consulting the local filesystem.
const REMOTE_PROBE_FILTER_FNS = [
  '_aa_chk_seen() { case "$1" in *":$2:"*) return 0 ;; esac; return 1; }',
  '_aa_skip_dsh() { case "$1" in */dsh-runtime/*|*/runtime/node_modules/@deepseek-ai/dsh*|*/runtime/node_modules/.bin/dsh) return 0 ;; esac; return 1; }',
  '_aa_skip_agy() { case "$1" in *.[Aa][Pp][Pp]/[Cc][Oo][Nn][Tt][Ee][Nn][Tt][Ss]/[Mm][Aa][Cc][Oo][Ss]/*) return 0 ;; esac; _aa_rp=$(readlink -f "$1" 2>/dev/null || readlink "$1" 2>/dev/null || true); case "$_aa_rp" in *.[Aa][Pp][Pp]/[Cc][Oo][Nn][Tt][Ee][Nn][Tt][Ss]/[Mm][Aa][Cc][Oo][Ss]/*) return 0 ;; esac; return 1; }',
  '_aa_skip_cop() { case "$1" in */.vscode/extensions/*|*/.vscode-insiders/extensions/*) return 0 ;; esac; _aa_rp=$(readlink -f "$1" 2>/dev/null || readlink "$1" 2>/dev/null || true); case "$_aa_rp" in */.vscode/extensions/*|*/.vscode-insiders/extensions/*) return 0 ;; esac; return 1; }',
].join('; ')

function buildRemoteProbeSubshellEnv(
  env?: Readonly<Record<string, string>>,
  stripEnv?: readonly string[],
): string {
  const envParts: string[] = [
    'export MISE_OFFLINE=1 MISE_AUTO_INSTALL=0 MISE_EXEC_AUTO_INSTALL=0 MISE_NOT_FOUND_AUTO_INSTALL=0 AQUA_DISABLE_LAZY_INSTALL=true',
  ]
  for (const k of stripEnv ?? []) {
    if (ENV_KEY_RE.test(k)) envParts.push(`unset ${k}`)
  }
  for (const [k, v] of Object.entries(env ?? {})) {
    if (!ENV_KEY_RE.test(k) || /[\0]/.test(v)) continue
    envParts.push(`export ${k}=${shellQuote(v)}`)
  }
  return envParts.join('; ')
}

function buildRemoteVersionProbeCmds(
  versionArgs: readonly string[] | undefined,
  subEnv: string,
): { runPrimary: string; runAlt: string } {
  const primaryArgList = buildVersionProbeArgs(versionArgs)
  const vArgs = primaryArgList.map(shellQuote).join(' ')
  const altPrefix = (versionArgs ?? []).filter((a) => !/^(?:--version|-v|-V|version)$/.test(a))
  const altArgList = (versionArgs ?? []).includes('-V')
    ? [...(versionArgs ?? [])]
    : buildVersionProbeArgs(['-V'], altPrefix)
  const vAltArgs = altArgList.map(shellQuote).join(' ')
  const runPrimary = `v=$(${subEnv}; _aa_run_to 4 "$p" ${vArgs} </dev/null 2>&1); rc=$?`
  // Reject rc >= 124 (124=timeout, 125=timeout error, 126/127=non-exec/missing, >=128=signals incl. BusyBox timeout 143 & crashes 134/137/139).
  const runAlt = vAltArgs === vArgs
    ? 'true'
    : `if [ "$rc" -ne 0 ] && [ "$rc" -lt 124 ]; then v2=$(${subEnv}; _aa_run_to 4 "$p" ${vAltArgs} </dev/null 2>&1); rc2=$?; if [ "$rc2" -eq 0 ]; then v="$v2"; rc=0; elif [ "$rc2" -ge 124 ]; then rc="$rc2"; fi; fi`
  return { runPrimary, runAlt }
}

function buildRemotePathCandidateSources(commands: readonly string[]): string {
  return commands
    .map((cmd) => {
      if (cmd === '~' || cmd.startsWith('~/') || cmd.includes('/')) {
        return `printf '%s\\n' ${shellQuoteRemotePath(cmd)}`
      }
      const qCmd = shellQuote(cmd)
      return `command -v ${qCmd} 2>/dev/null || true; printf '%s\\n' "$PATH" | tr ':' '\\n' | while IFS= read -r _aa_d; do [ -n "$_aa_d" ] && printf '%s/%s\\n' "\${_aa_d%/}" ${qCmd}; done`
    })
    .join('; ')
}

/** Build a POSIX remote command string for running an executable with optional cwd and env vars. */
export function buildRemoteShellCommand(opts: {
  command: string
  args?: readonly string[]
  cwd?: string
  env?: Record<string, string>
  extraDirs?: readonly string[]
  execReplace?: boolean
}): string {
  const parts: string[] = [REMOTE_PATH_PREAMBLE]
  if (opts.extraDirs && opts.extraDirs.length > 0) {
    const safeDirs = [...new Set(opts.extraDirs.filter((d) => d && !/[\r\n\0]/.test(d)))].map(shellQuoteRemotePath).join(':')
    if (safeDirs) parts.push(`export PATH=${safeDirs}:"$PATH"`)
  }
  if (opts.cwd) {
    parts.push(`cd ${shellQuoteRemotePath(opts.cwd)}`)
  }
  const envAssigns: string[] = []
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (!ENV_KEY_RE.test(k) || /[\0]/.test(v)) continue
    envAssigns.push(`${k}=${shellQuote(v)}`)
  }
  if (envAssigns.length > 0) {
    parts.push(`export ${envAssigns.join(' ')}`)
  }
  const argv = [shellQuoteRemotePath(opts.command), ...(opts.args ?? []).map(shellQuote)].join(' ')
  parts.push(`${opts.execReplace ? 'exec ' : ''}${argv}`)
  return parts.join(' && ')
}

export class SshTransport implements RemoteSpawnTransport {
  readonly id: string
  readonly label: string
  readonly target: SshTargetConfig
  private readonly whichCache = new Map<string, { at: number; path: string | undefined }>()
  private readonly persistentProcs = new Set<PersistentSshProcess>()
  private remoteExtraDirs: string[] = []
  private antigravityDesktopDetected = false
  private remoteHasPython3: boolean | undefined

  constructor(target: SshTargetConfig) {
    this.target = validateSshTarget(target)
    this.id = this.target.id
    this.label = `${this.target.displayName} (${this.target.host})`
  }

  /** Whether the remote host was detected to have `~/.gemini/antigravity` Desktop/Hub Server data. */
  hasAntigravityDesktop(): boolean {
    return this.antigravityDesktopDetected
  }

  /** Extra PATH directories learned from the remote user's login shell during `probeHost()`. */
  learnedRemoteDirs(): readonly string[] {
    return this.remoteExtraDirs
  }

  /** Wake all active persistent SSH stdio bridges immediately (e.g. after OS resume or network reconnect). */
  wakePersistentProcesses(): void {
    for (const proc of this.persistentProcs) {
      try { proc.wake() } catch { /* ignore */ }
    }
  }

  /** Active persistent SSH bridge handles (mainly for diagnostics and tests). */
  activePersistentProcesses(): readonly PersistentSshProcess[] {
    return [...this.persistentProcs]
  }

  private sshBin(): string {
    return this.target.sshBinary ?? 'ssh'
  }

  private localEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    for (const k of ['PATH', 'HOME', 'USER', 'SSH_AUTH_SOCK', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'USERPROFILE', 'SystemRoot']) {
      if (process.env[k] !== undefined) env[k] = process.env[k]
    }
    return env
  }

  /** Run a raw POSIX shell script on the remote host over `ssh -T` (stdin optionally piped). */
  execShell(script: string, opts: { timeoutMs?: number; stdin?: string } = {}): Promise<RemoteExecResult> {
    const wrapped = wrapPosixScriptForAnyRemoteShell(script)
    const args = [...buildSshBaseArgs(this.target, { tty: false }), sshDestination(this.target), wrapped]
    return new Promise((resolve) => {
      const child = execFile(
        this.sshBin(),
        args,
        {
          encoding: 'utf8',
          timeout: opts.timeoutMs ?? 20_000,
          maxBuffer: 25 * 1024 * 1024,
          env: this.localEnv(),
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const code = error === null
            ? 0
            : typeof (error as { code?: unknown }).code === 'number'
              ? (error as { code: number }).code
              : null
          resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        },
      )
      child.stdin?.on('error', () => {})
      try {
        if (opts.stdin !== undefined) child.stdin?.end(opts.stdin)
        else child.stdin?.end()
      } catch { /* ignore */ }
    })
  }

  exec(opts: {
    command: string
    args?: string[]
    cwd?: string
    env?: Record<string, string>
    timeoutMs?: number
    stdin?: string
  }): Promise<RemoteExecResult> {
    const remoteCmd = buildRemoteShellCommand({
      command: opts.command,
      ...(opts.args ? { args: opts.args } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(this.remoteExtraDirs.length > 0 ? { extraDirs: this.remoteExtraDirs } : {}),
      execReplace: true,
    })
    return this.execShell(remoteCmd, {
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
    })
  }

  spawn(opts: {
    command: string
    args: string[]
    cwd?: string
    env?: Record<string, string>
    persistent?: boolean
  }): SupervisedProcess {
    if (opts.persistent === true && !this.target.disablePersistentBridge && this.remoteHasPython3 !== false) {
      const prefixParts: string[] = [REMOTE_PATH_PREAMBLE]
      if (this.remoteExtraDirs.length > 0) {
        const safeDirs = [...new Set(this.remoteExtraDirs.filter((d) => d && !/[\r\n\0]/.test(d)))].map(shellQuote).join(':')
        if (safeDirs) prefixParts.push(`export PATH=${safeDirs}:"$PATH"`)
      }
      // Persistent agent bridges ALWAYS use a dedicated non-mux SSH connection so short-lived
      // `execShell` bursts or a shared ControlMaster failure cannot disturb long-lived sessions.
      const bridgeSshArgs = buildSshBaseArgs(this.target, {
        tty: false,
        disableControlMaster: true,
        serverAliveIntervalSec: 10,
        serverAliveCountMax: 3,
      })
      const proc = new PersistentSshProcess({
        label: this.label,
        sshBin: this.sshBin(),
        sshBaseArgs: bridgeSshArgs,
        destination: sshDestination(this.target),
        localEnv: this.localEnv(),
        directSsh: Boolean(this.target.sshBinary),
        remotePathPrefix: prefixParts.join(' && '),
        command: opts.command,
        args: opts.args,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { env: opts.env } : {}),
        ...(this.target.persistentBridgeTuning ? { tuning: this.target.persistentBridgeTuning } : {}),
        ...(this.target.log ? { log: this.target.log } : {}),
        onTerminated: () => {
          this.persistentProcs.delete(proc)
        },
      })
      this.persistentProcs.add(proc)
      return proc
    }
    const remoteCmd = wrapPosixScriptForAnyRemoteShell(buildRemoteShellCommand({
      command: opts.command,
      args: opts.args,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(this.remoteExtraDirs.length > 0 ? { extraDirs: this.remoteExtraDirs } : {}),
      execReplace: true,
    }))
    const sshArgs = [...buildSshBaseArgs(this.target, { tty: false }), sshDestination(this.target), remoteCmd]
    return spawnSupervisedProcess({
      command: this.sshBin(),
      args: sshArgs,
      cwd: process.cwd(),
      env: this.localEnv(),
      lifetime: 'session',
      closeRequest: 'stdin-end-and-sigterm',
      // Use direct spawn when running a synthetic test shim, supervised POSIX group in production
      direct: Boolean(this.target.sshBinary),
    })
  }

  private whichCacheKey(command: string, extraDirs: readonly string[] = []): string {
    const mergedDirs = [...new Set([...extraDirs, ...this.remoteExtraDirs].filter((d) => d && !/[\r\n\0]/.test(d)))]
    return `${command}\u0000${mergedDirs.join(':')}`
  }

  async which(command: string, extraDirs: readonly string[] = []): Promise<string | undefined> {
    if (!command || /[\r\n\0]/.test(command)) return undefined
    const mergedDirs = [...new Set([...extraDirs, ...this.remoteExtraDirs].filter((d) => d && !/[\r\n\0]/.test(d)))]
    const key = this.whichCacheKey(command, extraDirs)
    const hit = this.whichCache.get(key)
    if (hit && Date.now() - hit.at < 60_000) return hit.path
    const dirPrefix = mergedDirs.map(shellQuoteRemotePath).join(':')
    const script = [
      REMOTE_PATH_PREAMBLE,
      ...(dirPrefix ? [`export PATH=${dirPrefix}:"$PATH"`] : []),
      `command -v ${shellQuoteRemotePath(command)} 2>/dev/null || true`,
    ].join(' && ')
    const res = await this.execShell(script, { timeoutMs: 10_000 })
    const resolved = res.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('/'))
    if (res.code === 0) {
      this.whichCache.set(key, { at: Date.now(), path: resolved })
    }
    return resolved
  }

  /**
   * Resolve a remote executable by walking all `$PATH` occurrences across `opts.command` + `opts.commands`,
   * applying the same IDE/VS Code shim filters and namesake `--version`/`-V` disambiguation used by `probeHost()`.
   * Cached under a composite key cleared by `invalidateWhichCache()`; only caches results (including `undefined`) on `res.code === 0`.
   */
  async resolveExecutable(opts: RemoteExecutableResolveOptions): Promise<string | undefined> {
    const cmdList = [...new Set(
      [opts.command, ...(opts.commands ?? [])].filter(
        (c): c is string => typeof c === 'string' && c.length > 0 && !/[\r\n\0]/.test(c),
      ),
    )]
    if (cmdList.length === 0) return undefined
    if (
      cmdList.length === 1
      && !opts.refusedVersionIsAnotherProgram
      && !opts.excludeAntigravityIde
      && !opts.excludeVsCodeCopilot
    ) {
      return this.which(cmdList[0]!, opts.extraDirs ?? [])
    }
    const mergedDirs = [...new Set(
      [...(opts.extraDirs ?? []), ...this.remoteExtraDirs].filter((d) => d && !/[\r\n\0]/.test(d)),
    )]
    const sanitizedStripEnv = [...new Set((opts.stripEnv ?? []).filter((k) => ENV_KEY_RE.test(k)))].sort()
    const sanitizedEnvEntries = Object.entries(opts.env ?? {})
      .filter(([k, v]) => ENV_KEY_RE.test(k) && !/[\0]/.test(v))
      .sort(([a], [b]) => a.localeCompare(b))
    const cacheKey = `resolve\u0000${createHash('sha256')
      .update(JSON.stringify({
        cmds: cmdList,
        dirs: mergedDirs,
        refused: Boolean(opts.refusedVersionIsAnotherProgram),
        noAgy: Boolean(opts.excludeAntigravityIde),
        noCop: Boolean(opts.excludeVsCodeCopilot),
        vArgs: opts.versionArgs ?? [],
        strip: sanitizedStripEnv,
        env: sanitizedEnvEntries,
      }))
      .digest('hex')}`
    const hit = this.whichCache.get(cacheKey)
    if (hit && Date.now() - hit.at < 60_000) return hit.path

    const dirPrefix = mergedDirs.map(shellQuoteRemotePath).join(':')
    const excludeBundledDsh = Boolean(
      opts.refusedVersionIsAnotherProgram && cmdList.some((c) => c === 'dsh' || c.endsWith('/dsh')),
    )
    const skipFilters: string[] = []
    if (excludeBundledDsh) skipFilters.push('_aa_skip_dsh "$p" && continue;')
    if (opts.excludeAntigravityIde) skipFilters.push('_aa_skip_agy "$p" && continue;')
    if (opts.excludeVsCodeCopilot) skipFilters.push('_aa_skip_cop "$p" && continue;')
    const skipFilter = skipFilters.join(' ')
    const candSources = buildRemotePathCandidateSources(cmdList)

    let loopBody: string
    if (opts.refusedVersionIsAnotherProgram) {
      const subEnv = buildRemoteProbeSubshellEnv(opts.env, opts.stripEnv)
      const { runPrimary, runAlt } = buildRemoteVersionProbeCmds(opts.versionArgs, subEnv)
      loopBody = `[ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ] || continue; _aa_chk_seen "$_aa_seen" "$p" && continue; _aa_seen="$_aa_seen$p:"; ${skipFilter} ${runPrimary}; ${runAlt}; if [ "$rc" -eq 0 ]; then printf '__AA_RES__\\t%s\\n' "$p"; break; fi`
    } else {
      loopBody = `[ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ] || continue; _aa_chk_seen "$_aa_seen" "$p" && continue; _aa_seen="$_aa_seen$p:"; ${skipFilter} printf '__AA_RES__\\t%s\\n' "$p"; break`
    }

    const script = [
      REMOTE_PATH_PREAMBLE,
      ...(dirPrefix ? [`export PATH=${dirPrefix}:"$PATH"`] : []),
      ...(opts.refusedVersionIsAnotherProgram ? [REMOTE_TIMEOUT_SETUP] : []),
      REMOTE_PROBE_FILTER_FNS,
      `_aa_hit=$(_aa_seen=":"; { ${candSources}; } | while IFS= read -r p; do ${loopBody}; done); [ -n "$_aa_hit" ] && printf '%s\\n' "$_aa_hit"; true`,
    ].join('; ')

    const res = await this.execShell(script, { timeoutMs: opts.refusedVersionIsAnotherProgram ? 15_000 : 10_000 })
    const rawLine = res.stdout.split(/\r?\n/).find((l) => l.startsWith('__AA_RES__\t'))
    let resolved = rawLine ? rawLine.slice('__AA_RES__\t'.length).trim() : undefined
    if (resolved && !resolved.startsWith('/')) resolved = undefined
    if (resolved && excludeBundledDsh && isBundledDshRuntimePath(resolved)) resolved = undefined
    if (resolved && opts.excludeAntigravityIde && isAntigravityIdeLauncher(resolved, { local: false })) resolved = undefined
    if (resolved && opts.excludeVsCodeCopilot && isVsCodeCopilotShim(resolved, { local: false })) resolved = undefined
    if (res.code === 0) {
      this.whichCache.set(cacheKey, { at: Date.now(), path: resolved })
    }
    return resolved
  }

  /** Clear cached remote binary path lookups (called on manual recheck or after remote CLI upgrades). */
  invalidateWhichCache(): void {
    this.whichCache.clear()
  }

  /**
   * Single-roundtrip probe of the remote host: detects OS, arch, hostname, `$HOME`, login-shell PATH,
   * and all installed built-in agents (`claude`, `codex`, built-in ACP CLIs) plus any custom ACP specs.
   */
  async probeHost(
    customSpecs: readonly CustomAcpAgentConfig[] = [],
    profiles: readonly AgentProfileConfig[] = [],
  ): Promise<RemoteHostProbeResult> {
    const started = Date.now()
    const claudeProfile = resolveStructuredProfile('claude', profiles)
    const codexProfile = resolveStructuredProfile('codex', profiles)
    const extraStructured = listCustomStructuredProfiles(profiles)
    const allAcpSpecs = resolveAllAcpSpecs(customSpecs, profiles)
    interface RemoteProbeCandidate {
      id: string
      baseAgentId: string
      name: string
      command: string
      commands: readonly string[]
      versionArgs?: readonly string[]
      env?: Record<string, string>
      stripEnv?: readonly string[]
      refusedVersionIsAnotherProgram?: boolean
      parseVersion?: (raw: string) => string | undefined
      minimumVersions?: AgentCliMinimumVersionPolicy
      outdatedBelow?: string
      ignoreMinimumVersion?: boolean
      installHint?: string
      transport: RemoteProbedAgent['transport']
      custom?: boolean
      acpSpec?: AcpAgentSpec
      isStructured?: boolean
    }
    const claudeSpec = STRUCTURED_CLI_SPECS.claude
    const codexSpec = STRUCTURED_CLI_SPECS.codex
    const claudeMinPolicy = resolveStructuredMinimumPolicy(claudeProfile, claudeSpec.minimumVersions)
    const claudeHasMinOverride = Boolean(
      claudeProfile?.minimumVersion
      || (claudeProfile?.minimumVersions && claudeProfile.minimumVersions.length > 0),
    )
    const claudeParser = compileVersionPattern(claudeProfile?.versionPattern)
    const codexMinPolicy = resolveStructuredMinimumPolicy(codexProfile, codexSpec.minimumVersions)
    const codexHasMinOverride = Boolean(
      codexProfile?.minimumVersion
      || (codexProfile?.minimumVersions && codexProfile.minimumVersions.length > 0),
    )
    const codexParser = compileVersionPattern(codexProfile?.versionPattern)
    const candidates: RemoteProbeCandidate[] = [
      {
        id: 'claude',
        baseAgentId: 'claude',
        name: claudeProfile?.name ?? claudeSpec.name,
        command: claudeProfile?.command ?? 'claude',
        commands: claudeProfile?.commands ?? [claudeProfile?.command ?? 'claude'],
        ...(claudeProfile?.versionArgs ? { versionArgs: claudeProfile.versionArgs } : {}),
        ...(claudeProfile?.env ? { env: claudeProfile.env } : {}),
        ...(claudeParser ? { parseVersion: claudeParser } : {}),
        ...(claudeMinPolicy ? { minimumVersions: [...claudeMinPolicy] } : {}),
        ...(!claudeHasMinOverride && claudeSpec.outdatedBelow ? { outdatedBelow: claudeSpec.outdatedBelow } : {}),
        ...(claudeProfile?.ignoreMinimumVersion !== undefined ? { ignoreMinimumVersion: claudeProfile.ignoreMinimumVersion } : {}),
        installHint: claudeProfile?.installHint ?? claudeSpec.installHint,
        transport: 'cli',
        isStructured: true,
      },
      {
        id: 'codex',
        baseAgentId: 'codex',
        name: codexProfile?.name ?? codexSpec.name,
        command: codexProfile?.command ?? 'codex',
        commands: codexProfile?.commands ?? [codexProfile?.command ?? 'codex'],
        ...(codexProfile?.versionArgs ? { versionArgs: codexProfile.versionArgs } : {}),
        ...(codexProfile?.env ? { env: codexProfile.env } : {}),
        ...(codexParser ? { parseVersion: codexParser } : {}),
        ...(codexMinPolicy ? { minimumVersions: [...codexMinPolicy] } : {}),
        ...(!codexHasMinOverride && codexSpec.outdatedBelow ? { outdatedBelow: codexSpec.outdatedBelow } : {}),
        ...(codexProfile?.ignoreMinimumVersion !== undefined ? { ignoreMinimumVersion: codexProfile.ignoreMinimumVersion } : {}),
        installHint: codexProfile?.installHint ?? codexSpec.installHint,
        transport: 'app-server',
        isStructured: true,
      },
      ...extraStructured.map((sp): RemoteProbeCandidate => {
        const baseSpec = getStructuredCliSpec(sp.baseRuntime)
        const spMinPolicy = resolveStructuredMinimumPolicy(sp, baseSpec?.minimumVersions)
        const spHasMinOverride = Boolean(
          sp.minimumVersion
          || (sp.minimumVersions && sp.minimumVersions.length > 0),
        )
        const spParser = compileVersionPattern(sp.versionPattern)
        return {
          id: sp.id,
          baseAgentId: sp.baseRuntime,
          name: sp.name ?? sp.id,
          command: sp.command ?? sp.baseRuntime,
          commands: sp.commands ?? [sp.command ?? sp.baseRuntime],
          ...(sp.versionArgs ? { versionArgs: sp.versionArgs } : {}),
          ...(sp.env ? { env: sp.env } : {}),
          ...(spParser ? { parseVersion: spParser } : {}),
          ...(spMinPolicy ? { minimumVersions: [...spMinPolicy] } : {}),
          ...(!spHasMinOverride && baseSpec?.outdatedBelow ? { outdatedBelow: baseSpec.outdatedBelow } : {}),
          ...(sp.ignoreMinimumVersion !== undefined ? { ignoreMinimumVersion: sp.ignoreMinimumVersion } : {}),
          ...(sp.installHint ?? baseSpec?.installHint ? { installHint: sp.installHint ?? baseSpec?.installHint } : {}),
          transport: (sp.baseRuntime === 'claude' ? 'cli' : 'app-server') as RemoteProbedAgent['transport'],
          custom: true,
          isStructured: true,
        }
      }),
      ...allAcpSpecs.map((s): RemoteProbeCandidate => ({
        id: s.id,
        baseAgentId: s.extendsId ?? s.id,
        name: s.name,
        command: s.command,
        commands: commandsForAcpSpec(s),
        ...(s.versionArgs ? { versionArgs: s.versionArgs } : {}),
        ...(s.env ? { env: s.env } : {}),
        ...(s.stripEnv ? { stripEnv: s.stripEnv } : {}),
        ...(s.refusedVersionIsAnotherProgram ? { refusedVersionIsAnotherProgram: true } : {}),
        ...(s.parseVersion ? { parseVersion: s.parseVersion } : {}),
        ...(s.minimumVersions ? { minimumVersions: s.minimumVersions } : {}),
        ...(s.outdatedBelow ? { outdatedBelow: s.outdatedBelow } : {}),
        ...(s.ignoreMinimumVersion !== undefined ? { ignoreMinimumVersion: s.ignoreMinimumVersion } : {}),
        ...(s.installHint ? { installHint: s.installHint } : {}),
        transport: 'acp' as const,
        ...(s.custom ? { custom: true } : {}),
        acpSpec: s,
      })),
    ]

    // POSIX-safe awk formatter: strips CR, converts tabs to spaces, preserves line boundaries using
    // ASCII RS (\036) so multi-line warning banners stay line-delimited, and caps output to 512 chars.
    const probeFmtFn =
      `_aa_fmt() { awk -v lim=512 'BEGIN{o=""; nl=sprintf("%c",30)} {gsub(/\\r/,""); gsub(/\\t/," "); s=(o==""?$0:nl $0); if (length(o)+length(s)>lim) { o=o substr(s,1,lim-length(o)); exit } o=o s} END{printf "%s", o}'; }`

    const pathSkipFilterForPolicy = (policy: AcpNamesakePolicy | undefined): string => {
      switch (policy) {
        case 'skip_refused_version': return '_aa_skip_dsh "$p" && continue;'
        case 'exclude_antigravity_ide': return '_aa_skip_agy "$p" && continue;'
        case 'exclude_vscode_copilot': return '_aa_skip_cop "$p" && continue;'
        default: return ''
      }
    }

    const isExcludedRemoteBinByPolicy = (policy: AcpNamesakePolicy | undefined, binPath: string): boolean => {
      switch (policy) {
        case 'skip_refused_version': return isBundledDshRuntimePath(binPath)
        case 'exclude_antigravity_ide': return isAntigravityIdeLauncher(binPath, { local: false })
        case 'exclude_vscode_copilot': return isVsCodeCopilotShim(binPath, { local: false })
        default: return false
      }
    }

    const checks = candidates.map((c) => {
      const qId = shellQuote(c.id)
      const subEnv = buildRemoteProbeSubshellEnv(c.env, c.stripEnv)
      const { runPrimary, runAlt } = buildRemoteVersionProbeCmds(c.versionArgs, subEnv)
      const policy = c.acpSpec?.namesakePolicy
      const skipRefusedVersion = policy === 'skip_refused_version' || c.refusedVersionIsAnotherProgram === true
      const skipFilter = pathSkipFilterForPolicy(policy)

      if (skipRefusedVersion || skipFilter) {
        const candSources = buildRemotePathCandidateSources(c.commands)
        // Require `rc -eq 0` for verified `AGENT` hits; report `AGENT_ERR` with the exit code when a binary
        // was found on PATH but failed version probing (`skipRefusedVersion` keeps scanning PATH first).
        const acceptCond = skipRefusedVersion
          ? `if [ "$rc" -eq 0 ]; then v=$(printf '%s\\n' "$v" | _aa_fmt); printf 'AGENT\\t%s\\t%s\\t%s\\n' ${qId} "$p" "$v"; _aa_ok=1; break; else [ -z "$_aa_ep" ] && _aa_ep="$p" && _aa_erc="$rc"; fi`
          : `if [ "$rc" -eq 0 ]; then v=$(printf '%s\\n' "$v" | _aa_fmt); printf 'AGENT\\t%s\\t%s\\t%s\\n' ${qId} "$p" "$v"; else printf 'AGENT_ERR\\t%s\\t%s\\t%s\\n' ${qId} "$p" "$rc"; fi; break`
        const tailErr = skipRefusedVersion
          ? `; if [ "$_aa_ok" -eq 0 ] && [ -n "$_aa_ep" ]; then printf 'AGENT_ERR\\t%s\\t%s\\t%s\\n' ${qId} "$_aa_ep" "$_aa_erc"; fi`
          : ''
        return `_aa_hit=$(_aa_seen=":"; _aa_ok=0; _aa_ep=""; _aa_erc=""; { ${candSources}; } | { while IFS= read -r p; do [ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ] || continue; _aa_chk_seen "$_aa_seen" "$p" && continue; _aa_seen="$_aa_seen$p:"; ${skipFilter} ${runPrimary}; ${runAlt}; ${acceptCond}; done${tailErr}; }); [ -n "$_aa_hit" ] && printf '%s\\n' "$_aa_hit"`
      }

      const resolveChain = c.commands.map((cmd) => `command -v ${shellQuoteRemotePath(cmd)} 2>/dev/null`).join(' || ')
      return `p=$(${resolveChain} || true); if [ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ]; then ${runPrimary}; ${runAlt}; if [ "$rc" -eq 0 ]; then v=$(printf '%s\\n' "$v" | _aa_fmt); printf 'AGENT\\t%s\\t%s\\t%s\\n' ${qId} "$p" "$v"; else printf 'AGENT_ERR\\t%s\\t%s\\t%s\\n' ${qId} "$p" "$rc"; fi; fi`
    })

    const script = [
      REMOTE_PATH_PREAMBLE,
      REMOTE_TIMEOUT_SETUP,
      REMOTE_LOGIN_PATH_SNIPPET,
      REMOTE_TIMEOUT_SETUP,
      probeFmtFn,
      REMOTE_PROBE_FILTER_FNS,
      `printf 'HOST\\t%s\\n' "$(hostname 2>/dev/null || uname -n)"`,
      `printf 'OS\\t%s\\n' "$(uname -s 2>/dev/null || echo Linux)"`,
      `printf 'ARCH\\t%s\\n' "$(uname -m 2>/dev/null || echo x86_64)"`,
      `printf 'HOME\\t%s\\n' "$HOME"`,
      `command -v python3 >/dev/null 2>&1 && printf 'PYTHON3\\t1\\n'`,
      `{ [ -d "$HOME/.gemini/antigravity/conversations" ] || [ -f "$HOME/.gemini/antigravity/antigravity-oauth-token" ]; } && printf 'AGY_DESKTOP\\t1\\n'`,
      ...checks,
    ].join('; ')

    const res = await this.execShell(script, { timeoutMs: 25_000 })
    const latencyMs = Date.now() - started
    if (res.code !== 0 && !res.stdout.includes('HOME\t')) {
      return {
        ok: false,
        host: this.target.host,
        platform: 'linux',
        agents: [],
        latencyMs,
        error: res.stderr.trim() || `SSH exited with code ${String(res.code)}`,
      }
    }

    let hostName: string | undefined
    let osName: string | undefined
    let arch: string | undefined
    let home: string | undefined
    let hasAgyDesktop = false
    let hasPython3 = false
    const learnedDirs = new Set<string>()
    const foundById = new Map<string, { path: string; version?: string; rawOutput?: string }>()
    const failedById = new Map<string, { path: string; rc: number; probeStatus: CliProbeStatus }>()

    const classifyRemoteRc = (rc: number): CliProbeStatus => {
      if (rc === 124 || rc === 143 || rc === 137) return 'timeout'
      if (rc === 126 || rc === 127) return 'missing'
      return 'refused'
    }

    for (const line of res.stdout.split(/\r?\n/)) {
      const parts = line.split('\t')
      if (parts[0] === 'HOST' && parts[1]) hostName = parts[1].trim()
      else if (parts[0] === 'OS' && parts[1]) osName = parts[1].trim()
      else if (parts[0] === 'ARCH' && parts[1]) arch = parts[1].trim()
      else if (parts[0] === 'HOME' && parts[1]) home = parts[1].trim()
      else if (parts[0] === 'PYTHON3' && parts[1]?.trim() === '1') hasPython3 = true
      else if (parts[0] === 'AGY_DESKTOP' && parts[1]?.trim() === '1') hasAgyDesktop = true
      else if (parts[0] === 'RPATH' && parts[1]) {
        for (const dir of parts[1].split(':')) {
          const clean = dir.trim()
          if (clean.startsWith('/') && !/[\r\n\0]/.test(clean)) learnedDirs.add(clean)
        }
      } else if (parts[0] === 'AGENT' && parts[1] && parts[2]) {
        const rawVer = parts[3] ? parts[3].replace(/\u001e/g, '\n').trim() : undefined
        const binPath = parts[2].trim()
        if (!binPath.startsWith('/')) continue
        const cand = candidates.find((c) => c.id === parts[1])
        const baseId = cand?.baseAgentId ?? parts[1]
        if (isExcludedRemoteBinByPolicy(cand?.acpSpec?.namesakePolicy, binPath)) continue
        const parsed = rawVer
          ? parseAgentCliVersion(baseId, rawVer, {
              command: binPath,
              ...(cand?.parseVersion ? { customParser: cand.parseVersion } : {}),
            })
          : undefined
        const ver = sanitizeEngineVersion(parsed ?? rawVer, 200)
        foundById.set(parts[1], {
          path: binPath,
          ...(ver ? { version: ver } : {}),
          ...(rawVer ? { rawOutput: rawVer } : {}),
        })
        const dir = binPath.includes('/') ? binPath.slice(0, binPath.lastIndexOf('/')) : ''
        if (dir.startsWith('/')) learnedDirs.add(dir)
      } else if (parts[0] === 'AGENT_ERR' && parts[1] && parts[2]) {
        const binPath = parts[2].trim()
        if (!binPath.startsWith('/')) continue
        const cand = candidates.find((c) => c.id === parts[1])
        if (isExcludedRemoteBinByPolicy(cand?.acpSpec?.namesakePolicy, binPath)) continue
        const parsedRc = Number.parseInt(parts[3] ?? '1', 10)
        const rc = Number.isFinite(parsedRc) ? parsedRc : 1
        failedById.set(parts[1], { path: binPath, rc, probeStatus: classifyRemoteRc(rc) })
      }
    }

    this.remoteExtraDirs = [...learnedDirs]
    this.antigravityDesktopDetected = hasAgyDesktop
    this.remoteHasPython3 = hasPython3
    // Clear stale whichCache entries before repopulating fresh results from this probe,
    // using the exact same normalized cache key as `which()`.
    this.whichCache.clear()
    const now = Date.now()
    for (const [id, hit] of foundById) {
      const cand = candidates.find((c) => c.id === id)
      if (!cand) continue
      const hasPathExclusion = cand.acpSpec?.namesakePolicy !== undefined
      if (cand.refusedVersionIsAnotherProgram || hasPathExclusion) continue
      const hitBase = hit.path.includes('/') ? hit.path.slice(hit.path.lastIndexOf('/') + 1) : hit.path
      const expandedPrimary = home && cand.command.startsWith('~/')
        ? `${home}/${cand.command.slice(2)}`
        : cand.command
      const matchesPrimary = expandedPrimary === hit.path || (!cand.command.includes('/') && hitBase === cand.command)
      if (!matchesPrimary) continue
      this.whichCache.set(this.whichCacheKey(cand.command), { at: now, path: hit.path })
    }

    const lowerOs = (osName ?? '').toLowerCase()
    const platform: 'linux' | 'macos' | 'windows' = lowerOs.includes('darwin') ? 'macos' : lowerOs.includes('mingw') || lowerOs.includes('msys') ? 'windows' : 'linux'
    const agents: RemoteProbedAgent[] = candidates.map((c) => {
      const hit = foundById.get(c.id)
      const fail = !hit ? failedById.get(c.id) : undefined
      // Match local `registry.ts` `probeAcpInstall`: custom stdio-only ACP wrappers refusing `--version`/`-V`
      // cleanly (`0 < rc < 124`) remain usable fail-open (with `version: undefined`), while all built-in CLIs,
      // structured profiles, `refusedVersionIsAnotherProgram` agents, and timeouts/crashes require `rc === 0`.
      const skipRefusedVersion = c.acpSpec?.namesakePolicy === 'skip_refused_version' || c.refusedVersionIsAnotherProgram === true
      const customAcpRefusedFallback = Boolean(
        !hit && fail && c.custom && c.transport === 'acp' && !skipRefusedVersion && fail.rc > 0 && fail.rc < 124,
      )
      const installed = Boolean(hit) || customAcpRefusedFallback
      const probeStatus: CliProbeStatus = hit ? 'ok' : (fail?.probeStatus ?? 'missing')
      const resolvedPath = hit?.path ?? (customAcpRefusedFallback ? fail?.path : undefined)
      let effName = c.name
      let effMinimumVersions = c.minimumVersions
      let effOutdatedBelow = c.outdatedBelow
      let effIgnoreMin = c.ignoreMinimumVersion
      let effInstallHint = c.installHint
      let effParser = c.parseVersion
      let effVersion = hit?.version
      if (hit && c.acpSpec) {
        const versioned = resolveVersionedAcpSpec(c.acpSpec, hit.version)
        effName = versioned.name
        effMinimumVersions = versioned.minimumVersions
        effOutdatedBelow = versioned.outdatedBelow
        effIgnoreMin = versioned.ignoreMinimumVersion
        effInstallHint = versioned.installHint
        effParser = versioned.parseVersion
      } else if (hit && c.isStructured) {
        const versioned = resolveStructuredProfile(c.id, profiles, hit.version)
        if (versioned) {
          const baseSpec = getStructuredCliSpec(c.baseAgentId)
          if (versioned.name) effName = versioned.name
          const versionedMinPolicy = resolveStructuredMinimumPolicy(versioned, baseSpec?.minimumVersions)
          const hasVersionedMinOverride = Boolean(
            versioned.minimumVersion
            || (versioned.minimumVersions && versioned.minimumVersions.length > 0),
          )
          effMinimumVersions = versionedMinPolicy ? [...versionedMinPolicy] : undefined
          effOutdatedBelow = !hasVersionedMinOverride ? baseSpec?.outdatedBelow : undefined
          if (versioned.ignoreMinimumVersion !== undefined) effIgnoreMin = versioned.ignoreMinimumVersion
          if (versioned.installHint) effInstallHint = versioned.installHint
          const versionedParser = compileVersionPattern(versioned.versionPattern)
          if (versionedParser) effParser = versionedParser
        }
      }
      if (hit && effParser && effParser !== c.parseVersion && hit.rawOutput) {
        const reparsed = parseAgentCliVersion(c.baseAgentId, hit.rawOutput, {
          command: hit.path,
          customParser: effParser,
        })
        if (reparsed) effVersion = sanitizeEngineVersion(reparsed, 200)
      }
      const compat = hit
        ? evaluateCliVersionCompat(effVersion ?? hit.rawOutput, {
            agentId: c.baseAgentId,
            agentName: effName,
            command: hit.path,
            ...(effParser ? { customParser: effParser } : {}),
            minimumVersions: effMinimumVersions,
            outdatedBelow: effOutdatedBelow,
            ignoreMinimumVersion: effIgnoreMin,
            installHint: effInstallHint,
          })
        : undefined
      const rawUpgradeHint = installed
        ? (compat?.upgradeHint ?? (compat?.status === 'outdated' || compat?.status === 'too_old' ? effInstallHint : undefined))
        : effInstallHint
      const upgradeHint = rawUpgradeHint?.trim().slice(0, 300) || undefined
      return {
        id: c.id,
        name: effName,
        command: c.command,
        transport: c.transport,
        installed,
        probeStatus,
        ...(resolvedPath ? { path: resolvedPath } : fail?.path ? { path: fail.path } : {}),
        ...(effVersion ? { version: effVersion } : {}),
        ...(compat ? { compatStatus: compat.status } : {}),
        ...(compat?.minimumVersion ? { minimumVersion: compat.minimumVersion.slice(0, 100) } : {}),
        ...(compat?.warning ? { compatWarning: compat.warning.slice(0, 500) } : {}),
        ...(upgradeHint ? { upgradeHint } : {}),
        ...(c.custom ? { custom: true } : {}),
      }
    })

    return {
      ok: true,
      host: this.target.host,
      ...(hostName ? { hostname: hostName } : {}),
      platform,
      ...(osName ? { osName } : {}),
      ...(arch ? { arch } : {}),
      ...(home ? { home, defaultCwd: home } : {}),
      ...(hasAgyDesktop ? { hasAntigravityDesktop: true } : {}),
      agents,
      latencyMs,
    }
  }

  /** Gracefully close any OpenSSH ControlMaster socket for this target (best-effort). */
  async closeControlMaster(): Promise<void> {
    const controlPath = resolveSshControlPath(this.target.controlDir, this.target)
    if (!controlPath) return
    const args: string[] = ['-O', 'exit', '-o', 'BatchMode=yes', '-o', `ControlPath=${controlPath}`]
    if (this.target.sshConfigPath) args.push('-F', this.target.sshConfigPath)
    if (this.target.port !== undefined) args.push('-p', String(this.target.port))
    args.push(sshDestination(this.target))
    await new Promise<void>((resolve) => {
      execFile(this.sshBin(), args, { timeout: 5_000, env: this.localEnv(), windowsHide: true }, () => resolve())
    })
    // OpenSSH `-O exit` signals the background mux daemon asynchronously; wait briefly for socket unlink
    // so an immediate reconnect does not race a shutting-down mux socket.
    const deadline = Date.now() + 500
    while (existsSync(controlPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
  }
}
