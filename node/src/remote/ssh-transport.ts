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
import { spawnSupervisedProcess, type SupervisedProcess } from '../runtime/supervisor.ts'
import { PersistentSshProcess, type PersistentBridgeTuning } from './ssh-persistent-bridge.ts'
import { commandsForAcpSpec, isBundledDshRuntimePath, resolveAllAcpSpecs, type CustomAcpAgentConfig } from '../adapters/acp-dialects.ts'
import { resolveStructuredProfile, type AgentProfileConfig } from '../adapters/agent-profiles.ts'
import { listCustomStructuredProfiles } from '../adapters/registry.ts'
import type { RemoteExecResult, RemoteSpawnTransport } from '../adapters/types.ts'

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

const REMOTE_AGENT_BIN_DIRS =
  '$HOME/.local/bin:$HOME/.dsh/bin:$HOME/.gemini/bin:$HOME/.gemini/antigravity/bin:$HOME/.antigravity/antigravity/bin:$HOME/Library/Application Support/Antigravity/bin:$HOME/.claude/local:$HOME/.claude/bin:$HOME/.codex/bin:$HOME/.opencode/bin:$HOME/.kimi-code/bin:$HOME/.kimi/bin:$HOME/.kilo/bin:$HOME/.grok/bin:$HOME/.mimocode/bin:$HOME/.hermes/bin:$HOME/.cursor/bin:/Applications/Cursor.app/Contents/Resources/app/bin:$HOME/.codebuddy/bin:$HOME/.qwen/bin:$HOME/.goose/bin:$HOME/.kiro/bin:$HOME/.cline/bin:$HOME/.factory/bin:$HOME/.omp/bin:$HOME/.augment/bin:$HOME/.qoder/bin:$HOME/.local/share/devin/cli/_versions/current/bin:$HOME/.volta/bin:$HOME/.bun/bin:$HOME/.npm/node_modules/bin:$HOME/.npm/bin:$HOME/.npm-global/bin:$HOME/.local/share/pnpm:$HOME/Library/pnpm:$HOME/.yarn/bin:$HOME/.config/yarn/global/node_modules/.bin:$HOME/.fnm/aliases/default/bin:$HOME/.local/share/fnm/aliases/default/bin:$HOME/.asdf/shims:$HOME/.local/share/mise/shims:$HOME/.pyenv/shims:$HOME/.cargo/bin:$HOME/go/bin:$HOME/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin'

const REMOTE_PATH_PREAMBLE =
  `export PATH="${REMOTE_AGENT_BIN_DIRS}:$PATH"; for _aa_d in "$HOME"/.nvm/versions/node/*/bin; do [ -d "$_aa_d" ] && PATH="$_aa_d:$PATH"; done; export PATH`

/** Build an interactive login shell command for `ssh -tt` with agent CLI install dirs preserved on PATH. */
export function buildRemoteTerminalCommand(cwd: string, extraDirs?: readonly string[]): string {
  const parts: string[] = [`export PATH="$PATH:${REMOTE_AGENT_BIN_DIRS}"`]
  if (extraDirs && extraDirs.length > 0) {
    const safeDirs = [...new Set(extraDirs.filter((d) => d && !/[\r\n\0]/.test(d)))].map(shellQuote).join(':')
    if (safeDirs) parts.push(`export PATH="$PATH":${safeDirs}`)
  }
  parts.push(`cd ${shellQuote(cwd)} && exec "\${SHELL:-/bin/sh}" -l`)
  return parts.join('; ')
}

