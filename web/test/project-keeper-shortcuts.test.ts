import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'project-keeper-shortcuts-test')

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
                "import {$1useSyncExternalStore as __pksOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __pksOrigUseSync(sub, snap, srv ?? snap))",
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

function makeProject(i: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `prj_${i}`,
    name: `Project ${i}`,
    slug: `project-${i}`,
    description: '',
    status: 'active',
    deviceId: 'dev_mac',
    deviceName: 'MacBook Pro',
    deviceOnline: true,
    rootPath: `/work/project-${i}`,
    docPath: `projects/project-${i}`,
    botAgentId: `bot_${i}`,
    botDeviceId: 'dev_srv',
    botSessionId: `ses_bot_${i}`,
    defaultAgentId: 'claude',
    defaultPermission: 'full',
    defaultModel: null,
    defaultEffort: null,
    routingHint: '',
    autonomyMode: 'auto_low_risk',
    statusSummary: '',
    statusMeta: {},
    createdAt: 1000 + i,
    updatedAt: 2000 + i * 10,
    archivedAt: null,
    hasBot: true,
    ...overrides,
  }
}

test('collectProjectKeepers and sliceProjectKeepers filter, order, derive state, and fold cleanly', async () => {
  const sb = await loadTs<typeof import('../src/features/chat/projectSidebar.ts')>('../src/features/chat/projectSidebar.ts')

  const projects = [
    makeProject(1, { name: 'Alpha', updatedAt: 100 }),
    makeProject(2, { name: 'Beta', updatedAt: 300 }),
    makeProject(3, { name: 'Plain', hasBot: false, botAgentId: null, botSessionId: null, updatedAt: 500 }),
    makeProject(4, { name: 'Archived', status: 'archived', updatedAt: 600 }),
    makeProject(5, { name: 'Gamma', updatedAt: 200, botSessionId: null }),
  ]
  const agents = [
    { id: 'dev_srv:bot_1', name: '小安', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_1', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_srv:bot_2', name: 'Beta 管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_2', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_srv:bot_5', name: 'Gamma 管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_5', state: 'offline', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
  ]
  const sessions = [
    { id: 'ses_bot_1', agentId: 'dev_srv:bot_1', title: '小安', state: 'waiting_user', pendingCount: 2, startedBy: 'you', writes: false, lastAt: '2026-12-01T10:00:00Z' },
    { id: 'ses_bot_2', agentId: 'dev_srv:bot_2', title: 'Beta 管家', state: 'running', startedBy: 'you', writes: false, lastAt: '2026-12-01T10:05:00Z' },
    { id: 'ses_bot_5_live', agentId: 'dev_srv:bot_5', title: 'Gamma 管家', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T09:00:00Z' },
  ]

  const keepers = sb.collectProjectKeepers({ projects: projects as never, agents: agents as never, sessions: sessions as never })
  assert.deepEqual(keepers.map((k) => k.project.id), ['prj_2', 'prj_5', 'prj_1'], 'excludes plain & archived, sorts by updatedAt desc')
  assert.equal(keepers[0]?.displayState, 'working')
  assert.equal(keepers[0]?.sessionId, 'ses_bot_2')
  assert.equal(keepers[1]?.displayState, 'offline')
  assert.equal(keepers[1]?.sessionId, 'ses_bot_5_live', 'falls back to active session matching botAgent when botSessionId is null')
  assert.equal(keepers[2]?.keeperName, '小安')
  assert.equal(keepers[2]?.projectName, 'Alpha')
  assert.equal(keepers[2]?.displayState, 'waiting_user')
  assert.equal(keepers[2]?.pendingCount, 2)

  // Progressive folding avoids a "+1" fold (4 items with limit 3 stay unfolded), folds at 5+
  const four = [1, 2, 3, 4].map((i) => ({ project: makeProject(i), sessionId: `ses_bot_${i}` }))
  const s4 = sb.sliceProjectKeepers(four as never, { limit: 3, expanded: false })
  assert.equal(s4.visible.length, 4)
  assert.equal(s4.hiddenCount, 0)
  assert.equal(s4.canFold, false)

  const six = [1, 2, 3, 4, 5, 6].map((i) => ({ project: makeProject(i), sessionId: `ses_bot_${i}` }))
  const s6Folded = sb.sliceProjectKeepers(six as never, { limit: 3, expanded: false, selectedSessionId: 'ses_bot_5' })
  assert.equal(s6Folded.visible.length, 3)
  assert.equal(s6Folded.hiddenCount, 3)
  assert.equal(s6Folded.selectedInHidden, true)
  assert.equal(s6Folded.canFold, true)

  const s6Expanded = sb.sliceProjectKeepers(six as never, { limit: 3, expanded: true, selectedSessionId: 'ses_bot_5' })
  assert.equal(s6Expanded.visible.length, 6)
  assert.equal(s6Expanded.hiddenCount, 0)
  assert.equal(s6Expanded.canFold, true)
})

test('Desktop SessionList SSR separates Chief, Project Keepers, and Custom Bots in Bot tab, shows project ownership, and folds long lists', async () => {
  const devices = [
    { id: 'dev_mac', name: 'my-mac', platform: 'macos', state: 'online', active: true, lastSeen: '2026-12-01T10:00:00Z', tools: [] },
  ]
  const baseAgents = [
    { id: 'chief', name: 'Anywhere', role: 'Chief', kind: 'super', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_srv:bot_weekly', name: '周报助手', role: 'Bot', kind: 'server-bot', deviceId: 'dev_srv', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_mac:claude', name: 'my-mac · Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'my-mac', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
  ]
  const projects = [
    makeProject(1, { name: 'AnywhereAI', updatedAt: 800 }),
    makeProject(2, { name: '论文实验', updatedAt: 700 }),
    makeProject(3, { name: '个人知识库', updatedAt: 600 }),
    makeProject(4, { name: '语音合成平台', updatedAt: 500 }),
    makeProject(5, { name: '模型评测集', updatedAt: 400 }),
    makeProject(6, { name: '桌面客户端', updatedAt: 300 }),
    makeProject(7, { name: '移动客户端', updatedAt: 200 }),
    makeProject(8, { name: '超长项目名称用于验证侧边栏不会出现横向溢出', updatedAt: 100 }),
  ]
  const keeperAgents = [
    { id: 'dev_srv:bot_1', name: 'AnywhereAI 管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_1', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_srv:bot_2', name: '小安', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_2', state: 'working', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_srv:bot_3', name: '文档管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_3', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_srv:bot_4', name: '语音管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_4', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_srv:bot_5', name: '评测管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_5', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_srv:bot_6', name: '桌面管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_6', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_srv:bot_7', name: '移动管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_7', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_srv:bot_8', name: '超长项目管家名字测试截断效果', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_8', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
  ]
  const sessions = [
    { id: 'ses_chief', agentId: 'chief', title: 'Anywhere', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T10:00:00Z' },
    { id: 'ses_bot_1', agentId: 'dev_srv:bot_1', title: 'AnywhereAI 管家', state: 'waiting_user', pendingCount: 2, startedBy: 'you', writes: false, lastAt: '2026-12-01T10:02:00Z', projectId: 'prj_1' },
    { id: 'ses_bot_2', agentId: 'dev_srv:bot_2', title: '小安', state: 'running', startedBy: 'you', writes: false, lastAt: '2026-12-01T10:03:00Z', projectId: 'prj_2' },
    { id: 'ses_bot_3', agentId: 'dev_srv:bot_3', title: '文档管家', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T09:50:00Z', projectId: 'prj_3' },
    { id: 'ses_bot_4', agentId: 'dev_srv:bot_4', title: '语音管家', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T09:40:00Z', projectId: 'prj_4' },
    { id: 'ses_bot_5', agentId: 'dev_srv:bot_5', title: '评测管家', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T09:30:00Z', projectId: 'prj_5' },
    { id: 'ses_bot_6', agentId: 'dev_srv:bot_6', title: '桌面管家', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T09:20:00Z', projectId: 'prj_6' },
    { id: 'ses_bot_7', agentId: 'dev_srv:bot_7', title: '移动管家', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T09:10:00Z', projectId: 'prj_7' },
    { id: 'ses_bot_8', agentId: 'dev_srv:bot_8', title: '超长项目管家', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T09:00:00Z', projectId: 'prj_8' },
  ]

  const ui = await loadInlineTsx<{
    renderEmpty: () => string
    renderFolded: () => string
    renderExpanded: () => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { SessionList } from './src/pages/chat/index.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const devices = ${JSON.stringify(devices)}
    const baseAgents = ${JSON.stringify(baseAgents)}
    const allAgents = ${JSON.stringify([...baseAgents, ...keeperAgents])}
    const projects = ${JSON.stringify(projects)}
    const sessions = ${JSON.stringify(sessions)}
    const noop = () => {}

    function renderCase(opts: { projects: unknown[]; selectedId?: string; showAll?: boolean }) {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <SessionList
              agents={baseAgents as never}
              allAgents={allAgents as never}
              devices={devices as never}
              projects={opts.projects as never}
              projectBotIds={new Set(allAgents.filter((a) => 'projectId' in a && a.projectId).map((a) => a.id))}
              sessions={sessions as never}
              unread={{}}
              selectedId={opts.selectedId}
              loading={false}
              pinned={new Set()}
              initialTab="bots"
              initialKeepersShowAll={opts.showAll}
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

    export const renderEmpty = () => renderCase({ projects: [] })
    export const renderFolded = () => renderCase({ projects, selectedId: 'ses_bot_8', showAll: false })
    export const renderExpanded = () => renderCase({ projects, selectedId: 'ses_bot_2', showAll: true })
  `)

  const emptyHtml = ui.renderEmpty()
  assert.equal(emptyHtml.includes('data-project-keeper='), false, 'no keeper rows rendered when there are 0 managed projects')
  assert.ok(emptyHtml.includes('data-testid="bots-create-btn"'), 'renders unified + create button when no keepers exist')

  const foldedHtml = ui.renderFolded()
  assert.ok(foldedHtml.includes('aria-label="Anywhere · 空闲"'), 'Chief Bot remains pinned at top')
  assert.ok(foldedHtml.includes('aria-label="周报助手 · 空闲"'), 'normal server Bot remains in Custom Bots section')
  assert.ok(foldedHtml.includes('data-section="project-keepers"'), 'renders dedicated Project Keepers section in Bot tab')
  assert.ok(foldedHtml.includes('data-project-keeper="prj_1"') && foldedHtml.includes('chat-keeper-proj-name">/work/project-1</span>'), 'first keeper displays project directory config when no reply preview exists')
  assert.ok(foldedHtml.includes('data-project-keeper="prj_2"') && foldedHtml.includes('小安') && foldedHtml.includes('chat-keeper-proj-name">论文实验</span>'), 'custom-named keeper displays its owning project name')
  assert.ok(foldedHtml.includes('data-project-keeper="prj_6"'), 'sixth keeper visible in folded preview')
  assert.equal(foldedHtml.includes('data-project-keeper="prj_7"'), false, 'seventh keeper folded behind show-more toggle')
  assert.ok(foldedHtml.includes('展开其余 2 个项目管家'), 'shows remaining count toggle for 8 keepers')
  assert.ok(foldedHtml.includes('chat-keeper-more has-sel'), 'highlights show-more toggle when selected keeper is folded')

  const expandedHtml = ui.renderExpanded()
  assert.ok(expandedHtml.includes('data-project-keeper="prj_7"') && expandedHtml.includes('data-project-keeper="prj_8"'), 'expanded mode shows all keepers')
  assert.ok(expandedHtml.includes('收起部分项目管家'), 'expanded mode offers collapse control')
  assert.ok(expandedHtml.includes('class="chat-agent-row chat-keeper-row is-sel" data-project-keeper="prj_2"'), 'active keeper row carries is-sel')
  assert.ok(expandedHtml.includes('chat-pending') && expandedHtml.includes('>2<'), 'keeper row surfaces pending approval count')
})

test('Mobile PhoneChatList SSR separates Project Keepers with project pills and folds 5+ keepers cleanly', async () => {
  const baseAgents = [
    { id: 'chief', name: 'Anywhere', role: 'Chief', kind: 'super', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_mac:claude', name: 'Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'my-mac', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
  ]
  const projects = [1, 2, 3, 4, 5].map((i) => makeProject(i, { name: `项目${i}`, updatedAt: 1000 - i * 10 }))
  const keeperAgents = [1, 2, 3, 4, 5].map((i) => ({
    id: `dev_srv:bot_${i}`,
    name: i === 2 ? '小安' : `项目${i} 管家`,
    role: '项目管家',
    kind: 'server-bot',
    deviceId: 'dev_srv',
    projectId: `prj_${i}`,
    state: i === 2 ? 'working' : 'idle',
    model: 'm',
    tokensToday: 0,
    docScope: { read: '*', write: '*' },
  }))
  const sessions = [
    { id: 'ses_bot_2', agentId: 'dev_srv:bot_2', title: '小安', state: 'running', startedBy: 'you', writes: false, lastAt: '2026-12-01T10:05:00Z', projectId: 'prj_2' },
  ]

  const ui = await loadInlineTsx<{ renderNoProjects: () => string; renderFolded: () => string; renderExpanded: () => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { PhoneChatList } from './src/pages/chat/PhoneChat.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const baseAgents = ${JSON.stringify(baseAgents)}
    const allAgents = ${JSON.stringify([...baseAgents, ...keeperAgents])}
    const projects = ${JSON.stringify(projects)}
    const sessions = ${JSON.stringify(sessions)}

    const renderWith = (p: unknown[], expanded?: boolean) =>
      renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <PhoneChatList
              agents={baseAgents as never}
              allAgents={allAgents as never}
              projects={p as never}
              projectBotIds={new Set(allAgents.filter((a) => 'projectId' in a && a.projectId).map((a) => a.id))}
              sessions={[]}
              allSessions={sessions as never}
              unread={{}}
              previews={{}}
              initialKeepersExpanded={expanded}
              onPick={() => {}}
              onPickAgent={() => {}}
              onAddBot={() => {}}
            />
          </I18nProvider>
        </StoreProvider>
      )

    export const renderNoProjects = () => renderWith([])
    export const renderFolded = () => renderWith(projects, false)
    export const renderExpanded = () => renderWith(projects, true)
  `)

  const noProjRail = ui.renderNoProjects().split('<div class="ph-agents"')[1]?.split('</div>')[0] ?? ''
  assert.equal(noProjRail.includes('ph-agents-sep'), false, 'no rail dividers when 0 managed projects')
  assert.equal(noProjRail.includes('ph-agent-keeper'), false, 'no keeper tiles when 0 managed projects')

  const foldedRail = ui.renderFolded().split('<div class="ph-agents"')[1]?.split('</div>')[0] ?? ''
  const sepCount = (foldedRail.match(/ph-agents-sep/g) ?? []).length
  assert.equal(sepCount, 2, 'dividers separate global Bots, Project Keepers, and device CLIs')
  assert.ok(foldedRail.includes('data-project-keeper="prj_1"') && foldedRail.includes('data-project-keeper="prj_2"') && foldedRail.includes('data-project-keeper="prj_3"'))
  assert.equal(foldedRail.includes('data-project-keeper="prj_4"'), false, '4th keeper folded behind +2 toggle')
  assert.ok(foldedRail.includes('ph-keeper-more-n">+2</span>'), 'renders +2 expand toggle in mobile rail')
  assert.ok(foldedRail.includes('小安') && foldedRail.includes('ph-agent-project is-running') && foldedRail.includes('项目2'), 'running custom-named keeper retains project ownership pill')

  const expandedRail = ui.renderExpanded().split('<div class="ph-agents"')[1]?.split('</div>')[0] ?? ''
  assert.ok(expandedRail.includes('data-project-keeper="prj_4"') && expandedRail.includes('data-project-keeper="prj_5"'), 'expanded rail shows all 5 keepers')
  assert.ok(expandedRail.includes('aria-expanded="true"') && expandedRail.includes('收起'), 'expanded rail offers collapse toggle')
})
