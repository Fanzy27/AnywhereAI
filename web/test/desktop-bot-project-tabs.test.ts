import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'desktop-bot-project-tabs-test')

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
                "import {$1useSyncExternalStore as __dbptOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __dbptOrigUseSync(sub, snap, srv ?? snap))",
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

test('projectSidebar pure helpers: parseDesktopChatTab, resolveDesktopTabForTarget, computeFoldedWorkAgentsModel, and computeProjectsTabBadge', async () => {
  const sb = await loadTs<typeof import('../src/features/chat/projectSidebar.ts')>('../src/features/chat/projectSidebar.ts')

  assert.equal(sb.parseDesktopChatTab(null), 'bots')
  assert.equal(sb.parseDesktopChatTab(''), 'bots')
  assert.equal(sb.parseDesktopChatTab('bots'), 'bots')
  assert.equal(sb.parseDesktopChatTab('projects'), 'projects')
  assert.equal(sb.parseDesktopChatTab('"projects"'), 'projects')
  assert.equal(sb.parseDesktopChatTab('unknown'), 'bots')

  assert.equal(
    sb.resolveDesktopTabForTarget({ agent: { id: 'chief', kind: 'super', role: 'Chief', deviceId: null } }),
    'bots',
  )
  assert.equal(
    sb.resolveDesktopTabForTarget({ agent: { id: 'bot_1', kind: 'server-bot', role: 'Bot', deviceId: null } }),
    'bots',
  )
  assert.equal(
    sb.resolveDesktopTabForTarget({ isProjectBot: true, agent: { id: 'dev_mac:claude', kind: 'cli', role: 'CLI', deviceId: 'dev_mac' } }),
    'projects',
  )
  assert.equal(
    sb.resolveDesktopTabForTarget({ agent: { id: 'dev_mac:claude', kind: 'cli', role: 'CLI', deviceId: 'dev_mac' } }),
    'projects',
  )
  assert.equal(
    sb.resolveDesktopTabForTarget({ session: { id: 'se_cc1', agentId: 'dev_mac:claude', projectId: 'prj_1' } }),
    'projects',
  )
  assert.equal(
    sb.resolveDesktopTabForTarget({ session: { id: 'se_chief', agentId: 'ag_chief' } }),
    'bots',
  )

  const devices = [
    { id: 'dev_mac', name: 'MacBook Pro', platform: 'macos', state: 'online', active: true, lastSeen: '2026-12-01T10:00:00Z', tools: [] },
    { id: 'dev_gpu', name: 'GPU Box', platform: 'linux', state: 'online', active: false, lastSeen: '2026-12-01T10:00:00Z', tools: [] },
    { id: 'dev_pc', name: 'Office PC', platform: 'windows', state: 'offline', active: false, lastSeen: '2026-12-01T08:00:00Z', tools: [] },
  ]
  const agents = [
    { id: 'chief', name: 'Anywhere', role: 'Chief', kind: 'super', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'bot_weekly', name: '周报助手', role: 'Bot', kind: 'server-bot', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_srv:bot_prj', name: '项目管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_1', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'ag_monitor', name: '信息源Bot', role: 'monitor', kind: 'server-bot', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_mac:claude', name: 'MacBook Pro · Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'MacBook Pro', state: 'idle', model: 'claude', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_mac:codex', name: 'MacBook Pro · Codex', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'MacBook Pro', state: 'blocked', needsLogin: true, model: 'codex', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_gpu:cursor', name: 'GPU Box · Cursor', role: 'CLI', kind: 'cli', deviceId: 'dev_gpu', deviceName: 'GPU Box', state: 'working', model: 'cursor', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_pc:dsh', name: 'Office PC · DSH', role: 'CLI', kind: 'cli', deviceId: 'dev_pc', deviceName: 'Office PC', state: 'offline', model: 'dsh', tokensToday: 0, docScope: { read: '*', write: '*' } },
  ]

  const wa = sb.computeFoldedWorkAgentsModel(devices as never, agents as never)
  assert.equal(wa.totalCount, 4, 'excludes super, server-bot, project-bot, and monitor bot')
  assert.equal(wa.readyCount, 2)
  assert.equal(wa.needsLoginCount, 1)
  assert.equal(wa.offlineCount, 1)
  assert.equal(wa.hasNeedsLogin, true)
  assert.deepEqual(wa.groups.map((g) => g.key), ['dev_mac', 'dev_gpu', 'dev_pc'])
  assert.equal(wa.groups[0]?.agents[0]?.displayName, 'Claude Code')
  assert.equal(wa.groups[0]?.agents[0]?.status, 'ready')
  assert.equal(wa.groups[0]?.agents[1]?.status, 'needs_login')
  assert.equal(wa.groups[2]?.agents[0]?.status, 'offline')

  const model = sb.computeProjectSidebarModel({
    projects: [],
    sessions: [
      { id: 's1', agentId: 'dev_mac:claude', title: 'run', state: 'running', startedBy: 'you', writes: true, lastAt: '2026-12-01T10:00:00Z' },
      { id: 's2', agentId: 'dev_mac:claude', title: 'wait', state: 'waiting_user', pendingCount: 1, startedBy: 'chief', writes: true, lastAt: '2026-12-01T09:00:00Z' },
      { id: 's3', agentId: 'dev_mac:claude', title: 'idle', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T08:00:00Z' },
    ] as never,
    agents: agents as never,
    pinned: new Set(),
    filterMode: 'active',
  })
  const badge = sb.computeProjectsTabBadge(model)
  assert.deepEqual(badge, { activeCount: 2, waitingCount: 1, runningCount: 1 })
})

test('Desktop SessionList SSR renders 2-tab [Bot | 项目], default-collapsed Work Agents + ServerModeDock, and Projects tab with 找管家 + folded temp sessions', async () => {
  const ui = await loadInlineTsx<{
    renderBotsDefault: () => string
    renderBotsWorkAgentsOpen: () => string
    renderProjectsDefault: () => string
    renderProjectsTempOpen: () => string
    renderProjectsKeeperActive: () => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { SessionList } from './src/pages/chat/index.tsx'
    import { ServerModeDock } from './src/features/devices/ServerModeDock.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const devices = [
      { id: 'dev_mac', name: 'My MacBook', platform: 'macos', state: 'online', active: true, lastSeen: '2026-12-01T10:00:00Z', tools: [] },
      { id: 'dev_pc', name: 'Office PC', platform: 'windows', state: 'offline', active: false, lastSeen: '2026-12-01T08:00:00Z', tools: [] },
    ]
    const projects = [
      {
        id: 'prj_1', name: 'AnywhereAI', slug: 'anywhere-ai', description: '', status: 'active',
        deviceId: 'dev_mac', deviceName: 'My MacBook', deviceOnline: true, rootPath: '/work/anywhere', docPath: 'projects/anywhere',
        botAgentId: 'bot_1', botDeviceId: 'dev_srv', botSessionId: 'ses_bot_1',
        defaultAgentId: 'claude', defaultPermission: 'full', defaultModel: null, defaultEffort: null,
        routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
        createdAt: 1, updatedAt: 200, archivedAt: null, hasBot: true,
      },
    ]
    const allAgents = [
      { id: 'chief', name: '总管 Anywhere', role: 'Chief', kind: 'super', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_srv:bot_1', name: 'AnywhereAI 管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_1', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_srv:bot_weekly', name: '周报助手', role: 'Bot', kind: 'server-bot', deviceId: 'dev_srv', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_mac:claude', name: 'My MacBook · Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'My MacBook', state: 'idle', model: 'claude', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_mac:codex', name: 'My MacBook · Codex', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'My MacBook', state: 'blocked', needsLogin: true, model: 'codex', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_pc:dsh', name: 'Office PC · DSH', role: 'CLI', kind: 'cli', deviceId: 'dev_pc', deviceName: 'Office PC', state: 'offline', model: 'dsh', tokensToday: 0, docScope: { read: '*', write: '*' } },
    ]
    const sidebarAgents = allAgents.filter((a) => !('projectId' in a && a.projectId))
    const sessions = [
      { id: 'ses_chief', agentId: 'chief', title: '总管 Anywhere', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T10:05:00Z' },
      { id: 'ses_bot_1', agentId: 'dev_srv:bot_1', title: 'AnywhereAI 管家', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T10:02:00Z', projectId: 'prj_1' },
      { id: 'ses_work_1', agentId: 'dev_mac:claude', title: '修复测试脚本', state: 'running', startedBy: 'chief', writes: true, lastAt: '2026-12-01T10:01:00Z', projectId: 'prj_1' },
      { id: 'ses_temp_1', agentId: 'dev_mac:claude', title: '临时查日志', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T09:30:00Z' },
    ]
    const noop = () => {}

    function renderList(opts: { tab?: 'bots' | 'projects'; waOpen?: boolean; tempOpen?: boolean; selectedId?: string }) {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <SessionList
              agents={sidebarAgents as never}
              allAgents={allAgents as never}
              devices={devices as never}
              projects={projects as never}
              projectBotIds={new Set(['dev_srv:bot_1'])}
              sessions={sessions as never}
              unread={{}}
              selectedId={opts.selectedId ?? 'ses_chief'}
              loading={false}
              pinned={new Set()}
              initialTab={opts.tab}
              initialWorkAgentsOpen={opts.waOpen}
              initialTempSessionsOpen={opts.tempOpen}
              serverDock={<ServerModeDock go={noop as never} />}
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

    export const renderBotsDefault = () => renderList({ tab: 'bots' })
    export const renderBotsWorkAgentsOpen = () => renderList({ tab: 'bots', waOpen: true })
    export const renderProjectsDefault = () => renderList({ tab: 'projects' })
    export const renderProjectsTempOpen = () => renderList({ tab: 'projects', tempOpen: true })
    export const renderProjectsKeeperActive = () => renderList({ tab: 'projects', selectedId: 'ses_bot_1' })
  `)

  // 1) Bot tab default (Chief + full-card Project Keepers + Custom Bots)
  const botsHtml = ui.renderBotsDefault()
  assert.ok(botsHtml.includes('data-active-tab="bots"'))
  assert.ok(botsHtml.includes('data-chat-tab="bots"') && botsHtml.includes('data-chat-tab="projects"'))
  assert.ok(botsHtml.includes('data-testid="projects-tab-badge">1<'), 'Projects tab badge shows 1 active work session')
  assert.ok(botsHtml.includes('data-section="super-agent"') && botsHtml.includes('总管 Anywhere'))
  assert.ok(botsHtml.includes('data-testid="bots-create-btn"'), 'renders unified + create button beside Bot|Projects tabs')
  assert.ok(botsHtml.includes('data-section="project-keepers"') && botsHtml.includes('AnywhereAI 管家') && botsHtml.includes('data-bot-card="true"'), 'Bot tab renders Project Keepers as full Bot cards')
  assert.ok(botsHtml.includes('data-section="custom-bots"') && botsHtml.includes('周报助手'))
  assert.ok(botsHtml.includes('data-work-agents-open="false"'), 'Work Agents defaults collapsed')
  assert.ok(botsHtml.includes('1 就绪') && botsHtml.includes('chat-wa-warn-dot') && botsHtml.includes('+ 添加'))
  assert.equal(botsHtml.includes('data-testid="work-agents-body"'), false, 'collapsed Work Agents hides device list')
  assert.ok(botsHtml.includes('data-testid="chat-sidebar-footer"') && botsHtml.includes('本地版'), 'ServerModeDock pinned at bottom')

  // 2) Bot tab with Work Agents expanded
  const waOpenHtml = ui.renderBotsWorkAgentsOpen()
  assert.ok(waOpenHtml.includes('data-work-agents-open="true"'))
  assert.ok(waOpenHtml.includes('data-testid="work-agents-body"'))
  assert.ok(waOpenHtml.includes('My MacBook') && waOpenHtml.includes('Claude Code'))
  assert.ok(waOpenHtml.includes('data-work-agent-action="new"') && waOpenHtml.includes('新建 Claude Code 会话'))
  assert.equal(waOpenHtml.includes('data-work-agent-action="direct"'), false)
  assert.ok(waOpenHtml.includes('data-work-agent-action="login">登录<'))
  assert.ok(waOpenHtml.includes('data-testid="work-agents-manage-btn"') && waOpenHtml.includes('+ 管理设备 / 添加更多执行引擎'))

  // 3) Projects tab default (Plan A: unified + button, 全部项目 header, pinned Project Bot card + execution sessions sub-list)
  const projHtml = ui.renderProjectsDefault()
  assert.ok(projHtml.includes('data-active-tab="projects"'))
  assert.ok(projHtml.includes('data-testid="bots-create-btn"'), 'keeps unified + create button on Projects tab to prevent tab-bar layout shift')
  assert.ok(projHtml.includes('全部项目 (1)') && projHtml.includes('data-testid="projects-filter-btn"'))
  assert.ok(projHtml.includes('data-testid="project-pinned-keeper-prj_1"') && projHtml.includes('AnywhereAI 管家') && projHtml.includes('置顶'), 'managed project renders pinned Project Bot card at top')
  assert.ok(projHtml.includes('执行会话 (1)') && projHtml.includes('My MacBook'), 'renders execution sessions sub-header with count and bound device')
  assert.equal(projHtml.includes('data-action="open-project-keeper"'), false, 'legacy hover-only keeper icon button is replaced by pinned keeper card')
  assert.ok(projHtml.includes('修复测试脚本') && !projHtml.includes('has-agent-tag') && !projHtml.includes('chat-session-agent-tag'), 'project session rows stay compact single-line titles without agent sub-rows')
  assert.ok(projHtml.includes('data-temp-open="false"'), 'temporary/direct sessions default collapsed')
  assert.ok(projHtml.includes('临时 / 设备直连会话') && projHtml.includes('+ 直连'))
  assert.equal(projHtml.includes('临时查日志'), false, 'collapsed temp sessions hide unassigned rows')
  assert.ok(projHtml.includes('data-testid="chat-sidebar-footer"'), 'ServerModeDock shared across Projects tab too')

  // 4) Projects tab with temporary sessions expanded
  const tempOpenHtml = ui.renderProjectsTempOpen()
  assert.ok(tempOpenHtml.includes('data-temp-open="true"') && tempOpenHtml.includes('临时查日志'))

  // 5) Selecting a project's keeper session while staying on Projects tab highlights the pinned keeper card (not folder header)
  const keeperActiveHtml = ui.renderProjectsKeeperActive()
  assert.ok(keeperActiveHtml.includes('data-active-tab="projects"'), 'stays on Projects tab when project keeper is selected')
  assert.ok(keeperActiveHtml.includes('chat-proj-keeper-card is-sel') && keeperActiveHtml.includes('aria-current="true"'), 'pinned keeper card highlights cleanly when active')
  assert.ok(keeperActiveHtml.includes('chat-proj-keeper-tile is-sel'), 'pinned keeper avatar tile adopts active accent contrast')
})

test('Composer botMinimal hides CLI pro controls on desktop while preserving full controls on Work Agent sessions, and ChiefStarterPrompts renders 4 cards', async () => {
  const ui = await loadInlineTsx<{
    renderBotMinimal: () => string
    renderWorkAgentFull: () => string
    renderStarterCards: () => string
    renderStarterDone: () => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { Composer } from './src/features/chat/Composer.tsx'
    import { ChiefStarterPrompts } from './src/features/chat/ChiefStarterPrompts.tsx'
    import { WorkspaceControl } from './src/features/chat/WorkspaceControl.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'
    import { setPrefs } from './src/pages/settings/prefs.ts'

    const MODES = [{ id: 'default', label: 'Ask before edits' }, { id: 'plan', label: 'Plan Mode' }]
    const CATALOG = { model: 'deepseek-v4', effort: 'high', canSwitch: true, models: [{ id: 'deepseek-v4', name: 'DeepSeek V4', efforts: [{ id: 'high', name: '高' }] }] }
    const noop = () => {}

    export function renderBotMinimal() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <Composer
              name="总管 Anywhere"
              cli={false}
              botMinimal={true}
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
              runtime={{ model: 'deepseek-v4', permission: 'write', hint: '' }}
              catalog={CATALOG}
              modes={MODES}
              modeId="default"
              footerControls={<WorkspaceControl deviceId="d1" cwd="/work/app" onChange={noop} />}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }

    export function renderWorkAgentFull() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <Composer
              name="Claude Code"
              cli={true}
              botMinimal={false}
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
              runtime={{ model: 'deepseek-v4', permission: 'write', hint: '' }}
              catalog={CATALOG}
              modes={MODES}
              modeId="default"
              footerControls={<WorkspaceControl deviceId="d1" cwd="/work/app" onChange={noop} />}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }

    const sampleDevices = [{ id: 'dv_mac', name: 'MacBook', platform: 'macos', state: 'online', active: true, lastSeen: '2026-12-01T10:00:00Z', tools: [] }]
    const sampleAgents = [
      { id: 'dv_mac:claude', name: 'Mac · Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dv_mac', state: 'idle', model: 'claude', tokensToday: 0, docScope: { read: '*', write: '*' } },
    ]

    export function renderStarterCards() {
      setPrefs({ guideDone: false, starterSteps: { todo: true } })
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <ChiefStarterPrompts
              agents={sampleAgents as never}
              devices={sampleDevices as never}
              hasProjects={false}
              onPrefillPrompt={noop}
              onCreateProject={noop}
              onOpenDevicesModal={noop}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }

    export function renderStarterDone() {
      setPrefs({ guideDone: true })
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <ChiefStarterPrompts
              agents={sampleAgents as never}
              devices={sampleDevices as never}
              hasProjects={false}
              onPrefillPrompt={noop}
              onCreateProject={noop}
              onOpenDevicesModal={noop}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }
  `)

  const minHtml = ui.renderBotMinimal()
  assert.ok(minHtml.includes('data-bot-minimal="true"'))
  assert.ok(minHtml.includes('cx-attach-btn') && minHtml.includes('data-voice-trigger="desktop"') && minHtml.includes('chat-submit'))
  assert.equal(minHtml.includes('cx-bot-minimal-hint'), false, 'botMinimal omits idle status hint')
  assert.equal(minHtml.includes('cx-mp-trigger'), false, 'botMinimal hides model/effort selector')
  assert.equal(minHtml.includes('aa-composer-context'), false, 'botMinimal hides workspace/cwd control')
  assert.equal(minHtml.includes('cx-mode-trigger'), false, 'botMinimal hides permission/mode picker')

  const fullHtml = ui.renderWorkAgentFull()
  assert.equal(fullHtml.includes('data-bot-minimal'), false)
  assert.ok(fullHtml.includes('cx-mp-trigger') && fullHtml.includes('aa-composer-context') && fullHtml.includes('cx-mode-trigger'))

  const starterHtml = ui.renderStarterCards()
  assert.ok(starterHtml.includes('data-testid="chief-starter-prompts"'))
  assert.ok(starterHtml.includes('data-testid="chief-starter-progress">1/4<'))
  assert.ok(starterHtml.includes('记个日程和待办'))
  assert.ok(starterHtml.includes('让本机 Agent 干个活') && starterHtml.includes('Mac · Claude Code'))
  assert.ok(starterHtml.includes('对话式接入一个信息源'))
  assert.ok(starterHtml.includes('新建第一个项目与管家'))
  assert.ok(starterHtml.includes('不再显示'))

  assert.equal(ui.renderStarterDone(), '', 'ChiefStarterPrompts hides cleanly once guideDone is true')
})

test('pages/chat/index.tsx keeps mobile PhoneKeepers/PhoneChat intact and wires acceptance, DevicesAgentsModal, ServerModeDock, and bidirectional jump', () => {
  const src = readFileSync(new URL('../src/pages/chat/index.tsx', import.meta.url), 'utf8')
  assert.ok(src.includes('if (phone && phoneKeepersModel)'), 'mobile PhoneKeepers / PhoneChat branch preserved')
  assert.ok(src.includes('<ServerModeDock'), 'ServerModeDock wired into desktop sidebar footer')
  assert.ok(src.includes('<DevicesAgentsModal'), 'DevicesAgentsModal mounted in ChatPageInner')
  assert.ok(src.includes('selectSessionAcceptances('), 'in-chat acceptance count computed via selectSessionAcceptances')
  assert.ok(src.includes('acceptanceCtx={acceptanceCtx}'), 'Inspector receives memoized acceptanceCtx')
  assert.ok(src.includes('pendingAcceptancesCount={pendingAcceptancesCount}'), 'Inspector and ProjectContextBar receive pendingAcceptancesCount')
  assert.ok(src.includes('onOpenWorkSession={onOpenWorkSession}'), 'Transcript receives onOpenWorkSession')
  assert.ok(src.includes('onOpenAcceptance={openAcceptanceInPlace}'), 'Transcript receives onOpenAcceptance')
  assert.ok(
    src.includes('inspector.openAcceptance(acceptanceId)')
      || (src.includes('const { openAcceptance: openInspectorAcceptance } = inspector') && src.includes('openInspectorAcceptance(acceptanceId)')),
    'openAcceptanceInPlace opens Desktop Inspector AcceptanceTab',
  )
  assert.ok(src.includes('onOpenProjectSettings,'), 'BotInfoTab receives onOpenProjectSettings')
  assert.ok(src.includes('{!phone && !botProject && ownerProject && ('), 'ProjectContextBar renders strictly for Project child sessions (0px top bar on Project Bot)')
  assert.ok(src.includes('{(phone || !ownerProject) && ('), 'TodoStrip is merged into ProjectContextBar on desktop project child sessions')
  assert.ok(src.includes('onBackToProjectBot={onBackToProjectBot}'), 'ProjectContextBar receives onBackToProjectBot')
  assert.ok(src.includes('botMinimal={isDesktopBotMinimal}'), 'Composer receives botMinimal for desktop Bots')

  // P0 regression: demo mode never churns session refs or triggers infinite markSeen updates
  assert.ok(src.includes('const demoBaseSessions = useMemo('), 'demoBaseSessions memoized separately from liveSessions.data')
  assert.ok(src.includes('if (!current || !activelyViewing || !liveOn) return'), 'markSeen effect skips demo mode and uses narrow primitive deps')
  assert.ok(src.includes('[selectedSeenId, selectedSeenLastAt, selectedSeenLastReadAt, selectedSeenLastUnreadAt, selectedSeenState, selectedSeenWorkingMode, activelyViewing, liveOn, createdPending?.id, markSeen]'))

  // P1 regression: default desktop sidebar width widened to 268px to eliminate label truncation at 1280x800
  const chatCss = readFileSync(new URL('../src/pages/chat/chat.css', import.meta.url), 'utf8')
  const extCss = readFileSync(new URL('../src/features/chat/chat-ext.css', import.meta.url), 'utf8')
  assert.ok(src.includes('clampWidth(v.listW, 200, 420) : 268'), 'usePaneWidths defaults desktop sidebar width to 268px')
  assert.ok(chatCss.includes('.chat-list { width: 268px;'), 'chat.css default sidebar width is 268px')
  assert.ok(extCss.includes('var(--chat-list-w, 268px)'), 'chat-ext.css CSS var fallback matches 268px')
})
