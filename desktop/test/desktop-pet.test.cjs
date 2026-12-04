'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const {
  resolvePetDock,
  resolvePetAlwaysOnTopLevel,
  isMainWindowActive,
  computePetWindowBounds,
  isCursorInPetZone,
  normalizePetConfig,
  sanitizePetSnapshot,
  sanitizePetAction,
  decodeFileUriToPath,
  parseMacFilenamesPlist,
  extractPathsFromUriList,
  readLocalFilesSafe,
  readClipboardAttachments,
  createDesktopPetManager,
} = require('../src/desktop-pet.cjs')
const { renderMarkdown, renderInline, safeExternalUrl } = require('../src/pet/pet-markdown.js')

const WA = { x: 0, y: 25, width: 1440, height: 835 } // macOS display with menu bar + Dock

test('resolvePetDock snaps cleanly to bottom, left, right bezels and keeps free space in 1+2 hybrid', () => {
  const b = resolvePetDock(900, 845, WA)
  assert.equal(b.dock, 'bottom')
  assert.equal(b.anchorY, WA.y + WA.height)

  const l = resolvePetDock(28, 420, WA)
  assert.equal(l.dock, 'left')
  assert.equal(l.anchorX, WA.x + 6)

  const r = resolvePetDock(1412, 420, WA)
  assert.equal(r.dock, 'right')
  assert.equal(r.anchorX, WA.x + WA.width - 6)

  const f = resolvePetDock(640, 360, WA)
  assert.equal(f.dock, 'free')
  assert.equal(f.anchorX, 640)
  assert.equal(f.anchorY, 360)
})

test('computePetWindowBounds keeps cat pixel-locked across idle, persistent alert, and Scheme A panel modes', () => {
  const cases = [
    { dock: 'bottom', anchorX: 1120, anchorY: WA.y + WA.height },
    { dock: 'bottom', anchorX: 90, anchorY: WA.y + WA.height }, // near left corner
    { dock: 'left', anchorX: 6, anchorY: 420 },
    { dock: 'right', anchorX: WA.width - 6, anchorY: 420 },
    { dock: 'free', anchorX: 680, anchorY: 460 },
    { dock: 'free', anchorX: 680, anchorY: 130 }, // near top -> opens below!
  ]

  for (const c of cases) {
    const idle = computePetWindowBounds({ ...c, wa: WA, viewMode: 'idle' })
    const alert = computePetWindowBounds({ ...c, wa: WA, viewMode: 'alert' })
    const panel = computePetWindowBounds({ ...c, wa: WA, viewMode: 'panel' })

    // Minimal snug idle footprint check (so Finder behind the cat stays unobstructed!)
    if (c.dock === 'bottom') {
      assert.ok(idle.bounds.width <= 132 && idle.bounds.height <= 88, 'idle bottom footprint hugs cat snugly')
    }

    for (const [label, lay] of [['idle', idle], ['alert', alert], ['panel', panel]]) {
      assert.equal(lay.bounds.x + lay.localX, lay.anchorX, `${label} X pixel-lock for ${c.dock}`)
      assert.equal(lay.bounds.y + lay.localY, lay.anchorY, `${label} Y pixel-lock for ${c.dock}`)
      assert.equal(lay.anchorX, idle.anchorX, `${label} anchorX preserved for ${c.dock}`)
      assert.equal(lay.anchorY, idle.anchorY, `${label} anchorY preserved for ${c.dock}`)
      assert.ok(lay.bounds.x >= WA.x, `${label} left edge inside workArea for ${c.dock}`)
      assert.ok(lay.bounds.x + lay.bounds.width <= WA.x + WA.width, `${label} right edge inside workArea for ${c.dock}`)
      assert.ok(lay.bounds.y >= WA.y, `${label} top edge inside workArea for ${c.dock}`)
    }
  }

  const nearTop = computePetWindowBounds({ dock: 'free', anchorX: 680, anchorY: 130, wa: WA, viewMode: 'panel' })
  assert.equal(nearTop.panelSide, 'below')
})

