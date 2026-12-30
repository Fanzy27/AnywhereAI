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

function normKey(p) {
  if (isWinDrivePath(p)) {
    const n = win32.normalize(p).replace(/\\/g, '/').replace(/\/+$/, '')
    return (/^[A-Za-z]:$/.test(n) ? `${n}/` : n).toLowerCase()
  }
  const n = normalize(p).replace(/[\\/]+$/, '') || sep
  return CASE_INSENSITIVE_FS ? n.toLowerCase() : n
}

/** Resolve canonical real path even when the target file (or nested new folders) does not exist yet. */
export function canonicalPath(p) {
  if (isWinDrivePath(p) && process.platform !== 'win32') {
    return win32.normalize(p)
  }
  const abs = resolve(p)
  let cur = abs
  const suffix = []
  for (;;) {
    try {
      const real = realpathNative(cur)
      return suffix.length === 0 ? real : resolve(real, ...suffix.reverse())
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return abs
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
  const c = normKey(candidate)
  const r = normKey(root)
  if (c === r) return true
  const s = cWin ? '/' : sep
  const prefix = r.endsWith(s) ? r : r + s
  return c.startsWith(prefix)
}

/** Resolve a candidate path string against `baseDir` and `homeDir`; returns null on invalid syntax (`\0`, `\r`, `\n`). */
export function resolveCandidatePath(raw, baseDir, homeDir = homedir()) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) return null
  if (hasUncPrefix(trimmed) && process.platform !== 'win32') {
    return { lexical: trimmed, canonical: trimmed }
  }
  let expanded = trimmed
  if (trimmed === '~') {
    expanded = homeDir
  } else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    expanded = join(homeDir, trimmed.slice(2))
  }
  if (isWinDrivePath(expanded) && process.platform !== 'win32') {
    const winNorm = win32.normalize(expanded)
    return { lexical: winNorm, canonical: winNorm }
  }
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir || process.cwd(), expanded)
  return { lexical: normalize(abs), canonical: canonicalPath(abs) }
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
  return isWinDrivePath(base) ? win32.join(base, rel) : join(base, rel)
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

function hasWindowsAdsColon(p) {
  if (process.platform !== 'win32' && !isWinDrivePath(p) && !isWinDriveRelativePath(p)) return false
  const rest = isWinDrivePath(p) ? p.slice(2) : p
  return rest.includes(':')
}

function hasWindowsShortNameSegment(p) {
  if (process.platform !== 'win32' && !isWinDrivePath(p) && !isWinDriveRelativePath(p)) return false
  return splitPathSegments(p).some((seg) => /~\d+(?:\.|$)/.test(seg))
}

