// Shared runtime sensitive-path & Vault-scope guard for DSH Bot policies (Gate 2 + Gate 4).
// Mirrors the device-tool sensitive-path denylist (`node/src/path-guard.ts`) and server-side
// per-bot Vault write scope (`server/core/src/docs/paths.ts`) as defense-in-depth at `tools/pre-execute`.
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep, win32 } from 'node:path'

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32'
const realpathNative = realpathSync.native ?? realpathSync

export const SENSITIVE_HOME_REL_PATHS = [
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

export const SENSITIVE_HOME_WRITE_FILES = [
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.zshrc',
  '.zprofile',
  '.zlogin',
  '.zshenv',
  '.profile',
]

export const SENSITIVE_SYSTEM_PATHS = [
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

/** Single-file read tools eligible for strictly scoped per-session attachment reads (never glob/ls/write/bash). */
export const ATTACHMENT_FILE_READ_TOOLS = new Set([
  'read',
  'read_image',
  'read_file',
  'view_file',
])

/** System/server secret roots that may NEVER be exempted even if misconfigured into an attachment allowlist. */
const NEVER_EXEMPT_SYSTEM_PATHS = [
  '/etc/anywhereai',
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers',
  '/etc/sudoers.d',
  '/etc/ssl/private',
  '/var/lib/anywhereai/data',
]

function isWinDrivePath(p) {
  return typeof p === 'string' && /^[A-Za-z]:[\\/]/.test(p)
}

function isWinDriveRelativePath(p) {
  return typeof p === 'string' && /^[A-Za-z]:(?![\\/])/.test(p)
}

function hasUncPrefix(p) {
  return typeof p === 'string' && (/^[/\\]{2}/.test(p) || /^\\\?\?[\\/]/.test(p))
}

function resolveAbsPath(p) {
  if (isWinDrivePath(p)) return win32.normalize(p)
  return normalize(resolve(p))
}

function dirnameAware(p) {
  return isWinDrivePath(p) ? win32.dirname(p) : dirname(p)
}

/**
 * R34 P1-1: Fold Unicode asymmetric case-folding characters (`U+017F` `ſ` -> `s`, `U+212A` `K` -> `k`)
 * alongside `.toLowerCase()`. macOS APFS and JS `/iu` / `minimatch` `{ nocase: true }` fold both to ASCII
 * `s`/`k`, whereas `.toLowerCase()` alone leaves `U+017F` unchanged (`ſyſtem`, `AGENTſ.md`, `~/.ſſh`).
 */
function foldCase(s) {
  return String(s ?? '').toUpperCase().toLowerCase()
}

function normKey(p, forceCaseInsensitive = false) {
  if (isWinDrivePath(p)) {
    const n = win32.normalize(p).replace(/\\/g, '/').replace(/\/+$/, '')
    return foldCase(/^[A-Za-z]:$/.test(n) ? `${n}/` : n)
  }
  const n = normalize(p).replace(/[\\/]+$/, '') || sep
  return (CASE_INSENSITIVE_FS || forceCaseInsensitive) ? foldCase(n) : n
}

/** Resolve canonical real path even when the target file (or nested new folders) does not exist yet. */
export function canonicalPath(p) {
  const unwrappedP = unwrapWinExtendedDrivePath(p) ?? p
  if (isWinDrivePath(unwrappedP) && process.platform !== 'win32') {
    return win32.normalize(unwrappedP)
  }
  const abs = resolve(unwrappedP)
  let cur = abs
  const suffix = []
  for (;;) {
    try {
      const real = realpathNative(cur)
      const unwrappedReal = unwrapWinExtendedDrivePath(real) ?? real
      return suffix.length === 0 ? unwrappedReal : resolve(unwrappedReal, ...suffix.reverse())
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return unwrapWinExtendedDrivePath(abs) ?? abs
      const seg = cur.slice(parent.length).replace(/^[\\/]+/, '')
      if (seg) suffix.push(seg)
      cur = parent
    }
  }
}

export function isPathWithin(candidate, root) {
  if (typeof candidate !== 'string' || candidate === '' || typeof root !== 'string' || root === '') return false
  const cWin = isWinDrivePath(candidate)
  const rWin = isWinDrivePath(root)
  if (cWin !== rWin) return false
  const hasAsymmetricFold = /[\u017f\u212a]/.test(candidate)
  const c = normKey(candidate, hasAsymmetricFold)
  const r = normKey(root, hasAsymmetricFold)
  if (c === r) return true
  const s = cWin ? '/' : sep
  const prefix = r.endsWith(s) ? r : r + s
  return c.startsWith(prefix)
}

function unwrapWinExtendedDrivePath(p) {
  if (typeof p !== 'string') return null
  const m = /^(?:[/\\]{2}[?.]|\\\?\?)[/\\]([A-Za-z]:[\\/].*)$/.exec(p.trimStart())
  return m?.[1] ?? null
}

function isDisallowedWindowsUncOrDevicePath(p, forceWinLike = false) {
  if (typeof p !== 'string' || p === '') return false
  if (unwrapWinExtendedDrivePath(p)) return false
  if ((process.platform === 'win32' || forceWinLike) && hasUncPrefix(p)) return true
  return (
    /^(?:\\\\|\/\\|\\\/)/.test(p)
    || /^\\\?\?[\\/]/.test(p)
    || /^[/\\]{2}[?.][/\\]/.test(p)
    || /^\/\/[^/]+\/[A-Za-z]\$(?:\/|$)/.test(p)
    || /^\/\/(?:localhost|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)(?:\/|$)/i.test(p)
  )
}

/** Resolve a candidate path string against `baseDir` and `homeDir`; returns null on invalid syntax (`\0`, `\r`, `\n`). */
export function resolveCandidatePath(raw, baseDir, homeDir = homedir()) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) return null
  // R13 P1-5: Unwrap Windows extended-length / device-namespace drive paths (`\\?\C:\...`, `\\.\C:\...`, `\??\C:\...`)
  // BEFORE UNC handling so `vaultRelativePosix`, `isVaultAncestorOrRoot`, and Vault read/write ACLs always apply!
  const unwrapped = unwrapWinExtendedDrivePath(trimmed)
  const effectiveRaw = unwrapped ?? trimmed
  if (hasUncPrefix(effectiveRaw) && process.platform !== 'win32') {
    return { lexical: effectiveRaw, canonical: effectiveRaw }
  }
  let expanded = effectiveRaw
  const isTildePath = effectiveRaw === '~' || effectiveRaw.startsWith('~/') || effectiveRaw.startsWith('~\\')
  if (effectiveRaw === '~') {
    expanded = homeDir
  } else if (isTildePath) {
    expanded = joinAware(homeDir, effectiveRaw.slice(2))
  }
  if (isWinDrivePath(expanded) && process.platform !== 'win32') {
    const winNorm = win32.normalize(expanded)
    return { lexical: winNorm, canonical: winNorm }
  }
  const effectiveBaseDir = typeof baseDir === 'string' ? (unwrapWinExtendedDrivePath(baseDir) ?? baseDir) : baseDir
  if (
    process.platform !== 'win32'
    && typeof effectiveBaseDir === 'string'
    && isWinDrivePath(effectiveBaseDir)
    && !(isTildePath && !isWinDrivePath(homeDir))
  ) {
    const winResolved = win32.resolve(effectiveBaseDir, expanded)
    return { lexical: winResolved, canonical: winResolved }
  }
  // R13 P2-1 & R19 P2-1: Always resolve via `resolve(effectiveBaseDir || process.cwd(), expanded)` so Windows
  // drive-root-relative paths (`\vault\sealed`) inherit `baseDir`'s drive letter even when `baseDir` is `\\?\C:\...`.
  const abs = resolve(effectiveBaseDir || process.cwd(), expanded)
  const unwrappedAbs = unwrapWinExtendedDrivePath(abs) ?? abs
  return { lexical: normalize(unwrappedAbs), canonical: canonicalPath(unwrappedAbs) }
}

function expandVariants(paths) {
  const out = new Set()
  for (const p of paths) {
    if (typeof p !== 'string' || p.trim() === '') continue
    const abs = resolveAbsPath(p.trim())
    out.add(abs)
    try { out.add(canonicalPath(abs)) } catch { /* ignore */ }
  }
  return [...out]
}

function joinAware(base, rel) {
  const effBase = unwrapWinExtendedDrivePath(base) ?? base
  return isWinDrivePath(effBase) ? win32.join(effBase, rel) : join(effBase, rel)
}

function splitPathSegments(p) {
  return String(p ?? '').split(/[\\/]+/).filter(Boolean)
}

function hitsNeverExemptSystemPath(candidate) {
  const posixLike = candidate.replace(/\\/g, '/')
  if (PROC_SECRET_RE.test(posixLike)) return true
  const denied = expandVariants(NEVER_EXEMPT_SYSTEM_PATHS)
  for (const root of denied) {
    if (isPathWithin(candidate, root)) return true
  }
  return false
}

function hasWindowsAdsColon(p, forceWinLike = false) {
  if (!forceWinLike && process.platform !== 'win32' && !isWinDrivePath(p) && !isWinDriveRelativePath(p)) return false
  const rest = isWinDrivePath(p) ? p.slice(2) : p
  return rest.includes(':')
}

function hasWindowsShortNameSegment(p, forceWinLike = false) {
  if (!forceWinLike && process.platform !== 'win32' && !isWinDrivePath(p) && !isWinDriveRelativePath(p)) return false
  return splitPathSegments(p).some((seg) => /~\d+(?:\.|$)/.test(seg))
}

function hasUnsafeDotOrTrailingSegment(p, forceWinLike = false, { allowParentDots = false } = {}) {
  const winLike = forceWinLike || process.platform === 'win32' || isWinDrivePath(p) || isWinDriveRelativePath(p)
  for (const seg of splitPathSegments(p)) {
    if (allowParentDots && (seg === '.' || seg === '..')) continue
    if (seg === '..' || /^\.{2,}[. ]*$/.test(seg)) return true
    if (winLike && /[. ]$/.test(seg)) return true
  }
  return false
}

const FORBIDDEN_ATTACHMENT_ANCESTOR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
  '.gcloud',
  '.claude',
  '.codex',
  '.codex-gw',
  '.gemini',
  'bot-executors',
  'worktrees',
  'sealed',
])

function hasForbiddenAttachmentAncestor(segs, attIdx) {
  for (let i = 0; i < attIdx; i++) {
    const cur = foldCase(segs[i])
    const next = i + 1 < attIdx ? foldCase(segs[i + 1]) : ''
    if (FORBIDDEN_ATTACHMENT_ANCESTOR_SEGMENTS.has(cur)) return true
    if (cur === 'library' && next === 'keychains') return true
    if (cur === '.config' && next === 'gcloud') return true
    if ((cur === '.anywhereai' || cur === 'anywhereai-chief') && next === 'node') return true
  }
  return false
}

function segmentsEqual(a, b, caseInsensitive) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = caseInsensitive ? foldCase(a[i]) : a[i]
    const right = caseInsensitive ? foldCase(b[i]) : b[i]
    if (left !== right) return false
  }
  return true
}

function hasSymlinkOrNonDirInExistingLocalDir(dirPath) {
  if (isWinDrivePath(dirPath) && process.platform !== 'win32') return false
  try {
    const st = lstatSync(dirPath)
    return !st.isDirectory() // rejects symlinks, regular files, FIFOs, sockets, devices
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : undefined
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    return true // fail closed on ELOOP, EACCES, etc.
  }
}

function hasForbiddenExistingFileType(filePath) {
  if (isWinDrivePath(filePath) && process.platform !== 'win32') return false
  try {
    const st = lstatSync(filePath)
    if (!st.isFile()) return true // blocks symlinks, directories, FIFOs, sockets, devices
    if (typeof st.nlink === 'number' && st.nlink > 1) return true // blocks hardlink escapes to sensitive files
    return false
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : undefined
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    return true // fail closed on ELOOP, EACCES, etc.
  }
}

function hasForbiddenAttachmentLexicalSyntax(raw) {
  if (typeof raw !== 'string') return true
  if (raw === '' || raw.includes('\0') || /[\r\n]/.test(raw)) return true
  if (hasUncPrefix(raw) || isWinDriveRelativePath(raw)) return true
  if (hasWindowsAdsColon(raw) || hasWindowsShortNameSegment(raw)) return true
  if (hasUnsafeDotOrTrailingSegment(raw)) return true
  return false
}

/**
 * Structural fail-closed check for a per-session attachment directory (`.../attachments/<safeSessionId>`).
 * Refuses `.anywhereai`, `DSH_HOME`, `/var/lib/anywhereai-chief`, `/var/lib/anywhereai/data`, sensitive
 * credential ancestors (`.ssh`, `.aws`, `.anywhereai/node`, `sealed`, ...), the parent `attachments/`
 * directory itself, UNC/NT/ADS/8.3 prefixes, symlinked `attachments/` or `<sid>/`, and DSH's shared `attachments/v1`.
 */
export function isSafeSessionAttachmentDir(rawDir) {
  if (typeof rawDir !== 'string') return false
  const trimmed = rawDir.trim()
  if (hasForbiddenAttachmentLexicalSyntax(trimmed)) return false
  if (!isAbsolute(trimmed) && !isWinDrivePath(trimmed)) return false
  const lex = resolveAbsPath(trimmed)
  const canon = canonicalPath(lex)
  const lexSegs = splitPathSegments(lex)
  const canonSegs = splitPathSegments(canon)
  for (const [c, segs] of [[lex, lexSegs], [canon, canonSegs]]) {
    if (hasForbiddenAttachmentLexicalSyntax(c) || hitsNeverExemptSystemPath(c)) return false
    if (segs.length < 2) return false
    const attIdx = segs.length - 2
    const parent = foldCase(segs[attIdx])
    const leaf = segs[segs.length - 1]
    if (parent !== 'attachments') return false
    if (!leaf || leaf === '.' || leaf === '..' || foldCase(leaf) === 'v1' || /[. ]$/.test(leaf)) return false
    if (hasForbiddenAttachmentAncestor(segs, attIdx)) return false
  }
  const ci = CASE_INSENSITIVE_FS || isWinDrivePath(lex)
  if (!segmentsEqual(lexSegs.slice(-2), canonSegs.slice(-2), ci)) return false
  // Refuse symlinked `<sid>` or `attachments/` directories (while allowing OS ancestor symlinks like `/var` -> `/private/var`).
  if (hasSymlinkOrNonDirInExistingLocalDir(lex)) return false
  if (hasSymlinkOrNonDirInExistingLocalDir(dirnameAware(lex))) return false
  return true
}

