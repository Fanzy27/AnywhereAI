import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'personal-server-ui-test')

const makeShimPlugin = (): Plugin => ({
  name: 'personal-server-ui-shims',
  setup(b) {
    b.onResolve({ filter: /\.(css|png|jpg|jpeg|webp|woff2?)$/ }, (args) => ({ path: args.path, namespace: 'empty-asset' }))
    b.onLoad({ filter: /.*/, namespace: 'empty-asset' }, () => ({ contents: 'export default ""', loader: 'js' }))
    b.onResolve({ filter: /^@xterm\// }, (args) => ({ path: args.path, namespace: 'empty-xterm' }))
    b.onLoad({ filter: /.*/, namespace: 'empty-xterm' }, () => ({
      contents: 'export class Terminal {}; export class FitAddon {}; export default {}',
      loader: 'js',
    }))
    b.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, (args) => ({ path: args.path, namespace: 'empty-pdfjs' }))
    b.onLoad({ filter: /.*/, namespace: 'empty-pdfjs' }, () => ({
      contents: 'export const GlobalWorkerOptions = {}; export const getDocument = () => ({ promise: Promise.reject(new Error("stub")) }); export class PDFDataRangeTransport {}; export class EventBus {}; export class PDFFindController {}; export class PDFLinkService {}; export class PDFViewer {}; export default {}',
      loader: 'js',
    }))
    b.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
      namespace: 'raw-text',
    }))
    b.onLoad({ filter: /.*/, namespace: 'raw-text' }, (args) => ({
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
    b.onLoad({ filter: /src\/.*\.(ts|tsx)$/ }, (args) => {
      if (/i18n\.tsx$|pagePreload\.ts$/.test(args.path)) return undefined
      const src = readFileSync(args.path, 'utf8')
      if (!src.includes('useSyncExternalStore')) return undefined
      const patched = src.replace(
        /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
        "import {$1useSyncExternalStore as __origSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T) => __origSync(sub, snap, snap))",
      )
      return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
    })
  },
})

const storage = new Map<string, string>()
const fakeStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => { storage.set(k, String(v)) },
  removeItem: (k: string) => { storage.delete(k) },
  clear: () => { storage.clear() },
  get length() { return storage.size },
  key: (i: number) => [...storage.keys()][i] ?? null,
}

function setupDom(opts: { desktop: boolean; hub?: { url: string; token: string } | null }) {
  storage.clear()
  if (opts.hub) storage.set('aa.hub', JSON.stringify(opts.hub))
  const g = globalThis as unknown as Record<string, unknown>
  const fakeWindow: Record<string, unknown> = {
    innerWidth: 1280,
    location: { protocol: 'http:', origin: 'http://127.0.0.1:47921', href: 'http://127.0.0.1:47921/', hash: '', search: '' },
    localStorage: fakeStorage,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    ...(opts.desktop
      ? {
          aaSetup: {
            status: async () => ({ ok: true, value: { mode: 'local', sshKeys: [], sshHosts: [] } }),
            startLocal: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:47921', token: 't' } } }),
            connectRemote: async () => ({ ok: true, value: { hub: { url: 'https://hub.example.test', token: 't' } } }),
            joinRemote: async () => ({ ok: true, value: { hub: { url: 'https://hub.example.test', token: 't' }, deviceId: 'd1' } }),
            scanAgents: async () => ({ ok: true, value: [] }),
            configureModel: async () => ({ ok: true, value: { latencyMs: 10 } }),
            openAssistant: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:47921', token: 't' }, sessionId: 's1' } }),
            enableAgents: async () => ({ ok: true, value: {} }),
            disconnectAgent: async () => ({ ok: true, value: {} }),
            provisionServer: async () => ({ ok: true, value: { ok: true, url: 'https://hub.example.test', deviceCode: 'A', clientCode: 'B' } }),
            personalServerStatus: async () => ({ ok: true, value: { enabled: false, active: false, mode: 'tailscale', gatewayPort: 47921, tailscaleHttpsPort: 443, preventSleep: false, preventSleepActive: false, autoRestore: true } }),
            personalServerProbeTailscale: async () => ({ ok: true, value: { state: 'ready', installed: true, httpsEnabled: true, certDomains: ['mac.tail8a3b2.ts.net'], dnsName: 'mac.tail8a3b2.ts.net' } }),
            personalServerListLanInterfaces: async () => ({ ok: true, value: [{ name: 'en0', address: '192.168.31.108', family: 'IPv4', recommended: true }] }),
          },
        }
      : {}),
  }
  g.window = fakeWindow
  g.self = fakeWindow
  g.location = fakeWindow.location
  g.localStorage = fakeStorage
  g.document = {
    compatMode: 'CSS1Compat',
    body: {},
    documentElement: { dataset: {}, style: { setProperty: () => {} } },
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0 (Macintosh)', language: 'zh-CN', languages: ['zh-CN'], onLine: true },
    configurable: true,
  })
}

