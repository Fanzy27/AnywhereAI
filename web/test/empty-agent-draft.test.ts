import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'empty-agent-draft-test')

async function loadTs<T = Record<string, unknown>>(rel: string): Promise<T> {
  const out = await build({
    entryPoints: [resolve(here, rel)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

async function loadInlineTsx<T = Record<string, unknown>>(code: string): Promise<T> {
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
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: 'export default {}', loader: 'js' }))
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
                "import {$1useSyncExternalStore as __eadOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __eadOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return await (import(pathToFileURL(outFile).href) as Promise<T>)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('resolveImplicitDraftAgent opens DraftSession for session-less agents and bare empty desktop chat', async () => {
  const ws = await loadTs<typeof import('../src/features/chat/workspaces.ts')>('../src/features/chat/workspaces.ts')

  const chief = { id: 'dev_srv:chief', kind: 'super', deviceId: 'dev_srv', state: 'idle' }
  const offlineCli = { id: 'dev_old:codex', kind: 'cli', deviceId: 'dev_old', state: 'offline' }
  const dsh = { id: 'dev_mac:dsh', kind: 'cli', deviceId: 'dev_mac', state: 'idle' }
  const claude = { id: 'dev_mac:claude', kind: 'cli', deviceId: 'dev_mac', state: 'idle' }
  const antigravity = { id: 'dev_mac:antigravity', kind: 'cli', deviceId: 'dev_mac', state: 'idle' }
  const unattached = { id: 'ag_orphan', kind: 'cli', deviceId: null, state: 'idle' }
  const agents = [chief, offlineCli, dsh, claude, antigravity, unattached]

  // 1. Direct #/chat/<agentId> with 0 sessions -> returns that agent immediately (desktop & mobile)
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: antigravity.id,
      hasSelected: false,
      hasExplicitDraft: false,
      loading: false,
      phone: false,
      liveOn: true,
      agents,
    })?.id,
    antigravity.id,
  )
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: antigravity.id,
      hasSelected: false,
      hasExplicitDraft: false,
      loading: false,
      phone: true,
      liveOn: true,
      agents,
    })?.id,
    antigravity.id,
  )

  // 2. Offline device agent with deviceId still opens DraftSession (which shows device-offline notice)
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: offlineCli.id,
      hasSelected: false,
      hasExplicitDraft: false,
      loading: false,
      phone: false,
      liveOn: true,
      agents,
    })?.id,
    offlineCli.id,
  )

  // 3. Bare desktop #/chat with 0 sessions -> picks first online non-bot agent with deviceId
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: undefined,
      hasSelected: false,
      hasExplicitDraft: false,
      loading: false,
      phone: false,
      liveOn: true,
      agents,
    })?.id,
    dsh.id,
  )

  // 4. Bare desktop #/chat when only offline device agents exist -> falls back to first offline device agent
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: undefined,
      hasSelected: false,
      hasExplicitDraft: false,
      loading: false,
      phone: false,
      liveOn: true,
      agents: [chief, offlineCli],
    })?.id,
    offlineCli.id,
  )

  // 5. Bare mobile #/chat never opens an implicit draft (keeps mobile keeper/roster root intact)
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: undefined,
      hasSelected: false,
      hasExplicitDraft: false,
      loading: false,
      phone: true,
      liveOn: true,
      agents,
    }),
    undefined,
  )

  // 6. Never overrides active session, explicit new~ draft, or loading state
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: antigravity.id,
      hasSelected: true,
      hasExplicitDraft: false,
      loading: false,
      phone: false,
      liveOn: true,
      agents,
    }),
    undefined,
  )
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: undefined,
      hasSelected: false,
      hasExplicitDraft: true,
      loading: false,
      phone: false,
      liveOn: true,
      agents,
    }),
    undefined,
  )
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: antigravity.id,
      hasSelected: false,
      hasExplicitDraft: false,
      loading: true,
      phone: false,
      liveOn: true,
      agents,
    }),
    undefined,
  )

  // 7. Never wraps a Bot, an unattached live agent without deviceId, or non-agent params (ses_*, project:*)
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: chief.id,
      hasSelected: false,
      hasExplicitDraft: false,
      loading: false,
      phone: false,
      liveOn: true,
      agents,
    }),
    undefined,
  )
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: unattached.id,
      hasSelected: false,
      hasExplicitDraft: false,
      loading: false,
      phone: false,
      liveOn: true,
      agents,
    }),
    undefined,
  )
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: 'ses_missing_123',
      hasSelected: false,
      hasExplicitDraft: false,
      loading: false,
      phone: false,
      liveOn: true,
      agents,
    }),
    undefined,
  )
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: 'project:prj_alpha',
      hasSelected: false,
      hasExplicitDraft: false,
      loading: false,
      phone: false,
      liveOn: true,
      agents,
    }),
    undefined,
  )

  // 8. Demo mode allows draft even when deviceId is absent
  assert.equal(
    ws.resolveImplicitDraftAgent({
      param: unattached.id,
      hasSelected: false,
      hasExplicitDraft: false,
      loading: false,
      phone: false,
      liveOn: false,
      agents,
    })?.id,
    unattached.id,
  )
})

