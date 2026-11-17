// Preload: the only bridge between the web UI and the OS. contextIsolation is on, nodeIntegration is off,
// so the page gets exactly these functions and nothing else. Keep this surface small (SECURITY: it is the trust boundary).
const { contextBridge, ipcRenderer } = require('electron')

const sub = (channel, cb) => {
  const h = (_e, ...args) => cb(...args)
  ipcRenderer.on(channel, h)
  return () => ipcRenderer.removeListener(channel, h)
}

contextBridge.exposeInMainWorld('aaNative', {
  platform: process.platform,
  version: ipcRenderer.sendSync('aa:version'),
  notify: (title, body) => ipcRenderer.invoke('aa:notify', String(title).slice(0, 200), String(body).slice(0, 500)),
  setBadge: (n) => ipcRenderer.send('aa:badge', Number(n) | 0),
  onCapture: (cb) => sub('aa:capture', cb),
  onNavigate: (cb) => sub('aa:navigate', cb),
  openExternal: (url) => ipcRenderer.send('aa:open-external', String(url)),
})
