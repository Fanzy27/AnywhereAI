'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')

const {
  resolvePetDock,
  sanitizePetSnapshot,
  parseMacFilenamesPlist,
  createDesktopPetManager,
} = require('../src/desktop-pet.cjs')
const { renderMarkdown, renderInline, safeExternalUrl } = require('../src/pet/pet-markdown.js')

const WA = { x: 0, y: 25, width: 1440, height: 835 }

test('pet-markdown: resists HTML/attribute/comment-smuggling XSS and wikilink traversal', () => {
  const payloads = [
    '<script>alert(1)</script>',
    '<sc<!-- todo: 1 -->ript>alert(1)</sc<!-- todo: 1 -->ript>',
    '<img src=x onerror=alert(1)>',
    '[click](javascript:alert(1))',
    '[click](java<!-- todo: 1 -->script:alert(1))',
    '[click](vbscript:msgbox(1))',
    '[click](data:text/html,<script>alert(1)</script>)',
    '[x](https://example.com/" onclick="alert(1))',
    '![alt](javascript:alert(1))',
    '[[../etc/passwd]]',
    '[[sub/../../secret|safe-alias]]',
    '[[a\x00b]]',
  ]
  for (const p of payloads) {
    const html = renderMarkdown(p)
    assert.equal(/<script\b/i.test(html), false, `script tag leaked for ${p}: ${html}`)
    assert.equal(/<img\b/i.test(html), false, `img tag leaked for ${p}: ${html}`)
    assert.equal(/\bonerror\s*=/i.test(html) && !/&lt;/.test(html), false, `raw onerror leaked for ${p}`)
    assert.equal(/href="(?:javascript|vbscript|data):/i.test(html), false, `unsafe href leaked for ${p}: ${html}`)
    assert.equal(/data-nav=/.test(html), false, `traversal wikilink leaked for ${p}: ${html}`)
  }

  // Control characters / tabs inside URL schemes
  assert.equal(safeExternalUrl('  \tjavascript:alert(1)'), '')
  assert.equal(safeExternalUrl('https://example.com/\r\nX-Inject: 1'), '')
  // Placeholder characters cannot forge slots
  const forged = renderInline('\uE0000\uE001 `code`')
  assert.equal(forged.includes('\uE000'), false)
  assert.match(forged, /<code class="md-inline-code">code<\/code>/)
})

test('pet-renderer: renderAttachmentTray escapes and validates previewDataUrl to block HTML attribute breakout', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'pet', 'pet-renderer.js'), 'utf8')
  // Verify the source never interpolates raw unescaped a.previewDataUrl into <img src="...">
  assert.equal(
    /src="\$\{a\.previewDataUrl\}"/.test(src),
    false,
    'pet-renderer.js must validate and escape previewDataUrl before interpolating into img src',
  )
})

test('desktop-pet: parseMacFilenamesPlist survives out-of-range numeric XML entities without RangeError', () => {
  const plist = `<?xml version="1.0"?><plist><array><string>/tmp/ok&#x99999999;file&#999999999;.txt</string></array></plist>`
  assert.doesNotThrow(() => parseMacFilenamesPlist(plist))
  const paths = parseMacFilenamesPlist(plist)
  assert.deepEqual(paths, ['/tmp/okfile.txt'])
})

test('desktop-pet: sanitizePetSnapshot counts handle 32-bit overflow cleanly and resolvePetDock never inverts on tiny displays', () => {
  const snap = sanitizePetSnapshot({
    workingCount: 4294967296,
    waitingCount: 2147483648,
    openTodoCount: Infinity,
    todayEventCount: -5,
  })
  assert.ok(snap.workingCount > 0, '4294967296 must not wrap to 0')
  assert.ok(snap.waitingCount > 0, '2147483648 must not wrap to 0')
  assert.equal(snap.openTodoCount, 0)
  assert.equal(snap.todayEventCount, 0)

  const tinyWa = { x: 100, y: 50, width: 120, height: 100 }
  const docked = resolvePetDock(160, 100, tinyWa)
  assert.ok(docked.anchorX >= tinyWa.x && docked.anchorX <= tinyWa.x + tinyWa.width, `anchorX ${docked.anchorX} out of tinyWa`)
  assert.ok(docked.anchorY >= tinyWa.y && docked.anchorY <= tinyWa.y + tinyWa.height, `anchorY ${docked.anchorY} out of tinyWa`)
})

