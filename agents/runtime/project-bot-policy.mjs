// Runtime policy for Managed Project Bots (项目管家).
// A Project Bot acts as a lightweight Router + project collaborator with full native filesystem read/write access on the
// host machine and standard device filesystem access (`device_tools` / `device_call`) on its bound project device (and
// host device), matching Chief's filesystem reach:
//   - Native filesystem tools (`read`/`glob`/`grep`/`ls`/`write`/`edit`/`apply_patch`, etc.) run with `danger-full-access`
//     and no host path whitelist (Vault Markdown edits are still validated/synced by `vault-observer.mjs`, same as Chief).
//   - Device filesystem tools (`fs.list` / `fs.read` / `fs.write`, etc.) are accessed through `mcp__anywhere__device_tools`
//     and `mcp__anywhere__device_call` on the bound project device (or host device), at any absolute path.
//   - It may interact with the user via `ask_user` / `ask_user_question`, call its 19 granted `mcp__anywhere__*` tools,
//     and call explicitly bound third-party user MCP tools.
//   - Shell/exec/browser/subagent/create_bot/message_bot/run_code and unapproved `mcp__*` tools remain denied via
//     `tools.restrict({ allow })`, `llm/stream` filtering, and `tools/pre-execute`.
// Keep `PROJECT_BOT_MCP_TOOLS` in sync with `PROJECT_BOT_TOOLS` (`packages/protocol/src/project.ts`).
import { lstatSync, readlinkSync } from 'node:fs'
import { dirname, join, parse, sep } from 'node:path'

export const PROJECT_BOT_MCP_TOOL = 'mcp__anywhere__project_board'

export const PROJECT_BOT_MCP_TOOLS = new Set([
  'mcp__anywhere__project_board',
  'mcp__anywhere__project_sessions',
  'mcp__anywhere__device_tools',
  'mcp__anywhere__device_call',
  'mcp__anywhere__agent_list',
  'mcp__anywhere__agent_digest',
  'mcp__anywhere__session_outline',
  'mcp__anywhere__session_read',
  'mcp__anywhere__session_grep',
  'mcp__anywhere__agent_ask',
  'mcp__anywhere__agent_send',
  'mcp__anywhere__session_open',
  'mcp__anywhere__agent_stop',
  'mcp__anywhere__proposal_create',
  'mcp__anywhere__review_request',
  'mcp__anywhere__inbox_request',
  'mcp__anywhere__project_status_update',
  'mcp__anywhere__project_todo_add',
  'mcp__anywhere__project_escalate',
])

export const PROJECT_BOT_NATIVE_READ_TOOLS = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'ls',
  'list',
  'find',
  'search',
  'read_file',
  'view_file',
])

export const PROJECT_BOT_NATIVE_WRITE_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'multi_edit',
  'replace_file_content',
])

export const PROJECT_BOT_NATIVE_INTERACTION_TOOLS = new Set([
  'ask_user',
  'ask_user_question',
])

export const PROJECT_BOT_NATIVE_TOOLS = new Set([
  ...PROJECT_BOT_NATIVE_READ_TOOLS,
  ...PROJECT_BOT_NATIVE_WRITE_TOOLS,
  ...PROJECT_BOT_NATIVE_INTERACTION_TOOLS,
])

const SEARCH_LIST_TOOLS = new Set(['glob', 'grep', 'ls', 'list', 'find', 'search'])

export const PROJECT_BOT_DENY_REASON =
  '项目管家仅允许使用原生文件读写工具、ask_user、已授权的 19 个项目/设备 MCP 工具及显式绑定的外部 MCP 工具，禁止执行终端命令、操控浏览器、启动子 Agent 或调用其他 Bot。'

export const PROJECT_BOT_READ_ONLY_VAULT_REASON =
  '项目管家只能读取文档库（Vault）内非 sealed 目录的文档，禁止读取 sealed/ 或 Vault 之外的任意路径。'

export const PROJECT_BOT_UNBOUND_WRITE_REASON =
  '当前项目未绑定项目文档，项目管家仅允许编辑本项目配置文档（<config_doc_path>.md）；记录待办请使用 mcp__anywhere__project_todo_add 向 inbox/tasks 追加带 @project 标记的待办，或请用户在项目设置中绑定文档。'

export const PROJECT_BOT_DOC_SUBTREE_REASON =
  '项目管家只能修改本项目关联的文档及其同名子目录（<doc_path>.md 与 <doc_path>/**）以及本项目配置文档，禁止写入日记、memory.md、inbox/tasks、system/** 或其他项目文档。'

/**
 * Matches third-party MCP tool names (`mcp__<slug>__<tool>`) while strictly excluding reserved platform
 * `mcp__anywhere__*` tools (which must pass `PROJECT_BOT_MCP_TOOLS` explicitly).
 */
export function isUserMcpToolName(name) {
  return (
    typeof name === 'string' &&
    name.startsWith('mcp__') &&
    !name.startsWith('mcp__anywhere__') &&
    name.indexOf('__', 5) > 5
  )
}

export function isProjectBotToolAllowed(name, opts) {
  if (typeof name !== 'string' || name === '') return false
  if (PROJECT_BOT_NATIVE_TOOLS.has(name)) return true
  if (PROJECT_BOT_MCP_TOOLS.has(name)) return true
  if (typeof opts?.isUserMcpTool === 'function' && isUserMcpToolName(name)) {
    return Boolean(opts.isUserMcpTool(name))
  }
  return false
}

const MAX_SYMLINK_HOPS = 40
const IS_CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32'

function normalizeCaseForCompare(p) {
  return IS_CASE_INSENSITIVE_FS ? p.toLowerCase() : p
}

function isSameOrInside(candidatePath, basePath) {
  const c = normalizeCaseForCompare(candidatePath)
  const b = normalizeCaseForCompare(basePath)
  if (c === b) return true
  const prefix = b.endsWith(sep) ? b : b + sep
  return c.startsWith(prefix)
}

