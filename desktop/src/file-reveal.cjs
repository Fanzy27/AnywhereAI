'use strict'

/**
 * Local OS file manager reveal (`shell.showItemInFolder`) for the Electron desktop shell.
 *
 * Security invariants:
 * - Main window, top frame, own app origin ONLY (`trusted(e)`).
 * - Strict cross-device boundary: if a `deviceId` is supplied, it MUST match this desktop's own `localDeviceId`;
 *   paths belonging to another paired computer or SSH relay are hard-rejected with `E_REMOTE_DEVICE` and NEVER
 *   handed to local Finder / File Explorer / File Manager.
 * - Enforces the exact same path security boundary as `node/src/path-guard.ts` (rejects empty paths, ASCII control
 *   characters, `..` traversal, non-absolute paths, symlink escapes into sensitive home/system/runtime/sealed dirs).
 * - Uses Electron's native `shell.showItemInFolder` (zero shell execution, zero command injection).
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/
const UNC_OR_DEVICE_PREFIX_RE = /^[\\/]{2}/
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/

const SENSITIVE_HOME_REL_PATHS = [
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

const SENSITIVE_SYSTEM_PATHS = [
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

function makeRevealError(code, message, details) {
  const err = new Error(message)
  err.code = code
  if (details) err.details = details
  return err
}

function normalizeKey(p, platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path
  const n = pathMod.normalize(p).replace(/[\\/]+$/, '') || pathMod.sep
  return platform === 'darwin' || platform === 'win32' ? n.toLowerCase() : n
}

function isPathWithin(candidate, root, platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path
  const c = normalizeKey(candidate, platform)
  const r = normalizeKey(root, platform)
  if (c === r) return true
  const prefix = r.endsWith(pathMod.sep) ? r : r + pathMod.sep
  return c.startsWith(prefix)
}

function canonicalizePath(absPath) {
  const resolved = path.resolve(absPath)
  let cur = resolved
  const tail = []
  for (;;) {
    try {
      const real = fs.realpathSync(cur)
      return tail.length === 0 ? real : path.resolve(real, ...tail.reverse())
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return resolved
      const seg = cur.slice(parent.length).replace(/^[\\/]+/, '')
      if (seg) tail.push(seg)
      cur = parent
    }
  }
}

function expandVariants(paths) {
  const out = new Set()
  for (const p of paths) {
    if (!p) continue
    const abs = path.resolve(p)
    out.add(abs)
    try { out.add(canonicalizePath(abs)) } catch { /* ignore */ }
  }
  return [...out]
}

function resolveWorktreesRoots(homeDir, locations, userDataDir, platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path
  const roots = [pathMod.join(homeDir, '.anywhereai', 'worktrees')]
  if (locations && locations.home && locations.shellData) {
    const aaHome = normalizeKey(locations.home.path, platform) === normalizeKey(homeDir, platform)
      ? locations.shellData.path
      : locations.home.path
    roots.push(pathMod.join(aaHome, 'worktrees'))
  }
  if (userDataDir) {
    roots.push(pathMod.join(userDataDir, 'worktrees'))
  }
  return roots
}

function isStrictIsolatedWorktreePath(lexical, canonical, homeDir, locations, userDataDir, platform = process.platform, skipRealpath = false) {
  const rawRoots = resolveWorktreesRoots(homeDir, locations, userDataDir, platform)
  const roots = skipRealpath ? rawRoots : expandVariants(rawRoots)
  const lexIn = roots.some((r) => isPathWithin(lexical, r, platform) && normalizeKey(lexical, platform) !== normalizeKey(r, platform))
  const canIn = roots.some((r) => isPathWithin(canonical, r, platform) && normalizeKey(canonical, platform) !== normalizeKey(r, platform))
  return lexIn && canIn
}

function isInsideSealedVault(candidate, vaultRoots) {
  for (const vr of vaultRoots) {
    if (!isPathWithin(candidate, vr)) continue
    const rel = path.relative(normalizeKey(vr), normalizeKey(candidate))
    if (!rel) continue
    const first = rel.split(/[\\/]+/)[0]?.toLowerCase()
    if (first === 'sealed') return true
  }
  return false
}

/**
 * Validate a local path before handing it to `shell.showItemInFolder`.
 * Pure helper exported for desktop unit tests.
 */
