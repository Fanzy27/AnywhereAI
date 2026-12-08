// Shared runtime sensitive-path & Vault-scope guard for DSH Bot policies (Gate 2 + Gate 4).
// Mirrors the device-tool sensitive-path denylist (`node/src/path-guard.ts`) and server-side
// per-bot Vault write scope (`server/core/src/docs/paths.ts`) as defense-in-depth at `tools/pre-execute`.
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32'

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

function normKey(p) {
  const n = normalize(p).replace(/[\\/]+$/, '') || sep
  return CASE_INSENSITIVE_FS ? n.toLowerCase() : n
}

/** Resolve canonical real path even when the target file (or nested new folders) does not exist yet. */
export function canonicalPath(p) {
  const abs = resolve(p)
  let cur = abs
  const suffix = []
  for (;;) {
    try {
      const real = realpathSync(cur)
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
  const c = normKey(candidate)
  const r = normKey(root)
  if (c === r) return true
  const prefix = r.endsWith(sep) ? r : r + sep
  return c.startsWith(prefix)
}

/** Resolve a candidate path string against `baseDir` and `homeDir`; returns null on invalid syntax (`\0`, `\r`, `\n`). */
export function resolveCandidatePath(raw, baseDir, homeDir = homedir()) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) return null
  let expanded = trimmed
  if (trimmed === '~') {
    expanded = homeDir
  } else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    expanded = join(homeDir, trimmed.slice(2))
  }
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir || process.cwd(), expanded)
  return { lexical: normalize(abs), canonical: canonicalPath(abs) }
}

function expandVariants(paths) {
  const out = new Set()
  for (const p of paths) {
    if (typeof p !== 'string' || p.trim() === '') continue
    const abs = resolve(p)
    out.add(abs)
    try { out.add(canonicalPath(abs)) } catch { /* ignore */ }
  }
  return [...out]
}

/**
 * Check whether `resolved` (`{ lexical, canonical }`) hits any host-sensitive credential directory,
 * AnywhereAI/DSH runtime state directory, sealed Vault path, Vault dotfile, or (for writes) shell profile.
 */
export function checkSensitiveHostPath(resolved, { mode = 'read', vaultRoot, homeDir = homedir(), env = process.env } = {}) {
  if (!resolved) return { ok: false, reason: '路径格式无效，已拒绝访问。' }
  const candidates = resolved.lexical === resolved.canonical ? [resolved.canonical] : [resolved.lexical, resolved.canonical]

  for (const c of candidates) {
    const posixLike = c.replace(/\\/g, '/')
    if (PROC_SECRET_RE.test(posixLike)) {
      return { ok: false, reason: '禁止访问敏感系统进程路径。' }
    }
  }

  const sysDenied = expandVariants(SENSITIVE_SYSTEM_PATHS)
  for (const c of candidates) {
    for (const root of sysDenied) {
      if (isPathWithin(c, root)) {
        return { ok: false, reason: '禁止访问宿主机敏感配置或凭据目录。' }
      }
    }
  }

  const homeRoots = expandVariants([homeDir, homedir()])
  for (const h of homeRoots) {
    for (const rel of SENSITIVE_HOME_REL_PATHS) {
      const deniedRoot = join(h, rel)
      for (const c of candidates) {
        if (isPathWithin(c, deniedRoot)) {
          return { ok: false, reason: `禁止访问敏感凭据或运行态目录（${rel}）。` }
        }
      }
    }
    if (mode === 'write') {
      for (const rc of SENSITIVE_HOME_WRITE_FILES) {
        const deniedFile = join(h, rc)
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
    envRuntimeDirs.push(join(env.AA_HOME.trim(), 'node'))
    envRuntimeDirs.push(join(env.AA_HOME.trim(), 'dsh'))
  }
  const runtimeDenied = expandVariants(envRuntimeDirs)
  for (const c of candidates) {
    for (const root of runtimeDenied) {
      if (isPathWithin(c, root)) {
        return { ok: false, reason: '禁止访问运行时凭据与状态目录。' }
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
  for (const key of keys) {
    if (typeof args[key] === 'string' && args[key].trim() !== '') paths.push(args[key].trim())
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