function findLastAttachmentsIndex(segs) {
  for (let i = segs.length - 1; i >= 0; i--) {
    if (foldCase(segs[i]) === 'attachments') return i
  }
  return -1
}

/**
 * Structural fail-closed check for an exact per-session attachment file path
 * (flat `<AA_HOME>/attachments/<sid>/<file>` or DSH `$DSH_HOME/attachments/v1/.../<file>`).
 * Refuses top-level `attachments/<file>`, nested platform subdirs, sensitive credential ancestors,
 * symlinked suffix directories/leaves, hardlinks, FIFOs/devices, and UNC/NT/ADS/8.3 smuggling.
 */
export function isSafeAttachmentFilePath(rawFile, { requireDshV1 = false } = {}) {
  if (typeof rawFile !== 'string') return false
  const trimmed = rawFile.trim()
  if (hasForbiddenAttachmentLexicalSyntax(trimmed)) return false
  if (!isAbsolute(trimmed) && !isWinDrivePath(trimmed)) return false
  const lex = resolveAbsPath(trimmed)
  const canon = canonicalPath(lex)
  const lexSegs = splitPathSegments(lex)
  const canonSegs = splitPathSegments(canon)
  const lexAttIdx = findLastAttachmentsIndex(lexSegs)
  const canonAttIdx = findLastAttachmentsIndex(canonSegs)
  if (lexAttIdx < 0 || canonAttIdx < 0) return false
  for (const [c, segs, attIdx] of [[lex, lexSegs, lexAttIdx], [canon, canonSegs, canonAttIdx]]) {
    if (hasForbiddenAttachmentLexicalSyntax(c) || hitsNeverExemptSystemPath(c)) return false
    if (hasForbiddenAttachmentAncestor(segs, attIdx)) return false
    const tail = segs.slice(attIdx + 1)
    if (tail.length < 2) return false
    if (tail.some((s) => !s || s === '.' || s === '..')) return false
    const isDshV1 = tail[0].toLowerCase() === 'v1'
    if (requireDshV1 && !isDshV1) return false
    if (!isDshV1 && tail.length !== 2) return false
  }
  const ci = CASE_INSENSITIVE_FS || isWinDrivePath(lex)
  const lexSuffix = lexSegs.slice(lexAttIdx)
  const canonSuffix = canonSegs.slice(canonAttIdx)
  if (!segmentsEqual(lexSuffix, canonSuffix, ci)) return false
  if (hasForbiddenExistingFileType(lex) || hasForbiddenExistingFileType(canon)) return false
  // Ensure NO directory component from `attachments/` down to the leaf's parent is a symlink or non-directory.
  let curDir = dirnameAware(lex)
  for (let depth = 0; depth < lexSuffix.length - 1; depth++) {
    if (hasSymlinkOrNonDirInExistingLocalDir(curDir)) return false
    const parent = dirnameAware(curDir)
    if (parent === curDir) break
    curDir = parent
  }
  return true
}

/** Strict check for a DSH-managed staged attachment file (`$DSH_HOME/attachments/v1/.../<file>`). */
export function isSafeDshStagedAttachmentPath(rawFile) {
  return isSafeAttachmentFilePath(rawFile, { requireDshV1: true })
}

/**
 * Strictly verify whether `resolved` (`{ lexical, canonical }`) is a read-only file belonging to THIS session's
 * explicitly delivered attachment set (`allowedReadFiles` or flat direct child of `allowedReadDirs`).
 * Blocks writes, directory roots, subdirectories, `..` traversal, symlink leaves/dirs/escapes, hardlinks,
 * FIFOs/devices, UNC/NT/ADS/8.3 smuggling, cross-session siblings, and system secrets.
 */
export function isAllowedReadAttachmentPath(
  resolved,
  { mode = 'read', rawPath, allowedReadFiles, allowedReadDirs } = {},
) {
  if (mode !== 'read' || !resolved?.lexical || !resolved?.canonical) return false
  if (typeof rawPath === 'string') {
    const winRaw = process.platform === 'win32' || isWinDrivePath(rawPath.trim()) || isWinDriveRelativePath(rawPath.trim())
    if (winRaw && /[. ]$/.test(rawPath)) return false
    if (hasForbiddenAttachmentLexicalSyntax(rawPath.trim())) return false
  }
  if (hasForbiddenAttachmentLexicalSyntax(resolved.lexical) || hasForbiddenAttachmentLexicalSyntax(resolved.canonical)) {
    return false
  }
  if (hitsNeverExemptSystemPath(resolved.lexical) || hitsNeverExemptSystemPath(resolved.canonical)) return false
  if (hasForbiddenExistingFileType(resolved.lexical) || hasForbiddenExistingFileType(resolved.canonical)) return false

  const lexKey = normKey(resolved.lexical)
  const canonKey = normKey(resolved.canonical)

  if (allowedReadFiles) {
    for (const rawFile of allowedReadFiles) {
      if (!isSafeAttachmentFilePath(rawFile)) continue
      const allowedLex = resolveAbsPath(rawFile.trim())
      const allowedCanon = canonicalPath(allowedLex)
      const allowedLexKey = normKey(allowedLex)
      const allowedCanonKey = normKey(allowedCanon)
      if (canonKey !== allowedCanonKey) continue
      if ((lexKey === allowedLexKey || lexKey === allowedCanonKey) && isSafeAttachmentFilePath(resolved.lexical)) {
        return true
      }
    }
  }

  if (allowedReadDirs) {
    const canonParentKey = normKey(dirnameAware(resolved.canonical))
    const lexParentKey = normKey(dirnameAware(resolved.lexical))
    for (const rawDir of allowedReadDirs) {
      if (!isSafeSessionAttachmentDir(rawDir)) continue
      const allowedLexDir = resolveAbsPath(rawDir.trim())
      const allowedCanonDir = canonicalPath(allowedLexDir)
      const allowedLexDirKey = normKey(allowedLexDir)
      const allowedCanonDirKey = normKey(allowedCanonDir)
      // Enforce strict 1-level flat direct child file (blocks dir root, nested subdirs, and prefix collisions).
      const canonIsDirectChild = canonParentKey === allowedCanonDirKey && canonKey !== allowedCanonDirKey
      if (!canonIsDirectChild) continue
      const lexIsDirectChild =
        (lexParentKey === allowedLexDirKey && lexKey !== allowedLexDirKey)
        || (lexParentKey === allowedCanonDirKey && lexKey !== allowedCanonDirKey)
      if (lexIsDirectChild) return true
    }
  }

  return false
}

/**
 * Check whether `resolved` (`{ lexical, canonical }`) hits any host-sensitive credential directory,
 * AnywhereAI/DSH runtime state directory, sealed Vault path, Vault dotfile, or (for writes) shell profile.
 * When `mode === 'read'` and `resolved` matches THIS session's strictly scoped attachment allowlist
 * (`allowedReadFiles` / `allowedReadDirs`), exempts ONLY those read-only attachment files while keeping
 * `/proc`, Vault `sealed/`, `.anywhereai` credentials/state, `/var/lib/anywhereai/data`, and cross-session
 * attachments strictly forbidden.
 */
export function checkSensitiveHostPath(
  resolved,
  { mode = 'read', vaultRoot, homeDir = homedir(), env = process.env, rawPath, allowedReadFiles, allowedReadDirs } = {},
) {
  if (!resolved) return { ok: false, reason: '路径格式无效，已拒绝访问。' }
  if (
    typeof rawPath === 'string'
    && isWinDriveRelativePath(rawPath.trim())
    && (process.platform === 'win32' || isWinDrivePath(homeDir) || /[\\/]/.test(rawPath))
  ) {
    return { ok: false, reason: '禁止使用不明确的 Windows 盘符相对路径。' }
  }
  const candidateSet = new Set(resolved.lexical === resolved.canonical ? [resolved.canonical] : [resolved.lexical, resolved.canonical])
  for (const raw of [rawPath, resolved.lexical, resolved.canonical]) {
    if (typeof raw !== 'string') continue
    const winExtMatch = /^(?:[/\\]{2}[?.]|\\\?\?)[/\\]([A-Za-z]:[\\/].*)$/.exec(raw.trim())
    if (winExtMatch?.[1]) {
      const inner = resolveAbsPath(winExtMatch[1])
      candidateSet.add(inner)
      try { candidateSet.add(canonicalPath(inner)) } catch { /* ignore */ }
    }
  }
  const candidates = [...candidateSet]
  const anyWinLike =
    process.platform === 'win32'
    || (typeof vaultRoot === 'string' && isWinDrivePath(unwrapWinExtendedDrivePath(vaultRoot) ?? vaultRoot.trim()))
    || (typeof homeDir === 'string' && isWinDrivePath(unwrapWinExtendedDrivePath(homeDir) ?? homeDir.trim()))
    || (typeof rawPath === 'string' && (
      isWinDrivePath(rawPath.trimStart())
      || isWinDriveRelativePath(rawPath.trimStart())
      || Boolean(unwrapWinExtendedDrivePath(rawPath.trimStart()))
    ))
    || candidates.some((c) => isWinDrivePath(c) || isWinDriveRelativePath(c))

  // R15 P1-4, P1-5 & P2-2: Validate `rawPath` BEFORE `.trim()` strips trailing spaces, rejecting Windows UNC/NT-device
  // loopback paths, NTFS ADS (`::$DATA`, `:$I30:$INDEX_ALLOCATION`, `:.md`), trailing dots/spaces, and 8.3 short names.
  if (typeof rawPath === 'string') {
    const rawNoLead = rawPath.trimStart()
    const rawCheck = unwrapWinExtendedDrivePath(rawNoLead) ?? rawNoLead
    if (isDisallowedWindowsUncOrDevicePath(rawCheck, anyWinLike)) {
      return { ok: false, reason: '禁止访问 Windows UNC 或设备命名空间路径。' }
    }
    if (hasWindowsAdsColon(rawCheck, anyWinLike)) {
      return { ok: false, reason: '禁止访问 Windows NTFS 备用数据流（ADS）路径。' }
    }
    if ((anyWinLike || isWinDrivePath(rawCheck) || isWinDriveRelativePath(rawCheck)) && hasUnsafeDotOrTrailingSegment(rawCheck, anyWinLike, { allowParentDots: true })) {
      return { ok: false, reason: '禁止访问包含 Windows 尾部点/空格或非法段名的路径。' }
    }
    if (hasWindowsShortNameSegment(rawCheck, anyWinLike)) {
      return { ok: false, reason: '禁止通过 Windows 8.3 短名路径绕过敏感目录检查。' }
    }
  }

  for (const c of candidates) {
    const posixLike = c.replace(/\\/g, '/')
    if (PROC_SECRET_RE.test(posixLike)) {
      return { ok: false, reason: '禁止访问敏感系统进程路径。' }
    }
    if (isDisallowedWindowsUncOrDevicePath(c, anyWinLike)) {
      return { ok: false, reason: '禁止访问 Windows UNC 或设备命名空间路径。' }
    }
    if (hasWindowsAdsColon(c, anyWinLike)) {
      return { ok: false, reason: '禁止访问 Windows NTFS 备用数据流（ADS）路径。' }
    }
    // R14 P1-5: Block Windows trailing-dot/space segments (`AGENTS.md.`, `sealed.`, `system.`, `bots.`) which Win32
    // `CreateFileW` silently strips after path-guard checks!
    if ((anyWinLike || isWinDrivePath(c) || isWinDriveRelativePath(c)) && hasUnsafeDotOrTrailingSegment(c, anyWinLike)) {
      return { ok: false, reason: '禁止访问包含 Windows 尾部点/空格或非法段名的路径。' }
    }
    // R15 P2-2: Unconditionally reject Windows 8.3 short-name segments (`JOHNDO~1`, `ANYWHE~1`, `SEALED~1`) on
    // Windows-like paths even when `homeDir` or `vaultRoot` itself has spaces or >8-char folder names.
    if (hasWindowsShortNameSegment(c, anyWinLike)) {
      return { ok: false, reason: '禁止通过 Windows 8.3 短名路径绕过敏感目录检查。' }
    }
  }

  const exemptedSessionAttachmentRead =
    mode === 'read'
    && isAllowedReadAttachmentPath(resolved, { mode, rawPath, allowedReadFiles, allowedReadDirs })

  if (!exemptedSessionAttachmentRead) {
    const sysDenied = expandVariants(SENSITIVE_SYSTEM_PATHS)
    for (const c of candidates) {
      for (const root of sysDenied) {
        if (isPathWithin(c, root)) {
          return { ok: false, reason: '禁止访问宿主机敏感配置或凭据目录。' }
        }
      }
    }

    const homeRoots = expandVariants([
      homeDir,
      homedir(),
      ...(typeof env?.AA_USER_HOME === 'string' && env.AA_USER_HOME.trim() ? [env.AA_USER_HOME.trim()] : []),
    ])
    for (const h of homeRoots) {
      const hSegs = splitPathSegments(normKey(h))
      for (const c of candidates) {
        if ((process.platform === 'win32' || isWinDrivePath(c)) && isPathWithin(c, h)) {
          const cSegs = splitPathSegments(normKey(c))
          const rel = cSegs.slice(hSegs.length)
          if (rel.length > 0 && /~\d+(?:\.|$)/.test(rel[0])) {
            return { ok: false, reason: '禁止通过 Windows 8.3 短名路径绕过敏感目录检查。' }
          }
          if (rel.length > 1 && (rel[0] === '.config' || rel[0] === 'library' || rel[0] === '.gemini') && /~\d+(?:\.|$)/.test(rel[1])) {
            return { ok: false, reason: '禁止通过 Windows 8.3 短名路径绕过敏感目录检查。' }
          }
        }
      }
      for (const rel of SENSITIVE_HOME_REL_PATHS) {
        const deniedRoot = joinAware(h, rel)
        for (const c of candidates) {
          if (isPathWithin(c, deniedRoot)) {
            return { ok: false, reason: `禁止访问敏感凭据或运行态目录（${rel}）。` }
          }
        }
      }
      if (mode === 'write') {
        for (const rc of SENSITIVE_HOME_WRITE_FILES) {
          const deniedFile = joinAware(h, rc)
          for (const c of candidates) {
            if (isPathWithin(c, deniedFile)) {
              return { ok: false, reason: `禁止修改 Shell 启动配置（${rc}）。` }
            }
          }
        }
      }
    }

    // Runtime state directories from env (Chief home/node, DSH_HOME).
    const envRuntimeDirs = []
    if (typeof env?.DSH_HOME === 'string' && env.DSH_HOME.trim()) envRuntimeDirs.push(env.DSH_HOME.trim())
    if (typeof env?.AA_HOME === 'string' && env.AA_HOME.trim()) {
      envRuntimeDirs.push(joinAware(env.AA_HOME.trim(), 'node'))
      envRuntimeDirs.push(joinAware(env.AA_HOME.trim(), 'dsh'))
    }
    const runtimeDenied = expandVariants(envRuntimeDirs)
    for (const c of candidates) {
      for (const root of runtimeDenied) {
        if (isPathWithin(c, root)) {
          return { ok: false, reason: '禁止访问运行时凭据与状态目录。' }
        }
      }
    }
  }

  if (typeof vaultRoot === 'string' && vaultRoot.trim() !== '') {
    const unwrappedVaultRoot = unwrapWinExtendedDrivePath(vaultRoot) ?? vaultRoot.trim()
    const vaultRoots = expandVariants([unwrappedVaultRoot])
    for (const c of candidates) {
      for (const vr of vaultRoots) {
        if (!isPathWithin(c, vr)) continue
        // R14 P1-5: Block Windows 8.3 short names (`SEALED~1`, `BOTS~1`, `SYSTEM~1`) inside Vault!
        if (hasWindowsShortNameSegment(c)) {
          return { ok: false, reason: '禁止通过 Windows 8.3 短名路径访问 Vault 目录。' }
        }
        const rel = isWinDrivePath(vr) ? win32.relative(normKey(vr), normKey(c)) : relative(normKey(vr), normKey(c))
        if (!rel) continue
        const parts = rel.split(/[\\/]+/).filter(Boolean)
        if (foldCase(parts[0]) === 'sealed') {
          return { ok: false, reason: '禁止访问密封目录（sealed/）内的私密文档。' }
        }
        if (parts.some((seg) => foldCase(seg).startsWith('.anywhereai-'))) {
          return { ok: false, reason: '禁止访问 Vault 内部状态文件。' }
        }
      }
    }
  }

  return { ok: true }
}

