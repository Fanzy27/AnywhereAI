// Local device terminal: renderer <-> main-process PTY over IPC. Used when the session belongs to THIS computer,
// so keystrokes never travel renderer -> hub -> device -> hub -> renderer (the remote HTTP terminal path is correct
// for another machine's session, but it adds a 200 ms input debounce + a 300 ms output poll even on localhost).
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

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

function shellFor() {
  if (process.platform === 'win32') return process.env.COMSPEC || 'powershell.exe'
  const sh = process.env.SHELL
  if (sh && fs.existsSync(sh)) return sh
  return process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
}

function cleanEnv() {
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'AnywhereAI' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_NO_ATTACH_CONSOLE
  return env
}

function registerLocalTerminal({ ipcMain, trusted, app, getWindow }) {
  const pty = loadPty(app)
  const records = new Map() // id -> { proc, owner, sender }
  const reply = (fn) => { try { return { ok: true, value: fn() } } catch (e) { const code = typeof e?.code === 'string' && /^E_[A-Z_]+$/.test(e.code) ? e.code : 'E_TERMINAL_FAILED'; return { ok: false, error: { code } } } }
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

  ipcMain.handle('aa:terminal:open', (event, input) => {
    trusted(event)
    return reply(() => {
      if (!pty) throw Object.assign(new Error('E_TERMINAL_UNAVAILABLE'), { code: 'E_TERMINAL_UNAVAILABLE' })
      const id = String(input?.id ?? '')
      const cols = Math.max(10, Math.min(500, Number(input?.cols) || 80))
      const rows = Math.max(2, Math.min(300, Number(input?.rows) || 24))
      if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(id)) throw Object.assign(new Error('E_VALIDATION'), { code: 'E_VALIDATION' })
      let cwd = typeof input?.cwd === 'string' && path.isAbsolute(input.cwd) && fs.existsSync(input.cwd) ? input.cwd : os.homedir()
      let shell = shellFor()
      const proc = pty.spawn(shell, [], { name: 'xterm-256color', cols, rows, cwd, env: cleanEnv(), encoding: 'utf8' })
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

module.exports = { registerLocalTerminal }
