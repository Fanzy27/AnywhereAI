// AnywhereAI desktop shell (Electron): macOS / Windows / Linux.
// This shell hosts the web UI and adds what a browser can't: tray, global shortcut, native notifications, dock badge, single instance.
// It is also the window chrome: the OS title bar is hidden and the web UI draws one continuous drag strip at the top
// (macOS traffic lights / Windows-Linux caption buttons blend into it — see docs/shell-cache-titlebar.md).
// Later it also hosts the device node (tools the Super Agent can call on this computer) — see design doc §3.2.
const { app, BrowserWindow, Menu, Notification, Tray, globalShortcut, ipcMain, nativeImage, nativeTheme, powerMonitor, screen, shell, session, dialog, safeStorage, clipboard, systemPreferences, desktopCapturer } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { registerDeviceIpc } = require('./device-node.cjs')
const { createSetupRuntime } = require('./setup.cjs')
const { createBootstrapAgentManager } = require('./bootstrap-agent.cjs')
const { applyPackagedUiCsp, resolveDevOrigin } = require('./csp.cjs')
const { installMicrophonePermissions } = require('./microphone-permissions.cjs')
const { registerLocalSpeechIpc } = require('./local-speech.cjs')
const { createDesktopPetManager } = require('./desktop-pet.cjs')
const { createTrayPopoverManager } = require('./tray-popover.cjs')

// The UI keeps polling the hub's waiting list while the window is hidden/minimised (that is when a reminder matters).
// Chromium throttles background timers and backgrounds occluded renderers by default — turn both off for this shell.
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
if (process.env.AA_SHELL_DATA) app.setPath('userData', process.env.AA_SHELL_DATA)
let uiOrigin
const DEV = process.argv.includes('--dev')
const DEV_URL = process.env.AA_DEV_URL || 'http://127.0.0.1:5180/'
const SHORTCUT = process.env.AA_CAPTURE_SHORTCUT || 'CommandOrControl+Shift+Space'
const WEB_INDEX = app.isPackaged ? path.join(process.resourcesPath, 'web', 'index.html') : path.join(__dirname, '..', '..', 'web', 'dist', 'index.html')
const BUILD = path.join(__dirname, '..', 'build')

// Chrome geometry. Keep in sync with web/src/lib/native.ts (it only uses what the preload reports) and shell.css (--strip-h).
const MAC = process.platform === 'darwin'
const STRIP_H = 34                 // height of the web drag strip == window controls overlay height
const INSET_LEFT = MAC ? 78 : 8    // macOS: clear the traffic lights (x=14 + 3 × 12px + 2 × 8px + gap)
const INSET_RIGHT = MAC ? 8 : 146  // Windows/Linux: clear the caption buttons drawn by titleBarOverlay (3 × ~46px + slack)

let win = null
let trayPopover = null
let desktopPet = null
let quitting = false
let overlayTheme = { color: '#ededed', symbolColor: '#141414' }
let pendingDeepLink = null

const extractDeepLinkFromArgv = (argv = []) => {
  for (const arg of argv) {
    if (typeof arg === 'string' && /^anywhereai:\/\//i.test(arg.trim())) {
      return arg.trim().slice(0, 2048)
    }
  }
  return null
}

function deliverDeepLink(rawUrl) {
  const url = typeof rawUrl === 'string' ? rawUrl.trim().slice(0, 2048) : ''
  if (!/^anywhereai:\/\//i.test(url)) return
  pendingDeepLink = url
  if (win && !win.isDestroyed()) {
    showWindow()
    if (!win.webContents.isLoading()) {
      win.webContents.send('aa:deep-link', url)
    }
  }
}

pendingDeepLink = extractDeepLinkFromArgv(process.argv)

// Register `anywhereai://` protocol so server installers & external AI Agents can trigger 1-click pairing.
try {
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('anywhereai', process.execPath, [path.resolve(process.argv[1])])
  } else {
    app.setAsDefaultProtocolClient('anywhereai')
  }
} catch { /* non-fatal on headless/sandboxed OS */ }

app.on('open-url', (event, url) => {
  event.preventDefault()
  deliverDeepLink(url)
})

