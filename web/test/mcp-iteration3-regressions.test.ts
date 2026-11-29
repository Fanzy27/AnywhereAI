import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const makeViteShimPlugin = (mockStore = false): Plugin => ({
  name: 'vite-shim',
  setup(b) {
    if (mockStore) {
      b.onLoad({ filter: /src\/lib\/store\.tsx$/ }, () => ({
        contents: `
          let toastSpy = () => {};
          export const setToastSpy = (fn) => { toastSpy = fn; };
          export const useStore = () => ({ toast: (...args) => toastSpy(...args) });
        `,
        loader: 'ts',
      }))
      b.onLoad({ filter: /src\/lib\/api\/clientStream\.ts$/ }, () => ({
        contents: `const noopUnsub = () => () => {}; const stub = new Proxy({ state: 'idle', stop: () => {} }, { get(t, p) { return p in t ? t[p] : noopUnsub; } }); export const clientStream = () => stub;`,
        loader: 'ts',
      }))
    }
    b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
      namespace: 'raw-svg',
    }))
    b.onLoad({ filter: /.*/, namespace: 'raw-svg' }, (args) => ({
      contents: readFileSync(args.path, 'utf8'),
      loader: 'text',
    }))
    b.onLoad({ filter: /src\/lib\/i18n\.tsx$/ }, (args) => {
      const zhNames = readdirSync(resolve(webRoot, 'src/i18n/zh')).filter((f) => f.endsWith('.ts'))
      const enNames = readdirSync(resolve(webRoot, 'src/i18n/en')).filter((f) => f.endsWith('.ts'))
      const imports = [
        ...zhNames.map((f, i) => `import zh_${i} from '../i18n/zh/${f}'`),
        ...enNames.map((f, i) => `import en_${i} from '../i18n/en/${f}'`),
      ].join('\n')
      const zhObj = `{ ${zhNames.map((f, i) => `'${f}': zh_${i}`).join(', ')} }`
      const enObj = `{ ${enNames.map((f, i) => `'${f}': en_${i}`).join(', ')} }`
      const src = readFileSync(args.path, 'utf8')
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/zh\/\*\.ts['"][^)]*\)/, zhObj)
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/en\/\*\.ts['"][^)]*\)/, enObj)
      return { contents: `${imports}\n${src}`, loader: 'tsx' }
    })
    b.onLoad({ filter: /src\/lib\/pagePreload\.ts$/ }, (args) => ({
      contents: readFileSync(args.path, 'utf8').replace(/import\.meta\.glob\([^)]*\)/g, '{}'),
      loader: 'ts',
    }))
  },
})

