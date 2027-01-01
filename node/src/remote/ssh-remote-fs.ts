/**
 * Remote filesystem, workspace browsing, file tools, session discovery/import, and interactive PTY terminal
 * implemented purely over `ssh -T` / `ssh -tt` (zero Node.js or daemon required on the remote host).
 */
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { appendFileSync, chmodSync, closeSync, existsSync, fstatSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, posix } from 'node:path'
import type { IPty } from 'node-pty'
import {
  DeviceVerbParamsSchema,
  FILE_CHUNK_DEFAULT_BYTES,
  FILE_CHUNK_MAX_BYTES,
  ProtocolError,
  fileMimeTypeForPath,
  isSafeGitRef,
  isSafeGitRelPath,
  isSafeGitRemoteUrl,
  type DeviceVerbParams,
  type DeviceVerbResult,
  type ParamsOf,
  type ResultOf,
  type TerminalInfo,
  type TerminalReadResult,
} from '@anywhereai/protocol'
import {
  HARDENED_GIT_BASE_ARGS,
  MIN_GIT_VERSION,
  isGitVersionAtLeast,
  parseGitVersion,
  scanGitConfigListOutput,
  scanGitConfigNullListOutput,
  scanGitConfigText,
  scrubSecrets,
} from '../git-verbs.ts'
import { buildSshBaseArgs, buildRemoteTerminalCommand, shellQuote, sshDestination, wrapPosixScriptForAnyRemoteShell, type SshTransport } from './ssh-transport.ts'
import {
  importAntigravityTranscript,
  importClaudeTranscript,
  importCodexRollout,
  importGeminiTranscript,
  importSimpleRoleJsonlTranscript,
  resolveAntigravityDbState,
} from '../discovery/transcript-import.ts'
import type { DeviceTool, RemoteDiscoveryBridge, RemoteFsBridge, TerminalController } from '../node.ts'
import type { ExternalRunState, ImportedHistoryBatch } from '../adapters/types.ts'
import { sanitizeSegment, type RemoteAttachmentStager } from '../attachments.ts'
import { trimIncompleteUtf8Tail } from '../file-access.ts'

const MAX_READ_BYTES = 1_048_576
const MAX_WRITE_BYTES = 1_048_576
const MAX_LIST_ENTRIES = 2_000
const WORKSPACE_BROWSE_LIMIT = 2_000
const WORKSPACE_CRUMBS_LIMIT = 100

function assertRemotePath(raw: unknown, field = 'path', remoteHome?: string): string {
  if (typeof raw !== 'string' || raw === '' || raw.includes('\0') || /[\r\n]/.test(raw)) {
    throw new ProtocolError('E_VALIDATION', `${field} must be a non-empty POSIX path`, { field, reason: 'invalid_working_dir' } as never)
  }
  const expanded = remoteHome && (raw === '~' || raw.startsWith('~/'))
    ? (raw === '~' ? remoteHome : posix.join(remoteHome, raw.slice(2)))
    : raw
  if (!expanded.startsWith('/')) {
    throw new ProtocolError('E_VALIDATION', `${field} must be an absolute path`, { field, reason: 'invalid_working_dir', path: raw } as never)
  }
  if (raw.split('/').includes('..') || expanded.split('/').includes('..')) {
    throw new ProtocolError('E_VALIDATION', `${field} must not contain '..'`, { field, reason: 'invalid_working_dir', path: raw } as never)
  }
  return posix.normalize(expanded)
}

function isWithinPosix(target: string, root: string): boolean {
  const t = posix.normalize(target)
  const r = posix.normalize(root)
  return t === r || t.startsWith(r.endsWith('/') ? r : `${r}/`)
}

/**
 * Match a structured remote script error sentinel ONLY on non-zero exit codes, and only as a standalone line
 * (never via naive `.includes()` on exit-0 stdout, where normal filenames or file contents may contain `__AA_*__`).
 */
function hasErrorSentinel(res: { code: number | null; stdout: string }, sentinel: string, exitCode: number): boolean {
  if (res.code === 0) return false
  if (res.code === exitCode) return true
  return res.stdout.split(/\r?\n/).some((line) => line.trim() === sentinel)
}

const REMOTE_SENSITIVE_HOME_RELS = [
  '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure', '.gcloud', '.config/gcloud',
  '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.pgpass',
  '.claude', '.codex', '.dsh', '.anywhereai', 'Library/Keychains',
] as const

const REMOTE_SENSITIVE_SYS_PATHS = [
  '/etc/anywhereai', '/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/sudoers.d', '/etc/ssl/private',
  '/var/lib/anywhereai/data', '/var/lib/anywhereai-chief',
] as const

const REMOTE_PROC_SECRET_RE = /^\/proc\/(?:\d+|self|thread-self)\/(?:environ|mem|maps|pagemap|fd(?:\/|$)|root(?:\/|$))/

function isRemoteWorktreePath(p: string, cleanHome: string): boolean {
  const norm = posix.normalize(p)
  const wtRoot = posix.join(cleanHome, '.anywhereai', 'worktrees')
  return norm !== wtRoot && isWithinPosix(norm, wtRoot)
}

function isRemotePathForbidden(p: string, cleanHome: string): boolean {
  const norm = posix.normalize(p)
  const inWorktree = isRemoteWorktreePath(norm, cleanHome)
  if (REMOTE_PROC_SECRET_RE.test(norm)) return true
  for (const sys of REMOTE_SENSITIVE_SYS_PATHS) {
    if (isWithinPosix(norm, sys)) return true
  }
  for (const rel of REMOTE_SENSITIVE_HOME_RELS) {
    if (rel === '.anywhereai' && inWorktree) continue
    if (isWithinPosix(norm, posix.join(cleanHome, rel))) return true
  }
  return false
}

const PY_SENSITIVE_GUARD = [
  'def aa_is_forbidden(rp, ssh_dir):',
  '  def inside(c, r):',
  '    return c == r or c.startswith((r if r.endswith("/") else r + "/"))',
  '  if rp.startswith("/proc/"):',
  '    parts = rp.split("/")',
  '    if len(parts) >= 4 and (parts[2].isdigit() or parts[2] in ("self", "thread-self")) and parts[3] in ("environ", "mem", "maps", "pagemap", "fd", "root"):',
  '      return True',
  `  for s in (${REMOTE_SENSITIVE_SYS_PATHS.map((p) => JSON.stringify(p)).join(', ')}):`,
  '    if inside(rp, s) or inside(rp, os.path.realpath(s)):',
  '      return True',
  '  rssh = os.path.realpath(ssh_dir)',
  '  if inside(rp, rssh):',
  '    return True',
  '  shome = os.path.dirname(ssh_dir)',
  '  rhome = os.path.realpath(shome)',
  '  wt_roots = (os.path.join(shome, ".anywhereai", "worktrees"), os.path.join(rhome, ".anywhereai", "worktrees"), os.path.realpath(os.path.join(rhome, ".anywhereai", "worktrees")))',
  '  in_wt = any(rp != w and inside(rp, w) for w in wt_roots)',
  `  for rel in (${REMOTE_SENSITIVE_HOME_RELS.map((p) => JSON.stringify(p)).join(', ')}):`,
  '    if rel == ".anywhereai" and in_wt:',
  '      continue',
  '    if inside(rp, os.path.join(shome, rel)) or inside(rp, os.path.join(rhome, rel)) or inside(rp, os.path.realpath(os.path.join(rhome, rel))):',
  '      return True',
  '  return False',
].join('\n')

/** Pure POSIX `/bin/sh` helper that resolves symlink targets (and nearest existing ancestors) to block sensitive host/home escapes. */
const POSIX_SH_SSH_GUARD = [
  'aa_resolve_path() {',
  '  _cur="$1"; _hops=0',
  '  while [ "$_hops" -lt 40 ]; do',
  '    _hops=$((_hops + 1))',
  '    if [ -d "$_cur" ]; then',
  '      _rd=$(cd "$_cur" 2>/dev/null && pwd -P) || return 1',
  '      printf "%s\\n" "$_rd"; return 0',
  '    fi',
  '    _dir=$(dirname "$_cur"); _base=$(basename "$_cur")',
  '    if [ -d "$_dir" ]; then',
  '      _rd=$(cd "$_dir" 2>/dev/null && pwd -P) || return 1',
  '      [ "$_rd" = "/" ] && _full="/$_base" || _full="$_rd/$_base"',
  '      if [ -L "$_full" ]; then',
  '        if command -v readlink >/dev/null 2>&1; then',
  '          _tgt=$(readlink "$_full" 2>/dev/null) || return 1',
  '        else',
  '          _line=$(ls -ld "$_full" 2>/dev/null) || return 1',
  '          _tgt="${_line#* -> }"',
  '          [ "$_tgt" != "$_line" ] || return 1',
  '        fi',
  '        case "$_tgt" in',
  '          /*) _cur="$_tgt" ;;',
  '          *) [ "$_rd" = "/" ] && _cur="/$_tgt" || _cur="$_rd/$_tgt" ;;',
  '        esac',
  '      else',
  '        printf "%s\\n" "$_full"; return 0',
  '      fi',
  '    else',
  '      _anc="$_dir"; _rem="$_base"',
  '      while [ ! -d "$_anc" ] && [ "$_anc" != "/" ] && [ "$_anc" != "." ]; do',
  '        _rem="$(basename "$_anc")/$_rem"',
  '        _anc=$(dirname "$_anc")',
  '      done',
  '      _rd=$(cd "$_anc" 2>/dev/null && pwd -P) || return 1',
  '      [ "$_rd" = "/" ] && printf "/%s\\n" "$_rem" || printf "%s/%s\\n" "$_rd" "$_rem"',
  '      return 0',
  '    fi',
  '  done',
  '  return 1',
  '}',
  'aa_check_not_ssh() {',
  '  _target="$1"; _ssh="$2"',
  '  _rt=$(aa_resolve_path "$_target") || { [ -L "$_target" ] && { echo "__AA_FORBIDDEN__"; exit 5; }; return 0; }',
  '  _rs=$(aa_resolve_path "$_ssh") || _rs="$_ssh"',
  '  case "$_rt" in "$_rs"|"$_rs"/*) echo "__AA_FORBIDDEN__"; exit 5 ;; esac',
  '  case "$_rt" in /etc/anywhereai|/etc/anywhereai/*|/etc/shadow|/etc/gshadow|/etc/sudoers|/etc/sudoers.d|/etc/sudoers.d/*|/etc/ssl/private|/etc/ssl/private/*|/var/lib/anywhereai/data|/var/lib/anywhereai/data/*|/var/lib/anywhereai-chief|/var/lib/anywhereai-chief/*|/proc/*/environ|/proc/*/mem|/proc/*/maps|/proc/*/pagemap|/proc/*/fd|/proc/*/fd/*|/proc/*/root|/proc/*/root/*) echo "__AA_FORBIDDEN__"; exit 5 ;; esac',
  '  _shome=$(dirname "$_ssh")',
  '  _rshome=$(aa_resolve_path "$_shome") || _rshome="$_shome"',
  '  _wt1="$_shome/.anywhereai/worktrees"; _wt2="$_rshome/.anywhereai/worktrees"',
  '  _rwt=$(aa_resolve_path "$_wt2") || _rwt="$_wt2"',
  '  _in_wt=0',
  '  case "$_rt" in "$_wt1"/*|"$_wt2"/*|"$_rwt"/*) _in_wt=1 ;; esac',
  `  for _rel in ${REMOTE_SENSITIVE_HOME_RELS.join(' ')}; do`,
  '    if [ "$_rel" = ".anywhereai" ] && [ "$_in_wt" = "1" ]; then continue; fi',
  '    _p1="$_shome/$_rel"; _p2="$_rshome/$_rel"',
  '    case "$_rt" in "$_p1"|"$_p1"/*|"$_p2"|"$_p2"/*) echo "__AA_FORBIDDEN__"; exit 5 ;; esac',
  '  done',
  '}',
].join('\n')

function posixCrumbs(target: string): Array<{ name: string; path: string }> {
  const crumbs: Array<{ name: string; path: string }> = []
  let at = posix.normalize(target)
  for (;;) {
    const name = posix.basename(at)
    crumbs.unshift({ name: name === '' ? at : name, path: at })
    const up = posix.dirname(at)
    if (up === at) break
    at = up
  }
  return crumbs.slice(-WORKSPACE_CRUMBS_LIMIT)
}

function posixParent(target: string): string | undefined {
  const norm = posix.normalize(target)
  const up = posix.dirname(norm)
  if (up === norm) return undefined
  return up
}

