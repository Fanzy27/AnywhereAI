// Local device terminal: renderer <-> main-process PTY over IPC. Used when the session belongs to THIS computer,
// so keystrokes never travel renderer -> hub -> device -> hub -> renderer (the remote HTTP terminal path is correct
// for another machine's session, but it adds a 200 ms input debounce + a 300 ms output poll even on localhost).
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { nodeDist, loadNodePackage } = require('./dsh-host.cjs')

function loadPty(app) {
  const candidates = [
    app.isPackaged ? path.join(process.resourcesPath, 'runtime', 'node_modules', 'node-pty') : path.join(__dirname, '..', 'runtime', 'node_modules', 'node-pty'),
    path.join(__dirname, '..', 'node_modules', 'node-pty'),
  ]
  for (const p of candidates) {
    try { if (fs.existsSync(path.join(p, 'package.json'))) return require(p) } catch { /* try next */ }
  }
  return undefined
}

function shellFor(platform = process.platform, env = process.env) {
  if (platform === 'win32') return env.COMSPEC || 'powershell.exe'
  const sh = env.SHELL
  if (sh && fs.existsSync(sh)) return sh
  return platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
}

function shellArgsFor(shell, platform = process.platform) {
  if (platform !== 'darwin') return []
  const base = path.basename(shell || '').toLowerCase()
  return base === 'zsh' || base === 'bash' ? ['-l'] : []
}

function resolveTerminalCwd(inputCwd, home = os.homedir()) {
  if (typeof inputCwd !== 'string' || !inputCwd.trim() || inputCwd.includes('\0')) return home
  const trimmed = inputCwd.trim()
  const expanded = trimmed === '~'
    ? home
    : (trimmed.startsWith('~/') || trimmed.startsWith('~\\'))
      ? path.join(home, trimmed.slice(2))
      : trimmed
  if (!path.isAbsolute(expanded)) return home
  try {
    return fs.statSync(expanded).isDirectory() ? expanded : home
  } catch {
    return home
  }
}

function parseSemverTuple(name) {
  const m = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(name)
  if (!m) return [0, 0, 0]
  return [Number(m[1] ?? 0), Number(m[2] ?? 0), Number(m[3] ?? 0)]
}

function compareDescVersion(a, b) {
  const ta = parseSemverTuple(a)
  const tb = parseSemverTuple(b)
  for (let i = 0; i < 3; i++) {
    if (ta[i] !== tb[i]) return tb[i] - ta[i]
  }
  return b.localeCompare(a)
}

function listChildBinDirs(parentDir, filter, subSegments) {
  try {
    const entries = fs.readdirSync(parentDir)
      .filter(filter)
      .sort(compareDescVersion)
      .slice(0, 16)
    const out = []
    for (const entry of entries) {
      const candidate = path.join(parentDir, entry, ...subSegments)
      if (fs.existsSync(candidate)) out.push(candidate)
    }
    return out
  } catch {
    return []
  }
}

