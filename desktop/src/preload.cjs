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

// Device node + storage (additive; separate globals so the aaNative allow-list is unchanged). Each call maps to ONE fixed channel;
// results are { ok, value } | { ok:false, error } and the main process re-validates every argument.
const call = (channel, ...args) => ipcRenderer.invoke(channel, ...args)
contextBridge.exposeInMainWorld('aaDevice', {
  status: () => call('aa:device:status'),
  pair: (code, hubUrl) => call('aa:device:pair', { code: String(code).slice(0, 512), ...(hubUrl ? { hubUrl: String(hubUrl).slice(0, 2048) } : {}) }),
  start: () => call('aa:device:start'),
  stop: () => call('aa:device:stop'),
  health: () => call('aa:device:health'),
  dshStart: () => call('aa:device:dsh-start'),
  dshStop: () => call('aa:device:dsh-stop'),
})
contextBridge.exposeInMainWorld('aaStorage', {
  get: () => call('aa:storage:get'),
  validate: (key, path) => call('aa:storage:validate', { key: String(key), path: String(path).slice(0, 4096) }),
  // path omitted => the main process opens a native folder picker.
  move: (key, path) => call('aa:storage:move', { key: String(key), ...(path ? { path: String(path).slice(0, 4096) } : {}) }),
  reveal: (key) => call('aa:storage:reveal', { key: String(key) }),
})
