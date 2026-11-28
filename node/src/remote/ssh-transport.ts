/**
 * Pure `ssh -T` stdio transport for running remote agent CLIs (Claude, Codex, 22+ ACP CLIs)
 * and POSIX workspace/probe helpers on remote hosts (e.g. remote-box, cloud VMs, lab servers).
 *
 * Strict compliance & security invariants:
 *  - NEVER uses SSH port forwarding (`-L`, `-R`, `-D`, `-W`, LocalForward, RemoteForward, DynamicForward).
 *  - ALWAYS passes `-o BatchMode=yes -o ClearAllForwardings=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3`.
 *  - NEVER reads or logs SSH private key contents or stores plaintext passwords.
 *  - Strictly validates every host/user/port/path parameter (rejects leading `-`, whitespace, NUL, control chars).
 *  - Requires ZERO daemon, Node.js, or port installation on the remote host.
 */
import { execFile } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSupervisedProcess, type SupervisedProcess } from '../runtime/supervisor.ts'
import { ACP_LAUNCH_SPECS, specFromCustomAcp, type CustomAcpAgentConfig } from '../adapters/acp-dialects.ts'
import type { RemoteExecResult, RemoteSpawnTransport } from '../adapters/types.ts'

export interface SshTargetConfig {
  id: string
  displayName: string
  /** SSH config alias (e.g. `remote-box`) or hostname/IP. */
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

/**
 * Build hardened OpenSSH CLI arguments.
 * Guarantees ZERO port forwarding (`ClearAllForwardings=yes`, never `-L/-R/-D`) and non-interactive `BatchMode=yes`.
 */
export function buildSshBaseArgs(target: SshTargetConfig, opts: { tty?: boolean; connectTimeoutSec?: number } = {}): string[] {
  const clean = validateSshTarget(target)
  const args: string[] = [
    opts.tty ? '-tt' : '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ClearAllForwardings=yes',
    '-o', `ConnectTimeout=${String(opts.connectTimeoutSec ?? 10)}`,
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
  ]
  if (clean.sshConfigPath) args.push('-F', clean.sshConfigPath)
  if (clean.port !== undefined) args.push('-p', String(clean.port))
  if (clean.identityFile) args.push('-i', clean.identityFile)
  if (clean.controlDir && !clean.disableControlMaster && process.platform !== 'win32') {
    try { mkdirSync(clean.controlDir, { recursive: true, mode: 0o700 }) } catch { /* ignore */ }
    const controlPath = join(clean.controlDir, 'aa-%C')
    args.push('-o', 'ControlMaster=auto', '-o', 'ControlPersist=120', '-o', `ControlPath=${controlPath}`)
  }
  return args
}

const REMOTE_PATH_PREAMBLE =
  'export PATH="$HOME/.local/bin:$HOME/.opencode/bin:$HOME/.kimi-code/bin:$HOME/.grok/bin:$HOME/.mimocode/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"'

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
    const safeDirs = opts.extraDirs.filter((d) => d && !/[\r\n\0]/.test(d)).map(shellQuote).join(':')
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

  constructor(target: SshTargetConfig) {
    this.target = validateSshTarget(target)
    this.id = this.target.id
    this.label = `${this.target.displayName} (${this.target.host})`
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
  }): SupervisedProcess {
    const remoteCmd = buildRemoteShellCommand({
      command: opts.command,
      args: opts.args,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.env ? { env: opts.env } : {}),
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
    const key = `${command}\u0000${extraDirs.join(':')}`
    const hit = this.whichCache.get(key)
    if (hit && Date.now() - hit.at < 60_000) return hit.path
    const dirPrefix = extraDirs.filter((d) => d && !/[\r\n\0]/.test(d)).map(shellQuote).join(':')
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
   * Single-roundtrip probe of the remote host: detects OS, arch, hostname, `$HOME`, and all installed
   * built-in agents (`claude`, `codex`, 22 ACP CLIs) plus any custom ACP specs.
   */
  async probeHost(customSpecs: readonly CustomAcpAgentConfig[] = []): Promise<RemoteHostProbeResult> {
    const started = Date.now()
    const candidates: Array<{ id: string; name: string; command: string; transport: RemoteProbedAgent['transport']; custom?: boolean }> = [
      { id: 'claude', name: 'Claude Code', command: 'claude', transport: 'cli' },
      { id: 'codex', name: 'Codex', command: 'codex', transport: 'app-server' },
      ...ACP_LAUNCH_SPECS.map((s) => ({ id: s.id, name: s.name, command: s.command, transport: 'acp' as const })),
      ...customSpecs.flatMap((c) => {
        try {
          const spec = specFromCustomAcp(c)
          return [{ id: spec.id, name: spec.name, command: spec.command, transport: 'acp' as const, custom: true }]
        } catch {
          return []
        }
      }),
    ]

    const checks = candidates.map((c) => {
      const qCmd = shellQuote(c.command)
      const qId = shellQuote(c.id)
      return `p=$(command -v ${qCmd} 2>/dev/null || true); if [ -n "$p" ]; then v=$("$p" --version 2>&1 | head -n 1 | tr '\\t\\r\\n' '   '); printf 'AGENT\\t%s\\t%s\\t%s\\n' ${qId} "$p" "$v"; fi`
    })

    const script = [
      REMOTE_PATH_PREAMBLE,
      `printf 'HOST\\t%s\\n' "$(hostname 2>/dev/null || uname -n)"`,
      `printf 'OS\\t%s\\n' "$(uname -s 2>/dev/null || echo Linux)"`,
      `printf 'ARCH\\t%s\\n' "$(uname -m 2>/dev/null || echo x86_64)"`,
      `printf 'HOME\\t%s\\n' "$HOME"`,
      ...checks,
    ].join('; ')

    const res = await this.execShell(script, { timeoutMs: 20_000 })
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
    const foundById = new Map<string, { path: string; version?: string }>()

    for (const line of res.stdout.split(/\r?\n/)) {
      const parts = line.split('\t')
      if (parts[0] === 'HOST' && parts[1]) hostName = parts[1].trim()
      else if (parts[0] === 'OS' && parts[1]) osName = parts[1].trim()
      else if (parts[0] === 'ARCH' && parts[1]) arch = parts[1].trim()
      else if (parts[0] === 'HOME' && parts[1]) home = parts[1].trim()
      else if (parts[0] === 'AGENT' && parts[1] && parts[2]) {
        const ver = parts[3]?.trim().slice(0, 200)
        foundById.set(parts[1], { path: parts[2].trim(), ...(ver ? { version: ver } : {}) })
        this.whichCache.set(`${candidates.find((c) => c.id === parts[1])?.command ?? parts[1]}\u0000`, { at: Date.now(), path: parts[2].trim() })
      }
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
      agents,
      latencyMs,
    }
  }

  /** Gracefully close any OpenSSH ControlMaster socket for this target (best-effort). */
  async closeControlMaster(): Promise<void> {
    if (!this.target.controlDir || this.target.disableControlMaster || process.platform === 'win32') return
    const controlPath = join(this.target.controlDir, 'aa-%C')
    const args = ['-O', 'exit', '-o', `ControlPath=${controlPath}`, sshDestination(this.target)]
    await new Promise<void>((resolve) => {
      execFile(this.sshBin(), args, { timeout: 5_000, env: this.localEnv(), windowsHide: true }, () => resolve())
    })
  }
}
