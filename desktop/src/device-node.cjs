// Device node manager for the Electron main process (lazy start, health check, strict IPC allow-list).
// The page can call ONLY the channels listed in CHANNELS below, ONLY from the main window's top frame loading our own UI.
// Arguments are validated again inside the node package (Zod). The page never supplies a command line, an arbitrary path to
// read/write outside a validated data location, or a URL other than ws(s):// for pairing.
'use strict'
const path = require('node:path')
const { nodeDist, loadNodePackage, dshOptions } = require('./dsh-host.cjs')

const CHANNELS = Object.freeze([
  'aa:device:status', 'aa:device:pair', 'aa:device:start', 'aa:device:stop', 'aa:device:health', 'aa:device:dsh-start', 'aa:device:dsh-stop',
  'aa:storage:get', 'aa:storage:validate', 'aa:storage:move', 'aa:storage:reveal',
])
const KEYS = new Set(['home', 'vault', 'workspace', 'shellData'])

const BUILTIN_DSH_IDS = new Set(['dsh', 'ds-bot'])
function isAllowedConfiguredAgent(entry) {
  if (!entry || typeof entry !== 'object') return false
  const normId = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : ''
  if (BUILTIN_DSH_IDS.has(normId) && entry.kind !== 'super') return false
  return true
}
function sanitizeConfiguredAgents(list) {
  if (!Array.isArray(list)) return list
  return list.filter(isAllowedConfiguredAgent)
}
function sanitizeConfiguredAgentsInPlace(list) {
  if (!Array.isArray(list)) return list
  for (let i = list.length - 1; i >= 0; i--) {
    if (!isAllowedConfiguredAgent(list[i])) list.splice(i, 1)
  }
  return list
}

/**
 * @param {{ app: import('electron').App, ipcMain: import('electron').IpcMain, dialog: import('electron').Dialog, shell: import('electron').Shell,
 *           getWindow: () => import('electron').BrowserWindow | null, isAppUrl: (url: string) => boolean, dshInstallDir?: string }} deps
 */
function registerDeviceIpc(deps) {
  const { app, ipcMain, dialog, shell, getWindow, isAppUrl, diagnostics } = deps
  const nodeLogger = diagnostics?.createNodeLogger ? diagnostics.createNodeLogger('node') : undefined
  const dshLogger = diagnostics?.createNodeLogger ? diagnostics.createNodeLogger('dsh') : undefined
  const safeConfiguredAgents = typeof deps.setup?.configuredAgents === 'function'
    ? () => sanitizeConfiguredAgentsInPlace(deps.setup.configuredAgents())
    : undefined
  let managerPromise
  const manager = () => {
    if (!managerPromise) {
      managerPromise = (async () => {
        const mod = await loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged))
        return mod.createDeviceManager({
          userDataDir: app.getPath('userData'), programDir: path.dirname(app.getAppPath()), appVersion: app.getVersion(), platform: process.platform,
          homeDir: app.getPath('home'),
          ...(nodeLogger ? { log: nodeLogger } : {}),
          env: deps.setup?.managerEnv ?? process.env, credentialStore: deps.setup?.credentials, configuredAgents: safeConfiguredAgents, ...(deps.setup?.botHost ? { botHost: deps.setup.botHost } : {}), ...(deps.setup?.onMcpSync ? { onMcpSync: deps.setup.onMcpSync } : {}), ...(deps.setup?.capabilities ? { capabilities: deps.setup.capabilities } : {}), discovery: () => deps.setup?.discoveryConfig?.(), ...(deps.setup?.nodeMeta ? { nodeMeta: deps.setup.nodeMeta } : {}), vaultSync: deps.setup?.vaultSync, dsh: dshOptions({ dshInstallDir: deps.dshInstallDir || process.env.AA_DSH_INSTALL, ...(dshLogger ? { log: dshLogger } : {}) }),
        })
      })().catch((err) => {
        diagnostics?.log?.('node', 'error', 'device_manager.init_failed', { error: err })
        managerPromise = undefined
        throw err
      })
    }
    return managerPromise
  }

  // Main window, top frame, our own origin only (patterned on DS-Bot's assertWindow).
  const assertWindow = (e) => {
    const w = getWindow()
    if (!w || w.isDestroyed() || e.sender !== w.webContents || e.senderFrame !== w.webContents.mainFrame || !isAppUrl(e.senderFrame.url)) throw new Error('forbidden')
  }
  const handle = (channel, fn) => ipcMain.handle(channel, async (e, ...args) => {
    assertWindow(e)
    try { return { ok: true, value: await fn(...args) } } catch (err) {
      return { ok: false, error: { message: String(err && err.message ? err.message : err).slice(0, 500), ...(err && err.problem ? { problem: String(err.problem), detail: err.detail ? String(err.detail).slice(0, 200) : undefined } : {}) } }
    }
  })

  handle('aa:device:status', async () => (await manager()).status())
  handle('aa:device:pair', async (input) => (await manager()).pair(input))
  handle('aa:device:start', async () => (await manager()).start())
  handle('aa:device:stop', async () => (await manager()).stop())
  handle('aa:device:health', async () => (await manager()).health())
  handle('aa:device:dsh-start', async () => (await manager()).dshStart())
  handle('aa:device:dsh-stop', async () => (await manager()).dshStop())
  handle('aa:storage:get', async () => (await manager()).storage.get())
  handle('aa:storage:validate', async (input) => (await manager()).storage.validate(input))
  handle('aa:storage:move', async (input) => {
    // No path from the page = let the user pick one in a native dialog (the page never needs to know real paths to ask).
    let target = input
    if (input && typeof input === 'object' && typeof input.path !== 'string') {
      const r = await dialog.showOpenDialog(getWindow(), { properties: ['openDirectory', 'createDirectory'] })
      if (r.canceled || !r.filePaths[0]) return { cancelled: true }
      target = { key: input.key, path: r.filePaths[0] }
    }
    await deps.setup?.beforeStorageMove(target?.key)
    try { return await (await manager()).moveStorage(target) } finally { await deps.setup?.afterStorageMove(target?.key) }
  })
  handle('aa:storage:reveal', async (input) => {
    if (!input || !KEYS.has(input.key)) throw new Error('unknown location')
    const dir = (await manager()).storage.resolve()[input.key].path // only a resolved location can be revealed, never a page-supplied path
    shell.showItemInFolder(dir)
    return { revealed: true }
  })

  return {
    CHANNELS,
    manager,
    hasManager: () => Boolean(managerPromise),
    shutdown: async () => {
      const p = managerPromise
      if (!p) return
      const m = await p.catch(() => undefined)
      await m?.stop?.().catch(() => undefined)
    },
  }
}

module.exports = { registerDeviceIpc, CHANNELS, sanitizeConfiguredAgents }