test('isCursorInPetZone catches Finder drags over both cat and persistent alert card while passing transparent corners', () => {
  const alertLayout = computePetWindowBounds({ dock: 'bottom', anchorX: 1120, anchorY: WA.y + WA.height, wa: WA, viewMode: 'alert' })

  // Over the Q-cat itself
  assert.equal(isCursorInPetZone({ x: 1120, y: WA.y + WA.height - 25 }, alertLayout), true)
  // Over the persistent alert card directly above the cat
  assert.equal(isCursorInPetZone({ x: 1120, y: alertLayout.bounds.y + 60 }, alertLayout), true)
  // Far outside in Finder window -> click-through
  assert.equal(isCursorInPetZone({ x: 300, y: 300 }, alertLayout), false)

  // Idle & panel modes snugly bound interactive surfaces so Finder drops always hit
  const idleLayout = computePetWindowBounds({ dock: 'bottom', anchorX: 1120, anchorY: WA.y + WA.height, wa: WA, viewMode: 'idle' })
  assert.equal(isCursorInPetZone({ x: 1120, y: WA.y + WA.height - 20 }, idleLayout), true)
})

test('normalizePetConfig, sanitizePetAction (including chatAnywhere attachments) and sanitizePetSnapshot exclude agent-reply alerts', () => {
  const cfg = normalizePetConfig({ enabled: true, dock: 'bogus', scale: 'huge', anchorX: 500.4 })
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.dock, 'bottom')
  assert.equal(cfg.scale, 'md')
  assert.equal(cfg.anchorX, 500)

  assert.equal(sanitizePetAction({ type: 'navigate', hash: 'javascript:alert(1)' }), null)
  assert.equal(sanitizePetAction({ type: 'navigate', hash: 'https://evil.test' }), null)
  assert.deepEqual(sanitizePetAction({ type: 'navigate', hash: '#/inbox/req_123', reqId: 'r1' }), {
    type: 'navigate',
    reqId: 'r1',
    hash: '#/inbox/req_123',
  })
  assert.equal(sanitizePetAction({ type: 'addTodo', text: '   ' }), null)

  assert.equal(sanitizePetAction({ type: 'chatAnywhere', text: '   ', attachments: [] }), null)
  const chatWithAtt = sanitizePetAction({
    type: 'chatAnywhere',
    reqId: 'r3',
    text: '',
    attachments: [
      { name: 'screen.png', kind: 'image', mediaType: 'image/png', size: 12, dataBase64: 'SGVsbG8=' },
      { name: 'bad.png', kind: 'image', mediaType: 'image/png', dataBase64: 'not*valid*base64!!!' },
    ],
  })
  assert.equal(chatWithAtt.type, 'chatAnywhere')
  assert.equal(chatWithAtt.attachments.length, 1)
  assert.equal(chatWithAtt.attachments[0].name, 'screen.png')
  assert.equal(chatWithAtt.attachments[0].kind, 'image')

  const snap = sanitizePetSnapshot({
    lang: 'en',
    theme: 'dark',
    petMood: 'hacked',
    waiting: [{ id: '1', kind: 'approval', title: 'Run build' }],
    chiefMessages: [{ id: 'm1', role: 'agent', text: 'Fixed it', streaming: true, at: 100 }],
    incomingMessages: [{ id: 'inc1', text: 'Should be stripped' }],
  })
  assert.equal(snap.lang, 'en')
  assert.equal(snap.theme, 'dark')
  assert.equal(snap.petMood, 'idle')
  assert.equal(snap.waiting.length, 1)
  assert.equal(snap.chiefMessages.length, 1)
  assert.equal(snap.chiefMessages[0].streaming, true)
  assert.equal('incomingMessages' in snap, false)

  // Long Markdown replies survive up to 4200 chars without truncating at old 900-char limit
  const longMd = 'a'.repeat(2500)
  const snapLong = sanitizePetSnapshot({ chiefMessages: [{ id: 'm2', role: 'agent', text: longMd, at: 200 }] })
  assert.equal(snapLong.chiefMessages[0].text.length, 2500)

  // openExternal action strictly allows http/https/mailto and blocks dangerous schemes
  assert.equal(sanitizePetAction({ type: 'openExternal', url: 'javascript:alert(1)' }), null)
  assert.equal(sanitizePetAction({ type: 'openExternal', url: 'file:///etc/passwd' }), null)
  assert.deepEqual(sanitizePetAction({ type: 'openExternal', reqId: 'r9', url: 'https://example.com/docs' }), {
    type: 'openExternal',
    reqId: 'r9',
    url: 'https://example.com/docs',
  })
})