function parseRawPath(rawPath) {
  if (process.platform === 'win32') {
    const unc = rawPath.match(/^(\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/)
    if (unc) {
      return {
        isAbs: true,
        root: `\\\\${unc[2]}\\${unc[3]}\\`,
        segments: (unc[4] ?? '').split(/[\\/]/).filter((s) => s !== '' && s !== '.'),
      }
    }
    const drive = rawPath.match(/^([a-zA-Z]:)([\\/])(.*)$/)
    if (drive) {
      return {
        isAbs: true,
        root: `${drive[1].toUpperCase()}\\`,
        segments: drive[3].split(/[\\/]/).filter((s) => s !== '' && s !== '.'),
      }
    }
    if (rawPath.startsWith('\\') || rawPath.startsWith('/')) {
      return {
        isAbs: true,
        root: null,
        segments: rawPath.split(/[\\/]/).filter((s) => s !== '' && s !== '.'),
      }
    }
    return {
      isAbs: false,
      root: null,
      segments: rawPath.split(/[\\/]/).filter((s) => s !== '' && s !== '.'),
    }
  }
  if (rawPath.startsWith('/')) {
    return {
      isAbs: true,
      root: '/',
      segments: rawPath.split('/').filter((s) => s !== '' && s !== '.'),
    }
  }
  return {
    isAbs: false,
    root: null,
    segments: rawPath.split('/').filter((s) => s !== '' && s !== '.'),
  }
}

/** Resolve physical canonical path left-to-right BEFORE `..` collapse, even when targets/parents or symlinks do not exist yet. */
export function canonicalPath(p, baseDir, depth = 0) {
  if (typeof baseDir === 'number') {
    depth = baseDir
    baseDir = undefined
  }
  if (typeof p !== 'string' || p.includes('\0')) {
    throw new Error(`Invalid path: ${String(p)}`)
  }
  if (depth > MAX_SYMLINK_HOPS) {
    throw Object.assign(new Error(`ELOOP: too many symbolic links encountered: ${p}`), { code: 'ELOOP' })
  }

  const parsed = parseRawPath(p)
  let cur
  if (parsed.isAbs) {
    if (parsed.root !== null) {
      cur = parsed.root
    } else {
      const baseCanon = canonicalPath(baseDir || process.cwd(), undefined, depth)
      cur = parse(baseCanon).root
    }
  } else {
    cur = canonicalPath(baseDir || process.cwd(), undefined, depth)
  }

  for (const seg of parsed.segments) {
    if (seg === '..') {
      cur = dirname(cur)
      continue
    }
    const next = cur.endsWith(sep) ? cur + seg : cur + sep + seg
    let st
    try {
      st = lstatSync(next)
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        cur = next
        continue
      }
      throw err
    }
    if (st.isSymbolicLink()) {
      const linkTarget = readlinkSync(next)
      cur = canonicalPath(linkTarget, cur, depth + 1)
    } else {
      cur = next
    }
  }
  return cur
}

/** Normalize a relative Vault project document path (`projects/app` or `projects/app.md` -> `projects/app`), or null if invalid/empty. */
export function normalizeProjectDocPath(docPath) {
  if (typeof docPath !== 'string') return null
  const trimmed = docPath.trim()
  if (trimmed === '' || trimmed.includes('\0')) return null
  if (/^[a-zA-Z]:/.test(trimmed) || /^(\\\\|\/\/)/.test(trimmed)) return null
  let clean = trimmed.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '')
  clean = clean.replace(/\.md$/i, '').replace(/\/+$/g, '')
  if (clean === '') return null
  const segments = clean.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null
  if (segments.some((s) => s.toLowerCase() === 'agents' || s.toLowerCase() === '_module')) return null
  const head = segments[0].toLowerCase()
  if (head === 'sealed' || head === 'system' || head === 'journal' || head === 'inbox' || clean.toLowerCase() === 'memory') {
    return null
  }
  return clean
}

/** Return true iff `candidate` resolves inside `vaultRoot` and NOT inside `vaultRoot/sealed`. */
export function isPathInsideVaultAndNotSealed(candidate, vaultRoot, baseDir) {
  if (typeof vaultRoot !== 'string' || vaultRoot.trim() === '' || vaultRoot.includes('\0')) return false
  if (typeof candidate !== 'string' || candidate.trim() === '' || candidate.includes('\0')) return false
  try {
    const realVault = canonicalPath(vaultRoot)
    const effectiveBase = typeof baseDir === 'string' && baseDir.trim() !== '' ? baseDir : realVault
    const realCandidate = canonicalPath(candidate, effectiveBase)

    if (!isSameOrInside(realCandidate, realVault)) return false

    const normCandidate = normalizeCaseForCompare(realCandidate)
    const normVault = normalizeCaseForCompare(realVault)
    if (normCandidate !== normVault) {
      const prefixLen = realVault.endsWith(sep) ? realVault.length : realVault.length + sep.length
      const rel = realCandidate.slice(prefixLen)
      const relSegs = rel.split(/[\\/]/).filter(Boolean)
      if (relSegs.length > 0 && relSegs[0].toLowerCase() === 'sealed') return false
    }

    const sealedLex = realVault.endsWith(sep) ? `${realVault}sealed` : `${realVault}${sep}sealed`
    if (isSameOrInside(realCandidate, sealedLex)) return false
    const sealedReal = canonicalPath('sealed', realVault)
    if (isSameOrInside(realCandidate, sealedReal)) return false

    return true
  } catch {
    return false
  }
}

/** Return true iff `candidate` resolves strictly to `<vault>/<docPath>.md` or inside `<vault>/<docPath>/**`. */
export function isPathInsideProjectDocSubtree(candidate, vaultRoot, docPath, baseDir) {
  if (typeof vaultRoot !== 'string' || vaultRoot.trim() === '' || vaultRoot.includes('\0')) return false
  if (typeof candidate !== 'string' || candidate.trim() === '' || candidate.includes('\0')) return false
  const cleanDocPath = normalizeProjectDocPath(docPath)
  if (cleanDocPath === null) return false

  try {
    const realVault = canonicalPath(vaultRoot)
    const effectiveBase = typeof baseDir === 'string' && baseDir.trim() !== '' ? baseDir : realVault
    const realCandidate = canonicalPath(candidate, effectiveBase)

    if (!isPathInsideVaultAndNotSealed(realCandidate, realVault, realVault)) return false

    const expectedMainDoc = join(realVault, ...cleanDocPath.split('/')) + '.md'
    const expectedSubtreeDir = join(realVault, ...cleanDocPath.split('/'))
    const normCandidate = normalizeCaseForCompare(realCandidate)
    const normMainDoc = normalizeCaseForCompare(expectedMainDoc)
    const subtreePrefix = expectedSubtreeDir.endsWith(sep) ? expectedSubtreeDir : expectedSubtreeDir + sep
    const normSubtreePrefix = normalizeCaseForCompare(subtreePrefix)
    return normCandidate === normMainDoc || normCandidate.startsWith(normSubtreePrefix)
  } catch {
    return false
  }
}

/** Return true iff `candidate` resolves strictly to `<vault>/<configDocPath>.md`. */
export function isPathMatchingProjectConfigDoc(candidate, vaultRoot, configDocPath, baseDir) {
  if (typeof vaultRoot !== 'string' || vaultRoot.trim() === '' || vaultRoot.includes('\0')) return false
  if (typeof candidate !== 'string' || candidate.trim() === '' || candidate.includes('\0')) return false
  const cleanCfg = normalizeProjectDocPath(configDocPath)
  if (cleanCfg === null) return false
  try {
    const realVault = canonicalPath(vaultRoot)
    const effectiveBase = typeof baseDir === 'string' && baseDir.trim() !== '' ? baseDir : realVault
    const realCandidate = canonicalPath(candidate, effectiveBase)
    if (!isPathInsideVaultAndNotSealed(realCandidate, realVault, realVault)) return false
    const expectedConfigDoc = join(realVault, ...cleanCfg.split('/')) + '.md'
    return normalizeCaseForCompare(realCandidate) === normalizeCaseForCompare(expectedConfigDoc)
  } catch {
    return false
  }
}

