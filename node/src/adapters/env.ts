/**
 * Finding agent CLIs and the environment they run in. Ported (TypeScript) from DS-Bot
 * ds-bot/src/host/local-agents/discover.js — Apache-2.0, Copyright DS-Bot contributors; see NOTICE.
 *
 * Ensures agents installed anywhere on the user's machine (login-shell PATH, npm/pnpm/yarn/bun/
 * nvm/fnm/volta/asdf/mise/cargo/go/pipx/uv/Homebrew, agent-specific folders such as ~/.gemini/bin
 * for Antigravity `agy`, and Windows AppData/scoop shims) are reliably discovered and launched even
 * when the desktop app starts with a sparse GUI PATH.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, win32 } from 'node:path'

/** Variables that would shadow the CLI's own sign-in or leak ours. */
const DROP_EXACT = new Set([
  'ACP_BACKEND', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY', 'ELECTRON_RUN_AS_NODE',
])
const DROP_PREFIX = ['DS_BOT_', 'DSH_', 'ANTIGRAVITY_', 'AGY_', 'DEEPSEEK_', 'AA_']

const REFRESH_TTL_MS = 60_000
const SHELL_PROBE_TIMEOUT_MS = 3_500
const PATH_SENTINEL_START = '__AA_PATH_S__'
const PATH_SENTINEL_END = '__AA_PATH_E__'

let cachedShellDirs: { at: number; dirs: string[] } = { at: 0, dirs: [] }
let refreshInFlight: Promise<readonly string[]> | undefined

