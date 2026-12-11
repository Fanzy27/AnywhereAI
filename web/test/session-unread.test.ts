/**
 * Regression suite for session unread semantics & sidebar blue-dot indicators:
 *  - `lastUnreadAt: 0` prevents false unread on restarts, silent `[NO_REPLY]` wakes, and passive probes even when `lastAt` is fresh.
 *  - Chief/Bot-started execution sessions DO show a blue unread dot when a turn finishes (`lastUnreadAt > lastReadAt`).
 *  - Subagent / child-bot lifecycle SSE events (`agentPath.length > 0`) never mutate the parent session's state or `lastAt`.
 *  - Client clock skew never suppresses future completions (`computeLegacyInitialSeenAt` & `pendingServerReadWatermark` stay in server clock domain).
 *  - Desktop `SessionList` renders blue unread dots for Chief, Custom Bots, Project Keepers, execution sessions, collapsed projects, collapsed temp sessions, and inactive tabs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'session-unread-test')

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
                "import {$1useSyncExternalStore as __suOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __suOrigUseSync(sub, snap, srv ?? snap))",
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

test('sessionUnread: lastUnreadAt authority, Chief-started session completion dots, and clock-skew immunity', async () => {
  const unread = await loadTs<typeof import('../src/features/chat/sessionUnread.ts')>('../src/features/chat/sessionUnread.ts')
  const mappers = await loadTs<typeof import('../src/lib/api/mappers.ts')>('../src/lib/api/mappers.ts')

  // 1. Fresh/restarted bot with `lastUnreadAt: 0` is NEVER unread even if `lastAt` is recent and `lastReadAt` is absent
  const restartedBot = mappers.mapSession({
    id: 'ses_bot_restart',
    agentId: 'chief',
    deviceId: 'dev_srv',
    title: 'Anywhere',
    state: 'idle',
    startedBy: 'you',
    writes: false,
    createdAt: 1_700_000_000_000,
    lastAt: 1_700_000_090_000,
    lastUnreadAt: 0,
  } as never)
  assert.equal(restartedBot.lastUnreadAt, 0, 'mapSession preserves explicit lastUnreadAt: 0')
  assert.equal(unread.isSessionUnread(restartedBot, undefined, {}, true), false, 'bot with lastUnreadAt=0 must not show unread after restart')
  assert.equal(unread.pendingServerReadWatermark(restartedBot, {}), null, 'bot with lastUnreadAt=0 triggers no read POST')

  // 2. Bot with read reply whose `lastAt` later bumped (e.g. silent [NO_REPLY] wake) stays read when `lastUnreadAt` did not advance
  const silentWakeBot = mappers.mapSession({
    id: 'ses_bot_silent',
    agentId: 'bot_proj_1',
    deviceId: 'dev_srv',
    title: 'Alpha 管家',
    state: 'idle',
    startedBy: 'you',
    writes: false,
    createdAt: 1_700_000_000_000,
    lastAt: 1_700_000_500_000,
    lastReadAt: 1_700_000_100_000,
    lastUnreadAt: 1_700_000_100_000,
  } as never)
  assert.equal(unread.isSessionUnread(silentWakeBot, undefined, {}, true), false, 'silent wake bumping lastAt without advancing lastUnreadAt stays read')

  // 3. Chief/Bot-started execution session finishing a turn (`lastUnreadAt > lastReadAt`) MUST show unread blue dot!
  const chiefStartedFinished = mappers.mapSession({
    id: 'ses_exec_chief',
    agentId: 'claude',
    deviceId: 'dev_mac',
    title: '实现登录模块',
    state: 'idle',
    startedBy: 'chief',
    writes: true,
    createdAt: 1_700_000_000_000,
    lastAt: 1_700_000_200_000,
    lastReadAt: 0,
    lastUnreadAt: 1_700_000_200_000,
  } as never)
  assert.equal(unread.isSessionUnread(chiefStartedFinished, 'ses_other', {}, true), true, 'finished Chief-started execution session shows unread blue dot')
  assert.equal(unread.pendingServerReadWatermark(chiefStartedFinished, {}), 1_700_000_200_000, 'read watermark targets server lastUnreadAt')

  // 4. Running session stays spinner (not unread) while actively generating; archived is never unread
  assert.equal(
    unread.isSessionUnread({ ...chiefStartedFinished, state: 'running' }, 'ses_other', {}, true),
    false,
    'running session shows spinner rather than unread dot',
  )
  assert.equal(
    unread.isSessionUnread({ ...chiefStartedFinished, state: 'archived' }, 'ses_other', {}, true),
    false,
    'archived session is never unread',
  )

  // 5. Legacy hub fallback (`lastUnreadAt === undefined`) anchors seed to server `lastAt`, never future client clock
  const legacySessions = [
    { id: 'ses_legacy', lastAt: new Date(1_700_000_010_000).toISOString(), lastUnreadAt: undefined },
    { id: 'ses_modern', lastAt: new Date(1_700_000_020_000).toISOString(), lastUnreadAt: 0 },
  ]
  const seeded = unread.computeLegacyInitialSeenAt(legacySessions)
  assert.deepEqual(seeded, { ses_legacy: 1_700_000_010_000 }, 'only legacy sessions without lastUnreadAt are seeded, using server lastAt')
})

test('patchCachedSessionLifecycle ignores subagent/child-bot turns and patchCachedSessionMeta preserves monotonic lastUnreadAt', async () => {
  const mod = await loadInlineTsx<{
    run: () => {
      afterSubagentStart: { state: string; lastAt: number; lastUnreadAt?: number }
      afterSubagentEnd: { state: string; lastAt: number; lastUnreadAt?: number }
      afterMeta: { state: string; lastAt: number; lastReadAt?: number; lastUnreadAt?: number }
      afterStaleMeta: { state: string; lastAt: number; lastReadAt?: number; lastUnreadAt?: number }
    }
  }>(`
    import { put, snapshot } from './src/lib/cache.ts'
    import { patchCachedSessionMeta } from './src/features/live/liveSessionHelpers.ts'
    import { patchCachedSessionLifecycle } from './src/features/live/useLive.ts'

    export function run() {
      const hk = 'test-hub-unread'
      const key = 'live:' + hk + ':sessions'
      put(key, [{
        id: 'ses_chief',
        agentId: 'chief',
        deviceId: 'dev_srv',
        title: 'Anywhere',
        state: 'idle',
        startedBy: 'you',
        writes: false,
        lastAt: 1000,
        lastReadAt: 1000,
        lastUnreadAt: 1000,
      }], false)

      // Child bot turn_started + turn_ended (agentPath non-empty) must NOT touch parent session state or lastAt
      patchCachedSessionLifecycle(hk, {
        sessionId: 'ses_chief',
        seq: 10,
        agentPath: ['bot_proj_1'],
        kind: 'turn_started',
        receivedAt: 5000,
      } as never)
      const afterSubagentStart = { ...snapshot<any[]>(key)!.value[0]! }

      patchCachedSessionLifecycle(hk, {
        sessionId: 'ses_chief',
        seq: 11,
        agentPath: ['bot_proj_1'],
        kind: 'turn_ended',
        outcome: { kind: 'completed' },
        receivedAt: 6000,
      } as never)
      const afterSubagentEnd = { ...snapshot<any[]>(key)!.value[0]! }

      // Authoritative meta frame updates lastUnreadAt cleanly
      patchCachedSessionMeta(hk, {
        id: 'ses_chief',
        agentId: 'chief',
        deviceId: 'dev_srv',
        title: 'Anywhere',
        state: 'idle',
        startedBy: 'you',
        writes: false,
        lastAt: 7000,
        lastReadAt: 1000,
        lastUnreadAt: 7000,
      } as never)
      const afterMeta = { ...snapshot<any[]>(key)!.value[0]! }

      // Stale older meta cannot regress lastReadAt or lastUnreadAt
      patchCachedSessionMeta(hk, {
        id: 'ses_chief',
        agentId: 'chief',
        deviceId: 'dev_srv',
        title: 'Anywhere',
        state: 'idle',
        startedBy: 'you',
        writes: false,
        lastAt: 7000,
        lastReadAt: 500,
        lastUnreadAt: 2000,
      } as never)
      const afterStaleMeta = { ...snapshot<any[]>(key)!.value[0]! }

      return { afterSubagentStart, afterSubagentEnd, afterMeta, afterStaleMeta }
    }
  `)

  const res = mod.run()
  assert.equal(res.afterSubagentStart.state, 'idle', 'subagent turn_started must not mark parent session running')
  assert.equal(res.afterSubagentStart.lastAt, 1000, 'subagent turn_started must not bump parent lastAt')
  assert.equal(res.afterSubagentEnd.state, 'idle', 'subagent turn_ended must not mutate parent state')
  assert.equal(res.afterSubagentEnd.lastAt, 1000, 'subagent turn_ended must not bump parent lastAt')
  assert.equal(res.afterMeta.lastUnreadAt, 7000, 'authoritative meta frame updates lastUnreadAt')
  assert.equal(res.afterStaleMeta.lastReadAt, 1000, 'monotonic lastReadAt preserved')
  assert.equal(res.afterStaleMeta.lastUnreadAt, 7000, 'monotonic lastUnreadAt preserved')
})

test('Desktop SessionList renders blue unread dots for Chief, Custom Bots, finished execution sessions, collapsed folders, and inactive tabs', async () => {
  const ui = await loadInlineTsx<{
    renderBotsTabWithUnread: () => string
    renderProjectsTabWithUnread: () => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { SessionList } from './src/pages/chat/index.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const devices = [
      { id: 'dev_mac', name: 'MacBook', platform: 'macos', state: 'online', active: true, lastSeen: '2026-12-01T10:00:00Z', tools: [] },
    ]
    const projects = [
      {
        id: 'prj_open', name: 'OpenProj', slug: 'open-proj', description: '', status: 'active',
        deviceId: 'dev_mac', deviceName: 'MacBook', deviceOnline: true, rootPath: '/work/open', docPath: null,
        botAgentId: 'bot_1', botDeviceId: 'dev_srv', botSessionId: 'ses_bot_1',
        defaultAgentId: 'claude', defaultPermission: 'full', defaultModel: null, defaultEffort: null,
        routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
        createdAt: 1, updatedAt: 200, archivedAt: null, hasBot: true,
      },
      {
        id: 'prj_collapsed', name: 'CollapsedProj', slug: 'collapsed-proj', description: '', status: 'active',
        deviceId: 'dev_mac', deviceName: 'MacBook', deviceOnline: true, rootPath: '/work/closed', docPath: null,
        botAgentId: null, botDeviceId: null, botSessionId: null,
        defaultAgentId: 'claude', defaultPermission: 'full', defaultModel: null, defaultEffort: null,
        routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
        createdAt: 1, updatedAt: 100, archivedAt: null, hasBot: false,
      },
    ]
    const allAgents = [
      { id: 'chief', name: 'Anywhere', role: 'Chief', kind: 'super', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_srv:bot_1', name: 'OpenProj 管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_open', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_srv:bot_custom', name: '论文助手', role: 'Bot', kind: 'server-bot', deviceId: 'dev_srv', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_mac:claude', name: 'MacBook · Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', deviceName: 'MacBook', state: 'idle', model: 'claude', tokensToday: 0, docScope: { read: '*', write: '*' } },
    ]
    const sidebarAgents = allAgents.filter((a) => !('projectId' in a && a.projectId))
    const sessions = [
      { id: 'ses_chief', agentId: 'chief', title: 'Anywhere', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T10:05:00Z' },
      { id: 'ses_bot_1', agentId: 'dev_srv:bot_1', title: 'OpenProj 管家', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T10:04:00Z', projectId: 'prj_open' },
      { id: 'ses_bot_custom', agentId: 'dev_srv:bot_custom', title: '论文助手', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T10:03:00Z' },
      { id: 'ses_work_done', agentId: 'dev_mac:claude', title: '重构脚本', state: 'idle', startedBy: 'chief', writes: true, lastAt: '2026-12-01T10:02:00Z', projectId: 'prj_open' },
      { id: 'ses_collapsed_child', agentId: 'dev_mac:claude', title: '折叠项目任务', state: 'idle', startedBy: 'you', writes: true, lastAt: '2026-12-01T10:01:00Z', projectId: 'prj_collapsed' },
      { id: 'ses_temp_done', agentId: 'dev_mac:claude', title: '临时诊断', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-12-01T10:00:00Z' },
    ]
    const unread = {
      ses_chief: true,
      ses_bot_custom: true,
      ses_work_done: true,
      ses_collapsed_child: true,
      ses_temp_done: true,
    }
    const noop = () => {}

    function render(tab: 'bots' | 'projects') {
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
              unread={unread}
              selectedId="ses_bot_1"
              loading={false}
              pinned={new Set()}
              initialTab={tab}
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

    export const renderBotsTabWithUnread = () => render('bots')
    export const renderProjectsTabWithUnread = () => render('projects')
  `)

  const botsHtml = ui.renderBotsTabWithUnread()
  assert.ok(botsHtml.includes('data-testid="projects-tab-unread"'), 'Bot tab shows blue unread dot on Projects tab when work sessions finished')
  const chiefStart = botsHtml.indexOf('data-bot-row="chief"')
  const chiefEnd = botsHtml.indexOf('</button>', chiefStart)
  assert.ok(chiefStart >= 0 && botsHtml.slice(chiefStart, chiefEnd).includes('chat-state-unread'), 'Chief row renders blue unread dot when unread')
  const customStart = botsHtml.indexOf('data-bot-row="dev_srv:bot_custom"')
  const customEnd = botsHtml.indexOf('</button>', customStart)
  assert.ok(customStart >= 0 && botsHtml.slice(customStart, customEnd).includes('chat-state-unread'), 'Custom Bot row renders blue unread dot when unread')

  const projectsHtml = ui.renderProjectsTabWithUnread()
  assert.ok(projectsHtml.includes('data-testid="bots-tab-unread"'), 'Projects tab shows blue unread dot on Bot tab when Bots have unread replies')
  const workStart = projectsHtml.indexOf('data-session="ses_work_done"')
  const workEnd = projectsHtml.indexOf('</li>', workStart)
  assert.ok(
    workStart >= 0 && projectsHtml.slice(workStart, workEnd).includes('data-status="unread"') && projectsHtml.slice(workStart, workEnd).includes('chat-state-unread'),
    'Finished execution session row renders left blue unread dot',
  )
  const collapsedStart = projectsHtml.indexOf('data-project="prj_collapsed"')
  const collapsedEnd = projectsHtml.indexOf('</div>', collapsedStart + 50)
  assert.ok(
    collapsedStart >= 0 && projectsHtml.slice(collapsedStart, collapsedEnd + 400).includes('chat-state-unread'),
    'Collapsed project folder renders blue unread dot when a child session is unread',
  )
  const tempStart = projectsHtml.indexOf('data-section="temp-sessions"')
  const tempEnd = projectsHtml.indexOf('</button>', tempStart)
  assert.ok(
    tempStart >= 0 && projectsHtml.slice(tempStart, tempEnd).includes('chat-state-unread'),
    'Collapsed Temp Sessions row renders blue unread dot when an unassigned session is unread',
  )
})