const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    plugins: [makeViteShimPlugin(false)],
    loader: { '.css': 'empty', '.svg': 'text' },
    alias: { zod: resolve(webRoot, 'node_modules/zod') },
    banner: { js: cjsBanner },
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const loadInlineTsx = async <T = Record<string, unknown>>(
  code: string,
  opts?: { mockStore?: boolean; nodeEnv?: 'development' | 'production' },
): Promise<T> => {
  const nodeEnv = opts?.nodeEnv ?? 'production'
  const out = await build({
    stdin: {
      contents: code,
      resolveDir: webRoot,
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    plugins: [makeViteShimPlugin(opts?.mockStore ?? false)],
    loader: { '.css': 'empty', '.svg': 'text' },
    alias: { zod: resolve(webRoot, 'node_modules/zod') },
    banner: { js: cjsBanner },
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': JSON.stringify(nodeEnv) },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const flush = (ms = 30) => new Promise<void>((r) => setTimeout(r, ms))
const waitFor = async (cond: () => boolean, timeoutMs = 2500, stepMs = 15) => {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() >= deadline) break
    await flush(stepMs)
  }
}

function installMinimalDom() {
  const listeners = new Map<string, Set<EventListener>>()
  const addL = (type: string, cb: EventListener) => {
    if (!listeners.has(type)) listeners.set(type, new Set())
    listeners.get(type)!.add(cb)
  }
  const remL = (type: string, cb: EventListener) => listeners.get(type)?.delete(cb)
  const dispatchL = (ev: { type: string }) => {
    for (const cb of listeners.get(ev.type) ?? []) {
      cb(ev as unknown as Event)
    }
    return true
  }

  class FakeNode {
    nodeType: number
    nodeName: string
    tagName?: string
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    style: Record<string, string> = {}
    attributes = new Map<string, string>()
    textContentValue = ''
    value = ''
    checked = false
    disabled = false
    selected = false
    selectedIndex = 0
    open = false
    type = ''
    ownerDocument: unknown = null

    constructor(nodeType: number, nodeName: string) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      if (nodeType === 1) this.tagName = nodeName
    }
    get options(): FakeNode[] {
      const out: FakeNode[] = []
      const visit = (n: FakeNode) => {
        for (const c of n.childNodes) {
          if (c.tagName === 'OPTION') out.push(c)
          else visit(c)
        }
      }
      visit(this)
      return out
    }
    get firstChild() { return this.childNodes[0] ?? null }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null }
    get nextSibling() {
      if (!this.parentNode) return null
      const idx = this.parentNode.childNodes.indexOf(this)
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
    }
    get previousSibling() {
      if (!this.parentNode) return null
      const idx = this.parentNode.childNodes.indexOf(this)
      return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null
    }
    get textContent() { return this.textContentValue }
    set textContent(v: string) { this.textContentValue = String(v); this.childNodes = [] }
    get nodeValue() { return this.textContentValue }
    set nodeValue(v: string) { this.textContentValue = String(v) }
    appendChild(child: FakeNode) {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      this.childNodes.push(child)
      return child
    }
    insertBefore(child: FakeNode, ref: FakeNode | null) {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      if (!ref) { this.childNodes.push(child); return child }
      const idx = this.childNodes.indexOf(ref)
      if (idx < 0) this.childNodes.push(child)
      else this.childNodes.splice(idx, 0, child)
      return child
    }
    removeChild(child: FakeNode) {
      const idx = this.childNodes.indexOf(child)
      if (idx >= 0) { this.childNodes.splice(idx, 1); child.parentNode = null }
      return child
    }
    setAttribute(k: string, v: string) { this.attributes.set(k, String(v)) }
    getAttribute(k: string) { return this.attributes.get(k) ?? null }
    removeAttribute(k: string) { this.attributes.delete(k) }
    hasAttribute(k: string) { return this.attributes.has(k) }
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() { return true }
    focus() {}
    blur() {}
    querySelectorAll() { return [] }
    querySelector() { return null }
    closest() { return null }
    contains() { return false }
    showModal() { this.open = true }
    close() { this.open = false }
  }

  const fakeDoc = {
    nodeType: 9,
    visibilityState: 'visible',
    activeElement: null as FakeNode | null,
    defaultView: null as unknown,
    head: new FakeNode(1, 'HEAD'),
    body: new FakeNode(1, 'BODY'),
    documentElement: new FakeNode(1, 'HTML'),
    createElement(tag: string) {
      const el = new FakeNode(1, tag.toUpperCase())
      el.ownerDocument = fakeDoc
      return el
    },
    createElementNS(_ns: string, tag: string) {
      const el = new FakeNode(1, tag.toUpperCase())
      el.ownerDocument = fakeDoc
      return el
    },
    createTextNode(text: string) {
      const tn = new FakeNode(3, '#text')
      tn.textContentValue = String(text)
      tn.ownerDocument = fakeDoc
      return tn
    },
    createComment(text: string) {
      const cn = new FakeNode(8, '#comment')
      cn.textContentValue = String(text)
      cn.ownerDocument = fakeDoc
      return cn
    },
    addEventListener: addL,
    removeEventListener: remL,
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  fakeDoc.body.ownerDocument = fakeDoc
  fakeDoc.documentElement.ownerDocument = fakeDoc

  const mem = new Map<string, string>()
  const activeIntervals = new Set<ReturnType<typeof setInterval>>()
  const fakeWin = {
    document: fakeDoc,
    HTMLIFrameElement: class FakeHTMLIFrameElement {},
    Node: FakeNode,
    Element: FakeNode,
    HTMLElement: FakeNode,
    ShadowRoot: class FakeShadowRoot {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const id = globalThis.setInterval(fn, ms, ...args)
      id.unref?.()
      activeIntervals.add(id)
      return id
    }) as typeof setInterval,
    clearInterval: ((id: ReturnType<typeof setInterval>) => {
      activeIntervals.delete(id)
      globalThis.clearInterval(id)
    }) as typeof clearInterval,
    matchMedia: () => ({
      matches: false,
      media: '',
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
    location: { origin: 'http://127.0.0.1:5173', href: 'http://127.0.0.1:5173/' },
    screen: { width: 1280, height: 800 },
    addEventListener: addL,
    removeEventListener: remL,
    dispatchEvent: dispatchL,
    open: () => null,
    aaSecrets: {
      get: (k: string) => mem.get(k) ?? null,
      set: (k: string, v: string) => mem.set(k, v),
      remove: (k: string) => mem.delete(k),
    },
  }
  fakeDoc.defaultView = fakeWin
  return {
    fakeDoc,
    fakeWin,
    mem,
    FakeNode,
    FakeShadowRoot: fakeWin.ShadowRoot,
    clearIntervals: () => {
      for (const id of activeIntervals) globalThis.clearInterval(id)
      activeIntervals.clear()
    },
  }
}

function withFakeGlobals(dom: ReturnType<typeof installMinimalDom>) {
  const keys = ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'ShadowRoot'] as const
  const prev = Object.fromEntries(keys.map((k) => [k, (globalThis as Record<string, unknown>)[k]]))
  Object.defineProperty(globalThis, 'window', { value: dom.fakeWin, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: dom.fakeDoc, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US', userAgent: 'Mozilla/5.0' }, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Node', { value: dom.FakeNode, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Element', { value: dom.FakeNode, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'HTMLElement', { value: dom.FakeNode, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'ShadowRoot', { value: dom.FakeShadowRoot, configurable: true, writable: true })
  return () => {
    dom.clearIntervals()
    for (const k of keys) {
      Object.defineProperty(globalThis, k, { value: prev[k], configurable: true, writable: true })
    }
  }
}

test('McpOAuthModal under React StrictMode (NODE_ENV=development) starts once, launches /oauth/wait, stays stable on re-render, and deduplicates completion', async () => {
  let startCalls = 0
  let waitCalls = 0
  let resolveWait: (() => void) | null = null

  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (url.includes('/oauth/start')) {
      startCalls++
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              flowId: 'fl_strict_ok',
              authorizationUrl: 'https://auth.example.com/authorize',
              redirectUri: 'https://hub.example.com/cb',
              expiresAt: Date.now() + 60_000,
            }),
          )
        }
      }, 20)
      return
    }
    if (url.includes('/oauth/wait')) {
      waitCalls++
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ flowId: 'fl_strict_ok', serverId: 'srv_strict', status: 'pending', authStatus: 'authorizing' }))
        }
      }, 2500)
      req.on('close', () => clearTimeout(t))
      resolveWait = () => {
        clearTimeout(t)
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ flowId: 'fl_strict_ok', serverId: 'srv_strict', status: 'completed', authStatus: 'authorized' }))
        }
      }
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port

  const dom = installMinimalDom()
  dom.mem.set('aa.hub', JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'tok_test' }))
  const restoreGlobals = withFakeGlobals(dom)

  let ctrl: {
    rerender: (name: string) => void
    getFlow: () => unknown
    getCounts: () => { toasts: number; closes: number }
    unmount: () => void
  } | null = null
  try {
    const harness = await loadInlineTsx<{
      mount: (container: unknown) => {
        rerender: (name: string) => void
        getFlow: () => unknown
        getCounts: () => { toasts: number; closes: number }
        unmount: () => void
      }
    }>(
      `
      import React, { StrictMode } from 'react'
      import { createRoot } from 'react-dom/client'
      import { I18nProvider } from './src/lib/i18n'
      import { setToastSpy } from './src/lib/store'
      import { clientStream } from './src/lib/api/clientStream'
      import { getMcpStore } from './src/features/mcp/mcpStore'
      import { McpOAuthModal } from './src/components/mcp/McpOAuthModal'

      export function mount(container: HTMLElement) {
        let toasts = 0
        let closes = 0
        setToastSpy(() => { toasts++ })
        const root = createRoot(container)
        const renderWith = (name: string) => {
          root.render(
            React.createElement(
              StrictMode,
              null,
              React.createElement(
                I18nProvider,
                { lang: 'en' },
                React.createElement(McpOAuthModal, {
                  open: true,
                  serverId: 'srv_strict',
                  serverName: name,
                  onClose: () => { closes++ },
                }),
              ),
            ),
          )
        }
        renderWith('Linear')
        return {
          rerender: renderWith,
          getFlow: () => getMcpStore().getState().oauthFlowsByServer['srv_strict'],
          getCounts: () => ({ toasts, closes }),
          unmount: () => {
            root.unmount()
            clientStream().stop()
            getMcpStore().getState().reset()
          },
        }
      }
      `,
      { mockStore: true, nodeEnv: 'development' },
    )

    const container = dom.fakeDoc.createElement('div')
    ctrl = harness.mount(container)
    await waitFor(() => waitCalls >= 1)
    await flush(40)

    assert.equal(startCalls, 1, 'StrictMode must start OAuth flow once')
    assert.equal(waitCalls, 1, 'StrictMode must launch /oauth/wait once')

    // Re-render parent with new inline onClose + serverName
    ctrl.rerender('Linear v2')
    await flush(60)
    assert.equal(waitCalls, 1, 'Parent re-render under StrictMode must not spawn duplicate /oauth/wait')

    // Trigger both /oauth/wait completion and postMessage within the 900ms auto-close window
    resolveWait?.()
    await waitFor(() => (ctrl!.getFlow() as { status?: string } | undefined)?.status === 'completed')
    dom.fakeWin.dispatchEvent({
      type: 'message',
      data: { type: 'anywhereai:mcp-oauth', serverId: 'srv_strict', flowId: 'fl_strict_ok', ok: true },
    } as unknown as Event)

    await waitFor(() => ctrl!.getCounts().closes >= 1, 2500)
    await flush(60)
    const flow = ctrl.getFlow() as { status?: string }
    assert.equal(flow.status, 'completed')
    assert.deepEqual(ctrl.getCounts(), { toasts: 1, closes: 1 }, 'completion toast & onClose must fire at most once')
  } finally {
    ctrl?.unmount()
    await flush(40)
    restoreGlobals()
    server.closeAllConnections?.()
    server.close()
  }
})

