import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'sidebar-redesign-test')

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
    g.document = {
      body: {},
      documentElement: { dataset: {}, style: {} },
      activeElement: null,
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
    }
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
              const namespaces = ['chat', 'common', 'live', 'projects', 'settings', 'todoLaunch']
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
                "import {$1useSyncExternalStore as __srOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __srOrigUseSync(sub, snap, srv ?? snap))",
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

function makeSession(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    agentId: 'dev_mac:claude',
    title: `Session ${id}`,
    state: 'idle',
    startedBy: 'you',
    writes: true,
    lastAt: '2026-12-01T10:00:00Z',
    projectId: 'prj_1',
    ...overrides,
  }
}

test('sliceProjectSessions enforces 5-item default cap with active overflow, priority sorting, anti-+1 fold, and selected visibility', async () => {
  const sb = await loadTs<typeof import('../src/features/chat/projectSidebar.ts')>('../src/features/chat/projectSidebar.ts')

  // Case 1: 1 pinned keeper + 2 active + 9 idle -> shows 4 sessions (+1 keeper = 5 total), hides 7
  const mixed = [
    makeSession('idle_old', { lastAt: '2026-12-01T01:00:00Z' }),
    makeSession('idle_1', { lastAt: '2026-12-01T09:50:00Z' }),
    makeSession('idle_2', { lastAt: '2026-12-01T09:40:00Z' }),
    makeSession('idle_3', { lastAt: '2026-12-01T09:30:00Z' }),
    makeSession('idle_4', { lastAt: '2026-12-01T09:20:00Z' }),
    makeSession('idle_5', { lastAt: '2026-12-01T09:10:00Z' }),
    makeSession('idle_6', { lastAt: '2026-12-01T09:00:00Z' }),
    makeSession('idle_7', { lastAt: '2026-12-01T08:50:00Z' }),
    makeSession('idle_8', { lastAt: '2026-12-01T08:40:00Z' }),
    makeSession('run_1', { state: 'running', lastAt: '2026-12-01T08:00:00Z' }),
    makeSession('wait_1', { state: 'waiting_user', pendingCount: 1, lastAt: '2026-12-01T07:00:00Z' }),
  ]
  const c1 = sb.sliceProjectSessions(mixed as never, { hasKeeper: true, keeperActive: false })
  assert.deepEqual(c1.visible.map((s) => s.id), ['wait_1', 'run_1', 'idle_1', 'idle_2'])
  assert.equal(c1.hiddenCount, 7)
  assert.equal(c1.totalItems, 12)
  assert.equal(c1.overflowedByActive, false)
  assert.equal(c1.canFold, true)

  // Selected idle session in hidden tail replaces last idle visible slot without exceeding 5
  const c1Sel = sb.sliceProjectSessions(mixed as never, { hasKeeper: true, selectedSessionId: 'idle_old' })
  assert.deepEqual(c1Sel.visible.map((s) => s.id), ['wait_1', 'run_1', 'idle_1', 'idle_old'])
  assert.equal(c1Sel.selectedInHidden, false)

  // Case 2: 7 active entries (1 active keeper + 6 active sessions) + 4 idle -> auto-expands to 7 items, hides 4
  const highActive = [
    makeSession('a_wait', { state: 'waiting_user', pendingCount: 1, lastAt: '2026-12-01T09:00:00Z' }),
    makeSession('a_run1', { state: 'running', lastAt: '2026-12-01T09:05:00Z' }),
    makeSession('a_run2', { state: 'running', lastAt: '2026-12-01T09:04:00Z' }),
    makeSession('a_mon', { state: 'running', workingMode: 'monitoring', lastAt: '2026-12-01T09:03:00Z' }),
    makeSession('a_unread1', { state: 'idle', lastAt: '2026-12-01T09:02:00Z' }),
    makeSession('a_unread2', { state: 'idle', lastAt: '2026-12-01T09:01:00Z' }),
    makeSession('h_1', { lastAt: '2026-12-01T08:00:00Z' }),
    makeSession('h_2', { lastAt: '2026-12-01T07:00:00Z' }),
    makeSession('h_3', { lastAt: '2026-12-01T06:00:00Z' }),
    makeSession('h_4', { lastAt: '2026-12-01T05:00:00Z' }),
  ]
  const c2 = sb.sliceProjectSessions(highActive as never, {
    hasKeeper: true,
    keeperActive: true,
    unread: { a_unread1: true, a_unread2: true },
    selectedSessionId: 'h_4',
  })
  assert.equal(c2.visible.length, 6, 'all 6 active child sessions (+1 active keeper = 7 total) stay visible')
  assert.equal(c2.activeCount, 7)
  assert.equal(c2.hiddenCount, 4)
  assert.equal(c2.overflowedByActive, true)
  assert.equal(c2.selectedInHidden, true, 'when all visible slots are active, hidden selection lights up the expand toggle')

  // Expanded reveals all 10 child sessions
  const c2Exp = sb.sliceProjectSessions(highActive as never, {
    hasKeeper: true,
    keeperActive: true,
    unread: { a_unread1: true, a_unread2: true },
    expanded: true,
  })
  assert.equal(c2Exp.visible.length, 10)
  assert.equal(c2Exp.hiddenCount, 0)
  assert.equal(c2Exp.canFold, true)

  // Case 3: Anti-"+1" folding (1 keeper + 5 idle = 6 total; hiding 1 would waste a row -> show all)
  const sixTotal = [1, 2, 3, 4, 5].map((i) => makeSession(`s_${i}`, { lastAt: `2026-12-01T0${i}:00:00Z` }))
  const c3 = sb.sliceProjectSessions(sixTotal as never, { hasKeeper: true })
  assert.equal(c3.visible.length, 5)
  assert.equal(c3.hiddenCount, 0)
  assert.equal(c3.canFold, false)

  // Case 4: Plain project (no keeper) caps at 5 idle sessions, hides 2
  const plainSeven = [1, 2, 3, 4, 5, 6, 7].map((i) => makeSession(`p_${i}`, { lastAt: `2026-12-01T0${i}:00:00Z` }))
  const c4 = sb.sliceProjectSessions(plainSeven as never, { hasKeeper: false })
  assert.equal(c4.visible.length, 5)
  assert.equal(c4.hiddenCount, 2)
  assert.equal(c4.canFold, true)
})