/** Return the Vault-relative POSIX path (preserving extension, `""` if equal to vaultRoot) or `null` if outside `vaultRoot`. */
export function vaultRelativePosix(resolved, vaultRoot) {
  if (!resolved || typeof vaultRoot !== 'string' || vaultRoot.trim() === '') return null
  const unwrappedVault = unwrapWinExtendedDrivePath(vaultRoot) ?? vaultRoot.trim()
  const realVault = canonicalPath(unwrappedVault)
  if (!isPathWithin(resolved.canonical, realVault)) return null
  if (isWinDrivePath(realVault)) {
    const rel = win32.relative(realVault, resolved.canonical)
    if (rel === '') return ''
    if (rel.startsWith('..') || win32.isAbsolute(rel)) return null
    return rel.replace(/\\/g, '/')
  }
  const rel = relative(realVault, resolved.canonical)
  if (rel === '') return ''
  if (rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.split(sep).join('/')
}

/** Normalize a Vault-relative file path to its logical doc path (stripping trailing `.md` except `AGENTS.md`). */
export function normalizeVaultDocPath(relPosix) {
  if (typeof relPosix !== 'string' || relPosix === '') return null
  const clean = relPosix.replace(/^\/+|\/+$/g, '')
  if (clean === '') return null
  const foldedClean = foldCase(clean)
  if (foldedClean === 'agents.md' || foldedClean.endsWith('/agents.md')) return clean
  if (/\.html?$/i.test(clean)) return clean
  return clean.replace(/\.md$/i, '')
}

function isProtectedVaultDoc(docPath) {
  const lower = foldCase(docPath)
  const parts = lower.split('/')
  if (parts[0] === 'sealed' || parts[0] === 'system') return true
  if (parts.some((p) => p === 'agents.md' || p === 'agents' || p === '_module' || p.startsWith('.anywhereai-'))) return true
  return false
}

function isBotOwnScope(docPath, botId) {
  if (typeof botId !== 'string' || botId.trim() === '') return false
  const id = foldCase(botId.trim())
  const lower = foldCase(docPath)
  return lower === `bots/${id}` || lower.startsWith(`bots/${id}/`)
}

/** Directory/search read tools that recursively traverse a directory or match path globs. */
export const DIRECTORY_SEARCH_READ_TOOLS = new Set([
  'grep', 'glob', 'ls', 'list', 'find', 'search', 'list_dir', 'find_by_name', 'grep_search',
])

const PATH_GLOB_PATTERN_TOOLS = new Set(['glob', 'find', 'find_by_name', 'ls', 'list', 'list_dir'])

/**
 * True iff `resolved` equals `vaultRoot` OR is a strict ancestor of `vaultRoot` (e.g. `/tmp` or `/` when
 * `vaultRoot = '/tmp/vault'`). Checks BOTH lexical and canonical forms of `vaultRoot` (defeating symlinked
 * Vault roots) against both lexical and canonical forms of `resolved`.
 */
export function isVaultAncestorOrRoot(resolved, vaultRoot) {
  if (!resolved || !vaultRoot) return false
  const unwrappedVault = unwrapWinExtendedDrivePath(vaultRoot) ?? vaultRoot
  const vrLex = resolveAbsPath(unwrappedVault)
  const vrCanon = canonicalPath(vrLex)
  return (
    isPathWithin(vrCanon, resolved.canonical)
    || isPathWithin(vrCanon, resolved.lexical)
    || isPathWithin(vrLex, resolved.canonical)
    || isPathWithin(vrLex, resolved.lexical)
  )
}

/**
 * Validate whether a bot role is allowed to read a Vault-relative path.
 * Mirrors `isBotVaultPathReadable` in `server/core/src/bots/policy.ts`.
 * Chief may read any non-sealed Vault document; every non-Chief role is blocked from
 * reading `bots/chief/**`, sibling `bots/<other>/**`, listing/searching bare `bots/`,
 * or running recursive directory/search tools at bare Vault root (which would traverse `bots/` & `sealed/`).
 */
export function validateBotVaultReadScope({ relPosix, role, botId = null, isDirectorySearch = false }) {
  if (typeof relPosix !== 'string') {
    return { ok: false, reason: '目标文档路径无效。' }
  }
  if (relPosix === '') {
    if (isDirectorySearch) {
      return {
        ok: false,
        reason: '禁止在 Vault 根目录直接执行递归目录检索（请指定具体子目录如 projects/、notes/、journal/ 或自身 bots/<self>/ 目录，避免越过 bots/ 与 sealed/ 隔离边界）。',
      }
    }
    return { ok: true }
  }
  const parts = relPosix.split('/').filter(Boolean)
  if (parts.some((p) => p === '.' || p === '..' || foldCase(p).startsWith('.anywhereai-'))) {
    return { ok: false, reason: '禁止读取 Vault 内部状态文件或非法路径。' }
  }
  const logical = normalizeVaultDocPath(relPosix)
  if (!logical) return { ok: false, reason: '目标文档路径无效。' }
  const lower = foldCase(logical)

  if (lower === 'sealed' || lower.startsWith('sealed/')) {
    return { ok: false, reason: '禁止访问密封目录（sealed/）内的私密文档。' }
  }

  if (role === 'chief') {
    return { ok: true, docPath: logical }
  }

  if (lower === 'bots' || lower.startsWith('bots/')) {
    if (lower === 'bots/org' || lower === 'bots/agents' || lower === 'bots/agents.md') {
      return { ok: true, docPath: logical }
    }
    if (isBotOwnScope(logical, botId)) {
      return { ok: true, docPath: logical }
    }
    return {
      ok: false,
      reason: `Bot 仅允许读取共享组织文档（bots/org、bots/AGENTS.md）与自身档案目录，禁止读取跨 Bot 私有记忆或档案（${logical}）。`,
    }
  }

  return { ok: true, docPath: logical }
}

/**
 * Validate whether a bot role is allowed to write a Vault-relative path.
 * Mirrors `checkWriterPathPolicy` in `server/core/src/docs/paths.ts`.
 */
export function validateBotVaultWriteScope({ relPosix, role, botId = null, docPath = null, configDocPath = null }) {
  if (typeof relPosix !== 'string' || relPosix === '') {
    return { ok: false, reason: '不能直接写入 Vault 根目录本身。' }
  }
  const parts = relPosix.split('/').filter(Boolean)
  if (parts.some((p) => p === '.' || p === '..' || foldCase(p).startsWith('.anywhereai-'))) {
    return { ok: false, reason: '禁止写入 Vault 内部状态文件或非法路径。' }
  }
  const logical = normalizeVaultDocPath(relPosix)
  if (!logical) return { ok: false, reason: '目标文档路径无效。' }
  const lower = foldCase(logical)

  if (isProtectedVaultDoc(logical)) {
    return { ok: false, reason: `禁止修改受保护文档路径（${logical}）。` }
  }

  if (role === 'chief') {
    return { ok: true, docPath: logical }
  }

  if (lower === 'bots/org') {
    return { ok: false, reason: '组织关系文件 bots/org 仅允许总管与人类修改。' }
  }

  if (role === 'monitor') {
    return { ok: false, reason: '信息源Bot 为只读角色，禁止修改任何 Vault 文档。' }
  }

  if (role === 'reporter') {
    if (!/\.md$/i.test(relPosix)) {
      return { ok: false, reason: '简报Bot 仅允许写入 Markdown (.md) 文档。' }
    }
    if (lower === 'journal' || lower.startsWith('journal/') || isBotOwnScope(logical, botId)) {
      return { ok: true, docPath: logical }
    }
    return { ok: false, reason: `简报Bot 仅允许写入 journal/ 及自身档案目录，禁止修改 ${logical}。` }
  }

  if (role === 'project_bot') {
    const allowedDoc = typeof docPath === 'string' && docPath.trim() !== '' ? foldCase(docPath.trim()) : null
    const allowedCfg = typeof configDocPath === 'string' && configDocPath.trim() !== '' ? foldCase(configDocPath.trim()) : null
    if (allowedDoc && (lower === allowedDoc || lower.startsWith(`${allowedDoc}/`))) {
      return { ok: true, docPath: logical }
    }
    if (allowedCfg && lower === allowedCfg) {
      return { ok: true, docPath: logical }
    }
    if (isBotOwnScope(logical, botId)) {
      return { ok: true, docPath: logical }
    }
    return { ok: false, reason: `项目管家仅允许修改所绑定项目文档树与自身档案目录，禁止修改 ${logical}。` }
  }

  if (role === 'custom_bot') {
    if (isBotOwnScope(logical, botId)) {
      return { ok: true, docPath: logical }
    }
    return { ok: false, reason: `Bot 仅允许修改自身档案目录（bots/${botId || '<self>'}/），禁止修改 ${logical}。` }
  }

  return { ok: false, reason: `未知写入角色，禁止修改 ${logical}。` }
}

function preserveWinTrailingSpaceTrim(rawVal) {
  if (typeof rawVal !== 'string') return ''
  const trimmed = rawVal.trim()
  if (trimmed === '') return ''
  const winLike =
    process.platform === 'win32'
    || isWinDrivePath(trimmed)
    || isWinDriveRelativePath(trimmed)
    || Boolean(unwrapWinExtendedDrivePath(trimmed))
    || hasUncPrefix(trimmed)
  return winLike ? rawVal.trimStart() : trimmed
}

function extractApplyPatchPaths(patchText) {
  const out = []
  const re = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+?)\r?$|^\*\*\*\s+Move to:\s*(.+?)\r?$/gm
  let m
  while ((m = re.exec(patchText)) !== null) {
    const p = preserveWinTrailingSpaceTrim(m[1] ?? m[2] ?? '')
    if (p !== '') out.push(p)
  }
  return out
}

const COMMON_FILE_PATH_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'targetFile', 'filename', 'file', 'TargetFile', 'Path']
const READ_EXTRA_PATH_KEYS = ['dir', 'directory', 'root', 'cwd', 'searchPath', 'search_path', 'SearchPath', 'SearchDirectory']

