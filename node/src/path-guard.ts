/**
 * Shared device-side sensitive-path guard and child environment scrubber (Gate 4).
 *
 * Enforces canonicalized realpath + lexical path checks across:
 *   - Built-in device tools (`fs.read`, `fs.list`, `fs.write`, `shell.exec` cwd)
 *   - Local file-access RPC (`node.file.stat`, `node.file.read_chunk`)
 *   - Vault write boundary (device tools may NEVER write directly into `locations.vault.path`,
 *     preventing unattributed disk writes from bypassing Hub document validation)
 */
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { ProtocolError } from '@anywhereai/protocol'
import { expandTilde } from './locations/paths.ts'
import type { ResolvedLocations } from './locations/resolve.ts'

export type DevicePathMode = 'read' | 'list' | 'write' | 'cwd'

export interface DevicePathGuardOptions {
  homeDir: string
  locations?: ResolvedLocations
  mode: DevicePathMode
  field?: string
  allowTilde?: boolean
}

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32'

/** Sensitive entries under a user's home directory that device tools must never read, list, write, or cwd into. */
export const SENSITIVE_HOME_REL_PATHS: readonly string[] = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
  '.gcloud',
  '.config/gcloud',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.pgpass',
  '.claude',
  '.codex',
  '.dsh',
  '.anywhereai',
  'Library/Keychains',
]

/** Shell startup files that device tools must never overwrite (persistence / command injection vector). */
const SENSITIVE_HOME_WRITE_FILES: readonly string[] = [
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.zshrc',
  '.zprofile',
  '.zlogin',
  '.zshenv',
  '.profile',
]

/** Host-level system and AnywhereAI server secret paths that device tools must never touch. */
export const SENSITIVE_SYSTEM_PATHS: readonly string[] = [
  '/etc/anywhereai',
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers',
  '/etc/sudoers.d',
  '/etc/ssl/private',
  '/var/lib/anywhereai/data',
  '/var/lib/anywhereai-chief',
]

const PROC_SECRET_RE = /^\/proc\/(?:\d+|self|thread-self)\/(?:environ|mem|maps|pagemap|fd(?:\/|$)|root(?:\/|$))/

const SCRUB_ENV_EXACT = new Set([
  'ANYWHERE_AGENT_TOKEN',
  'ANYWHERE_BOT_TOKEN',
  'ANYWHERE_REPORTER_TOKEN',
  'ANYWHERE_TOKEN',
  'AA_ADMIN_TOKEN',
  'AA_DEVICE_TOKEN',
  'AA_CLIENT_TOKEN',
  'AA_PAIR_CODE',
  'AA_MODEL_API_KEY',
  'AA_JWT_SECRET',
  'AA_ENCRYPTION_KEY',
  'AA_MCP_CREDENTIAL_KEY',
  'DATABASE_URL',
  'PGPASSWORD',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'DEEPSEEK_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
])

const SCRUB_ENV_RE = /^(?:AA|ANYWHERE)_.*(?:TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL)/i

function validation(message: string, details?: Record<string, unknown>): ProtocolError {
  return new ProtocolError('E_VALIDATION', message, details as never)
}

function forbidden(message: string, details?: Record<string, unknown>): ProtocolError {
  return new ProtocolError('E_FORBIDDEN', message, details as never)
}

function normKey(p: string): string {
  const n = normalize(p).replace(/[\\/]+$/, '') || sep
  return CASE_INSENSITIVE_FS ? n.toLowerCase() : n
}

export function isPathWithin(candidate: string, root: string): boolean {
  const c = normKey(candidate)
  const r = normKey(root)
  if (c === r) return true
  const prefix = r.endsWith(sep) ? r : r + sep
  return c.startsWith(prefix)
}

/**
 * Resolve the canonical realpath of `absPath`, walking up to the deepest existing ancestor
 * when the leaf (or nested new parent directories) do not exist yet.
 */
export function canonicalizePath(absPath: string): string {
  const resolved = resolve(absPath)
  let cur = resolved
  const tail: string[] = []
  for (;;) {
    try {
      const real = realpathSync(cur)
      return tail.length === 0 ? real : resolve(real, ...tail.reverse())
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return resolved
      const seg = cur.slice(parent.length).replace(/^[\\/]+/, '')
      if (seg) tail.push(seg)
      cur = parent
    }
  }
}

