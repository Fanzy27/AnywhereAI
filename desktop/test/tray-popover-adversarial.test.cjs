'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')

const {
  computeEffectiveTrayState,
  computeTrayWindowBounds,
  sanitizeTraySyncPayload,
  createTrayPopoverManager,
} = require('../src/tray-popover.cjs')

function makeTrayHarness(tmpDir, opts = {}) {
  const trayEvents = {}
  const winSent = []
  const mainSent = []
  const ipcHandles = new Map()
  const ipcOns = new Map()
  const removedHandlers = []
  const removedListeners = []
  const workspaceCalls = []
  let showCalls = 0
  let showInactiveCalls = 0
  let visible = false
  let trayBounds = opts.trayBounds || { x: 1200, y: 0, width: 28, height: 24 }
  let winInstance = null

  class FakeTray {
    constructor() { this._destroyed = false }
    setImage() {}
    setToolTip() {}
    setTitle() {}
    getBounds() { return trayBounds }
    on(ev, fn) { trayEvents[ev] = fn }
    popUpContextMenu(menu) { trayEvents._lastMenu = menu }
    isDestroyed() { return this._destroyed }
    destroy() { this._destroyed = true }
  }

  class FakeBrowserWindow extends EventEmitter {
    constructor(winOpts) {
      super()
      this.opts = winOpts
      this._destroyed = false
      this.bounds = { x: 0, y: 0, width: winOpts.width, height: winOpts.height }
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { id: 1 },
        setWindowOpenHandler() {},
        send: (ch, payload) => { winSent.push({ ch, payload }) },
        copy() {},
      })
      winInstance = this
    }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces(flag, o) { workspaceCalls.push({ flag, opts: o }) }
    loadFile() {}
    setBounds(b) { this.bounds = { ...b } }
    isDestroyed() { return this._destroyed }
    isVisible() { return visible }
    show() { visible = true; showCalls += 1 }
    showInactive() { visible = true; showInactiveCalls += 1 }
    focus() {}
    hide() { visible = false }
    destroy() {
      this._destroyed = true
      visible = false
      this.emit('closed')
    }
  }

  const fakeMainWin = {
    isDestroyed: () => false,
    webContents: { send: (ch, payload) => mainSent.push({ ch, payload }) },
  }

  const ipcMain = {
    handle: (ch, fn) => ipcHandles.set(ch, fn),
    removeHandler: (ch) => { removedHandlers.push(ch); ipcHandles.delete(ch) },
    on: (ch, fn) => ipcOns.set(ch, fn),
    removeListener: (ch, fn) => { removedListeners.push({ ch, fn }); if (ipcOns.get(ch) === fn) ipcOns.delete(ch) },
  }

  const mgr = createTrayPopoverManager({
    app: { getPath: () => tmpDir },
    BrowserWindow: FakeBrowserWindow,
    Menu: { buildFromTemplate: (tpl) => tpl },
    Tray: FakeTray,
    nativeImage: {
      createEmpty: () => ({ isEmpty: () => true, setTemplateImage() {} }),
      createFromBuffer: () => ({ addRepresentation() {}, setTemplateImage() {} }),
    },
    nativeTheme: { shouldUseDarkColors: false, on() {}, removeListener() {} },
    screen: {
      getDisplayMatching: (rect) => ({ workArea: opts.workArea || { x: rect.x < 0 ? -1440 : 0, y: 25, width: 1440, height: 875 } }),
      getPrimaryDisplay: () => ({ workArea: opts.workArea || { x: 0, y: 25, width: 1440, height: 875 } }),
    },
    ipcMain,
    trusted: () => {},
    getMainWindow: () => fakeMainWin,
    showWindow: () => {},
    capture: () => {},
    quitApp: () => {},
    isPetEnabled: () => false,
    togglePet: () => {},
    loadBuildImage: () => ({ isEmpty: () => true, setTemplateImage() {} }),
    shortcut: opts.shortcut ?? 'CommandOrControl+Shift+Space',
    getShortcut: opts.getShortcut,
  })
  mgr.createTray()

  return {
    mgr,
    trayEvents,
    winSent,
    mainSent,
    ipcHandles,
    ipcOns,
    removedHandlers,
    removedListeners,
    workspaceCalls,
    getWin: () => winInstance,
    getShowCalls: () => showCalls,
    getShowInactiveCalls: () => showInactiveCalls,
    isVisible: () => visible,
    setTrayBounds: (b) => { trayBounds = b },
  }
}