function escapeGlobLiteralRe(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const NON_DOT_POSIX_CLASSES = new Set([
  'alpha', 'alnum', 'digit', 'xdigit', 'lower', 'upper', 'space', 'blank', 'cntrl', 'word',
])
const KNOWN_POSIX_CLASSES = new Set([
  ...NON_DOT_POSIX_CLASSES, 'punct', 'graph', 'print', 'ascii',
])

/**
 * Scan from an opening `[` at `openIdx` to its matching closing `]`, honoring leading `!`/`^`, leading literal `]`,
 * and standard POSIX `[:...:]` classes. Returns `-1` (fail-closed) on unclosed `[`, `[^]`/`[!]` early-close
 * ambiguity, unknown/negated POSIX classes (`[:foo:]`/`[:^alpha:]`), POSIX classes mixed with delimiter/dot chars
 * (`[[:alpha:]|..|x]`, `[[:foo:].]`), collation/equivalence `[[.`/`[[=`, or POSIX `\]` / `\[` ambiguity.
 */
function scanGlobCharClassEnd(str, openIdx, isWinLike) {
  let j = openIdx + 1
  if (j < str.length && (str[j] === '!' || str[j] === '^')) {
    // Fail-closed on `[^]` and `[!]`: literal-`^`/`!` engines (fnmatch / picomatch) close immediately at `]`,
    // whereas negating engines treat `]` as a literal member.
    if (str[j + 1] === ']') return -1
    j++
  }
  if (j < str.length && str[j] === ']') j++
  let esc = false
  let hasPosix = false
  let hasExtraOpenBracket = false
  let hasColon = false
  while (j < str.length) {
    const cj = str[j]
    if (!isWinLike && esc) {
      // Fail-closed where escape-`\` (bash/zsh) and literal-`\` (`globset`/fnmatch) disagree on class close or POSIX `[:`/`[.`/`[=`.
      if (cj === ']' || (cj === '[' && (str[j + 1] === ':' || str[j + 1] === '.' || str[j + 1] === '='))) return -1
      if (cj === '[') hasExtraOpenBracket = true
      if (cj === ':') hasColon = true
      esc = false
      j++
      continue
    }
    if (!isWinLike && cj === '\\') { esc = true; j++; continue }
    if (cj === '[' && str[j + 1] === ':') {
      const endPosix = str.indexOf(':]', j + 2)
      // R13 P1-1: POSIX character class names are strictly lowercase; uppercase (`[:ALPHA:]`) closes early in bash/picomatch.
      if (endPosix === -1 || !KNOWN_POSIX_CLASSES.has(str.slice(j + 2, endPosix))) return -1
      hasPosix = true
      j = endPosix + 2
      continue
    }
    if (cj === '[' && (str[j + 1] === '.' || str[j + 1] === '=')) return -1
    if (cj === '[') hasExtraOpenBracket = true
    if (cj === ':') hasColon = true
    if (cj === ']') {
      // R13 P1-1: Fail-closed if a POSIX class is combined with a second `[`, wildcard, backslash, or delimiter/dot
      // (`[+-0[:alpha:][+-0]`, `[[:alpha:]|..|x]`, `[[:alpha:].]`): non-POSIX engines close at `:]`!
      if (hasPosix && (hasExtraOpenBracket || /[|(){},.*?\\]/.test(str.slice(openIdx + 1, j)))) return -1
      // R15 P1-3: `picomatch` 4 tests `inner.includes('[') && inner.includes(':')` and slices from `indexOf('[') + 2`
      // even when `[` is NOT adjacent to `:` (`[:0-[xpunct:x]`). Fail closed on any extra `[` + `:` in a bracket class!
      if (hasExtraOpenBracket && hasColon) return -1
      return j
    }
    j++
  }
  return -1
}

/**
 * True iff an unescaped top-level `|` (paren-depth 0, outside `[...]`) occurs in a pattern containing `/`,
 * or `[...]`/`(...)` is malformed around `|` (defeats `picomatch` 4 cross-segment alternation `a|/tmp/vault/sealed/**`).
 */
function hasTopLevelPipeAcrossSlash(normSep, isWinLike) {
  if (!normSep.includes('/') || !normSep.includes('|')) return false
  let pDepth = 0
  let escaped = false
  for (let i = 0; i < normSep.length; i++) {
    const ch = normSep[i]
    if (!isWinLike && escaped) { escaped = false; continue }
    if (!isWinLike && ch === '\\') { escaped = true; continue }
    if (ch === '[') {
      const end = scanGlobCharClassEnd(normSep, i, isWinLike)
      if (end === -1) return true
      i = end
      continue
    }
    if (ch === '(') { pDepth++; continue }
    if (ch === ')') {
      pDepth--
      if (pDepth < 0) return true
      continue
    }
    if (ch === '|' && pDepth === 0) return true
  }
  return pDepth !== 0
}

/**
 * True iff `/` occurs inside any `{...}` brace group (including nested braces) or braces are unbalanced around `/`.
 * Runs BOTH a raw brace-first pass (bash/zsh) AND a bracket-aware pass skipping `[...]` via `scanGlobCharClassEnd`
 * (Rust `globset`/`ripgrep`), failing closed if either sees `/` inside braces, unbalanced braces, or malformed `[...]`.
 */
function hasBraceDepthSlash(normSep, isWinLike) {
  const checkPass = (bracketAware) => {
    let depth = 0
    let escaped = false
    for (let i = 0; i < normSep.length; i++) {
      const ch = normSep[i]
      if (!isWinLike && escaped) { escaped = false; continue }
      if (!isWinLike && ch === '\\') { escaped = true; continue }
      if (bracketAware && ch === '[') {
        const end = scanGlobCharClassEnd(normSep, i, isWinLike)
        if (end === -1) return true
        i = end
        continue
      }
      if (ch === '{') { depth++; continue }
      if (ch === '}') {
        depth--
        if (depth < 0) return true
        continue
      }
      if (ch === '/' && depth > 0) return true
    }
    return depth !== 0 && normSep.includes('/')
  }
  return checkPass(false) || checkPass(true)
}

/**
 * Expand `{a,b}` and char-range `{!..~}` brace groups in a single path segment (fail-closed `null` on unbalanced,
 * > maxBranches, malformed `[...]`, or `{`/`}` interleaved inside `[...]` where brace-first and bracket-first engines diverge).
 */
function expandSegmentBraces(seg, isWinLike, maxBranches = 64) {
  let depth = 0
  let start = -1
  let end = -1
  const commas = []
  let escaped = false
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]
    if (!isWinLike && escaped) { escaped = false; continue }
    if (!isWinLike && ch === '\\') { escaped = true; continue }
    if (ch === '[') {
      const clsEnd = scanGlobCharClassEnd(seg, i, isWinLike)
      if (clsEnd === -1) return null
      // Fail-closed if `{`/`}` appears inside `[...]` OR `,` appears inside `[...]` while brace `depth > 0`
      // (defeats brace-first vs bracket-first splits like `[,-{][a,-}]` and `{[a,..,b]}`).
      const clsInner = seg.slice(i + 1, clsEnd)
      if (clsInner.includes('{') || clsInner.includes('}') || (depth > 0 && clsInner.includes(','))) return null
      i = clsEnd
      continue
    }
    if (ch === '{') {
      if (depth === 0 && start === -1) start = i
      depth++
    } else if (ch === '}') {
      depth--
      if (depth < 0) return null
      if (depth === 0 && start !== -1 && end === -1) end = i
    } else if (ch === ',' && depth === 1 && end === -1) {
      commas.push(i)
    }
  }
  if (depth !== 0) return null
  if (start === -1) return [seg]

  const prefix = seg.slice(0, start)
  const inner = seg.slice(start + 1, end)
  const suffix = seg.slice(end + 1)
  // R13 P1-3: Default `picomatch` 4 compiles `{...}+` as a 1+ regex repetition (`{.,a}+` -> matches `'..'`).
  if (suffix.startsWith('+')) return null

  // R31 P1-2: Under `picomatch` 4 `{ nobrace: true }` (`tinyglobby` `braceExpansion: false`, `micromatch`, `fast-glob`),
  // `{n}` / `{m,n}` / `{m,}` compile directly into live JS RegExp quantifiers (`.{2}`, `[.]{2,3}`, `a{0}..`, `a{0,1}/etc/shadow`, `..{1,2}`).
  // Fail closed when `min === 0` or `max >= 2` after a group/bracket/brace atom, and conservatively include 1-rep & 2-rep branches
  // so legitimate numeric lists (`report_{1,2}.md`) stay allowed while `..{1,2}` / `.{2}` / `~{1,2}` / `C:{1,2}` are caught!
  const quantExtraBranches = []
  const quantMatch = /^(\d+)(?:,(\d*))?$/.exec(inner)
  if (quantMatch) {
    const qMin = Number(quantMatch[1])
    const qMax = quantMatch[2] === undefined ? qMin : (quantMatch[2] === '' ? Infinity : Number(quantMatch[2]))
    if (qMax < qMin || qMin === 0) return null
    if (qMax >= 2) {
      if (prefix.length > 0 && /[)\]}"]$/.test(prefix)) return null
      if (prefix.length > 0) quantExtraBranches.push(`${prefix}${prefix[prefix.length - 1]}${suffix}`)
    }
    if (qMin <= 1 && qMax >= 1) {
      quantExtraBranches.push(`${prefix}${suffix}`)
    }
  }

  // Check char-sequence expansion strictly limited to safe single-class alphanumeric ranges.
  // R16 P1-4a: Stepped letter ranges (`{a..z..1}`, `{A..Z..1}`) sort to `[1-a-z]`/`[1-A-Z]` in `picomatch` 4,
  // synthesizing `:` (58) and `\` (92)! Permit `..step` ONLY on digits `0..9`.
  let alts = null
  const seqMatch = /^(?:[0-9]\.\.[0-9](?:\.\.[1-9]\d*)?|[a-z]\.\.[a-z]|[A-Z]\.\.[A-Z])$/.exec(inner)
  if (seqMatch) {
    alts = [inner[0], inner[3]]
  } else if ((isWinLike ? inner : inner.replace(/\\+\./g, '.')).includes('..')) {
    // R14 P1-4 + R15 P1-3: Default `picomatch` 4 generalized `brace.dots` converts ANY `{...}` containing `..`
    // (including backslash-escaped dots) into a `[...]` range. Fail closed!
    return null
  } else if (commas.length > 0) {
    alts = []
    let prev = start + 1
    for (const cIdx of commas) {
      alts.push(seg.slice(prev, cIdx))
      prev = cIdx + 1
    }
    alts.push(seg.slice(prev, end))
  }

  const appendQuantExtras = (list) => {
    for (const qb of quantExtraBranches) {
      const remaining = maxBranches - list.length
      if (remaining <= 0) return false
      const expanded = expandSegmentBraces(qb, isWinLike, remaining)
      if (!expanded) return false
      for (const item of expanded) {
        if (!list.includes(item)) {
          list.push(item)
          if (list.length > maxBranches) return false
        }
      }
    }
    return true
  }

  if (!alts) {
    // Single-element / empty / nested non-comma braces (`{..}`, `.{.}`, `..{}`, `{.{.,x}}`) are valid
    // alternations in Rust `globset` / `ripgrep`. Conservatively expand BOTH unwrapped and literal forms!
    const unwrapped = expandSegmentBraces(`${prefix}${inner}${suffix}`, isWinLike, maxBranches)
    if (!unwrapped) return null
    const remaining = maxBranches - unwrapped.length
    if (remaining <= 0) return null
    const tail = expandSegmentBraces(suffix, isWinLike, remaining)
    if (!tail) return null
    const combined = [...unwrapped]
    for (const t of tail) {
      const lit = `${prefix}{${inner}}${t}`
      if (!combined.includes(lit)) {
        combined.push(lit)
        if (combined.length > maxBranches) return null
      }
    }
    if (!appendQuantExtras(combined)) return null
    return combined
  }

  const out = []
  for (const alt of alts) {
    const expanded = expandSegmentBraces(`${prefix}${alt}${suffix}`, isWinLike, maxBranches - out.length)
    if (!expanded) return null
    for (const item of expanded) {
      out.push(item)
      if (out.length > maxBranches) return null
    }
  }
  if (!appendQuantExtras(out)) return null
  // R11 P1-3: Under negated `!(...)`, engines like `bash +B -O extglob` / `ksh` / `fnmatch(FNM_EXTMATCH)` do NOT
  // brace-expand `{.,.}` / `{..,..}` inside `!(...)`. Conservatively also retain literal `{inner}` branches!
  if (seg.includes('!(')) {
    const remaining = maxBranches - out.length
    if (remaining <= 0) return null
    const tail = expandSegmentBraces(suffix, isWinLike, remaining)
    if (!tail) return null
    for (const t of tail) {
      const lit = `${prefix}{${inner}}${t}`
      if (!out.includes(lit)) {
        out.push(lit)
        if (out.length > maxBranches) return null
      }
    }
  }
  return out
}

/**
 * R31 P1-1, R32 P1-1..P1-2 & R33 P1-1..P1-2: Detect `picomatch` 4.0.7's two token-replay bugs:
 * 1. `state.backtrack = true` rebuild (`lib/parse.js:512, 1008, 1318`): any `.` with `(braces + parens) === 0`
 *    after `prevType === 'text'` drops `\` from `\\.` into raw regex `.` when any backtrack trigger fires.
 * 2. Non-comma, non-dots brace replay (`lib/parse.js:925–934`): `state.output += (t.output || t.value)` exposes
 *    BOTH empty-output extglob/star prefixes (`?(`, `*(`, `+(`, `!(`, `@(`, `**` -> live regex quantifiers
 *    in `({x|.*(a)|y})/sealed/**`, `{x|a?(b)sealed|y}`) AND `text`-merged `.` (`[)]{a|.tmp.vault.sealed.secret.md|b}`)
 *    WITHOUT setting `state.backtrack = true`!
 * Evaluates all 4 `(nobrace, nobracket)` combinations mirroring `parse.js` `stack` + `braces` + `parens` transitions.
 */
