import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'bot-composer-plus-menu-test')

async function runInlineTsx<T>(
  code: string,
  invoke: (mod: any) => T,
  opts: { phone?: boolean } = {},
): Promise<T> {
  const g = globalThis as Record<string, any>
  const prev = { window: g.window, document: g.document, localStorage: g.localStorage, matchMedia: g.matchMedia }
  const map = new Map<string, string>()
  const localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
  }
  const matchMedia = (q: string) => {
    const matches = opts.phone
      ? q.includes('pointer: coarse')
      : q.includes('min-width: 1100px') || q.includes('min-width: 720px')
    return { matches, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }
  }
  g.localStorage = localStorage
  g.matchMedia = matchMedia
  g.window = {
    localStorage,
    matchMedia,
    navigator: { language: 'zh-CN', languages: ['zh-CN'] },
    location: { hash: '#/chat', search: '', pathname: '/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  g.document = {
    body: {},
    activeElement: null,
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  }

  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webRoot, loader: 'tsx' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zustand/*', 'zod', 'qrcode'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [{
        name: 'stub-assets',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
          b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: 'export default {}', loader: 'js' }))
          b.onResolve({ filter: /\?raw$/ }, (args) => ({ path: args.path, namespace: 'raw-stub' }))
          b.onLoad({ filter: /.*/, namespace: 'raw-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onLoad({ filter: /\.(svg|png|woff2|md)$/ }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
            let src = readFileSync(args.path, 'utf8')
            const namespaces = ['chat', 'common', 'live', 'mcp', 'projects', 'settings', 'todoLaunch']
            const block = (lang: 'zh' | 'en', varName: string) =>
              namespaces.map((ns) => `import ${lang}_${ns} from '../i18n/${lang}/${ns}.ts'`).join('\n')
              + `\nconst ${varName}: Record<string, Record<string, string>> = {\n`
              + namespaces.map((ns) => `  '../i18n/${lang}/${ns}.ts': ${lang}_${ns},`).join('\n')
              + '\n}'
            src = block('zh', 'zhFiles') + '\n' + block('en', 'enFiles') + '\n' + src
            src = src.replace(/const zhFiles = import\.meta\.glob[^\n]+/, '// inlined')
            src = src.replace(/const enFiles = import\.meta\.glob[^\n]+/, '// inlined')
            return { contents: src, loader: 'tsx' }
          })
          b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
            const src = readFileSync(args.path, 'utf8')
            if (!src.includes('useSyncExternalStore')) return undefined
            const patched = src.replace(
              /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
              "import {$1useSyncExternalStore as __pmOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __pmOrigUseSync(sub, snap, srv ?? snap))",
            )
            return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
          })
        },
      }],
    })
    const mod = await import(pathToFileURL(outFile).href)
    return invoke(mod)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
    g.window = prev.window
    g.document = prev.document
    g.localStorage = prev.localStorage
    g.matchMedia = prev.matchMedia
  }
}