/** Remote workspace validation, directory browsing, folder creation, and binary chunked file reads over `ssh -T`. */
export function createRemoteFsBridge(transport: SshTransport, remoteHome: string): RemoteFsBridge {
  const cleanHome = assertRemotePath(remoteHome, 'remoteHome')
  const sshDir = posix.join(cleanHome, '.ssh')
  const CWD_CACHE_TTL_MS = 60_000
  const STAT_CACHE_TTL_MS = 2_000
  const cwdCache = new Map<string, { resolved: string; at: number }>()
  const cwdInflight = new Map<string, Promise<string>>()
  const statCache = new Map<string, { value: ResultOf<'node.file.stat'>; at: number }>()
  const statInflight = new Map<string, Promise<ResultOf<'node.file.stat'>>>()
  const assertReadable = (rawPath: unknown): string => {
    const p = assertRemotePath(rawPath, 'path', cleanHome)
    if (isRemotePathForbidden(p, cleanHome)) {
      throw new ProtocolError('E_FORBIDDEN', 'access to remote sensitive path is forbidden', { path: p, reason: 'sensitive_path' } as never)
    }
    return p
  }
  return {
    async validateCwd(candidate: string): Promise<string> {
      const target = assertReadable(candidate)
      const now = Date.now()
      const cached = cwdCache.get(target)
      if (cached && now - cached.at < CWD_CACHE_TTL_MS) return cached.resolved
      const inflight = cwdInflight.get(target)
      if (inflight) return inflight
      const req = (async () => {
        const qTarget = shellQuote(target)
        const qSsh = shellQuote(sshDir)
        const shValidate = [
          POSIX_SH_SSH_GUARD,
          't=$(cd "$1" 2>/dev/null && pwd -P) || { echo "__AA_NODIR__"; exit 2; }',
          'aa_check_not_ssh "$t" "$2"',
          'printf "REAL\\t%s\\n" "$t"',
        ].join('\n')
        const script = `/bin/sh -c ${shellQuote(shValidate)} _ ${qTarget} ${qSsh}`
        const res = await transport.execShell(script, { timeoutMs: 10_000 })
        if (hasErrorSentinel(res, '__AA_FORBIDDEN__', 5)) {
          throw new ProtocolError('E_FORBIDDEN', 'access to remote sensitive path is forbidden', { path: target, reason: 'sensitive_path' } as never)
        }
        if (hasErrorSentinel(res, '__AA_NODIR__', 2)) {
          throw new ProtocolError('E_VALIDATION', 'remote working directory does not exist', { path: target, reason: 'working_dir_not_found' } as never)
        }
        if (res.code === null) {
          throw new ProtocolError('E_TIMEOUT', 'remote working directory check timed out', { path: target } as never)
        }
        if (res.code === 255) {
          throw new ProtocolError('E_DEVICE_OFFLINE', res.stderr.trim().slice(0, 200) || 'SSH connection to remote host failed', { path: target } as never)
        }
        const realLine = res.stdout.split(/\r?\n/).find((l) => l.startsWith('REAL\t'))
        const resolved = realLine ? realLine.slice(5).trim() : res.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('/'))
        if (res.code !== 0 || !resolved) {
          throw new ProtocolError('E_VALIDATION', 'remote working directory does not exist', { path: target, reason: 'working_dir_not_found' } as never)
        }
        const norm = posix.normalize(resolved)
        if (isRemotePathForbidden(norm, cleanHome)) {
          throw new ProtocolError('E_FORBIDDEN', 'access to remote sensitive path is forbidden', { path: target, reason: 'sensitive_path' } as never)
        }
        cwdCache.set(target, { resolved: norm, at: Date.now() })
        if (cwdCache.size > 64) {
          const oldest = cwdCache.keys().next().value
          if (oldest !== undefined) cwdCache.delete(oldest)
        }
        return norm
      })().finally(() => { cwdInflight.delete(target) })
      cwdInflight.set(target, req)
      return req
    },

    async browse(path: string | undefined, showHidden: boolean): Promise<ResultOf<'node.workspace.browse'>> {
      const requested = path ? assertReadable(path) : cleanHome
      const qTarget = shellQuote(requested)
      const qSsh = shellQuote(sshDir)
      const pyBrowse = [
        'import errno, os, sys',
        'p, ssh_dir = sys.argv[1], sys.argv[2]',
        PY_SENSITIVE_GUARD,
        'real = os.path.realpath(p)',
        'if aa_is_forbidden(real, ssh_dir):',
        '  print("__AA_FORBIDDEN__"); sys.exit(5)',
        'try:',
        '  if not os.path.isdir(real):',
        '    print("__AA_ERR_NODIR__"); sys.exit(2)',
        '  print("REAL\\t" + real)',
        '  with os.scandir(real) as it:',
        '    for e in it:',
        '      try:',
        '        if e.is_dir(follow_symlinks=True):',
        '          print("DIR\\t" + e.name)',
        '      except OSError:',
        '        pass',
        'except OSError as exc:',
        '  if exc.errno == errno.ELOOP:',
        '    print("__AA_ELOOP__"); sys.exit(6)',
        '  print("__AA_ERR_NODIR__"); sys.exit(2)',
      ].join('\n')
      const shBrowse = [
        POSIX_SH_SSH_GUARD,
        'aa_check_not_ssh "$1" "$2"',
        't=$(cd "$1" 2>/dev/null && pwd -P) || { echo "__AA_ERR_NODIR__"; exit 2; }',
        'aa_check_not_ssh "$t" "$2"',
        'printf "REAL\\t%s\\n" "$t"',
        'prefix="$t"',
        '[ "$prefix" = "/" ] && prefix=""',
        'for p in "$prefix"/* "$prefix"/.*; do',
        '  [ -e "$p" ] || continue',
        '  n=$(basename "$p")',
        '  [ "$n" = "." ] || [ "$n" = ".." ] && continue',
        '  if [ -d "$p" ]; then printf "DIR\\t%s\\n" "$n"; fi',
        'done',
      ].join('\n')
      const dispatch = 'if command -v python3 >/dev/null 2>&1; then python3 -c "$3" "$1" "$2"; else /bin/sh -c "$4" _ "$1" "$2"; fi'
      const script = `/bin/sh -c ${shellQuote(dispatch)} _ ${qTarget} ${qSsh} ${shellQuote(pyBrowse)} ${shellQuote(shBrowse)}`
      const res = await transport.execShell(script, { timeoutMs: 15_000 })
      if (hasErrorSentinel(res, '__AA_FORBIDDEN__', 5)) {
        throw new ProtocolError('E_FORBIDDEN', 'access to remote sensitive path is forbidden', { path: requested, reason: 'sensitive_path' } as never)
      }
      if (hasErrorSentinel(res, '__AA_ELOOP__', 6)) {
        throw new ProtocolError('E_VALIDATION', 'too many levels of symbolic links', { path: requested } as never)
      }
      if (hasErrorSentinel(res, '__AA_ERR_NODIR__', 2)) {
        throw new ProtocolError('E_VALIDATION', 'remote directory does not exist or is not readable', { path: requested, reason: 'working_dir_not_found' } as never)
      }
      if (res.code === null) {
        throw new ProtocolError('E_TIMEOUT', 'remote directory listing timed out', { path: requested } as never)
      }
      if (res.code === 255) {
        throw new ProtocolError('E_DEVICE_OFFLINE', res.stderr.trim().slice(0, 200) || 'SSH connection to remote host failed', { path: requested } as never)
      }
      if (res.code !== 0) {
        throw new ProtocolError('E_VALIDATION', 'remote directory does not exist or is not readable', { path: requested, reason: 'working_dir_not_found' } as never)
      }
      let realPath = requested
      const entries: Array<{ name: string; path: string; hidden?: true }> = []
      for (const line of res.stdout.split(/\r?\n/)) {
        const idx = line.indexOf('\t')
        if (idx < 0) continue
        const tag = line.slice(0, idx)
        const val = line.slice(idx + 1)
        if (tag === 'REAL' && val.startsWith('/')) {
          realPath = posix.normalize(val)
        } else if (tag === 'DIR' && val) {
          const hidden = val.startsWith('.')
          if (hidden && !showHidden) continue
          const full = posix.join(realPath, val)
          if (val.length > 500 || full.length > 4_096) continue
          entries.push({ name: val, path: full, ...(hidden ? { hidden: true as const } : {}) })
        }
      }
      entries.sort((a, b) => {
        const al = a.name.toLowerCase(), bl = b.name.toLowerCase()
        if (al !== bl) return al < bl ? -1 : 1
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
      })
      const parent = posixParent(realPath)
      return {
        path: realPath,
        home: cleanHome,
        ...(parent !== undefined ? { parent } : {}),
        crumbs: posixCrumbs(realPath),
        entries: entries.slice(0, WORKSPACE_BROWSE_LIMIT),
      }
    },

    async create(name: string, parent: string | undefined): Promise<{ cwd: string }> {
      if (!name || name === '.' || name === '..' || /[\/\\\0\r\n]/.test(name)) {
        throw new ProtocolError('E_VALIDATION', 'invalid project name', { reason: 'invalid_project_name' } as never)
      }
      const base = parent ? assertReadable(parent) : posix.join(cleanHome, 'projects')
      const target = assertReadable(posix.join(base, name))
      const shCreate = [
        POSIX_SH_SSH_GUARD,
        'base="$1"; target="$2"; ssh_dir="$3"',
        'aa_check_not_ssh "$base" "$ssh_dir"',
        'aa_check_not_ssh "$target" "$ssh_dir"',
        'mkdir -p "$target" && cd "$target" && pwd -P',
      ].join('\n')
      const res = await transport.execShell(
        `/bin/sh -c ${shellQuote(shCreate)} _ ${shellQuote(base)} ${shellQuote(target)} ${shellQuote(sshDir)}`,
        { timeoutMs: 10_000 },
      )
      if (hasErrorSentinel(res, '__AA_FORBIDDEN__', 5)) {
        throw new ProtocolError('E_FORBIDDEN', 'access to remote sensitive path is forbidden', { path: target, reason: 'sensitive_path' } as never)
      }
      if (res.code === null) {
        throw new ProtocolError('E_TIMEOUT', 'creating remote directory timed out', { path: target } as never)
      }
      if (res.code === 255) {
        throw new ProtocolError('E_DEVICE_OFFLINE', res.stderr.trim().slice(0, 200) || 'SSH connection to remote host failed', { path: target } as never)
      }
      const resolved = res.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('/'))
      if (res.code !== 0 || !resolved) {
        throw new ProtocolError('E_INTERNAL', res.stderr.trim() || 'failed to create remote directory')
      }
      return { cwd: posix.normalize(resolved) }
    },

    async statFile(rawPath: string): Promise<ResultOf<'node.file.stat'>> {
      const target = assertReadable(rawPath)
      const now = Date.now()
      const cached = statCache.get(target)
      if (cached && now - cached.at < STAT_CACHE_TTL_MS) return cached.value
      const inflight = statInflight.get(target)
      if (inflight) return inflight
      const run = (async (): Promise<ResultOf<'node.file.stat'>> => {
        const qTarget = shellQuote(target)
        const qSsh = shellQuote(sshDir)
        const pyStat = [
          'import errno, os, stat, sys',
          'p, ssh_dir = sys.argv[1], sys.argv[2]',
          PY_SENSITIVE_GUARD,
          'rp = os.path.realpath(p)',
          'if aa_is_forbidden(rp, ssh_dir):',
          '  print("__AA_FORBIDDEN__"); sys.exit(5)',
          'try:',
          '  st = os.stat(p)',
          'except FileNotFoundError:',
          '  try:',
          '    os.lstat(p)',
          '    print("STAT\\tsymlink\\t0\\t0\\t0")',
          '    sys.exit(0)',
          '  except Exception:',
          '    print("__AA_NOFILE__"); sys.exit(2)',
          'except PermissionError:',
          '  print("__AA_EACCES__"); sys.exit(4)',
          'except OSError as exc:',
          '  if exc.errno == errno.ELOOP:',
          '    print("__AA_ELOOP__"); sys.exit(6)',
          '  if exc.errno == errno.ENOTDIR:',
          '    print("__AA_NOFILE__"); sys.exit(2)',
          '  sys.stderr.write(str(exc) + "\\n"); sys.exit(1)',
          'k = "file" if stat.S_ISREG(st.st_mode) else ("dir" if stat.S_ISDIR(st.st_mode) else "other")',
          'sz = st.st_size if k == "file" else 0',
          'print(f"STAT\\t{k}\\t{sz}\\t{int(st.st_mtime*1000)}\\t{int(st.st_ctime*1000)}")',
        ].join('\n')
        const shStat = [
          POSIX_SH_SSH_GUARD,
          'p="$1"; ssh_dir="$2"',
          'aa_check_not_ssh "$p" "$ssh_dir"',
          'if [ ! -e "$p" ] && [ ! -L "$p" ]; then echo "__AA_NOFILE__"; exit 2; fi',
          'if [ -d "$p" ]; then k=dir; sz=0',
          'elif [ -f "$p" ]; then k=file; sz=$(stat -L -c "%s" "$p" 2>/dev/null || stat -L -f "%z" "$p" 2>/dev/null || wc -c < "$p" 2>/dev/null | tr -d " \\t\\r\\n")',
          'elif [ -L "$p" ]; then k=symlink; sz=0',
          'else k=other; sz=0; fi',
          'mt=$(stat -L -c "%Y" "$p" 2>/dev/null || stat -L -f "%m" "$p" 2>/dev/null || echo 0)',
          'printf "STAT\\t%s\\t%s\\t%s\\t0\\n" "$k" "${sz:-0}" "$(( ${mt:-0} * 1000 ))"',
        ].join('\n')
        const script = [
          `if command -v python3 >/dev/null 2>&1; then`,
          `  python3 -c ${shellQuote(pyStat)} ${qTarget} ${qSsh}`,
          `else`,
          `  /bin/sh -c ${shellQuote(shStat)} _ ${qTarget} ${qSsh}`,
          `fi`,
        ].join('\n')
        const res = await transport.execShell(script, { timeoutMs: 15_000 })
        if (hasErrorSentinel(res, '__AA_FORBIDDEN__', 5)) {
          throw new ProtocolError('E_FORBIDDEN', 'access to remote sensitive path is forbidden', { path: target, reason: 'sensitive_path' } as never)
        }
        if (hasErrorSentinel(res, '__AA_ELOOP__', 6)) {
          throw new ProtocolError('E_VALIDATION', 'too many levels of symbolic links', { path: target } as never)
        }
        if (hasErrorSentinel(res, '__AA_NOFILE__', 2)) {
          throw new ProtocolError('E_NOT_FOUND', 'remote file does not exist', { path: target, reason: 'file_not_found' } as never)
        }
        if (hasErrorSentinel(res, '__AA_EACCES__', 4)) {
          throw new ProtocolError('E_FORBIDDEN', 'remote file permission denied', { path: target, reason: 'permission_denied' } as never)
        }
        const statLine = res.stdout.split(/\r?\n/).find((l) => l.startsWith('STAT\t'))
        if (res.code !== 0 || !statLine) {
          throw new ProtocolError('E_INTERNAL', res.stderr.trim() || 'remote stat failed', { path: target } as never)
        }
        const parts = statLine.split('\t')
        const rawKind = parts[1]
        const kind = rawKind === 'file' || rawKind === 'dir' || rawKind === 'symlink' ? rawKind : 'other'
        const size = Math.max(0, Number.parseInt(parts[2] ?? '0', 10) || 0)
        const mtimeMs = Math.max(0, Number.parseInt(parts[3] ?? '0', 10) || 0)
        const ctimeMs = Math.max(0, Number.parseInt(parts[4] ?? '0', 10) || 0)
        const mimeType = kind === 'file' ? fileMimeTypeForPath(target) : undefined
        const out: ResultOf<'node.file.stat'> = {
          path: target,
          kind,
          size,
          mtimeMs,
          ...(ctimeMs > 0 ? { ctimeMs } : {}),
          ...(mimeType ? { mimeType } : {}),
        }
        statCache.set(target, { value: out, at: Date.now() })
        if (statCache.size > 256) {
          const oldest = statCache.keys().next().value
          if (oldest !== undefined) statCache.delete(oldest)
        }
        return out
      })().finally(() => { statInflight.delete(target) })
      statInflight.set(target, run)
      return run
    },

    async readFileChunk(rawPath: string, offset: number, requestedLength: number): Promise<ResultOf<'node.file.read_chunk'>> {
      const target = assertReadable(rawPath)
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new ProtocolError('E_VALIDATION', 'offset must be a non-negative integer', { field: 'offset' } as never)
      }
      const length = !Number.isFinite(requestedLength)
        ? FILE_CHUNK_DEFAULT_BYTES
        : Math.min(Math.max(1, Math.floor(requestedLength || FILE_CHUNK_DEFAULT_BYTES)), FILE_CHUNK_MAX_BYTES)
      const qTarget = shellQuote(target)
      const qSsh = shellQuote(sshDir)
      const pyChunk = [
        'import base64, errno, os, stat, sys',
        'p, off, n, ssh_dir = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]',
        PY_SENSITIVE_GUARD,
        'rp = os.path.realpath(p)',
        'if aa_is_forbidden(rp, ssh_dir):',
        '  print("__AA_FORBIDDEN__"); sys.exit(5)',
        'try:',
        '  st = os.stat(rp)',
        'except FileNotFoundError:',
        '  print("__AA_NOFILE__"); sys.exit(2)',
        'except PermissionError:',
        '  print("__AA_EACCES__"); sys.exit(4)',
        'except OSError as exc:',
        '  if exc.errno == errno.ELOOP:',
        '    print("__AA_ELOOP__"); sys.exit(6)',
        '  if exc.errno == errno.ENOTDIR:',
        '    print("__AA_NOFILE__"); sys.exit(2)',
        '  sys.stderr.write(str(exc) + "\\n"); sys.exit(1)',
        'if stat.S_ISDIR(st.st_mode):',
        '  print("__AA_ISDIR__"); sys.exit(7)',
        'if not stat.S_ISREG(st.st_mode):',
        '  print("__AA_NOTFILE__"); sys.exit(3)',
        'try:',
        '  with open(rp, "rb") as f:',
        '    if off > 0:',
        '      f.seek(off)',
        '    data = f.read(n)',
        'except PermissionError:',
        '  print("__AA_EACCES__"); sys.exit(4)',
        'except OSError as exc:',
        '  if exc.errno == errno.ELOOP:',
        '    print("__AA_ELOOP__"); sys.exit(6)',
        '  sys.stderr.write(str(exc) + "\\n"); sys.exit(1)',
        'print(f"CHUNK\\t{st.st_size}\\t{int(st.st_mtime*1000)}\\t{len(data)}")',
        'sys.stdout.write(base64.b64encode(data).decode("ascii"))',
      ].join('\n')
      const shChunk = [
        POSIX_SH_SSH_GUARD,
        'p="$1"; off="$2"; len="$3"; ssh_dir="$4"',
        'aa_check_not_ssh "$p" "$ssh_dir"',
        '[ -e "$p" ] || { echo "__AA_NOFILE__"; exit 2; }',
        '[ -d "$p" ] && { echo "__AA_ISDIR__"; exit 7; }',
        '[ -f "$p" ] || { echo "__AA_NOTFILE__"; exit 3; }',
        '[ -r "$p" ] || { echo "__AA_EACCES__"; exit 4; }',
        'sz=$(stat -L -c "%s" "$p" 2>/dev/null || stat -L -f "%z" "$p" 2>/dev/null || wc -c < "$p" 2>/dev/null | tr -d " \\t\\r\\n")',
        'mt=$(stat -L -c "%Y" "$p" 2>/dev/null || stat -L -f "%m" "$p" 2>/dev/null || echo 0)',
        'printf "CHUNK\\t%s\\t%s\\t-1\\n" "${sz:-0}" "$(( ${mt:-0} * 1000 ))"',
        'if [ "$off" -lt "${sz:-0}" ]; then',
        '  tail -c "+$((off + 1))" "$p" | head -c "$len" | base64 | tr -d "\\r\\n"',
        'fi',
      ].join('\n')
      const script = [
        `if command -v python3 >/dev/null 2>&1; then`,
        `  python3 -c ${shellQuote(pyChunk)} ${qTarget} ${String(offset)} ${String(length)} ${qSsh}`,
        `else`,
        `  /bin/sh -c ${shellQuote(shChunk)} _ ${qTarget} ${String(offset)} ${String(length)} ${qSsh}`,
        `fi`,
      ].join('\n')
      const res = await transport.execShell(script, { timeoutMs: 20_000 })
      if (hasErrorSentinel(res, '__AA_FORBIDDEN__', 5)) {
        throw new ProtocolError('E_FORBIDDEN', 'access to remote sensitive path is forbidden', { path: target, reason: 'sensitive_path' } as never)
      }
      if (hasErrorSentinel(res, '__AA_ELOOP__', 6)) {
        throw new ProtocolError('E_VALIDATION', 'too many levels of symbolic links', { path: target } as never)
      }
      if (hasErrorSentinel(res, '__AA_NOFILE__', 2)) {
        throw new ProtocolError('E_NOT_FOUND', 'remote file does not exist', { path: target, reason: 'file_not_found' } as never)
      }
      if (hasErrorSentinel(res, '__AA_ISDIR__', 7)) {
        throw new ProtocolError('E_VALIDATION', 'remote path is not a regular file', { path: target, kind: 'dir' } as never)
      }
      if (hasErrorSentinel(res, '__AA_NOTFILE__', 3)) {
        throw new ProtocolError('E_VALIDATION', 'remote path is not a regular file', { path: target } as never)
      }
      if (hasErrorSentinel(res, '__AA_EACCES__', 4)) {
        throw new ProtocolError('E_FORBIDDEN', 'remote file permission denied', { path: target, reason: 'permission_denied' } as never)
      }
      const chunkIdx = res.stdout.indexOf('CHUNK\t')
      const chunkOut = chunkIdx >= 0 ? res.stdout.slice(chunkIdx) : res.stdout
      const nl = chunkOut.indexOf('\n')
      const header = (nl >= 0 ? chunkOut.slice(0, nl) : chunkOut).trim()
      const b64 = (nl >= 0 ? chunkOut.slice(nl + 1) : '').replace(/\s+/g, '')
      if (res.code !== 0 || !header.startsWith('CHUNK\t')) {
        throw new ProtocolError('E_INTERNAL', res.stderr.trim() || 'remote chunk read failed', { path: target } as never)
      }
      const parts = header.split('\t')
      const size = Math.max(0, Number.parseInt(parts[1] ?? '0', 10) || 0)
      const mtimeMs = Math.max(0, Number.parseInt(parts[2] ?? '0', 10) || 0)
      const reportedRead = Number.parseInt(parts[3] ?? '-1', 10)
      const bytesRead = Number.isSafeInteger(reportedRead) && reportedRead >= 0
        ? reportedRead
        : (b64.length > 0 ? Buffer.from(b64, 'base64').length : 0)
      return {
        path: target,
        offset,
        bytesRead,
        size,
        mtimeMs,
        eof: offset + bytesRead >= size || bytesRead === 0,
        contentBase64: b64,
      }
    },

    async executeDeviceVerb(rawParams: DeviceVerbParams): Promise<DeviceVerbResult> {
      const parsed = DeviceVerbParamsSchema.safeParse(rawParams)
      if (!parsed.success) {
        throw new ProtocolError('E_VALIDATION', 'invalid remote device verb parameters', {
          issues: parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`),
        })
      }
      const p = parsed.data
      const remoteWtRoot = posix.join(cleanHome, '.anywhereai', 'worktrees')
      const repoInput = assertRemotePath(p.repoPath, 'repoPath', cleanHome)
      if (isRemotePathForbidden(repoInput, cleanHome)) {
        throw new ProtocolError('E_FORBIDDEN', 'remote repoPath is in a forbidden directory', { repoPath: repoInput })
      }

      // Layer 1: Remote git version >= 2.45.1
      const verRes = await transport.execShell(
        'GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 git --version',
        { timeoutMs: 10_000 },
      )
      if (verRes.code !== 0) {
        throw new ProtocolError('E_GIT_TOO_OLD', 'git is unavailable on remote SSH host')
      }
      const parsedVer = parseGitVersion(verRes.stdout)
      if (!parsedVer || !isGitVersionAtLeast(parsedVer, MIN_GIT_VERSION)) {
        throw new ProtocolError(
          'E_GIT_TOO_OLD',
          `remote git version "${verRes.stdout.trim()}" is below minimum ${MIN_GIT_VERSION.join('.')}`,
        )
      }

      // Layer 5 + Layer 2: Remote realpath resolution + `.git/config` & worktree config pre-scan via Python3
      const inspectPy = [
        'import json, os, sys',
        PY_SENSITIVE_GUARD,
        'target, ssh_dir = sys.argv[1], sys.argv[2]',
        'rp = os.path.realpath(target)',
        'if aa_is_forbidden(rp, ssh_dir): print("__AA_FORBIDDEN__"); sys.exit(43)',
        'if not os.path.isdir(rp): print("__AA_NOT_FOUND__"); sys.exit(44)',
        'cur = rp',
        'root = None; gdir = None; cdir = None',
        'for _ in range(32):',
        '  dg = os.path.join(cur, ".git")',
        '  if os.path.lexists(dg):',
        '    if os.path.islink(dg): print("__AA_UNSAFE_CFG__:.git symlink"); sys.exit(45)',
        '    if os.path.isdir(dg):',
        '      root = os.path.realpath(cur); gdir = os.path.realpath(dg); cdir = gdir; break',
        '    if os.path.isfile(dg):',
        '      if os.path.getsize(dg) > 16384: print("__AA_UNSAFE_CFG__:.git too large"); sys.exit(45)',
        '      raw = open(dg, "r", encoding="utf-8", errors="replace").read()',
        '      first = raw.splitlines()[0] if raw.splitlines() else ""',
        '      if not first.startswith("gitdir:"): print("__AA_UNSAFE_CFG__:malformed .git"); sys.exit(45)',
        '      gd = first.split(":", 1)[1].strip()',
        '      if not gd or any(ord(ch) < 32 or ord(ch) == 127 for ch in gd): print("__AA_UNSAFE_CFG__:malformed .git"); sys.exit(45)',
        '      gd_abs = gd if os.path.isabs(gd) else os.path.normpath(os.path.join(cur, gd))',
        '      gdir = os.path.realpath(gd_abs)',
        '      if aa_is_forbidden(gdir, ssh_dir): print("__AA_FORBIDDEN__"); sys.exit(43)',
        '      if not os.path.isdir(gdir): print("__AA_UNSAFE_CFG__:gitdir not dir"); sys.exit(45)',
        '      cdir = gdir',
        '      cf = os.path.join(gdir, "commondir")',
        '      if os.path.lexists(cf):',
        '        if os.path.islink(cf): print("__AA_UNSAFE_CFG__:commondir symlink"); sys.exit(45)',
        '        if not os.path.isfile(cf) or os.path.getsize(cf) > 16384: print("__AA_UNSAFE_CFG__:invalid commondir"); sys.exit(45)',
        '        rel = open(cf, "r", encoding="utf-8", errors="replace").read().strip()',
        '        if rel:',
        '          if any(ord(ch) < 32 or ord(ch) == 127 for ch in rel): print("__AA_UNSAFE_CFG__:malformed commondir"); sys.exit(45)',
        '          c_abs = rel if os.path.isabs(rel) else os.path.normpath(os.path.join(gdir, rel))',
        '          cdir = os.path.realpath(c_abs)',
        '          if aa_is_forbidden(cdir, ssh_dir): print("__AA_FORBIDDEN__"); sys.exit(43)',
        '          if not os.path.isdir(cdir): print("__AA_UNSAFE_CFG__:commondir not dir"); sys.exit(45)',
        '      root = os.path.realpath(cur); break',
        '  par = os.path.dirname(cur)',
        '  if par == cur or aa_is_forbidden(par, ssh_dir): break',
        '  cur = par',
        'if not root: print("__AA_NOT_GIT__"); sys.exit(46)',
        'cfgs = {}',
        'for cp in dict.fromkeys([os.path.join(cdir, "config"), os.path.join(gdir, "config"), os.path.join(gdir, "config.worktree")]):',
        '  if os.path.lexists(cp):',
        '    if os.path.islink(cp): print("__AA_UNSAFE_CFG__:config symlink"); sys.exit(45)',
        '    if not os.path.isfile(cp): print("__AA_UNSAFE_CFG__:config not file"); sys.exit(45)',
        '    if os.path.getsize(cp) > 1048576: print("__AA_UNSAFE_CFG__:config too large"); sys.exit(45)',
        '    cfgs[cp] = open(cp, "r", encoding="utf-8", errors="replace").read()',
        'print(json.dumps({"repoRoot": root, "gitDir": gdir, "commonGitDir": cdir, "configs": cfgs}))',
      ].join('\n')
      const insp = await transport.execShell(
        `python3 -c ${shellQuote(inspectPy)} ${shellQuote(repoInput)} ${shellQuote(sshDir)}`,
        { timeoutMs: 15_000 },
      )
      if (hasErrorSentinel(insp, '__AA_FORBIDDEN__', 43)) {
        throw new ProtocolError('E_FORBIDDEN', 'remote repository path escapes allowed boundaries', { repoPath: repoInput })
      }
      if (hasErrorSentinel(insp, '__AA_NOT_FOUND__', 44)) {
        throw new ProtocolError('E_NOT_FOUND', `remote repository directory not found: ${repoInput}`)
      }
      if (insp.code === 45 || insp.stdout.includes('__AA_UNSAFE_CFG__')) {
        throw new ProtocolError('E_GIT_UNSAFE_CONFIG', 'remote repository .git or config failed security pre-scan')
      }
      if (hasErrorSentinel(insp, '__AA_NOT_GIT__', 46) || insp.code !== 0) {
        throw new ProtocolError('E_VALIDATION', `remote directory is not a git repository: ${repoInput}`)
      }
      const meta = JSON.parse(insp.stdout.trim()) as {
        repoRoot: string
        gitDir: string
        commonGitDir: string
        configs: Record<string, string>
      }
      for (const [cfgPath, cfgText] of Object.entries(meta.configs)) {
        const findings = scanGitConfigText(cfgText, cfgPath)
        if (findings.length > 0) {
          throw new ProtocolError(
            'E_GIT_UNSAFE_CONFIG',
            `remote git config blocked (${findings.map((f) => f.directive).slice(0, 5).join(', ')})`,
            { findings: findings.slice(0, 20) as never },
          )
        }
      }

      const envPrefix = 'GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 XDG_CONFIG_HOME=/dev/null GIT_TERMINAL_PROMPT=0 GIT_LFS_SKIP_SMUDGE=1 GIT_ASKPASS= SSH_ASKPASS= GIT_SSH_COMMAND=false GIT_EXTERNAL_DIFF= GIT_PAGER=cat GIT_EDITOR=false'
      const runRemoteGit = async (cwdPath: string, subArgs: readonly string[], allowNonZero = false) => {
        const cmd = `${envPrefix} git -C ${shellQuote(cwdPath)} ${[...HARDENED_GIT_BASE_ARGS, ...subArgs].map(shellQuote).join(' ')}`
        const out = await transport.execShell(cmd, { timeoutMs: 30_000 })
        if (out.code !== 0 && !allowNonZero) {
          throw new ProtocolError('E_VALIDATION', `remote git failed: ${scrubSecrets((out.stderr || out.stdout).trim(), []).slice(0, 1_500)}`)
        }
        return out
      }

      // Layer 2 secondary fail-closed check via remote Git's own parser on every config file (including config.worktree).
      for (const cfgPath of Object.keys(meta.configs)) {
        const dyn = await runRemoteGit(meta.repoRoot, ['config', '--list', '--null', '--no-includes', '--file', cfgPath], true)
        if (dyn.code !== 0) {
          throw new ProtocolError(
            'E_GIT_UNSAFE_CONFIG',
            `remote git failed to parse repository config file "${cfgPath}" (fail-closed)`,
            { configPath: cfgPath },
          )
        }
        const dynFindings = dyn.stdout.includes('\0')
          ? scanGitConfigNullListOutput(dyn.stdout, cfgPath)
          : scanGitConfigListOutput(dyn.stdout, cfgPath)
        if (dynFindings.length > 0) {
          throw new ProtocolError(
            'E_GIT_UNSAFE_CONFIG',
            `remote git config blocked (${dynFindings.map((f) => f.directive).slice(0, 5).join(', ')})`,
            { findings: dynFindings.slice(0, 20) as never },
          )
        }
      }

      const resolveRemoteWorktreeTarget = async (rawWt: string): Promise<string> => {
        const normWt = assertRemotePath(rawWt, 'worktreePath', cleanHome)
        const wtCheckPy = [
          'import os, sys',
          'wt_root = os.path.realpath(sys.argv[1])',
          'raw_cand = os.path.normpath(sys.argv[2])',
          'cand = os.path.realpath(raw_cand)',
          'prefix = wt_root.rstrip("/") + "/"',
          'if cand == wt_root or not cand.startswith(prefix):',
          '  print("__AA_FORBIDDEN__"); sys.exit(43)',
          'probe = raw_cand',
          'while probe != os.path.dirname(probe) and (probe == wt_root or probe.startswith(prefix) or probe.startswith(os.path.normpath(sys.argv[1]).rstrip("/") + "/")):',
          '  if probe == wt_root or probe == os.path.normpath(sys.argv[1]): break',
          '  if os.path.islink(probe): print("__AA_FORBIDDEN__"); sys.exit(43)',
          '  probe = os.path.dirname(probe)',
          'print(cand)',
        ].join('\n')
        const r = await transport.execShell(
          `mkdir -p ${shellQuote(remoteWtRoot)} && python3 -c ${shellQuote(wtCheckPy)} ${shellQuote(remoteWtRoot)} ${shellQuote(normWt)}`,
          { timeoutMs: 10_000 },
        )
        if (r.code !== 0) {
          throw new ProtocolError('E_FORBIDDEN', 'remote worktreePath escapes <AA_HOME>/worktrees/ or traverses a symlink', { worktreePath: rawWt })
        }
        return r.stdout.trim()
      }

      const guardRemoteRelPaths = async (paths: readonly string[] | undefined): Promise<string[]> => {
        if (!paths || paths.length === 0) return []
        for (const rp of paths) {
          if (!isSafeGitRelPath(rp)) throw new ProtocolError('E_VALIDATION', `unsafe path "${rp}"`)
        }
        const checkPy = [
          'import json, os, sys',
          'root = os.path.realpath(sys.argv[1])',
          'prefix = root.rstrip("/") + "/"',
          'for rp in json.loads(sys.argv[2]):',
          '  cand = os.path.realpath(os.path.join(root, rp))',
          '  if cand != root and not cand.startswith(prefix):',
          '    print("__AA_FORBIDDEN__"); sys.exit(43)',
        ].join('\n')
        const r = await transport.execShell(
          `python3 -c ${shellQuote(checkPy)} ${shellQuote(meta.repoRoot)} ${shellQuote(JSON.stringify(paths))}`,
          { timeoutMs: 10_000 },
        )
        if (r.code !== 0) {
          throw new ProtocolError('E_FORBIDDEN', 'relative path escapes remote repository root')
        }
        return [...paths]
      }

      const truncateRemoteUtf8 = (input: string, maxBytes: number): { text: string; truncated: boolean; bytes: number } => {
        const buf = Buffer.from(input, 'utf8')
        if (buf.length <= maxBytes) return { text: input, truncated: false, bytes: buf.length }
        const sliced = trimIncompleteUtf8Tail(buf.subarray(0, maxBytes))
        return { text: sliced.toString('utf8'), truncated: true, bytes: sliced.length }
      }

      const execRemoteStatus = async (): Promise<Extract<DeviceVerbResult, { verb: 'git.status' }>> => {
        const res = await runRemoteGit(meta.repoRoot, ['status', '--porcelain=v2', '--branch', '-z'])
        let branch: string | null = null
        let headSha: string | null = null
        let upstream: string | null = null
        let ahead = 0
        let behind = 0
        const files: Array<{ path: string; indexStatus: string; worktreeStatus: string; origPath?: string }> = []
        const entries = res.stdout.split('\0')
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i]
          if (!e) continue
          if (e.startsWith('# branch.oid ')) { const o = e.slice(13).trim(); headSha = o === '(initial)' ? null : o }
          else if (e.startsWith('# branch.head ')) { const b = e.slice(14).trim(); branch = b === '(detached)' ? null : b }
          else if (e.startsWith('# branch.upstream ')) { upstream = e.slice(18).trim() || null }
          else if (e.startsWith('# branch.ab ')) { const m = /\+(\d+)\s+-(\d+)/.exec(e); if (m) { ahead = Number(m[1]); behind = Number(m[2]) } }
          else if (e.startsWith('1 ')) { const xy = e.slice(2, 4); files.push({ path: e.split(' ').slice(8).join(' '), indexStatus: xy[0] ?? '.', worktreeStatus: xy[1] ?? '.' }) }
          else if (e.startsWith('2 ')) { const xy = e.slice(2, 4); const orig = entries[i + 1]; if (orig !== undefined) i += 1; files.push({ path: e.split(' ').slice(9).join(' '), indexStatus: xy[0] ?? '.', worktreeStatus: xy[1] ?? '.', ...(orig ? { origPath: orig } : {}) }) }
          else if (e.startsWith('u ')) { const xy = e.slice(2, 4); files.push({ path: e.split(' ').slice(10).join(' '), indexStatus: xy[0] ?? 'U', worktreeStatus: xy[1] ?? 'U' }) }
          else if (e.startsWith('? ')) { files.push({ path: e.slice(2), indexStatus: '?', worktreeStatus: '?' }) }
        }
        return { verb: 'git.status', repoRoot: meta.repoRoot, gitCommonDir: meta.commonGitDir, gitVersion: parsedVer.raw, branch, headSha, upstream, ahead, behind, dirty: files.length > 0, files }
      }

      const execRemoteWorktreeList = async (): Promise<Extract<DeviceVerbResult, { verb: 'git.worktree.list' }>> => {
        const res = await runRemoteGit(meta.repoRoot, ['worktree', 'list', '--porcelain'])
        const worktrees: Array<{ path: string; headSha: string | null; branch: string | null; bare: boolean; detached: boolean; locked: boolean; prunable: boolean }> = []
        for (const block of res.stdout.trim().split(/\r?\n\r?\n/)) {
          let wtPath = ''; let headSha: string | null = null; let branch: string | null = null
          let bare = false; let detached = false; let locked = false; let prunable = false
          for (const line of block.split(/\r?\n/).filter(Boolean)) {
            if (line.startsWith('worktree ')) wtPath = line.slice(9).trim()
            else if (line.startsWith('HEAD ')) headSha = line.slice(5).trim()
            else if (line.startsWith('branch ')) { const ref = line.slice(7).trim(); branch = ref.startsWith('refs/heads/') ? ref.slice(11) : ref }
            else if (line === 'bare') bare = true
            else if (line === 'detached') detached = true
            else if (line === 'locked' || line.startsWith('locked ')) locked = true
            else if (line === 'prunable' || line.startsWith('prunable ')) prunable = true
          }
          if (wtPath) worktrees.push({ path: wtPath, headSha, branch, bare, detached, locked, prunable })
        }
        return { verb: 'git.worktree.list', repoRoot: meta.repoRoot, gitCommonDir: meta.commonGitDir, worktrees }
      }

      const execRemoteLog = async (
        baseRef?: string,
        ref?: string,
        rawLimit?: number,
        opts?: { allBranches?: boolean; includeStat?: boolean },
      ): Promise<Extract<DeviceVerbResult, { verb: 'git.log' }>> => {
        const limit = Math.min(Math.max(rawLimit ?? 20, 1), 200)
        const range = baseRef && ref
          ? [`${baseRef}..${ref}`]
          : baseRef
            ? [`${baseRef}..HEAD`]
            : ref
              ? [ref]
              : opts?.allBranches
                ? ['--branches', '--topo-order']
                : []
        const res = await runRemoteGit(
          meta.repoRoot,
          [
            'log',
            `--max-count=${limit}`,
            '--format=%x1e%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D',
            ...(opts?.includeStat ? ['--numstat'] : []),
            ...range,
            '--',
          ],
          true,
        )
        if (res.code !== 0) {
          if (/does not have any commits yet/i.test(res.stderr)) return { verb: 'git.log', repoRoot: meta.repoRoot, commits: [] }
          throw new ProtocolError('E_VALIDATION', `remote git log failed: ${res.stderr.trim().slice(0, 1_500)}`)
        }
        const commits = res.stdout.split('\x1e').map((x) => x.trim()).filter(Boolean).map((chunk) => {
          const lines = chunk.split(/\r?\n/)
          const [
            sha = '',
            shortSha = '',
            subject = '',
            authorName = '',
            authorEmail = '',
            authoredAt = '',
            parentsRaw = '',
            refsRaw = '',
          ] = (lines[0] ?? '').split('\x1f')
          const parents = parentsRaw.trim() ? parentsRaw.trim().split(/\s+/).filter(Boolean) : []
          const refs: string[] = []
          if (refsRaw.trim()) {
            for (const part of refsRaw.split(',')) {
              const tok = part.trim()
              if (!tok) continue
              const headArrow = /^HEAD\s*->\s*(.+)$/.exec(tok)
              if (headArrow?.[1]) refs.push('HEAD', headArrow[1].trim())
              else refs.push(tok)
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
          if (opts?.includeStat) {
            const files: Array<{ path: string; added: number; removed: number }> = []
            for (let i = 1; i < lines.length && files.length < 50; i++) {
              const ln = lines[i]?.trim()
              if (!ln) continue
              const tp = ln.split('\t')
              if (tp.length < 3) continue
              const added = tp[0] === '-' ? 0 : Math.max(0, Number.parseInt(tp[0] ?? '0', 10) || 0)
              const removed = tp[1] === '-' ? 0 : Math.max(0, Number.parseInt(tp[1] ?? '0', 10) || 0)
              const filePath = tp.slice(2).join('\t').trim()
              if (filePath) files.push({ path: filePath, added, removed })
            }
            entry.files = files
          }
          return entry
        })
        return { verb: 'git.log', repoRoot: meta.repoRoot, commits }
      }

      switch (p.verb) {
        case 'git.status':
          return execRemoteStatus()
        case 'git.worktree.list':
          return execRemoteWorktreeList()
        case 'git.worktree.create': {
          if (!isSafeGitRef(p.branchName)) throw new ProtocolError('E_VALIDATION', 'invalid branchName')
          const baseRef = p.baseRef ?? 'HEAD'
          if (!isSafeGitRef(baseRef)) throw new ProtocolError('E_VALIDATION', 'invalid baseRef')
          const targetWt = await resolveRemoteWorktreeTarget(p.worktreePath)
          const existsCheck = await transport.execShell(`[ -e ${shellQuote(targetWt)} ] && echo EXISTS || true`, { timeoutMs: 10_000 })
          if (existsCheck.stdout.trim() === 'EXISTS') {
            throw new ProtocolError('E_WORKTREE_BUSY', `remote worktree target path already exists: ${targetWt}`, { worktreePath: targetWt })
          }
          if (p.existingBranch && !p.detach) {
            if (p.branchName === 'main' || p.branchName === 'master') {
              throw new ProtocolError('E_FORBIDDEN', `refusing to mount protected default branch "${p.branchName}" as a linked worktree`, {
                branchName: p.branchName,
              })
            }
            const brCheck = await runRemoteGit(meta.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${p.branchName}`], true)
            if (brCheck.code !== 0) {
              throw new ProtocolError('E_NOT_FOUND', `branch "${p.branchName}" does not exist`, { branchName: p.branchName })
            }
            const listed = await execRemoteWorktreeList()
            if (listed.worktrees.some((w) => w.branch === p.branchName)) {
              throw new ProtocolError('E_WORKTREE_BUSY', `branch "${p.branchName}" is already checked out by another worktree`, {
                branchName: p.branchName,
              })
            }
          } else {
            const revCheck = await runRemoteGit(meta.repoRoot, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`], true)
            if (revCheck.code !== 0) {
              throw new ProtocolError('E_VALIDATION', `baseRef "${baseRef}" does not resolve to a commit`, { baseRef })
            }
            if (!p.detach) {
              const brCheck = await runRemoteGit(meta.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${p.branchName}`], true)
              if (brCheck.code === 0) {
                throw new ProtocolError('E_WORKTREE_BUSY', `branch "${p.branchName}" already exists`, { branchName: p.branchName })
              }
            }
          }
          let dirtyForkStashSha: string | null = null
          if (p.forkDirty) {
            const st = await runRemoteGit(meta.repoRoot, ['stash', 'create', 'anywhereai-dirty-fork'], true)
            if (st.code === 0 && /^[0-9a-f]{40,64}$/i.test(st.stdout.trim())) dirtyForkStashSha = st.stdout.trim()
          }
          await transport.execShell(`mkdir -p ${shellQuote(posix.dirname(targetWt))}`, { timeoutMs: 10_000 })
          const addArgs = p.detach
            ? ['worktree', 'add', '--detach', '--', targetWt, baseRef]
            : p.existingBranch
              ? ['worktree', 'add', '--', targetWt, p.branchName]
              : ['worktree', 'add', '-b', p.branchName, '--', targetWt, baseRef]
          const added = await runRemoteGit(meta.repoRoot, addArgs, true)
          if (added.code !== 0) {
            const msg = (added.stderr || added.stdout).trim()
            if (/already (checked out|used by worktree|exists)/i.test(msg)) throw new ProtocolError('E_WORKTREE_BUSY', msg)
            throw new ProtocolError('E_VALIDATION', `remote git worktree add failed: ${msg}`)
          }
          let dirtyApplied = false
          if (dirtyForkStashSha) {
            const ap = await runRemoteGit(targetWt, ['stash', 'apply', '--index', dirtyForkStashSha], true)
            if (ap.code === 0) {
              dirtyApplied = true
            } else {
              await runRemoteGit(targetWt, ['reset', '--hard', 'HEAD'], true)
              await runRemoteGit(targetWt, ['clean', '-fd'], true)
              const ap2 = await runRemoteGit(targetWt, ['stash', 'apply', dirtyForkStashSha], true)
              if (ap2.code === 0) {
                dirtyApplied = true
              } else {
                await runRemoteGit(targetWt, ['reset', '--hard', 'HEAD'], true)
                await runRemoteGit(targetWt, ['clean', '-fd'], true)
                dirtyApplied = false
              }
            }
          }
          const headRes = await runRemoteGit(targetWt, ['rev-parse', 'HEAD'], true)
          return {
            verb: 'git.worktree.create',
            repoRoot: meta.repoRoot,
            gitCommonDir: meta.commonGitDir,
            worktreePath: targetWt,
            branchName: p.branchName,
            baseRef,
            headSha: headRes.code === 0 ? headRes.stdout.trim() : null,
            dirtyForkStashSha,
            dirtyApplied,
          }
        }
        case 'git.worktree.remove': {
          const targetWt = await resolveRemoteWorktreeTarget(p.worktreePath)
          if (targetWt === meta.repoRoot) throw new ProtocolError('E_FORBIDDEN', 'cannot remove main repository checkout')
          const listed = await execRemoteWorktreeList()
          const match = listed.worktrees.find((w) => posix.normalize(w.path) === posix.normalize(targetWt))
          if (!match) {
            throw new ProtocolError('E_NOT_FOUND', `linked remote worktree not found: ${targetWt}`, { worktreePath: targetWt })
          }
          if (match.locked && !p.force) {
            throw new ProtocolError('E_WORKTREE_BUSY', 'remote worktree is locked; unlock or pass force after confirmation', { worktreePath: targetWt })
          }
          if (p.deleteBranch) {
            if (p.branchName && (!match.branch || p.branchName !== match.branch)) {
              throw new ProtocolError('E_FORBIDDEN', `refusing to delete branch "${p.branchName}" not checked out by target worktree`, {
                worktreePath: targetWt,
                requestedBranch: p.branchName,
                worktreeBranch: match.branch,
              })
            }
            if (match.branch === 'main' || match.branch === 'master') {
              throw new ProtocolError('E_FORBIDDEN', `refusing to delete protected default branch "${match.branch}"`, {
                worktreePath: targetWt,
                worktreeBranch: match.branch,
              })
            }
          }
          if (!p.force) {
            const wtSt = await runRemoteGit(targetWt, ['status', '--porcelain'], true)
            if (wtSt.code === 0 && wtSt.stdout.trim().length > 0) {
              throw new ProtocolError('E_WORKTREE_BUSY', 'remote worktree has uncommitted changes; explicit confirmation required', {
                worktreePath: targetWt,
                dirty: true,
              })
            }
          }
          const rmArgs = p.force ? ['worktree', 'remove', '--force', '--', targetWt] : ['worktree', 'remove', '--', targetWt]
          const rm = await runRemoteGit(meta.repoRoot, rmArgs, true)
          if (rm.code !== 0) {
            const msg = (rm.stderr || rm.stdout).trim()
            if (/contains modified or untracked|locked/i.test(msg)) throw new ProtocolError('E_WORKTREE_BUSY', msg)
            throw new ProtocolError('E_VALIDATION', `remote git worktree remove failed: ${msg}`)
          }
          let branchDeleted = false
          const branchToDelete = match.branch ?? undefined
          if (p.deleteBranch && branchToDelete && isSafeGitRef(branchToDelete)) {
            const d = await runRemoteGit(meta.repoRoot, ['branch', p.force ? '-D' : '-d', '--', branchToDelete], true)
            branchDeleted = d.code === 0
          }
          return { verb: 'git.worktree.remove', repoRoot: meta.repoRoot, worktreePath: targetWt, removed: true, branchDeleted }
        }
        case 'git.diff': {
          const safePaths = await guardRemoteRelPaths(p.paths)
          const flags = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', ...(p.staged ? ['--cached'] : []), ...(p.baseRef ? [p.baseRef] : [])]
          const tail = safePaths.length ? ['--', ...safePaths] : ['--']
          const [d, s] = await Promise.all([runRemoteGit(meta.repoRoot, [...flags, ...tail]), runRemoteGit(meta.repoRoot, [...flags, '--stat', ...tail])])
          const capped = truncateRemoteUtf8(d.stdout, p.maxBytes ?? 262_144)
          return { verb: 'git.diff', repoRoot: meta.repoRoot, diff: capped.text, stat: s.stdout.trim(), truncated: capped.truncated, bytes: capped.bytes }
        }
        case 'git.branches': {
          const refs = p.includeRemote ? ['refs/heads', 'refs/remotes'] : ['refs/heads']
          const res = await runRemoteGit(meta.repoRoot, ['for-each-ref', '--format=%(HEAD)%09%(refname)%09%(refname:short)%09%(objectname)%09%(upstream:short)', ...refs])
          let currentBranch: string | null = null
          const branches: Array<{ name: string; current: boolean; remote: boolean; headSha: string; upstream?: string | null }> = []
          for (const raw of res.stdout.split(/\r?\n/)) {
            if (!raw.trim()) continue
            const [hm = '', full = '', short = '', sha = '', up = ''] = raw.split('\t')
            const current = hm.trim() === '*'
            if (current) currentBranch = short
            branches.push({ name: short, current, remote: full.startsWith('refs/remotes/'), headSha: sha, upstream: up || null })
          }
          return { verb: 'git.branches', repoRoot: meta.repoRoot, currentBranch, branches }
        }
        case 'git.log':
          return execRemoteLog(p.baseRef, p.ref, p.limit, {
            allBranches: p.allBranches === true,
            includeStat: p.includeStat === true,
          })
        case 'git.merge': {
          if (!isSafeGitRef(p.sourceBranch)) throw new ProtocolError('E_VALIDATION', `invalid sourceBranch "${p.sourceBranch}"`)
          if (p.targetBranch && !isSafeGitRef(p.targetBranch)) throw new ProtocolError('E_VALIDATION', `invalid targetBranch "${p.targetBranch}"`)
          const inProg = await transport.execShell(
            `for m in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD rebase-merge rebase-apply; do [ -e ${shellQuote(meta.gitDir)}/"$m" ] && { echo "$m"; exit 1; }; done; exit 0`,
            { timeoutMs: 10_000 },
          )
          if (inProg.code !== 0) {
            throw new ProtocolError('E_WORKTREE_BUSY', `remote repository already has an in-progress git operation (${inProg.stdout.trim() || 'merge/rebase'}); refusing to merge`)
          }
          const st = await execRemoteStatus()
          if (st.dirty) {
            throw new ProtocolError('E_WORKTREE_BUSY', 'remote target checkout has uncommitted changes; commit or clean before merging', { dirty: true })
          }
          if (!st.branch) {
            throw new ProtocolError('E_WORKTREE_BUSY', 'remote target checkout is on detached HEAD; refusing to merge')
          }
          const targetBranch = p.targetBranch ?? st.branch
          if (st.branch !== targetBranch) {
            throw new ProtocolError('E_WORKTREE_BUSY', `remote target checkout is on "${st.branch}", expected "${targetBranch}"`)
          }
          if (p.sourceBranch === targetBranch) {
            throw new ProtocolError('E_VALIDATION', `cannot merge branch "${p.sourceBranch}" into itself`)
          }
          const srcCheck = await runRemoteGit(meta.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${p.sourceBranch}`], true)
          if (srcCheck.code !== 0) {
            throw new ProtocolError('E_NOT_FOUND', `source branch "${p.sourceBranch}" does not exist`)
          }
          const localName = (await runRemoteGit(meta.repoRoot, ['config', '--local', '--get', 'user.name'], true)).stdout.trim()
          const localEmail = (await runRemoteGit(meta.repoRoot, ['config', '--local', '--get', 'user.email'], true)).stdout.trim()
          const name = p.authorName ?? (localName || 'AnywhereAI')
          const email = p.authorEmail ?? (localEmail || 'anywhereai@local')
          const mergeMsg = p.message ?? `Merge branch '${p.sourceBranch}' into ${targetBranch}`
          const mr = await runRemoteGit(
            meta.repoRoot,
            ['-c', `user.name=${name}`, '-c', `user.email=${email}`, 'merge', ...(p.noFf !== false ? ['--no-ff'] : []), '--no-edit', '-m', mergeMsg, '--', p.sourceBranch],
            true,
          )
          if (mr.code !== 0) {
            await runRemoteGit(meta.repoRoot, ['merge', '--abort'], true).catch(() => undefined)
            throw new ProtocolError('E_WORKTREE_BUSY', `remote merge failed and was aborted cleanly: ${scrubSecrets((mr.stderr || mr.stdout).trim(), []).slice(0, 1_000)}`, {
              conflict: true,
              sourceBranch: p.sourceBranch,
              targetBranch,
            })
          }
          const sha = (await runRemoteGit(meta.repoRoot, ['rev-parse', 'HEAD'])).stdout.trim()
          return {
            verb: 'git.merge',
            repoRoot: meta.repoRoot,
            sourceBranch: p.sourceBranch,
            targetBranch,
            mergeCommitSha: sha,
            merged: true,
            summary: scrubSecrets((mr.stdout || mr.stderr || `Merged ${p.sourceBranch} into ${targetBranch}`).trim(), []).slice(0, 500),
          }
        }
        case 'git.commit': {
          const safePaths = await guardRemoteRelPaths(p.paths)
          if (safePaths.length) await runRemoteGit(meta.repoRoot, ['add', '--', ...safePaths])
          else if (p.stageAll) await runRemoteGit(meta.repoRoot, ['add', '-A'])
          const cachedCheck = await runRemoteGit(meta.repoRoot, ['diff', '--cached', '--quiet'], true)
          if (cachedCheck.code === 0) {
            throw new ProtocolError('E_VALIDATION', 'no staged changes to commit')
          }
          const localName = (await runRemoteGit(meta.repoRoot, ['config', '--local', '--get', 'user.name'], true)).stdout.trim()
          const localEmail = (await runRemoteGit(meta.repoRoot, ['config', '--local', '--get', 'user.email'], true)).stdout.trim()
          const name = p.authorName ?? (localName || 'AnywhereAI')
          const email = p.authorEmail ?? (localEmail || 'anywhereai@local')
          const cm = await runRemoteGit(meta.repoRoot, ['-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit', '-m', p.message, '--'])
          const sha = (await runRemoteGit(meta.repoRoot, ['rev-parse', 'HEAD'])).stdout.trim()
          const br = await runRemoteGit(meta.repoRoot, ['symbolic-ref', '--short', 'HEAD'], true)
          return { verb: 'git.commit', repoRoot: meta.repoRoot, branch: br.code === 0 ? br.stdout.trim() : null, commitSha: sha, summary: cm.stdout.trim().slice(0, 500) }
        }
        case 'git.push': {
          if (!isSafeGitRemoteUrl(p.remoteUrl, { allowLoopbackHttp: false })) {
            throw new ProtocolError('E_FORBIDDEN', 'remoteUrl must be an explicit HTTPS URL with no embedded credentials or private/loopback host')
          }
          // Layer 4 SSRF parity: resolve remoteUrl hostname on the SSH host and reject private/loopback/CGNAT/metadata IPs.
          const remoteHost = new URL(p.remoteUrl).hostname.replace(/^\[|\]$/g, '')
          const dnsGuardPy = [
            'import ipaddress, socket, sys',
            'host = sys.argv[1]',
            'try:',
            '  infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)',
            'except Exception:',
            '  print("__AA_DNS_FAIL__"); sys.exit(47)',
            'if not infos: print("__AA_DNS_FAIL__"); sys.exit(47)',
            'for info in infos:',
            '  raw = info[4][0].split("%", 1)[0]',
            '  ip = ipaddress.ip_address(raw)',
            '  if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped: ip = ip.ipv4_mapped',
            '  if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved or ip.is_unspecified:',
            '    print("__AA_SSRF__:" + raw); sys.exit(48)',
            '  if isinstance(ip, ipaddress.IPv4Address) and ip in ipaddress.ip_network("100.64.0.0/10"):',
            '    print("__AA_SSRF__:" + raw); sys.exit(48)',
          ].join('\n')
          const dnsRes = await transport.execShell(`python3 -c ${shellQuote(dnsGuardPy)} ${shellQuote(remoteHost)}`, { timeoutMs: 10_000 })
          if (dnsRes.code !== 0) {
            throw new ProtocolError('E_FORBIDDEN', `remote host "${remoteHost}" failed SSRF DNS validation`)
          }
          const remoteBranch = p.remoteBranch ?? p.branchName
          const refspec = `refs/heads/${p.branchName}:refs/heads/${remoteBranch}`
          const secrets = p.oauthToken ? [p.oauthToken] : []
          if (p.oauthToken) {
            const oauthUser = p.oauthUsername || 'x-access-token'
            const remotePushCmd = [
              'set -eu',
              'umask 077',
              'IFS= read -r AA_GIT_OAUTH_TOKEN',
              'export AA_GIT_OAUTH_TOKEN',
              `export AA_GIT_OAUTH_USER=${shellQuote(oauthUser)}`,
              'd=$(mktemp -d "${TMPDIR:-/tmp}/aa-git-askpass-XXXXXX")',
              'trap \'rm -rf "$d"\' EXIT INT TERM HUP',
              'cat >"$d/askpass.sh" <<\'EOF\'',
              '#!/bin/sh',
              'case "$1" in',
              '  *[Uu]sername*) printf "%s\\n" "$AA_GIT_OAUTH_USER" ;;',
              '  *) printf "%s\\n" "$AA_GIT_OAUTH_TOKEN" ;;',
              'esac',
              'EOF',
              'chmod 700 "$d/askpass.sh"',
              `${envPrefix} GIT_ASKPASS="$d/askpass.sh" git -C ${shellQuote(meta.repoRoot)} ${HARDENED_GIT_BASE_ARGS.map(shellQuote).join(' ')} -c "core.askPass=$d/askpass.sh" push ${p.setUpstream ? '--set-upstream ' : ''}-- ${shellQuote(p.remoteUrl)} ${shellQuote(refspec)}`,
            ].join('\n')
            let res: { code: number | null; stdout: string; stderr: string }
            try {
              res = await transport.execShell(remotePushCmd, { stdin: `${p.oauthToken}\n`, timeoutMs: 60_000 })
            } catch (err) {
              throw new ProtocolError('E_VALIDATION', `remote git push failed: ${scrubSecrets(err instanceof Error ? err.message : String(err), secrets).slice(0, 1_500)}`)
            }
            if (res.code !== 0) {
              throw new ProtocolError('E_VALIDATION', `remote git push failed: ${scrubSecrets((res.stderr || res.stdout).trim(), secrets).slice(0, 1_500)}`)
            }
            return { verb: 'git.push', repoRoot: meta.repoRoot, branchName: p.branchName, remoteBranch, pushed: true, summary: scrubSecrets((res.stderr || res.stdout || 'pushed').trim(), secrets).slice(0, 500) }
          }
          const res = await runRemoteGit(meta.repoRoot, ['push', ...(p.setUpstream ? ['--set-upstream'] : []), '--', p.remoteUrl, refspec])
          return { verb: 'git.push', repoRoot: meta.repoRoot, branchName: p.branchName, remoteBranch, pushed: true, summary: scrubSecrets((res.stderr || res.stdout || 'pushed').trim(), secrets).slice(0, 500) }
        }
        case 'git.pr.prepare': {
          const st = await execRemoteStatus()
          const headBranch = p.headBranch ?? st.branch
          if (!headBranch || !isSafeGitRef(headBranch)) throw new ProtocolError('E_VALIDATION', 'detached HEAD or unsafe branch requires explicit valid headBranch')
          const headSha = (await runRemoteGit(meta.repoRoot, ['rev-parse', '--verify', '--end-of-options', `${headBranch}^{commit}`])).stdout.trim()
          const cnt = (await runRemoteGit(meta.repoRoot, ['rev-list', '--left-right', '--count', `${p.baseRef}...${headBranch}`])).stdout.trim().split(/\s+/)
          const logRes = await execRemoteLog(p.baseRef, headBranch, 50)
          const [d, s] = await Promise.all([
            runRemoteGit(meta.repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', `${p.baseRef}...${headBranch}`, '--']),
            runRemoteGit(meta.repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--stat', `${p.baseRef}...${headBranch}`, '--']),
          ])
          const capped = truncateRemoteUtf8(d.stdout, p.maxDiffBytes ?? 262_144)
          return {
            verb: 'git.pr.prepare',
            repoRoot: meta.repoRoot,
            baseRef: p.baseRef,
            headBranch,
            headSha,
            ahead: Number(cnt[1] ?? '0') || 0,
            behind: Number(cnt[0] ?? '0') || 0,
            dirty: st.dirty,
            commits: logRes.commits,
            stat: s.stdout.trim(),
            diff: capped.text,
            diffTruncated: capped.truncated,
          }
        }
      }
    },
  }
}

const readSchema = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    offset: { type: 'integer', minimum: 0 },
    maxBytes: { type: 'integer', minimum: 1, maximum: MAX_READ_BYTES },
  },
  required: ['path'],
  additionalProperties: false,
}
const listSchema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false }
const writeSchema = { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false }

/** Remote `fs.read`, `fs.list`, and `fs.write` tools implemented over POSIX `ssh -T` (zero remote Node required). */
export function buildRemoteDeviceTools(transport: SshTransport, remoteHome: string): DeviceTool[] {
  const cleanHome = assertRemotePath(remoteHome, 'remoteHome')
  const sshDir = posix.join(cleanHome, '.ssh')

  const assertReadableOrWritable = (rawPath: unknown): string => {
    const p = assertRemotePath(rawPath, 'path', cleanHome)
    if (isRemotePathForbidden(p, cleanHome)) {
      throw new ProtocolError('E_FORBIDDEN', 'reading or modifying remote sensitive path is forbidden', { path: p, reason: 'sensitive_path' } as never)
    }
    return p
  }

  return [
    {
      decl: { name: 'fs.read', tier: 'read', scope: 'workspace', schema: readSchema, description: 'Read a UTF-8 text file on the remote SSH host (supports optional byte offset + maxBytes for large files).' },
      async run(args) {
        const path = assertReadableOrWritable(args['path'])
        const rawOffset = args['offset']
        if (rawOffset !== undefined && (typeof rawOffset !== 'number' || !Number.isSafeInteger(rawOffset) || rawOffset < 0)) {
          throw new ProtocolError('E_VALIDATION', 'offset must be a non-negative integer', { field: 'offset' } as never)
        }
        const offset = rawOffset ?? 0
        const maxBytes = typeof args['maxBytes'] === 'number' && Number.isSafeInteger(args['maxBytes'])
          ? Math.min(Math.max(1, args['maxBytes']), MAX_READ_BYTES)
          : MAX_READ_BYTES
        const pyRead = [
          'import base64, errno, os, stat, sys',
          'p, off, n, ssh_dir = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]',
          PY_SENSITIVE_GUARD,
          'rp = os.path.realpath(p)',
          'if aa_is_forbidden(rp, ssh_dir):',
          '  print("__AA_FORBIDDEN__"); sys.exit(5)',
          'try:',
          '  st = os.stat(rp)',
          'except FileNotFoundError:',
          '  print("__AA_NOFILE__"); sys.exit(2)',
          'except PermissionError:',
          '  print("__AA_EACCES__"); sys.exit(4)',
          'except OSError as exc:',
          '  if exc.errno == errno.ELOOP:',
          '    print("__AA_ELOOP__"); sys.exit(6)',
          '  if exc.errno == errno.ENOTDIR:',
          '    print("__AA_NOFILE__"); sys.exit(2)',
          '  sys.stderr.write(str(exc) + "\\n"); sys.exit(1)',
          'if not stat.S_ISREG(st.st_mode):',
          '  print("__AA_NOTFILE__"); sys.exit(3)',
          'try:',
          '  with open(rp, "rb") as f:',
          '    if off > 0:',
          '      f.seek(off)',
          '    data = f.read(n)',
          'except PermissionError:',
          '  print("__AA_EACCES__"); sys.exit(4)',
          'except OSError as exc:',
          '  if exc.errno == errno.ELOOP:',
          '    print("__AA_ELOOP__"); sys.exit(6)',
          '  sys.stderr.write(str(exc) + "\\n"); sys.exit(1)',
          'print(f"READ\\t{st.st_size}\\t{len(data)}")',
          'sys.stdout.write(base64.b64encode(data).decode("ascii"))',
        ].join('\n')
        const shRead = [
          POSIX_SH_SSH_GUARD,
          'p="$1"; off="$2"; n="$3"; ssh_dir="$4"',
          'aa_check_not_ssh "$p" "$ssh_dir"',
          '[ -e "$p" ] || { echo "__AA_NOFILE__"; exit 2; }',
          '[ -f "$p" ] || { echo "__AA_NOTFILE__"; exit 3; }',
          '[ -r "$p" ] || { echo "__AA_EACCES__"; exit 4; }',
          'sz=$(stat -L -c "%s" "$p" 2>/dev/null || stat -L -f "%z" "$p" 2>/dev/null || wc -c < "$p" 2>/dev/null | tr -d " \\t\\r\\n")',
          'printf "READ\\t%s\\t-1\\n" "${sz:-0}"',
          'if [ "$off" -lt "${sz:-0}" ]; then',
          '  tail -c "+$((off + 1))" "$p" | head -c "$n" | base64 | tr -d "\\r\\n"',
          'fi',
        ].join('\n')
        const script = [
          `if command -v python3 >/dev/null 2>&1; then`,
          `  python3 -c ${shellQuote(pyRead)} ${shellQuote(path)} ${String(offset)} ${String(maxBytes)} ${shellQuote(sshDir)}`,
          `else`,
          `  /bin/sh -c ${shellQuote(shRead)} _ ${shellQuote(path)} ${String(offset)} ${String(maxBytes)} ${shellQuote(sshDir)}`,
          `fi`,
        ].join('\n')
        const res = await transport.execShell(script, { timeoutMs: 20_000 })
        if (hasErrorSentinel(res, '__AA_FORBIDDEN__', 5)) {
          throw new ProtocolError('E_FORBIDDEN', 'access to remote sensitive path is forbidden', { path, reason: 'sensitive_path' } as never)
        }
        if (hasErrorSentinel(res, '__AA_ELOOP__', 6)) {
          throw new ProtocolError('E_VALIDATION', 'too many levels of symbolic links', { path } as never)
        }
        if (hasErrorSentinel(res, '__AA_EACCES__', 4)) {
          throw new ProtocolError('E_FORBIDDEN', 'remote file permission denied', { path, reason: 'permission_denied' } as never)
        }
        if (hasErrorSentinel(res, '__AA_NOTFILE__', 3)) {
          throw new ProtocolError('E_VALIDATION', 'remote path is not a regular file', { path } as never)
        }
        if (hasErrorSentinel(res, '__AA_NOFILE__', 2)) {
          throw new ProtocolError('E_NOT_FOUND', 'remote file does not exist', { path, reason: 'file_not_found' } as never)
        }
        const readIdx = res.stdout.indexOf('READ\t')
        if (res.code === 0 && readIdx >= 0) {
          const chunk = res.stdout.slice(readIdx)
          const nl = chunk.indexOf('\n')
          const header = (nl >= 0 ? chunk.slice(0, nl) : chunk).trim()
          const b64 = (nl >= 0 ? chunk.slice(nl + 1) : '').replace(/\s+/g, '')
          const parts = header.split('\t')
          const parsedTotal = Number.parseInt(parts[1] ?? '0', 10)
          const rawBuf = b64.length > 0 ? Buffer.from(b64, 'base64') : Buffer.alloc(0)
          const totalBytes = Number.isFinite(parsedTotal) && parsedTotal >= 0 ? parsedTotal : offset + rawBuf.length
          const atEof = offset + rawBuf.length >= totalBytes || rawBuf.length === 0
          const slice = atEof ? rawBuf : trimIncompleteUtf8Tail(rawBuf)
          const eof = offset + slice.length >= totalBytes || slice.length === 0
          const includePaging = rawOffset !== undefined || !eof
          return {
            path,
            text: slice.toString('utf8'),
            bytes: slice.length,
            truncated: !eof,
            ...(includePaging ? { offset, totalBytes, eof } : {}),
            ...(!eof ? { nextOffset: offset + slice.length } : {}),
          }
        }
        const sizeIdx = res.stdout.indexOf('SIZE\t')
        if (res.code !== 0 || sizeIdx < 0) {
          throw new ProtocolError('E_INTERNAL', res.stderr.trim() || 'remote read failed', { path } as never)
        }
        const tail = res.stdout.slice(sizeIdx)
        const nl = tail.indexOf('\n')
        const header = nl >= 0 ? tail.slice(0, nl) : tail
        const body = nl >= 0 ? tail.slice(nl + 1) : ''
        const totalSize = header.startsWith('SIZE\t') ? Number.parseInt(header.slice(5).trim(), 10) : Buffer.byteLength(body)
        const bytes = Buffer.byteLength(body, 'utf8')
        const totalBytes = Number.isFinite(totalSize) && totalSize >= 0 ? totalSize : offset + bytes
        const eof = offset + bytes >= totalBytes || bytes === 0
        const includePaging = rawOffset !== undefined || !eof
        return {
          path,
          text: body,
          bytes,
          truncated: !eof,
          ...(includePaging ? { offset, totalBytes, eof } : {}),
          ...(!eof ? { nextOffset: offset + bytes } : {}),
        }
      },
    },
    {
      decl: { name: 'fs.list', tier: 'read', scope: 'workspace', schema: listSchema, description: 'List one directory on the remote SSH host (any absolute path).' },
      async run(args) {
        const path = assertReadableOrWritable(args['path'])
        const pyList = [
          'import errno, os, stat, sys',
          'p, ssh_dir = sys.argv[1], sys.argv[2]',
          PY_SENSITIVE_GUARD,
          'rp = os.path.realpath(p)',
          'if aa_is_forbidden(rp, ssh_dir):',
          '  print("__AA_FORBIDDEN__"); sys.exit(5)',
          'try:',
          '  st = os.stat(rp)',
          'except FileNotFoundError:',
          '  print("__AA_NODIR__"); sys.exit(2)',
          'except PermissionError:',
          '  print("__AA_EACCES__"); sys.exit(4)',
          'except OSError as exc:',
          '  if exc.errno == errno.ELOOP:',
          '    print("__AA_ELOOP__"); sys.exit(6)',
          '  if exc.errno == errno.ENOTDIR:',
          '    print("__AA_NODIR__"); sys.exit(2)',
          '  sys.stderr.write(str(exc) + "\\n"); sys.exit(1)',
          'if not stat.S_ISDIR(st.st_mode):',
          '  print("__AA_NODIR__"); sys.exit(2)',
          'try:',
          '  with os.scandir(rp) as it:',
          '    for e in it:',
          '      try:',
          '        lst = e.stat(follow_symlinks=False)',
          '        if stat.S_ISLNK(lst.st_mode):',
          '          k, sz, mt = "symlink", 0, int(lst.st_mtime * 1000)',
          '        elif stat.S_ISDIR(lst.st_mode):',
          '          k, sz, mt = "dir", 0, int(lst.st_mtime * 1000)',
          '        elif stat.S_ISREG(lst.st_mode):',
          '          k, sz, mt = "file", lst.st_size, int(lst.st_mtime * 1000)',
          '        else:',
          '          k, sz, mt = "other", 0, int(lst.st_mtime * 1000)',
          '        print(f"ENTRY\\t{k}\\t{sz}\\t{mt}\\t{e.name}")',
          '      except OSError:',
          '        print(f"ENTRY\\tother\\t\\t\\t{e.name}")',
          'except PermissionError:',
          '  print("__AA_EACCES__"); sys.exit(4)',
          'except OSError as exc:',
          '  if exc.errno == errno.ELOOP:',
          '    print("__AA_ELOOP__"); sys.exit(6)',
          '  sys.stderr.write(str(exc) + "\\n"); sys.exit(1)',
        ].join('\n')
        const shList = [
          POSIX_SH_SSH_GUARD,
          'd="$1"; ssh_dir="$2"',
          'aa_check_not_ssh "$d" "$ssh_dir"',
          '[ -d "$d" ] || { echo "__AA_NODIR__"; exit 2; }',
          'rd=$(cd "$d" 2>/dev/null && pwd -P) || { echo "__AA_EACCES__"; exit 4; }',
          'aa_check_not_ssh "$rd" "$ssh_dir"',
          'prefix="$rd"',
          '[ "$prefix" = "/" ] && prefix=""',
          'for p in "$prefix"/* "$prefix"/.*; do',
          '  [ -e "$p" ] || [ -L "$p" ] || continue',
          '  n=$(basename "$p")',
          '  [ "$n" = "." ] || [ "$n" = ".." ] && continue',
          '  if [ -L "$p" ]; then k=symlink; elif [ -d "$p" ]; then k=dir; elif [ -f "$p" ]; then k=file; else k=other; fi',
          '  printf "ENTRY\\t%s\\t\\t\\t%s\\n" "$k" "$n"',
          'done',
        ].join('\n')
        const script = [
          `if command -v python3 >/dev/null 2>&1; then`,
          `  python3 -c ${shellQuote(pyList)} ${shellQuote(path)} ${shellQuote(sshDir)}`,
          `else`,
          `  /bin/sh -c ${shellQuote(shList)} _ ${shellQuote(path)} ${shellQuote(sshDir)}`,
          `fi`,
        ].join('\n')
        const res = await transport.execShell(script, { timeoutMs: 15_000 })
        if (hasErrorSentinel(res, '__AA_FORBIDDEN__', 5)) {
          throw new ProtocolError('E_FORBIDDEN', 'access to remote sensitive path is forbidden', { path, reason: 'sensitive_path' } as never)
        }
        if (hasErrorSentinel(res, '__AA_ELOOP__', 6)) {
          throw new ProtocolError('E_VALIDATION', 'too many levels of symbolic links', { path } as never)
        }
        if (hasErrorSentinel(res, '__AA_EACCES__', 4)) {
          throw new ProtocolError('E_FORBIDDEN', 'remote directory permission denied', { path, reason: 'permission_denied' } as never)
        }
        if (res.code !== 0 || hasErrorSentinel(res, '__AA_NODIR__', 2)) {
          throw new ProtocolError('E_NOT_FOUND', 'remote directory does not exist', { path, reason: 'file_not_found' } as never)
        }
        const entries: Array<{ name: string; kind: 'file' | 'dir' | 'symlink' | 'other'; size?: number; mtimeMs?: number }> = []
        for (const line of res.stdout.split(/\r?\n/)) {
          if (!line.startsWith('ENTRY\t')) continue
          const parts = line.split('\t')
          const k = parts[1] ?? ''
          const rawSize = parts[2] ?? ''
          const rawMtime = parts[3] ?? ''
          const name = parts.slice(4).join('\t')
          if (!name) continue
          const kind = k === 'dir' ? 'dir' : k === 'file' ? 'file' : k === 'symlink' ? 'symlink' : 'other'
          const size = rawSize !== '' ? Number.parseInt(rawSize, 10) : Number.NaN
          const mtimeMs = rawMtime !== '' ? Number.parseInt(rawMtime, 10) : Number.NaN
          entries.push({
            name,
            kind,
            ...(kind === 'file' && Number.isFinite(size) && size >= 0 ? { size } : {}),
            ...(Number.isFinite(mtimeMs) && mtimeMs > 0 ? { mtimeMs } : {}),
          })
        }
        return { path, entries: entries.slice(0, MAX_LIST_ENTRIES), truncated: entries.length > MAX_LIST_ENTRIES }
      },
    },
    {
      decl: { name: 'fs.write', tier: 'act', scope: 'workspace', schema: writeSchema, description: 'Write a UTF-8 text file atomically on the remote SSH host.' },
      async run(args) {
        const path = assertReadableOrWritable(args['path'])
        if (typeof args['content'] !== 'string' || Buffer.byteLength(args['content']) > MAX_WRITE_BYTES) {
          throw new ProtocolError('E_VALIDATION', 'content must be a UTF-8 string up to 1 MiB')
        }
        const b64 = Buffer.from(args['content'], 'utf8').toString('base64')
        const dir = posix.dirname(path)
        const tmp = `${path}.aa-tmp-${randomUUID().slice(0, 8)}`
        const pyWrite = [
          'import base64, errno, os, sys',
          'p, d, tmp, ssh_dir = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]',
          PY_SENSITIVE_GUARD,
          'rp = os.path.realpath(p)',
          'rd = os.path.realpath(d)',
          'if os.path.islink(p) or aa_is_forbidden(rp, ssh_dir) or aa_is_forbidden(rd, ssh_dir):',
          '  print("__AA_FORBIDDEN__"); sys.exit(5)',
          'if os.path.isdir(p):',
          '  print("__AA_ISDIR__"); sys.exit(3)',
          'data = base64.b64decode(sys.stdin.read())',
          'try:',
          '  os.makedirs(d, exist_ok=True)',
          '  with open(tmp, "wb") as f:',
          '    f.write(data)',
          '  os.replace(tmp, p)',
          'except PermissionError:',
          '  try: os.unlink(tmp)',
          '  except OSError: pass',
          '  print("__AA_EACCES__"); sys.exit(4)',
          'except OSError as exc:',
          '  try: os.unlink(tmp)',
          '  except OSError: pass',
          '  if exc.errno == errno.ELOOP:',
          '    print("__AA_ELOOP__"); sys.exit(6)',
          '  sys.stderr.write(str(exc) + "\\n"); sys.exit(1)',
          'except Exception as exc:',
          '  try: os.unlink(tmp)',
          '  except OSError: pass',
          '  sys.stderr.write(str(exc) + "\\n"); sys.exit(1)',
        ].join('\n')
        const shWrite = [
          POSIX_SH_SSH_GUARD,
          'p="$1"; d="$2"; tmp="$3"; ssh_dir="$4"',
          'aa_check_not_ssh "$p" "$ssh_dir"',
          'aa_check_not_ssh "$d" "$ssh_dir"',
          'if [ -d "$p" ]; then echo "__AA_ISDIR__"; exit 3; fi',
          'mkdir -p "$d" || exit 1',
          'if ! (base64 -d 2>/dev/null || base64 -D) > "$tmp"; then rm -f "$tmp"; exit 1; fi',
          'if ! mv -f "$tmp" "$p"; then rm -f "$tmp"; exit 1; fi',
        ].join('\n')
        const script = [
          `if command -v python3 >/dev/null 2>&1; then`,
          `  python3 -c ${shellQuote(pyWrite)} ${shellQuote(path)} ${shellQuote(dir)} ${shellQuote(tmp)} ${shellQuote(sshDir)}`,
          `else`,
          `  /bin/sh -c ${shellQuote(shWrite)} _ ${shellQuote(path)} ${shellQuote(dir)} ${shellQuote(tmp)} ${shellQuote(sshDir)}`,
          `fi`,
        ].join('\n')
        const res = await transport.execShell(script, { timeoutMs: 15_000, stdin: b64 })
        if (hasErrorSentinel(res, '__AA_FORBIDDEN__', 5)) {
          throw new ProtocolError('E_FORBIDDEN', 'access to remote sensitive path is forbidden', { path, reason: 'sensitive_path' } as never)
        }
        if (hasErrorSentinel(res, '__AA_ELOOP__', 6)) {
          throw new ProtocolError('E_VALIDATION', 'too many levels of symbolic links', { path } as never)
        }
        if (hasErrorSentinel(res, '__AA_EACCES__', 4)) {
          throw new ProtocolError('E_FORBIDDEN', 'remote file permission denied', { path, reason: 'permission_denied' } as never)
        }
        if (hasErrorSentinel(res, '__AA_ISDIR__', 3)) {
          throw new ProtocolError('E_VALIDATION', 'remote path is a directory', { path } as never)
        }
        if (res.code !== 0) {
          throw new ProtocolError('E_INTERNAL', res.stderr.trim() || 'remote write failed')
        }
        return { path, bytes: Buffer.byteLength(args['content'], 'utf8') }
      },
    },
  ]
}

/** Remote attachment stager over `ssh -T`: uploads binary blobs atomically to `${remoteHome}/.anywhereai/attachments/<sessionId>/`. */
export function createRemoteAttachmentStager(transport: SshTransport, remoteHome: string): RemoteAttachmentStager {
  const cleanHome = assertRemotePath(remoteHome, 'remoteHome')
  return {
    sessionDir(sessionId: string): string {
      const safeSession = sanitizeSegment(sessionId, 80, 'session')
      return posix.join(cleanHome, '.anywhereai', 'attachments', safeSession)
    },

    async stage(opts): Promise<string> {
      const safeSession = sanitizeSegment(opts.sessionId, 80, 'session')
      const safeId = sanitizeSegment(opts.attachmentId, 80, 'att')
      const safeName = sanitizeSegment(opts.fileName, 120, 'file')
      const sessionDir = posix.join(cleanHome, '.anywhereai', 'attachments', safeSession)
      const dest = posix.join(sessionDir, `${safeId}_${safeName}`)
      const qDest = shellQuote(dest)
      const check = await transport.execShell(
        `[ -f ${qDest} ] && sz=$(stat -L -c '%s' ${qDest} 2>/dev/null || stat -L -f '%z' ${qDest} 2>/dev/null || wc -c < ${qDest} | tr -d ' \\t\\r\\n') && [ "$sz" = "${String(opts.data.length)}" ] && echo __AA_OK__`,
        { timeoutMs: 10_000 },
      ).catch(() => ({ code: 1, stdout: '', stderr: '' }))
      if (check.code === 0 && check.stdout.includes('__AA_OK__')) {
        return dest
      }
      const tmp = `${dest}.aa-tmp-${randomUUID().slice(0, 8)}`
      const qTmp = shellQuote(tmp)
      const qDir = shellQuote(sessionDir)
      const b64 = opts.data.toString('base64')
      const script = `mkdir -p -m 700 ${qDir} && (base64 -d 2>/dev/null || base64 -D) > ${qTmp} && chmod 600 ${qTmp} && mv -f ${qTmp} ${qDest}`
      const res = await transport.execShell(script, { timeoutMs: 30_000, stdin: b64 })
      if (res.code !== 0) {
        await transport.execShell(`rm -f ${qTmp}`, { timeoutMs: 5_000 }).catch(() => undefined)
        throw new ProtocolError('E_AGENT_UNAVAILABLE', res.stderr.trim() || 'failed to stage remote attachment')
      }
      return dest
    },

    async cleanupSession(sessionId: string): Promise<void> {
      const safeSession = sanitizeSegment(sessionId, 80, 'session')
      const sessionDir = posix.join(cleanHome, '.anywhereai', 'attachments', safeSession)
      await transport.execShell(`rm -rf ${shellQuote(sessionDir)}`, { timeoutMs: 10_000 }).catch(() => undefined)
    },
  }
}

type RemoteImportKind = 'claude' | 'codex' | 'antigravity' | 'gemini' | 'simple-jsonl'

const REMOTE_DISCOVER_PY = String.raw`
import glob, json, os, re, sqlite3, sys, time
from urllib.parse import unquote, urlparse

home = sys.argv[1]
host = sys.argv[2]
enabled = set(x for x in sys.argv[3].split(',') if x)
limit_per = 300
now_ms = int(time.time() * 1000)
noise_claude = ('<command-name>', '<local-command-', '<system-reminder>', '<task-notification', 'Caveat:', '[Request interrupted')
noise_codex = ('<environment_context>', '<user_instructions>', '# AGENTS.md', '<permissions')
claude_terminal_stops = {'end_turn', 'max_tokens', 'stop_sequence', 'refusal'}

def is_codex_subagent_source(src):
    if isinstance(src, str):
        s = src.strip().lower()
        return ('subagent' in s) or (s == 'internal')
    if isinstance(src, dict):
        for k in src.keys():
            lk = str(k).lower()
            if ('subagent' in lk) or (lk == 'internal'):
                return True
        if src.get('subagent') is not None or src.get('subAgent') is not None:
            return True
    return False

def decode_cursor_project_dir(encoded):
    if not encoded or encoded.startswith('.'): return None
    parts = [p for p in encoded.split('-') if p]
    if not parts: return None
    cur = '/'
    i = 0
    n = len(parts)
    while i < n:
        matched = None
        matched_end = i + 1
        max_span = min(n, i + 8)
        for end in range(max_span, i, -1):
            cand = os.path.join(cur, '-'.join(parts[i:end]))
            if os.path.exists(cand):
                matched = cand
                matched_end = end
                break
            if end > i + 1:
                ucand = os.path.join(cur, '_'.join(parts[i:end]))
                if os.path.exists(ucand):
                    matched = ucand
                    matched_end = end
                    break
        if not matched: break
        cur = matched
        i = matched_end
    if i == n and cur != '/': return cur
    if i >= 2 and cur != '/': return os.path.join(cur, '-'.join(parts[i:]))
    return None

def infer_cursor_cwd(path):
    segs = path.replace('\\', '/').split('/')
    try:
        idx = len(segs) - 1 - segs[::-1].index('agent-transcripts')
    except ValueError:
        return None
    if idx <= 0: return None
    return decode_cursor_project_dir(segs[idx - 1])

def is_fresh(max_age_ms, mtime_ms, last_ms):
    if mtime_ms is not None and now_ms - mtime_ms > max_age_ms: return False
    if last_ms is not None and now_ms - last_ms > max_age_ms: return False
    return mtime_ms is not None or last_ms is not None

def resolve_agy_state(status, not_fully_idle, killed, db_last_ms, tf_mtime_ms):
    if killed in (1, True, '1'): return 'idle'
    st = str(status or '').strip().upper()
    nfi = not_fully_idle in (1, True, '1')
    fresh_ts = max(db_last_ms or 0, tf_mtime_ms or 0)
    fresh = fresh_ts > 0 and (now_ms - fresh_ts) <= 15 * 60 * 1000
    if 'WAITING' in st: return 'waiting_user' if fresh else 'idle'
    if st == 'CASCADE_RUN_STATUS_RUNNING' or 'RUNNING' in st or nfi:
        return 'running' if fresh else 'idle'
    if st in ('CASCADE_RUN_STATUS_IDLE', 'IDLE'): return 'idle'
    return None

def classify_claude_assistant(msg):
    stop = msg.get('stop_reason')
    content = msg.get('content')
    has_tool = False
    has_renderable = False
    if isinstance(content, str) and content.strip():
        has_renderable = True
    elif isinstance(content, list):
        for b in content:
            if not isinstance(b, dict): continue
            bt = b.get('type')
            if bt == 'tool_use': has_tool = True
            elif bt == 'text' and isinstance(b.get('text'), str) and b['text'].strip(): has_renderable = True
            elif bt in ('thinking', 'redacted_thinking'): has_renderable = True
    if has_tool or stop == 'tool_use': return 'working'
    if isinstance(stop, str) and stop in claude_terminal_stops:
        return 'completed' if has_renderable else None
    if stop is None and has_renderable and not has_tool:
        return 'completed'
    return None

def probe_codex_lifecycle(path):
    has_explicit = False
    lifecycle = None
    open_tools = 0
    last = None
    for line in read_jsonl_window(path):
        try: rec = json.loads(line)
        except Exception: continue
        if not isinstance(rec, dict): continue
        at = to_ms(rec.get('timestamp'))
        if at: last = at if last is None else max(last, at)
        t = rec.get('type')
        pl = rec.get('payload') if isinstance(rec.get('payload'), dict) else None
        if t == 'event_msg' and pl:
            pt = pl.get('type')
            if pt == 'task_started': has_explicit = True; lifecycle = 'working'
            elif pt == 'task_complete': has_explicit = True; lifecycle = 'completed'; open_tools = 0
            elif pt == 'turn_aborted': has_explicit = True; lifecycle = 'interrupted'; open_tools = 0
            elif pt == 'user_message': open_tools = 0; lifecycle = 'working'
            elif pt == 'agent_message' and not has_explicit and open_tools <= 0: lifecycle = 'completed'
            elif pt == 'agent_reasoning': lifecycle = 'working'
        elif t == 'response_item' and pl:
            pt = pl.get('type')
            if pt in ('function_call', 'custom_tool_call', 'local_shell_call'): open_tools += 1; lifecycle = 'working'
            elif pt in ('function_call_output', 'custom_tool_call_output', 'local_shell_call_output'): open_tools = max(0, open_tools - 1); lifecycle = 'working'
            elif pt == 'reasoning': lifecycle = 'working'
            elif pt == 'message':
                role = pl.get('role')
                txt = text_of(pl.get('content')).strip()
                if role == 'user' and txt and not any(txt.startswith(n) for n in noise_codex): open_tools = 0; lifecycle = 'working'
                elif role == 'assistant' and txt and not has_explicit and open_tools <= 0: lifecycle = 'completed'
    return lifecycle, has_explicit, last

def clip(s, n=200):
    s = re.sub(r'\s+', ' ', str(s or '')).strip()
    return (s[:n-1] + '…') if len(s) > n else s

def to_ms(v):
    if isinstance(v, (int, float)) and v > 0:
        return int(v * 1000) if v < 1e11 else int(v)
    if isinstance(v, str) and v.strip():
        s = v.strip().replace(' ', 'T').replace('Z', '+00:00')
        try:
            from datetime import datetime
            return int(datetime.fromisoformat(s).timestamp() * 1000)
        except Exception:
            return None
    return None

def text_of(c):
    if isinstance(c, str): return c
    if isinstance(c, list):
        parts = []
        for b in c:
            if isinstance(b, dict) and b.get('type') in ('text', 'input_text', 'output_text') and isinstance(b.get('text'), str):
                parts.append(b['text'])
        return '\n'.join(parts)
    return ''

def read_jsonl_window(path):
    try:
        sz = os.path.getsize(path)
        with open(path, 'rb') as f:
            if sz <= 65536:
                raw = f.read().decode('utf-8', 'ignore')
                return raw.splitlines()
            head = f.read(32768).decode('utf-8', 'ignore').splitlines()[:-1]
            f.seek(max(0, sz - 16384))
            tail = f.read(16384).decode('utf-8', 'ignore').splitlines()[1:]
            return head + tail
    except Exception:
        return []

def emit(rec):
    sys.stdout.write('JSON\t' + json.dumps(rec, ensure_ascii=False) + '\n')

def scan_claude_like(agent_id, engine, root_dir, store_id, label):
    proj_root = os.path.join(root_dir, 'projects')
    if not os.path.isdir(proj_root): return
    files = []
    for p in glob.glob(os.path.join(proj_root, '*', '*.jsonl')):
        bn = os.path.basename(p)
        if bn.startswith('agent-'): continue
        try: files.append((os.path.getmtime(p), p))
        except Exception: pass
    files.sort(reverse=True)
    emitted = 0
    for mtime, p in files:
        if emitted >= limit_per: break
        sid = None
        cwd = title = first_user = None
        created = last = None
        lifecycle = None
        is_sidechain = False
        for line in read_jsonl_window(p):
            try: rec = json.loads(line)
            except Exception: continue
            if not isinstance(rec, dict): continue
            if rec.get('isSidechain') is True:
                is_sidechain = True
                continue
            if rec.get('isMeta') is True or rec.get('isSynthetic') is True or rec.get('isCompactSummary') is True:
                continue
            if not sid and isinstance(rec.get('sessionId') or rec.get('session_id'), str):
                sid = (rec.get('sessionId') or rec.get('session_id')).strip() or None
            if not cwd and isinstance(rec.get('cwd'), str) and rec['cwd']: cwd = rec['cwd']
            at = to_ms(rec.get('timestamp'))
            if at:
                created = at if created is None else min(created, at)
                last = at if last is None else max(last, at)
            t = rec.get('type')
            if t == 'summary' and isinstance(rec.get('summary'), str) and rec['summary'].strip():
                title = title or rec['summary']
            elif t in ('custom-title', 'ai-title'):
                ct = rec.get('customTitle') or rec.get('title') or rec.get('aiTitle')
                if isinstance(ct, str) and ct.strip(): title = ct
            elif t == 'api-request':
                lifecycle = 'working'
            elif t == 'user':
                msg = rec.get('message') if isinstance(rec.get('message'), dict) else rec
                content = msg.get('content')
                has_tr = isinstance(content, list) and any(isinstance(b, dict) and b.get('type') == 'tool_result' for b in content)
                txt = text_of(content).strip()
                if txt.startswith('[Request interrupted'):
                    lifecycle = 'interrupted'
                elif has_tr:
                    lifecycle = 'working'
                elif txt and not any(txt.startswith(n) for n in noise_claude) and not txt.startswith('<bash-input>'):
                    if not first_user: first_user = txt
                    lifecycle = 'working'
            elif t == 'assistant':
                msg = rec.get('message') if isinstance(rec.get('message'), dict) else rec
                cls = classify_claude_assistant(msg)
                if cls: lifecycle = cls
        if is_sidechain: continue
        sid = sid or os.path.splitext(os.path.basename(p))[0]
        ext_state = 'running' if (lifecycle == 'working' and is_fresh(5 * 60 * 1000, int(mtime * 1000), last)) else 'idle'
        emitted += 1
        emit({
            'agentId': agent_id, 'engine': engine, 'engineRef': sid,
            'title': clip(title or first_user or '(untitled)'),
            'cwd': cwd, 'createdAt': created, 'lastAt': last or int(mtime * 1000),
            'externalState': ext_state,
            'sourceStore': store_id, 'sourceLabel': label, 'file': p, 'importKind': 'claude',
        })

def scan_codex_store(agent_id, root_dir, store_id, label):
    if not os.path.isdir(root_dir): return
    by_id = {}
    archived_ids = set()
    subagent_ids = set()
    # 1. SQLite state_*.sqlite
    dbs = []
    try:
        for n in os.listdir(root_dir):
            m = re.match(r'^state_(\d+)\.sqlite$', n)
            if m: dbs.append((int(m.group(1)), os.path.join(root_dir, n)))
    except Exception: pass
    dbs.sort(reverse=True)
    if dbs:
        try:
            con = sqlite3.connect('file:' + dbs[0][1] + '?mode=ro', uri=True, timeout=2.0)
            cols = {r[1] for r in con.execute('PRAGMA table_info(threads)')}
            if 'id' in cols and 'rollout_path' in cols:
                if 'archived' in cols:
                    try:
                        for ar in con.execute('SELECT id FROM threads WHERE COALESCE(archived, 0) != 0'):
                            if ar[0]: archived_ids.add(ar[0])
                    except Exception: pass
                sel = [c for c in ('id', 'rollout_path', 'created_at', 'updated_at', 'created_at_ms', 'updated_at_ms', 'cwd', 'title', 'name', 'first_user_message', 'model', 'archived', 'source') if c in cols]
                where = 'WHERE COALESCE(archived, 0) = 0' if 'archived' in cols else ''
                order = 'updated_at_ms' if 'updated_at_ms' in cols else ('updated_at' if 'updated_at' in cols else 'rowid')
                for row in con.execute(f'SELECT {", ".join(sel)} FROM threads {where} ORDER BY {order} DESC LIMIT ?', (limit_per * 2,)):
                    d = dict(zip(sel, row))
                    sid = d.get('id')
                    src = str(d.get('source') or '')
                    if not sid: continue
                    if 'subAgent' in src or 'subagent' in src or src == 'internal':
                        subagent_ids.add(sid)
                        continue
                    if len(by_id) >= limit_per: continue
                    rp = d.get('rollout_path') or ''
                    raw_t = d.get('name') or d.get('title') or d.get('first_user_message') or '(untitled)'
                    file_ok = rp if (rp and os.path.isfile(rp)) else ''
                    last_ms = to_ms(d.get('updated_at_ms')) or to_ms(d.get('updated_at'))
                    ext_state = 'idle'
                    if file_ok and file_ok.endswith('.jsonl'):
                        try:
                            fm = int(os.path.getmtime(file_ok) * 1000)
                            if (now_ms - fm) <= 10 * 60 * 1000:
                                lc, exp, t_last = probe_codex_lifecycle(file_ok)
                                if t_last and (last_ms is None or t_last > last_ms): last_ms = t_last
                                max_age = 10 * 60 * 1000 if exp else 5 * 60 * 1000
                                if lc == 'working' and is_fresh(max_age, fm, t_last):
                                    ext_state = 'running'
                        except Exception: pass
                    by_id[sid] = {
                        'agentId': agent_id, 'engine': 'codex', 'engineRef': sid,
                        'title': clip(raw_t), 'cwd': d.get('cwd') or None, 'model': d.get('model') or None,
                        'createdAt': to_ms(d.get('created_at_ms')) or to_ms(d.get('created_at')),
                        'lastAt': last_ms,
                        'externalState': ext_state,
                        'sourceStore': store_id, 'sourceLabel': label,
                        'file': file_ok, 'importKind': 'codex',
                    }
            con.close()
        except Exception: pass
    # 2. On-disk rollout-*.jsonl and rollout-*.jsonl.zst
    sess_dir = os.path.join(root_dir, 'sessions')
    if os.path.isdir(sess_dir):
        files = []
        for r, _, fns in os.walk(sess_dir):
            for fn in fns:
                if fn.startswith('rollout-') and (fn.endswith('.jsonl') or fn.endswith('.jsonl.zst')):
                    p = os.path.join(r, fn)
                    try: files.append((os.path.getmtime(p), p))
                    except Exception: pass
        files.sort(reverse=True)
        uuid_re = re.compile(r'([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$', re.I)
        scanned = 0
        for mtime, p in files:
            if scanned >= limit_per * 2: break
            m = uuid_re.search(p)
            sid = m.group(1) if m else os.path.splitext(os.path.basename(p))[0]
            if sid in archived_ids or sid in subagent_ids:
                continue
            if sid in by_id:
                if not by_id[sid]['file']: by_id[sid]['file'] = p
                continue
            cwd = title = first_user = None
            created = last = None
            is_sub = False
            if p.endswith('.jsonl'):
                for line in read_jsonl_window(p):
                    try: rec = json.loads(line)
                    except Exception: continue
                    if not isinstance(rec, dict): continue
                    at = to_ms(rec.get('timestamp'))
                    if at:
                        created = at if created is None else min(created, at)
                        last = at if last is None else max(last, at)
                    t = rec.get('type')
                    pl = rec.get('payload') if isinstance(rec.get('payload'), dict) else None
                    if t == 'session_meta' and pl:
                        if is_codex_subagent_source(pl.get('source')):
                            is_sub = True
                            break
                        sid = pl.get('id') or sid
                        cwd = cwd or pl.get('cwd')
                        title = title or pl.get('title') or pl.get('name')
                    elif t == 'turn_context' and pl:
                        cwd = cwd or pl.get('cwd')
                    elif t == 'response_item' and pl and pl.get('type') == 'message' and pl.get('role') == 'user' and not first_user:
                        txt = text_of(pl.get('content')).strip()
                        if txt and not any(txt.startswith(n) for n in noise_codex): first_user = txt
                    elif t == 'event_msg' and pl and pl.get('type') == 'user_message' and not first_user:
                        txt = str(pl.get('message') or '').strip()
                        if txt and not any(txt.startswith(n) for n in noise_codex): first_user = txt
            if is_sub or sid in archived_ids or sid in subagent_ids: continue
            scanned += 1
            ext_state = 'idle'
            if p.endswith('.jsonl') and (now_ms - int(mtime * 1000)) <= 10 * 60 * 1000:
                lc, exp, t_last = probe_codex_lifecycle(p)
                if t_last and (last is None or t_last > last): last = t_last
                max_age = 10 * 60 * 1000 if exp else 5 * 60 * 1000
                if lc == 'working' and is_fresh(max_age, int(mtime * 1000), t_last):
                    ext_state = 'running'
            by_id[sid] = {
                'agentId': agent_id, 'engine': 'codex', 'engineRef': sid,
                'title': clip(title or first_user or sid[:40]), 'cwd': cwd,
                'createdAt': created, 'lastAt': last or int(mtime * 1000),
                'externalState': ext_state,
                'sourceStore': store_id, 'sourceLabel': label, 'file': p, 'importKind': 'codex',
            }
    for rec in sorted(by_id.values(), key=lambda x: x.get('lastAt') or 0, reverse=True)[:limit_per]:
        emit(rec)

def scan_antigravity_store(app_dir, store_id, label):
    if not os.path.isdir(app_dir): return
    conv_dir = os.path.join(app_dir, 'conversations')
    brain_dir = os.path.join(app_dir, 'brain')
    def find_transcript(cid):
        for fn in ('transcript_full.jsonl', 'transcript.jsonl'):
            p = os.path.join(brain_dir, cid, '.system_generated', 'logs', fn)
            if os.path.isfile(p): return p
        return ''
    dbp = os.path.join(app_dir, 'conversation_summaries.db')
    seen = set()
    subagent_ids = set()
    if os.path.isfile(dbp):
        try:
            con = sqlite3.connect('file:' + dbp + '?mode=ro', uri=True, timeout=2.0)
            cols = {r[1] for r in con.execute('PRAGMA table_info(conversation_summaries)')}
            if 'conversation_id' in cols:
                sub_wh = []
                if 'parent_conversation_id' in cols: sub_wh.append("COALESCE(parent_conversation_id, '') != ''")
                if 'nesting_depth' in cols: sub_wh.append('COALESCE(nesting_depth, 0) > 0')
                if sub_wh:
                    try:
                        for sr in con.execute('SELECT conversation_id FROM conversation_summaries WHERE ' + ' OR '.join(sub_wh)):
                            if sr[0]: subagent_ids.add(sr[0])
                    except Exception: pass
                sel = [c for c in ('conversation_id', 'title', 'preview', 'step_count', 'last_modified_time', 'created_time', 'created_at', 'start_time', 'workspace_uris', 'parent_conversation_id', 'nesting_depth', 'status', 'not_fully_idle', 'killed') if c in cols]
                wh = []
                if 'parent_conversation_id' in cols: wh.append("COALESCE(parent_conversation_id, '') = ''")
                if 'nesting_depth' in cols: wh.append('COALESCE(nesting_depth, 0) = 0')
                if 'step_count' in cols: wh.append('COALESCE(step_count, 0) > 0')
                wsql = ('WHERE ' + ' AND '.join(wh)) if wh else ''
                order = 'last_modified_time' if 'last_modified_time' in cols else 'rowid'
                for row in con.execute(f'SELECT {", ".join(sel)} FROM conversation_summaries {wsql} ORDER BY {order} DESC LIMIT ?', (limit_per * 2,)):
                    d = dict(zip(sel, row))
                    cid = d.get('conversation_id')
                    if not cid: continue
                    tf = find_transcript(cid)
                    has_db = os.path.isfile(os.path.join(conv_dir, cid + '.db')) or os.path.isfile(os.path.join(conv_dir, cid + '.pb'))
                    if not has_db and not tf: continue
                    cwd = None
                    wuris = d.get('workspace_uris')
                    if isinstance(wuris, str) and wuris.strip():
                        try:
                            arr = json.loads(wuris)
                            if isinstance(arr, list):
                                root_fb = None
                                for u in arr:
                                    cand = None
                                    if isinstance(u, str) and u.startswith('file://'):
                                        cand = unquote(urlparse(u).path)
                                    elif isinstance(u, str) and u.startswith('/'):
                                        cand = u
                                    if cand:
                                        if cand != '/':
                                            cwd = cand.rstrip('/') or '/'
                                            break
                                        root_fb = root_fb or cand
                                if not cwd and root_fb:
                                    cwd = root_fb
                        except Exception: pass
                    db_created = to_ms(d.get('created_time')) or to_ms(d.get('created_at')) or to_ms(d.get('start_time'))
                    db_last = to_ms(d.get('last_modified_time'))
                    tf_mtime = None
                    if tf:
                        try: tf_mtime = int(os.path.getmtime(tf) * 1000)
                        except Exception: pass
                    ext_state = resolve_agy_state(d.get('status'), d.get('not_fully_idle'), d.get('killed'), db_last, tf_mtime)
                    eff_last = max(db_last or 0, tf_mtime or 0) or None
                    seen.add(cid)
                    emit({
                        'agentId': 'antigravity', 'engine': 'antigravity', 'engineRef': cid,
                        'title': clip(d.get('title') or d.get('preview') or '(untitled)'),
                        'cwd': cwd,
                        **({'createdAt': db_created} if db_created else {}),
                        'lastAt': eff_last or None,
                        **({'externalState': ext_state} if ext_state else {}),
                        'sourceStore': store_id, 'sourceLabel': label,
                        'file': tf, 'importKind': 'antigravity' if tf else '',
                    })
            con.close()
        except Exception: pass
    # Always supplement from brain/ for conversations not yet in DB, excluding known subagents.
    if os.path.isdir(brain_dir):
        cands = []
        try:
            for cid in os.listdir(brain_dir):
                if cid in seen or cid in subagent_ids: continue
                tf = find_transcript(cid)
                if not tf: continue
                try: cands.append((os.path.getmtime(tf), cid, tf))
                except Exception: pass
        except Exception: pass
        cands.sort(reverse=True)
        for mtime, cid, tf in cands[:max(0, limit_per - len(seen))]:
            first_u = cwd = None
            created = last = None
            for line in read_jsonl_window(tf):
                try: rec = json.loads(line)
                except Exception: continue
                if not isinstance(rec, dict): continue
                at = to_ms(rec.get('created_at'))
                if at:
                    created = at if created is None else min(created, at)
                    last = at if last is None else max(last, at)
                if not cwd and isinstance(rec.get('cwd') or rec.get('workspace'), str):
                    c = (rec.get('cwd') or rec.get('workspace')).strip()
                    if c and c != '/': cwd = c
                src = rec.get('source')
                typ = rec.get('type')
                if not first_u and src in ('USER_EXPLICIT', 'USER') and typ in ('USER_INPUT', 'REQUEST'):
                    txt = str(rec.get('content') or '').strip()
                    m_req = re.search(r'<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>', txt)
                    if m_req and m_req.group(1).strip(): txt = m_req.group(1).strip()
                    if txt: first_u = txt
            if not first_u: continue
            emit({
                'agentId': 'antigravity', 'engine': 'antigravity', 'engineRef': cid,
                'title': clip(first_u), 'cwd': cwd,
                **({'createdAt': created} if created else {}),
                'lastAt': max(last or 0, int(mtime * 1000)) or int(mtime * 1000),
                'sourceStore': store_id, 'sourceLabel': label,
                'file': tf, 'importKind': 'antigravity',
            })

def scan_opencode_like(agent_id, engine, share_dir, store_id, label, db_names):
    if not os.path.isdir(share_dir): return
    by_id = {}
    for dbn in db_names:
        dbp = os.path.join(share_dir, dbn)
        if not os.path.isfile(dbp): continue
        try:
            con = sqlite3.connect('file:' + dbp + '?mode=ro', uri=True, timeout=2.0)
            for tbl in ('session_v2', 'session'):
                cols = {r[1] for r in con.execute(f'PRAGMA table_info({tbl})')}
                if 'id' not in cols: continue
                sel = [c for c in ('id', 'title', 'directory', 'time_created', 'time_updated') if c in cols]
                wh = []
                if 'parent_id' in cols: wh.append('parent_id IS NULL')
                if 'time_archived' in cols: wh.append('time_archived IS NULL')
                wsql = ('WHERE ' + ' AND '.join(wh)) if wh else ''
                order = 'time_updated' if 'time_updated' in cols else ('time_created' if 'time_created' in cols else 'rowid')
                for row in con.execute(f'SELECT {", ".join(sel)} FROM {tbl} {wsql} ORDER BY {order} DESC LIMIT ?', (limit_per,)):
                    d = dict(zip(sel, row))
                    sid = d.get('id')
                    if not sid or sid in by_id: continue
                    by_id[sid] = {
                        'agentId': agent_id, 'engine': engine, 'engineRef': sid,
                        'title': clip(d.get('title') or '(untitled)'),
                        'cwd': d.get('directory') or None,
                        'createdAt': to_ms(d.get('time_created')),
                        'lastAt': to_ms(d.get('time_updated')) or to_ms(d.get('time_created')),
                        'sourceStore': store_id, 'sourceLabel': label, 'file': '', 'importKind': '',
                    }
            con.close()
        except Exception: pass
    sdir = os.path.join(share_dir, 'storage', 'session')
    if os.path.isdir(sdir):
        jfiles = []
        for p in glob.glob(os.path.join(sdir, '*', '*.json')) + glob.glob(os.path.join(sdir, '*.json')):
            try: jfiles.append((os.path.getmtime(p), p))
            except Exception: pass
        jfiles.sort(reverse=True)
        for mtime, p in jfiles[:limit_per * 2]:
            try:
                raw = json.load(open(p, 'r', encoding='utf-8'))
                if not isinstance(raw, dict) or raw.get('parentID') or raw.get('parent_id'): continue
                sid = raw.get('id') or os.path.splitext(os.path.basename(p))[0]
                if sid in by_id: continue
                tm = raw.get('time') if isinstance(raw.get('time'), dict) else {}
                by_id[sid] = {
                    'agentId': agent_id, 'engine': engine, 'engineRef': sid,
                    'title': clip(raw.get('title') or '(untitled)'),
                    'cwd': raw.get('directory') or raw.get('cwd') or None,
                    'createdAt': to_ms(tm.get('created') or raw.get('createdAt')),
                    'lastAt': to_ms(tm.get('updated') or raw.get('updatedAt')) or int(mtime * 1000),
                    'sourceStore': store_id, 'sourceLabel': label, 'file': '', 'importKind': '',
                }
            except Exception: pass
    for rec in sorted(by_id.values(), key=lambda x: x.get('lastAt') or 0, reverse=True)[:limit_per]:
        emit(rec)

def scan_gemini():
    root = os.path.join(home, '.gemini', 'tmp')
    if not os.path.isdir(root): return
    files = []
    for p in glob.glob(os.path.join(root, '*', 'chats', 'session-*.json')):
        try: files.append((os.path.getmtime(p), p))
        except Exception: pass
    files.sort(reverse=True)
    items = []
    for mtime, p in files[:limit_per]:
        try:
            raw = json.load(open(p, 'r', encoding='utf-8'))
            if not isinstance(raw, dict): continue
            sid = raw.get('sessionId') or os.path.splitext(os.path.basename(p))[0]
            cwd = None
            marker = os.path.join(os.path.dirname(os.path.dirname(p)), '.project_root')
            if os.path.isfile(marker):
                cwd = open(marker, 'r', encoding='utf-8').read().strip() or None
            first_u = None
            for m in (raw.get('messages') or []):
                if isinstance(m, dict) and m.get('type') in ('user', None) and (m.get('type') == 'user' or m.get('role') == 'user'):
                    txt = text_of(m.get('content')).strip()
                    if txt: first_u = txt; break
            items.append({
                'agentId': 'gemini', 'engine': 'gemini', 'engineRef': sid,
                'title': clip(raw.get('title') or first_u or '(untitled)'),
                'cwd': cwd, 'createdAt': to_ms(raw.get('startTime')),
                'lastAt': to_ms(raw.get('lastUpdated')) or int(mtime * 1000),
                'sourceStore': 'remote-gemini', 'sourceLabel': f'Gemini CLI ({host})', 'file': p, 'importKind': 'gemini',
            })
        except Exception: pass
    for rec in sorted(items, key=lambda x: x.get('lastAt') or 0, reverse=True)[:limit_per]:
        emit(rec)

def scan_simple_jsonl(agent_id, engine, patterns, store_id, label, exclude_subagents=False):
    files = []
    seen_p = set()
    for pat in patterns:
        for p in glob.glob(pat, recursive=True):
            if p in seen_p or not os.path.isfile(p): continue
            norm = p.replace('\\', '/')
            if exclude_subagents and ('/subagents/' in norm or '/compaction/' in norm or '/.agent-data-' in norm):
                continue
            seen_p.add(p)
            try: files.append((os.path.getmtime(p), p))
            except Exception: pass
    files.sort(reverse=True)
    for mtime, p in files[:limit_per]:
        sid = cwd = title = first_u = None
        created = last = None
        for line in read_jsonl_window(p):
            try: rec = json.loads(line)
            except Exception: continue
            if not isinstance(rec, dict): continue
            rt = rec.get('type')
            data = rec.get('data') if isinstance(rec.get('data'), dict) else None
            ctx = data.get('context') if (data and isinstance(data.get('context'), dict)) else None
            sid = sid or rec.get('sessionId') or rec.get('session_id') or (data.get('sessionId') if (rt == 'session.start' and data) else None) or rec.get('id')
            cwd = cwd or rec.get('cwd') or rec.get('workingDirectory') or rec.get('directory') or (data.get('cwd') if data else None) or (ctx.get('cwd') if ctx else None)
            title = title or rec.get('title') or (rec.get('summary') if rt == 'summary' else None)
            at = to_ms(rec.get('timestamp') or rec.get('createdAt') or rec.get('created_at'))
            if at:
                created = at if created is None else min(created, at)
                last = at if last is None else max(last, at)
            if rt == 'user.message' and data and not first_u:
                txt = text_of(data.get('content') or data.get('transformedContent') or data.get('text')).strip()
                if txt and not any(txt.startswith(n) for n in noise_claude): first_u = txt
            msg = rec.get('message') if isinstance(rec.get('message'), dict) else (data or rec)
            role = msg.get('role') or rec.get('role') or (rt if rt == 'user' else None)
            if role == 'user' and not first_u:
                txt = text_of(msg.get('content') or rec.get('content') or msg.get('text')).strip()
                if txt and not any(txt.startswith(n) for n in noise_claude): first_u = txt
        if not cwd and engine == 'cursor':
            cwd = infer_cursor_cwd(p)
        bn = os.path.splitext(os.path.basename(p))[0]
        fallback_id = os.path.basename(os.path.dirname(p)) if bn == 'events' else bn
        emit({
            'agentId': agent_id, 'engine': engine, 'engineRef': sid or fallback_id,
            'title': clip(title or first_u or '(untitled)'), 'cwd': cwd,
            'createdAt': created, 'lastAt': last or int(mtime * 1000),
            'sourceStore': store_id, 'sourceLabel': label, 'file': p, 'importKind': 'simple-jsonl',
        })

def scan_cursor_acp():
    root = os.path.join(home, '.cursor', 'acp-sessions')
    if not os.path.isdir(root): return
    cands = []
    try:
        for name in os.listdir(root):
            mp = os.path.join(root, name, 'meta.json')
            dp = os.path.join(root, name, 'store.db')
            if os.path.isfile(mp) and os.path.isfile(dp):
                try: cands.append((os.path.getmtime(dp), name, mp))
                except Exception: pass
    except Exception: pass
    cands.sort(reverse=True)
    for mtime, name, mp in cands[:limit_per]:
        try:
            raw = json.load(open(mp, 'r', encoding='utf-8'))
            if not isinstance(raw, dict): continue
            emit({
                'agentId': 'cursor', 'engine': 'cursor', 'engineRef': name,
                'title': clip(raw.get('title') or '(untitled)'),
                'cwd': raw.get('cwd') or None,
                'lastAt': int(mtime * 1000),
                'sourceStore': 'cursor-acp', 'sourceLabel': f'Cursor ({host})', 'file': '', 'importKind': '',
            })
        except Exception: pass

def scan_kimi():
    cands = []
    for root in (os.path.join(home, '.kimi-code', 'sessions'), os.path.join(home, '.kimi', 'sessions')):
        if not os.path.isdir(root): continue
        try:
            for name in os.listdir(root):
                sdir = os.path.join(root, name)
                if not os.path.isdir(sdir): continue
                sf = os.path.join(sdir, 'state.json')
                jf = os.path.join(sdir, 'context.jsonl')
                if not os.path.isfile(jf): jf = os.path.join(sdir, 'wire.jsonl')
                has_sf = os.path.isfile(sf)
                has_jf = os.path.isfile(jf)
                if not has_sf and not has_jf: continue
                mt = max(os.path.getmtime(sf) if has_sf else 0, os.path.getmtime(jf) if has_jf else 0)
                cands.append((mt, name, sf if has_sf else '', jf if has_jf else ''))
        except Exception: pass
    cands.sort(reverse=True)
    seen = set()
    for mt, name, sf, jf in cands[:limit_per]:
        sid = name
        cwd = title = created = last = None
        if sf:
            try:
                raw = json.load(open(sf, 'r', encoding='utf-8'))
                if isinstance(raw, dict):
                    sid = raw.get('session_id') or raw.get('id') or sid
                    cwd = raw.get('work_dir') or raw.get('cwd') or raw.get('directory')
                    title = raw.get('title') or raw.get('name')
                    created = to_ms(raw.get('created_at') or raw.get('createdAt'))
                    last = to_ms(raw.get('updated_at') or raw.get('updatedAt'))
            except Exception: pass
        if (not title or not cwd) and jf:
            for line in read_jsonl_window(jf):
                try: rec = json.loads(line)
                except Exception: continue
                if not isinstance(rec, dict): continue
                cwd = cwd or rec.get('cwd') or rec.get('work_dir') or rec.get('directory')
                msg = rec.get('message') if isinstance(rec.get('message'), dict) else rec
                if not title and (msg.get('role') or rec.get('role')) == 'user':
                    t = text_of(msg.get('content') or rec.get('content') or rec.get('text')).strip()
                    if t: title = t
        if sid in seen: continue
        seen.add(sid)
        emit({
            'agentId': 'kimi', 'engine': 'kimi', 'engineRef': sid,
            'title': clip(title or '(untitled)'), 'cwd': cwd,
            'createdAt': created, 'lastAt': last or int(mt * 1000),
            'sourceStore': 'remote-kimi', 'sourceLabel': f'Kimi CLI ({host})',
            'file': jf, 'importKind': 'simple-jsonl' if jf else '',
        })

def scan_json_meta(agent_id, engine, roots, store_id, label, filename_only=None):
    files = []
    for root in roots:
        if not os.path.isdir(root): continue
        for r, dirs, fns in os.walk(root):
            rel = os.path.relpath(r, root)
            if rel != '.' and rel.count(os.sep) >= 2:
                dirs[:] = []
            for fn in fns:
                if not fn.endswith('.json'): continue
                if filename_only and fn != filename_only: continue
                p = os.path.join(r, fn)
                try: files.append((os.path.getmtime(p), p))
                except Exception: pass
    files.sort(reverse=True)
    for mt, p in files[:limit_per]:
        try:
            raw = json.load(open(p, 'r', encoding='utf-8'))
            if not isinstance(raw, dict): continue
            sid = raw.get('session_id') or raw.get('sessionId') or raw.get('id') or os.path.splitext(os.path.basename(p))[0]
            cwd = raw.get('cwd') or raw.get('working_directory') or raw.get('workspace') or raw.get('directory')
            title = raw.get('title') or raw.get('name') or raw.get('summary') or raw.get('first_prompt') or '(untitled)'
            created = to_ms(raw.get('created_at') or raw.get('createdAt') or raw.get('timestamp'))
            last = to_ms(raw.get('updated_at') or raw.get('updatedAt') or raw.get('last_modified')) or int(mt * 1000)
            emit({
                'agentId': agent_id, 'engine': engine, 'engineRef': sid,
                'title': clip(title), 'cwd': cwd,
                'createdAt': created, 'lastAt': last,
                'sourceStore': store_id, 'sourceLabel': label, 'file': '', 'importKind': '',
            })
        except Exception: pass

def scan_sqlite_sessions(agent_id, engine, db_path, store_id, label):
    if not os.path.isfile(db_path): return
    try:
        con = sqlite3.connect('file:' + db_path + '?mode=ro', uri=True, timeout=2.0)
        cols = {r[1] for r in con.execute('PRAGMA table_info(sessions)')}
        if 'id' in cols:
            sel = [c for c in ('id', 'title', 'name', 'description', 'cwd', 'working_dir', 'created_at', 'started_at', 'updated_at', 'last_activity_at') if c in cols]
            order = next((c for c in ('last_activity_at', 'updated_at', 'started_at', 'created_at') if c in cols), 'rowid')
            wh = "WHERE COALESCE(parent_session_id, '') = ''" if 'parent_session_id' in cols else ''
            for row in con.execute(f'SELECT {", ".join(sel)} FROM sessions {wh} ORDER BY {order} DESC LIMIT ?', (limit_per,)):
                d = dict(zip(sel, row))
                sid = d.get('id')
                if not sid: continue
                created = to_ms(d.get('created_at') or d.get('started_at'))
                last = to_ms(d.get('last_activity_at') or d.get('updated_at')) or created
                emit({
                    'agentId': agent_id, 'engine': engine, 'engineRef': sid,
                    'title': clip(d.get('title') or d.get('name') or d.get('description') or '(untitled)'),
                    'cwd': d.get('cwd') or d.get('working_dir') or None,
                    'createdAt': created, 'lastAt': last,
                    'sourceStore': store_id, 'sourceLabel': label, 'file': '', 'importKind': '',
                })
        con.close()
    except Exception: pass

claude_root = os.environ.get('CLAUDE_CONFIG_DIR') or os.path.join(home, '.claude')
codex_roots = []
env_codex = os.environ.get('CODEX_HOME')
for cand, sid, lbl in (
    (os.path.join(home, '.codex'), 'remote-codex', f'Codex ({host})'),
    (os.path.join(home, '.codex-gw'), 'remote-codex-gw', f'Codex CLI ({host})'),
    (env_codex, 'remote-codex-env', f'Codex ({host})'),
):
    if cand and os.path.isdir(cand) and cand not in [r[0] for r in codex_roots]:
        codex_roots.append((cand, sid, lbl))

if 'claude' in enabled:
    scan_claude_like('claude', 'claude', claude_root, 'remote-claude', f'Claude ({host})')
if 'claude-acp' in enabled:
    scan_claude_like('claude-acp', 'claude-acp', claude_root, 'remote-claude-acp', f'Claude ACP ({host})')
if 'codex' in enabled:
    for rdir, sid, lbl in codex_roots:
        scan_codex_store('codex', rdir, sid, lbl)
if 'codex-acp' in enabled:
    for rdir, sid, lbl in codex_roots:
        scan_codex_store('codex-acp', rdir, sid + '-acp', lbl.replace('Codex', 'Codex ACP', 1))
if 'codebuddy' in enabled:
    scan_claude_like('codebuddy', 'codebuddy', os.path.join(home, '.codebuddy'), 'remote-codebuddy', f'CodeBuddy ({host})')
if 'qwen-code' in enabled:
    scan_claude_like('qwen-code', 'qwen-code', os.path.join(home, '.qwen'), 'remote-qwen-code', f'Qwen Code ({host})')
if 'qoder' in enabled:
    scan_claude_like('qoder', 'qoder', os.path.join(home, '.qoder'), 'remote-qoder', f'Qoder ({host})')
if 'antigravity' in enabled:
    scan_antigravity_store(os.path.join(home, '.gemini', 'antigravity'), 'remote-antigravity-desktop', f'Antigravity ({host})')
    scan_antigravity_store(os.path.join(home, '.gemini', 'antigravity-cli'), 'remote-antigravity-cli', f'Antigravity CLI ({host})')
if 'opencode' in enabled:
    scan_opencode_like('opencode', 'opencode', os.path.join(home, '.local', 'share', 'opencode'), 'remote-opencode', f'OpenCode ({host})', ('opencode.db',))
if 'opencode2' in enabled:
    scan_opencode_like('opencode2', 'opencode2', os.path.join(home, '.local', 'share', 'opencode'), 'remote-opencode2', f'OpenCode 2 ({host})', ('opencode.db',))
if 'kilo' in enabled:
    scan_opencode_like('kilo', 'kilo', os.path.join(home, '.local', 'share', 'kilo'), 'remote-kilo', f'Kilo ({host})', ('kilo.db',))
if 'mimo' in enabled:
    scan_opencode_like('mimo', 'mimo', os.path.join(home, '.local', 'share', 'mimocode'), 'remote-mimo', f'MiMo ({host})', ())
if 'gemini' in enabled:
    scan_gemini()
if 'kimi' in enabled:
    scan_kimi()
if 'cursor' in enabled:
    scan_simple_jsonl('cursor', 'cursor', [
        os.path.join(home, '.cursor', 'projects', '*', 'agent-transcripts', '*', '*.jsonl'),
        os.path.join(home, '.cursor', 'projects', '*', 'agent-transcripts', '*.jsonl'),
    ], 'remote-cursor', f'Cursor ({host})', exclude_subagents=True)
    scan_cursor_acp()
if 'droid' in enabled:
    scan_simple_jsonl('droid', 'droid', [os.path.join(home, '.factory', 'sessions', '**', '*.jsonl'), os.path.join(home, '.factory', 'projects', '**', '*.jsonl')], 'remote-droid', f'Droid ({host})')
if 'copilot' in enabled:
    scan_simple_jsonl('copilot', 'copilot', [os.path.join(home, '.copilot', 'session-state', '**', '*.jsonl')], 'remote-copilot', f'Copilot ({host})')
if 'omp' in enabled:
    scan_simple_jsonl('omp', 'omp', [os.path.join(home, '.omp', 'agent', 'sessions', '**', '*.jsonl'), os.path.join(home, '.pi', 'agent', 'sessions', '**', '*.jsonl')], 'remote-omp', f'Oh My Pi ({host})')
if 'cline' in enabled:
    scan_json_meta('cline', 'cline', [os.path.join(home, '.cline', 'data', 'sessions')], 'remote-cline', f'Cline ({host})')
if 'kiro' in enabled:
    scan_json_meta('kiro', 'kiro', [os.path.join(home, '.kiro', 'sessions', 'cli')], 'remote-kiro', f'Kiro ({host})')
if 'grok' in enabled:
    scan_json_meta('grok', 'grok', [os.path.join(home, '.grok', 'sessions'), os.path.join(home, '.config', 'grok', 'sessions')], 'remote-grok', f'Grok CLI ({host})', 'summary.json')
if 'devin' in enabled:
    scan_json_meta('devin', 'devin', [os.path.join(home, '.local', 'share', 'devin', 'cli', 'transcripts'), os.path.join(home, '.local', 'share', 'devin', 'cli', 'agent_logs')], 'remote-devin', f'Devin CLI ({host})')
if 'hermes' in enabled:
    hhome = os.environ.get('HERMES_HOME') or os.path.join(home, '.hermes')
    scan_sqlite_sessions('hermes', 'hermes', os.path.join(hhome, 'state.db'), 'remote-hermes', f'Hermes ({host})')
if 'goose' in enabled:
    scan_sqlite_sessions('goose', 'goose', os.path.join(home, '.local', 'share', 'goose', 'sessions', 'sessions.db'), 'remote-goose', f'Goose ({host})')
`

/** Remote external session discovery and lossless full-history import over `ssh -T` across all installed agent stores. */
export function createRemoteDiscoveryBridge(
  transport: SshTransport,
  remoteHome: string,
  enabledAgentIds: readonly string[],
): RemoteDiscoveryBridge {
  const cleanHome = assertRemotePath(remoteHome, 'remoteHome')
  const fileIndex = new Map<string, { kind: RemoteImportKind; file: string; cwd?: string; title?: string; externalState?: ExternalRunState }>()
  // Local mirror of each imported remote transcript, keyed like fileIndex. A paged import re-fetches nothing when
  // the remote (size, mtime, inode) is unchanged and only the appended bytes when the file grew.
  const remoteCopies = new Map<string, RemoteTranscriptCopy>()
  const remoteImportLocks = new KeyedSerialLock()
  registerRemoteCopyExitHook()

  const buildPosixFallbackScript = (agents: readonly string[]): string => {
    const parts: string[] = []
    const addClaudeLike = (tag: string, dir: string): void => {
      const root = shellQuote(posix.join(cleanHome, dir, 'projects'))
      parts.push(
        `if [ -d ${root} ]; then find ${root} -maxdepth 2 -type f -name '*.jsonl' ! -name 'agent-*' 2>/dev/null | while IFS= read -r f; do m=$(stat -c '%Y' "$f" 2>/dev/null || stat -f '%m' "$f" 2>/dev/null || echo 0); printf '%s\\t%s\\n' "$m" "$f"; done | sort -rn | head -n 200 | while IFS=$(printf '\\t') read -r m f; do h=$(head -n 6 "$f" | tr '\\r\\n' '  ' | cut -c1-800); printf '${tag}\\t%s\\t%s\\t%s\\n' "$m" "$f" "$h"; done; fi`,
      )
    }
    if (agents.includes('claude')) addClaudeLike('CLAUDE', '.claude')
    if (agents.includes('claude-acp')) addClaudeLike('CLAUDE_ACP', '.claude')
    if (agents.includes('codebuddy')) addClaudeLike('CODEBUDDY', '.codebuddy')
    if (agents.includes('qwen-code')) addClaudeLike('QWEN', '.qwen')
    if (agents.includes('qoder')) addClaudeLike('QODER', '.qoder')
    if (agents.includes('codex') || agents.includes('codex-acp')) {
      for (const dir of ['.codex', '.codex-gw']) {
        const root = shellQuote(posix.join(cleanHome, dir, 'sessions'))
        parts.push(
          `if [ -d ${root} ]; then find ${root} -maxdepth 5 -type f \\( -name 'rollout-*.jsonl' -o -name 'rollout-*.jsonl.zst' \\) 2>/dev/null | while IFS= read -r f; do m=$(stat -c '%Y' "$f" 2>/dev/null || stat -f '%m' "$f" 2>/dev/null || echo 0); printf '%s\\t%s\\n' "$m" "$f"; done | sort -rn | head -n 200 | while IFS=$(printf '\\t') read -r m f; do h=""; case "$f" in *.jsonl) h=$(head -n 6 "$f" | tr '\\r\\n' '  ' | cut -c1-800) ;; esac; printf 'CODEX\\t%s\\t%s\\t%s\\n' "$m" "$f" "$h"; done; fi`,
        )
      }
    }
    return parts.join('; ')
  }

  return {
    async discover(params: ParamsOf<'node.session.discover'>): Promise<ResultOf<'node.session.discover'>['sessions']> {
      const targetAgents = params.agentId
        ? enabledAgentIds.filter((a) => a === params.agentId)
        : [...enabledAgentIds]
      if (targetAgents.length === 0) return []

      const posixFallback = buildPosixFallbackScript(targetAgents)
      const pyScriptB64 = Buffer.from(REMOTE_DISCOVER_PY, 'utf8').toString('base64')
      const pyCmd = `python3 -c "import base64,sys; exec(base64.b64decode('${pyScriptB64}').decode('utf-8'))" ${shellQuote(cleanHome)} ${shellQuote(transport.target.host)} ${shellQuote(targetAgents.join(','))}`
      const script = posixFallback
        ? `if command -v python3 >/dev/null 2>&1; then ${pyCmd}; else ${posixFallback}; fi`
        : `if command -v python3 >/dev/null 2>&1; then ${pyCmd}; fi`

      const res = await transport.execShell(script, { timeoutMs: 25_000 })
      const byKey = new Map<string, ResultOf<'node.session.discover'>['sessions'][number]>()
      const add = (item: ResultOf<'node.session.discover'>['sessions'][number]): void => {
        if (params.agentId && item.agentId !== params.agentId) return
        if (params.cwd && item.cwd !== params.cwd) return
        const k = `${item.agentId}\u0000${item.engineRef}`
        const prev = byKey.get(k)
        if (!prev || (item.lastAt ?? 0) > (prev.lastAt ?? 0)) byKey.set(k, item)
      }

      const uuidTail = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i
      for (const line of res.stdout.split(/\r?\n/)) {
        if (line.startsWith('JSON\t')) {
          try {
            const raw = JSON.parse(line.slice(5)) as Record<string, unknown>
            const agentId = typeof raw['agentId'] === 'string' ? raw['agentId'] : ''
            const engine = typeof raw['engine'] === 'string' ? raw['engine'] : agentId
            const engineRef = typeof raw['engineRef'] === 'string' ? raw['engineRef'] : ''
            if (!agentId || !engineRef) continue
            const file = typeof raw['file'] === 'string' ? raw['file'] : ''
            const importKind = typeof raw['importKind'] === 'string' ? raw['importKind'] as RemoteImportKind | '' : ''
            const rawExt = raw['externalState']
            const externalState: ExternalRunState | undefined = rawExt === 'running' || rawExt === 'waiting_user' || rawExt === 'idle' ? rawExt : undefined
            if (file.startsWith('/') && importKind) {
              fileIndex.set(`${agentId}:${engineRef}`, {
                kind: importKind,
                file,
                ...(typeof raw['cwd'] === 'string' && raw['cwd'] ? { cwd: raw['cwd'] } : {}),
                ...(typeof raw['title'] === 'string' && raw['title'].trim() ? { title: raw['title'].trim().slice(0, 200) } : {}),
                ...(externalState !== undefined ? { externalState } : {}),
              })
            }
            add({
              agentId,
              engine,
              engineRef,
              title: typeof raw['title'] === 'string' && raw['title'].trim() ? raw['title'].trim().slice(0, 200) : '(untitled)',
              ...(typeof raw['cwd'] === 'string' && raw['cwd'] ? { cwd: raw['cwd'] } : {}),
              ...(typeof raw['model'] === 'string' && raw['model'] ? { model: raw['model'] } : {}),
              ...(typeof raw['createdAt'] === 'number' && Number.isFinite(raw['createdAt']) ? { createdAt: raw['createdAt'] } : {}),
              ...(typeof raw['lastAt'] === 'number' && Number.isFinite(raw['lastAt']) ? { lastAt: raw['lastAt'] } : {}),
              ...(externalState !== undefined ? { externalState } : {}),
              ...(typeof raw['sourceStore'] === 'string' ? { sourceStore: raw['sourceStore'] } : {}),
              ...(typeof raw['sourceLabel'] === 'string' ? { sourceLabel: raw['sourceLabel'] } : {}),
              canImportHistory: true,
            })
          } catch { /* ignore malformed line */ }
          continue
        }

        // Pure-POSIX fallback parser
        const p1 = line.indexOf('\t')
        if (p1 < 0) continue
        const kind = line.slice(0, p1)
        const rest1 = line.slice(p1 + 1)
        const p2 = rest1.indexOf('\t')
        if (p2 < 0) continue
        const mtimeSec = Number.parseInt(rest1.slice(0, p2), 10)
        const rest2 = rest1.slice(p2 + 1)
        const p3 = rest2.indexOf('\t')
        const file = p3 >= 0 ? rest2.slice(0, p3) : rest2
        const snippet = p3 >= 0 ? rest2.slice(p3 + 1) : ''
        if (!file.startsWith('/')) continue
        const cwd = /"cwd"\s*:\s*"([^"]+)"/.exec(snippet)?.[1]
        const extractedTitle =
          /"(?:customTitle|aiTitle|summary|title)"\s*:\s*"([^"]{1,180})"/.exec(snippet)?.[1]
          ?? /"content"\s*:\s*"([^"<]{1,180})"/.exec(snippet)?.[1]
        const claudeMap: Record<string, { agentId: string; engine: string; store: string; label: string }> = {
          CLAUDE: { agentId: 'claude', engine: 'claude', store: 'remote-claude', label: `Claude (${transport.target.host})` },
          CLAUDE_ACP: { agentId: 'claude-acp', engine: 'claude-acp', store: 'remote-claude-acp', label: `Claude ACP (${transport.target.host})` },
          CODEBUDDY: { agentId: 'codebuddy', engine: 'codebuddy', store: 'remote-codebuddy', label: `CodeBuddy (${transport.target.host})` },
          QWEN: { agentId: 'qwen-code', engine: 'qwen-code', store: 'remote-qwen-code', label: `Qwen Code (${transport.target.host})` },
          QODER: { agentId: 'qoder', engine: 'qoder', store: 'remote-qoder', label: `Qoder (${transport.target.host})` },
        }
        const cm = claudeMap[kind]
        if (cm) {
          const id = posix.basename(file, '.jsonl')
          if (id.startsWith('agent-')) continue
          fileIndex.set(`${cm.agentId}:${id}`, { kind: 'claude', file })
          add({
            agentId: cm.agentId,
            engine: cm.engine,
            engineRef: id,
            title: extractedTitle?.trim() || id.slice(0, 60),
            ...(cwd ? { cwd } : {}),
            ...(Number.isFinite(mtimeSec) && mtimeSec > 0 ? { lastAt: mtimeSec * 1000 } : {}),
            sourceStore: cm.store,
            sourceLabel: cm.label,
            canImportHistory: true,
          })
        } else if (kind === 'CODEX') {
          const id = uuidTail.exec(file)?.[1] ?? posix.basename(file).replace(/\.jsonl(?:\.zst)?$/i, '')
          for (const aid of ['codex', 'codex-acp'].filter((a) => targetAgents.includes(a))) {
            fileIndex.set(`${aid}:${id}`, { kind: 'codex', file })
            add({
              agentId: aid,
              engine: 'codex',
              engineRef: id,
              title: extractedTitle?.trim() || id.slice(0, 60),
              ...(cwd ? { cwd } : {}),
              ...(Number.isFinite(mtimeSec) && mtimeSec > 0 ? { lastAt: mtimeSec * 1000 } : {}),
              sourceStore: aid === 'codex' ? 'remote-codex' : 'remote-codex-acp',
              sourceLabel: `${aid === 'codex' ? 'Codex' : 'Codex ACP'} (${transport.target.host})`,
              canImportHistory: true,
            })
          }
        }
      }

      let filtered = [...byKey.values()]
      if (params.query && params.query.trim()) {
        const q = params.query.trim().toLowerCase()
        filtered = filtered.filter((s) =>
          s.title.toLowerCase().includes(q)
          || s.engineRef.toLowerCase().includes(q)
          || (s.cwd?.toLowerCase().includes(q) ?? false)
          || (s.sourceLabel?.toLowerCase().includes(q) ?? false)
          || s.agentId.toLowerCase().includes(q),
        )
      }
      filtered.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
      return filtered.slice(0, params.limit)
    },

    async importHistory(params: ParamsOf<'node.session.import_history'>): Promise<ImportedHistoryBatch> {
      const first = await importHistoryOnce(params)
      // `null`: the remembered remote path no longer exists; search for the transcript once more.
      return first ?? (await importHistoryOnce(params)) ?? { events: [], nextSourceSeq: Math.max(0, params.afterSourceSeq ?? 0), hasMore: false, truncated: false }
    },
  }

  async function importHistoryOnce(params: ParamsOf<'node.session.import_history'>): Promise<ImportedHistoryBatch | null> {
    const key = `${params.agentId}:${params.engineRef}`
    let entry = fileIndex.get(key)
    if (!entry) {
      const safeRef = params.engineRef.replace(/[^A-Za-z0-9._-]/g, '')
      if (!safeRef || safeRef === '.' || safeRef === '..' || safeRef.startsWith('.') || safeRef.includes('..')) {
        return { events: [], nextSourceSeq: Math.max(0, params.afterSourceSeq ?? 0), hasMore: false, truncated: false }
      }
      let findCmd = ''
      let kind: RemoteImportKind | undefined
      if (params.agentId === 'claude' || params.agentId === 'claude-acp') {
        kind = 'claude'
        const defaultClaudeProjects = shellQuote(posix.join(cleanHome, '.claude', 'projects'))
        findCmd = `croot="\${CLAUDE_CONFIG_DIR:+\${CLAUDE_CONFIG_DIR}/projects}"; find \${croot:+"$croot"} ${defaultClaudeProjects} -maxdepth 2 -type f -name ${shellQuote(`${safeRef}.jsonl`)} 2>/dev/null | head -n 1`
      } else if (params.agentId === 'codebuddy' || params.agentId === 'qwen-code' || params.agentId === 'qoder') {
        kind = 'claude'
        const dir = params.agentId === 'codebuddy' ? '.codebuddy' : params.agentId === 'qwen-code' ? '.qwen' : '.qoder'
        findCmd = `find ${shellQuote(posix.join(cleanHome, dir, 'projects'))} -maxdepth 2 -type f -name ${shellQuote(`${safeRef}.jsonl`)} 2>/dev/null | head -n 1`
      } else if (params.agentId === 'codex' || params.agentId === 'codex-acp') {
        kind = 'codex'
        findCmd = `eroot="\${CODEX_HOME:+\${CODEX_HOME}/sessions}"; find \${eroot:+"$eroot"} ${shellQuote(posix.join(cleanHome, '.codex', 'sessions'))} ${shellQuote(posix.join(cleanHome, '.codex-gw', 'sessions'))} -maxdepth 5 -type f \\( -name ${shellQuote(`*${safeRef}.jsonl`)} -o -name ${shellQuote(`*${safeRef}.jsonl.zst`)} \\) 2>/dev/null | head -n 1`
      } else if (params.agentId === 'antigravity') {
        kind = 'antigravity'
        findCmd = `for d in antigravity antigravity-cli; do for fn in transcript_full.jsonl transcript.jsonl; do p=${shellQuote(posix.join(cleanHome, '.gemini'))}/"$d"/brain/${shellQuote(safeRef)}/.system_generated/logs/"$fn"; [ -f "$p" ] && { printf '%s\\n' "$p"; exit 0; }; done; done`
      } else if (params.agentId === 'gemini') {
        kind = 'gemini'
        findCmd = `find ${shellQuote(posix.join(cleanHome, '.gemini', 'tmp'))} -maxdepth 3 -type f -name ${shellQuote(`*${safeRef}*.json`)} 2>/dev/null | head -n 1`
      } else if (params.agentId === 'cursor') {
        kind = 'simple-jsonl'
        findCmd = `find ${shellQuote(posix.join(cleanHome, '.cursor', 'projects'))} -maxdepth 6 -type f \\( -name ${shellQuote(`${safeRef}.jsonl`)} -o -name ${shellQuote(`*${safeRef}*.jsonl`)} \\) ! -path '*/subagents/*' ! -path '*/compaction/*' 2>/dev/null | head -n 1`
      } else if (params.agentId === 'droid') {
        kind = 'simple-jsonl'
        findCmd = `find ${shellQuote(posix.join(cleanHome, '.factory', 'sessions'))} ${shellQuote(posix.join(cleanHome, '.factory', 'projects'))} -maxdepth 5 -type f -name ${shellQuote(`*${safeRef}*.jsonl`)} 2>/dev/null | head -n 1`
      } else if (params.agentId === 'copilot') {
        kind = 'simple-jsonl'
        findCmd = `find ${shellQuote(posix.join(cleanHome, '.copilot', 'session-state'))} -maxdepth 5 -type f \\( -path ${shellQuote(`*/${safeRef}/events.jsonl`)} -o -name ${shellQuote(`*${safeRef}*.jsonl`)} \\) 2>/dev/null | head -n 1`
      } else if (params.agentId === 'omp') {
        kind = 'simple-jsonl'
        findCmd = `find ${shellQuote(posix.join(cleanHome, '.omp', 'agent', 'sessions'))} ${shellQuote(posix.join(cleanHome, '.pi', 'agent', 'sessions'))} -maxdepth 5 -type f -name ${shellQuote(`*${safeRef}*.jsonl`)} 2>/dev/null | head -n 1`
      } else if (params.agentId === 'kimi') {
        kind = 'simple-jsonl'
        findCmd = `for d in ${shellQuote(posix.join(cleanHome, '.kimi-code', 'sessions'))} ${shellQuote(posix.join(cleanHome, '.kimi', 'sessions'))}; do for fn in context.jsonl wire.jsonl; do p="$d"/${shellQuote(safeRef)}/"$fn"; [ -f "$p" ] && { printf '%s\\n' "$p"; exit 0; }; done; done`
      }
      if (findCmd && kind) {
        const found = await transport.execShell(findCmd, { timeoutMs: 10_000 })
        const file = found.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('/'))
        if (file) {
          entry = { kind, file }
          // Remember the location so later pages of the same import skip the remote `find`.
          fileIndex.set(key, entry)
        }
      }
    }
    if (!entry) {
      return { events: [], nextSourceSeq: Math.max(0, params.afterSourceSeq ?? 0), hasMore: false, truncated: false }
    }
    const resolved = entry
    // Serialize per transcript: the local copy is appended in place, so two overlapping page requests must not
    // both fetch the same tail and append it twice.
    return remoteImportLocks.run(key, () => importRemoteTranscript(key, resolved, params))
  }

  async function importRemoteTranscript(
    key: string,
    entry: { kind: RemoteImportKind; file: string; cwd?: string; title?: string },
    params: ParamsOf<'node.session.import_history'>,
  ): Promise<ImportedHistoryBatch | null> {
    const empty = (): ImportedHistoryBatch => ({ events: [], nextSourceSeq: Math.max(0, params.afterSourceSeq ?? 0), hasMore: false, truncated: false })
    const isZst = entry.file.toLowerCase().endsWith('.zst')
    // JSONL transcripts only grow by appending; Gemini rewrites one JSON document, and .zst cannot be extended.
    const appendable = !isZst && entry.kind !== 'gemini'
    const qFile = shellQuote(entry.file)
    const agyMetaProbe = entry.kind === 'antigravity'
      ? `if command -v python3 >/dev/null 2>&1; then python3 -c "import json,os,sqlite3,sys; p=sys.argv[1]; cid=sys.argv[2]; d=os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(p))))); db=os.path.join(d,'conversation_summaries.db');\nif os.path.isfile(db):\n con=sqlite3.connect('file:'+db+'?mode=ro',uri=True,timeout=2.0)\n cols={r[1] for r in con.execute('PRAGMA table_info(conversation_summaries)')}\n sel=[c for c in ('status','not_fully_idle','killed','last_modified_time') if c in cols]\n row=con.execute('SELECT '+','.join(sel)+' FROM conversation_summaries WHERE conversation_id=? LIMIT 1',(cid,)).fetchone() if sel else None\n con.close()\n if row: print('__AA_AGY__:'+json.dumps(dict(zip(sel,row))))" ${qFile} ${shellQuote(params.engineRef)} 2>/dev/null || true; fi; `
      : ''
    const fullBody = isZst ? `base64 ${qFile} | tr -d '\\r\\n'` : `cat ${qFile}`

    let copy = remoteCopies.get(key)
    if (copy && (copy.remoteFile !== entry.file || !existsSync(copy.localFile))) {
      dropRemoteCopy(key)
      copy = undefined
    }
    // Overlap window for append detection: at least 64 bytes, extended so it starts on a UTF-8 character boundary
    // (the remote tail is decoded as UTF-8; a split character would never compare equal).
    let overlap = 0
    let localTail: Buffer | undefined
    if (copy && appendable && copy.size > 0) {
      localTail = readFileTail(copy.localFile, copy.size, REMOTE_TAIL_OVERLAP_BYTES + 8)
      if (localTail) {
        overlap = Math.min(REMOTE_TAIL_OVERLAP_BYTES, localTail.length)
        while (overlap < localTail.length && (localTail[localTail.length - overlap]! & 0xc0) === 0x80) overlap += 1
        if ((localTail[localTail.length - overlap]! & 0xc0) === 0x80) overlap = 0
      }
    }
    const statExpr = `$(stat -c '%s %Y %i' ${qFile} 2>/dev/null || stat -f '%z %m %i' ${qFile} 2>/dev/null || echo '-1 0 0')`
    let decide: string
    if (copy) {
      const same = `[ "$1" = ${shellQuote(String(copy.size))} ] && [ "$2" = ${shellQuote(String(copy.mtimeSec))} ] && [ "$3" = ${shellQuote(copy.inode)} ]`
      const grown = overlap > 0
        ? `[ "$3" = ${shellQuote(copy.inode)} ] && [ "$1" -gt ${copy.size} ] 2>/dev/null`
        : 'false'
      decide = `if ${same}; then printf '__AA_MODE__:same\\n'; elif ${grown}; then printf '__AA_MODE__:tail\\n'; tail -c +${copy.size - overlap + 1} ${qFile}; else printf '__AA_MODE__:full\\n'; ${fullBody}; fi`
    } else {
      decide = `printf '__AA_MODE__:full\\n'; ${fullBody}`
    }
    const fetchCmd = `st=${statExpr}; printf '__AA_STAT__:%s\\n' "$st"; ${agyMetaProbe}set -- $st; ${decide}`
    let res = await transport.execShell(fetchCmd, { timeoutMs: 30_000 })
    if (!res.stdout) return empty()

    let parsed = parseRemoteFetch(res.stdout, entry.kind)
    if (!parsed.stat) return empty()
    if (parsed.stat.size < 0) {
      // The remote file is gone (moved or deleted): forget its location so the next request searches again.
      dropRemoteCopy(key)
      fileIndex.delete(key)
      return null
    }
    if (res.code !== 0) return empty()
    const refetchFull = async (): Promise<boolean> => {
      dropRemoteCopy(key)
      copy = undefined
      res = await transport.execShell(`st=${statExpr}; printf '__AA_STAT__:%s\\n' "$st"; ${agyMetaProbe}printf '__AA_MODE__:full\\n'; ${fullBody}`, { timeoutMs: 30_000 })
      if (res.code !== 0 || !res.stdout) return false
      parsed = parseRemoteFetch(res.stdout, entry.kind)
      return parsed.stat !== undefined && parsed.mode === 'full'
    }

    if (parsed.mode === 'same' && copy) {
      copy.at = Date.now()
    } else if (parsed.mode === 'tail' && copy && localTail && overlap > 0) {
      const tailBytes = Buffer.from(parsed.payloadText, 'utf8')
      const head = tailBytes.subarray(0, overlap)
      if (head.length === overlap && head.equals(localTail.subarray(localTail.length - overlap))) {
        appendFileSync(copy.localFile, tailBytes.subarray(overlap))
        // The file may have grown again between `stat` and `tail`; mirror what was actually copied so the next
        // request resumes from there (its overlap check still guards against a rewrite).
        copy.size = localFileSize(copy.localFile)
        copy.mtimeSec = parsed.stat.mtimeSec
        copy.inode = parsed.stat.inode
        copy.at = Date.now()
      } else if (!(await refetchFull())) {
        // The overlap did not match: the file was rewritten, not appended.
        return empty()
      }
    } else if (parsed.mode !== 'full' && !(await refetchFull())) {
      return empty()
    }
    const stat = parsed.stat!
    const externalState = parsed.externalState
    const remoteFileMtimeMs = stat.mtimeSec > 0 ? stat.mtimeSec * 1000 : undefined

    if (parsed.mode === 'full') {
      const payloadText = parsed.payloadText
      dropRemoteCopy(key)
      copy = undefined
      if (!payloadText) return empty()
      const dir = mkdtempSync(join(tmpdir(), 'aa-ssh-import-'))
      remoteCopyDirs.add(dir)
      const localFile = join(dir, isZst ? 'transcript.jsonl.zst' : entry.kind === 'gemini' ? 'session.json' : 'transcript.jsonl')
      if (isZst) writeFileSync(localFile, Buffer.from(payloadText.trim(), 'base64'))
      else writeFileSync(localFile, payloadText, 'utf8')
      // Size of what was copied, not of the stat probe: the file may have grown in between, and a source with
      // invalid UTF-8 is not mirrored byte for byte (the next overlap check then forces a full fetch).
      copy = { remoteFile: entry.file, dir, localFile, size: localFileSize(localFile), mtimeSec: stat.mtimeSec, inode: stat.inode, at: Date.now() }
      remoteCopies.set(key, copy)
      while (remoteCopies.size > REMOTE_COPY_MAX_ENTRIES) {
        const oldest = remoteCopies.keys().next().value
        if (oldest === undefined) break
        dropRemoteCopy(oldest)
      }
    } else if (copy) {
      // LRU touch
      remoteCopies.delete(key)
      remoteCopies.set(key, copy)
    }
    if (!copy) return empty()

    const opts = {
      sessionId: params.sessionId,
      engineRef: params.engineRef,
      ...(params.afterSourceSeq !== undefined ? { afterSourceSeq: params.afterSourceSeq } : {}),
      maxEvents: params.maxEvents,
      maxBytes: params.maxBytes,
      ...(remoteFileMtimeMs !== undefined ? { fileMtimeMs: remoteFileMtimeMs } : {}),
      ...(externalState !== undefined ? { externalState } : {}),
    }
    const localFile = copy.localFile
    let batch: ImportedHistoryBatch
    if (entry.kind === 'claude') batch = importClaudeTranscript(localFile, opts)
    else if (entry.kind === 'codex') batch = importCodexRollout(localFile, opts)
    else if (entry.kind === 'antigravity') batch = importAntigravityTranscript(localFile, opts)
    else if (entry.kind === 'gemini') batch = importGeminiTranscript(localFile, opts)
    else batch = importSimpleRoleJsonlTranscript(localFile, opts)
    return {
      ...batch,
      ...(!batch.cwd && entry.cwd ? { cwd: entry.cwd } : {}),
      ...((!batch.title || batch.title === '(untitled)') && entry.title ? { title: entry.title } : {}),
    }
  }

  function dropRemoteCopy(key: string): void {
    const copy = remoteCopies.get(key)
    if (!copy) return
    remoteCopies.delete(key)
    remoteCopyDirs.delete(copy.dir)
    try { rmSync(copy.dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

const REMOTE_TAIL_OVERLAP_BYTES = 64
const REMOTE_COPY_MAX_ENTRIES = 16

interface RemoteTranscriptCopy {
  remoteFile: string
  dir: string
  localFile: string
  /** Byte size of the local copy (the remote prefix it mirrors). */
  size: number
  mtimeSec: number
  inode: string
  at: number
}

function localFileSize(file: string): number {
  try {
    return statSync(file).size
  } catch {
    return -1
  }
}

/** Last `max` bytes of a file whose size is expected to be `size`; undefined when it is not. */
function readFileTail(file: string, size: number, max: number): Buffer | undefined {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    if (fstatSync(fd).size !== size) return undefined
    const len = Math.min(max, size)
    const buf = Buffer.alloc(len)
    const n = readSync(fd, buf, 0, len, size - len)
    return n === len ? buf : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/** Local copies live in tmp dirs that outlive a single page; remove whatever is left when the process exits. */
const remoteCopyDirs = new Set<string>()
let remoteCopyExitHook = false
function registerRemoteCopyExitHook(): void {
  if (remoteCopyExitHook) return
  remoteCopyExitHook = true
  process.once('exit', () => {
    for (const dir of remoteCopyDirs) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })
}

class KeyedSerialLock {
  private readonly tails = new Map<string, Promise<unknown>>()
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const settled = next.then(() => undefined, () => undefined)
    this.tails.set(key, settled)
    void settled.then(() => {
      if (this.tails.get(key) === settled) this.tails.delete(key)
    })
    return next
  }
}

function parseRemoteFetch(stdout: string, kind: RemoteImportKind): {
  stat?: { size: number; mtimeSec: number; inode: string }
  mode: 'same' | 'tail' | 'full'
  payloadText: string
  externalState?: ExternalRunState
} {
  let payloadText = stdout
  let stat: { size: number; mtimeSec: number; inode: string } | undefined
  let mode: 'same' | 'tail' | 'full' = 'full'
  let externalState: ExternalRunState | undefined
  for (;;) {
    const nl = payloadText.indexOf('\n')
    const head = nl >= 0 ? payloadText.slice(0, nl) : payloadText
    const rest = nl >= 0 ? payloadText.slice(nl + 1) : ''
    if (head.startsWith('__AA_STAT__:')) {
      const [sizeRaw, mtimeRaw, inodeRaw] = head.slice('__AA_STAT__:'.length).trim().split(/\s+/)
      const size = Number.parseInt(sizeRaw ?? '', 10)
      const mtimeSec = Number.parseInt(mtimeRaw ?? '', 10)
      stat = {
        size: Number.isFinite(size) ? size : -1,
        mtimeSec: Number.isFinite(mtimeSec) && mtimeSec > 0 ? mtimeSec : 0,
        inode: inodeRaw && /^\d+$/.test(inodeRaw) ? inodeRaw : '0',
      }
      payloadText = rest
      continue
    }
    if (head.startsWith('__AA_AGY__:') && kind === 'antigravity') {
      try {
        const meta = JSON.parse(head.slice('__AA_AGY__:'.length)) as Record<string, unknown>
        const rawLmt = typeof meta['last_modified_time'] === 'string'
          ? Date.parse(meta['last_modified_time'].replace(' ', 'T'))
          : undefined
        const dbLastAt = typeof rawLmt === 'number' && Number.isFinite(rawLmt) ? rawLmt : undefined
        externalState = resolveAntigravityDbState({
          status: typeof meta['status'] === 'string' ? meta['status'] : undefined,
          notFullyIdle: meta['not_fully_idle'],
          killed: meta['killed'],
          dbLastAt,
          transcriptAt: stat && stat.mtimeSec > 0 ? stat.mtimeSec * 1000 : undefined,
        })
      } catch { /* ignore malformed probe */ }
      payloadText = rest
      continue
    }
    if (head.startsWith('__AA_MODE__:')) {
      const m = head.slice('__AA_MODE__:'.length).trim()
      mode = m === 'same' ? 'same' : m === 'tail' ? 'tail' : 'full'
      payloadText = rest
      break
    }
    break
  }
  return { ...(stat ? { stat } : {}), mode, payloadText, ...(externalState ? { externalState } : {}) }
}

const TERM_LIMIT = 8
const TERM_BUFFER_CHUNKS = 256
const TERM_CHUNK_COALESCE_BYTES = 16_384
const TERM_READ_CHUNK_LIMIT = 32
const TERM_TTL = 30_000
const TERM_INPUT_LEDGER_CAP = 20_000

const waitTerm = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const remoteTermProcessChildren = (pid: number): number[] => {
  try {
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 2000 })
      .trim().split('\n').map((row) => row.trim().split(/\s+/).map(Number))
    const children: number[] = []
    const owned = new Set([pid])
    for (let count = 0; count < rows.length; count++) {
      let added = false
      for (const [child, parent] of rows) {
        if (owned.has(parent!) && !owned.has(child!)) {
          owned.add(child!)
          children.push(child!)
          added = true
        }
      }
      if (!added) break
    }
    return children.reverse()
  } catch {
    return []
  }
}

interface RemoteTermRec {
  info: TerminalInfo
  ownerId: string
  pty: IPty
  output: Array<{ seq: number; data: string }>
  seq: number
  lastServedSeq: number
  status: 'running' | 'exited'
  exitCode: number | null
  timer: NodeJS.Timeout
  inputs: Map<string, string>
}

/** Interactive remote terminal backed by local `node-pty` running `ssh -tt` (zero port forwarding). */
export class RemoteTerminalRegistry implements TerminalController {
  private readonly records = new Map<string, RemoteTermRec>()
  private readonly transport: SshTransport

  constructor(transport: SshTransport) {
    this.transport = transport
  }

  open(input: ParamsOf<'node.terminal.open'> & { cwd: string }): TerminalInfo {
    const existing = this.records.get(input.terminalId)
    if (existing) return this.require(input).info
    if (this.records.size >= TERM_LIMIT) throw new ProtocolError('E_CONFLICT', 'too many open terminals')
    const cleanCwd = assertRemotePath(input.cwd, 'cwd')
    const require = createRequire(import.meta.url)
    const root = dirname(require.resolve('node-pty/package.json'))
    if (process.platform !== 'win32') {
      const helper = join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper')
      if (existsSync(helper) && !(statSync(helper).mode & 0o100)) chmodSync(helper, statSync(helper).mode | 0o100)
    }
    const { spawn } = require('node-pty') as typeof import('node-pty')
    const sshBin = this.transport.target.sshBinary ?? 'ssh'
    const remoteCmd = wrapPosixScriptForAnyRemoteShell(buildRemoteTerminalCommand(cleanCwd, this.transport.learnedRemoteDirs()))
    const sshArgs = [...buildSshBaseArgs(this.transport.target, { tty: true }), sshDestination(this.transport.target), remoteCmd]
    const env: Record<string, string> = { TERM: 'xterm-256color', COLORTERM: 'truecolor' }
    for (const k of ['PATH', 'HOME', 'USER', 'SSH_AUTH_SOCK', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR']) {
      if (process.env[k]) env[k] = process.env[k]!
    }
    let pty: IPty
    try {
      pty = spawn(sshBin, sshArgs, { cwd: process.cwd(), env, name: 'xterm-256color', cols: input.cols, rows: input.rows })
    } catch {
      throw new ProtocolError('E_AGENT_UNAVAILABLE', 'remote SSH terminal could not start')
    }
    const info: TerminalInfo = {
      terminalId: input.terminalId,
      sessionId: input.sessionId,
      cwd: cleanCwd,
      shell: `ssh:${this.transport.target.host}`,
      pid: pty.pid,
      cols: input.cols,
      rows: input.rows,
    }
    const record: RemoteTermRec = {
      info,
      ownerId: input.ownerId,
      pty,
      output: [],
      seq: 0,
      lastServedSeq: 0,
      status: 'running',
      exitCode: null,
      timer: setTimeout(() => { void this.close(input) }, TERM_TTL),
      inputs: new Map(),
    }
    record.timer.unref()
    this.records.set(input.terminalId, record)
    pty.onData((data) => {
      // Coalesce consecutive unobserved PTY chunks so bursts (ls, vim, claude TUI) drain in 1-2 reads instead of
      // starving behind small-chunk caps, while never mutating any seq already observed by a reader.
      let at = 0
      while (at < data.length) {
        const tail = record.output[record.output.length - 1]
        if (tail && tail.seq > record.lastServedSeq && tail.data.length < TERM_CHUNK_COALESCE_BYTES) {
          const room = TERM_CHUNK_COALESCE_BYTES - tail.data.length
          let end = Math.min(data.length, at + room)
          if (end < data.length && end > at + 1 && /[\uD800-\uDBFF]/.test(data[end - 1]!)) end--
          tail.data += data.slice(at, end)
          at = end
          continue
        }
        let end = Math.min(data.length, at + TERM_CHUNK_COALESCE_BYTES)
        if (end < data.length && end > at + 1 && /[\uD800-\uDBFF]/.test(data[end - 1]!)) end--
        record.output.push({ seq: ++record.seq, data: data.slice(at, end) })
        at = end
      }
      if (record.output.length > TERM_BUFFER_CHUNKS) record.output.splice(0, record.output.length - TERM_BUFFER_CHUNKS)
    })
    pty.onExit(({ exitCode }) => { record.status = 'exited'; record.exitCode = exitCode })
    return info
  }

  private require(input: { terminalId: string; sessionId: string; ownerId: string }): RemoteTermRec {
    const record = this.records.get(input.terminalId)
    if (!record) throw new ProtocolError('E_NOT_FOUND', 'terminal is closed')
    if (record.ownerId !== input.ownerId || record.info.sessionId !== input.sessionId) {
      throw new ProtocolError('E_FORBIDDEN', 'terminal belongs to a different owner or session')
    }
    clearTimeout(record.timer)
    record.timer = setTimeout(() => { void this.close(input) }, TERM_TTL)
    record.timer.unref()
    return record
  }

  input(input: ParamsOf<'node.terminal.input'>): { accepted: boolean } {
    const record = this.require(input)
    if (record.status === 'exited') return { accepted: false }
    const hash = createHash('sha256').update(input.data).digest('hex')
    if (record.inputs.has(input.inputId) && record.inputs.get(input.inputId) !== hash) {
      throw new ProtocolError('E_CONFLICT', 'terminal input id was reused with different bytes')
    }
    if (!record.inputs.has(input.inputId)) {
      if (record.inputs.size >= TERM_INPUT_LEDGER_CAP) {
        throw new ProtocolError('E_CONFLICT', 'terminal input ledger is full; reopen this terminal')
      }
      record.inputs.set(input.inputId, hash)
      record.pty.write(input.data)
    }
    return { accepted: true }
  }

  resize(input: ParamsOf<'node.terminal.resize'>): { accepted: boolean } {
    const record = this.require(input)
    if (record.status === 'exited') return { accepted: false }
    record.pty.resize(input.cols, input.rows)
    record.info.cols = input.cols
    record.info.rows = input.rows
    return { accepted: true }
  }

  read(input: ParamsOf<'node.terminal.read'>): TerminalReadResult {
    const record = this.require(input)
    if (input.after > record.seq) throw new ProtocolError('E_VALIDATION', 'terminal cursor is beyond the latest output')
    const chunks = record.output.filter((c) => c.seq > input.after).slice(0, TERM_READ_CHUNK_LIMIT)
    const lastSeq = chunks.at(-1)?.seq
    if (lastSeq !== undefined && lastSeq > record.lastServedSeq) record.lastServedSeq = lastSeq
    return {
      terminalId: input.terminalId,
      chunks,
      cursor: lastSeq ?? input.after,
      truncated: input.after < (record.output[0]?.seq ?? 1) - 1,
      status: record.status,
      exitCode: record.exitCode,
    }
  }

  async close(input: { terminalId: string; sessionId: string; ownerId: string }): Promise<{ closed: boolean }> {
    if (!this.records.has(input.terminalId)) return { closed: true }
    const record = this.require(input)
    clearTimeout(record.timer)
    this.records.delete(input.terminalId)
    if (process.platform === 'win32') {
      try { record.pty.kill() } catch { /* already exited */ }
    } else {
      const children = record.status === 'running' ? remoteTermProcessChildren(record.pty.pid) : []
      for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
        for (const child of children) { try { process.kill(child, signal) } catch { /* child already exited */ } }
        try { process.kill(-record.pty.pid, signal) } catch { /* group already gone */ }
        try { record.pty.kill(signal) } catch { /* already exited */ }
        if (signal === 'SIGTERM') await waitTerm(80)
      }
    }
    return { closed: true }
  }

  async closeSession(sessionId: string): Promise<void> {
    await Promise.all(
      [...this.records.values()]
        .filter((r) => r.info.sessionId === sessionId)
        .map((r) => this.close({ terminalId: r.info.terminalId, sessionId, ownerId: r.ownerId })),
    )
  }

  async closeAll(): Promise<void> {
    await Promise.all(
      [...this.records.values()].map((r) => this.close({ terminalId: r.info.terminalId, sessionId: r.info.sessionId, ownerId: r.ownerId })),
    )
  }
}