function scanPmBacktrackTextDot(input, nobrace, nobracket) {
  let prevType = 'bos'
  let braces = 0
  let parens = 0
  const stack = []
  const braceStack = []
  let hasBacktrack = /\*{3,}|[+*]\(/.test(input) || (!nobracket && /\[:[A-Za-z]+:\]/.test(input))
  let hasMergedDot = false
  const flagOpenBracesEmpty = () => {
    for (const f of braceStack) f.hasEmptyOutputToken = true
  }
  const flagOpenBracesDot = () => {
    for (const f of braceStack) f.hasMergedDot = true
  }
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === '\0') continue
    if (ch === '\\') {
      const next = input[i + 1]
      if (next === '/' || next === '.' || next === ';') continue
      if (!next) { prevType = 'text'; continue }
      let j = i + 1
      while (j < input.length && input[j] === '\\') j++
      if (j - (i + 1) > 2) i = j - 1
      if (i + 1 < input.length) i++
      prevType = 'text'
      continue
    }
    if (ch === '[') {
      if (nobracket) {
        prevType = 'bracket'
      } else {
        const clsEnd = scanGlobCharClassEnd(input, i, false)
        if (clsEnd !== -1) {
          i = clsEnd
          prevType = 'bracket'
        } else {
          prevType = 'text'
        }
      }
      continue
    }
    if (ch === ']') { prevType = 'text'; continue }
    if (ch === '(') { parens++; stack.push('parens'); prevType = 'paren'; continue }
    if (ch === ')') { parens--; stack.pop(); prevType = 'paren'; continue }
    if (ch === '{') {
      if (nobrace) {
        prevType = 'text'
      } else {
        braces++
        stack.push('braces')
        braceStack.push({ hasComma: false, hasDots: false, hasMergedDot: false, hasEmptyOutputToken: false })
        prevType = 'brace'
      }
      continue
    }
    if (ch === '}') {
      if (!nobrace && braceStack.length > 0) {
        const frame = braceStack.pop()
        braces--
        stack.pop()
        if (!frame.hasComma && !frame.hasDots && (frame.hasMergedDot || frame.hasEmptyOutputToken)) {
          return true
        }
        prevType = 'brace'
      } else {
        prevType = 'text'
      }
      continue
    }
    if (ch === ',') {
      if (!nobrace && braceStack.length > 0 && stack[stack.length - 1] === 'braces') {
        braceStack[braceStack.length - 1].hasComma = true
      }
      prevType = 'comma'
      continue
    }
    if (ch === '/') { prevType = 'slash'; continue }
    if (ch === '.') {
      if (!nobrace && braceStack.length > 0 && prevType === 'dot') {
        braceStack[braceStack.length - 1].hasDots = true
        hasBacktrack = true
        prevType = 'dots'
        continue
      }
      if ((braces + parens) === 0 && prevType !== 'bos' && prevType !== 'slash') {
        if (prevType === 'text') {
          hasMergedDot = true
          flagOpenBracesDot()
        }
        prevType = 'text'
        continue
      }
      prevType = 'dot'
      continue
    }
    if (ch === '?') {
      if (input[i + 1] === '(' && input[i + 2] !== '?') {
        flagOpenBracesEmpty()
        prevType = 'other'
        continue
      }
      prevType = prevType === 'paren' ? 'text' : 'qmark'
      continue
    }
    if (ch === '+') {
      if (input[i + 1] === '(' && input[i + 2] !== '?') {
        flagOpenBracesEmpty()
        prevType = 'other'
        continue
      }
      prevType = 'plus'
      continue
    }
    if (ch === '@') {
      if (input[i + 1] === '(' && input[i + 2] !== '?') {
        flagOpenBracesEmpty()
        prevType = 'at'
      } else {
        prevType = 'text'
      }
      continue
    }
    if (ch === '*') {
      if (input[i + 1] === '(' && input[i + 2] !== '?') {
        flagOpenBracesEmpty()
        prevType = 'other'
        continue
      }
      if (input[i + 1] === '*') flagOpenBracesEmpty()
      prevType = 'star'
      continue
    }
    if (ch === '!') {
      if (input[i + 1] === '(') {
        flagOpenBracesEmpty()
        prevType = 'other'
        continue
      }
      if (i === 0) { prevType = 'bos'; continue }
      prevType = 'text'
      continue
    }
    prevType = 'text'
  }
  return hasBacktrack && hasMergedDot
}

function hasPmBacktrackTextDot(input) {
  return (
    scanPmBacktrackTextDot(input, false, false)
    || scanPmBacktrackTextDot(input, true, false)
    || scanPmBacktrackTextDot(input, false, true)
    || scanPmBacktrackTextDot(input, true, true)
  )
}

const LETTER_POSIX_CLASSES = new Set([
  'alpha', 'alnum', 'upper', 'lower', 'xdigit', 'graph', 'print', 'ascii', 'word',
])

function evalGlobCharClassSingle(body, backslashEscapes, leadNegates, kind = 'dot') {
  const targetCode = kind === 'dot' ? 46 : (kind === 'tilde' ? 126 : (kind === 'colon' ? 58 : -1))
  let k = 0
  let negated = false
  if (k < body.length && leadNegates && (body[k] === '!' || body[k] === '^')) {
    negated = true
    k++
  }
  const readAtom = (idx) => {
    if (idx >= body.length) return null
    if (body[idx] === '[' && body[idx + 1] === ':') {
      const endPosix = body.indexOf(':]', idx + 2)
      if (endPosix === -1 || !KNOWN_POSIX_CLASSES.has(body.slice(idx + 2, endPosix))) return null
      return { kind: 'posix', cls: body.slice(idx + 2, endPosix), next: endPosix + 2 }
    }
    if (body[idx] === '[' && (body[idx + 1] === '.' || body[idx + 1] === '=')) {
      return null // fail-closed on POSIX collation/equivalence classes `[[.a.]]` / `[[=a=]]`
    }
    if (backslashEscapes && body[idx] === '\\') {
      if (idx + 1 >= body.length) return null
      // R14 P1-1: Default `picomatch` 4 passes JS-RegExp backslash escapes (`\W`, `\D`, `\S`, `\x2e`, `\u002e`, `\56`) verbatim into `new RegExp(...)`!
      if (/[A-Za-z0-9]/.test(body[idx + 1])) return null
      return { kind: 'char', code: body.charCodeAt(idx + 1), escaped: true, next: idx + 2 }
    }
    return { kind: 'char', code: body.charCodeAt(idx), escaped: false, next: idx + 1 }
  }
  let posMay = false
  let posMust = false
  let hasPosix = false
  while (k < body.length) {
    const a = readAtom(k)
    if (!a) return null
    if (a.kind === 'posix') {
      hasPosix = true
      if (a.next < body.length && body[a.next] === '-' && a.next + 1 < body.length) return null
      const cls = a.cls.toLowerCase()
      if (kind === 'letter') {
        if (LETTER_POSIX_CLASSES.has(cls)) posMay = true
      } else if (!NON_DOT_POSIX_CLASSES.has(cls)) {
        // `punct`/`graph`/`print`/`ascii`: may match `.`/`~`/`:` in POSIX engines (`posMay = true`), never guaranteed everywhere.
        posMay = true
      }
      k = a.next
      continue
    }
    if (a.next < body.length && body[a.next] === '-' && a.next + 1 < body.length) {
      const b = readAtom(a.next + 1)
      if (!b || b.kind !== 'char') return null
      if (a.code > b.code) return null // inverted range -> fail-closed
      if (kind === 'letter') {
        if ((a.code <= 90 && b.code >= 65) || (a.code <= 122 && b.code >= 97)) {
          posMay = true
          if (!a.escaped && !b.escaped && a.code <= 65 && b.code >= 122) posMust = true
        }
      } else if (a.code <= targetCode && targetCode <= b.code) {
        posMay = true
        if (!a.escaped && !b.escaped) posMust = true
      }
      k = b.next
      continue
    }
    if (kind === 'letter') {
      if ((a.code >= 65 && a.code <= 90) || (a.code >= 97 && a.code <= 122)) posMay = true
    } else if (a.code === targetCode) {
      posMay = true
      if (!a.escaped) posMust = true
    }
    k = a.next
  }
  const res = negated
    ? { mayMatch: !posMust, mustMatch: !posMay }
    : { mayMatch: posMay, mustMatch: posMust }
  // Never trust a POSIX `[:...:]` class to guarantee matching across non-POSIX engines (Node `matchesGlob`, `minimatch` 10, `picomatch` 4).
  return hasPosix ? { mayMatch: res.mayMatch, mustMatch: false } : res
}

/**
 * Pure-JS glob character-class evaluator — NEVER interpolates glob `[...]` body into `new RegExp(...)`.
 * Combines sound interval unions across:
 *   - escape-`\` (bash/zsh) vs literal-`\` (`globset`/ripgrep/Python fnmatch) when `!isWinLike && body.includes('\\')`
 *   - negated vs literal leading `^`/`!` (bash/zsh/globset vs fnmatch/Python/Go/`picomatch`) when `body` starts with `^` or `!`
 */
function evalGlobCharClass(body, isWinLike, kind = 'dot') {
  const escModes = (!isWinLike && body.includes('\\')) ? [true, false] : [false]
  const leadModes = (body.startsWith('^') || body.startsWith('!')) ? [true, false] : [true]
  let mayMatch = false
  let mustMatch = true
  for (const escMode of escModes) {
    for (const leadMode of leadModes) {
      const r = evalGlobCharClassSingle(body, escMode, leadMode, kind)
      if (!r) return null
      mayMatch = mayMatch || r.mayMatch
      mustMatch = mustMatch && r.mustMatch
    }
  }
  return { mayMatch, mustMatch }
}

/**
 * R16 P1-3: True iff a `[...]` character class can synthesize a path separator (`/` ASCII 47 or `\` ASCII 92)
 * via positive char/range/POSIX class (`[.-0]`, `[+-0]`, `[!-0]`, `[Z-a]`, `[\\]`, `[[:punct:]]`/`graph`/`print`/`ascii`)
 * OR via a negated POSIX class (`[^[:alpha:]]`, `[^[:word:]]`, `[![:alnum:]]`, where `picomatch` 4 skips excluding `/`).
 * Non-POSIX negated classes without explicit `/` or `\` (`[^0-9]`, `[!0-9]`, `[^a-z]`) return `false`.
 */
function evalGlobCharClassCanSynthesizeSepSingle(body, backslashEscapes, leadNegates) {
  let k = 0
  let negated = false
  if (k < body.length && leadNegates && (body[k] === '!' || body[k] === '^')) {
    negated = true
    k++
  }
  const readAtom = (idx) => {
    if (idx >= body.length) return null
    if (body[idx] === '[' && body[idx + 1] === ':') {
      const endPosix = body.indexOf(':]', idx + 2)
      if (endPosix === -1 || !KNOWN_POSIX_CLASSES.has(body.slice(idx + 2, endPosix))) return null
      return { kind: 'posix', cls: body.slice(idx + 2, endPosix), next: endPosix + 2 }
    }
    if (body[idx] === '[' && (body[idx + 1] === '.' || body[idx + 1] === '=')) return null
    if (backslashEscapes && body[idx] === '\\') {
      if (idx + 1 >= body.length || /[A-Za-z0-9]/.test(body[idx + 1])) return null
      return { kind: 'char', code: body.charCodeAt(idx + 1), next: idx + 2 }
    }
    return { kind: 'char', code: body.charCodeAt(idx), next: idx + 1 }
  }
  let posMaySep = false
  let hasPosix = false
  while (k < body.length) {
    const a = readAtom(k)
    if (!a) return true
    if (a.kind === 'posix') {
      hasPosix = true
      if (a.next < body.length && body[a.next] === '-' && a.next + 1 < body.length) return true
      if (!NON_DOT_POSIX_CLASSES.has(a.cls.toLowerCase())) posMaySep = true
      k = a.next
      continue
    }
    if (a.next < body.length && body[a.next] === '-' && a.next + 1 < body.length) {
      const b = readAtom(a.next + 1)
      if (!b || b.kind !== 'char' || a.code > b.code) return true
      if ((a.code <= 47 && 47 <= b.code) || (a.code <= 92 && 92 <= b.code)) posMaySep = true
      k = b.next
      continue
    }
    if (a.code === 47 || a.code === 92) posMaySep = true
    k = a.next
  }
  if (negated && hasPosix) return true
  return posMaySep
}

function evalGlobCharClassCanSynthesizeSep(body, isWinLike) {
  const escModes = (!isWinLike && body.includes('\\')) ? [true, false] : [false]
  const leadModes = (body.startsWith('^') || body.startsWith('!')) ? [true, false] : [true]
  for (const escMode of escModes) {
    for (const leadMode of leadModes) {
      if (evalGlobCharClassCanSynthesizeSepSingle(body, escMode, leadMode)) return true
    }
  }
  return false
}

/**
 * Conservatively compile one brace-free glob segment branch to a JS RegExp body to test target matchability
 * (`charClassMode`: `'dot'` for `'..'`/`''`, `'tilde'` for `'~'`, `'drive'` for Windows `[A-Za-z]:`)
 * with two-sided polarity (`'may'` vs `'must'`) so complement polarity inversion inside `!(...)` and `[^...]`
 * is mathematically sound (returns `null` fail-closed on malformed syntax; caller never inverts `null`).
 */
