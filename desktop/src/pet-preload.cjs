'use strict'
// Sandboxed preload exclusively for the transparent Desktop Pet BrowserWindow.
// Never exposes Node, secrets, or main-window APIs — only fixed pet rendering, capture, file-pick, drop-read, clipboard & action channels.
const { contextBridge, ipcRenderer, webUtils } = require('electron')

const sub = (channel, cb) => {
  const h = (_e, ...args) => cb(...args)
  ipcRenderer.on(channel, h)
  return () => ipcRenderer.removeListener(channel, h)
}

contextBridge.exposeInMainWorld('aaPetWindow', {
  platform: process.platform,
  ready: () => ipcRenderer.send('aa:pet-win:ready'),
  setInteractive: (on) => ipcRenderer.send('aa:pet-win:interactive', Boolean(on)),
  setKeepOpen: (keep) => ipcRenderer.send('aa:pet-win:keep-open', Boolean(keep)),
  setViewMode: (mode, focus = false) => ipcRenderer.send('aa:pet-win:mode', {
    mode: typeof mode === 'string' ? mode : 'idle',
    focus: Boolean(focus),
  }),
  setPanelOpen: (open, focus = false) => ipcRenderer.send('aa:pet-win:mode', {
    mode: open ? 'panel' : 'idle',
    focus: Boolean(focus),
  }),
  dragStart: (screenX, screenY) => ipcRenderer.send('aa:pet-win:drag-start', { screenX: Number(screenX), screenY: Number(screenY) }),
  dragMove: (screenX, screenY) => ipcRenderer.send('aa:pet-win:drag-move', { screenX: Number(screenX), screenY: Number(screenY) }),
  dragEnd: (screenX, screenY) => ipcRenderer.send('aa:pet-win:drag-end', { screenX: Number(screenX), screenY: Number(screenY) }),
  captureScreen: () => ipcRenderer.invoke('aa:pet-win:capture-screen'),
  openScreenPermissions: () => ipcRenderer.send('aa:pet-win:open-screen-permissions'),
  pickFiles: () => ipcRenderer.invoke('aa:pet-win:pick-files'),
  readClipboard: () => ipcRenderer.invoke('aa:pet-win:read-clipboard'),
  copyText: (text) => ipcRenderer.send('aa:pet-win:copy-text', typeof text === 'string' ? text.slice(0, 2000000) : ''),
  // Electron 32+ safe path extraction for OS Finder drops so files read cleanly even in sandboxed renderers.
  // Exposes direct single-File lookup so renderer can resolve paths synchronously inside the `drop` event,
  // plus batch readDroppedFiles (pass plain Array<File>, never a raw FileList, which loses `.length` across contextBridge!).
  getPathForFile: (file) => {
    if (!file) return ''
    try {
      const p = webUtils?.getPathForFile ? webUtils.getPathForFile(file) : ''
      if (p) return p
    } catch { /* non-backed JS File */ }
    return typeof file.path === 'string' ? file.path : ''
  },
  readDroppedFiles: (files, uriPaths) => {
    const paths = []
    const seen = new Set()
    const pushPath = (p) => {
      if (typeof p === 'string' && p.length > 0 && !seen.has(p)) {
        seen.add(p)
        paths.push(p)
      }
    }
    try {
      const list = Array.isArray(files)
        ? files
        : (files && typeof files === 'object' ? Object.values(files) : [])
      for (const f of list.slice(0, 6)) {
        if (!f) continue
        let p = ''
        try {
          p = webUtils?.getPathForFile ? webUtils.getPathForFile(f) : ''
        } catch { /* non-backed JS File */ }
        if (!p && typeof f.path === 'string') p = f.path
        pushPath(p)
      }
    } catch { /* fallback to URI paths or FileReader in renderer */ }
    if (Array.isArray(uriPaths)) {
      for (const u of uriPaths.slice(0, 6)) {
        pushPath(u)
      }
    }
    if (paths.length === 0) return Promise.resolve({ ok: false, files: [], skippedTooLarge: 0, skippedNonFiles: 0 })
    return ipcRenderer.invoke('aa:pet-win:read-dropped-files', { paths })
  },
  dispatchAction: (action) => ipcRenderer.send('aa:pet-win:action', action && typeof action === 'object' ? action : {}),
  onState: (cb) => sub('aa:pet-win:state', cb),
  onSnapshot: (cb) => sub('aa:pet-win:snapshot', cb),
  onResult: (cb) => sub('aa:pet-win:result', cb),
  onClipboardFiles: (cb) => sub('aa:pet-win:clipboard-files', cb),
  onCopySelection: (cb) => sub('aa:pet-win:copy-selection', cb),
})