function parseRawArgs(rawArgs) {
  if (rawArgs === null || rawArgs === undefined) return null
  if (typeof rawArgs === 'string') {
    try { return JSON.parse(rawArgs) } catch { return null }
  }
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs
  return null
}

/** Extract all path/dir arguments targeted by a native read/search/list tool invocation. */
export function extractReadTargetPaths(toolName, rawArgs) {
  const paths = []
  const args = parseRawArgs(rawArgs)
  if (!args || typeof args !== 'object' || Array.isArray(args)) return paths

  const keys = [
    'path', 'file_path', 'filePath', 'target_file', 'targetFile', 'filename', 'file', 'TargetFile', 'Path', 'AbsolutePath',
    'dir', 'directory', 'cwd', 'root', 'searchPath', 'SearchDirectory', 'TargetDir', 'base_dir', 'baseDir',
  ]
  for (const key of keys) {
    if (typeof args[key] === 'string' && args[key].trim() !== '') paths.push(args[key].trim())
  }
  if (Array.isArray(args.paths)) {
    for (const p of args.paths) {
      if (typeof p === 'string' && p.trim() !== '') paths.push(p.trim())
    }
  }
  return [...new Set(paths)]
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

const WRITE_PATH_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'targetFile', 'filename', 'file', 'TargetFile', 'Path', 'AbsolutePath']

/** Extract all file paths targeted by a native write/edit/apply_patch tool invocation. */
export function extractWriteTargetPaths(toolName, rawArgs) {
  const paths = []
  if (rawArgs === null || rawArgs === undefined) return paths
  let args = rawArgs
  if (typeof args === 'string') {
    if (toolName === 'apply_patch') {
      if (args.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(args)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            args = parsed
          } else {
            return [...new Set(extractApplyPatchPaths(args))]
          }
        } catch {
          return [...new Set(extractApplyPatchPaths(args))]
        }
      } else {
        return [...new Set(extractApplyPatchPaths(args))]
      }
    } else {
      try { args = JSON.parse(args) } catch { return paths }
    }
  }
  if (typeof args !== 'object' || Array.isArray(args)) return paths

  for (const key of WRITE_PATH_KEYS) {
    if (typeof args[key] === 'string' && args[key].trim() !== '') paths.push(args[key].trim())
  }
  if (typeof args.patch === 'string') paths.push(...extractApplyPatchPaths(args.patch))
  if (typeof args.input === 'string' && toolName === 'apply_patch') paths.push(...extractApplyPatchPaths(args.input))
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) {
      if (e && typeof e === 'object') {
        for (const key of WRITE_PATH_KEYS) {
          if (typeof e[key] === 'string' && e[key].trim() !== '') paths.push(e[key].trim())
        }
      }
    }
  }
  return [...new Set(paths)]
}

const GLOB_META_RE = /(?:[*?[{]|[@!+*?]\()/
const SEGMENT_META_RE = sep === '\\' ? /[*?[\]{}]|[@!+*?]\(/ : /[*?[\]{}\\]|[@!+*?]\(/

function isGlobMetaAt(str, i) {
  const ch = str[i]
  if (ch === '*' || ch === '?' || ch === '[' || ch === '{') return true
  if ((ch === '@' || ch === '!' || ch === '+' || ch === '*' || ch === '?') && str[i + 1] === '(') return true
  return false
}

function unescapePosixLiteral(str) {
  let out = ''
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '\\') {
      if (i + 1 >= str.length || str[i + 1] === '/') return null
      out += str[i + 1]
      i++
    } else {
      out += str[i]
    }
  }
  return out
}

function findFirstUnescapedGlobMeta(pattern, posixMode = sep !== '\\') {
  if (!posixMode) {
    return { index: pattern.search(GLOB_META_RE), dangling: false }
  }
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\') {
      if (i + 1 >= pattern.length || pattern[i + 1] === '/') {
        return { index: -1, dangling: true }
      }
      i++
      continue
    }
    if (isGlobMetaAt(pattern, i)) {
      return { index: i, dangling: false }
    }
  }
  return { index: -1, dangling: false }
}

function staticGlobPrefix(pattern, posixMode = sep !== '\\') {
  const { index: idx, dangling } = findFirstUnescapedGlobMeta(pattern, posixMode)
  if (dangling) return null
  const rawSlice = idx === -1 ? pattern : pattern.slice(0, idx)
  const raw = posixMode ? unescapePosixLiteral(rawSlice) : rawSlice
  if (raw === null) return null
  if (!posixMode && /^[a-zA-Z]:[\\/]/.test(raw)) {
    const trimmed = raw.slice(3).replace(/[\\/]+$/, '')
    return trimmed === '' ? raw.slice(0, 3) : raw.slice(0, 3) + trimmed
  }
  if (raw.startsWith('/') || (!posixMode && raw.startsWith('\\'))) {
    const trimmed = posixMode ? raw.replace(/\/+$/, '') : raw.replace(/[\\/]+$/, '')
    return trimmed === '' ? '/' : trimmed
  }
  const trimmed = posixMode ? raw.replace(/\/+$/, '') : raw.replace(/[\\/]+$/, '')
  return trimmed === '' ? '.' : trimmed
}

function splitGlobDirAndTail(pattern, posixMode = sep !== '\\') {
  const { index: idx, dangling } = findFirstUnescapedGlobMeta(pattern, posixMode)
  if (dangling) return null
  if (idx === -1) {
    const dirPrefix = posixMode ? unescapePosixLiteral(pattern) : pattern
    return dirPrefix === null ? null : { dirPrefix, firstTailSeg: null }
  }
  const raw = pattern.slice(0, idx)
  const lastSep = posixMode ? raw.lastIndexOf('/') : Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'))
  let dirPrefix
  let afterDir
  if (lastSep === -1) {
    dirPrefix = '.'
    afterDir = pattern
  } else {
    const dirSlice = raw.slice(0, lastSep + 1)
    const dirRaw = posixMode ? unescapePosixLiteral(dirSlice) : dirSlice
    if (dirRaw === null) return null
    if (!posixMode && /^[a-zA-Z]:[\\/]$/.test(dirRaw)) {
      dirPrefix = dirRaw
    } else if (dirRaw.startsWith('/') || (!posixMode && dirRaw.startsWith('\\'))) {
      const trimmed = posixMode ? dirRaw.replace(/\/+$/, '') : dirRaw.replace(/[\\/]+$/, '')
      dirPrefix = trimmed === '' ? '/' : trimmed
    } else {
      const trimmed = posixMode ? dirRaw.replace(/\/+$/, '') : dirRaw.replace(/[\\/]+$/, '')
      dirPrefix = trimmed === '' ? '.' : trimmed
    }
    afterDir = pattern.slice(lastSep + 1)
  }
  const tailSegs = posixMode ? afterDir.split('/') : afterDir.replace(/\\/g, '/').split('/')
  while (tailSegs.length > 0) {
    const seg = tailSegs[0]
    const norm = posixMode ? unescapePosixLiteral(seg) : seg
    if (norm === null) return null
    if (norm === '.' || norm === '') {
      tailSegs.shift()
      continue
    }
    break
  }
  return { dirPrefix, firstTailSeg: tailSegs[0] ?? null }
}

const MAX_BRACE_BRANCHES = 64

function splitTopLevelCommas(body) {
  const parts = []
  let braceDepth = 0
  let start = 0
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '{') braceDepth++
    else if (ch === '}' && braceDepth > 0) braceDepth--
    else if (ch === ',' && braceDepth === 0) {
      parts.push(body.slice(start, i))
      start = i + 1
    }
  }
  parts.push(body.slice(start))
  return parts
}