// ---------- single instance ----------
const allowMultiInstance = process.env.AA_ALLOW_MULTI_INSTANCE === '1' && Boolean(process.env.AA_SHELL_DATA)
if (!allowMultiInstance) {
  if (!app.requestSingleInstanceLock()) { app.quit() } else {
    app.on('second-instance', (_event, commandLine) => {
      const link = extractDeepLinkFromArgv(commandLine)
      if (link) deliverDeepLink(link)
      else showWindow()
    })
  }
}

// ---------- window state (remember size/position/full-screen) ----------
const stateFile = () => path.join(app.getPath('userData'), 'window-state.json')
const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) } catch { return {} } }
let saveStateTimer = null
let pendingStatePayload = null
let stateWriteChain = Promise.resolve()
const snapshotWindowState = () => {
  if (!win || win.isDestroyed() || win.isMinimized()) return null
  // getNormalBounds() is the restored size (not the maximised/full-screen one), so it is safe to record in any state.
  return JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized(), fullscreen: win.isFullScreen() })
}
const flushStateAsync = () => {
  if (saveStateTimer) { clearTimeout(saveStateTimer); saveStateTimer = null }
  const payload = pendingStatePayload ?? snapshotWindowState()
  pendingStatePayload = null
  if (!payload) return
  const target = stateFile()
  stateWriteChain = stateWriteChain.then(() => fs.promises.writeFile(target, payload).catch(() => undefined))
}
const flushStateSync = () => {
  if (saveStateTimer) { clearTimeout(saveStateTimer); saveStateTimer = null }
  const payload = pendingStatePayload ?? snapshotWindowState()
  pendingStatePayload = null
  if (!payload) return
  try { fs.writeFileSync(stateFile(), payload) } catch { /* best effort */ }
}
const saveState = (immediate = false) => {
  const payload = snapshotWindowState()
  if (!payload) return
  pendingStatePayload = payload
  if (immediate) {
    flushStateAsync()
    return
  }
  if (saveStateTimer) clearTimeout(saveStateTimer)
  saveStateTimer = setTimeout(flushStateAsync, 250)
}
// A saved position can point at a monitor that is gone: drop the coordinates and let the OS place the window.
const onScreen = (b) => screen.getAllDisplays().some(({ workArea: a }) =>
  b.x + b.width > a.x + 80 && b.x < a.x + a.width - 80 && b.y + b.height > a.y + 40 && b.y < a.y + a.height - 40)

const isAppUrl = (url) => { try { const u = new URL(url); return u.origin === uiOrigin || (DEV && u.origin === new URL(DEV_URL).origin) } catch { return false } }

