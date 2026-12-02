'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const {
  resolvePetDock,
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