test('McpOAuthModal under React StrictMode (NODE_ENV=development) falls back cleanly to manual mode on E_CONNECTOR_CONFIG', async () => {
  let startCalls = 0
  let waitCalls = 0
  const startModes: string[] = []
  let resolveWait: (() => void) | null = null

  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (url.includes('/oauth/start')) {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        startCalls++
        const parsed = body ? (JSON.parse(body) as { mode?: string }) : {}
        startModes.push(parsed.mode ?? 'popup')
        setTimeout(() => {
          if (res.writableEnded) return
          if (startCalls === 1) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { code: 'E_CONNECTOR_CONFIG', message: 'need public url' } }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              flowId: 'fl_manual_1',
              authorizationUrl: 'https://auth.example.com/authorize',
              redirectUri: 'https://hub.example.com/cb',
              expiresAt: Date.now() + 60_000,
            }),
          )
        }, 20)
      })
      return
    }
    if (url.includes('/oauth/wait')) {
      waitCalls++
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ flowId: 'fl_manual_1', serverId: 'srv_manual', status: 'pending', authStatus: 'authorizing' }))
        }
      }, 2500)
      req.on('close', () => clearTimeout(t))
      resolveWait = () => {
        clearTimeout(t)
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ flowId: 'fl_manual_1', serverId: 'srv_manual', status: 'completed', authStatus: 'authorized' }))
        }
      }
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port

  const dom = installMinimalDom()
  dom.mem.set('aa.hub', JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'tok_test' }))
  const restoreGlobals = withFakeGlobals(dom)

  let ctrl: { getFlow: () => unknown; unmount: () => void } | null = null
  try {
    const harness = await loadInlineTsx<{
      mount: (container: unknown) => { getFlow: () => unknown; unmount: () => void }
    }>(
      `
      import React, { StrictMode } from 'react'
      import { createRoot } from 'react-dom/client'
      import { I18nProvider } from './src/lib/i18n'
      import { clientStream } from './src/lib/api/clientStream'
      import { getMcpStore } from './src/features/mcp/mcpStore'
      import { McpOAuthModal } from './src/components/mcp/McpOAuthModal'

      export function mount(container: HTMLElement) {
        const root = createRoot(container)
        root.render(
          React.createElement(
            StrictMode,
            null,
            React.createElement(
              I18nProvider,
              { lang: 'en' },
              React.createElement(McpOAuthModal, {
                open: true,
                serverId: 'srv_manual',
                serverName: 'ManualSrv',
                onClose: () => {},
              }),
            ),
          ),
        )
        return {
          getFlow: () => getMcpStore().getState().oauthFlowsByServer['srv_manual'],
          unmount: () => {
            root.unmount()
            clientStream().stop()
            getMcpStore().getState().reset()
          },
        }
      }
      `,
      { mockStore: true, nodeEnv: 'development' },
    )

    const container = dom.fakeDoc.createElement('div')
    ctrl = harness.mount(container)
    await waitFor(() => waitCalls >= 1)
    await flush(40)

    const flow = ctrl.getFlow() as { mode?: string; status?: string; flowId?: string }
    assert.equal(startCalls, 2, 'must retry with manual mode after E_CONNECTOR_CONFIG under StrictMode')
    assert.deepEqual(startModes, ['popup', 'manual'])
    assert.equal(flow.mode, 'manual')
    assert.equal(flow.status, 'waiting')
    assert.equal(flow.flowId, 'fl_manual_1')
    assert.equal(waitCalls, 1, 'must launch /oauth/wait after manual fallback')

    resolveWait?.()
    await waitFor(() => (ctrl!.getFlow() as { status?: string } | undefined)?.status === 'completed')
    await flush(50)
  } finally {
    ctrl?.unmount()
    await flush(40)
    restoreGlobals()
    server.closeAllConnections?.()
    server.close()
  }
})

