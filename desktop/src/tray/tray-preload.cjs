'use strict'
// Sandboxed preload exclusively for the macOS Menu Bar (Tray) Notification & Popover BrowserWindow.
// Never exposes Node, secrets, or main-window APIs.
const { contextBridge, ipcRenderer } = require('electron')

const sub = (channel, cb) => {
  const h = (_e, ...args) => cb(...args)
  ipcRenderer.on(channel, h)
  return () => ipcRenderer.removeListener(channel, h)
}

contextBridge.exposeInMainWorld('aaTrayWindow', {
  platform: process.platform,
  ready: () => ipcRenderer.send('aa:tray-win:ready'),
  setEnabled: (enabled) => ipcRenderer.send('aa:tray-win:set-enabled', Boolean(enabled)),
  togglePet: () => ipcRenderer.send('aa:tray-win:toggle-pet'),
  openPopover: () => ipcRenderer.send('aa:tray-win:open-popover'),
  setHover: (hovering) => ipcRenderer.send('aa:tray-win:hover', Boolean(hovering)),
  resizeHeight: (height) => ipcRenderer.send('aa:tray-win:resize', Number(height) || 0),
  dispatch: (action) => ipcRenderer.send('aa:tray-win:action', action && typeof action === 'object' ? action : {}),
  onState: (cb) => sub('aa:tray-win:state', cb),
})