function splitPathList(value: string | undefined, sep = delimiter): string[] {
  if (!value) return []
  return value.split(sep).map((s) => s.trim()).filter(Boolean)
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    if (!item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function parseSemverTuple(name: string): [number, number, number] {
  const m = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(name)
  if (!m) return [0, 0, 0]
  return [Number(m[1] ?? 0), Number(m[2] ?? 0), Number(m[3] ?? 0)]
}

function compareDescVersion(a: string, b: string): number {
  const ta = parseSemverTuple(a)
  const tb = parseSemverTuple(b)
  for (let i = 0; i < 3; i++) {
    if (ta[i]! !== tb[i]!) return tb[i]! - ta[i]!
  }
  return b.localeCompare(a)
}

function listChildBinDirs(parentDir: string, filter: (name: string) => boolean, subSegments: readonly string[]): string[] {
  try {
    const entries = readdirSync(parentDir)
      .filter(filter)
      .sort(compareDescVersion)
      .slice(0, 16)
    const out: string[] = []
    for (const entry of entries) {
      const candidate = join(parentDir, entry, ...subSegments)
      if (existsSync(candidate)) out.push(candidate)
    }
    return out
  } catch {
    return []
  }
}

export function windowsLocalAppDataBinDirectories(
  home: string,
  folder: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const localAppData = Object.entries(env)
    .find(([k]) => k.toUpperCase() === 'LOCALAPPDATA')?.[1]
    ?.trim()
  const dirs: string[] = []
  if (localAppData && win32.isAbsolute(localAppData)) {
    dirs.push(join(localAppData, folder, 'bin'))
  }
  dirs.push(join(home, 'AppData', 'Local', folder, 'bin'))
  return dedupeStrings(dirs)
}

/**
 * Well-known executable install directories across package managers, version managers,
 * language toolchains, and native agent installers.
 */
export function getCommonSearchDirs(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  opts: { existingOnly?: boolean } = {},
): string[] {
  const candidates: string[] = []
  if (platform === 'win32') {
    const appData = Object.entries(env).find(([k]) => k.toUpperCase() === 'APPDATA')?.[1]?.trim() || join(home, 'AppData', 'Roaming')
    const localAppData = Object.entries(env).find(([k]) => k.toUpperCase() === 'LOCALAPPDATA')?.[1]?.trim() || join(home, 'AppData', 'Local')
    const programFiles = Object.entries(env).find(([k]) => k.toUpperCase() === 'PROGRAMFILES')?.[1]?.trim() || 'C:\\Program Files'
    candidates.push(
      join(home, '.local', 'bin'),
      join(home, '.gemini', 'bin'),
      ...windowsLocalAppDataBinDirectories(home, 'agy', env),
      ...windowsLocalAppDataBinDirectories(home, 'qwen-code', env),
      join(localAppData, 'Kiro-Cli'),
      ...windowsLocalAppDataBinDirectories(home, 'kiro-cli', env),
      join(localAppData, 'devin', 'cli', 'bin'),
      join(home, '.opencode', 'bin'),
      join(home, '.kimi-code', 'bin'),
      join(home, '.kilo', 'bin'),
      join(home, '.grok', 'bin'),
      join(home, '.mimocode', 'bin'),
      join(home, '.hermes', 'bin'),
      join(appData, 'npm'),
      join(localAppData, 'pnpm'),
      join(home, '.volta', 'bin'),
      join(home, '.bun', 'bin'),
      join(home, '.cargo', 'bin'),
      join(home, 'scoop', 'shims'),
      join(home, 'go', 'bin'),
      join(home, 'bin'),
      join(programFiles, 'nodejs'),
    )
  } else {
    const pnpmHome = env['PNPM_HOME']?.trim()
    const goPath = env['GOPATH']?.trim()
    const grokHome = env['GROK_HOME']?.trim()
    const hermesHome = env['HERMES_HOME']?.trim()
    candidates.push(
      // User & native agent install dirs
      join(home, '.local', 'bin'),
      join(home, '.gemini', 'bin'),
      join(home, '.gemini', 'antigravity', 'bin'),
      join(home, '.antigravity', 'antigravity', 'bin'),
      ...(platform === 'darwin' ? [join(home, 'Library', 'Application Support', 'Antigravity', 'bin')] : []),
      join(home, '.claude', 'local'),
      join(home, '.claude', 'bin'),
      join(home, '.codex', 'bin'),
      join(home, '.opencode', 'bin'),
      join(home, '.kimi-code', 'bin'),
      join(home, '.kimi', 'bin'),
      join(home, '.kilo', 'bin'),
      ...(grokHome ? [join(grokHome, 'bin')] : []),
      join(home, '.grok', 'bin'),
      join(home, '.mimocode', 'bin'),
      ...(hermesHome ? [join(hermesHome, 'bin')] : []),
      join(home, '.hermes', 'bin'),
      join(home, '.cursor', 'bin'),
      ...(platform === 'darwin' ? ['/Applications/Cursor.app/Contents/Resources/app/bin'] : []),
      join(home, '.codebuddy', 'bin'),
      join(home, '.qwen', 'bin'),
      join(home, '.goose', 'bin'),
      join(home, '.config', 'goose', 'bin'),
      join(home, '.kiro', 'bin'),
      join(home, '.cline', 'bin'),
      join(home, '.factory', 'bin'),
      join(home, '.omp', 'bin'),
      join(home, '.augment', 'bin'),
      join(home, '.qoder', 'bin'),
      join(home, '.local', 'share', 'devin', 'cli', '_versions', 'current', 'bin'),
      // JS/TS package & Node version managers
      ...(pnpmHome ? [pnpmHome] : []),
      platform === 'darwin' ? join(home, 'Library', 'pnpm') : join(home, '.local', 'share', 'pnpm'),
      join(home, '.volta', 'bin'),
      join(home, '.bun', 'bin'),
      join(home, '.npm-global', 'bin'),
      join(home, '.npm-packages', 'bin'),
      join(home, '.npm', 'bin'),
      join(home, '.yarn', 'bin'),
      join(home, '.config', 'yarn', 'global', 'node_modules', '.bin'),
      join(home, '.fnm', 'current', 'bin'),
      platform === 'darwin'
        ? join(home, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin')
        : join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
      join(home, '.asdf', 'shims'),
      join(home, '.local', 'share', 'mise', 'shims'),
      join(home, '.nodenv', 'shims'),
      join(home, '.n', 'bin'),
      ...listChildBinDirs(join(home, '.nvm', 'versions', 'node'), (n) => /^v?\d+/.test(n), ['bin']),
      ...listChildBinDirs(
        platform === 'darwin'
          ? join(home, 'Library', 'Application Support', 'fnm', 'node-versions')
          : join(home, '.local', 'share', 'fnm', 'node-versions'),
        (n) => /^v?\d+/.test(n),
        ['installation', 'bin'],
      ),
      ...listChildBinDirs(join(home, '.local'), (n) => /^node/i.test(n), ['bin']),
      // Other language toolchains & system package managers
      join(home, '.cargo', 'bin'),
      goPath ? join(goPath, 'bin') : join(home, 'go', 'bin'),
      join(home, '.pyenv', 'shims'),
      join(home, '.nix-profile', 'bin'),
      join(home, 'bin'),
      ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/opt/local/bin'] : []),
      ...(platform === 'linux' ? ['/home/linuxbrew/.linuxbrew/bin', '/snap/bin'] : []),
      '/nix/var/nix/profiles/default/bin',
      '/usr/local/bin',
      '/usr/local/sbin',
    )
  }

  const deduped = dedupeStrings(candidates)
  if (opts.existingOnly) {
    return deduped.filter((d) => {
      try { return existsSync(d) } catch { return false }
    })
  }
  return deduped
}

export function getCachedShellSearchDirs(): readonly string[] {
  return cachedShellDirs.dirs
}

/** @internal Exposed for deterministic unit tests. */
export function __setCachedShellSearchDirsForTest(dirs: readonly string[], at: number = Date.now()): void {
  cachedShellDirs = { at, dirs: [...dirs] }
  refreshInFlight = undefined
}

/** @internal Reset cached login-shell PATH discovery state. */
export function __resetSearchDirsCacheForTest(): void {
  cachedShellDirs = { at: 0, dirs: [] }
  refreshInFlight = undefined
}

function runQuickStdout(file: string, args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let child: ChildProcess
    const done = (val: string | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(val)
    }
    try {
      child = spawn(file, [...args], {
        env,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      })
    } catch {
      resolve(undefined)
      return
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      done(undefined)
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 65_536) stdout += chunk
    })
    child.once('error', () => done(undefined))
    child.once('close', (code) => {
      done(code === 0 ? stdout : undefined)
    })
  })
}