test('tray-popover: pre-warmed ready-to-show before aa:tray-win:ready must not hang showMode()', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-tray-ready-race-'))
  try {
    const h = makeTrayHarness(tmpDir)
    const win = h.getWin()
    // Simulate real Electron: ready-to-show fires during pre-warm BEFORE renderer sends aa:tray-win:ready
    win.emit('ready-to-show')

    // User clicks tray icon before aa:tray-win:ready arrives
    h.trayEvents.click()
    assert.equal(h.isVisible(), true, 'popover must open even when ready-to-show already fired before trayReady')
    assert.equal(h.getShowCalls(), 1)

    // macOS must pass skipTransformProcessType: true so Dock icon never hides
    if (process.platform === 'darwin') {
      assert.equal(h.workspaceCalls.length, 1)
      assert.equal(h.workspaceCalls[0].opts?.skipTransformProcessType, true)
    }

    // Now renderer sends ready -> state is pushed immediately
    const ev = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
    h.ipcOns.get('aa:tray-win:ready')(ev)
    const lastState = h.winSent.filter((m) => m.ch === 'aa:tray-win:state').at(-1)?.payload
    assert.equal(lastState.mode, 'popover')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('tray-popover: hideWindow before ready-to-show cancels pending reveal so hidden popover never flashes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-tray-cancel-reveal-'))
  try {
    const h = makeTrayHarness(tmpDir)
    const win = h.getWin()

    // Request popover before ready-to-show, then immediately hide (e.g. right-click or Escape)
    h.mgr.showMode('popover')
    h.mgr.hideWindow()
    win.emit('ready-to-show')

    assert.equal(h.isVisible(), false, 'stale ready-to-show must not reveal a hidden window')
    assert.equal(h.getShowCalls(), 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('tray-popover: computeTrayWindowBounds handles tiny displays, negative secondary displays, and bottom taskbars without overflow', () => {
  // Tiny workArea smaller than POPOVER_W + 20 and MIN_H + 20
  const tinyWa = { x: 0, y: 20, width: 300, height: 110 }
  const tiny = computeTrayWindowBounds({
    trayBounds: { x: 260, y: 0, width: 24, height: 20 },
    workArea: tinyWa,
    mode: 'popover',
    contentHeight: 340,
  })
  assert.ok(tiny.bounds.width <= tinyWa.width, `width ${tiny.bounds.width} must fit inside tiny workArea ${tinyWa.width}`)
  assert.ok(tiny.bounds.height <= tinyWa.height, `height ${tiny.bounds.height} must fit inside tiny workArea ${tinyWa.height}`)
  assert.ok(tiny.bounds.x >= tinyWa.x && tiny.bounds.x + tiny.bounds.width <= tinyWa.x + tinyWa.width)
  assert.ok(tiny.bounds.y >= tinyWa.y && tiny.bounds.y + tiny.bounds.height <= tinyWa.y + tinyWa.height)

  // Secondary display to the left with negative X coordinates
  const leftWa = { x: -1920, y: 25, width: 1920, height: 1055 }
  const leftEdge = computeTrayWindowBounds({
    trayBounds: { x: -1910, y: 0, width: 24, height: 25 },
    workArea: leftWa,
    mode: 'popover',
    contentHeight: 320,
  })
  assert.ok(leftEdge.bounds.x >= leftWa.x + 10, 'clamped inside left edge of negative-coord display')
  assert.ok(leftEdge.bounds.x + leftEdge.bounds.width <= leftWa.x + leftWa.width - 10)
  assert.ok(leftEdge.arrowLeft >= 24 && leftEdge.arrowLeft <= leftEdge.bounds.width - 24)

  // Windows/Linux bottom taskbar: tray icon sits at bottom edge below workArea
  const winWa = { x: 0, y: 0, width: 1920, height: 1040 }
  const bottomTray = computeTrayWindowBounds({
    trayBounds: { x: 1750, y: 1040, width: 32, height: 40 },
    workArea: winWa,
    mode: 'popover',
    contentHeight: 320,
  })
  assert.ok(bottomTray.bounds.y + bottomTray.bounds.height <= winWa.y + winWa.height, 'popover stays above bottom taskbar')
  assert.ok(bottomTray.bounds.y >= winWa.y + 2)
})

test('tray-popover: unreadCount / fallbackBadge do not wrap on 32-bit overflow (4294967296 / Infinity)', () => {
  const overflow = computeEffectiveTrayState({ config: { enabled: true }, petEnabled: false, unreadCount: 4294967296 })
  assert.equal(overflow.unreadCount, 999)
  assert.equal(overflow.showBadge, true)
  assert.equal(overflow.titleText, ' 99+')

  const signBit = computeEffectiveTrayState({ config: { enabled: true }, petEnabled: false, unreadCount: 2147483648 })
  assert.equal(signBit.unreadCount, 999)
  assert.equal(signBit.showBadge, true)

  const inf = computeEffectiveTrayState({ config: { enabled: true }, petEnabled: false, unreadCount: Infinity })
  assert.equal(inf.unreadCount, 0)
  assert.equal(inf.showBadge, false)

  const sync = sanitizeTraySyncPayload({ unreadCount: 4294967296, items: [] })
  assert.equal(sync.unreadCount, 999)
})

test('tray-popover: markRead in alert mode immediately updates remaining arrival items and showMode clears stale blur debounce', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-tray-markread-'))
  try {
    const h = makeTrayHarness(tmpDir)
    const win = h.getWin()
    const ev = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
    win.emit('ready-to-show')
    h.ipcOns.get('aa:tray-win:ready')(ev)

    // Pop alert with 2 arrival items
    h.mgr.syncReminders({
      lang: 'zh',
      theme: 'light',
      unreadCount: 2,
      items: [
        { id: 'n1', category: 'reminder', title: 'First', body: 'Body 1', hash: '#/inbox/1', urgent: true, read: false },
        { id: 'n2', category: 'reminder', title: 'Second', body: 'Body 2', hash: '#/inbox/2', urgent: true, read: false },
      ],
      arrival: {
        seq: 1,
        items: [
          { id: 'n1', category: 'reminder', title: 'First', body: 'Body 1', hash: '#/inbox/1', urgent: true, read: false },
          { id: 'n2', category: 'reminder', title: 'Second', body: 'Body 2', hash: '#/inbox/2', urgent: true, read: false },
        ],
      },
    })
    assert.equal(h.isVisible(), true)
    const sentBefore = h.winSent.length

    // Mark first arrival item read -> alert window MUST receive immediate state update with only n2!
    h.ipcOns.get('aa:tray-win:action')(ev, { type: 'markRead', id: 'n1' })
    const sentAfter = h.winSent.slice(sentBefore).filter((m) => m.ch === 'aa:tray-win:state')
    assert.ok(sentAfter.length >= 1, 'markRead with remaining arrival items must immediately push updated state')
    assert.deepEqual(sentAfter.at(-1).payload.arrivalItems.map((x) => x.id), ['n2'])

    // Open popover, blur it (sets lastBlurHideAt), then a new arrival pops alert -> clicking tray icon must open popover (not be swallowed by stale blur!)
    h.mgr.showMode('popover')
    win.emit('blur')
    assert.equal(h.isVisible(), false)

    h.mgr.syncReminders({
      lang: 'zh',
      theme: 'light',
      unreadCount: 1,
      items: [{ id: 'n3', category: 'reminder', title: 'Third', body: 'Body 3', hash: '#/inbox/3', urgent: true, read: false }],
      arrival: { seq: 2, items: [{ id: 'n3', category: 'reminder', title: 'Third', body: 'Body 3', hash: '#/inbox/3', urgent: true, read: false }] },
    })
    assert.equal(h.isVisible(), true)
    h.trayEvents.click()
    const afterClick = h.winSent.filter((m) => m.ch === 'aa:tray-win:state').at(-1)?.payload
    assert.equal(afterClick.mode, 'popover', 'clicking tray icon while alert is visible must open popover even right after prior popover blur')

    // shutdown cleans up IPC handlers and listeners
    h.mgr.shutdown()
    assert.equal(h.ipcHandles.size, 0, 'shutdown must unregister ipcMain.handle channels')
    assert.equal(h.ipcOns.size, 0, 'shutdown must remove ipcMain.on listeners')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('tray-renderer: neutralizes XSS payloads, enforces safe hash on inline links, and renders bodyParts even when body is empty', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'tray', 'tray-renderer.js'), 'utf8')
  const elements = new Map()
  const makeEl = (tag = 'div', id = '') => {
    const children = []
    const attrs = new Map()
    const classes = new Set()
    const listeners = new Map()
    const el = {
      tagName: tag.toUpperCase(),
      id,
      dataset: {},
      style: { setProperty() {} },
      className: '',
      _text: '',
      _html: '',
      href: '',
      title: '',
      type: '',
      tabIndex: 0,
      children,
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (c, force) => { if (force === undefined ? !classes.has(c) : force) classes.add(c); else classes.delete(c) },
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k),
      addEventListener: (ev, fn) => { listeners.set(ev, fn) },
      replaceChildren: (...nodes) => { children.length = 0; children.push(...nodes) },
      appendChild: (n) => { children.push(n); return n },
      append: (...nodes) => { children.push(...nodes) },
      get textContent() { return this._text },
      set textContent(v) { this._text = String(v); children.length = 0 },
      get innerHTML() { return this._html },
      set innerHTML(v) { this._html = String(v) },
      get offsetWidth() { return 100 },
      getBoundingClientRect: () => ({ height: 220 }),
    }
    if (id) elements.set(id, el)
    return el
  }

  for (const id of [
    'tray-root', 'alert-card', 'alert-dot', 'alert-cat', 'alert-time', 'alert-more-pill', 'alert-close',
    'alert-body', 'alert-title', 'alert-snippet', 'alert-meta', 'alert-view', 'alert-read', 'alert-all', 'alert-progress-bar',
    'popover-card', 'pop-count', 'pop-read-all', 'pop-refresh', 'pop-open-main', 'toggle-label', 'toggle-sub',
    'toggle-switch', 'pet-notice', 'pet-notice-text', 'pet-notice-btn', 'tab-unread', 'tab-all', 'pop-list',
    'foot-inbox', 'foot-settings', 'foot-pet', 'foot-quit',
  ]) {
    makeEl('div', id)
  }

  let onStateCb = null
  const dispatched = []
  const sandbox = {
    window: {
      aaTrayWindow: {
        ready() {},
        setEnabled() {},
        togglePet() {},
        openPopover() {},
        setHover() {},
        resizeHeight() {},
        dispatch: (a) => dispatched.push(a),
        onState: (cb) => { onStateCb = cb },
      },
      addEventListener() {},
    },
    document: {
      body: { dataset: {} },
      getElementById: (id) => elements.get(id),
      createElement: (tag) => makeEl(tag),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
    },
    requestAnimationFrame: (fn) => fn(),
  }
  vm.runInNewContext(src, sandbox)
  assert.equal(typeof onStateCb, 'function')

  // Alert with empty `body` but non-empty `bodyParts` + malicious `h` containing whitespace/control chars + XSS in title
  onStateCb({
    mode: 'alert',
    lang: 'en',
    theme: 'light',
    unreadCount: 1,
    arrivalSeq: 1,
    arrivalItems: [{
      id: 'x1',
      category: 'notice',
      title: '<img src=x onerror=alert(1)>',
      body: '',
      bodyParts: [
        { t: 'Open ', h: '#/docs/a b\njavascript:alert(1)' },
        { t: 'Safe Doc', h: '#/docs/valid-doc' },
      ],
      hash: '#/inbox',
    }],
  })

  const snippet = elements.get('alert-snippet')
  assert.equal(snippet.classList.contains('is-hidden'), false, 'alertSnippet must be visible when bodyParts is non-empty even if body is empty')
  // First part with whitespace/newline in h must NOT become an anchor link!
  assert.equal(snippet.children[0].nodeType, 3, 'unsafe hash with whitespace/newline must render as plain text node')
  assert.equal(snippet.children[1].tagName, 'A', 'safe hash renders as anchor')
  assert.equal(elements.get('alert-title').textContent, '<img src=x onerror=alert(1)>')
  assert.equal(elements.get('alert-title').innerHTML, '', 'title must use textContent, never innerHTML')
})
