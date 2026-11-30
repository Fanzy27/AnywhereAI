import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'device-presence-agent-status-test')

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
  if (!g.localStorage) {
    const map = new Map<string, string>()
    g.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, String(v)) },
      removeItem: (k: string) => { map.delete(k) },
      clear: () => { map.clear() },
      get length() { return map.size },
      key: (i: number) => [...map.keys()][i] ?? null,
    }
  }
  if (!g.matchMedia) {
    g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  }
  if (!g.navigator) {
    g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage,
      matchMedia: g.matchMedia,
      navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    }
  }
  if (!g.document) {
    g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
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
              const namespaces = ['chat', 'common', 'live', 'projects', 'todoLaunch']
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
                "import {$1useSyncExternalStore as __dpOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __dpOrigUseSync(sub, snap, srv ?? snap))",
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

test('pure helpers: device presence & multi-session device agent status rules', async () => {
  const mod = await loadTs<{
    resolveDeviceGroupPresence: (dev: { state: 'online' | 'intermittent' | 'offline' } | undefined, agents: { state: string }[]) => string
    resolveDeviceAgentRowIssue: (agent: { state: string }, parentDeviceState: 'online' | 'intermittent' | 'offline') => string | null
    resolveBotDisplayState: (agent: { state: string }, latest?: { state: string; pendingCount?: number }) => string
  }>('../src/features/chat/projectSidebar.ts')

  // Device presence follows device.state when known, else falls back to agents
  assert.equal(mod.resolveDeviceGroupPresence({ state: 'online' }, [{ state: 'offline' }]), 'online')
  assert.equal(mod.resolveDeviceGroupPresence({ state: 'intermittent' }, [{ state: 'idle' }]), 'intermittent')
  assert.equal(mod.resolveDeviceGroupPresence({ state: 'offline' }, [{ state: 'idle' }]), 'offline')
  assert.equal(mod.resolveDeviceGroupPresence(undefined, [{ state: 'offline' }]), 'offline')
  assert.equal(mod.resolveDeviceGroupPresence(undefined, [{ state: 'idle' }, { state: 'offline' }]), 'online')

  // Multi-session device agents never report idle / working / waiting_user
  assert.equal(mod.resolveDeviceAgentRowIssue({ state: 'idle' }, 'online'), null)
  assert.equal(mod.resolveDeviceAgentRowIssue({ state: 'working' }, 'online'), null)
  assert.equal(mod.resolveDeviceAgentRowIssue({ state: 'waiting_user' }, 'online'), null)
  assert.equal(mod.resolveDeviceAgentRowIssue({ state: 'offline' }, 'offline'), null)
  assert.equal(mod.resolveDeviceAgentRowIssue({ state: 'offline' }, 'online'), 'offline')
  assert.equal(mod.resolveDeviceAgentRowIssue({ state: 'blocked' }, 'online'), 'blocked')
  assert.equal(mod.resolveDeviceAgentRowIssue({ state: 'blocked' }, 'offline'), 'blocked')

  // Single-session Bots still keep conversation state
  assert.equal(mod.resolveBotDisplayState({ state: 'idle' }, undefined), 'idle')
  assert.equal(mod.resolveBotDisplayState({ state: 'idle' }, { state: 'running' }), 'working')
  assert.equal(mod.resolveBotDisplayState({ state: 'idle' }, { state: 'waiting_user' }), 'waiting_user')
  assert.equal(mod.resolveBotDisplayState({ state: 'idle' }, { state: 'idle', pendingCount: 1 }), 'waiting_user')
  assert.equal(mod.resolveBotDisplayState({ state: 'offline' }, { state: 'running' }), 'offline')
})

test('SessionList SSR: always shows device online status and never renders idle/busy on device agents', async () => {
  const devices = [
    { id: 'dev_mac', name: 'my-mac', platform: 'macos', state: 'online', active: true, lastSeen: '2026-11-30T10:00:00Z', tools: [] },
    { id: 'dev_pad', name: 'field-pad', platform: 'ios', state: 'intermittent', active: false, lastSeen: '2026-11-30T09:50:00Z', tools: [] },
    { id: 'dev_pc', name: 'office-pc', platform: 'windows', state: 'offline', active: false, lastSeen: '2026-11-30T08:00:00Z', tools: [] },
    { id: 'dev_gpu', name: 'lab-gpu', platform: 'linux', state: 'online', active: false, lastSeen: '2026-11-30T10:00:00Z', tools: [] },
  ]
  const agents = [
    { id: 'chief', name: 'Anywhere', role: 'Chief', kind: 'super', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_mac:claude', name: 'my-mac · Claude Code', role: 'Coding CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'my-mac', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_mac:codex', name: 'my-mac · Codex', role: 'Codex CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'my-mac', state: 'working', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_pad:dsh', name: 'field-pad · dsh', role: 'Shell', kind: 'cli', deviceId: 'dev_pad', deviceName: 'field-pad', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_pc:codex', name: 'office-pc · Codex', role: 'Codex CLI', kind: 'cli', deviceId: 'dev_pc', deviceName: 'office-pc', state: 'offline', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_gpu:claude', name: 'lab-gpu · Claude Code', role: 'Coding CLI', kind: 'cli', deviceId: 'dev_gpu', deviceName: 'lab-gpu', state: 'blocked', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
  ]
  const sessions = [
    { id: 's_1', agentId: 'dev_mac:claude', title: 'Run tests', state: 'running', startedBy: 'you', writes: true, lastAt: '2026-11-30T10:00:00Z' },
  ]

  const ui = await loadInlineTsx<{ renderCollapsed: () => string; renderExpanded: () => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { SessionList } from './src/pages/chat/index.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const devices = ${JSON.stringify(devices)}
    const agents = ${JSON.stringify(agents)}
    const sessions = ${JSON.stringify(sessions)}

    const noop = () => {}

    function renderWith(expanded: Record<string, boolean>) {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <SessionList
              agents={agents as never}
              allAgents={agents as never}
              devices={devices as never}
              projects={[]}
              projectBotIds={new Set()}
              sessions={sessions as never}
              unread={{}}
              loading={false}
              pinned={new Set()}
              initialExpandedDevices={expanded}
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
        </StoreProvider>
      )
    }

    export const renderCollapsed = () => renderWith({})
    export const renderExpanded = () => renderWith({ dev_mac: true, dev_pc: true, dev_gpu: true })
  `)

  const collapsedHtml = ui.renderCollapsed()
  // Collapsed device headers must display online, intermittent, and offline statuses (dot + label)
  assert.ok(collapsedHtml.includes('aria-label="my-mac · 在线"'), 'collapsed online device shows 在线')
  assert.ok(collapsedHtml.includes('data-device-state="online"><span class="dot dot-online" aria-hidden="true"></span><span class="chat-device-state-label">在线</span>'), 'online device shows green dot + 在线')
  assert.ok(collapsedHtml.includes('aria-label="field-pad · 间歇在线"'), 'intermittent device shows 间歇在线')
  assert.ok(collapsedHtml.includes('data-device-state="intermittent"><span class="dot dot-intermittent" aria-hidden="true"></span><span class="chat-device-state-label">间歇在线</span>'), 'intermittent device shows hollow dot + 间歇在线')
  assert.ok(collapsedHtml.includes('aria-label="office-pc · 离线"'), 'offline device shows 离线')
  assert.ok(collapsedHtml.includes('data-device-state="offline"><span class="dot dot-offline" aria-hidden="true"></span><span class="chat-device-state-label">离线</span>'), 'offline device shows grey dot + 离线')

  const expandedHtml = ui.renderExpanded()
  // Expanded device headers STILL show online/offline status
  assert.ok(expandedHtml.includes('aria-expanded="true" aria-label="my-mac · 在线"'), 'expanded online device keeps 在线 status')
  assert.ok(expandedHtml.includes('aria-expanded="true" aria-label="office-pc · 离线"'), 'expanded offline device keeps 离线 status')

  // Bot row keeps its single-session 空闲 status
  assert.ok(expandedHtml.includes('aria-label="Anywhere · 空闲"'), 'single-session Bot keeps 空闲 status')

  // Device agent rows under my-mac must NEVER show 空闲 or 工作中
  const nestedRows = expandedHtml.match(/<button class="chat-agent-row is-nested[\s\S]*?<\/button>/g) ?? []
  assert.equal(nestedRows.length, 4, 'expected 4 expanded device agent rows (2 mac + 1 pc + 1 gpu)')
  const macClaudeRow = nestedRows.find((r) => r.includes('my-mac · Claude Code'))
  const macCodexRow = nestedRows.find((r) => r.includes('my-mac · Codex'))
  const pcCodexRow = nestedRows.find((r) => r.includes('office-pc · Codex'))
  const gpuClaudeRow = nestedRows.find((r) => r.includes('lab-gpu · Claude Code'))
  assert.ok(macClaudeRow && macCodexRow && pcCodexRow && gpuClaudeRow)

  for (const row of [macClaudeRow, macCodexRow, pcCodexRow]) {
    assert.ok(!row.includes('空闲'), 'device agent row must not display 空闲: ' + row)
    assert.ok(!row.includes('工作中'), 'device agent row must not display 工作中: ' + row)
    assert.ok(!row.includes('chat-agent-status'), 'healthy or device-offline nested agent row has no idle/busy status badge: ' + row)
  }
  assert.ok(pcCodexRow.includes('is-offline'), 'agent under offline device is visually dimmed')
  assert.ok(gpuClaudeRow.includes('已阻塞') && gpuClaudeRow.includes('dot-blocked'), 'blocked device agent still surfaces 已阻塞')
})

test('DraftSession & PhoneChatList SSR: device presence shown cleanly without idle/busy on device agents', async () => {
  const ui = await loadInlineTsx<{ renderDraftOnline: () => string; renderPhoneRail: () => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { DraftSession } from './src/features/chat/DraftSession.tsx'
    import { PhoneChatList } from './src/pages/chat/PhoneChat.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const macAgent = { id: 'dv_mac:claude', name: 'Mac · Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dv_mac', deviceName: '我的 MacBook Pro', state: 'idle', model: 'claude', tokensToday: 0, docScope: { read: '*', write: '*' } }
    const busyDeviceAgent = { id: 'dv_mac:codex', name: 'Mac · Codex', role: 'CLI', kind: 'cli', deviceId: 'dv_mac', deviceName: '我的 MacBook Pro', state: 'working', model: 'codex', tokensToday: 0, docScope: { read: '*', write: '*' } }
    const busyBot = { id: 'ag_chief', name: '总管', role: 'Chief', kind: 'super', deviceId: null, state: 'working', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } }

    export function renderDraftOnline() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <DraftSession agent={macAgent as never} onStart={() => {}} />
          </I18nProvider>
        </StoreProvider>
      )
    }

    export function renderPhoneRail() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <PhoneChatList
              agents={[busyBot, busyDeviceAgent] as never}
              allAgents={[busyBot, busyDeviceAgent] as never}
              sessions={[]}
              unread={{}}
              previews={{}}
              onPick={() => {}}
              onPickAgent={() => {}}
              onAddBot={() => {}}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }
  `)

  const draftHtml = ui.renderDraftOnline()
  assert.ok(draftHtml.includes('class="dot dot-online"'), 'DraftSession shows online dot')
  assert.ok(draftHtml.includes('· 在线</span>'), 'DraftSession shows 在线 label')
  assert.ok(!draftHtml.includes('空闲'), 'DraftSession must not show 空闲 for device agent')

  const phoneHtml = ui.renderPhoneRail()
  const buttons = phoneHtml.match(/<button type="button" role="listitem" class="ph-agent"[\s\S]*?<\/button>/g) ?? []
  const botBtn = buttons.find((b) => b.includes('总管'))
  const devBtn = buttons.find((b) => b.includes('Codex'))
  assert.ok(botBtn && devBtn)
  assert.ok(botBtn.includes('ph-presence is-busy'), 'single-session Bot still uses is-busy when working')
  assert.ok(devBtn.includes('ph-presence is-on') && !devBtn.includes('is-busy'), 'multi-session device agent uses online dot (is-on), never is-busy')
  assert.ok(devBtn.includes('在线'), 'device agent aria-label includes device online status')
})
