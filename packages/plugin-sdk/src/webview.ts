/**
 * Zero-dependency Webview Bridge Client SDK (`@anywhereai/plugin-sdk/webview`) for `aa-plugin-bridge/1`.
 *
 * Works identically inside Desktop Electron `aa-plugin://` iframes and Web/Android opaque `srcDoc`
 * iframes (via transferred `MessageChannel` `MessagePort`).
 *
 * Usage:
 *  - Bundled webview app: `import { createAnywherePluginBridge } from '@anywhereai/plugin-sdk/webview'`
 *  - Zero-build inline HTML: embed `WEBVIEW_BRIDGE_INLINE_SCRIPT` and call `window.anywherePlugin`
 */

export const WEBVIEW_BRIDGE_CHANNEL = 'aa-plugin-bridge/1' as const

export interface WebviewThemePayload {
  theme: 'light' | 'dark'
  accent?: string
  tokens?: Record<string, string>
}

export interface WebviewInitPayload {
  locale: 'zh' | 'en'
  pluginId: string
  slug: string
  nonce?: string
  origin?: string
  sessionId?: string
  resourceId?: string
  theme?: 'light' | 'dark'
  accent?: string
  tokens?: Record<string, string>
}

export interface WebviewSelectionLocator {
  page?: number
  lineStart?: number
  lineEnd?: number
  filePath?: string
  annotationId?: string
  rect?: { x: number; y: number; width: number; height: number }
}

export interface WebviewRevealPayload {
  resourceId: string
  locator?: WebviewSelectionLocator
}

export interface WebviewReferenceInput {
  kind?: string
  viewerId?: string
  scheme?: string
  resourceId: string
  label: string
  quote?: string
  locator?: WebviewSelectionLocator
}

export interface AnywherePluginWebviewBridge {
  readonly isReady: boolean
  readonly initPayload: WebviewInitPayload | null
  whenReady(): Promise<WebviewInitPayload>
  requestApi<T = unknown>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    opts?: { query?: Record<string, string | number | boolean | undefined>; body?: unknown },
  ): Promise<T>
  readBlobRange(blobId: string, offset: number, length: number): Promise<{ buffer: ArrayBuffer; status: number; totalBytes: number }>
  setSelection(ref: WebviewReferenceInput): Promise<unknown>
  insertChatReference(ref: WebviewReferenceInput): Promise<unknown>
  sendChatPrompt(text: string, opts?: { targetBotTemplate?: string }): Promise<unknown>
  openViewer(viewerId: string, resourceId: string, locator?: WebviewSelectionLocator): Promise<unknown>
  navigate(hashRoute: string): Promise<unknown>
  onReveal(cb: (target: WebviewRevealPayload) => void): () => void
  onThemeChange(cb: (theme: WebviewThemePayload) => void): () => void
  onContextChange(cb: (ctx: { sessionId?: string; resourceId?: string; locale?: 'zh' | 'en' }) => void): () => void
  dispose(): void
}

interface BrowserPortLike {
  postMessage(message: unknown): void
  onmessage: ((ev: { data: unknown }) => void) | null
  start?: () => void
  close?: () => void
}

interface BrowserMessageEventLike {
  source?: unknown
  origin?: string
  data: unknown
  ports?: readonly BrowserPortLike[]
}

interface BrowserWindowLike {
  parent: { postMessage(message: unknown, targetOrigin: string): void }
  addEventListener(type: 'message', listener: (ev: BrowserMessageEventLike) => void): void
  removeEventListener(type: 'message', listener: (ev: BrowserMessageEventLike) => void): void
}

interface BrowserDocumentLike {
  documentElement?: {
    dataset: Record<string, string | undefined>
    style: {
      colorScheme: string
      setProperty(name: string, value: string): void
    }
  }
}

function getBrowserWindow(): BrowserWindowLike | null {
  const w = (globalThis as { window?: BrowserWindowLike }).window
  return w && typeof w.addEventListener === 'function' ? w : null
}

function getBrowserDocument(): BrowserDocumentLike | null {
  const d = (globalThis as { document?: BrowserDocumentLike }).document
  return d && d.documentElement ? d : null
}

function applyThemeToDocument(themePayload: WebviewThemePayload): void {
  const doc = getBrowserDocument()
  if (!doc?.documentElement) return
  const root = doc.documentElement
  if (themePayload.theme === 'light' || themePayload.theme === 'dark') {
    root.dataset['theme'] = themePayload.theme
    root.style.colorScheme = themePayload.theme
  }
  if (typeof themePayload.accent === 'string' && themePayload.accent.trim()) {
    root.dataset['accent'] = themePayload.accent.trim()
  }
  if (themePayload.tokens && typeof themePayload.tokens === 'object') {
    for (const [k, v] of Object.entries(themePayload.tokens)) {
      if (k.startsWith('--') && typeof v === 'string' && v.length <= 200) {
        root.style.setProperty(k, v)
      }
    }
  }
}