test('pet-markdown renders GFM blocks/inline cleanly and neutralizes XSS & dangerous links', () => {
  const sample = [
    '# 标题一',
    '',
    '这是 **加粗**、*斜体*、~~删除~~ 和 `foo_bar **raw**` 代码，还有 [文档](https://example.com/a(1)) 和 [[inbox/tasks|待办]]。',
    '',
    '- [x] 已完成项',
    '- [ ] 未完成项',
    '  - 嵌套子项',
    '',
    '> 引用提示',
    '',
    '| 列A | 列B |',
    '| :--- | ---: |',
    '| `x` | 42 |',
    '',
    '```ts',
    'const x = a < b && c > d',
    '```',
  ].join('\n')

  const html = renderMarkdown(sample, { copyLabel: '复制' })
  assert.match(html, /<h1 class="md-h md-h1">标题一<\/h1>/)
  assert.match(html, /<strong>加粗<\/strong>/)
  assert.match(html, /<em>斜体<\/em>/)
  assert.match(html, /<del>删除<\/del>/)
  assert.match(html, /<code class="md-inline-code">foo_bar \*\*raw\*\*<\/code>/)
  assert.match(html, /<a class="md-link" href="https:\/\/example\.com\/a\(1\)" data-ext-url="https:\/\/example\.com\/a\(1\)"/)
  assert.match(html, /<button type="button" class="md-wikilink" data-nav="#\/docs\/inbox%2Ftasks">待办<\/button>/)
  assert.match(html, /class="md-li is-task is-checked"/)
  assert.match(html, /<blockquote class="md-quote">/)
  assert.match(html, /<table class="md-table">/)
  assert.match(html, /style="text-align:right">42<\/td>/)
  assert.match(html, /<span class="md-code-lang">ts<\/span>/)
  assert.match(html, /data-md-copy>复制<\/button>/)
  assert.match(html, /<code>const x = a &lt; b &amp;&amp; c &gt; d<\/code>/)

  // Unclosed streaming code fence renders safely without crashing or losing code
  const streamingHtml = renderMarkdown('分析中：\n```python\nprint("hi")', { streaming: true })
  assert.match(streamingHtml, /<span class="md-code-lang">python<\/span>/)
  assert.match(streamingHtml, /print\(&quot;hi&quot;\)/)

  // XSS payloads & dangerous URL schemes are escaped and never emit executable tags or hrefs
  const xss = renderMarkdown('<script>alert(1)</script> <img src=x onerror=alert(2)> [click](javascript:alert(3)) [bad](data:text/html,hi) [[../etc/passwd]] \uE0000\uE001')
  assert.equal(xss.includes('<script>'), false)
  assert.equal(xss.includes('<img'), false)
  assert.equal(xss.includes('javascript:'), false)
  assert.equal(xss.includes('data:text/html'), false)
  assert.equal(xss.includes('data-nav'), false)
  assert.equal(safeExternalUrl('javascript:alert(1)'), '')
  assert.equal(safeExternalUrl('https://anywhereai.app'), 'https://anywhereai.app/')

  // Underscores inside identifiers stay untouched
  const ident = renderInline('my_var_name and another_var')
  assert.equal(ident.includes('<em>'), false)
})