async function loadBundle() {
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  await build({
    stdin: {
      contents: `
        import React from 'react'
        import { renderToStaticMarkup } from 'react-dom/server'
        import { createRoot } from 'react-dom/client'
        import { StoreProvider } from './src/lib/store'
        import { I18nProvider } from './src/lib/i18n'
        import { setHub, clearHub } from './src/lib/api/hub'
        import { PersonalServerPanel, validatePersonalTunnelInput } from './src/pages/settings/PersonalServerPanel'
        import { Server } from './src/pages/settings/Server'
        import Onboarding from './src/pages/settings/Onboarding'
        import { DevicesAgentsModal } from './src/features/devices/DevicesAgentsModal'
        export { React, renderToStaticMarkup, createRoot, StoreProvider, I18nProvider, setHub, clearHub, PersonalServerPanel, validatePersonalTunnelInput, Server, Onboarding, DevicesAgentsModal }
      `,
      resolveDir: webRoot,
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    banner: {
      js: `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`,
    },
    plugins: [makeShimPlugin()],
    define: {
      'import.meta.env.VITE_DEMO_MODE': '"false"',
      'import.meta.env.DEV': 'false',
      'import.meta.env.PROD': 'true',
      'import.meta.env': '{"VITE_DEMO_MODE":"false","DEV":false,"PROD":true}',
    },
    logLevel: 'silent',
  })
  const mod = await import(pathToFileURL(outfile).href)
  return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('PersonalServerPanel renders 2 primary HTTPS modes, tucks LAN into deep collapsible section, and handles all Tailscale & active states', async (t) => {
  setupDom({ desktop: true, hub: { url: 'http://127.0.0.1:47921', token: 'tok_local' } })
  const { mod, cleanup } = await loadBundle()
  t.after(cleanup)

  const render = (el: unknown) =>
    mod.renderToStaticMarkup(
      mod.React.createElement(
        mod.StoreProvider,
        null,
        mod.React.createElement(mod.I18nProvider, null, el),
      ),
    )

  // 1. Validate client-side custom tunnel validator (including octal/hex/short IPv4, bad TLD, backslash)
  assert.equal(mod.validatePersonalTunnelInput('https://mac-hub.example.com').ok, true)
  assert.equal(mod.validatePersonalTunnelInput('http://mac-hub.example.com').ok, false)
  assert.equal(mod.validatePersonalTunnelInput('https://*.example.com').ok, false)
  assert.equal(mod.validatePersonalTunnelInput('https://127.0.0.1').ok, false)
  assert.equal(mod.validatePersonalTunnelInput('https://0177.0.0.1').ok, false)
  assert.equal(mod.validatePersonalTunnelInput('https://0x7f.0.0.1').ok, false)
  assert.equal(mod.validatePersonalTunnelInput('https://127.1').ok, false)
  assert.equal(mod.validatePersonalTunnelInput('https://mac.example.123').ok, false)
  assert.equal(mod.validatePersonalTunnelInput('https://evil.com\\foo').ok, false)
  assert.equal(mod.validatePersonalTunnelInput('https://mac.example.com/sub').ok, false)

  // 2. Default state: 2 primary HTTPS mode cards, LAN advanced section collapsed by default!
  const htmlReady = render(
    mod.React.createElement(mod.PersonalServerPanel, {
      initialStatus: {
        enabled: false,
        active: false,
        mode: 'tailscale',
        gatewayPort: 47921,
        tailscaleHttpsPort: 443,
        preventSleep: false,
        preventSleepActive: false,
        autoRestore: true,
      },
      initialTailscale: {
        state: 'ready',
        installed: true,
        httpsEnabled: true,
        certDomains: ['my-mac.tail8a3b2.ts.net'],
        dnsName: 'my-mac.tail8a3b2.ts.net',
        httpsPort: 443,
        publicUrl: 'https://my-mac.tail8a3b2.ts.net',
      },
    }),
  )
  assert.match(htmlReady, /data-testid="ps-mode-tailscale"/)
  assert.match(htmlReady, /data-testid="ps-mode-custom"/)
  assert.match(htmlReady, /data-testid="ps-lan-advanced"/)
  // LAN body MUST be collapsed by default (deep entry per user decision #1)
  assert.doesNotMatch(htmlReady, /data-testid="ps-lan-body"/)
  assert.match(htmlReady, /my-mac\.tail8a3b2\.ts\.net/)
  assert.match(htmlReady, /tailscale serve --bg --https=443 http:\/\/127\.0\.0\.1:47921/)
  // Must include VPN slot & DERP notices
  assert.match(htmlReady, /VPN/)
  assert.match(htmlReady, /DERP/)

  // 3. Expanded deep LAN section shows HTTPS baseline disclosure & explicit opt-in checkbox (disabled enable button)
  const htmlLanExpanded = render(
    mod.React.createElement(mod.PersonalServerPanel, {
      defaultLanOpen: true,
      initialLanInterfaces: [{ name: 'en0', address: '192.168.31.108', family: 'IPv4', recommended: true }],
      initialStatus: {
        enabled: false,
        active: false,
        mode: 'tailscale',
        gatewayPort: 47921,
        tailscaleHttpsPort: 443,
        preventSleep: false,
        preventSleepActive: false,
        autoRestore: true,
      },
    }),
  )
  assert.match(htmlLanExpanded, /data-testid="ps-lan-body"/)
  assert.match(htmlLanExpanded, /data-testid="ps-lan-confirm-checkbox"/)
  assert.match(htmlLanExpanded, /192\.168\.31\.108/)
  assert.match(htmlLanExpanded, /HTTPS/)

  // 4. Active Tailscale state renders external URL hero + inline mobile pairing card
  const htmlRunning = render(
    mod.React.createElement(mod.PersonalServerPanel, {
      initialStatus: {
        enabled: true,
        active: true,
        mode: 'tailscale',
        gatewayPort: 47921,
        publicUrl: 'https://my-mac.tail8a3b2.ts.net',
        allowedHost: 'my-mac.tail8a3b2.ts.net',
        tailscaleHttpsPort: 443,
        preventSleep: true,
        preventSleepActive: true,
        autoRestore: true,
        derpRegion: 'tok',
      },
      initialTailscale: {
        state: 'running',
        installed: true,
        httpsEnabled: true,
        certDomains: ['my-mac.tail8a3b2.ts.net'],
        dnsName: 'my-mac.tail8a3b2.ts.net',
        httpsPort: 443,
        publicUrl: 'https://my-mac.tail8a3b2.ts.net',
      },
    }),
  )
  assert.match(htmlRunning, /data-testid="ps-pairing-card"/)
  assert.match(htmlRunning, /https:\/\/my-mac\.tail8a3b2\.ts\.net/)

  // 5. Settings > Server in local mode renders PersonalServerPanel directly, and Onboarding keeps auto-local unblocked with footer link
  mod.setHub({ url: 'http://127.0.0.1:47921', token: 'tok_local' })
  const serverHtml = render(mod.React.createElement(mod.Server, {}))
  assert.match(serverHtml, /data-testid="personal-server-panel"/)

  // Disconnected Server view shows upgraded Personal Server card
  mod.clearHub()
  const serverOffHtml = render(mod.React.createElement(mod.Server, {}))
  assert.match(serverOffHtml, /data-server-action="local"/)
  assert.match(serverOffHtml, /用这台电脑作为服务器/)

  // Onboarding keeps desktop quick auto-local flow AND exposes personal-server entry link
  const onbHtml = render(mod.React.createElement(mod.Onboarding, { go: () => {} }))
  assert.match(onbHtml, /data-testid="desktop-quick-setup"/)
  assert.match(onbHtml, /data-testid="onb-personal-server-link"/)

  // P2-3: localReady=false exposes one-click Start Local Edition action inside PersonalServerPanel
  const notLocalHtml = render(
    mod.React.createElement(mod.PersonalServerPanel, {
      localReady: false,
      ensureLocalMode: async () => true,
      initialStatus: {
        enabled: false,
        active: false,
        mode: 'tailscale',
        gatewayPort: 47921,
        tailscaleHttpsPort: 443,
        preventSleep: false,
        preventSleepActive: false,
        autoRestore: true,
      },
    }),
  )
  assert.match(notLocalHtml, /data-testid="ps-local-required-callout"/)
  assert.match(notLocalHtml, /data-testid="ps-start-local-btn"/)
})

test('P1-6 interactive regressions: inline onStatusChange re-renders do not re-probe, background events do not steal Custom tab, port switch supersedes slow probe, stale verifyTunnel does not bind to edited URL, and authUrl clears on success', async (t) => {
  // Minimal fake DOM for React 19 createRoot
  class FakeNode {
    nodeType: number
    nodeName: string
    tagName?: string
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    dataset: Record<string, string> = {}
    style: Record<string, unknown> = { setProperty: () => {}, removeProperty: () => {} }
    attributes = new Map<string, string>()
    textContentValue = ''
    value = ''
    checked = false
    disabled = false
    ownerDocument: unknown = null
    constructor(nodeType: number, nodeName: string) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      if (nodeType === 1) this.tagName = nodeName
    }
    get firstChild() { return this.childNodes[0] ?? null }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null }
    get nextSibling() {
      if (!this.parentNode) return null
      const idx = this.parentNode.childNodes.indexOf(this)
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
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
    querySelector() { return null }
    querySelectorAll() { return [] }
    closest() { return null }
    contains() { return false }
  }

  const fakeDoc = {
    nodeType: 9,
    compatMode: 'CSS1Compat',
    visibilityState: 'visible',
    activeElement: null,
    defaultView: null as unknown,
    head: new FakeNode(1, 'HEAD'),
    body: new FakeNode(1, 'BODY'),
    documentElement: new FakeNode(1, 'HTML'),
    createElement(tag: string) { const n = new FakeNode(1, tag.toUpperCase()); n.ownerDocument = fakeDoc; return n },
    createElementNS(_ns: string, tag: string) { const n = new FakeNode(1, tag.toUpperCase()); n.ownerDocument = fakeDoc; return n },
    createTextNode(text: string) { const n = new FakeNode(3, '#text'); n.textContentValue = String(text); n.ownerDocument = fakeDoc; return n },
    createComment(text: string) { const n = new FakeNode(8, '#comment'); n.textContentValue = String(text); n.ownerDocument = fakeDoc; return n },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  fakeDoc.body.ownerDocument = fakeDoc
  fakeDoc.documentElement.ownerDocument = fakeDoc

  const statusListeners = new Set<(st: Record<string, unknown>) => void>()
  let statusCalls = 0
  let probeCalls: number[] = []
  let probeResolvers: Array<(res: unknown) => void> = []
  let verifyResolvers: Array<{ url: string; resolve: (res: unknown) => void }> = []
  let enableBehavior: 'consent' | 'success' | 'generic-err' = 'consent'

  const baseStatus = {
    enabled: false,
    active: false,
    mode: 'tailscale',
    gatewayPort: 47921,
    tailscaleHttpsPort: 443,
    preventSleep: false,
    preventSleepActive: false,
    autoRestore: true,
  }

  const g = globalThis as unknown as Record<string, unknown>
  const fakeWindow: Record<string, unknown> = {
    document: fakeDoc,
    Node: FakeNode,
    Element: FakeNode,
    HTMLElement: FakeNode,
    HTMLIFrameElement: class FakeIFrame {},
    ShadowRoot: class FakeShadowRoot {},
    innerWidth: 1280,
    location: { protocol: 'http:', origin: 'http://127.0.0.1:47921', href: 'http://127.0.0.1:47921/', hash: '', search: '' },
    localStorage: fakeStorage,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setInterval: () => 0,
    clearInterval: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    aaSetup: {
      personalServerStatus: async () => {
        statusCalls += 1
        return { ok: true, value: { ...baseStatus } }
      },
      personalServerListLanInterfaces: async () => ({
        ok: true,
        value: [{ name: 'en0', address: '192.168.31.108', family: 'IPv4', recommended: true }],
      }),
      personalServerProbeTailscale: (input?: { httpsPort?: number }) => {
        probeCalls.push(input?.httpsPort ?? 443)
        return new Promise((resolve) => {
          probeResolvers.push(resolve)
        })
      },
      personalServerVerifyTunnel: (input: { url: string }) => {
        return new Promise((resolve) => {
          verifyResolvers.push({ url: input.url, resolve })
        })
      },
      personalServerEnable: async () => {
        if (enableBehavior === 'consent') {
          return {
            ok: false,
            error: {
              code: 'E_TAILSCALE_SERVE_AUTH_REQUIRED',
              message: 'E_TAILSCALE_SERVE_AUTH_REQUIRED',
              authUrl: 'https://login.tailscale.com/f/serve?node=n123',
            },
          }
        }
        if (enableBehavior === 'generic-err') {
          return { ok: false, error: { code: 'E_TAILSCALE_SERVE_FAILED', message: 'E_TAILSCALE_SERVE_FAILED' } }
        }
        return {
          ok: true,
          value: {
            ...baseStatus,
            enabled: true,
            active: true,
            publicUrl: 'https://mac.tail8a3b2.ts.net',
            allowedHost: 'mac.tail8a3b2.ts.net',
            tailscale: {
              state: 'running',
              installed: true,
              httpsEnabled: true,
              certDomains: ['mac.tail8a3b2.ts.net'],
              dnsName: 'mac.tail8a3b2.ts.net',
              httpsPort: 443,
              publicUrl: 'https://mac.tail8a3b2.ts.net',
            },
          },
        }
      },
      onPersonalServerChanged: (cb: (st: Record<string, unknown>) => void) => {
        statusListeners.add(cb)
        return () => { statusListeners.delete(cb) }
      },
    },
  }
  fakeDoc.defaultView = fakeWindow
  g.window = fakeWindow
  g.self = fakeWindow
  g.document = fakeDoc
  g.Node = FakeNode
  g.Element = FakeNode
  g.HTMLElement = FakeNode
  g.location = fakeWindow.location
  g.localStorage = fakeStorage

  const { mod, cleanup } = await loadBundle()
  const container = fakeDoc.createElement('div')
  fakeDoc.body.appendChild(container)
  const root = mod.createRoot(container as unknown as Element)
  t.after(() => {
    try { root.unmount() } catch { /* ignore */ }
    cleanup()
  })

  const walk = (node: FakeNode | null, out: FakeNode[] = []): FakeNode[] => {
    if (!node) return out
    out.push(node)
    for (const c of node.childNodes) walk(c, out)
    return out
  }
  const byTestId = (id: string) => walk(container).find((n) => n.getAttribute('data-testid') === id)
  const reactProps = (n: FakeNode | undefined) => {
    if (!n) return null
    const k = Object.keys(n).find((key) => key.startsWith('__reactProps$'))
    return k ? (n as unknown as Record<string, Record<string, unknown>>)[k] : null
  }
  const textOf = (n: FakeNode) => walk(n).map((c) => c.textContentValue).join('')
  const flush = (ms = 25) => new Promise<void>((r) => setTimeout(r, ms))
  const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 4_000) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() >= deadline) {
        assert.fail(`Timed out after ${timeoutMs}ms waiting for: ${label}`)
      }
      await new Promise<void>((r) => setTimeout(r, 15))
    }
  }

  // Mount with inline onStatusChange closure
  const renderWithInline = (tick: number) => {
    root.render(
      mod.React.createElement(
        mod.StoreProvider,
        null,
        mod.React.createElement(
          mod.I18nProvider,
          { lang: 'en' },
          mod.React.createElement(mod.PersonalServerPanel, {
            onStatusChange: () => { void tick },
          }),
        ),
      ),
    )
  }

  renderWithInline(1)
  await waitFor(() => statusCalls === 1 && probeCalls.length === 1, 'initial PersonalServerPanel status + tailscale probe')
  assert.equal(statusCalls, 1)
  assert.deepEqual(probeCalls, [443])

  // Re-render parent 3 times with NEW inline onStatusChange closures -> MUST NOT re-fetch status or re-probe Tailscale!
  renderWithInline(2)
  renderWithInline(3)
  renderWithInline(4)
  await flush(40)
  assert.equal(statusCalls, 1, 'inline onStatusChange re-renders must not re-run loadInitial')
  assert.deepEqual(probeCalls, [443], 'inline onStatusChange re-renders must not re-spawn tailscale probes')

  // Resolve initial 443 probe as ready, then start a slow 443 re-probe AND immediately switch to 8443 ->
  // 8443 probe must NOT be dropped by `probingTs`, and slow 443 response must NOT overwrite 8443!
  probeResolvers.shift()?.({
    ok: true,
    value: {
      state: 'ready',
      installed: true,
      httpsEnabled: true,
      certDomains: ['mac.tail8a3b2.ts.net'],
      dnsName: 'mac.tail8a3b2.ts.net',
      httpsPort: 443,
    },
  })
  await waitFor(
    () =>
      Boolean(walk(container).find((n) => n.tagName === 'BUTTON' && textOf(n).trim() === '8443')) &&
      Boolean(walk(container).find((n) => n.tagName === 'BUTTON' && textOf(n).includes('Re-check'))),
    'ready Tailscale state with 8443 segmented option and Re-check button',
  )

  const port8443Btn = walk(container).find((n) => n.tagName === 'BUTTON' && textOf(n).trim() === '8443')
  assert.ok(port8443Btn, '8443 segmented option should be rendered')
  const recheckBtn = walk(container).find((n) => n.tagName === 'BUTTON' && textOf(n).includes('Re-check'))
  assert.ok(recheckBtn)
  // Trigger slow 443 re-probe, then immediately switch to 8443 while 443 is still in flight
  ;(reactProps(recheckBtn)?.onClick as (() => void) | undefined)?.()
  await waitFor(() => probeCalls.length === 2, '443 re-probe dispatched')
  ;(reactProps(port8443Btn)?.onClick as (() => void) | undefined)?.()
  await waitFor(() => probeCalls.length === 3, '8443 switch probe dispatched')
  assert.deepEqual(probeCalls, [443, 443, 8443], 'switching to 8443 while 443 probe is in-flight must not be dropped')

  // Resolve 8443 FIRST as port_conflict, then resolve older 443 as ready -> UI must keep 8443 conflict!
  const slow443Resolve = probeResolvers.shift()!
  const fast8443Resolve = probeResolvers.shift()!
  fast8443Resolve({
    ok: true,
    value: {
      state: 'port_conflict',
      installed: true,
      httpsEnabled: true,
      certDomains: ['mac.tail8a3b2.ts.net'],
      dnsName: 'mac.tail8a3b2.ts.net',
      httpsPort: 8443,
      conflictPort: 8443,
      conflictTarget: 'http://127.0.0.1:3000',
    },
  })
  await waitFor(() => /http:\/\/127\.0\.0\.1:3000/.test(textOf(container)), '8443 port_conflict rendered')
  slow443Resolve({
    ok: true,
    value: {
      state: 'ready',
      installed: true,
      httpsEnabled: true,
      certDomains: ['mac.tail8a3b2.ts.net'],
      dnsName: 'mac.tail8a3b2.ts.net',
      httpsPort: 443,
    },
  })
  await flush(30)
  assert.match(textOf(container), /http:\/\/127\.0\.0\.1:3000/, 'stale 443 probe must not overwrite newer 8443 probe result')

  // Test authUrl clearing: consent error shows consent banner, then successful enable clears authUrl so a later generic error does NOT resurrect it
  // First resolve back to ready on 443
  const port443Btn = walk(container).find((n) => n.tagName === 'BUTTON' && textOf(n).trim() === '443')
  ;(reactProps(port443Btn)?.onClick as (() => void) | undefined)?.()
  await waitFor(() => probeResolvers.length >= 1, '443 probe queued')
  probeResolvers.shift()?.({
    ok: true,
    value: { state: 'ready', installed: true, httpsEnabled: true, certDomains: ['mac.tail8a3b2.ts.net'], dnsName: 'mac.tail8a3b2.ts.net', httpsPort: 443 },
  })
  await waitFor(() => Boolean(byTestId('ps-enable-tailscale-btn')), 'enable button ready on 443')

  enableBehavior = 'consent'
  ;(reactProps(byTestId('ps-enable-tailscale-btn'))?.onClick as (() => void) | undefined)?.()
  await waitFor(() => /One-time Tailscale Serve approval/i.test(textOf(container)), 'consent banner rendered on E_TAILSCALE_SERVE_AUTH_REQUIRED')
  assert.match(textOf(container), /One-time Tailscale Serve approval/i, 'consent banner should appear on E_TAILSCALE_SERVE_AUTH_REQUIRED')

  enableBehavior = 'success'
  const retryConsentBtn = walk(container).find((n) => n.tagName === 'BUTTON' && textOf(n).includes('Retry after approval'))
  assert.ok(retryConsentBtn, 'Retry after approval button should be rendered')
  ;(reactProps(retryConsentBtn)?.onClick as (() => void) | undefined)?.()
  await waitFor(() => !/Approve Tailscale Serve once/i.test(textOf(container)), 'consent banner cleared after enable succeeds')
  assert.doesNotMatch(textOf(container), /Approve Tailscale Serve once/i, 'consent banner must disappear after enable succeeds')

  // Trigger an unrelated error after success (e.g. switch to 8443 and fail with generic error): stale authUrl must NOT resurrect the consent banner!
  const port8443Btn2 = walk(container).find((n) => n.tagName === 'BUTTON' && textOf(n).trim() === '8443')
  assert.ok(port8443Btn2)
  ;(reactProps(port8443Btn2)?.onClick as (() => void) | undefined)?.()
  await waitFor(() => probeResolvers.length >= 1, '8443 probe queued after enable')
  probeResolvers.shift()?.({
    ok: true,
    value: { state: 'ready', installed: true, httpsEnabled: true, certDomains: ['mac.tail8a3b2.ts.net'], dnsName: 'mac.tail8a3b2.ts.net', httpsPort: 8443 },
  })
  await waitFor(() => Boolean(byTestId('ps-enable-tailscale-btn')), 'enable button ready on 8443')
  enableBehavior = 'generic-err'
  ;(reactProps(byTestId('ps-enable-tailscale-btn'))?.onClick as (() => void) | undefined)?.()
  await waitFor(() => probeResolvers.length >= 1, 'error recovery probe queued')
  probeResolvers.shift()?.({
    ok: true,
    value: { state: 'ready', installed: true, httpsEnabled: true, certDomains: ['mac.tail8a3b2.ts.net'], dnsName: 'mac.tail8a3b2.ts.net', httpsPort: 8443 },
  })
  await flush(30)
  assert.doesNotMatch(textOf(container), /Approve Tailscale Serve once/i, 'cleared authUrl must not resurrect stale consent banner on unrelated error')

  // Test switching to Custom Tunnel tab: background status event with mode=tailscale must NOT yank user back to Tailscale tab!
  ;(reactProps(byTestId('ps-mode-custom'))?.onClick as (() => void) | undefined)?.()
  await waitFor(() => Boolean(byTestId('ps-custom-panel')), 'Custom Tunnel panel active')
  assert.ok(byTestId('ps-custom-panel'), 'Custom Tunnel panel should be active')

  for (const cb of statusListeners) {
    cb({ ...baseStatus, mode: 'tailscale', active: false, updatedAt: Date.now() })
  }
  await flush(30)
  assert.ok(byTestId('ps-custom-panel'), 'background onPersonalServerChanged must NOT steal user back to Tailscale tab')

  // Test verifyTunnelNow stale-result protection: start verify for A, edit input to B before A resolves -> A's ok result must NOT appear for B!
  const urlInput = byTestId('ps-custom-url-input')
  assert.ok(urlInput)
  ;(reactProps(urlInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
    target: { value: 'https://a.example.com' },
  })
  await waitFor(() => String(reactProps(byTestId('ps-custom-url-input'))?.value ?? '') === 'https://a.example.com', 'URL input updated to A')
  ;(reactProps(byTestId('ps-custom-verify-btn'))?.onClick as (() => void) | undefined)?.()
  await waitFor(() => verifyResolvers.length === 1, 'verify A dispatched')
  assert.equal(verifyResolvers.length, 1)
  assert.equal(verifyResolvers[0]!.url, 'https://a.example.com')

  // Edit input to B while A is still verifying
  ;(reactProps(byTestId('ps-custom-url-input'))?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
    target: { value: 'https://b.example.com' },
  })
  await waitFor(() => String(reactProps(byTestId('ps-custom-url-input'))?.value ?? '') === 'https://b.example.com', 'URL input updated to B')

  // Now resolve A's verification as ok -> must be ignored so B is NOT falsely marked verified!
  verifyResolvers.shift()!.resolve({
    ok: true,
    url: 'https://a.example.com',
    host: 'a.example.com',
    latencyMs: 12,
  })
  await flush(30)
  assert.doesNotMatch(textOf(container), /Verified.*12/, 'stale verify result for A must not display for edited URL B')
})