test('desktop-pet: runScreenCapture checks macOS denied/restricted permission upfront, handles bounds-only display, and recovers from snip load failure without E_BUSY deadlock', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-pet-snip-adv-'))
  const createdWindows = []
  let getSourcesCalls = 0
  let macScreenPerm = 'denied'
  const ipcOnHandlers = new Map()
  const ipcHandleHandlers = new Map()
  const removedHandlers = []
  const removedListeners = []

  class MockBrowserWindow extends EventEmitter {
    constructor(opts) {
      super()
      this.opts = opts
      this.destroyed = false
      this.visible = false
      this.focused = false
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height }
      this.sent = []
      const self = this
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { id: createdWindows.length + 1 },
        setWindowOpenHandler: () => {},
        setBackgroundThrottling: () => {},
        send: (ch, payload) => { self.sent.push({ ch, payload }) },
        focus: () => {},
      })
      createdWindows.push(this)
    }
    isDestroyed() { return this.destroyed }
    isMinimized() { return false }
    isVisible() { return this.visible }
    isFocused() { return this.focused }
    setBounds(b) { this.bounds = { ...b } }
    setFocusable() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    showInactive() { this.visible = true }
    show() { this.visible = true }
    hide() { this.visible = false }
    focus() { this.focused = true; this.emit('focus') }
    loadFile() {}
    destroy() { this.destroyed = true; this.visible = false; this.emit('closed') }
  }

  const ipcMain = {
    on: (ch, fn) => {
      if (!ipcOnHandlers.has(ch)) ipcOnHandlers.set(ch, [])
      ipcOnHandlers.get(ch).push(fn)
    },
    handle: (ch, fn) => ipcHandleHandlers.set(ch, fn),
    removeHandler: (ch) => { removedHandlers.push(ch); ipcHandleHandlers.delete(ch) },
    removeListener: (ch, fn) => {
      removedListeners.push({ ch, fn })
      const arr = ipcOnHandlers.get(ch)
      if (arr) {
        const idx = arr.indexOf(fn)
        if (idx >= 0) arr.splice(idx, 1)
        if (arr.length === 0) ipcOnHandlers.delete(ch)
      }
    },
  }

  // Secondary display with negative coordinates and ONLY `bounds` (no `size` property)
  const secondaryDisplay = { id: 2, workArea: { x: -1920, y: 25, width: 1920, height: 1055 }, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }
  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => ({ id: 1, workArea: WA, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }),
    getAllDisplays: () => [
      { id: 1, workArea: WA, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
      secondaryDisplay,
    ],
    getDisplayNearestPoint: (pt) => (pt && pt.x < 0 ? secondaryDisplay : { id: 1, workArea: WA, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }),
    getCursorScreenPoint: () => ({ x: -500, y: 400 }),
  })

  const desktopCapturer = {
    getSources: async () => {
      getSourcesCalls += 1
      return [{
        display_id: '2',
        thumbnail: { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=' },
      }]
    },
  }

  const mgr = createDesktopPetManager({
    app: Object.assign(new EventEmitter(), { isReady: () => true, getPath: () => tmpDir }),
    BrowserWindow: MockBrowserWindow,
    screen,
    ipcMain,
    desktopCapturer,
    systemPreferences: { getMediaAccessStatus: () => macScreenPerm },
    trusted: () => {},
    getMainWindow: () => null,
    showWindow: () => {},
    capture: () => {},
    onConfigChange: () => {},
  })

  try {
    mgr.configure({ enabled: true })
    const petWin = createdWindows[0]
    petWin.visible = true
    const petEv = { sender: petWin.webContents, senderFrame: petWin.webContents.mainFrame }
    const captureHandler = ipcHandleHandlers.get('aa:pet-win:capture-screen')

    // 1. On macOS, when TCC screen permission is 'denied', return E_PERMISSION immediately without calling desktopCapturer.getSources
    if (process.platform === 'darwin') {
      const deniedRes = await captureHandler(petEv)
      assert.deepEqual(deniedRes, { ok: false, code: 'E_PERMISSION' })
      assert.equal(getSourcesCalls, 0, 'must not call desktopCapturer.getSources when macOS screen TCC is denied')
    }

    // 2. Grant permission -> capture on bounds-only secondary display -> simulate snip.html did-fail-load -> must NOT deadlock in E_BUSY!
    macScreenPerm = 'granted'
    const capPromise = captureHandler(petEv)
    // Wait for async getSources + snipWin creation
    await new Promise((r) => setTimeout(r, 140))
    assert.equal(createdWindows.length, 2, 'snip window created on secondary display even without display.size')
    const snipWin = createdWindows[1]
    assert.equal(snipWin.bounds.x, -1920)
    assert.equal(snipWin.bounds.width, 1920)

    // Simulate snip.html load failure
    snipWin.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED')
    const failRes = await capPromise
    assert.equal(failRes.ok, false)
    assert.equal(failRes.code, 'E_CAPTURE_FAILED')
    assert.equal(snipWin.isDestroyed(), true, 'failed snip window must be destroyed')
    assert.equal(petWin.isVisible(), true, 'pet window must be restored after capture failure')

    // 3. Subsequent capture must NOT return E_BUSY -> cancel via Escape cleanly
    const cap2 = captureHandler(petEv)
    await new Promise((r) => setTimeout(r, 140))
    const snipWin2 = createdWindows[2]
    assert.ok(snipWin2, 'second capture starts cleanly (no E_BUSY deadlock)')
    const cancelFns = ipcOnHandlers.get('aa:pet-snip:cancel') || []
    assert.equal(cancelFns.length, 1)
    cancelFns[0]({ sender: snipWin2.webContents, senderFrame: snipWin2.webContents.mainFrame })
    const cancelRes = await cap2
    assert.deepEqual(cancelRes, { ok: false, canceled: true })

    // 4. Multi-display drag-move clamps bounds inside target display workArea
    const dragStart = ipcOnHandlers.get('aa:pet-win:drag-start')[0]
    const dragMove = ipcOnHandlers.get('aa:pet-win:drag-move')[0]
    const dragEnd = ipcOnHandlers.get('aa:pet-win:drag-end')[0]
    const startCfg = mgr.getConfig()
    dragStart(petEv, { screenX: startCfg.anchorX, screenY: startCfg.anchorY })
    // Drag way off far-left of secondary display
    dragMove(petEv, { screenX: -2500, screenY: -300 })
    assert.ok(petWin.bounds.x >= secondaryDisplay.workArea.x - 12, `drag-move must keep pet visible on display, got x=${petWin.bounds.x}`)
    assert.ok(petWin.bounds.y >= secondaryDisplay.workArea.y - 12, `drag-move must keep pet below menu bar, got y=${petWin.bounds.y}`)
    dragEnd(petEv, { screenX: -1910, screenY: 400 })
    assert.equal(mgr.getConfig().dock, 'left')
    assert.equal(mgr.getConfig().anchorX, secondaryDisplay.workArea.x + 6)

    // 5. shutdown cleans up IPC handlers & listeners
    mgr.shutdown()
    assert.equal(ipcHandleHandlers.size, 0, 'shutdown must remove all ipcMain.handle registrations')
    assert.equal(ipcOnHandlers.size, 0, 'shutdown must remove all ipcMain.on registrations')
  } finally {
    mgr.shutdown()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('snip-renderer: computes exact object-fit:cover crop on aspect-mismatched displays, clamps coords, and cancels on image onerror', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'pet', 'snip-renderer.js'), 'utf8')
  const elements = {}
  for (const id of ['bg-img', 'scrim', 'hint', 'cancel-btn', 'sel', 'dim']) {
    elements[id] = {
      style: {},
      textContent: '',
      src: '',
      naturalWidth: 0,
      naturalHeight: 0,
      addEventListener() {},
    }
  }
  const winListeners = {}
  const drawCalls = []
  const submitted = []
  let cancelCount = 0
  let initCb = null
  const createdImages = []

  class FakeImage {
    constructor() {
      this.naturalWidth = 0
      this.naturalHeight = 0
      this.onload = null
      this.onerror = null
      createdImages.push(this)
    }
    set src(v) { this._src = v }
    get src() { return this._src }
  }

  const sandbox = {
    window: {
      innerWidth: 1440,
      innerHeight: 860, // shorter than 900 due to macOS menu bar -> aspect mismatch vs 2880x1800 screenshot!
      aaPetSnip: {
        ready() {},
        onInit: (cb) => { initCb = cb },
        submit: (p) => submitted.push(p),
        cancel: () => { cancelCount += 1 },
      },
      addEventListener: (ev, fn) => { winListeners[ev] = fn },
    },
    document: {
      getElementById: (id) => elements[id],
      createElement: (tag) => {
        assert.equal(tag, 'canvas')
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            drawImage: (...args) => drawCalls.push(args),
          }),
          toDataURL: () => 'data:image/png;base64,AAAA',
        }
      },
    },
    Image: FakeImage,
    URLSearchParams,
  }
  vm.runInNewContext(src, sandbox)

  // Case 1: 2x Retina 2880x1800 image rendered in 1440x860 viewport with object-fit: cover
  // scale = max(1440/2880, 860/1800) = 0.5 -> rendered size 1440x900 -> top/bottom cropped by 20 CSS px (40 image px)!
  initCb({ lang: 'en', imageDataUrl: 'data:image/png;base64,VALID' })
  const img = createdImages[0]
  img.naturalWidth = 2880
  img.naturalHeight = 1800
  img.onload()

  // Drag from (100, 100) to (300, 200), then also test out-of-bounds drag clamping
  winListeners.pointerdown({ button: 0, clientX: 100, clientY: 100 })
  winListeners.pointermove({ clientX: 300, clientY: 200 })
  winListeners.pointerup({ button: 0, clientX: 300, clientY: 200 })

  assert.equal(submitted.length, 1)
  assert.equal(drawCalls.length, 1)
  const [, sx, sy, sw, sh] = drawCalls[0]
  assert.equal(sx, 200)
  // Because object-fit: cover vertically centers 900px inside 860px (20px offset top = 40px in natural image),
  // CSS y=100 maps to natural y = (100 + 20) * 2 = 240, NOT Math.round(100 * 1800/860) = 209!
  assert.equal(sy, 240, `object-fit: cover crop Y must account for centered overflow (expected 240, got ${sy})`)
  assert.equal(sw, 400)
  assert.equal(sh, 200)

  // Double-submit guard: a second pointerup after submit must NOT submit twice
  winListeners.pointerdown({ button: 0, clientX: 10, clientY: 10 })
  winListeners.pointerup({ button: 0, clientX: 10, clientY: 10 })
  assert.equal(submitted.length, 1, 'must not double-submit after already settled')

  // Case 2: fresh instance where image fails to load (onerror) -> must call cancel cleanly instead of hanging!
  const sandbox2 = {
    ...sandbox,
    window: {
      ...sandbox.window,
      aaPetSnip: {
        ready() {},
        onInit: (cb) => { initCb = cb },
        submit: () => {},
        cancel: () => { cancelCount += 1 },
      },
      addEventListener: (ev, fn) => { winListeners[ev] = fn },
    },
    Image: FakeImage,
  }
  createdImages.length = 0
  cancelCount = 0
  vm.runInNewContext(src, sandbox2)
  initCb({ lang: 'en', imageDataUrl: 'data:image/png;base64,BROKEN' })
  assert.equal(typeof createdImages[0].onerror, 'function', 'snip-renderer must attach image onerror handler')
  createdImages[0].onerror()
  assert.equal(cancelCount, 1, 'corrupt screenshot dataUrl must cancel cleanly instead of trapping fullscreen overlay')
})