function validateLocalRevealPath(rawPath, opts = {}) {
  const platform = opts.platform || process.platform
  const homeDir = opts.homeDir || os.homedir()
  const locations = opts.locations
  const userDataDir = typeof opts.userDataDir === 'string' && opts.userDataDir.trim() ? opts.userDataDir.trim() : undefined
  const pathMod = platform === 'win32' ? path.win32 : path

  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.length > 4096 || ASCII_CONTROL_RE.test(rawPath)) {
    throw makeRevealError('E_VALIDATION', 'path must be a non-empty path without control characters')
  }
  const trimmed = rawPath.trim()
  if (UNC_OR_DEVICE_PREFIX_RE.test(trimmed)) {
    throw makeRevealError('E_VALIDATION', 'UNC and device namespace paths are not allowed')
  }
  if (trimmed.split(/[\\/]+/).includes('..')) {
    throw makeRevealError('E_VALIDATION', "path must not contain '..'")
  }
  let expanded = trimmed
  if (trimmed === '~') {
    expanded = homeDir
  } else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    expanded = pathMod.join(homeDir, trimmed.slice(2))
  }
  if (UNC_OR_DEVICE_PREFIX_RE.test(expanded)) {
    throw makeRevealError('E_VALIDATION', 'UNC and device namespace paths are not allowed')
  }
  if (platform === 'win32') {
    if (!WIN_DRIVE_ABS_RE.test(expanded)) {
      throw makeRevealError('E_VALIDATION', 'Windows path must be a drive-letter absolute path')
    }
  } else if (!pathMod.isAbsolute(expanded)) {
    throw makeRevealError('E_VALIDATION', 'path must be an absolute path')
  }
  if (expanded.split(/[\\/]+/).includes('..')) {
    throw makeRevealError('E_VALIDATION', "path must not contain '..'")
  }
  const lexical = pathMod.normalize(expanded)
  if (ASCII_CONTROL_RE.test(lexical) || UNC_OR_DEVICE_PREFIX_RE.test(lexical)) {
    throw makeRevealError('E_VALIDATION', 'path contains invalid characters or unsupported UNC prefix')
  }
  if (platform === 'win32' && (!WIN_DRIVE_ABS_RE.test(lexical) || lexical.includes('"'))) {
    throw makeRevealError('E_VALIDATION', 'path contains invalid characters')
  }

  const canonical = opts.skipRealpath ? lexical : canonicalizePath(lexical)
  if (UNC_OR_DEVICE_PREFIX_RE.test(canonical) || (platform === 'win32' && !WIN_DRIVE_ABS_RE.test(canonical))) {
    throw makeRevealError('E_VALIDATION', 'resolved path must not point to a UNC or device namespace')
  }
  const candidates = lexical === canonical ? [canonical] : [lexical, canonical]
  const inIsolatedWorktree = isStrictIsolatedWorktreePath(
    lexical,
    canonical,
    homeDir,
    locations,
    userDataDir,
    platform,
    Boolean(opts.skipRealpath),
  )

  for (const c of candidates) {
    const posixLike = c.replace(/\\/g, '/')
    if (PROC_SECRET_RE.test(posixLike)) {
      throw makeRevealError('E_FORBIDDEN', 'access to sensitive system path is forbidden')
    }
  }

  const sysDenied = opts.skipRealpath ? SENSITIVE_SYSTEM_PATHS : expandVariants(SENSITIVE_SYSTEM_PATHS)
  for (const c of candidates) {
    for (const root of sysDenied) {
      if (isPathWithin(c, root, platform)) {
        throw makeRevealError('E_FORBIDDEN', 'access to sensitive system path is forbidden')
      }
    }
  }

  const homeRoots = opts.skipRealpath ? [homeDir] : expandVariants([homeDir, os.homedir()])
  for (const h of homeRoots) {
    for (const rel of SENSITIVE_HOME_REL_PATHS) {
      if (rel === '.anywhereai' && inIsolatedWorktree) continue
      const deniedRoot = pathMod.join(h, rel)
      for (const c of candidates) {
        if (isPathWithin(c, deniedRoot, platform)) {
          throw makeRevealError('E_FORBIDDEN', `access to sensitive path ${rel} is forbidden`)
        }
      }
    }
  }

  const wsVariants = locations?.workspace?.path
    ? (opts.skipRealpath ? [locations.workspace.path] : expandVariants([locations.workspace.path]))
    : []
  const rawRuntimeDirs = [
    locations?.home?.path,
    locations?.shellData?.path,
    userDataDir,
  ].filter((d) => {
    if (!d) return false
    const dv = opts.skipRealpath ? [d] : expandVariants([d])
    return !wsVariants.some((w) => dv.some((dr) => isPathWithin(w, dr, platform)))
  })
  const runtimeDenied = opts.skipRealpath ? rawRuntimeDirs : expandVariants(rawRuntimeDirs)
  if (!inIsolatedWorktree) {
    for (const c of candidates) {
      for (const root of runtimeDenied) {
        if (isPathWithin(c, root, platform)) {
          throw makeRevealError('E_FORBIDDEN', 'access to AnywhereAI runtime state is forbidden')
        }
      }
    }
  }
  if (locations?.vault?.path) {
    const vaultRoots = opts.skipRealpath ? [locations.vault.path] : expandVariants([locations.vault.path])
    for (const c of candidates) {
      if (isInsideSealedVault(c, vaultRoots)) {
        throw makeRevealError('E_FORBIDDEN', 'access to sealed Vault documents is forbidden')
      }
    }
  }

  if (!opts.skipStat) {
    try {
      fs.statSync(canonical)
    } catch (e) {
      const code = e && e.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw makeRevealError('E_NOT_FOUND', 'file or directory does not exist')
      }
      if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') {
        throw makeRevealError('E_FORBIDDEN', 'permission denied')
      }
      throw makeRevealError('E_IO', e instanceof Error ? e.message : 'failed to inspect path')
    }
  }

  return {
    lexical,
    canonical: platform === 'win32' ? path.win32.normalize(canonical) : canonical,
  }
}

