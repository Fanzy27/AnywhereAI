// AnywhereAI desktop shell (Electron): macOS / Windows / Linux.
// This shell hosts the web UI and adds what a browser can't: tray, global shortcut, native notifications, dock badge, single instance.
// Later it also hosts the device node (tools the Super Agent can call on this computer) — see design doc §3.2.
const { app, BrowserWindow, Menu, Notification, Tray, globalShortcut, ipcMain, nativeImage, shell, session } = require('electron')
const path = require('node:path')
const fs = require('node:fs')

const DEV = process.argv.includes('--dev')
const DEV_URL = process.env.AA_DEV_URL || 'http://127.0.0.1:5180/'
const SHORTCUT = process.env.AA_CAPTURE_SHORTCUT || 'CommandOrControl+Shift+Space'
const WEB_INDEX = app.isPackaged ? path.join(process.resourcesPath, 'web', 'index.html') : path.join(__dirname, '..', '..', 'web', 'dist', 'index.html')
const BUILD = path.join(__dirname, '..', 'build')

let win = null
let tray = null
let quitting = false

// ---------- single instance ----------
if (!app.requestSingleInstanceLock()) { app.quit() } else {
  app.on('second-instance', () => showWindow())
}

// ---------- window state (remember size/position) ----------
const stateFile = () => path.join(app.getPath('userData'), 'window-state.json')
const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) } catch { return {} } }
const saveState = () => {
  if (!win || win.isDestroyed() || win.isMinimized()) return
  try { fs.writeFileSync(stateFile(), JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() })) } catch { /* best effort */ }
}

const isAppUrl = (url) => { try { const u = new URL(url); return u.protocol === 'file:' || (DEV && u.origin === new URL(DEV_URL).origin) } catch { return false } }

function createWindow() {
  const st = readState()
  win = new BrowserWindow({
    width: st.width || 1280, height: st.height || 820, x: st.x, y: st.y, minWidth: 380, minHeight: 560,
    show: false, title: 'AnywhereAI', backgroundColor: '#f6f5f3',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  })
  if (st.maximized) win.maximize()
  win.once('ready-to-show', () => win.show())

  // Navigation lock: the window may only ever show our own UI. Everything else opens in the system browser.
  win.webContents.on('will-navigate', (e, url) => { if (!isAppUrl(url)) { e.preventDefault(); openExternal(url) } })
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' } })

  win.on('resize', saveState); win.on('move', saveState)
  // Close = hide to tray (the assistant keeps running); Quit from tray/menu really exits.
  win.on('close', (e) => { saveState(); if (!quitting && process.platform !== 'darwin' && tray) { e.preventDefault(); win.hide() } })
  win.on('closed', () => { win = null })

  if (DEV) win.loadURL(DEV_URL); else win.loadFile(WEB_INDEX)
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

// ---------- tray ----------
function createTray() {
  const file = process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'
  let img = nativeImage.createFromPath(path.join(BUILD, file))
  if (img.isEmpty()) img = nativeImage.createEmpty()
  if (process.platform === 'darwin') img.setTemplateImage(true)
  tray = new Tray(img)
  tray.setToolTip('AnywhereAI')
  const menu = () => Menu.buildFromTemplate([
    { label: 'Open AnywhereAI · 打开', click: () => showWindow() },
    { label: 'Quick capture · 快速记录', accelerator: SHORTCUT, click: capture },
    { type: 'separator' },
    { label: 'Today · 今天', click: () => showWindow('#/today') },
    { label: 'Inbox · 收件箱', click: () => showWindow('#/inbox') },
    { label: 'Console · 控制台', click: () => showWindow('#/console') },
    { type: 'separator' },
    { label: 'Quit · 退出', click: () => { quitting = true; app.quit() } },
  ])
  tray.setContextMenu(menu())
  tray.on('click', () => showWindow())
}

// ---------- IPC (validated: the page is untrusted input to main) ----------
ipcMain.on('aa:version', (e) => { e.returnValue = app.getVersion() })
ipcMain.handle('aa:notify', (_e, title, body) => {
  if (!Notification.isSupported()) return false
  const n = new Notification({ title, body, silent: false }); n.on('click', () => showWindow('#/inbox')); n.show(); return true
})
ipcMain.on('aa:badge', (_e, n) => {
  const count = Math.max(0, Math.min(99, n | 0))
  if (process.platform === 'darwin' || process.platform === 'linux') app.setBadgeCount(count)
  tray?.setToolTip(count ? `AnywhereAI · ${count}` : 'AnywhereAI')
})
ipcMain.on('aa:open-external', (_e, url) => openExternal(url))

// ---------- app menu (gives macOS the standard Edit/Window commands so copy/paste/⌘Q work) ----------
function buildMenu() {
  const mac = process.platform === 'darwin'
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ role: 'appMenu' }] : []),
    { label: 'File', submenu: [{ label: 'Quick capture', accelerator: 'CommandOrControl+J', click: capture }, mac ? { role: 'close' } : { role: 'quit' }] },
    { role: 'editMenu' },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'togglefullscreen' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, ...(DEV ? [{ role: 'toggleDevTools' }] : [])] },
    { role: 'windowMenu' },
  ]))
}

// ---------- lifecycle ----------
app.whenReady().then(() => {
  // Deny every permission request except notifications; the UI never needs camera/mic/geo from the shell.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'notifications'))
  // Tight CSP for the packaged (file://) UI: only own files, inline styles (React style props), data: images.
  if (!DEV) session.defaultSession.webRequest.onHeadersReceived((d, cb) => cb({ responseHeaders: { ...d.responseHeaders, 'Content-Security-Policy': ["default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self' https: wss:"] } }))
  buildMenu(); createWindow(); createTray()
  globalShortcut.register(SHORTCUT, capture)
  app.on('activate', () => showWindow())
})
app.on('before-quit', () => { quitting = true })
app.on('will-quit', () => globalShortcut.unregisterAll())
app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !tray) app.quit() })
