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
  if (typeof inputCwd !== 'string' || !inputCwd.trim()) return home
  const trimmed = inputCwd.trim()
  const expanded = trimmed === '~'
    ? home
    : (trimmed.startsWith('~/') || trimmed.startsWith('~\\'))
      ? path.join(home, trimmed.slice(2))
      : trimmed
  return path.isAbsolute(expanded) && fs.existsSync(expanded) ? expanded : home
}

function fallbackAgentSearchDirs(home, env, platform) {
  if (platform === 'win32') {
    const localAppData = Object.entries(env).find(([k]) => k.toUpperCase() === 'LOCALAPPDATA')?.[1]?.trim() || path.join(home, 'AppData', 'Local')
    const appData = Object.entries(env).find(([k]) => k.toUpperCase() === 'APPDATA')?.[1]?.trim() || path.join(home, 'AppData', 'Roaming')
    return [
      path.join(home, '.local', 'bin'),
      path.join(home, '.gemini', 'bin'),
      path.join(localAppData, 'agy', 'bin'),
      path.join(home, 'AppData', 'Local', 'agy', 'bin'),
      path.join(home, '.opencode', 'bin'),
      path.join(home, '.kimi-code', 'bin'),
      path.join(home, '.kilo', 'bin'),
      path.join(home, '.grok', 'bin'),
      path.join(home, '.mimocode', 'bin'),
      path.join(home, '.hermes', 'bin'),
      path.join(appData, 'npm'),
      path.join(localAppData, 'pnpm'),
      path.join(home, '.volta', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.cargo', 'bin'),
      path.join(home, 'scoop', 'shims'),
      path.join(home, 'go', 'bin'),
      path.join(home, 'bin'),
    ]
  }
  return [
    path.join(home, '.local', 'bin'),
    path.join(home, '.gemini', 'bin'),
    path.join(home, '.gemini', 'antigravity', 'bin'),
    path.join(home, '.antigravity', 'antigravity', 'bin'),
    ...(platform === 'darwin' ? [path.join(home, 'Library', 'Application Support', 'Antigravity', 'bin')] : []),
    path.join(home, '.claude', 'local'),
    path.join(home, '.claude', 'bin'),
    path.join(home, '.codex', 'bin'),
    path.join(home, '.opencode', 'bin'),
    path.join(home, '.kimi-code', 'bin'),
    path.join(home, '.kimi', 'bin'),
    path.join(home, '.kilo', 'bin'),
    path.join(home, '.grok', 'bin'),
    path.join(home, '.mimocode', 'bin'),
    path.join(home, '.hermes', 'bin'),
    path.join(home, '.cursor', 'bin'),
    ...(platform === 'darwin' ? ['/Applications/Cursor.app/Contents/Resources/app/bin'] : []),
    path.join(home, '.codebuddy', 'bin'),
    path.join(home, '.qwen', 'bin'),
    path.join(home, '.goose', 'bin'),
    path.join(home, '.config', 'goose', 'bin'),
    path.join(home, '.kiro', 'bin'),
    path.join(home, '.cline', 'bin'),
    path.join(home, '.factory', 'bin'),
    path.join(home, '.omp', 'bin'),
    path.join(home, '.augment', 'bin'),
    path.join(home, '.qoder', 'bin'),
    path.join(home, '.local', 'share', 'devin', 'cli', '_versions', 'current', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, 'go', 'bin'),
    path.join(home, 'bin'),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/opt/homebrew/sbin'] : []),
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

async function resolveNodeSearchDirs(app, home, basePath) {
  try {
    const entry = nodeDist(process.resourcesPath, app.isPackaged)
    if (!fs.existsSync(entry)) return []
    const mod = await loadNodePackage(entry)
    if (typeof mod?.getSearchDirs !== 'function') return []
    return mod.getSearchDirs(home, { basePath, includeShellPath: true, existingOnly: true })
  } catch {
    return []
  }
}

function registerLocalTerminal({ ipcMain, trusted, app, getWindow }) {
  const pty = loadPty(app)
  const records = new Map() // id -> { proc, owner, sender }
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
    try { r.proc.kill() } catch { /* already gone */ }
  }

  ipcMain.handle('aa:terminal:open', async (event, input) => {
    trusted(event)
    return reply(async () => {
      if (!pty) throw Object.assign(new Error('E_TERMINAL_UNAVAILABLE'), { code: 'E_TERMINAL_UNAVAILABLE' })
      const id = String(input?.id ?? '')
      const cols = Math.max(10, Math.min(500, Number(input?.cols) || 80))
      const rows = Math.max(2, Math.min(300, Number(input?.rows) || 24))
      if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(id)) throw Object.assign(new Error('E_VALIDATION'), { code: 'E_VALIDATION' })
      const home = typeof app?.getPath === 'function' ? app.getPath('home') : os.homedir()
      const cwd = resolveTerminalCwd(input?.cwd, home)
      const shell = shellFor()
      const shellArgs = shellArgsFor(shell)
      const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
      const extraDirs = await resolveNodeSearchDirs(app, home, process.env[pathKey] ?? '')
      const env = buildLocalTerminalEnv({ baseEnv: process.env, home, extraDirs })
      const proc = pty.spawn(shell, shellArgs, { name: 'xterm-256color', cols, rows, cwd, env, encoding: 'utf8' })
      const record = { proc, owner: event.sender.id, sender: event.sender }
      records.set(id, record)
      proc.onData((data) => { try { if (!event.sender.isDestroyed()) event.sender.send('aa:terminal:data', { id, data }) } catch { /* window gone */ } })
      proc.onExit(({ exitCode, signal }) => {
        records.delete(id)
        try { if (!event.sender.isDestroyed()) event.sender.send('aa:terminal:exit', { id, exitCode, ...(signal ? { signal } : {}) }) } catch { /* window gone */ }
      })
      event.sender.once('destroyed', () => { for (const [key, r] of records) if (r.owner === event.sender.id) dispose(key) })
      return { terminalId: id, pid: proc.pid, shell, cwd, cols, rows }
    })
  })
  ipcMain.handle('aa:terminal:input', (event, input) => {
    trusted(event)
    return reply(() => { const r = owner(event, input?.id); r.proc.write(String(input?.data ?? '')); return { accepted: true } })
  })
  ipcMain.handle('aa:terminal:resize', (event, input) => {
    trusted(event)
    return reply(() => { const r = owner(event, input?.id); r.proc.resize(Math.max(10, Math.min(500, Number(input?.cols) || 80)), Math.max(2, Math.min(300, Number(input?.rows) || 24))); return { accepted: true } })
  })
  ipcMain.handle('aa:terminal:close', (event, input) => {
    trusted(event)
    return reply(() => { owner(event, input?.id); dispose(input.id); return { closed: true } })
  })
  // Window/main shutdown: never leave child shells behind.
  app.on('before-quit', () => { for (const id of [...records.keys()]) dispose(id) })
  return { disposeAll: () => { for (const id of [...records.keys()]) dispose(id) } }
}

module.exports = { registerLocalTerminal, buildLocalTerminalEnv, shellFor, shellArgsFor, resolveTerminalCwd }