function compileGlobBranchToRegexSource(branch, isWinLike, depth = 0, polarity = 'may', charClassMode = 'dot') {
  if (depth > 8) return null
  // R12 P1-2: Default macOS `zsh` also supports top-level `|` alternation without parentheses (`..|x`, `a|(..)`).
  if (depth === 0 && polarity === 'may' && branch.includes('|')) {
    let pDepth = 0
    let esc = false
    const topPipes = []
    for (let k = 0; k < branch.length; k++) {
      const ck = branch[k]
      if (!isWinLike && esc) { esc = false; continue }
      if (!isWinLike && ck === '\\') { esc = true; continue }
      if (ck === '[') {
        const clsEnd = scanGlobCharClassEnd(branch, k, isWinLike)
        if (clsEnd === -1) return null
        k = clsEnd
        continue
      }
      if (ck === '(') pDepth++
      else if (ck === ')') {
        pDepth--
        if (pDepth < 0) return null
      } else if (ck === '|' && pDepth === 0) {
        topPipes.push(k)
      }
    }
    if (pDepth !== 0) return null
    if (topPipes.length > 0) {
      const pieces = []
      let prev = 0
      for (const pIdx of topPipes) {
        pieces.push(branch.slice(prev, pIdx))
        prev = pIdx + 1
      }
      pieces.push(branch.slice(prev))
      const compiledPieces = []
      for (const piece of pieces) {
        const c = compileGlobBranchToRegexSource(piece, isWinLike, depth + 1, 'may', charClassMode)
        if (c === null) return null
        compiledPieces.push(c)
      }
      return `(?:${compiledPieces.join('|')})`
    }
  }
  let src = ''
  let i = 0
  let lastAtomStart = 0
  let lastAtomKind = 'none'
  while (i < branch.length) {
    const ch = branch[i]
    // R13 P1-4: Default `picomatch` 4 strips `"` quotes (`".."`, `."."`, `""..`).
    // Preserve `lastAtomStart`/`lastAtomKind` so `([.]"+)` / `((.)"+)` still recognize the preceding atom before `+`/`?`.
    if (ch === '"') {
      src += polarity === 'must' ? '(?!)' : '"?'
      i++
      continue
    }
    if (!isWinLike && ch === '\\') {
      if (i + 1 >= branch.length) return null
      const nextCh = branch[i + 1]
      // R14 P1-1 & R22 P1-1..P1-2: Default `picomatch` 4 passes JS-RegExp escapes/backrefs/assertions (`\W`/`\D`/`\S`/`\x2e`/`\u002e`/`\56`/`\1`/`\B`)
      // verbatim, triggers fastpath backslash-stripping on `\_`/`\\` under `{ unescape: true }`, and emits escaped regex
      // metacharacters (`\+`/`\*`/`\?`/`\|`/`\^`/`\$`/`\(`/...) raw into `new RegExp(...)` under `{ unescape: true }`. Fail closed!
      if (/[A-Za-z0-9_\\+*?^$|(){}[\]]/.test(nextCh)) return null
      lastAtomStart = src.length
      src += polarity === 'must' && nextCh === '.' ? '(?!)' : escapeGlobLiteralRe(nextCh)
      lastAtomKind = 'char'
      i += 2
      continue
    }
    // Extglobs `@(a|b)`, `?(a|b)`, `*(a|b)`, `+(a|b)`, `!(a|b)` AND default macOS `zsh` bare `(a|b)` grouping/alternation
    const isExtglob = (ch === '@' || ch === '?' || ch === '*' || ch === '+' || ch === '!') && branch[i + 1] === '('
    const isBareGroup = ch === '('
    if (isExtglob || isBareGroup) {
      const op = isExtglob ? ch : '@'
      const innerStart = isExtglob ? i + 2 : i + 1
      // R13 P1-3 & R30 P1-1: Default `picomatch` 4 declines to open extglobs (`?`, `+`, `*`, `@`, `!`) before `(?...)`,
      // emitting the prefix as a wildcard/quantifier followed by a live JS RegExp group (`(?!...)`, `(?<g>...)`, `(?:...)`, `(?<=...)`, `(?<!...)`)!
      if (branch[innerStart] === '?') return null
      let pDepth = 1
      let j = innerStart
      let esc = false
      const pipes = []
      while (j < branch.length && pDepth > 0) {
        const cj = branch[j]
        if (!isWinLike && esc) { esc = false; j++; continue }
        if (!isWinLike && cj === '\\') { esc = true; j++; continue }
        if (cj === '[') {
          const clsEnd = scanGlobCharClassEnd(branch, j, isWinLike)
          if (clsEnd === -1) return null
          j = clsEnd + 1
          continue
        }
        if (cj === '(') pDepth++
        else if (cj === ')') pDepth--
        else if (cj === '|' && pDepth === 1) pipes.push(j)
        if (pDepth > 0) j++
      }
      if (pDepth !== 0) return null
      const parts = []
      let prev = innerStart
      for (const pIdx of pipes) {
        parts.push(branch.slice(prev, pIdx))
        prev = pIdx + 1
      }
      parts.push(branch.slice(prev, j))
      const innerPol = op === '!' ? (polarity === 'may' ? 'must' : 'may') : polarity
      const compiledAlts = []
      for (const part of parts) {
        const c = compileGlobBranchToRegexSource(part, isWinLike, depth + 1, innerPol, charClassMode)
        if (c === null) return null
        compiledAlts.push(c)
      }
      const joined = compiledAlts.join('|')
      // R11..R14 P1-2 & P2-2 + R34 `{ noextglob: true }`:
      // - Under `polarity === 'must'` (inside `!(...)`), ALL extglobs/groups emit `'(?!)'` fail-closed.
      // - Under `picomatch` 4 `{ noextglob: true }`, `+`/`?` immediately before `(` quantifies the preceding
      //   atom (`[.]+(a|)` -> `[.]+(?:a|)`, `(a)?()` -> `(?:a)?(?:)`) rather than opening an extglob!
      if (polarity === 'may' && op === '+' && (lastAtomKind === 'bracket' || lastAtomKind === 'group' || (depth > 0 && lastAtomKind === 'char'))) {
        const atom = src.slice(lastAtomStart)
        src = src.slice(0, lastAtomStart) + `(?:(?:${atom})(?:${joined})+|(?:${atom})+(?:${joined}))`
      } else if (polarity === 'may' && op === '?' && lastAtomKind === 'group') {
        const atom = src.slice(lastAtomStart)
        src = src.slice(0, lastAtomStart) + `(?:(?:${atom})(?:(?:${joined})?|.(?:${joined}))|(?:${atom})?(?:${joined}))`
      } else {
        lastAtomStart = src.length
        if (polarity === 'must') src += '(?!)'
        else if (op === '@') src += `(?:${joined})`
        else if (op === '?') src += `(?:(?:${joined})?|.(?:${joined}))`
        else if (op === '*') src += `(?:(?:${joined})*|${charClassMode === 'drive' ? '[^:]*' : '.*'}(?:${joined}))`
        else if (op === '+') src += `(?:${joined})+`
        else if (charClassMode === 'drive') {
          // R17 P1-1 & R18 P1-1: `!(foo)` matches `:` (`C!(foo)/...`) AND `!([9-;]|..|)` excludes 1-char `:`
          // while STILL matching 2-char `C:`! Only emit `'[^:]*'` when `negRe` excludes BOTH `:` and all `[A-Za-z]:`.
          let negRe
          try { negRe = new RegExp(`^(?:${joined})$`) } catch { return null }
          if (!negRe.test(':')) {
            src += '.*'
          } else if (WIN_DRIVE_TEST_TARGETS.every((d) => negRe.test(d))) {
            src += '[^:]*'
          } else {
            src += '(?:[A-Za-z]:|[^:]*)'
          }
        } else {
          // Exact complement over the only 3 substrings of `'..'`: `['', '.', '..']`, evaluated under flipped
          // polarity (`innerPol`) so over-approximation never flips into fail-open inside `!(...)`.
          let negRe
          try { negRe = new RegExp(`^(?:${joined})$`) } catch { return null }
          const subs = ['', '.', '..'].filter((s) => !negRe.test(s)).map((s) => s.replace(/\./g, '\\.'))
          src += subs.length === 0 ? '(?!)' : `(?:${subs.join('|')})`
        }
      }
      lastAtomKind = 'group'
      i = j + 1
      continue
    }
    // Character class [...] — scanned via shared `scanGlobCharClassEnd` and evaluated via `evalGlobCharClass`
    if (ch === '[') {
      const clsEnd = scanGlobCharClassEnd(branch, i, isWinLike)
      if (clsEnd === -1) return null
      const body = branch.slice(i + 1, clsEnd)
      // R16 P1-3: Fail closed if `[...]` can synthesize a path separator (`/` or `\`) or is a negated POSIX class (`[^[:alpha:]]`).
      if (evalGlobCharClassCanSynthesizeSep(body, isWinLike)) return null
      lastAtomStart = src.length
      if (charClassMode === 'tilde') {
        const clsRes = evalGlobCharClass(body, isWinLike, 'tilde')
        if (!clsRes) return null
        src += (polarity === 'may' ? clsRes.mayMatch : clsRes.mustMatch) ? '~' : '(?!)'
      } else if (charClassMode === 'drive') {
        const letterRes = evalGlobCharClass(body, isWinLike, 'letter')
        const colonRes = evalGlobCharClass(body, isWinLike, 'colon')
        if (!letterRes || !colonRes) return null
        const matchLetter = polarity === 'may' ? letterRes.mayMatch : letterRes.mustMatch
        const matchColon = polarity === 'may' ? colonRes.mayMatch : colonRes.mustMatch
        if (matchLetter && matchColon) src += '[A-Za-z:]'
        else if (matchLetter) src += '[A-Za-z]'
        else if (matchColon) src += ':'
        else src += '(?!)'
      } else {
        const clsRes = evalGlobCharClass(body, isWinLike, 'dot')
        if (!clsRes) return null
        src += (polarity === 'may' ? clsRes.mayMatch : clsRes.mustMatch) ? '\\.' : '(?!)'
      }
      lastAtomKind = 'bracket'
      i = clsEnd + 1
      continue
    }
    // R13/R14 P1-3: Default `picomatch` 4 compiles `+` after `]`/`)` or inside `(...)` as a regex 1+ quantifier,
    // `?` after `)` as a regex 0..1 quantifier, and chained `+?`/`*?` as lazy regex quantifiers.
    // Always wrap `(?:${atom})` before appending `+`/`?` so trailing optional tokens never hijack the quantifier!
    if (ch === '+' && (lastAtomKind === 'bracket' || lastAtomKind === 'group' || (depth > 0 && lastAtomKind === 'char'))) {
      const atom = src.slice(lastAtomStart)
      src = src.slice(0, lastAtomStart) + (polarity === 'must' ? '(?!)' : `(?:(?:${atom})+|${atom}\\+)`)
      lastAtomKind = 'quant'
      i++
      continue
    }
    if (ch === '?' && lastAtomKind === 'group') {
      const atom = src.slice(lastAtomStart)
      src = src.slice(0, lastAtomStart) + (polarity === 'must' ? '(?!)' : `(?:(?:${atom})?|${atom}.)`)
      lastAtomKind = 'quant'
      i++
      continue
    }
    if (lastAtomKind === 'quant' && (ch === '?' || ch === '+' || ch === '*')) {
      return null
    }
    if (ch === '*') {
      while (i + 1 < branch.length && branch[i + 1] === '*') i++
      // R12 P2-2: Under `polarity === 'must'` (inside `!(...)`), `*` is not guaranteed to match `.`/`..` across `minimatch` 10 / `picomatch` 4.
      // R16 P1-4b: Under `charClassMode === 'drive'`, compile `*` as `[^:]*` so `[a-z]*/*.md` stays allowed while `C[9-;]*` / `*(a)C[9-;]` deny!
      lastAtomStart = src.length
      src += polarity === 'must' ? '(?!)' : (charClassMode === 'drive' ? '[^:]*' : '.*')
      lastAtomKind = 'quant'
      i++
      continue
    }
    if (ch === '?') {
      // R12 P2-2: Under `polarity === 'must'` (inside `!(...)`), `?` is not guaranteed to match `.` in `picomatch` 4.
      lastAtomStart = src.length
      src += polarity === 'must' ? '(?!)' : '.'
      lastAtomKind = 'char'
      i++
      continue
    }
    // R29 P1-1: Unmatched `)` in default `picomatch` 4 pushes `{ type: 'paren', output: '\\)' }` so `)?` becomes
    // zero-width regex `\)?` (`..)?/sealed/**`, `)?/etc/shadow`, `[.]\.)?`) AND underflows `state.parens`! Fail closed.
    if (ch === ')') return null
    lastAtomStart = src.length
    src += escapeGlobLiteralRe(ch)
    lastAtomKind = 'char'
    i++
  }
  return src
}

const WIN_DRIVE_TEST_TARGETS = Array.from({ length: 26 }, (_, idx) => [
  `${String.fromCharCode(65 + idx)}:`,
  `${String.fromCharCode(97 + idx)}:`,
]).flat()

