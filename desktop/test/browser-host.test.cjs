'use strict'
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { browserUrl, createBrowserHost } = require('../src/browser-host.cjs')

function makeMockHarness() {
  const sent = []
  const childViews = []
  const winWc = new EventEmitter()
  winWc.send = (channel, payload) => sent.push({ channel, payload })
  const win = Object.assign(new EventEmitter(), {
    webContents: winWc,
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 820 }),
    contentView: {
      addChildView: (view) => {
        if (!childViews.includes(view)) childViews.push(view)
      },
      removeChildView: (view) => {
        const idx = childViews.indexOf(view)
        if (idx >= 0) childViews.splice(idx, 1)
      },
    },
  })

  const createdViews = []
  class MockWebContentsView {
    constructor(opts) {
      this.opts = opts
      this.bounds = null
      this.visible = false
      this.bg = null
      let destroyed = false
      let currentUrl = 'about:blank'
      let title = ''
      let loading = false
      let windowOpenHandler = null
      const entries = []
      let activeIndex = -1
      const wc = Object.assign(new EventEmitter(), {
        isDestroyed: () => destroyed,
        getURL: () => currentUrl,
        getTitle: () => title,
        isLoading: () => loading,
        navigationHistory: {
          getActiveIndex: () => activeIndex,
          getAllEntries: () => entries,
          goToIndex: (idx) => {
            if (idx >= 0 && idx < entries.length) {
              activeIndex = idx
              currentUrl = entries[idx].url
            }
          },
        },
        loadURL: (url) => {
          currentUrl = url
          title = new URL(url).hostname
          loading = false
          entries.splice(activeIndex + 1)
          entries.push({ url })
          activeIndex = entries.length - 1
          return Promise.resolve()
        },
        reload: () => { loading = true },
        stop: () => { loading = false },
        setWindowOpenHandler: (fn) => { windowOpenHandler = fn },
        close: () => {
          if (destroyed) return
          destroyed = true
          wc.emit('destroyed')
        },
        _triggerWindowOpen: (url) => windowOpenHandler?.({ url }),
      })
      this.webContents = wc
      createdViews.push(this)
    }
    setBackgroundColor(c) { this.bg = c }
    setBounds(b) { this.bounds = b }
    setVisible(v) { this.visible = v }
  }

  const partition = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {},
    webRequest: { onBeforeRequest: () => {} },
  })
  const session = { fromPartition: () => partition }
  const isAppUrl = (u) => { try { return new URL(u).origin === 'http://127.0.0.1:41999' } catch { return false } }
  const host = createBrowserHost({ WebContentsView: MockWebContentsView, session, getWindow: () => win, isAppUrl })
  return { host, win, winWc, sent, childViews, createdViews }
}

describe('browser-host multi-tab & security', () => {
  it('validates and normalizes URLs strictly', () => {
    const isAppUrl = (u) => new URL(u).origin === 'http://127.0.0.1:41999'
    assert.equal(browserUrl('example.com/docs', isAppUrl), 'https://example.com/docs')
    assert.equal(browserUrl('http://localhost:3000/app', isAppUrl), 'http://localhost:3000/app')
    assert.throws(() => browserUrl('http://127.0.0.1:41999/secret', isAppUrl), /E_BROWSER_URL/)
    assert.throws(() => browserUrl('https://user:pass@example.com', isAppUrl), /E_BROWSER_URL/)
    assert.throws(() => browserUrl('javascript:alert(1)', isAppUrl), /E_BROWSER_URL/)
    assert.throws(() => browserUrl('file:///etc/passwd', isAppUrl), /E_BROWSER_URL/)
  })

  it('supports multiple concurrent tabs, switches attached view cleanly, and ignores stale hide', () => {
    const { host, childViews, createdViews } = makeMockHarness()
    const a = host.open({ id: 'tab_a', url: 'https://example.com' })
    const b = host.open({ id: 'tab_b', url: 'https://docs.example.org' })
    assert.equal(a.url, 'https://example.com/')
    assert.equal(b.url, 'https://docs.example.org/')
    assert.equal(createdViews.length, 2)

    host.layout({ id: 'tab_a', visible: true, bounds: { x: 880, y: 100, width: 380, height: 700 } })
    assert.deepEqual(childViews, [createdViews[0]])

    // Switching to tab_b detaches tab_a and attaches tab_b.
    host.layout({ id: 'tab_b', visible: true, bounds: { x: 880, y: 100, width: 380, height: 700 } })
    assert.deepEqual(childViews, [createdViews[1]])

    // A delayed visible:false from tab_a MUST NOT detach the now-active tab_b!
    host.layout({ id: 'tab_a', visible: false })
    assert.deepEqual(childViews, [createdViews[1]])

    // Closing tab_b detaches it while keeping tab_a alive and re-attachable.
    host.close('tab_b')
    assert.deepEqual(childViews, [])
    host.layout({ id: 'tab_a', visible: true, bounds: { x: 880, y: 100, width: 380, height: 700 } })
    assert.deepEqual(childViews, [createdViews[0]])
  })

  it('enforces MAX_TABS=12 and allows reopening after closing a tab', () => {
    const { host } = makeMockHarness()
    for (let i = 1; i <= 12; i++) {
      host.open({ id: `tab_${i}`, url: `https://site${i}.example.com` })
    }
    assert.throws(() => host.open({ id: 'tab_13', url: 'https://overflow.example.com' }), /E_BROWSER_LIMIT/)
    host.close('tab_1')
    const reopened = host.open({ id: 'tab_13', url: 'https://overflow.example.com' })
    assert.equal(reopened.url, 'https://overflow.example.com/')
  })

  it('keeps tabs alive across SPA in-place hash navigations and closes them on full document reload', () => {
    const { host, winWc } = makeMockHarness()
    host.open({ id: 'tab_keep', url: 'https://example.com' })

    // Electron 22+ details object with isInPlace=true (hash change `#/chat` -> `#/inbox`): keep tabs alive!
    winWc.emit('did-start-navigation', { isMainFrame: true, isInPlace: true }, 'http://127.0.0.1:41999/#/inbox', true, true)
    assert.equal(host.state({ id: 'tab_keep' }).url, 'https://example.com/')

    // Full main-frame reload (`isInPlace=false`): clean up all views.
    winWc.emit('did-start-navigation', { isMainFrame: true, isInPlace: false }, 'http://127.0.0.1:41999/', false, true)
    assert.throws(() => host.state({ id: 'tab_keep' }), /E_BROWSER_CLOSED/)
  })

  it('forwards guest target=_blank requests as open events so the renderer can open a new tab', () => {
    const { host, sent, createdViews } = makeMockHarness()
    host.open({ id: 'tab_a', url: 'https://example.com' })
    const decision = createdViews[0].webContents._triggerWindowOpen('https://sub.example.com/page')
    assert.deepEqual(decision, { action: 'deny' })
    const openEvt = sent.find((m) => m.channel === 'aa:browser:event' && m.payload.kind === 'open')
    assert.ok(openEvt, 'emitted open event')
    assert.equal(openEvt.payload.id, 'tab_a')
    assert.equal(openEvt.payload.url, 'https://sub.example.com/page')
  })
})
