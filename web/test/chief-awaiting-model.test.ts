import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'chief-awaiting-model-test')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const loadInlineTsx = async <T = Record<string, unknown>>(code: string): Promise<T> => {
  const g = globalThis as Record<string, unknown>
  const map = new Map<string, string>()
  const fakeStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
  }
  const matchMedia = (q: string) => ({
    matches: q.includes('min-width: 1100px') || q.includes('min-width: 720px'),
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })
  g.localStorage = fakeStorage
  g.matchMedia = matchMedia
  const nav = { language: 'zh-CN', languages: ['zh-CN'] }
  if (!g.navigator) g.navigator = nav
  g.window = {
    localStorage: fakeStorage,
    matchMedia,
    navigator: nav,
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
      stdin: { contents: code, resolveDir: webDir, loader: 'tsx' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /^@xterm\// }, (args) => ({ path: args.path, namespace: 'stub-xterm' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-xterm' }, () => ({
              contents: 'export class Terminal {}; export class FitAddon {}; export default {}',
              loader: 'js',
            }))
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({
              contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"',
              loader: 'js',
            }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({
              contents: 'export default ""',
              loader: 'js',
            }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'firstRun', 'live', 'onboarding', 'projects', 'settings', 'todoLaunch', 'workbench']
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
                "import {$1useSyncExternalStore as __camOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __camOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return (await import(pathToFileURL(outFile).href)) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('mapAgent maps capabilities.awaitingModel cleanly', async () => {
  const mappers = await loadTs<{ mapAgent: (a: Record<string, unknown>) => Record<string, unknown> }>('../src/lib/api/mappers.ts')

  const standby = mappers.mapAgent({
    id: 'dsh',
    deviceId: 'dev_local',
    deviceName: 'Mac',
    deviceOnline: true,
    kind: 'super',
    name: 'Anywhere',
    state: 'ready',
    engine: { runtime: 'dsh' },
    capabilities: { awaitingModel: true },
  })
  assert.equal(standby.kind, 'super')
  assert.equal(standby.awaitingModel, true)

  const ready = mappers.mapAgent({
    id: 'dsh',
    deviceId: 'dev_local',
    deviceName: 'Mac',
    deviceOnline: true,
    kind: 'super',
    name: 'Anywhere',
    state: 'ready',
    engine: { runtime: 'dsh', model: 'deepseek-chat' },
    capabilities: {},
  })
  assert.equal(ready.awaitingModel, undefined)
})

