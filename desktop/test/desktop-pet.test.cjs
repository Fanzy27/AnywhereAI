'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  resolvePetDock,
  computePetWindowBounds,
  isCursorInPetZone,
  normalizePetConfig,
  sanitizePetSnapshot,
  sanitizePetAction,
} = require('../src/desktop-pet.cjs')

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
})