function expandBraceRange(body) {
  const intMatch = body.match(/^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/)
  if (intMatch) {
    const start = Number.parseInt(intMatch[1], 10)
    const end = Number.parseInt(intMatch[2], 10)
    const rawStep = intMatch[3] !== undefined ? Number.parseInt(intMatch[3], 10) : 1
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(rawStep)) {
      return 'exceeded'
    }
    const stepMag = Math.abs(rawStep) || 1
    const count = Math.floor(Math.abs(end - start) / stepMag) + 1
    if (count > MAX_BRACE_BRANCHES) return 'exceeded'
    const startAbs = intMatch[1].replace(/^-/, '')
    const endAbs = intMatch[2].replace(/^-/, '')
    const padLen =
      (startAbs.length > 1 && startAbs.startsWith('0')) || (endAbs.length > 1 && endAbs.startsWith('0'))
        ? Math.max(startAbs.length, endAbs.length)
        : 0
    const step = (start <= end ? 1 : -1) * stepMag
    const parts = []
    for (let i = 0; i < count; i++) {
      const val = start + i * step
      if (padLen > 0) {
        const sign = val < 0 ? '-' : ''
        parts.push(sign + String(Math.abs(val)).padStart(padLen, '0'))
      } else {
        parts.push(String(val))
      }
    }
    return parts
  }

  const charMatch = body.match(/^([a-zA-Z])\.\.([a-zA-Z])(?:\.\.(-?\d+))?$/)
  if (charMatch) {
    const start = charMatch[1].charCodeAt(0)
    const end = charMatch[2].charCodeAt(0)
    const rawStep = charMatch[3] !== undefined ? Number.parseInt(charMatch[3], 10) : 1
    if (!Number.isSafeInteger(rawStep)) return 'exceeded'
    const stepMag = Math.abs(rawStep) || 1
    const count = Math.floor(Math.abs(end - start) / stepMag) + 1
    if (count > MAX_BRACE_BRANCHES) return 'exceeded'
    const step = (start <= end ? 1 : -1) * stepMag
    const parts = []
    for (let i = 0; i < count; i++) {
      parts.push(String.fromCharCode(start + i * step))
    }
    return parts
  }

  return null
}

function expandBracePatterns(pattern) {
  let current = [pattern]
  for (;;) {
    let expandedAny = false
    const next = []
    for (const item of current) {
      // Find an innermost `{a,b}` or `{x..y}` group (skip single-element `{a}` or regex quantifiers `{n,m}` using a stack)
      const openStack = []
      let open = -1
      let close = -1
      let parts = null
      for (let i = 0; i < item.length; i++) {
        if (item[i] === '\\') {
          i++
          continue
        }
        if (item[i] === '{') {
          openStack.push(i)
        } else if (item[i] === '}' && openStack.length > 0) {
          const candOpen = openStack.pop()
          const body = item.slice(candOpen + 1, i)
          const candParts = splitTopLevelCommas(body)
          if (candParts.length > 1 && !/^\d+,\d*$/.test(body)) {
            open = candOpen
            close = i
            parts = candParts
            break
          }
          if (candParts.length === 1) {
            const rangeParts = expandBraceRange(body)
            if (rangeParts === 'exceeded') return null
            if (Array.isArray(rangeParts)) {
              open = candOpen
              close = i
              parts = rangeParts
              break
            }
          }
        }
      }
      if (close === -1 || open === -1 || !parts) {
        next.push(item)
        continue
      }
      expandedAny = true
      const prefix = item.slice(0, open)
      const suffix = item.slice(close + 1)
      for (const part of parts) {
        next.push(prefix + part + suffix)
        if (next.length > MAX_BRACE_BRANCHES) return null
      }
    }
    current = next
    if (!expandedAny) return current
  }
}

const POSIX_CHAR_CLASSES = new Map([
  ['alpha', [{ from: 'a', to: 'z' }, { from: 'A', to: 'Z' }]],
  ['lower', [{ from: 'a', to: 'z' }]],
  ['upper', [{ from: 'A', to: 'Z' }]],
  ['digit', [{ from: '0', to: '9' }]],
  ['alnum', [{ from: 'a', to: 'z' }, { from: 'A', to: 'Z' }, { from: '0', to: '9' }]],
  ['ascii', [{ from: '\x00', to: '\x7f' }]],
  ['word', [{ from: 'a', to: 'z' }, { from: 'A', to: 'Z' }, { from: '0', to: '9' }, { from: '_', to: undefined }]],
  ['graph', [{ from: '\x21', to: '\x7e' }]],
  ['print', [{ from: '\x20', to: '\x7e' }]],
  ['xdigit', [{ from: '0', to: '9' }, { from: 'a', to: 'f' }, { from: 'A', to: 'F' }]],
  ['punct', [
    { from: '\x21', to: '\x2f' },
    { from: '\x3a', to: '\x40' },
    { from: '\x5b', to: '\x60' },
    { from: '\x7b', to: '\x7e' },
  ]],
  ['cntrl', [{ from: '\x00', to: '\x1f' }, { from: '\x7f', to: undefined }]],
  ['space', [
    { from: ' ', to: undefined },
    { from: '\t', to: undefined },
    { from: '\n', to: undefined },
    { from: '\r', to: undefined },
    { from: '\x0b', to: undefined },
    { from: '\x0c', to: undefined },
  ]],
  ['blank', [{ from: ' ', to: undefined }, { from: '\t', to: undefined }]],
])

// Classes whose semantics/support diverge across globbers ('ascii' in ksh, 'word' in zsh, 'print' in node:fs.globSync v24).
const NON_STANDARD_POSIX_CLASSES = new Set(['ascii', 'word', 'print'])

const MAX_EXTGLOB_DEPTH = 16
const MAX_EVAL_STEPS = 4096

