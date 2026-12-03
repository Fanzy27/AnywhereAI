'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  DEFAULT_TRAY_NOTIFY_CONFIG,
  normalizeTrayNotifyConfig,
  computeEffectiveTrayState,
  computeTrayWindowBounds,
  composeBadgedRgba,
  encodeRgbaPng,
  sanitizeTraySyncPayload,
  sanitizeTrayWindowAction,
  createTrayPopoverManager,
} = require('../src/tray-popover.cjs')

test('computeEffectiveTrayState suppresses menu bar badge & popups whenever Desktop Pet is enabled or user disables toggle', () => {
  assert.deepEqual(normalizeTrayNotifyConfig(null), DEFAULT_TRAY_NOTIFY_CONFIG)
  assert.deepEqual(normalizeTrayNotifyConfig({ enabled: false }), { enabled: false })

  // Enabled + Pet OFF + unread > 0 -> active & visible badge
  const on = computeEffectiveTrayState({ config: { enabled: true }, petEnabled: false, unreadCount: 3 })
  assert.equal(on.active, true)
  assert.equal(on.showBadge, true)
  assert.equal(on.displayCount, 3)
  assert.equal(on.titleText, ' 3')
  assert.equal(on.suppressedReason, null)

  // >99 clamps display label to 99+
  const big = computeEffectiveTrayState({ config: { enabled: true }, petEnabled: false, unreadCount: 142 })
  assert.equal(big.titleText, ' 99+')

  // Desktop Pet ON suppresses menu bar badge even when user toggle is ON!
  const petOn = computeEffectiveTrayState({ config: { enabled: true }, petEnabled: true, unreadCount: 5 })
  assert.equal(petOn.userEnabled, true)
  assert.equal(petOn.petSuppressed, true)
  assert.equal(petOn.active, false)
  assert.equal(petOn.showBadge, false)
  assert.equal(petOn.displayCount, 0)
  assert.equal(petOn.titleText, '')
  assert.equal(petOn.suppressedReason, 'pet_enabled')

  // User toggle OFF suppresses menu bar badge when Pet is OFF
  const muted = computeEffectiveTrayState({ config: { enabled: false }, petEnabled: false, unreadCount: 5 })
  assert.equal(muted.active, false)
  assert.equal(muted.showBadge, false)
  assert.equal(muted.displayCount, 0)
  assert.equal(muted.titleText, '')
  assert.equal(muted.suppressedReason, 'user_disabled')

  // Active but 0 unread -> no badge
  const empty = computeEffectiveTrayState({ config: { enabled: true }, petEnabled: false, unreadCount: 0 })
  assert.equal(empty.active, true)
  assert.equal(empty.showBadge, false)
  assert.equal(empty.titleText, '')
})

test('computeTrayWindowBounds anchors beneath menu bar icon and clamps cleanly inside macOS workArea', () => {
  const wa = { x: 0, y: 37, width: 1512, height: 900 } // notched MacBook Pro display

  // Icon near far-right edge of menu bar
  const rightEdge = computeTrayWindowBounds({
    trayBounds: { x: 1460, y: 0, width: 28, height: 37 },
    workArea: wa,
    mode: 'popover',
    contentHeight: 340,
  })
  assert.ok(rightEdge.bounds.x + rightEdge.bounds.width <= wa.x + wa.width - 10)
  assert.ok(rightEdge.bounds.y >= wa.y + 2)
  assert.ok(rightEdge.arrowLeft >= 24 && rightEdge.arrowLeft <= rightEdge.bounds.width - 24)
  // Caret stays aimed directly at the tray icon center (x = 1474)
  assert.ok(Math.abs((rightEdge.bounds.x + rightEdge.arrowLeft) - 1474) <= 24)

  // Centered icon in alert mode
  const midAlert = computeTrayWindowBounds({
    trayBounds: { x: 1120, y: 0, width: 32, height: 37 },
    workArea: wa,
    mode: 'alert',
    contentHeight: 162,
  })
  assert.equal(midAlert.bounds.width, 340)
  assert.equal(midAlert.bounds.height, 162)
  assert.equal(midAlert.bounds.x + midAlert.arrowLeft, 1136)
})

