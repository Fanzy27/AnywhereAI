// Preload: the only bridge between the web UI and the OS. contextIsolation is on, nodeIntegration is off,
// so the page gets exactly these functions and nothing else. Keep this surface small (SECURITY: it is the trust boundary).
const { contextBridge, ipcRenderer } = require('electron')

const sub = (channel, cb) => {
  const h = (_e, ...args) => cb(...args)
  ipcRenderer.on(channel, h)
  return () => ipcRenderer.removeListener(channel, h)
}

const MAC = process.platform === 'darwin'
const STRIP_H = 34 // must match main.cjs / shell.css --strip-h

contextBridge.exposeInMainWorld('aaNative', {
  platform: process.platform,
  version: ipcRenderer.sendSync('aa:version'),
  // Window chrome: where the OS draws its window buttons, so the web top strip can pad around them.
  titleBar: {
    style: MAC ? 'hiddenInset' : 'overlay',
    insetLeft: MAC ? 78 : 8,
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
  writeClipboard: (text) => ipcRenderer.send('aa:clipboard-write', String(text).slice(0, 20000)),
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

// Device-local append-only JSONL session log: history paints from this file; the hub only supplies deltas.
contextBridge.exposeInMainWorld('aaSessionLog', {
  read: (space, id) => call('aa:sessionlog:read', { space: String(space), id: String(id) }),
  append: (space, id, events) => call('aa:sessionlog:append', { space: String(space), id: String(id), events: Array.isArray(events) ? events : [] }),
  meta: (space, id) => call('aa:sessionlog:meta', { space: String(space), id: String(id) }),
  setMeta: (space, id, meta) => call('aa:sessionlog:setmeta', { space: String(space), id: String(id), meta: meta && typeof meta === 'object' ? meta : {} }),
  drop: (space, id) => call('aa:sessionlog:drop', { space: String(space), id: String(id) }),
})
contextBridge.exposeInMainWorld('aaSetup', Object.fromEntries(['status','startLocal','connectRemote','scanAgents','scanSshHosts','configureModel','listModels','enableAgents','openAssistant','disconnectAgent','joinRemote','provisionServer','listCustomAcp','saveCustomAcp','deleteCustomAcp','getInteropPrefs','setInteropPrefs'].map(method => [method, input => call('aa:setup:' + method, input)])))
contextBridge.exposeInMainWorld('aaRemote', Object.fromEntries(['list','probe','add','update','connect','disconnect','disconnectAgent','remove','removeByDeviceId'].map(method => [method, input => call('aa:remote:' + method, input)])))
const secretCall = (method, ...args) => { const r = ipcRenderer.sendSync('aa:secrets:' + method, ...args); if (!r?.ok) throw new Error('E_SECURE_STORAGE_UNAVAILABLE'); return r.value }
contextBridge.exposeInMainWorld('aaSecrets', {get:key=>secretCall('get',key),set:(key,value)=>secretCall('set',key,value),remove:key=>secretCall('remove',key)})

// Reminder bookkeeping store (userData file; survives the random loopback origin per launch). Additive, small surface.
contextBridge.exposeInMainWorld('aaPendingSeen', {
  get: () => ipcRenderer.sendSync('aa:pending-seen:get'),
  set: (value) => ipcRenderer.sendSync('aa:pending-seen:set', String(value).slice(0, 200000)),
})

contextBridge.exposeInMainWorld('aaPreferences',{get:()=>ipcRenderer.sendSync('aa:prefs:get'),set:v=>ipcRenderer.sendSync('aa:prefs:set',v)})

// Native browser workspace: fixed operations only. Guests have no preload and cannot access this bridge.
// Direct local PTY (this computer only). Remote sessions keep using the hub HTTP terminal path.
contextBridge.exposeInMainWorld('aaTerminal', {
  open: (input) => call('aa:terminal:open', input),
  input: (input) => call('aa:terminal:input', input),
  resize: (input) => call('aa:terminal:resize', input),
  close: (input) => call('aa:terminal:close', input),
  onData: (cb) => sub('aa:terminal:data', cb),
  onExit: (cb) => sub('aa:terminal:exit', cb),
})

contextBridge.exposeInMainWorld('aaBrowser', {
  open: input => call('aa:browser:open', input),
  navigate: input => call('aa:browser:navigate', input),
  action: input => call('aa:browser:action', input),
  layout: input => call('aa:browser:layout', input),
  state: input => call('aa:browser:state', input),
  close: input => call('aa:browser:close', input),
  onEvent: cb => sub('aa:browser:event', cb),
})