export function extractSentinelPath(stdout: string | undefined): string[] {
  if (!stdout) return []
  let lastMatch: string | undefined
  let idx = 0
  while (true) {
    const start = stdout.indexOf(PATH_SENTINEL_START, idx)
    if (start < 0) break
    const contentStart = start + PATH_SENTINEL_START.length
    const end = stdout.indexOf(PATH_SENTINEL_END, contentStart)
    if (end < 0) break
    lastMatch = stdout.slice(contentStart, end)
    idx = end + PATH_SENTINEL_END.length
  }
  if (!lastMatch) return []
  return splitPathList(lastMatch, ':').filter((p) => p.startsWith('/') && !/[\r\n\0]/.test(p))
}

/**
 * Probe the user's login shell PATH (including `.zshrc`/`.bashrc` for zsh/bash) and `npm prefix -g`
 * in the background with strict timeouts and a 60 s cache. Safe to call on every `scanAgents()`
 * invocation: returns immediately when cached.
 */
export function refreshSearchDirs(opts: { force?: boolean; timeoutMs?: number } = {}): Promise<readonly string[]> {
  if (!opts.force && cachedShellDirs.at > 0 && Date.now() - cachedShellDirs.at < REFRESH_TTL_MS) {
    return Promise.resolve(cachedShellDirs.dirs)
  }
  if (process.platform === 'win32') {
    cachedShellDirs = { at: Date.now(), dirs: [] }
    return Promise.resolve(cachedShellDirs.dirs)
  }
  if (!opts.force && refreshInFlight) return refreshInFlight

  const timeoutMs = opts.timeoutMs ?? SHELL_PROBE_TIMEOUT_MS
  const envShell = process.env['SHELL']?.trim()
  const shell = envShell && envShell.startsWith('/') && existsSync(envShell) ? envShell : '/bin/sh'
  const shellName = basename(shell).toLowerCase()
  const probeCmd = `printf "${PATH_SENTINEL_START}%s${PATH_SENTINEL_END}" "$PATH"`
  const probeEnv: NodeJS.ProcessEnv = { ...process.env }
  delete probeEnv['ELECTRON_RUN_AS_NODE']

  const task = (async (): Promise<readonly string[]> => {
    const probes: Array<Promise<string | undefined>> = [
      runQuickStdout(shell, ['-l', '-c', probeCmd], probeEnv, timeoutMs),
    ]
    // On macOS zsh and Ubuntu bash, PATH exports (nvm, pyenv, custom node/tool bins) very commonly
    // live in ~/.zshrc or ~/.bashrc rather than ~/.zprofile. Probing `-i -l -c` with stdin=/dev/null
    // and sentinel framing safely captures them without hanging or picking up shell banner noise.
    if (shellName === 'zsh' || shellName === 'bash') {
      probes.push(runQuickStdout(shell, ['-i', '-l', '-c', probeCmd], probeEnv, timeoutMs))
    }
    const [loginOut, interactiveLoginOut] = await Promise.all(probes)
    const shellDirs = dedupeStrings([
      ...extractSentinelPath(interactiveLoginOut),
      ...extractSentinelPath(loginOut),
    ])

    // Discover `npm prefix -g`/bin using the merged PATH so custom npm global prefixes are found.
    const mergedForNpm = dedupeStrings([
      ...splitPathList(process.env['PATH']),
      ...shellDirs,
      ...getCommonSearchDirs(homedir(), process.env, process.platform, { existingOnly: true }),
    ])
    const npmBin = findExecutable('npm', mergedForNpm.join(delimiter), [])
    const npmGlobalDirs: string[] = []
    if (npmBin) {
      const npmEnv: NodeJS.ProcessEnv = { ...probeEnv, PATH: mergedForNpm.join(delimiter) }
      const prefixOut = await runQuickStdout(npmBin, ['prefix', '-g'], npmEnv, Math.min(timeoutMs, 3_000))
      const prefix = prefixOut?.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('/'))
      if (prefix) npmGlobalDirs.push(join(prefix, 'bin'))
    }

    const dirs = dedupeStrings([...shellDirs, ...npmGlobalDirs])
    cachedShellDirs = { at: Date.now(), dirs }
    return dirs
  })().finally(() => {
    if (refreshInFlight === task) refreshInFlight = undefined
  })

  refreshInFlight = task
  return task
}