function registerLocalFileRevealIpc({
  app,
  ipcMain,
  shell,
  trusted,
  getLocalDeviceId,
  getLocations,
  platform = process.platform,
}) {
  ipcMain.handle('aa:fs:local-device-id', async (e) => {
    trusted(e)
    try {
      const id = typeof getLocalDeviceId === 'function' ? await getLocalDeviceId() : undefined
      return {
        ok: true,
        value: {
          deviceId: typeof id === 'string' && id.trim() ? id.trim() : null,
          platform,
        },
      }
    } catch {
      return { ok: true, value: { deviceId: null, platform } }
    }
  })

  ipcMain.handle('aa:fs:reveal', async (e, input) => {
    trusted(e)
    try {
      const rawPath = typeof input?.path === 'string' ? input.path : ''
      const requestedDeviceId = typeof input?.deviceId === 'string' ? input.deviceId.trim() : ''
      const localIdRaw = typeof getLocalDeviceId === 'function' ? await getLocalDeviceId() : undefined
      const localId = typeof localIdRaw === 'string' && localIdRaw.trim() ? localIdRaw.trim() : ''
      if (localId) {
        if (!requestedDeviceId || requestedDeviceId !== localId) {
          return {
            ok: false,
            error: {
              code: 'E_REMOTE_DEVICE',
              message: 'Target file belongs to a remote or unattributed device and cannot be opened in this computer’s file manager.',
            },
          }
        }
      } else if (requestedDeviceId || input?.liveConnected === true) {
        return {
          ok: false,
          error: {
            code: 'E_REMOTE_DEVICE',
            message: 'Target file belongs to a remote or unverified device and cannot be opened in this computer’s file manager.',
          },
        }
      }
      const homeDir = typeof app?.getPath === 'function' ? app.getPath('home') : os.homedir()
      let userDataDir
      if (typeof app?.getPath === 'function') {
        try { userDataDir = app.getPath('userData') } catch { /* ignore */ }
      }
      const locations = typeof getLocations === 'function' ? await getLocations().catch(() => undefined) : undefined
      const { canonical } = validateLocalRevealPath(rawPath, { homeDir, userDataDir, locations, platform })
      if (!shell || typeof shell.showItemInFolder !== 'function') {
        return { ok: false, error: { code: 'E_UNSUPPORTED_METHOD', message: 'OS file manager reveal is unavailable' } }
      }
      shell.showItemInFolder(canonical)
      return {
        ok: true,
        value: { revealed: true, path: canonical, platform },
      }
    } catch (err) {
      const code = typeof err?.code === 'string' && /^E_[A-Z_]+$/.test(err.code) ? err.code : 'E_IO'
      return {
        ok: false,
        error: {
          code,
          message: String(err && err.message ? err.message : err).slice(0, 400),
        },
      }
    }
  })
}

module.exports = {
  validateLocalRevealPath,
  registerLocalFileRevealIpc,
}