test('Chat page switching between session-less agents never drops onto dead-end no-selection', () => {
  const chatSrc = readFileSync(resolve(webDir, 'src/pages/chat/index.tsx'), 'utf8')

  // Regression guard for the exact bug: clicking another session-less agent while already on a draft used to
  // call `go('chat', agent.id)` and then bail out of `quickNew` due to blanket `if (isDraft) return`.
  assert.equal(
    chatSrc.includes("if (!isBot(agent)) go('chat', agent.id); quickNew(agent)"),
    false,
    'onPickAgent must not navigate to bare agent.id before quickNew',
  )
  assert.equal(
    chatSrc.includes("if (isDraft) { document.querySelector<HTMLTextAreaElement>('.chat-draft textarea')?.focus(); return }"),
    false,
    'quickNew must allow switching to another agent draft instead of blanket-blocking on isDraft',
  )
  assert.ok(
    chatSrc.includes('if (isDraft && draftAgent?.id === a.id && !draftLockedProject)'),
    'quickNew only no-ops when already on the same unlocked agent draft',
  )
  assert.ok(
    chatSrc.includes('selected?.agentId ?? draftAgent?.id'),
    'selectedAgentId must include draftAgent.id so the sidebar highlights the active draft agent',
  )
  assert.ok(
    chatSrc.includes('resolveImplicitDraftAgent({'),
    'chat page must resolve implicit DraftSession for session-less agents',
  )
  assert.ok(
    chatSrc.includes('draftParamOf(selAgent.id)'),
    'archiving the last session of a non-bot agent must land on its DraftSession',
  )
})

