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
        contents: `export const useStore = () => ({ toast: () => {} });`,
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

const loadInlineTsx = async <T = Record<string, unknown>>(code: string, opts?: { mockStore?: boolean }): Promise<T> => {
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

const flush = (ms = 30) => new Promise<void>((r) => setTimeout(r, ms))

test('buildPayloadFromDraft omits cwd on stdio create when blank, sends cwd:null and toolCallTimeoutMs:null on edit, and validates timeout 1000..600000', async () => {
  const proto = await loadTs<typeof import('../../packages/protocol/src/mcp.ts')>('../../packages/protocol/src/mcp.ts')
  const form = await loadTs<typeof import('../src/components/mcp/McpServerForm.tsx')>('../src/components/mcp/McpServerForm.tsx')

  // 1. Create stdio with blank cwd -> cwd and toolCallTimeoutMs omitted -> McpServerCreateSchema passes
  const createDraft = form.emptyMcpFormDraft({
    name: 'Playwright',
    slug: 'playwright',
    transport: 'stdio',
    command: 'npx',
    argsText: '-y @playwright/mcp@latest',
    cwd: '   ',
    toolCallTimeoutMs: '',
  })
  const createPayload = form.buildPayloadFromDraft(createDraft, false, false)
  assert.equal('cwd' in createPayload, false, 'create payload must omit blank cwd')
  assert.equal('toolCallTimeoutMs' in createPayload, false, 'create payload must omit blank timeout')
  const createParsed = proto.McpServerCreateSchema.safeParse(createPayload)
  assert.equal(createParsed.success, true, createParsed.success ? '' : JSON.stringify(createParsed.error.issues))

  // 2. Edit stdio with blank cwd and blank toolCallTimeoutMs -> sends explicit null for both -> McpServerPatchSchema passes
  const editPayload = form.buildPayloadFromDraft(createDraft, true, false)
  assert.equal((editPayload as Record<string, unknown>).cwd, null)
  assert.equal((editPayload as Record<string, unknown>).toolCallTimeoutMs, null)
  const patchParsed = proto.McpServerPatchSchema.safeParse({ version: 1, ...editPayload })
  assert.equal(patchParsed.success, true, patchParsed.success ? '' : JSON.stringify(patchParsed.error.issues))

  // 3. validateMcpDraft enforces 1000..600000 integer range on toolCallTimeoutMs
  const t = (k: string) => k
  assert.equal(form.validateMcpDraft(form.emptyMcpFormDraft({ ...createDraft, toolCallTimeoutMs: '999' }), t), 'mcp.form.timeoutInvalid')
  assert.equal(form.validateMcpDraft(form.emptyMcpFormDraft({ ...createDraft, toolCallTimeoutMs: '600001' }), t), 'mcp.form.timeoutInvalid')
  assert.equal(form.validateMcpDraft(form.emptyMcpFormDraft({ ...createDraft, toolCallTimeoutMs: '1500.5' }), t), 'mcp.form.timeoutInvalid')
  assert.equal(form.validateMcpDraft(form.emptyMcpFormDraft({ ...createDraft, toolCallTimeoutMs: '30000' }), t), null)
})

test('draftFromServerView and formatArgsText round-trip stdio args containing spaces losslessly', async () => {
  const form = await loadTs<typeof import('../src/components/mcp/McpServerForm.tsx')>('../src/components/mcp/McpServerForm.tsx')

  const argsWithSpaces = ['-y', '@modelcontextprotocol/server-filesystem', '/Users/My Name/Documents']
  const view = {
    id: 'srv_fs',
    slug: 'filesystem',
    name: 'Filesystem',
    enabled: true,
    transport: 'stdio' as const,
    url: null,
    command: 'npx',
    args: argsWithSpaces,
    cwd: null,
    authType: 'none' as const,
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
    authStatus: 'unconfigured' as const,
    connectionStatus: 'unknown' as const,
    cachedTools: [],
    version: 1,
    createdAt: 1000,
    updatedAt: 1000,
  }

  const draft = form.draftFromServerView(view)
  assert.equal(draft.argsText, '-y\n@modelcontextprotocol/server-filesystem\n/Users/My Name/Documents')
  const payload = form.buildPayloadFromDraft(draft, true, false)
  assert.deepEqual(payload.args, argsWithSpaces)

  // Single arg containing spaces also round-trips cleanly
  const singleSpace = ['/Users/My Name/Documents']
  assert.deepEqual(form.parseArgsText(form.formatArgsText(singleSpace)), singleSpace)

  // Normal args without spaces still format on one line
  const plainArgs = ['-y', '@playwright/mcp@latest']
  assert.equal(form.formatArgsText(plainArgs), '-y @playwright/mcp@latest')
  assert.deepEqual(form.parseArgsText(form.formatArgsText(plainArgs)), plainArgs)
})

test('McpServerForm replaces misleading single-secret Clear button with Replace / Cancel replace and keeps secret intact when blank', async () => {
  const mod = await loadInlineTsx<{
    renderForm: (lang: 'en' | 'zh', overrides: Record<string, unknown>) => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { McpServerForm, emptyMcpFormDraft } from './src/components/mcp/McpServerForm'
    export function renderForm(lang: 'en' | 'zh', overrides: Record<string, unknown>) {
      const draft = emptyMcpFormDraft({
        name: 'GitHub',
        slug: 'github',
        transport: 'streamable-http',
        url: 'https://api.githubcopilot.com/mcp/',
        authType: 'bearer',
        bearerKeep: true,
        ...overrides,
      })
      return renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { lang },
          React.createElement(McpServerForm, {
            draft,
            initialDestination: { transport: 'streamable-http', url: 'https://api.githubcopilot.com/mcp/' },
            isEdit: true,
            idPrefix: 'test-mcp',
            onChange: () => {},
          }),
        ),
      )
    }
  `)

  const defaultEn = mod.renderForm('en', {})
  assert.ok(defaultEn.includes('>Replace<'), 'en: must show Replace button')
  assert.equal(defaultEn.includes('>Clear<'), false, 'en: must not show misleading Clear button')
  assert.ok(defaultEn.includes('No auth'), 'en: must include hint explaining switching to No auth removes credentials')

  const defaultZh = mod.renderForm('zh', {})
  assert.ok(defaultZh.includes('>替换<'), 'zh: must show 替换 button')
  assert.equal(defaultZh.includes('>清除<'), false, 'zh: must not show misleading 清除 button')
  assert.ok(defaultZh.includes('无需认证'), 'zh: must include hint explaining switching to 无需认证 removes credentials')

  const replacingEn = mod.renderForm('en', { bearerReplacing: true })
  assert.ok(replacingEn.includes('>Cancel replace<'), 'en: must toggle to Cancel replace when replacing')

  const mcp = await loadTs<typeof import('../src/lib/api/mcp.ts')>('../src/lib/api/mcp.ts')
  const creds = mcp.buildMcpPatchCredentials({
    isEdit: true,
    destinationChanged: false,
    transport: 'streamable-http',
    authType: 'bearer',
    bearerToken: { value: '', keep: true },
  })
  assert.deepEqual(creds, { bearerToken: { keep: true } })
})

test('isAgentManageRowMcpEligible allows Chief, user Bots & Project Bots from eligibleIdSet while strictly rejecting built-ins & CLIs (and never falling back when empty)', async () => {
  const agentsPage = await loadTs<typeof import('../src/pages/settings/Agents.tsx')>('../src/pages/settings/Agents.tsx')

  const projectBot = { id: 'dev_1:ag_proj_1', kind: 'server-bot' as const, name: 'Alpha管家', deviceId: 'dev_1' }
  const userBot = { id: 'dev_1:ag_user_1', kind: 'server-bot' as const, name: 'Researcher', deviceId: 'dev_1' }
  const chief = { id: 'dev_1:chief', kind: 'super' as const, name: 'Anywhere', deviceId: 'dev_1' }
  const monitor = { id: 'dev_1:ag_monitor', kind: 'server-bot' as const, name: '监控员', deviceId: 'dev_1' }
  const reporter = { id: 'dev_1:ag_reporter', kind: 'server-bot' as const, name: '报告员', deviceId: 'dev_1' }
  const customMon = { id: 'dev_1:ag_mon_custom', kind: 'server-bot' as const, name: 'CustomMon', deviceId: 'dev_1' }
  const cli = { id: 'dev_1:claude', kind: 'cli' as const, name: 'Claude', deviceId: 'dev_1' }

  // When eligibleMcpAgents is empty ([]), ALL rows must return false (no fallback!)
  const emptySet = new Set<string>()
  assert.equal(agentsPage.isAgentManageRowMcpEligible(projectBot, emptySet, 'ag_mon_custom'), false)
  assert.equal(agentsPage.isAgentManageRowMcpEligible(userBot, emptySet, 'ag_mon_custom'), false)
  assert.equal(agentsPage.isAgentManageRowMcpEligible(chief, emptySet, 'ag_mon_custom'), false)

  // When populated from /api/v1/bots, chief, userBot, and projectBot are eligible; built-in workers & CLIs remain rejected
  const populatedSet = new Set<string>(['chief', 'ag_user_1', 'ag_proj_1'])
  assert.equal(agentsPage.isAgentManageRowMcpEligible(projectBot, populatedSet, 'ag_mon_custom'), true)
  assert.equal(agentsPage.isAgentManageRowMcpEligible(monitor, populatedSet, 'ag_mon_custom'), false)
  assert.equal(agentsPage.isAgentManageRowMcpEligible(reporter, populatedSet, 'ag_mon_custom'), false)
  assert.equal(agentsPage.isAgentManageRowMcpEligible(customMon, populatedSet, 'ag_mon_custom'), false)
  assert.equal(agentsPage.isAgentManageRowMcpEligible(cli, populatedSet, 'ag_mon_custom'), false)
  assert.equal(agentsPage.isAgentManageRowMcpEligible(chief, populatedSet, 'ag_mon_custom'), true)
  assert.equal(agentsPage.isAgentManageRowMcpEligible(userBot, populatedSet, 'ag_mon_custom'), true)
})

function installMinimalDom() {
  const listeners = new Map<string, Set<EventListener>>()
  const addL = (type: string, cb: EventListener) => {
    if (!listeners.has(type)) listeners.set(type, new Set())
    listeners.get(type)!.add(cb)
  }
  const remL = (type: string, cb: EventListener) => listeners.get(type)?.delete(cb)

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
    dispatchEvent: () => true,
    open: () => null,
    aaSecrets: {
      get: (k: string) => mem.get(k) ?? null,
      set: (k: string, v: string) => mem.set(k, v),
      remove: (k: string) => mem.delete(k),
    },
  }
  fakeDoc.defaultView = fakeWin
  return { fakeDoc, fakeWin, mem, FakeNode, FakeShadowRoot: fakeWin.ShadowRoot, clearIntervals: () => { for (const id of activeIntervals) globalThis.clearInterval(id); activeIntervals.clear() } }
}

function withFakeGlobals(dom: ReturnType<typeof installMinimalDom>) {
  const keys = ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'ShadowRoot'] as const
  const prev = Object.fromEntries(keys.map((k) => [k, (globalThis as Record<string, unknown>)[k]]))
  Object.defineProperty(globalThis, 'window', { value: dom.fakeWin, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: dom.fakeDoc, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true, writable: true })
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

test('McpOAuthModal does not abort or restart duplicate /oauth/wait polling when parent re-renders with new inline onClose', async () => {
  let startCount = 0
  let waitCount = 0
  let resolveWait: (() => void) | null = null

  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (url.includes('/oauth/start')) {
      startCount++
      if (startCount === 1) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'E_CONNECTOR_CONFIG', message: 'need public url' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          flowId: 'fl_stable_1',
          authorizationUrl: 'https://auth.example.com/authorize',
          redirectUri: 'https://hub.example.com/cb',
          expiresAt: Date.now() + 60_000,
        }),
      )
      return
    }
    if (url.includes('/oauth/wait')) {
      waitCount++
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ flowId: 'fl_stable_1', serverId: 'srv_oa', status: 'pending', authStatus: 'authorizing' }))
        }
      }, 250)
      req.on('close', () => clearTimeout(t))
      resolveWait = () => {
        clearTimeout(t)
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ flowId: 'fl_stable_1', serverId: 'srv_oa', status: 'completed', authStatus: 'authorized' }))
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

  let ctrl: { rerender: (name: string) => void; unmount: () => void } | null = null
  try {
    const harness = await loadInlineTsx<{
      mount: (container: unknown) => { rerender: (name: string) => void; unmount: () => void }
    }>(`
      import React from 'react'
      import { createRoot } from 'react-dom/client'
      import { I18nProvider } from './src/lib/i18n'
      import { clientStream } from './src/lib/api/clientStream'
      import { getMcpStore } from './src/features/mcp/mcpStore'
      import { McpOAuthModal } from './src/components/mcp/McpOAuthModal'
      export function mount(container: HTMLElement) {
        const root = createRoot(container)
        const renderWith = (name: string) => {
          root.render(
            React.createElement(
              I18nProvider,
              { lang: 'en' },
              React.createElement(McpOAuthModal, {
                open: true,
                serverId: 'srv_oa',
                serverName: name,
                onClose: () => {},
              }),
            ),
          )
        }
        renderWith('Linear')
        return {
          rerender: renderWith,
          unmount: () => {
            root.unmount()
            clientStream().stop()
            getMcpStore().getState().reset()
          },
        }
      }
    `, { mockStore: true })

    const container = dom.fakeDoc.createElement('div')
    ctrl = harness.mount(container)
    for (let i = 0; i < 60 && waitCount < 1; i++) await flush(25)
    await flush(30)
    assert.equal(waitCount, 1, 'initial mount should open exactly 1 /oauth/wait request')

    // Parent re-renders with new inline onClose lambda and updated serverName
    ctrl.rerender('Linear Updated')
    await flush(60)
    ctrl.rerender('Linear Updated Again')
    await flush(60)

    assert.equal(waitCount, 1, 'parent re-renders must NOT spawn duplicate /oauth/wait loops')

    resolveWait?.()
    await flush(40)
  } finally {
    ctrl?.unmount()
    restoreGlobals()
    server.closeAllConnections?.()
    server.close()
  }
})

test('McpServerDetail syncs draftVersion and draft.enabled on header Switch toggle while dirty so Save does not hit 409', async () => {
  let serverVersion = 1
  let serverEnabled = true
  let serverName = 'Linear'
  const patchRequests: { version: number; enabled?: boolean; name?: string }[] = []

  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (req.method === 'GET' && url === '/api/v1/mcp-servers/srv_det') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          server: {
            id: 'srv_det',
            slug: 'linear',
            name: serverName,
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
    if (req.method === 'PATCH' && url === '/api/v1/mcp-servers/srv_det') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body) as { version: number; enabled?: boolean; name?: string }
        patchRequests.push(parsed)
        if (parsed.version !== serverVersion) {
          res.writeHead(409, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              error: {
                code: 'E_CONFLICT',
                message: 'stale',
                details: { reason: 'mcp_server_stale', expectedVersion: serverVersion, gotVersion: parsed.version },
              },
            }),
          )
          return
        }
        serverVersion += 1
        if (typeof parsed.enabled === 'boolean') serverEnabled = parsed.enabled
        if (typeof parsed.name === 'string') serverName = parsed.name
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            server: {
              id: 'srv_det',
              slug: 'linear',
              name: serverName,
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
    saveForm: () => void
    unmount: () => void
  } | null = null
  try {
    const harness = await loadInlineTsx<{
      mount: (container: unknown) => {
        editName: (next: string) => void
        toggleSwitch: () => void
        saveForm: () => void
        unmount: () => void
      }
    }>(`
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
              serverId: 'srv_det',
              servers: [],
              onBack: () => {},
              onOpenOAuth: () => {},
            }),
          ),
        )
        return {
          editName: (next: string) => {
            const input = walk(container).find((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'mcp-edit-srv_det-name')
            if (!input) throw new Error('name input not found')
            reactProps(input)?.onChange?.({ target: { value: next } })
          },
          toggleSwitch: () => {
            const sw = walk(container).find((n) => n.tagName === 'BUTTON' && n.getAttribute('role') === 'switch')
            if (!sw) throw new Error('switch not found')
            reactProps(sw)?.onClick?.()
          },
          saveForm: () => {
            const btn = walk(container).find((n) => {
              if (n.tagName !== 'BUTTON') return false
              const txt = walk(n).map((c) => c.textContentValue ?? '').join('')
              return txt.includes('Save changes') || txt.includes('保存修改')
            })
            if (!btn) throw new Error('save button not found')
            reactProps(btn)?.onClick?.()
          },
          unmount: () => {
            root.unmount()
            clientStream().stop()
            getMcpStore().getState().reset()
          },
        }
      }
    `, { mockStore: true })

    const container = dom.fakeDoc.createElement('div')
    ctrl = harness.mount(container)
    await flush(80)

    // 1. Dirty the form by changing name
    ctrl.editName('Linear Renamed')
    await flush(30)

    // 2. Toggle header Switch while form is dirty -> version increments 1 -> 2, enabled -> false
    ctrl.toggleSwitch()
    await flush(80)

    // 3. Save changes -> must use version 2 (no 409) and keep enabled: false & name: 'Linear Renamed'
    ctrl.saveForm()
    await flush(80)

    assert.equal(patchRequests.length, 2)
    assert.deepEqual(patchRequests[0], { version: 1, enabled: false })
    assert.equal(patchRequests[1]!.version, 2)
    assert.equal(patchRequests[1]!.name, 'Linear Renamed')
    assert.equal(patchRequests[1]!.enabled, false)
    assert.equal(serverVersion, 3)
    assert.equal(serverName, 'Linear Renamed')
    assert.equal(serverEnabled, false)
  } finally {
    ctrl?.unmount()
    restoreGlobals()
    server.closeAllConnections?.()
    server.close()
  }
})
