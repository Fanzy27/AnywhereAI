'use strict'
// Sandboxed preload exclusively for the fullscreen region-screenshot overlay window.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('aaPetSnip', {
  ready: () => ipcRenderer.send('aa:pet-snip:ready'),
  onInit: (cb) => {
    const h = (_e, payload) => cb(payload)
    ipcRenderer.on('aa:pet-snip:init', h)
    return () => ipcRenderer.removeListener('aa:pet-snip:init', h)
  },
  submit: (payload) => ipcRenderer.send('aa:pet-snip:done', payload && typeof payload === 'object' ? payload : {}),
  cancel: () => ipcRenderer.send('aa:pet-snip:cancel'),
})