function parseCharClass(seg, startIdx) {
  let i = startIdx + 1
  if (i >= seg.length) return null
  let negated = false
  if (seg[i] === '!' || seg[i] === '^') {
    negated = true
    i++
  }
  const items = []
  let hasNonStandardPosix = false
  let first = true
  while (i < seg.length) {
    const ch = seg[i]
    if (ch === ']' && !first) {
      return { node: { type: 'class', negated, items, hasNonStandardPosix }, nextIdx: i + 1 }
    }
    if (ch === '[' && i + 1 < seg.length) {
      const nextCh = seg[i + 1]
      if (nextCh === ':' || nextCh === '.' || nextCh === '=') {
        if (nextCh !== ':') return null
        const closeIdx = seg.indexOf(':]', i + 2)
        if (closeIdx === -1) return null
        const className = seg.slice(i + 2, closeIdx)
        const expanded = POSIX_CHAR_CLASSES.get(className)
        if (!expanded) return null
        if (NON_STANDARD_POSIX_CLASSES.has(className)) {
          hasNonStandardPosix = true
        }
        for (const item of expanded) items.push(item)
        first = false
        i = closeIdx + 2
        continue
      }
    }
    first = false
    let lit = ch
    if (ch === '\\') {
      if (i + 1 >= seg.length) return null
      lit = seg[i + 1]
      i += 2
    } else {
      i++
    }
    if (i + 1 < seg.length && seg[i] === '-' && seg[i + 1] !== ']') {
      if (
        seg[i + 1] === '[' &&
        i + 2 < seg.length &&
        (seg[i + 2] === ':' || seg[i + 2] === '.' || seg[i + 2] === '=')
      ) {
        return null
      }
      let endChar = seg[i + 1]
      if (endChar === '\\') {
        if (i + 2 >= seg.length) return null
        endChar = seg[i + 2]
        i += 3
      } else {
        i += 2
      }
      if (lit.charCodeAt(0) > endChar.charCodeAt(0)) return null
      items.push({ from: lit, to: endChar })
    } else {
      items.push({ from: lit, to: undefined })
    }
  }
  return null
}

function isExtglobOp(ch) {
  return ch === '@' || ch === '!' || ch === '+' || ch === '*' || ch === '?'
}

function parseGlobSeq(seg, startIdx, inExtglob, extglobDepth = 0) {
  const alts = []
  let nodes = []
  let i = startIdx
  let bareParenDepth = 0

  while (i < seg.length) {
    const ch = seg[i]
    if (ch === '\\') {
      if (i + 1 >= seg.length) return null
      nodes.push({ type: 'lit', ch: seg[i + 1] })
      i += 2
      continue
    }
    if (inExtglob) {
      if (ch === '|' && bareParenDepth === 0) {
        alts.push(nodes)
        nodes = []
        i++
        continue
      }
      if (ch === ')') {
        if (bareParenDepth === 0) {
          alts.push(nodes)
          return { alts, nextIdx: i + 1 }
        }
        bareParenDepth--
        nodes.push({ type: 'lit', ch })
        i++
        continue
      }
    }
    if (isExtglobOp(ch) && seg[i + 1] === '(') {
      if (extglobDepth >= MAX_EXTGLOB_DEPTH) return null
      const inner = parseGlobSeq(seg, i + 2, true, extglobDepth + 1)
      if (inner === null) return null
      nodes.push({ type: 'ext', op: ch, alts: inner.alts })
      i = inner.nextIdx
      continue
    }
    if (inExtglob && ch === '(') {
      bareParenDepth++
      nodes.push({ type: 'lit', ch })
      i++
      continue
    }
    if (ch === '*') {
      nodes.push({ type: 'star' })
      i++
    } else if (ch === '?') {
      nodes.push({ type: 'any1' })
      i++
    } else if (ch === '[') {
      const cls = parseCharClass(seg, i)
      if (cls === null) return null
      nodes.push(cls.node)
      i = cls.nextIdx
    } else {
      nodes.push({ type: 'lit', ch })
      i++
    }
  }

  if (inExtglob) return null
  return { nodes, nextIdx: i }
}

function parseGlobSegment(seg) {
  const parsed = parseGlobSeq(seg, 0, false)
  return parsed ? parsed.nodes : null
}

function charMatchesItemsExact(items, targetChar) {
  const tc = targetChar.charCodeAt(0)
  for (const item of items) {
    if (item.to === undefined) {
      if (targetChar === item.from) return true
    } else {
      const f = item.from.charCodeAt(0)
      const t = item.to.charCodeAt(0)
      if (tc >= f && tc <= t) return true
    }
  }
  return false
}

function matchCharClass(node, ch, mustMatch = false) {
  if (node.hasNonStandardPosix) {
    return !mustMatch
  }
  if (node.negated) {
    if (mustMatch) {
      return (
        !charMatchesItemsExact(node.items, ch.toLowerCase()) &&
        !charMatchesItemsExact(node.items, ch.toUpperCase())
      )
    }
    return (
      !charMatchesItemsExact(node.items, ch.toLowerCase()) ||
      !charMatchesItemsExact(node.items, ch.toUpperCase())
    )
  }
  if (mustMatch) {
    return charMatchesItemsExact(node.items, ch)
  }
  const c = ch.charCodeAt(0)
  const cLo = ch.toLowerCase().charCodeAt(0)
  const cUp = ch.toUpperCase().charCodeAt(0)
  for (const item of node.items) {
    if (item.to === undefined) {
      if (ch.toLowerCase() === item.from.toLowerCase()) {
        return true
      }
    } else {
      const f = item.from.charCodeAt(0)
      const t = item.to.charCodeAt(0)
      const fLo = item.from.toLowerCase().charCodeAt(0)
      const tLo = item.to.toLowerCase().charCodeAt(0)
      if (
        (c >= f && c <= t) ||
        (cLo >= f && cLo <= t) ||
        (cUp >= f && cUp <= t) ||
        (cLo >= fLo && cLo <= tLo)
      ) {
        return true
      }
    }
  }
  return false
}

function evalAlts(alts, target, startPos, state, mustMatch = false) {
  if (state.aborted) return new Set()
  let altMemo = state.memo.get(alts)
  const key = `${target}\0${startPos}\0${mustMatch ? 1 : 0}`
  if (altMemo) {
    const cached = altMemo.get(key)
    if (cached !== undefined) return cached
  }
  const out = new Set()
  for (const alt of alts) {
    if (state.aborted) return new Set()
    for (const p of evalNodes(alt, target, startPos, state, mustMatch)) out.add(p)
  }
  if (state.aborted) return new Set()
  if (!altMemo) {
    altMemo = new Map()
    state.memo.set(alts, altMemo)
  }
  altMemo.set(key, out)
  return out
}