function hasUnsafeDotOrTrailingSegment(p) {
  const winLike = process.platform === 'win32' || isWinDrivePath(p) || isWinDriveRelativePath(p)
  for (const seg of splitPathSegments(p)) {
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
    const cur = segs[i]?.toLowerCase() ?? ''
    const next = i + 1 < attIdx ? (segs[i + 1]?.toLowerCase() ?? '') : ''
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
    const left = caseInsensitive ? a[i].toLowerCase() : a[i]
    const right = caseInsensitive ? b[i].toLowerCase() : b[i]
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
    const parent = segs[attIdx]?.toLowerCase()
    const leaf = segs[segs.length - 1]
    if (parent !== 'attachments') return false
    if (!leaf || leaf === '.' || leaf === '..' || leaf.toLowerCase() === 'v1' || /[. ]$/.test(leaf)) return false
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
    if (segs[i]?.toLowerCase() === 'attachments') return i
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

  for (const c of candidates) {
    const posixLike = c.replace(/\\/g, '/')
    if (PROC_SECRET_RE.test(posixLike)) {
      return { ok: false, reason: '禁止访问敏感系统进程路径。' }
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
    const vaultRoots = expandVariants([vaultRoot])
    for (const c of candidates) {
      for (const vr of vaultRoots) {
        if (!isPathWithin(c, vr)) continue
        const rel = relative(normKey(vr), normKey(c))
        if (!rel) continue
        const parts = rel.split(/[\\/]+/).filter(Boolean)
        if (parts[0]?.toLowerCase() === 'sealed') {
          return { ok: false, reason: '禁止访问密封目录（sealed/）内的私密文档。' }
        }
        if (parts.some((seg) => seg.startsWith('.anywhereai-'))) {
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
  const realVault = canonicalPath(vaultRoot)
  if (!isPathWithin(resolved.canonical, realVault)) return null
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
  if (clean.toLowerCase() === 'agents.md' || clean.toLowerCase().endsWith('/agents.md')) return clean
  if (/\.html?$/i.test(clean)) return clean
  return clean.replace(/\.md$/i, '')
}

function isProtectedVaultDoc(docPath) {
  const lower = docPath.toLowerCase()
  const parts = lower.split('/')
  if (parts[0] === 'sealed' || parts[0] === 'system') return true
  if (parts.some((p) => p === 'agents.md' || p === 'agents' || p === '_module' || p.startsWith('.anywhereai-'))) return true
  return false
}

function isBotOwnScope(docPath, botId) {
  if (typeof botId !== 'string' || botId.trim() === '') return false
  const id = botId.trim().toLowerCase()
  const lower = docPath.toLowerCase()
  return lower === `bots/${id}` || lower.startsWith(`bots/${id}/`)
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
  if (parts.some((p) => p === '.' || p === '..' || p.startsWith('.anywhereai-'))) {
    return { ok: false, reason: '禁止写入 Vault 内部状态文件或非法路径。' }
  }
  const logical = normalizeVaultDocPath(relPosix)
  if (!logical) return { ok: false, reason: '目标文档路径无效。' }
  const lower = logical.toLowerCase()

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
    const allowedDoc = typeof docPath === 'string' && docPath.trim() !== '' ? docPath.trim().toLowerCase() : null
    const allowedCfg = typeof configDocPath === 'string' && configDocPath.trim() !== '' ? configDocPath.trim().toLowerCase() : null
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

function extractApplyPatchPaths(patchText) {
  const out = []
  const re = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move to:\s*(.+)$/gm
  let m
  while ((m = re.exec(patchText)) !== null) {
    const p = (m[1] ?? m[2] ?? '').trim()
    if (p !== '') out.push(p)
  }
  return out
}

const COMMON_FILE_PATH_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'targetFile', 'filename', 'file', 'TargetFile', 'Path']
const READ_EXTRA_PATH_KEYS = ['dir', 'directory', 'root', 'cwd', 'searchPath', 'search_path', 'SearchPath', 'SearchDirectory']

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
    if (typeof rawVal !== 'string') return
    const trimmed = rawVal.trim()
    if (trimmed === '') return
    const winLike = process.platform === 'win32' || isWinDrivePath(trimmed) || isWinDriveRelativePath(trimmed)
    paths.push(winLike ? rawVal.trimStart() : trimmed)
  }
  for (const key of keys) {
    pushTarget(args[key])
  }
  if (kind === 'read' && typeof args.pattern === 'string') {
    const pat = args.pattern.trim()
    if (pat.startsWith('/') || pat.startsWith('~/') || pat.startsWith('~\\')) {
      // Strip glob wildcards from the tail to recover the rooted directory prefix.
      const prefix = pat.split(/[*?[\]{}]/)[0]?.replace(/[\\/]+$/, '')
      if (prefix) paths.push(prefix)
    }
  }
  if (typeof args.patch === 'string') paths.push(...extractApplyPatchPaths(args.patch))
  if (typeof args.input === 'string' && toolName === 'apply_patch') paths.push(...extractApplyPatchPaths(args.input))
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) {
      if (e && typeof e === 'object') {
        for (const key of COMMON_FILE_PATH_KEYS) {
          if (typeof e[key] === 'string' && e[key].trim() !== '') paths.push(e[key].trim())
        }
      }
    }
  }
  return [...new Set(paths)]
}