/** Combined lookup directories in priority order: basePath -> extraDirs -> cached shell PATH -> common dirs. */
export function getSearchDirs(
  home: string = homedir(),
  opts: {
    basePath?: string
    extraDirs?: readonly string[]
    includeShellPath?: boolean
    existingOnly?: boolean
  } = {},
): string[] {
  const pathVal = opts.basePath !== undefined
    ? opts.basePath
    : (process.env['PATH'] ?? process.env['Path'] ?? '')
  return dedupeStrings([
    ...splitPathList(pathVal),
    ...(opts.extraDirs ?? []),
    ...(opts.includeShellPath !== false ? cachedShellDirs.dirs : []),
    ...getCommonSearchDirs(home, process.env, process.platform, { existingOnly: opts.existingOnly ?? true }),
  ])
}

export function cleanEnv(base: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue
    if (DROP_EXACT.has(k) || DROP_PREFIX.some((p) => k.startsWith(p))) continue
    env[k] = v
  }
  // A CLI discovered outside a sparse GUI PATH (e.g. a `#!/usr/bin/env node` script in nvm/homebrew/
  // ~/.local/node*/bin) needs the same runtime folders in PATH to find its own interpreter.
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  const baseDirs = splitPathList(env[pathKey])
  const enrichedDirs = dedupeStrings([
    ...baseDirs,
    ...cachedShellDirs.dirs,
    ...getCommonSearchDirs(homedir(), base, process.platform, { existingOnly: true }),
  ])
  if (enrichedDirs.length > 0) {
    env[pathKey] = enrichedDirs.join(delimiter)
  }
  return { ...env, ...extra }
}

function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false
    if (process.platform !== 'win32') {
      accessSync(p, fsConstants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

function expandTilde(p: string, home: string = homedir()): string {
  if (p === '~') return home
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(home, p.slice(2))
  return p
}

/**
 * Absolute path of `name`, or undefined.
 * - Absolute / relative-with-slash / `~/...` paths are checked directly.
 * - When `searchPath` is omitted, searches `process.env.PATH`, `extraDirs`, cached login-shell PATH,
 *   and common local install directories.
 * - When `searchPath` is explicitly provided, searches `[...searchPath, ...extraDirs]`.
 */
export function findExecutable(
  name: string,
  searchPath?: string,
  extraDirs: readonly string[] = [],
  exclude?: (candidate: string) => boolean,
): string | undefined {
  if (!name) return undefined
  const isExcluded = (p: string): boolean => {
    if (!exclude) return false
    if (exclude(p)) return true
    try {
      const real = realpathSync(p)
      if (real !== p && exclude(real)) return true
    } catch { /* ignore */ }
    return false
  }
  const expanded = expandTilde(name)
  if (expanded.includes('/') || expanded.includes('\\')) {
    return isExecutableFile(expanded) && !isExcluded(expanded) ? expanded : undefined
  }
  const dirs = searchPath === undefined
    ? getSearchDirs(homedir(), { extraDirs, includeShellPath: true, existingOnly: false })
    : dedupeStrings([...splitPathList(searchPath), ...extraDirs])
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const p = join(dir, name + ext)
      if (isExecutableFile(p) && !isExcluded(p)) return p
    }
  }
  return undefined
}