function evalNodes(nodes, target, startPos, state, mustMatch = false) {
  if (state.aborted) return new Set()
  let nodeMemo = state.memo.get(nodes)
  const key = `${target}\0${startPos}\0${mustMatch ? 1 : 0}`
  if (nodeMemo) {
    const cached = nodeMemo.get(key)
    if (cached !== undefined) return cached
  }
  if (++state.steps > state.maxSteps) {
    state.aborted = true
    return new Set()
  }

  let positions = new Set([startPos])
  for (const node of nodes) {
    if (state.aborted) return new Set()
    if (++state.steps > state.maxSteps) {
      state.aborted = true
      return new Set()
    }
    if (positions.size === 0) break
    const nextPositions = new Set()
    if (node.type === 'lit') {
      if (mustMatch) {
        for (const p of positions) {
          if (p < target.length && target[p] === node.ch) {
            nextPositions.add(p + 1)
          }
        }
      } else {
        const want = node.ch.toLowerCase()
        for (const p of positions) {
          if (p < target.length && target[p].toLowerCase() === want) {
            nextPositions.add(p + 1)
          }
        }
      }
    } else if (node.type === 'any1') {
      for (const p of positions) {
        if (p < target.length) nextPositions.add(p + 1)
      }
    } else if (node.type === 'star') {
      let minP = target.length + 1
      for (const p of positions) {
        if (p < minP) minP = p
      }
      for (let q = minP; q <= target.length; q++) nextPositions.add(q)
    } else if (node.type === 'class') {
      for (const p of positions) {
        if (p < target.length && matchCharClass(node, target[p], mustMatch)) {
          nextPositions.add(p + 1)
        }
      }
    } else if (node.type === 'ext') {
      if (node.op === '@') {
        for (const p of positions) {
          for (const q of evalAlts(node.alts, target, p, state, mustMatch)) nextPositions.add(q)
          if (state.aborted) return new Set()
        }
      } else if (node.op === '?') {
        for (const p of positions) {
          nextPositions.add(p)
          for (const q of evalAlts(node.alts, target, p, state, mustMatch)) nextPositions.add(q)
          if (state.aborted) return new Set()
        }
      } else if (node.op === '+' || node.op === '*') {
        const queue = []
        const seen = new Set()
        if (node.op === '*') {
          for (const p of positions) {
            nextPositions.add(p)
            seen.add(p)
            queue.push(p)
          }
        } else {
          for (const p of positions) {
            for (const q of evalAlts(node.alts, target, p, state, mustMatch)) {
              nextPositions.add(q)
              if (!seen.has(q)) {
                seen.add(q)
                queue.push(q)
              }
            }
            if (state.aborted) return new Set()
          }
        }
        while (queue.length > 0) {
          if (state.aborted) return new Set()
          const cur = queue.shift()
          for (const q of evalAlts(node.alts, target, cur, state, mustMatch)) {
            nextPositions.add(q)
            if (q > cur && !seen.has(q)) {
              seen.add(q)
              queue.push(q)
            }
          }
        }
      } else if (node.op === '!') {
        for (const p of positions) {
          for (let q = p; q <= target.length; q++) {
            const sub = target.slice(p, q)
            const matched = evalAlts(node.alts, sub, 0, state, !mustMatch)
            if (state.aborted) return new Set()
            if (!matched.has(sub.length)) {
              nextPositions.add(q)
            }
          }
        }
      }
    }
    positions = nextPositions
  }
  if (state.aborted) return new Set()
  if (!nodeMemo) {
    nodeMemo = new Map()
    state.memo.set(nodes, nodeMemo)
  }
  nodeMemo.set(key, positions)
  return positions
}

function segmentCouldMatchSealed(seg) {
  if (seg.toLowerCase() === 'sealed') return true
  if (seg === '**' || seg === '*') return false
  if (seg.includes('{') && (/sealed/i.test(seg) || seg.includes('..'))) return true
  if (!SEGMENT_META_RE.test(seg)) return false
  const nodes = parseGlobSegment(seg)
  if (nodes === null) return true
  const state = { steps: 0, maxSteps: MAX_EVAL_STEPS, aborted: false, memo: new Map() }
  const endPositions = evalNodes(nodes, 'sealed', 0, state)
  if (state.aborted) return true
  return endPositions.has(6)
}

/** Validate a native read/search/list call stays inside `vaultRoot` and never touches `sealed/`. */
export function validateProjectBotReadCall(toolName, rawArgs, vaultRoot, baseDir) {
  if (typeof vaultRoot !== 'string' || vaultRoot.trim() === '') {
    return { ok: false, reason: PROJECT_BOT_READ_ONLY_VAULT_REASON }
  }
  const args = parseRawArgs(rawArgs)
  const targets = extractReadTargetPaths(toolName, args)

  if (!SEARCH_LIST_TOOLS.has(toolName)) {
    if (targets.length === 0) return { ok: false, reason: PROJECT_BOT_READ_ONLY_VAULT_REASON }
    for (const target of targets) {
      if (!isPathInsideVaultAndNotSealed(target, vaultRoot, baseDir)) {
        return { ok: false, reason: `${PROJECT_BOT_READ_ONLY_VAULT_REASON}（拦截路径：${target}）` }
      }
    }
    return { ok: true, targets }
  }

  let realVault
  try {
    realVault = canonicalPath(vaultRoot)
  } catch {
    return { ok: false, reason: PROJECT_BOT_READ_ONLY_VAULT_REASON }
  }
  const effectiveBase = typeof baseDir === 'string' && baseDir.trim() !== '' ? baseDir : realVault

  if (targets.length > 0) {
    for (const target of targets) {
      if (!isPathInsideVaultAndNotSealed(target, vaultRoot, effectiveBase)) {
        return { ok: false, reason: `${PROJECT_BOT_READ_ONLY_VAULT_REASON}（拦截路径：${target}）` }
      }
    }
  } else if (!isPathInsideVaultAndNotSealed(effectiveBase, vaultRoot, vaultRoot)) {
    return { ok: false, reason: `${PROJECT_BOT_READ_ONLY_VAULT_REASON}（拦截路径：${effectiveBase}）` }
  }

  if (args) {
    const candidateBases = []
    const seenBases = new Set()
    const addCandidateBase = (canon) => {
      const key = normalizeCaseForCompare(canon)
      if (!seenBases.has(key)) {
        seenBases.add(key)
        candidateBases.push(canon)
      }
    }
    try {
      addCandidateBase(canonicalPath(effectiveBase))
      for (const target of targets) {
        addCandidateBase(canonicalPath(target, effectiveBase))
      }
    } catch {
      return { ok: false, reason: PROJECT_BOT_READ_ONLY_VAULT_REASON }
    }

    for (const key of ['pattern', 'glob', 'include']) {
      const val = args[key]
      if (typeof val !== 'string' || val.trim() === '') continue
      const p = val.trim()
      if (p.includes('\0')) return { ok: false, reason: PROJECT_BOT_READ_ONLY_VAULT_REASON }
      const validatePatternVariant = (rawPattern, posixMode) => {
        const branches = expandBracePatterns(rawPattern)
        if (branches === null) return false
        for (const branch of branches) {
          if (posixMode) {
            const unescaped = unescapePosixLiteral(branch)
            if (unescaped === null) return false
            if (unescaped.split('/').includes('..')) return false
          }
          const segs = branch.replace(/\\/g, '/').split('/')
          if (segs.includes('..')) return false
          const isWinPath = /^[a-zA-Z]:/.test(branch) || branch.startsWith('\\\\')
          if (isWinPath && sep !== '\\') return false
          const prefix = staticGlobPrefix(branch, posixMode)
          const split = splitGlobDirAndTail(branch, posixMode)
          if (prefix === null || split === null) return false
          const { dirPrefix, firstTailSeg } = split
          for (const candidateBase of candidateBases) {
            if (
              !isPathInsideVaultAndNotSealed(prefix, vaultRoot, candidateBase) ||
              !isPathInsideVaultAndNotSealed(dirPrefix, vaultRoot, candidateBase)
            ) {
              return false
            }
            if (firstTailSeg !== null) {
              try {
                const realDir = canonicalPath(dirPrefix, candidateBase)
                if (normalizeCaseForCompare(realDir) === normalizeCaseForCompare(realVault)) {
                  if (segmentCouldMatchSealed(firstTailSeg)) {
                    return false
                  }
                }
              } catch {
                return false
              }
            }
          }
        }
        return true
      }
      if (!validatePatternVariant(p, sep !== '\\')) {
        return { ok: false, reason: `${PROJECT_BOT_READ_ONLY_VAULT_REASON}（拦截路径：${p}）` }
      }
      if (sep !== '\\' && p.includes('\\') && !validatePatternVariant(p.replace(/\\/g, '/'), false)) {
        return { ok: false, reason: `${PROJECT_BOT_READ_ONLY_VAULT_REASON}（拦截路径：${p}）` }
      }
    }
  }

  return targets.length > 0 ? { ok: true, targets } : { ok: true, targets: [effectiveBase] }
}