const REMOTE_LOGIN_PATH_SNIPPET =
  '_aa_sh="${SHELL:-/bin/sh}"; if [ -x "$_aa_sh" ]; then if command -v timeout >/dev/null 2>&1; then _aa_lp=$(timeout 3 "$_aa_sh" -lc \'printf "__AA_RPATH_S__%s__AA_RPATH_E__" "$PATH"\' </dev/null 2>/dev/null || true); else _aa_lp=$("$_aa_sh" -lc \'printf "__AA_RPATH_S__%s__AA_RPATH_E__" "$PATH"\' </dev/null 2>/dev/null || true); fi; case "$_aa_lp" in *__AA_RPATH_S__*__AA_RPATH_E__*) _aa_lp=${_aa_lp#*__AA_RPATH_S__}; _aa_lp=${_aa_lp%%__AA_RPATH_E__*}; if [ -n "$_aa_lp" ]; then export PATH="$PATH:$_aa_lp"; printf \'RPATH\\t%s\\n\' "$_aa_lp"; fi ;; esac; fi'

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
    const safeDirs = [...new Set(opts.extraDirs.filter((d) => d && !/[\r\n\0]/.test(d)))].map(shellQuote).join(':')
    if (safeDirs) parts.push(`export PATH=${safeDirs}:"$PATH"`)
  }
  if (opts.cwd) {
    parts.push(`cd ${shellQuote(opts.cwd)}`)
  }
  const envAssigns: string[] = []
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (!ENV_KEY_RE.test(k) || /[\0]/.test(v)) continue
    envAssigns.push(`${k}=${shellQuote(v)}`)
  }
  if (envAssigns.length > 0) {
    parts.push(`export ${envAssigns.join(' ')}`)
  }
  const argv = [shellQuote(opts.command), ...(opts.args ?? []).map(shellQuote)].join(' ')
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
    const args = [...buildSshBaseArgs(this.target, { tty: false }), sshDestination(this.target), script]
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
      if (opts.stdin !== undefined) {
        try { child.stdin?.end(opts.stdin) } catch { /* ignore */ }
      }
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
    const remoteCmd = buildRemoteShellCommand({
      command: opts.command,
      args: opts.args,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(this.remoteExtraDirs.length > 0 ? { extraDirs: this.remoteExtraDirs } : {}),
      execReplace: true,
    })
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

  async which(command: string, extraDirs: readonly string[] = []): Promise<string | undefined> {
    if (!command || /[\r\n\0]/.test(command)) return undefined
    const mergedDirs = [...new Set([...extraDirs, ...this.remoteExtraDirs])]
    const key = `${command}\u0000${mergedDirs.join(':')}`
    const hit = this.whichCache.get(key)
    if (hit && Date.now() - hit.at < 60_000) return hit.path
    const dirPrefix = mergedDirs.filter((d) => d && !/[\r\n\0]/.test(d)).map(shellQuote).join(':')
    const script = [
      REMOTE_PATH_PREAMBLE,
      ...(dirPrefix ? [`export PATH=${dirPrefix}:"$PATH"`] : []),
      `command -v ${shellQuote(command)} 2>/dev/null || true`,
    ].join(' && ')
    const res = await this.execShell(script, { timeoutMs: 10_000 })
    const resolved = res.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('/'))
    this.whichCache.set(key, { at: Date.now(), path: resolved })
    return resolved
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
    const candidates: Array<{ id: string; name: string; command: string; commands: readonly string[]; transport: RemoteProbedAgent['transport']; custom?: boolean }> = [
      {
        id: 'claude',
        name: claudeProfile?.name ?? 'Claude Code',
        command: claudeProfile?.command ?? 'claude',
        commands: claudeProfile?.profile.commands ?? [claudeProfile?.command ?? 'claude'],
        transport: 'cli',
      },
      {
        id: 'codex',
        name: codexProfile?.name ?? 'Codex',
        command: codexProfile?.command ?? 'codex',
        commands: codexProfile?.profile.commands ?? [codexProfile?.command ?? 'codex'],
        transport: 'app-server',
      },
      ...extraStructured.map((sp) => ({
        id: sp.id,
        name: sp.name ?? sp.id,
        command: sp.command ?? sp.baseRuntime,
        commands: sp.profile.commands ?? [sp.command ?? sp.baseRuntime],
        transport: (sp.baseRuntime === 'claude' ? 'cli' : 'app-server') as RemoteProbedAgent['transport'],
        custom: true,
      })),
      ...allAcpSpecs.map((s) => ({
        id: s.id,
        name: s.name,
        command: s.command,
        commands: commandsForAcpSpec(s),
        transport: 'acp' as const,
        ...(s.custom ? { custom: true } : {}),
      })),
    ]

    const checks = candidates.map((c) => {
      const qId = shellQuote(c.id)
      const resolveChain = c.commands.map((cmd) => `command -v ${shellQuote(cmd)} 2>/dev/null`).join(' || ')
      return `p=$(${resolveChain} || true); if [ -n "$p" ]; then v=$("$p" --version 2>&1 | head -n 1 | tr '\\t\\r\\n' '   '); [ -z "$v" ] && v=$("$p" -V 2>&1 | head -n 1 | tr '\\t\\r\\n' '   '); printf 'AGENT\\t%s\\t%s\\t%s\\n' ${qId} "$p" "$v"; fi`
    })

    const script = [
      REMOTE_PATH_PREAMBLE,
      REMOTE_LOGIN_PATH_SNIPPET,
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
    const foundById = new Map<string, { path: string; version?: string }>()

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
        const ver = parts[3]?.trim().slice(0, 200)
        const binPath = parts[2].trim()
        if (parts[1] === 'dsh-acp' && isBundledDshRuntimePath(binPath)) continue
        foundById.set(parts[1], { path: binPath, ...(ver ? { version: ver } : {}) })
        const dir = binPath.includes('/') ? binPath.slice(0, binPath.lastIndexOf('/')) : ''
        if (dir.startsWith('/')) learnedDirs.add(dir)
      }
    }

    if (learnedDirs.size > 0) {
      this.remoteExtraDirs = [...learnedDirs]
    }
    this.antigravityDesktopDetected = hasAgyDesktop
    this.remoteHasPython3 = hasPython3
    for (const [id, hit] of foundById) {
      const cand = candidates.find((c) => c.id === id)
      const cmd = cand?.command ?? id
      this.whichCache.set(`${cmd}\u0000${this.remoteExtraDirs.join(':')}`, { at: Date.now(), path: hit.path })
      this.whichCache.set(`${cmd}\u0000`, { at: Date.now(), path: hit.path })
    }

    const lowerOs = (osName ?? '').toLowerCase()
    const platform: 'linux' | 'macos' | 'windows' = lowerOs.includes('darwin') ? 'macos' : lowerOs.includes('mingw') || lowerOs.includes('msys') ? 'windows' : 'linux'
    const agents: RemoteProbedAgent[] = candidates.map((c) => {
      const hit = foundById.get(c.id)
      return {
        id: c.id,
        name: c.name,
        command: c.command,
        transport: c.transport,
        installed: Boolean(hit),
        ...(hit?.path ? { path: hit.path } : {}),
        ...(hit?.version ? { version: hit.version } : {}),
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
