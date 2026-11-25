// DSH right-sidebar host. Renders the *actual* DSH web client rightbar (its client plugins: files, browser,
// terminal, subagents, document preview) inside the app's right pane. The DSH SPA is loaded from the local
// authenticated DSH web server and its non-sidebar DOM is hidden; no separate DSH window and no custom tabs.
const { WebContentsView, session } = require('electron')

// DSH client DOM compatibility layer. These are semantic data attributes owned by the DSH sidebar plugins,
// not hashed CSS classes, so a DSH update only requires adjusting this table — not the host/injection code.
// Kept deliberately small: the layout column/panel/add-tab, and the panel-level controls DSH owns that conflict
// with our own inspector collapse. Plugin bodies/tab strips are untouched.
const DSH_DOM = {
  column: '[data-rightbar-col]',
  panel: '[data-sidebar-right-panel]',
  addTab: '[data-dockkit-add-tab]',
  hiddenChrome: [
    '[data-sidebar-right-toggle]',          // DSH's own “收起右侧边栏” (our inspector owns collapse)
    '[data-sidebar-right-mode]',               // DSH panel fullscreen controls (all modes) would escape our pane
  ],
}
const HIDDEN_CHROME_CSS = DSH_DOM.hiddenChrome.map(s => `${s}{display:none!important}`).join('\n')