test('formatArgsText and parseArgsText preserve unspaced quotes, backslashes, and leading/trailing whitespace losslessly', async () => {
  const proto = await loadTs<typeof import('../../packages/protocol/src/mcp.ts')>('../../packages/protocol/src/mcp.ts')
  const form = await loadTs<typeof import('../src/components/mcp/McpServerForm.tsx')>('../src/components/mcp/McpServerForm.tsx')

  const cases: string[][] = [
    ['--filter', 'foo"bar'],
    ["foo'bar"],
    ['--msg', '  spaced  '],
    ['-y', '/Users/My Name/Documents'],
    ['--path', 'C:\\Users\\Alice'],
    ['C:\\Program Files\\"My App"\\bin'],
    [''],
    ['--empty', ''],
    ['', 'foo bar'],
    ['--a', 'foo bar', '  leading'],
    ['--a', 'foo"bar', 'baz\\qux'],
    ['--tab', 'a\tb'],
    ['line1\nline2'],
    ['--msg', 'line1\nline2'],
    ['-y', '@playwright/mcp@latest'],
    // Group 1: Apostrophes + spaces
    ["/Users/Bob's Mac/dir1", "/Users/Alice's Mac/dir2"],
    // Group 2: Apostrophes + spaced path
    ["it's", "that's", '/Users/My Name/Documents'],
    // Group 3: Split double-quotes + spaces
    ['--a', 'foo "bar', 'baz" qux'],
    ['--a', 'foo"bar', 'baz"qux', 'a b'],
    ['--a', '"foo', 'bar"', 'a b'],
    // Group 4: Split single-quotes + spaces
    ['--a', "'foo", "bar'", 'a b'],
    // Group 5: --flag="a b" & --flag=value
    ['--flag="a b"'],
    ['--flag=a b', '--next'],
    ['--flag=line1\nline2', '--next'],
    // Group 7: Windows backslashes + apostrophes / trailing backslash
    ['--path', "C:\\Users\\Bob's PC\\Docs", "C:\\Users\\Alice's PC\\Docs"],
    ['--path', 'C:\\Users\\Alice', '/Users/My Name/Documents'],
    ['C:\\dir\\', 'a b'],
    ['--a', 'foo\\bar', 'a b'],
    // Group 9: Quoted multiline + CRLF + whitespace-only
    ['--msg', 'line1\nline2', 'next'],
    ['--msg', 'line1\r\nline2', 'next'],
    ['--msg', 'line1\\\nline2'],
    ['\n'],
    ['\r'],
    ['\r\n'],
    [' '],
    [' ', 'x'],
  ]

  for (const args of cases) {
    const formatted = form.formatArgsText(args)
    const parsed = form.parseArgsText(formatted)
    assert.deepEqual(parsed, args, `round-trip failed for ${JSON.stringify(args)} via ${JSON.stringify(formatted)}`)
  }

  // Explicit assertions for embedded newline arguments
  assert.deepEqual(form.parseArgsText(form.formatArgsText(['line1\nline2'])), ['line1\nline2'])
  assert.deepEqual(form.parseArgsText(form.formatArgsText(['--msg', 'line1\nline2'])), ['--msg', 'line1\nline2'])

  // Verify existing multi-line paste, internal-space newline formatting, and plain space-separated input still behave identically
  assert.deepEqual(form.parseArgsText('-y @playwright/mcp@latest'), ['-y', '@playwright/mcp@latest'])
  assert.deepEqual(
    form.parseArgsText('-y\n@modelcontextprotocol/server-filesystem\n/Users/My Name/Documents'),
    ['-y', '@modelcontextprotocol/server-filesystem', '/Users/My Name/Documents'],
  )
  assert.deepEqual(
    form.parseArgsText('  -y  \n  @modelcontextprotocol/server-filesystem  \n\n  /Users/My Name/Documents  '),
    ['-y', '@modelcontextprotocol/server-filesystem', '/Users/My Name/Documents'],
  )

  // Group 5 (direct): --flag="a b" & --flag=value
  assert.deepEqual(form.parseArgsText('--flag="a b" --next'), ['--flag=a b', '--next'])
  assert.deepEqual(form.parseArgsText('--flag="line1\nline2"\n--next'), ['--flag=line1\nline2', '--next'])
  assert.deepEqual(form.parseArgsText('--flag="line1\nline2"'), ['--flag=line1\nline2'])

  // Group 6 (direct): Single quotes '...' (single & multiline) + mixed multiline pastes
  assert.deepEqual(form.parseArgsText("--msg 'hello world' --x"), ['--msg', 'hello world', '--x'])
  assert.deepEqual(form.parseArgsText("--msg\n'line1\nline2'"), ['--msg', 'line1\nline2'])
  assert.deepEqual(form.parseArgsText("--flag='line1\nline2'\n--next"), ['--flag=line1\nline2', '--next'])
  assert.deepEqual(form.parseArgsText('--flag\n"multi\nline"'), ['--flag', 'multi\nline'])
  assert.deepEqual(form.parseArgsText("it's\n\"multi\nline\""), ["it's", 'multi\nline'])

  // Group 7 (direct): Windows multiline paste
  assert.deepEqual(
    form.parseArgsText('--path\nC:\\Users\\Alice\nC:\\Program Files\\App'),
    ['--path', 'C:\\Users\\Alice', 'C:\\Program Files\\App'],
  )

  // Group 8 (direct): Unquoted multiline apostrophes / mid-word quotes
  assert.deepEqual(form.parseArgsText("Bob's\nAlice's"), ["Bob's", "Alice's"])
  assert.deepEqual(form.parseArgsText("Bob's Mac"), ["Bob's", 'Mac'])
  assert.deepEqual(
    form.parseArgsText("/Users/Bob's Mac/dir1\n/Users/Alice's Mac/dir2"),
    ["/Users/Bob's Mac/dir1", "/Users/Alice's Mac/dir2"],
  )
  assert.deepEqual(
    form.parseArgsText("it's\nthat's\n/Users/My Name/Documents"),
    ["it's", "that's", '/Users/My Name/Documents'],
  )
  assert.deepEqual(form.parseArgsText('foo"bar\nbaz"qux'), ['foo"bar', 'baz"qux'])

  // Group 10: McpAddModal Smart Paste -> buildPayloadFromDraft round-trip + McpArgSchema / McpServerCreateSchema validation
  const candidate = {
    slug: 'smart-fs',
    name: 'Smart Filesystem',
    transport: 'stdio' as const,
    command: 'npx',
    args: ["/Users/Bob's Mac/dir1", "/Users/Alice's Mac/dir2", '--flag=a b'],
  }
  const smartDraft = form.emptyMcpFormDraft({
    name: candidate.name,
    slug: candidate.slug,
    slugTouched: true,
    transport: candidate.transport,
    command: candidate.command,
    argsText: form.formatArgsText(candidate.args),
  })
  const smartPayload = form.buildPayloadFromDraft(smartDraft, false, false)
  assert.deepEqual(smartPayload.args, candidate.args)
  for (const a of smartPayload.args) {
    assert.equal(proto.McpArgSchema.safeParse(a).success, true, `McpArgSchema failed for ${JSON.stringify(a)}`)
  }
  const createCheck = proto.McpServerCreateSchema.safeParse(smartPayload)
  assert.equal(createCheck.success, true, createCheck.success ? '' : JSON.stringify(createCheck.error.issues))
})