/** Validate a native write/edit/apply_patch call against the Project Bot's bound `docPath` subtree and optional `configDocPath`. */
export function validateProjectBotWriteCall(toolName, rawArgs, vaultRoot, docPath, baseDir, configDocPath = null) {
  if (typeof vaultRoot !== 'string' || vaultRoot.trim() === '') {
    return { ok: false, reason: PROJECT_BOT_DOC_SUBTREE_REASON }
  }
  const cleanDocPath = normalizeProjectDocPath(docPath)
  const cleanConfigPath = normalizeProjectDocPath(configDocPath)
  if (cleanDocPath === null && cleanConfigPath === null) {
    return { ok: false, reason: PROJECT_BOT_UNBOUND_WRITE_REASON }
  }
  const targets = extractWriteTargetPaths(toolName, rawArgs)
  if (targets.length === 0) {
    return { ok: false, reason: cleanDocPath === null ? PROJECT_BOT_UNBOUND_WRITE_REASON : PROJECT_BOT_DOC_SUBTREE_REASON }
  }
  for (const target of targets) {
    const inSubtree = cleanDocPath !== null && isPathInsideProjectDocSubtree(target, vaultRoot, cleanDocPath, baseDir)
    const inConfig = cleanConfigPath !== null && isPathMatchingProjectConfigDoc(target, vaultRoot, cleanConfigPath, baseDir)
    if (!inSubtree && !inConfig) {
      const reasonBase = cleanDocPath === null ? PROJECT_BOT_UNBOUND_WRITE_REASON : PROJECT_BOT_DOC_SUBTREE_REASON
      return { ok: false, reason: `${reasonBase}（拦截路径：${target}）` }
    }
  }
  return { ok: true, targets }
}

const agentStates = new WeakMap()
const rootLlmFilters = new WeakMap()

let markAgentLoopRequestFn
let markAgentLoopRequestLoaded = false
function ensureMarkAgentLoopRequest() {
  if (markAgentLoopRequestLoaded) return
  markAgentLoopRequestLoaded = true
  void import('@deepseek-ai/dsh-llm')
    .then((mod) => {
      if (typeof mod?.markAgentLoopRequest === 'function') {
        markAgentLoopRequestFn = mod.markAgentLoopRequest
      }
    })
    .catch(() => undefined)
}

function registerSessionLlmToolFilter(agent, predicate) {
  const rootCtx = agent?.ctx?.root ?? agent?.ctx
  if (!rootCtx || typeof rootCtx.on !== 'function') return
  ensureMarkAgentLoopRequest()

  let sessionMap = rootLlmFilters.get(rootCtx)
  if (!sessionMap) {
    sessionMap = new Map()
    rootLlmFilters.set(rootCtx, sessionMap)
    rootCtx.on('llm/stream', (options, next) => {
      const sid = options?.sessionId
      const check = typeof sid === 'string' && sid !== '' ? sessionMap.get(sid) : undefined
      if (!check || !Array.isArray(options?.tools)) return next()
      const filtered = options.tools.filter((tool) => {
        const name = tool?.name ?? tool?.function?.name
        return check(name)
      })
      if (filtered.length === options.tools.length) return next()
      const llm = (typeof rootCtx.get === 'function' ? rootCtx.get('llm') : undefined) ?? rootCtx.llm
      if (llm && typeof llm.stream === 'function') {
        const nextOpts = { ...options, tools: filtered }
        if (typeof markAgentLoopRequestFn === 'function') markAgentLoopRequestFn(nextOpts)
        return llm.stream(nextOpts)
      }
      return next()
    })
  }

  const keys = []
  const sessionId = agent?.session?.id
  if (typeof sessionId === 'string' && sessionId !== '') keys.push(sessionId)
  if (typeof agent?.id === 'string' && agent.id !== '' && !keys.includes(agent.id)) keys.push(agent.id)
  const addedKeys = keys.filter((k) => sessionMap.get(k) !== predicate)
  for (const k of addedKeys) sessionMap.set(k, predicate)
  if (addedKeys.length > 0 && typeof agent?.ctx?.effect === 'function') {
    agent.ctx.effect(() => () => {
      for (const k of addedKeys) {
        if (sessionMap.get(k) === predicate) sessionMap.delete(k)
      }
    }, 'anywhere: project-bot llm tool filter')
  }
}

function resolveRestrictableToolNames(agent, scopedTools, globalSource) {
  const view = typeof scopedTools?.view === 'function' ? scopedTools.view(agent) : undefined
  if (view && view.restrictableNames && typeof view.restrictableNames[Symbol.iterator] === 'function') {
    return [...view.restrictableNames].filter((n) => typeof n === 'string' && n !== '' && n !== 'run_code')
  }
  const scopedDefs = typeof scopedTools?.definitions === 'function' ? (scopedTools.definitions(agent) ?? []) : []
  const fallbackDefs =
    scopedDefs.length > 0
      ? scopedDefs
      : (globalSource && globalSource !== scopedTools && typeof globalSource.definitions === 'function'
          ? (globalSource.definitions() ?? [])
          : [])
  return [...new Set(fallbackDefs.map((t) => t?.name).filter((n) => typeof n === 'string' && n !== '' && n !== 'run_code'))]
}