function createWindow() {
  const st = readState()
  const placeable = Number.isFinite(st.x) && Number.isFinite(st.y) && onScreen(st)
  const winIcon = !MAC ? path.join(BUILD, 'icon.png') : undefined
  win = new BrowserWindow({
    width: st.width || 1280, height: st.height || 820, x: placeable ? st.x : undefined, y: placeable ? st.y : undefined,
    minWidth: 380, minHeight: 560, show: false, title: 'AnywhereAI', backgroundColor: overlayTheme.color,
    ...(winIcon ? { icon: winIcon } : {}),
    // Frameless chrome: the UI draws the top strip; the OS keeps its window buttons.
    titleBarStyle: MAC ? 'hiddenInset' : 'hidden',
    ...(MAC ? { trafficLightPosition: { x: 14, y: 11 } }
      : { titleBarOverlay: { color: overlayTheme.color, symbolColor: overlayTheme.symbolColor, height: STRIP_H } }),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  })
  if (st.maximized) win.maximize()
  if (st.fullscreen) win.setFullScreen(true)
  win.once('ready-to-show', () => win.show())

  // Navigation lock: the window may only ever show our own UI. Everything else opens in the system browser.
  win.webContents.on('will-navigate', (e, url) => { if (!isAppUrl(url)) { e.preventDefault(); openExternal(url) } })
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' } })
  win.webContents.on('console-message', (_event, _level, message) => {
    // Electron reports only safe diagnostics; never echo user messages or secrets.
    if (/Uncaught|Maximum update depth|Minified React error|Refused to/.test(message))
      console.error('E_RENDERER_FAILURE')
  })

  win.on('resize', () => saveState(false)); win.on('move', () => saveState(false)); win.on('maximize', () => saveState(true)); win.on('unmaximize', () => saveState(true))
  // Suppress Desktop Pet proactive alert popups while the main window is focused/open in foreground.
  win.on('focus', () => { desktopPet?.syncMainWindowFocus?.() })
  win.on('blur', () => { desktopPet?.syncMainWindowFocus?.() })
  win.on('show', () => { desktopPet?.syncMainWindowFocus?.() })
  win.on('restore', () => { desktopPet?.syncMainWindowFocus?.() })
  // Keep Desktop Pet permanently pinned on top whenever the main window minimizes or hides.
  win.on('minimize', () => { desktopPet?.syncMainWindowFocus?.({ immediateUnsuppress: true }); setTimeout(() => desktopPet?.ensureOnTop?.(), 40) })
  win.on('hide', () => { desktopPet?.syncMainWindowFocus?.({ immediateUnsuppress: true }); setTimeout(() => desktopPet?.ensureOnTop?.(), 40) })
  // Full screen changes the traffic-light inset (it disappears), so the UI has to know.
  win.on('enter-full-screen', () => { saveState(true); win.webContents.send('aa:fullscreen', true); desktopPet?.ensureOnTop?.() })
  win.on('leave-full-screen', () => { saveState(true); win.webContents.send('aa:fullscreen', false); desktopPet?.ensureOnTop?.() })
  // Close = hide to tray (the assistant keeps running); Quit from tray/menu really exits.
  win.on('close', (e) => { flushStateSync(); if (!quitting && process.platform !== 'darwin' && trayPopover?.getTray?.()) { e.preventDefault(); win.hide() } })
  win.on('closed', () => { win = null; desktopPet?.syncMainWindowFocus?.({ immediateUnsuppress: true }) })

  if (DEV) win.loadURL(DEV_URL); else win.loadURL(uiOrigin)
  return win
}

function showWindow(hash) {
  if (!win) createWindow()
  if (win.isMinimized()) win.restore()
  win.show(); win.focus()
  if (hash) navigate(hash)
}
const navigate = (hash) => win?.webContents.send('aa:navigate', hash)
const capture = () => { showWindow(); win.webContents.send('aa:capture') }