test('composeBadgedRgba & encodeRgbaPng render distinct Light/Dark silhouettes with coral-terracotta dot', () => {
  // Build a simple 16x16 alpha mask representing the cat silhouette in the center
  const srcW = 16
  const srcH = 16
  const src = Buffer.alloc(srcW * srcH * 4)
  for (let y = 4; y < 14; y++) {
    for (let x = 2; x < 11; x++) {
      const i = (y * srcW + x) * 4
      src[i + 3] = 255
    }
  }

  const light = composeBadgedRgba({ srcPixels: src, srcWidth: srcW, srcHeight: srcH, scale: 1, dark: false })
  const dark = composeBadgedRgba({ srcPixels: src, srcWidth: srcW, srcHeight: srcH, scale: 1, dark: true })
  assert.equal(light.width, 18)
  assert.equal(light.height, 18)

  // Inspect a cat body pixel at (x=4, y=10) -> padded to (x=4, y=12)
  const catIdx = (12 * light.width + 4) * 4
  assert.ok(light.rgba[catIdx] < 40 && light.rgba[catIdx + 3] === 255, 'light mode cat silhouette is dark ink')
  assert.ok(dark.rgba[catIdx] === 255 && dark.rgba[catIdx + 3] === 255, 'dark mode cat silhouette is crisp white')

  // Inspect dot center at upper-right (cx ~ 14, cy ~ 3)
  const dotIdx = (3 * light.width + 14) * 4
  assert.equal(light.rgba[dotIdx], 239)
  assert.equal(light.rgba[dotIdx + 1], 83)
  assert.equal(light.rgba[dotIdx + 2], 59)
  assert.equal(light.rgba[dotIdx + 3], 255)

  const png = encodeRgbaPng(light.rgba, light.width, light.height)
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
})

test('sanitizeTraySyncPayload & sanitizeTrayWindowAction block unsafe URLs and clamp fields', () => {
  const sync = sanitizeTraySyncPayload({
    lang: 'zh',
    theme: 'dark',
    unreadCount: 2,
    items: [
      {
        id: 'notif:1',
        category: 'reminder',
        title: '开会提醒',
        body: '请看 论文项目 A',
        bodyParts: [
          { t: '请看 ' },
          { t: '论文项目 A', h: '#/docs/projects/paper-a' },
          { t: ' 恶意链接', h: 'javascript:alert(1)' },
        ],
        hash: '#/docs/a',
        urgent: true,
        read: false,
      },
      { id: 'notif:2', category: 'report', title: '每日日报', body: '今日总结', hash: '#/docs/journal/1', urgent: true, read: true },
      { id: 'notif:bad', category: 'unknown_cat', title: 'Bad URL', hash: 'javascript:alert(1)' },
    ],
    arrival: {
      seq: 7,
      items: [{ id: 'notif:1', category: 'reminder', title: '开会提醒', hash: '#/docs/a' }],
    },
  })
  assert.equal(sync.items.length, 3)
  assert.equal(sync.items[0].hash, '#/docs/a')
  assert.deepEqual(sync.items[0].bodyParts, [
    { t: '请看 ' },
    { t: '论文项目 A', h: '#/docs/projects/paper-a' },
    { t: ' 恶意链接' },
  ])
  assert.equal(sync.items[1].category, 'report')
  assert.equal(sync.items[1].read, true)
  assert.equal(sync.items[2].hash, '#/inbox')
  assert.equal(sync.items[2].category, 'notice')
  assert.equal(sync.arrival.seq, 7)

  assert.equal(sanitizeTrayWindowAction({ type: 'unknown' }), null)
  assert.deepEqual(sanitizeTrayWindowAction({ type: 'navigate', hash: 'https://evil.test' }), { type: 'navigate', hash: '#/today' })
  assert.deepEqual(sanitizeTrayWindowAction({ type: 'openItem', id: 'notif:1', hash: '#/chat/ses_1' }), {
    type: 'openItem',
    id: 'notif:1',
    hash: '#/chat/ses_1',
  })
})

