// AnywhereAI browser workspace. Own Electron WebContentsView host; navigation/lifetime separation follows
// deepseek-harness ui-sidebar-browser (MIT), without importing its Cordis/Sidebar runtime.
// Browser guests never receive the application preload, credentials, Node, or privileged IPC.
const MAX_TABS = 12
const MAX_URL = 4096
const ID = /^[A-Za-z0-9_-]{1,100}$/

function browserUrl(value, isAppUrl = () => false) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_URL || /[\x00-\x1f\x7f]/.test(value)) throw new Error('E_BROWSER_URL')
  const input = value.trim()
  const candidate = /^[A-Za-z][A-Za-z\d+.-]*:(?!\d+(?:[/?#]|$))/.test(input) ? input : `https://${input}`
  let url
  try { url = new URL(candidate) } catch { throw new Error('E_BROWSER_URL') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || isAppUrl(url.href)) throw new Error('E_BROWSER_URL')
  return url.href
}

function isBlockedGuestRequest(rawUrl, isAppUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || /[\x00-\x1f\x7f]/.test(rawUrl)) return true
  if (isAppUrl(rawUrl)) return true
  let parsed
  try { parsed = new URL(rawUrl) } catch { return true }
  const protocol = parsed.protocol
  if (!['http:', 'https:', 'ws:', 'wss:', 'data:', 'blob:'].includes(protocol)) return true
  if (protocol === 'ws:' || protocol === 'wss:') {
    const httpEquiv = `${protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}${parsed.pathname}${parsed.search}`
    const altHttpEquiv = `http://${parsed.host}${parsed.pathname}${parsed.search}`
    if (isAppUrl(httpEquiv) || isAppUrl(altHttpEquiv)) return true
  }
  if (protocol === 'blob:' && parsed.origin && parsed.origin !== 'null') {
    if (isAppUrl(`${parsed.origin}/`)) return true
  }
  return false
}

function createBrowserHost({ WebContentsView, session, getWindow, isAppUrl }) {
  const tabs = new Map()
  const watchedWindows = new WeakSet()
  let partition
  let attached = null
  let attachmentWindow = null
  const validateId = id => { if (typeof id !== 'string' || !ID.test(id)) throw new Error('E_BROWSER_TAB'); return id }
  const currentWindow = () => { const w = getWindow(); if (!w || w.isDestroyed()) throw new Error('E_BROWSER_UNAVAILABLE'); return w }
  const emit = (tab, event) => { const w = getWindow(); if (w && !w.isDestroyed()) w.webContents.send('aa:browser:event', { id: tab.id, ...event }) }
  const state = tab => {
    if (tab.view.webContents.isDestroyed()) return { id: tab.id, url: tab.url, title: tab.title, loading: false, canBack: false, canForward: false, error: 'E_BROWSER_CLOSED' }
    const wc = tab.view.webContents
    // Chromium's canGoBack may skip an entry without a trusted gesture. An embedded URL bar creates such entries;
    // use the real native history index so every explicitly opened page remains reachable.
    const history = wc.navigationHistory, index = history.getActiveIndex()
    return { id: tab.id, url: tab.url, title: tab.title, loading: wc.isLoading(), canBack: index > 0,
      canForward: index >= 0 && index < history.getAllEntries().length - 1, error: tab.error }
  }
  const publish = tab => emit(tab, { kind: 'state', state: state(tab) })
  const detach = () => {
    if (!attached) return
    try { if (attachmentWindow && !attachmentWindow.isDestroyed()) attachmentWindow.contentView.removeChildView(attached.view) } catch { /* window closed */ }
    attached = null
    attachmentWindow = null
  }
  const close = id => {
    const tab = tabs.get(validateId(id))
    if (!tab) return
    tabs.delete(id)
    if (attached === tab) detach()
    try { if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false }) } catch { /* already closed */ }
  }
  const closeAll = () => { for (const id of [...tabs.keys()]) close(id) }
  const watchOwner = w => {
    if (watchedWindows.has(w)) return
    watchedWindows.add(w)
    w.once('closed', closeAll)
    w.webContents.on('did-start-navigation', (details, _url, inPlace, mainFrame) => {
      const isMain = typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : mainFrame
      const isSameDoc = typeof details?.isInPlace === 'boolean' ? details.isInPlace : inPlace
      // Keep-alive SPA hash navigations (`#/chat/...`, `#/inbox`) are in-place; only full document reloads close views.
      if (isMain && !isSameDoc) closeAll()
    })
    w.webContents.on('render-process-gone', closeAll)
  }
  const browserPartition = () => {
    if (partition) return partition
    partition = session.fromPartition('persist:anywhereai-workspace-browser')
    partition.setPermissionRequestHandler((_wc, _permission, cb) => cb(false))
    partition.setPermissionCheckHandler(() => false)
    partition.on('will-download', e => e.preventDefault())
    // Prevent an arbitrary webpage reaching the application's loopback gateway, including in subframes/fetch/WebSockets.
    partition.webRequest.onBeforeRequest((details, cb) => {
      cb({ cancel: isBlockedGuestRequest(details.url, isAppUrl) })
    })
    return partition
  }
  const find = id => {
    const tab = tabs.get(validateId(id))
    if (!tab) throw new Error('E_BROWSER_CLOSED')
    return tab
  }
  const findAlive = id => {
    const tab = find(id)
    if (tab.view.webContents.isDestroyed()) {
      if (attached === tab) detach()
      tabs.delete(tab.id)
      throw new Error('E_BROWSER_CLOSED')
    }
    return tab
  }
  const open = input => {
    const id = validateId(input?.id)
    const w = currentWindow()
    const url = input.url === undefined || input.url === '' ? '' : browserUrl(input.url, isAppUrl)
    const existing = tabs.get(id)
    if (existing) return state(existing)
    if (tabs.size >= MAX_TABS) throw new Error('E_BROWSER_LIMIT')
    watchOwner(w)
    const view = new WebContentsView({ webPreferences: { session: browserPartition(), nodeIntegration: false,
      nodeIntegrationInSubFrames: false, contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
      spellcheck: false, disableDialogs: true, navigateOnDragDrop: false } })
    view.setBackgroundColor('#ffffff')
    const tab = { id, view, url, title: '', error: null }
    tabs.set(id, tab)
    const wc = view.webContents
    const observe = () => {
      if (!tabs.has(id) || wc.isDestroyed()) return
      const current = wc.getURL()
      if (current && current !== 'about:blank') {
        try { tab.url = browserUrl(current, isAppUrl) } catch { /* a denied navigation does not overwrite the address */ }
      }
      tab.title = wc.getTitle().slice(0, 300)
      publish(tab)
    }
    for (const name of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) wc.on(name, observe)
    const guardNavigation = (event, destination) => {
      try { browserUrl(destination, isAppUrl) } catch { event.preventDefault(); tab.error = 'E_BROWSER_URL'; publish(tab) }
    }
    wc.on('will-navigate', guardNavigation)
    wc.on('will-redirect', guardNavigation)
    wc.setWindowOpenHandler(({ url: target }) => {
      try { emit(tab, { kind: 'open', url: browserUrl(target, isAppUrl) }) } catch { tab.error = 'E_BROWSER_URL'; publish(tab) }
      return { action: 'deny' }
    })
    wc.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
      if (mainFrame && code !== -3) { tab.error = code === -200 || code === -201 || code === -202 ? 'E_BROWSER_CERTIFICATE' : 'E_BROWSER_LOAD'; publish(tab) }
    })
    wc.on('render-process-gone', () => { tab.error = 'E_BROWSER_CRASHED'; publish(tab); if (attached === tab) detach() })
    wc.on('destroyed', () => { if (tabs.get(id) === tab) { if (attached === tab) detach(); tabs.delete(id) } })
    if (url) load(tab, url)
    return state(tab)
  }
  const load = (tab, url) => {
    tab.url = url
    tab.error = null
    // Only diagnostics are sent to UI; no upstream URL/error text is logged.
    void tab.view.webContents.loadURL(url).catch(() => {
      if (tabs.get(tab.id) === tab && !tab.view.webContents.isDestroyed() && tab.url === url && !tab.error) { tab.error = 'E_BROWSER_LOAD'; publish(tab) }
    })
    publish(tab)
  }
  const navigate = input => { const tab = findAlive(input?.id); load(tab, browserUrl(input?.url, isAppUrl)); return state(tab) }
  const action = input => {
    const tab = findAlive(input?.id), wc = tab.view.webContents
    switch (input?.action) {
      case 'back': if (wc.navigationHistory.getActiveIndex() > 0) wc.navigationHistory.goToIndex(wc.navigationHistory.getActiveIndex() - 1); break
      case 'forward': if (wc.navigationHistory.getActiveIndex() < wc.navigationHistory.getAllEntries().length - 1) wc.navigationHistory.goToIndex(wc.navigationHistory.getActiveIndex() + 1); break
      case 'reload': if (tab.url) { tab.error = null; wc.reload() }; break
      case 'stop': wc.stop(); break
      default: throw new Error('E_BROWSER_ACTION')
    }
    publish(tab)
    return state(tab)
  }
  const layout = input => {
    const tab = findAlive(input?.id)
    if (input?.visible !== true) { if (attached === tab) detach(); return }
    const w = currentWindow(), size = w.getContentBounds(), b = input.bounds
    if (!b || ['x', 'y', 'width', 'height'].some(k => !Number.isFinite(b[k]))) throw new Error('E_BROWSER_BOUNDS')
    const x = Math.max(0, Math.min(size.width, Math.round(b.x))), y = Math.max(44, Math.min(size.height, Math.round(b.y)))
    const width = Math.max(0, Math.min(size.width - x, Math.round(b.width))), height = Math.max(0, Math.min(size.height - y, Math.round(b.height)))
    if (width < 1 || height < 1) { if (attached === tab) detach(); return }
    if (attached !== tab || attachmentWindow !== w) { detach(); w.contentView.addChildView(tab.view); attached = tab; attachmentWindow = w }
    tab.view.setBounds({ x, y, width, height })
    tab.view.setVisible(true)
  }
  return { open, navigate, action, layout, close, closeAll, state: input => state(find(input?.id)) }
}

function registerBrowserIpc(options) {
  const { ipcMain, trusted } = options
  const electron = require('electron')
  const host = createBrowserHost({ ...options, WebContentsView: electron.WebContentsView, session: electron.session })
  for (const method of ['open', 'navigate', 'action', 'layout', 'state', 'close']) {
    ipcMain.handle(`aa:browser:${method}`, (e, input) => {
      try { trusted(e); const value = method === 'close' ? host.close(input?.id) : host[method](input); return { ok: true, value } }
      catch (error) { return { ok: false, error: { code: /^E_BROWSER_[A-Z_]+$/.test(error.message) ? error.message : 'E_BROWSER_UNAVAILABLE' } } }
    })
  }
  return host
}
module.exports = { browserUrl, createBrowserHost, registerBrowserIpc }