function openExternal(url) { try { const u = new URL(url); if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:') shell.openExternal(url) } catch { /* ignore malformed */ } }

function loadBuildImage(file, file2x) {
  const unpacked = path.join(BUILD.replace(/app\.asar([/\\]|$)/, 'app.asar.unpacked$1'), file)
  let img = nativeImage.createFromPath(fs.existsSync(unpacked) ? unpacked : path.join(BUILD, file))
  if (img.isEmpty()) {
    try { img = nativeImage.createFromBuffer(fs.readFileSync(path.join(BUILD, file))) } catch { /* ignore */ }
  }
  if (!img.isEmpty() && file2x) {
    try {
      const buf2x = fs.readFileSync(path.join(BUILD, file2x))
      img.addRepresentation({ scaleFactor: 2.0, buffer: buf2x })
    } catch { /* optional @2x */ }
  }
  return img
}

// ---------- tray (macOS menu bar notification icon + anchored popover / alert window) ----------
function createTray() {
  trayPopover?.createTray?.()
}

// ---------- IPC (validated: the page is untrusted input to main) ----------
ipcMain.on('aa:version', (e) => { e.returnValue = app.getVersion() })
ipcMain.on('aa:is-fullscreen', (e) => { e.returnValue = !!win && !win.isDestroyed() && win.isFullScreen() })
ipcMain.on('aa:toggle-maximize', () => { if (!win || win.isDestroyed()) return; win.isMaximized() ? win.unmaximize() : win.maximize() })
// Sync desktop window backing color (all platforms) and Windows/Linux OS caption buttons with the page theme.
ipcMain.on('aa:titlebar-overlay', (_e, opts) => {
  if (!win || win.isDestroyed()) return
  const color = /^#[0-9a-f]{3,8}$/i.test(String(opts?.color)) ? String(opts.color) : overlayTheme.color
  const symbolColor = /^#[0-9a-f]{3,8}$/i.test(String(opts?.symbolColor)) ? String(opts.symbolColor) : overlayTheme.symbolColor
  const height = Math.max(28, Math.min(72, Number(opts?.height) || STRIP_H))
  overlayTheme = { color, symbolColor }
  try { win.setBackgroundColor(color) } catch { /* older Electron */ }
  if (!MAC) {
    try { win.setTitleBarOverlay({ color, symbolColor, height }) } catch { /* older Electron */ }
  }
})
const activeOsNotifications = new Set()
ipcMain.handle('aa:notify', (_e, title, body, hash, meta) => {
  if (!Notification.isSupported()) return false
  const safeHash = typeof hash === 'string' && /^#\/[^\s\x00-\x1f]{0,480}$/.test(hash) ? hash : '#/inbox'
  const key = meta && typeof meta.key === 'string' ? meta.key.trim().slice(0, 180) : ''
  const tags = meta && Array.isArray(meta.tags)
    ? meta.tags.slice(0, 12).map((t) => String(t).trim().slice(0, 180)).filter(Boolean)
    : []
  const n = new Notification({ title, body, silent: false })
  const entry = { n, hash: safeHash, key, tags }
  activeOsNotifications.add(entry)
  n.on('close', () => { activeOsNotifications.delete(entry) })
  n.on('click', () => {
    activeOsNotifications.delete(entry)
    showWindow(safeHash)
  })
  n.show()
  return true
})
ipcMain.on('aa:tray:dismiss-os-notifs', (e, match) => {
  try { trusted(e) } catch { return }
  const all = Boolean(match?.all)
  const keySet = new Set(Array.isArray(match?.keys) ? match.keys.map((k) => String(k).trim()).filter(Boolean) : [])
  const hashSet = new Set(Array.isArray(match?.hashes) ? match.hashes.map((h) => String(h).trim()).filter(Boolean) : [])
  if (!all && keySet.size === 0 && hashSet.size === 0) return
  for (const entry of [...activeOsNotifications]) {
    if (
      all
      || (entry.key && keySet.has(entry.key))
      || (entry.hash && hashSet.has(entry.hash))
      || entry.tags.some((t) => keySet.has(t))
    ) {
      try { entry.n.close() } catch { /* ignore */ }
      activeOsNotifications.delete(entry)
    }
  }
})
ipcMain.on('aa:badge', (_e, n) => {
  const count = Math.max(0, Math.min(99, n | 0))
  if (process.platform === 'darwin' || process.platform === 'linux') app.setBadgeCount(count)
  trayPopover?.setFallbackBadge?.(count)
})
ipcMain.on('aa:open-external', (_e, url) => openExternal(url))
ipcMain.handle('aa:consume-deep-link', () => {
  const url = pendingDeepLink
  pendingDeepLink = null
  return url
})
// Copy buttons & copy-shortcut fallback use this when the renderer's async clipboard API is unavailable.
ipcMain.on('aa:clipboard-write', (_e, text) => { try { if (typeof text === 'string' && text.length <= 2000000) clipboard.writeText(text) } catch { /* ignore */ } })
// Device node + storage locations (aa.device.* / aa.storage.*): strict allow-list, main-window origin only; see device-node.cjs.
const devOrigin = DEV ? resolveDevOrigin({ dev: DEV, devUrl: DEV_URL }) : undefined
const setup = createSetupRuntime({
  app,
  safeStorage,
  webIndex: WEB_INDEX,
  getManager: () => deviceIpc.manager(),
  dev: DEV,
  devUrl: DEV_URL,
  devOrigin,
  onProvisionProgress: (evt) => {
    try { win?.webContents?.send('aa:setup:provision-progress', evt) } catch { /* window closed */ }
  },
  onSecretsChanged: () => {
    try { win?.webContents?.send('aa:secrets:changed') } catch { /* window closed */ }
  },
})
const bootstrapAgent = createBootstrapAgentManager({
  setup,
  emitEvent: (evt) => {
    try { win?.webContents?.send('aa:setup:bootstrap-event', evt) } catch { /* window closed */ }
  },
})
const deviceIpc = registerDeviceIpc({ app, ipcMain, dialog, shell, getWindow: () => win, isAppUrl, setup })
const trusted = e => { if (!win || e.sender !== win.webContents || e.senderFrame !== win.webContents.mainFrame || !isAppUrl(e.senderFrame.url)) throw new Error('forbidden') }
// Separate, sandboxed webpage guests for the right-side workspace. No app preload or credentials are shared.
require('./browser-host.cjs').registerBrowserIpc({ ipcMain, trusted, getWindow: () => win, isAppUrl })
require('./local-terminal.cjs').registerLocalTerminal({ ipcMain, trusted, app, getWindow: () => win })
// Device-local append-only session log (JSONL): the UI paints history from here and syncs only deltas.
require('./session-log.cjs').registerSessionLogIpc({ app, ipcMain, trusted })
// Device-local SenseVoice speech-to-text (audio never leaves this computer).
const localSpeech = registerLocalSpeechIpc({ app, ipcMain, dialog, shell, trusted, getWindow: () => win, systemPreferences })
// Always-on-top transparent Quiet Cat desktop pet (1+2 hybrid edge docking + Scheme B Spotlight & persistent alert card).
desktopPet = createDesktopPetManager({
  app,
  BrowserWindow,
  screen,
  ipcMain,
  dialog,
  desktopCapturer,
  clipboard,
  nativeImage,
  systemPreferences,
  shell,
  openExternal,
  trusted,
  getMainWindow: () => win,
  showWindow,
  capture,
  onConfigChange: () => { trayPopover?.handlePetConfigChange?.() },
})
// macOS menu bar (tray) icon badge, anchored arrival alert box, and quick-toggle popover (auto-paused when Desktop Pet is ON).
trayPopover = createTrayPopoverManager({
  app,
  BrowserWindow,
  Menu,
  Tray,
  nativeImage,
  nativeTheme,
  screen,
  ipcMain,
  trusted,
  getMainWindow: () => win,
  showWindow,
  capture,
  quitApp: () => { quitting = true; app.quit() },
  isPetEnabled: () => Boolean(desktopPet?.getConfig?.().enabled),
  togglePet: () => desktopPet?.toggle?.(),
  loadBuildImage,
  shortcut: SHORTCUT,
})
// Streaming file downloads into ~/Downloads with integrity check + reveal/open (strictly scoped to Hub/gateway URLs).
require('./downloads.cjs').registerDownloadIpc({
  app, ipcMain, shell, trusted, getWindow: () => win,
  getAllowedOrigins: () => {
    const out = []
    for (const raw of [uiOrigin, DEV ? DEV_URL : undefined, setup.gatewayTarget?.()]) {
      if (!raw) continue
      try { out.push(new URL(raw).origin) } catch { /* ignore */ }
    }
    return out
  },
})
for (const method of ['status', 'disconnect', 'startLocal', 'connectRemote', 'scanAgents', 'scanSshHosts', 'configureModel', 'syncModelToServer', 'listModels', 'enableAgents', 'openAssistant', 'disconnectAgent', 'joinRemote', 'probeServer', 'provisionServer', 'listCustomAcp', 'saveCustomAcp', 'deleteCustomAcp', 'getInteropPrefs', 'setInteropPrefs']) {
  ipcMain.handle('aa:setup:' + method, async (e, input) => {
    trusted(e)
    try {
      return { ok: true, value: await setup[method](input) }
    } catch (err) {
      const code = /^E_[A-Z_]+$/.test(err?.message) ? err.message : (typeof err?.code === 'string' && /^E_[A-Z_]+$/.test(err.code) ? err.code : 'E_SETUP_FAILED')
      return {
        ok: false,
        error: {
          code,
          message: String(err?.message || 'Setup failed').slice(0, 240),
          ...(typeof err?.phase === 'string' ? { phase: err.phase.slice(0, 40) } : {}),
          ...(typeof err?.detail === 'string' && err.detail ? { detail: err.detail.slice(0, 600) } : {}),
        },
      }
    }
  })
}
ipcMain.handle('aa:setup:pickSshKeyFile', async (e) => {
  trusted(e)
  try {
    const homeDir = app.getPath('home') || require('node:os').homedir()
    const sshDir = path.join(homeDir, '.ssh')
    const res = await dialog.showOpenDialog(win, {
      title: 'Select SSH private key',
      defaultPath: fs.existsSync(sshDir) ? sshDir : homeDir,
      properties: ['openFile', 'showHiddenFiles'],
    })
    if (res.canceled || !res.filePaths?.[0]) return { ok: true, value: { canceled: true } }
    return { ok: true, value: { canceled: false, path: res.filePaths[0] } }
  } catch (err) {
    return { ok: false, error: { code: 'E_PICKER_FAILED', message: String(err?.message || 'Picker failed').slice(0, 240) } }
  }
})
for (const [ipcName, fn] of [
  ['bootstrapStart', (input) => bootstrapAgent.start(input)],
  ['bootstrapSend', (input) => bootstrapAgent.send(input)],
  ['bootstrapStop', (input) => bootstrapAgent.stop(input)],
  ['bootstrapSubmitSecret', (input) => bootstrapAgent.submitSecret(input)],
  ['bootstrapConfirm', (input) => bootstrapAgent.submitConfirm(input)],
  ['bootstrapClose', (input) => bootstrapAgent.close(input)],
]) {
  ipcMain.handle('aa:setup:' + ipcName, async (e, input) => {
    trusted(e)
    try {
      return { ok: true, value: await fn(input) }
    } catch (err) {
      const code = /^E_[A-Z_]+$/.test(err?.message) ? err.message : 'E_SETUP_FAILED'
      return { ok: false, error: { code, message: String(err?.message || 'Bootstrap agent failed').slice(0, 240) } }
    }
  })
}
for (const method of ['list', 'probe', 'add', 'update', 'connect', 'disconnect', 'disconnectAgent', 'remove', 'removeByDeviceId']) {
  ipcMain.handle('aa:remote:' + method, async (e, input) => { trusted(e); try { return {ok:true,value:await setup.remote[method](input)} } catch(err) { return {ok:false,error:{code:/^E_[A-Z_]+$/.test(err.message)?err.message:(typeof err?.code==='string'&&/^E_[A-Z_]+$/.test(err.code)?err.code:'E_REMOTE_FAILED'),message:String(err?.message||'Remote relay failed').slice(0,240)}} } })
}
for (const method of ['get', 'set', 'remove']) ipcMain.on('aa:secrets:' + method, (e, ...args) => { try { trusted(e); e.returnValue = {ok:true,value:setup.secretStore[method](...args)} } catch { e.returnValue = {ok:false} } })

// Reminder bookkeeping (which pending requests the user was already told about). The UI's origin is a random loopback port,
// so localStorage is wiped on every launch; this file lives in userData instead so a request is announced exactly once.
function createAsyncJsonStore(fileFn, maxBytes) {
  let loaded = false
  let value = null
  let pending = null
  let writeChain = Promise.resolve()
  const persistAtomic = async (file, text) => {
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    await fs.promises.writeFile(tmp, text, { mode: 0o600 })
    await fs.promises.rename(tmp, file)
  }
  return {
    get() {
      if (loaded) return value
      loaded = true
      try { value = fs.readFileSync(fileFn(), 'utf8') } catch { value = null }
      return value
    },
    set(next) {
      if (typeof next !== 'string' || next.length > maxBytes) throw new Error('invalid')
      JSON.parse(next)
      loaded = true
      if (value === next) return true
      value = next
      pending = next
      const file = fileFn()
      writeChain = writeChain.then(async () => {
        if (pending === null) return
        const toWrite = pending
        pending = null
        try { await persistAtomic(file, toWrite) } catch { /* best effort */ }
      })
      return true
    },
    flushSync() {
      if (pending === null) return
      const toWrite = pending
      pending = null
      try {
        const file = fileFn()
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(`${file}.tmp`, toWrite, { mode: 0o600 })
        fs.renameSync(`${file}.tmp`, file)
      } catch { /* best effort */ }
    },
  }
}
const pendingSeenStore = createAsyncJsonStore(() => path.join(app.getPath('userData'), 'pending-seen.json'), 200000)
const prefsStore = createAsyncJsonStore(() => path.join(app.getPath('userData'), 'preferences.json'), 100000)
ipcMain.on('aa:pending-seen:get', (e) => { try { trusted(e); e.returnValue = pendingSeenStore.get() } catch { e.returnValue = null } })
ipcMain.on('aa:pending-seen:set', (e, value) => { try { trusted(e); e.returnValue = pendingSeenStore.set(value) } catch { e.returnValue = false } })

// Installation preferences survive changing loopback ports; only the fixed non-secret settings key is allowed.
ipcMain.on('aa:prefs:get', (e) => { try { trusted(e); e.returnValue = prefsStore.get() } catch { e.returnValue = null } })
ipcMain.on('aa:prefs:set', (e, value) => { try { trusted(e); e.returnValue = prefsStore.set(value) } catch { e.returnValue = false } })
// ---------- app menu (gives macOS the standard Edit/Window commands so copy/paste/⌘Q work) ----------
function buildMenu() {
  const mac = process.platform === 'darwin'
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Quick capture', accelerator: 'CommandOrControl+J', click: capture },
        mac
          ? { label: 'Close Window', accelerator: 'CommandOrControl+W', click: () => { if (win && !win.isDestroyed()) win.close() } }
          : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'togglefullscreen' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, ...(DEV ? [{ role: 'toggleDevTools' }] : [])] },
    {
      label: 'Window',
      submenu: [
        { label: 'Minimize', accelerator: 'CommandOrControl+M', click: () => { if (win && !win.isDestroyed()) win.minimize() } },
        { role: 'zoom' },
        ...(mac ? [{ type: 'separator' }, { role: 'front' }] : []),
      ],
    },
  ]))
}