const UNC_OR_DEVICE_PREFIX_RE = /^[\\/]{2}/
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/

/** Validate a device path lexically (non-empty, no NUL/newlines, no UNC/device namespace, absolute, no `..` traversal). */
export function assertLexicalPath(
  raw: unknown,
  field = 'path',
  opts: { allowTilde?: boolean; homeDir?: string; platform?: string } = {},
): string {
  if (typeof raw !== 'string' || raw === '' || raw.includes('\0') || /[\r\n]/.test(raw)) {
    throw validation(`${field} must be a non-empty path`, { field })
  }
  if (UNC_OR_DEVICE_PREFIX_RE.test(raw)) {
    throw validation(`${field} must not be a UNC or device namespace path`, { field })
  }
  if (raw.split(/[\\/]+/).includes('..')) {
    throw validation(`${field} must not contain '..'`, { field })
  }
  const expanded = opts.allowTilde && opts.homeDir && (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\'))
    ? expandTilde(raw, opts.homeDir)
    : raw
  if (UNC_OR_DEVICE_PREFIX_RE.test(expanded)) {
    throw validation(`${field} must not be a UNC or device namespace path`, { field })
  }
  const effPlatform = opts.platform ?? process.platform
  if (effPlatform === 'win32') {
    if (!WIN_DRIVE_ABS_RE.test(expanded) || expanded.includes('"')) {
      throw validation(`${field} must be a valid Windows drive-letter absolute path`, { field })
    }
  } else if (!isAbsolute(expanded)) {
    throw validation(`${field} must be an absolute path`, { field })
  }
  if (expanded.split(/[\\/]+/).includes('..')) {
    throw validation(`${field} must not contain '..'`, { field })
  }
  return normalize(expanded)
}

function expandVariants(paths: Iterable<string>): string[] {
  const out = new Set<string>()
  for (const p of paths) {
    if (!p) continue
    const abs = resolve(p)
    out.add(abs)
    try { out.add(canonicalizePath(abs)) } catch { /* ignore */ }
  }
  return [...out]
}

function isInsideSealedVault(candidate: string, vaultRoots: string[]): boolean {
  for (const vr of vaultRoots) {
    if (!isPathWithin(candidate, vr)) continue
    const rel = relative(normKey(vr), normKey(candidate))
    if (!rel) continue
    const first = rel.split(/[\\/]+/)[0]?.toLowerCase()
    if (first === 'sealed') return true
  }
  return false
}

/**
 * Resolve the platform-managed isolated git worktrees root (`<AA_HOME>/worktrees`).
 * Only paths strictly nested INSIDE this root (with no symlink escaping outside) are exempted from
 * the `.anywhereai` / runtime-state block so allocated worktrees can be used as session `cwd`s
 * while all other runtime state (`tokens`, `state.json`, `hubs/`, etc.) stays strictly forbidden.
 */
export function resolveWorktreesRoot(homeDir: string, locations?: ResolvedLocations): string {
  if (locations) {
    const aaHome = normKey(locations.home.path) === normKey(homeDir)
      ? locations.shellData.path
      : locations.home.path
    return join(aaHome, 'worktrees')
  }
  return join(homeDir, '.anywhereai', 'worktrees')
}

export function isStrictIsolatedWorktreePath(
  lexical: string,
  canonical: string,
  homeDir: string,
  locations?: ResolvedLocations,
): boolean {
  const roots = expandVariants([resolveWorktreesRoot(homeDir, locations)])
  const lexIn = roots.some((r) => isPathWithin(lexical, r) && normKey(lexical) !== normKey(r))
  const canIn = roots.some((r) => isPathWithin(canonical, r) && normKey(canonical) !== normKey(r))
  return lexIn && canIn
}

/**
 * Validate a device path against lexical rules, symlink escape, sensitive credential/host directories,
 * runtime state dirs, and (for writes) the Vault replica boundary & shell rc files.
 *
 * Returns `{ lexical, canonical }` so callers can open/write the canonical target with `O_NOFOLLOW`.
 */
export function assertDevicePathAllowed(
  rawPath: unknown,
  opts: DevicePathGuardOptions,
): { lexical: string; canonical: string } {
  const field = opts.field ?? 'path'
  const lexical = assertLexicalPath(rawPath, field, {
    allowTilde: opts.allowTilde === true,
    homeDir: opts.homeDir,
  })

  // For writes, refuse writing directly through an existing symlink leaf.
  if (opts.mode === 'write') {
    try {
      if (lstatSync(lexical).isSymbolicLink()) {
        throw forbidden('writing through a symbolic link is forbidden', { field, path: lexical, reason: 'symlink_write' })
      }
    } catch (e) {
      if (e instanceof ProtocolError) throw e
      // ENOENT / ENOTDIR is expected for new files.
    }
  }

  const canonical = canonicalizePath(lexical)
  const candidates = lexical === canonical ? [canonical] : [lexical, canonical]
  const inIsolatedWorktree = isStrictIsolatedWorktreePath(lexical, canonical, opts.homeDir, opts.locations)

  // 1. /proc process memory/environ guards (Linux)
  for (const c of candidates) {
    const posixLike = c.replace(/\\/g, '/')
    if (PROC_SECRET_RE.test(posixLike)) {
      throw forbidden('access to sensitive system path is forbidden', { field, path: lexical, reason: 'sensitive_system_path' })
    }
  }

  // 2. Host/system secret paths
  const sysDenied = expandVariants(SENSITIVE_SYSTEM_PATHS)
  for (const c of candidates) {
    for (const root of sysDenied) {
      if (isPathWithin(c, root)) {
        throw forbidden('access to sensitive system path is forbidden', { field, path: lexical, reason: 'sensitive_system_path' })
      }
    }
  }

  // 3. Home-relative credential/agent-config directories
  const homeRoots = expandVariants([opts.homeDir, homedir()])
  for (const h of homeRoots) {
    for (const rel of SENSITIVE_HOME_REL_PATHS) {
      if (rel === '.anywhereai' && inIsolatedWorktree) continue
      const deniedRoot = join(h, rel)
      for (const c of candidates) {
        if (isPathWithin(c, deniedRoot)) {
          throw forbidden(`access to sensitive path ${rel} is forbidden`, { field, path: lexical, reason: 'sensitive_home_path' })
        }
      }
    }
    if (opts.mode === 'write') {
      for (const rc of SENSITIVE_HOME_WRITE_FILES) {
        const deniedFile = join(h, rc)
        for (const c of candidates) {
          if (isPathWithin(c, deniedFile)) {
            throw forbidden(`writing shell profile ${rc} is forbidden`, { field, path: lexical, reason: 'sensitive_shell_profile' })
          }
        }
      }
    }
  }

  // 4. Node runtime state & Vault boundaries
  if (opts.locations) {
    const wsVariants = expandVariants([opts.locations.workspace.path])
    const runtimeDirs = [opts.locations.home.path, opts.locations.shellData.path].filter((d) => {
      // Guard runtime state unless a test explicitly colocated workspace inside it.
      const dv = expandVariants([d])
      return !wsVariants.some((w) => dv.some((dr) => isPathWithin(w, dr)))
    })
    const runtimeDenied = expandVariants(runtimeDirs)
    if (!inIsolatedWorktree) {
      for (const c of candidates) {
        for (const root of runtimeDenied) {
          if (isPathWithin(c, root)) {
            throw forbidden('access to AnywhereAI runtime state is forbidden', { field, path: lexical, reason: 'runtime_state_path' })
          }
        }
      }
    }

    const vaultRoots = expandVariants([opts.locations.vault.path])
    for (const c of candidates) {
      if (isInsideSealedVault(c, vaultRoots)) {
        throw forbidden('access to sealed Vault documents is forbidden', { field, path: lexical, reason: 'sealed_vault_path' })
      }
      if (opts.mode === 'write') {
        for (const vr of vaultRoots) {
          if (isPathWithin(c, vr)) {
            throw forbidden('direct device tool writes into the Vault directory are forbidden', {
              field,
              path: lexical,
              reason: 'vault_direct_write',
            })
          }
        }
      }
    }
  }

  return { lexical, canonical }
}

/** Return a copy of `env` with AnywhereAI, Hub, DB, and cloud/model credentials stripped for child exec processes. */
export function scrubChildEnv(env: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue
    if (SCRUB_ENV_EXACT.has(k) || SCRUB_ENV_RE.test(k)) continue
    out[k] = v
  }
  return out
}