test('Bot Composer "+" renders ComposerPlusMenu with Attachments + MCP items, reflects bound MCP servers, and keeps CLI Composer direct', async () => {
  const snippet = `
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { StoreProvider } from './src/lib/store'
    import { I18nProvider } from './src/lib/i18n'
    import { Composer } from './src/features/chat/Composer'
    import { ComposerPlusMenu } from './src/features/chat/ComposerPlusMenu'
    import { getMcpStore } from './src/features/mcp/mcpStore'

    const noop = () => {}

    export function renderOpenMenu(opts: {
      phone?: boolean
      mcpEnabled?: boolean
      attachUnavailable?: boolean
      attachReason?: string
      withBoundServers?: boolean
      lang?: 'zh' | 'en'
    } = {}) {
      const st = getMcpStore()
      if (opts.withBoundServers) {
        const srv1 = {
          id: 'srv_gh', slug: 'github', name: 'GitHub', enabled: true, transport: 'streamable-http',
          url: 'https://api.githubcopilot.com/mcp/', args: [], authType: 'oauth2', authConfig: {},
          authStatus: 'authorized', connStatus: 'connected', credentials: { hasApiKey: false, hasBearerToken: false, headerKeys: [], envKeys: [], hasClientSecret: false, hasAccessToken: true, hasRefreshToken: false },
          version: 1, createdAt: 1, updatedAt: 1, toolCount: 12, bindingCount: 1,
        }
        const srv2 = {
          id: 'srv_nt', slug: 'notion', name: 'Notion', enabled: true, transport: 'streamable-http',
          url: 'https://mcp.notion.com/mcp', args: [], authType: 'oauth2', authConfig: {},
          authStatus: 'authorized', connStatus: 'connected', credentials: { hasApiKey: false, hasBearerToken: false, headerKeys: [], envKeys: [], hasClientSecret: false, hasAccessToken: true, hasRefreshToken: false },
          version: 1, createdAt: 1, updatedAt: 1, toolCount: 8, bindingCount: 1,
        }
        st.setState({
          servers: [srv1, srv2] as any,
          botBindingsByAgent: {
            chief: [
              { serverId: 'srv_gh', agentId: 'chief', enabled: true, allowedTools: null, updatedAt: 1, server: srv1 },
              { serverId: 'srv_nt', agentId: 'chief', enabled: true, allowedTools: null, updatedAt: 1, server: srv2 },
            ] as any,
          },
        })
      } else {
        st.setState({ servers: [], botBindingsByAgent: {} })
      }
      // React renderToStaticMarkup reads Zustand's getInitialState(); point it at live state for SSR assertions.
      ;(st as any).getInitialState = () => st.getState()
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang={opts.lang ?? 'zh'}>
            <ComposerPlusMenu
              config={{
                agentId: 'chief',
                agentName: '总管 Anywhere',
                mcpEnabled: opts.mcpEnabled ?? true,
                onOpenMcpSettings: noop,
              }}
              phone={Boolean(opts.phone)}
              attachUnavailable={Boolean(opts.attachUnavailable)}
              attachReason={opts.attachReason}
              onPickFiles={noop}
              onAttachUnavailable={noop}
              initialOpen={true}
            />
          </I18nProvider>
        </StoreProvider>,
      )
    }

    export function renderComposerCase(opts: { isBot?: boolean } = {}) {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <Composer
              name={opts.isBot ? '总管 Anywhere' : 'Claude Code'}
              cli={!opts.isBot}
              botMinimal={Boolean(opts.isBot)}
              botPlusMenu={opts.isBot ? { agentId: 'chief', agentName: '总管 Anywhere', mcpEnabled: true, onOpenMcpSettings: noop } : undefined}
              draft={{ text: '', attachments: [] }}
              onDraft={noop}
              prefs={{ model: 'deepseek-v4', effort: 'high', permission: 'write', plan: false }}
              onPrefs={noop}
              busy={false}
              disabled={false}
              notes={[]}
              onSend={noop}
              onStop={noop}
              onCommand={noop}
            />
          </I18nProvider>
        </StoreProvider>,
      )
    }
  `

  // 1) Open desktop menu with 0 bound MCP servers: clean 2-item list (添加附件 + MCP)
  const openEmptyHtml = await runInlineTsx(snippet, (mod) => mod.renderOpenMenu({ mcpEnabled: true }), { phone: false })
  assert.match(openEmptyHtml, /data-testid="composer-plus-trigger"/)
  assert.match(openEmptyHtml, /aria-haspopup="menu"/)
  assert.match(openEmptyHtml, /aria-expanded="true"/)
  assert.match(openEmptyHtml, /data-testid="composer-plus-menu"/)
  assert.match(openEmptyHtml, /class="cx-plus-sec"[^>]*>添加</)
  assert.match(openEmptyHtml, /data-plus-item="attach"/)
  assert.match(openEmptyHtml, /添加附件/)
  assert.match(openEmptyHtml, /图片或文件/)
  assert.match(openEmptyHtml, /data-plus-item="mcp"/)
  assert.match(openEmptyHtml, />MCP</)
  assert.match(openEmptyHtml, /连接应用与工具/)
  const itemMatches = openEmptyHtml.match(/data-plus-item="/g) ?? []
  assert.equal(itemMatches.length, 2, 'Bot + menu exposes strictly 2 actions: Attachments and MCP')

  // 2) Open menu with 2 bound MCP servers: shows connected count and brand icon tiles
  const openBoundHtml = await runInlineTsx(snippet, (mod) => mod.renderOpenMenu({ mcpEnabled: true, withBoundServers: true }), { phone: false })
  assert.match(openBoundHtml, /已连接 2 个应用/)
  assert.match(openBoundHtml, /cx-plus-mcp-icons/)
  assert.match(openBoundHtml, /mcp-app-icon/)

  // 3) Offline/demo mode still shows both items and marks MCP as connect-server-first
  const offlineHtml = await runInlineTsx(snippet, (mod) => mod.renderOpenMenu({ mcpEnabled: false, attachUnavailable: true, attachReason: '当前离线' }), { phone: false })
  assert.match(offlineHtml, /连接服务器后可用/)
  assert.match(offlineHtml, /当前离线/)
  assert.equal((offlineHtml.match(/aria-disabled="true"/g) ?? []).length, 2)

  // 4) English locale renders cleanly
  const enHtml = await runInlineTsx(snippet, (mod) => mod.renderOpenMenu({ mcpEnabled: true, lang: 'en' }), { phone: false })
  assert.match(enHtml, /class="cx-plus-sec"[^>]*>Add</)
  assert.match(enHtml, /Add attachment/)
  assert.match(enHtml, /Connect apps &amp; tools/)

  // 5) Phone Bot composer uses ph-attach-btn + cx-plus-menu.is-phone
  const phoneOpenHtml = await runInlineTsx(snippet, (mod) => mod.renderOpenMenu({ phone: true, mcpEnabled: true }), { phone: true })
  assert.match(phoneOpenHtml, /ph-tool-btn ph-attach-btn cx-plus-trigger is-open/)
  assert.match(phoneOpenHtml, /cx-plus-menu is-phone/)

  // 6) Composer renders menu trigger for Bot chats and direct attach button for CLI chats
  const botComposerHtml = await runInlineTsx(snippet, (mod) => mod.renderComposerCase({ isBot: true }), { phone: false })
  assert.match(botComposerHtml, /cx-attach-btn cx-plus-trigger/)
  assert.match(botComposerHtml, /data-testid="composer-plus-trigger"/)

  const cliComposerHtml = await runInlineTsx(snippet, (mod) => mod.renderComposerCase({ isBot: false }), { phone: false })
  assert.match(cliComposerHtml, /cx-attach-btn/)
  assert.doesNotMatch(cliComposerHtml, /data-testid="composer-plus-trigger"/)
})

test('pages/chat/index.tsx and chat-ext.css wire botPlusMenu and style the Bot "+" popover', () => {
  const chatSrc = readFileSync(resolve(webRoot, 'src/pages/chat/index.tsx'), 'utf8')
  const cssSrc = readFileSync(resolve(webRoot, 'src/features/chat/chat-ext.css'), 'utf8')

  assert.ok(chatSrc.includes('botPlusMenu={botPlusMenu}'), 'ChatPage passes botPlusMenu to Composer for Bot conversations')
  assert.ok(chatSrc.includes('isMcpEligibleBot({ id: botMcpWireId, kind: agent.kind, name: agent.name })'), 'ChatPage checks MCP eligibility with raw wire agent ID')
  assert.equal(chatSrc.includes('ChatMcpAppsTrigger'), false, 'ChatPage moves Bot MCP from hidden footerControls into the "+" menu')

  assert.match(cssSrc, /\.cx-plus-menu\s*\{/)
  assert.match(cssSrc, /:root\[data-theme="dark"\]\s+\.cx-plus-menu\s*\{/)
  assert.match(cssSrc, /\.cx-plus-item:hover/)
})