test('SessionList highlights draft agent and DraftSession renders interactive new-session composer for Antigravity', async () => {
  const ui = await loadInlineTsx<{ renderSidebar: () => string; renderDraft: () => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { SessionList } from './src/pages/chat/index.tsx'
    import { DraftSession } from './src/features/chat/DraftSession.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const devices = [{ id: 'dev_mac', name: 'MacBook', platform: 'macos', state: 'online', tools: [] }]
    const agents = [
      { id: 'dev_mac:dsh', name: 'DSH', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'MacBook', state: 'idle', model: 'dsh', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_mac:claude', name: 'Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'MacBook', state: 'idle', model: 'claude', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_mac:codex', name: 'Codex', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'MacBook', state: 'idle', model: 'codex', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_mac:antigravity', name: 'Antigravity', role: 'ACP', kind: 'cli', runtime: 'acp', deviceId: 'dev_mac', deviceName: 'MacBook', state: 'idle', model: 'gemini', tokensToday: 0, docScope: { read: '*', write: '*' } },
    ]
    const noop = () => {}

    export const renderSidebar = () => renderToStaticMarkup(
      <StoreProvider>
        <I18nProvider lang="zh">
          <SessionList
            agents={agents as never}
            allAgents={agents as never}
            devices={devices as never}
            projects={[]}
            projectBotIds={new Set()}
            sessions={[]}
            unread={{}}
            selectedAgentId="dev_mac:antigravity"
            loading={false}
            pinned={new Set()}
            initialTab="bots"
            initialWorkAgentsOpen={true}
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

    export const renderDraft = () => renderToStaticMarkup(
      <StoreProvider>
        <I18nProvider lang="zh">
          <DraftSession agent={agents[3] as never} onStart={noop} />
        </I18nProvider>
      </StoreProvider>
    )
  `)

  const sidebarHtml = ui.renderSidebar()
  assert.ok(sidebarHtml.includes('Antigravity'), 'Antigravity row rendered in sidebar')
  assert.ok(
    /chat-agent-row is-nested[^"]*is-sel"[^>]*aria-current="true"[\s\S]*?Antigravity/.test(sidebarHtml),
    'Antigravity row is highlighted as active while its draft page is displayed',
  )

  const draftHtml = ui.renderDraft()
  assert.ok(draftHtml.includes('开始一个新会话'), 'DraftSession renders the start-new-session heading')
  assert.ok(draftHtml.includes('Antigravity') && draftHtml.includes('brand-antigravity'), 'DraftSession renders the selected agent name and brand mark in the top capsule')
  assert.ok(!draftHtml.includes('发送第一条消息后才会真正创建会话'), 'DraftSession omits system creation chatter')
  assert.ok(!draftHtml.includes('还没有创建会话'), 'DraftSession omits system list-addition note')
  assert.ok(!draftHtml.includes('lucide-send'), 'DraftSession does not render the paper-plane icon')
  assert.ok(draftHtml.includes('<textarea'), 'DraftSession renders an interactive composer textarea')
  assert.ok(!draftHtml.includes('Antigravity 还没有会话'), 'Never shows dead-end empty text')
})

test('DraftSession Plan A renders interactive agent switcher and unlocked workspace control even when seeded from a project', async () => {
  const ui = await loadInlineTsx<{
    renderWithSwitcher: () => string
    renderUnlockedWorkspace: () => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { DraftSession } from './src/features/chat/DraftSession.tsx'
    import { WorkspaceControl } from './src/features/chat/WorkspaceControl.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const agents = [
      { id: 'dev_mac:antigravity', name: 'Antigravity', role: 'ACP', kind: 'cli', runtime: 'acp', deviceId: 'dev_mac', deviceName: 'MacBook', state: 'idle', model: 'gemini-4-neon', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_mac:cursor', name: 'Cursor Agent', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'MacBook', state: 'idle', model: 'claude-4-sonnet', tokensToday: 0, docScope: { read: '*', write: '*' } },
    ]
    const projects = [
      { id: 'prj_a', name: 'AnywhereAI', slug: 'anywhereai', deviceId: 'dev_mac', rootPath: '/work/AnywhereAI', status: 'active', hasBot: true, docMode: 'none' },
      { id: 'prj_b', name: 'demo_project', slug: 'skill', deviceId: 'dev_mac', rootPath: '/work/demo_project', status: 'active', hasBot: true, docMode: 'none' },
    ]
    const noop = () => {}

    export const renderWithSwitcher = () => renderToStaticMarkup(
      <StoreProvider>
        <I18nProvider lang="zh">
          <DraftSession
            agent={agents[0] as never}
            availableAgents={agents as never}
            projects={projects as never}
            lockedProject={projects[0] as never}
            onSelectAgent={noop}
            onStart={noop}
          />
        </I18nProvider>
      </StoreProvider>
    )

    export const renderUnlockedWorkspace = () => renderToStaticMarkup(
      <I18nProvider lang="zh">
        <WorkspaceControl
          deviceId="dev_mac"
          cwd="/work/AnywhereAI"
          disabled={false}
          projects={projects as never}
          onChange={noop}
        />
      </I18nProvider>
    )
  `)

  const html = ui.renderWithSwitcher()
  assert.ok(html.includes('data-testid="draft-agent-switcher"'), 'DraftSession renders interactive agent switcher when multiple agents are available')
  assert.ok(html.includes('切换执行 Agent'), 'Agent switcher carries accessible switch label')
  assert.ok(!html.includes('aa-icon-lock'), 'DraftSession does not lock workspace control when seeded from a project')

  const wsHtml = ui.renderUnlockedWorkspace()
  assert.ok(wsHtml.includes('aa-icon-folder') && !wsHtml.includes('aa-icon-lock'), 'Unlocked WorkspaceControl renders Folder icon without Lock icon')
  assert.ok(wsHtml.includes('AnywhereAI'), 'Unlocked WorkspaceControl displays current workspace basename')
})