// Windows npm/pnpm/yarn `.cmd`/`.bat` shim unwrapping (ported from DS-Bot discover.js):
// Node >=20.12 refuses to spawn `.cmd` directly without a shell (EINVAL), and cmd.exe mangles
// complex arguments. Only unwrap simple static shims whose target exists and has no unresolved
// batch variables, env assignments (e.g. `set "ELECTRON_RUN_AS_NODE=1"`), conditional logic, or
// extra runner flags (e.g. `--expose-internals`); everything else falls back to `cmd.exe /d /s /c`.
const SHIM_PROGRAM = /SET\s+(?:"_prog=(?:%~?dp0%?[\\/]?)?([^"\\\s]+?)(?:\.exe)?"|_prog=(?:%~?dp0%?[\\/]?)?([^"\\\s]+?)(?:\.exe)?)/iu
const SHIM_COMMENT = /^(?:@?rem(?:\s|$)|::)/iu
const SHIM_BOILERPLATE_LINE = new RegExp(
  '^(?:' + [
    '@?echo\\s+(?:off|on)',
    '@?setlocal(?:\\s+enableextensions)?',
    '@?endlocal',
    '@?exit(?:\\s+\\/b)?(?:\\s+(?:%errorlevel%|0))?',
    ':find_dp0',
    ':start',
    '@?goto\\s+:?start',
    '@?call\\s+:find_dp0',
    '@?set\\s+(?:"dp0=%~dp0"|dp0=%~dp0)',
    '@?set\\s+(?:"_prog=(?:%~?dp0%?[\\\\/]?)?[A-Za-z0-9._-]+(?:\\.exe)?"|_prog=(?:%~?dp0%?[\\\\/]?)?[A-Za-z0-9._-]+(?:\\.exe)?)',
    '@?set\\s+(?:"pathext=%pathext:[^"%]+%"|pathext=%pathext:[^"%\\s]+%)',
    '@?if\\s+exist\\s+"%~?dp0%?[\\\\/]?[^\\\\/"%:]+\\.exe"\\s*\\(?',
    '\\)?\\s*else\\s*\\(?',
    '\\)',
  ].join('|') + ')$',
  'iu',
)
const SHIM_CMD_SHIM_PREFIX = /^(?:@?endlocal\s*&\s*(?:goto\s+#_undefined_#\s+2>nul\s*\|\|\s*title\s+%comspec%\s*&\s*)?)?/iu
const SHIM_INVOKE_EXE = /^@?"([^"]+)"\s+%\*$/u
const SHIM_INVOKE_QUOTED_RUNNER = /^@?"([^"]+)"\s+"([^"]+)"\s+%\*$/u
const SHIM_INVOKE_BARE_RUNNER = /^@?([A-Za-z0-9._-]+)\s+"([^"]+)"\s+%\*$/u
const SHIM_BATCH_BUILTINS = new Set(['call', 'cmd', 'cmd.exe', 'echo', 'for', 'goto', 'if', 'set', 'start'])
const UNRESOLVED_BATCH_VAR = /%|![^!]+!/u
// Allow real Windows paths/args (spaces, parentheses like `Program Files (x86)`, brackets, Unicode)
// while rejecting cmd.exe metacharacters (`"`, `'`, `` ` ``, `&`, `|`, `<`, `>`, `^`, `%`, `!`, `;`, `$`, `*`, `?`, control chars).
const CMD_SAFE = /^[\p{L}\p{N}_\-.:/\\=@+,~ ()[\]]*$/u

export interface ResolvedSpawnLaunch {
  file: string
  args: string[]
  options?: Pick<SpawnOptions, 'windowsVerbatimArguments'>
  env?: Record<string, string>
}

type ParsedShimInvocation =
  | { kind: 'exe'; targetRaw: string }
  | { kind: 'quoted-runner'; runnerRaw: string; targetRaw: string }
  | { kind: 'bare-runner'; program: string; targetRaw: string }