test('McpServerDetail disables Save and ignores saveChanges while header Switch toggle is in flight', async () => {
  let serverVersion = 1
  let serverEnabled = true
  const patchVersions: number[] = []

  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (req.method === 'GET' && url === '/api/v1/mcp-servers/srv_guard') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          server: {
            id: 'srv_guard',
            slug: 'linear',
            name: 'Linear',
            enabled: serverEnabled,
            transport: 'streamable-http',
            url: 'https://mcp.linear.app/mcp',
            args: [],
            authType: 'none',
            authConfig: {},
            credentials: {
              hasApiKey: false,
              hasBearerToken: false,
              headers: [],
              env: [],
              hasClientSecret: false,
              hasAccessToken: false,
              hasRefreshToken: false,
            },
            authStatus: 'unconfigured',
            connectionStatus: 'unknown',
            cachedTools: [],
            version: serverVersion,
            createdAt: 1000,
            updatedAt: 1000,
          },
          bindings: [],
        }),
      )
      return
    }
    if (req.method === 'GET' && url === '/api/v1/bots') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ bots: [] }))
      return
    }
    if (req.method === 'GET' && url === '/api/v1/monitor') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ monitor: { agentId: null, mode: 'worker', name: '监控员', enabled: true, configured: true, model: '', bot: null, queue: { pendingWindows: 0, processingWindows: 0 }, today: { candidates: {}, tokens: 0 }, recentWindows: [], recentCandidates: [] } }))
      return
    }
    if (req.method === 'PATCH' && url === '/api/v1/mcp-servers/srv_guard') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body) as { version: number; enabled?: boolean }
        patchVersions.push(parsed.version)
        setTimeout(() => {
          if (res.writableEnded) return
          if (parsed.version !== serverVersion) {
            res.writeHead(409, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { code: 'E_CONFLICT', message: 'stale' } }))
            return
          }
          serverVersion += 1
          if (typeof parsed.enabled === 'boolean') serverEnabled = parsed.enabled
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              server: {
                id: 'srv_guard',
                slug: 'linear',
                name: 'Linear',
                enabled: serverEnabled,
                transport: 'streamable-http',
                url: 'https://mcp.linear.app/mcp',
                args: [],
                authType: 'none',
                authConfig: {},
                credentials: {
                  hasApiKey: false,
                  hasBearerToken: false,
                  headers: [],
                  env: [],
                  hasClientSecret: false,
                  hasAccessToken: false,
                  hasRefreshToken: false,
                },
                authStatus: 'unconfigured',
                connectionStatus: 'unknown',
                cachedTools: [],
                version: serverVersion,
                createdAt: 1000,
                updatedAt: 2000,
              },
            }),
          )
        }, 80)
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({}))
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port

  const dom = installMinimalDom()
  dom.mem.set('aa.hub', JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'tok_test' }))
  const restoreGlobals = withFakeGlobals(dom)

  let ctrl: {
    editName: (next: string) => void
    toggleSwitch: () => void
    isSaveDisabled: () => boolean
    saveForm: () => { disabled: boolean }
    unmount: () => void
  } | null = null
  try {
    const harness = await loadInlineTsx<{
      mount: (container: unknown) => {
        editName: (next: string) => void
        toggleSwitch: () => void
        isSaveDisabled: () => boolean
        saveForm: () => { disabled: boolean }
        unmount: () => void
      }
    }>(
      `
      import React from 'react'
      import { createRoot } from 'react-dom/client'
      import { I18nProvider } from './src/lib/i18n'
      import { clientStream } from './src/lib/api/clientStream'
      import { getMcpStore } from './src/features/mcp/mcpStore'
      import { McpServerDetail } from './src/components/mcp/McpServerDetail'

      function walk(node: any, out: any[] = []): any[] {
        if (!node) return out
        out.push(node)
        for (const c of node.childNodes ?? []) walk(c, out)
        return out
      }
      function reactProps(el: any) {
        const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
        return key ? el[key] : null
      }
      export function mount(container: HTMLElement) {
        const root = createRoot(container)
        root.render(
          React.createElement(
            I18nProvider,
            { lang: 'en' },
            React.createElement(McpServerDetail, {
              serverId: 'srv_guard',
              servers: [],
              onBack: () => {},
              onOpenOAuth: () => {},
            }),
          ),
        )
        return {
          editName: (next: string) => {
            const input = walk(container).find((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'mcp-edit-srv_guard-name')
            if (!input) throw new Error('name input not found')
            reactProps(input)?.onChange?.({ target: { value: next } })
          },
          toggleSwitch: () => {
            const sw = walk(container).find((n) => n.tagName === 'BUTTON' && n.getAttribute('role') === 'switch')
            if (!sw) throw new Error('switch not found')
            reactProps(sw)?.onClick?.()
          },
          isSaveDisabled: () => {
            const btn = walk(container).find((n) => {
              if (n.tagName !== 'BUTTON') return false
              const txt = walk(n).map((c) => c.textContentValue ?? '').join('')
              return txt.includes('Save changes') || txt.includes('保存修改')
            })
            if (!btn) throw new Error('save button not found')
            return Boolean(reactProps(btn)?.disabled)
          },
          saveForm: () => {
            const btn = walk(container).find((n) => {
              if (n.tagName !== 'BUTTON') return false
              const txt = walk(n).map((c) => c.textContentValue ?? '').join('')
              return txt.includes('Save changes') || txt.includes('保存修改')
            })
            if (!btn) throw new Error('save button not found')
            const props = reactProps(btn)
            const disabled = Boolean(props?.disabled)
            props?.onClick?.()
            return { disabled }
          },
          unmount: () => {
            root.unmount()
            clientStream().stop()
            getMcpStore().getState().reset()
          },
        }
      }
      `,
      { mockStore: true },
    )

    const container = dom.fakeDoc.createElement('div')
    ctrl = harness.mount(container)
    await waitFor(() => {
      try {
        ctrl!.editName('Linear Renamed')
        return true
      } catch {
        return false
      }
    })
    await flush(20)

    // Start toggling Switch (80ms server delay), then immediately attempt Save 15ms later
    ctrl.toggleSwitch()
    await flush(15)
    const duringToggle = ctrl.saveForm()
    assert.equal(duringToggle.disabled, true, 'Save button must be disabled while toggling')

    await waitFor(() => patchVersions.length >= 1)
    await flush(40)
    assert.deepEqual(patchVersions, [1], 'must not issue concurrent Save PATCH while toggling')

    // Now toggling is finished; Save should succeed at version 2
    await waitFor(() => !ctrl!.isSaveDisabled(), 1000)
    const afterToggle = ctrl.saveForm()
    assert.equal(afterToggle.disabled, false, 'Save button must re-enable after toggling completes')
    await waitFor(() => serverVersion === 3)
    await flush(50)
    assert.deepEqual(patchVersions, [1, 2])
  } finally {
    ctrl?.unmount()
    await flush(40)
    restoreGlobals()
    server.closeAllConnections?.()
    server.close()
  }
})