function registerPromptSection(agent, contractText) {
  if (typeof contractText !== 'string' || contractText === '') return undefined
  if (!agent?.ctx?.systemPrompt || typeof agent.ctx.systemPrompt.section !== 'function') return undefined
  let sectionDispose
  const reg = () => {
    sectionDispose = agent.ctx.systemPrompt.section({
      name: 'anywhere-platform-contract',
      order: 640,
      interpolate: false,
      text: contractText,
    })
    return sectionDispose
  }
  const effectDispose = typeof agent.ctx.effect === 'function'
    ? agent.ctx.effect(reg, 'anywhere: project-bot platform contract')
    : reg()
  return () => {
    if (typeof effectDispose === 'function') effectDispose()
    else if (typeof sectionDispose === 'function') sectionDispose()
  }
}

/**
 * Configure one Project Bot agent scope with full native host filesystem read/write (`danger-full-access`), `ask_user`,
 * its granted 16 `mcp__anywhere__*` tools (including `device_tools` / `device_call` for project & host devices), and
 * explicitly bound/mounted third-party user MCP tools approved by `isUserMcpTool`.
 * Uses a WeakMap per agent instance so repeated calls with unchanged args are idempotent no-ops, while live updates to
 * `docPath`, `contractText`, or `isUserMcpTool` refresh enforcement and prompt sections without stacking listeners.
 */
export function enforceProjectBotPolicy({ agent, rootTools, setSandboxMode, vault, docPath = null, configDocPath = null, contractText, isUserMcpTool } = {}) {
  if (!agent || !agent.ctx) {
    return {
      alreadyApplied: false,
      updated: false,
      docPath: normalizeProjectDocPath(docPath),
      configDocPath: normalizeProjectDocPath(configDocPath),
      allowedGlobal: [],
      deniedGlobal: [],
      sandboxConfigured: false,
      guarded: false,
      promptOverridden: false,
    }
  }

  const normalizedDocPath = normalizeProjectDocPath(docPath)
  const normalizedConfigDocPath = normalizeProjectDocPath(configDocPath)
  const existing = agentStates.get(agent)
  if (existing) {
    const nextContract = typeof contractText === 'string' ? contractText : existing.contractText
    const nextUserMcpTool = typeof isUserMcpTool === 'function' ? isUserMcpTool : existing.isUserMcpTool
    const docChanged = existing.docPath !== normalizedDocPath
    const cfgChanged = existing.configDocPath !== normalizedConfigDocPath
    const promptChanged = nextContract !== existing.contractText
    const mcpPredicateChanged = nextUserMcpTool !== existing.isUserMcpTool
    registerSessionLlmToolFilter(agent, existing.checkToolAllowed)
    if (!docChanged && !cfgChanged && !promptChanged && !mcpPredicateChanged) {
      return {
        alreadyApplied: true,
        updated: false,
        docPath: existing.docPath,
        configDocPath: existing.configDocPath,
        allowedGlobal: [],
        deniedGlobal: [],
        sandboxConfigured: true,
        guarded: true,
        promptOverridden: Boolean(existing.contractText),
      }
    }
    existing.docPath = normalizedDocPath
    existing.configDocPath = normalizedConfigDocPath
    existing.isUserMcpTool = nextUserMcpTool
    if (mcpPredicateChanged && typeof existing.reapplyRestriction === 'function') {
      existing.reapplyRestriction()
    }
    if (promptChanged) {
      if (typeof existing.disposePrompt === 'function') existing.disposePrompt()
      existing.contractText = nextContract
      existing.disposePrompt = registerPromptSection(agent, nextContract)
    }
    return {
      alreadyApplied: true,
      updated: true,
      docPath: existing.docPath,
      configDocPath: existing.configDocPath,
      allowedGlobal: [],
      deniedGlobal: [],
      sandboxConfigured: true,
      guarded: true,
      promptOverridden: Boolean(existing.contractText),
    }
  }

  const state = {
    docPath: normalizedDocPath,
    configDocPath: normalizedConfigDocPath,
    contractText: typeof contractText === 'string' ? contractText : '',
    isUserMcpTool: typeof isUserMcpTool === 'function' ? isUserMcpTool : undefined,
    disposePrompt: undefined,
    reapplyRestriction: undefined,
    checkToolAllowed: null,
  }
  state.checkToolAllowed = (name) => isProjectBotToolAllowed(name, { isUserMcpTool: state.isUserMcpTool })
  agentStates.set(agent, state)
  registerSessionLlmToolFilter(agent, state.checkToolAllowed)

  const allowedGlobal = []
  const deniedGlobal = []
  const scopedTools = typeof agent.ctx.get === 'function' ? agent.ctx.get('tools') : undefined
  const globalSource = rootTools ?? scopedTools
  if (scopedTools && typeof scopedTools.restrict === 'function') {
    let restrictDisposer
    let lastKey = ''
    const applyRestriction = (recordInitial) => {
      const candidateNames = resolveRestrictableToolNames(agent, scopedTools, globalSource)
      const allow = candidateNames.filter((n) => state.checkToolAllowed(n)).sort()
      const deny = candidateNames.filter((n) => !state.checkToolAllowed(n)).sort()
      const key = allow.length > 0 ? `allow:${allow.join(',')}` : deny.length > 0 ? `deny:${deny.join(',')}` : ''
      if (key === '' || key === lastKey) return
      lastKey = key
      if (typeof restrictDisposer === 'function') {
        try { restrictDisposer() } catch { /* ignore */ }
        restrictDisposer = undefined
      }
      if (allow.length > 0) {
        restrictDisposer = scopedTools.restrict({ allow })
        if (recordInitial) {
          allowedGlobal.push(...allow)
          deniedGlobal.push(...deny)
        }
      } else if (deny.length > 0) {
        restrictDisposer = scopedTools.restrict({ deny })
        if (recordInitial) {
          deniedGlobal.push(...deny)
        }
      }
    }
    state.reapplyRestriction = () => applyRestriction(false)
    applyRestriction(true)
    if (typeof agent.ctx.on === 'function') {
      agent.ctx.on('tools/change', () => applyRestriction(false))
    }
  }

  let sandboxConfigured = false
  if (typeof setSandboxMode === 'function' && agent.session) {
    setSandboxMode(agent.session, 'danger-full-access')
    sandboxConfigured = true
  }

  let guarded = false
  if (typeof agent.ctx.on === 'function') {
    agent.ctx.on('tools/pre-execute', async (exec, next) => {
      const name = exec?.name
      if (!state.checkToolAllowed(name)) {
        return { kind: 'deny', reason: PROJECT_BOT_DENY_REASON }
      }
      return next()
    })
    guarded = true
  }

  state.disposePrompt = registerPromptSection(agent, state.contractText)
  const promptOverridden = Boolean(state.disposePrompt)

  return {
    alreadyApplied: false,
    updated: false,
    docPath: state.docPath,
    configDocPath: state.configDocPath,
    allowedGlobal,
    deniedGlobal,
    sandboxConfigured,
    guarded,
    promptOverridden,
  }
}