function expandStaticShimPath(rawPath: string, dir: string): string | undefined {
  const trimmed = rawPath.trim()
  if (!trimmed) return undefined
  const stripped = trimmed.replace(/^%~?dp0%?[\\/]?/iu, '')
  if (!stripped || UNRESOLVED_BATCH_VAR.test(stripped)) return undefined
  return win32.resolve(dir, stripped)
}

function parseShimInvocation(line: string): ParsedShimInvocation | undefined {
  const stripped = line.replace(SHIM_CMD_SHIM_PREFIX, '').trim()
  const exeMatch = SHIM_INVOKE_EXE.exec(stripped)
  if (exeMatch) {
    return { kind: 'exe', targetRaw: exeMatch[1]! }
  }
  const quotedMatch = SHIM_INVOKE_QUOTED_RUNNER.exec(stripped)
  if (quotedMatch) {
    return { kind: 'quoted-runner', runnerRaw: quotedMatch[1]!, targetRaw: quotedMatch[2]! }
  }
  const bareMatch = SHIM_INVOKE_BARE_RUNNER.exec(stripped)
  if (bareMatch) {
    const program = bareMatch[1]!
    if (SHIM_BATCH_BUILTINS.has(program.toLowerCase())) return undefined
    return { kind: 'bare-runner', program, targetRaw: bareMatch[2]! }
  }
  return undefined
}

function quoteCmdToken(arg: string, isExecutable: boolean): string {
  const needsQuotes = isExecutable
    ? (arg === '' || /[ (),=]/.test(arg))
    : (arg === '' || /[ (),]/.test(arg))
  return needsQuotes ? `"${arg}"` : arg
}

function unwrapWindowsShim(
  shimContent: string,
  dir: string,
  deps: { exists: (p: string) => boolean; find: (name: string) => string | undefined },
): { file: string; script?: string } | undefined {
  const lines = shimContent.replace(/^\uFEFF/u, '').split(/\r?\n/u)
  const invocations: ParsedShimInvocation[] = []

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || SHIM_COMMENT.test(line)) continue
    if (line.includes('%*')) {
      const parsed = parseShimInvocation(line)
      if (!parsed) return undefined
      invocations.push(parsed)
      continue
    }
    if (!SHIM_BOILERPLATE_LINE.test(line)) {
      return undefined
    }
  }

  if (invocations.length === 0 || invocations.length > 2) return undefined

  const expandedTargets = invocations.map((inv) => expandStaticShimPath(inv.targetRaw, dir))
  const target = expandedTargets[0]
  if (!target) return undefined
  if (expandedTargets.some((t) => !t || t.toLowerCase() !== target.toLowerCase())) return undefined
  if (!deps.exists(target)) return undefined

  if (invocations.length === 1) {
    const inv = invocations[0]!
    if (inv.kind === 'exe') {
      return /\.exe$/iu.test(target) ? { file: target } : undefined
    }
    if (inv.kind === 'bare-runner') {
      const program = inv.program.replace(/\.exe$/iu, '')
      const localRunner = win32.join(dir, `${program}.exe`)
      const runner = deps.exists(localRunner) ? localRunner : deps.find(program)
      return runner !== undefined && /\.exe$/iu.test(runner) ? { file: runner, script: target } : undefined
    }
    if (inv.runnerRaw.toLowerCase() === '%_prog%') {
      const match = SHIM_PROGRAM.exec(shimContent)
      const program = match?.[1] ?? match?.[2] ?? 'node'
      const localRunner = win32.join(dir, `${program}.exe`)
      const runner = deps.exists(localRunner) ? localRunner : deps.find(program)
      return runner !== undefined && /\.exe$/iu.test(runner) ? { file: runner, script: target } : undefined
    }
    const named = expandStaticShimPath(inv.runnerRaw, dir)
    return named !== undefined && /\.exe$/iu.test(named) && deps.exists(named)
      ? { file: named, script: target }
      : undefined
  }

  // Two `%*` lines: allow only the standard Yarn/pnpm `IF EXIST "%~dp0\<prog>.exe" ... ELSE <prog> ...` pair.
  const [first, second] = invocations as [ParsedShimInvocation, ParsedShimInvocation]
  if (first.kind !== 'quoted-runner' || second.kind !== 'bare-runner') return undefined
  const program = second.program.replace(/\.exe$/iu, '')
  const localRunner = win32.join(dir, `${program}.exe`)
  const firstRunner = expandStaticShimPath(first.runnerRaw, dir)
  if (!firstRunner || firstRunner.toLowerCase() !== localRunner.toLowerCase()) return undefined
  const runner = deps.exists(localRunner) ? localRunner : deps.find(program)
  return runner !== undefined && /\.exe$/iu.test(runner) ? { file: runner, script: target } : undefined
}