function registerDshSidebar({ ipcMain, trusted, getWindow, setup, isAppUrl }) {
  let view = null
  let attached = null
  let currentEngine = null
  let loadStage = 0
  let bounds = null

  const currentWindow = () => { const w = getWindow(); if (!w || w.isDestroyed()) throw new Error('E_DSH_NOT_RUNNING'); return w }
  const dshSessionId = engineRef => engineRef.startsWith('session-') ? engineRef : `session-${engineRef}`

  const detach = () => {
    if (attached && attached.view) { try { attached.window.contentView.removeChildView(attached.view) } catch { /* window gone */ } }
    attached = null
  }
  const close = () => {
    detach(); currentEngine = null; loadStage = 0
    if (view) { try { if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false }) } catch {} }
    view = null
  }

  const applyBounds = () => {
    if (!view || !bounds) return
    view.setBounds({ x: Math.max(0, Math.round(bounds.x)), y: Math.max(0, Math.round(bounds.y)), width: Math.max(1, Math.round(bounds.width)), height: Math.max(1, Math.round(bounds.height)) })
  }

  // Bring only the rightbar column on screen. The DSH React tree stays intact (moving it would break its context);
  // we hide every sibling on the path to the sidebar and pin the column to the viewport.
  const isolateSidebar = `
    (() => {
      const col = document.querySelector(${JSON.stringify(DSH_DOM.column)});
      if (!col) return false;
      let el = col;
      while (el && el !== document.body) {
        for (const sibling of el.parentElement.children) if (sibling !== el) sibling.style.display = 'none';
        el = el.parentElement;
      }
      col.style.cssText = 'position:fixed!important;left:0;top:0;right:0;bottom:0;width:100%!important;height:100%!important;display:block!important;z-index:99999;';
      const panel = col.querySelector(${JSON.stringify(DSH_DOM.panel)});
      if (panel) {
        panel.setAttribute('aria-hidden', 'false');
        panel.style.cssText = 'position:relative!important;width:100%!important;height:100%!important;display:block!important;transform:none!important;';
      }
      const openGuide = () => {
        const add = col.querySelector(${JSON.stringify(DSH_DOM.addTab)});
        if (add) add.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      };
      setTimeout(openGuide, 250);
      setTimeout(openGuide, 900);
      return true;
    })()
  `

  function injectState(engine) {
    const sid = JSON.stringify(dshSessionId(engine))
    return `(() => {
      localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: ${sid} }));
      const key = 'dsh.sidebar-right.v1.' + ${sid};
      let raw = {};
      try { raw = JSON.parse(localStorage.getItem(key) || '{}') } catch {}
      const cur = raw.bySession && raw.bySession[${sid}];
      const layout = cur && cur.layout ? cur.layout : {
        nodes: { pane1: { kind: 'pane', id: 'pane1', host: 'dock', tabs: [], activeTabId: null } },
        tabs: {}, rootId: 'pane1', floats: [], activePaneId: 'pane1', expanded: true, mode: 'push'
      };
      layout.expanded = true;
      // A fresh layout has no tabs; seed the guide so the DSH plugins' entry cards (files/browser/terminal) render
      // immediately instead of an empty pane.
      if (!layout.tabs || Object.keys(layout.tabs).length === 0) {
        layout.tabs = { tab1: { id: 'tab1', kind: 'guide', contentId: 'sidebar://guide', title: '开始' } };
        layout.nodes = { pane1: { kind: 'pane', id: 'pane1', host: 'dock', tabs: ['tab1'], activeTabId: 'tab1' } };
        layout.rootId = 'pane1'; layout.activePaneId = 'pane1'; layout.floats = [];
      }
      raw.bySession = raw.bySession || {};
      raw.bySession[${sid}] = { layout, minted: Math.max(2, (cur && cur.minted) || 1) };
      localStorage.setItem(key, JSON.stringify(raw));
      return true;
    })()`
  }

  const prepare = () => {
    if (!view) return
    const wc = view.webContents
    wc.on('did-finish-load', () => {
      if (!view || wc.isDestroyed() || currentEngine === null) return
      loadStage += 1
      if (loadStage === 1) {
        // Seed the selected DSH session and an expanded, empty rightbar, then load again with that state.
        void wc.executeJavaScript(injectState(currentEngine), true)
          .then(() => { if (view && !wc.isDestroyed()) wc.reload() })
          .catch(() => undefined)
        return
      }
      if (loadStage === 2) {
        void wc.insertCSS('html,body,#root{overflow:hidden!important;background:transparent!important;margin:0!important;padding:0!important;} [data-rightbar-col]{font-family:inherit;}\n' + HIDDEN_CHROME_CSS)
          .then(() => wc.executeJavaScript(isolateSidebar, true))
          .catch(() => undefined)
      }
    })
    wc.setWindowOpenHandler(({ url }) => { if (isAppUrl(url)) return { action: 'deny' }; return { action: 'allow' } })
  }

  ipcMain.handle('aa:dsh-sidebar:open', async (e, input) => {
    trusted(e)
    const engineRef = typeof input?.engineRef === 'string' ? input.engineRef.trim() : ''
    if (!engineRef || engineRef.length > 200) throw new Error('E_VALIDATION')
    const { url } = setup.dshWeb()
    if (!url) throw new Error('E_DSH_NOT_RUNNING')
    if (input?.bounds) bounds = input.bounds
    const win = currentWindow()
    if (!view) {
      const partition = session.fromPartition('persist:dsh-sidebar')
      view = new WebContentsView({ webPreferences: { session: partition, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, spellcheck: false } })
      view.setBackgroundColor('#ffffff')
      prepare()
    }
    if (attached?.view !== view || attached?.window !== win) {
      detach()
      try { win.contentView.addChildView(view) } catch { throw new Error('E_DSH_NOT_RUNNING') }
      attached = { view, window: win }
    }
    applyBounds()
    view.webContents.setAudioMuted(true)
    if (currentEngine !== engineRef) {
      currentEngine = engineRef; loadStage = 0
      try { await view.webContents.loadURL(url) } catch (err) { close(); throw new Error('E_DSH_LOAD_FAILED') }
    }
    return { engineRef, sessionId: dshSessionId(engineRef) }
  })

  ipcMain.handle('aa:dsh-sidebar:layout', async (e, input) => {
    trusted(e)
    if (input?.bounds) { bounds = input.bounds; applyBounds() }
    if (input?.visible === false) { if (view && typeof view.setVisible === 'function') view.setVisible(false) }
    else if (view && typeof view.setVisible === 'function') view.setVisible(true)
    return true
  })
  ipcMain.handle('aa:dsh-sidebar:close', async e => { trusted(e); close(); return true })
}

module.exports = { registerDshSidebar }