test('createTrayPopoverManager persists toggle across restart and suppresses alerts when Desktop Pet turns ON', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-tray-test-'))
  try {
    let petEnabled = false

    const makeHost = () => {
      const trayEvents = {}
      const winSent = []
      const mainSent = []
      const handlers = new Map()
      const listeners = new Map()
      let lastTitle = ''
      let lastToolTip = ''
      let visible = false
      let showInactiveCalls = 0

      class FakeTray {
        constructor() {}
        setImage() {}
        setToolTip(t) { lastToolTip = t }
        setTitle(t) { lastTitle = t }
        getBounds() { return { x: 1200, y: 0, width: 28, height: 24 } }
        on(ev, fn) { trayEvents[ev] = fn }
        popUpContextMenu() {}
        destroy() {}
      }

      class FakeBrowserWindow {
        constructor() {
          this.webContents = {
            mainFrame: {},
            on() {},
            setWindowOpenHandler() {},
            send(ch, payload) { winSent.push({ ch, payload }) },
          }
          this._ev = {}
        }
        setAlwaysOnTop() {}
        setVisibleOnAllWorkspaces() {}
        loadFile() {}
        on(ev, fn) { this._ev[ev] = fn }
        once(ev, fn) { if (ev === 'ready-to-show') fn() }
        setBounds() {}
        isDestroyed() { return false }
        isVisible() { return visible }
        show() { visible = true }
        showInactive() { visible = true; showInactiveCalls += 1 }
        focus() {}
        hide() { visible = false }
        destroy() { visible = false }
      }

      const fakeMainWin = {
        isDestroyed: () => false,
        webContents: { send: (ch, payload) => mainSent.push({ ch, payload }) },
      }

      const ipcMain = {
        handle: (ch, fn) => handlers.set(ch, fn),
        on: (ch, fn) => listeners.set(ch, fn),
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
          getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
          getPrimaryDisplay: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
        },
        ipcMain,
        trusted: () => {},
        getMainWindow: () => fakeMainWin,
        showWindow: () => {},
        capture: () => {},
        quitApp: () => {},
        isPetEnabled: () => petEnabled,
        togglePet: () => { petEnabled = !petEnabled; mgr.handlePetConfigChange() },
        loadBuildImage: () => ({ isEmpty: () => true, setTemplateImage() {} }),
        shortcut: 'CommandOrControl+Shift+Space',
      })
      mgr.createTray()
      return {
        mgr,
        getLastTitle: () => lastTitle,
        getLastToolTip: () => lastToolTip,
        isVisible: () => visible,
        getShowInactiveCalls: () => showInactiveCalls,
        mainSent,
      }
    }

    // Boot 1: default ON, Pet OFF -> new reminder shows title badge and pops alert window via showInactive()
    const h1 = makeHost()
    assert.equal(h1.mgr.getState().enabled, true)
    assert.equal(h1.mgr.getState().active, true)

    h1.mgr.syncReminders({
      lang: 'zh',
      theme: 'light',
      unreadCount: 1,
      items: [{ id: 'n1', category: 'reminder', title: '交周报', body: '18:00 前', hash: '#/today', urgent: true, read: false }],
      arrival: { seq: 1, items: [{ id: 'n1', category: 'reminder', title: '交周报', body: '18:00 前', hash: '#/today', urgent: true, read: false }] },
    })
    if (process.platform === 'darwin') assert.equal(h1.getLastTitle(), ' 1')
    assert.equal(h1.getLastToolTip(), 'AnywhereAI · 1')
    assert.equal(h1.getShowInactiveCalls(), 1)
    assert.equal(h1.isVisible(), true)

    // Turn Desktop Pet ON -> immediately clears menu bar title/tooltip and hides alert window!
    petEnabled = true
    h1.mgr.handlePetConfigChange()
    assert.equal(h1.mgr.getState().active, false)
    assert.equal(h1.mgr.getState().suppressedReason, 'pet_enabled')
    if (process.platform === 'darwin') assert.equal(h1.getLastTitle(), '')
    assert.equal(h1.getLastToolTip(), 'AnywhereAI')
    assert.equal(h1.isVisible(), false)

    // While Desktop Pet is ON, another new reminder MUST NOT pop the menu bar alert box!
    h1.mgr.syncReminders({
      lang: 'zh',
      theme: 'light',
      unreadCount: 2,
      items: [{ id: 'n2', category: 'reminder', title: '开会', body: '马上开始', hash: '#/calendar', urgent: true, read: false }],
      arrival: { seq: 2, items: [{ id: 'n2', category: 'reminder', title: '开会', body: '马上开始', hash: '#/calendar', urgent: true, read: false }] },
    })
    assert.equal(h1.getShowInactiveCalls(), 1, 'no menu bar alert popup while Desktop Pet is enabled')
    assert.equal(h1.isVisible(), false)

    // Turn Desktop Pet OFF -> badge resumes; then user turns Menu Bar Notifications OFF -> persisted!
    petEnabled = false
    h1.mgr.handlePetConfigChange()
    assert.equal(h1.mgr.getState().active, true)
    if (process.platform === 'darwin') assert.equal(h1.getLastTitle(), ' 2')

    h1.mgr.setEnabled(false)
    assert.equal(h1.mgr.getState().enabled, false)
    assert.equal(h1.mgr.getState().active, false)
    assert.equal(h1.mgr.getState().suppressedReason, 'user_disabled')
    if (process.platform === 'darwin') assert.equal(h1.getLastTitle(), '')
    h1.mgr.shutdown()

    // Boot 2 (simulated app restart with same userData): remembers enabled=false and stays silent!
    const h2 = makeHost()
    assert.equal(h2.mgr.getState().enabled, false)
    assert.equal(h2.mgr.getState().active, false)
    h2.mgr.syncReminders({
      lang: 'zh',
      theme: 'light',
      unreadCount: 1,
      items: [{ id: 'n3', category: 'reminder', title: '重启后提醒', body: '不应弹出', hash: '#/today', urgent: true, read: false }],
      arrival: { seq: 1, items: [{ id: 'n3', category: 'reminder', title: '重启后提醒', body: '不应弹出', hash: '#/today', urgent: true, read: false }] },
    })
    assert.equal(h2.getShowInactiveCalls(), 0, 'stays silent after restart when disabled')
    if (process.platform === 'darwin') assert.equal(h2.getLastTitle(), '')

    // Re-enable -> persists true!
    h2.mgr.setEnabled(true)
    assert.equal(h2.mgr.getState().enabled, true)
    assert.equal(h2.mgr.getState().active, true)
    if (process.platform === 'darwin') assert.equal(h2.getLastTitle(), ' 1')

    // Regression: once renderer syncs unreadCount=0 (all notifications viewed/read),
    // a stale fallback badge call (e.g. from pending inbox items) MUST NOT resurrect an unread menu bar badge!
    h2.mgr.syncReminders({
      lang: 'zh',
      theme: 'light',
      unreadCount: 0,
      items: [{ id: 'n3', category: 'approval', title: '已读审批', body: '已看过', hash: '#/inbox', urgent: true, read: true }],
      arrival: null,
    })
    assert.equal(h2.mgr.getState().unreadCount, 0)
    assert.equal(h2.mgr.getState().showBadge, false)
    if (process.platform === 'darwin') assert.equal(h2.getLastTitle(), '')
    h2.mgr.setFallbackBadge(4)
    assert.equal(h2.mgr.getState().unreadCount, 0)
    assert.equal(h2.mgr.getState().showBadge, false)
    if (process.platform === 'darwin') assert.equal(h2.getLastTitle(), '')
    assert.equal(h2.getLastToolTip(), 'AnywhereAI')
    h2.mgr.shutdown()

    // Boot 3 (simulated restart after re-enabling): remembers enabled=true!
    const h3 = makeHost()
    assert.equal(h3.mgr.getState().enabled, true)
    assert.equal(h3.mgr.getState().active, true)
    h3.mgr.shutdown()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('tray right-click context menu uses clean single-language labels matching synced lang', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-tray-lang-'))
  try {
    const trayEvents = {}
    let poppedMenu = null
    class FakeTray {
      setImage() {}
      setToolTip() {}
      setTitle() {}
      getBounds() { return { x: 1200, y: 0, width: 28, height: 24 } }
      on(ev, fn) { trayEvents[ev] = fn }
      popUpContextMenu(m) { poppedMenu = m }
      destroy() {}
    }
    class FakeBrowserWindow {
      constructor() {
        this.webContents = { mainFrame: {}, on() {}, setWindowOpenHandler() {}, send() {} }
      }
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      loadFile() {}
      on() {}
      once() {}
      setBounds() {}
      isDestroyed() { return false }
      isVisible() { return false }
      hide() {}
      destroy() {}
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
        getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
      },
      ipcMain: { handle() {}, on() {} },
      trusted: () => {},
      getMainWindow: () => null,
      showWindow: () => {},
      capture: () => {},
      quitApp: () => {},
      isPetEnabled: () => false,
      togglePet: () => {},
      loadBuildImage: () => ({ isEmpty: () => true, setTemplateImage() {} }),
      shortcut: 'CommandOrControl+Shift+Space',
    })
    mgr.createTray()

    // Default / zh: clean Chinese labels without redundant "English · 中文" pairs
    trayEvents['right-click']()
    const zhLabels = poppedMenu.filter((i) => i.label).map((i) => i.label)
    assert.ok(zhLabels.includes('打开 AnywhereAI'))
    assert.ok(zhLabels.includes('快速记录'))
    assert.ok(zhLabels.includes('退出'))
    assert.ok(zhLabels.every((l) => !l.includes(' · ')), `unexpected bilingual menu label: ${zhLabels.join(', ')}`)

    // Switch to en: clean English labels with no CJK characters
    mgr.syncReminders({ lang: 'en', theme: 'light', unreadCount: 0, items: [], arrival: null })
    trayEvents['right-click']()
    const enLabels = poppedMenu.filter((i) => i.label).map((i) => i.label)
    assert.ok(enLabels.includes('Open AnywhereAI'))
    assert.ok(enLabels.includes('Quick capture'))
    assert.ok(enLabels.includes('Quit'))
    assert.ok(enLabels.every((l) => !/[\u4e00-\u9fff]/.test(l)), `unexpected CJK in en menu: ${enLabels.join(', ')}`)
    mgr.shutdown()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