test('SessionList and ChiefModelSetupCard surface active standby Chief with gateway & model prompt', async () => {
  const ui = await loadInlineTsx<{
    renderSidebar: (lang: 'zh' | 'en') => string
    renderCard: (lang: 'zh' | 'en', canOpenQuickModal: boolean) => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { StoreProvider } from './src/lib/store'
    import { SessionList } from './src/pages/chat'
    import { ChiefModelSetupCard } from './src/features/chat/ChiefModelSetupCard'

    const devices = [
      { id: 'dev_mac', name: 'My Mac', platform: 'macos', state: 'online', active: true, lastSeen: '2026-12-05T10:00:00Z', tools: [] },
    ]
    const agents = [
      { id: 'dev_mac:dsh', name: 'Anywhere', role: 'Chief', kind: 'super', deviceId: 'dev_mac', state: 'idle', awaitingModel: true, model: 'dsh', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_mac:claude', name: 'Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'My Mac', state: 'idle', model: 'claude', tokensToday: 0, docScope: { read: '*', write: '*' } },
    ]
    const sessions = [
      { id: 'ses_chief', agentId: 'dev_mac:dsh', title: 'Anywhere', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-05T10:00:00Z' },
    ]
    const noop = () => {}

    export const renderSidebar = (lang: 'zh' | 'en') => renderToStaticMarkup(
      <StoreProvider>
        <I18nProvider lang={lang}>
          <SessionList
            agents={agents as never}
            allAgents={agents as never}
            devices={devices as never}
            projects={[]}
            projectBotIds={new Set()}
            sessions={sessions as never}
            unread={{}}
            selectedId="ses_chief"
            loading={false}
            pinned={new Set()}
            initialTab="bots"
            onPick={noop}
            onPickAgent={noop}
            onAddBot={noop}
            onCreateProject={noop}
            onNewProjectSession={noop}
            onEditProject={noop}
            onOpenProjectDoc={noop}
            onRenameProject={noop}
            onArchiveProject={noop}
            onPin={noop}
            onRename={noop}
            onArchive={noop}
            onFork={noop}
          />
        </I18nProvider>
      </StoreProvider>,
    )

    export const renderCard = (lang: 'zh' | 'en', canOpenQuickModal: boolean) => renderToStaticMarkup(
      <I18nProvider lang={lang}>
        <ChiefModelSetupCard
          canOpenQuickModal={canOpenQuickModal}
          onConfigure={noop}
          onOpenSettings={noop}
        />
      </I18nProvider>,
    )
  `)

  const zhSidebar = ui.renderSidebar('zh')
  assert.ok(zhSidebar.includes('data-section="super-agent"'), 'Bot sidebar shows super-agent section')
  assert.ok(zhSidebar.includes('data-bot-row="chief"') && zhSidebar.includes('data-awaiting-model="true"'))
  assert.ok(zhSidebar.includes('Anywhere') && zhSidebar.includes('请配置网关与模型'))
  assert.ok(zhSidebar.includes('chat-bot-dot is-warn'), 'standby Chief displays amber warning dot')

  const enSidebar = ui.renderSidebar('en')
  assert.ok(enSidebar.includes('Configure gateway &amp; model'))

  const zhDesktopCard = ui.renderCard('zh', true)
  assert.ok(zhDesktopCard.includes('data-testid="chief-awaiting-model-card"'))
  assert.ok(zhDesktopCard.includes('配置网关与模型以启用总管'))
  assert.ok(zhDesktopCard.includes('data-testid="chief-configure-model-btn"') && zhDesktopCard.includes('配置网关与模型'))
  assert.ok(zhDesktopCard.includes('data-testid="chief-open-settings-btn"') && zhDesktopCard.includes('前往设置'))

  const zhWebCard = ui.renderCard('zh', false)
  assert.ok(zhWebCard.includes('data-testid="chief-configure-model-btn"'))
  assert.equal(zhWebCard.includes('data-testid="chief-open-settings-btn"'), false)

  const enCard = ui.renderCard('en', true)
  assert.ok(enCard.includes('Configure gateway &amp; model to enable Chief'))
})

test('resolveDesktopModelConfigured refreshes stale false state via bridge.status and broadcasts to subscribers', async () => {
  const setup = await loadTs<{
    resolveDesktopModelConfigured: (
      bridge: { status: () => Promise<{ ok: true; value: { model?: { configured: boolean; model: string; models?: string[] } } } | { ok: false; error: { message: string } }> } | undefined,
      cached: boolean,
    ) => Promise<boolean>
    subscribeDesktopModelConfigured: (cb: (info: { configured: boolean; model?: string; models?: string[] }) => void) => () => void
    notifyDesktopModelConfigured: (info: { configured: boolean; model?: string; models?: string[] }) => void
  }>('../src/lib/setup.ts')

  const seen: Array<{ configured: boolean; model?: string; models?: string[] }> = []
  const unsub = setup.subscribeDesktopModelConfigured((info) => seen.push(info))
  try {
    // 1. Cached true short-circuits without hitting bridge.status()
    let calls = 0
    const bridgeHit = {
      status: async () => {
        calls += 1
        return { ok: true as const, value: { model: { configured: true, model: 'deepseek-flash', models: ['deepseek-flash', 'deepseek-v4-pro'] } } }
      },
    }
    assert.equal(await setup.resolveDesktopModelConfigured(bridgeHit, true), true)
    assert.equal(calls, 0)

    // 2. Stale cached false queries bridge.status() live, returns true, and broadcasts to kept-alive panels
    assert.equal(await setup.resolveDesktopModelConfigured(bridgeHit, false), true)
    assert.equal(calls, 1)
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.configured, true)
    assert.equal(seen[0]?.model, 'deepseek-flash')
    assert.deepEqual(seen[0]?.models, ['deepseek-flash', 'deepseek-v4-pro'])

    // 3. Unconfigured bridge returns false cleanly
    const bridgeUnconfigured = {
      status: async () => ({ ok: true as const, value: {} }),
    }
    assert.equal(await setup.resolveDesktopModelConfigured(bridgeUnconfigured, false), false)

    // 4. Direct broadcast notifies kept-alive listeners immediately
    setup.notifyDesktopModelConfigured({ configured: true, model: 'claude-sonnet-4-5', models: ['claude-sonnet-4-5'] })
    assert.equal(seen.length, 2)
    assert.equal(seen[1]?.model, 'claude-sonnet-4-5')
  } finally {
    unsub()
  }
})
