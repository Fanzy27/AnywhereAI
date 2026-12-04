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

const loadInlineTsx = async <T = Record<string, unknown>>(
  code: string,
  opts?: { mockStore?: boolean },
): Promise<T> => {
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
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const flush = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms))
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
    scrollHeight = 40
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
    getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 } }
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
  const activeTimers = new Set<ReturnType<typeof setTimeout>>()
  const fakeWin = {
    document: fakeDoc,
    HTMLIFrameElement: class FakeHTMLIFrameElement {},
    Node: FakeNode,
    Element: FakeNode,
    HTMLElement: FakeNode,
    ShadowRoot: class FakeShadowRoot {},
    setTimeout: ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const id = globalThis.setTimeout(fn, ms, ...args)
      id.unref?.()
      activeTimers.add(id)
      return id
    }) as typeof setTimeout,
    clearTimeout: ((id: ReturnType<typeof setTimeout>) => {
      activeTimers.delete(id)
      globalThis.clearTimeout(id)
    }) as typeof clearTimeout,
    requestAnimationFrame: (cb: (ts: number) => void) => {
      const id = globalThis.setTimeout(() => cb(Date.now()), 0)
      id.unref?.()
      activeTimers.add(id)
      return id as unknown as number
    },
    cancelAnimationFrame: (id: number) => {
      globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>)
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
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
    clearTimers: () => {
      for (const id of activeTimers) globalThis.clearTimeout(id)
      activeTimers.clear()
    },
  }
}