function fallbackAgentSearchDirs(home, env, platform) {
  if (platform === 'win32') {
    const localAppData = Object.entries(env).find(([k]) => k.toUpperCase() === 'LOCALAPPDATA')?.[1]?.trim() || path.join(home, 'AppData', 'Local')
    const appData = Object.entries(env).find(([k]) => k.toUpperCase() === 'APPDATA')?.[1]?.trim() || path.join(home, 'AppData', 'Roaming')
    const programFiles = Object.entries(env).find(([k]) => k.toUpperCase() === 'PROGRAMFILES')?.[1]?.trim() || 'C:\\Program Files'
    const programFilesX86 = Object.entries(env).find(([k]) => k.toUpperCase() === 'PROGRAMFILES(X86)')?.[1]?.trim() || 'C:\\Program Files (x86)'
    // Core user & toolchain fallback dirs (per-dialect ACP install dirs are resolved via `@anywhereai/node` `resolveNodeSearchDirs`)
    return [
      path.join(home, '.local', 'bin'),
      path.join(home, '.gemini', 'bin'),
      path.join(appData, 'npm'),
      path.join(localAppData, 'pnpm'),
      path.join(localAppData, 'Yarn', 'bin'),
      path.join(appData, 'fnm', 'aliases', 'default'),
      path.join(localAppData, 'mise', 'shims'),
      path.join(home, '.volta', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.cargo', 'bin'),
      path.join(home, 'scoop', 'shims'),
      path.join(home, 'go', 'bin'),
      path.join(home, 'bin'),
      path.join(programFiles, 'nodejs'),
      path.join(programFilesX86, 'nodejs'),
    ]
  }
  const pnpmHome = env.PNPM_HOME?.trim()
  const goPath = env.GOPATH?.trim()
  // Core user & system/toolchain fallback dirs (per-dialect ACP install dirs are resolved via `@anywhereai/node` `resolveNodeSearchDirs`)
  return [
    path.join(home, '.local', 'bin'),
    path.join(home, '.gemini', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.claude', 'bin'),
    path.join(home, '.codex', 'bin'),
    // JS/TS package & Node version managers
    ...(pnpmHome ? [pnpmHome] : []),
    platform === 'darwin' ? path.join(home, 'Library', 'pnpm') : path.join(home, '.local', 'share', 'pnpm'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.npm-packages', 'bin'),
    path.join(home, '.npm', 'bin'),
    path.join(home, '.yarn', 'bin'),
    path.join(home, '.config', 'yarn', 'global', 'node_modules', '.bin'),
    path.join(home, '.fnm', 'current', 'bin'),
    platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin')
      : path.join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.local', 'share', 'mise', 'shims'),
    path.join(home, '.nodenv', 'shims'),
    path.join(home, '.n', 'bin'),
    ...listChildBinDirs(path.join(home, '.nvm', 'versions', 'node'), (n) => /^v?\d+/.test(n), ['bin']),
    ...listChildBinDirs(
      platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support', 'fnm', 'node-versions')
        : path.join(home, '.local', 'share', 'fnm', 'node-versions'),
      (n) => /^v?\d+/.test(n),
      ['installation', 'bin'],
    ),
    ...listChildBinDirs(path.join(home, '.local'), (n) => /^node/i.test(n), ['bin']),
    // Other language toolchains & system package managers
    path.join(home, '.cargo', 'bin'),
    goPath ? path.join(goPath, 'bin') : path.join(home, 'go', 'bin'),
    path.join(home, '.pyenv', 'shims'),
    path.join(home, '.nix-profile', 'bin'),
    path.join(home, 'bin'),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/opt/local/bin'] : []),
    ...(platform === 'linux' ? ['/home/linuxbrew/.linuxbrew/bin', '/snap/bin'] : []),
    '/nix/var/nix/profiles/default/bin',
    '/usr/local/bin',
    '/usr/local/sbin',
  ]
}

function buildLocalTerminalEnv({
  baseEnv = process.env,
  home = os.homedir(),
  platform = process.platform,
  extraDirs = [],
  exists = fs.existsSync,
} = {}) {
  const env = { ...baseEnv, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'AnywhereAI' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_NO_ATTACH_CONSOLE
  const sep = platform === 'win32' ? ';' : ':'
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  const currentDirs = String(env[pathKey] ?? '').split(sep).map((s) => s.trim()).filter(Boolean)
  const fallbackDirs = fallbackAgentSearchDirs(home, env, platform).filter((dir) => {
    try { return exists(dir) } catch { return false }
  })
  const seen = new Set()
  const merged = []
  for (const dir of [...currentDirs, ...extraDirs, ...fallbackDirs]) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    merged.push(dir)
  }
  if (merged.length > 0) env[pathKey] = merged.join(sep)
  return env
}

let searchDirsCache = null

async function resolveNodeSearchDirs(app, home, basePath) {
  const key = `${app?.isPackaged ? '1' : '0'}\0${home}\0${basePath}`
  const now = Date.now()
  if (searchDirsCache && searchDirsCache.key === key && searchDirsCache.dirs.length > 0 && now - searchDirsCache.at < 30_000) {
    return searchDirsCache.dirs
  }
  try {
    const entry = nodeDist(process.resourcesPath, app.isPackaged)
    if (!fs.existsSync(entry)) return []
    const mod = await loadNodePackage(entry)
    if (typeof mod?.getSearchDirs !== 'function') return []
    const shellDirsCold = typeof mod.getCachedShellSearchDirs !== 'function'
      || mod.getCachedShellSearchDirs().length === 0
    if (shellDirsCold && typeof mod.refreshSearchDirs === 'function') {
      await mod.refreshSearchDirs().catch(() => undefined)
    }
    const dirs = await mod.getSearchDirs(home, { basePath, includeShellPath: true, existingOnly: true })
    if (Array.isArray(dirs) && dirs.length > 0) {
      searchDirsCache = { key, at: Date.now(), dirs }
      return dirs
    }
    return []
  } catch {
    return []
  }
}

const MAX_TERMINALS = 16
const MAX_TERMINAL_INPUT_CHARS = 1_048_576

function clampInt(val, min, max, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function buildSshRelayTerminalEnv(baseEnv = process.env, platform = process.platform) {
  const env = { TERM: 'xterm-256color', COLORTERM: 'truecolor' }
  const keys = platform === 'win32'
    ? ['PATH', 'HOME', 'USER', 'SSH_AUTH_SOCK', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP']
    : ['PATH', 'HOME', 'USER', 'SSH_AUTH_SOCK', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR']
  if (platform === 'win32') {
    const lowerMap = new Map(Object.entries(baseEnv).map(([k, v]) => [k.toLowerCase(), [k, v]]))
    for (const k of keys) {
      const hit = lowerMap.get(k.toLowerCase())
      if (hit && hit[1]) env[hit[0]] = hit[1]
    }
  } else {
    for (const k of keys) {
      if (baseEnv[k]) env[k] = baseEnv[k]
    }
  }
  return env
}

function registerLocalTerminal({ ipcMain, trusted, app, getWindow, getLocalDeviceId, resolveRelayTerminal, lazyPty = false }) {
  let ptyLoaded = !lazyPty
  let ptyCache = lazyPty ? undefined : loadPty(app)
  const getPty = () => {
    if (!ptyLoaded) {
      ptyLoaded = true
      ptyCache = loadPty(app)
    }
    return ptyCache
  }
  const records = new Map() // id -> { proc, owner, sender }
  const watchedSenders = new WeakSet()
  let quitting = false
  const reply = async (fn) => { try { return { ok: true, value: await fn() } } catch (e) { const code = typeof e?.code === 'string' && /^E_[A-Z_]+$/.test(e.code) ? e.code : 'E_TERMINAL_FAILED'; return { ok: false, error: { code } } } }
  const owner = (event, id) => {
    const r = records.get(String(id))
    if (!r || r.owner !== event.sender.id) throw Object.assign(new Error('E_NOT_FOUND'), { code: 'E_NOT_FOUND' })
    return r
  }
  const dispose = (id) => {
    const r = records.get(String(id))
    if (!r) return
    records.delete(String(id))
    try { r.flushOut?.() } catch { /* ignore */ }
    try { r.proc.kill() } catch { /* already gone */ }
  }

  ipcMain.handle('aa:terminal:can-direct', async (event, input) => {
    trusted(event)
    return reply(async () => {
      if (!getPty()) return { direct: false, kind: 'none' }
      const deviceId = typeof input?.deviceId === 'string' ? input.deviceId.trim() : ''
      if (!deviceId) return { direct: true, kind: 'local' }
      const localId = typeof getLocalDeviceId === 'function' ? await getLocalDeviceId() : undefined
      if (localId && localId === deviceId) return { direct: true, kind: 'local' }
      if (typeof resolveRelayTerminal === 'function') {
        const relay = await resolveRelayTerminal(deviceId)
        if (relay) return { direct: true, kind: 'ssh-relay', host: relay.host }
      }
      return { direct: false, kind: 'none' }
    })
  })

  ipcMain.handle('aa:terminal:open', async (event, input) => {
    trusted(event)
    return reply(async () => {
      const pty = getPty()
      if (!pty) throw Object.assign(new Error('E_TERMINAL_UNAVAILABLE'), { code: 'E_TERMINAL_UNAVAILABLE' })
      const id = String(input?.id ?? '')
      const cols = clampInt(input?.cols, 10, 500, 80)
      const rows = clampInt(input?.rows, 2, 300, 24)
      if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(id)) throw Object.assign(new Error('E_VALIDATION'), { code: 'E_VALIDATION' })
      const existing = records.get(id)
      if (!existing && records.size >= MAX_TERMINALS) {
        throw Object.assign(new Error('E_TERMINAL_LIMIT'), { code: 'E_TERMINAL_LIMIT' })
      }
      const requestedDeviceId = typeof input?.deviceId === 'string' ? input.deviceId.trim() : ''
      const localId = requestedDeviceId && typeof getLocalDeviceId === 'function' ? await getLocalDeviceId() : undefined
      let spawnCmd
      let spawnArgs
      let spawnOpts
      let shell
      let cwd
      let transport = 'local'
      if (requestedDeviceId && (!localId || requestedDeviceId !== localId)) {
        const relay = typeof resolveRelayTerminal === 'function'
          ? await resolveRelayTerminal(requestedDeviceId, input?.cwd)
          : undefined
        if (!relay) throw Object.assign(new Error('E_NOT_FOUND'), { code: 'E_NOT_FOUND' })
        // Direct Electron IPC -> local `ssh -tt` PTY for locally hosted SSH relays (zero Cloud Hub round-trip / zero HTTP polling).
        const sshEnv = buildSshRelayTerminalEnv(process.env)
        spawnCmd = relay.sshBinary
        spawnArgs = relay.sshArgs
        spawnOpts = { name: 'xterm-256color', cols, rows, cwd: process.cwd(), env: sshEnv, encoding: 'utf8' }
        shell = relay.shell
        cwd = relay.cwd
        transport = 'ssh-relay'
      } else {
        const home = typeof app?.getPath === 'function' ? app.getPath('home') : os.homedir()
        cwd = resolveTerminalCwd(input?.cwd, home)
        shell = shellFor()
        const shellArgs = shellArgsFor(shell)
        const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
        const extraDirs = await resolveNodeSearchDirs(app, home, process.env[pathKey] ?? '')
        const env = buildLocalTerminalEnv({ baseEnv: process.env, home, extraDirs })
        spawnCmd = shell
        spawnArgs = shellArgs
        spawnOpts = { name: 'xterm-256color', cols, rows, cwd, env, encoding: 'utf8' }
      }
      if (quitting || event.sender.isDestroyed?.()) {
        throw Object.assign(new Error('E_TERMINAL_FAILED'), { code: 'E_TERMINAL_FAILED' })
      }
      if (records.has(id)) dispose(id)
      else if (records.size >= MAX_TERMINALS) {
        throw Object.assign(new Error('E_TERMINAL_LIMIT'), { code: 'E_TERMINAL_LIMIT' })
      }
      const proc = pty.spawn(spawnCmd, spawnArgs, spawnOpts)
      let pendingOut = ''
      let flushTimer = null
      let lastImmediateAt = 0
      const flushOut = () => {
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
        if (!pendingOut) return
        const chunk = pendingOut
        pendingOut = ''
        lastImmediateAt = Date.now()
        try { if (!event.sender.isDestroyed()) event.sender.send('aa:terminal:data', { id, data: chunk }) } catch { /* window gone */ }
      }
      const record = { proc, owner: event.sender.id, sender: event.sender, flushOut: () => { if (flushTimer) { clearTimeout(flushTimer); flushTimer = null } pendingOut = '' } }
      records.set(id, record)
      proc.onData((data) => {
        if (!data) return
        const now = Date.now()
        if (!pendingOut && !flushTimer && now - lastImmediateAt >= 4) {
          // Leading-edge immediate send: 0 ms latency for interactive keystroke echo.
          lastImmediateAt = now
          try { if (!event.sender.isDestroyed()) event.sender.send('aa:terminal:data', { id, data }) } catch { /* window gone */ }
          return
        }
        pendingOut += data
        if (pendingOut.length >= 16384) {
          flushOut()
        } else if (!flushTimer) {
          flushTimer = setTimeout(flushOut, 4)
        }
      })
      proc.onExit(({ exitCode, signal }) => {
        flushOut()
        if (records.get(id) === record) records.delete(id)
        try { if (!event.sender.isDestroyed()) event.sender.send('aa:terminal:exit', { id, exitCode, ...(signal ? { signal } : {}) }) } catch { /* window gone */ }
      })
      if (!watchedSenders.has(event.sender)) {
        watchedSenders.add(event.sender)
        event.sender.once('destroyed', () => { for (const [key, r] of [...records.entries()]) if (r.owner === event.sender.id) dispose(key) })
      }
      return { terminalId: id, pid: proc.pid, shell, cwd, cols, rows, transport }
    })
  })
  ipcMain.handle('aa:terminal:input', (event, input) => {
    trusted(event)
    return reply(() => {
      const r = owner(event, input?.id)
      const data = String(input?.data ?? '')
      if (data.length > MAX_TERMINAL_INPUT_CHARS) throw Object.assign(new Error('E_VALIDATION'), { code: 'E_VALIDATION' })
      r.proc.write(data)
      return { accepted: true }
    })
  })
  ipcMain.handle('aa:terminal:resize', (event, input) => {
    trusted(event)
    return reply(() => {
      const r = owner(event, input?.id)
      r.proc.resize(clampInt(input?.cols, 10, 500, 80), clampInt(input?.rows, 2, 300, 24))
      return { accepted: true }
    })
  })
  ipcMain.handle('aa:terminal:close', (event, input) => {
    trusted(event)
    return reply(() => { owner(event, input?.id); dispose(input.id); return { closed: true } })
  })
  // Window/main shutdown: never leave child shells behind.
  app.on('before-quit', () => { quitting = true; for (const id of [...records.keys()]) dispose(id) })
  return { disposeAll: () => { quitting = true; for (const id of [...records.keys()]) dispose(id) } }
}

module.exports = { registerLocalTerminal, buildLocalTerminalEnv, buildSshRelayTerminalEnv, fallbackAgentSearchDirs, shellFor, shellArgsFor, resolveTerminalCwd }