/** True iff a glob path segment could expand or match any target in `targets` (or a Windows drive `[A-Za-z]:` when `checkWinDrive`). */
function globSegmentMatchesTargets(seg, isWinLike, targets = ['..'], checkWinDrive = false) {
  if (targets.includes(seg)) return true
  if (checkWinDrive && /^[A-Za-z]:$/.test(seg)) return true
  if (seg === '*' || seg === '**') return false
  // R14 P1-3: Default `picomatch` 4 strips `"` without pushing a token, so `""` smuggles past `{...}+`, `(...)?`, `(?...)`.
  if (seg.includes('"')) {
    if (/[()[\]{}+?*!@\\]/.test(seg)) return true
    const strippedQuotes = seg.replace(/"/g, '')
    if (targets.includes(strippedQuotes) || (checkWinDrive && /^[A-Za-z]:$/.test(strippedQuotes))) return true
  }
  const branches = expandSegmentBraces(seg, isWinLike, 64)
  if (!branches) return true
  for (const b of branches) {
    if (targets.includes(b)) return true
    if (checkWinDrive && /^[A-Za-z]:$/.test(b)) return true
    if (b === '*' || b === '**') continue
    const dotTargets = targets.filter((t) => t !== '~')
    const hasTilde = targets.includes('~')
    if (dotTargets.length > 0) {
      const src = compileGlobBranchToRegexSource(b, isWinLike, 0, 'may', 'dot')
      if (src === null) return true
      try {
        const re = new RegExp(`^${src}$`)
        for (const target of dotTargets) {
          if (re.test(target)) return true
        }
      } catch {
        return true
      }
    }
    if (hasTilde) {
      const srcTilde = compileGlobBranchToRegexSource(b, isWinLike, 0, 'may', 'tilde')
      if (srcTilde === null) return true
      try {
        if (new RegExp(`^${srcTilde}$`).test('~')) return true
      } catch {
        return true
      }
    }
    if (checkWinDrive) {
      const srcDrive = compileGlobBranchToRegexSource(b, isWinLike, 0, 'may', 'drive')
      if (srcDrive === null) return true
      try {
        const reDrive = new RegExp(`^${srcDrive}$`)
        for (const drv of WIN_DRIVE_TEST_TARGETS) {
          if (reDrive.test(drv)) return true
        }
      } catch {
        return true
      }
    }
  }
  return false
}

/** Extract all file/directory target paths from a native read or write tool invocation. */
export function extractNativeToolPaths(toolName, rawArgs, kind = 'write') {
  const paths = []
  if (rawArgs === null || rawArgs === undefined) return paths
  let args = rawArgs
  if (typeof args === 'string') {
    if (toolName === 'apply_patch') return extractApplyPatchPaths(args)
    try { args = JSON.parse(args) } catch { return paths }
  }
  if (typeof args !== 'object' || Array.isArray(args)) return paths

  const keys = kind === 'read' ? [...COMMON_FILE_PATH_KEYS, ...READ_EXTRA_PATH_KEYS] : COMMON_FILE_PATH_KEYS
  const pushTarget = (rawVal) => {
    const p = preserveWinTrailingSpaceTrim(rawVal)
    if (p !== '') paths.push(p)
  }
  for (const key of keys) {
    pushTarget(args[key])
  }
  const explicitPaths = [...paths]
  // R19 P1-3: Unwrap `\\?\C:\...` / `\\?\D:\...` explicit paths for `isWinLike`, drive-root emission, and `joinAware`
  // while keeping raw entries in `paths` so `checkSensitiveHostPath` still validates trailing spaces / raw syntax.
  const explicitWinBases = explicitPaths.map((b) => unwrapWinExtendedDrivePath(b) ?? b)
  const pushFailClosedGlob = (pat, isWinLike) => {
    paths.push(isWinLike && isWinDrivePath(pat) ? `${pat.slice(0, 2)}\\` : '/')
    // Guaranteed fail-closed sentinel even when `vault === null` or target drive differs from `cwd`.
    paths.push('\0')
    // R12 P2-1 & R19 P1-3: For relative obfuscated patterns against a Windows drive explicit path (including `\\?\D:\...`),
    // also push that drive root (`D:\`) so `isVaultAncestorOrRoot` catches non-C-drive Vaults!
    for (const base of explicitWinBases) {
      if (isWinDrivePath(base)) paths.push(`${base.slice(0, 2)}\\`)
    }
  }
  // R17 P1-2, R18 P1-3 & R19 P1-1: Pure-backslash `picomatch` 4 `{ windows: true }` RegExp-escape attack patterns
  // (catches `.\.`, `.\`/`..` + `[WDSB0-7]`, hex/unicode `\x`/`\u`, JS Annex B octal `.`/`/`/`:`/`\`/`~` `\56`/`\57`/`\72`/`\134`/`\176`
  // without `(?![0-7])` so `\570`/`\560`/`\720` are caught too, metachar-preceded escapes `[C-D]\W`/`{C,D}\W`/`[C-D]\72`,
  // consecutive/boundary `\W`/`\D`/`\S`/`\B` like `sub\W\W...` or `\W*`, and leading `\W`/`C\W`).
  const WIN_PURE_BACKSLASH_ESCAPE_ATTACK_RE =
    /(?:^|[\\?*[\]{}()!+@])\.\\+\.($|[\\?*[\]{}()!+@])|(?:^|[\\?*[\]{}()!+@])\.\.?\\+(?:[WDSB]|[0-7]{1,3}|[1-9])|[?*[\]{}()!+@]\\+(?:[WDSB]|[0-7]{1,3}|[1-9])|\\+[WDSB](?=\\|$|[.?*[\]{}()!+@:])|\\+(?:0?(?:5[67]|72)|134|176)|\\+(?:[xX][0-9a-fA-F]{2}|[uU](?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]+\}))|^(?:[A-Za-z]|)\\+(?:[WDSB]|[0-7]{1,3}|[1-9])/
  const pushGlobPrefix = (rawGlob, allowRelative, depth = 0, visited = new Set(), forcePosixEscapeMode = false) => {
    if (typeof rawGlob !== 'string') return
    const rawTrimmed = rawGlob.trim()
    if (!rawTrimmed) return
    const visitKey = `${allowRelative ? '1' : '0'}:${forcePosixEscapeMode ? 'E' : 'N'}:${rawTrimmed}`
    if (visited.has(visitKey)) return
    visited.add(visitKey)
    if (depth > 8 || visited.size > 32) {
      pushFailClosedGlob(rawTrimmed, process.platform === 'win32' || explicitWinBases.some(isWinDrivePath))
      return
    }
    // R13 P1-4: Reject NUL immediately (defeats `picomatch` stripping `\0`); defer `\r`/`\n` until after
    // `isRooted`/`allowRelative` so multi-line `grep` content regexes (`pattern: 'foo\nbar'`) are never falsely denied (R14 P2-1)!
    if (rawTrimmed.includes('\0')) {
      paths.push(rawTrimmed)
      return
    }
    // R13 P1-5: Unwrap Windows extended-length / device-namespace drive paths (`\\?\C:\...`, `\\.\C:\...`, `\??\C:\...`)
    // before segmenting so `\\?\C:\vault\sea*\**` resolves cleanly to `C:\vault` (while keeping raw path in `paths` too).
    const unwrappedExt = unwrapWinExtendedDrivePath(rawTrimmed)
    const pat = unwrappedExt ?? rawTrimmed
    const isWinLike =
      process.platform === 'win32'
      || isWinDrivePath(pat)
      || isWinDriveRelativePath(pat)
      || explicitWinBases.some(isWinDrivePath)
    // R12 P2-1: Drive-relative globs (`C:../sealed/**`) must pass raw to `checkSensitiveHostPath` directly (fail-closed)
    // instead of being masked behind `joinAware(base, pat)`.
    if (isWinDriveRelativePath(pat)) {
      paths.push(pat)
      return
    }
    if (allowRelative && isDisallowedWindowsUncOrDevicePath(rawTrimmed, isWinLike)) {
      paths.push(rawTrimmed)
      return
    }
    // R18 P1-2 & R19 P1-2: Compute rootedness BEFORE separator/escape dispatch so rooted `grep` patterns on BOTH
    // POSIX (`/tmp/vault/projects/sub\..\..\**`, `~/foo\..\.ssh\*`) and Windows (`/vault/s\ealed/**`, `\Wvault/s\ealed/**`)
    // run their dual separator/escape pass!
    const isRootedWinSep =
      pat.startsWith('/')
      || pat.startsWith('~/')
      || pat.startsWith('~\\')
      || isWinDrivePath(pat)
      || (isWinLike && (hasUncPrefix(pat) || pat.startsWith('\\')))
    // R15..R19: Unwrap quote-hidden rooting, Node 24 POSIX `\` separator mode, Windows mixed-separator escape mode,
    // leading `./`, and leading `!`/`!!` negation + odd-bang extglob (`!!!(x)/sealed/**`).
    if (pat.includes('"')) {
      const quoteStripped = pat.replace(/"/g, '')
      if (quoteStripped !== '' && quoteStripped !== pat) {
        pushGlobPrefix(quoteStripped, allowRelative, depth + 1, visited, forcePosixEscapeMode)
      }
      // R30 P1-2: Default `picomatch` 4 appends quoted text only to `prev.value` (not `prev.output`), so any later
      // `state.backtrack = true` token (`{a..z}`, `[[:alpha:]]`, `***`, `*(a|)`) erases `"..."` when `prev.output != null`!
      const quoteErased = pat.replace(/"[^"]*"?/g, '')
      if (quoteErased !== '' && quoteErased !== pat && quoteErased !== quoteStripped) {
        pushGlobPrefix(quoteErased, allowRelative, depth + 1, visited, forcePosixEscapeMode)
      }
    }
    if ((allowRelative || isRootedWinSep) && !isWinLike && !forcePosixEscapeMode && pat.includes('\\')) {
      pushGlobPrefix(pat.replace(/\\/g, '/'), allowRelative || isRootedWinSep, depth + 1, visited, false)
    }
    if ((allowRelative || isRootedWinSep) && isWinLike && !forcePosixEscapeMode && pat.includes('\\') && pat.includes('/')) {
      pushGlobPrefix(pat, allowRelative || isRootedWinSep, depth + 1, visited, true)
    }
    const dotSlashStripped = pat.replace(isWinLike && !forcePosixEscapeMode ? /^(?:\.[\\/])+/ : /^(?:\.\/)+/, '')
    if (dotSlashStripped !== pat && dotSlashStripped !== '') {
      pushGlobPrefix(dotSlashStripped, allowRelative, depth + 1, visited, forcePosixEscapeMode)
    }
    if (/^!+!\((?!\?)/.test(pat)) {
      pushGlobPrefix(pat.replace(/^!+(?=!\()/, ''), allowRelative, depth + 1, visited, forcePosixEscapeMode)
    }
    const negStripped = /^!{2,}/.test(pat)
      ? pat.replace(/^!+/, '')
      : (/^!(?!\((?!\?))/.test(pat) ? pat.slice(1) : null)
    if (negStripped !== null && negStripped !== '') {
      pushGlobPrefix(negStripped, allowRelative, depth + 1, visited, forcePosixEscapeMode)
    }
    const isRooted =
      pat.startsWith('/')
      || pat.startsWith('~/')
      || pat.startsWith('~\\')
      || isWinDrivePath(pat)
      || (isWinLike && !forcePosixEscapeMode && (hasUncPrefix(pat) || pat.startsWith('\\')))
    if (!isRooted && !allowRelative) return
    if (/[\r\n]/.test(rawTrimmed)) {
      paths.push(rawTrimmed)
      return
    }
    // R16 P2-1: Strip valid POSIX `[:class:]` tokens inside `[...]` before Windows ADS colon check so `[[:alpha:]]/*.md` stays allowed on Windows Vaults!
    if (
      unwrappedExt
      || (isWinLike && hasUncPrefix(rawTrimmed))
      || hasWindowsAdsColon(pat.replace(/(\[[^\]\[]*)\[:[a-z]+:\]/g, '$1'), isWinLike)
    ) {
      paths.push(rawTrimmed)
    }
    // Security (R3..R17 P1-1..P1-5 & P2-1):
    // 1. Keep ONLY complete literal segments strictly preceding the FIRST segment containing any glob,
    //    brace, extglob, negation, quote (`"`), or escape-mode `\` metacharacter (`*?[]{},!+@()|"` + `\`).
    // 2. Evaluate dual separator/escape passes on BOTH POSIX (for Node 24 `node:fs.globSync`) and Windows
    //    mixed-separator globs (for `picomatch` 4 `{ windows: true }` & `minimatch` 10/11), plus fail closed
    //    on pure-backslash `picomatch` escape-traversal/hex/backref sequences (`.\.`, `..\Wsealed`, `..\x2fsealed`, `(.)\1`).
    // 3. Emit relative prefixes against EVERY explicit path key (defeats multi-key `globBase` shadowing).
    // 4. Structural parent-traversal & rooted-smuggling check:
    //    - `hasBraceDepthSlash` rejects ANY `/` inside `{...}` (both raw & bracket-aware passes).
    //    - `hasTopLevelPipeAcrossSlash` rejects top-level `|` across `/` (`a|/tmp/vault/sealed/**`).
    //    - `globSegmentMatchesTargets` expands per-segment `{...}` braces and tests sound two-sided
    //      (`'may'`/`'must'`) matchability against `'..'`, separator-synthesizing `[...]`, and for non-rooted
    //      leading segment `rawSegs[0]` (excluding `*`/`**`): against `''`, `'~'`, and Windows drive `[A-Za-z]:`.
    const sepWinLike = isWinLike && !forcePosixEscapeMode
    const normSep = sepWinLike ? pat.replace(/\\/g, '/') : pat
    const metaRe = sepWinLike ? /[*?[\]{},!+@()|"]/ : /[*?[\]{},!+@()|\\"]/
    // R23 P1-2, R30 P1-2, R31 P1-1 & adjacent:
    // - Any `"` in a glob/rooted pattern fails closed against `picomatch` 4 `state.quotes` + `state.backtrack` erasure (`grep.pattern: '"hello"'` returned early above).
    // - `hasPmBacktrackTextDot` fails closed on `picomatch` 4 `push()` `text`-merged `.` + `state.backtrack` wildcarding (`...sealed.secret.m{a..z}`, `(a)?.etc.shado{a..z}`, `C..vault.sealed/**/{a..z}*`, `L\ibrary.Keychain{a..z}`).
    // - In `picomatch` 4 (`lib/parse.js:1041`), `**` immediately preceded by a delimiter (`(`, `)`, `{`, `}`, `,`, `|`, `[`, `]`)
    //   compiles to a full recursive globstar even without `/` (`C()**`, `C{a,**}`, `C:\Wv\ault()**`).
    let hasObfuscatedParentTraversal =
      pat.includes('"')
      || hasPmBacktrackTextDot(pat)
      || (normSep !== pat && hasPmBacktrackTextDot(normSep))
      || hasBraceDepthSlash(normSep, sepWinLike)
      || hasTopLevelPipeAcrossSlash(normSep, sepWinLike)
      || /(?:[(){},|[\]])\*\*/.test(normSep)
    if (sepWinLike && !pat.includes('/') && pat.includes('\\')) {
      const wdsCount = pat.match(/\\+[WDS]/g)?.length ?? 0
      const hasRegexEsc = /\\+(?:[wdsbB]|[0-7]{1,3})/.test(pat)
      const isCleanDriveStarGlob =
        isWinDrivePath(pat)
        && !hasRegexEsc
        && wdsCount <= 2
        && /^[A-Za-z]:(?:\\[^\\*?[\]{}()!+@|"]+)+\\\*[^\\*?[\]{}()!+@|"]*$/.test(pat)
      // R22..R30: In `picomatch` 4 fastpath (`!/(^[*!]|[/()[\]{}"])/.test(pat)`), any backslash before `[A-Za-z0-9_]`, `\`,
      // or `$` triggers `output = output.replace(/\\/g, '')` under `{ unescape: true }`, turning `.` into regex `.` (matching `/`),
      // `\*` into regex `*`, and `?` into `[^/]`. Block all fastpath attack shapes while keeping `sub\Work\Docs\*.md` and clean drive `\*.md` allowed.
      const triggersPmFastpathUnescape =
        !/(^[*!]|[/()[\]{}"])/.test(pat)
        && /(?:^|[^\\])\\(?:[A-Za-z0-9_]|$)|\\\\/.test(pat)
      const fastpathUnescapeAttack =
        triggersPmFastpathUnescape
        && (
          pat.includes('..')
          || /[+|^$?]/.test(pat)
          || /\\+\*(?!\.[^\\*?]*$)|\.\\+\*|^\\*[^\\]\\+\*|^\.|^[A-Za-z]:\\+\.|^[A-Za-z]:\\+[^\\]\\+\*\./.test(pat)
          || /\..*[\\.*]/.test(pat)
        )
      // R19..R23: Remove brittle exact `totalBs` gates:
      // - Tilde `\[WDS]` chains (`~\W...`, `\~\W...`) fail closed on `wdsCount >= 2 || hasRegexEsc`.
      // - Drive `\[WDS]` chains (`C:\W...`, `\C:\W...`) — EXCEPT clean `\*.ext` drive globs (`C:\Work\vault\projects\Docs\*.md`,
      //   which cannot match files in `picomatch`/`minimatch` because `\*` is literal `*`) — fail closed on `wdsCount >= 3 || hasRegexEsc`,
      //   and project `pmSlash` (plus `pmDriveLetter` when `wdsCount === 2`) otherwise!
      // - Non-drive globs fail closed on `wdsCount >= 3 || (wdsCount >= 2 && hasRegexEsc)` (keeping `sub\Work\Docs\*.md` clean).
      const isDriveWdsPrefix = /^\\*[A-Za-z]:\\+[WDS]/.test(pat)
      const isTildeWdsChain = /^\\*~\\+[WDS]/.test(pat) && (wdsCount >= 2 || hasRegexEsc)
      const isDriveWdsChain = isDriveWdsPrefix && !isCleanDriveStarGlob && (wdsCount >= 3 || hasRegexEsc)
      // R26..R30: In `picomatch` 4 slowpath (`/[()[\]{}"]/.test(pat)`), `{ windows: true, unescape: true }` strips `\`
      // before ALL regex metacharacters (`\^`, `\$`, `\+`, `\?`, `\{`, `\}`, `\|`, `\[`, `\]`, `\)`, `\*`), 2+ backslashes
      // (`\\`, `\\\\.`, `\\\\*`) trigger `parse.js:707` backslash-collapse, and `\(` paired with `)`-underflow (`.\(a))?.`,
      // `a)\(b)`) closes a live regex group. For slowpath `\*`, allow ONLY a single terminal `\*.ext` behind a non-dot literal prefix
      // (`sub\@(a|b)\*.md`, `app\(marketing)\*.tsx`, `C:\vault\projects\@(foo)\*.md`), blocking `[.]\a\*.`, `?(foo)\a\*.ANYWHEREAI-state`, etc.
      const hasSlowpathSafeStar =
        /^(?:[A-Za-z]:|[A-Za-z0-9_][A-Za-z0-9_ -]*)\\[^]*\\\*\.([A-Za-z0-9_-]+)$/.test(pat)
        && (pat.match(/\\+\*/g)?.length ?? 0) === 1
      const slowpathUnescapeAttack =
        /\\{2,}|\\+[\^$+?{}|[\])]|\\+\([^]*\)\)|\)[^]*\\+\(/.test(pat)
        || (/[()[\]{}"]/.test(pat) && /\\+\*/.test(pat) && !hasSlowpathSafeStar)
      if (
        WIN_PURE_BACKSLASH_ESCAPE_ATTACK_RE.test(pat)
        || fastpathUnescapeAttack
        || slowpathUnescapeAttack
        || (pat.includes('|') && /\\+[([]/.test(pat))
        || (pat.includes('(') && /\\+[1-9]/.test(pat))
        || isTildeWdsChain
        || isDriveWdsChain
        || (!isWinDrivePath(pat) && (wdsCount >= 3 || (wdsCount >= 2 && hasRegexEsc)))
      ) {
        hasObfuscatedParentTraversal = true
      } else if (!isWinDrivePath(pat) || (isDriveWdsPrefix && !isCleanDriveStarGlob)) {
        // R17..R30: Unconditionally project pure-backslash escapes through `pushGlobPrefix`:
        // - `pmSlash`: `\b`/`\B` -> `""`, `\[WDS]` -> `/`, `\[wds]` & octal -> `?`, `\x` -> `x`
        // - Non-drive globs: also project `pmLetter`, `pmLiteral`, `pmDotToSlash`, `pmDotAsQmark` (`s\e.led` / `b\o.s`),
        //   and fastpath `X\*.Y` 0-rep/1-rep slash projections (`Library\a\*.Keychains`, `L\ibrary\*.Keychains` -> `Library/Keychains`)
        // - Non-`\*.ext` drive `\[WDS]` globs (`C:\Wv\ault`, `C:\Wv\a\Dlt`, `C:\Wvault\Wsealed`): also project `pmDriveLetter` when `wdsCount === 2`.
        const pmSlash = pat
          .replace(/\\+[bB]/g, '')
          .replace(/\\+[WDS]/g, '/')
          .replace(/\\+(?:[wds]|[0-7]{1,3})/g, '?')
          .replace(/\\(.)/g, '$1')
        const projections = [pmSlash]
        if (!isWinDrivePath(pat)) {
          const pmLetter = pat
            .replace(/\\+[bB]/g, '')
            .replace(/\\+(?:[WDSwds]|[0-7]{1,3})/g, '?')
            .replace(/\\(.)/g, '$1')
          const pmLiteral = pat.replace(/\\(.)/g, '$1')
          if (!projections.includes(pmLetter)) projections.push(pmLetter)
          if (!projections.includes(pmLiteral)) projections.push(pmLiteral)
          if (triggersPmFastpathUnescape && pmLiteral.includes('.')) {
            const pmDotToSlash = pmLiteral.replace(/(?!^)\./g, '/')
            if (!projections.includes(pmDotToSlash)) projections.push(pmDotToSlash)
            if (!pmLiteral.includes('*')) {
              const pmDotAsQmark = pmLiteral.replace(/\./g, '?')
              if (!projections.includes(pmDotAsQmark)) projections.push(pmDotAsQmark)
            } else {
              // R30 P1-3 & R31 P2: Under `picomatch` 4 fastpath `{ unescape: true }`, `X\*.Y` matches 0-rep (`Library\a\*.Keychains`)
              // and 1-rep (`L\ibrary\*.Keychains`), while bare `X*.Y` (`L\ibrary*.Keychains`) matches `X/Y` with `*` empty!
              const starCandidates = /\\+\*\./.test(pat)
                ? [pat.replace(/\\?[^\\]\\+\*(?=\.)/g, ''), pat.replace(/\\+\*(?=\.)/g, '')]
                : [pat.replace(/\*(?=\.)/g, '')]
              for (const starReduced of starCandidates) {
                const projSlash = starReduced.replace(/\\(.)/g, '$1').replace(/(?!^)\./g, '/')
                if (projSlash && !projections.includes(projSlash)) projections.push(projSlash)
              }
            }
          }
        } else if (wdsCount === 2) {
          // R24 P1-3: Replace `\W` as well as `\D`/`\S` with `?` so `C:\Wmy\Wvault` matching `C:\my-vault` emits `C:/`.
          const pmDriveLetter = pat
            .replace(/^\\*([A-Za-z]:)\\+[WDS]/, '$1/')
            .replace(/\\+[WDS]/g, '?')
            .replace(/\\(.)/g, '$1')
          if (!projections.includes(pmDriveLetter)) projections.push(pmDriveLetter)
        }
        for (const proj of projections) {
          if (proj !== '' && proj !== pat) {
            pushGlobPrefix(proj, allowRelative || isRooted, depth + 1, visited, false)
          }
        }
      }
    }
    const hasLeadingSlash = normSep.startsWith('/')
    const rawSegs = normSep.split('/')
    const cleanSegs = []
    let hitMeta = false
    let trailingParentHops = 0
    for (let i = 0; i < rawSegs.length; i++) {
      const seg = rawSegs[i]
      if (i === 0 && hasLeadingSlash && seg === '') continue
      if (seg === '') continue
      if (!hasObfuscatedParentTraversal && metaRe.test(seg)) {
        if (i === 0 && !isRooted && seg !== '*' && seg !== '**') {
          if (seg.includes(':\\')) {
            hasObfuscatedParentTraversal = true
          } else {
            const targets = ['..']
            if (rawSegs.length > 1) targets.push('')
            if (seg.includes('~')) targets.push('~')
            // R16 P1-4b & R17 P1-1: Keep `checkWinDrive` active for `:`, `[`, `{`, `!(...)`, and Windows `?` even when `*` is present.
            const checkWinDrive =
              seg.replace(/\[:[a-z]+:\]/g, '').includes(':')
              || (rawSegs.length > 1 && (seg.includes('[') || seg.includes('{') || seg.includes('!(') || (isWinLike && seg.includes('?'))))
            if (globSegmentMatchesTargets(seg, sepWinLike, targets, checkWinDrive)) {
              hasObfuscatedParentTraversal = true
            }
          }
        } else if (globSegmentMatchesTargets(seg, sepWinLike, ['..'], false)) {
          hasObfuscatedParentTraversal = true
        }
      }
      if (!hitMeta) {
        if (metaRe.test(seg)) {
          hitMeta = true
          const unescaped = sepWinLike ? seg : seg.replace(/\\/g, '')
          if (unescaped === '..') trailingParentHops++
          continue
        }
        cleanSegs.push(seg)
      } else {
        const unescaped = sepWinLike ? seg : seg.replace(/\\/g, '')
        if (unescaped === '..') trailingParentHops++
      }
    }
    const emitPrefix = (segs) => {
      if (isRooted) {
        if (segs.length === 0) {
          paths.push(hasLeadingSlash ? '/' : (pat.startsWith('~') ? '~' : `${pat.slice(0, 2)}/`))
        } else if (!hasLeadingSlash && segs.length === 1 && /^[A-Za-z]:$/.test(segs[0])) {
          paths.push(`${segs[0]}/`)
        } else {
          paths.push(hasLeadingSlash ? `/${segs.join('/')}` : segs.join('/'))
        }
        // R13 P2-1 & R19 P1-3: For Windows drive-root-relative globs (`\vault\sealed\**`), also emit with every explicit Windows drive letter (including `\\?\D:\...`).
        if (isWinLike && hasLeadingSlash) {
          const suffix = segs.length === 0 ? '' : segs.join('/')
          for (const base of explicitWinBases) {
            if (isWinDrivePath(base)) paths.push(`${base.slice(0, 2)}/${suffix}`)
          }
        }
      } else {
        const relPrefix = segs.length === 0 ? '.' : segs.join('/')
        if (explicitWinBases.length > 0) {
          for (const base of explicitWinBases) paths.push(joinAware(base, relPrefix))
        } else {
          paths.push(relPrefix)
        }
      }
    }
    emitPrefix(cleanSegs)
    if (hasObfuscatedParentTraversal) {
      pushFailClosedGlob(pat, isWinLike)
    }
    for (let hop = 1; hop <= trailingParentHops; hop++) {
      // ALWAYS append `..` (never slice `cleanSegs`) so rooted prefixes containing `.` or `..`
      // (e.g. `/tmp/vault/projects/./**/../sealed/**`, `/tmp/vault/projects/a/../**/../sealed/**`)
      // ascend properly during `resolveCandidatePath` normalization!
      emitPrefix([...cleanSegs, ...Array(hop).fill('..')])
    }
  }
  if (kind === 'read') {
    const lowerTool = String(toolName ?? '').toLowerCase()
    pushGlobPrefix(args.pattern, PATH_GLOB_PATTERN_TOOLS.has(lowerTool))
    pushGlobPrefix(args.glob, true)
    pushGlobPrefix(args.include, true)
    if (Array.isArray(args.globs)) {
      for (const g of args.globs) pushGlobPrefix(g, true)
    }
  }
  if (typeof args.patch === 'string') paths.push(...extractApplyPatchPaths(args.patch))
  if (typeof args.input === 'string' && toolName === 'apply_patch') paths.push(...extractApplyPatchPaths(args.input))
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) {
      if (e && typeof e === 'object') {
        for (const key of COMMON_FILE_PATH_KEYS) {
          pushTarget(e[key])
        }
      }
    }
  }
  return [...new Set(paths)]
}