function withFakeGlobals(dom: ReturnType<typeof installMinimalDom>) {
  const keys = [
    'window',
    'document',
    'navigator',
    'Node',
    'Element',
    'HTMLElement',
    'ShadowRoot',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'getComputedStyle',
  ] as const
  const prev = Object.fromEntries(keys.map((k) => [k, (globalThis as Record<string, unknown>)[k]]))
  Object.defineProperty(globalThis, 'window', { value: dom.fakeWin, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: dom.fakeDoc, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US', userAgent: 'Mozilla/5.0' }, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Node', { value: dom.FakeNode, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Element', { value: dom.FakeNode, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'HTMLElement', { value: dom.FakeNode, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'ShadowRoot', { value: dom.FakeShadowRoot, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'requestAnimationFrame', { value: dom.fakeWin.requestAnimationFrame, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: dom.fakeWin.cancelAnimationFrame, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'getComputedStyle', { value: dom.fakeWin.getComputedStyle, configurable: true, writable: true })
  return () => {
    dom.clearTimers()
    for (const k of keys) {
      if (prev[k] === undefined) delete (globalThis as Record<string, unknown>)[k]
      else Object.defineProperty(globalThis, k, { value: prev[k], configurable: true, writable: true })
    }
  }
}

test('ANW-KI-05: resolveInitialPresetState & draftFromCatalogPreset cover variable, bearer, api_key, headers, envKeys, and non-config presets', async () => {
  const mod = await loadInlineTsx<{
    MCP_CATALOG: readonly import('../src/lib/api/mcp').McpCatalogPreset[]
    presetRequiresConfig: typeof import('../src/components/mcp/McpAddModal').presetRequiresConfig
    draftFromCatalogPreset: typeof import('../src/components/mcp/McpAddModal').draftFromCatalogPreset
    resolveInitialPresetState: typeof import('../src/components/mcp/McpAddModal').resolveInitialPresetState
  }>(
    `
    export { MCP_CATALOG } from './src/lib/api/mcp'
    export { presetRequiresConfig, draftFromCatalogPreset, resolveInitialPresetState } from './src/components/mcp/McpAddModal'
    `,
    { mockStore: true },
  )

  const obsidian = mod.MCP_CATALOG.find((p) => p.id === 'obsidian')!
  const feishu = mod.MCP_CATALOG.find((p) => p.id === 'feishu')!
  const github = mod.MCP_CATALOG.find((p) => p.id === 'github')!
  const discord = mod.MCP_CATALOG.find((p) => p.id === 'discord')!
  const notion = mod.MCP_CATALOG.find((p) => p.id === 'notion')!
  assert.ok(obsidian && feishu && github && discord && notion)

  // Variable presets (stdio + choice HTTP) -> variable step in catalog view
  assert.equal(mod.presetRequiresConfig(obsidian), true)
  const obsState = mod.resolveInitialPresetState(obsidian, new Set())
  assert.equal(obsState.view, 'catalog')
  assert.equal(obsState.varPreset?.id, 'obsidian')
  assert.equal(obsState.varValue, obsidian.variable!.defaultValue)

  const feishuState = mod.resolveInitialPresetState(feishu, new Set())
  assert.equal(feishuState.view, 'catalog')
  assert.equal(feishuState.varPreset?.id, 'feishu')
  assert.equal(feishuState.varValue, 'mcp.feishu.cn')

  // Bearer preset -> custom form pre-filled + slug deduplicated when taken
  assert.equal(mod.presetRequiresConfig(github), true)
  const ghState = mod.resolveInitialPresetState(github, new Set(['github']))
  assert.equal(ghState.view, 'custom')
  assert.equal(ghState.varPreset, null)
  assert.equal(ghState.draft.name, 'GitHub')
  assert.equal(ghState.draft.slug, 'github-2')
  assert.equal(ghState.draft.slugTouched, true)
  assert.equal(ghState.draft.transport, 'streamable-http')
  assert.equal(ghState.draft.url, github.url)
  assert.equal(ghState.draft.authType, 'bearer')

  // Stdio envKeys preset -> custom form with authType='none' and pre-populated env rows
  assert.equal(mod.presetRequiresConfig(discord), true)
  const discordState = mod.resolveInitialPresetState(discord, new Set())
  assert.equal(discordState.view, 'custom')
  assert.equal(discordState.draft.transport, 'stdio')
  assert.equal(discordState.draft.command, 'npx')
  assert.equal(discordState.draft.authType, 'none')
  assert.deepEqual(
    discordState.draft.env.map((r) => ({ key: r.key, value: r.value, dirty: r.dirty })),
    [{ key: 'DISCORD_TOKEN', value: '', dirty: true }],
  )

  // Synthetic api_key & headers presets preserve authConfig and header prefixes
  const apiKeyPreset: import('../src/lib/api/mcp').McpCatalogPreset = {
    id: 'custom-apikey',
    slug: 'custom-apikey',
    name: 'Custom API Key',
    category: 'coding',
    descKey: 'mcp.cat.github',
    transport: 'streamable-http',
    url: 'https://api.example.com/mcp',
    authType: 'api_key',
    authConfig: { apiKeyHeader: 'X-Custom-Key', apiKeyPrefix: 'Key ' },
  }
  const apiKeyState = mod.resolveInitialPresetState(apiKeyPreset, new Set())
  assert.equal(apiKeyState.view, 'custom')
  assert.equal(apiKeyState.draft.authType, 'api_key')
  assert.equal(apiKeyState.draft.apiKeyHeader, 'X-Custom-Key')
  assert.equal(apiKeyState.draft.apiKeyPrefix, 'Key ')

  const headersPreset: import('../src/lib/api/mcp').McpCatalogPreset = {
    id: 'custom-headers',
    slug: 'custom-headers',
    name: 'Custom Headers',
    category: 'coding',
    descKey: 'mcp.cat.github',
    transport: 'streamable-http',
    url: 'https://headers.example.com/mcp',
    authType: 'headers',
    headers: [{ key: 'X-Tenant-Token', prefix: 'Token ' }],
  }
  const hdrState = mod.resolveInitialPresetState(headersPreset, new Set())
  assert.equal(hdrState.view, 'custom')
  assert.equal(hdrState.draft.authType, 'headers')
  assert.deepEqual(
    hdrState.draft.headers.map((r) => ({ key: r.key, value: r.value, dirty: r.dirty })),
    [{ key: 'X-Tenant-Token', value: 'Token ', dirty: true }],
  )

  // Non-config OAuth2 preset or null/undefined -> clean catalog view
  assert.equal(mod.presetRequiresConfig(notion), false)
  const notionState = mod.resolveInitialPresetState(notion, new Set())
  assert.equal(notionState.view, 'catalog')
  assert.equal(notionState.varPreset, null)

  const emptyState = mod.resolveInitialPresetState(null, new Set())
  assert.equal(emptyState.view, 'catalog')
  assert.equal(emptyState.varPreset, null)
  assert.equal(emptyState.draft.name, '')
})

test('ANW-KI-05: McpAddModal pre-selects initialPreset on open, preserves edits across server refreshes, allows Back navigation, and resets on close', async () => {
  const dom = installMinimalDom()
  const restoreGlobals = withFakeGlobals(dom)

  let ctrl: {
    renderState: (next: {
      open: boolean
      initialPreset?: import('../src/lib/api/mcp').McpCatalogPreset | null
      servers?: readonly import('../src/data/types').McpServerSummary[]
    }) => void
    hasVarInput: () => boolean
    getVarInputValue: () => string | null
    setVarInputValue: (val: string) => void
    getVarPreviewText: () => string
    hasCatalogSearch: () => boolean
    getCustomNameValue: () => string | null
    getCustomUrlValue: () => string | null
    getCustomCommandValue: () => string | null
    getInputValues: () => string[]
    clickBackToCatalog: () => void
    presets: {
      obsidian: import('../src/lib/api/mcp').McpCatalogPreset
      github: import('../src/lib/api/mcp').McpCatalogPreset
      discord: import('../src/lib/api/mcp').McpCatalogPreset
    }
    unmount: () => void
  } | null = null

  try {
    const harness = await loadInlineTsx<{
      mount: (container: unknown) => NonNullable<typeof ctrl>
    }>(
      `
      import React from 'react'
      import { createRoot } from 'react-dom/client'
      import { I18nProvider } from './src/lib/i18n'
      import { MCP_CATALOG, type McpCatalogPreset } from './src/lib/api/mcp'
      import { McpAddModal } from './src/components/mcp/McpAddModal'
      import type { McpServerSummary } from './src/data/types'

      function walk(node: any, out: any[] = []): any[] {
        if (!node) return out
        out.push(node)
        for (const c of node.childNodes ?? []) walk(c, out)
        return out
      }
      function textOf(node: any): string {
        return walk(node).map((c) => c.textContentValue ?? '').join('')
      }
      function reactProps(el: any) {
        const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
        return key ? el[key] : null
      }

      export function mount(container: HTMLElement) {
        const root = createRoot(container)
        const obsidian = MCP_CATALOG.find((p) => p.id === 'obsidian')!
        const github = MCP_CATALOG.find((p) => p.id === 'github')!
        const discord = MCP_CATALOG.find((p) => p.id === 'discord')!

        const renderState = (next: {
          open: boolean
          initialPreset?: McpCatalogPreset | null
          servers?: readonly McpServerSummary[]
        }) => {
          root.render(
            React.createElement(
              I18nProvider,
              { lang: 'en' },
              React.createElement(McpAddModal, {
                open: next.open,
                servers: next.servers ?? [],
                initialPreset: next.initialPreset ?? null,
                onClose: () => {},
                onCreated: () => {},
              }),
            ),
          )
        }

        const bodyNodes = () => walk(document.body)

        return {
          renderState,
          hasVarInput: () => Boolean(bodyNodes().find((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'mcp-var-input')),
          getVarInputValue: () => {
            const el = bodyNodes().find((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'mcp-var-input')
            return el ? String(reactProps(el)?.value ?? el.value ?? '') : null
          },
          setVarInputValue: (val: string) => {
            const el = bodyNodes().find((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'mcp-var-input')
            if (!el) throw new Error('#mcp-var-input not found')
            reactProps(el)?.onChange?.({ target: { value: val } })
          },
          getVarPreviewText: () => {
            const el = bodyNodes().find((n) => n.tagName === 'CODE' && (n.getAttribute('class') ?? '').includes('mcp-tool-code'))
            return el ? textOf(el) : ''
          },
          hasCatalogSearch: () =>
            Boolean(bodyNodes().find((n) => n.tagName === 'INPUT' && (n.getAttribute('class') ?? '').includes('mcp-modal-search-input'))),
          getCustomNameValue: () => {
            const el = bodyNodes().find((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'mcp-add-name')
            return el ? String(reactProps(el)?.value ?? el.value ?? '') : null
          },
          getCustomUrlValue: () => {
            const el = bodyNodes().find((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'mcp-add-url')
            return el ? String(reactProps(el)?.value ?? el.value ?? '') : null
          },
          getCustomCommandValue: () => {
            const el = bodyNodes().find((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'mcp-add-cmd')
            return el ? String(reactProps(el)?.value ?? el.value ?? '') : null
          },
          getInputValues: () =>
            bodyNodes()
              .filter((n) => n.tagName === 'INPUT')
              .map((n) => String(reactProps(n)?.value ?? n.value ?? '')),
          clickBackToCatalog: () => {
            const btn = bodyNodes().find((n) => {
              if (n.tagName !== 'BUTTON') return false
              const cls = n.getAttribute('class') ?? ''
              return cls.includes('mcp-modal-pill-btn') && textOf(n).toLowerCase().includes('back')
            })
            if (!btn) throw new Error('back button not found')
            reactProps(btn)?.onClick?.()
          },
          presets: { obsidian, github, discord },
          unmount: () => root.unmount(),
        }
      }
      `,
      { mockStore: true },
    )

    const container = dom.fakeDoc.createElement('div')
    ctrl = harness.mount(container)

    // 1. Mount closed, then open with Obsidian (variable preset)
    ctrl.renderState({ open: false, initialPreset: null })
    await flush(25)
    assert.equal(ctrl.hasVarInput(), false)
    assert.equal(ctrl.hasCatalogSearch(), false)

    ctrl.renderState({ open: true, initialPreset: ctrl.presets.obsidian })
    await waitFor(() => ctrl!.hasVarInput())
    assert.equal(ctrl.hasVarInput(), true, 'Obsidian initialPreset must open directly on variable config step')
    assert.equal(ctrl.hasCatalogSearch(), false)
    assert.equal(ctrl.getVarInputValue(), '.')
    assert.ok(ctrl.getVarPreviewText().includes('obsidian-mcp .'))

    // 2. Edit variable input, then re-render with updated servers array -> user edit MUST be preserved
    ctrl.setVarInputValue('/Users/alice/MyVault')
    await waitFor(() => ctrl!.getVarInputValue() === '/Users/alice/MyVault')
    ctrl.renderState({
      open: true,
      initialPreset: { ...ctrl.presets.obsidian },
      servers: [
        {
          id: 'srv_other',
          slug: 'other',
          name: 'Other',
          enabled: true,
          transport: 'streamable-http',
          url: 'https://other.example/mcp',
          args: [],
          authType: 'none',
          authStatus: 'unconfigured',
          connectionStatus: 'connected',
          toolCount: 1,
          bindingCount: 1,
          version: 1,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    })
    await flush(25)
    assert.equal(ctrl.getVarInputValue(), '/Users/alice/MyVault', 're-rendering while open must not clobber user input')

    // 3. Clicking Back moves to catalog without effect snapping back to variable step
    ctrl.clickBackToCatalog()
    await waitFor(() => ctrl!.hasCatalogSearch())
    assert.equal(ctrl.hasVarInput(), false)
    assert.equal(ctrl.hasCatalogSearch(), true)

    // 4. Close modal and re-open with SAME Obsidian preset -> resets back to default '.'
    ctrl.renderState({ open: false, initialPreset: null })
    await flush(25)
    ctrl.renderState({ open: true, initialPreset: ctrl.presets.obsidian })
    await waitFor(() => ctrl!.hasVarInput())
    assert.equal(ctrl.getVarInputValue(), '.', 're-opening with same preset after close must reset to defaultValue')

    // 5. Close modal and open with GitHub (bearer preset) -> custom form pre-filled
    ctrl.renderState({ open: false, initialPreset: null })
    await flush(25)
    ctrl.renderState({ open: true, initialPreset: ctrl.presets.github })
    await waitFor(() => ctrl!.getCustomNameValue() === 'GitHub')
    assert.equal(ctrl.getCustomNameValue(), 'GitHub')
    assert.equal(ctrl.getCustomUrlValue(), 'https://api.githubcopilot.com/mcp/')
    assert.equal(ctrl.hasCatalogSearch(), false)

    // 6. Close modal and open with Discord (stdio envKeys preset) -> custom form pre-filled with command & DISCORD_TOKEN
    ctrl.renderState({ open: false, initialPreset: null })
    await flush(25)
    ctrl.renderState({ open: true, initialPreset: ctrl.presets.discord })
    await waitFor(() => ctrl!.getCustomNameValue() === 'Discord')
    assert.equal(ctrl.getCustomNameValue(), 'Discord')
    assert.equal(ctrl.getCustomCommandValue(), 'npx')
    assert.ok(ctrl.getInputValues().includes('DISCORD_TOKEN'), 'Discord envKeys must pre-populate DISCORD_TOKEN input')

    // 7. Close modal and open with initialPreset=null -> clean catalog view
    ctrl.renderState({ open: false, initialPreset: null })
    await flush(25)
    ctrl.renderState({ open: true, initialPreset: null })
    await waitFor(() => ctrl!.hasCatalogSearch())
    assert.equal(ctrl.hasCatalogSearch(), true)
    assert.equal(ctrl.hasVarInput(), false)
    assert.equal(ctrl.getCustomNameValue(), null)
  } finally {
    ctrl?.unmount()
    await flush(25)
    restoreGlobals()
  }
})

test('ANW-KI-05: McpServers handleQuickConnect passes clicked preset to McpAddModal and clears it on close / Add / Browse all', async () => {
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (req.method === 'GET' && url === '/api/v1/mcp-servers') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ servers: [] }))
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
    hasQuickConnectRow: (name: string) => boolean
    clickQuickConnect: (name: string) => void
    clickHeaderAdd: () => void
    clickBrowseAll: () => void
    clickModalClose: () => void
    hasVarInput: () => boolean
    getVarPreviewText: () => string
    hasCatalogSearch: () => boolean
    getCustomNameValue: () => string | null
    getCustomUrlValue: () => string | null
    isModalOpen: () => boolean
    unmount: () => void
  } | null = null

  try {
    const harness = await loadInlineTsx<{
      mount: (container: unknown) => NonNullable<typeof ctrl>
    }>(
      `
      import React from 'react'
      import { createRoot } from 'react-dom/client'
      import { I18nProvider } from './src/lib/i18n'
      import { clientStream } from './src/lib/api/clientStream'
      import { getMcpStore } from './src/features/mcp/mcpStore'
      import { McpServers } from './src/pages/settings/McpServers'

      function walk(node: any, out: any[] = []): any[] {
        if (!node) return out
        out.push(node)
        for (const c of node.childNodes ?? []) walk(c, out)
        return out
      }
      function textOf(node: any): string {
        return walk(node).map((c) => c.textContentValue ?? '').join('')
      }
      function reactProps(el: any) {
        const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
        return key ? el[key] : null
      }

      function clsOf(el: any): string {
        return String(el?.className || el?.getAttribute?.('class') || '')
      }

      export function mount(container: HTMLElement) {
        getMcpStore().getState().reset()
        const root = createRoot(container)
        root.render(
          React.createElement(
            I18nProvider,
            { lang: 'en' },
            React.createElement(McpServers, {}),
          ),
        )

        const findQuickRow = (name: string) =>
          walk(container).find((n) => {
            if (!clsOf(n).split(/\\s+/).includes('mcp-app-row')) return false
            return walk(n).some(
              (c) => clsOf(c).includes('mcp-app-name') && textOf(c).trim() === name,
            )
          })

        const bodyNodes = () => walk(document.body)

        return {
          hasQuickConnectRow: (name: string) => Boolean(findQuickRow(name)),
          clickQuickConnect: (name: string) => {
            const row = findQuickRow(name)
            if (!row) throw new Error(\`quick-connect row "\${name}" not found\`)
            const btn = walk(row).find((n) => n.tagName === 'BUTTON' && clsOf(n).includes('mcp-app-btn'))
            if (!btn) throw new Error(\`connect button for "\${name}" not found\`)
            reactProps(btn)?.onClick?.()
          },
          clickHeaderAdd: () => {
            const btn = walk(container).find((n) => n.tagName === 'BUTTON' && textOf(n).trim().includes('Add'))
            if (!btn) throw new Error('header Add button not found')
            reactProps(btn)?.onClick?.()
          },
          clickBrowseAll: () => {
            const btn = walk(container).find((n) => n.tagName === 'BUTTON' && clsOf(n).includes('mcp-cat-more'))
            if (!btn) throw new Error('Browse all button not found')
            reactProps(btn)?.onClick?.()
          },
          clickModalClose: () => {
            const scrim = bodyNodes().find((n) => clsOf(n).split(/\\s+/).includes('scrim'))
            if (!scrim) throw new Error('modal scrim not found')
            reactProps(scrim)?.onClick?.()
          },
          hasVarInput: () => Boolean(bodyNodes().find((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'mcp-var-input')),
          getVarPreviewText: () => {
            const el = bodyNodes().find((n) => n.tagName === 'CODE' && clsOf(n).includes('mcp-tool-code'))
            return el ? textOf(el) : ''
          },
          hasCatalogSearch: () =>
            Boolean(bodyNodes().find((n) => n.tagName === 'INPUT' && clsOf(n).includes('mcp-modal-search-input'))),
          getCustomNameValue: () => {
            const el = bodyNodes().find((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'mcp-add-name')
            return el ? String(reactProps(el)?.value ?? el.value ?? '') : null
          },
          getCustomUrlValue: () => {
            const el = bodyNodes().find((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'mcp-add-url')
            return el ? String(reactProps(el)?.value ?? el.value ?? '') : null
          },
          getCustomCommandValue: () => {
            const el = bodyNodes().find((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'mcp-add-cmd')
            return el ? String(reactProps(el)?.value ?? el.value ?? '') : null
          },
          getInputValues: () =>
            bodyNodes()
              .filter((n) => n.tagName === 'INPUT')
              .map((n) => String(reactProps(n)?.value ?? n.value ?? '')),
          isModalOpen: () => Boolean(bodyNodes().find((n) => n.getAttribute?.('role') === 'dialog')),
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

    await waitFor(() => ctrl!.hasQuickConnectRow('Obsidian') && ctrl!.hasQuickConnectRow('GitHub'))
    assert.equal(ctrl.hasQuickConnectRow('Obsidian'), true)
    assert.equal(ctrl.hasQuickConnectRow('GitHub'), true)

    // 1. Click Obsidian in popular grid -> opens directly on Obsidian variable step
    ctrl.clickQuickConnect('Obsidian')
    await waitFor(() => ctrl!.hasVarInput())
    assert.equal(ctrl.hasVarInput(), true, 'Clicking Obsidian must open variable config step directly')
    assert.equal(ctrl.hasCatalogSearch(), false)
    assert.ok(ctrl.getVarPreviewText().includes('obsidian-mcp'))

    // 2. Close modal, then click Browse all -> opens generic catalog (no stale preset)
    ctrl.clickModalClose()
    await waitFor(() => !ctrl!.isModalOpen())
    ctrl.clickBrowseAll()
    await waitFor(() => ctrl!.hasCatalogSearch())
    assert.equal(ctrl.hasCatalogSearch(), true, 'Browse all must open generic catalog')
    assert.equal(ctrl.hasVarInput(), false)

    // 3. Close modal, then click GitHub in popular grid -> opens GitHub bearer form directly
    ctrl.clickModalClose()
    await waitFor(() => !ctrl!.isModalOpen())
    ctrl.clickQuickConnect('GitHub')
    await waitFor(() => ctrl!.getCustomNameValue() === 'GitHub')
    assert.equal(ctrl.getCustomNameValue(), 'GitHub')
    assert.equal(ctrl.getCustomUrlValue(), 'https://api.githubcopilot.com/mcp/')
    assert.equal(ctrl.hasCatalogSearch(), false)

    // 4. Close modal, then click header Add -> opens generic catalog (no stale GitHub draft)
    ctrl.clickModalClose()
    await waitFor(() => !ctrl!.isModalOpen())
    ctrl.clickHeaderAdd()
    await waitFor(() => ctrl!.hasCatalogSearch())
    assert.equal(ctrl.hasCatalogSearch(), true, 'Header Add must open generic catalog')
    assert.equal(ctrl.getCustomNameValue(), null)
  } finally {
    ctrl?.unmount()
    await flush(30)
    restoreGlobals()
    server.closeAllConnections?.()
    server.close()
  }
})