test('SessionList SSR supports cards (default) & rail styles, open/closed folder icons, dynamic cap, and Appearance picker', async () => {
  const devices = [
    { id: 'dev_mac', name: 'my-mac', platform: 'macos', state: 'online', active: true, lastSeen: '2026-12-01T10:00:00Z', tools: [] },
  ]
  const agents = [
    { id: 'chief', name: 'Anywhere', role: 'Chief', kind: 'super', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_mac:claude', name: 'my-mac · Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'my-mac', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_srv:bot_1', name: 'AnywhereAI 管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_1', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_srv:bot_2', name: 'Paper 管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_2', state: 'working', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
  ]
  const projects = [
    {
      id: 'prj_1', name: 'AnywhereAI', slug: 'anywhere-ai', description: '', status: 'active',
      deviceId: 'dev_mac', deviceName: 'my-mac', deviceOnline: true, rootPath: '/work/a', docPath: null,
      botAgentId: 'bot_1', botDeviceId: 'dev_srv', botSessionId: 'ses_bot_1',
      defaultAgentId: 'claude', defaultPermission: 'full', defaultModel: null, defaultEffort: null,
      routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
      createdAt: 1, updatedAt: 200, archivedAt: null, hasBot: true,
    },
    {
      id: 'prj_2', name: '论文项目 A', slug: 'paper-a', description: '', status: 'active',
      deviceId: 'dev_mac', deviceName: 'my-mac', deviceOnline: true, rootPath: '/work/p', docPath: null,
      botAgentId: 'bot_2', botDeviceId: 'dev_srv', botSessionId: 'ses_bot_2',
      defaultAgentId: 'claude', defaultPermission: 'full', defaultModel: null, defaultEffort: null,
      routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
      createdAt: 1, updatedAt: 100, archivedAt: null, hasBot: true,
    },
    {
      id: 'prj_3', name: '评测基础设施', slug: 'eval-infra', description: '', status: 'active',
      deviceId: 'dev_mac', deviceName: 'my-mac', deviceOnline: true, rootPath: '/work/e', docPath: null,
      botAgentId: null, botDeviceId: null, botSessionId: null,
      defaultAgentId: 'claude', defaultPermission: 'full', defaultModel: null, defaultEffort: null,
      routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
      createdAt: 1, updatedAt: 50, archivedAt: null, hasBot: false,
    },
  ]
  const sessions = [
    { id: 'ses_bot_1', agentId: 'dev_srv:bot_1', title: 'AnywhereAI 管家', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T10:00:00Z', projectId: 'prj_1' },
    { id: 'ses_bot_2', agentId: 'dev_srv:bot_2', title: 'Paper 管家', state: 'running', startedBy: 'you', writes: false, lastAt: '2026-12-01T10:00:00Z', projectId: 'prj_2' },
    // Project 1: 2 active + 7 idle -> shows 4 sessions (+1 keeper = 5), folds 5
    makeSession('p1_wait', { projectId: 'prj_1', state: 'waiting_user', pendingCount: 1, lastAt: '2026-12-01T09:50:00Z' }),
    makeSession('p1_run', { projectId: 'prj_1', state: 'running', lastAt: '2026-12-01T09:40:00Z' }),
    ...Array.from({ length: 7 }, (_, i) => makeSession(`p1_idle_${i}`, { projectId: 'prj_1', lastAt: `2026-12-01T0${8 - i}:00:00Z` })),
    // Project 2: 6 active (+1 running keeper = 7 active) + 3 idle -> auto-expands to 7, folds 3
    ...Array.from({ length: 6 }, (_, i) => makeSession(`p2_run_${i}`, { projectId: 'prj_2', state: 'running', lastAt: `2026-12-01T0${9 - i}:00:00Z` })),
    ...Array.from({ length: 3 }, (_, i) => makeSession(`p2_idle_${i}`, { projectId: 'prj_2', lastAt: `2026-12-01T0${3 - i}:00:00Z` })),
    // Project 3 (plain, collapsed by default): 2 idle
    makeSession('p3_idle_1', { projectId: 'prj_3', lastAt: '2026-12-01T02:00:00Z' }),
    makeSession('p3_idle_2', { projectId: 'prj_3', lastAt: '2026-12-01T01:00:00Z' }),
  ]

  const ui = await loadInlineTsx<{
    renderDefault: () => string
    renderCards: () => string
    renderAppearance: () => string
    defaultSidebarStyle: string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { SessionList } from './src/pages/chat/index.tsx'
    import { Appearance } from './src/pages/settings/Appearance.tsx'
    import { defaults } from './src/pages/settings/prefs.ts'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const devices = ${JSON.stringify(devices)}
    const allAgents = ${JSON.stringify(agents)}
    const baseAgents = allAgents.filter((a) => !('projectId' in a && a.projectId))
    const projects = ${JSON.stringify(projects)}
    const sessions = ${JSON.stringify(sessions)}
    const noop = () => {}

    const renderList = (style?: 'cards' | 'rail') => renderToStaticMarkup(
      <StoreProvider>
        <I18nProvider lang="zh">
          <SessionList
            agents={baseAgents as never}
            allAgents={allAgents as never}
            devices={devices as never}
            projects={projects as never}
            projectBotIds={new Set(['dev_srv:bot_1', 'dev_srv:bot_2'])}
            sessions={sessions as never}
            unread={{}}
            loading={false}
            pinned={new Set()}
            initialTab="projects"
            initialSidebarStyle={style}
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

    export const defaultSidebarStyle = defaults.sidebarStyle
    export const renderDefault = () => renderList()
    export const renderCards = () => renderList('cards')
    export const renderAppearance = () => renderToStaticMarkup(
      <StoreProvider>
        <I18nProvider lang="zh">
          <Appearance />
        </I18nProvider>
      </StoreProvider>
    )
  `)

  assert.equal(ui.defaultSidebarStyle, 'rail', 'sidebarStyle defaults to rail (脉络导引 / 极简树形)')

  const defaultHtml = ui.renderDefault()
  assert.ok(defaultHtml.includes('data-sidebar-style="rail"'), 'default SessionList applies rail style')
  assert.ok(defaultHtml.includes('data-testid="projects-pinned-chief"'), 'Projects tab pins Super Agent (总管) at the top')
  assert.ok(defaultHtml.includes('aa-icon-folderOpen') && defaultHtml.includes('aa-icon-folder'), 'renders distinct FolderOpen / Folder icons for expanded & collapsed projects')
  assert.ok(defaultHtml.includes('chat-proj-children') && defaultHtml.includes('chat-proj-keeper-wrap'), 'managed projects wrap pinned keeper card and sessions inside the single vertical rail')
  assert.ok(defaultHtml.includes('展开其余 5 条'), 'project 1 shows 1 pinned keeper + 4 sessions (=5 cap) and folds 5 idle sessions')
  assert.ok(defaultHtml.includes('7 活跃') && defaultHtml.includes('展开其余 3 条历史'), 'project 2 auto-expands to 1 active keeper + 6 active child sessions (=7 active) and folds 3 history rows')
  assert.ok(defaultHtml.includes('data-testid="project-pinned-keeper-prj_1"') && defaultHtml.includes('AnywhereAI 管家') && defaultHtml.includes('置顶'), 'managed project renders pinned Project Bot card inside the rail')
  assert.ok(defaultHtml.includes('chat-proj-dir-tag">目录<'), 'plain folder project displays lightweight directory badge')

  const cardsHtml = ui.renderCards()
  assert.ok(cardsHtml.includes('data-sidebar-style="cards"'), 'SessionList still supports cards (项目微卡片) style')

  const appearanceHtml = ui.renderAppearance()
  assert.ok(appearanceHtml.includes('会话列表风格'), 'Appearance page includes sidebar style setting')
  assert.ok(appearanceHtml.includes('项目微卡片') && appearanceHtml.includes('脉络导引'), 'Appearance picker renders both choices')
  assert.ok(appearanceHtml.includes('aria-checked="true"') && appearanceHtml.includes('脉络导引'), '脉络导引 is selected by default')
})

test('groupForkedProjectSessions nests sibling (fork) sessions under matching parent while keeping orphan forks top-level', async () => {
  const mod = await loadTs<{
    groupForkedProjectSessions: (sessions: Array<Record<string, unknown>>) => Array<{
      session: { id: string; title: string }
      forks: Array<{ id: string; title: string }>
    }>
  }>('../src/features/chat/projectSidebar.ts')

  const threads = mod.groupForkedProjectSessions([
    makeSession('s_root', { title: '调研 OPSD 理论收敛最优策略' }),
    makeSession('s_fork1', { title: '调研 OPSD 理论收敛最优策略 (fork)' }),
    makeSession('s_fork2', { title: '调研 OPSD 理论收敛最优策略 (fork)' }),
    makeSession('s_orphan', { title: '孤立分支会话 (fork)' }),
    makeSession('s_other', { title: '普通独立会话' }),
  ])

  assert.equal(threads.length, 3, '2 forks attach under root, orphan fork and other session stay top-level')
  assert.equal(threads[0]!.session.id, 's_root')
  assert.deepEqual(threads[0]!.forks.map((f) => f.id), ['s_fork1', 's_fork2'])
  assert.equal(threads[1]!.session.id, 's_orphan')
  assert.equal(threads[1]!.forks.length, 0)
  assert.equal(threads[2]!.session.id, 's_other')
})