test('file URI decoding, macOS plist parsing, readLocalFilesSafe, and Electron 44 clipboard.read() work for drops & screenshots', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-pet-test-'))
  try {
    const txtPath = path.join(tmpDir, 'notes & plan.md')
    const svgPath = path.join(tmpDir, 'diagram.svg')
    const subDir = path.join(tmpDir, 'folder')
    fs.writeFileSync(txtPath, '# Hello\n', 'utf8')
    fs.writeFileSync(svgPath, '<svg></svg>', 'utf8')
    fs.mkdirSync(subDir)

    const txtUri = pathToFileURL(txtPath).href
    assert.equal(decodeFileUriToPath(txtUri), txtPath)
    assert.equal(decodeFileUriToPath('file:///.file/id=12345.6789'), '')
    assert.equal(decodeFileUriToPath('https://example.com/a.png'), '')

    const plist = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><array><string>${txtPath.replace(/&/g, '&amp;')}</string></array></plist>`
    assert.deepEqual(parseMacFilenamesPlist(plist), [txtPath])
    assert.deepEqual(extractPathsFromUriList(`# comment\n${txtUri}\n`), [txtPath])

    // readLocalFilesSafe accepts both raw paths & file:// URIs, deduplicates, counts folders, and keeps SVG as kind='file'
    const readRes = readLocalFilesSafe([txtPath, txtUri, svgPath, subDir])
    assert.equal(readRes.files.length, 2)
    assert.equal(readRes.skippedNonFiles, 1)
    assert.equal(readRes.files[0].name, 'notes & plan.md')
    assert.equal(readRes.files[0].mediaType, 'text/markdown')
    assert.equal(readRes.files[1].name, 'diagram.svg')
    assert.equal(readRes.files[1].kind, 'file')

    // Clipboard Pass 1: macOS Finder copied file (NSFilenamesPboardType + Finder icon image/png) prioritizes the actual file!
    const plistClip = {
      read: async () => [{
        types: ['electron application/osclipboard;format="NSFilenamesPboardType"', 'image/png'],
        getType: async (t) => new Blob([t.includes('NSFilenamesPboardType') ? plist : Buffer.from([137, 80, 78, 71])]),
      }],
    }
    const fileClipRes = await readClipboardAttachments({ clipboard: plistClip })
    assert.equal(fileClipRes.files.length, 1)
    assert.equal(fileClipRes.files[0].name, 'notes & plan.md')

    // Clipboard Pass 2: Screenshot PNG on clipboard extracts image attachment cleanly
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
    const imgClip = {
      read: async () => [{
        types: ['image/png'],
        getType: async () => new Blob([pngBytes], { type: 'image/png' }),
      }],
    }
    const mockNativeImage = {
      createFromBuffer: () => ({
        isEmpty: () => false,
        getSize: () => ({ width: 640, height: 360 }),
        toPNG: () => pngBytes,
        toDataURL: () => `data:image/png;base64,${pngBytes.toString('base64')}`,
        resize: () => ({ toDataURL: () => `data:image/png;base64,${pngBytes.toString('base64')}` }),
      }),
    }
    const imgClipRes = await readClipboardAttachments({ clipboard: imgClip, nativeImage: mockNativeImage })
    assert.equal(imgClipRes.files.length, 1)
    assert.equal(imgClipRes.files[0].kind, 'image')
    assert.equal(imgClipRes.files[0].mediaType, 'image/png')
    assert.equal(imgClipRes.files[0].width, 640)
    assert.equal(imgClipRes.files[0].height, 360)
    assert.match(imgClipRes.files[0].name, /^screenshot-\d{6}\.png$/)
    assert.ok(imgClipRes.files[0].previewDataUrl.startsWith('data:image/png;base64,'))

    // Clipboard Pass 3: Plain text only returns empty so caller falls back to webContents.paste()
    const textClip = {
      read: async () => [{
        types: ['text/plain'],
        getType: async () => new Blob(['hello world'], { type: 'text/plain' }),
      }],
    }
    const textClipRes = await readClipboardAttachments({ clipboard: textClip })
    assert.equal(textClipRes.files.length, 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('resolvePetAlwaysOnTopLevel uses floating on macOS (below kCGDraggingWindowLevel) and screen-saver elsewhere', () => {
  assert.equal(resolvePetAlwaysOnTopLevel('darwin'), 'floating')
  assert.equal(resolvePetAlwaysOnTopLevel('win32'), 'screen-saver')
  assert.equal(resolvePetAlwaysOnTopLevel('linux'), 'screen-saver')
})

test('createDesktopPetManager uses standard focusable window (not NSPanel), floating level on macOS, and reliably collapses panel on blur', async () => {
  const { EventEmitter } = require('node:events')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-pet-mgr-'))
  const sampleFile = path.join(tmpDir, 'drop-note.txt')
  fs.writeFileSync(sampleFile, 'dropped content', 'utf8')

  const createdWindows = []
  class MockBrowserWindow extends EventEmitter {
    constructor(opts) {
      super()
      this.opts = opts
      this.destroyed = false
      this.visible = false
      this.focused = false
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height }
      this.alwaysOnTopCalls = []
      this.workspaceCalls = []
      this.ignoreMouseCalls = []
      this.focusCalls = 0
      this.showCalls = 0
      this.webFocusCalls = 0
      this.sent = []
      this.bgThrottling = null
      const self = this
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { id: 1 },
        setWindowOpenHandler: () => {},
        setBackgroundThrottling: (v) => { self.bgThrottling = v },
        send: (ch, payload) => { self.sent.push({ ch, payload }) },
        focus: () => { self.webFocusCalls++ },
      })
      createdWindows.push(this)
    }
    isDestroyed() { return this.destroyed }
    isMinimized() { return false }
    isVisible() { return this.visible }
    isFocused() { return this.focused }
    setBounds(b) { this.bounds = { ...b } }
    setFocusable() {}
    setAlwaysOnTop(flag, level, rel) { this.alwaysOnTopCalls.push({ flag, level, rel }) }
    setVisibleOnAllWorkspaces(flag, opts) { this.workspaceCalls.push({ flag, opts }) }
    setIgnoreMouseEvents(ignore, opts) { this.ignoreMouseCalls.push({ ignore, opts }) }
    showInactive() { this.visible = true }
    show() { this.visible = true; this.showCalls++ }
    focus() { this.focused = true; this.focusCalls++; this.emit('focus') }
    loadFile() {}
    destroy() { this.destroyed = true; this.emit('closed') }
  }

  const ipcOnHandlers = new Map()
  const ipcHandleHandlers = new Map()
  const ipcMain = {
    on: (ch, fn) => ipcOnHandlers.set(ch, fn),
    handle: (ch, fn) => ipcHandleHandlers.set(ch, fn),
    removeListener: () => {},
  }
  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => ({ id: 1, workArea: WA, bounds: WA, scaleFactor: 2 }),
    getAllDisplays: () => [{ id: 1, workArea: WA, bounds: WA, scaleFactor: 2 }],
    getDisplayNearestPoint: () => ({ id: 1, workArea: WA, bounds: WA, scaleFactor: 2 }),
    getCursorScreenPoint: () => ({ x: 500, y: 500 }),
  })
  const app = {
    isReady: () => true,
    getPath: () => tmpDir,
  }

  const mgr = createDesktopPetManager({
    app,
    BrowserWindow: MockBrowserWindow,
    screen,
    ipcMain,
    trusted: () => {},
    getMainWindow: () => null,
    showWindow: () => {},
    capture: () => {},
    onConfigChange: () => {},
  })

  try {
    mgr.configure({ enabled: true })
    assert.equal(createdWindows.length, 1)
    const petWin = createdWindows[0]
    const petEvent = { sender: petWin.webContents, senderFrame: petWin.webContents.mainFrame }

    // 1. Standard focusable frameless window (NO type: 'panel') & floating level on macOS for Finder drops
    assert.equal(petWin.opts.type, undefined, 'must not use non-activating NSPanel type on macOS')
    assert.equal(petWin.opts.focusable, true)
    assert.equal(petWin.opts.enableLargerThanScreen, true)
    assert.equal(petWin.opts.webPreferences.navigateOnDragDrop, false)
    assert.equal(petWin.bgThrottling, false)
    assert.equal(petWin.alwaysOnTopCalls[0].level, resolvePetAlwaysOnTopLevel(process.platform))
    if (process.platform === 'darwin') {
      assert.equal(petWin.alwaysOnTopCalls[0].level, 'floating')
      assert.equal(petWin.workspaceCalls.length, 1, 'setVisibleOnAllWorkspaces called once at creation')
    }

    // 2. Opening panel focuses the window (show + focus + webContents.focus)
    ipcOnHandlers.get('aa:pet-win:mode')(petEvent, { mode: 'panel', focus: true })
    assert.equal(petWin.showCalls >= 1, true)
    assert.equal(petWin.focusCalls >= 1, true)
    assert.equal(petWin.webFocusCalls >= 1, true)
    assert.equal(petWin.sent.at(-1).payload.viewMode, 'panel')

    // 3. Even if blur happens DURING the brief 150ms post-open grace window, deferred recheck still collapses panel!
    petWin.focused = false
    petWin.emit('blur')
    await new Promise((r) => setTimeout(r, 220))
    assert.equal(petWin.sent.at(-1).payload.viewMode, 'idle', 'fast outside-click blur collapses after grace')

    // 4. Blur after grace collapses immediately (0ms)
    ipcOnHandlers.get('aa:pet-win:mode')(petEvent, { mode: 'panel', focus: true })
    assert.equal(petWin.sent.at(-1).payload.viewMode, 'panel')
    await new Promise((r) => setTimeout(r, 180))
    petWin.focused = false
    petWin.emit('blur')
    assert.equal(petWin.sent.at(-1).payload.viewMode, 'idle', 'outside-click blur collapses panel immediately')

    // 5. Pinned / pending-attachment panel (`keepPanelOpen = true`) stays open on blur
    ipcOnHandlers.get('aa:pet-win:keep-open')(petEvent, true)
    ipcOnHandlers.get('aa:pet-win:mode')(petEvent, { mode: 'panel', focus: true })
    await new Promise((r) => setTimeout(r, 180))
    petWin.focused = false
    petWin.emit('blur')
    assert.equal(petWin.sent.at(-1).payload.viewMode, 'panel', 'pinned panel stays open on blur')
    ipcOnHandlers.get('aa:pet-win:keep-open')(petEvent, false)

    // 6. Dropped file IPC reads local file cleanly
    const dropRes = await ipcHandleHandlers.get('aa:pet-win:read-dropped-files')(petEvent, { paths: [sampleFile] })
    assert.equal(dropRes.ok, true)
    assert.equal(dropRes.files.length, 1)
    assert.equal(dropRes.files[0].name, 'drop-note.txt')
    assert.equal(Buffer.from(dropRes.files[0].dataBase64, 'base64').toString('utf8'), 'dropped content')
  } finally {
    mgr.shutdown()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('desktop pet suppresses proactive alert popups while main window is active/focused and resumes in background', async () => {
  const { EventEmitter } = require('node:events')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-pet-alert-suppress-'))

  // Pure helper checks
  assert.equal(isMainWindowActive(null), false)
  assert.equal(isMainWindowActive({ isDestroyed: () => true, isVisible: () => true, isMinimized: () => false, isFocused: () => true }), false)
  assert.equal(isMainWindowActive({ isDestroyed: () => false, isVisible: () => false, isMinimized: () => false, isFocused: () => true }), false)
  assert.equal(isMainWindowActive({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => true, isFocused: () => true }), false)
  assert.equal(isMainWindowActive({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => false }), false)
  assert.equal(isMainWindowActive({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => true }), true)

  const mainState = { destroyed: false, visible: true, minimized: false, focused: true }
  const mockMainWin = {
    isDestroyed: () => mainState.destroyed,
    isVisible: () => mainState.visible,
    isMinimized: () => mainState.minimized,
    isFocused: () => mainState.focused,
    webContents: { send: () => {} },
  }

  let petWin = null
  class MockPetWin extends EventEmitter {
    constructor(opts) {
      super()
      this.opts = opts
      this.destroyed = false
      this.visible = true
      this.focused = false
      this.sent = []
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { id: 1 },
        setWindowOpenHandler: () => {},
        setBackgroundThrottling: () => {},
        send: (ch, payload) => { this.sent.push({ ch, payload }) },
        focus: () => {},
      })
      petWin = this
    }
    isDestroyed() { return this.destroyed }
    isMinimized() { return false }
    isVisible() { return this.visible }
    isFocused() { return this.focused }
    setBounds() {}
    setFocusable() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    showInactive() { this.visible = true }
    show() { this.visible = true }
    focus() { this.focused = true; this.emit('focus') }
    loadFile() {}
    destroy() { this.destroyed = true; this.emit('closed') }
  }

  const ipcOnHandlers = new Map()
  const ipcMain = {
    on: (ch, fn) => ipcOnHandlers.set(ch, fn),
    handle: () => {},
    removeListener: () => {},
  }
  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => ({ id: 1, workArea: WA, bounds: WA, scaleFactor: 2 }),
    getAllDisplays: () => [{ id: 1, workArea: WA, bounds: WA, scaleFactor: 2 }],
    getDisplayNearestPoint: () => ({ id: 1, workArea: WA, bounds: WA, scaleFactor: 2 }),
    getCursorScreenPoint: () => ({ x: 500, y: 500 }),
  })
  const app = Object.assign(new EventEmitter(), {
    isReady: () => true,
    getPath: () => tmpDir,
  })

  const mgr = createDesktopPetManager({
    app,
    BrowserWindow: MockPetWin,
    screen,
    ipcMain,
    trusted: () => {},
    getMainWindow: () => mockMainWin,
    showWindow: () => {},
    capture: () => {},
    onConfigChange: () => {},
  })

  try {
    mgr.configure({ enabled: true })
    const petEvent = { sender: petWin.webContents, senderFrame: petWin.webContents.mainFrame }
    const lastState = () => petWin.sent.filter((m) => m.ch === 'aa:pet-win:state').at(-1)?.payload

    // 1. Main window is open & focused -> initial state suppresses alerts & blocks 'alert' mode requests
    ipcOnHandlers.get('aa:pet-win:ready')(petEvent)
    assert.equal(lastState().alertsSuppressed, true)
    ipcOnHandlers.get('aa:pet-win:mode')(petEvent, { mode: 'alert', focus: false })
    assert.equal(lastState().viewMode, 'idle')
    assert.equal(lastState().alertsSuppressed, true)

    // 2. Focus moves from main window directly to pet window (e.g. clicking cat while main UI is open) -> stays suppressed
    mainState.focused = false
    petWin.focused = true
    app.emit('browser-window-blur', {}, mockMainWin)
    await new Promise((r) => setTimeout(r, 180))
    assert.equal(lastState().alertsSuppressed, true)

    // 3. User switches away to another app (neither mainWin nor petWin focused) -> suppression releases, alerts allowed
    petWin.focused = false
    petWin.emit('blur')
    await new Promise((r) => setTimeout(r, 180))
    assert.equal(lastState().alertsSuppressed, false)
    ipcOnHandlers.get('aa:pet-win:mode')(petEvent, { mode: 'alert', focus: false })
    assert.equal(lastState().viewMode, 'alert')

    // 4. User opens/focuses main window while an alert card is visible -> immediately collapses to idle
    mainState.focused = true
    app.emit('browser-window-focus', {}, mockMainWin)
    assert.equal(lastState().viewMode, 'idle')
    assert.equal(lastState().alertsSuppressed, true)

    // 5. User minimizes main window -> immediate unsuppression
    mainState.minimized = true
    mainState.focused = false
    mgr.syncMainWindowFocus({ immediateUnsuppress: true })
    assert.equal(lastState().alertsSuppressed, false)
  } finally {
    mgr.shutdown()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('pet-renderer keeps Q-Cat mascot colors fixed across light/dark theme and accent color switches', () => {
  const vm = require('node:vm')
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'pet', 'pet-renderer.js'), 'utf8')

  const makeEl = (id) => {
    const attrs = new Map()
    const classes = new Set()
    const el = {
      id,
      attrs,
      style: {},
      dataset: {},
      innerHTML: '',
      textContent: '',
      placeholder: '',
      title: '',
      value: '',
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => {
          const next = force === undefined ? !classes.has(c) : Boolean(force)
          if (next) classes.add(c)
          else classes.delete(c)
          return next
        },
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k),
      addEventListener() {},
      querySelectorAll: () => [],
    }
    return el
  }

  const elements = new Map()
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id))
    return elements.get(id)
  }
  const blushEllipses = [makeEl('blush-l'), makeEl('blush-r')]
  getEl('cat-blush').querySelectorAll = (sel) => (sel === 'ellipse' ? blushEllipses : [])

  const cssVars = new Map()
  let onSnapshotCb = null
  let rafCallback = null
  const timers = []

  const sandbox = {
    performance: { now: () => 1000 },
    requestAnimationFrame: (fn) => {
      rafCallback = fn
      return 1
    },
    setInterval: () => {
      const id = timers.length + 1
      timers.push(id)
      return id
    },
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    navigator: { platform: 'MacIntel' },
    URLSearchParams,
    document: {
      hidden: false,
      body: { dataset: {} },
      documentElement: {
        style: {
          setProperty: (k, v) => cssVars.set(k, String(v)),
        },
      },
      getElementById: (id) => getEl(id),
      addEventListener() {},
    },
    window: {
      innerWidth: 500,
      innerHeight: 560,
      location: { search: '' },
      aaPetWindow: {
        platform: 'darwin',
        ready() {},
        setViewMode() {},
        setInteractive() {},
        setKeepOpen() {},
        dispatchAction() {},
        onState() {},
        onSnapshot: (cb) => { onSnapshotCb = cb },
        onResult() {},
        onClipboardFiles() {},
        onCopySelection() {},
      },
      addEventListener() {},
    },
  }

  vm.runInNewContext(src, sandbox)
  assert.equal(typeof onSnapshotCb, 'function', 'pet-renderer registers onSnapshot listener')

  const assertCanonicalCatPalette = (label) => {
    for (const id of ['cat-dome', 'ear-l-path', 'ear-r-path', 'cat-tail-shape', 'paw-l-shape', 'paw-r-shape', 'th-1', 'th-2', 'sl-1', 'sl-3']) {
      assert.equal(getEl(id).getAttribute('fill'), '#1b1e26', `${label}: ${id} fill must stay obsidian #1b1e26`)
    }
    assert.equal(getEl('paw-l-shape').getAttribute('stroke'), '#f3efe5', `${label}: paw-l stroke must stay #f3efe5`)
    assert.equal(getEl('paw-r-shape').getAttribute('stroke'), '#f3efe5', `${label}: paw-r stroke must stay #f3efe5`)
    for (const id of ['orb-core', 'orb-halo', 'th-3', 'sl-2', 'sp-1', 'sp-3', 'cat-mouth']) {
      assert.equal(getEl(id).getAttribute('fill'), '#d97757', `${label}: ${id} fill must stay terracotta #d97757`)
    }
    for (const id of ['orb-hi', 'sp-2']) {
      assert.equal(getEl(id).getAttribute('fill'), '#f2a88c', `${label}: ${id} highlight must stay #f2a88c`)
    }
    for (const id of ['rip-1', 'rip-2']) {
      assert.equal(getEl(id).getAttribute('stroke'), '#d97757', `${label}: ${id} stroke must stay #d97757`)
    }
    for (const e of blushEllipses) {
      assert.equal(e.getAttribute('fill'), '#d97757', `${label}: blush ellipse must stay #d97757`)
    }
    assert.ok(getEl('cat-eyes').innerHTML.includes('stroke="#f3efe5"'), `${label}: closed eyes must stay #f3efe5`)
    assert.equal(getEl('cat-eyes').innerHTML.includes('#14171e'), false, `${label}: closed eyes must never invert to dark #14171e`)
  }

  // 1. Dark mode + sage green accent: panel/cards switch theme & accent, but the Q-Cat stays black/cream/terracotta
  onSnapshotCb({
    theme: 'dark',
    accent: '#3d7a60',
    accentHi: '#74bf9e',
    todos: [],
    waiting: [],
    events: [],
    reminders: [],
    chiefMessages: [],
  })
  assert.equal(typeof rafCallback, 'function')
  rafCallback(1016)
  assert.equal(sandbox.document.body.dataset.theme, 'dark')
  assert.equal(cssVars.get('--pet-accent'), '#3d7a60')
  assertCanonicalCatPalette('dark+sage')

  // 2. Light mode + cobalt blue accent: Q-Cat still stays identical
  onSnapshotCb({
    theme: 'light',
    accent: '#43668e',
    accentHi: '#7fa7d4',
    todos: [],
    waiting: [],
    events: [],
    reminders: [],
    chiefMessages: [],
  })
  rafCallback(1100)
  assert.equal(sandbox.document.body.dataset.theme, 'light')
  assert.equal(cssVars.get('--pet-accent'), '#43668e')
  assertCanonicalCatPalette('light+cobalt')
})