// ---------- lifecycle ----------
app.whenReady().then(async () => {
  if (MAC && app.dock) {
    const dockIcon = loadBuildImage('icon.png')
    if (!dockIcon.isEmpty()) app.dock.setIcon(dockIcon)
  }
  // A package without the device runtime cannot load @anywhereai/node: say so instead of silently showing the
  // local computer as offline in the UI.
  const deviceRuntime = path.join(process.resourcesPath, 'runtime', 'node_modules', '@anywhereai', 'node', 'dist', 'index.js')
  if (app.isPackaged && !fs.existsSync(deviceRuntime)) {
    dialog.showErrorBox('AnywhereAI 安装包不完整', '缺少设备运行时（resources/runtime）。请重新安装完整版本；本次启动将退出。')
    app.quit()
    return
  }
  await setup.restoreAdapters()
  uiOrigin = await setup.startGateway()
  await setup.status().catch(() => undefined)
  // Scoped permissions: notifications, clipboard-sanitized-write, and audio-only microphone access
  // for the owned main window (triggering macOS systemPreferences.askForMediaAccess when needed).
  installMicrophonePermissions({ session: session.defaultSession, getWindow: () => win, isAppUrl, systemPreferences })
  // Tight CSP for the packaged UI: only own files, inline styles (React style props), data:/blob: images; preserve existing CSP & /api/ responses.
  if (!DEV) session.defaultSession.webRequest.onHeadersReceived((d, cb) => cb({ responseHeaders: applyPackagedUiCsp(d.responseHeaders, d.url) }))
  buildMenu(); createWindow(); createTray(); desktopPet.startIfEnabled()
  globalShortcut.register(SHORTCUT, capture)
  app.on('activate', () => showWindow())
  app.on('browser-window-blur', () => { setTimeout(() => desktopPet?.ensureOnTop?.(), 40) })
  let lastSystemWakeAt = 0
  const dispatchSystemWake = () => {
    const now = Date.now()
    // Coalesce back-to-back OS wake signals (e.g. macOS/Windows firing `resume` followed immediately by `unlock-screen`).
    if (now - lastSystemWakeAt < 500) return
    lastSystemWakeAt = now
    try { setup.wakeConnections?.() } catch { /* ignore */ }
    if (win && !win.isDestroyed()) {
      try { win.webContents.send('aa:system-resume') } catch { /* ignore */ }
    }
  }
  powerMonitor?.on?.('resume', dispatchSystemWake)
  powerMonitor?.on?.('unlock-screen', dispatchSystemWake)
})
let stopped = false
app.on('before-quit', e => { quitting = true; flushStateSync(); pendingSeenStore.flushSync(); prefsStore.flushSync(); if (stopped) return; e.preventDefault(); bootstrapAgent.closeAll(); trayPopover?.shutdown?.(); desktopPet?.shutdown?.(); localSpeech.shutdown(); void setup.shutdown().catch(() => undefined).finally(() => { stopped = true; app.quit() }) })
app.on('will-quit', () => globalShortcut.unregisterAll())
app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !trayPopover?.getTray?.()) app.quit() })