export function resolveSpawnLaunch(
  executable: string,
  args: readonly string[],
  deps: {
    platform?: NodeJS.Platform
    readFile?: (p: string, enc: BufferEncoding) => string
    exists?: (p: string) => boolean
    find?: (name: string) => string | undefined
    comSpec?: string
  } = {},
): ResolvedSpawnLaunch {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/iu.test(executable)) {
    return { file: executable, args: [...args] }
  }
  const readFile = deps.readFile ?? ((p: string, enc: BufferEncoding) => readFileSync(p, enc))
  const exists = deps.exists ?? existsSync
  const find = deps.find ?? ((n: string) => findExecutable(n))
  let shim = ''
  try { shim = readFile(executable, 'utf8') } catch { /* fallback to cmd.exe */ }
  const unwrapped = unwrapWindowsShim(shim, win32.dirname(executable), { exists, find })
  if (unwrapped !== undefined) {
    return {
      file: unwrapped.file,
      args: unwrapped.script === undefined ? [...args] : [unwrapped.script, ...args],
    }
  }
  if (![executable, ...args].every((arg) => CMD_SAFE.test(arg))) {
    throw new Error(`${win32.basename(executable)} is a batch file that cannot be started safely with these arguments.`)
  }
  const line = [executable, ...args]
    .map((arg, idx) => quoteCmdToken(arg, idx === 0))
    .join(' ')
  return {
    file: deps.comSpec ?? (process.env['ComSpec'] || process.env['COMSPEC'] || 'cmd.exe'),
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { windowsVerbatimArguments: true },
  }
}

/** SIGTERM, then SIGKILL after `graceMs` (default 5 s) if the process is still there. Resolves when it exited. */
export function terminateChild(child: ChildProcess | undefined, graceMs = 5_000): Promise<void> {
  return new Promise((resolve) => {
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) { resolve(); return }
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* already gone */ } }, graceMs)
    timer.unref()
    child.once('exit', () => { clearTimeout(timer); resolve() })
    try { child.kill('SIGTERM') } catch { clearTimeout(timer); resolve() }
  })
}

export interface ProbeVersionResult {
  ok: boolean
  version?: string
  exitCode?: number | null
  spawnErrorCode?: string
  timedOut?: boolean
}

/** One bounded `--version` call; used for detection (never starts an interactive session). */
export function probeVersion(
  executable: string,
  args: readonly string[] = ['--version'],
  env: Record<string, string> = cleanEnv(),
  timeoutMs = 8_000,
): Promise<ProbeVersionResult> {
  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let stdout = ''
    let stderr = ''
    let child: ChildProcess

    const finish = (result: ProbeVersionResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    // Ensure the executable's own directory is on PATH (e.g. a node CLI placed beside its own node binary).
    const execDir = dirname(executable)
    const runEnv: Record<string, string> = { ...env }
    const pathKey = Object.keys(runEnv).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
    const currentPathDirs = splitPathList(runEnv[pathKey])
    if (execDir && execDir !== '.' && !currentPathDirs.includes(execDir)) {
      runEnv[pathKey] = [execDir, ...currentPathDirs].join(delimiter)
    }

    let launch: ResolvedSpawnLaunch
    try {
      launch = resolveSpawnLaunch(executable, args)
      child = spawn(launch.file, launch.args, {
        env: launch.env ? { ...runEnv, ...launch.env } : runEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        ...(launch.options ?? {}),
      })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      resolve({ ok: false, ...(code ? { spawnErrorCode: code } : {}) })
      return
    }

    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      finish({ ok: false, timedOut: true })
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 16_384) stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 16_384) stderr += chunk
    })
    child.once('error', (err: NodeJS.ErrnoException) => {
      finish({ ok: false, ...(err.code ? { spawnErrorCode: err.code } : {}) })
    })
    child.once('close', (code) => {
      const text = `${stdout}\n${stderr}`.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
      finish({
        ok: code === 0 && !timedOut,
        exitCode: code,
        ...(timedOut ? { timedOut: true } : {}),
        ...(text !== undefined ? { version: text } : {}),
      })
    })
  })
}
