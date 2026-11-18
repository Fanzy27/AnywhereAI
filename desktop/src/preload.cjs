// Preload: the only bridge between the web UI and the OS. contextIsolation is on, nodeIntegration is off,
// so the page gets exactly these functions and nothing else. Keep this surface small (SECURITY: it is the trust boundary).
const { contextBridge, ipcRenderer } = require('electron')

const sub = (channel, cb) => {
  const h = (_e, ...args) => cb(...args)
  ipcRenderer.on(channel, h)
  return () => ipcRenderer.removeListener(channel, h)
}

const MAC = process.platform === 'darwin'
const STRIP_H = 44 // must match main.cjs / shell.css --strip-h

contextBridge.exposeInMainWorld('aaNative', {
  platform: process.platform,
  version: ipcRenderer.sendSync('aa:version'),
  // Window chrome: where the OS draws its window buttons, so the web top strip can pad around them.
  titleBar: {
    style: MAC ? 'hiddenInset' : 'overlay',
    insetLeft: MAC ? 84 : 8,
    insetRight: MAC ? 8 : 146,
    height: STRIP_H,
  },
  isFullscreen: () => !!ipcRenderer.sendSync('aa:is-fullscreen'),
  onFullscreen: (cb) => sub('aa:fullscreen', cb),
  toggleMaximize: () => ipcRenderer.send('aa:toggle-maximize'),
  setTitleBarOverlay: (opts) => ipcRenderer.send('aa:titlebar-overlay', {
    color: String(opts?.color || '').slice(0, 32),
    symbolColor: String(opts?.symbolColor || '').slice(0, 32),
    height: Number(opts?.height) || STRIP_H,
  }),
  notify: (title, body) => ipcRenderer.invoke('aa:notify', String(title).slice(0, 200), String(body).slice(0, 500)),
  setBadge: (n) => ipcRenderer.send('aa:badge', Number(n) | 0),
  onCapture: (cb) => sub('aa:capture', cb),
  onNavigate: (cb) => sub('aa:navigate', cb),
  openExternal: (url) => ipcRenderer.send('aa:open-external', String(url)),
})
