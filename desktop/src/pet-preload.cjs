'use strict'
// Sandboxed preload exclusively for the transparent Desktop Pet BrowserWindow.
// Never exposes Node, secrets, or main-window APIs — only fixed pet rendering, capture, file-pick, drop-read & action channels.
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
  pickFiles: () => ipcRenderer.invoke('aa:pet-win:pick-files'),
  // Electron 32+ safe path extraction for OS Finder drops so files read cleanly even in sandboxed renderers.
  readDroppedFiles: (fileList) => {
    const paths = []
    try {
      for (const f of Array.from(fileList || []).slice(0, 4)) {
        const p = webUtils?.getPathForFile ? webUtils.getPathForFile(f) : ''
        if (typeof p === 'string' && p.length > 0) paths.push(p)
      }
    } catch { /* fallback to FileReader in renderer */ }
    if (paths.length === 0) return Promise.resolve({ ok: false, files: [] })
    return ipcRenderer.invoke('aa:pet-win:read-dropped-files', { paths })
  },
  dispatchAction: (action) => ipcRenderer.send('aa:pet-win:action', action && typeof action === 'object' ? action : {}),
  onState: (cb) => sub('aa:pet-win:state', cb),
  onSnapshot: (cb) => sub('aa:pet-win:snapshot', cb),
  onResult: (cb) => sub('aa:pet-win:result', cb),
})