export function createAnywherePluginBridge(opts: {
  requestTimeoutMs?: number
  autoApplyTheme?: boolean
} = {}): AnywherePluginWebviewBridge {
  const timeoutMs = opts.requestTimeoutMs ?? 15_000
  const autoApplyTheme = opts.autoApplyTheme !== false

  let initialized = false
  let channelToken = ''
  let hostOrigin = ''
  let bridgePort: BrowserPortLike | null = null
  let initPayload: WebviewInitPayload | null = null
  let reqSeq = 0

  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  const revealListeners = new Set<(target: WebviewRevealPayload) => void>()
  const themeListeners = new Set<(theme: WebviewThemePayload) => void>()
  const contextListeners = new Set<(ctx: { sessionId?: string; resourceId?: string; locale?: 'zh' | 'en' }) => void>()

  let resolveReady!: (p: WebviewInitPayload) => void
  const readyPromise = new Promise<WebviewInitPayload>((res) => {
    resolveReady = res
  })

  const postHost = (msg: Record<string, unknown>): void => {
    if (!initialized || !channelToken) return
    const payload = { channel: WEBVIEW_BRIDGE_CHANNEL, token: channelToken, ...msg }
    if (bridgePort) {
      bridgePort.postMessage(payload)
      return
    }
    const win = getBrowserWindow()
    if (hostOrigin && hostOrigin !== 'null' && win) {
      win.parent.postMessage(payload, hostOrigin)
    }
  }

  const requestHost = <T = unknown>(type: string, payload?: Record<string, unknown>): Promise<T> => {
    if (!initialized || !channelToken) {
      return Promise.reject(new Error('aa-plugin-bridge is not initialized yet'))
    }
    const id = `req_${++reqSeq}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`aa-plugin-bridge request "${type}" timed out`))
      }, timeoutMs)
      pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      })
      postHost({ id, type, ...(payload ? { payload } : {}) })
    })
  }

  const handleBridgeMessage = (msg: unknown): void => {
    if (!msg || typeof msg !== 'object') return
    const rec = msg as Record<string, unknown>
    if (rec['channel'] !== WEBVIEW_BRIDGE_CHANNEL) return
    if (!initialized || rec['token'] !== channelToken) return
    if (rec['type'] === 'response' && typeof rec['id'] === 'string' && pending.has(rec['id'])) {
      const entry = pending.get(rec['id'])!
      pending.delete(rec['id'])
      clearTimeout(entry.timer)
      if (rec['ok']) entry.resolve(rec['result'])
      else entry.reject(new Error(typeof rec['error'] === 'string' ? rec['error'] : 'bridge error'))
      return
    }
    if (rec['type'] === 'view.revealTarget' && rec['payload'] && typeof rec['payload'] === 'object') {
      const target = rec['payload'] as WebviewRevealPayload
      for (const fn of revealListeners) {
        try { fn(target) } catch { /* isolate listener */ }
      }
      return
    }
    if (rec['type'] === 'themeChanged' && rec['payload'] && typeof rec['payload'] === 'object') {
      const tp = rec['payload'] as WebviewThemePayload
      if (autoApplyTheme) applyThemeToDocument(tp)
      for (const fn of themeListeners) {
        try { fn(tp) } catch { /* isolate listener */ }
      }
      return
    }
    if (rec['type'] === 'contextChanged' && rec['payload'] && typeof rec['payload'] === 'object') {
      const cp = rec['payload'] as { sessionId?: string; resourceId?: string; locale?: 'zh' | 'en' }
      if (initPayload) {
        initPayload = {
          ...initPayload,
          ...(cp.sessionId !== undefined ? { sessionId: cp.sessionId } : {}),
          ...(cp.resourceId !== undefined ? { resourceId: cp.resourceId } : {}),
          ...(cp.locale !== undefined ? { locale: cp.locale } : {}),
        }
      }
      for (const fn of contextListeners) {
        try { fn(cp) } catch { /* isolate listener */ }
      }
    }
  }

  const onWindowMessage = (ev: BrowserMessageEventLike): void => {
    const win = getBrowserWindow()
    if (win && ev.source !== win.parent) return
    const msg = ev.data as Record<string, unknown> | null
    if (!msg || typeof msg !== 'object' || msg['channel'] !== WEBVIEW_BRIDGE_CHANNEL) return
    if (msg['type'] === 'init') {
      if (initialized) return
      const tok = typeof msg['token'] === 'string' ? msg['token'].trim() : ''
      if (tok.length < 16) return
      const port = ev.ports && ev.ports[0] ? ev.ports[0] : null
      if (!port && (!ev.origin || ev.origin === 'null')) return
      initialized = true
      channelToken = tok
      hostOrigin = ev.origin && ev.origin !== 'null' ? ev.origin : ''
      const p = (msg['payload'] && typeof msg['payload'] === 'object' ? msg['payload'] : {}) as WebviewInitPayload
      initPayload = p
      if (port) {
        bridgePort = port
        bridgePort.onmessage = (portEv: { data: unknown }) => handleBridgeMessage(portEv.data)
        bridgePort.start?.()
      }
      if (autoApplyTheme && (p.theme || p.tokens)) {
        applyThemeToDocument({
          theme: p.theme === 'dark' ? 'dark' : 'light',
          ...(p.accent ? { accent: p.accent } : {}),
          ...(p.tokens ? { tokens: p.tokens } : {}),
        })
      }
      postHost({ type: 'ready' })
      resolveReady(p)
      return
    }
    if (hostOrigin && ev.origin !== hostOrigin) return
    handleBridgeMessage(msg)
  }

  const initialWin = getBrowserWindow()
  if (initialWin) {
    initialWin.addEventListener('message', onWindowMessage)
  }

  return {
    get isReady() {
      return initialized
    },
    get initPayload() {
      return initPayload
    },
    whenReady: () => readyPromise,
    requestApi: <T = unknown>(
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      path: string,
      reqOpts?: { query?: Record<string, string | number | boolean | undefined>; body?: unknown },
    ) =>
      requestHost<T>('pluginApi.request', {
        method,
        path,
        ...(reqOpts?.query ? { query: reqOpts.query } : {}),
        ...(reqOpts?.body !== undefined ? { body: reqOpts.body } : {}),
      }),
    readBlobRange: (blobId, offset, length) =>
      requestHost('blob.readRange', { blobId, offset, length }),
    setSelection: (ref) => requestHost('selection.changed', ref as unknown as Record<string, unknown>),
    insertChatReference: (ref) => requestHost('chat.insertReference', ref as unknown as Record<string, unknown>),
    sendChatPrompt: (text, promptOpts) =>
      requestHost('chat.sendPrompt', { text, ...(promptOpts?.targetBotTemplate ? { targetBotTemplate: promptOpts.targetBotTemplate } : {}) }),
    openViewer: (viewerId, resourceId, locator) =>
      requestHost('ui.openViewer', { viewerId, resourceId, ...(locator ? { locator } : {}) }),
    navigate: (hashRoute) => requestHost('ui.navigate', { route: hashRoute }),
    onReveal(cb) {
      revealListeners.add(cb)
      return () => { revealListeners.delete(cb) }
    },
    onThemeChange(cb) {
      themeListeners.add(cb)
      return () => { themeListeners.delete(cb) }
    },
    onContextChange(cb) {
      contextListeners.add(cb)
      return () => { contextListeners.delete(cb) }
    },
    dispose() {
      const win = getBrowserWindow()
      if (win) {
        win.removeEventListener('message', onWindowMessage)
      }
      if (bridgePort) {
        bridgePort.onmessage = null
        try { bridgePort.close?.() } catch { /* ignore */ }
        bridgePort = null
      }
      for (const entry of pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(new Error('aa-plugin-bridge disposed'))
      }
      pending.clear()
      revealListeners.clear()
      themeListeners.clear()
      contextListeners.clear()
    },
  }
}

/**
 * Self-contained inline JS snippet for zero-build sandboxed Webview HTML files.
 * Attaches `window.anywherePlugin` with the exact `AnywherePluginWebviewBridge` API + automatic theme sync.
 */
export const WEBVIEW_BRIDGE_INLINE_SCRIPT = `(function () {
  var CHANNEL = 'aa-plugin-bridge/1';
  var initialized = false, token = '', hostOrigin = '', port = null, initPayload = null, seq = 0;
  var pending = new Map(), onReveal = new Set(), onTheme = new Set(), onCtx = new Set(), readyResolvers = [];
  function applyTheme(tp) {
    if (!tp || typeof tp !== 'object') return;
    var root = document.documentElement;
    if (tp.theme === 'light' || tp.theme === 'dark') { root.dataset.theme = tp.theme; root.style.colorScheme = tp.theme; }
    if (typeof tp.accent === 'string' && tp.accent) root.dataset.accent = tp.accent;
    if (tp.tokens && typeof tp.tokens === 'object') {
      Object.keys(tp.tokens).forEach(function (k) {
        if (k.indexOf('--') === 0 && typeof tp.tokens[k] === 'string') root.style.setProperty(k, tp.tokens[k]);
      });
    }
  }
  function postHost(msg) {
    if (!initialized || !token) return;
    var out = Object.assign({ channel: CHANNEL, token: token }, msg);
    if (port) { port.postMessage(out); return; }
    if (hostOrigin && hostOrigin !== 'null') window.parent.postMessage(out, hostOrigin);
  }
  function requestHost(type, payload) {
    if (!initialized || !token) return Promise.reject(new Error('bridge not initialized'));
    var id = 'req_' + (++seq);
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { if (pending.delete(id)) reject(new Error('bridge request timeout')); }, 15000);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      postHost({ id: id, type: type, payload: payload || {} });
    });
  }
  function handleMsg(msg) {
    if (!msg || typeof msg !== 'object' || msg.channel !== CHANNEL || !initialized || msg.token !== token) return;
    if (msg.type === 'response' && msg.id && pending.has(msg.id)) {
      var e = pending.get(msg.id); pending.delete(msg.id); clearTimeout(e.timer);
      if (msg.ok) e.resolve(msg.result); else e.reject(new Error(msg.error || 'bridge error'));
      return;
    }
    if (msg.type === 'view.revealTarget' && msg.payload) onReveal.forEach(function (fn) { try { fn(msg.payload); } catch (_) {} });
    if (msg.type === 'themeChanged' && msg.payload) { applyTheme(msg.payload); onTheme.forEach(function (fn) { try { fn(msg.payload); } catch (_) {} }); }
    if (msg.type === 'contextChanged' && msg.payload) {
      initPayload = Object.assign({}, initPayload || {}, msg.payload);
      onCtx.forEach(function (fn) { try { fn(msg.payload); } catch (_) {} });
    }
  }
  window.addEventListener('message', function (ev) {
    if (ev.source !== window.parent) return;
    var msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.channel !== CHANNEL) return;
    if (msg.type === 'init') {
      if (initialized) return;
      var tok = typeof msg.token === 'string' ? msg.token.trim() : '';
      if (tok.length < 16) return;
      var p = ev.ports && ev.ports[0] ? ev.ports[0] : null;
      if (!p && (!ev.origin || ev.origin === 'null')) return;
      initialized = true; token = tok; hostOrigin = ev.origin && ev.origin !== 'null' ? ev.origin : '';
      initPayload = msg.payload || {};
      if (p) { port = p; port.onmessage = function (pe) { handleMsg(pe.data); }; if (port.start) port.start(); }
      if (initPayload.theme || initPayload.tokens) applyTheme(initPayload);
      postHost({ type: 'ready' });
      readyResolvers.splice(0).forEach(function (r) { r(initPayload); });
      return;
    }
    if (hostOrigin && ev.origin !== hostOrigin) return;
    handleMsg(msg);
  });
  window.anywherePlugin = {
    whenReady: function () { return initialized ? Promise.resolve(initPayload) : new Promise(function (r) { readyResolvers.push(r); }); },
    requestApi: function (method, path, opts) { return requestHost('pluginApi.request', Object.assign({ method: method, path: path }, opts || {})); },
    readBlobRange: function (blobId, offset, length) { return requestHost('blob.readRange', { blobId: blobId, offset: offset, length: length }); },
    setSelection: function (ref) { return requestHost('selection.changed', ref); },
    insertChatReference: function (ref) { return requestHost('chat.insertReference', ref); },
    sendChatPrompt: function (text, opts) { return requestHost('chat.sendPrompt', Object.assign({ text: text }, opts || {})); },
    openViewer: function (viewerId, resourceId, locator) { return requestHost('ui.openViewer', { viewerId: viewerId, resourceId: resourceId, locator: locator }); },
    navigate: function (route) { return requestHost('ui.navigate', { route: route }); },
    onReveal: function (fn) { onReveal.add(fn); return function () { onReveal.delete(fn); }; },
    onThemeChange: function (fn) { onTheme.add(fn); return function () { onTheme.delete(fn); }; },
    onContextChange: function (fn) { onCtx.add(fn); return function () { onCtx.delete(fn); }; }
  };
})();`
